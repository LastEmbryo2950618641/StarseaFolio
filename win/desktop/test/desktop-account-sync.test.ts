import { createServer, type Server } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createAccountGate } from "../../../common/web/server/account-gate.mjs"
import { FileCredentialVault } from "../src/main/credential-vault.js"
import { DesktopSyncService, type DesktopAccountRuntime } from "../src/main/sync-service.js"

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
})

async function device(
  directory: string,
  name: string,
  account: DesktopAccountRuntime,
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
