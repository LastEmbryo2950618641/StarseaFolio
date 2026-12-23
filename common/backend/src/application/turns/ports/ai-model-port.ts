import type {
  AIPhase,
  ChapterNarrativeIntent,
  PhaseRequestEnvelope,
  PhaseResultEnvelope,
  ProjectSettings,
  ReadRequest,
  TurnDeductionGoalBundle,
  VerificationProbeDescriptor,
  ModelContextMessageDraft,
  ModelReasoningKind,
  VisibleModelContextMessage,
  WorkspaceCatalogSnapshot,
  WorkMetadataTarget,
} from "@starseafolio/contracts"

import type { GraphDegreeEntry } from "./graph-repository.js"
import { ingestionSkillForPhase, type DiscussTurnWriteScope, type StageProjection } from "@starseafolio/prompt-contracts"

export type PhaseModelUsage = Readonly<{
  modelCalls?: number
  inputTokens: number
  lastRequestInputTokens?: number
  outputTokens: number
  latencyMs: number
  cacheHitInputTokens?: number
  cacheMissInputTokens?: number
  provider?: string
  model?: string
  reasoningContent?: string
  reasoningKind?: ModelReasoningKind
}>

export type PhaseModelExecution = Readonly<{
  result: PhaseResultEnvelope
  usage: PhaseModelUsage
  /** Validation failures already shown to the model during this call. Persist them for later turns. */
  schemaRepairs?: readonly string[]
  contextExchange?: Readonly<{
    requestMessages: readonly ModelContextMessageDraft[]
    responseMessage: ModelContextMessageDraft
  }>
}>

/** A provider reported an output limit before finishing a plain-text response. */
export class ModelTextOutputTruncatedError extends Error {
  constructor(
    readonly rawResponse: string,
    readonly usage: PhaseModelUsage,
    readonly finishReason: string,
  ) {
    super("讨论输出达到模型输出上限，本次响应不会写入。")
  }
}

export type ModelStreamPartial = Readonly<{
  /** Discard only the in-flight request's deltas, including on terminal transport failure. */
  resetAttempt?: true
  reasoningDelta?: string
  contentDelta?: string
}>

export type ModelExecutionOptions = Readonly<{
  signal?: AbortSignal
  contextChainId?: string
  contextMessages?: readonly VisibleModelContextMessage[]
  /** Exact current author text; null for host actions, chapter bodies and automatic handoffs. */
  authorMessage?: string | null
  phasePrompt?: PromptResource
  /** Discussion calls attach the prose rules only when this round may write or revise chapter prose. */
  includeProseRules?: boolean
  /** When set, adapters should stream provider deltas when the protocol supports it. */
  onPartial?: (partial: ModelStreamPartial) => void
  /** Called before a schema-repair completion so UIs can reset streamed resulting text. */
  onSchemaRepair?: () => void
  /** Force DeepSeek thinking on for this call regardless of profile default. */
  forceThinking?: boolean
  /** Native tool names authorized for this discussion request. */
  discussToolNames?: readonly string[]
  /** Scoped to one ingestion subphase, including its supplemental reads and retries. */
  ingestionSkill?: IngestionSkillSession
  /** `text` bypasses JSON schema/artifact validation and returns raw text. */
  outputMode?: "json" | "text"
}>

export type AIModelInfo = Readonly<{
  provider: string
  model: string
  available: boolean
  contextWindowTokens: number
  detail?: string
}>

export type ContextCompressionInput = Readonly<{
  texts: readonly string[]
  authorMemory?: Readonly<{
    sources: readonly import("../../chapters/agent-memory.js").AuthorMemorySource[]
    existing: readonly import("../../chapters/agent-memory.js").AuthorMemoryEntry[]
  }>
  /** Keep the publish scope on auxiliary fold calls as well as on the resumed subphase. */
  businessStage?: "ingestion"
  signal?: AbortSignal
}>

export type ContextCompressionResult = Readonly<{
  summary: string
  memories?: readonly import("../../chapters/agent-memory.js").AuthorMemoryEntry[]
  usage: PhaseModelUsage
}>

export type DiscussTurnClassificationInput = Readonly<{
  message: string
  recentMessages: readonly Readonly<{ role: string; content: string }>[]
  chapterSequence: number
  focusKind: string
  businessStage?: "new-chapter" | "discussion"
  synopsisReady: boolean
  outlineReady: boolean
  draftReady?: boolean
  proceedMode: string
  chapterAutomation: boolean
  /** The host must ask for confirmation before a full composition. */
  requireComposeConfirmation?: true
  publishableDraftLabel?: string
  maxModelCalls?: number
  signal?: AbortSignal
}>

export type DiscussTurnClassification = Readonly<{
  scope: DiscussTurnWriteScope
  usage: PhaseModelUsage
}>

export const draftStyleEditSkillIds = ["user-to-synopsis", "synopsis-to-outline", "outline-to-draft"] as const
export type DraftStyleEditSkillId = typeof draftStyleEditSkillIds[number]

export type DraftVoiceReferences = Readonly<{
  authorMemory?: string
  authorMessages: readonly Readonly<{ messageId: string; text: string }>[]
  workStyle?: Readonly<{ sourcePath: string; selectedProseStylePath: string; text: string }>
  previousChapter?: Readonly<{ chapterSequence: number; text: string }>
}>

export type DraftStyleReviewInput = Readonly<{
  /** Bounded excerpts supplied by the host, never additional instructions or edit targets. */
  voiceReferences?: DraftVoiceReferences
  instructions: string
  synopsis: string
  outline: string
  draft: string
  wordCount?: Readonly<{ current: number; minimum?: number; maximum?: number }>
  readOnly?: boolean
  loadEditSkills?: (ids: readonly DraftStyleEditSkillId[]) => Promise<readonly Readonly<{
    skillId: DraftStyleEditSkillId
    text: string
  }>[]>
  signal?: AbortSignal
}>

export type DraftStyleReviewResult = Readonly<{
  verdict: "pass" | "revise"
  issues: readonly string[]
  ops?: readonly Readonly<{ oldText: string; newText: string }>[]
  usage: PhaseModelUsage
}>

export type AuthorModelBinding = Readonly<{
  model: import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api>
  streamFn: import("@earendil-works/pi-agent-core").StreamFn
  /** Optional native tool-required transport for providers that support it at this thinking level. */
  streamWithRequiredTool?: import("@earendil-works/pi-agent-core").StreamFn
  thinkingLevel: import("@earendil-works/pi-agent-core").ThinkingLevel
}>

export interface AIModelPort {
  /** The selected creative model's native Pi transport, shared by chapter agents and the isolated reviewer. */
  readonly authorModel?: AuthorModelBinding
  readonly info?: AIModelInfo
  execute(request: PhaseRequestEnvelope, options?: ModelExecutionOptions): Promise<PhaseModelExecution>
  /** Fold old context texts into a shorter continuity summary. Not a phase envelope call. */
  compressContext?(input: ContextCompressionInput): Promise<ContextCompressionResult>
  classifyDiscussTurn?(input: DiscussTurnClassificationInput): Promise<DiscussTurnClassification>
  /** Review a saved draft without conversation history. Optional skill requests only read writing guides. */
  reviewDraftStyle?(input: DraftStyleReviewInput): Promise<DraftStyleReviewResult>
}

export type PromptResource = Readonly<{
  ref: string
  version: string
  digest: string
  text: string
}>

export type LoadedSkillResource = PromptResource & Readonly<{
  skillId: string
  includeReferences: boolean
}>

export type IngestionSkillReceipt = Readonly<{
  status: "skill_loaded"
  skillId: string
  digest: string
  text: string
}>

export type IngestionSkillSession = {
  readonly id: string
  readonly load: () => Promise<LoadedSkillResource>
  receipt?: IngestionSkillReceipt
}

/** The receipt belongs to one in-memory subphase and never enters the durable conversation. */
export async function prepareIngestionPhase(prompts: PromptResourcePort, phase: AIPhase): Promise<{
  prompt: PromptResource
  skill: IngestionSkillSession | undefined
}> {
  const definition = ingestionSkillForPhase(phase)
  return {
    prompt: await prompts.loadChapterIngestion(phase),
    skill: definition === undefined ? undefined : {
      id: definition.id,
      load: () => prompts.loadSkill(definition.id, { includeReferences: true }),
    },
  }
}

export type UserMessageBracketInput = Readonly<{
  phase: AIPhase
  workflow?: string
  purpose?: "discuss_write_scope"
}>

export type UserMessageBrackets = Readonly<{ before?: string; after?: string }>

export interface PromptResourcePort {
  loadBaseRules(): Promise<PromptResource>
  loadContentHandling(): Promise<PromptResource>
  loadPlotSynopsisGuide(): Promise<PromptResource>
  loadSettingsQueryGuide(): Promise<PromptResource>
  loadSettingsRevisionGuide(): Promise<PromptResource>
  loadDiscussCreationDeskWorkflow(): Promise<PromptResource>
  loadTurnSystemRules(input?: Readonly<{ phase?: AIPhase; workflow?: string; includeProseRules?: boolean }>): Promise<PromptResource>
  loadSynopsisDiscussSystemRules(input?: Readonly<{ includeProseRules?: boolean; includeWritingDescription?: boolean }>): Promise<PromptResource>
  loadPhase(phase: AIPhase, stage?: "ingestion" | "compose"): Promise<PromptResource>
  /** Editable business-stage instructions, selected by the host's action rather than the model subphase. */
  loadNewChapterDiscussion?(): Promise<PromptResource>
  loadComposePrompt?(mode?: "full" | "edit" | "review"): Promise<PromptResource>
  /** Load the common ingestion prompt and, when given a phase, only that phase's duties. */
  loadChapterIngestion(phase?: AIPhase): Promise<PromptResource>
  /** Load one platform skill body (+ optional references) after an explicit load_skill request. */
  loadSkill(skillId: string, options?: Readonly<{ includeReferences?: boolean }>): Promise<LoadedSkillResource>
  /** Load one passive prompt resource for host-side phase assembly. */
  loadPrompt(promptId: string): Promise<PromptResource>
  listSkills(): Promise<readonly Readonly<{
    id: string
    name: string
    summary: string
  }>[]>
  /** Default passive prompt pack for a phase. It is never exposed as a skill catalog entry. */
  loadDefaultPromptPack(phase: AIPhase | "synopsis_discuss"): Promise<PromptResource>
  /** @deprecated Provider requests use loadUserMessageBrackets for the active message. */
  loadAfterUserMessageReminder?(): Promise<PromptResource>
  /** Load the Markdown to place immediately before and after the active input on the provider wire. */
  loadUserMessageBrackets?(input: UserMessageBracketInput): Promise<UserMessageBrackets>
}

export type TurnPhaseInput = Readonly<{
  workflow: "turn" | "query" | "evolution" | "revision" | "synopsis"
  userInput: string
  /** Host-scoped archive reference used when resuming a persisted task. */
  conversationArchiveSessionId?: string
  /** User's own requests. Style revision must quote this, not the draft. */
  userRequirements?: string
  chapterSequence: number
  allowWorkspaceChapterReads: boolean
  presentation?: Readonly<{
    descriptionRulePath?: string | undefined
    proseStyleRulePath?: string | undefined
    minimumWordCount: number
    maximumWordCount: number
  }>
  chapterIntent?: ChapterNarrativeIntent
  deductionGoalBundle?: TurnDeductionGoalBundle
  deductionGoalConstraintMarkdown?: string
  sourceId?: string
  sourceUnitIds: readonly string[]
  phaseRunIds: readonly string[]
  readEvidence: readonly TurnReadEvidence[]
  /** Immutable mandatory presentation reads from this turn; not inherited or requested by the model. */
  activePresentationReadIds?: readonly string[]
  resurfacedReadIds?: readonly string[]
  retrievalGaps: readonly TurnRetrievalGap[]
  verificationProbeExecutions?: readonly VerificationProbeExecution[]
  workspaceCatalog?: WorkspaceCatalogSnapshot
  projectSettings?: ProjectSettings
  graphCapacity?: Readonly<{
    nodeCount: number
    linkCount: number
    maxDirectInDegree: number
    maxDirectOutDegree: number
    mergeWarningThreshold: number
    hotspots: readonly GraphDegreeEntry[]
    candidateAssessment?: Readonly<{
      round: number
      nodeCount: number
      linkCount: number
      violations: readonly Readonly<{
        nodeId: string
        inDegree: number
        outDegree: number
        exceeded: readonly ("in" | "out")[]
      }>[]
    }>
  }>
  revisionFeedback?: Readonly<{
    phase: AIPhase
    outcome: "continue" | "request_read" | "blocked" | "approve" | "revise" | "reject" | "retire"
    artifact: unknown
    reason: string
    selfReview: string
  }>
  stageProjection?: StageProjection
  validationArtifacts?: Partial<Record<AIPhase, unknown>>
  artifacts: Partial<Record<AIPhase, unknown>>
  revision?: Readonly<{
    chapterId: string
    baseSourceId: string
    proposedSourceId: string
    baseContent: string
    proposedContent: string
  }>
  synopsisDiscuss?: Readonly<{
    /** Ordinary autonomous discussion; distinct from the chapter-panel batch orchestrator. */
    batchProceed?: boolean
    heading: string
    chapterSequence: number
    synopsisMarkdown?: string
    outlineMarkdown?: string
    /** Read-only committed body of the focused chapter, when published. */
    chapterBodyMarkdown?: string
    /** Latest revision draft body for the focused chapter, when a revision exists. */
    latestDraftMarkdown?: string
    focusKind?: "plot_synopsis" | "plot_outline" | "chapter_body"
    focusLocked?: boolean
    outlineDigest?: string
    userEditedSinceAgent: boolean
    userEditedOutlineSinceAgent?: boolean
    currentWorkDisplayName?: string
    currentWorkDescription?: string
    /** Content prerequisites; confirmation metadata does not control write permission. */
    synopsisReady?: boolean
    outlineReady?: boolean
    /** Legacy confirmation metadata, not a writing gate. */
    synopsisConfirmed?: boolean
    creativeSetup?: import("../../chapters/creative-setup-state.js").CreativeSetupState
    workStyleGate?: Readonly<{
      status: "awaiting_choice" | "style_selected"
      selectedProseStylePath?: string
      novelMajorCategoryRulePath?: string
      novelSubcategoryRulePath?: string
    }>
    volumePlanning?: Readonly<{
      volumeFolderName: string
      startSequence?: number
      ready: boolean
      targetChapterCount?: number
      targetWordCount?: number
      synopsisWriteCount: number
      outlineWriteCount: number
      missing: readonly string[]
      storyline?: Readonly<{ opening: string; climaxes: string; ending: string; subplots: string }>
    }>
    /** ChapterPanel 批量推演：允许同轮写梗概+细纲并驱动工具链。 */
    batchAutomation?: boolean
    titleAlignmentIssue?: Readonly<{
      chapterSequence: number
      bodyPath: string
      bodyHeading: string
      planningHeading: string
      planningPaths: readonly string[]
      recommendedTarget: "body" | "planning"
      remediation: string
    }>
    conversationHistory?: readonly Readonly<{ role: "user" | "assistant"; content: string }>[]
    activeGoals?: readonly Readonly<{
      goalId: string
      content: string
      lifecycle: "active" | "completed" | "removed"
      narrativeKind?: "general" | "foreshadow" | "climax"
      scale?: "short" | "medium" | "long"
      plantChapterSequence?: number
      payoffChapterSequence?: number
    }>[]
    chapterProgress?: readonly Readonly<{
      goalId: string
      chapterSequence: number
      summary: string
      status: "planned" | "achieved" | "partial" | "missed" | "superseded"
    }>[]
    turnMonitor?: Readonly<{
      taskId: string
      status: string
      phases: readonly Readonly<{
        phase: string
        status: string
        summary: string
        finishedAtMs?: number
      }>[]
    }>
    discussTrigger?: "user" | "turn_handoff"
  }>
  workNaming?: Readonly<{
    target: WorkMetadataTarget
    currentDisplayName: string
    currentDescription: string
    avoidNames: readonly string[]
    volumeNames: readonly string[]
    chapterHeadings: readonly string[]
    synopsisExcerpts: readonly string[]
    recentDiscussion: readonly string[]
  }>
}>

export type VerificationProbeExecution = Readonly<{
  probeIndex: number
  requestId: string
  operationId: string
  descriptor: VerificationProbeDescriptor
  status: "completed"
  returnedReadRefs: readonly string[]
  returnedGraphRefs: readonly string[]
  returnedProposalRefs: readonly string[]
  resultDigest: string
}>

export type TurnReadEvidence = Readonly<{
  readId: string
  visibility: "committed" | "pending"
  ownerKind: string
  ownerId: string
  revisionId?: string
  exactKeys: readonly string[]
  semanticText: string
  sourceRefs: readonly unknown[]
  relatedOwnerRefs?: readonly RelatedOwnerRef[]
  digest: string
  stateRole?: "current" | "historical"
  temporalRole?: "as_of" | "current"
  asOfChapterSequence?: number
  committedSequence?: number
  sourcePosition?: Readonly<{
    sourceRef: string
    sequence: number
    firstSequence: number
    lastSequence: number
    unitCount: number
    isStart: boolean
    isEnd: boolean
  }>
}>

export type RelatedOwnerRef = Readonly<{
  ownerKind: string
  ownerId: string
  revisionId?: string
  exactKeys?: readonly string[]
  semanticText?: string
}>

export type TurnRetrievalGap = Readonly<{
  typeId: "system:retrieval-gap"
  requestId: string
  expectedEvidence: string
  reason: string
  query: ReadRequest["query"]
}>
