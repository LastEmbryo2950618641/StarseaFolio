import type { PhaseResultEnvelope } from "@starseafolio/contracts"

import type { TurnRetrievalGap } from "./ports/index.js"

/** A completed request_read is only an intent. Count a batch once, including
 * zero-hit queries, when an actual execution is present in the ledger. */
export function isExecutedReadBatch(result: unknown, executed: ReadonlySet<string>): boolean {
  return typeof result === "object" && result !== null && "outcome" in result && result.outcome === "request_read"
    && "requestedReads" in result && Array.isArray(result.requestedReads)
    && result.requestedReads.some((read: unknown) => typeof read === "object" && read !== null
      && "requestId" in read && typeof read.requestId === "string" && executed.has(read.requestId))
}

export function createRetrievalGaps(
  requests: PhaseResultEnvelope["requestedReads"],
): TurnRetrievalGap[] {
  return requests.map((request) => ({
    typeId: "system:retrieval-gap",
    requestId: request.requestId,
    expectedEvidence: request.expectedEvidence,
    reason: request.reason,
    query: request.query,
  }))
}

export function mergeRetrievalGaps(
  ...groups: readonly (readonly TurnRetrievalGap[])[]
): TurnRetrievalGap[] {
  return [...new Map(groups.flat().map((gap) => [gap.requestId, gap])).values()]
}
