import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"

import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type ModelContextMessage, type ModelContextMessageDraft, type PhaseRequestEnvelope } from "@starseafolio/contracts"
import { describe, expect, it, vi } from "vitest"

import { createModelFromSelection } from "../src/infrastructure/models/model-factory.js"
import { MODEL_CONTEXT_DELTA_HEADER, restorePiIngestHistory, runPiIngestPhase, type PiIngestPhaseInput } from "../src/application/chapters/pi-ingest-turn.js"
import type { AuthorModelBinding } from "../src/application/turns/ports/ai-model-port.js"

function request(phase: PhaseRequestEnvelope["phase"], taskId: string, turnId: string, body: string): PhaseRequestEnvelope {
  return {
    schemaVersion: 1,
    protocolVersion: PROTOCOL_VERSION,
    projectId: randomUUID(),
    taskId,
    turnId,
    scopeId: randomUUID(),
    contextId: randomUUID(),
    envelopeId: randomUUID(),
    phase,
    promptRef: `v1:${phase}`,
    promptDigest: "prompt",
    contextViewRef: "context",
    committedReadIds: [],
    visiblePendingIds: [],
    remainingBudget: {
      maxCalls: 12, remainingCalls: 12, maxInputTokens: 100_000, remainingInputTokens: 100_000,
      maxOutputTokens: 8_000, remainingOutputTokens: 8_000, deadlineAtMs: Date.now() + 60_000,
    },
    input: {
      workflow: "revision",
      userInput: body,
      chapterSequence: 1,
      sourceUnitIds: [],
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    },
  }
}

function binding(respond: (context: { messages: readonly { role: string; content?: unknown }[] }) => ReturnType<typeof fauxAssistantMessage>): AuthorModelBinding {
  const provider = createFauxCore({ tokensPerSecond: 0 })
  return {
    model: provider.getModel(),
    thinkingLevel: "off",
    streamFn(model, context, options) {
      provider.appendResponses([() => respond(context)])
      return provider.streamSimple(model, context, options)
    },
  }
}

const submission = { outcome: "continue", artifact: { summary: "未新增设定", proposals: [] }, reason: "抽取完成", selfReview: "已核对" }
const skillId = "ingestion-settings-extraction"
function skill() {
  return { id: skillId, async load() {
    return { skillId, ref: "test", version: "1", digest: "test", includeReferences: true, text: "仅提取确认稿设定" }
  } }
}

function priorRow(req: PhaseRequestEnvelope, content: string): ModelContextMessage {
  return { role: "user", kind: "phase_request", content, taskId: randomUUID(), turnId: randomUUID(),
    sequence: 1, messageId: randomUUID(), chainId: req.contextId, projectId: req.projectId,
    createdAtMs: Date.now() - 1000, tokenEstimate: 1, contentDigest: "test" }
}

function phaseFixture(respond: Parameters<typeof binding>[0]) {
  const req = request("settings_extraction", randomUUID(), randomUUID(), "本章唯一确认稿")
  const history: ModelContextMessage[] = []
  const persist = async (drafts: readonly ModelContextMessageDraft[]) => {
    for (const draft of drafts) history.push({ ...priorRow(req, draft.content!), ...draft, sequence: history.length + 1 })
  }
  const author = binding(respond)
  const input: PiIngestPhaseInput = { binding: { ...author, model: { ...author.model, maxTokens: 16_384, contextWindow: 50_000 } },
    request: { ...req, remainingBudget: { ...req.remainingBudget, maxOutputTokens: 80_000, remainingOutputTokens: 80_000 } },
    history, skill: skill(), systemPrompt: "入库规则", phasePrompt: "当前步骤：settings_extraction", now: Date.now, persist }
  return { input, history, persist }
}

const submit = () => fauxAssistantMessage(fauxToolCall("submit_phase_result", submission), { stopReason: "toolUse" })

describe("Pi ingest turn", () => {
  it.each(["complete", "submission", "summary"])("keeps the configured 16K on the wire after a skill reports a nearly full 300K context (%s)", async scenario => {
    const truncated = scenario === "submission"
    const caps: number[] = []
    const summaryCaps: number[] = []
    const payloads: string[] = []
    const onCompacted = vi.fn()
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString())
      if (!payload.stream) {
        summaryCaps.push(payload.max_output_tokens)
        const cut = scenario === "summary"
        const text = cut ? "摘要残片" : "前情摘要"
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          id: "resp_compression", object: "response", status: cut ? "incomplete" : "completed",
          ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }],
          usage: { input_tokens: 100000, output_tokens: 10, total_tokens: 100010 },
        }))
        return
      }
      caps.push(payload.max_output_tokens)
      payloads.push(JSON.stringify(payload.input))
      const first = caps.length === 1
      const cut = truncated && caps.length === 2
      const item = { type: "function_call", id: `fc_${caps.length}`, call_id: `call_${caps.length}`,
        name: first ? "load_skill" : "submit_phase_result", arguments: cut ? '{"reason":"截断的参数' : JSON.stringify(first ? { skillId } : submission) }
      const usage = first ? { input_tokens: 296889, input_tokens_details: { cached_tokens: 256 }, output_tokens: 44, total_tokens: 296933 }
        : cut ? { input_tokens: 5100, output_tokens: 16, total_tokens: 5116 } : { input_tokens: 5000, output_tokens: 80, total_tokens: 5080 }
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
      const status = cut ? "incomplete" : "completed"
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
        event("response.output_item.done", { output_index: 0, item })
        + event(`response.${status}`, { response: { id: `resp_${caps.length}`, status, output: [item], usage,
          ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } }))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("Expected a local test port")
      const promptRoot = fileURLToPath(new URL("../../packages/prompt-contracts/", import.meta.url))
      const port = createModelFromSelection(promptRoot, { model: "deepseek-flash", apiProtocol: "openai_responses",
        baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "local-test", contextWindowTokens: 300_000,
        maxOutputTokens: 16_384, reasoningEffort: "none", thinkingModeEnabled: true, maxAttempts: 1 })
      const req = request("settings_extraction", randomUUID(), randomUUID(), "本章确认稿")
      const old = priorRow(req, "上一章资料".repeat(30_000))
      const execution = runPiIngestPhase({ binding: port.authorModel!, request: { ...req, remainingBudget: {
        ...req.remainingBudget, maxInputTokens: 900_000, remainingInputTokens: 900_000, maxOutputTokens: 80_000, remainingOutputTokens: 80_000,
      } }, history: [old], systemPrompt: "入库", phasePrompt: "当前步骤：settings_extraction", skill: skill(),
      compaction: { triggerRatio: 0.9, targetRatio: 0.5, compressContext: port.compressContext!.bind(port), onCompacted },
      async persist() {}, now: Date.now })
      if (scenario === "summary") {
        await expect(execution).rejects.toMatchObject({ message: expect.stringContaining("摘要未完成"),
          usage: { modelCalls: 2, inputTokens: 396889, outputTokens: 54 } })
        expect(onCompacted).not.toHaveBeenCalled()
        expect(caps).toEqual([16384])
        expect(summaryCaps).toEqual([16384])
        return
      }
      const result = await execution
      expect(summaryCaps).toEqual([16384])
      expect(onCompacted).toHaveBeenCalledOnce()
      expect(caps).toEqual(truncated ? [16384, 16384, 16384] : [16384, 16384])
      expect(payloads[0]).toContain("上一章资料")
      for (const payload of payloads.slice(1)) {
        expect(payload).not.toContain("上一章资料")
        for (const text of ["本章确认稿", "前情摘要", "仅提取确认稿设定", "function_call_output"]) expect(payload).toContain(text)
        expect(payload.split("本章确认稿")).toHaveLength(2)
      }
      if (truncated) {
        expect(payloads[2]).toContain("上次未完整提交")
        expect(payloads[2]).not.toContain("截断的参数")
        expect(payloads[2]).not.toContain("call_2")
      }
      expect(result.usage).toMatchObject({ modelCalls: truncated ? 4 : 3, inputTokens: truncated ? 406989 : 401889,
        outputTokens: truncated ? 150 : 134, cacheHitInputTokens: 256, lastRequestInputTokens: 5000 })
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  it.each(["length", "stop"] as const)("allows just one resubmission on %s and never accepts plain text", async stopReason => {
    const respond = vi.fn(() => fauxAssistantMessage(JSON.stringify(submission), { stopReason }))
    const { input, history } = phaseFixture(respond)
    await expect(runPiIngestPhase(input)).rejects.toMatchObject({
      message: expect.stringContaining(stopReason === "length" ? "输出被截断" : "未提交有效阶段结果"), usage: { modelCalls: 2 },
    })
    expect(respond).toHaveBeenCalledTimes(2)
    if (stopReason === "length") expect(JSON.stringify(restorePiIngestHistory(history))).not.toContain("抽取完成")
  })

  it("never runs a cut-off tool, but accepts a complete retry with the same call id", async () => {
    const load = vi.fn(skill().load)
    const args = { skillId }
    const call = () => fauxToolCall("load_skill", args, { id: "same-id" })
    const transcripts: string[] = []
    const { input, history } = phaseFixture(context => {
      transcripts.push(JSON.stringify(context.messages))
      if (transcripts.length === 1) return fauxAssistantMessage(call(), { stopReason: "length" })
      if (transcripts.length === 2) return fauxAssistantMessage(call(), { stopReason: "toolUse" })
      return submit()
    })
    await runPiIngestPhase({ ...input, skill: { id: skillId, load } })
    expect(load).toHaveBeenCalledTimes(1)
    expect(transcripts[1]).not.toContain("same-id")
    expect(transcripts[2]).toContain("skill_loaded")
    const restored = restorePiIngestHistory(history)
    expect(restored.filter(m => m.role === "toolResult").map(m => m.toolName)).toEqual(["load_skill", "submit_phase_result"])
  })

  it("restores only matched tool batches across interrupted, duplicate and legacy calls", async () => {
    const { input, history, persist } = phaseFixture(submit)
    const tool = fauxToolCall("load_skill", { skillId }, { id: "reused" })
    const receipt = { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: "回执" }], timestamp: Date.now() }
    const row = (message: object): ModelContextMessageDraft => ({ role: "role" in message && message.role === "assistant" ? "assistant" : "system",
      kind: "pi_message", content: JSON.stringify(message), taskId: input.request.taskId })
    const complete = row(fauxAssistantMessage(tool, { stopReason: "toolUse" }))
    await persist([complete, row(receipt), row(receipt), row(fauxAssistantMessage(tool, { stopReason: "length" })),
      row({ ...receipt, isError: true }), complete, row({ ...receipt, toolName: "submit_phase_result" }),
      complete, { role: "user", kind: "phase_instruction", content: "新步骤" }, row(receipt), complete])
    expect(restorePiIngestHistory(history).map(m => m.role)).toEqual(["assistant", "toolResult", "user"])
  })

  it.each(["remainingCalls", "remainingInputTokens", "remainingOutputTokens", "deadlineAtMs"] as const)("blocks a request with exhausted %s", async key => {
    const respond = vi.fn(submit)
    const { input } = phaseFixture(respond)
    const request = { ...input.request, remainingBudget: { ...input.request.remainingBudget, [key]: 0 } }
    await expect(runPiIngestPhase({ ...input, request })).rejects.toMatchObject({ message: expect.stringContaining("预算"), usage: { modelCalls: 0 } })
    expect(respond).not.toHaveBeenCalled()
  })

  it("does not shrink the configured output or fold the confirmed text when required input alone is too large", async () => {
    const respond = vi.fn(submit)
    const { input } = phaseFixture(respond)
    const request = { ...input.request, input: { ...input.request.input as object, userInput: "原文".repeat(17000) } }
    const compressContext = vi.fn()
    await expect(runPiIngestPhase({ ...input, request,
      compaction: { triggerRatio: 0.99, targetRatio: 0.5, compressContext, onCompacted: vi.fn() },
    })).rejects.toMatchObject({ message: expect.stringContaining("预留 16384"), usage: { modelCalls: 0 } })
    expect(compressContext).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
  })

  it.each(["cancel", "error", "budget"] as const)("does not send a business request after compression hits %s", async mode => {
    const respond = vi.fn(submit)
    const { input, history } = phaseFixture(respond)
    const controller = new AbortController()
    const onCompacted = vi.fn()
    const cost = { inputTokens: 1000, outputTokens: 8, latencyMs: 20 }
    const compressContext = vi.fn(async () => {
      if (mode === "cancel") controller.abort()
      if (mode === "error") throw Object.assign(new Error("压缩失败"), { usage: cost })
      return { summary: "精简摘要", usage: cost }
    })
    history.push(priorRow(input.request, "旧".repeat(22000)), priorRow(input.request, "新".repeat(22000)))
    const request = { ...input.request, remainingBudget: { ...input.request.remainingBudget, remainingInputTokens: 1000 } }
    await expect(runPiIngestPhase({ ...input, request, signal: controller.signal,
      compaction: { triggerRatio: 0.9, targetRatio: 0.3, compressContext, onCompacted },
    })).rejects.toMatchObject({ usage: { modelCalls: 1, inputTokens: 1000, outputTokens: 8 },
      ...(mode === "cancel" ? { name: "AbortError" } : { message: expect.stringContaining(mode === "error" ? "压缩失败" : "预算") }) })
    expect(compressContext).toHaveBeenCalledTimes(1)
    expect(respond).not.toHaveBeenCalled()
    expect(onCompacted).not.toHaveBeenCalled()
  })

  it("reserves the configured cap for each summary and sends whole groups in separate batches", async () => {
    const respond = vi.fn(submit)
    const { input, history } = phaseFixture(respond)
    const texts = ["甲".repeat(20000) + "甲尾", "乙".repeat(20000) + "乙尾"]
    const originals = texts.map(text => priorRow(input.request, text))
    history.push(...originals)
    const batches: string[][] = []
    const onCompacted = vi.fn()
    const result = await runPiIngestPhase({ ...input, compaction: { triggerRatio: 0.9, targetRatio: 0.3,
      async compressContext({ texts }) {
        batches.push([...texts])
        return { summary: "前情", usage: { inputTokens: 20000, outputTokens: 5, latencyMs: 2 } }
      }, onCompacted } })
    expect(batches).toEqual(texts.map(text => [text]))
    expect(onCompacted).toHaveBeenCalledWith(expect.objectContaining({ hiddenMessageIds: originals.map(row => row.messageId) }))
    expect(respond).toHaveBeenCalledOnce()
    expect(result.usage.modelCalls).toBe(3)
  })

  it("leaves an oversized indivisible history entry intact instead of replacing it with a prefix summary", async () => {
    const respond = vi.fn(submit)
    const { input, history } = phaseFixture(respond)
    const original = priorRow(input.request, "旧".repeat(35000) + "必须保留的尾部")
    history.push(original)
    const onCompacted = vi.fn()
    const compressContext = vi.fn()
    await expect(runPiIngestPhase({ ...input, compaction: { triggerRatio: 0.9, targetRatio: 0.5,
      compressContext, onCompacted } })).rejects.toThrow("预留 16384")
    expect(history[0]).toEqual(original)
    expect(onCompacted).not.toHaveBeenCalled()
    expect(compressContext).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
  })

  it("folds only the old evidence version, keeps the ledger and honors explicit alias reads", async () => {
    const requests: string[] = []
    const { input, history, persist } = phaseFixture(ctx => { requests.push(JSON.stringify(ctx.messages)); return submit() })
    const old = { readId: "read-1", canonicalReadId: "read-1", readIdAliases: ["回查"], ownerKind: "workspace:presentation",
      ownerId: "旧材料", digest: "v1", versionKey: "v1", semanticText: "待折叠文风".repeat(5000) }
    const current = { ...old, readId: "本轮", canonicalReadId: "本轮", readIdAliases: [], ownerId: "新材料", versionKey: "v2", digest: "v2", semanticText: "本轮保留" }
    const previous = priorRow(input.request, `${MODEL_CONTEXT_DELTA_HEADER}\n${JSON.stringify({ input: { presentationEvidence: [old] } })}`)
    history.push(previous)
    const request = { ...input.request, input: { ...input.request.input as object, readEvidence: [old, current] } }
    const compressContext = vi.fn(async () => ({ summary: "旧章文风摘要", usage: { inputTokens: 25000, outputTokens: 15, latencyMs: 3 } }))
    await runPiIngestPhase({ ...input, request, compaction: { triggerRatio: 0.5, targetRatio: 0.35, compressContext,
      async onCompacted(event) {
        expect(event.hiddenMessageIds).toEqual([previous.messageId])
        history.splice(history.indexOf(previous), 1)
        await persist(event.foldMessages.map(m => ({ ...m, taskId: request.taskId, turnId: request.turnId })))
      } } })
    expect(compressContext).toHaveBeenCalledOnce()
    expect(request.input.readEvidence).toEqual([old, current])
    await runPiIngestPhase({ ...input, request })
    const changed = { ...old, versionKey: "v3", digest: "v3", semanticText: "版本已变化" }
    await runPiIngestPhase({ ...input, request: { ...request, input: { ...request.input, readEvidence: [changed] } } })
    await runPiIngestPhase({ ...input, request: { ...request, input: { ...request.input, readEvidence: [{ ...old, semanticText: "明确补读旧文风" }], resurfacedReadIds: ["回查"] } } })
    for (const text of requests) {
      expect(text).toContain("旧章文风摘要")
      expect(text).not.toContain("待折叠文风")
      expect(text).not.toContain("ingestEvidenceKeys")
      expect(text.split("本轮保留")).toHaveLength(2)
      expect(text.split("本章唯一确认稿")).toHaveLength(2)
    }
    expect(requests[2]).toContain("版本已变化")
    expect(requests[3]).toContain("明确补读旧文风")
  })

  it.each(["error", "aborted"] as const)("keeps the reason but never restores partial ingest calls on %s", async stopReason => {
    const partial = fauxAssistantMessage(fauxToolCall("submit_phase_result", { reason: "未完成入库" }),
      { stopReason, errorMessage: "read ECONNABORTED" })
    const req = request("settings_extraction", randomUUID(), randomUUID(), "灯亮了。")
    const history: ModelContextMessage[] = []
    await expect(runPiIngestPhase({ binding: binding(() => partial), request: req, history,
      systemPrompt: "入库", phasePrompt: "抽取", now: Date.now,
      async persist(rows) {
        for (const row of rows) history.push({ ...row, sequence: history.length, messageId: randomUUID(), chainId: req.contextId,
          projectId: req.projectId, createdAtMs: Date.now(), tokenEstimate: 1, contentDigest: "test" })
      },
    })).rejects.toThrow("read ECONNABORTED")
    const last = history.at(-1)!
    expect(JSON.parse(last.content!)).toMatchObject({ stopReason, errorMessage: "read ECONNABORTED", content: [] })
    expect(restorePiIngestHistory([...history, { ...last, content: JSON.stringify(partial) }]).map(m => m.role)).toEqual(["user", "user"])
  })

  it("appends the next ingest phase onto the same Pi transcript instead of rebuilding the chapter body", async () => {
    const taskId = randomUUID()
    const turnId = randomUUID()
    const body = "雨夜里，旧站台尽头亮起一盏无人认领的灯。"
    const history: ModelContextMessage[] = []
    const transcripts: string[][] = []
    const author = binding((context) => {
      transcripts.push(context.messages.map((message) => JSON.stringify(message)))
      const last = context.messages.at(-1)
      if (last?.role === "toolResult") return fauxAssistantMessage("已提交")
      const workStyle = context.messages.some((message) => JSON.stringify(message).includes("work_style_revision"))
      return fauxAssistantMessage(fauxToolCall("submit_phase_result", workStyle ? {
        outcome: "continue",
        artifact: { summary: "正文无明显新文风可融", sections: [], finalSelfReview: "无需合并文风。" },
        requestedReads: [],
        citedReadIds: [],
        unresolvedDependencies: [],
        reason: "文风修订完成",
        selfReview: "已核对正文",
      } : {
        outcome: "continue",
        artifact: { summary: "本轮没有新增设定。", proposals: [], finalSelfReview: "无需落盘。" },
        requestedReads: [],
        citedReadIds: [],
        unresolvedDependencies: [],
        reason: "设定抽取完成",
        selfReview: "已核对正文",
        finalSelfReview: "无需落盘。",
      }), { stopReason: "toolUse" })
    })

    const persist = async (drafts: readonly { role: ModelContextMessage["role"]; kind: ModelContextMessage["kind"]; content?: string; taskId?: string; turnId?: string; phase?: ModelContextMessage["phase"] }[]) => {
      for (const draft of drafts) {
        history.push({
          messageId: randomUUID(),
          chainId: randomUUID(),
          projectId: randomUUID(),
          sequence: history.length,
          role: draft.role,
          kind: draft.kind,
          content: draft.content ?? "",
          contentDigest: "digest",
          tokenEstimate: 1,
          createdAtMs: Date.now(),
          ...(draft.taskId === undefined ? {} : { taskId: draft.taskId }),
          ...(draft.turnId === undefined ? {} : { turnId: draft.turnId }),
          ...(draft.phase === undefined ? {} : { phase: draft.phase }),
        })
      }
    }

    const first = await runPiIngestPhase({
      binding: author,
      request: request("settings_extraction", taskId, turnId, body),
      history,
      systemPrompt: "稳定的入库系统提示",
      phasePrompt: "当前步骤：settings_extraction",
      persist,
      now: () => Date.now(),
    })
    expect(first.result.outcome).toBe("continue")
    expect(first.result.phase).toBe("settings_extraction")
    expect(history.some((message) => message.content?.includes(body))).toBe(true)

    const secondRequest = request("work_style_revision", taskId, turnId, body)
    const second = await runPiIngestPhase({
      binding: author,
      request: secondRequest,
      history,
      systemPrompt: "稳定的入库系统提示",
      phasePrompt: "当前步骤：work_style_revision",
      persist,
      now: () => Date.now(),
    })
    expect(second.result.phase).toBe("work_style_revision")

    const contentOf = (entry: string) => {
      const message = JSON.parse(entry) as { role: string; content?: unknown }
      return { role: message.role, content: message.content }
    }
    const firstTranscript = (transcripts[0] ?? []).map(contentOf)
    const secondTranscript = (transcripts.find((entry, index) => index > 0 && entry.some((message) => message.includes("work_style_revision"))) ?? []).map(contentOf)
    expect(secondTranscript.length).toBeGreaterThan(firstTranscript.length)
    expect(secondTranscript.slice(0, firstTranscript.length)).toEqual(firstTranscript)
    expect(secondTranscript.filter((message) => JSON.stringify(message).includes(body))).toHaveLength(1)
  })
})
