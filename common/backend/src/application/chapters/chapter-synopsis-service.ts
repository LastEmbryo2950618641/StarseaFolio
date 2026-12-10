import type { ChapterSynopsis, ProjectId } from "@starseafolio/contracts"

import type { ChapterArtifactContentState } from "@starseafolio/contracts"
import type { WorkspacePort } from "../workspace/index.js"
import type { SqliteChapterSynopsisRepository } from "../../infrastructure/sqlite/repositories/sqlite-chapter-synopsis-repository.js"
import type { SqliteSynopsisConversationRepository } from "../../infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { DEFAULT_VOLUME_FOLDER_NAME, extractVolumeFolderNameFromPath } from "../../core/chapters/chapter-volume.js"
import { normalizeChapterHeading, parseChapterSequenceFromLabel } from "../../core/chapters/chapter-document.js"
import {
  deriveOutlineMarkdownPath,
  deriveSynopsisMarkdownPath,
  isChapterBodyMarkdownPath,
  isChapterPlanningMarkdownPath,
  isOutlineMarkdownPath,
  isSynopsisMarkdownPath,
  isSynopsisPlaceholderDocument,
  parseOutlineMarkdownPath,
  parseSynopsisMarkdownPath,
  parseSynopsisTitleFromLabel,
  isOutlinePlaceholderDocument,
  siblingPlanningMarkdownPath,
} from "../../core/chapters/synopsis-path.js"
import { runtimeLog } from "../../infrastructure/diagnostics/index.js"
import { digest } from "../../core/identity/digest.js"
import { renderRuntimePrompt } from "../../core/runtime-prompt.js"

export type ChapterSynopsisServiceDependencies = Readonly<{
  synopsis: SqliteChapterSynopsisRepository
  conversation: SqliteSynopsisConversationRepository
  workspace: WorkspacePort
  now: () => number
}>

export type CapturedSynopsisRematerialize = Readonly<{
  relativePath: string
  markdown: string
  chapterSequence?: number
  sessionId?: string
}>

export type PlanningChapterHeading = Readonly<{
  titleLabel: string
  volumeFolderName: string
  sourcePath: string
}>

export type ChapterWorkflowGate = Readonly<{
  chapterSequence: number
  synopsis: Readonly<{ ready: boolean; confirmed: boolean; contentState: ChapterArtifactContentState; path?: string; markdown: string; writeCount: number }>
  outline: Readonly<{ ready: boolean; contentState: ChapterArtifactContentState; path?: string; markdown: string; writeCount: number }>
  draft: Readonly<{ contentState: ChapterArtifactContentState; versionId?: string }>
  body: Readonly<{ path?: string; markdown: string; writeCount: number }>
  readyForDraft: boolean
  blockedReasons: readonly string[]
}>

/** Injected into synopsisDiscuss when body vs planning titles diverge for the same sequence. */
export type TitleAlignmentIssue = Readonly<{
  chapterSequence: number
  bodyPath: string
  bodyHeading: string
  planningHeading: string
  planningPaths: readonly string[]
  recommendedTarget: "body" | "planning"
  remediation: string
}>

export class ChapterSynopsisService {
  public constructor(private readonly dependencies: ChapterSynopsisServiceDependencies) {}

  /** The planning chain is a backend prerequisite shared by every draft caller. */
  public async getWorkflowGate(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
  }>): Promise<ChapterWorkflowGate> {
    const planning = await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)
    const synopsis = planning.find((entry) => entry.kind === "synopsis")
    const outline = planning.find((entry) => entry.kind === "outline")
    const synopsisMarkdown = synopsis === undefined ? "" : await this.readPlanningFile(input.workspaceRootRef, synopsis.path)
    const outlineMarkdown = outline === undefined ? "" : await this.readPlanningFile(input.workspaceRootRef, outline.path)
    const bodyFile = await this.findBodyForSequence(input.workspaceRootRef, input.chapterSequence)
    const bodyMarkdown = bodyFile === undefined ? "" : await this.readPlanningFile(input.workspaceRootRef, bodyFile.path)
    const session = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    const storedState = await this.dependencies.conversation.findChapterArtifactState(input.projectId, input.chapterSequence)
    let synopsisContentState = storedState?.synopsisContentState
      ?? session?.synopsisContentState
      ?? (session?.lastAgentDigest === undefined ? "empty" : "ai_written")
    let outlineContentState = storedState?.outlineContentState
      ?? session?.outlineContentState
      ?? (session?.lastOutlineAgentDigest === undefined ? "empty" : "ai_written")
    if (storedState === undefined) {
      synopsisContentState = hasPlanningContent(synopsisMarkdown, true) ? "manual_modified" : "empty"
      outlineContentState = hasPlanningContent(outlineMarkdown, false) ? "manual_modified" : "empty"
      await this.dependencies.conversation.updateChapterArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        synopsisContentState,
        outlineContentState,
        synopsisDigest: digest(synopsisMarkdown),
        outlineDigest: digest(outlineMarkdown),
        bodyDigest: digest(bodyMarkdown),
        synopsisHasContent: hasPlanningContent(synopsisMarkdown, true),
        outlineHasContent: hasPlanningContent(outlineMarkdown, false),
        bodyHasContent: bodyMarkdown.trim().length > 0,
        updatedAtMs: this.dependencies.now(),
      })
    }
    if (storedState !== undefined && storedState.synopsisDigest !== digest(synopsisMarkdown)) {
      synopsisContentState = hasPlanningContent(synopsisMarkdown, true) ? "manual_modified" : "empty"
      await this.dependencies.conversation.updateChapterArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        synopsisContentState,
        synopsisDigest: digest(synopsisMarkdown),
        synopsisHasContent: hasPlanningContent(synopsisMarkdown, true),
        updatedAtMs: this.dependencies.now(),
      })
      if (session !== undefined) {
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          synopsisContentState,
          synopsisConfirmedAtMs: null,
          updatedAtMs: this.dependencies.now(),
        })
      }
    }
    if (storedState !== undefined && storedState.outlineDigest !== digest(outlineMarkdown)) {
      outlineContentState = hasPlanningContent(outlineMarkdown, false) ? "manual_modified" : "empty"
      await this.dependencies.conversation.updateChapterArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        outlineContentState,
        outlineDigest: digest(outlineMarkdown),
        outlineHasContent: hasPlanningContent(outlineMarkdown, false),
        updatedAtMs: this.dependencies.now(),
      })
      if (session !== undefined) {
        await this.dependencies.conversation.updateSession({
          sessionId: session.sessionId,
          outlineContentState,
          updatedAtMs: this.dependencies.now(),
        })
      }
    }
    if (storedState !== undefined && storedState.bodyDigest !== digest(bodyMarkdown)) {
      await this.dependencies.conversation.updateChapterArtifactState({
        projectId: input.projectId,
        chapterSequence: input.chapterSequence,
        bodyDigest: digest(bodyMarkdown),
        bodyHasContent: bodyMarkdown.trim().length > 0,
        updatedAtMs: this.dependencies.now(),
      })
    }
    const draftContentState = storedState?.draftContentState ?? session?.draftContentState ?? "empty"
    const synopsisReady = synopsisContentState !== "empty" && hasPlanningContent(synopsisMarkdown, true)
    const outlineReady = outlineContentState !== "empty" && hasPlanningContent(outlineMarkdown, false)
    const synopsisConfirmed = synopsisReady && session?.synopsisConfirmedAtMs !== undefined
    const draftVersionId = storedState?.draftVersionId ?? session?.draftVersionId
    const blockedReasons: string[] = []
    if (!synopsisReady) blockedReasons.push("本章必须先完成剧情梗概")
    if (!outlineReady) blockedReasons.push("本章必须先完成剧情细纲和人物准备")
    return {
      chapterSequence: input.chapterSequence,
      synopsis: {
        ready: synopsisReady,
        confirmed: synopsisConfirmed,
        contentState: synopsisContentState,
        ...(synopsis?.path === undefined ? {} : { path: synopsis.path }),
        markdown: synopsisMarkdown,
        writeCount: countAfterContentChange(storedState?.synopsisDigest, digest(synopsisMarkdown), storedState?.synopsisWriteCount ?? 0, hasPlanningContent(synopsisMarkdown, true)),
      },
      outline: {
        ready: outlineReady,
        contentState: outlineContentState,
        ...(outline?.path === undefined ? {} : { path: outline.path }),
        markdown: outlineMarkdown,
        writeCount: countAfterContentChange(storedState?.outlineDigest, digest(outlineMarkdown), storedState?.outlineWriteCount ?? 0, hasPlanningContent(outlineMarkdown, false)),
      },
      draft: {
        contentState: draftContentState,
        ...(draftVersionId === undefined ? {} : { versionId: draftVersionId }),
      },
      body: {
        ...(bodyFile === undefined ? {} : { path: bodyFile.path }),
        markdown: bodyMarkdown,
        writeCount: countAfterContentChange(storedState?.bodyDigest, digest(bodyMarkdown), storedState?.bodyWriteCount ?? 0, bodyMarkdown.trim().length > 0),
      },
      readyForDraft: blockedReasons.length === 0,
      blockedReasons,
    }
  }

  /** Record a user save for planning files; file presence alone never advances workflow state. */
  public async recordPlanningArtifactManualEdit(input: Readonly<{
    projectId: ProjectId
    relativePath: string
    markdown: string
  }>): Promise<void> {
    const parsedSynopsis = parseSynopsisMarkdownPath(input.relativePath)
    const parsedOutline = parseOutlineMarkdownPath(input.relativePath)
    const kind = parsedSynopsis === undefined && parsedOutline === undefined
      ? undefined
      : parsedSynopsis !== undefined ? "synopsis" : "outline"
    if (kind === undefined) return
    const chapterSequence = (parsedSynopsis ?? parsedOutline)?.sequence
    if (chapterSequence === undefined) return
    await this.recordPlanningArtifactState({
      projectId: input.projectId,
      chapterSequence,
      kind,
      state: hasPlanningContent(input.markdown, kind === "synopsis") ? "manual_modified" : "empty",
      markdown: input.markdown,
    })
  }

  public async recordPlanningArtifactDeleted(input: Readonly<{
    projectId: ProjectId
    relativePath: string
  }>): Promise<void> {
    const synopsis = parseSynopsisMarkdownPath(input.relativePath)
    const outline = parseOutlineMarkdownPath(input.relativePath)
    const kind = synopsis === undefined && outline === undefined
      ? undefined
      : synopsis !== undefined ? "synopsis" : "outline"
    const chapterSequence = (synopsis ?? outline)?.sequence
    if (kind === undefined || chapterSequence === undefined) return
    const session = await this.dependencies.conversation.findBySequence(input.projectId, chapterSequence)
    const nowMs = this.dependencies.now()
    await this.dependencies.conversation.updateChapterArtifactState({
      projectId: input.projectId,
      chapterSequence,
      ...(kind === "synopsis"
        ? { synopsisContentState: "empty" as const, synopsisDigest: null }
        : { outlineContentState: "empty" as const, outlineDigest: null }),
      compositionReview: null,
      updatedAtMs: nowMs,
    })
    if (session === undefined) return
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      ...(kind === "synopsis"
        ? { synopsisContentState: "empty" as const, lastAgentDigest: null, synopsisConfirmedAtMs: null }
        : { outlineContentState: "empty" as const, lastOutlineAgentDigest: null }),
      updatedAtMs: nowMs,
    })
  }

  public async recordPlanningArtifactState(input: Readonly<{
    projectId: ProjectId
    chapterSequence: number
    kind: "synopsis" | "outline"
    state: ChapterArtifactContentState
    markdown: string
  }>): Promise<void> {
    const session = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    const nowMs = this.dependencies.now()
    const stateUpdate = input.kind === "synopsis"
      ? { synopsisContentState: input.state, synopsisDigest: digest(input.markdown) }
      : { outlineContentState: input.state, outlineDigest: digest(input.markdown) }
    await this.dependencies.conversation.updateChapterArtifactState({
      projectId: input.projectId,
      chapterSequence: input.chapterSequence,
      ...stateUpdate,
      compositionReview: null,
      ...(input.kind === "synopsis"
        ? { synopsisHasContent: hasPlanningContent(input.markdown, true) }
        : { outlineHasContent: hasPlanningContent(input.markdown, false) }),
      updatedAtMs: nowMs,
    })
    if (session === undefined) return
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      ...(input.kind === "synopsis"
        ? { synopsisContentState: input.state, lastAgentDigest: input.state === "ai_written" ? digest(input.markdown) : null }
        : { outlineContentState: input.state, lastOutlineAgentDigest: input.state === "ai_written" ? digest(input.markdown) : null }),
      ...(input.kind === "synopsis" ? { synopsisConfirmedAtMs: null } : {}),
      updatedAtMs: nowMs,
    })
  }

  public async recordDraftVersionState(input: Readonly<{
    projectId: ProjectId
    chapterSequence: number
    versionId: string
    body: string
    source: "agent" | "manual" | "workflow" | "rollback"
    compositionReview?: string
  }>): Promise<void> {
    const session = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    const draftContentState = input.body.trim().length === 0
      ? "empty"
      : input.source === "manual" || input.source === "rollback" ? "manual_modified" : "ai_written"
    const nowMs = this.dependencies.now()
    await this.dependencies.conversation.updateChapterArtifactState({
      projectId: input.projectId,
      chapterSequence: input.chapterSequence,
      draftContentState,
      draftVersionId: input.versionId,
      draftDigest: digest(input.body),
      compositionReview: input.compositionReview ?? null,
      updatedAtMs: nowMs,
    })
    if (session === undefined) return
    await this.dependencies.conversation.updateSession({
      sessionId: session.sessionId,
      draftContentState,
      draftVersionId: input.versionId,
      lastDraftDigest: digest(input.body),
      updatedAtMs: nowMs,
    })
  }

  public async get(input: Readonly<{
    projectId: ProjectId
    chapterId?: string
    publishPath?: string
  }>): Promise<ChapterSynopsis | undefined> {
    if (input.chapterId !== undefined) {
      return this.dependencies.synopsis.findByChapterId(input.projectId, input.chapterId)
    }
    if (input.publishPath !== undefined) {
      return this.dependencies.synopsis.findByChapterPath(input.projectId, input.publishPath)
    }
    return undefined
  }

  /**
   * Prefer existing 细纲/梗概 title for the sequence so publish cannot invent a divergent heading.
   * Outline wins over synopsis when both exist.
   */
  public async findPlanningHeading(input: Readonly<{
    workspaceRootRef: string
    chapterSequence: number
  }>): Promise<PlanningChapterHeading | undefined> {
    const candidates = await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)
    const outline = candidates.find((entry) => entry.kind === "outline")
    const synopsis = candidates.find((entry) => entry.kind === "synopsis")
    const preferred = outline ?? synopsis
    if (preferred === undefined) return undefined
    return {
      titleLabel: preferred.titleLabel,
      volumeFolderName: preferred.volumeFolderName,
      sourcePath: preferred.path,
    }
  }

  /**
   * Detect same-sequence body vs 梗概/细纲 filename stem mismatch (UI related rail "尚未创建").
   */
  public async detectTitleAlignmentIssue(input: Readonly<{
    workspaceRootRef: string
    chapterSequence: number
  }>): Promise<TitleAlignmentIssue | undefined> {
    const planning = await this.findPlanningHeading(input)
    const body = await this.findBodyForSequence(input.workspaceRootRef, input.chapterSequence)
    if (planning === undefined || body === undefined) return undefined
    const planningShort = parseSynopsisTitleFromLabel(planning.titleLabel) ?? planning.titleLabel
    const bodyShort = parseSynopsisTitleFromLabel(body.heading) ?? body.heading
    if (planningShort === bodyShort || planning.titleLabel === body.heading) return undefined
    const candidates = await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)
    return {
      chapterSequence: input.chapterSequence,
      bodyPath: body.path,
      bodyHeading: body.heading,
      planningHeading: planning.titleLabel,
      planningPaths: candidates.map((entry) => entry.path),
      recommendedTarget: "body",
      remediation: renderRuntimePrompt("discuss-repairs", "title-alignment-remediation"),
    }
  }

  /**
   * Rename on-disk 梗概/细纲 so their title stem matches the published body heading.
   * Design: 三文件共享同一标题主干.
   */
  public async alignPlanningTitlesToPublishedHeading(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
    chapterHeading: string
    chapterPath: string
  }>): Promise<void> {
    const heading = normalizeChapterHeading(input.chapterHeading)
    const volumeFolderName = extractVolumeFolderNameFromPath(input.chapterPath)
      ?? DEFAULT_VOLUME_FOLDER_NAME
    const targetSynopsis = deriveSynopsisMarkdownPath(input.chapterSequence, heading, volumeFolderName)
    const targetOutline = deriveOutlineMarkdownPath(input.chapterSequence, heading, volumeFolderName)
    const candidates = await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)

    for (const entry of candidates) {
      const target = entry.kind === "outline" ? targetOutline : targetSynopsis
      if (entry.path === target) continue
      const content = await this.readPlanningFile(input.workspaceRootRef, entry.path)
      if (content.trim().length === 0) {
        await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, entry.path).catch(() => undefined)
        continue
      }
      const existingTarget = await this.readPlanningFile(input.workspaceRootRef, target)
      if (existingTarget.trim().length === 0) {
        await this.dependencies.workspace.saveSynopsisMarkdown(input.workspaceRootRef, target, content)
      }
      if (entry.path !== target) {
        await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, entry.path).catch(() => undefined)
      }
    }

    const session = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    if (session !== undefined && (session.synopsisPath !== targetSynopsis || session.title !== heading)) {
      const shortTitle = parseSynopsisTitleFromLabel(heading) ?? heading
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        synopsisPath: targetSynopsis,
        title: shortTitle,
        updatedAtMs: this.dependencies.now(),
      })
    }

    runtimeLog("debug", "chapter-synopsis", "aligned_planning_titles", {
      projectId: input.projectId,
      chapterSequence: input.chapterSequence,
      chapterHeading: heading,
      targetSynopsis,
      targetOutline,
    })
  }

  public async linkAfterPublish(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterId: string
    chapterSequence: number
    chapterPath: string
  }>): Promise<void> {
    const chapterHeading = input.chapterPath
      .replaceAll("\\", "/")
      .split("/")
      .at(-1)
      ?.replace(/\.md$/u, "")
    if (chapterHeading !== undefined && chapterHeading.length > 0) {
      await this.alignPlanningTitlesToPublishedHeading({
        projectId: input.projectId,
        workspaceRootRef: input.workspaceRootRef,
        chapterSequence: input.chapterSequence,
        chapterHeading,
        chapterPath: input.chapterPath,
      })
    }

    const session = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    const synopsisMarkdown = session === undefined
      ? await this.resolveArchiveMarkdownForSequence(input.workspaceRootRef, input.chapterSequence)
      : await this.resolveArchiveMarkdown(input.workspaceRootRef, session)
    if (synopsisMarkdown.trim().length === 0) return

    const source = session === undefined
      ? "synopsis_file" as const
      : await this.resolveArchiveSource(input.workspaceRootRef, session)
    const originalSynopsisPath = session?.synopsisPath
      ?? (await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)
        .then((files) => files.find((entry) => entry.kind === "synopsis")?.path))
    await this.dependencies.synopsis.upsert(input.projectId, {
      chapterId: input.chapterId,
      chapterSequence: input.chapterSequence,
      chapterPath: input.chapterPath,
      synopsisMarkdown,
      source,
      ...(originalSynopsisPath === undefined ? {} : { originalSynopsisPath }),
      ...(session?.turnBootstrapInput === undefined ? {} : { turnBootstrapInput: session.turnBootstrapInput }),
      linkedAtMs: this.dependencies.now(),
    })
    // Discuss session stays active across chapters; publish only archives markdown.
    runtimeLog("debug", "chapter-synopsis", "linked", {
      projectId: input.projectId,
      chapterId: input.chapterId,
      chapterSequence: input.chapterSequence,
      source,
    })
  }

  /** Snapshot filled synopsis sources before history checkout wipes the workspace. */
  public async captureSynopsisForRematerialize(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
  }>): Promise<readonly CapturedSynopsisRematerialize[]> {
    const byPath = new Map<string, CapturedSynopsisRematerialize>()

    const report = await this.dependencies.workspace.validate(input.workspaceRootRef)
    for (const entry of report.inventory) {
      if (entry.kind !== "file" || !isSynopsisMarkdownPath(entry.path)) continue
      let markdown = ""
      try {
        markdown = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, entry.path)
      } catch {
        continue
      }
      if (isSynopsisPlaceholderDocument(markdown)) continue
      const parsed = parseSynopsisMarkdownPath(entry.path)
      byPath.set(entry.path, {
        relativePath: entry.path,
        markdown,
        ...(parsed?.sequence === undefined ? {} : { chapterSequence: parsed.sequence }),
      })
    }

    const active = await this.dependencies.conversation.findActiveSession(input.projectId)
    const maxSequence = await this.dependencies.conversation.maxChapterSequence(input.projectId)
    const sessions = [
      ...(active === undefined ? [] : [active]),
      ...(maxSequence === undefined
        ? []
        : [await this.dependencies.conversation.findBySequence(input.projectId, maxSequence)]),
    ].filter((session): session is NonNullable<typeof session> => session !== undefined)

    for (const session of sessions) {
      if (byPath.has(session.synopsisPath)) {
        const existing = byPath.get(session.synopsisPath)!
        byPath.set(session.synopsisPath, {
          ...existing,
          chapterSequence: existing.chapterSequence ?? session.chapterSequence,
          sessionId: existing.sessionId ?? session.sessionId,
        })
        continue
      }
      const markdown = await this.resolveArchiveMarkdown(input.workspaceRootRef, session)
      if (markdown.trim().length === 0 || isSynopsisPlaceholderDocument(markdown)) continue
      byPath.set(session.synopsisPath, {
        relativePath: session.synopsisPath,
        markdown,
        chapterSequence: session.chapterSequence,
        sessionId: session.sessionId,
      })
    }

    const archived = await this.dependencies.synopsis.listByProject(input.projectId)
    for (const row of archived) {
      if (row.synopsisMarkdown.trim().length === 0 || isSynopsisPlaceholderDocument(row.synopsisMarkdown)) continue
      const relativePath = row.originalSynopsisPath
        ?? deriveSynopsisMarkdownPath(row.chapterSequence, "")
      if (byPath.has(relativePath)) continue
      const session = await this.dependencies.conversation.findBySequence(input.projectId, row.chapterSequence)
      byPath.set(relativePath, {
        relativePath,
        markdown: row.synopsisMarkdown,
        chapterSequence: row.chapterSequence,
        ...(session === undefined ? {} : { sessionId: session.sessionId }),
      })
    }

    return [...byPath.values()]
  }

  /** After return_previous_round restore, rewrite filled synopsis over placeholder/missing files. */
  public async rematerializeAfterHistoryCheckout(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    captured: readonly CapturedSynopsisRematerialize[]
  }>): Promise<number> {
    let rematerialized = 0
    for (const item of input.captured) {
      if (item.markdown.trim().length === 0 || isSynopsisPlaceholderDocument(item.markdown)) continue
      let current: string | undefined
      try {
        current = await this.dependencies.workspace.readMarkdown(input.workspaceRootRef, item.relativePath)
      } catch {
        current = undefined
      }
      if (current !== undefined && !isSynopsisPlaceholderDocument(current)) continue

      await this.dependencies.workspace.saveSynopsisMarkdown(
        input.workspaceRootRef,
        item.relativePath,
        item.markdown,
      )
      rematerialized += 1

      const session = item.sessionId === undefined
        ? (item.chapterSequence === undefined
          ? undefined
          : await this.dependencies.conversation.findBySequence(input.projectId, item.chapterSequence))
        : await this.dependencies.conversation.findSession(item.sessionId)
      if (session !== undefined && session.status === "completed") {
        await this.reactivateSession(input.projectId, session.sessionId)
      }
    }
    if (rematerialized > 0) {
      runtimeLog("info", "chapter-synopsis", "rematerialized_after_checkout", {
        projectId: input.projectId,
        pathCount: rematerialized,
      })
    }
    return rematerialized
  }

  private async reactivateSession(projectId: ProjectId, sessionId: string): Promise<void> {
    const active = await this.dependencies.conversation.findActiveSession(projectId)
    if (active !== undefined && active.sessionId !== sessionId) {
      await this.dependencies.conversation.updateSession({
        sessionId: active.sessionId,
        status: "completed",
        updatedAtMs: this.dependencies.now(),
      })
    }
    await this.dependencies.conversation.updateSession({
      sessionId,
      status: "active",
      updatedAtMs: this.dependencies.now(),
    })
  }

  private async resolveArchiveMarkdownForSequence(
    workspaceRootRef: string,
    chapterSequence: number,
  ): Promise<string> {
    const files = await this.listPlanningFilesForSequence(workspaceRootRef, chapterSequence)
    const synopsis = files.find((entry) => entry.kind === "synopsis")
    if (synopsis === undefined) return ""
    return this.readPlanningFile(workspaceRootRef, synopsis.path)
  }

  private async resolveArchiveMarkdown(
    workspaceRootRef: string,
    session: NonNullable<Awaited<ReturnType<SqliteSynopsisConversationRepository["findBySequence"]>>>,
  ): Promise<string> {
    try {
      const fileContent = await this.dependencies.workspace.readMarkdown(workspaceRootRef, session.synopsisPath)
      if (fileContent.trim().length > 0) return fileContent
    } catch {
      // fall through
    }
    if (session.turnBootstrapInput !== undefined && session.turnBootstrapInput.trim().length > 0) {
      return session.turnBootstrapInput
    }
    const messages = await this.dependencies.conversation.listMessages(session.sessionId)
    if (messages.length === 0) return ""
    return messages.map((message) => {
      const speaker = message.role === "user" ? "用户" : message.role === "assistant" ? "Agent" : "系统"
      return `${speaker}：${message.content}`
    }).join("\n\n")
  }

  private async resolveArchiveSource(
    workspaceRootRef: string,
    session: NonNullable<Awaited<ReturnType<SqliteSynopsisConversationRepository["findBySequence"]>>>,
  ): Promise<"synopsis_file" | "conversation" | "turn_input"> {
    try {
      const fileContent = await this.dependencies.workspace.readMarkdown(workspaceRootRef, session.synopsisPath)
      if (fileContent.trim().length > 0) return "synopsis_file"
    } catch {
      // fall through
    }
    const messages = await this.dependencies.conversation.listMessages(session.sessionId)
    if (messages.length > 0) return "conversation"
    return "turn_input"
  }

  /**
   * Demote the focus chapter's workspace surface for discuss rewrite flows.
   * - `synopsis`: clear confirm, remove outline, archive live body → cup falls back to 梗概
   * - `outline`: archive live body only → cup falls back to 细纲 (or 梗概 if no outline)
   * Graph/history checkout is intentionally not performed here.
   */
  public async restageChapter(input: Readonly<{
    projectId: ProjectId
    workspaceRootRef: string
    chapterSequence: number
    targetStage: "synopsis" | "outline"
    reason: string
  }>): Promise<Readonly<{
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
  }>> {
    const reason = input.reason.trim()
    if (reason.length === 0) throw new Error("restage reason 不能为空")

    const planning = await this.listPlanningFilesForSequence(input.workspaceRootRef, input.chapterSequence)
    const synopsis = planning.find((entry) => entry.kind === "synopsis")
    const outline = planning.find((entry) => entry.kind === "outline")
    const sessionBefore = await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    // Catalog validate can lag behind a just-saved 细纲; also clear the sibling path
    // beside the active synopsis so rewrite reliably demotes the stage bar.
    const siblingOutlinePath = siblingPlanningMarkdownPath(
      outline?.path
        ?? synopsis?.path
        ?? sessionBefore?.synopsisPath
        ?? "",
      "outline",
    )
    const body = await this.findBodyForSequence(input.workspaceRootRef, input.chapterSequence)

    let clearedOutlinePath: string | undefined
    let archivedBodyPath: string | undefined
    let retiredBodyPath: string | undefined

    if (input.targetStage === "synopsis") {
      const outlinePaths = new Set<string>()
      if (outline?.path !== undefined) outlinePaths.add(outline.path)
      if (siblingOutlinePath !== undefined) outlinePaths.add(siblingOutlinePath)
      for (const outlinePath of outlinePaths) {
        await this.dependencies.workspace.removeSynopsisMarkdown(input.workspaceRootRef, outlinePath)
        clearedOutlinePath = outlinePath
      }
    }

    await this.dependencies.conversation.updateChapterArtifactState({
      projectId: input.projectId,
      chapterSequence: input.chapterSequence,
      ...(input.targetStage === "synopsis"
        ? { outlineContentState: "empty" as const, outlineDigest: null }
        : {}),
      draftContentState: "empty",
      draftVersionId: null,
      draftDigest: null,
      updatedAtMs: this.dependencies.now(),
    })

    if (body !== undefined) {
      archivedBodyPath = body.path
      retiredBodyPath = await this.dependencies.workspace.archivePublishedChapter(
        input.workspaceRootRef,
        body.path,
      )
    }

    const session = sessionBefore
      ?? await this.dependencies.conversation.findBySequence(input.projectId, input.chapterSequence)
    let synopsisConfirmedCleared = false
    const remainingOutline = input.targetStage === "synopsis" ? undefined : outline
    const focusKind = remainingOutline !== undefined ? "plot_outline" as const : "plot_synopsis" as const
    if (session !== undefined) {
      synopsisConfirmedCleared = input.targetStage === "synopsis" && session.synopsisConfirmedAtMs !== undefined
      await this.dependencies.conversation.updateSession({
        sessionId: session.sessionId,
        focusKind,
        ...(synopsis?.path === undefined ? {} : { synopsisPath: synopsis.path }),
        ...(input.targetStage === "synopsis" ? { synopsisConfirmedAtMs: null } : {}),
        ...(input.targetStage === "synopsis"
          ? { outlineContentState: "empty" as const, lastOutlineAgentDigest: null }
          : {}),
        draftContentState: "empty",
        draftVersionId: null,
        lastDraftDigest: null,
        updatedAtMs: this.dependencies.now(),
      })
    }

    runtimeLog("info", "chapter-synopsis", "restaged", {
      projectId: input.projectId,
      chapterSequence: input.chapterSequence,
      targetStage: input.targetStage,
      reason,
      clearedOutlinePath,
      archivedBodyPath,
      retiredBodyPath,
    })

    return {
      chapterSequence: input.chapterSequence,
      targetStage: input.targetStage,
      reason,
      synopsisConfirmedCleared,
      ...(clearedOutlinePath === undefined ? {} : { clearedOutlinePath }),
      ...(archivedBodyPath === undefined ? {} : { archivedBodyPath }),
      ...(retiredBodyPath === undefined ? {} : { retiredBodyPath }),
      focusKind,
      ...(synopsis?.path === undefined ? {} : { synopsisPath: synopsis.path }),
      ...(remainingOutline?.path === undefined ? {} : { outlinePath: remainingOutline.path }),
    }
  }

  /** On-disk 章节正文 file for the sequence, including imported bodies not yet in the chapter index. */
  public async findBodyFile(input: Readonly<{
    workspaceRootRef: string
    chapterSequence: number
  }>): Promise<Readonly<{ path: string; heading: string; volumeFolderName: string }> | undefined> {
    return this.findBodyForSequence(input.workspaceRootRef, input.chapterSequence)
  }

  private async findBodyForSequence(
    workspaceRootRef: string,
    chapterSequence: number,
  ): Promise<Readonly<{ path: string; heading: string; volumeFolderName: string }> | undefined> {
    const report = await this.dependencies.workspace.validate(workspaceRootRef)
    for (const entry of report.inventory) {
      if (entry.kind !== "file" || !isChapterBodyMarkdownPath(entry.path)) continue
      const normalized = entry.path.replaceAll("\\", "/")
      const filename = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.md$/u, "")
      if (parseChapterSequenceFromLabel(filename) !== chapterSequence) continue
      return {
        path: normalized,
        heading: filename,
        volumeFolderName: extractVolumeFolderNameFromPath(normalized) ?? DEFAULT_VOLUME_FOLDER_NAME,
      }
    }
    return undefined
  }

  private async listPlanningFilesForSequence(
    workspaceRootRef: string,
    chapterSequence: number,
  ): Promise<readonly Readonly<{
    path: string
    kind: "synopsis" | "outline"
    titleLabel: string
    volumeFolderName: string
  }>[]> {
    const report = await this.dependencies.workspace.validate(workspaceRootRef)
    const found: Array<{
      path: string
      kind: "synopsis" | "outline"
      titleLabel: string
      volumeFolderName: string
    }> = []
    for (const entry of report.inventory) {
      if (entry.kind !== "file" || !isChapterPlanningMarkdownPath(entry.path)) continue
      const parsed = isOutlineMarkdownPath(entry.path)
        ? parseOutlineMarkdownPath(entry.path)
        : parseSynopsisMarkdownPath(entry.path)
      if (parsed?.sequence !== chapterSequence) continue
      found.push({
        path: entry.path,
        kind: isOutlineMarkdownPath(entry.path) ? "outline" : "synopsis",
        titleLabel: parsed.titleLabel,
        volumeFolderName: parsed.volumeFolderName
          ?? extractVolumeFolderNameFromPath(entry.path)
          ?? DEFAULT_VOLUME_FOLDER_NAME,
      })
    }
    return found
  }

  private async readPlanningFile(workspaceRootRef: string, relativePath: string): Promise<string> {
    try {
      return await this.dependencies.workspace.readMarkdown(workspaceRootRef, relativePath)
    } catch {
      return ""
    }
  }
}

function hasPlanningContent(markdown: string, synopsis: boolean): boolean {
  if (markdown.trim().length === 0) return false
  if (synopsis && isSynopsisPlaceholderDocument(markdown)) return false
  if (!synopsis && isOutlinePlaceholderDocument(markdown)) return false
  const body = markdown
    .replace(/^\uFEFF?\s*(?:#|##)\s+[^\n]*\n?/u, "")
    .replace(/^[-*_\s]+$/gmu, "")
    .trim()
  return body.length > 0
}

function countAfterContentChange(
  previousDigest: string | undefined,
  nextDigest: string,
  previousCount: number,
  hasContent: boolean,
): number {
  return hasContent && previousDigest !== nextDigest ? previousCount + 1 : previousCount
}
