import { CHAPTER_INGESTION_STAGES, type GraphRevisionTask } from "@starseafolio/contracts"

export function graphRevisionProgress(
  runs: readonly { phase: string; status: string; attempt: number; awaitingReads?: boolean | number }[],
  completed: boolean,
  lightweight = false,
): GraphRevisionTask["progress"] {
  const latest = new Map<string, { phase: string; status: string; attempt: number }>()
  for (const run of runs) {
    if (run.status === "superseded") continue
    if ((latest.get(run.phase)?.attempt ?? 0) <= run.attempt) {
      // The exchange completed, not the stage. A later final submission replaces it.
      latest.set(run.phase, run.awaitingReads && run.status === "completed" ? { ...run, status: "pending" } : run)
    }
  }
  const phases = CHAPTER_INGESTION_STAGES.flatMap((stage) => {
    const stageRuns = stage.phases.flatMap((phase) => {
      const run = latest.get(phase)
      return run === undefined ? [] : [run]
    })
    if (stageRuns.length === 0) return []
    const active = stageRuns.find((run) => run.status === "running") ?? stageRuns.at(-1)
    if (active === undefined) return []
    return [{
      phase: stage.phase,
      status: stageRuns.some((run) => run.status === "running") ? "running" : active.status,
      attempt: Math.max(...stageRuns.map((run) => run.attempt)),
    }]
  })
  const routing = latest.size === 1 && latest.has("graph_governance")
  const total = completed ? phases.length : routing ? null : lightweight ? 2 : CHAPTER_INGESTION_STAGES.length
  const active = phases.find((run) => run.status === "running") ?? phases.at(-1)
  return {
    completed: phases.filter((run) => run.status === "completed").length,
    total,
    ...(active === undefined ? {} : { phase: active.phase }),
    phases,
  }
}
