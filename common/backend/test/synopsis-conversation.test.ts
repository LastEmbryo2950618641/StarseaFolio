import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import Database from "better-sqlite3"

import { PROTOCOL_VERSION, type ProjectSettings } from "@starseafolio/contracts"

import {
  partitionVolumeChapterPlansBySequence,
} from "../src/application/chapters/synopsis-conversation-service.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { digest } from "../src/core/identity/digest.js"
import { assembleModelPhaseResult, parseModelPhaseResult } from "../src/infrastructure/models/deepseek/model-phase-result-assembler.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import {
  openChapterHarness,
  prepareChapterPlanning,
  prepareVolumePlanning,
  seedCommittedChapter,
  waitForTask,
  type ChapterHarness,
} from "./helpers/chapter-coordination-harness.js"
import { textFixtureModel } from "./helpers/discuss-fixture-text.js"

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

async function withHarness(run: (harness: ChapterHarness) => Promise<void>): Promise<void> {
  const harness = await openChapterHarness("Synopsis Conversation Test", {
    model: textFixtureModel(new FakeAiModelAdapter(randomUUID)),
  })
  temporaryRoots.push(harness.root)
  try {
    await prepareVolumePlanning(harness)
    await run(harness)
  } finally {
    await harness.container.close()
  }
}

async function invoke<T>(harness: ChapterHarness, method: string, payload: Record<string, unknown>): Promise<T> {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method,
    payload,
  })
  if (!response.ok) expect.fail(JSON.stringify(response.error))
  return response.data as T
}

describe("synopsis conversation", () => {
  it("persists synopsis confirmation first and keeps contextual AI alternatives without another model call", async () => {
    let calls = 0
    const alternatives = [
      { label: "先对照人物设定核验信使与主角的关系，再决定是否补设定", action: "continue_discuss" as const },
      { label: "保留剧情事件，把对白改得更直白，避免仿古腔", action: "continue_discuss" as const },
    ]
    const model: AIModelPort = {
      info: { provider: "test", model: "contextual-choices", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        calls += 1
        synopsisConversationStreamHub.setTodos(request.projectId,
          [{ id: "directions", content: "提出剧情备选方向", status: "completed" }], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "Provide contextual alternatives.", selfReview: "No workflow gate was bypassed.",
          artifact: { assistantMessage: "我会先回应你关注的人设和文风，也可以选择下面的处理方式。",
              choices: alternatives, finalSelfReview: "The alternatives follow the user's current request." },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Contextual synopsis choices", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      const outlinePath = listed.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, "")
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare(`update synopsis_conversation_sessions
          set synopsis_confirmed_at_ms = NULL, focus_kind = 'plot_synopsis' where project_id = ?`)
          .run(harness.projectId)
      } finally {
        database.close()
      }
      const sent = await invoke<{
        messages: Array<{ role: string; choices?: Array<{ label: string; action: string }> }>
        session: { synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
        message: "先别改剧情，帮我核对人设并提供更直白的笔风方案。", batchProceed: false,
      })
      expect(sent.messages.at(-1)?.choices).toEqual([
        { label: "用这份梗概写细纲", action: "confirm_synopsis" }, ...alternatives,
      ])
      expect(sent.session.synopsisConfirmedAtMs).toBeUndefined()
      expect(calls).toBe(1)
    } finally {
      await harness.container.close()
    }
  })

  it("writes the outline from a natural-language request without a fixed confirmation phrase", async () => {
    let calls = 0
    const outlineBody = "# 第一章 雨夜旧站台 剧情细纲\n\n## 章定位\n从已给正文提取事件链并补全场景。\n\n## 分场节拍\n- 旧站台：林烬发现信件并决定追查。\n\n## 信息边界\n只揭示信件内容，不揭示寄件人。\n\n## 风险与待决\n无待决。\n"
    const model: AIModelPort = {
      info: { provider: "test", model: "freeform-outline", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        calls += 1
        const planning = (request.input as { synopsisDiscuss?: {
          synopsisReady?: boolean; outlineReady?: boolean; synopsisConfirmed?: boolean
        } }).synopsisDiscuss
        expect(planning).toMatchObject({ synopsisReady: true, outlineReady: false, synopsisConfirmed: false })
        synopsisConversationStreamHub.setTodos(request.projectId,
          [{ id: "outline", content: "提取正文并补全第一章细纲", status: "completed" }], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "The synopsis exists and the user directly requested the outline.",
            selfReview: "The outline follows the user's request.",
            artifact: {
              assistantMessage: "我按你给的正文整理并补全了第一章细纲。",
              outlineBody,
              planningWriteIntent: { outline: "create" as const },
              choices: [
                { label: "核对细纲是否遗漏正文里的重要事件", action: "continue_discuss" as const },
                { label: "按当前细纲继续准备正文草稿", action: "continue_discuss" as const },
              ],
              finalSelfReview: "The outline is complete and grounded in the supplied text.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Freeform outline request", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      const outlinePath = listed.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, "")
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare(`update synopsis_conversation_sessions
          set synopsis_confirmed_at_ms = NULL, focus_kind = 'plot_synopsis' where project_id = ?`)
          .run(harness.projectId)
      } finally {
        database.close()
      }

      const sent = await invoke<{
        appendedDraft?: unknown
        session: { synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "直接提取第一章补全即可",
        batchProceed: false,
      })
      expect((await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).trimEnd()).toBe(outlineBody.trimEnd())
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.session.synopsisConfirmedAtMs).toBeUndefined()
      expect(calls).toBe(1)
    } finally {
      await harness.container.close()
    }
  })

  it.each([
    { writeOutline: false, label: "an existing outline" },
    { writeOutline: true, label: "an outline saved earlier in the same response" },
  ])("writes a draft from a natural-language request with $label", async ({ writeOutline }) => {
    const outlineBody = "# 第一章 雨夜旧站台 剧情细纲\n\n## 章定位\n主角在旧站台发现信件。\n\n## 分场节拍\n林烬从长椅下找出信件，辨认故友字迹后决定追查。\n\n## 信息边界\n只揭示信件，不揭示寄件人去向。\n\n## 风险与待决\n无待决。\n"
    let draftGuideSeen = false
    const model: AIModelPort = {
      info: { provider: "test", model: "freeform-draft", available: true, contextWindowTokens: 64_000 },
      async execute(request, options) {
        draftGuideSeen ||= options?.contextMessages?.some((message) => (
          message.content.includes("# 用户要求 + 梗概 + 细纲 → 正文草稿")
        )) === true
        synopsisConversationStreamHub.setTodos(request.projectId,
          [{ id: "draft", content: "按已写细纲生成正文草稿", status: "completed" }], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "The outline exists and the user requested a draft.",
            selfReview: "The draft follows the outline.",
            artifact: {
              assistantMessage: "我按现有细纲写好了第一章草稿。",
              ...(writeOutline ? { outlineBody } : {}),
              planningWriteIntent: writeOutline
                ? { outline: "create" as const, draft: "write" as const }
                : { draft: "write" as const },
              chapterDraftProposal: {
                base: "body" as const,
                heading: "第一章 雨夜旧站台",
                body: "雨落在旧站台的铁皮顶上。林烬在长椅下找到一封被水浸湿的信。",
              },
              choices: [
                { label: "继续按细纲补足场景", action: "continue_discuss" as const },
                { label: "核对草稿与人物设定", action: "continue_discuss" as const },
              ],
              finalSelfReview: "The draft follows the existing outline.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Freeform draft request", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      if (writeOutline) {
        const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
          projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
        })
        await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef,
          listed.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md"), "")
      }
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare(`update synopsis_conversation_sessions
          set synopsis_confirmed_at_ms = NULL, focus_kind = 'plot_synopsis' where project_id = ?`)
          .run(harness.projectId)
      } finally {
        database.close()
      }
      const sent = await invoke<{
        appendedDraft?: { draftVersionId: string }
        session: { synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: writeOutline ? "请把第一章的细纲和正文草稿都补齐" : "请照这个细纲写出第一章正文草稿",
        batchProceed: false,
      })
      expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
      // Discussion exposes the writing skill for explicit loading, without injecting the formal draft guide.
      expect(draftGuideSeen).toBe(false)
      expect(sent.session.synopsisConfirmedAtMs).toBeUndefined()
    } finally {
      await harness.container.close()
    }
  })

  it.each([
    { name: "empty synopsis", synopsis: "", outline: "", proposeOutline: true },
    { name: "heading-only synopsis", synopsis: "# 第一章 雨夜旧站台 剧情梗概\n", outline: "", proposeOutline: true },
    { name: "heading-only outline", synopsis: undefined, outline: "# 第一章 雨夜旧站台 剧情细纲\n", proposeOutline: false },
  ])("keeps the content prerequisite gate for $name", async (scenario) => {
    const model: AIModelPort = {
      info: { provider: "test", model: "missing-prerequisite", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        synopsisConversationStreamHub.setTodos(request.projectId,
          [{ id: "check", content: "核对当前章节材料", status: "completed" }], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "Exercise the application's prerequisite checks.", selfReview: "Prerequisites need checking.",
            artifact: {
              assistantMessage: "已核对当前章节材料。",
              planningWriteIntent: scenario.proposeOutline
                ? { outline: "create" as const, draft: "write" as const }
                : { draft: "write" as const },
              ...(scenario.proposeOutline ? { outlineBody: "# 剧情细纲\n\n林烬在旧站台发现故友留下的信。\n" } : {}),
              chapterDraftProposal: { base: "body" as const, heading: "第一章 雨夜旧站台", body: "这份草稿不能越过前置内容门禁。" },
              choices: [
                { label: "先补齐缺少的章节材料", action: "continue_discuss" as const },
                { label: "核对已有设定后再继续", action: "continue_discuss" as const },
              ],
              finalSelfReview: "The application must reject writes with missing prerequisites.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness(`Prerequisite: ${scenario.name}`, { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      const synopsisPath = listed.session.synopsisPath
      const outlinePath = synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      if (scenario.synopsis !== undefined) {
        await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, synopsisPath, scenario.synopsis)
      }
      await harness.container.workspace.saveSynopsisMarkdown(harness.workspaceRootRef, outlinePath, scenario.outline)
      const sent = await invoke<{ appendedDraft?: unknown }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
        message: "我想继续，请根据当前材料处理。", batchProceed: false,
      })
      expect(await harness.container.workspace.readMarkdown(harness.workspaceRootRef, outlinePath)).toBe(scenario.outline)
      expect(sent.appendedDraft).toBeUndefined()
    } finally {
      await harness.container.close()
    }
  })

  it("defers later chapter plans during ordinary batch progression", () => {
    const plans = [1, 3, 4].map((chapterSequence) => ({
      chapterSequence,
      synopsisBody: `第${chapterSequence}章梗概`,
      outlineBody: `第${chapterSequence}章细纲`,
    }))

    const result = partitionVolumeChapterPlansBySequence(plans, 1, false)

    expect(result.allowed.map((plan) => plan.chapterSequence)).toEqual([1])
    expect(result.deferred.map((plan) => plan.chapterSequence)).toEqual([3, 4])
  })

  it("allows multiple chapter plans only for an explicit whole-volume request", () => {
    const plans = [1, 3, 4].map((chapterSequence) => ({
      chapterSequence,
      synopsisBody: `第${chapterSequence}章梗概`,
      outlineBody: `第${chapterSequence}章细纲`,
    }))

    const result = partitionVolumeChapterPlansBySequence(plans, 1, true)

    expect(result.allowed).toEqual(plans)
    expect(result.deferred).toEqual([])
  })

  it("starts a session and creates synopsis placeholder markdown", async () => {
    await withHarness(async (harness) => {
      const started = await invoke<{ session: { synopsisPath: string; chapterSequence: number }; messages: unknown[] }>(
        harness,
        "synopsis.conversation.start",
        {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          title: "雾港站的末班车",
        },
      )
      expect(started.messages).toEqual([])
      expect(started.session.synopsisPath).toContain("[剧情梗概].md")
      const file = readFileSync(join(harness.workspaceRootRef, started.session.synopsisPath), "utf8")
      expect(file).toContain("剧情梗概")
    })
  })

  it("tracks synopsis and outline content state independently of file existence", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      const started = await invoke<{
        session: {
          sessionId: string
          synopsisPath: string
          synopsisContentState: string
          outlineContentState: string
          draftContentState: string
        }
      }>(harness, "synopsis.conversation.start", { ...base, title: "状态测试" })
      expect(started.session.synopsisContentState).toBe("empty")
      expect(started.session.outlineContentState).toBe("empty")
      expect(started.session.draftContentState).toBe("empty")

      await invoke(harness, "workspace.save", {
        ...base,
        relativePath: started.session.synopsisPath,
        content: "# 第一章 状态测试 剧情梗概\n\n主角在雨夜做出关键选择。\n",
      })
      const outlinePath = started.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await invoke(harness, "workspace.save", {
        ...base,
        relativePath: outlinePath,
        content: "# 第一章 状态测试 剧情细纲\n\n## 分场\n- 主角在雨夜做出选择。\n",
      })

      const listed = await invoke<{
        session: {
          synopsisContentState: string
          outlineContentState: string
          draftContentState: string
        }
      }>(harness, "synopsis.conversation.list", base)
      expect(listed.session.synopsisContentState).toBe("manual_modified")
      expect(listed.session.outlineContentState).toBe("manual_modified")
      expect(listed.session.draftContentState).toBe("empty")
    })
  })

  it("does not write an outline when the synopsis is still only a placeholder", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.start", {
        ...base,
        title: "待命名",
      })

      const sent = await invoke<{
        session: { synopsisPath: string; synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "用这份梗概写细纲",
        proceedMode: "single",
      })

      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(sent.session.synopsisConfirmedAtMs).toBeUndefined()
      expect(existsSync(join(harness.workspaceRootRef, outlinePath))).toBe(false)
    })
  })

  it("retries a body-writing response that claims success but omits the draft proposal", async () => {
    let finalDiscussResponses = 0
    const model: AIModelPort = {
      info: { provider: "test", model: "scripted", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "draft-body", content: "生成正文草稿", status: "completed" },
          { id: "verify-draft", content: "核对草稿已入库", status: "completed" },
        ], Date.now())
        const artifact: Record<string, unknown> = finalDiscussResponses === 0
          ? {
              assistantMessage: "正文已经完成并写入草稿。",
              planningWriteIntent: { draft: "write" as const },
              finalSelfReview: "The response omitted the required structured draft.",
            }
          : {
              assistantMessage: "已生成本章正文草稿。",
              planningWriteIntent: { draft: "write" as const },
              finalSelfReview: "The complete chapter draft is included in the structured proposal.",
              chapterDraftProposal: {
                base: "body",
                heading: "第一章 雨夜旧站台",
                body: "雨夜里，旧站台的灯忽然亮起。林烬停下脚步，听见站台另一端传来急促的敲击声。",
              },
            }
        finalDiscussResponses += 1
        return {
          result: {
            schemaVersion: 1,
            envelopeId: request.envelopeId,
            contextId: request.contextId,
            phase: request.phase,
            outcome: "continue",
            artifact,
            requestedReads: [],
            citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [],
            decisionRecordIds: [],
            unresolvedDependencies: [],
            reason: "Scripted response for the draft proposal recovery regression.",
            selfReview: "The response follows the synopsis discussion contract.",
          },
          usage: { inputTokens: 100, outputTokens: 100, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Missing Draft Proposal Recovery", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      const base = { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef }
      await prepareChapterPlanning(harness)
      const sent = await invoke<{
        appendedDraft?: { revisionTaskId: string; draftVersionId: string }
        session: { chapterSequence: number; draftContentState: string }
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "按细纲写正文草稿",
        proceedMode: "single",
      })
      expect(finalDiscussResponses).toBeGreaterThanOrEqual(2)
      expect(sent.appendedDraft?.revisionTaskId).toBeTruthy()
      expect(sent.appendedDraft?.draftVersionId).toBeTruthy()
      expect(sent.session.draftContentState).toBe("ai_written")

      const listed = await invoke<Array<{ revisionTaskId: string }>>(
        harness,
        "chapter.draft.list",
        base,
      )
      expect(listed.some((draft) => draft.revisionTaskId === sent.appendedDraft?.revisionTaskId)).toBe(true)
    } finally {
      await harness.container.close()
    }
  }, 30_000)

  it("reports that no draft was saved when the one proposal retry also fails", async () => {
    let calls = 0
    const model: AIModelPort = {
      info: { provider: "test", model: "scripted", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        calls += 1
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "draft-body", content: "生成正文草稿", status: "completed" },
          { id: "verify-draft", content: "核对草稿入库", status: "completed" },
        ], Date.now())
        return {
          result: {
            schemaVersion: 1,
            envelopeId: request.envelopeId,
            contextId: request.contextId,
            phase: request.phase,
            outcome: "continue",
            artifact: {
              assistantMessage: "正文已经完成并写入草稿。",
              planningWriteIntent: { draft: "write" as const },
              finalSelfReview: "This response deliberately omits the structured proposal.",
            },
            requestedReads: [],
            citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [],
            decisionRecordIds: [],
            unresolvedDependencies: [],
            reason: "Scripted missing-proposal response.",
            selfReview: "Valid discussion artifact without the requested draft proposal.",
          },
          usage: { inputTokens: 100, outputTokens: 100, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Missing Draft Proposal Notice", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      const base = { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef }
      await prepareChapterPlanning(harness)
      const sent = await invoke<{
        appendedDraft?: unknown
        session: { draftContentState: string }
        messages: Array<{ role: string; content: string }>
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "按细纲写正文草稿",
        proceedMode: "single",
      })

      // One bounded draft-proposal retry in text mode; the retired JSON choices repair no longer adds a call.
      expect(calls).toBe(2)
      expect(sent.appendedDraft).toBeUndefined()
      expect(sent.session.draftContentState).toBe("empty")
      expect(sent.messages.at(-1)?.content).toContain("正文没有写入草稿版本")
    } finally {
      await harness.container.close()
    }
  }, 30_000)

  it("retries an explicit synopsis write when the model only claims it was saved", async () => {
    let calls = 0
    const model: AIModelPort = {
      info: { provider: "test", model: "scripted", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        calls += 1
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "write-synopsis", content: "写入本章梗概", status: "completed" },
          { id: "verify-synopsis", content: "确认梗概已保存", status: "completed" },
        ], Date.now())
        const artifact = calls === 1
          ? {
              assistantMessage: "第一章剧情梗概已经写入。",
              planningWriteIntent: { synopsis: "create" as const },
              finalSelfReview: "The response deliberately omits synopsisBody.",
            }
          : {
              assistantMessage: "已写入第一章剧情梗概。",
              planningWriteIntent: { synopsis: "create" as const },
              finalSelfReview: "A complete synopsis is included in synopsisBody.",
              chapterTitle: "断电的第一夜",
              synopsisBody: "# 第一章 断电的第一夜 剧情梗概\n\n停电后，林序留守药房，收到妹妹被困医院的短信；他必须在离开前安排可信的人接管药品，否则药品会失守。",
            }
        return {
          result: {
            schemaVersion: 1,
            envelopeId: request.envelopeId,
            contextId: request.contextId,
            phase: request.phase,
            outcome: "continue",
            artifact,
            requestedReads: [],
            citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [],
            decisionRecordIds: [],
            unresolvedDependencies: [],
            reason: "Scripted synopsis artifact response.",
            selfReview: "Valid synopsis discussion result.",
          },
          usage: { inputTokens: 100, outputTokens: 100, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Missing Synopsis Artifact Recovery", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      const base = { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef }
      await prepareVolumePlanning(harness)
      const sent = await invoke<{
        session: { synopsisPath: string; synopsisContentState: string }
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "先完成剧情梗概",
        batchProceed: false,
      })

      // First claim triggers one repair; the second call carries the tagged synopsis.
      expect(calls).toBe(2)
      expect(sent.session.synopsisContentState).toBe("ai_written")
      expect(readFileSync(join(harness.workspaceRootRef, sent.session.synopsisPath), "utf8"))
        .toContain("停电后，林序留守药房")
    } finally {
      await harness.container.close()
    }
  }, 30_000)

  it("retries an explicit outline write when the model only claims it was saved", async () => {
    let calls = 0
    const model: AIModelPort = {
      info: { provider: "test", model: "scripted", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        calls += 1
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "write-outline", content: "写入本章剧情细纲", status: "completed" },
          { id: "verify-outline", content: "核对细纲已保存", status: "completed" },
        ], Date.now())
        const artifact = calls === 1
          ? {
              assistantMessage: "第一章细纲已经写入。",
              planningWriteIntent: { outline: "create" as const },
              finalSelfReview: "The response deliberately omits outlineBody.",
            }
          : {
              assistantMessage: "已写入第一章剧情细纲。",
              planningWriteIntent: { outline: "create" as const },
              finalSelfReview: "A complete outline is included in outlineBody.",
              outlineBody: "# 第一章 断电的第一夜 剧情细纲\n\n## 章定位\n林序必须决定是否离开药房救妹妹。\n\n## 分场\n1. 停电后收到求救短信。\n2. 安排药房交接并冒雨出发。\n",
            }
        return {
          result: {
            schemaVersion: 1,
            envelopeId: request.envelopeId,
            contextId: request.contextId,
            phase: request.phase,
            outcome: "continue",
            artifact,
            requestedReads: [],
            citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [],
            decisionRecordIds: [],
            unresolvedDependencies: [],
            reason: "Scripted outline artifact response.",
            selfReview: "Valid outline discussion result.",
          },
          usage: { inputTokens: 100, outputTokens: 100, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Missing Outline Artifact Recovery", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      const base = { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef }
      await prepareVolumePlanning(harness)
      const started = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.start", base)
      const synopsis = "# 第一章 断电的第一夜 剧情梗概\n\n停电后，林序收到妹妹被困医院的短信，必须安排药房交接后赶去救援。\n"
      await invoke(harness, "workspace.save", {
        ...base,
        relativePath: started.session.synopsisPath,
        content: synopsis,
      })
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare(`
          update synopsis_conversation_sessions
          set synopsis_confirmed_at_ms = ?, last_agent_digest = ?
          where project_id = ? and chapter_sequence = 1
        `).run(Date.now(), digest(synopsis), harness.projectId)
      } finally {
        database.close()
      }

      const sent = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "用这份梗概写细纲",
        proceedMode: "single",
      })

      expect(calls).toBe(2)
      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(readFileSync(join(harness.workspaceRootRef, outlinePath), "utf8")).toContain("药房交接并冒雨出发")
    } finally {
      await harness.container.close()
    }
  }, 30_000)

  it("clears a stale synopsis confirmation before allowing outline writes", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", { ...base, title: "待命名" })
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare(`
          update synopsis_conversation_sessions
          set synopsis_confirmed_at_ms = ?
          where project_id = ? and chapter_sequence = 1
        `).run(Date.now(), harness.projectId)
      } finally {
        database.close()
      }

      const sent = await invoke<{
        session: { synopsisPath: string; synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "用这份梗概写细纲",
        proceedMode: "single",
      })

      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      expect(sent.session.synopsisConfirmedAtMs).toBeUndefined()
      expect(existsSync(join(harness.workspaceRootRef, outlinePath))).toBe(false)
    })
  })

  it("persists messages and renames synopsis file when agent sets chapter title", async () => {
    await withHarness(async (harness) => {
      await invoke(harness, "synopsis.conversation.start", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      })
      const sent = await invoke<{
        session: { synopsisPath: string; title: string }
        messages: Array<{ role: string; content: string; choices?: unknown[] }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "这一章从雨夜站台开始",
        proceedMode: "single",
      })
      expect(sent.session.synopsisPath).toBe("章节正文/第一卷 待命名/第一章 世界种子 [剧情梗概].md")
      expect(sent.session.title).toBe("世界种子")
      expect(sent.messages.filter((message) => message.role === "assistant")).toHaveLength(1)
      const file = readFileSync(join(harness.workspaceRootRef, sent.session.synopsisPath), "utf8")
      expect(file).toContain("雨夜站台")
    })
  })

  it("persists messages and overwrites synopsis file on send", async () => {
    await withHarness(async (harness) => {
      await invoke(harness, "synopsis.conversation.start", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        title: "开端",
      })
      const sent = await invoke<{
        session: { synopsisPath: string }
        messages: Array<{ role: string; content: string; choices?: unknown[] }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "这一章从雨夜站台开始",
        proceedMode: "single",
      })
      expect(sent.messages.filter((message) => message.role === "user")).toHaveLength(1)
      expect(sent.messages.filter((message) => message.role === "assistant")).toHaveLength(1)
      expect(sent.messages[1]?.choices?.length ?? 0).toBeGreaterThan(0)
      const file = readFileSync(join(harness.workspaceRootRef, sent.session.synopsisPath), "utf8")
      expect(file).toContain("雨夜站台")
    })
  })

  it("overwrites a hand-edited synopsis when the user explicitly requests a rewrite", async () => {
    const rewrittenSynopsis = "# 第一章 雨夜旧站台 剧情梗概\n\n我刚补充的主线覆盖旧梗概。本章按新的安排展开。\n"
    const model: AIModelPort = {
      info: { provider: "test", model: "explicit-synopsis-rewrite", available: true, contextWindowTokens: 64_000 },
      classifyDiscussTurn() {
        // Include restage so the host does not expand a synopsis rewrite into a full compose.
        return Promise.resolve({
          scope: { synopsis: "rewrite" as const, restage: true as const },
          usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 },
        })
      },
      async execute(request) {
        const planning = (request.input as { synopsisDiscuss?: { userEditedSinceAgent?: boolean } }).synopsisDiscuss
        expect(planning?.userEditedSinceAgent).toBe(true)
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "The user explicitly requested a complete synopsis rewrite.",
            selfReview: "The current hand-edited synopsis was treated as the starting point and replaced as requested.",
            artifact: {
              assistantMessage: "我已按你本轮补充的内容重写剧情梗概。",
              synopsisBody: rewrittenSynopsis,
              planningWriteIntent: { synopsis: "rewrite" as const },
              choices: [{ label: "用这份梗概写细纲", action: "confirm_synopsis" as const }],
              finalSelfReview: "The complete synopsis was rewritten as requested.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Explicit synopsis rewrite", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      const handEditedSynopsis = `${rewrittenSynopsis.replace("旧梗概", "用户手改旧版")}`
      await harness.container.workspace.saveSynopsisMarkdown(
        harness.workspaceRootRef,
        listed.session.synopsisPath,
        handEditedSynopsis,
      )

      const sent = await invoke<{
        messages: Array<{ role: string; content: string }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "使用这个重新写第一章的梗概",
        proceedMode: "single",
      })

      expect((await harness.container.workspace.readMarkdown(
        harness.workspaceRootRef,
        listed.session.synopsisPath,
      )).trimEnd()).toBe(rewrittenSynopsis.trimEnd())
      expect(sent.messages.at(-1)?.content).not.toContain("若要以我这版为准")
    } finally {
      await harness.container.close()
    }
  })

  it("rewinds proceed stage to synopsis when rewriting synopsis over existing outline", async () => {
    const rewrittenSynopsis = "# 第一章 雨夜旧站台 剧情梗概\n\n按合同重写：整理势力、威慑配合、统筹成册、统治落地、海外反应。\n"
    let modelCalls = 0
    let lastPhase = ""
    const model: AIModelPort = {
      info: { provider: "test", model: "synopsis-rewrite-restage", available: true, contextWindowTokens: 64_000 },
      classifyDiscussTurn() {
        // Include restage so the host does not expand a synopsis rewrite into a full compose.
        return Promise.resolve({
          scope: { synopsis: "rewrite" as const, restage: true as const },
          usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0 },
        })
      },
      async execute(request) {
        modelCalls += 1
        lastPhase = request.phase
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "rewrite", content: "重写梗概", status: "completed" },
        ], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "Rewrite synopsis and demote downstream materials.",
            selfReview: "planningWriteIntent.synopsis=rewrite triggers host restage.",
            artifact: {
              assistantMessage: "已按你的要求重写梗概，并清掉下游细纲与草稿表面。",
              synopsisBody: rewrittenSynopsis,
              planningWriteIntent: { synopsis: "rewrite" as const },
              choices: [{ label: "用这份梗概写细纲", action: "confirm_synopsis" as const }],
              finalSelfReview: "Synopsis rewrite restaged the chapter.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Synopsis rewrite restages stage bar", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      const outlinePath = listed.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.saveSynopsisMarkdown(
        harness.workspaceRootRef,
        outlinePath,
        "# 第一章 雨夜旧站台 剧情细纲\n\n## 章定位\n旧细纲。\n\n## 分场节拍\n旧场。\n\n## 信息边界\n无。\n\n## 风险与待决\n无。\n",
      )
      const before = await invoke<{ proceedProgress?: { stage: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      expect(before.proceedProgress?.stage).toBe("outline_discuss")

      const sent = await invoke<{
        proceedProgress?: { stage: string }
        messages: Array<{ role: string; content: string }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "使用这个重新写第一章的梗概",
        proceedMode: "single",
      })

      const assistant = sent.messages.at(-1)?.content ?? ""
      expect(modelCalls, `phase=${lastPhase}`).toBeGreaterThan(0)
      expect(await harness.container.workspace.readMarkdown(
        harness.workspaceRootRef,
        listed.session.synopsisPath,
      )).toContain("按合同重写")
      expect(assistant, `assistant was: ${assistant}`).toMatch(/回退到梗概/)
      expect(existsSync(join(harness.workspaceRootRef, outlinePath)), `outline still at ${outlinePath}`).toBe(false)
      expect(sent.proceedProgress?.stage).toBe("synopsis_discuss")
    } finally {
      await harness.container.close()
    }
  }, 20_000)

  it("advances proceed stage to outline after outline materials are written", async () => {
    const outlineBody = "# 第一章 雨夜旧站台 剧情细纲\n\n## 章定位\n新细纲。\n\n## 分场节拍\n新场。\n\n## 信息边界\n无。\n\n## 风险与待决\n无。\n"
    const model: AIModelPort = {
      info: { provider: "test", model: "outline-stage-advance", available: true, contextWindowTokens: 64_000 },
      async execute(request) {
        synopsisConversationStreamHub.setTodos(request.projectId, [
          { id: "outline", content: "写入细纲", status: "completed" },
        ], Date.now())
        return {
          result: {
            schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId, phase: request.phase,
            outcome: "continue", requestedReads: [], citedReadIds: [...request.committedReadIds],
            producedArtifactIds: [], decisionRecordIds: [], unresolvedDependencies: [],
            reason: "Write outline and advance stage bar.",
            selfReview: "Outline ingest moves proceed current to outline_discuss.",
            artifact: {
              assistantMessage: "已写入细纲。",
              outlineBody,
              planningWriteIntent: { outline: "create" as const },
              choices: [{ label: "按细纲写正文", action: "continue_discuss" as const }],
              finalSelfReview: "Outline written.",
            },
          },
          usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0, modelCalls: 1 },
        }
      },
    }
    const harness = await openChapterHarness("Outline advances stage bar", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      await prepareChapterPlanning(harness)
      const listed = await invoke<{ session: { synopsisPath: string } }>(
        harness, "synopsis.conversation.list", {
          projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
        },
      )
      const outlinePath = listed.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.removeSynopsisMarkdown(harness.workspaceRootRef, outlinePath)
      const before = await invoke<{ proceedProgress?: { stage: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      expect(before.proceedProgress?.stage).toBe("synopsis_discuss")

      const sent = await invoke<{ proceedProgress?: { stage: string } }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "用这份梗概写细纲",
        proceedMode: "single",
      })
      expect(sent.proceedProgress?.stage).toBe("outline_discuss")
      const after = await invoke<{ proceedProgress?: { stage: string } }>(harness, "synopsis.conversation.list", {
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef,
      })
      expect(after.proceedProgress?.stage).toBe("outline_discuss")
    } finally {
      await harness.container.close()
    }
  }, 20_000)

  it("refreshChoices appends hidden context and merges new chips onto the visible message", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", base)
      const sent = await invoke<{
        messages: Array<{
          messageId: string
          role: string
          hidden?: boolean
          choices?: Array<{ label: string }>
        }>
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "这一章从雨夜站台开始",
        proceedMode: "single",
      })
      const visibleAssistant = sent.messages.find((message) => message.role === "assistant" && message.hidden !== true)
      expect(visibleAssistant?.choices?.length ?? 0).toBeGreaterThan(0)
      const beforeLabels = new Set((visibleAssistant?.choices ?? []).map((choice) => choice.label))
      const refreshed = await invoke<{
        messages: Array<{
          messageId: string
          role: string
          hidden?: boolean
          choices?: Array<{ label: string }>
        }>
      }>(harness, "synopsis.conversation.refreshChoices", {
        ...base,
        messageId: visibleAssistant!.messageId,
      })
      const hidden = refreshed.messages.filter((message) => message.hidden === true)
      expect(hidden.length).toBeGreaterThanOrEqual(2)
      expect(hidden.some((message) => message.role === "user")).toBe(true)
      expect(hidden.some((message) => message.role === "assistant")).toBe(true)
      const updated = refreshed.messages.find((message) => message.messageId === visibleAssistant!.messageId)
      expect((updated?.choices?.length ?? 0)).toBeGreaterThanOrEqual(beforeLabels.size)
      const visibleCount = refreshed.messages.filter((message) => message.hidden !== true).length
      expect(visibleCount).toBe(2)
    })
  })

  it("persists agent goal proposals from synopsis send without applying them", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      const settings = await invoke<ProjectSettings>(harness, "project.settings.read", base)
      await invoke(harness, "project.settings.save", {
        ...base,
        settings: {
          ...settings,
          creationDesk: { ...settings.creationDesk, autoApproveGoalProposals: false },
        },
      })
      await invoke(harness, "synopsis.conversation.start", base)
      const created = await invoke<{ goals: Array<{ goalId: string }> }>(harness, "deduction.goals.create", {
        ...base,
        content: "林序查清雾港站夜班名单来源",
      })
      const goalId = created.goals[0]!.goalId
      const sent = await invoke<{
        pendingProposals?: Array<{ kind: string; payload: { kind: string; goalId?: string } }>
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "这一章从雨夜站台开始，林序要拿到登记簿",
        proceedMode: "single",
      })
      expect(sent.pendingProposals?.length ?? 0).toBeGreaterThan(0)
      expect(sent.pendingProposals?.[0]?.kind).toBe("set_chapter_progress")
      expect(sent.pendingProposals?.[0]?.payload.goalId).toBe(goalId)

      const snapshot = await invoke<{
        goals: unknown[]
        progress: unknown[]
        pendingProposals: unknown[]
      }>(harness, "deduction.goals.list", base)
      expect(snapshot.goals).toHaveLength(1)
      expect(snapshot.progress).toHaveLength(0)
      expect(snapshot.pendingProposals.length).toBeGreaterThan(0)
    })
  })

  it("resolves turn input from synopsis file before conversation", async () => {
    await withHarness(async (harness) => {
      const started = await invoke<{ session: { sessionId: string; synopsisPath: string } }>(
        harness,
        "synopsis.conversation.start",
        { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef },
      )
      await invoke(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "先讨论一下",
      })
      const resolved = await invoke<{
        userInput: string
        source: string
        deductionGoalBundle?: { activeGoals: unknown[] }
        reconcile?: { warnings: unknown[]; blocking: unknown[] }
      }>(
        harness,
        "synopsis.conversation.resolveTurnInput",
        {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          sessionId: started.session.sessionId,
        },
      )
      expect(resolved.source).toBe("synopsis_file")
      expect(resolved.userInput.length).toBeGreaterThan(0)
      expect(resolved.deductionGoalBundle).toBeDefined()
      expect(resolved.reconcile).toBeDefined()
    })
  })

  it("lets a draft started from the chapter button look up earlier user messages on demand", async () => {
    const original = "让失踪多年的姐姐在这一章寄来第一封信。"
    const fake = new FakeAiModelAdapter(randomUUID)
    let draftRounds = 0
    const model: AIModelPort = {
      info: fake.info,
      compressContext: (input) => fake.compressContext(input),
      async execute(request, options) {
        const baseline = await fake.execute(request, options)
        if (request.phase === "synopsis_discuss") {
          synopsisConversationStreamHub.setTodos(request.projectId,
            [{ id: "discuss", content: "记录本章讨论", status: "completed" }], Date.now())
          return {
            ...baseline,
            contextExchange: undefined,
            result: {
              ...baseline.result, outcome: "continue", requestedReads: [],
              artifact: { assistantMessage: "已记录这条要求。", finalSelfReview: "本轮只讨论。" },
            },
          }
        }
        if (request.phase !== "draft") return baseline
        expect(JSON.stringify(request.input)).not.toContain(original)
        const context = options?.contextMessages ?? []
        const results = context.flatMap((message) => {
          try {
            const payload = JSON.parse(message.content)
            return payload.source === "conversation_archive" ? [payload] : []
          } catch { return [] }
        })
        draftRounds += 1
        if (draftRounds === 1) {
          expect(context.map((message) => message.content).join("\n")).not.toContain(original)
          expect(options?.phasePrompt?.text).toContain("query.conversationArchive")
        }
        if (draftRounds === 3) {
          expect(results.at(-1).result).toMatchObject({ role: "user", content: original })
          return baseline
        }
        const conversationArchive = draftRounds === 1
          ? { operation: "search" as const, role: "user" as const, query: "第一封信" }
          : { operation: "read" as const, messageId: results.at(-1).result.matches[0].messageId }
        return {
          result: assembleModelPhaseResult(parseModelPhaseResult({
            outcome: "request_read",
            requestedReads: [{
              reason: "查阅本章的历史要求", expectedEvidence: "用户发言",
              query: { conversationArchive },
            }],
            reason: "核对旧要求",
            selfReview: "需要读回会话原文",
          }, request.phase), request),
          usage: baseline.usage,
        }
      },
    }
    const harness = await openChapterHarness("Read the archive from a chapter draft", { model: textFixtureModel(model) })
    temporaryRoots.push(harness.root)
    try {
      const base = { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef }
      await invoke(harness, "synopsis.conversation.start", base)
      await invoke(harness, "synopsis.conversation.send", { ...base, message: original })
      await prepareChapterPlanning(harness)
      const started = await invoke<{ taskId: string }>(harness, "synopsis.conversation.beginTurn", {
        ...base, acknowledgeWarnings: true,
      })
      await waitForTask(harness.facade, started.taskId)
      expect(draftRounds).toBe(3)
    } finally {
      await harness.container.close()
    }
  })

  it("beginTurn starts a draft turn without locking planned progress", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", base)
      await invoke(harness, "synopsis.conversation.send", {
        ...base,
        message: "雨夜站台，林序追查名单",
      })
      const created = await invoke<{ goals: Array<{ goalId: string }> }>(harness, "deduction.goals.create", {
        ...base,
        content: "林序查清雾港站夜班名单来源",
      })
      const goalId = created.goals[0]!.goalId
      await invoke(harness, "deduction.goals.progress.set", {
        ...base,
        goalId,
        chapterSequence: 1,
        summary: "获得登记簿副本",
        status: "planned",
      })
      await prepareChapterPlanning(harness)

      const begun = await invoke<{ taskId: string }>(harness, "synopsis.conversation.beginTurn", {
        ...base,
        acknowledgeWarnings: true,
      })
      expect(begun.taskId).toMatch(/^[0-9a-f-]{36}$/iu)

      const snapshot = await invoke<{
        progress: Array<{ goalId: string; lockedAtMs?: number; summary: string; status: string }>
      }>(harness, "deduction.goals.list", base)
      const planned = snapshot.progress.find((item) => item.goalId === goalId)
      expect(planned?.summary).toBe("获得登记簿副本")
      expect(planned?.status).toBe("planned")
      expect(planned?.lockedAtMs).toBeUndefined()

      await waitForTask(harness.facade, begun.taskId)
      const completed = await invoke<typeof snapshot>(harness, "deduction.goals.list", base)
      expect(completed.progress.find((item) => item.goalId === goalId)).toEqual(planned)
      expect(await invoke(harness, "chapter.list", base)).toEqual([])
    })
  })

  it("updates unlocked planned progress as the user after a draft turn completes", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", base)
      await invoke(harness, "synopsis.conversation.send", {
        ...base,
        message: "雨夜站台，林序追查名单",
      })
      const created = await invoke<{ goals: Array<{ goalId: string }> }>(harness, "deduction.goals.create", {
        ...base,
        content: "林序查清雾港站夜班名单来源",
      })
      const goalId = created.goals[0]!.goalId
      await invoke(harness, "deduction.goals.progress.set", {
        ...base,
        goalId,
        chapterSequence: 1,
        summary: "获得登记簿副本",
        status: "planned",
      })
      await prepareChapterPlanning(harness)

      const begun = await invoke<{ taskId: string }>(harness, "synopsis.conversation.beginTurn", {
        ...base,
        acknowledgeWarnings: true,
      })
      await waitForTask(harness.facade, begun.taskId)

      const reviewed = await invoke<{
        progress: Array<{ goalId: string; status: string; source: string; lockedAtMs?: number }>
      }>(harness, "deduction.goals.progress.set", {
        ...base,
        goalId,
        chapterSequence: 1,
        summary: "获得登记簿副本",
        status: "achieved",
      })
      const current = reviewed.progress.find((item) => item.goalId === goalId && item.status !== "superseded")
      expect(current?.status).toBe("achieved")
      expect(current?.source).toBe("user")
      expect(current?.lockedAtMs).toBeUndefined()
    })
  })

  it("beginTurn blocks when synopsis clearly conflicts with locked goal progress", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", {
        ...base,
        title: "无关天气",
      })
      // Overwrite synopsis with content that shares no tokens with the goal constraint.
      const listed = await invoke<{ session: { synopsisPath: string } }>(harness, "synopsis.conversation.list", base)
      await invoke(harness, "workspace.save", {
        ...base,
        relativePath: listed.session.synopsisPath,
        content: "# 第一章 无关天气 剧情梗概\n\n只写晴空与海鸥，完全不提人物行动。\n",
      })
      const created = await invoke<{ goals: Array<{ goalId: string }> }>(harness, "deduction.goals.create", {
        ...base,
        content: "林序查清雾港站夜班名单来源",
      })
      await invoke(harness, "deduction.goals.progress.set", {
        ...base,
        goalId: created.goals[0]!.goalId,
        chapterSequence: 1,
        summary: "禁止出现名单追查",
        status: "planned",
      })

      const response = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "synopsis.conversation.beginTurn",
        payload: base,
      })
      expect(response.ok).toBe(false)
      if (response.ok) return
      expect(response.error.message).toContain("冲突")
    })
  })

  it("batch_chapter automation auto-confirms synopsis and allows outline in the same turn", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      await invoke(harness, "synopsis.conversation.start", {
        ...base,
        title: "批量开端",
      })
      const sent = await invoke<{
        session: { synopsisPath: string; synopsisConfirmedAtMs?: number }
      }>(harness, "synopsis.conversation.send", {
        ...base,
        message: "【批量推演】请完成本章梗概与细纲",
        automation: "batch_chapter",
      })
      expect(sent.session.synopsisConfirmedAtMs).toBeTypeOf("number")
      const outlinePath = sent.session.synopsisPath.replace("[剧情梗概].md", "[剧情细纲].md")
      const outline = readFileSync(join(harness.workspaceRootRef, outlinePath), "utf8")
      expect(outline.length).toBeGreaterThan(40)
      expect(outline).toContain("剧情细纲")
    })
  })

  it("beginTurn blocks incomplete foreshadow schedules when requireCompleteHookSchedules is on", async () => {
    await withHarness(async (harness) => {
      const base = {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      }
      const settings = await invoke<ProjectSettings>(harness, "project.settings.read", base)
      await invoke(harness, "project.settings.save", {
        ...base,
        settings: {
          ...settings,
          creationDesk: { ...settings.creationDesk, requireCompleteHookSchedules: false },
        },
      })
      await invoke(harness, "synopsis.conversation.start", {
        ...base,
        title: "码头对峙",
      })
      const created = await invoke<{ goals: Array<{ goalId: string }> }>(harness, "deduction.goals.create", {
        ...base,
        content: "雨夜信使未归",
        narrativeKind: "foreshadow",
        scale: "long",
        plantChapterSequence: 1,
      })
      await invoke(harness, "project.settings.save", {
        ...base,
        settings: {
          ...settings,
          creationDesk: { ...settings.creationDesk, requireCompleteHookSchedules: true },
        },
      })
      await prepareChapterPlanning(harness)

      const blocked = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "synopsis.conversation.beginTurn",
        payload: base,
      })
      expect(blocked.ok).toBe(false)
      if (blocked.ok) return
      expect(blocked.error.message).toContain("推演清单")
      expect(blocked.error.message).toContain("钩子时限不完整")

      await invoke(harness, "deduction.goals.update", {
        ...base,
        goalId: created.goals[0]!.goalId,
        action: "update_content",
        payoffChapterSequence: 3,
      })
      const begun = await invoke<{ taskId: string }>(harness, "synopsis.conversation.beginTurn", base)
      expect(begun.taskId.length).toBeGreaterThan(0)
    })
  })

  it("runs a request_read round before finalizing synopsis discuss", async () => {
    await withHarness(async (harness) => {
      await invoke(harness, "synopsis.conversation.start", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
      })
      const sent = await invoke<{
        messages: Array<{
          role: string
          content: string
          searching?: Array<{ query: string; status: string }>
        }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "这一章从雨夜站台开始",
        proceedMode: "single",
      })
      const assistant = sent.messages.find((message) => message.role === "assistant")
      expect(assistant?.content).toContain("设定集索引")
      expect(assistant?.searching?.some((item) => (
        item.query.includes("reference") || item.query.includes("设定集")
      ))).toBe(true)
    })
  }, 20_000)

  it("setFocus changes chapter after publication without creating a new session", async () => {
    await withHarness(async (harness) => {
      // Match the volume used by the fake model when seeding the published chapter.
      mkdirSync(join(harness.workspaceRootRef, "章节正文/第一卷 世界种子"), { recursive: true })
      const started = await invoke<{ session: { sessionId: string; chapterSequence: number } }>(
        harness,
        "synopsis.conversation.start",
        {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
        },
      )
      await invoke(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "这一章从雨夜站台开始",
        proceedMode: "single",
      })
      await seedCommittedChapter(harness)
      const focused = await invoke<{
        session: { sessionId: string; chapterSequence: number; focusKind: string }
        messages: Array<{ role: string; content: string }>
      }>(harness, "synopsis.conversation.setFocus", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        chapterSequence: 2,
      })
      expect(focused.session.sessionId).toBe(started.session.sessionId)
      expect(focused.session.chapterSequence).toBe(2)
      expect(focused.session.focusKind).toBe("chapter_body")
      expect(focused.messages.some((message) => message.role === "user" && message.content.includes("雨夜站台"))).toBe(true)

      const kinded = await invoke<{
        session: { sessionId: string; chapterSequence: number; focusKind: string }
      }>(harness, "synopsis.conversation.setFocus", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        chapterSequence: 2,
        focusKind: "plot_outline",
      })
      expect(kinded.session.sessionId).toBe(started.session.sessionId)
      expect(kinded.session.chapterSequence).toBe(2)
      expect(kinded.session.focusKind).toBe("plot_outline")

      const sent = await invoke<{
        session: { sessionId: string; chapterSequence: number }
        messages: Array<{ role: string }>
      }>(harness, "synopsis.conversation.send", {
        projectId: harness.projectId,
        workspaceRootRef: harness.workspaceRootRef,
        message: "下一章改从港口开始",
      })
      expect(sent.session.sessionId).toBe(started.session.sessionId)
      expect(sent.session.chapterSequence).toBe(2)
      expect(sent.messages.filter((message) => message.role === "user")).toHaveLength(2)
    })
  }, 20_000)
})
