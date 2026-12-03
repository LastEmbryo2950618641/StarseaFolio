import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type RevisionDraftVersion, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { DiscussTurnWriteScope } from "@starseafolio/prompt-contracts"
import type { AIModelPort, DiscussTurnClassificationInput, TurnPhaseInput } from "../src/application/turns/ports/ai-model-port.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import { serializeVolumePlanningState } from "../src/application/chapters/volume-planning-gate.js"
import { digest } from "../src/core/index.js"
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
  classifier?: (message: string, context: DiscussTurnClassificationInput) => DiscussTurnWriteScope
  classifyCalls?: string[]
  discussCalls?: DiscussCall[]
  phaseCalls?: PhaseCall[]
  reply?: (call: DiscussCall) => string | undefined
  reviewDraftStyle?: NonNullable<AIModelPort["reviewDraftStyle"]>
}>): AIModelPort {
  const delegate = new FakeAiModelAdapter(randomUUID)
  const scripted: AIModelPort = {
    info: delegate.info,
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
  it("writes and edits the chapter files by path, reads back pending changes, and refuses unlisted paths", async () => {
    let round = 0
    let synopsisPath = ""
    let outlinePath = ""
    const draftPath = "工作草稿/第1章.md"
    const model = createPreciseModel({
      reply: ({ context, materials, prompt, discussToolNames }) => {
        expect(prompt).not.toContain("必交：覆盖用户合同")
        switch (round++) {
          case 0:
            expect(materials?.synopsisReady).toBe(false)
            expect(context).toContain(JSON.stringify({ kind: "synopsis", path: synopsisPath, access: "write" }))
            expect(context).toContain(JSON.stringify({ kind: "draft", path: draftPath, access: "write" }))
            const editingTools = ["read_file", "write_file", "edit_file", "write_synopsis", "write_outline", "write_draft", "edit_draft"]
            expect(discussToolNames).toEqual(expect.arrayContaining(editingTools))
            for (const name of editingTools) expect(context).toContain(`"name":"${name}"`)
            return toolRequest("write_file", { path: "工作草稿/第2章.md", content: composeDraft })
          case 1:
            expect(context).toContain('"code":"file_not_allowed"')
            return toolRequest("write_outline")
          case 2:
            return toolRequest("write_outline", { mode: "full", markdown: composeOutline })
          case 3:
            expect(materials).toMatchObject({ outlineMarkdown: composeOutline, outlineReady: true, outlineDigest: digest(composeOutline), synopsisReady: false })
            expect(context).toContain("细纲：本轮修改已接收暂存")
            return toolRequest("write_file", { path: synopsisPath, content: composeSynopsis })
          case 4:
            expect(materials).toMatchObject({ synopsisMarkdown: composeSynopsis, synopsisReady: true })
            return toolRequest("read_file", { path: synopsisPath })
          case 5:
            expect(context).toContain(JSON.stringify({ content: composeSynopsis, exists: true, baseDigest: digest(composeSynopsis) }))
            return toolRequest("edit_file", { path: synopsisPath, baseDigest: digest(composeSynopsis),
              ops: [{ oldText: "留下的线索", newText: "留下的字条" }] })
          case 6:
            expect(materials?.synopsisMarkdown).toBe(composeSynopsis.replace("留下的线索", "留下的字条"))
            return toolRequest("write_file", { path: draftPath, content: composeDraft })
          case 7:
            expect(materials?.latestDraftMarkdown).toContain(composeDraft)
            return toolRequest("read_file", { path: draftPath })
          case 8:
            expect(context).toContain(`"baseDigest":"${digest(composeDraft)}","draftVersionId":`)
            expect(context).toContain('"draftLabel":"v1"')
            return toolRequest("edit_file", { path: draftPath, baseDigest: digest(composeDraft),
              ops: [{ oldText: "最后上了车。", newText: "她招手，他跨上车。" }] })
          default:
            expect(materials?.latestDraftMarkdown).toContain("她招手，他跨上车。")
            expect(context).toContain('"status":"draft_edited"')
            expect(context).toContain("当前工作稿 v2")
            return handoffToStyleReview("三份材料已完成。")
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

  it.each(["corrected", "full-write", "repeat", "vary"] as const)("recovers or stops failed draft edits (%s)", async (mode) => {
    const draftPath = "工作草稿/第1章.md"
    const base = `${composeDraft}\n\n“都起来。”\n\n一屋子人起得参差不齐。`
    const after = base.replace("都起来。", "慢慢起来。")
    const staleOps = [
      { oldText: "广播响了三遍。", newText: "这处不能被部分写入。" },
      { oldText: "“起来。”\n\n一屋子人起得参差不齐。", newText: "“慢慢起来。”\n\n一屋子人起得参差不齐。" },
    ]
    let step = 0
    let editing = false
    const edit = (ops = staleOps, baseDigest: string | undefined = digest(base)) => toolRequest("edit_file", { path: draftPath, baseDigest, ops })
    const model = createPreciseModel({
      classifier: () => ({ draft: "write" }),
      reply: ({ context, materials }) => {
        if (!editing) return composeText({ synopsis: composeSynopsis, outline: composeOutline, draft: base })
        switch (step++) {
          case 0: return toolRequest("read_file", { path: draftPath })
          case 1:
            expect(context).toContain(`"baseDigest":"${digest(base)}","draftVersionId":`)
            return edit(staleOps, "stale-digest")
          case 2:
            expect(context).toContain('"code":"base_digest_mismatch"')
            return edit()
          case 3:
            expect(context).toContain('"code":"old_text_not_found"')
            expect(context).toContain('"failedOpIndex":1,"matchCount":0')
            expect(context).toContain('"draftLabel":"v1"')
            expect(context).toContain("都起来。")
            expect(context).toContain('"appliedCount":0')
            expect(context).toContain('"read":{"name":"read_file"')
            expect(context).toContain('"fullWrite":{"name":"write_file"')
            expect(materials?.latestDraftMarkdown).not.toContain("这处不能被部分写入")
            return mode === "corrected" ? toolRequest("read_file", { path: draftPath })
              : mode === "vary" ? edit([{ oldText: "没有这句话", newText: "改成这样" }])
                : toolRequest("edit_file", { ops: staleOps, path: draftPath })
          case 4:
            if (mode === "corrected") return edit([{ oldText: "“都起来。”", newText: "“慢慢起来。”" }])
            if (mode === "vary") return edit([{ oldText: "还是找不到", newText: "改成这样" }])
            expect(context).toContain('"code":"edit_retry_blocked"')
            return mode === "full-write" ? toolRequest("write_file", { path: draftPath, content: after })
              : toolRequest("edit_file", { path: draftPath, baseDigest: "different-digest", ops: staleOps })
          case 5:
            if (mode === "vary") {
              expect(context).toContain('"code":"edit_retry_blocked"')
              return edit([{ oldText: "新的错误锚点", newText: "改成这样" }])
            }
            expect(context).toContain(mode === "corrected" ? '"status":"draft_edited"' : '"status":"draft_written"')
            return "已调整原文。"
          default: throw new Error("The failed edit loop should have stopped")
        }
      },
    })
    const harness = await openChapterHarness("Draft patch recovery", { model })
    try {
      await prepareChapterPlanning(harness)
      const initial = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const firstVersion = initial.appendedDraft!
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      editing = true
      const patched = await send(harness, { message: "把草稿这句改柔和一点", proceedMode: "precise", noProgressGuardEnabled: false })
      const versions = (await revisions.listDraftVersions(firstVersion.revisionTaskId)).versions.filter((version) => version.source !== "baseline")
      const stop = mode === "repeat" || mode === "vary"
      expect(versions.map((version) => version.body)).toEqual(stop ? [base] : [base, after])
      expect(patched.messages.at(-1)?.content).toContain(stop ? "已停止重试" : "已调整原文")
      expect(patched.autoContinue).toBeUndefined()
      expect(step).toBe(mode === "repeat" ? 5 : 6)
      if (stop) expect(patched.appendedDraft).toBeUndefined()
      else expect(patched.appendedDraft?.draftVersionId).toBe(versions.at(-1)?.versionId)
    } finally {
      await closeHarness(harness)
    }
  })

  it("start_compose bypasses the classifier, carries prior discussion into model history, and writes all three artifacts", async () => {
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    let replies = 0
    let chapterPath = ""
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
      classifier: (message) => {
        if (message === "开始构思") throw new Error("explicit precise start must bypass the classifier")
        return {}
      },
      classifyCalls,
      discussCalls,
      reply: ({ context }) => {
        switch (replies++) {
          case 0:
            return "本章要写林烬在雨夜站台追查失踪者留下的信。"
          case 1:
            expect(context).not.toContain("【skill:user-to-synopsis】")
            return toolRequest("load_skill")
          case 2:
            expect(context).toContain('"skills":[{"id":"user-to-synopsis"')
            return toolRequest("load_skill", { skillId: "user-to-synopsis" })
          case 3:
            expect(context).toContain("【skill:user-to-synopsis】")
            expect(context).not.toContain("【skill:synopsis-to-outline】")
            return toolRequest("write_file", { path: chapterPath, content: composeSynopsis })
          case 4:
            expect(context).toContain('"status":"synopsis_written"')
            return toolRequest("load_skill", { skillId: "synopsis-to-outline" })
          case 5:
            expect(context).toContain("【skill:synopsis-to-outline】")
            return toolRequest("write_file", { path: chapterPath.replace("[剧情梗概].md", "[剧情细纲].md"), content: composeOutline })
          case 6:
            expect(context).toContain('"status":"outline_written"')
            return toolRequest("load_skill", { skillId: "outline-to-draft" })
          case 7:
            expect(context).toContain("【skill:outline-to-draft】")
            expect(context).not.toContain("【skill:draft-style-review】")
            return toolRequest("write_file", { path: "工作草稿/第1章.md", content: composeDraft })
          default:
            expect(context).toContain('"status":"draft_written"')
            return handoffToStyleReview("已完成构思。")
        }
      },
    })
    const harness = await openChapterHarness("Precise start compose", { model })
    try {
      await prepareChapterPlanning(harness)
      const requirements = "本章要写林烬在雨夜站台追查失踪者留下的信，结尾停在末班车启动。"
      const discussion = await send(harness, { message: requirements, proceedMode: "precise" })
      chapterPath = discussion.session.synopsisPath
      const sent = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })

      expect(classifyCalls).toEqual([requirements])
      expect(sent.appendedDraft).toBeDefined()
      expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
      expect(sent.proceedProgress).toEqual({ stage: "draft_discuss", status: "waiting" })
      expect(sent.autoContinue).toBeUndefined()
      // The synthetic Start label must not erase the new chapter requirements typed before it.
      expect(discussCalls).toHaveLength(9)
      expect(discussCalls[0]?.authorMessage).toBe(requirements)
      // 讨论底稿始终是完整讨论文档，本身含构思协议；开始构思那一轮再追加构思阶段提示。
      expect(discussCalls[0]?.prompt).toContain("创作台构思的回复协议")
      expect(discussCalls[0]?.prompt).not.toContain("先用当前卷的信息")
      // 点「开始构思」也是用户消息：作者原文照常连同消息前后进入上下文。
      expect(discussCalls[1]?.authorMessage).toBe("开始构思")
      expect(discussCalls[1]?.prompt).toMatch(/完整构思|write_synopsis/u)
      expect(discussCalls[1]?.prompt).toContain("创作台构思的回复协议")
      expect(discussCalls[1]?.context).not.toContain("创作台构思的回复协议")
      expect(discussCalls[1]?.context).toContain("开始构思前的本章要求")
      expect(discussCalls[1]?.context).toContain(requirements)

      const synopsis = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath)
      expect(synopsis).toContain("末班车广播前追上失踪者留下的线索")
      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath))
        .toContain("林烬发现车票背面有字")

      const assistant = sent.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("已完成构思")
      expect(reviewInputs).toHaveLength(1)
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
      reply: () => composeAndReview,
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
      reply: () => composeAndReview,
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
      reply: () => composeAndReview,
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
      reply: () => composeAndReview,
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
      reply: () => {
        const replies = [
          toolRequest("write_outline"),
          toolRequest("write_outline", { markdown: composeOutline }),
          toolRequest("write_synopsis"),
          toolRequest("write_synopsis", { markdown: composeSynopsis }),
          toolRequest("write_draft"),
          toolRequest("write_draft", { body: composeDraft }),
          toolRequest("write_outline", { mode: "patch", ops: [{ oldText: "车票背面有字", newText: "车票内夹着纸条" }] }),
          explicitHandoff
            ? handoffToStyleReview("三份材料已核对，更新了细纲上的线索。")
            : "三份材料已核对，更新了细纲上的线索。"
        ]
        return replies[composeReplies++] ?? "已完成。"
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

  it.each([false, true])("reviews the same saved draft without rewriting any materials (read only=%s)", async (readOnly) => {
    let seed = true
    let reviewed = 0
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      classifier: (_message, context) => {
        expect(context).toMatchObject({
          businessStage: "new-chapter", synopsisReady: true, outlineReady: true, draftReady: true,
        })
        return { reviewCompose: true }
      },
      discussCalls,
      reply: () => seed ? handoffToStyleReview(`已将讨论焦点移到第1章，并进入新章要求阶段。\n\n${composeAll}`)
        : readOnly ? "本章梗概、细纲和草稿已对照。" : handoffToStyleReview("本章梗概、细纲和草稿已对照。"),
      reviewDraftStyle: async ({ draft, readOnly: reviewOnly, loadEditSkills }) => {
        reviewed += 1
        expect(draft).toContain(composeDraft)
        if (!seed && readOnly) {
          expect(reviewOnly).toBe(true)
          expect(loadEditSkills).toBeUndefined()
        }
        return !seed && readOnly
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
      seed = false
      const sent = await send(harness, readOnly
        ? { message: "三份材料已经够了，直接做最终检查。", proceedMode: "precise" }
        : { message: "核对已有材料", proceedMode: "precise", preciseAction: "start_compose" })
      expect(reviewed).toBe(2)
      expect(sent.session.draftVersionId).toBe(saved.draftVersionId)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath)).toBe(composeSynopsis)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md"))).toBe(composeOutline)
      const draft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: saved.draftVersionId })
      expect(draft.body).toBe(composeDraft)
      const runs = sent.messages.at(-1)?.toolRuns?.map((run) => run.name)
      expect(runs).toContain("review_draft_style")
      expect(runs?.filter((name) => ["write_synopsis", "write_outline", "write_draft", "edit_draft", "publish_draft"].includes(name))).toEqual([])
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
      if (readOnly) {
        expect(sent.proceedProgress).toBeUndefined()
        expect(sent.appendedDraft).toBeUndefined()
        expect(discussCalls.at(-1)?.prompt).toContain("独立去 AI 味审核使用同一份草稿")
        expect(discussCalls.at(-1)?.prompt).not.toContain("<review-draft-style/>")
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

  it.each(["model finishes without handoff", "budget ends after saving draft"] as const)(
    "preserves the saved draft without starting independent review when %s", async (ending) => {
      const draftPath = "工作草稿/第1章.md"
      let round = 0
      let reviews = 0
      let synopsisPath = ""
      const model = createPreciseModel({
        reply: () => {
          switch (round++) {
            case 0:
              return toolRequest("write_file", { path: draftPath, content: composeDraft })
            case 1:
              return toolRequest("write_file", { path: synopsisPath, content: composeSynopsis })
            default:
              return "工作稿已保存，细纲还需要核对。"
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
        const exhausted = ending === "budget ends after saving draft"
        const sent = await send(harness, {
          message: "开始构思", proceedMode: "precise", preciseAction: "start_compose",
          ...(exhausted ? { maxModelCalls: 3 } : {}),
        })
        expect(round).toBe(exhausted ? 2 : 3)
        expect(reviews).toBe(0)
        expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
        expect(sent.session.draftVersionId).toBe(sent.appendedDraft?.draftVersionId)
        expect(sent.messages.at(-1)?.content).toContain(exhausted ? "预算已耗尽" : "细纲还需要核对")
        expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
        expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      } finally {
        await closeHarness(harness)
      }
    },
  )

  it("reports saved planning when the draft fails validation before the turn stops", async () => {
    const model = createPreciseModel({ reply: () => composeAll })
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

  it.each([false, true])("feeds back unavailable chapter tools without indefinite retries (repeat=%s)", async (repeat) => {
    const discussCalls: DiscussCall[] = []
    const request = (name: string, action: string) => `<tool-request>\nname: ${name}\naction: ${action}\n${action === "invoke" ? "arguments: {}\n" : ""}</tool-request>`
    const model = createPreciseModel({
      classifier: () => ({}),
      discussCalls,
      reply: () => discussCalls.length === 1 ? request("write_draft", "invoke")
        : repeat ? request("edit_draft", "describe") : "这一段可以先讨论人物为什么改变决定。",
    })
    const harness = await openChapterHarness("Discuss with empty write scope", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, {
        message: "聊聊这一段的方向", proceedMode: "precise", noProgressGuardEnabled: false,
      })
      expect(discussCalls).toHaveLength(2)
      expect(discussCalls[0]?.prompt).toContain("本轮仅讨论，未授权写入或发布章节材料")
      expect(discussCalls[0]?.prompt.split("## 创作台构思的回复协议")[0]).not.toContain("name: write_synopsis")
      expect(discussCalls[0]?.context).not.toContain('"name":"write_draft","displayName"')
      expect(discussCalls[1]?.context).toContain('"code":"tool_unavailable"')
      expect(discussCalls[1]?.context).toContain("重试或改变参数都不会开放权限")
      const assistant = sent.messages.at(-1)
      expect(assistant?.content).toContain(repeat ? "已停止重试" : "可以先讨论人物")
      expect(assistant?.toolRuns?.map((run) => [run.name, run.status])).toEqual([
        ["write_draft", "failed"], ...(repeat ? [["edit_draft", "failed"]] : []),
      ])
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.autoContinue).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it("keeps useful planning when composition ends without a draft", async () => {
    const model = createPreciseModel({
      reply: () => composeText({ synopsis: composeSynopsis, outline: composeOutline }),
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

  it("keeps ordinary precise text inside the stage: AI may offer compose, but does not start missing materials or publish", async () => {
    const classifyCalls: string[] = []
    const model = createPreciseModel({
      classifier: (message) => message.includes("完整构思") ? { startCompose: true } : {},
      classifyCalls,
      reply: () => "我们先讨论这一章想写什么，暂不落盘。",
    })
    const harness = await openChapterHarness("Precise ordinary text guard", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const composeRequest = "请为这一章做完整构思，写出梗概、细纲和草稿。"
      const sent = await send(harness, { message: composeRequest, proceedMode: "precise" })
      expect(sent.appendedDraft).toBeUndefined()
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(EMPTY_SYNOPSIS)
      const assistant = sent.messages.filter((message) => message.role === "assistant").at(-1)
      expect(classifyCalls).toEqual([composeRequest])
      expect(assistant?.choices?.map((choice) => choice.action)).toEqual(["start_compose", "discuss_only"])
      expect(assistant?.choices?.every((choice) => choice.chapterSequence === 1)).toBe(true)

      await send(harness, { message: "发布正文", proceedMode: "precise" })
      expect(classifyCalls).toEqual([composeRequest, "发布正文"])
      const chapters = await invoke<unknown[]>(harness, "chapter.list", {})
      expect(chapters).toEqual([])
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("applies only single or small linked material edits (linked=%s)", async (linked) => {
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    let editing = false
    let editStep = 0
    const synopsisAnchor = "追上失踪者留下的线索"
    const outlineAnchor = "林烬发现车票背面有字"
    const model = createPreciseModel({
      classifier: () => linked ? { synopsis: "rewrite", outline: "patch", draft: "write" } : { draft: "write" },
      classifyCalls,
      discussCalls,
      reply: ({ materials, context, prompt }) => {
        if (!editing) return editStep++ === 0 ? composeAll : "已核对初稿。"
        expect(prompt).toContain("只读写本轮任务所需的材料")
        expect(prompt).not.toMatch(/必交：|不得用旧细纲或旧草稿代替|<review-draft-style\/>/u)
        const replies = [
          ...(linked ? [
            toolRequest("write_synopsis"),
            toolRequest("write_synopsis", { mode: "patch", ops: [{ oldText: synopsisAnchor, newText: "记下失踪者留下的线索" }] }),
            toolRequest("write_outline"),
            toolRequest("write_outline", { mode: "patch", ops: [{ oldText: outlineAnchor, newText: "林烬抄下车票背面的字" }] }),
          ] : []),
          toolRequest("edit_draft"),
          toolRequest("edit_draft", { ops: [{ oldText: composeDraft, newText: revisedDraft }] }),
          "已更新指定内容。",
        ]
        if (linked && editStep >= 2) {
          expect(materials?.synopsisMarkdown).toBe(composeSynopsis.replace(synopsisAnchor, "记下失踪者留下的线索"))
        }
        if (linked && editStep >= 4) {
          const editedOutline = composeOutline.replace(outlineAnchor, "林烬抄下车票背面的字")
          expect(materials).toMatchObject({ outlineMarkdown: editedOutline, outlineDigest: digest(editedOutline) })
        }
        if (editStep === replies.length - 1) {
          expect(materials?.latestDraftMarkdown).toContain(revisedDraft)
          expect(context).toContain('"status":"draft_edited"')
          expect(context).not.toContain("完整构思默认一次交齐")
          synopsisConversationStreamHub.setTodos(activeProjectId, [
            { id: "old-plan", content: "上一轮未完成的事项", status: "in_progress" },
          ], Date.now(), { merge: false })
        }
        return replies[editStep++] ?? "已更新指定内容。"
      },
    })
    const harness = await openChapterHarness("Precise in-stage draft revision", { model })
    const activeProjectId = harness.projectId
    try {
      await prepareChapterPlanning(harness)
      const first = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const firstVersion = first.appendedDraft?.draftVersionId
      expect(firstVersion).toBeTruthy()
      const outlinePath = first.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const outlineBefore = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)
      const synopsisBefore = await harness.container.workspace.readMarkdown(harness.workspaceRootRef, first.session.synopsisPath)

      editing = true
      editStep = 0
      const message = linked ? "梗概只改成记下线索，细纲只改抄车票的字，草稿结尾改成他走进雨里。" : "把草稿结尾改冷一点"
      const revised = await send(harness, { message, proceedMode: "precise" })
      expect(classifyCalls).toEqual([message])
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
    const classifyCalls: string[] = []
    let editing = false
    let step = 0
    const model = createPreciseModel({
      classifyCalls,
      classifier: () => ({ draft: "write" }),
      reply: () => {
        if (!editing) return step++ === 0 ? composeAll : "已核对本章。"
        if (step++ === 0) return toolRequest("edit_draft")
        if (step === 2) return toolRequest("edit_draft", { ops: [{ oldText: composeDraft, newText: revisedDraft }] })
        return "已修订草稿结尾。"
      },
    })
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
      editing = true
      step = 0
      const edited = await send(harness, { message: "只改草稿结尾", proceedMode: "precise" })
      const editedVersion = edited.appendedDraft?.draftVersionId
      expect(editedVersion).toBeTruthy()
      expect(editedVersion).not.toBe(oldVersion)
      const editedDraft = await invoke<RevisionDraftVersion>(harness, "chapter.revision.draftVersion.read", { versionId: editedVersion })
      expect(editedDraft).toMatchObject({ body: revisedDraft, parentVersionId: oldVersion, isLatest: true })
      expect(classifyCalls).toEqual(["只改草稿结尾"])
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

  it("keeps 只讨论 as a local acknowledgment with no forced host controls and no model call", async () => {
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({ classifier: () => ({}), classifyCalls, discussCalls })
    const harness = await openChapterHarness("Precise discuss only", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, { message: "仅讨论", proceedMode: "precise", preciseAction: "discuss_only" })
      expect(discussCalls).toEqual([])
      expect(classifyCalls).toEqual([])
      const assistant = sent.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("仅讨论模式")
      expect(assistant?.choices === undefined || assistant.choices.length === 0).toBe(true)
    } finally {
      await closeHarness(harness)
    }
  })

  it("when classifier detects compose intent, offers start_compose even if a publishable draft already exists", async () => {
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      classifier: () => ({ startCompose: true }),
      classifyCalls,
      discussCalls,
      reply: () => composeAll,
    })
    const harness = await openChapterHarness("Precise AI compose offer with draft", { model })
    try {
      await prepareChapterPlanning(harness)
      const composed = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      expect(composed.appendedDraft?.draftVersionId).toBeTruthy()
      const discussCallsBefore = discussCalls.length

      const offered = await send(harness, { message: "整章重写，换成雨夜对峙开场", proceedMode: "precise" })
      expect(classifyCalls).toEqual(["整章重写，换成雨夜对峙开场"])
      expect(discussCalls).toHaveLength(discussCallsBefore)
      expect(offered.appendedDraft).toBeUndefined()
      const assistant = offered.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("已收到本章要求")
      expect(assistant?.choices?.map((choice) => choice.action)).toEqual(["start_compose", "discuss_only"])
      expect(assistant?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBe(false)
    } finally {
      await closeHarness(harness)
    }
  })

  it("when classifier detects publish intent, offers promote_draft instead of auto-publishing", async () => {
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      classifier: () => ({ publish: true }),
      classifyCalls,
      discussCalls,
      reply: () => composeAll,
    })
    const harness = await openChapterHarness("Precise AI publish offer", { model })
    try {
      await prepareChapterPlanning(harness)
      const composed = await send(harness, { message: "开始构思", proceedMode: "precise", preciseAction: "start_compose" })
      const draftVersionId = composed.appendedDraft?.draftVersionId
      expect(draftVersionId).toBeTruthy()
      const discussCallsBefore = discussCalls.length

      const offered = await send(harness, { message: "草稿可以，发布正文", proceedMode: "precise" })
      expect(classifyCalls).toEqual(["草稿可以，发布正文"])
      expect(discussCalls).toHaveLength(discussCallsBefore)
      expect(offered.appendedDraft).toBeUndefined()
      expect(await invoke<unknown[]>(harness, "chapter.list", {})).toEqual([])
      const assistant = offered.messages.filter((message) => message.role === "assistant").at(-1)
      expect(assistant?.content).toContain("要发布当前草稿")
      expect(assistant?.choices?.map((choice) => choice.action)).toEqual(["promote_draft_to_body", "discuss_only"])
      expect(assistant?.choices?.[0]).toEqual(expect.objectContaining({
        action: "promote_draft_to_body",
        publishDraftVersionId: draftVersionId,
        chapterSequence: 1,
      }))
      expect(assistant?.choices?.some((choice) => choice.action === "start_compose")).toBe(false)
    } finally {
      await closeHarness(harness)
    }
  })

  it("binds publish to the current version, rejects legacy publish in precise mode, and focuses next without writing", async () => {
    const discussCalls: DiscussCall[] = []
    const phaseCalls: PhaseCall[] = []
    let replies = 0
    const model = createPreciseModel({
      discussCalls,
      phaseCalls,
      reply: () => {
        replies += 1
        return replies === 1 ? composeAll : "第二章先对齐要求：主角下车后沿线索追查。"
      },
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

      // 普通讨论不必点选；无分类器意图时不硬挂开始构思/发布。
      const discussed = await send(harness, { message: "第二章要写他下车后沿线索追查", proceedMode: "precise" })
      expect(discussCalls.at(-1)?.authorMessage).toBe("第二章要写他下车后沿线索追查")
      // 仍处于新章要求阶段，本轮可挂载阶段规则。历史上下文只保留会话内容。
      expect(discussCalls.at(-1)?.prompt?.split(chapterRequirementsRule)).toHaveLength(2)
      expect(discussCalls.at(-1)?.context).not.toContain(chapterRequirementsRule)
      expect(discussed.proceedProgress?.stage).toBe("chapter_requirements")
      const discussedAssistant = discussed.messages.filter((message) => message.role === "assistant").at(-1)
      expect(discussedAssistant?.choices?.some((choice) => choice.action === "start_compose")).toBeFalsy()
      expect(discussedAssistant?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it("keeps the volume-cap guard after publish and never shows Start on the published chapter", async () => {
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({ discussCalls, reply: () => composeAll })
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
    const classifyCalls: string[] = []
    const discussCalls: DiscussCall[] = []
    let renameStep = 0
    const model = createPreciseModel({
      classifier: () => ({ chapterTitle: true }),
      classifyCalls,
      discussCalls,
      reply: ({ prompt }) => {
        if (prompt.includes("完整构思") || prompt.includes("一次生成并交齐")) return composeAll
        expect(prompt).toContain("rename_chapter")
        expect(prompt).toContain("直接改当前章标题")
        renameStep += 1
        if (renameStep === 1) {
          return [
            "先改章名。",
            "<tool-request>",
            "name: rename_chapter",
            "action: describe",
            "</tool-request>",
          ].join("\n")
        }
        if (renameStep === 2) {
          return [
            "正在改名。",
            "<tool-request>",
            "name: rename_chapter",
            "action: invoke",
            'arguments: {"title":"圣皇侍院的成立"}',
            "</tool-request>",
          ].join("\n")
        }
        return "已把本章标题改成「圣皇侍院的成立」。"
      },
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
        message: "标题不要叫雨夜旧站台，改成圣皇侍院的成立",
        proceedMode: "precise",
        chapterSequence: 1,
      })
      expect(classifyCalls.at(-1)).toContain("圣皇侍院的成立")
      expect(renamed.session.title).toBe("圣皇侍院的成立")
      expect(renamed.session.synopsisPath).toContain("圣皇侍院的成立")
      const chapters = await invoke<Array<{ heading: string; publishPath: string }>>(harness, "chapter.list", {})
      expect(chapters).toHaveLength(1)
      expect(chapters[0]?.heading).toContain("圣皇侍院的成立")
      expect(chapters[0]?.publishPath).toContain("圣皇侍院的成立")
      expect(renameStep).toBeGreaterThanOrEqual(3)
      expect(renamed.session.chapterSequence).toBe(1)
    } finally {
      await closeHarness(harness)
    }
  })

  it("preserves successful writes when the compose budget ends", async () => {
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      discussCalls,
      reply: () => discussCalls.length === 1 ? toolRequest("write_synopsis")
        : toolRequest("write_synopsis", { markdown: composeSynopsis }),
    })
    const harness = await openChapterHarness("Preserve writes at compose budget", { model })
    try {
      await prepareChapterPlanning(harness)
      const synopsisPath = await clearChapterPlanningMaterials(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: 2,
        noProgressGuardEnabled: false,
      })
      expect(discussCalls).toHaveLength(2)
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).toBe(composeSynopsis)
      expect(sent.messages.at(-1)?.content).toContain("预算已耗尽")
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.messages.at(-1)?.choices?.some((choice) => choice.action === "promote_draft_to_body")).toBeFalsy()
    } finally {
      await closeHarness(harness)
    }
  })

  it("limits repeated todo calls even when the model changes the list each time", async () => {
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      discussCalls,
      reply: () => `<tool-request>\nname: todo_write\naction: invoke\narguments: ${JSON.stringify({
        todos: [{ id: `todo-${discussCalls.length}`, content: `新清单 ${discussCalls.length}`, status: "in_progress" }],
      })}\n</tool-request>`,
    })
    const harness = await openChapterHarness("Limit complete compose todos", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", noProgressGuardEnabled: false,
      })
      expect(discussCalls).toHaveLength(5)
      expect(discussCalls[4]?.context).toContain("本轮待办工具已达到 3 次，调用未执行")
      const todos = sent.messages.at(-1)?.toolRuns?.filter((run) => run.name === "todo_write") ?? []
      expect(todos.filter((run) => run.status === "completed").length).toBeLessThanOrEqual(3)
    } finally {
      await closeHarness(harness)
    }
  })

  it("caps complete compose without an explicit caller budget or a grace call", async () => {
    const discussCalls: DiscussCall[] = []
    const model = createPreciseModel({
      discussCalls,
      reply: () => "<tool-request>\nname: write_synopsis\naction: describe\n</tool-request>",
    })
    const harness = await openChapterHarness("Default compose call budget", { model })
    try {
      await prepareChapterPlanning(harness)
      const sent = await send(harness, {
        message: "开始构思", proceedMode: "precise", preciseAction: "start_compose", maxModelCalls: undefined,
        noProgressGuardEnabled: false,
      })
      expect(discussCalls).toHaveLength(24)
      expect(sent.messages.at(-1)?.content).toContain("预算已耗尽")
      expect(sent.appendedDraft).toBeUndefined()
    } finally {
      await closeHarness(harness)
    }
  })

  it.each([false, true])("advances after successful write receipts (resubmitted synopsis=%s)", async (resubmitSynopsis) => {
    const discussCalls: DiscussCall[] = []
    let step = 0
    let resubmitted = false
    const shortDraft = `${composeDraft}\n\n${"雨".repeat(1_866 - composeDraft.length)}`
    const continuation = "灯".repeat(150)
    const toolBlock = (name: string, action: "describe" | "invoke", args?: object): string => [
      "<tool-request>",
      `name: ${name}`,
      `action: ${action}`,
      ...(args === undefined ? [] : [`arguments: ${JSON.stringify(args)}`]),
      "</tool-request>",
    ].join("\n")
    const model = createPreciseModel({
      discussCalls,
      reviewDraftStyle: async ({ draft }) => {
        expect(draft).toContain(`${shortDraft}\n\n${continuation}`)
        return {
          verdict: "revise", issues: ["补足林烬的动作。"],
          ops: [{ oldText: "最后上了车。", newText: "他侧身挤进车厢。" }],
          usage: { inputTokens: 7, outputTokens: 2, latencyMs: 0 },
        }
      },
      reply: ({ prompt, context }) => {
        if (!prompt.includes("完整构思")) return "先讨论方向，本轮不写入。"
        if (resubmitSynopsis && step === 2 && !resubmitted) {
          resubmitted = true
          return toolBlock("write_synopsis", "invoke", { markdown: `${composeSynopsis}\n\n林烬在车门合上前上车。` })
        }
        if (resubmitted && step === 2) expect(context).toContain("synopsis_written")
        step += 1
        if (step === 1) return ["先看写入协议。", toolBlock("write_synopsis", "describe")].join("\n")
        if (step === 2) return ["写入梗概。", toolBlock("write_synopsis", "invoke", { markdown: composeSynopsis })].join("\n")
        if (step === 3) return ["梗概成功，转细纲。", toolBlock("write_outline", "describe")].join("\n")
        if (step === 4) return ["写入细纲。", toolBlock("write_outline", "invoke", { markdown: composeOutline })].join("\n")
        if (step === 5) return ["细纲成功，转草稿。", toolBlock("write_draft", "describe")].join("\n")
        if (step === 6) return toolBlock("write_draft", "invoke", { body: shortDraft, mode: "full" })
        if (step === 7) return toolBlock("write_draft", "invoke", { body: continuation, mode: "chunk", chunkIndex: 1, done: true })
        return handoffToStyleReview("已完成构思。")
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

      // describe 不产生衔接提示；invoke 成功后紧随「系统衔接」指明下一步。
      const contextOf = (index: number): string => discussCalls[index]?.context ?? ""
      const synopsisHint = discussCalls.findIndex((call) => call.context.includes("系统衔接：本轮梗概已收到"))
      expect(synopsisHint).toBeGreaterThan(0)
      expect(contextOf(synopsisHint)).toContain("synopsis_written")
      expect(contextOf(synopsisHint - 1)).not.toContain("synopsis_written")
      const outlineHint = discussCalls.findIndex((call) => call.context.includes("outline_written"))
      expect(outlineHint).toBeGreaterThan(synopsisHint)
      expect(discussCalls).toHaveLength(resubmitSynopsis ? 9 : 8)
      const chunkContext = contextOf(discussCalls.length - 2)
      expect(chunkContext).toMatch(/draft_chunk_accepted.*chunkIndex=1.*至少 134 字/u)
      expect(chunkContext).not.toContain('"status":"draft_written"')
      expect(contextOf(discussCalls.length - 1)).toContain('"status":"draft_written"')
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
        const context = db.prepare(`
          select content_text from synopsis_discuss_context_messages
          where session_id = ? order by sequence_no
        `).all(sent.session.sessionId) as { content_text: string }[]
        const saved = context.findIndex(({ content_text }) => content_text.includes('"status":"draft_written"'))
        expect(saved).toBeGreaterThan(0)
        expect(context[saved + 1]?.content_text).toContain("系统衔接：本轮草稿已保存")
      } finally {
        db.close()
      }
    } finally {
      await closeHarness(harness)
    }
  })
})
