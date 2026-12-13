import { describe, expect, it } from "vitest"

import { downgradedOutputCap, isOutputCeilingRejection, nextOutputCap, outputLimitFromError } from "../src/infrastructure/models/output-cap-policy.js"

describe("nextOutputCap", () => {
  it("doubles the ceiling so the rest of a cut-off reply has room", () => {
    expect(nextOutputCap({ current: 8_192, observedOutput: 8_192, contextWindowTokens: 300_000, inputTokens: 20_000 })).toBe(16_384)
  })

  it("follows what the reply actually produced when that is larger than the ceiling", () => {
    expect(nextOutputCap({ current: 4_096, observedOutput: 9_000, contextWindowTokens: 300_000, inputTokens: 1_000 })).toBe(18_000)
  })

  it("never shrinks the ceiling and stops growing at the context window", () => {
    expect(nextOutputCap({ current: 65_536, observedOutput: 0, contextWindowTokens: 70_000, inputTokens: 2_000 })).toBe(65_536)
    expect(nextOutputCap({ current: 32_768, observedOutput: 32_768, contextWindowTokens: 200_000, inputTokens: 10_000 })).toBe(65_536)
  })
})

describe("outputLimitFromError", () => {
  it("reads the ceiling a provider names in its refusal", () => {
    expect(outputLimitFromError("max_tokens is too large: 65536. This model supports at most 8192 completion tokens, whereas you provided 65536.")).toBe(8_192)
    expect(outputLimitFromError("max_tokens: 65536 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5")).toBe(64_000)
    expect(outputLimitFromError("The max_completion_tokens parameter must be less than or equal to 16384")).toBe(16_384)
  })

  it("does not mistake an input overflow for an output ceiling", () => {
    const overflow = "This model's maximum context length is 65536 tokens. However, you requested 70000 tokens (60000 in the messages, 10000 in the completion)."
    expect(outputLimitFromError(overflow)).toBeUndefined()
    expect(isOutputCeilingRejection(overflow)).toBe(false)
    expect(isOutputCeilingRejection("Your input exceeds the context window of this model")).toBe(false)
  })

  it("recognises a refusal that names no number", () => {
    expect(isOutputCeilingRejection("max_tokens must be less than max_model_len")).toBe(true)
    expect(outputLimitFromError("max_tokens must be less than max_model_len")).toBeUndefined()
    expect(isOutputCeilingRejection("rate limit reached for requests")).toBe(false)
  })
})

describe("downgradedOutputCap", () => {
  it("uses the provider's own ceiling when it is below the requested one", () => {
    expect(downgradedOutputCap(65_536, "max_tokens is too large: 65536. This model supports at most 8192 completion tokens.")).toBe(8_192)
  })

  it("halves until it reaches a published round ceiling", () => {
    expect(downgradedOutputCap(65_536, "max_tokens must be less than max_model_len")).toBe(32_768)
    expect(downgradedOutputCap(8_192, "max_tokens must be less than max_model_len")).toBe(4_096)
  })

  it("stops instead of shrinking a reply away", () => {
    expect(downgradedOutputCap(1_024, "max_tokens must be less than max_model_len")).toBeUndefined()
    expect(downgradedOutputCap(8_192, "max_tokens is too large: 65536. This model supports at most 8192 completion tokens.")).toBeUndefined()
  })
})
