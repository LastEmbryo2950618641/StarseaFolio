import { randomUUID } from "node:crypto"
import { access, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, getSystemMessageText, type Message, type TranscriptContext } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type GraphRevisionTask, type ProjectSettings, type SynopsisConversationDeleteTurnResult, type SynopsisConversationSendResult, type SynopsisConversationStreamSnapshot } from "@starseafolio/contracts"
import Database from "better-sqlite3"
import { afterEach, expect, it, vi } from "vitest"
import { BackendContainer, BackendFacade } from "../src/index.js"
import { openChapterHarness, prepareChapterPlanning, seedCommittedChapter, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"
import { piAuthorFixture, piCall, piReceipts } from "./helpers/pi-author-fixture.js"
import { SqliteGraphRepository } from "../src/infrastructure/sqlite/repositories/sqlite-graph-repository.js"
import { SqliteRetrievalRepository } from "../src/infrastructure/sqlite/repositories/sqlite-retrieval-repository.js"
import { SqliteScopeCommitRepository } from "../src/infrastructure/sqlite/repositories/sqlite-scope-commit-repository.js"
import { SqliteTaskScopeRepository } from "../src/infrastructure/sqlite/repositories/sqlite-task-scope-repository.js"
import { digest, type GraphRevision } from "../src/core/index.js"
import { bindPiAuthorModel } from "../src/infrastructure/models/pi-author-model.js"
import { defaultDeepSeekRuntimeConfig } from "@starseafolio/config"
import { SqliteSynopsisConversationRepository } from "../src/infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { openProjectDatabase } from "../src/infrastructure/sqlite/sqlite-database.js"
import { siblingPlanningMarkdownPath } from "../src/core/chapters/synopsis-path.js"
import { parseVolumePlanningState, serializeVolumePlanningState } from "../src/application/chapters/volume-planning-gate.js"
import { saveVolumeLifecycleState } from "../src/application/chapters/volume-lifecycle-state.js"
import { DEFAULT_VOLUME_FOLDER_NAME } from "../src/core/chapters/chapter-volume.js"

type Scope = Pick<ChapterHarness, "workspaceRootRef" | "projectId">
const promptPackageRoot = fileURLToPath(new URL("../../packages/prompt-contracts/", import.meta.url))
const path = "表现输出/本作品描写/灯声.md", second = "表现输出/本作品描写/站名.md"
const body = "# 灯声\n\n电灯嗡了一声，售票员才把票递出来。"
const create = (p: string, id: string) => fauxToolCall("write_file", { path: p, mode: "create", content: body }, { id })
const batch = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" })
const roots: string[] = []
const facades = new Set<BackendFacade>()
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const facade of facades) await facade.close()
  facades.clear()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function book(respond: Parameters<typeof piAuthorFixture>[0], beforePhase?: (phase: string) => Promise<void>, compression?: Parameters<typeof piAuthorFixture>[1]) {
  const activity: boolean[] = []
  const model = piAuthorFixture(respond, compression, beforePhase)
  const harness = await openChapterHarness("独立 Pi 回合", { model, onWorkActivity: busy => activity.push(busy) })
  roots.push(harness.root); facades.add(harness.facade)
  await prepareChapterPlanning(harness)
  activity.length = 0
  return { ...harness, activity }
}
async function rpc<T = SynopsisConversationSendResult>(facade: BackendFacade, { projectId, workspaceRootRef }: Scope, method: string, payload: object = {}) {
  const reply = await facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
    payload: { projectId, workspaceRootRef, ...payload } })
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.data as T
}
function chat(h: Scope & { facade: BackendFacade }, message: string, extra: object = {}) {
  return rpc(h.facade, h, "synopsis.conversation.send", { message, ...extra })
}
function nativeRows(h: Pick<ChapterHarness, "applicationDataRoot" | "projectId">, session: string): Message[] {
  const db = new Database(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"), { readonly: true })
  try {
    return (db.prepare("SELECT content_text FROM synopsis_discuss_context_messages WHERE session_id = ? AND hidden_at IS NULL AND kind = 'pi_message' ORDER BY sequence_no").pluck().all(session) as string[]).map(row => JSON.parse(row))
  } finally { db.close() }
}
const missing = (h: Scope, p: string) => expect(access(join(h.workspaceRootRef, p))).rejects.toMatchObject({ code: "ENOENT" })

const question = { question: "第二章从哪里切入？", options: [{ label: "从修伞铺开始", description: "先写熟悉的街坊。" }] }
const peekQuestion = (h: ChapterHarness, sessionId: string) => rpc<SynopsisConversationStreamSnapshot>(h.facade, h, "synopsis.conversation.streamPeek", { sessionId })
const answerQuestion = (h: ChapterHarness, payload: object) => rpc<{ accepted: true }>(h.facade, h, "synopsis.conversation.answerQuestion", payload)

it.runIf(process.env.STARSEAFOLIO_LIVE_WENKU === "1")("imports two free platform samples and reads their chapters through Pi", async () => {
  const chosen: { bookId: string; title: string }[] = []
  const paths: string[] = []
  let step = 0
  const h = await book(context => {
    const receipt = piReceipts(context).at(-1)
    if (receipt?.status === "error") throw new Error(String(receipt.message))
    switch (++step) {
      case 1: return piCall("original_work_search", { action: "describe" })
      case 2: return piCall("original_work_search", { action: "invoke", arguments: JSON.stringify({ platform: "刺猬猫" }) })
      case 3: {
        expect(receipt.status).toBe("reference_candidates_found")
        for (const id of ["ciweimao-100000033", "ciweimao-100000013"]) {
          const candidate = receipt.result.candidates.find((row: { bookId: string }) => row.bookId === id)
          expect(candidate).toMatchObject({ category: "刺猬猫免费章节", source: "刺猬猫" })
          expect(candidate.synopsis.length).toBeGreaterThan(12)
          chosen.push({ bookId: id, title: candidate.title })
        }
        return piCall("original_work_download", { action: "describe" })
      }
      case 4: case 6: return piCall("original_work_download", { action: "invoke",
        arguments: JSON.stringify({ ...chosen[paths.length], chapterLimit: 1 }) })
      case 5: case 7: {
        expect(receipt.status).toBe("reference_imported")
        const path = receipt.result.importedFiles[1]
        expect(path).toContain(chosen[paths.length]!.bookId)
        paths.push(path)
        return piCall("read_file", { path })
      }
      default: expect(step).toBe(8); return fauxAssistantMessage("已读取两本书的免费章节。")
    }
  })
  const sent = await chat(h, "选两本刺猬猫免费章节作为文风样本，每本只导入并阅读一章。")
  const receipts = nativeRows(h, sent.session.sessionId).flatMap(m => m.role === "toolResult" && m.toolName === "read_file" && m.content[0]?.type === "text" ? [JSON.parse(m.content[0].text)] : [])
  expect(receipts).toHaveLength(2)
  for (const [i, receipt] of receipts.entries()) {
    expect(receipt.status).toBe("file_read")
    const chapter = await h.workspace.readMarkdown(h.workspaceRootRef, paths[i]!)
    expect(chapter.replace(/^#.*\n/u, "").trim().length).toBeGreaterThan(0)
    expect(receipt.result.content === chapter).toBe(true)
  }
}, 150_000)

it("requests a sidebar preview only for an explicit, authorized open_file and does not replay it", async () => {
  const target = "设定集/女仆序列.md"
  let calls = 0
  const h = await book(context => {
    const last = context.messages.at(-1)
    switch (++calls) {
      case 1:
        expect(context.messages.some(m => m.role === "system" && m.toolsAdded?.some(tool => tool.name === "open_file"))).toBe(true)
        return piCall("open_file", { path: target })
      case 2:
        expect(last).toMatchObject({ role: "toolResult", toolName: "open_file", isError: false })
        expect(piReceipts(context).at(-1)).toEqual({ name: "open_file", path: target, status: "preview_requested" })
        expect(JSON.stringify(context.messages)).not.toContain("本轮已有创作工具回执")
        return piCall("ask_question", question)
      case 3: return fauxAssistantMessage("已请求预览。")
      case 4: return piCall("read_file", { path: target })
      case 5:
        expect(piReceipts(context).at(-1)).toMatchObject({ status: "file_read", result: { content: body } })
        return fauxAssistantMessage(`这只是示例：open_file({path: "${target}"})`)
      case 6: return batch(...["../越界.md", "设定集", "设定集/不存在.md", "工作草稿/第2章.md"].map((file, i) =>
        fauxToolCall("open_file", { path: file }, { id: `invalid-${String(i)}` })))
      case 7:
        expect(context.messages.filter(m => m.role === "toolResult" && m.toolName === "open_file" && m.isError)).toHaveLength(4)
        return fauxAssistantMessage("没有可展示的文件。")
      default: throw new Error("Unexpected preview request")
    }
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, target, body)
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const running = chat(h, "把女仆序列打开给我看。", { interactiveQuestions: true })
  void running.catch(() => undefined)
  try {
    const stream = await vi.waitFor(async () => {
      const snapshot = await peekQuestion(h, session.sessionId)
      expect(snapshot.pendingQuestion).toBeDefined()
      return snapshot
    }, { timeout: 8000 })
    expect(stream.filePreview).toMatchObject({ projectId: h.projectId, path: target })
    expect(stream.filePreview?.previewId).toBeTypeOf("string")
    expect(stream.filePreview).not.toHaveProperty("revisionTaskId")
    expect((await peekQuestion(h, randomUUID())).filePreview).toBeUndefined()
    if (!stream.pendingQuestion) throw new Error("Missing question after preview")
    await answerQuestion(h, { sessionId: session.sessionId, questionId: stream.pendingQuestion.questionId, answer: { kind: "skip" } })
    const sent = await running
    expect(sent.filePreview).toEqual(stream.filePreview)
    expect(sent.session.chapterSequence).toBe(session.chapterSequence)
    expect(sent.messages.at(-1)?.toolRuns?.[0]).toMatchObject({ name: "open_file", status: "completed" })
    expect((await rpc(h.facade, h, "synopsis.conversation.list")).filePreview).toBeUndefined()
    expect((await peekQuestion(h, session.sessionId)).filePreview).toBeUndefined()
    expect((await chat(h, "只在后台读这份设定，不要打开。")).filePreview).toBeUndefined()
    const rejected = await chat(h, "核对无效路径。")
    expect(rejected.filePreview).toBeUndefined()
    expect(rejected.messages.at(-1)?.toolRuns?.map(r => r.status)).toEqual(["failed", "failed", "failed", "failed"])
    expect(await h.workspace.readMarkdown(h.workspaceRootRef, target)).toBe(body)
  } finally { await h.facade.close(); facades.delete(h.facade) }
})

it("previews a newly created file or a working draft without treating preview as edit permission", async () => {
  const draftPath = "工作草稿/第1章.md"
  let round = 0
  const h = await book(context => {
    switch (++round) {
      case 1: return batch(create(path, "create-preview"))
      case 2: return piCall("open_file", { path })
      case 3: return piCall("edit_file", { path, baseDigest: digest(body),
        ops: [{ oldText: "电灯", newText: "台灯" }] })
      case 4:
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "edit_file", isError: true })
        return fauxAssistantMessage("只展示，不改动。")
      case 5: return piCall("open_file", { path: draftPath })
      case 6: return fauxAssistantMessage("请看右侧的本章草稿。")
      default: throw new Error("Unexpected preview request")
    }
  })
  const created = await chat(h, "新建后展示灯声。")
  expect(created.filePreview).toMatchObject({ projectId: h.projectId, path })
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, path)).toBe(body)
  const revisions = h.container.getCurrentRuntime()?.createChapterRevisionService()
  if (!revisions) throw new Error("Missing test book runtime")
  const original = await revisions.startForChapterSequence({ projectId: h.projectId, workspaceRootRef: h.workspaceRootRef,
    chapterSequence: 1, heading: "第一章 雨夜旧站台", body: "灯灭了。", source: "manual", workingDraftOnly: true })
  const draft = await chat(h, "把当前工作草稿打开给我。", { agentMode: "plan" })
  expect(draft.filePreview).toMatchObject({ projectId: h.projectId, path: draftPath, revisionTaskId: original.revisionTaskId })
  expect(draft.filePreview?.previewId).not.toBe(created.filePreview?.previewId)
  expect((await revisions.listDraftVersions(original.revisionTaskId)).versions.map(v => v.versionId)).toEqual([original.versionId])
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])
})

it("legacy mode gives Pi committed graph revisions and bounded relation walks without publishing or writing", async () => {
  vi.stubEnv("WORLDSEED_LEGACY_GRAPH", "1")
  const from = randomUUID(), to = randomUUID(), link = randomUUID()
  const old = randomUUID(), current = randomUUID(), destination = randomUUID(), relation = randomUUID(), pending = randomUUID()
  const oldContent = { name: "夜渡旧站", fact: "修伞人保管铜钥匙" }
  const currentContent = { name: "夜渡旧站", fact: "修伞人交还铜钥匙" }
  let round = 0
  const h = await book(context => {
    const receipt = piReceipts(context).at(-1)
    switch (++round) {
      case 1:
        expect(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "graph_search"))).toBe(true)
        expect(providerSystemText(context)).toContain("查证人物、关系或历史状态时")
        return piCall("graph_search", { query: "保管铜钥匙" })
      case 2:
        expect(receipt).toMatchObject({ status: "graph_search_completed", result: { results: expect.arrayContaining([
          { ownerKind: "node", ownerId: from, ownerRevisionId: old, stateRole: "historical", committedSequence: 1, content: oldContent },
          { ownerKind: "node", ownerId: from, ownerRevisionId: current, stateRole: "current", committedSequence: 2, content: currentContent },
        ]) } })
        return piCall("graph_search", { exactKeys: ["渡船航线"], limit: 1 })
      case 3:
        expect(receipt).toMatchObject({ status: "graph_search_completed", result: { resultCount: 1, results: [
          { ownerKind: "link", ownerId: link, ownerRevisionId: relation, stateRole: "current", fromNodeId: from, toNodeId: to },
        ] } })
        return piCall("graph_search", { anchorIds: [receipt.result.results[0].fromNodeId], direction: "out" })
      case 4:
        expect(receipt).toMatchObject({ status: "graph_search_completed", result: { resultCount: 3, results: [
          { ownerId: from, ownerRevisionId: current }, { ownerId: link, fromNodeId: from, toNodeId: to },
          { ownerId: to, ownerRevisionId: destination },
        ] } })
        return piCall("graph_search", { anchorIds: [from], direction: "in", maxDepth: 1 })
      case 5:
        expect(receipt).toMatchObject({ result: { resultCount: 1, results: [{ ownerId: from }] } })
        return piCall("graph_search", { query: "未入库密令" })
      default:
        expect(round).toBe(6)
        expect(receipt).toMatchObject({ status: "graph_search_completed", result: { resultCount: 0, results: [] } })
        return fauxAssistantMessage("旧记录说钥匙由修伞人保管；当前记录说已交还。")
    }
  })
  const database = await openProjectDatabase(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"))
  try {
    const graph = new SqliteGraphRepository(database), retrieval = new SqliteRetrievalRepository(database)
    const scopes = new SqliteTaskScopeRepository(database), commits = new SqliteScopeCommitRepository(database)
    const seed = async (rows: readonly [string, GraphRevision["targetKind"], NonNullable<GraphRevision["after"]>, string, GraphRevision["before"]?][], commit: boolean) => {
      const scopeId = randomUUID(), createdAtMs = Date.now()
      await scopes.create({ projectId: h.projectId, taskId: randomUUID(), turnId: randomUUID(), scopeId, kind: "turn", status: "created",
        reason: "Graph search fixture", configSnapshot: {}, promptSnapshot: {}, createdAtMs })
      await graph.stageRevisions(h.projectId, scopeId, rows.map(([revisionId, targetKind, after, , before]) => ({
        revisionId, scopeId, targetKind, targetId: after.id, operation: before === undefined ? "create" : "edit",
        before: before ?? null, after, createdAtMs, reason: "Graph search fixture", selfReview: "Fixture", evidenceIds: [], archiveOutletIds: [],
      })))
      for (const [ownerRevisionId, ownerKind, after, exactKey] of rows) {
        await retrieval.stageProjection({ projectionId: randomUUID(), projectId: h.projectId, scopeId, ownerKind, ownerId: after.id,
          ownerRevisionId, exactKeys: [exactKey], semanticText: `${exactKey} ${JSON.stringify(after.content)}`, sourceRefs: [], digest: ownerRevisionId })
      }
      if (commit) await commits.commit(scopeId)
    }
    await seed([
      [old, "node", { id: from, content: oldContent }, "夜渡旧站"],
      [destination, "node", { id: to, content: { name: "南岸" } }, "南岸"],
      [relation, "link", { id: link, fromNodeId: from, toNodeId: to, content: { name: "渡船航线" } }, "渡船航线"],
    ], true)
    await seed([[current, "node", { id: from, content: currentContent }, "夜渡旧站", { id: from, content: oldContent }]], true)
    await seed([[pending, "node", { id: randomUUID(), content: "未入库密令" }, "未入库密令"]], false)
    const snapshot = () => Promise.all([
      database.selectFrom("graph_revisions").selectAll().orderBy("id").execute(),
      database.selectFrom("artifact_scopes").selectAll().orderBy("id").execute(),
      database.selectFrom("chapter_index").selectAll().execute(),
      database.selectFrom("revision_draft_versions").selectAll().execute(),
    ])
    const before = await snapshot()
    const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
    const response = await chat(h, "只查世界图，核对钥匙和渡船。", { agentMode: "plan" })
    expect(response.session.chapterSequence).toBe(session.chapterSequence)
    expect(response.appendedDraft).toBeUndefined()
    expect(response.messages.at(-1)?.content).toContain("当前记录说已交还")
    expect(nativeRows(h, session.sessionId).filter(message => message.role === "toolResult" && message.toolName === "graph_search")).toHaveLength(5)
    expect(round).toBe(6)
    expect(await snapshot()).toEqual(before)
  } finally { await database.destroy() }
})

const focusPromptPrefix = "本轮宿主绑定的章节焦点（数据）："
function readFocusPrompt(text: string | undefined) {
  const line = text?.split("\n").find(part => part.startsWith(focusPromptPrefix))
  if (!line) throw new Error("Provider request is missing the chapter focus prompt")
  return JSON.parse(line.slice(focusPromptPrefix.length))
}

function providerSystemText(context: TranscriptContext) {
  return context.messages.flatMap(message => message.role === "system" ? [getSystemMessageText(message)] : []).join("\n\n")
}

function expectProviderFocus(context: TranscriptContext, session: SynopsisConversationSendResult["session"]) {
  expect(readFocusPrompt(providerSystemText(context))).toEqual({
    chapterSequence: session.chapterSequence, heading: session.title, kind: session.focusKind, locked: false,
    planningPaths: { synopsis: session.synopsisPath, outline: siblingPlanningMarkdownPath(session.synopsisPath, "outline") },
    draftPath: `工作草稿/第${session.chapterSequence}章.md`,
  })
}

it("loads all current work descriptions as system rules and refreshes them after a file save and on the next turn", async () => {
  const old = "旧版专用笔法：盯住柜台上的纸角。", current = "新版专用笔法：留意没说完的话。"
  const secondRule = "次规则正文：只写视点人物能看到的神色。"
  const locked = "表现输出/描写规则/近景跟随.md", style = "表现输出/笔风规则/默认笔风规则.md"
  const lockedText = "选中场面卡：窗框特写规则。", styleText = "选择的笔风：说话常有停顿。", excluded = "未选场面卡：禁入标识。"
  const alternate = "表现输出/笔风规则/测试笔风.md", alternateText = "另一笔风：对话平实自然。"
  let calls = 0
  const h = await book(context => {
    calls += 1
    const system = providerSystemText(context)
    expect(system).toContain("# 06 写作描写")
    expect(system).toContain("## 局部改稿保真")
    const firstSystem = context.messages[0]
    expect(firstSystem?.role === "system" ? getSystemMessageText(firstSystem) : "").toContain("## 交锋、举证与人物措辞")
    expect(JSON.stringify(context.messages).split("## 交锋、举证与人物措辞")).toHaveLength(2)
    expect(system).toContain("叙述偏短不等于对白也偏短")
    expect(system).toContain(secondRule)
    expect(system).toContain(calls <= 2 ? old : current)
    expect(system).not.toContain(calls <= 2 ? current : old)
    const first = context.messages[0]
    expect(first?.role === "system" && first.toolsAdded?.some(tool => tool.name === "read_file")).toBe(true)
    const material = context.messages.find(m => m.role === "user" && typeof m.content === "string" && m.content.startsWith("以下是本书当前材料快照"))
    const data = JSON.parse(String(material?.content).split("\n")[1]!)
    const evidence = data.readEvidence as { ownerId: string; semanticText: string }[]
    expect(evidence.find(row => row.ownerId === locked)?.semanticText).toBe(lockedText)
    expect(evidence.some(row => [path, second, style, alternate, "表现输出/描写规则/感官描写.md", "表现输出/描写规则/去AI味.md"].includes(row.ownerId))).toBe(false)
    expect(system).not.toContain(lockedText)
    expect(system).toContain(calls === 4 ? alternateText : styleText)
    expect(system).not.toContain(calls === 4 ? styleText : alternateText)
    expect(system.split("### 本轮选用的笔风规则")).toHaveLength(2)
    expect(JSON.stringify(evidence)).not.toContain(excluded)
    if (calls === 1) return piCall("read_file", { path })
    if (calls === 2) {
      const receipt = piReceipts(context).at(-1)
      return piCall("edit_file", { path, baseDigest: receipt.result.baseDigest, ops: [{ oldText: old, newText: current }] })
    }
    if (calls === 3) expect(piReceipts(context).at(-1)?.status).toBe("file_edited")
    return fauxAssistantMessage("处理完成。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, old)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, second, secondRule)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, locked, lockedText)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, style, styleText)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, alternate, alternateText)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, "表现输出/描写规则/过场白描.md", excluded)
  const presentation = { minimumWordCount: 1, maximumWordCount: 300, descriptionRulePath: locked }
  await chat(h, "修改第一条作品描写规则。", { presentation })
  const next = await chat(h, "切换笔风，讨论下一段的写法。", { presentation: { ...presentation, proseStyleRulePath: alternate } })
  expect(calls).toBe(4)
  expect(next.appendedDraft).toBeUndefined()
})

it.each([
  [{ kind: "option", optionIndex: 0 }, "作者回答：从修伞铺开始"],
  [{ kind: "custom", text: "让林棠先去车站。" }, "作者回答：让林棠先去车站。"],
  [{ kind: "skip" }, "作者跳过了提问"],
] as const)("waits for a real author answer inside the original Pi call (%j)", async (answer, summary) => {
  let calls = 0
  const h = await book(context => {
    if (++calls === 1) {
      expect(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "ask_question"))).toBe(true)
      return batch(fauxToolCall("ask_question", question, { id: "ask-1" }))
    }
    expect(calls).toBe(2)
    const results = context.messages.filter(message => message.role === "toolResult")
    expect(results).toMatchObject([{ toolName: "ask_question", toolCallId: "ask-1", isError: false }])
    const payload = results[0]?.content[0]
    expect(payload?.type === "text" && JSON.parse(payload.text)).toMatchObject({ question: question.question, answer,
      ...(answer.kind === "option" ? { option: question.options[0] } : {}) })
    expect(context.messages.filter(message => message.role === "user" && message.content === "帮我决定第二章的方向。")).toHaveLength(1)
    return fauxAssistantMessage("我会按这个结果继续构思。")
  })
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const sessionId = session.sessionId
  const running = chat(h, "帮我决定第二章的方向。", { interactiveQuestions: true })
  void running.catch(() => undefined)
  try {
    const pending = await vi.waitFor(async () => {
      const snapshot = await peekQuestion(h, sessionId)
      expect(snapshot.pendingQuestion).toMatchObject({ ...question, chapterSequence: session.chapterSequence })
      return snapshot.pendingQuestion!
    }, { timeout: 5000 })
    const { questionId } = pending
    expect(calls).toBe(1)
    expect(nativeRows(h, sessionId)).toMatchObject([{ role: "assistant", content: [{ id: "ask-1" }] }])
    const otherSession = randomUUID()
    expect((await peekQuestion(h, otherSession)).pendingQuestion).toBeUndefined()
    await expect(answerQuestion(h, { sessionId: otherSession, questionId, answer })).rejects.toThrow("已失效")
    await expect(answerQuestion(h, { sessionId, questionId: randomUUID(), answer })).rejects.toThrow("已失效")
    await expect(answerQuestion(h, { sessionId, questionId, answer: { kind: "option", optionIndex: 1 } })).rejects.toThrow("不属于这道题")
    const responses = await Promise.allSettled([1, 2].map(() => answerQuestion(h, { sessionId, questionId, answer })))
    expect(responses.filter(result => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { accepted: true } }])
    const result = await running
    expect(calls).toBe(2)
    expect(result.autoContinue).toBeUndefined()
    expect(result.messages.at(-1)?.toolRuns).toMatchObject([{ name: "ask_question", status: "completed", resultSummary: summary }])
    const rows = nativeRows(h, sessionId)
    expect(rows).toMatchObject([{ role: "assistant" }, { role: "toolResult", toolCallId: "ask-1" }, { role: "assistant" }])
    if (answer.kind === "option") {
      await h.facade.close()
      facades.delete(h.facade)
      const reopened = new BackendFacade(await BackendContainer.open({ applicationDataRoot: h.applicationDataRoot, promptPackageRoot }))
      facades.add(reopened)
      const restored = { ...h, facade: reopened }
      const persisted = (await rpc(reopened, restored, "synopsis.conversation.list")).messages.at(-1)
      expect(persisted?.toolRuns).toMatchObject([{ name: "ask_question", resultSummary: summary }])
      expect(persisted?.turnUsage).toMatchObject({ requests: 2, compressions: 0 })
      expect(persisted?.turnUsage).toEqual(result.messages.at(-1)?.turnUsage)
      expect(nativeRows(h, sessionId)).toEqual(rows)
      expect((await peekQuestion(restored, sessionId)).pendingQuestion).toBeUndefined()
      await expect(answerQuestion(restored, { sessionId, questionId, answer })).rejects.toThrow("已失效")
    }
  } finally {
    if ((await peekQuestion(h, sessionId).catch(() => undefined))?.pendingQuestion) {
      await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
    }
  }
})

it("commits author preferences on a successful fold and reloads conditional guidance after reopening the book", async () => {
  const topic = "提示词/系统记忆/系统提示词/系统记忆.md", index = "提示词/系统记忆/系统提示词/MEMORY.md"
  const quote = "今后整本书台词已说清时别再复述情绪。"
  const benefit = "让读者靠台词自行判断怒意"
  const exception = "口是心非时保留内心反差"
  let folds = 0
  const h = await book(() => fauxAssistantMessage("讨论到这里。"), undefined, {
    contextWindow: 24000,
    compressContext: async ({ authorMemory }) => {
      const source = authorMemory?.sources.find(item => item.text.includes(quote))
      if (source) folds++
      const item = { key: "情绪复述", scope: "book" as const, when: "台词已说清时", change: "删去重复的情绪说明",
        readerBenefit: benefit, exception, evidence: [{ id: source?.id ?? "missing", quote }] }
      return { summary: "讨论过第一个场景。", memories: [item,
        { ...item, scope: "observation" as const, key: "一次观察", change: "单次改法不进入请求" },
        { ...item, key: "伪反馈", evidence: [{ id: "assistant", quote: "讨论到这里。" }] }],
        usage: { inputTokens: 120, outputTokens: 29, latencyMs: 1 } }
    },
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, index, "# 手工索引\n- 保留旧条目\n")
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, topic, "手工记录保留。\n")
  const settings = await rpc<ProjectSettings>(h.facade, h, "project.settings.read")
  await rpc(h.facade, h, "project.settings.save", { settings: { ...settings,
    execution: { ...settings.execution, contextCompactionThresholdRatio: 0.5, contextCompressionTargetRatio: 0.4 } } })
  await chat(h, quote + "站台的灯亮了。".repeat(2300))
  await chat(h, "换个场景。" + "站台的灯灭了。".repeat(1700))
  expect(folds).toBe(1)
  const written = await h.workspace.readMarkdown(h.workspaceRootRef, topic)
  for (const text of [benefit, exception, quote, "手工记录保留", "一次观察"]) expect(written).toContain(text)
  expect(written).not.toContain("伪反馈")
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, index)).toMatch(/保留旧条目[\s\S]*系统记忆\.md/u)
  await h.facade.close(); facades.delete(h.facade)
  const requests: TranscriptContext[] = []
  const reopened = new BackendFacade(await BackendContainer.open({ applicationDataRoot: h.applicationDataRoot, promptPackageRoot,
    model: piAuthorFixture(context => { requests.push(context); return fauxAssistantMessage("已核对场景。") }) }))
  facades.add(reopened)
  for (const brief of ["台词已经明说我很生气，看看后一句。", "他在说反话，这次我明确要保留内心反差。"]) {
    await chat({ ...h, facade: reopened }, brief)
    const request = requests.at(-1)!
    const snapshot = request.messages.find(m => m.role === "user" && typeof m.content === "string" && m.content.startsWith("以下是本书当前材料快照"))
    expect(JSON.stringify(snapshot)).toContain(benefit)
    expect(JSON.stringify(snapshot)).toContain(exception)
    expect(JSON.stringify(snapshot)).not.toContain("单次改法不进入请求")
    expect(providerSystemText(request)).toContain("属于例外就保留")
    expect(providerSystemText(request)).toContain("作者本轮明确要求优先")
    expect(request.messages.filter(message => message.role === "user" && message.content === brief)).toHaveLength(1)
  }
})

it.each(["continue", "stop", "compressor fails"] as const)("folds complete Pi exchanges with a live author answer (%s)", async outcome => {
  const authorText = "先读两份样章，再问我要保留哪个意象。"
  const answer = { kind: "custom", text: "保留站台回声，不改草稿。" }
  const summary = "读过站台和售票窗两份样章，回声是可保留的意象。"
  const readIds = ["read-platform", "read-ticket-window"]
  const referenceA = "参考文件/站台样章.md", referenceB = "参考文件/售票窗样章.md"
  const excerpts = ["The echo stops at the end of the platform. ", "The ticket window closes at midnight. "]
  let calls = 0
  let compressionCalls = 0
  let releaseCompression!: () => void
  const release = new Promise<void>(resolve => { releaseCompression = resolve })
  const h = await book(context => {
    calls += 1
    const receipts = context.messages.filter(message => message.role === "toolResult")
    if (calls === 1) return batch(fauxToolCall("read_file", { path: referenceA }, { id: readIds[0] }),
      fauxToolCall("read_file", { path: referenceB }, { id: readIds[1] }))
    if (calls === 2) {
      expect(receipts.map(message => message.toolCallId)).toEqual(readIds)
      expect(receipts.map(message => message.isError)).toEqual([false, false])
      expect(compressionCalls).toBe(0)
      return batch(fauxToolCall("ask_question", question, { id: "clarify" }))
    }
    expect(calls).toBeLessThanOrEqual(4)
    expectProviderFocus(context, session)
    expect(providerSystemText(context)).toContain("# 06 写作描写")
    expect(providerSystemText(context)).toContain("折叠后仍生效的作品描写：保留站台回声。")
    expect(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "read_file"))).toBe(true)
    expect(context.messages.some(message => message.role === "user" && message.content === authorText)).toBe(true)
    expect(receipts.find(message => message.toolCallId === "clarify")).toMatchObject({ isError: false })
    expect(JSON.stringify(receipts)).toContain(answer.text)
    const serialized = JSON.stringify(context.messages)
    if (outcome === "continue") {
      expect(serialized).toContain(summary)
      expect(serialized).not.toContain(readIds[0])
      expect(serialized).not.toContain(readIds[1])
    } else {
      expect(outcome).toBe("compressor fails")
      expect(receipts.slice(0, 2).map(message => message.toolCallId)).toEqual(readIds)
      expect(serialized).not.toContain(summary)
    }
    if (calls === 3) return batch(fauxToolCall("read_file", { path: referenceB }, { id: "read-again" }))
    return fauxAssistantMessage("已和作者确认保留站台回声。")
  }, undefined, {
    contextWindow: 24_000,
    compressContext: async ({ texts, signal }) => {
      compressionCalls += 1
      expect(texts).toHaveLength(1)
      const exchange = texts[0]!.split("\n").map(line => JSON.parse(line))
      expect(exchange).toMatchObject([{ role: "assistant" }, ...readIds.map(toolCallId => ({ role: "toolResult", toolCallId, isError: false }))])
      excerpts.forEach(text => expect(texts[0]).toContain(text.trim()))
      if (outcome === "stop" && signal && !signal.aborted) {
        await Promise.race([release, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))])
        expect(signal.aborted).toBe(true)
      } else {
        await release
      }
      if (outcome === "compressor fails") throw new Error("fixture compressor unavailable")
      return { summary, usage: { inputTokens: 187, outputTokens: 19, latencyMs: 1 } }
    },
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, referenceA, excerpts[0]!.repeat(500))
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, referenceB, excerpts[1]!.repeat(500))
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, "表现输出/本作品描写/回声规则.md", "折叠后仍生效的作品描写：保留站台回声。")
  const settings = await rpc<ProjectSettings>(h.facade, h, "project.settings.read")
  await rpc(h.facade, h, "project.settings.save", { settings: { ...settings,
    execution: { ...settings.execution, contextCompactionThresholdRatio: 0.5, contextCompressionTargetRatio: 0.4 },
  } })
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const { sessionId } = session
  const running = chat(h, authorText, { interactiveQuestions: true })
  void running.catch(() => undefined)
  let result: SynopsisConversationSendResult | undefined
  try {
    const pending = await vi.waitFor(async () => {
      const { pendingQuestion } = await peekQuestion(h, sessionId)
      expect(pendingQuestion).toMatchObject({ ...question, chapterSequence: session.chapterSequence })
      return pendingQuestion!
    }, { timeout: 5000 })
    await answerQuestion(h, { sessionId, questionId: pending.questionId, answer })
    await vi.waitFor(async () => expect((await peekQuestion(h, sessionId)).compacting).toBe(true), { timeout: 5000 })
    expect(calls).toBe(2)
    if (outcome === "stop") {
      await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
      await expect(running).rejects.toThrow("Synopsis conversation send cancelled by user")
    } else {
      releaseCompression()
      result = await running
      expect(result.messages.at(-1)?.content).toContain("已和作者确认保留站台回声")
    }
  } finally {
    releaseCompression()
    if ((await peekQuestion(h, sessionId)).pendingQuestion) {
      await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
    }
    await running.catch(() => undefined)
  }
  expect(compressionCalls).toBeGreaterThan(0)
  expect((await peekQuestion(h, sessionId)).compacting).toBe(false)
  const db = new Database(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"), { readonly: true })
  try {
    const hiddenIds = db.prepare("SELECT id FROM synopsis_discuss_context_messages WHERE session_id = ? AND hidden_at IS NOT NULL ORDER BY sequence_no").pluck().all(sessionId)
    const summaries = (db.prepare("SELECT content_text FROM synopsis_discuss_context_messages WHERE session_id = ? AND kind = 'phase_instruction' AND content_text LIKE ?").pluck().all(sessionId, '{"protocol":"context-fold-summary-v1"%') as string[]).map(text => JSON.parse(text))
    if (outcome !== "continue") {
      expect(hiddenIds).toEqual([])
      expect(summaries).toEqual([])
      expect(calls).toBe(outcome === "stop" ? 2 : 4)
      return
    }
    expect(summaries).toMatchObject([{ summary, foldedMessageCount: 3, foldedMessageIds: hiddenIds }])
    expect(hiddenIds).toHaveLength(3)
  } finally { db.close() }
  expect(calls).toBe(4)
  expect(compressionCalls).toBe(1)
  expect(result?.usage?.outputTokens).toBeGreaterThan(19)
  expect(result?.messages.at(-1)?.turnUsage?.compressions).toBeGreaterThan(0)
  await h.facade.close()
  facades.delete(h.facade)
  let resumedCalls = 0
  const reopened = new BackendFacade(await BackendContainer.open({ applicationDataRoot: h.applicationDataRoot, promptPackageRoot,
    model: piAuthorFixture(context => {
      resumedCalls += 1
      const serialized = JSON.stringify(context.messages)
      expect(serialized).toContain(summary)
      expect(serialized).toContain(answer.text)
      expect(serialized).not.toContain(readIds[0])
      expect(serialized).not.toContain(readIds[1])
      expectProviderFocus(context, session)
      return fauxAssistantMessage("重开后仍可继续讨论站台回声。")
    }) }))
  facades.add(reopened)
  const resumed = await chat({ ...h, facade: reopened }, "继续讨论刚才的意象。")
  expect(resumedCalls).toBe(1)
  expect(resumed.messages.some(message => message.content === authorText)).toBe(true)
  expect(resumed.messages.at(-1)?.content).toBe("重开后仍可继续讨论站台回声。")
}, 35_000)

it.each(["skip", "option"] as const)("shows one follow-up after work and handles %s in the original Pi run", async kind => {
  const summary = "已读取站台样章。"
  const suggestion = { purpose: "follow_up", question: "接下来怎么处理站台这段？", options: [{ label: "检查灯声是否重复" }] }
  let calls = 0
  const h = await book(context => {
    const receipts = context.messages.filter(message => message.role === "toolResult")
    if (++calls === 1) return batch(fauxToolCall("read_file", { path }, { id: "source-read" }))
    if (calls === 2) {
      expect(receipts).toMatchObject([{ toolCallId: "source-read", isError: false }])
      expect(JSON.stringify(context.messages)).toContain("本轮已有创作工具回执")
      return fauxAssistantMessage([fauxText(summary), fauxToolCall("ask_question", suggestion, { id: "follow-up" })], { stopReason: "toolUse" })
    }
    expect(kind).toBe("option")
    if (calls === 3) {
      expect(receipts.at(-1)).toMatchObject({ toolCallId: "follow-up", isError: false })
      return batch(fauxToolCall("read_file", { path }, { id: "requested-read" }))
    }
    expect(calls).toBe(4)
    expect(receipts.at(-1)).toMatchObject({ toolCallId: "requested-read", isError: false })
    return fauxAssistantMessage("只出现了一次灯声。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, body)
  const { session: { sessionId } } = await rpc(h.facade, h, "synopsis.conversation.list")
  const running = chat(h, "读一下站台样章。", { interactiveQuestions: true })
  void running.catch(() => undefined)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toMatchObject(suggestion)
    return snapshot.pendingQuestion!
  })
  expect(calls).toBe(2)
  expect(h.activity).toEqual([true, false])
  expect(h.container.activity.hasTasks).toBe(true)
  const runtime = h.container.getCurrentRuntime()
  await rpc(h.facade, h, "project.open")
  expect(h.container.getCurrentRuntime()).toBe(runtime)
  await answerQuestion(h, { sessionId, questionId: pending.questionId, answer: kind === "skip" ? { kind } : { kind, optionIndex: 0 } })
  const done = await running
  expect(h.activity).toEqual([true, false, true, false])
  expect(h.container.activity.hasTasks).toBe(false)
  expect(calls).toBe(kind === "skip" ? 2 : 4)
  expect(done.messages.at(-1)?.content).toBe(kind === "skip" ? summary : `${summary}\n\n只出现了一次灯声。`)
  expect(nativeRows(h, sessionId).filter(m => m.role === "toolResult" && m.toolName === "ask_question")).toMatchObject([
    { toolCallId: "follow-up", isError: false },
  ])
  expect((await peekQuestion(h, sessionId)).pendingQuestion).toBeUndefined()
})

it("gives Pi the actual focus when the target is ambiguous and keeps chapter materials untouched during clarification", async () => {
  const message = "更新下一段对应章节的梗概、细纲和草稿，再发布。"
  const clarification = { purpose: "clarification", question: "当前焦点是第一章。请问要处理哪一章？", options: [] }
  let session: SynopsisConversationSendResult["session"]
  let calls = 0
  const h = await book(context => {
    expectProviderFocus(context, session)
    expect(providerSystemText(context)).toContain("目标不明确或找不到对应路径时，用原生 ask_question")
    expect(context.messages.filter(m => m.role === "user" && m.content === message)).toHaveLength(1)
    if (++calls === 1) return batch(fauxToolCall("ask_question", clarification, { id: "chapter-mismatch" }))
    expect(calls).toBe(2)
    expect(context.messages.filter(m => m.role === "toolResult")).toMatchObject([
      { toolName: "ask_question", toolCallId: "chapter-mismatch", isError: false, content: [{ text: expect.stringContaining("先不改稿") }] },
    ])
    return fauxAssistantMessage("等你切换到第二章后再处理。")
  })
  const current = await rpc(h.facade, h, "synopsis.conversation.list")
  session = current.session
  expect(session.chapterSequence).toBe(1)
  const { sessionId, synopsisPath } = session
  const outlinePath = siblingPlanningMarkdownPath(synopsisPath, "outline")!
  const originalSynopsis = await h.workspace.readMarkdown(h.workspaceRootRef, synopsisPath)
  const originalOutline = await h.workspace.readMarkdown(h.workspaceRootRef, outlinePath)
  const running = chat(h, message, { interactiveQuestions: true })
  void running.catch(() => undefined)
  const pending = await vi.waitFor(async () => {
    const { pendingQuestion } = await peekQuestion(h, sessionId)
    expect(pendingQuestion).toMatchObject({ ...clarification, chapterSequence: 1 })
    return pendingQuestion!
  }, { timeout: 5000 })
  expect(calls).toBe(1)
  await answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "custom", text: "先不改稿，等我切换。" } })
  const result = await running
  expect(result.session).toMatchObject({ sessionId, chapterSequence: 1 })
  expect(result.appendedDraft).toBeUndefined()
  expect(result.autoContinue).toBeUndefined()
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, synopsisPath)).toBe(originalSynopsis)
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, outlinePath)).toBe(originalOutline)
  expect(await rpc(h.facade, h, "chapter.draft.list")).toEqual([])
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])
})

it.each(["switch", "discuss", "custom", "gate", "stop", "manual"] as const)("resolves native focus confirmation in the same Pi turn (%s)", async outcome => {
  const message = "切到第二章，写梗概、细纲和正文草稿。"
  const synopsis = "# 第二章 新站台\n\n售票员把空白车票递给林棠。"
  const outline = "# 第二章 剧情细纲\n\n- 林棠接过车票。\n- 她发现目的地被雨水浸掉。"
  const draft = "林棠接过车票。纸面一点墨迹也没有，只有一角被雨水打透。"
  let source: SynopsisConversationSendResult["session"]
  let targetPath: string
  let calls = 0
  const switchCall = fauxToolCall("switch_focus", { chapterSequence: 2 }, { id: "switch-two" })
  const h = await book(context => {
    const receipts = context.messages.filter(m => m.role === "toolResult")
    const last = receipts.at(-1)
    const payload = last?.content[0]
    const result = payload?.type === "text" ? (() => { try { return JSON.parse(payload.text) } catch { return undefined } })() : undefined
    expect(context.messages.filter(m => m.role === "user" && m.content === message)).toHaveLength(1)
    switch (++calls) {
      case 1:
        expectProviderFocus(context, source)
        expect(context.messages.some(m => m.role === "system" && m.toolsAdded?.some(tool => tool.name === "switch_focus"))).toBe(true)
        return outcome === "switch"
          ? batch(fauxToolCall("write_file", { path: source.synopsisPath, content: synopsis }, { id: "mixed-old-write" }),
              fauxToolCall("switch_focus", { chapterSequence: 2 }, { id: "mixed-switch" }))
          : batch(switchCall)
      case 2:
        if (outcome === "switch") {
          expect(receipts).toMatchObject([{ toolCallId: "mixed-old-write", isError: true }, { toolCallId: "mixed-switch", isError: true }])
          return batch(switchCall)
        }
        expect(last).toMatchObject({ toolCallId: "switch-two", toolName: "switch_focus", isError: outcome === "gate" })
        if (outcome === "gate") {
          expect(result).toMatchObject({ code: "focus_switch_blocked", message: expect.stringContaining("不能进入下一章") })
          return fauxAssistantMessage("请先发布第一章。")
        }
        expect(result).toMatchObject({ status: "focus_discussion", focus: { chapterSequence: 1 },
          answer: outcome === "custom" ? { kind: "custom", text: "先讨论车票。" } : { kind: "option", optionIndex: 1 } })
        return batch(fauxToolCall("switch_focus", { chapterSequence: 2 }, { id: "repeat-switch" }),
          fauxToolCall("write_file", { path: source.synopsisPath, content: synopsis }, { id: "repeat-write" }))
      case 3: {
        if (outcome !== "switch") {
          expect(receipts.slice(-2)).toMatchObject([{ isError: true }, { isError: true }])
          return batch(fauxToolCall("write_file", { path: source.synopsisPath, content: synopsis }, { id: "discuss-write" }))
        }
        expect(last).toMatchObject({ toolCallId: "switch-two", isError: false })
        expect(result).toMatchObject({ status: "focus_switched", fromChapterSequence: 1, targetChapterSequence: 2,
          focus: { chapterSequence: 2, draftPath: "工作草稿/第2章.md" } })
        targetPath = result.focus.planningPaths.synopsis
        expect(result.focus.committedBody).toBeUndefined()
        expect(result.focus.workingDraft).toBeUndefined()
        const notice = providerSystemText(context).split("本章焦点资料已更新。\n").at(-1)
        expect(readFocusPrompt(notice)).toMatchObject({ chapterSequence: 2, planningPaths: result.focus.planningPaths })
        return batch(fauxToolCall("write_file", { path: source.synopsisPath, content: synopsis }, { id: "stale-old-write" }),
          fauxToolCall("write_file", { path: targetPath, content: synopsis }, { id: "target-synopsis" }),
          fauxToolCall("write_file", { path: result.focus.planningPaths.outline, content: outline }, { id: "target-outline" }),
          fauxToolCall("write_file", { path: "工作草稿/第2章.md", content: draft }, { id: "target-draft" }))
      }
      case 4:
        if (outcome !== "switch") {
          expect(result).toMatchObject({ code: "focus_discussion_only" })
          return fauxAssistantMessage("我们先讨论车票。")
        }
        expect(receipts.slice(-4)).toMatchObject([{ isError: true }, ...["target-synopsis", "target-outline", "target-draft"].map(toolCallId => ({ toolCallId, isError: false }))])
        expect(result).toMatchObject({ chapterSequence: 2, status: "draft_written" })
        return batch(fauxToolCall("ask_question", { purpose: "follow_up", summary: "已保存第二章的梗概、细纲和草稿。",
          question: "接下来要检查第二章吗？", options: [{ label: "检查第二章" }] }, { id: "new-focus-follow-up" }))
      default: throw new Error("Unexpected Pi request")
    }
  })
  if (outcome !== "gate") await seedCommittedChapter(h)
  source = (await rpc(h.facade, h, "synopsis.conversation.setFocus", { chapterSequence: 1 })).session
  const { sessionId, synopsisPath } = source
  const originalSynopsis = await h.workspace.readMarkdown(h.workspaceRootRef, synopsisPath)
  const sourceOutline = siblingPlanningMarkdownPath(synopsisPath, "outline")!
  const originalOutline = await h.workspace.readMarkdown(h.workspaceRootRef, sourceOutline)
  const running = chat(h, message, { interactiveQuestions: true })
  void running.catch(() => undefined)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toMatchObject({ chapterSequence: 1, purpose: "focus_confirmation",
      options: [{ label: "切换焦点到第2章" }, { label: "仅讨论" }] })
    expect(snapshot.focusedSession).toBeUndefined()
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  const answer = { sessionId, questionId: pending.questionId, answer: outcome === "custom" ? { kind: "custom", text: "先讨论车票。" }
    : { kind: "option", optionIndex: outcome === "discuss" ? 1 : 0 } }
  if (outcome === "stop" || outcome === "manual") {
    if (outcome === "stop") await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
    else await rpc(h.facade, h, "synopsis.conversation.setFocus", { chapterSequence: 2 })
    await running.catch(() => undefined)
    await expect(answerQuestion(h, answer)).rejects.toThrow("已失效")
    expect((await rpc(h.facade, h, "synopsis.conversation.list")).session.chapterSequence).toBe(outcome === "manual" ? 2 : 1)
    expect(calls).toBe(1)
    return
  }
  await answerQuestion(h, answer)
  if (outcome === "switch") {
    const followUp = await vi.waitFor(async () => {
      const snapshot = await peekQuestion(h, sessionId)
      expect(snapshot.focusedSession).toMatchObject({ sessionId, chapterSequence: 2, synopsisPath: targetPath })
      expect(snapshot.pendingQuestion).toMatchObject({ chapterSequence: 2, purpose: "follow_up" })
      return snapshot.pendingQuestion!
    }, { timeout: 5000 })
    await expect(answerQuestion(h, answer)).rejects.toThrow("已失效")
    await answerQuestion(h, { sessionId, questionId: followUp.questionId, answer: { kind: "skip" } })
  }
  const result = await running
  expect(result.session).toMatchObject({ sessionId, chapterSequence: outcome === "switch" ? 2 : 1 })
  expect(result.autoContinue).toBeUndefined()
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, synopsisPath)).toBe(originalSynopsis)
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, sourceOutline)).toBe(originalOutline)
  if (outcome === "switch") {
    expect(result.appendedDraft?.draftVersionId).toBeDefined()
    expect(result.session.draftVersionId).toBe(result.appendedDraft?.draftVersionId)
    expect(await h.workspace.readMarkdown(h.workspaceRootRef, targetPath!)).toBe(synopsis)
    expect(await h.workspace.readMarkdown(h.workspaceRootRef, siblingPlanningMarkdownPath(targetPath!, "outline")!)).toBe(outline)
    expect(await rpc(h.facade, h, "chapter.draft.list")).toMatchObject([{ chapterSequence: 2, proposedBody: expect.stringContaining(draft) }])
  } else {
    expect(result.appendedDraft).toBeUndefined()
    expect(await rpc(h.facade, h, "chapter.draft.list")).toEqual([])
  }
})

it("binds publication to the new chapter and version after an approved native focus switch", async () => {
  const message = "切换到第二章，写好三份材料，并发布正文。"
  const draftBody = "站台只亮着一盏灯。林棠走到灯下，把车票翻到背面。"
  let calls = 0
  let candidate: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
  const h = await book(context => {
    expect(context.messages.filter(item => item.role === "user" && item.content === message)).toHaveLength(1)
    const receipts = context.messages.filter(item => item.role === "toolResult")
    const last = receipts.at(-1)
    const json = last?.content[0]
    const result = json?.type === "text" ? JSON.parse(json.text) : undefined
    switch (++calls) {
      case 1: return piCall("switch_focus", { chapterSequence: 2 })
      case 2:
        expect(result).toMatchObject({ status: "focus_switched", focus: { chapterSequence: 2 } })
        return batch(
          fauxToolCall("write_file", { path: result.focus.planningPaths.synopsis, content: "# 第二章\n\n林棠在站台发现车票背面的地址。" }),
          fauxToolCall("write_file", { path: result.focus.planningPaths.outline, content: "# 第二章细纲\n\n- 林棠走到灯下。\n- 她读到地址。" }),
          fauxToolCall("write_file", { path: result.focus.draftPath, content: draftBody }),
        )
      case 3:
        expect(receipts.slice(-3)).toMatchObject([{ isError: false }, { isError: false }, { isError: false }])
        expect(result).toMatchObject({ chapterSequence: 2, status: "draft_written" })
        candidate = result.result
        return piCall("publish_draft", { action: "describe" })
      case 4:
        expect(result).toMatchObject({ chapterSequence: 2, drafts: [{ revisionTaskId: candidate.revisionTaskId, draftVersionId: candidate.draftVersionId }] })
        return batch(fauxToolCall("publish_draft", { action: "invoke", arguments: JSON.stringify({
          revisionTaskId: candidate.revisionTaskId, draftVersionId: candidate.draftVersionId,
        }) }, { id: "publish-after-switch" }))
      case 5:
        expect(last).toMatchObject({ toolCallId: "publish-after-switch", isError: false })
        expect(result).toMatchObject({ chapterSequence: 2, status: "publication_submitted",
          result: { status: "completed", draftVersionId: candidate.draftVersionId, nextFocusSequence: 3 } })
        return piCall("ask_question", { purpose: "follow_up", summary: "第二章已入库。", question: "接下来要讨论第三章吗？", options: [{ label: "讨论第三章" }] })
      default: throw new Error("Unexpected Pi request")
    }
  })
  await seedCommittedChapter(h)
  const { session: { sessionId } } = await rpc(h.facade, h, "synopsis.conversation.setFocus", { chapterSequence: 1 })
  const first = await rpc<Array<{ chapterId: string; sequence: number; publishPath: string }>>(h.facade, h, "chapter.list")
  const firstBody = await h.workspace.readMarkdown(h.workspaceRootRef, first[0]!.publishPath)
  const running = chat(h, message, { interactiveQuestions: true, presentation: { minimumWordCount: 1, maximumWordCount: 300 } })
  void running.catch(() => undefined)
  const decision = (purpose: string, chapterSequence: number) => vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toMatchObject({ purpose, chapterSequence })
    if (chapterSequence > 1) expect(snapshot.focusedSession).toMatchObject({ sessionId, chapterSequence })
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  const switchCard = await decision("focus_confirmation", 1)
  await answerQuestion(h, { sessionId, questionId: switchCard.questionId, answer: { kind: "option", optionIndex: 0 } })
  const publishCard = await decision("publish_confirmation", 2)
  expect(publishCard.question).toContain(candidate!.draftLabel)
  expect(await rpc(h.facade, h, "chapter.list")).toHaveLength(1)
  await answerQuestion(h, { sessionId, questionId: publishCard.questionId, answer: { kind: "option", optionIndex: 0 } })
  const followUp = await decision("follow_up", 3)
  await answerQuestion(h, { sessionId, questionId: followUp.questionId, answer: { kind: "skip" } })
  const result = await running
  expect(result.session).toMatchObject({ sessionId, chapterSequence: 3 })
  expect(result.session.draftVersionId).toBeUndefined()
  expect(result.appendedDraft).toBeUndefined()
  const published = await rpc<typeof first>(h.facade, h, "chapter.list")
  expect(published).toMatchObject([{ chapterId: first[0]!.chapterId, sequence: 1 }, { chapterId: candidate!.chapterId, sequence: 2 }])
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, first[0]!.publishPath)).toBe(firstBody)
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, published[1]!.publishPath)).toContain(draftBody)
}, 30_000)

it("refreshes the focus and planning paths for the next Pi request after renaming the chapter", async () => {
  const title = "无人认领的车票"
  let original: SynopsisConversationSendResult["session"]
  let newPath: string
  let calls = 0
  const h = await book(context => {
    const receipts = context.messages.filter(m => m.role === "toolResult")
    switch (++calls) {
      case 1:
        expectProviderFocus(context, original)
        return piCall("rename_chapter", { action: "describe" })
      case 2:
        return piCall("rename_chapter", { action: "invoke", arguments: JSON.stringify({ title }) })
      case 3: {
        const block = receipts.at(-1)?.content[0]
        if (block?.type !== "text") throw new Error("Missing rename receipt")
        const renamed = JSON.parse(block.text)
        expect(renamed).toMatchObject({ status: "chapter_renamed", result: { chapterSequence: 1, title } })
        newPath = renamed.result.synopsisPath
        const notice = providerSystemText(context).split("本章焦点资料已更新。\n").at(-1)
        expect(readFocusPrompt(notice)).toMatchObject({ chapterSequence: 1, heading: title,
          planningPaths: { synopsis: newPath, outline: siblingPlanningMarkdownPath(newPath, "outline") } })
        return batch(fauxToolCall("write_file", { path: newPath, content: `# ${title}\n\n售票员收起了没人认领的车票。` }, { id: "write-renamed-synopsis" }))
      }
      case 4:
        expect(receipts.at(-1)).toMatchObject({ toolCallId: "write-renamed-synopsis", isError: false })
        return fauxAssistantMessage("已改名并更新梗概。")
      default: throw new Error("Host continued an ended Pi turn")
    }
  })
  original = (await rpc(h.facade, h, "synopsis.conversation.list")).session
  const result = await chat(h, `把当前章改名为《${title}》，然后更新梗概。`)
  expect(calls).toBe(4)
  expect(result.session).toMatchObject({ chapterSequence: 1, title, synopsisPath: newPath! })
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, newPath!)).toContain("售票员收起了没人认领的车票")
  await missing(h, original.synopsisPath)
})

it.each(["publish", "volume-end", "discuss", "custom", "stop"] as const)("binds the live publication decision to the original Pi call (%s)", async outcome => {
  const confirmed = outcome === "publish" || outcome === "volume-end"
  const secondSynopsis = "# 第二章 接续\n\n灯熄灭后，售票员拿起那张无人认领的车票。"
  const secondOutline = "# 第二章 接续 · 剧情细纲\n\n- 售票员捡起车票。\n- 车票引出下一站。"
  const secondDraft = "车站的灯灭了。售票员借着窗外的光捡起那张车票。"
  let nextSynopsisPath = ""
  let nextOutlinePath = ""
  let originalSynopsisPath = ""
  let calls = 0
  let firstFocus: SynopsisConversationSendResult["session"]
  let nextFocus: SynopsisConversationSendResult["session"]
  let draft: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
  const h = await book(context => {
    const receipts = context.messages.filter(message => message.role === "toolResult")
    if (++calls === 1) return batch(fauxToolCall("write_file", { path: "工作草稿/第1章.md", content: body }, { id: "draft" }))
    if (calls === 2) return fauxAssistantMessage("已保存第一章草稿。")
    if (calls === 3) {
      expectProviderFocus(context, firstFocus)
      expect(providerSystemText(context)).toContain("先核对目标章节与当前焦点，再调用原生 publish_draft 的 describe")
      expect(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "publish_draft"))).toBe(true)
      return batch(fauxToolCall("publish_draft", { action: "describe" }, { id: "versions" }))
    }
    if (calls === 4) {
      expectProviderFocus(context, firstFocus)
      const description = receipts.at(-1)?.content[0]
      expect(description?.type === "text" && JSON.parse(description.text)).toMatchObject({ chapterSequence: 1,
        writingGuide: expect.stringContaining("只有作者点选「发布正文」才授权提交该版本"),
        drafts: [expect.objectContaining({ heading: firstFocus.title, revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId })] })
      return batch(fauxToolCall("publish_draft", { action: "invoke", arguments: JSON.stringify({ revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId }) }, { id: "publication" }))
    }
    if (calls === 5) {
      const receipt = receipts.at(-1)!
      expect(receipt).toMatchObject({ toolName: "publish_draft", toolCallId: "publication", isError: false })
      const json = receipt.content[0]
      expect(json?.type === "text" && JSON.parse(json.text)).toMatchObject(confirmed
        ? { chapterSequence: 1, status: "publication_submitted", result: { status: "completed", draftVersionId: draft.draftVersionId,
          ...(outcome === "publish" ? { nextFocusSequence: 2 } : { summary: expect.stringContaining("本卷已达章节上限") }) } }
        : { status: "publication_discussion", confirmation: { answer: outcome === "custom"
          ? { kind: "custom", text: "先检查章末。" } : { kind: "option", optionIndex: 1 } } })
      if (confirmed) return batch(fauxToolCall("write_file", { path: originalSynopsisPath, content: secondSynopsis }, { id: "stale-write" }))
      return fauxAssistantMessage("保留现稿，我们继续讨论章末。")
    }
    if (calls === 6) {
      const receipt = receipts.at(-1)!
      expect(receipt).toMatchObject({ toolCallId: "stale-write", isError: true })
      const json = receipt.content[0]
      expect(json?.type === "text" && JSON.parse(json.text)).toMatchObject({ code: "chapter_write_scope_ended", chapterSequence: 1 })
      return batch(fauxToolCall("ask_question", { purpose: "follow_up", summary: "正文已入库。", question: "接下来处理什么？", options: [{ label: "讨论接下来的剧情" }] }, { id: "published-follow-up" }))
    }
    if (calls === 7) {
      expect(outcome).toBe("publish")
      expectProviderFocus(context, nextFocus)
      return batch(
        fauxToolCall("write_file", { path: nextSynopsisPath, content: secondSynopsis }, { id: "next-synopsis" }),
        fauxToolCall("write_file", { path: nextOutlinePath, content: secondOutline }, { id: "next-outline" }),
        fauxToolCall("write_file", { path: "工作草稿/第2章.md", content: secondDraft }, { id: "next-draft" }),
        fauxToolCall("write_file", { path: originalSynopsisPath, content: secondSynopsis }, { id: "wrong-chapter-path" }),
      )
    }
    expect(calls).toBe(8)
    expect(receipts.slice(-4)).toMatchObject([
      ...["next-synopsis", "next-outline", "next-draft"].map(toolCallId => ({ toolCallId, isError: false })),
      { toolCallId: "wrong-chapter-path", isError: true, content: [{ text: expect.stringContaining("file_not_allowed") }] },
    ])
    return fauxAssistantMessage("已保存第二章三份材料。")
  })
  const saved = await chat(h, "请保存第一章草稿。", { presentation: { minimumWordCount: 1, maximumWordCount: 300 } })
  expect(saved.appendedDraft).toBeDefined()
  draft = saved.appendedDraft!
  firstFocus = saved.session
  const { sessionId } = saved.session
  originalSynopsisPath = saved.session.synopsisPath
  const originalOutlinePath = siblingPlanningMarkdownPath(originalSynopsisPath, "outline")!
  const originalSynopsis = await h.workspace.readMarkdown(h.workspaceRootRef, originalSynopsisPath)
  const originalOutline = await h.workspace.readMarkdown(h.workspaceRootRef, originalOutlinePath)
  if (outcome === "volume-end") {
    const planPath = `大纲/${originalSynopsisPath.split("/")[1]}.批量计划.md`
    const plan = parseVolumePlanningState(await h.workspace.readMarkdown(h.workspaceRootRef, planPath))!
    await h.workspace.saveUserMarkdown(h.workspaceRootRef, planPath, serializeVolumePlanningState({ ...plan, targetChapterCount: 1 }))
  }
  const running = chat(h, "我想把这一版发为正式正文。", { interactiveQuestions: true, confirmationMode: "user_all", proceedMode: "precise" })
  void running.catch(() => undefined)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toMatchObject({ purpose: "publish_confirmation", question: expect.stringContaining(draft.draftLabel),
      options: [{ label: "发布正文" }, { label: "仅讨论" }] })
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  expect(calls).toBe(4)
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])
  if (outcome === "stop") {
    await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
    await running.catch(() => undefined)
    expect(calls).toBe(4)
  } else {
    const answer = outcome === "custom" ? { kind: "custom", text: "先检查章末。" }
      : { kind: "option", optionIndex: confirmed ? 0 : 1 }
    await answerQuestion(h, { sessionId, questionId: pending.questionId, answer })
    const expectedFocus = outcome === "publish" ? 2 : 1
    if (confirmed) {
      const followUp = await vi.waitFor(async () => {
        const snapshot = await peekQuestion(h, sessionId)
        expect(snapshot.pendingQuestion).toMatchObject({ purpose: "follow_up", chapterSequence: expectedFocus })
        return snapshot.pendingQuestion!
      }, { timeout: 5000 })
      expect(calls).toBe(6)
      await answerQuestion(h, { sessionId, questionId: followUp.questionId, answer: { kind: "skip" } })
    }
    const result = await running
    expect(result.messages.at(-1)?.content).toBe(confirmed ? "正文已入库。" : "保留现稿，我们继续讨论章末。")
    expect(result.autoContinue).toBeUndefined()
    expect(result.session).toMatchObject({ sessionId, chapterSequence: expectedFocus })
    expect((await rpc(h.facade, h, "synopsis.conversation.list")).session.chapterSequence).toBe(expectedFocus)
    if (outcome === "publish") {
      nextFocus = result.session
      nextSynopsisPath = result.session.synopsisPath
      nextOutlinePath = siblingPlanningMarkdownPath(nextSynopsisPath, "outline")!
      expect(result.session.draftVersionId).toBeUndefined()
      const next = await chat(h, "开始第二章，保存梗概、细纲和草稿。", { presentation: { minimumWordCount: 1, maximumWordCount: 300 } })
      expect(next.session.chapterSequence).toBe(2)
      expect(next.appendedDraft).toBeDefined()
      expect(await h.workspace.readMarkdown(h.workspaceRootRef, nextSynopsisPath)).toBe(secondSynopsis)
      expect(await h.workspace.readMarkdown(h.workspaceRootRef, nextOutlinePath)).toBe(secondOutline)
      expect(await rpc(h.facade, h, "chapter.draft.list")).toMatchObject([{ chapterSequence: 2, proposedBody: expect.stringContaining(secondDraft) }])
    }
  }
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, originalSynopsisPath)).toBe(originalSynopsis)
  expect(await h.workspace.readMarkdown(h.workspaceRootRef, originalOutlinePath)).toBe(originalOutline)
  expect(await rpc(h.facade, h, "chapter.list")).toHaveLength(confirmed ? 1 : 0)
  expect((await peekQuestion(h, sessionId)).pendingQuestion).toBeUndefined()
  await expect(answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "option", optionIndex: 0 } })).rejects.toThrow("已失效")
}, 30_000)

it.each(["continue", "rerun", "author-moved-focus"] as const)("hands off only after the confirmed publication recovers (%s)", async outcome => {
  let calls = 0
  let graphCalls = 0
  let enteredRecovery = false
  let releaseRecovery!: () => void
  const holdRecovery = new Promise<void>(resolve => { releaseRecovery = resolve })
  let draft: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
  const h = await book(context => {
    switch (++calls) {
      case 1: return batch(fauxToolCall("write_file", { path: "工作草稿/第1章.md", content: body }, { id: "draft" }))
      case 2: return fauxAssistantMessage("已保存草稿。")
      case 3: return batch(fauxToolCall("publish_draft", { action: "describe" }, { id: "describe" }))
      case 4: return piCall("publish_draft", { action: "invoke", arguments: JSON.stringify({ revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId }) })
      default: {
        expect(calls).toBe(5)
        const receipt = context.messages.filter(message => message.role === "toolResult").at(-1)
        expect(receipt).toMatchObject({ toolName: "publish_draft", isError: true })
        const json = receipt?.content[0]
        expect(json?.type === "text" && JSON.parse(json.text)).toMatchObject({ chapterSequence: 1, code: "publication_failed" })
        return fauxAssistantMessage("入库失败，草稿仍保留。")
      }
    }
  }, async phase => {
    if (phase !== "settings_extraction") return
    if (++graphCalls === 1) throw new Error("fixture: settings extraction temporarily unavailable")
    if (graphCalls === 2) {
      enteredRecovery = true
      await holdRecovery
    }
  })
  const saved = await chat(h, "请保存第一章草稿。", { presentation: { minimumWordCount: 1, maximumWordCount: 300 } })
  draft = saved.appendedDraft!
  const { sessionId } = saved.session
  const running = chat(h, "我想把这一版发为正式正文。", { interactiveQuestions: true, confirmationMode: "user_all", proceedMode: "precise" })
  void running.catch(() => undefined)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion?.purpose).toBe("publish_confirmation")
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  await answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "option", optionIndex: 0 } })
  expect((await running).session.chapterSequence).toBe(1)
  const graphTask = async () => (await rpc<GraphRevisionTask[]>(h.facade, h, "chapter.graphRevision.list"))
    .find(task => task.revisionTaskId === draft.revisionTaskId)
  const failed = await graphTask()
  expect(failed).toMatchObject({ status: "failed", canContinue: true })
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])

  await h.container.getCurrentRuntime()?.close()
  const runtime = await h.container.getRuntime(h.projectId, h.workspaceRootRef)
  let authorFocus: "plot_synopsis" | "chapter_body" | undefined
  try {
    await runtime.enqueueFolioAction({ name: outcome === "rerun" ? "graph.rerun" : "graph.continue",
      model: h.container.model, input: { revisionTaskId: draft.revisionTaskId } })
    await expect.poll(() => enteredRecovery).toBe(true)
    const waiting = (await rpc(h.facade, h, "synopsis.conversation.list")).session
    expect(waiting.chapterSequence).toBe(1)
    if (outcome === "author-moved-focus") {
      authorFocus = waiting.focusKind === "chapter_body" ? "plot_synopsis" : "chapter_body"
      const moved = await rpc(h.facade, h, "synopsis.conversation.setFocus", { chapterSequence: 1, focusKind: authorFocus })
      expect(moved.session.focusKind).toBe(authorFocus)
    }
  } finally {
    releaseRecovery()
  }
  await expect.poll(async () => (await graphTask())?.status, { timeout: 10000 }).toBe("completed")
  expect((await graphTask())?.graphSyncTaskId === failed?.graphSyncTaskId).toBe(outcome !== "rerun")
  expect(await rpc(h.facade, h, "chapter.read", { chapterId: draft.chapterId })).toMatchObject({ body: expect.stringContaining("电灯嗡了一声") })
  const result = await rpc(h.facade, h, "synopsis.conversation.list")
  expect(result.session).toMatchObject(outcome === "author-moved-focus"
    ? { sessionId, chapterSequence: 1, focusKind: authorFocus }
    : { sessionId, chapterSequence: 2, focusKind: "plot_synopsis" })
  expect(result.messages.at(-1)?.content).toContain(outcome === "author-moved-focus" ? "保留当前焦点" : "焦点已切到第2章")
  expect(calls).toBe(5)
}, 30_000)

it("ends a waiting question on Stop without starting a second model request", async () => {
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return batch(fauxToolCall("ask_question", question, { id: "stopped-ask" })) })
  const { session: { sessionId } } = await rpc(h.facade, h, "synopsis.conversation.list")
  const running = chat(h, "需要选择时问我。", { interactiveQuestions: true }).catch(error => error)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toBeDefined()
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  const stopped = await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId })
  await running
  expect(stopped.messages.at(-1)?.error).toBe("用户停止对话")
  expect(h.activity).toEqual([true, false])
  expect(h.container.activity.hasTasks).toBe(false)
  expect((await peekQuestion(h, sessionId)).pendingQuestion).toBeUndefined()
  expect(nativeRows(h, sessionId)).toMatchObject([
    { role: "assistant", stopReason: "toolUse" },
    { role: "toolResult", toolCallId: "stopped-ask", isError: true },
    { role: "assistant", stopReason: "aborted" },
  ])
  await expect(answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "skip" } })).rejects.toThrow("已失效")
  expect(calls).toBe(1)
})

it("cancels a live question when the author moves to another chapter", async () => {
  let calls = 0
  const h = await book(() => {
    expect(++calls).toBe(1)
    return batch(fauxToolCall("ask_question", question, { id: "chapter-bound-ask" }))
  })
  await seedCommittedChapter(h)
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const { sessionId, chapterSequence } = session
  const running = chat(h, "需要选择时问我。", { interactiveQuestions: true }).catch(error => error)
  const pending = await vi.waitFor(async () => {
    const snapshot = await peekQuestion(h, sessionId)
    expect(snapshot.pendingQuestion).toMatchObject({ chapterSequence })
    return snapshot.pendingQuestion!
  }, { timeout: 5000 })
  const focused = await rpc(h.facade, h, "synopsis.conversation.setFocus", { chapterSequence: chapterSequence + 1 })
  await running
  expect(focused.session).toMatchObject({ sessionId, chapterSequence: chapterSequence + 1 })
  expect((await peekQuestion(h, sessionId)).pendingQuestion).toBeUndefined()
  await expect(answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "skip" } })).rejects.toThrow("已失效")
  expect(nativeRows(h, sessionId).find(m => m.role === "toolResult" && m.toolCallId === "chapter-bound-ask")).toMatchObject({ isError: true })
  expect(calls).toBe(1)
})

it("keeps plain text questions non-interactive and does not offer the tool to older clients", async () => {
  const h = await book(context => {
    expect(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "ask_question"))).toBe(false)
    return fauxAssistantMessage("你想写修伞铺还是车站？")
  })
  const result = await chat(h, "给我两个方向。")
  expect(result.messages.at(-1)?.content).toBe("你想写修伞铺还是车站？")
  expect((await peekQuestion(h, result.session.sessionId)).pendingQuestion).toBeUndefined()
})

it("uses the host-private snapshot directory for real file operations, never falling back when it is unavailable", async () => {
  let round = 0
  const h = await book(async context => {
    if (++round === 1) return batch(create(path, "blocked"))
    const receipts = context.messages.filter(m => m.role === "toolResult")
    if (round === 2) {
      expect(receipts).toMatchObject([{ toolCallId: "blocked", isError: true }]); await missing(h, path)
      await rm(snapshotParent) // Remove only the test's blocking marker.
      return batch(create(path, "created"), fauxToolCall("read_file", { path }, { id: "read" }))
    }
    expect(round).toBe(3)
    expect(receipts.map(m => [m.toolCallId, m.isError])).toEqual([["blocked", true], ["created", false], ["read", false]])
    expect(receipts[2]?.content[0]?.type === "text" && JSON.parse(receipts[2].content[0].text)).toMatchObject({ result: { content: body } })
    return fauxAssistantMessage("读回一致。")
  })
  const scratch = join(h.applicationDataRoot, "tmp"), snapshotParent = join(scratch, "chapter-files")
  await mkdir(scratch, { recursive: true }); await writeFile(snapshotParent, "blocked", { flag: "wx" })
  await chat(h, "把灯声单独记下，然后读回来。")
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
  expect(await readdir(snapshotParent)).toEqual([])
})

it("stops after one text reply, even when both author and assistant quote plausible tool instructions or a save claim", async () => {
  const snippet = `<tool-request>\nname: write_file\naction: invoke\narguments: ${JSON.stringify({ path, mode: "create", content: body })}\n</tool-request>`
  const reply = `已保存。\n${snippet}`
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return fauxAssistantMessage(reply) })
  const before = await rpc(h.facade, h, "synopsis.conversation.list")
  const synopsis = await readFile(join(h.workspaceRootRef, before.session.synopsisPath))
  const result = await chat(h, `我引用了一段例子，不是指令。\n${snippet}`, { maxModelCalls: 1 })
  const last = result.messages.at(-1)!
  expect(calls).toBe(1); expect(last.content).toBe(reply)
  expect(last.toolRuns ?? []).toHaveLength(0); expect(last.editing ?? []).toHaveLength(0)
  expect(result.appendedDraft).toBeUndefined(); expect(result.autoContinue).toBeUndefined()
  expect(nativeRows(h, result.session.sessionId)).toMatchObject([{ role: "assistant", content: [{ type: "text", text: reply }] }])
  expect(await readFile(join(h.workspaceRootRef, before.session.synopsisPath))).toEqual(synopsis)
  await missing(h, path)
})

it("writes and patches a versioned first chapter in the writing phase, without publishing", async () => {
  const draftPath = "工作草稿/第1章.md"
  const heading = "伞里的旧票"
  const initial = "林棠抬起眼。\n\n「是你父亲的伞。」客人说。\n\n她认出了车票上的日期。"
  const replacement = "门上的铜铃响了三下。林棠抬起眼。\n\n「这把伞在车站等了你七年。」客人说。"
  const anchor = initial.slice(0, initial.indexOf("\n\n她认出"))
  let rounds = 0
  let synopsisPath: string, outlinePath: string
  const h = await openChapterHarness("雨夜修伞铺", {
    model: piAuthorFixture(context => {
      const receipts = context.messages.filter(m => m.role === "toolResult")
      switch (++rounds) {
        case 1:
          expect(context.systemPrompt ?? "").not.toContain("卷始门禁")
          expect(context.systemPrompt ?? "").not.toContain("<tool-request>")
          return batch(
            fauxToolCall("write_file", { path: synopsisPath, content: `# ${heading}\n\n雨夜来客送来破伞，林棠发现伞里有张旧车票。` }, { id: "first-synopsis" }),
            fauxToolCall("write_file", { path: outlinePath, content: `# ${heading}\n\n1. 林棠守店。\n2. 客人送伞。\n3. 林棠认出日期。` }, { id: "first-outline" }),
            fauxToolCall("write_file", { path: draftPath, content: initial }, { id: "first-draft" }),
          )
        case 2:
          expect(JSON.stringify(context.messages)).toContain("达到 1 次提醒阈值")
          for (const receipt of receipts) expect(receipt.isError, JSON.stringify(receipt.content)).toBe(false)
          expect(receipts.map(r => [r.toolCallId, r.isError])).toEqual([
            ["first-synopsis", false], ["first-outline", false], ["first-draft", false],
          ])
          return fauxAssistantMessage("第一章草稿已保存。")
        case 3:
          return batch(fauxToolCall("read_file", { path: draftPath }, { id: "read-before-edit" }))
        case 4: {
          const read = receipts.at(-1)!
          expect(read).toMatchObject({ toolCallId: "read-before-edit", isError: false })
          const block = read.content[0]!
          if (block.type !== "text") throw new Error("Missing read receipt")
          const { result } = JSON.parse(block.text)
          expect(result.content).toBe(initial)
          return batch(fauxToolCall("edit_file", { path: draftPath, baseDigest: result.baseDigest,
            ops: [{ oldText: anchor, newText: replacement }] }, { id: "edit-first-draft" }))
        }
        case 5:
          expect(receipts.at(-1)).toMatchObject({ toolCallId: "edit-first-draft", isError: false })
          expect(JSON.stringify(context.messages)).toContain("本轮已有创作工具回执")
          return fauxAssistantMessage([
            fauxText("已保存局改版本。"),
            fauxToolCall("ask_question", { purpose: "follow_up", question: "保存后要核对哪一处？",
              options: [{ label: "检查三下铜铃与客人开口之间的停顿" }] }, { id: "edit-follow-up" }),
          ], { stopReason: "toolUse" })
        default: throw new Error("Host continued an ended Pi turn")
      }
    }) })
  roots.push(h.root); facades.add(h.facade)
  const before = await rpc(h.facade, h, "synopsis.conversation.start")
  synopsisPath = before.session.synopsisPath
  outlinePath = synopsisPath.replace("[剧情梗概]", "[剧情细纲]")
  expect(before.session.volumeLifecycle?.phase).toBe("conception")
  // A volume must reach「开始编撰」before chapter files may be written.
  await prepareChapterPlanning(h)
  await saveVolumeLifecycleState(h.workspace, h.workspaceRootRef, {
    volumeFolderName: DEFAULT_VOLUME_FOLDER_NAME, startedAtMs: Date.now(),
  })
  expect((await rpc(h.facade, h, "synopsis.conversation.list")).session.volumeLifecycle?.phase).toBe("writing")
  const options = { maxModelCalls: 1, presentation: { minimumWordCount: 1, maximumWordCount: 300 } }
  const first = await chat(h, "写第一章，梗概、细纲和草稿都保存。", options)
  expect(rounds).toBe(2)
  expect(first).toMatchObject({ session: { chapterSequence: 1, volumeLifecycle: { phase: "writing", chapterCount: 0 } } })
  expect(first.awaitingSetupInput).toBeUndefined(); expect(first.autoContinue).toBeUndefined()
  expect(first.appendedDraft?.draftVersionId).toBeTruthy()
  expect(await readFile(join(h.workspaceRootRef, synopsisPath), "utf8")).toContain("雨夜来客送来破伞")
  expect(await readFile(join(h.workspaceRootRef, outlinePath), "utf8")).toContain("林棠认出日期")
  const running = chat(h, "加入三下铜铃，替换客人的第一句，其余保持。", { ...options, interactiveQuestions: true })
  void running.catch(() => undefined)
  const { sessionId } = first.session
  const pending = await vi.waitFor(async () => {
    const { pendingQuestion } = await peekQuestion(h, sessionId)
    expect(pendingQuestion).toMatchObject({ purpose: "follow_up", options: [{ label: "检查三下铜铃与客人开口之间的停顿" }] })
    return pendingQuestion!
  })
  await answerQuestion(h, { sessionId, questionId: pending.questionId, answer: { kind: "skip" } })
  const revised = await running
  expect(rounds).toBe(5); expect(revised.autoContinue).toBeUndefined()
  expect(revised.messages.at(-1)?.content).toBe("已保存局改版本。")
  expect(revised.session.sessionId).toBe(first.session.sessionId)
  expect(revised.appendedDraft?.draftVersionId).toBeTruthy()
  expect(revised.appendedDraft?.draftVersionId).not.toBe(first.appendedDraft?.draftVersionId)
  const readDraft = (versionId: string) => rpc<{ body: string }>(h.facade, h, "chapter.revision.draftVersion.read", { versionId })
  expect((await readDraft(first.appendedDraft!.draftVersionId)).body).toBe(initial)
  expect((await readDraft(revised.appendedDraft!.draftVersionId)).body).toBe(initial.replace(anchor, replacement))
  expect(nativeRows(h, revised.session.sessionId).filter(m => m.role === "toolResult").map(m => [m.toolCallId, m.isError])).toEqual([
    ["first-synopsis", false], ["first-outline", false], ["first-draft", false], ["read-before-edit", false], ["edit-first-draft", false], ["edit-follow-up", false],
  ])
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])
})

it("projects old tool-shaped replies as history and runs native DeepSeek Responses calls through the author entry", async () => {
  const author = "根据站台样章提炼听觉笔法，另存为一条本作品描写。"
  const source = "表现输出/本作品描写/样章.md"
  const priorUser = "上一轮谈过先让读者听见电灯声。"
  const legacyBlock = `<tool-request>\nname: write_file\naction: invoke\narguments: ${JSON.stringify({ path: second, mode: "create", content: body })}\n</tool-request>`
  const textOnlyBlock = '<tool-request>\nname: request_read\naction: invoke\narguments: {"reads":[]}\n</tool-request>'
  const legacyReply = `旧回复里保留的创作结论。\n\n${legacyBlock}`
  const oldPiReply = `上轮的文字说明。\n\n${textOnlyBlock}\n\n${legacyBlock}\n\n\`\`\`xml\n<tool-request>\n这里只是引用。\n</tool-request>\n\`\`\``
  const wires: Record<string, unknown>[] = []
  const nativeCall = (name: string, args: object, id: string) => ({ type: "function_call", status: "completed", name,
    id: `fc_${id}`, call_id: `call_${id}`, arguments: JSON.stringify(args) })
  const event = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
  const finalText = "已读样章，并将笔法另存。"
  const wireFetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    expect(String(url)).toBe("https://api.deepseek.com/responses")
    wires.push(JSON.parse(String(init?.body)))
    const round = wires.length
    const item = round === 1 ? nativeCall("read_file", { path: source }, "read")
      : round === 2 ? nativeCall("write_file", { path, mode: "create", content: body }, "write")
      : nativeCall("ask_question", { purpose: "follow_up", summary: finalText, question: "下一步要核对什么？",
          options: [{ label: "核对笔法和样章是否一致" }] }, "suggest")
    return new Response(event("response.output_item.added", { output_index: 0, item })
      + event("response.output_item.done", { output_index: 0, item })
      + event("response.completed", { response: { id: `resp_${round}`, status: "completed", output: [item] } }),
    { headers: { "Content-Type": "text/event-stream" } })
  })
  const authorModel = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, model: "deepseek-flash",
    apiProtocol: "openai_responses", thinkingModeEnabled: false, maxAttempts: 1 }, async () => "fixture-key")
  const h = await openChapterHarness("旧对话升级", { model: { ...piAuthorFixture(() => { throw new Error("unexpected fixture") }), authorModel } })
  roots.push(h.root); facades.add(h.facade)
  await prepareChapterPlanning(h)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, source, body)
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const db = await openProjectDatabase(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"))
  const repo = new SqliteSynopsisConversationRepository(db)
  try {
    await repo.appendDiscussContextMessages({ projectId: h.projectId, sessionId: session.sessionId, createdAtMs: Date.now(), messages: [
      { role: "user", kind: "author_message", content: priorUser },
      { role: "assistant", kind: "phase_response", content: legacyReply },
      { role: "assistant", kind: "phase_response", content: JSON.stringify({ artifact: { assistantMessage: legacyBlock } }) },
      { role: "assistant", kind: "pi_message", content: JSON.stringify({ ...fauxAssistantMessage(oldPiReply),
        api: "openai-responses", provider: "deepseek", model: "deepseek-flash" }) },
    ] })
    const before = await repo.listDiscussContextMessages(session.sessionId)
    vi.stubGlobal("fetch", wireFetch)
    const running = chat(h, author, { interactiveQuestions: true })
    void running.catch(() => undefined)
    const pending = await Promise.race([
      vi.waitFor(async () => {
        const snapshot = await peekQuestion(h, session.sessionId)
        expect(snapshot.pendingQuestion).toMatchObject({ purpose: "follow_up" })
        return snapshot.pendingQuestion!
      }, { timeout: 10000 }),
      running.then(result => { throw new Error(JSON.stringify({ last: result.messages.at(-1), choices: wires.map(wire => wire.tool_choice) })) }),
    ])
    await answerQuestion(h, { sessionId: session.sessionId, questionId: pending.questionId, answer: { kind: "skip" } })
    const result = await running
    expect(result.messages.at(-1)).toMatchObject({ content: finalText, toolRuns: [
      { name: "read_file", status: "completed" }, { name: "write_file", status: "completed" }, { name: "ask_question", status: "completed" },
    ] })
    expect(wires.map(wire => wire.tool_choice)).toEqual(["auto", "required", "required"])
    expect(wires[0]).toMatchObject({ model: "deepseek-flash", reasoning: { effort: "none" }, tool_choice: "auto",
      tools: expect.arrayContaining(["request_read", "read_file", "write_file"].map(name => expect.objectContaining({ type: "function", name }))) })
    const first = JSON.stringify(wires[0]?.input)
    expect(first).toContain(author); expect(first).toContain(priorUser)
    expect(first).not.toContain("chapterDraftProposal(s)"); expect(first).not.toContain("apply-action.mjs")
    expect(first).toContain("旧回复里保留的创作结论。"); expect(first).toContain("上轮的文字说明。"); expect(first).toContain("这里只是引用。")
    expect(first).not.toContain(JSON.stringify(legacyBlock).slice(1, -1)); expect(first).not.toContain(JSON.stringify(textOnlyBlock).slice(1, -1))
    const nativeItems = (wire: Record<string, unknown>) => (wire.input as Record<string, unknown>[])
      .filter(item => item.type === "function_call" || item.type === "function_call_output")
    expect(nativeItems(wires[0]!)).toEqual([])
    expect(nativeItems(wires[1]!)).toMatchObject([
      { type: "function_call", call_id: "call_read", name: "read_file" },
      { type: "function_call_output", call_id: "call_read", output: expect.stringContaining("电灯嗡了一声") },
    ])
    expect(nativeItems(wires[2]!).slice(2)).toMatchObject([
      { type: "function_call", call_id: "call_write", name: "write_file" },
      { type: "function_call_output", call_id: "call_write", output: expect.stringContaining("file_written") },
    ])
    const after = await repo.listDiscussContextMessages(session.sessionId)
    for (const row of before.filter(m => m.kind === "phase_response" || m.kind === "pi_message")) expect(after).toContainEqual(row)
    expect(nativeRows(h, session.sessionId).filter(m => m.role === "toolResult")).toMatchObject([
      { toolName: "read_file", isError: false }, { toolName: "write_file", isError: false },
      { toolName: "ask_question", toolCallId: "call_suggest|fc_suggest", isError: false },
    ])
    expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
    await missing(h, second)
  } finally { vi.unstubAllGlobals(); await db.destroy() }
})

it.each([{}, { confirmationMode: "user_key" }, { confirmationMode: "user_all" }])("permits a real read but not a write in Plan, independently of confirmation settings (%j)", async policy => {
  let n = 0
  const h = await book(context => {
    if (++n === 1) return batch(create(second, "plan-write"), fauxToolCall("read_file", { path }, { id: "plan-read" }))
    expect(n).toBe(2)
    const results = context.messages.filter(m => m.role === "toolResult")
    expect(results).toMatchObject([{ toolCallId: "plan-write", isError: true }, { toolCallId: "plan-read", isError: false }])
    expect(results[1]?.content[0]?.type === "text" && JSON.parse(results[1].content[0].text)).toMatchObject({ result: { content: body } })
    return fauxAssistantMessage("我读到了，未修改。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, body)
  const data = await chat(h, "看看灯声这一段。", { agentMode: "plan", ...policy })
  expect(n).toBe(2); expect(data.messages.at(-1)?.toolRuns?.map(r => r.status)).toEqual(["failed", "completed"])
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body); await missing(h, second)
})

it.each(["reject", "stop"] as const)("does not run a later tool in the same batch after %s at the confirmation prompt", async decision => {
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return batch(create(path, "first-write"), create(second, "next-write")) })
  const waiting = await chat(h, "把两条站台描写分开记。", { confirmationMode: "user_all" })
  const id = waiting.messages.at(-1)?.choices?.find(c => c.action === "confirm_discuss_write")?.confirmationId
  expect(id).toBeTruthy(); await missing(h, path); await missing(h, second)
  expect(h.activity).toEqual([true, false])
  expect(h.container.activity.hasTasks).toBe(true)
  if (decision === "reject") {
    const result = await chat(h, "取消这项操作", { discussWriteDecision: { confirmationId: id, decision } })
    expect(result.messages.at(-1)?.content).toContain("作者已取消")
  } else {
    await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId: waiting.session.sessionId })
  }
  await vi.waitFor(() => expect(nativeRows(h, waiting.session.sessionId).filter(m => m.role === "toolResult")).toMatchObject([
    { toolCallId: "first-write", isError: true }, { toolCallId: "next-write", isError: true },
  ]))
  const view = await rpc(h.facade, h, "synopsis.conversation.list")
  expect(view.messages.flatMap(m => [...(m.choices ?? [])]).filter(c => c.confirmationId === id)).toHaveLength(0)
  expect(view.messages.at(-1)?.toolRuns?.some(r => r.status === "running" || r.status === "completed")).toBe(false)
  if (decision === "stop") expect(view.messages.at(-1)?.error).toBe("用户停止对话")
  expect(h.activity).toEqual([true, false])
  expect(h.container.activity.hasTasks).toBe(false)
  await expect(chat(h, "确认", { discussWriteDecision: { confirmationId: id, decision: "approve" } })).rejects.toThrow("确认请求已失效")
  expect(calls).toBe(1); await missing(h, path); await missing(h, second)
})

it.each(["approve", "close"] as const)("keeps a paused write across same-book reopen and releases its owner on %s", async decision => {
  let calls = 0
  const h = await book(() => ++calls === 1 ? batch(create(path, "held-write")) : fauxAssistantMessage("已写入。"))
  const waiting = await chat(h, "保存灯声，先确认。", { confirmationMode: "user_all" })
  const confirmationId = waiting.messages.at(-1)?.choices?.find(c => c.action === "confirm_discuss_write")?.confirmationId
  expect(confirmationId).toBeTruthy()
  await missing(h, path)
  expect(h.activity).toEqual([true, false])
  expect(h.container.activity.hasTasks).toBe(true)
  const runtime = h.container.getCurrentRuntime()!
  await rpc(h.facade, h, "project.open")
  expect(h.container.getCurrentRuntime()).toBe(runtime)
  const approve = () => chat(h, "批准", { discussWriteDecision: { confirmationId, decision: "approve" } })
  if (decision === "approve") {
    await approve()
    expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
    expect(h.activity).toEqual([true, false, true, false])
    expect(calls).toBe(2)
  } else {
    await runtime.close()
    expect(h.activity).toEqual([true, false])
    expect(calls).toBe(1)
    await missing(h, path)
  }
  expect(h.container.activity.hasTasks).toBe(false)
  await expect(approve()).rejects.toThrow("确认请求已失效")
})

it("shows confirmation controls only while their owning callback is live; an unfinished export cannot restore them", async () => {
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return batch(create(path, "unfinished")) })
  const waiting = await chat(h, "把灯声另存，等我确认。", { confirmationMode: "user_all" })
  const card = waiting.messages.at(-1)!, id = card.choices!.find(c => c.action === "confirm_discuss_write")!.confirmationId!
  const sessionId = waiting.session.sessionId
  let output: { ticket: string }
  try {
    const live = await rpc(h.facade, h, "synopsis.conversation.list")
    expect(live.messages.find(m => m.messageId === card.messageId)?.choices).toEqual(card.choices)
    const db = new Database(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"), { readonly: true })
    try { expect(db.prepare("SELECT choices_json FROM synopsis_conversation_messages WHERE id = ?").pluck().get(card.messageId)).toBeNull() }
    finally { db.close() }
    expect(nativeRows(h, sessionId)).toMatchObject([{ role: "assistant", content: [{ id: "unfinished" }] }])
    output = await rpc(h.facade, h, "project.exportZip")
  } finally { await chat(h, "取消", { discussWriteDecision: { confirmationId: id, decision: "reject" } }) }
  const app = join(h.root, "restored-runtime"), target = { projectId: h.projectId, workspaceRootRef: join(h.root, "restored-book") }, ticket = randomUUID()
  await mkdir(join(app, "book-transfer"), { recursive: true })
  await copyFile(join(h.applicationDataRoot, "book-transfer", `out-${output.ticket}.zip`), join(app, "book-transfer", `in-${ticket}.zip`))
  let resumedCalls = 0
  const facade = new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot, model: piAuthorFixture(context => {
    expect(++resumedCalls).toBe(1)
    expect(context.messages.some(m => m.role === "assistant" && m.content.some(b => b.type === "toolCall" && b.id === "unfinished"))).toBe(true)
    expect(context.messages.some(m => m.role === "toolResult" && m.toolCallId === "unfinished")).toBe(false)
    return fauxAssistantMessage("上轮没有执行回执。")
  }) })); facades.add(facade)
  await rpc(facade, target, "project.importZip", { ticket }); await rpc(facade, target, "project.open")
  const legacyChoice = { action: "continue_discuss", label: "确认执行" }
  // Older clients stored the buttons along with actual durable choices. Detect actions by contract, never their labels.
  const db = new Database(join(app, "projects", h.projectId, "project.sqlite"))
  try { db.prepare("UPDATE synopsis_conversation_messages SET choices_json=? WHERE id=?").run(JSON.stringify([...card.choices!, legacyChoice]), card.messageId) }
  finally { db.close() }
  const list = await rpc(facade, target, "synopsis.conversation.list")
  expect(list.session.sessionId).toBe(sessionId)
  expect(list.messages.find(m => m.messageId === card.messageId)?.choices).toEqual([legacyChoice])
  await expect(chat({ ...target, facade }, "确认", { discussWriteDecision: { confirmationId: id, decision: "approve" } })).rejects.toThrow("确认请求已失效")
  const next = await chat({ ...target, facade }, "只说明状态，不补做。")
  expect(next.messages.find(m => m.messageId === card.messageId)?.choices).toEqual([legacyChoice])
  expect(nativeRows({ projectId: h.projectId, applicationDataRoot: app }, sessionId).filter(m => m.role === "toolResult")).toEqual([])
  expect(resumedCalls).toBe(1); await missing(target, path); await missing(h, path)
})

it("uses native file tools for all four book directories without changing chapter focus", async () => {
  const paths = ["设定集/地点/车站.md", "暂存区/候选.md", "参考文件/考据/车票.md", path]
  const revised = body.replace("电灯嗡了一声", "窗外响了一声")
  const blocked = ["大纲/卷计划.md", "章节正文/第一卷/第一章.md", "设定集/作品简介.md", "设定集/人物/林棠.json",
    "表现输出/笔风规则/共享.md", "暂存区/子目录/笔记.md", "表现输出/本作品描写/子目录/规则.md", "设定集/../大纲/越界.md"]
  let round = 0
  const h = await book(context => {
    const receipts = piReceipts(context)
    switch (++round) {
      case 1:
        return batch(fauxToolCall("write_file", { action: "describe" }), ...paths.map((p, index) => create(p, `create-${index}`)),
          ...blocked.map((p, index) => create(p, `blocked-${index}`)))
      case 2:
        expect(receipts[0]).toMatchObject({ status: "described", book: { mode: "create", overwrite: false, createDirectories: [
          { path: "设定集", directChildrenOnly: false }, { path: "暂存区", directChildrenOnly: true },
          { path: "参考文件", directChildrenOnly: false }, { path: "表现输出/本作品描写", directChildrenOnly: true },
        ] } })
        expect(receipts.slice(1, 5).map(receipt => receipt.status)).toEqual(paths.map(() => "file_written"))
        expect(receipts.slice(5).map(receipt => receipt.code)).toEqual(blocked.map(() => "file_not_allowed"))
        return batch(fauxToolCall("read_file", { action: "describe" }), ...paths.map(p => fauxToolCall("read_file", { path: p })),
          create(paths[0]!, "duplicate"), fauxToolCall("write_file", { path: paths[1], content: "覆盖" }))
      case 3:
        expect(receipts[13]).toMatchObject({ status: "described", book: { paths: expect.arrayContaining(paths) } })
        expect(receipts.at(-2)).toMatchObject({ status: "error", message: expect.stringContaining("文件已存在") })
        expect(receipts.at(-1)).toMatchObject({ code: "create_mode_required" })
        return batch(...paths.map(p => {
          const read = receipts.find(receipt => receipt.status === "file_read" && receipt.path === p)
          expect(read?.result?.content).toBe(body)
          return fauxToolCall("edit_file", { path: p, baseDigest: read.result.baseDigest,
            ops: [{ oldText: "电灯嗡了一声", newText: "窗外响了一声" }] })
        }))
      default:
        expect(round).toBe(4)
        expect(receipts.slice(-4)).toMatchObject(paths.map(p => ({ status: "file_edited", path: p })))
        return fauxAssistantMessage("已更新四类资料。")
    }
  })
  const result = await chat(h, "新建并校订这四类资料，不改章节。")
  expect(result.session.chapterSequence).toBe(1)
  expect(result.appendedDraft).toBeUndefined()
  for (const p of paths) expect(await readFile(join(h.workspaceRootRef, p), "utf8")).toBe(revised)
  const lineage = await rpc<{ entries: { sourceKind: string }[] }>(h.facade, h, "settings.lineage.list", { relativePath: paths[0] })
  expect(lineage.entries).toMatchObject([{ sourceKind: "workspace_save" }, { sourceKind: "workspace_save" }])
  expect(await rpc(h.facade, h, "chapter.list")).toEqual([])
})

it("rejects stale book edits and preserves the staging entry lifecycle", async () => {
  const setting = "设定集/港口.md", staging = "暂存区/本章讨论笔记.md"
  const staged = "# 讨论笔记\n\n## entry:ticket\n<!-- status: pending_promote -->\n<!-- sourceMessageId: msg-1 -->\n\n### 车票\n\n旧线索\n"
  let round = 0
  const h = await book(async context => {
    const receipts = piReceipts(context)
    if (++round === 1) return batch(...[setting, staging].map(p => fauxToolCall("read_file", { path: p })))
    if (round === 2) {
      await h.workspace.saveUserMarkdown(h.workspaceRootRef, setting, "作者手动新稿")
      const edit = (p: string, oldText: string, newText: string) => fauxToolCall("edit_file", { path: p,
        baseDigest: receipts.find(receipt => receipt.path === p).result.baseDigest, ops: [{ oldText, newText }] })
      return batch(edit(setting, body, "冲突覆盖"), edit(staging, "pending_promote", "settled"), edit(staging, "旧线索", "新线索"))
    }
    expect(round).toBe(3)
    expect(receipts.slice(-3)).toMatchObject([
      { code: "base_digest_mismatch", recovery: { read: { arguments: { path: setting } } } },
      { status: "error", message: expect.stringContaining("暂存条目只能修改标题或内容") },
      { status: "file_edited", path: staging },
    ])
    return fauxAssistantMessage("暂存文字已改，未改变条目状态；设定保留作者版本。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, setting, body)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, staging, staged)
  await chat(h, "更新设定和暂存笔记。")
  expect(await readFile(join(h.workspaceRootRef, setting), "utf8")).toBe("作者手动新稿")
  expect(await readFile(join(h.workspaceRootRef, staging), "utf8")).toBe(staged.replace("旧线索", "新线索"))
})

it.each(["approve", "reject"] as const)("confirms only settings writes in settings_write_confirm mode (%s)", async decision => {
  const setting = "设定集/车站.md", note = "暂存区/看法.md"
  let round = 0
  const h = await book(context => {
    if (++round === 1) return batch(create(note, "note"), create(setting, "setting"))
    expect(round).toBe(2)
    expect(piReceipts(context).slice(-2)).toMatchObject([{ status: "file_written", path: note }, { status: "file_written", path: setting }])
    return fauxAssistantMessage("已保存。")
  })
  const waiting = await chat(h, "保存笔记和确认过的车站设定。", { writePermissionMode: "settings_write_confirm" })
  expect(waiting.messages.at(-1)?.content).toContain(setting)
  const confirmationId = waiting.messages.at(-1)?.choices?.find(c => c.action === "confirm_discuss_write")?.confirmationId
  expect(confirmationId).toBeTruthy()
  expect(await readFile(join(h.workspaceRootRef, note), "utf8")).toBe(body)
  await missing(h, setting)
  const completed = await chat(h, decision === "approve" ? "确认" : "取消", { discussWriteDecision: { confirmationId, decision } })
  if (decision === "approve") {
    expect(await readFile(join(h.workspaceRootRef, setting), "utf8")).toBe(body)
    expect(round).toBe(2)
  } else {
    expect(completed.messages.at(-1)?.content).toContain("作者已取消")
    await missing(h, setting)
    expect(round).toBe(1)
  }
})

it("does not execute a truncated call; Pi can retry with complete arguments and read the newly created file in the same batch", async () => {
  let n = 0
  const h = await book(async context => {
    const results = context.messages.filter(m => m.role === "toolResult")
    if (++n === 1) return fauxAssistantMessage(create(path, "cut"), { stopReason: "length" })
    if (n === 2) {
      expect(results).toMatchObject([{ toolCallId: "cut", isError: true }]); await missing(h, path)
      return batch(create(path, "complete"), fauxToolCall("read_file", { path }, { id: "read-created" }))
    }
    expect(n).toBe(3)
    expect(results.map(m => [m.toolCallId, m.isError])).toEqual([["cut", true], ["complete", false], ["read-created", false]])
    expect(results[2]?.content[0]?.type === "text" && JSON.parse(results[2].content[0].text)).toMatchObject({ result: { content: body } })
    expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
    return fauxAssistantMessage("已重新提交并读回。")
  })
  const result = await chat(h, "把灯声记下来。", { maxModelCalls: 1 })
  expect(result.budgetAdvisory).toBeDefined(); expect(n).toBe(3)
})

it.each(["aborted", "error"] as const)("keeps an already-verified write if the provider ends with %s, without blaming the author", async stop => {
  let n = 0
  const message = "模拟服务返回中断原因"
  const h = await book(context => {
    if (++n === 1) return batch(create(path, "persisted-write"))
    expect(n).toBe(2)
    expect(context.messages.at(-1)?.role === "toolResult" || context.messages.some(m => m.role === "toolResult" && m.toolCallId === "persisted-write" && !m.isError)).toBe(true)
    return fauxAssistantMessage([fauxThinking("尚未完成的推敲"), fauxText("不完整的答复"), create(path, "unfinished-write")],
      { stopReason: stop, errorMessage: message })
  })
  await expect(chat(h, "保存灯声。不要改章节。" )).rejects.toThrow(stop === "aborted" ? /模型.*中断/u : message)
  const result = await rpc(h.facade, h, "synopsis.conversation.list")
  const last = result.messages.at(-1)!
  expect(last.error).toBeTruthy(); expect(last.error).not.toContain("用户停止")
  expect(last.toolRuns).toMatchObject([{ runId: "persisted-write", status: "completed" }])
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
  const rows = nativeRows(h, result.session.sessionId)
  expect(rows.filter(m => m.role === "toolResult")).toMatchObject([{ toolCallId: "persisted-write", isError: false }])
  expect(rows.at(-1)).toMatchObject({ role: "assistant", stopReason: stop, errorMessage: message, content: [] })
  expect(JSON.stringify([last, rows])).not.toMatch(/不完整的答复|尚未完成的推敲|unfinished-write/u)
  expect(h.container.activity.hasTasks).toBe(false)
})

it("continues a reply the provider cut off at its ceiling with a wider one instead of failing the turn", async () => {
  let n = 0
  const ceilings: (number | undefined)[] = []
  const h = await book(context => {
    if (++n === 1) return fauxAssistantMessage(fauxText("灯声刚刚落下，"), { stopReason: "length" })
    expect(n).toBe(2)
    expect(context.messages.some(message => message.role === "system" && getSystemMessageText(message).includes("接着写"))).toBe(true)
    return fauxAssistantMessage(fauxText("售票员抬起了头。"))
  }, undefined, { contextWindow: 300_000, onRequest: maxTokens => ceilings.push(maxTokens) })
  const result = await chat(h, "写一句站台描写。")
  expect(result.messages.at(-1)?.content).toBe("灯声刚刚落下，\n\n售票员抬起了头。")
  expect(ceilings).toHaveLength(2)
  expect(ceilings[1]!).toBeGreaterThan(ceilings[0]!)
  const rows = nativeRows(h, result.session.sessionId).filter(m => m.role === "assistant")
  expect(rows.map(m => [m.stopReason, m.content[0]?.type === "text" ? m.content[0].text : ""])).toEqual([
    ["length", "灯声刚刚落下，"], ["stop", "售票员抬起了头。"],
  ])
})

it("returns every continued segment with a note once the ceiling cannot be raised any further", async () => {
  let n = 0
  const h = await book(() => fauxAssistantMessage(fauxText(`第${++n}段。`), { stopReason: "length" }))
  const result = await chat(h, "写一段很长的描写。")
  expect(n).toBe(5)
  expect(result.messages.at(-1)?.content).toContain("第1段。")
  expect(result.messages.at(-1)?.content).toContain("第5段。")
  expect(result.messages.at(-1)?.content).toContain("自动续写 4 次后仍未结束")
})

it("hides and restores a complete signed tool exchange, without resurrecting compacted calls", async () => {
  let calls = 0, read: boolean | undefined
  const thought = { ...fauxThinking("先听一听。"), thinkingSignature: "archive-sig" }
  const h = await book(context => {
    if (++calls === 1) return fauxAssistantMessage([thought, fauxToolCall("read_file", { path }, { id: "archive-read" }),
      fauxToolCall("write_synopsis", { action: "describe" }, { id: "archive-desc" })], { stopReason: "toolUse" })
    if (read !== undefined) {
      const results = context.messages.filter(m => m.role === "toolResult").map(m => m.toolCallId)
      expect(results).toEqual(read ? ["archive-read", "archive-desc"] : [])
      const blocks = context.messages.flatMap(m => m.role === "assistant" ? m.content : [])
      expect(blocks.filter(b => b.type === "toolCall").map(b => b.id)).toEqual(results)
      expect(blocks.some(b => b.type === "thinking" && b.thinkingSignature === thought.thinkingSignature)).toBe(read)
    }
    return fauxAssistantMessage("这里只讨论灯声。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, body)
  const first = await chat(h, "听一听灯声，只讨论。"), sessionId = first.session.sessionId
  const target = first.messages.at(-1)!.messageId, original = nativeRows(h, sessionId)
  expect(original).toHaveLength(4)
  const remove = () => rpc<SynopsisConversationDeleteTurnResult>(h.facade, h, "synopsis.conversation.deleteTurn", { sessionId, messageId: target })
  const undo = (r: SynopsisConversationDeleteTurnResult) => rpc(h.facade, h, "synopsis.conversation.restoreTurn", {
    sessionId, messageIds: r.deletedMessageIds, contextIds: r.deletedContextIds,
  })
  read = true; await chat(h, "留一轮不删除。")
  const removed = await remove(); expect(removed.deletedMessageIds).toContain(target)
  expect(nativeRows(h, sessionId)).toHaveLength(1)
  read = false; await chat(h, "删除后再看看。")
  const restored = await undo(removed)
  expect(restored.messages.find(m => m.messageId === target)?.toolRuns?.map(r => [r.runId, r.status])).toEqual([["archive-read", "completed"], ["archive-desc", "completed"]])
  expect(nativeRows(h, sessionId).slice(0, 4)).toEqual(original)
  read = true; await chat(h, "撤销后再看看。")
  // Four author turns so far. At the start of turn 13 the host folds turns 1–4.
  for (let i = 5; i <= 12; i++) await chat(h, `后续讨论 ${i}。`)
  read = false; await chat(h, "折叠后核对。")
  const before = nativeRows(h, sessionId); expect(before).toHaveLength(9)
  const folded = await remove(); await undo(folded)
  expect(nativeRows(h, sessionId)).toEqual(before)
  await chat(h, "撤销删除也不应取消折叠。")
  expect(calls).toBe(15); expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
}, 60_000)

it("exports a real signed tool turn, reopens the imported book, and does not reuse a past describe as write permission", async () => {
  const first = "雨停时让售票员收起灯。", next = "只讨论上一条，不改梗概。"
  const thought = { ...fauxThinking("先核对灯的意象。"), thinkingSignature: "local-signature-1" }
  let n = 0, restoredCalls = 0
  const h = await book(() => {
    if (++n === 1) return fauxAssistantMessage([thought, create(path, "book-write"), fauxToolCall("write_synopsis", { action: "describe" }, { id: "old-description" })], { stopReason: "toolUse" })
    expect(n).toBe(2); return fauxAssistantMessage("灯声已另存。")
  })
  const sent = await chat(h, first)
  expect(sent.messages.at(-1)?.thinkingRounds).toEqual(expect.arrayContaining([expect.objectContaining({ round: 1, text: thought.thinking })]))
  const original = nativeRows(h, sent.session.sessionId)
  expect(original).toMatchObject([{ role: "assistant", content: [thought, { id: "book-write" }, { id: "old-description" }] },
    { role: "toolResult", toolCallId: "book-write" }, { role: "toolResult", toolCallId: "old-description" }, { role: "assistant" }])
  const output = await rpc<{ ticket: string }>(h.facade, h, "project.exportZip")
  const app = join(h.root, "imported-library"), target = { projectId: h.projectId, workspaceRootRef: join(h.root, "imported-workspace") }
  const ticket = randomUUID()
  await mkdir(join(app, "book-transfer"), { recursive: true })
  await copyFile(join(h.applicationDataRoot, "book-transfer", `out-${output.ticket}.zip`), join(app, "book-transfer", `in-${ticket}.zip`))
  await h.facade.close(); facades.delete(h.facade)
  const model = piAuthorFixture(context => {
    expect(context.messages.filter(m => m.role === "user" && m.content === first)).toHaveLength(1)
    expect(context.messages.filter(m => m.role === "user" && m.content === next)).toHaveLength(1)
    for (const message of original) expect(context.messages).toContainEqual(message)
    if (++restoredCalls === 1) return piCall("write_synopsis", { action: "invoke", markdown: "不应保存的替换。" })
    expect(restoredCalls).toBe(2)
    const last = context.messages.filter(m => m.role === "toolResult").at(-1)!
    expect(last.isError).toBe(true)
    expect(last.content[0]?.type === "text" && JSON.parse(last.content[0].text)).toMatchObject({ code: "describe_required" })
    return fauxAssistantMessage("只讨论，不改梗概。")
  })
  const open = async () => { const f = new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot, model })); facades.add(f); return f }
  const importer = await open()
  await rpc(importer, target, "project.importZip", { ticket })
  await importer.close(); facades.delete(importer)
  const desktop = await open()
  await rpc(desktop, target, "project.open")
  const before = await readFile(join(target.workspaceRootRef, sent.session.synopsisPath))
  expect(nativeRows({ applicationDataRoot: app, projectId: h.projectId }, sent.session.sessionId)).toEqual(original)
  const continued = await chat({ ...target, facade: desktop }, next)
  expect(continued.session.sessionId).toBe(sent.session.sessionId); expect(restoredCalls).toBe(2)
  expect(await readFile(join(target.workspaceRootRef, path), "utf8")).toBe(body)
  expect(await readFile(join(target.workspaceRootRef, sent.session.synopsisPath))).toEqual(before)
})
