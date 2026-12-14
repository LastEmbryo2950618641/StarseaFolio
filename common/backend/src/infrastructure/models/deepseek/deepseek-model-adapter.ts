import OpenAI from "openai"
import { createHash } from "node:crypto"
import { ProxyAgent } from "undici"

import {
  PROTOCOL_VERSION,
  type AIPhase,
  type ModelReasoningKind,
  type ModelContextMessageDraft,
  type PhaseRequestEnvelope,
  phaseResultEnvelopeSchema,
  type VisibleModelContextMessage,
} from "@starseafolio/contracts"
import type { DeepSeekRuntimeConfig } from "@starseafolio/config"
import {
  discussTurnWriteScopeSchema,
  FictionDeliveryError,
  internalDraftArtifactSchema,
  inspectPhaseFictionDelivery,
  isFictionDeliveryPhase,
} from "@starseafolio/prompt-contracts"

import type {
  AIModelPort,
  ContextCompressionInput,
  ContextCompressionResult,
  DiscussTurnClassification,
  DiscussTurnClassificationInput,
  DraftStyleEditSkillId,
  DraftStyleReviewInput,
  DraftStyleReviewResult,
  IngestionSkillSession,
  ModelExecutionOptions,
  PhaseModelExecution,
  PromptResourcePort,
} from "../../../application/index.js"
import { draftStyleEditSkillIds, prepareIngestionPhase } from "../../../application/turns/ports/ai-model-port.js"
import { MODEL_CONTEXT_DELTA_HEADER, ModelContextAppender, type UserMessageBrackets } from "../../../application/index.js"
import {
  DISCUSS_PROVIDER_TOOLS,
  isDiscussProviderToolName,
  parseDiscussNativeToolCall,
} from "../../../application/chapters/discuss-provider-tools.js"
import { renderRuntimePrompt } from "../../../core/runtime-prompt.js"
import {
  DEFAULT_PROSE_STYLE_RULE_PATH,
  formatSelectedProseStyleSystemPrompt,
  formatWorkDescriptionSystemPrompt,
  isProseStyleRulePath,
  isWorkDescriptionRulePath,
  isWritingDescriptionBaselinePath,
  normalizeWorkspaceRelativePath,
} from "../../../core/workspace/work-description-rules.js"
import {
  assembleModelPhaseResult,
  phaseModelResultJsonSchema,
  parseModelPhaseResult,
  UnreadableCitationError,
} from "./model-phase-result-assembler.js"
import { createModelReferenceView, type ModelReferenceView } from "./model-reference-view.js"
import { errorDetails, runtimeLog } from "../../diagnostics/index.js"

const OPENAI_COMPATIBLE_USER_AGENT = "StarseaFolio/0.1"
// The context store also uses this marker to recognize persisted output reminders.
const OUTPUT_CONTRACT_PREFIX = "MANDATORY OUTPUT CONTRACT"
const WORK_DESCRIPTION_SYSTEM_REFERENCE = "正文已载入当前「本作品描写」系统提示词。"
const OTHER_WORK_DESCRIPTION_REFERENCE = "非当前作品规则；以本轮系统提示词为准。"
const SELECTED_PROSE_SYSTEM_REFERENCE = "正文已载入本轮选用的笔风系统提示词。"
const OTHER_PROSE_REFERENCE = "不是本轮选用的笔风。"
const BASELINE_SYSTEM_REFERENCE = "通用描写规则见系统提示词《06 写作描写》。"
const HISTORICAL_WRITING_REFERENCE = "历史记录；本轮正文写法以当前系统提示词为准。"

export type SecretProvider = Readonly<{
  getSecret(reference: string): Promise<string>
}>

export type DeepSeekCompletionClient = Readonly<{
  complete(input: DeepSeekCompletionInput): Promise<DeepSeekCompletionResponse>
}>

export type DeepSeekCompletionInput = Readonly<{
  model: string
  messages: readonly DeepSeekMessage[]
  responseFormat?: { type: "json_object" }
  maxTokens?: number
  signal?: AbortSignal
  thinking?: { type: "enabled" | "disabled" }
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  onPartial?: (partial: Readonly<{ reasoningDelta?: string; contentDelta?: string }>) => void
  tools?: readonly unknown[]
  toolChoice?: "auto" | "none"
}>

export type DeepSeekMessage = Readonly<{
  role: "system" | "user" | "assistant" | "tool"
  content: string
  toolCalls?: readonly (DeepSeekToolCall & { id: string })[]
  toolCallId?: string
  reasoningContent?: string
  providerItems?: readonly Record<string, unknown>[]
}>

type PromptSnapshot = Readonly<{
  phase: string
  serialized: string
  messageDigests: readonly string[]
}>

type DeepSeekToolCall = Readonly<{ id?: string; name: string; arguments: string }>

export type DeepSeekCompletionResponse = Readonly<{
  content: string | null
  reasoningContent?: string | null
  reasoningKind?: ModelReasoningKind
  finishReason?: string | null
  responseId?: string
  messageFieldNames?: readonly string[]
  toolCalls?: readonly DeepSeekToolCall[]
  providerItems?: readonly Record<string, unknown>[]
  usage?: unknown
}>

export class DeepSeekModelError extends Error {
  public constructor(
    public readonly kind: "configuration" | "network" | "response" | "schema",
    message: string,
    public readonly rawResponse?: string,
  ) {
    super(message)
  }
}

import { bindPiAuthorModel } from "../pi-author-model.js"

export class DeepSeekAiModelAdapter implements AIModelPort {
  public readonly authorModel
  private readonly clientPromise: Promise<DeepSeekCompletionClient>
  private readonly previousPromptByChain = new Map<string, PromptSnapshot>()
  private readonly contextAppender = new ModelContextAppender()
  public readonly info

  public constructor(
    private readonly config: DeepSeekRuntimeConfig,
    private readonly secrets: SecretProvider,
    private readonly prompts: PromptResourcePort,
    client?: DeepSeekCompletionClient,
  ) {
    this.info = {
      provider: config.provider,
      model: config.model,
      available: true,
      contextWindowTokens: config.contextWindowTokens,
    } as const
    this.authorModel = bindPiAuthorModel(config, () => secrets.getSecret(config.apiKeyRef))
    this.clientPromise = client === undefined ? this.createClient() : Promise.resolve(client)
  }

  private completionThinking(forceThinking = false): Pick<DeepSeekCompletionInput, "thinking" | "reasoningEffort"> {
    // An explicit "none" takes precedence even when a caller requests thinking.
    const enabled = this.config.reasoningEffort !== "none"
      && (forceThinking || this.config.thinkingModeEnabled)
    return enabled
      ? { thinking: { type: "enabled" }, reasoningEffort: this.config.reasoningEffort }
      : { thinking: { type: "disabled" } }
  }

  public async compressContext(input: ContextCompressionInput): Promise<ContextCompressionResult> {
    input.signal?.throwIfAborted()
    const client = await this.clientPromise
    const body = input.texts.map((text, index) => (
      renderRuntimePrompt("provider-auxiliary", "compression-fragment", { index: index + 1, text })
    )).join("\n\n")
    const [fixedRules, ingestion] = await Promise.all([
      this.prompts.loadTurnSystemRules(),
      input.businessStage === "ingestion" ? this.prompts.loadChapterIngestion() : undefined,
    ])
    const messages: DeepSeekMessage[] = [
      { role: "system", content: fixedRules.text },
      ...(ingestion === undefined ? [] : [{ role: "user" as const, content: ingestion.text }]),
      { role: "user", content: renderRuntimePrompt("provider-auxiliary", "compression-system") },
      {
        role: "user",
        content: renderRuntimePrompt("provider-auxiliary", "compression-request", { body }),
      },
    ]
    const startedAt = Date.now()
    const response = await this.completeWithRetry(client, {
      model: this.config.model,
      messages,
      ...this.completionThinking(),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      maxTokens: 4_096,
    })
    const summary = (response.content ?? "").trim()
    if (summary.length === 0) {
      throw new DeepSeekModelError("response", "Context compression returned empty content", response.content ?? undefined)
    }
    const usage = readUsage(response.usage)
    return {
      summary,
      usage: {
        inputTokens: usage.inputTokens,
        lastRequestInputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        latencyMs: Math.max(0, Date.now() - startedAt),
        ...(usage.cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens: usage.cacheHitInputTokens }),
        ...(usage.cacheMissInputTokens === undefined ? {} : { cacheMissInputTokens: usage.cacheMissInputTokens }),
        provider: this.info.provider,
        model: this.info.model,
      },
    }
  }

  public async classifyDiscussTurn(input: DiscussTurnClassificationInput): Promise<DiscussTurnClassification> {
    const { signal, maxModelCalls = 2, message, ...context } = input
    signal?.throwIfAborted()
    const client = await this.clientPromise
    const startedAt = Date.now()
    const instructions = renderRuntimePrompt("provider-auxiliary", "discuss-write-scope")
    const brackets = message.trim().length === 0 ? undefined : await this.prompts.loadUserMessageBrackets?.({
      phase: "synopsis_discuss",
      purpose: "discuss_write_scope",
    })
    const fixedRules = await this.prompts.loadSynopsisDiscussSystemRules()
    const userMessages = bracketUserMessage(message, brackets)
    const attempts = maxModelCalls >= 2 ? 2 : 1
    let inputTokens = 0
    let outputTokens = 0
    let cacheHitInputTokens: number | undefined
    let cacheMissInputTokens: number | undefined
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      signal?.throwIfAborted()
      const response = await this.completeWithRetry(client, {
        model: this.config.model,
        messages: [
          { role: "system", content: fixedRules.text },
          { role: "user", content: instructions + (attempt === 1 ? "" : "\n上一轮未返回完整的写入范围。只输出一个完整 JSON 对象，无写入授权时输出 {}。") },
          { role: "user", content: JSON.stringify(context) },
          ...userMessages.map(({ role, content }) => ({ role, content })),
        ],
        thinking: { type: "disabled" },
        ...(this.config.jsonModeEnabled ? { responseFormat: { type: "json_object" as const } } : {}),
        ...(signal === undefined ? {} : { signal }),
        maxTokens: attempt === 1 ? 512 : 1024,
      })
      signal?.throwIfAborted()
      const usage = readUsage(response.usage)
      inputTokens += usage.inputTokens
      outputTokens += usage.outputTokens
      if (usage.cacheHitInputTokens !== undefined) cacheHitInputTokens = (cacheHitInputTokens ?? 0) + usage.cacheHitInputTokens
      if (usage.cacheMissInputTokens !== undefined) cacheMissInputTokens = (cacheMissInputTokens ?? 0) + usage.cacheMissInputTokens
      const content = (response.content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/giu, "")
      const parsed = parseDiscussScope(content)
      if (parsed.success && response.finishReason !== "length" && response.finishReason !== "max_output_tokens"
        && response.finishReason !== "content_filter") {
        return {
          scope: parsed.data,
          usage: {
            modelCalls: attempt,
            inputTokens,
            outputTokens,
            latencyMs: Math.max(0, Date.now() - startedAt),
            ...(cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens }),
            ...(cacheMissInputTokens === undefined ? {} : { cacheMissInputTokens }),
          },
        }
      }
      runtimeLog("warn", "deepseek-model", "write_scope.invalid_response", {
        attempt, finishReason: response.finishReason, contentCharacters: content.length,
        reasoningCharacters: response.reasoningContent?.length ?? 0,
      })
      if (response.finishReason === "content_filter") break
    }
    throw new Error("写入范围判断失败：模型未返回完整有效的 JSON，本轮尚未开始构思生成。请重试。")
  }

  public async reviewDraftStyle(input: DraftStyleReviewInput): Promise<DraftStyleReviewResult> {
    input.signal?.throwIfAborted()
    const client = await this.clientPromise
    const startedAt = Date.now()
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = input.signal === undefined ? timeout : AbortSignal.any([timeout, input.signal])
    const invalid = () => new Error("模型未返回完整、有效的文风审核结果。")
    const availableSkills = input.readOnly === true || input.loadEditSkills === undefined ? [] : draftStyleEditSkillIds
    const materials = { synopsis: input.synopsis, outline: input.outline, draft: input.draft,
      wordCount: input.wordCount, voiceReferences: input.voiceReferences }
    const messages: DeepSeekMessage[] = [
      { role: "system", content: input.instructions },
      { role: "user", content: JSON.stringify({ ...materials, readOnly: input.readOnly,
        ...(availableSkills.length === 0 ? {} : { availableEditSkills: availableSkills }),
      }) },
    ]
    const usages: ReturnType<typeof readUsage>[] = []
    const completeReview = async () => {
      signal.throwIfAborted()
      const response = await client.complete({
        model: this.config.model,
        messages: [...messages],
        thinking: { type: "disabled" },
        ...(this.config.jsonModeEnabled ? { responseFormat: { type: "json_object" as const } } : {}),
        signal,
        maxTokens: 4_096,
      })
      signal.throwIfAborted()
      if (["length", "max_output_tokens", "content_filter", "refusal"].includes(response.finishReason ?? "")
        || (response.toolCalls?.length ?? 0) > 0) throw invalid()
      usages.push(readUsage(response.usage))
      try {
        return asRecord(JSON.parse((response.content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/giu, "")))
      } catch {
        throw invalid()
      }
    }
    const validIssues = (issues: unknown): issues is string[] => Array.isArray(issues) && issues.length <= 5
      && issues.every((issue: unknown) => typeof issue === "string" && issue.trim().length > 0 && issue.length <= 200)
    let value = await completeReview()
    if (value.loadSkills !== undefined) {
      const { loadSkills, issues } = value
      if (input.loadEditSkills === undefined || availableSkills.length === 0 || !Array.isArray(loadSkills)
        || loadSkills.length === 0 || loadSkills.length > availableSkills.length
        || !loadSkills.every((id: unknown): id is DraftStyleEditSkillId => availableSkills.some((skillId) => skillId === id))
        || !validIssues(issues) || issues.length === 0 || value.verdict !== undefined || value.ops !== undefined) throw invalid()
      const skillReceipts = await input.loadEditSkills([...new Set(loadSkills)])
      messages.push(
        { role: "assistant", content: JSON.stringify({ loadSkills, issues }) },
        { role: "user", content: JSON.stringify({ skillReceipts, availableEditSkills: [] }) },
      )
      value = await completeReview()
      if (value.loadSkills !== undefined) throw invalid()
    }
    const { verdict, issues, ops = [] } = value
    if ((verdict !== "pass" && verdict !== "revise") || !validIssues(issues)
      || (verdict === "pass" ? issues.length !== 0 : issues.length === 0)) throw invalid()
    if (!Array.isArray(ops) || ops.length > 12 || (verdict === "pass" && ops.length > 0)) throw invalid()
    const replacements = (input.readOnly === true ? [] : ops).map((op) => {
      const { oldText, newText } = asRecord(op)
      if (typeof oldText !== "string" || oldText.trim().length === 0 || typeof newText !== "string") throw invalid()
      return { oldText, newText }
    })
    const totalUsage = (field: "inputTokens" | "outputTokens" | "cacheHitInputTokens" | "cacheMissInputTokens") =>
      usages.reduce<number | undefined>((sum, usage) => {
        const amount = usage[field]
        return amount === undefined ? sum : (sum ?? 0) + amount
      }, undefined)
    const cacheHitInputTokens = totalUsage("cacheHitInputTokens")
    const cacheMissInputTokens = totalUsage("cacheMissInputTokens")
    return {
      verdict,
      issues: issues.map((issue) => issue.replace(/\s+/gu, " ").trim()),
      ops: replacements,
      usage: {
        inputTokens: totalUsage("inputTokens") ?? 0,
        outputTokens: totalUsage("outputTokens") ?? 0,
        ...(cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens }),
        ...(cacheMissInputTokens === undefined ? {} : { cacheMissInputTokens }),
        lastRequestInputTokens: usages.at(-1)?.inputTokens ?? 0,
        modelCalls: usages.length, latencyMs: Math.max(0, Date.now() - startedAt),
      },
    }
  }

  public async execute(request: PhaseRequestEnvelope, options?: ModelExecutionOptions): Promise<PhaseModelExecution> {
    const referenceView = createModelReferenceView(request)
    runtimeLog("debug", "deepseek-model", "execution.started", {
      taskId: request.taskId,
      phase: request.phase,
      envelopeId: request.envelopeId,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      modelReferenceAliasCount: referenceView.aliasCount,
      deadlineRemainingMs: request.remainingBudget.deadlineAtMs - Date.now(),
    })
    const input = asRecord(request.input)
    const workflow = readString(input.workflow)
    const fictionDelivery = workflow !== "query" && isFictionDeliveryPhase(request.phase)
    const textOutput = options?.outputMode === "text"
    const isIngestion = !textOutput && workflow === "revision"
    const ingestion = isIngestion && options?.phasePrompt === undefined
      ? await prepareIngestionPhase(this.prompts, request.phase)
      : undefined
    const [baseRules, phasePrompt, client] = await Promise.all([
      request.phase === "synopsis_discuss"
        ? this.prompts.loadSynopsisDiscussSystemRules({ includeProseRules: options?.includeProseRules === true })
        : this.prompts.loadTurnSystemRules({ phase: request.phase, ...(workflow === undefined ? {} : { workflow }) }),
      options?.phasePrompt ?? ingestion?.prompt ?? this.prompts.loadPhase(request.phase),
      this.clientPromise,
    ])
    const ingestionSkill = isIngestion ? options?.ingestionSkill ?? ingestion?.skill : undefined
    const tool = ingestionSkill === undefined ? undefined : ingestionLoadSkillTool(ingestionSkill)
    const protocolMessage = renderRuntimePrompt("provider-protocol", textOutput ? "text-phase-protocol" : "phase-protocol", {
      version: PROTOCOL_VERSION,
      phase: request.phase,
    })
    const authorMessage = options?.authorMessage === undefined
      ? (input.workflow === "revision" ? undefined : readString(input.userInput))
      : options.authorMessage ?? undefined
    const currentAuthor = authorMessage?.length ? authorMessage : undefined
    const brackets = currentAuthor === undefined ? undefined : await this.prompts.loadUserMessageBrackets?.({
      phase: request.phase,
      ...(typeof input.workflow === "string" ? { workflow: input.workflow } : {}),
    })
    const activePresentationIds = new Set(Array.isArray(input.activePresentationReadIds) ? input.activePresentationReadIds : [])
    const workDescriptionRules = new Map<string, string>()
    const projectedPresentation = new Map<string, string>()
    const writingDraft = request.phase === "draft" && workflow !== "query"
    const selectedProsePath = normalizeWorkspaceRelativePath(readString(asRecord(input.presentation).proseStyleRulePath) ?? "") || DEFAULT_PROSE_STYLE_RULE_PATH
    let selectedProsePrompt = ""
    if (writingDraft && Array.isArray(input.readEvidence)) {
      for (const value of input.readEvidence) {
        const row = asRecord(value)
        if (row.ownerKind !== "workspace:presentation" || row.visibility !== "committed" || typeof row.readId !== "string"
          || typeof row.ownerId !== "string" || typeof row.semanticText !== "string") continue
        const active = activePresentationIds.has(row.readId)
          || (Array.isArray(row.readIdAliases) && row.readIdAliases.some(id => activePresentationIds.has(id)))
        if (isWorkDescriptionRulePath(row.ownerId)) {
          if (active) workDescriptionRules.set(row.ownerId, referenceView.toModelText(row.semanticText))
          projectedPresentation.set(referenceView.toModelText(row.readId), active
            ? WORK_DESCRIPTION_SYSTEM_REFERENCE : OTHER_WORK_DESCRIPTION_REFERENCE)
        } else if (isProseStyleRulePath(row.ownerId)) {
          const selected = active && row.ownerId === selectedProsePath
          if (selected && !selectedProsePrompt) {
            selectedProsePrompt = formatSelectedProseStyleSystemPrompt(row.ownerId, referenceView.toModelText(row.semanticText))
          }
          projectedPresentation.set(referenceView.toModelText(row.readId), selected
            ? SELECTED_PROSE_SYSTEM_REFERENCE : OTHER_PROSE_REFERENCE)
        } else if (isWritingDescriptionBaselinePath(row.ownerId)) {
          projectedPresentation.set(referenceView.toModelText(row.readId), BASELINE_SYSTEM_REFERENCE)
        }
      }
    }
    const workDescriptionPrompt = formatWorkDescriptionSystemPrompt(workDescriptionRules)
    const modelRequest = this.contextAppender.createDelta(request, referenceView.request, options?.contextMessages ?? [], currentAuthor,
      projectedPresentation.size === 0 ? undefined : evidence => {
        const row = asRecord(evidence)
        const replacement = typeof row.readId === "string" ? projectedPresentation.get(row.readId) : undefined
        return replacement === undefined ? evidence : { ...row, semanticText: replacement }
      })
    const modelRequestText = this.contextAppender.formatDelta(modelRequest)
    const outputContractPrefix = textOutput ? undefined : buildOutputContractPrefix(request)
    const outputReminder = textOutput
      ? "按本轮阶段提示使用普通文本及指定标签。需要资料时，使用当前提供的原生读取工具。"
      : buildOutputReminder(request, referenceView, fictionDelivery)
    const scope = { taskId: request.taskId, turnId: request.turnId, phase: request.phase }
    const authorMessages = currentAuthor === undefined ? [] : bracketUserMessage(currentAuthor, brackets)
    // 工具续轮沿用原位置的作者消息，不把它追加为回执后的新命令。
    const priorAuthor = textOutput && request.phase === "synopsis_discuss" && currentAuthor !== undefined
      ? options?.contextMessages?.find((m) => m.turnId === request.turnId && m.role === "user"
        && m.kind === "author_message" && m.content === currentAuthor) : undefined
    const requestMessages = [
      { kind: "phase_request", content: modelRequestText },
      ...(priorAuthor === undefined ? authorMessages : []),
      { kind: "phase_instruction", content: phasePrompt.text },
      { kind: "phase_protocol", content: protocolMessage },
      ...(outputContractPrefix === undefined ? [] : [{ kind: "phase_protocol" as const, content: outputContractPrefix }]),
      { kind: "phase_request", content: outputReminder },
    ] as const
    const exchange = requestMessages.map(({ kind, content }) => ({ ...scope, role: "user" as const, kind, content })) satisfies ModelContextMessageDraft[]
    const messages: DeepSeekMessage[] = [
      { role: "system", content: [baseRules.text, selectedProsePrompt, workDescriptionPrompt].filter(Boolean).join("\n\n") },
      ...normalizeContextMessages(options?.contextMessages ?? [], request.turnId, currentAuthor !== undefined,
        priorAuthor === undefined ? undefined : { messageId: priorAuthor.messageId, brackets }, writingDraft),
      ...exchange.map(({ role, content }) => ({ role, content })),
    ]
    if (ingestionSkill?.receipt !== undefined) {
      messages.push({ role: "user", content: renderRuntimePrompt("provider-protocol", "ingestion-skill-result", {
        receipt: JSON.stringify(ingestionSkill.receipt),
      }) })
    }
    const promptSnapshot = createPromptSnapshot(request.phase, messages)
    const continuityKey = options?.contextChainId ?? request.taskId
    const previousPrompt = this.previousPromptByChain.get(continuityKey)
    const promptContinuity = comparePromptSnapshots(previousPrompt, promptSnapshot)
    this.previousPromptByChain.set(continuityKey, promptSnapshot)
    runtimeLog("debug", "deepseek-model", "completion.prompt_profiled", {
      taskId: request.taskId,
      phase: request.phase,
      envelopeId: request.envelopeId,
      totalCharacters: promptSnapshot.serialized.length,
      messages: profileMessages(messages),
      modelRequestSections: profileModelRequestSections(modelRequest, referenceView.request),
      outputReminderCharacters: outputReminder.length,
      ...promptContinuity,
    })
    let lastError: unknown
    let totalInputTokens = 0
    let lastRequestInputTokens: number | undefined
    let totalOutputTokens = 0
    let cacheHitInputTokens = 0
    let cacheMissInputTokens = 0
    let hasCacheHit = false
    let hasCacheMiss = false
    let lastRawResponse: string | undefined
    const startedAt = Date.now()
    let citationRepairUsed = false
    let graphReferenceRepairUsed = false
    const schemaRepairs: string[] = []

    let modelCalls = 0
    let skillRoundUsed = ingestionSkill?.receipt !== undefined
    let repairAttempt = 0
    let awaitingSkillContinuation = false
    while (repairAttempt <= this.config.maxSchemaRepairAttempts + 1) {
      options?.signal?.throwIfAborted()
      if (modelCalls >= request.remainingBudget.remainingCalls
        || Date.now() >= request.remainingBudget.deadlineAtMs
        || Date.now() >= (request.remainingBudget.modelRequestDeadlineAtMs ?? Infinity)) {
        lastError ??= new Error("Model execution budget exhausted before a valid phase result was received")
        break
      }
      if (repairAttempt > 0 && !awaitingSkillContinuation) options?.onSchemaRepair?.()
      awaitingSkillContinuation = false
      const canOfferSkill = tool !== undefined && !skillRoundUsed
        && modelCalls + 1 < request.remainingBudget.remainingCalls
      const hasNativeSkillResult = messages.some((message) => message.role === "tool")
      const requestStartedAtMs = Date.now()
      const timeoutMs = Math.min(
        this.config.timeoutMs,
        request.remainingBudget.modelRequestDeadlineAtMs === undefined
          ? Number.MAX_SAFE_INTEGER
          : Math.max(1, request.remainingBudget.modelRequestDeadlineAtMs - Date.now()),
        Math.max(1, request.remainingBudget.deadlineAtMs - Date.now()),
      )
      const thinking = this.completionThinking(options?.forceThinking)
      const completionInput: DeepSeekCompletionInput = {
        model: this.config.model,
        messages,
        ...(!textOutput && this.config.jsonModeEnabled ? { responseFormat: { type: "json_object" as const } } : {}),
        signal: mergeExecutionSignals(options?.signal, AbortSignal.timeout(timeoutMs)),
        ...thinking,
        ...(options?.onPartial === undefined ? {} : { onPartial: options.onPartial }),
        ...(textOutput ? { tools: options?.discussToolNames === undefined
          ? DISCUSS_PROVIDER_TOOLS.filter(({ function: tool }) => !["read_file", "write_file", "edit_file"].includes(tool.name))
          : DISCUSS_PROVIDER_TOOLS.filter(({ function: tool }) => options.discussToolNames!.includes(tool.name)) } : {}),
        ...(canOfferSkill ? { tools: [tool] } : hasNativeSkillResult ? { tools: [tool], toolChoice: "none" as const } : {}),
      }
      runtimeLog("debug", "deepseek-model", "completion.requested", {
        taskId: request.taskId,
        phase: request.phase,
        envelopeId: request.envelopeId,
        repairAttempt: repairAttempt + 1,
        messageCount: messages.length,
        messageCharacters: messages.reduce((total, message) => total + message.content.length, 0),
        timeoutMs,
        thinkingEnabled: thinking.thinking?.type === "enabled",
        reasoningEffort: thinking.reasoningEffort,
        jsonModeEnabled: this.config.jsonModeEnabled,
        streaming: options?.onPartial !== undefined,
        maxTokens: completionInput.maxTokens,
      })
      const response = await this.completeWithRetry(client, completionInput)
      modelCalls += 1
      const usage = readUsage(response.usage)
      if (request.phase === "synopsis_discuss" && response.usage != null) {
        runtimeLog("info", "deepseek-model", "completion.usage", {
          model: this.config.model,
          taskId: request.taskId,
          turnId: request.turnId,
          envelopeId: request.envelopeId,
          repairAttempt: repairAttempt + 1,
          responseId: response.responseId,
          inputTokens: usage.inputTokens,
          cacheHitInputTokens: usage.cacheHitInputTokens,
          cacheMissInputTokens: usage.cacheMissInputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens,
        })
      }
      runtimeLog("debug", "deepseek-model", "completion.received", {
        taskId: request.taskId,
        phase: request.phase,
        envelopeId: request.envelopeId,
        repairAttempt: repairAttempt + 1,
        elapsedMs: Date.now() - requestStartedAtMs,
        contentCharacters: response.content?.length ?? 0,
        reasoningCharacters: response.reasoningContent?.length ?? 0,
        contentState: response.content === null ? "null" : response.content.trim().length === 0 ? "empty" : "present",
        finishReason: response.finishReason,
        responseId: response.responseId,
        messageFieldNames: response.messageFieldNames,
        ...((response.content === null || response.content.trim().length === 0) && response.reasoningContent
          ? { emptyContentReasoningTail: response.reasoningContent.slice(-2_000) }
          : {}),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningTokens,
        estimatedContentTokens: Math.max(0, usage.outputTokens - (usage.reasoningTokens ?? 0)),
        completionTokenDetailKeys: usage.completionTokenDetailKeys,
        cacheHitInputTokens: usage.cacheHitInputTokens,
        cacheMissInputTokens: usage.cacheMissInputTokens,
        cacheHitRate: ratio(usage.cacheHitInputTokens, usage.inputTokens),
        reasoningTokenRate: ratio(usage.reasoningTokens, usage.outputTokens),
        inputCharacterRatio: usage.inputTokens === 0
          ? undefined
          : promptSnapshot.serialized.length / usage.inputTokens,
      })
      if (response.finishReason === "length") {
        runtimeLog("warn", "deepseek-model", "completion.output_truncated", {
          taskId: request.taskId,
          phase: request.phase,
          envelopeId: request.envelopeId,
          repairAttempt: repairAttempt + 1,
          maxTokens: completionInput.maxTokens,
          contentCharacters: response.content?.length ?? 0,
          reasoningCharacters: response.reasoningContent?.length ?? 0,
          estimatedContentTokens: Math.max(0, usage.outputTokens - (usage.reasoningTokens ?? 0)),
          contentPrefix: response.content?.slice(0, 1_000) ?? "",
          contentSuffix: response.content?.slice(-1_000) ?? "",
        })
      }
      totalInputTokens += usage.inputTokens
      if (response.usage !== undefined && response.usage !== null) lastRequestInputTokens = usage.inputTokens
      totalOutputTokens += usage.outputTokens
      if (usage.cacheHitInputTokens !== undefined) {
        cacheHitInputTokens += usage.cacheHitInputTokens
        hasCacheHit = true
      }
      if (usage.cacheMissInputTokens !== undefined) {
        cacheMissInputTokens += usage.cacheMissInputTokens
        hasCacheMiss = true
      }
      const reasoningContent = nonEmptyReasoning(response.reasoningContent)
      const providerReasoning = reasoningContent === undefined ? {} : {
        reasoningContent,
        reasoningKind: response.reasoningKind
          ?? (this.config.apiProtocol === "openai_responses" ? "provider_summary" : "provider_reasoning"),
      } as const
      try {
        if (textOutput) {
          const raw = (response.content ?? "").trim()
          if (/^(?:```(?:json)?\s*)?\{\s*"(?:outcome|artifact|requestedReads|assistantMessage)"\s*:/iu.test(raw)) {
            throw new Error("讨论响应必须使用纯文本或约定标签，本次响应不会写入。")
          }
          const toolCalls = response.toolCalls ?? []
          const toolCall = toolCalls[0]
          if (response.finishReason === "length" || response.finishReason === "content_filter") {
            // Partial native tool JSON should repair into smaller write_draft chunks, not hard-stop.
            if (toolCall !== undefined && toolCall.name !== "request_read") {
              throw new SyntaxError(
                `工具调用在输出截断前未完成（finishReason=${response.finishReason}）。请改用更短的 write_draft mode=chunk 分块续传。`,
              )
            }
            throw new Error("讨论输出未完整结束，本次响应不会写入。")
          }
          const readCalls = toolCalls.filter((call) => call.name === "request_read")
          if (readCalls.length > 0 && readCalls.length !== toolCalls.length) {
            throw new Error("request_read cannot be combined with other tools in one response")
          }
          const toolArgs = toolCall === undefined || readCalls.length > 0
            ? undefined
            : parseDiscussNativeToolCall(toolCall.name, toolCall.arguments)
          const readMessage = raw || "正在读取资料。"
          if (raw.length === 0 && toolCall === undefined) throw new Error("Pure-text compose response was empty")
          const textResult = readCalls.length > 0
            ? phaseResultEnvelopeSchema.parse({
                ...assembleModelPhaseResult(
                  referenceView.restore(parseModelPhaseResult({
                    outcome: "request_read",
                    requestedReads: readCalls.flatMap((call) => parseNativeReadArguments(call.arguments)),
                    reason: "Native request_read tool requested additional evidence.",
                    selfReview: "The host will execute the requested reads before the next phase turn.",
                  }, request.phase)),
                  request,
                ),
                artifact: { assistantMessage: readMessage, finalSelfReview: "已请求补充资料，等待宿主读取。" },
              })
            : phaseResultEnvelopeSchema.parse({
                schemaVersion: request.schemaVersion,
                envelopeId: request.envelopeId,
                contextId: request.contextId,
                phase: request.phase,
                outcome: "continue",
                artifact: toolCall === undefined
                  ? { assistantMessage: raw }
                  : {
                      assistantMessage: raw.length === 0 ? "正在调用工具。" : raw,
                      finalSelfReview: "等待宿主校验并处理工具请求。",
                      toolRequest: {
                        name: toolCall.name,
                        action: toolArgs?.action ?? "invoke",
                        ...(toolArgs?.arguments === undefined ? {} : { arguments: toolArgs.arguments }),
                      },
                    },
                requestedReads: [],
                citedReadIds: [...request.committedReadIds],
                producedArtifactIds: [],
                decisionRecordIds: [],
                unresolvedDependencies: [],
                reason: "Pure-text compose response",
                selfReview: "Chapter writes are delivered via write_synopsis / write_outline / write_draft tools; leftover compose tags are ordinary prose.",
              })
          return {
            result: textResult,
            contextExchange: {
              requestMessages: exchange,
              responseMessage: {
                role: "assistant",
                kind: "phase_response",
                taskId: request.taskId,
                turnId: request.turnId,
                phase: request.phase,
                // 这里只记请求，模型的伴随文本留在 artifact；执行结果由宿主回执给出。
                content: toolCall === undefined ? raw : JSON.stringify({
                  toolRequests: (readCalls.length > 0 ? readCalls : [toolCall]).map((call) => ({
                    id: call.id, name: call.name, action: toolArgs?.action ?? "invoke",
                  })),
                }),
              },
            },
            usage: {
              modelCalls,
              inputTokens: totalInputTokens,
              ...(lastRequestInputTokens === undefined ? {} : { lastRequestInputTokens }),
              outputTokens: totalOutputTokens,
              latencyMs: Math.max(0, Date.now() - startedAt),
              ...(hasCacheHit ? { cacheHitInputTokens } : {}),
              ...(hasCacheMiss ? { cacheMissInputTokens } : {}),
              provider: "deepseek",
              model: this.config.model,
              ...providerReasoning,
            },
          }
        }
        if (response.finishReason === "length" || response.finishReason === "content_filter") {
          throw new SyntaxError("Provider stopped before completing a bounded phase result")
        }
        if (response.toolCalls?.length) {
          if (!canOfferSkill || ingestionSkill === undefined) throw new Error("No native tool is available for this phase result")
          const calls = response.toolCalls.map((call, index) => ({ ...call, id: call.id ?? `ingestion_skill_${index}` }))
          const results: DeepSeekMessage[] = []
          for (const call of calls) {
            const receipt = await executeIngestionSkill(ingestionSkill, call, options?.signal)
            results.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(receipt) })
          }
          messages.push({
            role: "assistant",
            content: response.content ?? "",
            toolCalls: calls,
            ...(reasoningContent === undefined ? {} : { reasoningContent }),
            ...(response.providerItems === undefined ? {} : { providerItems: response.providerItems }),
          }, ...results)
          skillRoundUsed = true
          awaitingSkillContinuation = true
          continue
        }
        const selectedOutput = selectModelOutput(response, request.phase)
        lastRawResponse = selectedOutput.raw
        if (selectedOutput.source === "reasoning") {
          runtimeLog("warn", "deepseek-model", "completion.reasoning_fallback_accepted", {
            taskId: request.taskId,
            phase: request.phase,
            envelopeId: request.envelopeId,
            repairAttempt: repairAttempt + 1,
            jsonCharacters: selectedOutput.raw.length,
          })
        }
        const modelResult = selectedOutput.modelResult
        const result = assembleModelPhaseResult(referenceView.restore(modelResult), request)
        if (result.outcome === "request_read") {
          if (request.phase === "revision_review") {
            throw new Error(renderRuntimePrompt("provider-repair", "revision-review-no-reads"))
          }
          if (result.requestedReads.length === 0) {
            throw new Error(renderRuntimePrompt("provider-repair", "missing-phase-artifact", {
              phase: request.phase,
            }))
          }
        } else if (result.artifact === undefined) {
          throw new Error(renderRuntimePrompt("provider-repair", "missing-phase-artifact", {
            phase: request.phase,
          }))
        }
        const delivery = inspectPhaseFictionDelivery(request.phase, result.artifact, result.outcome)
        if (!delivery.ok) {
          runtimeLog("warn", "deepseek-model", "fiction.delivery.rejected", {
            taskId: request.taskId,
            phase: request.phase,
            envelopeId: request.envelopeId,
            repairAttempt: repairAttempt + 1,
            verdict: delivery.verdict,
            matched: delivery.matched,
          })
          throw new FictionDeliveryError(delivery)
        }
        if (request.phase === "draft" && result.outcome !== "request_read") {
          const presentation = asRecord(asRecord(request.input).presentation)
          const minimum = presentation.minimumWordCount
          const maximum = presentation.maximumWordCount
          if (typeof minimum === "number" && typeof maximum === "number") {
            const { contentMarkdown } = internalDraftArtifactSchema.parse(result.artifact)
            const count = contentMarkdown.replace(/^\s*#\s+[^\n]+\n/u, "").replace(/\s+/gu, "").length
            if (count < minimum || count > maximum) {
              throw new Error(renderRuntimePrompt("provider-repair", "draft-word-count", { count, minimum, maximum }))
            }
          }
        }
        runtimeLog("debug", "deepseek-model", "execution.completed", {
          taskId: request.taskId,
          phase: request.phase,
          envelopeId: request.envelopeId,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          repairAttempts: repairAttempt,
          outcome: result.outcome,
          requestedReadCount: result.requestedReads.length,
          citedReadCount: result.citedReadIds.length,
        })
        return {
          result,
          ...(schemaRepairs.length === 0 ? {} : { schemaRepairs }),
          contextExchange: {
            requestMessages: exchange,
            responseMessage: {
              role: "assistant",
              kind: "phase_response",
              taskId: request.taskId,
              turnId: request.turnId,
              phase: request.phase,
              content: selectedOutput.raw,
            },
          },
          usage: {
            modelCalls,
            inputTokens: totalInputTokens,
            ...(lastRequestInputTokens === undefined ? {} : { lastRequestInputTokens }),
            outputTokens: totalOutputTokens,
            latencyMs: Math.max(0, Date.now() - startedAt),
            ...(hasCacheHit ? { cacheHitInputTokens } : {}),
            ...(hasCacheMiss ? { cacheMissInputTokens } : {}),
            provider: "deepseek",
            model: this.config.model,
            ...providerReasoning,
          },
        }
      } catch (error) {
        lastError = error
        const dedicatedCitationRepair = repairAttempt >= this.config.maxSchemaRepairAttempts
          && request.phase === "synopsis_discuss" && error instanceof UnreadableCitationError && !citationRepairUsed
        const dedicatedGraphReferenceRepair = repairAttempt >= this.config.maxSchemaRepairAttempts
          && isGraphReferenceValidationError(error) && !graphReferenceRepairUsed
        const toolJsonBroken = isDiscussToolJsonSyntaxError(error)
        const textToolJsonRepair = textOutput && toolJsonBroken
          && repairAttempt < this.config.maxSchemaRepairAttempts
        const canRepair = (
          (!textOutput && (repairAttempt < this.config.maxSchemaRepairAttempts
            || dedicatedCitationRepair
            || dedicatedGraphReferenceRepair))
          || textToolJsonRepair
        )
          && modelCalls < request.remainingBudget.remainingCalls
          && Date.now() < request.remainingBudget.deadlineAtMs
          && Date.now() < (request.remainingBudget.modelRequestDeadlineAtMs ?? Infinity)
          && options?.signal?.aborted !== true
        runtimeLog(canRepair ? "warn" : "error", "deepseek-model", "response.validation_failed", {
          taskId: request.taskId,
          phase: request.phase,
          envelopeId: request.envelopeId,
          repairAttempt: repairAttempt + 1,
          maxSchemaRepairAttempts: this.config.maxSchemaRepairAttempts,
          error: errorDetails(error),
        })
        options?.signal?.throwIfAborted()
        if (!canRepair) break
        schemaRepairs.push(formatValidationError(error).replace(/\s+/g, " ").slice(0, 500))
        if (dedicatedCitationRepair) citationRepairUsed = true
        if (dedicatedGraphReferenceRepair) graphReferenceRepairUsed = true
        const validationText = formatValidationError(error)
        const modelValidationText = referenceView.toModelText(validationText)
        const repairReason = fictionDelivery && error instanceof FictionDeliveryError
          ? "fiction-delivery-failure"
          : toolJsonBroken
            ? "truncated-tool-arguments"
            : error instanceof SyntaxError
              ? "incomplete-response"
              : validationText.includes("toolRequest 不可与")
                ? "exclusive-tool-request"
                : isGraphReferenceValidationError(error)
                  ? "invalid-graph-reference"
                  : "validation-failure"
        const repairMessage = {
          role: "user" as const,
          content: [
            renderRuntimePrompt("provider-repair", repairReason),
            renderRuntimePrompt("provider-repair", "validation-error", { error: modelValidationText }),
            textToolJsonRepair
              ? renderRuntimePrompt("provider-repair", "write-draft-chunk-hint")
              : buildRepairReminder(request, error, modelValidationText, referenceView, fictionDelivery),
          ].join("\n"),
        }
        messages.push(repairMessage)
        repairAttempt += 1
      }
    }
    runtimeLog("error", "deepseek-model", "execution.failed", {
      taskId: request.taskId,
      phase: request.phase,
      envelopeId: request.envelopeId,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      error: errorDetails(lastError),
    })
    throw new DeepSeekModelError(
      "schema",
      `DeepSeek response could not satisfy the phase contract: ${formatError(lastError)}`,
      lastRawResponse,
    )
  }

  private async createClient(): Promise<DeepSeekCompletionClient> {
    const apiKey = await this.secrets.getSecret(this.config.apiKeyRef)
    if (apiKey.trim().length === 0) {
      throw new DeepSeekModelError("configuration", "DeepSeek API key is empty")
    }
    const dispatcher = this.config.proxyUrl === undefined ? undefined : new ProxyAgent(this.config.proxyUrl)
    const clientOptions = {
      apiKey,
      baseURL: this.config.baseUrl,
      timeout: this.config.timeoutMs,
      maxRetries: 0,
      defaultHeaders: { "User-Agent": OPENAI_COMPATIBLE_USER_AGENT },
      ...(dispatcher === undefined ? {} : { fetchOptions: { dispatcher } }),
    } as unknown as ConstructorParameters<typeof OpenAI>[0]
    const client = new OpenAI(clientOptions)
    return {
      complete: async (input) => {
        if (this.config.apiProtocol === "openai_responses") {
          // Same discuss tool surface as Chat Completions — do not filter to request_read only.
          const responseTools = toOpenAiResponsesTools(input.tools)
          const offeredNames = new Set(responseTools.map((tool) => tool.name))
          const body = {
            model: input.model,
            input: toOpenAiResponsesInput(input.messages),
            ...(input.responseFormat === undefined ? {} : { text: { format: input.responseFormat } }),
            ...(input.maxTokens === undefined ? {} : { max_output_tokens: input.maxTokens }),
            ...(input.thinking?.type === "enabled"
              ? { reasoning: { effort: input.reasoningEffort, summary: "detailed" as const } }
              : input.thinking?.type === "disabled"
                ? { reasoning: { effort: "none" as const } }
                : {}),
            ...(responseTools.length === 0 ? {} : { tools: responseTools, tool_choice: input.toolChoice ?? "auto" }),
          } as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming
          const requestOptions = input.signal === undefined ? undefined : { signal: input.signal }
          if (input.onPartial !== undefined) {
            const stream = await client.responses.create({ ...body, stream: true }, requestOptions)
            const eventCounts = new Map<string, number>()
            for await (const event of stream) {
              eventCounts.set(event.type, (eventCounts.get(event.type) ?? 0) + 1)
              if (event.type === "response.output_text.delta") {
                input.onPartial({ contentDelta: event.delta })
              } else if (event.type === "response.reasoning_summary_text.delta") {
                input.onPartial({ reasoningDelta: event.delta })
              } else if (String(event.type) === "response.reasoning_text.delta") {
                // DeepSeek sends raw reasoning using an extension absent from the OpenAI SDK union.
                const delta = asRecord(event).delta
                if (typeof delta === "string" && delta.length > 0) input.onPartial({ reasoningDelta: delta })
              } else if (event.type === "response.completed") {
                // The terminal response includes the fully assembled function arguments for every output item.
                runtimeLog("debug", "deepseek-model", "responses.stream_events", { eventCounts: Object.fromEntries(eventCounts) })
                return readResponsesCompletion(event.response, offeredNames)
              } else if (event.type === "error" || event.type === "response.failed" || event.type === "response.incomplete") {
                throw new Error(`OpenAI Responses stream ended with ${event.type}`)
              }
            }
            throw new Error("OpenAI Responses stream closed without a completed response")
          }
          const response = await client.responses.create(body, requestOptions)
          return readResponsesCompletion(response, offeredNames)
        }
        // Node OpenAI SDK has no Python-style extra_body; DeepSeek expects `thinking` at the top level.
        const requestBody = {
          model: input.model,
          messages: input.messages.map(toChatCompletionMessage),
          ...(input.responseFormat === undefined ? {} : { response_format: input.responseFormat }),
          ...(input.maxTokens === undefined ? {} : { max_tokens: input.maxTokens }),
          ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
          ...(input.reasoningEffort === undefined ? {} : { reasoning_effort: input.reasoningEffort }),
          ...(input.tools === undefined ? {} : { tools: [...input.tools], tool_choice: input.toolChoice ?? "auto" }),
        }
        if (input.onPartial !== undefined) {
          const stream = await client.chat.completions.create(
            {
              ...requestBody,
              stream: true,
              stream_options: { include_usage: true },
            } as Parameters<typeof client.chat.completions.create>[0],
            input.signal === undefined ? undefined : { signal: input.signal },
          ) as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
          let content = ""
          let reasoningContent = ""
          let finishReason: string | null | undefined
          let responseId: string | undefined
          let usage: unknown
          const toolCalls = new Map<number, DeepSeekToolCall>()
          for await (const chunk of stream) {
            const chunkRecord = asRecord(chunk)
            if (responseId === undefined) responseId = readString(chunkRecord.id)
            if (chunkRecord.usage !== undefined) usage = chunkRecord.usage
            const choice = asRecord(Array.isArray(chunkRecord.choices) ? chunkRecord.choices[0] : undefined)
            const delta = asRecord(choice?.delta)
            const reasoningDelta = readString(delta?.reasoning_content)
            const contentDelta = typeof delta?.content === "string" ? delta.content : undefined
            if (reasoningDelta !== undefined && reasoningDelta.length > 0) {
              reasoningContent += reasoningDelta
              input.onPartial({ reasoningDelta })
            }
            if (contentDelta !== undefined && contentDelta.length > 0) {
              content += contentDelta
              input.onPartial({ contentDelta })
            }
            if (Array.isArray(delta?.tool_calls)) {
              for (const raw of delta.tool_calls as readonly unknown[]) {
                const call = asRecord(raw)
                const fn = asRecord(call.function)
                const index = typeof call.index === "number" ? call.index : 0
                const current = toolCalls.get(index)
                toolCalls.set(index, {
                  ...((readString(call.id) ?? current?.id) === undefined ? {} : { id: (readString(call.id) ?? current?.id)! }),
                  name: (current?.name ?? "") + (readString(fn.name) ?? ""),
                  arguments: (current?.arguments ?? "") + (readString(fn.arguments) ?? ""),
                })
              }
            }
            const chunkFinish = readString(choice?.finish_reason)
            if (chunkFinish !== undefined) finishReason = chunkFinish
          }
          return {
            content: content.length === 0 ? null : content,
            finishReason: finishReason ?? null,
            ...(responseId === undefined ? {} : { responseId }),
            messageFieldNames: ["content", "reasoning_content"],
            ...(toolCalls.size === 0 ? {} : {
              toolCalls: [...toolCalls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call),
            }),
            ...(reasoningContent.length === 0
              ? {}
              : { reasoningContent, reasoningKind: "provider_reasoning" as const }),
            ...(usage === undefined ? {} : { usage }),
          }
        }
        const response = await client.chat.completions.create(
          requestBody as Parameters<typeof client.chat.completions.create>[0],
          input.signal === undefined ? undefined : { signal: input.signal },
        ) as OpenAI.Chat.Completions.ChatCompletion
        const message = asRecord(response.choices[0]?.message)
        const reasoningContent = nonEmptyReasoning(readString(message.reasoning_content))
        const toolCalls = response.choices[0]?.message.tool_calls?.flatMap((call) => (
          call.type === "function" ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments }] : []
        ))
        return {
          content: response.choices[0]?.message.content ?? null,
          ...(toolCalls === undefined || toolCalls.length === 0 ? {} : { toolCalls }),
          finishReason: response.choices[0]?.finish_reason ?? null,
          responseId: response.id,
          messageFieldNames: Object.keys(message),
          ...(reasoningContent === undefined ? {} : { reasoningContent, reasoningKind: "provider_reasoning" as const }),
          usage: response.usage,
        }
      },
    }
  }

  private async completeWithRetry(
    client: DeepSeekCompletionClient,
    input: DeepSeekCompletionInput,
  ): Promise<DeepSeekCompletionResponse> {
    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        return await client.complete(input)
      } catch (error) {
        runtimeLog(input.signal?.aborted || attempt >= this.config.maxAttempts || !isRetryable(error) ? "error" : "warn", "deepseek-model", "completion.attempt_failed", {
          model: input.model,
          attempt,
          maxAttempts: this.config.maxAttempts,
          aborted: input.signal?.aborted ?? false,
          retryable: isRetryable(error),
          error: errorDetails(error),
        })
        if (input.signal?.aborted || attempt >= this.config.maxAttempts || !isRetryable(error)) {
          throw new DeepSeekModelError("network", `DeepSeek request failed: ${formatError(error)}`)
        }
      }
    }
  }
}

function ingestionLoadSkillTool(skill: IngestionSkillSession) {
  return {
    type: "function",
    function: {
      name: "load_skill",
      description: renderRuntimePrompt("provider-protocol", "ingestion-skill-tool"),
      parameters: {
        type: "object",
        properties: { skillId: { type: "string", enum: [skill.id] } },
        required: ["skillId"],
        additionalProperties: false,
      },
    },
  }
}

async function executeIngestionSkill(skill: IngestionSkillSession, call: DeepSeekToolCall, signal?: AbortSignal) {
  signal?.throwIfAborted()
  let args: Record<string, unknown>
  try {
    args = asRecord(JSON.parse(call.arguments))
  } catch {
    return { status: "error", code: "invalid_skill_arguments", skillId: skill.id, message: "参数需要是 JSON 对象。" }
  }
  if (call.name !== "load_skill" || args.skillId !== skill.id || Object.keys(args).length !== 1) {
    return { status: "error", code: "skill_not_available", skillId: skill.id, message: "只可加载当前子阶段提供的 Skill。" }
  }
  if (skill.receipt !== undefined) return { status: "skill_already_loaded", skillId: skill.id }
  try {
    const loaded = await skill.load()
    signal?.throwIfAborted()
    if (loaded.skillId !== skill.id || !loaded.includeReferences || loaded.text.trim().length === 0) {
      throw new Error("Missing ingestion skill body or references")
    }
    const receipt = { status: "skill_loaded" as const, skillId: skill.id, digest: loaded.digest, text: loaded.text }
    skill.receipt = receipt
    return receipt
  } catch (error) {
    signal?.throwIfAborted()
    runtimeLog("warn", "deepseek-model", "ingestion.skill_load_failed", { skillId: skill.id, error: errorDetails(error) })
    return { status: "error", code: "skill_load_failed", skillId: skill.id, message: "暂无法读取 Skill。请根据当前输入和输出契约完成本阶段。" }
  }
}

function parseNativeReadArguments(raw: string): readonly unknown[] {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error("request_read arguments must be valid JSON", { cause: error })
  }
  const args = asRecord(value)
  if (Object.keys(args).length !== 1 || !Array.isArray(args.reads) || args.reads.length === 0) {
    throw new Error("request_read arguments must contain only a non-empty reads array")
  }
  return args.reads
}

function toChatCompletionMessage(message: DeepSeekMessage) {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content }
  if (message.toolCalls === undefined) return { role: message.role, content: message.content }
  return {
    role: "assistant",
    content: message.content || null,
    ...(message.reasoningContent === undefined ? {} : { reasoning_content: message.reasoningContent }),
    tool_calls: message.toolCalls.map(({ id, name, arguments: args }) => ({
      id, type: "function", function: { name, arguments: args },
    })),
  }
}

function toOpenAiResponsesInput(messages: readonly DeepSeekMessage[]): Record<string, unknown>[] {
  return messages.flatMap((message): Record<string, unknown>[] => {
    if (message.role === "tool") {
      return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }]
    }
    if (message.providerItems !== undefined) return [...message.providerItems]
    if (message.toolCalls === undefined) return [{ role: message.role, content: message.content }]
    return message.toolCalls.map(({ id, name, arguments: args }) => ({ type: "function_call", call_id: id, name, arguments: args }))
  })
}

function toOpenAiResponsesTools(tools: DeepSeekCompletionInput["tools"]): Array<{
  type: "function"
  name: string
  description?: string
  parameters?: unknown
  strict: false
}> {
  if (tools === undefined) return []
  return tools.flatMap((tool) => {
    const definition = asRecord(asRecord(tool).function)
    const name = readString(definition.name)
    if (name === undefined) return []
    return [{
      type: "function" as const,
      name,
      ...(typeof definition.description === "string" ? { description: definition.description } : {}),
      ...(definition.parameters === undefined ? {} : { parameters: definition.parameters }),
      strict: false as const,
    }]
  })
}

function readResponsesCompletion(
  value: unknown,
  offeredToolNames: ReadonlySet<string>,
): DeepSeekCompletionResponse {
  const response = asRecord(value)
  const output = Array.isArray(response.output) ? response.output.map(asRecord) : []
  const status = readString(response.status)
  const incompleteReason = readString(asRecord(response.incomplete_details).reason)
  const finishReason = incompleteReason ?? status
  const responseId = readString(response.id)
  const reasoningContent = nonEmptyReasoning(readResponsesReasoning(output))
  const usage = normalizeResponsesUsage(response.usage)
  const toolCalls = offeredToolNames.size > 0 || output.some((item) => item.type === "function_call")
    ? output.flatMap((item) => {
      if (item.type !== "function_call") return []
      const name = readString(item.name)
      if (name === undefined) throw new SyntaxError("OpenAI Responses function_call missing name")
      // Accept any discuss-provider tool even if a stale client filtered the offer list.
      if (!offeredToolNames.has(name) && !isDiscussProviderToolName(name)) {
        throw new SyntaxError(
          `模型返回了未提供的工具「${name}」。请只调用宿主本轮挂载的讨论工具（含 write_* / edit_draft / request_read）。`,
        )
      }
      if (status !== "completed" || (item.status !== undefined && item.status !== "completed")) {
        throw new SyntaxError(`OpenAI Responses returned an incomplete ${name} call`)
      }
      const args = readString(item.arguments)
      if (args === undefined) throw new SyntaxError(`OpenAI Responses ${name} call has no arguments`)
      const id = readString(item.call_id)
      return [{ ...(id === undefined ? {} : { id }), name, arguments: args }]
    })
    : []
  const outputText = readString(response.output_text) ?? output.flatMap((item) => (
    item.type === "message" && item.role === "assistant" && Array.isArray(item.content)
      ? item.content.map(asRecord).flatMap((part) => part.type === "output_text" && typeof part.text === "string" ? [part.text] : [])
      : []
  )).join("")
  return {
    content: outputText || null,
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(responseId === undefined ? {} : { responseId }),
    messageFieldNames: Object.keys(response),
    ...(toolCalls.length === 0 ? {} : { toolCalls, providerItems: output }),
    ...(reasoningContent === undefined ? {} : { reasoningContent, reasoningKind: "provider_summary" }),
    ...(usage === undefined ? {} : { usage }),
  }
}

function readResponsesReasoning(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  const sections = value.flatMap((item) => {
    const record = asRecord(item)
    if (record.type !== "reasoning") return []
    return [...readTextParts(record.summary), ...readTextParts(record.content)]
  })
  return sections.length === 0 ? undefined : sections.join("\n\n")
}

function readTextParts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const text = asRecord(item).text
    return typeof text === "string" && text.trim().length > 0 ? [text] : []
  })
}

function normalizeResponsesUsage(value: unknown): Record<string, unknown> | undefined {
  const usage = asRecord(value)
  if (Object.keys(usage).length === 0) return undefined
  const inputDetails = asRecord(usage.input_tokens_details)
  const outputDetails = asRecord(usage.output_tokens_details)
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    prompt_tokens_details: { cached_tokens: inputDetails.cached_tokens },
    completion_tokens_details: { reasoning_tokens: outputDetails.reasoning_tokens },
  }
}

function bracketUserMessage(text: string, brackets?: UserMessageBrackets) {
  return [
    ...(brackets?.before ? [{ role: "user" as const, kind: "author_bracket" as const, content: brackets.before }] : []),
    { role: "user" as const, kind: "author_message" as const, content: text },
    ...(brackets?.after ? [{ role: "user" as const, kind: "author_bracket" as const, content: brackets.after }] : []),
  ]
}

function normalizeContextMessages(
  contextMessages: readonly VisibleModelContextMessage[],
  currentTurnId: string,
  reattachingAuthor: boolean,
  originalAuthor?: Readonly<{ messageId: string; brackets: UserMessageBrackets | undefined }>,
  projectWritingHistory = false,
): DeepSeekMessage[] {
  return contextMessages.flatMap((message, index): readonly DeepSeekMessage[] => {
    if (originalAuthor !== undefined && message.messageId === originalAuthor.messageId) {
      // 作者可编辑前后 Markdown；重放时优先保留首轮实际发送的版本。
      const adjacentBracket = (neighbor?: VisibleModelContextMessage) => neighbor?.turnId === currentTurnId
        && neighbor.kind === "author_bracket" ? neighbor.content : undefined
      const before = adjacentBracket(contextMessages[index - 1]) ?? originalAuthor.brackets?.before
      const after = adjacentBracket(contextMessages[index + 1]) ?? originalAuthor.brackets?.after
      return bracketUserMessage(message.content, { ...(before && { before }), ...(after && { after }) })
    }
    if (message.kind === "system_rules" || message.kind === "phase_protocol" || message.kind === "author_bracket") return []
    if (message.kind === "phase_instruction" && message.phase !== undefined) return []
    if (message.kind === "phase_request" && message.content.startsWith(OUTPUT_CONTRACT_PREFIX)) return []
    if (reattachingAuthor && message.turnId === currentTurnId && message.kind === "author_message") return []
    const content = projectWritingHistory && message.kind === "phase_request"
      ? projectHistoricalWritingRules(message.content) : message.content
    return [{ role: message.role === "system" ? "user" : message.role, content }]
  })
}

/** Preserve evidence references and stored exchanges, but do not resend old prompt prose alongside the current system rules. */
function projectHistoricalWritingRules(content: string): string {
  const header = `${MODEL_CONTEXT_DELTA_HEADER}\n`
  if (!content.startsWith(header)) return content
  try {
    const delta = asRecord(JSON.parse(content.slice(header.length)))
    const input = asRecord(delta.input)
    if (!Array.isArray(input.presentationEvidence)) return content
    let changed = false
    const presentationEvidence = input.presentationEvidence.map(value => {
      const row = asRecord(value)
      if (row.ownerKind !== "workspace:presentation" || typeof row.ownerId !== "string"
        || row.semanticText === HISTORICAL_WRITING_REFERENCE
        || !(isProseStyleRulePath(row.ownerId) || isWorkDescriptionRulePath(row.ownerId)
          || isWritingDescriptionBaselinePath(row.ownerId))) return value
      changed = true
      return { ...row, semanticText: HISTORICAL_WRITING_REFERENCE }
    })
    return changed ? header + JSON.stringify({ ...delta, input: { ...input, presentationEvidence } }) : content
  } catch {
    return content
  }
}

function mergeExecutionSignals(executionSignal: AbortSignal | undefined, timeoutSignal: AbortSignal): AbortSignal {
  return executionSignal === undefined ? timeoutSignal : AbortSignal.any([executionSignal, timeoutSignal])
}

function buildModelResultRules(request: PhaseRequestEnvelope, referenceView: ModelReferenceView): string {
  const promptFile = "provider-protocol"
  const stageProjection = asRecord(asRecord(request.input).stageProjection)
  const declaredLocalReferences = collectDeclaredLocalReferences(request)
  const mayDeclareLocalReferences = request.phase === "graph_governance"
    || request.phase === "graph_structure_plan"
    || request.phase === "graph_capacity_rewrite"
  const localReferenceRule = mayDeclareLocalReferences
    ? renderRuntimePrompt(promptFile, "declare-local-reference")
    : declaredLocalReferences.length > 0
      ? renderRuntimePrompt(promptFile, "reuse-local-reference", { references: declaredLocalReferences.join(", ") })
      : renderRuntimePrompt(promptFile, "no-local-references")
  const graphReferenceRule = mayDeclareLocalReferences
    || request.phase === "graph_spacetime_settlement"
    || request.phase === "graph_retrieval_design"
    || request.phase === "graph_governance_review"
    ? [
        renderRuntimePrompt(promptFile, request.phase === "graph_governance_review"
          ? "review-stage-projection"
          : "graph-output-limit"),
        renderRuntimePrompt(promptFile, "graph-reference-rules", {
          revisionReadTokens: referenceView.revisionReadTokens.join(", ") || "none",
        }),
      ].join("\n")
    : renderRuntimePrompt(promptFile, "evidence-and-graph-references")
  const stageProjectionRule = Object.keys(stageProjection).length === 0
    ? renderRuntimePrompt(promptFile, "no-stage-projection")
    : renderRuntimePrompt(promptFile, "stage-projection", { kind: String(stageProjection.kind) })
  return renderRuntimePrompt(promptFile, "model-result-rules", {
    phase: request.phase,
    localReferenceRule,
    graphReferenceRule,
    stageProjectionRule,
    crossPhaseChecklist: buildCrossPhaseChecklist(request),
    graphReferencePairs: referenceView.graphReferencePairs.join(", ") || "none",
    committedReadTokens: referenceView.committedReadTokens.join(", ") || "none",
    visiblePendingTokens: referenceView.visiblePendingTokens.join(", ") || "none",
  })
}

function collectDeclaredLocalReferences(request: PhaseRequestEnvelope): string[] {
  const input = asRecord(request.input)
  const artifacts = Object.keys(asRecord(input.validationArtifacts)).length === 0
    ? asRecord(input.artifacts)
    : asRecord(input.validationArtifacts)
  const governance = asRecord(artifacts.graph_governance)
  const structure = asRecord(artifacts.graph_structure_plan)
  const structureProposals = Array.isArray(structure.proposals) ? structure.proposals : []
  const structureMutations = structureProposals.map((proposal) => asRecord(asRecord(proposal).mutation))
  const mutations = [
    ...(Array.isArray(governance.mutations) ? governance.mutations.map(asRecord) : []),
    ...structureMutations,
  ]
  return mutations.flatMap((mutation) => {
    return (mutation.operation === "create_node" || mutation.operation === "create_link")
      && typeof mutation.ref === "string"
      && mutation.ref.startsWith("local:")
      ? [mutation.ref]
      : []
  })
}

function buildCrossPhaseChecklist(request: PhaseRequestEnvelope): string {
  const promptFile = "provider-phase-checklists"
  const input = asRecord(request.input)
  if (request.phase === "synopsis_discuss") {
    const evidenceCount = Array.isArray(input.readEvidence) ? input.readEvidence.length : 0
    return renderRuntimePrompt(promptFile, "synopsis-discuss", {
      evidenceRule: evidenceCount > 0
        ? renderRuntimePrompt(promptFile, "synopsis-discuss-evidence", { evidenceCount })
        : renderRuntimePrompt(promptFile, "synopsis-discuss-no-evidence"),
    })
  }
  const artifacts = Object.keys(asRecord(input.validationArtifacts)).length === 0
    ? asRecord(input.artifacts)
    : asRecord(input.validationArtifacts)
  if (request.phase === "dependency_audit") {
    const workflow = input.workflow === "evolution" ? "evolution" : input.workflow === "query" ? "query" : "turn"
    const sourceUnitIds = Array.isArray(input.sourceUnitIds) ? input.sourceUnitIds : []
    return renderRuntimePrompt(promptFile, "dependency-audit", {
      workflow,
      sourceUnitCount: sourceUnitIds.length,
      sceneRule: sourceUnitIds.length > 0
        ? renderRuntimePrompt(promptFile, "dependency-narrative-sources", { sourceIndexes: indexList(sourceUnitIds.length) })
        : renderRuntimePrompt(promptFile, workflow === "evolution"
          ? "dependency-background-evolution"
          : "dependency-no-narrative-sources"),
    })
  }
  if (request.phase === "rule_assembly") {
    const readableWorkspacePaths = [...new Set((Array.isArray(input.readEvidence) ? input.readEvidence : [])
      .map(asRecord)
      .filter((evidence) => typeof evidence.ownerKind === "string" && evidence.ownerKind.startsWith("workspace:"))
      .flatMap((evidence) => typeof evidence.ownerId === "string" ? [evidence.ownerId] : []))]
    return renderRuntimePrompt(promptFile, "rule-assembly", {
      readableWorkspacePathCount: readableWorkspacePaths.length,
      readableWorkspacePaths: JSON.stringify(readableWorkspacePaths),
    })
  }
  if (request.phase === "semantic_review") {
    const governance = asRecord(artifacts.graph_governance)
    const frontiers = Array.isArray(governance.affectedFrontierRefs)
      ? governance.affectedFrontierRefs.filter((value): value is string => typeof value === "string")
      : []
    const verificationProbeIndexes = Array.isArray(input.verificationProbeExecutions)
      ? input.verificationProbeExecutions.flatMap((execution) => {
          const probeIndex = asRecord(execution).probeIndex
          return typeof probeIndex === "number" ? [probeIndex] : []
        })
      : []
    return renderRuntimePrompt(promptFile, "semantic-review", {
      frontiers: frontiers.join(", ") || "none",
      probeRule: verificationProbeIndexes.length === 0
        ? renderRuntimePrompt(promptFile, "semantic-review-no-probes")
        : renderRuntimePrompt(promptFile, "semantic-review-probes", { probeIndexes: verificationProbeIndexes.join(", ") }),
    })
  }
  if (request.phase === "graph_governance_review") {
    const verificationProbeExecutions = Array.isArray(input.verificationProbeExecutions)
      ? input.verificationProbeExecutions.map(asRecord)
      : []
    const verificationProbeIndexes = verificationProbeExecutions.flatMap((execution) => (
      typeof execution.probeIndex === "number" ? [execution.probeIndex] : []
    ))
    const temporalEvidenceRule = renderRuntimePrompt(promptFile, "temporal-evidence-references")
    return verificationProbeIndexes.length === 0
      ? renderRuntimePrompt(promptFile, "governance-review-no-probes", { temporalEvidenceRule })
      : renderRuntimePrompt(promptFile, "governance-review-probes", {
          probeIndexes: verificationProbeIndexes.join(", "),
          probeRecords: verificationProbeExecutions.map(formatVerificationProbeExecution).join("\n"),
          temporalEvidenceRule,
        })
  }
  if (request.phase === "graph_spacetime_settlement") {
    const dependency = asRecord(artifacts.dependency_audit)
    const structure = asRecord(artifacts.graph_structure_plan)
    const scenes = Array.isArray(dependency.sceneContinuity) ? dependency.sceneContinuity : []
    const temporalClaims = Array.isArray(dependency.temporalClaims) ? dependency.temporalClaims : []
    const proposals = Array.isArray(structure.proposals) ? structure.proposals : []
    const sourceUnitIds = Array.isArray(input.sourceUnitIds) ? input.sourceUnitIds : []
    const sceneIndexes = scenes.flatMap((value) => {
      const sceneIndex = asRecord(value).sceneIndex
      return typeof sceneIndex === "number" ? [sceneIndex] : []
    })
    return renderRuntimePrompt(promptFile, "graph-spacetime-settlement", {
      sceneIndexes: numberList(sceneIndexes),
      sourceIndexes: indexList(sourceUnitIds.length),
      sourceRule: renderRuntimePrompt(promptFile, sourceUnitIds.length === 0
        ? "background-scene-sources"
        : "spacetime-narrative-scene-sources"),
      sceneRequirements: scenes.map((value, index) => {
        const scene = asRecord(value)
        const sceneIndex = typeof scene.sceneIndex === "number" ? scene.sceneIndex : index
        const predecessorSceneIndexes = Array.isArray(scene.predecessorSceneIndexes)
          ? scene.predecessorSceneIndexes.filter((item): item is number => typeof item === "number")
          : []
        const requirements = [
          renderRuntimePrompt(promptFile, "spacetime-scene-predecessors", {
            sceneIndex,
            predecessorSceneIndexes: predecessorSceneIndexes.join(", "),
          }),
        ]
        if (scene.predecessorRequired === true) {
          if (predecessorSceneIndexes.length === 0) requirements.push(renderRuntimePrompt(promptFile, "spacetime-scene-predecessor-anchors"))
          requirements.push(renderRuntimePrompt(promptFile, "spacetime-scene-transition-path"))
        }
        if (scene.correspondenceRequired === true) requirements.push(renderRuntimePrompt(promptFile, "spacetime-scene-correspondence"))
        return renderRuntimePrompt(promptFile, "spacetime-scene-requirements", {
          requirements: requirements.join("; "),
        }) + "\n"
      }).join(""),
      proposalRefs: proposals.flatMap((value) => {
        const proposalRef = asRecord(value).proposalRef
        return typeof proposalRef === "string" ? [proposalRef] : []
      }).join(", ") || "none",
      temporalClaims: temporalClaims.flatMap((value) => {
        const claim = asRecord(value)
        return typeof claim.claimRef === "string" && typeof claim.sceneIndex === "number"
          ? [`${claim.claimRef}->scene ${String(claim.sceneIndex)}`]
          : []
      }).join(", ") || "none",
    })
  }
  if (request.phase === "graph_governance") {
    const dependency = asRecord(artifacts.dependency_audit)
    const scenes = Array.isArray(dependency.sceneContinuity) ? dependency.sceneContinuity : []
    const sourceUnitIds = Array.isArray(input.sourceUnitIds) ? input.sourceUnitIds : []
    return renderRuntimePrompt(promptFile, "graph-governance", {
      sceneIndexes: indexList(scenes.length),
      sourceIndexes: indexList(sourceUnitIds.length),
      sourceRule: renderRuntimePrompt(promptFile, sourceUnitIds.length === 0
        ? "background-scene-sources"
        : "governance-narrative-scene-sources"),
    })
  }
  if (request.phase === "graph_structure_plan") {
    return renderRuntimePrompt(promptFile, "graph-structure-plan")
  }
  if (request.phase === "frontier_settlement") {
    const projection = asRecord(input.stageProjection)
    const review = asRecord(artifacts.semantic_review)
    const approvedFrontiers = Array.isArray(projection.affectedFrontierRefs)
      ? projection.affectedFrontierRefs.filter((value): value is string => typeof value === "string")
      : Array.isArray(review.approvedAffectedFrontierRefs)
      ? review.approvedAffectedFrontierRefs.filter((value): value is string => typeof value === "string")
      : []
    const approvedSceneBindings = Array.isArray(projection.approvedSceneBindings)
      ? projection.approvedSceneBindings.map(asRecord)
      : []
    const priorFrontierStates = Array.isArray(projection.priorFrontierStates)
      ? projection.priorFrontierStates.map(asRecord)
      : []
    return renderRuntimePrompt(promptFile, "frontier-settlement", {
      approvedFrontiers: approvedFrontiers.join(", ") || "none",
      approvedFrontierCount: approvedFrontiers.length,
      lengthRule: approvedFrontiers.length === 0
        ? renderRuntimePrompt(promptFile, "frontier-empty")
        : renderRuntimePrompt(promptFile, "frontier-length", { approvedFrontierCount: approvedFrontiers.length }),
      approvedFrontierRequirements: approvedFrontiers.map((reference, index) => (
        renderRuntimePrompt(promptFile, "frontier-position", { index, reference: JSON.stringify(reference) }) + "\n"
      )).join(""),
      anchorRule: renderRuntimePrompt(promptFile, approvedSceneBindings.length > 0
        ? "frontier-scene-anchors"
        : "frontier-prior-anchors"),
      priorFrontierStates: priorFrontierStates.map((state) => (
        "\n" + renderRuntimePrompt(promptFile, "frontier-prior-state", {
          frontierAnchorRef: String(state.frontierAnchorRef),
          lastSceneAnchorRefs: formatReferenceList(state.lastSceneAnchorRefs),
          lastTimeAnchorRefs: formatReferenceList(state.lastTimeAnchorRefs),
          lastLocationAnchorRefs: formatReferenceList(state.lastLocationAnchorRefs),
          correspondenceRefs: formatReferenceList(state.correspondenceRefs),
        })
      )).join(""),
    })
  }
  return renderRuntimePrompt(promptFile, "default-checklist")
}

function formatVerificationProbeExecution(execution: Record<string, unknown>): string {
  return renderRuntimePrompt("provider-phase-checklists", "executed-probe", {
    probeIndex: String(execution.probeIndex),
    status: String(execution.status),
    returnedReadRefs: formatReferenceList(execution.returnedReadRefs),
    returnedGraphRefs: formatReferenceList(execution.returnedGraphRefs),
    returnedProposalRefs: formatReferenceList(execution.returnedProposalRefs),
    resultDigest: String(execution.resultDigest),
  })
}

function formatReferenceList(value: unknown): string {
  return `[${Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").join(",") : ""}]`
}

function indexList(length: number): string {
  return length === 0 ? "none" : Array.from({ length }, (_, index) => String(index)).join(", ")
}

function numberList(values: readonly number[]): string {
  return values.length === 0 ? "none" : values.join(", ")
}

function buildOutputContractPrefix(request: PhaseRequestEnvelope): string {
  return renderRuntimePrompt("provider-protocol", "output-schema", {
    schema: JSON.stringify(phaseModelResultJsonSchema(request.phase)),
    phase: request.phase,
  })
}

function buildOutputReminder(request: PhaseRequestEnvelope, referenceView: ModelReferenceView, fictionDelivery: boolean): string {
  return [
    renderRuntimePrompt("provider-protocol", "output-reminder", {
      contractPrefix: OUTPUT_CONTRACT_PREFIX,
      phase: request.phase,
      rules: buildModelResultRules(request, referenceView),
    }),
    ...(fictionDelivery ? [renderRuntimePrompt("provider-protocol", "fiction-delivery")] : []),
  ].join("\n")
}

function buildRepairReminder(
  request: PhaseRequestEnvelope,
  error: unknown,
  validationText: string,
  referenceView: ModelReferenceView,
  fictionDelivery: boolean,
): string {
  const promptFile = "provider-repair"
  const input = asRecord(request.input)
  const sourceUnitCount = Array.isArray(input.sourceUnitIds) ? input.sourceUnitIds.length : 0
  const phase = request.phase
  const lastSourceIndex = Math.max(0, sourceUnitCount - 1)
  const coverageHint = validationText.includes("Scene source coverage")
    ? renderRuntimePrompt(promptFile, "scene-source-coverage", { lastSourceIndex })
    : validationText.includes("Source unit settlement records")
      ? renderRuntimePrompt(promptFile, "source-settlement-coverage", { lastSourceIndex })
      : undefined
  const errorHint = fictionDelivery && error instanceof FictionDeliveryError
    ? renderRuntimePrompt(promptFile, "fiction-delivery-hint")
    : error instanceof UnreadableCitationError
      ? renderRuntimePrompt(promptFile, "citation-hint", {
          citationAllowlist: JSON.stringify([...referenceView.committedReadTokens, ...referenceView.visiblePendingTokens]),
        })
      : isGraphReferenceValidationError(error)
        ? renderRuntimePrompt(promptFile, "graph-reference-hint", {
            graphReferencePairs: referenceView.graphReferencePairs.join(", ") || "none",
          })
        : error instanceof SyntaxError
          ? renderRuntimePrompt(promptFile, "syntax-hint")
          : undefined
  return [
    renderRuntimePrompt(promptFile, "repair-contract"),
    errorHint,
    coverageHint,
    renderRuntimePrompt(promptFile, "original-phase", { phase }),
    ...(fictionDelivery ? [renderRuntimePrompt("provider-protocol", "fiction-delivery")] : []),
    renderRuntimePrompt(promptFile, "close-result"),
  ].filter((part) => part !== undefined).join("\n")
}

export function isGraphReferenceValidationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes("Graph references must be owner IDs read in this turn")
}

/** Native discuss tool-call JSON truncated, incomplete, or otherwise recoverable in text mode. */
export function isDiscussToolJsonSyntaxError(error: unknown): boolean {
  if (!(error instanceof SyntaxError) && !(error instanceof Error)) return false
  const message = error.message
  return message.includes("Unterminated string")
    || message.includes("Unexpected end of JSON")
    || message.includes("Unexpected token")
    || message.includes("工具调用 arguments JSON 无法解析")
    || message.includes("嵌套 arguments JSON 无法解析")
    || message.includes("工具调用 arguments 必须是 JSON 对象")
    || message.includes("未提供的工具")
    || message.includes("function_call missing name")
    || message.includes("returned an incomplete")
    || message.includes("call has no arguments")
}

function parseFirstJsonObject(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    const start = raw.search(/\S/u)
    if (start < 0 || raw[start] !== "{") throw error
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < raw.length; index += 1) {
      const character = raw[index]
      if (inString) {
        if (escaped) escaped = false
        else if (character === "\\") escaped = true
        else if (character === '"') inString = false
        continue
      }
      if (character === '"') {
        inString = true
      } else if (character === "{") {
        depth += 1
      } else if (character === "}") {
        depth -= 1
        if (depth === 0) {
          const firstObjectEnd = index + 1
          const trailing = raw.slice(firstObjectEnd).trim()
          if (trailing.startsWith(",")) {
            try {
              return JSON.parse(raw.slice(start, index) + trailing)
            } catch {
              return JSON.parse(raw.slice(start, firstObjectEnd))
            }
          }
          return JSON.parse(raw.slice(start, firstObjectEnd))
        }
      }
    }
    throw error
  }
}

function selectModelOutput(response: DeepSeekCompletionResponse, phase: AIPhase): {
  raw: string
  modelResult: ReturnType<typeof parseModelPhaseResult>
  source: "content" | "reasoning"
} {
  const content = response.content?.trim()
  if (content !== undefined && content.length > 0) {
    const value = parseFirstJsonObject(content)
    const modelResult = parseModelPhaseResult(value, phase)
    return {
      raw: hasMisplacedPhaseField(value, phase) ? JSON.stringify(modelResult) : content,
      modelResult,
      source: "content",
    }
  }

  const reasoning = response.reasoningContent?.trim()
  if (reasoning !== undefined && reasoning.length > 0) {
    const fallback = parseLastValidModelResult(reasoning, phase)
    if (fallback !== undefined) return { ...fallback, source: "reasoning" }
  }

  throw new DeepSeekModelError(
    "response",
    "DeepSeek returned reasoning without final content",
  )
}

function parseLastValidModelResult(raw: string, phase: AIPhase): {
  raw: string
  modelResult: ReturnType<typeof parseModelPhaseResult>
} | undefined {
  const objectEnd = raw.lastIndexOf("}")
  if (objectEnd < 0) return undefined
  let objectStart = raw.lastIndexOf("{", objectEnd)
  while (objectStart >= 0) {
    const candidate = raw.slice(objectStart, objectEnd + 1)
    try {
      const value: unknown = JSON.parse(candidate)
      const modelResult = parseModelPhaseResult(value, phase)
      return {
        raw: hasMisplacedPhaseField(value, phase) ? JSON.stringify(modelResult) : candidate,
        modelResult,
      }
    } catch {
      // Continue toward the enclosing object until the complete phase result is found.
    }
    if (objectStart === 0) break
    objectStart = raw.lastIndexOf("{", objectStart - 1)
  }
  return undefined
}

function hasMisplacedPhaseField(value: unknown, phase: AIPhase): boolean {
  return (phase === "synopsis_discuss" && asRecord(value).finalSelfReview !== undefined)
    || (phase === "graph_governance" && asRecord(value).executionMode !== undefined)
}

function formatValidationError(error: unknown): string {
  return formatError(error)
}

export class EnvironmentSecretProvider implements SecretProvider {
  public constructor(private readonly values: NodeJS.ProcessEnv = process.env) {}

  public getSecret(reference: string): Promise<string> {
    const value = reference === "deepseek-api-key" ? this.values.DEEPSEEK_API_KEY : this.values[reference]
    return Promise.resolve(value ?? "")
  }
}

function parseDiscussScope(content: string) {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    value = undefined
  }
  return discussTurnWriteScopeSchema.safeParse(value)
}

function readUsage(value: unknown): {
  inputTokens: number
  outputTokens: number
  reasoningTokens?: number
  completionTokenDetailKeys?: readonly string[]
  cacheHitInputTokens?: number
  cacheMissInputTokens?: number
} {
  const usage = asRecord(value)
  const promptTokens = readNumber(usage.prompt_tokens) ?? readNumber(usage.input_tokens) ?? 0
  const completionTokens = readNumber(usage.completion_tokens) ?? readNumber(usage.output_tokens) ?? 0
  const promptTokenDetails = asRecord(usage.prompt_tokens_details)
  const completionTokenDetails = asRecord(usage.completion_tokens_details)
  const reasoningTokens = readNumber(completionTokenDetails.reasoning_tokens)
  const cacheHit = readNumber(usage.prompt_cache_hit_tokens) ?? readNumber(promptTokenDetails.cached_tokens)
  const explicitCacheMiss = readNumber(usage.prompt_cache_miss_tokens)
  const cacheMiss = explicitCacheMiss ?? (cacheHit === undefined ? undefined : Math.max(0, promptTokens - cacheHit))
  return {
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(Object.keys(completionTokenDetails).length === 0 ? {} : { completionTokenDetailKeys: Object.keys(completionTokenDetails) }),
    ...(cacheHit === undefined ? {} : { cacheHitInputTokens: cacheHit }),
    ...(cacheMiss === undefined ? {} : { cacheMissInputTokens: cacheMiss }),
  }
}

function createPromptSnapshot(phase: string, messages: readonly DeepSeekMessage[]): PromptSnapshot {
  return {
    phase,
    serialized: messages.map((message) => `${message.role}\n${message.content}`).join("\n\u0000\n"),
    messageDigests: messages.map((message) => digestText(`${message.role}\n${message.content}`)),
  }
}

function profileMessages(messages: readonly DeepSeekMessage[]): readonly Record<string, unknown>[] {
  const sections = ["base_rules", "phase_prompt", "protocol", "turn_request"]
  return messages.map((message, index) => ({
    index,
    section: sections[index] ?? `message_${String(index)}`,
    role: message.role,
    characters: message.content.length,
    digest: digestText(`${message.role}\n${message.content}`),
  }))
}

function profileModelRequestSections(value: unknown, fullValue: unknown): Record<string, unknown> {
  const request = asRecord(value)
  const input = asRecord(request.input)
  const fullInput = asRecord(asRecord(fullValue).input)
  const {
    readEvidence,
    retrievalGaps,
    workspaceCatalog,
    artifacts,
    projectSettings,
    stageProjection,
    ...coreInput
  } = input
  const { input: ignoredInput, ...envelope } = request
  void ignoredInput
  return {
    envelopeCharacters: serializedLength(envelope),
    coreInputCharacters: serializedLength(coreInput),
    projectSettingsCharacters: serializedLength(projectSettings),
    workspaceCatalogCharacters: serializedLength(workspaceCatalog),
    readEvidenceCharacters: serializedLength(readEvidence),
    readEvidenceCount: Array.isArray(readEvidence) ? readEvidence.length : 0,
    visibleEvidenceCharacters: serializedLength(fullInput.readEvidence),
    visibleEvidenceCount: Array.isArray(fullInput.readEvidence) ? fullInput.readEvidence.length : 0,
    deduplicatedEvidenceCharacters: Math.max(
      0,
      serializedLength(fullInput.readEvidence) - serializedLength(readEvidence),
    ),
    retrievalGapCharacters: serializedLength(retrievalGaps),
    retrievalGapCount: Array.isArray(retrievalGaps) ? retrievalGaps.length : 0,
    artifactCharacters: serializedLength(artifacts),
    artifactCount: typeof artifacts === "object" && artifacts !== null && !Array.isArray(artifacts)
      ? Object.keys(artifacts).length
      : 0,
    stageProjectionCharacters: serializedLength(stageProjection),
    stageProjectionKind: asRecord(stageProjection).kind,
    stageProjectionDigest: asRecord(stageProjection).projectionDigest,
  }
}

function comparePromptSnapshots(
  previous: PromptSnapshot | undefined,
  current: PromptSnapshot,
): Record<string, unknown> {
  if (previous === undefined) {
    return {
      previousPhase: undefined,
      commonPrefixCharacters: 0,
      commonPrefixRatio: 0,
      exactMessagePrefixCount: 0,
    }
  }
  const commonPrefixCharacters = countCommonPrefixCharacters(previous.serialized, current.serialized)
  let exactMessagePrefixCount = 0
  while (exactMessagePrefixCount < previous.messageDigests.length
    && exactMessagePrefixCount < current.messageDigests.length
    && previous.messageDigests[exactMessagePrefixCount] === current.messageDigests[exactMessagePrefixCount]) {
    exactMessagePrefixCount += 1
  }
  return {
    previousPhase: previous.phase,
    previousPromptCharacters: previous.serialized.length,
    commonPrefixCharacters,
    commonPrefixRatio: current.serialized.length === 0 ? 0 : commonPrefixCharacters / current.serialized.length,
    exactMessagePrefixCount,
  }
}

function countCommonPrefixCharacters(left: string, right: string): number {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1
  return index
}

function serializedLength(value: unknown): number {
  if (value === undefined) return 0
  return JSON.stringify(value).length
}

function digestText(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function ratio(numerator: number | undefined, denominator: number): number | undefined {
  if (numerator === undefined || denominator === 0) return undefined
  return numerator / denominator
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {}
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function nonEmptyReasoning(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  return value.trim().length === 0 ? undefined : value
}

function isRetryable(error: unknown): boolean {
  if (error instanceof OpenAI.APIConnectionError) return true
  if (error instanceof TypeError) return true
  if (!(error instanceof OpenAI.APIError)) return false
  return error.status === 408
    || error.status === 409
    || error.status === 429
    || (error.status !== undefined && error.status >= 500)
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
