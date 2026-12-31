import { createServer, type Server } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createAccountGate } from "../../../common/web/server/account-gate.mjs"
import { FileCredentialVault } from "../src/main/credential-vault.js"
import { DesktopAccountService } from "../src/main/account-service.js"
import { DesktopSyncService, type DesktopAccountRuntime, type DesktopBookEntry } from "../src/main/sync-service.js"

type AuthSession = {
  apiToken: string
  accountId: string
  accountName: string
  keySalt: string
  publicKey: string
  keyVersion: number
  encryptedApiKeys: Record<string, string>
}

describe("desktop account sync", () => {
  let directory: string | undefined
  let upstreamServer: Server | undefined
  let gateServer: Server | undefined

  afterEach(async () => {
    await close(gateServer)
    await close(upstreamServer)
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    directory = undefined
    upstreamServer = undefined
    gateServer = undefined
  })

  it("pointerizes history sessions, keeps local copies, and downloads them on demand", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-desktop-sync-"))
    upstreamServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })
    await listen(upstreamServer)
    const gate = createAccountGate({
      legacySync: true, // Tests the old Git transport in isolation.
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: join(directory, "books"),
      syncRoot: join(directory, "sync"),
      upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
      serviceToken: "svc",
    })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`

    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const registerResponse = await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: "desktop-author",
        password: "desktop-password",
        captchaId: captcha.id,
        captchaCode: gate.captchas.codeFor(captcha.id),
        avatarDataUrl: "data:image/png;base64,aaaa",
      }),
    })
    const registerBody = await registerResponse.json() as unknown
    expect(registerResponse.status, JSON.stringify(registerBody)).toBe(200)
    const session = registerBody as AuthSession

    const account: DesktopAccountRuntime = {
      apiBaseUrl: base,
      apiToken: session.apiToken,
      accountId: session.accountId,
      accountName: session.accountName,
      keySalt: session.keySalt,
      publicKey: session.publicKey,
      keyVersion: session.keyVersion,
      encryptedApiKeys: session.encryptedApiKeys,
    }

    const deviceA = await device(directory, "device-a", account)
    await mkdir(join(deviceA.workdir, "sessions"), { recursive: true })
    await writeFile(join(deviceA.workdir, "chapter.md"), "第一章正文", "utf8")
    await writeFile(join(deviceA.workdir, "sessions", "sess-1.json"), '{"messages":["hello"]}', "utf8")

    const first = await deviceA.service.run()
    expect(first.status).toBe("synced")

    const pulled = await (await fetch(`${base}/sync/pull`, {
      headers: { authorization: `Bearer ${session.apiToken}` },
    })).json() as { files: Record<string, string> }
    expect(pulled.files["books/w0/chapter.md"]).toBe("第一章正文")
    expect(pulled.files["books/w0/sessions/sess-1.json"]).toBeUndefined()
    expect(pulled.files["history/pointers.json"]).toContain(`/sync/session/sess-1`)
    expect(pulled.files["history/pointers.json"]).not.toContain("updatedAtMs")
    expect(pulled.files["sync/workdirs.json"]).toBeUndefined()
    expect(await readFile(join(deviceA.workdir, "sessions", "sess-1.json"), "utf8")).toBe('{"messages":["hello"]}')

    const deviceB = await device(directory, "device-b", account)
    await mkdir(join(deviceB.workdir, "sessions"), { recursive: true })
    await writeFile(join(deviceB.workdir, "sessions", "sess-local.json"), '{"messages":["local"]}', "utf8")

    const second = await deviceB.service.run()
    expect(second.status).toBe("synced")
    expect(await readFile(join(deviceB.workdir, "chapter.md"), "utf8")).toBe("第一章正文")
    expect(await readFile(join(deviceB.workdir, "sessions", "sess-local.json"), "utf8")).toBe('{"messages":["local"]}')
    expect(await readFile(join(deviceB.root, "sync", "pointers.json"), "utf8")).toContain(`/sync/session/sess-1`)

    const fetched = await deviceB.service.downloadSession("sess-1")
    expect(fetched).toBe('{"messages":["hello"]}')
    expect(await readFile(join(deviceB.workdir, "sessions", "sess-1.json"), "utf8")).toBe('{"messages":["hello"]}')
    expect(await deviceB.service.downloadSession("../../etc/passwd")).toBeUndefined()

    await writeFile(join(deviceA.workdir, "chapter.md"), "离线修改", "utf8")
    const offlineVault = new FileCredentialVault(join(deviceA.root, "credentials.json"), {
      encrypt: (value) => value,
      decrypt: (value) => value,
    })
    const offlineService = new DesktopSyncService(
      deviceA.root,
      offlineVault,
      () => ({ ...account, apiBaseUrl: "http://127.0.0.1:1" }),
      async () => ({ profiles: [], activeProfileId: "" }),
    )
    const offline = await offlineService.run()
    expect(offline.status).toBe("offline")
    expect(await readFile(join(deviceA.workdir, "chapter.md"), "utf8")).toBe("离线修改")
  }, 30_000)

  it("detects divergent local and remote edits and lets the user decide", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-desktop-conflict-"))
    upstreamServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })
    await listen(upstreamServer)
    const gate = createAccountGate({
      legacySync: true, // Tests the old Git transport in isolation.
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: join(directory, "books"),
      syncRoot: join(directory, "sync"),
      upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
      serviceToken: "svc",
    })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`
    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const session = await (await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: "conflict-author",
        password: "conflict-password",
        captchaId: captcha.id,
        captchaCode: gate.captchas.codeFor(captcha.id),
        avatarDataUrl: "data:image/png;base64,aaaa",
      }),
    })).json() as AuthSession
    const account: DesktopAccountRuntime = {
      apiBaseUrl: base,
      apiToken: session.apiToken,
      accountId: session.accountId,
      accountName: session.accountName,
      keySalt: session.keySalt,
      publicKey: session.publicKey,
      keyVersion: session.keyVersion,
      encryptedApiKeys: session.encryptedApiKeys,
    }

    const deviceA = await device(directory, "device-a", account)
    const deviceB = await device(directory, "device-b", account)
    await writeFile(join(deviceA.workdir, "chapter.md"), "初始正文", "utf8")
    expect((await deviceA.service.run()).status).toBe("synced")
    expect((await deviceB.service.run()).status).toBe("synced")

    await writeFile(join(deviceA.workdir, "chapter.md"), "远端新版本", "utf8")
    expect((await deviceA.service.run()).status).toBe("synced")
    await writeFile(join(deviceB.workdir, "chapter.md"), "本地离线版本", "utf8")
    const conflict = await deviceB.service.run()
    expect(conflict.status).toBe("conflict")
    expect(conflict.conflicts?.some((item) => item.path === "books/w0/chapter.md")).toBe(true)

    const resolved = await deviceB.service.resolveConflict("remote")
    expect(resolved.status).toBe("synced")
    expect(await readFile(join(deviceB.workdir, "chapter.md"), "utf8")).toBe("远端新版本")
  }, 30_000)

  it("remembers separate accounts across local mode and restart, respects revocation and forgets only the selected account", async () => {
    const root = directory = await mkdtemp(join(tmpdir(), "starsea-remember-"))
    upstreamServer = createServer((req, res) => {
      let body = ""
      req.on("data", chunk => { body += String(chunk) })
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ protocolVersion: "worldseed.v1", requestId: JSON.parse(body).requestId, ok: true, data: { projects: [] } }))
      })
    })
    await listen(upstreamServer)
    const gate = createAccountGate({ accountsFile: join(root, "users.json"), booksRoot: join(root, "books"),
      syncRoot: join(root, "sync"), serviceToken: "svc", upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}` })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`
    const vault = new FileCredentialVault(join(root, "credentials.json"), {
      encrypt: value => Buffer.from(value).toString("base64"), decrypt: value => Buffer.from(value, "base64").toString(),
    })
    const make = () => new DesktopAccountService(root, vault, async () => ({ profiles: [], activeProfileId: "" }), base,
      async () => [], { localBarrier: async () => {}, confirm: async () => false })
    const first = make()
    await first.init()
    const done = async (service: DesktopAccountService) => vi.waitFor(() => expect(service.getState().writerState, service.getState().syncMessage).toBe("active"), { timeout: 5000 })
    for (const account of ["author-one", "author-two"]) {
      const captcha = await first.captcha()
      await first.register({ account, password: "test-only-pass", captchaId: captcha.id, captchaCode: gate.captchas.codeFor(captcha.id), avatarDataUrl: "data:image/png;base64,aaaa" })
      await done(first)
      await first.selectLocal()
    }
    // An old installation in local mode may retain an account name but no session.
    const oldRoot = join(root, "legacy-install")
    await mkdir(oldRoot)
    const oldVault = new FileCredentialVault(join(oldRoot, "credentials.json"), {
      encrypt: value => Buffer.from(value).toString("base64"), decrypt: value => Buffer.from(value, "base64").toString(),
    })
    const identity = first.getState().savedAccounts?.find(item => item.accountName === "author-one")
    if (!identity) throw new Error("missing legacy account")
    await writeFile(join(oldRoot, "account-state.json"), JSON.stringify({ mode: "local", hasChosenMode: true,
      apiBaseUrl: base, accountId: identity.accountId, accountName: identity.accountName }))
    const reopen = () => new DesktopAccountService(oldRoot, oldVault, async () => ({ profiles: [], activeProfileId: "" }), base,
      async () => [], { localBarrier: async () => {}, confirm: async () => false })
    const legacy = reopen()
    await legacy.init()
    expect(legacy.getState().savedAccounts).toMatchObject([{ needsLogin: true }])
    const challenge = await legacy.captcha()
    await legacy.login({ account: identity.accountName, password: "test-only-pass", captchaId: challenge.id,
      captchaCode: gate.captchas.codeFor(challenge.id)! })
    await done(legacy)
    const originalSession = legacy.runtimeAccount()?.apiToken
    expect(originalSession).toBeTruthy()
    await legacy.selectLocal()
    const restarted = reopen()
    await restarted.init()
    expect(restarted.getState().savedAccounts).toMatchObject([{ accountId: identity.accountId, needsLogin: false }])
    await restarted.resume(identity.accountId)
    await done(restarted)
    expect(restarted.runtimeAccount()?.apiToken === originalSession).toBe(true)
    await restarted.selectLocal()

    const next = make()
    await next.init()
    const list = next.getState().savedAccounts ?? []
    expect(list.map(a => a.accountName)).toEqual(["author-two", "author-one"])
    expect(next.getState().mode).toBe("local")
    expect(JSON.stringify(list)).not.toContain("apiToken")
    expect(await vault.has("desktop:account:password")).toBe(false)
    const [two, one] = list
    if (!one || !two) throw new Error("missing accounts")
    await next.resume(one.accountId)
    await done(next)
    const token = next.runtimeAccount()?.apiToken
    expect(token).toBeTruthy()
    await next.resume(two.accountId)
    await done(next)
    expect(next.getState().accountId).toBe(two.accountId)
    await fetch(`${base}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
    await expect(next.resume(one.accountId)).rejects.toThrow("失效")
    expect(next.getState().writerState).toBe("active")
    await next.logout()
    expect(next.getState().savedAccounts).toMatchObject([{ accountId: one.accountId, needsLogin: true }])
    await next.forget(one.accountId)
    expect(next.getState().savedAccounts).toEqual([])
  }, 30000)

  it("automatically hands off in both directions after a single request, never before saves finish", async () => {
    const root = directory = await mkdtemp(join(tmpdir(), "starsea-auto-handoff-"))
    upstreamServer = createServer((req, res) => {
      let body = ""
      req.on("data", chunk => { body += String(chunk) })
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ protocolVersion: "worldseed.v1", requestId: JSON.parse(body).requestId, ok: true, data: { projects: [] } }))
      })
    })
    await listen(upstreamServer)
    const gate = createAccountGate({ accountsFile: join(root, "users.json"), booksRoot: join(root, "books"),
      syncRoot: join(root, "sync"), serviceToken: "svc", upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}` })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`
    const vault = new FileCredentialVault(join(root, "credentials.json"), { encrypt: v => v, decrypt: v => v })
    const desktop = new DesktopAccountService(root, vault, async () => ({ profiles: [], activeProfileId: "" }), base,
      async () => [], { localBarrier: async () => {}, confirm: async () => false })
    let dirty = true
    desktop.setHandoffGuard(async release => {
      if (dirty) throw new Error("未保存")
      await release()
    })
    const c = await desktop.captcha()
    const login = { account: "auto-handoff", password: "test-only-pass" }
    await desktop.register({ ...login, captchaId: c.id, captchaCode: gate.captchas.codeFor(c.id)!, avatarDataUrl: "data:image/png;base64,aaaa" })
    await vi.waitFor(() => expect(desktop.getState().writerState).toBe("active"))
    const session = await (await fetch(`${base}/auth/auto-login`, { method: "POST", body: JSON.stringify(login) })).json()
    const browser = { apiBaseUrl: base, apiToken: session.apiToken, accountId: session.accountId }
    const { startWebWriter, writerHeaders } = await import("../../../common/web/src/bridge/account-writer.js")
    const workbench = { inert: false }, reload = vi.fn()
    let tick!: () => Promise<void>, button!: { onclick: () => void }
    const device = crypto.randomUUID()
    vi.stubGlobal("localStorage", { getItem: () => device, setItem: vi.fn() })
    vi.stubGlobal("location", { reload })
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: () => !dirty,
      clearInterval: vi.fn(), setInterval: (handler: typeof tick) => { tick = handler; return 1 } })
    vi.stubGlobal("document", { getElementById: () => workbench, querySelectorAll: () => [], body: { append: vi.fn() },
      createElement: (tag: string) => {
        const element = { style: {}, remove: vi.fn(), append: vi.fn(), setAttribute: vi.fn(), onclick: vi.fn() }
        if (tag === "button") button = element
        return element
      } })
    try {
      expect(await startWebWriter(browser)).toBe(false)
      button.onclick()
      await vi.waitFor(() => expect(tick).toBeTypeOf("function"))
      await desktop.pollWriter()
      expect(desktop.getState()).toMatchObject({ writerState: "active", handoffRequested: true })
      await tick()
      expect(reload).not.toHaveBeenCalled()
      dirty = false
      const send = globalThis.fetch
      let lost = false
      try {
        globalThis.fetch = async (url, init) => {
          if (lost && String(url).endsWith("/writer/status")) throw new Error("offline")
          const response = await send(url, init)
          if (String(url).endsWith("/writer/handoff") && response.ok) {
            lost = true
            await response.arrayBuffer()
            throw new Error("lost response")
          }
          return response
        }
        await desktop.pollWriter()
        expect(lost).toBe(true)
        expect(desktop.getState().writerState).toBe("preparing")
      } finally { globalThis.fetch = send }
      await desktop.pollWriter()
      expect(desktop.getState().writerState).toBe("released")
      await tick()
      expect(reload).toHaveBeenCalledOnce()
      expect(await startWebWriter(browser)).toBe(true)
      dirty = true
      await desktop.writer("request")
      await tick()
      await desktop.pollWriter()
      expect(desktop.getState()).toMatchObject({ writerState: "waiting", takeoverPending: true })
      expect(writerHeaders(browser)).toHaveProperty("x-writer-generation")
      dirty = false
      await tick()
      expect(() => writerHeaders(browser)).toThrow("编辑权")
      await desktop.pollWriter()
      expect(desktop.getState()).toMatchObject({ writerState: "active", takeoverPending: false, syncStatus: "synced" })
      await desktop.selectLocal()
    } finally { vi.unstubAllGlobals() }
  }, 30000)

  it("emits visible sync progress after login and completes when it reaches 100%", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-desktop-progress-"))
    upstreamServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })
    await listen(upstreamServer)
    const gate = createAccountGate({
      legacySync: true, // Tests the old Git transport in isolation.
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: join(directory, "books"),
      syncRoot: join(directory, "sync"),
      upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
      serviceToken: "svc",
    })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`
    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }

    const root = join(directory, "device", "appdata")
    const workdir = join(directory, "device", "books")
    await mkdir(root, { recursive: true })
    await mkdir(workdir, { recursive: true })
    await writeFile(join(root, "app-settings.json"), JSON.stringify({
      workDirectories: [workdir],
      activeWorkDirectory: workdir,
    }), "utf8")
    const vault = new FileCredentialVault(join(root, "credentials.json"), {
      encrypt: (value) => value,
      decrypt: (value) => value,
    })
    const service = new DesktopAccountService(
      root,
      vault,
      async () => ({ profiles: [], activeProfileId: "" }),
      base,
    )
    await service.init()
    const updates: ReturnType<DesktopAccountService["getState"]>[] = []
    const unsubscribe = service.onUpdate((state) => { updates.push(state) })

    const afterLogin = await service.register({
      account: "progress-author",
      password: "progress-password",
      captchaId: captcha.id,
      captchaCode: gate.captchas.codeFor(captcha.id),
      avatarDataUrl: "data:image/png;base64,aaaa",
    })
    expect(afterLogin.syncStatus).toBe("syncing")
    expect(afterLogin.syncProgress?.percent).toBeLessThan(100)
    expect(afterLogin.syncStartedAtMs).toBeTypeOf("number")

    await vi.waitFor(() => {
      const state = service.getState()
      if (state.syncStatus !== "synced" && state.syncStatus !== "error" && state.syncStatus !== "offline") {
        throw new Error(`sync still ${state.syncStatus}`)
      }
    }, { timeout: 10_000 })
    const final = service.getState()
    expect(final.syncStatus, final.syncMessage).toBe("synced")
    expect(final.syncProgress).toEqual({ percent: 100, label: "同步完成" })
    const percents = updates
      .filter((state) => state.syncStartedAtMs === afterLogin.syncStartedAtMs && state.syncProgress !== undefined)
      .map((state) => state.syncProgress!.percent)
    expect(percents[0]).toBe(0)
    expect(Math.max(...percents)).toBe(100)
    for (let index = 1; index < percents.length; index += 1) {
      expect(percents[index]!).toBeGreaterThanOrEqual(percents[index - 1]!)
    }
    unsubscribe()
  }, 30_000)

  it("publishes the registered book list so unregistered folders are not synced as books", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-book-manifest-"))
    upstreamServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })
    await listen(upstreamServer)
    const gate = createAccountGate({
      legacySync: true, // Tests the old Git transport in isolation.
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: join(directory, "books"),
      syncRoot: join(directory, "sync"),
      upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
      serviceToken: "svc",
    })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`
    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const session = await (await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: "manifest-author",
        password: "manifest-password",
        captchaId: captcha.id,
        captchaCode: gate.captchas.codeFor(captcha.id),
        avatarDataUrl: "data:image/png;base64,aaaa",
      }),
    })).json() as AuthSession
    const account: DesktopAccountRuntime = {
      apiBaseUrl: base,
      apiToken: session.apiToken,
      accountId: session.accountId,
      accountName: session.accountName,
      keySalt: session.keySalt,
      publicKey: session.publicKey,
      keyVersion: session.keyVersion,
      encryptedApiKeys: session.encryptedApiKeys,
    }
    const bookList: readonly DesktopBookEntry[] = [
      { bookId: "jade-ledger-255c", displayName: "征服吧！我的综漫女仆团！！" },
    ]
    const local = await device(directory, "manifest-device", account, async () => bookList)
    await mkdir(join(local.workdir, "jade-ledger-255c"), { recursive: true })
    await mkdir(join(local.workdir, "quiet-echo-b69d"), { recursive: true })
    await writeFile(join(local.workdir, "jade-ledger-255c", "chapter.md"), "正文", "utf8")
    await writeFile(join(local.workdir, "quiet-echo-b69d", "chapter.md"), "未注册目录", "utf8")

    expect((await local.service.run()).status).toBe("synced")
    const pulled = await (await fetch(`${base}/sync/pull`, {
      headers: { authorization: `Bearer ${session.apiToken}` },
    })).json() as { files: Record<string, string> }
    expect(JSON.parse(pulled.files["account/project-books.json"] ?? "{}")).toEqual({ books: bookList })
    expect(pulled.files["books/w0/jade-ledger-255c/chapter.md"]).toBe("正文")
    expect(pulled.files["books/w0/quiet-echo-b69d/chapter.md"]).toBe("未注册目录")
  })
})

async function device(
  directory: string,
  name: string,
  account: DesktopAccountRuntime,
  readBookList?: () => Promise<readonly DesktopBookEntry[]>,
): Promise<{ root: string, workdir: string, service: DesktopSyncService }> {
  const root = join(directory, name, "appdata")
  const workdir = join(directory, name, "books")
  await mkdir(root, { recursive: true })
  await mkdir(workdir, { recursive: true })
  await writeFile(join(root, "app-settings.json"), JSON.stringify({
    workDirectories: [workdir],
    activeWorkDirectory: workdir,
  }), "utf8")
  const vault = new FileCredentialVault(join(root, "credentials.json"), {
    encrypt: (value) => value,
    decrypt: (value) => value,
  })
  const service = new DesktopSyncService(
    root,
    vault,
    () => account,
    async () => ({ profiles: [], activeProfileId: "" }),
    undefined,
    undefined,
    readBookList,
  )
  return { root, workdir, service }
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve() }) })
}

async function close(server: Server | undefined): Promise<void> {
  if (server === undefined || !server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
  })
}
