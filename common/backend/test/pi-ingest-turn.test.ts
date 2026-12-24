import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"

import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type ModelContextMessage, type ModelContextMessageDraft, type PhaseRequestEnvelope } from "@starseafolio/contracts"
import { describe, expect, it, vi } from "vitest"

import { VerificationProbeCoordinator } from "../src/application/turns/verification-probe-coordinator.js"
import { createModelFromSelection } from "../src/infrastructure/models/model-factory.js"
import { MODEL_CONTEXT_DELTA_HEADER, restorePiIngestHistory, runPiIngestPhase, type PiIngestPhaseInput } from "../src/application/chapters/pi-ingest-turn.js"
import { requestWeight } from "../src/application/chapters/pi-author-turn.js"
import { parseModelContextDelta } from "../src/application/context/model-context-appender.js"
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
  const persist = async (drafts: readonly ModelContextMessageDraft[], replaced: readonly string[] = []) => {
    const sequence = (history.at(-1)?.sequence ?? 0) + 1
    const added = drafts.map((draft, index) => ({ ...priorRow(req, draft.content!), ...draft, sequence: sequence + index }))
    history.splice(0, history.length, ...history.filter(row => !replaced.includes(row.messageId)), ...added)
    return added.map(row => row.messageId)
  }
  const author = binding(respond)
  const input: PiIngestPhaseInput = { binding: { ...author, model: { ...author.model, maxTokens: 16_384, contextWindow: 50_000 } },
    request: { ...req, remainingBudget: { ...req.remainingBudget, maxOutputTokens: 80_000, remainingOutputTokens: 80_000 } },
    history, skill: skill(), systemPrompt: "入库规则", phasePrompt: "当前步骤：settings_extraction", now: Date.now, persist }
  return { input, history, persist }
}

const submit = () => fauxAssistantMessage(fauxToolCall("submit_phase_result", submission), { stopReason: "toolUse" })

describe("Pi ingest turn", () => {
  it.each(["complete", "submission", "summary", "overflow", "network"]) ("keeps the configured 16K on the wire after a skill on a 300K context (%s)", async scenario => {
    const truncated = scenario === "submission"
    const overflow = scenario === "overflow"
    const network = scenario === "network"
    const load = vi.fn(skill().load)
    const summaryPayloads: string[] = []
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
        summaryPayloads.push(JSON.stringify(payload.input))
        const cut = scenario === "summary" && summaryCaps.length === 1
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
      if ((overflow || network) && caps.length === 2) {
        const message = overflow ? "context_length_exceeded: input token count exceeds limit with max_output_tokens" : "Rate limit exceeded"
        res.writeHead(overflow ? 400 : 429, { "Content-Type": "application/json", "Retry-After": "0" })
          .end(JSON.stringify({ error: { message, type: overflow ? "invalid_request_error" : "rate_limit_error" } }))
        return
      }
      const first = caps.length === 1
      const cut = truncated && caps.length === 2
      const item = { type: "function_call", id: `fc_${caps.length}`, call_id: `call_${caps.length}`,
        name: first ? "load_skill" : "submit_phase_result", arguments: cut ? '{"reason":"截断的参数' : JSON.stringify(first ? { skillId } : submission) }
      const usage = first && overflow ? { input_tokens: 150000, output_tokens: 44, total_tokens: 150044 }
        : overflow ? { input_tokens: 305000, output_tokens: 80, total_tokens: 305080 }
        : first ? { input_tokens: 296889, input_tokens_details: { cached_tokens: 256 }, output_tokens: 44, total_tokens: 296933 }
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
        maxOutputTokens: 16_384, reasoningEffort: "none", thinkingModeEnabled: true, maxAttempts: 2 })
      const req = request("settings_extraction", randomUUID(), randomUUID(), "本章确认稿")
      const old = priorRow(req, "上一章资料".repeat(30_000))
      const execution = runPiIngestPhase({ binding: port.authorModel!, request: { ...req, remainingBudget: {
        ...req.remainingBudget, maxInputTokens: 900_000, remainingInputTokens: 900_000, maxOutputTokens: 80_000, remainingOutputTokens: 80_000,
      } }, history: [old], systemPrompt: "入库", phasePrompt: "当前步骤：settings_extraction", skill: { id: skillId, load },
      compaction: { triggerRatio: 0.9, targetRatio: 0.5, compressContext: port.compressContext!.bind(port), onCompacted },
      async persist() {}, now: Date.now })
      const result = await execution
      expect(load).toHaveBeenCalledOnce()
      expect(summaryCaps).toEqual(scenario === "summary" ? [16384, 16384, 16384] : [16384])
      for (const payload of summaryPayloads) expect(payload).not.toContain("本章确认稿")
      expect(onCompacted).toHaveBeenCalledOnce()
      expect(caps).toEqual(truncated || network || overflow ? [16384, 16384, 16384] : [16384, 16384])
      expect(payloads[0]).toContain("上一章资料")
      expect(payloads[0]!.split("本章确认稿")).toHaveLength(2)
      if (network) expect(payloads[1] === payloads[2]).toBe(true)
      if (overflow) {
        expect(payloads[1]).toContain("上一章资料")
        expect(payloads[1]).toContain("仅提取确认稿设定")
        expect(payloads[1]!.split("本章确认稿")).toHaveLength(2)
        expect(onCompacted).toHaveBeenCalledWith(expect.objectContaining({ reason: "context_length_error" }))
      }
      for (const payload of payloads.slice(overflow ? 2 : 1)) {
        expect(payload).not.toContain("摘要残片")
        expect(payload).not.toContain("上一章资料")
        for (const text of ["本章确认稿", "前情摘要", "仅提取确认稿设定", "function_call_output"]) expect(payload).toContain(text)
        expect(payload.split("本章确认稿")).toHaveLength(2)
      }
      if (truncated) {
        expect(payloads[2]).toContain("上次未完整提交")
        expect(payloads[2]).not.toContain("截断的参数")
        expect(payloads[2]).not.toContain("call_2")
      }
      expect(result.result.outcome).toBe("continue")
      if (overflow) expect(result.usage).toMatchObject({ modelCalls: 4, inputTokens: 555000, outputTokens: 134, lastRequestInputTokens: 305000 })
      else if (scenario === "summary") expect(result.usage).toMatchObject({ modelCalls: 5, inputTokens: 601889, outputTokens: 154 })
      else expect(result.usage).toMatchObject({ modelCalls: truncated ? 4 : 3, inputTokens: truncated ? 406989 : 401889,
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

  it("splits a large row again after a provider rejection and replaces only after its suffix was summarized", async () => {
    const respond = vi.fn(submit)
    const { input, history } = phaseFixture(respond)
    const original = priorRow(input.request, "旧".repeat(35000) + "必须保留的尾部")
    history.push(original)
    const pieces: string[] = []
    const onCompacted = vi.fn(async () => { expect(pieces.join("")).toBe(original.content) })
    const result = await runPiIngestPhase({ ...input, compaction: { triggerRatio: 0.9, targetRatio: 0.5,
      async compressContext({ texts }) {
        if (texts.join("").length > 10000) throw new Error("context_length_exceeded")
        pieces.push(...texts)
        return { summary: "前情", usage: { inputTokens: 10, outputTokens: 2, latencyMs: 1 } }
      }, onCompacted } })
    expect(pieces).toHaveLength(4)
    expect(onCompacted).toHaveBeenCalledWith(expect.objectContaining({ hiddenMessageIds: [original.messageId] }))
    expect(respond).toHaveBeenCalledOnce()
    expect(result.usage.modelCalls).toBe(7) // 2 rejected, 4 summaries, 1 business request
  })

  it.each([false, true])("keeps one bound v104 document through 369 reads, skill, correction and resume (legacy=%s)", async legacy => {
    const prose = `确认稿首句「灯」\n${"雨".repeat(7120)}\n确认稿尾句。`
    const body = `# 第三十五章 旧站台\n\n${prose}`
    const readEvidence = Array.from({ length: 369 }, (_, i) => ({
      ownerKind: i < 9 ? "workspace:world_rules" : i < 27 ? "workspace:presentation" : "node",
      ownerId: `owner-${i}`, readId: `read-${i}`, digest: `v104-${i}`, versionKey: `v104-${i}`,
      semanticText: i < 9 ? `有效世界规则${i}` : i === 30 ? prose : `材料${i}：${"证".repeat(710)}`,
    }))
    const workspaceCatalog = { text: "目录标识" + "目".repeat(16950) }
    const submitted: string[] = []
    const reads: string[] = []
    const reports: number[] = []
    const { input, history, persist } = phaseFixture(context => {
      const deltas = context.messages.flatMap(m => typeof m.content === "string" ? parseModelContextDelta(m.content) : []) as { input: { userInput?: string } }[]
      const bodies = deltas.flatMap(d => d.input.userInput === undefined ? [] : [d.input.userInput])
      expect(bodies.length === 1 && bodies[0] === body).toBe(true)
      const sent = JSON.stringify(context.messages)
      expect(sent.split("确认稿尾句").length).toBe(2)
      expect(sent.includes("有效世界规则8")).toBe(true)
      expect(sent.includes("ingestEvidenceKeys")).toBe(false)
      reports.push(context.messages.reduce((sum, m) => sum + requestWeight(m as Parameters<typeof requestWeight>[0]), 0))
      submitted.push(sent)
      if (submitted.length === 1) return fauxAssistantMessage(fauxToolCall("load_skill", { skillId }), { stopReason: "toolUse" })
      if (submitted.length === 2) return fauxAssistantMessage(fauxToolCall("submit_phase_result", { ...submission, citedReadIds: ["evidence_9999"] }), { stopReason: "toolUse" })
      return submit()
    })
    const request = { ...input.request, remainingBudget: { ...input.request.remainingBudget, remainingCalls: 398,
      maxCalls: 400, maxInputTokens: 9000000, remainingInputTokens: 9000000 },
      input: { ...input.request.input as object, userInput: body, workspaceCatalog, readEvidence } }
    const scope = { taskId: request.taskId, phase: request.phase, turnId: request.turnId }
    const mixed = `${MODEL_CONTEXT_DELTA_HEADER}\n${JSON.stringify({ protectedInput: "revision_body", phase: request.phase, input: request.input })}`
    expect(requestWeight({ role: "user", content: mixed, timestamp: Date.now() }) + 16384 + 4096).toBeGreaterThan(300000)
    if (legacy) await persist([{ ...scope, kind: "phase_request", role: "user", content: mixed }])
    const validateSubmission = vi.fn((result: { citedReadIds: string[] }) => {
      if (result.citedReadIds.includes("evidence_9999")) throw new Error("该引用未读取，请重新提交")
    })
    const config: PiIngestPhaseInput = { ...input, request, validateSubmission,
      binding: { ...input.binding, model: { ...input.binding.model, contextWindow: 300000 } },
      compaction: { triggerRatio: 0.9, targetRatio: 0.5,
        async compressContext({ texts }) {
          reads.push(...texts)
          return { summary: "前情摘要", usage: { inputTokens: 10000, outputTokens: 12, latencyMs: 1 } }
        },
        async onCompacted(event) {
          expect(event.hiddenMessageIds.every(id => history.some(row => row.messageId === id))).toBe(true)
          return persist(event.foldMessages.map(m => ({ ...m, ...scope })), event.hiddenMessageIds)
        } } }
    await runPiIngestPhase(config)
    expect(submitted).toHaveLength(3)
    expect(validateSubmission).toHaveBeenCalledTimes(2)
    expect(submitted[2]!.includes("该引用未读取")).toBe(true)
    expect(submitted[2]!.includes("skill_loaded")).toBe(true)
    expect(reads.length).toBeGreaterThan(1)
    expect(reads.some(text => text.includes("目录标识"))).toBe(true)
    expect(reads.some(text => /确认稿首句|确认稿尾句|有效世界规则/u.test(text))).toBe(false)
    const count = reads.length
    await runPiIngestPhase({ ...config, history: structuredClone(history), skill: skill() })
    expect(reads.length).toBe(count)
    expect(submitted[3]!.includes("目录标识")).toBe(false)
    expect(submitted[3]!.includes("前情摘要")).toBe(true)
    expect(reports.every(tokens => tokens + 16384 + 4096 <= 300000)).toBe(true)
    expect(reports[0]).toBeLessThanOrEqual(150000)
    expect(history.filter(m => m.content?.includes('"ingestPart":"body"'))).toHaveLength(1)
    expect(request.input.readEvidence[30]!.semanticText === prose).toBe(true)
  })

  it("folds more than three batches and folds their summaries again using persisted ids", async () => {
    const { input, history, persist } = phaseFixture(ctx => {
      const sent = JSON.stringify(ctx.messages)
      expect(sent.includes("高层摘要")).toBe(true)
      expect(sent.includes("一层资料")).toBe(false)
      expect(sent.split("本章唯一确认稿").length).toBe(2)
      return submit()
    })
    for (let index = 0; index < 6; index++) history.push({ ...priorRow(input.request, `一层资料${index}${"甲".repeat(22000)}`), sequence: index })
    const firstLayer = new Set<string>()
    const originalIds = history.map(m => m.messageId)
    const replaced: string[] = []
    const result = await runPiIngestPhase({ ...input, request: { ...input.request,
      remainingBudget: { ...input.request.remainingBudget, remainingCalls: 30 } },
      compaction: { triggerRatio: 0.9, targetRatio: 0.4,
        async compressContext({ texts }) {
          const isSummary = texts.some(text => text.includes("context-fold-summary-v1"))
          return { summary: isSummary ? "高层摘要" : "低层摘要" + "乙".repeat(7000), usage: { inputTokens: 100, outputTokens: 10, latencyMs: 1 } }
        },
        async onCompacted(event) {
          expect(event.hiddenMessageIds.every(id => history.some(row => row.messageId === id))).toBe(true)
          replaced.push(...event.hiddenMessageIds)
          const ids = await persist(event.foldMessages.map(m => ({ ...m, taskId: input.request.taskId, turnId: input.request.turnId })), event.hiddenMessageIds)
          if (!firstLayer.size) for (const id of ids) firstLayer.add(id)
          return ids
        } } })
    expect(firstLayer.size).toBe(6)
    expect(originalIds.every(id => replaced.includes(id))).toBe(true)
    expect(replaced.some(id => firstLayer.has(id))).toBe(true)
    expect(result.usage.modelCalls).toBeGreaterThan(7)
  })

  it.each([false, true])("prefers explicit rereads but can split an oversized reread (oversized=%s)", async oversized => {
    const sent: string[] = []
    const { input, history } = phaseFixture(ctx => { sent.push(JSON.stringify(ctx.messages)); return submit() })
    const evidence = { readId: "read-1", readIdAliases: ["回查"], ownerKind: "node", ownerId: "same", versionKey: "v2",
      digest: "v2", semanticText: "补读首部" + "新".repeat(oversized ? 36000 : 6000) + "补读尾部" }
    if (!oversized) history.push(priorRow(input.request, "旧资料".repeat(9000)))
    const summaries: string[] = []
    await runPiIngestPhase({ ...input, request: { ...input.request, input: { ...input.request.input as object,
      readEvidence: [evidence], resurfacedReadIds: ["回查"] } },
      compaction: { triggerRatio: 0.9, targetRatio: 0.5, onCompacted: vi.fn(), async compressContext({ texts }) {
        summaries.push(...texts)
        return { summary: "资料摘要", usage: { inputTokens: 10, outputTokens: 5, latencyMs: 1 } }
      } } })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.includes("补读尾部")).toBe(!oversized)
    expect(sent[0]!.includes("旧资料")).toBe(false)
    expect(summaries.some(text => text.includes("补读首部"))).toBe(oversized)
    expect(summaries.some(text => text.includes("补读尾部"))).toBe(oversized)
    expect(summaries.some(text => text.includes("本章唯一确认稿"))).toBe(false)
    expect(sent[0]!.split("本章唯一确认稿").length).toBe(2)
  })

  it("reuses the successful skill receipt after reopening but includes changed evidence from the same owner", async () => {
    const load = vi.fn(skill().load)
    const sent: string[] = []
    const { input, history } = phaseFixture(ctx => {
      sent.push(JSON.stringify(ctx.messages))
      return sent.length % 2 === 1 ? fauxAssistantMessage(fauxToolCall("load_skill", { skillId }), { stopReason: "toolUse" }) : submit()
    })
    const phase = (version: string) => runPiIngestPhase({ ...input, skill: { id: skillId, load }, history: structuredClone(history),
      request: { ...input.request, input: { ...input.request.input as object, readEvidence: [{ readId: "read-2", ownerId: "node-7",
        ownerKind: "node", versionKey: version, digest: version, semanticText: `新证据${version}` }] } } })
    await phase("v1")
    await phase("v2")
    expect(load).toHaveBeenCalledOnce()
    expect(sent[3]).toContain("skill_already_loaded")
    expect(sent[3]).toContain("新证据v2")
    expect(sent[3]!.split("本章唯一确认稿").length).toBe(2)
  })

  it("folds a superseded live tool batch by both stored IDs but preserves the latest correction", async () => {
    const sent: string[] = []
    const { input, history, persist } = phaseFixture(ctx => {
      sent.push(JSON.stringify(ctx.messages))
      if (sent.length > 2) return submit()
      return fauxAssistantMessage(fauxToolCall("submit_phase_result", { ...submission, reason: `错${sent.length}` + "错".repeat(17000) },
        { id: `call-${sent.length}` }), { stopReason: "toolUse" })
    })
    const replaced: string[] = []
    await runPiIngestPhase({ ...input, validateSubmission(result) {
      if (result.reason.startsWith("错")) throw new Error(`纠正${result.reason.slice(0, 2)}`)
    }, compaction: { triggerRatio: 0.9, targetRatio: 0.5,
      async compressContext() { return { summary: "已废弃的提交", usage: { inputTokens: 100, outputTokens: 10, latencyMs: 1 } } },
      async onCompacted(event) {
        for (const id of event.hiddenMessageIds) {
          const row = history.find(m => m.messageId === id)!
          const parsed = JSON.parse(row.content!)
          replaced.push(parsed.role === "assistant" ? parsed.content[0].id : parsed.toolCallId)
        }
        return persist(event.foldMessages, event.hiddenMessageIds)
      },
    } })
    expect(replaced).toEqual(["call-1", "call-1"])
    expect(sent[2]!.includes("call-1")).toBe(false)
    expect(sent[2]!.includes("call-2")).toBe(true)
    expect(sent[2]!.includes("纠正错2")).toBe(true)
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
    const restored = restorePiIngestHistory([...history, { ...last, content: JSON.stringify(partial) }])
    expect(restored.map(m => m.role)).toEqual(["user", "user", "user"]) // body, controls, instruction
    expect(JSON.stringify(restored).split("灯亮了。")).toHaveLength(2)
    expect(JSON.stringify(restored)).not.toContain("未完成入库")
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

  it("shrinks every retry after repeated provider context refusals without a hard failure", async () => {
    const provider = createFauxCore({ tokensPerSecond: 0 })
    const sent: string[] = []
    const { input, history, persist } = phaseFixture(() => submit())
    const author: AuthorModelBinding = {
      model: provider.getModel(),
      thinkingLevel: "off",
      streamFn(model, context, options) {
        sent.push(JSON.stringify(context.messages))
        if (sent.length <= 2) throw new Error("context_length_exceeded: input token count exceeds limit with max_output_tokens")
        provider.appendResponses([() => submit()])
        return provider.streamSimple(model, context, options)
      },
    }
    for (let index = 0; index < 8; index++) {
      history.push({ ...priorRow(input.request, `旧批次${index}${"甲".repeat(5000)}`), sequence: index })
    }
    const outcome = await runPiIngestPhase({ ...input,
      binding: { ...author, model: { ...author.model, maxTokens: 16_384, contextWindow: 50_000 } },
      request: { ...input.request, remainingBudget: { ...input.request.remainingBudget, remainingCalls: 40,
        maxInputTokens: 900_000, remainingInputTokens: 900_000, maxOutputTokens: 900_000, remainingOutputTokens: 900_000 } },
      compaction: { triggerRatio: 0.9, targetRatio: 0.3,
        async compressContext() { return { summary: "逐层摘要", usage: { inputTokens: 100, outputTokens: 10, latencyMs: 1 } } },
        async onCompacted(event) {
          return persist(event.foldMessages.map(message => ({ ...message,
            taskId: input.request.taskId, turnId: input.request.turnId, phase: input.request.phase })), event.hiddenMessageIds)
        },
      },
    })
    expect(sent).toHaveLength(3)
    for (let index = 1; index < sent.length; index++) {
      expect(sent[index]!.length).toBeLessThan(sent[index - 1]!.length)
      expect(sent[index]!.split("本章唯一确认稿")).toHaveLength(2)
    }
    expect(outcome.result.outcome).toBe("continue")
    expect(outcome.usage.lastRequestInputTokens).toBeGreaterThan(0)
  })

  it("keeps folding later large material when an early batch cannot shrink", async () => {
    const sent: string[] = []
    const { input, history, persist } = phaseFixture(context => { sent.push(JSON.stringify(context.messages)); return submit() })
    history.push({ ...priorRow(input.request, "短小控制记录"), sequence: 0 },
      { ...priorRow(input.request, `大材料首${"乙".repeat(35_000)}大材料尾`), sequence: 1 })
    const batches: string[][] = []
    const result = await runPiIngestPhase({ ...input, compaction: { triggerRatio: 0.9, targetRatio: 0.3,
      async compressContext({ texts }) {
        batches.push([...texts])
        return { summary: texts.some(text => text.includes("大材料")) ? "大材料摘要" : "短记录的详细复述" + "述".repeat(1000),
          usage: { inputTokens: 100, outputTokens: 10, latencyMs: 1 } }
      },
      async onCompacted(event) {
        return persist(event.foldMessages.map(message => ({ ...message,
          taskId: input.request.taskId, turnId: input.request.turnId, phase: input.request.phase })), event.hiddenMessageIds)
      },
    } })
    expect(batches.length).toBeGreaterThanOrEqual(3)
    expect(batches.some(batch => batch.some(text => text.includes("大材料首")))).toBe(true)
    expect(batches.some(batch => batch.some(text => text.includes("大材料尾")))).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("大材料摘要")
    expect(sent[0]).not.toContain("大材料尾")
    expect(sent[0]!.split("本章唯一确认稿")).toHaveLength(2)
    expect(result.usage.modelCalls).toBeGreaterThan(3)
  })

  it("pauses recoverably when only the last business call remains and the window is still too small", async () => {
    const respond = vi.fn(submit)
    const { input, history } = phaseFixture(respond)
    history.push(priorRow(input.request, "旧".repeat(30_000)))
    const compressContext = vi.fn()
    await expect(runPiIngestPhase({ ...input,
      request: { ...input.request, remainingBudget: { ...input.request.remainingBudget, remainingCalls: 1 } },
      compaction: { triggerRatio: 0.9, targetRatio: 0.5, compressContext, onCompacted: vi.fn() },
    })).rejects.toMatchObject({ name: "IngestContextPause", message: expect.stringContaining("入库等待继续"), usage: { modelCalls: 0 } })
    expect(compressContext).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
  })

  const probeDescriptor = {
    purpose: "验证候选图能否发现本章事实并返回原文切片",
    sceneBindingIndexes: [0, 1],
    mutationSpacetimeSettlementIndexes: [2],
  }
  const probeSubmission = {
    outcome: "request_read",
    requestedReads: [{
      reason: "尚无验证探针执行结果，先执行真实查询",
      expectedEvidence: "候选图节点与对应原文切片",
      query: { semanticTexts: ["御庭宫"], sourceKinds: ["graph", "revision"] },
      // Model-facing descriptors may carry extra narrative fields; the contract
      // strips them but the three legal descriptor fields must survive.
      verificationProbe: { ...probeDescriptor, coverage: "第三十五章全章", query: "御庭宫", expectedGraphRefs: ["local:op-1"] },
    }],
    citedReadIds: [],
    unresolvedDependencies: [],
    reason: "先执行验证探针再评估",
    selfReview: "未对未执行的探针给出任何 assessment",
  }
  const reviewArtifact = {
    recommendation: "pass", issues: [], graphStillDiscoverable: true, graphStillConcise: true,
    continuityPreserved: true, spacetimeContinuityPreserved: true, sourceReturnComplete: true,
    verificationProbeAssessments: [], selfReview: "本轮无探针执行结果，结论基于 stageProjection",
  }
  const finalSubmission = { outcome: "continue", artifact: reviewArtifact, reason: "复核完成", selfReview: "已加载 skill" }
  const reviewPhase = (input: PiIngestPhaseInput) => ({ ...input,
    request: { ...input.request, phase: "graph_governance_review" as const },
  })

  it("keeps an AI-defined verification probe in the host read request", async () => {
    const { input } = phaseFixture(() => fauxAssistantMessage(
      fauxToolCall("submit_phase_result", probeSubmission), { stopReason: "toolUse" }))
    const executed = await runPiIngestPhase(reviewPhase(input))
    const read = executed.result.requestedReads[0]

    expect(executed.result.outcome).toBe("request_read")
    expect(executed.result.requestedReads).toHaveLength(1)
    expect(read?.verificationProbe).toEqual(probeDescriptor)
    expect(read?.requestId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(read?.query.semanticTexts).toEqual(["御庭宫"])
  })

  it("never accepts or validates a provisional artifact as the outcome of a read request", async () => {
    const { input } = phaseFixture(() => fauxAssistantMessage(fauxToolCall("submit_phase_result", {
      ...probeSubmission, artifact: { verificationProbeAssessments: [{ probeIndex: 0, verdict: "pass" }] },
    }), { stopReason: "toolUse" }))
    const result = await runPiIngestPhase(reviewPhase(input))
    expect(result.result.outcome).toBe("request_read")
    expect(result.result.artifact).toBeUndefined()
  })

  it("assigns a host ID to uncertainty the model retains after a retrieval gap", async () => {
    const dependency = { description: "未命中来源", requiredFor: "验证旧称", disposition: "retain_uncertainty" }
    const { input } = phaseFixture(() => fauxAssistantMessage(fauxToolCall("submit_phase_result", {
      ...finalSubmission, unresolvedDependencies: [dependency],
    }), { stopReason: "toolUse" }))
    const executed = await runPiIngestPhase(reviewPhase(input))
    expect(executed.result.unresolvedDependencies).toEqual([{ ...dependency, dependencyId: expect.stringMatching(/^[0-9a-f-]{36}$/u) }])
    expect(executed.usage.modelCalls).toBe(1)
  })

  it("uses the model's nested probe query instead of searching the generic expected-evidence label", async () => {
    const { input } = phaseFixture(() => fauxAssistantMessage(fauxToolCall("submit_phase_result", {
      ...probeSubmission, requestedReads: [{ reason: "查询", expectedEvidence: "验证结果",
        verificationProbe: { ...probeDescriptor, query: "旧站台 铜铃" } }],
    }), { stopReason: "toolUse" }))
    const executed = await runPiIngestPhase(reviewPhase(input))
    expect(executed.result.requestedReads[0]?.query.semanticTexts).toEqual(["旧站台 铜铃"])
  })

  it("replaces a stale probe 0 with the current execution in the last control message, even after another read", async () => {
    const sent: string[][] = []
    const { input } = phaseFixture(context => {
      sent.push(context.messages.flatMap(m => m.role === "user" && typeof m.content === "string" ? [m.content] : []))
      return fauxAssistantMessage(fauxToolCall("submit_phase_result", probeSubmission), { stopReason: "toolUse" })
    })
    const review = reviewPhase(input)
    for (const resultDigest of ["superseded-result", "current-result", "current-result"]) {
      await runPiIngestPhase({ ...review, request: { ...review.request, input: {
        ...input.request.input as object,
        stageProjection: { kind: "graph_governance_review", projectionDigest: "stable", verificationProbeExecutions: [] },
        verificationProbeExecutions: [{ probeIndex: 0, descriptor: probeDescriptor, status: "completed", resultDigest,
          returnedReadRefs: [], returnedGraphRefs: [], returnedProposalRefs: ["local:op-1"] }],
      } } })
    }
    for (const messages of sent.slice(1)) {
      const deltas = messages.flatMap(parseModelContextDelta) as { input: { verificationProbeExecutions?: unknown[] } }[]
      expect(deltas.at(-1)?.input.verificationProbeExecutions).toMatchObject([{ probeIndex: 0, resultDigest: "current-result" }])
      expect(messages.join("")).not.toContain("superseded-result")
      expect(messages.join("")).not.toContain('"verificationProbeExecutions":[]')
      expect(messages.join("").split("current-result")).toHaveLength(2)
    }
  })

  it("returns the missing-probe gate as a correctable tool receipt instead of terminating ingestion", async () => {
    const coordinator = new VerificationProbeCoordinator()
    let calls = 0
    const { input, history } = phaseFixture(context => {
      calls += 1
      const corrected = JSON.stringify(context.messages).includes("AI must define at least one verification probe")
      return fauxAssistantMessage(
        fauxToolCall("submit_phase_result", corrected ? probeSubmission : finalSubmission),
        { stopReason: "toolUse" })
    })
    const executed = await runPiIngestPhase({
      ...reviewPhase(input),
      validateSubmission: result => {
        if (result.requestedReads.length === 0) coordinator.assertAssessments(result.artifact, [])
      },
    })

    expect(calls).toBe(2)
    expect(executed.result.outcome).toBe("request_read")
    expect(executed.result.requestedReads[0]?.verificationProbe).toEqual(probeDescriptor)
    expect(history.filter(row => row.content?.includes("AI must define at least one verification probe"))).toHaveLength(1)
  })
})
