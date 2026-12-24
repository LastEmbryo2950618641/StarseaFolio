import { randomUUID } from "node:crypto"

import { Agent, type AgentTool } from "@earendil-works/pi-agent-core"
import { lazyStream } from "@earendil-works/pi-ai/api/lazy"
import { normalizeContext, type AssistantMessage, type AssistantMessageEvent, type Message, type ToolResultMessage } from "@earendil-works/pi-ai"
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options"
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate"
import { modelPhaseResultSchema, phaseResultEnvelopeSchema, type AIPhase, type ModelContextMessage, type ModelContextMessageDraft, type PhaseRequestEnvelope, type PhaseResultEnvelope, type VisibleModelContextMessage } from "@starseafolio/contracts"
import { parsePhaseArtifact } from "@starseafolio/prompt-contracts"

import { digest } from "../../core/identity/digest.js"
import { canonicalizeEvidenceReadId } from "../context/evidence-version-key.js"
import { MODEL_CONTEXT_DELTA_HEADER, ModelContextAppender, parseModelContextDelta, revisionEvidenceIdentity } from "../context/model-context-appender.js"
import { CONTEXT_FOLD_SUMMARY_PROTOCOL, foldContextMessages, readContextLengthError, valueAppearsIn, type ContextCompactionEvent } from "../context/context-compacting-execution.js"
import { estimateModelMessageTokens } from "../context/context-window-manager.js"
import type { AIModelPort, AuthorModelBinding, IngestionSkillSession, PhaseModelExecution, PhaseModelUsage, TurnPhaseInput } from "../turns/ports/ai-model-port.js"
import { authorReadRequests, collectPiFoldGroups, failedAssistant, foldText, requestWeight } from "./pi-author-turn.js"

const INGEST_TOOLS = ["load_skill", "submit_phase_result"] as const

export class IngestContextPause extends Error {
  override name = "IngestContextPause"
}

export type PiIngestPhaseInput = Readonly<{
  binding: AuthorModelBinding
  request: PhaseRequestEnvelope
  history: readonly ModelContextMessage[]
  systemPrompt: string
  phasePrompt: string
  validateSubmission?: (result: PhaseResultEnvelope) => void
  /** Handled read-only requests stay within the native turn; only new reads hand off to the host. */
  readReceipt?: (reads: PhaseResultEnvelope["requestedReads"]) => Readonly<Record<string, unknown>> | undefined
  skill?: IngestionSkillSession
  compaction?: Pick<AIModelPort, "compressContext"> & Readonly<{
    triggerRatio: number
    targetRatio: number
    lastRequestInputTokens?: number
    onCompacted: (event: ContextCompactionEvent) => Promise<readonly string[] | void>
  }>
  persist: (messages: readonly ModelContextMessageDraft[], replaceMessageIds?: readonly string[]) => Promise<readonly string[] | void>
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
  const identity = revisionEvidenceIdentity(value)
  return identity === undefined ? undefined : digest(identity)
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
  const keys = [input.readEvidence, input.presentationEvidence].flatMap(items => Array.isArray(items)
    ? items.map(evidenceKey).filter((key): key is string => key !== undefined) : [])
  if (input.workspaceCatalog !== undefined) keys.push(`catalog:${digest(input.workspaceCatalog)}`)
  return keys
}

function deltaRequest(request: PhaseRequestEnvelope, history: readonly ModelContextMessage[]): PhaseRequestEnvelope {
  const seen = new Set(history.flatMap(row => row.taskId === request.taskId ? foldKeys(row) : []))
  if (!seen.size) return request
  const input = request.input as TurnPhaseInput
  const refresh = new Set((input.resurfacedReadIds ?? []).map(id => canonicalizeEvidenceReadId(id, input.readEvidence)))
  const readEvidence = input.readEvidence.filter(item => !seen.has(evidenceKey(item) ?? "") || refresh.has(item.readId))
  const { workspaceCatalog, ...rest } = input
  const omitCatalog = workspaceCatalog !== undefined && seen.has(`catalog:${digest(workspaceCatalog)}`)
  return { ...request, input: { ...(omitCatalog ? rest : input), readEvidence } }
}

type IngestScope = Pick<ModelContextMessageDraft, "taskId" | "turnId" | "phase">
const appender = new ModelContextAppender()

/** Keep the manuscript in its own slot, even when resuming a pre-split checkpoint.
 * The source envelope, evidence ledger and published text are never modified. */
function splitIngestDelta(delta: Record<string, unknown>, scope: IngestScope, body: string | undefined,
  includeBody: boolean, batchTokens: number): ModelContextMessageDraft[] {
  const parts: ModelContextMessageDraft[] = []
  const { userInput, readEvidence, presentationEvidence, workspaceCatalog, ...fixed } = record(delta.input)
  const { input: _input, protectedInput: _protected, ...header } = delta
  const add = (part: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    parts.push({ ...scope, role: "user", kind: "phase_request", content: appender.formatDelta({
      ...extra, ingestPart: part, input,
    }) })
  }
  if (includeBody && body !== undefined) {
    add("body", { workflow: "revision", userInput: body }, { protectedInput: "revision_body" })
  }
  if (body === undefined && userInput !== undefined) fixed.userInput = userInput
  const refresh = new Set(Array.isArray(fixed.resurfacedReadIds) ? fixed.resurfacedReadIds : [])
  const material = (name: string, values: unknown) => {
    if (!Array.isArray(values)) return
    let batch: unknown[] = []
    let size = 0
    const refreshed: unknown[] = []
    const flush = () => {
      if (batch.length) add("evidence", { [name]: batch })
      batch = []
      size = 0
    }
    for (const item of values) {
      const evidence = record(item)
      const aliases = Array.isArray(evidence.readIdAliases) ? evidence.readIdAliases : []
      if (evidence.ownerKind === "workspace:world_rules") {
        add("control", { [name]: [item] })
        continue
      }
      if ([evidence.readId, evidence.canonicalReadId, ...aliases].some(id => refresh.has(id))) {
        refreshed.push(item)
        continue
      }
      const tokens = estimateModelMessageTokens(JSON.stringify(item))
      if (size + tokens > batchTokens) flush()
      batch.push(item)
      size += tokens
    }
    flush()
    // Keep each explicitly requested source separate from both the control
    // header and the older evidence pool. A single source can still be split.
    for (const item of refreshed) add("evidence", { [name]: [item] }, { resurfaced: true })
  }
  if (workspaceCatalog !== undefined) add("catalog", { workspaceCatalog })
  material("readEvidence", readEvidence)
  material("presentationEvidence", presentationEvidence)
  add("control", fixed, header)
  return parts
}

/** An append returns the database IDs, so even the first, newly read evidence
 * can be replaced atomically before PI makes the first business call. */
async function persistRows(input: PiIngestPhaseInput, drafts: ModelContextMessageDraft[], sequence: number,
  replaced: string[] = []): Promise<ModelContextMessage[]> {
  const ids = await input.persist(drafts, replaced)
  return drafts.map((draft, index) => ({ ...draft, sequence: sequence + index,
    messageId: ids?.[index] ?? randomUUID(), chainId: input.request.contextId, projectId: input.request.projectId,
    createdAtMs: input.now(), contentDigest: digest(draft.content ?? ""), tokenEstimate: estimateModelMessageTokens(draft.content ?? ""),
  }))
}

// Legacy Pi messages have no originPhaseRunId. Retire only the invalidated
// steps of this task; independent input rows and loaded skills remain usable.
export function staleIngestExchangeIds(rows: readonly ModelContextMessage[], taskId: string, phases: ReadonlySet<AIPhase>): string[] {
  return rows.flatMap(row => {
    if (row.taskId !== taskId || !row.phase || !phases.has(row.phase) || !row.content) return []
    if (row.kind === "phase_request") {
      const delta = record(parseModelContextDelta(row.content)[0])
      const fields = record(delta.input)
      // Only retire dynamic control messages. Manuscripts, evidence, catalog,
      // inherited rules, summaries and mixed legacy inputs are retained.
      return delta.ingestPart === "control" && delta.phase && !fields.userInput && !fields.projectSettings
        && !fields.userRequirements && !fields.readEvidence && !fields.presentationEvidence ? [row.messageId] : []
    }
    if (row.kind === "phase_instruction" && !isFold(row)) return [row.messageId]
    if (row.kind !== "pi_message") return []
    const message = nativeMessage(row)
    if (message?.role === "toolResult" && message.toolName === "load_skill") return []
    if (message?.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.name === "load_skill")) return []
    return [row.messageId]
  })
}

// The static stage projection has an empty placeholder. Only the current
// checkpoint's top-level results are authoritative, even when index 0 recurs.
function projectProbeDelta(delta: Record<string, unknown>, historical: boolean): Record<string, unknown> {
  const fields = { ...record(delta.input) }
  const projection = record(fields.stageProjection)
  if (historical) delete fields.verificationProbeExecutions
  if (projection.verificationProbeExecutions !== undefined) {
    const { verificationProbeExecutions: _placeholder, ...stable } = projection
    fields.stageProjection = stable
  }
  return { ...delta, input: fields }
}

async function prepareIngestRows(input: PiIngestPhaseInput) {
  const { request } = input
  const source = request.input as TurnPhaseInput
  const body = source.workflow === "revision" ? source.userInput : undefined
  const batchTokens = Math.max(1024, Math.floor(input.binding.model.contextWindow / 12))
  const scope = { taskId: request.taskId, turnId: request.turnId, phase: request.phase }
  const history: ModelContextMessage[] = []
  const replacements: ModelContextMessageDraft[] = []
  const replaced: string[] = []
  const current = (row: ModelContextMessage) => row.taskId === request.taskId || (!row.taskId && row.turnId === request.turnId)
  let hasBody = false
  let sequence = (input.history.at(-1)?.sequence ?? -1) + 1
  for (const row of input.history) {
    if (body !== undefined && current(row) && row.kind === "phase_request" && row.content) {
      const delta = record(parseModelContextDelta(row.content)[0])
      const fields = record(delta.input)
      if (delta.ingestPart === "body") {
        if (hasBody || fields.userInput !== body) {
          replaced.push(row.messageId)
          continue
        }
        hasBody = true
      } else if (delta.input && !delta.ingestPart) {
        replaced.push(row.messageId)
        replacements.push(...splitIngestDelta(delta, { ...scope, phase: row.phase ?? request.phase }, body, !hasBody, batchTokens))
        hasBody = true
        continue
      }
    }
    history.push(row)
  }
  // Migrate only this active checkpoint, not the user's entire chain. No caller
  // can see a hidden mixed row without the corresponding replacement fields.
  if (replacements.length) {
    history.push(...await persistRows(input, replacements, sequence, replaced))
    sequence += replacements.length
    replaced.length = 0
  }
  const review = request.phase === "graph_governance_review" || request.phase === "semantic_review"
  if (review) {
    for (const [index, row] of history.entries()) {
      if (row.kind !== "phase_request" || !row.content?.includes('"verificationProbeExecutions"')) continue
      const prior = record(parseModelContextDelta(row.content)[0])
      if (prior.input) history[index] = { ...row, content: appender.formatDelta(projectProbeDelta(prior, true)) }
    }
  }
  const previous = history.flatMap(row => row.content === undefined ? [] : [{ ...row, content: row.content }])
  const rawDelta = record(appender.createDelta(request, deltaRequest(request, history), previous))
  const delta = review ? projectProbeDelta(rawDelta, false) : rawDelta
  // Identical content from another task is not the bound body of this task.
  const appended = splitIngestDelta(delta, scope, body, !hasBody, batchTokens)
    .filter(draft => !deltaAlreadyVisible(history, draft.content!) || draft.content!.includes('"ingestPart":"body"')
      || draft.content!.includes('"resurfacedReadIds"') || (review && draft.content!.includes('"verificationProbeExecutions"')))
  appended.push({ role: "user", kind: "phase_instruction", content: input.phasePrompt, ...scope })
  const rows = await persistRows(input, appended, sequence, replaced)
  return { history, rows, body }
}

// De-duplicate only the model projection. Never rewrite a stored tool call, a
// chapter or evidence to replace a repeated copy of the bound manuscript.
function manuscriptProjection(body: string | undefined) {
  const forms = new Set<string>()
  if (body) {
    forms.add(body)
    const prose = body.replace(/^# [^\r\n]+\r?\n\r?\n/u, "")
    if (prose.trim()) forms.add(prose)
    for (const value of [...forms]) forms.add(JSON.stringify(value).slice(1, -1))
  }
  const reference = "[见本次入库的完整确认稿]"
  const projectText = (text: string) => {
    for (const form of forms) if (text.includes(form)) text = text.replaceAll(form, reference)
    return text
  }
  const cache = new WeakMap<Message, Message>()
  return (message: Message): Message => {
    if (!body || message.role === "system") return message
    const previous = cache.get(message)
    if (previous) return previous
    let projected = message
    if (typeof message.content === "string") {
      const content = projectText(message.content)
      if (message.role === "user" && content !== message.content) projected = { ...message, content }
    } else if (valueAppearsIn(body, JSON.stringify(message.content)) || [...forms].some(text => valueAppearsIn(text, JSON.stringify(message.content)))) {
      const content = JSON.parse(JSON.stringify(message.content, (key, value: unknown) =>
        typeof value === "string" && !["type", "id", "name", "signature", "thinkingSignature"].includes(key) ? projectText(value) : value))
      projected = { ...message, content }
    }
    cache.set(message, projected)
    return projected
  }
}

// The SDK clamps maxTokens again inside streamSimple, using the last assistant's *total* usage.
// Run at the native request boundary, including after tool results, not just at phase entry.
function ingestContext(input: PiIngestPhaseInput, history: ModelContextMessage[], ids: WeakMap<Message, string>,
  costs: PhaseModelUsage[], usage: () => PhaseModelUsage, body: string | undefined) {
  const config = input.compaction
  const model = input.binding.model
  let windowTokens = model.contextWindow
  const rows = new Map(history.map(row => [row.messageId, row]))
  let nextSequence = (history.at(-1)?.sequence ?? -1) + 1
  const pinned = new Set<string>()
  const preferred = new Set<string>()
  const rules = new Map<string, string>()
  let bodyId: string | undefined
  let latestControl: string | undefined
  for (const row of history) {
    if (row.kind !== "phase_request" || !row.content) continue
    const delta = record(parseModelContextDelta(row.content)[0])
    const fields = record(delta.input)
    const current = row.taskId === input.request.taskId || (!row.taskId && row.turnId === input.request.turnId)
    if (current && delta.ingestPart === "body") bodyId = row.messageId
    if (current && delta.resurfaced === true && row.phase === input.request.phase) preferred.add(row.messageId)
    if (delta.ingestPart !== "control") continue
    if (Array.isArray(fields.readEvidence)) {
      for (const item of fields.readEvidence) {
        const rule = record(item)
        if (rule.ownerKind === "workspace:world_rules") rules.set(String(rule.ownerId), row.messageId)
      }
    }
    if (!current) continue
    if (delta.phase) latestControl = row.messageId
    if (fields.userRequirements !== undefined || fields.projectSettings !== undefined || fields.revision !== undefined) {
      pinned.add(row.messageId)
    }
  }
  if (bodyId) pinned.add(bodyId)
  if (latestControl) pinned.add(latestControl)
  for (const id of rules.values()) pinned.add(id)
  const withoutCopies = manuscriptProjection(body)
  const projectedMessage = (message: Message) => bodyId && ids.get(message) === bodyId ? message : withoutCopies(message)
  const archived = new Set<string>()
  const summaries: Message[] = []
  const outdated = new WeakSet<Message>()
  const active = new WeakSet<Message>()
  const lastFold = history.findLast(isFold)?.sequence ?? -1
  let prior = config?.lastRequestInputTokens
  const weight = (messages: Message[]) => messages.reduce((sum, message) => sum + requestWeight(message), 0)
  const visible = (message: Message) => !archived.has(ids.get(message) ?? "")
  function retain(messages: Message[]): Message[] {
    const kept = messages.filter(visible)
    kept.splice(kept[0]?.role === "system" ? 1 : 0, 0, ...summaries.filter(visible))
    return kept
  }
  // Only invalidate the SDK estimate for a prefix we replaced. Never edit persisted usage.
  function project(kept: Message[]): Message[] {
    return kept.map(original => {
      const message = projectedMessage(original)
      return message.role !== "assistant" || !outdated.has(original) ? message : {
        ...message, usage: { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      }
    })
  }
  function track(message: Message, row: ModelContextMessage) {
    ids.set(message, row.messageId)
    rows.set(row.messageId, row)
    nextSequence = Math.max(nextSequence, row.sequence + 1)
  }
  const prepare = async (messages: Message[], cap: number, signal: AbortSignal, checkBudget: () => void,
    overflow?: ReturnType<typeof readContextLengthError>): Promise<Message[]> => {
    checkBudget()
    if (overflow?.limitTokens && overflow.limitTokens > 0) windowTokens = Math.min(windowTokens, overflow.limitTokens)
    for (const message of messages) {
      const row = rows.get(ids.get(message) ?? "")
      if (row && row.sequence < lastFold) outdated.add(message)
      if (row?.taskId === input.request.taskId && row.phase === input.request.phase) active.add(message)
    }
    let retained = retain(messages)
    let outgoing = project(retained)
    const native = estimateContextTokens(outgoing)
    let local = weight(outgoing)
    let estimated = Math.max(local, native.tokens, native.lastUsageIndex === null ? prior ?? 0 : 0, overflow?.inputTokens ?? 0)
    prior = undefined
    const thresholdTokens = Math.floor(windowTokens * (config?.triggerRatio ?? 1))
    const fits = () => Math.max(local, estimateContextTokens(outgoing).tokens) + cap + 4096 <= windowTokens &&
      clampMaxTokensToContext(model, normalizeContext({ messages: outgoing }), cap) === cap
    if (!overflow && (windowTokens <= 0 || (estimated < thresholdTokens && fits()))) return outgoing

    // A real refusal forces a smaller request even below the local threshold. Never
    // retry an identical payload or reduce the configured completion to make it fit.
    const originalWeight = local
    const target = Math.max(1, Math.min(Math.floor(windowTokens * (config?.targetRatio ?? 0.5)),
      windowTokens - cap - 4096, overflow ? Math.floor(local / 2) : Infinity))
    const budget = input.request.remainingBudget
    const compress = config?.compressContext
    // First exhaust ordinary history. Resurfaced originals take precedence over
    // the soft target, but not over the window or an actual provider refusal.
    let foldRefresh = false
    const tryRefresh = () => {
      if (foldRefresh || !preferred.size || (fits() && (!overflow || local < originalWeight))) return false
      foldRefresh = true
      return true
    }
    while (config && compress && (estimated > target || !fits())) {
      checkBudget()
      const maxFolds = budget.remainingCalls - (usage().modelCalls ?? 0) - 1
      if (maxFolds <= 0) break
      const sources = new Map<string, string[]>()
      const projection: VisibleModelContextMessage[] = []
      // Work on original objects, not copies with invalidated usage. The current
      // skill and latest live exchange are protected by PI's batch collector.
      for (const group of collectPiFoldGroups(retained, ids, active)) {
        const first = group[0]!
        const row = rows.get(ids.get(first)!)!
        if (pinned.has(row.messageId) || (!foldRefresh && preferred.has(row.messageId))) continue
        const projectedFirst = projectedMessage(first)
        const content = projectedFirst.role === "user" && typeof projectedFirst.content === "string"
          ? projectedFirst.content : group.map(message => foldText(projectedMessage(message))).join("\n")
        if (body && valueAppearsIn(body, content)) continue
        sources.set(row.messageId, group.map(m => ids.get(m)!))
        // A completed lower layer is eligible for the next layer. Do not apply
        // the generic latest-request lock to an independently split evidence row.
        projection.push({ ...row, kind: isFold(row) || row.kind === "phase_request" ? "pi_message" : row.kind, content })
      }
      if (!projection.length) {
        if (tryRefresh()) continue
        break
      }
      const projected = projection.reduce((sum, row) => sum + estimateModelMessageTokens(row.content), 0)
      const folded = await foldContextMessages({
        model: { async compressContext(args) {
          checkBudget()
          if ((usage().modelCalls ?? 0) + 1 >= budget.remainingCalls) throw new Error("本次入库调用预算已用完，已保留原资料和检查点。")
          return compress(args)
        } },
        messages: projection, currentTurnId: input.request.turnId, windowTokens,
        targetRatio: target / windowTokens, businessStage: "ingestion", compressionOutputTokens: cap,
        fixedInputTokens: Math.max(0, local - projected), observedInputTokens: estimated,
        createMessageId: randomUUID, sourceMessageIds: row => sources.get(row.messageId)!, signal,
        requireReduction: true, maxFolds, onCompressionUsage: cost => costs.push(cost),
      })
      checkBudget()
      const hiddenMessageIds = folded.hiddenMessageIds.flatMap(id => sources.get(id)!)
      if (!hiddenMessageIds.length) {
        if (tryRefresh()) continue
        break
      }
      const foldMessages = folded.foldMessages.map(draft => {
        const data = JSON.parse(draft.content) as { foldedMessageIds: string[] }
        const keys = new Set(data.foldedMessageIds.flatMap(id => hiddenEvidenceKeys(rows.get(id)!, input.request.taskId)))
        return !keys.size ? draft : { ...draft, content: JSON.stringify({ ...data, ingestEvidenceKeys: [...keys] }) }
      })
      const created = folded.foldMessages.map((draft): Message => ({ role: "user", content: draft.content, timestamp: input.now() }))
      const hidden = new Set(hiddenMessageIds)
      const kept = retained.filter(m => !hidden.has(ids.get(m) ?? ""))
      const nextWeight = weight(project(kept)) + weight(created)
      if (nextWeight >= local) break
      const saved = await config.onCompacted({ reason: overflow ? "context_length_error" : "usage_threshold",
        thresholdTokens, observedInputTokens: estimated, estimatedInputTokens: nextWeight, hiddenMessageIds,
        foldMessages, remainingMessageCount: kept.length + created.length })
      signal.throwIfAborted()
      for (const id of hidden) archived.add(id)
      for (const m of messages) if (m.role === "assistant") outdated.add(m)
      for (const [index, message] of created.entries()) {
        const draft = foldMessages[index]!
        track(message, { ...draft, messageId: saved?.[index] ?? randomUUID(), sequence: nextSequence,
          taskId: input.request.taskId, turnId: input.request.turnId, phase: input.request.phase,
          chainId: input.request.contextId, projectId: input.request.projectId, createdAtMs: message.timestamp,
          contentDigest: digest(draft.content), tokenEstimate: estimateModelMessageTokens(draft.content) })
        summaries.push(message)
      }
      retained = retain(messages)
      outgoing = project(retained)
      local = estimated = nextWeight
    }
    if (fits() && (!overflow || local < originalWeight)) return outgoing
    throw new IngestContextPause(`入库等待继续：${overflow ? "供应商拒绝了过长的输入" : "没有可进一步缩减的资料"}。当前输入约 ${local} token，窗口 ${windowTokens}，需预留 ${cap} token 输出。已保留确认稿和检查点，请调整上下文设置后选择“继续入库”。`)
  }
  return { prepare, track, sequence: () => nextSequence }
}

function parseIngestSubmission(value: unknown, phase: AIPhase): ReturnType<typeof modelPhaseResultSchema.parse> {
  const result = record(value)
  // Some providers nest their search text in the descriptor. Normalize before
  // the descriptor schema strips extra fields; explicit sibling queries win.
  if (result.outcome === "request_read" && Array.isArray(result.requestedReads)) {
    value = { ...result, requestedReads: result.requestedReads.map((entry: unknown) => {
      const read = record(entry)
      const query = record(read.verificationProbe).query
      if (read.query !== undefined || query === undefined) return entry
      return { ...read, query: typeof query === "string" ? { semanticTexts: [query.trim()] } : query }
    }) }
  }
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
  // A provisional object attached to a read is not a final submission, even
  // when the query has no matches. Only a subsequent final call can advance.
  const artifact = semantic.outcome === "request_read" || semantic.artifact === undefined
    ? undefined : parsePhaseArtifact(request.phase, semantic.artifact)
  // authorReadRequests() rebuilds each ReadRequest from the model-facing subset.
  // A verification probe descriptor is part of that subset, so carry it back by
  // index; otherwise the host never executes a probe and the review gate fails.
  const requestedReads = semantic.outcome === "request_read"
    ? authorReadRequests({ reads: semantic.requestedReads }, randomUUID, 24)
      .map((read, index) => {
        const probe = semantic.requestedReads[index]?.verificationProbe
        return probe === undefined ? read : { ...read, verificationProbe: probe }
      })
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
    unresolvedDependencies: semantic.unresolvedDependencies.map(dependency => ({ ...dependency, dependencyId: randomUUID() })),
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
  const { history: priorHistory, rows: appended, body } = await prepareIngestRows(input)
  const scope = { taskId: input.request.taskId, turnId: input.request.turnId, phase: input.request.phase }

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
          input.validateSubmission?.(result)
          if (result.requestedReads.length > 0) {
            const receipt = input.readReceipt?.(result.requestedReads)
            if (receipt) return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: {} }
          }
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
  // Restore into PI's stable history, not an untracked prompt array. The last
  // instruction is the only live user prompt; every material already has an id.
  const tracked = [...priorHistory, ...appended.slice(0, -1)]
  const history = restorePiIngestHistory(tracked, ids)
  // Resume only a paired, successful receipt from this exact task and phase.
  // A repeated load request should acknowledge it, not execute the tool again.
  if (input.skill && !input.skill.receipt) {
    const eligible = new Set(tracked.filter(row => row.taskId === scope.taskId && row.phase === scope.phase).map(row => row.messageId))
    for (const message of history) {
      if (message.role !== "toolResult" || message.toolName !== "load_skill" || message.isError || !eligible.has(ids.get(message)!)) continue
      const block = message.content[0]
      if (block?.type !== "text") continue
      let receipt: Record<string, unknown>
      try { receipt = record(JSON.parse(block.text)) } catch { continue }
      if (receipt.status === "skill_loaded" && receipt.skillId === input.skill.id && typeof receipt.text === "string" && typeof receipt.digest === "string") {
        input.skill.receipt = { status: "skill_loaded", skillId: input.skill.id, text: receipt.text, digest: receipt.digest }
      }
    }
  }
  let contextPause: IngestContextPause | undefined
  const costs: PhaseModelUsage[] = []
  const usage = () => usageFrom(assistants, startedAt, costs)
  const ingest = ingestContext(input, tracked, ids, costs, usage, body)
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
      const stream = input.binding.streamWithRequiredTool ?? input.binding.streamFn
      reminder = undefined
      // A context refusal is not an agent turn. Only the final response reaches
      // PI's tool executor. The binding owns retries of transient network errors.
      async function* attempts(): AsyncGenerator<AssistantMessageEvent> {
        let overflow: ReturnType<typeof readContextLengthError>
        let started = false
        retry: for (;;) {
          const prepared = await ingest.prepare(messages, model.maxTokens, signal, checkBudget, overflow).catch((cause: unknown) => {
            // PI maps stream setup errors to assistant text. Keep the typed pause
            // out of the transcript and pass it back to the checkpoint owner.
            if (cause instanceof IngestContextPause) contextPause = cause
            throw cause
          })
          checkBudget()
          inFlight = true
          try {
            const response = await stream(model, normalizeContext({ messages: prepared }), { ...options, signal, maxTokens: model.maxTokens })
            for await (const event of response) {
              if (event.type === "start") {
                if (started) continue
                started = true
              }
              if (event.type === "error" && event.error.stopReason !== "aborted" && !signal.aborted) {
                overflow = readContextLengthError(event.error.errorMessage)
                if (overflow) {
                  inFlight = false
                  costs.push(usageFrom([event.error], startedAt, []))
                  continue retry
                }
              }
              yield event
              if (event.type === "done" || event.type === "error") return
            }
            throw new Error("入库响应结束时缺少完成事件。")
          } catch (error) {
            overflow = readContextLengthError(error)
            if (!overflow || signal.aborted) throw error
            inFlight = false
            costs.push({ modelCalls: 1, inputTokens: 0, outputTokens: 0, latencyMs: 0 })
          }
        }
      }
      return lazyStream(model, async () => attempts(), undefined, signal)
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
    if (event.type !== "message_end" || contextPause) return
    const message = event.message
    if (message.role !== "assistant" && message.role !== "toolResult") return
    if (message.role === "assistant") {
      if (inFlight) assistants.push(message)
      inFlight = false
      rejectingTools = incomplete(message)
    } else if (rejectingTools) return
    const [row] = await persistRows(input, [{
      role: message.role === "assistant" ? "assistant" : "system",
      kind: "pi_message",
      content: JSON.stringify(message.role === "assistant" && incomplete(message) ? { ...message, content: [] } : message),
      ...scope,
    }], ingest.sequence())
    ingest.track(message, row!)
  })
  const abort = () => agent.abort()
  input.signal?.addEventListener("abort", abort, { once: true })
  try {
    input.signal?.throwIfAborted()
    await agent.prompt({ role: "user", content: input.phasePrompt, timestamp: appended.at(-1)!.createdAtMs })
    input.signal?.throwIfAborted()
    if (contextPause) throw contextPause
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
    if (cause instanceof IngestContextPause) throw Object.assign(cause, { usage: usage() })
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
