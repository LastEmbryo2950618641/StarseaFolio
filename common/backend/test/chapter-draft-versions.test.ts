import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"

import Database from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { PROTOCOL_VERSION } from "@starseafolio/contracts"

import { digest } from "../src/core/identity/digest.js"
import { openProjectDatabase } from "../src/infrastructure/sqlite/sqlite-database.js"

import {
  openChapterHarness,
  prepareChapterPlanning,
  seedCommittedChapter,
  type ChapterHarness,
} from "./helpers/chapter-coordination-harness.js"

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

async function withHarness(run: (harness: ChapterHarness) => Promise<void>): Promise<void> {
  const harness = await openChapterHarness()
  temporaryRoots.push(harness.root)
  try {
    await run(harness)
  } finally {
    await harness.container.close()
  }
}

describe("revision draft versions", () => {
  it("creates a baseline version on startRevision and appends without changing committed body", async () => {
    await withHarness(async (harness) => {
      const chapter = await seedCommittedChapter(harness)
      const started = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.startRevision",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          chapterId: chapter.chapterId,
          baseSourceId: chapter.sourceId,
          heading: chapter.heading,
          body: chapter.body,
          inputMode: "agent",
        },
      })
      expect(started.ok).toBe(true)
      const revisionTaskId = (started.data as { revisionTaskId: string }).revisionTaskId

      const listed = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.revision.draftVersion.list",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          revisionTaskId,
        },
      })
      expect(listed.ok).toBe(true)
      const versions = (listed.data as { versions: Array<{ label: string; source: string; isLatest: boolean; body: string }> }).versions
      expect(versions).toHaveLength(1)
      expect(versions[0]?.label).toBe("v0")
      expect(versions[0]?.source).toBe("baseline")
      expect(versions[0]?.isLatest).toBe(true)
      expect(versions[0]?.body).toBe(chapter.body)

      const appended = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.revision.draftVersion.append",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          revisionTaskId,
          source: "agent",
          heading: chapter.heading,
          body: `${chapter.body}\n\n他没有回头。`,
        },
      })
      expect(appended.ok).toBe(true)
      const afterAppend = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.revision.draftVersion.list",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          revisionTaskId,
        },
      })
      const nextVersions = (afterAppend.data as { versions: Array<{ versionId: string; label: string; source: string; isLatest: boolean; parentVersionId?: string }> }).versions
      expect(nextVersions).toHaveLength(2)
      expect(nextVersions[1]?.label).toBe("v1")
      expect(nextVersions[1]?.source).toBe("agent")
      expect(nextVersions[1]?.isLatest).toBe(true)
      expect(nextVersions[1]?.parentVersionId).toBe(nextVersions[0]?.versionId)

      const restored = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.revision.draftVersion.restore",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          revisionTaskId,
          versionId: (nextVersions[0] as { versionId: string }).versionId,
        },
      })
      expect(restored.ok).toBe(true)
      expect((restored.data as { source: string }).source).toBe("rollback")

      const committed = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.read",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          chapterId: chapter.chapterId,
        },
      })
      expect((committed.data as { body: string }).body).toBe(chapter.body)
    })
  })

  it.each([false, true])("并发首次整写只产生一个工作版本（已有正式章：%s）", async (published) => {
    await withHarness(async (harness) => {
      if (published) await seedCommittedChapter(harness)
      else await prepareChapterPlanning(harness)
      const { projectId, workspaceRootRef } = harness
      const runtime = harness.container.getCurrentRuntime()!
      const revisions = runtime.createChapterRevisionService()
      const input = { projectId, workspaceRootRef, chapterSequence: 1, heading: "第一章 雨夜旧站台",
        body: "雨落在站台上。", source: "agent", workingDraftOnly: true, reuseUnchanged: true } as const
      const pair = await Promise.all([revisions.startForChapterSequence(input), runtime.createChapterRevisionService().startForChapterSequence(input)])
      const [first, second] = pair
      expect(second.versionId).toBe(first.versionId)
      expect(pair.filter((version) => version.unchanged === true)).toHaveLength(1)
      expect((await revisions.listUnpublished(projectId)).map((revision) => revision.revisionTaskId)).toEqual([first.revisionTaskId])
      const { versions } = await revisions.listDraftVersions(first.revisionTaskId)
      expect(versions.map((version) => version.source)).toEqual(published ? ["baseline", "agent"] : ["agent"])
      expect(versions.at(-1)).toMatchObject({ versionId: first.versionId, isLatest: true, body: input.body })
    })
  })

  it("标题或正文改变时追加版本，过期基线不能复用，手动保存与恢复保留同文历史", async () => {
    await withHarness(async (harness) => {
      await prepareChapterPlanning(harness)
      const { projectId, workspaceRootRef } = harness
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const first = await revisions.startForChapterSequence({ projectId, workspaceRootRef, chapterSequence: 1,
        heading: "第一章 雨夜旧站台", body: "雨停了。", source: "agent", workingDraftOnly: true, reuseUnchanged: true })
      const input = { revisionTaskId: first.revisionTaskId, heading: "第一章 灯下", source: "agent", reuseUnchanged: true } as const
      const renamed = await revisions.appendDraftVersion({ ...input, body: first.body })
      expect(renamed).toMatchObject({ parentVersionId: first.versionId, heading: input.heading, body: first.body })
      const changed = await revisions.appendDraftVersion({ ...input, body: "灯亮了。" })
      expect(changed).toMatchObject({ parentVersionId: renamed.versionId, heading: renamed.heading, body: "灯亮了。" })
      await expect(revisions.appendDraftVersion({ ...input, body: changed.body, expectedBase: renamed }))
        .rejects.toMatchObject({ code: "revision_conflict" })
      const { revisionTaskId, heading, body } = changed
      const manual = await revisions.appendDraftVersion({ revisionTaskId, heading, body, source: "manual" })
      const restored = await revisions.restoreDraftVersion(revisionTaskId, changed.versionId)
      expect(manual).toMatchObject({ source: "manual", parentVersionId: changed.versionId, heading, body })
      expect(restored).toMatchObject({ source: "rollback", parentVersionId: manual.versionId, heading, body })
      expect((await revisions.listDraftVersions(revisionTaskId)).versions.map((version) => version.versionId))
        .toEqual([first.versionId, renamed.versionId, changed.versionId, manual.versionId, restored.versionId])
    })
  })

  it.each(["局改", "发布"])("迁移旧稿只标记编码，复用和审核不改写原文，随后%s保持对应历史", async (action) => {
    await withHarness(async (harness) => {
      await prepareChapterPlanning(harness)
      const { projectId, workspaceRootRef } = harness
      const runtime = harness.container.getCurrentRuntime()!
      const revisions = runtime.createChapterRevisionService()
      const raw = "  雨下了。\r\n灯亮了。\n站台无人。  \r\n"
      const normalized = "雨下了。\n灯亮了。\n站台无人。"
      const first = await revisions.startForChapterSequence({ projectId, workspaceRootRef, chapterSequence: 1,
        heading: "第一章 雨夜旧站台", body: normalized, source: "agent" })
      const { revisionTaskId, versionId, heading } = first
      const original = await revisions.readRevision(revisionTaskId)
      const path = runtime.internalStore.projectDatabaseRef
      // 在隔离库中还原 58 版的两份数据：不可变文档已规范化，工作版本保留原始字节。
      const legacy = new Database(path)
      try {
        legacy.exec(`ALTER TABLE synopsis_conversation_messages DROP COLUMN input_origin;
          ALTER TABLE chapter_revision_tasks DROP COLUMN proposed_body_format;
          DELETE FROM schema_migrations WHERE version IN (59, 60)`)
        legacy.prepare("UPDATE revision_draft_versions SET body = ?, body_digest = ? WHERE version_id = ?").run(raw, digest(raw), versionId)
      } finally {
        legacy.close()
      }
      const migrated = await openProjectDatabase(path)
      try {
        const format = async () => (await migrated.selectFrom("chapter_revision_tasks").select("proposed_body_format")
          .where("id", "=", revisionTaskId).executeTakeFirstOrThrow()).proposed_body_format
        expect(await format()).toBe("legacy_normalized")
        const base = await revisions.readDraftVersion(versionId)
        expect(base).toMatchObject({ body: raw, bodyDigest: digest(raw) })
        expect(await revisions.appendDraftVersion({ revisionTaskId, heading, body: raw, source: "agent", expectedBase: base, reuseUnchanged: true }))
          .toMatchObject({ versionId, unchanged: true })
        const reviewed = await revisions.review({ revisionTaskId, draftVersionId: versionId, requireLatestDraft: true, workspaceRootRef }, harness.container.model)
        expect(reviewed.review).toMatchObject({ proposedSourceId: original.proposedSourceId, contentDigest: original.contentDigest })
        expect((await revisions.readRevision(revisionTaskId)).proposedBody).toBe(normalized)
        expect(await format()).toBe("legacy_normalized")

        if (action === "发布") {
          const published = await revisions.submit({ revisionTaskId, draftVersionId: versionId, requireLatestDraft: true,
            workspaceRootRef, mode: "reviewed", forced: false, reviewId: reviewed.review!.reviewId, model: harness.container.model })
          expect(published).toMatchObject({ status: "completed", proposedSourceId: original.proposedSourceId })
          expect(await revisions.read(projectId, original.chapterId)).toMatchObject({ body: normalized, digest: original.contentDigest })
          expect(await revisions.readDraftVersion(versionId)).toMatchObject({ body: raw, bodyDigest: digest(raw) })
          expect(await format()).toBe("legacy_normalized")
          return
        }
        const body = raw.replace("灯亮了", "灯灭了")
        const patched = await revisions.appendDraftVersion({ revisionTaskId, heading, body, source: "agent", expectedBase: base })
        expect(patched).toMatchObject({ parentVersionId: versionId, body, bodyDigest: digest(body) })
        expect(await revisions.readRevision(revisionTaskId)).toMatchObject({ proposedBody: body, contentDigest: digest(`# ${heading}\n\n${body}`) })
        expect(await format()).toBe("exact")
        expect(await revisions.readDraftVersion(versionId)).toMatchObject({ body: raw, bodyDigest: digest(raw), isLatest: false })
      } finally {
        await migrated.destroy()
      }
    })
  })

  it.each([true, false])("只改换行的手动更新使旧局改基线失效（带版本号：%s）", async (withVersion) => {
    await withHarness(async (harness) => {
      await prepareChapterPlanning(harness)
      const { projectId, workspaceRootRef } = harness
      const revisions = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const base = await revisions.startForChapterSequence({ projectId, workspaceRootRef, chapterSequence: 1,
        heading: "第一章 雨夜旧站台", body: "雨下了。\r\n灯亮了。", source: "agent" })
      const { revisionTaskId, versionId, heading } = base
      const body = base.body.replace("\r\n", "\n")
      if (withVersion) await revisions.updateDraftVersion(revisionTaskId, versionId, heading, body)
      else await revisions.update(revisionTaskId, heading, body)
      await expect(revisions.appendDraftVersion({ revisionTaskId, heading, body: base.body.replace("灯亮了", "灯灭了"),
        source: "agent", expectedBase: base })).rejects.toMatchObject({ code: "revision_conflict" })
      if (!withVersion) {
        const selected = { revisionTaskId, draftVersionId: versionId, requireLatestDraft: true, workspaceRootRef }
        await expect(revisions.review(selected, harness.container.model)).rejects.toThrow("草稿已变更")
        await expect(revisions.submit({ ...selected, mode: "reviewed", forced: false })).rejects.toThrow("草稿已变更")
      }
      expect((await revisions.readRevision(revisionTaskId)).proposedBody).toBe(body)
      expect((await revisions.listDraftVersions(revisionTaskId)).versions.map((v) => [v.versionId, v.body]))
        .toEqual([[versionId, withVersion ? body : base.body]])
    })
  })

  it("repairs legacy agent revisions that only persisted the proposed document", async () => {
    await withHarness(async (harness) => {
      const chapter = await seedCommittedChapter(harness)
      const started = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.startRevision",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          chapterId: chapter.chapterId,
          baseSourceId: chapter.sourceId,
          heading: chapter.heading,
          body: chapter.body,
          inputMode: "agent",
        },
      })
      expect(started.ok).toBe(true)
      const revisionTaskId = (started.data as { revisionTaskId: string }).revisionTaskId

      const database = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        database.prepare("INSERT INTO legacy_revision_draft_migrations (revision_task_id) VALUES (?)").run(revisionTaskId)
      } finally {
        database.close()
      }

      const listed = await harness.facade.handle({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: "chapter.revision.draftVersion.list",
        payload: {
          projectId: harness.projectId,
          workspaceRootRef: harness.workspaceRootRef,
          revisionTaskId,
        },
      })
      expect(listed.ok).toBe(true)
      const versions = (listed.data as { versions: Array<{ source: string; label: string; isLatest: boolean; body: string }> }).versions
      expect(versions).toHaveLength(2)
      expect(versions[0]?.source).toBe("baseline")
      expect(versions[1]?.source).toBe("agent")
      expect(versions[1]?.label).toBe("v1")
      expect(versions[1]?.isLatest).toBe(true)
      expect(versions[1]?.body).toBe(chapter.body)

      const databaseAfter = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        expect(databaseAfter.prepare("SELECT 1 FROM legacy_revision_draft_migrations WHERE revision_task_id = ?").get(revisionTaskId)).toBeUndefined()
      } finally {
        databaseAfter.close()
      }
    })
  })
})
