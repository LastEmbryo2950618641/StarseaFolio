import {
  phaseRequestEnvelopeSchema,
  phaseResultEnvelopeSchema,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  type ProjectId,
  type ProjectSettings,
  type ChapterNarrativeIntent,
  type ConversationArchiveQuery,
  type CharacterFieldValue,
  type CreationDeskSettingsUpdate,
  type DiscussCustomProceedGates,
  type DiscussFocusKind,
  type DiscussProceedMode,
  type DiscussProceedProgress,
  type DiscussProceedStage,
  DISCUSS_PIPELINE_STAGE_LABELS,
  VOLUME_LIFECYCLE_LABELS,
  buildVolumeLifecycle,
  isVolumeColdStartPhase,
  resolveDiscussPipelineStage,
  resolveDiscussProceedMode,
  resolveProceedAutonomy,
  resolveProceedNextChapterAutonomy,
  type SynopsisConversationDeleteTurnResult,
  type SynopsisConversationListResult,
  type SynopsisConversationMessage,
  type SynopsisAuthorAnswer,
  type PendingSynopsisAuthorQuestion,
  type SynopsisConversationSendResult,
  type SetupInterviewAction,
  type SynopsisConversationSession,
  type SynopsisConversationStartResult,
  type SynopsisConversationStreamEdit,
  type SynopsisConversationStreamSnapshot,
  type SynopsisConversationStreamUsage,
  type SynopsisConversationBudgetAdvisory,
  type SynopsisConversationChoice,
  type SynopsisResolveTurnInputResult,
  type TurnHandoffBrief,
  type TurnMonitorPhaseSnapshot,
  type WorkspaceCatalogSnapshot,
  type DeductionGoal,
  type HookScheduleAudit,
  selectGoalsForChapterContext,
} from "@starseafolio/contracts"
import {
  compositionReviewCandidateSchema,
  consumeDiscussToolExclusiveStrip,
  synopsisDiscussArtifactSchema,
  type CompositionReviewCandidate,
  type RecordedCompositionReview,
  type DiscussTurnWriteScope,
  type SynopsisDiscussArtifact,
} from "@starseafolio/prompt-contracts"
import { defaultProjectSettings } from "@starseafolio/config"

import {
  buildContextBudgetContent,
  buildContextUsageBreakdown,
  CONTEXT_FOLD_SUMMARY_PROTOCOL,
  contextTokensAfterProviderUsage,
  executeWithContextCompaction,
  filterNovelContextExchangeMessages,
} from "../context/index.js"
import {
  assembleSynopsisPlaceholderDocument,
  assertUniqueVolumeSequence,
  DEFAULT_VOLUME_FOLDER_NAME,
  deriveChapterPublishPath,
  deriveOutlineMarkdownPath,
  deriveSynopsisMarkdownPath,
  deriveVolumeDirectoryPath,
  extractSynopsisTitleFromDocument,
  extractVolumeFolderNameFromPath,
  formatChapterSequenceLabel,
  countDraftBodyCharacters,
  digest,
  assembleChapterDocument,
  normalizeChapterHeading,
  readChapterBody,
  unwrapChapterDocument,
  pickPreferredVolumeFolderName,
  parseChapterSequenceFromLabel,
  parseOutlineMarkdownPath,
  parseSynopsisMarkdownPath,
  parseSynopsisTitleFromLabel,
  remapPathVolumeFolder,
  siblingPlanningMarkdownPath,
  isChapterBodyMarkdownPath,
  isOutlineMarkdownPath,
  isSynopsisPlaceholderDocument,
  isSynopsisMarkdownPath,
  validateSynopsisMarkdownPath,
  validateVolumeFolderName,
  assertWorkspaceMutationAllowed,
  authorBookMarkdownDirectory,
  normalizeWorkspacePath,
  assertWorkDescriptionWriteBatch,
  resolveDescriptionRulePaths,
  listDescriptionRuleFiles,
  NOVEL_MAJOR_CATEGORY_RULES_DIR,
  NOVEL_SUBCATEGORY_RULES_DIR,
  listWorkDescriptionRuleFiles,
  formatWorkDescriptionSystemPrompt,
  formatWorkDescriptionRuleEvidence,
  formatSelectedProseStyleSystemPrompt,
  DEFAULT_PROSE_STYLE_RULE_PATH,
  isProseStyleRulePath,
  isWorkDescriptionRulePath,
  isWritingDescriptionBaselinePath,
  normalizeWorkspaceRelativePath,
  assessWorkStyleMarkdown,
  workStyleVoiceExcerpt,
  WORK_STYLE_RULE_PATH,
} from "../../core/index.js"
import { renderRuntimePrompt } from "../../core/runtime-prompt.js"
import {
  applyColdStartStyleGate,
  resolveColdStartStyleSelectionPath,
} from "./cold-start-style-gate.js"
import {
  canProceedPastWorkStyleGate,
} from "../../core/workspace/work-style-gate-state.js"
import type { GoalProposalPayload } from "@starseafolio/contracts"
import { ModelTextOutputTruncatedError, type AIModelPort, type DraftVoiceReferences, type PhaseModelUsage, type PromptResourcePort, type TurnPhaseInput, type TurnReadEvidence, type TurnRetrievalGap } from "../turns/ports/ai-model-port.js"
import { WorkspaceVersionConflictError, type WorkspacePort, type InternalStorePort } from "../workspace/index.js"
import type { WorkspaceCatalogPort } from "../retrieval/ports/workspace-catalog.js"
import type { WebResearchPort } from "../retrieval/ports/web-research-port.js"
import type { ChapterResolveService } from "./chapter-resolve-service.js"
import {
  RevisionConflictError,
  RevisionInvalidStateError,
  type ChapterRevisionService,
} from "./chapter-revision-service.js"
import type { ChapterSynopsisService } from "./chapter-synopsis-service.js"
import type { DeductionGoalsService } from "./deduction-goals-service.js"
import type { StagingPromoteService } from "./staging-promote-service.js"
import type { SettingsLineageService } from "../settings/settings-lineage-service.js"
import type { SqliteChapterIndexRepository } from "../../infrastructure/sqlite/repositories/sqlite-chapter-index-repository.js"
import type { SqliteDocumentRepository } from "../../infrastructure/sqlite/repositories/sqlite-document-repository.js"
import { ChapterTemporalSourceResolver } from "./chapter-temporal-source-resolver.js"
import type { SqliteSynopsisConversationRepository } from "../../infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { runtimeLog } from "../../infrastructure/diagnostics/index.js"
import { synopsisConversationStreamHub } from "./synopsis-conversation-stream-hub.js"
import { ComposeProtocolError, composeSections, extractComposeIntentMarker, extractContinueTurnMarker, parseComposeFocusTag, parseComposeHostTags } from "./compose-artifact.js"
import { isVolumeChapterCapReached, isVolumeStarted, nextVolumeFolderName, readVolumeLifecycleState, saveVolumeLifecycleState, transitionVolumeLifecycle, volumeLifecycleStatePath } from "./volume-lifecycle-state.js"
import { parseComposeGoalProposals } from "./compose-goal-proposals.js"
import { parseComposeToolRequest } from "./compose-tool-request.js"
import { parseComposeStagingPromote } from "./compose-staging-promote.js"
import { composeVolumePlanArtifactFromText, firstVolumeFieldStatus, recoverFirstVolumeFields } from "./compose-volume-plan.js"
import { parseComposeWritingSettings } from "./compose-writing-settings.js"
import { buildComposeWorkStylePrompt, composeWorkStyleArtifactFromText } from "./compose-work-style.js"
import { extractBlock, parseCreativeSetupOutput, parseDiscussChoices } from "./creative-setup-output.js"
import { retainDiscussWrites, restoreDiscussWrites, type PendingDiscussWrites } from "./discuss-pending-artifact.js"
import { describeDiscussWrites, formatDiscussBlockNote } from "./discuss-block-note.js"
import {
  AGENT_MEMORY_INDEX_PATH,
  AUTHOR_MEMORY_PATH,
  projectAuthorMemory,
  stageAuthorMemory,
  truncateAgentMemoryIndex,
} from "./agent-memory.js"
import {
  collectDiscussReadEvidenceFromContext,
  compactDiscussContextHistory,
  computeDiscussBootstrapDigest,
  describeRequiredRetryStep,
  DISCUSS_ARCHIVE_NOTICE,
  DISCUSS_PROGRESS_PROTOCOL,
  DISCUSS_STEP_FAILURE_PROTOCOL,
  measureDiscussProgress,
  readDiscussStepFailures,
  toVisibleDiscussContextMessages,
} from "./discuss-session-context.js"
import {
  clearSynopsisSendCancellation,
  isSynopsisSendCancelled,
  markSynopsisSendCancelled,
  synopsisSendSignal,
  SynopsisSendCancelledError,
} from "./synopsis-send-cancellation.js"
import {
  acknowledgeSynopsisModelBudget,
  peekSynopsisModelBudgetAdvisory,
  recordSynopsisModelCall,
} from "./synopsis-model-budget-tracker.js"
import {
  buildInterruptedAssistantMessageFields,
  streamHasVisibleProgress,
} from "./synopsis-interrupted-turn.js"
import {
  alignTodosForChapterSequenceGate,
  alignTodosForToolExclusiveGate,
  discussChapterSequenceGateHint,
  DISCUSS_TODO_INCOMPLETE_HINT,
  DISCUSS_TODO_NO_PROGRESS_HINT,
  DISCUSS_TODO_REQUIRED_HINT,
  DISCUSS_TOOL_EXCLUSIVE_GATE_HINT,
  discussArtifactRequiresTodos,
  discussTodosAreSettled,
  discussTurnHasTodos,
  latestSavedDiscussTodos,
  isDiscussTodoBootstrapTool,
  isPrecedingChapterPublishGateError,
  partitionChapterDraftSequences,
  shouldRetryDeferredChapterDraft,
  settleToolGateTodos,
} from "./synopsis-todo-gate.js"
import {
  advanceTodoNoProgressStreak,
  resolveDiscussNoProgressGuardLimit,
  shouldIssueTodoLoopRepair,
  shouldStopTodoWriteLoop,
} from "./synopsis-discuss-guards.js"
import { normalizeThinkingDisplayText } from "./synopsis-thinking-text.js"
import { ChapterPatchError, type ChapterEditFailure } from "./chapter-file-tools-port.js"
import type { ChapterFileToolsPort } from "./chapter-file-tools-port.js"
import {
  executeSynopsisTool,
  isSynopsisToolAvailable,
  DESCRIBE_REQUIRED_MESSAGE,
  DraftRepairRequired,
  synopsisToolCatalog,
  type SynopsisEditDraftOp,
  type SynopsisEditDraftResult,
  type SynopsisToolContext,
  type SynopsisWorkflowToolCallbacks,
  type SynopsisWorkflowToolResult,
  type SynopsisWriteDraftResult,
  type SynopsisTemporaryDraftReceipt,
  type SynopsisWriteSynopsisInput,
  type SynopsisWriteOutlineResult,
  type SynopsisWriteSynopsisResult,
} from "./synopsis-workflow-tools.js"
import { DISCUSS_PROVIDER_TOOL_NAMES, parseDiscussNativeToolCall } from "./discuss-provider-tools.js"
import { authorReadRequests, authorToolReceipts, runPiChapterTurn } from "./pi-author-turn.js"
import {
  executeSynopsisWebReads,
} from "./synopsis-web-reads.js"
import {
  executeSynopsisWorkspaceReads,
  formatSynopsisSearchLabel,
  isPresentationRuleMarkdownPath,
  listUserRuleMarkdownPaths,
} from "./synopsis-workspace-reads.js"
import {
  executeSynopsisTemporalReads,
  formatTemporalSearchLabel,
  isTemporalReadRequest,
  MAX_TEMPORAL_READS_PER_ROUND,
  temporalSearchMeta,
} from "./synopsis-temporal-reads.js"
import {
  ARC_PLAN_STAGING_PATH,
  STAGING_FILE_KEYS,
  volumeOutlinePlanPath,
  evictStagingEntries,
  assertStagingMarkdownEdit,
  mergeStagingPatches,
  parseStagingEntries,
  serializeStagingEntries,
  stagingFileTitle,
  type StagingEntry,
  type StagingEntryPatch,
} from "./staging-entries.js"
import { chapterNarrativeIntentPhaseAppendix, chapterPresentationPhaseAppendix } from "../settings/chapter-narrative-intent-policy.js"
import {
  formatTurnHandoffSystemMessage,
} from "./turn-handoff.js"
import {
  incrementVolumePlanningWriteCount,
  parseVolumePlanningState,
  serializeVolumePlanningState,
  volumePlanningGateReady,
  volumePlanningMarkdownHasContent,
  type VolumePlanningState,
} from "./volume-planning-gate.js"
import { CreativeSetupCoordinator } from "./creative-setup-coordinator.js"
import { buildCreativeSetupPrompt, nextCreativeSetupField, type CreativeSetupState } from "./creative-setup-state.js"
import type { SqliteCreativeSetupRepository } from "../../infrastructure/sqlite/repositories/sqlite-creative-setup-repository.js"
import {
  detectsOriginalWorkContext,
  hasOriginalWorkEvidence,
  originalWorkEvidenceRepairHint,
  readOriginalWorkEvidenceStage,
} from "./original-work-evidence-gate.js"

function discussFailedModelUsage(error: unknown): PhaseModelUsage | undefined {
  if (typeof error !== "object" || error === null || !("usage" in error)) return undefined
  const usage = error.usage
  if (typeof usage !== "object" || usage === null || !("inputTokens" in usage) || !("outputTokens" in usage)
    || typeof usage.inputTokens !== "number" || typeof usage.outputTokens !== "number") return undefined
  return usage as PhaseModelUsage
}

export class SynopsisInvalidStateError extends Error {}
class FocusHandoffSkippedError extends Error {}

class VolumeRolloverConflictError extends SynopsisInvalidStateError {}

// In-memory only. A candidate is never a revision and expires with this author turn.
type DraftRepairSlot = { current?: { key: string; versionId: string; sourceDigest: string; chapter: number; body: string; heading: string; applied: number } }

function draftMetrics(body: string, presentation: SynopsisToolContext["presentation"]) {
  const charCount = countDraftBodyCharacters(body)
  return { baseDigest: digest(body), charCount, ...(presentation ? { minChars: presentation.minimumWordCount,
    maxChars: presentation.maximumWordCount, remainingChars: presentation.maximumWordCount - charCount } : {}) }
}

class DiscussDraftLengthError extends SynopsisInvalidStateError {
  constructor(chapterSequence: number, readonly count: number, readonly minimum: number, readonly maximum: number) {
    super(`第${String(chapterSequence)}章正文为 ${String(count)} 字，要求 ${String(minimum)}–${String(maximum)} 字（不含标题和空白）`)
  }
}

type DiscussFlushedPlanning = { synopsisBody?: string; outlineBody?: string }

type DiscussDraftChunkBuffer = Readonly<{
  chunks: readonly string[]
  heading?: string
  nextIndex: number
  receivedChars: number
}>

type ChapterDraftProposal = Readonly<{
  base: "body" | "draft"
  baseDraftVersionId?: string
  heading: string
  body: string
}>

type ChapterDraftProposalEntry = ChapterDraftProposal & Readonly<{
  chapterSequence: number
}>

type VolumeChapterPlan = Readonly<{
  chapterSequence: number
  chapterTitle?: string
  synopsisBody: string
  outlineBody: string
}>

type VolumePlanningContext = NonNullable<NonNullable<TurnPhaseInput["synopsisDiscuss"]>["volumePlanning"]>
type VolumeBoundaryAction = "start" | "end" | "revise"
const VOLUME_BOUNDARY_LABEL: Record<VolumeBoundaryAction, string> = { start: "卷始", end: "卷末", revise: "修订" }
const volumeBoundaryMarker = (action: VolumeBoundaryAction): string => `<volume-${action}/>`

export type SynopsisConversationServiceDependencies = SynopsisWorkflowToolCallbacks & Readonly<{
  continuityEvidence?: (sequence: number) => Promise<string>
  activity?: import("../work-activity.js").WorkActivity
  chapters: ChapterResolveService
  chapterFileTools: ChapterFileToolsPort
  revisions?: ChapterRevisionService
  chapterSynopsis: ChapterSynopsisService
  conversation: SqliteSynopsisConversationRepository
  creativeSetup: SqliteCreativeSetupRepository
  goals: DeductionGoalsService
  stagingPromote: StagingPromoteService
  settingsLineage: SettingsLineageService
  chapterIndex: SqliteChapterIndexRepository
  documents: SqliteDocumentRepository
  internalStore: InternalStorePort
  chapterTemporal: ChapterTemporalSourceResolver
  workspace: WorkspacePort
  catalog: WorkspaceCatalogPort
  prompts: PromptResourcePort
  webResearch?: WebResearchPort
  readProjectSettings?: () => Promise<ProjectSettings>
  readDisplayName?: () => Promise<string>
  readWorkDescription?: () => Promise<string>
  readTurnMonitor?: () => Promise<Readonly<{
    taskId: string
    status: string
    phases: readonly TurnMonitorPhaseSnapshot[]
  }> | undefined>
  /** Wait for in-flight graph revision publication; true when nothing is pending. */
  waitForPendingPublications?: (input: Readonly<{ timeoutMs: number; signal?: AbortSignal }>) => Promise<boolean>
  createId: () => string
  now: () => number
}>

type DiscussConfirmationDecision = import("@starseafolio/contracts").DiscussWriteDecision
type DiscussConfirmationCheckpoint = (summary: string, signal?: AbortSignal) => Promise<boolean>
type DiscussSendResponse = Readonly<{
  respond: (result: SynopsisConversationSendResult) => void
  fail: (error: unknown) => void
}>
type DiscussPendingConfirmation = Readonly<{
  id: string
  workspaceRootRef: string
  sessionId: string
  chapterSequence: number
  messageId: string
  content: string
  choices: SynopsisConversationChoice[]
  respond: (approved: boolean, response?: DiscussSendResponse) => void
}>
const pendingDiscussConfirmations = new Map<ProjectId, DiscussPendingConfirmation>()
// The HTTP/RPC reply may already have returned a confirmation card while its original
// send is still running. Keep its actual completion separate from each client reply.
const activeDiscussSends = new Map<ProjectId, {
  workspaceRootRef: string
  done: Promise<void>
  activity: ReturnType<NonNullable<SynopsisConversationServiceDependencies["activity"]>["begin"]> | undefined
}>()

type SynopsisConversationSendInput = Parameters<SynopsisConversationService["sendTurn"]>[0]

export class SynopsisConversationService {

  public constructor(private readonly dependencies: SynopsisConversationServiceDependencies) {}

  private async writeChapterFile(content: string, signal?: AbortSignal): Promise<string> {
    return this.dependencies.chapterFileTools.write(content, signal)
  }

  /** Confirmation controls have exactly the lifetime of their in-memory callback, not of the book or its ZIP. */
  private withLiveConfirmation(
    scope: Readonly<{ projectId: ProjectId; workspaceRootRef: string }>, messages: readonly SynopsisConversationMessage[],
  ): SynopsisConversationMessage[] {
    const pending = pendingDiscussConfirmations.get(scope.projectId)
    if (pending === undefined || pending.workspaceRootRef !== scope.workspaceRootRef) return [...messages]
    return messages.map(m => m.messageId === pending.messageId && m.sessionId === pending.sessionId
      ? { ...m, content: pending.content, choices: [...pending.choices] } : m)
  }

  private async projectMessages(scope: Readonly<{ projectId: ProjectId; workspaceRootRef: string }>): Promise<SynopsisConversationMessage[]> {
    return this.withLiveConfirmation(scope, await this.dependencies.conversation.listMessagesForProject(scope.projectId))
  }

  public async list(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
  }>): Promise<SynopsisConversationListResult> {
    const usage = await this.hydrateDiscussUsage(input.projectId)
    const session = await this.dependencies.conversation.findActiveSession(input.projectId)
    const messages = await this.projectMessages(input)
    if (session === undefined) {
      return {
        messages: [...messages],
        ...(usage === undefined ? {} : { usage }),
      }
    }
    const reconciled = await this.reconcileSessionSynopsisPath(input.workspaceRootRef, session)
    const proceedProgress = await this.syncProceedProgressFromMaterials({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      session: reconciled,
    })
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, reconciled),
      messages: [...messages],
      ...(usage === undefined ? {} : { usage }),
      proceedProgress,
    }
  }

  private async resolveTurnEditSession(input: Readonly<{
    projectId: ProjectId
    sessionId?: string | undefined
  }>): Promise<SynopsisConversationSession | undefined> {
    if (input.sessionId === undefined) {
      return await this.dependencies.conversation.findActiveSession(input.projectId)
    }
    const session = await this.dependencies.conversation.findSession(input.sessionId)
    return session?.projectId === input.projectId ? session : undefined
  }

  /**
   * Soft-delete one discuss turn: the clicked bubble, its paired reply, and the
   * durable discuss-context rows produced in the same turn window. Both stores
   * keep the rows (hidden) so restoreTurn can give the user a real undo.
   */
  public async deleteTurn(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string | undefined
    messageId: string
  }>): Promise<SynopsisConversationDeleteTurnResult> {
    const session = await this.resolveTurnEditSession(input)
    if (session === undefined) throw new SynopsisInvalidStateError("会话不存在或已过期，请刷新后重试")
    const messages = await this.dependencies.conversation.listMessages(session.sessionId)
    const index = messages.findIndex((message) => message.messageId === input.messageId)
    if (index < 0) throw new SynopsisInvalidStateError("这条消息已不存在，请刷新后重试")
    const target = messages[index]
    if (target === undefined || target.hidden === true) {
      throw new SynopsisInvalidStateError("这条消息已被删除，无需重复操作")
    }
    if (target.role === "system") throw new SynopsisInvalidStateError("系统消息不能删除")
    let start = index
    while (start > 0 && messages[start]?.role !== "user") start -= 1
    if (messages[start]?.role !== "user") start = index
    let end = start + 1
    while (end < messages.length && messages[end]?.role !== "user") end += 1
    const deletedMessageIds = messages.slice(start, end)
      .filter((message) => message.role !== "system" && message.hidden !== true)
      .map((message) => message.messageId)
    const fromCreatedAtMs = messages[start]?.createdAtMs ?? target.createdAtMs
    const deletedContextIds = [...await this.dependencies.conversation.listDiscussContextIdsInWindow(
      session.sessionId,
      fromCreatedAtMs,
      messages[end]?.createdAtMs,
    )]
    await this.dependencies.conversation.setMessagesHidden(session.sessionId, deletedMessageIds, true)
    await this.dependencies.conversation.hideDiscussContextMessages(
      session.sessionId,
      deletedContextIds,
      this.dependencies.now(),
    )
    return {
      ...await this.list({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef }),
      deletedMessageIds,
      deletedContextIds,
    }
  }

  /** Undo of deleteTurn; only the ids returned by deleteTurn are unhidden. */
  public async restoreTurn(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string | undefined
    messageIds: readonly string[]
    contextIds: readonly string[]
  }>): Promise<SynopsisConversationListResult> {
    const session = await this.resolveTurnEditSession(input)
    if (session === undefined) throw new SynopsisInvalidStateError("会话不存在或已过期，请刷新后重试")
    await this.dependencies.conversation.setMessagesHidden(session.sessionId, [...input.messageIds], false)
    await this.dependencies.conversation.unhideDiscussContextMessages(session.sessionId, [...input.contextIds])
    return await this.list({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef })
  }

  public async listInheritedReadEvidence(projectId: ProjectId): Promise<readonly TurnReadEvidence[]> {
    const session = await this.dependencies.conversation.findActiveSession(projectId)
    if (session === undefined) return []
    const messages = await this.dependencies.conversation.listDiscussContextMessages(session.sessionId)
    return collectDiscussReadEvidenceFromContext(messages)
  }

  public async start(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    title?: string
  }>): Promise<SynopsisConversationStartResult> {
    const usage = await this.hydrateDiscussUsage(input.projectId)
    const existing = await this.dependencies.conversation.findActiveSession(input.projectId)
    if (existing !== undefined) {
      const messages = await this.projectMessages(input)
      const reconciled = await this.reconcileSessionSynopsisPath(input.workspaceRootRef, existing)
      const proceedProgress = await this.syncProceedProgressFromMaterials({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        session: reconciled,
      })
      return {
        session: await this.withVolumeLifecycle(input.workspaceRootRef, reconciled),
        messages: [...messages],
        ...(usage === undefined ? {} : { usage }),
        proceedProgress,
      }
    }
    const fromIndex = await this.dependencies.chapters.nextChapterSequence(input.projectId)
    const chapterSequence = fromIndex
    const claimed = await this.findExistingSynopsisForSequence(input.workspaceRootRef, chapterSequence)
    const title = input.title?.trim()
      || claimed?.title
      || ""
    const existingVolumes = await this.dependencies.workspace.listVolumeFolderNames(input.workspaceRootRef)
    const preferredVolume = pickPreferredVolumeFolderName(existingVolumes) ?? DEFAULT_VOLUME_FOLDER_NAME
    const synopsisPath = claimed?.path
      ?? deriveSynopsisMarkdownPath(chapterSequence, title, preferredVolume)
    const claimedSynopsisMarkdown = claimed === undefined
      ? ""
      : await this.readSynopsisFile(input.workspaceRootRef, synopsisPath)
    const claimedOutlinePath = siblingPlanningMarkdownPath(synopsisPath, "outline")
    const claimedOutlineMarkdown = claimedOutlinePath === undefined
      ? ""
      : await this.readSynopsisFile(input.workspaceRootRef, claimedOutlinePath)
    if (claimed === undefined) {
      const placeholder = assembleSynopsisPlaceholderDocument(chapterSequence, title)
      await this.dependencies.workspace.saveSynopsisMarkdown(input.workspaceRootRef, synopsisPath, placeholder)
    }
    const nowMs = this.dependencies.now()
    const sessionId = this.dependencies.createId()
    const session = await this.dependencies.conversation.createSession({
      sessionId,
      projectId: input.projectId,
      chapterSequence,
      synopsisPath,
      title: title.length === 0 ? formatChapterSequenceLabel(chapterSequence) : title,
      synopsisContentState: hasPlanningContent(claimedSynopsisMarkdown, true) ? "manual_modified" : "empty",
      outlineContentState: hasPlanningContent(claimedOutlineMarkdown, false) ? "manual_modified" : "empty",
      createdAtMs: nowMs,
    })
    runtimeLog("debug", "synopsis-conversation", "started", {
      projectId: input.projectId,
      sessionId,
      chapterSequence,
      synopsisPath,
      claimed: claimed !== undefined,
    })
    const messages = await this.projectMessages(input)
    const proceedProgress = await this.syncProceedProgressFromMaterials({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      session,
    })
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, session),
      messages: [...messages],
      ...(usage === undefined ? {} : { usage }),
      proceedProgress,
    }
  }

  /** Move the focus after a confirmed publication, provided the author is still on that chapter. */
  public async handoffPublishedFocus(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId: string
    chapterSequence: number
    focusKind?: DiscussFocusKind
  }>): Promise<{ notice: string; nextFocusSequence?: number }> {
    const nextSequence = input.chapterSequence + 1
    try {
      const focused = await this.setFocus({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: nextSequence,
        focusKind: "plot_synopsis",
      }, input)
      return {
        notice: `创作焦点已切到第${focused.session.chapterSequence}章，等待作者的新章要求。`,
        nextFocusSequence: focused.session.chapterSequence,
      }
    } catch (error) {
      const notice = error instanceof FocusHandoffSkippedError ? error.message
        : `自动切换到第${nextSequence}章失败：${error instanceof Error ? error.message : String(error)}`
      return { notice }
    }
  }

  public async setFocus(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence?: number
    relativePath?: string
    focusKind?: DiscussFocusKind
    enterVolumeRevision?: boolean
    signal?: AbortSignal
  }>, expectedFocus?: Readonly<{ sessionId: string; chapterSequence: number; focusKind?: DiscussFocusKind }>): Promise<SynopsisConversationStartResult> {
    input.signal?.throwIfAborted()
    const chapterSequence = this.resolveFocusChapterSequence(input)
    if (chapterSequence > await this.dependencies.chapters.nextChapterSequence(input.projectId)) {
      throw new SynopsisInvalidStateError("当前章尚未经过图修订发布为正文，不能进入下一章")
    }
    const session = expectedFocus === undefined ? await this.ensureActiveSession(input.projectId, input.workspaceRootRef)
      : await this.dependencies.conversation.findActiveSession(input.projectId)
    if (session === undefined || (expectedFocus !== undefined && (session.sessionId !== expectedFocus.sessionId
      || session.chapterSequence !== expectedFocus.chapterSequence
      || (expectedFocus.focusKind !== undefined && session.focusKind !== expectedFocus.focusKind)))) {
      throw new FocusHandoffSkippedError("创作焦点已由作者切换，保留当前焦点。")
    }
    if (input.enterVolumeRevision && session.chapterSequence === chapterSequence) {
      const folder = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
      await this.enterHistoricalVolumeRevision(input.workspaceRootRef, folder)
    }
    const focusKind = input.focusKind
      ?? this.resolveFocusKindFromPath(input.relativePath)
      ?? session.focusKind
      ?? "plot_synopsis"
    if (session.chapterSequence === chapterSequence && session.focusKind === focusKind) {
      const usage = await this.hydrateDiscussUsage(input.projectId)
      const messages = await this.projectMessages(input)
      const reconciled = await this.reconcileSessionSynopsisPath(input.workspaceRootRef, session)
      const proceedProgress = await this.syncProceedProgressFromMaterials({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        session: reconciled,
      })
      return {
        session: await this.withVolumeLifecycle(input.workspaceRootRef, reconciled),
        messages: [...messages],
        ...(usage === undefined ? {} : { usage }),
        proceedProgress,
      }
    }
    if (session.chapterSequence === chapterSequence) {
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        focusKind,
        updatedAtMs: this.dependencies.now(),
      })
      const usage = await this.hydrateDiscussUsage(input.projectId)
      const messages = await this.projectMessages(input)
      const focused = await this.dependencies.conversation.findSession(session.sessionId)
      const reconciled = await this.reconcileSessionSynopsisPath(
        input.workspaceRootRef,
        focused ?? { ...session, focusKind },
      )
      const proceedProgress = await this.syncProceedProgressFromMaterials({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        session: reconciled,
      })
      return {
        session: await this.withVolumeLifecycle(input.workspaceRootRef, reconciled),
        messages: [...messages],
        ...(usage === undefined ? {} : { usage }),
        proceedProgress,
      }
    }
    let claimed = await this.findExistingSynopsisForSequence(input.workspaceRootRef, chapterSequence)
    const existingVolumes = await this.dependencies.workspace.listVolumeFolderNames(input.workspaceRootRef)
    const currentVolume = await this.readFocusedVolume(input.workspaceRootRef, session)
    const indexed = await this.dependencies.chapterIndex.findBySequence(input.projectId, chapterSequence)
    const claimedVolume = extractVolumeFolderNameFromPath(indexed?.currentPublishPath ?? claimed?.path ?? "")
    const forward = chapterSequence > session.chapterSequence
    const editingPublishedVolume = input.enterVolumeRevision === true && indexed !== undefined
      && claimedVolume !== undefined && claimedVolume !== currentVolume.folder
    const crossesCap = forward && !editingPublishedVolume && isVolumeChapterCapReached(currentVolume.plan, chapterSequence)
      && (claimedVolume === undefined || claimedVolume === currentVolume.folder || currentVolume.state?.endedAtMs === undefined)
    if (crossesCap && currentVolume.state?.endedAtMs === undefined) {
      if (expectedFocus !== undefined) throw new FocusHandoffSkippedError("本卷已达章节上限，标记卷末后才能进入下一章。")
      throw new SynopsisInvalidStateError("本卷已达章节上限。AI 必须先提交 <volume-end/> 标记卷末，才能进入下一章。")
    }
    const nextVolume = crossesCap ? nextVolumeFolderName(currentVolume.folder, existingVolumes) : undefined
    if (nextVolume !== undefined && claimedVolume !== undefined && claimedVolume !== nextVolume) {
      const placeholder = claimed !== undefined && indexed === undefined && !claimed.title?.trim()
        && isSynopsisPlaceholderDocument(await this.readSynopsisFile(input.workspaceRootRef, claimed.path))
      if (!placeholder || claimed === undefined) {
        throw new VolumeRolloverConflictError(`第 ${String(chapterSequence)} 章已有卷归属，请先处理归属再切至「${nextVolume}」。`)
      }
      const outline = siblingPlanningMarkdownPath(claimed.path, "outline")
      if (outline !== undefined && (await this.readSynopsisFile(input.workspaceRootRef, outline)).trim()) {
        throw new VolumeRolloverConflictError(`第 ${String(chapterSequence)} 章已有细纲，请先处理卷归属，再切至「${nextVolume}」。`)
      }
      input.signal?.throwIfAborted()
      await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, claimed.path)
      claimed = undefined
    }
    const preferredVolume = nextVolume ?? claimedVolume ?? currentVolume.folder
    if (input.enterVolumeRevision) await this.enterHistoricalVolumeRevision(input.workspaceRootRef, preferredVolume)
    const title = claimed?.title?.trim()
      || ""
    const synopsisPath = claimed?.path
      ?? deriveSynopsisMarkdownPath(
        chapterSequence,
        title,
        preferredVolume,
      )
    input.signal?.throwIfAborted()
    if (claimed === undefined) {
      const placeholder = assembleSynopsisPlaceholderDocument(chapterSequence, title)
      await this.dependencies.workspace.saveSynopsisMarkdown(input.workspaceRootRef, synopsisPath, placeholder)
    }
    if (expectedFocus === undefined) await this.cancelPendingQuestion(input.projectId, input.workspaceRootRef, session.sessionId)
    input.signal?.throwIfAborted()
    const nowMs = this.dependencies.now()
    const changed = await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      chapterSequence,
      synopsisPath,
      title: title.length === 0 ? formatChapterSequenceLabel(chapterSequence) : title,
      focusKind,
      lastAgentDigest: null,
      lastOutlineAgentDigest: null,
      synopsisConfirmedAtMs: null,
      synopsisContentState: "empty",
      outlineContentState: "empty",
      draftContentState: "empty",
      draftVersionId: null,
      lastDraftDigest: null,
      updatedAtMs: nowMs,
    }, expectedFocus)
    if (!changed && expectedFocus !== undefined) {
      throw new FocusHandoffSkippedError("创作焦点已由作者切换，保留当前焦点。")
    }
    await this.cancelPendingQuestion(input.projectId, input.workspaceRootRef, session.sessionId)
    await this.dependencies.conversation.saveDiscussContextDigests({
      sessionId: session.sessionId,
      synopsisDigest: null,
      outlineDigest: null,
      bootstrapDigest: null,
      updatedAtMs: nowMs,
    })
    runtimeLog("debug", "synopsis-conversation", "set_focus", {
      projectId: input.projectId,
      sessionId: session.sessionId,
      fromSequence: session.chapterSequence,
      chapterSequence,
      focusKind,
      synopsisPath,
    })
    const usage = await this.hydrateDiscussUsage(input.projectId)
    const messages = await this.projectMessages(input)
    const focused = await this.dependencies.conversation.findSession(session.sessionId)
    const reconciled = await this.reconcileSessionSynopsisPath(
      input.workspaceRootRef,
      focused ?? { ...session, chapterSequence, synopsisPath, focusKind },
    )
    const proceedProgress = await this.syncProceedProgressFromMaterials({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      session: reconciled,
    })
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, reconciled),
      messages: [...messages],
      ...(usage === undefined ? {} : { usage }),
      proceedProgress,
    }
  }

  public peekStream(projectId: ProjectId, sessionId?: string): SynopsisConversationStreamSnapshot {
    const snapshot = synopsisConversationStreamHub.peek(projectId, sessionId)
    const budgetAdvisory = peekSynopsisModelBudgetAdvisory(projectId)
    return budgetAdvisory === undefined
      ? snapshot
      : { ...snapshot, budgetAdvisory }
  }

  public async answerQuestion(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId: string
    questionId: string
    answer: SynopsisAuthorAnswer
  }>): Promise<{ accepted: true }> {
    const session = await this.dependencies.conversation.findActiveSession(input.projectId)
    if (session?.sessionId !== input.sessionId || !synopsisConversationStreamHub.answerQuestion(
      input.projectId, input.workspaceRootRef, input.sessionId, session.chapterSequence, input.questionId, input.answer,
    )) {
      throw new SynopsisInvalidStateError("该提问已处理、已失效，或选项不属于这道题。")
    }
    return { accepted: true }
  }

  public async cancelPendingQuestion(projectId: ProjectId, workspaceRootRef: string, sessionId?: string): Promise<void> {
    const pending = pendingDiscussConfirmations.get(projectId)
    const waitingForWrite = pending?.workspaceRootRef === workspaceRootRef && (sessionId === undefined || pending.sessionId === sessionId)
    if (!waitingForWrite && !synopsisConversationStreamHub.hasPendingQuestion(projectId, workspaceRootRef, sessionId)) return
    await this.cancelActiveSend(projectId, workspaceRootRef)
  }

  public async cancelActiveSend(projectId: ProjectId, workspaceRootRef: string): Promise<void> {
    const active = activeDiscussSends.get(projectId)
    if (active?.workspaceRootRef !== workspaceRootRef) return
    markSynopsisSendCancelled(projectId)
    await active.done
  }

  public async contextUsage(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string
    contextWindowTokens?: number
  }>): Promise<Readonly<{
    sessionId?: string
    usedTokens: number
    maxTokens: number
    percent: number
    categories: ReturnType<typeof buildContextUsageBreakdown>["categories"]
    empty: boolean
  }>> {
    void input.workspaceRootRef
    const session = input.sessionId === undefined
      ? await this.dependencies.conversation.findActiveSession(input.projectId)
      : await this.dependencies.conversation.findSession(input.sessionId)
    const maxTokens = input.contextWindowTokens ?? 1_000_000
    if (session === undefined || session.projectId !== input.projectId) {
      return {
        usedTokens: 0,
        maxTokens,
        percent: 0,
        categories: [],
        empty: true,
      }
    }
    let messages = [...await this.dependencies.conversation.listDiscussContextMessages(session.sessionId)]
    const usage = await this.hydrateDiscussUsage(input.projectId)
    const breakdown = buildContextUsageBreakdown({
      messages,
      contextWindowTokens: maxTokens,
      ...(usage?.lastRequestInputTokens === undefined
        ? {}
        : { lastRequestInputTokens: usage.lastRequestInputTokens }),
    })
    return {
      sessionId: session.sessionId,
      usedTokens: breakdown.usedTokens,
      maxTokens: breakdown.maxTokens,
      percent: breakdown.percent,
      categories: breakdown.categories,
      empty: breakdown.empty,
    }
  }

  public acknowledgeBudget(input: Readonly<{ projectId: ProjectId }>): Readonly<{
    budgetAdvisory?: SynopsisConversationBudgetAdvisory
  }> {
    acknowledgeSynopsisModelBudget(input.projectId)
    const advisory = peekSynopsisModelBudgetAdvisory(input.projectId)
    return advisory === undefined ? {} : { budgetAdvisory: advisory }
  }

  public async send(input: SynopsisConversationSendInput & { discussWriteDecision?: DiscussConfirmationDecision }): Promise<SynopsisConversationSendResult> {
    const pending = pendingDiscussConfirmations.get(input.projectId)
    if (input.discussWriteDecision !== undefined) {
      if (pending === undefined || pending.id !== input.discussWriteDecision.confirmationId
        || pending.workspaceRootRef !== input.workspaceRootRef) {
        throw new SynopsisInvalidStateError("确认请求已失效，请重新发起原操作。")
      }
      const session = await this.dependencies.conversation.findActiveSession(input.projectId)
      if (pendingDiscussConfirmations.get(input.projectId) !== pending) {
        throw new SynopsisInvalidStateError("确认请求已处理。")
      }
      pendingDiscussConfirmations.delete(input.projectId)
      if (session?.sessionId !== pending.sessionId || session.chapterSequence !== pending.chapterSequence) {
        markSynopsisSendCancelled(input.projectId)
        pending.respond(false)
        throw new SynopsisInvalidStateError("确认请求的焦点章节已变化。")
      }
      const approved = input.discussWriteDecision.decision === "approve"
      return new Promise((respond, fail) => {
        pending.respond(approved, { respond, fail })
      })
    }
    if (activeDiscussSends.has(input.projectId)) {
      throw new SynopsisInvalidStateError(pending === undefined ? "讨论仍在运行。" : "请先处理当前待确认操作。")
    }
    clearSynopsisSendCancellation(input.projectId)
    let resolveFinished!: () => void
    const activity = this.dependencies.activity?.begin()
    const done = new Promise<void>(resolve => { resolveFinished = resolve })
    activeDiscussSends.set(input.projectId, { workspaceRootRef: input.workspaceRootRef, done, activity })
    const cancellation = synopsisSendSignal(input.projectId)
    const sendSignal = input.signal ? AbortSignal.any([cancellation, input.signal]) : cancellation
    return new Promise((respond, fail) => {
      let response: DiscussSendResponse = { respond, fail }
      const checkpoint = async (session: SynopsisConversationSession, summary: string, operationSignal?: AbortSignal): Promise<boolean> => {
        // Host-side approvals need to observe Stop / runtime close even without a tool signal.
        const signal = operationSignal ? AbortSignal.any([sendSignal, operationSignal]) : sendSignal
        signal.throwIfAborted()
        const id = this.dependencies.createId()
        const content = `等待确认：${summary}`
        const choices = [
          { label: "确认执行", action: "confirm_discuss_write", confirmationId: id },
          { label: "取消操作", action: "reject_discuss_write", confirmationId: id },
        ] satisfies SynopsisConversationChoice[]
        const messageId = this.dependencies.createId()
        const latestMessage = (await this.projectMessages(input)).at(-1)
        const createdAtMs = Math.max(this.dependencies.now(), (latestMessage?.createdAtMs ?? -1) + 1)
        const message = { messageId, projectId: input.projectId, sessionId: session.sessionId,
          role: "assistant" as const, content: `曾请求确认：${summary}`, createdAtMs }
        await this.dependencies.conversation.appendMessage(message)
        const currentSession = await this.withVolumeLifecycle(input.workspaceRootRef, session)
        const messages = await this.dependencies.conversation.listMessagesForProject(input.projectId)
        signal.throwIfAborted()
        return new Promise<boolean>((resolve) => {
          const complete = (approved: boolean, nextResponse?: DiscussSendResponse) => {
            signal.removeEventListener("abort", cancel)
            if (nextResponse !== undefined) response = nextResponse
            if (approved && !signal.aborted) activity?.resume()
            synopsisConversationStreamHub.resumeHostWork(input.projectId, this.dependencies.now())
            resolve(approved)
          }
          const cancel = () => {
            if (pendingDiscussConfirmations.get(input.projectId)?.id === id) pendingDiscussConfirmations.delete(input.projectId)
            complete(false)
          }
          pendingDiscussConfirmations.set(input.projectId, { id, workspaceRootRef: input.workspaceRootRef, sessionId: session.sessionId,
            chapterSequence: session.chapterSequence, messageId, content, choices, respond: complete })
          signal.addEventListener("abort", cancel, { once: true })
          synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content })
          activity?.pause()
          const { filePreview } = synopsisConversationStreamHub.peek(input.projectId, session.sessionId)
          response.respond({ session: currentSession, messages: this.withLiveConfirmation(input, messages),
            ...(filePreview === undefined ? {} : { filePreview }) })
        })
      }
      const finish = () => { activeDiscussSends.delete(input.projectId); activity?.finish(); resolveFinished() }
      void this.sendTurn({ ...input, signal: sendSignal }, checkpoint).then(
        (result) => { finish(); response.respond(result) },
        (error: unknown) => { finish(); response.fail(error) },
      )
    })
  }

  private async sendTurn(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    message: string
    interactiveQuestions?: true
    autoContinued?: true
    setupAnswerTo?: string
    setupAction?: SetupInterviewAction
    publishDraftVersionId?: string
    /** Creation-desk direct controls: host-owned precise action for this turn. */
    preciseAction?: import("@starseafolio/contracts").SynopsisPreciseAction
    /** Chapter the direct control was rendered for; stale bindings are rejected. */
    chapterSequence?: number
    model: AIModelPort
    chapterIntent?: ChapterNarrativeIntent
    presentation?: Readonly<{
      descriptionRulePath?: string | undefined
      proseStyleRulePath?: string | undefined
      novelMajorCategoryRulePath?: string | undefined
      novelSubcategoryRulePath?: string | undefined
      minimumWordCount: number
      maximumWordCount: number
    }>
    maxModelCalls?: number
    deadlineMs?: number
    signal?: AbortSignal
    focusLocked?: boolean
    lockedChapterSequence?: number
    lockedFocusKind?: DiscussFocusKind
    /** ChapterPanel 批量推演：按章规划并允许同轮写梗概与细纲。 */
    automation?: "batch_chapter"
    automationStep?: "volume_plan" | "volume_draft" | "chapter_plan" | "outline" | "draft"
    /**
     * @deprecated Prefer proceedMode. Legacy true → batch.
     */
    batchProceed?: boolean
    /** Creation-desk proceed mode (default single). */
    proceedMode?: DiscussProceedMode
    /** Per-stage auto gates when proceedMode is custom. */
    customProceedGates?: DiscussCustomProceedGates
    /**
     * UI「空转停跑保护」. Default off (`false`/omitted): do not hard-stop on idle loops.
     * When true, Todo/tool/step idle and content-fingerprint idle share `noProgressGuardLimit`.
     */
    noProgressGuardEnabled?: boolean
    /** Consecutive idle failures before stop when guard is on. Default 3; range 1–30. */
    noProgressGuardLimit?: number
    /** Claude Code–style discuss mode. */
    agentMode?: import("@starseafolio/contracts").DiscussAgentMode
    /** full (default) auto-applies 设定集; settings_write_confirm keeps confirm gate. */
    writePermissionMode?: import("@starseafolio/contracts").DiscussWritePermissionMode
    confirmationMode?: import("@starseafolio/contracts").DiscussConfirmationMode
  }>, checkpoint: (session: SynopsisConversationSession, summary: string, signal?: AbortSignal) => Promise<boolean>): Promise<SynopsisConversationSendResult> {
    const focusLocked = input.focusLocked === true
    const batchAutomation = input.automation === "batch_chapter"
    const inputOrigin = conversationInputOrigin(input)
    const preciseHostAction = batchAutomation ? undefined : input.preciseAction
    // Only explicit workflow entries can consume a message as a setup or progression step.
    const authorTurn = inputOrigin === "author" && input.setupAnswerTo === undefined
    const confirmationMode = input.confirmationMode ?? "user_key"
    const managedConfirmation = !batchAutomation && (input.confirmationMode !== undefined
      || (input.proceedMode === undefined && input.batchProceed === undefined && input.agentMode === undefined))
    const preciseMode = !batchAutomation
      && (managedConfirmation || input.proceedMode === "precise" || preciseHostAction !== undefined)
    // A confirmation policy can require more checks, never relax an explicit read-only restriction.
    const agentMode = input.agentMode ?? "auto"
    const writePermissionMode = input.writePermissionMode
    const proceedMode: DiscussProceedMode = batchAutomation
      ? "batch"
      : managedConfirmation ? "precise" : resolveDiscussProceedMode({
        ...(input.proceedMode === undefined ? {} : { proceedMode: input.proceedMode }),
        ...(input.batchProceed === undefined ? {} : { batchProceed: input.batchProceed }),
      })
    const customGates = input.customProceedGates
    const stageAuto = (stage: DiscussProceedStage): boolean => resolveProceedAutonomy({
      mode: proceedMode,
      stage,
      ...(customGates === undefined ? {} : { customGates }),
      agentMode,
    })
    const autonomousChapterRequirements = stageAuto("chapter_requirements")
    const autonomousSynopsis = stageAuto("synopsis_discuss")
    const autonomousOutline = stageAuto("outline_discuss")
    const autonomousDraft = stageAuto("draft_discuss")
    const autonomousBody = stageAuto("body_discuss")
    const nextChapterAuto = resolveProceedNextChapterAutonomy({
      mode: proceedMode,
      ...(customGates === undefined ? {} : { customGates }),
      agentMode,
    })
    const withinChapterAuto = autonomousSynopsis || autonomousOutline || autonomousDraft
    const pipelineAuto = autonomousChapterRequirements || withinChapterAuto || autonomousBody || nextChapterAuto
    /** Legacy flag: batch mode or volume automation (prompt / nested call sites). */
    const batchProceed = proceedMode === "batch" || batchAutomation
    const emitProceedProgress = (
      stage: DiscussProceedStage,
      status: DiscussProceedProgress["status"],
    ): void => {
      synopsisConversationStreamHub.setProceedProgress(
        input.projectId,
        { stage, status },
        this.dependencies.now(),
      )
    }
    // A background chapter request must not retarget a paused interview before it is checked.
    if (input.lockedChapterSequence !== undefined) {
      const current = await this.dependencies.conversation.findActiveSession(input.projectId)
      if (current !== undefined && current.chapterSequence !== input.lockedChapterSequence
        && (await this.readFocusedVolume(input.workspaceRootRef, current)).interview?.scenePause !== undefined) {
        throw new SynopsisInvalidStateError("访谈已暂停，不能由自动请求切换试写的焦点章。")
      }
      await this.setFocus({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: input.lockedChapterSequence,
        focusKind: input.lockedFocusKind ?? "chapter_body",
      })
    }
    const session = input.setupAction === undefined ? await this.ensureActiveSession(input.projectId, input.workspaceRootRef)
      : await this.dependencies.conversation.findActiveSession(input.projectId)
    if (!session) throw new SynopsisInvalidStateError("试写会话已失效，请重新打开原书。")
    if (preciseHostAction !== undefined && input.chapterSequence !== undefined
      && input.chapterSequence !== session.chapterSequence) {
      throw new SynopsisInvalidStateError("这组精准操作已过期：焦点章节已变化，请刷新后重试。")
    }
    if (isSynopsisSendCancelled(input.projectId)) throw new SynopsisSendCancelledError()
    const confirmChange: DiscussConfirmationCheckpoint = async (summary, signal) => {
      const approved = await checkpoint(session, summary, signal)
      if (isSynopsisSendCancelled(input.projectId) || input.signal?.aborted) throw new SynopsisSendCancelledError()
      return approved
    }
    const confirmWrite = managedConfirmation && confirmationMode === "user_all" ? confirmChange : undefined
    let volume = await this.readFocusedVolume(input.workspaceRootRef, session)
    // 「发想法即进向导」：卷还处在冷启动阶段时，作者自己说的话就是向导的一步，不是闲聊。
    // 它必须真的开卷、进入当前阶段并把该阶段的结果落盘，状态栏才会往前走到「开始编撰」；
    // 只有开始编撰之后的发言才回到自由创作对话。
    const coldStartAuthorTurn = authorTurn && isVolumeColdStartPhase(volume.lifecycle.phase)
    /** Wizard machinery applies to host actions, automation, interview answers and cold-start author steps. */
    const wizardTurn = !authorTurn || coldStartAuthorTurn
    /** A genuine free-chat author turn runs the Pi author loop. */
    const freeChatTurn = authorTurn && !coldStartAuthorTurn
    const volumePhaseAtStart = volume.lifecycle.phase
    // A paused scene interview owns every wizard turn: answering elsewhere would leave it half-written.
    if (input.setupAction !== undefined || (!freeChatTurn && volume.interview?.scenePause !== undefined)) {
      return this.handleSetupScene(input, session, volume)
    }
    // A bound discussion-only click is local even if a volume or interview still needs work.
    // It must not start those workflows, answer a question, or write to the book.
    if (preciseHostAction === "discuss_only") {
      synopsisConversationStreamHub.begin(input.projectId, session.sessionId, this.dependencies.now())
      try {
        return await this.runPreciseDiscussOnly({ ...input, session })
      } finally { synopsisConversationStreamHub.clear(input.projectId) }
    }
    const boundaryAction = !volume.started ? "start"
      : volume.atCap && volume.state?.endedAtMs === undefined ? "end"
      : volume.state?.endedAtMs !== undefined && volume.state.revisionStartedAtMs === undefined ? "revise"
      : undefined
    const requestedBoundary = preciseHostAction === "volume_start" ? "start"
      : preciseHostAction === "volume_end" ? "end"
      : preciseHostAction === "volume_revise" ? "revise" : undefined
    if (requestedBoundary !== undefined && requestedBoundary !== boundaryAction) {
      throw new SynopsisInvalidStateError("当前卷阶段已变化，请刷新后重试。")
    }
    if (agentMode === "plan" && (preciseHostAction === "prepare_volume" || input.setupAnswerTo !== undefined)) {
      throw new SynopsisInvalidStateError("Plan 模式不能推进开书访谈或写入卷阶段材料。")
    }
    if (boundaryAction !== undefined) {
      if (requestedBoundary !== undefined || inputOrigin === "automation") {
        return this.runVolumeBoundary(input, session, volume, boundaryAction, managedConfirmation ? confirmChange : undefined, confirmWrite)
      }
      if (coldStartAuthorTurn && boundaryAction === "start") {
        // 作者第一句话即开卷：由宿主确定性写入卷状态，不再让模型先输出 <volume-start/> 再重来一轮。
        // 开卷后本轮继续按当前阶段推进（风格选择 → 主角 → 主线 → 支线 → 构思）。
        const started = transitionVolumeLifecycle(volume.state, {
          volumeFolderName: volume.folder, action: "start", atMs: this.dependencies.now(), legacyStarted: volume.started,
        })
        if (started === undefined) throw new SynopsisInvalidStateError("卷状态已变化，本轮没有写入，请重试。")
        await saveVolumeLifecycleState(this.dependencies.workspace, input.workspaceRootRef, started)
        volume = await this.readFocusedVolume(input.workspaceRootRef, session)
      } else if (preciseHostAction === "start_compose" || preciseHostAction === "prepare_volume" || input.setupAnswerTo !== undefined) {
        throw new SynopsisInvalidStateError(`请先在卷阶段栏完成「${VOLUME_BOUNDARY_LABEL[boundaryAction]}」。`)
      }
    }
    await this.hydrateDiscussUsage(input.projectId)
    const priorMessages = await this.dependencies.conversation.listMessages(session.sessionId)
    let styleMarkdown: string | undefined
    try {
      styleMarkdown = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, WORK_STYLE_RULE_PATH)
    } catch {
      styleMarkdown = undefined
    }
    let styleGateState = await this.dependencies.conversation.findWorkStyleGateState(input.projectId)
    if (styleGateState.status === "ready" && digest(styleMarkdown ?? "") !== styleGateState.styleDigest) {
      styleGateState = await this.dependencies.conversation.transitionWorkStyleGate({
        projectId: input.projectId,
        event: {
          type: "style_document_changed",
          currentDigest: digest(styleMarkdown ?? ""),
          ...(styleMarkdown === undefined ? {} : { markdown: styleMarkdown }),
        },
        updatedAtMs: this.dependencies.now(),
      })
    }
    let availableProseStylePaths: string[] = []
    let availableNovelMajorCategoryRulePaths: string[] = []
    let availableNovelSubcategoryRulePaths: string[] = []
    if (wizardTurn && styleGateState.status !== "ready") {
      const catalog = await this.dependencies.catalog.createSnapshot({
        snapshotId: this.dependencies.createId(),
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        generatedAtMs: this.dependencies.now(),
      })
      availableProseStylePaths = catalog.entries
        .filter((entry) => entry.entryKind === "file"
          && entry.relativePath.startsWith("表现输出/笔风规则/")
          && entry.relativePath.endsWith(".md"))
        .map((entry) => entry.relativePath)
      availableNovelMajorCategoryRulePaths = catalog.entries.filter((entry) => entry.entryKind === "file"
        && entry.relativePath.startsWith(`${NOVEL_MAJOR_CATEGORY_RULES_DIR}/`) && entry.relativePath.endsWith(".md"))
        .map((entry) => entry.relativePath)
      availableNovelSubcategoryRulePaths = catalog.entries.filter((entry) => entry.entryKind === "file"
        && entry.relativePath.startsWith(`${NOVEL_SUBCATEGORY_RULES_DIR}/`) && entry.relativePath.endsWith(".md"))
        .map((entry) => entry.relativePath)
      const selectedStyle = resolveColdStartStyleSelectionPath(
        priorMessages,
        input.message,
        availableProseStylePaths,
        availableNovelMajorCategoryRulePaths,
        availableNovelSubcategoryRulePaths,
      )
      if (selectedStyle !== undefined) {
        styleGateState = await this.dependencies.conversation.transitionWorkStyleGate({
          projectId: input.projectId,
          event: { type: "select_style", ...selectedStyle },
          updatedAtMs: this.dependencies.now(),
        })
      }
    }
    const workStyleGateReadyAtStart = canProceedPastWorkStyleGate(styleGateState)
    // Reset stream hub before any further awaits so concurrent streamPeek cannot
    // resurface the previous turn's completed thinking/content.
    const streamStartedAtMs = this.dependencies.now()
    synopsisConversationStreamHub.begin(input.projectId, session.sessionId, streamStartedAtMs)
    synopsisConversationStreamHub.restoreCarriedTodos(
      input.projectId,
      session.sessionId,
      latestSavedDiscussTodos(priorMessages),
      streamStartedAtMs,
    )
    try {
      let writeScope: DiscussTurnWriteScope | undefined
      let routingCalls = 0
      const routeStartedAt = this.dependencies.now()
      const automationStep = batchAutomation ? input.automationStep : undefined
      const canPublish = agentMode !== "plan" && !batchAutomation
      const publish = (
        draftVersionId: string,
        options?: Readonly<{ focusNextChapter?: boolean; hostChoices?: boolean }>,
      ) => this.publishConfirmedDraftIfRequested({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        session,
        message: input.message,
        draftVersionId,
        model: input.model,
        autoContinueNextChapter: nextChapterAuto,
        ...(options?.focusNextChapter === true ? { focusNextChapter: true } : {}),
        ...(options?.hostChoices === true ? { hostChoices: true } : {}),
        ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
        ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
        ...(input.deadlineMs === undefined ? {} : {
          deadlineMs: Math.max(1, input.deadlineMs - (this.dependencies.now() - routeStartedAt)),
        }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      // Explicit precise publish must be version-bound; after publishing the host moves
      // focus to the next chapter but never starts writing it.
      if (preciseHostAction === "publish") {
        if (input.publishDraftVersionId === undefined) {
          throw new SynopsisInvalidStateError("精准发布缺少绑定的草稿版本，请刷新后重试。")
        }
        if (!canPublish) throw new SynopsisInvalidStateError("当前模式不能通过讨论确认发布。")
        return await publish(input.publishDraftVersionId, { focusNextChapter: true, hostChoices: true })
      }
      // Legacy API: a bare publishDraftVersionId keeps the old publish behavior — except in
      // explicit precise mode, where only the direct「发布正文」action (preciseAction=publish)
      // may publish. This keeps direct controls the only cross-stage path.
      if (input.publishDraftVersionId !== undefined) {
        if (preciseMode) {
          throw new SynopsisInvalidStateError("精准推进只能通过「发布正文」按钮发布草稿；请刷新后重试。")
        }
        if (!canPublish) throw new SynopsisInvalidStateError("当前模式不能通过讨论确认发布。")
        return await publish(input.publishDraftVersionId)
      }
      if (wizardTurn && workStyleGateReadyAtStart) {
        const gateReply = await new CreativeSetupCoordinator({
          repository: this.dependencies.creativeSetup,
          workspace: this.dependencies.workspace,
          now: this.dependencies.now,
          createId: this.dependencies.createId,
          recordSettings: async (relativePath, markdown) => {
            await this.dependencies.settingsLineage.recordUpsert({ relativePath, markdown,
              sourceKind: "staging_promote", summary: "用户逐项确认主角罗盘，更新主角设定" })
          },
        }).advance({
          projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
          volumeFolderName: extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
          chapterSequence: session.chapterSequence, message: input.message, priorMessages,
          ...(input.setupAnswerTo === undefined || batchAutomation ? {} : { setupAnswerTo: input.setupAnswerTo }),
          ...(confirmWrite === undefined ? {} : { confirmWrite }),
          generate: async (creativeSetup) => {
            const result = await this.runSynopsisDiscuss({
              projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, sessionId: session.sessionId,
              userMessage: input.message, heading: session.title, chapterSequence: session.chapterSequence,
              synopsisMarkdown: "", outlineMarkdown: "", userEditedSinceAgent: false, userEditedOutlineSinceAgent: false,
              activeGoals: [], chapterProgress: [], hookScheduleAudit: {
                requireCompleteHookSchedules: true, incompleteHooks: [], completeCount: 0, incompleteCount: 0,
              },
              model: input.model, creativeSetup,
              ...(managedConfirmation ? { confirmationMode, confirmStage: confirmChange } : {}),
              ...(confirmWrite === undefined ? {} : { confirmWrite }),
              ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
              ...(input.signal === undefined ? {} : { signal: input.signal }),
              maxModelCalls: Math.min(input.maxModelCalls ?? 3, 3),

              ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
              ...(input.noProgressGuardEnabled === undefined
                ? {}
                : { noProgressGuardEnabled: input.noProgressGuardEnabled }),
              ...(input.noProgressGuardLimit === undefined
                ? {}
                : { noProgressGuardLimit: input.noProgressGuardLimit }),
            })
            return result
          },
        })
        if (gateReply !== undefined) {
          if ("declined" in gateReply || !gateReply.cached) {
            await this.dependencies.conversation.appendMessage({
              messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
              role: "user", inputOrigin, content: input.message, createdAtMs: this.dependencies.now(),
            })
            await this.dependencies.conversation.appendMessage({
              messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
              role: "assistant", content: gateReply.content,
              ...("declined" in gateReply ? {} : { choices: [...gateReply.choices] }),
              createdAtMs: this.dependencies.now() + 1,
            })
          }
          const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
          synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content: gateReply.content })
          synopsisConversationStreamHub.clear(input.projectId)
          return { session: await this.withVolumeLifecycle(input.workspaceRootRef, session), messages: [...await this.projectMessages(input)],
            ...("declined" in gateReply ? {} : {
              awaitingSetupInput: { questionId: gateReply.questionId, scope: gateReply.scope, field: gateReply.field },
            }),
            ...(usage === undefined ? {} : { usage }) }
        }
      }
      const synopsisSnapshot = await this.readMarkdownSnapshot(input.workspaceRootRef, session.synopsisPath)
      const synopsisMarkdown = synopsisSnapshot ?? ""
      const synopsisDigest = digest(synopsisMarkdown)
      const userEditedSinceAgent = session.lastAgentDigest !== undefined && session.lastAgentDigest !== synopsisDigest
      const outlinePathForRead = siblingPlanningMarkdownPath(session.synopsisPath, "outline")
        ?? deriveOutlineMarkdownPath(
          session.chapterSequence,
          session.title,
          extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
        )
      const outlineSnapshot = await this.readMarkdownSnapshot(input.workspaceRootRef, outlinePathForRead)
      const outlineMarkdown = outlineSnapshot ?? ""
      const outlineDigest = outlineMarkdown.trim().length === 0 ? undefined : digest(outlineMarkdown)
      const synopsisReady = hasPlanningContent(synopsisMarkdown, true)
      const outlineReadyAtStart = hasPlanningContent(outlineMarkdown, false)
      const initialVolume = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
      const initialVolumePlanningState = await this.readVolumePlanningState(input.workspaceRootRef, initialVolume)
      const initialVolumePlanningContext = await this.readVolumePlanningContext(input.workspaceRootRef, initialVolume, initialVolumePlanningState)
      const volumePlanningGateWasReady = initialVolumePlanningContext.ready && volume.wordsReady
      // Workflow and provenance are independent: an explicit brief remains an author message.
      const authorCompose = freeChatTurn && agentMode !== "plan" && boundaryAction === undefined
        && (volume.lifecycle.phase === "writing" || volume.lifecycle.phase === "revision")
        && volume.interview?.scenePause === undefined && workStyleGateReadyAtStart && volumePlanningGateWasReady
        && (input.chapterSequence === undefined || input.chapterSequence === session.chapterSequence)
        && requestsFullChapterComposition(input.message, session.chapterSequence)
      const fullCompose = preciseHostAction === "start_compose" || authorCompose
      if (fullCompose) {
        writeScope = {
          synopsis: synopsisReady ? "rewrite" : "create",
          outline: outlineReadyAtStart ? "rewrite" : "create",
          draft: "write",
        }
        runtimeLog("info", "synopsis-conversation", "precise.start_compose", {
          projectId: input.projectId,
          sessionId: session.sessionId,
          chapterSequence: session.chapterSequence,
          synopsisReady,
          outlineReady: outlineReadyAtStart,
        })
      }
      const focusedWorkingDraft = await this.findPublishableFocusDraft(input.projectId, session.chapterSequence)
      const readyDraft = session.draftVersionId !== undefined && focusedWorkingDraft?.draftVersionId === session.draftVersionId
        && session.draftContentState !== "empty" ? focusedWorkingDraft : undefined
      const previousChapterPublished = session.chapterSequence === 1
        || await this.dependencies.chapters.nextChapterSequence(input.projectId) >= session.chapterSequence
      if (!authorTurn && preciseMode && preciseHostAction === undefined) writeScope = {}
      const chapterBodyMarkdown = await this.readFocusedCommittedBody(
        input.projectId,
        input.workspaceRootRef,
        session.chapterSequence,
      )
      const latestDraftMarkdown = await this.readFocusedLatestDraft(
        input.projectId,
        session.chapterSequence,
      )
      const userEditedOutlineSinceAgent = session.lastOutlineAgentDigest !== undefined
        && outlineDigest !== undefined
        && session.lastOutlineAgentDigest !== outlineDigest
      const independentMaterials = fullCompose || authorTurn
      const confirmingSynopsis = fullCompose && writeScope?.outline !== undefined
      const nowMs = this.dependencies.now()
      let synopsisConfirmedAtMs = session.synopsisConfirmedAtMs
      if (!authorTurn && (!synopsisReady || (userEditedSinceAgent && !confirmingSynopsis)) && synopsisConfirmedAtMs !== undefined) {
        synopsisConfirmedAtMs = undefined
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          synopsisConfirmedAtMs: null,
          updatedAtMs: nowMs,
        })
      }
      if (!authorTurn && (confirmingSynopsis || autonomousSynopsis || batchAutomation) && synopsisReady && synopsisConfirmedAtMs === undefined) {
        synopsisConfirmedAtMs = nowMs
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          synopsisConfirmedAtMs: nowMs,
          updatedAtMs: nowMs,
        })
        if (autonomousSynopsis || batchAutomation) {
          emitProceedProgress("synopsis_discuss", "done")
        }
      }
      const synopsisConfirmed = synopsisConfirmedAtMs !== undefined
      const goalsSnapshot = await this.dependencies.goals.list(input.projectId)
      const activeGoals = selectGoalsForChapterContext(goalsSnapshot.goals, session.chapterSequence)
      const chapterProgress = goalsSnapshot.progress.filter(
        (item) => item.chapterSequence === session.chapterSequence && item.status !== "superseded",
      )
      const hookScheduleAudit = await this.dependencies.goals.auditHookSchedules(input.projectId)
      const authorMessageId = this.dependencies.createId()
      await this.dependencies.conversation.appendMessage({
        messageId: authorMessageId,
        projectId: input.projectId,
        sessionId: session.sessionId,
        role: "user", inputOrigin,
        content: input.message,
        createdAtMs: nowMs,
      })
      const initialProgressFingerprint = pipelineAuto ? await this.readDiscussProgressFingerprint({
        projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
        chapterSequence: session.chapterSequence, draftVersionId: session.draftVersionId,
        styleStatus: styleGateState.status,
      }) : undefined
      switch (automationStep) {
        case "volume_plan":
          writeScope = { volume: "whole_volume", volumeTargets: true }
          break
        case "volume_draft":
          writeScope = { draft: "write", volumeDrafts: true }
          break
        case "chapter_plan":
          writeScope = {
            ...(synopsisReady ? {} : { synopsis: "create" }),
            ...(outlineReadyAtStart ? {} : { outline: "create" }),
            draft: "write",
          }
          break
        case "outline":
          writeScope = { outline: outlineReadyAtStart ? "rewrite" : "create" }
          break
        case "draft":
          writeScope = { draft: "write" }
          break
      }
      // Match syncProceedProgressFromMaterials: restage clears draftVersionId / empty state;
      // orphan revision rows alone must not pin「当前」on 草稿.
      const draftReadyAtStart = session.draftVersionId !== undefined
        && session.draftContentState !== "empty"
        && (latestDraftMarkdown?.trim().length ?? 0) > 0
      if (writeScope?.advance === true && Object.keys(writeScope).length === 1
        && (!synopsisReady || !outlineReadyAtStart || !draftReadyAtStart)
        && (chapterBodyMarkdown?.trim().length ?? 0) === 0) {
        writeScope = {
          ...(!synopsisReady ? { synopsis: "create" as const } : {}),
          ...(!synopsisReady || !outlineReadyAtStart ? { outline: outlineReadyAtStart ? "rewrite" as const : "create" as const } : {}),
          draft: "write",
        }
      }
      const chapterPublishedAtStart = (chapterBodyMarkdown?.trim().length ?? 0) > 0
      const pipelineStageAtStart = resolveDiscussPipelineStage({
        synopsisReady,
        outlineReady: outlineReadyAtStart,
        draftReady: draftReadyAtStart,
        ...(chapterPublishedAtStart ? { chapterPublished: true } : {}),
      })
      emitProceedProgress(
        pipelineStageAtStart,
        stageAuto(pipelineStageAtStart) ? "running" : "waiting",
      )
      const defaultComposeCallAdvisory = fullCompose && workStyleGateReadyAtStart && volumePlanningGateWasReady ? 24 : undefined
      const callAdvisoryThreshold = input.maxModelCalls ?? defaultComposeCallAdvisory
      const shouldReviewComposedDraft = fullCompose || automationStep === "chapter_plan"
        || (!authorTurn && !batchAutomation && !draftReadyAtStart
          && (writeScope === undefined || writeScope.draft === "write"))
      // Legacy rows remain visible in history, but their origin is unknown: never promote
      // an unverified label to an author's brief or voice reference (including after reopen).
      const earlierAuthorMessages = priorMessages.filter((message) => message.role === "user" && message.inputOrigin === "author"
        && !message.hidden && message.content.trim().length > 0)
      const startComposeRequirements = fullCompose
        ? earlierAuthorMessages.slice(-8).map((message) => message.content.trim().slice(0, 2_000)) : []
      // Read the preceding published body only if an independent review actually runs.
      const reviewVoiceReferences = async (): Promise<DraftVoiceReferences> => {
        const messages = inputOrigin !== "author" ? earlierAuthorMessages
          : [...earlierAuthorMessages, { messageId: authorMessageId, content: input.message }]
        const style = styleGateState.status === "ready" && styleMarkdown !== undefined
          ? workStyleVoiceExcerpt(styleMarkdown) : ""
        const previousSequence = session.chapterSequence - 1
        const previous = previousSequence > 0
          ? await this.readFocusedCommittedBody(input.projectId, input.workspaceRootRef, previousSequence) : undefined
        const excerpt = previous?.replace(/^\uFEFF?#[ \t]+[^\r\n]*(?:\r?\n|$)/u, "").trim().slice(-600)
        const authorMemory = projectAuthorMemory(await this.readSynopsisFile(input.workspaceRootRef, AUTHOR_MEMORY_PATH))
        return {
          ...(authorMemory ? { authorMemory } : {}),
          authorMessages: messages.slice(-4).map(({ messageId, content }) => ({ messageId, text: content.trim().slice(0, 1_000) })),
          ...(style && styleGateState.status === "ready" ? { workStyle: { sourcePath: WORK_STYLE_RULE_PATH,
            selectedProseStylePath: styleGateState.selectedProseStylePath, text: style } } : {}),
          ...(excerpt ? { previousChapter: { chapterSequence: previousSequence, text: excerpt } } : {}),
        }
      }
      const discussResult = await this.runSynopsisDiscuss({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        sessionId: session.sessionId,
        userMessage: input.message,
        heading: session.title,
        chapterSequence: session.chapterSequence,
        planningPaths: { synopsis: session.synopsisPath, outline: outlinePathForRead },
        synopsisMarkdown,
        outlineMarkdown,
        ...(chapterBodyMarkdown === undefined ? {} : { chapterBodyMarkdown }),
        ...(latestDraftMarkdown === undefined ? {} : { latestDraftMarkdown }),
        focusKind: session.focusKind ?? "plot_synopsis",
        ...(focusLocked ? { focusLocked: true } : {}),
        ...(outlineDigest === undefined ? {} : { outlineDigest }),
        userEditedSinceAgent,
        userEditedOutlineSinceAgent,
        synopsisConfirmed,
        ...(startComposeRequirements.length === 0 ? {} : { startComposeRequirements }),
        ...(fullCompose ? { businessStage: "compose" as const } : {}),
        ...(wizardTurn && !initialVolumePlanningContext.ready && input.maxModelCalls !== undefined
          ? { maxModelCalls: Math.max(1, input.maxModelCalls - routingCalls) } : {}),
        ...(freeChatTurn || (fullCompose && workStyleGateReadyAtStart && volumePlanningGateWasReady) ? {
          piTurn: { source: freeChatTurn ? "author" : "start_compose",
            synopsisExists: synopsisSnapshot !== undefined, outlineExists: outlineSnapshot !== undefined,
            interactiveQuestions: freeChatTurn && !fullCompose && input.interactiveQuestions === true },
        } : {}),
        ...(freeChatTurn ? { authorVolumeContext: {
          ...volume.lifecycle, volumeFolderName: volume.folder,
          planningReady: volumePlanningGateWasReady, missingPlanning: initialVolumePlanningContext.missing,
          styleStatus: styleGateState.status,
        } } : {}),
        ...(preciseHostAction === "start_compose" ? { authorMessage: null } : {}),
        ...(batchAutomation ? { batchAutomation: true } : {}),
        // Allows mid-chapter continueTurn / skip choice gate for single & partial custom.
        ...((batchProceed || withinChapterAuto) ? { batchProceed: true } : {}),
        proceedMode,
        ...(customGates === undefined ? {} : { customProceedGates: customGates }),
        ...(input.noProgressGuardEnabled === undefined
          ? {}
          : { noProgressGuardEnabled: input.noProgressGuardEnabled }),
        ...(input.noProgressGuardLimit === undefined
          ? {}
          : { noProgressGuardLimit: input.noProgressGuardLimit }),
        activeGoals,
        chapterProgress,
        hookScheduleAudit,
        model: input.model,
        composeText: workStyleGateReadyAtStart && volumePlanningGateWasReady
          && (scopedComposeIntent(writeScope) !== undefined || isOutlinePatchScope(writeScope)
            || isVolumeComposeScope(writeScope) || isFocusOnlyScope(writeScope)
            || isChapterTitleOnlyScope(writeScope)
            || (writeScope !== undefined && Object.keys(writeScope).length === 0)),
        ...(writeScope === undefined ? {} : { writeScope }),
        allowWorkflowTools: workStyleGateReadyAtStart,
        allowChapterWorkflowTools: workStyleGateReadyAtStart && volumePlanningGateWasReady,
        ...((wizardTurn || authorCompose) && workStyleGateReadyAtStart
          ? { volumePlanning: initialVolumePlanningContext }
          : {}),
        ...(wizardTurn && !workStyleGateReadyAtStart
          ? {
              workStyleGate: {
                status: styleGateState.status as "awaiting_choice" | "style_selected",
                ...(styleGateState.status === "style_selected"
                  ? {
                      selectedProseStylePath: styleGateState.selectedProseStylePath,
                      novelMajorCategoryRulePath: styleGateState.novelMajorCategoryRulePath,
                      novelSubcategoryRulePath: styleGateState.novelSubcategoryRulePath,
                    }
                  : {}),
              },
            }
          : {}),
        agentMode,
        ...(writePermissionMode === undefined ? {} : { writePermissionMode }),
        ...(managedConfirmation ? { confirmationMode, confirmStage: confirmChange } : {}),
        ...(wizardTurn && writePermissionMode === "settings_write_confirm" ? { confirmSettingsWrite: confirmChange } : {}),
        ...(confirmWrite === undefined ? {} : { confirmWrite }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
        ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
        callAdvisory: { initialCalls: routingCalls, ...(callAdvisoryThreshold === undefined ? {} : { threshold: callAdvisoryThreshold }) },
        ...(input.deadlineMs === undefined ? {} : {
          deadlineMs: Math.max(1, input.deadlineMs - (this.dependencies.now() - routeStartedAt)),
        }),
      })
      // Ordinary chat only records a final message and receipts. It cannot replay legacy
      // artifacts, advance the pipeline, or publish just by ending a model turn.
      if (freeChatTurn) {
        const current = await this.dependencies.conversation.findSession(session.sessionId) ?? session
        const draft = current.chapterSequence === discussResult.appendedDraftChapterSequence ? discussResult.appendedDraft : undefined
        if (draft !== undefined) await this.dependencies.conversation.updateSession({
          sessionId: current.sessionId, draftContentState: "ai_written", draftVersionId: draft.draftVersionId,
          updatedAtMs: this.dependencies.now(),
        }, current)
        const fresh = await this.dependencies.conversation.findSession(session.sessionId) ?? current
        const candidate = draft === undefined ? undefined : await this.findPublishableFocusDraft(input.projectId, fresh.chapterSequence)
        const mayPublish = candidate !== undefined && candidate.draftVersionId === draft?.draftVersionId && canPublish
          && volumePlanningGateWasReady && boundaryAction === undefined && volume.interview?.scenePause === undefined
          && previousChapterPublished && await this.hasCompleteFocusedPlanning(input.workspaceRootRef, fresh)
        const stream = synopsisConversationStreamHub.peek(input.projectId, session.sessionId)
        const choices = mayPublish && input.interactiveQuestions !== true
          ? withDraftConfirmationChoice(discussResult.choices, candidate) : discussResult.choices
        const content = discussResult.content
        const last = (await this.projectMessages(input)).at(-1)
        await this.dependencies.conversation.appendMessage({
          messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
          role: "assistant", content, createdAtMs: Math.max(this.dependencies.now(), (last?.createdAtMs ?? 0) + 1),
          ...discussThinkingFields(stream, discussResult.reasoningContent),
          ...(stream.searching.length ? { searching: stream.searching } : {}), ...(stream.editing.length ? { editing: stream.editing } : {}),
          ...(stream.toolRuns.length ? { toolRuns: stream.toolRuns } : {}), ...(stream.todos.length ? { todos: stream.todos } : {}),
          ...(choices?.length ? { choices: [...choices] } : {}),
        })
        const proceedProgress = await this.syncProceedProgressFromMaterials({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, session: fresh, proceedMode })
        const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
        if (usage !== undefined) await this.dependencies.conversation.saveDiscussUsage({ projectId: input.projectId, usage, updatedAtMs: this.dependencies.now() })
        synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content })
        synopsisConversationStreamHub.clear(input.projectId)
        return { session: await this.withVolumeLifecycle(input.workspaceRootRef, fresh),
          messages: [...await this.projectMessages(input)], proceedProgress,
          ...(stream.filePreview === undefined ? {} : { filePreview: stream.filePreview }),
          ...(draft === undefined ? {} : { appendedDraft: draft }), ...(usage === undefined ? {} : { usage }),
          ...(discussResult.compositionReview ? { compositionReview: discussResult.compositionReview } : {}),
          ...(discussResult.budgetAdvisory === undefined ? {} : { budgetAdvisory: discussResult.budgetAdvisory }) }
      }
      const availableProseStylePaths = discussResult.availableProseStylePaths ?? []
      const availableDescriptionRulePaths = discussResult.availableDescriptionRulePaths ?? []
      const availableNovelMajorCategoryRulePaths = discussResult.availableNovelMajorCategoryRulePaths ?? []
      const availableNovelSubcategoryRulePaths = discussResult.availableNovelSubcategoryRulePaths ?? []
      const {
        availableProseStylePaths: _availableProseStylePaths,
        availableDescriptionRulePaths: _availableDescriptionRulePaths,
        availableNovelMajorCategoryRulePaths: _availableNovelMajorCategoryRulePaths,
        availableNovelSubcategoryRulePaths: _availableNovelSubcategoryRulePaths,
        ...discussAssist
      } = discussResult
      let assist = discussAssist
      if (writeScope !== undefined && writeScope.advance !== true && volumePlanningGateWasReady) {
        if (writeScope.volumeTitle !== true) delete assist.volumeFolderName
        if (writeScope.chapterTitle !== true) {
          delete assist.titleAlignTarget
          if (synopsisReady || writeScope.synopsis === undefined) delete assist.chapterTitle
        }
      }
      const planningWriteIntent = assist.planningWriteIntent
      let declinedContent = false
      if (managedConfirmation && workStyleGateReadyAtStart && volumePlanningGateWasReady
        && writeScope !== undefined && Object.keys(writeScope).length === 0) {
        delete assist.stagingDelta
        delete assist.stagingPromote
        delete assist.presentationWrites
        delete assist.goalProposals
        delete assist.creationDeskSettings
      }
      if (confirmWrite !== undefined) {
        const { focusChange: _focus, appendedDraft: _savedDraft, ...pendingContent } = assist
        const pendingWrites = describeDiscussWrites(pendingContent)
        if (pendingWrites.length > 0 && !(await confirmWrite(`写入创作内容：${pendingWrites.join("、")}`))) {
          for (const key of [
            "synopsisBody", "outlineBody", "chapterTitle", "volumeFolderName", "titleAlignTarget", "bodyEdits",
            "chapterDraftProposal", "chapterDraftProposals", "volumeChapterPlans", "appendedDraft", "stagingDelta",
            "stagingPromote", "presentationWrites", "arcPlan", "arcPlanMarkdown", "volumeSynopsis",
            "volumeSynopsisMarkdown", "volumePlanMeta", "goalProposals", "creationDeskSettings", "focusChange",
          ]) delete (assist as Record<string, unknown>)[key]
          assist.continueTurn = false
          declinedContent = true
          assist.content = "已取消本轮拟议的创作内容写入。"
        }
      }
      // Complete compose reviews inside Pi; other workflows keep their existing independent review.
      const runStyleReview = shouldReviewComposedDraft && !fullCompose
      if (runStyleReview) {
        synopsisConversationStreamHub.resumeHostWork(input.projectId, this.dependencies.now())
        synopsisConversationStreamHub.setContent(input.projectId, assist.content, this.dependencies.now())
      } else {
        synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
          ...(assist.reasoningContent === undefined ? {} : { thinking: assist.reasoningContent }),
          content: assist.content,
        })
      }
      if (isSynopsisSendCancelled(input.projectId)) {
        throw new SynopsisSendCancelledError()
      }
      // Mid-turn tools (rename_chapter) may have already updated session path/title.
      const sessionAfterDiscuss = await this.dependencies.conversation.findSession(session.sessionId) ?? session
      let synopsisPath = sessionAfterDiscuss.synopsisPath
      let sessionTitle = sessionAfterDiscuss.title
      let lastAgentDigest = sessionAfterDiscuss.lastAgentDigest
      let lastOutlineAgentDigest = sessionAfterDiscuss.lastOutlineAgentDigest
      let nextSynopsisContentState = sessionAfterDiscuss.synopsisContentState
      let nextOutlineContentState = sessionAfterDiscuss.outlineContentState
      // Native planning tools have already performed a conditional save and readback. Consume their receipts,
      // not a second copy of the markdown for the legacy outer writer (which would ask twice or overwrite edits).
      let wroteSynopsisBody = fullCompose && assist.flushedPlanning?.synopsisBody !== undefined
        && lastAgentDigest === digest(assist.flushedPlanning.synopsisBody)
      let savedOutlineThisTurn = fullCompose && assist.flushedPlanning?.outlineBody !== undefined
        && lastOutlineAgentDigest === digest(assist.flushedPlanning.outlineBody)
      let restagedToSynopsisThisTurn = false
      let restagedToOutlineThisTurn = false
      let nextSynopsisConfirmedAtMs = synopsisConfirmedAtMs
      const writeNotices: string[] = []
      const currentVolume = extractVolumeFolderNameFromPath(synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
      const volumeFromAssist = assist.volumeFolderName === undefined
        ? undefined
        : validateVolumeFolderName(assist.volumeFolderName)
      if (volumeFromAssist !== undefined && !volumeFromAssist.ok) {
        throw new SynopsisInvalidStateError(volumeFromAssist.reason)
      }
      let nextVolume = volumeFromAssist?.ok === true ? volumeFromAssist.folderName : currentVolume
      let volumeCleanupFolder: string | undefined
      if (nextVolume !== currentVolume) {
        const volumeChange = await this.applyVolumeFolderChange({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          synopsisPath,
          fromFolderName: currentVolume,
          toFolderName: nextVolume,
        })
        synopsisPath = volumeChange.synopsisPath
        nextVolume = volumeChange.volumeFolderName
        volumeCleanupFolder = volumeChange.cleanupEmptyFolderName
      }
      let volumePlanningState = nextVolume === initialVolume
        ? initialVolumePlanningState
        : await this.readVolumePlanningState(input.workspaceRootRef, nextVolume)
      const volumePlanningWasReady = (await this.readVolumePlanningContext(input.workspaceRootRef, nextVolume, volumePlanningState)).ready
      const volumeStoryConfirmation = await this.dependencies.creativeSetup.find(input.projectId, `volume:${nextVolume}`)
      const volumeStoryNeedsUser = workStyleGateReadyAtStart && volumeStoryConfirmation?.status !== "ready"
      const volumePlanningNeedsFirstWrite = !volumePlanningWasReady || volumeStoryNeedsUser
      if (volumeStoryNeedsUser) {
        delete assist.volumePlanMeta
        delete assist.volumeSynopsisMarkdown
        delete assist.arcPlanMarkdown
        writeNotices.push("本卷主支线尚未由用户确认，不能直接生成卷梗概、大纲或章节；下一步询问开场、高潮、结局和支线事件时机。")
      }
      if (volumePlanningNeedsFirstWrite) {
        const attemptedChapterWrite = assist.synopsisBody !== undefined
          || assist.outlineBody !== undefined
          || assist.bodyEdits !== undefined
          || assist.chapterDraftProposal !== undefined
          || (assist.chapterDraftProposals?.length ?? 0) > 0
          || (assist.volumeChapterPlans?.length ?? 0) > 0
          || assist.appendedDraft !== undefined
          || assist.focusChange !== undefined
          || assist.continueTurn === true
        if (attemptedChapterWrite) {
          writeNotices.push("卷级首次写入门禁未完成：本轮已拦截章节梗概、大纲、草稿、正文和自动推进。请先完成卷信息、卷梗概和卷大纲的首次写入。")
          delete assist.synopsisBody
          delete assist.outlineBody
          delete assist.bodyEdits
          delete assist.chapterDraftProposal
          delete assist.chapterDraftProposals
          delete assist.volumeChapterPlans
          delete assist.appendedDraft
          delete assist.focusChange
          assist.continueTurn = false
          assist.choices = assist.choices?.filter((choice) => ![
            "confirm_synopsis", "confirm_arc_plan", "set_focus", "start_turn", "promote_draft_to_body",
          ].includes(choice.action))
        }
      }
      if (fullCompose && assist.synopsisBody !== undefined && assist.outlineBody !== undefined) {
        const outlinePathBeforeWrite = siblingPlanningMarkdownPath(synopsisPath, "outline") ?? outlinePathForRead
        const [currentSynopsis, currentOutline] = await Promise.all([
          this.readSynopsisFile(input.workspaceRootRef, synopsisPath),
          this.readSynopsisFile(input.workspaceRootRef, outlinePathBeforeWrite),
        ])
        // Same-turn write_* tools may flush planning to disk before the outer persist.
        // Treat disk matching the assist bodies as this turn's own write, not a conflict.
        const synopsisOk = digest(currentSynopsis) === synopsisDigest
          || (assist.synopsisBody !== undefined && digest(currentSynopsis) === digest(assist.synopsisBody))
        const outlineOk = digest(currentOutline) === digest(outlineMarkdown)
          || (assist.outlineBody !== undefined && digest(currentOutline) === digest(assist.outlineBody))
        if (!synopsisOk || !outlineOk) {
          throw new SynopsisInvalidStateError("生成期间梗概或细纲已变更，本轮构思未写入。")
        }
      }
      const synopsisOnDiskNow = await this.readSynopsisFile(input.workspaceRootRef, synopsisPath)
      const synopsisChangedWhileRunning = assist.synopsisBody !== undefined
        && digest(synopsisOnDiskNow) !== synopsisDigest
      // write_draft may have flushed this turn's synopsis already; that is not a conflict.
      const synopsisFlushedThisTurn = assist.synopsisBody !== undefined
        && digest(synopsisOnDiskNow) === digest(assist.synopsisBody)
      if (synopsisChangedWhileRunning && !synopsisFlushedThisTurn) {
        writeNotices.push("生成期间梗概文件已发生变更，本轮保留最新版本。")
      } else if (assist.synopsisBody !== undefined
        && (!userEditedSinceAgent
          || (preciseHostAction === "start_compose" && !synopsisReady)
          || planningWriteIntent?.synopsis === "rewrite"
          || writeScope?.synopsis === "rewrite")) {
        // Rewrite invalidates downstream materials so the stage bar returns to 梗概
        // (materials-only resolve would otherwise stay on 草稿 while old 细纲/草稿 remain).
        const rewriteSynopsis = planningWriteIntent?.synopsis === "rewrite"
          || writeScope?.synopsis === "rewrite"
        const synopsisRestageChangesStage = outlineReadyAtStart || readyDraft !== undefined || chapterBodyMarkdown !== undefined
        if (rewriteSynopsis && !independentMaterials && assist.outlineBody === undefined && assist.appendedDraft === undefined
          && (!managedConfirmation || (synopsisRestageChangesStage
            && await confirmChange("回退到梗概阶段，清除旧细纲和工作草稿")))) {
          try {
            await this.dependencies.chapterSynopsis.restageChapter({
              projectId: input.projectId,
              workspaceRootRef: input.workspaceRootRef,
              chapterSequence: session.chapterSequence,
              targetStage: "synopsis",
              reason: "用户要求重写梗概：清除下游细纲与草稿表面，阶段回到梗概",
            })
            restagedToSynopsisThisTurn = true
            writeNotices.push("已回退到梗概阶段：旧细纲已清除，草稿表面已清空，请按新梗概重写下游。")
          } catch (error) {
            runtimeLog("warn", "synopsis-conversation", "restage-on-synopsis-rewrite-failed", {
              projectId: input.projectId,
              sessionId: session.sessionId,
              error: error instanceof Error ? error.message : String(error),
            })
            writeNotices.push("重写梗概时未能自动回退下游材料，阶段条可能仍停在更后节点；请再试或调用 restage_chapter。")
          }
        }
        wroteSynopsisBody = true
        const preserveTitle = writeScope !== undefined && writeScope.advance !== true
          && writeScope.chapterTitle !== true && synopsisReady
        const resolvedTitle = preserveTitle ? sessionTitle
          : assist.chapterTitle?.trim() ?? extractSynopsisTitleFromDocument(assist.synopsisBody)
        if (resolvedTitle !== undefined && resolvedTitle.length > 0) {
          const nextPath = deriveSynopsisMarkdownPath(session.chapterSequence, resolvedTitle, nextVolume)
          this.emitDiscussEdit(input.projectId, {
            path: nextPath,
            kind: "synopsis",
            status: "running",
            summary: "正在写入剧情梗概",
          })
          if (nextPath !== synopsisPath) {
            await this.dependencies.workspace.saveSynopsisMarkdown(
              input.workspaceRootRef,
              nextPath,
              assist.synopsisBody,
            )
            await this.relocateOutlineBesideSynopsis(
              input.workspaceRootRef,
              synopsisPath,
              nextPath,
            )
            await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, synopsisPath)
            synopsisPath = nextPath
            sessionTitle = resolvedTitle
          } else {
            await this.dependencies.workspace.saveSynopsisMarkdown(
              input.workspaceRootRef,
              synopsisPath,
              assist.synopsisBody,
            )
            sessionTitle = resolvedTitle
          }
          this.emitDiscussEdit(input.projectId, {
            path: synopsisPath,
            kind: "synopsis",
            status: "completed",
            summary: "已写入剧情梗概",
          })
        } else {
          const nextPath = deriveSynopsisMarkdownPath(
            session.chapterSequence,
            sessionTitle,
            nextVolume,
          )
          this.emitDiscussEdit(input.projectId, {
            path: nextPath,
            kind: "synopsis",
            status: "running",
            summary: "正在写入剧情梗概",
          })
          if (nextPath !== synopsisPath) {
            await this.dependencies.workspace.saveSynopsisMarkdown(
              input.workspaceRootRef,
              nextPath,
              assist.synopsisBody,
            )
            await this.relocateOutlineBesideSynopsis(
              input.workspaceRootRef,
              synopsisPath,
              nextPath,
            )
            await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, synopsisPath)
            synopsisPath = nextPath
          } else {
            await this.dependencies.workspace.saveSynopsisMarkdown(
              input.workspaceRootRef,
              synopsisPath,
              assist.synopsisBody,
            )
          }
          this.emitDiscussEdit(input.projectId, {
            path: synopsisPath,
            kind: "synopsis",
            status: "completed",
            summary: "已写入剧情梗概",
          })
        }
        lastAgentDigest = digest(assist.synopsisBody)
        nextSynopsisContentState = hasPlanningContent(assist.synopsisBody, true) ? "ai_written" : "empty"
        await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
          projectId: input.projectId,
          chapterSequence: session.chapterSequence,
          kind: "synopsis",
          state: nextSynopsisContentState,
          markdown: assist.synopsisBody,
        })
      } else if (assist.synopsisBody !== undefined && userEditedSinceAgent
        && planningWriteIntent?.synopsis !== "rewrite"
        && writeScope?.synopsis !== "rewrite") {
        writeNotices.push("梗概文件有你的手改内容，模型未确认本轮要重写该文档，因此已保留原文。")
        this.emitDiscussEdit(input.projectId, {
          path: synopsisPath,
          kind: "synopsis",
          status: "failed",
          summary: "未落盘：你刚改过梗概文件",
        })
        runtimeLog("debug", "synopsis-conversation", "skipped-agent-overwrite", {
          projectId: input.projectId,
          sessionId: session.sessionId,
        })
      } else if ((assist.chapterTitle !== undefined || nextVolume !== currentVolume) && !userEditedSinceAgent) {
        const resolvedTitle = assist.chapterTitle?.trim() ?? sessionTitle
        if (resolvedTitle.length > 0) {
          const nextPath = deriveSynopsisMarkdownPath(session.chapterSequence, resolvedTitle, nextVolume)
          if (nextPath !== synopsisPath) {
            const currentBody = await this.readSynopsisFile(input.workspaceRootRef, synopsisPath)
            await this.dependencies.workspace.saveSynopsisMarkdown(
              input.workspaceRootRef,
              nextPath,
              currentBody,
            )
            await this.relocateOutlineBesideSynopsis(
              input.workspaceRootRef,
              synopsisPath,
              nextPath,
            )
            await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, synopsisPath)
            synopsisPath = nextPath
            if (assist.chapterTitle !== undefined) sessionTitle = resolvedTitle
          } else if (assist.chapterTitle !== undefined) {
            sessionTitle = resolvedTitle
          }
        }
      }

      // 用户明确获准改章名时：规划文件改名后，同步重命名已发布正文，章节面板才会立刻显示新标题。
      if (writeScope?.chapterTitle === true && assist.chapterTitle !== undefined && !userEditedSinceAgent
        && assist.titleAlignTarget === undefined) {
        const synced = await this.applyTitleAlignTarget({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          chapterSequence: session.chapterSequence,
          target: "planning",
          synopsisPath,
          sessionTitle,
          volumeFolderName: nextVolume,
        })
        synopsisPath = synced.synopsisPath
        sessionTitle = synced.sessionTitle
        writeNotices.push(...synced.notices.filter((notice) => !notice.includes("未能同时找到")))
      }

      if (assist.titleAlignTarget !== undefined) {
        const aligned = await this.applyTitleAlignTarget({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          chapterSequence: session.chapterSequence,
          target: assist.titleAlignTarget,
          synopsisPath,
          sessionTitle,
          volumeFolderName: nextVolume,
        })
        synopsisPath = aligned.synopsisPath
        sessionTitle = aligned.sessionTitle
        writeNotices.push(...aligned.notices)
      }

      let styleDiskMarkdown: string | undefined
      try {
        styleDiskMarkdown = await this.dependencies.workspace.readMarkdown(
          input.workspaceRootRef,
          WORK_STYLE_RULE_PATH,
        )
      } catch {
        styleDiskMarkdown = undefined
      }
      if (styleGateState.status === "ready" && digest(styleDiskMarkdown ?? "") !== styleGateState.styleDigest) {
        styleGateState = await this.dependencies.conversation.transitionWorkStyleGate({
          projectId: input.projectId,
          event: {
            type: "style_document_changed",
            currentDigest: digest(styleDiskMarkdown ?? ""),
            ...(styleDiskMarkdown === undefined ? {} : { markdown: styleDiskMarkdown }),
          },
          updatedAtMs: this.dependencies.now(),
        })
      }
      const styleGated = applyColdStartStyleGate({
        assist,
        diskStyleMarkdown: styleDiskMarkdown,
        availableProseStylePaths,
        availableNovelMajorCategoryRulePaths,
        availableNovelSubcategoryRulePaths,
        gateReady: workStyleGateReadyAtStart && canProceedPastWorkStyleGate(styleGateState),
        styleChoicePending: styleGateState.status === "awaiting_choice",
      })
      let coldStartStyleNeedsChoice = styleGated.blocked
      assist = styleGated.assist
      if (styleGated.notices.length > 0) writeNotices.push(...styleGated.notices)
      const requestedCreationDeskSettings = workStyleGateReadyAtStart
        ? sanitizeCreationDeskSettings({
            update: assist.creationDeskSettings,
            availableDescriptionRulePaths,
            availableProseStylePaths,
            availableNovelMajorCategoryRulePaths,
            availableNovelSubcategoryRulePaths,
          })
        : undefined
      const rejectedCreationDeskRulePaths = workStyleGateReadyAtStart
        ? getRejectedCreationDeskRulePaths({
            update: assist.creationDeskSettings,
            availableDescriptionRulePaths,
            availableProseStylePaths,
            availableNovelMajorCategoryRulePaths,
            availableNovelSubcategoryRulePaths,
          })
        : []

      if (assist.volumeChapterPlans !== undefined && assist.volumeChapterPlans.length > 0) {
        const allowsWholeVolumePlanning = writeScope === undefined
          ? assist.planningWriteIntent?.volume === "whole_volume"
          : writeScope.volume === "whole_volume"
        const { allowed, deferred } = partitionVolumeChapterPlansBySequence(
          assist.volumeChapterPlans,
          session.chapterSequence,
          allowsWholeVolumePlanning,
        )
        if (deferred.length > 0) {
          assist = { ...assist, volumeChapterPlans: allowed }
          const deferredSequences = [...new Set(deferred.map((plan) => plan.chapterSequence))].sort((a, b) => a - b)
          writeNotices.push(
            `按章顺序门禁：当前是第${String(session.chapterSequence)}章，已暂缓第${deferredSequences.join("、")}章的梗概/细纲规划。请先完成当前章梗概、细纲与正文草稿，再继续下一章。`,
          )
          runtimeLog("warn", "synopsis-conversation", "chapter_sequence.planning_deferred", {
            projectId: input.projectId,
            sessionId: session.sessionId,
            currentSequence: session.chapterSequence,
            deferredSequences,
          })
        }
      }

      if (assist.volumePlanMeta?.targetChapterCount !== undefined
        && assist.volumePlanMeta.targetWordCount !== undefined) {
        const planVolume = nextVolume
          ?? extractVolumeFolderNameFromPath(synopsisPath)
          ?? DEFAULT_VOLUME_FOLDER_NAME
        const planPath = `大纲/${planVolume}.批量计划.md`
        let previousStartSequence: number | undefined
        try {
          const previousPlan = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, planPath)
          const previousJson = previousPlan.match(/```json\s*([\s\S]*?)\s*```/u)?.[1]
          if (previousJson !== undefined) {
            const parsed: unknown = JSON.parse(previousJson)
            if (typeof parsed === "object" && parsed !== null) {
              const startSequence = (parsed as Record<string, unknown>).startSequence
              if (typeof startSequence === "number" && Number.isInteger(startSequence) && startSequence > 0) {
                previousStartSequence = startSequence
              }
            }
          }
        } catch {
          previousStartSequence = undefined
        }
        const plan: VolumePlanningState = {
          volumeFolderName: planVolume,
          startSequence: previousStartSequence ?? (assist.volumeChapterPlans?.length
            ? Math.min(...assist.volumeChapterPlans.map((chapter) => chapter.chapterSequence))
            : session.chapterSequence),
          targetChapterCount: assist.volumePlanMeta.targetChapterCount,
          targetWordCount: assist.volumePlanMeta.targetWordCount,
          synopsisWriteCount: volumePlanningState?.synopsisWriteCount ?? 0,
          outlineWriteCount: volumePlanningState?.outlineWriteCount ?? 0,
          ...(volumePlanningState?.storyline === undefined ? {} : { storyline: volumePlanningState.storyline }),
          ...(volumePlanningState?.storylineConfirmedAtMs === undefined ? {} : { storylineConfirmedAtMs: volumePlanningState.storylineConfirmedAtMs }),
          ...(assist.volumePlanMeta.notes === undefined ? {} : { notes: assist.volumePlanMeta.notes }),
        }
        volumePlanningState = plan
        await this.dependencies.workspace.saveUserMarkdown(
          input.workspaceRootRef,
          planPath,
          serializeVolumePlanningState(plan),
        )
      }

      if (assist.volumeChapterPlans !== undefined && assist.volumeChapterPlans.length > 0) {
        const planVolume = nextVolume
          ?? extractVolumeFolderNameFromPath(synopsisPath)
          ?? DEFAULT_VOLUME_FOLDER_NAME
        for (const plan of assist.volumeChapterPlans) {
          const existing = await this.dependencies.chapterSynopsis.getWorkflowGate({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            chapterSequence: plan.chapterSequence,
          })
          const hasProtectedPlanning = (
            existing.synopsis.contentState === "manual_modified" && existing.synopsis.markdown !== plan.synopsisBody
          ) || (
            existing.outline.contentState === "manual_modified" && existing.outline.markdown !== plan.outlineBody
          )
          const outsideVolume = [existing.synopsis.path, existing.outline.path, existing.body.path].some(
            (path) => path !== undefined && extractVolumeFolderNameFromPath(path) !== planVolume,
          )
          if (hasProtectedPlanning || outsideVolume) {
            writeNotices.push(hasProtectedPlanning
              ? `第${String(plan.chapterSequence)}章有手改规划，已保留。需要调整时可针对该章提出修改。`
              : `第${String(plan.chapterSequence)}章已有材料归属其他卷，已跳过。`)
            continue
          }
          const persisted = await this.persistVolumeChapterPlan({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            plan,
            volumeFolderName: planVolume,
            ...(existing.synopsis.path === undefined ? {} : { synopsisPath: existing.synopsis.path }),
            ...(existing.outline.path === undefined ? {} : { outlinePath: existing.outline.path }),
          })
          for (const [kind, markdown, contentState] of [
            ["synopsis", plan.synopsisBody, existing.synopsis.contentState],
            ["outline", plan.outlineBody, existing.outline.contentState],
          ] as const) {
            if (contentState === "manual_modified") continue
            await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
              projectId: input.projectId,
              chapterSequence: plan.chapterSequence,
              kind,
              markdown,
              state: hasPlanningContent(markdown, kind === "synopsis") ? "ai_written" : "empty",
            })
          }
          if (plan.chapterSequence === session.chapterSequence) {
            wroteSynopsisBody = true
            savedOutlineThisTurn = true
            synopsisPath = persisted.synopsisPath
            sessionTitle = persisted.title
            lastAgentDigest = digest(plan.synopsisBody)
            nextSynopsisContentState = hasPlanningContent(plan.synopsisBody, true) ? "ai_written" : "empty"
            nextOutlineContentState = hasPlanningContent(plan.outlineBody, false) ? "ai_written" : "empty"
          }
        }
      }

      const outlinePath = siblingPlanningMarkdownPath(synopsisPath, "outline")
        ?? deriveOutlineMarkdownPath(
          session.chapterSequence,
          sessionTitle,
          extractVolumeFolderNameFromPath(synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
        )
      const synopsisMarkdownAfterWrites = await this.readSynopsisFile(input.workspaceRootRef, synopsisPath)
      const synopsisReadyForOutline = hasPlanningContent(synopsisMarkdownAfterWrites, true)
      const outlineWriteAllowed = independentMaterials || (synopsisReadyForOutline && (writeScope?.synopsis === undefined || wroteSynopsisBody))
      if (assist.bodyEdits !== undefined) {
        this.emitDiscussEdit(input.projectId, {
          path: outlinePath,
          kind: "body_edits",
          status: "running",
          summary: "正在局部更新细纲",
          opsAttempted: assist.bodyEdits.ops.length,
        })
        if (!outlineWriteAllowed) {
          writeNotices.push("剧情梗概尚未完成：本轮细纲未落盘，请先补齐剧情梗概。")
          this.emitDiscussEdit(input.projectId, {
            path: outlinePath,
            kind: "body_edits",
            status: "failed",
            summary: "未落盘：缺少有效剧情梗概",
            opsAttempted: assist.bodyEdits.ops.length,
            opsApplied: 0,
          })
          runtimeLog("debug", "synopsis-conversation", "outline-edits-blocked-missing-synopsis", {
            projectId: input.projectId,
            sessionId: session.sessionId,
          })
        } else if (userEditedOutlineSinceAgent && planningWriteIntent?.outline !== "patch") {
          writeNotices.push(planningWriteIntent?.outline === "rewrite"
            ? "本轮意图要求整篇重写细纲，但模型返回了局部编辑，本轮未应用。"
            : "细纲文件有你的手改内容，模型未确认本轮要局部修改，因此已保留原文。")
          this.emitDiscussEdit(input.projectId, {
            path: outlinePath,
            kind: "body_edits",
            status: "failed",
            summary: "未落盘：你刚改过细纲文件",
            opsAttempted: assist.bodyEdits.ops.length,
            opsApplied: 0,
          })
        } else {
          const currentOutline = await this.readSynopsisFile(input.workspaceRootRef, outlinePath)
          if (currentOutline.trim().length === 0) {
            writeNotices.push("细纲文件尚不存在或为空，无法局部编辑；请先输出完整 outlineBody。")
            this.emitDiscussEdit(input.projectId, {
              path: outlinePath,
              kind: "body_edits",
              status: "failed",
              summary: "未落盘：细纲为空或不存在",
              opsAttempted: assist.bodyEdits.ops.length,
              opsApplied: 0,
            })
          } else if (
            assist.bodyEdits.baseDigest !== undefined
            && digest(currentOutline) !== assist.bodyEdits.baseDigest
          ) {
            writeNotices.push("细纲已变化（baseDigest 不匹配），本轮 bodyEdits 未落盘。请基于最新细纲重抄 oldText，或改吐全量 outlineBody。")
            this.emitDiscussEdit(input.projectId, {
              path: outlinePath,
              kind: "body_edits",
              status: "failed",
              summary: "未落盘：baseDigest 不匹配",
              opsAttempted: assist.bodyEdits.ops.length,
              opsApplied: 0,
            })
          } else {
            const applied = await editChapterFileResult(this.dependencies.chapterFileTools, currentOutline, assist.bodyEdits.ops, input.signal)
            if (!applied.ok) {
              writeNotices.push(`${applied.reason}；细纲未改盘。请重贴锚点或改吐全量 outlineBody。`)
              this.emitDiscussEdit(input.projectId, {
                path: outlinePath,
                kind: "body_edits",
                status: "failed",
                summary: applied.reason,
                opsAttempted: assist.bodyEdits.ops.length,
                opsApplied: 0,
              })
            } else {
              await this.dependencies.workspace.saveSynopsisMarkdown(
                input.workspaceRootRef,
                outlinePath,
                applied.content,
              )
              lastOutlineAgentDigest = digest(applied.content)
              savedOutlineThisTurn = true
              nextOutlineContentState = hasPlanningContent(applied.content, false) ? "ai_written" : "empty"
              await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
                projectId: input.projectId,
                chapterSequence: session.chapterSequence,
                kind: "outline",
                state: nextOutlineContentState,
                markdown: applied.content,
              })
              writeNotices.push(`已局部更新细纲（${String(applied.appliedCount)} 处）。`)
              this.emitDiscussEdit(input.projectId, {
                path: outlinePath,
                kind: "body_edits",
                status: "completed",
                summary: `已局部更新细纲（${String(applied.appliedCount)} 处）`,
                opsAttempted: assist.bodyEdits.ops.length,
                opsApplied: applied.appliedCount,
              })
            }
          }
        }
      } else if (assist.outlineBody !== undefined && outlineWriteAllowed) {
        this.emitDiscussEdit(input.projectId, {
          path: outlinePath,
          kind: "outline",
          status: "running",
          summary: "正在写入剧情细纲",
        })
        const currentOutline = await this.readSynopsisFile(input.workspaceRootRef, outlinePath)
        // Host synopsis restage deletes the outline mid-turn; that digest change is expected and
        // must not block the same turn from writing a replacement outline (+ draft).
        // Same-turn write_draft may also flush outlineBody already — treat that as our write.
        const outlineFlushedThisTurn = digest(currentOutline) === digest(assist.outlineBody)
        if (!restagedToSynopsisThisTurn && !outlineFlushedThisTurn
          && digest(currentOutline) !== digest(outlineMarkdown)) {
          writeNotices.push("生成期间细纲文件已发生变更，本轮保留最新版本。")
          this.emitDiscussEdit(input.projectId, {
            path: outlinePath, kind: "outline", status: "failed", summary: "未落盘：细纲已变化",
          })
        } else if (!restagedToSynopsisThisTurn && !outlineFlushedThisTurn
          && userEditedOutlineSinceAgent
          && hasPlanningContent(currentOutline, false)
          && planningWriteIntent?.outline !== "rewrite"
          && writeScope?.outline !== "rewrite"
          && writeScope?.outline !== "create") {
          writeNotices.push(planningWriteIntent?.outline === "patch"
            ? "本轮意图要求局部修改细纲，但模型返回了整篇内容，本轮未覆盖手改。"
            : "细纲文件有你的手改内容，模型未确认本轮要重写整篇细纲，因此已保留原文。")
          this.emitDiscussEdit(input.projectId, {
            path: outlinePath,
            kind: "outline",
            status: "failed",
            summary: "未落盘：你刚改过细纲文件",
          })
        } else {
          if (!independentMaterials && assist.appendedDraft === undefined && assist.chapterDraftProposal === undefined
            && (planningWriteIntent?.outline === "rewrite" || writeScope?.outline === "rewrite")
            && (!managedConfirmation || ((readyDraft !== undefined || chapterBodyMarkdown !== undefined)
              && await confirmChange("回退到细纲阶段，清除旧工作草稿")))) {
            await this.dependencies.chapterSynopsis.restageChapter({
              projectId: input.projectId,
              workspaceRootRef: input.workspaceRootRef,
              chapterSequence: session.chapterSequence,
              targetStage: "outline",
              reason: "用户要求重写细纲：清除下游草稿表面，阶段回到细纲",
            })
            restagedToOutlineThisTurn = true
            writeNotices.push("已回退到细纲阶段：草稿表面已清空，请按新细纲重写草稿。")
          }
          await this.dependencies.workspace.saveSynopsisMarkdown(
            input.workspaceRootRef,
            outlinePath,
            assist.outlineBody,
          )
          lastOutlineAgentDigest = digest(assist.outlineBody)
          savedOutlineThisTurn = true
          nextOutlineContentState = hasPlanningContent(assist.outlineBody, false) ? "ai_written" : "empty"
          await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
            projectId: input.projectId,
            chapterSequence: session.chapterSequence,
            kind: "outline",
            state: nextOutlineContentState,
            markdown: assist.outlineBody,
          })
          this.emitDiscussEdit(input.projectId, {
            path: outlinePath,
            kind: "outline",
            status: "completed",
            summary: "已写入剧情细纲",
          })
        }
      } else if (assist.outlineBody !== undefined) {
        writeNotices.push("剧情梗概尚未完成：本轮细纲未落盘，请先补齐剧情梗概。")
        this.emitDiscussEdit(input.projectId, {
          path: outlinePath,
          kind: "outline",
          status: "failed",
          summary: "未落盘：缺少有效剧情梗概",
        })
        runtimeLog("debug", "synopsis-conversation", "outline-blocked-missing-synopsis", {
          projectId: input.projectId,
          sessionId: session.sessionId,
        })
      }

      const wroteOutlineThisTurn = lastOutlineAgentDigest !== undefined
        && lastOutlineAgentDigest !== session.lastOutlineAgentDigest
      if (synopsisReadyForOutline && wroteSynopsisBody && (batchAutomation || autonomousSynopsis)) {
        nextSynopsisConfirmedAtMs = nowMs
        emitProceedProgress("synopsis_discuss", "done")
      } else if (wroteSynopsisBody && !confirmingSynopsis) {
        nextSynopsisConfirmedAtMs = undefined
      }
      if (synopsisReadyForOutline && (confirmingSynopsis || ((batchAutomation || autonomousSynopsis) && wroteSynopsisBody))) {
        nextSynopsisConfirmedAtMs = nextSynopsisConfirmedAtMs ?? nowMs
      }
      if (wroteSynopsisBody) {
        emitProceedProgress("synopsis_discuss", autonomousSynopsis || batchAutomation ? "done" : "waiting")
      }
      // Draft services read the persisted gate, including changes made in this turn.
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        synopsisPath,
        synopsisConfirmedAtMs: nextSynopsisConfirmedAtMs ?? null,
        updatedAtMs: nowMs,
      })

      if (volumeCleanupFolder !== undefined) {
        await this.tryRemoveEmptyVolumeDirectory(input.workspaceRootRef, volumeCleanupFolder)
      }

      const outlineMarkdownAfterWrites = await this.readSynopsisFile(input.workspaceRootRef, outlinePath)
      const hasOutlineOnDisk = hasPlanningContent(outlineMarkdownAfterWrites, false)
      if (
        assist.planningWriteIntent?.outline !== undefined
        && !isCurrentUserFocusChange(assist.focusChange, input.message)
        && synopsisReadyForOutline
        && !hasOutlineOnDisk
      ) {
        writeNotices.push(
          `系统状态：第${String(session.chapterSequence)}章细纲没有收到可保存的结构化内容，文件仍未写入；正文草稿不能越过细纲门禁。`,
        )
      }
      // Every chapter must have a non-empty outline before a draft can be written.
      const bodyWriteAllowed = synopsisReadyForOutline && hasOutlineOnDisk
        && (writeScope?.synopsis === undefined || wroteSynopsisBody)
        && (writeScope?.outline === undefined || savedOutlineThisTurn)
      if (wroteOutlineThisTurn) {
        emitProceedProgress(
          "outline_discuss",
          autonomousOutline || batchAutomation ? "done" : "waiting",
        )
      }
      const mustStopAfterOutline = wroteOutlineThisTurn
        && !autonomousOutline
        && !autonomousDraft
        && !batchAutomation
        && assist.planningWriteIntent?.draft !== "write"
      const blockBodyPipeline = !independentMaterials && (!bodyWriteAllowed || mustStopAfterOutline)
      let draftAssist = assist
      if (blockBodyPipeline) {
        if (
          assist.chapterDraftProposal !== undefined
          || (assist.chapterDraftProposals?.length ?? 0) > 0
          || assist.appendedDraft !== undefined
        ) {
          writeNotices.push("请先完成剧情梗概并写入细纲，再开始正文草稿。")
        }
        const {
          chapterDraftProposal: _blockedProposal,
          chapterDraftProposals: _blockedProposals,
          appendedDraft: _blockedAppended,
          reusedDraft: _blockedReuse,
          continueTurn: _blockedContinue,
          ...assistWithoutBodyWrites
        } = assist
        draftAssist = {
          ...assistWithoutBodyWrites,
          choices: (hasOutlineOnDisk || wroteOutlineThisTurn)
            ? mergeConfirmOutlineChoice(assist.choices)
            : assist.choices,
        }
      } else if (!autonomousDraft && !nextChapterAuto && !batchAutomation) {
        // Keep a requested focus action; the focus gate below distinguishes it from automatic progression.
        const { continueTurn: _stepContinue, ...assistWithoutJump } = assist
        draftAssist = assistWithoutJump
      }

      const assistantMessageId = this.dependencies.createId()
      const draftVolume = extractVolumeFolderNameFromPath(synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
      const deferredDraftSequences: number[] = []
      let draftApply: Awaited<ReturnType<SynopsisConversationService["applyDiscussChapterDraft"]>>
      if (draftAssist.chapterDraftProposal === undefined && draftAssist.appendedDraft !== undefined) {
        draftApply = { appended: draftAssist.appendedDraft }
      } else if (draftAssist.chapterDraftProposal === undefined && draftAssist.reusedDraft !== undefined) {
        const { versionId, label } = draftAssist.reusedDraft
        draftApply = { unchanged: true, versionId, notice: `草稿未变（仍为 ${label}）` }
      } else {
        draftApply = await this.applyDiscussChapterDraft({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          chapterSequence: session.chapterSequence,
          volumeFolderName: draftVolume,
          ...(draftAssist.chapterDraftProposal === undefined ? {} : { proposal: draftAssist.chapterDraftProposal }),
          ...(independentMaterials ? { workingDraftOnly: true, validateBody: (body: string) => assertDiscussDraftLength(session.chapterSequence, body, input.presentation) } : {}),
          messageId: assistantMessageId,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      }
      if (draftApply.notice !== undefined) writeNotices.push(draftApply.notice)
      let draftSaveBlocked = draftApply.blocked === true
      if (draftApply.deferredSequence !== undefined) deferredDraftSequences.push(draftApply.deferredSequence)
      if (draftAssist.chapterDraftProposals !== undefined) {
        for (const entry of draftAssist.chapterDraftProposals) {
          const applied = await this.applyDiscussChapterDraft({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            chapterSequence: entry.chapterSequence,
            volumeFolderName: draftVolume,
            proposal: {
              base: entry.base,
              heading: entry.heading,
              body: entry.body,
              ...(entry.baseDraftVersionId === undefined ? {} : { baseDraftVersionId: entry.baseDraftVersionId }),
            },
            messageId: assistantMessageId,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
          if (applied.notice !== undefined) writeNotices.push(applied.notice)
          draftSaveBlocked ||= applied.blocked === true
          if (applied.deferredSequence !== undefined) deferredDraftSequences.push(applied.deferredSequence)
          if (entry.chapterSequence === session.chapterSequence
            && (applied.appended !== undefined || (applied.unchanged === true && draftApply.appended === undefined))) {
            draftApply = applied
          }
        }
      }
      if (deferredDraftSequences.length > 0) {
        const nextSequence = await this.dependencies.chapters.nextChapterSequence(input.projectId)
        this.applyChapterSequenceTodoGate(
          input.projectId,
          session.sessionId,
          nextSequence,
          deferredDraftSequences,
        )
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: session.sessionId,
          projectId: input.projectId,
          createdAtMs: this.dependencies.now(),
          messages: [{
            role: "system",
            kind: "phase_instruction",
            content: JSON.stringify({
              protocol: "discuss-gate-v1",
              gate: "chapter_sequence_publish",
              nextSequence,
              deferredSequences: deferredDraftSequences,
              message: discussChapterSequenceGateHint(nextSequence, deferredDraftSequences),
            }),
          }],
        })
        runtimeLog("info", "synopsis-conversation", "chapter_sequence.gate_applied", {
          projectId: input.projectId,
          sessionId: session.sessionId,
          nextSequence,
          deferredSequences: deferredDraftSequences,
        })
      }
      if (
        assist.planningWriteIntent?.draft === "write"
        && !isCurrentUserFocusChange(assist.focusChange, input.message)
        && draftApply.appended === undefined
        && draftApply.unchanged !== true
        && !assist.content.includes("没有写入草稿版本")
      ) {
        writeNotices.push(
          `系统状态：第${String(session.chapterSequence)}章草稿未落入草稿版本（${draftApply.notice ?? "未收到可保存的完整正文"}）。正式正文未变更。`,
        )
      }
      let appliedFocusSequence: number | undefined
      let focusGateDeferred = false
      if (draftSaveBlocked) {
        writeNotices.push("草稿保存失败，已暂停自动推进；请先处理上述阻塞原因，再重试当前步骤。")
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: session.sessionId,
          projectId: input.projectId,
          createdAtMs: this.dependencies.now(),
          messages: [{ role: "system", kind: "phase_instruction", content: JSON.stringify({
            protocol: "discuss-gate-v1",
            gate: "draft_save_failed",
            message: writeNotices.join("\n"),
          }) }],
        })
      }
      if (!draftSaveBlocked && draftAssist.focusChange !== undefined) {
        if (agentMode === "plan") {
          writeNotices.push("当前是 Plan 模式，本轮不修改章节焦点。")
        } else if (focusLocked) {
          writeNotices.push("当前入口已锁定焦点，本轮 focusChange 未生效。")
        } else if (batchAutomation) {
          writeNotices.push("批量推演中焦点由系统推进，本轮 focusChange 未生效。")
        } else if (
          draftAssist.focusChange.chapterSequence !== session.chapterSequence
          && !nextChapterAuto
          && !isCurrentUserFocusChange(draftAssist.focusChange, input.message)
        ) {
          writeNotices.push("当前推进模式不允许自动换章，且本轮未提供用户换章指令依据，焦点保持不变。用户明确要求换章时可直接执行。")
        } else if (managedConfirmation && !(await confirmChange(`切换讨论焦点到第${String(draftAssist.focusChange.chapterSequence)}章`))) {
          writeNotices.push("用户取消了焦点切换，当前章节保持不变。")
        } else {
          const targetSequence = draftAssist.focusChange.chapterSequence
          const nextSequence = await this.waitForChapterSequenceGate(input.projectId, targetSequence)
          if (targetSequence > nextSequence) {
            focusGateDeferred = true
            this.applyChapterSequenceTodoGate(input.projectId, session.sessionId, nextSequence, [targetSequence])
            writeNotices.push(
              `门禁：第${String(nextSequence)}章尚未完成图修订发布，焦点暂留；完成后将自动继续推进到第${String(targetSequence)}章。`,
            )
          } else {
            try {
              await this.setFocus({
                projectId: input.projectId,
                workspaceRootRef: input.workspaceRootRef,
                chapterSequence: targetSequence,
                focusKind: draftAssist.focusChange.focusKind ?? "plot_synopsis",
                 enterVolumeRevision: isCurrentUserFocusChange(draftAssist.focusChange, input.message) && draftAssist.continueTurn === true,
              })
              appliedFocusSequence = targetSequence
              writeNotices.push(`已将讨论焦点调整到第 ${String(targetSequence)} 章（无需确认）。`)
            } catch (error) {
              if (!isPrecedingChapterPublishGateError(error)) throw error
              focusGateDeferred = true
              writeNotices.push(`门禁：前一章尚未发布，焦点暂留；完成后将自动继续推进到第${String(targetSequence)}章。`)
            }
          }
        }
      }
      const gateDeferred = !focusLocked && (focusGateDeferred || deferredDraftSequences.length > 0)
      const workflowChoices = filterDiscussChoices(
        (draftAssist.choices ?? (wroteSynopsisBody && !hasOutlineOnDisk && writeScope?.outline === undefined
          && scopedComposeIntent(writeScope) !== undefined
          ? [{ label: "用这份梗概写细纲", action: "confirm_synopsis" as const }]
          : undefined))?.filter((choice) => choice.action !== "promote_draft_to_body"),
        {
          focusLocked,
          synopsisReady: synopsisReadyForOutline,
          synopsisConfirmed,
          outlineReady: hasOutlineOnDisk,
          offerSynopsisConfirmation: !autonomousSynopsis
            && !batchAutomation
            && !volumePlanningNeedsFirstWrite
            && !volumeStoryNeedsUser
            && !coldStartStyleNeedsChoice
            && !hasOutlineOnDisk
            && !confirmingSynopsis,
          ...(appliedFocusSequence === undefined ? {} : { appliedFocusSequence }),
        },
      )
      const planningChoices = volumePlanningNeedsFirstWrite
        ? workflowChoices?.filter((choice) => ![
            "confirm_synopsis", "confirm_arc_plan", "set_focus", "start_turn", "promote_draft_to_body",
          ].includes(choice.action))
        : workflowChoices
      let persistedChoices: SynopsisConversationChoice[] | undefined = draftSaveBlocked
        ? [
            { label: "检查当前章节规划与阻塞原因", action: "continue_discuss" as const },
            { label: "修复阻塞后重试保存草稿", action: "continue_discuss" as const },
          ]
        : coldStartStyleNeedsChoice
        ? assist.choices ?? []
        : volumePlanningNeedsFirstWrite
        ? planningChoices ?? buildFallbackDiscussChoices({
            volumePlanningNeedsFirstWrite,
            volumeFolderName: nextVolume,
          })
        : !synopsisReadyForOutline && workflowChoices === undefined
        ? [{ label: "先完成剧情梗概", action: "continue_discuss" as const }]
        : workflowChoices ?? buildFallbackDiscussChoices({
            volumePlanningNeedsFirstWrite,
            volumeFolderName: nextVolume,
          })
      const todosStillOpen = !discussTodosAreSettled(
        synopsisConversationStreamHub.peek(input.projectId, session.sessionId).todos,
      )
      const offeredChoices = persistedChoices ?? []
      const waitingOnUser = (coldStartStyleNeedsChoice || volumeStoryNeedsUser || !withinChapterAuto) && offeredChoices.length > 0

      let assistantContent = volumePlanningNeedsFirstWrite && workStyleGateReadyAtStart
        ? buildVolumeFirstWriteGateReply(volumePlanningState, nextVolume, volumePlanningWasReady && !volumeStoryNeedsUser)
        : writeNotices.length === 0
          ? assist.content
          : `${assist.content}\n\n——\n${writeNotices.join("\n")}`
      if (isSynopsisSendCancelled(input.projectId)) {
        throw new SynopsisSendCancelledError()
      }
      if (assist.stagingDelta !== undefined) {
        const stagingPaths = await this.applyStagingDelta({
          workspaceRootRef: input.workspaceRootRef,
          delta: assist.stagingDelta,
          sourceMessageId: assistantMessageId,
        })
        for (const path of stagingPaths) {
          this.emitDiscussEdit(input.projectId, {
            path,
            kind: "staging",
            status: "completed",
            summary: "已更新暂存区草稿",
          })
        }
      }
      if (assist.arcPlanMarkdown !== undefined) {
        if (!volumePlanningMarkdownHasContent(assist.arcPlanMarkdown)) throw new SynopsisInvalidStateError("卷大纲没有有效内容，不能推进首次写入状态")
        this.emitDiscussEdit(input.projectId, {
          path: ARC_PLAN_STAGING_PATH,
          kind: "arc_plan",
          status: "running",
          summary: "正在写入弧线规划",
        })
        await this.dependencies.workspace.saveUserMarkdown(
          input.workspaceRootRef,
          ARC_PLAN_STAGING_PATH,
          assist.arcPlanMarkdown,
        )
        this.emitDiscussEdit(input.projectId, {
          path: ARC_PLAN_STAGING_PATH,
          kind: "arc_plan",
          status: "completed",
          summary: "已写入弧线规划",
        })
        const volumeOutlinePath = volumeOutlinePlanPath(nextVolume)
        this.emitDiscussEdit(input.projectId, {
          path: volumeOutlinePath,
          kind: "arc_plan",
          status: "running",
          summary: "正在写入卷大纲",
        })
        await this.dependencies.workspace.saveUserMarkdown(
          input.workspaceRootRef,
          volumeOutlinePath,
          assist.arcPlanMarkdown,
        )
        if (volumePlanningState !== undefined) {
          volumePlanningState = incrementVolumePlanningWriteCount(volumePlanningState, "outline")
          await this.saveVolumePlanningState(input.workspaceRootRef, volumePlanningState)
        }
        this.emitDiscussEdit(input.projectId, {
          path: volumeOutlinePath,
          kind: "arc_plan",
          status: "completed",
          summary: "已写入卷大纲",
        })
      }
      if (assist.volumeSynopsisMarkdown !== undefined) {
        if (!volumePlanningMarkdownHasContent(assist.volumeSynopsisMarkdown)) throw new SynopsisInvalidStateError("卷梗概没有有效内容，不能推进首次写入状态")
        const volumeSynopsisPath = `大纲/${nextVolume}.梗概.md`
        await this.dependencies.workspace.saveUserMarkdown(
          input.workspaceRootRef,
          volumeSynopsisPath,
          assist.volumeSynopsisMarkdown,
        )
        if (volumePlanningState !== undefined) {
          volumePlanningState = incrementVolumePlanningWriteCount(volumePlanningState, "synopsis")
          await this.saveVolumePlanningState(input.workspaceRootRef, volumePlanningState)
        }
        this.emitDiscussEdit(input.projectId, {
          path: volumeSynopsisPath,
          kind: "arc_plan",
          status: "completed",
          summary: "已写入卷梗概",
        })
      }
      if (volumePlanningNeedsFirstWrite && workStyleGateReadyAtStart) {
        const ready = !volumeStoryNeedsUser && (await this.readVolumePlanningContext(input.workspaceRootRef, nextVolume, volumePlanningState)).ready
        assistantContent = buildVolumeFirstWriteGateReply(volumePlanningState, nextVolume, ready)
      }
      if (assist.presentationWrites !== undefined && assist.presentationWrites.length > 0) {
        for (const write of assist.presentationWrites) {
          this.emitDiscussEdit(input.projectId, {
            path: write.relativePath,
            kind: "presentation",
            status: "running",
            summary: `${write.mode === "create" ? "正在新建" : "正在更新"}表现规则`,
          })
        }
        await this.applyPresentationWrites({
          workspaceRootRef: input.workspaceRootRef,
          writes: assist.presentationWrites,
        })
        if (assist.presentationWrites.some((write) => (
          write.relativePath.replaceAll("\\", "/").replace(/^\.\//u, "") === WORK_STYLE_RULE_PATH
        ))) {
          const savedStyle = await this.dependencies.workspace.readMarkdown(
            input.workspaceRootRef,
            WORK_STYLE_RULE_PATH,
          )
          styleGateState = await this.syncSavedWorkStyle(input.projectId, savedStyle)
        }
        for (const write of assist.presentationWrites) {
          this.emitDiscussEdit(input.projectId, {
            path: write.relativePath,
            kind: "presentation",
            status: "completed",
            summary: `${write.mode} ${write.relativePath}`,
          })
        }
      }
      if (canProceedPastWorkStyleGate(styleGateState)) {
        coldStartStyleNeedsChoice = false
      }
      const creationDeskSettings = {
        ...requestedCreationDeskSettings,
        ...(!workStyleGateReadyAtStart && styleGateState.status === "ready"
          ? {
              proseStyleRulePath: styleGateState.selectedProseStylePath,
              novelMajorCategoryRulePath: styleGateState.novelMajorCategoryRulePath,
              novelSubcategoryRulePath: styleGateState.novelSubcategoryRulePath,
            }
          : {}),
      }
      if (Object.keys(creationDeskSettings).length > 0 && rejectedCreationDeskRulePaths.length === 0) {
        assistantContent += "\n\n创作台写作设置已同步，可在「写作设置」中继续调整。"
      } else if (Object.keys(creationDeskSettings).length > 0) {
        assistantContent += `\n\n创作台写作设置已部分同步；未应用规则路径：${rejectedCreationDeskRulePaths.join("、")}。`
      } else if (rejectedCreationDeskRulePaths.length > 0) {
        assistantContent += `\n\n创作台规则未切换，以下路径不存在或不可用：${rejectedCreationDeskRulePaths.join("、")}。`
      }
      const styleSelectionCompleted = !workStyleGateReadyAtStart
        && styleGateState.status === "ready"
      const volumePlanningCompletedThisTurn = volumePlanningNeedsFirstWrite
        && !volumeStoryNeedsUser
        && (await this.readVolumePlanningContext(input.workspaceRootRef, nextVolume, volumePlanningState)).ready
      let savedDraft = draftApply.appended
      const compositionReviewRecorded = discussResult.compositionReview
      const savedDraftPublished = savedDraft !== undefined && this.dependencies.revisions !== undefined
        && (await this.dependencies.revisions.readRevision(savedDraft.revisionTaskId)).status === "completed"
      const draftToReview = runStyleReview && !fullCompose && !draftSaveBlocked && !savedDraftPublished
        && appliedFocusSequence === undefined
        ? savedDraft ?? (draftApply.unchanged === true
          ? await this.findPublishableFocusDraft(input.projectId, session.chapterSequence)
          : undefined)
        : undefined
      let styleReviewNeedsAttention = false
      if (draftToReview !== undefined) {
        // Persist the chapter pointers before the cancellable review. Stop must leave the saved draft reachable.
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          synopsisPath,
          title: sessionTitle,
          ...(lastAgentDigest === undefined ? {} : { lastAgentDigest }),
          ...(lastOutlineAgentDigest === undefined ? {} : { lastOutlineAgentDigest }),
          synopsisContentState: nextSynopsisContentState,
          outlineContentState: nextOutlineContentState,
          synopsisConfirmedAtMs: nextSynopsisConfirmedAtMs === undefined ? null : nextSynopsisConfirmedAtMs,
          updatedAtMs: nowMs + 1,
        })
        const review = await this.reviewComposedDraft({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          sessionId: session.sessionId,
          chapterSequence: session.chapterSequence,
          model: input.model,
          draftVersionId: draftToReview.draftVersionId,
          draftLabel: draftToReview.draftLabel,
          synopsis: synopsisMarkdownAfterWrites,
          outline: outlineMarkdownAfterWrites,
          assistantContent, reviewVoiceReferences,
          readOnly: agentMode === "plan",
          ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.deadlineMs === undefined ? {} : { deadlineAtMs: routeStartedAt + input.deadlineMs }),
          ...(confirmWrite === undefined ? {} : { confirmWrite }),
        })
        styleReviewNeedsAttention = review.needsAttention
        if (review.appended !== undefined) {
          savedDraft = review.appended
          const { unchanged: _unchanged, ...delivery } = draftApply
          draftApply = { ...delivery, appended: review.appended }
        }
        assistantContent += `\n\n${review.summary}`
        // The draft service owns the version pointer, including manual edits made during review.
        const currentSession = await this.dependencies.conversation.findSession(session.sessionId)
        if (currentSession?.draftVersionId !== savedDraft?.draftVersionId) {
          const { appended: _appended, ...delivery } = draftApply
          draftApply = delivery
          savedDraft = undefined
        }
      }
      const synopsisProgressCompleted = wroteSynopsisBody && synopsisReadyForOutline
      const outlineProgressCompleted = wroteOutlineThisTurn && hasOutlineOnDisk
      // Restage clears session draft pointers; do not keep turn-start draftReady which would
      // pin the bar on 草稿 after a synopsis/outline rewrite.
      const draftReadyAfterTurn = savedDraft !== undefined
        || (draftReadyAtStart && !restagedToSynopsisThisTurn && !restagedToOutlineThisTurn)
      const chapterPublishedAfterTurn = savedDraftPublished || chapterPublishedAtStart
      const pipelineStageAfterTurn = resolveDiscussPipelineStage({
        synopsisReady: synopsisReadyForOutline,
        outlineReady: hasOutlineOnDisk && !restagedToSynopsisThisTurn,
        draftReady: draftReadyAfterTurn,
        ...(chapterPublishedAfterTurn ? { chapterPublished: true } : {}),
      })
      // Prefer materials sync after restage so list/send agree; otherwise emit from turn flags.
      const proceedProgressAfterTurn = (restagedToSynopsisThisTurn || restagedToOutlineThisTurn)
        ? await this.syncProceedProgressFromMaterials({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            session: (await this.dependencies.conversation.findSession(session.sessionId))
              ?? session,
            proceedMode,
            ...(customGates === undefined ? {} : { customProceedGates: customGates }),
          })
        : undefined
      if (proceedProgressAfterTurn === undefined) {
        emitProceedProgress(
          pipelineStageAfterTurn,
          stageAuto(pipelineStageAfterTurn) ? "running" : "waiting",
        )
      }
      // 构思 is atomic: once synopsis/outline are being written in this turn, the
      // host must continue to the draft even in precise/custom-stop modes. The
      // group gate only decides whether to continue after the draft is saved.
      const composeFlowActive = wroteSynopsisBody || wroteOutlineThisTurn || savedDraft !== undefined
      const composeFlowAuto = composeFlowActive
        && (pipelineStageAfterTurn === "synopsis_discuss" || pipelineStageAfterTurn === "outline_discuss")
      const currentStageAutonomous = stageAuto(pipelineStageAfterTurn) || composeFlowAuto
      const autoContinuePipelineActive = pipelineAuto || composeFlowAuto
      const materialIngestThisTurn = wroteSynopsisBody || wroteOutlineThisTurn || savedDraft !== undefined
        || savedDraftPublished
        || styleSelectionCompleted
        || volumePlanningCompletedThisTurn
      const userRequestedFocusTransition = isCurrentUserFocusChange(assist.focusChange, input.message)
        && assist.focusChange?.chapterSequence !== session.chapterSequence
      const continueRequestedFocusTask = userRequestedFocusTransition
        && appliedFocusSequence !== undefined && assist.continueTurn === true
      // Proceed continues only on 入库 / setup events, or within-stage auto discussion —
      // never by treating a bare discuss turn as "advance to next unfinished material".
      const shouldAutoContinue = !declinedContent && discussResult.autoContinueBlocked !== true
        && !independentMaterials && !draftSaveBlocked && !styleReviewNeedsAttention
        && agentMode !== "plan" && !batchAutomation && !coldStartStyleNeedsChoice
        && (
          styleSelectionCompleted
          || volumeStoryNeedsUser
          || continueRequestedFocusTask
          || (gateDeferred && !userRequestedFocusTransition)
           || (autoContinuePipelineActive && materialIngestThisTurn && (
            styleSelectionCompleted
            || volumePlanningCompletedThisTurn
             || ((writeScope === undefined || writeScope.advance === true)
               && (synopsisProgressCompleted || outlineProgressCompleted || savedDraftPublished))
          ))
          // In-stage auto-continue only while todos remain open — not on bare
          // continueTurn / choice-capable stages (those felt like forced 推进).
           || ((writeScope === undefined || writeScope.advance === true)
             && autoContinuePipelineActive && currentStageAutonomous && !waitingOnUser && todosStillOpen)
        )
      const stayInStageContinueMessage = buildStayInStageContinueMessage(pipelineStageAfterTurn)
      const autoContinueMessage = !shouldAutoContinue || (savedDraftPublished && !nextChapterAuto)
        ? undefined
        : continueRequestedFocusTask
          ? renderRuntimePrompt("discuss-messages", "focus-changed-resume", {
              focusSequence: String(appliedFocusSequence), userMessage: input.message,
            })
          : styleSelectionCompleted
            ? renderRuntimePrompt("discuss-messages", "style-approved")
            : volumeStoryNeedsUser
              ? renderRuntimePrompt("discuss-messages", "volume-story-required")
            : volumePlanningCompletedThisTurn
              ? renderRuntimePrompt("discuss-messages", "volume-planning-complete")
              : savedDraftPublished && nextChapterAuto
                ? appliedFocusSequence !== undefined && appliedFocusSequence !== session.chapterSequence
                  ? renderRuntimePrompt("discuss-messages", "published-focus-changed", { chapterSequence: session.chapterSequence, focusSequence: appliedFocusSequence })
                  : renderRuntimePrompt("discuss-messages", "published-advance", { chapterSequence: session.chapterSequence, nextSequence: session.chapterSequence + 1 })
              : savedDraft !== undefined
                ? renderRuntimePrompt("discuss-messages", "draft-saved", { draftLabel: savedDraft.draftLabel })
                : synopsisProgressCompleted
                  ? renderRuntimePrompt("discuss-messages", "synopsis-saved", { chapterSequence: session.chapterSequence })
                  : outlineProgressCompleted
                    ? renderRuntimePrompt("discuss-messages", "outline-saved", { chapterSequence: session.chapterSequence })
                    : stayInStageContinueMessage
      let autoContinue: { message: string } | undefined = autoContinueMessage === undefined
        ? undefined
        : { message: autoContinueMessage }
      const focusedPublishableDraft = batchAutomation
        ? undefined
        : await this.findPublishableFocusDraft(input.projectId, session.chapterSequence)
      const publishableFocusDraft = canPublish && synopsisReadyForOutline && hasOutlineOnDisk
        && previousChapterPublished ? focusedPublishableDraft : undefined
      const publishableDraft = savedDraft === undefined ? undefined : publishableFocusDraft
      if (publishableDraft !== undefined && publishableDraft.draftVersionId === savedDraft?.draftVersionId) {
        persistedChoices = withDraftConfirmationChoice(persistedChoices, publishableDraft)
        // Complete composition already reports the saved version. Keep the optional
        // publish action without asking the author to start a second workflow.
        if (!fullCompose && !assistantContent.includes(DRAFT_PUBLISH_CONFIRMATION)) {
          assistantContent += "\n\n草稿已经写好。请确认「草稿可以，发布正文」；确认后会自动完成设定抽取、事件记录并落入正文，中间不再询问。"
        }
        // Stay on draft_discuss until the user starts 章节入库 (publish confirm).
        emitProceedProgress("draft_discuss", "waiting")
        autoContinue = undefined
      } else if (savedDraft === undefined && autoContinue === undefined && appliedFocusSequence === undefined) {
        if (restagedToSynopsisThisTurn || (wroteSynopsisBody && synopsisReadyForOutline && !hasOutlineOnDisk)) {
          // Rewrite restage / synopsis-only materials: pin「当前」on 梗概 (status done = stage complete for gate text).
          emitProceedProgress("synopsis_discuss", "done")
        } else if (restagedToOutlineThisTurn || savedOutlineThisTurn) {
          emitProceedProgress("outline_discuss", "done")
        }
      }
      // 精准推进：仅在「刚点开始构思」或「材料复原」时由宿主挂协议按钮；
      // 普通讨论不因已有草稿硬挂发布/构思——那些由分类器意图触发。
      const preciseHostControlsEnabled = preciseMode
        && workStyleGateReadyAtStart
        && volumePlanningGateWasReady
        && !volumePlanningNeedsFirstWrite
        && !volumeStoryNeedsUser
        && !coldStartStyleNeedsChoice
        && appliedFocusSequence === undefined
      if (preciseHostControlsEnabled) {
        if (preciseHostAction === "start_compose") {
          persistedChoices = publishableFocusDraft !== undefined
            ? buildPrecisePublishOfferChoices(publishableFocusDraft, session.chapterSequence)
            : focusedPublishableDraft === undefined ? buildPreciseComposeOfferChoices(session.chapterSequence) : []
        }
      }
      if (pipelineAuto) {
        const fingerprint = await this.readDiscussProgressFingerprint({
          projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
          chapterSequence: appliedFocusSequence ?? session.chapterSequence,
          draftVersionId: draftApply.appended?.draftVersionId ?? session.draftVersionId,
          styleStatus: styleGateState.status,
        })
        const progress = measureDiscussProgress(
          await this.dependencies.conversation.listDiscussContextMessages(session.sessionId), fingerprint,
          initialProgressFingerprint ?? fingerprint,
        )
        const noProgressGuardEnabled = input.noProgressGuardEnabled === true
        const noProgressGuardLimit = resolveDiscussNoProgressGuardLimit(input.noProgressGuardLimit)
        const progressExhausted = noProgressGuardEnabled
          && autoContinue !== undefined
          && progress.consecutiveNoProgressTurns >= noProgressGuardLimit
        if (progressExhausted) {
          runtimeLog("warn", "synopsis-conversation", "discuss.no_progress_stop", {
            projectId: input.projectId, sessionId: session.sessionId,
            consecutiveNoProgressTurns: progress.consecutiveNoProgressTurns,
            noProgressGuardLimit,
          })
        }
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: session.sessionId, projectId: input.projectId, createdAtMs: this.dependencies.now(),
          messages: [{ role: "system", kind: "phase_instruction", content: JSON.stringify({
            protocol: DISCUSS_PROGRESS_PROTOCOL, fingerprint,
            consecutiveNoProgressTurns: progress.consecutiveNoProgressTurns,
          }) }],
        })
        if (progressExhausted) {
          throw new SynopsisInvalidStateError(
            `当前步骤连续 ${String(noProgressGuardLimit)} 次没有实际内容进展，已停止自动推进。已有内容和待办已保留，请检查阻塞原因。`,
          )
        }
      }
      if (volumePlanningGateWasReady && writeScope !== undefined && appliedFocusSequence === undefined) {
        const writes = [
          ["synopsis", "梗概", writeScope.synopsis !== undefined, wroteSynopsisBody],
          ["outline", "细纲", writeScope.outline !== undefined, savedOutlineThisTurn],
          ["draft", "草稿", writeScope.draft === "write" && writeScope.volumeDrafts !== true,
            savedDraft !== undefined || draftApply.unchanged === true],
        ] as const
        const recorded = synopsisConversationStreamHub.peek(input.projectId, session.sessionId).todos
        const hostTodos = writes.flatMap(([key, label, requested, saved]) => {
          if (!requested) return []
          const id = `host-write-${key}`
          if (saved && !recorded.some((todo) => todo.id === id)) return []
          const content = key === "draft" && draftApply.unchanged === true
            ? "草稿内容相同，沿用现有版本"
            : `${saved ? "已保存" : "待实际保存"}${label}`
          return [{ id, content, status: saved ? "completed" as const : "pending" as const }]
        })
        if (hostTodos.length > 0) {
          synopsisConversationStreamHub.setTodos(input.projectId, hostTodos, this.dependencies.now(), { merge: true })
        }
        if (hostTodos.some((todo) => todo.status === "pending")) autoContinue = undefined
      }
      const streamPeek = synopsisConversationStreamHub.peek(input.projectId, session.sessionId)
      const latestMessage = managedConfirmation
        ? (await this.projectMessages(input)).at(-1) : undefined
      await this.dependencies.conversation.appendMessage({
        messageId: assistantMessageId,
        projectId: input.projectId,
        sessionId: session.sessionId,
        role: "assistant",
        content: assistantContent,
        ...discussThinkingFields(streamPeek, assist.reasoningContent),
        ...(streamPeek.searching.length === 0 ? {} : { searching: streamPeek.searching }),
        ...(streamPeek.editing.length === 0 ? {} : { editing: streamPeek.editing }),
        ...(streamPeek.toolRuns.length === 0 ? {} : { toolRuns: streamPeek.toolRuns }),
        ...(streamPeek.todos.length === 0 ? {} : { todos: streamPeek.todos }),
        ...(persistedChoices === undefined ? {} : { choices: persistedChoices }),
        createdAtMs: Math.max(nowMs, latestMessage?.createdAtMs ?? nowMs) + 1,
      })
      const createdProposals = assist.goalProposals === undefined || assist.goalProposals.length === 0
        ? []
        : await this.dependencies.goals.createProposalsFromArtifact({
            projectId: input.projectId,
            proposals: assist.goalProposals,
            sourceMessageId: assistantMessageId,
          })
      const projectSettings = this.dependencies.readProjectSettings === undefined
        ? undefined
        : await this.dependencies.readProjectSettings()
      const autoApproveGoals = projectSettings?.creationDesk.autoApproveGoalProposals !== false
      let pendingProposals = createdProposals
      if (autoApproveGoals && createdProposals.length > 0) {
        const { failed } = await this.dependencies.goals.approveProposalsLenient({
          projectId: input.projectId,
          proposalIds: createdProposals.map((proposal) => proposal.proposalId),
        })
        const failedIds = new Set(failed.map((item) => item.proposalId))
        pendingProposals = createdProposals.filter((proposal) => failedIds.has(proposal.proposalId))
        if (failed.length > 0) {
          runtimeLog("warn", "synopsis-conversation", "goal_proposals.kept_pending", {
            projectId: input.projectId,
            failed: failed.map((item) => item.message),
          })
        }
      }
      const stagingPromote = assist.stagingPromote === undefined
        ? undefined
        : await this.dependencies.stagingPromote.createFromArtifact({
            projectId: input.projectId,
            sessionId: session.sessionId,
            sourceMessageId: assistantMessageId,
            settingsWrites: assist.stagingPromote.settingsWrites,
            ...(assist.stagingPromote.goalProposals === undefined
              ? {}
              : { goalProposals: assist.stagingPromote.goalProposals }),
            ...(assist.stagingPromote.reason === undefined ? {} : { reason: assist.stagingPromote.reason }),
          })
      let pendingStagingPromotes = stagingPromote === undefined ? [] : [stagingPromote]
      const { shouldAutoApproveStagingPromote } = await import("./discuss-write-permission.js")
      // full permission (default): apply like Cursor/Codex Agent. settings_write_confirm: wait for 确认落盘.
      if (shouldAutoApproveStagingPromote(writePermissionMode) && pendingStagingPromotes.length > 0) {
        try {
          await this.dependencies.stagingPromote.approve({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            proposalIds: pendingStagingPromotes.map((proposal) => proposal.proposalId),
          })
          pendingStagingPromotes = []
          if (persistedChoices !== undefined) {
            persistedChoices = persistedChoices.filter((choice) => choice.action !== "promote_staging")
            if (persistedChoices.length === 0) persistedChoices = undefined
          }
          if (!assistantContent.includes("设定已写入") && !assistantContent.includes("已落盘到设定集")) {
            assistantContent += "\n\n设定集已按完全权限直接写入（无需再点确认落盘）。"
          }
        } catch (error) {
          runtimeLog("warn", "synopsis-conversation", "staging_promote.auto_approve_failed", {
            projectId: input.projectId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      // Digests/title still belong to the chapter this turn wrote; focusChange already
      // moved session.chapterSequence via setFocus — only patch digests when focus stayed.
      if (appliedFocusSequence === undefined) {
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          synopsisPath,
          title: sessionTitle,
          ...(lastAgentDigest === undefined ? {} : { lastAgentDigest }),
          ...(lastOutlineAgentDigest === undefined ? {} : { lastOutlineAgentDigest }),
          synopsisContentState: nextSynopsisContentState,
          outlineContentState: nextOutlineContentState,
          ...(draftToReview !== undefined || draftApply.appended === undefined
            ? {}
            : {
                draftContentState: "ai_written",
                draftVersionId: draftApply.appended.draftVersionId,
              }),
          synopsisConfirmedAtMs: nextSynopsisConfirmedAtMs === undefined ? null : nextSynopsisConfirmedAtMs,
          updatedAtMs: nowMs + 1,
        })
      } else if (lastAgentDigest !== undefined || lastOutlineAgentDigest !== undefined) {
        // Focus moved: keep new focus paths from setFocus; do not overwrite with old chapter digests.
      }
      const updatedSession = (await this.dependencies.conversation.findSession(session.sessionId)) as NonNullable<Awaited<ReturnType<SqliteSynopsisConversationRepository["findSession"]>>>
      // Authoritative bar: always re-derive from disk after writes/restage so
      // 梗概→细纲→草稿→正文确认 tracks materials, not mid-turn emit races.
      let proceedProgress = await this.syncProceedProgressFromMaterials({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        session: updatedSession,
        proceedMode,
        ...(customGates === undefined ? {} : { customProceedGates: customGates }),
      })
      if (proceedProgress.stage === "synopsis_discuss" && (wroteSynopsisBody || restagedToSynopsisThisTurn)) {
        proceedProgress = { stage: "synopsis_discuss", status: "done" }
        emitProceedProgress("synopsis_discuss", "done")
      } else if (proceedProgress.stage === "outline_discuss" && (savedOutlineThisTurn || restagedToOutlineThisTurn)) {
        proceedProgress = { stage: "outline_discuss", status: "done" }
        emitProceedProgress("outline_discuss", "done")
      } else if (proceedProgress.stage === "draft_discuss" && savedDraft !== undefined) {
        proceedProgress = { stage: "draft_discuss", status: "waiting" }
        emitProceedProgress("draft_discuss", "waiting")
      } else if (proceedProgress.stage === "body_discuss") {
        proceedProgress = { stage: "body_discuss", status: "waiting" }
        emitProceedProgress("body_discuss", "waiting")
      }
      const messages = await this.projectMessages(input)
      synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
        thinking: assist.reasoningContent ?? streamPeek.thinking,
        content: assistantContent,
      })
      // Drop completed thinking/content so the next send cannot briefly re-show this turn.
      // Cumulative usage is retained for composer metrics (and persisted below).
      const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
      synopsisConversationStreamHub.clear(input.projectId)
      if (usage !== undefined) {
        await this.dependencies.conversation.saveDiscussUsage({
          projectId: input.projectId,
          usage,
          updatedAtMs: this.dependencies.now(),
        })
      }
      const budgetAdvisory = assist.budgetAdvisory ?? peekSynopsisModelBudgetAdvisory(input.projectId)
      // 向导自动推进：本阶段确实往前走了一格，又没留下等作者回答的问题，
      // 就请客户端再发一轮，让下一阶段把它自己要问的东西问出来（一直走到「开始编撰」）。
      // 目前只有风格审核这一格需要：主角/主支线由访谈在同一轮里接着问，卷规划在同一轮里接着写。
      const volumePhaseAfter = wizardTurn
        ? (await this.readFocusedVolume(input.workspaceRootRef, updatedSession)).lifecycle.phase
        : volumePhaseAtStart
      const volumeWizardAdvance = wizardTurn && !batchAutomation && agentMode !== "plan"
        && styleSelectionCompleted
        && volumePhaseAfter !== volumePhaseAtStart
        && isVolumeColdStartPhase(volumePhaseAfter)
        && autoContinue === undefined
      return {
        session: await this.withVolumeLifecycle(input.workspaceRootRef, updatedSession),
        messages: [...messages],
        ...(volumePlanningNeedsFirstWrite && workStyleGateReadyAtStart ? { volumePlanningStage: true } : {}),
        ...(pendingProposals.length === 0 ? {} : { pendingProposals: [...pendingProposals] }),
        ...(pendingStagingPromotes.length === 0
          ? {}
          : { pendingStagingPromotes: [...pendingStagingPromotes] }),
        ...(budgetAdvisory === undefined ? {} : { budgetAdvisory }),
        ...(usage === undefined ? {} : { usage }),
        ...(Object.keys(creationDeskSettings).length === 0 ? {} : { creationDeskSettings }),
        ...(rejectedCreationDeskRulePaths.length === 0 ? {} : { rejectedCreationDeskRulePaths }),
        ...(draftApply.appended === undefined ? {} : { appendedDraft: draftApply.appended }),
        ...(compositionReviewRecorded === undefined ? {} : { compositionReview: compositionReviewRecorded }),
        ...(autoContinue === undefined ? {} : { autoContinue }),
        ...(volumeWizardAdvance ? { volumeWizardAdvance: true } : {}),
        ...(proceedProgress === undefined ? {} : { proceedProgress }),
      }
    } catch (error) {
      const cancelled = error instanceof SynopsisSendCancelledError || isSynopsisSendCancelled(input.projectId)
      const errorLabel = cancelled
        ? "用户停止对话"
        : (error instanceof Error ? error.message : String(error))
      try {
        await this.persistInterruptedAssistantTurn({
          projectId: input.projectId,
          sessionId: session.sessionId,
          errorLabel,
        })
      } catch {
        // Best-effort: never lose the throw path because persistence failed.
      }
      synopsisConversationStreamHub.fail(input.projectId, errorLabel, this.dependencies.now())
      synopsisConversationStreamHub.clear(input.projectId)
      if (cancelled) {
        clearSynopsisSendCancellation(input.projectId)
        throw error instanceof SynopsisSendCancelledError ? error : new SynopsisSendCancelledError()
      }
      throw error
    }
  }

  private async reviewComposedDraft(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId: string
    chapterSequence: number
    model: AIModelPort
    draftVersionId: string
    draftLabel: string
    synopsis: string
    outline: string
    assistantContent: string
    reviewVoiceReferences: () => Promise<DraftVoiceReferences>
    readOnly: boolean
    confirmWrite?: DiscussConfirmationCheckpoint
    presentation?: SynopsisToolContext["presentation"]
    deadlineAtMs?: number
    signal?: AbortSignal
  }>): Promise<Readonly<{
    summary: string
    needsAttention: boolean
    appended?: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
  }>> {
    const now = this.dependencies.now()
    synopsisConversationStreamHub.resumeHostWork(input.projectId, now)
    synopsisConversationStreamHub.setContent(input.projectId, input.assistantContent, now)
    const start = (name: string, args: object) => {
      const run = { runId: this.dependencies.createId(), name, action: "invoke" as const, arguments: JSON.stringify(args) }
      synopsisConversationStreamHub.upsertToolRun(input.projectId, { ...run, status: "running" }, this.dependencies.now())
      return run
    }
    const args = { skillId: "draft-style-review", draftVersionId: input.draftVersionId }
    let run: ReturnType<typeof start> | undefined
    const finish = (status: "completed" | "failed", summary: string, needsAttention: boolean) => {
      if (run !== undefined) {
        synopsisConversationStreamHub.upsertToolRun(input.projectId, {
          ...run, status, resultSummary: summary,
        }, this.dependencies.now())
      }
      return { summary, needsAttention }
    }
    const fail = (reason: string) => finish("failed", `去 AI 味${run?.name === "edit_draft" ? "修订" : "审核"}未完成（${input.draftLabel}），${reason}。草稿已保存。`, true)
    const cancellation = new AbortController()
    const cancelled = () => input.signal?.aborted === true || isSynopsisSendCancelled(input.projectId)
    const remainingMs = input.deadlineAtMs === undefined ? undefined : input.deadlineAtMs - now
    const deadline = remainingMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, remainingMs))
    const signal = AbortSignal.any([
      cancellation.signal,
      ...(input.signal === undefined ? [] : [input.signal]),
      ...(deadline === undefined ? [] : [deadline]),
    ])
    const poll = setInterval(() => {
      if (cancelled()) cancellation.abort(new SynopsisSendCancelledError())
    }, 100)
    poll.unref()
    try {
      if (cancelled()) throw new SynopsisSendCancelledError()
      if (input.model.reviewDraftStyle === undefined) return fail("当前模型适配器不支持独立审核")
      if (remainingMs !== undefined && remainingMs <= 0) return fail("本轮执行时间已用尽")
      run = start("load_skill", { skillId: args.skillId })
      const skill = await this.dependencies.prompts.loadSkill(args.skillId)
      if (skill.text.trim().length === 0) return fail("审核技能内容为空")
      if (cancelled()) throw new SynopsisSendCancelledError()
      signal.throwIfAborted()
      finish("completed", "已加载去 AI 味审核技能。", false)
      run = start("review_draft_style", args)
      const revisions = this.dependencies.revisions
      if (revisions === undefined) return fail("无法读取已保存的草稿版本")
      const draft = await revisions.readDraftVersion(input.draftVersionId)
      const voiceReferences = await input.reviewVoiceReferences()
      const result = await input.model.reviewDraftStyle({
        instructions: voiceReferences.authorMemory
          ? `${skill.text}\n\n${renderRuntimePrompt("discuss-tools", "author-memory-use", {}, undefined, true)}` : skill.text,
        synopsis: input.synopsis,
        outline: input.outline,
        draft: draft.body,
        voiceReferences,
        wordCount: {
          current: countDraftBodyCharacters(draft.body),
          ...(input.presentation === undefined ? {} : {
            minimum: input.presentation.minimumWordCount,
            maximum: input.presentation.maximumWordCount,
          }),
        },
        readOnly: input.readOnly === true,
        ...(input.readOnly !== true ? {
          loadEditSkills: async (ids) => Promise.all(ids.map(async (skillId) => {
            signal.throwIfAborted()
            const skillRun = start("load_skill", { skillId, draftVersionId: input.draftVersionId })
            try {
              const loaded = await this.dependencies.prompts.loadSkill(skillId)
              signal.throwIfAborted()
              if (loaded.text.trim().length === 0) throw new Error("写改技能内容为空")
              synopsisConversationStreamHub.upsertToolRun(input.projectId, {
                ...skillRun, status: "completed", resultSummary: `已加载写改技能 ${skillId}。`,
              }, this.dependencies.now())
              return { skillId, text: loaded.text }
            } catch (error) {
              synopsisConversationStreamHub.upsertToolRun(input.projectId, {
                ...skillRun, status: "failed", resultSummary: `未能加载写改技能 ${skillId}。`,
              }, this.dependencies.now())
              throw error
            }
          })),
        } : {}),
        signal,
      }).catch((error: unknown) => {
        const usage = discussFailedModelUsage(error)
        if (usage) synopsisConversationStreamHub.addUsage(input.projectId, usage, this.dependencies.now())
        throw error
      })
      synopsisConversationStreamHub.addUsage(input.projectId, result.usage, this.dependencies.now())
      if (cancelled()) throw new SynopsisSendCancelledError()
      signal.throwIfAborted()
      if (result.verdict === "pass") return finish("completed", `去 AI 味审核通过（${input.draftLabel}）。`, false)
      const ops = result.ops ?? []
      const notes = result.issues.map((issue, index) => `${String(index + 1)}. ${issue}`).join("\n")
      if (input.readOnly === true) {
        return finish("completed", `去 AI 味审核建议（${input.draftLabel}）\n${notes || "建议复查草稿表达。"}`, false)
      }
      finish("completed", `去 AI 味审核已完成（${input.draftLabel}）。\n${notes}`, true)
      if (ops.length === 0) {
        return { summary: `去 AI 味审核未生成可应用的局部修订，草稿仍为 ${input.draftLabel}。`, needsAttention: true }
      }
      run = start("edit_draft", { ...args, editCount: ops.length })
      if (ops.some((op) => op.oldText === op.newText) || ops.length > 12
        || ops.reduce((total, op) => total + op.oldText.length, 0) >= draft.body.length) {
        return fail("补丁须为有效的局部修改")
      }
      const edited = await editChapterFileResult(this.dependencies.chapterFileTools, draft.body, ops, signal)
      if (!edited.ok) return fail(edited.reason)
      const body = edited.content // The patch already targeted the separated body.
      if (body.trim().length === 0 || digest(body) === draft.bodyDigest) return fail("修订正文为空或没有实际改动")
      assertDiscussDraftLength(input.chapterSequence, body, input.presentation)
      if (input.confirmWrite !== undefined && !(await input.confirmWrite(`应用独立审核对${input.draftLabel}的 ${String(ops.length)} 处修改`))) {
        return finish("completed", `用户取消了审核修改，保留草稿 ${input.draftLabel}。`, true)
      }
      const stored = await revisions.appendDraftVersion({
        revisionTaskId: draft.revisionTaskId,
        source: "agent",
        heading: draft.heading,
        body,
        expectedBase: draft,
        beforeSave: async () => {
          const session = await this.dependencies.conversation.findSession(input.sessionId)
          const current = await revisions.getDraftWorkspace({ projectId: input.projectId, chapterSequence: input.chapterSequence })
          if (session?.chapterSequence !== input.chapterSequence || session.draftVersionId !== draft.versionId
            || current?.revisionTaskId !== draft.revisionTaskId || !PUBLISHABLE_DRAFT_STATUSES.has(current.status)
            || !(await this.hasCompleteFocusedPlanning(input.workspaceRootRef, session))) {
            throw new SynopsisInvalidStateError("审核期间章节或草稿状态已变更")
          }
          if (cancelled()) throw new SynopsisSendCancelledError()
          signal.throwIfAborted()
        },
      })
      return {
        ...finish("completed", `已按审核更新草稿（${input.draftLabel} → ${stored.label}，${String(ops.length)} 处）。`, false),
        appended: { revisionTaskId: stored.revisionTaskId, chapterId: (await revisions.readRevision(stored.revisionTaskId)).chapterId,
          draftVersionId: stored.versionId, draftLabel: stored.label },
      }
    } catch (error) {
      if (cancelled() || error instanceof SynopsisSendCancelledError) {
        fail("用户停止了审核")
        throw new SynopsisSendCancelledError()
      }
      if (deadline?.aborted === true || (error instanceof Error && error.name === "TimeoutError")) {
        return fail("审核请求超时")
      }
      runtimeLog("warn", "synopsis-conversation", "draft_style_review.failed", {
        projectId: input.projectId, draftVersionId: input.draftVersionId,
        errorType: error instanceof Error ? error.name : typeof error,
      })
      if (error instanceof DiscussDraftLengthError || error instanceof SynopsisInvalidStateError
        || error instanceof RevisionConflictError) return fail(error.message)
      if (run?.name === "edit_draft") return fail("校验或保存修订草稿失败")
      if (run?.name === "load_skill") return fail("加载审核技能失败")
      return fail(error instanceof Error && error.message === "模型未返回完整、有效的文风审核结果。"
        ? "模型未返回有效的审核结果"
        : "读取审核材料或调用模型失败")
    } finally {
      clearInterval(poll)
    }
  }

  /**
   * Stop an in-flight / timed-out user turn: cancel the active send, keep the user
   * message, and persist any partial assistant stream so the chat does not go blank.
   */
  public async discardLastUserTurn(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string
  }>): Promise<SynopsisConversationListResult> {
    const active = activeDiscussSends.get(input.projectId)
    markSynopsisSendCancelled(input.projectId)
    const pending = pendingDiscussConfirmations.get(input.projectId)
    if (pending !== undefined) {
      pendingDiscussConfirmations.delete(input.projectId)
      pending.respond(false)
    }
    if (active) {
      // The owner records final tool results before persisting the interrupted bubble.
      // Taking an early snapshot here used to leave a stopped write marked as running.
      await active.done
      return this.list({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef })
    }
    const session = input.sessionId === undefined
      ? await this.dependencies.conversation.findActiveSession(input.projectId)
      : await this.dependencies.conversation.findSession(input.sessionId)
    if (session !== undefined && session.projectId === input.projectId) {
      try {
        await this.persistInterruptedAssistantTurn({
          projectId: input.projectId,
          sessionId: session.sessionId,
          errorLabel: "用户停止对话",
        })
      } catch {
        // Best-effort keep of partial reply.
      }
      // Keep discuss model-context turns; only cancel the in-flight send.
    }
    synopsisConversationStreamHub.fail(input.projectId, "用户停止对话", this.dependencies.now())
    synopsisConversationStreamHub.clear(input.projectId)
    return this.list({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
    })
  }

  /** Persist a failed/stopped discuss bubble from the live stream hub (idempotent-ish). */
  private async persistInterruptedAssistantTurn(input: Readonly<{
    projectId: ProjectId
    sessionId: string
    errorLabel: string
  }>): Promise<void> {
    const peek = synopsisConversationStreamHub.peek(input.projectId, input.sessionId)
    if (!streamHasVisibleProgress(peek) && peek.status !== "failed" && peek.status !== "running") {
      // Still record a short bubble so the user turn is not left alone after an early crash.
      if (peek.status === "idle") return
    }
    const existing = await this.dependencies.conversation.listMessages(input.sessionId)
    const last = existing.at(-1)
    if (
      last?.role === "assistant"
      && last.error !== undefined
      && last.error === input.errorLabel
    ) {
      return
    }
    if (!streamHasVisibleProgress(peek) && last?.role === "assistant") {
      return
    }
    const fields = buildInterruptedAssistantMessageFields(
      peek,
      input.errorLabel,
    )
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: input.sessionId,
      role: "assistant",
      content: fields.content,
      ...(fields.reasoningContent === undefined ? {} : { reasoningContent: fields.reasoningContent }),
      ...(fields.turnUsage ? { turnUsage: fields.turnUsage } : {}),
      ...(fields.thinkingRounds === undefined ? {} : { thinkingRounds: fields.thinkingRounds }),
      ...(fields.searching === undefined ? {} : { searching: fields.searching }),
      ...(fields.editing === undefined ? {} : { editing: fields.editing }),
      ...(fields.toolRuns === undefined ? {} : { toolRuns: fields.toolRuns }),
      ...(fields.todos === undefined ? {} : { todos: fields.todos }),
      error: fields.error,
      createdAtMs: this.dependencies.now(),
    })
  }

  /**
   * Quietly regenerate decision chips: appends hidden context messages, then merges
   * new choices onto the visible assistant message without a new chat bubble.
   */
  public async refreshChoices(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    messageId?: string
    model: AIModelPort
    chapterIntent?: ChapterNarrativeIntent
    presentation?: Readonly<{
      descriptionRulePath?: string | undefined
      proseStyleRulePath?: string | undefined
      novelMajorCategoryRulePath?: string | undefined
      novelSubcategoryRulePath?: string | undefined
      minimumWordCount: number
      maximumWordCount: number
    }>
    maxModelCalls?: number
    deadlineMs?: number
  }>): Promise<SynopsisConversationSendResult> {
    const session = await this.ensureActiveSession(input.projectId, input.workspaceRootRef)
    if ((await this.readFocusedVolume(input.workspaceRootRef, session)).interview?.scenePause !== undefined) {
      throw new SynopsisInvalidStateError("访谈已暂停，继续原访谈后才能刷新选项。")
    }
    await this.hydrateDiscussUsage(input.projectId)
    const priorMessages = await this.dependencies.conversation.listMessages(session.sessionId)
    const target = resolveRefreshTargetMessage(priorMessages, input.messageId)
    if (target === undefined) {
      throw new SynopsisInvalidStateError("没有可刷新的选项")
    }
    const existingChoices = target.choices ?? []
    const setupQuestionId = existingChoices.find(choice => choice.setupQuestionId !== undefined)?.setupQuestionId
    let creativeSetup: CreativeSetupState | undefined
    if (setupQuestionId !== undefined) {
      for (const scope of ["protagonist", `volume:${extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME}`]) {
        const state = await this.dependencies.creativeSetup.find(input.projectId, scope)
        if (state?.pendingQuestion?.id === setupQuestionId) creativeSetup = state
      }
      if (creativeSetup === undefined) throw new SynopsisInvalidStateError("该问题已确认或过期，请刷新当前问题的选项")
    }
    const refreshPrompt = buildRefreshChoicesPrompt(existingChoices)
    const synopsisMarkdown = await this.readSynopsisFile(input.workspaceRootRef, session.synopsisPath)
    const synopsisDigest = digest(synopsisMarkdown)
    const userEditedSinceAgent = session.lastAgentDigest !== undefined && session.lastAgentDigest !== synopsisDigest
    const nowMs = this.dependencies.now()
    const goalsSnapshot = await this.dependencies.goals.list(input.projectId)
    const activeGoals = selectGoalsForChapterContext(goalsSnapshot.goals, session.chapterSequence)
    const chapterProgress = goalsSnapshot.progress.filter(
      (item) => item.chapterSequence === session.chapterSequence && item.status !== "superseded",
    )
    const hookScheduleAudit = await this.dependencies.goals.auditHookSchedules(input.projectId)
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: session.sessionId,
      role: "user", inputOrigin: "host_action",
      content: refreshPrompt,
      hidden: true,
      createdAtMs: nowMs,
    })
    const outlinePathForRefresh = siblingPlanningMarkdownPath(session.synopsisPath, "outline")
      ?? deriveOutlineMarkdownPath(
        session.chapterSequence,
        session.title,
        extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
      )
    const outlineMarkdown = await this.readSynopsisFile(input.workspaceRootRef, outlinePathForRefresh)
    const outlineDigest = outlineMarkdown.trim().length === 0 ? undefined : digest(outlineMarkdown)
    const chapterBodyMarkdown = await this.readFocusedCommittedBody(
      input.projectId,
      input.workspaceRootRef,
      session.chapterSequence,
    )
    const userEditedOutlineSinceAgent = session.lastOutlineAgentDigest !== undefined
      && outlineDigest !== undefined
      && session.lastOutlineAgentDigest !== outlineDigest
    const assist = await this.runSynopsisDiscuss({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      sessionId: session.sessionId,
      userMessage: refreshPrompt,
      refreshChoicesOnly: true,
      ...(creativeSetup === undefined ? {} : { creativeSetup }),
      heading: session.title,
      chapterSequence: session.chapterSequence,
      synopsisMarkdown,
      outlineMarkdown,
      ...(chapterBodyMarkdown === undefined ? {} : { chapterBodyMarkdown }),
      ...(outlineDigest === undefined ? {} : { outlineDigest }),
      userEditedSinceAgent,
      userEditedOutlineSinceAgent,
      synopsisConfirmed: session.synopsisConfirmedAtMs !== undefined,
      activeGoals,
      chapterProgress,
      hookScheduleAudit,
      model: input.model,
      ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
      ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
      ...(input.maxModelCalls === undefined ? {} : { maxModelCalls: input.maxModelCalls }),
      ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
    })
    const incoming = (assist.choices ?? []).map(choice => setupQuestionId === undefined ? choice
      : { label: choice.label, action: "continue_discuss" as const, setupQuestionId })
    if (incoming.length === 0) {
      throw new SynopsisInvalidStateError("模型未返回新的选项，请重试刷新")
    }
    const mergedChoices = mergeSynopsisChoices(existingChoices, incoming)
    if (mergedChoices.length === existingChoices.length) {
      throw new SynopsisInvalidStateError("新选项与已有选项重复，请再试一次刷新")
    }
    await this.dependencies.conversation.updateMessageChoices(target.messageId, mergedChoices)
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: session.sessionId,
      role: "assistant",
      content: assist.content.trim().length > 0
        ? assist.content
        : `已追加 ${String(mergedChoices.length - existingChoices.length)} 个新选项。`,
      hidden: true,
      createdAtMs: this.dependencies.now(),
    })
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      updatedAtMs: this.dependencies.now(),
    })
    const updatedSession = (await this.dependencies.conversation.findSession(session.sessionId)) as NonNullable<
      Awaited<ReturnType<SqliteSynopsisConversationRepository["findSession"]>>
    >
    const messages = await this.projectMessages(input)
    const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
    if (usage !== undefined) {
      await this.dependencies.conversation.saveDiscussUsage({
        projectId: input.projectId,
        usage,
        updatedAtMs: this.dependencies.now(),
      })
    }
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, updatedSession),
      messages: [...messages],
      ...(usage === undefined ? {} : { usage }),
    }
  }

  public async resolveTurnInput(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string
  }>): Promise<SynopsisResolveTurnInputResult & { sessionId: string }> {
    const session = input.sessionId === undefined
      ? await this.dependencies.conversation.findActiveSession(input.projectId)
      : await this.dependencies.conversation.findSession(input.sessionId)
    if (session === undefined || session.projectId !== input.projectId) {
      throw new SynopsisInvalidStateError("No active synopsis conversation session")
    }
    const resolved = await this.resolveBootstrapInput(input.workspaceRootRef, session)
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      turnBootstrapInput: resolved.userInput,
      updatedAtMs: this.dependencies.now(),
    })
    const deductionGoalBundle = await this.dependencies.goals.buildTurnBundle({
      projectId: input.projectId,
      chapterSequence: resolved.chapterSequence,
    })
    const projectSettings = this.dependencies.readProjectSettings === undefined
      ? undefined
      : await this.dependencies.readProjectSettings()
    const requireCompleteHookSchedules = projectSettings?.creationDesk.requireCompleteHookSchedules !== false
    const reconcile = await this.dependencies.goals.reconcileForTurn({
      projectId: input.projectId,
      chapterSequence: resolved.chapterSequence,
      synopsisMarkdown: resolved.userInput,
      requireCompleteHookSchedules,
    })
    return {
      ...resolved,
      sessionId: session.sessionId,
      deductionGoalBundle,
      reconcile,
    }
  }

  public async prepareBeginTurn(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId?: string
    acknowledgeWarnings?: boolean
    forceOverride?: boolean
  }>): Promise<Readonly<{
    userInput: string
    sessionId: string
    chapterSequence: number
    source: SynopsisResolveTurnInputResult["source"]
    synopsisPath?: string
    reconcile: NonNullable<SynopsisResolveTurnInputResult["reconcile"]>
  }>> {
    const resolved = await this.resolveTurnInput({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    })
    const reconcile = resolved.reconcile ?? { warnings: [], blocking: [] }
    const hookBlocks = reconcile.blocking.filter((issue) => issue.code === "incomplete_hook_schedule")
    const otherBlocks = reconcile.blocking.filter((issue) => issue.code !== "incomplete_hook_schedule")
    if (hookBlocks.length > 0) {
      throw new SynopsisInvalidStateError(
        `推演清单：钩子时限不完整，无法开始推演——${hookBlocks.map((issue) => issue.message).join("；")}`,
      )
    }
    if (otherBlocks.length > 0 && input.forceOverride !== true) {
      throw new SynopsisInvalidStateError(
        `推演目标与梗概存在冲突，无法开始推演：${otherBlocks.map((issue) => issue.message).join("；")}`,
      )
    }
    return {
      userInput: resolved.userInput,
      sessionId: resolved.sessionId,
      chapterSequence: resolved.chapterSequence,
      source: resolved.source,
      ...(resolved.synopsisPath === undefined ? {} : { synopsisPath: resolved.synopsisPath }),
      reconcile,
    }
  }

  public async readConversationArchive(
    scope: Readonly<{ projectId: ProjectId; sessionId: string }>,
    query: ConversationArchiveQuery,
  ) {
    const offset = query.offset ?? 0
    return query.operation === "search"
      ? this.dependencies.conversation.searchArchivedMessages({
          ...scope, offset, query: query.query ?? "", ...(query.role === undefined ? {} : { role: query.role }),
        })
      : this.dependencies.conversation.readArchivedMessage({ ...scope, offset, messageId: query.messageId })
  }

  private async hydrateDiscussUsage(projectId: ProjectId): Promise<SynopsisConversationStreamUsage | undefined> {
    const inMemory = synopsisConversationStreamHub.readCumulativeUsage(projectId)
    if (inMemory !== undefined) return inMemory
    const stored = await this.dependencies.conversation.loadDiscussUsage(projectId)
    if (stored === undefined) return undefined
    synopsisConversationStreamHub.hydrateCumulativeUsage(projectId, {
      ...(stored.inputTokens === undefined ? {} : { inputTokens: stored.inputTokens }),
      ...(stored.outputTokens === undefined ? {} : { outputTokens: stored.outputTokens }),
      ...(stored.cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens: stored.cacheHitInputTokens }),
      ...(stored.cacheMissInputTokens === undefined ? {} : { cacheMissInputTokens: stored.cacheMissInputTokens }),
      ...(stored.lastRequestInputTokens === undefined
        ? {}
        : { lastRequestInputTokens: stored.lastRequestInputTokens }),
    })
    return stored
  }

  private async ensureActiveSession(projectId: ProjectId, workspaceRootRef: string) {
    const active = await this.dependencies.conversation.findActiveSession(projectId)
    if (active !== undefined) {
      return this.reconcileSessionSynopsisPath(workspaceRootRef, active)
    }
    const started = await this.start({ projectId, workspaceRootRef })
    return started.session
  }

  /**
   * Keep session.synopsisPath aligned with the on-disk file for this chapter sequence.
   * Stale paths (e.g. after title rename) cause UI/path mismatch and ENOENT on unlink.
   */
  private async reconcileSessionSynopsisPath(
    workspaceRootRef: string,
    session: NonNullable<Awaited<ReturnType<SqliteSynopsisConversationRepository["findSession"]>>>,
  ) {
    const claimed = await this.findExistingSynopsisForSequence(workspaceRootRef, session.chapterSequence)
    const pathStillValid = claimed === undefined
      ? await this.synopsisFileExists(workspaceRootRef, session.synopsisPath)
      : false
    const nextPath = claimed?.path
      ?? (pathStillValid ? session.synopsisPath : undefined)
    if (nextPath === undefined) {
      // Recreate placeholder when the session points at a missing file and no claim exists.
      const existingVolumes = await this.dependencies.workspace.listVolumeFolderNames(workspaceRootRef)
      const preferredVolume = pickPreferredVolumeFolderName(existingVolumes) ?? DEFAULT_VOLUME_FOLDER_NAME
      const placeholderPath = deriveSynopsisMarkdownPath(session.chapterSequence, session.title, preferredVolume)
      const placeholder = assembleSynopsisPlaceholderDocument(session.chapterSequence, session.title)
      await this.dependencies.workspace.saveSynopsisMarkdown(workspaceRootRef, placeholderPath, placeholder)
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        synopsisPath: placeholderPath,
        updatedAtMs: this.dependencies.now(),
      })
      return (await this.dependencies.conversation.findSession(session.sessionId)) ?? session
    }
    if (nextPath === session.synopsisPath) return session
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      synopsisPath: nextPath,
      ...(claimed?.title === undefined ? {} : { title: claimed.title }),
      updatedAtMs: this.dependencies.now(),
    })
    return (await this.dependencies.conversation.findSession(session.sessionId)) ?? {
      ...session,
      synopsisPath: nextPath,
      ...(claimed?.title === undefined ? {} : { title: claimed.title }),
    }
  }

  private async resolveBootstrapInput(
    workspaceRootRef: string,
    session: NonNullable<Awaited<ReturnType<SqliteSynopsisConversationRepository["findSession"]>>>,
  ): Promise<SynopsisResolveTurnInputResult> {
    const outlinePath = siblingPlanningMarkdownPath(session.synopsisPath, "outline")
      ?? deriveOutlineMarkdownPath(
        session.chapterSequence,
        session.title,
        extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
      )
    const outlineMarkdown = await this.readSynopsisFile(workspaceRootRef, outlinePath)
    const synopsisMarkdown = await this.readSynopsisFile(workspaceRootRef, session.synopsisPath)
    if (outlineMarkdown.trim().length > 0) {
      const synopsisAppendix = synopsisMarkdown.trim().length > 0
        ? "\n\n" + renderRuntimePrompt("discuss-messages", "workflow-synopsis-appendix", { synopsis: synopsisMarkdown.trim() }) + "\n"
        : ""
      return {
        chapterSequence: session.chapterSequence,
        userInput: `${outlineMarkdown.trim()}${synopsisAppendix}`,
        source: "outline_file",
        synopsisPath: session.synopsisPath,
      }
    }

    if (synopsisMarkdown.trim().length > 0) {
      return {
        chapterSequence: session.chapterSequence,
        userInput: synopsisMarkdown.trim(),
        source: "synopsis_file",
        synopsisPath: session.synopsisPath,
      }
    }

    const history = await this.dependencies.conversation.searchArchivedMessages({
      projectId: session.projectId, sessionId: session.sessionId, query: "", offset: 0, role: "user",
    })
    if (history.matches.length > 0) {
      return {
        chapterSequence: session.chapterSequence,
        userInput: renderRuntimePrompt("discuss-messages", "workflow-continue-from-archive"),
        source: "conversation",
      }
    }
    if (session.turnBootstrapInput !== undefined && session.turnBootstrapInput.trim().length > 0) {
      return {
        chapterSequence: session.chapterSequence,
        userInput: session.turnBootstrapInput,
        source: "turn_input",
      }
    }
    throw new SynopsisInvalidStateError("梗概/细纲文件与对话均为空，请先讨论剧情梗概后再开始推演")
  }

  private async runSynopsisDiscuss(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId: string
    userMessage: string
    heading: string
    chapterSequence: number
    planningPaths?: Readonly<{ synopsis: string; outline: string }>
    synopsisMarkdown: string
    outlineMarkdown: string
    chapterBodyMarkdown?: string
    latestDraftMarkdown?: string
    focusKind?: DiscussFocusKind
    focusLocked?: boolean
    outlineDigest?: string
    userEditedSinceAgent: boolean
    userEditedOutlineSinceAgent: boolean
    synopsisConfirmed?: boolean
    creativeSetup?: CreativeSetupState
    workStyleGate?: Readonly<{
      status: "awaiting_choice" | "style_selected"
      selectedProseStylePath?: string
      novelMajorCategoryRulePath?: string
      novelSubcategoryRulePath?: string
    }>
    /** Injected by ChapterPanel 批量推演. */
    batchAutomation?: boolean
    /** @deprecated Prefer proceedMode. */
    batchProceed?: boolean
    proceedMode?: DiscussProceedMode
    customProceedGates?: DiscussCustomProceedGates
    /** UI「空转停跑保护」；false 时不因 Todo/工具/步骤空转硬停。 */
    noProgressGuardEnabled?: boolean
    noProgressGuardLimit?: number
    activeGoals: readonly DeductionGoal[]
    chapterProgress: readonly Readonly<{ goalId: string; chapterSequence: number; summary: string; status: "planned" | "achieved" | "partial" | "missed" | "superseded" }>[]
    hookScheduleAudit: HookScheduleAudit
    model: AIModelPort
    writeScope?: DiscussTurnWriteScope
    chapterIntent?: ChapterNarrativeIntent
    presentation?: Readonly<{
      descriptionRulePath?: string | undefined
      proseStyleRulePath?: string | undefined
      novelMajorCategoryRulePath?: string | undefined
      novelSubcategoryRulePath?: string | undefined
      minimumWordCount: number
      maximumWordCount: number
    }>
    discussTrigger?: "user" | "turn_handoff"
    allowWorkflowTools?: boolean
    allowChapterWorkflowTools?: boolean
    volumePlanning?: VolumePlanningContext
    agentMode?: import("@starseafolio/contracts").DiscussAgentMode
    writePermissionMode?: import("@starseafolio/contracts").DiscussWritePermissionMode
    confirmationMode?: import("@starseafolio/contracts").DiscussConfirmationMode
    confirmStage?: DiscussConfirmationCheckpoint
    confirmSettingsWrite?: DiscussConfirmationCheckpoint
    confirmWrite?: DiscussConfirmationCheckpoint
    signal?: AbortSignal
    /** Hard budget for bounded internal operations only. */
    maxModelCalls?: number
    callAdvisory?: Readonly<{ threshold?: number; initialCalls: number }>
    deadlineMs?: number
    composeText?: boolean
    refreshChoicesOnly?: boolean
    volumeBoundary?: VolumeBoundaryAction
    /** Host-owned stage entry. Ordinary user turns do not carry a business-stage document. */
    businessStage?: "new-chapter" | "compose"
    piTurn?: Readonly<{ source: "author" | "start_compose"; synopsisExists: boolean; outlineExists: boolean; interactiveQuestions?: boolean }>
    authorVolumeContext?: Readonly<ReturnType<typeof buildVolumeLifecycle> & {
      planningReady: boolean; missingPlanning: readonly string[]; styleStatus: string
    }>
    directMaterialEdit?: true
    readOnlyCompose?: true
    /** Exact author text. Null for host actions, including stage-entry prompts and button labels. */
    authorMessage?: string | null
    /** Requirements the user typed before pressing「开始构思」; ephemeral model history. */
    startComposeRequirements?: readonly string[]
  }>): Promise<Readonly<{
    content: string
    volumeBoundaryAccepted?: boolean
    protagonistSupplementMarkdown?: string
    protagonistSupplementFields?: Record<string, CharacterFieldValue>
    reasoningContent?: string
    chapterTitle?: string
    titleAlignTarget?: "body" | "planning"
    volumeFolderName?: string
    synopsisBody?: string
    planningWriteIntent?: SynopsisDiscussArtifact["planningWriteIntent"]
    outlineBody?: string
    flushedPlanning?: DiscussFlushedPlanning
    bodyEdits?: Readonly<{
      target: "outline"
      baseDigest?: string
      ops: readonly Readonly<{ oldText: string; newText: string }>[]
    }>
    chapterDraftProposal?: ChapterDraftProposal
    chapterDraftProposals?: readonly ChapterDraftProposalEntry[]
    volumeChapterPlans?: readonly VolumeChapterPlan[]
    volumePlanMeta?: Readonly<{ targetChapterCount?: number | undefined; targetWordCount?: number | undefined; notes?: string | undefined }>
    creationDeskSettings?: CreationDeskSettingsUpdate
    appendedDraft?: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
    appendedDraftChapterSequence?: number
    reusedDraft?: Readonly<{ versionId: string; label: string }>
    focusChange?: Readonly<NonNullable<SynopsisDiscussArtifact["focusChange"]>>
    continueTurn?: boolean
    autoContinueBlocked?: boolean
    requestDraftStyleReview?: true
    compositionReview?: RecordedCompositionReview
    choices?: SynopsisConversationSendResult["messages"][number]["choices"]
    goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
    stagingDelta?: Readonly<{
      notes?: readonly StagingEntryPatch[]
      characters?: readonly StagingEntryPatch[]
      worldRules?: readonly StagingEntryPatch[]
      promoteHints?: readonly StagingEntryPatch[]
    }>
    stagingPromote?: Readonly<{
      settingsWrites: readonly Readonly<{
        entryId: string
        relativePath: string
        markdown: string
        readmeEntry?: string
        mode: "create" | "update"
      }>[]
      goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
      reason?: string
    }>
    presentationWrites?: readonly Readonly<{
      relativePath: string
      markdown: string
      mode: "create" | "update"
    }>[]
    arcPlanMarkdown?: string
    volumeSynopsisMarkdown?: string
    availableProseStylePaths?: readonly string[]
    availableDescriptionRulePaths?: readonly string[]
    availableNovelMajorCategoryRulePaths?: readonly string[]
    availableNovelSubcategoryRulePaths?: readonly string[]
    budgetAdvisory?: SynopsisConversationBudgetAdvisory
    }>> {
    const fullCompose = input.businessStage === "compose" && input.volumePlanning?.ready === true
      && input.allowChapterWorkflowTools === true
    const composeMode = input.readOnlyCompose === true ? "review"
      : fullCompose ? "full" : input.directMaterialEdit === true ? "edit" : undefined
    const authorLoopText = renderRuntimePrompt("discuss-tools", "author-loop")
    const piTurn = input.piTurn
    const authorTurn = piTurn?.source === "author" && !fullCompose
    const workStyleText = input.workStyleGate !== undefined && input.creativeSetup === undefined
    const basePhasePrompt = workStyleText
      ? await this.dependencies.prompts.loadPrompt("book-cold-start")
      : authorTurn
      ? { ref: "runtime:discuss-tools:author-loop", text: authorLoopText, digest: digest(authorLoopText), version: PROTOCOL_VERSION }
      : (input.businessStage === "new-chapter"
      ? await this.dependencies.prompts.loadNewChapterDiscussion?.()
      : await this.dependencies.prompts.loadComposePrompt?.(composeMode))
      ?? await this.dependencies.prompts.loadPhase("synopsis_discuss")
    // Only a genuine author entry carries author text and its prompt brackets.
    const authorMessage = input.authorMessage !== undefined
      ? input.authorMessage
      : input.discussTrigger === "turn_handoff"
        ? null
        : input.userMessage
    const independentMaterials = fullCompose || input.directMaterialEdit === true || authorTurn
    const focusedMaterialTurn = independentMaterials || input.readOnlyCompose === true
    const intentAppendix = chapterNarrativeIntentPhaseAppendix(input.chapterIntent, "synopsis_discuss")
    const presentationAppendix = chapterPresentationPhaseAppendix(input.presentation, "synopsis_discuss", piTurn !== undefined)
    const workStyleGateAppendix = input.workStyleGate === undefined
      ? undefined
      : buildComposeWorkStylePrompt(input.workStyleGate)
    const { discussAgentModePromptAppendix } = await import("./discuss-agent-mode.js")
    const { discussWritePermissionPromptAppendix } = await import("./discuss-write-permission.js")
    const modeAppendix = input.confirmationMode !== undefined
      ? renderRuntimePrompt("discuss-agent-policy", input.confirmationMode === "user_all" ? "user-all" : "user-key")
      : focusedMaterialTurn ? undefined : discussAgentModePromptAppendix(input.agentMode ?? "auto", {
          batchProceed: input.batchProceed === true || input.batchAutomation === true,
          ...(input.proceedMode === undefined ? {} : { proceedMode: input.proceedMode }),
          ...(input.customProceedGates === undefined ? {} : { customProceedGates: input.customProceedGates }),
        })
    const writePermissionAppendix = input.confirmationMode === undefined
      ? discussWritePermissionPromptAppendix(input.writePermissionMode)
      : undefined
    const volumePlanningAppendix = buildVolumePlanningPromptAppendix(input.volumePlanning)
    const memoryText = await this.readSynopsisFile(input.workspaceRootRef, AUTHOR_MEMORY_PATH)
    const authorMemory = projectAuthorMemory(memoryText)
    const appendix = [
      ...(authorTurn || authorMemory || focusedMaterialTurn ? [renderRuntimePrompt("discuss-tools", "author-memory-use", {}, undefined, true)] : []),
      ...(authorTurn && input.agentMode !== "plan" && this.dependencies.writeMemory ? [renderRuntimePrompt("discuss-tools", "author-memory-capture", {}, undefined, true)] : []),
      ...(workStyleText
        ? [workStyleGateAppendix]
        : [intentAppendix, presentationAppendix, modeAppendix, writePermissionAppendix, volumePlanningAppendix,
            input.creativeSetup === undefined ? undefined : buildCreativeSetupPrompt(input.creativeSetup)]),
    ]
      .filter((part): part is string => part !== undefined)
    const phasePrompt = appendix.length === 0
      ? basePhasePrompt
      : {
          ...basePhasePrompt,
          text: `${basePhasePrompt.text}\n\n${appendix.join("\n\n")}`,
          digest: digest(`${basePhasePrompt.text}\n\n${appendix.join("\n\n")}`),
        }
    const systemRules = await this.dependencies.prompts.loadSynopsisDiscussSystemRules(
      piTurn === undefined ? undefined : { includeWritingDescription: true },
    )
    const defaultPromptPack = workStyleText || piTurn !== undefined || input.businessStage === "new-chapter"
      ? undefined
      : await this.dependencies.prompts.loadDefaultPromptPack("synopsis_discuss")
    let draftSkillLoaded = false
    const turnMonitor = this.dependencies.readTurnMonitor === undefined
      ? undefined
      : await this.dependencies.readTurnMonitor()
    const discussTrigger = input.discussTrigger ?? "user"
    const creativeSetupText = input.creativeSetup !== undefined
    const firstVolumeText = input.volumePlanning?.ready === false && input.workStyleGate === undefined
    const settings = this.dependencies.readProjectSettings === undefined
      ? undefined
      : await this.dependencies.readProjectSettings()
    const nowMs = this.dependencies.now()
    const configuredWallMinutes = settings?.creationDesk.discussMaxWallTimeMinutes ?? 0
    const wallLimitMs = input.deadlineMs
      ?? (configuredWallMinutes > 0 ? configuredWallMinutes * 60_000 : undefined)
    // Budget schemas require a finite integer, so "unlimited" is a far-future timestamp.
    const deadlineAtMs = wallLimitMs === undefined ? Number.MAX_SAFE_INTEGER : nowMs + wallLimitMs
    const maxRetrievalRounds = settings?.execution.maxRetrievalRounds
      ?? defaultProjectSettings.execution.maxRetrievalRounds
    const advisoryThreshold = Math.max(1, input.callAdvisory?.threshold ?? input.maxModelCalls ?? (maxRetrievalRounds + 3))
    const hasExplicitCallLimit = input.maxModelCalls !== undefined
    const maxModelCalls = Math.max(1, input.maxModelCalls ?? Number.MAX_SAFE_INTEGER)
    let catalog = await this.dependencies.catalog.createSnapshot({
      snapshotId: this.dependencies.createId(),
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      generatedAtMs: nowMs,
    })
    const availableProseStylePaths = catalog.entries
      .filter((entry) => entry.entryKind === "file"
        && entry.relativePath.startsWith("表现输出/笔风规则/")
        && entry.relativePath.endsWith(".md"))
      .map((entry) => entry.relativePath)
    const availableDescriptionRulePaths = listDescriptionRuleFiles(catalog.entries)
      .map((entry) => entry.relativePath)
    const availableNovelMajorCategoryRulePaths = catalog.entries
      .filter((entry) => entry.entryKind === "file" && entry.relativePath.startsWith(`${NOVEL_MAJOR_CATEGORY_RULES_DIR}/`) && entry.relativePath.endsWith(".md"))
      .map((entry) => entry.relativePath)
    const availableNovelSubcategoryRulePaths = catalog.entries
      .filter((entry) => entry.entryKind === "file" && entry.relativePath.startsWith(`${NOVEL_SUBCATEGORY_RULES_DIR}/`) && entry.relativePath.endsWith(".md"))
      .map((entry) => entry.relativePath)
    const selectedRulePaths = [
      input.presentation?.novelMajorCategoryRulePath,
      input.presentation?.novelSubcategoryRulePath,
    ].filter((path): path is string => path !== undefined)
    const workStyleCandidatePaths = input.workStyleGate === undefined
      ? []
      : [
          ...availableProseStylePaths,
          ...availableNovelMajorCategoryRulePaths,
          ...availableNovelSubcategoryRulePaths,
          ...selectedRulePaths,
        ]
    const workStyleCandidateEvidence = input.workStyleGate === undefined
      ? []
      : (await Promise.all(workStyleCandidatePaths.map(async (path) => {
          try {
            const markdown = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, path)
            return {
              readId: this.dependencies.createId(),
              visibility: "committed" as const,
              ownerKind: "workspace:presentation_style_candidate",
              ownerId: path,
              exactKeys: [path],
              semanticText: markdown.length > 4_000
                ? `${markdown.slice(0, 4_000)}\n\n[规则正文过长，评估上下文已截断]`
                : markdown,
              sourceRefs: [],
              digest: digest(markdown),
              stateRole: "current" as const,
              temporalRole: "current" as const,
            }
          } catch {
            return undefined
          }
        }))).filter((evidence) => evidence !== undefined)
    let currentWorkStyleEvidence: TurnReadEvidence[] = []
    if (input.workStyleGate !== undefined) {
      try {
        const markdown = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, WORK_STYLE_RULE_PATH)
        currentWorkStyleEvidence = [{
          readId: this.dependencies.createId(),
          visibility: "committed",
          ownerKind: "workspace:work_style_current",
          ownerId: WORK_STYLE_RULE_PATH,
          exactKeys: [WORK_STYLE_RULE_PATH],
          semanticText: markdown,
          sourceRefs: [],
          digest: digest(markdown),
          stateRole: "current",
          temporalRole: "current",
        }]
      } catch {
        currentWorkStyleEvidence = []
      }
    }
    const titleAlignmentIssue = await this.dependencies.chapterSynopsis.detectTitleAlignmentIssue({
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: input.chapterSequence,
    })
    const storedDigests = await this.dependencies.conversation.readDiscussContextDigests(input.sessionId)
    const bootstrapDigest = computeDiscussBootstrapDigest({
      catalog,
      ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    })
    await this.dependencies.conversation.refreshDiscussSystemRules(input.sessionId, systemRules.text)
    let storedContext = await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)
    const compactOlderHistory = async (): Promise<void> => {
      const compacted = compactDiscussContextHistory(storedContext)
      if (compacted === undefined) return
      const compactedAt = this.dependencies.now()
      if (compacted.noticeContent !== undefined) {
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: input.sessionId, projectId: input.projectId, createdAtMs: compactedAt,
          messages: [{ role: "system", kind: "phase_instruction", content: compacted.noticeContent }],
        })
      }
      await this.dependencies.conversation.hideDiscussContextMessages(input.sessionId, compacted.messagesToHide, compactedAt)
      storedContext = await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)
      runtimeLog("info", "synopsis-conversation", "context.history_compacted", {
        projectId: input.projectId,
        sessionId: input.sessionId,
        hiddenMessageCount: compacted.messagesToHide.length,
        retainedTurnCount: compacted.retainedTurnCount,
        visibleMessageCount: storedContext.length,
      })
    }
    if (!piTurn || !input.model.compressContext) await compactOlderHistory()
    // Persist shared guidance for auditing. Active phase instructions are composed per request.
    if (storedContext.length === 0) {
      await this.dependencies.conversation.appendDiscussContextMessages({
        sessionId: input.sessionId,
        projectId: input.projectId,
        createdAtMs: nowMs,
        messages: [
          {
            role: "system",
            kind: "system_rules",
            content: systemRules.text,
          },
        ],
      })
      storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
    }
    const persistableStageTexts = [defaultPromptPack?.text].filter((content): content is string => content !== undefined && content.trim().length > 0
      && !storedContext.some((message) => message.content === content))
    if (persistableStageTexts.length > 0) {
      await this.dependencies.conversation.appendDiscussContextMessages({
        sessionId: input.sessionId,
        projectId: input.projectId,
        createdAtMs: this.dependencies.now(),
        messages: persistableStageTexts.map((content) => ({
          role: "system" as const,
          kind: "phase_instruction" as const,
          content,
        })),
      })
      storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
    }
    const contextSequenceBeforeTurn = storedContext.at(-1)?.sequence ?? -1
    const skipBootstrap = piTurn === undefined && storedDigests.bootstrap === bootstrapDigest
    const selectedProsePath = piTurn === undefined || input.presentation === undefined ? undefined
      : normalizeWorkspaceRelativePath(input.presentation.proseStyleRulePath ?? "") || DEFAULT_PROSE_STYLE_RULE_PATH
    let readEvidence: TurnReadEvidence[] = skipBootstrap
      ? []
      : [...await this.bootstrapSynopsisEvidence({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        catalog,
        ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
        ...(selectedProsePath === undefined ? {} : { selectedProsePath }),
      })]
    // Read every turn, even when legacy bootstrap digests are unchanged. Do not replay unconfirmed feedback.
    readEvidence = readEvidence.filter(item => item.ownerId !== AUTHOR_MEMORY_PATH)
    if (authorMemory) readEvidence.push({
      readId: this.dependencies.createId(), visibility: "committed", ownerKind: "workspace:world_rules",
      ownerId: AUTHOR_MEMORY_PATH, exactKeys: [AUTHOR_MEMORY_PATH], semanticText: authorMemory,
      digest: digest(authorMemory), sourceRefs: [], stateRole: "current", temporalRole: "current",
    })
    const recordCompressionUsage = ({ lastRequestInputTokens: _compressionWindow, ...usage }: PhaseModelUsage) => {
      synopsisConversationStreamHub.addUsage(input.projectId, { ...usage, compression: true }, this.dependencies.now())
    }
    const memory = input.agentMode === "plan" || input.readOnlyCompose || input.refreshChoicesOnly || !input.model.compressContext
      ? undefined : stageAuthorMemory(this.dependencies.workspace, input.workspaceRootRef, memoryText, storedContext)
    const commitMemory = async (ids: readonly string[], signal?: AbortSignal) => {
      try { await memory?.commit(ids, signal, input.confirmWrite) } catch (error) {
        if (signal?.aborted || isSynopsisSendCancelled(input.projectId)) return
        runtimeLog("warn", "synopsis-conversation", "context.author_memory_write_failed", {
          projectId: input.projectId, sessionId: input.sessionId, error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const selectedProse = selectedProsePath !== undefined && isProseStyleRulePath(selectedProsePath)
      ? readEvidence.find(item => item.ownerKind === "workspace:presentation" && item.ownerId === selectedProsePath)
      : undefined
    const workDescriptionRules = new Map(readEvidence.flatMap(item =>
      item.ownerKind === "workspace:presentation" && isWorkDescriptionRulePath(item.ownerId)
        ? [[item.ownerId, item.semanticText] as const] : []))
    readEvidence = [...readEvidence, ...workStyleCandidateEvidence, ...currentWorkStyleEvidence]
    const sendTurnId = this.dependencies.createId()
    let lastRequestInputTokens = await this.dependencies.conversation.loadDiscussContextInputTokens(input.projectId, input.sessionId)
    let sendCompactedEstimate: number | undefined
    const contextId = this.dependencies.createId()
    let retrievalGaps: TurnRetrievalGap[] = []
    let remainingCalls = maxModelCalls
    let turnModelCalls = input.callAdvisory?.initialCalls ?? 0
    let retrievalRounds = 0
    let budgetGraceUsed = false
    // Call budget is advisory: emit each reminder once, never stop the loop on counts.
    let budgetAdvisoryIssued = false
    let attemptAdvisoryIssued = false
    let consecutiveTodoWrites = 0
    let todoNoProgressStreak = 0
    let todoLoopRepairIssued = false
    let todoIncompleteRepairs = 0
    let todoRequiredRepairs = 0
    let autoContinueBlocked = false
    // UI「空转停跑保护」统管：内容指纹空转、Todo/工具空转、步骤连续失败硬停。默认关闭。
    const noProgressGuardEnabled = input.noProgressGuardEnabled === true
    const noProgressGuardLimit = resolveDiscussNoProgressGuardLimit(input.noProgressGuardLimit)
    const recordStepOutcome = async (step: string, failure?: string): Promise<void> => {
      const saved = readDiscussStepFailures(
        await this.dependencies.conversation.listDiscussContextMessages(input.sessionId),
      )
      const key = `chapter:${String(input.chapterSequence)}:${step}`
      const previous = saved.failures.get(key) ?? 0
      if (failure === undefined && previous === 0) return
      const attempts = failure === undefined ? 0 : previous + 1
      if (attempts === 0) saved.failures.delete(key)
      else saved.failures.set(key, attempts)
      await this.dependencies.conversation.appendDiscussContextMessages({
        sessionId: input.sessionId, projectId: input.projectId, createdAtMs: this.dependencies.now(),
        messages: [{ role: "system", kind: "phase_instruction", content: JSON.stringify({
          protocol: DISCUSS_STEP_FAILURE_PROTOCOL,
          failures: Object.fromEntries(saved.failures),
          ...(failure === undefined ? {} : { step, reason: failure.slice(0, 500) }),
        }) }],
      })
      if (saved.obsoleteMessageIds.length > 0) {
        await this.dependencies.conversation.hideDiscussContextMessages(
          input.sessionId, saved.obsoleteMessageIds, this.dependencies.now(),
        )
      }
      if (attempts >= noProgressGuardLimit) {
        const mustStopAfterRepeatedFailure = step === "model_contract"
        if (!noProgressGuardEnabled && !mustStopAfterRepeatedFailure) {
          runtimeLog("info", "synopsis-conversation", "discuss.step_retry_exhausted_skipped", {
            projectId: input.projectId, sessionId: input.sessionId, step, attempts, reason: failure,
          })
          storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
          return
        }
        const message = `${step} 连续失败 ${String(attempts)} 次，已停止自动推进。最后原因：${failure ?? "未知"}`
        synopsisConversationStreamHub.setContent(input.projectId, message, this.dependencies.now())
        runtimeLog("warn", "synopsis-conversation", "discuss.step_retry_exhausted", {
          projectId: input.projectId, sessionId: input.sessionId, step, attempts, reason: failure,
        })
        throw new SynopsisInvalidStateError(message)
      }
      storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
    }
    let accumulatedReasoning = ""
    let attempt = 0
    let missingArtifactRetries = 0
    let textProtocolRetries = 0
    let missingSynopsisArtifactRetries = 0
    let missingOutlineArtifactRetries = 0
    let missingDraftProposalRetries = 0
    let missingVolumePlanRetries = 0
    let missingCreationDeskSettingsRetries = 0
    let writeScopeRetries = 0
    let draftLengthRetries = 0
    let pendingUserFocusSequence: number | undefined
    let originalWorkGateRepairs = 0
    let goalScheduleRepairs = 0
    let pendingWrites: PendingDiscussWrites | undefined
    const rememberFirstVolumeFields = (text: string) => {
      const fields = recoverFirstVolumeFields(text)
      if (Object.keys(fields).length > 0) pendingWrites = { ...fields, ...pendingWrites }
    }
    const firstVolumeRepair = (): string | undefined => {
      const { held, missing } = firstVolumeFieldStatus(pendingWrites ?? {})
      if (held.length === 0) return undefined
      return `宿主已暂存并校验：${held.join("、")}。请勿重发已暂存的正文。${missing.length === 0
        ? "只补缺失或错误的写作设置，不再输出卷规划标签。"
        : `本轮只输出尚缺的 ${missing.join("、")}，并补齐或纠正写作设置。`}`
    }
    let verifiedOutlinePatch: string | undefined
    const flushedPlanning: DiscussFlushedPlanning = {}
    let unavailableChapterToolAttempts = 0
    const discussionOnlyScope = input.writeScope !== undefined && Object.keys(input.writeScope).length === 0
    let composeTodoCalls = 0
    let rejectedTodoCalls = 0
    const composeTodoCallLimit = 3
    let archiveResults: ReturnType<typeof toVisibleDiscussContextMessages> = []
    const repairHints: string[] = []
    const [currentWorkDisplayName, currentWorkDescription] = await Promise.all([
      this.dependencies.readDisplayName?.(),
      this.dependencies.readWorkDescription?.(),
    ])
    const originalWorkContext = piTurn === undefined && detectsOriginalWorkContext({
      userMessage: input.userMessage,
      heading: input.heading,
      synopsisMarkdown: input.synopsisMarkdown,
      outlineMarkdown: input.outlineMarkdown,
      ...(currentWorkDisplayName === undefined ? {} : { currentWorkDisplayName }),
      ...(input.chapterBodyMarkdown === undefined ? {} : { chapterBodyMarkdown: input.chapterBodyMarkdown }),
      ...(input.latestDraftMarkdown === undefined ? {} : { latestDraftMarkdown: input.latestDraftMarkdown }),
    })
    if (input.batchAutomation === true) {
      repairHints.push(
        renderRuntimePrompt("discuss-repairs", "batch-automation"),
      )
    } else if (!focusedMaterialTurn && !discussionOnlyScope && input.creativeSetup === undefined && !hasPlanningContent(input.synopsisMarkdown, true)) {
      repairHints.push(
        renderRuntimePrompt("discuss-repairs", "synopsis-missing"),
      )
    } else if (!focusedMaterialTurn && !discussionOnlyScope && input.creativeSetup === undefined && !hasPlanningContent(input.outlineMarkdown, false)) {
      repairHints.push(
        renderRuntimePrompt("discuss-repairs", "outline-missing"),
      )
    }
    if (titleAlignmentIssue !== undefined) {
      const section = (input.agentMode ?? "auto") === "auto" ? "title-alignment-auto" : "title-alignment-confirm"
      repairHints.push(renderRuntimePrompt("discuss-repairs", section, {
        bodyHeading: titleAlignmentIssue.bodyHeading,
        planningHeading: titleAlignmentIssue.planningHeading,
        target: titleAlignmentIssue.recommendedTarget,
      }))
    }
    const carriedTodos = synopsisConversationStreamHub.carriedTodos(input.projectId)
    const carriedTodoNotice = focusedMaterialTurn || input.workStyleGate !== undefined || carriedTodos.length === 0
      ? undefined
      : renderRuntimePrompt("discuss-messages", "carried-todos", {
          todos: carriedTodos.map((item) => `- [${item.status}] ${item.content}`).join("\n"),
        })
    let latestBudgetAdvisory: SynopsisConversationBudgetAdvisory | undefined
    let latestToolDraft: SynopsisWorkflowToolResult | undefined
    let latestToolDraftUnchanged = false
    let compositionReviewRecorded: RecordedCompositionReview | undefined
    let pendingCompositionReview: CompositionReviewCandidate | undefined
    const rejectedMaterials = new Map<string, string>()
    let reviewRulesDelivered = false
    const materialKey = (review: CompositionReviewCandidate) => JSON.stringify([review.synopsisDigest, review.outlineDigest, review.draftDigest])
    let draftToolFailure: string | undefined
    let draftToolWrapUpRetried = false
    let chapterRenamedViaTool = false
    // Only a finalized, validated write appends a version. The buffer is local to this turn.
    let draftChunkBuffer: DiscussDraftChunkBuffer | undefined
    const unfinishedDraftToolNote = (): string | undefined => {
      const failure = draftToolFailure === undefined ? undefined : `最近一次草稿工具未保存新版本：${draftToolFailure}`
      const chunk = draftChunkBuffer === undefined ? undefined
        : `仍有草稿分块未交齐（已接收约 ${String(draftChunkBuffer.receivedChars)} 字），仅保留在本轮。`
      return [failure, chunk].filter((part) => part !== undefined).join("\n") || undefined
    }
    const noteDiscussBlock = async (
      gate: string,
      message: string,
      options?: Readonly<{ source?: unknown; held?: boolean; discarded?: readonly string[] }>,
    ): Promise<void> => {
      const discarded = options?.discarded ?? (options?.source === undefined ? [] : describeDiscussWrites(options.source))
      const note = formatDiscussBlockNote({
        message,
        discarded,
        disposition: options?.held === true ? "held" : discarded.length > 0 ? "rejected" : "noted",
      })
      // Keep the original hint so settled-todo filters can drop it. The durable note below is what later turns read.
      repairHints.push(message)
      await this.dependencies.conversation.appendDiscussContextMessages({
        sessionId: input.sessionId,
        projectId: input.projectId,
        createdAtMs: this.dependencies.now(),
        messages: [{
          role: "system",
          kind: "phase_instruction",
          content: JSON.stringify({
            protocol: "discuss-gate-v1",
            gate,
            message: note,
            ...(discarded.length === 0 ? {} : { discarded }),
          }),
        }],
      })
      storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
    }
    const releaseHeldWrites = async (reason: string): Promise<void> => {
      if (pendingWrites === undefined) return
      const discarded = describeDiscussWrites(pendingWrites)
      pendingWrites = undefined
      if (discarded.length === 0) return
      await noteDiscussBlock("held_writes_released", reason, { discarded })
    }
    const draftReceipt = (): Pick<Parameters<typeof finalizeDiscussReturn>[2], "reusedDraft" | "appendedDraft"> => {
      if (latestToolDraft === undefined) return {}
      const { revisionTaskId, chapterId, draftVersionId, draftLabel } = latestToolDraft
      return latestToolDraftUnchanged
        ? { reusedDraft: { versionId: draftVersionId, label: draftLabel } }
        : { appendedDraft: { revisionTaskId, chapterId, draftVersionId, draftLabel } }
    }
    const respondFromHost = (result: Parameters<typeof finalizeDiscussReturn>[2]) => {
      const response = finalizeDiscussReturn(input.projectId, latestBudgetAdvisory, {
        availableProseStylePaths,
        availableDescriptionRulePaths,
        availableNovelMajorCategoryRulePaths,
        availableNovelSubcategoryRulePaths,
        ...(accumulatedReasoning.length === 0 ? {} : { reasoningContent: accumulatedReasoning }),
        ...result,
      })
      synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
        content: response.content,
        ...(response.reasoningContent === undefined ? {} : { thinking: response.reasoningContent }),
      })
      return response
    }
    const stopDiscussLoop = async (reason: string) => {
      const receipt = draftReceipt()
      const { appendedDraft } = receipt
      const savedPlanningLabels = [
        flushedPlanning.synopsisBody === undefined ? undefined : "梗概",
        flushedPlanning.outlineBody === undefined ? undefined : "细纲",
      ].filter((label) => label !== undefined)
      const content = [
        reason,
        unfinishedDraftToolNote(),
        savedPlanningLabels.length === 0 ? undefined : `本轮已保存${savedPlanningLabels.join("、")}。`,
        appendedDraft === undefined ? undefined
          : `本轮已保存草稿版本 ${appendedDraft.draftLabel}，可在草稿版本列表查看。`,
      ].filter((part) => part !== undefined).join("\n\n")
      await noteDiscussBlock("discuss_stopped", content)
      runtimeLog("warn", "synopsis-conversation", "discuss.safety_stop", {
        projectId: input.projectId, sessionId: input.sessionId, attempt,
        remainingCalls, todoNoProgressStreak, consecutiveTodoWrites,
      })
      return respondFromHost({
        content,
        autoContinueBlocked: true,
        flushedPlanning,
        ...(independentMaterials ? {
          ...flushedPlanning,
          ...(pendingWrites?.synopsisBody === undefined ? {} : { synopsisBody: pendingWrites.synopsisBody }),
          ...(pendingWrites?.outlineBody === undefined ? {} : { outlineBody: pendingWrites.outlineBody }),
          ...(pendingWrites?.planningWriteIntent === undefined ? {} : { planningWriteIntent: pendingWrites.planningWriteIntent }),
        } : {}),
        ...receipt,
        choices: [
          { label: "检查当前进度与阻塞原因", action: "continue_discuss" },
          { label: "根据已有材料重试当前步骤", action: "continue_discuss" },
        ],
      })
    }
    let chapterSequence = input.chapterSequence
    let committedBody = input.chapterBodyMarkdown
    let focusedDraftMarkdown = input.latestDraftMarkdown
    const compositionRevisions = fullCompose && piTurn ? this.dependencies.revisions : undefined
    if (fullCompose && piTurn && !compositionRevisions) {
      throw new SynopsisInvalidStateError("章节版本服务不可用，不能跳过双审直接写入草稿。")
    }
    const compositionBase = await compositionRevisions?.readCompositionDraftBase(input.projectId, chapterSequence)
    const existingDraft = compositionBase?.version
    let temporaryDraft: SynopsisTemporaryDraftReceipt | undefined = existingDraft === undefined ? undefined : {
      saved: false, draftSnapshotId: this.dependencies.createId(), baseDigest: existingDraft.bodyDigest,
      heading: existingDraft.heading, body: existingDraft.body,
    }
    const stageCompositionDraft = (heading: string, body: string, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      const snapshot = { saved: false as const, draftSnapshotId: this.dependencies.createId(), baseDigest: digest(body), heading, body }
      temporaryDraft = snapshot
      pendingCompositionReview = undefined
      return snapshot
    }
    const observedPlanning = { synopsis: input.synopsisMarkdown, outline: input.outlineMarkdown }
    const observedExists = { synopsis: piTurn?.synopsisExists, outline: piTurn?.outlineExists }
    // Keep using the live catalog after imports; also expose files created within this tool batch.
    const createdBookPaths = new Set<string>()
    // A book edit must use the revision of the content actually delivered by read_file.
    const observedBookDigests = new Map<string, string>()
    const currentSynopsisMarkdown = () => pendingWrites?.synopsisBody ?? observedPlanning.synopsis
    const currentOutlineMarkdown = () => pendingWrites?.outlineBody ?? observedPlanning.outline
    // Both file aliases and chapter tools reach these callbacks. Check before accepting even
    // the first draft chunk; existing valid material is usable without rewriting it.
    const requireCompositionPlanning = (target: "outline" | "draft") => {
      if (!fullCompose) return
      if (!hasPlanningContent(observedPlanning.synopsis, true)) {
        throw new SynopsisInvalidStateError(`须先有有效剧情梗概，再写入${target === "outline" ? "细纲" : "临时稿"}。`)
      }
      if (target === "draft" && !hasPlanningContent(observedPlanning.outline, false)) {
        throw new SynopsisInvalidStateError("须先有有效剧情细纲，再写入临时稿。")
      }
    }
    // The provider sees these snapshots. Do not rebase a whole-file replacement silently onto a manual save.
    const savePiPlanning = async (kind: "synopsis" | "outline", request: SynopsisWriteSynopsisInput) => {
      if (kind === "outline") requireCompositionPlanning("outline")
      const path = planningPaths?.[kind]
      if (!path) throw new SynopsisInvalidStateError("当前焦点章缺少可写的规划路径。")
      const base = observedPlanning[kind]
      const expected = observedExists[kind] ? digest(base) : null
      if (request.baseDigest !== undefined && request.baseDigest !== expected) {
        const current = await this.readMarkdownSnapshot(input.workspaceRootRef, path)
        throw new WorkspaceVersionConflictError(path, current === undefined ? null : digest(current))
      }
      const patch = request.mode === "patch"
      const label = kind === "synopsis" ? "梗概" : "细纲"
      const markdown = patch
        ? await applyPlanningToolPatch(base, request.ops ?? [], request.baseDigest, label, this.dependencies.chapterFileTools, request.signal)
        : await this.writeChapterFile(request.markdown ?? "", request.signal)
      if (!hasPlanningContent(markdown, kind === "synopsis")) throw new SynopsisInvalidStateError(`须提交有效${label}内容。`)
      request.signal?.throwIfAborted()
      await this.dependencies.workspace.saveSynopsisMarkdown(input.workspaceRootRef, path, markdown, expected)
      const saved = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, path)
      if (saved !== markdown) throw new SynopsisInvalidStateError(`${label}写后核对时已变化，请重新读取：${path}`)
      try {
        await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
          projectId: input.projectId, chapterSequence, kind, state: "ai_written", markdown: saved,
        })
      } catch (error) {
        throw new SynopsisInvalidStateError(`${label}文件已写入，但记录章节状态失败，请先读回核对：${error instanceof Error ? error.message : String(error)}`)
      }
      pendingCompositionReview = undefined
      observedPlanning[kind] = saved
      observedExists[kind] = true
      if (kind === "synopsis") flushedPlanning.synopsisBody = saved
      else flushedPlanning.outlineBody = saved
      this.emitDiscussEdit(input.projectId, { path, kind, status: "completed", summary: `已保存${label}` })
      return { path, persisted: true as const, baseDigest: digest(saved), markdown: saved, charCount: saved.replace(/\s+/gu, "").length }
    }
    const projectSettingsForTools = this.dependencies.readProjectSettings === undefined
      ? undefined
      : await this.dependencies.readProjectSettings()
    const chapterWorkflowEnabled = projectSettingsForTools?.creationDesk.chapterWorkflowEnabled === true
    const executeWorkflowTool = this.dependencies.executeWorkflowTool
    const writeDraft = async (request: Parameters<SynopsisConversationService["executeWriteDraftTool"]>[0]): Promise<SynopsisWriteDraftResult> => {
      if (compositionRevisions === undefined) return this.executeWriteDraftTool(request)
      const title = normalizeDiscussDraftHeading(request.heading ?? "", "正文")
      const short = title.replace(/^第(?:\d+|[零一二三四五六七八九十百千万]+)章\s*/u, "")
      const heading = normalizeChapterHeading(`${formatChapterSequenceLabel(request.chapterSequence)} ${short}`.trimEnd())
      const body = await this.writeChapterFile(stripHeadingFromDraftBody(heading, request.body, request.chapterSequence), request.signal)
      assertDiscussDraftLength(request.chapterSequence, body, request.presentation)
      if (!body.trim()) throw new SynopsisInvalidStateError("正文为空，未暂存临时稿。")
      return { ...stageCompositionDraft(heading, body, request.signal), chapterSequence: request.chapterSequence,
        notices: ["已暂存当前完整正文，立即双审。两项通过后自动保存草稿版本。"] }
    }
    const repair: DraftRepairSlot = {}
    const editDraft = async (request: Parameters<SynopsisConversationService["executeEditDraftTool"]>[0]): Promise<SynopsisEditDraftResult> => {
      if (compositionRevisions === undefined) return this.executeEditDraftTool(request, authorTurn ? repair : undefined)
      requireCompositionPlanning("draft")
      const base = temporaryDraft
      if (base === undefined) throw new ChapterPatchError("本轮没有可修订的临时稿，请先写入完整正文。", { code: "edit_base_missing" })
      if (request.baseDigest !== undefined && request.baseDigest !== base.baseDigest) {
        throw new ChapterPatchError("临时稿已变化（baseDigest 不匹配），请读回当前正文。", { code: "base_digest_mismatch", baseDigest: base.baseDigest })
      }
      const edited = await editChapterFileResult(this.dependencies.chapterFileTools, base.body, request.ops, request.signal)
      if (!edited.ok) {
        const { ok: _ok, reason, ...details } = edited
        throw new ChapterPatchError(reason, { baseDigest: base.baseDigest, ...details })
      }
      const heading = request.heading?.trim() ? normalizeChapterHeading(request.heading) : base.heading
      if (!edited.content.trim()) throw new SynopsisInvalidStateError("修订后的正文为空，未替换临时稿。")
      assertDiscussDraftLength(request.chapterSequence, edited.content, request.presentation)
      return { ...stageCompositionDraft(heading, edited.content, request.signal), appliedCount: request.ops.length,
        notices: ["已修订本轮临时稿，尚未保存为草稿版本。"] }
    }
    const workflowCallbacks: SynopsisWorkflowToolCallbacks = {
          ...(process.env.WORLDSEED_LEGACY_GRAPH === "1" && this.dependencies.searchGraph ? { searchGraph: this.dependencies.searchGraph } : {}),
          ...(this.dependencies.updateCharacter === undefined ? {} : { updateCharacter: this.dependencies.updateCharacter }),
          renameChapter: (request) => this.executeRenameChapterTool(request),
          ...(this.dependencies.revisions === undefined ? {} : { editDraft }),
          ...{
                writeSynopsis: async (request): Promise<SynopsisWriteSynopsisResult> => {
                  if (piTurn) return savePiPlanning("synopsis", request)
                  if (input.writeScope !== undefined && input.writeScope.synopsis === undefined && input.confirmWrite === undefined) {
                    throw new SynopsisInvalidStateError("本轮未授权写入梗概。")
                  }
                  const base = pendingWrites?.synopsisBody ?? input.synopsisMarkdown
                  const markdown = request.mode === "patch"
                    ? await applyPlanningToolPatch(base, request.ops ?? [], request.baseDigest, "梗概", this.dependencies.chapterFileTools, request.signal)
                    : await this.writeChapterFile((request.markdown ?? "").trim(), request.signal)
                  if (!hasPlanningContent(markdown, true)) {
                    throw new SynopsisInvalidStateError("write_synopsis 的 markdown 须为有效梗概内容。")
                  }
                  pendingWrites = retainDiscussWrites({
                    assistantMessage: ".",
                    finalSelfReview: ".",
                    ...(pendingWrites ?? {}),
                    synopsisBody: markdown,
                    planningWriteIntent: {
                      ...(pendingWrites?.planningWriteIntent ?? {}),
                      synopsis: input.writeScope?.synopsis ?? "create",
                    },
                  })
                  return { markdown, charCount: markdown.replace(/\s+/gu, "").length }
                },
              },
          ...{
                writeOutline: async (request): Promise<SynopsisWriteOutlineResult> => {
                  if (piTurn) return { mode: request.mode ?? "full", ...await savePiPlanning("outline", request) }
                  if (input.writeScope !== undefined && input.writeScope.outline === undefined && input.confirmWrite === undefined) {
                    throw new SynopsisInvalidStateError("本轮未授权写入细纲。")
                  }
                  const patch = request.mode === "patch" || (request.ops !== undefined && request.ops.length > 0)
                  if (patch && !independentMaterials) {
                    if (input.writeScope !== undefined && input.writeScope.outline !== "patch"
                      && input.writeScope.outline !== "create"
                      && input.writeScope.outline !== "rewrite"
                      && input.writeScope.outline !== undefined) {
                      throw new SynopsisInvalidStateError("本轮未授权细纲 patch。")
                    }
                    const ops = request.ops ?? []
                    if (ops.length === 0) {
                      throw new SynopsisInvalidStateError("write_outline mode=patch 须提供 ops。")
                    }
                    const {
                      outlineBody: _dropOutline,
                      bodyEdits: _dropEdits,
                      ...retainedWithoutOutline
                    } = pendingWrites ?? {}
                    pendingWrites = retainDiscussWrites({
                      assistantMessage: ".",
                      finalSelfReview: ".",
                      ...retainedWithoutOutline,
                      bodyEdits: {
                        target: "outline" as const,
                        ops: ops.map((op) => ({ oldText: op.oldText, newText: op.newText })),
                        ...(request.baseDigest === undefined ? {} : { baseDigest: request.baseDigest }),
                      },
                      planningWriteIntent: {
                        ...(retainedWithoutOutline.planningWriteIntent ?? {}),
                        outline: "patch",
                      },
                    })
                    return {
                      mode: "patch",
                      ops,
                      ...(request.baseDigest === undefined ? {} : { baseDigest: request.baseDigest }),
                    }
                  }
                  if (input.writeScope?.outline === "patch" && !patch) {
                    throw new SynopsisInvalidStateError("本轮仅授权局部修订细纲，请使用 mode=patch。")
                  }
                  const markdown = patch
                    ? await applyPlanningToolPatch(pendingWrites?.outlineBody ?? input.outlineMarkdown, request.ops ?? [], request.baseDigest, "细纲", this.dependencies.chapterFileTools, request.signal)
                    : await this.writeChapterFile((request.markdown ?? "").trim(), request.signal)
                  if (!hasPlanningContent(markdown, false)) {
                    throw new SynopsisInvalidStateError("write_outline 的 markdown 须为有效细纲内容。")
                  }
                  const synopsisReadyForOutline = hasPlanningContent(input.synopsisMarkdown, true)
                    || (pendingWrites?.synopsisBody !== undefined
                      && hasPlanningContent(pendingWrites.synopsisBody, true))
                  if (!independentMaterials && !synopsisReadyForOutline) {
                    throw new SynopsisInvalidStateError("须先有有效剧情梗概，再写入细纲。")
                  }
                  const {
                    outlineBody: _prevOutline,
                    bodyEdits: _prevEdits,
                    ...retainedForFull
                  } = pendingWrites ?? {}
                  // The artifact contract stores the resulting text as outlineBody. Keep proof
                  // of the checked edit separately so a model cannot pass a rewrite as a patch.
                  verifiedOutlinePatch = patch ? markdown : undefined
                  pendingWrites = retainDiscussWrites({
                    assistantMessage: ".",
                    finalSelfReview: ".",
                    ...retainedForFull,
                    outlineBody: markdown,
                    planningWriteIntent: {
                      ...(retainedForFull.planningWriteIntent ?? {}),
                      outline: input.writeScope?.outline === "create" || !patch && input.writeScope?.outline === undefined
                        ? "create" : "rewrite",
                    },
                  })
                  return patch
                    ? { mode: "patch", ops: request.ops ?? [], charCount: markdown.replace(/\s+/gu, "").length }
                    : { mode: "full", markdown, charCount: markdown.replace(/\s+/gu, "").length }
                },
              },
          ...(this.dependencies.revisions === undefined ? {} : {
                writeDraft: async (request): Promise<SynopsisWriteDraftResult> => {
                  requireCompositionPlanning("draft")
                  if (input.writeScope !== undefined && input.writeScope.draft !== "write"
                    && input.writeScope.advance !== true && input.confirmWrite === undefined) {
                    throw new SynopsisInvalidStateError("本轮未授权写入草稿。")
                  }
                  if (!independentMaterials) {
                    await this.flushPendingPlanningWritesForDraft({
                      projectId: input.projectId,
                      workspaceRootRef: input.workspaceRootRef,
                      sessionId: input.sessionId,
                      chapterSequence: input.chapterSequence,
                      pendingWrites,
                      flushedPlanning,
                    })
                  }
                  const planningTitle = planningPaths === undefined ? undefined : parseSynopsisMarkdownPath(planningPaths.synopsis)?.title
                  let heading = request.heading
                  if (heading === undefined && (request.chunkIndex === undefined || request.chunkIndex === 0)) {
                    const current = compositionRevisions === undefined
                      ? await this.readLatestEditableDraft(input.projectId, request.chapterSequence) : temporaryDraft
                    const official = current === undefined && committedBody !== undefined
                      ? await this.dependencies.chapterIndex.findBySequence(input.projectId, request.chapterSequence) : undefined
                    heading = current?.heading ?? (official === undefined ? undefined
                      : (await this.dependencies.revisions!.read(input.projectId, official.chapterId)).heading) ?? planningTitle
                  }
                  const draftVolume = piTurn && planningPaths
                    ? extractVolumeFolderNameFromPath(planningPaths.synopsis) : undefined
                  const draftRequest = {
                    ...request,
                    ...(draftVolume === undefined ? {} : { volumeFolderName: draftVolume }),
                    ...(heading === undefined ? {} : { heading }),
                    ...(independentMaterials ? { workingDraftOnly: true as const } : {}),
                  }
                  if (request.mode === "chunk") {
                    return this.acceptWriteDraftChunk({
                      request: draftRequest,
                      buffer: draftChunkBuffer,
                      setBuffer: (next) => { draftChunkBuffer = next },
                      writeDraft,
                    })
                  }
                  try {
                    const written = await writeDraft(draftRequest)
                    draftChunkBuffer = undefined
                    return written
                  } catch (error) {
                    if (!(error instanceof DiscussDraftLengthError) || error.count === 0 || error.count >= error.minimum) {
                      throw error
                    }
                    if (draftChunkBuffer !== undefined) {
                      throw new SynopsisInvalidStateError(
                        `${error.message}。本次整稿未替换已暂存的正文。${draftContinuationHint(error, draftChunkBuffer)}`,
                      )
                    }
                    draftChunkBuffer = {
                      chunks: [`${request.body.trimEnd()}\n\n`],
                      nextIndex: 1,
                      receivedChars: error.count,
                      ...(heading === undefined ? {} : { heading }),
                    }
                    return {
                      notices: [
                        `${error.message}。已将整稿作为第 0 块暂存于本轮，尚未保存草稿版本。${draftContinuationHint(error, draftChunkBuffer)}`,
                      ],
                      chunk: { index: 0, nextIndex: 1, receivedChars: error.count, done: false },
                    }
                  }
                },
              }),
          ...(chapterWorkflowEnabled && executeWorkflowTool !== undefined
            ? { executeWorkflowTool: async (request) => {
                if (input.writeScope?.volumeDrafts !== true
                  && (request.chapterSequences ?? []).some((sequence) => sequence !== input.chapterSequence)) {
                  throw new SynopsisInvalidStateError("当前调用只能为焦点章写草稿。")
                }
                return executeWorkflowTool(request)
              } }
            : {}),
          ...(this.dependencies.restageChapter === undefined ? {} : { restageChapter: this.dependencies.restageChapter }),
          ...(this.dependencies.publishDraft === undefined ? {} : { publishDraft: this.dependencies.publishDraft }),
          ...(this.dependencies.runBash === undefined ? {} : { runBash: this.dependencies.runBash }),
          ...(this.dependencies.searchOriginalWork === undefined
            ? {}
            : { searchOriginalWork: this.dependencies.searchOriginalWork }),
          ...(this.dependencies.downloadOriginalWork === undefined
            ? {}
            : { downloadOriginalWork: this.dependencies.downloadOriginalWork }),
          ...(this.dependencies.writeTodos === undefined
            ? {}
            : { writeTodos: this.dependencies.writeTodos }),
          ...(this.dependencies.writeMemory === undefined
            ? {}
            : { writeMemory: this.dependencies.writeMemory }),
          loadSkill: async (skillInput) => {
            const loaded = await this.dependencies.prompts.loadSkill(skillInput.skillId, {
              includeReferences: skillInput.includeReferences === true,
            })
            const listed = await this.dependencies.prompts.listSkills()
            const meta = listed.find((item) => item.id === loaded.skillId)
            return {
              skillId: loaded.skillId,
              name: meta?.name ?? loaded.skillId,
              includeReferences: loaded.includeReferences,
              text: loaded.text,
              digest: loaded.digest,
            }
          },
        }
    const validateCompositionMaterials = async (review: CompositionReviewCandidate, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      const current = await this.dependencies.conversation.findActiveSession(input.projectId)
      if (current?.sessionId !== input.sessionId || current.chapterSequence !== chapterSequence
        || current.synopsisPath !== planningPaths?.synopsis) {
        throw new SynopsisInvalidStateError("构思焦点或材料路径已变化，未保存草稿版本。")
      }
      const synopsis = await this.readSynopsisFile(input.workspaceRootRef, planningPaths.synopsis)
      const outline = await this.readSynopsisFile(input.workspaceRootRef, planningPaths.outline)
      const draft = temporaryDraft
      if (!hasPlanningContent(synopsis, true) || !hasPlanningContent(outline, false)
        || draft === undefined || !draft.body.trim() || draftChunkBuffer !== undefined) {
        throw new SynopsisInvalidStateError("构思审核材料不完整；请完成并读回梗概、细纲和临时稿。")
      }
      if (review.synopsisDigest !== digest(synopsis) || review.outlineDigest !== digest(outline)
        || review.draftSnapshotId !== draft.draftSnapshotId || review.draftDigest !== draft.baseDigest) {
        throw new SynopsisInvalidStateError("构思材料已变化，请读回最新材料后重新审核。")
      }
      signal?.throwIfAborted()
      return draft
    }
    const toolCallbacks: SynopsisWorkflowToolCallbacks = {
      ...workflowCallbacks,
      ...(compositionRevisions === undefined ? {} : { compositionReview: async ({ synopsisDigest, outlineDigest,
        draftSnapshotId, draftDigest, settingLogic, deslop, verdict, signal }) => {
        const candidate = { synopsisDigest, outlineDigest, draftSnapshotId, draftDigest, settingLogic, deslop, verdict }
        await validateCompositionMaterials(candidate, signal)
        if (!reviewRulesDelivered) throw new SynopsisInvalidStateError("请先 describe 构思审核，取得两项审核规则。")
        const key = materialKey(candidate)
        const previous = rejectedMaterials.get(key)
        if (previous) throw new SynopsisInvalidStateError(`材料未修改，不能重复送审。${previous}`)
        const feedback = [...settingLogic.issues, ...deslop.issues].join("\n")
        if (verdict === "revise") rejectedMaterials.set(key, feedback)
        pendingCompositionReview = candidate
        return { status: verdict === "pass" ? "review_recorded" as const : "review_rejected" as const, verdict,
          message: verdict === "pass" ? "双审通过，宿主将核对版本并自动保存草稿。"
            : `审核退回。请依次核对梗概、细纲、临时稿，修订后重新双审。\n${feedback}` }
      } }),
      readConversationArchive: (query) => this.readConversationArchive(
        { projectId: input.projectId, sessionId: input.sessionId }, query,
      ),
      writeGoalProgress: async ({ proposals, signal }) => {
        signal?.throwIfAborted()
        const created = await this.dependencies.goals.createProposalsFromArtifact({
          projectId: input.projectId, proposals,
        })
        if (created.length === 0) return { created: 0, approved: 0, pending: 0, failed: proposals.length }
        const settings = this.dependencies.readProjectSettings === undefined
          ? undefined : await this.dependencies.readProjectSettings()
        const autoApprove = settings?.creationDesk.autoApproveGoalProposals !== false
        if (!autoApprove) return { created: created.length, approved: 0, pending: created.length, failed: 0 }
        const { failed } = await this.dependencies.goals.approveProposalsLenient({
          projectId: input.projectId,
          proposalIds: created.map(proposal => proposal.proposalId),
        })
        if (failed.length > 0) {
          runtimeLog("warn", "synopsis-conversation", "goal_progress.kept_pending", {
            projectId: input.projectId, failed: failed.map(item => item.message),
          })
        }
        return {
          created: created.length,
          approved: created.length - failed.length,
          pending: failed.length,
          failed: 0,
        }
      },
    }
    const boundSession = input.planningPaths === undefined
      ? await this.dependencies.conversation.findSession(input.sessionId)
      : undefined
    let planningPaths = input.planningPaths
    if (boundSession?.chapterSequence === input.chapterSequence) {
      const outline = siblingPlanningMarkdownPath(boundSession.synopsisPath, "outline")
      if (outline !== undefined) planningPaths = { synopsis: boundSession.synopsisPath, outline }
    }
    let draftPath = `工作草稿/第${chapterSequence}章.md`
    const withChapterFiles = (callbacks: SynopsisWorkflowToolCallbacks, readOnlyBook = false): SynopsisWorkflowToolCallbacks => {
      if (authorTurn) {
        const root = input.workspaceRootRef
        const read = async (path: string, signal?: AbortSignal) => {
          const raw = await this.dependencies.workspace.readMarkdown(root, path)
          const content = await this.dependencies.chapterFileTools.read(raw, signal)
          const baseDigest = digest(raw)
          observedBookDigests.set(path, baseDigest)
          return { content, baseDigest, exists: true as const }
        }
        const save = async (path: string, content: string, create: boolean, signal?: AbortSignal, baseDigest?: string) => {
          signal?.throwIfAborted()
          await this.dependencies.workspace.saveUserMarkdown(root, path, content, create, baseDigest)
          if (create) createdBookPaths.add(path)
          observedBookDigests.delete(path)
          const saved = await this.dependencies.workspace.readMarkdown(root, path)
          if (saved !== content) throw new SynopsisInvalidStateError(`写入后文件已变化：${path}，请重新读取。`)
          const kind = path.startsWith("设定集/") ? "settings" : path.startsWith("参考文件/") ? "references"
            : path.startsWith("暂存区/") ? "staging" : "presentation"
          if (kind === "settings") {
            try {
              await this.dependencies.settingsLineage.recordUpsert({ relativePath: path, markdown: saved,
                sourceKind: "workspace_save", sourceRef: sendTurnId, summary: create ? "创作台新建设定" : "创作台编辑设定" })
            } catch (error) {
              throw new SynopsisInvalidStateError(`文件已保存，但记录设定沿革失败；请先读回核对：${error instanceof Error ? error.message : String(error)}`)
            }
          }
          if (isWorkDescriptionRulePath(path)) {
            workDescriptionRules.set(path, formatWorkDescriptionRuleEvidence(path, saved))
          }
          if (path === WORK_STYLE_RULE_PATH) await this.syncSavedWorkStyle(input.projectId, saved)
          this.emitDiscussEdit(input.projectId, { path, kind, status: "completed", summary: create ? "已新建单书文件" : "已编辑单书文件" })
          return { baseDigest: digest(saved) }
        }
        callbacks = { ...callbacks, bookFiles: {
          readOnly: readOnlyBook,
          paths: [...new Set([
            ...catalog.entries.filter(entry => entry.entryKind === "file"
              && authorBookMarkdownDirectory(entry.relativePath) !== undefined).map(entry => entry.relativePath),
            ...createdBookPaths,
          ])],
          read,
          create: async (path, content, signal) => save(path, await this.dependencies.chapterFileTools.write(content, signal), true, signal),
          edit: async (path, baseDigest, ops, signal) => {
            const base = await this.readMarkdownSnapshot(root, path)
            const current = base === undefined ? null : digest(base)
            if (base === undefined || current !== baseDigest || observedBookDigests.get(path) !== baseDigest) {
              throw new WorkspaceVersionConflictError(path, current)
            }
            const next = await applyPlanningToolPatch(base, ops, baseDigest, path, this.dependencies.chapterFileTools, signal)
            assertStagingMarkdownEdit(path, base, next)
            return save(path, next, false, signal, baseDigest)
          },
        } }
      }
      if (planningPaths === undefined) return callbacks
      return {
        ...callbacks,
        chapterFiles: [
          { kind: "synopsis", path: planningPaths.synopsis, access: callbacks.writeSynopsis === undefined ? "read" : "write" },
          { kind: "outline", path: planningPaths.outline, access: callbacks.writeOutline === undefined ? "read"
            : input.writeScope?.outline === "patch" ? "edit" : "write" },
          { kind: "draft", path: draftPath, access: callbacks.writeDraft !== undefined ? "write"
            : callbacks.editDraft !== undefined ? "edit" : "read" },
        ],
        readChapterFile: async ({ kind, signal }) => {
          const tools = this.dependencies.chapterFileTools
          if (kind === "draft") {
            if (compositionRevisions !== undefined) {
              const draft = temporaryDraft
              if (draft === undefined) return { content: "", exists: false }
              return { content: await tools.read(draft.body, signal), exists: true, saved: false,
                baseDigest: draft.baseDigest, draftSnapshotId: draft.draftSnapshotId }
            }
            const draft = await this.readLatestEditableDraft(input.projectId, chapterSequence)
            if (draft === undefined) return { content: "", exists: false }
            const content = await tools.read(draft.body, signal)
            return { content, exists: true, baseDigest: digest(draft.body), draftVersionId: draft.versionId, draftLabel: draft.label }
          }
          const path = kind === "synopsis" ? planningPaths?.synopsis : planningPaths?.outline
          if (piTurn && path !== undefined) {
            const raw = await this.readMarkdownSnapshot(input.workspaceRootRef, path)
            if (raw === undefined) {
              observedPlanning[kind] = ""
              observedExists[kind] = false
              return { content: "", exists: false }
            }
            const content = await tools.read(raw, signal)
            observedPlanning[kind] = raw
            observedExists[kind] = true
            return { content, exists: true, baseDigest: digest(raw) }
          }
          const prospective = kind === "synopsis" ? pendingWrites?.synopsisBody : pendingWrites?.outlineBody
          const snapshot = prospective ?? (path === undefined ? "" : await this.readSynopsisFile(input.workspaceRootRef, path))
          if (snapshot.length === 0) return { content: "", exists: false }
          const content = await tools.read(snapshot, signal)
          return { content, exists: true, baseDigest: digest(snapshot) }
        },
      }
    }
    const acceptToolDraft = (toolResult: Record<string, unknown>) => {
      if (toolResult.status !== "draft_created" && toolResult.status !== "draft_edited" && toolResult.status !== "draft_written") return
      const draft = toolResult.result as SynopsisWriteDraftResult & Partial<SynopsisWorkflowToolResult>
      if (typeof draft?.revisionTaskId !== "string" || typeof draft.chapterId !== "string" || typeof draft.draftVersionId !== "string"
        || typeof draft.draftLabel !== "string" || typeof draft.heading !== "string" || typeof draft.body !== "string") return
      const alreadySaved = !latestToolDraftUnchanged && latestToolDraft?.draftVersionId === draft.draftVersionId
      latestToolDraft = { ...draft, revisionTaskId: draft.revisionTaskId, chapterId: draft.chapterId,
        draftVersionId: draft.draftVersionId, draftLabel: draft.draftLabel, heading: draft.heading, body: draft.body }
      latestToolDraftUnchanged = toolResult.status === "draft_written" && !alreadySaved && draft.unchanged === true
      focusedDraftMarkdown = assembleChapterDocument(draft.heading, draft.body)
    }
    const listToolDrafts = async () => {
      const revisions = this.dependencies.revisions
      const draft = await revisions?.getDraftWorkspace({ projectId: input.projectId, chapterSequence })
      if (!revisions || !draft) return []
      return (await revisions.listDraftVersions(draft.revisionTaskId)).versions.map(version => ({
        revisionTaskId: version.revisionTaskId, draftVersionId: version.versionId, draftLabel: version.label, heading: version.heading,
      }))
    }
    if (piTurn) {
      const binding = input.model.authorModel
      if (!binding) throw new SynopsisInvalidStateError(`${fullCompose ? "章节构思" : "普通创作对话"}未配置可用模型，请在模型设置中选择服务、协议及模型后重试。`)
      const { publishDraft, executeWorkflowTool: _workflow, ...authorCallbacks } = toolCallbacks
      const { renameChapter: _rename, updateCharacter: _character, restageChapter: _restage, runBash: _bash,
        writeMemory: _memory, downloadOriginalWork: _download, ...composeCallbacks } = authorCallbacks
      const interactive = piTurn.source === "author" && piTurn.interactiveQuestions === true && input.focusLocked !== true
      const canSwitchFocus = interactive && input.agentMode !== "plan" && !fullCompose
      // Limit writes only for explicit draft-only requests, not linked changes or publication.
      const draftOnly = piTurn.source === "author" && /(?:只|仅)(?:需要|要)?(?:修改|改|润色|校对)(?:本章|这章|当前章)?(?:正文|草稿)/u.test(input.userMessage)
        && !/联动|同步|同时|另外|顺便|脚本|命令行|终端|shell|bash|python|powershell/iu.test(input.userMessage)
      const canRequestPublication = interactive && input.agentMode !== "plan" && publishDraft !== undefined
        && (!draftOnly || /发布|入库/u.test(input.userMessage))
      const activeFocus = async () => {
        const session = await this.dependencies.conversation.findActiveSession(input.projectId)
        return session?.sessionId === input.sessionId && session.chapterSequence === chapterSequence ? session : undefined
      }
      let nextFocusSequence: number | undefined
      let publicationCompleted = false
      let focusDiscussionOnly = false
      const askAuthor = async (question: Omit<PendingSynopsisAuthorQuestion, "questionId" | "chapterSequence">, signal: AbortSignal) => {
        const activity = activeDiscussSends.get(input.projectId)?.activity
        activity?.pause()
        try {
          return await synopsisConversationStreamHub.waitForQuestionAnswer(input.projectId, input.workspaceRootRef, input.sessionId, {
            ...question, questionId: this.dependencies.createId(), chapterSequence: nextFocusSequence ?? chapterSequence,
          }, signal)
        } finally {
          if (!signal.aborted) activity?.resume()
        }
      }
      const publishAndAdvance: typeof publishDraft = publishDraft && (async (operation) => {
        const source = await activeFocus()
        if (!source) throw new SynopsisInvalidStateError("焦点章已变化，发布确认已失效。")
        const result = await publishDraft(operation)
        if (result.status !== "completed" || result.error !== undefined) return result
        publicationCompleted = true
        const handoff = await this.handoffPublishedFocus({ ...input, ...source })
        nextFocusSequence = handoff.nextFocusSequence
        if (nextFocusSequence !== undefined) {
          const focused = await this.dependencies.conversation.findActiveSession(input.projectId)
          if (focused?.sessionId === input.sessionId && focused.chapterSequence === nextFocusSequence) {
            synopsisConversationStreamHub.setFocusedSession(input.projectId, await this.withVolumeLifecycle(input.workspaceRootRef, focused), this.dependencies.now())
          }
        }
        return {
          ...result,
          summary: `${result.summary ?? "正文已入库。"} ${handoff.notice}`,
          ...(nextFocusSequence === undefined ? {} : { nextFocusSequence }),
        }
      })
      const listPublishableDrafts = async () => {
        const session = await activeFocus()
        if (!session) return []
        const volume = await this.readFocusedVolume(input.workspaceRootRef, session)
        if ((volume.lifecycle.phase !== "writing" && volume.lifecycle.phase !== "revision")
          || (volume.sceneChapter && volume.interview?.pendingQuestion !== undefined)
          || await this.dependencies.chapters.nextChapterSequence(input.projectId) < chapterSequence
          || !await this.hasCompleteFocusedPlanning(input.workspaceRootRef, session)) return []
        const draft = await this.findPublishableFocusDraft(input.projectId, chapterSequence)
        return draft ? [{ ...draft, heading: session.title }] : []
      }
      let publishDecision: SynopsisAuthorAnswer | undefined
      const { writeOutline: _outline, writeSynopsis: _synopsis, ...draftCallbacks } = composeCallbacks
      const callbacks = () => withChapterFiles(fullCompose ? composeCallbacks : {
        ...(draftOnly ? draftCallbacks : authorCallbacks), ...(canRequestPublication && publishAndAdvance ? { publishDraft: publishAndAdvance } : {}),
      }, draftOnly)
      const catalogText = () => synopsisToolCatalog(callbacks(), DISCUSS_ARCHIVE_NOTICE, true)
      // The shared writing guide also describes the legacy artifact and external script hosts.
      // Pi receives the current stage, book materials and its own native tool catalog instead.
      const brackets = piTurn.source === "author"
        ? await this.dependencies.prompts.loadUserMessageBrackets?.({ phase: "synopsis_discuss", workflow: "synopsis" })
        : undefined
      let catalogChanged = false, advisorySent = false, declined: string | undefined
      let sentCatalog = catalogText()
      let focusHeading = input.heading
      let focusChanged = false
      let focusKind = input.focusKind ?? "plot_synopsis"
      let focusedChapterIntent = input.chapterIntent
      const chapterFocus = () => ({
        chapterSequence, heading: focusHeading, kind: focusKind, locked: input.focusLocked === true,
        planningPaths, draftPath,
      })
      const focusMaterials = () => ({ ...chapterFocus(), synopsis: observedPlanning.synopsis, outline: observedPlanning.outline,
        committedBody, workingDraft: focusedDraftMarkdown })
      const switchFocus = async (target: number, signal: AbortSignal): Promise<Record<string, unknown>> => {
        const receipt = { name: "switch_focus", fromChapterSequence: chapterSequence, targetChapterSequence: target }
        const error = (code: string, message: string) => ({ ...receipt, status: "error", code, message })
        if (focusDiscussionOnly || publicationCompleted) return error("focus_switch_not_authorized", "本轮已进入仅讨论或已完成发布，不能再次切换焦点。")
        const source = await activeFocus()
        if (!source) return error("focus_changed", "当前焦点已被作者调整，不能用本轮旧焦点发起切换。")
        if (target === chapterSequence) return { ...receipt, status: "already_focused", focus: chapterFocus(), message: `当前已在第${target}章。` }
        const options = [
          { label: `切换焦点到第${target}章`, description: "载入目标章的材料，在本轮继续。" },
          { label: "仅讨论", description: "保留当前焦点，本轮只讨论。" },
        ]
        const answer = await askAuthor({ purpose: "focus_confirmation",
          question: `把创作焦点从第${chapterSequence}章切换到第${target}章？`, options }, signal)
        signal.throwIfAborted()
        if (answer.kind !== "option" || answer.optionIndex !== 0) {
          focusDiscussionOnly = true
          return { ...receipt, status: "focus_discussion", focus: chapterFocus(), answer,
            message: "作者未授权切章，本轮只讨论。请结合作者的回答继续。" }
        }
        let focused: SynopsisConversationSession
        try {
          const switched = await this.setFocus({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
            chapterSequence: target, focusKind: "plot_synopsis", signal }, source)
          focused = switched.session
        } catch (cause) {
          signal.throwIfAborted()
          if (cause instanceof FocusHandoffSkippedError || cause instanceof SynopsisInvalidStateError) {
            return error("focus_switch_blocked", cause.message)
          }
          throw cause
        }
        if (focused.chapterSequence !== target) return error("focus_changed", "作者已切换焦点，请以界面当前焦点为准。")
        synopsisConversationStreamHub.setFocusedSession(input.projectId, focused, this.dependencies.now())
        const root = input.workspaceRootRef
        const folder = extractVolumeFolderNameFromPath(focused.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
        const outlinePath = siblingPlanningMarkdownPath(focused.synopsisPath, "outline") ?? deriveOutlineMarkdownPath(target, focused.title, folder)
        const [synopsis, outline, body, draft, goals, freshCatalog] = await Promise.all([
          this.readMarkdownSnapshot(root, focused.synopsisPath), this.readMarkdownSnapshot(root, outlinePath),
          this.readFocusedCommittedBody(input.projectId, root, target), this.readFocusedLatestDraft(input.projectId, target),
          this.dependencies.goals.list(input.projectId),
          this.dependencies.catalog.createSnapshot({ projectId: input.projectId, workspaceRootRef: root,
            snapshotId: this.dependencies.createId(), generatedAtMs: this.dependencies.now() }),
        ])
        signal.throwIfAborted()
        const current = await this.dependencies.conversation.findActiveSession(input.projectId)
        if (current?.sessionId !== input.sessionId || current.chapterSequence !== target || current.synopsisPath !== focused.synopsisPath) {
          return error("focus_changed", "加载材料期间焦点已变化，请以界面当前焦点为准。")
        }
        const discardedChunks = draftChunkBuffer !== undefined || repair.current !== undefined
        delete repair.current
        chapterSequence = target
        focusHeading = focused.title
        focusKind = focused.focusKind ?? "plot_synopsis"
        planningPaths = { synopsis: focused.synopsisPath, outline: outlinePath }
        draftPath = `工作草稿/第${target}章.md`
        observedPlanning.synopsis = synopsis ?? ""
        observedPlanning.outline = outline ?? ""
        observedExists.synopsis = synopsis !== undefined
        observedExists.outline = outline !== undefined
        committedBody = body
        focusedDraftMarkdown = draft
        focusedChapterIntent = undefined
        draftChunkBuffer = undefined
        draftToolFailure = undefined
        latestToolDraft = undefined
        latestToolDraftUnchanged = false
        readEvidence = []
        catalog = freshCatalog
        catalogChanged = true
        focusChanged = true
        return { ...receipt, status: "focus_switched", answer, focus: focusMaterials(), volume: focused.volumeLifecycle,
          activeGoals: selectGoalsForChapterContext(goals.goals, target),
          chapterProgress: goals.progress.filter(item => item.chapterSequence === target && item.status !== "superseded"),
          message: `创作焦点已切到第${target}章。${discardedChunks ? "原焦点尚未保存的草稿分块已清空。" : ""}` }
      }
      const focusCheckPrompt = () => renderRuntimePrompt("discuss-tools", "author-focus-check", {
        focus: JSON.stringify(chapterFocus()),
      }, undefined, true)
      const activeDraft = authorTurn && focusedDraftMarkdown ? await this.readLatestEditableDraft(input.projectId, chapterSequence) : undefined
      const material = {
        ...(activeDraft && focusedDraftMarkdown === assembleChapterDocument(activeDraft.heading, activeDraft.body)
          ? { draftMetrics: { ...draftMetrics(activeDraft.body, input.presentation), draftLabel: activeDraft.label } } : {}),
        work: { title: currentWorkDisplayName, description: currentWorkDescription },
        focus: focusMaterials(),
        activeGoals: input.activeGoals, chapterProgress: input.chapterProgress, presentation: input.presentation,
        chapterIntent: input.chapterIntent,
        readEvidence: readEvidence.filter(item => item.ownerKind !== "workspace:presentation"
          || (!isWorkDescriptionRulePath(item.ownerId) && !isWritingDescriptionBaselinePath(item.ownerId)
            && !isProseStyleRulePath(item.ownerId))),
        volume: fullCompose ? input.volumePlanning : input.authorVolumeContext,
        ...(fullCompose ? { priorAuthorRequirements: input.startComposeRequirements ?? [], writeScope: input.writeScope,
          hookScheduleAudit: input.hookScheduleAudit } : {}),
        workspacePaths: catalog.entries.filter(entry => entry.entryKind === "file").map(entry => entry.relativePath),
      }
      const piResult = await runPiChapterTurn({ projectId: input.projectId, sessionId: input.sessionId, turnId: sendTurnId,
        binding, history: storedContext, now: this.dependencies.now,
        entry: piTurn.source === "author" ? { source: "author", text: input.userMessage, ...(brackets ? { brackets } : {}) }
          : { source: "host", instruction: "宿主操作：按构思阶段说明处理当前章。作者此前提出的要求见材料快照。" },
        ...(input.signal ? { signal: input.signal } : {}),
        ...(wallLimitMs === undefined ? {} : { deadlineAtMs }),
        ...(canSwitchFocus ? { switchFocus } : {}),
        ...(authorTurn ? { previewFile: async (requestedPath, signal) => {
          const path = normalizeWorkspacePath(requestedPath)
          if (path === draftPath) {
            const draft = await this.dependencies.revisions?.getDraftWorkspace({ projectId: input.projectId, chapterSequence })
            signal.throwIfAborted()
            if (!draft?.publishPath || draft.status === "retired" || draft.status === "completed") {
              throw new SynopsisInvalidStateError("本章没有可供预览的工作草稿。请核对当前章材料。")
            }
            return { path, revisionTaskId: draft.revisionTaskId }
          }
          // Validate against the current catalog (including files saved this turn). Preview is not a read receipt for editing.
          if ((!catalog.entries.some(entry => entry.entryKind === "file" && entry.relativePath === path)
            && !createdBookPaths.has(path) && path !== planningPaths?.synopsis && path !== planningPaths?.outline)
            || await this.readMarkdownSnapshot(input.workspaceRootRef, path) === undefined) {
            throw new SynopsisInvalidStateError("文件不在当前作品可展示的目录中或已不存在，请核对材料路径。")
          }
          return { path }
        } } : {}),
        ...(interactive ? { askAuthor: async (question, signal) => {
          const current = await this.dependencies.conversation.findActiveSession(input.projectId)
          if (current?.sessionId !== input.sessionId || current.chapterSequence !== (nextFocusSequence ?? chapterSequence)) {
            throw new SynopsisInvalidStateError("焦点章已变化，无法向作者提问。")
          }
          return askAuthor(question, signal)
        } } : {}),
        systemPrompt: [systemRules.text, phasePrompt.text, catalogText(), focusCheckPrompt(),
          ...(canRequestPublication ? [renderRuntimePrompt("discuss-tools", "author-publish-draft-guide", {}, undefined, true)] : []),
          ...(input.agentMode === "plan" ? ["当前是 Plan 只读模式；可以查阅和讨论，不能写入或发布。"] : [])].join("\n\n"),
        ...(selectedProse === undefined ? {} : {
          selectedProseStyleSystemPrompt: formatSelectedProseStyleSystemPrompt(selectedProse.ownerId, selectedProse.semanticText),
        }),
        workDescriptionSystemPrompt: () => formatWorkDescriptionSystemPrompt(workDescriptionRules),
        materials: `以下是本书当前材料快照，不是作者的新指令。\n${JSON.stringify(material)}`,
        available: name => name === "request_read" || isSynopsisToolAvailable(name, callbacks()),
        persist: messages => this.dependencies.conversation.appendDiscussContextMessages({ sessionId: input.sessionId,
          projectId: input.projectId, createdAtMs: this.dependencies.now(), messages }),
        ...(input.model.compressContext === undefined ? {} : { compaction: {
          compressContext: input.model.compressContext.bind(input.model),
          ...(memory ? { authorMemory: memory.fold } : {}),
          triggerRatio: settings?.execution.contextCompactionThresholdRatio ?? defaultProjectSettings.execution.contextCompactionThresholdRatio,
          targetRatio: settings?.execution.contextCompressionTargetRatio ?? defaultProjectSettings.execution.contextCompressionTargetRatio,
          foldNotice: DISCUSS_ARCHIVE_NOTICE,
          replace: async (replaceMessageIds, messages, signal) => {
            const ids = await this.dependencies.conversation.appendDiscussContextMessages({
              sessionId: input.sessionId, projectId: input.projectId, createdAtMs: this.dependencies.now(), messages, replaceMessageIds, signal,
            })
            await commitMemory(replaceMessageIds, signal)
            return ids
          },
          onUsage: recordCompressionUsage,
        } }),
        declined: () => declined,
        summarize: summarizeSynopsisToolRunResult,
        ...(compositionRevisions && input.agentMode !== "plan" ? { compositionStep: () => {
          if (!hasPlanningContent(observedPlanning.synopsis, true)) return "构思未完成，请调用工具完成梗概。"
          if (!hasPlanningContent(observedPlanning.outline, false)) return "请调用工具完成细纲，再写临时草稿。"
          if (!temporaryDraft || draftChunkBuffer || draftToolFailure) return `请继续写完临时草稿 ${draftPath}，不得只回复进度。${unfinishedDraftToolNote() ?? ""}`
          if (pendingCompositionReview?.verdict === "pass") return undefined
          if (pendingCompositionReview) return `双审退回，按意见核对梗概、细纲、临时稿并修改，随后重新双审。${rejectedMaterials.get(materialKey(pendingCompositionReview))}`
          return "临时草稿已就绪，立即核对设定集与治理图、审核 AI 味道并提交双审。请继续调用工具，不要等待作者确认。"
        } } : {}),
        nextNotice: rounds => {
          const notices: string[] = []
          if (catalogChanged) {
            const next = catalogText()
            if (next !== sentCatalog) { notices.push(next); sentCatalog = next }
            catalogChanged = false
          }
          if (focusChanged && !publicationCompleted) {
            notices.push(`本章焦点资料已更新。\n${focusCheckPrompt()}`)
            focusChanged = false
          }
          if (!advisorySent && rounds + (input.callAdvisory?.initialCalls ?? 0) >= advisoryThreshold) {
            notices.push(renderRuntimePrompt("discuss-repairs", "call-advisory", { threshold: advisoryThreshold })); advisorySent = true
          }
          return notices.join("\n\n") || undefined
        },
        onUsage: async message => {
          const usage = message.usage, inputTokens = usage.input + usage.cacheRead + usage.cacheWrite
          synopsisConversationStreamHub.addUsage(input.projectId, { inputTokens, outputTokens: usage.output, model: message.model,
            ...(usage.cost.totalFromProvider === true && Number.isFinite(usage.cost.total) && usage.cost.total >= 0
              ? { providerUsd: usage.cost.total } : {}),
            cacheHitInputTokens: usage.cacheRead, cacheMissInputTokens: usage.input + usage.cacheWrite,
            ...(inputTokens > 0 ? { lastRequestInputTokens: inputTokens } : {}) }, this.dependencies.now())
          latestBudgetAdvisory = recordSynopsisModelCall(input.projectId, advisoryThreshold) ?? latestBudgetAdvisory
          // Pi awaits this event before dispatching tools or starting the next provider request.
          const total = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
          if (total) await this.dependencies.conversation.saveDiscussUsage({ projectId: input.projectId, usage: total, updatedAtMs: this.dependencies.now() })
        },
        invoke: async (name, args, signal, round) => {
          if (name === "request_read") {
            const reads = authorReadRequests(args, this.dependencies.createId, settings?.retrieval.maxCandidates ?? defaultProjectSettings.retrieval.maxCandidates)
            const found = await performReads.call(this, reads, round)
            signal.throwIfAborted()
            return { name, status: found.length ? "read_completed" : "no_new_evidence", readEvidence: found }
          }
          const request = { name, ...parseDiscussNativeToolCall(name, JSON.stringify(args)) }
          const targetsChapter = ["write_synopsis", "write_outline", "write_draft", "edit_draft", "rename_chapter", "restage_chapter", "chapter_workflow"].includes(name)
            || ((name === "write_file" || name === "edit_file") && callbacks().chapterFiles?.some(file => file.path === parseToolFilePath(request.arguments)) === true)
          const staleChapterWrite = { name, status: "error", code: "chapter_write_scope_ended", chapterSequence,
            message: "本轮绑定的章节写入范围已失效。请以发布回执或当前焦点为准，等待作者下一条消息后再写入章节材料。" }
          if (request.action === "invoke" && focusDiscussionOnly && (targetsChapter || ["write_file", "edit_file", "publish_draft", "character_update", "memory_write", "original_work_download", "todo_write", "bash"].includes(name))) {
            return { name, status: "error", code: "focus_discussion_only", chapterSequence, message: "作者已选择仅讨论，本轮未授权改写或发布。" }
          }
          if (request.action === "invoke" && (targetsChapter || name === "publish_draft") && (publicationCompleted || !await activeFocus())) return staleChapterWrite
          // Chapters may only be written once the volume itself has entered「开始编撰」(or revision).
          // Volume-level material (设定集/暂存区/参考文件 and volume plan) stays writable so the
          // model can finish preparing the volume and then write chapters on a later turn.
          const volumePhase = input.authorVolumeContext?.phase
          if (request.action === "invoke" && targetsChapter && authorTurn && volumePhase !== undefined
            && volumePhase !== "writing" && volumePhase !== "revision") {
            const phaseLabel = VOLUME_LIFECYCLE_LABELS[volumePhase]
            const missing = input.authorVolumeContext?.missingPlanning ?? []
            return { name, status: "error", code: "volume_chapter_writing_not_open", chapterSequence,
              message: `当前卷处于「${phaseLabel}」阶段，尚未进入「开始编撰」，不能写入章节的梗概、细纲或草稿。这不是作者拒绝，而是卷阶段门禁：请先用卷级材料工具完成卷的准备（人物、设定、主线与支线、卷梗概、卷大纲与章节规划${missing.length ? `；当前仍缺：${missing.join("、")}` : ""}），把本卷推进到「开始编撰」阶段后，再落入章节。本次未写入任何章节文件，不必改用其他章节工具重试。` }
          }
          const visible = await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)
          if (name === "publish_draft" && request.action === "invoke" && publishDecision !== undefined) {
            return { name, status: "error", code: "publication_already_decided", message: "作者已回答本轮发布确认。请依据回执回复，不要重复发起发布。" }
          }
          const result = await executeSynopsisTool({ request, callbacks: callbacks(), allowPublish: canRequestPublication, nativeAuthorTurn: true,
            visibleMessages: authorToolReceipts(visible, sendTurnId), contextSequenceBeforeTurn,
            listDrafts: name === "publish_draft" && canRequestPublication ? listPublishableDrafts : listToolDrafts,
            ...(canRequestPublication ? { confirmPublish: async (draft) => {
              if (!await activeFocus()) throw new SynopsisInvalidStateError("焦点章已变化，发布确认已失效。")
              const answer = await askAuthor({
                purpose: "publish_confirmation",
                question: `将第${chapterSequence}章《${draft.heading}》的草稿 ${draft.draftLabel} 发布为正式正文？`,
                options: [
                  { label: "发布正文", description: "审核此版本，审核通过后进入设定抽取、事件记录和正文入库。" },
                  { label: "仅讨论", description: "保留草稿，继续讨论这一版。" },
                ],
              }, signal)
              publishDecision = answer
              return answer
            } } : {}),
            context: { projectId: input.projectId, sessionId: input.sessionId, workspaceRootRef: input.workspaceRootRef,
              chapterSequence, model: input.model, signal,
              ...(wallLimitMs === undefined ? {} : { deadlineMs: Math.max(1, deadlineAtMs - this.dependencies.now()) }),
              ...(focusedChapterIntent ? { chapterIntent: focusedChapterIntent } : {}), ...(input.presentation ? { presentation: input.presentation } : {}) },
            authorizeInvoke: async operation => {
              if (input.agentMode === "plan") return false
              const targetPath = operation.name === "write_file" || operation.name === "edit_file"
                ? parseToolFilePath(operation.arguments) : undefined
              const settingsWrite = operation.name === "character_update"
                || (targetPath !== undefined && authorBookMarkdownDirectory(targetPath)?.path === "设定集")
              const confirmSettings = settingsWrite && input.writePermissionMode === "settings_write_confirm"
              const stage = operation.name === "restage_chapter" || confirmSettings
              const confirm = confirmSettings ? input.confirmSettingsWrite ?? input.confirmStage
                : stage ? input.confirmStage : input.confirmWrite
              if (!confirm) return !stage
              const approved = await confirm(`执行工具 ${operation.name}：${operation.arguments ?? "{}"}`, signal)
              signal.throwIfAborted()
              if (!approved) declined = `作者已取消 ${operation.name}，未执行该操作，后续调用已停止。`
              if (approved && targetsChapter && !await activeFocus()) return false
              return approved
            },
          })
          if (compositionRevisions && input.agentMode !== "plan") {
            if (name === "composition_review" && result.status === "described" && !reviewRulesDelivered) {
              const rules = await Promise.all(["setting-logic-review", "draft-style-review"].map(async skillId => {
                const skill = await this.dependencies.prompts.loadSkill(skillId)
                return { skillId, text: skill.text }
              }))
              signal.throwIfAborted()
              reviewRulesDelivered = true
              const continuityEvidence = await this.dependencies.continuityEvidence?.(chapterSequence)
              return { ...result, reviewRules: rules, ...(continuityEvidence ? { continuityEvidence } : {}) }
            }
          }
          acceptToolDraft(result)
          const targetsDraft = name === "write_draft" || name === "edit_draft"
            || ((name === "edit_file" || name === "write_file") && parseToolFilePath(request.arguments) === draftPath)
          if (targetsDraft && request.action === "invoke") {
            if (result.status === "error") draftToolFailure = String(result.message ?? "草稿未保存。")
            else if (result.status === "draft_written" || result.status === "draft_created" || result.status === "draft_edited") {
              draftToolFailure = undefined; draftChunkBuffer = undefined
            }
          }
          if (result.status === "chapter_renamed" || result.status === "restaged") {
            const updated = await this.dependencies.conversation.findSession(input.sessionId)
            if (updated) {
              const outline = siblingPlanningMarkdownPath(updated.synopsisPath, "outline")
              focusChanged ||= focusHeading !== updated.title
                || (outline !== undefined && planningPaths?.synopsis !== updated.synopsisPath)
              focusHeading = updated.title
              if (outline) planningPaths = { synopsis: updated.synopsisPath, outline }
              await this.syncProceedProgressFromMaterials({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, session: updated })
            }
          }
          if (["chapter_renamed", "restaged", "file_written", "file_edited", "reference_imported", "character_updated", "synopsis_written", "outline_written", "memory_written"].includes(String(result.status))) {
            catalog = await this.dependencies.catalog.createSnapshot({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
              snapshotId: this.dependencies.createId(), generatedAtMs: this.dependencies.now() }); catalogChanged = true
          }
          if (authorTurn && result.result && typeof result.result === "object") {
            const { body, markdown, ...meta } = result.result as Record<string, unknown>
            if (typeof body === "string" && ["draft_written", "draft_created", "draft_edited"].includes(String(result.status)) && meta.draftVersionId) {
              delete repair.current
              return { ...result, result: { ...meta, saved: true, ...draftMetrics(body, input.presentation) } }
            }
            if (typeof markdown === "string" && meta.persisted === true && ["synopsis_written", "outline_written"].includes(String(result.status))) {
              return { ...result, result: meta }
            }
          }
          return result
        },
      })
      const unfinished = unfinishedDraftToolNote()
      const { content } = piResult
      let reviewNotice: string | undefined
      if (compositionRevisions !== undefined && input.agentMode !== "plan") {
        const parsed = compositionReviewCandidateSchema.safeParse(pendingCompositionReview)
        const finalReview = parsed.success ? parsed.data : undefined
        if (declined || unfinished) {
          reviewNotice = "本轮构思未完成，临时稿未保存为草稿版本。"
        } else if (finalReview === undefined || !piResult.compositionComplete) {
          reviewNotice = "本轮未完成有效双审，未保存草稿版本。"
        } else if (finalReview.verdict !== "pass") {
          reviewNotice = "本轮双审未通过，未保存草稿版本。"
        } else {
          try {
            const draft = await validateCompositionMaterials(finalReview, input.signal)
            assertDiscussDraftLength(chapterSequence, draft.body, input.presentation)
            synopsisConversationStreamHub.resumeHostWork(input.projectId, this.dependencies.now())
            const stored = await compositionRevisions.startForChapterSequence({
              projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, chapterSequence,
              heading: draft.heading, body: draft.body, source: "agent", messageId: this.dependencies.createId(),
              workingDraftOnly: true, reuseUnchanged: true,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
              ...(planningPaths === undefined ? {} : { volumeFolderName: extractVolumeFolderNameFromPath(planningPaths.synopsis) ?? DEFAULT_VOLUME_FOLDER_NAME }),
              composition: {
                base: compositionBase,
                validate: async () => { await validateCompositionMaterials(finalReview, input.signal) },
                reviewEvidence: version => JSON.stringify({ ...finalReview, draftVersionId: version.versionId,
                  chapterSequence, recordedAtMs: this.dependencies.now() }),
              },
            })
            const revision = await compositionRevisions.readRevision(stored.revisionTaskId)
            latestToolDraft = { revisionTaskId: stored.revisionTaskId, chapterId: revision.chapterId,
              draftVersionId: stored.versionId, draftLabel: stored.label, heading: stored.heading, body: stored.body }
            latestToolDraftUnchanged = stored.unchanged === true
            compositionReviewRecorded = { ...finalReview, draftVersionId: stored.versionId }
            reviewNotice = stored.unchanged ? `双审通过，复用草稿 ${stored.label}，构思结束。`
              : `双审通过，已保存草稿 ${stored.label}，构思结束。`
          } catch (error) {
            input.signal?.throwIfAborted()
            if (!(error instanceof SynopsisInvalidStateError || error instanceof RevisionInvalidStateError
              || error instanceof RevisionConflictError || error instanceof DiscussDraftLengthError)) throw error
            reviewNotice = `构思未定版：${error.message}`
          }
        }
      }
      return respondFromHost({ content: [content.trimEnd(), unfinished, reviewNotice].filter(Boolean).join("\n\n"),
        ...(compositionReviewRecorded === undefined ? {} : { compositionReview: compositionReviewRecorded }),
        ...(fullCompose ? { flushedPlanning } : {}), ...draftReceipt(),
        ...(latestToolDraft === undefined ? {} : { appendedDraftChapterSequence: chapterSequence }) })
    }
    // Only structured host workflows resume legacy retry gates or enter the phase loop below.
    const describeRetryStep = describeRequiredRetryStep(storedContext, DESCRIBE_REQUIRED_MESSAGE)
    if (describeRetryStep !== undefined) await recordStepOutcome(describeRetryStep)
    const stuckTodoStep = describeRequiredRetryStep(storedContext, DISCUSS_TODO_REQUIRED_HINT)
    if (stuckTodoStep !== undefined) await recordStepOutcome(stuckTodoStep)
    if (originalWorkContext) {
      runtimeLog("info", "synopsis-conversation", "original_work_reference.capability", {
        projectId: input.projectId,
        sessionId: input.sessionId,
        webResearch: this.dependencies.webResearch !== undefined,
        archiveSearch: toolCallbacks.searchOriginalWork !== undefined,
        archiveDownload: toolCallbacks.downloadOriginalWork !== undefined,
      })
    }

    for (;;) {
      input.signal?.throwIfAborted()
      if (isSynopsisSendCancelled(input.projectId)) throw new SynopsisSendCancelledError()
      if (this.dependencies.now() >= deadlineAtMs) {
        throw new SynopsisInvalidStateError(
          "梗概讨论超时：检索与模型调用未在截止前完成（可在 项目设置 › 执行 › 讨论最长运行时间 调整，0 为无上限）",
        )
      }
      // Model-call budget is advisory only: reaching it injects a reminder and keeps the
      // loop running. This is not an author refusal and not a forced stop. The model is
      // expected to review its materials and tool receipts, then either deliver or correct
      // its approach. Real stopping conditions stay intact: wall-clock deadline above,
      // cancellation/abort above and at call sites, permission gates, and the optional
      // UI「空转停跑保护」for content-free idle loops.
      if (hasExplicitCallLimit && attempt > maxModelCalls + maxRetrievalRounds + 8 && !attemptAdvisoryIssued) {
        attemptAdvisoryIssued = true
        repairHints.push(renderRuntimePrompt("discuss-repairs", "call-advisory", {
          threshold: maxModelCalls + maxRetrievalRounds + 8,
        }))
      }
      if (remainingCalls <= 0) {
        if (!budgetAdvisoryIssued) {
          budgetAdvisoryIssued = true
          repairHints.push(renderRuntimePrompt("discuss-repairs", "call-advisory", { threshold: maxModelCalls }))
        }
        // createAssistBudget floors at one call; keep the counter positive so downstream
        // `remainingCalls > 0` evidence/repair branches still work on the continued loop.
        remainingCalls = 1
      }
      const synopsisMarkdown = independentMaterials ? currentSynopsisMarkdown() : input.synopsisMarkdown
      const outlineMarkdown = independentMaterials ? currentOutlineMarkdown() : input.outlineMarkdown
      const synopsisReady = hasPlanningContent(synopsisMarkdown, true)
      const outlineReady = hasPlanningContent(outlineMarkdown, false)
      const request = phaseRequestEnvelopeSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        envelopeId: this.dependencies.createId(),
        projectId: input.projectId,
        taskId: input.sessionId,
        turnId: sendTurnId,
        contextId,
        scopeId: input.sessionId,
        phase: "synopsis_discuss",
        protocolVersion: PROTOCOL_VERSION,
        promptRef: phasePrompt.ref,
        promptDigest: phasePrompt.digest,
        contextViewRef: `synopsis-discuss:${input.sessionId}:${String(attempt)}`,
        committedReadIds: readEvidence.map((item) => item.readId),
        visiblePendingIds: [],
        remainingBudget: createAssistBudget(remainingCalls, deadlineAtMs),
        input: {
          workflow: "synopsis",
          userInput: input.userMessage,
          chapterSequence: input.chapterSequence,
          allowWorkspaceChapterReads: true,
          sourceUnitIds: [],
          phaseRunIds: [],
          readEvidence,
          retrievalGaps,
          workspaceCatalog: catalog,
          ...(settings === undefined ? {} : { projectSettings: settings }),
          ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
          ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
          artifacts: {},
          synopsisDiscuss: {
            heading: input.heading,
            chapterSequence: input.chapterSequence,
            synopsisMarkdown,
            outlineMarkdown,
            ...(input.chapterBodyMarkdown === undefined ? {} : { chapterBodyMarkdown: input.chapterBodyMarkdown }),
            ...(focusedDraftMarkdown === undefined ? {} : { latestDraftMarkdown: focusedDraftMarkdown }),
            ...(input.focusKind === undefined ? {} : { focusKind: input.focusKind }),
            ...(input.focusLocked === true ? { focusLocked: true } : {}),
            ...(pendingWrites?.outlineBody !== undefined && independentMaterials ? { outlineDigest: digest(outlineMarkdown) }
              : input.outlineDigest === undefined ? {} : { outlineDigest: input.outlineDigest }),
            userEditedSinceAgent: input.userEditedSinceAgent,
            userEditedOutlineSinceAgent: input.userEditedOutlineSinceAgent,
            synopsisReady,
            outlineReady,
            synopsisConfirmed: input.synopsisConfirmed === true,
            ...(input.workStyleGate === undefined ? {} : { workStyleGate: input.workStyleGate }),
            ...(input.volumePlanning === undefined ? {} : { volumePlanning: input.volumePlanning }),
            ...(input.creativeSetup === undefined ? {} : { creativeSetup: input.creativeSetup }),
            batchAutomation: input.batchAutomation === true,
            batchProceed: input.batchProceed === true,
            ...(currentWorkDisplayName === undefined ? {} : { currentWorkDisplayName }),
            ...(currentWorkDescription === undefined ? {} : { currentWorkDescription }),
            activeGoals: input.activeGoals.map((goal) => ({
              goalId: goal.goalId,
              content: goal.content,
              lifecycle: goal.lifecycle,
              narrativeKind: goal.narrativeKind,
              scale: goal.scale,
              ...(goal.plantChapterSequence === undefined
                ? {}
                : { plantChapterSequence: goal.plantChapterSequence }),
              ...(goal.payoffChapterSequence === undefined
                ? {}
                : { payoffChapterSequence: goal.payoffChapterSequence }),
            })),
            chapterProgress: input.chapterProgress.map((item) => ({
              goalId: item.goalId,
              chapterSequence: item.chapterSequence,
              summary: item.summary,
              status: item.status,
            })),
            hookScheduleAudit: input.hookScheduleAudit,
            discussTrigger,
            ...(titleAlignmentIssue === undefined ? {} : { titleAlignmentIssue }),
            ...(turnMonitor === undefined ? {} : { turnMonitor }),
          },
        },
      })
      storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
      const currentTodos = synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos
      const hasCurrentTodos = discussTurnHasTodos(currentTodos)
      const currentTodosSettled = hasCurrentTodos && discussTodosAreSettled(currentTodos)
      const materialStatus = independentMaterials ? [
        "【当前章节材料】以本条状态、最近一次成功回执和当前文件为准。授权范围仅表示可以修改，已满足作者要求的材料直接复用。",
        `梗概：${pendingWrites?.synopsisBody !== undefined ? "本轮修改已接收暂存" : synopsisReady ? "有现稿" : "无有效材料"}。`,
        `细纲：${pendingWrites?.outlineBody !== undefined ? "本轮修改已接收暂存" : outlineReady ? "有现稿" : "无有效材料"}。`,
        `草稿：${latestToolDraft !== undefined ? `当前工作稿 ${latestToolDraft.draftLabel}` : focusedDraftMarkdown?.trim() ? "有现稿" : "无工作稿"}。`,
        ...(draftChunkBuffer === undefined ? [] : [`另有未保存的草稿分块，下一块序号 ${String(draftChunkBuffer.nextIndex)}；读取草稿路径返回已保存版本。`]),
        fullCompose
          ? "三份材料符合作者要求且一致时，用最终回复交接独立审核。只有发现具体未达要求或冲突时才继续修改。"
          : "授权改动已完成时直接简短汇报。待办与其他阶段不影响本轮收尾。",
      ].join("\n") : undefined
      const activeRepairHints = repairHints.filter((hint) => (
        !(hasCurrentTodos && hint === DISCUSS_TODO_REQUIRED_HINT)
        && !(currentTodosSettled && hint === DISCUSS_TODO_INCOMPLETE_HINT)
      ))
      if (pendingWrites !== undefined && !focusedMaterialTurn) {
        activeRepairHints.push(renderRuntimePrompt("discuss-repairs", "held-proposals"))
      }
      const visibleToolCallbacks = withChapterFiles(toolCallbacks)
      const contextWindowTokens = input.model.info?.contextWindowTokens ?? 64_000
      const triggerRatio = settings?.execution.contextCompactionThresholdRatio
        ?? defaultProjectSettings.execution.contextCompactionThresholdRatio
      const targetRatio = settings?.execution.contextCompressionTargetRatio
        ?? defaultProjectSettings.execution.contextCompressionTargetRatio
      const foldsApplied = storedContext.filter((message) => (
        message.kind === "phase_instruction"
        && message.content?.includes(`"protocol":"${CONTEXT_FOLD_SUMMARY_PROTOCOL}"`) === true
      )).length
      const visibleContext = toVisibleDiscussContextMessages(storedContext)
      const fixedRules = visibleContext.find((message) => message.kind === "system_rules" && message.content === systemRules.text)
      const activeHistory = visibleContext.filter((message) => {
        if (message.kind === "system_rules") return false
        const text = message.content.trimStart()
        if (message.kind === "phase_instruction" && text.startsWith("【本轮讨论输出协议】")) return false
        if (focusedMaterialTurn && message.kind === "phase_instruction") {
          if (message.role === "system"
            && /^\{"protocol":"discuss-gate-v1","gate":"todo_(?:required|incomplete)"/u.test(text)) return false
        }
        if (message.kind !== "phase_instruction" || message.role !== "system") return true
        // The current phase prompt carries the effective stage document.
        if (message.content === basePhasePrompt.text
          || /^---\s*\ntitle: (?:构思阶段|新章节阶段|梗概阶段|草稿阶段)\s*\n---/u.test(text)) return false
        if (text.startsWith("【skill-pack:synopsis_discuss】")) return false
        if (text.startsWith("【prompt-pack:synopsis_discuss】")) return text === defaultPromptPack?.text
        if (isLegacyDiscussWritingPrompt(text)) return false
        // Keep successful skill receipts for audit, but keep their full text in the invoking turn only.
        if (isDiscussSkillReceipt(text)) return message.sequence > contextSequenceBeforeTurn
        return true
      })
      const contextMessages = [
        fixedRules ?? {
          messageId: this.dependencies.createId(),
          sequence: 0,
          role: "system" as const,
          kind: "system_rules" as const,
          content: systemRules.text,
        },
        ...activeHistory,
        {
          messageId: this.dependencies.createId(),
          sequence: storedContext.length,
          role: "user" as const,
          kind: "phase_instruction" as const,
          content: buildContextBudgetContent({
            contextTokens: lastRequestInputTokens
              ?? storedContext.reduce((sum, message) => sum + (message.tokenEstimate ?? 0), 0),
            contextWindowTokens,
            triggerRatio,
            targetRatio,
            foldsApplied,
          }),
        },
        ...(workStyleText ? [] : [{
          messageId: this.dependencies.createId(),
          sequence: storedContext.length,
          role: "system" as const,
          kind: "phase_instruction" as const,
          content: synopsisToolCatalog(visibleToolCallbacks, foldsApplied > 0 ? DISCUSS_ARCHIVE_NOTICE : undefined),
        }]),
        ...archiveResults,
        ...(!hasExplicitCallLimit && turnModelCalls >= advisoryThreshold ? [{
          messageId: this.dependencies.createId(),
          sequence: storedContext.length,
          role: "system" as const,
          kind: "phase_instruction" as const,
          content: renderRuntimePrompt("discuss-repairs", "call-advisory", { threshold: advisoryThreshold }),
        }] : []),
        ...(input.startComposeRequirements === undefined || input.startComposeRequirements.length === 0
          ? []
          : [{
              messageId: this.dependencies.createId(),
              sequence: storedContext.length,
              role: "system" as const,
              kind: "phase_instruction" as const,
              content: [
                "【开始构思前的本章要求】",
                "用户在点「开始构思」前讨论的本章要求（按时间顺序，作为本轮构思依据）：",
                ...input.startComposeRequirements.map((text, index) => `${String(index + 1)}. ${text}`),
              ].join("\n"),
            }]),
        ...(input.writeScope === undefined ? [] : [{
          messageId: this.dependencies.createId(),
          sequence: storedContext.length,
          role: "system" as const,
          kind: "phase_instruction" as const,
          content: independentMaterials
            ? `【本轮写入权限】${JSON.stringify(input.writeScope)}。章节文件以本轮路径目录为准。权限不是交付清单。`
            : discussionOnlyScope
              ? renderRuntimePrompt("discuss-messages", "discussion-only-scope")
              : renderRuntimePrompt("discuss-messages", "write-scope", { writeScope: JSON.stringify(input.writeScope) }),
        }]),
        ...(materialStatus === undefined ? [] : [{
          messageId: this.dependencies.createId(),
          sequence: storedContext.length,
          role: "system" as const,
          kind: "phase_instruction" as const,
          content: materialStatus,
        }]),
        ...(carriedTodoNotice === undefined || currentTodosSettled
          ? []
          : [{
              messageId: this.dependencies.createId(),
              sequence: storedContext.length,
              role: "system" as const,
              kind: "phase_instruction" as const,
              content: carriedTodoNotice,
            }]),
        ...(attempt > 0 || readEvidence.length > 0
          ? [{
              messageId: this.dependencies.createId(),
              sequence: storedContext.length,
              role: "system" as const,
              kind: "phase_instruction" as const,
              content: [
                ...(independentMaterials ? [] : [renderRuntimePrompt("discuss-messages", "react-reminder", { evidenceCount: readEvidence.length })]),
                ...activeRepairHints.slice(-2),
                ...(!focusedMaterialTurn && currentTodosSettled
                  ? [renderRuntimePrompt("discuss-messages", "todo-settled")]
                  : []),
              ].join("\n"),
            }]
          : []),
      ]
      let streamedReasoning = ""
      let beforeStream: { thinking: string; content: string } | undefined
      const thinkingRound = attempt + 1
      let compactedEstimate: number | undefined
      let firstVolumeCandidate: string | undefined
      let execution
      const recordModelUsage = async (usage: PhaseModelUsage) => {
        const calls = Math.max(1, usage.modelCalls ?? 1)
        turnModelCalls += calls
        if (hasExplicitCallLimit) remainingCalls = Math.max(0, remainingCalls - calls)
        const measuredContextTokens = contextTokensAfterProviderUsage(
          compactedEstimate ?? sendCompactedEstimate, usage.lastRequestInputTokens,
        )
        if (measuredContextTokens !== undefined) lastRequestInputTokens = measuredContextTokens
        const { inputTokens, outputTokens, cacheHitInputTokens, cacheMissInputTokens } = usage
        synopsisConversationStreamHub.addUsage(input.projectId, {
          inputTokens, outputTokens, modelCalls: calls,
          ...(usage.model ? { model: usage.model } : {}),
          ...(cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens }),
          ...(cacheMissInputTokens === undefined ? {} : { cacheMissInputTokens }),
          ...(measuredContextTokens === undefined ? {} : { lastRequestInputTokens: measuredContextTokens }),
        }, this.dependencies.now())
        const cumulativeUsage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
        if (cumulativeUsage !== undefined) {
          await this.dependencies.conversation.saveDiscussUsage({
            projectId: input.projectId, usage: cumulativeUsage, updatedAtMs: this.dependencies.now(),
          })
        }
        latestBudgetAdvisory = recordSynopsisModelCall(input.projectId, advisoryThreshold) ?? latestBudgetAdvisory
      }
      try {
        const composeIntent = scopedComposeIntent(input.writeScope)
          ?? (input.writeScope !== undefined && Object.keys(input.writeScope).length === 0 ? {} : undefined)
        execution = await executeWithContextCompaction({
          model: input.model,
          onCompressionUsage: recordCompressionUsage,
          onOverflow: error => {
            const usage = discussFailedModelUsage(error)
            if (usage) synopsisConversationStreamHub.addUsage(input.projectId, usage, this.dependencies.now())
          },
          ...(memory ? { authorMemory: memory.fold } : {}),
          request,
          ...(lastRequestInputTokens === undefined ? {} : { lastRequestInputTokens }),
          triggerRatio: settings?.execution.contextCompactionThresholdRatio
            ?? defaultProjectSettings.execution.contextCompactionThresholdRatio,
          targetRatio: settings?.execution.contextCompressionTargetRatio
            ?? defaultProjectSettings.execution.contextCompressionTargetRatio,
          ...(toolCallbacks.readConversationArchive === undefined ? {} : { foldNotice: DISCUSS_ARCHIVE_NOTICE }),
          onReadyToCall: () => {
            synopsisConversationStreamHub.beginThinkingRound(input.projectId, thinkingRound, this.dependencies.now())
          },
          onCompacting: (active) => {
            synopsisConversationStreamHub.setCompacting(input.projectId, active, this.dependencies.now())
          },
          onCompacted: async (event) => {
            if (isSynopsisSendCancelled(input.projectId)) throw new SynopsisSendCancelledError()
            const hiddenIds = new Set(event.hiddenMessageIds)
            archiveResults = archiveResults.filter((message) => !hiddenIds.has(message.messageId))
            await this.dependencies.conversation.hideDiscussContextMessages(input.sessionId, event.hiddenMessageIds, this.dependencies.now())
            if (event.foldMessages.length > 0) {
              // Compaction may fold an empty shell message; the context schema rejects empty content.
              const foldMessages = event.foldMessages.filter((message) => message.content.trim().length > 0)
              if (foldMessages.length > 0) {
                await this.dependencies.conversation.appendDiscussContextMessages({
                  sessionId: input.sessionId,
                  projectId: input.projectId,
                  createdAtMs: this.dependencies.now(),
                  messages: foldMessages.map((message) => ({
                    role: message.role,
                    kind: message.kind,
                    content: message.content,
                  })),
                })
              }
            }
            storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
            await commitMemory(event.hiddenMessageIds, input.signal)
            if (event.estimatedInputTokens !== undefined) {
              compactedEstimate = event.estimatedInputTokens
              sendCompactedEstimate = event.estimatedInputTokens
              lastRequestInputTokens = event.estimatedInputTokens
              synopsisConversationStreamHub.addUsage(input.projectId, {
                lastRequestInputTokens: event.estimatedInputTokens,
              }, this.dependencies.now())
            }
            runtimeLog("info", "synopsis-conversation", "context.compaction.applied", {
              projectId: input.projectId,
              sessionId: input.sessionId,
              reason: event.reason,
              hiddenMessageCount: event.hiddenMessageIds.length,
              foldMessageCount: event.foldMessages.length,
              estimatedInputTokens: event.estimatedInputTokens,
              remainingMessageCount: event.remainingMessageCount,
            })
          },
          createMessageId: () => this.dependencies.createId(),
          options: {
            authorMessage,
            includeProseRules: draftSkillLoaded,
            discussToolNames: workStyleText ? [] : DISCUSS_PROVIDER_TOOL_NAMES.filter((name) => name === "request_read"
              || isSynopsisToolAvailable(name, visibleToolCallbacks)),
            phasePrompt: (() => {
               const textToolFormat = [
                 "读取资料只使用接口提供的原生函数 request_read（直接传入 reads 数组参数对象 {\"reads\":[...]}，不加 action）；不在正文里输出 <tool-request> 或 <request_read> 来读取。已有资料足够则直接推进。",
                 "需要非读取工具时，可以另起一个 <tool-request> 文本块。每个字段占一行，字段名后用半角冒号；name 和 action 的值不加引号，invoke 时 arguments 使用单行 JSON。以下仅为非读取工具格式示例，工具名和参数以本轮任务为准：",
                 "<tool-request>",
                 "name: write_synopsis",
                 "action: invoke",
                 'arguments: {"markdown":"# 章梗概\\n正文"}',
                 "</tool-request>",
               ].join("\n")
               if (input.volumeBoundary !== undefined) {
                 const action = input.volumeBoundary
                 const instruction = action === "start" ? "开始当前卷，下一轮进入创作设定。"
                   : action === "end" ? "本卷已写满，请主动标记卷末以开启下一卷。"
                   : "根据本轮用户请求判断是否要修订已结卷内容，确实要修改时才标记。"
                 const text = `【${VOLUME_BOUNDARY_LABEL[action]}门禁】${instruction} 完成讨论后，若需转换阶段，独立一行输出 ${volumeBoundaryMarker(action)}。宿主负责处理确认。\n\n${textToolFormat}\n\n${phasePrompt.text}`
                 return { ...phasePrompt, text, digest: digest(text) }
               }
              if (input.refreshChoicesOnly) {
                const text = `${input.userMessage}\n\n提供至少两个互不重复的新选项，用 <creative-choices> 和 </creative-choices> 包住，每项单独一行，以 - 开头。可在块外简短说明，只刷新选项。`
                return { ...phasePrompt, text, digest: digest(text) }
              }
              if (creativeSetupText) {
                const text = `【创作设定访谈输出格式】\ncollecting 状态先用一两句自然语言说明当前要确认的问题、推荐理由或选项差异，空一行后再用 <creative-choices> 和 </creative-choices> 包住两个或以上互不重复的选项，每项单独一行且以 - 开头。\n主角 awaiting_write 状态可以补充人物字段，只把字段名与值的 JSON 放在 <creative-character-json> 和 </creative-character-json> 之间；字段名任意但必须符合人物字段 schema。\n卷 awaiting_write 状态用普通文本简短确认。不要输出 JSON 响应封套或三段构思标签。\n\n${phasePrompt.text.replace(/^输出 JSON：顶层含[^\n]*\n?/mu, "").trimEnd()}`
                return { ...phasePrompt, text, digest: digest(text) }
              }
              if (workStyleText) {
                const text = phasePrompt.text.replace(/^输出 JSON：顶层含[^\n]*\n?/mu, "").trimEnd()
                return { ...phasePrompt, text, digest: digest(text) }
              }
              if (input.discussTrigger === "turn_handoff") {
                const text = `${input.userMessage}\n\n用普通文本给出交接分析。可用 <handoff-outline> 和 </handoff-outline> 提交卷大纲 Markdown。不要返回 JSON 封套。`
                return { ...phasePrompt, text, digest: digest(text) }
              }
              if (firstVolumeText) {
                  const guidance = phasePrompt.text.replace(/^输出 JSON：顶层含[^\n]*\n?/mu, "")
                  const planInstruction = firstVolumeRepair() ?? "按顺序输出 <compose-volume-synopsis>、<compose-volume-outline>、<compose-volume-meta>。卷梗概与卷大纲是两份独立 Markdown。作者贴入的长文作为素材，除非作者明确要求逐字保存，否则提炼成卷级梗概，避免复述整份素材。"
                  const text = `${guidance}\n\n卷级首次写入使用纯文本。${planInstruction} 每个开闭标签独占一行。卷目标块依次填写 targetChapterCount: 正整数 和 targetWordCount: 正整数。写作设置 creationDeskSettings 用 <writing-settings> 独立块，每行一个键值（key: value），只允许以下键名，禁止自造或改写字段名：novelMajorCategoryRulePath、novelSubcategoryRulePath、descriptionRulePath、proseStyleRulePath、minimumWordCount、maximumWordCount、boundaryPace、causalityFocus。三条规则路径必须逐字引用本轮已提供的真实候选路径；字数须同时给最小值和最大值；boundaryPace 取 advance_allowed 或 hold_without_resolution；causalityFocus 取 auto、buildup、action 或 payoff。只补写作设置时可单独提交写作设置块。如需本轮结束后自动继续下一轮，另起一行写 <continue-turn/>。读取资料用原生读取工具；不输出 JSON 封套。\n\n${textToolFormat}`
                  return { ...phasePrompt, text, digest: digest(text) }
                }
              if (discussionOnlyScope && input.readOnlyCompose !== true) {
                const guidance = phasePrompt.text.replace(/^输出 JSON：顶层含[^\n]*\n?/mu, "").trimEnd()
                const text = [
                  renderRuntimePrompt("discuss-messages", "discussion-only-scope"),
                  "用普通文本回复讨论。需要资料时调用原生读取工具。备选建议可用 <creative-choices> 块，每行以 - 开头，至少两项。不要提交章节写入内容或自动续轮，工具只以本轮目录为准。下文流程说明在对应阶段已获授权时才适用。",
                  guidance,
                ].join("\n\n")
                return { ...phasePrompt, text, digest: digest(text) }
              }
              if (isFocusOnlyScope(input.writeScope)) {
                 const text = "用普通文本回复。用户要求切换焦点，或修改其他卷／章时，提交 <chapter-focus> 块。第一行为目标章的绝对章序号；修改整卷时选择目标卷的首章。之后逐字引用本轮用户要求切换或修改的原话，然后闭合 </chapter-focus>。若切换后需要修改，另起一行输出 <continue-turn/>。本轮不能修改文件。"
                 return { ...phasePrompt, text, digest: digest(text) }
               }
               if (isChapterTitleOnlyScope(input.writeScope)) {
                 const text = [
                   "本轮已获准直接改当前章标题。请调用 rename_chapter 工具（先 describe 再 invoke；arguments 含 title，不含「第N章」前缀）。",
                   "宿主会立刻重命名梗概/细纲，并在已有正式正文时同步改名；不要用选项征询是否改名，也不要只在正文声称已改却不调用工具。",
                   "若用户同时还要求改草稿或其它材料，可在说明里写「本轮仅获准改标题，改草稿需再授权」，但本轮必须完成 rename_chapter。",
                   "需要资料时调用原生读取工具；不要输出构思三段标签或 JSON 封套。",
                 ].join("\n")
                 return { ...phasePrompt, text, digest: digest(text) }
               }
               if (!independentMaterials && isDraftOnlyScope(input.writeScope)) {
                 const hasDraft = typeof input.latestDraftMarkdown === "string" && input.latestDraftMarkdown.trim().length > 0
                 const text = hasDraft
                   ? [
                       "本轮仅获准修订当前章草稿。局部修订用 edit_draft（先 describe 再 invoke）。",
                       "不要调用 write_synopsis/write_outline；整章重写才用 write_draft 或 chapter_workflow。",
                       "需要资料时调用原生读取工具；不要输出 JSON 封套。",
                     ].join("\n")
                   : [
                       "本轮仅获准写当前章草稿，但尚未有可编辑草稿。请调用 write_draft（body 为完整正文，可选 heading）或 chapter_workflow 生成。",
                       "不要调用 write_synopsis/write_outline。需要资料时调用原生读取工具；不要输出 JSON 封套。",
                     ].join("\n")
                 const guidance = `${text}\n\n${phasePrompt.text}`
                 return { ...phasePrompt, text: guidance, digest: digest(guidance) }
               }
               if (!independentMaterials && isOutlinePatchScope(input.writeScope)) {
                 const text = [
                   "本轮仅获准局部修订细纲。请调用 write_outline（先 describe 再 invoke；mode=patch；ops 为 1–20 对 oldText/newText，oldText 须在当前细纲唯一命中；可选 baseDigest）。",
                   "不要输出 compose 标签或整篇细纲；需要资料时调用原生读取工具；不要输出 JSON 封套。",
                 ].join("\n")
                 const guidance = `${text}\n\n${phasePrompt.text}`
                 return { ...phasePrompt, text: guidance, digest: digest(guidance) }
               }
               if (input.writeScope !== undefined && isVolumeComposeScope(input.writeScope)) {
                 const blocks = [
                   ...(input.writeScope.volumeSynopsis === true ? ["<compose-volume-synopsis>\n卷梗概 Markdown\n</compose-volume-synopsis>"] : []),
                   ...(input.writeScope.volumeOutline === true ? ["<compose-volume-outline>\n卷大纲 Markdown\n</compose-volume-outline>"] : []),
                   ...(input.writeScope.volumeTargets === true ? ["<compose-volume-meta>\ntargetChapterCount: 正整数\ntargetWordCount: 正整数\n</compose-volume-meta>"] : []),
                   ...(input.writeScope.volume === "whole_volume" ? ['逐章使用 <compose-volume-chapter index="N">，N 为绝对章序号。块内依次使用可选的 <compose-volume-chapter-title>、必填的 <compose-volume-chapter-synopsis> 和 <compose-volume-chapter-outline>。闭合每个标签，包括外层 </compose-volume-chapter>。'] : []),
                   "如需本轮结束后自动继续下一轮，另起一行写 <continue-turn/>。读取资料用原生读取工具。",
                   textToolFormat,
                 ]
                 const text = ["按顺序输出以下获准的卷规划标签。每个开闭标签独占一行。可在所有块之前提供说明。", ...blocks].join("\n\n")
                 return { ...phasePrompt, text, digest: digest(text) }
               }
              const sections = composeIntent === undefined ? [] : composeSections(composeIntent)
              const writeTools = {
                synopsis: "write_synopsis（arguments.markdown=完整梗概）",
                outline: "write_outline（arguments.markdown=完整细纲；局部修订用 mode=patch + ops）",
                draft: "write_draft（arguments.body=完整草稿，可选 heading）",
              } as const
              const titleAuthorized = input.writeScope?.chapterTitle === true
              const protocol = input.readOnlyCompose === true
                ? "用纯文本提交终审结论，限本轮开放的读取工具。"
                : independentMaterials
                ? [
                    "按目录读取当前材料。可用普通文件工具（write_file / edit_file）按路径整写或局部编辑，也可用目录中对应材料的专用工具。依据本轮授权、改动范围和技能说明选择。同一处改动只提交一次。普通草稿文件路径对应版本化正文，参数不含章标题。",
                    "每次只提交一个工具请求，可直接调用原生函数或使用 <tool-request> 文本块。其他资料用原生 request_read。",
                    ...(titleAuthorized ? ["本轮授权改章名时可调用 rename_chapter。"] : []),
                  ].join("\n")
                : sections.length === 0
                ? [
                    "用普通文本回复讨论。构思正文须通过 write_synopsis / write_outline / write_draft 工具落盘。需要资料时调用原生读取工具。已有草稿的局部修订用 edit_draft。",
                    textToolFormat,
                  ].join("\n")
                : [sections.length === 3
                    ? "本轮执行完整构思：在同一讨论循环内按序交付 write_synopsis → write_outline → write_draft（一次只调用一个工具）。按宿主回执和「系统衔接」提示推进；不要重复提交已交齐的产物。分块草稿按回执指定的序号续写，直到收到 draft_written；工具失败时按回执纠正。即使当前文件缺少梗概或细纲，也直接用本轮已写入的前置产物完成后两段。宿主校验工具结果后落盘。生成期间不要声称已保存或已发布。用户已点「开始构思」，本轮禁止再提新的确认问题、禁止改用选项征询，也不要仅输出讨论或计划；缺失的人物、场景细节按已有材料自行合理推定，并把推定写进梗概与细纲。禁止跳过前段直接 write_draft。"
                    : "本轮仅可交付下列获准产物（通过对应 write_* 工具）。",
                    "需要资料时先调用原生读取工具。资料齐全后，按下列顺序分别 invoke 写入工具。工具请求回合不要夹带其它写入。",
                    textToolFormat,
                    ...sections.map((section) => `- ${writeTools[section]}`),
                    ...(titleAuthorized
                      ? ["本轮同时获准改章名：请先单独调用 rename_chapter（title 不含「第N章」前缀），不要只嘴改。"]
                      : []),
                    ...(sections.length === 1 && sections[0] === "draft"
                      ? ["若当前章已有草稿且只需局部改，单独调用 edit_draft。"]
                      : []),
                  ].join("\n")
              const phaseGuidance = phasePrompt.text.replace(/^输出 JSON：顶层含[^\n]*\n?/mu, "").trimEnd()
              const text = `【本轮讨论输出协议】\n${protocol}\n${titleAuthorized && sections.length === 0 ? "本轮获准改章名时必须调用 rename_chapter。" : ""}如需提供备选方向，可用 <creative-choices> 和 </creative-choices> 包住至少两个选项，每行以 - 开头。如需本轮结束后自动继续下一轮，另起一行写 <continue-turn/>。不要输出 JSON 响应封套。最终回复只写给作者的简短说明及当前阶段协议要求的标记，稿件正文放在本轮授权的写入或编辑工具参数里。\n\n${phaseGuidance}`
              return { ...phasePrompt, text, digest: digest(text) }
            })(),
            outputMode: "text",
            forceThinking: true,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            contextChainId: input.sessionId,
            onPartial: (partial) => {
              const stamp = this.dependencies.now()
              beforeStream ??= synopsisConversationStreamHub.peek(input.projectId, input.sessionId)
              if (partial.resetAttempt) {
                streamedReasoning = ""
                synopsisConversationStreamHub.setThinking(input.projectId, beforeStream.thinking, stamp)
                synopsisConversationStreamHub.setContent(input.projectId, beforeStream.content, stamp)
                return
              }
              if (partial.reasoningDelta !== undefined) {
                streamedReasoning += partial.reasoningDelta
                if (streamedReasoning.trimStart().startsWith("{")) {
                  const display = normalizeThinkingDisplayText(streamedReasoning)
                  if (display !== undefined) {
                    synopsisConversationStreamHub.setThinking(input.projectId, display, stamp)
                  }
                } else {
                  synopsisConversationStreamHub.appendThinking(input.projectId, partial.reasoningDelta, stamp)
                }
              }
              if (partial.contentDelta !== undefined) {
                synopsisConversationStreamHub.appendContent(input.projectId, partial.contentDelta, stamp)
              }
            },
            contextMessages,
          },
        })
        const artifact = execution.result.artifact
        if (input.volumeBoundary !== undefined && execution.result.requestedReads.length === 0
          && typeof artifact === "object" && artifact !== null && !("toolRequest" in artifact)
          && "assistantMessage" in artifact && typeof artifact.assistantMessage === "string"
          && parseComposeToolRequest(artifact.assistantMessage).toolRequest === undefined) {
          const marker = volumeBoundaryMarker(input.volumeBoundary)
          const accepted = execution.result.outcome === "continue" && execution.result.requestedReads.length === 0
            && typeof artifact === "object" && artifact !== null && "assistantMessage" in artifact
            && typeof artifact.assistantMessage === "string" && artifact.assistantMessage.trim() === marker
          const stamp = this.dependencies.now()
          synopsisConversationStreamHub.addUsage(input.projectId, execution.usage, stamp)
          const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
          if (usage !== undefined) await this.dependencies.conversation.saveDiscussUsage({ projectId: input.projectId, usage, updatedAtMs: stamp })
          return {
            content: accepted ? `已确认${VOLUME_BOUNDARY_LABEL[input.volumeBoundary]}。`
              : `当前停在「${VOLUME_BOUNDARY_LABEL[input.volumeBoundary]}」。AI 需要单独提交 ${marker}，本轮未写入。`,
            volumeBoundaryAccepted: accepted,
          }
        }
        if (execution.result.requestedReads.length === 0) {
          if (typeof artifact !== "object" || artifact === null || !("assistantMessage" in artifact)
            || typeof artifact.assistantMessage !== "string" || !artifact.assistantMessage.trim()) {
            throw new SynopsisInvalidStateError("模型未返回有效的讨论文本，本次响应不会写入。")
          }
          const { text, continueTurn } = extractContinueTurnMarker(artifact.assistantMessage)
          const toolRequestParsed = parseComposeToolRequest(text)
          const rawText = text
          if (toolRequestParsed.toolRequest !== undefined) {
            const visible = toolRequestParsed.text.trim()
            execution = {
              ...execution,
              result: {
                ...execution.result,
                artifact: {
                  assistantMessage: visible || "正在调用工具。",
                  finalSelfReview: "已解析纯文本工具请求。",
                  toolRequest: toolRequestParsed.toolRequest,
                },
              },
            }
          } else if (input.refreshChoicesOnly) {
            const parsed = parseDiscussChoices(rawText)
            execution = { ...execution, result: { ...execution.result, artifact: { ...parsed, finalSelfReview: "已解析刷新选项。" } } }
          } else if (input.discussTrigger === "turn_handoff") {
            const prose = stripWorkMetadataTags(rawText)
            const start = "<handoff-outline>"
            const end = "</handoff-outline>"
            const outline = prose.includes(start) || prose.includes(end) ? extractBlock(prose, start, end) : undefined
            const assistantMessage = (outline === undefined ? prose : `${outline.before}\n${outline.after}`).trim()
            execution = { ...execution, result: { ...execution.result, artifact: {
              assistantMessage: assistantMessage || "已完成章节交接分析。",
              finalSelfReview: "已解析章节交接文本。",
              ...(continueTurn ? { continueTurn: true } : {}),
              ...(outline?.content ? { arcPlan: { markdown: outline.content } } : {}),
            } } }
          } else if (workStyleText && !("toolRequest" in artifact)) {
            const parsed = composeWorkStyleArtifactFromText(rawText, {
              ...input.workStyleGate!,
              availableProseStylePaths,
              availableNovelMajorCategoryRulePaths,
              availableNovelSubcategoryRulePaths,
              hasExistingWorkStyle: currentWorkStyleEvidence.length > 0,
            })
            execution = { ...execution, result: { ...execution.result, artifact: { ...parsed, ...(continueTurn ? { continueTurn: true } : {}) } } }
          } else if (firstVolumeText && !creativeSetupText && !("toolRequest" in artifact)) {
            firstVolumeCandidate = rawText
            const { prose, ...settings } = parseComposeWritingSettings(rawText)
            const parsedChoices = prose.includes("<creative-choices>") ? parseDiscussChoices(prose) : undefined
            const proseWithoutChoices = parsedChoices?.assistantMessage ?? prose
            const volumeTags = {
              ...(proseWithoutChoices.includes("<compose-volume-synopsis>") ? { volumeSynopsis: true as const } : {}),
              ...(proseWithoutChoices.includes("<compose-volume-outline>") ? { volumeOutline: true as const } : {}),
              ...(proseWithoutChoices.includes("<compose-volume-meta>") ? { volumeTargets: true as const } : {}),
            }
            // The model may wrap the required blocks with a short preamble and/or a closing note.
            // Parse the block region only, then merge the surrounding prose back for display.
            const blockStart = proseWithoutChoices.search(/<compose-volume-[a-z-]+\b/u)
            const lastClose = [...proseWithoutChoices.matchAll(/<\/compose-volume-[a-z-]+>/gu)].at(-1)
            const lastCloseEnd = lastClose === undefined ? -1 : (lastClose.index ?? 0) + lastClose[0].length
            // Keep an unfinished tag in the document so the parser can report the actual missing close.
            const blockEnd = lastCloseEnd < 0 || /<\/?compose-/iu.test(proseWithoutChoices.slice(lastCloseEnd))
              ? proseWithoutChoices.length : lastCloseEnd
            const hasBlocks = blockStart >= 0 && blockEnd > blockStart
            const blockDocument = hasBlocks ? proseWithoutChoices.slice(blockStart, blockEnd) : proseWithoutChoices
            const stripCodeFences = (value: string): string => value.replace(/^\s*```[a-zA-Z]*\s*$/gmu, "").trim()
            const preamble = hasBlocks ? stripCodeFences(proseWithoutChoices.slice(0, blockStart)) : ""
            const trailing = hasBlocks ? stripCodeFences(proseWithoutChoices.slice(blockEnd)) : ""
            const parsed = Object.values(volumeTags).some(Boolean)
              ? composeVolumePlanArtifactFromText(blockDocument, volumeTags)
              : { assistantMessage: proseWithoutChoices.trim() || "已整理写作设置。", finalSelfReview: "已解析卷规划讨论文本。" }
            const visibleText = [preamble, trailing].filter((part) => part.length > 0).join("\n\n").trim()
            execution = {
              ...execution,
              result: {
                ...execution.result,
                artifact: {
                  ...parsed,
                  ...settings,
                  ...(parsedChoices?.choices === undefined ? {} : { choices: parsedChoices.choices }),
                  ...(visibleText.length === 0 ? {} : { assistantMessage: visibleText }),
                  ...(continueTurn ? { continueTurn: true } : {}),
                },
              },
            }
          } else if (!creativeSetupText && !("toolRequest" in artifact)) {
            const priorArtifact = artifact as Record<string, unknown>
            const priorPlanningWriteIntent = priorArtifact.planningWriteIntent
            const { text: withoutFocus, focusChange } = parseComposeFocusTag(rawText)
            const { text: withoutStaging, stagingPromote } = parseComposeStagingPromote(withoutFocus)
            const { text: withoutGoals, goalProposals } = parseComposeGoalProposals(withoutStaging)
            const parsed = isVolumeComposeScope(input.writeScope)
              ? composeVolumePlanArtifactFromText(withoutGoals, input.writeScope)
              : (() => {
                  const { text: withoutTitle, chapterTitle, volumeFolderName } = parseComposeHostTags(withoutGoals)
                  const { text: withoutIntent, intent } = extractComposeIntentMarker(withoutTitle)
                  const prose = stripWorkMetadataTags(withoutIntent)
                  const markerIntent = intent === undefined ? undefined : {
                    ...(intent.synopsis === undefined ? {} : { synopsis: intent.synopsis }),
                    ...(intent.outline === "create" || intent.outline === "rewrite" || intent.outline === "patch"
                      ? { outline: intent.outline }
                      : {}),
                    ...(intent.draft === undefined ? {} : { draft: intent.draft }),
                  }
                  // Prefer an explicit marker; otherwise keep a structured intent from the
                  // model/fixture (e.g. claimed write with omitted body for host repair).
                  const planningWriteIntent = markerIntent
                    ?? (priorPlanningWriteIntent !== undefined ? priorPlanningWriteIntent : undefined)
                  // Chapter writes go through write_* tools; leftover compose-* tags stay as ordinary prose.
                  return {
                    assistantMessage: prose.trim() || "已完成讨论。",
                    finalSelfReview: "讨论文本已解析。",
                    ...(planningWriteIntent === undefined ? {} : { planningWriteIntent }),
                    ...(chapterTitle === undefined ? {} : { chapterTitle }),
                    ...(volumeFolderName === undefined ? {} : { volumeFolderName }),
                  }
                })()
            const choices = parsed.assistantMessage.includes("<creative-choices>") || parsed.assistantMessage.includes("</creative-choices>")
              ? parseDiscussChoices(parsed.assistantMessage)
              : undefined
            execution = {
              ...execution,
              result: {
                ...execution.result,
                artifact: {
                  ...parsed,
                  ...choices,
                  ...(goalProposals === undefined ? {} : { goalProposals }),
                  ...(focusChange === undefined ? {} : { focusChange }),
                  ...(stagingPromote === undefined ? {} : { stagingPromote }),
                  ...(continueTurn ? { continueTurn: true } : {}),
                },
              },
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const failedUsage = execution?.usage ?? discussFailedModelUsage(error)
        if (failedUsage !== undefined) await recordModelUsage(failedUsage)
        const canRetry = () => remainingCalls > (failedUsage === undefined ? 1 : 0)
        const countUnmeasuredRetry = () => {
          if (failedUsage !== undefined) return
          turnModelCalls += 1
          if (hasExplicitCallLimit) remainingCalls -= 1
        }
        if (error instanceof SynopsisInvalidStateError && message.includes("模型未返回有效的讨论文本")
          && missingArtifactRetries < 2 && canRetry()) {
          missingArtifactRetries += 1
          countUnmeasuredRetry()
          await noteDiscussBlock("missing_artifact", "请直接输出纯文本讨论回复。")
          attempt += 1
          continue
        }
        if (firstVolumeText && !creativeSetupText && error instanceof ModelTextOutputTruncatedError) {
          if (textProtocolRetries < 1 && canRetry()) {
            textProtocolRetries += 1
            rememberFirstVolumeFields(error.rawResponse)
            await noteDiscussBlock("volume_output_truncated", "上次卷规划达到模型输出上限，回包未完整结束。")
            if (firstVolumeRepair() === undefined) {
              repairHints.push("请缩短卷大纲；除非作者要求逐字保存，也可提炼卷梗概。确保每个标签闭合。")
            }
            attempt += 1
            continue
          }
          await noteDiscussBlock("model_result_rejected", message)
          throw new SynopsisInvalidStateError(`卷规划未完成，本次模型回包未写入卷文件。你的原文仍在讨论记录中。${message}`)
        }
        if (isRecoverableDiscussPhaseContractError(error)) {
          await recordStepOutcome("model_contract", message)
          if (missingArtifactRetries < 2 && canRetry()) {
            missingArtifactRetries += 1
            countUnmeasuredRetry()
            await noteDiscussBlock("phase_contract", discussPhaseContractRepairHint(error))
            attempt += 1
            continue
          }
        }
        if (error instanceof ComposeProtocolError && !message.includes("未授权")
          && textProtocolRetries < 1 && canRetry()) {
          textProtocolRetries += 1
          countUnmeasuredRetry()
          if (firstVolumeCandidate !== undefined) {
            rememberFirstVolumeFields(firstVolumeCandidate)
            await noteDiscussBlock("text_protocol", message)
          } else {
            await noteDiscussBlock("text_protocol", `${message} 查证资料使用原生 request_read，参数为 {"reads":[...]}。章节文件操作以本轮工具目录为准。使用 <tool-request> 文本块时，每行一个字段，用半角冒号，name 和 action 值不加引号，arguments 为单行 JSON。`)
          }
          attempt += 1
          continue
        }
        await noteDiscussBlock("model_result_rejected", message)
        if (firstVolumeCandidate !== undefined && error instanceof ComposeProtocolError) {
          throw new SynopsisInvalidStateError(`卷规划未完成，本次模型回包未写入卷文件。你的原文仍在讨论记录中。${message}`)
        }
        throw error
      }
      await recordModelUsage(execution.usage)
      if (execution.contextExchange !== undefined) {
        // 讨论链只追加：重复的同文提示也保留，只有压缩能缩短历史。
        const exchangeMessages = filterNovelContextExchangeMessages(storedContext, [
          ...execution.contextExchange.requestMessages,
          execution.contextExchange.responseMessage,
        ], { appendOnly: true }).filter((message) => (message.content ?? "").trim().length > 0)
        if (exchangeMessages.length > 0) {
          await this.dependencies.conversation.appendDiscussContextMessages({
            sessionId: input.sessionId,
            projectId: input.projectId,
            createdAtMs: this.dependencies.now(),
            messages: exchangeMessages,
          })
          storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
          await compactOlderHistory()
        }
        await this.dependencies.conversation.saveDiscussContextDigests({
          sessionId: input.sessionId,
          synopsisDigest: digest(input.synopsisMarkdown),
          outlineDigest: input.outlineDigest ?? null,
          bootstrapDigest,
          updatedAtMs: this.dependencies.now(),
        })
      }
      if ((execution.schemaRepairs?.length ?? 0) > 0) {
        await noteDiscussBlock("schema_validation", renderRuntimePrompt("discuss-repairs", "schema-validation", {
          issues: (execution.schemaRepairs ?? []).map((item, index) => `${String(index + 1)}. ${item}`).join("\n"),
        }))
      }
      const parsedResult = phaseResultEnvelopeSchema.parse(execution.result)
      const strippedByGate = consumeDiscussToolExclusiveStrip() ?? []
      await recordStepOutcome("model_contract", strippedByGate.length > 0
        ? "工具调用与写入混合提交，结果未通过协议门禁" : undefined)
      if (strippedByGate.length > 0) {
        this.applyToolExclusiveTodoGate(input.projectId, input.sessionId, strippedByGate)
        repairHints.push(DISCUSS_TOOL_EXCLUSIVE_GATE_HINT)
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: input.sessionId,
          projectId: input.projectId,
          createdAtMs: this.dependencies.now(),
          messages: [{
            role: "system",
            kind: "phase_instruction",
            content: JSON.stringify({
              protocol: "discuss-gate-v1",
              gate: "toolRequest_exclusive",
              strippedKeys: strippedByGate,
              message: DISCUSS_TOOL_EXCLUSIVE_GATE_HINT,
            }),
          }],
        })
        storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
        runtimeLog("info", "synopsis-conversation", "tool_exclusive.gate_applied", {
          projectId: input.projectId,
          sessionId: input.sessionId,
          strippedKeys: strippedByGate,
        })
      }
      const displayThinking = normalizeThinkingDisplayText(execution.usage.reasoningContent)
        ?? normalizeThinkingDisplayText(streamedReasoning)
      if (displayThinking !== undefined && displayThinking.length > 0) {
        accumulatedReasoning = displayThinking
        synopsisConversationStreamHub.setThinking(input.projectId, accumulatedReasoning, this.dependencies.now())
      }
      const requestedReads = parsedResult.requestedReads
      if (input.refreshChoicesOnly && parsedResult.outcome !== "request_read") {
        const artifact = synopsisDiscussArtifactSchema.parse(parsedResult.artifact)
        synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content: artifact.assistantMessage })
        return { content: artifact.assistantMessage, ...(artifact.choices === undefined ? {} : { choices: artifact.choices }) }
      }
      const creativeOutput = creativeSetupText && input.creativeSetup !== undefined
        && parsedResult.outcome !== "request_read"
        && typeof parsedResult.artifact === "object" && parsedResult.artifact !== null
        && "assistantMessage" in parsedResult.artifact && typeof parsedResult.artifact.assistantMessage === "string"
        ? (() => {
            try { return parseCreativeSetupOutput(parsedResult.artifact.assistantMessage as string, input.creativeSetup!) }
            catch { return undefined }
          })()
        : undefined
      const toolArtifact = synopsisDiscussArtifactSchema.safeParse(parsedResult.artifact)
      const manualFocusChange = input.batchProceed !== true && input.batchAutomation !== true
        && input.focusLocked !== true && (input.agentMode ?? "auto") !== "plan"
        && input.creativeSetup === undefined
        && (input.writeScope === undefined || input.writeScope.focus === true)
      const proposedFocusSequence = toolArtifact.success ? toolArtifact.data.focusChange?.chapterSequence : undefined
      if (manualFocusChange && (pendingUserFocusSequence !== undefined
        || (proposedFocusSequence !== undefined && proposedFocusSequence !== input.chapterSequence))) {
        // Resolve navigation before draft/todo/reference repairs can replay work for the captured old chapter.
        await releaseHeldWrites(renderRuntimePrompt("discuss-repairs", "release-held-on-focus"))
        if (toolArtifact.success && proposedFocusSequence !== undefined && proposedFocusSequence !== input.chapterSequence
          && isCurrentUserFocusChange(toolArtifact.data.focusChange, input.userMessage)) {
          const transition = prepareUserFocusTransition(toolArtifact.data, input.chapterSequence, input.userMessage)
          const result = finalizeDiscussReturn(input.projectId, latestBudgetAdvisory, {
            content: transition.assistantMessage,
            ...mapArtifactFocusChange(transition.focusChange),
            ...(transition.continueTurn === true ? { continueTurn: true } : {}),
            ...(transition.choices === undefined && transition.continueTurn === true ? {} : {
              choices: transition.choices?.length ? transition.choices : [
                { label: "查看目标章已有材料", action: "continue_discuss" as const },
                { label: "按当前构思继续讨论目标章", action: "continue_discuss" as const },
              ],
            }),
            ...(accumulatedReasoning.length === 0 ? {} : { reasoningContent: accumulatedReasoning }),
            availableProseStylePaths, availableDescriptionRulePaths,
            availableNovelMajorCategoryRulePaths, availableNovelSubcategoryRulePaths,
          })
          synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
            content: result.content,
            ...(result.reasoningContent === undefined ? {} : { thinking: result.reasoningContent }),
          })
          return result
        }
        if (pendingUserFocusSequence === undefined && remainingCalls > 0) {
          pendingUserFocusSequence = proposedFocusSequence
          await noteDiscussBlock(
            "focus_change_quote",
            isFocusOnlyScope(input.writeScope)
              ? `请重新提交 <chapter-focus> 块。第一行填写 ${String(proposedFocusSequence)}，随后逐字引用本轮用户要求换章的原话，再闭合标签。`
              : renderRuntimePrompt("discuss-repairs", "focus-change-quote", { focusSequence: String(proposedFocusSequence) }),
            { source: toolArtifact.success ? toolArtifact.data : undefined },
          )
          runtimeLog("warn", "synopsis-conversation", "focus_change.quote_repair", {
            projectId: input.projectId, sessionId: input.sessionId,
            currentSequence: input.chapterSequence, targetSequence: proposedFocusSequence,
          })
          attempt += 1
          continue
        }
        return await stopDiscussLoop("换章请求未通过核验：模型补正后仍未提供有效的本轮指令引用，或撤回了换章动作。章节焦点保持原位，没有写入草稿版本，也未应用该回复的章节改动。请检查本轮请求后重试。")
      }
      if (input.creativeSetup !== undefined && parsedResult.outcome !== "request_read"
        && !(toolArtifact.success && toolArtifact.data.toolRequest !== undefined)) {
        if (creativeOutput === undefined || (input.creativeSetup.status === "collecting" && (creativeOutput.choices?.length ?? 0) < 2)
          || (input.creativeSetup.status === "awaiting_write" && input.creativeSetup.scope === "protagonist"
            && creativeOutput.protagonistSupplementFields === undefined)) {
          if (remainingCalls > 0 && attempt < 2) {
            await noteDiscussBlock("creative_setup", "请严格使用创作设定专用标签格式：给出至少两个选项时用 <creative-choices>，主角补充时用 <creative-character-json> 包住符合人物字段 schema 的 JSON。")
            attempt += 1
            continue
          }
          throw new SynopsisInvalidStateError("主角/卷规划问答未获得有效标签选项或人物字段，已停止；用户确认和已有内容均保留")
        }
        return { content: creativeOutput.assistantMessage,
          ...(creativeOutput.choices === undefined ? {} : { choices: [...creativeOutput.choices] }),
          ...(creativeOutput.protagonistSupplementMarkdown === undefined ? {} : { protagonistSupplementMarkdown: creativeOutput.protagonistSupplementMarkdown }),
          ...(creativeOutput.protagonistSupplementFields === undefined ? {} : { protagonistSupplementFields: creativeOutput.protagonistSupplementFields }) }
      }
      const originalWorkStage = readOriginalWorkEvidenceStage(storedContext)
      const originalWorkHasEvidence = hasOriginalWorkEvidence(readEvidence)
      const originalToolRequest = toolArtifact.success ? toolArtifact.data.toolRequest : undefined
      const originalToolRequested = originalToolRequest?.name === "original_work_search"
        || originalToolRequest?.name === "original_work_download"
      const originalWorkToolsAvailable = toolCallbacks.searchOriginalWork !== undefined
        || toolCallbacks.downloadOriginalWork !== undefined
      const originalWorkWebResearchAvailable = this.dependencies.webResearch !== undefined
      let originalWorkFallbackNotice: string | undefined
      if (originalWorkContext && !originalWorkHasEvidence && parsedResult.outcome !== "request_read") {
        const canBootstrapTodo = originalToolRequest?.name === "todo_write"
          || originalToolRequest?.name === "conversation_archive"
        const canUseOriginalTool = originalToolRequested
        const mustReadImportedReference = originalWorkStage === "archive_imported"
          && originalWorkGateRepairs < 3
        const shouldRequireEvidenceStep = !canBootstrapTodo && !canUseOriginalTool
          && (mustReadImportedReference
            || (originalWorkStage === "none"
              && (originalWorkWebResearchAvailable || originalWorkToolsAvailable)
              && originalWorkGateRepairs === 0)
            || (originalWorkStage === "none" && originalWorkToolsAvailable && originalWorkGateRepairs === 1)
            || (originalWorkStage === "web_attempted" && originalWorkToolsAvailable)
            || (originalWorkStage === "archive_searched" && originalWorkToolsAvailable))
        if (shouldRequireEvidenceStep && remainingCalls > 0) {
          originalWorkGateRepairs += 1
          runtimeLog("info", "synopsis-conversation", "original_work_reference.gate_step", {
            projectId: input.projectId,
            sessionId: input.sessionId,
            stage: originalWorkStage,
            repair: originalWorkGateRepairs,
            hasEvidence: originalWorkHasEvidence,
          })
          const repairStage = originalWorkStage === "none" && originalWorkGateRepairs > 1
            ? "web_attempted"
            : originalWorkStage
          await noteDiscussBlock(
            "original_work_evidence",
            originalWorkStage === "archive_imported"
              ? renderRuntimePrompt("discuss-repairs", "original-work-archive-import")
              : originalWorkEvidenceRepairHint({
                  stage: repairStage,
                  hasWebResearch: this.dependencies.webResearch !== undefined,
                  hasArchive: originalWorkToolsAvailable,
                }),
            { source: toolArtifact.success ? toolArtifact.data : undefined },
          )
          attempt += 1
          continue
        }
        // Public references can be unavailable or incomplete. The final fallback
        // keeps writing usable while explicitly separating inference from canon.
        originalWorkFallbackNotice = "原作资料未完成核验；以下内容仅按当前上下文与模型常识合理推演，不代表已确认的原作事实。"
      }
      if (toolArtifact.success && toolArtifact.data.toolRequest !== undefined) {
        if (parsedResult.outcome !== "continue" || requestedReads.length > 0) {
          await recordStepOutcome("tool_contract", "工具调用必须单独返回，不能与读取请求混合")
          await noteDiscussBlock("tool_contract", renderRuntimePrompt("discuss-repairs", "tool-contract"), { source: toolArtifact.data })
          attempt += 1
          continue
        }
        if (isSynopsisSendCancelled(input.projectId)) throw new SynopsisSendCancelledError()
        const toolRequest = toolArtifact.data.toolRequest
        if (independentMaterials && toolRequest.name === "todo_write" && composeTodoCalls >= composeTodoCallLimit) {
          const message = `本轮待办工具已达到 ${String(composeTodoCallLimit)} 次，调用未执行。请继续处理材料或给出结果。`
          synopsisConversationStreamHub.upsertToolRun(input.projectId, {
            runId: this.dependencies.createId(), name: toolRequest.name, action: toolRequest.action,
            status: "failed", round: attempt + 1, resultSummary: message,
          }, this.dependencies.now())
          await noteDiscussBlock("compose_todo_limit", message)
          rejectedTodoCalls += 1
          if (rejectedTodoCalls >= 2) {
            return await stopDiscussLoop(`模型反复更新待办，已暂停本轮。${message}`)
          }
          attempt += 1
          continue
        }
        if (independentMaterials && toolRequest.name === "todo_write") composeTodoCalls += 1
        const toolAvailable = isSynopsisToolAvailable(toolRequest.name, visibleToolCallbacks)
        const targetsFileDraft = (toolRequest.name === "write_file" || toolRequest.name === "edit_file")
          && toolRequest.action === "invoke" && parseToolFilePath(toolRequest.arguments) === draftPath
        const unavailableChapterTool = !toolAvailable && isChapterMaterialTool(toolRequest.name)
        const retainWritesAcrossTool = !toolAvailable || toolRequest.name === "todo_write"
          || toolRequest.name === "read_file" || toolRequest.name === "write_file" || toolRequest.name === "edit_file"
          || toolRequest.name === "write_synopsis"
          || toolRequest.name === "write_outline"
          || toolRequest.name === "write_draft"
        if (!focusedMaterialTurn && toolRequest.action === "invoke" && !retainWritesAcrossTool) {
          await releaseHeldWrites(renderRuntimePrompt("discuss-repairs", "release-held-on-tool", { toolName: toolRequest.name }))
        }
        await recordStepOutcome("tool_contract")
        if (toolRequest.name !== "todo_write") {
          consecutiveTodoWrites = 0
          todoNoProgressStreak = 0
          todoLoopRepairIssued = false
        }
        if (
          input.confirmationMode === undefined && !focusedMaterialTurn && toolAvailable && !isDiscussTodoBootstrapTool(toolRequest.name)
          && !discussTurnHasTodos(synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos)
          && todoRequiredRepairs < 2
          && remainingCalls > 0
        ) {
          todoRequiredRepairs += 1
          await noteDiscussBlock("todo_required", DISCUSS_TODO_REQUIRED_HINT, { source: toolArtifact.data })
          attempt += 1
          continue
        }
        const cancellation = new AbortController()
        const remainingMs = wallLimitMs === undefined
          ? undefined
          : Math.max(1, deadlineAtMs - this.dependencies.now())
        const toolSignal = AbortSignal.any([
          cancellation.signal,
          ...(remainingMs === undefined ? [] : [AbortSignal.timeout(remainingMs)]),
          ...(input.signal === undefined ? [] : [input.signal]),
        ])
        const cancellationPoll = setInterval(() => {
          if (isSynopsisSendCancelled(input.projectId)) cancellation.abort(new SynopsisSendCancelledError())
        }, 100)
        cancellationPoll.unref()
        const toolRunId = this.dependencies.createId()
        const toolRound = attempt + 1
        synopsisConversationStreamHub.upsertToolRun(input.projectId, {
          runId: toolRunId,
          name: toolRequest.name,
          action: toolRequest.action,
          ...(toolRequest.arguments === undefined ? {} : { arguments: toolRequest.arguments }),
          status: "running",
          round: toolRound,
        }, this.dependencies.now())
        try {
          const todosBeforeTool = [...synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos]
          let userDeclinedTool = false
          // Re-read after compaction: hidden descriptions no longer grant permission.
          const visibleMessages = toVisibleDiscussContextMessages(
            await this.dependencies.conversation.listDiscussContextMessages(input.sessionId),
          )
          const toolResult = await executeSynopsisTool({
            request: toolRequest,
            context: {
              projectId: input.projectId,
              workspaceRootRef: input.workspaceRootRef,
              sessionId: input.sessionId,
              chapterSequence: input.chapterSequence,
              model: input.model,
              ...(hasExplicitCallLimit ? { maxModelCalls: Math.max(1, remainingCalls) } : {}),
              ...(remainingMs === undefined ? {} : { deadlineMs: remainingMs }),
              signal: toolSignal,
              ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
              ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
            },
            callbacks: visibleToolCallbacks,
            allowPublish: false,
            authorizeInvoke: async (request) => {
              if (input.readOnlyCompose === true || input.refreshChoicesOnly === true || input.agentMode === "plan") return false
              if (input.confirmationMode === undefined) return !discussionOnlyScope
              const scope = input.writeScope
              const target = request.name === "write_file" || request.name === "edit_file"
                ? visibleToolCallbacks.chapterFiles?.find((file) => file.path === parseToolFilePath(request.arguments))?.kind
                : undefined
              if (request.name !== "restage_chapter" && request.name !== "bash" && discussionOnlyScope
                && input.confirmWrite === undefined) return false
              if ((request.name === "rename_chapter" && scope?.chapterTitle !== true)
                || ((request.name === "edit_draft" || request.name === "chapter_workflow" || target === "draft")
                  && scope?.draft !== "write" && scope?.advance !== true)) {
                if (input.confirmWrite === undefined) return false
              }
              const confirm = request.name === "restage_chapter" ? input.confirmStage : input.confirmWrite
              if (confirm === undefined) return true
              const args = request.arguments
              const preview = args === undefined ? "" : `：${args.slice(0, 1000)}${args.length > 1000 ? "…" : ""}`
              const approved = await confirm(`执行工具 ${request.name}${preview}`)
              userDeclinedTool = !approved
              return approved
            },
            visibleMessages,
            contextSequenceBeforeTurn,
            listDrafts: async () => {
              const revisions = this.dependencies.revisions
              if (revisions === undefined) return []
              const draft = await revisions.getDraftWorkspace({ projectId: input.projectId, chapterSequence: input.chapterSequence })
              if (draft === undefined) return []
              const listed = await revisions.listDraftVersions(draft.revisionTaskId)
              return listed.versions.map((version) => ({
                revisionTaskId: version.revisionTaskId,
                draftVersionId: version.versionId,
                draftLabel: version.label,
                heading: version.heading,
              }))
            },
          })
          const toolFailed = toolResult.status === "error"
          if (toolResult.status === "skill_loaded" && toolResult.skillId === "outline-to-draft") draftSkillLoaded = true
          synopsisConversationStreamHub.upsertToolRun(input.projectId, {
            runId: toolRunId,
            name: toolRequest.name,
            action: toolRequest.action,
            ...(toolRequest.arguments === undefined ? {} : { arguments: toolRequest.arguments }),
            status: toolFailed ? "failed" : "completed",
            resultSummary: summarizeSynopsisToolRunResult(toolResult),
            round: toolRound,
          }, this.dependencies.now())
          if (toolResult.status === "draft_created"
            || toolResult.status === "draft_edited"
            || toolResult.status === "draft_written") {
            const draftPayload = toolResult.result as SynopsisWriteDraftResult & Partial<SynopsisWorkflowToolResult>
            const sameVersionAlreadySaved: boolean = latestToolDraft !== undefined && !latestToolDraftUnchanged
              && latestToolDraft.draftVersionId === draftPayload.draftVersionId
            if (typeof draftPayload.revisionTaskId === "string"
              && typeof draftPayload.chapterId === "string"
              && typeof draftPayload.draftVersionId === "string"
              && typeof draftPayload.draftLabel === "string"
              && typeof draftPayload.heading === "string"
              && typeof draftPayload.body === "string") {
              latestToolDraft = {
                revisionTaskId: draftPayload.revisionTaskId,
                chapterId: draftPayload.chapterId,
                draftVersionId: draftPayload.draftVersionId,
                draftLabel: draftPayload.draftLabel,
                heading: draftPayload.heading,
                body: draftPayload.body,
                ...(draftPayload.chapterSequence === undefined
                  ? {}
                  : { chapterSequence: draftPayload.chapterSequence }),
                ...(draftPayload.summary === undefined ? {} : { summary: draftPayload.summary }),
                ...(draftPayload.drafts === undefined ? {} : { drafts: draftPayload.drafts }),
              }
              focusedDraftMarkdown = assembleChapterDocument(latestToolDraft.heading, latestToolDraft.body)
            }
            if (toolResult.status === "draft_written") {
              latestToolDraftUnchanged = !sameVersionAlreadySaved && draftPayload.unchanged === true
              if (pendingWrites !== undefined) {
                pendingWrites = retainDiscussWrites({
                  assistantMessage: ".",
                  finalSelfReview: ".",
                  ...pendingWrites,
                  planningWriteIntent: {
                    ...(pendingWrites.planningWriteIntent ?? {}),
                    draft: "write",
                  },
                })
              }
            } else {
              latestToolDraftUnchanged = false
            }
          }
          if (!toolFailed && toolRequest.name === "restage_chapter") {
            const restagedSession = await this.dependencies.conversation.findSession(input.sessionId)
              ?? await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
            if (restagedSession !== undefined) {
              await this.syncProceedProgressFromMaterials({
                projectId: input.projectId,
                workspaceRootRef: input.workspaceRootRef,
                session: restagedSession,
              })
            }
          }
          if (!toolFailed && toolRequest.name === "rename_chapter" && toolRequest.action === "invoke") {
            chapterRenamedViaTool = true
            const renamedSession = await this.dependencies.conversation.findSession(input.sessionId)
              ?? await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
            if (renamedSession !== undefined) {
              if (planningPaths !== undefined) {
                const synopsis = renamedSession.synopsisPath
                const outline = siblingPlanningMarkdownPath(synopsis, "outline")
                if (outline !== undefined) planningPaths = { synopsis, outline }
              }
              await this.syncProceedProgressFromMaterials({
                projectId: input.projectId,
                workspaceRootRef: input.workspaceRootRef,
                session: renamedSession,
              })
            }
            catalog = await this.dependencies.catalog.createSnapshot({
              snapshotId: this.dependencies.createId(),
              projectId: input.projectId,
              workspaceRootRef: input.workspaceRootRef,
              generatedAtMs: this.dependencies.now(),
            })
          }
          if (!toolFailed && !isDiscussTodoBootstrapTool(toolRequest.name)) {
            const settledTodos = settleToolGateTodos(
              synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos,
            )
            if (settledTodos !== undefined) {
              synopsisConversationStreamHub.setTodos(input.projectId, settledTodos, this.dependencies.now(), { merge: false })
            }
          }
          const toolErrorMessage = typeof toolResult.message === "string" ? toolResult.message : ""
          if (!unavailableChapterTool && toolRequest.action === "invoke"
            && (targetsFileDraft || toolRequest.name === "write_draft" || toolRequest.name === "edit_draft" || toolRequest.name === "chapter_workflow")) {
            if (toolFailed && toolResult.code !== "operation_not_authorized") {
              draftToolFailure = toolErrorMessage || "草稿工具执行失败。"
            } else if (toolResult.status === "draft_written" || toolResult.status === "draft_edited"
              || (toolResult.status === "draft_created" && latestToolDraft?.chapterSequence === input.chapterSequence)) {
              draftToolFailure = undefined
              draftChunkBuffer = undefined
            }
          }
          if (toolFailed && isPrecedingChapterPublishGateError(new Error(toolErrorMessage))) {
            const nextSequence = await this.dependencies.chapters.nextChapterSequence(input.projectId)
            this.applyChapterSequenceTodoGate(
              input.projectId,
              input.sessionId,
              nextSequence,
              [input.chapterSequence],
            )
            await noteDiscussBlock(
              "chapter_sequence_publish",
              discussChapterSequenceGateHint(nextSequence, [input.chapterSequence]),
              { source: toolArtifact.data },
            )
          }
          if (toolRequest.name === "conversation_archive" && toolRequest.action === "invoke") {
            // Historical text is call-scoped data. Keep it available during this turn only.
            archiveResults.push({
              messageId: this.dependencies.createId(),
              sequence: (storedContext.at(-1)?.sequence ?? 0) + archiveResults.length + 1,
              role: "user",
              kind: "phase_instruction",
              content: JSON.stringify(toolResult),
            })
          } else {
            const transitionHint = toolFailed || toolRequest.action !== "invoke" ? undefined
              : discussWriteTransitionHint(toolRequest.name, toolResult, independentMaterials, scopedComposeIntent(input.writeScope))
            await this.dependencies.conversation.appendDiscussContextMessages({
              sessionId: input.sessionId,
              projectId: input.projectId,
              createdAtMs: this.dependencies.now(),
              messages: [
                { role: "system", kind: "phase_instruction", content: JSON.stringify(toolResult) },
                ...(transitionHint === undefined ? [] : [{
                  role: "system", kind: "phase_instruction", content: transitionHint,
                }] as const),
              ],
            })
          }
          // The next model round must see the result it is expected to act on.
          storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
          if (userDeclinedTool) {
            return await stopDiscussLoop(`已取消工具 ${toolRequest.name} 的执行。`)
          }
          if (toolResult.code === "tool_unavailable" && unavailableChapterTool) {
            unavailableChapterToolAttempts += 1
            await noteDiscussBlock("chapter_tool_unavailable", renderRuntimePrompt("discuss-repairs", "chapter-tool-unavailable", {
              toolName: toolRequest.name,
            }))
            // A fixed per-turn permission cannot be repaired by changing parameters or tools.
            // Give one follow-up chance to answer normally before stopping, independent of the no-progress setting.
            if (unavailableChapterToolAttempts >= 2) {
              return await stopDiscussLoop("本轮反复请求未开放的章节工具，已停止重试。请检查当前章节和写入范围后，再发起明确的修改请求或继续讨论。")
            }
          } else if (toolFailed && !isPrecedingChapterPublishGateError(new Error(toolErrorMessage))) {
            await noteDiscussBlock(
              "tool_failed",
              renderRuntimePrompt("discuss-repairs", "tool-failed-without-result", { toolName: toolRequest.name, reason: toolErrorMessage || "工具执行失败" }),
            )
          }
          if (toolResult.status === "reference_imported" || toolResult.status === "character_updated"
            || toolResult.status === "file_written" || toolResult.status === "file_edited") {
            // Imports add files mid-send. Both the next model request and the
            // read executor must use the refreshed inventory, not the bootstrap snapshot.
            catalog = await this.dependencies.catalog.createSnapshot({
              snapshotId: this.dependencies.createId(),
              projectId: input.projectId,
              workspaceRootRef: input.workspaceRootRef,
              generatedAtMs: this.dependencies.now(),
            })
          }
          if (!toolFailed && toolRequest.action === "describe") {
            const previousDescription = visibleMessages.flatMap((message) => {
              if (message.role !== "system" || message.kind !== "phase_instruction") return []
              try {
                const result = JSON.parse(message.content)
                return result?.protocol === "synopsis-tools-v1" && result.name === toolRequest.name
                  && result.action === "describe" && result.status === "described"
                  ? [result] : []
              } catch { return [] }
            }).at(-1)
            await recordStepOutcome(`tool:${toolRequest.name}:describe_no_progress`,
              previousDescription !== undefined && digest(previousDescription) === digest(toolResult)
                ? "工具说明未变化，重复读取没有产生实际进展；应执行工具或交付结果" : undefined)
          } else if (!toolFailed && toolRequest.action === "invoke") {
            await recordStepOutcome(`tool:${toolRequest.name}:describe_no_progress`)
          }
          await recordStepOutcome(`tool:${toolRequest.name}:${toolRequest.action}`,
            toolFailed ? toolErrorMessage || "工具执行失败" : undefined)
          if (!toolFailed && toolRequest.name === "todo_write" && toolRequest.action === "invoke") {
            await recordStepOutcome("todo_required")
            if (discussTodosAreSettled(synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos)) {
              await recordStepOutcome("todo_incomplete")
            }
          }
          synopsisConversationStreamHub.setContent(input.projectId, "", this.dependencies.now())
          if (toolRequest.name === "todo_write") {
            consecutiveTodoWrites += 1
            // The initial describe fetches a contract; later calls must change the plan or do real work.
            if (toolRequest.action === "invoke" || consecutiveTodoWrites > 1) {
              todoNoProgressStreak = advanceTodoNoProgressStreak(
                todoNoProgressStreak,
                todosBeforeTool,
                synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos,
              )
              if (toolRequest.action === "invoke") {
                await recordStepOutcome("todo_no_progress", todoNoProgressStreak > 0
                  ? "任务清单没有变化，未推进实际工作" : undefined)
                if (noProgressGuardEnabled && todoNoProgressStreak === noProgressGuardLimit - 1) {
                  todoLoopRepairIssued = true
                  autoContinueBlocked = true
                  await noteDiscussBlock("todo_no_progress", DISCUSS_TODO_NO_PROGRESS_HINT)
                }
              }
            }
            if (
              noProgressGuardEnabled
              && shouldStopTodoWriteLoop(
                todoNoProgressStreak, todoLoopRepairIssued, consecutiveTodoWrites, noProgressGuardLimit,
              )
            ) {
              return await stopDiscussLoop("任务清单连续重复更新，修复提示后仍未推进，已暂停自动推进。已保存结果与未完成任务均已保留，请检查阻塞原因后重试。")
            }
            if (
              noProgressGuardEnabled
              && shouldIssueTodoLoopRepair(
                todoNoProgressStreak, todoLoopRepairIssued, consecutiveTodoWrites, noProgressGuardLimit,
              )
            ) {
              todoLoopRepairIssued = true
              autoContinueBlocked = true
              await noteDiscussBlock("todo_no_progress", DISCUSS_TODO_NO_PROGRESS_HINT)
            }
          }
        } catch (error) {
          synopsisConversationStreamHub.upsertToolRun(input.projectId, {
            runId: toolRunId,
            name: toolRequest.name,
            action: toolRequest.action,
            ...(toolRequest.arguments === undefined ? {} : { arguments: toolRequest.arguments }),
            status: "failed",
            resultSummary: error instanceof Error ? error.message : String(error),
            round: toolRound,
          }, this.dependencies.now())
          await noteDiscussBlock(
            "tool_failed",
            renderRuntimePrompt("discuss-repairs", "tool-failed", { toolName: toolRequest.name, reason: (error instanceof Error ? error.message : String(error)).slice(0, 800) }),
          )
          throw error
        } finally {
          clearInterval(cancellationPoll)
        }
        attempt += 1
        continue
      }
      if (parsedResult.outcome !== "request_read" || requestedReads.length === 0) {
        const artifact = synopsisDiscussArtifactSchema.safeParse(parsedResult.artifact)
        if (!artifact.success) {
          if (!input.composeText && missingArtifactRetries < 2 && remainingCalls > 0) {
            missingArtifactRetries += 1
            const zodHint = artifact.error.issues
              .slice(0, 3)
              .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
              .join("；")
            await noteDiscussBlock(
              "invalid_artifact",
              zodHint.includes("toolRequest")
                ? discussPhaseContractRepairHint(zodHint)
                : renderRuntimePrompt("discuss-repairs", "artifact-invalid", { validationIssues: zodHint }),
            )
            attempt += 1
            continue
          }
          const message = "模型未返回完整讨论结果（缺少 artifact）。请重试发送。"
          await noteDiscussBlock("missing_artifact", message)
          throw new SynopsisInvalidStateError(message)
        }
        if (input.readOnlyCompose === true) return respondFromHost({ content: artifact.data.assistantMessage })
        artifact.data = synopsisDiscussArtifactSchema.parse(restoreDiscussWrites(pendingWrites, artifact.data, input.chapterSequence))
        if (input.writeScope === undefined || input.writeScope.focus === true) {
          artifact.data = prepareUserFocusTransition(artifact.data, input.chapterSequence, input.userMessage)
        }
        const switchingAtUserRequest = (input.writeScope === undefined || input.writeScope.focus === true)
          && isCurrentUserFocusChange(artifact.data.focusChange, input.userMessage)
          && artifact.data.focusChange?.chapterSequence !== input.chapterSequence
        const hasFocusDraftProposal = artifact.data.chapterDraftProposal !== undefined
          || artifact.data.chapterDraftProposals?.some((proposal) => proposal.chapterSequence === input.chapterSequence) === true
        if (!independentMaterials && !switchingAtUserRequest && latestToolDraft === undefined && !hasFocusDraftProposal
          && (draftToolFailure !== undefined || draftChunkBuffer !== undefined)) {
          if (draftToolWrapUpRetried || remainingCalls <= 0 || budgetGraceUsed) {
            return await stopDiscussLoop("本轮没有生成可保存的完整草稿，已暂停自动推进。")
          }
          draftToolWrapUpRetried = true
          const next = draftChunkBuffer === undefined
            ? "按最近的草稿工具错误纠正参数或正文，并重新提交。"
            : `请继续调用本轮目录中的草稿写入工具，mode=chunk、chunkIndex=${String(draftChunkBuffer.nextIndex)}；完整正文达到字数要求后再设 done=true。也可用 mode=full 替换当前暂存。`
          await noteDiscussBlock("draft_tool_incomplete", `${unfinishedDraftToolNote()}\n${next}`, { held: true })
          attempt += 1
          continue
        }
        const scopeIssues = input.writeScope === undefined || switchingAtUserRequest || input.volumePlanning?.ready === false
          ? []
          : assessDiscussWriteScope(
            input.writeScope,
            artifact.data,
            input.chapterSequence,
            latestToolDraft !== undefined,
            input.volumePlanning,
            chapterRenamedViaTool,
            independentMaterials,
            verifiedOutlinePatch,
          )
        if (scopeIssues.length > 0) {
          const message = scopeIssues.join("；")
          if (writeScopeRetries >= 1 || remainingCalls <= 0 || budgetGraceUsed) {
            return await stopDiscussLoop(`本轮未交齐通过校验的写入结果。${message}`)
          }
          if (!focusedMaterialTurn) pendingWrites = undefined
          await noteDiscussBlock("planning_write_scope", renderRuntimePrompt("discuss-repairs", "write-scope", { issues: message }), { source: artifact.data })
          writeScopeRetries += 1
          attempt += 1
          continue
        }
        const draftLengthIssues = discussDraftProposalLengthIssues(artifact.data, input.chapterSequence, input.presentation)
        if (draftLengthIssues.length > 0) {
          const message = draftLengthIssues.join("；")
          if (draftLengthRetries >= 1 || remainingCalls <= 0 || budgetGraceUsed) {
            return await stopDiscussLoop(`未保存本次草稿提案。${message}。`)
          }
          pendingWrites = retainDiscussWrites({ ...artifact.data, chapterDraftProposal: undefined, chapterDraftProposals: undefined })
          await noteDiscussBlock("draft_word_count", renderRuntimePrompt("discuss-repairs", "draft-word-count", { issues: message }), { held: true })
          draftLengthRetries += 1
          attempt += 1
          continue
        }
        pendingWrites = undefined
        if (input.volumePlanning?.ready === false) {
          const volumePlanMeta = artifact.data.volumePlanMeta
          const volumeSynopsis = artifact.data.volumeSynopsis
          const arcPlan = artifact.data.arcPlan
          const completeVolumePlan = volumePlanMeta?.targetChapterCount !== undefined
            && volumePlanMeta.targetWordCount !== undefined
            && volumeSynopsis !== undefined
            && volumeSynopsis.markdown.trim().length > 0
            && arcPlan !== undefined
            && arcPlan.markdown.trim().length > 0
          if (!completeVolumePlan && missingVolumePlanRetries < 1 && remainingCalls > 0) {
            await noteDiscussBlock(
              "volume_plan_required",
              firstVolumeText
                ? "请补齐卷规划的三个文本块：<compose-volume-synopsis>、<compose-volume-outline>、<compose-volume-meta>。"
                : renderRuntimePrompt("discuss-repairs", "volume-plan-required"),
              { source: artifact.data },
            )
            missingVolumePlanRetries += 1
            attempt += 1
            continue
          }
          if (completeVolumePlan && input.workStyleGate === undefined) {
            const settings = sanitizeCreationDeskSettings({
              update: artifact.data.creationDeskSettings,
              availableDescriptionRulePaths,
              availableProseStylePaths,
              availableNovelMajorCategoryRulePaths,
              availableNovelSubcategoryRulePaths,
            })
            const completeSettings = settings?.descriptionRulePath !== undefined
              && settings.proseStyleRulePath !== undefined
              && settings.minimumWordCount !== undefined
              && settings.maximumWordCount !== undefined
              && settings.boundaryPace !== undefined
              && settings.causalityFocus !== undefined
            if (!completeSettings) {
              if (missingCreationDeskSettingsRetries >= 1 || remainingCalls <= 0) {
                const message = "卷规划未完成：AI 未返回有效的写作设置结构化字段，控件没有切换。请重试卷规划。"
                await noteDiscussBlock("creation_desk_settings", message, { source: artifact.data })
                throw new SynopsisInvalidStateError(message)
              }
              missingCreationDeskSettingsRetries += 1
              pendingWrites = retainDiscussWrites(artifact.data)
              await noteDiscussBlock(
                "creation_desk_settings",
                firstVolumeText
                  ? "已保留卷规划。请补齐 <writing-settings> 文本块，使用本轮指定的键值格式和真实规则路径。"
                  : renderRuntimePrompt("discuss-repairs", "creation-desk-settings-required"),
                { source: artifact.data, held: true },
              )
              attempt += 1
              continue
            }
          }
        }
        if (input.workStyleGate !== undefined) {
          const validStylePaths = availableProseStylePaths.map((path) => path.replaceAll("\\", "/"))
          const validMajorCategoryPaths = new Set(availableNovelMajorCategoryRulePaths.map((path) => path.replaceAll("\\", "/")))
          const validSubcategoryPaths = new Set(availableNovelSubcategoryRulePaths.map((path) => path.replaceAll("\\", "/")))
          const recommendations = (artifact.data.choices ?? []).filter((choice) => (
            choice.action === "continue_discuss"
            && choice.workStyleSelection !== undefined
            && validStylePaths.includes(choice.workStyleSelection.proseStyleRulePath.replaceAll("\\", "/"))
            && validMajorCategoryPaths.has(choice.workStyleSelection.novelMajorCategoryRulePath.replaceAll("\\", "/"))
            && validSubcategoryPaths.has(choice.workStyleSelection.novelSubcategoryRulePath.replaceAll("\\", "/"))
          ))
          if (input.workStyleGate.status === "awaiting_choice") {
            const requiredRecommendations = Math.min(2, validStylePaths.length, validMajorCategoryPaths.size, validSubcategoryPaths.size)
            if (recommendations.length < requiredRecommendations) {
              await recordStepOutcome("style_recommendations", "风格候选未通过门禁，缺少有效的推荐选项")
              await noteDiscussBlock(
                "style_recommendations",
                renderRuntimePrompt("discuss-repairs", "style-recommendations-required"),
                { source: artifact.data },
              )
              attempt += 1
              continue
            }
          } else {
            const styleWrite = artifact.data.presentationWrites?.find((write) => (
              write.relativePath.replaceAll("\\", "/").replace(/^\.\//u, "") === WORK_STYLE_RULE_PATH
            ))
            const selectedPath = input.workStyleGate.selectedProseStylePath?.replaceAll("\\", "/")
            const styleWriteApproved = styleWrite !== undefined
              && selectedPath !== undefined
              && styleWrite.markdown.includes(selectedPath)
              && assessWorkStyleMarkdown(styleWrite.markdown).complete
            if (!styleWriteApproved && recommendations.length < Math.min(2, validStylePaths.length, validMajorCategoryPaths.size, validSubcategoryPaths.size)) {
              await recordStepOutcome("style_write", "作品风格写入未通过门禁")
              await noteDiscussBlock(
                "style_write",
                renderRuntimePrompt("discuss-repairs", "style-write-required", { selectedPath: selectedPath ?? "（缺失）", workStylePath: WORK_STYLE_RULE_PATH }),
                { source: artifact.data },
              )
              attempt += 1
              continue
            }
          }
          await recordStepOutcome("style_recommendations")
          await recordStepOutcome("style_write")
        }
        const turnTodos = synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos
        if (!focusedMaterialTurn && input.workStyleGate === undefined
          && discussArtifactRequiresTodos(artifact.data)
          && !discussTurnHasTodos(turnTodos)
          && todoRequiredRepairs < 2
          && remainingCalls > 0) {
          todoRequiredRepairs += 1
          pendingWrites = retainDiscussWrites(artifact.data)
          await noteDiscussBlock("todo_required", DISCUSS_TODO_REQUIRED_HINT, { source: artifact.data, held: true })
          attempt += 1
          continue
        }
        // Auto / Accept edits: do not end the turn with open todos (AI owns the list).
        // Plan mode may leave the checklist open as the deliverable plan.
        // continueTurn hands the open items to the auto-continued next turn.
        if (
          !focusedMaterialTurn && (input.agentMode ?? "auto") !== "plan"
          && artifact.data.continueTurn !== true
          && input.workStyleGate === undefined
          && discussTurnHasTodos(turnTodos)
          && !discussTodosAreSettled(turnTodos)
          && !todoLoopRepairIssued
        ) {
          if (!hasExplicitCallLimit && todoIncompleteRepairs >= 8) {
            return await stopDiscussLoop("任务清单连续未结清且模型未再更新，已暂停自动推进。已保存结果与未完成任务均已保留，请检查阻塞原因后重试。")
          }
          todoIncompleteRepairs += 1
          await recordStepOutcome("todo_incomplete", DISCUSS_TODO_INCOMPLETE_HINT)
          pendingWrites = retainDiscussWrites(artifact.data)
          await noteDiscussBlock("todo_incomplete", DISCUSS_TODO_INCOMPLETE_HINT, { source: artifact.data, held: true })
          attempt += 1
          continue
        }
        // Process gate: hook schedule (起势章/兑现章) — let the model fill it in instead of failing on apply.
        if (artifact.data.goalProposals !== undefined && artifact.data.goalProposals.length > 0 && goalScheduleRepairs < 2) {
          const scheduleIssues = await this.dependencies.goals.auditProposalSchedules(
            input.projectId,
            artifact.data.goalProposals,
          )
          if (scheduleIssues.length > 0) {
            goalScheduleRepairs += 1
            runtimeLog("info", "synopsis-conversation", "goal_schedule.gate_retry", {
              projectId: input.projectId,
              sessionId: input.sessionId,
              issues: scheduleIssues.length,
            })
            await noteDiscussBlock("goal_schedule", renderRuntimePrompt("discuss-repairs", "goal-schedule", {
              issues: scheduleIssues.map((issue) => `- ${issue}`).join("\n"),
            }), { source: artifact.data })
            attempt += 1
            continue
          }
        }
        // Process gate: cannot open draft N+k before chapter N is published — auto-defer / self-correct.
        const nextDraftSequence = await this.dependencies.chapters.nextChapterSequence(input.projectId)
        const indexedSequences = new Set(
          (await this.dependencies.chapterIndex.list(input.projectId)).map((chapter) => chapter.sequence),
        )
        const rawDraftProposals = artifact.data.chapterDraftProposals
        const focusDraftRequested = artifact.data.chapterDraftProposal !== undefined
        const currentVolumeSynopsisPlan = artifact.data.volumeChapterPlans?.find((plan) => (
          plan.chapterSequence === input.chapterSequence && hasPlanningContent(plan.synopsisBody, true)
        ))
        const currentVolumeOutlinePlan = artifact.data.volumeChapterPlans?.find((plan) => (
          plan.chapterSequence === input.chapterSequence && hasPlanningContent(plan.outlineBody, false)
        ))
        const missingRequiredSynopsisArtifact = artifact.data.planningWriteIntent?.synopsis !== undefined
          && !switchingAtUserRequest
          && !hasPlanningContent(artifact.data.synopsisBody ?? "", true)
          && currentVolumeSynopsisPlan === undefined
        if (
          missingRequiredSynopsisArtifact
          && missingSynopsisArtifactRetries < 1
          && !budgetGraceUsed
        ) {
          await noteDiscussBlock("synopsis_required", renderRuntimePrompt("discuss-repairs", "synopsis-required", { chapterSequence: input.chapterSequence }), { source: artifact.data })
          missingSynopsisArtifactRetries += 1
          attempt += 1
          continue
        }
        const missingSynopsisNotice = missingRequiredSynopsisArtifact
          ? `系统状态：第${String(input.chapterSequence)}章剧情梗概没有收到可保存的结构化内容，文件仍未写入；细纲和正文草稿不能越过梗概门禁。`
          : undefined
        const missingRequiredOutlineArtifact = artifact.data.planningWriteIntent?.outline !== undefined
          && !switchingAtUserRequest
          && hasPlanningContent(input.synopsisMarkdown, true)
          && !hasPlanningContent(artifact.data.outlineBody ?? "", false)
          && artifact.data.bodyEdits === undefined
          && currentVolumeOutlinePlan === undefined
        if (
          missingRequiredOutlineArtifact
          && missingOutlineArtifactRetries < 1
          && !budgetGraceUsed
        ) {
          await noteDiscussBlock("outline_required", renderRuntimePrompt("discuss-repairs", "outline-required", { chapterSequence: input.chapterSequence }), { source: artifact.data })
          missingOutlineArtifactRetries += 1
          attempt += 1
          continue
        }
        const draftSequences = [
          ...(rawDraftProposals?.map((proposal) => proposal.chapterSequence) ?? []),
          ...(focusDraftRequested ? [input.chapterSequence] : []),
        ]
        const { deferred: deferredDraftSequences } = partitionChapterDraftSequences(
          draftSequences,
          nextDraftSequence,
          indexedSequences,
        )
        const draftProposalRequired = !switchingAtUserRequest
          && input.writeScope?.volumeDrafts !== true
          && artifact.data.planningWriteIntent?.draft === "write"
        const hasCurrentChapterDraftProposal = artifact.data.chapterDraftProposal !== undefined
          && artifact.data.chapterDraftProposal.body.trim().length > 0
          || (rawDraftProposals?.some((proposal) => (
            proposal.chapterSequence === input.chapterSequence && proposal.body.trim().length > 0
          )) ?? false)
          || latestToolDraft !== undefined
        const missingRequiredDraftProposal = draftProposalRequired && !hasCurrentChapterDraftProposal
        if (missingRequiredDraftProposal && missingDraftProposalRetries < 1 && !budgetGraceUsed) {
          await noteDiscussBlock("draft_required", renderRuntimePrompt("discuss-repairs", "draft-required", { chapterSequence: input.chapterSequence }), { source: artifact.data })
          missingDraftProposalRetries += 1
          attempt += 1
          continue
        }
        const missingDraftNotice = missingRequiredDraftProposal
          ? `系统状态：模型未返回第${String(input.chapterSequence)}章的有效结构化草稿提案，正文没有写入草稿版本。请重试「按细纲写正文」。`
          : undefined
        const allowedDraftProposals = rawDraftProposals?.filter((proposal) => (
          indexedSequences.has(proposal.chapterSequence) || proposal.chapterSequence <= nextDraftSequence
        ))
        const focusDraftAllowed = !focusDraftRequested
          || indexedSequences.has(input.chapterSequence)
          || input.chapterSequence <= nextDraftSequence
        let deferredDraftNotice: string | undefined
        if (deferredDraftSequences.length > 0) {
          this.applyChapterSequenceTodoGate(
            input.projectId,
            input.sessionId,
            nextDraftSequence,
            deferredDraftSequences,
          )
          const gateHint = discussChapterSequenceGateHint(nextDraftSequence, deferredDraftSequences)
          await this.dependencies.conversation.appendDiscussContextMessages({
            sessionId: input.sessionId,
            projectId: input.projectId,
            createdAtMs: this.dependencies.now(),
            messages: [{
              role: "system",
              kind: "phase_instruction",
              content: JSON.stringify({
                protocol: "discuss-gate-v1",
                gate: "chapter_sequence_publish",
                nextSequence: nextDraftSequence,
                deferredSequences: deferredDraftSequences,
                message: gateHint,
              }),
            }],
          })
          storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
          const hadDraftIntent = focusDraftRequested
            || (rawDraftProposals !== undefined && rawDraftProposals.length > 0)
          const allowedAnyDraft = (focusDraftRequested && focusDraftAllowed)
            || (allowedDraftProposals !== undefined && allowedDraftProposals.length > 0)
            || latestToolDraft !== undefined
          if (shouldRetryDeferredChapterDraft({
            hadDraftIntent,
            hasAllowedDraft: allowedAnyDraft,
            deferredSequences: deferredDraftSequences,
            remainingCalls,
          })) {
            repairHints.push([
              gateHint,
              renderRuntimePrompt("discuss-repairs", "draft-sequence", { chapterSequence: input.chapterSequence }),
            ].join("\n"))
            runtimeLog("warn", "synopsis-conversation", "chapter_sequence.gate_retry", {
              projectId: input.projectId,
              sessionId: input.sessionId,
              nextSequence: nextDraftSequence,
              deferredSequences: deferredDraftSequences,
            })
            remainingCalls -= 1
            attempt += 1
            continue
          }
          if (hadDraftIntent && !allowedAnyDraft) {
            const deferredLabels = [...new Set(deferredDraftSequences)].sort((a, b) => a - b)
              .map((sequence) => `第${String(sequence)}章`).join("、")
            deferredDraftNotice = `系统状态：本轮只收到${deferredLabels}的草稿提案，顺序门禁已拒绝，当前焦点第${String(input.chapterSequence)}章没有生成或保存正文草稿。`
          }
        }

        const finalAssistantMessage = missingSynopsisNotice !== undefined
          ? missingSynopsisNotice
          : [originalWorkFallbackNotice, artifact.data.assistantMessage, deferredDraftNotice, missingDraftNotice,
              hasFocusDraftProposal ? undefined : unfinishedDraftToolNote()]
              .filter((part): part is string => part !== undefined)
              .join("\n\n")
        synopsisConversationStreamHub.setContent(input.projectId, finalAssistantMessage, this.dependencies.now())
        synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
          ...(accumulatedReasoning.length === 0 ? {} : { thinking: accumulatedReasoning }),
          content: finalAssistantMessage,
        })
        return finalizeDiscussReturn(input.projectId, latestBudgetAdvisory, {
          content: finalAssistantMessage,
          ...(autoContinueBlocked ? { autoContinueBlocked: true } : {}),
          availableProseStylePaths,
          availableDescriptionRulePaths,
          availableNovelMajorCategoryRulePaths,
          availableNovelSubcategoryRulePaths,
          ...(accumulatedReasoning.length === 0 ? {} : { reasoningContent: accumulatedReasoning }),
          ...(artifact.data.chapterTitle === undefined ? {} : { chapterTitle: artifact.data.chapterTitle }),
          ...(artifact.data.titleAlignTarget === undefined
            ? {}
            : { titleAlignTarget: artifact.data.titleAlignTarget }),
          ...(artifact.data.volumeFolderName === undefined
            ? {}
            : { volumeFolderName: artifact.data.volumeFolderName }),
          ...(artifact.data.synopsisBody === undefined ? {} : { synopsisBody: artifact.data.synopsisBody }),
          ...((artifact.data.planningWriteIntent === undefined && !latestToolDraftUnchanged)
            ? {}
            : {
                planningWriteIntent: {
                  ...(artifact.data.planningWriteIntent ?? {}),
                  ...(latestToolDraftUnchanged ? { draft: "write" as const } : {}),
                },
              }),
          ...(artifact.data.outlineBody === undefined ? {} : { outlineBody: artifact.data.outlineBody }),
          ...(artifact.data.bodyEdits === undefined
            ? {}
            : {
                bodyEdits: {
                  target: artifact.data.bodyEdits.target,
                  ...(artifact.data.bodyEdits.baseDigest === undefined
                    ? {}
                    : { baseDigest: artifact.data.bodyEdits.baseDigest }),
                  ops: artifact.data.bodyEdits.ops,
                },
              }),
          ...mapArtifactChapterDraftProposal(focusDraftAllowed ? artifact.data.chapterDraftProposal : undefined),
          ...mapArtifactChapterDraftProposals(allowedDraftProposals),
          ...mapArtifactVolumeChapterPlans(artifact.data.volumeChapterPlans),
          ...(artifact.data.volumePlanMeta === undefined ? {} : { volumePlanMeta: artifact.data.volumePlanMeta }),
          ...(artifact.data.creationDeskSettings === undefined
            ? {}
            : { creationDeskSettings: artifact.data.creationDeskSettings }),
          ...draftReceipt(),
          ...mapArtifactFocusChange(artifact.data.focusChange),
          ...(artifact.data.continueTurn === true ? { continueTurn: true } : {}),
          ...(artifact.data.choices === undefined ? {} : { choices: artifact.data.choices }),
          ...(artifact.data.stagingDelta === undefined
            ? {}
            : { stagingDelta: mapSynopsisStagingDelta(artifact.data.stagingDelta) }),
          ...(artifact.data.stagingPromote === undefined
            ? {}
            : { stagingPromote: mapSynopsisStagingPromote(artifact.data.stagingPromote) }),
          ...(artifact.data.presentationWrites !== undefined
            ? { presentationWrites: mapSynopsisPresentationWrites(artifact.data.presentationWrites) }
            : {}),
          ...(artifact.data.arcPlan === undefined
            ? {}
            : { arcPlanMarkdown: artifact.data.arcPlan.markdown }),
          ...(artifact.data.volumeSynopsis === undefined
            ? {}
            : { volumeSynopsisMarkdown: artifact.data.volumeSynopsis.markdown }),
          ...(artifact.data.goalProposals === undefined
            ? {}
            : {
                goalProposals: artifact.data.goalProposals.map((proposal) => ({
                  payload: proposal.payload,
                  ...(proposal.reason === undefined ? {} : { reason: proposal.reason }),
                })),
              }),
        })
      }

      if (!focusedMaterialTurn) {
        await releaseHeldWrites(renderRuntimePrompt("discuss-repairs", "release-held-on-read"))
      }
      if (retrievalRounds >= maxRetrievalRounds || budgetGraceUsed) {
        runtimeLog("warn", "synopsis-conversation", "retrieval.exhausted", {
          projectId: input.projectId,
          sessionId: input.sessionId,
          attempt,
          requestedReadCount: requestedReads.length,
        })
        if (input.writeScope !== undefined) {
          return await stopDiscussLoop("本轮读取预算已用完，模型仍在请求资料，未提交可验证的写入结果。")
        }
        const artifact = synopsisDiscussArtifactSchema.safeParse(parsedResult.artifact)
        if (artifact.success) {
          artifact.data = prepareUserFocusTransition(artifact.data, input.chapterSequence, input.userMessage)
          const draftLengthIssues = discussDraftProposalLengthIssues(artifact.data, input.chapterSequence, input.presentation)
          if (draftLengthIssues.length > 0) {
            return await stopDiscussLoop(`本轮读取预算已用完，未保存本次草稿提案。${draftLengthIssues.join("；")}。`)
          }
          const switchingAtUserRequest = isCurrentUserFocusChange(artifact.data.focusChange, input.userMessage)
            && artifact.data.focusChange?.chapterSequence !== input.chapterSequence
          const nextDraftSequence = await this.dependencies.chapters.nextChapterSequence(input.projectId)
          const indexedSequences = new Set(
            (await this.dependencies.chapterIndex.list(input.projectId)).map((chapter) => chapter.sequence),
          )
          const rawDraftProposals = artifact.data.chapterDraftProposals
          const focusDraftRequested = artifact.data.chapterDraftProposal !== undefined
          const draftSequences = [
            ...(rawDraftProposals?.map((proposal) => proposal.chapterSequence) ?? []),
            ...(focusDraftRequested ? [input.chapterSequence] : []),
          ]
          const { deferred: deferredDraftSequences } = partitionChapterDraftSequences(
            draftSequences,
            nextDraftSequence,
            indexedSequences,
          )
          const draftProposalRequired = !switchingAtUserRequest
            && artifact.data.planningWriteIntent?.draft === "write"
          const currentVolumeSynopsisPlan = artifact.data.volumeChapterPlans?.find((plan) => (
            plan.chapterSequence === input.chapterSequence && hasPlanningContent(plan.synopsisBody, true)
          ))
          const missingSynopsisNotice = artifact.data.planningWriteIntent?.synopsis !== undefined
            && !switchingAtUserRequest
            && !hasPlanningContent(artifact.data.synopsisBody ?? "", true)
            && currentVolumeSynopsisPlan === undefined
            ? `系统状态：第${String(input.chapterSequence)}章剧情梗概没有收到可保存的结构化内容，文件仍未写入；细纲和正文草稿不能越过梗概门禁。`
            : undefined
          const currentVolumeOutlinePlan = artifact.data.volumeChapterPlans?.find((plan) => (
            plan.chapterSequence === input.chapterSequence && hasPlanningContent(plan.outlineBody, false)
          ))
          const missingOutlineNotice = artifact.data.planningWriteIntent?.outline !== undefined
            && !switchingAtUserRequest
            && hasPlanningContent(input.synopsisMarkdown, true)
            && !hasPlanningContent(artifact.data.outlineBody ?? "", false)
            && artifact.data.bodyEdits === undefined
            && currentVolumeOutlinePlan === undefined
            ? `系统状态：模型未返回第${String(input.chapterSequence)}章的有效结构化细纲，细纲文件仍未写入；正文草稿不能越过细纲门禁。`
            : undefined
          const hasCurrentChapterDraftProposal = artifact.data.chapterDraftProposal !== undefined
            && artifact.data.chapterDraftProposal.body.trim().length > 0
            || (rawDraftProposals?.some((proposal) => (
              proposal.chapterSequence === input.chapterSequence && proposal.body.trim().length > 0
            )) ?? false)
          const missingDraftNotice = draftProposalRequired
            && !hasCurrentChapterDraftProposal
            && latestToolDraft === undefined
            ? `系统状态：模型未返回第${String(input.chapterSequence)}章的有效结构化草稿提案，正文没有写入草稿版本。请重试「按细纲写正文」。`
            : undefined
          const allowedDraftProposals = rawDraftProposals?.filter((proposal) => (
            indexedSequences.has(proposal.chapterSequence) || proposal.chapterSequence <= nextDraftSequence
          ))
          const focusDraftAllowed = !focusDraftRequested
            || indexedSequences.has(input.chapterSequence)
            || input.chapterSequence <= nextDraftSequence
          const hasAllowedDraft = (focusDraftRequested && focusDraftAllowed)
            || (allowedDraftProposals !== undefined && allowedDraftProposals.length > 0)
          const hasDraftIntent = focusDraftRequested || (rawDraftProposals?.length ?? 0) > 0
          const gateNotice = hasDraftIntent && deferredDraftSequences.length > 0 && !hasAllowedDraft
            ? `系统状态：草稿提案${[...new Set(deferredDraftSequences)].sort((a, b) => a - b).map((sequence) => `第${String(sequence)}章`).join("、")}未通过章节顺序门禁，当前焦点第${String(input.chapterSequence)}章没有生成或保存正文草稿。`
            : undefined

        const finalAssistantMessage = missingSynopsisNotice !== undefined
            ? missingSynopsisNotice
          : missingOutlineNotice !== undefined
            ? missingOutlineNotice
            : [originalWorkFallbackNotice, artifact.data.assistantMessage, gateNotice, missingDraftNotice]
                .filter((part): part is string => part !== undefined)
                .join("\n\n")
          synopsisConversationStreamHub.setContent(input.projectId, finalAssistantMessage, this.dependencies.now())
          synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
            ...(accumulatedReasoning.length === 0 ? {} : { thinking: accumulatedReasoning }),
            content: finalAssistantMessage,
          })
          return finalizeDiscussReturn(input.projectId, latestBudgetAdvisory, {
            content: finalAssistantMessage,
            ...(autoContinueBlocked ? { autoContinueBlocked: true } : {}),
            availableProseStylePaths,
            availableDescriptionRulePaths,
            availableNovelMajorCategoryRulePaths,
            availableNovelSubcategoryRulePaths,
            ...(accumulatedReasoning.length === 0 ? {} : { reasoningContent: accumulatedReasoning }),
            ...(artifact.data.chapterTitle === undefined ? {} : { chapterTitle: artifact.data.chapterTitle }),
            ...(artifact.data.titleAlignTarget === undefined
              ? {}
              : { titleAlignTarget: artifact.data.titleAlignTarget }),
            ...(artifact.data.volumeFolderName === undefined
              ? {}
              : { volumeFolderName: artifact.data.volumeFolderName }),
            ...(artifact.data.synopsisBody === undefined ? {} : { synopsisBody: artifact.data.synopsisBody }),
            ...(artifact.data.planningWriteIntent === undefined
              ? {} : { planningWriteIntent: artifact.data.planningWriteIntent }),
            ...(artifact.data.outlineBody === undefined ? {} : { outlineBody: artifact.data.outlineBody }),
            ...(artifact.data.bodyEdits === undefined
              ? {}
              : {
                  bodyEdits: {
                    target: artifact.data.bodyEdits.target,
                    ...(artifact.data.bodyEdits.baseDigest === undefined
                      ? {}
                      : { baseDigest: artifact.data.bodyEdits.baseDigest }),
                    ops: artifact.data.bodyEdits.ops,
                  },
                }),
            ...mapArtifactChapterDraftProposal(focusDraftAllowed ? artifact.data.chapterDraftProposal : undefined),
            ...mapArtifactChapterDraftProposals(allowedDraftProposals),
            ...mapArtifactVolumeChapterPlans(artifact.data.volumeChapterPlans),
            ...(artifact.data.volumePlanMeta === undefined ? {} : { volumePlanMeta: artifact.data.volumePlanMeta }),
            ...(artifact.data.creationDeskSettings === undefined
              ? {}
              : { creationDeskSettings: artifact.data.creationDeskSettings }),
            ...draftReceipt(),
            ...mapArtifactFocusChange(artifact.data.focusChange),
            ...(artifact.data.continueTurn === true ? { continueTurn: true } : {}),
            ...(artifact.data.choices === undefined ? {} : { choices: artifact.data.choices }),
            ...(artifact.data.stagingDelta === undefined
              ? {}
              : { stagingDelta: mapSynopsisStagingDelta(artifact.data.stagingDelta) }),
            ...(artifact.data.stagingPromote === undefined
              ? {}
              : { stagingPromote: mapSynopsisStagingPromote(artifact.data.stagingPromote) }),
            ...(artifact.data.presentationWrites === undefined
              ? {}
              : { presentationWrites: mapSynopsisPresentationWrites(artifact.data.presentationWrites) }),
            ...(artifact.data.arcPlan === undefined
              ? {}
              : { arcPlanMarkdown: artifact.data.arcPlan.markdown }),
            ...(artifact.data.volumeSynopsis === undefined
              ? {}
              : { volumeSynopsisMarkdown: artifact.data.volumeSynopsis.markdown }),
            ...(artifact.data.goalProposals === undefined
              ? {}
              : {
                  goalProposals: artifact.data.goalProposals.map((proposal) => ({
                    payload: proposal.payload,
                    ...(proposal.reason === undefined ? {} : { reason: proposal.reason }),
                  })),
                }),
          })
        }
        const fallback = finalizeDiscussReturn(
          input.projectId,
          latestBudgetAdvisory,
          {
            ...buildSynopsisDiscussFallbackReturn({
              projectId: input.projectId,
              accumulatedReasoning,
              streamedContent: synopsisConversationStreamHub.peek(input.projectId).content,
            }),
            availableProseStylePaths,
            availableDescriptionRulePaths,
            availableNovelMajorCategoryRulePaths,
            availableNovelSubcategoryRulePaths,
          },
        )
        synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), {
          ...(fallback.reasoningContent === undefined ? {} : { thinking: fallback.reasoningContent }),
          content: fallback.content,
        })
        return fallback
      }

      if (!focusedMaterialTurn && input.workStyleGate === undefined
        && !discussTurnHasTodos(synopsisConversationStreamHub.peek(input.projectId, input.sessionId).todos)
        && todoRequiredRepairs < 2
        && remainingCalls > 0) {
        todoRequiredRepairs += 1
        await noteDiscussBlock("todo_required", DISCUSS_TODO_REQUIRED_HINT)
        attempt += 1
        continue
      }

      consecutiveTodoWrites = 0
      todoNoProgressStreak = 0
      todoLoopRepairIssued = false

      retrievalRounds += 1
      await performReads.call(this, requestedReads, attempt + 1)
      attempt += 1
    }

    // A read is one host tool operation, not a model turn. Both entry points use the same executor.
    async function performReads(this: SynopsisConversationService, requestedReads: readonly import("@starseafolio/contracts").ReadRequest[], searchRound: number) {
      if (process.env.WORLDSEED_LEGACY_GRAPH !== "1") {
        requestedReads = requestedReads.map(read => ({ ...read, query: { ...read.query,
          sourceKinds: read.query.sourceKinds.filter(kind => kind !== "graph" && kind !== "revision"),
          anchorIds: [],
        } })).filter(read => read.query.sourceKinds.length > 0)
      }
      for (const read of requestedReads) {
        const label = synopsisSearchLabel(read)
        synopsisConversationStreamHub.upsertSearch(input.projectId, {
          query: label,
          status: "running",
          round: searchRound,
          ...temporalSearchMeta(read),
        }, this.dependencies.now())
      }

      const webReads = requestedReads.filter((read) => read.query.sourceKinds.includes("web"))
      let webEvidence: TurnReadEvidence[] = []
      if (webReads.length > 0) {
        webEvidence = [...await executeSynopsisWebReads({
          requests: webReads,
          existingEvidence: readEvidence,
          createId: this.dependencies.createId,
          ...(this.dependencies.webResearch === undefined ? {} : { webResearch: this.dependencies.webResearch }),
          localReferences: {
            workspace: this.dependencies.workspace,
            workspaceRootRef: input.workspaceRootRef,
            catalog,
            now: this.dependencies.now,
          },
          ...(settings === undefined ? {} : { settings }),
        })]
      }

      const temporalReads = requestedReads
        .filter((read) => isTemporalReadRequest(read))
        .slice(0, MAX_TEMPORAL_READS_PER_ROUND)
      const workspaceReads = requestedReads.filter((read) => (
        !isTemporalReadRequest(read) && !read.query.sourceKinds.includes("web")
      ))

      const temporalEvidence = await executeSynopsisTemporalReads({
        projectId: input.projectId,
        sessionChapterSequence: chapterSequence,
        workspaceRootRef: input.workspaceRootRef,
        workspace: this.dependencies.workspace,
        catalog,
        requests: temporalReads,
        existingEvidence: readEvidence,
        settingsLineage: this.dependencies.settingsLineage,
        chapterIndex: this.dependencies.chapterIndex,
        documents: this.dependencies.documents,
        internalStore: this.dependencies.internalStore,
        chapterTemporal: this.dependencies.chapterTemporal,
        createId: this.dependencies.createId,
        maxCandidates: settings?.retrieval.maxCandidates ?? defaultProjectSettings.retrieval.maxCandidates,
      })
      readEvidence = [...readEvidence, ...temporalEvidence, ...webEvidence]

      const workspaceEvidence = workspaceReads.length === 0
        ? []
        : await executeSynopsisWorkspaceReads({
          workspace: this.dependencies.workspace,
          workspaceRootRef: input.workspaceRootRef,
          catalog,
          requests: workspaceReads,
          existingEvidence: readEvidence,
          createId: this.dependencies.createId,
          maxCandidates: settings?.retrieval.maxCandidates ?? defaultProjectSettings.retrieval.maxCandidates,
          maxRequestsPerRound: settings?.retrieval.maxRequestsPerRound
            ?? defaultProjectSettings.retrieval.maxRequestsPerRound,
          allowWorkspaceChapterReads: true,
        })
      readEvidence = [...readEvidence, ...workspaceEvidence]
      const newEvidence = [...temporalEvidence, ...webEvidence, ...workspaceEvidence]

      if (originalWorkContext && webEvidence.some((item) => item.ownerKind.startsWith("web:"))) {
        await this.dependencies.conversation.appendDiscussContextMessages({
          sessionId: input.sessionId,
          projectId: input.projectId,
          createdAtMs: this.dependencies.now(),
          messages: [{
            role: "system",
            kind: "phase_instruction",
            content: JSON.stringify({
              protocol: "original-work-evidence-gate-v1",
              stage: "web_attempted",
              matchedEvidenceCount: webEvidence.filter((item) => item.ownerKind === "web:page").length,
            }),
          }],
        })
        storedContext = [...await this.dependencies.conversation.listDiscussContextMessages(input.sessionId)]
      }

      for (const read of requestedReads) {
        const label = synopsisSearchLabel(read)
        const matched = newEvidence.filter((item) => evidenceMatchesRead(item, read))
        const isWeb = read.query.sourceKinds.includes("web")
        const summary = matched.length === 0
          ? (isWeb ? "联网检索无可用证据" : "未命中可读内容")
          : matched.map((item) => {
              if (item.ownerKind === "web:diagnostic") return item.semanticText.slice(0, 2_000)
              if (item.ownerKind.startsWith("web:")) {
                const preview = item.semanticText.split("\n").slice(0, 4).join("\n")
                return `${item.ownerId}（${String(item.semanticText.length)} 字）\n${preview}`
              }
              const temporalNote = item.temporalRole === "as_of" && item.asOfChapterSequence !== undefined
                ? `第${String(item.asOfChapterSequence)}章视角 · `
                : ""
              return `${temporalNote}${item.ownerId}（${item.semanticText.length} 字）`
            }).join("\n")
        synopsisConversationStreamHub.upsertSearch(input.projectId, {
          query: label,
          status: matched.length === 0 || matched.every((item) => item.ownerKind === "web:diagnostic") ? "failed" : "completed",
          resultSummary: summary,
          round: searchRound,
          ...temporalSearchMeta(read),
        }, this.dependencies.now())
      }

      if (newEvidence.length === 0 && webReads.length === 0) {
        retrievalGaps = [
          ...retrievalGaps,
          ...requestedReads.map((read) => ({
            typeId: "system:retrieval-gap" as const,
            requestId: read.requestId,
            expectedEvidence: read.expectedEvidence,
            reason: read.reason,
            query: read.query,
          })),
        ]
        runtimeLog("debug", "synopsis-conversation", "retrieval.no_new_evidence", {
          projectId: input.projectId,
          sessionId: input.sessionId,
          attempt,
          gapCount: requestedReads.length,
        })
      }

      runtimeLog("debug", "synopsis-conversation", "retrieval.round_completed", {
        projectId: input.projectId,
        sessionId: input.sessionId,
        attempt,
        newEvidenceCount: newEvidence.length,
        totalEvidenceCount: readEvidence.length,
      })
      return newEvidence
    }
  }

  private async bootstrapSynopsisEvidence(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    catalog: WorkspaceCatalogSnapshot
    selectedProsePath?: string
    presentation?: Readonly<{
      descriptionRulePath?: string | undefined
      proseStyleRulePath?: string | undefined
      novelMajorCategoryRulePath?: string | undefined
      novelSubcategoryRulePath?: string | undefined
      minimumWordCount: number
      maximumWordCount: number
    }>
  }>): Promise<readonly TurnReadEvidence[]> {
    const bootstrapPaths = ["设定集/readme.md", "参考文件/readme.md", AGENT_MEMORY_INDEX_PATH]
    const descriptionPaths = resolveDescriptionRulePaths(
      input.presentation?.descriptionRulePath,
      input.catalog.entries,
    )
    const prosePath = input.selectedProsePath ?? input.presentation?.proseStyleRulePath?.trim()
    const presentationPaths = [
      ...descriptionPaths,
      ...(prosePath !== undefined && (input.selectedProsePath === undefined
        ? isPresentationRuleMarkdownPath(prosePath) : isProseStyleRulePath(prosePath))
        ? [prosePath]
        : []),
      ...(input.presentation?.novelMajorCategoryRulePath === undefined ? [] : [input.presentation.novelMajorCategoryRulePath]),
      ...(input.presentation?.novelSubcategoryRulePath === undefined ? [] : [input.presentation.novelSubcategoryRulePath]),
    ]
    const overlayPaths = listWorkDescriptionRuleFiles(input.catalog.entries).map((entry) => entry.relativePath)
    const userRulePaths = listUserRuleMarkdownPaths(input.catalog.entries)
    const bootstrapCap = bootstrapPaths.length
      + presentationPaths.length
      + overlayPaths.length
      + userRulePaths.length
    const bootstrapRequest = {
      requestId: this.dependencies.createId(),
      reason: "Bootstrap settings, reference indexes, agent memory, user rules, and selected presentation rules for synopsis discuss",
      expectedEvidence: "设定集/参考索引、Agent 记忆索引、用户规则与本轮描写笔风规则",
      query: {
        exactKeys: [...bootstrapPaths, ...presentationPaths, ...overlayPaths, ...userRulePaths],
        semanticTexts: [
          "设定集索引",
          "参考文件索引",
          "Agent记忆",
          ...presentationPaths,
          ...overlayPaths,
          ...userRulePaths,
        ],
        anchorIds: [] as string[],
        directions: ["both" as const],
        maxCandidates: bootstrapCap,
        maxDepth: 1,
        // Always include rule so Agent记忆（world_rules）is readable even when no user/presentation rules.
        sourceKinds: ["reference" as const, "rule" as const],
      },
    }
    const label = formatSynopsisSearchLabel(bootstrapRequest)
    synopsisConversationStreamHub.upsertSearch(input.projectId, {
      query: label,
      status: "running",
      round: 0,
    }, this.dependencies.now())
    try {
      const evidence = await executeSynopsisWorkspaceReads({
        workspace: this.dependencies.workspace,
        workspaceRootRef: input.workspaceRootRef,
        catalog: input.catalog,
        requests: [bootstrapRequest],
        existingEvidence: [],
        createId: this.dependencies.createId,
        maxCandidates: bootstrapCap,
        maxRequestsPerRound: 1,
        allowWorkspaceChapterReads: true,
      })
      const capped = evidence.map((item) => {
        if (item.ownerId !== AGENT_MEMORY_INDEX_PATH) return item
        const truncated = truncateAgentMemoryIndex(item.semanticText)
        if (!truncated.truncated) return item
        return {
          ...item,
          semanticText: truncated.text,
          digest: digest(truncated.text),
        }
      })
      synopsisConversationStreamHub.upsertSearch(input.projectId, {
        query: label,
        status: capped.length === 0 ? "failed" : "completed",
        round: 0,
        resultSummary: capped.length === 0
          ? "未找到设定集/参考索引"
          : capped.map((item) => `${item.ownerId}（${item.semanticText.length} 字）`).join("\n"),
      }, this.dependencies.now())
      return capped
    } catch (error) {
      synopsisConversationStreamHub.upsertSearch(input.projectId, {
        query: label,
        status: "failed",
        round: 0,
        resultSummary: error instanceof Error ? error.message : String(error),
      }, this.dependencies.now())
      return []
    }
  }

  private applyToolExclusiveTodoGate(
    projectId: ProjectId,
    sessionId: string,
    strippedKeys: readonly string[],
  ): void {
    if (strippedKeys.length === 0) return
    const current = synopsisConversationStreamHub.peek(projectId, sessionId).todos
    const aligned = alignTodosForToolExclusiveGate(current, strippedKeys)
    synopsisConversationStreamHub.setTodos(projectId, aligned, this.dependencies.now(), { merge: false })
  }

  /** Wait for pending publication so `targetSequence` becomes reachable; returns the next open sequence. */
  private async waitForChapterSequenceGate(
    projectId: ProjectId,
    targetSequence: number,
    timeoutMs = 240_000,
  ): Promise<number> {
    let nextSequence = await this.dependencies.chapters.nextChapterSequence(projectId)
    if (targetSequence <= nextSequence || this.dependencies.waitForPendingPublications === undefined) {
      return nextSequence
    }
    runtimeLog("info", "synopsis-conversation", "chapter_sequence.gate_wait", { projectId, targetSequence, nextSequence })
    await this.dependencies.waitForPendingPublications({ timeoutMs })
    nextSequence = await this.dependencies.chapters.nextChapterSequence(projectId)
    return nextSequence
  }

  private applyChapterSequenceTodoGate(
    projectId: ProjectId,
    sessionId: string,
    nextSequence: number,
    deferredSequences: readonly number[],
  ): void {
    if (deferredSequences.length === 0) return
    const current = synopsisConversationStreamHub.peek(projectId, sessionId).todos
    const aligned = alignTodosForChapterSequenceGate(current, nextSequence, deferredSequences)
    synopsisConversationStreamHub.setTodos(projectId, aligned, this.dependencies.now(), { merge: false })
  }

  private emitDiscussEdit(projectId: ProjectId, edit: SynopsisConversationStreamEdit): void {
    synopsisConversationStreamHub.upsertEdit(projectId, edit, this.dependencies.now())
  }

  private async syncSavedWorkStyle(projectId: ProjectId, markdown: string) {
    const gate = await this.dependencies.conversation.findWorkStyleGateState(projectId)
    if (gate.status === "awaiting_choice") return gate
    return this.dependencies.conversation.transitionWorkStyleGate({ projectId, updatedAtMs: this.dependencies.now(),
      event: gate.status === "style_selected" ? { type: "style_document_saved", markdown, digest: digest(markdown) }
        : { type: "style_document_changed", markdown, currentDigest: digest(markdown) } })
  }

  private async applyPresentationWrites(input: Readonly<{
    workspaceRootRef: string
    writes: readonly Readonly<{
      relativePath: string
      markdown: string
      mode: "create" | "update"
    }>[]
  }>): Promise<void> {
    const inventory = (await this.dependencies.workspace.validate(input.workspaceRootRef)).inventory
    try {
      assertWorkDescriptionWriteBatch({
        existingPaths: inventory.filter((entry) => entry.kind === "file").map((entry) => entry.path),
        writes: input.writes,
      })
    } catch (error) {
      throw new SynopsisInvalidStateError(error instanceof Error ? error.message : String(error))
    }
    for (const write of input.writes) {
      const path = write.relativePath.trim().replace(/\\/gu, "/")
      assertWorkspaceMutationAllowed(path, "file", "user")
      await this.dependencies.workspace.saveUserMarkdown(
        input.workspaceRootRef,
        path,
        write.markdown,
      )
    }
  }

  private async applyStagingDelta(input: Readonly<{
    workspaceRootRef: string
    sourceMessageId: string
    delta: Readonly<{
      notes?: readonly StagingEntryPatch[]
      characters?: readonly StagingEntryPatch[]
      worldRules?: readonly StagingEntryPatch[]
      promoteHints?: readonly StagingEntryPatch[]
    }>
  }>): Promise<readonly string[]> {
    const settings = this.dependencies.readProjectSettings === undefined
      ? undefined
      : await this.dependencies.readProjectSettings()
    const maxChars = settings?.staging.maxChars ?? defaultProjectSettings.staging.maxChars
    const nowMs = this.dependencies.now()
    const fileSpecs: ReadonlyArray<{
      path: string
      patches: readonly StagingEntryPatch[] | undefined
    }> = [
      { path: STAGING_FILE_KEYS.notes, patches: input.delta.notes },
      { path: STAGING_FILE_KEYS.characters, patches: input.delta.characters },
      { path: STAGING_FILE_KEYS.world, patches: input.delta.worldRules },
      { path: STAGING_FILE_KEYS.promoteIndex, patches: input.delta.promoteHints },
    ]
    const mergedByPath: Record<string, StagingEntry[]> = {}
    for (const spec of fileSpecs) {
      const raw = await this.readSynopsisFile(input.workspaceRootRef, spec.path)
      const existing = parseStagingEntries(raw)
      const patches = (spec.patches ?? []).map((patch) => ({
        ...patch,
        ...(patch.status === undefined ? {} : { status: patch.status }),
      }))
      mergedByPath[spec.path] = mergeStagingPatches(
        existing,
        patches,
        nowMs,
        this.dependencies.createId,
      ).map((entry) => (
        entry.sourceMessageId === undefined
          ? { ...entry, sourceMessageId: input.sourceMessageId }
          : entry
      ))
    }
    const evicted = evictStagingEntries(
      mergedByPath,
      maxChars,
      (fileKey, entries) => serializeStagingEntries(stagingFileTitle(fileKey), entries),
    )
    if (evicted.removedTitles.length > 0) {
      const notesPath = STAGING_FILE_KEYS.notes
      const notes = evicted.files[notesPath] ?? []
      notes.push({
        entryId: this.dependencies.createId(),
        title: "系统清理记录",
        body: evicted.removedTitles.map((title) => `[系统] 已清理暂存条目 ${title}（超字数上限）`).join("\n"),
        status: "settled",
        updatedAtMs: nowMs,
        settledAtMs: nowMs,
      })
      evicted.files[notesPath] = notes
    }
    const writtenPaths: string[] = []
    for (const [relativePath, entries] of Object.entries(evicted.files)) {
      await this.dependencies.workspace.saveUserMarkdown(
        input.workspaceRootRef,
        relativePath,
        serializeStagingEntries(stagingFileTitle(relativePath), entries),
      )
      writtenPaths.push(relativePath)
    }
    return writtenPaths
  }

  private resolveFocusChapterSequence(input: Readonly<{
    chapterSequence?: number
    relativePath?: string
  }>): number {
    if (input.chapterSequence !== undefined) return input.chapterSequence
    const relativePath = input.relativePath?.replaceAll("\\", "/")
    if (relativePath === undefined || relativePath.length === 0) {
      throw new SynopsisInvalidStateError("setFocus requires chapterSequence or relativePath")
    }
    const synopsis = parseSynopsisMarkdownPath(relativePath)
    if (synopsis?.sequence !== undefined) return synopsis.sequence
    const outline = parseOutlineMarkdownPath(relativePath)
    if (outline?.sequence !== undefined) return outline.sequence
    const filename = relativePath.slice(relativePath.lastIndexOf("/") + 1).replace(/\.md$/u, "")
    const sequence = parseChapterSequenceFromLabel(filename)
    if (sequence !== undefined) return sequence
    throw new SynopsisInvalidStateError(`无法从路径解析章序号：${relativePath}`)
  }

  private resolveFocusKindFromPath(relativePath: string | undefined): DiscussFocusKind | undefined {
    if (relativePath === undefined || relativePath.length === 0) return undefined
    const normalized = relativePath.replaceAll("\\", "/")
    if (isSynopsisMarkdownPath(normalized)) return "plot_synopsis"
    if (isOutlineMarkdownPath(normalized)) return "plot_outline"
    if (isChapterBodyMarkdownPath(normalized)) return "chapter_body"
    return undefined
  }

  private async findExistingSynopsisForSequence(
    workspaceRootRef: string,
    chapterSequence: number,
  ): Promise<Readonly<{ path: string; title?: string }> | undefined> {
    const report = await this.dependencies.workspace.validate(workspaceRootRef)
    const matches = report.inventory
      .filter((entry) => entry.kind === "file")
      .map((entry) => {
        const validation = validateSynopsisMarkdownPath(entry.path)
        if (!validation.ok || validation.sequence !== chapterSequence) return undefined
        return {
          path: validation.path,
          ...(validation.title === undefined ? {} : { title: validation.title }),
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== undefined)
    return matches[0]
  }

  public async recordTurnHandoff(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    brief: TurnHandoffBrief
    model: AIModelPort
    runAutoAnalysis?: boolean
    chapterIntent?: ChapterNarrativeIntent
  }>): Promise<void> {
    const started = await this.start({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
    })
    const session = started.session
    const nowMs = this.dependencies.now()
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: session.sessionId,
      role: "system",
      content: formatTurnHandoffSystemMessage(input.brief),
      createdAtMs: nowMs,
    })
    const volume = await this.readFocusedVolume(input.workspaceRootRef, session)
    if (!volume.started || (volume.atCap && volume.state?.endedAtMs === undefined)) return
    if (input.runAutoAnalysis === false) {
      await this.setFocus({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: input.brief.chapterSequence + 1,
        focusKind: "plot_synopsis",
      })
      return
    }

    const handoffVolume = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
    const protagonistSetup = await this.dependencies.creativeSetup.find(input.projectId, "protagonist")
    const volumeSetup = await this.dependencies.creativeSetup.find(input.projectId, `volume:${handoffVolume}`)
    const volumePlan = await this.readVolumePlanningState(input.workspaceRootRef, handoffVolume)
    const volumePlanningContext = await this.readVolumePlanningContext(input.workspaceRootRef, handoffVolume, volumePlan)
    if (protagonistSetup?.status !== "ready" || volumeSetup?.status !== "ready" || !volumePlanningContext.ready) return

    const synopsisMarkdown = await this.readSynopsisFile(input.workspaceRootRef, session.synopsisPath)
    const outlinePathForHandoff = siblingPlanningMarkdownPath(session.synopsisPath, "outline")
      ?? deriveOutlineMarkdownPath(
        session.chapterSequence,
        session.title,
        extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
      )
    const outlineMarkdown = await this.readSynopsisFile(input.workspaceRootRef, outlinePathForHandoff)
    const outlineDigest = outlineMarkdown.trim().length === 0 ? undefined : digest(outlineMarkdown)
    const chapterBodyMarkdown = await this.readFocusedCommittedBody(
      input.projectId,
      input.workspaceRootRef,
      session.chapterSequence,
    )
    const userEditedOutlineSinceAgent = session.lastOutlineAgentDigest !== undefined
      && outlineDigest !== undefined
      && session.lastOutlineAgentDigest !== outlineDigest
    const goalsSnapshot = await this.dependencies.goals.list(input.projectId)
    const activeGoals = selectGoalsForChapterContext(goalsSnapshot.goals, session.chapterSequence)
    const chapterProgress = goalsSnapshot.progress.filter(
      (item) => item.chapterSequence === session.chapterSequence && item.status !== "superseded",
    )
    const hookScheduleAudit = await this.dependencies.goals.auditHookSchedules(input.projectId)
    const assist = await this.runSynopsisDiscuss({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      sessionId: session.sessionId,
      userMessage: renderRuntimePrompt("discuss-messages", "post-turn-handoff", {
        handoff: formatTurnHandoffSystemMessage(input.brief),
      }),
      heading: session.title,
      chapterSequence: session.chapterSequence,
      synopsisMarkdown,
      outlineMarkdown,
      ...(chapterBodyMarkdown === undefined ? {} : { chapterBodyMarkdown }),
      ...(outlineDigest === undefined ? {} : { outlineDigest }),
      userEditedSinceAgent: false,
      userEditedOutlineSinceAgent,
      synopsisConfirmed: session.synopsisConfirmedAtMs !== undefined,
      activeGoals,
      chapterProgress,
      hookScheduleAudit,
      model: input.model,
      discussTrigger: "turn_handoff",
      volumePlanning: volumePlanningContext,
      ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
    })
    const assistantMessageId = this.dependencies.createId()
    if (assist.stagingDelta !== undefined) {
      await this.applyStagingDelta({
        workspaceRootRef: input.workspaceRootRef,
        delta: assist.stagingDelta,
        sourceMessageId: assistantMessageId,
      })
    }
    if (assist.arcPlanMarkdown !== undefined) {
      await this.dependencies.workspace.saveUserMarkdown(
        input.workspaceRootRef,
        ARC_PLAN_STAGING_PATH,
        assist.arcPlanMarkdown,
      )
      const handoffVolume = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
      await this.dependencies.workspace.saveUserMarkdown(
        input.workspaceRootRef,
        volumeOutlinePlanPath(handoffVolume),
        assist.arcPlanMarkdown,
      )
    }
    if (assist.presentationWrites !== undefined && assist.presentationWrites.length > 0) {
      await this.applyPresentationWrites({
        workspaceRootRef: input.workspaceRootRef,
        writes: assist.presentationWrites,
      })
    }
    if (assist.synopsisBody !== undefined) {
      await this.dependencies.workspace.saveSynopsisMarkdown(
        input.workspaceRootRef,
        session.synopsisPath,
        assist.synopsisBody,
      )
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        lastAgentDigest: digest(assist.synopsisBody),
        updatedAtMs: this.dependencies.now(),
      })
    }
    await this.dependencies.conversation.appendMessage({
      messageId: assistantMessageId,
      projectId: input.projectId,
      sessionId: session.sessionId,
      role: "assistant",
      content: assist.content,
      ...(assist.reasoningContent === undefined ? {} : { reasoningContent: assist.reasoningContent }),
      ...(assist.choices === undefined ? {} : { choices: assist.choices }),
      createdAtMs: this.dependencies.now(),
    })
    await this.setFocus({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: input.brief.chapterSequence + 1,
      focusKind: "plot_synopsis",
    })
  }

  private async executeRenameChapterTool(input: SynopsisToolContext & { title: string }): Promise<{
    chapterSequence: number
    title: string
    previousTitle: string
    synopsisPath: string
    notices: readonly string[]
  }> {
    const stripped = input.title.trim().replace(/^第[零一二三四五六七八九十百千\d]+章\s*/u, "").trim()
    const title = stripped.length > 0 ? stripped : input.title.trim()
    if (title.length === 0 || title.length > 120) {
      throw new SynopsisInvalidStateError("章节标题须为 1–120 字（不含「第N章」前缀）")
    }
    const session = await this.dependencies.conversation.findSession(input.sessionId)
      ?? await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    if (session === undefined) throw new SynopsisInvalidStateError("找不到讨论会话")
    if (session.chapterSequence !== input.chapterSequence) {
      throw new SynopsisInvalidStateError("只能重命名当前焦点章标题")
    }
    const previousTitle = session.title
    const volumeFolderName = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
    const nextPath = deriveSynopsisMarkdownPath(session.chapterSequence, title, volumeFolderName)
    const notices: string[] = []
    let synopsisPath = session.synopsisPath
    if (nextPath !== synopsisPath) {
      this.emitDiscussEdit(input.projectId, {
        path: nextPath,
        kind: "synopsis",
        status: "running",
        summary: "正在重命名章节标题",
      })
      const currentBody = await this.readSynopsisFile(input.workspaceRootRef, synopsisPath)
      await this.dependencies.workspace.saveSynopsisMarkdown(
        input.workspaceRootRef,
        nextPath,
        currentBody,
      )
      await this.relocateOutlineBesideSynopsis(
        input.workspaceRootRef,
        synopsisPath,
        nextPath,
      )
      await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, synopsisPath)
      synopsisPath = nextPath
      this.emitDiscussEdit(input.projectId, {
        path: synopsisPath,
        kind: "synopsis",
        status: "completed",
        summary: `已改章名为「${title}」`,
      })
      notices.push(`已将本章规划文件重命名为「${title}」。`)
    } else if (previousTitle !== title) {
      notices.push(`章节会话标题已更新为「${title}」（文件名未变）。`)
    } else {
      notices.push(`章标题已是「${title}」，无需改名。`)
    }

    const synced = await this.applyTitleAlignTarget({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: session.chapterSequence,
      target: "planning",
      synopsisPath,
      sessionTitle: title,
      volumeFolderName,
    })
    synopsisPath = synced.synopsisPath
    notices.push(...synced.notices.filter((notice) => !notice.includes("未能同时找到")))

    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      synopsisPath,
      title,
      updatedAtMs: this.dependencies.now(),
    })
    return {
      chapterSequence: session.chapterSequence,
      title,
      previousTitle,
      synopsisPath,
      notices,
    }
  }

  /**
   * write_synopsis / write_outline stage bodies in pendingWrites; write_draft gates still
   * inspect on-disk planning. Flush those bodies before opening a draft in the same turn.
   */
  private async flushPendingPlanningWritesForDraft(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    sessionId: string
    chapterSequence: number
    pendingWrites: PendingDiscussWrites | undefined
    flushedPlanning: DiscussFlushedPlanning
  }>): Promise<void> {
    const pending = input.pendingWrites
    if (pending === undefined) return
    const session = await this.dependencies.conversation.findSession(input.sessionId)
      ?? await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    if (session === undefined) return
    const synopsisPath = session.synopsisPath
    const outlinePath = siblingPlanningMarkdownPath(synopsisPath, "outline")
    if (pending.synopsisBody !== undefined && hasPlanningContent(pending.synopsisBody, true)) {
      await this.dependencies.workspace.saveSynopsisMarkdown(
        input.workspaceRootRef,
        synopsisPath,
        pending.synopsisBody,
      )
      input.flushedPlanning.synopsisBody = pending.synopsisBody
      await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        kind: "synopsis",
        state: "ai_written",
        markdown: pending.synopsisBody,
      })
    }
    if (outlinePath !== undefined
      && pending.outlineBody !== undefined
      && hasPlanningContent(pending.outlineBody, false)) {
      await this.dependencies.workspace.saveSynopsisMarkdown(
        input.workspaceRootRef,
        outlinePath,
        pending.outlineBody,
      )
      input.flushedPlanning.outlineBody = pending.outlineBody
      await this.dependencies.chapterSynopsis.recordPlanningArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        kind: "outline",
        state: "ai_written",
        markdown: pending.outlineBody,
      })
    }
  }

  private async acceptWriteDraftChunk(input: Readonly<{
    request: SynopsisToolContext & {
      body: string
      heading?: string
      chunkIndex?: number
      done?: boolean
      workingDraftOnly?: true
      volumeFolderName?: string
    }
    buffer: DiscussDraftChunkBuffer | undefined
    setBuffer: (next: DiscussDraftChunkBuffer | undefined) => void
    writeDraft: (request: Parameters<SynopsisConversationService["executeWriteDraftTool"]>[0]) => Promise<SynopsisWriteDraftResult>
  }>): Promise<SynopsisWriteDraftResult> {
    const body = input.request.body
    if (body.trim().length === 0) {
      throw new SynopsisInvalidStateError("write_draft chunk 的 body 不能为空。")
    }
    const chunkIndex = input.request.chunkIndex
    if (chunkIndex === undefined) {
      throw new SynopsisInvalidStateError("write_draft mode=chunk 须提供 chunkIndex（从 0 起）。")
    }
    const expected = input.buffer?.nextIndex ?? 0
    if (chunkIndex !== expected) {
      throw new SynopsisInvalidStateError(
        `write_draft chunk 序号应为 ${String(expected)}，收到 ${String(chunkIndex)}。请从正确序号续传；未完成的分块不会落盘。`,
      )
    }
    if (chunkIndex > 0 && input.request.heading !== undefined && input.request.heading.trim().length > 0) {
      throw new SynopsisInvalidStateError("heading 仅允许在 chunkIndex=0 时提供。")
    }
    const heading = chunkIndex === 0 ? input.request.heading : input.buffer?.heading
    const chunks = [...(input.buffer?.chunks ?? []), body]
    const combined = chunks.join("")
    const draftHeading = normalizeDiscussDraftHeading(heading ?? "", "正文")
    const receivedChars = countDraftBodyCharacters(stripHeadingFromDraftBody(draftHeading, combined, input.request.chapterSequence))
    const nextIndex = chunkIndex + 1
    const nextBuffer = { chunks, nextIndex, receivedChars, ...(heading === undefined ? {} : { heading }) }
    const maximum = input.request.presentation?.maximumWordCount
    if (maximum !== undefined && receivedChars > maximum) {
      throw new SynopsisInvalidStateError(
        `草稿拼接后为 ${String(receivedChars)} 字，超过上限 ${String(maximum)} 字。本块未接收，之前已接收的分块仍保留在本轮。请缩短后重交 chunkIndex=${String(chunkIndex)}，或用 mode=full 提交一份合格的完整正文。`,
      )
    }
    if (input.request.done !== true) {
      input.setBuffer(nextBuffer)
      return {
        notices: [
          `已接收草稿分块 ${String(chunkIndex)}（累计 ${String(receivedChars)} 字，本轮暂存）。请继续 chunkIndex=${String(nextIndex)}；最后一块设 done=true。`,
        ],
        chunk: { index: chunkIndex, nextIndex, receivedChars, done: false },
      }
    }
    const written = await input.writeDraft({
      ...input.request,
      body: combined,
      ...(heading === undefined ? {} : { heading }),
    }).catch((error: unknown) => {
      if (error instanceof DiscussDraftLengthError && error.count < error.minimum) {
        input.setBuffer({ ...nextBuffer, receivedChars: error.count })
        throw new SynopsisInvalidStateError(
          `${error.message}。本块已接收但未保存草稿版本。${draftContinuationHint(error, { nextIndex, receivedChars: error.count })}不要调用 edit_draft 修改这份暂存稿。`,
        )
      }
      throw error
    })
    input.setBuffer(undefined)
    return {
      ...written,
      chunk: {
        index: chunkIndex,
        nextIndex,
        receivedChars: written.body === undefined ? receivedChars : countDraftBodyCharacters(written.body),
        done: true,
      },
    }
  }

  private async executeWriteDraftTool(input: SynopsisToolContext & {
    body: string
    heading?: string
    workingDraftOnly?: true
    volumeFolderName?: string
  }): Promise<SynopsisWriteDraftResult> {
    const revisions = this.dependencies.revisions
    if (revisions === undefined) throw new SynopsisInvalidStateError("草稿修订能力不可用")
    const applied = await this.applyDiscussChapterDraft({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: input.chapterSequence,
      proposal: {
        base: "body",
        heading: normalizeDiscussDraftHeading(input.heading ?? "", "正文"),
        body: input.body,
      },
      messageId: this.dependencies.createId(),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.volumeFolderName === undefined ? {} : { volumeFolderName: input.volumeFolderName }),
      validateBody: (body) => assertDiscussDraftLength(input.chapterSequence, body, input.presentation),
      ...(input.workingDraftOnly === true ? { workingDraftOnly: true } : {}),
    })
    if (applied.deferredSequence !== undefined) {
      throw new SynopsisInvalidStateError(applied.notice ?? "草稿因章节顺序门禁延后。")
    }
    if (applied.blocked === true) {
      throw new SynopsisInvalidStateError(applied.notice ?? "草稿未写入。")
    }
    const versionId = applied.appended?.draftVersionId ?? applied.versionId
    if (versionId === undefined) throw new SynopsisInvalidStateError(applied.notice ?? "未收到草稿版本回执。")
    // A concurrent edit can advance the chapter between save and readback; report this call's exact ID.
    const version = await revisions.readDraftVersion(versionId)
    return {
      revisionTaskId: version.revisionTaskId,
      chapterId: applied.appended?.chapterId ?? (await revisions.readRevision(version.revisionTaskId)).chapterId,
      ...(applied.unchanged === true ? { unchanged: true as const } : {}),
      draftVersionId: version.versionId,
      draftLabel: version.label,
      heading: version.heading,
      body: version.body,
      chapterSequence: input.chapterSequence,
      notices: [
        applied.unchanged === true
          ? (applied.notice ?? `草稿未变（仍为 ${version.label}）`)
          : `已追加草稿版本 ${version.label}。`,
      ],
    }
  }

  private async executeEditDraftTool(input: SynopsisToolContext & {
    ops: readonly SynopsisEditDraftOp[]
    heading?: string
    baseDigest?: string
  }, repair?: DraftRepairSlot): Promise<SynopsisEditDraftResult> {
    const revisions = this.dependencies.revisions
    if (revisions === undefined) throw new SynopsisInvalidStateError("草稿修订能力不可用")
    const latest = await this.readLatestEditableDraft(input.projectId, input.chapterSequence)
    if (latest === undefined) {
      throw new ChapterPatchError("当前章还没有可编辑的草稿。", { code: "edit_base_missing" })
    }
    const base = { baseDigest: digest(latest.body), draftVersionId: latest.versionId, draftLabel: latest.label }
    const candidate = repair?.current
    const sourceDigest = digest({ heading: latest.heading, body: latest.body })
    const pending = candidate && candidate.key === input.baseDigest && candidate.chapter === input.chapterSequence
      && candidate.versionId === latest.versionId && candidate.sourceDigest === sourceDigest ? candidate : undefined
    if (!pending && input.baseDigest !== undefined && base.baseDigest !== input.baseDigest) {
      throw new ChapterPatchError("草稿已变化（baseDigest 不匹配）。", { ...base, code: "base_digest_mismatch" })
    }
    const applied = await editChapterFileResult(this.dependencies.chapterFileTools, pending?.body ?? latest.body, input.ops, input.signal)
    if (!applied.ok) {
      const { ok: _ok, reason, ...details } = applied
      throw new ChapterPatchError(reason, { ...base, ...details })
    }
    const heading = input.heading?.trim()
      ? normalizeChapterHeading(input.heading.trim().replace(/^第[零一二三四五六七八九十百千\d]+章\s*/u, "").trim() || input.heading.trim())
      : pending?.heading ?? latest.heading
    const body = applied.content
    if (body.trim().length === 0) throw new SynopsisInvalidStateError("修订后的正文为空，未写入草稿。")
    const appliedCount = (pending?.applied ?? 0) + applied.appliedCount
    try { assertDiscussDraftLength(input.chapterSequence, body, input.presentation) } catch (error) {
      if (!repair || !(error instanceof DiscussDraftLengthError)) throw error
      const key = digest({ version: latest.versionId, sourceDigest, heading, body })
      repair.current = { key, chapter: input.chapterSequence, versionId: latest.versionId, sourceDigest, body, heading, applied: appliedCount }
      const delta = error.count > error.maximum ? `至少精简 ${error.count - error.maximum} 字` : `至少补写 ${error.minimum - error.count} 字`
      throw new DraftRepairRequired(`${error.message}。已暂存本轮候选，未保存版本。${delta}。用 edit_draft 传 candidate.baseDigest，仅补交候选上的增量替换，不重交旧操作。`,
        { ...draftMetrics(body, input.presentation), baseDigest: key, appliedCount, tail: body.slice(-240) })
    }
    const stored = await revisions.appendDraftVersion({
      revisionTaskId: latest.revisionTaskId,
      source: "agent",
      heading,
      body,
      expectedBase: latest,
      beforeSave: async () => { input.signal?.throwIfAborted() },
    })
    return {
      revisionTaskId: latest.revisionTaskId,
      chapterId: (await revisions.readRevision(latest.revisionTaskId)).chapterId,
      draftVersionId: stored.versionId,
      draftLabel: stored.label,
      heading: stored.heading,
      body: stored.body,
      chapterSequence: input.chapterSequence,
      appliedCount,
      notices: [`已在现有草稿上应用 ${String(appliedCount)} 处修订，并追加版本 ${stored.label}。`],
    }
  }

  private async applyVolumeFolderChange(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    synopsisPath: string
    fromFolderName: string
    toFolderName: string
  }>): Promise<Readonly<{
    synopsisPath: string
    volumeFolderName: string
    cleanupEmptyFolderName?: string
  }>> {
    const fromValidated = validateVolumeFolderName(input.fromFolderName)
    const toValidated = validateVolumeFolderName(input.toFolderName)
    if (!fromValidated.ok) throw new SynopsisInvalidStateError(fromValidated.reason)
    if (!toValidated.ok) throw new SynopsisInvalidStateError(toValidated.reason)
    if (fromValidated.folderName === toValidated.folderName) {
      return {
        synopsisPath: input.synopsisPath,
        volumeFolderName: toValidated.folderName,
      }
    }

    const existing = await this.dependencies.workspace.listVolumeFolderNames(input.workspaceRootRef)
    const uniqueness = assertUniqueVolumeSequence(toValidated.folderName, existing, {
      excludeFolderName: fromValidated.folderName,
    })
    if (!uniqueness.ok) {
      throw new SynopsisInvalidStateError(uniqueness.reason)
    }

    if (fromValidated.sequence === toValidated.sequence) {
      const lifecycle = await readVolumeLifecycleState(this.dependencies.workspace, input.workspaceRootRef, fromValidated.folderName)
      await this.dependencies.workspace.renameVolumeDirectory(
        input.workspaceRootRef,
        fromValidated.folderName,
        toValidated.folderName,
      )
      await this.remapPublishedPathsForVolumeRename(
        input.projectId,
        fromValidated.folderName,
        toValidated.folderName,
      )
      const setup = await this.dependencies.creativeSetup.find(input.projectId, `volume:${fromValidated.folderName}`)
      for (const suffix of [".批量计划.md", ".梗概.md", ".md"]) {
        const oldPath = `大纲/${fromValidated.folderName}${suffix}`
        const newPath = `大纲/${toValidated.folderName}${suffix}`
        const markdown = await this.readSynopsisFile(input.workspaceRootRef, oldPath)
        if (markdown.trim().length === 0) continue
        const plan = suffix === ".批量计划.md" ? parseVolumePlanningState(markdown) : undefined
        await this.dependencies.workspace.saveUserMarkdown(input.workspaceRootRef, newPath,
          plan === undefined ? markdown : serializeVolumePlanningState({ ...plan, volumeFolderName: toValidated.folderName }))
        await this.dependencies.workspace.removeUserMarkdown(input.workspaceRootRef, oldPath)
      }
      if (lifecycle !== undefined) {
        await saveVolumeLifecycleState(this.dependencies.workspace, input.workspaceRootRef, { ...lifecycle, volumeFolderName: toValidated.folderName })
        await this.dependencies.workspace.removeUserMarkdown(input.workspaceRootRef, volumeLifecycleStatePath(fromValidated.folderName))
      }
      if (setup !== undefined) await this.dependencies.creativeSetup.save(input.projectId, {
        ...setup, scope: `volume:${toValidated.folderName}`,
        ...(setup.settingsPath === undefined ? {} : { settingsPath: `大纲/${toValidated.folderName}.批量计划.md` }),
        updatedAtMs: this.dependencies.now(),
      })
      return {
        synopsisPath: remapPathVolumeFolder(
          input.synopsisPath,
          fromValidated.folderName,
          toValidated.folderName,
        ),
        volumeFolderName: toValidated.folderName,
      }
    }

    return {
      synopsisPath: input.synopsisPath,
      volumeFolderName: toValidated.folderName,
      cleanupEmptyFolderName: fromValidated.folderName,
    }
  }

  private async remapPublishedPathsForVolumeRename(
    projectId: ProjectId,
    fromFolderName: string,
    toFolderName: string,
  ): Promise<void> {
    const chapters = await this.dependencies.chapterIndex.list(projectId)
    for (const chapter of chapters) {
      const nextPath = remapPathVolumeFolder(
        chapter.currentPublishPath,
        fromFolderName,
        toFolderName,
      )
      if (nextPath === chapter.currentPublishPath) continue
      await this.dependencies.chapterIndex.updateCurrent({
        projectId,
        chapterId: chapter.chapterId,
        currentSourceId: chapter.currentSourceId,
        currentPublishPath: nextPath,
      })
    }
  }

  private async tryRemoveEmptyVolumeDirectory(
    workspaceRootRef: string,
    folderName: string,
  ): Promise<void> {
    try {
      await this.dependencies.workspace.removeEmptyVolumeDirectory(
        workspaceRootRef,
        deriveVolumeDirectoryPath(folderName),
      )
    } catch (error) {
      runtimeLog("debug", "synopsis-conversation", "skip-empty-volume-cleanup", {
        folderName,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async relocateOutlineBesideSynopsis(
    workspaceRootRef: string,
    oldSynopsisPath: string,
    newSynopsisPath: string,
  ): Promise<void> {
    const oldOutline = siblingPlanningMarkdownPath(oldSynopsisPath, "outline")
    const newOutline = siblingPlanningMarkdownPath(newSynopsisPath, "outline")
    if (oldOutline === undefined || newOutline === undefined || oldOutline === newOutline) return
    const content = await this.readSynopsisFile(workspaceRootRef, oldOutline)
    if (content.trim().length === 0) return
    await this.dependencies.workspace.saveSynopsisMarkdown(workspaceRootRef, newOutline, content)
    await this.dependencies.workspace.removeSynopsisMarkdown(workspaceRootRef, oldOutline)
  }

  /** Missing and zero-byte documents are different versions. Other errors must reach the caller. */
  private async readMarkdownSnapshot(root: string, path: string): Promise<string | undefined> {
    try { return await this.dependencies.workspace.readMarkdown(root, path) } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
      throw error
    }
  }

  private async readSynopsisFile(workspaceRootRef: string, synopsisPath: string): Promise<string> {
    try {
      return await this.dependencies.workspace.readMarkdown(workspaceRootRef, synopsisPath)
    } catch {
      return ""
    }
  }

  private async readVolumePlanningState(
    workspaceRootRef: string,
    volumeFolderName: string,
  ): Promise<VolumePlanningState | undefined> {
    try {
      return parseVolumePlanningState(await this.dependencies.workspace.readMarkdown(
        workspaceRootRef,
        `大纲/${volumeFolderName}.批量计划.md`,
      ))
    } catch {
      return undefined
    }
  }

  private async readFocusedVolume(workspaceRootRef: string, session: SynopsisConversationSession) {
    const folder = extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
    const [state, plan, style, protagonist, setup, index] = await Promise.all([
      readVolumeLifecycleState(this.dependencies.workspace, workspaceRootRef, folder),
      this.readVolumePlanningState(workspaceRootRef, folder),
      this.dependencies.conversation.findWorkStyleGateState(session.projectId),
      this.dependencies.creativeSetup.find(session.projectId, "protagonist"),
      this.dependencies.creativeSetup.find(session.projectId, `volume:${folder}`),
      this.dependencies.chapterIndex.list(session.projectId),
    ])
    const chapters = index.filter(chapter => extractVolumeFolderNameFromPath(chapter.currentPublishPath) === folder)
    const planning = await this.readVolumePlanningContext(workspaceRootRef, folder, plan)
    const styleReady = canProceedPastWorkStyleGate(style)
    const protagonistReady = protagonist?.status === "ready"
    const started = isVolumeStarted(state, {
      setupReady: styleReady && protagonistReady && (setup?.status === "ready" || chapters.length > 0),
      planningReady: planning.ready || plan?.storylineConfirmedAtMs !== undefined,
      hasExistingChapters: chapters.length > 0,
    })
    const published = new Set(chapters.map(chapter => chapter.sequence))
    let consecutive = published.size
    if (plan !== undefined && plan.targetChapterCount > 0) {
      consecutive = 0
      while (consecutive < plan.targetChapterCount && published.has(plan.startSequence + consecutive)) consecutive += 1
    }
    const atCap = plan !== undefined && isVolumeChapterCapReached(plan, plan.startSequence + consecutive)
    const story = { ...setup?.answers, ...plan?.storyline }
    const wordCounts = await Promise.all(chapters.map(async chapter => {
      const markdown = await this.dependencies.workspace.readMarkdown(workspaceRootRef, chapter.currentPublishPath).catch(() => undefined)
      return markdown === undefined ? undefined : markdown.replace(/^#\s+[^\r\n]*\r?\n/u, "").replace(/\s+/gu, "").length
    }))
    const wordsReady = wordCounts.every(count => count !== undefined && count > 0)
    const wordCount = wordCounts.reduce<number>((total, count) => total + (count ?? 0), 0)
    const interview = protagonistReady ? setup : protagonist
    const sceneChapter = interview?.pendingQuestion !== undefined
      && session.chapterSequence === index.reduce((max, row) => Math.max(max, row.sequence), 0) + 1
    return { folder, state, plan, started, atCap, wordsReady, interview, sceneChapter, lifecycle: buildVolumeLifecycle({
      started, styleReady, protagonistReady, ...story, conceptionReady: planning.ready && wordsReady,
      chapterCount: consecutive, chapterLimit: plan?.targetChapterCount ?? 0, wordCount,
      targetWordCount: plan?.targetWordCount ?? 0, endedAtMs: state?.endedAtMs,
      revision: state?.revisionStartedAtMs !== undefined,
    }) }
  }

  private async enterHistoricalVolumeRevision(workspaceRootRef: string, volumeFolderName: string): Promise<void> {
    const state = await readVolumeLifecycleState(this.dependencies.workspace, workspaceRootRef, volumeFolderName)
    if (state?.endedAtMs === undefined || state.revisionStartedAtMs !== undefined) return
    const revision = transitionVolumeLifecycle(state, { volumeFolderName, action: "revise", atMs: this.dependencies.now() })
    if (revision !== undefined) await saveVolumeLifecycleState(this.dependencies.workspace, workspaceRootRef, revision)
  }

  private async withVolumeLifecycle(workspaceRootRef: string, session: SynopsisConversationSession): Promise<SynopsisConversationSession> {
    const volume = await this.readFocusedVolume(workspaceRootRef, session)
    const state = volume.interview
    const pending = state?.pendingQuestion
    const pause = state?.scenePause
    const bound = pause === undefined || (pause.sessionId === session.sessionId && pause.chapterSequence === session.chapterSequence)
    const interview = state !== undefined && pending !== undefined && bound && volume.sceneChapter
      ? { mode: pause === undefined ? "questions" as const : "scene" as const, questionId: pending.id,
          field: pending.field, fieldLabel: nextCreativeSetupField(state)?.label ?? pending.field, scope: state.scope }
      : undefined
    // Returning to a chapter can reset the focus session's draft pointer; show the actual working version.
    const latest = interview?.mode === "scene" ? await this.readLatestEditableDraft(session.projectId, session.chapterSequence) : undefined
    return { ...session, ...(interview === undefined ? {} : { setupInterview: interview }),
      ...(latest === undefined ? {} : { draftVersionId: latest.versionId, lastDraftDigest: latest.bodyDigest }),
      volumeLifecycle: { ...volume.lifecycle, volumeFolderName: volume.folder } }
  }

  /** Host-only detour from one live interview question. Never enters planning, model or publication code. */
  private async handleSetupScene(input: SynopsisConversationSendInput, session: SynopsisConversationSession,
    volume: Awaited<ReturnType<SynopsisConversationService["readFocusedVolume"]>>): Promise<SynopsisConversationSendResult> {
    const state = volume.interview
    const pending = state?.pendingQuestion
    const pause = state?.scenePause
    const action = input.setupAction
    if (!state || !pending || state.status !== "collecting" || !volume.sceneChapter
      || (action && (action.sessionId !== session.sessionId || action.chapterSequence !== session.chapterSequence || action.questionId !== pending.id))
      || (pause && (pause.sessionId !== session.sessionId || pause.chapterSequence !== session.chapterSequence))) {
      throw new SynopsisInvalidStateError("试写操作已过期或焦点章已变化，请回到原章并刷新当前问题。")
    }
    if (input.setupAnswerTo !== undefined || input.preciseAction !== undefined || input.publishDraftVersionId !== undefined) {
      throw new SynopsisInvalidStateError("开书访谈已暂停；请先继续原访谈，试写不会作为答案或发布。")
    }
    const { conversation, creativeSetup, revisions } = this.dependencies
    const pausedState = { questionId: pending.id, field: pending.field, scope: state.scope }
    let appendedDraft: SynopsisConversationSendResult["appendedDraft"]
    if (action?.kind === "pause" && !pause) {
      const messages = await conversation.listMessages(session.sessionId)
      const original = messages.findLast(m => !m.hidden && m.role === "assistant" && m.choices?.some(c => c.setupQuestionId === pending.id))
      const optionLabels = original?.choices?.filter(c => c.setupQuestionId === pending.id).map(c => c.label) ?? []
      if (!original || optionLabels.length < 2) throw new SynopsisInvalidStateError("未找到当前访谈原题，请刷新后重试。")
      await creativeSetup.save(input.projectId, { ...state, updatedAtMs: this.dependencies.now(), scenePause: {
        sessionId: session.sessionId, chapterSequence: session.chapterSequence, questionText: original.content, optionLabels,
      } })
    } else if (action?.kind === "save") {
      if (!pause || !revisions) throw new SynopsisInvalidStateError("当前未在试写模式，不能保存这一幕。")
      const stored = await revisions.startForChapterSequence({ projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
        chapterSequence: session.chapterSequence, volumeFolderName: volume.folder,
        heading: parseSynopsisMarkdownPath(session.synopsisPath)?.titleLabel ?? session.title,
        body: input.message, source: "manual", workingDraftOnly: true,
        appendScene: { versionId: action.expectedVersionId,
          ...(action.expectedBodyDigest === undefined ? {} : { bodyDigest: action.expectedBodyDigest }),
          assertFocus: async () => {
            const live = await conversation.findActiveSession(input.projectId)
            if (live?.sessionId !== session.sessionId || live.chapterSequence !== session.chapterSequence || live.synopsisPath !== session.synopsisPath) {
              throw new SynopsisInvalidStateError("试写的焦点章已变化，本次未保存。")
            }
          } }, ...(input.signal === undefined ? {} : { signal: input.signal }) })
      const draft = await revisions.readRevision(stored.revisionTaskId)
      appendedDraft = { revisionTaskId: stored.revisionTaskId, draftVersionId: stored.versionId, chapterId: draft.chapterId, draftLabel: stored.label }
    } else if (action?.kind === "resume") {
      if (!pause) throw new SynopsisInvalidStateError("当前访谈并未暂停，请使用当前问题。")
      const messages = await conversation.listMessages(session.sessionId)
      const last = messages.findLast(m => !m.hidden && m.role === "assistant")
      // Usually the original question is still displayed. Restore its snapshot only if needed.
      if (!last?.choices?.some(c => c.setupQuestionId === pending.id)) {
        await conversation.appendMessage({ messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
          role: "assistant", content: pause.questionText, choices: pause.optionLabels.map(label => ({ label, action: "continue_discuss", setupQuestionId: pending.id })),
          createdAtMs: Math.max(this.dependencies.now(), (messages.at(-1)?.createdAtMs ?? 0) + 1) })
      }
      const { scenePause: _finished, ...resumed } = state
      await creativeSetup.save(input.projectId, { ...resumed, updatedAtMs: this.dependencies.now() })
    }
    const result = await this.list(input)
    if (!result.session) throw new SynopsisInvalidStateError("讨论会话不存在")
    return { ...result, session: result.session, ...(appendedDraft === undefined ? {} : { appendedDraft }),
      ...(action?.kind === "resume" ? { awaitingSetupInput: pausedState } : {}) }
  }

  private async runVolumeBoundary(
    input: Parameters<SynopsisConversationService["send"]>[0],
    session: SynopsisConversationSession,
    volume: Awaited<ReturnType<SynopsisConversationService["readFocusedVolume"]>>,
    action: VolumeBoundaryAction,
    confirmStage?: DiscussConfirmationCheckpoint,
    confirmWrite?: DiscussConfirmationCheckpoint,
  ): Promise<SynopsisConversationSendResult> {
    const now = this.dependencies.now()
    await this.hydrateDiscussUsage(input.projectId)
    synopsisConversationStreamHub.begin(input.projectId, session.sessionId, now)
    let focused = session
    let accepted = false
    let content = `当前停在「${VOLUME_BOUNDARY_LABEL[action]}」。`
    try {
      if (input.agentMode !== "plan") {
        const result = await this.runSynopsisDiscuss({
          projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, sessionId: session.sessionId,
          userMessage: input.message, heading: session.title, chapterSequence: session.chapterSequence,
          synopsisMarkdown: "", outlineMarkdown: "", userEditedSinceAgent: false, userEditedOutlineSinceAgent: false,
          activeGoals: [], chapterProgress: [], hookScheduleAudit: {
            requireCompleteHookSchedules: true, incompleteHooks: [], completeCount: 0, incompleteCount: 0,
          },
          model: input.model, volumeBoundary: action,
          ...(confirmStage === undefined ? {} : { confirmationMode: input.confirmationMode ?? "user_key", confirmStage }),
          ...(confirmWrite === undefined ? {} : { confirmWrite }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
          maxModelCalls: input.maxModelCalls ?? 2,
        })
        content = result.content
        if (isSynopsisSendCancelled(input.projectId) || input.signal?.aborted) throw new SynopsisSendCancelledError()
        if (result.volumeBoundaryAccepted) {
          if (confirmStage !== undefined && !(await confirmStage(`${action === "start" ? "开始" : action === "end" ? "结束" : "修订"}当前卷`))) {
            content += " 用户取消了卷阶段转换。"
          } else {
            const latest = await this.readFocusedVolume(input.workspaceRootRef, session)
            const next = transitionVolumeLifecycle(latest.state, {
              volumeFolderName: volume.folder, action, atMs: this.dependencies.now(), legacyStarted: latest.started,
            })
            if (next === undefined || (action === "end" && !latest.atCap)) {
              throw new SynopsisInvalidStateError("卷状态已变化，本轮没有写入，请重试。")
            }
            await saveVolumeLifecycleState(this.dependencies.workspace, input.workspaceRootRef, next)
            accepted = true
            if (action === "end") {
              try {
                const result = await this.setFocus({
                  projectId: input.projectId, workspaceRootRef: input.workspaceRootRef,
                  chapterSequence: await this.dependencies.chapters.nextChapterSequence(input.projectId), focusKind: "plot_synopsis",
                })
                focused = result.session
                content += ` 已切至「${focused.volumeLifecycle?.volumeFolderName ?? "下一卷"}」。`
              } catch (error) {
                if (!(error instanceof VolumeRolloverConflictError)) throw error
                content += ` ${error.message}`
              }
            }
          }
        }
      }
      await this.dependencies.conversation.appendMessage({
        messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
        role: "user", inputOrigin: conversationInputOrigin(input), content: input.message, createdAtMs: now,
      })
      await this.dependencies.conversation.appendMessage({
        messageId: this.dependencies.createId(), projectId: input.projectId, sessionId: session.sessionId,
        role: "assistant", content, createdAtMs: this.dependencies.now() + 1,
      })
      synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content })
      return {
        session: await this.withVolumeLifecycle(input.workspaceRootRef, focused),
        messages: [...await this.projectMessages(input)],
        ...(accepted && action !== "end" && conversationInputOrigin(input) === "automation"
          ? { autoContinue: { message: input.message } } : {}),
      }
    } finally {
      synopsisConversationStreamHub.clear(input.projectId)
    }
  }

  private async readVolumePlanningContext(
    workspaceRootRef: string,
    volumeFolderName: string,
    state: VolumePlanningState | undefined,
  ): Promise<VolumePlanningContext> {
    const context = buildVolumePlanningStatus(volumeFolderName, state)
    const artifacts = await Promise.all([".梗概.md", ".md"].map(async suffix =>
      this.dependencies.workspace.readMarkdown(workspaceRootRef, `大纲/${volumeFolderName}${suffix}`).catch(() => "")))
    const missing = [...context.missing]
    for (const [index, label] of ["卷梗概", "卷大纲"].entries()) {
      if (!volumePlanningMarkdownHasContent(artifacts[index]) && !missing.includes(label)) missing.push(label)
    }
    // Keep historical write counters intact: missing documents require restoration, not a new first-write history.
    return { ...context, ready: context.ready && missing.length === 0, missing }
  }

  private async saveVolumePlanningState(
    workspaceRootRef: string,
    state: VolumePlanningState,
  ): Promise<void> {
    await this.dependencies.workspace.saveUserMarkdown(
      workspaceRootRef,
      `大纲/${state.volumeFolderName}.批量计划.md`,
      serializeVolumePlanningState(state),
    )
  }

  /**
   * Host-owned「只讨论」: a local acknowledgment with no model call and no writes.
   * The user can keep typing ordinary text afterwards (in-stage discussion/revision).
   */
  private async runPreciseDiscussOnly(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    session: Awaited<ReturnType<SynopsisConversationService["ensureActiveSession"]>>
    message: string
  }>): Promise<SynopsisConversationSendResult> {
    const nowMs = this.dependencies.now()
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: input.session.sessionId,
      role: "user", inputOrigin: "host_action",
      content: input.message,
      createdAtMs: nowMs,
    })
    const content = "本轮仅讨论，没有改动梗概、细纲或正文。可以继续输入你的想法。"
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: input.session.sessionId,
      role: "assistant",
      content,
      createdAtMs: nowMs + 1,
    })
    const proceedProgress = await this.syncProceedProgressFromMaterials({
      projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef,
      session: input.session,
      proceedMode: "precise",
    })
    synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content })
    synopsisConversationStreamHub.clear(input.projectId)
    const session = await this.dependencies.conversation.findSession(input.session.sessionId)
    if (session === undefined) throw new SynopsisInvalidStateError("讨论会话不存在")
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, session),
      messages: [...await this.projectMessages(input)],
      proceedProgress,
    }
  }

  private async publishConfirmedDraftIfRequested(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    session: Awaited<ReturnType<SynopsisConversationService["ensureActiveSession"]>>
    message: string
    draftVersionId: string
    model: AIModelPort
    autoContinueNextChapter: boolean
    /** Explicit precise publish moves focus to the next chapter but never writes it. */
    focusNextChapter?: boolean
    /** Append host-owned precise direct-control choices to the assistant result. */
    hostChoices?: boolean
    chapterIntent?: ChapterNarrativeIntent
    presentation?: SynopsisToolContext["presentation"]
    deadlineMs?: number
    signal?: AbortSignal
  }>): Promise<SynopsisConversationSendResult> {
    if (this.dependencies.publishDraft === undefined) throw new SynopsisInvalidStateError("正文发布服务不可用。")
    if (input.hostChoices === true && !await this.hasCompleteFocusedPlanning(input.workspaceRootRef, input.session)) {
      throw new SynopsisInvalidStateError("当前章的构思材料缺失，请先通过「开始构思」一次生成梗概、细纲和草稿。")
    }
    const draft = await this.findPublishableFocusDraft(input.projectId, input.session.chapterSequence)
    if (draft?.draftVersionId !== input.draftVersionId) {
      throw new SynopsisInvalidStateError("这份草稿已变更或不可发布，请核对当前版本后重新确认。")
    }
    const nowMs = this.dependencies.now()
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: input.session.sessionId,
      role: "user", inputOrigin: "host_action",
      content: input.message,
      createdAtMs: nowMs,
    })
    synopsisConversationStreamHub.setProceedProgress(
      input.projectId,
      { stage: "body_discuss", status: "running" },
      nowMs,
    )
    let content: string
    let autoContinue: { message: string } | undefined
    let choices: SynopsisConversationChoice[] | undefined
    try {
      const published = await this.dependencies.publishDraft({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        sessionId: input.session.sessionId,
        chapterSequence: input.session.chapterSequence,
        model: input.model,
        revisionTaskId: draft.revisionTaskId,
        draftVersionId: draft.draftVersionId,
        ...(input.chapterIntent === undefined ? {} : { chapterIntent: input.chapterIntent }),
        ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
        ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const done = published.status === "completed" && published.error === undefined
      content = done
        ? `已确认草稿（${draft.draftLabel}）。设定抽取与章节入库已完成，正文已落盘。`
        : published.summary ?? published.error ?? "草稿已确认，但正文尚未落盘。"
      if (done) {
        synopsisConversationStreamHub.setProceedProgress(
          input.projectId,
          { stage: "body_discuss", status: "done" },
          this.dependencies.now(),
        )
      }
      const volume = done ? await this.readFocusedVolume(input.workspaceRootRef, input.session) : undefined
      if (volume?.atCap && volume.state?.endedAtMs === undefined) {
        // Existing volume guard: the cap blocks focusing chapter N+1 until the volume is ended.
        autoContinue = { message: "本卷计划章节已全部发布，请标记卷末并开启下一卷。" }
      } else if (done && input.focusNextChapter === true) {
        const nextSequence = input.session.chapterSequence + 1
        try {
          const focused = await this.setFocus({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            chapterSequence: nextSequence,
            focusKind: "plot_synopsis",
          })
          content += `\n\n已将讨论焦点移到第${String(nextSequence)}章，并进入新章要求阶段。`
          const folder = extractVolumeFolderNameFromPath(focused.session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME
          const volumeState = await this.readVolumePlanningState(input.workspaceRootRef, folder)
          const volumePlanning = await this.readVolumePlanningContext(input.workspaceRootRef, folder, volumeState)
          const goals = await this.dependencies.goals.list(input.projectId)
          const chapterRequirements = await this.runSynopsisDiscuss({
            projectId: input.projectId,
            workspaceRootRef: input.workspaceRootRef,
            sessionId: focused.session.sessionId,
            userMessage: `第${String(input.session.chapterSequence)}章已经入库，请进入第${String(nextSequence)}章的新章要求阶段。`,
            heading: focused.session.title,
            chapterSequence: nextSequence,
            synopsisMarkdown: "",
            outlineMarkdown: "",
            userEditedSinceAgent: false,
            userEditedOutlineSinceAgent: false,
            activeGoals: selectGoalsForChapterContext(goals.goals, nextSequence),
            chapterProgress: goals.progress.filter((item) => item.chapterSequence === nextSequence && item.status !== "superseded"),
            hookScheduleAudit: await this.dependencies.goals.auditHookSchedules(input.projectId),
            model: input.model,
            proceedMode: "precise",
            businessStage: "new-chapter",
            authorMessage: null,
            volumePlanning,
            composeText: true,
            writeScope: {},
            allowWorkflowTools: false,
            allowChapterWorkflowTools: false,
            maxModelCalls: 2,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
          content += `\n\n${chapterRequirements.content}`
          await this.syncProceedProgressFromMaterials({ ...input, session: focused.session, proceedMode: "precise" })
        } catch (error) {
          content += `\n\n正文已发布；未能自动进入第${String(nextSequence)}章：${error instanceof Error ? error.message : String(error)}`
        }
      } else if (done && input.autoContinueNextChapter) {
        autoContinue = { message: publishedChapterAutoContinueMessage(input.session.chapterSequence) }
      } else if (!done) {
        choices = withDraftConfirmationChoice(undefined, draft)
      }
      if (input.hostChoices === true) {
        // 发布成功（含卷末边界）后不再给「开始构思」：下一章先进入新章要求，
        // 讨论后由 assistant 结果再给 host 按钮，避免在已发布章节上误导 Start。
        // 发布失败时保留版本绑定发布 + 仅讨论，供用户重试。
        choices = done ? undefined : buildPreciseHostChoices(draft, input.session.chapterSequence)
      }
    } catch (error) {
      content = error instanceof Error ? error.message : String(error)
    }
    await this.dependencies.conversation.appendMessage({
      messageId: this.dependencies.createId(),
      projectId: input.projectId,
      sessionId: input.session.sessionId,
      role: "assistant",
      content,
      ...(choices === undefined ? {} : { choices }),
      createdAtMs: nowMs + 1,
    })
    const usage = synopsisConversationStreamHub.readCumulativeUsage(input.projectId)
    const proceedProgress = synopsisConversationStreamHub.peek(
      input.projectId,
      input.session.sessionId,
    ).proceedProgress
    synopsisConversationStreamHub.complete(input.projectId, this.dependencies.now(), { content })
    synopsisConversationStreamHub.clear(input.projectId)
    const session = await this.dependencies.conversation.findSession(input.session.sessionId)
    if (session === undefined) throw new SynopsisInvalidStateError("讨论会话不存在")
    return {
      session: await this.withVolumeLifecycle(input.workspaceRootRef, session),
      messages: [...await this.projectMessages(input)],
      ...(usage === undefined ? {} : { usage }),
      ...(autoContinue === undefined ? {} : { autoContinue }),
      ...(proceedProgress === undefined ? {} : { proceedProgress }),
    }
  }

  /** Derive and publish proceedProgress from on-disk materials for list/start/setFocus. */
  private async syncProceedProgressFromMaterials(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    session: SynopsisConversationSession
    proceedMode?: DiscussProceedMode
    customProceedGates?: DiscussCustomProceedGates
  }>): Promise<DiscussProceedProgress> {
    const synopsisMarkdown = await this.readSynopsisFile(input.workspaceRootRef, input.session.synopsisPath)
    const outlinePath = siblingPlanningMarkdownPath(input.session.synopsisPath, "outline")
      ?? deriveOutlineMarkdownPath(
        input.session.chapterSequence,
        input.session.title,
        extractVolumeFolderNameFromPath(input.session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME,
      )
    const outlineMarkdown = await this.readSynopsisFile(input.workspaceRootRef, outlinePath)
    const chapterBodyMarkdown = await this.readFocusedCommittedBody(
      input.projectId,
      input.workspaceRootRef,
      input.session.chapterSequence,
    )
    const latestDraftMarkdown = await this.readFocusedLatestDraft(
      input.projectId,
      input.session.chapterSequence,
    )
    const publishableDraft = await this.findPublishableFocusDraft(
      input.projectId,
      input.session.chapterSequence,
    )
    const synopsisReady = hasPlanningContent(synopsisMarkdown, true)
    const outlineReady = hasPlanningContent(outlineMarkdown, false)
    // Restage clears draftVersionId / draftContentState; orphan revision rows must not keep
    // the proceed bar on 草稿 after the user rewound to 梗概 or 细纲.
    const draftReady = input.session.draftVersionId !== undefined
      && input.session.draftContentState !== "empty"
      && (
        (latestDraftMarkdown?.trim().length ?? 0) > 0
        || publishableDraft !== undefined
      )
    const chapterPublished = (chapterBodyMarkdown?.trim().length ?? 0) > 0
    const stage = resolveDiscussPipelineStage({
      synopsisReady,
      outlineReady,
      draftReady,
      ...(chapterPublished ? { chapterPublished: true } : {}),
    })
    const proceedMode = input.proceedMode ?? "single"
    const autonomous = resolveProceedAutonomy({
      mode: proceedMode,
      stage,
      ...(input.customProceedGates === undefined ? {} : { customGates: input.customProceedGates }),
    })
    const progress: DiscussProceedProgress = {
      stage,
      status: autonomous ? "running" : "waiting",
    }
    synopsisConversationStreamHub.setProceedProgress(
      input.projectId,
      progress,
      this.dependencies.now(),
    )
    return progress
  }

  private async hasCompleteFocusedPlanning(workspaceRootRef: string, session: SynopsisConversationSession): Promise<boolean> {
    const outlinePath = siblingPlanningMarkdownPath(session.synopsisPath, "outline")
      ?? deriveOutlineMarkdownPath(session.chapterSequence, session.title,
        extractVolumeFolderNameFromPath(session.synopsisPath) ?? DEFAULT_VOLUME_FOLDER_NAME)
    const [synopsis, outline] = await Promise.all([
      this.readSynopsisFile(workspaceRootRef, session.synopsisPath),
      this.readSynopsisFile(workspaceRootRef, outlinePath),
    ])
    return hasPlanningContent(synopsis, true) && hasPlanningContent(outline, false)
  }

  private async findPublishableFocusDraft(
    projectId: ProjectId,
    chapterSequence: number,
  ): Promise<Readonly<{
    revisionTaskId: string
    draftVersionId: string
    draftLabel: string
    chapterId: string
  }> | undefined> {
    const revisions = this.dependencies.revisions
    if (revisions === undefined) return undefined
    const workspace = await revisions.getDraftWorkspace({ projectId, chapterSequence })
    if (workspace === undefined || !PUBLISHABLE_DRAFT_STATUSES.has(workspace.status)) return undefined
    const listed = await revisions.listDraftVersions(workspace.revisionTaskId)
    const latest = listed.versions.find((version) => version.isLatest) ?? listed.versions.at(-1)
    if (latest === undefined) return undefined
    return {
      revisionTaskId: workspace.revisionTaskId,
      draftVersionId: latest.versionId,
      draftLabel: latest.label,
      chapterId: workspace.chapterId,
    }
  }

  private async readFocusedCommittedBody(
    projectId: ProjectId,
    workspaceRootRef: string,
    sequence: number,
  ): Promise<string | undefined> {
    const indexed = await this.dependencies.chapterIndex.findBySequence(projectId, sequence)
    if (indexed === undefined) return undefined
    const version = await this.dependencies.documents.findStoredVersion(projectId, indexed.currentSourceId)
    if (version !== undefined) {
      try {
        const content = await this.dependencies.internalStore.readDocument(version.contentRef)
        if (content.trim().length > 0) return content
      } catch {
        // Fall through to the published workspace file the user can already open.
      }
    }
    try {
      const published = await this.dependencies.workspace.readMarkdown(
        workspaceRootRef,
        indexed.currentPublishPath,
      )
      return published.trim().length === 0 ? undefined : published
    } catch {
      return undefined
    }
  }

  private async readLatestEditableDraft(projectId: ProjectId, chapterSequence: number) {
    const revisions = this.dependencies.revisions
    if (revisions === undefined) return undefined
    const workspace = await revisions.getDraftWorkspace({ projectId, chapterSequence })
    if (workspace === undefined) return undefined
    const { versions } = await revisions.listDraftVersions(workspace.revisionTaskId)
    return versions.at(-1)
  }

  private async readFocusedLatestDraft(
    projectId: ProjectId,
    sequence: number,
  ): Promise<string | undefined> {
    const revisions = this.dependencies.revisions
    if (revisions === undefined) return undefined
    const indexed = await this.dependencies.chapterIndex.findBySequence(projectId, sequence)
    const active = indexed === undefined
      ? await revisions.getDraftWorkspace({ projectId, chapterSequence: sequence })
      : await revisions.findActiveRevision(projectId, indexed.chapterId)
    if (active === undefined) return undefined
    const listed = await revisions.listDraftVersions(active.revisionTaskId)
    const latest = listed.versions.find((version) => version.isLatest) ?? listed.versions.at(-1)
    if (latest === undefined || latest.body.trim().length === 0) return undefined
    return assembleChapterDocument(latest.heading, latest.body)
  }

  private async persistVolumeChapterPlan(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    plan: VolumeChapterPlan
    volumeFolderName: string
    synopsisPath?: string
    outlinePath?: string
  }>): Promise<Readonly<{ synopsisPath: string; outlinePath: string; title: string }>> {
    const existingPath = input.synopsisPath ?? input.outlinePath
    const existingTitle = existingPath === undefined ? undefined
      : (parseSynopsisMarkdownPath(existingPath) ?? parseOutlineMarkdownPath(existingPath))?.title
    const title = existingTitle || input.plan.chapterTitle?.trim()
      || extractSynopsisTitleFromDocument(input.plan.synopsisBody)
      || formatChapterSequenceLabel(input.plan.chapterSequence)
    const synopsisPath = input.synopsisPath ?? deriveSynopsisMarkdownPath(
      input.plan.chapterSequence,
      title,
      input.volumeFolderName,
    )
    const outlinePath = input.outlinePath ?? deriveOutlineMarkdownPath(
      input.plan.chapterSequence,
      title,
      input.volumeFolderName,
    )
    this.emitDiscussEdit(input.projectId, {
      path: synopsisPath,
      kind: "synopsis",
      status: "running",
      summary: `正在写入第 ${String(input.plan.chapterSequence)} 章梗概`,
    })
    await this.dependencies.workspace.saveSynopsisMarkdown(
      input.workspaceRootRef,
      synopsisPath,
      input.plan.synopsisBody,
    )
    this.emitDiscussEdit(input.projectId, {
      path: synopsisPath,
      kind: "synopsis",
      status: "completed",
      summary: `已写入第 ${String(input.plan.chapterSequence)} 章梗概`,
    })
    this.emitDiscussEdit(input.projectId, {
      path: outlinePath,
      kind: "outline",
      status: "running",
      summary: `正在写入第 ${String(input.plan.chapterSequence)} 章细纲`,
    })
    await this.dependencies.workspace.saveSynopsisMarkdown(
      input.workspaceRootRef,
      outlinePath,
      input.plan.outlineBody,
    )
    this.emitDiscussEdit(input.projectId, {
      path: outlinePath,
      kind: "outline",
      status: "completed",
      summary: `已写入第 ${String(input.plan.chapterSequence)} 章细纲`,
    })
    return { synopsisPath, outlinePath, title }
  }

  private async readDiscussProgressFingerprint(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
    draftVersionId: string | undefined
    styleStatus: string
  }>): Promise<string> {
    const catalog = await this.dependencies.catalog.createSnapshot({
      snapshotId: this.dependencies.createId(), projectId: input.projectId,
      workspaceRootRef: input.workspaceRootRef, generatedAtMs: this.dependencies.now(),
    })
    return digest({
      files: catalog.entries.filter((entry) => entry.entryKind === "file")
        .map((entry) => ({ path: entry.relativePath, digest: entry.digest ?? null }))
        .sort((left, right) => left.path.localeCompare(right.path)),
      chapterSequence: input.chapterSequence, draftVersionId: input.draftVersionId ?? null,
      styleStatus: input.styleStatus, goals: await this.dependencies.goals.list(input.projectId),
    })
  }

  private async applyDiscussChapterDraft(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
    proposal?: ChapterDraftProposal
    volumeFolderName?: string
    messageId: string
    validateBody?: (body: string) => void
    workingDraftOnly?: true
    signal?: AbortSignal
  }>): Promise<Readonly<{
    appended?: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
    unchanged?: true
    versionId?: string
    notice?: string
    deferredSequence?: number
    blocked?: boolean
  }>> {
    if (input.proposal === undefined) return {}
    const revisions = this.dependencies.revisions
    if (revisions === undefined) {
      return { notice: "本章修订服务不可用，修订正文未写入草稿。", blocked: true }
    }
    const prepareBody = async (body: string, path: string) => {
      try {
        input.signal?.throwIfAborted()
        const written = await this.writeChapterFile(body, input.signal)
        input.signal?.throwIfAborted()
        return { body: written } as const
      } catch (error) {
        input.signal?.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        const notice = `草稿未保存：${reason}`
        this.emitDiscussEdit(input.projectId, { path, kind: "draft", status: "failed", summary: notice })
        return { notice, blocked: true } as const
      }
    }
    const indexed = await this.dependencies.chapterIndex.findBySequence(input.projectId, input.chapterSequence)
    if (indexed === undefined) {
      const nextSequence = input.workingDraftOnly === true ? input.chapterSequence
        : await this.waitForChapterSequenceGate(input.projectId, input.chapterSequence)
      if (input.chapterSequence > nextSequence) {
        this.emitDiscussEdit(input.projectId, {
          path: deriveChapterPublishPath(
            `${formatChapterSequenceLabel(input.chapterSequence)} 待命名`,
            input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME,
          ),
          kind: "draft",
          status: "failed",
          summary: `门禁延后：须先发布第${String(nextSequence)}章`,
        })
        return {
          notice: discussChapterSequenceGateHint(nextSequence, [input.chapterSequence]),
          deferredSequence: input.chapterSequence,
        }
      }
      const proposedHeading = normalizeDiscussDraftHeading(input.proposal.heading, "待命名")
      const shortHeading = proposedHeading.replace(/^第(?:\d+|[零一二三四五六七八九十百千万]+)章\s*/u, "")
      const heading = `${formatChapterSequenceLabel(input.chapterSequence)} ${shortHeading}`.trimEnd()
      const body = stripHeadingFromDraftBody(heading, input.proposal.body, input.chapterSequence)
      input.validateBody?.(body)
      if (body.trim().length === 0) return { notice: "正文为空，未写入草稿。", blocked: true }
      const prepared = await prepareBody(body, deriveChapterPublishPath(heading, input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME))
      if ("blocked" in prepared) return prepared
      try {
        const stored = await revisions.startForChapterSequence({
          projectId: input.projectId,
          workspaceRootRef: input.workspaceRootRef,
          chapterSequence: input.chapterSequence,
          heading,
          body: prepared.body,
          volumeFolderName: input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME,
          source: "agent",
          messageId: input.messageId,
          reuseUnchanged: true,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.proposal.base === "draft" && input.proposal.baseDraftVersionId !== undefined
            ? { parentVersionId: input.proposal.baseDraftVersionId } : {}),
          ...(input.workingDraftOnly === true ? { workingDraftOnly: true } : {}),
        })
        const draft = await revisions.readRevision(stored.revisionTaskId)
        if (stored.unchanged) {
          const notice = `草稿未变（仍为 ${stored.label}）`
          this.emitDiscussEdit(input.projectId, { path: draft.publishPath ?? deriveChapterPublishPath(heading, input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME), kind: "draft", status: "completed", summary: notice })
          return { unchanged: true, notice, versionId: stored.versionId }
        }
        this.emitDiscussEdit(input.projectId, {
          path: draft.publishPath ?? deriveChapterPublishPath(heading, input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME),
          kind: "draft",
          status: "completed",
          summary: `已写入草稿 ${stored.label}`,
        })
        return { appended: {
          revisionTaskId: stored.revisionTaskId,
          chapterId: draft.chapterId,
          draftVersionId: stored.versionId,
          draftLabel: stored.label,
        } }
      } catch (error) {
        if (isPrecedingChapterPublishGateError(error)) {
          const allowed = await this.dependencies.chapters.nextChapterSequence(input.projectId)
          this.emitDiscussEdit(input.projectId, {
            path: deriveChapterPublishPath(heading, input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME),
            kind: "draft",
            status: "failed",
            summary: `门禁延后：须先发布第${String(allowed)}章`,
          })
          return {
            notice: discussChapterSequenceGateHint(allowed, [input.chapterSequence]),
            deferredSequence: input.chapterSequence,
          }
        }
        if (error instanceof RevisionInvalidStateError) {
          this.emitDiscussEdit(input.projectId, {
            path: deriveChapterPublishPath(heading, input.volumeFolderName ?? DEFAULT_VOLUME_FOLDER_NAME),
            kind: "draft",
            status: "failed",
            summary: error.message,
          })
          runtimeLog("warn", "synopsis-conversation", "draft.save_blocked", {
            projectId: input.projectId,
            chapterSequence: input.chapterSequence,
            reason: error.message,
          })
          return { notice: `草稿未保存：${error.message}`, blocked: true }
        }
        throw error
      }
    }
    const current = await revisions.read(input.projectId, indexed.chapterId)
    const proposedHeading = normalizeDiscussDraftHeading(input.proposal.heading, current.heading)
    const heading = proposedHeading === parseSynopsisTitleFromLabel(current.heading) ? current.heading : proposedHeading
    const body = stripHeadingFromDraftBody(heading, input.proposal.body, input.chapterSequence)
    input.validateBody?.(body)
    if (body.trim().length === 0) {
      return { notice: "修订正文为空，未写入草稿。", blocked: true }
    }
    const prepared = await prepareBody(body, indexed.currentPublishPath)
    if ("blocked" in prepared) return prepared
    this.emitDiscussEdit(input.projectId, {
      path: indexed.currentPublishPath,
      kind: "draft",
      status: "running",
      summary: "正在写入修订草稿",
    })
    input.signal?.throwIfAborted()
    const stored = await revisions.startForChapterSequence({
      projectId: input.projectId, workspaceRootRef: input.workspaceRootRef, chapterSequence: input.chapterSequence,
      source: "agent", heading, body: prepared.body, messageId: input.messageId, reuseUnchanged: true,
      ...(input.workingDraftOnly === true ? { workingDraftOnly: true } : {}),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.proposal.base === "draft" && input.proposal.baseDraftVersionId !== undefined
        ? { parentVersionId: input.proposal.baseDraftVersionId }
        : {}),
    })
    const notice = stored.unchanged ? `草稿未变（仍为 ${stored.label}）` : `已写入草稿 ${stored.label}`
    this.emitDiscussEdit(input.projectId, { path: indexed.currentPublishPath, kind: "draft", status: "completed", summary: notice })
    if (stored.unchanged) return { unchanged: true, notice, versionId: stored.versionId }
    return {
      appended: {
        revisionTaskId: stored.revisionTaskId,
        chapterId: indexed.chapterId,
        draftVersionId: stored.versionId,
        draftLabel: stored.label,
      },
    }
  }

  private async synopsisFileExists(workspaceRootRef: string, synopsisPath: string): Promise<boolean> {
    const content = await this.readSynopsisFile(workspaceRootRef, synopsisPath)
    return content.length > 0
  }

  private async applyTitleAlignTarget(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
    target: "body" | "planning"
    synopsisPath: string
    sessionTitle: string
    volumeFolderName: string
  }>): Promise<Readonly<{
    synopsisPath: string
    sessionTitle: string
    notices: readonly string[]
  }>> {
    const notices: string[] = []
    if (input.target === "body") {
      const indexed = await this.dependencies.chapterIndex.findBySequence(input.projectId, input.chapterSequence)
      const issue = await this.dependencies.chapterSynopsis.detectTitleAlignmentIssue({
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: input.chapterSequence,
      })
      const onDiskBody = indexed?.currentPublishPath === undefined && issue === undefined
        ? await this.dependencies.chapterSynopsis.findBodyFile({
            workspaceRootRef: input.workspaceRootRef,
            chapterSequence: input.chapterSequence,
          })
        : undefined
      const bodyPath = indexed?.currentPublishPath ?? issue?.bodyPath ?? onDiskBody?.path
      const bodyHeading = issue?.bodyHeading
        ?? (bodyPath === undefined
          ? undefined
          : bodyPath.replaceAll("\\", "/").split("/").at(-1)?.replace(/\.md$/u, ""))
      if (bodyPath === undefined || bodyHeading === undefined) {
        notices.push("本章还没有正文文件，无需按正文对齐标题。")
        return { synopsisPath: input.synopsisPath, sessionTitle: input.sessionTitle, notices }
      }
      if (issue === undefined) {
        const planning = await this.dependencies.chapterSynopsis.findPlanningHeading({
          workspaceRootRef: input.workspaceRootRef,
          chapterSequence: input.chapterSequence,
        })
        const planningShort = planning === undefined
          ? undefined
          : parseSynopsisTitleFromLabel(planning.titleLabel) ?? planning.titleLabel
        const bodyShort = parseSynopsisTitleFromLabel(bodyHeading) ?? bodyHeading
        if (planningShort === bodyShort) {
          notices.push(`标题已一致（${bodyHeading}），无需再对齐。`)
          return { synopsisPath: input.synopsisPath, sessionTitle: input.sessionTitle, notices }
        }
      }
      await this.dependencies.chapterSynopsis.alignPlanningTitlesToPublishedHeading({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: input.chapterSequence,
        chapterHeading: bodyHeading,
        chapterPath: bodyPath,
      })
      const shortTitle = parseSynopsisTitleFromLabel(bodyHeading) ?? bodyHeading
      const nextSynopsis = deriveSynopsisMarkdownPath(
        input.chapterSequence,
        shortTitle,
        extractVolumeFolderNameFromPath(bodyPath) ?? input.volumeFolderName,
      )
      notices.push(
        `已按正文标题对齐梗概/细纲（→ ${bodyHeading}）。请刷新文件树验收：同章应只剩一个折叠入口，关联栏梗概/细纲应变为已创建。`,
      )
      return { synopsisPath: nextSynopsis, sessionTitle: shortTitle, notices }
    }

    const planning = await this.dependencies.chapterSynopsis.findPlanningHeading({
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: input.chapterSequence,
    })
    const indexed = await this.dependencies.chapterIndex.findBySequence(input.projectId, input.chapterSequence)
    const issue = await this.dependencies.chapterSynopsis.detectTitleAlignmentIssue({
      workspaceRootRef: input.workspaceRootRef,
      chapterSequence: input.chapterSequence,
    })
    const currentBodyPath = indexed?.currentPublishPath ?? issue?.bodyPath
    if (planning === undefined || currentBodyPath === undefined) {
      notices.push("未能同时找到规划文件与正文，titleAlignTarget=planning 未执行。")
      return { synopsisPath: input.synopsisPath, sessionTitle: input.sessionTitle, notices }
    }
    const nextHeading = normalizeChapterHeading(planning.titleLabel)
    const nextBodyPath = deriveChapterPublishPath(nextHeading, planning.volumeFolderName)
    if (currentBodyPath !== nextBodyPath || indexed !== undefined) {
      const content = await this.dependencies.workspace.readMarkdown(
        input.workspaceRootRef,
        currentBodyPath,
      )
      let nextContent = content
      try {
        const body = readChapterBody(
          currentBodyPath.replaceAll("\\", "/").split("/").at(-1)?.replace(/\.md$/u, "") ?? nextHeading,
          content,
        )
        nextContent = assembleChapterDocument(nextHeading, body)
      } catch {
        nextContent = content
      }
      if (currentBodyPath !== nextBodyPath || nextContent !== content) {
        await this.dependencies.workspace.replacePublishedChapter(
          input.workspaceRootRef,
          currentBodyPath,
          nextBodyPath,
          digest(content),
          nextContent,
        )
      }
      if (indexed !== undefined) {
        await this.dependencies.chapterIndex.updateCurrent({
          projectId: input.projectId,
          chapterId: indexed.chapterId,
          currentSourceId: indexed.currentSourceId,
          currentPublishPath: nextBodyPath,
        })
        await this.dependencies.documents.updateCommittedChapterSurface({
          projectId: input.projectId,
          chapterId: indexed.chapterId,
          heading: nextHeading,
          publishPath: nextBodyPath,
        })
      }
    }
    const shortTitle = parseSynopsisTitleFromLabel(planning.titleLabel) ?? planning.titleLabel
    const nextSynopsis = deriveSynopsisMarkdownPath(
      input.chapterSequence,
      shortTitle,
      planning.volumeFolderName,
    )
    notices.push(
      `已按细纲/梗概标题重命名正文（→ ${planning.titleLabel}）。请刷新文件树验收：同章应只剩一个折叠入口。`,
    )
    return {
      synopsisPath: nextSynopsis,
      sessionTitle: shortTitle,
      notices,
    }
  }

}

function summarizeSynopsisToolRunResult(result: Record<string, unknown>): string {
  const status = typeof result.status === "string" ? result.status : "unknown"
  if (status === "error") {
    const message = typeof result.message === "string" ? result.message.trim() : ""
    return message.length === 0 ? "tool_failed" : truncateToolRunSummary(message)
  }
  if (status === "described") return "described"
  if (status === "graph_search_completed") {
    const resultData = result.result as { resultCount: number; truncated: boolean }
    return `世界图检索：返回 ${resultData.resultCount} 条证据${resultData.truncated ? "（达到检索上限）" : ""}`
  }
  if (status === "publication_discussion" || status === "publication_submitted") {
    const confirmation = result.confirmation as { answer: SynopsisAuthorAnswer; draft: { draftLabel: string } } | undefined
    const publication = result.result as { summary?: string } | undefined
    const summary = status === "publication_discussion"
      ? confirmation?.answer.kind === "custom" ? `作者回复：${confirmation.answer.text}` : "作者选择仅讨论，未发布。"
      : publication?.summary ?? "已提交正文入库。"
    return truncateToolRunSummary(confirmation ? `${confirmation.draft.draftLabel} · ${summary}` : summary)
  }
  if (status === "synopsis_written" || status === "outline_written" || status === "draft_written"
    || status === "draft_chunk_accepted") {
    const payload = result.result
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>
      const chunk = record.chunk !== null && typeof record.chunk === "object" && !Array.isArray(record.chunk)
        ? record.chunk as Record<string, unknown>
        : undefined
      if (status === "draft_chunk_accepted" && chunk !== undefined) {
        const index = typeof chunk.index === "number" ? chunk.index : "?"
        const chars = typeof chunk.receivedChars === "number" ? chunk.receivedChars : "?"
        const next = typeof chunk.nextIndex === "number" ? chunk.nextIndex : "?"
        return `草稿分块 ${String(index)} 已接收（累计 ${String(chars)} 字；下一块 ${String(next)}）`
      }
      const preview = typeof record.markdown === "string" ? record.markdown
        : typeof record.body === "string" ? record.body
          : Array.isArray(record.ops) ? `patch ops=${String(record.ops.length)}` : ""
      const planningState = record.persisted === true ? "已保存" : "已接收"
      const label = status === "synopsis_written" ? `梗概${planningState}`
        : status === "outline_written" ? `细纲${planningState}`
          : "草稿已写入"
      if (preview.trim().length === 0) return label
      return truncateToolRunSummary(`${label}\n${preview.trim()}`)
    }
    return status
  }
  if (status === "skill_already_loaded") return `复用本轮已加载的 Skill：${typeof result.skillId === "string" ? result.skillId : ""}`
  if (status === "skill_loaded") {
    const skillId = typeof result.skillId === "string" && result.skillId.trim().length > 0
      ? result.skillId.trim()
      : undefined
    const payload = result.result
    const name = payload !== null && typeof payload === "object" && !Array.isArray(payload)
      && typeof (payload as Record<string, unknown>).name === "string"
      && String((payload as Record<string, unknown>).name).trim().length > 0
      ? String((payload as Record<string, unknown>).name).trim()
      : undefined
    if (skillId !== undefined && name !== undefined && name !== skillId) {
      return `已加载 skill：${skillId}（${name}）`
    }
    if (skillId !== undefined) return `已加载 skill：${skillId}`
    return "已加载 skill"
  }
  if (status === "bash_completed") {
    const payload = result.result
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      const bash = payload as Record<string, unknown>
      const exit = bash.exitCode === null || bash.exitCode === undefined ? "?" : String(bash.exitCode)
      const stdout = typeof bash.stdout === "string" ? bash.stdout.trim() : ""
      const stderr = typeof bash.stderr === "string" ? bash.stderr.trim() : ""
      const body = stdout.length > 0 ? stdout : stderr
      const timedOut = bash.timedOut === true ? " timedOut" : ""
      if (body.length === 0) return `exit=${exit}${timedOut}`
      return truncateToolRunSummary(`exit=${exit}${timedOut}\n${body}`)
    }
  }
  return truncateToolRunSummary(status)
}

function truncateToolRunSummary(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n").trim()
  if (normalized.length <= 1_200) return normalized
  return `${normalized.slice(0, 1_199)}…`
}

/** Discussion and handoff text cannot carry work title/description metadata. */
function stripWorkMetadataTags(text: string): string {
  return text.replace(/<work-title>[\s\S]*?<\/work-title>/gu, "")
    .replace(/<work-description>[\s\S]*?<\/work-description>/gu, "")
}

/** Schema / phase-contract failures that the discuss loop can still recover from. */
export function isRecoverableDiscussPhaseContractError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes("phase contract") && !message.includes("toolRequest 不可与")) return false
  // Network/config failures must still surface; only schema-shaped contract errors retry.
  if (error !== null && typeof error === "object" && "kind" in error) {
    const kind = (error as { kind?: unknown }).kind
    if (kind !== undefined && kind !== "schema") return false
  }
  return true
}

export function discussPhaseContractRepairHint(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (isDiscussToolExclusiveContractError(error)) {
    return renderRuntimePrompt("discuss-repairs", "phase-contract-tool-exclusive")
  }
  return renderRuntimePrompt("discuss-repairs", "phase-contract-invalid", { validationIssue: message.slice(0, 400) })
}

function isDiscussToolExclusiveContractError(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes("toolRequest 不可与")
}

function mapSynopsisStagingPatch(patch: {
  entryId?: string | undefined
  title: string
  body: string
  promoteTargetPath?: string | undefined
  status?: StagingEntryPatch["status"] | undefined
}): StagingEntryPatch {
  return {
    title: patch.title,
    body: patch.body,
    ...(patch.entryId === undefined ? {} : { entryId: patch.entryId }),
    ...(patch.promoteTargetPath === undefined ? {} : { promoteTargetPath: patch.promoteTargetPath }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
  }
}

function mapSynopsisStagingDelta(delta: {
  notes?: readonly {
    entryId?: string | undefined
    title: string
    body: string
    promoteTargetPath?: string | undefined
    status?: StagingEntryPatch["status"] | undefined
  }[] | undefined
  characters?: readonly {
    entryId?: string | undefined
    title: string
    body: string
    promoteTargetPath?: string | undefined
    status?: StagingEntryPatch["status"] | undefined
  }[] | undefined
  worldRules?: readonly {
    entryId?: string | undefined
    title: string
    body: string
    promoteTargetPath?: string | undefined
    status?: StagingEntryPatch["status"] | undefined
  }[] | undefined
  promoteHints?: readonly {
    entryId?: string | undefined
    title: string
    body: string
    promoteTargetPath?: string | undefined
    status?: StagingEntryPatch["status"] | undefined
  }[] | undefined
}): Readonly<{
  notes?: readonly StagingEntryPatch[]
  characters?: readonly StagingEntryPatch[]
  worldRules?: readonly StagingEntryPatch[]
  promoteHints?: readonly StagingEntryPatch[]
}> {
  return {
    ...(delta.notes === undefined ? {} : { notes: delta.notes.map(mapSynopsisStagingPatch) }),
    ...(delta.characters === undefined ? {} : { characters: delta.characters.map(mapSynopsisStagingPatch) }),
    ...(delta.worldRules === undefined ? {} : { worldRules: delta.worldRules.map(mapSynopsisStagingPatch) }),
    ...(delta.promoteHints === undefined ? {} : { promoteHints: delta.promoteHints.map(mapSynopsisStagingPatch) }),
  }
}

function mapSynopsisStagingPromote(promote: {
  settingsWrites: readonly {
    entryId: string
    relativePath: string
    markdown: string
    readmeEntry?: string | undefined
    mode: "create" | "update"
  }[]
  goalProposals?: readonly {
    payload: GoalProposalPayload
    reason?: string | undefined
  }[] | undefined
  reason?: string | undefined
}): Readonly<{
  settingsWrites: readonly Readonly<{
    entryId: string
    relativePath: string
    markdown: string
    readmeEntry?: string
    mode: "create" | "update"
  }>[]
  goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
  reason?: string
}> {
  return {
    settingsWrites: promote.settingsWrites.map((write) => ({
      entryId: write.entryId,
      relativePath: write.relativePath,
      markdown: write.markdown,
      mode: write.mode,
      ...(write.readmeEntry === undefined ? {} : { readmeEntry: write.readmeEntry }),
    })),
    ...(promote.goalProposals === undefined
      ? {}
      : {
          goalProposals: promote.goalProposals.map((proposal) => ({
            payload: proposal.payload,
            ...(proposal.reason === undefined ? {} : { reason: proposal.reason }),
          })),
        }),
    ...(promote.reason === undefined ? {} : { reason: promote.reason }),
  }
}

function mapSynopsisPresentationWrites(
  writes: readonly Readonly<{
    relativePath: string
    markdown: string
    mode: "create" | "update"
  }>[],
): readonly Readonly<{
  relativePath: string
  markdown: string
  mode: "create" | "update"
}>[] {
  return writes.map((write) => ({
    relativePath: write.relativePath.trim().replace(/\\/gu, "/"),
    markdown: write.markdown,
    mode: write.mode,
  }))
}

function buildVolumeFirstWriteGateReply(
  state: VolumePlanningState | undefined,
  volumeFolderName: string,
  actualContentReady = volumePlanningGateReady(state),
): string {
  const synopsisStatus = formatVolumePlanningWriteCount(state?.synopsisWriteCount)
  const outlineStatus = formatVolumePlanningWriteCount(state?.outlineWriteCount)
  if (state !== undefined && actualContentReady) {
    return `「${volumeFolderName}」卷规划首次写入已完成：目标 ${String(state.targetChapterCount)} 章、预计 ${String(state.targetWordCount)} 字，卷梗概与卷大纲均已写入。本轮不会同时进入第一章；下一步从第一章剧情梗概开始。`
  }
  const chapterCount = (state?.targetChapterCount ?? 0) <= 0 ? "待规划" : `${String(state?.targetChapterCount)} 章`
  const wordCount = (state?.targetWordCount ?? 0) <= 0 ? "待规划" : `${String(state?.targetWordCount)} 字`
  return `当前卷规划仍未完成，系统已拦截第一章梗概、细纲、草稿、正文和自动推进。「${volumeFolderName}」状态：章节数 ${chapterCount}；预计总字数 ${wordCount}；卷梗概 ${synopsisStatus}；卷大纲 ${outlineStatus}。请先完成缺少的卷级规划并成功写入；已有写入记录但文件缺失或为空时，也必须先恢复有效内容。门禁通过前不会开始第一章。`
}

function buildVolumePlanningStatus(
  volumeFolderName: string,
  state: VolumePlanningState | undefined,
): VolumePlanningContext {
  const missing: string[] = []
  if ((state?.targetChapterCount ?? 0) <= 0) missing.push("章节总数")
  if ((state?.targetWordCount ?? 0) <= 0) missing.push("预计总字数")
  if ((state?.synopsisWriteCount ?? 0) <= 0) missing.push("卷梗概")
  if ((state?.outlineWriteCount ?? 0) <= 0) missing.push("卷大纲")
  return {
    volumeFolderName,
    ready: volumePlanningGateReady(state),
    ...(state === undefined ? {} : {
      startSequence: state.startSequence,
      targetChapterCount: state.targetChapterCount,
      targetWordCount: state.targetWordCount,
    }),
    synopsisWriteCount: state?.synopsisWriteCount ?? 0,
    outlineWriteCount: state?.outlineWriteCount ?? 0,
    missing,
    ...(state?.storyline === undefined ? {} : { storyline: state.storyline }),
  }
}

function buildVolumePlanningPromptAppendix(
  planning: VolumePlanningContext | undefined,
): string | undefined {
  if (planning === undefined) return undefined
  const storyline = planning.storyline
  const confirmedArc = storyline === undefined ? undefined : renderRuntimePrompt("discuss-appendices", "confirmed-volume-story", {
    volumeFolderName: planning.volumeFolderName,
    opening: storyline.opening,
    climaxes: storyline.climaxes,
    ending: storyline.ending,
    subplots: storyline.subplots,
  })
  if (planning.ready) return confirmedArc
  const firstWrite = renderRuntimePrompt("discuss-appendices", "first-volume-planning", {
    volumeFolderName: planning.volumeFolderName,
    missing: planning.missing.length === 0 ? "无" : planning.missing.join("、"),
    chapterCount: planning.targetChapterCount ?? "待规划",
    wordCount: planning.targetWordCount ?? "待规划",
    synopsisWriteCount: planning.synopsisWriteCount,
    outlineWriteCount: planning.outlineWriteCount,
  })
  return confirmedArc === undefined ? firstWrite : [confirmedArc, firstWrite].join("\n")
}

function formatVolumePlanningWriteCount(count: number | undefined): string {
  if (count === undefined || count <= 0) return "待写入"
  return count === 1 ? "首次写入" : `写入${String(count)}次`
}

function synopsisSearchLabel(read: import("@starseafolio/contracts").ReadRequest): string {
  return isTemporalReadRequest(read) ? formatTemporalSearchLabel(read) : formatSynopsisSearchLabel(read)
}

function evidenceMatchesRead(
  item: TurnReadEvidence,
  read: import("@starseafolio/contracts").ReadRequest,
): boolean {
  const normalize = (value: string) => value.trim().toLocaleLowerCase().replaceAll("\\", "/")
  const path = normalize(item.ownerId)
  const evidenceKeys = item.exactKeys.map(normalize)
  const terms = [...read.query.exactKeys, ...read.query.semanticTexts, ...(read.query.entityHints ?? [])]
    .map(normalize)
    .filter((term) => term.length > 0)
  if (terms.length === 0) return true
  if (item.ownerKind.startsWith("web:")) {
    return terms.some((term) => path.includes(term) || evidenceKeys.some((key) => key === term))
  }
  return terms.some((term) => (
    path === term
    || path.includes(term)
    || path.split("/").at(-1) === term
    || evidenceKeys.some((key) => key === term || key.includes(term) || term.includes(key))
    || path.includes(`chapter-seq-${term}`)
    || path.includes(`as-of-${term}`)
  ))
}

function resolveRefreshTargetMessage(
  messages: readonly SynopsisConversationMessage[],
  messageId: string | undefined,
): SynopsisConversationMessage | undefined {
  if (messageId !== undefined) {
    const exact = messages.find((message) => message.messageId === messageId)
    if (exact?.role === "assistant" && (exact.choices?.length ?? 0) > 0 && exact.hidden !== true) {
      return exact
    }
    return undefined
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === "assistant" && (message.choices?.length ?? 0) > 0 && message.hidden !== true) {
      return message
    }
  }
  return undefined
}

export function buildRefreshChoicesPrompt(choices: readonly SynopsisConversationChoice[]): string {
  const labels = choices.map((choice) => `- ${choice.label}`).join("\n")
  return renderRuntimePrompt("discuss-messages", "refresh-choices", { labels })
}

export function mergeSynopsisChoices(
  existing: readonly SynopsisConversationChoice[],
  incoming: readonly SynopsisConversationChoice[],
  maxChoices = 16,
): SynopsisConversationChoice[] {
  const seen = new Set(existing.map((choice) => choice.label.trim()))
  const merged = [...existing]
  for (const choice of incoming) {
    const label = choice.label.trim()
    if (label.length === 0 || seen.has(label)) continue
    seen.add(label)
    merged.push(choice)
    if (merged.length >= maxChoices) break
  }
  return merged
}

function createAssistBudget(maxCalls: number, deadlineAtMs: number) {
  const safeCalls = Math.max(1, maxCalls)
  return {
    maxCalls: safeCalls,
    remainingCalls: safeCalls,
    maxInputTokens: 1_000_000,
    remainingInputTokens: 1_000_000,
    maxOutputTokens: 64_000,
    remainingOutputTokens: 64_000,
    deadlineAtMs,
    modelRequestDeadlineAtMs: deadlineAtMs,
  }
}

function discussThinkingFields(stream: SynopsisConversationStreamSnapshot, finalThinking?: string) {
  const reasoningContent = normalizeThinkingDisplayText(finalThinking ?? stream.thinking)
  return {
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
    ...(stream.turnUsage ? { turnUsage: stream.turnUsage } : {}),
    ...(stream.thinkingRounds.length === 0 ? {} : { thinkingRounds: stream.thinkingRounds }),
  }
}

function finalizeDiscussReturn(
  projectId: ProjectId,
  latest: SynopsisConversationBudgetAdvisory | undefined,
  result: Readonly<{
    content: string
    autoContinueBlocked?: boolean
    compositionReview?: RecordedCompositionReview
    appendedDraft?: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
    appendedDraftChapterSequence?: number
    reusedDraft?: Readonly<{ versionId: string; label: string }>
    reasoningContent?: string
    chapterTitle?: string
    titleAlignTarget?: "body" | "planning"
    volumeFolderName?: string
    synopsisBody?: string
    planningWriteIntent?: SynopsisDiscussArtifact["planningWriteIntent"]
    outlineBody?: string
    flushedPlanning?: DiscussFlushedPlanning
    bodyEdits?: Readonly<{
      target: "outline"
      baseDigest?: string
      ops: readonly Readonly<{ oldText: string; newText: string }>[]
    }>
    chapterDraftProposal?: ChapterDraftProposal
    chapterDraftProposals?: readonly ChapterDraftProposalEntry[]
    volumeChapterPlans?: readonly VolumeChapterPlan[]
    volumePlanMeta?: Readonly<{ targetChapterCount?: number | undefined; targetWordCount?: number | undefined; notes?: string | undefined }>
    creationDeskSettings?: CreationDeskSettingsUpdate
    volumeSynopsisMarkdown?: string
    focusChange?: Readonly<NonNullable<SynopsisDiscussArtifact["focusChange"]>>
    continueTurn?: boolean
    choices?: SynopsisConversationSendResult["messages"][number]["choices"]
    goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
    stagingDelta?: Readonly<{
      notes?: readonly StagingEntryPatch[]
      characters?: readonly StagingEntryPatch[]
      worldRules?: readonly StagingEntryPatch[]
      promoteHints?: readonly StagingEntryPatch[]
    }>
    stagingPromote?: Readonly<{
      settingsWrites: readonly Readonly<{
        entryId: string
        relativePath: string
        markdown: string
        readmeEntry?: string
        mode: "create" | "update"
      }>[]
      goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
      reason?: string
    }>
    presentationWrites?: readonly Readonly<{
      relativePath: string
      markdown: string
      mode: "create" | "update"
    }>[]
    arcPlanMarkdown?: string
    availableProseStylePaths?: readonly string[]
    availableDescriptionRulePaths?: readonly string[]
    availableNovelMajorCategoryRulePaths?: readonly string[]
    availableNovelSubcategoryRulePaths?: readonly string[]
  }>,
): Readonly<{
  content: string
  autoContinueBlocked?: boolean
  compositionReview?: RecordedCompositionReview
  appendedDraft?: NonNullable<SynopsisConversationSendResult["appendedDraft"]>
  appendedDraftChapterSequence?: number
  reusedDraft?: Readonly<{ versionId: string; label: string }>
  reasoningContent?: string
  chapterTitle?: string
  titleAlignTarget?: "body" | "planning"
  volumeFolderName?: string
  synopsisBody?: string
  planningWriteIntent?: SynopsisDiscussArtifact["planningWriteIntent"]
  outlineBody?: string
  flushedPlanning?: DiscussFlushedPlanning
  bodyEdits?: Readonly<{
    target: "outline"
    baseDigest?: string
    ops: readonly Readonly<{ oldText: string; newText: string }>[]
  }>
  chapterDraftProposal?: ChapterDraftProposal
  chapterDraftProposals?: readonly ChapterDraftProposalEntry[]
  volumeChapterPlans?: readonly VolumeChapterPlan[]
  volumePlanMeta?: Readonly<{ targetChapterCount?: number | undefined; targetWordCount?: number | undefined; notes?: string | undefined }>
  creationDeskSettings?: CreationDeskSettingsUpdate
  focusChange?: Readonly<NonNullable<SynopsisDiscussArtifact["focusChange"]>>
  continueTurn?: boolean
  choices?: SynopsisConversationSendResult["messages"][number]["choices"]
  goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
  stagingDelta?: Readonly<{
    notes?: readonly StagingEntryPatch[]
    characters?: readonly StagingEntryPatch[]
    worldRules?: readonly StagingEntryPatch[]
    promoteHints?: readonly StagingEntryPatch[]
  }>
  stagingPromote?: Readonly<{
    settingsWrites: readonly Readonly<{
      entryId: string
      relativePath: string
      markdown: string
      readmeEntry?: string
      mode: "create" | "update"
    }>[]
    goalProposals?: readonly Readonly<{ payload: GoalProposalPayload; reason?: string }>[]
    reason?: string
  }>
  presentationWrites?: readonly Readonly<{
    relativePath: string
    markdown: string
    mode: "create" | "update"
  }>[]
  arcPlanMarkdown?: string
  volumeSynopsisMarkdown?: string
  availableProseStylePaths?: readonly string[]
  availableDescriptionRulePaths?: readonly string[]
  availableNovelMajorCategoryRulePaths?: readonly string[]
  availableNovelSubcategoryRulePaths?: readonly string[]
  budgetAdvisory?: SynopsisConversationBudgetAdvisory
}> {
  const budgetAdvisory = latest ?? peekSynopsisModelBudgetAdvisory(projectId)
  return budgetAdvisory === undefined ? result : { ...result, budgetAdvisory }
}

function sanitizeCreationDeskSettings(input: Readonly<{
  update: CreationDeskSettingsUpdate | undefined
  availableDescriptionRulePaths: readonly string[]
  availableProseStylePaths: readonly string[]
  availableNovelMajorCategoryRulePaths?: readonly string[]
  availableNovelSubcategoryRulePaths?: readonly string[]
}>): CreationDeskSettingsUpdate | undefined {
  const update = input.update
  if (update === undefined) return undefined
  const descriptionPath = update.descriptionRulePath?.replaceAll("\\", "/")
  const prosePath = update.proseStyleRulePath?.replaceAll("\\", "/")
  const selectedDescriptionPath = descriptionPath === undefined
    ? undefined
    : input.availableDescriptionRulePaths.find((path) => path.replaceAll("\\", "/") === descriptionPath)
  const selectedProsePath = prosePath === undefined
    ? undefined
    : input.availableProseStylePaths.find((path) => path.replaceAll("\\", "/") === prosePath)
  const selectedMajorCategoryPath = update.novelMajorCategoryRulePath === undefined
    ? undefined
    : input.availableNovelMajorCategoryRulePaths?.find((path) => path.replaceAll("\\", "/") === update.novelMajorCategoryRulePath!.replaceAll("\\", "/"))
  const selectedSubcategoryPath = update.novelSubcategoryRulePath === undefined
    ? undefined
    : input.availableNovelSubcategoryRulePaths?.find((path) => path.replaceAll("\\", "/") === update.novelSubcategoryRulePath!.replaceAll("\\", "/"))
  const wordCountIsValid = update.minimumWordCount !== undefined
    && update.maximumWordCount !== undefined
    && update.minimumWordCount <= update.maximumWordCount
    && update.minimumWordCount <= 50_000
    && update.maximumWordCount <= 50_000
  const sanitized: CreationDeskSettingsUpdate = {
    ...(selectedMajorCategoryPath === undefined ? {} : { novelMajorCategoryRulePath: selectedMajorCategoryPath }),
    ...(selectedSubcategoryPath === undefined ? {} : { novelSubcategoryRulePath: selectedSubcategoryPath }),
    ...(selectedDescriptionPath === undefined ? {} : { descriptionRulePath: selectedDescriptionPath }),
    ...(selectedProsePath === undefined ? {} : { proseStyleRulePath: selectedProsePath }),
    ...(wordCountIsValid
      ? {
          minimumWordCount: update.minimumWordCount!,
          maximumWordCount: update.maximumWordCount!,
        }
      : {}),
    ...(update.boundaryPace === undefined ? {} : { boundaryPace: update.boundaryPace }),
    ...(update.causalityFocus === undefined ? {} : { causalityFocus: update.causalityFocus }),
  }
  return Object.keys(sanitized).length === 0 ? undefined : sanitized
}

function getRejectedCreationDeskRulePaths(input: Readonly<{
  update: CreationDeskSettingsUpdate | undefined
  availableDescriptionRulePaths: readonly string[]
  availableProseStylePaths: readonly string[]
  availableNovelMajorCategoryRulePaths?: readonly string[]
  availableNovelSubcategoryRulePaths?: readonly string[]
}>): string[] {
  const update = input.update
  if (update === undefined) return []
  const descriptionPath = update.descriptionRulePath?.replaceAll("\\", "/")
  const prosePath = update.proseStyleRulePath?.replaceAll("\\", "/")
  const validDescriptionPaths = new Set(input.availableDescriptionRulePaths.map((path) => path.replaceAll("\\", "/")))
  const validProsePaths = new Set(input.availableProseStylePaths.map((path) => path.replaceAll("\\", "/")))
  const validMajorPaths = new Set((input.availableNovelMajorCategoryRulePaths ?? []).map((path) => path.replaceAll("\\", "/")))
  const validSubcategoryPaths = new Set((input.availableNovelSubcategoryRulePaths ?? []).map((path) => path.replaceAll("\\", "/")))
  const majorPath = update.novelMajorCategoryRulePath?.replaceAll("\\", "/")
  const subcategoryPath = update.novelSubcategoryRulePath?.replaceAll("\\", "/")
  return [
    ...(descriptionPath !== undefined && !validDescriptionPaths.has(descriptionPath) ? [descriptionPath] : []),
    ...(prosePath !== undefined && !validProsePaths.has(prosePath) ? [prosePath] : []),
    ...(majorPath !== undefined && !validMajorPaths.has(majorPath) ? [majorPath] : []),
    ...(subcategoryPath !== undefined && !validSubcategoryPaths.has(subcategoryPath) ? [subcategoryPath] : []),
  ]
}

function buildSynopsisDiscussFallbackReturn(input: Readonly<{
  projectId: ProjectId
  accumulatedReasoning: string
  streamedContent: string
}>): Readonly<{ content: string; reasoningContent?: string }> {
  const streamed = normalizeThinkingDisplayText(input.streamedContent.trim())
  const content = (streamed !== undefined && !streamed.trimStart().startsWith("{") ? streamed : undefined)
    ?? "本轮讨论与检索轮次较多，已先停在本阶段。你可以继续发送更具体的指令，我会基于已有上下文接着推进。"
  return input.accumulatedReasoning.length === 0
    ? { content }
    : { content, reasoningContent: input.accumulatedReasoning }
}

function mapArtifactChapterDraftProposal(
  proposal: Readonly<{
    base?: "body" | "draft"
    baseDraftVersionId?: string | undefined
    heading: string
    body: string
  }> | undefined,
): { chapterDraftProposal?: ChapterDraftProposal } {
  if (proposal === undefined) return {}
  return {
    chapterDraftProposal: {
      base: proposal.base ?? "body",
      heading: proposal.heading,
      body: proposal.body,
      ...(proposal.baseDraftVersionId === undefined ? {} : { baseDraftVersionId: proposal.baseDraftVersionId }),
    },
  }
}

function mapArtifactChapterDraftProposals(
  proposals: readonly Readonly<{
    chapterSequence: number
    base?: "body" | "draft"
    baseDraftVersionId?: string | undefined
    heading: string
    body: string
  }>[] | undefined,
): { chapterDraftProposals?: readonly ChapterDraftProposalEntry[] } {
  if (proposals === undefined || proposals.length === 0) return {}
  return {
    chapterDraftProposals: proposals.map((proposal) => ({
      chapterSequence: proposal.chapterSequence,
      base: proposal.base ?? "body",
      heading: proposal.heading,
      body: proposal.body,
      ...(proposal.baseDraftVersionId === undefined ? {} : { baseDraftVersionId: proposal.baseDraftVersionId }),
    })),
  }
}

function mapArtifactVolumeChapterPlans(
  plans: readonly Readonly<{
    chapterSequence: number
    chapterTitle?: string | undefined
    synopsisBody: string
    outlineBody: string
  }>[] | undefined,
): { volumeChapterPlans?: readonly VolumeChapterPlan[] } {
  if (plans === undefined || plans.length === 0) return {}
  return {
    volumeChapterPlans: plans.map((plan) => ({
      chapterSequence: plan.chapterSequence,
      synopsisBody: plan.synopsisBody,
      outlineBody: plan.outlineBody,
      ...(plan.chapterTitle === undefined || plan.chapterTitle.length === 0
        ? {}
        : { chapterTitle: plan.chapterTitle }),
    })),
  }
}

export function partitionVolumeChapterPlansBySequence(
  plans: readonly VolumeChapterPlan[],
  currentSequence: number,
  allowsWholeVolumePlanning: boolean,
): Readonly<{ allowed: readonly VolumeChapterPlan[]; deferred: readonly VolumeChapterPlan[] }> {
  if (allowsWholeVolumePlanning) return { allowed: plans, deferred: [] }
  return {
    allowed: plans.filter((plan) => plan.chapterSequence === currentSequence),
    deferred: plans.filter((plan) => plan.chapterSequence !== currentSequence),
  }
}

function mapArtifactFocusChange(
  change: SynopsisDiscussArtifact["focusChange"],
): { focusChange?: NonNullable<SynopsisDiscussArtifact["focusChange"]> } {
  if (change === undefined) return {}
  return {
    focusChange: {
      chapterSequence: change.chapterSequence,
      ...(change.focusKind === undefined ? {} : { focusKind: change.focusKind }),
      ...(change.userRequestQuote === undefined ? {} : { userRequestQuote: change.userRequestQuote }),
    },
  }
}

/** The model interprets intent; code binds that interpretation to this message, not a phrase whitelist or old history. */
function isCurrentUserFocusChange(change: SynopsisDiscussArtifact["focusChange"], message: string): boolean {
  const quote = change?.userRequestQuote?.trim()
  return quote !== undefined && quote.length > 0 && message.includes(quote)
}

/** A user-requested switch happens before target-chapter work; never apply those writes to the captured old focus. */
function prepareUserFocusTransition(
  artifact: SynopsisDiscussArtifact,
  currentSequence: number,
  message: string,
): SynopsisDiscussArtifact {
  if (!isCurrentUserFocusChange(artifact.focusChange, message)
    || artifact.focusChange?.chapterSequence === currentSequence) return artifact
  return {
    assistantMessage: "本轮先处理你要求的章节焦点切换，写入前将重新读取目标章的材料。",
    finalSelfReview: artifact.finalSelfReview,
    focusChange: artifact.focusChange,
    ...(artifact.continueTurn === undefined ? {} : { continueTurn: artifact.continueTurn }),
    ...(artifact.choices === undefined ? {} : { choices: artifact.choices }),
  }
}

const DRAFT_PUBLISH_CONFIRMATION = "草稿可以，发布正文"
const PUBLISHABLE_DRAFT_STATUSES = new Set([
  "editing",
  "reviewing",
  "ready_to_submit",
  "awaiting_user_decision",
  "failed",
])

function publishedChapterAutoContinueMessage(chapterSequence: number): string {
  return renderRuntimePrompt("discuss-messages", "advance-after-publication", { chapterSequence, nextSequence: chapterSequence + 1 })
}

function buildStayInStageContinueMessage(stage: DiscussProceedStage): string {
  const label = DISCUSS_PIPELINE_STAGE_LABELS[stage]
  switch (stage) {
    case "chapter_requirements":
      return renderRuntimePrompt("discuss-messages", "stay-in-chapter-requirements", { stageLabel: label })
    case "synopsis_discuss":
      return renderRuntimePrompt("discuss-messages", "stay-in-synopsis", { stageLabel: label })
    case "outline_discuss":
      return renderRuntimePrompt("discuss-messages", "stay-in-outline", { stageLabel: label })
    case "draft_discuss":
      return renderRuntimePrompt("discuss-messages", "stay-in-draft", { stageLabel: label })
    case "body_discuss":
      return renderRuntimePrompt("discuss-messages", "stay-in-body", { stageLabel: label })
  }
}

function withDraftConfirmationChoice(
  choices: readonly SynopsisConversationChoice[] | undefined,
  draft: { draftLabel: string; draftVersionId: string },
): SynopsisConversationChoice[] {
  const rest = (choices ?? []).filter((choice) => choice.action !== "promote_draft_to_body")
  return [{
    label: `${DRAFT_PUBLISH_CONFIRMATION}（${draft.draftLabel}）`,
    action: "promote_draft_to_body",
    publishDraftVersionId: draft.draftVersionId,
  }, ...rest]
}

/** Route an explicit command, not free-form prose that happens to name the three artifacts. */
function requestsFullChapterComposition(message: string, chapterSequence: number): boolean {
  // Keep a marker for quoted text so a quoted command cannot become a bare command.
  // Also avoid treating punctuation or negative dialogue inside a brief as workflow controls.
  const text = message.normalize("NFKC")
    .replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|`[^`]*`/gu, "□")
    .replace(/[^\S\n]+/gu, "").trim()
  const command = text.replace(/^(?:请你?|麻烦你?|帮我|给我|现在|直接|一次性|一口气|按顺序|依次){0,8}/u, "")
  const firstSentence = /^[^。!?;\n]*[。!?;]?/u.exec(command)?.[0] ?? ""
  if (firstSentence.endsWith("?") || /(?:上[一]?章|下[一]?章|整卷|全卷|全书)/u.test(firstSentence)) return false
  for (const [label] of firstSentence.matchAll(/第[\d零一二三四五六七八九十百]+章/gu)) {
    if (parseChapterSequenceFromLabel(label) !== chapterSequence) return false
  }
  // A later scope limitation still wins over an earlier imperative. Neither asking not to
  // publish nor plot dialogue limits the three composition artifacts or their reviews.
  const limited = /^(?:请你?|本轮|这次|暂时|现在|先|暂){0,5}(?:(?:只|仅)(?:想要|需要|想|要|是|先|做){0,3}(?:讨论|聊|问|看|写|改|润色|生成|输出|给|梗概|细纲|草稿)|(?:不要|不用|不必|不需要|不做|不写|别|停止|取消|不)(?:帮我|再|继续|开始|进入|进行|做|走|自动){0,4}(?:构思|写|改|生成|审核|双审|保存|落盘|梗概|细纲|草稿)|(?:讨论|聊聊|解释|举例|假设|例如|示例|不是让你))/u
  const oneArtifactIsEnough = /^(?:请|先|帮我)?(?:写|给|生成|输出)(?:个|一份|本章)?(?:梗概|细纲|草稿)(?:即可|就好|就行|就够了)$/u
  if (text.split(/[,:;。!、\n]/u).some(clause => limited.test(clause) || oneArtifactIsEnough.test(clause))) return false

  const chapter = String.raw`(?:本章|当前章|这(?:一)?章|第[\d零一二三四五六七八九十百]+章)`
  const scope = `(?:(?:为|对|给|把|将)?${chapter}的?)?`
  const end = String.raw`(?=$|[,:;。!、\n]|(?:并|再|然后|接着)(?:写|做|进行|走|双审))`
  const workflow = new RegExp(`^${scope}(?:(?:开始|继续|进入|启动|开启|重新(?:开始)?|做|进行|执行|完成)(?:完整构思|构思阶段|构思流程|构思)${chapter}?|(?:完整)?构思${chapter})${end}`, "u")
  if (workflow.test(command) || /^(?:完整)?构思[。!]?$/u.test(command)) return true

  const nextStep = String.raw`(?:[,、:;。\n→]|以及|和|及|并且?|再|然后|接着|最后|先|写[出完好]?|完成|生成){1,10}`
  return new RegExp(`^${scope}先?(?:写[出完好]?|完成|生成)${scope}(?:剧情)?梗概${nextStep}(?:剧情)?细纲${nextStep}(?:临时草稿|临时稿|草稿)${end}`, "u").test(command)
}

function conversationInputOrigin(input: SynopsisConversationSendInput): NonNullable<SynopsisConversationMessage["inputOrigin"]> {
  if (input.automation !== undefined || input.autoContinued === true) return "automation"
  if (input.preciseAction !== undefined || input.publishDraftVersionId !== undefined || input.setupAction !== undefined) return "host_action"
  // This includes a human's answer bound to a live interview question. Proceed mode isn't provenance.
  return "author"
}

/**
 * AI（分类器）发现用户输入含「要构思」含义时挂出的确认选项；
 * 与材料状态无关——即使已有可发布草稿，也仍是开始构思 / 仅讨论。
 * 普通会话里 AI 给出的 continue_discuss 选项（点选后文本进对话框）是另一路，不走这里。
 */
function buildPreciseComposeOfferChoices(chapterSequence: number): SynopsisConversationChoice[] {
  return [
    { label: "开始构思（梗概 → 细纲 → 临时稿 → 双审 → 保存草稿）", action: "start_compose", chapterSequence },
    { label: "仅讨论（本轮不写入）", action: "discuss_only", chapterSequence },
  ]
}

/**
 * AI（分类器）发现用户输入含「要发布」含义，或刚完成构思落稿时挂出的确认选项：
 * 发布正文 / 仅讨论。不与「开始构思」同时给出。
 */
function buildPrecisePublishOfferChoices(
  publishableDraft: Readonly<{ draftLabel: string; draftVersionId: string }>,
  chapterSequence: number,
): SynopsisConversationChoice[] {
  return [{
    label: `${DRAFT_PUBLISH_CONFIRMATION}（${publishableDraft.draftLabel}）`,
    action: "promote_draft_to_body",
    publishDraftVersionId: publishableDraft.draftVersionId,
    chapterSequence,
  }, {
    label: "仅讨论（本轮不写入）",
    action: "discuss_only",
    chapterSequence,
  }]
}

/**
 * 精准推进发布失败重试等场景的宿主控制：有可发布草稿时给发布与仅讨论，否则给构思与仅讨论。
 * 每个 choice 都带渲染时的 chapterSequence，便于 renderer 拒绝过期的上一章动作。
 */
function buildPreciseHostChoices(
  publishableDraft: Readonly<{ draftLabel: string; draftVersionId: string }> | undefined,
  chapterSequence: number,
): SynopsisConversationChoice[] {
  if (publishableDraft !== undefined) {
    return buildPrecisePublishOfferChoices(publishableDraft, chapterSequence)
  }
  return buildPreciseComposeOfferChoices(chapterSequence)
}

export function filterDiscussChoices(
  choices: SynopsisConversationChoice[] | undefined,
  input: Readonly<{
    focusLocked: boolean
    appliedFocusSequence?: number
    synopsisReady?: boolean
    synopsisConfirmed?: boolean
    outlineReady?: boolean
    offerSynopsisConfirmation?: boolean
  }>,
): SynopsisConversationChoice[] | undefined {
  const filtered = (choices ?? []).filter((choice) => {
    if (
      choice.action === "start_turn"
      && (
        input.focusLocked
        || input.synopsisReady === false
        || input.outlineReady === false
      )
    ) {
      return false
    }
    // Stage-gated shortcuts: no「按细纲写正文」until 细纲入库; no publish until 草稿入库.
    if (input.outlineReady === false && /按.*细纲写正文|写正文草稿/u.test(choice.label)) return false
    if (choice.action === "promote_draft_to_body" && input.outlineReady === false) return false
    if (choice.action === "confirm_synopsis" && input.synopsisReady === false) return false
    // Drop redundant confirm buttons once focus already moved this turn.
    if (
      choice.action === "set_focus"
      && input.appliedFocusSequence !== undefined
      && choice.chapterSequence === input.appliedFocusSequence
    ) {
      return false
    }
    return true
  })
  const shouldOfferConfirmation = input.offerSynopsisConfirmation === true
    && input.synopsisReady === true
    && input.synopsisConfirmed === false
  if (shouldOfferConfirmation) {
    const withoutDuplicateConfirmation = filtered.filter((choice) => choice.action !== "confirm_synopsis")
    return [
      { label: "用这份梗概写细纲", action: "confirm_synopsis" },
      ...withoutDuplicateConfirmation,
    ]
  }
  return filtered.length === 0 ? undefined : filtered
}

function buildFallbackDiscussChoices(input: Readonly<{
  volumePlanningNeedsFirstWrite: boolean
  volumeFolderName: string
}>): SynopsisConversationChoice[] {
  if (input.volumePlanningNeedsFirstWrite) {
    return [
      { label: `按建议继续完善「${input.volumeFolderName}」卷规划`, action: "continue_discuss" },
      { label: "我想调整本卷章节数、总字数、梗概或大纲", action: "continue_discuss" },
    ]
  }
  return [
    { label: "按当前建议继续", action: "continue_discuss" },
    { label: "我想调整方向或补充要求", action: "continue_discuss" },
  ]
}

function stripHeadingFromDraftBody(heading: string, content: string, chapterSequence: number): string {
  const short = heading.replace(/^第(?:\d+|[零一二三四五六七八九十百千万]+)章\s*/u, "").trim()
  const names = [heading, short, `${formatChapterSequenceLabel(chapterSequence)} ${short}`.trimEnd(), `第${chapterSequence}章 ${short}`.trimEnd()]
  const body = unwrapChapterDocument(content, names.filter(Boolean))
  // Only a complete Markdown document has an optional final file newline. A body-only write is literal.
  return body === undefined ? content : body.replace(/(?:\r\n|[\r\n])$/u, "")
}

function discussDraftProposalLengthIssues(
  artifact: Pick<SynopsisDiscussArtifact, "chapterDraftProposal" | "chapterDraftProposals">,
  chapterSequence: number,
  presentation: SynopsisToolContext["presentation"],
): string[] {
  if (presentation === undefined) return []
  const candidates = [
    ...(artifact.chapterDraftProposal === undefined ? [] : [{ ...artifact.chapterDraftProposal, chapterSequence }]),
    ...(artifact.chapterDraftProposals ?? []),
  ]
  const { minimumWordCount, maximumWordCount } = presentation
  return candidates.flatMap((proposal) => {
    const heading = normalizeDiscussDraftHeading(proposal.heading, "待命名")
    const count = countDraftBodyCharacters(stripHeadingFromDraftBody(heading, proposal.body, proposal.chapterSequence))
    return count < minimumWordCount || count > maximumWordCount
      ? [new DiscussDraftLengthError(proposal.chapterSequence, count, minimumWordCount, maximumWordCount).message]
      : []
  })
}

function draftContinuationHint(
  range: Pick<DiscussDraftLengthError, "minimum" | "maximum">,
  buffer: Pick<DiscussDraftChunkBuffer, "nextIndex" | "receivedChars">,
): string {
  const minimum = Math.max(1, range.minimum - buffer.receivedChars)
  const maximum = range.maximum - buffer.receivedChars
  if (maximum < minimum) return "请用 mode=full 提交一份符合字数要求的完整正文。"
  return `下一步用本轮目录中的草稿写入工具，mode=chunk、chunkIndex=${String(buffer.nextIndex)}，只提交新增正文，补写至少 ${String(minimum)} 字、至多 ${String(maximum)} 字。沿暂存正文结尾续写，不重交前文或标题，累计达标时设 done=true。`
}

function assertDiscussDraftLength(chapterSequence: number, body: string, presentation: SynopsisToolContext["presentation"]): void {
  if (presentation === undefined) return
  const count = countDraftBodyCharacters(body)
  const { minimumWordCount, maximumWordCount } = presentation
  if (count < minimumWordCount || count > maximumWordCount) {
    throw new DiscussDraftLengthError(chapterSequence, count, minimumWordCount, maximumWordCount)
  }
}

function isFocusOnlyScope(scope: DiscussTurnWriteScope | undefined): boolean {
  return scope?.focus === true && Object.keys(scope).every((key) => key === "focus")
}

function isChapterTitleOnlyScope(scope: DiscussTurnWriteScope | undefined): boolean {
  return scope?.chapterTitle === true && Object.keys(scope).every((key) => key === "chapterTitle")
}

function isDraftOnlyScope(scope: DiscussTurnWriteScope | undefined): boolean {
  return scope?.draft === "write"
    && Object.keys(scope).every((key) => key === "draft" || key === "volumeDrafts")
}

function isOutlinePatchScope(scope: DiscussTurnWriteScope | undefined): scope is DiscussTurnWriteScope & { outline: "patch" } {
  return scope?.outline === "patch" && Object.keys(scope).every((key) => key === "outline")
}

function isVolumeComposeScope(scope: DiscussTurnWriteScope | undefined): boolean {
  return scope !== undefined && Object.keys(scope).length > 0
    && Object.keys(scope).every((key) => ["volume", "volumeSynopsis", "volumeOutline", "volumeTargets"].includes(key))
}

function scopedComposeIntent(scope: DiscussTurnWriteScope | undefined): Readonly<{
  synopsis?: "create" | "rewrite"
  outline?: "create" | "rewrite"
  draft?: "write"
}> | undefined {
  if (scope === undefined || scope.outline === "patch"
    || (scope.synopsis === undefined && scope.outline === undefined && scope.draft === undefined)
    || Object.keys(scope).some((key) => key !== "synopsis" && key !== "outline" && key !== "draft" && key !== "chapterTitle")) {
    return undefined
  }
  return {
    ...(scope.synopsis === undefined ? {} : { synopsis: scope.synopsis }),
    // patch already returned above; remaining outline values are create | rewrite.
    ...(scope.outline === undefined ? {} : { outline: scope.outline }),
    ...(scope.draft === undefined ? {} : { draft: scope.draft }),
  }
}

function parseToolFilePath(args: string | undefined): string | undefined {
  try {
    const value = (JSON.parse(args ?? "{}") as { path?: unknown } | null)?.path
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

function isChapterMaterialTool(name: string): boolean {
  return name === "write_file" || name === "edit_file" || name === "write_synopsis" || name === "write_outline" || name === "write_draft"
    || name === "edit_draft" || name === "chapter_workflow" || name === "restage_chapter" || name === "publish_draft"
}

/**
 * Interpret the successful write receipt without making it a stage transition.
 */
function discussWriteTransitionHint(
  toolName: string,
  result: Record<string, unknown>,
  independentMaterials: boolean,
  intent: Readonly<{ synopsis?: "create" | "rewrite"; outline?: "create" | "rewrite"; draft?: "write" }> | undefined,
): string | undefined {
  const status = typeof result.status === "string" ? result.status : ""
  const fileMutation = toolName === "write_file" || toolName === "edit_file"
  if ((status === "synopsis_written" || status === "outline_written") && result.result !== null && typeof result.result === "object"
    && "persisted" in result.result && result.result.persisted === true) {
    return `系统回执：${status === "synopsis_written" ? "梗概" : "细纲"}已保存并读回。需要继续编辑时使用回执版本。`
  }
  if (independentMaterials) {
    if (status === "synopsis_written") return "系统衔接：本轮梗概已收到并暂存。后续核对以更新后的梗概为准。"
    if (status === "outline_written") return "系统衔接：本轮细纲已收到并暂存。后续核对以更新后的细纲为准。"
    if (status === "draft_written" || status === "draft_edited") {
      return "系统衔接：本轮草稿已保存，后续核对以上方回执的版本为准。仅有具体问题时再修改。"
    }
    return undefined
  }
  if ((fileMutation || toolName === "write_synopsis") && status === "synopsis_written") {
    return intent?.outline !== undefined
      ? "系统衔接：本轮梗概已收到并暂存。可按需检查或调整现有细纲；复用有效现稿，只有发现具体问题时才回改梗概。"
      : "系统衔接：本轮梗概已收到并暂存。若已完成本轮授权的修改，输出简短结果。"
  }
  if ((fileMutation || toolName === "write_outline") && status === "outline_written") {
    return intent?.draft === "write"
      ? "系统衔接：本轮细纲已收到并暂存。可按需复用现稿或修改草稿，长稿分块时按回执续写；如发现具体问题，可以回头局部修订。"
      : "系统衔接：本轮细纲已收到并暂存。若已完成本轮授权的修改，输出简短结果。"
  }
  if ((fileMutation || toolName === "write_draft") && status === "draft_written") {
    return "系统衔接：本轮草稿已交付，版本状态见上方回执。请输出简短收尾说明，不要重复提交已交齐的草稿。"
  }
  return undefined
}

function assessDiscussWriteScope(
  scope: DiscussTurnWriteScope,
  artifact: SynopsisDiscussArtifact,
  chapterSequence: number,
  toolDraftSaved: boolean,
  volumePlanning: VolumePlanningContext | undefined,
  chapterRenamedViaTool = false,
  allowReuse = false,
  verifiedOutlinePatch?: string,
): string[] {
  const intent = artifact.planningWriteIntent
  const plans = artifact.volumeChapterPlans
  const focusedPlan = plans?.find((plan) => plan.chapterSequence === chapterSequence)
  const drafts = artifact.chapterDraftProposals
  const hasDraft = artifact.chapterDraftProposal !== undefined || (drafts?.length ?? 0) > 0
  const allowAdvance = scope.advance === true
  const issues: string[] = []

  if (!allowReuse && scope.synopsis !== undefined
    && (!hasPlanningContent(artifact.synopsisBody ?? focusedPlan?.synopsisBody ?? "", true)
      || (intent?.synopsis !== scope.synopsis && focusedPlan === undefined))) {
    issues.push("缺少本轮指定的梗概写入（请调用 write_synopsis）")
  }
  if (!allowReuse && scope.outline !== undefined
    && !(scope.outline === "patch" && (
      (artifact.bodyEdits !== undefined && intent?.outline === "patch")
      || (verifiedOutlinePatch !== undefined && artifact.outlineBody === verifiedOutlinePatch)
    ))
    && (!hasPlanningContent(artifact.outlineBody ?? focusedPlan?.outlineBody ?? "", false)
      || (intent?.outline !== scope.outline && focusedPlan === undefined))) {
    issues.push(scope.outline === "patch"
      ? "缺少本轮指定的细纲写入（请调用 write_outline，mode=patch）"
      : "缺少本轮指定的细纲写入（请调用 write_outline）")
  }
  if (!allowReuse && scope.draft === "write" && !toolDraftSaved
    && artifact.chapterDraftProposal === undefined
    && !(drafts ?? []).some((draft) => scope.volumeDrafts === true || draft.chapterSequence === chapterSequence)) {
    issues.push(scope.volumeDrafts === true
      ? "缺少本轮指定的卷内草稿（请调用 write_draft）"
      : "缺少本轮指定的当前章草稿（请调用 write_draft 或 edit_draft）")
  }
  if (scope.volume !== undefined && (plans?.length ?? 0) === 0) issues.push("缺少本轮指定的整卷各章规划")
  if (plans?.some((plan) => !hasPlanningContent(plan.synopsisBody, true) || !hasPlanningContent(plan.outlineBody, false))) {
    issues.push("卷内章节梗概与细纲须有实际内容")
  }
  const start = volumePlanning?.startSequence
  const target = (scope.volumeTargets === true ? artifact.volumePlanMeta?.targetChapterCount : undefined)
    ?? volumePlanning?.targetChapterCount
  if (start !== undefined && target !== undefined && target > 0) {
    const scopedSequences = [
      ...(plans ?? []).map((plan) => plan.chapterSequence),
      ...(scope.volumeDrafts === true ? (drafts ?? []).map((draft) => draft.chapterSequence) : []),
    ]
    if (scopedSequences.some((sequence) => sequence < start || sequence >= start + target)) {
      issues.push(`卷内产物超出第${String(start)}–${String(start + target - 1)}章的目标范围`)
    }
  }
  if (scope.volumeSynopsis === true && !volumePlanningMarkdownHasContent(artifact.volumeSynopsis?.markdown)) issues.push("缺少本轮指定的卷梗概")
  if (scope.volumeOutline === true && !volumePlanningMarkdownHasContent(artifact.arcPlan?.markdown)) issues.push("缺少本轮指定的卷大纲")
  if (scope.volumeTargets === true && artifact.volumePlanMeta === undefined) issues.push("缺少本轮指定的卷章数或总字数")
  if (scope.chapterTitle === true
    && !chapterRenamedViaTool
    && (artifact.chapterTitle === undefined || artifact.chapterTitle.trim().length === 0)) {
    issues.push("缺少本轮指定的章节标题（须调用 rename_chapter）")
  }

  if (scope.volume === undefined && (intent?.volume !== undefined || (plans?.length ?? 0) > 0)) issues.push("本轮未授权整卷各章规划")
  if (!allowAdvance && scope.volumeDrafts !== true
    && (drafts ?? []).some((draft) => draft.chapterSequence !== chapterSequence)) issues.push("本轮未授权跨章写草稿")
  if (artifact.focusChange !== undefined && scope.focus !== true && !allowAdvance) issues.push("本轮未授权切换章节焦点")
  if (scope.volumeSynopsis !== true && artifact.volumeSynopsis !== undefined) issues.push("本轮未授权修改卷梗概")
  if (scope.volumeOutline !== true && artifact.arcPlan !== undefined) issues.push("本轮未授权修改卷大纲")
  if (scope.volumeTargets !== true && artifact.volumePlanMeta !== undefined) issues.push("本轮未授权修改卷目标")
  if (!allowAdvance) {
    if (scope.synopsis === undefined && (intent?.synopsis !== undefined || artifact.synopsisBody !== undefined)) issues.push("本轮未授权修改章梗概")
    if (scope.outline === undefined && (intent?.outline !== undefined || artifact.outlineBody !== undefined || artifact.bodyEdits !== undefined)) issues.push("本轮未授权修改细纲")
    if (scope.draft === undefined && (intent?.draft !== undefined || hasDraft)) issues.push("本轮未授权写草稿")
  }
  return issues
}

async function editChapterFileResult(
  tools: ChapterFileToolsPort,
  base: string,
  ops: readonly SynopsisEditDraftOp[],
  signal?: AbortSignal,
): Promise<{ ok: true; content: string; appliedCount: number } | ({ ok: false; reason: string } & ChapterEditFailure)> {
  signal?.throwIfAborted()
  try {
    const content = await tools.edit(base, ops, signal)
    signal?.throwIfAborted()
    return { ok: true, content, appliedCount: ops.length }
  } catch (error) {
    signal?.throwIfAborted()
    const reason = error instanceof Error ? error.message : String(error)
    if (error instanceof ChapterPatchError) {
      const { code, failedOpIndex, matchCount, nearbyText } = error.details
      if (code !== "base_digest_mismatch" && code !== "edit_base_missing") {
        return { ok: false, reason, code,
          ...(failedOpIndex === undefined ? {} : { failedOpIndex }),
          ...(matchCount === undefined ? {} : { matchCount }),
          ...(nearbyText === undefined ? {} : { nearbyText }),
        }
      }
    }
    return { ok: false, reason, code: "file_tool_edit_failed" }
  }
}

async function applyPlanningToolPatch(
  base: string,
  ops: readonly SynopsisEditDraftOp[],
  baseDigest: string | undefined,
  label: string,
  tools: ChapterFileToolsPort,
  signal?: AbortSignal,
): Promise<string> {
  if (base.trim().length === 0) {
    throw new ChapterPatchError(`${label}为空或不存在。`, { code: "edit_base_missing" })
  }
  const currentDigest = digest(base)
  if (baseDigest !== undefined && baseDigest !== currentDigest) {
    throw new ChapterPatchError(`${label}已变化（baseDigest 不匹配）。`, { code: "base_digest_mismatch", baseDigest: currentDigest })
  }
  const applied = await editChapterFileResult(tools, base, ops, signal)
  if (!applied.ok) {
    const { ok: _ok, reason, ...details } = applied
    throw new ChapterPatchError(`${label}局部修改失败：${reason}`, { baseDigest: currentDigest, ...details })
  }
  return applied.content
}

function normalizeDiscussDraftHeading(proposed: string, fallback: string): string {
  const trimmed = proposed.trim().replace(/^#+\s*/u, "")
  return trimmed.length === 0 ? fallback : trimmed
}

function hasPlanningContent(markdown: string, synopsis: boolean): boolean {
  if (markdown.trim().length === 0) return false
  if (synopsis && isSynopsisPlaceholderDocument(markdown)) return false
  const body = markdown.replace(/^\uFEFF?\s*(?:#|##)\s+[^\n]*\n?/u, "").trim()
  return body.length > 0
}

/** Superseded host-injected guides in persisted discussion history. */
function isLegacyDiscussWritingPrompt(text: string): boolean {
  return /^(?:【prompt:(?:user-to-synopsis|synopsis-to-outline|outline-to-draft)】|【宿主已注入 outline-to-draft】|# 用户要求 \+ 梗概 \+ 细纲 → 正文草稿)/u.test(text)
    || text.startsWith('{"protocol":"discuss-gate-v1","gate":"draft_guide_required"')
}

function isDiscussSkillReceipt(text: string): boolean {
  if (!text.startsWith("{") || !text.includes('"protocol":"synopsis-skills-v1"')) return false
  try {
    const receipt = JSON.parse(text) as Record<string, unknown>
    return receipt.protocol === "synopsis-skills-v1" && receipt.status === "skill_loaded"
  } catch {
    return false
  }
}

/** Legacy confirmation metadata only; prerequisite content, not this phrase, controls writes. */
export function isConfirmSynopsisUserMessage(message: string): boolean {
  const text = message.trim()
  if (text.length === 0) return false
  return /用这份梗概写细纲/u.test(text)
    || /确认(?:本章)?梗概/u.test(text)
    || /开始写细纲/u.test(text)
    || /确认梗概[，,]?\s*开始写细纲/u.test(text)
    || /按(?:照)?(?:这份)?梗概重写(?:整个)?细纲/u.test(text)
}

/** Skip outline and start body from synopsis. */
export function isSkipOutlineStartTurnMessage(message: string): boolean {
  const text = message.trim()
  if (text.length === 0) return false
  return /跳过细纲/u.test(text)
    || /按梗概开推/u.test(text)
    || /按这份梗概开推/u.test(text)
}

function mergeConfirmOutlineChoice(
  choices: SynopsisConversationSendResult["messages"][number]["choices"] | undefined,
): SynopsisConversationSendResult["messages"][number]["choices"] {
  const rest = (choices ?? []).filter((choice) => choice.label !== "按细纲写正文")
  return [...rest, { label: "按细纲写正文", action: "continue_discuss" as const }]
}
