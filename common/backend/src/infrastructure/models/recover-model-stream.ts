import { setTimeout as delay } from "node:timers/promises"
import { isRetryableAssistantError, type AssistantMessageEvent, type AssistantMessageEventStream, type SimpleStreamOptions } from "@earendil-works/pi-ai"
import { modelHttpFailure, modelRetryDelay, permanentModelError, retryableHttp, transientModelError, type ModelHttpFailure } from "./model-request-retry.js"
import { isOutputCeilingRejection } from "./output-cap-policy.js"

/** Mutable budget shared by one logical model response, including output-cap fallbacks. */
export type ModelStreamRetryBudget = {
  used: number
}

function terminalError(event: Extract<AssistantMessageEvent, { type: "error" }>): AssistantMessageEvent {
  // Provider adapters reuse their live partial output in the final error object. Never expose or
  // persist that unfinished text/thinking/tool-call set after the final attempt; keep the reason,
  // usage and provider metadata so the author still sees an actionable failure.
  return { ...event, error: { ...event.error, content: [] } }
}

/** Own retries at the model request boundary. Pi commits an assistant on start and executes
 * tools after done, so expose only one start and one terminal event to the agent. */
export async function* recoverModelStream(
  request: (options: SimpleStreamOptions) => AssistantMessageEventStream,
  options: SimpleStreamOptions,
  retryBudget: ModelStreamRetryBudget = { used: 0 },
): AsyncGenerator<AssistantMessageEvent> {
  const { signal, onRetry, maxRetries = 0, fetch = globalThis.fetch } = options
  const configuredRetries = Math.max(0, maxRetries)
  let started = false
  retry: for (;;) {
    signal?.throwIfAborted()
    let http: ModelHttpFailure | undefined
    let connecting = false
    const source = request({
      ...options,
      maxRetries: 0,
      fetch: async (input, init) => {
        connecting = true
        const response = await fetch(input, init)
        connecting = false
        if (!response.ok) http = await modelHttpFailure(response)
        return response
      },
    })

    for await (const event of source) {
      if (event.type === "start") {
        if (started) continue
        started = true
      }

      if (event.type !== "error") {
        yield event
        continue
      }
      const message = event.error.errorMessage ?? ""
      const retryable = configuredRetries > 0 && !signal?.aborted && event.error.stopReason !== "aborted"
        && !isOutputCeilingRejection(message) && !permanentModelError(message) && !http?.permanent
        && (http ? retryableHttp(http.status, http.headers)
          : connecting || isRetryableAssistantError(event.error) || transientModelError(message))
      if (!retryable || retryBudget.used >= configuredRetries) {
        if (retryable) onRetry?.({ phase: "exhausted", retryCount: configuredRetries, maxRetries: configuredRetries })
        yield terminalError(event)
        return
      }
      const retryCount = ++retryBudget.used
      const ms = modelRetryDelay(retryCount, http?.headers)
      onRetry?.({ phase: "waiting", retryCount, maxRetries: configuredRetries, retryAtMs: Date.now() + ms })
      await delay(ms, undefined, { signal })
      signal?.throwIfAborted()
      onRetry?.({ phase: "requesting", retryCount, maxRetries: configuredRetries })
      continue retry
    }
    return
  }
}
