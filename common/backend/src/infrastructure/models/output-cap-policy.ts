/**
 * The output ceiling is the one request field a provider can refuse outright or silently stop at.
 * Both cases need a different number than the configured one: a refused ceiling must come down to
 * what the provider allows, and a reply cut off at the ceiling needs room for the rest of it.
 */

/** Room for the provider counting the same input higher than the local estimate does. */
const CONTEXT_SAFETY_TOKENS = 4_096
/** Below this the answer is no longer a reply; stop adjusting instead of shrinking further. */
const MINIMUM_OUTPUT_TOKENS = 1_024
const PLAUSIBLE_LIMIT = /^(?:[1-9]\d{2,6})$/u

/** Provider wording for "your max_tokens is above what this model produces". */
const OUTPUT_CEILING_FIELD = /(?:max_tokens|max_completion_tokens|max_output_tokens|maxTokens)/iu
const OUTPUT_CEILING_FAULT = /(?:too large|exceed|above|greater than|at most|maximum|invalid|out of range|less than or equal|must be)/iu
/** Input overflow is a context problem, not an output-ceiling problem; it must not shrink the output cap. */
const INPUT_OVERFLOW = /(?:context_length_exceeded|context (?:length|window)|prompt (?:is )?too long|input (?:length|is too long|token count)|too many tokens|token limit exceeded|上下文(?:长度|窗口)?(?:超限|过长|超出|超过))/iu
const REPORTED_LIMITS = [
  /(?:at most|no more than|up to|less than or equal to|<=|≤)\s*(?:is\s*)?(\d{2,7})/iu,
  /maximum(?: allowed)?(?: number of)?(?: output| completion)?(?: tokens)?[^0-9]{0,40}(\d{2,7})/iu,
  /(?:>|->|=>)\s*(\d{2,7})/u,
  /(\d{2,7})\s*(?:completion|output)\s*tokens?/iu,
] as const

function namesOutputCeiling(message: string | undefined): message is string {
  return message !== undefined && OUTPUT_CEILING_FIELD.test(message) && OUTPUT_CEILING_FAULT.test(message) && !INPUT_OVERFLOW.test(message)
}

/** The provider's own output ceiling when its refusal names one. */
export function outputLimitFromError(message: string | undefined): number | undefined {
  if (!namesOutputCeiling(message)) return undefined
  for (const pattern of REPORTED_LIMITS) {
    const limit = pattern.exec(message)?.[1]
    if (limit !== undefined && PLAUSIBLE_LIMIT.test(limit)) return Number(limit)
  }
  return undefined
}

export function isOutputCeilingRejection(message: string | undefined): boolean {
  return namesOutputCeiling(message)
}

/**
 * A refused ceiling retries once at the provider's own number. Without a reported number, halve it:
 * providers publish round ceilings, so repeated halving lands on or below one in a few attempts.
 */
export function downgradedOutputCap(current: number, message: string | undefined): number | undefined {
  if (!namesOutputCeiling(message)) return undefined
  const reported = outputLimitFromError(message)
  if (reported !== undefined) return reported < current ? reported : undefined
  const next = Math.floor(current / 2)
  return next >= MINIMUM_OUTPUT_TOKENS ? next : undefined
}

/**
 * A cut-off reply shows how much it actually produced; the continuation needs at least that much
 * again, and never less than the ceiling already granted. The context window bounds the answer.
 */
export function nextOutputCap(input: Readonly<{
  current: number
  observedOutput: number
  contextWindowTokens: number
  inputTokens: number
}>): number {
  const { current, observedOutput, contextWindowTokens, inputTokens } = input
  const ceiling = contextWindowTokens > 0
    ? Math.max(MINIMUM_OUTPUT_TOKENS, contextWindowTokens - Math.max(0, inputTokens) - CONTEXT_SAFETY_TOKENS)
    : Number.MAX_SAFE_INTEGER
  const wanted = Math.max(current * 2, observedOutput * 2, current + 1)
  return Math.min(wanted, Math.max(current, ceiling))
}
