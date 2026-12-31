import { Editor, type Monaco } from "@monaco-editor/react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { editor } from "monaco-editor"
import type { ChapterNarrativeIntent, ChapterRevision, ChapterRevisionReadResult, ChapterSummary, DiscussFocusKind, RevisionDraftVersion, SynopsisConversationMessage, SynopsisConversationSession, SynopsisConversationStreamSnapshot, SynopsisStagingPromoteProposal } from "@starseafolio/contracts"
import { WORLDSEED_EDITOR_THEME, ensureWorldseedEditorTheme } from "../../monaco.js"
import { SynopsisConversationComposer } from "./SynopsisConversationComposer.js"
import type { BatchDeductionPhase } from "./batch-chapter-deduction.js"
import { ChapterPanel, type ChapterPanelProps } from "./ChapterPanel.js"
import { isCharacterProfilePath } from "@starseafolio/contracts"
import { CharacterInfoPanel } from "./CharacterInfoPanel.js"
import { isChapterPlanningMarkdownPath, type DiscussFocusChapterOption } from "./synopsis-path.js"
import { AlertTriangle, ArrowLeftToLine, ArrowRightToLine, BookOpenText, FilePlus2, LayoutList, PanelRightClose, PanelRightOpen, RotateCcw, Save, Sparkles, X } from "lucide-react"
import { ChapterDraftDiffView } from "./ChapterDraftDiffView.js"
import { ChapterDraftVersionsPrototype, type DraftDisplayMode } from "./ChapterDraftVersionsPrototype.js"
import { ChapterWorkspaceToolbar } from "./ChapterWorkspaceToolbar.js"
import { ChapterReadingToolbar } from "./ChapterReadingToolbar.js"
import { ChapterEditorChromePanel, ChapterEditorChromeToggle } from "./ChapterEditorChrome.js"
import { ChapterEditorStatusBar } from "./ChapterEditorStatusBar.js"
import {
  appendManualDraftVersion,
  buildPrototypeDraftVersions,
  COMMITTED_DRAFT_VERSION_ID,
  draftDisplayModeForSelection,
  fromPersistedDraftVersions,
  isCoveringDraft,
  mergeDraftVersionContent,
  preferredWorkingDraftId,
  splitChapterPickerVersions,
  type PrototypeDraftVersion,
} from "./chapter-draft-versions-prototype.js"
import { chapterBodyStyle, useChapterReadingPreferences } from "./chapter-reading-preferences.js"
import {
  isChapterGraphSyncBlocking,
  isChapterRevisionWritable,
  shouldAutoEnsureChapterRevision,
  type ChapterDocumentPane,
} from "./chapter-workspace-types.js"
import { UiTooltip } from "../../components/UiTooltip.js"
import { MarkdownDocumentView } from "./MarkdownDocumentView.js"
import { editorTabCloseTargets, type EditorTabCloseScope } from "./editor-document-tabs.js"

/** Space between text and scrollbar reserved for the floating toolbar (px). */
const CHAPTER_EDITOR_TOOLBAR_LANE = 52
/** Scrollbar width used to position the toolbar just left of it (px). */
const CHAPTER_EDITOR_SCROLLBAR_WIDTH = 6

function syncChapterEditorWrap(
  editorInstance: editor.IStandaloneCodeEditor,
  monaco: Monaco,
  lastColumnsRef?: { current: number },
): void {
  const layout = editorInstance.getLayoutInfo()
  const fontInfo = editorInstance.getOption(monaco.editor.EditorOption.fontInfo)
  const usableWidth = layout.contentWidth - CHAPTER_EDITOR_TOOLBAR_LANE
  const columns = Math.max(24, Math.floor(usableWidth / fontInfo.typicalHalfwidthCharacterWidth))
  if (lastColumnsRef !== undefined && lastColumnsRef.current === columns) return
  if (lastColumnsRef !== undefined) lastColumnsRef.current = columns
  editorInstance.updateOptions({
    wordWrap: "bounded",
    wordWrapColumn: columns,
  })
}

type Props = Readonly<{
  useMobileNavigation?: boolean
  selectedPath: string | undefined
  openedDocumentPath: string | undefined
  openedDocuments?: readonly Readonly<{ path: string; dirty: boolean; displayName?: string }>[]
  documentTabNotice?: string
  onSelectDocument?(path: string): void
  onCloseDocument?(path: string): void
  onCloseDocuments?(paths: readonly string[]): void
  onBeforeDocumentLeaveReady?(handler: (() => Promise<void>) | undefined): void
  rightPanelOpen?: boolean
  onToggleRightPanel?(): void
  browseChapters?: boolean
  onBrowseChapters?(): void
  browseChapterSequence?: number
  browseVolumeFolderName?: string
  onSelectBrowseChapter?: ChapterPanelProps["onSelectChapter"]
  initialChapterPane?: ChapterDocumentPane
  onSelectBrowseVolume?(volumeFolderName: string): void
  batchRunning?: boolean
  batchPaused?: boolean
  batchStatusLabel?: string
  batchPhase?: BatchDeductionPhase
  batchChapterSequence?: number
  onStartBatch?(): void
  onStopBatch?(): void
  onPauseBatch?(): void
  onContinueBatch?(): void
  batchPanel?: React.ReactNode
  onOpenVolumeOutline?(volumeFolderName: string): void
  chapterSummaries?: readonly ChapterSummary[]
  unpublishedDrafts?: readonly ChapterRevisionReadResult[]
  content: string
  dirty: boolean
  readOnly: boolean
  running: boolean
  prompt: string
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
  onContentChange(value: string): void
  onHome(): void
  onOpenDocument(): void
  onPromptChange(value: string): void
  onDescriptionRuleChange(value: string): void
  onProseRuleChange(value: string): void
  onNovelMajorCategoryRuleChange(value: string): void
  onNovelSubcategoryRuleChange(value: string): void
  onMinimumWordCountChange(value: string): void
  onMaximumWordCountChange(value: string): void
  onBoundaryPaceChange(value: ChapterNarrativeIntent["boundaryPace"]): void
  onCausalityFocusChange(value: ChapterNarrativeIntent["causalityFocus"]): void
  modelProfiles: readonly Readonly<{
    id: string
    name: string
    model: string
    baseUrl: string
    credentialRef: string
    apiKey: string
    hasApiKey: boolean
    reasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  }>[]
  activeModelProfileId: string
  onActiveModelIdChange(modelId: string): void
  onReasoningEffortChange(effort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"): void
  onSave(): void
  onRun(): void
  chapter: Readonly<{ chapterId: string; sourceId: string; heading?: string }> | undefined
  chapterIsUnpublished?: boolean
  onCreateDraft?(): Promise<void>
  onCreateLocalDraft?(): Promise<void>
  chapterBody: string
  revision: ChapterRevision | undefined
  revisionContent: string | undefined
  persistedDraftVersions?: readonly RevisionDraftVersion[]
  onEnsureRevision: (heading: string, body: string) => Promise<ChapterRevision | undefined>
  onUpdateRevision(revisionTaskId: string, heading: string, body: string, draftVersionId?: string): Promise<ChapterRevision>
  onPublishRevision(revision: ChapterRevision, draftVersionId: string): Promise<boolean>
  onSubmitRevision(input: Readonly<{ revisionTaskId: string; mode: "direct" | "reviewed"; forced: boolean; reviewId?: string }>): Promise<ChapterRevision>
  onRetireRevision(revisionTaskId: string): Promise<ChapterRevision>
  onAppendPersistedDraft?(input: Readonly<{ revisionTaskId: string; heading: string; body: string }>): Promise<RevisionDraftVersion | undefined>
  onRestorePersistedDraft?(versionId: string): Promise<void>
  projectId: string | undefined
  workspaceRootRef: string | undefined
  synopsisSession: SynopsisConversationSession | undefined
  synopsisMessages: readonly SynopsisConversationMessage[]
  synopsisBusy: boolean
  synopsisStream?: SynopsisConversationStreamSnapshot | undefined
  synopsisDraftRestore?: { text: string; token: number } | undefined
  pendingStagingPromotes?: readonly SynopsisStagingPromoteProposal[]
  onSynopsisSend(message: string, options?: Readonly<{
    confirmationMode?: import("@starseafolio/contracts").DiscussConfirmationMode
    noProgressGuardEnabled?: boolean
    noProgressGuardLimit?: number
    setupAnswerTo?: string
    setupAction?: import("@starseafolio/contracts").SetupInterviewAction
    publishDraftVersionId?: string
    preciseAction?: import("@starseafolio/contracts").SynopsisPreciseAction
    chapterSequence?: number
    discussWriteDecision?: { confirmationId: string; decision: "approve" | "reject" }
  }>): Promise<boolean | void>
  onSynopsisStop?(): Promise<void>
  onSynopsisAnswerQuestion?: (sessionId: string, questionId: string, answer: import("@starseafolio/contracts").SynopsisAuthorAnswer) => Promise<void>
  onSynopsisRefreshChoices(messageId: string): Promise<void>
  onSynopsisDeleteTurn?(messageId: string): Promise<void>
  onPromoteStaging(): Promise<void>
  onPromoteDraftToBody?(): Promise<void>
  onRejectStagingPromote?(proposalIds: readonly string[]): Promise<void>
  onOpenSynopsisFile(path: string): void
  onSetFocus?(sequence: number, focusKind: DiscussFocusKind): void
  focusChapters?: readonly DiscussFocusChapterOption[]
  volumeTargetChapterCount?: number
  onOpenSettingsLineage?(): void
  requireCompleteHookSchedules?: boolean
  chapterWorkflowEnabled?: boolean
  synopsisTokenMetrics?: Readonly<{
    kvRate?: number
    totalTokens?: number
    currentContextTokens?: number
    contextWindowTokens?: number
  }>
}>

export function EditorArea(props: Props): React.JSX.Element {
  const [creatingDraft, setCreatingDraft] = useState(false)
  const [createDraftError, setCreateDraftError] = useState<string>()
  const [tabMenu, setTabMenu] = useState<{ path: string; x: number; y: number; trigger: HTMLButtonElement | null }>()
  const dismissTabMenu = useCallback(() => { setTabMenu(undefined) }, [])
  const tabMenuOpen = tabMenu !== undefined && props.openedDocuments?.some(({ path }) => path === tabMenu.path) === true
  useEffect(() => {
    if (tabMenu !== undefined && !tabMenuOpen) dismissTabMenu()
  }, [dismissTabMenu, tabMenu, tabMenuOpen])
  const chapterSaveRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const chapterSaveAvailableRef = useRef(false)
  const [chapterSaveAvailable, setChapterSaveAvailable] = useState(false)
  const registerChapterSave = useCallback((
    handler: (() => Promise<void>) | undefined,
    available: boolean,
  ): void => {
    chapterSaveRef.current = handler
    if (chapterSaveAvailableRef.current === available) return
    chapterSaveAvailableRef.current = available
    setChapterSaveAvailable(available)
  }, [])
  const mode = props.browseChapters === true && props.selectedPath === undefined
    ? "chapters"
    : props.selectedPath === undefined
      ? "home"
      : isCharacterProfilePath(props.selectedPath)
        ? "character"
      : isChapterPlanningMarkdownPath(props.selectedPath)
        ? "synopsis"
        : props.selectedPath.startsWith("章节正文/")
          ? "chapter"
          : "markdown"
  const dockChapterToolbar = mode === "chapter"
  const createDraft = mode === "home" || mode === "chapters"
    ? props.onCreateLocalDraft
    : mode === "synopsis" && !props.persistedDraftVersions?.some((version) => version.source !== "baseline")
      ? props.onCreateDraft
      : undefined
  const createFirstDraft = async (): Promise<void> => {
    if (creatingDraft || createDraft === undefined) return
    setCreatingDraft(true)
    setCreateDraftError(undefined)
    try {
      await createDraft()
    } catch (cause) {
      setCreateDraftError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreatingDraft(false)
    }
  }

  const documentPane = mode === "chapters"
    ? <ChapterPanel
        projectId={props.projectId ?? ""}
        chapters={props.focusChapters ?? []}
        chapterSummaries={props.chapterSummaries ?? []}
        unpublishedDrafts={props.unpublishedDrafts ?? []}
        workspaceRootRef={props.workspaceRootRef ?? ""}
        selectedSequence={props.browseChapterSequence}
        {...(props.browseVolumeFolderName === undefined
          ? {}
          : { selectedVolumeFolderName: props.browseVolumeFolderName })}
        onSelectChapter={(chapter, draft) => { props.onSelectBrowseChapter?.(chapter, draft) }}
        onSelectVolume={(volumeFolderName) => { props.onSelectBrowseVolume?.(volumeFolderName) }}
        batchRunning={props.batchRunning === true}
        batchPaused={props.batchPaused === true}
        {...(props.batchStatusLabel === undefined ? {} : { batchStatusLabel: props.batchStatusLabel })}
        {...(props.batchPhase === undefined ? {} : { batchPhase: props.batchPhase })}
        {...(props.batchChapterSequence === undefined ? {} : { batchChapterSequence: props.batchChapterSequence })}
        {...(props.onStartBatch === undefined ? {} : { onStartBatch: props.onStartBatch })}
        {...(props.onStopBatch === undefined ? {} : { onStopBatch: props.onStopBatch })}
        {...(props.onPauseBatch === undefined ? {} : { onPauseBatch: props.onPauseBatch })}
        {...(props.onContinueBatch === undefined ? {} : { onContinueBatch: props.onContinueBatch })}
        {...(props.onOpenVolumeOutline === undefined ? {} : { onOpenVolumeOutline: props.onOpenVolumeOutline })}
      />
    : mode === "home"
      ? <SynopsisConversationComposer
        projectId={props.projectId}
        workspaceRootRef={props.workspaceRootRef}
        session={props.synopsisSession}
        messages={props.synopsisMessages}
        busy={props.synopsisBusy}
        stream={props.synopsisStream}
        {...(props.synopsisDraftRestore === undefined
          ? {}
          : { draftRestore: props.synopsisDraftRestore })}
        running={props.running}
        {...(props.pendingStagingPromotes === undefined
          ? {}
          : { pendingStagingPromotes: props.pendingStagingPromotes })}
        onSend={props.onSynopsisSend}
        onAnswerQuestion={props.onSynopsisAnswerQuestion}
        {...(props.onSynopsisStop === undefined
          ? {}
          : { onStop: props.onSynopsisStop })}
        onRefreshChoices={props.onSynopsisRefreshChoices}
        {...(props.onSynopsisDeleteTurn === undefined
          ? {}
          : { onDeleteTurn: props.onSynopsisDeleteTurn })}
        onPromoteStaging={props.onPromoteStaging}
        {...(props.onPromoteDraftToBody === undefined
          ? {}
          : { onPromoteDraftToBody: props.onPromoteDraftToBody })}
        {...(props.onRejectStagingPromote === undefined
          ? {}
          : { onRejectStagingPromote: props.onRejectStagingPromote })}
        onStartTurn={props.onRun}
        onOpenSynopsisFile={props.onOpenSynopsisFile}
        {...(props.onSetFocus === undefined ? {} : { onSetFocus: props.onSetFocus })}
        {...(props.focusChapters === undefined ? {} : { focusChapters: props.focusChapters })}
        {...(props.volumeTargetChapterCount === undefined
          ? {}
          : { volumeTargetChapterCount: props.volumeTargetChapterCount })}
        {...(props.onOpenSettingsLineage === undefined
          ? {}
          : { onOpenSettingsLineage: props.onOpenSettingsLineage })}
        requireCompleteHookSchedules={props.requireCompleteHookSchedules !== false}
        chapterWorkflowEnabled={props.chapterWorkflowEnabled === true}
        {...(props.batchPanel === undefined ? {} : { batchPanel: props.batchPanel })}
        {...(props.synopsisTokenMetrics === undefined
          ? {}
          : { tokenMetrics: props.synopsisTokenMetrics })}
        descriptionRule={props.descriptionRule}
        proseRule={props.proseRule}
        novelMajorCategoryRulePath={props.novelMajorCategoryRulePath}
        novelSubcategoryRulePath={props.novelSubcategoryRulePath}
        minimumWordCount={props.minimumWordCount}
        maximumWordCount={props.maximumWordCount}
        wordCountValid={props.wordCountValid}
        descriptionRules={props.descriptionRules}
        proseRules={props.proseRules}
        novelMajorCategoryRules={props.novelMajorCategoryRules}
        novelSubcategoryRules={props.novelSubcategoryRules}
        boundaryPace={props.boundaryPace}
        causalityFocus={props.causalityFocus}
        onDescriptionRuleChange={props.onDescriptionRuleChange}
        onProseRuleChange={props.onProseRuleChange}
        onNovelMajorCategoryRuleChange={props.onNovelMajorCategoryRuleChange}
        onNovelSubcategoryRuleChange={props.onNovelSubcategoryRuleChange}
        onMinimumWordCountChange={props.onMinimumWordCountChange}
        onMaximumWordCountChange={props.onMaximumWordCountChange}
        onBoundaryPaceChange={props.onBoundaryPaceChange}
        onCausalityFocusChange={props.onCausalityFocusChange}
        modelProfiles={props.modelProfiles}
        activeModelProfileId={props.activeModelProfileId}
        onActiveModelIdChange={props.onActiveModelIdChange}
        onReasoningEffortChange={props.onReasoningEffortChange}
      />
    : mode === "character"
      ? <CharacterInfoPanel key={props.selectedPath} content={props.content} readOnly={props.readOnly} onContentChange={props.onContentChange} />
    : mode === "synopsis"
      ? <MarkdownEditor key={props.selectedPath} content={props.content} readOnly={false} onContentChange={props.onContentChange} />
    : mode === "chapter" ? <ChapterRevisionEditor
    key={props.chapter?.chapterId ?? props.revision?.chapterId ?? props.selectedPath}
    path={props.selectedPath}
    content={props.content}
    body={props.chapterBody}
    chapter={props.chapter}
    chapterIsUnpublished={props.chapterIsUnpublished ?? false}
    initialPane={props.initialChapterPane ?? "draft"}
    revision={props.revision}
    revisionContent={props.revisionContent}
    {...(props.persistedDraftVersions === undefined ? {} : { persistedDraftVersions: props.persistedDraftVersions })}
    dockToolbar={dockChapterToolbar}
    onEnsureRevision={props.onEnsureRevision}
    onUpdateRevision={props.onUpdateRevision}
    onPublishRevision={props.onPublishRevision}
    onSubmitRevision={props.onSubmitRevision}
    onRetireRevision={props.onRetireRevision}
    onSaveReady={registerChapterSave}
    {...(props.onBeforeDocumentLeaveReady === undefined ? {} : { onBeforeLeaveReady: props.onBeforeDocumentLeaveReady })}
    {...(props.onAppendPersistedDraft === undefined ? {} : { onAppendPersistedDraft: props.onAppendPersistedDraft })}
    {...(props.onRestorePersistedDraft === undefined ? {} : { onRestorePersistedDraft: props.onRestorePersistedDraft })}
  /> : <MarkdownEditor
    key={props.selectedPath}
    content={props.content}
    readOnly={props.readOnly}
    onContentChange={props.onContentChange}
  />

  const saveDisabled = mode === "chapter"
    ? !chapterSaveAvailable
    : !props.dirty || props.readOnly || props.selectedPath === undefined
  const handleSave = (): void => {
    if (mode === "chapter") {
      void chapterSaveRef.current?.()
      return
    }
    props.onSave()
  }

  const compactNavigation = props.useMobileNavigation === true
  const showEditorTabs = !compactNavigation || mode !== "home"

  return <section className={`editor-area${showEditorTabs ? "" : " editor-area--without-tabs"}`}>
    {!showEditorTabs ? null : <div className="editor-tabs">
      {compactNavigation ? null : <button type="button" className={mode === "home" ? "active" : ""} onClick={props.onHome}><BookOpenText size={15} /> 创作台</button>}
      {compactNavigation || props.onBrowseChapters === undefined
        ? null
        : <button
            type="button"
            className={mode === "chapters" ? "active" : ""}
            data-testid="editor-tab-chapters"
            onClick={props.onBrowseChapters}
          ><LayoutList size={15} /> 章节面板</button>}
      {props.openedDocuments !== undefined ? <div className="editor-file-tabs" role="group" aria-label="已打开文件">
        {props.openedDocuments.map((document) => <div
          key={document.path}
          className={`editor-file-tab${props.selectedPath === document.path && mode !== "chapters" ? " active" : ""}`}
          data-testid="editor-file-tab"
          onContextMenu={(event) => {
            if (props.onCloseDocuments === undefined) return
            event.preventDefault()
            const trigger = event.currentTarget.querySelector<HTMLButtonElement>(".editor-file-tab-select")
            const bounds = event.currentTarget.getBoundingClientRect()
            const fromKeyboard = event.clientX === 0 && event.clientY === 0
            setTabMenu({ path: document.path, trigger, x: fromKeyboard ? bounds.left : event.clientX, y: fromKeyboard ? bounds.bottom : event.clientY })
          }}
        >
          <button
            type="button"
            className="editor-file-tab-select"
            title={document.displayName ?? document.path}
            aria-label={`打开 ${document.displayName ?? document.path}`}
            aria-haspopup={props.onCloseDocuments === undefined ? undefined : "menu"}
            aria-expanded={props.onCloseDocuments === undefined ? undefined : tabMenuOpen && tabMenu.path === document.path}
            onClick={() => { props.onSelectDocument?.(document.path) }}
            onKeyDown={(event) => {
              if (props.onCloseDocuments === undefined || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return
              event.preventDefault()
              const trigger = event.currentTarget
              const bounds = trigger.getBoundingClientRect()
              setTabMenu({ path: document.path, trigger, x: bounds.left, y: bounds.bottom })
            }}
          >
            <span>{document.displayName ?? document.path.split("/").at(-1)}</span>
            {document.dirty ? <i aria-label="未保存" /> : null}
          </button>
          <button type="button" className="editor-file-tab-close" title="关闭文件" aria-label={`关闭 ${document.path}`} onClick={() => { props.onCloseDocument?.(document.path) }}><X size={13} /></button>
        </div>)}
      </div> : props.openedDocumentPath === undefined ? null : (
        <button
          type="button"
          className={props.selectedPath === props.openedDocumentPath && mode !== "chapters" ? "active" : ""}
          onClick={props.onOpenDocument}
        >
          <span>{props.openedDocumentPath.split("/").at(-1)}</span>
          {props.dirty ? <i /> : null}
        </button>
      )}
      <div className="editor-tab-actions">
        {createDraft !== undefined ? <button
          type="button"
          className="editor-create-first-draft"
          data-testid="editor-create-first-draft"
          disabled={creatingDraft || props.running || props.synopsisBusy}
          onClick={() => { void createFirstDraft() }}
        ><FilePlus2 size={14} />{creatingDraft ? "创建中…" : mode === "synopsis" ? "新建草稿" : "新建章节"}</button> : null}
        {mode === "home" ? null : <UiTooltip label="保存"><button aria-label="保存" disabled={saveDisabled} onClick={handleSave}><Save size={15} /></button></UiTooltip>}
        {compactNavigation || props.onToggleRightPanel === undefined ? null : <UiTooltip label={props.rightPanelOpen ? "收起右侧栏" : "展开右侧栏"}>
          <button
            type="button"
            aria-label={props.rightPanelOpen ? "收起右侧栏" : "展开右侧栏"}
            aria-expanded={props.rightPanelOpen === true}
            data-testid="editor-toggle-right-panel"
            onClick={props.onToggleRightPanel}
          >{props.rightPanelOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}</button>
        </UiTooltip>}
      </div>
    </div>}
    {props.documentTabNotice === undefined ? null : <div className="editor-document-notice" role="status">{props.documentTabNotice}</div>}
    {createDraftError === undefined ? null : <div className="chapter-revision-error" role="alert">{createDraftError}</div>}
    <div className="editor-document">{documentPane}</div>
    {tabMenuOpen && props.openedDocuments !== undefined && props.onCloseDocuments !== undefined
      ? <EditorTabContextMenu
          anchor={tabMenu}
          documents={props.openedDocuments}
          onDismiss={dismissTabMenu}
          onCloseDocuments={props.onCloseDocuments}
        />
      : null}
  </section>
}

const editorTabCloseActions = [
  { scope: "all", label: "关闭所有", Icon: X },
  { scope: "right", label: "关闭右侧所有", Icon: ArrowRightToLine },
  { scope: "left", label: "关闭左侧所有", Icon: ArrowLeftToLine },
] as const satisfies readonly { scope: EditorTabCloseScope; label: string; Icon: typeof X }[]

function EditorTabContextMenu({ anchor, documents, onDismiss, onCloseDocuments }: {
  anchor: Readonly<{ path: string; x: number; y: number; trigger: HTMLButtonElement | null }>
  documents: readonly Readonly<{ path: string }>[]
  onDismiss(): void
  onCloseDocuments(paths: readonly string[]): void
}): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number }>()
  const dismissAndRestoreFocus = (): void => {
    onDismiss()
    anchor.trigger?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (menu === null) return
    const margin = 8
    setPosition({
      left: Math.max(margin, Math.min(anchor.x, window.innerWidth - menu.offsetWidth - margin)),
      top: Math.max(margin, Math.min(anchor.y, window.innerHeight - menu.offsetHeight - margin)),
    })
  }, [anchor])

  useLayoutEffect(() => {
    if (position === undefined) return
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true })
  }, [position])

  useEffect(() => {
    const handleOutsidePointer = (event: PointerEvent): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target) === true) return
      onDismiss()
    }
    window.addEventListener("pointerdown", handleOutsidePointer, true)
    window.addEventListener("resize", onDismiss)
    window.addEventListener("blur", onDismiss)
    window.addEventListener("scroll", onDismiss, true)
    return () => {
      window.removeEventListener("pointerdown", handleOutsidePointer, true)
      window.removeEventListener("resize", onDismiss)
      window.removeEventListener("blur", onDismiss)
      window.removeEventListener("scroll", onDismiss, true)
    }
  }, [onDismiss])

  return createPortal(<div
    ref={menuRef}
    className="tree-context-menu"
    role="menu"
    aria-label="文件标签操作"
    style={{ left: position?.left ?? anchor.x, top: position?.top ?? anchor.y, visibility: position === undefined ? "hidden" : "visible" }}
    onContextMenu={(event) => { event.preventDefault() }}
    onKeyDown={(event) => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault()
        event.stopPropagation()
        dismissAndRestoreFocus()
        return
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return
      event.preventDefault()
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"))
      if (items.length === 0) return
      const current = items.findIndex((item) => item === event.target)
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : event.key === "ArrowDown" ? (current + 1) % items.length
        : current <= 0 ? items.length - 1 : current - 1
      items[next]?.focus({ preventScroll: true })
    }}
  >
    {editorTabCloseActions.map(({ scope, label, Icon }) => {
      const targets = editorTabCloseTargets(documents, anchor.path, scope)
      return <button
        key={scope}
        type="button"
        role="menuitem"
        className="tree-context-menu-item"
        disabled={targets.length === 0}
        tabIndex={-1}
        onClick={() => {
          dismissAndRestoreFocus()
          onCloseDocuments(targets)
        }}
      ><Icon size={14} aria-hidden="true" /><span>{label}</span></button>
    })}
  </div>, document.body)
}

function MarkdownEditor(props: {
  content: string
  readOnly: boolean
  onContentChange(value: string): void
}): React.JSX.Element {
  return <MarkdownDocumentView
    content={props.content}
    readOnly={props.readOnly}
    onContentChange={props.onContentChange}
  />
}

type RevisionIssue = Readonly<{
  category: string
  severity: "建议" | "注意"
  location: string
  summary: string
  detail: string
  suggestion: string
}>

function toRevisionIssue(issue: NonNullable<ChapterRevision["review"]>["issues"][number]): RevisionIssue {
  return {
    category: issue.category,
    severity: issue.severity === "suggestion" ? "建议" : "注意",
    location: issue.location,
    summary: issue.description,
    detail: issue.impact,
    suggestion: issue.suggestion,
  }
}

function ChapterRevisionEditor(props: {
  path: string | undefined
  content: string
  body: string
  chapter: Readonly<{ chapterId: string; sourceId: string; heading?: string }> | undefined
  chapterIsUnpublished: boolean
  initialPane: ChapterDocumentPane
  revision: ChapterRevision | undefined
  revisionContent: string | undefined
  persistedDraftVersions?: readonly RevisionDraftVersion[]
  dockToolbar: boolean
  onEnsureRevision: (heading: string, body: string) => Promise<ChapterRevision | undefined>
  onUpdateRevision(revisionTaskId: string, heading: string, body: string, draftVersionId?: string): Promise<ChapterRevision>
  onPublishRevision(revision: ChapterRevision, draftVersionId: string): Promise<boolean>
  onSubmitRevision(input: Readonly<{ revisionTaskId: string; mode: "direct" | "reviewed"; forced: boolean; reviewId?: string }>): Promise<ChapterRevision>
  onRetireRevision(revisionTaskId: string): Promise<ChapterRevision>
  onSaveReady?: (handler: (() => Promise<void>) | undefined, available: boolean) => void
  onBeforeLeaveReady?: (handler: (() => Promise<void>) | undefined) => void
  onAppendPersistedDraft?(input: Readonly<{ revisionTaskId: string; heading: string; body: string }>): Promise<RevisionDraftVersion | undefined>
  onRestorePersistedDraft?(versionId: string): Promise<void>
}): React.JSX.Element {
  const latestPersistedDraft = props.persistedDraftVersions?.find((version) => version.isLatest && version.source !== "baseline")
    ?? props.persistedDraftVersions?.filter((version) => version.source !== "baseline").at(-1)
  const committedHeading = props.chapter?.heading ?? props.revision?.heading ?? "未命名章节"
  const initialHeading = props.chapterIsUnpublished ? latestPersistedDraft?.heading ?? committedHeading : committedHeading
  const initialDraft = resolveDraftBody(
    props.body,
    props.revisionContent,
    props.persistedDraftVersions,
  )
  const [heading, setHeading] = useState(initialHeading)
  const [draft, setDraft] = useState(initialDraft)
  const [revision, setRevision] = useState<ChapterRevision | undefined>(props.revision)
  const revisionRef = useRef<ChapterRevision | undefined>(props.revision)
  revisionRef.current = revision
  const [pane, setPane] = useState<ChapterDocumentPane>(() => (
    !props.chapterIsUnpublished && (props.initialPane === "committed" || isChapterGraphSyncBlocking(props.revision))
      ? "committed" : "draft"
  ))
  const [busy, setBusy] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const [selectedOfficialVersionId, setSelectedOfficialVersionId] = useState<string>()
  const [readingPreferences, updateReadingPreferences] = useChapterReadingPreferences()
  const [displayMode, setDisplayMode] = useState<DraftDisplayMode>(() => (
    resolveInitialDraftView({
      chapterIsUnpublished: props.chapterIsUnpublished,
      ...(props.persistedDraftVersions === undefined ? {} : { persisted: props.persistedDraftVersions }),
      committedHeading,
      committedBody: props.body,
    }).displayMode
  ))
  const [draftVersionChain, setDraftVersionChain] = useState<PrototypeDraftVersion[]>(() => (
    resolveInitialDraftView({
      chapterIsUnpublished: props.chapterIsUnpublished,
      ...(props.persistedDraftVersions === undefined ? {} : { persisted: props.persistedDraftVersions }),
      committedHeading,
      committedBody: props.body,
    }).versions
  ))
  const [selectedVersionId, setSelectedVersionId] = useState(() => (
    resolveInitialDraftView({
      chapterIsUnpublished: props.chapterIsUnpublished,
      ...(props.persistedDraftVersions === undefined ? {} : { persisted: props.persistedDraftVersions }),
      committedHeading,
      committedBody: props.body,
    }).selectedVersionId
  ))
  const [diffBaseVersionId, setDiffBaseVersionId] = useState(COMMITTED_DRAFT_VERSION_ID)
  const [diffHeadVersionId, setDiffHeadVersionId] = useState(COMMITTED_DRAFT_VERSION_ID)
  const [editorChromeOpen, setEditorChromeOpen] = useState(false)
  const [lastSavedAtMs, setLastSavedAtMs] = useState<number | undefined>(props.revision?.updatedAtMs)
  const [draftSaveState, setDraftSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle")
  const previousVersionCountRef = useRef(0)
  const ensuringRevisionRef = useRef(false)
  const ensuringRevisionPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const beforeLeaveHandlerRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const beforeLeaveInFlightRef = useRef<Promise<void> | undefined>(undefined)
  const chapterEditorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<Monaco | null>(null)
  const chapterEditorLayoutCleanupRef = useRef<(() => void) | null>(null)
  const chapterEditorWrapColumnsRef = useRef(-1)
  const saveDraftHandlerRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const autosaveRequestRef = useRef(0)
  const autosaveInFlightRef = useRef<Promise<void> | undefined>(undefined)
  const autosaveSnapshotRef = useRef<{ heading: string; body: string }>({ heading: initialHeading, body: initialDraft })
  const draftVersions = draftVersionChain
  const { official: officialVersions, drafts: draftOnlyVersions } = splitChapterPickerVersions(draftVersions)
  const pickerKind = pane === "committed" ? "official" : "draft"
  const pickerVersions = pickerKind === "official" ? officialVersions : draftOnlyVersions
  const latestWorkingDraftId = preferredWorkingDraftId(draftOnlyVersions)
  const latestVersionId = (pickerKind === "official"
    ? officialVersions.find((version) => version.isCurrentOfficial)?.versionId ?? officialVersions.at(-1)?.versionId
    : latestWorkingDraftId ?? draftOnlyVersions.at(-1)?.versionId)
    ?? draftVersions.at(-1)?.versionId
    ?? COMMITTED_DRAFT_VERSION_ID
  const paneSelection = pickerKind === "official" ? selectedOfficialVersionId : selectedVersionId
  const pickerSelectedId = pickerVersions.some((version) => version.versionId === paneSelection)
    ? paneSelection ?? latestVersionId
    : latestVersionId

  useEffect(() => {
    return () => {
      chapterEditorLayoutCleanupRef.current?.()
      chapterEditorLayoutCleanupRef.current = null
      chapterEditorRef.current = null
      monacoRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!props.dockToolbar || chapterEditorRef.current === null || monacoRef.current === null) return
    chapterEditorWrapColumnsRef.current = -1
    syncChapterEditorWrap(chapterEditorRef.current, monacoRef.current, chapterEditorWrapColumnsRef)
  }, [props.dockToolbar, readingPreferences.fontSize])

  useEffect(() => {
    setDisplayMode("edit")
    previousVersionCountRef.current = 0
    setEditorChromeOpen(false)
    const initial = resolveInitialDraftView({
      chapterIsUnpublished: props.chapterIsUnpublished,
      ...(props.persistedDraftVersions === undefined ? {} : { persisted: props.persistedDraftVersions }),
      committedHeading,
      committedBody: props.body,
    })
    setDraftVersionChain(initial.versions)
    const latestId = initial.versions.at(-1)?.versionId ?? COMMITTED_DRAFT_VERSION_ID
    const baseId = baselineDraftVersionId(initial.versions)
    setSelectedVersionId(initial.selectedVersionId)
    setDisplayMode(initial.displayMode)
    setDiffBaseVersionId(baseId)
    setDiffHeadVersionId(latestId)
    const initialBody = resolveDraftBody(
      props.body,
      props.revisionContent,
      props.persistedDraftVersions,
    )
    autosaveSnapshotRef.current = { heading: initialHeading, body: initialBody }
    setSelectedOfficialVersionId(undefined)
    setLastSavedAtMs(props.revision?.updatedAtMs)
    setDraftSaveState("idle")
  }, [props.path, props.chapterIsUnpublished])

  useEffect(() => {
    if (props.persistedDraftVersions === undefined || props.persistedDraftVersions.length === 0) {
      if (props.chapterIsUnpublished) setDraftVersionChain([])
      return
    }
    const nextVersions = resolveEditorDraftVersions({
      persisted: props.persistedDraftVersions,
      chapterIsUnpublished: props.chapterIsUnpublished,
      committedHeading,
      committedBody: props.body,
    })
    setDraftVersionChain(nextVersions)
    const existingSelection = nextVersions.find((version) => version.versionId === selectedVersionId)
    if (existingSelection !== undefined) {
      const locallyChanged = draft !== autosaveSnapshotRef.current.body || heading !== autosaveSnapshotRef.current.heading
      if (!locallyChanged && displayMode === "edit" && existingSelection.source !== "baseline") {
        setHeading(existingSelection.heading)
        setDraft(existingSelection.body)
        autosaveSnapshotRef.current = { heading: existingSelection.heading, body: existingSelection.body }
      }
      return
    }
    const nextDrafts = nextVersions.filter((version) => version.source !== "baseline")
    const nextSelectedVersionId = preferredWorkingDraftId(nextDrafts)
      ?? nextVersions.at(-1)?.versionId
      ?? COMMITTED_DRAFT_VERSION_ID
    setSelectedVersionId(nextSelectedVersionId)
    const nextMode = draftDisplayModeForSelection(nextDrafts, nextSelectedVersionId)
    setDisplayMode(nextMode)
    const localDraftChanged = draft !== autosaveSnapshotRef.current.body || heading !== autosaveSnapshotRef.current.heading
    if (localDraftChanged) return
    const nextSelected = nextVersions.find((version) => version.versionId === nextSelectedVersionId)
    if (nextSelected === undefined) return
    if (nextMode === "edit") {
      setHeading(nextSelected.heading)
      setDraft(nextSelected.body)
      autosaveSnapshotRef.current = { heading: nextSelected.heading, body: nextSelected.body }
    }
  }, [committedHeading, displayMode, draft, heading, props.body, props.chapterIsUnpublished, props.persistedDraftVersions, selectedVersionId])

  useEffect(() => {
    setRevision(props.revision)
    if (props.revision?.updatedAtMs !== undefined) {
      setLastSavedAtMs(props.revision.updatedAtMs)
    }
  }, [props.revision])

  useEffect(() => {
    const nextHeading = props.chapterIsUnpublished ? initialHeading : props.revision?.heading ?? props.chapter?.heading ?? "未命名章节"
    setHeading(nextHeading)
    const nextDraft = resolveDraftBody(
      props.body,
      props.revisionContent,
      props.persistedDraftVersions,
    )
    setDraft(nextDraft)
    autosaveSnapshotRef.current = {
      heading: nextHeading,
      body: nextDraft,
    }
  }, [props.body, props.chapter?.chapterId, props.chapter?.heading, props.path, props.chapterIsUnpublished])

  useEffect(() => {
    if (props.path === undefined) return
    previousVersionCountRef.current = draftVersions.length
  }, [props.path, draftVersions.length])

  useEffect(() => {
    if (draftVersions.length <= previousVersionCountRef.current) {
      previousVersionCountRef.current = draftVersions.length
      return
    }
    previousVersionCountRef.current = draftVersions.length
    if (draftVersions.length <= 1) return
    const latest = draftVersions.at(-1)
    if (latest === undefined || (latest.source !== "agent" && latest.source !== "workflow") || isCoveringDraft(latest)) return
    setSelectedVersionId(latest.versionId)
    setDiffBaseVersionId(baselineDraftVersionId(draftVersions))
    setDiffHeadVersionId(latest.versionId)
    setDisplayMode("diff")
    setPane("draft")
  }, [draftVersions])

  useEffect(() => {
    if (pane !== "draft" || props.chapterIsUnpublished || props.chapter === undefined || ensuringRevisionRef.current) return
    if (!shouldAutoEnsureChapterRevision(props.revision)) return
    ensuringRevisionRef.current = true
    const operation = props.onEnsureRevision(committedHeading, props.body)
      .then(() => undefined)
      .catch((error: unknown) => {
        setActionError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        ensuringRevisionRef.current = false
        if (ensuringRevisionPromiseRef.current === operation) ensuringRevisionPromiseRef.current = undefined
      })
    ensuringRevisionPromiseRef.current = operation
  }, [committedHeading, pane, props.body, props.chapter, props.chapterIsUnpublished, props.onEnsureRevision, props.revision])

  const draftDirty = draft !== autosaveSnapshotRef.current.body || heading !== autosaveSnapshotRef.current.heading
  const activeWordCount = countChapterCharacters(pane === "draft" ? draft : props.body)
  const graphSyncPending = isChapterGraphSyncBlocking(revision)
  useEffect(() => {
    if (graphSyncPending && !props.chapterIsUnpublished) setPane("committed")
  }, [graphSyncPending, props.chapterIsUnpublished])
  const revisionWritable = isChapterRevisionWritable(revision) && !graphSyncPending
  const canStartNewRevision = revision?.status === "completed" && props.chapter !== undefined && !props.chapterIsUnpublished && !graphSyncPending
  const latestWorkingDraft = draftOnlyVersions.find((version) => version.versionId === latestWorkingDraftId)
  const selectedWorkingDraftId = draftOnlyVersions.some((version) => version.versionId === selectedVersionId)
    ? selectedVersionId
    : latestWorkingDraftId
  const canReviseLatestDraft = pane === "draft"
    && revisionWritable
    && latestWorkingDraft !== undefined
    && !isCoveringDraft(latestWorkingDraft)
    && selectedVersionId === latestWorkingDraft.versionId
    && displayMode === "edit"
  const revisionStatusHint = pane === "draft" && revisionWritable && displayMode !== "edit"
    ? "请返回最新草稿后再保存或发布"
    : undefined
  const editableDraft = canReviseLatestDraft || (pane === "draft" && revisionWritable
    && displayMode === "edit" && latestWorkingDraft === undefined)
  const canSaveSelectedDraft = editableDraft && !busy && draftDirty
  useLayoutEffect(() => {
    const guard = (event: Event) => {
      if (autosaveInFlightRef.current || (editableDraft && (draft !== autosaveSnapshotRef.current.body || heading !== autosaveSnapshotRef.current.heading))) event.preventDefault()
    }
    window.addEventListener("worldseed:before-handoff", guard)
    window.addEventListener("beforeunload", guard)
    return () => {
      window.removeEventListener("worldseed:before-handoff", guard)
      window.removeEventListener("beforeunload", guard)
    }
  }, [draft, heading, editableDraft])
  const publishableVersion = props.persistedDraftVersions?.find((version) => version.isLatest
    && version.source !== "baseline" && version.versionId === selectedVersionId
    && version.revisionTaskId === revision?.revisionTaskId)
  const canPublishDraft = canReviseLatestDraft && !busy && publishableVersion !== undefined
    && draft.trim().length > 0

  useEffect(() => {
    if (!editableDraft || busy || selectedVersionId !== latestVersionId) return
    if (draft === autosaveSnapshotRef.current.body && heading === autosaveSnapshotRef.current.heading) return

    const requestId = autosaveRequestRef.current + 1
    autosaveRequestRef.current = requestId
    setDraftSaveState("saving")
    const timer = window.setTimeout(() => {
      const operation = (async (): Promise<void> => {
        const previous = autosaveInFlightRef.current
        if (previous !== undefined) await previous.catch(() => undefined)
        if (autosaveRequestRef.current !== requestId) return
        try {
          if (ensuringRevisionPromiseRef.current !== undefined) await ensuringRevisionPromiseRef.current
          if (autosaveRequestRef.current !== requestId) return
          const current = revisionRef.current ?? await props.onEnsureRevision(committedHeading, props.body)
          if (current === undefined) throw new Error("无法保存当前章节草稿")
          const next = await props.onUpdateRevision(current.revisionTaskId, heading, draft, selectedWorkingDraftId)
          revisionRef.current = next
          autosaveSnapshotRef.current = { heading, body: draft }
          if (autosaveRequestRef.current !== requestId) return
          setRevision(next)
          const savedAtMs = next.updatedAtMs ?? Date.now()
          setLastSavedAtMs(savedAtMs)
          setDraftSaveState("saved")
          if (selectedWorkingDraftId !== undefined) setDraftVersionChain((previous) => mergeDraftVersionContent(previous, selectedWorkingDraftId, {
            heading: next.heading,
            body: draft,
            updatedAtMs: savedAtMs,
          }))
        } catch {
          setDraftSaveState("error")
        }
      })()
      autosaveInFlightRef.current = operation
      void operation.finally(() => {
        if (autosaveInFlightRef.current === operation) autosaveInFlightRef.current = undefined
      })
    }, 800)
    return () => {
      window.clearTimeout(timer)
      if (autosaveRequestRef.current === requestId) autosaveRequestRef.current += 1
    }
  }, [busy, committedHeading, draft, editableDraft, heading, latestVersionId, props.body, selectedWorkingDraftId, selectedVersionId])

  const persistCurrentDraft = async (): Promise<ChapterRevision | undefined> => {
    if (ensuringRevisionPromiseRef.current !== undefined) await ensuringRevisionPromiseRef.current
    if (autosaveInFlightRef.current !== undefined) await autosaveInFlightRef.current
    if (draft === autosaveSnapshotRef.current.body && heading === autosaveSnapshotRef.current.heading) return revisionRef.current
    if (!editableDraft) throw new Error("只能保存当前可编辑的最新草稿")
    autosaveRequestRef.current += 1
    setDraftSaveState("saving")
    try {
      const current = revisionRef.current ?? await props.onEnsureRevision(committedHeading, props.body)
      if (current === undefined) throw new Error("无法保存当前章节草稿")
      const next = await props.onUpdateRevision(current.revisionTaskId, heading, draft, selectedWorkingDraftId)
      revisionRef.current = next
      autosaveSnapshotRef.current = { heading, body: draft }
      setRevision(next)
      setLastSavedAtMs(next.updatedAtMs)
      setDraftSaveState("saved")
      if (selectedWorkingDraftId !== undefined) setDraftVersionChain((previous) => mergeDraftVersionContent(previous, selectedWorkingDraftId, {
        heading: next.heading, body: draft, updatedAtMs: next.updatedAtMs,
      }))
      return next
    } catch (error) {
      setDraftSaveState("error")
      throw error
    }
  }

  beforeLeaveHandlerRef.current = async (): Promise<void> => {
    if (pane !== "draft" || displayMode !== "edit") return
    if (busy && draftDirty) throw new Error("草稿正在处理，请稍后再切换")
    if (!busy) await persistCurrentDraft()
  }
  const flushBeforeLeave = useCallback((): Promise<void> => {
    if (beforeLeaveInFlightRef.current !== undefined) return beforeLeaveInFlightRef.current
    const operation = (beforeLeaveHandlerRef.current?.() ?? Promise.resolve()).finally(() => {
      if (beforeLeaveInFlightRef.current === operation) beforeLeaveInFlightRef.current = undefined
    })
    beforeLeaveInFlightRef.current = operation
    return operation
  }, [])

  useEffect(() => {
    props.onBeforeLeaveReady?.(flushBeforeLeave)
    return () => { props.onBeforeLeaveReady?.(undefined) }
  }, [flushBeforeLeave, props.onBeforeLeaveReady])

  const createNewDraftVersion = async (): Promise<void> => {
    if (busy || (!revisionWritable && !canStartNewRevision) || displayMode === "diff") return
    autosaveRequestRef.current += 1
    const sourceVersion = draftVersions.find((version) => version.versionId === pickerSelectedId)
      ?? draftOnlyVersions.at(-1)
    const editingLatestWorking = displayMode === "edit"
      && (latestWorkingDraft === undefined || selectedVersionId === latestWorkingDraft.versionId)
    const nextHeading = editingLatestWorking ? heading : (sourceVersion?.heading ?? heading)
    const nextBody = editingLatestWorking ? draft : (sourceVersion?.body ?? draft)
    setBusy(true)
    setActionError(undefined)
    try {
      const current = canStartNewRevision
        ? await props.onEnsureRevision(committedHeading, props.body)
        : (displayMode === "edit" ? await persistCurrentDraft() : revisionRef.current)
          ?? await props.onEnsureRevision(committedHeading, props.body)
      if (current === undefined) throw new Error("无法创建章节修订草稿")
      const savedAtMs = current.updatedAtMs ?? Date.now()
      let persistedVersion: RevisionDraftVersion | undefined
      if (props.onAppendPersistedDraft !== undefined) {
        persistedVersion = await props.onAppendPersistedDraft({ revisionTaskId: current.revisionTaskId, heading: nextHeading, body: nextBody })
        if (persistedVersion !== undefined) {
          const persistedPrototype = fromPersistedDraftVersions([persistedVersion])[0]
          if (persistedPrototype !== undefined) {
            setDraftVersionChain((previous) => previous.some((version) => version.versionId === persistedPrototype.versionId)
              ? previous
              : [...previous, persistedPrototype])
          }
          setSelectedVersionId(persistedVersion.versionId)
        }
      } else {
        const nextChain = appendManualDraftVersion(draftVersionChain, {
          heading: nextHeading,
          body: nextBody,
          createdAtMs: savedAtMs,
        })
        const nextLatestId = nextChain.at(-1)?.versionId ?? latestVersionId
        setDraftVersionChain(nextChain)
        setSelectedVersionId(nextLatestId)
      }
      const workingHeading = persistedVersion?.heading ?? nextHeading
      const workingBody = persistedVersion?.body ?? nextBody
      setHeading(workingHeading)
      setDraft(workingBody)
      setDisplayMode("edit")
      setPane("draft")
      autosaveSnapshotRef.current = { heading: workingHeading, body: workingBody }
      setLastSavedAtMs(persistedVersion?.createdAtMs ?? savedAtMs)
      setDraftSaveState("saved")
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
      setDraftSaveState("error")
    } finally {
      setBusy(false)
    }
  }

  const runAfterSavingDraft = async (action: () => void | Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setActionError(undefined)
    try {
      await flushBeforeLeave()
      await action()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  saveDraftHandlerRef.current = async () => {
    if (canSaveSelectedDraft) await runAfterSavingDraft(() => {})
  }
  const invokeSaveDraft = useCallback((): Promise<void> => (
    saveDraftHandlerRef.current?.() ?? Promise.resolve()
  ), [])

  useEffect(() => {
    if (props.onSaveReady === undefined) return
    props.onSaveReady(invokeSaveDraft, canSaveSelectedDraft)
    return () => { props.onSaveReady?.(undefined, false) }
  }, [canSaveSelectedDraft, invokeSaveDraft, props.onSaveReady])

  const publish = async (): Promise<void> => {
    if (!canPublishDraft || revision === undefined || publishableVersion === undefined) return
    const label = publishableVersion.label
    const target = heading.trim() || revision.heading
    if (!window.confirm(`将「${target}」的草稿（${label}）发布为正文？确认后会保存当前编辑，并进行审核和章节入库。`)) return
    setPublishing(true)
    setBusy(true)
    setActionError(undefined)
    try {
      const current = await persistCurrentDraft()
      if (current === undefined) throw new Error("未找到当前章节的草稿")
      if (await props.onPublishRevision(current, publishableVersion.versionId)) {
        setSelectedOfficialVersionId(undefined)
        setPane("committed")
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setPublishing(false)
      setBusy(false)
    }
  }

  const retryGraphSync = async (): Promise<void> => {
    if (revision === undefined || busy) return
    setBusy(true)
    setActionError(undefined)
    try {
      const mode = revision.submissionMode ?? "direct"
      const next = await props.onSubmitRevision({
        revisionTaskId: revision.revisionTaskId,
        mode,
        forced: mode === "direct",
        ...(mode === "reviewed" && revision.review !== undefined ? { reviewId: revision.review.reviewId } : {}),
      })
      setRevision(next)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const embeddedReadingToolbar = props.dockToolbar
    ? <ChapterReadingToolbar
        variant="composer"
        preferences={readingPreferences}
        onReadingChange={updateReadingPreferences}
      />
    : null

  const editorChromeToggle = props.dockToolbar
    ? <ChapterEditorChromeToggle open={editorChromeOpen} onToggle={() => { setEditorChromeOpen((value) => !value); }} />
    : null

  const toolbar = props.dockToolbar ? null : <ChapterWorkspaceToolbar
    preferences={readingPreferences}
    paneLabel={graphSyncPending || pane === "committed" ? "正文" : "草稿"}
    wordCount={graphSyncPending || pane === "committed" ? countChapterCharacters(props.body) : activeWordCount}
    onReadingChange={updateReadingPreferences}
    statusHint={revisionStatusHint}
    error={actionError}
  />
  const revisionErrorBanner = props.dockToolbar && actionError !== undefined
    ? <div className="chapter-revision-error" role="alert">{actionError}</div>
    : null

  const restorePrototypeVersion = async (version: PrototypeDraftVersion): Promise<void> => {
    if (busy || !revisionWritable) return
    setBusy(true)
    setActionError(undefined)
    try {
      if (props.onRestorePersistedDraft !== undefined) {
        await props.onRestorePersistedDraft(version.versionId)
        setHeading(version.heading)
        setDraft(version.body)
        setPane("draft")
        setDisplayMode("edit")
        return
      }
      const current = revision ?? await props.onEnsureRevision(committedHeading, props.body)
      if (current === undefined) throw new Error("无法创建章节修订草稿")
      const next = await props.onUpdateRevision(current.revisionTaskId, version.heading, version.body)
      setRevision(next)
      setHeading(version.heading)
      setDraft(version.body)
      setPane("draft")
      setSelectedVersionId(version.versionId)
      setDisplayMode("edit")
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const selectDraftVersion = (versionId: string): void => {
    const version = draftVersions.find((item) => item.versionId === versionId)
    if (version === undefined) return
    if (pane === "committed") {
      setSelectedOfficialVersionId(versionId)
      return
    }
    if (versionId === selectedVersionId) return
    void runAfterSavingDraft(() => {
      setSelectedVersionId(versionId)
      const nextMode = draftDisplayModeForSelection(draftOnlyVersions, versionId)
      setDisplayMode(nextMode)
      if (nextMode === "edit") {
        setHeading(version.heading)
        setDraft(version.body)
        autosaveSnapshotRef.current = { heading: version.heading, body: version.body }
      }
    })
  }

  const enterDiffMode = (): void => {
    const head = draftVersions.find((version) => version.versionId === selectedVersionId) ?? draftVersions.at(-1)
    const baselineId = baselineDraftVersionId(draftVersions)
    const headId = head?.versionId === baselineId
      ? latestVersionId
      : (head?.versionId ?? latestVersionId)
    setDiffBaseVersionId(baselineId)
    setDiffHeadVersionId(headId)
    setDisplayMode("diff")
    setPane("draft")
  }

  const viewingVersion = pickerVersions.find((version) => version.versionId === pickerSelectedId)
    ?? pickerVersions.find((version) => version.versionId === selectedVersionId)
    ?? draftVersions.find((version) => version.versionId === selectedVersionId)
    ?? draftVersions.at(-1)
  const officialView = officialVersions.find((version) => version.versionId === pickerSelectedId)
    ?? officialVersions.find((version) => version.isCurrentOfficial === true)
    ?? officialVersions.at(-1)
  const committedBodyText = props.chapterIsUnpublished ? "" : officialView?.body ?? props.body

  const versionsPanel = <ChapterDraftVersionsPrototype
    versions={pickerVersions}
    latestVersionId={latestVersionId}
    selectedVersionId={pickerSelectedId}
    displayMode={displayMode}
    busy={busy}
    mutable={revisionWritable}
    canStartNewRevision={canStartNewRevision}
    kind={pickerKind}
    canSaveDraft={canSaveSelectedDraft}
    canPublishDraft={canPublishDraft}
    publishing={publishing}
    onSaveDraft={() => { void invokeSaveDraft() }}
    onPublishDraft={() => { void publish() }}
    onSelectVersion={selectDraftVersion}
    onEnterDiff={() => { void runAfterSavingDraft(enterDiffMode) }}
    onReturnEdit={() => {
      setSelectedVersionId(latestVersionId)
      setDisplayMode(draftDisplayModeForSelection(draftOnlyVersions, latestVersionId))
      setPane("draft")
    }}
    onRestore={restorePrototypeVersion}
    onCreateDraft={() => { void createNewDraftVersion() }}
  />

  const statusBarTitle = pane === "committed"
    ? committedHeading
    : displayMode === "view"
      ? (viewingVersion?.heading ?? heading)
      : displayMode === "diff"
        ? (draftVersions.find((version) => version.versionId === diffHeadVersionId)?.heading ?? heading)
        : heading
  const statusBarWordCount = pane === "committed"
    ? countChapterCharacters(props.body)
    : displayMode === "view"
      ? countChapterCharacters(viewingVersion?.body ?? draft)
      : displayMode === "diff"
        ? countChapterCharacters(draftVersions.find((version) => version.versionId === diffHeadVersionId)?.body ?? draft)
        : countChapterCharacters(draft)
  const editorStatusBar = props.dockToolbar
    ? <ChapterEditorStatusBar
        title={statusBarTitle}
        wordCount={statusBarWordCount}
        preferences={readingPreferences}
        showSaveTime={pane === "draft" && displayMode !== "diff"}
        saveState={draftSaveState}
        lastSavedAtMs={lastSavedAtMs}
      />
    : null

  const graphSyncAction = graphSyncPending
    ? <button
        type="button"
        className="chapter-edit-command"
        data-testid="chapter-graph-sync-action"
        disabled={busy || revision?.graphSyncStatus === "running"}
        onClick={() => { void retryGraphSync(); }}
      >
        <RotateCcw className={revision?.graphSyncStatus === "running" ? "revision-spin" : ""} size={14} />
        {revision?.graphSyncStatus === "failed" ? "重试图同步" : revision?.graphSyncStatus === "pending" ? "继续图同步" : "图同步中"}
      </button>
    : null

  return <article className="chapter-reader chapter-workspace">
    <header className="chapter-reader-header chapter-reader-header-compact">
      <div className="chapter-reader-topline">
        <span className={`mode-pill chapter-status-${pane}`}>
          {pane === "draft" ? <Sparkles size={12} /> : <BookOpenText size={12} />}
          {pane === "draft" ? "章节草稿" : props.chapterIsUnpublished ? "尚未发布" : "已提交章节"}
        </span>
        {versionsPanel !== null
          ? <div className="chapter-draft-versions-inline" data-testid="chapter-draft-versions-host">{versionsPanel}</div>
          : null}
        <div className="chapter-document-switch" data-testid="chapter-document-switch" role="tablist" aria-label="章节文档视图">
          <button
            type="button"
            role="tab"
            className={pane === "draft" ? "active" : ""}
            aria-selected={pane === "draft"}
            data-testid="chapter-document-draft"
            disabled={busy}
            onClick={() => { setPane("draft") }}
          >
            草稿
          </button>
          <button
            type="button"
            role="tab"
            className={pane === "committed" ? "active" : ""}
            aria-selected={pane === "committed"}
            data-testid="chapter-document-committed"
            disabled={busy}
            onClick={() => {
              if (pane !== "committed") void runAfterSavingDraft(() => { setPane("committed") })
            }}
          >
            正文
          </button>
        </div>
        {graphSyncAction}
      </div>
    </header>
    {revisionErrorBanner}
    {pane === "committed"
      ? <div className="chapter-document-pane-committed-shell" data-testid="chapter-document-pane-committed" role="tabpanel">
          <div className={`chapter-committed-body-shell${props.dockToolbar ? " chapter-editor-surface" : ""}`}>
            {props.dockToolbar
              ? <>
                  {editorChromeToggle}
                  <ChapterEditorChromePanel open={editorChromeOpen}>{embeddedReadingToolbar}</ChapterEditorChromePanel>
                </>
              : embeddedReadingToolbar}
            <div
              className="chapter-body chapter-workspace-pane"
              style={{
                ...chapterBodyStyle(readingPreferences),
                ...(props.dockToolbar ? { paddingRight: CHAPTER_EDITOR_TOOLBAR_LANE + CHAPTER_EDITOR_SCROLLBAR_WIDTH + 16 } : {}),
              }}
            >
              {committedBodyText.length === 0
                ? <p className="empty-paragraph">{props.chapterIsUnpublished ? "本章尚未发布正文。" : "当前章节没有正文内容。"}</p>
                : committedBodyText.split(/\n{2,}/u).map((paragraph, index) => (
                  <p key={`${String(index)}-${paragraph.slice(0, 12)}`}>{paragraph}</p>
                ))}
            </div>
          </div>
        </div>
      : <div className="chapter-draft-pane" data-testid="chapter-document-pane-draft" role="tabpanel">
          {displayMode === "diff"
            ? <ChapterDraftDiffView
                versions={draftVersions}
                baseVersionId={diffBaseVersionId}
                headVersionId={diffHeadVersionId}
                onBaseVersionChange={setDiffBaseVersionId}
                onHeadVersionChange={setDiffHeadVersionId}
              />
            : <>
                {displayMode === "view"
                  ? <div className="chapter-draft-view-banner" data-testid="chapter-draft-view-banner">
                      {viewingVersion !== undefined && isCoveringDraft(viewingVersion)
                        ? "此草稿已覆盖为当前正文（只读）。创建新草稿可继续修改。"
                        : `正在查看 ${viewingVersion?.label ?? "历史版本"}（只读）。选择最新未覆盖草稿可继续编辑。`}
                    </div>
                  : null}
                <div className={`chapter-draft-editor-shell${props.dockToolbar ? " chapter-editor-surface" : ""}`}>
                  {props.dockToolbar
                    ? <>
                        {editorChromeToggle}
                        <ChapterEditorChromePanel open={editorChromeOpen}>
                          <label className="chapter-editor-chrome-title">
                            <span className="sr-only">章节标题</span>
                            <input
                              placeholder="章节标题"
                              value={displayMode === "view" ? (viewingVersion?.heading ?? heading) : heading}
                              maxLength={180}
                              readOnly={!editableDraft || busy}
                              onChange={(event) => {
                                setHeading(event.target.value)
                              }}
                            />
                          </label>
                          {embeddedReadingToolbar}
                        </ChapterEditorChromePanel>
                      </>
                    : <>
                        <label className="revision-title-field chapter-draft-title-field">
                          <span>章节标题</span>
                          <input
                            value={displayMode === "view" ? (viewingVersion?.heading ?? heading) : heading}
                            maxLength={180}
                            readOnly={!editableDraft || busy}
                            onChange={(event) => { setHeading(event.target.value) }}
                          />
                        </label>
                        {embeddedReadingToolbar}
                      </>}
                  <Editor
                    height="100%"
                    language="markdown"
                    theme={WORLDSEED_EDITOR_THEME}
                    value={displayMode === "view" ? (viewingVersion?.body ?? draft) : draft}
                    onChange={(value: string | undefined) => {
                      if (!editableDraft || busy) return
                      setDraft(value ?? "")
                    }}
                    beforeMount={(monaco) => { ensureWorldseedEditorTheme(monaco); }}
                    onMount={(editorInstance, monaco) => {
                      chapterEditorLayoutCleanupRef.current?.()
                      chapterEditorRef.current = editorInstance
                      monacoRef.current = monaco
                      if (!props.dockToolbar) return
                      let raf = 0
                      const apply = (): void => {
                        if (raf !== 0) return
                        raf = window.requestAnimationFrame(() => {
                          raf = 0
                          syncChapterEditorWrap(editorInstance, monaco, chapterEditorWrapColumnsRef)
                        })
                      }
                      chapterEditorWrapColumnsRef.current = -1
                      apply()
                      const disposeLayout = editorInstance.onDidLayoutChange(apply).dispose
                      chapterEditorLayoutCleanupRef.current = () => {
                        if (raf !== 0) window.cancelAnimationFrame(raf)
                        disposeLayout()
                      }
                    }}
                    options={{
                      readOnly: !editableDraft || busy,
                      minimap: { enabled: false },
                      fontSize: readingPreferences.fontSize,
                      lineHeight: Math.round(readingPreferences.fontSize * 1.65),
                      fontFamily: chapterBodyStyle(readingPreferences).fontFamily ?? "JetBrains Mono, Consolas, monospace",
                      wordWrap: props.dockToolbar ? "bounded" : "on",
                      padding: { top: 12, bottom: 12 },
                      scrollBeyondLastLine: false,
                      renderLineHighlight: "gutter",
                      overviewRulerBorder: false,
                      unicodeHighlight: {
                        ambiguousCharacters: false,
                        invisibleCharacters: false,
                        nonBasicASCII: false,
                      },
                      ...(props.dockToolbar
                        ? {
                            scrollbar: {
                              verticalScrollbarSize: CHAPTER_EDITOR_SCROLLBAR_WIDTH,
                              horizontalScrollbarSize: 6,
                              verticalSliderSize: 4,
                              horizontalSliderSize: 4,
                              useShadows: false,
                            },
                          }
                        : {}),
                    }}
                  />
                </div>
              </>}
        </div>}
    {editorStatusBar}
    {toolbar}
    {pane === "draft" && revision?.status === "ready_to_submit" && revision.review !== undefined && canReviseLatestDraft && !draftDirty && !publishing
      ? <ChapterReviewResults
          issues={(revision?.review?.issues ?? []).map(toRevisionIssue)}
          recommendation={revision?.review?.recommendation}
        />
      : null}
  </article>
}

function ChapterReviewResults(props: {
  issues: readonly RevisionIssue[]
  recommendation: NonNullable<ChapterRevision["review"]>["recommendation"] | undefined
}): React.JSX.Element {
  const rejected = props.recommendation === "material_conflict"
  return <aside className="chapter-review-results" data-testid="chapter-review-results">
    <div className="revision-advisory-callout">
      <AlertTriangle size={14} />
      <div>
        <strong>{rejected ? "审核驳回" : "审核完成"} · 发现 {String(props.issues.length)} 条问题</strong>
        <p>{rejected
          ? "当前草稿存在设定或逻辑冲突，不能提交正文。请更新剧情梗概、大纲和草稿后重新审核。"
          : "当前草稿已通过审核，可提交入库。"}</p>
      </div>
    </div>
    {props.issues.length === 0
      ? null
      : props.issues.map((issue) => (
        <article className="revision-issue" key={issue.location}>
          <div className="revision-issue-title">
            <span className="revision-issue-severity"><AlertTriangle size={12} /> {issue.severity}</span>
            <strong>{issue.category}</strong>
            <small>{issue.location}</small>
          </div>
          <p>{issue.summary}</p>
        </article>
      ))}
  </aside>
}

function resolveEditorDraftVersions(input: Readonly<{
  chapterIsUnpublished?: boolean
  persisted?: readonly RevisionDraftVersion[]
  committedHeading: string
  committedBody: string
}>): PrototypeDraftVersion[] {
  if (input.persisted !== undefined && input.persisted.length > 0) {
    return fromPersistedDraftVersions(input.chapterIsUnpublished
      ? input.persisted.filter((version) => version.source !== "baseline")
      : input.persisted)
  }
  if (input.chapterIsUnpublished) return []
  return buildPrototypeDraftVersions({
    committedHeading: input.committedHeading,
    committedBody: input.committedBody,
  })
}

function resolveInitialDraftView(input: Readonly<{
  chapterIsUnpublished?: boolean
  persisted?: readonly RevisionDraftVersion[]
  committedHeading: string
  committedBody: string
}>): Readonly<{
  versions: PrototypeDraftVersion[]
  selectedVersionId: string
  displayMode: DraftDisplayMode
}> {
  const versions = resolveEditorDraftVersions(input)
  const drafts = versions.filter((version) => version.source !== "baseline")
  const selectedVersionId = preferredWorkingDraftId(drafts)
    ?? versions.at(-1)?.versionId
    ?? COMMITTED_DRAFT_VERSION_ID
  return {
    versions,
    selectedVersionId,
    displayMode: draftDisplayModeForSelection(drafts, selectedVersionId),
  }
}

function baselineDraftVersionId(versions: readonly PrototypeDraftVersion[]): string {
  return versions.find((version) => version.source === "baseline")?.versionId
    ?? versions[0]?.versionId
    ?? COMMITTED_DRAFT_VERSION_ID
}

function resolveDraftBody(
  body: string,
  revisionContent: string | undefined,
  persisted?: readonly RevisionDraftVersion[],
): string {
  const latestPersisted = persisted?.find((version) => version.isLatest) ?? persisted?.at(-1)
  if (latestPersisted !== undefined) return latestPersisted.body
  if (revisionContent !== undefined && revisionContent.length > 0) return revisionContent
  return body
}

function countChapterCharacters(text: string): number {
  return text.replace(/\s+/gu, "").length
}
