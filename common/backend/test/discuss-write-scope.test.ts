import { fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai"
import { piAuthorFixture, piCall, piReceipts } from "./helpers/pi-author-fixture.js"
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import { digest } from "../src/core/index.js"
import { listFirstChapter, openChapterHarness, prepareChapterPlanning, seedCommittedChapter, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"

const synopsis = "# 第一章 雨夜旧站台\n\n林烬听见即将发车的广播，带着车票上了末班车。"
const outline = "# 第一章 雨夜旧站台\n\n林烬从车窗看见熟悉的身影。"
const choices = [{ label: "核对本章节奏", action: "continue_discuss" }] as const

function tagged(section: "synopsis" | "outline" | "draft", markdown: string) {
  return `<compose-${section}>\n${markdown}\n</compose-${section}>`
}

async function send(harness: ChapterHarness, message: string, extra = {}) {
  return harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method: "synopsis.conversation.send",
    payload: {
      projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      message, maxModelCalls: 12, ...extra,
    },
  })
}

type Execute = AIModelPort["execute"]
function draftTool(name: "write_draft" | "edit_draft", args?: Record<string, unknown>) {
  return piCall(name, args === undefined ? { action: "describe" } : { action: "invoke", ...args })
}

// Capture the actual native tool result presented to the provider at each step.
function draftSequence(replies: ReturnType<typeof piCall>[], finalText = "已核对工具回执。") {
  const receipts: ReturnType<typeof piReceipts> = []
  const model = piAuthorFixture(context => {
    const index = receipts.length
    if (index > replies.length) throw new Error("Unexpected model round after the final reply")
    receipts.push(piReceipts(context).at(-1))
    return replies[index] ?? fauxAssistantMessage(finalText)
  })
  return { model, receipts }
}

function modelReply(request: Parameters<Execute>[0], fields: Record<string, unknown>) {
  synopsisConversationStreamHub.setTodos(request.projectId, [
    { id: "write", content: "核对用户本轮要求", status: "completed" },
  ], Date.now())
  return nativeReply(request, { choices, ...fields })
}

// Mirrors the adapter boundary: no Todo side effects, legacy proposals, or invented receipts.
function nativeReply(request: Parameters<Execute>[0], fields: Record<string, unknown>) {
  return {
    result: {
      schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
      outcome: "continue", requestedReads: [], citedReadIds: [], producedArtifactIds: [],
      decisionRecordIds: [], unresolvedDependencies: [], reason: "Fixture", selfReview: "Fixture",
      artifact: { assistantMessage: "讨论回复", finalSelfReview: "Fixture", ...fields },
    },
    usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
  } satisfies Awaited<ReturnType<Execute>>
}

async function currentSession(harness: ChapterHarness) {
  const listed = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.list",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef } })
  if (!listed.ok) throw new Error(listed.error.message)
  return (listed.data as SynopsisConversationSendResult).session
}

describe("ordinary author agent", () => {
  it.each(["synopsis", "outline"] as const)("persists only the requested %s before giving the model its receipt", async (kind) => {
    const name = `write_${kind}`
    const next = kind === "synopsis" ? synopsis : outline
    let path = "", calls = 0
    const model = piAuthorFixture(async context => {
      const last = piReceipts(context).at(-1)
      switch (++calls) {
        case 1: return piCall(name, { action: "describe" })
        case 2:
          expect(last).toMatchObject({ name, status: "described" })
          return piCall(name, { action: "invoke", mode: "full", markdown: next })
        case 3:
          expect(last).toMatchObject({ name, status: `${kind}_written` })
          // Inspect disk and session before the model can ask for a readback or finish.
          expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(next)
          expect(last.result).toMatchObject({ path, persisted: true, baseDigest: digest(next) })
          expect(await currentSession(harness)).toMatchObject(kind === "synopsis"
            ? { lastAgentDigest: digest(next), synopsisContentState: "ai_written" }
            : { lastOutlineAgentDigest: digest(next), outlineContentState: "ai_written" })
          return piCall("read_file", { path })
        case 4:
          expect(last).toMatchObject({ name: "read_file", path, status: "file_read", result: { content: next, baseDigest: digest(next) } })
          return fauxAssistantMessage("已核对保存结果。")
        default: throw new Error("Unexpected planning round: " + calls)
      }
    })
    const harness = await openChapterHarness("Native planning receipt", { model })
    try {
      await seedCommittedChapter(harness)
      const official = await listFirstChapter(harness.facade, harness.projectId, harness.workspaceRootRef)
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const draft = await revisions.startForChapterSequence({ projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
        chapterSequence: 1, heading: "雨夜旧站台", body: "手稿里，售票员把车钥匙放进左边的抽屉。", source: "manual", workingDraftOnly: true })
      const focus = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.setFocus",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, chapterSequence: 1, focusKind: "chapter_body" } })
      if (!focus.ok) throw new Error(focus.error.message)
      const before = await currentSession(harness)
      const synopsisPath = before.synopsisPath, outlinePath = synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      path = kind === "synopsis" ? synopsisPath : outlinePath
      const other = kind === "synopsis" ? outlinePath : synopsisPath
      const read = (p: string) => harness.workspace.readMarkdown(harness.workspaceRootRef, p)
      const [otherBefore, officialBefore, draftsBefore] = await Promise.all([read(other), read(official.publishPath), revisions.listDraftVersions(draft.revisionTaskId)])
      expect(await read(path)).not.toBe(next)
      const response = await send(harness, kind === "synopsis" ? "梗概里让他赶上末班车，其余照旧。" : "只把细纲的收尾换成车窗前的一幕。")
      if (!response.ok) throw new Error(response.error.message)
      expect(calls).toBe(4)
      const data = response.data as SynopsisConversationSendResult
      expect(data.session).toMatchObject({ sessionId: before.sessionId, chapterSequence: 1, focusKind: before.focusKind, synopsisPath })
      expect(data.appendedDraft).toBeUndefined()
      expect(await read(path)).toBe(next)
      expect(await read(other)).toBe(otherBefore)
      expect(await read(official.publishPath)).toBe(officialBefore)
      expect(await revisions.listDraftVersions(draft.revisionTaskId)).toEqual(draftsBefore)
    } finally { await harness.container.close(); rmSync(harness.root, { recursive: true, force: true }) }
  })

  it.each(["synopsis", "outline", "book"] as const)("preserves the author's intervening editor save and recovers on the new %s text", async (kind) => {
    const original = "# 站台\n\n句尾先写站钟。"
    const manual = `${original}\n\n作者补记：票根留在右边口袋。`
    const final = manual.replace("站钟", "汽笛")
    const ops = [{ oldText: "站钟", newText: "汽笛" }]
    let path = "", calls = 0
    const model = piAuthorFixture(async context => {
      const last = piReceipts(context).at(-1)
      const stale = (baseDigest?: string) => kind === "synopsis"
        ? piCall("write_synopsis", { action: "invoke", mode: "full", markdown: original.replace("站钟", "汽笛"), ...(baseDigest ? { baseDigest } : {}) })
        : piCall("edit_file", { path, ops, baseDigest: baseDigest! })
      switch (++calls - (kind === "synopsis" ? 1 : 0)) {
        case 0: return piCall("write_synopsis", { action: "describe" })
        case 1: return piCall("read_file", { path })
        case 2:
          expect(last).toMatchObject({ name: "read_file", result: { content: original, baseDigest: digest(original) } })
          await editorSave(manual)
          return stale(kind === "synopsis" ? undefined : last.result.baseDigest)
        case 3:
        case 4:
          expect(await read(), `disk after model round ${calls - 1}`).toBe(manual)
          expect(last).toMatchObject({ status: "error", code: "base_digest_mismatch", path,
            baseDigest: digest(manual), recovery: { read: { name: "read_file", arguments: { path } } } })
          expect(context.messages.filter(m => m.role === "toolResult").at(-1)?.isError).toBe(true)
          if (kind !== "book") expect((await currentSession(harness))[kind === "synopsis" ? "synopsisContentState" : "outlineContentState"]).toBe("manual_modified")
          // Copying a digest from an error is not a read of the new text.
          return calls === (kind === "synopsis" ? 4 : 3) ? stale(last.baseDigest) : piCall(last.recovery.read.name, last.recovery.read.arguments)
        case 5:
          expect(last).toMatchObject({ name: "read_file", result: { content: manual, baseDigest: digest(manual) } })
          return piCall("edit_file", { path, baseDigest: last.result.baseDigest, ops })
        case 6:
          expect(last).toMatchObject({ name: "edit_file", status: kind === "book" ? "file_edited" : `${kind}_written`, result: { baseDigest: digest(final) } })
          expect(await read()).toBe(final)
          return fauxAssistantMessage("已保留手改，只换了站钟。")
        default: throw new Error(`Unexpected round ${calls}`)
      }
    })
    const harness = await openChapterHarness("Interleaved editor and agent", { model })
    const read = () => harness.workspace.readMarkdown(harness.workspaceRootRef, path)
    const editorSave = async (content: string) => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "workspace.save",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, relativePath: path, content } })
      if (!response.ok) throw new Error(response.error.message)
    }
    try {
      await prepareChapterPlanning(harness)
      const before = await currentSession(harness)
      path = kind === "book" ? "表现输出/本作品描写/句尾.md" : kind === "synopsis" ? before.synopsisPath : before.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await editorSave(original)
      const response = await send(harness, "只换句尾的那个声音，保留我新补的内容。")
      if (!response.ok) throw new Error(response.error.message)
      expect(calls).toBe(kind === "synopsis" ? 7 : 6)
      expect(await read()).toBe(final)
      expect((response.data as SynopsisConversationSendResult).session.focusKind).toBe(before.focusKind)
    } finally { await harness.container.close(); rmSync(harness.root, { recursive: true, force: true }) }
  })

  it("does not delegate to a second agent or publish even with chapter workflow enabled", async () => {
    const path = "表现输出/本作品描写/旧站台.md"
    const content = "# 旧站台\n\n站台先写钟声，再写人影。"
    let calls = 0
    const model = piAuthorFixture(context => {
      const tools = getCurrentTools(context.messages).map(tool => tool.name)
      expect(tools).toEqual(expect.arrayContaining(["read_file", "write_file", "write_draft"]))
      expect(tools).not.toContain("chapter_workflow")
      expect(tools).not.toContain("publish_draft")
      const last = context.messages.filter(m => m.role === "toolResult").at(-1)
      switch (++calls) {
        case 1: return piCall("chapter_workflow", { action: "invoke" })
        case 2:
          expect(last).toMatchObject({ toolName: "chapter_workflow", isError: true })
          return piCall("publish_draft", { action: "invoke" })
        case 3:
          expect(last).toMatchObject({ toolName: "publish_draft", isError: true })
          return piCall("write_file", { path, mode: "create", content })
        case 4:
          expect(last).toMatchObject({ toolName: "write_file", isError: false })
          return piCall("read_file", { path })
        case 5:
          expect(last?.content[0]?.type === "text" && JSON.parse(last.content[0].text)).toMatchObject({ status: "file_read", result: { content } })
          return fauxAssistantMessage("已核对站台描写。")
        default: throw new Error("Unexpected extra round")
      }
    })
    const harness = await openChapterHarness("One author agent with workflow enabled", { model })
    try {
      await prepareChapterPlanning(harness)
      const runtime = harness.container.getCurrentRuntime()!
      const settings = await runtime.readSettings()
      await runtime.saveSettings({ ...settings, creationDesk: { ...settings.creationDesk, chapterWorkflowEnabled: true } })
      const result = await send(harness, "给站台加一条描写，不动章节。")
      if (!result.ok) throw new Error(result.error.message)
      expect(calls).toBe(5)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(content)
      expect(await runtime.createChapterRevisionService().listUnpublished(harness.projectId)).toHaveLength(0)
    } finally { await harness.container.close(); rmSync(harness.root, { recursive: true, force: true }) }
  })

  it("reads a published source, creates and edits a book file using only native calls and real receipts", async () => {
    const author = "把前一章的行文节奏记进本作品描写，保留原稿。"
    const path = "表现输出/本作品描写/行文节奏.md"
    const initial = "# 行文节奏\n\n等灯亮起，再给出人物反应。"
    const updated = initial.replace("人物反应", "人物动作")
    let sourcePath = "", sourceText = "", step = 0
    const model = piAuthorFixture(async context => {
      expect(context.messages.filter(m => m.role === "user" && m.content === author)).toHaveLength(1)
      expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(expect.arrayContaining(["request_read", "write_file", "edit_file", "read_file"]))
      const results = context.messages.filter(m => m.role === "toolResult")
      const calls = context.messages.flatMap(m => m.role === "assistant" ? m.content.filter(block => block.type === "toolCall") : [])
      expect(results.map(m => [m.toolCallId, m.toolName, m.isError])).toEqual(calls.map(c => [c.id, c.name, false]))
      expect(new Set(calls.map(c => c.id)).size).toBe(step)
      const receipt = piReceipts(context).at(-1)
      switch (++step) {
        case 1: return piCall("request_read", { reads: [{ reason: "核读来源正文", expectedEvidence: "上一章原文",
          query: { exactKeys: [sourcePath], maxCandidates: 1, maxDepth: 0, sourceKinds: ["source"], readMode: "read_full" } }] })
        case 2:
          expect(receipt).toMatchObject({ name: "request_read", status: "read_completed" })
          expect(JSON.stringify(receipt.readEvidence)).toContain(sourceText.trim().slice(-30))
          return piCall("write_file", { path, mode: "create", content: initial })
        case 3:
          expect(receipt).toMatchObject({ name: "write_file", path, status: "file_written", result: { baseDigest: digest(initial) } })
          expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(initial)
          return piCall("edit_file", { path, baseDigest: receipt.result.baseDigest, ops: [{ oldText: "人物反应", newText: "人物动作" }] })
        case 4:
          expect(receipt).toMatchObject({ name: "edit_file", path, status: "file_edited", result: { baseDigest: digest(updated) } })
          return piCall("read_file", { path })
        case 5:
          expect(receipt).toMatchObject({ name: "read_file", path, status: "file_read", result: { content: updated } })
          return fauxAssistantMessage("已读回行文节奏，原章未改。")
        default: throw new Error("Unexpected extra round: " + step)
      }
    })
    const harness = await openChapterHarness("Isolated native author loop", { model })
    try {
      const source = await seedCommittedChapter(harness)
      const listed = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "chapter.list",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef } })
      if (!listed.ok) throw new Error(listed.error.message)
      sourcePath = (listed.data as { publishPath: string }[])[0]!.publishPath
      sourceText = source.body
      const before = await harness.workspace.readMarkdown(harness.workspaceRootRef, sourcePath)
      const focused = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.setFocus",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, chapterSequence: 2, focusKind: "plot_synopsis" } })
      if (!focused.ok) throw new Error(focused.error.message)
      const response = await send(harness, author)
      if (!response.ok) throw new Error(response.error.message)
      expect(step).toBe(5)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(updated)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, sourcePath)).toBe(before)
      const result = response.data as SynopsisConversationSendResult
      expect(result.session).toMatchObject({ chapterSequence: 2, focusKind: "plot_synopsis" })
      expect(result.appendedDraft).toBeUndefined()
      expect(result.messages.at(-1)?.toolRuns?.map(r => [r.name, r.status])).toEqual(
        ["request_read", "write_file", "edit_file", "read_file"].map(name => [name, "completed"]))
    } finally { await harness.container.close(); rmSync(harness.root, { recursive: true, force: true }) }
  })
})

describe("discussion authorizes and verifies current-turn writes", () => {
  it("recovers folded writing requirements through the conversation archive before drafting", async () => {
    const originalRequest = "本章结尾要分别写出两地守军及其领队接到消息后的反应。"
    const rewriteRequest = "按细纲重写本章草稿。"
    const body = "消息传来后，东门领队把车票交给站长，西门领队把接应信号改成了三盏灯。"
    let drafting = false, round = 0, archiveReads = 0, originalMessageId: string
    const model = piAuthorFixture(context => {
      if (!drafting) return fauxAssistantMessage("先讨论开场。")
      const last = piReceipts(context).at(-1)
      const archive = (args: object) => piCall("conversation_archive", { action: "invoke", arguments: JSON.stringify(args) })
      switch (++round) {
        case 1:
          expect(JSON.stringify(context.messages)).not.toContain(originalRequest)
          expect(getCurrentSystemPrompt(context.messages)).toMatch(/已压缩.*conversation_archive/u)
          return piCall("conversation_archive", { action: "describe" })
        case 2:
          expect(last).toMatchObject({ name: "conversation_archive", status: "described" })
          return archive({ operation: "search", query: "守军", role: "user" })
        case 3:
          expect(last).toMatchObject({ status: "archive_matches", result: { matches: [{ messageId: originalMessageId, role: "user" }] } })
          return archive({ operation: "read", messageId: originalMessageId })
        case 4:
        case 5:
          expect(last).toMatchObject({ status: "archive_message", result: { messageId: originalMessageId, role: "user", content: originalRequest } })
          return ++archiveReads === 1 ? archive({ operation: "read", messageId: originalMessageId }) : draftTool("write_draft")
        case 6: return draftTool("write_draft", { body })
        case 7:
          expect(last).toMatchObject({ status: "draft_written", result: { body } })
          return fauxAssistantMessage("已按找回的两地反应写入草稿。")
        default: throw new Error("Unexpected archive round")
      }
    })
    const harness = await openChapterHarness("Keep author directions across draft turns", { model })
    try {
      await seedCommittedChapter(harness)
      await prepareChapterPlanning(harness)
      const original = await send(harness, originalRequest)
      if (!original.ok) throw new Error(original.error.message)
      const { session, messages } = original.data as SynopsisConversationSendResult
      originalMessageId = messages.find((message) => message.role === "user" && message.content === originalRequest)!.messageId
      expect(await send(harness, rewriteRequest)).toMatchObject({ ok: true })
      const db = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        const hidden = db.prepare("UPDATE synopsis_discuss_context_messages SET hidden_at = ? WHERE session_id = ? AND kind IN ('author_message', 'author_bracket', 'pi_message')")
          .run(Date.now(), session.sessionId)
        expect(hidden.changes).toBeGreaterThanOrEqual(4)
        db.prepare(`INSERT INTO synopsis_discuss_context_messages
          (id, session_id, project_id, sequence_no, role, kind, content_text, content_digest, token_estimate, created_at_ms)
          SELECT ?, ?, ?, COALESCE(MAX(sequence_no), 0) + 1, 'user', 'phase_instruction', ?, ?, 100, ?
          FROM synopsis_discuss_context_messages WHERE session_id = ?`)
          .run(randomUUID(), session.sessionId, harness.projectId,
            JSON.stringify({ protocol: "discuss-history-summary-v1", userInputs: [originalRequest, rewriteRequest], exchanges: [] }),
            "legacy-history", Date.now(), session.sessionId)
      } finally { db.close() }

      drafting = true
      const result = await send(harness, "继续")
      if (!result.ok) throw new Error(result.error.message)
      expect((result.data as SynopsisConversationSendResult).appendedDraft).toBeDefined()
      expect(archiveReads).toBe(2)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("does not replay old prompt packs or select a stage from the author wording; recovers to write just the synopsis", async () => {
    const legacy = "【skill-pack:synopsis_discuss】旧包：会话升级前的提示。"
    let rewrite = false, rewriteCalls = 0
    const model = piAuthorFixture(context => {
      if (!rewrite) return fauxAssistantMessage("先聊这章。")
      const prompt = getCurrentSystemPrompt(context.messages)
      expect(JSON.stringify(context.messages)).not.toContain(legacy)
      expect(prompt).not.toMatch(/【prompt:(user-to-synopsis|synopsis-to-outline)】/u)
      expect(getCurrentTools(context.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(["write_outline", "write_synopsis"]))
      const last = piReceipts(context).at(-1)
      switch (++rewriteCalls) {
        case 1: return piCall("write_outline", { action: "invoke", mode: "full", markdown: outline })
        case 2:
          expect(last).toMatchObject({ name: "write_outline", code: "describe_required", status: "error" })
          return piCall("write_synopsis", { action: "describe" })
        case 3: return piCall("write_synopsis", { action: "invoke", markdown: synopsis })
        case 4:
          expect(last).toMatchObject({ status: "synopsis_written", result: { persisted: true } })
          return fauxAssistantMessage("只改了梗概。")
        default: throw new Error("Unexpected upgraded-session round")
      }
    })
    const harness = await openChapterHarness("Upgraded author session", { model })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, "先聊聊这个故事。")
      if (!first.ok) throw new Error(first.error.message)
      const path = (first.data as SynopsisConversationSendResult).session.synopsisPath
      const outlinePath = path.replace("[剧情梗概].md", "[剧情细纲].md")
      const beforeOutline = await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)
      const sessionId = (first.data as SynopsisConversationSendResult).session.sessionId
      const db = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        db.prepare(`INSERT INTO synopsis_discuss_context_messages
          (id, session_id, project_id, sequence_no, role, kind, content_text, content_digest, token_estimate, created_at_ms)
          SELECT ?, ?, ?, MAX(sequence_no)+1, 'system', 'phase_instruction', ?, ?, 40, ? FROM synopsis_discuss_context_messages WHERE session_id = ?`)
          .run(randomUUID(), sessionId, harness.projectId, legacy, digest(legacy), Date.now(), sessionId)
      } finally { db.close() }
      rewrite = true
      const result = await send(harness, "把现在这一章的故事概括换成他直接上末班车。")
      if (!result.ok) throw new Error(result.error.message)
      expect(result).toMatchObject({ ok: true })
      expect(rewriteCalls).toBe(4)
      const upgraded = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"), { readonly: true })
      try {
        const stored = upgraded.prepare("SELECT content_text FROM synopsis_discuss_context_messages WHERE session_id = ? AND (content_text = ? OR content_text LIKE '【prompt-pack:synopsis_discuss】%') ORDER BY sequence_no")
          .pluck().all(sessionId, legacy)
        expect(stored).toEqual([legacy]) // preserve audit history, do not append a legacy replacement pack
      } finally { upgraded.close() }
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(synopsis)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(beforeOutline)
      const changed = result.data as SynopsisConversationSendResult
      expect(changed.appendedDraft).toBeUndefined()
      expect(changed.autoContinue).toBeUndefined()
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("preserves a manually edited outline when batch planning proposes a replacement", async () => {
    const model: AIModelPort = {
      info: { provider: "test", model: "batch-planning", available: true, contextWindowTokens: 64_000 },
      execute(request, options) {
        expect(options?.outputMode).toBe("text")
        return Promise.resolve(modelReply(request, {
          assistantMessage: [
            "<compose-volume-meta>", "targetChapterCount: 1", "targetWordCount: 2000", "</compose-volume-meta>",
            '<compose-volume-chapter index="1">',
            "<compose-volume-chapter-synopsis>", synopsis.trim(), "</compose-volume-chapter-synopsis>",
            "<compose-volume-chapter-outline>", outline.trim(), "</compose-volume-chapter-outline>",
            "</compose-volume-chapter>",
          ].join("\n"),
        }))
      },
    }
    const harness = await openChapterHarness("Batch manual outline", { model })
    try {
      await prepareChapterPlanning(harness)
      const original = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.list",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef },
      })
      if (!original.ok) throw new Error(original.error.message)
      const path = (original.data as SynopsisConversationSendResult).session.synopsisPath
      const outlinePath = path.replace("[剧情梗概].md", "[剧情细纲].md")
      const manual = "# 第一章 雨夜旧站台\n\n手改细纲：留下车票，空手离开。"
      await harness.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, manual)
      const sent = await send(harness, "按卷准备章节材料。", {
        automation: "batch_chapter", automationStep: "volume_plan",
      })
      if (!sent.ok) throw new Error(sent.error.message)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(manual)
      expect((sent.data as SynopsisConversationSendResult).messages.at(-1)?.content).toContain("有手改规划，已保留")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("saves an authorized synopsis-only rewrite and preserves the existing outline and draft", async () => {
    const { model, receipts } = draftSequence([
      piCall("write_synopsis", { action: "describe" }), piCall("write_synopsis", { action: "invoke", markdown: synopsis }),
    ], "新梗概已保存。要不要再看细纲，由你决定。")
    const harness = await openChapterHarness("Synopsis rewrite with an existing draft", { model })
    try {
      await prepareChapterPlanning(harness)
      const revisions = harness.container.getCurrentRuntime()?.createChapterRevisionService()
      if (revisions === undefined) throw new Error("Missing revision service")
      const oldDraft = await revisions.startForChapterSequence({
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, chapterSequence: 1,
        heading: "第一章 雨夜旧站台", body: "林烬把车票留在窗台，转身离开。",
        volumeFolderName: "第一卷 待命名", source: "agent",
      })
      const original = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.list",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef },
      })
      if (!original.ok) throw new Error(original.error.message)
      const path = (original.data as SynopsisConversationSendResult).session.synopsisPath
      const outlinePath = path.replace("[剧情梗概].md", "[剧情细纲].md")
      const previousOutline = await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)
      const result = await send(harness, "重写梗概，这次让林烬赶上末班车。")
      if (!result.ok) throw new Error(result.error.message)
      const changed = result.data as SynopsisConversationSendResult
      expect(receipts.at(-1)).toMatchObject({ status: "synopsis_written", result: { persisted: true } })
      expect(changed.session.draftVersionId).toBe(oldDraft.versionId)
      expect(changed.autoContinue).toBeUndefined()
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toContain("带着车票上了末班车")
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(previousOutline)
      expect((await revisions.listDraftVersions(oldDraft.revisionTaskId)).versions.map((draft) => draft.versionId))
        .toEqual([oldDraft.versionId])
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("adds a publish choice for a new draft but not for an unchanged draft", async () => {
    const draft = { heading: "第一章 雨夜旧站台", body: "林烬站在窗边望着站台。广播响了一声，他拿起车票往外走。" }
    let round = 0, savedId: string | undefined
    const model = piAuthorFixture(context => {
      switch (round++ % 3) {
        case 0: return draftTool("write_draft")
        case 1: return draftTool("write_draft", draft)
        default: {
          const last = piReceipts(context).at(-1)
          expect(last).toMatchObject({ status: "draft_written", result: { body: draft.body } })
          if (savedId) expect(last.result).toMatchObject({ unchanged: true, draftVersionId: savedId })
          else { expect(last.result.unchanged).not.toBe(true); savedId = last.result.draftVersionId }
          return fauxAssistantMessage(last.result.notices.join("\n"))
        }
      }
    })
    const harness = await openChapterHarness("Unchanged draft", { model })
    try {
      await seedCommittedChapter(harness)
      const first = await send(harness, "修改第一章草稿。")
      if (!first.ok) throw new Error(first.error.message)
      const firstData = first.data as SynopsisConversationSendResult
      const saved = firstData.appendedDraft
      if (saved === undefined) throw new Error("Expected a saved draft")
      expect(firstData.messages.at(-1)?.choices?.find((choice) => choice.action === "promote_draft_to_body")
        ?.publishDraftVersionId).toBe(saved.draftVersionId)

      const revisions = harness.container.getCurrentRuntime()?.createChapterRevisionService()
      if (revisions === undefined) throw new Error("Missing revision service")
      const before = await revisions.listDraftVersions(saved.revisionTaskId)
      for (let repeat = 0; repeat < 2; repeat += 1) {
        const repeated = await send(harness, "再核对并修改第一章草稿。")
        if (!repeated.ok) throw new Error(repeated.error.message)
        const data = repeated.data as SynopsisConversationSendResult
        const reply = data.messages.at(-1)
        expect(reply?.content).toContain("草稿未变")
        expect(reply?.content).not.toContain("草稿已经写好")
        expect(reply?.content).not.toContain("草稿未落入草稿版本")
        expect((reply?.choices ?? []).some((choice) => choice.action === "promote_draft_to_body")).toBe(false)
        expect(data.appendedDraft).toBeUndefined()
      }
      const after = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(after.versions.map((draft) => draft.versionId)).toEqual(before.versions.map((draft) => draft.versionId))
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("continues past a retrieval advisory and never saves a legacy proposal or compose tag from prose", async () => {
    const proposal = { chapterDraftProposal: { base: "body", heading: "雨夜旧站台", body: "雨灯" }, planningWriteIntent: { draft: "write" } }
    const prose = `${JSON.stringify(proposal)}\n${tagged("draft", "# 雨夜旧站台\n\n雨灯")}\n以上是提案例子。`
    const path = "表现输出/本作品描写/站台灯.md"
    const reference = "# 站台灯\n\n站钟的灯罩裂了一道口子。"
    let round = 0
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++round) {
        case 1: return piCall("request_read", { reads: [{ reason: "核对描写", expectedEvidence: "站台灯原文", query: { exactKeys: [path], readMode: "read_full" } }] })
        case 2:
          expect(last.name).toBe("request_read")
          return piCall("read_file", { path })
        case 3:
          expect(last).toMatchObject({ name: "read_file", result: { content: reference } })
          return fauxAssistantMessage(prose)
        default: throw new Error("Unexpected round after legacy proposal")
      }
    })
    const harness = await openChapterHarness("Legacy draft at retrieval limit", { model })
    try {
      await prepareChapterPlanning(harness)
      const runtime = harness.container.getCurrentRuntime()!
      const settings = await runtime.readSettings()
      await runtime.saveSettings({ ...settings, execution: { ...settings.execution, maxRetrievalRounds: 1 } })
      await harness.workspace.saveUserMarkdown(harness.workspaceRootRef, path, reference)
      const result = await send(harness, "按细纲写正文草稿。", {
        maxModelCalls: 1, presentation: { minimumWordCount: 8, maximumWordCount: 20 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      expect(round).toBe(3)
      expect(data.budgetAdvisory).toBeDefined()
      expect(data.messages.at(-1)?.content).toBe(prose)
      expect(data.appendedDraft).toBeUndefined()
      expect(await runtime.createChapterRevisionService().listUnpublished(harness.projectId)).toHaveLength(0)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it.each([true, false])("checks the short terminal chunk before saving (repair=%s)", async (repair) => {
    const first = "雨".repeat(1_300)
    const shortFinal = "灯".repeat(556)
    const completion = "风".repeat(144)
    const replies = [
      draftTool("write_draft"),
      draftTool("write_draft", { mode: "chunk", heading: "雨夜旧站台", body: `# 雨夜旧站台\n\n${first}\n\n`, chunkIndex: 0 }),
      draftTool("write_draft", { mode: "chunk", body: shortFinal, chunkIndex: 1, done: true }),
      ...(repair ? [
        draftTool("write_draft", { mode: "chunk", body: "错序", chunkIndex: 0, done: true }),
        draftTool("write_draft", { mode: "chunk", body: "长".repeat(1_145), chunkIndex: 2, done: true }),
        draftTool("write_draft", { mode: "chunk", body: completion, chunkIndex: 2, done: true }),
      ] : []),
    ]
    const { model, receipts } = draftSequence(replies)
    const harness = await openChapterHarness("Chunk draft delivery", { model })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, "按本章细纲分块写草稿。", {
        presentation: { minimumWordCount: 2_000, maximumWordCount: 3_000 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      const response = data.messages.at(-1)
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      expect(receipts[3]).toMatchObject({ status: "error", message: expect.stringMatching(/1856 字，要求 2000–3000 字.*chunkIndex=2.*至少 144 字/u) })
      expect(receipts.slice(0, 4).some(r => r?.status === "draft_written")).toBe(false)
      if (repair) {
        expect(receipts[4]).toMatchObject({ status: "error", message: expect.stringContaining("序号应为 2，收到 0") })
        expect(receipts[5].message).toMatch(/3001 字，超过上限 3000 字.*重交 chunkIndex=2/u)
        expect(receipts[6]).toMatchObject({ status: "draft_written", result: { draftVersionId: data.appendedDraft?.draftVersionId } })
        expect(data.appendedDraft).toBeDefined()
        const saved = data.appendedDraft!
        expect((await revisions.listDraftVersions(saved.revisionTaskId)).versions).toMatchObject([{
          versionId: saved.draftVersionId, body: `${first}\n\n${shortFinal}${completion}`,
        }])
        expect(response?.choices?.find((choice) => choice.action === "promote_draft_to_body")?.publishDraftVersionId)
          .toBe(saved.draftVersionId)
      } else {
        expect(receipts).toHaveLength(4) // Pi ended normally, the host must not schedule a repair round.
        expect(response?.content).toContain("草稿分块未交齐")
        expect(response?.content).toContain("1856 字，要求 2000–3000 字")
        expect(data.appendedDraft).toBeUndefined()
        expect((response?.choices ?? []).some((choice) => choice.action === "promote_draft_to_body")).toBe(false)
        expect(await revisions.listUnpublished(harness.projectId)).toHaveLength(0)
      }
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it.each([true, false])("stages a short whole draft without saving a version (repair=%s)", async (repair) => {
    const shortDraft = "雨".repeat(1_866)
    const completion = "灯".repeat(134)
    const replies = [
      draftTool("write_draft"),
      draftTool("write_draft", { mode: "full", heading: "雨夜旧站台", body: `# 雨夜旧站台\n\n${shortDraft}` }),
      ...(repair ? [
        draftTool("write_draft", { mode: "full", heading: "废弃标题", body: "空".repeat(1_900) }),
        draftTool("write_draft", { mode: "chunk", chunkIndex: 1, body: "长".repeat(1_135), done: true }),
        draftTool("write_draft", { mode: "chunk", chunkIndex: 1, body: completion, done: true }),
      ] : []),
    ]
    const { model, receipts } = draftSequence(replies)
    const harness = await openChapterHarness("Short whole draft recovery", { model })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, "按细纲写完整草稿。", {
        noProgressGuardEnabled: true, noProgressGuardLimit: 4,
        presentation: { minimumWordCount: 2_000, maximumWordCount: 3_000 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      expect(receipts[2]).toMatchObject({ status: "draft_chunk_accepted", result: {
        chunk: { index: 0, nextIndex: 1, receivedChars: 1866, done: false },
        notices: [expect.stringMatching(/1866 字，要求 2000–3000 字.*chunkIndex=1.*至少 134 字、至多 1134 字/u)],
      } })
      expect(receipts[2].result.draftVersionId).toBeUndefined()
      const publishChoice = data.messages.at(-1)?.choices?.find((choice) => choice.action === "promote_draft_to_body")
      if (repair) {
        expect(receipts[3].message).toMatch(/本次整稿未替换已暂存的正文.*chunkIndex=1.*至少 134 字/u)
        expect(receipts[4].message).toMatch(/3001 字，超过上限 3000 字.*重交 chunkIndex=1/u)
        expect(receipts[5]).toMatchObject({ status: "draft_written", result: { draftVersionId: data.appendedDraft?.draftVersionId } })
        if (data.appendedDraft === undefined) throw new Error("Expected one saved draft")
        expect((await revisions.listDraftVersions(data.appendedDraft.revisionTaskId)).versions).toMatchObject([{
          versionId: data.appendedDraft.draftVersionId, body: `${shortDraft}\n\n${completion}`,
        }])
        expect(publishChoice?.publishDraftVersionId).toBe(data.appendedDraft.draftVersionId)
      } else {
        expect(receipts).toHaveLength(3)
        expect(data.messages.at(-1)?.content).toMatch(/草稿分块未交齐.*1866 字/u)
        expect(data.appendedDraft).toBeUndefined()
        expect(publishChoice).toBeUndefined()
        expect(await revisions.listUnpublished(harness.projectId)).toHaveLength(0)
      }
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("keeps the accepted version and its publish choice when a later edit fails the length check", async () => {
    const body = "林烬听见广播。末班车缓缓驶过站台。"
    const replies = [
      draftTool("write_draft"),
      draftTool("write_draft", { heading: "雨夜旧站台", body }),
      draftTool("write_draft", { heading: "雨夜旧站台", body }),
      draftTool("edit_draft"),
      draftTool("edit_draft", { ops: [{ oldText: "末班车缓缓驶过站台。", newText: "" }] }),
    ]
    const { model, receipts } = draftSequence(replies)
    const harness = await openChapterHarness("Invalid edit preserves a valid draft", { model })
    try {
      await seedCommittedChapter(harness)
      await prepareChapterPlanning(harness)
      const result = await send(harness, "重写本章草稿。", {
        presentation: { minimumWordCount: 12, maximumWordCount: 25 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      expect(receipts[3]).toMatchObject({ status: "draft_written", result: { unchanged: true, draftVersionId: receipts[2].result.draftVersionId } })
      expect(receipts[5]).toMatchObject({ name: "edit_draft", status: "error", message: expect.stringContaining("正文为 7 字，要求 12–25 字") })
      const saved = data.appendedDraft!
      expect(saved).toBeDefined()
      const versions = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(versions.versions.filter((version) => version.source !== "baseline")).toMatchObject([{ versionId: saved.draftVersionId, body }])
      const response = data.messages.at(-1)
      expect(response?.content).toContain("最近一次草稿工具未保存新版本")
      expect(response?.choices?.find((choice) => choice.action === "promote_draft_to_body")?.publishDraftVersionId)
        .toBe(saved.draftVersionId)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("keeps quoted publication wording in discussion and retries a short draft before saving", async () => {
    let draftCalls = 0
    let discussOnly = false
    const model = piAuthorFixture(context => {
      if (discussOnly) return fauxAssistantMessage("先检查句子，不发布。")
      const last = piReceipts(context).at(-1)
      switch (++draftCalls) {
        case 1: return draftTool("write_draft")
        case 2: return draftTool("write_draft", { heading: "雨夜旧站台", body: "林烬走了。" })
        case 3:
          expect(last).toMatchObject({ status: "draft_chunk_accepted", result: { chunk: { done: false } } })
          return draftTool("write_draft", { heading: "雨夜旧站台", body: "林烬听见广播，抓紧车票，从雨中穿过站台。" })
        case 4:
          expect(last).toMatchObject({ status: "draft_written" })
          return fauxAssistantMessage("草稿已保存，尚未发布。")
        default: throw new Error("Unexpected extra draft round")
      }
    })
    const harness = await openChapterHarness("Bounded draft", { model })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, "先不要点「草稿可以，发布正文」，请把末班车一幕写成草稿。", {
        presentation: { minimumWordCount: 12, maximumWordCount: 25 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      expect(data.appendedDraft?.draftVersionId).toBeTruthy()
      expect(draftCalls).toBe(4)
      const versions = await harness.container.getCurrentRuntime()!.createChapterRevisionService()
        .listDraftVersions(data.appendedDraft!.revisionTaskId)
      expect(versions.versions.filter((version) => version.source !== "baseline").map((version) => version.versionId))
        .toEqual([data.appendedDraft!.draftVersionId])
      expect(data.messages.at(-1)?.choices?.[0]?.publishDraftVersionId).toBe(data.appendedDraft?.draftVersionId)
      discussOnly = true
      const denied = await send(harness, "先不要点「草稿可以，发布正文」，我还在检查句子。")
      expect(denied.ok).toBe(true)
      expect(await harness.container.getCurrentRuntime()?.createChapterRevisionService().listUnpublished(harness.projectId))
        .toHaveLength(1)
      const bare = await send(harness, "发布旧草稿", { publishDraftVersionId: data.appendedDraft!.draftVersionId })
      if (bare.ok) throw new Error("A bare version id was accepted in precise mode")
      expect(bare.error.message).toContain("发布正文」按钮")
      const stale = await send(harness, "发布旧草稿", { preciseAction: "publish", publishDraftVersionId: randomUUID() })
      if (stale.ok) throw new Error("A stale release confirmation was accepted")
      expect(stale.error.message).toContain("草稿已变更")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })
})
