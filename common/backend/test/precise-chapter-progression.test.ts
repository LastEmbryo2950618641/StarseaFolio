import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it, vi } from "vitest"
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai"
import { piAuthorFixture, piCall, piReceipts } from "./helpers/pi-author-fixture.js"
import { PROTOCOL_VERSION, type RevisionDraftVersion, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { DiscussTurnWriteScope } from "@starseafolio/prompt-contracts"
import type { AIModelPort, DiscussTurnClassificationInput, TurnPhaseInput } from "../src/application/turns/ports/ai-model-port.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import { serializeVolumePlanningState } from "../src/application/chapters/volume-planning-gate.js"
import { digest } from "../src/core/index.js"
import { createOpenCodeChapterFileTools } from "../src/infrastructure/filesystem/opencode-chapter-file-tools.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import {
  confirmedVolumeStorylineFixture,
  openChapterHarness,
  prepareChapterPlanning,
  type ChapterHarness,
} from "./helpers/chapter-coordination-harness.js"
import { textFixtureModel } from "./helpers/discuss-fixture-text.js"

const EMPTY_SYNOPSIS = "# 第一章 雨夜旧站台 剧情梗概\n\n"
const EMPTY_OUTLINE = "# 第一章 雨夜旧站台 剧情细纲\n\n"

const composeSynopsis = "# 第一章 雨夜旧站台 剧情梗概\n\n林烬在末班车广播前追上失踪者留下的线索。"
const composeOutline = "# 第一章 雨夜旧站台 剧情细纲\n\n- 章定位：雨夜站台的选择。\n- 场1：广播响起，林烬发现车票背面有字。"
const composeDraft = "广播响了三遍。林烬把车票按在掌心，最后上了车。"
const revisedDraft = "广播响了三遍。林烬把车票折好放进口袋，转身走进雨里。"

function composeText(input: Readonly<{ synopsis?: string; outline?: string; draft?: string }>): string {
  return [
    input.synopsis === undefined ? undefined : `<compose-synopsis>\n${input.synopsis}\n</compose-synopsis>`,
    input.outline === undefined ? undefined : `<compose-outline>\n${input.outline}\n</compose-outline>`,
    input.draft === undefined ? undefined : `<compose-draft>\n# 第一章 雨夜旧站台\n\n${input.draft}\n</compose-draft>`,
  ].filter((part): part is string => part !== undefined).join("\n\n")
}

const composeAll = composeText({ synopsis: composeSynopsis, outline: composeOutline, draft: composeDraft })
const handoffToStyleReview = (text: string): string => `${text}\n\n<review-draft-style/>`
const composeAndReview = handoffToStyleReview(`已完成构思。\n\n${composeAll}`)

function toolRequest(name: string, args?: object): string {
  return [
    "<tool-request>", `name: ${name}`, `action: ${args === undefined ? "describe" : "invoke"}`,
    ...(args === undefined ? [] : [`arguments: ${JSON.stringify(args)}`]), "</tool-request>",
  ].join("\n")
}

// Two real Pi requests seed the fixed action: one sequential batch, then a final
// reply only after the provider has seen every matching host receipt. Later author
// turns use their own script; no fixture translates prose into tool calls.
function composeSeed(options: {
  draft?: string | false; review?: boolean; draftOutcome?: "error" | "draft_chunk_accepted";
  next?: FauxResponseFactory
} = {}): FauxResponseFactory {
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  let round = 0
  return (context, ...rest) => {
    if (++round === 1) {
      const snapshot = context.messages.findLast(m => m.role === "user" && typeof m.content === "string"
        && m.content.startsWith("以下是本书当前材料快照"))
      const { focus, priorAuthorRequirements } = JSON.parse(String(snapshot?.content).split("\n").slice(1).join("\n"))
      expect(priorAuthorRequirements).toBeDefined()
      const entries = [[focus.planningPaths.synopsis, composeSynopsis], [focus.planningPaths.outline, composeOutline],
        ...(options.draft === false ? [] : [[focus.draftPath, options.draft ?? composeDraft]])]
      return fauxAssistantMessage(entries.map(([path, content], i) => fauxToolCall("write_file", { path, content }, { id: ids[i]! })), { stopReason: "toolUse" })
    }
    if (round === 2) {
      const results = context.messages.filter(m => m.role === "toolResult" && ids.some(id => id === m.toolCallId))
      const statuses = ["synopsis_written", "outline_written", ...(options.draft === false ? [] : [options.draftOutcome ?? "draft_written"])]
      expect(results.map(m => [m.toolCallId, m.toolName, m.isError, m.content[0]?.type === "text" && JSON.parse(m.content[0].text).status]))
        .toEqual(statuses.map((status, i) => [ids[i], "write_file", status === "error", status]))
      return fauxAssistantMessage(options.review ? handoffToStyleReview("已完成构思。") : "已核对本轮写入回执。")
    }
    if (!options.next) throw new Error("Unexpected provider request after the fixed compose action")
    return options.next(context, ...rest)
  }
}

type DiscussCall = Readonly<{
  chapterSequence: number
  prompt: string
  context: string
  materials: TurnPhaseInput["synopsisDiscuss"]
  authorMessage: string | null | undefined
  discussToolNames: readonly string[] | undefined
}>
type PhaseCall = Readonly<{ phase: string; prompt: string; systemRules: string; skillId: string | undefined }>

/**
 * Scripted synopsis_discuss model. Non-discuss phases delegate to the deterministic fake so
 * publish/review pipelines keep working. `reply` returns the tagged plain-text response.
 */
function createPreciseModel(input: Readonly<{
  author?: FauxResponseFactory
  classifier?: (message: string, context: DiscussTurnClassificationInput) => DiscussTurnWriteScope
  classifyCalls?: string[]
  discussCalls?: DiscussCall[]
  phaseCalls?: PhaseCall[]
  reply?: (call: DiscussCall) => string | undefined
  streamedThinking?: (call: DiscussCall) => string | undefined
  reviewDraftStyle?: NonNullable<AIModelPort["reviewDraftStyle"]>
}>): AIModelPort {
  const delegate = new FakeAiModelAdapter(randomUUID)
  const scripted: AIModelPort = {
    info: delegate.info,
    ...(input.author ? { authorModel: piAuthorFixture(input.author).authorModel! } : {}),
    ...(input.reviewDraftStyle === undefined ? {} : { reviewDraftStyle: input.reviewDraftStyle }),
    ...(input.classifier === undefined ? {} : {
      classifyDiscussTurn(args: DiscussTurnClassificationInput) {
        input.classifyCalls?.push(args.message)
        return Promise.resolve({
          scope: input.classifier!(args.message, args),
          usage: { inputTokens: 5, outputTokens: 5, latencyMs: 0, modelCalls: 1 },
        })
      },
    }),
    async execute(request, options) {
      if (request.phase !== "synopsis_discuss") {
        input.phaseCalls?.push({
          phase: request.phase,
          prompt: options?.phasePrompt?.text ?? "",
          systemRules: options?.contextMessages?.filter((message) => message.kind === "system_rules").map(({ content }) => content).join("\n") ?? "",
          skillId: options?.ingestionSkill?.id,
        })
        return delegate.execute(request, options)
      }
      const discuss = (request.input as TurnPhaseInput).synopsisDiscuss
      const call = {
        chapterSequence: discuss?.chapterSequence ?? 1,
        prompt: options?.phasePrompt?.text ?? "",
        context: (options?.contextMessages ?? []).map((message) => message.content).join("\n"),
        materials: discuss,
        authorMessage: options?.authorMessage,
        discussToolNames: options?.discussToolNames,
      }
      input.discussCalls?.push(call)
      const thinking = input.streamedThinking?.(call)
      if (thinking !== undefined) options?.onPartial?.({ reasoningDelta: thinking })
      synopsisConversationStreamHub.setTodos(request.projectId, [
        { id: "write", content: "核对用户本轮要求", status: "completed" },
      ], Date.now())
      return {
        result: {
          schemaVersion: 1,
          envelopeId: request.envelopeId,
          contextId: request.contextId,
          phase: request.phase,
          outcome: "continue",
          requestedReads: [],
          citedReadIds: [...request.committedReadIds],
          producedArtifactIds: [],
          decisionRecordIds: [],
          unresolvedDependencies: [],
          reason: "Fixture",
          selfReview: "Fixture",
          artifact: {
            assistantMessage: input.reply?.(call) ?? "我们就按当前方向继续讨论。",
            finalSelfReview: "Fixture",
          },
        },
        usage: { inputTokens: 10, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
      }
    },
  }
  return textFixtureModel(scripted)
}

async function invoke<T>(harness: ChapterHarness, method: string, payload: Record<string, unknown>): Promise<T> {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method,
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload },
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as T
}

async function send(harness: ChapterHarness, payload: Record<string, unknown>): Promise<SynopsisConversationSendResult> {
  return invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.send", {
    maxModelCalls: 40,
    ...payload,
  })
}

async function expectSendRejects(
  harness: ChapterHarness,
  payload: Record<string, unknown>,
  messagePattern: RegExp,
): Promise<void> {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method: "synopsis.conversation.send",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, maxModelCalls: 40, ...payload },
  })
  expect(response.ok).toBe(false)
  if (!response.ok) expect(response.error.message).toMatch(messagePattern)
}

async function clearChapterPlanningMaterials(harness: ChapterHarness): Promise<string> {
  const path = (await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})).session.synopsisPath
  const outlinePath = path.replace("[剧情梗概].md", "[剧情细纲].md")
  await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, path, EMPTY_SYNOPSIS)
  await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, EMPTY_OUTLINE)
  const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
  try {
    database.prepare(`
      update synopsis_conversation_sessions
      set synopsis_confirmed_at_ms = null, last_agent_digest = ?, last_outline_agent_digest = ?, focus_kind = 'plot_synopsis'
      where project_id = ? and chapter_sequence = 1
    `).run(digest(EMPTY_SYNOPSIS), digest(EMPTY_OUTLINE), harness.projectId)
  } finally {
    database.close()
  }
  return path
}

async function closeHarness(harness: ChapterHarness): Promise<void> {
  await harness.container.close()
  rmSync(harness.root, { recursive: true, force: true })
}

describe("precise chapter progression", () => {
  it("allows explicit edits within the default confirmation mode without pausing", async () => {
    let round = 0
    let path = ""
    const replacement = "# 第一章 雨夜旧站台 剧情梗概\n\n她改从侧门进站，找到那封没有落款的信。"
    const model = piAuthorFixture(context => {
      if (round++ === 0) return piCall("write_file", { path, content: replacement })
      expect(piReceipts(context).at(-1)).toMatchObject({ name: "write_file", status: "synopsis_written" })
      return fauxAssistantMessage("梗概已重写。")
    })
    const harness = await openChapterHarness("Default key-mode edit", { model })
    try {
      await prepareChapterPlanning(harness)
      path = (await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})).session.synopsisPath
      const result = await send(harness, { message: "只改本章梗概，保留细纲。" })
      expect(result.messages.at(-1)?.content).toContain("梗概已重写")
      expect(result.messages.flatMap((message) => message.choices ?? [])).not.toContainEqual(
        expect.objectContaining({ action: "confirm_discuss_write" }),
      )
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(replacement)
    } finally {
      await closeHarness(harness)
    }
  })

  it("requires a bound decision before a stage rollback in key mode", async () => {
    let round = 0
    const model = piAuthorFixture(context => {
      if (++round === 1) return piCall("restage_chapter", { action: "describe" })
      if (round === 2) return piCall("restage_chapter", { action: "invoke", arguments: JSON.stringify({ targetStage: "synopsis", reason: "作者要求回退" }) })
      expect(piReceipts(context).at(-1)).toMatchObject({ status: "restaged" })
      return fauxAssistantMessage("已处理回退请求。")
    })
    const harness = await openChapterHarness("Key-mode rollback decision", { model })
    try {
      await prepareChapterPlanning(harness)
      const { session } = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      const outlinePath = session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const read = () => harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)
      const original = await read()
      const waiting = await send(harness, { confirmationMode: "user_key", message: "请回退到梗概，并清除细纲。" })
      const choice = waiting.messages.at(-1)?.choices?.find(({ action }) => action === "confirm_discuss_write")
      expect(choice?.confirmationId).toBeDefined()
      expect(await read()).toBe(original)
      const result = await send(harness, {
        message: "确认执行",
        discussWriteDecision: { confirmationId: choice?.confirmationId, decision: "approve" },
      })
      expect(result.messages.at(-1)?.content).toContain("已处理回退请求")
      await expect(read()).rejects.toThrow()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([true, false])("binds a chapter write to a single explicit decision (approved=%s)", async (approved) => {
    let round = 0
    let path = ""
    const replacement = "# 第一章 雨夜旧站台 剧情梗概\n\n他在雨停之前走进无人认领的站台，取走了广播室遗留的车票。"
    const model = piAuthorFixture(context => {
      if (++round === 1) return piCall("write_file", { path, content: replacement })
      expect(approved).toBe(true)
      expect(round).toBe(2)
      expect(piReceipts(context).at(-1)).toMatchObject({ name: "write_file", status: "synopsis_written", result: { persisted: true, baseDigest: digest(replacement) } })
      return fauxAssistantMessage("本轮处理完成。")
    })
    const harness = await openChapterHarness("Explicit confirmation of chapter file writes", { model })
    try {
      await prepareChapterPlanning(harness)
      path = (await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})).session.synopsisPath
      const read = () => harness.container.workspace.readMarkdown(harness.workspaceRootRef, path)
      const original = await read()
      const writes = vi.spyOn(harness.workspace, "saveSynopsisMarkdown")
      const waiting = await send(harness, { confirmationMode: "user_all", message: "重写剧情梗概" })
      const choice = waiting.messages.at(-1)?.choices?.find(({ action }) => action === "confirm_discuss_write")
      expect(choice?.confirmationId).toBeDefined()
      expect(await read()).toBe(original)
      await expectSendRejects(harness, { message: "确认", discussWriteDecision: { confirmationId: randomUUID(), decision: "approve" } }, /确认请求已失效/u)
      expect(writes).not.toHaveBeenCalled()
      const result = await send(harness, {
        message: approved ? "确认执行" : "取消操作", discussWriteDecision: { confirmationId: choice!.confirmationId, decision: approved ? "approve" : "reject" },
      })
      expect(round).toBe(approved ? 2 : 1)
      expect(result.messages.at(-1)?.content).toContain(approved ? "本轮处理完成" : "作者已取消 write_file")
      expect(result.messages.flatMap(message => message.choices ?? []).some(c => c.action === "confirm_discuss_write")).toBe(false)
      await expectSendRejects(harness, {
        message: "重复确认", discussWriteDecision: { confirmationId: choice!.confirmationId, decision: "approve" },
      }, /确认请求已失效/u)
      expect(writes).toHaveBeenCalledTimes(approved ? 1 : 0)
      expect(await read()).toBe(approved ? replacement : original)
    } finally {
      await closeHarness(harness)
    }
  })

  it("writes and edits the chapter files by path, reads back pending changes, and refuses unlisted paths", async () => {
    let round = 0
    let synopsisPath = ""
    let outlinePath = ""
    const draftPath = "工作草稿/第1章.md"
    const model = createPreciseModel({
      author: context => {
        const prompt = getCurrentSystemPrompt(context.messages), last = piReceipts(context).at(-1)
        switch (++round) {
          case 1:
            expect(prompt).toContain(JSON.stringify({ kind: "synopsis", path: synopsisPath, access: "write" }))
            expect(prompt).toContain(JSON.stringify({ kind: "draft", path: draftPath, access: "write" }))
            expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(expect.arrayContaining([
              "read_file", "write_file", "edit_file", "write_synopsis", "write_outline", "write_draft", "edit_draft",
            ]))
            return piCall("write_file", { path: "工作草稿/第2章.md", content: composeDraft })
          case 2:
            expect(last).toMatchObject({ code: "file_not_allowed" })
            return piCall("write_outline", { action: "describe" })
          case 3:
            expect(last.status).toBe("described")
            return piCall("write_outline", { action: "invoke", mode: "full", markdown: composeOutline })
          case 4:
            expect(last).toMatchObject({ status: "outline_written", result: { persisted: true, markdown: composeOutline, baseDigest: digest(composeOutline) } })
            return piCall("write_file", { path: synopsisPath, content: composeSynopsis })
          case 5:
            expect(last).toMatchObject({ status: "synopsis_written", result: { markdown: composeSynopsis } })
            return piCall("read_file", { path: synopsisPath })
          case 6:
            expect(last).toMatchObject({ status: "file_read", result: { content: composeSynopsis, exists: true, baseDigest: digest(composeSynopsis) } })
            return piCall("edit_file", { path: synopsisPath, baseDigest: last.result.baseDigest, ops: [{ oldText: "留下的线索", newText: "留下的字条" }] })
          case 7:
            expect(last.result.markdown).toBe(composeSynopsis.replace("留下的线索", "留下的字条"))
            return piCall("write_file", { path: draftPath, content: composeDraft })
          case 8:
            expect(last).toMatchObject({ status: "draft_written", result: { body: composeDraft, draftLabel: "v1" } })
            return piCall("read_file", { path: draftPath })
          case 9:
            expect(last).toMatchObject({ status: "file_read", result: { baseDigest: digest(composeDraft), draftVersionId: expect.any(String), draftLabel: "v1" } })
            return piCall("edit_file", { path: draftPath, baseDigest: last.result.baseDigest, ops: [{ oldText: "最后上了车。", newText: "她招手，他跨上车。" }] })
          case 10:
            expect(last).toMatchObject({ status: "draft_edited", result: { body: composeDraft.replace("最后上了车。", "她招手，他跨上车。"), draftLabel: "v2" } })
            return fauxAssistantMessage(handoffToStyleReview("三份材料已完成。"))
          default: throw new Error("Unexpected request after review handoff")
        }
      },
      reviewDraftStyle: async ({ draft }) => {
        expect(draft).toBe(composeDraft.replace("最后上了车。", "她招手，他跨上车。"))
        return { verdict: "pass", issues: [], usage: { inputTokens: 4, outputTokens: 2, latencyMs: 0 } }
      },
    })
    const harness = await openChapterHarness("Chapter files by path", { model })
    try {
      await prepareChapterPlanning(harness)
      synopsisPath = await clearChapterPlanningMaterials(harness)
      outlinePath = synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      expect(round).toBe(10)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis.replace("留下的线索", "留下的字条"))
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(composeOutline)
      const savedDraft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", {
        versionId: sent.appendedDraft?.draftVersionId,
      })
      expect(savedDraft.heading).toBe(synopsisPath.split("/").at(-1)?.replace(" [剧情梗概].md", ""))
      expect(sent.messages.at(-1)?.choices).toContainEqual(expect.objectContaining({
        action: "promote_draft_to_body", publishDraftVersionId: sent.appendedDraft?.draftVersionId,
      }))
      expect(sent.messages.at(-1)?.toolRuns?.filter((run) => run.status === "failed")).toEqual([
        expect.objectContaining({ name: "write_file", arguments: expect.stringContaining("工作草稿/第2章.md") }),
      ])
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
    } finally {
      await closeHarness(harness)
    }
  })

  it.each(["corrected", "full-write", "repeat", "vary"] as const)("returns failed draft edits and lets the model recover (%s)", async (mode) => {
    const draftPath = "工作草稿/第1章.md"
    const base = `${composeDraft}\n\n“都起来。”\n\n一屋子人起得参差不齐。`
    const after = base.replace("都起来。", "慢慢起来。")
    const staleOps = [
      { oldText: "广播响了三遍。", newText: "这处不能被部分写入。" },
      { oldText: "“起来。”\n\n一屋子人起得参差不齐。", newText: "“慢慢起来。”\n\n一屋子人起得参差不齐。" },
    ]
    let step = 0
    const edit = (ops = staleOps, baseDigest = digest(base)) => piCall("edit_file", { path: draftPath, baseDigest, ops })
    const corrected = () => edit([{ oldText: "“都起来。”", newText: "“慢慢起来。”" }])
    const model = createPreciseModel({
      author: composeSeed({ draft: base, next: context => {
        const receipts = piReceipts(context), last = receipts.at(-1)
        switch (step++) {
          case 0: return piCall("read_file", { path: draftPath })
          case 1:
            expect(last).toMatchObject({ status: "file_read", result: { baseDigest: digest(base), draftVersionId: expect.any(String) } })
            return edit(staleOps, "stale-digest")
          case 2:
            expect(last.code).toBe("base_digest_mismatch")
            return edit()
          case 3:
            expect(last).toMatchObject({ code: "old_text_not_found", appliedCount: 0, failedOpIndex: 1, matchCount: 0,
              draftLabel: "v1", recovery: { read: { name: "read_file" }, fullWrite: { name: "write_file" } } })
            expect(JSON.stringify(last)).toContain("都起来。")
            return mode === "corrected" ? piCall("read_file", { path: draftPath })
              : mode === "vary" ? edit([{ oldText: "没有这句话", newText: "改成这样" }]) : piCall("edit_file", { ops: staleOps, path: draftPath })
          case 4:
            if (mode === "corrected") { expect(last.result.content).toBe(base); return corrected() }
            expect(receipts.filter(r => r.code === "old_text_not_found")).toHaveLength(2)
            if (mode === "vary") return edit([{ oldText: "还是找不到", newText: "改成这样" }])
            return mode === "full-write" ? piCall("write_file", { path: draftPath, content: after }) : corrected()
          case 5:
            if (mode === "vary") { expect(receipts.filter(r => r.code === "old_text_not_found")).toHaveLength(3); return corrected() }
            // fall through: the previous native call performed the recovery.
          case 6:
            expect(last).toMatchObject({ status: mode === "full-write" ? "draft_written" : "draft_edited", result: { body: after } })
            return fauxAssistantMessage("已调整原文。")
          default: throw new Error("Unexpected request after the accepted edit")
        }
      } }),
    })
    const harness = await openChapterHarness("Draft patch recovery", { model })
    try {
      await prepareChapterPlanning(harness)
      const initial = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const firstVersion = initial.appendedDraft!
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const patched = await send(harness, { message: "把草稿这句改柔和一点", proceedMode: "precise", noProgressGuardEnabled: false })
      const versions = (await revisions.listDraftVersions(firstVersion.revisionTaskId)).versions.filter((version) => version.source !== "baseline")
      expect(versions.map((version) => version.body)).toEqual([base, after])
      expect(patched.messages.at(-1)?.content).toContain("已调整原文")
      expect(patched.autoContinue).toBeUndefined()
      expect(step).toBe(mode === "vary" ? 7 : 6)
      expect(patched.appendedDraft?.draftVersionId).toBe(versions.at(-1)?.versionId)
    } finally {
      await closeHarness(harness)
    }
  })

  it("routes authorized draft reads, edits and writes through the injected file tools", async () => {
    const draftPath = "工作草稿/第1章.md"
    const proposed = composeDraft.replace("三遍", "一遍")
    const after = proposed.replace("上了车", "下了车")
    const calls: string[] = []
    const writes: string[] = []
    let step = 0
    const model = createPreciseModel({
      author: composeSeed({ next: context => {
        const last = piReceipts(context).at(-1)
        switch (step++) {
          case 0: return piCall("read_file", { path: draftPath })
          case 1: return piCall("edit_file", { path: "工作草稿/第2章.md", ops: [{ oldText: "三遍", newText: "一遍" }] })
          case 2:
            expect(last.code).toBe("file_not_allowed")
            return piCall("edit_file", { path: draftPath, ops: [{ oldText: "不存在", newText: "一遍" }] })
          case 3:
            expect(last).toMatchObject({ code: "old_text_not_found", failedOpIndex: 0, matchCount: 0, appliedCount: 0 })
            return piCall("edit_file", { path: draftPath, ops: [{ oldText: "三遍", newText: "一遍" }] })
          case 4:
            expect(last.status).toBe("draft_edited")
            return piCall("write_file", { path: draftPath, content: revisedDraft })
          case 5:
            expect(last.message).toContain("OpenCode Write: unavailable")
            return piCall("write_file", { path: draftPath, content: after })
          case 6:
            expect(last.status).toBe("draft_written")
            return fauxAssistantMessage("本轮已修改。")
          default: throw new Error("The scripted model already delivered the draft")
        }
      } }),
    })
    const harness = await openChapterHarness("Delegated chapter files", {
      model,
      chapterFileTools: {
        async read(content) { calls.push("Read"); return content },
        async write(content) {
          calls.push("Write")
          writes.push(content)
          if (content === revisedDraft) throw new Error("OpenCode Write: unavailable")
          return content
        },
        async edit(content, ops) {
          calls.push("Edit")
          expect(content).toBe(composeDraft)
          return createOpenCodeChapterFileTools(join(harness.applicationDataRoot, "test-snapshots")).edit(content, ops)
        },
      },
    })
    try {
      await prepareChapterPlanning(harness)
      const initial = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const firstVersion = initial.appendedDraft!
      expect(writes).toEqual([composeSynopsis, composeOutline, composeDraft])
      calls.length = 0
      const patched = await send(harness, { message: "修改本章草稿", proceedMode: "precise" })
      const versionId = patched.appendedDraft?.draftVersionId
      expect(versionId).toBeDefined()
      expect(calls).toEqual(["Read", "Edit", "Edit", "Write", "Write"])
      const versions = await harness.container.getCurrentRuntime()!.createChapterRevisionService().listDraftVersions(firstVersion.revisionTaskId)
      expect(versions.versions.filter((item) => item.source !== "baseline").map((item) => item.body)).toEqual([composeDraft, proposed, after])
      expect(versions.versions.at(-1)?.versionId).toBe(versionId)
    } finally {
      await closeHarness(harness)
    }
  })

  it("does not create a draft version when delegated Write rejects a direct draft proposal", async () => {
    const model = createPreciseModel({ author: composeSeed({ draftOutcome: "error" }) })
    const harness = await openChapterHarness("Rejected draft proposal", {
      model,
      chapterFileTools: {
        async read(content) { return content },
        async edit() { throw new Error("Unexpected edit") },
        async write(content) {
          if (content === composeDraft) throw new Error("OpenCode Write: unavailable")
          return content
        },
      },
    })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      expect(result.appendedDraft).toBeUndefined()
      expect(result.messages.at(-1)?.content).toContain("OpenCode Write: unavailable")
      expect(await revisions.getDraftWorkspace({ projectId: harness.projectId, chapterSequence: 1 })).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("start_compose bypasses the classifier, carries prior discussion into model history, and writes all three artifacts", async () => {
    // A typed sentence that starts like a button is still the author's brief.
    const requirements = "草稿可以，发布正文这句话是站长的台词；本章要写林烬追查失踪者，结尾停在末班车启动。"
    let authorCalls = 0, composeCalls = 0
    let chapterPath = "", draftReceiptId: string | undefined
    const load = (skillId: string) => piCall("load_skill", { action: "invoke", arguments: JSON.stringify({ skillId }) })
    let reviewedVersionId: string | undefined
    let draftAtReview: RevisionDraftVersion | undefined
    let streamAtReview: ReturnType<typeof synopsisConversationStreamHub.peek> | undefined
    const reviewInputs: Parameters<NonNullable<AIModelPort["reviewDraftStyle"]>>[0][] = []
    const model = createPreciseModel({
      reviewDraftStyle: async (input) => {
        reviewInputs.push(input)
        const listed = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
        reviewedVersionId = listed.session.draftVersionId
        streamAtReview = synopsisConversationStreamHub.peek(harness.projectId, listed.session.sessionId)
        if (reviewedVersionId !== undefined) {
          draftAtReview = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: reviewedVersionId })
        }
        expect(await input.loadEditSkills?.(["outline-to-draft"])).toEqual([
          { skillId: "outline-to-draft", text: expect.stringContaining("# 草稿写作与编辑") },
        ])
        return {
          verdict: "revise", issues: ["补足林烬最后上车的理由。"],
          ops: [{ oldText: "最后上了车。", newText: "车门开始收拢。他用手背挡了一下，跨上去。" }],
          usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 },
        }
      },
      classifier() { throw new Error("Unexpected preclassification") },
      reply() { throw new Error("Unexpected legacy discuss loop") },
      author: context => {
        expect(context.messages.filter(m => m.role === "user" && m.content === requirements)).toHaveLength(1)
        if (!chapterPath) {
          authorCalls++
          return fauxAssistantMessage("本章要写林烬在雨夜站台追查失踪者留下的信。")
        }
        const last = piReceipts(context).at(-1)
        switch (++composeCalls) {
          case 1: {
            const prompt = getCurrentSystemPrompt(context.messages)
            expect(prompt).toMatch(/完整构思|write_synopsis/u)
            expect(prompt).not.toContain("【skill:user-to-synopsis】")
            const names = getCurrentTools(context.messages).map(t => t.name)
            for (const name of ["publish_draft", "chapter_workflow", "rename_chapter", "character_update", "restage_chapter", "bash", "memory_write"]) expect(names).not.toContain(name)
            expect(names).toContain("write_file")
            const snapshot = context.messages.findLast(m => m.role === "user" && typeof m.content === "string" && m.content.includes('"priorAuthorRequirements":'))
            expect(JSON.parse(String(snapshot?.content).split("\n").slice(1).join("\n")).priorAuthorRequirements).toEqual([requirements])
            expect(context.messages.some(m => m.role === "user" && m.content === "开始构思")).toBe(false)
            return piCall("load_skill", { action: "describe" })
          }
          case 2:
            expect(last).toMatchObject({ status: "described", skills: expect.arrayContaining([expect.objectContaining({ id: "user-to-synopsis" })]) })
            return load("user-to-synopsis")
          case 3:
            expect(last).toMatchObject({ status: "skill_loaded", result: { text: expect.stringContaining("【skill:user-to-synopsis】") } })
            expect(JSON.stringify(last)).not.toContain("【skill:synopsis-to-outline】")
            return piCall("write_file", { path: chapterPath, content: composeSynopsis })
          case 4:
            expect(last).toMatchObject({ status: "synopsis_written", result: { persisted: true, baseDigest: digest(composeSynopsis) } })
            return load("synopsis-to-outline")
          case 5:
            expect(last).toMatchObject({ status: "skill_loaded", result: { text: expect.stringContaining("【skill:synopsis-to-outline】") } })
            return piCall("write_file", { path: chapterPath.replace("[剧情梗概].md", "[剧情细纲].md"), content: composeOutline })
          case 6:
            expect(last).toMatchObject({ status: "outline_written", result: { persisted: true, baseDigest: digest(composeOutline) } })
            return load("outline-to-draft")
          case 7:
            expect(last).toMatchObject({ status: "skill_loaded", result: { text: expect.stringContaining("【skill:outline-to-draft】") } })
            expect(JSON.stringify(last)).not.toContain("【skill:draft-style-review】")
            return piCall("write_file", { path: "工作草稿/第1章.md", content: composeDraft })
          case 8:
            expect(last).toMatchObject({ status: "draft_written", result: { draftVersionId: expect.any(String) } })
            draftReceiptId = last.result.draftVersionId
            return fauxAssistantMessage(handoffToStyleReview("已完成构思。"))
          default: throw new Error("Unexpected extra compose turn")
        }
      },
    })
    const harness = await openChapterHarness("Precise start compose", { model })
    try {
      await prepareChapterPlanning(harness)
      const discussion = await send(harness, { message: requirements, proceedMode: "precise" })
      chapterPath = discussion.session.synopsisPath
      const controlLabel = "沿用准备工作的选项"
      // Simulates a row from before v60: the text survives, its author is not attested.
      const legacy = "没有来源标记的旧讨论"
      const db = new Database(harness.container.getCurrentRuntime()!.internalStore.projectDatabaseRef)
      try {
        db.prepare("INSERT INTO synopsis_conversation_messages (id,project_id,session_id,role,content_text,created_at_ms) VALUES (?,?,?,'user',?,?)")
          .run(randomUUID(), harness.projectId, discussion.session.sessionId, legacy, Date.now())
      } finally { db.close() }
      await send(harness, { message: controlLabel, proceedMode: "precise", preciseAction: "discuss_only" })
      await harness.container.openProject(harness.workspaceRootRef)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })

      expect(authorCalls).toBe(1)
      expect(sent.appendedDraft).toBeDefined()
      expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
      expect(sent.proceedProgress).toEqual({ stage: "draft_discuss", status: "waiting" })
      expect(sent.autoContinue).toBeUndefined()
      expect(composeCalls).toBe(8)
      expect(reviewedVersionId).toBe(draftReceiptId)
      const historyDb = new Database(harness.container.getCurrentRuntime()!.internalStore.projectDatabaseRef, { readonly: true })
      let rows: { kind: string; content: string }[]
      try {
        rows = historyDb.prepare(`SELECT kind, content_text AS content FROM synopsis_discuss_context_messages
          WHERE session_id = ? AND hidden_at IS NULL ORDER BY sequence_no`).all(sent.session.sessionId) as typeof rows
      } finally { historyDb.close() }
      expect(rows.filter(r => r.kind === "author_message").map(r => r.content)).toContain(requirements)
      expect(rows.some(r => r.kind === "author_message" && [controlLabel, legacy, "开始构思"].includes(r.content ?? ""))).toBe(false)
      expect(rows.some(r => r.kind === "host_action" && r.content?.includes("按构思阶段说明"))).toBe(true)
      expect(sent.messages.find(m => m.content === legacy)).toMatchObject({ role: "user", content: legacy })
      expect(sent.messages.filter(m => m.role === "user" && [requirements, controlLabel, "开始构思"].includes(m.content))
        .map(m => [m.content, m.inputOrigin])).toEqual([[requirements, "author"], [controlLabel, "host_action"], ["开始构思", "host_action"]])

      const synopsis = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath)
      expect(synopsis).toContain("末班车广播前追上失踪者留下的线索")
      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath))
        .toContain("林烬发现车票背面有字")

      const assistant = sent.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("已完成构思")
      expect(reviewInputs).toHaveLength(1)
      expect(reviewInputs[0]?.voiceReferences).toMatchObject({
        authorMessages: [{ messageId: discussion.messages.find(m => m.role === "user" && m.content === requirements)?.messageId, text: requirements }],
        workStyle: { sourcePath: "表现输出/本作品描写/作品风格.md", selectedProseStylePath: "表现输出/笔风规则/仙侠.md",
          text: expect.stringContaining("先活下来再说") },
      })
      expect(reviewInputs[0]?.voiceReferences?.previousChapter).toBeUndefined()
      expect(JSON.stringify(reviewInputs[0]?.voiceReferences)).not.toContain("开始构思")
      expect(reviewedVersionId).toBeTruthy()
      expect(reviewedVersionId).not.toBe(sent.appendedDraft?.draftVersionId)
      expect(draftAtReview?.body).toBe(composeDraft)
      const updated = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", {
        versionId: sent.appendedDraft?.draftVersionId,
      })
      expect(updated).toMatchObject({
        parentVersionId: reviewedVersionId, source: "agent", isLatest: true,
        body: composeDraft.replace("最后上了车。", "车门开始收拢。他用手背挡了一下，跨上去。"),
      })
      expect(sent.session.draftVersionId).toBe(updated.versionId)
      expect(assistant?.content).toContain("已按审核更新草稿")
      expect(assistant?.content).not.toContain("补足林烬最后上车的理由")
      expect(reviewInputs[0]).toMatchObject({
        draft: composeDraft,
        synopsis: expect.stringContaining("末班车广播前追上失踪者留下的线索"),
        outline: expect.stringContaining("林烬发现车票背面有字"),
        instructions: expect.stringContaining("# 去 AI 味审核"),
      })
      const preview = await invoke<{ content: string }>(harness, "workspace.read", {
        relativePath: "技能/draft-style-review.md",
      })
      expect(preview.content).toBe(reviewInputs[0]?.instructions)
      expect(streamAtReview?.status).toBe("running")
      expect(streamAtReview?.toolRuns.filter((run) => run.action === "invoke").map((run) => run.name)).toEqual([
        "load_skill", "write_file", "load_skill", "write_file", "load_skill", "write_file", "load_skill", "review_draft_style",
      ])
      expect(streamAtReview?.toolRuns.slice(-2)).toMatchObject([
        { name: "load_skill", status: "completed", arguments: JSON.stringify({ skillId: "draft-style-review" }) },
        { name: "review_draft_style", status: "running" },
      ])
      const review = assistant?.toolRuns?.find((run) => run.name === "review_draft_style")
      expect(review).toMatchObject({ status: "completed", resultSummary: expect.stringContaining("补足林烬最后上车的理由。") })
      expect(JSON.parse(review?.arguments ?? "{}")).toEqual({
        skillId: "draft-style-review", draftVersionId: reviewedVersionId,
      })
      const reloaded = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(reloaded.messages.at(-1)?.toolRuns?.slice(-3)).toMatchObject([
        { name: "review_draft_style", status: "completed" },
        { name: "load_skill", status: "completed", arguments: expect.stringContaining('"skillId":"outline-to-draft"') },
        { name: "edit_draft", status: "completed", resultSummary: expect.stringContaining(updated.label) },
      ])
      expect(reloaded.session.draftVersionId).toBe(updated.versionId)
      const working = await harness.container.getCurrentRuntime()!.createChapterRevisionService().getDraftWorkspace({
        projectId: harness.projectId, chapterSequence: 1,
      })
      expect(working?.proposedContent).toContain(updated.body)
      await expectSendRejects(harness, {
        message: "草稿可以，发布正文", proceedMode: "precise", preciseAction: "publish",
        publishDraftVersionId: reviewedVersionId,
      }, /草稿已变更或不可发布/u)
      expect(assistant?.choices?.map((choice) => choice.action)).toEqual([
        "promote_draft_to_body",
        "discuss_only",
      ])
      expect(assistant?.choices).toEqual(expect.arrayContaining([
        expect.objectContaining({
          action: "promote_draft_to_body",
          publishDraftVersionId: sent.appendedDraft?.draftVersionId,
          chapterSequence: 1,
        }),
        expect.objectContaining({ action: "discuss_only", chapterSequence: 1 }),
      ]))
      expect(assistant?.choices?.some((choice) => choice.action === "start_compose")).toBe(false)
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([
    { kind: "provider failure", error: new Error("provider unavailable"), summary: /调用模型失败.*草稿已保存/u },
    { kind: "provider timeout", error: new DOMException("provider timed out", "TimeoutError"), summary: /审核请求超时.*草稿已保存/u },
  ])("keeps the draft saved and records an independent review failure ($kind)", async ({ error, summary }) => {
    const model = createPreciseModel({
      author: composeSeed({ review: true }),
      reviewDraftStyle: async () => { throw error },
    })
    const harness = await openChapterHarness("Precise review failure", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      expect(sent.session.draftVersionId).toBe(sent.appendedDraft?.draftVersionId)
      expect(sent.appendedDraft).toBeDefined()
      expect(sent.autoContinue).toBeUndefined()
      expect(sent.messages.at(-1)?.toolRuns?.at(-1)).toMatchObject({
        name: "review_draft_style", status: "failed", resultSummary: expect.stringMatching(summary),
      })
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([
    { kind: "empty patch", ops: [], lastRun: "review_draft_style", status: "completed", summary: /未生成可应用/u },
    { kind: "missing anchor", ops: [{ oldText: "最后上了车。", newText: "他跨上车。" }, { oldText: "并不存在\n  的原文。", newText: "换掉" }],
      lastRun: "edit_draft", status: "failed", summary: /第 2 条 oldText 未命中.*"并不存在\\n  的原文。"/u },
    { kind: "below word limit", ops: [{ oldText: "，最后上了车。", newText: "。" }],
      lastRun: "edit_draft", status: "failed", summary: /要求 .* 字/u },
  ])("keeps the original draft on an unusable style review ($kind)", async ({ ops, lastRun, status, summary }) => {
    const model = createPreciseModel({
      author: composeSeed({ review: true }),
      reviewDraftStyle: async () => ({
        verdict: "revise", issues: ["收紧句尾。"], ops,
        usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 },
      }),
    })
    const harness = await openChapterHarness("Precise unusable style review", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose",
        presentation: { minimumWordCount: composeDraft.length, maximumWordCount: 100 } })
      const saved = sent.appendedDraft!
      expect(saved).toBeDefined()
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const versions = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(versions.versions.filter((version) => version.source !== "baseline")).toMatchObject([
        { versionId: saved.draftVersionId, body: composeDraft },
      ])
      const assistant = sent.messages.at(-1)
      expect(assistant?.content).toMatch(summary)
      expect(assistant?.toolRuns?.at(-1)).toMatchObject({ name: lastRun, status })
      if (lastRun === "edit_draft") {
        const reloaded = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
        expect(reloaded.messages.at(-1)?.toolRuns?.at(-1)).toMatchObject({
          name: lastRun, status, resultSummary: expect.stringMatching(summary),
        })
      }
      expect(assistant?.choices).toContainEqual(expect.objectContaining({
        action: "promote_draft_to_body", publishDraftVersionId: saved.draftVersionId,
      }))
      expect(sent.session.draftVersionId).toBe(saved.draftVersionId)
    } finally {
      await closeHarness(harness)
    }
  })

  it.each(["in-place", "new-version"] as const)("preserves manual edits during style review (%s)", async (mode) => {
    const model = createPreciseModel({
      author: composeSeed({ review: true }),
      reviewDraftStyle: async () => {
        const listed = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
        const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
        const base = await revisions.readDraftVersion(listed.session.draftVersionId!)
        if (mode === "in-place") {
          await revisions.updateDraftVersion(base.revisionTaskId, base.versionId, base.heading, revisedDraft)
          expectedVersionId = base.versionId
        } else {
          expectedVersionId = (await revisions.appendDraftVersion({
            revisionTaskId: base.revisionTaskId, source: "manual", heading: base.heading, body: revisedDraft,
          })).versionId
        }
        return {
          verdict: "revise", issues: ["收紧句尾。"], ops: [{ oldText: "最后上了车。", newText: "他跨上车。" }],
          usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 },
        }
      },
    })
    let expectedVersionId: string | undefined
    const harness = await openChapterHarness("Precise concurrent manual draft", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const listed = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(expectedVersionId).toBeDefined()
      expect(listed.session.draftVersionId).toBe(expectedVersionId)
      expect(listed.session.draftContentState).toBe("manual_modified")
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const draft = await revisions.readDraftVersion(expectedVersionId!)
      expect(draft).toMatchObject({ isLatest: true, source: "manual", body: revisedDraft })
      expect((await revisions.readRevision(draft.revisionTaskId)).proposedBody).toBe(revisedDraft)
      expect(sent.messages.at(-1)?.toolRuns?.at(-1)).toMatchObject({
        name: "edit_draft", status: "failed", resultSummary: expect.stringMatching(/审核期间草稿已变更/u),
      })
      if (mode === "new-version") expect(sent.appendedDraft).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("cancels the live review without losing the saved draft or leaving a running tool in history", async () => {
    const reviewStarted = Promise.withResolvers<AbortSignal>()
    const model = createPreciseModel({
      author: composeSeed({ review: true }),
      reviewDraftStyle: ({ signal }) => new Promise((_, reject) => {
        if (signal === undefined) return reject(new Error("review signal missing"))
        reviewStarted.resolve(signal)
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
    })
    const harness = await openChapterHarness("Precise review cancellation", { model })
    try {
      await prepareChapterPlanning(harness)
      const sending = expectSendRejects(harness,
        { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" }, /cancel|停止/iu)
      const reviewSignal = await Promise.race([
        reviewStarted.promise,
        sending.then(() => { throw new Error("send ended before the review started") }),
      ])
      await invoke(harness, "synopsis.conversation.discardLastUserTurn", {})
      await sending
      expect(reviewSignal.aborted).toBe(true)
      const listed = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(listed.session.draftVersionId).toBeDefined()
      expect(listed.messages.at(-1)?.toolRuns?.at(-1)).toMatchObject({
        name: "review_draft_style", status: "failed", resultSummary: expect.stringMatching(/停止.*草稿已保存/u),
      })
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("writes materials out of order and reviews only on handoff (explicit=%s)", async (explicitHandoff) => {
    let composeReplies = 0
    const revisedOutline = composeOutline.replace("车票背面有字", "车票内夹着纸条")
    const reviewedDrafts: string[] = []
    const model = createPreciseModel({
      author: context => {
        const last = piReceipts(context).at(-1), summary = "三份材料已核对，更新了细纲上的线索。"
        switch (++composeReplies) {
          case 1: return piCall("write_outline", { action: "describe" })
          case 2: expect(last.status).toBe("described"); return piCall("write_outline", { action: "invoke", markdown: composeOutline })
          case 3: expect(last.result.markdown).toBe(composeOutline); return piCall("write_synopsis", { action: "describe" })
          case 4: expect(last.status).toBe("described"); return piCall("write_synopsis", { action: "invoke", markdown: composeSynopsis })
          case 5: expect(last.result.markdown).toBe(composeSynopsis); return piCall("write_draft", { action: "describe" })
          case 6: expect(last.status).toBe("described"); return piCall("write_draft", { action: "invoke", body: composeDraft })
          case 7: expect(last.result.body).toBe(composeDraft); return piCall("write_outline", { action: "invoke", mode: "patch", ops: [{ oldText: "车票背面有字", newText: "车票内夹着纸条" }] })
          case 8: expect(last.result.markdown).toBe(revisedOutline); return fauxAssistantMessage(explicitHandoff ? handoffToStyleReview(summary) : summary)
          default: throw new Error("Unexpected request after the final reply")
        }
      },
      reviewDraftStyle: async ({ draft }) => {
        reviewedDrafts.push(draft)
        return { verdict: "pass", issues: [], usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 } }
      },
    })
    const harness = await openChapterHarness("Close compose after write", { model })
    try {
      await prepareChapterPlanning(harness)
      await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose",
      })
      const saved = sent.appendedDraft!
      expect(saved).toBeDefined()
      expect(composeReplies).toBe(8)
      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(revisedOutline)
      const versions = await harness.container.getCurrentRuntime()!.createChapterRevisionService().listDraftVersions(saved.revisionTaskId)
      expect(versions.versions.filter((version) => version.source !== "baseline")).toMatchObject([
        { versionId: saved.draftVersionId, body: composeDraft },
      ])
      expect(reviewedDrafts).toEqual(explicitHandoff ? [expect.stringContaining(composeDraft)] : [])
      const assistant = sent.messages.at(-1)
      expect(assistant?.error).toBeUndefined()
      expect(assistant?.toolRuns?.filter((run) => run.action === "invoke").map((run) => run.name)).toEqual([
        "write_outline", "write_synopsis", "write_draft", "write_outline",
        ...(explicitHandoff ? ["load_skill", "review_draft_style"] : []),
      ])
      if (explicitHandoff) {
        expect(assistant?.toolRuns?.at(-1)).toMatchObject({
          status: "completed", arguments: expect.stringContaining(saved.draftVersionId),
        })
      }
      expect(sent.session.draftVersionId).toBe(saved.draftVersionId)
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
    } finally {
      await closeHarness(harness)
    }
  })

  it("reviews chapter two against the published ending, never the pending rewrite of chapter one", async () => {
    const inputs: Parameters<NonNullable<AIModelPort["reviewDraftStyle"]>>[0][] = []
    const brief = "这是妹妹在读信，不要照搬哥哥的声口。只做审核。"
    let calls = 0
    const model = createPreciseModel({
      reply: () => "第二章，请先确认你的想法。",
      author: composeSeed({ next: context => {
        expect(context.messages.filter(m => m.role === "user" && m.content === brief)).toHaveLength(1)
        if (++calls === 1) return fauxAssistantMessage("记下了，本轮不动草稿。")
        expect(calls).toBe(2)
        return fauxAssistantMessage(handoffToStyleReview("材料齐备，交审已有版本。"))
      } }),
      reviewDraftStyle: async (input) => { inputs.push(input); return { verdict: "pass", issues: [], usage: { inputTokens: 1, outputTokens: 1, latencyMs: 0 } } },
    })
    const h = await openChapterHarness("Review with published previous chapter", { model })
    try {
      await prepareChapterPlanning(h)
      const made = await send(h, { message: "开始构思", preciseAction: "start_compose", proceedMode: "precise" })
      const published = await send(h, { message: "发布正文", preciseAction: "publish", proceedMode: "precise", chapterSequence: 1,
        publishDraftVersionId: made.appendedDraft!.draftVersionId })
      expect(published.session.chapterSequence).toBe(2)
      const [official] = await invoke<{ chapterId: string }[]>(h, "chapter.list", {})
      const source = await invoke<{ body: string }>(h, "chapter.read", { chapterId: official!.chapterId })
      expect(source.body).toBe(composeDraft)
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      await revisions.startForChapterSequence({ projectId: h.projectId, workspaceRootRef: h.workspaceRootRef,
        chapterSequence: 1, heading: "第一章 雨夜旧站台", body: "这份未发布的改稿绝不能成为上章样本。", source: "manual", workingDraftOnly: true })
      const path = published.session.synopsisPath
      for (const [target, text] of [[path, "# 第二章 梗概\n\n妹妹认出信中的停顿。"],
        [path.replace("[剧情梗概].md", "[剧情细纲].md"), "# 第二章 细纲\n\n- 场一：妹妹读信，不急着答复。"]] as const) {
        await h.workspace.saveSynopsisMarkdown(h.workspaceRootRef, target, text)
      }
      const next = await revisions.startForChapterSequence({ projectId: h.projectId, workspaceRootRef: h.workspaceRootRef,
        chapterSequence: 2, heading: "第二章", body: "我没事。我没事。我没事。", source: "manual", workingDraftOnly: true })
      const discussed = await send(h, { message: brief, proceedMode: "precise" })
      expect(inputs).toEqual([])
      const result = await send(h, { message: "核对已有第二章", preciseAction: "start_compose", chapterSequence: 2, proceedMode: "precise", agentMode: "plan" })
      expect(calls).toBe(2)
      expect(inputs).toHaveLength(1)
      expect(inputs[0]?.draft).toBe(next.body)
      const last = inputs.at(-1)
      expect(last?.readOnly).toBe(true)
      expect(last?.voiceReferences?.previousChapter).toEqual({ chapterSequence: 1, text: source.body })
      expect(last?.voiceReferences?.authorMessages.at(-1)).toEqual({ text: brief, messageId: discussed.messages.find(m => m.content === brief)?.messageId })
      expect(result.session.draftVersionId).toBe(next.versionId)
    } finally { await closeHarness(h) }
  })

  it.each([false, true])("reviews the same saved draft without rewriting any materials (read only=%s)", async (readOnly) => {
    let reviewed = 0, calls = 0
    const model = createPreciseModel({
      author: composeSeed({ review: true, next: context => {
        const prompt = getCurrentSystemPrompt(context.messages)
        if (++calls <= 8) {
          expect(prompt).not.toContain("已达到 8 次提醒阈值")
          if (calls > 1) expect(piReceipts(context).at(-1)).toMatchObject({ status: "file_read", result: { content: composeDraft } })
          return piCall("read_file", { path: "工作草稿/第1章.md" })
        }
        expect(calls).toBe(9)
        expect(prompt).toContain("已达到 8 次提醒阈值")
        expect(piReceipts(context).at(-1)).toMatchObject({ status: "file_read", result: { content: composeDraft } })
        return fauxAssistantMessage(handoffToStyleReview("本章梗概、细纲和草稿已对照。"))
      } }),
      reviewDraftStyle: async ({ draft, readOnly: reviewOnly, loadEditSkills }) => {
        reviewed += 1
        expect(draft).toBe(composeDraft)
        expect(reviewOnly).toBe(reviewed === 2 && readOnly)
        if (reviewOnly) expect(loadEditSkills).toBeUndefined()
        return reviewed === 2 && readOnly
          ? { verdict: "revise", issues: ["最后上车的动作可以更具体。"],
            ops: [{ oldText: "最后上了车。", newText: "他侧身挤进车厢。" }],
            usage: { inputTokens: 3, outputTokens: 2, latencyMs: 0 } }
          : { verdict: "pass", issues: [], usage: { inputTokens: 3, outputTokens: 2, latencyMs: 0 } }
      },
    })
    const harness = await openChapterHarness("Reuse saved chapter materials", { model })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const saved = first.appendedDraft!
      expect(saved).toBeDefined()
      const sent = await send(harness, { message: "核对已有材料", proceedMode: "precise", preciseAction: "start_compose",
        chapterSequence: 1, agentMode: readOnly ? "plan" : "auto", maxModelCalls: 8 })
      expect(calls).toBe(9)
      expect(reviewed).toBe(2)
      expect(sent.session.draftVersionId).toBe(saved.draftVersionId)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath)).toBe(composeSynopsis)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md"))).toBe(composeOutline)
      const draft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: saved.draftVersionId })
      expect(draft.body).toBe(composeDraft)
      const runs = sent.messages.at(-1)?.toolRuns?.map((run) => run.name)
      expect(runs).toContain("review_draft_style")
      expect(runs?.filter((name) => ["write_file", "edit_file", "write_synopsis", "write_outline", "write_draft", "edit_draft", "publish_draft"].includes(name))).toEqual([])
      expect((await harness.container.getCurrentRuntime()!.createChapterRevisionService().listDraftVersions(saved.revisionTaskId)).versions.map(v => v.versionId)).toEqual([saved.draftVersionId])
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
      if (readOnly) {
        expect(sent.appendedDraft).toBeUndefined()
        expect(sent.autoContinue).toBeUndefined()
        const assistant = sent.messages.at(-1)
        expect(assistant?.content).toContain("最后上车的动作可以更具体")
        expect(assistant?.toolRuns?.slice(-2)).toMatchObject([
          { name: "load_skill", status: "completed", arguments: JSON.stringify({ skillId: "draft-style-review" }) },
          { name: "review_draft_style", status: "completed", arguments: expect.stringContaining(saved.draftVersionId) },
        ])
        expect(assistant?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
      }
    } finally {
      await closeHarness(harness)
    }
  })

  it("restores read-only thinking and replays the file receipt on the next turn after reopening", async () => {
    const audit = "请对照已有草稿做最终检查，不改正文。"
    const followUp = "刚才读到的草稿末句是什么？只引用，不修改。"
    const firstThinking = "审核记录甲：准备读取工作稿。"
    const lastThinking = "审核记录乙：已核对末句。"
    const signed = { ...fauxThinking(firstThinking), thinkingSignature: "signed-read-only" }
    let calls = 0
    const model = piAuthorFixture(composeSeed({ next: context => {
      const prompt = getCurrentSystemPrompt(context.messages)
      expect(context.messages.filter(m => m.role === "user" && m.content === audit)).toHaveLength(1)
      if (++calls === 1) {
        expect(prompt).not.toContain("已达到 1 次提醒阈值")
        return fauxAssistantMessage([signed, fauxToolCall("read_file", { path: "工作草稿/第1章.md" }, { id: "audit-read" })], { stopReason: "toolUse" })
      }
      const receipts = context.messages.filter(m => m.role === "toolResult" && m.toolCallId === "audit-read")
      expect(receipts).toHaveLength(1)
      expect(piReceipts(context).at(-1)).toMatchObject({ status: "file_read", result: { content: composeDraft } })
      if (calls === 2) {
        expect(prompt).toContain("已达到 1 次提醒阈值")
        return fauxAssistantMessage([fauxThinking(lastThinking), fauxText("已核对草稿，正文未修改。")])
      }
      expect(calls).toBe(3)
      expect(context.messages.filter(m => m.role === "user" && m.content === followUp)).toHaveLength(1)
      expect(context.messages.some(m => m.role === "assistant" && m.content.some(b => b.type === "thinking" && b.thinkingSignature === signed.thinkingSignature))).toBe(true)
      expect(prompt).not.toContain(firstThinking)
      return fauxAssistantMessage(composeDraft)
    } }))
    const harness = await openChapterHarness("Reload read-only review history", { model })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const versionId = first.appendedDraft?.draftVersionId
      expect(versionId).toBeTruthy()
      const reviewed = await send(harness, { message: audit, proceedMode: "precise", agentMode: "plan", maxModelCalls: 1 })
      expect(calls).toBe(2)
      const sessionId = reviewed.session.sessionId
      const assistantId = reviewed.messages.at(-1)?.messageId
      expect(synopsisConversationStreamHub.peek(harness.projectId, sessionId).thinkingRounds).toEqual([])
      await harness.container.openProject(harness.workspaceRootRef)
      const reloaded = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(reloaded.session.sessionId).toBe(sessionId)
      const assistant = reloaded.messages.find((message) => message.messageId === assistantId)
      expect(assistant?.reasoningContent).toBe(lastThinking)
      expect(assistant?.thinkingRounds).toEqual([{ round: 1, text: firstThinking }, { round: 2, text: lastThinking }])
      expect(assistant?.toolRuns?.map(({ runId, name, status }) => [runId, name, status])).toEqual([["audit-read", "read_file", "completed"]])
      const next = await send(harness, { message: followUp, proceedMode: "precise", agentMode: "plan" })
      expect(calls).toBe(3)
      expect(next.session.sessionId).toBe(sessionId)
      expect(next.session.draftVersionId).toBe(versionId)
      expect(next.messages.at(-1)?.content).toContain(composeDraft)
      expect(next.messages.at(-1)?.reasoningContent).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each(["model finishes without handoff", "the call threshold is crossed after saving draft"] as const)(
    "preserves the saved draft without starting independent review when %s", async (ending) => {
      const draftPath = "工作草稿/第1章.md"
      let round = 0
      let reviews = 0
      let synopsisPath = ""
      const crossesThreshold = ending === "the call threshold is crossed after saving draft"
      const model = createPreciseModel({
        author: context => {
          const prompt = getCurrentSystemPrompt(context.messages), last = piReceipts(context).at(-1)
          switch (round++) {
            case 0:
              expect(prompt).not.toContain("已达到 1 次提醒阈值")
              return piCall("write_file", { path: draftPath, content: composeDraft })
            case 1:
              expect(last.status).toBe("draft_written")
              if (crossesThreshold) expect(prompt).toContain("已达到 1 次提醒阈值")
              return piCall("write_file", { path: synopsisPath, content: composeSynopsis })
            case 2:
              expect(last.status).toBe("synopsis_written")
              return fauxAssistantMessage("工作稿已保存，细纲还需要核对。")
            default: throw new Error("Unexpected request without a tool call")
          }
        },
        reviewDraftStyle: async () => {
          reviews += 1
          return { verdict: "pass", issues: [], usage: { inputTokens: 1, outputTokens: 1, latencyMs: 0 } }
        },
      })
      const harness = await openChapterHarness("Compose without review handoff", { model })
      try {
        await prepareChapterPlanning(harness)
        synopsisPath = await clearChapterPlanningMaterials(harness)
        const sent = await send(harness, {
          message: "开始构思", proceedMode: "precise", preciseAction: "start_compose",
          ...(crossesThreshold ? { maxModelCalls: 1 } : {}),
        })
        expect(round).toBe(3)
        expect(reviews).toBe(0)
        expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
        expect(sent.session.draftVersionId).toBe(sent.appendedDraft?.draftVersionId)
        expect(sent.messages.at(-1)?.content).toContain("细纲还需要核对")
        expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
        expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      } finally {
        await closeHarness(harness)
      }
    },
  )

  it("reports saved planning when the draft fails validation before the turn stops", async () => {
    const model = createPreciseModel({ author: composeSeed({ draftOutcome: "draft_chunk_accepted" }) })
    const harness = await openChapterHarness("Partial compose receipts", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: 7,
        presentation: { minimumWordCount: 2_000, maximumWordCount: 3_000 },
      })
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")))
        .toBe(composeOutline)
      const listed = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(listed.session.draftVersionId).toBeUndefined()
      expect(listed.messages.at(-1)?.toolRuns?.some((run) => run.name === "review_draft_style")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it("exposes the real focus chapter files in a plain read-only discussion without granting chapter writes", async () => {
    const path = "工作草稿/第1章.md"
    let round = 0
    const model = piAuthorFixture(context => {
      expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(expect.arrayContaining([
        "read_file", "write_file", "edit_file", "write_draft", "edit_draft", "write_outline", "write_synopsis", "rename_chapter", "load_skill", "bash",
      ]))
      expect(getCurrentSystemPrompt(context.messages)).toContain(JSON.stringify({ kind: "draft", path, access: "write" }))
      const last = piReceipts(context).at(-1)
      if (round++ === 0) return piCall("read_file", { path: "工作草稿/第2章.md" })
      if (round === 2) {
        expect(last.code).toBe("file_not_allowed")
        return piCall("read_file", { path })
      }
      expect(last).toMatchObject({ status: "file_read", result: { content: composeDraft, baseDigest: digest(composeDraft) } })
      return fauxAssistantMessage(last.result.content)
    })
    const h = await openChapterHarness("Read only chapter paths", { model })
    try {
      await prepareChapterPlanning(h)
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const original = await revisions.startForChapterSequence({ projectId: h.projectId, workspaceRootRef: h.workspaceRootRef,
        chapterSequence: 1, heading: "第一章 雨夜旧站台", body: composeDraft, source: "manual", workingDraftOnly: true })
      const sent = await send(h, { message: "只读当前章草稿，不要写入。", proceedMode: "precise" })
      expect(sent.messages.at(-1)?.toolRuns?.map(({ name, status }) => [name, status])).toEqual([["read_file", "failed"], ["read_file", "completed"]])
      expect(sent.messages.at(-1)?.content).toContain(composeDraft)
      expect((await revisions.listDraftVersions(original.revisionTaskId)).versions.map(v => v.versionId)).toEqual([original.versionId])
    } finally { await closeHarness(h) }
  })

  it.each([false, true])("reads the saved draft even if an earlier message mentioned composing (stale quote=%s)", async (staleQuote) => {
    const path = "工作草稿/第1章.md"
    const draft = "雨停了。\n\n站牌下面有一颗蓝色玻璃珠。\n\n汽笛响了一声。"
    const write = `${staleQuote ? "之前说过『开始构思』，但现在" : ""}请用 write_file 写入本章草稿，不发布。`
    const read = `请调用 read_file 读取本章真实工作草稿「${path}」，只回报完整第二段。不要写入。`
    let calls = 0
    const model = piAuthorFixture(context => {
      expect(context.messages.some(m => m.role === "user" && m.content === write)).toBe(true)
      const last = piReceipts(context).at(-1)
      switch (++calls) {
        case 1: return piCall("write_file", { path, content: draft })
        case 2: expect(last.status).toBe("draft_written"); return fauxAssistantMessage("已写入 v1。")
        case 3:
          expect(context.messages.some(m => m.role === "user" && m.content === read)).toBe(true)
          expect(getCurrentTools(context.messages).map(t => t.name)).toContain("read_file")
          return piCall("read_file", { path })
        case 4:
          expect(last).toMatchObject({ status: "file_read", result: { baseDigest: digest(draft) } })
          return fauxAssistantMessage(last.result.content.split("\n\n")[1])
        default: throw new Error("Unexpected request after readback")
      }
    })
    const h = await openChapterHarness("Read draft after misleading compose classification", { model })
    try {
      await prepareChapterPlanning(h)
      const written = await send(h, { message: write, proceedMode: "precise" })
      expect(written.appendedDraft).toBeDefined()
      const sent = await send(h, { message: read, proceedMode: "precise" })
      const reply = sent.messages.at(-1)
      expect(calls).toBe(4)
      expect(reply?.content).toBe(draft.split("\n\n")[1])
      expect(reply?.choices?.some(choice => choice.action === "start_compose")).toBeFalsy()
      expect(reply?.toolRuns?.map(({ name, status }) => [name, status])).toEqual([["read_file", "completed"]])
      const saved = written.appendedDraft!
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const result = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(result.versions.map(v => [v.versionId, v.body])).toEqual([[saved.draftVersionId, draft]])
      expect(await invoke<unknown[]>(h, "chapter.list", {})).toEqual([])
    } finally { await closeHarness(h) }
  })

  it("preserves the 0→1→1→2→2 draft chain across four separate key-confirmation turns", async () => {
    const path = "工作草稿/第1章.md"
    const oldText = "站牌下面有一颗蓝色玻璃珠。"
    const newText = "站牌下面有一颗绿色玻璃珠。"
    const original = `雨停了。\n\n${oldText}\n\n汽笛响了一声。`
    const revised = original.replace(oldText, newText)
    const messages = ["整写当前章工作草稿", "读取当前章工作草稿", "只局部修改当前章工作草稿", "再读当前章工作草稿"]
    let round = 0
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++round) {
        case 1: return piCall("write_file", { path, content: original })
        case 2: expect(last.status).toBe("draft_written"); return fauxAssistantMessage("已整写。")
        case 3: case 5: case 8: return piCall("read_file", { path })
        case 4: expect(last.result.baseDigest).toBe(digest(original)); return fauxAssistantMessage(oldText)
        case 6:
          expect(last.result.baseDigest).toBe(digest(original))
          return piCall("edit_file", { path, baseDigest: last.result.baseDigest, ops: [{ oldText, newText }] })
        case 7: expect(last.status).toBe("draft_edited"); return fauxAssistantMessage("已局改。")
        case 9: expect(last.result.baseDigest).toBe(digest(revised)); return fauxAssistantMessage(newText)
        default: throw new Error("Unexpected draft chain request")
      }
    })
    const h = await openChapterHarness("Four separate draft file turns", { model })
    try {
      await prepareChapterPlanning(h)
      const before = await invoke<SynopsisConversationSendResult>(h, "synopsis.conversation.list", {})
      expect(before.session.draftVersionId).toBeUndefined()
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const expected = [
        { tools: ["write_file"], bodies: [original] }, { tools: ["read_file"], bodies: [original] },
        { tools: ["read_file", "edit_file"], bodies: [original, revised] }, { tools: ["read_file"], bodies: [original, revised] },
      ]
      let taskId: string | undefined
      let previousVersionId: string | undefined
      for (const [index, step] of expected.entries()) {
        const result = await send(h, { message: messages[index], confirmationMode: "user_key" })
        taskId ??= result.appendedDraft?.revisionTaskId
        expect(taskId).toBeDefined()
        expect(result.messages.at(-1)?.toolRuns?.map(({ name, status }) => [name, status]))
          .toEqual(step.tools.map((name) => [name, "completed"]))
        const { versions } = await revisions.listDraftVersions(taskId!)
        expect(versions.map(({ body }) => body)).toEqual(step.bodies)
        const latest = versions.at(-1)
        expect(result.session.draftVersionId).toBe(latest?.versionId)
        if (index === 1 || index === 3) expect(latest?.versionId).toBe(previousVersionId)
        if (index === 2) expect(latest?.parentVersionId).toBe(previousVersionId)
        previousVersionId = latest?.versionId
      }
      expect(await invoke<unknown[]>(h, "chapter.list", {})).toEqual([])
    } finally { await closeHarness(h) }
  })

  it("reuses the same unpublished working version on identical full writes but preserves real revisions", async () => {
    const path = "工作草稿/第1章.md"
    let round = 0
    let firstId: string
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++round) {
        case 1: return piCall("write_file", { path, content: composeDraft })
        case 2:
          expect(last.status).toBe("draft_written"); firstId = last.result.draftVersionId
          return piCall("write_file", { path, content: composeDraft })
        case 3:
          expect(last).toMatchObject({ status: "draft_written", result: { draftVersionId: firstId, unchanged: true, draftLabel: "v1" } })
          return piCall("write_file", { path, content: revisedDraft })
        case 4: expect(last.result.draftLabel).toBe("v2"); return fauxAssistantMessage("已按要求修订。")
        default: throw new Error("Unexpected request after revision")
      }
    })
    const h = await openChapterHarness("Repeated full write before publication", { model })
    try {
      await prepareChapterPlanning(h)
      const sent = await send(h, { message: "写入本章工作草稿再修订最后一句，不发布。", proceedMode: "precise" })
      expect(round).toBe(4)
      expect(sent.messages.at(-1)?.toolRuns?.filter(r => r.name === "write_file").map(r => r.status)).toEqual(["completed", "completed", "completed"])
      const saved = sent.appendedDraft!
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const { versions } = await revisions.listDraftVersions(saved.revisionTaskId)
      expect(versions.map(v => [v.label, v.body])).toEqual([["v1", composeDraft], ["v2", revisedDraft]])
      expect(versions[1]?.parentVersionId).toBe(versions[0]?.versionId)
      expect(await invoke<unknown[]>(h, "chapter.list", {})).toEqual([])
    } finally { await closeHarness(h) }
  })

  it("stores a full Markdown file's chapter heading once and preserves unrelated text on a local edit", async () => {
    const path = "工作草稿/第1章.md", heading = "第一章 雨夜旧站台"
    const body = "雨停了。\r\n\r\n站牌下面有一颗蓝色玻璃珠。\n\n# 站台日记\r\n远处响了一声汽笛。"
    const edited = body.replace("蓝色", "绿色")
    let round = 0
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++round) {
        case 1: return piCall("write_file", { path, content: `# ${heading}\r\n\r\n${body}\n` })
        case 2: expect(last.result.body).toBe(body); return piCall("read_file", { path })
        case 3:
          expect(last.result).toMatchObject({ baseDigest: digest(body), content: body })
          return piCall("edit_file", { path, baseDigest: last.result.baseDigest, ops: [{ oldText: "蓝色", newText: "绿色" }] })
        case 4: expect(last.result.body).toBe(edited); return fauxAssistantMessage("已核对并修改。")
        default: throw new Error("Unexpected request after patch")
      }
    })
    const h = await openChapterHarness("Markdown chapter title and byte-preserving patch", { model })
    try {
      await prepareChapterPlanning(h)
      const sent = await send(h, { message: "先写工作草稿，读后只改颜色。", proceedMode: "precise" })
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const { versions } = await revisions.listDraftVersions(sent.appendedDraft!.revisionTaskId)
      const runs = sent.messages.at(-1)?.toolRuns ?? []
      expect(runs.map(r => [r.name, r.status]), JSON.stringify(runs.map(r => [r.name, r.resultSummary]))).toEqual([
        ["write_file", "completed"], ["read_file", "completed"], ["edit_file", "completed"],
      ])
      expect(versions.map(v => [v.heading, v.body])).toEqual([[heading, body], [heading, edited]])
      expect(versions.map(v => v.bodyDigest)).toEqual([digest(body), digest(edited)])
      const revision = await revisions.readRevision(sent.appendedDraft!.revisionTaskId)
      expect(revision.proposedBody).toBe(edited)
      expect(revision.contentDigest).toBe(digest(`# ${heading}\n\n${edited}`))
      expect(versions[1]?.parentVersionId).toBe(versions[0]?.versionId)
    } finally { await closeHarness(h) }
  })

  it("treats only the current chapter's first-line title as a document wrapper", async () => {
    const heading = "第一章 雨夜旧站台", path = "工作草稿/第1章.md"
    const body = "  雨停了。\r\n\n# 第一章 雨夜旧站台\n站牌下面有一颗蓝色玻璃珠。  \r\n"
    const different = "# 第二章 雨夜旧站台\r\n\r\n" + body
    const repeated = `# ${heading}\r\n\r\n${body}`
    const ops = [{ oldText: "蓝色", newText: "绿色" }]
    const requests = [
      piCall("write_file", { path, content: `# 雨夜旧站台\n\n${body}\n` }),
      piCall("write_file", { path, content: `# 第1章 雨夜旧站台\r\n\r\n${body}\r\n` }),
      piCall("write_file", { path, content: different }),
      piCall("write_file", { path, content: `# ${heading}\n\n${repeated}\n` }),
      piCall("edit_file", { path, baseDigest: digest(repeated), ops }),
    ]
    let index = 0
    const model = piAuthorFixture(context => {
      if (index > 0) expect(piReceipts(context).at(-1)?.status).toBe(index === 5 ? "draft_edited" : "draft_written")
      return requests[index++] ?? fauxAssistantMessage("已核对工作稿。")
    })
    const h = await openChapterHarness("Only peel the chapter document wrapper at ingress", { model })
    try {
      await prepareChapterPlanning(h)
      const sent = await send(h, { message: "按要求核对整写，再局部修改。", proceedMode: "precise" })
      const revisions = h.container.getCurrentRuntime()!.createChapterRevisionService()
      const { versions } = await revisions.listDraftVersions(sent.appendedDraft!.revisionTaskId)
      expect(versions.map(v => [v.heading, v.body])).toEqual([body, different, repeated, repeated.replace("蓝色", "绿色")].map(b => [heading, b]))
      expect(sent.messages.at(-1)?.toolRuns?.map(r => r.status)).toEqual(Array(5).fill("completed"))
    } finally { await closeHarness(h) }
  })

  it.each(["user_key", "user_all"] as const)("runs Skills and handles shell calls during ordinary discussion (%s)", async (confirmationMode) => {
    let rounds = 0
    const command = "echo WorldseedShellCheck"
    const model = piAuthorFixture(context => {
      expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(expect.arrayContaining(["bash", "load_skill", "read_file", "write_file", "edit_file"]))
      const last = piReceipts(context).at(-1)
      switch (++rounds) {
        case 1: return piCall("load_skill", { action: "describe" })
        case 2: expect(last.status).toBe("described"); return piCall("load_skill", { action: "invoke", arguments: JSON.stringify({ skillId: "synopsis-to-outline" }) })
        case 3: expect(last.status).toBe("skill_loaded"); return piCall("bash", { action: "describe" })
        case 4: expect(last.status).toBe("described"); return piCall("bash", { action: "invoke", arguments: JSON.stringify({ command }) })
        case 5:
          expect(last).toMatchObject({ status: "bash_completed", result: { stdout: expect.stringMatching(/^WorldseedShellCheck\r?\n$/u) } })
          return fauxAssistantMessage("已核对工具回执。")
        default: throw new Error("Unexpected request after the shell receipt")
      }
    })
    const harness = await openChapterHarness("Discussion tools independent of write classification", { model })
    try {
      await prepareChapterPlanning(harness)
      let result = await send(harness, { confirmationMode, message: "请加载细纲技能，然后在终端输出 WorldseedShellCheck。" })
      if (confirmationMode === "user_all") {
        const choice = result.messages.at(-1)?.choices?.find(({ action }) => action === "confirm_discuss_write")
        expect(choice?.confirmationId).toBeDefined()
        expect(rounds).toBe(4)
        result = await send(harness, {
          message: "确认执行",
          discussWriteDecision: { confirmationId: choice?.confirmationId, decision: "approve" },
        })
      }
      expect(result.messages.at(-1)?.content).toBe("已核对工具回执。")
      expect(result.messages.at(-1)?.toolRuns?.map(({ name, action, status }) => [name, action, status])).toEqual([
        ["load_skill", "describe", "completed"], ["load_skill", "invoke", "completed"],
        ["bash", "describe", "completed"], ["bash", "invoke", "completed"],
      ])
      expect(result.appendedDraft).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("can describe a write in Plan but cannot execute it even after a successful description", async () => {
    let rounds = 0
    const model = piAuthorFixture(context => {
      expect(getCurrentTools(context.messages).map(t => t.name)).toContain("write_draft")
      const last = piReceipts(context).at(-1)
      if (++rounds === 1) return piCall("write_draft", { action: "describe" })
      if (rounds === 2) { expect(last.status).toBe("described"); return piCall("write_file", { path: "工作草稿/第1章.md", content: composeDraft }) }
      expect(last.code).toBe("operation_not_authorized")
      return fauxAssistantMessage("这一段可以先讨论人物为什么改变决定。")
    })
    const harness = await openChapterHarness("Discuss with explicit read-only permission", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "聊聊这一段的方向", agentMode: "plan", confirmationMode: "user_key" })
      expect(rounds).toBe(3)
      expect(await harness.container.getCurrentRuntime()!.createChapterRevisionService().getDraftWorkspace({ projectId: harness.projectId, chapterSequence: 1 })).toBeUndefined()
      const assistant = sent.messages.at(-1)
      expect(assistant?.content).toContain("可以先讨论人物")
      expect(assistant?.toolRuns?.map((run) => [run.name, run.status])).toEqual([
        ["write_draft", "completed"], ["write_file", "failed"],
      ])
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.autoContinue).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("keeps useful planning when composition ends without a draft", async () => {
    const model = createPreciseModel({
      author: composeSeed({ draft: false }),
    })
    const harness = await openChapterHarness("Precise incomplete compose", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
      const reloaded = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.list", {})
      expect(reloaded.session.draftVersionId).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("sends typed compose and publish requests to the agent without starting either fixed action", async () => {
    const composeRequest = "请为这一章做完整构思，写出梗概、细纲和草稿。"
    let calls = 0
    const answer = "我们先讨论这一章想写什么，暂不落盘。"
    const model = piAuthorFixture(context => {
      const original = ++calls === 1 ? composeRequest : "发布正文"
      expect(context.messages.filter(m => m.role === "user" && m.content === original)).toHaveLength(1)
      expect(getCurrentTools(context.messages).map(t => t.name)).toContain("write_file")
      expect(getCurrentTools(context.messages).map(t => t.name)).not.toContain("publish_draft")
      return fauxAssistantMessage(answer)
    })
    const harness = await openChapterHarness("Precise ordinary text guard", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, { message: composeRequest, proceedMode: "precise" })
      expect(sent.appendedDraft).toBeUndefined()
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(EMPTY_SYNOPSIS)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md"))).toBe(EMPTY_OUTLINE)
      const assistant = sent.messages.at(-1)
      expect(assistant?.content).toBe(answer)
      expect(assistant?.choices ?? []).toEqual([])
      expect(assistant?.toolRuns ?? []).toEqual([])
      const next = await send(harness, { message: "发布正文", proceedMode: "precise" })
      expect(next.messages.at(-1)?.content).toBe(answer)
      expect(next.session.draftVersionId).toBeUndefined()
      expect(calls).toBe(2)
      const chapters = await invoke<unknown[]>(harness, "chapter.list", {})
      expect(chapters).toEqual([])
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("applies only single or small linked material edits (linked=%s)", async (linked) => {
    let editStep = 0
    const synopsisAnchor = "追上失踪者留下的线索", outlineAnchor = "林烬发现车票背面有字"
    const message = linked ? "梗概只改成记下线索，细纲只改抄车票的字，草稿结尾改成他走进雨里。" : "把草稿结尾改冷一点"
    const model = piAuthorFixture(composeSeed({ next: context => {
      expect(context.messages.filter(m => m.role === "user" && m.content === message)).toHaveLength(1)
      const last = piReceipts(context).at(-1)
      if (linked) {
        if (editStep === 0) { editStep++; return piCall("write_synopsis", { action: "describe" }) }
        if (editStep === 1) { editStep++; expect(last.status).toBe("described"); return piCall("write_synopsis", { action: "invoke", mode: "patch", ops: [{ oldText: synopsisAnchor, newText: "记下失踪者留下的线索" }] }) }
        if (editStep === 2) { editStep++; expect(last.result.markdown).toBe(composeSynopsis.replace(synopsisAnchor, "记下失踪者留下的线索")); return piCall("write_outline", { action: "describe" }) }
        if (editStep === 3) { editStep++; expect(last.status).toBe("described"); return piCall("write_outline", { action: "invoke", mode: "patch", ops: [{ oldText: outlineAnchor, newText: "林烬抄下车票背面的字" }] }) }
        if (editStep === 4) expect(last.result.baseDigest).toBe(digest(composeOutline.replace(outlineAnchor, "林烬抄下车票背面的字")))
      }
      switch (editStep++ - (linked ? 4 : 0)) {
        case 0: return piCall("edit_draft", { action: "describe" })
        case 1: expect(last.status).toBe("described"); return piCall("edit_draft", { action: "invoke", ops: [{ oldText: composeDraft, newText: revisedDraft }] })
        case 2: expect(last).toMatchObject({ status: "draft_edited", result: { body: revisedDraft } }); return fauxAssistantMessage("已更新指定内容。")
        default: throw new Error("Unexpected request after editing the requested materials")
      }
    } }))
    const harness = await openChapterHarness("Precise in-stage draft revision", { model })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const firstVersion = first.appendedDraft?.draftVersionId
      expect(firstVersion).toBeTruthy()
      const outlinePath = first.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const outlineBefore = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)
      const synopsisBefore = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, first.session.synopsisPath)

      const revised = await send(harness, { message, proceedMode: "precise" })
      expect(editStep).toBe(linked ? 7 : 3)
      expect(revised.messages.at(-1)?.content).toContain("已更新指定内容。")
      const revisedVersionId = revised.appendedDraft?.draftVersionId
      expect(revisedVersionId).toBeTruthy()
      expect(revisedVersionId).not.toBe(firstVersion)
      const currentDraft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: revisedVersionId })
      expect(currentDraft).toMatchObject({ body: revisedDraft, parentVersionId: firstVersion, isLatest: true })
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(
        linked ? outlineBefore?.replace(outlineAnchor, "林烬抄下车票背面的字") : outlineBefore,
      )
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, first.session.synopsisPath)).toBe(
        linked ? synopsisBefore?.replace(synopsisAnchor, "记下失踪者留下的线索") : synopsisBefore,
      )
      const runs = revised.messages.at(-1)?.toolRuns?.filter((run) => run.action === "invoke").map((run) => run.name)
      expect(runs).toEqual(linked ? ["write_synopsis", "write_outline", "edit_draft"] : ["edit_draft"])
      expect(revised.messages.at(-1)?.choices?.some((choice) => choice.action === "start_compose")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each(["outline", "both"] as const)("allows draft edits with missing planning while keeping the publish gate (%s)", async (missing) => {
    let step = 0
    const model = piAuthorFixture(composeSeed({ next: context => {
      expect(context.messages.filter(m => m.role === "user" && m.content === "只改草稿结尾")).toHaveLength(1)
      const last = piReceipts(context).at(-1)
      if (++step === 1) return piCall("edit_draft", { action: "describe" })
      if (step === 2) { expect(last.status).toBe("described"); return piCall("edit_draft", { action: "invoke", ops: [{ oldText: composeDraft, newText: revisedDraft }] }) }
      expect(last).toMatchObject({ status: "draft_edited", result: { body: revisedDraft } })
      return fauxAssistantMessage("已修订草稿结尾。")
    } }))
    const harness = await openChapterHarness("Precise legacy planning recovery", { model })
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const oldVersion = first.appendedDraft?.draftVersionId
      expect(oldVersion).toBeDefined()
      const outlinePath = first.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, EMPTY_OUTLINE)
      if (missing === "both") {
        await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, first.session.synopsisPath, EMPTY_SYNOPSIS)
      }
      const edited = await send(harness, { message: "只改草稿结尾", proceedMode: "precise" })
      const editedVersion = edited.appendedDraft?.draftVersionId
      expect(editedVersion).toBeTruthy()
      expect(editedVersion).not.toBe(oldVersion)
      const editedDraft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: editedVersion })
      expect(editedDraft).toMatchObject({ body: revisedDraft, parentVersionId: oldVersion, isLatest: true })
      expect(step).toBe(3)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(EMPTY_OUTLINE)
      if (missing === "both") {
        expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, first.session.synopsisPath)).toBe(EMPTY_SYNOPSIS)
      }
      await expectSendRejects(harness, {
        message: "发布正文", proceedMode: "precise", preciseAction: "publish", publishDraftVersionId: editedVersion,
      }, /构思材料缺失/u)
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
      expect(edited.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("keeps 只讨论 local without starting a chapter or volume workflow (prepared=%s)", async prepared => {
    const classifyCalls: string[] = [], discussCalls: DiscussCall[] = []
    const author = vi.fn(() => fauxAssistantMessage("不应请求模型"))
    const model = createPreciseModel({ classifier: () => ({}), classifyCalls, discussCalls, author })
    const harness = await openChapterHarness("Precise discuss only", { model, creativeSetupReady: prepared })
    try {
      if (prepared) await prepareChapterPlanning(harness)
      const before = await invoke<SynopsisConversationSendResult>(harness, "synopsis.conversation.start", {})
      const sent = await send(harness, { message: "沿用当前讨论", proceedMode: "precise", preciseAction: "discuss_only", chapterSequence: 1 })
      expect(discussCalls).toEqual([])
      expect(classifyCalls).toEqual([])
      expect(author).not.toHaveBeenCalled()
      expect(sent.session.volumeLifecycle).toEqual(before.session.volumeLifecycle)
      expect(sent.session.draftVersionId).toBeUndefined()
      expect(sent.autoContinue).toBeUndefined()
      expect(sent.messages.at(-2)).toMatchObject({ role: "user", inputOrigin: "host_action" })
      const assistant = sent.messages.at(-1)
      expect(assistant?.content).toContain("本轮仅讨论")
      expect(assistant?.choices).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each(["整章重写，换成雨夜对峙开场", "草稿可以，发布正文"])("does not promote ordinary wording to a fixed action on a publishable draft: %s", async message => {
    let calls = 0
    const answer = handoffToStyleReview("我先说一下开场的安排。")
    const model = piAuthorFixture(composeSeed({ next: context => {
      expect(++calls).toBe(1)
      expect(context.messages.filter(m => m.role === "user" && m.content === message)).toHaveLength(1)
      expect(getCurrentTools(context.messages).map(t => t.name)).not.toContain("publish_draft")
      return fauxAssistantMessage(answer)
    } }))
    const h = await openChapterHarness("Text is not a compose or publish control", { model })
    try {
      await prepareChapterPlanning(h)
      const initial = await send(h, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const saved = initial.appendedDraft!
      expect(initial.messages.at(-1)?.choices).toContainEqual(expect.objectContaining({ action: "promote_draft_to_body", chapterSequence: 1, publishDraftVersionId: saved.draftVersionId }))
      const discussed = await send(h, { message, proceedMode: "precise" })
      expect(discussed.session.draftVersionId).toBe(saved.draftVersionId)
      expect(discussed.appendedDraft).toBeUndefined()
      const assistant = discussed.messages.at(-1)
      expect(assistant?.content).toBe(answer)
      expect(assistant?.choices ?? []).toEqual([])
      expect(assistant?.toolRuns ?? []).toEqual([])
      expect(calls).toBe(1)
      const { versions } = await h.container.getCurrentRuntime()!.createChapterRevisionService().listDraftVersions(saved.revisionTaskId)
      expect(versions.map(v => [v.versionId, v.body])).toEqual([[saved.draftVersionId, composeDraft]])
      expect(await invoke<unknown[]>(h, "chapter.list", {})).toEqual([])
    } finally { await closeHarness(h) }
  })

  it("binds publish to the current version, rejects legacy publish in precise mode, and focuses next without writing", async () => {
    const discussCalls: DiscussCall[] = []
    const phaseCalls: PhaseCall[] = []
    const requirement = "第二章要写他下车后沿线索追查"
    let authorCalls = 0
    const model = createPreciseModel({
      discussCalls, phaseCalls,
      reply: call => { expect(call.chapterSequence).toBe(2); return "第二章先对齐要求：主角下车后沿线索追查。" },
      author: composeSeed({ next: context => {
        authorCalls++
        expect(context.messages.filter(m => m.role === "user" && m.content === requirement)).toHaveLength(1)
        expect(context.messages.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes('"draftPath":"工作草稿/第2章.md"'))).toBe(true)
        expect(getCurrentSystemPrompt(context.messages)).not.toContain("# 新章节阶段")
        return fauxAssistantMessage("记下了，先讨论他下车后的第一条线索。")
      } }),
    })
    const harness = await openChapterHarness("Precise publish", { model })
    try {
      await prepareChapterPlanning(harness)
      const composed = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const draftVersionId = composed.appendedDraft?.draftVersionId
      expect(draftVersionId).toBeTruthy()
      const discussCallsBeforePublish = discussCalls.length
      const relativePath = "提示词/基础规则/阶段提示词/05-抽取并写入设定.md"
      const original = await invoke<{ content: string }>(harness, "workspace.read", { relativePath })
      const defaultDuty = "从确认稿提取可复用设定，处理现有条目、人物字段及索引。"
      const customDuty = "核对本章专用的设定索引范围。"
      expect(original.content).toContain("# 抽取并写入设定")
      expect(original.content).toContain(defaultDuty)
      const edited = original.content.replace(defaultDuty, customDuty)
      await invoke(harness, "workspace.save", { relativePath, content: edited })
      expect((await invoke<{ content: string }>(harness, "workspace.read", { relativePath })).content).toBe(edited)

      // Legacy version-bound publish must not cross the stage in explicit precise mode.
      await expectSendRejects(
        harness,
        { message: "发布正文", proceedMode: "precise", publishDraftVersionId: draftVersionId },
        /精准推进只能通过「发布正文」按钮/u,
      )
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])

      const published = await send(harness, {
        message: "发布正文",
        proceedMode: "precise",
        preciseAction: "publish",
        publishDraftVersionId: draftVersionId,
        chapterSequence: 1,
      })
      const publishReceipt = published.messages.filter((message) => message.role === "assistant").at(-1)?.content
      expect(publishReceipt).toContain("设定抽取与章节入库已完成，正文已落盘")
      expect(published.session.chapterSequence).toBe(2)
      expect(published.session.draftVersionId).toBeUndefined()
      expect((await invoke<unknown[]>(harness, "chapter.list", {})).length).toBe(1)
      // Focus moved but the next chapter was not composed and starts with chapter requirements.
      expect(discussCalls).toHaveLength(discussCallsBeforePublish + 1)
      expect(discussCalls.at(-1)?.chapterSequence).toBe(2)
      expect(discussCalls.at(-1)?.authorMessage).toBeNull()
      const chapterRequirementsRule = "只询问会改变本章方向的问题"
      expect(discussCalls.at(-1)?.prompt).toContain("# 新章节阶段")
      expect(discussCalls.at(-1)?.prompt?.split(chapterRequirementsRule)).toHaveLength(2)
      expect(discussCalls.at(-1)?.prompt).not.toContain("完整构思默认一次交齐")
      expect(phaseCalls.length).toBeGreaterThan(1)
      expect(phaseCalls.some((call) => call.phase === "settings_extraction")).toBe(true)
      for (const call of phaseCalls) {
        expect(call.prompt, call.phase).toContain("沿用作者已确认提交的正文版本和范围")
        if (call.phase === "revision_review") {
          expect(call.prompt).not.toContain("当前入库子阶段")
          expect(call.systemRules).toContain("对照已发布正文和提交稿")
          expect(call.skillId).toBe("ingestion-revision-review")
        } else {
          expect(call.prompt, call.phase).toContain(`当前入库子阶段 \`${call.phase}\``)
        }
        expect(call.prompt, call.phase).not.toContain(`# ${call.phase}`)
        expect(call.prompt, call.phase).not.toContain(chapterRequirementsRule)
        if (call.phase === "settings_extraction") {
          expect(call.prompt).toContain(customDuty)
          expect(call.prompt).not.toContain(defaultDuty)
        } else {
          expect(call.prompt).not.toContain(customDuty)
        }
      }
      expect(published.proceedProgress).toEqual({ stage: "chapter_requirements", status: "waiting" })
      const assistant = published.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("已将讨论焦点移到第2章")
      expect(assistant?.content).toContain("新章要求阶段")
      // No Start/publish controls before the user discusses the new chapter requirements.
      expect(assistant?.choices === undefined || assistant.choices.length === 0).toBe(true)
      const chapterTwoOutline = published.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const outlineExists = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, chapterTwoOutline)
        .catch(() => "")
      expect(outlineExists.trim()).toBe("")

      // The next typed requirement starts one Pi turn, not a second stage-entry request.
      expect(authorCalls).toBe(0)
      const discussed = await send(harness, { message: requirement, proceedMode: "precise" })
      expect(authorCalls).toBe(1)
      expect(discussCalls).toHaveLength(discussCallsBeforePublish + 1)
      expect(discussed.messages.at(-1)?.content).toBe("记下了，先讨论他下车后的第一条线索。")
      expect(discussed.session.draftVersionId).toBeUndefined()
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toHaveLength(1)
      expect(discussed.proceedProgress?.stage).toBe("chapter_requirements")
      const discussedAssistant = discussed.messages.filter((message) => message.role === "assistant").at(-1)
      expect(discussedAssistant?.choices?.some((choice) => choice.action === "start_compose")).toBeFalsy()
      expect(discussedAssistant?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it("keeps the volume-cap guard after publish and never shows Start on the published chapter", async () => {
    const model = createPreciseModel({ author: composeSeed() })
    const harness = await openChapterHarness("Precise volume cap", { model })
    try {
      await prepareChapterPlanning(harness)
      await harness.container.workspace.saveUserMarkdown(
        harness.workspaceRootRef,
        "大纲/第一卷 待命名.批量计划.md",
        serializeVolumePlanningState({
          ...confirmedVolumeStorylineFixture,
          volumeFolderName: "第一卷 待命名",
          startSequence: 1,
          targetChapterCount: 1,
          targetWordCount: 3_000,
          synopsisWriteCount: 1,
          outlineWriteCount: 1,
        }),
      )
      const composed = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const published = await send(harness, {
        message: "发布正文",
        proceedMode: "precise",
        preciseAction: "publish",
        publishDraftVersionId: composed.appendedDraft?.draftVersionId,
        chapterSequence: 1,
      })
      // Volume cap keeps focus on the published chapter and issues the existing next-volume prompt.
      expect(published.session.chapterSequence).toBe(1)
      expect(published.autoContinue?.message).toContain("本卷计划章节已全部发布")
      expect(published.autoContinue?.message).toContain("标记卷末")
      const assistant = published.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.choices === undefined || assistant.choices.length === 0).toBe(true)
    } finally {
      await closeHarness(harness)
    }
  })

  it("rejects stale precise actions whose chapter binding no longer matches focus", async () => {
    const model = createPreciseModel({ discussCalls: [], reply: () => composeAll })
    const harness = await openChapterHarness("Precise stale binding", { model })
    try {
      await prepareChapterPlanning(harness)
      await expectSendRejects(
        harness,
        { message: "仅讨论", proceedMode: "precise", preciseAction: "discuss_only", chapterSequence: 2 },
        /已过期/u,
      )
    } finally {
      await closeHarness(harness)
    }
  })

  it("renames the published chapter via rename_chapter without asking choices", async () => {
    const message = "标题不要叫雨夜旧站台，改成圣皇侍院的成立"
    let renameStep = 0
    const model = createPreciseModel({
      reply: ({ chapterSequence }) => { expect(chapterSequence).toBe(2); return "下一章要从哪里开始？" },
      author: composeSeed({ next: context => {
        expect(context.messages.filter(m => m.role === "user" && m.content === message)).toHaveLength(1)
        const last = piReceipts(context).at(-1)
        if (++renameStep === 1) return piCall("rename_chapter", { action: "describe" })
        if (renameStep === 2) { expect(last.status).toBe("described"); return piCall("rename_chapter", { action: "invoke", arguments: JSON.stringify({ title: "圣皇侍院的成立" }) }) }
        expect(last.status).toBe("chapter_renamed")
        return fauxAssistantMessage("已把本章标题改成「圣皇侍院的成立」。")
      } }),
    })
    const harness = await openChapterHarness("Precise direct chapter title", { model })
    try {
      await prepareChapterPlanning(harness)
      const composed = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const published = await send(harness, {
        message: "发布正文",
        proceedMode: "precise",
        preciseAction: "publish",
        publishDraftVersionId: composed.appendedDraft?.draftVersionId,
        chapterSequence: 1,
      })
      expect((await invoke<Array<{ heading: string }>>(harness, "chapter.list", {})).map((chapter) => chapter.heading))
        .toEqual([expect.stringContaining("雨夜旧站台")])

      // Publish may advance focus; force chapter 1 so rename targets the published body.
      await invoke(harness, "synopsis.conversation.setFocus", { chapterSequence: 1, focusKind: "chapter_body" })
      const renamed = await send(harness, {
        message, proceedMode: "precise", chapterSequence: 1,
      })
      expect(renamed.messages.at(-1)?.toolRuns?.map(r => [r.name, r.action, r.status])).toEqual([
        ["rename_chapter", "describe", "completed"], ["rename_chapter", "invoke", "completed"],
      ])
      expect(renamed.session.title).toBe("圣皇侍院的成立")
      expect(renamed.session.synopsisPath).toContain("圣皇侍院的成立")
      const chapters = await invoke<Array<{ heading: string; publishPath: string }>>(harness, "chapter.list", {})
      expect(chapters).toHaveLength(1)
      expect(chapters[0]?.heading).toContain("圣皇侍院的成立")
      expect(chapters[0]?.publishPath).toContain("圣皇侍院的成立")
      expect(renameStep).toBe(3)
      expect(renamed.session.chapterSequence).toBe(1)
    } finally {
      await closeHarness(harness)
    }
  })

  it("allows a tool write after the compose reminder", async () => {
    const prompts: string[] = []
    const model = piAuthorFixture(context => {
      prompts.push(getCurrentSystemPrompt(context.messages))
      const last = piReceipts(context).at(-1)
      if (prompts.length === 1) return piCall("write_synopsis", { action: "describe" })
      if (prompts.length === 2) { expect(last.status).toBe("described"); return piCall("write_synopsis", { action: "invoke", markdown: composeSynopsis }) }
      expect(last).toMatchObject({ status: "synopsis_written", result: { persisted: true } })
      return fauxAssistantMessage("已确认梗概保存成功。")
    })
    const harness = await openChapterHarness("Preserve writes after compose reminder", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: 1,
      })
      expect(prompts).toHaveLength(3)
      expect(prompts[0]).not.toContain("已达到 1 次提醒阈值")
      expect(prompts[1]).toContain("已达到 1 次提醒阈值")
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      expect(sent.messages.at(-1)?.content).toContain("已确认梗概保存成功")
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it("can revise a todo list past the reminder and switch to a real file write", async () => {
    let n = 0, path = ""
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      if (++n > 1 && n <= 5) expect(last).toMatchObject({ status: "todos_updated" })
      if (n === 4) expect(getCurrentSystemPrompt(context.messages)).toContain("已达到 3 次提醒阈值")
      if (n <= 4) return piCall("todo_write", { action: "invoke", arguments: JSON.stringify({
        todos: [{ id: `todo-${n}`, content: `核对材料 ${n}`, status: "in_progress" }],
      }) })
      if (n === 5) return piCall("write_file", { path, content: composeSynopsis })
      expect(n).toBe(6); expect(last.status).toBe("synopsis_written")
      return fauxAssistantMessage("已核对材料并保存梗概。")
    })
    const harness = await openChapterHarness("Compose can replan after repeated todos", { model })
    try {
      await prepareChapterPlanning(harness)
      path = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: 3,
      })
      expect(n).toBe(6)
      expect(sent.messages.at(-1)?.toolRuns?.map(r => [r.name, r.status])).toEqual([
        ...Array.from({ length: 4 }, () => ["todo_write", "completed"]), ["write_file", "completed"],
      ])
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(composeSynopsis)
    } finally {
      await closeHarness(harness)
    }
  })

  it("keeps complete compose running after the default 24-call reminder", async () => {
    const prompts: string[] = []
    let synopsisPath = ""
    const model = piAuthorFixture(context => {
      prompts.push(getCurrentSystemPrompt(context.messages))
      if (prompts.length <= 25) return piCall("write_synopsis", { action: "describe" })
      if (prompts.length === 26) return piCall("write_file", { path: synopsisPath, content: composeSynopsis })
      expect(piReceipts(context).at(-1)).toMatchObject({ status: "synopsis_written", result: { persisted: true } })
      return fauxAssistantMessage("已保存核对后的梗概。")
    })
    const harness = await openChapterHarness("Default compose call reminder", { model })
    try {
      await prepareChapterPlanning(harness)
      synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: undefined,
        noProgressGuardEnabled: false,
      })
      expect(prompts).toHaveLength(27)
      expect(prompts[23]).not.toContain("已达到 24 次提醒阈值")
      expect(prompts[24]).toContain("已达到 24 次提醒阈值")
      expect(prompts[26]?.split("已达到 24 次提醒阈值")).toHaveLength(2)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      expect(sent.messages.at(-1)?.content).toContain("已保存核对后的梗概")
      expect(sent.messages.at(-1)?.content).not.toContain("预算已耗尽")
    } finally {
      await closeHarness(harness)
    }
  })

  it("retains an unfinished draft chunk across the call reminder and saves the exact combined body", async () => {
    const first = "广播停了。林烬没有上车。\n\n"
    const second = "他把那张车票留在站台的长椅上。"
    let calls = 0
    const model = piAuthorFixture(context => {
      const prompt = getCurrentSystemPrompt(context.messages), last = piReceipts(context).at(-1)
      switch (++calls) {
        case 1: return piCall("write_draft", { action: "describe" })
        case 2:
          expect(last.status).toBe("described"); expect(prompt).not.toContain("已达到 2 次提醒阈值")
          return piCall("write_draft", { action: "invoke", mode: "chunk", chunkIndex: 0, body: first, done: false })
        case 3:
          expect(prompt).toContain("已达到 2 次提醒阈值")
          expect(last).toMatchObject({ status: "draft_chunk_accepted", result: { chunk: { nextIndex: 1, done: false } } })
          expect(last.result.draftVersionId).toBeUndefined()
          return piCall("write_draft", { action: "invoke", mode: "chunk", chunkIndex: last.result.chunk.nextIndex, body: second, done: true })
        case 4:
          expect(last).toMatchObject({ status: "draft_written", result: { body: first + second } })
          return fauxAssistantMessage("两段已合并保存。")
        default: throw new Error("Unexpected call after complete draft receipt")
      }
    })
    const harness = await openChapterHarness("Keep partial draft across call reminder", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: 2 })
      expect(calls).toBe(4)
      expect(sent.messages.at(-1)?.content).toContain("两段已合并保存")
      const saved = sent.appendedDraft!
      expect(saved?.draftVersionId).toBeTruthy()
      await harness.container.openProject(harness.workspaceRootRef)
      const versions = await harness.container.getCurrentRuntime()!.createChapterRevisionService().listDraftVersions(saved.revisionTaskId)
      expect(versions.versions.filter(({ source }) => source !== "baseline")).toMatchObject([
        { versionId: saved.draftVersionId, body: first + second },
      ])
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("advances after successful write receipts (resubmitted synopsis=%s)", async (resubmitSynopsis) => {
    let step = 0, calls = 0, resubmitted = false
    const shortDraft = `${composeDraft}\n\n${"雨".repeat(1_866 - composeDraft.length)}`
    const continuation = "灯".repeat(150)
    const rewritten = `${composeSynopsis}\n\n林烬在车门合上前上车。`
    const model = createPreciseModel({
      reviewDraftStyle: async ({ draft }) => {
        expect(draft).toContain(`${shortDraft}\n\n${continuation}`)
        return {
          verdict: "revise", issues: ["补足林烬的动作。"],
          ops: [{ oldText: "最后上了车。", newText: "他侧身挤进车厢。" }],
          usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 },
        }
      },
      author: context => {
        const receipts = piReceipts(context), last = receipts.at(-1)
        expect(receipts).toHaveLength(calls++)
        if (resubmitSynopsis && step === 2 && !resubmitted) {
          expect(last).toMatchObject({ status: "synopsis_written", result: { baseDigest: digest(composeSynopsis) } })
          resubmitted = true
          return piCall("write_synopsis", { action: "invoke", markdown: rewritten })
        }
        switch (++step) {
          case 1: return piCall("write_synopsis", { action: "describe" })
          case 2:
            expect(last).toMatchObject({ name: "write_synopsis", status: "described" })
            return piCall("write_synopsis", { action: "invoke", markdown: composeSynopsis })
          case 3:
            expect(last).toMatchObject({ status: "synopsis_written", result: { baseDigest: digest(resubmitted ? rewritten : composeSynopsis) } })
            return piCall("write_outline", { action: "describe" })
          case 4:
            expect(last).toMatchObject({ name: "write_outline", status: "described" })
            return piCall("write_outline", { action: "invoke", markdown: composeOutline })
          case 5:
            expect(last).toMatchObject({ status: "outline_written", result: { baseDigest: digest(composeOutline) } })
            return piCall("write_draft", { action: "describe" })
          case 6:
            expect(last).toMatchObject({ name: "write_draft", status: "described" })
            return piCall("write_draft", { action: "invoke", body: shortDraft, mode: "full" })
          case 7:
            expect(last).toMatchObject({ status: "draft_chunk_accepted", result: { chunk: { nextIndex: 1, receivedChars: 1866, done: false } } })
            expect(last.result.notices.join("\n")).toContain("至少 134 字")
            expect(last.result.draftVersionId).toBeUndefined()
            return piCall("write_draft", { action: "invoke", body: continuation, mode: "chunk", chunkIndex: last.result.chunk.nextIndex, done: true })
          case 8:
            expect(last).toMatchObject({ status: "draft_written", result: { draftVersionId: expect.any(String), body: `${shortDraft}\n\n${continuation}` } })
            return fauxAssistantMessage(handoffToStyleReview("已完成构思。"))
          default: throw new Error("Unexpected request after the handoff")
        }
      },
    })
    const harness = await openChapterHarness("Write receipt transition hints", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose",
        presentation: { minimumWordCount: 2_000, maximumWordCount: 3_000 },
      })

      expect(sent.appendedDraft).toBeDefined()
      const synopsisPath = sent.session.synopsisPath
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath))
        .toContain("末班车广播前追上失踪者留下的线索")

      expect(calls).toBe(resubmitSynopsis ? 9 : 8)
      expect(resubmitted).toBe(resubmitSynopsis)
      expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md"))).toBe(composeOutline)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(
        resubmitSynopsis ? `${composeSynopsis}\n\n林烬在车门合上前上车。` : composeSynopsis,
      )
      const assistant = sent.messages.at(-1)
      expect(assistant?.toolRuns?.filter((run) => run.action === "invoke").map((run) => [run.name, run.status])).toEqual([
        ["write_synopsis", "completed"], ...(resubmitSynopsis ? [["write_synopsis", "completed"]] : []),
        ["write_outline", "completed"],
        ["write_draft", "completed"], ["write_draft", "completed"],
        ["load_skill", "completed"], ["review_draft_style", "completed"], ["edit_draft", "completed"],
      ])
      const versions = await harness.container.getCurrentRuntime()!.createChapterRevisionService()
        .listDraftVersions(sent.appendedDraft!.revisionTaskId)
      const [first, updated] = versions.versions
      expect(versions.versions).toHaveLength(2)
      expect(first?.body).toBe(`${shortDraft}\n\n${continuation}`)
      expect(updated).toMatchObject({
        parentVersionId: first?.versionId,
        body: `${shortDraft.replace("最后上了车。", "他侧身挤进车厢。")}\n\n${continuation}`,
      })
      expect(sent.session.draftVersionId).toBe(updated?.versionId)
      expect(assistant?.choices?.find((choice) => choice.action === "promote_draft_to_body")?.publishDraftVersionId)
        .toBe(updated?.versionId)
      const db = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"), { readonly: true })
      try {
        const rows = db.prepare(`SELECT content_text FROM synopsis_discuss_context_messages
          WHERE session_id = ? AND kind = 'pi_message' AND hidden_at IS NULL ORDER BY sequence_no`).pluck().all(sent.session.sessionId) as string[]
        const native = rows.map(row => JSON.parse(row))
        const callsSent = native.flatMap(m => m.role === "assistant" ? m.content.filter((b: { type: string }) => b.type === "toolCall") : [])
        const results = native.filter(m => m.role === "toolResult")
        expect(results.map(r => [r.toolCallId, r.toolName, r.isError])).toEqual(callsSent.map(b => [b.id, b.name, false]))
        expect(results).toHaveLength(calls - 1)
        expect(JSON.parse(results.at(-1).content[0].text)).toMatchObject({ status: "draft_written", result: { draftVersionId: first?.versionId } })
        expect(native.at(-1).content).toContainEqual({ type: "text", text: handoffToStyleReview("已完成构思。") })
      } finally {
        db.close()
      }
    } finally {
      await closeHarness(harness)
    }
  })
})
