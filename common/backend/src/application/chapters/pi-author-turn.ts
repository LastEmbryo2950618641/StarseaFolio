import { randomUUID } from "node:crypto"
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai"
import { readRequestSchema, synopsisAuthorQuestionSchema, type ModelContextMessage, type ModelContextMessageDraft, type ReadRequest, type SynopsisAuthorAnswer, type VisibleModelContextMessage } from "@starseafolio/contracts"
import { errorDetails, runtimeLog } from "../../infrastructure/diagnostics/index.js"
import { isOutputCeilingRejection, nextOutputCap } from "../../infrastructure/models/output-cap-policy.js"
import { CONTEXT_FOLD_SUMMARY_PROTOCOL, foldContextMessages, type FoldAuthorMemory } from "../context/context-compacting-execution.js"
import { estimateModelMessageTokens } from "../context/context-window-manager.js"
import type { AIModelPort, AuthorModelBinding, PhaseModelUsage, UserMessageBrackets } from "../turns/ports/ai-model-port.js"
import { omitHistoricalToolRequests } from "./compose-tool-request.js"
import { DISCUSS_PROVIDER_TOOLS, type DiscussProviderToolName } from "./discuss-provider-tools.js"
import { synopsisConversationStreamHub as hub } from "./synopsis-conversation-stream-hub.js"
import { synopsisSendSignal, SynopsisSendCancelledError } from "./synopsis-send-cancellation.js"

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Pi has already validated the provider schema; add host-owned ids and query defaults, then validate the host contract. */
export function authorReadRequests(args: unknown, createId: () => string, maxCandidates: number): ReadRequest[] {
  const { reads } = record(args)
  if (!Array.isArray(reads) || !reads.length) throw new Error("request_read 须提供非空 reads 数组。")
  return reads.map((raw: unknown) => {
    const read = record(raw), query = record(read.query)
    return readRequestSchema.parse({ reason: read.reason, expectedEvidence: read.expectedEvidence, requestId: createId(), query: {
      exactKeys: [], semanticTexts: Array.isArray(query.exactKeys) && query.exactKeys.length ? [] : [read.expectedEvidence],
      anchorIds: [], directions: ["both"], maxCandidates, maxDepth: 2, sourceKinds: ["rule", "reference", "graph", "revision", "source"], ...query,
    } })
  })
}

export function failedAssistant(message: AssistantMessage): boolean {
  return message.stopReason === "error" || message.stopReason === "aborted"
}

function nativeMessage(row: ModelContextMessage): AssistantMessage | ToolResultMessage | undefined {
  if (row.kind !== "pi_message" || !row.content) return undefined
  const message = JSON.parse(row.content) as AssistantMessage | ToolResultMessage
  if (!Array.isArray(message?.content) || !Number.isFinite(message.timestamp)) throw new Error("创作会话的原生消息损坏，未重放。")
  if (row.role === "assistant" && message.role === "assistant") return failedAssistant(message) ? undefined : message
  if (row.role === "system" && message.role === "toolResult" && typeof message.toolCallId === "string") return message
  throw new Error("创作会话原生消息的来源不一致，未重放。")
}

/** Project *only* real, currently visible tool results into the host's describe/skill gates. */
export function authorToolReceipts(rows: readonly ModelContextMessage[], turnId: string): VisibleModelContextMessage[] {
  return rows.flatMap(row => {
    if (row.turnId !== turnId || row.kind !== "pi_message" || row.role !== "system") return []
    const m = nativeMessage(row)
    if (m?.role !== "toolResult" || m.isError || m.content[0]?.type !== "text") return []
    const content = m.content[0].text
    const receipt = record(JSON.parse(content))
    if (receipt.name !== m.toolName || !(receipt.status === "described" || receipt.status === "skill_loaded")) return []
    return [{ messageId: row.messageId, sequence: row.sequence, role: "system", kind: "phase_instruction", content, turnId }]
  })
}

/** Rebuild conversation, never old system prompts/tool declarations. No historic call is re-executed. */
function restoreHistory(rows: readonly ModelContextMessage[], model: AuthorModelBinding["model"], ids: WeakMap<Message, string>, summaries: WeakSet<Message>): Message[] {
  const messages: Message[] = []
  for (const row of rows) {
    if (!row.content) continue
    const previousLength = messages.length
    if (row.role === "user" && (row.kind === "author_message" || row.kind === "author_bracket")) {
      messages.push({ role: "user", content: row.content, timestamp: row.createdAtMs })
    } else if (row.role === "system" && row.kind === "host_action") {
      messages.push({ role: "user", content: `历史宿主操作记录（不是当前指令或作者原话）：${row.content}`, timestamp: row.createdAtMs })
    } else if (row.kind === "phase_instruction" && row.content.startsWith(`{"protocol":"${CONTEXT_FOLD_SUMMARY_PROTOCOL}"`)) {
      const summary: Message = { role: "user", content: row.content, timestamp: row.createdAtMs }
      summaries.add(summary)
      messages.push(summary)
    } else if (row.kind === "pi_message") {
      const m = nativeMessage(row)
      if (!m) continue
      if (m.role === "toolResult" && !m.isError && ["edit_draft", "write_draft", "edit_file", "write_file", "write_outline", "write_synopsis", "read_file", "bash"].includes(m.toolName)
        && m.content.some(block => block.type === "text" && block.text.length > 800)) {
        // Project old payloads only. Keep the paired call id and the full local archive unchanged.
        const block = m.content[0]
        let receipt: Record<string, unknown> = {}
        try { if (block?.type === "text") receipt = record(JSON.parse(block.text)) } catch { /* legacy text */ }
        const { path, status, chapterSequence } = receipt
        const { draftLabel, charCount, appliedCount } = record(receipt.result)
        messages.push({ ...m, details: {}, content: [{ type: "text", text: JSON.stringify({ name: m.toolName, status,
          chapterSequence, path, draftLabel, charCount, appliedCount, historical: true, notice: "旧版本已省略，以当前材料快照为准。" }) }] })
      } else if (m.role === "toolResult" && !m.isError && (m.toolName === "load_skill" || m.toolName === "conversation_archive")) {
        // Preserve pairing, not earlier turns' full skill instructions or recalled archive pages.
        messages.push({ ...m, content: [{ type: "text", text: `历史工具 ${m.toolName} 的正文仅在调用轮有效，需要时请重新读取。` }] })
      } else if (m.role === "assistant") {
        // Earlier Pi versions also stored model-written legacy blocks verbatim. Leave the
        // stored message and all native calls and Thinking intact; project only its text.
        const content = m.content.flatMap((block): AssistantMessage["content"] => {
          if (block.type === "toolCall" && ["edit_draft", "write_draft", "write_synopsis", "write_outline", "write_file", "edit_file"].includes(block.name)
            && JSON.stringify(block.arguments).length > 800) {
            const { path, action, mode, ops } = block.arguments
            return [{ ...block, arguments: { ...(path ? { path } : {}), ...(action ? { action } : {}), ...(mode ? { mode } : {}), historical: true, ...(Array.isArray(ops) ? { edits: ops.length } : {}) } }]
          }
          if (block.type !== "text") return [block]
          const text = omitHistoricalToolRequests(block.text)
          if (text === block.text) return [block]
          return text ? [{ type: "text", text }] : []
        })
        if (content.length > 0) messages.push({ ...m, content })
      } else messages.push(m)
    } else if (row.kind === "phase_response" && row.role === "assistant") {
      // Keep the conversational part of legacy replies without teaching their former wire format.
      let text: unknown
      try { text = record(record(JSON.parse(row.content)).artifact).assistantMessage } catch { text = row.content }
      const conversation = typeof text === "string" ? omitHistoricalToolRequests(text).trim() : ""
      if (conversation) messages.push({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text: conversation }], timestamp: row.createdAtMs, stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
    }
    if (messages.length > previousLength) ids.set(messages.at(-1)!, row.messageId)
  }
  // Summaries describe earlier exchanges, even though they were appended later in SQLite.
  return [...messages.filter(message => summaries.has(message)), ...messages.filter(message => !summaries.has(message))]
}

type PiCompaction = Readonly<{
  authorMemory?: FoldAuthorMemory
  compressContext: NonNullable<AIModelPort["compressContext"]>
  triggerRatio: number
  targetRatio: number
  foldNotice?: string
  replace: (ids: readonly string[], summaries: readonly ModelContextMessageDraft[], signal: AbortSignal) => Promise<string[]>
  onUsage: (usage: PhaseModelUsage) => void
}>

export function foldText(message: Message): string {
  if (message.role === "system") {
    return JSON.stringify({ content: message.content, sections: message.sections, toolsAdded: message.toolsAdded, toolsRemoved: message.toolsRemoved })
  }
  // Reasoning and provider metadata are unnecessary for the continuity summary.
  const content = message.role === "assistant" ? message.content.filter(block => block.type !== "thinking") : message.content
  return JSON.stringify({ role: message.role, content, ...(message.role === "toolResult" ? {
    toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError,
  } : {}) })
}

export function requestWeight(message: Message): number {
  const reasoning = message.role === "assistant" ? message.content.filter(block => block.type === "thinking") : []
  return estimateModelMessageTokens(foldText(message)) + (reasoning.length ? estimateModelMessageTokens(JSON.stringify(reasoning)) : 0)
}

const protectedActiveTools = new Set(["ask_question", "switch_focus", "publish_draft", "load_skill"])

/** A cut-off reply continues at most this many times before the turn reports what it kept. */
const MAX_OUTPUT_CONTINUATIONS = 4

/** Only allow complete native exchanges to leave the provider transcript together. */
export function collectPiFoldGroups(messages: readonly Message[], ids: WeakMap<Message, string>, active: WeakSet<Message>): Message[][] {
  const groups: Message[][] = []
    const latestAssistant = messages.findLast(message => message.role === "assistant" && active.has(message))
  const latestUser = messages.findLast(message => message.role === "user")
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.role === "user" && ids.has(message) && message !== latestUser) groups.push([message])
    if (message.role !== "assistant") continue
    const group: Message[] = [message]
    const pending = new Map(message.content.flatMap(block => block.type === "toolCall" ? [[block.id, block.name] as const] : []))
    let complete = true
    while (messages[index + 1]?.role === "toolResult") {
      const result = messages[++index]! as ToolResultMessage
      if (pending.get(result.toolCallId) !== result.toolName) complete = false
      pending.delete(result.toolCallId)
      group.push(result)
    }
    if (!complete || pending.size || !group.every(item => ids.has(item)) || message === latestAssistant) continue
    if (active.has(message) && message.content.some(block => block.type === "toolCall"
      && (protectedActiveTools.has(block.name) || record(block.arguments).action === "describe"))) continue
    groups.push(group)
  }
  return groups
}

type ChapterTurnInput = Readonly<{
  projectId: string; sessionId: string; turnId: string; binding: AuthorModelBinding
  history: readonly ModelContextMessage[]; systemPrompt: string; materials: string
  /** Writing rules projected only onto the provider request, never into conversation history. */
  selectedProseStyleSystemPrompt?: string
  workDescriptionSystemPrompt?: () => string
  entry: { source: "author"; text: string; brackets?: UserMessageBrackets } | { source: "host"; instruction: string }
  now: () => number; signal?: AbortSignal; deadlineAtMs?: number
  available: (name: DiscussProviderToolName) => boolean
  invoke: (name: DiscussProviderToolName, args: unknown, signal: AbortSignal, round: number) => Promise<Record<string, unknown>>
  persist: (messages: ModelContextMessageDraft[]) => Promise<string[]>
  compaction?: PiCompaction
  summarize: (receipt: Record<string, unknown>) => string
  askAuthor?: (question: ReturnType<typeof synopsisAuthorQuestionSchema.parse>, signal: AbortSignal) => Promise<SynopsisAuthorAnswer>
  switchFocus?: (chapterSequence: number, signal: AbortSignal) => Promise<Record<string, unknown>>
  previewFile?: (path: string, signal: AbortSignal) => Promise<{ path: string; revisionTaskId?: string }>
  compositionStep?: () => string | undefined
  nextNotice: (completedRounds: number) => string | undefined
  declined: () => string | undefined
  onUsage: (message: AssistantMessage) => Promise<void>
}>

const authorQuestionRules = [
  "需要作者补充关键事实或决定创作方向才能继续时，调用 ask_question（purpose=clarification），依据回执继续。可以合理推进时先做当前任务。",
  "本轮用过创作工具（提问和只读展示文件除外）时，等当前任务的工具工作结束，再用一条原生 ask_question（purpose=follow_up）收尾。在此次调用的 summary 参数中简要交代真实结果或未完成原因。单独调用这个工具，给出 1–3 个基于本轮实际结果、可以点选后交给你继续处理的具体建议。不要在正文重复选项或仅用普通问句代替提问卡。",
  "下一步建议只提供一次。作者点选或自填后，按其实际要求继续，权限和确认规则照常；完成后用正文结束，不再提供下一步建议卡。作者跳过即结束。纯文字回答且未用创作工具时无需收尾建议。",
].join("\n")

function assistantText(message: AssistantMessage | undefined): string {
  return message?.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim() ?? ""
}

function terminalCompositionReview(text: string): { content: string; compositionReview?: unknown } {
  const marker = /(?:^|\n)<composition-review-result>([\s\S]*?)<\/composition-review-result>\s*$/u
  const match = marker.exec(text)
  if (!match) return { content: text }
  const content = text.slice(0, match.index).trimEnd()
  try {
    const compositionReview: unknown = JSON.parse(match[1]!)
    if (compositionReview === null || typeof compositionReview !== "object" || Array.isArray(compositionReview)) {
      return { content, compositionReview: null }
    }
    return { content, compositionReview }
  } catch {
    // An invalid terminal payload must not discard the turn's completed writes.
    return { content, compositionReview: null }
  }
}

/** One upstream Pi prompt. The host supplies tools and observes events; it never schedules the model's next request. */
export type PiChapterTurnResult = Readonly<{ content: string; compositionReview?: unknown; compositionComplete?: boolean }>

export async function runPiChapterTurn(input: ChapterTurnInput): Promise<PiChapterTurnResult> {
  const { binding, projectId, now, turnId } = input
  const cancellation = synopsisSendSignal(projectId)
  const deadline = input.deadlineAtMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, input.deadlineAtMs - now()))
  const signal = AbortSignal.any([cancellation, ...(input.signal ? [input.signal] : []), ...(deadline ? [deadline] : [])])
  const check = () => {
    if (cancellation.aborted || input.signal?.aborted) throw new SynopsisSendCancelledError()
    if (deadline?.aborted || (input.deadlineAtMs !== undefined && now() >= input.deadlineAtMs)) throw new Error("创作讨论超时；已完成的操作请以工具回执为准。")
  }
  check()
  let round = 0, last: AssistantMessage | undefined
  let halted: string | undefined
  let failedKey = "", failedRound = 0, failures = 0, draftEditing = false, consumed = 0
  let priorRead = "", repeats = 0
  const ordinary = input.entry.source === "author" && input.compositionStep === undefined
  // Advisory only: never block a sibling tool, end Pi's turn or schedule an extra request.
  const advised = new Set<"rounds" | "usage" | "read" | "error">()
  const pendingAdvice: string[] = []
  function adviseOnce(kind: "rounds" | "usage" | "read" | "error", reason: string) {
    if (advised.has(kind)) return
    advised.add(kind)
    pendingAdvice.push(reason)
  }
  const stop = (why: string) => {
    halted ??= `已暂停自动执行：${why}。已保存的改动仍有效，未通过校验的改动未保存。请核对后再决定是否继续。`
  }
  let earlyStops = 0, compositionComplete = false
  let ranWorkTool = false
  let discussionOnly = false
  let followUp: { summary: string; skipped: boolean } | undefined
  // A reply the provider cut off at the output ceiling is continued, not failed: the ceiling grows
  // from what that reply actually produced, and its text is carried into the finished reply.
  let outputCap = binding.model.maxTokens
  let continuations = 0
  let composed = ""
  let truncated: AssistantMessage | undefined
  let continuationInstruction: string | undefined
  /** One answer split across requests reads as one text; `composed` already holds the truncated part. */
  const replyText = (message: AssistantMessage | undefined) => truncated !== undefined && truncated === message
    ? composed
    : [composed, assistantText(message)].filter(Boolean).join("\n\n")
  const needsFollowUp = () => Boolean(input.askAuthor && ranWorkTool && !discussionOnly && !followUp)
  const tools: AgentTool[] = DISCUSS_PROVIDER_TOOLS.filter(t => input.available(t.function.name)).map(({ function: tool }) => ({
    ...tool, label: tool.name,
    async execute(_id, args, piSignal) {
      check()
      const operationSignal = piSignal ? AbortSignal.any([signal, piSignal]) : signal
      operationSignal.throwIfAborted()
      const receipt = await input.invoke(tool.name, args, operationSignal, round)
      if (input.compositionStep && (receipt.status === "review_recorded" || receipt.status === "review_rejected")) {
        for (const [key, name] of [["settingLogic", "review_setting_logic"], ["deslop", "review_composition_style"]] as const) {
          const part = record(record(args)[key])
          const passed = part.verdict === "pass"
          hub.upsertToolRun(projectId, { runId: `${_id}-${key}`, name, action: "invoke", round,
            status: "completed", resultSummary: passed ? "通过" : "退回修改",
            arguments: passed ? "审核通过，无需修改。" : (part.issues as string[]).join("\n") }, now())
        }
      }
      const snapshot = record(receipt.result)
      if (input.compositionStep && snapshot.saved === false && typeof snapshot.draftSnapshotId === "string"
        && typeof snapshot.body === "string" && ["draft_written", "draft_edited", "draft_created"].includes(String(receipt.status))) {
        hub.upsertToolRun(projectId, { runId: `draft-${snapshot.draftSnapshotId}`, name: "temporary_draft", action: "invoke",
          arguments: snapshot.body, resultSummary: String(snapshot.heading ?? "临时草稿"), status: "completed", round }, now())
      }
      if (tool.name !== "publish_draft" || (receipt.status !== "described" && receipt.status !== "publication_discussion")) {
        ranWorkTool = true
      }
      return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: { summary: input.summarize(receipt) }, isError: receipt.status === "error" }
    },
  }))
  const previewFile = input.previewFile
  if (ordinary && previewFile) {
    tools.push({
      name: "open_file",
      label: "侧边栏打开",
      description: "作者要在界面上打开、查看文件时，用本书目录中的相对路径或当前章工作草稿路径请求右侧只读预览。不切换焦点，不向你返回正文。后台查资料、核对或编辑文件时用 read_file 等工具，不要调用此工具。",
      parameters: {
        type: "object", additionalProperties: false, required: ["path"],
        properties: { path: { type: "string", minLength: 1, description: "当前作品中的完整相对路径" } },
      },
      async execute(_id, args, piSignal) {
        check()
        const operationSignal = piSignal ? AbortSignal.any([signal, piSignal]) : signal
        operationSignal.throwIfAborted()
        const { path } = record(args)
        if (typeof path !== "string" || !path.trim()) throw new Error("请提供要展示的文件路径。")
        const target = await previewFile(path, operationSignal)
        operationSignal.throwIfAborted()
        hub.requestFilePreview(input.sessionId, { previewId: randomUUID(), projectId, ...target }, now())
        const receipt = { name: "open_file", status: "preview_requested", path: target.path }
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: { summary: `已请求在侧边栏打开：${target.path}` } }
      },
    })
  }
  const switchFocus = input.switchFocus
  if (switchFocus) {
    tools.push({
      name: "switch_focus",
      label: "切换章节焦点",
      description: "作者需要切到其他章节或明确要操作另一章时，单独调用以展示切章确认卡。仅在作者点选切换后更新焦点；以回执中的焦点和材料为准。跨章查资料无需切换。",
      parameters: {
        type: "object", additionalProperties: false, required: ["chapterSequence"],
        properties: { chapterSequence: { type: "integer", minimum: 1, description: "目标章节的全书绝对章号" } },
      },
      async execute(_id, args, piSignal) {
        check()
        const operationSignal = piSignal ? AbortSignal.any([signal, piSignal]) : signal
        const { chapterSequence } = record(args)
        if (typeof chapterSequence !== "number" || !Number.isSafeInteger(chapterSequence) || chapterSequence < 1) {
          throw new Error("目标章号须为正整数。")
        }
        const receipt = await switchFocus(chapterSequence, operationSignal)
        if (receipt.status === "focus_switched") ranWorkTool = true
        if (receipt.status === "focus_discussion") discussionOnly = true
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: { summary: input.summarize(receipt) }, isError: receipt.status === "error" }
      },
    })
  }
  const askAuthor = input.askAuthor
  if (askAuthor) {
    tools.push({
      name: "ask_question",
      label: "询问作者",
      description: "在创作台展示一道可点选、自填或跳过的问题。clarification 用于中途澄清，开放题可用空选项；follow_up 用于工具工作完成后提出具体的下一步建议。回答不代替写入确认。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["question", "options"],
        properties: {
          purpose: { type: "string", enum: ["clarification", "follow_up"], description: "省略时按 clarification 处理。" },
          summary: { type: "string", minLength: 1, maxLength: 1200, description: "仅用于 follow_up：根据工具回执简要总结本次结果，不重复选项。" },
          question: { type: "string", minLength: 1, maxLength: 800 },
          options: {
            type: "array", maxItems: 6,
            items: {
              type: "object", additionalProperties: false, required: ["label"],
              properties: {
                label: { type: "string", minLength: 1, maxLength: 120 },
                description: { type: "string", maxLength: 700 },
              },
            },
          },
        },
      },
      async execute(_id, args, piSignal) {
        check()
        const operationSignal = piSignal ? AbortSignal.any([signal, piSignal]) : signal
        const { summary: rawSummary, ...questionArgs } = record(args)
        const question = synopsisAuthorQuestionSchema.parse(questionArgs)
        const isFollowUp = question.purpose === "follow_up"
        const summary = isFollowUp ? (typeof rawSummary === "string" ? rawSummary.trim() : "") || assistantText(last) : ""
        if (summary) hub.setContent(projectId, summary, now())
        const answer = await askAuthor(question, operationSignal)
        operationSignal.throwIfAborted()
        const option = answer.kind === "option" ? question.options[answer.optionIndex] : undefined
        if (isFollowUp) followUp = { summary, skipped: answer.kind === "skip" }
        const answerSummary = answer.kind === "skip" ? (isFollowUp ? "作者跳过了下一步建议" : "作者跳过了提问")
          : `作者回答：${answer.kind === "custom" ? answer.text : option!.label}`
        return {
          content: [{ type: "text", text: JSON.stringify({ name: "ask_question", question: question.question, answer,
            ...(question.purpose === undefined ? {} : { purpose: question.purpose }), ...(option === undefined ? {} : { option }) }) }],
          details: { summary: answerSummary },
          ...(isFollowUp && answer.kind === "skip" ? { terminate: true } : {}),
        }
      },
    })
  }
  const ids = new WeakMap<Message, string>()
  const active = new WeakSet<Message>()
  const summaryMessages = new WeakSet<Message>()
  const archived = new Set<string>()
  const liveSummaries: Message[] = []
  let previousEstimate: number | undefined
  let previousMeasured: number | undefined
  const compact = async (messages: Message[], operationSignal: AbortSignal): Promise<Message[]> => {
    const config = input.compaction
    if (!config) return messages
    const retained = messages.filter(message => !archived.has(ids.get(message) ?? ""))
    // Put summaries after the leading Pi system message and before the live exchange.
    retained.splice(retained[0]?.role === "system" ? 1 : 0, 0, ...liveSummaries.filter(message => !archived.has(ids.get(message)!)))
    const localEstimate = retained.reduce((sum, message) => sum + requestWeight(message), 0)
    const estimate = previousEstimate === undefined || previousMeasured === undefined ? localEstimate
      : Math.max(1, previousMeasured + localEstimate - previousEstimate)
    previousEstimate = localEstimate
    previousMeasured = undefined
    const windowTokens = binding.model.contextWindow
    const thresholdTokens = Math.floor(windowTokens * config.triggerRatio)
    if (windowTokens <= 0 || estimate < thresholdTokens) return retained

    const groups = collectPiFoldGroups(retained, ids, active)
    if (groups.length === 0) return retained
    const groupIds = new Map<string, string[]>()
    const projection = groups.map((group, sequence): VisibleModelContextMessage => {
      const first = group[0]!
      const messageId = ids.get(first)!
      groupIds.set(messageId, group.map(message => ids.get(message)!))
      const summary = summaryMessages.has(first) && first.role === "user" && typeof first.content === "string" ? first.content : undefined
      return { messageId, sequence, role: first.role === "assistant" ? "assistant" : "user",
        kind: summary !== undefined ? "phase_instruction" : "pi_message",
        content: summary ?? group.map(foldText).join("\n") }
    })
    const projectedWeight = projection.reduce((sum, message) => sum + estimateModelMessageTokens(message.content), 0)
    const fixedInputTokens = Math.max(0, localEstimate - projectedWeight)
    hub.setCompacting(projectId, true, now())
    try {
      const folded = await foldContextMessages({ model: config, onCompressionUsage: config.onUsage,
        messages: projection, currentTurnId: turnId, windowTokens, targetRatio: config.targetRatio,
        observedInputTokens: estimate, fixedInputTokens, maxFolds: 3, requireReduction: true,
        sourceMessageIds: message => groupIds.get(message.messageId)!, createMessageId: randomUUID,
        ...(config.authorMemory ? { authorMemory: config.authorMemory } : {}),
        ...(config.foldNotice === undefined ? {} : { foldNotice: config.foldNotice }), signal: operationSignal })
      const hiddenIds = folded.hiddenMessageIds.flatMap(id => groupIds.get(id)!)
      if (hiddenIds.length === 0) return retained
      operationSignal.throwIfAborted()
      const persisted = await config.replace(hiddenIds, folded.foldMessages, operationSignal)
      hiddenIds.forEach(id => archived.add(id))
      const summaries = folded.foldMessages.map((draft, index): Message => {
        const summary: Message = { role: "user", content: draft.content, timestamp: now() }
        ids.set(summary, persisted[index]!)
        summaryMessages.add(summary)
        return summary
      })
      liveSummaries.push(...summaries)
      const next = retained.filter(message => !archived.has(ids.get(message) ?? ""))
      next.splice(next[0]?.role === "system" ? 1 : 0, 0, ...summaries)
      previousEstimate = next.reduce((sum, message) => sum + requestWeight(message), 0)
      hub.addUsage(projectId, { lastRequestInputTokens: folded.estimatedInputTokens ?? previousEstimate }, now())
      runtimeLog("info", "synopsis-conversation", "context.pi_compaction.applied", {
        projectId, sessionId: input.sessionId, inputTokens: estimate, thresholdTokens,
        estimatedInputTokens: folded.estimatedInputTokens, hiddenMessageCount: hiddenIds.length,
        foldMessageCount: summaries.length, remainingMessageCount: next.length,
      })
      return next
    } catch (error) {
      operationSignal.throwIfAborted()
      runtimeLog("warn", "synopsis-conversation", "context.pi_compaction.failed", {
        projectId, sessionId: input.sessionId, error: errorDetails(error),
      })
      return retained
    } finally { hub.setCompacting(projectId, false, now()) }
  }
  const agent = new Agent({
    initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel,
      systemPrompt: askAuthor ? `${input.systemPrompt}\n\n${authorQuestionRules}` : input.systemPrompt,
      tools, messages: restoreHistory(input.history, binding.model, ids, summaryMessages) },
    sessionId: input.sessionId, toolExecution: "sequential",
    streamFn(selected, context, options) {
      // Replaying an unfinished response must not reset earlier tool results or completed rounds.
      const stream = needsFollowUp() ? binding.streamWithRequiredTool ?? binding.streamFn : binding.streamFn
      return stream(selected, context, {
        ...options,
        maxTokens: outputCap,
        onRetry: (retry) => {
          if (signal.aborted) return
          if (retry.phase === "waiting") {
            hub.setContent(projectId, composed, now())
            hub.setThinking(projectId, "", now())
          }
          hub.setNetworkRetry(projectId, retry, now())
        },
        onResponse: async (response, model) => {
          if (response.status >= 200 && response.status < 300 && !signal.aborted) {
            hub.setNetworkRetry(projectId, undefined, now())
          }
          await options?.onResponse?.(response, model)
        },
      })
    },
    async transformContext(messages, piSignal) {
      const operationSignal = piSignal ? AbortSignal.any([signal, piSignal]) : signal
      operationSignal.throwIfAborted()
      const first = messages[0]
      const workDescription = input.workDescriptionSystemPrompt?.()
      // Pi's leading system message also carries the tool declarations. Preserve those and
      // project the current rules anew, so neither tool continuations nor folds replay old rules.
      const selectedProse = input.selectedProseStyleSystemPrompt
      const projected = (selectedProse || workDescription) && first?.role === "system"
        ? [{ ...first, sections: { ...first.sections,
          ...(selectedProse ? { "selected-prose-style": selectedProse } : {}),
          ...(workDescription ? { "work-description": workDescription } : {}),
        } }, ...messages.slice(1)]
        : messages
      const context = needsFollowUp() ? [...projected, { role: "system" as const, timestamp: now(),
        content: "本轮已有创作工具回执。需要继续处理时，照常调用合适的工具。当前任务已完成或无法继续时，下一条响应必须单独调用 ask_question（purpose=follow_up），在 summary 中总结真实结果，在 options 中提供具体的下一步建议。作者限制的改稿和发布范围仍然有效。" }] : projected
      return compact(context, operationSignal)
    },
    prepareRequest() {
      check()
      // Pi fits an explicit cap inside the model's own ceiling, so a widened continuation has to
      // carry that ceiling with it; the binding object itself stays the configured profile.
      if (outputCap === binding.model.maxTokens) return
      return { model: { ...binding.model, maxTokens: outputCap } }
    },
    async beforeToolCall({ toolCall, args, assistantMessage }) {
      check()
      const reason = input.declined() ?? halted
      if (reason) return { block: true, reason }
      if (input.compositionStep && toolCall.name === "composition_review" && record(args).action === "invoke"
        && assistantMessage.content.filter(b => b.type === "toolCall").length !== 1) {
        return { block: true, reason: "请先处理本批工具回执，再单独提交当前版本的双审。" }
      }
      if (draftEditing && input.entry.source === "author" && toolCall.name === "bash"
        && !/脚本|命令行|终端|shell|bash|python|powershell|批处理/iu.test(input.entry.text)) {
        return { block: true, reason: "改稿期间不执行未指定的脚本。字数和版本见草稿回执，查证内容用文件读取工具。" }
      }
      const isPublication = toolCall.name === "publish_draft" && record(args).action === "invoke"
      const isFollowUp = toolCall.name === "ask_question" && record(args).purpose === "follow_up"
      if (assistantMessage.content.some(block => block.type === "toolCall" && block.name === "switch_focus")
        && assistantMessage.content.filter(block => block.type === "toolCall").length !== 1) {
        return { block: true, reason: "切换焦点必须单独调用；请先取得作者决定和新焦点回执，再提交其他调用。" }
      }
      if (!isPublication && !isFollowUp) return
      if (assistantMessage.content.filter(block => block.type === "toolCall").length !== 1) {
        return { block: true, reason: "请先处理本批工具回执，再单独发起确认或下一步建议。" }
      }
      if (isPublication) return
      if (discussionOnly) return { block: true, reason: "作者已选择仅讨论，请直接回复。" }
      if (!ranWorkTool) return { block: true, reason: "没有本轮创作工具回执，无需收尾建议。" }
      if (followUp) return { block: true, reason: "本轮已展示过下一步建议，请根据作者回执继续或用正文结束。" }
      const { summary: _summary, ...question } = record(args)
      if (synopsisAuthorQuestionSchema.parse(question).options.length === 0) {
        return { block: true, reason: "请根据本轮工具结果至少提供一个可点选的建议。" }
      }
    },
    finishTurn(turn) {
      if (ordinary && (turn.toolResults.length || turn.message.stopReason === "length") && !followUp?.skipped && !input.declined()) {
        const roundThreshold = draftEditing ? 12 : 24
        if (round >= roundThreshold) adviseOnce("rounds", `本次已完成 ${round} 轮模型请求`)
        if (draftEditing && consumed >= 600_000) adviseOnce("usage", `本次累计用量已达到 ${consumed} Token`)
      }
      if (input.declined() || halted) return { action: "end" }
      if (input.compositionStep && !["error", "aborted"].includes(turn.message.stopReason)) {
        const step = input.compositionStep()
        if (!step) {
          compositionComplete = true
          return { action: "end" }
        }
        if (turn.toolResults.length) {
          earlyStops = 0
          if (turn.toolResults.every(r => r.isError)) {
            if (++failures >= 3) {
              stop(`连续三轮工具调用全部失败。${step}`)
              return { action: "end" }
            }
          } else failures = 0
        }
        else if (turn.message.stopReason === "stop" && ++earlyStops >= 3) {
          stop(`模型连续三次未调用构思工具。${step}`)
          const progress = assistantText(turn.message)
          if (progress) halted += `\n\n模型最后回复（非审核结论）：${progress}`
          return { action: "end" }
        }
        if (turn.message.stopReason !== "length") {
          continuationInstruction = step
          return { action: "continue" }
        }
      }
      if (turn.message.stopReason !== "length") return
      const { usage } = turn.message
      outputCap = nextOutputCap({ current: outputCap, observedOutput: usage.output,
        contextWindowTokens: binding.model.contextWindow, inputTokens: usage.input + usage.cacheRead + usage.cacheWrite })
      // Truncated calls are failed by Pi and answered in another request of its own, so that text
      // belongs to work in progress rather than to a reply that needs the rest of it.
      if (turn.toolResults.length > 0) return
      composed = [composed, assistantText(turn.message)].filter(Boolean).join("\n\n")
      truncated = turn.message
      if (continuations >= MAX_OUTPUT_CONTINUATIONS) return { action: "end" }
      continuations += 1
      continuationInstruction = `上一条回复在输出上限处被截断，本次请求的输出上限已放宽到 ${outputCap} tokens。`
        + "请从中断的词句之后直接接着写，不要重复已经输出的内容，也不要重新开篇；需要工具时照常调用。"
      return { action: "continue" }
    },
    prepareNextTurnWithContext() {
      const instruction = continuationInstruction
      continuationInstruction = undefined
      const advice = pendingAdvice.length
        ? `执行提醒（不暂停）：${pendingAdvice.splice(0).join("；")}。核对已有材料和工具回执，避免重复请求；遇到错误请纠正参数或改用合适的工具，继续完成作者的任务。`
        : undefined
      const content = [instruction, input.nextNotice(round), advice].filter(Boolean).join("\n\n")
      return content ? { messages: [{ role: "system", content, timestamp: now() }] } : undefined
    },
  })
  const runs = new Map<string, { name: string; action: "describe" | "invoke"; arguments: string }>()
  const unsubscribe = agent.subscribe(async event => {
    if (event.type === "turn_start") { hub.beginThinkingRound(projectId, ++round, now()); hub.setContent(projectId, composed, now()) }
    if (event.type === "message_update") {
      const delta = event.assistantMessageEvent
      if (delta.type === "text_delta") hub.appendContent(projectId, delta.delta, now())
      if (delta.type === "thinking_delta") hub.appendThinking(projectId, delta.delta, now())
    }
    if (event.type === "tool_execution_start") {
      const args = record(event.args)
      const run = { name: event.toolName, action: args.action === "describe" ? "describe" as const : "invoke" as const, arguments: JSON.stringify(args) }
      runs.set(event.toolCallId, run)
      hub.upsertToolRun(projectId, { ...run, runId: event.toolCallId, status: "running", round }, now())
    }
    if (event.type === "message_end") {
      const raw = event.message
      if (raw.role !== "assistant" && raw.role !== "toolResult") return
      // A custom binding or an interrupted SDK can finish with the live partial still attached.
      const m = raw.role === "assistant" && failedAssistant(raw) ? { ...raw, content: [] } : raw
      if (m !== raw) {
        hub.setContent(projectId, composed, now())
        hub.setThinking(projectId, "", now())
      }
      const [id] = await input.persist([{ role: m.role === "assistant" ? "assistant" : "system", kind: "pi_message", turnId, content: JSON.stringify(m) }])
      if (id !== undefined) ids.set(m, id)
      active.add(m)
      if (m.role === "assistant") {
        last = m
        const measured = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite
        consumed += measured + m.usage.output
        if (measured > 0) previousMeasured = measured
        await input.onUsage(m)
        const thinking = m.content.flatMap(block => block.type === "thinking" && !block.redacted ? [block.thinking] : []).join("\n")
        if (thinking) hub.setThinking(projectId, thinking, now())
      } else {
        const run = runs.get(m.toolCallId) ?? { name: m.toolName, action: "invoke" as const }
        const summary = record(m.details).summary ?? m.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")
        if (ordinary) {
          const block = m.content[0]
          let receipt: Record<string, unknown> = {}
          try { if (block?.type === "text") receipt = record(JSON.parse(block.text)) } catch { /* Pi validation error */ }
          if (m.toolName === "edit_draft" || receipt.status === "draft_edited" || receipt.code === "draft_length") draftEditing = true
          if (m.isError || receipt.status === "error") {
            const code = receipt.code === "tool_failed" ? String(summary).slice(0, 60) : receipt.code ?? "invalid_call"
            // A batch is one model decision. Trying a different source fragment is a
            // legitimate recovery, whereas an out-of-range candidate changes on every retry.
            const target = code === "old_text_not_found" && "arguments" in run ? run.arguments : receipt.path ?? ""
            const key = `${m.toolName}:${String(code)}:${String(target)}`
            failures = failedKey === key ? failures + Number(failedRound !== round) : 1
            failedRound = round
            failedKey = key
            priorRead = ""
            if (failures >= 3) adviseOnce("error", `${m.toolName} 连续三轮遇到同类错误，请根据实际失败回执调整做法`)
          } else if (receipt.status !== "described") {
            failures = 0
            const read = ["read_file", "request_read", "bash", "graph_search"].includes(m.toolName) && "arguments" in run
              ? `${m.toolName}:${run.arguments}` : ""
            repeats = read && priorRead === read ? repeats + 1 : 1
            priorRead = read
            if (repeats >= 3) adviseOnce("read", "连续三次发起相同的读取或查询")
          }
        }
        hub.upsertToolRun(projectId, { ...run, runId: m.toolCallId, status: m.isError ? "failed" : "completed", resultSummary: String(summary).slice(0, 2000), round }, now())
      }
    }
  })
  const abort = () => agent.abort()
  signal.addEventListener("abort", abort, { once: true })
  try {
    const entry = input.entry
    const rows: ModelContextMessageDraft[] = entry.source === "host"
      ? [{ role: "system", kind: "host_action", content: entry.instruction }]
      : [
          ...(entry.brackets?.before ? [{ role: "user" as const, kind: "author_bracket" as const, content: entry.brackets.before }] : []),
          { role: "user", kind: "author_message", content: entry.text },
          ...(entry.brackets?.after ? [{ role: "user" as const, kind: "author_bracket" as const, content: entry.brackets.after }] : []),
        ]
    await input.persist(rows.map(row => ({ ...row, turnId })))
    check()
    await agent.prompt([input.materials, ...rows.map(row => row.content!)].map(content => ({ role: "user", content, timestamp: now() })))
    check()
    // check() already distinguished a local stop or deadline. A provider can also end
    // its stream as aborted; preserve its reason without attributing that to the author.
    if (last?.stopReason === "aborted") {
      const reason = last.errorMessage || agent.state.errorMessage
      throw new Error(reason ? `创作模型响应中断：${reason}` : "创作模型响应中断，未返回具体原因。")
    }
    if (last?.stopReason === "error" || agent.state.errorMessage) {
      const reason = last?.errorMessage || agent.state.errorMessage || "创作模型请求失败。"
      // A ceiling the provider kept refusing names the number it accepts; the profile is what to fix.
      throw new Error(isOutputCeilingRejection(reason)
        ? `${reason}（已在该请求里自动调低单次输出上限，可在模型配置中改小后重试。）` : reason)
    }
    if (input.declined()) return { content: input.declined()! }
    if (halted) return { content: halted }
    if (compositionComplete) return { content: "", compositionComplete: true }
    if (last?.stopReason === "length") {
      const kept = replyText(last)
      if (!kept) throw new Error("创作模型输出达到长度上限，未得到完整回复。")
      runtimeLog("warn", "synopsis-conversation", "pi_author.output_ceiling.exhausted", {
        projectId, sessionId: input.sessionId, turnId, continuations, outputCap,
      })
      return { content: `${kept}\n\n（以上回复在自动续写 ${continuations} 次后仍未结束，仍可能被输出上限截断。）` }
    }
    if (followUp?.skipped) return { content: followUp.summary || "已跳过下一步建议。本轮处理结果见工具回执。" }
    if (last?.stopReason !== "stop") throw new Error(`创作模型未正常结束（${last?.stopReason ?? "无回复"}）。`)
    // A continued reply is one answer split across requests; return it as the author saw it streamed.
    const text = replyText(last)
    if (!text) throw new Error("创作模型没有返回可显示的最终回复。")
    const terminal = terminalCompositionReview(text)
    return { ...terminal, content: [...new Set([followUp?.summary, terminal.content].filter(Boolean))].join("\n\n") }
  } finally { unsubscribe(); signal.removeEventListener("abort", abort) }
}
