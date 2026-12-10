import type {
  ChapterNarrativeIntent,
  ConversationArchiveQuery,
  ProjectId,
  SynopsisAuthorAnswer,
  SynopsisConversationTodo,
  VisibleModelContextMessage,
} from "@starseafolio/contracts"
import { characterUpdateSchema, conversationArchiveQuerySchema, type CharacterUpdate } from "@starseafolio/contracts"
import { compositionReviewCandidateSchema, listPlatformSkills, resolveSkillDefinition, type CompositionReviewCandidate } from "@starseafolio/prompt-contracts"
import { digest, isWorkDescriptionRulePath, WORK_DESCRIPTION_RULES_DIR } from "../../core/index.js"
import { renderRuntimePrompt } from "../../core/runtime-prompt.js"
import { ChapterPatchError, normalizeNewlines } from "./chapter-file-tools-port.js"
import { WorkspaceVersionConflictError } from "../workspace/ports/workspace-port.js"
import type { AIModelPort } from "../turns/ports/ai-model-port.js"
import type { SynopsisBashResult } from "./synopsis-host-bash.js"

export type SynopsisToolContext = Readonly<{
  projectId: ProjectId
  workspaceRootRef: string
  sessionId: string
  chapterSequence: number
  model: AIModelPort
  chapterIntent?: ChapterNarrativeIntent
  presentation?: Readonly<{
    descriptionRulePath?: string | undefined
    proseStyleRulePath?: string | undefined
    minimumWordCount: number
    maximumWordCount: number
  }>
  maxModelCalls?: number
  deadlineMs?: number
  signal?: AbortSignal
}>

export type SynopsisWorkflowToolInput = SynopsisToolContext & Readonly<{
  userInput: string
  heading?: string
  /** When set, generate drafts for these chapters (one model turn pipeline per chapter; results returned together). */
  chapterSequences?: readonly number[]
}>
export type SynopsisWorkflowToolResult = Readonly<{
  revisionTaskId: string
  chapterId: string
  draftVersionId: string
  draftLabel: string
  heading: string
  body: string
  summary?: string
  chapterSequence?: number
  drafts?: readonly Readonly<{
    revisionTaskId: string
    chapterId: string
    draftVersionId: string
    draftLabel: string
    heading: string
    body: string
    chapterSequence: number
  }>[]
}>
export type SynopsisPublishDraftInput = SynopsisToolContext & Readonly<{ revisionTaskId: string; draftVersionId: string }>
export type SynopsisPublishDraftResult = Readonly<{
  revisionTaskId: string
  chapterId: string
  draftVersionId: string
  status: string
  summary?: string
  graphSyncStatus?: string
  error?: string
}>
export type SynopsisRestageInput = SynopsisToolContext & Readonly<{
  targetStage: "synopsis" | "outline"
  reason: string
}>
export type SynopsisRestageResult = Readonly<{
  chapterSequence: number
  targetStage: "synopsis" | "outline"
  reason: string
  synopsisConfirmedCleared: boolean
  clearedOutlinePath?: string
  archivedBodyPath?: string
  retiredBodyPath?: string
  focusKind: "plot_synopsis" | "plot_outline"
  synopsisPath?: string
  outlinePath?: string
}>
export type SynopsisBashInput = SynopsisToolContext & Readonly<{
  command: string
  cwd?: string
  timeoutMs?: number
}>
export type SynopsisTodoWriteInput = SynopsisToolContext & Readonly<{
  todos: readonly SynopsisConversationTodo[]
  merge?: boolean
}>
export type SynopsisTodoWriteResult = Readonly<{
  todos: readonly SynopsisConversationTodo[]
  merge: boolean
}>
export type SynopsisMemoryWriteInput = SynopsisToolContext & Readonly<{
  target: "index" | "topic"
  markdown: string
  /** Required when target=topic; basename or path under 世界推演规则/Agent记忆/ */
  filename?: string
}>
export type SynopsisMemoryWriteResult = Readonly<{
  relativePath: string
  target: "index" | "topic"
  truncated: boolean
  byteLength: number
}>
export type SynopsisLoadSkillInput = SynopsisToolContext & Readonly<{
  skillId: string
  includeReferences?: boolean
}>
export type SynopsisLoadSkillResult = Readonly<{
  skillId: string
  name: string
  includeReferences: boolean
  text: string
  digest: string
}>
export type SynopsisReferenceSearchInput = SynopsisToolContext & Readonly<{ title: string }>
export type SynopsisReferenceDownloadInput = SynopsisToolContext & Readonly<{ bookId: string; title: string; chapterLimit?: number; startChapter?: number }>
export type SynopsisReferenceCandidate = Readonly<{ bookId?: string; title: string; url: string; synopsis?: string; author?: string; originalTitle?: string; language?: string; source?: string }>
export type SynopsisReferenceResult = Readonly<{
  title: string
  output: string
  candidates?: readonly SynopsisReferenceCandidate[]
  importedFiles?: readonly string[]
  candidateUrls?: readonly string[]
}>
export type SynopsisRenameChapterInput = SynopsisToolContext & Readonly<{ title: string }>
export type SynopsisRenameChapterResult = Readonly<{
  chapterSequence: number
  title: string
  previousTitle: string
  synopsisPath: string
  notices: readonly string[]
}>
export type SynopsisEditDraftOp = Readonly<{ oldText: string; newText: string }>
export type SynopsisEditDraftInput = SynopsisToolContext & Readonly<{
  ops: readonly SynopsisEditDraftOp[]
  heading?: string
  baseDigest?: string
}>
export type SynopsisEditDraftResult = (SynopsisWorkflowToolResult | SynopsisTemporaryDraftReceipt) & Readonly<{
  appliedCount: number
  notices: readonly string[]
}>
export type SynopsisWriteSynopsisInput = SynopsisToolContext & Readonly<{
  mode?: "full" | "patch"
  markdown?: string
  ops?: readonly SynopsisEditDraftOp[]
  baseDigest?: string
}>
type SavedPlanningReceipt = Readonly<{ persisted: true; path: string; baseDigest: string }>
export type SynopsisWriteSynopsisResult = Readonly<{ markdown: string; charCount: number }> & Partial<SavedPlanningReceipt>
export type SynopsisWriteOutlineInput = SynopsisToolContext & Readonly<{
  mode?: "full" | "patch"
  markdown?: string
  ops?: readonly SynopsisEditDraftOp[]
  baseDigest?: string
}>
export type SynopsisWriteOutlineResult = Readonly<{
  mode: "full" | "patch"
  markdown?: string
  ops?: readonly SynopsisEditDraftOp[]
  baseDigest?: string
  charCount?: number
}> & Partial<SavedPlanningReceipt>
export type SynopsisWriteDraftInput = SynopsisToolContext & Readonly<{
  body: string
  heading?: string
  /** full (default) = one-shot body; chunk = append to host buffer until done. */
  mode?: "full" | "chunk"
  chunkIndex?: number
  done?: boolean
}>
export type SynopsisWriteDraftChunkProgress = Readonly<{
  index: number
  nextIndex: number
  receivedChars: number
  done: boolean
}>
export type SynopsisTemporaryDraftReceipt = Readonly<{
  saved: false
  draftSnapshotId: string
  baseDigest: string
  heading: string
  body: string
}>
export type SynopsisCompositionReviewInput = SynopsisToolContext & CompositionReviewCandidate
export type SynopsisCompositionReviewResult = Readonly<{ status: "review_recorded" | "review_rejected"; verdict: "pass" | "revise"; message: string }>
export type SynopsisWriteDraftResult = Readonly<{
  notices: readonly string[]
  chunk?: SynopsisWriteDraftChunkProgress
  /** Compose writes can return only a turn-local snapshot, not a saved version. */
  saved?: false
  draftSnapshotId?: string
  baseDigest?: string
  unchanged?: true
  revisionTaskId?: string
  chapterId?: string
  draftVersionId?: string
  draftLabel?: string
  heading?: string
  body?: string
  chapterSequence?: number
  summary?: string
  drafts?: SynopsisWorkflowToolResult["drafts"]
}>
type SynopsisChapterFile = Readonly<{
  path: string
  kind: "synopsis" | "outline" | "draft"
  access: "read" | "edit" | "write"
}>

export type SynopsisWorkflowToolCallbacks = Readonly<{
  /** Separate from the chapter paths: creation grants apply only to direct-child book Markdown. */
  bookFiles?: Readonly<{
    paths: readonly string[]
    read: (path: string, signal?: AbortSignal) => Promise<{ content: string; baseDigest: string; exists: true }>
    create: (path: string, content: string, signal?: AbortSignal) => Promise<{ baseDigest: string }>
    edit: (path: string, baseDigest: string, ops: readonly SynopsisEditDraftOp[], signal?: AbortSignal) => Promise<{ baseDigest: string }>
  }>
  chapterFiles?: readonly SynopsisChapterFile[]
  readChapterFile?: (input: SynopsisToolContext & { kind: SynopsisChapterFile["kind"] }) => Promise<{
    content: string
    baseDigest?: string
    draftVersionId?: string
    draftLabel?: string
    draftSnapshotId?: string
    saved?: false
    exists: boolean
  }>
  updateCharacter?: (input: SynopsisToolContext & { update: CharacterUpdate }) => Promise<{ relativePath: string; content: string }>
  renameChapter?: (input: SynopsisRenameChapterInput) => Promise<SynopsisRenameChapterResult>
  writeSynopsis?: (input: SynopsisWriteSynopsisInput) => Promise<SynopsisWriteSynopsisResult>
  writeOutline?: (input: SynopsisWriteOutlineInput) => Promise<SynopsisWriteOutlineResult>
  writeDraft?: (input: SynopsisWriteDraftInput) => Promise<SynopsisWriteDraftResult>
  editDraft?: (input: SynopsisEditDraftInput) => Promise<SynopsisEditDraftResult>
  compositionReview?: (input: SynopsisCompositionReviewInput) => Promise<SynopsisCompositionReviewResult>
  executeWorkflowTool?: (input: SynopsisWorkflowToolInput) => Promise<SynopsisWorkflowToolResult>
  publishDraft?: (input: SynopsisPublishDraftInput) => Promise<SynopsisPublishDraftResult>
  restageChapter?: (input: SynopsisRestageInput) => Promise<SynopsisRestageResult>
  runBash?: (input: SynopsisBashInput) => Promise<SynopsisBashResult>
  writeTodos?: (input: SynopsisTodoWriteInput) => Promise<SynopsisTodoWriteResult>
  writeMemory?: (input: SynopsisMemoryWriteInput) => Promise<SynopsisMemoryWriteResult>
  loadSkill?: (input: SynopsisLoadSkillInput) => Promise<SynopsisLoadSkillResult>
  searchOriginalWork?: (input: SynopsisReferenceSearchInput) => Promise<SynopsisReferenceResult>
  downloadOriginalWork?: (input: SynopsisReferenceDownloadInput) => Promise<SynopsisReferenceResult>
  readConversationArchive?: (input: SynopsisToolContext & ConversationArchiveQuery) => Promise<object | undefined>
}>
type SynopsisChapterFileToolName = "read_file" | "write_file" | "edit_file"

export type SynopsisToolName =
  | SynopsisChapterFileToolName
  | "character_update"
  | "rename_chapter"
  | "write_synopsis"
  | "write_outline"
  | "write_draft"
  | "edit_draft"
  | "composition_review"
  | "chapter_workflow"
  | "publish_draft"
  | "restage_chapter"
  | "bash"
  | "todo_write"
  | "memory_write"
  | "load_skill"
  | "original_work_search"
  | "original_work_download"
  | "conversation_archive"
export type SynopsisToolRequest = Readonly<{
  name: SynopsisToolName
  action: "describe" | "invoke"
  arguments?: string | undefined
}>
export function chapterPatchIdentity(request: SynopsisToolRequest, callbacks: SynopsisWorkflowToolCallbacks) {
  if (request.action !== "invoke") return undefined
  const { name } = request
  if (name !== "edit_file" && name !== "edit_draft" && name !== "write_synopsis" && name !== "write_outline") return undefined
  let args: Record<string, unknown> = {}
  try {
    args = parseArguments(request.arguments, name === "edit_file" ? ["path", "baseDigest", "ops"]
      : name === "edit_draft" ? ["heading", "baseDigest", "ops"] : ["mode", "markdown", "baseDigest", "ops"])
  } catch {
    // Preserve the executor's validation error; invalid JSON is also eligible for the retry guard.
  }
  if ((name === "write_synopsis" || name === "write_outline") && args.mode !== "patch") return undefined
  const path = typeof args.path === "string" ? args.path : undefined
  const kind = name === "edit_file" ? callbacks.chapterFiles?.find((file) => file.path === path)?.kind
    : name === "edit_draft" ? "draft" : name === "write_synopsis" ? "synopsis" : "outline"
  let operation = digest(request.arguments ?? "")
  try {
    const ops = requiredDraftEditOps(args.ops).map(({ oldText, newText }) => [normalizeNewlines(oldText), normalizeNewlines(newText)])
    operation = digest([args.heading ?? null, ops])
  } catch {
    // Invalid operations are keyed by their raw input until the model corrects the arguments.
  }
  return { target: kind ?? path ?? name, path, operation, baseDigest: typeof args.baseDigest === "string" ? args.baseDigest.trim() : undefined }
}

export type SynopsisDraftReference = Readonly<{
  revisionTaskId: string
  draftVersionId: string
  draftLabel: string
  heading: string
}>

const protocol = "synopsis-tools-v1"
export const DESCRIBE_REQUIRED_MESSAGE = renderRuntimePrompt("discuss-tools", "describe-required")
const chapterFilePathParameter = "使用该工具 files 或 book 中公开的路径。新建仅限公布的 createDirectory 下直接子级 .md。"
const descriptions = {
  composition_review: {
    parameters: {
      synopsisDigest: "本轮最终梗概摘要",
      outlineDigest: "本轮最终细纲摘要",
      draftSnapshotId: "本轮草稿读取回执的 draftSnapshotId（未定版的快照，不是正式版本 ID）",
      draftDigest: "同一草稿读取回执的 baseDigest",
      settingLogic: "设定一致性与现实逻辑审核结果",
      deslop: "去 AI 味审核结果",
      verdict: "两项审核汇总结论",
    },
    writingGuide: "提交完整构思两项审核的最终结构化结果；退回时需先依意见返工并重新审核。",
  },
  read_file: {
    parameters: { path: chapterFilePathParameter },
    writingGuide: "读取当前章文件。result 包含 content、exists 和可用时的 baseDigest。可直接调用。",
  },
  write_file: {
    parameters: {
      path: chapterFilePathParameter,
      content: "必填。完整的梗概、细纲或草稿 Markdown，草稿分块时只提交当次新增正文。",
      mode: "章节默认 full。仅草稿支持 chunk 分块；单书目录只能用 create 新建。",
      chunkIndex: "仅 chunk 模式使用，从 0 开始依次递增。",
      done: "仅 chunk 模式使用，最后一块设为 true。",
    },
    writingGuide: "完整替换允许写入的当前章文件。草稿写入沿用草稿校验并创建待确认版本。可直接调用。",
  },
  edit_file: {
    parameters: {
      path: chapterFilePathParameter,
      ops: "必填。最多 20 条 {oldText,newText} 精确替换，按顺序应用，oldText 必须唯一匹配。",
      baseDigest: "可选。使用 read_file 返回的 baseDigest，确保基于同一版本修改。",
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "edit-file-guide", {}, undefined, true),
  },
  character_update: {
    parameters: {
      relativePath: renderRuntimePrompt("discuss-tools", "character-update-parameter-relative-path"),
      mode: renderRuntimePrompt("discuss-tools", "character-update-parameter-mode"),
      operations: renderRuntimePrompt("discuss-tools", "character-update-parameter-operations"),
      expectedContent: renderRuntimePrompt("discuss-tools", "character-update-parameter-expected-content"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "character-update-guide"),
  },
  rename_chapter: {
    parameters: {
      title: renderRuntimePrompt("discuss-tools", "rename-chapter-parameter-title"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "rename-chapter-guide"),
  },
  write_synopsis: {
    parameters: {
      mode: renderRuntimePrompt("discuss-tools", "write-synopsis-parameter-mode"),
      markdown: renderRuntimePrompt("discuss-tools", "write-synopsis-parameter-markdown"),
      ops: renderRuntimePrompt("discuss-tools", "write-synopsis-parameter-ops"),
      baseDigest: renderRuntimePrompt("discuss-tools", "write-synopsis-parameter-base-digest"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "write-synopsis-guide"),
  },
  write_outline: {
    parameters: {
      mode: renderRuntimePrompt("discuss-tools", "write-outline-parameter-mode"),
      markdown: renderRuntimePrompt("discuss-tools", "write-outline-parameter-markdown"),
      ops: renderRuntimePrompt("discuss-tools", "write-outline-parameter-ops"),
      baseDigest: renderRuntimePrompt("discuss-tools", "write-outline-parameter-base-digest"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "write-outline-guide"),
  },
  write_draft: {
    parameters: {
      mode: renderRuntimePrompt("discuss-tools", "write-draft-parameter-mode"),
      body: renderRuntimePrompt("discuss-tools", "write-draft-parameter-body"),
      heading: renderRuntimePrompt("discuss-tools", "write-draft-parameter-heading"),
      chunkIndex: renderRuntimePrompt("discuss-tools", "write-draft-parameter-chunk-index"),
      done: renderRuntimePrompt("discuss-tools", "write-draft-parameter-done"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "write-draft-guide"),
  },
  edit_draft: {
    parameters: {
      ops: renderRuntimePrompt("discuss-tools", "edit-draft-parameter-ops"),
      heading: renderRuntimePrompt("discuss-tools", "edit-draft-parameter-heading"),
      baseDigest: renderRuntimePrompt("discuss-tools", "edit-draft-parameter-base-digest"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "edit-draft-guide"),
  },
  chapter_workflow: {
    parameters: {
      userInput: renderRuntimePrompt("discuss-tools", "chapter-workflow-parameter-user-input"),
      heading: renderRuntimePrompt("discuss-tools", "chapter-workflow-parameter-heading"),
      chapterSequences: renderRuntimePrompt("discuss-tools", "chapter-workflow-parameter-chapter-sequences"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "chapter-workflow-guide"),
  },
  publish_draft: {
    parameters: {
      revisionTaskId: renderRuntimePrompt("discuss-tools", "publish-draft-parameter-revision-task-id"),
      draftVersionId: renderRuntimePrompt("discuss-tools", "publish-draft-parameter-draft-version-id"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "publish-draft-guide"),
  },
  restage_chapter: {
    parameters: {
      targetStage: renderRuntimePrompt("discuss-tools", "restage-chapter-parameter-target-stage"),
      reason: renderRuntimePrompt("discuss-tools", "restage-chapter-parameter-reason"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "restage-chapter-guide"),
  },
  bash: {
    parameters: {
      command: renderRuntimePrompt("discuss-tools", "bash-parameter-command"),
      cwd: renderRuntimePrompt("discuss-tools", "bash-parameter-cwd"),
      timeoutMs: renderRuntimePrompt("discuss-tools", "bash-parameter-timeout-ms"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "bash-guide"),
  },
  todo_write: {
    parameters: {
      todos: renderRuntimePrompt("discuss-tools", "todo-write-parameter-todos"),
      merge: renderRuntimePrompt("discuss-tools", "todo-write-parameter-merge"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "todo-write-guide"),
  },
  memory_write: {
    parameters: {
      target: renderRuntimePrompt("discuss-tools", "memory-write-parameter-target"),
      markdown: renderRuntimePrompt("discuss-tools", "memory-write-parameter-markdown"),
      filename: renderRuntimePrompt("discuss-tools", "memory-write-parameter-filename"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "memory-write-guide"),
  },
  load_skill: {
    parameters: {
      skillId: renderRuntimePrompt("discuss-tools", "load-skill-parameter-skill-id"),
      includeReferences: renderRuntimePrompt("discuss-tools", "load-skill-parameter-include-references"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "load-skill-guide"),
  },
  conversation_archive: {
    parameters: {
      operation: renderRuntimePrompt("discuss-tools", "conversation-archive-parameter-operation"),
      query: renderRuntimePrompt("discuss-tools", "conversation-archive-parameter-query"),
      role: renderRuntimePrompt("discuss-tools", "conversation-archive-parameter-role"),
      messageId: renderRuntimePrompt("discuss-tools", "conversation-archive-parameter-message-id"),
      offset: renderRuntimePrompt("discuss-tools", "conversation-archive-parameter-offset"),
    },
    writingGuide: renderRuntimePrompt("discuss-tools", "conversation-archive-guide"),
  },
  original_work_search: {
    parameters: { title: renderRuntimePrompt("discuss-tools", "original-work-search-parameter-title") },
    writingGuide: renderRuntimePrompt("discuss-tools", "original-work-search-guide"),
  },
  original_work_download: {
    parameters: { title: renderRuntimePrompt("discuss-tools", "original-work-download-parameter-title"), bookId: renderRuntimePrompt("discuss-tools", "original-work-download-parameter-book-id"), chapterLimit: renderRuntimePrompt("discuss-tools", "original-work-download-parameter-chapter-limit"), startChapter: renderRuntimePrompt("discuss-tools", "original-work-download-parameter-start-chapter") },
    writingGuide: renderRuntimePrompt("discuss-tools", "original-work-download-guide"),
  },
} as const

function isChapterFileTool(name: SynopsisToolName): name is SynopsisChapterFileToolName {
  return name === "read_file" || name === "write_file" || name === "edit_file"
}

function chapterFilesForTool(name: SynopsisChapterFileToolName, callbacks: SynopsisWorkflowToolCallbacks): readonly SynopsisChapterFile[] {
  return (callbacks.chapterFiles ?? []).filter((file) => {
    if (name === "read_file") return callbacks.readChapterFile !== undefined
    if (name === "write_file" ? file.access !== "write" : file.access === "read") return false
    if (file.kind === "synopsis") return callbacks.writeSynopsis !== undefined
    if (file.kind === "outline") return callbacks.writeOutline !== undefined
    return name === "write_file" ? callbacks.writeDraft !== undefined : callbacks.editDraft !== undefined
  })
}

function callbackForTool(
  name: Exclude<SynopsisToolName, SynopsisChapterFileToolName>,
  callbacks: SynopsisWorkflowToolCallbacks,
): ((input: never) => Promise<unknown>) | undefined {
  if (name === "character_update") return callbacks.updateCharacter
  if (name === "rename_chapter") return callbacks.renameChapter as ((input: never) => Promise<unknown>) | undefined
  if (name === "write_synopsis") return callbacks.writeSynopsis as ((input: never) => Promise<unknown>) | undefined
  if (name === "write_outline") return callbacks.writeOutline as ((input: never) => Promise<unknown>) | undefined
  if (name === "write_draft") return callbacks.writeDraft as ((input: never) => Promise<unknown>) | undefined
  if (name === "edit_draft") return callbacks.editDraft as ((input: never) => Promise<unknown>) | undefined
  if (name === "composition_review") return callbacks.compositionReview as ((input: never) => Promise<unknown>) | undefined
  if (name === "chapter_workflow") return callbacks.executeWorkflowTool as ((input: never) => Promise<unknown>) | undefined
  if (name === "publish_draft") return callbacks.publishDraft as ((input: never) => Promise<unknown>) | undefined
  if (name === "restage_chapter") return callbacks.restageChapter as ((input: never) => Promise<unknown>) | undefined
  if (name === "bash") return callbacks.runBash as ((input: never) => Promise<unknown>) | undefined
  if (name === "todo_write") return callbacks.writeTodos as ((input: never) => Promise<unknown>) | undefined
  if (name === "memory_write") return callbacks.writeMemory as ((input: never) => Promise<unknown>) | undefined
  if (name === "load_skill") return callbacks.loadSkill as ((input: never) => Promise<unknown>) | undefined
  if (name === "conversation_archive") return callbacks.readConversationArchive
  if (name === "original_work_search") return callbacks.searchOriginalWork
  return callbacks.downloadOriginalWork
}

export function isSynopsisToolAvailable(name: SynopsisToolName, callbacks: SynopsisWorkflowToolCallbacks): boolean {
  return isChapterFileTool(name)
    ? callbacks.bookFiles !== undefined || chapterFilesForTool(name, callbacks).length > 0
    : callbackForTool(name, callbacks) !== undefined
}

const chapterFileToolLabels = {
  read_file: "读取章节文件",
  write_file: "完整写入章节文件",
  edit_file: "精确编辑章节文件",
} as const

export function synopsisToolCatalog(callbacks: SynopsisWorkflowToolCallbacks, archiveNotice?: string, nativeOnly = false): string {
  const chapterFileTools = (["read_file", "write_file", "edit_file"] as const).flatMap((name) => {
    const files = chapterFilesForTool(name, callbacks)
    if (files.length === 0 && callbacks.bookFiles === undefined) return []
    const { parameters, writingGuide } = descriptions[name]
    return [{ name, displayName: chapterFileToolLabels[name], definition: writingGuide, parameters, files,
      ...(callbacks.bookFiles === undefined ? {} : { book: name === "write_file"
        ? { createDirectory: WORK_DESCRIPTION_RULES_DIR, mode: "create", directChildExtension: ".md", overwrite: false }
        : { paths: callbacks.bookFiles.paths, ...(name === "edit_file" ? { requiresBaseDigest: true } : {}) } }) }]
  })
  const instruction = renderRuntimePrompt("discuss-tools", nativeOnly ? "author-catalog" : "catalog-instruction")
  return JSON.stringify({
    protocol,
    instruction: chapterFileTools.length === 0 ? instruction
      : `${instruction}\n当前章文件工具 ${chapterFileTools.map((tool) => tool.name).join("、")} 按目录中各工具的 files 授权，可直接 invoke。`,
    ...(callbacks.chapterFiles === undefined ? {} : { chapterFiles: callbacks.chapterFiles }),
    ...(callbacks.readConversationArchive !== undefined && archiveNotice !== undefined
      ? { notice: archiveNotice } : {}),
    tools: [
      ...(callbacks.updateCharacter === undefined ? [] : [{
        name: "character_update", displayName: "人物字段工具",
        definition: renderRuntimePrompt("discuss-tools", "character-update-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "character-update-scenario"),
      }]),
      ...(callbacks.renameChapter === undefined ? [] : [{
        name: "rename_chapter", displayName: "章节改名",
        definition: renderRuntimePrompt("discuss-tools", "rename-chapter-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "rename-chapter-scenario"),
      }]),
      ...chapterFileTools,
      ...(callbacks.writeSynopsis === undefined ? [] : [{
        name: "write_synopsis", displayName: "写入梗概",
        definition: renderRuntimePrompt("discuss-tools", "write-synopsis-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "write-synopsis-scenario"),
      }]),
      ...(callbacks.writeOutline === undefined ? [] : [{
        name: "write_outline", displayName: "写入细纲",
        definition: renderRuntimePrompt("discuss-tools", "write-outline-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "write-outline-scenario"),
      }]),
      ...(callbacks.writeDraft === undefined ? [] : [{
        name: "write_draft", displayName: "写入草稿",
        definition: renderRuntimePrompt("discuss-tools", "write-draft-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "write-draft-scenario"),
      }]),
      ...(callbacks.editDraft === undefined ? [] : [{
        name: "edit_draft", displayName: "草稿局部修订",
        definition: renderRuntimePrompt("discuss-tools", "edit-draft-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "edit-draft-scenario"),
      }]),
      ...(callbacks.compositionReview === undefined ? [] : [{
        name: "composition_review", displayName: "构思双审结论",
        definition: "只在完整构思末尾调用。提交两项审核最终结论，并绑定本轮当前梗概、细纲摘要及草稿版本。该回执只记录候选审核结果，不替代最终门禁。",
        scenario: "两审必须都完成；如任一审核退回，先按梗概、细纲、草稿顺序返工并重新审核，再提交最终结果。",
      }]),
      ...(callbacks.executeWorkflowTool === undefined ? [] : [{
        name: "chapter_workflow",
        displayName: "正文推演工具",
        definition: renderRuntimePrompt("discuss-tools", "chapter-workflow-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "chapter-workflow-scenario"),
      }]),
      ...(callbacks.publishDraft === undefined ? [] : [{
        name: "publish_draft",
        displayName: "图治理工具",
        definition: renderRuntimePrompt("discuss-tools", "publish-draft-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "publish-draft-scenario"),
      }]),
      ...(callbacks.restageChapter === undefined ? [] : [{
        name: "restage_chapter",
        displayName: "章节阶段回退",
        definition: renderRuntimePrompt("discuss-tools", "restage-chapter-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "restage-chapter-scenario"),
      }]),
      ...(callbacks.runBash === undefined ? [] : [{
        name: "bash",
        displayName: "工作区 Bash",
        definition: renderRuntimePrompt("discuss-tools", "bash-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "bash-scenario"),
      }]),
      ...(callbacks.writeTodos === undefined ? [] : [{
        name: "todo_write",
        displayName: "Todo 清单",
        definition: renderRuntimePrompt("discuss-tools", "todo-write-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "todo-write-scenario"),
      }]),
      ...(callbacks.writeMemory === undefined ? [] : [{
        name: "memory_write",
        displayName: "Agent 记忆",
        definition: renderRuntimePrompt("discuss-tools", "memory-write-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "memory-write-scenario"),
      }]),
      ...(callbacks.loadSkill === undefined ? [] : [{
        name: "load_skill",
        displayName: "加载 Skill",
        definition: renderRuntimePrompt("discuss-tools", "load-skill-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "load-skill-scenario"),
      }]),
      ...(callbacks.readConversationArchive === undefined ? [] : [{
        name: "conversation_archive", displayName: "会话存档",
        definition: renderRuntimePrompt("discuss-tools", "conversation-archive-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "conversation-archive-scenario"),
      }]),
      ...(callbacks.searchOriginalWork === undefined ? [] : [{
        name: "original_work_search", displayName: "同人原作资料搜索",
        definition: renderRuntimePrompt("discuss-tools", "original-work-search-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "original-work-search-scenario"),
      }]),
      ...(callbacks.downloadOriginalWork === undefined ? [] : [{
        name: "original_work_download", displayName: "原作小说下载",
        definition: renderRuntimePrompt("discuss-tools", "original-work-download-definition"),
        scenario: renderRuntimePrompt("discuss-tools", "original-work-download-scenario"),
      }]),
    ],
  })
}

// Only a currently visible, system-authored description grants invocation access.
// The latest grant for each tool stays visible through context compaction.
export function hasVisibleToolDescription(messages: readonly VisibleModelContextMessage[], name: SynopsisToolName): boolean {
  return messages.some((message) => {
    if (message.role !== "system" || message.kind !== "phase_instruction") return false
    try {
      const result = JSON.parse(message.content) as Record<string, unknown>
      return result.protocol === protocol && result.name === name
        && result.action === "describe" && result.status === "described"
    } catch {
      return false
    }
  })
}

function parseArguments(raw: string | undefined, keys: readonly string[]): Record<string, unknown> {
  const value: unknown = JSON.parse(raw ?? "{}")
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("arguments 必须为 JSON 对象")
  const args = value as Record<string, unknown>
  if (Object.keys(args).some((key) => !keys.includes(key))) throw new Error("arguments 含未披露参数；不能覆盖章节、模型或项目")
  return args
}

function requiredText(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${key} 必须为非空字符串`)
  return value.trim()
}

/** Validate without altering draft bytes, including line endings and indentation. */
function requiredRawBody(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${key} 必须为非空字符串`)
  return value
}

/** Planning tools historically return LF Markdown and preserve its terminal newline. */
function requiredMarkdownBody(args: Record<string, unknown>, key: string): string {
  return requiredRawBody(args, key).replaceAll("\r\n", "\n")
}

function requiredTargetStage(args: Record<string, unknown>): "synopsis" | "outline" {
  const value = args.targetStage
  if (value !== "synopsis" && value !== "outline") {
    throw new Error("targetStage 必须为 \"synopsis\" 或 \"outline\"")
  }
  return value
}

function planningWriteArguments(raw: string | undefined): Omit<SynopsisWriteOutlineInput, keyof SynopsisToolContext> {
  const args = parseArguments(raw, ["mode", "markdown", "ops", "baseDigest"])
  const mode = args.mode === undefined ? "full" : args.mode
  if (mode !== "full" && mode !== "patch") {
    throw new Error('mode 必须为 "full" 或 "patch"')
  }
  if (mode === "patch") {
    return {
      mode,
      ops: requiredDraftEditOps(args.ops),
      ...(args.baseDigest === undefined ? {} : { baseDigest: requiredText(args, "baseDigest") }),
    }
  }
  return { mode, markdown: requiredMarkdownBody(args, "markdown"),
    ...(args.baseDigest === undefined ? {} : { baseDigest: requiredText(args, "baseDigest") }) }
}

function requiredBoolean(args: Record<string, unknown>, key: string): boolean {
  const value = args[key]
  if (typeof value !== "boolean") throw new Error(`${key} 必须为布尔值`)
  return value
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error("chunkIndex 必须为非负整数")
  }
  return value
}

function optionalPositiveIntArray(value: unknown): readonly number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("chapterSequences 必须为非空正整数数组")
  }
  const sequences: number[] = []
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1) {
      throw new Error("chapterSequences 每项必须为正整数")
    }
    sequences.push(item)
  }
  return sequences
}

function requiredDraftEditOps(raw: unknown): SynopsisEditDraftOp[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("ops 必须为非空数组")
  if (raw.length > 20) throw new Error("ops 最多 20 条")
  const ops: SynopsisEditDraftOp[] = []
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`ops[${String(index)}] 必须为对象`)
    }
    const record = item as Record<string, unknown>
    if (typeof record.oldText !== "string" || record.oldText.length === 0) {
      throw new Error(`ops[${String(index)}].oldText 必须为非空字符串`)
    }
    if (typeof record.newText !== "string") {
      throw new Error(`ops[${String(index)}].newText 必须为字符串`)
    }
    ops.push({ oldText: record.oldText, newText: record.newText })
  }
  return ops
}

function requiredTodos(raw: unknown): SynopsisConversationTodo[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("todos 必须为非空数组")
  const todos: SynopsisConversationTodo[] = []
  const seen = new Set<string>()
  let inProgress = 0
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("todos 每项必须为对象")
    }
    const record = item as Record<string, unknown>
    const id = typeof record.id === "string" ? record.id.trim() : ""
    const content = typeof record.content === "string" ? record.content.trim() : ""
    const status = record.status
    if (id.length === 0 || content.length === 0) throw new Error("todos.id/content 不能为空")
    if (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "cancelled") {
      throw new Error("todos.status 非法")
    }
    if (seen.has(id)) throw new Error(`todos.id 重复：${id}`)
    seen.add(id)
    if (status === "in_progress") inProgress += 1
    todos.push({ id, content, status })
  }
  if (inProgress > 1) throw new Error("同一时刻最多一个 in_progress todo")
  return todos
}

async function invokeChapterFileTool(
  name: SynopsisChapterFileToolName,
  file: SynopsisChapterFile,
  args: Record<string, unknown>,
  context: SynopsisToolContext,
  callbacks: SynopsisWorkflowToolCallbacks,
): Promise<Record<string, unknown>> {
  if (name === "read_file") {
    const result = await callbacks.readChapterFile!({ ...context, kind: file.kind })
    return { status: "file_read", result }
  }
  if (name === "edit_file") {
    const edits = {
      ops: requiredDraftEditOps(args.ops),
      ...(args.baseDigest === undefined ? {} : { baseDigest: requiredText(args, "baseDigest") }),
    }
    if (file.kind === "draft") {
      const result = await callbacks.editDraft!({ ...context, ...edits })
      return { status: "draft_edited", result }
    }
    const writePlanning = file.kind === "synopsis" ? callbacks.writeSynopsis! : callbacks.writeOutline!
    const result = await writePlanning({ ...context, mode: "patch", ...edits })
    return { status: file.kind === "synopsis" ? "synopsis_written" : "outline_written", result }
  }

  const mode = args.mode === undefined ? "full" : args.mode
  if (mode !== "full" && mode !== "chunk") throw new Error('mode 必须为 "full" 或 "chunk"')
  if (mode === "full" && (args.chunkIndex !== undefined || args.done !== undefined)) {
    throw new Error("chunkIndex 和 done 仅在 chunk 模式下可用")
  }
  const content = file.kind === "draft" ? requiredRawBody(args, "content") : requiredMarkdownBody(args, "content")
  if (file.kind !== "draft") {
    if (mode === "chunk") throw new Error("仅草稿支持 chunk 分块模式")
    const writePlanning = file.kind === "synopsis" ? callbacks.writeSynopsis! : callbacks.writeOutline!
    const result = await writePlanning({ ...context, mode, markdown: content })
    return { status: file.kind === "synopsis" ? "synopsis_written" : "outline_written", result }
  }
  const chunkIndex = optionalNonNegativeInt(args.chunkIndex)
  if (mode === "chunk" && chunkIndex === undefined) throw new Error("chunk 模式须提供 chunkIndex，从 0 起")
  const result = await callbacks.writeDraft!({
    ...context,
    body: content,
    mode,
    ...(chunkIndex === undefined ? {} : { chunkIndex }),
    ...(mode === "chunk" ? { done: args.done === undefined ? false : requiredBoolean(args, "done") } : {}),
  })
  return { status: result.chunk !== undefined && !result.chunk.done ? "draft_chunk_accepted" : "draft_written", result }
}

export function chapterPatchFailureResult(
  request: SynopsisToolRequest,
  context: Pick<SynopsisToolContext, "chapterSequence">,
  callbacks: SynopsisWorkflowToolCallbacks,
  failure: { code: string; message: string },
  details?: Omit<ChapterPatchError["details"], "code">,
): Record<string, unknown> {
  const patch = chapterPatchIdentity(request, callbacks)
  const file = patch?.path !== undefined
    ? callbacks.chapterFiles?.find((entry) => entry.path === patch.path)
    : callbacks.chapterFiles?.find((entry) => entry.kind === patch?.target)
  const readablePath = file !== undefined && chapterFilesForTool("read_file", callbacks).includes(file) ? file.path
    : patch?.path !== undefined && callbacks.bookFiles?.paths.includes(patch.path) ? patch.path : undefined
  const read = readablePath === undefined ? undefined : { name: "read_file", arguments: { path: readablePath } }
  const fullWrite = file !== undefined && chapterFilesForTool("write_file", callbacks).includes(file)
    ? { name: "write_file", arguments: { path: file.path }, contentParameter: "content" }
    : undefined
  return {
    protocol, name: request.name, action: request.action, chapterSequence: context.chapterSequence,
    ...(patch?.path === undefined && file === undefined ? {} : { path: patch?.path ?? file?.path }),
    status: "error", ...failure, ...details, appliedCount: 0,
    recovery: {
      ...(read === undefined ? {} : { read }),
      ...(fullWrite === undefined ? {} : { fullWrite }),
      instructions: [
        renderRuntimePrompt("discuss-tools", read === undefined ? "chapter-patch-read-without-file-tool" : "chapter-patch-recovery", {}, undefined, true),
        renderRuntimePrompt("discuss-tools", "chapter-patch-alternative", {}, undefined, true),
      ].join("\n"),
    },
  }
}

export async function executeSynopsisTool(input: Readonly<{
  request: SynopsisToolRequest
  context: SynopsisToolContext
  callbacks: SynopsisWorkflowToolCallbacks
  visibleMessages: readonly VisibleModelContextMessage[]
  contextSequenceBeforeTurn?: number
  listDrafts: () => Promise<readonly SynopsisDraftReference[]>
  /** False when this entry cannot publish. Interactive entries also require a live decision. */
  allowPublish?: boolean
  confirmPublish?: (draft: SynopsisDraftReference) => Promise<SynopsisAuthorAnswer>
  authorizeInvoke?: (request: SynopsisToolRequest) => Promise<boolean>
}>): Promise<Record<string, unknown>> {
  const { request, context, callbacks } = input
  const envelope = { protocol, name: request.name, action: request.action, chapterSequence: context.chapterSequence }
  let path: string | undefined
  context.signal?.throwIfAborted()
  try {
    if (!isSynopsisToolAvailable(request.name, callbacks)) {
      const message = request.name === "chapter_workflow"
        ? renderRuntimePrompt("discuss-tools", "chapter-workflow-unavailable")
        : "该工具当前不可用"
      return { ...envelope, status: "error", code: "tool_unavailable", message }
    }
    if (request.action === "describe") {
      return { ...envelope, status: "described", ...descriptions[request.name],
        ...(isChapterFileTool(request.name) ? { files: chapterFilesForTool(request.name, callbacks) } : {}),
        ...(request.name === "load_skill" ? { skills: listPlatformSkills().map(({ id, name, summary }) => ({ id, name, summary })) } : {}),
        ...(request.name === "publish_draft" ? {
          drafts: await input.listDrafts(),
          ...(input.confirmPublish ? { writingGuide: renderRuntimePrompt("discuss-tools", "author-publish-draft-guide", {}, undefined, true) } : {}),
        } : {}) }
    }
    const authorize = async () => {
      const allowed = await input.authorizeInvoke?.(request)
      context.signal?.throwIfAborted()
      return allowed !== false
    }
    const writeTool = request.action === "invoke" && ["write_file", "edit_file", "character_update", "rename_chapter",
      "write_synopsis", "write_outline", "write_draft", "edit_draft", "chapter_workflow", "restage_chapter", "bash",
      "memory_write", "original_work_download"].includes(request.name)
    const refused = { ...envelope, status: "error", code: "operation_not_authorized", message: "当前操作未获授权，未执行；不要以其他工具重复尝试。" }
    if (isChapterFileTool(request.name)) {
      const args = parseArguments(request.arguments, Object.keys(descriptions[request.name].parameters))
      if (typeof args.path !== "string" || args.path.trim().length === 0) throw new Error("path 必须为非空字符串")
      path = args.path
      const book = callbacks.bookFiles
      if (book !== undefined && path === path.trim() && !path.includes("\\") && isWorkDescriptionRulePath(path)) {
        if (request.name === "write_file") {
          if (args.mode !== "create" || args.chunkIndex !== undefined || args.done !== undefined) {
            return { ...envelope, path, status: "error", code: "create_mode_required", message: "本作品描写仅用 mode=create 新建；已有文件请读取后用 edit_file 和 baseDigest 编辑。" }
          }
          const content = requiredRawBody(args, "content")
          if (!(await authorize())) return { ...refused, path }
          return { ...envelope, path, status: "file_written", result: await book.create(path, content, context.signal) }
        }
        if (!book.paths.includes(path)) return { ...envelope, path, status: "error", code: "file_not_allowed", message: "此文件不在当前单书目录中；请核对路径。" }
        if (request.name === "read_file") return { ...envelope, path, status: "file_read", result: await book.read(path, context.signal) }
        const base = requiredText(args, "baseDigest"), ops = requiredDraftEditOps(args.ops)
        if (!(await authorize())) return { ...refused, path }
        return { ...envelope, path, status: "file_edited", result: await book.edit(path, base, ops, context.signal) }
      }
      const file = chapterFilesForTool(request.name, callbacks).find((item) => item.path === path)
      if (file === undefined) {
        return { ...envelope, path, status: "error", code: "file_not_allowed", message: "当前章工具目录未授权对此路径执行该操作" }
      }
      if (writeTool && !(await authorize())) return { ...refused, path }
      const outcome = await invokeChapterFileTool(request.name, file, args, context, callbacks)
      context.signal?.throwIfAborted()
      return { ...envelope, path, ...outcome }
    }
    // The prompt may ask for describe first. todo_write arguments are validated
    // directly; a missing describe must not block the invocation.
    if (request.name !== "todo_write" && !hasVisibleToolDescription(input.visibleMessages, request.name)) {
      return { ...envelope, status: "error", code: "describe_required", message: DESCRIBE_REQUIRED_MESSAGE }
    }
    if (writeTool && !(await authorize())) return refused
    if (request.name === "character_update") {
      const update = characterUpdateSchema.parse(JSON.parse(request.arguments ?? "{}"))
      if (callbacks.updateCharacter === undefined) throw new Error("人物字段工具不可用")
      const result = await callbacks.updateCharacter({ ...context, update })
      return { ...envelope, status: "character_updated", result }
    }
    if (request.name === "rename_chapter") {
      const args = parseArguments(request.arguments, ["title"])
      if (callbacks.renameChapter === undefined) throw new Error("章节改名工具不可用")
      const result = await callbacks.renameChapter({ ...context, title: requiredText(args, "title") })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "chapter_renamed", result }
    }
    if (request.name === "write_synopsis") {
      if (callbacks.writeSynopsis === undefined) throw new Error("写入梗概工具不可用")
      const result = await callbacks.writeSynopsis({ ...context, ...planningWriteArguments(request.arguments) })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "synopsis_written", result }
    }
    if (request.name === "write_outline") {
      if (callbacks.writeOutline === undefined) throw new Error("写入细纲工具不可用")
      const result = await callbacks.writeOutline({ ...context, ...planningWriteArguments(request.arguments) })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "outline_written", result }
    }
    if (request.name === "write_draft") {
      const args = parseArguments(request.arguments, ["mode", "body", "heading", "chunkIndex", "done"])
      if (callbacks.writeDraft === undefined) throw new Error("写入草稿工具不可用")
      const mode = args.mode === "chunk" ? "chunk" as const : "full" as const
      const chunkIndex = optionalNonNegativeInt(args.chunkIndex)
      const done = args.done === true || args.done === "true"
      const result = await callbacks.writeDraft({
        ...context,
        body: requiredRawBody(args, "body"),
        mode,
        ...(args.heading === undefined ? {} : { heading: requiredText(args, "heading") }),
        ...(chunkIndex === undefined ? {} : { chunkIndex }),
        ...(mode === "chunk" ? { done } : {}),
      })
      context.signal?.throwIfAborted()
      if (result.chunk !== undefined && result.chunk.done !== true) {
        return { ...envelope, status: "draft_chunk_accepted", result }
      }
      return { ...envelope, status: "draft_written", result }
    }
    if (request.name === "edit_draft") {
      const args = parseArguments(request.arguments, ["ops", "heading", "baseDigest"])
      if (callbacks.editDraft === undefined) throw new Error("草稿局部修订工具不可用")
      const result = await callbacks.editDraft({
        ...context,
        ops: requiredDraftEditOps(args.ops),
        ...(args.heading === undefined ? {} : { heading: requiredText(args, "heading") }),
        ...(args.baseDigest === undefined ? {} : { baseDigest: requiredText(args, "baseDigest") }),
      })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "draft_edited", result }
    }
    if (request.name === "composition_review") {
      const args = parseArguments(request.arguments, ["synopsisDigest", "outlineDigest", "draftSnapshotId", "draftDigest", "settingLogic", "deslop", "verdict"])
      if (callbacks.compositionReview === undefined) throw new Error("构思审核结果工具不可用")
      const review = compositionReviewCandidateSchema.parse(args)
      const result = await callbacks.compositionReview({ ...context, ...review })
      return { ...envelope, ...result }
    }
    if (request.name === "chapter_workflow") {
      const args = parseArguments(request.arguments, ["userInput", "heading", "chapterSequences"])
      const chapterSequences = optionalPositiveIntArray(args.chapterSequences)
      const result = await callbacks.executeWorkflowTool!({
        ...context,
        userInput: requiredText(args, "userInput"),
        ...(args.heading === undefined ? {} : { heading: requiredText(args, "heading") }),
        ...(chapterSequences === undefined ? {} : { chapterSequences }),
      })
      context.signal?.throwIfAborted()
      const multi = result.drafts !== undefined && result.drafts.length > 1
      return {
        ...envelope,
        status: multi ? "drafts_created" : "draft_created",
        result,
        ...(multi ? { chapterCount: result.drafts!.length } : {}),
      }
    }
    if (request.name === "restage_chapter") {
      const args = parseArguments(request.arguments, ["targetStage", "reason"])
      const result = await callbacks.restageChapter!({
        ...context,
        targetStage: requiredTargetStage(args),
        reason: requiredText(args, "reason"),
      })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "restaged", result }
    }
    if (request.name === "bash") {
      const args = parseArguments(request.arguments, ["command", "cwd", "timeoutMs"])
      const timeoutRaw = args.timeoutMs
      const timeoutMs = timeoutRaw === undefined
        ? undefined
        : (typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw)
          ? Math.trunc(timeoutRaw)
          : (() => { throw new Error("timeoutMs 必须为数字") })())
      const result = await callbacks.runBash!({
        ...context,
        command: requiredText(args, "command"),
        ...(args.cwd === undefined ? {} : { cwd: requiredText(args, "cwd") }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "bash_completed", result }
    }
    if (request.name === "todo_write") {
      const args = parseArguments(request.arguments, ["todos", "merge"])
      const todos = requiredTodos(args.todos)
      const merge = args.merge === undefined ? false : requiredBoolean(args, "merge")
      const result = await callbacks.writeTodos!({
        ...context,
        todos,
        merge,
      })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "todos_updated", result }
    }
    if (request.name === "memory_write") {
      const args = parseArguments(request.arguments, ["target", "markdown", "filename"])
      const target = args.target
      if (target !== "index" && target !== "topic") {
        throw new Error('target 必须为 "index" 或 "topic"')
      }
      const markdown = requiredMarkdownBody(args, "markdown")
      const filename = args.filename === undefined ? undefined : requiredText(args, "filename")
      if (target === "topic" && filename === undefined) {
        throw new Error("target=topic 时必须提供 filename")
      }
      const result = await callbacks.writeMemory!({
        ...context,
        target,
        markdown,
        ...(filename === undefined ? {} : { filename }),
      })
      context.signal?.throwIfAborted()
      return { ...envelope, status: "memory_written", result }
    }
    if (request.name === "load_skill") {
      const args = parseArguments(request.arguments, ["skillId", "includeReferences"])
      const skillId = requiredText(args, "skillId")
      const includeReferences = args.includeReferences === undefined
        ? false
        : requiredBoolean(args, "includeReferences")
      const contextSequenceBeforeTurn = input.contextSequenceBeforeTurn
      if (!listPlatformSkills().some((skill) => skill.id === skillId)) {
        return { ...envelope, status: "error", code: "skill_not_available", message: "当前创作台没有提供此 Skill。" }
      }
      const hasReferences = (resolveSkillDefinition(skillId)?.referenceResources.length ?? 0) > 0
      if (contextSequenceBeforeTurn !== undefined) {
        const prior = input.visibleMessages.find((message) => {
          if (message.sequence <= contextSequenceBeforeTurn || message.role !== "system"
            || message.kind !== "phase_instruction" || !message.content.startsWith('{"protocol":"synopsis-skills-v1"')) return false
          try {
            const receipt = JSON.parse(message.content) as {
              status?: string
              skillId?: string
              result?: { text?: string; includeReferences?: boolean }
            }
            return receipt.status === "skill_loaded" && receipt.skillId === skillId
              && typeof receipt.result?.text === "string" && receipt.result.text.length > 0
              && (!includeReferences || !hasReferences || receipt.result.includeReferences === true)
          } catch {
            return false
          }
        })
        if (prior !== undefined) {
          return { ...envelope, status: "skill_already_loaded", skillId }
        }
      }
      const result = await callbacks.loadSkill!({
        ...context,
        skillId,
        includeReferences,
      })
      context.signal?.throwIfAborted()
      return {
        ...envelope,
        status: "skill_loaded",
        protocol: "synopsis-skills-v1",
        skillId: result.skillId,
        result,
      }
    }
    if (request.name === "conversation_archive") {
      const query = conversationArchiveQuerySchema.parse(JSON.parse(request.arguments ?? "{}"))
      const result = await callbacks.readConversationArchive?.({ ...context, ...query })
      return result === undefined
        ? { ...envelope, status: "error", code: "archive_message_not_found", message: "当前会话存档中没有这条消息。" }
        : { ...envelope, status: query.operation === "read" ? "archive_message" : "archive_matches", result }
    }
    if (request.name === "original_work_search") {
      const args = parseArguments(request.arguments, ["title"])
      if (callbacks.searchOriginalWork === undefined) throw new Error("原作搜索不可用")
      const result = await callbacks.searchOriginalWork({ ...context, title: requiredText(args, "title") })
      return { ...envelope, status: result.candidateUrls?.length === 0 ? "reference_search_empty" : "reference_candidates_found", result }
    }
    if (request.name === "original_work_download") {
      const args = parseArguments(request.arguments, ["title", "bookId", "chapterLimit", "startChapter"])
      if (typeof args.chapterLimit !== "number" || !Number.isSafeInteger(args.chapterLimit) || args.chapterLimit < 1 || args.chapterLimit > 20_000) throw new Error("chapterLimit 必须为 1..20000 的整数；必须限定导入范围")
      if (args.startChapter !== undefined && (typeof args.startChapter !== "number" || !Number.isSafeInteger(args.startChapter) || args.startChapter < 1 || args.startChapter > 20_000)) throw new Error("startChapter 必须为 1..20000 的整数")
      if (callbacks.downloadOriginalWork === undefined) throw new Error("原作下载不可用")
      const result = await callbacks.downloadOriginalWork({ ...context, title: requiredText(args, "title"), bookId: requiredText(args, "bookId"), chapterLimit: args.chapterLimit, ...(args.startChapter === undefined ? {} : { startChapter: args.startChapter }) })
      return { ...envelope, status: "reference_imported", result }
    }
    if (input.allowPublish === false) {
      return {
        ...envelope,
        status: "error",
        code: "draft_confirmation_required",
        message: renderRuntimePrompt("discuss-tools", "publish-confirmation-required"),
      }
    }
    const args = parseArguments(request.arguments, ["revisionTaskId", "draftVersionId"])
    const revisionTaskId = requiredText(args, "revisionTaskId")
    const draftVersionId = requiredText(args, "draftVersionId")
    const findRequestedDraft = async () => (await input.listDrafts()).find(draft =>
      draft.revisionTaskId === revisionTaskId && draft.draftVersionId === draftVersionId)
    const draft = await findRequestedDraft()
    const stale = { ...envelope, status: "error", code: "draft_not_in_focus", message: renderRuntimePrompt("discuss-tools", "draft-not-in-focus") }
    if (!draft) return stale
    context.signal?.throwIfAborted()
    let confirmation: { answer: SynopsisAuthorAnswer; draft: SynopsisDraftReference } | undefined
    if (input.confirmPublish) {
      const answer = await input.confirmPublish(draft)
      confirmation = { answer, draft }
      context.signal?.throwIfAborted()
      if (answer.kind !== "option" || answer.optionIndex !== 0) {
        return { ...envelope, status: "publication_discussion", confirmation,
          message: answer.kind === "custom" ? "作者提供了其他想法，本轮未提交发布，请按原话回复。" : "作者选择仅讨论，本轮未提交发布。" }
      }
      if (!await findRequestedDraft()) return { ...stale, confirmation }
    }
    context.signal?.throwIfAborted()
    const result = await callbacks.publishDraft!({ ...context, revisionTaskId, draftVersionId })
    context.signal?.throwIfAborted()
    const decision = confirmation === undefined ? {} : { confirmation }
    if (result.error !== undefined) {
      return { ...envelope, ...decision, status: "error", code: "publication_failed", message: result.error, result }
    }
    return { ...envelope, ...decision, status: "publication_submitted", result }
  } catch (error) {
    context.signal?.throwIfAborted()
    const errorMessage = error instanceof Error ? error.message : String(error)
    if (error instanceof WorkspaceVersionConflictError) {
      return { ...envelope, path: error.path, status: "error", code: "base_digest_mismatch", message: errorMessage,
        ...(error.currentDigest === null ? {} : { baseDigest: error.currentDigest }),
        recovery: { read: { name: "read_file", arguments: { path: error.path } } } }
    }
    if (error instanceof ChapterPatchError) {
      const { code, ...details } = error.details
      return chapterPatchFailureResult(request, context, callbacks, { code, message: errorMessage }, details)
    }
    if (chapterPatchIdentity(request, callbacks) !== undefined) {
      return chapterPatchFailureResult(request, context, callbacks, { code: "tool_failed", message: errorMessage })
    }
    if (request.name === "original_work_download"
      && /只能下载本次原作搜索返回|没有可核对的作品简介|书籍详情与搜索候选不匹配/iu.test(errorMessage)) {
      return { ...envelope, status: "reference_candidate_rejected", code: "candidate_not_verified", message: errorMessage }
    }
    return { ...envelope, ...(path === undefined ? {} : { path }), status: "error", code: "tool_failed", message: errorMessage }
  }
}
