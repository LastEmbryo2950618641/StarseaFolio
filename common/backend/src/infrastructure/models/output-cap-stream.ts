import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "@earendil-works/pi-ai"

import { errorDetails, runtimeLog } from "../diagnostics/index.js"
import { downgradedOutputCap } from "./output-cap-policy.js"

/** 65536 → 32768 → 16384 → 8192 covers every published round ceiling without an unbounded retry loop. */
const MAX_DOWNGRADES = 3
/** A refusal is about the model, not the conversation: remember it so later turns start under it. */
const acceptedCeilings = new Map<string, number>()

/**
 * Retry a request a provider refused for its output ceiling before the agent ever sees the error.
 * Only a refusal that arrives before any streamed content is retried: the provider rejected the
 * request, so no partial answer exists to duplicate or to lose.
 */
export function streamWithinOutputCeiling(
  request: (maxTokens: number) => AssistantMessageEventStream,
  initialMaxTokens: number,
  signal?: AbortSignal,
  ceilingKey?: string,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream()
  void (async () => {
    const known = ceilingKey === undefined ? undefined : acceptedCeilings.get(ceilingKey)
    let maxTokens = known !== undefined && known < initialMaxTokens ? known : initialMaxTokens
    let downgrades = 0
    downgrade: while (true) {
      let forwarded = false
      const inner = request(maxTokens)
      for await (const event of inner) {
        if (event.type !== "error") {
          forwarded = true
          out.push(event)
          if (event.type === "done") {
            // A successful short request says nothing about the provider's upper bound.
            if (ceilingKey !== undefined && downgrades > 0) acceptedCeilings.set(ceilingKey, maxTokens)
            out.end(event.message)
            return
          }
          continue
        }
        const next = forwarded || signal?.aborted ? undefined : downgradedOutputCap(maxTokens, event.error.errorMessage)
        if (next === undefined || downgrades >= MAX_DOWNGRADES) {
          out.push(event)
          out.end(event.error)
          return
        }
        maxTokens = next
        downgrades += 1
        continue downgrade
      }
      // The provider closed the stream without a terminal event; forward whatever it settled on.
      out.end(await inner.result())
      return
    }
  })().catch((error: unknown) => {
    runtimeLog("warn", "pi-author-model", "output_ceiling_stream.failed", { error: errorDetails(error) })
    out.end()
  })
  return out
}
