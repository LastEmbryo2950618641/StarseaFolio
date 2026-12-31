import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { PROTOCOL_VERSION, type BackendMethod, type GraphRevisionTask, type ProjectSettings } from "@starseafolio/contracts"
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

  it("does not show a superseded commit or a read-only exchange as a completed audit", () => {
    const runs = [
      ...["settings_extraction", "work_style_revision", "graph_governance", "dependency_audit", "graph_structure_plan"]
        .map(phase => ({ phase, status: "completed", attempt: 1 })),
      { phase: "graph_governance_review", status: "completed", attempt: 32, awaitingReads: true },
      ...["settlement_review", "frontier_settlement", "commit_review"].map(phase => ({ phase, status: "superseded", attempt: 1 })),
    ]
    expect(graphRevisionProgress(runs, false)).toMatchObject({ completed: 5, total: 8, phase: "graph_governance_review" })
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
  beforeEach(() => {
    vi.stubEnv("WORLDSEED_LEGACY_GRAPH", "1")
    return () => { vi.unstubAllEnvs() }
  })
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

  it.each(["valid", "invalid graph", "unexecuted probe", "invalid spacetime"] as const)("continues a Pi review past legacy attempt 32 and commits once (%s)", async checkpoint => {
    const invalidGraph = checkpoint === "invalid graph"
    const rewound = invalidGraph || checkpoint === "invalid spacetime"
    const body = Array.from({ length: 220 }, (_, i) => `旧站台第${i + 1}盏灯亮了。`).join("\n\n")
    const heading = "第一章 夜车"
    const manuscript = `# ${heading}\n\n${body}`
    const units = Array.from({ length: 221 }, (_, index) => index)
    const proposal = { operation: "create_node", ref: "local:station", data: { content: { text: "旧站台" } } }
    const scene = { sceneAnchorRef: "local:station", temporalReferenceRefs: ["local:station"], timeAnchorRefs: ["local:station"],
      spatialReferenceRefs: ["local:station"], locationAnchorRefs: ["local:station"], predecessorSceneIndexes: [],
      predecessorSceneAnchorRefs: [], transitionPathRefs: [], correspondenceRefs: [], explanation: "站台", selfReview: "已核对" }
    const settlement = { effectDisposition: "world_effect", effectiveSceneBindingIndexes: [0, 1, 2], effectiveExistingSceneAnchorRefs: [],
      currentEntryRefs: ["local:station"], predecessorRevisionRequired: false, predecessorRevisionReadRefs: [],
      historicalReturnRefs: ["local:station"], reason: "站台", selfReview: "已核对" }
    const governance = { executionMode: "local_governance", mutations: [proposal], sceneSpacetimeBindings: [],
      mutationSpacetimeSettlements: [{ ...settlement, mutationIndexes: [0] }], retrievalProjections: [],
      settlementRecords: [], affectedFrontierRefs: ["local:station"], archiveOutletRefs: [], decisionRecords: [] }
    const binding = (sourceUnitIndexes: number[], sceneIndex: number) => ({ ...scene, sceneIndex, sourceUnitIndexes })
    const correct = [units.slice(0, 52), units.slice(52, 156), units.slice(156)].map(binding)
    const broken = [[0, 51], [52, 155], []].map(binding)
    const probe = { reason: "核对站台", expectedEvidence: "站台锚点", query: { anchorIds: ["local:station"], sourceKinds: ["graph"] },
      verificationProbe: { purpose: "核对车站", sceneBindingIndexes: [0, 1, 2], mutationSpacetimeSettlementIndexes: [0] } }
    const submit = (artifact: object) => piCall("submit_phase_result", { outcome: "continue", artifact, reason: "完成", selfReview: "核对" })
    const read = (item = probe) => piCall("submit_phase_result", { outcome: "request_read", requestedReads: [item], reason: "核查", selfReview: "等待结果" })
    const phases: string[] = []
    const errors: string[] = []
    const reviewInputs: string[] = []
    const coverage: number[][] = []
    let resumed = false, sentInvalidGraph = false, sentBroken = false, sentDuplicate = false, sentOverflow = false, sentMissing = false
    const model = piAuthorFixture(() => { throw new Error("Unexpected author request") }, {
      contextWindow: 300000,
      ingestReply(context) {
        const text = context.messages.flatMap(m => m.role === "user" && typeof m.content === "string" ? [m.content] : [])
        const prompt = text.findLast(t => t.startsWith("当前步骤："))!
        const phase = prompt.split("\n")[0]!.slice("当前步骤：".length)
        phases.push(phase)
        if (phases.length > 22) throw new Error("Repeated request, no new verification result")
        const last = context.messages.at(-1)
        if (last?.role === "toolResult") errors.push(JSON.stringify(last.content))
        if (phase === "graph_governance") {
          if (!sentInvalidGraph) { sentInvalidGraph = true; return submit({ ...governance, archiveOutletRefs: ["evidence_748"] }) }
          return submit(governance)
        }
        if (phase === "dependency_audit") return submit({ missingDependencies: [], unplannedContent: [], temporalClaims: [],
          informationBoundary: "pass", sceneContinuity: [0, 1, 2].map(sceneIndex => ({ sceneIndex, sceneDescription: "站台",
            predecessorSceneIndexes: [], predecessorSceneRefs: [], predecessorRequired: false, predecessorReason: "当场",
            correspondenceRequired: false, correspondenceReason: "同地", timeContinuity: "pass", locationContinuity: "pass",
            crossReferenceContinuity: "pass", reason: "核对" })) })
        if (phase === "graph_spacetime_settlement") {
          const sceneSpacetimeBindings = sentBroken ? correct : broken
          sentBroken = true
          return submit({ sceneSpacetimeBindings, proposalSettlements: [{ ...settlement, proposalRefs: ["proposal:mutation:1"] }], temporalClaimSettlements: [] })
        }
        if (phase === "frontier_settlement") {
          const turn = phases.filter(p => p === phase).length
          if (turn === 1) return submit({ frontiers: [] })
          return submit({ frontiers: [{ frontierAnchorRef: "local:station", disposition: "active",
            lastSceneAnchorRefs: ["local:station"], lastTimeAnchorRefs: ["local:station"], lastLocationAnchorRefs: ["local:station"],
            correspondenceRefs: turn === 2 ? ["evidence_748"] : [], reason: "站台仍在使用", revisitCondition: "再次抵达" }] })
        }
        if (phase !== "graph_governance_review") return undefined
        const deltas = text.filter(t => t.startsWith("Worldseed context delta JSON:"))
        const latest = deltas.at(-1)!
        const control = JSON.parse(latest.split("\n")[1]!).input
        const projection = deltas.map(t => JSON.parse(t.split("\n")[1]!).input?.stageProjection)
          .findLast(p => p?.kind === "graph_governance_review")
        coverage.push(projection?.mechanicalChecks.sourceReturnComplete ? projection.sourceSettlements
          .filter((record: { graphRefSetIndex: number }) => projection.sourceSettlementReferenceSets[record.graphRefSetIndex].graphRefs
            .some((ref: { targetRef: string; proposalRef: string }) => ref.targetRef === "local:station" && ref.proposalRef === "proposal:mutation:1"))
          .map((record: { sourceUnitIndex: number }) => record.sourceUnitIndex) : [])
        reviewInputs.push(latest)
        if (!control.verificationProbeExecutions?.length) return read()
        if (!resumed) throw new Error("模拟审核在已执行查询后断流")
        if (!sentDuplicate) { sentDuplicate = true; return read() }
        if (!sentOverflow) { sentOverflow = true; return read({ ...probe, query: { ...probe.query, anchorIds: [] } }) }
        const assessments = sentMissing ? [{ probeIndex: 0, verdict: "pass", reason: "查到站台" }] : []
        sentMissing = true
        return submit({ recommendation: "pass", issues: [], graphStillDiscoverable: true, graphStillConcise: true,
          continuityPreserved: true, spacetimeContinuityPreserved: true, sourceReturnComplete: true,
          verificationProbeAssessments: assessments, selfReview: "已据实审核" })
      },
    })
    const h = await openChapterHarness("Ingest review checkpoints", { model })
    const { projectId, workspaceRootRef } = h
    const publish = vi.spyOn(h.workspace, "publishChapter")
    const rpc = async <T>(method: BackendMethod, payload = {}): Promise<T> => {
      const reply = await h.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
        payload: { projectId, workspaceRootRef, ...payload } })
      if (!reply.ok) throw new Error(reply.error.message)
      return reply.data as T
    }
    const task = async () => (await rpc<GraphRevisionTask[]>("chapter.graphRevision.list"))[0]!
    try {
      await prepareChapterPlanning(h)
      const settings = await rpc<ProjectSettings>("project.settings.read")
      await rpc("project.settings.save", { settings: { ...settings, execution: { ...settings.execution, maxRetrievalRounds: 1 } } })
      const { revisionTaskId } = await h.container.getCurrentRuntime()!.createChapterRevisionService().startForChapterSequence({
        projectId, workspaceRootRef, chapterSequence: 1, heading, body, source: "manual" })
      await rpc("chapter.submitRevision", { revisionTaskId, mode: "direct", forced: true })
      await expect.poll(async () => (await task()).canContinue, { timeout: 15000 }).toBe(true)
      const stopped = await task()
      expect(stopped).toMatchObject({ error: expect.stringContaining("模拟审核"), progress: { completed: 5, phase: "graph_governance_review" } })
      expect(publish).not.toHaveBeenCalled()
      const id = stopped.graphSyncTaskId!
      const file = join(h.applicationDataRoot, "projects", projectId, "project.sqlite")
      await h.container.getCurrentRuntime()!.close()
      const db = new Database(file)
      try {
        // Reproduce the old checkpoint: a completed read without an artifact and an already high attempt number.
        db.prepare("UPDATE phase_runs SET attempt=32 WHERE task_id=? AND phase='graph_governance_review' AND status='completed'").run(id)
        db.prepare("UPDATE phase_runs SET status='superseded' WHERE task_id=? AND phase='graph_governance_review' AND status='failed'").run(id)
        if (checkpoint === "unexecuted probe") {
          // v202 could persist the accepted tool call, then stop before dispatch.
          // Keep the previous execution for audit, but on a superseded run.
          db.prepare(`UPDATE phase_runs SET status='superseded', attempt=31
            WHERE task_id=? AND phase='graph_governance_review' AND attempt=32`).run(id)
          db.prepare(`INSERT INTO phase_runs (id,project_id,task_id,context_id,phase,attempt,status,request_json,result_json,usage_json,started_at,finished_at)
            SELECT ?,project_id,task_id,context_id,phase,32,'completed',request_json,
              json_set(result_json,'$.requestedReads[0].requestId',?),usage_json,started_at+1,finished_at+1 FROM phase_runs
            WHERE task_id=? AND phase='graph_governance_review' AND attempt=31`).run(randomUUID(), randomUUID(), id)
        }
        if (invalidGraph) {
          db.prepare(`UPDATE phase_runs SET result_json=json_set(result_json,'$.artifact.archiveOutletRefs',json_array('node:旧站台'))
            WHERE task_id=? AND phase='graph_governance'`).run(id)
        }
        if (rewound) {
          db.prepare(`UPDATE phase_runs SET result_json=json_set(result_json,'$.artifact.sceneSpacetimeBindings',json(?))
            WHERE task_id=? AND phase='graph_spacetime_settlement'`).run(JSON.stringify(broken), id)
        }
      } finally { db.close() }
      expect(await task()).toMatchObject({ canContinue: true, progress: { completed: 5, phase: "graph_governance_review" } })
      const metrics = await h.container.getCurrentRuntime()!.readRuntimeMetrics(id, Date.now())
      expect(metrics.metrics.find(item => item.metricId === "retrieval_rounds")?.current)
        .toBe(checkpoint === "unexecuted probe" ? 0 : 1)
      resumed = true
      const restart = phases.length
      await rpc("chapter.graphRevision.retry", { revisionTaskId, mode: "continue" })
      await expect.poll(async () => (await task()).canContinue || (await task()).status === "completed", { timeout: 15000 }).toBe(true)
      expect(await task()).toMatchObject({ graphSyncTaskId: id, status: "completed", progress: { completed: 8, total: 8 } })
      expect(phases[restart]).toBe(invalidGraph ? "graph_governance" : rewound ? "graph_spacetime_settlement" : "graph_governance_review")
      expect(phases.filter(p => p === "settings_extraction")).toHaveLength(1)
      expect(phases.filter(p => p === "work_style_revision")).toHaveLength(1)
      expect(errors.filter(receipt => receipt.includes("evidence_748"))).toHaveLength(2)
      expect(errors.join("\n")).toContain("frontier settlement must contain every approved reference exactly once")
      expect(phases.filter(phase => phase === "frontier_settlement")).toHaveLength(3)
      expect(errors.join("\n")).toContain("Narrative scene 2 must cover source units")
      expect(errors.join("\n")).toContain("already_executed")
      expect(errors.join("\n")).toContain("system:retrieval-gap")
      expect(errors.join("\n")).toContain("assess every application-executed verification probe")
      expect(reviewInputs.at(-1)).toContain("local:station")
      expect(coverage.map(indexes => indexes.length)).toEqual(coverage.map(() => units.length))
      for (const indexes of coverage) expect(indexes).toEqual(units)
      expect(publish).toHaveBeenCalledOnce()
      const chapters = await rpc<{ publishPath: string }[]>("chapter.list")
      expect(chapters).toHaveLength(1)
      expect(readFileSync(join(workspaceRootRef, chapters[0]!.publishPath), "utf8")).toBe(manuscript)
      const stored = new Database(file, { readonly: true })
      try {
        const probes = stored.prepare(`SELECT r.status, p.payload_json FROM verification_probe_executions p
          JOIN phase_runs r ON p.phase_run_id=r.id WHERE p.task_id=?`).all(id) as { status: string; payload_json: string }[]
        expect(probes).toHaveLength(checkpoint === "valid" ? 1 : 2)
        const live = probes.filter(p => p.status === "completed")
        expect(live).toHaveLength(1)
        expect(JSON.parse(live[0]!.payload_json).execution).toMatchObject({ probeIndex: 0, returnedProposalRefs: ["local:station"] })
        expect(stored.prepare("SELECT count(*) n FROM settlement_records WHERE scope_id=(SELECT scope_id FROM tasks WHERE id=?)").get(id)).toEqual({ n: 221 })
        expect(stored.prepare("SELECT count(*) n FROM graph_revisions WHERE scope_id=(SELECT scope_id FROM tasks WHERE id=?)").get(id)).toEqual({ n: 1 })
      } finally { stored.close() }
    } finally {
      publish.mockRestore()
      await h.container.close()
      await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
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
      const waitForConflict = async () => {
        // Submission acknowledges preparation before the background job has
        // finished. Wait for that job, then inspect this revision, not row 0.
        expect(await harness.container.getCurrentRuntime()!.waitForActiveRevisionJobs({ timeoutMs: 15000 })).toBe(true)
        const task = (await call<GraphRevisionTask[]>("chapter.graphRevision.list"))
          .find(item => item.revisionTaskId === revision.revisionTaskId)
        expect(task).toMatchObject({ canRetry: true, error: expect.stringContaining("conflicts with an existing file") })
        return task
      }
      await call("chapter.submitRevision", { ...revision, mode: "direct", forced: true })
      await waitForConflict()
      const committed = await call<{ sourceId: string }>("chapter.read", { chapterId: chapter.chapterId })
      expect(committed.sourceId).toBe(original.sourceId)
      await expect(call("chapter.graphRevision.retry", revision)).rejects.toThrow("conflicts with an existing file")
      const stopped = await waitForConflict()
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
