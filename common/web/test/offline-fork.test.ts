import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { BackendContainer, BackendFacade, HttpWsTransport } from "../../backend/src/index.js"
import { openChapterHarness, seedCommittedChapter } from "../../backend/test/helpers/chapter-coordination-harness.js"
import { createAccountGate as makeGate } from "../server/account-gate.mjs"
import type {Server} from "node:http"
import type {DesktopAccountRuntime} from "../../../win/desktop/src/main/sync-service.js"
const createAccountGate = makeGate as (input:Record<string,string>)=>{server:Server,captchas:{issue():{id:string},codeFor(id:string):string},store:{readProfiles(id:string):Promise<{profiles:{model:string}[]}>}}
import { AccountLibrary } from "../../../win/desktop/src/main/account-library.js"
import { FileCredentialVault } from "../../../win/desktop/src/main/credential-vault.js"
import { decide } from "../../../win/desktop/src/main/book-reconcile.js"
import { PROTOCOL_VERSION } from "@starseafolio/contracts"

it("distinguishes offline edits from deletions and first contact", () => {
  expect(decide("a", "b", "a")).toBe("push")
  expect(decide("a", "a", "b")).toBe("pull")
  expect(decide("a", "b", "c")).toBe("fork")
  expect(decide("a", "b", null)).toBe("fork")
  expect(decide(undefined, "a", "b")).toBe("fork")
  expect(decide("a", null, "b")).toBe("pull")
  expect(decide("a", "a", null)).toBe("delete-local")
  expect(decide("a", "b", "b")).toBe("same")
})
it("two independent desktops, offline divergence, defer, fork and return server original", async () => {
  const src = await openChapterHarness("离线小说")
  const dir = await mkdtemp(join(tmpdir(), "replica-e2e-"))
  const promptPackageRoot = resolve("common/packages/prompt-contracts")
  const cloud = await BackendContainer.open({ applicationDataRoot: dir, promptPackageRoot })
  const server = new BackendFacade(cloud, { automaticEvolutionEnabled: false })
  const other = await BackendContainer.open({ applicationDataRoot: join(dir, "b"), promptPackageRoot })
  const b = new BackendFacade(other, { automaticEvolutionEnabled: false })
  const transport = new HttpWsTransport(server, {
    host: "127.0.0.1",
    port: 0,
    auth: { tokens: ["test"], requireToken: true },
    corsOrigin: "*",
  })
  const address = await transport.listen()
  const gate = createAccountGate({
    accountsFile: join(dir, "accounts.json"),
    booksRoot: join(dir, "cloud"),
    upstream: `http://127.0.0.1:${String(address.port)}`,
    serviceToken: "test",
  })
  await new Promise<void>((r) => { gate.server.listen(0, "127.0.0.1", r) })
  const base = `http://127.0.0.1:${String((gate.server.address() as {port:number}).port)}`
  try {
    await seedCommittedChapter(src)
    await src.container.getCurrentRuntime()?.waitForHistoryWrites()
    const cap = gate.captchas.issue()
    const auth = await (
      await fetch(base + "/auth/register", {
        method: "POST",
        body: JSON.stringify({
          account: "replica-user",
          password: "sample-only-123",
          captchaId: cap.id,
          captchaCode: gate.captchas.codeFor(cap.id),
          avatarDataUrl: "data:image/png;base64,aaaa",
        }),
      })
    ).json() as DesktopAccountRuntime & {booksRoot:string}
    let accept = false,
      calls = 0
    const profiles = await src.container.modelProfiles.read()
    const configured = {
      ...profiles,
      profiles: profiles.profiles.map((p) => ({
        ...p,
        apiKey: "not-a-real-key",
        hasApiKey: true,
        model: "local-model",
      })),
    }
    const models = {
      read: () => Promise.resolve(configured),
      save: () => Promise.reject(new Error("unexpected update")),
      choose: () => Promise.resolve("push" as const),
    }
    const make = (name: string, facade: BackendFacade, container: BackendContainer) =>
      new AccountLibrary(
        dir,
        new FileCredentialVault(join(dir, name + ".json"), { encrypt: (v) => v, decrypt: (v) => v }),
        () => ({ ...auth, apiBaseUrl: base }),
        async () =>
          (await container.listProjects()).map((p) => ({
            projectId: p.projectId,
            bookId: p.projectId,
            displayName: "离线小说",
            workspaceRootRef: p.workspaceRootRef,
          })),
        {
          models,
          confirm: () => Promise.resolve(true),
          localBarrier: () => facade.accountBarrier(),
          replica: {
            local: async (account, request) => {
              const res = await facade.handle({
                method: "project.replica",
                protocolVersion: PROTOCOL_VERSION,
                requestId: randomUUID(),
                payload: { account, root: join(dir, name + "-work"), request },
              })
              if (!res.ok) throw Error(res.error.message)
              return res.data
            },
            fork: () => {
              calls++
              return Promise.resolve(accept)
            },
          },
        },
        () => {},
      )
    const A = make("A", src.facade, src.container),
      B = make("B", b, other)
    const root = auth.booksRoot
    await A.connect(root)
    const synced = await gate.store.readProfiles(auth.accountId)
    expect(synced.profiles[0].model).toBe("local-model")
    expect(JSON.stringify(synced)).not.toContain("not-a-real-key")
    await expect(B.connect(root)).rejects.toThrow("接管")
    await expect(B.connect(root, true)).rejects.toThrow("自动接管")
    await A.poll()
    expect(A.requested).toBe(true)
    await writeFile(join(src.workspaceRootRef, "设定集", "作品简介.md"), "交接前最后一次改动")
    await A.checkpoint(true, true)
    expect(await B.poll()).toBe(true)
    await B.connect(root)
    expect(await readFile(join(dir, "B-work", src.projectId, "设定集", "作品简介.md"), "utf8")).toBe("交接前最后一次改动")
    await B.checkpoint(true)
    const id = src.projectId
    const path = (w: string) => join(w, "设定集", "作品简介.md")
    const localB = join(dir, "B-work", id)
    await writeFile(path(src.workspaceRootRef), "A 修改")
    await writeFile(path(localB), "B 修改")
    await A.connect(root)
    await A.checkpoint(true)
    await expect(B.connect(root)).rejects.toThrow("冲突")
    expect(await readFile(path(localB), "utf8")).toBe("B 修改")
    expect(await readFile(path(join(root, id)), "utf8")).toBe("A 修改")
    accept = true
    const originalFetch = globalThis.fetch
    let lost = false
    try {
      globalThis.fetch = async (url, init) => {
        const response = await originalFetch(url, init)
        if (
          !lost &&
          typeof url === "string" && url.endsWith("/writer/replica") &&
          typeof init?.body === "string" && (JSON.parse(init.body) as {op:string}).op === "install" &&
          response.ok
        ) {
          lost = true
          await response.arrayBuffer()
          throw new Error("分支回执丢失")
        }
        return response
      }
      await expect(B.connect(root)).rejects.toThrow("分支回执丢失")
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(await readFile(path(localB), "utf8")).toBe("B 修改")
    expect(await cloud.listProjects()).toHaveLength(2)
    await expect(B.checkpoint(true)).rejects.toThrow("未确认")
    await expect(A.connect(root)).rejects.toThrow("接管")
    await B.connect(root)
    expect(calls).toBe(2)
    expect(await readFile(path(localB), "utf8")).toBe("A 修改")
    const list = await other.listProjects()
    expect(list).toHaveLength(2)
    const fork = list.find((p) => p.projectId !== id)
    if (!fork) throw new Error("独立书籍未注册")
    expect(await readFile(path(fork.workspaceRootRef), "utf8")).toBe("B 修改")
    expect(await readFile(path(join(root, fork.projectId)), "utf8")).toBe("B 修改")
    for (const p of list) {
      for (const method of ["project.open", "chapter.list", "history.list"]) {
        const resp = await b.handle({
          protocolVersion: PROTOCOL_VERSION,
          requestId: randomUUID(),
          method,
          payload:
            method === "project.open"
              ? { workspaceRootRef: p.workspaceRootRef }
              : { projectId: p.projectId, workspaceRootRef: p.workspaceRootRef },
        })
        expect(resp.ok, JSON.stringify(resp.ok ? "" : resp.error)).toBe(true)
        if (resp.ok && method === "chapter.list") expect(resp.data).toHaveLength(1)
      }
    }
    await B.checkpoint(true)
    await A.connect(root)
    expect(await src.container.listProjects()).toHaveLength(2)
    expect(calls).toBe(2)
    await A.checkpoint(true)
  } finally {
    await new Promise<void>((r) => { gate.server.close(() => { r() }) })
    await transport.close()
    await b.close()
    await src.facade.close()
    await rm(dir, { recursive: true, force: true })
    await rm(src.root, { recursive: true, force: true })
  }
}, 120000)
