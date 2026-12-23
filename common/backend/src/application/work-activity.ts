/** Per backend, not per WebView or HTTP connection. Only transitions between idle and busy reach the host. */
export class WorkActivity {
  private running = 0
  private pending = 0

  public constructor(private readonly changed?: (busy: boolean) => void) {}

  public get hasTasks(): boolean { return this.pending > 0 }

  // Host notifications are best-effort. Their failure must not strand a lease or reject a completed job.
  private notify(busy: boolean): void {
    try { this.changed?.(busy) } catch { console.warn("Cannot notify host about creative work activity") }
  }

  public begin() {
    let active = true
    let finished = false
    this.pending++
    if (++this.running === 1) this.notify(true)
    const pause = () => {
      if (!active) return
      active = false
      if (--this.running === 0) this.notify(false)
    }
    return {
      pause,
      resume: () => {
        if (active || finished) return
        active = true
        if (++this.running === 1) this.notify(true)
      },
      finish: () => {
        if (finished) return
        finished = true
        this.pending--
        pause()
      },
    }
  }

  /** Observe the real completion even if the caller only waits for preparation or a task handle. */
  public track<T>(execution: Promise<T>): Promise<T> {
    const { finish } = this.begin()
    void execution.then(finish, finish)
    return execution
  }
}
