import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { defaultProjectSettings } from "@starseafolio/config"
import type { ChapterWorkflowGate, RuntimeMetricsSnapshot, SynopsisConversationStreamSnapshot } from "@starseafolio/contracts"

import { invokeBackend } from "../src/api/client.js"
import { MobileWorkbenchNavigation } from "../src/components/MobileWorkbenchNavigation.js"
import { EditorArea } from "../src/features/editor/EditorArea.js"
import { ChapterWorkspaceRail } from "../src/features/editor/ChapterWorkspaceRail.js"
import { isMarkdownDocumentPath, MarkdownSidePanel } from "../src/features/editor/MarkdownSidePanel.js"
import { ChapterBrowseDetailRail, ChapterWorkflowStageList, formatArtifactWriteStatus } from "../src/features/editor/ChapterBrowseDetailRail.js"
import { SynopsisConversationComposer } from "../src/features/editor/SynopsisConversationComposer.js"
import { ChapterWorkspaceToolbar } from "../src/features/editor/ChapterWorkspaceToolbar.js"
import { ChapterDraftVersionsPrototype } from "../src/features/editor/ChapterDraftVersionsPrototype.js"
import { CreationDeskProgressReview } from "../src/features/editor/CreationDeskProgressReview.js"
import { ProcessPanel, RightRail } from "../src/features/status/RightRail.js"
import { DeductionTasksPanel } from "../src/features/status/DeductionTasksPanel.js"
import { RightPanelViewport } from "../src/features/status/RightPanelViewport.js"
import { GraphRevisionTasksPanel, StageRecordPanel } from "../src/features/status/GraphRevisionTasksPanel.js"
import { HistoryPanel } from "../src/features/status/HistoryPanel.js"
import { TaskCheckpointDialog, resolveCheckpointPauseReason, isCheckpointResumeAlreadyProgressed } from "../src/features/status/TaskCheckpointPrototype.js"
import { ProjectSettingsDialog } from "../src/features/settings/ProjectSettingsDialog.js"
import { ModelConfigurationDialog } from "../src/features/settings/ModelConfigurationDialog.js"
import {
  mergeGraphSlices,
  shouldMonitorChapterRevision,
} from "../src/app/App.js"
import { isChapterGraphSyncBlocking, shouldAutoEnsureChapterRevision } from "../src/features/editor/chapter-workspace-types.js"
import {
  buildGraphLevelsForLayout,
  GraphContentView,
  graphContentLabel,
  graphFieldLabel,
  WorldGraph,
} from "../src/features/status/WorldGraph.js"

vi.mock("@monaco-editor/react", () => ({
  Editor: (props: { value: string; options?: { readOnly?: boolean } }) => React.createElement(
    "div",
    {
      "data-testid": "mock-monaco-editor",
      "data-readonly": String(props.options?.readOnly ?? false),
    },
    props.value,
  ),
  loader: { config: () => {} },
}))

vi.mock("monaco-editor", () => ({
  editor: {
    defineTheme: () => {},
    setTheme: () => {},
  },
}))

vi.mock("monaco-editor/esm/vs/editor/editor.worker?worker", () => ({
  default: class {},
}))

vi.mock("../src/monaco.js", () => ({
  WORLDSEED_EDITOR_THEME: "worldseed-dark",
  ensureWorldseedEditorTheme: () => {},
}))

vi.mock("sigma", () => ({
  default: class MockSigma {
    public on(): void {}
    public kill(): void {}
    public refresh(): void {}
  },
}))

function renderPortaledHtml(element: React.ReactElement): string {
  if (typeof document === "undefined") {
    return renderToStaticMarkup(element)
  }
  const mount = document.createElement("div")
  document.body.appendChild(mount)
  const root = createRoot(mount)
  act(() => { root.render(element) })
  const html = document.body.innerHTML
  act(() => { root.unmount() })
  mount.remove()
  return html
}

function editorDefaults(overrides: Partial<React.ComponentProps<typeof EditorArea>> = {}): React.ComponentProps<typeof EditorArea> {
  return {
    selectedPath: undefined,
    content: "",
    chapterBody: "",
    dirty: false,
    readOnly: false,
    running: false,
    prompt: "",
    descriptionRule: "",
    proseRule: "",
    novelMajorCategoryRulePath: "表现输出/小说大类规则/爽文.md",
    novelSubcategoryRulePath: "表现输出/小说次大类规则/飞卢.md",
    minimumWordCount: "2000",
    maximumWordCount: "3000",
    wordCountValid: true,
    descriptionRules: ["表现输出/描写规则/近景跟随.md"],
    proseRules: ["表现输出/笔风规则/克制叙述.md"],
    novelMajorCategoryRules: ["表现输出/小说大类规则/爽文.md", "表现输出/小说大类规则/传统文学.md"],
    novelSubcategoryRules: ["表现输出/小说次大类规则/飞卢.md", "表现输出/小说次大类规则/起点.md"],
    boundaryPace: "advance_allowed",
    causalityFocus: "auto",
    onContentChange: vi.fn(),
    onHome: vi.fn(),
    onPromptChange: vi.fn(),
    onDescriptionRuleChange: vi.fn(),
    onProseRuleChange: vi.fn(),
    onNovelMajorCategoryRuleChange: vi.fn(),
    onNovelSubcategoryRuleChange: vi.fn(),
    onMinimumWordCountChange: vi.fn(),
    onMaximumWordCountChange: vi.fn(),
    onBoundaryPaceChange: vi.fn(),
    onCausalityFocusChange: vi.fn(),
    modelProfiles: [{
      id: "model-1",
      name: "测试模型",
      model: "test-model",
      baseUrl: "http://localhost",
      credentialRef: "cred-1",
      apiKey: "",
      hasApiKey: true,
      reasoningEffort: "medium",
    }],
    activeModelProfileId: "model-1",
    onActiveModelIdChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    onSave: vi.fn(),
    onRun: vi.fn(),
    onEnsureRevision: vi.fn(async () => undefined),
    onUpdateRevision: vi.fn(async () => { throw new Error("updateRevision not mocked") }),
    onPublishRevision: vi.fn(async () => false),
    onSubmitRevision: vi.fn(async () => { throw new Error("submitRevision not mocked") }),
    onRetireRevision: vi.fn(async () => { throw new Error("retireRevision not mocked") }),
    projectId: "project-test",
    workspaceRootRef: "C:\\Worldseed\\test",
    synopsisSession: undefined,
    synopsisMessages: [],
    synopsisBusy: false,
    onSynopsisSend: vi.fn(async () => {}),
    onOpenSynopsisFile: vi.fn(),
    ...overrides,
  }
}

function runtimeMetricsFixture(modelCalls: number, inputTokens: number, outputTokens: number, kvRate = 0): RuntimeMetricsSnapshot {
  return {
    taskId: "task-runtime",
    capturedAtMs: 10,
    metrics: [
      { metricId: "model_calls", label: "模型调用", scope: "turn_window", unit: "count", current: modelCalls, limit: 400, cumulative: modelCalls, state: "normal", blocking: false, resettable: true, resetMode: "new_window", resetGeneration: 0, lastResetAt: null, description: "调用窗口" },
      { metricId: "input_tokens", label: "输入 Token", scope: "turn_window", unit: "tokens", current: inputTokens, limit: null, cumulative: inputTokens, state: "fixed", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "输入累计" },
      { metricId: "output_tokens", label: "输出 Token", scope: "turn_window", unit: "tokens", current: outputTokens, limit: null, cumulative: outputTokens, state: "fixed", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "输出累计" },
      { metricId: "wall_time", label: "执行时间", scope: "turn_window", unit: "milliseconds", current: 60_000, limit: 120_000, cumulative: 60_000, state: "normal", blocking: false, resettable: true, resetMode: "new_window", resetGeneration: 0, lastResetAt: null, description: "执行时间" },
      { metricId: "context_tokens", label: "活动上下文", scope: "context_window", unit: "tokens", current: 100_000, limit: 970_000, cumulative: 100_000, state: "normal", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "活动上下文" },
      { metricId: "retrieval_rounds", label: "当前阶段检索轮次", scope: "phase", unit: "count", current: 1, limit: 10, cumulative: null, state: "normal", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "检索轮次" },
      { metricId: "compression_generation", label: "上下文压缩代次", scope: "context_window", unit: "generation", current: 1, limit: null, cumulative: 1, state: "fixed", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "压缩代次" },
      { metricId: "kv_cache_hit_rate", label: "KV 缓存命中率", scope: "task_total", unit: "ratio", current: kvRate, limit: null, cumulative: kvRate, state: "fixed", blocking: false, resettable: false, resetMode: "provider_fixed", resetGeneration: 0, lastResetAt: null, description: "缓存命中" },
    ],
  }
}

describe("renderer workbench UI contract", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("shows chapter information, synopsis, outline, and body as selectable detail tabs", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterBrowseDetailRail, {
      projectId: "project-1",
      workspaceRootRef: "workspace",
      chapter: { sequence: 1, label: "第一章 测试" },
      onOpenBody: vi.fn(),
    }))

    expect(html).toContain('role="tablist"')
    expect(html).toContain('data-testid="chapter-detail-tab-info"')
    expect(html).toContain('data-testid="chapter-detail-tab-synopsis"')
    expect(html).toContain('data-testid="chapter-detail-tab-outline"')
    expect(html).toContain('data-testid="chapter-detail-tab-body"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain("章节信息")
    expect(html).toContain("剧情梗概")
    expect(html).toContain("剧情细纲")
    expect(html).not.toContain("大纲/人物准备")
    expect(html).not.toContain("梗概已确认，细纲")
    expect(html).not.toContain(">梗概</button>")
    expect(html).not.toContain(">大纲</button>")
    expect(html).not.toContain('data-testid="chapter-browse-synopsis"')
    expect(html).not.toContain('data-testid="chapter-browse-outline"')
    expect(html).not.toContain('data-testid="chapter-browse-body"')
  })

  it("renders volume details in the chapter sidebar with a chapter-list back action", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterBrowseDetailRail, {
      projectId: "project-1",
      workspaceRootRef: "workspace",
      chapter: undefined,
      volume: {
        folderName: "第一卷 待命名",
        chapters: [{ sequence: 1, label: "第一章 待命名", volumeFolderName: "第一卷 待命名" }],
      },
      backLabel: "返回章节列表",
      onBack: vi.fn(),
      onOpenBody: vi.fn(),
    }))

    expect(html).toContain('data-mode="volume"')
    expect(html).toContain("第一卷 待命名")
    expect(html).toContain('data-testid="chapter-browse-volume-hooks"')
    expect(html).toContain('data-testid="chapter-browse-volume-info"')
    expect(html).toContain('data-testid="chapter-browse-volume-storyline"')
    expect(html).toContain('data-testid="volume-detail-tab-synopsis"')
    expect(html).toContain('data-testid="chapter-browse-back"')
    expect(html).toContain("返回章节列表")
  })

  it("combines workflow status and write history into one row per chapter stage", () => {
    const workflowGate: ChapterWorkflowGate = {
      chapterSequence: 1,
      synopsis: {
        ready: true,
        confirmed: false,
        contentState: "ai_written",
        markdown: "梗概",
        writeCount: 1,
      },
      outline: {
        ready: true,
        contentState: "manual_modified",
        markdown: "细纲",
        writeCount: 3,
      },
      draft: { contentState: "empty" },
      body: { markdown: "", writeCount: 0 },
      readyForDraft: true,
      blockedReasons: [],
    }

    const html = renderToStaticMarkup(React.createElement(ChapterWorkflowStageList, { workflowGate }))

    expect(html).toContain('data-testid="chapter-workflow-stage-list"')
    expect(html).not.toContain("chapter-artifact-write-counts")
    expect(html.match(/<li/g)).toHaveLength(4)
    expect(html).toContain("AI 已写入 · 首次写入")
    expect(html).toContain("人工已修改 · 已更新 2 次")
    expect(html).toContain("草稿")
    expect(html).toContain("正文")
    expect(html).toContain("未完成 · 未写入")
    expect(formatArtifactWriteStatus(1)).toBe("首次写入")
    expect(formatArtifactWriteStatus(3)).toBe("已更新 2 次")
  })

  it("edits actual unpublished drafts at an intended body path without an official version", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第三章 尚未发布.md",
      openedDocumentPath: "章节正文/第三章 尚未发布.md",
      chapter: { chapterId: "chapter-3", sourceId: "source-3" },
      chapterIsUnpublished: true,
      persistedDraftVersions: [
        { versionId: "draft-1", projectId: "project-1", revisionTaskId: "revision-3", source: "agent", label: "v1", heading: "讨论标题", body: "讨论草稿", bodyDigest: "d1", createdAtMs: 1, isLatest: false },
        { versionId: "draft-2", projectId: "project-1", revisionTaskId: "revision-3", source: "manual", label: "v2", heading: "人工标题", body: "人工草稿", bodyDigest: "d2", createdAtMs: 2, isLatest: false },
        { versionId: "draft-3", projectId: "project-1", revisionTaskId: "revision-3", source: "workflow", label: "v3", heading: "流程标题", body: "流程工具生成的草稿", bodyDigest: "d3", createdAtMs: 3, isLatest: true },
      ],
    })))
    expect(html).toContain("流程标题")
    expect(html).toContain('data-readonly="false"')
    expect(html).toContain("流程工具生成的草稿")
    expect(html).toContain("草稿 · v1 · 讨论agent")
    expect(html).toContain("草稿 · v2 · 人工")
    expect(html).toContain("草稿 · v3 · 正文推演")
    for (const source of ["agent", "manual", "workflow"]) expect(html).toContain(`chapter-version-mark-${source}`)
    expect(html).toContain('data-testid="chapter-document-committed"')
    expect(html).not.toContain('data-testid="chapter-document-pane-committed"')
    expect(html).not.toContain("当前正文")
    expect(html).not.toContain("proto-v0")
  })

  it("hides document editing actions in the conversation toolbar", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ onCreateDraft: vi.fn(async () => {}) })))
    expect(html).not.toContain('data-testid="editor-create-first-draft"')
    expect(html).not.toContain('aria-label="保存"')
  })

  it("keeps writing settings in the Android composer without duplicating them in mobile navigation", () => {
    const navigation = { pane: "editor", chaptersActive: false, onDiscussion: vi.fn(), onChapters: vi.fn(), onDirectory: vi.fn(), onTools: vi.fn() } as const
    const android = renderToStaticMarkup(React.createElement(MobileWorkbenchNavigation, navigation))
    expect(android).not.toContain("写作设置")
    for (const label of ["讨论", "章节", "目录", "工具"]) expect(android).toContain(`<span>${label}</span>`)
    const mobileWeb = renderToStaticMarkup(React.createElement(MobileWorkbenchNavigation, { ...navigation, onWritingSettings: vi.fn() }))
    expect(mobileWeb).toContain("写作设置")

    const actions = { onBrowseChapters: vi.fn(), onToggleRightPanel: vi.fn(), onCreateLocalDraft: vi.fn(async () => {}) }
    const discussion = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ ...actions, useMobileNavigation: true })))
    expect(discussion).not.toContain('class="editor-tabs"')
    expect(discussion).toContain("写作设置")
    const desktop = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults(actions)))
    expect(desktop).toContain('class="editor-tabs"')
    expect(desktop).toContain('data-testid="editor-tab-chapters"')
  })

  it("keeps Android chapter creation and document saving accessible outside discussion", () => {
    const options = { useMobileNavigation: true, onBrowseChapters: vi.fn(), onToggleRightPanel: vi.fn(), onCreateLocalDraft: vi.fn(async () => {}) }
    const chapters = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ ...options, browseChapters: true })))
    expect(chapters).toContain("新建章节")
    expect(chapters).not.toContain('data-testid="editor-tab-chapters"')
    expect(chapters).not.toContain('data-testid="editor-toggle-right-panel"')
    const document = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ ...options, selectedPath: "设定集/甲.md" })))
    expect(document).toContain('aria-label="保存"')
  })

  it("shows every opened file with an independent close control and unsaved indicator", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "设定集/甲.md",
      openedDocuments: [{ path: "设定集/甲.md", dirty: true }, { path: "参考文件/乙.md", dirty: false }],
      onSelectDocument: vi.fn(),
      onCloseDocument: vi.fn(),
    })))
    expect(html).toContain('aria-label="打开 设定集/甲.md"')
    expect(html).toContain('aria-label="打开 参考文件/乙.md"')
    expect(html).toContain('aria-label="关闭 设定集/甲.md"')
    expect(html).toContain('aria-label="关闭 参考文件/乙.md"')
    expect(html).toContain('aria-label="未保存"')
    expect(html).toContain('class="editor-file-tab active"')
  })

  it.each([false, true])("shows the right sidebar toggle with expanded=%s", (rightPanelOpen) => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ rightPanelOpen, onToggleRightPanel: vi.fn() })))
    expect(html).toContain('data-testid="editor-toggle-right-panel"')
    expect(html).toContain(`aria-expanded="${String(rightPanelOpen)}"`)
    expect(html).toContain(`aria-label="${rightPanelOpen ? "收起右侧栏" : "展开右侧栏"}"`)
  })

  it.each(["章节正文/第一章 [剧情梗概].md", "章节正文/第一章 [剧情细纲].md"])("offers first manual draft creation on %s", (selectedPath) => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({ selectedPath, onCreateDraft: vi.fn(async () => {}) })))
    expect(html).toContain('data-testid="editor-create-first-draft"')
    expect(html).toContain("新建草稿")
    expect(html).toContain('aria-label="保存"')
  })

  it("hides first draft creation when actual drafts already exist", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      onCreateDraft: vi.fn(async () => {}),
      persistedDraftVersions: [{ versionId: "draft-1", projectId: "project-1", revisionTaskId: "revision-1", source: "manual", label: "v1", heading: "第一章", body: "人工草稿", bodyDigest: "d1", createdAtMs: 1, isLatest: true }],
    })))
    expect(html).not.toContain('data-testid="editor-create-first-draft"')
  })

  it("does not invent a version for an unpublished chapter without drafts", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第三章 尚未发布.md",
      chapterIsUnpublished: true,
      persistedDraftVersions: [],
    })))
    expect(html).toContain("暂无草稿")
    expect(html).not.toContain("当前正文")
    expect(html).not.toContain('role="option"')
    expect(html).toContain('data-testid="chapter-document-committed"')
    expect(html).not.toContain('data-testid="chapter-document-pane-committed"')
  })

  it("keeps an intentionally empty persisted draft instead of using fallback body content", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第三章 尚未发布.md",
      chapterIsUnpublished: true,
      chapterBody: "不得回填的旧正文",
      persistedDraftVersions: [{ versionId: "draft-empty", projectId: "project-1", revisionTaskId: "revision-3", source: "manual", label: "v1", heading: "空草稿", body: "", bodyDigest: "d", createdAtMs: 1, isLatest: true }],
    })))
    expect(html).not.toContain("不得回填的旧正文")
    expect(html).toContain("空草稿")
  })

  it("hides a legacy start_turn choice when strict chapter workflow is active", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisMessages: [{ messageId: "message-1", sessionId: "session-1", role: "assistant", content: "梗概已准备好", createdAtMs: 1, choices: [{ label: "开始推演", action: "start_turn" }] }],
    })))
    expect(html).not.toContain("调用正文推演工具")
    expect(html).not.toContain("开始推演")
  })

  it("renders the creation desk as a full-height conversation workspace", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults()))

    expect(html).toContain("data-testid=\"synopsis-conversation\"")
    expect(html).toContain("creation-desk-workspace")
    expect(html).toContain("剧情梗概讨论")
    expect(html).toContain("data-testid=\"creation-desk-toolbar\"")
    expect(html).toContain("data-testid=\"creation-desk-goals-trigger\"")
    expect(html).toContain("data-testid=\"creation-desk-advanced-trigger\"")
    expect(html).toContain("data-testid=\"creation-desk-token-metrics\"")
    expect(html).toContain("data-testid=\"creation-desk-model-quick\"")
    expect(html).toContain("data-testid=\"creation-desk-send\"")
    expect(html).not.toContain("data-testid=\"creation-desk-start-turn\"")
    expect(html).not.toContain("创作台首页")
    expect(html).not.toContain("从本轮输入开始")
    expect(html).toContain("近景跟随.md")
    expect(html).toContain("克制叙述.md")
    expect(html).toContain("小说大类")
    expect(html).toContain("小说次大类")
    expect(html).toContain('value="表现输出/小说大类规则/爽文.md" selected')
    expect(html).toContain('value="表现输出/小说次大类规则/飞卢.md" selected')
    expect(html).toContain("传统文学.md")
    expect(html).toContain("起点.md")
    expect(html).toContain("2000")
    expect(html).toContain("3000")
    expect(html).toContain("边界节奏")
    expect(html).toContain("可推进（仍贴梗概）")
    expect(html).toContain("因果焦点")
    expect(html).toContain("自动")
    expect(html).not.toContain("data-testid=\"creation-desk-jump-latest\"")
  })

  it("keeps thinking, search, and edit details unmounted while collapsed", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisMessages: [{
        messageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        role: "assistant",
        content: "正式输出正文。",
        thinkingRounds: [{ round: 1, text: "先想检索范围。" }],
        searching: [{ query: "Sakura 词条", status: "completed", round: 1 }],
        toolRuns: [{
          runId: "run-bash-1",
          name: "bash",
          action: "invoke",
          arguments: JSON.stringify({ command: "dir /b" }),
          status: "completed",
          round: 1,
          resultSummary: "exit=0\nimported.txt",
        }],
        editing: [{
          path: "章节正文/第一章 [剧情梗概].md",
          kind: "synopsis",
          status: "completed",
          summary: "已写入梗概",
        }],
        createdAtMs: 2,
      }],
    })))

    expect(html).toContain("data-testid=\"agent-stream-activity\"")
    expect(html).toContain("思考与工具")
    expect(html).toContain("thinking · run 1 · searched 1 · edited 1")
    expect(html).not.toContain("agent-stream-activity-body")
    expect(html).not.toContain("先想检索范围。")
    expect(html).not.toContain("Sakura 词条")
    expect(html).not.toContain("dir /b")
    expect(html).not.toContain("已写入梗概")
    expect(html).toContain("正式输出正文。")
    expect(html).not.toMatch(/agent-stream-activity[^>]*\sopen/)
    expect(html).not.toMatch(/agent-stream-block (?:thinking|searching|running|editing|resulting)[^>]*\sopen/)
  })

  it("keeps the thinking and tools panel collapsed while a response is streaming", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisBusy: true,
    })))

    expect(html).toMatch(/<details class="agent-stream-activity is-live" data-testid="agent-stream-activity">/)
    expect(html).toContain("进行中")
    expect(html).not.toContain("agent-stream-activity-body")
    expect(html).not.toContain("深度思考中…")
    expect(html).not.toMatch(/agent-stream-activity[^>]*\sopen/)
  })

  it.each([
    { state: "awaiting first activity", stream: {}, expected: "正在生成正式回复…" },
    { state: "partial structured payload only", stream: { content: '{"assistantMessage":' }, expected: "正在生成正式回复…" },
    { state: "thinking before output", stream: { thinking: "核对章节梗概" }, expected: "正在整理正式回复…" },
    { state: "background task before output", stream: { compacting: true }, expected: "后台任务进行中；正式回复稍后给出…" },
    { state: "visible preview", stream: { content: "章节梗概已经读完。" }, expected: null },
    { state: "finalizing without a preview", stream: { status: "completed" }, expected: null },
  ] satisfies { state: string; stream: Partial<SynopsisConversationStreamSnapshot>; expected: string | null }[])("shows the correct single reply placeholder for $state", ({ stream, expected }) => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisBusy: true,
      synopsisStream: {
        status: "running", thinking: "", thinkingRounds: [], content: "", searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: 1, ...stream,
      },
    })))
    const placeholders = html.match(/正在(?:生成|整理)正式回复…|后台任务进行中；正式回复稍后给出…/gu) ?? []
    expect(placeholders).toEqual(expected === null ? [] : [expected])
  })

  it("keeps style review details collapsed in both live and historical messages", () => {
    const run = { runId: "style-review", name: "review_draft_style", action: "invoke" as const }
    const live = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisBusy: true,
      synopsisStream: {
        status: "running", thinking: "", thinkingRounds: [], searching: [], editing: [],
        toolRuns: [{ ...run, status: "running" }], todos: [], compacting: false, updatedAtMs: 1,
        content: "草稿已保存。", proceedProgress: { stage: "draft_discuss", status: "running" },
      },
    })))
    expect(live).toContain("文风审核中")
    expect(live).toContain("思考与工具")
    expect(live).toContain("进行中")
    expect(live).not.toContain('data-testid="draft-style-review"')
    const history = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisMessages: [{
        messageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        role: "assistant", content: "草稿已保存。", createdAtMs: 2,
        toolRuns: [{ ...run, status: "completed", resultSummary: "去 AI 味审核建议修改（v1）。" }],
      }],
    })))
    expect(history).toContain("思考与工具")
    expect(history).not.toContain('data-testid="draft-style-review"')
    expect(history).not.toContain("去 AI 味审核建议修改（v1）。")
  })

  it("hides completed and partially streamed protocol blocks from the discussion preview", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisBusy: true,
      synopsisStream: {
        status: "running", thinking: "", thinkingRounds: [], searching: [], editing: [],
        toolRuns: [], todos: [], compacting: false, updatedAtMs: 1,
        content: "可见预览\n<goal-proposals>内部目标数据</goal-proposals>\n<creative-choices>流式内部选项",
      },
    })))

    expect(html).toContain("可见预览")
    expect(html).not.toMatch(/goal-proposals|creative-choices|内部目标数据|流式内部选项/u)
  })

  it("leaves the next writing chapter to ordinary Agent conversation after publishing", () => {
    const sent: Array<{ message: string; options?: Readonly<Record<string, unknown>> }> = []
    const html = renderToStaticMarkup(React.createElement(SynopsisConversationComposer, {
      projectId: "11111111-1111-4111-8111-111111111111",
      workspaceRootRef: "ws",
      session: {
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        chapterSequence: 2,
        synopsisPath: "章节正文/第一卷 待命名/第二章 [剧情梗概].md",
        title: "第二章",
        focusKind: "chapter_body",
        status: "active",
        createdAtMs: 1,
        updatedAtMs: 2,
        volumeLifecycle: {
          phase: "writing",
          stages: [{ phase: "writing", label: "开始编撰", status: "current" }],
          chapterCount: 1,
          chapterLimit: 12,
          wordCount: 0,
          targetWordCount: 0,
          subplotCount: 1,
          subplotLimit: 6,
          ended: false,
          revision: false,
        },
      },
      focusChapters: [
        { sequence: 1, label: "第一章 雨夜来信", bodyPath: "章节正文/第一卷 待命名/第一章 雨夜来信.md" },
        { sequence: 2, label: "第二章" },
      ],
      messages: [], busy: false, running: false,
      onSend: async (message, options) => { sent.push({ message, options }) },
      onRefreshChoices: async () => {}, onPromoteStaging: async () => {}, onStartTurn: () => {},
      descriptionRule: "", proseRule: "", minimumWordCount: "2000", maximumWordCount: "3000", wordCountValid: true,
      descriptionRules: [], proseRules: [], novelMajorCategoryRulePath: "", novelSubcategoryRulePath: "",
      novelMajorCategoryRules: [], novelSubcategoryRules: [], boundaryPace: "advance_allowed", causalityFocus: "auto",
      onDescriptionRuleChange: () => {}, onProseRuleChange: () => {}, onNovelMajorCategoryRuleChange: () => {},
      onNovelSubcategoryRuleChange: () => {}, onMinimumWordCountChange: () => {}, onMaximumWordCountChange: () => {},
      onBoundaryPaceChange: () => {}, onCausalityFocusChange: () => {}, modelProfiles: [], activeModelProfileId: "",
      onActiveModelIdChange: () => {}, onReasoningEffortChange: () => {},
    }))

    expect(html).not.toContain('data-testid="creation-desk-explicit-submit"')
    expect(html).not.toContain(">开始构思</button>")
    expect(html).toContain('data-testid="creation-desk-send"')
    expect(sent).toHaveLength(0)
  })

  it("does not offer compose when focus is locked or chapter is published", () => {
    const session = {
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", projectId: "11111111-1111-4111-8111-111111111111",
      chapterSequence: 1, synopsisPath: "章节正文/第一卷 待命名/第一章 雨夜来信 [剧情梗概].md",
      title: "雨夜来信", focusKind: "chapter_body" as const, status: "active" as const, createdAtMs: 1, updatedAtMs: 1,
      volumeLifecycle: { phase: "writing" as const, stages: [{ phase: "writing" as const, label: "开始编撰", status: "current" as const }],
        chapterCount: 0, chapterLimit: 12, wordCount: 0, targetWordCount: 0, subplotCount: 1, subplotLimit: 6, ended: false, revision: false },
    }
    const base = {
      projectId: session.projectId, workspaceRootRef: "ws", session, messages: [], busy: false, running: false,
      onSend: async () => {}, onRefreshChoices: async () => {}, onPromoteStaging: async () => {}, onStartTurn: () => {},
      descriptionRule: "", proseRule: "", minimumWordCount: "2000", maximumWordCount: "3000", wordCountValid: true,
      descriptionRules: [], proseRules: [], novelMajorCategoryRulePath: "", novelSubcategoryRulePath: "",
      novelMajorCategoryRules: [], novelSubcategoryRules: [], boundaryPace: "advance_allowed" as const, causalityFocus: "auto" as const,
      onDescriptionRuleChange: () => {}, onProseRuleChange: () => {}, onNovelMajorCategoryRuleChange: () => {},
      onNovelSubcategoryRuleChange: () => {}, onMinimumWordCountChange: () => {}, onMaximumWordCountChange: () => {},
      onBoundaryPaceChange: () => {}, onCausalityFocusChange: () => {}, modelProfiles: [], activeModelProfileId: "",
      onActiveModelIdChange: () => {}, onReasoningEffortChange: () => {},
    }
    const locked = renderToStaticMarkup(React.createElement(SynopsisConversationComposer, { ...base, focusLocked: true }))
    const published = renderToStaticMarkup(React.createElement(SynopsisConversationComposer, {
      ...base, focusChapters: [{ sequence: 1, label: "第一章", bodyPath: "章节正文/第一卷/第一章.md" }],
    }))
    expect(locked).not.toContain('data-testid="creation-desk-explicit-submit"')
    expect(published).not.toContain('data-testid="creation-desk-explicit-submit"')
  })

  it("renders a searchable chapter focus bar on the creation desk", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      synopsisSession: {
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        chapterSequence: 1,
        synopsisPath: "章节正文/第一卷 待命名/第一章 雨夜来信 [剧情梗概].md",
        title: "雨夜来信",
        focusKind: "plot_synopsis",
        status: "active",
        createdAtMs: 1,
        updatedAtMs: 1,
        volumeLifecycle: {
          phase: "writing",
          stages: [{ phase: "writing", label: "开始编撰", status: "current" }],
          chapterCount: 3,
          chapterLimit: 12,
          wordCount: 1,
          targetWordCount: 10,
          subplotCount: 1,
          subplotLimit: 6,
          ended: false,
          revision: false,
          volumeFolderName: "第一卷 雨夜",
        },
      },
      onSetFocus: vi.fn(),
      focusChapters: [{
        sequence: 1,
        label: "第一章 雨夜来信",
        synopsisPath: "章节正文/第一卷 待命名/第一章 雨夜来信 [剧情梗概].md",
      }],
    })))

    expect(html).toContain("data-testid=\"creation-desk-focus-bar\"")
    expect(html).toContain("第一章 雨夜来信")
    expect(html).toContain('data-testid="creation-desk-volume-progress"')
    expect(html).toContain("第一卷 雨夜")
    expect(html).toContain("开始编撰")
    expect(html).toContain("待写入 4/12")
    expect(html).toContain("打开梗概文件")
    expect(html).not.toContain("章节正文/第一卷 待命名/第一章 雨夜来信 [剧情梗概].md")
  })

  it("detects when the creation-desk thread is away from the latest messages", async () => {
    const { isCreationDeskNearBottom } = await import("../src/features/editor/SynopsisConversationComposer.js")
    expect(isCreationDeskNearBottom({ scrollHeight: 1200, scrollTop: 1100, clientHeight: 100 })).toBe(true)
    expect(isCreationDeskNearBottom({ scrollHeight: 1200, scrollTop: 200, clientHeight: 100 })).toBe(false)
  })

  it("renders post-turn progress review actions for locked planned rows", () => {
    const html = renderToStaticMarkup(React.createElement(CreationDeskProgressReview, {
      items: [{
        goal: {
          goalId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          projectId: "11111111-1111-4111-8111-111111111111",
          content: "林序查清名单来源",
          source: "user",
          lifecycle: "active",
          createdAtMs: 1,
          updatedAtMs: 1,
        },
        progress: {
          progressId: "22222222-2222-4222-8222-222222222222",
          projectId: "11111111-1111-4111-8111-111111111111",
          goalId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          chapterSequence: 1,
          summary: "获得登记簿副本",
          status: "planned",
          source: "synopsis_discuss",
          lockedAtMs: 100,
          recordedAtMs: 100,
        },
      }],
      onReview: async () => {},
    }))

    expect(html).toContain("data-testid=\"creation-desk-progress-review\"")
    expect(html).toContain("data-testid=\"creation-desk-progress-review-card\"")
    expect(html).toContain("data-testid=\"creation-desk-review-achieved\"")
    expect(html).toContain("data-testid=\"creation-desk-review-partial\"")
    expect(html).toContain("data-testid=\"creation-desk-review-missed\"")
    expect(html).toContain("获得登记簿副本")
  })

  it("renders committed chapters through the chapter reader instead of the editor", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n雨落在旧港的铁皮屋顶上。\n\n林序听见桥下有人喊他的名字。",
      chapterBody: "雨落在旧港的铁皮屋顶上。\n\n林序听见桥下有人喊他的名字。",
      chapter: { chapterId: "chapter-1", sourceId: "source-1", heading: "第一章 雨夜来信" },
      readOnly: true,
    })))

    expect(html).toContain("章节草稿")
    expect(html).not.toContain("data-testid=\"chapter-workspace-toolbar\"")
    expect(html).toContain("data-testid=\"chapter-reading-toolbar\"")
    expect(html).toContain("data-testid=\"chapter-editor-chrome-toggle\"")
    expect(html).toContain("aria-expanded=\"false\"")
    expect(html).toContain("第一章 雨夜来信")
    expect(html).toContain("雨落在旧港的铁皮屋顶上。")
    expect(html).toContain("mock-monaco-editor")
  })

  it("renders committed and draft document tabs during agent revision", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 世界种子.md",
      content: "# 第一章 世界种子\n\n正式正文。",
      chapterBody: "正式正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-1", heading: "第一章 世界种子" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 世界种子",
        contentDigest: "digest-2",
        inputMode: "agent",
        decision: "pending",
        graphSyncStatus: "not_started",
        status: "editing",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      revisionContent: "正式正文。\n\nAgent 扩写段落。",
      persistedDraftVersions: [
        {
          versionId: "11111111-1111-4111-8111-111111111001",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          source: "baseline",
          label: "v0",
          heading: "第一章 世界种子",
          body: "正式正文。",
          bodyDigest: "d0",
          createdAtMs: 1,
          isLatest: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111003",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          parentVersionId: "11111111-1111-4111-8111-111111111001",
          source: "agent",
          label: "v1",
          heading: "第一章 世界种子",
          body: "正式正文。\n\nAgent 扩写段落。",
          bodyDigest: "d1",
          createdAtMs: 2,
          isLatest: true,
        },
      ],
    })))

    expect(html).toContain("data-testid=\"chapter-document-switch\"")
    expect(html).toContain("data-testid=\"chapter-document-committed\"")
    expect(html).toContain("data-testid=\"chapter-document-draft\"")
    expect(html).toContain("data-testid=\"chapter-draft-version-create\"")
    expect(html).toContain("data-testid=\"chapter-editor-status-bar\"")
    expect(html).toContain("data-testid=\"chapter-editor-status-saved\"")
    expect(html).toContain("data-testid=\"chapter-editor-status-words\"")
    expect(html).toContain("aria-label=\"创建新草稿\"")
    expect(html).toContain("Agent 扩写段落。")
    expect(html).not.toContain("data-testid=\"chapter-conversation\"")
  })

  it("lists persisted agent drafts in the chapter version picker", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 世界种子.md",
      content: "# 第一章 世界种子\n\n正式正文。",
      chapterBody: "正式正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-1", heading: "第一章 世界种子" },
      revision: {
        revisionTaskId: "11111111-1111-4111-8111-111111111002",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 世界种子",
        contentDigest: "digest-2",
        inputMode: "agent",
        decision: "pending",
        graphSyncStatus: "not_started",
        status: "editing",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      persistedDraftVersions: [
        {
          versionId: "11111111-1111-4111-8111-111111111001",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "11111111-1111-4111-8111-111111111002",
          source: "baseline",
          label: "v0",
          heading: "第一章 世界种子",
          body: "正式正文。",
          bodyDigest: "d0",
          createdAtMs: 1,
          isLatest: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111003",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "11111111-1111-4111-8111-111111111002",
          parentVersionId: "11111111-1111-4111-8111-111111111001",
          source: "agent",
          label: "v1",
          heading: "第一章 世界种子",
          body: "Agent 写入的草稿。",
          bodyDigest: "d1",
          createdAtMs: 2,
          isLatest: true,
        },
      ],
    })))

    expect(html).toContain("data-testid=\"chapter-draft-version-select\"")
    expect(html).toContain("草稿版本")
    expect(html).toContain("草稿 · v1")
    expect(html).toContain("chapter-version-mark-ordinal")
    expect(html).toContain("Agent 写入的草稿。")
    expect(html).toContain("data-version-kind=\"draft\"")
  })

  it("renders revision actions in the chapter header toolbar", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterDraftVersionsPrototype, {
      versions: [{
        versionId: "proto-v0",
        parentVersionId: undefined,
        source: "baseline",
        label: "正文",
        heading: "第一章",
        body: "正文。",
        messageId: undefined,
        createdAtMs: 0,
      }, {
        versionId: "proto-v1",
        parentVersionId: "proto-v0",
        source: "manual",
        label: "v1 最新",
        heading: "第一章",
        body: "草稿。",
        messageId: undefined,
        createdAtMs: 1,
      }],
      latestVersionId: "proto-v1",
      selectedVersionId: "proto-v1",
      displayMode: "edit",
      busy: false,
      canSaveDraft: true,
      canPublishDraft: true,
      publishing: false,
      onSaveDraft: vi.fn(),
      onPublishDraft: vi.fn(),
      onSelectVersion: vi.fn(),
      onEnterDiff: vi.fn(),
      onReturnEdit: vi.fn(),
      onRestore: vi.fn(async () => {}),
      onCreateDraft: vi.fn(),
    }))

    expect(html).toContain("data-testid=\"chapter-revision-actions\"")
    expect(html).toContain('aria-label="保存草稿"')
    expect(html).toContain('aria-label="发布正文"')
    expect(html).not.toContain('aria-label="审核修订"')
    expect(html).not.toContain("aria-label=\"直接提交\"")
    expect(html).not.toContain("放弃修订")
  })

  it("renders the three chapter file tabs in the chapter workspace rail", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterWorkspaceRail, {
      synopsisMarkdown: "梗概正文。",
      outlineMarkdown: "细纲正文。",
    }))

    expect(html).toContain("data-testid=\"chapter-workspace-rail\"")
    expect(html).toContain("data-testid=\"chapter-rail-tabs\"")
    expect(html).toContain("剧情细纲")
    expect(html).toContain("剧情梗概")
    expect(html).toContain("aria-selected=\"true\"")
    expect(html).toContain("data-testid=\"chapter-rail-tab-outline\"")
    expect(html).toContain("data-testid=\"chapter-rail-tab-synopsis\"")
    expect(html).toContain("data-testid=\"chapter-rail-tab-draft\"")
    expect(html).not.toContain("Agent 对话")
    expect(html).not.toContain("data-testid=\"chapter-rail-tab-conversation\"")
    expect(html).not.toContain("章节修订")
    expect(html).not.toContain("data-testid=\"chapter-revision-actions\"")
    expect(html).not.toContain("data-testid=\"chapter-reading-toolbar\"")
    expect(html).not.toContain("data-testid=\"chapter-workspace-related-strip\"")
    expect(html).toContain("data-testid=\"chapter-outline-panel\"")
    expect(html).not.toContain("data-testid=\"chapter-conversation\"")
  })

  it("renders only the selected chapter file as Markdown", () => {
    const files = {
      synopsisMarkdown: "# 雨夜来信的梗概。",
      outlineMarkdown: "- **细纲段落。**",
      draftMarkdown: "> 最新草稿。",
      draftPath: "工作草稿/第1章.md",
      onOpenDraft: vi.fn(),
    }
    const synopsisHtml = renderToStaticMarkup(React.createElement(ChapterWorkspaceRail, { ...files, activeTab: "synopsis" }))
    expect(synopsisHtml).toContain("data-testid=\"chapter-synopsis-panel\"")
    expect(synopsisHtml).toContain("<h1>雨夜来信的梗概。</h1>")
    expect(synopsisHtml).not.toContain("细纲段落。")

    const outlineHtml = renderToStaticMarkup(React.createElement(ChapterWorkspaceRail, { ...files, activeTab: "outline" }))
    expect(outlineHtml).toContain("data-testid=\"chapter-outline-panel\"")
    expect(outlineHtml).toContain("<strong>细纲段落。</strong>")
    expect(outlineHtml).not.toContain("雨夜来信的梗概。")

    const draftHtml = renderToStaticMarkup(React.createElement(ChapterWorkspaceRail, { ...files, activeTab: "draft" }))
    expect(draftHtml).toContain("data-testid=\"chapter-draft-panel\"")
    expect(draftHtml).toContain("工作草稿/第1章.md")
    expect(draftHtml).toContain("<blockquote>")
    expect(draftHtml).toContain("<p>最新草稿。</p>")
    expect(draftHtml).toContain("在编辑器打开")
    expect(draftHtml).not.toContain("细纲段落。")
  })

  it("shows an empty draft without offering to open its logical path as a workspace file", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterWorkspaceRail, {
      activeTab: "draft",
      draftPath: "工作草稿/第2章.md",
      onOpenFile: vi.fn(),
    }))
    expect(html).toContain("本章无工作草稿记录")
    expect(html).not.toContain("在编辑器打开")
  })

  it("hides set_focus choices in the chapter-locked discuss rail", () => {
    const html = renderToStaticMarkup(React.createElement(SynopsisConversationComposer, {
      layout: "rail",
      focusLocked: true,
      projectId: "11111111-1111-4111-8111-111111111111",
      workspaceRootRef: "ws",
      session: {
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        chapterSequence: 1,
        synopsisPath: "章节正文/第一卷 待命名/第一章 雨夜来信 [剧情梗概].md",
        title: "雨夜来信",
        focusKind: "chapter_body",
        status: "active",
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      messages: [{
        messageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        projectId: "11111111-1111-4111-8111-111111111111",
        role: "assistant",
        content: "已写入草稿。",
        choices: [
          {
            label: "爽文 + 飞卢 + 仙侠",
            action: "continue_discuss",
            workStyleSelection: {
              novelMajorCategoryRulePath: "表现输出/小说大类规则/爽文.md",
              novelSubcategoryRulePath: "表现输出/小说次大类规则/飞卢.md",
              proseStyleRulePath: "表现输出/笔风规则/仙侠.md",
            },
          },
          { label: "是否将焦点调整到第2章", action: "set_focus", chapterSequence: 2 },
          { label: "发布正文", action: "promote_draft_to_body", chapterSequence: 1, publishDraftVersionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        ],
        createdAtMs: 2,
      }],
      busy: false,
      running: false,
      onSend: vi.fn(async () => {}),
      onRefreshChoices: vi.fn(async () => {}),
      onPromoteStaging: vi.fn(async () => {}),
      onStartTurn: vi.fn(),
      descriptionRule: "",
      proseRule: "",
      minimumWordCount: "2000",
      maximumWordCount: "3000",
      wordCountValid: true,
      descriptionRules: [],
      novelMajorCategoryRulePath: "",
      novelSubcategoryRulePath: "",
      novelMajorCategoryRules: ["表现输出/小说大类规则/爽文.md", "表现输出/小说大类规则/传统文学.md"],
      novelSubcategoryRules: ["表现输出/小说次大类规则/飞卢.md", "表现输出/小说次大类规则/起点.md"],
      proseRules: ["表现输出/笔风规则/仙侠.md"],
      boundaryPace: "advance_allowed",
      causalityFocus: "auto",
      onDescriptionRuleChange: vi.fn(),
      onProseRuleChange: vi.fn(),
      onNovelMajorCategoryRuleChange: vi.fn(),
      onNovelSubcategoryRuleChange: vi.fn(),
      onMinimumWordCountChange: vi.fn(),
      onMaximumWordCountChange: vi.fn(),
      onBoundaryPaceChange: vi.fn(),
      onCausalityFocusChange: vi.fn(),
      modelProfiles: [],
      activeModelProfileId: "",
      onActiveModelIdChange: vi.fn(),
      onReasoningEffortChange: vi.fn(),
    }))

    expect(html).toContain("data-testid=\"chapter-conversation\"")
    expect(html).toContain("发布正文")
    expect(html).not.toContain("是否将焦点调整到第2章")
    expect(html).not.toContain("data-testid=\"creation-desk-toolbar\"")
    expect(html).not.toContain("data-testid=\"creation-desk-token-metrics\"")
    expect(html).not.toContain("data-testid=\"creation-desk-model-quick\"")
    expect(html).not.toContain("data-testid=\"creation-desk-advanced-trigger\"")
    expect(html).toContain("data-testid=\"creation-desk-send\"")
    expect(html).toContain("data-testid=\"synopsis-choice-your-idea\"")
    expect(html).toContain("你的想法")
    expect(html).toContain("data-testid=\"synopsis-style-picker\"")
    expect(html).toContain("data-testid=\"style-picker-major\"")
    expect(html).toContain("data-testid=\"style-picker-subcategory\"")
    expect(html).toContain("data-testid=\"style-picker-prose\"")
    expect(html).toContain("data-testid=\"style-picker-insert\"")
    expect(html).toContain("data-testid=\"style-choice-use\"")
  })

  it("mounts only the active right panel layer", () => {
    const html = renderToStaticMarkup(React.createElement(RightPanelViewport, {
      chapterMode: true,
      chapterPanel: React.createElement("div", { "data-testid": "chapter-panel" }, "chapter"),
      defaultPanel: React.createElement("div", { "data-testid": "default-panel" }, "default"),
    }))

    expect(html).toContain("data-testid=\"right-panel-viewport\"")
    expect(html).toContain("right-panel-layer active")
    expect(html).toContain("data-testid=\"chapter-panel\"")
    expect(html).not.toContain("right-panel-layer inactive")
    expect(html).not.toContain("data-testid=\"default-panel\"")
  })

  it("renders draft workspace with unified revision actions", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n正式正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-1", heading: "第一章 雨夜来信" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 雨夜来信",
        contentDigest: "digest-2",
        inputMode: "agent",
        decision: "pending",
        graphSyncStatus: "not_started",
        status: "editing",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      chapterBody: "正式正文。",
      revisionContent: "修改后的正文。",
    })))

    expect(html).toContain("修改后的正文。")
    expect(html).toContain("mock-monaco-editor")
    expect(html).not.toContain("revision-workspace")
    expect(html).not.toContain("data-testid=\"chapter-workspace-toolbar\"")
  })

  it("leaves chapter write actions to the version bar, not the reading toolbar", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterWorkspaceToolbar, {
      preferences: { fontFamily: "serif", fontSize: 16, lineHeight: "relaxed" },
      paneLabel: "草稿",
      wordCount: 4,
      onReadingChange: vi.fn(),
    }))

    expect(html).toContain("阅读样式")
    expect(html).not.toContain("审核修订")
    expect(html).not.toContain("发布正文")
  })

  it("shows blocked revision hint in the default chapter toolbar", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterWorkspaceToolbar, {
      preferences: { fontFamily: "serif", fontSize: 16, lineHeight: "relaxed" },
      paneLabel: "草稿",
      wordCount: 4,
      onReadingChange: vi.fn(),
      statusHint: "历史草稿仅可查看，请返回最新草稿后再保存或发布",
    }))

    expect(html).toContain("data-testid=\"chapter-revision-blocked-hint\"")
    expect(html).toContain("历史草稿仅可查看")
    expect(html).not.toContain("data-testid=\"chapter-revision-actions\"")
  })

  it("does not treat a stuck content commit as world-graph sync", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n修改后的正文。",
      chapterBody: "修改后的正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-2", heading: "第一章 雨夜来信" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 雨夜来信",
        contentDigest: "digest-2",
        decision: "submit",
        graphSyncStatus: "not_started",
        status: "committing_content",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      revisionContent: "修改后的正文。",
      readOnly: true,
    })))

    expect(html).not.toContain("图同步中")
    expect(html).not.toContain("世界图同步进行中")
    expect(html).toContain("章节草稿")
    expect(html).toContain("mock-monaco-editor")
  })

  it("does not expose editing controls after chapter content enters graph synchronization", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n修改后的正文。",
      chapterBody: "修改后的正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-2", heading: "第一章 雨夜来信" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 雨夜来信",
        contentDigest: "digest-2",
        decision: "submit",
        graphSyncStatus: "pending",
        status: "graph_sync_pending",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      revisionContent: "修改后的正文。",
      persistedDraftVersions: [
        {
          versionId: "11111111-1111-4111-8111-111111111001",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          source: "baseline",
          label: "v0",
          heading: "第一章 雨夜来信",
          body: "旧正文。",
          bodyDigest: "d0",
          createdAtMs: 1,
          isLatest: false,
          isCurrentOfficial: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111003",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          parentVersionId: "11111111-1111-4111-8111-111111111001",
          source: "agent",
          label: "v2",
          heading: "第一章 雨夜来信",
          body: "修改后的正文。",
          bodyDigest: "d2",
          createdAtMs: 2,
          isLatest: true,
          isCurrentOfficial: true,
        },
      ],
      readOnly: true,
    })))

    expect(html).toContain("继续图同步")
    expect(html).toContain("chapter-reader-header-compact")
    expect(html).toContain("正式正文")
    expect(html).toContain("正式正文 · 当前")
    expect(html).toContain("chapter-version-mark-current")
    expect(html).toContain("data-version-kind=\"official\"")
    expect(html).toContain("aria-selected=\"true\"")
    expect(html).not.toContain("chapter-reader-title-block")
    expect(html).not.toContain("<h1>")
    expect(html).not.toContain("图同步中")
    expect(html).not.toContain("修订检查")
    expect(html).not.toContain("审核后提交")
    expect(html).not.toContain("data-testid=\"chapter-revision-actions\"")
  })

  it("keeps persisted drafts visible after covering the official body", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n修改后的正文。",
      chapterBody: "修改后的正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-2", heading: "第一章 雨夜来信" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 雨夜来信",
        contentDigest: "digest-2",
        decision: "submit",
        graphSyncStatus: "completed",
        status: "completed",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      revisionContent: "修改后的正文。",
      persistedDraftVersions: [
        {
          versionId: "11111111-1111-4111-8111-111111111001",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          source: "baseline",
          label: "v0",
          heading: "第一章 雨夜来信",
          body: "旧正文。",
          bodyDigest: "d0",
          createdAtMs: 1,
          isLatest: false,
          isCurrentOfficial: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111003",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          parentVersionId: "11111111-1111-4111-8111-111111111001",
          source: "agent",
          label: "v2",
          heading: "第一章 雨夜来信",
          body: "修改后的正文。",
          bodyDigest: "d2",
          createdAtMs: 2,
          isLatest: true,
          isCurrentOfficial: true,
        },
      ],
    })))

    expect(html).toContain("data-testid=\"chapter-draft-version-select\"")
    expect(html).toContain("草稿版本")
    expect(html).toContain("草稿 · v1 · 讨论agent · 已覆盖正文")
    expect(html).toContain("chapter-version-mark-covered")
    expect(html).toContain("此草稿已覆盖为当前正文")
    expect(html).toContain("data-version-kind=\"draft\"")
    expect(html).toMatch(/data-testid="chapter-draft-version-save"[^>]*disabled/)
    expect(html).toMatch(/data-testid="chapter-draft-version-publish"[^>]*disabled/)
    expect(html).toContain('data-testid="chapter-draft-version-create"')
    expect(html).not.toMatch(/data-testid="chapter-draft-version-create"[^>]*disabled/)
    expect(shouldAutoEnsureChapterRevision({ status: "completed" })).toBe(false)
    expect(shouldAutoEnsureChapterRevision({ status: "editing" })).toBe(false)
    expect(shouldAutoEnsureChapterRevision(undefined)).toBe(true)
  })

  it("opens the draft pane on a working draft instead of the covering official body", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "章节正文/第一章 雨夜来信.md",
      content: "# 第一章 雨夜来信\n\n修改后的正文。",
      chapterBody: "修改后的正文。",
      chapter: { chapterId: "chapter-1", sourceId: "source-2", heading: "第一章 雨夜来信" },
      revision: {
        revisionTaskId: "revision-1",
        projectId: "project-1",
        chapterId: "chapter-1",
        baseSourceId: "source-1",
        proposedSourceId: "source-2",
        heading: "第一章 雨夜来信",
        contentDigest: "digest-2",
        decision: "submit",
        graphSyncStatus: "completed",
        status: "completed",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      revisionContent: "修改后的正文。",
      persistedDraftVersions: [
        {
          versionId: "11111111-1111-4111-8111-111111111001",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          source: "baseline",
          label: "v0",
          heading: "第一章 雨夜来信",
          body: "旧正文。",
          bodyDigest: "d0",
          createdAtMs: 1,
          isLatest: false,
          isCurrentOfficial: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111003",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          parentVersionId: "11111111-1111-4111-8111-111111111001",
          source: "agent",
          label: "v1",
          heading: "第一章 雨夜来信",
          body: "中间草稿，尚未覆盖正文。",
          bodyDigest: "d1",
          createdAtMs: 2,
          isLatest: false,
          isCurrentOfficial: false,
        },
        {
          versionId: "11111111-1111-4111-8111-111111111004",
          projectId: "11111111-1111-4111-8111-111111111000",
          revisionTaskId: "revision-1",
          parentVersionId: "11111111-1111-4111-8111-111111111003",
          source: "agent",
          label: "v2",
          heading: "第一章 雨夜来信",
          body: "修改后的正文。",
          bodyDigest: "d2",
          createdAtMs: 3,
          isLatest: true,
          isCurrentOfficial: true,
        },
      ],
    })))

    expect(html).toContain("data-version-kind=\"draft\"")
    expect(html).toContain("草稿 · v1")
    expect(html).toContain("草稿 · v2 · 讨论agent · 已覆盖正文")
    expect(html).toContain("中间草稿，尚未覆盖正文。")
    expect(html).toContain("正在查看 草稿 · v1")
    expect(html).toContain("chapter-version-mark-covered")
    expect(html).not.toContain("data-version-kind=\"official\"")
  })

  it("only monitors graph synchronization after the backend reports it running", () => {
    expect(shouldMonitorChapterRevision("pending")).toBe(false)
    expect(shouldMonitorChapterRevision("running")).toBe(true)
    expect(shouldMonitorChapterRevision("completed")).toBe(false)
    expect(shouldMonitorChapterRevision("failed")).toBe(false)
    expect(isChapterGraphSyncBlocking({
      decision: "submit",
      graphSyncStatus: "not_started",
    })).toBe(false)
    expect(isChapterGraphSyncBlocking({
      decision: "submit",
      graphSyncStatus: "pending",
    })).toBe(true)
  })

  it("opens a sidebar markdown panel with rendered view and source toggle", () => {
    const html = renderToStaticMarkup(React.createElement(MarkdownSidePanel, {
      path: "设定集/readme.md",
      content: "# 设定索引\n\n侧栏预览。",
      onClose: () => undefined,
    }))
    expect(html).toContain('data-testid="md-side-panel"')
    expect(html).toContain('data-testid="md-document-view"')
    expect(html).toContain('data-mode="render"')
    expect(html).toContain('data-testid="md-view-mode-source"')
    expect(html).toContain("<h1>设定索引</h1>")
    expect(html).toContain("侧栏预览。")
    expect(isMarkdownDocumentPath("设定集/readme.md")).toBe(true)
    expect(isMarkdownDocumentPath("大纲/第一卷 潮水退去时.md")).toBe(true)
    expect(isMarkdownDocumentPath("章节正文/第一卷 潮水退去时/第一章 雨夜来信.md")).toBe(false)
    expect(isMarkdownDocumentPath("章节正文/第一卷 潮水退去时/第一章 雨夜来信 [剧情梗概].md")).toBe(false)
  })

  it("renders non-chapter Markdown in rendered view by default", () => {
    const html = renderToStaticMarkup(React.createElement(EditorArea, editorDefaults({
      selectedPath: "世界推演规则/基础规则/base-rules.md",
      content: "# 基础规则",
      readOnly: true,
    })))

    expect(html).toContain('data-testid="md-document-view"')
    expect(html).toContain('data-mode="render"')
    expect(html).toContain('data-testid="md-view-mode-source"')
    expect(html).toContain("<h1>基础规则</h1>")
    expect(html).not.toContain("mock-monaco-editor")
  })

  it("exposes persisted thinking strength and JSON protocol controls per model", () => {
    const html = renderToStaticMarkup(React.createElement(ModelConfigurationDialog, {
      profiles: [{
        id: "deepseek-flash",
        name: "DeepSeek Flash",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-v4-flash",
        credentialRef: "model-profile:deepseek-flash",
        apiKey: "",
        hasApiKey: true,
        apiProtocol: "openai_chat_completions",
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 65_536,
        thinkingModeEnabled: true,
        reasoningEffort: "low",
        jsonModeEnabled: false,
        disableResponseStorage: true,
        serviceTier: "auto",
      }],
      activeProfileId: "deepseek-flash",
      onClose: vi.fn(),
      onSave: vi.fn(),
    }))

    expect(html).toContain("模型配置")
    expect(html).toContain('data-view="list"')
    expect(html).toContain('data-testid="model-configuration-list"')
    expect(html).toContain("DeepSeek Flash")
    expect(html).toContain("OpenAI 接口形态")
    expect(html).toContain("Chat Completions")
    expect(html).toContain("Responses")
    expect(html).toContain("深度思考")
    expect(html).toContain("思考强度")
    expect(html).toContain("value=\"low\"")
    expect(html).toContain("JSON Mode")
    expect(html).toContain('data-testid="model-max-output-select"')
    expect(html).toContain("单次输出上限")
  })
})

describe("right rail process UI contract", () => {
  it("defaults to an ordered chapter list and hides the history entry", () => {
    const html = renderToStaticMarkup(React.createElement(RightRail, {
      graphSlice: undefined,
      task: { status: "running", lastPhase: "draft" },
      chapters: [
        { sequence: 1, label: "第一章 来信", bodyPath: "章节正文/第一章 来信.md" },
        { sequence: 2, label: "第二章 雨停", bodyPath: "章节正文/第二章 雨停.md" },
      ],
      chapterSummaries: [
        { chapterId: "chapter-1", sourceId: "source-1", heading: "第一章 来信", publishPath: "章节正文/第一章 来信.md", digest: "digest-1", sequence: 1, createdAtMs: 1 },
        { chapterId: "chapter-2", sourceId: "source-2", heading: "第二章 雨停", publishPath: "章节正文/第二章 雨停.md", digest: "digest-2", sequence: 2, createdAtMs: 2 },
      ],
    }))
    expect(html).toContain("data-testid=\"chapter-panel\"")
    expect(html).toContain("data-testid=\"chapter-panel-card-1\"")
    expect(html).toContain("data-testid=\"chapter-panel-card-2\"")
    expect(html).toContain('aria-label="正文章节"')
    expect(html).toContain("章节入库")
    expect(html).not.toContain('aria-label="正文推演任务"')
    expect(html).not.toContain('aria-label="历史"')
    expect(html).not.toContain("data-testid=\"deduction-tasks-panel\"")
    expect(html).not.toContain('class="process-panel"')
    expect(html).not.toContain("data-testid=\"tool-monitor-split\"")
    expect(html).not.toContain("data-testid=\"graph-revision-panel\"")
  })

  it("shows an empty deduction task list when no project is open", () => {
    const html = renderToStaticMarkup(React.createElement(DeductionTasksPanel, {
      project: undefined,
    }))
    expect(html).toContain("data-testid=\"deduction-tasks-panel\"")
    expect(html).toContain("请先打开项目")
    expect(html).not.toContain('class="phase-list"')
  })

  it("keeps the default chapter panel separate from graph-revision panels", () => {
    const defaultHtml = renderToStaticMarkup(React.createElement(RightRail, {
      graphSlice: undefined,
      task: { status: "idle" },
    }))
    expect(defaultHtml).toContain("data-testid=\"chapter-panel\"")
    expect(defaultHtml).not.toContain("data-testid=\"deduction-tasks-panel\"")
    expect(defaultHtml).not.toContain("data-testid=\"graph-revision-panel\"")
    expect(defaultHtml).not.toContain("data-testid=\"tool-monitor-split\"")

    const graphHtml = renderToStaticMarkup(React.createElement(GraphRevisionTasksPanel, {
      project: undefined,
      monitorTask: { status: "completed" },
    }))
    expect(graphHtml).toContain("data-testid=\"graph-revision-panel\"")
    expect(graphHtml).toContain("章节入库")
    expect(graphHtml).not.toContain("data-testid=\"deduction-tasks-panel\"")
    expect(graphHtml).not.toContain("data-testid=\"tool-monitor-split\"")

    const stageHtml = renderToStaticMarkup(React.createElement(StageRecordPanel, {
      task: {
        revisionTaskId: "rev-1",
        chapterId: "ch-1",
        heading: "第一章",
        status: "completed",
        blocksTurn: false,
        canCancel: false,
        canRetry: true,
        canContinue: false,
        updatedAtMs: 1,
        progress: {
          completed: 2,
          total: 2,
          phase: "commit_review",
          phases: [
            { phase: "interpret", status: "completed", attempt: 1 },
            { phase: "commit_review", status: "completed", attempt: 1 },
          ],
        },
      },
      monitorTask: {
        status: "completed",
        phaseRuns: [{
          phaseRunId: "run-1",
          phase: "interpret",
          status: "completed",
          attempt: 1,
          usage: {},
          startedAtMs: 1,
          finishedAtMs: 2,
          result: { modelReasoning: "思考内容", rawModelOutput: "正式输出" },
        }],
      },
    }))
    expect(stageHtml).toContain("data-testid=\"graph-revision-stage-record\"")
    expect(stageHtml).toContain("运行监控")
    expect(stageHtml).toContain('class="phase-list"')
    expect(stageHtml).toContain("理解章节修订")
    expect(stageHtml).toContain("校验并提交")
    expect(stageHtml).not.toContain("<small>interpret</small>")
    expect(stageHtml).not.toContain("<small>commit_review</small>")
    expect(stageHtml).not.toContain("phase-metric-rings")
    expect(stageHtml).toContain("AI 思考")
    expect(stageHtml).toContain("AI 输出")
    expect(stageHtml).toContain("正式输出")
    expect(stageHtml).toContain("该阶段已经完成")
    expect(stageHtml).not.toContain("尚未进入该阶段")
  })

  it("does not treat a finished graph revision stage as not started when another task is on screen", () => {
    const html = renderToStaticMarkup(React.createElement(StageRecordPanel, {
      task: {
        revisionTaskId: "rev-4",
        chapterId: "ch-4",
        heading: "第四章",
        graphSyncTaskId: "sync-4",
        status: "completed",
        blocksTurn: false,
        canCancel: false,
        canRetry: false,
        canContinue: false,
        updatedAtMs: 1,
        progress: {
          completed: 2,
          total: 2,
          phase: "dependency_audit",
          phases: [
            { phase: "graph_governance", status: "completed", attempt: 1 },
            { phase: "dependency_audit", status: "completed", attempt: 1 },
          ],
        },
      },
      monitorTask: {
        handle: { taskId: "other-turn", status: "completed" },
        status: "completed",
        phaseRuns: [{
          phaseRunId: "other-run",
          phase: "graph_governance",
          status: "completed",
          attempt: 1,
          usage: {},
          startedAtMs: 1,
          result: { rawModelOutput: "这是另一条任务的输出" },
        }],
      },
    }))
    expect(html).not.toContain("尚未进入该阶段")
    expect(html).not.toContain("这是另一条任务的输出")
    expect(html).toContain("该阶段已经完成")
    expect(html).toContain("准备修订与证据")
    expect(html).toContain("分析依赖与影响")
  })

  it("shows a grouped graph stage from the phase that actually recorded output", () => {
    const html = renderToStaticMarkup(React.createElement(StageRecordPanel, {
      task: {
        revisionTaskId: "rev-grouped",
        chapterId: "ch-1",
        heading: "第一章",
        status: "completed",
        blocksTurn: false,
        canCancel: false,
        canRetry: false,
        canContinue: false,
        updatedAtMs: 1,
        progress: {
          completed: 1,
          total: 1,
          phase: "graph_structure_plan",
          phases: [{ phase: "graph_structure_plan", status: "completed", attempt: 1 }],
        },
      },
      monitorTask: {
        status: "completed",
        phaseRuns: [{
          phaseRunId: "space-1",
          phase: "graph_spacetime_settlement",
          status: "completed",
          attempt: 1,
          usage: {},
          startedAtMs: 1,
          result: { rawModelOutput: "时空结算输出" },
        }],
      },
    }))
    expect(html).toContain("时空结算输出")
    expect(html).not.toContain("尚未进入该阶段")
  })

  it("ends the draft workflow at naming and omits graph and publication stages", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: { status: "running", lastPhase: "draft" },
      focusedChapterSequence: 3,
      onOpenCheckpoint: () => undefined,
    }))
    expect(html).toContain("正文推演任务")
    expect(html).toContain("运行监控")
    expect(html).toContain("第 3 章")
    expect(html).toContain("生成新草稿")
    expect(html).toContain("生成章节标题")
    expect(html).not.toContain("分步治理世界图")
    expect(html).not.toContain("检查依赖闭合")
    expect(html).not.toContain("最终提交审查")
    expect(html).not.toContain("正式章节收尾")
  })

  it("shows a chapter-specific empty state when App filters out an unrelated task", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: undefined,
      focusedChapterSequence: 4,
      onOpenCheckpoint: () => undefined,
    }))
    expect(html).toContain("第 4 章暂无流程任务")
    expect(html).not.toContain('class="phase-list"')
  })

  it("uses the explicit execution plan in order and omits unplanned recorded phases", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: { status: "completed", lastPhase: "dependency_audit" },
      executionPhases: ["draft", "chapter_naming"],
      onOpenCheckpoint: () => undefined,
    }))
    expect(html.indexOf("生成新草稿")).toBeLessThan(html.indexOf("生成章节标题"))
    expect(html).not.toContain("理解用户输入")
    expect(html).not.toContain("检查依赖闭合")
    expect(html).not.toContain("分步治理世界图")
  })

  it("renders backend runtime descriptors instead of front-end default limits", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        handle: { taskId: "task-metrics", status: "paused" },
        status: "paused",
        runtimeMetrics: {
          taskId: "task-metrics",
          capturedAtMs: 10,
          metrics: [{
            metricId: "model_calls",
            label: "模型调用",
            scope: "turn_window",
            unit: "count",
            current: 7,
            limit: 9,
            cumulative: 17,
            state: "warning",
            blocking: false,
            resettable: true,
            resetMode: "new_window",
            resetGeneration: 2,
            lastResetAt: 9,
            description: "后端额度窗口",
          }],
        },
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).not.toContain("7 / 9")
    expect(html).not.toContain("累计 17")
    expect(html).not.toContain("0 / 10")
    expect(html.split("class=\"phase-list\"")[0]).not.toContain("当前阶段检索轮次")
    expect(html).toContain("压缩次数")
  })

  it("hides the bottom world status summary", () => {
    const html = renderToStaticMarkup(React.createElement(RightRail, {
      graphSlice: undefined,
      task: {
        handle: { taskId: "task-tokens", status: "completed" },
        status: "completed",
        phaseRuns: [
          {
            phaseRunId: "pr1",
            phase: "interpret",
            status: "completed",
            startedAtMs: 1,
            finishedAtMs: 2,
            usage: {
              inputTokens: 1_000,
              outputTokens: 200,
              cacheHitInputTokens: 700,
              cacheMissInputTokens: 300,
              lastRequestInputTokens: 1_000,
            },
          },
          {
            phaseRunId: "pr2",
            phase: "draft",
            status: "completed",
            startedAtMs: 3,
            finishedAtMs: 4,
            usage: {
              inputTokens: 2_000,
              outputTokens: 800,
              cacheHitInputTokens: 1_000,
              cacheMissInputTokens: 1_000,
              lastRequestInputTokens: 2_000,
            },
          },
        ],
      },
    }))
    expect(html).not.toContain("data-testid=\"world-summary\"")
    expect(html).not.toContain("推演 KV 命中率")
    expect(html).not.toContain("当前章节锚点")
  })

  it("shows an explicit model-in-flight state before a phase result returns", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "running",
        lastPhase: "interpret",
        phaseRuns: [{
          phaseRunId: "phase-running",
          phase: "interpret",
          status: "running",
          attempt: 1,
          usage: {},
          startedAtMs: 1,
        }],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).toContain("已向模型发起请求")
    expect(html).toContain("等待 AI 返回思考记录与正式输出")
    expect(html).toContain("正文推演")
  })

  it("omits the redundant text status column from phase rows", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: { status: "paused" },
      onOpenCheckpoint: () => undefined,
    }))

    const phaseList = html.slice(html.indexOf('class="phase-list"'))
    expect(phaseList).not.toContain("<em>")
    expect(phaseList).toContain("<span class=\"phase-icon\"><svg")
  })

  it("keeps phase status icons without rendering text labels", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "running",
        phaseRuns: [
          { phaseRunId: "completed", phase: "interpret", status: "completed", attempt: 1, usage: {}, startedAtMs: 1, finishedAtMs: 2 },
          { phaseRunId: "running", phase: "rule_assembly", status: "running", attempt: 1, usage: {}, startedAtMs: 3 },
          { phaseRunId: "failed", phase: "source_retrieval", status: "failed", attempt: 1, usage: {}, startedAtMs: 4 },
        ],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).not.toContain("<em>已完成</em>")
    expect(html).not.toContain("<em>进行中</em>")
    expect(html).not.toContain("<em>失败</em>")
    expect(html).toContain("class=\"phase-icon\"")
  })

  it("shows cost, KV cache hit rate, and collapsible AI panels", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "completed",
        result: {
          chapterPath: "章节正文/第二章 北桥灯火.md",
          chapterHeading: "第二章 北桥灯火",
          graphAnchorIds: [],
          modelCalls: 3,
          inputTokens: 1200,
          outputTokens: 450,
          modelProvider: "deepseek",
          modelName: "deepseek-v4-flash",
          kvCacheHitRate: 0.68,
        },
        phaseRuns: [{
          phaseRunId: "phase-1",
          phase: "interpret",
          status: "completed",
          attempt: 1,
          result: {
            modelReasoning: "**正在判断当前场景所需的时空锚点。**",
            modelReasoningKind: "provider_summary",
            reason: "读取当前场景锚点",
            selfReview: "依赖合理",
            artifact: { intent: "观察周围" },
          },
          usage: {
            modelCalls: 3,
            inputTokens: 1200,
            outputTokens: 450,
            cacheHitInputTokens: 816,
            cacheMissInputTokens: 384,
          },
          startedAtMs: 1,
          finishedAtMs: 2,
        }],
        runtimeMetrics: runtimeMetricsFixture(3, 1200, 450, 0.68),
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).not.toContain("实际运行模型")
    expect(html).not.toContain("3 / 400")
    expect(html).not.toContain("1.2k / 只读")
    expect(html).not.toContain("450 / 只读")
    expect(html).toContain("68%")
    expect((html.match(/class=\"runtime-ring-card/g) ?? []).length).toBe(4)
    expect(html).not.toContain("runtime-counter")
    expect(html).not.toContain("1 / 10 / 10")
    expect(html).toContain("执行时间")
    expect(html).toContain("上下文长度")
    expect(html).toContain("KV 命中率")
    expect(html).toContain("ui-tooltip-anchor")
    expect(html.split("class=\"phase-list\"")[0]).not.toContain("当前阶段检索轮次")
    expect(html).toContain("压缩次数")
    expect(html).toContain("1 活动链累计")
    expect(html).toContain("AI 思考摘要")
    expect(html).toContain("AI 输出")
    expect(html).toContain("<strong>正在判断当前场景所需的时空锚点。</strong>")
    expect(html).not.toContain("**正在判断")
    expect(html).not.toContain("modelReasoning")
    expect(html).not.toContain("modelReasoningKind")
    expect(html).toContain("运行监控")
    expect(html).not.toContain("最近稳定检查点")
    expect(html).not.toContain("实时状态")
    expect(html).toContain("全部重置")
    expect(html).toContain("读取当前场景锚点")
    expect(html).toContain("生成新草稿")
    expect(html).not.toContain("审查正文响应")
    expect(html).not.toContain("抽取设定提案")
    expect(html).not.toContain("审查出现依据")
    expect(html).not.toContain("结算资料返回路径")
    expect(html).not.toContain("最终提交审查")
    expect(html).toContain("尚未进入该阶段")
    expect(html).toContain("平均上下文请求 Token 数")
    expect(html).toContain("平均 AI 请求数")
    expect(html).toContain("平均 KV 缓存命中率")
    expect(html).toContain("平均请求时间")
    expect(html).toContain("当前阶段检索轮次")
    expect(html).toContain("ui-tooltip-anchor")
    expect(html).toContain("平均上下文请求 Token 数: 400")
    expect(html).toContain("68%")
  })

  it("shows advisory continuity results collapsed without changing the completed task state", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "completed",
        lastPhase: "commit_review",
        phaseRuns: [{
          phaseRunId: "phase-commit",
          phase: "commit_review",
          status: "completed",
          attempt: 1,
          result: {
            artifact: {
              recommendation: "commit",
              continuityAdvice: [{
                claimRef: "claim:one",
                proseExcerpt: "昨天留下的痕迹仍在。",
                verdict: "conflict",
                summary: "相对时间与当前场景入口不一致",
                evidenceRefs: ["evidence_1"],
                suggestedDirection: "改成与当前场景时间一致的表达。",
              }],
              finalSelfReview: "建议不阻断提交",
            },
          },
          usage: {},
          startedAtMs: 1,
          finishedAtMs: 2,
        }],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).toContain("连续性建议")
    expect(html).toContain("昨天留下的痕迹仍在。")
    expect(html).toContain("冲突")
    expect(html).toContain("改成与当前场景时间一致的表达。")
    expect(html).toContain("phase-detail done")
    expect(html).not.toContain("class=\"task-error\"")
    expect(html).not.toContain("<details class=\"continuity-advice\" open=\"\"")
  })

  it("hides retired turn review rows on a completed historical task", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "completed",
        lastPhase: "commit_review",
        phaseRuns: [
          { phaseRunId: "p-emerge", phase: "emergence_review", status: "completed", attempt: 1, usage: {}, startedAtMs: 1, finishedAtMs: 2 },
          { phaseRunId: "p-settings", phase: "settings_extraction", status: "completed", attempt: 1, usage: {}, startedAtMs: 3, finishedAtMs: 4 },
          { phaseRunId: "p-gov", phase: "graph_governance_review", status: "completed", attempt: 1, usage: {}, startedAtMs: 5, finishedAtMs: 6 },
          { phaseRunId: "p-settle", phase: "settlement_review", status: "completed", attempt: 1, usage: {}, startedAtMs: 7, finishedAtMs: 8 },
          { phaseRunId: "p-commit", phase: "commit_review", status: "completed", attempt: 1, usage: {}, startedAtMs: 9, finishedAtMs: 10 },
        ],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).not.toContain("审查出现依据")
    expect(html).not.toContain("抽取设定提案")
    expect(html).not.toContain("整体治理审核")
    expect(html).not.toContain("结算资料返回路径")
    expect(html).not.toContain("最终提交审查")
    expect(html).toContain("生成新草稿")
    expect(html).toContain("分步治理世界图")
  })

  it("updates the process view when another phase run is returned", () => {
    const baseTask = {
      status: "running",
      lastPhase: "interpret",
      phaseRuns: [{
        phaseRunId: "phase-1",
        phase: "interpret",
        status: "completed",
        attempt: 1,
        usage: { modelCalls: 1, inputTokens: 100, outputTokens: 40 },
        startedAtMs: 1,
        finishedAtMs: 2,
      }],
      runtimeMetrics: runtimeMetricsFixture(1, 100, 40),
    } as const
    const updatedTask = {
      ...baseTask,
      lastPhase: "rule_assembly",
      phaseRuns: [...baseTask.phaseRuns, {
        phaseRunId: "phase-2",
        phase: "rule_assembly",
        status: "completed",
        attempt: 1,
        usage: { modelCalls: 2, inputTokens: 250, outputTokens: 60 },
        startedAtMs: 3,
        finishedAtMs: 4,
      }],
      runtimeMetrics: runtimeMetricsFixture(3, 350, 100),
    } as const

    const initialHtml = renderToStaticMarkup(React.createElement(ProcessPanel, { task: baseTask, onOpenCheckpoint: () => undefined }))
    const updatedHtml = renderToStaticMarkup(React.createElement(ProcessPanel, { task: updatedTask, onOpenCheckpoint: () => undefined }))

    expect(initialHtml).toContain("interpret")
    expect(initialHtml).toContain("1 活动链累计")
    expect(updatedHtml).toContain("rule_assembly")
    expect(updatedHtml).toContain("1 活动链累计")
    expect(updatedHtml).not.toContain("3 / 400")
  })

  it("summarizes repeated phase requests into compact phase metrics", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        status: "completed",
        lastPhase: "interpret",
        phaseRuns: [{
          phaseRunId: "phase-read",
          phase: "interpret",
          status: "completed",
          attempt: 1,
          result: { outcome: "request_read" },
          usage: { modelCalls: 1, inputTokens: 100, latencyMs: 1000, cacheHitInputTokens: 50, cacheMissInputTokens: 50 },
          startedAtMs: 1,
          finishedAtMs: 1001,
        }, {
          phaseRunId: "phase-final",
          phase: "interpret",
          status: "completed",
          attempt: 2,
          result: { outcome: "complete" },
          usage: { modelCalls: 3, inputTokens: 300, latencyMs: 3000, cacheHitInputTokens: 150, cacheMissInputTokens: 150 },
          startedAtMs: 1002,
          finishedAtMs: 4002,
        }],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).toContain("平均上下文请求 Token 数: 100")
    expect(html).toContain("平均 AI 请求数: 2")
    expect(html).toContain("平均 KV 缓存命中率: 50%")
    expect(html).toContain("平均请求时间: 1.0s")
    expect(html).toContain("当前阶段检索轮次: 1")
  })

  it("renders a blocked checkpoint with explicit user-controlled recovery", () => {
    const html = renderPortaledHtml(React.createElement(TaskCheckpointDialog, {
      task: {
        handle: { taskId: "task-1", status: "awaiting_user_decision" },
        status: "awaiting_user_decision",
        lastPhase: "draft",
        interruption: {
          kind: "limit_exhausted",
          message: "Turn deadline exceeded",
          blockedMetrics: ["wall_time"],
          phase: "draft",
        },
        phaseRuns: [{
          phaseRunId: "phase-1",
          phase: "interpret",
          status: "completed",
          attempt: 1,
          usage: { modelCalls: 1, inputTokens: 100, outputTokens: 30 },
          startedAtMs: 1,
          finishedAtMs: 2,
        }],
      },
      onClose: vi.fn(),
      onResume: vi.fn(() => Promise.resolve()),
      onRollbackRound: vi.fn(() => Promise.resolve()),
    }))

    expect(html).toContain("正文推演已暂停")
    expect(html).toContain("draft")
    expect(html).toContain("暂停原因")
    expect(html).toContain("本轮执行时间已到上限")
    expect(html).not.toContain("Turn deadline exceeded")
    expect(html).toContain("会自动重置已耗尽的执行限制")
    expect(html).toContain("回退本轮")
    expect(html).toContain("重试")
    expect(html).toContain("继续")
    expect(html).not.toContain("保持暂停")
    expect(html).not.toContain('data-testid="checkpoint-continue" disabled')
    expect(html).not.toContain('data-testid="checkpoint-retry" disabled')
  })

  it("shows a handle button on the interrupted phase so recovery can reopen after dismiss", () => {
    const html = renderToStaticMarkup(React.createElement(ProcessPanel, {
      task: {
        handle: { taskId: "task-deadline", status: "awaiting_user_decision" },
        status: "awaiting_user_decision",
        lastPhase: "graph_capacity_rewrite",
        error: { message: "Turn deadline exceeded while the model request was in flight." },
        interruption: {
          kind: "limit_exhausted",
          message: "Turn deadline exceeded while the model request was in flight.",
          blockedMetrics: ["wall_time"],
          phase: "graph_capacity_rewrite",
        },
        phaseRuns: [{
          phaseRunId: "phase-structure",
          phase: "graph_structure_plan",
          status: "completed",
          attempt: 1,
          usage: {},
          startedAtMs: 1,
          finishedAtMs: 2,
        }, {
          phaseRunId: "phase-rewrite",
          phase: "graph_capacity_rewrite",
          status: "running",
          attempt: 1,
          usage: {},
          startedAtMs: 3,
        }],
      },
      onOpenCheckpoint: () => undefined,
    }))

    expect(html).toContain("data-testid=\"phase-handle-graph_governance\"")
    expect(html).toContain("处理")
    expect(html).toContain("task-error")
    expect(html).toContain("task-error-dismiss")
  })

  it("renders settings extraction review checkpoint without blocked metrics", () => {
    const html = renderPortaledHtml(React.createElement(TaskCheckpointDialog, {
      task: {
        handle: { taskId: "task-settings", status: "waiting_for_review" },
        status: "waiting_for_review",
        lastPhase: "settings_extraction",
        interruption: {
          kind: "settings_extraction_review",
          message: "正文已生成，抽取了 1 条设定修订提案，请确认后再继续图治理",
          blockedMetrics: [],
          phase: "settings_extraction",
        },
        phaseRuns: [{
          phaseRunId: "phase-settings",
          phase: "settings_extraction",
          status: "completed",
          attempt: 1,
          usage: { modelCalls: 1, inputTokens: 100, outputTokens: 30 },
          startedAtMs: 1,
          finishedAtMs: 2,
        }],
      },
      project: {
        projectId: "project-test",
        displayName: "测试",
        workspaceRootRef: "C:\\Worldseed\\test",
      },
      onClose: vi.fn(),
      onResume: vi.fn(() => Promise.resolve()),
      onRollbackRound: vi.fn(() => Promise.resolve()),
    }))

    expect(html).toContain("设定抽取待确认")
    expect(html).toContain("settings_extraction")
    expect(html).toContain("暂停原因")
    expect(html).toContain("正文已生成，抽取了 1 条设定修订提案，请确认后再继续图治理")
    expect(html).toContain("继续图治理")
    expect(html).toContain("回退本轮")
    expect(html).not.toContain("保持暂停")
    expect(html).not.toContain("阻塞指标")
    expect(html).toContain("checkpoint-settings-review")
    expect(html).toContain("没有待确认的设定提案")
  })

  it("treats resume-already-running as progressed so the locked checkpoint can dismiss", () => {
    expect(isCheckpointResumeAlreadyProgressed("Task cannot resume from status: running")).toBe(true)
    expect(isCheckpointResumeAlreadyProgressed("Task cannot resume from status: completed")).toBe(true)
    expect(isCheckpointResumeAlreadyProgressed("仍有 2 条设定提案待确认")).toBe(false)
  })

  it("renders finalization recovery without implying another AI request", () => {
    const html = renderPortaledHtml(React.createElement(TaskCheckpointDialog, {
      task: {
        handle: { taskId: "task-finalize", status: "awaiting_user_decision" },
        status: "awaiting_user_decision",
        lastPhase: "commit_review",
        finalization: {
          finalizationId: "finalization-1",
          status: "scope_committed",
          chapterPath: "章节正文/第一章 世界种子.md",
          chapterHeading: "第一章 世界种子",
          sourceId: "source-1",
          contentDigest: "digest-1",
          committedSequence: 1,
        },
        interruption: {
          kind: "execution_error",
          message: "Chapter publish failed",
          blockedMetrics: [],
          phase: "commit_review",
        },
        phaseRuns: [],
      },
      onClose: vi.fn(),
      onResume: vi.fn(() => Promise.resolve()),
      onRollbackRound: vi.fn(() => Promise.resolve()),
    }))

    expect(html).toContain("正式章节收尾 · 等待发布章节")
    expect(html).toContain("暂停原因")
    expect(html).toContain("章节发布失败")
    expect(html).not.toContain("Chapter publish failed")
    expect(html).toContain("重试收尾步骤")
    expect(html).toContain("回退本轮")
    expect(html).toContain("data-testid=\"checkpoint-continue\"")
    expect(html).not.toContain("继续执行会重发当前模型请求")
    expect(html).not.toContain("此前阶段、读取结果和待提交作用域均已保存")
    expect(html).not.toContain("保持暂停")
  })
})

describe("checkpoint pause reason copy", () => {
  it("localizes technical interruption messages into Chinese pause reasons", () => {
    expect(resolveCheckpointPauseReason({
      isSettingsReview: false,
      blockedMetricCount: 0,
      interruptionKind: "execution_error",
      interruptionMessage: "driver has already been destroyed",
    })).toBe("本地数据库连接已关闭，请再点一次回退本轮（系统会自动重连）")
  })
})

describe("history panel contract", () => {
  it("renders persisted history controls, retention status, and branch actions", () => {
    const projectId = "11111111-1111-4111-8111-111111111111"
    const branchId = "21111111-1111-4111-8111-111111111111"
    const entryId = "31111111-1111-4111-8111-111111111111"
    const html = renderToStaticMarkup(React.createElement(HistoryPanel, {
      entries: [{
        entryId,
        projectId,
        branchId,
        kind: "manual",
        state: "paused_checkpoint",
        status: "ready",
        name: "手动保存 · 码头会面前",
        committedSequence: 7,
        checkpointId: "41111111-1111-4111-8111-111111111111",
        createdAtMs: 1_800_000,
      }],
      branches: [{
        branchId,
        projectId,
        name: "主世界线",
        status: "active",
        historyHeadEntryId: entryId,
        createdAtMs: 1,
        updatedAtMs: 2,
      }],
      activeBranchId: branchId,
      selectedEntryId: entryId,
      graphAnchorIds: [],
      retentionLimit: null,
      taskRunning: false,
      onOpenSettings: vi.fn(),
      onOpenCheckpoint: vi.fn(),
      onSave: vi.fn(() => Promise.resolve()),
      onRestore: vi.fn(() => Promise.resolve()),
      onContinueFrom: vi.fn(() => Promise.resolve()),
      onReturnPreviousRound: vi.fn(() => Promise.resolve()),
    }))

    expect(html).toContain("推演历史")
    expect(html).toContain("1 / 无上限")
    expect(html).toContain("返回上一轮")
    expect(html).toContain("手动保存 · 码头会面前")
    expect(html).toContain("恢复后保持暂停")
    expect(html).toContain("加载")
    expect(html).toContain("从这里继续")
    expect(html).not.toContain("模拟多历史切换")
  })

  it("uses the browser backend contract for real history overview and branching", async () => {
    const overview = await invokeBackend<{ entries: readonly { entryId: string }[] }>("history.list", {})
    const entryId = overview.entries[0]?.entryId
    expect(entryId).toBeDefined()
    const result = await invokeBackend<{ branch: { forkEntryId?: string } }>("history.continueFrom", { entryId })
    expect(result.branch.forkEntryId).toBe(entryId)
  })
})

describe("browser demo client contract", () => {
  it("returns the platform base rules for the base-rules path", async () => {
    const result = await invokeBackend<{ content: string }>("workspace.read", {
      relativePath: "世界推演规则/基础规则/base-rules.md",
    })

    expect(result.content).toContain("# StarseaFolio V1 基础规则")
    expect(result.content).toContain("平台锁定")
    expect(result.content).not.toContain("# 盐雾城")
  })

  it("returns chapter Markdown whose heading follows the requested chapter path", async () => {
    const result = await invokeBackend<{ content: string }>("workspace.read", {
      relativePath: "章节正文/第二章 北桥灯火.md",
    })

    expect(result.content).toContain("# 第二章 北桥灯火")
  })

  it("loads and saves project settings through the same backend contract", async () => {
    const loaded = await invokeBackend("project.settings.read", {})
    const saved = await invokeBackend("project.settings.save", {
      settings: {
        ...defaultProjectSettings,
        graph: { ...defaultProjectSettings.graph, maxDirectOutDegree: 18 },
      },
    })

    expect(loaded).toEqual(defaultProjectSettings)
    expect(saved).toMatchObject({ graph: { maxDirectOutDegree: 18 } })
  })
})

describe("project settings UI contract", () => {
  it("provides one IDEA-style entry for execution, retrieval, graph, and model settings", () => {
    const html = renderToStaticMarkup(React.createElement(ProjectSettingsDialog, {
      projectName: "雾港纪事",
      settings: defaultProjectSettings,
      activeModelName: "DeepSeek Chat",
      appUpdate: {
        info: null,
        checking: false,
        error: null,
        statusMessage: null,
        remote: null,
        refreshInfo: async () => undefined,
        checkNow: async () => null,
        openDownload: async () => undefined,
      },
      onClose: vi.fn(),
      onSave: vi.fn(),
      onOpenModelSettings: vi.fn(),
    }))

    expect(html).toContain("设置 / 雾港纪事")
    expect(html).toContain("推演执行")
    expect(html).toContain("资料检索")
    expect(html).toContain("世界图")
    expect(html).toContain("推演历史")
    expect(html).toContain("模型服务")
    expect(html).toContain("关于")
    expect(html).toContain("最大模型调用次数")
    expect(html).toContain("推演发散程度")
    expect(html).toContain("基于世界观生成设定")
    expect(html).toContain('data-view="list"')
    expect(html).toContain("选择设置项目查看或修改配置")
    expect(html).toContain("钩子时限强制完整")
    expect(html).toContain('data-testid="settings-require-hook-schedules-on"')
    expect(html).toContain('data-testid="settings-require-hook-schedules-off"')
  })
})

describe("world graph layout contract", () => {
  const graphSlice = {
    nodes: [
      { id: "scene", content: { text: "北桥灯火下的会面" } },
      { id: "time", content: { anchor: "第十二日 21:10" } },
      { id: "place", content: { anchor: "盐雾城北桥" } },
      { id: "policy", content: { note: "旧港封锁令" } },
    ],
    links: [
      { id: "l1", fromNodeId: "scene", toNodeId: "time", content: { note: "发生时间" } },
      { id: "l2", fromNodeId: "scene", toNodeId: "place", content: { note: "发生地点" } },
      { id: "l3", fromNodeId: "policy", toNodeId: "scene", content: { note: "促成" } },
    ],
    truncated: false,
  }

  it("creates deterministic layered levels without dropping disconnected roots", () => {
    expect(buildGraphLevelsForLayout(graphSlice)).toEqual([
      ["policy"],
      ["scene"],
      ["time", "place"],
    ])
  })

  it("extracts readable labels from generic graph payloads", () => {
    expect(graphContentLabel({ name: "林序" })).toBe("林序")
    expect(graphContentLabel({ title: "旧港封锁" })).toBe("旧港封锁")
    expect(graphContentLabel({ note: "桥下钥匙" })).toBe("桥下钥匙")
    expect(graphContentLabel({ identity: "向桐镇二" })).toBe("向桐镇二")
    expect(graphContentLabel(null)).toBe("未命名节点")
  })

  it("renders object graph content as labeled fields instead of raw JSON", () => {
    expect(graphFieldLabel("identity")).toBe("身份")
    expect(graphFieldLabel("knowledge")).toBe("知识")
    expect(graphFieldLabel("customKey")).toBe("customKey")
    const html = renderToStaticMarkup(React.createElement(GraphContentView, {
      content: { identity: "向桐镇二", knowledge: "保留原人生记忆" },
    }))
    expect(html).toContain("身份")
    expect(html).toContain("向桐镇二")
    expect(html).toContain("知识")
    expect(html).toContain("保留原人生记忆")
    expect(html).not.toContain("\"identity\"")
  })

  it("merges confirmed graph windows without duplicating nodes or links", () => {
    const merged = mergeGraphSlices({
      nodes: graphSlice.nodes.slice(0, 2),
      links: graphSlice.links.slice(0, 1),
      truncated: true,
    }, {
      nodes: graphSlice.nodes.slice(1, 4),
      links: graphSlice.links,
      truncated: false,
      anchorWindow: {
        requestedCount: 40,
        processedCount: 8,
        offset: 32,
        limit: 32,
        remainingCount: 0,
      },
    })

    expect(merged.nodes).toHaveLength(4)
    expect(merged.links).toHaveLength(3)
    expect(merged.truncated).toBe(false)
    expect(merged.anchorWindow?.remainingCount).toBe(0)
  })

  it("renders an empty state before a graph slice is available", () => {
    const html = renderToStaticMarkup(React.createElement(WorldGraph, { slice: undefined }))

    expect(html).toContain("完成一轮推演后")
    expect(html).toContain("出度 12")
    expect(html).toContain("分层避碰")
  })

  it("renders graph capacity values from project settings instead of fixed chips", () => {
    const html = renderToStaticMarkup(React.createElement(WorldGraph, {
      slice: undefined,
      settings: {
        ...defaultProjectSettings.graph,
        maxDirectOutDegree: 18,
        maxDirectInDegree: 16,
        mergeWarningThreshold: 14,
      },
    }))

    expect(html).toContain("出度 18")
    expect(html).toContain("入度 16")
    expect(html).toContain("合并预警 14")
  })
})
