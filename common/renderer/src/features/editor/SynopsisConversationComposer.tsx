import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Bot, ChevronDown, ChevronRight, Ellipsis, FileText, Globe, ListTodo, Loader2, Play, Send, Settings2, Sparkles, Square, Terminal, Trash2, UserRound, X } from "lucide-react"
import { CachedMarkdown } from "./CachedMarkdown.js"
import { SetupSceneComposer } from "./SetupSceneComposer.js"
import {
  truncateThinkingForLiveRender,
  windowCreationDeskMessages,
} from "./creation-desk-render-budget.js"
import {
  synopsisAuthorQuestionSchema,
  type DiscussConfirmationMode,
  type DiscussFocusKind,
  type DiscussProceedStage,
  type SynopsisConversationMessage,
  type SetupInterviewAction,
  type SynopsisConversationSession,
  type SynopsisConversationStreamSnapshot,
  type PendingSynopsisAuthorQuestion,
  type SynopsisAuthorAnswer,
  type SynopsisConversationTodo,
  type SynopsisStagingPromoteProposal,
  type ChapterNarrativeIntent,
} from "@starseafolio/contracts"

import { UiTooltip } from "../../components/UiTooltip.js"
import { MobileBottomSheet, useMobileViewport } from "../../components/MobileBottomSheet.js"
import { useWorkbenchStore } from "../../state/workbench-store.js"
import { listModelCatalog } from "../../api/client.js"
import bookIdeaPrompts from "./book-idea-prompts.json" with { type: "json" }
import {
  catalogSignature,
  hasValidBaseUrl,
  isOfficialDeepSeekEndpoint,
} from "../settings/ModelConfigurationDialog.js"
import { toolbarBadgeCount } from "./creation-desk-goals.js"
import { CreationDeskGoalsPopover } from "./CreationDeskGoalsPopover.js"
import { CreationDeskToolbar } from "./CreationDeskToolbar.js"
import {
  discussBusyPhaseLabel,
  discussFinalOutputHeader,
  resolveDiscussBusyPhase,
  type DiscussBusyPhase,
} from "./discuss-busy-phase.js"
import {
  formatDiscussReceivedChars,
  inspectDiscussStreamPayload,
} from "./discuss-stream-progress.js"
import {
  timelineFromMessage,
  toAgentTimeline,
  type AgentTimelineSegment,
} from "./agent-timeline.js"
import {
  formatSynopsisRunningSegmentLabel,
  compositionToolLabel,
  formatSynopsisToolRunCall,
  formatSynopsisToolRunStatus,
} from "./tool-run-label.js"
import { ContextUsagePanel } from "./ContextUsagePanel.js"
import {
  DISCUSS_CONFIRMATION_MODE_OPTIONS,
  isDiscussConfirmationMode,
  loadDiscussConfirmationMode,
  persistDiscussConfirmationMode,
} from "./discuss-agent-mode.js"
import {
  displayStageForProceedStage,
  PROCEED_DISPLAY_STAGE_LABELS,
  PROCEED_DISPLAY_STAGE_ORDER,
} from "./proceed-mode.js"
import {
  clampNoProgressGuardLimit,
  loadNoProgressGuardPrefs,
  type NoProgressGuardPrefs,
  persistNoProgressGuardPrefs,
} from "./no-progress-guard.js"
import { CreationDeskTodoPopover } from "./CreationDeskTodoPopover.js"
import {
  expandCreationDeskFooterCollapse,
  loadCreationDeskFooterCollapse,
  persistCreationDeskFooterCollapse,
  resolveCreationDeskFooterCollapseDrag,
  type CreationDeskFooterCollapse,
} from "./creation-desk-footer-collapse.js"
import { CreationDeskFocusBar } from "./CreationDeskFocusBar.js"
import { type DiscussFocusChapterOption } from "./synopsis-path.js"
import { useDeductionGoals } from "./use-deduction-goals.js"
import { SynopsisChoiceComposerProvider, useChoiceDraft } from "./SynopsisChoiceComposerContext.js"
import { SynopsisChoiceGroup } from "./SynopsisChoiceGroup.js"
import { directSynopsisChoiceOptions, type DirectSynopsisChoiceOptions } from "./synopsis-choice-state.js"
import {
  formatChapterIngestDetail,
  useChapterIngestActivity,
  type ChapterIngestActivity,
} from "../status/chapter-ingest-activity.js"

type PresentationProps = Readonly<{
  descriptionRule: string
  proseRule: string
  novelMajorCategoryRulePath: string
  novelSubcategoryRulePath: string
  minimumWordCount: string
  maximumWordCount: string
  wordCountValid: boolean
  descriptionRules: readonly string[]
  proseRules: readonly string[]
  novelMajorCategoryRules: readonly string[]
  novelSubcategoryRules: readonly string[]
  boundaryPace: ChapterNarrativeIntent["boundaryPace"]
  causalityFocus: ChapterNarrativeIntent["causalityFocus"]
  onDescriptionRuleChange(value: string): void
  onProseRuleChange(value: string): void
  onNovelMajorCategoryRuleChange(value: string): void
  onNovelSubcategoryRuleChange(value: string): void
  onMinimumWordCountChange(value: string): void
  onMaximumWordCountChange(value: string): void
  onBoundaryPaceChange(value: ChapterNarrativeIntent["boundaryPace"]): void
  onCausalityFocusChange(value: ChapterNarrativeIntent["causalityFocus"]): void
}>

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

type ModelQuickProfile = Readonly<{
  id: string
  name: string
  model: string
  baseUrl: string
  apiProtocol?: import("../settings/model-provider-presets.js").ModelApiProtocol
  credentialRef: string
  apiKey: string
  hasApiKey: boolean
  reasoningEffort: ReasoningEffort
}>

type ModelQuickSelectProps = Readonly<{
  modelProfiles: readonly ModelQuickProfile[]
  activeModelProfileId: string
  onActiveModelIdChange(modelId: string): void
  onReasoningEffortChange(effort: ReasoningEffort): void
}>

type Props = Readonly<{
  projectId: string | undefined
  workspaceRootRef: string | undefined
  session: SynopsisConversationSession | undefined
  messages: readonly SynopsisConversationMessage[]
  busy: boolean
  stream?: SynopsisConversationStreamSnapshot | undefined
  draftRestore?: { text: string; token: number } | undefined
  running: boolean
  pendingStagingPromotes?: readonly SynopsisStagingPromoteProposal[]
  onSend(message: string, options?: Readonly<{
    confirmationMode?: DiscussConfirmationMode
    noProgressGuardEnabled?: boolean
    noProgressGuardLimit?: number
    setupAnswerTo?: string
    setupAction?: SetupInterviewAction
    publishDraftVersionId?: string
    preciseAction?: import("@starseafolio/contracts").SynopsisPreciseAction
    chapterSequence?: number
    discussWriteDecision?: { confirmationId: string; decision: "approve" | "reject" }
  }>): Promise<boolean | void>
  onStop?(): Promise<void>
  onAnswerQuestion?: ((sessionId: string, questionId: string, answer: SynopsisAuthorAnswer) => Promise<void>) | undefined
  onRefreshChoices(messageId: string): Promise<void>
  onDeleteTurn?(messageId: string): Promise<void>
  onPromoteStaging(): Promise<void>
  onRejectStagingPromote?(proposalIds: readonly string[]): Promise<void>
  onStartTurn(): void
  onOpenSynopsisFile?(path: string): void
  onSetFocus?(sequence: number, focusKind: DiscussFocusKind): void
  focusChapters?: readonly DiscussFocusChapterOption[]
  /** Active volume plan target chapter count for focus-bar N/M progress. */
  volumeTargetChapterCount?: number
  focusLocked?: boolean
  layout?: "desk" | "rail"
  onPromoteDraftToBody?(): Promise<void>
  onOpenSettingsLineage?(): void
  requireCompleteHookSchedules?: boolean
  /** When false, hide「调用正文推演工具」and ignore start_turn choices. */
  chapterWorkflowEnabled?: boolean
  /** Desk-only: volume batch / chapter-once controls + progress list. */
  batchPanel?: React.ReactNode
  tokenMetrics?: Readonly<{
    kvRate?: number
    totalTokens?: number
    currentContextTokens?: number
    contextWindowTokens?: number
  }>
}> & PresentationProps & ModelQuickSelectProps

export function SynopsisConversationComposer(props: Props): React.JSX.Element {
  const mobile = useMobileViewport()
  const writingSettingsOpen = useWorkbenchStore((state) => state.writingSettingsOpen)
  const [advancedMenuOpen, setAdvancedMenuOpen] = useState(false)
  const [todoOpen, setTodoOpen] = useState(false)
  const [confirmationMode, setConfirmationMode] = useState(loadDiscussConfirmationMode)
  const [noProgressGuard, setNoProgressGuard] = useState(() => loadNoProgressGuardPrefs())
  const [lastProceedProgress, setLastProceedProgress] = useState<SynopsisConversationStreamSnapshot["proceedProgress"]>()
  const [goalsOpen, setGoalsOpen] = useState(false)
  useEffect(() => {
    if (props.stream?.proceedProgress !== undefined) {
      setLastProceedProgress(props.stream.proceedProgress)
    }
  }, [props.stream?.proceedProgress])
  const [focusUnfilled, setFocusUnfilled] = useState(false)
  const [choicesRefreshing, setChoicesRefreshing] = useState(false)
  const [deletingMessageId, setDeletingMessageId] = useState<string>()
  const deleteTurn = useCallback(async (messageId: string): Promise<void> => {
    if (props.onDeleteTurn === undefined) return
    setDeletingMessageId(messageId)
    try {
      await props.onDeleteTurn(messageId)
    } finally {
      setDeletingMessageId(undefined)
    }
  }, [props.onDeleteTurn])
  const [footerCollapse, setFooterCollapse] = useState<CreationDeskFooterCollapse>(() => loadCreationDeskFooterCollapse())
  const [historyExpanded, setHistoryExpanded] = useState(false)
  useEffect(() => {
    setHistoryExpanded(false)
  }, [props.session?.sessionId])
  useEffect(() => {
    if (writingSettingsOpen) setFooterCollapse("full")
  }, [writingSettingsOpen])
  const footerDragRef = useRef<Readonly<{ startY: number, startLevel: CreationDeskFooterCollapse }> | null>(null)
  const todoMenuRef = useRef<HTMLDivElement>(null)
  const goals = useDeductionGoals({
    projectId: props.projectId,
    workspaceRootRef: props.workspaceRootRef,
  })
  const chapterSequence = props.session?.chapterSequence ?? 1
  const questionSessionId = props.stream?.sessionId
  const pendingQuestion = props.busy && props.stream?.status === "running" && questionSessionId === props.session?.sessionId
    && props.stream.pendingQuestion?.chapterSequence === chapterSequence ? props.stream.pendingQuestion : undefined
  const threadRef = useRef<HTMLDivElement>(null)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const questionCardRef = useRef<HTMLElement>(null)
  const advancedMenuRef = useRef<HTMLDivElement>(null)
  const stickToLatestRef = useRef(true)
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const isRail = props.layout === "rail"
  const showFooterToolbar = !isRail && footerCollapse === "full"
  const interview = props.session?.setupInterview
  const lifecycle = props.session?.volumeLifecycle
  const publicationBlocked = interview !== undefined
    || (lifecycle !== undefined && lifecycle.phase !== "writing" && lifecycle.phase !== "revision")
  // Saved conversations can contain actions offered under an older workflow or focus.
  const visibleMessages = props.messages.filter((message) => message.hidden !== true).map((message) => {
    if (message.choices === undefined || !publicationBlocked) return message
    const choices = message.choices.filter((choice) => choice.action !== "promote_draft_to_body" || choice.publishDraftVersionId === undefined)
    return choices.length === message.choices.length ? message : { ...message, choices }
  })
  const windowedMessages = windowCreationDeskMessages(visibleMessages, historyExpanded)
  const streamPreview = extractAssistantPreview(props.stream?.content)
  // Stream can be "completed" while send() still persists; don't keep showing Stop.
  const discussPhase = resolveDiscussBusyPhase({
    busy: props.busy,
    streamStatus: props.stream?.status,
    hasPreviewContent: (streamPreview?.trim().length ?? 0) > 0,
  })
  const replyFinalizing = discussPhase === "finalizing"
  const showStop = discussPhase === "generating" || discussPhase === "previewing"
  const discussStatusLabel = discussBusyPhaseLabel(discussPhase)
  const chapterIngest = useChapterIngestActivity(
    props.projectId !== undefined && props.workspaceRootRef !== undefined
      ? { projectId: props.projectId, workspaceRootRef: props.workspaceRootRef }
      : undefined,
  )
  const compacting = props.stream?.compacting === true
  const showBackgroundActivity = !props.busy && (compacting || chapterIngest !== undefined)

  const scrollThreadToLatest = (): void => {
    const thread = threadRef.current
    if (thread === null) return
    stickToLatestRef.current = true
    setShowJumpToLatest(false)
    thread.scrollTop = thread.scrollHeight
  }

  const sendMessage = useCallback(async (message: string, selection?: DirectSynopsisChoiceOptions): Promise<void> => {
    stickToLatestRef.current = true
    setShowJumpToLatest(false)
    await props.onSend(message, {
      confirmationMode,
      noProgressGuardEnabled: noProgressGuard.enabled,
      noProgressGuardLimit: noProgressGuard.limit,
      ...selection,
    })
    await goals.refresh()
  }, [confirmationMode, goals.refresh, noProgressGuard, props.onSend])

  const sceneMode = interview?.mode === "scene"
  const volumeControl = lifecycle === undefined || interview !== undefined || isRail ? undefined
    : lifecycle.phase === "volume_start" ? { action: "volume_start", label: "开始本卷" } as const
    : lifecycle.phase === "volume_end" ? (lifecycle.ended
      ? { action: "volume_revise", label: "开始卷修订" } as const
      : { action: "volume_end", label: "结束本卷" } as const)
    : lifecycle.phase === "writing" || lifecycle.phase === "revision" ? undefined
    : { action: "prepare_volume", label: "准备本卷" } as const
  const [interviewBusy, setInterviewBusy] = useState(false)
  const sendInterview = async (message: string, action: SetupInterviewAction): Promise<boolean> => {
    if (interviewBusy || props.busy || props.running) return false
    setInterviewBusy(true)
    try { return (await props.onSend(message, { setupAction: action })) === true }
    finally { setInterviewBusy(false) }
  }
  const visibleTodos = resolveDiscussTodos(props.stream, props.messages)

  const refreshChoices = useCallback(async (messageId: string): Promise<void> => {
    if (props.busy || choicesRefreshing) return
    setChoicesRefreshing(true)
    try {
      await props.onRefreshChoices(messageId)
    } finally {
      setChoicesRefreshing(false)
    }
  }, [choicesRefreshing, props.busy, props.onRefreshChoices])

  // Stable across renders so memo(CreationDeskMessage) keeps skipping ReactMarkdown.
  const focusComposer = useCallback((): void => {
    composerInputRef.current?.focus()
  }, [])

  const pendingQuestionId = pendingQuestion?.questionId
  useLayoutEffect(() => {
    const thread = threadRef.current
    const card = questionCardRef.current
    if (pendingQuestionId === undefined || thread === null || card === null) return
    thread.scrollTop += card.getBoundingClientRect().top - thread.getBoundingClientRect().top - 8
  }, [pendingQuestionId])

  useEffect(() => {
    if (pendingQuestionId !== undefined || !stickToLatestRef.current) return
    const thread = threadRef.current
    if (thread === null) return
    thread.scrollTop = thread.scrollHeight
  }, [props.messages.length, props.busy, pendingQuestionId, props.stream?.thinking, props.stream?.thinkingRounds, props.stream?.content, props.stream?.searching, props.stream?.editing, props.stream?.toolRuns, props.stream?.compacting, chapterIngest?.current, chapterIngest?.phaseLabel])

  useEffect(() => {
    if (!advancedMenuOpen) return
    if (mobile) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && advancedMenuRef.current?.contains(target)) return
      setAdvancedMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setAdvancedMenuOpen(false)
    }
    window.addEventListener("mousedown", onPointerDown)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("mousedown", onPointerDown)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [advancedMenuOpen, mobile])

  useEffect(() => {
    if (!todoOpen) return
    if (mobile) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (todoMenuRef.current?.contains(target)) return
      if (target instanceof Element && target.closest("[data-testid='creation-desk-todo-popover']") !== null) {
        return
      }
      setTodoOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setTodoOpen(false)
    }
    window.addEventListener("mousedown", onPointerDown)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("mousedown", onPointerDown)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [todoOpen, mobile])

  useEffect(() => {
    const thread = threadRef.current
    if (thread === null) return
    let scrollHideTimer: number | undefined
    const syncStickState = (): void => {
      const nearBottom = isCreationDeskNearBottom(thread)
      stickToLatestRef.current = nearBottom
      setShowJumpToLatest(!nearBottom)
    }
    const showWhileScrolling = (): void => {
      thread.classList.add("is-scrollbar-active")
      if (scrollHideTimer !== undefined) window.clearTimeout(scrollHideTimer)
      scrollHideTimer = window.setTimeout(() => {
        thread.classList.remove("is-scrollbar-active")
      }, 900)
      syncStickState()
    }
    const onMouseMove = (event: MouseEvent): void => {
      const rect = thread.getBoundingClientRect()
      const inRail = event.clientX >= rect.right - 14
        && event.clientX <= rect.right
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom
      thread.classList.toggle("is-scrollbar-hovered", inRail)
    }
    const onMouseLeave = (): void => {
      thread.classList.remove("is-scrollbar-hovered")
    }
    thread.addEventListener("scroll", showWhileScrolling, { passive: true })
    thread.addEventListener("mousemove", onMouseMove)
    thread.addEventListener("mouseleave", onMouseLeave)
    syncStickState()
    return () => {
      thread.removeEventListener("scroll", showWhileScrolling)
      thread.removeEventListener("mousemove", onMouseMove)
      thread.removeEventListener("mouseleave", onMouseLeave)
      if (scrollHideTimer !== undefined) window.clearTimeout(scrollHideTimer)
    }
  }, [])

  const badgeCount = toolbarBadgeCount(goals.snapshot, chapterSequence)
  const latestChoiceMessage = [...visibleMessages]
    .reverse()
    .find((message) => message.role === "assistant" && (message.choices?.length ?? 0) > 0)
  const latestChoiceMessageId = latestChoiceMessage?.messageId
  const latestAssistantId = visibleMessages.findLast((message) => message.role === "assistant")?.messageId

  useEffect(() => {
    if (isRail) return
    persistCreationDeskFooterCollapse(footerCollapse)
  }, [footerCollapse, isRail])

  const beginFooterCollapseDrag = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const startLevel = footerCollapse
    footerDragRef.current = { startY: event.clientY, startLevel }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveFooterCollapseDrag = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = footerDragRef.current
    if (drag === null) return
    const next = resolveCreationDeskFooterCollapseDrag(drag.startLevel, event.clientY - drag.startY)
    if (next !== footerCollapse) setFooterCollapse(next)
  }

  const endFooterCollapseDrag = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (footerDragRef.current === null) return
    footerDragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  return <SynopsisChoiceComposerProvider scope={JSON.stringify([props.workspaceRootRef, props.projectId, props.session?.sessionId])}><div
    className={`creation-desk-workspace${isRail ? " creation-desk-workspace--rail" : ""}`}
    data-testid={isRail ? "chapter-conversation" : "synopsis-conversation"}
    data-session-id={props.session?.sessionId}
  >
    <div className="creation-desk-body">
      <div className="creation-desk-thread-wrap">
        {isRail
          ? <div className="composer-heading"><span>Agent 对话</span></div>
          : <CreationDeskToolbar
          goalsOpen={goalsOpen}
          badgeCount={badgeCount}
          onToggleGoals={() => {
            setGoalsOpen((open) => {
              if (open) setFocusUnfilled(false)
              return !open
            })
          }}
          onCloseGoals={() => {
            setGoalsOpen(false)
            setFocusUnfilled(false)
          }}
          goalsPanel={<CreationDeskGoalsPopover
            snapshot={goals.snapshot}
            chapterSequence={chapterSequence}
            focusUnfilled={focusUnfilled}
            requireCompleteHookSchedules={props.requireCompleteHookSchedules !== false}
            onClose={() => {
              setGoalsOpen(false)
              setFocusUnfilled(false)
            }}
            onAdd={goals.addGoal}
            onUpdateGoal={goals.updateGoal}
            onComplete={goals.completeGoal}
            onRemove={goals.removeGoal}
            onSetProgress={goals.setProgress}
            onReviewProgress={goals.reviewProgress}
            onApprove={goals.approveProposals}
            onReject={goals.rejectProposals}
          />}
        />}
        {!isRail && props.batchPanel !== undefined ? props.batchPanel : null}
        <div className="creation-desk-thread overlay-scrollbar" ref={threadRef} aria-live="polite">
        <div className="creation-desk-thread-inner">
          {visibleMessages.length === 0 && !props.busy
            ? <div className="creation-desk-empty">
                <Sparkles size={28} aria-hidden="true" />
                <h2>{isRail ? "修订这一章" : "剧情梗概讨论"}</h2>
                <p>{isRail
                  ? "本章草稿讨论"
                  : "在对话框输入你对本书小小的构思，你的智能助手--结衣会帮助你的。"}</p>
                {!isRail
                  ? <span className="creation-desk-empty-hint">
                      {DISCUSS_CONFIRMATION_MODE_OPTIONS.find((option) => option.value === confirmationMode)?.hint}
                    </span>
                  : null}
              </div>
            : <>
                {windowedMessages.hiddenCount > 0
                  ? <button
                      type="button"
                      className="creation-desk-load-earlier"
                      data-testid="creation-desk-load-earlier"
                      onClick={() => { setHistoryExpanded(true) }}
                    >
                      显示更早的 {String(windowedMessages.hiddenCount)} 条消息
                    </button>
                  : null}
                {windowedMessages.visible.map((message) => <CreationDeskMessage
                  key={message.messageId}
                  message={message}
                  workspaceRootRef={props.workspaceRootRef}
                  running={props.running}
                  busy={props.busy || interviewBusy || sceneMode}
                  choicesRefreshing={choicesRefreshing}
                  isLatestChoiceMessage={message.messageId === latestChoiceMessageId}
                  isLatestAssistant={message.messageId === latestAssistantId}
                  focusSequence={chapterSequence}
                  onDirectChoice={sendMessage}
                  focusLocked={props.focusLocked === true}
                  chapterWorkflowEnabled={props.chapterWorkflowEnabled === true}
                  chapterIngestActive={chapterIngest !== undefined}
                  novelMajorCategoryRules={props.novelMajorCategoryRules}
                  novelSubcategoryRules={props.novelSubcategoryRules}
                  proseRules={props.proseRules}
                  onRefreshChoices={refreshChoices}
                  onDeleteTurn={props.onDeleteTurn === undefined ? undefined : deleteTurn}
                  deleting={deletingMessageId === message.messageId}
                  onFocusComposer={focusComposer}
                  {...(props.onOpenSettingsLineage === undefined
                    ? {}
                    : { onOpenSettingsLineage: props.onOpenSettingsLineage })}
                />)}
                {props.busy
                  ? <article className="creation-desk-message assistant pending" aria-live="polite">
                      <div className="creation-desk-message-avatar" aria-hidden="true"><Bot size={16} /></div>
                      <div className="creation-desk-message-body">
                        <header>Agent{pendingQuestion ? " · 等待你回答" : discussPhase === "finalizing" ? " · 收尾中" : " · 进行中"}</header>
                        <AgentStructuredBody
                          segments={buildLiveTimeline(props.stream, streamPreview, discussPhase)}
                          streaming
                          discussPhase={pendingQuestion ? "idle" : discussPhase}
                          compacting={compacting}
                          chapterIngest={chapterIngest}
                          networkRetry={props.stream?.networkRetry}
                          {...(props.onOpenSettingsLineage === undefined
                            ? {}
                            : { onOpenSettingsLineage: props.onOpenSettingsLineage })}
                        />
                        {props.stream?.turnUsage && <TurnUsage usage={props.stream.turnUsage} />}
                        {pendingQuestion && questionSessionId && props.onAnswerQuestion && <AuthorQuestionCard
                          key={pendingQuestion.questionId}
                          cardRef={questionCardRef}
                          question={pendingQuestion}
                          onAnswer={async (answer) => {
                            await props.onAnswerQuestion!(questionSessionId, pendingQuestion.questionId, answer)
                            scrollThreadToLatest()
                          }}
                        />}
                      </div>
                    </article>
                  : showBackgroundActivity
                    ? <article className="creation-desk-message assistant pending" aria-live="polite">
                        <div className="creation-desk-message-avatar" aria-hidden="true"><Bot size={16} /></div>
                        <div className="creation-desk-message-body">
                          <header>Agent · 后台任务</header>
                          <AgentStructuredBody
                            segments={[]}
                            streaming
                            discussPhase="idle"
                            compacting={compacting}
                            chapterIngest={chapterIngest}
                          />
                        </div>
                      </article>
                    : null}
              </>}
        </div>
        {showJumpToLatest && pendingQuestionId === undefined
          ? <button
              type="button"
              className="creation-desk-jump-latest"
              data-testid="creation-desk-jump-latest"
              onClick={scrollThreadToLatest}
            >
              <ChevronDown size={14} aria-hidden="true" />
              回到最新
            </button>
          : null}
      </div>
      </div>

      <footer
        className={`creation-desk-footer${isRail ? "" : ` collapse-${footerCollapse}`}${pendingQuestion ? " is-waiting-for-answer" : ""}`}
        data-footer-collapse={isRail ? undefined : footerCollapse}
      >
        {isRail || pendingQuestion
          ? null
          : <button
              type="button"
              className="creation-desk-footer-handle"
              data-testid="creation-desk-footer-handle"
              aria-label="拖拽调整输入区：下拉隐藏工具栏，最小仅保留发送"
              title="拖拽调整高度 · 双击展开一档"
              onPointerDown={beginFooterCollapseDrag}
              onPointerMove={moveFooterCollapseDrag}
              onPointerUp={endFooterCollapseDrag}
              onPointerCancel={endFooterCollapseDrag}
              onDoubleClick={() => {
                setFooterCollapse((current) => expandCreationDeskFooterCollapse(current))
              }}
            >
              <span className="creation-desk-footer-handle-grip" aria-hidden="true" />
            </button>}
        {!pendingQuestion && showFooterToolbar
          ? <div className="creation-desk-control-stack">
              {props.session !== undefined && props.onSetFocus !== undefined
                ? <CreationDeskFocusBar
                    session={props.session}
                    chapters={props.focusChapters ?? []}
                    {...(props.volumeTargetChapterCount === undefined
                      ? {}
                      : { volumeTargetChapterCount: props.volumeTargetChapterCount })}
                    onSelectChapter={props.onSetFocus}
                    onOpenFile={(path) => { props.onOpenSynopsisFile?.(path); }}
                  />
                : props.session !== undefined
                  ? <div className="creation-desk-session-bar">
                      <FileText size={13} aria-hidden="true" />
                      <span>{props.session.synopsisPath}</span>
                    </div>
                  : null}
              <div className="creation-desk-proceed-panel">
                <ProceedStageBar
                  reviewingDraft={props.stream?.toolRuns.some((run) => run.name === "review_draft_style" && run.status === "running") === true}
                  {...((() => {
                    const progress = props.stream?.proceedProgress ?? lastProceedProgress
                    return progress === undefined
                      ? {}
                      : { activeStage: progress.stage, activeStatus: progress.status }
                  })())}
                />
              </div>
              <details className="creation-desk-writing-settings" open={writingSettingsOpen} onToggle={(event) => {
                useWorkbenchStore.getState().setWritingSettingsOpen(event.currentTarget.open)
              }}>
                <summary>
                  <Settings2 size={13} aria-hidden="true" />
                  写作设置
                  <ChevronDown size={13} aria-hidden="true" />
                </summary>
                <div className="creation-desk-settings">
                  <label>
                    <span>小说大类</span>
                    <select aria-label="小说大类" data-testid="setting-novel-major-category" value={props.novelMajorCategoryRulePath} onChange={(event) => { props.onNovelMajorCategoryRuleChange(event.target.value); }}>
                      <option value="">未选择</option>
                      {props.novelMajorCategoryRules.map((rule) => <option key={rule} value={rule}>{rule.split("/").at(-1)}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>小说次大类</span>
                    <select aria-label="小说次大类" data-testid="setting-novel-subcategory" value={props.novelSubcategoryRulePath} disabled={props.novelMajorCategoryRulePath.length === 0} onChange={(event) => { props.onNovelSubcategoryRuleChange(event.target.value); }}>
                      <option value="">未选择</option>
                      {props.novelSubcategoryRules.map((rule) => <option key={rule} value={rule}>{rule.split("/").at(-1)}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>笔风</span>
                    <select aria-label="笔风" data-testid="setting-prose-style" value={props.proseRule} disabled={props.novelSubcategoryRulePath.length === 0} onChange={(event) => { props.onProseRuleChange(event.target.value); }}>
                      <option value="">默认</option>
                      {props.proseRules.map((rule) => <option key={rule} value={rule}>{rule.split("/").at(-1)}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>描写</span>
                    <select value={props.descriptionRule} onChange={(event) => { props.onDescriptionRuleChange(event.target.value); }}>
                      <option value="">自动</option>
                      {props.descriptionRules.map((rule) => <option key={rule} value={rule}>{rule.split("/").at(-1)}</option>)}
                    </select>
                  </label>
                  <label className={`creation-desk-word-count${props.wordCountValid ? "" : " invalid"}`}>
                    <UiTooltip label="正文主体字数范围，标题不计入">
                      <span>字数</span>
                    </UiTooltip>
                    <div className="creation-desk-word-count-inputs">
                      <input aria-label="正文最少字数" type="number" min="1" step="100" value={props.minimumWordCount} onChange={(event) => { props.onMinimumWordCountChange(event.target.value); }} />
                      <span aria-hidden="true">—</span>
                      <input aria-label="正文最多字数" type="number" min="1" step="100" value={props.maximumWordCount} onChange={(event) => { props.onMaximumWordCountChange(event.target.value); }} />
                    </div>
                  </label>
                  <label>
                    <UiTooltip label="管情节节奏，不管设定发散。压而不决：加压与过程选择，禁止不可逆定局。">
                      <span>边界节奏</span>
                    </UiTooltip>
                    <select
                      aria-label="边界节奏"
                      value={props.boundaryPace}
                      onChange={(event) => {
                        props.onBoundaryPaceChange(event.target.value as ChapterNarrativeIntent["boundaryPace"])
                      }}
                    >
                      <option value="advance_allowed">可推进（仍贴梗概）</option>
                      <option value="hold_without_resolution">压而不决</option>
                    </select>
                  </label>
                  <label>
                    <UiTooltip label="本章因果描写重心；细调可在对话里说明。">
                      <span>因果焦点</span>
                    </UiTooltip>
                    <select
                      aria-label="因果焦点"
                      value={props.causalityFocus}
                      onChange={(event) => {
                        props.onCausalityFocusChange(event.target.value as ChapterNarrativeIntent["causalityFocus"])
                      }}
                    >
                      <option value="auto">自动</option>
                      <option value="buildup">蓄势</option>
                      <option value="action">行动</option>
                      <option value="payoff">落点</option>
                    </select>
                  </label>
                </div>
              </details>
            </div>
          : null}
        {goals.error !== undefined
          ? <div className="creation-desk-goals-error" role="alert">{goals.error}</div>
          : null}
        {pendingQuestion || discussStatusLabel === undefined || footerCollapse === "minimal"
          ? null
          : <p className="creation-desk-discuss-status" data-testid="creation-desk-discuss-status" aria-live="polite">
              {discussStatusLabel}
              <span className="creation-desk-discuss-status-hint">右侧「运行监控」显示正文推演/章节入库状态</span>
            </p>}
        {sceneMode && props.session && interview ? <SetupSceneComposer
          key={JSON.stringify([props.workspaceRootRef, props.projectId, props.session.sessionId, chapterSequence, interview.questionId])}
          session={props.session} fieldLabel={interview.fieldLabel} questionId={interview.questionId}
          workspaceRootRef={props.workspaceRootRef} busy={interviewBusy || props.busy || props.running} onAction={sendInterview}
        /> : null}
        {interview?.mode === "questions" && props.session ? <div className="creation-desk-interview-switch">
          <span>开书访谈 · {interview.fieldLabel}</span>
          <button type="button" disabled={props.running || props.busy || choicesRefreshing || interviewBusy}
            onClick={() => { void sendInterview("先写一幕", { kind: "pause", questionId: interview.questionId,
              sessionId: props.session!.sessionId, chapterSequence }) }}>先写一幕</button>
        </div> : null}
        <CreationDeskComposerInput
          compact={isRail}
          footerCollapse={isRail ? "full" : footerCollapse}
          {...(volumeControl !== undefined && props.session !== undefined ? {
            explicitSubmit: { label: volumeControl.label, allowEmpty: true,
              // 发想法即进向导：输入框里有作者原话时按普通发言发送，让向导在当前阶段接住它；
              // 只有输入框为空时才用卷阶段按钮自己的 preciseAction。
              run: (message: string) => message.trim().length > 0
                ? sendMessage(message)
                : sendMessage(volumeControl.label, {
                  preciseAction: volumeControl.action, chapterSequence: props.session!.chapterSequence,
                }) },
          } : {})}
          projectId={props.projectId}
          workspaceRootRef={props.workspaceRootRef}
          sessionId={props.session?.sessionId}
          inputRef={composerInputRef}
          busy={props.busy || (interview?.mode === "questions" && interviewBusy)}
          waitingForAnswer={pendingQuestionId !== undefined}
          running={props.running}
          showStop={showStop}
          replyFinalizing={replyFinalizing}
          advancedMenuOpen={advancedMenuOpen}
          advancedMenuRef={advancedMenuRef}
          modelProfiles={props.modelProfiles}
          activeModelProfileId={props.activeModelProfileId}
          onActiveModelIdChange={props.onActiveModelIdChange}
          onReasoningEffortChange={props.onReasoningEffortChange}
          confirmationMode={confirmationMode}
          onConfirmationModeChange={(mode) => {
            setConfirmationMode(mode)
            persistDiscussConfirmationMode(mode)
          }}
          todos={visibleTodos}
          todoOpen={todoOpen}
          todoMenuRef={todoMenuRef}
          onToggleTodoMenu={() => { setTodoOpen((open) => !open); }}
          onCloseTodoMenu={() => { setTodoOpen(false); }}
          onToggleAdvancedMenu={() => { setAdvancedMenuOpen((open) => !open); }}
          onCloseAdvancedMenu={() => { setAdvancedMenuOpen(false); }}
          noProgressGuard={noProgressGuard}
          onNoProgressGuardChange={(next) => {
            const clamped = {
              enabled: next.enabled,
              limit: clampNoProgressGuardLimit(next.limit),
            }
            setNoProgressGuard(clamped)
            persistNoProgressGuardPrefs(clamped)
          }}
          onSend={interview?.mode === "questions"
            ? (message) => sendMessage(message, { setupAnswerTo: interview.questionId })
            : sendMessage}
          onStartTurn={props.onStartTurn}
          chapterWorkflowEnabled={props.chapterWorkflowEnabled === true}
          {...(props.tokenMetrics === undefined ? {} : { tokenMetrics: props.tokenMetrics })}
          {...(props.draftRestore === undefined ? {} : { draftRestore: props.draftRestore })}
          {...(props.onStop === undefined ? {} : { onStop: props.onStop })}
        />
      </footer>
    </div>
  </div></SynopsisChoiceComposerProvider>
}

type ComposerInputProps = Readonly<{
  compact?: boolean
  footerCollapse?: CreationDeskFooterCollapse
  projectId: string | undefined
  workspaceRootRef: string | undefined
  sessionId: string | undefined
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  busy: boolean
  waitingForAnswer: boolean
  running: boolean
  showStop: boolean
  replyFinalizing: boolean
  tokenMetrics?: Props["tokenMetrics"]
  draftRestore?: Props["draftRestore"]
  advancedMenuOpen: boolean
  advancedMenuRef: React.RefObject<HTMLDivElement | null>
  modelProfiles: ModelQuickSelectProps["modelProfiles"]
  activeModelProfileId: string
  onActiveModelIdChange(modelId: string): void
  onReasoningEffortChange(effort: ReasoningEffort): void
  confirmationMode: DiscussConfirmationMode
  onConfirmationModeChange(mode: DiscussConfirmationMode): void
  todos: readonly SynopsisConversationTodo[]
  todoOpen: boolean
  todoMenuRef: React.RefObject<HTMLDivElement | null>
  onToggleTodoMenu(): void
  onCloseTodoMenu(): void
  onToggleAdvancedMenu(): void
  onCloseAdvancedMenu(): void
  noProgressGuard: NoProgressGuardPrefs
  onNoProgressGuardChange(next: NoProgressGuardPrefs): void
  onSend(message: string): Promise<void>
  explicitSubmit?: Readonly<{ label: string; allowEmpty?: boolean; run(message: string): Promise<void> }>
  onStop?(): Promise<void>
  onStartTurn(): void
  chapterWorkflowEnabled?: boolean
}>

/** Subscribe to draft text here so keystrokes do not re-render the markdown message thread. */
function CreationDeskComposerInput(props: ComposerInputProps): React.JSX.Element {
  const mobile = useMobileViewport()
  const { composer, draft } = useChoiceDraft()
  const [ideaPromptIndex, setIdeaPromptIndex] = useState(0)
  const [catalogModels, setCatalogModels] = useState<readonly string[]>([])
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "ready" | "error">("idle")
  const [contextUsageOpen, setContextUsageOpen] = useState(false)
  const loadedCatalogSigRef = useRef("")
  const appliedDraftRestoreRef = useRef<Props["draftRestore"]>(undefined)
  const isMinimal = props.footerCollapse === "minimal"
  const hideChrome = props.compact === true || isMinimal

  useLayoutEffect(() => {
    const input = props.inputRef.current
    if (input === null) return
    const nativeSizing = CSS.supports("field-sizing", "content")
    let frame = 0
    const scheduleFit = (): void => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (!nativeSizing) {
          // Older WebViews need a measurement pass to shrink as well as grow.
          const scrollTop = input.scrollTop
          input.style.height = "0px"
          if (input.value.length > 0) input.style.height = `${String(input.scrollHeight)}px`
          input.scrollTop = scrollTop
        }
        // The browser scrolls to the caret, which can still be in the floating button's area.
        // At the end of an active edit, scroll through the reserved bottom padding too.
        if (hideChrome && document.activeElement === input && input.selectionStart === input.value.length) {
          input.scrollTop = input.scrollHeight - input.clientHeight
        }
        width = input.offsetWidth
        height = input.offsetHeight
      })
    }
    let width = input.offsetWidth
    let height = input.offsetHeight
    scheduleFit()
    const observer = new ResizeObserver(() => {
      if (input.offsetWidth !== width || input.offsetHeight !== height) scheduleFit()
    })
    observer.observe(input)
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [draft, hideChrome, props.inputRef, props.waitingForAnswer])

  useEffect(() => {
    if (bookIdeaPrompts.length < 2) return
    const timer = window.setInterval(() => {
      setIdeaPromptIndex((index) => (index + 1) % bookIdeaPrompts.length)
    }, 4_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (props.draftRestore === undefined || props.draftRestore === appliedDraftRestoreRef.current) return
    appliedDraftRestoreRef.current = props.draftRestore
    composer.reset(typeof props.draftRestore.text === "string" ? props.draftRestore.text : "")
  }, [props.draftRestore, composer])

  const activeProfile = props.modelProfiles.find((profile) => profile.id === props.activeModelProfileId)
    ?? props.modelProfiles[0]

  useEffect(() => {
    if (props.compact === true) return
    if (activeProfile === undefined) {
      loadedCatalogSigRef.current = ""
      setCatalogModels([])
      setCatalogStatus("idle")
      return
    }
    const currentModel = (activeProfile.model ?? "").trim()
    if (!isOfficialDeepSeekEndpoint(activeProfile.baseUrl ?? "")) {
      loadedCatalogSigRef.current = ""
      setCatalogModels(currentModel.length === 0 ? [] : [currentModel])
      setCatalogStatus("ready")
      return
    }
    if ((!activeProfile.hasApiKey && (activeProfile.apiKey ?? "").trim().length === 0) || !hasValidBaseUrl(activeProfile.baseUrl ?? "")) {
      loadedCatalogSigRef.current = ""
      setCatalogModels(currentModel.length === 0 ? [] : [currentModel])
      setCatalogStatus("idle")
      return
    }
    const signature = `${activeProfile.id}\u0000${catalogSignature({
      id: activeProfile.id,
      name: activeProfile.name,
      baseUrl: activeProfile.baseUrl,
      model: activeProfile.model,
      credentialRef: activeProfile.credentialRef,
      apiProtocol: "openai_chat_completions",
      contextWindowTokens: 1,
      maxOutputTokens: 1,
      apiKey: activeProfile.apiKey,
      hasApiKey: activeProfile.hasApiKey,
      thinkingModeEnabled: true,
      reasoningEffort: activeProfile.reasoningEffort,
      jsonModeEnabled: false,
      disableResponseStorage: true,
      serviceTier: "auto",
    })}`
    if (signature === loadedCatalogSigRef.current) return
    let cancelled = false
    setCatalogStatus("loading")
    const timeout = window.setTimeout(() => {
      void listModelCatalog({
        apiProtocol: activeProfile.apiProtocol,
        baseUrl: (activeProfile.baseUrl ?? "").trim(),
        credentialRef: activeProfile.credentialRef,
        apiKey: (activeProfile.apiKey ?? "").trim(),
      }).then((result) => {
        if (cancelled) return
        const ids = result.models.map((model) => model.id)
        setCatalogModels(currentModel.length > 0 && !ids.includes(currentModel) ? [currentModel, ...ids] : ids)
        setCatalogStatus("ready")
        loadedCatalogSigRef.current = signature
      }).catch(() => {
        if (cancelled) return
        setCatalogModels(currentModel.length === 0 ? [] : [currentModel])
        setCatalogStatus("error")
        loadedCatalogSigRef.current = signature
      })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [activeProfile, props.compact])

  const stopButton = <button
    type="button"
    className="creation-desk-stop"
    data-testid="creation-desk-stop"
    title="讨论仍在进行，停止将丢弃本轮未完成回复"
    disabled={props.onStop === undefined}
    onClick={() => { void props.onStop?.() }}
  >
    <Square size={15} aria-hidden="true" />停止
  </button>
  const submit = async (): Promise<void> => {
    const message = (draft ?? "").trim()
    if (message.length === 0 || props.busy || props.running) return
    composer.reset()
    await props.onSend(message)
  }

  const modelOptions = (() => {
    const current = activeProfile?.model.trim() ?? ""
    if (catalogModels.length === 0) return current.length === 0 ? [] : [current]
    if (current.length > 0 && !catalogModels.includes(current)) return [current, ...catalogModels]
    return catalogModels
  })()

  const modelControls = <div className="creation-desk-model-quick" data-testid="creation-desk-model-quick">
        <label><span>模型</span>
          <select aria-label="选择模型" value={activeProfile?.model ?? ""}
            disabled={activeProfile === undefined || (modelOptions.length === 0 && catalogStatus === "loading")}
            onChange={(event) => { props.onActiveModelIdChange(event.target.value) }}>
            {modelOptions.length === 0 ? <option value="">{catalogStatus === "loading" ? "正在获取模型…" : catalogStatus === "error" ? "获取失败" : "暂无可用模型"}</option>
              : modelOptions.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
        <label><span>效果</span>
          <select aria-label="模型效果" value={activeProfile?.reasoningEffort ?? "medium"} disabled={activeProfile === undefined}
            onChange={(event) => { props.onReasoningEffortChange(event.target.value as ReasoningEffort) }}>
            {[["none", "无"], ["minimal", "最小"], ["low", "低"], ["medium", "中"], ["high", "高"], ["xhigh", "极高"], ["max", "最大"]].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label><span>确认模式</span>
          <select aria-label="确认模式" data-testid="creation-desk-confirmation-mode" value={props.confirmationMode}
            title={DISCUSS_CONFIRMATION_MODE_OPTIONS.find((option) => option.value === props.confirmationMode)?.hint}
            onChange={(event) => {
              const mode = event.target.value
              if (isDiscussConfirmationMode(mode)) props.onConfirmationModeChange(mode)
            }}>
            {DISCUSS_CONFIRMATION_MODE_OPTIONS.map((option) => <option key={option.value} value={option.value} title={option.hint}>{option.label}</option>)}
          </select>
        </label>
      </div>
  const advancedContent = <div className="creation-desk-advanced-panel" role={mobile ? undefined : "menu"} data-testid="creation-desk-advanced-menu">
    {mobile ? modelControls : null}
    <div
      className="creation-desk-no-progress-guard"
      data-testid="creation-desk-no-progress-guard"
      onClick={(event) => { event.stopPropagation() }}
      onKeyDown={(event) => { event.stopPropagation() }}
    >
      <label className="creation-desk-no-progress-guard-toggle">
        <input
          type="checkbox"
          checked={props.noProgressGuard.enabled}
          aria-label="空转停跑保护"
          data-testid="creation-desk-no-progress-guard-enabled"
          onChange={(event) => {
            props.onNoProgressGuardChange({
              enabled: event.target.checked,
              limit: props.noProgressGuard.limit,
            })
          }}
        />
        <span>空转停跑保护</span>
      </label>
      <label className="creation-desk-no-progress-guard-limit">
        <span>连续空转次数</span>
        <input
          type="number"
          min={1}
          max={30}
          step={1}
          value={props.noProgressGuard.limit}
          disabled={!props.noProgressGuard.enabled}
          aria-label="连续空转次数"
          data-testid="creation-desk-no-progress-guard-limit"
          onChange={(event) => {
            const next = Number(event.target.value)
            props.onNoProgressGuardChange({
              enabled: props.noProgressGuard.enabled,
              limit: clampNoProgressGuardLimit(Number.isFinite(next) ? next : props.noProgressGuard.limit),
            })
          }}
        />
      </label>
      <p className="creation-desk-advanced-hint">
        此设置用于批量和阶段流程。普通创作对话达到调用阈值时，Agent 会在自行发起的下一次请求中收到进度和资源复核提醒。
      </p>
    </div>
    <p className="creation-desk-advanced-hint">先补齐剧情梗概与细纲，再开始正文</p>
    {props.chapterWorkflowEnabled !== true
      ? <p className="creation-desk-advanced-hint" data-testid="creation-desk-start-turn-disabled">正文推演工具已在项目设置中关闭；讨论 Agent 可用 chapterDraftProposal 写草稿</p>
      : <button type="button" role={mobile ? undefined : "menuitem"} className="creation-desk-start-turn" data-testid="creation-desk-start-turn"
          disabled={props.running || props.busy} onClick={() => { props.onCloseAdvancedMenu(); props.onStartTurn() }}>
          <span><Play size={15} aria-hidden="true" />{props.running ? "正文推演工具运行中" : "调用正文推演工具"}</span><small>根据当前梗概生成新草稿</small>
        </button>}
  </div>

  if (props.waitingForAnswer) {
    return <div className="creation-desk-answer-status">
      <span role="status" data-testid="creation-desk-discuss-status">等待你回答</span>
      {stopButton}
    </div>
  }

  return <div className={`creation-desk-composer${props.compact === true ? " is-compact" : ""}${isMinimal ? " is-minimal" : ""}`}>
    {hideChrome
      ? null
      : <div className="creation-desk-token-metrics-wrap">
          <div className="creation-desk-token-metrics" data-testid="creation-desk-token-metrics">
            <span>KV <strong>{formatDeskKv(props.tokenMetrics?.kvRate)}</strong></span>
            <span>Token <strong>{formatDeskTokens(props.tokenMetrics?.totalTokens)}</strong></span>
            <button
              type="button"
              className="creation-desk-context-usage-trigger"
              data-context-usage-trigger=""
              data-testid="creation-desk-context-usage-trigger"
              aria-expanded={contextUsageOpen}
              title="查看上下文分类占用"
              onClick={() => { setContextUsageOpen((open) => !open) }}
            >
              上下文 <strong>{formatDeskContext(props.tokenMetrics?.currentContextTokens, props.tokenMetrics?.contextWindowTokens)}</strong>
            </button>
          </div>
          <ContextUsagePanel
            open={contextUsageOpen}
            projectId={props.projectId}
            workspaceRootRef={props.workspaceRootRef}
            sessionId={props.sessionId}
            refreshToken={props.busy || props.running ? "busy" : `idle:${props.tokenMetrics?.currentContextTokens ?? 0}`}
            {...(props.tokenMetrics?.contextWindowTokens === undefined
              ? {}
              : { contextWindowTokens: props.tokenMetrics.contextWindowTokens })}
            onClose={() => { setContextUsageOpen(false) }}
          />
        </div>}
    <textarea
      ref={props.inputRef}
      wrap="soft"
      value={draft}
      disabled={props.busy || props.running}
      placeholder={bookIdeaPrompts[ideaPromptIndex] ?? bookIdeaPrompts[0]}
      rows={isMinimal ? 1 : props.compact === true ? 2 : 3}
      onChange={(event) => { composer.editDraft(event.target.value, event.target.selectionStart); }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault()
          void submit()
        }
      }}
    />
    <div className="creation-desk-composer-actions">
      {props.explicitSubmit !== undefined && !props.waitingForAnswer && !props.showStop && !props.replyFinalizing && <button
        type="button" className="synopsis-open-file" data-testid="creation-desk-explicit-submit"
        disabled={props.busy || props.running || (!props.explicitSubmit.allowEmpty && !draft?.trim())}
        onClick={() => {
          const message = draft?.trim() ?? ""
          composer.reset()
          void props.explicitSubmit?.run(message)
        }}
      >{props.explicitSubmit.label}</button>}
      {hideChrome || mobile ? null : modelControls}
      {hideChrome
        ? null
        : <div className="creation-desk-todo-menu" ref={props.todoMenuRef}>
            <UiTooltip label="Todo 列表（Claude Code 可视化）">
              <button
                type="button"
                className={`creation-desk-todo-trigger${props.todoOpen ? " open" : ""}`}
                data-testid="creation-desk-todo-trigger"
                aria-label="Todo 列表"
                aria-expanded={props.todoOpen}
                aria-haspopup="dialog"
                onClick={() => { props.onToggleTodoMenu(); }}
              >
                <ListTodo size={15} aria-hidden="true" />
                Todo
                {props.todos.length > 0
                  ? <span className="creation-desk-todo-count">{props.todos.length}</span>
                  : null}
              </button>
            </UiTooltip>
            {props.todoOpen
              ? <CreationDeskTodoPopover
                  todos={props.todos}
                  anchorRef={props.todoMenuRef}
                  onClose={props.onCloseTodoMenu}
                />
              : null}
          </div>}
      {props.showStop
        ? stopButton
        : props.replyFinalizing
          ? <button
              type="button"
              className="creation-desk-send is-finalizing"
              data-testid="creation-desk-finalizing"
              title="可见回复已就绪，正在写入梗概/细纲与消息"
              disabled
            >
              收尾中…
            </button>
          : <button
            type="button"
            className="creation-desk-send"
            data-testid="creation-desk-send"
            disabled={props.busy || props.running || (draft ?? "").trim().length === 0}
            onClick={() => { void submit(); }}
          >
            <Send size={15} aria-hidden="true" />发送
          </button>}
      {hideChrome
        ? null
        : <div className="creation-desk-advanced-menu" ref={props.advancedMenuRef}>
        <UiTooltip label="更多操作">
          <button
            type="button"
            className={`creation-desk-advanced-trigger${props.advancedMenuOpen ? " open" : ""}`}
            data-testid="creation-desk-advanced-trigger"
            aria-label="更多操作"
            aria-expanded={props.advancedMenuOpen}
            aria-haspopup={mobile ? "dialog" : "menu"}
            disabled={props.busy && !props.running}
            onClick={() => { props.onToggleAdvancedMenu(); }}
          >
            <Ellipsis size={16} aria-hidden="true" />
          </button>
        </UiTooltip>
        {props.advancedMenuOpen
          ? mobile
            ? <MobileBottomSheet title="模型与操作" name="composer-options" onClose={props.onCloseAdvancedMenu}>{advancedContent}</MobileBottomSheet>
            : advancedContent
          : null}
      </div>}
    </div>
  </div>
}

function isChapterIngestFailureContent(content: string): boolean {
  return /章节入库失败|图治理执行失败|重试图修订|重试图治|请排查错误后重试/u.test(content)
}

function AuthorQuestionHistory({ args }: { args: string | undefined }): React.JSX.Element | null {
  if (args === undefined) return null
  let parsed: unknown
  try { parsed = JSON.parse(args) } catch { return null }
  const question = synopsisAuthorQuestionSchema.safeParse(parsed)
  if (!question.success) return null
  return <div className="creation-desk-author-question-history">
    <p>{question.data.question}</p>
    {question.data.options.length > 0 && <ol>
      {question.data.options.map((option, index) => <li key={index}>
        <strong>{option.label}</strong>{option.description && <p>{option.description}</p>}
      </li>)}
    </ol>}
  </div>
}

function AuthorQuestionCard({ cardRef, question, onAnswer }: Readonly<{
  cardRef: React.RefObject<HTMLElement | null>
  question: PendingSynopsisAuthorQuestion
  onAnswer(answer: SynopsisAuthorAnswer): Promise<void>
}>): React.JSX.Element {
  const [text, setText] = useState("")
  const [customOpen, setCustomOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()
  const submitted = useRef(false)
  const customInputRef = useRef<HTMLTextAreaElement>(null)
  const hasOptions = question.options.length > 0
  const showCustom = !hasOptions || customOpen
  const displayText = text.trim()
  const titleId = `author-question-${question.questionId}`
  const customId = `${titleId}-custom`
  useEffect(() => {
    if (!customOpen) return
    const input = customInputRef.current
    input?.focus({ preventScroll: true })
    input?.form?.scrollIntoView({ block: "end", inline: "nearest" })
  }, [customOpen])
  const submit = async (answer: SynopsisAuthorAnswer) => {
    if (submitted.current) return
    submitted.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      await onAnswer(answer)
      // Keep controls disabled until the next stream snapshot removes this question.
    } catch (reason) {
      submitted.current = false
      setSubmitting(false)
      setError(reason instanceof Error ? reason.message : "回答未送达，请重试。")
    }
  }
  return <section ref={cardRef} className="creation-desk-author-question" aria-labelledby={titleId} aria-busy={submitting}>
    <p id={titleId} className="creation-desk-author-question-title">{question.question}</p>
    {hasOptions && <div className="creation-desk-author-question-options">
      {question.options.map((option, index) => <button
        type="button" key={index} disabled={submitting}
        onClick={() => { void submit({ kind: "option", optionIndex: index }) }}
      >
        <strong>{option.label}</strong>
        {option.description && <span>{option.description}</span>}
      </button>)}
    </div>}
    <form onSubmit={(event) => {
      event.preventDefault()
      if (showCustom && displayText) void submit({ kind: "custom", text: displayText })
    }}>
      <div id={`${customId}-field`} className="creation-desk-author-question-field" hidden={!showCustom}>
        <label htmlFor={customId}>自定义回答</label>
        <textarea ref={customInputRef} id={customId} rows={2} maxLength={4000} value={text}
          disabled={submitting || !showCustom} onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="creation-desk-author-question-actions">
        {showCustom && <button type="submit" disabled={submitting || !displayText}>{submitting ? "提交中…" : "提交回答"}</button>}
        {hasOptions && <button type="button" disabled={submitting} aria-expanded={showCustom} aria-controls={`${customId}-field`}
          onClick={() => setCustomOpen(open => !open)}>{showCustom ? "收起自填" : "自己填写"}</button>}
        {question.purpose !== "publish_confirmation" && question.purpose !== "focus_confirmation" && <button type="button" disabled={submitting} onClick={() => { void submit({ kind: "skip" }) }}>
          {question.purpose === "follow_up" ? "暂不继续" : "跳过这题"}
        </button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  </section>
}

const tokenCount = new Intl.NumberFormat("zh-CN")
const money = (value: number) => value > 0 && value < 0.000001 ? "<0.000001" : String(Number(value.toFixed(6)))

function TurnUsage({ usage }: { usage: NonNullable<SynopsisConversationMessage["turnUsage"]> }) {
  const [rates, setRates] = useState(["", "", ""])
  const { requests, compressions, inputTokens, outputTokens, cacheHitInputTokens: hit, cacheMissInputTokens: miss, providerUsd, model } = usage
  const classified = hit + miss === inputTokens
  const complete = inputTokens + outputTokens > 0 && !usage.incomplete
  const canEstimate = complete && classified && model !== "mixed" && providerUsd === undefined
  const estimate = canEstimate && rates.every(rate => rate.trim() && Number.isFinite(Number(rate)) && Number(rate) >= 0)
    ? (hit * Number(rates[0]) + miss * Number(rates[1]) + outputTokens * Number(rates[2])) / 1_000_000 : undefined
  return <details className="agent-turn-usage">
    <summary>
      <span>模型请求 {requests} 次</span>{" · "}
      <span>{complete ? "" : "已记录 "}{tokenCount.format(inputTokens + outputTokens)} Token</span>{" · "}
      <span>{providerUsd !== undefined ? `供应商 US$${money(providerUsd)}`
        : estimate !== undefined && Number.isFinite(estimate) ? `估算 ¥${money(estimate)}` : canEstimate ? "按单价估算" : "费用未知"}</span>
    </summary>
    <div>输入 {tokenCount.format(inputTokens)} · 输出 {tokenCount.format(outputTokens)} · 其中压缩请求 {compressions} 次</div>
    <div>缓存命中 {tokenCount.format(hit)} · 未命中 {tokenCount.format(miss)}{!classified && "（部分缓存明细缺失）"}</div>
    <div>{model === "mixed" ? "多个模型 · " : model ? `${model} · ` : ""}按模型回包统计，不含网络重试。{!complete && "部分用量未返回。"}</div>
    {canEstimate && <>
      <div>供应商未返回完整费用。输入单价估算本轮费用（元 / 百万 Token），仅供参考。</div>
      <div className="agent-turn-prices">
        {["命中输入", "未命中输入", "输出"].map((label, index) => <label key={label}>{label}
          <input type="number" inputMode="decimal" min="0" step="any" value={rates[index]} placeholder="单价"
            onChange={event => { const value = event.currentTarget.value; setRates(previous => previous.map((rate, i) => i === index ? value : rate)) }} />
        </label>)}
      </div>
    </>}
  </details>
}

const CreationDeskMessage = memo(function CreationDeskMessage(props: Readonly<{
  message: SynopsisConversationMessage
  workspaceRootRef: string | undefined
  running: boolean
  busy: boolean
  choicesRefreshing: boolean
  isLatestChoiceMessage: boolean
  isLatestAssistant: boolean
  focusSequence: number
  onDirectChoice(message: string, selection: DirectSynopsisChoiceOptions): Promise<void>
  focusLocked: boolean
  chapterWorkflowEnabled?: boolean
  /** Right-rail / background chapter ingest is currently running. */
  chapterIngestActive?: boolean
  novelMajorCategoryRules: readonly string[]
  novelSubcategoryRules: readonly string[]
  proseRules: readonly string[]
  onRefreshChoices(messageId: string): Promise<void>
  onDeleteTurn?: ((messageId: string) => Promise<void>) | undefined
  deleting?: boolean | undefined
  onFocusComposer(): void
  onOpenSettingsLineage?(): void
}>): React.JSX.Element {
  const { message } = props
  const choices = useMemo(() => (
    (message.choices ?? []).filter((choice) => (
      (!props.focusLocked || choice.action !== "set_focus")
      && choice.action !== "start_compose" && choice.action !== "discuss_only"
      && choice.action !== "confirm_discuss_write" && choice.action !== "reject_discuss_write"
      && (choice.action !== "promote_draft_to_body" || choice.chapterSequence === undefined)
      && (props.chapterWorkflowEnabled === true || choice.action !== "start_turn")
    ))
  ), [message.choices, props.chapterWorkflowEnabled, props.focusLocked])
  // 结构化阶段动作只适用于当前焦点章节，切换后不再展示过期动作。
  const directChoices = useMemo(() => (message.choices ?? []).flatMap((choice) => {
    const isWriteConfirmation = choice.action === "confirm_discuss_write" || choice.action === "reject_discuss_write"
    if (!isWriteConfirmation && choice.chapterSequence !== props.focusSequence) return []
    const selection = directSynopsisChoiceOptions(choice)
    return selection === undefined ? [] : [{ choice, selection }]
  }), [message.choices, props.focusSequence])
  const segments = useMemo(() => {
    if (message.role !== "assistant") return []
    return timelineFromMessage({
      ...message,
      reasoningContent: resolveThinkingDisplay(message.reasoningContent),
      thinkingRounds: message.thinkingRounds?.map((round) => ({
        round: round.round,
        text: resolveThinkingDisplay(round.text) ?? "",
      })),
    })
  }, [
    message,
    message.content,
    message.messageId,
    message.reasoningContent,
    message.role,
    message.searching,
    message.thinkingRounds,
    message.toolRuns,
    message.editing,
  ])
  const onRefresh = useCallback((): void => {
    void props.onRefreshChoices(message.messageId)
  }, [message.messageId, props.onRefreshChoices])
  const ingestFailureSuperseded = message.role === "assistant"
    && props.chapterIngestActive === true
    && isChapterIngestFailureContent(message.content)
  return <article className={`creation-desk-message ${message.role}${ingestFailureSuperseded ? " is-superseded" : ""}`}>
    <div className="creation-desk-message-avatar" aria-hidden="true">
      {message.role === "user" ? <UserRound size={16} /> : <Bot size={16} />}
    </div>
    <div className="creation-desk-message-body">
      <header>
        <span>{message.role === "user" ? "你" : "Agent"}</span>
        {props.onDeleteTurn === undefined || message.role === "system" ? null : <button
          type="button"
          className="creation-desk-message-delete"
          title="删除这轮对话（可从底部提示撤销）"
          aria-label={`删除这轮对话（${message.role === "user" ? "你" : "Agent"}）`}
          data-testid="creation-desk-delete-turn"
          disabled={props.deleting === true || props.busy || props.running}
          onClick={() => { void props.onDeleteTurn?.(message.messageId) }}
        >
          <Trash2 size={13} />
        </button>}
      </header>
      {ingestFailureSuperseded
        ? <p className="creation-desk-message-superseded" role="status">
            已从右侧「章节入库」继续重试；以下为历史失败记录，请以右侧进度与最新回复为准。
          </p>
        : null}
      {message.role === "assistant"
        ? <AgentStructuredBody
            segments={segments}
            {...(props.onOpenSettingsLineage === undefined
              ? {}
              : { onOpenSettingsLineage: props.onOpenSettingsLineage })}
          />
        : <p>{message.content}</p>}
      {message.role === "assistant" && message.error !== undefined
        ? <p className="creation-desk-message-error" role="status">{message.error}</p>
        : null}
      {message.role === "assistant" && message.turnUsage && <TurnUsage usage={message.turnUsage} />}
      {message.role === "assistant" && props.isLatestAssistant
        && directChoices.length > 0
        ? <div className="synopsis-conversation-choices" data-testid="creation-desk-direct-choices">
            {directChoices.map(({ choice, selection }) => <button
              key={choice.action}
              type="button"
              className="synopsis-choice"
              disabled={props.busy || props.running || props.choicesRefreshing}
              onClick={() => { void props.onDirectChoice(choice.label, selection) }}>
              {choice.label}
            </button>)}
          </div>
        : null}
      {message.role === "assistant"
        ? <SynopsisChoiceGroup
            key={message.messageId}
            message={message}
            workspaceRootRef={props.workspaceRootRef}
            choices={choices}
            disabled={props.running || props.busy || props.choicesRefreshing}
            refreshing={props.choicesRefreshing}
            latest={props.isLatestChoiceMessage}
            novelMajorCategoryRules={props.novelMajorCategoryRules}
            novelSubcategoryRules={props.novelSubcategoryRules}
            proseRules={props.proseRules}
            onRefresh={onRefresh}
            onFocusComposer={props.onFocusComposer}
          />
        : null}
    </div>
  </article>
})

function useRetryCountdown(retryAtMs: number | undefined): string | undefined {
  const [, setNow] = useState(0)
  useEffect(() => {
    if (retryAtMs === undefined || retryAtMs <= Date.now()) return
    const timer = window.setInterval(() => {
      const now = Date.now()
      setNow(now)
      if (now >= retryAtMs) window.clearInterval(timer)
    }, 250)
    return () => window.clearInterval(timer)
  }, [retryAtMs])
  if (retryAtMs === undefined) return undefined
  const seconds = Math.ceil((retryAtMs - Date.now()) / 1000)
  if (seconds <= 0) return undefined
  return seconds >= 60 ? `${String(Math.floor(seconds / 60))}分${String(seconds % 60).padStart(2, "0")}秒` : `${String(seconds)}秒`
}

const PROCESS_SEGMENT_KINDS = new Set(["thinking", "searching", "running", "editing"])

/** Closed by default; mount heavy children only after the user opens the panel. */
function LazyOpenDetails(props: Readonly<{
  className?: string
  testId?: string
  summary: ReactNode
  children: ReactNode
  defaultOpen?: boolean
}>): React.JSX.Element {
  const [open, setOpen] = useState(props.defaultOpen === true)
  return <details
    className={props.className}
    data-testid={props.testId}
    open={open}
    onToggle={(event) => { setOpen(event.currentTarget.open) }}
  >
    <summary>{props.summary}</summary>
    {open ? props.children : null}
  </details>
}

const AgentStructuredBody = memo(function AgentStructuredBody({
  segments,
  streaming = false,
  discussPhase = "idle",
  compacting = false,
  chapterIngest,
  networkRetry,
  onOpenSettingsLineage,
}: Readonly<{
  segments: readonly AgentTimelineSegment[]
  streaming?: boolean
  discussPhase?: DiscussBusyPhase
  compacting?: boolean
  chapterIngest?: ChapterIngestActivity | undefined
  networkRetry?: SynopsisConversationStreamSnapshot["networkRetry"]
  onOpenSettingsLineage?(): void
}>): React.JSX.Element {
  const processSegments = segments.filter((segment) => PROCESS_SEGMENT_KINDS.has(segment.kind))
  const outputSegments = segments.filter((segment) => !PROCESS_SEGMENT_KINDS.has(segment.kind))
  const lastThinkingIndex = (() => {
    let index = -1
    for (let i = 0; i < processSegments.length; i += 1) {
      if (processSegments[i]?.kind === "thinking") index = i
    }
    return index
  })()
  const processSummary = summarizeAgentProcess(processSegments, { compacting, chapterIngest })
  const retryCountdown = useRetryCountdown(networkRetry?.phase === "waiting" ? networkRetry.retryAtMs : undefined)
  const backgroundActive = compacting || chapterIngest !== undefined
  const thinkingLive = streaming && discussPhase === "generating" && !backgroundActive
  const processActive = processSummary.active || backgroundActive || thinkingLive
  const showProcessPanel = processSegments.length > 0 || processActive || networkRetry !== undefined
  const showThinkingPlaceholder = thinkingLive && lastThinkingIndex < 0
  const waitingForReply = streaming && discussPhase === "generating"
  const replyWaitLabel = backgroundActive && segments.length === 0
    ? "后台任务进行中；正式回复稍后给出…"
    : lastThinkingIndex >= 0 ? "正在整理正式回复…" : "正在生成正式回复…"
  return <div className="agent-structured-body">
    {showProcessPanel
      ? <LazyOpenDetails
          className={`agent-stream-activity${processActive && streaming ? " is-live" : ""}`}
          testId="agent-stream-activity"
          summary={<>
            <ChevronRight size={14} aria-hidden="true" />
            <span className="agent-stream-activity-title">思考与工具</span>
            {compacting ? <span className="agent-stream-activity-meta" role="status" data-testid="context-compaction-status">上下文压缩中</span> : null}
            {networkRetry === undefined ? null : <span className="agent-stream-activity-meta" role="status" data-testid="network-retry-status">
              {networkRetry.phase === "exhausted"
                ? `网络重试已达上限 ${String(networkRetry.retryCount)}/${String(networkRetry.maxRetries)}`
                : `网络重试 ${String(networkRetry.retryCount)}/${String(networkRetry.maxRetries)}${retryCountdown === undefined ? " · 正在等待响应" : ` · ${retryCountdown}后重试`}`}
            </span>}
            {processSummary.meta.length > 0
              ? <span className="agent-stream-activity-meta">{processSummary.meta}</span>
              : null}
            {streaming
              ? <em>{processActive ? "进行中" : "完成"}</em>
              : processSummary.stepCount > 0
                ? <span className="agent-stream-count">{processSummary.stepCount} 条活动</span>
                : null}
          </>}
        >
          <div className="agent-stream-activity-body">
            {processSegments.map((segment, index) => renderAgentProcessSegment({
              segment,
              index,
              streaming,
              lastThinkingIndex: thinkingLive ? lastThinkingIndex : -1,
              ...(onOpenSettingsLineage === undefined ? {} : { onOpenSettingsLineage }),
            }))}
            {showThinkingPlaceholder
              ? <div className="agent-stream-block thinking muted"><span>thinking</span><p className="creation-desk-pending">深度思考中…</p></div>
              : null}
            {renderBackgroundActivityBlocks({ compacting, chapterIngest })}
          </div>
        </LazyOpenDetails>
      : null}
    {outputSegments.map((segment, index) => {
      if (segment.kind === "resulting") {
        const noun = segment.active ? "resulting" : "resulted"
        const present = segment.fields.filter((field) => field.present)
        return <details
          key={`resulting-${String(index)}`}
          className={`agent-stream-block resulting${segment.active ? " is-live" : ""}`}
        >
          <summary>
            <ChevronRight size={14} aria-hidden="true" />
            {segment.active
              ? <Loader2 size={13} aria-hidden="true" className="agent-stream-spinner" />
              : <FileText size={13} aria-hidden="true" />}
            {noun}
            <span className="agent-stream-count">{formatDiscussReceivedChars(segment.receivedChars)}</span>
            {streaming ? <em>{segment.active ? "生成中" : "已收齐"}</em> : null}
          </summary>
          {present.length === 0
            ? <p className="agent-stream-resulting-empty">回复正文之后的结构化字段仍在输出（梗概、细纲、描写等），字数会继续增加。</p>
            : <ul>
                {present.map((field) => <li key={field.id}>
                  <strong>{field.label}</strong>
                  <small>{segment.active ? "已出现，仍可能继续变长" : "已收齐"}</small>
                </li>)}
              </ul>}
        </details>
      }
      if (segment.kind !== "final") return null
      const finalHeader = discussFinalOutputHeader(discussPhase, streaming)
      return <div
        key={`final-${String(index)}`}
        className={`agent-stream-block final${streaming && discussPhase !== "idle" ? " is-live" : ""}`}
      >
        <header>{finalHeader}</header>
        <p>{segment.content}</p>
        {streaming && discussPhase === "previewing"
          ? <p className="creation-desk-pending creation-desk-preview-note">预览来自流式解析，本轮尚未结束</p>
          : null}
        {streaming && discussPhase === "finalizing"
          ? <p className="creation-desk-pending creation-desk-preview-note">正在写入工作区与对话记录…</p>
          : null}
      </div>
    })}
    {waitingForReply ? <p className="creation-desk-pending">{replyWaitLabel}</p> : null}
  </div>
})

function summarizeAgentProcess(
  segments: readonly AgentTimelineSegment[],
  extras?: Readonly<{ compacting?: boolean; chapterIngest?: ChapterIngestActivity | undefined }>,
): Readonly<{
  meta: string
  stepCount: number
  active: boolean
}> {
  let thinking = 0
  let searches = 0
  let runs = 0
  let edits = 0
  let active = false
  for (const segment of segments) {
    if (segment.kind === "thinking") {
      thinking += 1
      continue
    }
    if (segment.kind === "searching") {
      searches += segment.items.length
      active ||= segment.items.some((item) => item.status === "running")
      continue
    }
    if (segment.kind === "running") {
      runs += segment.items.length
      active ||= segment.items.some((item) => item.status === "running")
      continue
    }
    if (segment.kind === "editing") {
      edits += segment.items.length
      active ||= segment.items.some((item) => item.status === "running")
    }
  }
  const parts: string[] = []
  if (thinking > 0) parts.push(thinking === 1 ? "thinking" : `thinking ${String(thinking)}`)
  if (runs > 0) parts.push(`run ${String(runs)}`)
  if (searches > 0) parts.push(`searched ${String(searches)}`)
  if (edits > 0) parts.push(`edited ${String(edits)}`)
  if (extras?.compacting === true) parts.push("compression")
  if (extras?.chapterIngest !== undefined) parts.push("chapter_ingest")
  return {
    meta: parts.join(" · "),
    stepCount: thinking + searches + runs + edits
      + Number(extras?.compacting === true)
      + Number(extras?.chapterIngest !== undefined),
    active,
  }
}

function renderBackgroundActivityBlocks(input: Readonly<{
  compacting: boolean
  chapterIngest: ChapterIngestActivity | undefined
}>): React.JSX.Element | null {
  const { compacting, chapterIngest } = input
  if (!compacting && chapterIngest === undefined) return null
  return <>
    {compacting
      ? <div
          className="agent-stream-block running is-live"
          data-testid="agent-stream-compression"
        >
          <span className="agent-stream-background-label">
            <Loader2 size={13} aria-hidden="true" className="agent-stream-spinner" />
            compression
          </span>
          <p className="creation-desk-pending">上下文压缩中</p>
        </div>
      : null}
    {chapterIngest === undefined
      ? null
      : <div
          className="agent-stream-block running is-live"
          data-testid="agent-stream-chapter-ingest"
        >
          <span className="agent-stream-background-label">
            <Loader2 size={13} aria-hidden="true" className="agent-stream-spinner" />
            chapter_ingest
          </span>
          <p className="creation-desk-pending">{formatChapterIngestDetail(chapterIngest)}</p>
        </div>}
  </>
}

function renderAgentProcessSegment(input: Readonly<{
  segment: AgentTimelineSegment
  index: number
  streaming: boolean
  lastThinkingIndex: number
  onOpenSettingsLineage?(): void
}>): React.JSX.Element | null {
  const { segment, index, streaming, lastThinkingIndex, onOpenSettingsLineage } = input
  if (segment.kind === "thinking") {
    const live = truncateThinkingForLiveRender(segment.text, streaming && index === lastThinkingIndex)
    return <LazyOpenDetails
      key={`thinking-${String(segment.round)}-${String(index)}`}
      className="agent-stream-block thinking"
      summary={<>
        <ChevronRight size={14} aria-hidden="true" />
        thinking
        {streaming && index === lastThinkingIndex ? <em>流式</em> : null}
        {live.truncated ? <span className="agent-stream-count">仅保留尾部</span> : null}
      </>}
    >
      {live.truncated
        ? <ThinkingTailPreviewNote fullText={segment.text} />
        : null}
      <CachedMarkdown className="agent-stream-thinking-markdown" text={live.text} />
    </LazyOpenDetails>
  }
  if (segment.kind === "searching") {
    const active = segment.items.some((item) => item.status === "running")
    const noun = streaming && active ? "searching" : "searched"
    return <details
      key={`searching-${String(segment.round)}-${String(index)}`}
      className="agent-stream-block searching"
    >
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <Globe size={13} aria-hidden="true" />
        {noun}
        <span className="agent-stream-count">{segment.items.length}</span>
        {streaming ? <em>{active ? "查询中" : "完成"}</em> : null}
      </summary>
      <ul>
        {segment.items.map((item) => <li key={`${String(item.round ?? "x")}:${item.query}`}>
          <strong>{item.query}</strong>
          {item.asOfChapterSequence !== undefined && item.temporalRole === "as_of"
            ? onOpenSettingsLineage === undefined
              ? <span className="settings-as-of-chip">按第 {item.asOfChapterSequence} 章视角（非当前设定全文）</span>
              : <button
                  type="button"
                  className="settings-as-of-chip settings-as-of-chip-button"
                  onClick={onOpenSettingsLineage}
                >
                  按第 {item.asOfChapterSequence} 章视角（非当前设定全文）
                </button>
            : null}
          <small>{item.status === "running" ? "查询中" : item.status === "failed" ? "失败" : "完成"}</small>
          {item.resultSummary === undefined ? null : <pre>{item.resultSummary}</pre>}
        </li>)}
      </ul>
    </details>
  }
  if (segment.kind === "running") {
    const active = segment.items.some((item) => item.status === "running")
    const noun = formatSynopsisRunningSegmentLabel(segment.items, { streaming })
    return <details
      key={`running-${String(segment.round)}-${String(index)}`}
      className="agent-stream-block running"
    >
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <Terminal size={13} aria-hidden="true" />
        {noun}
        <span className="agent-stream-count">{segment.items.length}</span>
        {streaming ? <em>{active ? "执行中" : "完成"}</em> : null}
      </summary>
      <ul className="agent-stream-run-list">
        {segment.items.map((item) => {
          const detail = compositionToolLabel(item.name)
          if (detail) return <li key={item.runId} className="agent-stream-run-item">
            <details><summary>{detail} · {item.resultSummary ?? formatSynopsisToolRunStatus(item)}</summary>
              <pre className="agent-stream-run-output">{item.arguments}</pre>
            </details>
          </li>
          const call = formatSynopsisToolRunCall(item)
          return <li key={item.runId} className="agent-stream-run-item">
            <div className="agent-stream-run-meta">
              <code className="agent-stream-run-call" title={call}>{call}</code>
              <small>{formatSynopsisToolRunStatus(item)}</small>
            </div>
            {item.name === "ask_question" && item.status !== "running" && <AuthorQuestionHistory args={item.arguments} />}
            {item.resultSummary === undefined
              ? null
              : <pre className="agent-stream-run-output">{item.resultSummary}</pre>}
          </li>
        })}
      </ul>
    </details>
  }
  if (segment.kind === "editing") {
    const active = segment.items.some((item) => item.status === "running")
    const noun = streaming && active ? "editing" : "edited"
    return <details
      key={`editing-${String(index)}`}
      className="agent-stream-block editing"
    >
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <FileText size={13} aria-hidden="true" />
        {noun}
        <span className="agent-stream-count">{segment.items.length}</span>
        {streaming ? <em>{active ? "写入中" : "已写入"}</em> : null}
      </summary>
      <ul>
        {segment.items.map((item) => <li key={item.path}>
          <strong>{item.path}</strong>
          <small>{item.status === "running"
            ? "写入中"
            : item.status === "failed"
              ? "未落盘"
              : "已写入"}</small>
          {item.summary === undefined ? null : <pre>{item.summary}</pre>}
          {item.opsAttempted === undefined
            ? null
            : <small>{`${String(item.opsApplied ?? 0)}/${String(item.opsAttempted)} 处`}</small>}
        </li>)}
      </ul>
    </details>
  }
  return null
}

function buildLiveTimeline(
  stream: SynopsisConversationStreamSnapshot | undefined,
  contentPreview: string | undefined,
  discussPhase: DiscussBusyPhase,
): AgentTimelineSegment[] {
  if (stream === undefined) return []
  const thinkingRounds = stream.thinkingRounds
    .map((round) => ({
      round: round.round,
      text: resolveThinkingDisplay(round.text) ?? "",
    }))
    .filter((round) => round.text.trim().length > 0)
  const liveThinking = resolveThinkingDisplay(stream.thinking)
  const segments = toAgentTimeline({
    thinking: liveThinking,
    thinkingRounds: thinkingRounds.length > 0
      ? thinkingRounds
      : liveThinking === undefined
        ? undefined
        : [{ round: Math.max(1, stream.thinkingRounds.at(-1)?.round ?? 1), text: liveThinking }],
    searching: stream.searching,
    toolRuns: stream.toolRuns,
    editing: stream.editing,
    content: contentPreview,
  })
  const progress = inspectDiscussStreamPayload(stream.content)
  const showResulting = discussPhase !== "idle" && (
    progress.receivedChars > 0
    || discussPhase === "previewing"
    || discussPhase === "finalizing"
  )
  if (showResulting) {
    segments.push({
      kind: "resulting",
      active: discussPhase === "generating" || discussPhase === "previewing",
      receivedChars: progress.receivedChars,
      fields: progress.fields,
    })
  }
  return segments
}

function resolveDiscussTodos(
  stream: SynopsisConversationStreamSnapshot | undefined,
  messages: readonly SynopsisConversationMessage[],
): readonly SynopsisConversationTodo[] {
  if (stream !== undefined && stream.todos.length > 0) return stream.todos
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    if (message.todos !== undefined && message.todos.length > 0) return message.todos
  }
  return []
}

function ThinkingTailPreviewNote(props: Readonly<{ fullText: string }>): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return <>
    <div className="creation-desk-thinking-tail-note">
      <span className="creation-desk-pending">长思考仅渲染尾部，展开后仍只保留最近片段。</span>
      <button
        type="button"
        className="creation-desk-preview-note-action"
        data-testid="creation-desk-thinking-view-all"
        onClick={() => { setOpen(true) }}
      >
        查看全部
      </button>
    </div>
    {open
      ? <div
          className="dialog-backdrop"
          role="presentation"
          data-testid="creation-desk-thinking-full-dialog"
          onClick={() => { setOpen(false) }}
        >
          <section
            className="work-name-prompt-dialog creation-desk-thinking-full-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="creation-desk-thinking-full-title"
            onClick={(event) => { event.stopPropagation() }}
          >
            <header>
              <div>
                <strong id="creation-desk-thinking-full-title">完整思考</strong>
                <small>弹窗内显示全文；列表里仍只渲染尾部以保持输入流畅</small>
              </div>
              <button type="button" aria-label="关闭" onClick={() => { setOpen(false) }}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div className="creation-desk-thinking-full-dialog-body">
              <CachedMarkdown className="agent-stream-thinking-markdown" text={props.fullText} />
            </div>
            <footer>
              <button type="button" className="dialog-primary-command" onClick={() => { setOpen(false) }}>关闭</button>
            </footer>
          </section>
        </div>
      : null}
  </>
}

function ProceedStageBar(props: Readonly<{
  activeStage?: DiscussProceedStage
  activeStatus?: "waiting" | "running" | "done"
  reviewingDraft?: boolean
}>): React.JSX.Element {
  const activeDisplay = props.reviewingDraft ? "compose_discuss"
    : props.activeStage === undefined ? undefined : displayStageForProceedStage(props.activeStage)
  const activeIndex = activeDisplay === undefined
    ? -1
    : PROCEED_DISPLAY_STAGE_ORDER.indexOf(activeDisplay)
  return (
    <ol
      className={`creation-desk-proceed-stages readonly`}
      data-testid="creation-desk-proceed-stages"
      aria-label="当前推进阶段"
    >
      {PROCEED_DISPLAY_STAGE_ORDER.map((stage, index) => {
        const isActive = activeDisplay === stage
        const isDone = activeIndex >= 0 && index < activeIndex
        const status = isActive ? (props.reviewingDraft ? "running" : props.activeStatus ?? "running") : undefined
        const stateClass = isActive
          ? ` is-active status-${status ?? "running"}`
          : isDone
            ? " is-done"
            : " is-todo"
        const label = PROCEED_DISPLAY_STAGE_LABELS[stage]
        const statusLabel = props.reviewingDraft && isActive ? "文风审核中"
          : status === "waiting" ? "待确认"
          : status === "running" ? "进行中"
          : status === "done" || isDone ? "完成"
          : "未开始"
        const content = <>
          <span className="creation-desk-proceed-stage-label">{label}</span>
          <span className="creation-desk-proceed-stage-gate">{statusLabel}</span>
        </>
        return (
          <li key={stage} className={`creation-desk-proceed-step${stateClass}`}>
            {index > 0 ? <span className="creation-desk-proceed-connector" aria-hidden="true" /> : null}
            <span
              className="creation-desk-proceed-stage"
              data-testid={`creation-desk-proceed-stage-${stage}`}
              aria-current={isActive ? "step" : undefined}
              title={`${label} · ${statusLabel}`}
            >
              {content}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function resolveThinkingDisplay(thinking: string | undefined): string | undefined {
  const text = normalizeThinkingDisplayText(thinking)
  const normalized = text?.trim().replace(/\s+/gu, " ")
  if (normalized === "Pure-text compose response Protocol tags are parsed by the host before persistence."
    || normalized === "Native request_read tool requested additional evidence. The host will execute the requested reads before the next phase turn.") {
    return undefined
  }
  return text
}

/** Keep in sync with common/backend/.../synopsis-thinking-text.ts */
function normalizeThinkingDisplayText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (!trimmed.startsWith("{")) return raw
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : ""
    const selfReview = typeof parsed.selfReview === "string" ? parsed.selfReview.trim() : ""
    const artifact = parsed.artifact !== null && typeof parsed.artifact === "object"
      ? parsed.artifact as Record<string, unknown>
      : undefined
    const finalSelfReview = typeof artifact?.finalSelfReview === "string" ? artifact.finalSelfReview.trim() : ""
    const parts = [reason, selfReview, finalSelfReview].filter((part) => part.length > 0)
    return parts.length === 0 ? undefined : parts.join("\n\n")
  } catch {
    const reason = extractJsonStringField(trimmed, "reason")
    const selfReview = extractJsonStringField(trimmed, "selfReview")
    const finalSelfReview = extractJsonStringField(trimmed, "finalSelfReview")
    const parts = [reason, selfReview, finalSelfReview].filter((part): part is string => part !== undefined)
    return parts.length === 0 ? undefined : parts.join("\n\n")
  }
}

function extractJsonStringField(raw: string, field: string): string | undefined {
  const match = raw.match(new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "u"))
  if (match?.[1] === undefined) return undefined
  try {
    const value = JSON.parse(`"${match[1]}"`) as string
    return value.trim().length === 0 ? undefined : value
  } catch {
    const value = match[1]
      .replace(/\\n/gu, "\n")
      .replace(/\\"/gu, "\"")
      .replace(/\\\\/gu, "\\")
      .trim()
    return value.length === 0 ? undefined : value
  }
}

function stripDiscussPreviewProtocol(raw: string): string {
  // These blocks are processed by the host after the reply completes. Hide an
  // open block and partial tags too, as a snapshot can end inside either one.
  return raw
    .replace(/<(goal-proposals|creative-choices|tool-request|work-title|work-description)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gu, "")
    .replace(/<\/?(?:goal-proposals|creative-choices|tool-request|compose-intent|work-title|work-description|continue-turn)\b[^>]*(?:>|$)/gu, "")
    .replace(/<\/?[a-z][a-z-]*$/iu, "")
}

function extractAssistantPreview(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  const match = raw.match(/"assistantMessage"\s*:\s*"((?:\\.|[^"\\])*)"/u)
  if (match?.[1] === undefined) {
    if (raw.trimStart().startsWith("{")) return undefined
    const preview = stripDiscussPreviewProtocol(raw)
    return preview.trim().length === 0 ? undefined : preview
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string
  } catch {
    return match[1]
      .replace(/\\n/gu, "\n")
      .replace(/\\"/gu, "\"")
      .replace(/\\\\/gu, "\\")
  }
}

const CREATION_DESK_NEAR_BOTTOM_PX = 72

function formatDeskKv(rate: number | undefined): string {
  return rate === undefined ? "—" : `${String(Math.round(rate * 100))}%`
}

function formatDeskTokens(total: number | undefined): string {
  if (total === undefined) return "—"
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k`
  return String(total)
}

function formatDeskContext(current: number | undefined, maximum: number | undefined): string {
  const left = current === undefined ? "—" : formatDeskTokens(current)
  const right = maximum === undefined || maximum <= 0 ? "—" : formatDeskTokens(maximum)
  return `${left}/${right}`
}

export function isCreationDeskNearBottom(thread: Readonly<{
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}>, thresholdPx = CREATION_DESK_NEAR_BOTTOM_PX): boolean {
  return thread.scrollHeight - thread.scrollTop - thread.clientHeight <= thresholdPx
}
