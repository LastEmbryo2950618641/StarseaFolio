import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { readVolumeLifecycleState } from "../src/application/chapters/volume-lifecycle-state.js"
import { DEFAULT_VOLUME_FOLDER_NAME } from "../src/core/chapters/chapter-volume.js"
import { openChapterHarness, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"

const harnesses: ChapterHarness[] = []

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.container.close()
    rmSync(harness.root, { recursive: true, force: true })
  }
})

async function start(harness: ChapterHarness): Promise<SynopsisConversationSendResult> {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.start",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, title: "星火" },
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as SynopsisConversationSendResult
}

/** A plain author message — no `preciseAction`, no `setupAnswerTo`: exactly what the composer sends. */
async function sendIdea(harness: ChapterHarness, message: string): Promise<SynopsisConversationSendResult> {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.send",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, message, maxModelCalls: 12 },
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as SynopsisConversationSendResult
}

/** Serves the creative-setup interview in its text protocol, delegating every other phase to the business fake. */
function interviewModel(prompts: string[], business: AIModelPort = new FakeAiModelAdapter(randomUUID)): AIModelPort {
  return {
    info: business.info,
    ...(business.compressContext === undefined ? {} : { compressContext: business.compressContext.bind(business) }),
    execute: async (request, options) => {
      const prompt = options?.phasePrompt?.text ?? ""
      prompts.push(prompt)
      if (!prompt.includes("【创作设定访谈输出格式】")) return business.execute(request, options)
      return {
        result: {
          schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId,
          phase: request.phase, outcome: "continue",
          artifact: {
            assistantMessage: "先确认主角的核心，再定本卷主线。\n<creative-choices>\n- 谨慎坚韧，喜欢追查旧事\n- 张扬好胜，靠直觉行事\n</creative-choices>",
          },
          requestedReads: [], citedReadIds: [...request.committedReadIds], producedArtifactIds: [],
          unresolvedDependencies: [], decisionRecordIds: [], reason: "fixture", selfReview: "fixture",
        },
        usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0 },
      }
    },
  }
}

/** Serves the volume first-write plan in its text protocol, delegating every other phase to the business fake. */
function volumePlanModel(prompts: string[], business: AIModelPort = new FakeAiModelAdapter(randomUUID)): AIModelPort {
  return {
    info: business.info,
    ...(business.compressContext === undefined ? {} : { compressContext: business.compressContext.bind(business) }),
    execute: async (request, options) => {
      const prompt = options?.phasePrompt?.text ?? ""
      prompts.push(prompt)
      const settingsOnly = prompt.includes("只补缺失或错误的写作设置")
      if (!settingsOnly && !prompt.includes("<compose-volume-synopsis>")) return business.execute(request, options)
      const evidence = (request.input as { readEvidence?: Array<{ ownerKind: string; ownerId: string }> }).readEvidence ?? []
      const pick = (prefix: string, fallback: string): string => evidence.find((item) => (
        item.ownerKind === "workspace:presentation_style_candidate" && item.ownerId.startsWith(prefix)
      ))?.ownerId ?? fallback
      const blocks = [
        "按作者已确认的主线与支线规划第一卷。",
        "<compose-volume-synopsis>\n# 第一卷梗概\n主角从旧站台发现线索，一路追查到故友的去向。\n</compose-volume-synopsis>",
        "<compose-volume-outline>\n# 第一卷大纲\n\n## 第一章\n主角在雨夜接下第一桩委托。\n\n## 第二章\n线索指向城外的废矿。\n</compose-volume-outline>",
        "<compose-volume-meta>\ntargetChapterCount: 8\ntargetWordCount: 24000\n</compose-volume-meta>",
        [
          "<writing-settings>",
          `descriptionRulePath: ${pick("表现输出/描写规则/", "表现输出/描写规则/自动.md")}`,
          `proseStyleRulePath: ${pick("表现输出/笔风规则/", "表现输出/笔风规则/默认笔风规则.md")}`,
          "minimumWordCount: 2500",
          "maximumWordCount: 3500",
          "boundaryPace: advance_allowed",
          "causalityFocus: action",
          "</writing-settings>",
        ].join("\n"),
      ]
      return {
        result: {
          schemaVersion: 1, envelopeId: request.envelopeId, contextId: request.contextId,
          phase: request.phase, outcome: "continue", artifact: { assistantMessage: (settingsOnly ? blocks.slice(-1) : blocks).join("\n\n") },
          requestedReads: [], citedReadIds: [...request.committedReadIds], producedArtifactIds: [],
          unresolvedDependencies: [], decisionRecordIds: [], reason: "fixture", selfReview: "fixture",
        },
        usage: { inputTokens: 100, outputTokens: 50, latencyMs: 0 },
      }
    },
  }
}

describe("author idea enters the cold-start wizard", () => {
  it("opens the volume from the author's first sentence and asks the setup interview instead of writing a chapter", async () => {
    const prompts: string[] = []
    const harness = await openChapterHarness("Author idea entry", {
      model: interviewModel(prompts), creativeSetupReady: false,
    })
    harnesses.push(harness)
    const started = await start(harness)
    expect(started.session.volumeLifecycle?.phase).toBe("volume_start")

    const idea = "写第一章梗概：穿成反派之后，我决定先改变自己的命运。"
    const sent = await sendIdea(harness, idea)

    // 没有点「开始本卷」，卷状态已经落盘，状态栏前进到下一步。
    const state = await readVolumeLifecycleState(harness.workspace, harness.workspaceRootRef, DEFAULT_VOLUME_FOLDER_NAME)
    expect(state?.startedAtMs).toBeGreaterThan(0)
    expect(sent.session.volumeLifecycle?.phase).toBe("protagonist_selection")
    // 作者原话进入的是创作设定访谈，不是自由创作对话。
    expect(prompts.at(-1)).toContain("【创作设定访谈输出格式】")
    expect(prompts.at(-1)).not.toContain("把作者本轮原话作为任务")
    expect(sent.awaitingSetupInput).toBeDefined()
    expect(sent.messages.some((message) => message.role === "user" && message.content === idea)).toBe(true)
    // 章节正文一个字都没落盘。
    expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, started.session.synopsisPath))
      .not.toContain("穿成反派")
  })

  it("turns the author's idea into real style combinations instead of a narration-only reply", async () => {
    const harness = await openChapterHarness("Author idea style gate", { workStyleGateReady: false })
    harnesses.push(harness)
    const started = await start(harness)
    expect(started.session.volumeLifecycle?.phase).toBe("volume_start")

    const sent = await sendIdea(harness, "我想写一个现代都市里的异能故事，主角被组织追杀。")

    expect(sent.session.volumeLifecycle?.phase).toBe("style_selection")
    const assistant = sent.messages.filter((message) => message.role === "assistant").at(-1)
    const choices = assistant?.choices ?? []
    expect(choices.length).toBeGreaterThan(1)
    for (const choice of choices) {
      expect(choice.workStyleSelection?.proseStyleRulePath.startsWith("表现输出/笔风规则/")).toBe(true)
      expect(choice.workStyleSelection?.novelMajorCategoryRulePath.startsWith("表现输出/小说大类规则/")).toBe(true)
      expect(choice.workStyleSelection?.novelSubcategoryRulePath.startsWith("表现输出/小说次大类规则/")).toBe(true)
    }
    // 还在等作者选择，这一轮不该自动续轮。
    expect(sent.volumeWizardAdvance).toBeUndefined()
    expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, started.session.synopsisPath))
      .not.toContain("异能故事")
  })

  it("writes the volume synopsis and outline to disk when the author speaks during conception", async () => {
    const prompts: string[] = []
    const harness = await openChapterHarness("Author idea volume planning", { model: volumePlanModel(prompts) })
    harnesses.push(harness)
    const started = await start(harness)
    expect(started.session.volumeLifecycle?.phase).toBe("conception")

    const sent = await sendIdea(harness, "就按这个走向规划第一卷，先定八章。")

    // 作者的发言进入了卷规划阶段，而不是回一段叙述。
    expect(prompts.some((prompt) => prompt.includes("<compose-volume-synopsis>"))).toBe(true)
    expect(prompts.at(-1)).not.toContain("把作者本轮原话作为任务")
    expect(sent.volumePlanningStage).toBe(true)
    const synopsis = await harness.workspace.readMarkdown(
      harness.workspaceRootRef, `大纲/${DEFAULT_VOLUME_FOLDER_NAME}.梗概.md`,
    ).catch(() => "")
    const outline = await harness.workspace.readMarkdown(
      harness.workspaceRootRef, `大纲/${DEFAULT_VOLUME_FOLDER_NAME}.md`,
    ).catch(() => "")
    expect(synopsis.trim().length).toBeGreaterThan(0)
    expect(outline.trim().length).toBeGreaterThan(0)
    // 章节文件仍然没被写：这一轮落的是卷材料。
    expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, started.session.synopsisPath))
      .not.toContain("就按这个走向")
  })

  it("asks the client to continue once the style stage completes, so the next stage questions come without a button", async () => {
    const harness = await openChapterHarness("Author idea style advance", { workStyleGateReady: false, creativeSetupReady: false })
    harnesses.push(harness)
    await start(harness)

    const offered = await sendIdea(harness, "我想写一个现代都市里的异能故事。")
    expect(offered.session.volumeLifecycle?.phase).toBe("style_selection")

    const decided = await sendIdea(harness, "按你的推荐来定风格。")

    // 风格门禁通过后状态栏自己往下走一格，并且没有留下等作者回答的问题。
    expect(decided.session.volumeLifecycle?.phase).toBe("protagonist_selection")
    expect(decided.awaitingSetupInput).toBeUndefined()
    expect(decided.volumeWizardAdvance).toBe(true)
    const style = await harness.workspace.readMarkdown(harness.workspaceRootRef, "表现输出/本作品描写/作品风格.md")
      .catch(() => "")
    expect(style.trim().length).toBeGreaterThan(0)
  })
})
