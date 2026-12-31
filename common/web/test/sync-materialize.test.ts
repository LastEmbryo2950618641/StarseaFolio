import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createAccountGate } from "../server/account-gate.mjs"
import { createSyncMaterializer } from "../server/sync-materialize.mjs"

const serviceToken = "service-token"
const avatar = "data:image/png;base64,aaaa"

describe("sync snapshot materialization", () => {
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

  it("materializes synced books into the account bookshelf and registers new ones once", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-materialize-"))
    const registered: { projectId: string, displayName: string, workspaceRootRef: string }[] = []
    upstreamServer = createServer((req, res) => {
      void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        requestId: string
        method: string
        payload: Record<string, string>
      }
      expect(req.headers.authorization).toBe(`Bearer ${serviceToken}`)
      if (body.method === "project.list") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          protocolVersion: "worldseed.v1",
          requestId: body.requestId,
          ok: true,
          data: {
            projects: registered.map((item) => ({
              projectId: item.projectId,
              displayName: item.displayName,
              workspaceRootRef: item.workspaceRootRef,
              lastOpenedAtMs: 1,
            })),
          },
        }))
        return
      }
      if (body.method === "project.create") {
        registered.push({
          projectId: body.payload.projectId as string,
          displayName: body.payload.displayName as string,
          workspaceRootRef: body.payload.workspaceRootRef as string,
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          protocolVersion: "worldseed.v1",
          requestId: body.requestId,
          ok: true,
          data: { projectId: body.payload.projectId },
        }))
        return
      }
      if (body.method === "project.rename") {
        const target = registered.find((item) => item.projectId === body.payload.projectId)
        if (target !== undefined) target.displayName = body.payload.displayName as string
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          protocolVersion: "worldseed.v1",
          requestId: body.requestId,
          ok: true,
          data: { displayName: body.payload.displayName },
        }))
        return
      }
      res.writeHead(404)
      res.end()
      })()
    })
    const upstream = `http://127.0.0.1:${String(await listen(upstreamServer))}`
    const booksRoot = join(directory, "books")
    const createMaterializer = createSyncMaterializer as unknown as (options: Record<string, unknown>) => {
      materialize: (accountId: string, files: Record<string, string>) => Promise<void>
    }
    const materializer = createMaterializer({ booksRoot, upstream, serviceToken })
    const accountId = "936e0ed0c9ee11a4"
    const bookManifest = {
      books: [
        { bookId: "amber-meadow-872e", displayName: "琥珀之野" },
        { bookId: "azure-bridge-0dfc", displayName: "苍蓝之桥" },
      ],
    }
    const files = {
      "account/model-profiles.json": "{}",
      "account/project-books.json": JSON.stringify(bookManifest),
      "books/w0/_held-folio/jade-ledger-255c/.folio/host.json": "{}",
      "books/w0/amber-meadow-872e/sessions/abc123.json": "{}",
      "books/w0/amber-meadow-872e/设定集/作品简介.md": "# 琥珀之野\n\n简介",
      "books/w0/amber-meadow-872e/章节正文/第一章.md": "第一章正文",
      "books/w0/azure-bridge-0dfc/设定集/作品简介.md": "# 作品简介\n\n模板简介",
      "books/w0/azure-bridge-0dfc/世界推演规则/人物设定.md": "b64:" + Buffer.from("人物设定", "utf8").toString("base64"),
      "books/w0/quiet-echo-b69d/设定集/作品简介.md": "# 未注册的工作目录",
    }

    await materializer.materialize(accountId, files)
    expect(registered).toHaveLength(2)
    expect(registered.map((item) => item.displayName)).toEqual(["琥珀之野", "苍蓝之桥"])
    const shelf = join(booksRoot, "accounts", accountId)
    expect(await readFile(join(shelf, "amber-meadow-872e", "章节正文", "第一章.md"), "utf8")).toBe("第一章正文")
    expect(await readFile(join(shelf, "azure-bridge-0dfc", "世界推演规则", "人物设定.md"), "utf8")).toBe("人物设定")
    expect(registered.some((item) => item.workspaceRootRef.includes("_held-folio"))).toBe(false)
    expect(registered.some((item) => item.workspaceRootRef.includes("quiet-echo-b69d"))).toBe(false)
    await expect(readFile(join(shelf, "quiet-echo-b69d", "设定集", "作品简介.md"), "utf8")).rejects.toThrow()

    await materializer.materialize(accountId, {
      ...files,
      "account/project-books.json": JSON.stringify({
        books: [
          { bookId: "amber-meadow-872e", displayName: "琥珀之野·修订" },
          { bookId: "azure-bridge-0dfc", displayName: "苍蓝之桥" },
        ],
      }),
      "books/w0/amber-meadow-872e/章节正文/第一章.md": "修订后的第一章",
    })
    expect(registered).toHaveLength(2)
    expect(registered[0]?.displayName).toBe("琥珀之野·修订")
    expect(await readFile(join(shelf, "amber-meadow-872e", "章节正文", "第一章.md"), "utf8")).toBe("修订后的第一章")
  })

  it("does not register folders when the sync snapshot has no authoritative book manifest", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-no-manifest-"))
    const registered: { projectId: string, displayName: string, workspaceRootRef: string }[] = []
    upstreamServer = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { requestId: string, method: string, payload: Record<string, string> }
        if (body.method === "project.list") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({
            protocolVersion: "worldseed.v1",
            requestId: body.requestId,
            ok: true,
            data: { projects: registered },
          }))
          return
        }
        if (body.method === "project.create") {
          registered.push({
            projectId: body.payload.projectId as string,
            displayName: body.payload.displayName as string,
            workspaceRootRef: body.payload.workspaceRootRef as string,
          })
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ protocolVersion: "worldseed.v1", requestId: body.requestId, ok: true, data: {} }))
          return
        }
        res.writeHead(404)
        res.end()
      })()
    })
    const upstream = `http://127.0.0.1:${String(await listen(upstreamServer))}`
    const createMaterializer = createSyncMaterializer as unknown as (options: Record<string, unknown>) => {
      materialize: (accountId: string, files: Record<string, string>) => Promise<void>
    }
    const materializer = createMaterializer({ booksRoot: join(directory, "books"), upstream, serviceToken })
    await materializer.materialize("936e0ed0c9ee11a4", {
      "books/w0/quiet-echo-b69d/设定集/作品简介.md": "# 未注册的工作目录",
    })
    expect(registered).toHaveLength(0)
  })

  it("materializes pushed snapshots through the account gate", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-gate-materialize-"))
    const materialized: { accountId: string, files: Record<string, string> }[] = []
    const createGate = createAccountGate as unknown as (options: Record<string, unknown>) => {
      server: Server
      captchas: { codeFor: (id: string) => string | undefined }
    }
    const gate = createGate({
      legacySync: true,
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: directory,
      syncRoot: join(directory, "sync"),
      upstream: "http://127.0.0.1:1",
      serviceToken,
      materializer: {
        materialize: (accountId: string, files: Record<string, string>) => {
          materialized.push({ accountId, files })
          return Promise.resolve()
        },
      },
    })
    gateServer = gate.server
    const base = `http://127.0.0.1:${String(await listen(gateServer))}`
    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const auth = await (await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: "materialize-author",
        password: "password-123",
        captchaId: captcha.id,
        captchaCode: gate.captchas.codeFor(captcha.id),
        avatarDataUrl: avatar,
      }),
    })).json() as { apiToken: string }
    const files = { "books/w0/test-book/设定集/作品简介.md": "# 测试书" }
    const push = await fetch(`${base}/sync/push`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${auth.apiToken}` },
      body: JSON.stringify({ parent: null, files, message: "sync" }),
    })
    expect(push.status).toBe(200)
    expect(materialized).toHaveLength(1)
    expect(materialized[0]?.files).toEqual(files)
  })
})

async function listen(server: Server): Promise<number> {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { resolveListen((server.address() as { port: number }).port) })
  })
}

async function close(server: Server | undefined): Promise<void> {
  if (server === undefined) return
  await new Promise<void>((resolveClose) => server.close(() => { resolveClose() }))
}
