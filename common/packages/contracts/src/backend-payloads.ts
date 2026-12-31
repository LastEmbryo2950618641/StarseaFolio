import { z } from "zod"
import { characterUpdateSchema } from "./character.js"

import { resolvedChapterSchema, revisionDraftVersionSourceSchema } from "./chapter.js"
import {
  deductionGoalNarrativeKindSchema,
  deductionGoalScaleSchema,
  turnDeductionGoalBundleSchema,
} from "./deduction-goals.js"
import { projectSettingsSchema } from "./project-settings.js"
import {
  discussConfirmationModeSchema,
  discussWriteDecisionSchema,
  discussCustomProceedGatesSchema,
  discussFocusKindSchema,
  discussProceedModeSchema,
  setupInterviewActionSchema,
  synopsisAuthorAnswerSchema,
} from "./synopsis.js"

import { idSchema } from "./ids.js"
import { graphObjectIdSchema } from "./persistent-id.js"
import { resettableRuntimeMetricIdSchema } from "./runtime-metrics.js"

export const modelApiProtocolSchema = z.enum([
  "openai_chat_completions",
  "openai_responses",
  "anthropic_messages",
  "gemini_generate_content",
])
export const modelReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
export const deepSeekReasoningEffortSchema = modelReasoningEffortSchema
export const modelServiceTierSchema = z.enum(["auto", "default", "flex", "priority", "fast"])

export function parseJsonModeParameters(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("请输入 JSON 参数对象")
  const entries = Object.entries(value)
  if (entries.length !== 1 || !["response_format", "text", "output_config"].includes(entries[0]![0])) {
    throw new Error("只允许一个 JSON 响应参数：response_format、text 或 output_config")
  }
  const format = entries[0]![1]
  if (format === null || typeof format !== "object" || Array.isArray(format)) throw new Error("JSON 响应参数的值必须是对象")
  if (entries[0]![0] !== "response_format" && Object.keys(format).some((key) => key !== "format")) {
    throw new Error("text 或 output_config 下只允许 format")
  }
  return Object.fromEntries(entries)
}

export function defaultJsonModeParameters(protocol?: z.infer<typeof modelApiProtocolSchema>): string {
  if (protocol === "openai_responses") return '{"text":{"format":{"type":"json_object"}}}'
  if (protocol === "anthropic_messages") return '{"output_config":{"format":{"type":"json_schema","schema":"$phaseSchema"}}}'
  return '{"response_format":{"type":"json_object"}}'
}

export const jsonModeParametersSchema = z.string().trim().max(16_384).refine((text) => {
  try { parseJsonModeParameters(text); return true } catch { return false }
}, "无效的 JSON 响应参数")

export const modelProxyUrlSchema = z.url().refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
}, "请输入不含账号、密码和路径的 HTTP(S) 代理地址")

export const modelSelectionSchema = z.object({
  proxyUrl: modelProxyUrlSchema.optional(),
  baseUrl: z.url(),
  model: z.string().trim().min(1).max(200),
  credentialRef: z.string().trim().min(1).max(300),
  apiProtocol: modelApiProtocolSchema.default("openai_chat_completions"),
  contextWindowTokens: z.number().int().positive().default(1_000_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  apiKey: z.string().trim().min(1).max(4096).optional(),
  thinkingModeEnabled: z.boolean().default(true),
  reasoningEffort: deepSeekReasoningEffortSchema.default("high"),
  jsonModeEnabled: z.boolean().default(true),
  jsonModeParameters: jsonModeParametersSchema.optional(),
  disableResponseStorage: z.boolean().default(true),
  serviceTier: modelServiceTierSchema.default("auto"),
  /** Per-request HTTP timeout from app「网络」settings. */
  timeoutMs: z.number().int().positive().max(7_200_000).optional(),
  /** Total transport attempts including the first try. */
  maxAttempts: z.number().int().min(1).max(10).optional(),
})
export type ModelSelection = z.infer<typeof modelSelectionSchema>

export const projectCreatePayloadSchema = z.object({
  projectId: idSchema,
  displayName: z.string().trim().min(1).max(200),
  workspaceRootRef: z.string().min(1),
})
export type ProjectCreatePayload = z.infer<typeof projectCreatePayloadSchema>

export const projectListPayloadSchema = z.object({}).default({})
export type ProjectListPayload = z.infer<typeof projectListPayloadSchema>

export const projectListItemSchema = z.object({
  projectId: idSchema,
  displayName: z.string().min(1),
  workspaceRootRef: z.string().min(1),
  lastOpenedAtMs: z.number().int().nonnegative(),
})
export type ProjectListItem = z.infer<typeof projectListItemSchema>

export const projectListResultSchema = z.object({
  projects: z.array(projectListItemSchema),
})
export type ProjectListResult = z.infer<typeof projectListResultSchema>

export const projectWorkspacePayloadSchema = z.object({
  workspaceRootRef: z.string().min(1),
})
export type ProjectWorkspacePayload = z.infer<typeof projectWorkspacePayloadSchema>

export const projectSettingsReadPayloadSchema = projectWorkspacePayloadSchema.extend({
  projectId: idSchema,
})
export const projectRenamePayloadSchema = projectSettingsReadPayloadSchema.extend({
  displayName: z.string().trim().min(1).max(200),
  description: z.string().trim().max(300).optional(),
})
export type ProjectRenamePayload = z.infer<typeof projectRenamePayloadSchema>

export const BOOK_ZIP_MAX_BYTES = 64 * 1024 * 1024
export const projectExportZipPayloadSchema = projectSettingsReadPayloadSchema.extend({
  displayName: z.string().min(1).max(200).optional(),
  coverDataUrl: z.string().max(8 * 1024 * 1024).regex(/^data:image\/(?:png|jpeg|webp|gif|bmp);base64,[A-Za-z0-9+/]+=*$/u).optional(),
})
export const projectExportProgressPayloadSchema = z.object({})
export const bookExportProgressSchema = z.object({
  active: z.boolean(),
  percent: z.number().int().min(0).max(100),
  phase: z.enum(["idle", "preparing", "reading", "compressing", "saving", "done", "failed"]),
  label: z.string().max(200),
  kind: z.enum(["full", "light"]).optional(),
  displayName: z.string().max(200).optional(),
})
export type BookExportProgress = z.infer<typeof bookExportProgressSchema>
export const projectImportZipPayloadSchema = projectWorkspacePayloadSchema.extend({ ticket: idSchema })

export const projectDeletePayloadSchema = projectSettingsReadPayloadSchema.extend({
  mode: z.enum(["keep_data", "include_data"]).default("include_data"),
})
export type ProjectDeletePayload = z.infer<typeof projectDeletePayloadSchema>
export const projectDeleteResultSchema = z.object({
  projectId: idSchema,
  ok: z.literal(true),
})
export type ProjectDeleteResult = z.infer<typeof projectDeleteResultSchema>
export const workMetadataTargetSchema = z.enum(["displayName", "description"])
export type WorkMetadataTarget = z.infer<typeof workMetadataTargetSchema>

export const projectRefreshWorkMetadataPayloadSchema = projectSettingsReadPayloadSchema.extend({
  target: workMetadataTargetSchema,
  model: modelSelectionSchema.optional(),
  historyNames: z.array(z.string().trim().min(1).max(200)).max(16).optional(),
})
export type ProjectRefreshWorkMetadataPayload = z.infer<typeof projectRefreshWorkMetadataPayloadSchema>
export const projectRefreshWorkMetadataResultSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("displayName"), displayName: z.string().trim().min(1).max(200) }),
  z.object({ target: z.literal("description"), description: z.string().trim().min(1).max(300) }),
])
export type ProjectRefreshWorkMetadataResult = z.infer<typeof projectRefreshWorkMetadataResultSchema>
export const projectSettingsSavePayloadSchema = projectSettingsReadPayloadSchema.extend({
  settings: projectSettingsSchema,
})
export type ProjectSettingsReadPayload = z.infer<typeof projectSettingsReadPayloadSchema>
export type ProjectSettingsSavePayload = z.infer<typeof projectSettingsSavePayloadSchema>
export const turnRecoverableTasksPayloadSchema = projectSettingsReadPayloadSchema
export type TurnRecoverableTasksPayload = z.infer<typeof turnRecoverableTasksPayloadSchema>
export const turnLatestGetPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterSequence: z.number().int().positive().optional(),
})
export type TurnLatestGetPayload = z.infer<typeof turnLatestGetPayloadSchema>

/** Creation-desk narrative intent (orthogonal to project worldDivergenceMode). */
export const chapterNarrativeIntentSchema = z.object({
  boundaryPace: z.enum(["advance_allowed", "hold_without_resolution"]).default("advance_allowed"),
  causalityFocus: z.enum(["auto", "buildup", "action", "payoff"]).default("auto"),
})
export type ChapterNarrativeIntent = z.infer<typeof chapterNarrativeIntentSchema>

const optionalPresentationRulePath = (pattern: RegExp) => z.preprocess(
  (value) => typeof value === "string" && value.trim().length === 0 ? undefined : value,
  z.string().trim().regex(pattern).optional(),
)

export const turnStartPayloadSchema = z.object({
  projectId: idSchema,
  workspaceRootRef: z.string().min(1),
  userInput: z.string().trim().min(1),
  chapterSequence: z.number().int().positive(),
  presentation: z.object({
    novelMajorCategoryRulePath: optionalPresentationRulePath(/^表现输出\/小说大类规则\/[^/]+\.md$/u),
    novelSubcategoryRulePath: optionalPresentationRulePath(/^表现输出\/小说次大类规则\/[^/]+\.md$/u),
    descriptionRulePath: z.string().trim().min(1).optional(),
    proseStyleRulePath: z.string().trim().min(1).optional(),
    minimumWordCount: z.number().int().positive().default(2000),
    maximumWordCount: z.number().int().positive().default(3000),
  }).refine(
    (value) => value.minimumWordCount <= value.maximumWordCount,
    { message: "Minimum word count must not exceed maximum word count" },
  ).optional(),
  chapterIntent: chapterNarrativeIntentSchema.optional(),
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  allowWorkspaceChapterReads: z.boolean().default(true),
  deductionGoalBundle: turnDeductionGoalBundleSchema.optional(),
})
export type TurnStartPayload = z.infer<typeof turnStartPayloadSchema>

const worldTaskPayloadBaseSchema = projectSettingsReadPayloadSchema.extend({
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
  maxRetrievalRounds: z.number().int().positive().optional(),
})

export const worldQueryPayloadSchema = worldTaskPayloadBaseSchema.extend({
  question: z.string().trim().min(1),
  allowWorkspaceChapterReads: z.boolean().default(false),
})
export type WorldQueryPayload = z.infer<typeof worldQueryPayloadSchema>

export const worldEvolvePayloadSchema = worldTaskPayloadBaseSchema.extend({
  instruction: z.string().trim().min(1).default("扫描已提交世界前沿，选择能够自然推进的局部自主演化；不发布章节正文。"),
})
export type WorldEvolvePayload = z.infer<typeof worldEvolvePayloadSchema>

export const worldEvolutionListPayloadSchema = projectWorkspacePayloadSchema.extend({
  projectId: idSchema,
  limit: z.number().int().positive().max(64).default(32),
  /** Optional graph/chapter anchors from the current task for “reached prose” hints. */
  relatedAnchorIds: z.array(z.string().min(1)).max(64).optional(),
})
export type WorldEvolutionListPayload = z.infer<typeof worldEvolutionListPayloadSchema>

export const taskPayloadSchema = z.object({
  taskId: idSchema,
})
export type TaskPayload = z.infer<typeof taskPayloadSchema>

export const resettableMetricSchema = resettableRuntimeMetricIdSchema
export type ResettableMetric = z.infer<typeof resettableRuntimeMetricIdSchema>

export const turnMetricsResetPayloadSchema = taskPayloadSchema.extend({
  metricIds: z.array(resettableRuntimeMetricIdSchema).min(1).max(4).refine(
    (metricIds) => new Set(metricIds).size === metricIds.length,
    { message: "Runtime metric IDs must be unique" },
  ),
})
export type TurnMetricsResetPayload = z.infer<typeof turnMetricsResetPayloadSchema>

export const turnResumePayloadSchema = taskPayloadSchema.extend({
  mode: z.enum(["continue", "retry_phase"]).default("continue"),
  resetMetricIds: z.array(resettableMetricSchema).default([]),
  model: turnStartPayloadSchema.shape.model,
  maxModelCalls: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
  maxRetrievalRounds: z.number().int().positive().optional(),
})
export type TurnResumePayload = z.infer<typeof turnResumePayloadSchema>

const historyOperationSchema = projectSettingsReadPayloadSchema.extend({
  operationId: idSchema,
})

export const historyListPayloadSchema = projectSettingsReadPayloadSchema
export const historyBranchesPayloadSchema = projectSettingsReadPayloadSchema
export const historySaveManualPayloadSchema = historyOperationSchema.extend({
  name: z.string().trim().min(1).max(200),
  note: z.string().max(4_000).optional(),
})
export const historyEntryOperationPayloadSchema = historyOperationSchema.extend({
  entryId: idSchema,
})
export const historyReturnPreviousRoundPayloadSchema = historyOperationSchema
export const historyRetentionPreviewPayloadSchema = projectSettingsReadPayloadSchema.extend({
  retentionLimit: z.number().int().positive().max(100_000).nullable(),
})
export type HistorySaveManualPayload = z.infer<typeof historySaveManualPayloadSchema>
export type HistoryEntryOperationPayload = z.infer<typeof historyEntryOperationPayloadSchema>
export type HistoryReturnPreviousRoundPayload = z.infer<typeof historyReturnPreviousRoundPayloadSchema>
export type HistoryRetentionPreviewPayload = z.infer<typeof historyRetentionPreviewPayloadSchema>

export const workspaceReadPayloadSchema = z.object({
  projectId: idSchema,
  workspaceRootRef: z.string().min(1),
  relativePath: z.string().min(1),
})
export type WorkspaceReadPayload = z.infer<typeof workspaceReadPayloadSchema>

export const workspaceSavePayloadSchema = workspaceReadPayloadSchema.extend({ content: z.string(), createOnly: z.boolean().optional() })
export type WorkspaceSavePayload = z.infer<typeof workspaceSavePayloadSchema>
export const workspaceCharacterUpdatePayloadSchema = characterUpdateSchema.extend({
  projectId: idSchema,
  workspaceRootRef: z.string().min(1),
})

export const workspaceDeletePayloadSchema = workspaceReadPayloadSchema
export type WorkspaceDeletePayload = z.infer<typeof workspaceDeletePayloadSchema>

export const workspaceCreateDirectoryPayloadSchema = workspaceReadPayloadSchema
export type WorkspaceCreateDirectoryPayload = z.infer<typeof workspaceCreateDirectoryPayloadSchema>

export const workspaceImportFilesPayloadSchema = projectSettingsReadPayloadSchema.extend({
  destination: z.string().min(1),
  sourcePaths: z.array(z.string().min(1)).min(1).max(200),
})
export type WorkspaceImportFilesPayload = z.infer<typeof workspaceImportFilesPayloadSchema>

export const workspaceImportFolderPayloadSchema = projectSettingsReadPayloadSchema.extend({
  destination: z.string().min(1),
  sourceFolder: z.string().min(1),
})
export type WorkspaceImportFolderPayload = z.infer<typeof workspaceImportFolderPayloadSchema>

export const chapterListPayloadSchema = projectSettingsReadPayloadSchema
export type GraphRevisionListQuery = z.infer<typeof graphRevisionListPayloadSchema>["query"]
const revisionCursor = z.object({ updatedAtMs: z.number().int().nonnegative(), revisionTaskId: z.string().min(1) })
export const graphRevisionListPayloadSchema = chapterListPayloadSchema.extend({
  query: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("page"), before: revisionCursor.optional() }),
    z.object({ kind: z.literal("active"), watch: z.array(z.string().min(1)).optional(), after: revisionCursor.optional() }),
  ]).optional(),
})
export const chapterReadPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterId: z.string().min(1),
})
export const chapterResolvePayloadSchema = chapterReadPayloadSchema
export const chapterResolveByPathPayloadSchema = projectSettingsReadPayloadSchema.extend({
  publishPath: z.string().min(1),
})
export const chapterResolveResultSchema = resolvedChapterSchema
export const chapterReadRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
})
export const chapterFindActiveRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterId: z.string().min(1),
})
export const chapterStartRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterId: z.string().min(1),
  baseSourceId: z.string().min(1),
  heading: z.string().min(1),
  body: z.string().min(1),
  inputMode: z.enum(["direct", "agent"]).optional(),
})
export const chapterUpdateRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  draftVersionId: idSchema.optional(),
  createWorkingDraft: z.literal(true).optional(),
  heading: z.string().min(1),
  body: z.string().min(1),
}).refine((input) => input.draftVersionId === undefined || input.createWorkingDraft !== true, {
  message: "A working draft must either be created or updated by version ID",
})
export const chapterStartDraftPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterSequence: z.number().int().positive(),
  heading: z.string().min(1),
  body: z.string().min(1),
  volumeFolderName: z.string().min(1).optional(),
  source: z.enum(["agent", "manual", "workflow"]).default("manual"),
})
export const chapterReviewRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  draftVersionId: idSchema.optional(),
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
})
export const chapterSubmitRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  draftVersionId: idSchema.optional(),
  model: modelSelectionSchema.optional(),
  mode: z.enum(["direct", "reviewed"]),
  forced: z.boolean(),
  reviewId: idSchema.optional(),
  note: z.string().max(4_000).optional(),
})
export const chapterRetireRevisionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
})
export const chapterGraphRevisionRetryPayloadSchema = chapterRetireRevisionPayloadSchema.extend({
  model: modelSelectionSchema.optional(),
  mode: z.enum(["rerun", "continue"]).default("rerun"),
})
export type ChapterStartRevisionPayload = z.infer<typeof chapterStartRevisionPayloadSchema>
export type ChapterUpdateRevisionPayload = z.infer<typeof chapterUpdateRevisionPayloadSchema>
export type ChapterReviewRevisionPayload = z.infer<typeof chapterReviewRevisionPayloadSchema>
export type ChapterSubmitRevisionPayload = z.infer<typeof chapterSubmitRevisionPayloadSchema>
export type ChapterRetireRevisionPayload = z.infer<typeof chapterRetireRevisionPayloadSchema>
export type ChapterGraphRevisionRetryPayload = z.infer<typeof chapterGraphRevisionRetryPayloadSchema>

export const chapterDraftVersionListPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  includeChapterHistory: z.boolean().optional(),
})
export const chapterDraftVersionReadPayloadSchema = projectSettingsReadPayloadSchema.extend({
  versionId: idSchema,
})
export const chapterDraftVersionAppendPayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  source: revisionDraftVersionSourceSchema,
  heading: z.string().min(1),
  body: z.string(),
  parentVersionId: idSchema.optional(),
  messageId: idSchema.optional(),
})
export const chapterDraftVersionRestorePayloadSchema = projectSettingsReadPayloadSchema.extend({
  revisionTaskId: idSchema,
  versionId: idSchema,
})
export type ChapterDraftVersionListPayload = z.infer<typeof chapterDraftVersionListPayloadSchema>
export type ChapterDraftVersionReadPayload = z.infer<typeof chapterDraftVersionReadPayloadSchema>
export type ChapterDraftVersionAppendPayload = z.infer<typeof chapterDraftVersionAppendPayloadSchema>
export type ChapterDraftVersionRestorePayload = z.infer<typeof chapterDraftVersionRestorePayloadSchema>

export const synopsisConversationStartPayloadSchema = projectSettingsReadPayloadSchema.extend({
  title: z.string().max(200).optional(),
})
export const synopsisConversationListPayloadSchema = projectSettingsReadPayloadSchema
export const synopsisConversationSetFocusPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterSequence: z.number().int().positive().optional(),
  relativePath: z.string().min(1).optional(),
  focusKind: discussFocusKindSchema.optional(),
}).superRefine((payload, context) => {
  if (payload.chapterSequence === undefined && payload.relativePath === undefined) {
    context.addIssue({
      code: "custom",
      message: "chapterSequence or relativePath is required",
      path: ["chapterSequence"],
    })
  }
})
export type SynopsisConversationSetFocusPayload = z.infer<typeof synopsisConversationSetFocusPayloadSchema>
export const synopsisConversationAutomationSchema = z.enum(["batch_chapter"])
export type SynopsisConversationAutomation = z.infer<typeof synopsisConversationAutomationSchema>

export const synopsisPreciseActionSchema = z.enum([
  "start_compose", "discuss_only", "publish", "volume_start", "volume_end", "volume_revise", "prepare_volume",
])
export type SynopsisPreciseAction = z.infer<typeof synopsisPreciseActionSchema>

export const synopsisConversationSendPayloadSchema = projectSettingsReadPayloadSchema.extend({
  message: z.string().min(1),
  setupAction: setupInterviewActionSchema.optional(),
  publishDraftVersionId: idSchema.optional(),
  preciseAction: synopsisPreciseActionSchema.optional(),
  chapterSequence: z.number().int().positive().optional(),
  setupAnswerTo: z.string().min(1).max(100).optional(),
  /** This client can render and answer a live, native Pi question. */
  interactiveQuestions: z.literal(true).optional(),
  /** Client is echoing a host continuation, not submitting new author text. Grants no capability. */
  autoContinued: z.literal(true).optional(),
  presentation: turnStartPayloadSchema.shape.presentation,
  chapterIntent: chapterNarrativeIntentSchema.optional(),
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
  /** Chapter-file rail: pin send to this sequence and ignore set_focus. */
  focusLocked: z.boolean().optional(),
  lockedChapterSequence: z.number().int().positive().optional(),
  lockedFocusKind: discussFocusKindSchema.optional(),
  /**
   * Unattended chapter pipeline (ChapterPanel 批量推演):
   * auto-confirm synopsis when a body is written so outline can land same/next turn.
   */
  automation: synopsisConversationAutomationSchema.optional(),
  automationStep: z.enum(["volume_plan", "volume_draft", "chapter_plan", "outline", "draft"]).optional(),
  /** @deprecated Older clients only. Use `confirmationMode` for interactive discussion. */
  batchProceed: z.boolean().optional(),
  /** @deprecated Older clients only. Use `confirmationMode` for interactive discussion. */
  proceedMode: discussProceedModeSchema.optional(),
  /** @deprecated Per-stage auto gates for older clients using `proceedMode: custom`. */
  customProceedGates: discussCustomProceedGatesSchema.optional(),
  /**
   * When true (default), auto-continue stops after consecutive turns with no
   * durable workspace fingerprint change. When false, the guard is disabled.
   */
  noProgressGuardEnabled: z.boolean().optional(),
  /** Consecutive no-progress auto-continues before stop. Default 3; range 1–30. */
  noProgressGuardLimit: z.number().int().min(1).max(30).optional(),
  /** Confirmation policy: user_key (default) asks at stage gates; user_all also asks before edits. */
  confirmationMode: discussConfirmationModeSchema.optional(),
  /** Decision for a backend-paused tool/write confirmation. */
  discussWriteDecision: discussWriteDecisionSchema.optional(),
  /** @deprecated Legacy discuss mode accepted for older clients. New UI never sends it. */
  agentMode: z.enum(["auto", "plan", "accept_edits"]).optional(),
  /**
   * Write permission: full (default) auto-applies 设定集 staging promotes;
   * settings_write_confirm keeps「确认落盘」gate.
   */
  writePermissionMode: z.enum(["full", "settings_write_confirm"]).optional(),
}).transform((value, ctx) => {
  const scene = value.setupAction?.kind === "save"
  const message = scene ? value.message : value.message.trim()
  const maxLength = scene ? 80_000 : 24_000
  if (!message.trim() || message.length > maxLength) {
    ctx.addIssue({ code: "custom", path: ["message"], message: `${scene ? "试写" : "消息"}不能为空或超过 ${maxLength} 字符` })
  }
  if (value.autoContinued && (value.setupAnswerTo !== undefined || value.setupAction !== undefined || value.preciseAction !== undefined
    || value.publishDraftVersionId !== undefined || value.discussWriteDecision !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["autoContinued"], message: "自动续步不能替代作者答题、按钮操作或写入确认" })
  }
  if (value.setupAction !== undefined && (value.setupAnswerTo !== undefined || value.automation !== undefined
    || value.automationStep !== undefined || value.preciseAction !== undefined || value.publishDraftVersionId !== undefined
    || value.discussWriteDecision !== undefined || value.lockedChapterSequence !== undefined || value.batchProceed === true)) {
    ctx.addIssue({ code: "custom", path: ["setupAction"], message: "访谈操作不能与答题、自动推进或发布合并" })
  }
  const volumeControl = value.preciseAction === "prepare_volume" || value.preciseAction === "volume_start"
    || value.preciseAction === "volume_end" || value.preciseAction === "volume_revise"
  if (volumeControl && (value.chapterSequence === undefined || value.automation !== undefined
    || value.automationStep !== undefined || value.setupAnswerTo !== undefined || value.publishDraftVersionId !== undefined
    || value.discussWriteDecision !== undefined || value.lockedChapterSequence !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["preciseAction"], message: "卷阶段操作须绑定焦点章，不能与自动化、答题或发布合并" })
  }
  return { ...value, message }
})
export const synopsisConversationRefreshChoicesPayloadSchema = projectSettingsReadPayloadSchema.extend({
  messageId: idSchema.optional(),
  presentation: turnStartPayloadSchema.shape.presentation,
  chapterIntent: chapterNarrativeIntentSchema.optional(),
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  deadlineMs: z.number().int().positive().optional(),
})
export type SynopsisConversationRefreshChoicesPayload = z.infer<typeof synopsisConversationRefreshChoicesPayloadSchema>
export const synopsisConversationDiscardLastUserTurnPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
})
export type SynopsisConversationDiscardLastUserTurnPayload = z.infer<
  typeof synopsisConversationDiscardLastUserTurnPayloadSchema
>
export const synopsisConversationDeleteTurnPayloadSchema = projectSettingsReadPayloadSchema.extend({
  messageId: idSchema,
  sessionId: idSchema.optional(),
})
export type SynopsisConversationDeleteTurnPayload = z.infer<typeof synopsisConversationDeleteTurnPayloadSchema>
export const synopsisConversationRestoreTurnPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
  messageIds: z.array(idSchema).max(1_000),
  contextIds: z.array(idSchema).max(4_000),
})
export type SynopsisConversationRestoreTurnPayload = z.infer<typeof synopsisConversationRestoreTurnPayloadSchema>
export const synopsisConversationStreamPeekPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
})
export type SynopsisConversationStreamPeekPayload = z.infer<typeof synopsisConversationStreamPeekPayloadSchema>
export const synopsisConversationAnswerQuestionPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema,
  questionId: idSchema,
  answer: synopsisAuthorAnswerSchema,
}).strict()

export const contextUsageCategoryIdSchema = z.enum([
  "system_rules",
  "skills",
  "phase_prompt",
  "tools",
  "presentation_rules",
  "memory",
  "evidence",
  "narrative",
  "conversation",
  "latest_delta",
])
export type ContextUsageCategoryId = z.infer<typeof contextUsageCategoryIdSchema>

export const contextUsageCategorySchema = z.object({
  id: contextUsageCategoryIdSchema,
  label: z.string().min(1),
  tokens: z.number().int().nonnegative(),
  share: z.number().min(0).max(1),
  compressible: z.boolean(),
})
export type ContextUsageCategory = z.infer<typeof contextUsageCategorySchema>

export const synopsisConversationContextUsagePayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
  contextWindowTokens: z.number().int().positive().optional(),
})
export type SynopsisConversationContextUsagePayload = z.infer<typeof synopsisConversationContextUsagePayloadSchema>

export const synopsisConversationContextUsageResultSchema = z.object({
  sessionId: idSchema.optional(),
  usedTokens: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive(),
  percent: z.number().min(0).max(100),
  categories: z.array(contextUsageCategorySchema),
  compactionGeneration: z.number().int().nonnegative().optional(),
  empty: z.boolean().default(false),
})
export type SynopsisConversationContextUsageResult = z.infer<typeof synopsisConversationContextUsageResultSchema>
export const synopsisConversationAcknowledgeBudgetPayloadSchema = projectSettingsReadPayloadSchema
export type SynopsisConversationAcknowledgeBudgetPayload = z.infer<
  typeof synopsisConversationAcknowledgeBudgetPayloadSchema
>
export const synopsisResolveTurnInputPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
})
export const synopsisBeginTurnPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
  acknowledgeWarnings: z.boolean().default(false),
  forceOverride: z.boolean().default(false),
  presentation: turnStartPayloadSchema.shape.presentation,
  chapterIntent: chapterNarrativeIntentSchema.optional(),
  model: modelSelectionSchema.optional(),
  maxModelCalls: z.number().int().positive().optional(),
  allowWorkspaceChapterReads: z.boolean().default(true),
})
export const chapterSynopsisGetPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterId: z.string().min(1).optional(),
  publishPath: z.string().min(1).optional(),
}).superRefine((payload, context) => {
  if (payload.chapterId === undefined && payload.publishPath === undefined) {
    context.addIssue({
      code: "custom",
      message: "chapterId or publishPath is required",
      path: ["chapterId"],
    })
  }
})
export const chapterWorkflowGateGetPayloadSchema = projectSettingsReadPayloadSchema.extend({
  chapterSequence: z.number().int().positive(),
})
export type SynopsisConversationStartPayload = z.infer<typeof synopsisConversationStartPayloadSchema>
export type SynopsisConversationListPayload = z.infer<typeof synopsisConversationListPayloadSchema>
export type SynopsisConversationSendPayload = z.infer<typeof synopsisConversationSendPayloadSchema>
export type SynopsisResolveTurnInputPayload = z.infer<typeof synopsisResolveTurnInputPayloadSchema>
export type SynopsisBeginTurnPayload = z.infer<typeof synopsisBeginTurnPayloadSchema>
export type ChapterSynopsisGetPayload = z.infer<typeof chapterSynopsisGetPayloadSchema>
export type ChapterWorkflowGateGetPayload = z.infer<typeof chapterWorkflowGateGetPayloadSchema>

export const deductionGoalsListPayloadSchema = projectSettingsReadPayloadSchema
export const deductionGoalsCreatePayloadSchema = projectSettingsReadPayloadSchema.extend({
  content: z.string().trim().min(1).max(2_000),
  narrativeKind: deductionGoalNarrativeKindSchema.optional(),
  scale: deductionGoalScaleSchema.optional(),
  plantChapterSequence: z.number().int().positive().optional(),
  payoffChapterSequence: z.number().int().positive().optional(),
}).superRefine((payload, context) => {
  if (
    payload.plantChapterSequence !== undefined
    && payload.payoffChapterSequence !== undefined
    && payload.plantChapterSequence > payload.payoffChapterSequence
  ) {
    context.addIssue({
      code: "custom",
      message: "plantChapterSequence must be ≤ payoffChapterSequence",
      path: ["plantChapterSequence"],
    })
  }
})
export const deductionGoalsUpdatePayloadSchema = projectSettingsReadPayloadSchema.extend({
  goalId: idSchema,
  content: z.string().trim().min(1).max(2_000).optional(),
  action: z.enum(["update_content", "complete", "remove"]).optional(),
  narrativeKind: deductionGoalNarrativeKindSchema.optional(),
  scale: deductionGoalScaleSchema.optional(),
  plantChapterSequence: z.number().int().positive().optional(),
  payoffChapterSequence: z.number().int().positive().optional(),
}).superRefine((payload, context) => {
  const hasTaxonomy = payload.narrativeKind !== undefined
    || payload.scale !== undefined
    || payload.plantChapterSequence !== undefined
    || payload.payoffChapterSequence !== undefined
  const action = payload.action
    ?? (payload.content !== undefined || hasTaxonomy ? "update_content" : undefined)
  if (action === undefined) {
    context.addIssue({
      code: "custom",
      message: "content, taxonomy fields, or action is required",
      path: ["action"],
    })
  }
  if (
    action === "update_content"
    && (payload.content === undefined || payload.content.trim().length === 0)
    && !hasTaxonomy
  ) {
    context.addIssue({
      code: "custom",
      message: "content or taxonomy fields required for update_content",
      path: ["content"],
    })
  }
  if (
    payload.plantChapterSequence !== undefined
    && payload.payoffChapterSequence !== undefined
    && payload.plantChapterSequence > payload.payoffChapterSequence
  ) {
    context.addIssue({
      code: "custom",
      message: "plantChapterSequence must be ≤ payoffChapterSequence",
      path: ["plantChapterSequence"],
    })
  }
})
export const deductionGoalsProgressSetPayloadSchema = projectSettingsReadPayloadSchema.extend({
  goalId: idSchema,
  chapterSequence: z.number().int().positive(),
  summary: z.string().trim().min(1).max(4_000),
  status: z.enum(["planned", "achieved", "partial", "missed"]).default("planned"),
})
export const deductionGoalsProposalApprovePayloadSchema = projectSettingsReadPayloadSchema.extend({
  proposalIds: z.array(idSchema).min(1).max(50),
})
export const deductionGoalsProposalRejectPayloadSchema = projectSettingsReadPayloadSchema.extend({
  proposalIds: z.array(idSchema).min(1).max(50),
})
export const deductionGoalsImportLegacyPayloadSchema = projectSettingsReadPayloadSchema.extend({
  goals: z.array(z.object({
    goalId: z.string().min(1),
    content: z.string().min(1).max(2_000),
    source: z.enum(["user", "agent"]),
    status: z.enum(["active", "completed", "pending"]),
    createdAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative().optional(),
  })).max(500),
})
export type DeductionGoalsListPayload = z.infer<typeof deductionGoalsListPayloadSchema>
export type DeductionGoalsCreatePayload = z.infer<typeof deductionGoalsCreatePayloadSchema>
export type DeductionGoalsUpdatePayload = z.infer<typeof deductionGoalsUpdatePayloadSchema>
export type DeductionGoalsProgressSetPayload = z.infer<typeof deductionGoalsProgressSetPayloadSchema>
export type DeductionGoalsProposalApprovePayload = z.infer<typeof deductionGoalsProposalApprovePayloadSchema>
export type DeductionGoalsProposalRejectPayload = z.infer<typeof deductionGoalsProposalRejectPayloadSchema>
export type DeductionGoalsImportLegacyPayload = z.infer<typeof deductionGoalsImportLegacyPayloadSchema>

export const settingsExtractionListPayloadSchema = projectSettingsReadPayloadSchema.extend({
  taskId: idSchema,
})
export const settingsExtractionProposalApprovePayloadSchema = projectSettingsReadPayloadSchema.extend({
  taskId: idSchema,
  proposalIds: z.array(idSchema).min(1).max(50),
  reasonOverride: z.string().max(500).optional(),
})
export const settingsExtractionProposalRejectPayloadSchema = projectSettingsReadPayloadSchema.extend({
  taskId: idSchema,
  proposalIds: z.array(idSchema).min(1).max(50),
})
export type SettingsExtractionListPayload = z.infer<typeof settingsExtractionListPayloadSchema>
export type SettingsExtractionProposalApprovePayload = z.infer<typeof settingsExtractionProposalApprovePayloadSchema>
export type SettingsExtractionProposalRejectPayload = z.infer<typeof settingsExtractionProposalRejectPayloadSchema>

export const settingsLineageListPayloadSchema = projectSettingsReadPayloadSchema.extend({
  relativePath: z.string().min(1).max(500),
  limit: z.number().int().positive().max(200).optional(),
})
export const settingsLineageGetCommitPayloadSchema = projectSettingsReadPayloadSchema.extend({
  commitId: idSchema,
})
export const settingsLineageHeadMetaPayloadSchema = projectSettingsReadPayloadSchema.extend({
  relativePath: z.string().min(1).max(500),
})
export const settingsLineagePathsPayloadSchema = projectSettingsReadPayloadSchema
export const settingsLineageReadAsOfPayloadSchema = projectSettingsReadPayloadSchema.extend({
  relativePath: z.string().min(1).max(500),
  chapterSequence: z.number().int().positive(),
})
export const settingsLineageRestoreAsCurrentPayloadSchema = projectSettingsReadPayloadSchema.extend({
  commitId: idSchema,
  confirmPhrase: z.string().min(1).max(40),
})
export const settingsLineageAnnotatePayloadSchema = projectSettingsReadPayloadSchema.extend({
  commitId: idSchema,
  storyTime: z.string().max(200).nullable().optional(),
  summary: z.string().max(500).nullable().optional(),
})
export type SettingsLineageListPayload = z.infer<typeof settingsLineageListPayloadSchema>
export type SettingsLineageGetCommitPayload = z.infer<typeof settingsLineageGetCommitPayloadSchema>
export type SettingsLineageHeadMetaPayload = z.infer<typeof settingsLineageHeadMetaPayloadSchema>
export type SettingsLineagePathsPayload = z.infer<typeof settingsLineagePathsPayloadSchema>
export type SettingsLineageReadAsOfPayload = z.infer<typeof settingsLineageReadAsOfPayloadSchema>
export type SettingsLineageRestoreAsCurrentPayload = z.infer<typeof settingsLineageRestoreAsCurrentPayloadSchema>
export type SettingsLineageAnnotatePayload = z.infer<typeof settingsLineageAnnotatePayloadSchema>

export const synopsisStagingPromoteListPayloadSchema = projectSettingsReadPayloadSchema.extend({
  sessionId: idSchema.optional(),
})
export const synopsisStagingPromoteApprovePayloadSchema = projectSettingsReadPayloadSchema.extend({
  proposalIds: z.array(idSchema).min(1).max(50),
  reasonOverride: z.string().max(500).optional(),
})
export const synopsisStagingPromoteRejectPayloadSchema = projectSettingsReadPayloadSchema.extend({
  proposalIds: z.array(idSchema).min(1).max(50),
})
export type SynopsisStagingPromoteListPayload = z.infer<typeof synopsisStagingPromoteListPayloadSchema>
export type SynopsisStagingPromoteApprovePayload = z.infer<typeof synopsisStagingPromoteApprovePayloadSchema>
export type SynopsisStagingPromoteRejectPayload = z.infer<typeof synopsisStagingPromoteRejectPayloadSchema>

export const modelListPayloadSchema = z.object({
  apiProtocol: modelApiProtocolSchema.optional(),
  proxyUrl: modelProxyUrlSchema.optional(),
  baseUrl: z.url(),
  apiKey: z.string().trim().min(1).max(4096),
})
export type ModelListPayload = z.infer<typeof modelListPayloadSchema>

export const modelCatalogRequestSchema = z.object({
  apiProtocol: modelApiProtocolSchema.optional(),
  proxyUrl: modelProxyUrlSchema.optional(),
  baseUrl: z.url(),
  credentialRef: z.string().trim().min(1).max(300),
  apiKey: z.string().max(4096).optional(),
})
export type ModelCatalogRequest = z.infer<typeof modelCatalogRequestSchema>

export const modelDescriptorSchema = z.object({
  id: z.string().trim().min(1),
  ownedBy: z.string().trim().min(1).optional(),
})
export type ModelDescriptor = z.infer<typeof modelDescriptorSchema>

export const modelListResultSchema = z.object({
  models: z.array(modelDescriptorSchema),
})
export type ModelListResult = z.infer<typeof modelListResultSchema>

export const modelProfileIdSchema = z.string().trim().min(1).max(200)
export const modelProfileSchema = z.object({
  id: modelProfileIdSchema,
  name: z.string().trim().min(1).max(200),
  baseUrl: z.url(),
  model: z.string().trim().min(1).max(200),
  credentialRef: z.string().trim().min(1).max(300),
  apiProtocol: modelApiProtocolSchema.default("openai_chat_completions"),
  contextWindowTokens: z.number().int().positive().default(1_000_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  thinkingModeEnabled: z.boolean().default(true),
  reasoningEffort: deepSeekReasoningEffortSchema.default("high"),
  jsonModeEnabled: z.boolean().default(true),
  jsonModeParameters: jsonModeParametersSchema.optional(),
  disableResponseStorage: z.boolean().default(true),
  serviceTier: modelServiceTierSchema.default("auto"),
})
export type ModelProfile = z.infer<typeof modelProfileSchema>

export const modelProfileDraftSchema = modelProfileSchema.extend({
  apiKey: z.string().max(4096),
  hasApiKey: z.boolean(),
})
export const modelProfilesDraftSavePayloadSchema = z.object({
  profiles: z.array(modelProfileDraftSchema).min(1).max(50),
  activeProfileId: modelProfileIdSchema,
}).superRefine((value, context) => {
  if (!value.profiles.some((profile) => profile.id === value.activeProfileId)) {
    context.addIssue({ code: "custom", path: ["activeProfileId"], message: "Active model profile does not exist" })
  }
})
export type ModelProfileDraft = z.infer<typeof modelProfileDraftSchema>
export type ModelProfilesDraftSavePayload = z.infer<typeof modelProfilesDraftSavePayloadSchema>

export const modelProfilesReadPayloadSchema = z.object({})
export const modelProfilesSavePayloadSchema = z.object({
  profiles: z.array(modelProfileSchema).min(1).max(50),
  activeProfileId: modelProfileIdSchema,
}).superRefine((value, context) => {
  if (!value.profiles.some((profile) => profile.id === value.activeProfileId)) {
    context.addIssue({ code: "custom", path: ["activeProfileId"], message: "Active model profile does not exist" })
  }
})
export type ModelProfilesSavePayload = z.infer<typeof modelProfilesSavePayloadSchema>
export type ModelProfilesReadResult = Readonly<{
  profiles: readonly ModelProfile[]
  activeProfileId: string
}>

export const GRAPH_NEIGHBORHOOD_MAX_ANCHORS = 64
export const GRAPH_NEIGHBORHOOD_MAX_REQUEST_ANCHORS = 4_000

export const graphNeighborhoodPayloadSchema = z.object({
  projectId: idSchema,
  workspaceRootRef: z.string().min(1),
  anchorIds: z.array(graphObjectIdSchema).min(1).max(GRAPH_NEIGHBORHOOD_MAX_REQUEST_ANCHORS),
  anchorOffset: z.number().int().nonnegative().default(0),
  direction: z.enum(["out", "in", "both"]).default("both"),
  maxDepth: z.number().int().min(1).max(8).default(2),
  maxNodes: z.number().int().min(1).max(2_000).default(48),
  maxLinks: z.number().int().min(1).max(4_000).default(96),
})
export type GraphNeighborhoodPayload = z.infer<typeof graphNeighborhoodPayloadSchema>

export const folioHostEnsurePayloadSchema = projectSettingsReadPayloadSchema.extend({
  host: z.enum(["starseafolio", "codex", "claude"]).default("starseafolio"),
})
export type FolioHostEnsurePayload = z.infer<typeof folioHostEnsurePayloadSchema>

export const folioUiStateReadPayloadSchema = projectSettingsReadPayloadSchema
export type FolioUiStateReadPayload = z.infer<typeof folioUiStateReadPayloadSchema>

export const folioActionEnqueuePayloadSchema = projectSettingsReadPayloadSchema.extend({
  actionId: z.string().min(1).optional(),
  name: z.enum([
    "creationDesk.send",
    "creationDesk.choose",
    "publish.confirm",
    "graph.cancel",
    "graph.rerun",
    "graph.continue",
  ]),
  input: z.record(z.string(), z.unknown()).default({}),
  drain: z.boolean().default(true),
  model: modelSelectionSchema.optional(),
})
export type FolioActionEnqueuePayload = z.infer<typeof folioActionEnqueuePayloadSchema>

export const folioActionDrainPayloadSchema = projectSettingsReadPayloadSchema
export type FolioActionDrainPayload = z.infer<typeof folioActionDrainPayloadSchema>

export const backendPayloadSchemas = {
  "project.create": projectCreatePayloadSchema,
  "project.exportZip": projectExportZipPayloadSchema,
  "project.exportLightZip": projectExportZipPayloadSchema,
  "project.exportProgress": projectExportProgressPayloadSchema,
  "project.importZip": projectImportZipPayloadSchema,
  "project.open": projectWorkspacePayloadSchema,
  "project.list": projectListPayloadSchema,
  "project.syncBarrier": projectListPayloadSchema,
  "project.replica": z.record(z.string(), z.unknown()),
  "project.rename": projectRenamePayloadSchema,
  "project.metadata.read": projectSettingsReadPayloadSchema,
  "project.delete": projectDeletePayloadSchema,
  "project.refreshWorkMetadata": projectRefreshWorkMetadataPayloadSchema,
  "project.validate": projectWorkspacePayloadSchema,
  "project.settings.read": projectSettingsReadPayloadSchema,
  "project.settings.save": projectSettingsSavePayloadSchema,
  "workspace.list": projectWorkspacePayloadSchema,
  "workspace.read": workspaceReadPayloadSchema,
  "workspace.save": workspaceSavePayloadSchema,
  "workspace.character.update": workspaceCharacterUpdatePayloadSchema,
  "workspace.delete": workspaceDeletePayloadSchema,
  "workspace.createDirectory": workspaceCreateDirectoryPayloadSchema,
  "workspace.importFiles": workspaceImportFilesPayloadSchema,
  "workspace.importFolder": workspaceImportFolderPayloadSchema,
  "chapter.list": chapterListPayloadSchema,
  "chapter.read": chapterReadPayloadSchema,
  "chapter.resolve": chapterResolvePayloadSchema,
  "chapter.resolveByPath": chapterResolveByPathPayloadSchema,
  "chapter.readRevision": chapterReadRevisionPayloadSchema,
  "chapter.findActiveRevision": chapterFindActiveRevisionPayloadSchema,
  "chapter.startRevision": chapterStartRevisionPayloadSchema,
  "chapter.draft.start": chapterStartDraftPayloadSchema,
  "chapter.draft.list": chapterListPayloadSchema,
  "chapter.updateRevision": chapterUpdateRevisionPayloadSchema,
  "chapter.reviewRevision": chapterReviewRevisionPayloadSchema,
  "chapter.submitRevision": chapterSubmitRevisionPayloadSchema,
  "chapter.graphRevision.list": graphRevisionListPayloadSchema,
  "chapter.graphRevision.cancel": chapterRetireRevisionPayloadSchema,
  "chapter.graphRevision.retry": chapterGraphRevisionRetryPayloadSchema,
  "chapter.retireRevision": chapterRetireRevisionPayloadSchema,
  "chapter.revision.draftVersion.list": chapterDraftVersionListPayloadSchema,
  "chapter.revision.draftVersion.read": chapterDraftVersionReadPayloadSchema,
  "chapter.revision.draftVersion.append": chapterDraftVersionAppendPayloadSchema,
  "chapter.revision.draftVersion.restore": chapterDraftVersionRestorePayloadSchema,
  "synopsis.conversation.start": synopsisConversationStartPayloadSchema,
  "synopsis.conversation.list": synopsisConversationListPayloadSchema,
  "synopsis.conversation.setFocus": synopsisConversationSetFocusPayloadSchema,
  "synopsis.conversation.send": synopsisConversationSendPayloadSchema,
  "synopsis.conversation.refreshChoices": synopsisConversationRefreshChoicesPayloadSchema,
  "synopsis.conversation.discardLastUserTurn": synopsisConversationDiscardLastUserTurnPayloadSchema,
  "synopsis.conversation.deleteTurn": synopsisConversationDeleteTurnPayloadSchema,
  "synopsis.conversation.restoreTurn": synopsisConversationRestoreTurnPayloadSchema,
  "synopsis.conversation.acknowledgeBudget": synopsisConversationAcknowledgeBudgetPayloadSchema,
  "synopsis.conversation.streamPeek": synopsisConversationStreamPeekPayloadSchema,
  "synopsis.conversation.answerQuestion": synopsisConversationAnswerQuestionPayloadSchema,
  "synopsis.conversation.contextUsage": synopsisConversationContextUsagePayloadSchema,
  "synopsis.conversation.resolveTurnInput": synopsisResolveTurnInputPayloadSchema,
  "synopsis.conversation.beginTurn": synopsisBeginTurnPayloadSchema,
  "synopsis.staging.promote.list": synopsisStagingPromoteListPayloadSchema,
  "synopsis.staging.promote.approve": synopsisStagingPromoteApprovePayloadSchema,
  "synopsis.staging.promote.reject": synopsisStagingPromoteRejectPayloadSchema,
  "chapter.synopsis.get": chapterSynopsisGetPayloadSchema,
  "chapter.workflowGate.get": chapterWorkflowGateGetPayloadSchema,
  "deduction.goals.list": deductionGoalsListPayloadSchema,
  "deduction.goals.create": deductionGoalsCreatePayloadSchema,
  "deduction.goals.update": deductionGoalsUpdatePayloadSchema,
  "deduction.goals.progress.set": deductionGoalsProgressSetPayloadSchema,
  "deduction.goals.proposal.approve": deductionGoalsProposalApprovePayloadSchema,
  "deduction.goals.proposal.reject": deductionGoalsProposalRejectPayloadSchema,
  "deduction.goals.importLegacy": deductionGoalsImportLegacyPayloadSchema,
  "settings.extraction.list": settingsExtractionListPayloadSchema,
  "settings.extraction.proposal.approve": settingsExtractionProposalApprovePayloadSchema,
  "settings.extraction.proposal.reject": settingsExtractionProposalRejectPayloadSchema,
  "settings.lineage.list": settingsLineageListPayloadSchema,
  "settings.lineage.getCommit": settingsLineageGetCommitPayloadSchema,
  "settings.lineage.headMeta": settingsLineageHeadMetaPayloadSchema,
  "settings.lineage.paths": settingsLineagePathsPayloadSchema,
  "settings.lineage.readAsOf": settingsLineageReadAsOfPayloadSchema,
  "settings.lineage.restoreAsCurrent": settingsLineageRestoreAsCurrentPayloadSchema,
  "settings.lineage.annotate": settingsLineageAnnotatePayloadSchema,
  "model.list": modelListPayloadSchema,
  "model.profiles.read": modelProfilesReadPayloadSchema,
  "model.profiles.save": modelProfilesSavePayloadSchema,
  "graph.neighborhood": graphNeighborhoodPayloadSchema,
  "folio.host.ensure": folioHostEnsurePayloadSchema,
  "folio.uiState.read": folioUiStateReadPayloadSchema,
  "folio.action.enqueue": folioActionEnqueuePayloadSchema,
  "folio.action.drain": folioActionDrainPayloadSchema,
  "turn.start": turnStartPayloadSchema,
  "turn.resume": turnResumePayloadSchema,
  "turn.recoverable.list": turnRecoverableTasksPayloadSchema,
  "turn.latest.get": turnLatestGetPayloadSchema,
  "turn.list": turnRecoverableTasksPayloadSchema,
  "turn.pause": taskPayloadSchema,
  "turn.cancel": taskPayloadSchema,
  "turn.status": taskPayloadSchema,
  "turn.metrics.reset": turnMetricsResetPayloadSchema,
  "world.query": worldQueryPayloadSchema,
  "world.evolve": worldEvolvePayloadSchema,
  "world.evolution.list": worldEvolutionListPayloadSchema,
  "history.list": historyListPayloadSchema,
  "history.branches": historyBranchesPayloadSchema,
  "history.saveManual": historySaveManualPayloadSchema,
  "history.returnPreviousRound": historyReturnPreviousRoundPayloadSchema,
  "history.continueFrom": historyEntryOperationPayloadSchema,
  "history.restore": historyEntryOperationPayloadSchema,
  "history.retention.preview": historyRetentionPreviewPayloadSchema,
} as const
