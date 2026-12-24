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
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { digest } from "../src/core/identity/digest.js"
import { openChapterHarness, prepareChapterPlanning, seedCommittedChapter } from "./helpers/chapter-coordination-harness.js"
import { piAuthorFixture, piCall } from "./helpers/pi-author-fixture.js"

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

  it("pauses an impossible protected input before dispatch and resumes the same SQLite task after reopening", async () => {
    const body = "第一盏灯留在旧站台，第二盏灯已经上车了。"
    const requests: string[] = []
    const summaryInputs: string[] = []
    const phases: string[] = []
    const model = piAuthorFixture(() => { throw new Error("Unexpected author request") }, {
      contextWindow: 300000,
      async compressContext({ texts }) {
        summaryInputs.push(...texts)
        return { summary: "旧检查点资料摘要", usage: { inputTokens: 1000, outputTokens: 10, latencyMs: 5 } }
      },
      ingestReply(context) { requests.push(JSON.stringify(context.messages)); return undefined },
    }, async (phase, instruction) => { if (instruction) phases.push(phase) })
    const harness = await openChapterHarness("Pi protected input checkpoint", { model })
    const { projectId, workspaceRootRef } = harness
    const publish = vi.spyOn(harness.workspace, "publishChapter")
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId, workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    const task = async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]!
    try {
      await prepareChapterPlanning(harness)
      const service = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const { revisionTaskId } = await service.startForChapterSequence({ projectId, workspaceRootRef,
        chapterSequence: 1, heading: "第一章 灯火", body, source: "manual" })
      const configured = model.authorModel!.model
      const normalWindow = configured.contextWindow
      configured.contextWindow = configured.maxTokens + 4096
      await call("chapter.submitRevision", { revisionTaskId, mode: "direct", forced: true })
      await expect.poll(async () => (await task()).canContinue, { timeout: 15000 }).toBe(true)
      const paused = await task()
      expect(paused).toMatchObject({ status: "interrupted", canContinue: true, error: expect.stringContaining("入库等待继续"), progress: { completed: 0 } })
      expect(paused.graphSyncTaskId).toBeTruthy()
      expect(requests).toHaveLength(0)
      expect(publish).not.toHaveBeenCalled()
      await harness.container.getCurrentRuntime()!.close()
      // Simulate a pre-upgrade, mixed manuscript/evidence checkpoint in this temporary book only.
      const file = join(harness.applicationDataRoot, "projects", projectId, "project.sqlite")
      const checkpoint = new Database(file)
      let legacyId: string
      let legacyDigest: string
      try {
        const row = checkpoint.prepare(`SELECT id, chain_id, token_estimate, content_text FROM model_context_messages WHERE task_id = ?
          AND kind = 'phase_request' AND content_text LIKE '%"ingestPart":"body"%' AND hidden_at IS NULL`)
          .get(paused.graphSyncTaskId) as { id: string; chain_id: string; token_estimate: number; content_text: string }
        legacyId = row.id
        const [header, text] = row.content_text.split("\n")
        const original = JSON.parse(text!)
        const mixed = `${header}\n${JSON.stringify({ protectedInput: "revision_body", phase: "settings_extraction", input: {
          ...original.input, readEvidence: Array.from({ length: 369 }, (_, i) => ({
            readId: `read-${i + 1}`, ownerKind: "node", ownerId: `checkpoint-${i}`, versionKey: `v104-${i}`,
            digest: `digest-${i}`, semanticText: `旧检查点证据${i}：${"雨".repeat(790)}`,
          })),
        } })}`
        legacyDigest = digest(mixed)
        const tokens = Math.ceil(mixed.length / 4)
        checkpoint.transaction(() => {
          checkpoint.prepare("UPDATE model_context_messages SET content_text = ?, content_digest = ?, token_estimate = ? WHERE id = ?")
            .run(mixed, legacyDigest, tokens, row.id)
          checkpoint.prepare("UPDATE model_context_chains SET token_estimate = token_estimate + ? WHERE id = ?")
            .run(tokens - row.token_estimate, row.chain_id)
        })()
      } finally { checkpoint.close() }
      configured.contextWindow = normalWindow
      expect(await task()).toMatchObject({ status: "interrupted", canContinue: true, graphSyncTaskId: paused.graphSyncTaskId })
      await call("chapter.graphRevision.retry", { revisionTaskId, mode: "continue" })
      await expect.poll(async () => (await task()).status, { timeout: 15000 }).toBe("completed")
      expect(await task()).toMatchObject({ graphSyncTaskId: paused.graphSyncTaskId, canContinue: false })
      expect(phases).toEqual(["settings_extraction", "work_style_revision", "graph_governance"])
      expect(summaryInputs.some(text => text.includes("旧检查点证据"))).toBe(true)
      expect(summaryInputs.some(text => text.includes(body))).toBe(false)
      expect(requests).toHaveLength(3)
      for (const sent of requests) {
        expect(sent.split(body)).toHaveLength(2)
        expect(sent).toContain("旧检查点资料摘要")
        expect(sent).not.toContain("ingestEvidenceKeys")
      }
      const restored = new Database(file, { readonly: true })
      try {
        const rows = restored.prepare(`SELECT id, kind, content_text, hidden_at FROM model_context_messages
          WHERE task_id = ? AND content_text IS NOT NULL ORDER BY sequence_no`).all(paused.graphSyncTaskId) as
          { id: string; kind: string; content_text: string; hidden_at: number | null }[]
        const original = rows.find(row => row.id === legacyId)!
        expect(original.hidden_at).toEqual(expect.any(Number))
        expect(digest(original.content_text)).toBe(legacyDigest)
        const visible = rows.filter(row => row.hidden_at === null)
        const manuscripts = visible.filter(row => row.kind === "phase_request" && row.content_text.includes(body))
        expect(manuscripts).toHaveLength(1)
        expect(manuscripts[0]!.content_text).toContain('"ingestPart":"body"')
        expect(manuscripts[0]!.content_text).not.toContain("旧检查点证据")
        const foldedIds = new Set(visible.filter(row => row.kind === "phase_instruction" && row.content_text.includes("旧检查点资料摘要"))
          .flatMap(row => JSON.parse(row.content_text).foldedMessageIds as string[]))
        const evidence = rows.filter(row => row.id !== legacyId && row.kind === "phase_request" && row.content_text.includes("旧检查点证据"))
        expect(evidence.reduce((count, row) => count + JSON.parse(row.content_text.split("\n")[1]!).input.readEvidence.length, 0)).toBe(369)
        expect(evidence.some(row => foldedIds.has(row.id))).toBe(true)
        for (const row of evidence) expect(foldedIds.has(row.id)).toBe(row.hidden_at !== null)
      } finally { restored.close() }
      expect(publish).toHaveBeenCalledOnce()
      expect(await call("chapter.list")).toHaveLength(1)
    } finally {
      publish.mockRestore()
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 40000)

  it("continues a truncated Pi first publication from its SQLite checkpoint and writes exactly once", async () => {
    const requests: string[] = []
    const phases: string[] = []
    const fragment = "旧版半截提交"
    const body = "雨已经停了，站台下的铜铃却响了三声。"
    const heading = "第一章 雨夜旧站台"
    const model = piAuthorFixture(() => { throw new Error("Unexpected author request") }, {
      contextWindow: 300_000,
      ingestReply(context) {
        requests.push(JSON.stringify(context.messages))
        if (requests.length === 1) return piCall("load_skill", { skillId: "ingestion-settings-extraction" })
        if (requests.length <= 3) return fauxAssistantMessage(fauxToolCall("submit_phase_result", { reason: fragment }), { stopReason: "length" })
        return undefined
      },
    }, async (phase, instruction) => { if (instruction) phases.push(phase) })
    const harness = await openChapterHarness("Pi publication checkpoint", { model })
    const publish = vi.spyOn(harness.workspace, "publishChapter")
    const { projectId, workspaceRootRef } = harness
    const call = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const response = await harness.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId, workspaceRootRef, ...payload } })
      if (!response.ok) throw new Error(response.error.message)
      return response.data as T
    }
    const task = async () => (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]!
    try {
      await prepareChapterPlanning(harness)
      const service = harness.container.getCurrentRuntime()!.createChapterRevisionService()
      const { revisionTaskId } = await service.startForChapterSequence({ projectId, workspaceRootRef,
        chapterSequence: 1, heading, body, source: "manual" })
      await call("chapter.submitRevision", { revisionTaskId, mode: "direct", forced: true })
      await expect.poll(async () => (await task()).status, { timeout: 15000 }).toBe("failed")
      const failed = await task()
      expect(failed).toMatchObject({ canContinue: true, progress: { completed: 0, phase: "settings_extraction" } })
      expect(failed.graphSyncTaskId).toBeTruthy()
      expect(requests).toHaveLength(3)
      expect(requests[1]).toContain("skill_loaded")
      expect(requests[2]).toContain("上次未完整提交")
      expect(requests[2]).not.toContain(fragment)
      expect(publish).not.toHaveBeenCalled()
      expect(await call("chapter.list")).toEqual([])
      await harness.container.getCurrentRuntime()!.close()
      const db = new Database(join(harness.applicationDataRoot, "projects", projectId, "project.sqlite"))
      try {
        const run = db.prepare("SELECT usage_json FROM phase_runs WHERE task_id = ? AND status = 'failed'").get(failed.graphSyncTaskId) as { usage_json: string }
        expect(JSON.parse(run.usage_json)).toMatchObject({ modelCalls: 3 })
        // v199 stored the partial assistant content and no phase usage. Recreate that on the temporary database only.
        const last = db.prepare(`SELECT id, content_text FROM model_context_messages WHERE task_id = ?
          AND kind = 'pi_message' ORDER BY sequence_no DESC LIMIT 1`).get(failed.graphSyncTaskId) as { id: string; content_text: string }
        expect(JSON.parse(last.content_text)).toMatchObject({ stopReason: "length", content: [] })
        const legacy = JSON.stringify({ ...JSON.parse(last.content_text), content: [{ type: "text", text: fragment }] })
        db.prepare("UPDATE model_context_messages SET content_text = ?, content_digest = ? WHERE id = ?").run(legacy, digest(legacy), last.id)
        db.prepare("UPDATE phase_runs SET usage_json = '{}' WHERE task_id = ? AND status = 'failed'").run(failed.graphSyncTaskId)
      } finally { db.close() }
      expect(await task()).toMatchObject({ canContinue: true, graphSyncTaskId: failed.graphSyncTaskId })
      await call("chapter.graphRevision.retry", { revisionTaskId, mode: "continue" })
      await expect.poll(async () => (await task()).status, { timeout: 15000 }).toBe("completed")
      expect(await task()).toMatchObject({ revisionTaskId, graphSyncTaskId: failed.graphSyncTaskId, canContinue: false })
      expect(requests[3]).toContain("skill_loaded")
      expect(requests[3]!.split(body)).toHaveLength(2)
      expect(requests.slice(3).join("")).not.toContain(fragment)
      expect(phases).toEqual(["settings_extraction", "work_style_revision", "graph_governance"])
      expect(publish).toHaveBeenCalledTimes(1)
      const chapters = await call<{ chapterId: string; publishPath: string }[]>("chapter.list")
      expect(chapters).toHaveLength(1)
      expect(readFileSync(join(workspaceRootRef, chapters[0]!.publishPath), "utf8")).toBe(`# ${heading}\n\n${body}`)
      expect(await call("chapter.read", { chapterId: chapters[0]!.chapterId })).toMatchObject({ heading, body })
    } finally {
      publish.mockRestore()
      await harness.container.close()
      await rm(harness.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 40000)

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
