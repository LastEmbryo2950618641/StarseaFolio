/** In-flight synopsis.conversation.send cancellation flags (per project). */
const controllers = new Map<string, AbortController>()

export function clearSynopsisSendCancellation(projectId: string): void {
  controllers.delete(projectId)
}

export function synopsisSendSignal(projectId: string): AbortSignal {
  return controllerFor(projectId).signal
}

function controllerFor(projectId: string): AbortController {
  let controller = controllers.get(projectId)
  if (!controller) { controller = new AbortController(); controllers.set(projectId, controller) }
  return controller
}

export function markSynopsisSendCancelled(projectId: string): void {
  controllerFor(projectId).abort(new SynopsisSendCancelledError())
}

export function isSynopsisSendCancelled(projectId: string): boolean {
  return controllers.get(projectId)?.signal.aborted === true
}

export class SynopsisSendCancelledError extends Error {
  public constructor() {
    super("Synopsis conversation send cancelled by user")
    this.name = "SynopsisSendCancelledError"
  }
}
