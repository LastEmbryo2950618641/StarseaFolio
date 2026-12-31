import { randomUUID, createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { BackendContainer, BackendFacade, HttpWsTransport } from "../../backend/src/index.js"
import { openChapterHarness, seedCommittedChapter } from "../../backend/test/helpers/chapter-coordination-harness.js"
import { createAccountGate } from "../server/account-gate.mjs"
import { createAccountWriter } from "../server/account-writer.mjs"
import { AccountLibrary } from "../../../win/desktop/src/main/account-library.js"
import { FileCredentialVault } from "../../../win/desktop/src/main/credential-vault.js"
import { PROTOCOL_VERSION } from "@starseafolio/contracts"

it("keeps an unconfirmed owner across restart and fences stale requests during and after handoff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "writer-"))
  const account = "0123456789abcdef",
    a = { "x-writer-device": randomUUID() },
    b = { "x-writer-device": randomUUID() }
  let writer = createAccountWriter(dir, async () => {
    throw new Error("server offline")
  })
  try {
    const owner = writer.claim(account, "a", a, "claim", "desktop")
    const first = { ...a, "x-writer-generation": owner.generation }
    expect(writer.claim(account, "b", b, "request", "web").owned).toBe(false)
    expect(writer.claim(account, "a", first, "status").requested).toBe(true)
    await expect(writer.checkpoint(account, "a", first, true)).rejects.toThrow("server offline")
    writer.close()
    let unblock!: () => void
    const wait = new Promise<void>((r) => {
      unblock = r
    })
    writer = createAccountWriter(dir, () => wait)
    expect(writer.claim(account, "b", b, "claim", "web").owned).toBe(false)
    const inFlight = writer.run(account, "a", first, async () => {
      await expect(writer.checkpoint(account, "a", first, true)).rejects.toThrow("请求未完成")
    })
    await inFlight
    const cancelled = writer.checkpoint(account, "a", first, true, true)
    writer.claim(account, "b", b, "cancel", "web")
    unblock()
    await expect(cancelled).rejects.toThrow("取消")
    expect(writer.claim(account, "a", first, "status")).toMatchObject({owned:true, requested:false})
    writer.claim(account, "b", b, "request", "web")
    const release = writer.checkpoint(account, "a", first, true, true)
    await expect(writer.run(account, "a", first, async () => true)).rejects.toThrow("交接")
    expect(await release).toEqual({ version: 1, released: true })
    expect(() => writer.claim(account, "third", { "x-writer-device": randomUUID() }, "claim", "web")).toThrow("保留")
    expect(writer.claim(account, "b", b, "renew", "web")).toMatchObject({ available: true })
    expect(writer.claim(account, "b", b, "claim", "web")).toMatchObject({ owned: true, version: 1, requested: false })
    expect(await writer.checkpoint(account, "a", first, true)).toEqual({ version: 1, released: true })
    expect(writer.claim(account, "a", a, "claim", "desktop").owned).toBe(false)
    await expect(writer.run(account, "a", first, async () => true)).rejects.toThrow("编辑权")
    expect(writer.claim("fedcba9876543210", "a", a, "claim", "desktop").owned).toBe(true)
  } finally {
    writer.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it("moves a real desktop chapter and cover, edits over HTTP, then hands the same project back to desktop", async () => {
  const source = await openChapterHarness("交接测试")
  const dir = await mkdtemp(join(tmpdir(), "writer-http-")),
    booksRoot = join(dir, "books")
  const backend = await BackendContainer.open({
    applicationDataRoot: dir,
    promptPackageRoot: resolve("common/packages/prompt-contracts"),
  })
  const serviceToken = "unit-test-only",
    facade = new BackendFacade(backend, { automaticEvolutionEnabled: false })
  const transport = new HttpWsTransport(facade, {
    host: "127.0.0.1",
    port: 0,
    auth: { tokens: [serviceToken], requireToken: true },
    corsOrigin: "*",
  })
  const serverAddress = await transport.listen()
  const gate = createAccountGate({
    accountsFile: join(dir, "accounts.json"),
    booksRoot,
    upstream: `http://127.0.0.1:${serverAddress.port}`,
    serviceToken,
  })
  await new Promise<void>((done) => gate.server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${(gate.server.address() as { port: number }).port}`
  try {
    await seedCommittedChapter(source)
    await source.container.getCurrentRuntime()!.waitForHistoryWrites()
    await mkdir(join(source.workspaceRootRef, ".worldseed"), { recursive: true })
    await writeFile(join(source.workspaceRootRef, ".worldseed/cover.jpg"), "cover")
    const c = gate.captchas.issue()
    const reg = await fetch(base + "/auth/register", {
      method: "POST",
      body: JSON.stringify({
        account: "alice",
        password: "test-password",
        avatarDataUrl: "data:image/png;base64,aaaa",
        captchaId: c.id,
        captchaCode: gate.captchas.codeFor(c.id),
      }),
    })
    const auth = await reg.json()
    expect(reg.status).toBe(200)
    const oldRoot = join(auth.booksRoot, "sample"),
      oldId = randomUUID()
    await backend.createProject({ projectId: oldId, displayName: "交接测试", workspaceRootRef: oldRoot })
    await cp(source.workspaceRootRef, oldRoot, { recursive: true })
    await gate.store.syncPush(auth.accountId, {
      files: {
        "account/project-books.json": JSON.stringify({ books: [{ bookId: "sample", displayName: "交接测试" }] }),
      },
    })
    const logged = await (
      await fetch(base + "/auth/auto-login", {
        method: "POST",
        body: JSON.stringify({ account: "alice", password: "test-password" }),
      })
    ).json()
    const device = randomUUID()
    const headers: Record<string, string> = { authorization: `Bearer ${logged.apiToken}`, "x-writer-device": device }
    const web = (path: string, body: unknown = {}, extra = {}) =>
      fetch(base + path, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      })
    const rpc = async (method: string, payload: unknown) =>
      (await web("/rpc", { requestId: randomUUID(), protocolVersion: PROTOCOL_VERSION, method, payload })).json()
    const vault = new FileCredentialVault(join(dir, "test-vault.json"), { encrypt: (x) => x, decrypt: (x) => x })
    const progress: import("@starseafolio/contracts").DesktopSyncProgress[] = []
    const desktop = new AccountLibrary(
      source.applicationDataRoot,
      vault,
      () => ({ ...auth, apiBaseUrl: base }),
      async () => [
        {
          projectId: source.projectId,
          workspaceRootRef: source.workspaceRootRef,
          displayName: "交接测试",
          bookId: "sample",
        },
      ],
      { localBarrier: () => source.facade.accountBarrier(), confirm: async () => true },
      (value) => { progress.push(value) },
    )
    // Lose the first chunk ACK after the server has stored the body. Retrying must reuse
    // the pending migration, not register a second book or expose the half-written one.
    const transportFetch = globalThis.fetch
    let interrupted = false
    try {
      globalThis.fetch = async (url, init) => {
        const response = await transportFetch(url, init)
        if (!interrupted && String(url).endsWith("/writer/chunk")) {
          interrupted = true
          expect(response.status).toBe(200)
          await response.arrayBuffer()
          throw new Error("连接中断")
        }
        return response
      }
      await expect(desktop.connect(auth.booksRoot)).rejects.toThrow("连接中断")
    } finally {
      globalThis.fetch = transportFetch
    }
    expect((await backend.listProjects()).map((p) => p.projectId)).toEqual([oldId])
    expect((await (await web("/writer/claim")).json()).owned).toBe(false)
    await expect(desktop.checkpoint(true)).rejects.toThrow("迁移")
    expect(progress.some(p => p.upload && p.upload.uploadedBytes > 0)).toBe(false)
    progress.length = 0
    await desktop.connect(auth.booksRoot)
    const samples = progress.flatMap(p => p.upload ? [p.upload] : [])
    const total = samples[0]?.totalBytes
    expect(total).toBeGreaterThan(0)
    expect(samples[0]?.uploadedBytes).toBe(0)
    expect(samples.every(s => s.totalBytes === total && s.uploadedBytes <= s.totalBytes)).toBe(true)
    expect(samples.some(s => (s.bytesPerSecond ?? 0) > 0)).toBe(true)
    expect(samples.at(-1)).toMatchObject({ verifying: true, uploadedBytes: total })
    expect(progress.every(p => p.percent < 100)).toBe(true)
    expect(await readFile(join(oldRoot, ".worldseed/cover.jpg"), "utf8")).toBe("cover")
    expect((await backend.listProjects()).map((p) => p.projectId)).toEqual([source.projectId])
    const first = desktop.headers()
    expect((await web("/rpc")).status).toBe(423)
    expect((await web("/sync/push")).status).toBe(423)
    expect((await (await web("/writer/request")).json()).owned).toBe(false)
    await desktop.poll()
    expect(desktop.requested).toBe(true)
    const work = backend.activity.begin()
    await expect(desktop.checkpoint(true)).rejects.toThrow("创作")
    work.finish()
    await desktop.checkpoint(true)
    const owner = await (await web("/writer/claim")).json()
    expect(owner.owned).toBe(true)
    headers["x-writer-generation"] = owner.generation
    expect((await web("/rpc", {}, { ...first, authorization: `Bearer ${auth.apiToken}` })).status).toBe(423)
    const listing = await rpc("project.list", {})
    expect(listing.data.projects).toHaveLength(1)
    const { projectId, workspaceRootRef } = listing.data.projects[0]
    expect(projectId).toBe(source.projectId)
    expect((await rpc("project.open", { workspaceRootRef })).ok).toBe(true)
    expect((await rpc("chapter.list", { workspaceRootRef, projectId })).data).toHaveLength(1)
    expect((await (await web("/cover", { workspaceRootRef })).json()).dataUrl).toBe("data:image/jpeg;base64,Y292ZXI=")
    const newCover = "data:image/png;base64,Ym9vaw=="
    expect((await web("/cover", { workspaceRootRef, dataUrl: newCover })).status).toBe(200)
    const target = { workspaceRootRef, projectId, relativePath: "设定集/作品简介.md" }
    const saved = await rpc("workspace.save", { ...target, content: "# 作品简介\n网页修改" })
    expect(saved.ok, JSON.stringify(saved.error)).toBe(true)
    expect((await web("/writer/release")).status).toBe(200)
    await desktop.connect(auth.booksRoot, true)
    expect(await desktop.cover(workspaceRootRef)).toBe(newCover)
    const result = await desktop.invoke({
      method: "workspace.read",
      requestId: randomUUID(),
      protocolVersion: PROTOCOL_VERSION,
      payload: target,
    })
    expect(result).toMatchObject({ ok: true, data: { content: "# 作品简介\n网页修改" } })
    const chunk = Buffer.from("broken")
    const extra = {
      authorization: `Bearer ${auth.apiToken}`,
      ...desktop.headers(),
      "x-import-id": randomUUID(),
      "x-import-offset": "0",
      "x-import-sha256": createHash("sha256").update(chunk).digest("hex"),
    }
    expect((await web("/writer/chunk", chunk, extra)).status).toBe(200)
    expect((await web("/writer/commit", { bytes: chunk.length, sha256: "wrong" }, extra)).status).toBe(409)
    await expect(desktop.checkpoint(true)).rejects.toThrow("迁移")
    expect((await web("/rpc")).status).toBe(423)
  } finally {
    await new Promise<void>((done) => gate.server.close(() => done()))
    await transport.close()
    await source.facade.close()
    await rm(dir, { recursive: true, force: true })
    await rm(source.root, { recursive: true, force: true })
  }
}, 60000)
