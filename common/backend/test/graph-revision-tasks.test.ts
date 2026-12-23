import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { PROTOCOL_VERSION, type BackendMethod, type GraphRevisionTask } from "@starseafolio/contracts"
import { graphRevisionProgress } from "../src/application/chapters/graph-revision-progress.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"
import { NodeWorkspaceAdapter } from "../src/infrastructure/filesystem/node-workspace-adapter.js"
import { openChapterHarness, seedCommittedChapter } from "./helpers/chapter-coordination-harness.js"

describe("graph revision progress", () => {
  it("does not invent a total while routing and counts retries only once", () => {
    expect(graphRevisionProgress([{ phase: "graph_governance", status: "running", attempt: 1 }], false).total).toBeNull()
    const progress = graphRevisionProgress([
      { phase: "graph_governance", status: "completed", attempt: 1 },
      { phase: "dependency_audit", status: "failed", attempt: 1 },
      { phase: "dependency_audit", status: "running", attempt: 2 },
    ], false)
    expect(progress).toMatchObject({ completed: 1, total: 8, phase: "dependency_audit" })
    expect(progress.phases).toHaveLength(2)
    expect(graphRevisionProgress([{ phase: "graph_governance", status: "completed", attempt: 1 }], true)).toMatchObject({ completed: 1, total: 1 })
  })
  it("includes the initial routing call when the full route is selected", () => {
    expect(graphRevisionProgress([
      { phase: "graph_governance", status: "completed", attempt: 1 },
      { phase: "interpret", status: "running", attempt: 1 },
    ], false)).toMatchObject({ completed: 0, total: 8, phase: "graph_governance" })
  })

  it("folds technical graph phases into eight user-facing stages", () => {
    expect(graphRevisionProgress([
      { phase: "graph_governance", status: "completed", attempt: 1 },
      { phase: "dependency_audit", status: "completed", attempt: 1 },
      { phase: "graph_structure_plan", status: "completed", attempt: 1 },
      { phase: "graph_capacity_rewrite", status: "completed", attempt: 1 },
      { phase: "graph_spacetime_settlement", status: "running", attempt: 1 },
    ], false)).toMatchObject({
      completed: 2,
      total: 8,
      phase: "graph_structure_plan",
      phases: [
        { phase: "graph_governance", status: "completed" },
        { phase: "dependency_audit", status: "completed" },
        { phase: "graph_structure_plan", status: "running" },
      ],
    })
  })
})

describe("graph revision task operations", () => {
  it("pages 32 revisions with tied timestamps and only tracks the watched final update", async () => {
    const harness = await openChapterHarness("Revision pages", { model: new FakeAiModelAdapter() })
    try {
      await seedCommittedChapter(harness)
      const db = new Database(join(harness.applicationDataRoot, "projects", harness.projectId, "project.sqlite"))
      try {
        db.pragma("foreign_keys = OFF") // Synthetic history rows need no model task.
        const insert = db.prepare(`INSERT INTO chapter_revision_tasks
          (id,project_id,chapter_id,base_source_id,proposed_source_id,content_ref,content_digest,decision,graph_sync_status,status,created_at,updated_at)
          VALUES (?,?,'fixture','base','proposed','ref','digest','submit','completed','completed',?,?)`)
        const now = Date.now()
        for (let i = 0; i < 31; i++) insert.run(randomUUID(), harness.projectId, now, now)
      } finally { db.close() }
      const list = async <T>(query: unknown) => {
        const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "chapter.graphRevision.list",
          payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, query } })
        if (!response.ok) throw new Error(response.error.message)
        return response.data as T
      }
      const seen = new Set<string>()
      let before
      for (const count of [10, 10, 10, 2]) {
        const page = await list<{tasks: GraphRevisionTask[]; hasMore: boolean}>({ kind: "page", before })
        expect(page.tasks).toHaveLength(count)
        expect(page.hasMore).toBe(count === 10)
        for (const task of page.tasks) seen.add(task.revisionTaskId)
        const last = page.tasks.at(-1)!
        before = { updatedAtMs: last.updatedAtMs, revisionTaskId: last.revisionTaskId }
      }
      expect(seen.size).toBe(32)
      expect(await list({ kind: "active" })).toEqual([])
      expect(await list({ kind: "active", watch: [before!.revisionTaskId] })).toHaveLength(1)
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  it("lists lightweight progress, aborts a live request, and retries without publishing the chapter twice", async () => {
    const fake = new FakeAiModelAdapter()
    let hold = false
    let entered = false
    let aborted = false
    let revisionCalls = 0
    const activity: boolean[] = []
    const harness = await openChapterHarness("Graph revision tasks", { onWorkActivity: busy => activity.push(busy), model: {
      info: fake.info,
      execute: async (request, options) => {
        if (request.phase === "graph_governance") {
          revisionCalls++
          if (hold) {
            entered = true
            options?.onSchemaRepair?.()
            options?.onPartial?.({ reasoningDelta: "Reviewing graph" })
            await new Promise<void>((_resolve, reject) => {
              const abort = (): void => { aborted = true; reject(new Error("fixture cancelled")) }
              if (options?.signal?.aborted) abort()
              else options?.signal?.addEventListener("abort", abort, { once: true })
            })
          }
        }
        return fake.execute(request, options)
      },
    } })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      expect(await call("chapter.graphRevision.list")).toMatchObject([{ status: "completed" }])
      revisionCalls = 0
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: chapter.heading, body: `${chapter.body}\n\nA new detail.`,
      })
      hold = true
      await expect.poll(() => harness.container.activity.hasTasks).toBe(false)
      activity.length = 0
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await expect.poll(() => entered).toBe(true)
      expect(activity).toEqual([true])
      const before = await call<{ sourceId: string; body: string }>("chapter.read", { chapterId: chapter.chapterId })
      expect(before).toMatchObject({ sourceId: chapter.sourceId, body: chapter.body })
      const tasks = await call<GraphRevisionTask[]>("chapter.graphRevision.list")
      expect(tasks).toHaveLength(2)
      expect(tasks[0]).toMatchObject({ status: "running", canCancel: true, canRetry: false, blocksTurn: true })
      expect(JSON.stringify(tasks)).not.toContain("A new detail.")
      expect(tasks[0]?.progress.phase).toBe("graph_governance")
      expect(tasks[0]?.activity).toMatchObject({ phase: "graph_governance", stage: "thinking", attempt: 2, reasoningCharacters: 15 })
      await call("chapter.graphRevision.cancel", revision)
      expect(aborted).toBe(true)
      expect(activity).toEqual([true, false])
      expect(await call("chapter.read", { chapterId: chapter.chapterId })).toMatchObject(before)
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]).toMatchObject({ status: "cancelled", canCancel: false, canRetry: true, canContinue: true, blocksTurn: true })
      await harness.container.getCurrentRuntime()?.close()
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]).toMatchObject({ status: "cancelled", canRetry: true })
      hold = false
      await call("chapter.graphRevision.retry", { ...revision, mode: "continue" })
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.graphSyncTaskId).toBe(tasks[0]?.graphSyncTaskId)
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 15000 }).toBe("completed")
      expect(revisionCalls).toBe(2)
      await expect.poll(() => activity).toEqual([true, false, true, false])
      const after = await call<{ sourceId: string; body: string }>("chapter.read", { chapterId: chapter.chapterId })
      expect(after.sourceId).not.toBe(before.sourceId)
      expect(after.body).toBe(`${chapter.body}\n\nA new detail.`)
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]).toMatchObject({ canCancel: false, canRetry: false, blocksTurn: false })
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  it("retries a failed graph phase without repeating completed stages", async () => {
    const fake = new FakeAiModelAdapter()
    let governanceCalls = 0
    let frontierCalls = 0
    const harness = await openChapterHarness("Graph revision resume", { model: {
      info: fake.info,
      execute: async (request, options) => {
        if (request.phase === "graph_governance") governanceCalls += 1
        if (request.phase === "frontier_settlement") {
          frontierCalls += 1
          if (frontierCalls === 1) throw new Error("DeepSeek request failed: 402 Insufficient Balance")
        }
        return fake.execute(request, options)
      },
    } })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: chapter.heading,
        body: `${chapter.body}\n\nA frontier detail. [affect-frontier]`,
      })
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 20000 }).toBe("failed")
      const failed = (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]
      expect(failed).toMatchObject({ status: "failed", canCancel: true, canRetry: true, canContinue: true })
      expect(failed?.progress.phases).toEqual(expect.arrayContaining([
        expect.objectContaining({ phase: "graph_governance", status: "completed" }),
        expect.objectContaining({ phase: "frontier_settlement", status: "failed" }),
      ]))
      const syncTaskId = failed?.graphSyncTaskId
      const governanceBeforeRetry = governanceCalls
      expect(governanceBeforeRetry).toBeGreaterThan(0)
      expect(frontierCalls).toBe(1)
      await call("chapter.graphRevision.retry", { ...revision, mode: "continue" })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 20000 }).toBe("completed")
      expect(governanceCalls).toBe(governanceBeforeRetry)
      expect(frontierCalls).toBe(2)
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.graphSyncTaskId).toBe(syncTaskId)
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 40000)

  it("reuses the adaptive routing logic when continuing an interrupted initial graph request", async () => {
    const fake = new FakeAiModelAdapter()
    const phases: string[] = []
    let failRouting = false
    const harness = await openChapterHarness("Graph routing resume", { model: {
      info: fake.info,
      execute: async (request, options) => {
        phases.push(request.phase)
        if (request.phase === "graph_governance" && failRouting) {
          failRouting = false
          throw new Error("DeepSeek request failed: 402 Insufficient Balance")
        }
        return fake.execute(request, options)
      },
    } })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      phases.length = 0
      const body = `${chapter.body}\n\nA full governance detail. [full-governance]`
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: chapter.heading, body,
      })
      failRouting = true
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      const task = async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))
        .find(item => item.revisionTaskId === revision.revisionTaskId)
      await expect.poll(async () => (await task())?.status, { timeout: 20000 }).toBe("failed")
      const syncTaskId = (await task())?.graphSyncTaskId
      expect(phases.at(-1)).toBe("graph_governance")
      phases.length = 0

      await call("chapter.graphRevision.retry", { ...revision, mode: "continue" })
      await expect.poll(async () => (await task())?.status, { timeout: 20000 }).toBe("completed")
      expect(await task()).toMatchObject({ graphSyncTaskId: syncTaskId })
      expect(phases.slice(0, 3)).toEqual(["graph_governance", "interpret", "rule_assembly"])
      expect(phases).toContain("emergence_planning")
      expect(await call("chapter.read", { chapterId: chapter.chapterId })).toMatchObject({ body })
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 40000)

  it("reruns every graph stage when retry mode is rerun", async () => {
    const fake = new FakeAiModelAdapter()
    let governanceCalls = 0
    let frontierCalls = 0
    const harness = await openChapterHarness("Graph revision rerun", { model: {
      info: fake.info,
      execute: async (request, options) => {
        if (request.phase === "graph_governance") governanceCalls += 1
        if (request.phase === "frontier_settlement") {
          frontierCalls += 1
          if (frontierCalls === 1) throw new Error("DeepSeek request failed: 402 Insufficient Balance")
        }
        return fake.execute(request, options)
      },
    } })
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: chapter.heading,
        body: `${chapter.body}\n\nA frontier detail. [affect-frontier]`,
      })
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 20000 }).toBe("failed")
      const failed = (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]
      const before = governanceCalls
      expect(before).toBeGreaterThan(0)
      await call("chapter.graphRevision.retry", { ...revision, mode: "rerun" })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 20000 }).toBe("completed")
      expect(governanceCalls).toBeGreaterThan(before)
      expect((await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.graphSyncTaskId).not.toBe(failed?.graphSyncTaskId)
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 40000)

  it("rejects an existing file conflict before committing content or blocking later turns", async () => {
    const harness = await openChapterHarness("Revision preflight")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      const original = await call<{ sourceId: string; publishPath: string; body: string }>("chapter.read", { chapterId: chapter.chapterId })
      const conflictPath = join(harness.workspaceRootRef, dirname(original.publishPath), "第一章 Conflicting.md")
      writeFileSync(conflictPath, "Independent content", "utf8")
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: "第一章 Conflicting", body: `${chapter.body}\n\nNew content.`,
      })
      await expect(call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })).rejects.toThrow("conflicts with an existing file")
      expect(await call("chapter.read", { chapterId: chapter.chapterId })).toMatchObject(original)
      expect(await call("chapter.readRevision", revision)).toMatchObject({ decision: "pending", status: "ready_to_submit" })
      expect(await call("chapter.graphRevision.list")).toMatchObject([{ status: "completed" }])
      expect(readFileSync(conflictPath, "utf8")).toBe("Independent content")
      unlinkSync(conflictPath)
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 15000 }).toBe("completed")
    } finally {
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  it("keeps a conflict introduced after preflight visible and recovers without duplicating committed content", async () => {
    const harness = await openChapterHarness("Graph revision conflict")
    const originalValidate = NodeWorkspaceAdapter.prototype.validatePublishedChapterReplacement.bind(new NodeWorkspaceAdapter())
    const validation = vi.spyOn(NodeWorkspaceAdapter.prototype, "validatePublishedChapterReplacement")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    try {
      const chapter = await seedCommittedChapter(harness)
      const original = await call<{ sourceId: string; publishPath: string }>("chapter.read", { chapterId: chapter.chapterId })
      const conflictPath = join(harness.workspaceRootRef, dirname(original.publishPath), "第一章 Conflicting.md")
      validation.mockImplementationOnce(async (...args) => {
        await originalValidate(...args)
        writeFileSync(conflictPath, "Existing different content", "utf8")
      })
      const revision = await call<{ revisionTaskId: string }>("chapter.startRevision", {
        chapterId: chapter.chapterId, baseSourceId: chapter.sourceId, heading: "第一章 Conflicting", body: `${chapter.body}\n\nNew content.`,
      })
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.canRetry).toBe(true)
      const committed = await call<{ sourceId: string }>("chapter.read", { chapterId: chapter.chapterId })
      expect(committed.sourceId).toBe(original.sourceId)
      await expect(call("chapter.graphRevision.retry", revision)).rejects.toThrow("conflicts with an existing file")
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.canRetry).toBe(true)
      const stopped = (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]
      expect(stopped).toMatchObject({ status: "interrupted", canCancel: false, blocksTurn: true })
      expect(stopped?.error).toContain("conflicts with an existing file")
      await harness.container.getCurrentRuntime()?.close()
      const persisted = await call<GraphRevisionTask[]>("chapter.graphRevision.list")
      expect(persisted[0]?.error).toContain("conflicts with an existing file")
      unlinkSync(conflictPath)
      await call("chapter.graphRevision.retry", revision)
      await expect.poll(async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]?.status, { timeout: 15000 }).toBe("completed")
      expect((await call<{ sourceId: string }>("chapter.read", { chapterId: chapter.chapterId })).sourceId).not.toBe(committed.sourceId)
    } finally {
      validation.mockRestore()
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)
})
