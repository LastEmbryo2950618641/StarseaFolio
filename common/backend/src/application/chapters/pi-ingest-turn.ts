import { randomUUID } from "node:crypto"

import { Agent, type AgentTool } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai"
import { modelPhaseResultSchema, phaseResultEnvelopeSchema, type AIPhase, type ModelContextMessage, type ModelContextMessageDraft, type PhaseRequestEnvelope, type PhaseResultEnvelope } from "@starseafolio/contracts"
import { parsePhaseArtifact } from "@starseafolio/prompt-contracts"

import { canonicalizeEvidenceReadId } from "../context/evidence-version-key.js"
import { MODEL_CONTEXT_DELTA_HEADER, ModelContextAppender } from "../context/model-context-appender.js"
import { CONTEXT_FOLD_SUMMARY_PROTOCOL } from "../context/context-compacting-execution.js"
import type { AuthorModelBinding, IngestionSkillSession, PhaseModelExecution, PhaseModelUsage, TurnPhaseInput } from "../turns/ports/ai-model-port.js"
import { authorReadRequests, failedAssistant } from "./pi-author-turn.js"

const INGEST_TOOLS = ["load_skill", "submit_phase_result"] as const

export type PiIngestPhaseInput = Readonly<{
  binding: AuthorModelBinding
  request: PhaseRequestEnvelope
  history: readonly ModelContextMessage[]
  systemPrompt: string
  phasePrompt: string
  skill?: IngestionSkillSession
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
  if (row.role === "assistant" && message.role === "assistant") return failedAssistant(message) ? undefined : message
  if (message.role === "toolResult" && typeof message.toolCallId === "string") return message
  return undefined
}

/** Restore the ingest transcript. Prior JSON exchanges stay visible as text so a continued task does not resend the chapter body. */
export function restorePiIngestHistory(rows: readonly ModelContextMessage[]): Message[] {
  const messages: Message[] = []
  for (const row of rows) {
    if (!row.content) continue
    if (row.kind === "pi_message") {
      const message = nativeMessage(row)
      if (message) messages.push(message)
      continue
    }
    if (row.kind === "phase_protocol" || row.kind === "system_rules") continue
    if (row.kind === "phase_request" && row.content.startsWith("MANDATORY OUTPUT CONTRACT")) continue
    if (row.kind === "phase_instruction" && row.phase !== undefined
      && !row.content.startsWith(`{"protocol":"${CONTEXT_FOLD_SUMMARY_PROTOCOL}"`)) {
      messages.push({ role: "user", content: row.content, timestamp: row.createdAtMs })
      continue
    }
    if (row.kind === "phase_request" || row.kind === "phase_instruction" || row.kind === "host_action") {
      messages.push({ role: "user", content: row.content, timestamp: row.createdAtMs })
      continue
    }
    if (row.kind === "phase_response") {
      messages.push({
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

function usageFrom(messages: readonly AssistantMessage[], startedAt: number): PhaseModelUsage {
  let inputTokens = 0
  let outputTokens = 0
  let cacheHitInputTokens = 0
  let cacheMissInputTokens = 0
  let lastRequestInputTokens: number | undefined
  for (const message of messages) {
    const input = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
    inputTokens += input
    outputTokens += message.usage.output
    cacheHitInputTokens += message.usage.cacheRead
    cacheMissInputTokens += message.usage.input + message.usage.cacheWrite
    lastRequestInputTokens = input
  }
  return {
    modelCalls: messages.length,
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
  const deltaText = appender.formatDelta(appender.createDelta(input.request, input.request, previous))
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

  const history = restorePiIngestHistory(priorHistory)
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
    streamFn: input.binding.streamFn,
  })
  const unsubscribe = agent.subscribe(async (event) => {
    if (event.type !== "message_end") return
    const message = event.message
    if (message.role !== "assistant" && message.role !== "toolResult") return
    if (message.role === "assistant") assistants.push(message)
    await input.persist([{
      role: message.role === "assistant" ? "assistant" : "system",
      kind: "pi_message",
      content: JSON.stringify(message.role === "assistant" && failedAssistant(message) ? { ...message, content: [] } : message),
      ...scope,
    }])
  })
  const abort = () => agent.abort()
  input.signal?.addEventListener("abort", abort, { once: true })
  try {
    await agent.prompt(appended.map((message) => ({ role: "user" as const, content: message.content ?? "", timestamp: input.now() })))
    input.signal?.throwIfAborted()
    if (submitted === undefined) {
      const last = assistants.at(-1)
      if (last && failedAssistant(last) && last.errorMessage) throw new Error(`章节入库模型响应中断：${last.errorMessage}`)
      throw new Error("章节入库的 Pi 回合没有提交阶段结果。")
    }
    return {
      result: submitted as PhaseModelExecution["result"],
      usage: usageFrom(assistants, startedAt),
    }
  } finally {
    unsubscribe()
    input.signal?.removeEventListener("abort", abort)
  }
}

export const PI_INGEST_TOOL_NAMES = INGEST_TOOLS
export { MODEL_CONTEXT_DELTA_HEADER }
