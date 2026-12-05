import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer as reservePort } from "node:net"
import { join, resolve } from "node:path"
import { chromium, type Browser, type Page } from "playwright-core"
import { createServer, type ViteDevServer } from "vite"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { PROTOCOL_VERSION, type BackendMethod, type RevisionDraftVersion, type RevisionDraftVersionListResult,
  type SetupInterviewAction, type SynopsisConversationStartResult } from "@starseafolio/contracts"
import { openChapterHarness, type ChapterHarness } from "../../backend/test/helpers/chapter-coordination-harness.js"
import { answerCreativeSetupQuestion, initialCreativeSetupState, openCreativeSetupQuestion } from "../../backend/src/application/chapters/creative-setup-state.js"
import { openProjectDatabase } from "../../backend/src/infrastructure/sqlite/sqlite-database.js"
import { SqliteCreativeSetupRepository } from "../../backend/src/infrastructure/sqlite/repositories/sqlite-creative-setup-repository.js"
import { SqliteSynopsisConversationRepository } from "../../backend/src/infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { HttpWsTransport } from "../../backend/src/transport/http/http-ws-transport.js"

const executable = [process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"], chromium.executablePath(),
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((path): path is string => !!path && existsSync(path))

// Full App and web bridge, real HTTP handler and SQLite; only the initial unanswered question is seeded.
// Both clients and the project registry belong to this test, never to the author's installed workbench.
describe.skipIf(!executable)("scene writing through the web workbench", () => {
  const token = randomUUID()
  const questionId = randomUUID()
  const book = "试写验收：旧站来信"
  const question = "她在窗口前回过头。你记得她的样貌吗？"
  const label = "眼角有一颗小痣"
  let h: ChapterHarness
  let server: ViteDevServer | undefined, transport: HttpWsTransport | undefined, browser: Browser | undefined
  let origin: string, backend: string, sessionId: string

  async function rpc<T>(method: BackendMethod, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`${backend}/rpc`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: h.projectId, workspaceRootRef: h.workspaceRootRef, ...payload } }) })
    const result = await response.json() as { ok: true; data: T } | { ok: false; error: { message: string } }
    if (!result.ok) throw new Error(`${method}: ${result.error.message}`)
    return result.data
  }

  beforeAll(async () => {
    h = await openChapterHarness(book, { creativeSetupReady: false })
    // The transport accepts a configured port; ask the OS rather than using a shared application port.
    const probe = reservePort()
    await new Promise<void>((ok, fail) => { probe.once("error", fail); probe.listen(0, "127.0.0.1", ok) })
    const address = probe.address()
    await new Promise<void>((ok, fail) => probe.close(e => e ? fail(e) : ok()))
    if (!address || typeof address === "string") throw new Error("No loopback port for test")
    transport = new HttpWsTransport(h.facade, { host: "127.0.0.1", port: address.port, auth: { requireToken: true, tokens: [token] }, corsOrigin: "" })
    await transport.listen()
    backend = `http://127.0.0.1:${address.port}`
    sessionId = (await rpc<SynopsisConversationStartResult>("synopsis.conversation.start")).session.sessionId
    const db = await openProjectDatabase(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"))
    try {
      const first = openCreativeSetupQuestion(initialCreativeSetupState("protagonist", 1), randomUUID(), 2)
      const answered = answerCreativeSetupQuestion(first, { questionId: first.pendingQuestion!.id, answer: "话少，喜欢收集旧车票。", now: 3 })
      await new SqliteCreativeSetupRepository(db).save(h.projectId, openCreativeSetupQuestion(answered, questionId, 4))
      await new SqliteSynopsisConversationRepository(db).appendMessage({ projectId: h.projectId, sessionId, messageId: randomUUID(), role: "assistant",
        content: question, choices: [label, "戴一顶旧帽子"].map(text => ({ action: "continue_discuss", label: text, setupQuestionId: questionId })), createdAtMs: Date.now() })
    } finally { await db.destroy() }
    const root = resolve(import.meta.dirname, "..")
    server = await createServer({ root, configFile: resolve(root, "vite.config.ts"), mode: "android", envFile: false,
      cacheDir: join(h.root, "vite"), logLevel: "error", define: {
        "import.meta.env.VITE_WORLDSEED_API_BASE_URL": JSON.stringify("/api"),
        "import.meta.env.VITE_WORLDSEED_BOOKS_ROOT": JSON.stringify(h.root),
      }, server: { host: "127.0.0.1", port: 0, hmr: false, watch: null, proxy: {
        "/api": { target: backend, rewrite: path => path.slice(4) },
      } } })
    await server.listen()
    origin = server.resolvedUrls!.local[0]!
    browser = await chromium.launch({ executablePath: executable, headless: true })
  }, 120000)
  afterAll(async () => {
    try { await browser?.close() } finally {
      try { await server?.close() } finally {
        if (transport) await transport.close(); else await h?.container.close()
        // h.root is the unique OS-temporary directory created by openChapterHarness for this suite.
        if (h) await rm(h.root, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }, 60000)

  const open = async (page: Page, mobile: boolean): Promise<void> => {
    await page.goto(origin)
    const card = page.getByTestId("launcher-book-card").filter({ hasText: book })
    if (mobile) { await card.click(); await page.getByRole("dialog", { name: "书籍操作" }).getByRole("button", { name: "打开", exact: true }).click() }
    else { await card.hover(); await card.getByRole("button", { name: "打开", exact: true }).click() }
  }

  it("keeps each rejected scene verbatim and appends only to the inspected draft on desktop and narrow screens", async () => {
    const model = vi.spyOn(h.container.model, "execute").mockRejectedValue(new Error("Manual actions must not invoke a model"))
    let previous: RevisionDraftVersion | undefined
    for (const width of [1280, 390]) {
      const mobile = width === 390
      const page = await browser!.newPage({ viewport: { width, height: mobile ? 844 : 900 } })
      const sent: Array<{ message: string; setupAction: SetupInterviewAction } & Record<string, unknown>> = []
      const errors: string[] = []
      page.on("pageerror", err => errors.push(err.message))
      // Authenticate the disposable preview only. Do not synthesize any RPC response or issue external requests.
      await page.route("**/*", route => {
        const request = route.request(), url = new URL(request.url())
        if (url.origin !== new URL(origin).origin) return route.abort()
        if (url.pathname !== "/api/rpc") return route.continue()
        const data = request.postDataJSON()
        if (data.method === "synopsis.conversation.send") sent.push(data.payload)
        return route.continue({ headers: { ...request.headers(), authorization: `Bearer ${token}` } })
      })
      try {
        await open(page, mobile)
        const button = (name: string) => page.getByRole("button", { name, exact: true })
        const pause = button("先写一幕"), resume = button("继续原访谈"), confirm = button("已核对当前草稿")
        const check = page.locator(".creation-desk-saved-scene pre")
        const input = page.getByRole("textbox", { name: "这一幕的正文" })
        const chat = page.locator(".creation-desk-composer > textarea")
        const binding = { questionId, sessionId, chapterSequence: 1 }
        await pause.waitFor()
        await chat.fill("这是未发送的访谈答案。")
        await pause.click()
        await input.waitFor()
        expect(await input.inputValue()).toBe("")
        for (const name of [label, `编辑选项：${label}`, "换一批不同选项"]) expect(await button(name).isDisabled()).toBe(true)
        if (!previous) {
          const first = "  他把末班车票塞进信封。\n\n　　信没有封口。  \n"
          await input.fill(first)
          expect(await resume.isDisabled()).toBe(true)
          await button("保存这一幕").click()
          await expect.poll(() => check.textContent()).toBe(first)
          await expect.poll(() => input.inputValue()).toBe("")
          const session = (await rpc<SynopsisConversationStartResult>("synopsis.conversation.list")).session
          previous = await rpc<RevisionDraftVersion>("chapter.revision.draftVersion.read", { versionId: session.draftVersionId })
          expect(sent[1]).toMatchObject({ message: first, setupAction: { ...binding, kind: "save", expectedVersionId: null } })
        }
        await expect.poll(() => check.textContent()).toBe(previous.body)
        const next = `　　${mobile ? "他转过背去。" : "她把信推回窗口。"}\n\n  雨又落了下来。  \n`
        await input.fill(next)
        // Independent editor updates the SAME version through the real HTTP endpoint.
        const heading = `第一章 ${mobile ? "旧站的雨" : "旧站来信"}`
        const edited = `${previous.body}\n另一位作者补了一行（${width}）。  `
        await rpc("chapter.updateRevision", { revisionTaskId: previous.revisionTaskId, draftVersionId: previous.versionId, heading, body: edited })
        const revised = await rpc<RevisionDraftVersion>("chapter.revision.draftVersion.read", { versionId: previous.versionId })
        expect(revised.bodyDigest).not.toBe(previous.bodyDigest)
        const count = sent.length
        await button("追加这一幕").click()
        await confirm.waitFor()
        expect(sent[count]).toMatchObject({ message: next, setupAction: { ...binding, kind: "save", expectedVersionId: previous.versionId, expectedBodyDigest: previous.bodyDigest } })
        await expect.poll(() => check.textContent()).toBe(edited)
        expect(await input.inputValue()).toBe(next)
        expect(await button("追加这一幕").isDisabled()).toBe(true)
        if (mobile) {
          // Reload the tab and reopen this book; neither the rejected buffer nor its old base is lost.
          await open(page, mobile)
          await confirm.waitFor()
          expect(await input.inputValue()).toBe(next)
          expect(await button("追加这一幕").isDisabled()).toBe(true)
        }
        await confirm.click()
        await button("追加这一幕").click()
        const combined = `${edited}\n\n${next}`
        await expect.poll(() => check.textContent()).toBe(combined)
        await expect.poll(() => input.inputValue()).toBe("")
        const { versions } = await rpc<RevisionDraftVersionListResult>("chapter.revision.draftVersion.list", { revisionTaskId: previous.revisionTaskId })
        expect(versions.at(-2)).toMatchObject({ versionId: previous.versionId, heading, body: edited })
        expect(versions.at(-1)).toMatchObject({ parentVersionId: previous.versionId, heading, body: combined, source: "manual" })
        previous = versions.at(-1)!
        await resume.click(); await pause.waitFor()
        expect(await button(label).isEnabled()).toBe(true)
        expect(await page.getByText(question, { exact: true }).isVisible()).toBe(true)
        if (!mobile) expect(await chat.inputValue()).toBe("这是未发送的访谈答案。")
        expect(sent.map(x => x.setupAction.kind)).toEqual(mobile ? ["pause", "save", "save", "resume"] : ["pause", "save", "save", "save", "resume"])
        for (const payload of sent) {
          expect(Object.keys(payload).sort()).toEqual(["message", "projectId", "setupAction", "workspaceRootRef"])
          expect(payload.setupAction).toMatchObject(binding)
        }
        expect(await rpc("chapter.list")).toEqual([])
        expect(errors).toEqual([])
        expect(model).not.toHaveBeenCalled()
      } finally { await page.close() }
    }
  }, 180000)
})
