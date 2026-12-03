import { randomUUID } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type PhaseRequestEnvelope, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import { COMPOSE_TAGS, type DiscussTurnWriteScope } from "@starseafolio/prompt-contracts"
import type { AIModelPort, DiscussTurnClassificationInput } from "../src/application/turns/ports/ai-model-port.js"
import { synopsisConversationStreamHub } from "../src/application/chapters/synopsis-conversation-stream-hub.js"
import { digest, siblingPlanningMarkdownPath } from "../src/core/index.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { openChapterHarness, prepareChapterPlanning, prepareVolumePlanning, seedCommittedChapter, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"

function chapterFileWrite(path: string, content: string): string {
  return `<tool-request>\nname: write_file\naction: invoke\narguments: ${JSON.stringify({ path, content })}\n</tool-request>`
}

function loadSkillRequest(skillId?: string): string {
  return skillId === undefined
    ? "<tool-request>\nname: load_skill\naction: describe\n</tool-request>"
    : `<tool-request>\nname: load_skill\naction: invoke\narguments: ${JSON.stringify({ skillId })}\n</tool-request>`
}

function chapterPlanningPaths(harness: ChapterHarness): [string, string] {
  const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
  try {
    const { synopsis_path: synopsisPath } = database.prepare(
      "SELECT synopsis_path FROM synopsis_conversation_sessions WHERE project_id = ? AND chapter_sequence = 1",
    ).get(harness.projectId) as { synopsis_path: string }
    return [synopsisPath, siblingPlanningMarkdownPath(synopsisPath, "outline")!]
  } finally {
    database.close()
  }
}

const BASE_DISCUSS_PROMPT_IDS = ["discuss-workflow", "plot-synopsis"] as const
const WRITING_SKILL_HEADINGS = [
  ["user-to-synopsis", "# 梗概写作与编辑"],
  ["synopsis-to-outline", "# 细纲写作与编辑"],
  ["outline-to-draft", "# 草稿写作与编辑"],
  ["draft-style-review", "# 去 AI 味审核"],
] as const

const synopsis = "# 第一章 雨夜旧站台 剧情梗概\n\n林烬在末班车广播响起前，必须决定是否追查失踪者的线索。"
const outline = "# 第一章 雨夜旧站台 剧情细纲\n\n- 章定位：雨夜站台的选择。\n- 分场：广播响起、车票、回头。\n"

type DiscussCapture = Readonly<{
  phasePromptText: string
  phasePromptDigest: string
  includeProseRules: boolean
  contextMessages: readonly Readonly<{ role: string; kind: string; content: string }>[]
}>

function createDiscussModel(input: Readonly<{
  captures: DiscussCapture[]
  /** 模拟讨论路由给出的本轮写权限；省略时不调用 classifyDiscussTurn（writeScope 为 undefined）。 */
  classifyScope?: (message: string) => DiscussTurnWriteScope
  artifact?: (request: PhaseRequestEnvelope) => Record<string, unknown>
}>): AIModelPort {
  const fake = new FakeAiModelAdapter(randomUUID)
  return {
    info: fake.info,
    ...(input.classifyScope === undefined ? {} : {
      classifyDiscussTurn(args: DiscussTurnClassificationInput) {
        return Promise.resolve({
          scope: input.classifyScope!(args.message),
          usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
        })
      },
    }),
    async execute(request, options) {
      if (request.phase !== "synopsis_discuss") return fake.execute(request, options)
      input.captures.push({
        phasePromptText: options?.phasePrompt?.text ?? "",
        phasePromptDigest: options?.phasePrompt?.digest ?? "",
        includeProseRules: options?.includeProseRules === true,
        contextMessages: (options?.contextMessages ?? []).map((message) => ({
          role: message.role,
          kind: message.kind,
          content: message.content,
        })),
      })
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
            assistantMessage: "已处理本章请求。",
            finalSelfReview: "Fixture",
            choices: [{ label: "核对本章节奏", action: "continue_discuss" }],
            ...(input.artifact?.(request) ?? {}),
          },
        },
        usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
      }
    },
  }
}

async function send(harness: ChapterHarness, message: string): Promise<SynopsisConversationSendResult> {
  const result = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method: "synopsis.conversation.send",
    payload: {
      projectId: harness.projectId,
      workspaceRootRef: harness.workspaceRootRef,
      message,
      maxModelCalls: 12,
    },
  })
  if (!result.ok) throw new Error(result.error.message)
  return result.data as SynopsisConversationSendResult
}

function promptPackMessages(capture: DiscussCapture): readonly string[] {
  return capture.contextMessages
    .filter((message) => message.content.startsWith("【prompt-pack:synopsis_discuss】"))
    .map((message) => message.content)
}

function expectBasePromptPack(capture: DiscussCapture): void {
  const packs = promptPackMessages(capture)
  expect(packs).toHaveLength(1)
  const pack = packs[0]!
  expect(pack).not.toContain("【prompt:starsea-writing】")
  expect(pack).not.toMatch(/【skill(?:-pack)?:/u)
  expect(capture.phasePromptText).not.toMatch(/【skill(?:-pack)?:/u)
  for (const promptId of BASE_DISCUSS_PROMPT_IDS) {
    expect(pack).toContain(`【prompt:${promptId}】`)
  }
  expect(pack.match(/【prompt:[a-z0-9-]+】/gu)).toHaveLength(BASE_DISCUSS_PROMPT_IDS.length)
}

function expectNoWritingSkillBodies(capture: DiscussCapture): void {
  const visibleText = [capture.phasePromptText, ...capture.contextMessages.map(({ content }) => content)].join("\n")
  for (const [id, heading] of WRITING_SKILL_HEADINGS) {
    expect(visibleText).not.toContain(`【prompt:${id}】`)
    expect(visibleText).not.toContain(`【skill:${id}】`)
    expect(visibleText).not.toContain(heading)
  }
  expect(capture.phasePromptDigest).toBe(digest(capture.phasePromptText))
}

function countPersistedContextMatches(harness: ChapterHarness, needle: string): number {
  const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
  try {
    const row = database.prepare(
      "SELECT COUNT(*) AS count FROM synopsis_discuss_context_messages WHERE project_id = ? AND hidden_at IS NULL AND content_text LIKE ?",
    ).get(harness.projectId, `%${needle}%`) as { count: number } | undefined
    return row?.count ?? 0
  } finally {
    database.close()
  }
}

describe("discuss stage prompt injection", () => {
  it("uses plain text without a schema repair for explicitly read-only discussion", async () => {
    const model = createDiscussModel({ captures: [], classifyScope: () => ({}), artifact: () => ({
      assistantMessage: "已处理本章请求。\n<creative-choices>\n- 缩短开场铺垫\n- 保留铺垫，提前揭示线索\n</creative-choices>",
    }) })
    const execute = model.execute.bind(model)
    model.execute = async (request, options) => {
      if (request.phase === "synopsis_discuss") {
        expect(options?.outputMode).toBe("text")
        expect(options?.onSchemaRepair).toBeUndefined()
        expect(options?.phasePrompt?.text).toContain("用普通文本回复讨论")
      }
      return execute(request, options)
    }
    const harness = await openChapterHarness("Read-only text discussion", { model })
    try {
      await prepareChapterPlanning(harness)
      const result = await send(harness, "只讨论节奏，先不改文件。")
      expect(result.messages.at(-1)?.content).toContain("已处理本章请求。")
      expect(result.messages.at(-1)?.content).not.toContain("<creative-choices>")
      expect(result.messages.at(-1)?.choices?.map((choice) => choice.label)).toEqual(["缩短开场铺垫", "保留铺垫，提前揭示线索"])
      expect(result.appendedDraft).toBeUndefined()
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it.each([true, false])("checks the current user quote before applying tagged focus (valid=%s)", async (valid) => {
    const message = "把焦点切到第二章。"
    const model = createDiscussModel({ captures: [], classifyScope: () => ({ focus: true }), artifact: () => ({
      assistantMessage: `<chapter-focus>\n2\n${valid ? message : "上一轮说要切到第二章"}\n</chapter-focus>`,
    }) })
    const harness = await openChapterHarness("Tagged focus", { model })
    try {
      await prepareChapterPlanning(harness)
      await seedCommittedChapter(harness)
      const result = await send(harness, message)
      expect(result.session.chapterSequence).toBe(valid ? 2 : 1)
      expect(result.appendedDraft).toBeUndefined()
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("keeps the default pack at the shared discussion prompts", async () => {
    const captures: DiscussCapture[] = []
    const model = createDiscussModel({ captures })
    const harness = await openChapterHarness("Discuss base prompt pack", { model })
    try {
      await prepareChapterPlanning(harness)
      await send(harness, "我们聊聊这一章怎么写。")
      const capture = captures[0]
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
      expect(capture!.contextMessages.map((message) => message.content).join("\n"))
        .not.toContain("《去 AI 味与写作声音》")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("does not inject the synopsis-writing skill when the synopsis is missing", async () => {
    const captures: DiscussCapture[] = []
    const model = createDiscussModel({ captures })
    const harness = await openChapterHarness("Discuss missing synopsis prompt", { model })
    try {
      await prepareVolumePlanning(harness)
      await send(harness, "先把第一章梗概聊出来。")
      const capture = captures[0]
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("does not attach draft rules for a synopsis-only authorized write", async () => {
    const captures: DiscussCapture[] = []
    let synopsisPath = ""
    const rewritten = `${synopsis}\n\n他决意追查，赶上了末班车。`
    const model = createDiscussModel({
      captures,
      classifyScope: () => ({ synopsis: "rewrite" }),
      artifact: () => ({ assistantMessage: captures.length === 1
        ? chapterFileWrite(synopsisPath, rewritten)
        : "已修改梗概。" }),
    })
    const harness = await openChapterHarness("Discuss synopsis write prompt", { model })
    try {
      await prepareChapterPlanning(harness)
      synopsisPath = chapterPlanningPaths(harness)[0]
      const result = await send(harness, "把梗概改成他赶上末班车。")
      const capture = captures[0]
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
      expect(capture!.contextMessages.map(({ content }) => content).join("\n")).not.toContain("《去 AI 味与写作声音》")
      expect(result.appendedDraft).toBeUndefined()
      expect(readFileSync(join(harness.workspaceRootRef, synopsisPath), "utf8")).toContain("他决意追查，赶上了末班车。")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("does not inject the outline-writing skill when the outline is missing", async () => {
    const captures: DiscussCapture[] = []
    const model = createDiscussModel({ captures })
    const harness = await openChapterHarness("Discuss missing outline prompt", { model })
    try {
      await prepareChapterPlanning(harness)
      const listed = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "synopsis.conversation.list",
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef },
      })
      if (!listed.ok) throw new Error(listed.error.message)
      const outlinePath = (listed.data as SynopsisConversationSendResult).session.synopsisPath
        .replace("[剧情梗概].md", "[剧情细纲].md")
      await harness.container.workspace.removeSynopsisMarkdown(harness.workspaceRootRef, outlinePath)
      await send(harness, "接着把细纲补出来。")
      const capture = captures[0]
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("offers the outline skill without injecting its body when an outline write is authorized", async () => {
    const captures: DiscussCapture[] = []
    const model = createDiscussModel({
      captures,
      classifyScope: () => ({ outline: "rewrite" }),
      artifact: () => ({
        assistantMessage: `${COMPOSE_TAGS.outlineStart}\n${outline}\n${COMPOSE_TAGS.outlineEnd}`,
      }),
    })
    const harness = await openChapterHarness("Discuss outline write prompt", { model })
    try {
      await prepareChapterPlanning(harness)
      await send(harness, "细纲再细一点。")
      const capture = captures[0]
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
      expect(capture!.phasePromptText).toContain("写改细纲用 `synopsis-to-outline`")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("loads the draft skill explicitly and keeps its receipt and prose rules in the invoking turn", async () => {
    const captures: DiscussCapture[] = []
    const modelReplies = [
      loadSkillRequest(),
      loadSkillRequest("edit-draft"),
      loadSkillRequest("outline-to-draft"),
      loadSkillRequest("outline-to-draft"),
      "已核对正文写作方式。",
      "我们可以先讨论这个开场的节奏。",
    ]
    const model = createDiscussModel({
      captures,
      classifyScope: (message) => message.includes("先读草稿指南") ? { draft: "write" } : {},
      artifact: () => ({ assistantMessage: modelReplies[captures.length - 1] ?? "已处理。" }),
    })
    const harness = await openChapterHarness("Discuss draft write prompts", { model })
    try {
      await prepareChapterPlanning(harness)
      await send(harness, "先读草稿指南，准备按细纲写一版正文。")
      expect(captures).toHaveLength(5)
      const [initial, afterDescribe, afterInvalidId, afterLoad, afterDuplicate] = captures as [DiscussCapture, DiscussCapture, DiscussCapture, DiscussCapture, DiscussCapture]
      for (const capture of captures) expectBasePromptPack(capture)
      for (const capture of [initial, afterDescribe, afterInvalidId]) {
        expectNoWritingSkillBodies(capture)
        expect(capture.includeProseRules).toBe(false)
      }
      expect(initial.phasePromptText).toContain("新写、续写或修订草稿用 `outline-to-draft`")
      const catalogReceipt = afterDescribe.contextMessages.find(({ content }) => content.startsWith('{"protocol":"synopsis-tools-v1","name":"load_skill","action":"describe"'))
      expect(JSON.parse(catalogReceipt!.content) as unknown).toMatchObject({
        status: "described",
        skills: WRITING_SKILL_HEADINGS.map(([id]) => ({ id })),
      })
      const errorReceipt = afterInvalidId.contextMessages.find(({ content }) => content.startsWith('{"protocol":"synopsis-tools-v1","name":"load_skill","action":"invoke"'))
      expect(JSON.parse(errorReceipt!.content) as unknown).toMatchObject({
        status: "error", code: "skill_not_available", message: "当前创作台没有提供此 Skill。",
      })
      const skillReceipt = afterLoad.contextMessages.find(({ content }) => content.startsWith('{"protocol":"synopsis-skills-v1"'))
      expect(skillReceipt).toMatchObject({ role: "system", kind: "phase_instruction" })
      expect(JSON.parse(skillReceipt!.content) as unknown).toMatchObject({
        status: "skill_loaded", skillId: "outline-to-draft",
        result: { text: expect.stringContaining("【skill:outline-to-draft】") },
      })
      expect(skillReceipt!.content).toContain("# 草稿写作与编辑")
      expect(afterLoad.includeProseRules).toBe(true)
      expect(afterDuplicate.includeProseRules).toBe(true)
      expect(afterDuplicate.contextMessages.filter(({ content }) => content.includes("# 草稿写作与编辑"))).toHaveLength(1)
      expect(afterDuplicate.contextMessages.some(({ content }) => content.includes('"status":"skill_already_loaded","skillId":"outline-to-draft"'))).toBe(true)
      expect(countPersistedContextMatches(harness, '"status":"skill_loaded"')).toBe(1)

      await send(harness, "先普通讨论，不要写正文。")
      const nextTurn = captures.at(5)!
      expectBasePromptPack(nextTurn)
      expectNoWritingSkillBodies(nextTurn)
      const nextTurnText = nextTurn.contextMessages.map(({ content }) => content).join("\n")
      expect(nextTurnText).not.toContain('"status":"skill_loaded"')
      expect(nextTurn.includeProseRules).toBe(false)
      expect(nextTurnText).not.toContain("《去 AI 味与写作声音》")
      expect(nextTurnText).not.toContain("【skill:starsea-writing】")
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })

  it("injects book-cold-start while the work style gate is pending", async () => {
    const delegate = new FakeAiModelAdapter(randomUUID)
    const captures: DiscussCapture[] = []
    const model: AIModelPort = {
      info: delegate.info,
      async execute(request, options) {
        captures.push({
          phasePromptText: options?.phasePrompt?.text ?? "",
          phasePromptDigest: options?.phasePrompt?.digest ?? "",
          includeProseRules: options?.includeProseRules === true,
          contextMessages: (options?.contextMessages ?? []).map((message) => ({
            role: message.role,
            kind: message.kind,
            content: message.content,
          })),
        })
        return delegate.execute(request, options)
      },
    }
    const harness = await openChapterHarness("Discuss cold start prompt", { model, workStyleGateReady: false })
    try {
      const idea = "灾变来临前，主角发现自己能预知危险。"
      const started = await send(harness, idea)
      expect(started.autoContinue?.message).toBe(idea)
      await send(harness, idea)
      const capture = captures.find((item) => item.phasePromptText.includes("【prompt:book-cold-start】"))
      expect(capture).toBeDefined()
      expectBasePromptPack(capture!)
      expectNoWritingSkillBodies(capture!)
      expect(capture!.phasePromptText.match(/【prompt:book-cold-start】/gu)).toHaveLength(1)
      expect(countPersistedContextMatches(harness, "【prompt:book-cold-start】")).toBe(0)
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })
  it.each([false, true])("requires file tools for a linked edit (legacy tags=%s)", async (legacyTags) => {
    const captures: DiscussCapture[] = []
    const updatedSynopsis = `${synopsis}\n\n林烬在末班车前追上线索。`
    const updatedOutline = `${outline}\n- 车门合拢前，林烬决定追查。`
    let planningPaths: [string, string]
    const model = createDiscussModel({
      captures,
      classifyScope: () => ({ synopsis: "rewrite", outline: "rewrite" }),
      artifact: () => ({ assistantMessage: legacyTags
        ? [COMPOSE_TAGS.synopsisStart, updatedSynopsis, COMPOSE_TAGS.synopsisEnd,
            COMPOSE_TAGS.outlineStart, updatedOutline, COMPOSE_TAGS.outlineEnd].join("\n")
        : captures.length === 1 ? chapterFileWrite(planningPaths[0], updatedSynopsis)
          : captures.length === 2 ? chapterFileWrite(planningPaths[1], updatedOutline)
            : "已修改梗概和细纲。" }),
    })
    const execute = model.execute.bind(model)
    model.execute = async (request, options) => {
      if (request.phase === "synopsis_discuss") {
        expect(options?.outputMode).toBe("text")
        expect(options?.phasePrompt?.text).toContain("只读写本轮任务所需的材料")
        expect(options?.phasePrompt?.text).not.toContain("<review-draft-style/>")
        expect(options?.phasePrompt?.text).toContain("write_file")
        expect(options?.phasePrompt?.text).not.toMatch(/开始推演|write_synopsis → write_outline → write_draft|输出 JSON：顶层含/u)
        expect(options?.onSchemaRepair).toBeUndefined()
      }
      return execute(request, options)
    }
    const harness = await openChapterHarness("Discuss linked edit text", { model })
    try {
      await prepareChapterPlanning(harness)
      planningPaths = chapterPlanningPaths(harness)
      const readPlanning = (): string[] => planningPaths.map((path) => readFileSync(join(harness.workspaceRootRef, path), "utf8"))
      const before = readPlanning()
      const result = await send(harness, "重写梗概和细纲，让林烬在末班车前追上线索。不改草稿。")
      expect(result.appendedDraft).toBeUndefined()
      expect(captures.length).toBeGreaterThan(0)
      if (legacyTags) {
        expect(readPlanning()).toEqual(before)
      } else {
        expect(readPlanning()).toEqual([expect.stringContaining("林烬在末班车前追上线索。"), expect.stringContaining("车门合拢前，林烬决定追查。")])
      }
    } finally {
      await harness.container.close()
      rmSync(harness.root, { recursive: true, force: true })
    }
  })
})
