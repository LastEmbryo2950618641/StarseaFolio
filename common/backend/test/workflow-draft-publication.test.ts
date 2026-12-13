import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import Database from "better-sqlite3"
import { PROTOCOL_VERSION, type BackendMethod, type RevisionDraftVersion, type ChapterRevision, type ChapterRevisionReadResult, type FolioUiState, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { serializeVolumePlanningState } from "../src/application/chapters/volume-planning-gate.js"
import { confirmedVolumeStorylineFixture, openChapterHarness as openBaseChapterHarness, prepareChapterPlanning, seedCommittedChapter, waitForTask, waitForRevisionGraphSync } from "./helpers/chapter-coordination-harness.js"

async function openChapterHarness(...args: Parameters<typeof openBaseChapterHarness>) {
  const harness = await openBaseChapterHarness(...args)
  await harness.container.workspace.saveUserMarkdown(harness.workspaceRootRef,
    "大纲/第一卷 待命名.梗概.md", "# 卷梗概\n\n主角从旧站台发现线索，沿途追查失踪者。")
  await harness.container.workspace.saveUserMarkdown(harness.workspaceRootRef,
    "大纲/第一卷 待命名.md", "# 卷大纲\n\n前四章发现线索，后四章揭示失踪原因。")
  await harness.container.workspace.saveUserMarkdown(harness.workspaceRootRef,
    "大纲/第一卷 待命名.批量计划.md", serializeVolumePlanningState({
      ...confirmedVolumeStorylineFixture,
      volumeFolderName: "第一卷 待命名", startSequence: 1, targetChapterCount: 8, targetWordCount: 24000,
      synopsisWriteCount: 1, outlineWriteCount: 1,
    }))
  return harness
}

describe("workflow drafts and publication", () => {
  it("returns chapter artifact contents and counts each first write and later content change", async () => {
    const harness = await openChapterHarness("Chapter information")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      await prepareChapterPlanning(harness)
      const first = await call<{
        synopsis: { markdown: string; writeCount: number }
        outline: { markdown: string; writeCount: number }
        body: { markdown: string; writeCount: number }
      }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(first).toMatchObject({
        synopsis: { markdown: expect.stringContaining("旧站台的灯"), writeCount: 1 },
        outline: { markdown: expect.stringContaining("章定位"), writeCount: 1 },
        body: { markdown: "", writeCount: 0 },
      })

      await harness.container.workspace.saveSynopsisMarkdown(
        harness.workspaceRootRef,
        "章节正文/第一卷 待命名/第一章 雨夜旧站台 [剧情细纲].md",
        "# 第一章 雨夜旧站台 剧情细纲\n\n- 章定位：主角收到一封迟来的信。\n",
      )
      const changed = await call<{
        outline: { markdown: string; writeCount: number }
      }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(changed.outline).toMatchObject({ markdown: expect.stringContaining("迟来的信"), writeCount: 2 })

      await call<RevisionDraftVersion>("chapter.draft.start", {
        chapterSequence: 1,
        heading: "第一章 雨夜旧站台",
        body: "正式正文内容。",
        source: "workflow",
      })
      const draftOnly = await call<{ body: { markdown: string; writeCount: number } }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(draftOnly.body).toMatchObject({ markdown: "", writeCount: 0 })
      await harness.container.workspace.publishChapter(
        harness.workspaceRootRef,
        "章节正文/第一卷 待命名/第一章 雨夜旧站台.md",
        "# 第一章 雨夜旧站台\n\n正式正文内容。\n",
      )
      const published = await call<{
        body: { markdown: string; writeCount: number }
      }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(published.body).toMatchObject({ markdown: expect.stringContaining("正式正文内容"), writeCount: 1 })
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("requires synopsis and outline content before drafting, then reviews before publication", async () => {
    const harness = await openChapterHarness("Workflow gate")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const blocked = await call<{
        readyForDraft: boolean
        blockedReasons: string[]
        synopsis: { contentState: string; ready: boolean }
        outline: { contentState: string; ready: boolean }
        draft: { contentState: string }
      }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(blocked.readyForDraft).toBe(false)
      expect(blocked.blockedReasons).toHaveLength(2)
      expect(blocked).toMatchObject({
        synopsis: { contentState: "empty", ready: false },
        outline: { contentState: "empty", ready: false },
        draft: { contentState: "empty" },
      })
      await expect(call("turn.start", { chapterSequence: 1, userInput: "Blocked" })).rejects.toThrow("剧情梗概")
      await expect(call("chapter.draft.start", {
        chapterSequence: 1,
        heading: "第一章 草稿",
        body: "Blocked",
        source: "workflow",
      })).rejects.toThrow("剧情梗概")

      await prepareChapterPlanning(harness)
      const ready = await call<{
        readyForDraft: boolean
        synopsis: { contentState: string }
        outline: { contentState: string; path?: string }
      }>("chapter.workflowGate.get", { chapterSequence: 1 })
      expect(ready.readyForDraft).toBe(true)
      expect(ready.outline.path).toBeDefined()
      expect(ready.synopsis.contentState).toBe("manual_modified")
      expect(ready.outline.contentState).toBe("manual_modified")
      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare("update synopsis_conversation_sessions set synopsis_confirmed_at_ms = NULL where project_id = ?")
          .run(harness.projectId)
      } finally {
        database.close()
      }
      expect(await call<{ readyForDraft: boolean }>("chapter.workflowGate.get", { chapterSequence: 1 }))
        .toMatchObject({ readyForDraft: true })
      await harness.container.workspace.saveSynopsisMarkdown(
        harness.workspaceRootRef,
        ready.outline.path!,
        "# 第一章 雨夜旧站台 剧情细纲\n",
      )
      expect(await call("chapter.workflowGate.get", { chapterSequence: 1 })).toMatchObject({
        readyForDraft: false,
        outline: { ready: false },
      })
      await expect(call("chapter.draft.start", {
        chapterSequence: 1,
        heading: "第一章 草稿",
        body: "Placeholder blocked",
        source: "workflow",
      })).rejects.toThrow("剧情细纲")
      await prepareChapterPlanning(harness)
      const draft = await call<RevisionDraftVersion>("chapter.draft.start", {
        chapterSequence: 1,
        heading: "第一章 草稿",
        body: "Reviewed draft",
        source: "workflow",
      })
      const alternative = await call<RevisionDraftVersion>("chapter.revision.draftVersion.append", {
        revisionTaskId: draft.revisionTaskId,
        source: "agent",
        heading: "第一章 备选草稿",
        body: "Alternative draft",
      })
      expect(alternative.isLatest).toBe(true)
      expect(await call("chapter.workflowGate.get", { chapterSequence: 1 })).toMatchObject({
        draft: { contentState: "ai_written", versionId: alternative.versionId },
      })
      await expect(call("chapter.submitRevision", {
        revisionTaskId: draft.revisionTaskId,
        mode: "reviewed",
        forced: false,
      })).rejects.toThrow("审核")
      const reviewed = await call<ChapterRevisionReadResult>("chapter.reviewRevision", {
        revisionTaskId: draft.revisionTaskId,
        draftVersionId: draft.versionId,
      })
      expect(reviewed.review?.recommendation).toBe("no_issue")
      const reviewedRevision = await call<ChapterRevisionReadResult>("chapter.readRevision", {
        revisionTaskId: draft.revisionTaskId,
      })
      expect(reviewedRevision.proposedBody).toContain("Reviewed draft")
      expect(reviewedRevision.proposedBody).not.toContain("Alternative draft")
      const submitted = await call<{ status: string }>("chapter.submitRevision", {
        revisionTaskId: draft.revisionTaskId,
        draftVersionId: draft.versionId,
        mode: "reviewed",
        forced: false,
        reviewId: reviewed.review?.reviewId,
      })
      expect(submitted.status).toBe("graph_sync_pending")
      await waitForRevisionGraphSync(harness.facade, harness.projectId, harness.workspaceRootRef, draft.revisionTaskId)
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("saves a focused working draft before its chapter materials and predecessor are ready", async () => {
    const harness = await openChapterHarness("Independent working draft")
    const { projectId, workspaceRootRef, workspace } = harness
    try {
      const runtime = harness.container.getCurrentRuntime()!
      const revisions = runtime.createChapterRevisionService()
      const heading = "第二章 迟来的信"
      const synopsisPath = `章节正文/第一卷 待命名/${heading} [剧情梗概].md`
      const outlinePath = `章节正文/第一卷 待命名/${heading} [剧情细纲].md`
      const input = { projectId, workspaceRootRef, chapterSequence: 2, heading, body: "主角拆开了迟来的信。", source: "agent" } as const
      await expect(revisions.startForChapterSequence({ ...input, workingDraftOnly: true })).rejects.toThrow("第 2 章不存在")
      await workspace.saveSynopsisMarkdown(workspaceRootRef, synopsisPath, `# ${heading} 剧情梗概\n`)
      await expect(revisions.startForChapterSequence(input)).rejects.toThrow("剧情梗概")

      const first = await revisions.startForChapterSequence({ ...input, workingDraftOnly: true })
      const second = await revisions.startForChapterSequence({ ...input, workingDraftOnly: true, body: "信里只有一行地址。" })
      expect(second.revisionTaskId).toBe(first.revisionTaskId)
      const draft = await revisions.readRevision(second.revisionTaskId)
      expect(draft).toMatchObject({ chapterSequence: 2, proposedBody: "信里只有一行地址。", status: "editing" })
      const version = { revisionTaskId: second.revisionTaskId, draftVersionId: second.versionId,
        requireLatestDraft: true, workspaceRootRef } as const
      const model = new FakeAiModelAdapter(randomUUID)
      await expect(runtime.executePublishDraftPipeline({ ...version, projectId, chapterSequence: 2, model })).rejects.toThrow("剧情梗概")

      await workspace.saveSynopsisMarkdown(workspaceRootRef, synopsisPath, `# ${heading} 剧情梗概\n\n主角拆信，发现写信人来自邻城。\n`)
      await workspace.saveSynopsisMarkdown(workspaceRootRef, outlinePath, `# ${heading} 剧情细纲\n\n- 主角读出地址，决定连夜出城。\n`)
      await expect(revisions.startForChapterSequence(input)).rejects.toThrow("Publish the preceding chapter")
      const reviewed = await revisions.review(version, model)
      await expect(revisions.submit({ ...version, mode: "reviewed", forced: false, reviewId: reviewed.review!.reviewId }))
        .rejects.toThrow("前一章尚未经过图修订发布为正文")
      await expect(runtime.executePublishDraftPipeline({ ...version, projectId, chapterSequence: 2, model }))
        .rejects.toThrow("前一章尚未经过图修订发布为正文")
      expect(await revisions.readRevision(second.revisionTaskId)).toMatchObject({ decision: "pending", graphSyncStatus: "not_started" })
      expect(await revisions.list(projectId)).toEqual([])
      expect(existsSync(join(workspaceRootRef, draft.publishPath!))).toBe(false)
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("rechecks chapter materials and the preceding publication before committing synchronized content", async () => {
    const harness = await openChapterHarness("Publication gate recheck")
    const { projectId, workspaceRootRef, workspace } = harness
    try {
      const runtime = harness.container.getCurrentRuntime()!
      const revisions = runtime.createChapterRevisionService()
      const predecessor = await seedCommittedChapter(harness)
      const precedingPath = (await revisions.read(projectId, predecessor.chapterId)).publishPath
      const precedingMarkdown = await workspace.readMarkdown(workspaceRootRef, precedingPath)
      const heading = "第二章 迟来的信"
      const synopsisPath = `章节正文/第一卷 待命名/${heading} [剧情梗概].md`
      const outlinePath = `章节正文/第一卷 待命名/${heading} [剧情细纲].md`
      const outlineMarkdown = `# ${heading} 剧情细纲\n\n- 主角读出地址，决定连夜出城。\n`
      await workspace.saveSynopsisMarkdown(workspaceRootRef, synopsisPath, `# ${heading} 剧情梗概\n\n主角拆信，发现写信人来自邻城。\n`)
      await workspace.saveSynopsisMarkdown(workspaceRootRef, outlinePath, outlineMarkdown)
      const draft = await revisions.startForChapterSequence({
        projectId, workspaceRootRef, chapterSequence: 2, heading, body: "主角拆开了迟来的信。", source: "agent", workingDraftOnly: true,
      })
      const version = { revisionTaskId: draft.revisionTaskId, draftVersionId: draft.versionId,
        requireLatestDraft: true, workspaceRootRef } as const
      const reviewed = await revisions.review(version, new FakeAiModelAdapter(randomUUID))
      const prepared = await revisions.submit({ ...version, mode: "reviewed", forced: false, reviewId: reviewed.review!.reviewId })
      expect(prepared.status).toBe("graph_sync_pending")
      const graphSyncTaskId = prepared.graphSyncTaskId!
      await runtime.taskScopes.create({ projectId, taskId: graphSyncTaskId, turnId: randomUUID(), scopeId: randomUUID(),
        kind: "revision", status: "completed", reason: "test_graph_sync_completed", configSnapshot: {}, promptSnapshot: {}, createdAtMs: Date.now() })

      await workspace.removeSynopsisMarkdown(workspaceRootRef, outlinePath)
      await expect(revisions.completeGraphSync(graphSyncTaskId)).rejects.toThrow("剧情细纲")
      await workspace.saveSynopsisMarkdown(workspaceRootRef, outlinePath, outlineMarkdown)
      await workspace.archivePublishedChapter(workspaceRootRef, precedingPath)
      await expect(revisions.completeGraphSync(graphSyncTaskId)).rejects.toThrow("前一章尚未经过图修订发布为正文")
      expect(await revisions.list(projectId)).toHaveLength(1)
      expect(existsSync(join(workspaceRootRef, prepared.publishPath!))).toBe(false)

      await workspace.publishChapter(workspaceRootRef, precedingPath, precedingMarkdown)
      expect(await revisions.completeGraphSync(graphSyncTaskId)).toMatchObject({ status: "completed" })
      expect((await revisions.list(projectId)).map((chapter) => chapter.sequence)).toEqual([1, 2])
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it.each(["in-place", "new-version"] as const)("requires reconfirmation when a draft changes between publish review and submission (%s)", async (mode) => {
    const harness = await openChapterHarness("Draft changes after publish review")
    try {
      await prepareChapterPlanning(harness)
      const runtime = harness.container.getCurrentRuntime()!
      const revisions = runtime.createChapterRevisionService()
      const draft = await revisions.startForChapterSequence({
        projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, chapterSequence: 1,
        heading: "第一章 雨夜旧站台", body: "初稿。", source: "workflow",
      })
      const version = { revisionTaskId: draft.revisionTaskId, draftVersionId: draft.versionId,
        requireLatestDraft: true, workspaceRootRef: harness.workspaceRootRef } as const
      const model = new FakeAiModelAdapter(randomUUID)
      const reviewed = await revisions.review(version, model)
      expect(reviewed.review?.reviewId).toBeDefined()

      const body = "主角把信塞进旧账本。"
      if (mode === "in-place") await revisions.updateDraftVersion(draft.revisionTaskId, draft.versionId, draft.heading, body)
      else await revisions.appendDraftVersion({ revisionTaskId: draft.revisionTaskId, source: "agent",
        expectedBase: draft, heading: draft.heading, body })

      await expect(runtime.submitChapterRevision({ ...version, mode: "reviewed", forced: false,
        model, reviewId: reviewed.review!.reviewId })).rejects.toThrow(mode === "new-version" ? /草稿已变更/u : /审核/u)
      await runtime.waitForActiveRevisionJobs({ timeoutMs: 5_000 })
      const current = await revisions.readRevision(draft.revisionTaskId)
      expect(current).toMatchObject({ proposedBody: body, status: "editing", graphSyncStatus: "not_started" })
      expect(await revisions.list(harness.projectId)).toEqual([])
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("persists manual edits to the selected current draft and refuses stale version writes", async () => {
    const harness = await openChapterHarness()
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      await prepareChapterPlanning(harness)
      const first = await call<RevisionDraftVersion>("chapter.draft.start", { chapterSequence: 1, heading: "第一章 草稿", body: "First", source: "workflow" })
      await call("chapter.updateRevision", { revisionTaskId: first.revisionTaskId, draftVersionId: first.versionId, heading: first.heading, body: "Edited" })
      expect(await call("chapter.revision.draftVersion.read", { versionId: first.versionId })).toMatchObject({ body: "Edited", source: "manual" })
      expect(await call("chapter.workflowGate.get", { chapterSequence: 1 })).toMatchObject({
        draft: { contentState: "manual_modified", versionId: first.versionId },
      })
      const second = await call<RevisionDraftVersion>("chapter.draft.start", { chapterSequence: 1, heading: first.heading, body: "Second", source: "agent" })
      await expect(call("chapter.updateRevision", { revisionTaskId: first.revisionTaskId, draftVersionId: first.versionId, heading: first.heading, body: "Stale overwrite" })).rejects.toThrow("current working draft")
      expect(await call("chapter.readRevision", { revisionTaskId: second.revisionTaskId })).toMatchObject({ proposedBody: "Second" })
      expect(await call("chapter.list")).toEqual([])
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  })

  it("lists an unfinished revision draft for a chapter that already has正文", async () => {
    const harness = await openChapterHarness("Existing正文 revision")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      await prepareChapterPlanning(harness)
      const initial = await call<RevisionDraftVersion>("chapter.draft.start", {
        chapterSequence: 1,
        heading: "第一章 正文",
        body: "已有正文",
        source: "workflow",
      })
      const reviewed = await call<ChapterRevisionReadResult>("chapter.reviewRevision", { revisionTaskId: initial.revisionTaskId })
      await call("chapter.submitRevision", {
        revisionTaskId: initial.revisionTaskId,
        mode: "reviewed",
        forced: false,
        reviewId: reviewed.review?.reviewId,
      })
      await waitForRevisionGraphSync(harness.facade, harness.projectId, harness.workspaceRootRef, initial.revisionTaskId)

      const chapter = await call<{ chapterId: string; sourceId: string; heading: string; body: string }>("chapter.read", {
        chapterId: (await call<readonly { chapterId: string }[]>("chapter.list"))[0]!.chapterId,
      })
      const revision = await call<ChapterRevision>("chapter.startRevision", {
        chapterId: chapter.chapterId,
        baseSourceId: chapter.sourceId,
        heading: chapter.heading,
        body: "已有正文的修订草稿",
        inputMode: "agent",
      })
      const drafts = await call<ChapterRevisionReadResult[]>("chapter.draft.list")
      expect(drafts.some((draft) => draft.revisionTaskId === revision.revisionTaskId)).toBe(true)
      const revisionTaskId = revision.revisionTaskId
      const listVersions = () => call<{ versions: RevisionDraftVersion[] }>("chapter.revision.draftVersion.list", { revisionTaskId })
      const [baseline] = (await listVersions()).versions
      expect(baseline).toMatchObject({ source: "baseline" })
      const publish = (draftVersionId: string, expectedContentDigest: string, chapterSequence = 1) => {
        const actionId = randomUUID()
        return call<FolioUiState>("folio.action.enqueue", {
          actionId, name: "publish.confirm", input: { revisionTaskId, draftVersionId, expectedContentDigest, chapterSequence },
        }).then((state) => { expect(state.run.runId).toBe(actionId); return state })
      }
      await expect(publish(baseline!.versionId, revision.contentDigest)).rejects.toThrow("请先保存工作草稿")

      const heading = "第一章 改名后的正文"
      const saved = await call<ChapterRevision>("chapter.updateRevision", { revisionTaskId, heading, body: chapter.body, createWorkingDraft: true })
      const [, working] = (await listVersions()).versions
      expect(working).toMatchObject({ source: "manual", parentVersionId: baseline!.versionId, isLatest: true, isCurrentOfficial: false })
      await expect(call("chapter.updateRevision", { revisionTaskId, heading, body: "另一处并发保存", createWorkingDraft: true })).rejects.toThrow("新的工作草稿")
      const update = await call<ChapterRevision>("chapter.updateRevision", { revisionTaskId, heading, body: "以最后一次保存为准。", draftVersionId: working!.versionId })
      expect((await listVersions()).versions.map((version) => version.versionId)).toEqual([baseline!.versionId, working!.versionId])
      expect(await call("chapter.read", { chapterId: chapter.chapterId })).toMatchObject({ body: chapter.body })
      await expect(publish(working!.versionId, saved.contentDigest)).rejects.toThrow("草稿已变更")
      await expect(publish(working!.versionId, update.contentDigest, 2)).rejects.toThrow("different chapter sequence")
      expect(await call("chapter.readRevision", { revisionTaskId })).toMatchObject({ status: "editing", graphSyncStatus: "not_started" })

      await call("folio.action.enqueue", { actionId: randomUUID(), name: "creationDesk.send", input: { text: "older queued action" }, drain: false })
      expect((await publish(working!.versionId, update.contentDigest)).run.status).toBe("completed")
      expect(await call("chapter.readRevision", { revisionTaskId })).toMatchObject({ status: "completed", submissionMode: "reviewed" })
      expect(await call("chapter.read", { chapterId: chapter.chapterId })).toMatchObject({ heading, body: "以最后一次保存为准。" })
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("keeps repeated focused runs as separate drafts and restores their results after reopening", async () => {
    const harness = await openChapterHarness()
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      await prepareChapterPlanning(harness)
      const taskIds: string[] = []
      for (let index = 0; index < 2; index += 1) {
        const started = await call<{ taskId: string }>("turn.start", { chapterSequence: 1, userInput: "Write this chapter" })
        taskIds.push(started.taskId)
        await waitForTask(harness.facade, started.taskId)
      }
      expect(await call("chapter.list")).toEqual([])
      const drafts = await call<ChapterRevisionReadResult[]>("chapter.draft.list")
      expect(drafts).toHaveLength(1)
      const draft = drafts[0]!
      expect(existsSync(join(harness.workspaceRootRef, draft.publishPath!))).toBe(false)
      const listed = await call<{ versions: RevisionDraftVersion[] }>("chapter.revision.draftVersion.list", { revisionTaskId: draft.revisionTaskId })
      expect(listed.versions.map((version) => [version.label, version.source])).toEqual([["v1", "workflow"], ["v2", "workflow"]])
      await expect(call("turn.start", { chapterSequence: 2, userInput: "skip" })).rejects.toThrow("前一章")
      await harness.container.getCurrentRuntime()!.close()
      const latest = await call<{ result: { kind: string; revisionTaskId: string }; phaseRuns: { phase: string }[] }>("turn.latest.get", { chapterSequence: 1 })
      expect(latest.result).toMatchObject({ kind: "draft", revisionTaskId: draft.revisionTaskId })
      expect(latest.phaseRuns.some((run) => run.phase.startsWith("graph"))).toBe(false)
      expect(await call("turn.latest.get", { chapterSequence: 2 })).toBeNull()
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it("lets discussion discover and repeatedly invoke the draft tool without publishing", async () => {
    const fake = new FakeAiModelAdapter(randomUUID)
    let discussCalls = 0
    let graphCalls = 0
    let releaseGraph!: () => void
    const graphGate = new Promise<void>((resolve) => { releaseGraph = resolve })
    let firstDraft: { revisionTaskId: string; draftVersionId: string; body: string } | undefined
    const model: AIModelPort = {
      info: fake.info,
      execute: async (request, options) => {
        if (request.workflow === "revision" && (request.phase === "interpret" || request.phase.startsWith("graph"))) {
          graphCalls += 1
          await graphGate
        }
        const execution = await fake.execute(request, options)
        if (request.phase !== "synopsis_discuss") return execution
        discussCalls += 1
        const results = (options?.contextMessages ?? []).flatMap((message) => {
          try { return [JSON.parse(message.content) as Record<string, unknown>] } catch { return [] }
        })
        if (discussCalls === 5) {
          expect(graphCalls).toBe(0)
          firstDraft = results.find((item) => item.status === "draft_created")?.result as typeof firstDraft
          expect(firstDraft).toBeDefined()
        }
        const toolRequest = discussCalls === 1 ? { name: "todo_write", action: "describe" }
          : discussCalls === 2 ? { name: "todo_write", action: "invoke", arguments: JSON.stringify({
            merge: false,
            todos: [
              { id: "discover", content: "发现正文推演工具并查看调用参数", status: "in_progress" },
              { id: "draft", content: "重复调用工具生成并比较两份章节草稿", status: "pending" },
            ],
          }) }
          : discussCalls === 3 ? { name: "chapter_workflow", action: "describe" }
          : discussCalls === 4 || discussCalls === 5 ? { name: "chapter_workflow", action: "invoke", arguments: JSON.stringify({ userInput: `draft ${String(discussCalls - 3)}` }) }
          : discussCalls === 6 ? { name: "todo_write", action: "invoke", arguments: JSON.stringify({
            merge: true,
            todos: [
              { id: "discover", content: "发现正文推演工具并查看调用参数", status: "completed" },
              { id: "draft", content: "重复调用工具生成并比较两份章节草稿", status: "completed" },
            ],
          }) }
          : undefined
        return { usage: execution.usage, result: { ...execution.result, outcome: "continue", requestedReads: [],
          artifact: { assistantMessage: "Done", finalSelfReview: "OK", ...(toolRequest === undefined
            ? { choices: [{ label: "检查草稿", action: "continue_discuss" }] }
            : { toolRequest }) } } }
      },
    }
    const harness = await openChapterHarness("Workflow discussion", { model })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      await prepareChapterPlanning(harness)
      const runtime = harness.container.getCurrentRuntime()!
      const settings = await runtime.readSettings()
      await runtime.saveSettings({
        ...settings,
        creationDesk: { ...settings.creationDesk, chapterWorkflowEnabled: true },
      })
      await call("synopsis.conversation.start")
      await call("synopsis.conversation.send", { message: "Draft twice and leave the first version unpublished", maxModelCalls: 40 })
      expect(discussCalls).toBe(7)
      expect(firstDraft).toBeDefined()
      expect(await call("chapter.list")).toEqual([])
      const drafts = await call<ChapterRevisionReadResult[]>("chapter.draft.list")
      expect(drafts).toHaveLength(1)
      expect(drafts[0]?.revisionTaskId).toBe(firstDraft!.revisionTaskId)
      const versions = await call<{ versions: RevisionDraftVersion[] }>("chapter.revision.draftVersion.list", {
        revisionTaskId: firstDraft!.revisionTaskId,
      })
      expect(versions.versions).toHaveLength(2)
      expect(versions.versions.some((version) => version.body === firstDraft!.body)).toBe(true)
      expect(drafts[0]?.graphSyncStatus).not.toBe("completed")
      expect(existsSync(join(harness.workspaceRootRef, drafts[0]!.publishPath!))).toBe(false)
      expect(graphCalls).toBe(0)
    } finally {
      releaseGraph()
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)

  it.each([false, true])("returns the chapter_workflow prerequisite error with or without the no-progress guard (%s)", async (noProgressGuardEnabled) => {
    const fake = new FakeAiModelAdapter(randomUUID)
    let discussCalls = 0
    let nestedDraftModelCalls = 0
    let sawPrerequisiteReceipt = false
    const model: AIModelPort = {
      info: fake.info,
      execute: async (request, options) => {
        if ((request.input as { workflow?: string }).workflow === "turn") nestedDraftModelCalls += 1
        const execution = await fake.execute(request, options)
        if (request.phase !== "synopsis_discuss") return execution
        discussCalls += 1
        sawPrerequisiteReceipt ||= options?.contextMessages?.some((message) => (
          message.content.includes("chapter_workflow") && message.content.includes("本章必须先完成剧情梗概")
        )) === true
        const toolRequest = discussCalls === 1
          ? { name: "todo_write", action: "describe" }
          : discussCalls === 2
            ? { name: "todo_write", action: "invoke", arguments: JSON.stringify({
                merge: false,
                todos: [{ id: "gate", content: "检查正文流程门禁", status: "in_progress" }],
              }) }
            : discussCalls === 3
              ? { name: "chapter_workflow", action: "describe" }
              : discussCalls === 4
                ? { name: "chapter_workflow", action: "invoke", arguments: JSON.stringify({ userInput: "直接写正文" }) }
                : undefined
        return {
          usage: execution.usage,
          result: {
            ...execution.result,
            outcome: "continue",
            requestedReads: [],
            artifact: {
              assistantMessage: "已检查流程门禁",
              finalSelfReview: "OK",
              ...(toolRequest === undefined
                ? { choices: [{ label: "先写剧情梗概", action: "continue_discuss" }] }
                : { toolRequest }),
            },
          },
        }
      },
    }
    const harness = await openChapterHarness("Workflow gate before model", { model })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const runtime = harness.container.getCurrentRuntime()!
      const settings = await runtime.readSettings()
      await runtime.saveSettings({
        ...settings,
        creationDesk: { ...settings.creationDesk, chapterWorkflowEnabled: true },
      })
      await call("synopsis.conversation.start")
      const sent = await call<SynopsisConversationSendResult>("synopsis.conversation.send", {
        message: "直接进入正文推演", noProgressGuardEnabled, maxModelCalls: 12,
      })
      const reply = sent.messages.find((message) => message.role === "assistant")
      expect(reply?.content).toContain("已暂停自动推进")
      expect(reply?.toolRuns).toContainEqual(expect.objectContaining({
        name: "chapter_workflow",
        action: "invoke",
        status: "failed",
        resultSummary: expect.stringContaining("本章必须先完成剧情梗概"),
      }))
      expect(sawPrerequisiteReceipt).toBe(true)
      expect(nestedDraftModelCalls).toBe(0)
      expect(await call("chapter.draft.list")).toEqual([])
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true })
    }
  }, 30000)
})
