import { z } from "zod"

import {
  deductionGoalProposalSchema,
  deductionGoalReconcileResultSchema,
  goalProposalPayloadSchema,
  turnDeductionGoalBundleSchema,
} from "./deduction-goals.js"
import { idSchema } from "./ids.js"
import { volumeLifecycleSchema } from "./volume-lifecycle.js"
import { chapterArtifactContentStateSchema } from "./common.js"

export const chapterSynopsisSourceSchema = z.enum([
  "synopsis_file",
  "outline_file",
  "conversation",
  "turn_input",
])
export type ChapterSynopsisSource = z.infer<typeof chapterSynopsisSourceSchema>

export const discussFocusKindSchema = z.enum(["plot_synopsis", "plot_outline", "chapter_body"])
export type DiscussFocusKind = z.infer<typeof discussFocusKindSchema>

export const synopsisConversationChoiceSchema = z.object({
  label: z.string().min(1),
  /** Host-issued version approved by the publish choice. */
  publishDraftVersionId: idSchema.optional(),
  /** Server-issued question identity; only an explicit user send may answer it. */
  setupQuestionId: z.string().min(1).optional(),
  workStyleSelection: z.object({
    proseStyleRulePath: z.string().trim().regex(/^表现输出\/笔风规则\/[^/]+\.md$/u),
    novelMajorCategoryRulePath: z.string().trim().regex(/^表现输出\/小说大类规则\/[^/]+\.md$/u),
    novelSubcategoryRulePath: z.string().trim().regex(/^表现输出\/小说次大类规则\/[^/]+\.md$/u),
  }).optional(),
  action: z.enum([
    "start_turn",
    "continue_discuss",
    "promote_staging",
    "confirm_arc_plan",
    "confirm_synopsis",
    "set_focus",
    "promote_draft_to_body",
    "start_compose",
    "discuss_only",
    "confirm_discuss_write",
    "reject_discuss_write",
  ]),
  /** Backend-issued identity for a pending tool/write confirmation. */
  confirmationId: idSchema.optional(),
  chapterSequence: z.number().int().positive().optional(),
})
export type SynopsisConversationChoice = z.infer<typeof synopsisConversationChoiceSchema>

export const discussWriteDecisionSchema = z.object({
  confirmationId: idSchema,
  decision: z.enum(["approve", "reject"]),
})
export type DiscussWriteDecision = z.infer<typeof discussWriteDecisionSchema>

export const turnMonitorPhaseSnapshotSchema = z.object({
  phase: z.string().min(1),
  status: z.string().min(1),
  summary: z.string().max(500),
  artifactRef: z.string().min(1).optional(),
  finishedAtMs: z.number().int().nonnegative().optional(),
})
export type TurnMonitorPhaseSnapshot = z.infer<typeof turnMonitorPhaseSnapshotSchema>

export const turnHandoffBriefSchema = z.object({
  taskId: idSchema,
  chapterSequence: z.number().int().positive(),
  chapterPath: z.string().min(1),
  chapterHeading: z.string().min(1),
  bodyDigest: z.string().min(1).max(4_000),
  outlineNotes: z.array(z.string().min(1).max(500)).max(20),
  createdAtMs: z.number().int().nonnegative(),
})
export type TurnHandoffBrief = z.infer<typeof turnHandoffBriefSchema>

const stagingSettingsRelativePathSchema = z.string().regex(/^设定集\/[^/][^\n]*\.md$/u)

export const synopsisStagingPromoteWriteSchema = z.object({
  entryId: z.string().min(1),
  relativePath: stagingSettingsRelativePathSchema,
  markdown: z.string().min(1),
  readmeEntry: z.string().max(500).optional(),
  mode: z.enum(["create", "update"]),
})
export type SynopsisStagingPromoteWrite = z.infer<typeof synopsisStagingPromoteWriteSchema>

export const synopsisStagingPromoteStatusSchema = z.enum(["pending", "approved", "rejected"])
export type SynopsisStagingPromoteStatus = z.infer<typeof synopsisStagingPromoteStatusSchema>

export const synopsisStagingPromoteProposalSchema = z.object({
  proposalId: idSchema,
  projectId: idSchema,
  sessionId: idSchema,
  status: synopsisStagingPromoteStatusSchema,
  settingsWrites: z.array(synopsisStagingPromoteWriteSchema).min(1).max(30),
  goalProposals: z.array(z.object({
    payload: goalProposalPayloadSchema,
    reason: z.string().max(1_000).optional(),
  })).optional(),
  reason: z.string().max(1_000).optional(),
  sourceMessageId: idSchema.optional(),
  createdAtMs: z.number().int().nonnegative(),
  resolvedAtMs: z.number().int().nonnegative().optional(),
})
export type SynopsisStagingPromoteProposal = z.infer<typeof synopsisStagingPromoteProposalSchema>

export const synopsisStagingPromoteListResultSchema = z.object({
  proposals: z.array(synopsisStagingPromoteProposalSchema),
})
export type SynopsisStagingPromoteListResult = z.infer<typeof synopsisStagingPromoteListResultSchema>

const setupBinding = z.object({
  questionId: z.string().min(1).max(100), sessionId: idSchema, chapterSequence: z.number().int().positive(),
})
export const setupInterviewActionSchema = z.discriminatedUnion("kind", [
  setupBinding.extend({ kind: z.literal("pause") }).strict(),
  setupBinding.extend({ kind: z.literal("resume") }).strict(),
  setupBinding.extend({ kind: z.literal("save"), expectedVersionId: idSchema.nullable(),
    expectedBodyDigest: z.string().min(1).optional() }).strict(),
]).refine(action => action.kind !== "save" || (action.expectedVersionId === null) === (action.expectedBodyDigest === undefined),
  "保存到已有草稿时须绑定读到的版本与正文摘要")
export type SetupInterviewAction = z.infer<typeof setupInterviewActionSchema>

export const synopsisConversationSessionSchema = z.object({
  /** Read model of the pending interview; scene mode never implies that settings are ready. */
  setupInterview: z.object({ mode: z.enum(["questions", "scene"]), questionId: z.string().min(1),
    scope: z.string().min(1), field: z.string().min(1), fieldLabel: z.string().min(1) }).optional(),
  sessionId: idSchema,
  projectId: idSchema,
  chapterSequence: z.number().int().positive(),
  synopsisPath: z.string().min(1),
  title: z.string().min(1),
  lastAgentDigest: z.string().min(1).optional(),
  /** Digest of last Agent-written outline markdown; used to detect user hand-edits. */
  lastOutlineAgentDigest: z.string().min(1).optional(),
  synopsisContentState: chapterArtifactContentStateSchema,
  outlineContentState: chapterArtifactContentStateSchema,
  draftContentState: chapterArtifactContentStateSchema,
  draftVersionId: idSchema.optional(),
  lastDraftDigest: z.string().min(1).optional(),
  turnBootstrapInput: z.string().optional(),
  synopsisConfirmedAtMs: z.number().int().nonnegative().optional(),
  focusKind: discussFocusKindSchema.default("plot_synopsis"),
  volumeLifecycle: volumeLifecycleSchema.optional(),
  status: z.enum(["active", "completed"]),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
})
export type SynopsisConversationSession = z.infer<typeof synopsisConversationSessionSchema>

export const synopsisConversationStreamSearchSchema = z.object({
  query: z.string().min(1),
  status: z.enum(["running", "completed", "failed"]),
  resultSummary: z.string().optional(),
  asOfChapterSequence: z.number().int().positive().optional(),
  temporalRole: z.enum(["as_of", "current"]).optional(),
  /** 0=bootstrap；1..=各次 request_read 批。缺省=旧消息扁平列表。 */
  round: z.number().int().nonnegative().optional(),
})
export type SynopsisConversationStreamSearch = z.infer<typeof synopsisConversationStreamSearchSchema>

export const synopsisConversationThinkingRoundSchema = z.object({
  round: z.number().int().nonnegative(),
  text: z.string(),
})
export type SynopsisConversationThinkingRound = z.infer<typeof synopsisConversationThinkingRoundSchema>

export const synopsisConversationStreamEditKindSchema = z.enum([
  "synopsis",
  "outline",
  "body_edits",
  "draft",
  "staging",
  "arc_plan",
  "presentation",
  "settings",
  "references",
])
export type SynopsisConversationStreamEditKind = z.infer<typeof synopsisConversationStreamEditKindSchema>

export const synopsisConversationStreamEditSchema = z.object({
  path: z.string().min(1),
  kind: synopsisConversationStreamEditKindSchema,
  status: z.enum(["running", "completed", "failed"]),
  summary: z.string().max(500).optional(),
  opsApplied: z.number().int().nonnegative().optional(),
  opsAttempted: z.number().int().nonnegative().optional(),
})
export type SynopsisConversationStreamEdit = z.infer<typeof synopsisConversationStreamEditSchema>

/** Claude Code–style tool/bash invocations shown as run(command, args). */
export const synopsisConversationStreamRunSchema = z.object({
  runId: z.string().min(1),
  name: z.string().min(1),
  action: z.enum(["describe", "invoke"]),
  arguments: z.string().optional(),
  status: z.enum(["running", "completed", "failed"]),
  resultSummary: z.string().max(2_000).optional(),
  /** Aligns with thinking/search rounds when available. */
  round: z.number().int().nonnegative().optional(),
})
export type SynopsisConversationStreamRun = z.infer<typeof synopsisConversationStreamRunSchema>

/** Confirmation policy for discuss conversations. */
export const discussConfirmationModeSchema = z.enum(["user_key", "user_all"])
export type DiscussConfirmationMode = z.infer<typeof discussConfirmationModeSchema>

/** @deprecated Legacy discuss mode accepted only for old payloads. */
export const discussAgentModeSchema = z.enum(["auto", "plan", "accept_edits"])
export type DiscussAgentMode = z.infer<typeof discussAgentModeSchema>

/**
 * Creation-desk write permission (更多操作):
 * - full: write settings / overlays without confirmation (default; proceed mode still gates chapter pipeline)
 * - settings_write_confirm: stagingPromote to 设定集 requires explicit「确认落盘」
 */
export const discussWritePermissionModeSchema = z.enum(["full", "settings_write_confirm"])
export type DiscussWritePermissionMode = z.infer<typeof discussWritePermissionModeSchema>

/** Creation-desk chapter proceed mode (replaces the boolean 批量推进 toggle). */
export const discussProceedModeSchema = z.enum(["precise", "single", "batch", "custom"])
export type DiscussProceedMode = z.infer<typeof discussProceedModeSchema>

/** Pipeline nodes that can stop for user input or auto-advance. */
export const discussProceedStageSchema = z.enum([
  "chapter_requirements",
  "synopsis_discuss",
  "outline_discuss",
  "draft_discuss",
  "body_discuss",
])
export type DiscussProceedStage = z.infer<typeof discussProceedStageSchema>

/** Per-stage automation for custom proceed mode (true = auto / skip stop). */
export const discussCustomProceedGatesSchema = z.object({
  chapter_requirements: z.boolean(),
  synopsis_discuss: z.boolean(),
  outline_discuss: z.boolean(),
  draft_discuss: z.boolean(),
  body_discuss: z.boolean(),
})
export type DiscussCustomProceedGates = z.infer<typeof discussCustomProceedGatesSchema>

/** Code-emitted proceed progress for the creation-desk stage bar. */
export const discussProceedProgressSchema = z.object({
  stage: discussProceedStageSchema,
  status: z.enum(["waiting", "running", "done"]),
})
export type DiscussProceedProgress = z.infer<typeof discussProceedProgressSchema>

/** Default custom gates mirror single-chapter stops (requirements + body confirm). */
export const DEFAULT_CUSTOM_PROCEED_GATES: DiscussCustomProceedGates = {
  chapter_requirements: false,
  synopsis_discuss: true,
  outline_discuss: true,
  draft_discuss: true,
  body_discuss: false,
}

export const DISCUSS_PROCEED_STAGE_ORDER: readonly DiscussProceedStage[] = [
  "chapter_requirements",
  "synopsis_discuss",
  "outline_discuss",
  "draft_discuss",
  "body_discuss",
] as const

/**
 * Derive the creation-desk pipeline stage from durable materials on disk.
 * 「当前」跟着材料入库走，不跟讨论话术走：
 *
 * - 尚无梗概 → chapter_requirements（新章要求）
 * - 梗概入库、尚无细纲 → synopsis_discuss（梗概）
 * - 细纲入库、尚无草稿 → outline_discuss（细纲）
 * - 草稿入库、尚未章节入库 → draft_discuss（草稿）
 * - 章节入库开始 / 正文已落盘 → body_discuss（正文确认）
 * - 焦点切到下一章且该章尚无梗概 → chapter_requirements
 *
 * Rewriting an earlier stage must clear downstream materials (host restage /
 * `restage_chapter`) before this resolver will move「当前」back; otherwise an
 * old 细纲+草稿 keep the bar stuck on 草稿 while the user rewrites 梗概.
 */
export function resolveDiscussPipelineStage(input: Readonly<{
  synopsisReady: boolean
  outlineReady: boolean
  draftReady: boolean
  /**
   * @deprecated No longer moves the stage to body_discuss.
   * Draft waiting for「草稿可以，发布正文」stays on draft_discuss.
   * Prefer `bodyIngestStarted` when the publish/入库 pipeline is running.
   */
  awaitingBodyConfirm?: boolean
  /** Chapter body 入库 / publish pipeline is actively running. */
  bodyIngestStarted?: boolean
  /** Focus chapter already has committed body text. */
  chapterPublished?: boolean
}>): DiscussProceedStage {
  if (!input.synopsisReady) return "chapter_requirements"
  if (!input.outlineReady) return "synopsis_discuss"
  if (!input.draftReady) return "outline_discuss"
  if (input.chapterPublished === true || input.bodyIngestStarted === true) return "body_discuss"
  return "draft_discuss"
}

/** Short Chinese labels for auto-continue copy (keep in sync with UI stage names). */
export const DISCUSS_PIPELINE_STAGE_LABELS: Record<DiscussProceedStage, string> = {
  chapter_requirements: "新章要求",
  synopsis_discuss: "构思",
  outline_discuss: "构思",
  draft_discuss: "正文确认",
  body_discuss: "正文确认",
}

/**
 * Resolve proceedMode from new field or legacy batchProceed.
 * Default (absent) → single; legacy true → batch; legacy false → precise (old “逐关停等”).
 */
export function resolveDiscussProceedMode(input: Readonly<{
  proceedMode?: DiscussProceedMode
  batchProceed?: boolean
}>): DiscussProceedMode {
  if (input.proceedMode !== undefined) return input.proceedMode
  if (input.batchProceed === true) return "batch"
  if (input.batchProceed === false) return "precise"
  return "single"
}

export function mergeCustomProceedGates(
  partial?: Partial<DiscussCustomProceedGates> | null,
): DiscussCustomProceedGates {
  return {
    ...DEFAULT_CUSTOM_PROCEED_GATES,
    ...(partial ?? {}),
  }
}

/**
 * Whether a pipeline stage should auto-advance without waiting for the user.
 * `agentMode=plan` always forces stops.
 */
export function resolveProceedAutonomy(input: Readonly<{
  mode: DiscussProceedMode
  stage: DiscussProceedStage
  customGates?: Partial<DiscussCustomProceedGates> | null
  agentMode?: DiscussAgentMode
}>): boolean {
  if (input.agentMode === "plan") return false
  if (input.mode === "precise") return false
  if (input.mode === "batch") return true
  if (input.mode === "single") {
    return input.stage === "synopsis_discuss"
      || input.stage === "outline_discuss"
      || input.stage === "draft_discuss"
  }
  return mergeCustomProceedGates(input.customGates)[input.stage] === true
}

/** Chapter-end auto-continue only in batch, or custom with every gate on. */
export function resolveProceedNextChapterAutonomy(input: Readonly<{
  mode: DiscussProceedMode
  customGates?: Partial<DiscussCustomProceedGates> | null
  agentMode?: DiscussAgentMode
}>): boolean {
  if (input.agentMode === "plan") return false
  if (input.mode === "batch") return true
  if (input.mode === "precise" || input.mode === "single") return false
  const gates = mergeCustomProceedGates(input.customGates)
  return DISCUSS_PROCEED_STAGE_ORDER.every((stage) => gates[stage] === true)
}

/** Claude Code–style TodoWrite items for the creation desk Todo panel. */
export const synopsisConversationTodoStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
])
export type SynopsisConversationTodoStatus = z.infer<typeof synopsisConversationTodoStatusSchema>

export const synopsisConversationTodoSchema = z.object({
  id: z.string().min(1).max(80),
  content: z.string().min(1).max(500),
  status: synopsisConversationTodoStatusSchema,
})
export type SynopsisConversationTodo = z.infer<typeof synopsisConversationTodoSchema>

export const synopsisTurnUsageSchema = z.object({
  requests: z.number().int().positive(),
  compressions: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheHitInputTokens: z.number().int().nonnegative(),
  cacheMissInputTokens: z.number().int().nonnegative(),
  providerUsd: z.number().finite().nonnegative().optional(),
  incomplete: z.boolean().optional(),
  model: z.string().optional(),
})

export const synopsisConversationMessageSchema = z.object({
  turnUsage: synopsisTurnUsageSchema.optional(),
  messageId: idSchema,
  sessionId: idSchema,
  projectId: idSchema,
  role: z.enum(["user", "assistant", "system"]),
  /** Assigned by the host at ingress, never inferred from the displayed text. Absent on legacy history. */
  inputOrigin: z.enum(["author", "host_action", "automation"]).optional(),
  content: z.string(),
  reasoningContent: z.string().optional(),
  thinkingRounds: z.array(synopsisConversationThinkingRoundSchema).optional(),
  searching: z.array(synopsisConversationStreamSearchSchema).optional(),
  editing: z.array(synopsisConversationStreamEditSchema).optional(),
  toolRuns: z.array(synopsisConversationStreamRunSchema).optional(),
  todos: z.array(synopsisConversationTodoSchema).optional(),
  choices: z.array(synopsisConversationChoiceSchema).optional(),
  /** Present when the turn failed, was stopped, or otherwise ended without a clean finish. */
  error: z.string().min(1).optional(),
  hidden: z.boolean().optional(),
  createdAtMs: z.number().int().nonnegative(),
})
export type SynopsisConversationMessage = z.infer<typeof synopsisConversationMessageSchema>

export const synopsisConversationStreamUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheHitInputTokens: z.number().int().nonnegative().optional(),
  cacheMissInputTokens: z.number().int().nonnegative().optional(),
  lastRequestInputTokens: z.number().int().nonnegative().optional(),
})
export type SynopsisConversationStreamUsage = z.infer<typeof synopsisConversationStreamUsageSchema>

export const synopsisConversationBudgetAdvisorySchema = z.object({
  message: z.string().min(1),
  callsUsed: z.number().int().nonnegative(),
  softLimit: z.number().int().positive(),
})
export type SynopsisConversationBudgetAdvisory = z.infer<typeof synopsisConversationBudgetAdvisorySchema>

export const synopsisAuthorQuestionSchema = z.object({
  purpose: z.enum(["clarification", "follow_up", "publish_confirmation", "focus_confirmation"]).optional(),
  question: z.string().trim().min(1).max(800),
  options: z.array(z.object({
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(700).optional(),
  }).strict()).max(6),
}).strict()
export const pendingSynopsisAuthorQuestionSchema = synopsisAuthorQuestionSchema.extend({
  questionId: idSchema,
  chapterSequence: z.number().int().positive(),
})
export type PendingSynopsisAuthorQuestion = z.infer<typeof pendingSynopsisAuthorQuestionSchema>

export const synopsisAuthorAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("option"), optionIndex: z.number().int().min(0).max(5) }).strict(),
  z.object({ kind: z.literal("custom"), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("skip") }).strict(),
])
export type SynopsisAuthorAnswer = z.infer<typeof synopsisAuthorAnswerSchema>

const networkRetryCountsSchema = z.object({
  retryCount: z.number().int().positive(),
  maxRetries: z.number().int().positive(),
})
export const synopsisConversationNetworkRetrySchema = z.discriminatedUnion("phase", [
  networkRetryCountsSchema.extend({ phase: z.literal("waiting"), retryAtMs: z.number().int().nonnegative() }),
  networkRetryCountsSchema.extend({ phase: z.enum(["requesting", "exhausted"]) }),
])
export type SynopsisConversationNetworkRetry = z.infer<typeof synopsisConversationNetworkRetrySchema>

/** Transient UI request, never inferred from text or replayed by conversation.list. */
export const synopsisFilePreviewSchema = z.object({
  previewId: idSchema,
  projectId: idSchema,
  path: z.string().min(1),
  revisionTaskId: idSchema.optional(),
})
export type SynopsisFilePreview = z.infer<typeof synopsisFilePreviewSchema>

export const synopsisConversationStreamSnapshotSchema = z.object({
  filePreview: synopsisFilePreviewSchema.optional(),
  networkRetry: synopsisConversationNetworkRetrySchema.optional(),
  pendingQuestion: pendingSynopsisAuthorQuestionSchema.optional(),
  focusedSession: synopsisConversationSessionSchema.optional(),
  sessionId: idSchema.optional(),
  status: z.enum(["idle", "running", "completed", "failed"]),
  thinking: z.string().default(""),
  turnUsage: synopsisTurnUsageSchema.optional(),
  thinkingRounds: z.array(synopsisConversationThinkingRoundSchema).default([]),
  content: z.string().default(""),
  searching: z.array(synopsisConversationStreamSearchSchema).default([]),
  editing: z.array(synopsisConversationStreamEditSchema).default([]),
  toolRuns: z.array(synopsisConversationStreamRunSchema).default([]),
  todos: z.array(synopsisConversationTodoSchema).default([]),
  /** True while discuss context compaction is actively folding history. */
  compacting: z.boolean().default(false),
  /** Latest code-level proceed stage (not model-reported). */
  proceedProgress: discussProceedProgressSchema.optional(),
  usage: synopsisConversationStreamUsageSchema.optional(),
  budgetAdvisory: synopsisConversationBudgetAdvisorySchema.optional(),
  error: z.string().optional(),
  updatedAtMs: z.number().int().nonnegative(),
})
export type SynopsisConversationStreamSnapshot = z.infer<typeof synopsisConversationStreamSnapshotSchema>

export const synopsisConversationListResultSchema = z.object({
  session: synopsisConversationSessionSchema.optional(),
  messages: z.array(synopsisConversationMessageSchema),
  usage: synopsisConversationStreamUsageSchema.optional(),
  /** Disk-derived pipeline stage for the active focus chapter (no send required). */
  proceedProgress: discussProceedProgressSchema.optional(),
})
export type SynopsisConversationListResult = z.infer<typeof synopsisConversationListResultSchema>

/** Soft-deleted turn: ids are returned so the UI can offer a real undo. */
export const synopsisConversationDeleteTurnResultSchema = synopsisConversationListResultSchema.extend({
  deletedMessageIds: z.array(idSchema),
  deletedContextIds: z.array(idSchema),
})
export type SynopsisConversationDeleteTurnResult = z.infer<typeof synopsisConversationDeleteTurnResultSchema>

export const synopsisConversationStartResultSchema = z.object({
  session: synopsisConversationSessionSchema,
  messages: z.array(synopsisConversationMessageSchema),
  usage: synopsisConversationStreamUsageSchema.optional(),
  proceedProgress: discussProceedProgressSchema.optional(),
})
export type SynopsisConversationStartResult = z.infer<typeof synopsisConversationStartResultSchema>

export const creationDeskSettingsUpdateSchema = z.object({
  novelMajorCategoryRulePath: z.string().trim().regex(/^表现输出\/小说大类规则\/[^/]+\.md$/u).optional(),
  novelSubcategoryRulePath: z.string().trim().regex(/^表现输出\/小说次大类规则\/[^/]+\.md$/u).optional(),
  descriptionRulePath: z.string().trim().regex(/^表现输出\/描写规则\/[^/]+\.md$/u).optional(),
  proseStyleRulePath: z.string().trim().regex(/^表现输出\/笔风规则\/[^/]+\.md$/u).optional(),
  minimumWordCount: z.number().int().positive().max(50_000).optional(),
  maximumWordCount: z.number().int().positive().max(50_000).optional(),
  boundaryPace: z.enum(["advance_allowed", "hold_without_resolution"]).optional(),
  causalityFocus: z.enum(["auto", "buildup", "action", "payoff"]).optional(),
}).strict().superRefine((value, context) => {
  if ((value.minimumWordCount === undefined) !== (value.maximumWordCount === undefined)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "最小字数与最大字数必须同时提供",
      path: ["maximumWordCount"],
    })
  }
  if (value.minimumWordCount !== undefined
    && value.maximumWordCount !== undefined
    && value.minimumWordCount > value.maximumWordCount) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "最小字数不能大于最大字数",
      path: ["minimumWordCount"],
    })
  }
})
export type CreationDeskSettingsUpdate = z.infer<typeof creationDeskSettingsUpdateSchema>

export const synopsisConversationSendResultSchema = z.object({
  filePreview: synopsisFilePreviewSchema.optional(),
  session: synopsisConversationSessionSchema,
  messages: z.array(synopsisConversationMessageSchema),
  /** Human decisions cannot be auto-selected by ordinary or batch continuation. */
  awaitingSetupInput: z.object({
    questionId: z.string().min(1),
    scope: z.string().min(1),
    field: z.string().min(1),
  }).optional(),
  /** The current send began in first-write volume planning; the client should show that volume's planning panel. */
  volumePlanningStage: z.boolean().optional(),
  pendingProposals: z.array(deductionGoalProposalSchema).optional(),
  pendingStagingPromotes: z.array(synopsisStagingPromoteProposalSchema).optional(),
  /** AI-selected writing controls; applied to the same editable creation-desk fields. */
  creationDeskSettings: creationDeskSettingsUpdateSchema.optional(),
  /** Rule paths requested by the AI but rejected because they are not present in the workspace. */
  rejectedCreationDeskRulePaths: z.array(z.string().min(1)).optional(),
  budgetAdvisory: synopsisConversationBudgetAdvisorySchema.optional(),
  usage: synopsisConversationStreamUsageSchema.optional(),
  /** Set when the discuss agent renamed the project/work display name. */
  /** Set when this send auto-appended a chapter draft version. */
  appendedDraft: z.object({
    revisionTaskId: idSchema,
    chapterId: z.string().min(1),
    draftVersionId: idSchema,
    draftLabel: z.string().min(1),
  }).optional(),
  /** Process gate deferred work (e.g. waiting for previous chapter publication); client should auto-send this. */
  autoContinue: z.object({
    message: z.string().min(1).max(500),
  }).optional(),
  /**
   * The cold-start wizard moved to a later stage and left nothing for the author to answer:
   * the client should send one continuation so the next stage asks its own question.
   */
  volumeWizardAdvance: z.boolean().optional(),
  /** Code-level proceed stage after this send. */
  proceedProgress: discussProceedProgressSchema.optional(),
})
export type SynopsisConversationSendResult = z.infer<typeof synopsisConversationSendResultSchema>

export const synopsisResolveTurnInputResultSchema = z.object({
  chapterSequence: z.number().int().positive(),
  userInput: z.string(),
  source: chapterSynopsisSourceSchema,
  synopsisPath: z.string().min(1).optional(),
  deductionGoalBundle: turnDeductionGoalBundleSchema.optional(),
  reconcile: deductionGoalReconcileResultSchema.optional(),
})
export type SynopsisResolveTurnInputResult = z.infer<typeof synopsisResolveTurnInputResultSchema>

export const synopsisBeginTurnResultSchema = z.object({
  taskId: idSchema,
  chapterSequence: z.number().int().positive(),
  userInput: z.string(),
  source: chapterSynopsisSourceSchema,
  synopsisPath: z.string().min(1).optional(),
  deductionGoalBundle: turnDeductionGoalBundleSchema,
  reconcile: deductionGoalReconcileResultSchema,
})
export type SynopsisBeginTurnResult = z.infer<typeof synopsisBeginTurnResultSchema>

export const chapterSynopsisSchema = z.object({
  chapterId: z.string().min(1),
  chapterSequence: z.number().int().positive(),
  chapterPath: z.string().min(1),
  synopsisMarkdown: z.string(),
  source: chapterSynopsisSourceSchema,
  originalSynopsisPath: z.string().min(1).optional(),
  turnBootstrapInput: z.string().optional(),
  linkedAtMs: z.number().int().nonnegative(),
})
export type ChapterSynopsis = z.infer<typeof chapterSynopsisSchema>

export const chapterWorkflowGateSchema = z.object({
  chapterSequence: z.number().int().positive(),
  synopsis: z.object({
    ready: z.boolean(),
    confirmed: z.boolean(),
    contentState: chapterArtifactContentStateSchema,
    path: z.string().min(1).optional(),
    markdown: z.string(),
    writeCount: z.number().int().nonnegative(),
  }),
  outline: z.object({
    ready: z.boolean(),
    contentState: chapterArtifactContentStateSchema,
    path: z.string().min(1).optional(),
    markdown: z.string(),
    writeCount: z.number().int().nonnegative(),
  }),
  draft: z.object({
    contentState: chapterArtifactContentStateSchema,
    versionId: idSchema.optional(),
  }),
  body: z.object({
    path: z.string().min(1).optional(),
    markdown: z.string(),
    writeCount: z.number().int().nonnegative(),
  }),
  readyForDraft: z.boolean(),
  blockedReasons: z.array(z.string().min(1)),
})
export type ChapterWorkflowGate = z.infer<typeof chapterWorkflowGateSchema>
