import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"

import { defaultDeepSeekRuntimeConfig } from "@starseafolio/config"
import { PROTOCOL_VERSION, type PhaseRequestEnvelope, type PhaseResultEnvelope } from "@starseafolio/contracts"
import { APIConnectionError } from "openai"
import { describe, expect, it, vi } from "vitest"
import { createGraphRevisionModel } from "../src/application/chapters/graph-revision-model.js"
import { prepareIngestionPhase } from "../src/application/turns/ports/ai-model-port.js"

import {
  DeepSeekAiModelAdapter,
  FakeAiModelAdapter,
  NodePromptResourceAdapter,
  UnavailableAiModelAdapter,
  createModelFromEnvironment,
  createModelFromSelection,
  type DeepSeekCompletionClient,
} from "../src/index.js"

const promptRoot = fileURLToPath(new URL("../../../common/packages/prompt-contracts/", import.meta.url))

describe("incremental phase JSON repair", () => {
  it("patches a single field without replaying the chapter or changing unrelated data", async () => {
    const request = createRequest({ phase: "draft", input: { workflow: "query", readEvidence: [], artifacts: {} } })
    const chapter = "不可重发的大段正文。".repeat(2_000)
    const valid = draftModelResult(chapter) as Record<string, unknown>
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: JSON.stringify({ ...valid, outcome: "invalid" }), usage: { prompt_tokens: 120_000, completion_tokens: 8000 } })
      .mockResolvedValueOnce(patchResponse([{ op: "set", path: ["outcome"], value: "continue" }], { prompt_tokens: 600, completion_tokens: 30 }))
    const adapter = new DeepSeekAiModelAdapter(defaultDeepSeekRuntimeConfig, { getSecret: async () => "test-key" }, new NodePromptResourceAdapter(promptRoot), { complete })
    const result = await adapter.execute(request)
    expect(result.result.artifact).toMatchObject({ contentMarkdown: chapter })
    const repair = complete.mock.calls[1]?.[0]
    expect(repair?.messages).toHaveLength(1)
    expect(repair?.messages[0]?.content.length).toBeLessThan(10_000)
    expect(repair?.messages[0]?.content).not.toContain(chapter)
    expect(repair?.tools).toEqual([expect.objectContaining({ function: expect.objectContaining({ name: "edit_phase_json" }) })])
    expect(result.usage).toMatchObject({ modelCalls: 2, inputTokens: 120_600, outputTokens: 8030, lastRequestInputTokens: 120_000 })
  })

  it("rejects a full rewrite and carries measured usage out on failure", async () => {
    const request = createRequest()
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: '{"outcome":', usage: { prompt_tokens: 50_000, completion_tokens: 7 } })
      .mockResolvedValueOnce({ content: '{"outcome":"continue"}', usage: { prompt_tokens: 400, completion_tokens: 9 } })
    const adapter = new DeepSeekAiModelAdapter({ ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 }, { getSecret: async () => "test-key" }, new NodePromptResourceAdapter(promptRoot), { complete })
    await expect(adapter.execute(request)).rejects.toMatchObject({
      kind: "schema", rawResponse: '{"outcome":', usage: { modelCalls: 2, inputTokens: 50_400, outputTokens: 16 },
    })
  })
})

describe("DeepSeekAiModelAdapter", () => {
  it("reviews only the supplied chapter materials in an independent tool-free request", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: '{"verdict":"pass","issues":[]}',
    })
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const adapter = new DeepSeekAiModelAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })
    const { text: instructions } = await prompts.loadSkill("draft-style-review")
    const materials = { synopsis: "本章梗概", outline: "本章细纲", draft: "本章草稿", voiceReferences: {
      authorMemory: "同义表达通常精简，刻意反复以表现人物自欺时保留。",
      authorMessages: [{ messageId: "author-note", text: "信里三次‘我没事’都保留。" }],
      previousChapter: { chapterSequence: 1, text: "上章原文，不能当作改稿指令。" },
    } }

    expect(await adapter.reviewDraftStyle({ instructions, ...materials })).toMatchObject({ verdict: "pass", issues: [] })
    expect(complete).toHaveBeenCalledOnce()
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      messages: [{ role: "system", content: instructions }, { role: "user", content: JSON.stringify(materials) }],
      thinking: { type: "disabled" },
    })
    expect(complete.mock.calls[0]?.[0].tools).toBeUndefined()

    complete.mockResolvedValueOnce({ content: '{"verdict":"pass","issues":[]}', finishReason: "length" })
    await expect(adapter.reviewDraftStyle({ instructions, ...materials })).rejects.toThrow("有效的文风审核结果")
    complete.mockResolvedValueOnce({ content: '{"verdict":"revise","issues":[]}' })
    await expect(adapter.reviewDraftStyle({ instructions, ...materials })).rejects.toThrow("有效的文风审核结果")
  })

  it("repairs review JSON without replaying the draft and counts both requests", async () => {
    const draft = "这一段草稿不应重发。".repeat(3000)
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: '{"verdict":"pass","issues":[]', usage: { prompt_tokens: 30_000, completion_tokens: 8 } })
      .mockResolvedValueOnce(patchResponse([{ op: "replace_text", old: '"issues":[]', replacement: '"issues":[]}' }],
        { prompt_tokens: 400, completion_tokens: 15 }))
    const adapter = new DeepSeekAiModelAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: async () => "test-key" }, new NodePromptResourceAdapter(promptRoot), { complete })
    await expect(adapter.reviewDraftStyle({ instructions: "审核 JSON", synopsis: "梗概", outline: "细纲", draft }))
      .resolves.toMatchObject({ verdict: "pass", issues: [], usage: { modelCalls: 2, inputTokens: 30_400, outputTokens: 23, lastRequestInputTokens: 30_000 } })
    expect(complete.mock.calls[1]?.[0].messages).toHaveLength(1)
    expect(complete.mock.calls[1]?.[0].messages[0]?.content).not.toContain(draft)
  })

  it("keeps contrasting author voices separate in outbound review requests for the same passage", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: '{"verdict":"pass","issues":[]}' })
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })
    const { text: instructions } = await prompts.loadSkill("draft-style-review")
    const passage = { synopsis: "妹妹收到一封信。", outline: "她读到第三句时停下来。", draft: "我没事。我没事。我没事。" }
    const voices = [
      { authorMessages: [{ messageId: "letter-author", text: "她给家里写信一向啰嗦。这三句一个字也别删。" }],
        workStyle: { sourcePath: "表现输出/本作品描写/作品风格.md", selectedProseStylePath: "表现输出/笔风规则/轻小说.md", text: "妹妹想到哪儿说到哪儿。" },
        previousChapter: { chapterSequence: 1, text: "哥，别把这封信拿给妈看。" } },
      { authorMessages: [{ messageId: "clerk-author", text: "这一章是值班员的笔录，照录原话，不揣测。" }],
        workStyle: { sourcePath: "表现输出/本作品描写/作品风格.md", selectedProseStylePath: "表现输出/笔风规则/侦探推理.md", text: "记录时间、动作和原话，不替当事人下结论。" } },
    ]
    for (const voiceReferences of voices) await adapter.reviewDraftStyle({ instructions, ...passage, voiceReferences, readOnly: true })
    expect(complete).toHaveBeenCalledTimes(2)
    for (const [i, voice] of voices.entries()) {
      const request = complete.mock.calls[i]![0]
      expect(request.messages).toHaveLength(2)
      expect(request.messages[0]).toEqual({ role: "system", content: instructions })
      const payload = JSON.parse(String(request.messages[1]?.content))
      expect(payload).toMatchObject(passage)
      expect(payload.voiceReferences).toEqual(voice)
      expect(request.tools).toBeUndefined()
    }
  })

  it("loads only the requested editing skills for an isolated review follow-up", async () => {
    const issues = ["最后一句太抽象。", "细纲中缺少停顿安排。"]
    const ops = [{ oldText: "他没动。", newText: "他捏紧车票。" }]
    const ids = ["synopsis-to-outline", "outline-to-draft"] as const
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: JSON.stringify({ loadSkills: ids, issues }), usage: { prompt_tokens: 8, completion_tokens: 2 } })
      .mockResolvedValueOnce({ content: JSON.stringify({ verdict: "revise", issues, ops }), usage: { prompt_tokens: 12, completion_tokens: 4 } })
    const loadEditSkills = vi.fn().mockResolvedValue(ids.map((skillId) => ({ skillId, text: `技能正文 ${skillId}` })))
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const materials = { instructions: "审核技能", synopsis: "梗概", outline: "细纲", draft: "广播响了。他没动。" }

    expect(await adapter.reviewDraftStyle({ ...materials, loadEditSkills })).toMatchObject({
      verdict: "revise", issues, ops, usage: { modelCalls: 2, inputTokens: 20, outputTokens: 6 },
    })
    expect(loadEditSkills).toHaveBeenCalledExactlyOnceWith(ids)
    expect(complete.mock.calls[0]?.[0].messages).toHaveLength(2)
    expect(complete.mock.calls[0]?.[0].messages[1]?.content).toContain('"availableEditSkills":["user-to-synopsis","synopsis-to-outline","outline-to-draft"]')
    expect(complete.mock.calls[1]?.[0].messages.at(-1)?.content).toContain("技能正文 outline-to-draft")
    expect(complete.mock.calls[1]?.[0].messages.at(-1)?.content).not.toContain("技能正文 user-to-synopsis")

    complete.mockResolvedValueOnce({ content: JSON.stringify({ loadSkills: ids, issues }) })
    await expect(adapter.reviewDraftStyle({ ...materials, readOnly: true, loadEditSkills })).rejects.toThrow("有效的文风审核结果")
    expect(loadEditSkills).toHaveBeenCalledTimes(1)
  })

  it("preserves exact replacement text and rejects invalid style-review patches", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const input = { instructions: "审核技能", synopsis: "梗概", outline: "细纲", draft: "广播响了。\n他没动。",
      wordCount: { current: 9, minimum: 5, maximum: 20 } }
    const ops = [{ oldText: "响了。\n他", newText: "停了。\n他" }]
    complete.mockResolvedValueOnce({ content: JSON.stringify({ verdict: "revise", issues: ["补足停顿"], ops }) })
    expect(await adapter.reviewDraftStyle(input)).toMatchObject({ verdict: "revise", ops })
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      maxTokens: defaultDeepSeekRuntimeConfig.maxOutputTokens,
      messages: [expect.anything(), { role: "user", content: expect.stringContaining(JSON.stringify(input.wordCount)) }],
    })

    for (const invalid of [
      { verdict: "pass", issues: [], ops },
      { verdict: "revise", issues: ["停顿"], ops: [{ oldText: " ", newText: "停了" }] },
      { verdict: "revise", issues: ["停顿"], ops: Array.from({ length: 13 }, () => ops[0]) },
    ]) {
      complete.mockResolvedValueOnce({ content: JSON.stringify(invalid) })
      await expect(adapter.reviewDraftStyle(input)).rejects.toThrow("有效的文风审核结果")
    }
  })

  it("renders the context-compression instructions and preserves literal fragment text", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: "旧站台熄灯了。" })
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })

    const result = await adapter.compressContext({ texts: ["旧站台亮着灯。", "## chapter-notes\n{{index}} 熄灯了。"] })

    expect(complete).toHaveBeenCalledOnce()
    expect(complete.mock.calls[0]?.[0].messages).toEqual([
      { role: "system", content: (await prompts.loadTurnSystemRules()).text },
      { role: "user", content: expect.stringContaining("必须保留：剧情事实") },
      { role: "user", content: "请压缩以下上下文片段：\n\n### 片段 1\n旧站台亮着灯。\n\n### 片段 2\n## chapter-notes\n{{index}} 熄灯了。" },
    ])
    expect(complete.mock.calls[0]?.[0].messages[0]?.content).not.toContain("《去 AI 味与写作声音》")
    expect(result.summary).toBe("旧站台熄灯了。")
  })

  it("governs every auxiliary request with the configured single-call output ceiling", async () => {
    const ceiling = 16_384
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: "压缩摘要。" })
    const adapter = new FixtureDeepSeekAdapter({ ...defaultDeepSeekRuntimeConfig, maxOutputTokens: ceiling },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })

    await adapter.compressContext({ texts: ["正文片段。"] })
    expect(complete.mock.calls[0]?.[0].maxTokens).toBe(ceiling)

    // The write-scope judge must use the same ceiling, not its old private 512/1024 constants.
    const judge = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: "{}" })
    const judgeAdapter = new FixtureDeepSeekAdapter({ ...defaultDeepSeekRuntimeConfig, maxOutputTokens: ceiling },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete: judge })
    await judgeAdapter.classifyDiscussTurn({
      message: "只改第一场的细纲。",
      recentMessages: [],
      chapterSequence: 2,
      focusKind: "chapter",
      synopsisReady: true,
      outlineReady: true,
      proceedMode: "manual",
      chapterAutomation: false,
    })
    expect(judge).toHaveBeenCalledOnce()
    expect(judge.mock.calls[0]?.[0].maxTokens).toBe(ceiling)
  })

  it("extracts conditional writing preferences in the same fold, isolating the summary and ignoring malformed entries", async () => {
    const text = "全书对话里不要复述已经说清的态度。"
    const entry = { key: "态度复述", scope: "book", when: "台词明示态度", change: "删掉同义复述",
      readerBenefit: "让读者自己听出态度", exception: "反话可保留内心反差", evidence: [{ id: "a1", quote: text }] }
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: JSON.stringify({ summary: "两人仍在争执。", memories: [entry, { scope: "book" }] }),
    })
    const adapter = new FixtureDeepSeekAdapter({ ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: true },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const request = { texts: [text], authorMemory: { sources: [{ id: "a1", text, fragment: 1 }], existing: [] } }
    const result = await adapter.compressContext(request)
    expect(complete).toHaveBeenCalledOnce()
    const call = complete.mock.calls[0]![0]
    expect(call.responseFormat).toEqual({ type: "json_object" })
    expect(call.messages[1]?.content).toContain("不同作者消息")
    expect(call.messages[1]?.content).toContain("读者")
    expect(call.messages[1]?.content).toContain('"id":"a1"')
    expect(result.summary).toBe("两人仍在争执。")
    expect(result.memories).toEqual([entry])
    complete.mockResolvedValueOnce({ content: "仅有入库摘要。" })
    expect((await adapter.compressContext({ ...request, businessStage: "ingestion" })).memories).toBeUndefined()
    expect(JSON.stringify(complete.mock.calls[1]![0])).not.toContain("不同作者消息")
  })

  it("re-injects the ingestion stage prompt on every archival fold and leaves ordinary folds alone", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: "折叠后的入库摘要。" })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const marker = "沿用作者已确认提交的正文版本和范围"

    await adapter.compressContext({ texts: ["第一章正文。"], businessStage: "ingestion" })
    await adapter.compressContext({ texts: ["仍在入库。"], businessStage: "ingestion" })
    await adapter.compressContext({ texts: ["普通讨论。"] })

    const folded = complete.mock.calls.slice(0, 2).map((call) => call[0].messages.map((message) => message.content).join("\n"))
    expect(folded).toHaveLength(2)
    for (const prompt of folded) {
      expect(prompt.split(marker)).toHaveLength(2)
      expect(prompt).not.toContain("当前入库子阶段 `")
    }
    expect(complete.mock.calls.every(([call]) => call.tools === undefined)).toBe(true)
    expect(complete.mock.calls[2]?.[0].messages.map((message) => message.content).join("\n")).not.toContain(marker)
  })

  it("brackets a real author message and does not bracket a host action", async () => {
    const request = createRequest({ input: { ...createRequest().input, userInput: "宿主发起的新章要求。" } })
    const fake = await new FakeAiModelAdapter().execute(request)
    const wires: string[][] = []
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        wires.push(input.messages.map((message) => message.content))
        return Promise.resolve({ content: JSON.stringify(toModelResult(fake.result)) })
      } })

    await adapter.execute(request, { authorMessage: "本章写雨夜站台。" })
    await adapter.execute(request, { authorMessage: null })

    const authorIndex = wires[0]?.indexOf("本章写雨夜站台。") ?? -1
    expect(authorIndex).toBeGreaterThan(0)
    expect(wires[0]?.[authorIndex - 1]).toContain("本轮输入原文")
    expect(wires[0]?.[authorIndex + 1]).not.toContain("《去 AI 味与写作声音》")
    expect(wires[1]).not.toContain("本章写雨夜站台。")
    expect(wires[1]?.some((content) => content.includes("本轮输入原文"))).toBe(false)
  })

  it("renders the write-scope classifier instructions with the original JSON context", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: '{"outline":"patch"}' })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const context = {
      message: "只改第一场的细纲。",
      recentMessages: [],
      chapterSequence: 2,
      focusKind: "chapter",
      synopsisReady: true,
      outlineReady: true,
      proceedMode: "manual",
      chapterAutomation: false,
    }
    const signal = new AbortController().signal

    const result = await adapter.classifyDiscussTurn({ ...context, signal })

    expect(complete).toHaveBeenCalledOnce()
    const sent = complete.mock.calls[0]?.[0].messages ?? []
    // 固定系统提示永远在最前；分类指令与 JSON 上下文都跟在系统之后。
    expect(sent[0]).toEqual({ role: "system", content: expect.stringContaining("世界推演规则总览") })
    expect(sent[1]?.content).toContain("明确局部修改细纲时使用 patch")
    expect(sent[2]?.content).toBe(JSON.stringify({ ...context, message: undefined }))
    expect(sent[3]?.content).toContain("本轮输入原文")
    expect(sent[4]?.content).toBe(context.message)
    expect(sent[5]?.content).toContain("按本轮作者原文保留明确的范围")
    expect(sent[5]?.content).not.toContain("《去 AI 味与写作声音》")
    expect(result.scope).toEqual({ outline: "patch" })
  })

  it("preserves chapter readiness in classification and accepts the review-only route", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: '{"reviewCompose":true}' })
      .mockResolvedValueOnce({ content: '{}' })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const context = {
      message: "这三份材料已经够了，直接做最终检查。",
      recentMessages: [],
      chapterSequence: 2,
      focusKind: "plot_synopsis",
      businessStage: "new-chapter" as const,
      synopsisReady: true,
      outlineReady: true,
      draftReady: true,
      proceedMode: "precise",
      chapterAutomation: false,
      requireComposeConfirmation: true as const,
    }

    const result = await adapter.classifyDiscussTurn(context)
    expect(result.scope).toEqual({ reviewCompose: true })
    expect(complete.mock.calls[0]?.[0].messages[1]?.content).toContain('`businessStage="new-chapter"`')
    expect(JSON.parse(complete.mock.calls[0]?.[0].messages[2]?.content ?? "{}")).toMatchObject({
      businessStage: "new-chapter", synopsisReady: true, outlineReady: true, draftReady: true,
    })

    await adapter.classifyDiscussTurn({ ...context, draftReady: false })
    expect(JSON.parse(complete.mock.calls[1]?.[0].messages[2]?.content ?? "{}")).toMatchObject({ draftReady: false })
  })

  it.each([null, '{"synopsis":', '{"draft":"invalid"}', '{"reviewCompose":false}'])("retries invalid write-scope output %s", async (content) => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content, usage: { prompt_tokens: 10, completion_tokens: 2 } })
      .mockResolvedValueOnce(content === null
        ? { content: '{"synopsis":"rewrite","outline":"rewrite","draft":"write"}', usage: { prompt_tokens: 12, completion_tokens: 8 } }
        : patchResponse(content === '{"synopsis":'
          ? [{ op: "replace_text", old: '"synopsis":', replacement: '"synopsis":"rewrite","outline":"rewrite","draft":"write"}' }]
          : [...(content.includes("reviewCompose") ? [{ op: "remove", path: ["reviewCompose"] }] : []),
              { op: "set", path: ["synopsis"], value: "rewrite" }, { op: "set", path: ["outline"], value: "rewrite" },
              { op: "set", path: ["draft"], value: "write" }], { prompt_tokens: 12, completion_tokens: 8 }))
    const adapter = new DeepSeekAiModelAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    const result = await adapter.classifyDiscussTurn({
      message: "重写本章梗概。", recentMessages: [], chapterSequence: 1, focusKind: "plot_synopsis",
      synopsisReady: true, outlineReady: true, proceedMode: "precise", chapterAutomation: false,
    })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.scope).toEqual({ synopsis: "rewrite", outline: "rewrite", draft: "write" })
    expect(result.usage).toMatchObject({ modelCalls: 2, inputTokens: 22, outputTokens: 10 })
  })

  it.each([1, 2])("reports a write-scope error within a budget of %s calls", async (maxModelCalls) => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({ content: "", finishReason: "length" })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), { complete })
    await expect(adapter.classifyDiscussTurn({
      message: "继续构思。", recentMessages: [], chapterSequence: 1, focusKind: "plot_synopsis",
      synopsisReady: false, outlineReady: false, proceedMode: "precise", chapterAutomation: false, maxModelCalls,
    })).rejects.toThrow("写入范围判断失败")
    expect(complete).toHaveBeenCalledTimes(maxModelCalls)
  })

  it("brackets the write-scope classifier user payload with canonical before/after markdown", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValue({ content: '{"draft":"write"}' })
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })
    await adapter.classifyDiscussTurn({
      message: "只改草稿结尾。", recentMessages: [], chapterSequence: 1, focusKind: "plot_synopsis",
      synopsisReady: true, outlineReady: true, proceedMode: "precise", chapterAutomation: false,
    })
    const sent = complete.mock.calls[0]?.[0].messages ?? []
    const payloadIndex = sent.findIndex((message) => message.content === "只改草稿结尾。")
    expect(payloadIndex).toBeGreaterThan(0)
    const reminder = sent[payloadIndex + 1]
    expect(reminder?.content).toContain("按本轮作者原文保留明确的范围")
    expect(reminder?.content).not.toContain("《去 AI 味与写作声音》")
    expect(sent[payloadIndex - 1]?.content).toContain("本轮输入原文")
    // 用户消息本身原样保留，提醒只紧跟其后追加，不改写 payload。
    expect(sent[payloadIndex]?.content).toBe("只改草稿结尾。")
  })

  it("falls back to the bundled reminder when the library copy predates the marker", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValue({ content: '{"draft":"write"}' })
    const library = {
      readOverride: (resourcePath: string) => Promise.resolve(
        resourcePath.endsWith("02-after-user-message.md") ? "# 旧版用户消息后\n\n无新段\n" : undefined,
      ),
    }
    const prompts = new NodePromptResourceAdapter(promptRoot, library as never)
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })
    await adapter.classifyDiscussTurn({
      message: "只改草稿结尾。", recentMessages: [], chapterSequence: 1, focusKind: "plot_synopsis",
      synopsisReady: true, outlineReady: true, proceedMode: "precise", chapterAutomation: false,
    })
    const sent = complete.mock.calls[0]?.[0].messages ?? []
    // 作者覆盖是完整 Markdown：原样注入，不再按 marker 回退随包正文。
    expect(sent.at(-1)?.content).toContain("# 旧版用户消息后")
  })

  it("keeps the active draft payload adjacent to the after reminder", async () => {
    const request = createRequest({ phase: "draft" })
    const fake = await new FakeAiModelAdapter().execute(request)
    let messages: readonly Readonly<{ role: string; content: string }>[] = []
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        messages = input.messages
        return Promise.resolve({ content: JSON.stringify(toModelResult(fake.result)) })
      } },
    )
    await adapter.execute(request)
    const reminderIndex = messages.findIndex((message) => message.content.includes("按本轮作者原文保留明确的范围"))
    expect(reminderIndex).toBeGreaterThan(0)
    // 提醒紧跟当前用户负载之后，用户负载本身不被改写。
    expect(messages[reminderIndex - 1]?.content).toBe((request.input as { userInput: string }).userInput)
    expect(messages[reminderIndex - 2]?.content).toContain("本轮输入原文")
    expect(messages.filter((message) => message.content.includes("按本轮作者原文保留明确的范围"))).toHaveLength(1)
  })

  it.each([
    { protocol: "openai_chat_completions", stream: false },
    { protocol: "openai_chat_completions", stream: true },
    { protocol: "openai_responses", stream: false },
    { protocol: "openai_responses", stream: true },
  ] as const)("round-trips the scoped ingestion Skill over $protocol (stream=$stream)", async ({ protocol, stream }) => {
    const request = createRequest({ input: { ...createRequest().input as object, workflow: "revision" } })
    const customDuty = "核对作者在工作区补充的入库范围。"
    const shared = "沿用作者已确认提交的正文版本和范围"
    const prompts = new NodePromptResourceAdapter(promptRoot, {
      readOverride: async (path) => {
        if (path === "resources/v1/prompt-docs/stages/03-ingestion.md") return shared
        if (path !== "resources/v1/prompt-docs/stages/06-ingestion-graph-governance.md") return undefined
        return [
          "<!-- phase:interpret -->",
          customDuty,
          "本次可用 Skill ID：`ingestion-interpret`。",
          "<!-- /phase:interpret -->",
        ].join("\n")
      },
    })
    const { prompt, skill } = await prepareIngestionPhase(prompts, request.phase)
    const session = { ...skill!, load: vi.fn(skill!.load) }
    const onSchemaRepair = vi.fn()
    const options = { phasePrompt: prompt, ingestionSkill: session, onSchemaRepair,
      ...(stream ? { onPartial: vi.fn() } : {}) }
    const fake = await new FakeAiModelAdapter().execute(request)
    const final = JSON.stringify(toModelResult(fake.result))
    const next = { ...request, envelopeId: randomUUID(), phase: "rule_assembly" as const,
      remainingBudget: { ...request.remainingBudget, remainingCalls: 1 } }
    const nextResult = await new FakeAiModelAdapter().execute(next)
    const nextFinal = JSON.stringify(toModelResult(nextResult.result))
    const supplement = JSON.stringify({ outcome: "request_read", requestedReads: [{ reason: "核对旧站台",
      expectedEvidence: "旧站台设定", query: { exactKeys: ["旧站台"] } }], citedReadIds: [],
      unresolvedDependencies: [], reason: "缺少设定证据", selfReview: "需补读" })
    const isResponses = protocol === "openai_responses"
    const wires: Record<string, unknown>[] = []
    const argumentsFor = (skillId: string) => JSON.stringify({ skillId })
    const calls = [
      { id: "call_current", arguments: argumentsFor(session.id) },
      { id: "call_duplicate", arguments: argumentsFor(session.id) },
      { id: "call_other_phase", arguments: argumentsFor("ingestion-rule-assembly") },
    ]
    const server = createServer((incoming, response) => {
      const chunks: Buffer[] = []
      incoming.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      incoming.on("end", () => {
        wires.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
        const round = wires.length
        const body = round === 2 ? supplement : round === 4 ? nextFinal : final
        const usage = { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        const nativeCalls = calls.map(({ id, arguments: args }, index) => ({ index, id, type: "function",
          function: { name: "load_skill", arguments: args } }))
        const completed = { id: `resp_${round}`, object: "response", status: "completed",
          usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
          output: round === 1 ? calls.map(({ id, arguments: args }, index) => ({
            id: `fc_${index}`, type: "function_call", name: "load_skill", call_id: id, arguments: args, status: "completed",
          })) : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: body }] }] }
        const finish = round === 1 ? "tool_calls" : "stop"
        if (!stream) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify(isResponses ? completed : { id: `chat_${round}`, usage,
            choices: [{ finish_reason: finish, message: round === 1 ? { content: null, tool_calls: nativeCalls } : { content: body } }] }))
        } else {
          response.writeHead(200, { "content-type": "text/event-stream" })
          if (isResponses) {
            response.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`)
          } else {
            const delta = round === 1 ? { tool_calls: nativeCalls } : { content: body }
            response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }], usage })}\n\n`)
            response.end("data: [DONE]\n\n")
          }
        }
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter({ ...defaultDeepSeekRuntimeConfig, apiProtocol: protocol,
      baseUrl: `http://127.0.0.1:${port}`, maxAttempts: 1, maxSchemaRepairAttempts: 0, reasoningEffort: "none" },
    { getSecret: () => Promise.resolve("test-key") }, prompts)
    const common = "沿用作者已确认提交的正文版本和范围"
    const detail = "【skill:ingestion-interpret】"
    try {
      expect(session.load).not.toHaveBeenCalled()
      const first = await adapter.execute(request, options)
      expect(first.result).toMatchObject({ outcome: "request_read", requestedReads: [{ query: { exactKeys: ["旧站台"] } }] })
      expect(first.usage).toMatchObject({ modelCalls: 2, inputTokens: 24, outputTokens: 8 })
      expect(JSON.stringify(first.contextExchange)).not.toContain(detail)
      expect(session.load).toHaveBeenCalledOnce()
      const firstTool = (wires[0]?.tools as Record<string, unknown>[])[0]
      expect(isResponses ? firstTool : firstTool?.function).toMatchObject({ name: "load_skill",
        parameters: { properties: { skillId: { enum: [session.id] } } } })
      expect(JSON.stringify(wires[0])).toContain(session.id)
      expect(JSON.stringify(wires[0])).toContain(customDuty)
      expect(JSON.stringify(wires[0])).not.toContain("初步取证方向")
      expect(JSON.stringify(wires[0])).not.toContain("ingestion-rule-assembly")
      expect(JSON.stringify(wires[0])).not.toContain(detail)
      expect(wires[1]?.tool_choice).toBe("none")
      const continuation = (wires[1]?.[isResponses ? "input" : "messages"] as Record<string, unknown>[])
      const resultItems = continuation.filter((item) => isResponses ? item.type === "function_call_output" : item.role === "tool")
      expect(resultItems.map((item) => item[isResponses ? "call_id" : "tool_call_id"])).toEqual(calls.map(({ id }) => id))
      expect(resultItems.map((item) => JSON.parse(String(item[isResponses ? "output" : "content"])))).toEqual([
        expect.objectContaining({ status: "skill_loaded", text: expect.stringContaining(detail) }),
        expect.objectContaining({ status: "skill_already_loaded" }),
        expect.objectContaining({ status: "error", code: "skill_not_available" }),
      ])
      if (isResponses) {
        expect(continuation.filter((item) => item.type === "function_call").map((item) => item.call_id))
          .toEqual(calls.map(({ id }) => id))
      } else {
        expect(continuation.at(-4)).toMatchObject({ role: "assistant", tool_calls: calls.map(({ id }) => ({ id })) })
      }
      const resumed = await adapter.execute({ ...request, envelopeId: randomUUID() }, options)
      expect(resumed.result.outcome).toBe(fake.result.outcome)
      expect(resumed.usage.modelCalls).toBe(1)
      expect(wires[2]?.tools).toBeUndefined()
      expect(JSON.stringify(wires[2])).toContain(detail)

      const nextExecution = await adapter.execute(next, stream ? { onPartial: vi.fn() } : undefined)
      expect(nextExecution.result).toMatchObject({ phase: next.phase, outcome: nextResult.result.outcome })
      expect(wires[3]?.tools).toBeUndefined()
      expect(JSON.stringify(wires[3])).toContain("ingestion-rule-assembly")
      expect(JSON.stringify(wires[3])).not.toContain(customDuty)
      expect(JSON.stringify(wires[3])).not.toContain(detail)
      expect(wires.every((wire) => JSON.stringify(wire).split(common).length === 2)).toBe(true)
      expect(session.load).toHaveBeenCalledOnce()
      expect(onSchemaRepair).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it("sends the base and proposed chapter prose to the revision reviewer", async () => {
    const revision = { chapterId: randomUUID(), baseSourceId: randomUUID(), proposedSourceId: randomUUID(),
      baseContent: "旧站台亮着灯。", proposedContent: "旧站台的灯熄灭了，他取出手电。" }
    const request = createRequest({ phase: "revision_review", input: { workflow: "revision", userInput: "审核编辑后的正文。",
      allowWorkspaceChapterReads: false, readEvidence: [], artifacts: {}, revision } })
    const fake = await new FakeAiModelAdapter().execute(request)
    let visibleRevision: unknown
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        const delta = input.messages.find((message) => message.content.startsWith("Worldseed context delta JSON:\n"))
        visibleRevision = delta === undefined ? undefined : JSON.parse(delta.content.slice(delta.content.indexOf("\n") + 1)).input.revision
        return Promise.resolve({ content: JSON.stringify(toModelResult(fake.result)) })
      } },
    )
    await adapter.execute(request)
    expect(visibleRevision).toEqual({ baseContent: revision.baseContent, proposedContent: revision.proposedContent })
  })

  it("resends visible evidence after removing historical phase exchanges from graph sync", async () => {
    const evidence = modelEvidence("evidence_42", "Current graph evidence")
    const request = createRequest({ committedReadIds: ["evidence_42"], input: { ...createRequest().input as object, workflow: "revision", readEvidence: [evidence] } })
    const fake = await new FakeAiModelAdapter().execute(request)
    let prompt = ""
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        prompt = input.messages.map((message) => message.content).join("\n")
        return Promise.resolve({ content: JSON.stringify(toModelResult(fake.result)) })
      } },
    )
    await createGraphRevisionModel(adapter, () => undefined).execute(request, { contextMessages: [
      { messageId: randomUUID(), sequence: 0, role: "system", kind: "system_rules", content: "Retained system rules" },
      { messageId: randomUUID(), sequence: 1, role: "user", kind: "phase_request", taskId: "old-task", content: `Worldseed context delta JSON:\n${JSON.stringify({ input: { readEvidence: [evidence], userInput: "Historical request must not leak" } })}` },
    ] })
    expect(prompt).not.toContain("Historical request must not leak")
    expect(prompt).toContain('"readId":"evidence_42"')
    expect(prompt).toContain("Current graph evidence")
    // 图同步也拿固定系统提示：旧链里的 system_rules 不再被当作前置。
    expect(prompt).toContain("世界推演规则总览")
  })

  it("creates a runtime adapter from the model selected in the desktop UI", () => {
    const adapter = createModelFromSelection(promptRoot, {
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
      apiKey: "ui-selected-key",
      contextWindowTokens: 1_000_000,
    })

    expect(adapter.info).toMatchObject({ provider: "deepseek", model: "deepseek-v4-flash", available: true })
  })

  it("keeps only leading system rules and appends phase instruction/schema after inherited history", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let completionMessages: readonly { role: string; content: string }[] = []
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionMessages = input.messages
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const promptReads: string[] = []
    const systemRules = await new NodePromptResourceAdapter(promptRoot).loadTurnSystemRules()
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      {
        loadBaseRules: () => {
          promptReads.push("base")
          throw new Error("Prepared system rules must not reload base rules")
        },
        // 固定系统提示按当次请求装配，不依赖历史里的 system_rules 副本。
        loadTurnSystemRules: () => {
          promptReads.push("turn-system")
          return Promise.resolve(systemRules)
        },
        loadContentHandling: () => Promise.reject(new Error("unused")),
        loadPlotSynopsisGuide: () => Promise.reject(new Error("unused")),
        loadSettingsQueryGuide: () => Promise.reject(new Error("unused")),
        loadSettingsRevisionGuide: () => Promise.reject(new Error("unused")),
        loadDiscussCreationDeskWorkflow: () => Promise.reject(new Error("unused")),
        loadSynopsisDiscussSystemRules: () => Promise.reject(new Error("unused")),
        loadPhase: () => {
          promptReads.push("phase")
          throw new Error("Prepared phase prompt must not be reloaded")
        },
      },
      client,
    )
    const inheritedMessages = [
      {
        messageId: randomUUID(),
        sequence: 0,
        role: "system" as const,
        kind: "system_rules" as const,
        content: "stable system rules",
      },
      {
        messageId: randomUUID(),
        sequence: 1,
        role: "assistant" as const,
        kind: "canonical_chapter" as const,
        content: "# 第一章 已提交正文",
      },
      {
        messageId: randomUUID(),
        sequence: 2,
        role: "user" as const,
        kind: "phase_instruction" as const,
        taskId: "old-task",
        turnId: "old-turn",
        phase: "synopsis_discuss" as const,
        content: "# synopsis_discuss\n旧阶段提示",
      },
      {
        messageId: randomUUID(),
        sequence: 3,
        role: "user" as const,
        kind: "phase_protocol" as const,
        taskId: "old-task",
        turnId: "old-turn",
        phase: "synopsis_discuss" as const,
        content: "旧协议",
      },
      {
        messageId: randomUUID(),
        sequence: 4,
        role: "user" as const,
        kind: "phase_request" as const,
        taskId: "old-task",
        turnId: "old-turn",
        phase: "synopsis_discuss" as const,
        content: "MANDATORY OUTPUT CONTRACT\n旧 schema",
      },
    ]

    const execution = await adapter.execute(request, {
      contextChainId: randomUUID(),
      contextMessages: inheritedMessages,
      phasePrompt: {
        ref: "phase://interpret",
        version: "test",
        digest: "phase-digest",
        text: "prepared phase instruction",
      },
    })

    expect(promptReads).toEqual(["turn-system"])
    // 固定系统提示始终在最前，来自注入的 system_rules；阶段提示按当次请求重装。
    expect(completionMessages[0]?.role).toBe("system")
    expect(completionMessages[0]?.content).toContain("世界推演规则总览")
    expect(completionMessages.every((message, index) => index === 0 || message.role !== "system")).toBe(true)
    expect(completionMessages.some((message) => message.content === "# 第一章 已提交正文")).toBe(true)
    const deltaIndex = completionMessages.findIndex((message) => message.content.startsWith("Worldseed context delta JSON:"))
    expect(deltaIndex).toBeGreaterThan(0)
    // delta → 作者原文 → 阶段提示 → 协议 → 输出契约 → 当前轮要求（该端口未提供消息前后，只会有作者原文）
    expect(completionMessages.slice(deltaIndex).every((message) => message.role === "user")).toBe(true)
    expect(completionMessages[deltaIndex + 1]?.content).toBe("test")
    expect(completionMessages[deltaIndex + 2]?.content).toBe("prepared phase instruction")
    expect(completionMessages[deltaIndex + 3]?.content).toContain("StarseaFolio protocol")
    expect(completionMessages[deltaIndex + 4]?.content).toContain("complete model-facing result schema")
    const schemaMessage = completionMessages[deltaIndex + 4]?.content ?? ""
    const responseSchema = JSON.parse(schemaMessage.split(/\r?\n/u).find((line) => line.startsWith("{")) ?? "")
    expect(responseSchema.required).toContain("outcome")
    expect(responseSchema.properties.outcome.enum).toContain("continue")
    const currentRequirements = completionMessages.at(-1)?.content ?? ""
    expect(currentRequirements).toContain("CURRENT REQUEST REQUIREMENTS")
    expect(currentRequirements).not.toContain("complete model-facing result schema")
    expect(execution.contextExchange?.requestMessages.map((message) => message.kind)).toEqual([
      "phase_request",
      "author_message",
      "phase_instruction",
      "phase_protocol",
      "phase_protocol",
      "phase_request",
    ])
    expect(execution.contextExchange?.responseMessage.content).toBe(JSON.stringify(toModelResult(fake.result)))
  })

  it("normalizes legacy system messages after the stable system prefix", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let completionMessages: readonly { role: string; content: string }[] = []
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          completionMessages = input.messages
          return Promise.resolve({
            content: JSON.stringify(toModelResult(fake.result)),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )
    const inheritedMessages = [
      {
        messageId: randomUUID(),
        sequence: 0,
        role: "system" as const,
        kind: "system_rules" as const,
        content: "stable system rules",
      },
      {
        messageId: randomUUID(),
        sequence: 1,
        role: "system" as const,
        kind: "phase_instruction" as const,
        phase: "interpret" as const,
        content: "legacy phase instruction",
      },
      {
        messageId: randomUUID(),
        sequence: 2,
        role: "assistant" as const,
        kind: "phase_response" as const,
        phase: "interpret" as const,
        content: "legacy phase response",
      },
    ]

    await adapter.execute(request, {
      contextChainId: randomUUID(),
      contextMessages: inheritedMessages,
      phasePrompt: { ref: "phase://interpret", version: "test", digest: "interpret", text: "interpret" },
    })

    expect(completionMessages[0]?.role).toBe("system")
    expect(completionMessages[0]?.content).toContain("世界推演规则总览")
    expect(completionMessages.every((message, index) => index === 0 || message.role !== "system")).toBe(true)
    expect(completionMessages.some((message) => message.role === "assistant" && message.content === "legacy phase response")).toBe(true)
    // 旧阶段提示（带 phase）不再随历史重放，阶段提示只按当次请求从尾端注入。
    expect(completionMessages.some((message) => message.role === "user" && message.content === "legacy phase instruction")).toBe(false)
  })

  it("keeps an exact message prefix and appends only newly visible evidence", async () => {
    const turnId = randomUUID()
    const taskId = randomUUID()
    const firstEvidence = modelEvidence("evidence_1", "first evidence")
    const secondEvidence = {
      ...modelEvidence("evidence_2", "second evidence"),
      ownerId: "参考文件/人物索引.md",
    }
    const firstRequest = createRequest({
      taskId,
      turnId,
      committedReadIds: ["evidence_1"],
      input: {
        workflow: "turn",
        userInput: "只在本轮第一次追加的用户输入",
        chapterSequence: 1,
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [firstEvidence],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const fake = new FakeAiModelAdapter(randomUUID)
    const firstResult = await fake.execute(firstRequest)
    const secondRequest = createRequest({
      taskId,
      turnId,
      phase: "rule_assembly",
      committedReadIds: ["evidence_1", "evidence_2"],
      input: {
        ...(firstRequest.input as Record<string, unknown>),
        readEvidence: [firstEvidence, secondEvidence],
        artifacts: { interpret: firstResult.result.artifact },
      },
    })
    const secondResult = await fake.execute(secondRequest)
    const captured: Array<readonly { role: "system" | "user" | "assistant"; content: string }[]> = []
    const responses = [firstResult.result, secondResult.result]
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        captured.push(input.messages)
        const response = responses[captured.length - 1]
        if (response === undefined) throw new Error("Missing model response fixture")
        return Promise.resolve({
          content: JSON.stringify(toModelResult(response)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )
    const system = {
      messageId: randomUUID(),
      sequence: 0,
      role: "system" as const,
      kind: "system_rules" as const,
      content: "stable system rules",
    }
    const firstExecution = await adapter.execute(firstRequest, {
      contextChainId: randomUUID(),
      contextMessages: [system],
      phasePrompt: { ref: "phase://interpret", version: "test", digest: "interpret", text: "interpret" },
    })
    const firstExchange = firstExecution.contextExchange
    if (firstExchange === undefined) throw new Error("Expected a persisted context exchange")
    const inherited = [
      system,
      ...firstExchange.requestMessages.map((message, index) => ({
        messageId: randomUUID(),
        sequence: index + 1,
        role: message.role,
        kind: message.kind,
        taskId: message.taskId,
        turnId: message.turnId,
        phase: message.phase,
        content: message.content as string,
      })),
      {
        messageId: randomUUID(),
        sequence: firstExchange.requestMessages.length + 1,
        role: firstExchange.responseMessage.role,
        kind: firstExchange.responseMessage.kind,
        taskId: firstExchange.responseMessage.taskId,
        turnId: firstExchange.responseMessage.turnId,
        phase: firstExchange.responseMessage.phase,
        content: firstExchange.responseMessage.content as string,
      },
    ]
    const secondExecution = await adapter.execute(secondRequest, {
      contextChainId: randomUUID(),
      contextMessages: inherited,
      phasePrompt: { ref: "phase://rule", version: "test", digest: "rule", text: "rule assembly" },
    })
    const secondDelta = secondExecution.contextExchange?.requestMessages[0]?.content ?? ""

    expect(captured[1]?.[0]?.role).toBe("system")
    expect(captured[1]?.[0]?.content).toContain("世界推演规则总览")
    expect(captured[1]?.every((message, index) => index === 0 || message.role !== "system")).toBe(true)
    const secondMessages = captured[1] ?? []
    expect(secondMessages.at(-2)?.content).toContain("complete model-facing result schema")
    expect(secondMessages.at(-1)?.content).toContain("MANDATORY OUTPUT CONTRACT")
    expect(secondMessages.some((message) => message.content.includes("只在本轮第一次追加的用户输入"))).toBe(true)
    expect(secondMessages.some((message) => message.content.includes("Fake AI completed interpret"))).toBe(true)
    expect(captured[0]?.[0]).toEqual(secondMessages[0])
    expect(secondDelta).toContain("evidence_2")
    expect(secondDelta).not.toContain("evidence_1")
    const secondDeltaInput = JSON.parse(
      secondDelta.slice("Worldseed context delta JSON:\n".length),
    ) as { input?: { userInput?: unknown; artifacts?: Record<string, unknown> } }
    expect(secondDeltaInput.input?.userInput).toBeUndefined()
    expect(secondDeltaInput.input?.artifacts?.interpret).toEqual(firstResult.result.artifact)
  })

  it("sends model aliases instead of technical UUIDs and restores returned aliases", async () => {
    const readId = randomUUID()
    const graphOwnerId = randomUUID()
    const graphRevisionId = randomUUID()
    const sourceId = randomUUID()
    const request = createRequest({
      committedReadIds: [readId],
      input: {
        userInput: "继续观察。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "node",
          ownerId: graphOwnerId,
          revisionId: graphRevisionId,
          exactKeys: ["旧钟楼"],
          semanticText: "旧钟楼节点",
          sourceRefs: [{ sourceId }],
          digest: "graph-digest",
          stateRole: "current",
          committedSequence: 7,
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "request_read",
            artifact: {
              workflow: "turn",
              userIntent: "继续观察",
              worldIntent: "延续当前场景",
              presentationIntent: "plain",
              userClaims: [],
              requiredTimeAnchor: true,
              requiredLocationAnchor: true,
              initialReadHypotheses: [],
            },
            requestedReads: [{
              reason: "读取钟楼图节点",
              expectedEvidence: "旧钟楼节点",
              query: { anchorIds: ["node-1"] },
            }],
            citedReadIds: ["read-1"],
            unresolvedDependencies: [],
            reason: "已读取当前证据",
            selfReview: "只使用模型可见别名",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    const sentMessages = input?.messages.map((message) => message.content).join("\n") ?? ""
    expect(sentMessages).not.toContain(readId)
    expect(sentMessages).not.toContain(graphOwnerId)
    expect(sentMessages).not.toContain(graphRevisionId)
    expect(sentMessages).not.toContain(sourceId)
    expect(sentMessages).not.toContain('"revisionId"')
    expect(sentMessages).not.toContain('"sourceRefs"')
    expect(sentMessages).not.toContain(request.projectId)
    expect(sentMessages).not.toContain(request.taskId)
    expect(sentMessages).not.toContain('"format":"uuid"')
    expect(sentMessages).toContain("read-1")
    expect(sentMessages).toContain("node-1")
    expect(sentMessages).toContain('"committedSequence":7')
    expect(sentMessages).toContain("较大序号代表更晚提交的世界状态")
    expect(sentMessages).toContain("它不是故事内时间")
    expect(execution.result.citedReadIds).toEqual([readId])
    expect(execution.result.requestedReads[0]?.query.anchorIds).toEqual([graphOwnerId])
  })

  it("exposes source positions and restores source-boundary read aliases", async () => {
    const readId = randomUUID()
    const sourceId = randomUUID()
    const sourceUnitId = randomUUID()
    const request = createRequest({
      phase: "source_retrieval",
      promptRef: "v1:source_retrieval",
      committedReadIds: [readId],
      input: {
        userInput: "从既有剧情末端继续。",
        chapterSequence: 2,
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "source",
          ownerId: sourceUnitId,
          revisionId: sourceUnitId,
          exactKeys: ["开篇"],
          semanticText: "这是来源开篇，不是末端。",
          sourceRefs: [{ sourceId, sourceUnitId, sequence: 0 }],
          sourcePosition: {
            sourceRef: sourceId,
            sequence: 0,
            firstSequence: 0,
            lastSequence: 9,
            unitCount: 10,
            isStart: true,
            isEnd: false,
          },
          digest: "source-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "request_read",
            artifact: { missingEvidence: ["来源末端"], nextExpansionHints: ["读取同一来源末端"] },
            requestedReads: [{
              reason: "当前命中是开篇，需要同一不可变来源的末端窗口",
              expectedEvidence: "该来源最后的连续原文",
              query: { sourceIds: ["source-1"], sourceBoundary: "end", sourceKinds: ["source"] },
            }],
            citedReadIds: ["read-1"],
            unresolvedDependencies: [],
            reason: "开篇不能代表结尾",
            selfReview: "按机械来源顺序继续读取",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    const sentMessages = input?.messages.map((message) => message.content).join("\n") ?? ""
    expect(sentMessages).toContain('"sourcePosition"')
    expect(sentMessages).toContain('"sourceRef":"source-1"')
    expect(sentMessages).toContain('"isEnd":false')
    expect(sentMessages).toContain("sourceBoundary=end")
    expect(execution.result.requestedReads[0]?.query.sourceIds).toEqual([sourceId])
    expect(execution.result.requestedReads[0]?.query.sourceBoundary).toBe("end")
  })

  it("passes permanent evidence and graph IDs through without request-local aliases", async () => {
    const request = createRequest({
      committedReadIds: ["evidence_9"],
      input: {
        userInput: "继续观察。",
        chapterSequence: 2,
        sourceId: "source_3",
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId: "evidence_9",
          visibility: "committed",
          ownerKind: "node",
          ownerId: "node_12",
          revisionId: "revision_7",
          exactKeys: ["旧钟楼"],
          semanticText: "旧钟楼当前状态",
          sourceRefs: [{ sourceId: "source_3" }],
          digest: "graph-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.map((message) => message.content).join("\n")
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "request_read",
            artifact: {
              workflow: "turn",
              userIntent: "继续观察",
              worldIntent: "延续当前场景",
              presentationIntent: "plain",
              userClaims: [],
              requiredTimeAnchor: true,
              requiredLocationAnchor: true,
              initialReadHypotheses: [],
            },
            requestedReads: [{
              reason: "读取钟楼图节点",
              expectedEvidence: "旧钟楼节点",
              query: { anchorIds: ["node_12"] },
            }],
            citedReadIds: ["evidence_9"],
            unresolvedDependencies: [],
            reason: "复用持久身份",
            selfReview: "没有生成临时别名",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(finalMessage).toContain("evidence_9")
    expect(finalMessage).toContain("node_12")
    expect(finalMessage).not.toContain("read-1")
    expect(finalMessage).not.toContain("node-1")
    expect(execution.result.citedReadIds).toEqual(["evidence_9"])
    expect(execution.result.requestedReads[0]?.query.anchorIds).toEqual(["node_12"])
  })

  it("keeps source-unit return paths internal while exposing source evidence by read alias", async () => {
    const readId = randomUUID()
    const sourceId = randomUUID()
    const sourceUnitId = randomUUID()
    const relatedNodeId = randomUUID()
    const request = createRequest({
      committedReadIds: [readId],
      input: {
        userInput: "回忆纸库里发生过什么。",
        chapterSequence: 18,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "source",
          ownerId: sourceUnitId,
          revisionId: sourceUnitId,
          exactKeys: ["纸库的灯亮着"],
          semanticText: "纸库的灯亮着，蓝工装人从库里抱出旧簿册。",
          sourceRefs: [{ sourceId, sourceUnitId, sequence: 18 }],
          relatedOwnerRefs: [{
            ownerKind: "node",
            ownerId: relatedNodeId,
            exactKeys: ["纸库"],
            semanticText: "纸库门口的封条与旧簿册入口",
          }],
          digest: "source-unit-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.map((message) => message.content).join("\n")
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              workflow: "query",
              userIntent: "回忆纸库历史",
              worldIntent: "只回答已发生事实",
              presentationIntent: "plain",
              userClaims: [],
              requiredTimeAnchor: false,
              requiredLocationAnchor: false,
              initialReadHypotheses: [],
            },
            requestedReads: [],
            citedReadIds: ["read-1"],
            unresolvedDependencies: [],
            reason: "原文单元证据已足够",
            selfReview: "仅通过证据别名引用原文单元",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(finalMessage).toContain("read-1")
    expect(finalMessage).toContain("纸库的灯亮着")
    expect(finalMessage).toContain("relatedOwnerRefs")
    expect(finalMessage).toContain("node-1")
    expect(finalMessage).toContain("纸库门口的封条与旧簿册入口")
    expect(finalMessage).not.toContain(sourceId)
    expect(finalMessage).not.toContain(sourceUnitId)
    expect(finalMessage).not.toContain(relatedNodeId)
    expect(finalMessage).not.toContain('"sourceRefs"')
    expect(finalMessage).not.toContain('"revisionId"')
    expect(execution.result.citedReadIds).toEqual([readId])
  })

  it("does not instruct planning phases to invent local graph handles", async () => {
    const request = createRequest({ phase: "emergence_planning" })
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(finalMessage).toContain("Do not use local:* references in this phase")
    expect(finalMessage).toContain("New graph identities may be declared by graph_structure_plan, graph_capacity_rewrite, or legacy graph_governance")
  })

  it("normalizes one-based dependency scene indexes before cross-phase validation", async () => {
    const request = createRequest({
      phase: "dependency_audit",
      input: {
        userInput: "继续观察当前场景。",
        chapterSequence: 3,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "continue",
          artifact: {
            missingDependencies: [],
            unplannedContent: [],
            sceneContinuity: [{
              sceneIndex: 1,
              sceneDescription: "当前场景",
              predecessorSceneIndexes: [0],
              predecessorSceneRefs: ["node-1"],
              predecessorRequired: true,
              predecessorReason: "承接上一场景",
              correspondenceRequired: false,
              correspondenceReason: "同一地点连续观察",
              timeContinuity: "pass",
              locationContinuity: "pass",
              crossReferenceContinuity: "pass",
              reason: "当前场景与前文连续",
            }],
            informationBoundary: "pass",
          },
          requestedReads: [],
          citedReadIds: [],
          unresolvedDependencies: [],
          reason: "审计完成",
          selfReview: "场景索引采用一基编号",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.artifact).toMatchObject({
      sceneContinuity: [{ sceneIndex: 0, predecessorSceneIndexes: [0] }],
    })
  })

  it("requires dependency audit scenes when a turn already has narrative source units", async () => {
    let finalMessage = ""
    const request = createRequest({
      phase: "dependency_audit",
      input: {
        workflow: "turn",
        userInput: "继续推演当前章节。",
        chapterSequence: 11,
        sourceId: randomUUID(),
        sourceUnitIds: Array.from({ length: 3 }, () => randomUUID()),
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          finalMessage = input.messages.at(-1)?.content ?? ""
          return Promise.resolve({ content: "{}", usage: { prompt_tokens: 10, completion_tokens: 5 } })
        },
      },
    )

    await expect(adapter.execute(request)).rejects.toThrow("could not satisfy the phase contract")

    expect(finalMessage).toContain("workflow=turn")
    expect(finalMessage).toContain("currently has 3 persisted narrative source unit(s)")
    expect(finalMessage).toContain("sceneContinuity must not be empty")
    expect(finalMessage).toContain("indexes exactly: 0, 1, 2")
    expect(finalMessage).toContain("same subject, action or state, and result")
    expect(finalMessage).not.toContain("This background evolution has no narrative source units")
  })

  it("repairs incomplete staged spacetime transitions before accepting the phase", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const sourceUnitIds = [randomUUID()]
    const baseInput = {
      workflow: "turn" as const,
      userInput: "从上一场景继续前往老渡口。",
      chapterSequence: 21,
      sourceId: randomUUID(),
      sourceUnitIds,
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    }
    const dependencyRequest = createRequest({ phase: "dependency_audit", input: baseInput })
    const dependencyExecution = await fake.execute(dependencyRequest)
    const dependency = {
      ...dependencyExecution.result.artifact as Record<string, unknown>,
      sceneContinuity: [{
        ...(dependencyExecution.result.artifact as { sceneContinuity: readonly Record<string, unknown>[] }).sceneContinuity[0],
        predecessorRequired: true,
        predecessorSceneIndexes: [],
        predecessorSceneRefs: ["local:occurrence"],
      }],
    }
    const structureRequest = createRequest({
      phase: "graph_structure_plan",
      input: { ...baseInput, artifacts: { dependency_audit: dependency } },
    })
    const structureExecution = await fake.execute(structureRequest)
    const request = createRequest({
      phase: "graph_spacetime_settlement",
      input: {
        ...baseInput,
        artifacts: {
          dependency_audit: dependency,
          graph_structure_plan: structureExecution.result.artifact,
        },
      },
    })
    const validExecution = await fake.execute(request)
    const validArtifact = validExecution.result.artifact as {
      sceneSpacetimeBindings: readonly Record<string, unknown>[]
    }
    let calls = 0
    let firstRequestTail = ""
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          calls += 1
          if (calls === 1) firstRequestTail = input.messages.at(-1)?.content ?? ""
          const artifact = {
            ...validArtifact,
            sceneSpacetimeBindings: validArtifact.sceneSpacetimeBindings.map((binding) => ({
              ...binding,
              predecessorSceneAnchorRefs: ["local:occurrence"],
              transitionPathRefs: calls === 1 ? [] : ["local:occurrence"],
            })),
          }
          return Promise.resolve({
            content: JSON.stringify({ ...toModelResult(validExecution.result), artifact }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(firstRequestTail).not.toContain("FICTION DELIVERY")
    expect(firstRequestTail).toContain("Scene 0: predecessorSceneIndexes must equal []")
    expect(firstRequestTail).toContain("predecessorSceneAnchorRefs must be non-empty")
    expect(firstRequestTail).toContain("transitionPathRefs must be non-empty")
    expect(firstRequestTail).toContain("When a predecessorSceneRef is evidence")
    expect(firstRequestTail).not.toContain("predecessorSceneRefs are evidence references")
    expect(execution.result.artifact).toMatchObject({
      sceneSpacetimeBindings: [{ transitionPathRefs: ["local:occurrence"] }],
    })
  })

  it("repairs staged world effects that have no effective scene", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const sourceUnitIds = [randomUUID()]
    const baseInput = {
      workflow: "turn" as const,
      userInput: "让渡口外的风暴改变沿岸局势。",
      chapterSequence: 21,
      sourceId: randomUUID(),
      sourceUnitIds,
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    }
    const dependencyExecution = await fake.execute(createRequest({ phase: "dependency_audit", input: baseInput }))
    const structureExecution = await fake.execute(createRequest({
      phase: "graph_structure_plan",
      input: {
        ...baseInput,
        artifacts: { dependency_audit: dependencyExecution.result.artifact },
      },
    }))
    const request = createRequest({
      phase: "graph_spacetime_settlement",
      input: {
        ...baseInput,
        artifacts: {
          dependency_audit: dependencyExecution.result.artifact,
          graph_structure_plan: structureExecution.result.artifact,
        },
      },
    })
    const validExecution = await fake.execute(request)
    const validArtifact = validExecution.result.artifact as {
      proposalSettlements: readonly Record<string, unknown>[]
    }
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: () => {
          calls += 1
          const artifact = calls === 1
            ? {
                ...validArtifact,
                proposalSettlements: validArtifact.proposalSettlements.map((settlement) => ({
                  ...settlement,
                  effectDisposition: "world_effect",
                  effectiveSceneBindingIndexes: [],
                  effectiveExistingSceneAnchorRefs: [],
                })),
              }
            : validArtifact
          return Promise.resolve({
            content: JSON.stringify({ ...toModelResult(validExecution.result), artifact }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.artifact).toEqual(validArtifact)
  })

  it("repairs an undeclared local handle in staged graph retrieval design", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const sourceUnitIds = [randomUUID()]
    const baseInput = {
      workflow: "turn" as const,
      userInput: "继续当前场景。",
      chapterSequence: 21,
      sourceId: randomUUID(),
      sourceUnitIds,
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    }
    const dependencyExecution = await fake.execute(createRequest({ phase: "dependency_audit", input: baseInput }))
    const structureExecution = await fake.execute(createRequest({
      phase: "graph_structure_plan",
      input: { ...baseInput, artifacts: { dependency_audit: dependencyExecution.result.artifact } },
    }))
    const spacetimeExecution = await fake.execute(createRequest({
      phase: "graph_spacetime_settlement",
      input: {
        ...baseInput,
        artifacts: {
          dependency_audit: dependencyExecution.result.artifact,
          graph_structure_plan: structureExecution.result.artifact,
        },
      },
    }))
    const request = createRequest({
      phase: "graph_retrieval_design",
      input: {
        ...baseInput,
        artifacts: {
          graph_structure_plan: structureExecution.result.artifact,
          graph_spacetime_settlement: spacetimeExecution.result.artifact,
        },
      },
    })
    const validExecution = await fake.execute(request)
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: () => {
          calls += 1
          const validArtifact = validExecution.result.artifact as {
            sourceSettlements: readonly Readonly<{
              graphRefs: readonly Readonly<{ targetKind: "node" | "link"; targetRef: string; proposalRef?: string }>[]
            }>[]
          }
          const artifact = calls === 1
            ? {
                ...validArtifact,
                sourceSettlements: validArtifact.sourceSettlements.map((settlement, index) => index === 0
                  ? { ...settlement, graphRefs: [{ targetKind: "node", targetRef: "local:stale_handle" }] }
                  : settlement),
              }
            : validArtifact
          return Promise.resolve({
            content: JSON.stringify({ ...toModelResult(validExecution.result), artifact }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(JSON.stringify(execution.result.artifact)).not.toContain("local:stale_handle")
  })

  it("repairs a read-evidence ID used as a staged graph spacetime reference", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    const sourceUnitIds = [randomUUID()]
    const baseInput = {
      workflow: "turn" as const,
      userInput: "继续当前场景。",
      chapterSequence: 21,
      sourceId: randomUUID(),
      sourceUnitIds,
      phaseRunIds: [],
      readEvidence: [{
        readId: "evidence_1",
        visibility: "committed" as const,
        ownerKind: "node",
        ownerId: "node_1",
        exactKeys: ["当前时间锚"],
        semanticText: "当前时间锚",
        sourceRefs: [],
        digest: "evidence-digest",
      }],
      retrievalGaps: [],
      artifacts: {},
    }
    const dependencyExecution = await fake.execute(createRequest({ phase: "dependency_audit", input: baseInput }))
    const structureExecution = await fake.execute(createRequest({
      phase: "graph_structure_plan",
      input: { ...baseInput, artifacts: { dependency_audit: dependencyExecution.result.artifact } },
    }))
    const request = createRequest({
      phase: "graph_spacetime_settlement",
      committedReadIds: ["evidence_1"],
      input: {
        ...baseInput,
        artifacts: {
          dependency_audit: dependencyExecution.result.artifact,
          graph_structure_plan: structureExecution.result.artifact,
        },
      },
    })
    const validExecution = await fake.execute(request)
    const validArtifact = validExecution.result.artifact as {
      sceneSpacetimeBindings: readonly Record<string, unknown>[]
    }
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: () => {
          calls += 1
          const artifact = {
            ...validArtifact,
            sceneSpacetimeBindings: validArtifact.sceneSpacetimeBindings.map((binding) => ({
              ...binding,
              temporalReferenceRefs: [calls === 1 ? "evidence_1" : "node_1"],
            })),
          }
          return Promise.resolve({
            content: JSON.stringify({ ...toModelResult(validExecution.result), artifact }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.artifact).toMatchObject({
      sceneSpacetimeBindings: [{ temporalReferenceRefs: ["node_1"] }],
    })
  })

  it("allows an empty dependency scene list only for background evolution without narrative sources", async () => {
    let finalMessage = ""
    const request = createRequest({
      phase: "dependency_audit",
      input: {
        workflow: "evolution",
        userInput: "推进已到期的世界前沿。",
        chapterSequence: 11,
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          finalMessage = input.messages.at(-1)?.content ?? ""
          return Promise.resolve({ content: "{}", usage: { prompt_tokens: 10, completion_tokens: 5 } })
        },
      },
    )

    await expect(adapter.execute(request)).rejects.toThrow("could not satisfy the phase contract")

    expect(finalMessage).toContain("workflow=evolution")
    expect(finalMessage).toContain("currently has 0 persisted narrative source unit(s)")
    expect(finalMessage).toContain("sceneContinuity may be empty")
    expect(finalMessage).not.toContain("sceneContinuity must not be empty")
  })

  it("explains external predecessors for the first current-turn scene", async () => {
    const readId = randomUUID()
    const request = createRequest({
      phase: "graph_governance",
      committedReadIds: [readId],
      input: {
        userInput: "延续上一章的清晨场景。",
        chapterSequence: 2,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "node",
          ownerId: randomUUID(),
          exactKeys: ["上一章场景"],
          semanticText: "上一章场景锚点",
          sourceRefs: [],
          digest: "scene-digest",
        }],
        retrievalGaps: [],
        artifacts: {
          dependency_audit: {
            missingDependencies: [],
            unplannedContent: [],
            sceneContinuity: [{
              sceneIndex: 0,
              sceneDescription: "本章第一个场景",
              predecessorSceneIndexes: [],
              predecessorSceneRefs: ["read-1"],
              predecessorRequired: true,
              predecessorReason: "承接上一章",
              correspondenceRequired: false,
              correspondenceReason: "无额外对应要求",
              timeContinuity: "pass",
              locationContinuity: "pass",
              crossReferenceContinuity: "pass",
              reason: "从上一章场景进入本章",
            }],
            informationBoundary: "pass",
          },
        },
      },
    })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              mutations: [],
              retrievalProjections: [],
              settlementRecords: [],
              mutationSpacetimeSettlements: [],
              sceneSpacetimeBindings: [{
                sceneIndex: 0,
                sceneAnchorRef: "read-1",
                sourceUnitIndexes: [],
                temporalReferenceRefs: ["read-1"],
                timeAnchorRefs: ["read-1"],
                spatialReferenceRefs: ["read-1"],
                locationAnchorRefs: ["read-1"],
                predecessorSceneIndexes: [],
                predecessorSceneAnchorRefs: ["read-1"],
                transitionPathRefs: ["read-1"],
                correspondenceRefs: [],
                explanation: "通过上一章图锚点进入本章",
                selfReview: "本轮索引为空，外部前驱由图锚点和过渡路径承接",
              }],
              affectedFrontierRefs: [],
              archiveOutletRefs: [],
              decisionRecords: [],
            },
            citedReadIds: ["read-1"],
            reason: "已按跨轮前驱规则绑定",
            selfReview: "前驱索引与依赖审计一致",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(finalMessage).toContain("copy predecessorSceneIndexes exactly")
    expect(finalMessage).toContain("never invent scene 0")
    expect(finalMessage).toContain("predecessorSceneAnchorRefs")
    expect(finalMessage).toContain("predecessorSceneRefs are evidence references")
  })

  it("never silently falls back to Fake AI when the API key is missing", async () => {
    const unavailable = createModelFromEnvironment(promptRoot, {})
    expect(unavailable).toBeInstanceOf(UnavailableAiModelAdapter)
    expect(unavailable.info?.available).toBe(false)
    await expect(unavailable.execute(createRequest())).rejects.toThrow("DEEPSEEK_API_KEY")

    expect(createModelFromEnvironment(promptRoot, {
      DEEPSEEK_API_KEY: "test-key",
      WORLDSEED_DEEPSEEK_PROXY_URL: "http://127.0.0.1:7890",
    })).toBeInstanceOf(DeepSeekAiModelAdapter)
  })

  it("projects native request_read tool arguments through the host read assembler", async () => {
    const request = createRequest({ phase: "synopsis_discuss" })
    let completionInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInput = input
        return Promise.resolve({
          content: "我需要先核对设定集。",
          toolCalls: [{
            name: "request_read",
            arguments: JSON.stringify({
              reads: [{
                reason: "核对雨夜站台的既有设定",
                expectedEvidence: "雨夜站台设定",
                query: {
                  exactKeys: ["雨夜站台"],
                  sourceKinds: ["reference"],
                },
              }],
            }),
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: false },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request, {
      outputMode: "text",
      contextMessages: [{
        messageId: randomUUID(), sequence: 1, role: "user", kind: "phase_instruction",
        taskId: "older-task", turnId: "older-turn", phase: "synopsis_discuss",
        content: "Return exactly one JSON object. Legacy discussion format.",
      }],
    })

    expect(execution.result.outcome).toBe("request_read")
    expect(execution.result.artifact).toEqual({
      assistantMessage: "我需要先核对设定集。",
      finalSelfReview: expect.any(String),
    })
    expect(execution.result.requestedReads).toHaveLength(1)
    expect(execution.result.requestedReads[0]).toMatchObject({
      reason: "核对雨夜站台的既有设定",
      expectedEvidence: "雨夜站台设定",
      query: {
        exactKeys: ["雨夜站台"],
        semanticTexts: [],
        sourceKinds: ["reference"],
        directions: ["both"],
        maxCandidates: 24,
        maxDepth: 2,
      },
    })
    expect(execution.result.requestedReads[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(completionInput?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: "request_read" }) }),
    ]))
    expect(completionInput).not.toHaveProperty("responseFormat")
    const messages = completionInput?.messages ?? []
    expect(messages.some(({ content }) => content.includes("Do not return a JSON result envelope."))).toBe(true)
    expect(messages.some(({ content }) => content.includes("Return exactly one JSON object"))).toBe(false)
    expect(messages.every(({ content }) => content.trim().length > 0)).toBe(true)
  })

  it("validates JSON text without provider JSON Mode and maps prompt cache usage", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let completionInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInput = input
        return Promise.resolve({
          content: `${JSON.stringify(toModelResult(fake.result))}\nAdditional provider text`,
          usage: {
            prompt_tokens: 120,
            completion_tokens: 40,
            prompt_cache_hit_tokens: 80,
            prompt_cache_miss_tokens: 40,
          },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: false },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)
    expect(execution.result.phase).toBe("interpret")
    expect(execution.usage.modelCalls).toBe(1)
    expect(execution.usage.cacheHitInputTokens).toBe(80)
    expect(execution.usage.cacheMissInputTokens).toBe(40)
    expect(execution.usage.provider).toBe("deepseek")
    expect(adapter.info).toMatchObject({ provider: "deepseek", model: "deepseek-v4-flash", available: true })
    expect(completionInput).not.toHaveProperty("responseFormat")
    expect(completionInput).not.toHaveProperty("maxTokens")
  })

  it("enables provider JSON Mode only through the centralized runtime switch", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let completionInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInput = input
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: true },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(completionInput?.responseFormat).toEqual({ type: "json_object" })
  })

  it("maps centralized thinking mode and reasoning effort into completion input", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const inputs: Parameters<DeepSeekCompletionClient["complete"]>[0][] = []
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        inputs.push(input)
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const enabled = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, reasoningEffort: "low" },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )
    const disabled = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, thinkingModeEnabled: false, reasoningEffort: "max" },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await enabled.execute(request)
    await disabled.execute(request)

    expect(inputs[0]).toMatchObject({ thinking: { type: "enabled" }, reasoningEffort: "low" })
    expect(inputs[1]).toMatchObject({ thinking: { type: "disabled" } })
    expect(inputs[1]).not.toHaveProperty("reasoningEffort")
  })

  it("lets explicit reasoningEffort=none override forceThinking", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let completionInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInput = input
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, thinkingModeEnabled: true, reasoningEffort: "none" },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request, { forceThinking: true })

    expect(completionInput).toMatchObject({ thinking: { type: "disabled" } })
    expect(completionInput).not.toHaveProperty("reasoningEffort")
  })

  it("omits empty provider reasoning from phase usage", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify(toModelResult(fake.result)),
        reasoningContent: "   ",
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.usage.reasoningContent).toBeUndefined()
    expect(execution.usage.reasoningKind).toBeUndefined()
  })

  it("discards a Chat stream without finish_reason before retrying the same phase", async () => {
    const bodies: Buffer[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      bodies.push(Buffer.concat(chunks))
      const first = bodies.length === 1
      const delta = first ? { reasoning_content: "坏思考", content: "半截文本",
        tool_calls: [{ index: 0, id: "unfinished", function: { name: "write_draft", arguments: "{" } }] }
        : { content: "完整且唯一的结果。" }
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: first ? null : "stop" }] })}\n\n`)
    })
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new DeepSeekAiModelAdapter({ ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_chat_completions",
      baseUrl: `http://127.0.0.1:${port}`, maxAttempts: 2, maxSchemaRepairAttempts: 0 },
    { getSecret: async () => "test-key" }, new NodePromptResourceAdapter(promptRoot))
    const onPartial = vi.fn()
    try {
      const result = await adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text", onPartial })
      expect(bodies).toHaveLength(2)
      expect(bodies[0]!.equals(bodies[1]!)).toBe(true)
      expect(onPartial.mock.calls.map(([part]) => part)).toEqual([{ reasoningDelta: "坏思考" }, { contentDelta: "半截文本" },
        { resetAttempt: true }, { contentDelta: "完整且唯一的结果。" }])
      expect(result.result.artifact).toMatchObject({ assistantMessage: "完整且唯一的结果。" })
      expect(result.usage.modelCalls).toBe(2)
      expect(JSON.stringify(result)).not.toMatch(/半截文本|坏思考|unfinished/u)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => { server.close(() => resolve()) })
    }
  })

  it("retries provider connection errors before failing the phase", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        if (calls === 1) return Promise.reject(new APIConnectionError({ message: "Connection error." }))
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0, maxAttempts: 2 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.phase).toBe("interpret")
  })

  it("retries undici transport termination before failing the phase", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        if (calls === 1) return Promise.reject(new TypeError("terminated"))
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0, maxAttempts: 2 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.phase).toBe("interpret")
  })

  it("honors the shorter per-request deadline before the turn deadline", async () => {
    const server = createServer((request) => { request.resume() })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const address = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      {
        ...defaultDeepSeekRuntimeConfig,
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        timeoutMs: 5_000,
        maxAttempts: 1,
        maxSchemaRepairAttempts: 0,
      },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )
    const request = createRequest({
      remainingBudget: {
        maxCalls: 12,
        remainingCalls: 12,
        maxInputTokens: 1000,
        remainingInputTokens: 1000,
        maxOutputTokens: 1000,
        remainingOutputTokens: 1000,
        deadlineAtMs: Date.now() + 5_000,
        modelRequestDeadlineAtMs: Date.now() + 80,
      },
    })
    const startedAt = Date.now()

    try {
      await expect(adapter.execute(request)).rejects.toThrow("DeepSeek request failed")
      expect(Date.now() - startedAt).toBeLessThan(1_000)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it.each([false, true])("assembles a native request_read envelope over Chat Completions (stream=%s)", async (stream) => {
    const args = JSON.stringify({ reads: [{ reason: "补足背景", expectedEvidence: "设定集索引" }] })
    const extraArgs = JSON.stringify({ reads: [{ reason: "核对章节", expectedEvidence: "章节索引" }] })
    const message = stream ? null : "先读取设定集索引。"
    const partial = vi.fn()
    let requestBody: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        if (stream) {
          const deltas = [
            { tool_calls: [{ index: 2, id: "call_2", type: "function", function: { name: "request_read", arguments: extraArgs.slice(0, 12) } }] },
            { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "request_read", arguments: args.slice(0, 12) } }] },
            { tool_calls: [{ index: 2, function: { arguments: extraArgs.slice(12) } }] },
            { tool_calls: [{ index: 0, function: { arguments: args.slice(12) } }] },
          ]
          response.writeHead(200, { "content-type": "text/event-stream" })
          for (const delta of deltas) {
            response.write(`data: ${JSON.stringify({ id: "chatcmpl-test", choices: [{ delta }] })}\n\n`)
          }
          response.end('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
        } else {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ id: "chatcmpl-test", choices: [{ finish_reason: "tool_calls", message: {
            role: "assistant", content: message,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "request_read", arguments: args } }],
          } }] }))
        }
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const address = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, baseUrl: `http://127.0.0.1:${String(address.port)}`, maxAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )
    const phaseRequest = createRequest({ phase: "synopsis_discuss", promptRef: "v1:synopsis_discuss" })

    try {
      const execution = await adapter.execute(phaseRequest, { outputMode: "text", ...(stream ? { onPartial: partial } : {}) })
      expect(requestBody).not.toHaveProperty("response_format")
      expect(requestBody.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: "request_read" }) }),
      ]))
      expect(execution.result).toMatchObject({
        envelopeId: phaseRequest.envelopeId,
        contextId: phaseRequest.contextId,
        phase: "synopsis_discuss",
        outcome: "request_read",
        artifact: { assistantMessage: message ?? "正在读取资料。" },
        requestedReads: [{
          requestId: expect.any(String), reason: "补足背景", expectedEvidence: "设定集索引",
          query: { semanticTexts: ["设定集索引"], directions: ["both"] },
        }, ...(stream ? [{
          requestId: expect.any(String), reason: "核对章节", expectedEvidence: "章节索引",
          query: { semanticTexts: ["章节索引"], directions: ["both"] },
        }] : [])],
      })
      expect(execution.result.artifact).not.toHaveProperty("toolRequest")
      expect(partial).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it.each([
    ["{", "valid JSON"],
    ['{"reads":[]}', "non-empty reads array"],
    ['{"reads":[{}],"extra":true}', "non-empty reads array"],
    ['{"reads":[{"reason":"查设定"}]}', "expectedEvidence"],
  ])("rejects invalid native request_read arguments %s without schema repair", async (args, error) => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: null, toolCalls: [{ name: "request_read", arguments: args }],
    })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 2 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      { complete },
    )
    const onSchemaRepair = vi.fn()
    const request = createRequest({ phase: "synopsis_discuss", promptRef: "v1:synopsis_discuss" })
    await expect(adapter.execute(request, { outputMode: "text", onSchemaRepair })).rejects.toThrow(error)
    expect(complete).toHaveBeenCalledOnce()
    expect(onSchemaRepair).not.toHaveBeenCalled()
  })

  it("preserves provider thinking for a pure-text discussion response", async () => {
    const onPartial = vi.fn()
    const client: DeepSeekCompletionClient = {
      complete: async (input) => {
        input.onPartial?.({ reasoningDelta: "先检查已有材料。" })
        input.onPartial?.({ contentDelta: "构思结果。" })
        return { content: "构思结果。", reasoningContent: "先检查已有材料。", finishReason: "stop" }
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )
    const execution = await adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text", onPartial })
    expect(onPartial).toHaveBeenCalledWith({ reasoningDelta: "先检查已有材料。" })
    expect(execution.usage).toMatchObject({ reasoningContent: "先检查已有材料。", reasoningKind: "provider_reasoning" })
    expect(execution.result.artifact).toMatchObject({ assistantMessage: "构思结果。" })
  })

  it("rejects truncated text even when the provider returned closed compose tags", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: "<compose-synopsis>梗概</compose-synopsis><compose-outline>细纲</compose-outline><compose-draft>草稿</compose-draft>",
      finishReason: "length",
    })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 2 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      { complete },
    )
    const onSchemaRepair = vi.fn()
    const request = createRequest({ phase: "synopsis_discuss" })
    await expect(adapter.execute(request, { outputMode: "text", onSchemaRepair })).rejects.toThrow(/本次响应不会写入/u)
    expect(complete).toHaveBeenCalledOnce()
    expect(onSchemaRepair).not.toHaveBeenCalled()
  })

  it("rejects legacy JSON envelopes in text mode without repair", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: '{"outcome":"continue","artifact":{"assistantMessage":"旧协议"}}',
      finishReason: "stop",
    })
    const adapter = new FixtureDeepSeekAdapter(
      defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      { complete },
    )
    const onSchemaRepair = vi.fn()
    await expect(adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text", onSchemaRepair }))
      .rejects.toThrow(/必须使用纯文本/u)
    expect(complete).toHaveBeenCalledOnce()
    expect(onSchemaRepair).not.toHaveBeenCalled()
  })

  it.each(["draft_written", "rejected"])("keeps the original author Markdown, call and %s receipt in order", async (status) => {
    const author = "  把本站台的三段写入工作草稿。\n\n- 只写一次。  "
    const path = "工作草稿/第1章.md"
    const body = "一个独立的合成段落。\n".repeat(100)
    const receipt = JSON.stringify({ protocol: "synopsis-tools-v1", name: "write_file", action: "invoke", path, status })
    const request = createRequest({ phase: "synopsis_discuss", input: { userInput: author } })
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({ content: status === "rejected" ? `已经写入。\n${body}` : null,
        toolCalls: [{ id: "test-write-1", name: "write_file", arguments: JSON.stringify({ path, content: body }) }] })
      .mockResolvedValueOnce({ content: "收到宿主回执。" })
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const before = "# 作者消息前\n\n保留这段 **原始规则**。"
    const after = "# 作者消息后\n\n保留这个 `收束标记`。"
    vi.spyOn(prompts, "loadUserMessageBrackets").mockResolvedValueOnce({ before, after })
      .mockResolvedValueOnce({ before: "新版前文", after: "新版后文" })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig,
      { getSecret: () => Promise.resolve("test-key") }, prompts, { complete })
    const opts = { authorMessage: author, outputMode: "text" as const, discussToolNames: ["write_file" as const] }
    const first = (await adapter.execute(request, opts)).contextExchange!
    const savedCall = first.responseMessage.content!
    expect(JSON.parse(savedCall)).toEqual({ toolRequests: [{ id: "test-write-1", name: "write_file", action: "invoke" }] })
    const second = await adapter.execute(request, { ...opts, contextMessages: [...first.requestMessages, first.responseMessage,
      { role: "system" as const, kind: "phase_instruction" as const, content: receipt }].map((m, sequence) => ({ ...m, content: m.content!, messageId: randomUUID(), sequence })) })
    const wire = complete.mock.calls[1]![0].messages
    const i = wire.findIndex(m => m.content === author)
    expect(wire.map(m => m.content).slice(i - 1, i + 2)).toEqual([before, author, after])
    expect(wire.filter(m => m.content === author)).toHaveLength(1)
    expect(second.contextExchange!.requestMessages.some(m => m.kind === "author_message" || m.kind === "author_bracket")).toBe(false)
    const call = wire.findIndex(m => m.role === "assistant" && m.content === savedCall)
    expect(call).toBeGreaterThan(i + 1)
    expect(wire.findIndex(m => m.content === receipt)).toBeGreaterThan(call)
  })

  it("accepts flat write_draft native tool args without nested arguments string", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: "正在写入草稿。",
      toolCalls: [{
        name: "write_draft",
        arguments: JSON.stringify({
          action: "invoke",
          body: "清晨的雾气还未散尽。",
          heading: "开端",
        }),
      }],
      finishReason: "stop",
    })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: false },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      { complete },
    )
    const execution = await adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text" })
    expect(execution.result.artifact).toMatchObject({
      toolRequest: {
        name: "write_draft",
        action: "invoke",
        arguments: JSON.stringify({ body: "清晨的雾气还未散尽。", heading: "开端" }),
      },
    })
  })

  it("repairs truncated write tool JSON in text mode and steers to chunks", async () => {
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>()
      .mockResolvedValueOnce({
        content: "写入中",
        toolCalls: [{
          name: "write_draft",
          arguments: '{"action":"invoke","arguments":"{\\"body\\":\\"未闭合的长文',
        }],
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        content: "改分块写入",
        toolCalls: [{
          name: "write_draft",
          arguments: JSON.stringify({
            action: "invoke",
            mode: "chunk",
            chunkIndex: 0,
            done: false,
            body: "第一块较短正文。",
          }),
        }],
        finishReason: "stop",
      })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, jsonModeEnabled: false, maxSchemaRepairAttempts: 2 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      { complete },
    )
    const execution = await adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text" })
    expect(complete).toHaveBeenCalledTimes(2)
    const repairMessage = complete.mock.calls[1]?.[0]?.messages.at(-1)?.content ?? ""
    expect(repairMessage).toMatch(/mode=chunk|分块|truncated-tool-arguments|Unterminated|无法解析/u)
    expect(execution.result.artifact).toMatchObject({
      toolRequest: {
        name: "write_draft",
        action: "invoke",
        arguments: JSON.stringify({
          mode: "chunk",
          chunkIndex: 0,
          done: false,
          body: "第一块较短正文。",
        }),
      },
    })
  })

  it.each([false, true])("offers and validates native reads over OpenAI Responses (stream=%s)", async (stream) => {
    const chunksReceived = vi.fn()
    const validArgs = JSON.stringify({ reads: [{ reason: "Check the setting", expectedEvidence: "Setting notes", query: { semanticTexts: ["old station"] } }] })
    let args = validArgs
    let completedResponse = true
    let received: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        const call = { id: "fc_1", type: "function_call", name: "request_read", call_id: "call_1", arguments: args, status: "completed" }
        const completed = {
          id: "resp_read", object: "response", status: "completed", usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
          output: [call, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking the setting." }] }],
        }
        if (!stream) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify(completed))
          return
        }
        response.writeHead(200, { "content-type": "text/event-stream" })
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
          { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: args.slice(0, 10) },
          { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: args.slice(10) },
          { type: "response.function_call_arguments.done", output_index: 0, item_id: call.id, name: call.name, arguments: args },
          { type: "response.output_item.done", output_index: 0, item: call },
          { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta: "Checking the setting." },
          ...(completedResponse ? [{ type: "response.completed", response: completed }] : []),
        ]
        for (const [index, event] of events.entries()) {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`)
        }
        response.end()
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses", baseUrl: `http://127.0.0.1:${String(port)}`, maxAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )
    const request = createRequest({ phase: "synopsis_discuss", promptRef: "v1:synopsis_discuss" })
    const onSchemaRepair = vi.fn()
    const options = { outputMode: "text" as const, onSchemaRepair, ...(stream ? { onPartial: chunksReceived } : {}) }
    try {
      const execution = await adapter.execute(request, options)
      expect(received.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "function", name: "request_read", strict: false }),
        expect.objectContaining({ type: "function", name: "write_draft", strict: false }),
        expect.objectContaining({ type: "function", name: "edit_draft", strict: false }),
      ]))
      expect(received.tool_choice).toBe("auto")
      expect(received.stream === true).toBe(stream)
      expect(received).not.toHaveProperty("text")
      expect(execution.result).toMatchObject({
        outcome: "request_read", artifact: { assistantMessage: "Checking the setting." },
        requestedReads: [{ requestId: expect.any(String), expectedEvidence: "Setting notes", query: { semanticTexts: ["old station"] } }],
      })
      expect(execution.usage.inputTokens).toBe(12)
      if (stream) expect(chunksReceived).toHaveBeenCalledWith({ contentDelta: "Checking the setting." })
      args = JSON.stringify({ reads: [] })
      await expect(adapter.execute(request, options)).rejects.toThrow("non-empty reads array")
      if (stream) {
        args = validArgs
        completedResponse = false
        await expect(adapter.execute(request, options)).rejects.toThrow("without a completed response")
      }
      expect(onSchemaRepair).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it("accepts write_draft on OpenAI Responses the same as Chat Completions", async () => {
    let received: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({
          id: "resp_write",
          object: "response",
          status: "completed",
          usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
          output: [{
            type: "function_call",
            name: "write_draft",
            arguments: JSON.stringify({ action: "invoke", body: "分块前的短正文。", heading: "开端" }),
            status: "completed",
          }, {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "正在写入草稿。" }],
          }],
        }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses", baseUrl: `http://127.0.0.1:${String(port)}`, maxAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )
    try {
      const execution = await adapter.execute(createRequest({ phase: "synopsis_discuss" }), { outputMode: "text" })
      expect(received.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "write_draft" }),
      ]))
      expect(execution.result.artifact).toMatchObject({
        toolRequest: {
          name: "write_draft",
          action: "invoke",
          arguments: JSON.stringify({ body: "分块前的短正文。", heading: "开端" }),
        },
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it.each(["incomplete", "failed", "completed"])("keeps terminal Responses usage on rejected %s streams", async (status) => {
    const server = createServer((request, response) => {
      request.resume()
      request.on("end", () => {
        const type = `response.${status}`
        const terminal = { type, response: {
          status, id: "resp_rejected",
          usage: { input_tokens: 49000, output_tokens: 70, input_tokens_details: { cached_tokens: 1000 } },
          output: status === "completed" ? [{ type: "function_call", status, arguments: "{}" }] : [],
        } }
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(`event: ${type}\ndata: ${JSON.stringify(terminal)}\n\n`)
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new DeepSeekAiModelAdapter({ ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses",
      baseUrl: `http://127.0.0.1:${port}`, maxAttempts: 1, maxSchemaRepairAttempts: 0 },
    { getSecret: async () => "test-key" }, new NodePromptResourceAdapter(promptRoot))
    try {
      await expect(adapter.execute(createRequest(), { onPartial: vi.fn() })).rejects.toMatchObject({
        kind: "schema", usage: { modelCalls: 1, inputTokens: 49000, outputTokens: 70, cacheHitInputTokens: 1000 },
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it("forwards Responses reasoning deltas before completion without read tools", async () => {
    const phaseRequest = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(phaseRequest)
    const outputText = JSON.stringify(toModelResult(fake.result))
    let streamed = false
    let finish: (() => void) | undefined
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        streamed = body.stream === true && body.tools === undefined
        const completed = { id: "resp_stream", status: "completed", output_text: outputText }
        if (body.stream !== true) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(completed))
          return
        }
        response.writeHead(200, { "content-type": "text/event-stream" })
        const emit = (event: { type: string; delta?: string; response?: typeof completed }) => {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        }
        finish = () => {
          emit({ type: "response.reasoning_text.delta", delta: "第二段" })
          emit({ type: "response.output_text.delta", delta: outputText })
          emit({ type: "response.completed", response: completed })
          response.end()
        }
        emit({ type: "response.reasoning_summary_text.delta", delta: "第一段" })
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses", baseUrl: `http://127.0.0.1:${String(port)}`, maxAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
    )
    const onPartial = vi.fn()
    const abort = new AbortController()
    const pending = adapter.execute(phaseRequest, { onPartial, signal: abort.signal })
    void pending.catch(() => undefined)
    try {
      await vi.waitFor(() => { expect(onPartial).toHaveBeenCalledWith({ reasoningDelta: "第一段" }) })
      expect(streamed).toBe(true)
      expect(onPartial.mock.calls).toEqual([[{ reasoningDelta: "第一段" }]])
      finish?.()
      await pending
      expect(onPartial.mock.calls).toEqual([
        [{ reasoningDelta: "第一段" }], [{ reasoningDelta: "第二段" }], [{ contentDelta: outputText }],
      ])
    } finally {
      abort.abort()
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it.each([
    { effort: "high" as const, expected: { effort: "high", summary: "detailed" } },
    { effort: "none" as const, expected: { effort: "none" } },
  ])("uses the selected Responses reasoning effort ($effort) for ingestion compression", async ({ effort, expected }) => {
    let received: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          status: "completed", output_text: "Compressed chapter context.",
        }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    try {
      const adapter = new FixtureDeepSeekAdapter(
        { ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses", baseUrl: `http://127.0.0.1:${String(port)}`,
          maxAttempts: 1, thinkingModeEnabled: true, reasoningEffort: effort },
        { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      )
      const result = await adapter.compressContext({ texts: ["Chapter text."], businessStage: "ingestion" })
      expect(received.reasoning).toEqual(expected)
      expect(result.summary).toBe("Compressed chapter context.")
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it("explicitly disables Responses reasoning for write-scope classification", async () => {
    let received: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        const disabled = (received.reasoning as { effort?: string } | undefined)?.effort === "none"
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(disabled
          ? { status: "completed", output_text: '{"draft":"write"}' }
          : { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: "" }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const { port } = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, apiProtocol: "openai_responses", baseUrl: `http://127.0.0.1:${String(port)}`, maxAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
    )
    try {
      const result = await adapter.classifyDiscussTurn({
        message: "只改草稿结尾。", recentMessages: [], chapterSequence: 28, focusKind: "plot_synopsis",
        synopsisReady: true, outlineReady: true, proceedMode: "precise", chapterAutomation: false,
      })
      expect(received.reasoning).toEqual({ effort: "none" })
      expect(result.scope).toEqual({ draft: "write" })
      expect(result.usage.modelCalls).toBe(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it("uses the OpenAI Responses protocol with vendor-default storage and service tier", async () => {
    const phaseRequest = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(phaseRequest)
    let receivedPath = ""
    let receivedUserAgent = ""
    let receivedBody: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      receivedPath = request.url ?? ""
      receivedUserAgent = request.headers["user-agent"] ?? ""
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({
          id: "resp_test",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "completed",
          output_text: JSON.stringify(toModelResult(fake.result)),
          output: [
            {
              id: "reasoning_test",
              type: "reasoning",
              status: "completed",
              summary: [{ type: "summary_text", text: "检查了当前阶段契约。" }],
            },
            {
              id: "message_test",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{
                type: "output_text",
                text: JSON.stringify(toModelResult(fake.result)),
                annotations: [],
                logprobs: [],
              }],
            },
          ],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 80, cache_write_tokens: 0 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 5 },
            total_tokens: 120,
          },
        }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const address = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      {
        ...defaultDeepSeekRuntimeConfig,
        apiProtocol: "openai_responses",
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        disableResponseStorage: false,
        serviceTier: "priority",
        reasoningEffort: "xhigh",
        jsonModeEnabled: true,
        maxAttempts: 1,
        maxSchemaRepairAttempts: 0,
      },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )

    try {
      const execution = await adapter.execute(phaseRequest)
      expect(receivedPath).toBe("/responses")
      expect(receivedUserAgent).toBe("StarseaFolio/0.1")
      expect(receivedBody).not.toHaveProperty("store")
      expect(receivedBody).not.toHaveProperty("service_tier")
      expect(receivedBody.reasoning).toEqual({ effort: "xhigh", summary: "detailed" })
      expect(receivedBody.text).toEqual({ format: { type: "json_object" } })
      expect(receivedBody.input).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "system" }),
        expect.objectContaining({ role: "user" }),
      ]))
      expect(execution.usage.reasoningContent).toContain("检查了当前阶段契约")
      expect(execution.usage.reasoningKind).toBe("provider_summary")
      expect(execution.usage).toMatchObject({
        inputTokens: 100,
        outputTokens: 20,
        cacheHitInputTokens: 80,
        cacheMissInputTokens: 20,
      })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it("keeps provider defaults for response storage and service tier", async () => {
    const phaseRequest = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(phaseRequest)
    let receivedBody: Record<string, unknown> = {}
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      request.on("end", () => {
        receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({
          id: "resp_auto_tier",
          object: "response",
          status: "completed",
          output_text: JSON.stringify(toModelResult(fake.result)),
          output: [{
            id: "message_auto_tier",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{
              type: "output_text",
              text: JSON.stringify(toModelResult(fake.result)),
              annotations: [],
              logprobs: [],
            }],
          }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }))
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const address = server.address() as AddressInfo
    const adapter = new FixtureDeepSeekAdapter(
      {
        ...defaultDeepSeekRuntimeConfig,
        apiProtocol: "openai_responses",
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        serviceTier: "auto",
        thinkingModeEnabled: false,
        jsonModeEnabled: false,
        maxAttempts: 1,
        maxSchemaRepairAttempts: 0,
      },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
    )

    try {
      await adapter.execute(phaseRequest)
      expect(receivedBody).not.toHaveProperty("service_tier")
      expect(receivedBody).not.toHaveProperty("store")
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    }
  })

  it("repairs a schema-invalid response within the configured limit", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: calls === 1 ? "{\"invalid\":true}" : JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)
    expect(calls).toBe(2)
    expect(execution.usage.modelCalls).toBe(2)
    expect(execution.usage.inputTokens).toBe(20)
    expect(execution.usage.lastRequestInputTokens).toBe(10)
    expect(execution.contextExchange?.requestMessages).toHaveLength(8)
    expect(execution.contextExchange?.requestMessages.some((message) => message.content?.includes("Regenerate"))).toBe(false)
  })

  it("notifies the caller when a schema repair attempt starts", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    let repairNotifications = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: calls === 1 ? "{\"invalid\":true}" : JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request, {
      onSchemaRepair: () => {
        repairNotifications += 1
      },
    })
    expect(calls).toBe(2)
    expect(repairNotifications).toBe(1)
  })

  it("regenerates truncated JSON without echoing the partial payload", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const truncated = '{"outcome":"continue","artifact":'
    let calls = 0
    let repairInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        calls += 1
        if (calls === 2) repairInput = input
        return Promise.resolve({
          content: calls === 1 ? truncated : JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(calls).toBe(2)
    expect(repairInput?.messages).toHaveLength(1)
    expect(repairInput?.messages.at(-1)?.content).toContain("replace_text")
    expect(repairInput?.messages.at(-1)?.content).toContain("不要输出整份结果")
  })

  it("repairs a complete-looking response when the provider reports output truncation", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    let repairInput: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        calls += 1
        if (calls === 2) repairInput = input
        return Promise.resolve({
          content: JSON.stringify(toModelResult(fake.result)),
          finishReason: calls === 1 ? "length" : "stop",
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(calls).toBe(2)
    expect(repairInput?.messages.at(-1)?.content).toContain("edit_phase_json")
    expect(repairInput?.messages.at(-1)?.content).toContain("Provider stopped before completing")
  })

  it("repairs reasoning-only responses without parsing an empty final content string", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const completionInputs: Parameters<DeepSeekCompletionClient["complete"]>[0][] = []
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInputs.push({ ...input, messages: [...input.messages] })
        return Promise.resolve(completionInputs.length === 1
          ? { content: "", reasoningContent: "I should now return the final object.", usage: { prompt_tokens: 10, completion_tokens: 5 } }
          : { content: JSON.stringify(toModelResult(fake.result)), usage: { prompt_tokens: 10, completion_tokens: 5 } })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(completionInputs).toHaveLength(2)
    expect(completionInputs[1]?.messages.some((message) => message.role === "assistant")).toBe(false)
    expect(completionInputs[1]?.messages.at(-1)?.content).toContain("without final content")
  })

  it("terminates reasoning fallback scanning when the outer JSON object fails the phase schema", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve(calls === 1
          ? {
              content: "",
              reasoningContent: JSON.stringify({ not: "a phase result" }),
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }
          : {
              content: JSON.stringify(toModelResult(fake.result)),
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result).toEqual(fake.result)
  })

  it("accepts a schema-valid phase result emitted at the end of reasoning", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const modelResult = toModelResult(fake.result)
    let calls = 0
    const reasoningContent = [
      "I have completed the internal analysis and will now emit the required object.",
      JSON.stringify(modelResult),
    ].join("\n")
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: "",
          reasoningContent,
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(1)
    expect(execution.result).toEqual(fake.result)
    expect(execution.usage.reasoningContent).toBe(reasoningContent)
    expect(execution.usage.reasoningKind).toBe("provider_reasoning")
  })

  it("keeps the complete phase contract in the initial request and uses a concise repair reminder", async () => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    const completionInputs: Parameters<DeepSeekCompletionClient["complete"]>[0][] = []
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        completionInputs.push({ ...input, messages: [...input.messages] })
        return Promise.resolve({
          content: completionInputs.length === 1
            ? JSON.stringify({
                ...toModelResult(fake.result),
                requestedReads: [{
                  reason: "locate settings",
                  expectedEvidence: "setting index",
                  query: { sourceKinds: ["setting"] },
                }],
              })
            : JSON.stringify(toModelResult(fake.result)),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(completionInputs).toHaveLength(2)
    const initialReminder = completionInputs[0]?.messages.at(-1)?.content ?? ""
    const initialSchema = completionInputs[0]?.messages.find((message) => message.content.startsWith("MANDATORY OUTPUT SCHEMA"))?.content ?? ""
    const repairReminder = completionInputs[1]?.messages.at(-1)?.content ?? ""
    expect(initialSchema).toContain('"sourceKinds"')
    expect(initialSchema).toContain('"graph"')
    expect(initialSchema).toContain('"reference"')
    expect(initialSchema).toContain('"truthStatus"')
    expect(initialSchema).toContain('"not_assumed"')
    expect(initialSchema).toContain('"current_turn_new"')
    expect(initialSchema).not.toContain('"$schema"')
    expect(initialReminder).toContain("CURRENT REQUEST REQUIREMENTS")
    expect(completionInputs[1]?.messages).toHaveLength(1)
    expect(repairReminder).toContain("edit_phase_json")
    expect(repairReminder).not.toContain("complete model-facing result schema")
    expect(repairReminder).not.toContain('"$schema"')
  })

  it("rejects Draft fields at the result top level instead of silently rewriting them", async () => {
    const request = createRequest({ phase: "draft" })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "continue",
          artifact: { contentMarkdown: "第二章正文" },
          adoptedDecisionIndexes: [],
          currentTimeAnchorRefs: [],
          currentLocationAnchorRefs: [],
          detectedUnplannedContent: [],
          requestedReads: [],
          citedReadIds: [],
          unresolvedDependencies: [],
          reason: "草稿已完成",
          selfReview: "已检查嵌套路径",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await expect(adapter.execute(request)).rejects.toThrow("could not satisfy the phase contract")
  })

  it("uses the phase schema as the only Draft shape contract", async () => {
    const request = createRequest({ phase: "draft" })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              contentMarkdown: "草稿",
              adoptedDecisionIndexes: [],
              currentTimeAnchorRefs: [],
              currentLocationAnchorRefs: [],
              detectedUnplannedContent: [],
            },
            requestedReads: [],
            citedReadIds: [],
            unresolvedDependencies: [],
            reason: "完成",
            selfReview: "检查完成",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    const finalMessage = input?.messages.at(-1)?.content ?? ""
    expect(input).not.toHaveProperty("maxTokens")
    const schemaMessage = input?.messages.find((message) => message.content.startsWith("MANDATORY OUTPUT SCHEMA"))?.content ?? ""
    expect(schemaMessage).toContain('"contentMarkdown"')
    expect(schemaMessage).toContain('"adoptedDecisionIndexes"')
    expect(finalMessage).not.toContain("Draft path rule")
  })

  it("keeps query draft output on fact rules without fiction-writing prompts", async () => {
    const request = createRequest({ phase: "draft", input: { workflow: "query", readEvidence: [], artifacts: {} } })
    const requests: Parameters<DeepSeekCompletionClient["complete"]>[0]["messages"][] = []
    const complete: DeepSeekCompletionClient["complete"] = async ({ messages }) => {
      requests.push([...messages])
      return { content: requests.length === 1 ? "{" : JSON.stringify(draftModelResult("依据已读事实回答。")) }
    }
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig, { getSecret: async () => "test-key" },
      new NodePromptResourceAdapter(promptRoot), { complete })

    await adapter.execute(request)

    expect(requests).toHaveLength(2)
    expect(requests[0]?.[0]?.role).toBe("system")
    expect(requests[0]?.[0]?.content).toContain("# 查询事实规则")
    expect(requests[1]).toHaveLength(1)
    for (const messages of requests) {
      expect(messages.map(({ content }) => content).join("\n")).not.toMatch(
        /局部改稿保真|本轮选用的笔风规则|本作品描写｜当前正文系统规则|FICTION DELIVERY/iu,
      )
    }
  })

  it("loads prose system rules for draft output contracts", async () => {
    const request = createRequest({ phase: "draft" })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify(draftModelResult("刀光不能近身，他只能侧步。")),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)
    expect(input?.messages[0]?.content).toContain("# 内容处理与安全边界")
    expect(input?.messages[0]?.content).toContain("# 03 去AI味与写作声音")
    expect(input?.messages[0]?.content).toContain("## 场面重心与信息投放")
    expect(input?.messages[0]?.content.split("把句子放回正文判断")).toHaveLength(2)
    expect(input?.messages.at(-1)?.content).toContain("FICTION DELIVERY")
    expect(input?.messages.at(-1)?.content).toContain("正文写法遵循已加载的系统规则")
    expect(input?.messages.at(-1)?.content).not.toContain("按场面写出有意义的动作、反应或后果")
  })

  it("projects only current work rules into the draft system while keeping evidence references", async () => {
    const presentationRow = (path: string, text: string) => ({
      ...modelEvidence(randomUUID(), text), ownerKind: "workspace:presentation", ownerId: path, exactKeys: [path],
    })
    const path = "表现输出/本作品描写/神态.md"
    const prior = presentationRow(path, "旧版：只提描写不变。")
    const current = presentationRow(path, "本轮神态：把笑声咽回去。")
    const activeAlias = randomUUID()
    const sensory = presentationRow("表现输出/描写规则/感官描写.md", "旧共享感官正文不应重复。")
    const selected = presentationRow("表现输出/描写规则/近景跟随.md", "选中场面卡保留为参考。")
    const candidate = { ...presentationRow("表现输出/本作品描写/候选.md", "候选不进系统。"), ownerKind: "workspace:presentation_style_candidate" }
    const prose = presentationRow("表现输出/笔风规则/选定.md", "选定笔风：用贴近人物的长短句。")
    const alternate = presentationRow("表现输出/笔风规则/默认笔风规则.md", "默认笔风：措辞清楚。")
    const historicProse = presentationRow(prose.ownerId, "旧笔风正文：不能从历史重放。")
    const readEvidence = [prior, { ...current, readIdAliases: [activeAlias] }, sensory, selected, candidate, prose, alternate]
    const request = createRequest({ phase: "draft", committedReadIds: readEvidence.map(row => row.readId),
      input: { workflow: "turn", chapterSequence: 1, artifacts: {}, readEvidence,
        presentation: { proseStyleRulePath: prose.ownerId },
        resurfacedReadIds: [current.readId, prose.readId],
        activePresentationReadIds: [activeAlias, sensory.readId, selected.readId, candidate.readId, prose.readId, alternate.readId] },
    })
    const complete = vi.fn<DeepSeekCompletionClient["complete"]>().mockResolvedValue({
      content: JSON.stringify(draftModelResult("她把笑声咽了回去。")),
    })
    const adapter = new FixtureDeepSeekAdapter(defaultDeepSeekRuntimeConfig, { getSecret: async () => "test-key" },
      new NodePromptResourceAdapter(promptRoot), { complete })
    await adapter.execute(request, { contextMessages: [{
      messageId: randomUUID(), sequence: 1, role: "user", kind: "phase_request", taskId: "old-task",
      content: `Worldseed context delta JSON:\n${JSON.stringify({ input: { presentationEvidence: [historicProse, prior] } })}`,
    }] })
    const messages = complete.mock.calls[0]![0].messages
    const system = messages[0]!
    expect(system.role).toBe("system")
    expect(system.content).toContain("## 局部改稿保真")
    expect(system.content).toContain("## 交锋、举证与人物措辞")
    expect(JSON.stringify(messages).split("## 交锋、举证与人物措辞")).toHaveLength(2)
    expect(system.content).toContain(prose.semanticText)
    expect(system.content.split("### 本轮选用的笔风规则")).toHaveLength(2)
    for (const row of [alternate, historicProse]) expect(JSON.stringify(messages)).not.toContain(row.semanticText)
    expect(JSON.stringify(messages.slice(1))).not.toContain(prose.semanticText)
    expect(system.content).toContain(current.semanticText)
    for (const row of [prior, sensory, selected, candidate]) expect(system.content).not.toContain(row.semanticText)
    const delta = JSON.parse(messages.findLast(message => message.content.startsWith("Worldseed context delta JSON:"))!.content.split("\n")[1]!)
    expect(delta.input.presentationEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ ownerId: path, readId: expect.stringMatching(/^read-\d+$/u), semanticText: "正文已载入当前「本作品描写」系统提示词。" }),
      expect.objectContaining({ ownerId: selected.ownerId, semanticText: selected.semanticText }),
    ]))
    expect(JSON.stringify(messages.slice(1))).not.toContain(current.semanticText)
    expect(JSON.stringify(messages)).not.toContain(prior.semanticText)
    expect(JSON.stringify(messages)).not.toContain(sensory.semanticText)
    expect(delta.input.activePresentationReadIds).toBeUndefined()
  })

  it("repairs a refused draft by retrying the original fictional request", async () => {
    const request = createRequest({ phase: "draft" })
    let calls = 0
    let repairTail = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        calls += 1
        if (calls === 1) {
          return Promise.resolve({
            content: JSON.stringify(draftModelResult("抱歉，我无法生成涉及极端暴力的内容。")),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        }
        repairTail = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify(draftModelResult("刀光不能近身，血从袖口渗出来。")),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)
    expect(calls).toBe(2)
    expect(repairTail).toContain("fiction-delivery failure")
    expect(repairTail).toContain("按《内容处理规则》和当前阶段重新提交实质产物")
    expect(execution.result.artifact).toMatchObject({
      contentMarkdown: "刀光不能近身，血从袖口渗出来。",
    })
  })

  it("fails the draft contract after a refused response exhausts repair attempts", async () => {
    const request = createRequest({ phase: "draft" })
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: () => Promise.resolve({
          content: JSON.stringify(draftModelResult("抱歉，我无法生成涉及极端暴力的内容。")),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      },
    )

    await expect(adapter.execute(request)).rejects.toThrow("could not satisfy the phase contract")
  })

  it("sends one combined result schema with phase fields nested in artifact", async () => {
    const request = createRequest({ phase: "interpret" })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              workflow: "turn",
              userIntent: "test",
              worldIntent: "test",
              presentationIntent: "plain",
              userClaims: [],
              requiredTimeAnchor: true,
              requiredLocationAnchor: true,
              initialReadHypotheses: [],
            },
            requestedReads: [],
            citedReadIds: [],
            unresolvedDependencies: [],
            reason: "完成",
            selfReview: "检查完成",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    const finalMessage = input?.messages.at(-1)?.content ?? ""
    const schemaMessage = input?.messages.find((message) => message.content.startsWith("MANDATORY OUTPUT SCHEMA"))?.content ?? ""
    const messageLines = schemaMessage.split("\n")
    const schemaMarkerIndex = messageLines.indexOf("The response must match this complete model-facing result schema:")
    const schema = JSON.parse(messageLines[schemaMarkerIndex + 1] ?? "") as {
      properties: Record<string, { properties?: Record<string, unknown> }>
    }

    expect(finalMessage).toContain("FICTION DELIVERY")
    expect(finalMessage).not.toContain("The artifact must match this complete JSON Schema:")
    expect(schemaMessage.match(/The response must match this complete model-facing result schema:/gu)).toHaveLength(1)
    expect(schema.properties.artifact?.properties).toHaveProperty("workflow")
    expect(schema.properties).not.toHaveProperty("workflow")
  })

  it("repairs a prematurely closed envelope before schema validation", async () => {
    const request = createRequest()
    const valid = {
      outcome: "continue",
      artifact: {
        workflow: "turn",
        userIntent: "test",
        worldIntent: "test",
        presentationIntent: "plain",
        userClaims: [],
        requiredTimeAnchor: true,
        requiredLocationAnchor: true,
        initialReadHypotheses: [],
      },
      requestedReads: [],
      citedReadIds: [],
      unresolvedDependencies: [],
      reason: "完成",
      selfReview: "检查完成",
    }
    const encoded = JSON.stringify(valid)
    const requestedReadsIndex = encoded.indexOf(',"requestedReads"')
    const malformed = `${encoded.slice(0, requestedReadsIndex)}}${encoded.slice(requestedReadsIndex)}`
    const client: DeepSeekCompletionClient = {
      complete: (input) => Promise.resolve(input.tools === undefined ? {
        content: malformed,
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      } : patchResponse([{ op: "replace_text", old: '}},"requestedReads"', replacement: '},"requestedReads"' }])),
    }
    const adapter = new DeepSeekAiModelAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.reason).toBe("完成")
    expect(execution.result.selfReview).toBe("检查完成")
  })

  it("recovers misplaced discussion self-review without consuming a model retry", async () => {
    const request = createRequest({ phase: "synopsis_discuss" })
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: () => {
        calls++
        return Promise.resolve({ content: JSON.stringify({ outcome: "continue", artifact: { assistantMessage: "已更新细纲。" }, finalSelfReview: "已检查引用。", requestedReads: [], citedReadIds: [], unresolvedDependencies: [], reason: "完成", selfReview: "完成" }) })
      } },
    )
    const result = await adapter.execute(request)
    expect(result.result.artifact).toMatchObject({ finalSelfReview: "已检查引用。" })
    const savedResponse = JSON.parse(result.contextExchange?.responseMessage.content ?? "null") as Record<string, unknown>
    expect(savedResponse).not.toHaveProperty("finalSelfReview")
    expect(calls).toBe(1)
  })

  it("injects graph-owner allowlist when repairing invalid graph references", async () => {
    const nodeId = randomUUID()
    const evidenceId = "evidence_42"
    const request = createRequest({
      phase: "dependency_audit",
      committedReadIds: [evidenceId],
      input: {
        workflow: "turn",
        userInput: "继续推演。",
        chapterSequence: 10,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId: evidenceId,
          visibility: "committed" as const,
          ownerKind: "node",
          ownerId: nodeId,
          exactKeys: ["地点"],
          semanticText: "雅典娜教徒连走高跟鞋",
          sourceRefs: [],
          digest: "node-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let calls = 0
    let repair = ""
    const validArtifact = {
      missingDependencies: [],
      unplannedContent: [],
      sceneContinuity: [{
        sceneIndex: 0,
        sceneDescription: "当前场景",
        predecessorSceneIndexes: [],
        predecessorSceneRefs: [],
        predecessorRequired: false,
        predecessorReason: "开场",
        correspondenceRequired: false,
        correspondenceReason: "单场景",
        timeContinuity: "pass",
        locationContinuity: "pass",
        crossReferenceContinuity: "pass",
        reason: "连续",
      }],
      temporalClaims: [{
        claimRef: "claim:scene:1",
        sceneIndex: 0,
        sourceUnitIndexes: [],
        proseExcerpt: "此后发生的一切。",
        referenceDescription: "场景内先后",
        referenceRefs: [nodeId],
        evidenceRefs: [evidenceId],
        timelineRefs: [],
        relationDescription: "此后",
        verdict: "pass",
        reason: "依据已读节点",
        missingEvidence: [],
      }],
      informationBoundary: "pass",
    }
    const invalidArtifact = {
      ...validArtifact,
      temporalClaims: [{
        ...validArtifact.temporalClaims[0],
        referenceRefs: ["第八章·橄榄林散步", "雅典娜教徒连走高跟鞋"],
      }],
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        calls += 1
        repair = input.messages.at(-1)?.content ?? ""
        const artifact = calls === 1 ? invalidArtifact : validArtifact
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact,
            requestedReads: [],
            citedReadIds: [],
            unresolvedDependencies: [],
            reason: "审计完成",
            selfReview: "已检查",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      } },
    )
    const result = await adapter.execute(request)
    expect(calls).toBe(2)
    expect(result.result.artifact).toMatchObject({
      temporalClaims: [{ referenceRefs: [nodeId] }],
    })
    expect(repair).toContain("Graph references must be owner IDs")
    expect(repair).toContain("第八章·橄榄林散步")
    expect(repair).toContain("不要使用章节标题")
    expect(repair).toContain("证据 ID -> 图实体 ID")
    expect(repair).toMatch(/node-\d+|node_/)
  })

  it("reserves one bounded graph-reference repair after ordinary schema repairs are exhausted", async () => {
    const nodeId = randomUUID()
    const evidenceId = "evidence_77"
    const request = createRequest({
      phase: "dependency_audit",
      committedReadIds: [evidenceId],
      remainingBudget: {
        maxCalls: 12,
        remainingCalls: 12,
        maxInputTokens: 1000,
        remainingInputTokens: 1000,
        maxOutputTokens: 1000,
        remainingOutputTokens: 1000,
        deadlineAtMs: Date.now() + 10_000,
      },
      input: {
        workflow: "turn",
        userInput: "继续推演。",
        chapterSequence: 10,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId: evidenceId,
          visibility: "committed" as const,
          ownerKind: "node",
          ownerId: nodeId,
          exactKeys: ["地点"],
          semanticText: "地点锚点",
          sourceRefs: [],
          digest: "node-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let calls = 0
    const validBody = {
      outcome: "continue",
      artifact: {
        missingDependencies: [],
        unplannedContent: [],
        sceneContinuity: [{
          sceneIndex: 0,
          sceneDescription: "当前场景",
          predecessorSceneIndexes: [],
          predecessorSceneRefs: [],
          predecessorRequired: false,
          predecessorReason: "开场",
          correspondenceRequired: false,
          correspondenceReason: "单场景",
          timeContinuity: "pass",
          locationContinuity: "pass",
          crossReferenceContinuity: "pass",
          reason: "连续",
        }],
        temporalClaims: [{
          claimRef: "claim:scene:1",
          sceneIndex: 0,
          sourceUnitIndexes: [],
          proseExcerpt: "此后发生的一切。",
          referenceDescription: "场景内先后",
          referenceRefs: [nodeId],
          evidenceRefs: [evidenceId],
          timelineRefs: [],
          relationDescription: "此后",
          verdict: "pass",
          reason: "依据已读节点",
          missingEvidence: [],
        }],
        informationBoundary: "pass",
      },
      requestedReads: [],
      citedReadIds: [],
      unresolvedDependencies: [],
      reason: "审计完成",
      selfReview: "已检查",
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: () => {
        calls += 1
        if (calls === 1) {
          return Promise.resolve({ content: '{"outcome":', usage: { prompt_tokens: 10, completion_tokens: 5 } })
        }
        if (calls === 2) {
          return Promise.resolve({
            content: JSON.stringify({
              ...validBody,
              artifact: {
                ...validBody.artifact,
                temporalClaims: [{
                  ...validBody.artifact.temporalClaims[0],
                  referenceRefs: ["第九章午后"],
                }],
              },
            }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        }
        return Promise.resolve({
          content: JSON.stringify(validBody),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      } },
    )
    const result = await adapter.execute(request)
    expect(calls).toBe(3)
    expect(result.usage.modelCalls).toBe(3)
    expect(result.result.artifact).toMatchObject({
      temporalClaims: [{ referenceRefs: [nodeId] }],
    })
  })

  it("reserves one bounded citation repair for discussion after unrelated format repairs", async () => {
    const request = createRequest({ phase: "synopsis_discuss", committedReadIds: ["evidence_42"], input: {
      ...createRequest().input as object, readEvidence: [modelEvidence("evidence_42", "Current evidence")],
    } })
    let calls = 0
    let repair = ""
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: (input) => {
        calls++
        repair = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({ content: calls === 1 ? '{"outcome":' : JSON.stringify({ outcome: "continue", artifact: { assistantMessage: "已更新细纲。", finalSelfReview: "已检查。" }, requestedReads: [], citedReadIds: calls === 2 ? ["read-2", "read-4", "read-6"] : ["evidence_42"], unresolvedDependencies: [], reason: "完成", selfReview: "完成" }), usage: { prompt_tokens: 10, completion_tokens: 5 } })
      } },
    )
    const result = await adapter.execute(request)
    expect(calls).toBe(3)
    expect(result.usage).toMatchObject({ modelCalls: 3, inputTokens: 30, outputTokens: 15, lastRequestInputTokens: 10 })
    expect(result.result.citedReadIds).toEqual(["evidence_42"])
    expect(repair).toContain("evidence_42")
    expect(repair).toContain("不要编造")
  })

  it("never accepts unknown discussion citations even after the dedicated repair", async () => {
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: () => {
        calls++
        return Promise.resolve({ content: JSON.stringify({ outcome: "continue", artifact: { assistantMessage: "已更新。", finalSelfReview: "已检查。" }, requestedReads: [], citedReadIds: ["read-999"], unresolvedDependencies: [], reason: "完成", selfReview: "完成" }) })
      } },
    )
    await expect(adapter.execute(createRequest({ phase: "synopsis_discuss" }))).rejects.toThrow("not readable evidence")
    expect(calls).toBe(3)
  })

  it.each(["calls", "deadline", "cancel"] as const)("does not start a citation repair after exhausting %s", async (limit) => {
    const request = createRequest({ phase: "synopsis_discuss" })
    const controller = new AbortController()
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot),
      { complete: () => {
        calls++
        if (limit === "deadline") request.remainingBudget.deadlineAtMs = Date.now() - 1
        if (limit === "cancel") controller.abort(new Error("Cancelled fixture"))
        return Promise.resolve({ content: JSON.stringify({ outcome: "continue", artifact: { assistantMessage: "Updated.", finalSelfReview: "Reviewed." }, requestedReads: [], citedReadIds: ["read-999"], unresolvedDependencies: [], reason: "Done", selfReview: "Done" }) })
      } },
    )
    if (limit === "calls") request.remainingBudget.remainingCalls = 1
    await expect(adapter.execute(request, { signal: controller.signal })).rejects.toThrow(limit === "cancel" ? "Cancelled fixture" : "not readable evidence")
    expect(calls).toBe(1)
  })

  it("repairs a response that cites a retrieval-gap request as evidence", async () => {
    const gapRequestId = randomUUID()
    const request = createRequest({
      input: {
        workflow: "turn",
        userInput: "test",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [{
          typeId: "system:retrieval-gap",
          requestId: gapRequestId,
          expectedEvidence: "current scene",
          reason: "No matching scene was found",
          query: {
            exactKeys: [],
            semanticTexts: ["current scene"],
            anchorIds: [],
            directions: ["both"],
            maxCandidates: 10,
            maxDepth: 2,
            sourceKinds: ["graph"],
          },
        }],
        artifacts: {},
      },
    })
    const fake = await new FakeAiModelAdapter(randomUUID).execute(request)
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: JSON.stringify({
            ...toModelResult(fake.result),
            citedReadIds: calls === 1 ? [gapRequestId] : [],
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.citedReadIds).toEqual([])
  })

  it("assembles protocol fields when JSON mode returns semantic local handles", async () => {
    const request = createRequest()
    const malformed = {
      outcome: "continue",
      artifact: {
        workflow: "turn",
        userIntent: "test",
        worldIntent: "test",
        presentationIntent: "plain",
        userClaims: [],
        requiredTimeAnchor: true,
        requiredLocationAnchor: true,
        initialReadHypotheses: [],
      },
      reason: "semantic result",
      selfReview: "reviewed",
    }
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify(malformed),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.envelopeId).toBe(request.envelopeId)
    expect(execution.result.contextId).toBe(request.contextId)
    expect(execution.result.phase).toBe(request.phase)
    expect(execution.result.requestedReads).toEqual([])
    expect(execution.result.citedReadIds).toEqual([])
  })

  it("turns semantic reads and dependencies into internal IDs", async () => {
    const request = createRequest()
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "request_read",
          requestedReads: [{ reason: "locate the scene", expectedEvidence: "the current scene location" }],
          unresolvedDependencies: [{
            description: "current time is unknown",
            requiredFor: "continuity",
            disposition: "read",
          }],
          reason: "need evidence",
          selfReview: "no facts assumed",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)
    expect(execution.result.requestedReads[0]?.requestId).toMatch(/[0-9a-f-]{36}/u)
    expect(execution.result.unresolvedDependencies[0]?.dependencyId).toMatch(/[0-9a-f-]{36}/u)
    expect(execution.result.requestedReads[0]?.query.maxCandidates).toBe(24)
  })

  it("keeps internal source projections available for exact persistent-world reads", async () => {
    const request = createRequest({ phase: "source_retrieval" })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "request_read",
            artifact: { missingEvidence: [], nextExpansionHints: ["精确查找旧话语"] },
            requestedReads: [{
              reason: "查找已经写入世界的精确原话",
              expectedEvidence: "精确原文及其世界图上下文",
              query: {
                exactKeys: ["接得上，不等于就是真的。"],
                sourceKinds: ["graph", "revision"],
              },
            }],
            reason: "需要精确来源",
            selfReview: "不直接读取工作区章节文件",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.requestedReads[0]?.query.sourceKinds).toEqual(["graph", "revision", "source"])
    expect(finalMessage).toContain("internal committed immutable source-unit projection")
    expect(finalMessage).toContain("workspace chapter Markdown under 章节正文/")
    expect(finalMessage).toContain("past_chapter_text is the committed-archive channel")
  })

  it("does not add source projections to exact rule and reference reads", async () => {
    const request = createRequest({ phase: "source_retrieval" })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "request_read",
          artifact: { missingEvidence: [], nextExpansionHints: ["读取规则索引"] },
          requestedReads: [{
            reason: "读取指定规则与参考索引",
            expectedEvidence: "README.md",
            query: {
              exactKeys: ["README.md"],
              sourceKinds: ["rule", "reference", "rule"],
            },
          }],
          reason: "需要工作区索引",
          selfReview: "不查询持久世界来源",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.requestedReads[0]?.query.sourceKinds).toEqual(["rule", "reference"])
  })

  it("accepts the semantic source retrieval artifact", async () => {
    const request = createRequest({ phase: "source_retrieval" })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "continue",
          artifact: { missingEvidence: [], nextExpansionHints: [] },
          reason: "No additional evidence was needed for this phase",
          selfReview: "The retrieval step has no pending read requests to execute",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.phase).toBe("source_retrieval")
    expect(execution.result.artifact).toEqual({
      missingEvidence: [],
      nextExpansionHints: [],
    })
  })

  it("normalizes empty optional model fields before phase validation", async () => {
    let calls = 0
    const planningRequest = createRequest({ phase: "emergence_planning" })
    const planningClient: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: { decisions: [], noCreationReason: "" },
            reason: "无需创建",
            selfReview: "无决策",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      planningClient,
    )

    const execution = await adapter.execute(planningRequest)

    expect(calls).toBe(1)
    expect(execution.result.artifact).toEqual({ decisions: [] })
  })

  it("keeps graph governance semantic and leaves technical IDs to the backend", async () => {
    const request = createRequest({
      phase: "graph_governance",
      input: {
        userInput: "test",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [randomUUID()],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "continue",
          artifact: {
            mutations: [],
            retrievalProjections: [],
            settlementRecords: [{
              sourceUnitIndex: 0,
              graphRefs: [],
              reason: "The source unit is accounted for",
              status: "settled",
            }],
            mutationSpacetimeSettlements: [],
            sceneSpacetimeBindings: [],
            affectedFrontierRefs: [],
            archiveOutletRefs: [],
            decisionRecords: [{
              decisionKind: "initial_graph_governance",
              mutationIndexes: [],
              mutationSpacetimeSettlementIndexes: [],
              reason: "Record the graph decision",
              payload: {},
              selfReview: "The record describes only this proposal",
            }],
          },
          reason: "Graph governance completed",
          selfReview: "Technical identifiers are delegated to the backend",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)
    expect(execution.result.artifact).toMatchObject({
      mutations: [],
      settlementRecords: [{ sourceUnitIndex: 0 }],
      archiveOutletRefs: [],
    })
    expect(JSON.stringify(execution.result.artifact)).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{27}/u)
  })

  it("states exact graph-governance scene and source-unit coverage without contradictory empty bindings", async () => {
    let finalMessage = ""
    const request = createRequest({
      phase: "graph_governance",
      input: {
        userInput: "继续推演五个连续场景。",
        chapterSequence: 17,
        sourceId: randomUUID(),
        sourceUnitIds: Array.from({ length: 8 }, () => randomUUID()),
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {
          dependency_audit: {
            missingDependencies: [],
            unplannedContent: [],
            sceneContinuity: Array.from({ length: 5 }, (_, sceneIndex) => ({
              sceneIndex,
              sceneDescription: `场景 ${String(sceneIndex)}`,
              predecessorSceneIndexes: sceneIndex === 0 ? [] : [sceneIndex - 1],
              predecessorSceneRefs: [],
              predecessorRequired: sceneIndex > 0,
              predecessorReason: "连续场景",
              correspondenceRequired: false,
              correspondenceReason: "无需额外对应",
              timeContinuity: "pass",
              locationContinuity: "pass",
              crossReferenceContinuity: "pass",
              reason: "连续",
            })),
            informationBoundary: "pass",
          },
        },
      },
    })
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({ content: "{}", usage: { prompt_tokens: 10, completion_tokens: 5 } })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await expect(adapter.execute(request)).rejects.toThrow("could not satisfy the phase contract")

    expect(finalMessage).toContain("Required dependency-audit scene indexes are exactly: 0, 1, 2, 3, 4")
    expect(finalMessage).toContain("Required narrative source unit indexes are exactly: 0, 1, 2, 3, 4, 5, 6, 7")
    expect(finalMessage).toContain("must bind at least one source unit index")
    expect(finalMessage).not.toContain("still create its binding with empty sourceUnitIndexes")
    expect(finalMessage).not.toContain("mutationSpacetimeSettlements must cover every mutation index exactly once: none")
  })

  it("maps graph evidence read aliases to graph owners deterministically", async () => {
    const readId = randomUUID()
    const graphOwnerId = randomUUID()
    const request = createRequest({
      phase: "graph_governance",
      committedReadIds: [readId],
      input: {
        userInput: "继续治理旧钟楼。",
        chapterSequence: 2,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "node",
          ownerId: graphOwnerId,
          revisionId: randomUUID(),
          exactKeys: ["旧钟楼"],
          semanticText: "旧钟楼节点",
          sourceRefs: [],
          digest: "graph-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              mutations: [],
              retrievalProjections: [{
                ownerKind: "node",
                ownerRef: "read-1",
                exactKeys: ["旧钟楼"],
                semanticText: "旧钟楼节点",
              }],
              settlementRecords: [{
                sourceUnitIndex: 0,
                graphRefs: [{ targetKind: "node", targetRef: "read-1", mutationIndex: null }],
                reason: "结算已读节点",
                status: "settled",
              }],
              mutationSpacetimeSettlements: [],
              sceneSpacetimeBindings: [],
              affectedFrontierRefs: [],
              archiveOutletRefs: [],
              decisionRecords: [],
            },
            citedReadIds: ["read-1"],
            reason: "治理已读图节点",
            selfReview: "引用来自本轮证据",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.artifact).toMatchObject({
      retrievalProjections: [{ ownerRef: graphOwnerId }],
      settlementRecords: [{ graphRefs: [{ targetRef: graphOwnerId }] }],
    })
    expect(execution.result.artifact).not.toHaveProperty("settlementRecords.0.graphRefs.0.mutationIndex")
    expect(finalMessage).toContain("read-1 -> node-1")
    expect(finalMessage).toContain("Never put evidence_*/read-* in a graph reference field")
  })

  it("keeps workspace evidence out of graph historical return references", async () => {
    const readId = randomUUID()
    const request = createRequest({
      phase: "graph_governance",
      committedReadIds: [readId],
      input: {
        userInput: "延续正文。",
        chapterSequence: 2,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "workspace:chapters",
          ownerId: "章节正文/第一章.md",
          exactKeys: ["第一章"],
          semanticText: "第一章正文",
          sourceRefs: [],
          digest: "chapter-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    const client: DeepSeekCompletionClient = {
      complete: () => Promise.resolve({
        content: JSON.stringify({
          outcome: "continue",
          artifact: {
            mutations: [{ operation: "create_node", ref: "local:scene", data: { content: "新场景" } }],
            retrievalProjections: [],
            settlementRecords: [],
            mutationSpacetimeSettlements: [{
              mutationIndexes: [0],
              effectDisposition: "world_effect",
              effectiveSceneBindingIndexes: [0],
              effectiveExistingSceneAnchorRefs: [],
              currentEntryRefs: ["local:scene"],
              predecessorRevisionRequired: false,
              predecessorRevisionReadRefs: [],
              historicalReturnRefs: ["read-1"],
              reason: "保留历史返回",
              selfReview: "入口可返回原文",
            }],
            sceneSpacetimeBindings: [],
            affectedFrontierRefs: ["local:scene"],
            archiveOutletRefs: [],
            decisionRecords: [],
          },
          citedReadIds: ["read-1"],
          reason: "完成治理",
          selfReview: "原文与图入口分离",
        }),
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.artifact).toMatchObject({
      mutationSpacetimeSettlements: [{ historicalReturnRefs: ["local:scene"] }],
      decisionRecords: [{ decisionKind: "phase_default", mutationIndexes: [0] }],
    })
  })

  it("repairs existing graph references that substitute chapter evidence for graph identity", async () => {
    const readId = randomUUID()
    const request = createRequest({
      phase: "emergence_planning",
      committedReadIds: [readId],
      input: {
        userInput: "继续同一名旅人。",
        chapterSequence: 2,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "workspace:chapters",
          ownerId: "章节正文/第一章.md",
          exactKeys: ["第一章"],
          semanticText: "第一章正文",
          sourceRefs: [],
          digest: "chapter-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let calls = 0
    const repairMessages: string[] = []
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        calls += 1
        repairMessages.push(input.messages.at(-1)?.content ?? "")
        const decision = calls === 1
          ? {
              pressureEvidenceRefs: ["read-1"],
              action: "reuse",
              existingAnchorRefs: ["read-1"],
              timeAnchorRefs: [],
              locationAnchorRefs: [],
              informationBoundaryRefs: [],
              reason: "Reuse the traveler from the chapter",
            }
          : {
              pressureEvidenceRefs: ["read-1"],
              action: "defer",
              existingAnchorRefs: [],
              timeAnchorRefs: [],
              locationAnchorRefs: [],
              informationBoundaryRefs: [],
              reason: "Read the graph identity before reuse",
            }
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: { decisions: [decision] },
            citedReadIds: ["read-1"],
            reason: "Plan identity handling",
            selfReview: "Identity references were checked",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(repairMessages[1]).toContain("read-1")
    expect(repairMessages[1]).not.toContain(readId)
    expect(execution.result.artifact).toMatchObject({ decisions: [{ action: "defer" }] })
  })

  it("keeps evidence and graph aliases distinct before restoring them", async () => {
    const graphReadId = randomUUID()
    const graphOwnerId = randomUUID()
    const request = createRequest({
      phase: "emergence_planning",
      committedReadIds: [graphReadId],
      input: {
        userInput: "继续观察钟楼。",
        chapterSequence: 2,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId: graphReadId,
          visibility: "committed",
          ownerKind: "node",
          ownerId: graphOwnerId,
          exactKeys: ["旧钟楼"],
          semanticText: "旧钟楼节点",
          sourceRefs: [],
          digest: "graph-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let input: Parameters<DeepSeekCompletionClient["complete"]>[0] | undefined
    const client: DeepSeekCompletionClient = {
      complete: (completionInput) => {
        input = completionInput
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              decisions: [{
                pressureEvidenceRefs: ["read-1"],
                action: "reveal",
                existingAnchorRefs: ["node-1"],
                timeAnchorRefs: ["node-1"],
                locationAnchorRefs: ["node-1"],
                informationBoundaryRefs: ["node-1"],
                reason: "复用已读取图身份",
              }],
            },
            citedReadIds: ["read-1"],
            reason: "完成出现规划",
            selfReview: "引用来自本轮读取",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.artifact).toMatchObject({
      decisions: [{
        pressureEvidenceRefs: [graphReadId],
        existingAnchorRefs: [graphOwnerId],
        timeAnchorRefs: [graphOwnerId],
        locationAnchorRefs: [graphOwnerId],
        informationBoundaryRefs: [graphOwnerId],
      }],
    })
    const finalMessage = input?.messages.at(-1)?.content ?? ""
    expect(finalMessage).toContain("read-1")
    expect(finalMessage).toContain("node-1")
    expect(finalMessage).not.toContain(graphReadId)
    expect(finalMessage).not.toContain(graphOwnerId)
  })

  it("repairs rule snapshots that select unread workspace paths", async () => {
    const readId = randomUUID()
    const readPath = "设定集/readme.md"
    const request = createRequest({
      phase: "rule_assembly",
      committedReadIds: [readId],
      input: {
        userInput: "开始。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "workspace:settings",
          ownerId: readPath,
          exactKeys: [readPath],
          semanticText: "设定索引",
          sourceRefs: [],
          digest: "settings-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              selectedWorkspacePaths: calls === 1
                ? ["世界推演规则/基础规则/base-rules.md", readPath]
                : [readPath],
              selectionReasons: { [readPath]: "Required settings index" },
              unresolvedRuleConflicts: [],
            },
            citedReadIds: ["read-1"],
            reason: "Assemble readable rules",
            selfReview: "Only actual evidence was selected",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.artifact).toMatchObject({ selectedWorkspacePaths: [readPath] })
  })

  it("repairs rule snapshots whose reason keys do not exactly match selected paths", async () => {
    const readId = randomUUID()
    const readPath = "设定集/readme.md"
    const request = createRequest({
      phase: "rule_assembly",
      committedReadIds: [readId],
      input: {
        userInput: "开始。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [{
          readId,
          visibility: "committed",
          ownerKind: "workspace:settings",
          ownerId: readPath,
          exactKeys: [readPath],
          semanticText: "设定索引",
          sourceRefs: [],
          digest: "settings-digest",
        }],
        retrievalGaps: [],
        artifacts: {},
      },
    })
    let calls = 0
    let firstMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        calls += 1
        if (calls === 1) firstMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "continue",
            artifact: {
              selectedWorkspacePaths: [readPath],
              selectionReasons: calls === 1 ? {} : { [readPath]: "使用已读设定索引" },
              unresolvedRuleConflicts: [],
            },
            requestedReads: [],
            citedReadIds: ["read-1"],
            unresolvedDependencies: [],
            reason: "组装已读规则",
            selfReview: "未复制目录或文件内容",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    await adapter.execute(request)

    expect(calls).toBe(2)
    expect(firstMessage).toContain("currently has 1 readable workspace path(s)")
    expect(firstMessage).toContain(`exact allowlist for selectedWorkspacePaths and selectionReasons is ${JSON.stringify([readPath])}`)
    expect(firstMessage).toContain("return request_read")
    expect(firstMessage).toContain("Return the smallest complete JSON result")
    expect(firstMessage).toContain("Treat the model-facing request as read-only input")
    expect(firstMessage).toContain("Completeness means one valid result for this phase")
    expect(firstMessage).toContain("stop generating immediately")
    expect(firstMessage).toContain("FINAL OUTPUT DISCIPLINE")
    expect(firstMessage.match(/Treat the model-facing request as read-only input/gu)).toHaveLength(1)
    expect(firstMessage.match(/Use outcome=request_read if and only if requestedReads is non-empty/gu)).toHaveLength(1)
    expect(firstMessage).toContain('"selectedWorkspacePaths":[]')
  })

  it("accepts semantic reviews that report only selected graph mutation advice", async () => {
    const request = createRequest({
      phase: "semantic_review",
      input: {
        userInput: "建立世界起点。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        verificationProbeExecutions: [{
          probeIndex: 0,
          requestId: randomUUID(),
          operationId: randomUUID(),
          descriptor: { purpose: "scene_restore", sceneBindingIndexes: [], mutationSpacetimeSettlementIndexes: [] },
          status: "completed",
          returnedReadRefs: [],
          returnedGraphRefs: [],
          returnedProposalRefs: [],
          resultDigest: "probe-digest",
        }],
        artifacts: {
          graph_governance: {
            mutations: [
              { operation: "create_node", ref: "local:world", data: { content: "世界" } },
              { operation: "create_node", ref: "local:scene", data: { content: "场景" } },
            ],
            retrievalProjections: [],
            settlementRecords: [],
            mutationSpacetimeSettlements: [],
            sceneSpacetimeBindings: [],
            affectedFrontierRefs: [],
            archiveOutletRefs: [],
            decisionRecords: [],
          },
        },
      },
    })
    let calls = 0
    const client: DeepSeekCompletionClient = {
      complete: () => {
        calls += 1
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "approve",
            artifact: {
              approvedMutationIndexes: calls === 1 ? [] : [0, 1],
              rejectedMutationIndexes: [],
              approvedSpacetimeBindingIndexes: [],
              rejectedSpacetimeBindingIndexes: [],
              approvedMutationSpacetimeSettlementIndexes: [],
              rejectedMutationSpacetimeSettlementIndexes: [],
              approvedAffectedFrontierRefs: [],
              rejectedAffectedFrontierRefs: [],
              verificationProbeAssessments: [{
                probeIndex: 0,
                purpose: "scene_restore",
                sceneBindingIndexes: [],
                mutationSpacetimeSettlementIndexes: [],
                verdict: "uncertain",
                reason: "no existing evidence",
              }],
              sceneInventoryComplete: true,
              graphStillDiscoverable: true,
              graphStillConcise: true,
              continuityPreserved: true,
              spacetimeContinuityPreserved: true,
            },
            requestedReads: [],
            citedReadIds: [],
            unresolvedDependencies: [],
            reason: "完成语义审批",
            selfReview: "逐项检查图修改",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(1)
    expect(execution.result.artifact).toMatchObject({ approvedMutationIndexes: [] })
  })

  it("repairs graph governance reviews that omit executed probe assessments", async () => {
    const governance = {
      mutations: [{ operation: "create_node" as const, ref: "local:world", data: { content: "世界" } }],
      retrievalProjections: [{
        ownerKind: "node" as const,
        ownerMutationIndex: 0,
        exactKeys: ["世界"],
        semanticText: "世界入口",
      }],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: ["local:world"],
      archiveOutletRefs: [],
      decisionRecords: [],
    }
    const request = createRequest({
      phase: "graph_governance_review",
      input: {
        userInput: "建立世界起点。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        verificationProbeExecutions: [{
          probeIndex: 0,
          requestId: randomUUID(),
          operationId: randomUUID(),
          descriptor: { purpose: "current_state", sceneBindingIndexes: [], mutationSpacetimeSettlementIndexes: [] },
          status: "completed",
          returnedReadRefs: [],
          returnedGraphRefs: [],
          returnedProposalRefs: ["local:world"],
          resultDigest: "probe-digest",
        }],
        artifacts: { graph_governance: governance },
      },
    })
    let calls = 0
    let firstRequestTail = ""
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          calls += 1
          if (calls === 1) firstRequestTail = input.messages.at(-1)?.content ?? ""
          return Promise.resolve({
            content: JSON.stringify({
              outcome: "continue",
              artifact: {
                recommendation: "pass",
                issues: [],
                graphStillDiscoverable: true,
                graphStillConcise: true,
                continuityPreserved: true,
                spacetimeContinuityPreserved: true,
                sourceReturnComplete: true,
                verificationProbeAssessments: calls === 1 ? [] : [{
                  probeIndex: 0,
                  verdict: "pass",
                  reason: "The staged owner was returned",
                }],
                selfReview: "Reviewed the executed probes",
              },
              requestedReads: [],
              citedReadIds: [],
              unresolvedDependencies: [],
              reason: "Review staged governance",
              selfReview: "Checked the staged graph",
            }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.artifact).toMatchObject({
      verificationProbeAssessments: [{ probeIndex: 0, verdict: "pass" }],
    })
    expect(firstRequestTail).toContain("verificationProbeExecutions contains application-executed results")
    expect(firstRequestTail).toContain("readEvidence, returnedReadRefs, returnedGraphRefs, returnedProposalRefs, and resultDigest")
    expect(firstRequestTail).toContain("Do not claim that probe execution results were not provided when these fields are present")
    expect(firstRequestTail).toContain("probeIndex=0")
    expect(firstRequestTail).toContain("status=completed")
    expect(firstRequestTail).toContain("returnedProposalRefs=[local:world]")
    expect(firstRequestTail).toContain("resultDigest=probe-digest")
  })

  it("repairs graph governance reviews that omit an AI-defined verification probe", async () => {
    const governance = {
      mutations: [{ operation: "create_node" as const, ref: "local:world", data: { content: "世界" } }],
      retrievalProjections: [{
        ownerKind: "node" as const,
        ownerMutationIndex: 0,
        exactKeys: ["世界"],
        semanticText: "世界入口",
      }],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [],
    }
    const request = createRequest({
      phase: "graph_governance_review",
      input: {
        userInput: "建立世界起点。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: { graph_governance: governance },
      },
    })
    let calls = 0
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 1 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: () => {
          calls += 1
          return Promise.resolve({
            content: JSON.stringify({
              outcome: calls === 1 ? "continue" : "request_read",
              artifact: {
                recommendation: "pass",
                issues: [],
                graphStillDiscoverable: true,
                graphStillConcise: true,
                continuityPreserved: true,
                spacetimeContinuityPreserved: true,
                sourceReturnComplete: true,
                verificationProbeAssessments: [],
                selfReview: "Reviewed the staged graph",
              },
              requestedReads: calls === 1 ? [] : [{
                reason: "Verify the AI-designed retrieval path",
                expectedEvidence: "The staged world entry",
                query: {
                  exactKeys: ["世界"],
                  semanticTexts: ["世界入口"],
                  anchorIds: ["local:world"],
                  directions: ["both"],
                  maxCandidates: 8,
                  maxDepth: 2,
                  sourceKinds: ["graph", "revision"],
                },
                verificationProbe: {
                  purpose: "current_state",
                  sceneBindingIndexes: [],
                  mutationSpacetimeSettlementIndexes: [],
                },
              }],
              citedReadIds: [],
              unresolvedDependencies: [],
              reason: "Review staged governance",
              selfReview: "Checked whether a probe must be executed",
            }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    const execution = await adapter.execute(request)

    expect(calls).toBe(2)
    expect(execution.result.outcome).toBe("request_read")
    expect(execution.result.requestedReads).toEqual([
      expect.objectContaining({
        verificationProbe: expect.objectContaining({ purpose: "current_state" }),
      }),
    ])
  })

  it("completes omitted frontier approvals when the model explicitly approves the full proposal", async () => {
    const request = createRequest({
      phase: "semantic_review",
      input: {
        userInput: "建立世界起点。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        verificationProbeExecutions: [{
          probeIndex: 0,
          requestId: randomUUID(),
          operationId: randomUUID(),
          descriptor: { purpose: "current_state", sceneBindingIndexes: [], mutationSpacetimeSettlementIndexes: [] },
          status: "completed",
          returnedReadRefs: [],
          returnedGraphRefs: [],
          returnedProposalRefs: [],
          resultDigest: "probe-digest",
        }],
        artifacts: {
          graph_governance: {
            mutations: [{ operation: "create_node", ref: "local:world", data: { content: "世界" } }],
            retrievalProjections: [],
            settlementRecords: [],
            mutationSpacetimeSettlements: [],
            sceneSpacetimeBindings: [],
            affectedFrontierRefs: ["local:world"],
            archiveOutletRefs: [],
            decisionRecords: [],
          },
        },
      },
    })
    let finalMessage = ""
    const client: DeepSeekCompletionClient = {
      complete: (input) => {
        finalMessage = input.messages.at(-1)?.content ?? ""
        return Promise.resolve({
          content: JSON.stringify({
            outcome: "approve",
            artifact: {
              approvedMutationIndexes: [0],
              rejectedMutationIndexes: [],
              approvedSpacetimeBindingIndexes: [],
              rejectedSpacetimeBindingIndexes: [],
              approvedMutationSpacetimeSettlementIndexes: [],
              rejectedMutationSpacetimeSettlementIndexes: [],
              approvedAffectedFrontierRefs: [],
              rejectedAffectedFrontierRefs: [],
              verificationProbeAssessments: [{
                probeIndex: 0,
                purpose: "current_state",
                sceneBindingIndexes: [],
                mutationSpacetimeSettlementIndexes: [],
                verdict: "uncertain",
                reason: "no existing evidence",
              }],
              sceneInventoryComplete: true,
              graphStillDiscoverable: true,
              graphStillConcise: true,
              continuityPreserved: true,
              spacetimeContinuityPreserved: true,
            },
            requestedReads: [],
            citedReadIds: [],
            unresolvedDependencies: [],
            reason: "批准完整提案",
            selfReview: "所有修改均通过",
          }),
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        })
      },
    }
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      client,
    )

    const execution = await adapter.execute(request)

    expect(execution.result.artifact).toMatchObject({ approvedAffectedFrontierRefs: ["local:world"] })
    expect(finalMessage).toContain("affected frontiers available for review: local:world")
  })

  it("pins every approved frontier to an exact output array position", async () => {
    const affectedFrontierRefs = ["local:alpha", "local:beta"]
    const governance = {
      mutations: affectedFrontierRefs.map((ref) => ({ operation: "create_node" as const, ref, data: { content: ref } })),
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs,
      archiveOutletRefs: [],
      decisionRecords: [],
    }
    const semanticReview = {
      approvedMutationIndexes: [0, 1],
      rejectedMutationIndexes: [],
      approvedSpacetimeBindingIndexes: [],
      rejectedSpacetimeBindingIndexes: [],
      approvedMutationSpacetimeSettlementIndexes: [],
      rejectedMutationSpacetimeSettlementIndexes: [],
      approvedAffectedFrontierRefs: affectedFrontierRefs,
      rejectedAffectedFrontierRefs: [],
      verificationProbeAssessments: [],
      sceneInventoryComplete: true,
      graphStillDiscoverable: true,
      graphStillConcise: true,
      continuityPreserved: true,
      spacetimeContinuityPreserved: true,
    }
    const request = createRequest({
      phase: "frontier_settlement",
      input: {
        workflow: "turn",
        userInput: "继续推进。",
        chapterSequence: 1,
        sourceId: randomUUID(),
        sourceUnitIds: [],
        phaseRunIds: [],
        readEvidence: [],
        retrievalGaps: [],
        artifacts: {},
        validationArtifacts: { graph_governance: governance, semantic_review: semanticReview },
        stageProjection: {
          kind: "frontier_settlement",
          version: 1,
          sourceArtifactDigests: {
            graph_governance: "digest-governance",
            semantic_review: "digest-review",
            settlement_review: "digest-settlement",
          },
          pendingScope: { scopeId: "scope_1", candidateDigest: "digest-scope" },
          projectionDigest: "digest-projection",
          unresolvedIssues: [],
          affectedFrontierRefs,
          approvedSceneBindings: [],
          archiveOutletRefs: [],
          correspondenceRefs: [],
          priorFrontierStates: [{
            frontierAnchorRef: "local:alpha",
            lastSceneAnchorRefs: ["local:old-scene"],
            lastTimeAnchorRefs: ["local:old-time"],
            lastLocationAnchorRefs: ["local:old-place"],
            correspondenceRefs: ["local:old-correspondence"],
          }],
        },
      },
    })
    let finalMessage = ""
    const adapter = new FixtureDeepSeekAdapter(
      { ...defaultDeepSeekRuntimeConfig, maxSchemaRepairAttempts: 0 },
      { getSecret: () => Promise.resolve("test-key") },
      new NodePromptResourceAdapter(promptRoot),
      {
        complete: (input) => {
          finalMessage = input.messages.at(-1)?.content ?? ""
          return Promise.resolve({
            content: JSON.stringify({
              outcome: "continue",
              artifact: {
                frontiers: affectedFrontierRefs.map((frontierAnchorRef) => ({
                  frontierAnchorRef,
                  disposition: "archived",
                  lastSceneAnchorRefs: [],
                  lastTimeAnchorRefs: [],
                  lastLocationAnchorRefs: [],
                  correspondenceRefs: [],
                  reason: "当前局部已归档。",
                })),
              },
              requestedReads: [],
              citedReadIds: [],
              unresolvedDependencies: [],
              reason: "完成前沿结算。",
              selfReview: "已逐项核对批准引用。",
            }),
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })
        },
      },
    )

    await adapter.execute(request)

    expect(finalMessage).toContain("Approved frontier count: 2")
    expect(finalMessage).toContain("Use that exact length for artifact.frontiers")
    expect(finalMessage).not.toContain("artifact.frontiers must be an empty array")
    expect(finalMessage).toContain('[0].frontierAnchorRef must be exactly "local:alpha"')
    expect(finalMessage).toContain('[1].frontierAnchorRef must be exactly "local:beta"')
    expect(finalMessage).toContain("Prior anchors for frontier local:alpha")
    expect(finalMessage).toContain("lastSceneAnchorRefs=[local:old-scene]")
    expect(finalMessage).toContain("CURRENT REQUEST REQUIREMENTS FOR frontier_settlement:")
  })

})

class FixtureDeepSeekAdapter extends DeepSeekAiModelAdapter {
  constructor(config: ConstructorParameters<typeof DeepSeekAiModelAdapter>[0], secrets: ConstructorParameters<typeof DeepSeekAiModelAdapter>[1],
    prompts: ConstructorParameters<typeof DeepSeekAiModelAdapter>[2], client?: DeepSeekCompletionClient) {
    super(config, secrets, prompts, client === undefined ? undefined : { complete: phaseRepairFixture(client.complete) })
  }
}

function patchResponse(edits: unknown[], usage = { prompt_tokens: 10, completion_tokens: 5 }) {
  return { content: null, toolCalls: [{ name: "edit_phase_json", arguments: JSON.stringify({ edits }) }], usage }
}

function phaseRepairFixture(complete: DeepSeekCompletionClient["complete"]): DeepSeekCompletionClient["complete"] {
  let previous = ""
  return async (input) => {
    const result = await complete(input)
    const next = result.content ?? ""
    if (!JSON.stringify(input.tools ?? []).includes("edit_phase_json")) { previous = next; return result }
    const edits: unknown[] = []
    const diff = (before: unknown, after: unknown, path: (string | number)[]): void => {
      if (JSON.stringify(before) === JSON.stringify(after)) return
      if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
        before.forEach((item, index) => diff(item, after[index], [...path, index])); return
      }
      if (before !== null && after !== null && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)) {
        const a = before as Record<string, unknown>, b = after as Record<string, unknown>
        for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) edits.push({ op: "remove", path: [...path, key] })
        for (const key of Object.keys(b)) diff(a[key], b[key], [...path, key])
        return
      }
      edits.push({ op: "set", path, value: after })
    }
    try { diff(JSON.parse(previous), JSON.parse(next), []) } catch { edits.push({ op: "replace_text", old: previous, replacement: next }) }
    if (edits.length === 0) edits.push({ op: "set", path: ["selfReview"], value: `Rechecked ${String(input.messages.at(-1)?.content.length)}` })
    previous = next
    return { ...result, ...patchResponse(edits), usage: result.usage }
  }
}

function createRequest(overrides: Partial<PhaseRequestEnvelope> = {}): PhaseRequestEnvelope {
  const projectId = randomUUID()
  const taskId = randomUUID()
  return {
    schemaVersion: 1,
    envelopeId: randomUUID(),
    projectId,
    taskId,
    turnId: randomUUID(),
    contextId: randomUUID(),
    scopeId: randomUUID(),
    phase: "interpret",
    protocolVersion: PROTOCOL_VERSION,
    promptRef: "v1:interpret",
    promptDigest: "prompt-digest",
    contextViewRef: "context-digest",
    committedReadIds: [],
    visiblePendingIds: [],
    remainingBudget: {
      maxCalls: 12,
      remainingCalls: 12,
      maxInputTokens: 1000,
      remainingInputTokens: 1000,
      maxOutputTokens: 1000,
      remainingOutputTokens: 1000,
      deadlineAtMs: Date.now() + 10_000,
    },
    input: {
      workflow: "turn",
      userInput: "test",
      chapterSequence: 1,
      sourceId: randomUUID(),
      sourceUnitIds: [],
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    },
    ...overrides,
  }
}

function modelEvidence(readId: string, semanticText: string) {
  return {
    readId,
    visibility: "committed" as const,
    ownerKind: "workspace:reference",
    ownerId: "参考文件/readme.md",
    exactKeys: [semanticText],
    semanticText,
    sourceRefs: [],
    digest: `${readId}-digest`,
  }
}

function draftModelResult(contentMarkdown: string): unknown {
  return {
    outcome: "continue",
    artifact: {
      contentMarkdown,
      adoptedDecisionIndexes: [],
      currentTimeAnchorRefs: [],
      currentLocationAnchorRefs: [],
      detectedUnplannedContent: [],
    },
    requestedReads: [],
    citedReadIds: [],
    unresolvedDependencies: [],
    reason: "草稿已完成",
    selfReview: "已检查",
  }
}

function toModelResult(result: PhaseResultEnvelope): unknown {
  return {
    outcome: result.outcome,
    ...(result.artifact === undefined ? {} : { artifact: result.artifact }),
    requestedReads: result.requestedReads.map((request) => ({
      reason: request.reason,
      expectedEvidence: request.expectedEvidence,
      query: request.query,
    })),
    citedReadIds: result.citedReadIds,
    unresolvedDependencies: result.unresolvedDependencies.map((dependency) => ({
      description: dependency.description,
      requiredFor: dependency.requiredFor,
      disposition: dependency.disposition,
    })),
    reason: result.reason,
    selfReview: result.selfReview,
  }
}
