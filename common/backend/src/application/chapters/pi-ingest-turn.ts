import { randomUUID } from "node:crypto"

import { Agent, type AgentTool } from "@earendil-works/pi-agent-core"
import { normalizeContext, type AssistantMessage, type Message, type ToolResultMessage } from "@earendil-works/pi-ai"
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options"
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate"
import { modelPhaseResultSchema, phaseResultEnvelopeSchema, type AIPhase, type ModelContextMessage, type ModelContextMessageDraft, type PhaseRequestEnvelope, type PhaseResultEnvelope, type VisibleModelContextMessage } from "@starseafolio/contracts"
import { parsePhaseArtifact } from "@starseafolio/prompt-contracts"

import { digest } from "../../core/identity/digest.js"
import { canonicalizeEvidenceReadId } from "../context/evidence-version-key.js"
import { MODEL_CONTEXT_DELTA_HEADER, ModelContextAppender, parseModelContextDelta } from "../context/model-context-appender.js"
import { CONTEXT_FOLD_SUMMARY_PROTOCOL, foldContextMessages, type ContextCompactionEvent } from "../context/context-compacting-execution.js"
import { estimateModelMessageTokens } from "../context/context-window-manager.js"
import type { AIModelPort, AuthorModelBinding, IngestionSkillSession, PhaseModelExecution, PhaseModelUsage, TurnPhaseInput } from "../turns/ports/ai-model-port.js"
import { authorReadRequests, collectPiFoldGroups, failedAssistant, foldText, requestWeight } from "./pi-author-turn.js"

const INGEST_TOOLS = ["load_skill", "submit_phase_result"] as const

export type PiIngestPhaseInput = Readonly<{
  binding: AuthorModelBinding
  request: PhaseRequestEnvelope
  history: readonly ModelContextMessage[]
  systemPrompt: string
  phasePrompt: string
  skill?: IngestionSkillSession
  compaction?: Pick<AIModelPort, "compressContext"> & Readonly<{
    triggerRatio: number
    targetRatio: number
    lastRequestInputTokens?: number
    onCompacted: (event: ContextCompactionEvent) => Promise<void>
  }>
  persist: (messages: readonly ModelContextMessageDraft[]) => Promise<void>
  now: () => number
  signal?: AbortSignal
}>

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function nativeMessage(row: ModelContextMessage): AssistantMessage | ToolResultMessage | undefined {
  if (row.kind !== "pi_message" || !row.content) return undefined
  const message = JSON.parse(row.content) as AssistantMessage | ToolResultMessage
  if (!Array.isArray(message?.content) || !Number.isFinite(message.timestamp)) return undefined
  if (row.role === "assistant" && message.role === "assistant") return message
  if (message.role === "toolResult" && typeof message.toolCallId === "string") return message
  return undefined
}

function incomplete(message: AssistantMessage): boolean {
  return failedAssistant(message) || message.stopReason === "length"
}

/** Restore complete exchanges only. Old checkpoints can contain truncated calls and their synthetic errors. */
export function restorePiIngestHistory(rows: readonly ModelContextMessage[], ids?: WeakMap<Message, string>): Message[] {
  const messages: Message[] = []
  const pending = new Map<string, string>()
  const batch: Message[] = []
  for (const row of rows) {
    // Never pair a reply across a new request or another assistant, even when IDs are reused.
    if (row.kind !== "pi_message" || row.role === "assistant") {
      pending.clear()
      batch.length = 0
    }
    if (!row.content) continue
    const append = (message: Message) => {
      ids?.set(message, row.messageId)
      messages.push(message)
    }
    if (row.kind === "pi_message") {
      const message = nativeMessage(row)
      if (message?.role === "assistant") {
        if (incomplete(message)) continue
        const calls = message.content.filter(block => block.type === "toolCall")
        if (!calls.length) {
          append(message)
          continue
        }
        for (const call of calls) pending.set(call.id, call.name)
        if (pending.size !== calls.length) {
          pending.clear()
          continue
        }
        ids?.set(message, row.messageId)
        batch.push(message)
      } else if (message && pending.has(message.toolCallId) && pending.get(message.toolCallId) === message.toolName) {
        pending.delete(message.toolCallId)
        ids?.set(message, row.messageId)
        batch.push(message)
        if (!pending.size) messages.push(...batch)
      }
      continue
    }
    if (row.kind === "phase_request" && row.content.startsWith("MANDATORY OUTPUT CONTRACT")) continue
    if (row.kind === "phase_request" || row.kind === "phase_instruction" || row.kind === "host_action") {
      append({ role: "user", content: visibleFoldText(row), timestamp: row.createdAtMs })
    }
    if (row.kind === "phase_response") {
      append({
        role: "assistant",
        content: [{ type: "text", text: row.content }],
        api: "openai-completions",
        provider: "worldseed",
        model: "history",
        timestamp: row.createdAtMs,
        stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      })
    }
  }
  return messages
}

function usageFrom(messages: readonly AssistantMessage[], startedAt: number, folds: readonly PhaseModelUsage[]): PhaseModelUsage {
  let inputTokens = 0
  let outputTokens = 0
  let cacheHitInputTokens = 0
  let cacheMissInputTokens = 0
  let modelCalls = messages.length
  for (const usage of folds) {
    modelCalls += usage.modelCalls ?? 1
    inputTokens += usage.inputTokens
    outputTokens += usage.outputTokens
    cacheHitInputTokens += usage.cacheHitInputTokens ?? 0
    cacheMissInputTokens += usage.cacheMissInputTokens ?? (usage.inputTokens - (usage.cacheHitInputTokens ?? 0))
  }
  let lastRequestInputTokens: number | undefined
  for (const message of messages) {
    const input = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
    inputTokens += input
    outputTokens += message.usage.output
    cacheHitInputTokens += message.usage.cacheRead
    cacheMissInputTokens += message.usage.input + message.usage.cacheWrite
    if (input > 0) lastRequestInputTokens = input
  }
  return {
    modelCalls,
    inputTokens,
    outputTokens,
    latencyMs: Math.max(0, Date.now() - startedAt),
    ...(lastRequestInputTokens === undefined ? {} : { lastRequestInputTokens }),
    ...(cacheHitInputTokens + cacheMissInputTokens === 0 ? {} : { cacheHitInputTokens, cacheMissInputTokens }),
  }
}

function deltaAlreadyVisible(history: readonly ModelContextMessage[], deltaText: string): boolean {
  return history.some((message) => message.content === deltaText)
}

function isFold(row: ModelContextMessage): boolean {
  return row.kind === "phase_instruction" && row.content?.startsWith(`{"protocol":"${CONTEXT_FOLD_SUMMARY_PROTOCOL}"`) === true
}

// Read aliases may be reused. Record the version of the actual evidence in each hidden delta,
// never all read IDs from the current (unmodified) checkpoint request.
function evidenceKey(value: unknown): string | undefined {
  const item = record(value)
  if (typeof item.ownerKind !== "string" || typeof item.ownerId !== "string") return undefined
  const content = item.digest ?? item.semanticText
  if (typeof content !== "string" && typeof item.versionKey !== "string") return undefined
  return digest(JSON.stringify([item.ownerKind, item.ownerId, item.visibility, item.revisionId, item.versionKey, content]))
}

function foldKeys(row: ModelContextMessage): string[] {
  if (!isFold(row)) return []
  const keys: unknown = JSON.parse(row.content!).ingestEvidenceKeys
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : []
}

function visibleFoldText(row: ModelContextMessage): string {
  if (!isFold(row)) return row.content!
  const data = record(JSON.parse(row.content!))
  delete data.ingestEvidenceKeys
  return JSON.stringify(data)
}

function hiddenEvidenceKeys(row: ModelContextMessage, taskId: string): string[] {
  if (isFold(row)) return row.taskId === taskId ? foldKeys(row) : []
  if (!row.content || row.kind !== "phase_request") return []
  const input = record(record(parseModelContextDelta(row.content)[0]).input)
  return [input.readEvidence, input.presentationEvidence].flatMap(items => Array.isArray(items)
    ? items.map(evidenceKey).filter((key): key is string => key !== undefined) : [])
}

function deltaRequest(request: PhaseRequestEnvelope, history: readonly ModelContextMessage[]): PhaseRequestEnvelope {
  const seen = new Set(history.flatMap(row => row.taskId === request.taskId ? foldKeys(row) : []))
  if (!seen.size) return request
  const input = request.input as TurnPhaseInput
  const refresh = new Set((input.resurfacedReadIds ?? []).map(id => canonicalizeEvidenceReadId(id, input.readEvidence)))
  const readEvidence = input.readEvidence.filter(item => !seen.has(evidenceKey(item) ?? "") || refresh.has(item.readId))
  return { ...request, input: { ...input, readEvidence } }
}

// The SDK clamps maxTokens again inside streamSimple, using the last assistant's *total* usage.
// Run at the native request boundary, including after tool results, not just at phase entry.
function ingestContext(input: PiIngestPhaseInput, history: ModelContextMessage[], ids: WeakMap<Message, string>,
  costs: PhaseModelUsage[], usage: () => PhaseModelUsage) {
  const config = input.compaction
  const model = input.binding.model
  const windowTokens = model.contextWindow
  const rows = new Map(history.map(row => [row.messageId, row]))
  const archived = new Set<string>()
  const summaries: Message[] = []
  const outdated = new WeakSet<Message>()
  const active = new WeakSet<Message>()
  const lastFold = history.findLast(isFold)?.sequence ?? -1
  let prior = config?.lastRequestInputTokens
  const weight = (messages: Message[]) => messages.reduce((sum, message) => sum + requestWeight(message), 0)
  function project(messages: Message[]): Message[] {
    const kept = messages.filter(message => !archived.has(ids.get(message) ?? ""))
    kept.splice(kept[0]?.role === "system" ? 1 : 0, 0, ...summaries)
    // Only invalidate the SDK estimate for a prefix we replaced. Never edit persisted usage or the live ledger.
    return kept.map(message => message.role !== "assistant" || !outdated.has(message) ? message : {
      ...message, usage: { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    })
  }
  return async (messages: Message[], cap: number, signal: AbortSignal, checkBudget: () => void): Promise<Message[]> => {
    checkBudget()
    for (const message of messages) {
      const row = rows.get(ids.get(message) ?? "")
      if (row && row.sequence < lastFold) outdated.add(message)
      if (row?.taskId === input.request.taskId && row.phase === input.request.phase) active.add(message)
    }
    const outgoing = project(messages)
    const local = weight(outgoing)
    const native = estimateContextTokens(outgoing)
    const estimated = Math.max(local, native.tokens, native.lastUsageIndex === null ? prior ?? 0 : 0)
    prior = undefined
    const thresholdTokens = Math.floor(windowTokens * (config?.triggerRatio ?? 1))
    const fits = (batch: Message[], tokens: number) => tokens + cap + 4096 <= windowTokens &&
      clampMaxTokensToContext(model, normalizeContext({ messages: batch }), cap) === cap
    const hasRoom = fits(outgoing, Math.max(local, native.tokens))
    if (windowTokens <= 0 || (estimated < thresholdTokens && hasRoom)) return outgoing

    // Only earlier, persisted groups are eligible. The live delta, prompt and current tools have no id.
    const groups = collectPiFoldGroups(messages.filter(m => !archived.has(ids.get(m) ?? "")), ids, active)
    const sources = new Map<string, string[]>()
    const projection = groups.map((group): VisibleModelContextMessage => {
      const first = group[0]!
      const row = rows.get(ids.get(first)!)!
      sources.set(row.messageId, group.map(m => ids.get(m)!))
      return { ...row, content: first.role === "user" ? visibleFoldText(row) : group.map(foldText).join("\n") }
    })
    const budget = input.request.remainingBudget
    const maxFolds = Math.min(3, budget.remainingCalls - (usage().modelCalls ?? 0) - 1)
    const compress = config?.compressContext
    if (config && compress && projection.length && maxFolds > 0) {
      const projected = projection.reduce((sum, row) => sum + estimateModelMessageTokens(row.content), 0)
      const folded = await foldContextMessages({
        model: { async compressContext(args) {
          checkBudget()
          if ((usage().modelCalls ?? 0) + 1 >= budget.remainingCalls) throw new Error("章节入库压缩后将没有剩余调用预算。")
          return compress(args)
        } },
        messages: projection, currentTurnId: input.request.turnId, windowTokens,
        targetRatio: Math.min(config.targetRatio, (windowTokens - cap - 4096) / windowTokens),
        businessStage: "ingestion", compressionOutputTokens: cap,
        fixedInputTokens: Math.max(0, local - projected), observedInputTokens: estimated,
        createMessageId: randomUUID, sourceMessageIds: row => sources.get(row.messageId)!, signal,
        requireReduction: true, maxFolds, onCompressionUsage: cost => costs.push(cost),
      })
      checkBudget()
      const hiddenMessageIds = folded.hiddenMessageIds.flatMap(id => sources.get(id)!)
      if (hiddenMessageIds.length) {
        const foldMessages = folded.foldMessages.map(draft => {
          const data = JSON.parse(draft.content) as { foldedMessageIds: string[] }
          const keys = new Set(data.foldedMessageIds.flatMap(id => hiddenEvidenceKeys(rows.get(id)!, input.request.taskId)))
          return !keys.size ? draft : { ...draft, content: JSON.stringify({ ...data, ingestEvidenceKeys: [...keys] }) }
        })
        for (const id of hiddenMessageIds) archived.add(id)
        for (const m of messages) if (m.role === "assistant") outdated.add(m)
        for (const draft of folded.foldMessages) summaries.push({ role: "user", content: draft.content, timestamp: input.now() })
        const next = project(messages)
        await config.onCompacted({ reason: "usage_threshold", thresholdTokens, observedInputTokens: estimated,
          estimatedInputTokens: weight(next), hiddenMessageIds, foldMessages, remainingMessageCount: next.length })
        signal.throwIfAborted()
        if (fits(next, weight(next))) return next
      } else if (hasRoom) return outgoing
    } else if (hasRoom) return outgoing
    throw new Error(`章节入库上下文不足：${windowTokens} token 的窗口无法为本步预留 ${cap} token 输出。请缩小资料范围或换用更大上下文的模型后继续入库。`)
  }
}

function parseIngestSubmission(value: unknown, phase: AIPhase): ReturnType<typeof modelPhaseResultSchema.parse> {
  const result = record(value)
  const artifact = record(result.artifact)
  const field = phase === "settings_extraction" ? "finalSelfReview" : undefined
  if (field !== undefined && typeof result[field] === "string"
    && result.artifact !== null && typeof result.artifact === "object" && !Array.isArray(result.artifact)
    && (artifact[field] === undefined || artifact[field] === result[field])) {
    const rest = { ...result }
    delete rest[field]
    value = { ...rest, artifact: { ...artifact, [field]: result[field] } }
  }
  return modelPhaseResultSchema.parse(value)
}

function assembleIngestResult(value: unknown, request: PhaseRequestEnvelope): PhaseResultEnvelope {
  const semantic = parseIngestSubmission(value, request.phase)
  const input = request.input as TurnPhaseInput
  const citedReadIds = semantic.citedReadIds.map((readId) => canonicalizeEvidenceReadId(readId, input.readEvidence ?? []))
  const artifact = semantic.artifact === undefined ? undefined : parsePhaseArtifact(request.phase, semantic.artifact)
  const requestedReads = semantic.outcome === "request_read"
    ? authorReadRequests({ reads: semantic.requestedReads }, randomUUID, 24)
    : []
  return phaseResultEnvelopeSchema.parse({
    schemaVersion: 1,
    envelopeId: request.envelopeId,
    contextId: request.contextId,
    phase: request.phase,
    outcome: semantic.outcome,
    ...(artifact === undefined ? {} : { artifact }),
    requestedReads,
    citedReadIds,
    producedArtifactIds: [],
    decisionRecordIds: [],
    unresolvedDependencies: semantic.unresolvedDependencies,
    reason: semantic.reason,
    selfReview: semantic.selfReview,
  })
}

/**
 * One Pi Agent turn for a chapter-ingest phase. The system prompt and tools stay
 * fixed; each phase only appends the new materials and the current instruction.
 */
export async function runPiIngestPhase(input: PiIngestPhaseInput): Promise<PhaseModelExecution> {
  input.signal?.throwIfAborted()
  const startedAt = Date.now()
  const priorHistory = [...input.history]
  const appender = new ModelContextAppender()
  const previous = priorHistory.flatMap((message) => message.content === undefined ? [] : [{
    messageId: message.messageId,
    sequence: message.sequence,
    role: message.role,
    kind: message.kind,
    content: message.content,
    ...(message.taskId === undefined ? {} : { taskId: message.taskId }),
    ...(message.turnId === undefined ? {} : { turnId: message.turnId }),
    ...(message.phase === undefined ? {} : { phase: message.phase }),
  }])
  const deltaText = appender.formatDelta(appender.createDelta(input.request, deltaRequest(input.request, priorHistory), previous))
  const appended: ModelContextMessageDraft[] = []
  const scope = { taskId: input.request.taskId, turnId: input.request.turnId, phase: input.request.phase }
  if (!deltaAlreadyVisible(priorHistory, deltaText)) {
    appended.push({ role: "user", kind: "phase_request", content: deltaText, ...scope })
  }
  appended.push({ role: "user", kind: "phase_instruction", content: input.phasePrompt, ...scope })
  await input.persist(appended)

  let submitted: unknown
  const assistants: AssistantMessage[] = []
  const tools: AgentTool[] = [
    {
      name: "load_skill",
      label: "load_skill",
      description: "加载当前入库步骤公布的 Skill。只能加载宿主本步提供的 Skill ID。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["skillId"],
        properties: { skillId: { type: "string" } },
      },
      async execute(_id, args) {
        const skillId = record(args).skillId
        const skill = input.skill
        if (skill === undefined || skillId !== skill.id) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "error", code: "skill_not_available", message: "只可加载当前子阶段提供的 Skill。" }) }], details: {}, isError: true }
        }
        if (skill.receipt !== undefined) {
          return { content: [{ type: "text", text: JSON.stringify({ status: "skill_already_loaded", skillId: skill.id }) }], details: {} }
        }
        const loaded = await skill.load()
        const receipt = { status: "skill_loaded" as const, skillId: skill.id, digest: loaded.digest, text: loaded.text }
        skill.receipt = receipt
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: {} }
      },
    },
    {
      name: "submit_phase_result",
      label: "submit_phase_result",
      description: "提交当前入库步骤的阶段结果。宿主校验通过后本步结束。需要补读时把 outcome 设为 request_read 并给出 requestedReads。",
      parameters: {
        type: "object",
        additionalProperties: true,
        required: ["outcome", "reason", "selfReview"],
        properties: {
          outcome: { type: "string" },
          artifact: {},
          requestedReads: { type: "array" },
          citedReadIds: { type: "array" },
          unresolvedDependencies: { type: "array" },
          reason: { type: "string" },
          selfReview: { type: "string" },
          finalSelfReview: { type: "string" },
        },
      },
      async execute(_id, args) {
        try {
          const result = assembleIngestResult(args, input.request)
          submitted = result
          return {
            content: [{ type: "text", text: JSON.stringify({ status: "accepted", phase: input.request.phase, outcome: result.outcome }) }],
            details: {},
            terminate: true,
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            content: [{ type: "text", text: JSON.stringify({ status: "error", message }) }],
            details: {},
            isError: true,
          }
        }
      },
    },
  ]

  const ids = new WeakMap<Message, string>()
  const history = restorePiIngestHistory(priorHistory, ids)
  const costs: PhaseModelUsage[] = []
  const usage = () => usageFrom(assistants, startedAt, costs)
  const prepare = ingestContext(input, priorHistory, ids, costs, usage)
  const budget = input.request.remainingBudget
  let rejectingTools = false
  let inFlight = false
  let retried = false
  let reminder: Message | undefined
  const agent = new Agent({
    initialState: {
      model: input.binding.model,
      thinkingLevel: input.binding.thinkingLevel,
      systemPrompt: input.systemPrompt,
      tools,
      messages: history,
    },
    sessionId: input.request.taskId,
    toolExecution: "sequential",
    async streamFn(model, context, options) {
      const signal = input.signal && options?.signal ? AbortSignal.any([input.signal, options.signal])
        : input.signal ?? options?.signal ?? new AbortController().signal
      const checkBudget = () => {
        signal.throwIfAborted()
        const used = usage()
        if ((used.modelCalls ?? 0) >= budget.remainingCalls || used.inputTokens >= budget.remainingInputTokens
          || used.outputTokens >= budget.remainingOutputTokens || input.now() >= budget.deadlineAtMs) {
          throw new Error("章节入库已达到本次任务预算，请检查预算后继续入库。")
        }
      }
      checkBudget()
      let skipBatch = false
      const messages = context.messages.filter(message => {
        if (message.role !== "toolResult") skipBatch = message.role === "assistant" && incomplete(message)
        return !skipBatch
      })
      if (reminder) messages.push(reminder)
      const prepared = await prepare(messages, model.maxTokens, signal, checkBudget)
      checkBudget()
      const stream = input.binding.streamWithRequiredTool ?? input.binding.streamFn
      inFlight = true
      reminder = undefined
      return stream(model, normalizeContext({ messages: prepared }), { ...options, signal, maxTokens: model.maxTokens })
    },
    finishTurn({ message, toolResults }) {
      if (submitted !== undefined || failedAssistant(message)) return { action: "end" }
      if (message.stopReason !== "length" && toolResults.length > 0) return
      // Never continue a partial JSON document or execute a truncated tool call.
      if (retried || input.signal?.aborted || (usage().modelCalls ?? 0) >= budget.remainingCalls) return { action: "end" }
      retried = true
      reminder = { role: "user", timestamp: input.now(), content: "上次未完整提交。不要续接残片、重复加载已取得的规则或只回复文本。请精简内容，用 submit_phase_result 重新提交完整的本步结果。" }
      return { action: "continue" }
    },
  })
  const unsubscribe = agent.subscribe(async (event) => {
    if (event.type !== "message_end") return
    const message = event.message
    if (message.role !== "assistant" && message.role !== "toolResult") return
    if (message.role === "assistant") {
      if (inFlight) assistants.push(message)
      inFlight = false
      rejectingTools = incomplete(message)
    } else if (rejectingTools) return
    await input.persist([{
      role: message.role === "assistant" ? "assistant" : "system",
      kind: "pi_message",
      content: JSON.stringify(message.role === "assistant" && incomplete(message) ? { ...message, content: [] } : message),
      ...scope,
    }])
  })
  const abort = () => agent.abort()
  input.signal?.addEventListener("abort", abort, { once: true })
  try {
    input.signal?.throwIfAborted()
    await agent.prompt(appended.map((message) => ({ role: "user" as const, content: message.content ?? "", timestamp: input.now() })))
    input.signal?.throwIfAborted()
    if (agent.state.errorMessage) throw new Error(`章节入库模型响应中断：${agent.state.errorMessage}`)
    if (submitted === undefined) {
      const last = assistants.at(-1)
      if (last && failedAssistant(last)) throw new Error(`章节入库模型响应中断：${last.errorMessage ?? last.stopReason}`)
      if (last?.stopReason === "length") {
        throw new Error(`章节入库（${input.request.phase}）输出被截断：本次生成 ${last.usage.output} token，配置上限 ${input.binding.model.maxTokens}。未采纳不完整结果，请继续入库。`)
      }
      throw new Error(`章节入库（${input.request.phase}）未提交有效阶段结果，请继续入库。`)
    }
    return { result: submitted as PhaseModelExecution["result"], usage: usage() }
  } catch (cause) {
    const error = new Error(cause instanceof Error ? cause.message : String(cause), { cause })
    if (cause instanceof Error) error.name = cause.name
    throw Object.assign(error, { usage: usage() })
  } finally {
    unsubscribe()
    input.signal?.removeEventListener("abort", abort)
  }
}

export const PI_INGEST_TOOL_NAMES = INGEST_TOOLS
export { MODEL_CONTEXT_DELTA_HEADER }
