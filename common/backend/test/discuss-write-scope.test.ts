import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import { digest } from "../src/core/index.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { listFirstChapter, openChapterHarness, prepareChapterPlanning, seedCommittedChapter, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"
import { textFixtureModel } from "./helpers/discuss-fixture-text.js"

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
  return {
    choices: undefined,
    toolRequest: args === undefined ? { name, action: "describe" }
      : { name, action: "invoke", arguments: JSON.stringify(args) },
  }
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

function nativeTool(request: Parameters<Execute>[0], name: string, args?: object) {
  return nativeReply(request, { toolRequest: args === undefined ? { name, action: "describe" }
    : { name, action: "invoke", arguments: JSON.stringify(args) } })
}

function toolReceipts(options: Parameters<Execute>[1]) {
  return (options?.contextMessages ?? []).flatMap(({ role, content }) => {
    if (role !== "system") return []
    try {
      const r = JSON.parse(content)
      return r?.protocol === "synopsis-tools-v1" && typeof r.name === "string" && typeof r.status === "string" ? [r] : []
    } catch { return [] }
  })
}

async function currentSession(harness: ChapterHarness) {
  const listed = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.list",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef } })
  if (!listed.ok) throw new Error(listed.error.message)
  return (listed.data as SynopsisConversationSendResult).session
}

describe("ordinary author agent", () => {
  it.each(["synopsis", "outline"] as const)("persists only the requested %s before giving the model its receipt", async (kind) => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const name = `write_${kind}`
    const next = kind === "synopsis" ? synopsis : outline
    let path = "", calls = 0
    const model: AIModelPort = {
      info: fake.info,
      async classifyDiscussTurn() { throw new Error("Ordinary text must go straight to the author agent") },
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        const last = toolReceipts(options).at(-1)
        switch (++calls) {
          case 1: return nativeTool(request, name)
          case 2:
            expect(last).toMatchObject({ name, status: "described" })
            return nativeTool(request, name, { mode: "full", markdown: next })
          case 3:
            expect(last).toMatchObject({ name, status: `${kind}_written` })
            // Independent filesystem and session reads BEFORE the model can request read_file or finish.
            expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(next)
            expect(last.result).toMatchObject({ path, persisted: true, baseDigest: digest(next) })
            expect(await currentSession(harness)).toMatchObject(kind === "synopsis"
              ? { lastAgentDigest: digest(next), synopsisContentState: "ai_written" }
              : { lastOutlineAgentDigest: digest(next), outlineContentState: "ai_written" })
            return nativeTool(request, "read_file", { path })
          case 4:
            expect(last).toMatchObject({ name: "read_file", path, status: "file_read", result: { content: next, baseDigest: digest(next) } })
            return nativeReply(request, { assistantMessage: "已核对保存结果。" })
          default: throw new Error("Unexpected planning round: " + calls)
        }
      },
    }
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
    const fake = new FakeAiModelAdapter(randomUUID)
    const model: AIModelPort = {
      info: fake.info,
      async classifyDiscussTurn() { throw new Error("Unexpected classifier") },
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        const last = toolReceipts(options).at(-1)
        const stale = (baseDigest?: string) => kind === "synopsis"
          ? nativeTool(request, "write_synopsis", { mode: "full", markdown: original.replace("站钟", "汽笛"), baseDigest })
          : nativeTool(request, "edit_file", { path, ops, baseDigest })
        switch (++calls - (kind === "synopsis" ? 1 : 0)) {
          case 0: return nativeTool(request, "write_synopsis")
          case 1: return nativeTool(request, "read_file", { path })
          case 2:
            expect(last).toMatchObject({ name: "read_file", result: { content: original, baseDigest: digest(original) } })
            await editorSave(manual)
            // A full replacement with no explicit digest is still based on the initial model snapshot.
            return stale(kind === "synopsis" ? undefined : last.result.baseDigest)
          case 3:
          case 4:
            expect(await read(), `disk after model round ${calls - 1}`).toBe(manual)
            expect(last, JSON.stringify(last)).toMatchObject({ status: "error", code: "base_digest_mismatch", path,
              baseDigest: digest(manual), recovery: { read: { name: "read_file", arguments: { path } } } })
            if (kind !== "book") expect((await currentSession(harness))[kind === "synopsis" ? "synopsisContentState" : "outlineContentState"]).toBe("manual_modified")
            // Copying a digest from an error is not a read of the new text.
            return calls === (kind === "synopsis" ? 4 : 3) ? stale(last.baseDigest)
              : nativeTool(request, last.recovery.read.name, last.recovery.read.arguments)
          case 5:
            expect(last).toMatchObject({ name: "read_file", result: { content: manual, baseDigest: digest(manual) } })
            return nativeTool(request, "edit_file", { path, baseDigest: last.result.baseDigest, ops })
          case 6:
            expect(last).toMatchObject({ name: "edit_file", status: kind === "book" ? "file_edited" : `${kind}_written`, result: { baseDigest: digest(final) } })
            expect(await read()).toBe(final)
            return nativeReply(request, { assistantMessage: "已保留手改，只换了站钟。" })
          default: throw new Error(`Unexpected round ${calls}`)
        }
      },
    }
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

  it("reads a published source, creates and edits a book file using only native calls and real receipts", async () => {
    const author = "把前一章的行文节奏记进本作品描写，保留原稿。"
    const path = "表现输出/本作品描写/行文节奏.md"
    const initial = "# 行文节奏\n\n等灯亮起，再给出人物反应。"
    const updated = initial.replace("人物反应", "人物动作")
    const fake = new FakeAiModelAdapter(randomUUID)
    let sourcePath = "", sourceText = "", step = 0, classifications = 0
    const model: AIModelPort = {
      info: fake.info,
      async classifyDiscussTurn() { classifications++; throw new Error("Unexpected preclassification of ordinary author input") },
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        expect(options?.authorMessage).toBe(author)
        expect(options?.discussToolNames).toEqual(expect.arrayContaining(["request_read", "write_file", "edit_file", "read_file"]))
        const receipts = toolReceipts(options)
        const tool = (name: string, args: object) => nativeTool(request, name, args)
        switch (++step) {
          case 1: {
            const reply = nativeReply(request, {})
            return { ...reply, result: { ...reply.result, outcome: "request_read", requestedReads: [{ requestId: randomUUID(),
              reason: "核读来源正文", expectedEvidence: "上一章原文", query: { exactKeys: [sourcePath], semanticTexts: [], anchorIds: [],
                directions: ["both"], maxCandidates: 1, maxDepth: 0, sourceKinds: ["source"], readMode: "read_full" } }] } }
          }
          case 2:
            expect(request.committedReadIds.length).toBeGreaterThan(0)
            expect(JSON.stringify([request.input, options?.contextMessages])).toContain(sourceText.trim().slice(-30))
            return tool("write_file", { path, mode: "create", content: initial })
          case 3: {
            expect(receipts.at(-1), JSON.stringify(receipts.at(-1))).toMatchObject({ name: "write_file", path, status: "file_written", result: { baseDigest: digest(initial) } })
            expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(initial)
            return tool("edit_file", { path, baseDigest: receipts.at(-1).result.baseDigest, ops: [{ oldText: "人物反应", newText: "人物动作" }] })
          }
          case 4:
            expect(receipts.at(-1)).toMatchObject({ name: "edit_file", path, status: "file_edited", result: { baseDigest: digest(updated) } })
            return tool("read_file", { path })
          case 5:
            expect(receipts.at(-1)).toMatchObject({ name: "read_file", path, status: "file_read", result: { content: updated } })
            return nativeReply(request, { assistantMessage: "已读回行文节奏，原章未改。" })
          default: throw new Error("Unexpected extra round: " + step)
        }
      },
    }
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
      expect(classifications).toBe(0)
      expect(step).toBe(5)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(updated)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, sourcePath)).toBe(before)
      expect((response.data as SynopsisConversationSendResult).appendedDraft).toBeUndefined()
    } finally { await harness.container.close(); rmSync(harness.root, { recursive: true, force: true }) }
  })
})

describe("discussion authorizes and verifies current-turn writes", () => {
  it("recovers folded writing requirements through the conversation archive before drafting", async () => {
    const originalRequest = "本章结尾要分别写出两地守军及其领队接到消息后的反应。"
    const rewriteRequest = "按细纲重写本章草稿。"
    const fake = new FakeAiModelAdapter(randomUUID)
    let drafting = false
    let archiveReads = 0
    let originalMessageId: string
    const model: AIModelPort = {
      info: fake.info,
      async classifyDiscussTurn(input) {
        if (drafting) expect(JSON.stringify(input.recentMessages)).not.toContain(originalRequest)
        return { scope: drafting ? { draft: "write" } : {}, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } }
      },
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        if (!drafting) return modelReply(request, { assistantMessage: "我建议只改开场。" })
        const context = options?.contextMessages ?? []
        const archived = context.flatMap((message) => {
          try {
            const payload = JSON.parse(message.content)
            return payload.name === "conversation_archive" ? [payload] : []
          } catch { return [] }
        })
        const replyWithTool = (action: "describe" | "invoke", args?: object) => modelReply(request, {
          choices: undefined,
          toolRequest: { name: "conversation_archive", action, ...(args === undefined ? {} : { arguments: JSON.stringify(args) }) },
        })
        expect(JSON.stringify(request.input)).not.toContain(originalRequest)
        if (!archived.some((result) => result.status === "described")) {
          expect(context.map((message) => message.content).join("\n")).not.toContain(originalRequest)
          expect(context.some((message) => message.content.includes("已压缩") && message.content.includes("conversation_archive"))).toBe(true)
          return replyWithTool("describe")
        }
        const latest = archived.at(-1)
        if (latest.status === "described") {
          return replyWithTool("invoke", { operation: "search", query: "守军", role: "user" })
        }
        if (latest.status === "archive_matches") {
          expect(latest.result.matches).toMatchObject([{ messageId: originalMessageId, role: "user" }])
          expect(latest.result.matches).toHaveLength(1)
          return replyWithTool("invoke", { operation: "read", messageId: originalMessageId })
        }
        expect(latest.status).toBe("archive_message")
        expect(latest.result).toMatchObject({ messageId: originalMessageId, role: "user", content: originalRequest })
        archiveReads += 1
        if (archiveReads === 1) return replyWithTool("invoke", { operation: "read", messageId: originalMessageId })
        return modelReply(request, {
          assistantMessage: tagged("draft", "# 第一章 雨夜旧站台\n\n消息传来后，东门领队派人疏散百姓，西门守卫把接应信号改成了三盏灯。"),
        })
      },
    }
    const harness = await openChapterHarness("Keep author directions across draft turns", { model: textFixtureModel(model) })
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
        db.prepare("UPDATE synopsis_discuss_context_messages SET hidden_at = ? WHERE kind IN ('phase_request', 'phase_response')")
          .run(Date.now())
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

  it("refreshes an upgraded session's prompt pack and retries when the requested synopsis was replaced by an outline", async () => {
    let rewrite = false
    let rewriteCalls = 0
    const model = {
      classifyDiscussTurn() {
        return Promise.resolve({ scope: rewrite ? { synopsis: "rewrite" as const } : {}, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } })
      },
      execute(request, options) {
        if (!rewrite) return Promise.resolve(modelReply(request, {}))
        const context = options?.contextMessages ?? []
        const packs = context.filter(({ content }) => content.startsWith("【prompt-pack:synopsis_discuss】"))
        expect(packs).toHaveLength(1)
        expect(context.some(({ content }) => content.startsWith("【skill-pack:synopsis_discuss】"))).toBe(false)
        const currentPack = packs[0]!.content
        // 默认包只有三份通用提示；阶段专用正文仅在本轮阶段提示中。
        expect(currentPack.match(/【prompt:[a-z0-9-]+】/gu)).toEqual([
          "【prompt:starsea-writing】", "【prompt:discuss-workflow】", "【prompt:plot-synopsis】",
        ])
        expect(options?.phasePrompt?.text).toContain("【prompt:user-to-synopsis】")
        expect(options?.phasePrompt?.text).toContain("通读并抽正典清单")
        expect(options?.phasePrompt?.text).not.toContain("【prompt:synopsis-to-outline】")
        expect(options?.phasePrompt?.text).toMatch(/write_synopsis|改梗概/u)
        rewriteCalls += 1
        if (rewriteCalls === 2) {
          expect(context.some(({ content }) => content.includes("tool_unavailable") && content.includes("write_outline"))).toBe(true)
        }
        return Promise.resolve(modelReply(request, rewriteCalls === 1
          ? { choices: undefined, toolRequest: { name: "write_outline", action: "describe" } }
          : { assistantMessage: tagged("synopsis", synopsis) }))
      },
    } satisfies AIModelPort
    const harness = await openChapterHarness("Sticky synopsis scope", { model: textFixtureModel(model) })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, "先聊聊这个故事。")
      if (!first.ok) throw new Error(first.error.message)
      const path = (first.data as SynopsisConversationSendResult).session.synopsisPath
      const outlinePath = path.replace("[剧情梗概].md", "[剧情细纲].md")
      const legacy = "【skill-pack:synopsis_discuss】旧包\n\n{\"protocol\":\"synopsis-skills-v1\",\"kind\":\"default_pack\",\"skillIds\":[\"plot-synopsis\"]}"
      const db = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        const replaced = db.prepare("UPDATE synopsis_discuss_context_messages SET content_text = ?, content_digest = ? WHERE session_id = ? AND content_text LIKE '【prompt-pack:synopsis_discuss】%'")
          .run(legacy, digest(legacy), (first.data as SynopsisConversationSendResult).session.sessionId)
        expect(replaced.changes).toBe(1)
      } finally { db.close() }
      rewrite = true
      const result = await send(harness, "把现在这一章的故事概括换成他直接上末班车。")
      if (!result.ok) throw new Error(result.error.message)
      expect(result).toMatchObject({ ok: true })
      expect(rewriteCalls).toBe(2)
      const upgraded = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"), { readonly: true })
      try {
        const stored = upgraded.prepare("SELECT content_text FROM synopsis_discuss_context_messages WHERE session_id = ? AND (content_text = ? OR content_text LIKE '【prompt-pack:synopsis_discuss】%') ORDER BY sequence_no")
          .pluck().all((first.data as SynopsisConversationSendResult).session.sessionId, legacy)
        expect(stored).toEqual([legacy, expect.stringContaining("【prompt-pack:synopsis_discuss】")])
      } finally { upgraded.close() }
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toContain("带着车票上了末班车")
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).not.toContain("熟悉的身影")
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
    const model = {
      classifyDiscussTurn() {
        return Promise.resolve({
          scope: { synopsis: "rewrite" as const },
          usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 },
        })
      },
      execute(request) {
        return Promise.resolve(modelReply(request, {
          assistantMessage: tagged("synopsis", synopsis),
          choices: [
            { label: "用新梗概重写细纲", action: "confirm_synopsis" },
          ],
        }))
      },
    } satisfies AIModelPort
    const harness = await openChapterHarness("Synopsis rewrite with an existing draft", { model: textFixtureModel(model) })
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
    const fake = new FakeAiModelAdapter(randomUUID)
    const draft = {
      base: "body", heading: "第一章 雨夜旧站台",
      body: "林烬站在窗边望着站台。广播响了一声，他拿起车票往外走。",
    }
    const model: AIModelPort = {
      info: fake.info,
      classifyDiscussTurn() {
        return Promise.resolve({ scope: { draft: "write" }, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } })
      },
      execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        return Promise.resolve(modelReply(request, {
          assistantMessage: tagged("draft", `# ${draft.heading}\n\n${draft.body}`),
        }))
      },
    }
    const harness = await openChapterHarness("Unchanged draft", { model: textFixtureModel(model) })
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
        expect(reply?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBe(false)
        expect(data.appendedDraft).toBeUndefined()
      }
      const after = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(after.versions.map((draft) => draft.versionId)).toEqual(before.versions.map((draft) => draft.versionId))
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("does not save an out-of-range legacy proposal when discussion retrieval is exhausted", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const chapterDraftProposal = { base: "body", heading: "# 雨夜旧站台", body: "# 雨夜旧站台\n\n雨灯" }
    const requestedReads = [{
      requestId: randomUUID(), reason: "核对站台资料", expectedEvidence: "站台说明",
      query: { exactKeys: ["参考文件/站台.md"], semanticTexts: [], anchorIds: [], directions: ["both"],
        maxCandidates: 2, maxDepth: 1, sourceKinds: ["reference"] },
    }]
    const model: AIModelPort = {
      info: fake.info,
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        const reply = modelReply(request, { chapterDraftProposal, planningWriteIntent: { draft: "write" } })
        return { ...reply, result: { ...reply.result, outcome: "request_read", requestedReads } }
      },
    }
    const harness = await openChapterHarness("Legacy draft at retrieval limit", { model })
    try {
      await prepareChapterPlanning(harness)
      const runtime = harness.container.getCurrentRuntime()!
      const settings = await runtime.readSettings()
      await runtime.saveSettings({ ...settings, execution: { ...settings.execution, maxRetrievalRounds: 1 } })
      const result = await send(harness, "按细纲写正文草稿。", {
        batchProceed: true, presentation: { minimumWordCount: 8, maximumWordCount: 20 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      expect(data.messages.at(-1)?.content).toContain("本轮读取预算已用完，未保存本次草稿提案。第1章正文为 2 字")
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
    const contexts: string[] = []
    let call = 0
    const model: AIModelPort = {
      async classifyDiscussTurn() {
        return { scope: { draft: "write" }, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } }
      },
      async execute(request, options) {
        contexts.push((options?.contextMessages ?? []).map(({ content }) => content).join("\n"))
        return modelReply(request, replies[call++] ?? {})
      },
    }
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
      expect(contexts[3]).toContain('"status":"error"')
      expect(contexts[3]).toMatch(/1856 字，要求 2000–3000 字.*chunkIndex=2.*至少 144 字/u)
      expect(contexts[3]).not.toContain('"status":"draft_written"')
      expect(contexts[3]).not.toContain("系统衔接：本轮草稿已交付")
      if (repair) {
        expect(contexts[4]).toContain("序号应为 2，收到 0")
        expect(contexts[5]).toContain("3001 字，超过上限 3000 字")
        expect(contexts[5]).toContain("重交 chunkIndex=2")
        expect(contexts[6]).toContain('"status":"draft_written"')
        expect(contexts[6]).toContain("系统衔接：本轮草稿已交付")
        expect(data.appendedDraft).toBeDefined()
        const saved = data.appendedDraft!
        expect((await revisions.listDraftVersions(saved.revisionTaskId)).versions).toMatchObject([{
          versionId: saved.draftVersionId, body: `${first}\n\n${shortFinal}${completion}`,
        }])
        expect(response?.choices?.find((choice) => choice.action === "promote_draft_to_body")?.publishDraftVersionId)
          .toBe(saved.draftVersionId)
      } else {
        expect(contexts[4]).toContain('"gate":"draft_tool_incomplete"')
        expect(response?.content).toContain("本轮没有生成可保存的完整草稿")
        expect(response?.content).toContain("1856 字，要求 2000–3000 字")
        expect(data.appendedDraft).toBeUndefined()
        expect(response?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBe(false)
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
    const contexts: string[] = []
    let call = 0
    const model: AIModelPort = {
      async classifyDiscussTurn() {
        return { scope: { draft: "write" }, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } }
      },
      async execute(request, options) {
        contexts.push((options?.contextMessages ?? []).map(({ content }) => content).join("\n"))
        return modelReply(request, replies[call++] ?? {})
      },
    }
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
      expect(contexts[2]).toContain('"status":"draft_chunk_accepted"')
      expect(contexts[2]).toContain('"chunk":{"index":0,"nextIndex":1,"receivedChars":1866,"done":false}')
      expect(contexts[2]).toMatch(/1866 字，要求 2000–3000 字.*chunkIndex=1.*至少 134 字、至多 1134 字/u)
      expect(contexts[2]).not.toContain('"status":"draft_written"')
      const publishChoice = data.messages.at(-1)?.choices?.find((choice) => choice.action === "promote_draft_to_body")
      if (repair) {
        expect(contexts[3]).toMatch(/本次整稿未替换已暂存的正文.*chunkIndex=1.*至少 134 字/u)
        expect(contexts[4]).toMatch(/3001 字，超过上限 3000 字.*重交 chunkIndex=1/u)
        expect(contexts[5]).toContain('"status":"draft_written"')
        if (data.appendedDraft === undefined) throw new Error("Expected one saved draft")
        expect((await revisions.listDraftVersions(data.appendedDraft.revisionTaskId)).versions).toMatchObject([{
          versionId: data.appendedDraft.draftVersionId, body: `${shortDraft}\n\n${completion}`,
        }])
        expect(publishChoice?.publishDraftVersionId).toBe(data.appendedDraft.draftVersionId)
      } else {
        expect(data.messages.at(-1)?.content).toContain("本轮没有生成可保存的完整草稿")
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
    const contexts: string[] = []
    const fake = new FakeAiModelAdapter(randomUUID)
    let call = 0
    const model: AIModelPort = {
      info: fake.info,
      async classifyDiscussTurn() {
        return { scope: { draft: "write" }, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } }
      },
      async execute(request, options) {
        if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
        contexts.push((options?.contextMessages ?? []).map(({ content }) => content).join("\n"))
        return modelReply(request, replies[call++] ?? {})
      },
    }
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
      expect(contexts[5]).toContain("正文为 7 字，要求 12–25 字")
      expect(contexts[5]).not.toContain('"status":"draft_edited"')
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
    const model = {
      classifyDiscussTurn() {
        return Promise.resolve({ scope: discussOnly ? {} : { draft: "write" as const }, usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 } })
      },
      execute(request) {
        if (discussOnly) return Promise.resolve(modelReply(request, {}))
        draftCalls += 1
        const body = draftCalls === 1 ? "林烬走了。" : "林烬听见广播，抓紧车票，从雨中穿过站台。"
        return Promise.resolve(modelReply(request, {
          assistantMessage: tagged("draft", `# 雨夜旧站台\n\n${body}`),
        }))
      },
    } satisfies AIModelPort
    const harness = await openChapterHarness("Bounded draft", { model: textFixtureModel(model) })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, "先不要点「草稿可以，发布正文」，请把末班车一幕写成草稿。", {
        presentation: { minimumWordCount: 12, maximumWordCount: 25 },
      })
      if (!result.ok) throw new Error(result.error.message)
      const data = result.data as SynopsisConversationSendResult
      expect(data.appendedDraft?.draftVersionId).toBeTruthy()
      expect(draftCalls).toBe(2)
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
      const stale = await send(harness, "发布旧草稿", { publishDraftVersionId: randomUUID() })
      if (stale.ok) throw new Error("A stale release confirmation was accepted")
      expect(stale.error.message).toContain("草稿已变更")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })
})
