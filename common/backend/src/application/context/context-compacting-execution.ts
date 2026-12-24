import type { PhaseRequestEnvelope, VisibleModelContextMessage } from "@starseafolio/contracts"
import type {
  AIModelPort,
  ModelExecutionOptions,
  PhaseModelExecution,
} from "../turns/ports/ai-model-port.js"
import type { AuthorMemoryEntry, AuthorMemorySource } from "../chapters/agent-memory.js"
import { renderRuntimePrompt } from "../../core/runtime-prompt.js"
import { estimateModelMessageTokens } from "./context-window-manager.js"
import { protectedRevisionBody } from "./model-context-appender.js"

export type FoldAuthorMemory = Readonly<{
  sources: ReadonlyMap<string, string>
  existing: readonly AuthorMemoryEntry[]
  accepted: (entries: readonly AuthorMemoryEntry[], sources: readonly AuthorMemorySource[]) => void
}>

export const CONTEXT_FOLD_SUMMARY_PROTOCOL = "context-fold-summary-v1"
export const CONTEXT_BUDGET_PROTOCOL = "context-budget-v1"

const COMPRESS_PROMPT_RESERVE_TOKENS = 2_500
const COMPRESS_OUTPUT_RESERVE_TOKENS = 4_500

export type ContextFoldMessageDraft = Readonly<{
  role: "user"
  kind: "phase_instruction"
  content: string
}>

export type ContextCompactionEvent = Readonly<{
  reason: "usage_threshold" | "context_length_error"
  observedInputTokens?: number
  estimatedInputTokens?: number
  thresholdTokens: number
  hiddenMessageIds: readonly string[]
  foldMessages: readonly ContextFoldMessageDraft[]
  remainingMessageCount: number
}>

// The rendered prompt needs another split before dispatch. No call occurred.
export class SummaryInputTooLarge extends Error {}

export function readContextLengthError(error: unknown): { inputTokens?: number; limitTokens?: number } | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (/rate_limit|rate limit|tokens per (minute|second)|\bTPM\b/iu.test(message)) return undefined
  if (!/context_length_exceeded|maximum context length|context (?:window|length).{0,60}(?:exceed|limit|too (?:large|long))|exceed.{0,60}context|too many tokens|prompt (?:is )?too long|input (?:is too long|(?:length|token count).{0,50}exceed)|上下文(?:长度|窗口)?(?:超限|过长|超出|超过)/i.test(message)) return undefined
  const inputMatch = message.match(/([\d,]+)\s+in the messages/i)
    ?? message.match(/requested\s+([\d,]+)\s+tokens/i)
  const limitMatch = message.match(/maximum context length(?:\s+is|\s+of)?\s+([\d,]+)\s+tokens/i)
  const inputTokens = inputMatch === null ? undefined : Number(inputMatch[1]?.replaceAll(",", ""))
  const limitTokens = limitMatch === null ? undefined : Number(limitMatch[1]?.replaceAll(",", ""))
  return {
    ...(inputTokens === undefined || !Number.isFinite(inputTokens) ? {} : { inputTokens }),
    ...(limitTokens === undefined || !Number.isFinite(limitTokens) ? {} : { limitTokens }),
  }
}

function textWeight(value: unknown): number {
  if (typeof value === "string") return value.length === 0 ? 0 : estimateModelMessageTokens(value)
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined || serialized.length === 0 || serialized === "{}" ? 0 : estimateModelMessageTokens(serialized)
  } catch {
    return 0
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

const REPLAYED_DISCUSS_KEYS = ["synopsisMarkdown", "outlineMarkdown", "latestDraftMarkdown"] as const

/** Match plain text or the JSON-escaped form stored inside phase_request deltas. */
export function valueAppearsIn(value: unknown, haystack: string): boolean {
  if (typeof value === "string") {
    if (value.length === 0) return false
    if (haystack.includes(value)) return true
    try {
      const escaped = JSON.stringify(value)
      if (haystack.includes(escaped)) return true
      const unquoted = escaped.slice(1, -1)
      return unquoted.length > 0 && haystack.includes(unquoted)
    } catch {
      return false
    }
  }
  try {
    const serialized = JSON.stringify(value)
    return serialized !== undefined && serialized.length > 2 && serialized !== "{}" && haystack.includes(serialized)
  } catch {
    return false
  }
}

/** Catalog, evidence, and old planning text already stored in removed history must not be weighed or sent again. */
export function stripReplayedPayload(requestInput: unknown, hiddenContents: readonly string[]): unknown {
  if (requestInput === undefined || hiddenContents.length === 0) return requestInput
  const input = asRecord(requestInput)
  if (Object.keys(input).length === 0) return requestInput
  const hiddenText = hiddenContents.join("\n")
  let changed = false
  const next: Record<string, unknown> = { ...input }
  if (next.workspaceCatalog !== undefined && hiddenText.includes('"workspaceCatalog"')) {
    delete next.workspaceCatalog
    changed = true
  }
  if (Array.isArray(next.readEvidence)) {
    const kept = next.readEvidence.filter((item) => {
      const ownerId = asRecord(item).ownerId
      return typeof ownerId !== "string" || ownerId.length === 0 || !hiddenText.includes(ownerId)
    })
    if (kept.length !== next.readEvidence.length) {
      changed = true
      next.readEvidence = kept
    }
  }
  const discuss = asRecord(next.synopsisDiscuss)
  if (Object.keys(discuss).length > 0) {
    const nextDiscuss: Record<string, unknown> = { ...discuss }
    let discussChanged = false
    for (const key of REPLAYED_DISCUSS_KEYS) {
      if (valueAppearsIn(nextDiscuss[key], hiddenText)) {
        delete nextDiscuss[key]
        discussChanged = true
      }
    }
    if (discussChanged) {
      changed = true
      if (Object.keys(nextDiscuss).length === 0) delete next.synopsisDiscuss
      else next.synopsisDiscuss = nextDiscuss
    }
  }
  return changed ? next : requestInput
}

/** Keep the footer on the compacted estimate when the provider still reports the pre-compaction prompt. */
export function contextTokensAfterProviderUsage(
  estimate: number | undefined,
  measured: number | undefined,
): number | undefined {
  if (measured === undefined) return estimate
  if (estimate !== undefined && measured > estimate) return estimate
  return measured
}

function payloadWeight(
  requestInput: unknown,
  hiddenContents: readonly string[],
): number {
  const stripped = stripReplayedPayload(requestInput, hiddenContents)
  return textWeight(stripped)
}

function latestToolDescriptionIds(messages: readonly VisibleModelContextMessage[]): Set<string> {
  const latest = new Map<string, VisibleModelContextMessage>()
  for (const message of [...messages].sort((left, right) => left.sequence - right.sequence)) {
    if (message.role !== "system" || message.kind !== "phase_instruction") continue
    try {
      const value = JSON.parse(message.content) as Record<string, unknown>
      if (value.protocol !== "synopsis-tools-v1" || value.action !== "describe" || value.status !== "described") continue
      if (typeof value.name !== "string" || value.name.length === 0) continue
      latest.set(value.name, message)
    } catch {
      // Non-JSON instructions are ordinary history.
    }
  }
  return new Set([...latest.values()].map((message) => message.messageId))
}

function readPhaseInstructionProtocol(message: VisibleModelContextMessage): string | undefined {
  if (message.kind !== "phase_instruction") return undefined
  try {
    const value: unknown = JSON.parse(message.content)
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
    const protocol = (value as Record<string, unknown>).protocol
    return typeof protocol === "string" ? protocol : undefined
  } catch {
    return undefined
  }
}

/** Small always-on protocols that must never be folded. History summaries and fold digests are not included. */
function isAlwaysProtectedProtocol(protocol: string): boolean {
  return protocol === "discuss-step-failures-v1"
    || protocol === "discuss-progress-v1"
    || protocol === "discuss-gate-v1"
    || protocol === "discuss-archive-notice-v1"
    || protocol === CONTEXT_BUDGET_PROTOCOL
}

/**
 * True for messages that are protocol-locked regardless of turn.
 * Prefer {@link collectProtectedFoldMessageIds} for fold decisions — that also keeps only the
 * fixed system prefix, latest system_rules / fold-summary, and latest current-turn request/response.
 */
export function isProtectedFoldMessage(message: VisibleModelContextMessage): boolean {
  if (message.kind === "system_rules") return true
  const protocol = readPhaseInstructionProtocol(message)
  return protocol !== undefined && (
    isAlwaysProtectedProtocol(protocol)
    || protocol === CONTEXT_FOLD_SUMMARY_PROTOCOL
  )
}

/** Message ids that must stay visible for this fold pass. */
export function collectProtectedFoldMessageIds(
  messages: readonly VisibleModelContextMessage[],
  currentTurnId: string,
): Set<string> {
  const ordered = [...messages].sort((left, right) => left.sequence - right.sequence)
  const protectedIds = new Set<string>()

  for (const message of ordered) {
    const protocol = readPhaseInstructionProtocol(message)
    if (protectedRevisionBody(message, currentTurnId) !== undefined || (protocol !== undefined && isAlwaysProtectedProtocol(protocol))) {
      protectedIds.add(message.messageId)
    }
  }

  // The canonical system prefix is persisted at sequence 0 and must survive every fold.
  // Keep the latest system_rules as well for legacy chains that appended refreshed rules.
  const fixedSystemPrefix = ordered.find((message) => message.kind === "system_rules" && message.sequence === 0)
    ?? ordered.find((message) => message.kind === "system_rules")
  if (fixedSystemPrefix !== undefined) protectedIds.add(fixedSystemPrefix.messageId)
  const latestSystemRules = [...ordered].reverse().find((message) => message.kind === "system_rules")
  if (latestSystemRules !== undefined) protectedIds.add(latestSystemRules.messageId)

  const latestFoldSummary = [...ordered].reverse().find((message) => (
    readPhaseInstructionProtocol(message) === CONTEXT_FOLD_SUMMARY_PROTOCOL
  ))
  if (latestFoldSummary !== undefined) protectedIds.add(latestFoldSummary.messageId)

  const currentTurn = ordered.filter((message) => message.turnId === currentTurnId)
  const latestRequest = [...currentTurn].reverse().find((message) => message.kind === "phase_request")
  const latestResponse = [...currentTurn].reverse().find((message) => message.kind === "phase_response")
  if (latestRequest !== undefined) protectedIds.add(latestRequest.messageId)
  if (latestResponse !== undefined) protectedIds.add(latestResponse.messageId)

  return protectedIds
}

function listFoldableMessages(
  messages: readonly VisibleModelContextMessage[],
  currentTurnId: string,
): VisibleModelContextMessage[] {
  const protectedIds = collectProtectedFoldMessageIds(messages, currentTurnId)
  const keptDescriptions = latestToolDescriptionIds(messages)
  return messages.filter((message) => (
    !protectedIds.has(message.messageId)
    && !keptDescriptions.has(message.messageId)
  ))
}

function messageTokens(message: VisibleModelContextMessage): number {
  return estimateModelMessageTokens(message.content)
}

function totalMessageTokens(messages: readonly VisibleModelContextMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0)
}

function compressLimitTokens(windowTokens: number, outputTokens?: number): number {
  if (outputTokens !== undefined) {
    return Math.max(0, windowTokens - COMPRESS_PROMPT_RESERVE_TOKENS - Math.max(COMPRESS_OUTPUT_RESERVE_TOKENS, outputTokens) - 4096)
  }
  return Math.max(1_000, windowTokens - COMPRESS_PROMPT_RESERVE_TOKENS - COMPRESS_OUTPUT_RESERVE_TOKENS)
}

/** Oldest-first slice covering at least half the foldable pool (by tokens), capped at half the count. */
export function selectOldestHalfByTokens(
  foldable: readonly VisibleModelContextMessage[],
): VisibleModelContextMessage[] {
  if (foldable.length === 0) return []
  if (foldable.length === 1) return [...foldable]
  const ordered = [...foldable].sort((left, right) => left.sequence - right.sequence)
  const target = Math.max(1, Math.ceil(totalMessageTokens(ordered) * 0.5))
  const countCap = Math.max(1, Math.ceil(ordered.length / 2))
  const selected: VisibleModelContextMessage[] = []
  let weight = 0
  for (const message of ordered) {
    selected.push(message)
    weight += messageTokens(message)
    if (selected.length >= countCap || weight >= target) break
  }
  // Guarantees progress for shrink loops when early messages are tiny.
  return selected.length < ordered.length ? selected : ordered.slice(0, countCap)
}

/** Pack complete groups in sequence order. Halving by count can spend all the
 * bounded ingestion rounds on tiny instructions before reaching a large delta. */
function wholeIngestionChunk(ordered: readonly VisibleModelContextMessage[], limit: number, wanted: number): VisibleModelContextMessage[] {
  if (limit <= 0) return []
  const chunk: VisibleModelContextMessage[] = []
  let weight = 0
  for (const message of ordered) {
    const tokens = messageTokens(message)
    if (chunk.length && weight + tokens > limit) break
    chunk.push(message)
    weight += tokens
    // A single oversized group is split losslessly by compressIngestionChunk.
    if (weight >= limit || weight >= wanted) break
  }
  return chunk
}

/** A group is the unit of replacement, not necessarily of a summary request.
 * Never hide a row until every piece (including a final short suffix) succeeded. */
async function compressIngestionChunk(
  texts: readonly string[], limit: number, compress: (texts: readonly string[]) => Promise<string>,
): Promise<string> {
  const weight = texts.reduce((sum, text) => sum + estimateModelMessageTokens(text), 0)
  let rejection: unknown
  if (weight <= limit) {
    try {
      return await compress(texts)
    } catch (error) {
      if (!(error instanceof SummaryInputTooLarge) && !readContextLengthError(error)
        && !(error instanceof Error && /入库上下文摘要未完成|Context compression returned empty content/u.test(error.message))) throw error
      rejection = error
    }
  }
  let left: readonly string[], right: readonly string[]
  if (texts.length > 1) {
    const mid = Math.ceil(texts.length / 2)
    left = texts.slice(0, mid)
    right = texts.slice(mid)
  } else {
    const text = texts[0]!
    let mid = Math.floor(text.length / 2)
    if (mid && /[\uDC00-\uDFFF]/u.test(text[mid]!)) mid--
    if (!mid) throw rejection ?? new Error("摘要请求已无可用输入空间，请调整窗口后继续入库。")
    left = [text.slice(0, mid)]
    right = [text.slice(mid)]
  }
  const first = await compressIngestionChunk(left, limit, compress)
  const second = await compressIngestionChunk(right, limit, compress)
  return `${first}\n${second}`
}

/** Shrink a chunk until its estimated tokens fit the compress call limit. */
export function shrinkChunkToCompressLimit(
  chunk: readonly VisibleModelContextMessage[],
  limitTokens: number,
): Readonly<{ messages: VisibleModelContextMessage[]; truncatedContent?: string }> {
  let current = [...chunk].sort((left, right) => left.sequence - right.sequence)
  while (current.length > 1 && totalMessageTokens(current) > limitTokens) {
    const next = selectOldestHalfByTokens(current)
    if (next.length >= current.length) {
      current = current.slice(0, Math.max(1, Math.floor(current.length / 2)))
      continue
    }
    current = next
  }
  if (current.length === 0) return { messages: [] }
  if (totalMessageTokens(current) <= limitTokens) return { messages: current }
  const only = current[0]!
  const ratio = limitTokens / Math.max(1, messageTokens(only))
  const maxChars = Math.max(200, Math.floor(only.content.length * Math.min(1, ratio * 0.9)))
  return {
    messages: [only],
    truncatedContent: only.content.slice(0, maxChars),
  }
}

export function buildFoldSummaryContent(input: {
  summary: string
  foldedMessageCount: number
  foldedMessageIds: readonly string[]
  notice?: string
}): string {
  return JSON.stringify({
    protocol: CONTEXT_FOLD_SUMMARY_PROTOCOL,
    notice: input.notice ?? renderRuntimePrompt("turn-context", "fold-notice"),
    foldedMessageCount: input.foldedMessageCount,
    foldedMessageIds: input.foldedMessageIds,
    summary: input.summary,
  })
}

export function buildContextBudgetContent(input: {
  contextTokens: number
  contextWindowTokens: number
  triggerRatio: number
  targetRatio: number
  foldsApplied: number
}): string {
  return JSON.stringify({
    protocol: CONTEXT_BUDGET_PROTOCOL,
    contextTokens: input.contextTokens,
    contextWindowTokens: input.contextWindowTokens,
    triggerRatio: input.triggerRatio,
    targetRatio: input.targetRatio,
    foldsApplied: input.foldsApplied,
    guidance: renderRuntimePrompt("turn-context", "budget", {
      tokens: input.contextTokens,
      window: input.contextWindowTokens,
      trigger: Math.round(input.triggerRatio * 100),
      target: Math.round(input.targetRatio * 100),
      reading: input.foldsApplied > 0
        ? renderRuntimePrompt("turn-context", "budget-folded", { count: input.foldsApplied })
        : renderRuntimePrompt("turn-context", "budget-unfolded"),
    }),
  })
}

export async function foldContextMessages(input: {
  model: Pick<AIModelPort, "compressContext">
  onCompressionUsage?(usage: PhaseModelExecution["usage"]): void
  authorMemory?: FoldAuthorMemory
  messages: readonly VisibleModelContextMessage[]
  currentTurnId: string
  windowTokens: number
  targetRatio: number
  /** Request content outside the foldable projection, such as Pi's live tool batch. */
  fixedInputTokens?: number
  /** The ingestion adapter requests the profile's full output ceiling even for a short summary. */
  compressionOutputTokens?: number
  /** Bound the auxiliary work at a single Pi request boundary. */
  maxFolds?: number
  /** Keep groups intact and keep only summaries that actually reduce the request. */
  requireReduction?: boolean
  sourceMessageIds?: (message: VisibleModelContextMessage) => readonly string[]
  businessStage?: "ingestion"
  observedInputTokens?: number
  foldNotice?: string
  signal?: AbortSignal
  createMessageId: () => string
}): Promise<{
  messages: VisibleModelContextMessage[]
  hiddenMessageIds: string[]
  foldMessages: ContextFoldMessageDraft[]
  estimatedInputTokens?: number
  foldsApplied: number
  blocked?: string
}> {
  let messages = [...input.messages].sort((left, right) => left.sequence - right.sequence)
  const hiddenMessageIds: string[] = []
  const foldMessages: ContextFoldMessageDraft[] = []
  let foldsApplied = 0
  const newSummaryIds = new Set<string>()
  const unreduced = new Set<string>()
  const targetTokens = Math.max(1, Math.floor(input.windowTokens * input.targetRatio))
  const limit = compressLimitTokens(input.windowTokens, input.compressionOutputTokens)
  const fixedInputTokens = input.fixedInputTokens ?? 0
  const baselineLocal = totalMessageTokens(messages) + fixedInputTokens
  const outgoingEstimate = (): number => {
    const local = totalMessageTokens(messages) + fixedInputTokens
    if (input.observedInputTokens === undefined || baselineLocal <= 0) return local
    return Math.max(0, Math.ceil(input.observedInputTokens * (local / baselineLocal)))
  }

  for (let round = 0; round < (input.maxFolds ?? 32); round += 1) {
    input.signal?.throwIfAborted()
    if (outgoingEstimate() <= targetTokens) break
    const foldable = listFoldableMessages(messages, input.currentTurnId)
      .filter(message => !unreduced.has(message.messageId) && (!input.sourceMessageIds || !newSummaryIds.has(message.messageId)))
    if (foldable.length === 0) break

    const layered = input.compressionOutputTokens !== undefined
    const candidates = input.requireReduction ? foldable.filter(message => messageTokens(message) <= limit) : selectOldestHalfByTokens(foldable)
    const { messages: chunk, truncatedContent } = layered
      ? { messages: wholeIngestionChunk(foldable, limit, Math.max(1024, Math.ceil(totalMessageTokens(foldable) / 2))), truncatedContent: undefined }
      : shrinkChunkToCompressLimit(candidates, limit)
    if (chunk.length === 0) break

    const texts = truncatedContent === undefined ? chunk.map(message => message.content) : [truncatedContent]
    if (input.model.compressContext === undefined) {
      throw new Error("当前模型未实现上下文分段折叠（compressContext）")
    }
    const memory = input.businessStage === undefined ? input.authorMemory : undefined
    const sources = memory ? chunk.flatMap(({ messageId }, index) => {
      const text = memory.sources.get(messageId)
      return text ? [{ id: messageId, text, fragment: index + 1 }] : []
    }) : []
    const compress = async (parts: readonly string[]) => {
      input.signal?.throwIfAborted()
      const result = await input.model.compressContext!({
        texts: parts,
        ...(memory && sources.length ? { authorMemory: { sources, existing: memory.existing } } : {}),
        ...(input.businessStage === undefined ? {} : { businessStage: input.businessStage }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }).catch((error: unknown) => {
        if (input.onCompressionUsage && error && typeof error === "object" && "usage" in error) {
          const usage = error.usage as Partial<PhaseModelExecution["usage"]> | undefined
          if (typeof usage?.inputTokens === "number" && typeof usage.outputTokens === "number") {
            input.onCompressionUsage(usage as PhaseModelExecution["usage"])
            // Do not count the same failure as another business request in the outer catch.
            throw new Error(error instanceof Error ? error.message : String(error), { cause: error })
          }
        }
        if (layered && readContextLengthError(error) && !(error instanceof SummaryInputTooLarge)) {
          input.onCompressionUsage?.({ modelCalls: 1, inputTokens: 0, outputTokens: 0, latencyMs: 0 })
        }
        throw error
      })
      input.onCompressionUsage?.(result.usage)
      input.signal?.throwIfAborted()
      if (!result.summary.trim()) throw new Error("Context compression returned empty content")
      return result
    }
    const compressed = layered
      ? { summary: await compressIngestionChunk(texts, limit, async parts => (await compress(parts)).summary), memories: undefined }
      : await compress(texts)
    const foldedIds = chunk.map((message) => message.messageId)
    const sourceIds = input.sourceMessageIds === undefined ? foldedIds : chunk.flatMap(input.sourceMessageIds)
    const foldContent = buildFoldSummaryContent({
      summary: compressed.summary,
      foldedMessageCount: sourceIds.length,
      foldedMessageIds: sourceIds,
      ...(input.foldNotice === undefined ? {} : { notice: input.foldNotice }),
    })
    const foldDraft: ContextFoldMessageDraft = {
      role: "user",
      kind: "phase_instruction",
      content: foldContent,
    }
    if (input.requireReduction && estimateModelMessageTokens(foldContent) >= totalMessageTokens(chunk)) {
      if (!layered) break
      // A short instruction that cannot shrink must not block a later, large row.
      for (const id of foldedIds) unreduced.add(id)
      continue
    }
    if (sources.length && compressed.memories?.length) memory?.accepted(compressed.memories, sources)
    foldMessages.push(foldDraft)
    const hideSet = new Set(foldedIds)
    const maxSequence = messages.reduce((max, message) => Math.max(max, message.sequence), 0)
    const foldVisible: VisibleModelContextMessage = {
      messageId: input.createMessageId(),
      sequence: maxSequence + 1,
      role: "user",
      kind: "phase_instruction",
      turnId: input.currentTurnId,
      content: foldContent,
    }
    newSummaryIds.add(foldVisible.messageId)
    messages = [
      ...messages.filter((message) => !hideSet.has(message.messageId)),
      foldVisible,
    ].sort((left, right) => left.sequence - right.sequence)
    hiddenMessageIds.push(...foldedIds)
    foldsApplied += 1
  }

  const estimatedInputTokens = input.observedInputTokens === undefined || baselineLocal <= 0
    ? undefined
    : outgoingEstimate()

  if (
    outgoingEstimate() > input.windowTokens
    && listFoldableMessages(messages, input.currentTurnId).length === 0
  ) {
    return {
      messages,
      hiddenMessageIds,
      foldMessages,
      foldsApplied,
      blocked: "Protected system rules, current turn, and fold state exceed the model context window",
      ...(estimatedInputTokens === undefined ? {} : { estimatedInputTokens }),
    }
  }

  return {
    messages,
    hiddenMessageIds,
    foldMessages,
    foldsApplied,
    ...(estimatedInputTokens === undefined ? {} : { estimatedInputTokens }),
  }
}

export async function executeWithContextCompaction(input: {
  model: AIModelPort
  request: PhaseRequestEnvelope
  options: ModelExecutionOptions
  lastRequestInputTokens?: number
  triggerRatio: number
  targetRatio: number
  foldNotice?: string
  authorMemory?: FoldAuthorMemory
  onCompressionUsage?(usage: PhaseModelExecution["usage"]): void
  onOverflow?(error: unknown): void
  onReadyToCall?(): void
  /** Fired around each compaction attempt so the UI can show a `compression` badge. */
  onCompacting?(active: boolean): void
  onCompacted(event: ContextCompactionEvent): Promise<void>
  createMessageId?: () => string
}): Promise<PhaseModelExecution> {
  let messages = [...(input.options.contextMessages ?? [])]
  let windowTokens = input.model.info?.contextWindowTokens ?? 64_000
  const createMessageId = input.createMessageId ?? (() => `fold-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`)

  const compact = async (reason: ContextCompactionEvent["reason"], observedInputTokens?: number): Promise<boolean> => {
    input.onCompacting?.(true)
    try {
      const folded = await foldContextMessages({
        model: input.model,
        ...(input.onCompressionUsage ? { onCompressionUsage: input.onCompressionUsage } : {}),
        ...(input.authorMemory ? { authorMemory: input.authorMemory } : {}),
        messages,
        currentTurnId: input.request.turnId,
        ...(asRecord(input.request.input).workflow === "revision" ? { businessStage: "ingestion" as const } : {}),
        windowTokens,
        targetRatio: input.targetRatio,
        ...(input.foldNotice === undefined ? {} : { foldNotice: input.foldNotice }),
        // A provider rejection is authoritative even if it omitted counts or
        // only reported message tokens excluding the requested completion.
        ...(reason === "context_length_error"
          ? { observedInputTokens: Math.max(windowTokens, observedInputTokens ?? 0) }
          : observedInputTokens === undefined ? {} : { observedInputTokens }),
        ...(input.options.signal === undefined ? {} : { signal: input.options.signal }),
        createMessageId,
      })
      // Previous usage is not proof that the current request cannot fit.
      if (reason === "context_length_error" && folded.blocked !== undefined && folded.foldsApplied === 0) {
        throw new Error("上下文超限：没有可压缩的历史，当前正文、系统规则和必要资料无法放入模型窗口。请更换更大上下文的模型后继续。")
      }
      if (folded.hiddenMessageIds.length === 0) return false
      const hiddenContents = messages
        .filter((message) => folded.hiddenMessageIds.includes(message.messageId))
        .map((message) => message.content)
      const stripped = stripReplayedPayload(input.request.input, hiddenContents)
      if (stripped !== input.request.input) {
        (input.request as { input?: unknown }).input = stripped
      }
      messages = folded.messages
      await input.onCompacted({
        reason,
        ...(observedInputTokens === undefined ? {} : { observedInputTokens }),
        ...(folded.estimatedInputTokens === undefined ? {} : { estimatedInputTokens: folded.estimatedInputTokens }),
        thresholdTokens: Math.floor(windowTokens * input.triggerRatio),
        hiddenMessageIds: folded.hiddenMessageIds,
        foldMessages: folded.foldMessages,
        remainingMessageCount: messages.length,
      })
      return true
    } finally {
      input.onCompacting?.(false)
    }
  }

  if (input.lastRequestInputTokens !== undefined && input.lastRequestInputTokens >= windowTokens * input.triggerRatio) {
    await compact("usage_threshold", input.lastRequestInputTokens)
  }
  for (let retry = 0; ; retry += 1) {
    input.options.signal?.throwIfAborted()
    input.onReadyToCall?.()
    try {
      return await input.model.execute(input.request, { ...input.options, contextMessages: messages })
    } catch (error) {
      input.options.signal?.throwIfAborted()
      const overflow = readContextLengthError(error)
      if (overflow === undefined) throw error
      input.onOverflow?.(error)
      if (overflow.limitTokens !== undefined && overflow.limitTokens > 0) windowTokens = Math.min(windowTokens, overflow.limitTokens)
      if (retry >= 2 || !await compact("context_length_error", overflow.inputTokens)) {
        throw new Error("上下文超限：分段折叠后仍过大，系统规则、当前轮次或本次资料超过模型窗口。请缩小本次输入或更换更大上下文模型后重试。", { cause: error })
      }
      input.options.onSchemaRepair?.()
    }
  }
}

/** @deprecated Prefer foldContextMessages; kept for callers that only need a token estimate. */
export function estimateOutgoingContextWeight(
  messages: readonly VisibleModelContextMessage[],
  requestInput: unknown,
  phasePromptText: string | undefined,
): number {
  return totalMessageTokens(messages) + textWeight(phasePromptText) + payloadWeight(requestInput, [])
}
