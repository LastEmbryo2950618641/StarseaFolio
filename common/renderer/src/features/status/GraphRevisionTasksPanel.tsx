import { startTransition, useEffect, useRef, useState } from "react"
import { AlertCircle, Check, CheckCircle2, Circle, Loader2, Play, RefreshCw, RotateCcw, X } from "lucide-react"
import { CHAPTER_INGESTION_STAGES, type ChapterReviewRevisionPayload, type GraphRevisionTask, type ResettableRuntimeMetricId } from "@starseafolio/contracts"
import { invokeBackend, type OpenProject, type PhaseRunSnapshot, type TaskSnapshot } from "../../api/client.js"
import { ExpandableErrorAlert } from "../../components/ExpandableErrorAlert.js"
import { UiTooltip } from "../../components/UiTooltip.js"
import { GraphReferenceRepairLimitDialog } from "./GraphReferenceRepairLimitDialog.js"
import { isGraphReferenceRepairExhaustedError } from "./graph-reference-repair.js"
import { PhaseIoDetails, PhaseIoPending } from "./phase-io-details.js"
import { RuntimeMonitor } from "./TaskCheckpointPrototype.js"

const statuses: Record<string, string> = {
  pending: "待入库", running: "入库中", completed: "已完成", failed: "待重试",
  cancelled: "已取消", interrupted: "已中断", retired: "已撤销",
}
const activityLabels = { waiting: "等待模型响应", thinking: "模型思考中", responding: "正在接收结果", repairing: "正在修正输出" }

function elapsedText(startedAtMs: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
  return seconds < 60 ? `${String(seconds)} 秒` : `${String(Math.floor(seconds / 60))} 分 ${String(seconds % 60)} 秒`
}

function taskSnapshotEqual(
  left: TaskSnapshot | undefined,
  right: TaskSnapshot,
): boolean {
  if (left === undefined) return false
  return left.handle?.taskId === right.handle?.taskId
    && left.status === right.status
    && left.lastPhase === right.lastPhase
    && left.error?.message === right.error?.message
    && (left.phaseRuns?.length ?? 0) === (right.phaseRuns?.length ?? 0)
    && (left.phaseRuns?.at(-1)?.finishedAtMs ?? left.phaseRuns?.at(-1)?.startedAtMs)
      === (right.phaseRuns?.at(-1)?.finishedAtMs ?? right.phaseRuns?.at(-1)?.startedAtMs)
}

function graphRevisionActivityEqual(
  left: GraphRevisionTask["activity"],
  right: GraphRevisionTask["activity"],
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.phase === right.phase
    && left.stage === right.stage
    && left.attempt === right.attempt
    && left.startedAtMs === right.startedAtMs
    && left.lastActivityAtMs === right.lastActivityAtMs
    && left.reasoningCharacters === right.reasoningCharacters
    && left.contentCharacters === right.contentCharacters
}

function graphRevisionTasksEqual(
  left: readonly GraphRevisionTask[],
  right: readonly GraphRevisionTask[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return false
    if (
      a.revisionTaskId !== b.revisionTaskId
      || a.status !== b.status
      || a.updatedAtMs !== b.updatedAtMs
      || a.graphSyncTaskId !== b.graphSyncTaskId
      || a.error !== b.error
      || a.canCancel !== b.canCancel
      || a.canRetry !== b.canRetry
      || a.canContinue !== b.canContinue
      || a.blocksTurn !== b.blocksTurn
      || a.heading !== b.heading
      || (a.progress !== b.progress && JSON.stringify(a.progress) !== JSON.stringify(b.progress))
      || !graphRevisionActivityEqual(a.activity, b.activity)
    ) {
      return false
    }
  }
  return true
}
const ingestionStagesByPhase = new Map<string, (typeof CHAPTER_INGESTION_STAGES)[number]>(
  CHAPTER_INGESTION_STAGES.map((stage) => [stage.phase, stage]),
)

const phaseLabels: Record<string, string> = {
  interpret: "理解章节修订", rule_assembly: "装配规则", source_retrieval: "检索资料",
  emergence_planning: "规划内容", emergence_review: "审查内容",
  graph_capacity_rewrite: "重构局部结构", graph_spacetime_settlement: "结算时空与历史",
  graph_retrieval_design: "更新查询索引", settlement_review: "审核结算",
  ...Object.fromEntries(CHAPTER_INGESTION_STAGES.map(({ phase, label }) => [phase, label])),
}

function selectStageRun(stagePhase: string, runs: readonly PhaseRunSnapshot[] | undefined): PhaseRunSnapshot | undefined {
  const names = new Set<string>(ingestionStagesByPhase.get(stagePhase)?.phases ?? [stagePhase])
  const matched = (runs ?? []).filter((run) => names.has(run.phase))
  const own = [...matched].reverse().find((run) => run.phase === stagePhase && run.result !== undefined)
  if (own !== undefined) return own
  return [...matched].reverse().find((run) => run.result !== undefined) ?? matched.at(-1)
}

type PhaseVisualKind = "done" | "failed" | "running" | "idle"

function phaseVisual(status: string): { kind: PhaseVisualKind; css: string } {
  if (status === "completed") return { kind: "done", css: "done" }
  if (status === "failed" || status === "cancelled") return { kind: "failed", css: "failed" }
  if (status === "running") return { kind: "running", css: "current" }
  return { kind: "idle", css: "" }
}

function PhaseStatusIcon({ state }: { state: PhaseVisualKind }): React.JSX.Element {
  if (state === "done") return <Check size={13} />
  if (state === "failed") return <AlertCircle size={13} aria-label="失败" />
  if (state === "running") return <span className="phase-spinner" aria-hidden="true" />
  return <Circle size={10} />
}

export function StageRecordPanel({
  task,
  monitorTask,
  onResetMetrics,
}: {
  task: GraphRevisionTask
  monitorTask: TaskSnapshot | undefined
  onResetMetrics?: ((metricIds: readonly ResettableRuntimeMetricId[]) => Promise<void>) | undefined
}): React.JSX.Element {
  const syncTaskId = task.graphSyncTaskId
  const monitorIsSyncTask = syncTaskId !== undefined && monitorTask?.handle?.taskId === syncTaskId
  const [loadedTask, setLoadedTask] = useState<TaskSnapshot>()
  useEffect(() => {
    if (syncTaskId === undefined || monitorIsSyncTask) {
      setLoadedTask(undefined)
      return
    }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const next = await invokeBackend<TaskSnapshot>("turn.status", { taskId: syncTaskId })
        if (disposed) return
        setLoadedTask((previous) => taskSnapshotEqual(previous, next) ? previous : next)
        if (task.status !== "running" && task.status !== "pending") return
        if (!["running", "waiting_for_read", "waiting_for_model", "committing"].includes(next.status)) return
        timer = setTimeout(() => { void poll() }, 1500)
      } catch {
        if (!disposed) setLoadedTask(undefined)
      }
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [syncTaskId, monitorIsSyncTask, task.status])
  const detailTask = syncTaskId === undefined || monitorIsSyncTask ? monitorTask : loadedTask
  const { progress } = task
  return <div className="graph-revision-stage-record" data-testid="graph-revision-stage-record">
    <RuntimeMonitor task={detailTask} onResetMetrics={onResetMetrics} />
    <div className="phase-list">
      {progress.phases.map((phase) => {
        const visual = phaseVisual(phase.status)
        const latest = selectStageRun(phase.phase, detailTask?.phaseRuns)
        const label = phaseLabels[phase.phase] ?? phase.phase
        return <details className={`phase-detail ${visual.css}`} key={phase.phase}>
          <summary className={`phase-row ${visual.css}`}>
            <span className="phase-icon" aria-hidden="true"><PhaseStatusIcon state={visual.kind} /></span>
            <span className="phase-row-copy">
              <strong>{label}</strong>
            </span>
          </summary>
          {latest?.result === undefined
            ? <PhaseIoPending latestStatus={latest?.status ?? phase.status} visualKind={visual.kind} />
            : <PhaseIoDetails result={latest.result} />}
        </details>
      })}
    </div>
  </div>
}

export function GraphRevisionTasksPanel({ project, model, monitorTask, onResetMetrics, onChanged }: {
  project: OpenProject | undefined
  model?: ChapterReviewRevisionPayload["model"]
  monitorTask?: TaskSnapshot | undefined
  onResetMetrics?: ((metricIds: readonly ResettableRuntimeMetricId[]) => Promise<void>) | undefined
  onChanged?: (() => Promise<void>) | undefined
}): React.JSX.Element {
  const [tasks, setTasks] = useState<readonly GraphRevisionTask[]>([])
  const [loading, setLoading] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const [paging, setPaging] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const more = useRef<() => void>(() => {})
  const [error, setError] = useState<string>()
  const [loadError, setLoadError] = useState<string>()
  const [pending, setPending] = useState<Record<string, string>>({})
  const [refresh, setRefresh] = useState(0)
  const [repairPrompt, setRepairPrompt] = useState<{
    task: GraphRevisionTask
    key: string
  }>()
  const generation = useRef(0)
  const operations = useRef(new Set<string>())
  const dismissedRepairKeys = useRef(new Set<string>())
  const previousBusyRef = useRef(false)
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  useEffect(() => {
    const current = ++generation.current
    setTasks([])
    setLoading(true)
    setError(undefined)
    setLoadError(undefined)
    previousBusyRef.current = false
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setHasMore(false)
    setPaging(false)
    setExpanded(new Set())
    let lastKnownBusy = false
    let initial = true
    let fetchingPage = false
    let visibleLimit = 0
    let rows: readonly GraphRevisionTask[] = []
    let tail: GraphRevisionTask | undefined
    const cursor = (task: GraphRevisionTask) => ({ revisionTaskId: task.revisionTaskId, updatedAtMs: task.updatedAtMs })
    const active = (task: GraphRevisionTask) => task.status === "running" || task.status === "pending"
    const readPage = async () => {
      if (!project || fetchingPage || disposed) return
      fetchingPage = true
      setPaging(true)
      try {
        const page = await invokeBackend<{ tasks: GraphRevisionTask[]; hasMore: boolean }>("chapter.graphRevision.list", {
          ...project, query: { kind: "page", ...(tail ? { before: cursor(tail) } : {}) },
        })
        if (disposed) return
        visibleLimit += 10
        const seen = new Set(rows.map(task => task.revisionTaskId))
        rows = [...rows, ...page.tasks.filter(task => !seen.has(task.revisionTaskId))]
        tail = rows.at(-1)
        initial = false
        setTasks(rows)
        setHasMore(page.hasMore)
        setLoadError(undefined)
      } finally {
        fetchingPage = false
        if (!disposed) setPaging(false)
      }
    }
    more.current = () => { void readPage().catch(cause => {
      if (!disposed) setLoadError(cause instanceof Error ? cause.message : String(cause))
    }) }
    const poll = async (): Promise<void> => {
      try {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          return
        }
        if (project === undefined) {
          if (!disposed && generation.current === current) setTasks([])
          lastKnownBusy = false
        } else {
          if (initial) await readPage()
          else {
            const updates = await invokeBackend<readonly GraphRevisionTask[]>("chapter.graphRevision.list", {
              ...project, query: { kind: "active", watch: rows.filter(active).map(task => task.revisionTaskId),
                ...(rows[0] ? { after: cursor(rows[0]) } : {}) },
            })
            if (disposed) return
            if (updates.length) {
              const merged = new Map(rows.map(task => [task.revisionTaskId, task]))
              for (const task of updates) merged.set(task.revisionTaskId, task)
              const sorted = [...merged.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs || (a.revisionTaskId < b.revisionTaskId ? 1 : a.revisionTaskId > b.revisionTaskId ? -1 : 0))
              if (sorted.length > visibleLimit) setHasMore(true)
              rows = sorted.slice(0, visibleLimit)
              tail = rows.at(-1)
            }
          }
          if (disposed) return
          const next = rows
          lastKnownBusy = next.some((task) => task.status === "running" || task.status === "pending")
          // When ingest finishes, refresh workspace so left progress leaves「章节入库中」.
          if (previousBusyRef.current && !lastKnownBusy) {
            void onChangedRef.current?.().catch(() => undefined)
          }
          previousBusyRef.current = lastKnownBusy
          if (!disposed && generation.current === current) {
            startTransition(() => {
              setTasks((previous) => graphRevisionTasksEqual(previous, next) ? previous : next)
              setLoadError(undefined)
            })
          }
        }
      } catch (cause) {
        if (!disposed) setLoadError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (!disposed) {
          setLoading(false)
          // Terminal-only lists can back off; active sync stays responsive.
          const hidden = typeof document !== "undefined" && document.visibilityState === "hidden"
          const delay = hidden ? 12_000 : lastKnownBusy ? 1_500 : 8_000
          timer = setTimeout(() => { void poll() }, delay)
        }
      }
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [project?.projectId, project?.workspaceRootRef, refresh])


  useEffect(() => {
    for (const task of tasks) {
      if (task.status !== "running") continue
      for (const key of [...dismissedRepairKeys.current]) {
        if (key.startsWith(`${task.revisionTaskId}:`)) dismissedRepairKeys.current.delete(key)
      }
      if (repairPrompt?.task.revisionTaskId === task.revisionTaskId) setRepairPrompt(undefined)
    }
    if (repairPrompt !== undefined) return
    const candidate = tasks.find((task) => (
      task.canContinue
      && isGraphReferenceRepairExhaustedError(task.error)
      && !dismissedRepairKeys.current.has(`${task.revisionTaskId}:${String(task.updatedAtMs)}`)
    ))
    if (candidate === undefined || candidate.error === undefined) return
    setRepairPrompt({
      task: candidate,
      key: `${candidate.revisionTaskId}:${String(candidate.updatedAtMs)}`,
    })
  }, [tasks, repairPrompt])

  const act = async (task: GraphRevisionTask, action: "cancel" | "rerun" | "continue"): Promise<void> => {
    if (project === undefined || operations.current.has(task.revisionTaskId)) return
    const current = generation.current
    operations.current.add(task.revisionTaskId)
    setPending((previous) => ({ ...previous, [task.revisionTaskId]: action }))
    setError(undefined)
    try {
      // Graph recovery is skill-owned: UI only enqueues .folio actions.
      await invokeBackend("folio.action.enqueue", {
        ...project,
        name: action === "cancel" ? "graph.cancel" : action === "rerun" ? "graph.rerun" : "graph.continue",
        input: { revisionTaskId: task.revisionTaskId },
        drain: true,
        ...(model === undefined ? {} : { model }),
      })
      if (generation.current !== current) return
      setRefresh((value) => value + 1)
      await onChanged?.()
    } catch (cause) {
      if (generation.current === current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      operations.current.delete(task.revisionTaskId)
      setPending((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => id !== task.revisionTaskId)))
    }
  }
  const dismissRepairPrompt = (): void => {
    if (repairPrompt === undefined) return
    dismissedRepairKeys.current.add(repairPrompt.key)
    setRepairPrompt(undefined)
  }

  return <>
  <section className="graph-revision-panel" aria-label="章节入库" data-testid="graph-revision-panel">
    <header className="graph-revision-heading">
      <strong>章节入库 <span>{tasks.length}</span></strong>
      <UiTooltip label="刷新任务"><button type="button" aria-label="刷新章节入库任务" onClick={() => { setRefresh((value) => value + 1) }}><RefreshCw size={15} /></button></UiTooltip>
    </header>
    {error === undefined ? null : <ExpandableErrorAlert message={error} className="graph-revision-error" title="章节入库错误" testId="graph-revision-action-error" />}
    {loadError === undefined ? null : <ExpandableErrorAlert message={loadError} className="graph-revision-error" title="章节入库读取错误" testId="graph-revision-load-error" />}
    {loading && tasks.length === 0 ? <p className="graph-revision-empty">正在读取任务…</p> : null}
    {!loading && tasks.length === 0 ? <p className="graph-revision-empty">{project === undefined ? "请先打开项目" : "暂无章节入库任务"}</p> : null}
    {tasks.map((task) => {
      const busy = pending[task.revisionTaskId]
      const { progress } = task
      const activity = task.status === "running" ? task.activity : undefined
      const current = progress.completed + Number(task.status === "running" && progress.phases.some((phase) => phase.status === "running"))
      return <article className="graph-revision-task" key={task.revisionTaskId} data-testid="graph-revision-task">
        <div className="graph-revision-title"><strong>{task.heading}</strong><span className={`graph-revision-status is-${task.status}`}>{statuses[task.status] ?? task.status}</span></div>
        <div className="graph-revision-progress" aria-live="polite">
          {task.status === "running" ? <Loader2 size={14} className="graph-revision-spinner" /> : task.status === "completed" ? <CheckCircle2 size={14} /> : null}
          <span>{task.status === "completed" ? "入库完成" : phaseLabels[progress.phase ?? ""] ?? "等待章节入库"}…（{current}/{progress.total ?? "待定"}）</span>
        </div>
        {progress.total !== null && progress.total > 0 ? <progress aria-label={`${task.heading}同步进度`} max={progress.total} value={current} /> : null}
        {activity === undefined ? null : <div className="graph-revision-activity" role="status">
          <span>{activityLabels[activity.stage]} · 第 {activity.attempt} 次请求</span>
          <span>本阶段已用 {elapsedText(activity.startedAtMs)} · {activity.reasoningCharacters + activity.contentCharacters === 0 ? `等待数据 ${elapsedText(activity.lastActivityAtMs)}` : `最近响应 ${elapsedText(activity.lastActivityAtMs)}前`}</span>
          {activity.reasoningCharacters + activity.contentCharacters === 0 ? null : <span>已接收思考 {activity.reasoningCharacters.toLocaleString("zh-CN")} 字符 · 结果 {activity.contentCharacters.toLocaleString("zh-CN")} 字符</span>}
        </div>}
        {task.blocksTurn ? <p className="graph-revision-blocker">章节入库尚未完成，暂不能开始新推演</p> : null}
        {task.error === undefined ? null : <ExpandableErrorAlert message={task.error} className="graph-revision-error" title="章节入库任务错误" testId={`graph-revision-task-error-${task.revisionTaskId}`} />}
        {progress.phases.length > 0 ? <details className="graph-revision-stages" onToggle={event => {
          const open = event.currentTarget.open
          setExpanded(previous => {
            const next = new Set(previous)
            if (open) next.add(task.revisionTaskId)
            else next.delete(task.revisionTaskId)
            return next
          })
        }}>
          <summary>阶段记录</summary>
          {expanded.has(task.revisionTaskId) && <StageRecordPanel task={task} monitorTask={monitorTask} onResetMetrics={onResetMetrics} />}
        </details> : null}
        <footer><time dateTime={new Date(task.updatedAtMs).toISOString()}>{new Date(task.updatedAtMs).toLocaleString("zh-CN", { hour12: false })}</time><div>
          <button type="button" disabled={!task.canCancel || busy !== undefined} onClick={() => { void act(task, "cancel") }}><X size={12} aria-hidden="true" />{busy === "cancel" ? "取消中" : "取消"}</button>
          <button type="button" disabled={!task.canRetry || busy !== undefined} onClick={() => { void act(task, "rerun") }}><RotateCcw size={12} aria-hidden="true" />{busy === "rerun" ? "提交中" : "重跑"}</button>
          <button
            type="button"
            disabled={!task.canContinue || task.status === "running" || busy !== undefined}
            onClick={() => { void act(task, "continue") }}
          >
            <Play size={12} aria-hidden="true" />{busy === "continue" ? "提交中" : "继续"}
          </button>
        </div></footer>
      </article>
    })}
    {hasMore && <button type="button" className="graph-revision-more" disabled={paging} onClick={() => more.current()}>
      <RefreshCw size={14} />{paging ? "正在加载…" : "加载更早的 10 条"}
    </button>}
  </section>
  {repairPrompt === undefined ? null : <GraphReferenceRepairLimitDialog
    heading={repairPrompt.task.heading}
    error={repairPrompt.task.error ?? ""}
    onDismiss={dismissRepairPrompt}
    onContinue={() => {
      const task = repairPrompt.task
      dismissRepairPrompt()
      void act(task, "continue")
    }}
  />}
  </>
}
