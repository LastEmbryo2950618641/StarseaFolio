import { existsSync } from "node:fs"
import { Server as HttpServer } from "node:http"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { chromium, type Browser, type Page } from "playwright-core"
import { createServer, type ViteDevServer } from "vite"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type {} from "./synopsis-choice.fixture.js"

// Isolated headless fixture only: never attach to the desktop or call a backend/model.
const executable = [
  process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"], chromium.executablePath(),
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((path): path is string => path !== undefined && existsSync(path))

describe.skipIf(executable === undefined)("synopsis choice DOM fixture", () => {
  let server: ViteDevServer | undefined
  let browser: Browser | undefined
  let page: Page
  let url: string
  let errors: string[]

  beforeAll(async () => {
    const fixturePath = resolve(import.meta.dirname, "synopsis-choice.fixture.tsx").replaceAll("\\", "/")
    server = await createServer({
      configFile: false, root: resolve(import.meta.dirname, ".."),
      cacheDir: resolve(tmpdir(), `worldseed-choice-vite-${String(process.pid)}`),
      esbuild: { jsx: "automatic" },
      server: {
        host: "127.0.0.1", port: 0, fs: { allow: [resolve(import.meta.dirname, "../../..")] },
        // This static fixture needs neither file watching nor speculative transforms.
        watch: null, preTransformRequests: false,
      },
      plugins: [{
        name: "isolated-choice-fixture",
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url === "/favicon.ico") { response.statusCode = 204; response.end(); return }
            if (request.url?.split("?")[0] !== "/choice-fixture") { next(); return }
            response.setHeader("Content-Type", "text/html")
            response.end(`<html><head><title>StarseaFolio choice fixture</title></head><body><div id="root" style="height:100vh"></div><script type="module" src="/@fs/${fixturePath}"></script></body></html>`)
          })
        },
      }],
    })
    await server.listen()
    const origin = server.resolvedUrls?.local[0]
    if (origin === undefined || executable === undefined) throw new Error("Choice fixture needs a local Vite URL and Chromium executable")
    url = `${origin}choice-fixture`
    browser = await chromium.launch({ executablePath: executable, headless: true })
  }, 30000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      // Stop the client first, then clear HTTP keep-alive sockets before Vite drains its work.
      const httpServer = server?.httpServer
      if (httpServer instanceof HttpServer) httpServer.closeAllConnections()
      await server?.close()
    }
  }, 30000)
  beforeEach(async () => {
    if (browser === undefined) throw new Error("Fixture browser did not start")
    page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
    errors = []
    page.on("pageerror", (error) => { errors.push(error.message) })
    page.on("console", (entry) => { if (entry.type() === "error") errors.push(entry.text()) })
    await page.goto(url, { waitUntil: "commit" })
    await page.locator(".synopsis-choice-group").last().waitFor({ timeout: 55000 })
  }, 60000)
  afterEach(async () => {
    await page.close()
    expect(errors).toEqual([])
  })

  const latest = () => page.locator(".synopsis-choice-group").last()
  const draft = () => page.locator(".creation-desk-composer > textarea")
  const selected = (label: string) => latest().getByRole("button", { name: label, exact: true })
  const edit = (label: string) => latest().getByRole("button", { name: `编辑选项：${label}`, exact: true })
  const sent = () => page.evaluate(() => window.choiceFixture.sent)

  // Use the real workbench with its in-memory demo book, never the author's desktop bridge.
  const openWorkbench = async () => {
    await page.goto(new URL("/", url).href, { waitUntil: "commit" })
    await page.locator('[data-tree-path="设定集"] .tree-row-main').waitFor({ timeout: 45000 })
    await page.getByTestId("model-config-trigger").getByText("DeepSeek").waitFor()
  }

  it("opens file-tree clicks and double clicks in the editor and only explicit previews in the sidebar", async () => {
    await openWorkbench()
    const row = (path: string) => page.locator(`[data-tree-path="${path}"] > .tree-row-main`)
    const editor = page.locator(".editor-area")
    const panel = page.getByTestId("md-side-panel")
    const preview = page.getByRole("menuitem", { name: "侧边栏打开" })
    const copy = page.getByRole("menuitem", { name: "复制绝对路径" })
    const city = row("设定集/盐雾城.md"), harbor = row("参考文件/港口航运参考.md")
    await row("设定集").click({ button: "right" })
    await copy.waitFor()
    expect(await preview.count()).toBe(0)
    await page.keyboard.press("Escape")
    await row("设定集").click()
    await row("参考文件").click()
    await city.click()
    await editor.getByRole("heading", { name: "盐雾城" }).waitFor()
    expect(await panel.count()).toBe(0)
    await harbor.dblclick()
    await editor.getByRole("heading", { name: "港口航运参考" }).waitFor()
    expect(await editor.getByTestId("editor-file-tab").count()).toBe(2)
    expect(await panel.count()).toBe(0)
    await city.click({ button: "right" })
    await copy.waitFor()
    expect(await panel.count()).toBe(0)
    await preview.click()
    await panel.getByRole("heading", { name: "盐雾城" }).waitFor()
    expect(await editor.locator(".editor-file-tab.active").innerText()).toContain("港口航运参考.md")
    expect(await editor.getByRole("heading", { name: "港口航运参考" }).isVisible()).toBe(true)
    expect(await page.getByRole("menu").count()).toBe(0)
    await panel.getByRole("button", { name: "在编辑器中打开" }).click()
    await editor.getByRole("heading", { name: "盐雾城" }).waitFor()
    expect(await editor.getByTestId("editor-file-tab").count()).toBe(2)
    await panel.getByTestId("md-side-panel-close").click()
    await editor.getByRole("button", { name: "打开 参考文件/港口航运参考.md" }).click()
    await editor.getByRole("heading", { name: "港口航运参考" }).waitFor()
    expect(await panel.count()).toBe(0)
    await editor.getByRole("button", { name: "创作台", exact: true }).click()
    await draft().fill("这段还没发送")
    await city.click({ button: "right" })
    await preview.click()
    await panel.getByRole("heading", { name: "盐雾城" }).waitFor()
    expect(await draft().inputValue()).toBe("这段还没发送")
  })

  it("opens the demo chapter card directly on its published text", async () => {
    await openWorkbench()
    await page.getByTestId("editor-tab-chapters").click()
    await page.getByTestId("chapter-panel-card-1").click()
    await page.getByTestId("chapter-document-pane-committed").getByText("雨落在北桥斑驳的石缝里", { exact: false }).waitFor({ timeout: 5000 })
    expect(await page.getByTestId("chapter-document-committed").getAttribute("aria-selected")).toBe("true")
    expect(await page.getByTestId("md-side-panel").count()).toBe(0)
    await page.getByRole("button", { name: "创作台", exact: true }).click()
    await page.getByRole("button", { name: "打开 章节正文/第一章 雨夜来信.md" }).click()
    await page.getByTestId("chapter-document-pane-draft").waitFor({ timeout: 5000 })
    expect(await page.getByTestId("editor-file-tab").count()).toBe(1)
  }, 90000)

  it("opens chapter cards in the central editor at the displayed stage even with the right rail closed", async () => {
    await openWorkbench()
    await page.evaluate(() => {
      const root = "章节正文/第一卷 归位/"
      const heading = "第三十六章 回程"
      const body = "末班车开过了旧站台。"
      const draft = { projectId: "11111111-1111-4111-8111-111111111111", revisionTaskId: "revision-36", chapterId: "chapter-36",
        chapterSequence: 36, publishPath: `${root}${heading}.md`, isInitialPublication: true, status: "editing", heading,
        proposedBody: body, proposedContent: `# ${heading}\n\n${body}`, updatedAtMs: 1, graphSyncStatus: "not_started" }
      const official = { sequence: 35, chapterId: "chapter-35", heading: "第三十五章 出站", publishPath: `${root}第三十五章 出站.md`,
        sourceId: "source-35", body: "站台上只剩一盏灯。", content: "# 第三十五章 出站\n\n站台上只剩一盏灯。" }
      const pending = { ...draft, chapterId: official.chapterId, revisionTaskId: "revision-35", chapterSequence: 35,
        isInitialPublication: false, publishPath: official.publishPath, heading: official.heading, proposedBody: "未发布的改稿。" }
      const files = ["第三十一章 来信 [剧情梗概].md", "第三十二章 赴约 [剧情梗概].md", "第三十二章 赴约 [剧情细纲].md",
        "第三十五章 出站.md", "第三十六章 旧题 [剧情细纲].md"].map(name => ({ path: root + name, kind: "file" }))
      const calls: string[] = []
      const invoke = ({ method, payload }: { method: string; payload: { relativePath?: string; publishPath?: string; revisionTaskId?: string } }) => {
        if (method.startsWith("chapter.")) calls.push(method)
        let data: unknown = []
        switch (method) {
          case "workspace.list": data = { inventory: [...files, { path: "设定集/参考.md", kind: "file" }], issues: [] }; break
          case "workspace.read": data = { content: `# ${payload.relativePath?.split("/").at(-1) ?? ""}` }; break
          case "chapter.list": data = [official]; break
          case "chapter.draft.list": data = [pending, draft, { ...draft, revisionTaskId: "older", updatedAtMs: 0 }]; break
          case "chapter.readRevision":
            if (payload.revisionTaskId !== draft.revisionTaskId) throw new Error("Wrong revision")
            data = draft
            break
          case "chapter.revision.draftVersion.list": {
            const target = payload.revisionTaskId === pending.revisionTaskId ? pending : draft
            data = { versions: [{ versionId: `v-${target.revisionTaskId}`, revisionTaskId: target.revisionTaskId,
              heading: target.heading, body: target.proposedBody, source: "agent", isLatest: true, label: "v1", createdAtMs: 1 }] }
            break
          }
          case "chapter.resolveByPath":
            if (payload.publishPath !== official.publishPath) throw new Error("Not a published chapter")
            data = { committed: official, activeRevision: pending }
            break
          case "synopsis.conversation.setFocus": case "synopsis.conversation.list": data = { messages: [] }; break
          case "turn.latest.get": data = null; break
          case "deduction.goals.list": data = { projectId: draft.projectId, goals: [], progress: [], pendingProposals: [], updatedAtMs: 0 }; break
        }
        return Promise.resolve({ ok: true, data })
      }
      Object.assign(window, { worldseed: { invoke, onCommand: () => () => {} }, chapterCalls: calls })
    })
    await page.locator(".workspace-tree").getByRole("button", { name: "刷新", exact: true }).click()
    const editor = page.locator(".editor-area")
    const chapters = editor.getByTestId("editor-tab-chapters")
    const card = (sequence: number) => editor.getByTestId(`chapter-panel-card-${String(sequence)}`)
    await chapters.click()
    await card(36).waitFor()
    expect(await card(36).getAttribute("data-stage")).toBe("draft")
    expect(await page.locator(".workbench-right-panel").count()).toBe(0)
    await card(36).locator(".chapter-panel-card-title").click()
    await editor.getByTestId("chapter-document-pane-draft").waitFor({ timeout: 5000 })
    await editor.locator(".view-lines").getByText("末班车开过了旧站台。").first().waitFor()
    expect(await editor.locator(".editor-file-tab.active").innerText()).toContain("第三十六章 回程.md")
    expect(await page.locator(".workbench-right-panel").count()).toBe(0)
    await chapters.click()
    await editor.getByTestId("chapter-panel-size-toggle").click()
    await card(35).click()
    await editor.getByTestId("chapter-document-pane-committed").getByText("站台上只剩一盏灯。").waitFor({ timeout: 5000 })
    expect(await editor.getByTestId("editor-file-tab").count()).toBe(2)
    await editor.getByTestId("chapter-document-draft").click()
    await editor.locator(".view-lines").getByText("未发布的改稿。").first().waitFor({ timeout: 5000 })
    await chapters.click()
    await card(35).press("Enter")
    await editor.getByTestId("chapter-document-pane-committed").waitFor()
    expect(await editor.getByTestId("editor-file-tab").count()).toBe(2)
    await page.locator('[data-tree-path="设定集"] > .tree-row-main').click()
    await page.locator('[data-tree-path="设定集/参考.md"] > .tree-row-main').click({ button: "right" })
    await page.getByRole("menuitem", { name: "侧边栏打开" }).click()
    const reference = page.getByTestId("md-side-panel").getByRole("heading", { name: "参考.md" })
    await reference.waitFor()
    for (const [seq, title] of [[32, "第三十二章 赴约 [剧情细纲].md"], [31, "第三十一章 来信 [剧情梗概].md"]] as const) {
      await chapters.click()
      await card(seq).click()
      await editor.getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 5000 })
      expect(await reference.isVisible()).toBe(true)
    }
    const calls = await page.evaluate(() => (window as typeof window & { chapterCalls: string[] }).chapterCalls)
    expect(calls.filter(method => method === "chapter.readRevision")).toHaveLength(1)
    expect(calls.filter(method => method === "chapter.resolveByPath")).toHaveLength(2)
    expect(calls).not.toContain("chapter.startRevision")
    expect(calls).not.toContain("chapter.submitRevision")
    expect(calls).not.toContain("chapter.updateRevision")
  }, 90000)

  it("uses only a live sidebar request, suppresses repeated peeks after close and handles fast replies", async () => {
    await openWorkbench()
    const panel = page.getByTestId("md-side-panel")
    // Inject a response-only bridge after the demo book is mounted. The first send is held open until dismissed.
    await page.evaluate(() => {
      const projectId = "11111111-1111-4111-8111-111111111111"
      const session = { sessionId: crypto.randomUUID(), projectId, chapterSequence: 1, title: "雨夜来信",
        synopsisPath: "章节正文/第一章 雨夜来信 [剧情梗概].md", focusKind: "plot_synopsis", status: "active" }
      const path = "设定集/盐雾城.md"
      const filePreview = { previewId: crypto.randomUUID(), projectId, path }
      const history = { role: "assistant", sessionId: session.sessionId, projectId, messageId: crypto.randomUUID(),
        content: `示例：open_file(${path})`, createdAtMs: 1,
        toolRuns: [{ name: "open_file", status: "completed", action: "invoke", runId: "old", arguments: JSON.stringify({ path }) }] }
      let turn = 0, reads = 0
      let dismissed = false
      window.addEventListener("dismiss-preview-test", () => { dismissed = true }, { once: true })
      const pending = new Promise<void>(resolve => { window.addEventListener("finish-preview-test", () => { resolve() }, { once: true }) })
      const invoke = async (request: { method: string; payload: { relativePath?: string } }) => {
        let data: unknown = []
        switch (request.method) {
          case "synopsis.conversation.start": case "synopsis.conversation.list": data = { session, messages: [history] }; break
          case "synopsis.conversation.streamPeek":
            if (dismissed) document.body.dataset.repeatedPreview = "true"
            data = turn === 1 ? { sessionId: session.sessionId, status: "running", filePreview, updatedAtMs: 1,
              thinking: "", thinkingRounds: [], content: "", searching: [], editing: [], toolRuns: [], todos: [], compacting: false } : { status: "idle" }
            break
          case "synopsis.conversation.send": {
            turn++
            if (turn === 1) await pending
            const preview = turn === 1 ? filePreview : turn === 2 ? undefined
              : { ...filePreview, previewId: crypto.randomUUID(), projectId: turn === 3 ? crypto.randomUUID() : projectId }
            data = { session, messages: [history, { ...history, messageId: crypto.randomUUID(), content: `结束第${String(turn)}轮`,
              toolRuns: [{ name: "read_file", status: "completed", action: "invoke", runId: `read-${String(turn)}`, arguments: JSON.stringify({ path }) }] }], filePreview: preview }
            break
          }
          case "workspace.read":
            data = { content: `# 右侧资料\n\n${request.payload.relativePath ?? ""}\n\n第${String(++reads)}次读取` }
            break
          case "workspace.list": data = { inventory: [{ path, kind: "file" }], issues: [] }; break
          case "turn.latest.get": data = null; break
          case "deduction.goals.list": data = { projectId, goals: [], progress: [], pendingProposals: [], updatedAtMs: 0 }; break
        }
        return { ok: true, data }
      }
      Object.assign(window, { worldseed: { invoke, onCommand: () => () => {} } })
    })
    const send = async (message: string) => { await draft().fill(message); await draft().press("Enter") }
    await send("展示资料")
    await panel.getByText("右侧资料").waitFor()
    expect(await page.getByTestId("creation-desk-stop").isVisible()).toBe(true)
    await panel.getByText("第2次读取").waitFor()
    await panel.getByTestId("md-side-panel-close").click()
    await page.evaluate(() => { window.dispatchEvent(new Event("dismiss-preview-test")) })
    await page.locator('body[data-repeated-preview="true"]').waitFor()
    expect(await panel.count()).toBe(0)
    await page.evaluate(() => { window.dispatchEvent(new Event("finish-preview-test")) })
    await page.getByText("结束第1轮").waitFor()
    expect(await panel.count()).toBe(0)
    for (const n of [2, 3]) {
      await send("后台查阅")
      await page.getByText(`结束第${String(n)}轮`).waitFor()
      expect(await panel.count()).toBe(0)
    }
    await send("再展示一次")
    await panel.getByText("右侧资料").waitFor()
    expect(await draft().isVisible()).toBe(true)
    expect(await page.getByTestId("editor-file-tab").count()).toBe(0)
  })

  it("shrinks the central desk between visible side panels without horizontal scrolling", async () => {
    await page.setViewportSize({ width: 1180, height: 900 })
    await page.goto(`${url}?desk`)
    await latest().waitFor()
    await page.locator("[data-testid='fixture-workbench-panels']").evaluate(element => {
      const [left, center, right] = [...element.children]
      if (!left || !center || !right) throw new Error("Three-column layout fixture is incomplete")
      element.setAttribute("style", "display:flex;gap:5px;width:100%;height:100%;overflow:hidden")
      left.setAttribute("style", "flex:0 0 19%;overflow:hidden")
      right.setAttribute("style", "flex:0 0 25%;overflow:hidden")
      center.setAttribute("style", "flex:1 1 0%;min-width:42%;overflow:hidden")
    })
    const measurements = async (): Promise<{ grid: number; viewport: number; center: number; thread: number; threadContent: number }> => page.evaluate(() => {
      const get = (selector: string): HTMLElement => {
        const element = document.querySelector<HTMLElement>(selector)
        if (!element) throw new Error(`Missing layout element: ${selector}`)
        return element
      }
      const center = get("[data-testid='fixture-center-panel']")
      const editor = get("[data-testid='fixture-editor-area']")
      const documentPane = get("[data-testid='fixture-editor-document']")
      const desk = get("[data-testid='synopsis-conversation']")
      const thread = get(".creation-desk-thread")
      const composer = get(".creation-desk-composer")
      return {
        grid: get("[data-testid='fixture-workbench-panels']").scrollWidth,
        viewport: document.documentElement.clientWidth,
        center: center.clientWidth,
        centerContent: center.scrollWidth,
        editor: editor.clientWidth,
        editorContent: editor.scrollWidth,
        documentPane: documentPane.clientWidth,
        documentContent: documentPane.scrollWidth,
        desk: desk.clientWidth,
        deskContent: desk.scrollWidth,
        thread: thread.clientWidth,
        threadContent: thread.scrollWidth,
        composer: composer.clientWidth,
        composerContent: composer.scrollWidth,
      }
    })
    for (const width of [1180, 1080, 900, 720]) {
      await page.setViewportSize({ width, height: 900 })
      const size = await measurements()
      expect(size.grid).toBeLessThanOrEqual(size.viewport)
      expect(size.center).toBeGreaterThan(0)
      expect(size.centerContent, JSON.stringify(size)).toBeLessThanOrEqual(size.center)
      expect(size.desk).toBeLessThanOrEqual(size.center)
      const overflowingDeskNodes = await page.locator("[data-testid='synopsis-conversation'] *").evaluateAll(elements => elements
        .filter(element => element instanceof HTMLElement && element.scrollWidth > element.clientWidth)
        .map(element => ({ tag: element.tagName, className: element.className, width: element.clientWidth, scrollWidth: element.scrollWidth, text: element.textContent?.slice(0, 80) })))
      expect(size.deskContent, JSON.stringify({ ...size, overflowingDeskNodes })).toBeLessThanOrEqual(size.desk)
      expect(size.threadContent).toBeLessThanOrEqual(size.thread)
      expect(size.composerContent).toBeLessThanOrEqual(size.composer)
    }
    await page.evaluate(() => window.choiceFixture.configure({
      busy: true,
      stream: {
        sessionId: "session-1", status: "running", thinking: "", thinkingRounds: [{ round: 1, text: "检查纵向分栏宽度是否应用" }],
        content: "", searching: [], editing: [],
        toolRuns: [{ runId: "long-run", name: "bash", action: "invoke", arguments: JSON.stringify({ command: "X".repeat(240) }),
          status: "completed", resultSummary: "tool_result_".concat("long-result-".repeat(240)) }],
        todos: [], compacting: false, updatedAtMs: 2,
      },
    }))
    const expanded = page.locator(".creation-desk-message.pending .agent-stream-activity")
    await expanded.locator(":scope > summary").click()
    await expanded.locator(".agent-stream-block.thinking summary").click()
    await expanded.locator(".agent-stream-block.running summary").click()
    for (const width of [1180, 900, 720]) {
      await page.setViewportSize({ width, height: 900 })
      const size = await measurements()
      expect(size.grid).toBeLessThanOrEqual(size.viewport)
      expect(size.centerContent).toBeLessThanOrEqual(size.center)
      expect(size.deskContent).toBeLessThanOrEqual(size.desk)
      expect(size.threadContent).toBeLessThanOrEqual(size.thread)
      expect(size.composerContent).toBeLessThanOrEqual(size.composer)
    }
    expect(await page.locator(".creation-desk-composer > textarea").isVisible()).toBe(true)
  })

  it("opens the complete temporary draft and both review results independently", async () => {
    await page.evaluate(() => window.choiceFixture.configure({ busy: true, stream: {
      sessionId: "session-1", status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
      todos: [], compacting: false, updatedAtMs: 2,
      toolRuns: [
        { runId: "snapshot", name: "temporary_draft", action: "invoke", status: "completed", arguments: "雨".repeat(4500) + "末班车。", resultSummary: "第33章" },
        { runId: "logic", name: "review_setting_logic", action: "invoke", status: "completed", arguments: "入口已封锁。", resultSummary: "退回修改" },
        { runId: "style", name: "review_composition_style", action: "invoke", status: "completed", arguments: "审核通过。", resultSummary: "通过" },
      ],
    } }))
    const activity = page.locator(".creation-desk-message.pending .agent-stream-activity")
    await activity.locator(":scope > summary").click()
    // The outer details mounts the tool groups lazily on toggle. all() alone can return an empty list.
    const groups = activity.locator(".agent-stream-block.running > summary")
    await groups.first().waitFor()
    for (const summary of await groups.all()) await summary.click()
    const items = activity.locator(".agent-stream-run-item > details")
    await items.first().waitFor({ timeout: 3000 })
    expect(await items.count()).toBe(3)
    for (const [index, text] of ["雨".repeat(4500) + "末班车。", "入口已封锁。", "审核通过。"].entries()) {
      const item = items.nth(index)
      expect(await item.getAttribute("open")).toBeNull()
      await item.locator("summary").click()
      expect(await item.locator("pre").isVisible()).toBe(true)
      expect(await item.locator("pre").textContent()).toBe(text)
    }
  })

  it("separates per-turn usage from activity and estimates only when costs are missing", async () => {
    await page.evaluate(() => {
      const turnUsage = { requests: 3, inputTokens: 1000000, outputTokens: 50000, cacheHitInputTokens: 750000,
        cacheMissInputTokens: 250000, compressions: 1, model: "model-".repeat(60) }
      window.choiceFixture.configure({ busy: true, turnUsage: { ...turnUsage, providerUsd: 0.004 },
        stream: { status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
          toolRuns: [], todos: [], compacting: false, updatedAtMs: 1, turnUsage } })
    })
    const live = page.locator(".pending .agent-turn-usage")
    await live.locator("summary").click()
    expect(await live.textContent()).toContain("模型请求 3 次")
    expect(await live.textContent()).toContain("1,050,000 Token")
    expect(await live.textContent()).toContain("缓存命中 750,000 · 未命中 250,000")
    expect(await live.textContent()).toContain("压缩请求 1 次")
    expect(await live.textContent()).not.toContain("¥0")
    const history = page.locator(".assistant:not(.pending) .agent-turn-usage")
    expect(await history.textContent()).toContain("供应商 US$0.004")
    expect(await history.locator("input").count()).toBe(0)
    for (const [i, value] of ["1", "2", "4"].entries()) await live.locator("input").nth(i).fill(value)
    expect(await live.textContent()).toContain("估算 ¥1.45")
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 850 })
      expect(await live.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.clientWidth > 0)).toBe(true)
    }
  })

  it("does not quote a price for partial usage, mixed models or missing cache details", async () => {
    const usage = page.locator(".assistant:not(.pending) .agent-turn-usage")
    for (const patch of [{ incomplete: true }, { model: "mixed" }, { cacheMissInputTokens: 0 }]) {
      await page.evaluate(patch => window.choiceFixture.configure({ turnUsage: {
        requests: 2, compressions: 0, inputTokens: 100, outputTokens: 10, cacheHitInputTokens: 75,
        cacheMissInputTokens: 25, model: "a", ...patch,
      } }), patch)
      await usage.getByText("费用未知", { exact: true }).waitFor()
      expect(await usage.locator("input").count()).toBe(0)
      if ("incomplete" in patch) expect(await usage.textContent()).toContain("已记录 110 Token")
      if ("model" in patch) expect(await usage.textContent()).toContain("多个模型")
      if ("cacheMissInputTokens" in patch) expect(await usage.textContent()).toContain("部分缓存明细缺失")
    }
  })

  it("shows active context compaction without expanding the process details", async () => {
    await page.evaluate(() => window.choiceFixture.configure({
      busy: true,
      stream: { status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: true, updatedAtMs: 1 },
    }))
    const status = page.getByTestId("context-compaction-status")
    await status.waitFor({ state: "visible" })
    expect(await status.textContent()).toBe("上下文压缩中")
    expect(await status.evaluate(element => element.closest("details")?.open)).toBe(false)
    await page.evaluate(() => window.choiceFixture.configure({
      busy: true,
      stream: { status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: 2 },
    }))
    await status.waitFor({ state: "detached" })
  })

  it("shows the Pi retry number and countdown before any reply, then clears it on recovery", async () => {
    await page.clock.install()
    await page.evaluate(() => window.choiceFixture.configure({
      busy: true,
      stream: { status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: Date.now(),
        networkRetry: { phase: "waiting", retryCount: 1, maxRetries: 5, retryAtMs: Date.now() + 9000 } },
    }))
    const status = page.getByTestId("network-retry-status")
    await status.waitFor()
    expect(await status.textContent()).toMatch(/网络重试 1\/5 · [89]秒后重试/)
    await page.clock.fastForward(9000)
    expect(await status.textContent()).toBe("网络重试 1/5 · 正在等待响应")
    await page.evaluate(() => window.choiceFixture.configure({
      busy: true,
      stream: { status: "running", thinking: "", thinkingRounds: [], content: "收到回复", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: Date.now() },
    }))
    await status.waitFor({ state: "detached" })
  })

  it.each([
    ["desk", "?desk", 1920, 1128], ["rail", "", 390, 844],
  ] as const)("shows one pending reply and keeps tool details usable in the %s", async (_layout, query, width, height) => {
    await page.setViewportSize({ width, height })
    await page.goto(`${url}${query}`)
    await latest().waitFor()
    await page.evaluate(() => { window.choiceFixture.configure({ busy: true, stream: {
      status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [], todos: [], compacting: false, updatedAtMs: 1,
      toolRuns: [{ runId: "read-1", name: "read_file", action: "invoke", round: 1, status: "completed", resultSummary: "已读回本章梗概" }],
    } }) })
    const reply = page.locator(".creation-desk-message.pending")
    const waiting = reply.getByText("正在生成正式回复…", { exact: true })
    await expect.poll(() => waiting.count()).toBe(1)
    expect(await waiting.isVisible()).toBe(true)
    const activity = reply.getByTestId("agent-stream-activity")
    await activity.locator(":scope > summary").click()
    await activity.locator("summary").filter({ hasText: "read_file" }).click()
    await activity.getByText("已读回本章梗概", { exact: true }).waitFor()
    expect(await waiting.count()).toBe(1)
  })

  it.each(["option", "custom", "skip", "open-ended"] as const)("answers the active Agent card via %s without sending a new message", async (kind) => {
    if (kind === "option") await page.setViewportSize({ width: 390, height: 844 })
    const openEnded = kind === "open-ended"
    await draft().fill("保留未发送的草稿")
    await page.evaluate((openEnded) => {
      window.choiceFixture.configure({ busy: true, stream: {
        sessionId: "session-1", status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: 1,
        pendingQuestion: { questionId: "native-question", chapterSequence: 1, question: "第二章从哪里切入？",
          options: openEnded ? [] : [{ label: "先写修伞铺", description: "让街坊带来一条新线索。" }] },
      } })
    }, openEnded)
    const card = page.getByRole("region", { name: "第二章从哪里切入？" })
    await card.waitFor()
    expect(await draft().isVisible()).toBe(false)
    expect(await page.getByTestId("creation-desk-discuss-status").textContent()).toBe("等待你回答")
    expect(await page.getByTestId("creation-desk-stop").isVisible()).toBe(true)
    expect(await page.getByTestId("creation-desk-token-metrics").count()).toBe(0)
    const questionHeading = card.getByText("第二章从哪里切入？", { exact: true })
    await expect.poll(() => questionHeading.evaluate(element => {
      const thread = element.closest(".creation-desk-thread")!
      const heading = element.getBoundingClientRect()
      const visible = thread.getBoundingClientRect()
      return heading.top >= visible.top && heading.bottom <= visible.bottom
    })).toBe(true)
    if (!openEnded) await card.getByText("让街坊带来一条新线索。", { exact: true }).waitFor()
    expect(await page.getByText("正在生成正式回复…", { exact: true }).count()).toBe(0)
    const customInput = card.getByLabel("自定义回答")
    const openCustom = card.getByRole("button", { name: "自己填写", expanded: false })
    const submitCustom = card.getByRole("button", { name: "提交回答" })
    expect(await customInput.isVisible()).toBe(openEnded)
    if (openEnded) expect(await openCustom.count()).toBe(0)
    if (kind === "option") await card.getByRole("button", { name: /先写修伞铺/ }).click()
    if (kind === "custom" || openEnded) {
      if (!openEnded) {
        await openCustom.click()
        await expect.poll(() => customInput.evaluate(element => element === document.activeElement)).toBe(true)
      }
      expect(await submitCustom.isDisabled()).toBe(true)
      await customInput.fill("  从车站开始。  ")
      if (!openEnded) {
        await card.getByRole("button", { name: "收起自填", expanded: true }).click()
        expect(await customInput.isVisible()).toBe(false)
        await openCustom.click()
        expect(await customInput.inputValue()).toBe("  从车站开始。  ")
      }
      await submitCustom.click()
    }
    if (kind === "skip") await card.getByRole("button", { name: "跳过这题" }).click()
    const answer = kind === "option" ? { kind, optionIndex: 0 }
      : kind === "skip" ? { kind } : { kind: "custom", text: "从车站开始。" }
    expect(await page.evaluate(() => window.choiceFixture.answers)).toEqual([
      { sessionId: "session-1", questionId: "native-question", answer },
    ])
    expect(await card.getByRole("button", { name: "跳过这题" }).isDisabled()).toBe(true)
    expect(await sent()).toEqual([])
    await page.evaluate(() => window.choiceFixture.configure({ busy: false }))
    await card.waitFor({ state: "detached" })
    expect(await draft().inputValue()).toBe("保留未发送的草稿")
  })

  it.each(["publish", "discuss", "custom", "follow_up"] as const)("answers the live %s card without sending a new turn", async (kind) => {
    await page.goto(`${url}?desk&confirmation=publish`)
    await draft().fill("保留未发送的文字")
    const suggestion = kind === "follow_up"
    const question = suggestion ? "下一步要检查章末吗？" : "将第一章《雨夜》的草稿 v3 发布为正式正文？"
    await page.evaluate(({ suggestion, question }) => window.choiceFixture.configure({ busy: true, stream: {
      sessionId: "session-1", status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
      toolRuns: [], todos: [], compacting: false, updatedAtMs: 1,
      pendingQuestion: { questionId: "live-decision", chapterSequence: 1, question,
        purpose: suggestion ? "follow_up" : "publish_confirmation",
        options: suggestion ? [{ label: "检查章末" }] : [{ label: "发布正文" }, { label: "仅讨论" }] },
    } }), { suggestion, question })
    const card = page.getByRole("region", { name: question })
    await card.waitFor()
    expect(await card.getByRole("button", { name: "跳过这题", exact: true }).count()).toBe(0)
    expect(await card.getByRole("button", { name: "暂不继续", exact: true }).count()).toBe(suggestion ? 1 : 0)
    if (kind === "custom") {
      await card.getByRole("button", { name: "自己填写" }).click()
      await card.getByLabel("自定义回答").fill("发布正文这四个字先保留在讨论里")
      await card.getByRole("button", { name: "提交回答" }).click()
    } else {
      await card.getByRole("button", { name: kind === "publish" ? "发布正文" : kind === "discuss" ? "仅讨论" : "暂不继续", exact: true }).click()
    }
    const answer = kind === "custom" ? { kind: "custom", text: "发布正文这四个字先保留在讨论里" }
      : suggestion ? { kind: "skip" } : { kind: "option", optionIndex: kind === "publish" ? 0 : 1 }
    expect(await page.evaluate(() => window.choiceFixture.answers)).toEqual([{ sessionId: "session-1", questionId: "live-decision", answer }])
    expect(await sent()).toEqual([])
    await page.evaluate(() => window.choiceFixture.configure({ busy: false }))
    await card.waitFor({ state: "detached" })
    expect(await draft().inputValue()).toBe("保留未发送的文字")
  })

  it.each(["切换焦点到第2章", "仅讨论"] as const)("sends the focus decision %s to the active card", async label => {
    const question = "把创作焦点从第1章切换到第2章？"
    await page.evaluate(question => window.choiceFixture.configure({ busy: true, stream: {
      sessionId: "session-1", status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
      toolRuns: [], todos: [], compacting: false, updatedAtMs: 1,
      pendingQuestion: { questionId: "focus-decision", chapterSequence: 1, purpose: "focus_confirmation", question,
        options: [{ label: "切换焦点到第2章" }, { label: "仅讨论" }] },
    } }), question)
    const card = page.getByRole("region", { name: question })
    await card.waitFor()
    expect(await card.getByRole("button", { name: "跳过这题" }).count()).toBe(0)
    await card.getByRole("button", { name: label, exact: true }).click()
    expect(await page.evaluate(() => window.choiceFixture.answers)).toEqual([
      { sessionId: "session-1", questionId: "focus-decision", answer: { kind: "option", optionIndex: label === "仅讨论" ? 1 : 0 } },
    ])
    expect(await sent()).toEqual([])
  })

  it("submits a saved unbound publish choice as ordinary author text", async () => {
    await page.goto(`${url}?desk&confirmation=publish`)
    await selected("草稿可以，发布正文（v3）").click()
    expect(await sent()).toEqual([])
    expect(await draft().inputValue()).toBe("草稿可以，发布正文")
    await draft().press("Enter")
    const [ordinary] = await sent()
    expect(ordinary?.message).toBe("草稿可以，发布正文")
    expect(ordinary?.options).not.toHaveProperty("preciseAction")
    expect(ordinary?.options).not.toHaveProperty("publishDraftVersionId")
  })

  it("keeps the long-draft caret visible when typing and when the composer width changes", async () => {
    await page.addInitScript(() => localStorage.setItem("worldseed.creationDeskFooterCollapse", "minimal"))
    await page.goto(`${url}?desk`)
    const input = draft()
    const text = Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 行：她收起回执，走到书案前。`.repeat(3)).join("\n")
    const inputMetrics = () => input.evaluate((el: HTMLTextAreaElement) => ({
      height: el.clientHeight,
      bottomGap: el.scrollHeight - el.clientHeight - el.scrollTop,
      selectionEnd: el.selectionEnd,
    }))
    await input.fill(text)
    await input.press("Control+End")
    await expect.poll(async () => (await inputMetrics()).bottomGap).toBeLessThanOrEqual(1)
    await page.keyboard.insertText("末行追加文字")
    await expect.poll(async () => (await inputMetrics()).bottomGap).toBeLessThanOrEqual(1)
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send("Input.imeSetComposition", { text: "zhongwen", selectionStart: 8, selectionEnd: 8 })
      await expect.poll(() => input.inputValue()).toBe(`${text}末行追加文字zhongwen`)
      await expect.poll(async () => (await inputMetrics()).bottomGap).toBeLessThanOrEqual(1)
      await cdp.send("Input.insertText", { text: "中文" })
    } finally {
      await cdp.detach()
    }
    expect(await input.inputValue()).toBe(`${text}末行追加文字中文`)
    expect((await inputMetrics()).selectionEnd).toBe((text + "末行追加文字中文").length)
    await page.setViewportSize({ width: 660, height: 620 })
    await expect.poll(async () => (await inputMetrics()).bottomGap).toBeLessThanOrEqual(1)
    const longHeight = (await inputMetrics()).height
    await input.fill("短消息")
    await expect.poll(async () => (await inputMetrics()).height).toBeLessThan(longHeight)
  })

  it.each([["minimal desk", "?desk"], ["compact rail", ""]])("floats the %s send button to the left of the scrollbar", async (_layout, query) => {
    await page.addInitScript(() => localStorage.setItem("worldseed.creationDeskFooterCollapse", "minimal"))
    await page.goto(`${url}${query}`)
    const input = draft()
    await input.fill("输入区域测试\n".repeat(20))
    await expect.poll(() => input.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
    const editor = await input.boundingBox()
    const shell = await page.locator(".creation-desk-composer").boundingBox()
    const send = await page.getByTestId("creation-desk-send").boundingBox()
    expect(editor).not.toBeNull()
    expect(shell).not.toBeNull()
    expect(send).not.toBeNull()
    if (editor === null || shell === null || send === null) throw new Error("Composer bounds are missing")
    expect(shell.x + shell.width - (editor.x + editor.width)).toBeLessThanOrEqual(2)
    expect(editor.x + editor.width - (send.x + send.width)).toBeGreaterThanOrEqual(8)
    expect(editor.y + editor.height - (send.y + send.height)).toBeLessThanOrEqual(8)
    expect(send.y + send.height).toBeLessThan(editor.y + editor.height)
    await page.getByTestId("creation-desk-send").click()
    expect(await sent()).toMatchObject([{ message: "输入区域测试\n".repeat(20).trim() }])
  })

  it("默认发送关键确认，修改后发送并记住全部确认", async () => {
    await page.goto(`${url}?desk`)
    const mode = page.getByRole("combobox", { name: "确认模式" })
    await mode.waitFor()
    expect(await mode.locator("option").allTextContents()).toEqual(["User key confirmation", "User all confirmation"])
    expect(await mode.inputValue()).toBe("user_key")
    await draft().fill("先讨论人物动机")
    await page.getByTestId("creation-desk-send").click()
    expect((await sent())[0]?.options).toMatchObject({ confirmationMode: "user_key" })
    await mode.selectOption("user_all")
    await draft().fill("修改人物动机")
    await page.getByTestId("creation-desk-send").click()
    const options = (await sent())[1]?.options
    expect(options).toMatchObject({ confirmationMode: "user_all" })
    for (const key of ["agentMode", "proceedMode", "writePermissionMode", "customProceedGates"]) {
      expect(options).not.toHaveProperty(key)
    }
    await page.reload()
    expect(await mode.inputValue()).toBe("user_all")
  })

  it("switches the discussion to the first chapter in the selected volume and updates the stage row", async () => {
    await page.goto(`${url}?desk`)
    const volume = page.getByRole("combobox", { name: "当前讨论焦点卷" })
    await volume.waitFor()
    const stages = page.locator(".creation-desk-volume-stages")
    expect(await stages.locator("li").count()).toBe(9)
    expect(await stages.locator('[aria-current="step"]').textContent()).toBe("风格选择")
    await volume.selectOption("第二卷 启程")
    expect(await volume.inputValue()).toBe("第二卷 启程")
    expect(await page.getByRole("button", { name: "当前讨论焦点章节" }).textContent()).toContain("第三章 渡口")
    expect(await stages.locator('[aria-current="step"]').textContent()).toBe("卷始")
  })

  it("将后端写入确认按钮发送为审批决策", async () => {
    await page.goto(`${url}?desk&confirmation=write`)
    for (const [label, decision] of [["确认执行", "approve"], ["取消操作", "reject"]] as const) {
      await page.getByRole("button", { name: label, exact: true }).click()
      expect((await sent()).at(-1)).toMatchObject({
        message: label,
        options: { discussWriteDecision: { confirmationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", decision } },
      })
    }
  })

  it.each([
    ["compose", "开始构思", { preciseAction: "start_compose", chapterSequence: 1 }],
    ["compose", "只讨论", { preciseAction: "discuss_only", chapterSequence: 1 }],
    ["publish", "发布正文", { preciseAction: "publish", chapterSequence: 1, publishDraftVersionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
  ] as const)("runs %s action %s without touching the editor", async (stage, label, options) => {
    await page.goto(`${url}?desk&confirmation=${stage}`)
    await draft().fill("保留未发送的文字")
    expect(await page.getByRole("combobox", { name: "推进模式" }).count()).toBe(0)
    expect(await page.getByTestId("creation-desk-proceed-stages").locator("button, select").count()).toBe(0)
    const action = page.getByRole("button", { name: label, exact: true })
    expect(await action.count()).toBe(1)
    await action.click()
    expect(await sent()).toMatchObject([{ message: label, options }])
    expect(await draft().inputValue()).toBe("保留未发送的文字")
    await page.getByRole("combobox", { name: "当前讨论焦点卷" }).selectOption("第二卷 启程")
    await action.waitFor({ state: "hidden" })
  })

  it("hides both saved publish actions before volume start and keeps regular sends independent", async () => {
    await page.goto(`${url}?desk&confirmation=publish`)
    const direct = page.getByRole("button", { name: "发布正文", exact: true })
    const saved = page.getByRole("button", { name: "草稿可以，发布正文（v3）", exact: true })
    await direct.waitFor()
    await saved.waitFor()
    await page.evaluate(() => window.choiceFixture.configure({ pendingVolumeStart: true }))
    await direct.waitFor({ state: "hidden" })
    await saved.waitFor({ state: "hidden" })
    expect(await page.getByText("请选择方向；也可以直接输入完整的自定义回答。", { exact: true }).count()).toBe(2)

    await draft().fill("帮我修改刚才的草稿")
    await page.getByTestId("creation-desk-send").click()
    const [ordinary] = await sent()
    expect(ordinary?.message).toBe("帮我修改刚才的草稿")
    expect(ordinary?.options).not.toHaveProperty("preciseAction")
    expect(ordinary?.options).not.toHaveProperty("publishDraftVersionId")
    await page.getByTestId("creation-desk-explicit-submit").click()
    expect((await sent()).at(-1)).toMatchObject({
      message: "开始本卷", options: { preciseAction: "volume_start", chapterSequence: 1 },
    })
  })

  it("multi-selects every action as draft text, preserving manual text without executing or sending", async () => {
    await draft().fill("方向 A（这是手写的）")
    const labels = ["方向 A", "方向 B", "确认梗概", "确认卷规划", "调用正文推演工具", "确认落盘", "暂不落盘", "确认用草稿经图治理覆盖正式正文", "切换到第2章"]
    for (const label of labels) {
      await selected(label).click()
      expect(await selected(label).getAttribute("aria-pressed")).toBe("true")
    }
    expect(await draft().inputValue()).toContain("用这份梗概写细纲\n确认卷规划\n按细纲写正文")
    await selected("方向 A").click()
    expect(await draft().inputValue()).toContain("方向 A（这是手写的）")
    expect(await draft().inputValue()).not.toContain("\n方向 A\n")
    await edit("方向 B").click()
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("用户改写的 B")
    expect(await draft().inputValue()).toContain("\n用户改写的 B\n")
    expect(await selected("用户改写的 B").getAttribute("aria-pressed")).toBe("true")
    expect(await sent()).toEqual([])
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
  })

  it("restores immutable AI text and the autosaved user variant across tab switches/reload without message collisions", async () => {
    await selected("方向 A").click()
    await edit("方向 A").click()
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("用户方向 A")
    expect(await draft().inputValue()).toBe("用户方向 A")
    await latest().getByRole("tab", { name: "AI生成", exact: true }).click()
    expect(await latest().getByRole("textbox", { name: "AI生成的原始选项" }).inputValue()).toBe("方向 A")
    expect(await latest().getByRole("textbox", { name: "AI生成的原始选项" }).getAttribute("readonly")).not.toBeNull()
    expect(await draft().inputValue()).toBe("方向 A")
    await latest().getByRole("tab", { name: "用户内容", exact: true }).click()
    expect(await draft().inputValue()).toBe("用户方向 A")
    await page.reload()
    await selected("用户方向 A").waitFor()
    expect(await selected("用户方向 A").getAttribute("aria-pressed")).toBe("false")
    expect(await draft().inputValue()).toBe("")
    expect(await page.locator(".synopsis-choice-group").first().getByRole("button", { name: "方向 A", exact: true }).count()).toBe(1)
    await selected("用户方向 A").click()
    expect(await draft().inputValue()).toBe("用户方向 A")
    await page.evaluate(() => { window.choiceFixture.configure({ messageId: "message-3" }); })
    await selected("方向 A").waitFor()
    expect(await latest().getByRole("button", { name: "用户方向 A", exact: true }).count()).toBe(0)
    await selected("确认梗概").click()
    await edit("确认梗概").click()
    expect(await latest().getByRole("textbox", { name: "编辑用户选项内容" }).inputValue()).toBe("确认梗概")
    await latest().getByRole("tab", { name: "AI生成", exact: true }).click()
    expect(await latest().getByRole("textbox", { name: "AI生成的原始选项" }).inputValue()).toBe("确认梗概")
    expect(await draft().inputValue()).toContain("用这份梗概写细纲")
  })

  it("edits your idea in every group, including groups with no AI choices", async () => {
    await page.evaluate(() => { window.choiceFixture.configure({ emptyChoices: true }); })
    expect(await page.getByTestId("synopsis-choice-your-idea").count()).toBe(2)
    await selected("你的想法").click()
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("我自己的完整回答")
    expect(await draft().inputValue()).toBe("我自己的完整回答")
    await selected("我自己的完整回答").click()
    expect(await draft().inputValue()).toBe("")
    await page.reload()
    await selected("我自己的完整回答").waitFor()
    await selected("我自己的完整回答").click()
    await page.getByTestId("creation-desk-send").click()
    expect((await sent())[0]).toMatchObject({ message: "我自己的完整回答", options: { setupAnswerTo: "question-1" } })
  })

  it("selects an unselected pencil option and synchronizes edits and tabs until explicitly deselected", async () => {
    await draft().fill("保留手写内容")
    await selected("方向 B").click()
    expect(await selected("方向 A").getAttribute("aria-pressed")).toBe("false")
    await edit("方向 A").click()
    expect(await selected("方向 A").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n方向 A")
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("铅笔改写的 A")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n铅笔改写的 A")
    expect(await selected("铅笔改写的 A").getAttribute("aria-pressed")).toBe("true")
    await latest().getByRole("tab", { name: "AI生成", exact: true }).click()
    expect(await selected("方向 A").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n方向 A")
    await latest().getByRole("tab", { name: "用户内容", exact: true }).click()
    expect(await selected("铅笔改写的 A").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n铅笔改写的 A")
    await edit("铅笔改写的 A").click()
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n铅笔改写的 A")
    await selected("铅笔改写的 A").click()
    await latest().getByRole("tab", { name: "AI生成", exact: true }).click()
    expect(await selected("方向 A").getAttribute("aria-pressed")).toBe("false")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B")
    await edit("方向 A").click()
    expect(await selected("铅笔改写的 A").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n方向 B\n铅笔改写的 A")
    expect(await sent()).toEqual([])
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
  })

  it("selects an empty idea pencil and synchronizes its first edit while retaining selection across tabs", async () => {
    await draft().fill("保留手写内容")
    await edit("你的想法").click()
    expect(await selected("你的想法").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容")
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("铅笔写下的想法")
    expect(await selected("铅笔写下的想法").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n铅笔写下的想法")
    await latest().getByRole("tab", { name: "AI生成", exact: true }).click()
    expect(await selected("你的想法").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容")
    await latest().getByRole("tab", { name: "用户内容", exact: true }).click()
    expect(await selected("铅笔写下的想法").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("保留手写内容\n铅笔写下的想法")
    await selected("铅笔写下的想法").click()
    expect(await draft().inputValue()).toBe("保留手写内容")
    expect(await sent()).toEqual([])
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
  })

  it("keeps manual copies and interior edits typed into the controlled composer", async () => {
    await selected("方向 A").click()
    await draft().focus()
    await draft().press("Home")
    await page.keyboard.insertText("方向 A")
    await selected("方向 A").click()
    expect(await draft().inputValue()).toBe("方向 A")
    await draft().fill("")
    await selected("方向 B").click()
    await draft().focus()
    await draft().press("Home")
    await draft().press("ArrowRight")
    await page.keyboard.insertText("手写")
    await selected("方向 B").click()
    expect(await draft().inputValue()).toBe("手写")
    expect(await sent()).toEqual([])
  })

  it.each([
    ["desktop desk", "?desk", 1280, 900],
    ["mobile rail", "", 390, 844],
  ])("uses one send button in the %s and binds answers to the active interview question", async (_layout, query, width, height) => {
    await page.setViewportSize({ width, height })
    await page.goto(`${url}${query}`)
    const send = page.getByTestId("creation-desk-send")
    await send.waitFor()
    expect(await send.count()).toBe(1)
    expect(await send.isDisabled()).toBe(true)
    expect(await page.getByTestId("creation-desk-explicit-submit").count()).toBe(0)
    expect(await page.getByRole("button", { name: "先写一幕", exact: true }).count()).toBe(1)

    await draft().fill("我的第一条回答")
    await draft().dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true })
    expect(await sent()).toEqual([])
    await send.click()
    expect((await sent())[0]).toMatchObject({ message: "我的第一条回答", options: { setupAnswerTo: "question-1" } })
    expect(await draft().inputValue()).toBe("")

    await page.evaluate(() => { window.choiceFixture.configure({ questionId: "question-2" }); })
    await draft().fill("我的第二条回答")
    await draft().press("Enter")
    expect((await sent())[1]).toMatchObject({ message: "我的第二条回答", options: { setupAnswerTo: "question-2" } })

    await page.evaluate(() => { window.choiceFixture.configure({ questionId: undefined }); })
    await selected("确认梗概").click()
    await draft().press("Enter")
    expect((await sent())[2]?.message).toBe("用这份梗概写细纲")
    expect((await sent())[2]?.options).not.toHaveProperty("setupAnswerTo")
    expect(await selected("确认梗概").getAttribute("aria-pressed")).toBe("false")
  })

  it("populates style choices and custom style rows through the same editable selection path", async () => {
    await selected("爽文 + 飞卢 + 仙侠").click()
    expect(await draft().inputValue()).toContain("我选择的风格组合是：小说大类规则「表现输出/小说大类规则/爽文.md」")
    await selected("爽文 + 飞卢 + 仙侠").click()
    await latest().getByTestId("style-picker-major").selectOption({ index: 1 })
    await latest().getByTestId("style-picker-subcategory").selectOption({ index: 1 })
    await latest().getByTestId("style-picker-prose").selectOption({ index: 1 })
    await latest().getByRole("button", { name: "编辑风格组合", exact: true }).click()
    const userEditor = latest().getByRole("textbox", { name: "编辑用户选项内容" })
    expect(await userEditor.inputValue()).toContain("笔风规则「表现输出/笔风规则/仙侠.md」")
    expect(await draft().inputValue()).toBe(await userEditor.inputValue())
    await userEditor.fill("我的风格组合要求")
    expect(await selected("我的风格组合要求").getAttribute("aria-pressed")).toBe("true")
    expect(await draft().inputValue()).toBe("我的风格组合要求")
    await selected("我的风格组合要求").click()
    expect(await draft().inputValue()).toBe("")
    expect(await latest().locator(".synopsis-choice-item svg.lucide-send").count()).toBe(0)
    expect(await sent()).toEqual([])
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
  })

  it("keeps edited workflow confirmation text visible and sends it only when the author presses send", async () => {
    await page.evaluate(() => { window.choiceFixture.configure({ questionId: undefined }); })
    await selected("调用正文推演工具").click()
    await edit("调用正文推演工具").click()
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("保留细纲，并加入雨夜氛围")
    expect(await draft().inputValue()).toBe("按细纲写正文\n保留细纲，并加入雨夜氛围")
    expect(await sent()).toEqual([])
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
    await page.getByTestId("creation-desk-send").click()
    expect((await sent())[0]).toMatchObject({ message: "按细纲写正文\n保留细纲，并加入雨夜氛围" })
    expect((await sent())[0]?.options).not.toHaveProperty("setupAnswerTo")
    expect(await page.evaluate(() => window.choiceFixture.actions)).toEqual([])
    await selected("确认梗概").click()
    await edit("确认梗概").click()
    await latest().getByRole("textbox", { name: "编辑用户选项内容" }).fill("细纲里加强角色动机")
    expect(await draft().inputValue()).toBe("用这份梗概写细纲\n细纲里加强角色动机")
    await selected("细纲里加强角色动机").click()
    expect(await draft().inputValue()).toBe("")
  })

  it("resets selection ownership on restore/scope changes and keeps the existing action visibility guards", async () => {
    await selected("方向 A").click()
    await page.evaluate(() => { window.choiceFixture.restore("方向 A"); })
    await expect.poll(() => selected("方向 A").getAttribute("aria-pressed")).toBe("false")
    await selected("方向 A").click()
    await selected("方向 A").click()
    expect(await draft().inputValue()).toBe("方向 A")
    await page.evaluate(() => { window.choiceFixture.configure({ busy: true }); })
    await expect.poll(() => selected("方向 A").isDisabled()).toBe(true)
    expect(await draft().isDisabled()).toBe(true)
    await page.evaluate(() => { window.choiceFixture.configure({ busy: false, focusLocked: true, chapterWorkflowEnabled: false }); })
    await expect.poll(() => latest().getByRole("button", { name: "切换到第2章", exact: true }).count()).toBe(0)
    expect(await latest().getByRole("button", { name: "调用正文推演工具", exact: true }).count()).toBe(0)
    await selected("方向 B").click()
    await page.evaluate(() => { window.choiceFixture.configure({ sessionId: "session-2" }); })
    await expect.poll(() => selected("方向 B").getAttribute("aria-pressed")).toBe("false")
    expect(await draft().inputValue()).toBe("")
    expect(await sent()).toEqual([])
  })
})
