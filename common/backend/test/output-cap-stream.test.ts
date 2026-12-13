import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"

import { streamWithinOutputCeiling } from "../src/infrastructure/models/output-cap-stream.js"

const refusal = (errorMessage: string) => {
  const stream = createAssistantMessageEventStream()
  const error = fauxAssistantMessage("", { stopReason: "error", errorMessage })
  stream.push({ type: "error", reason: "error", error })
  stream.end(error)
  return stream
}

const answer = (text: string, stopReason: "stop" | "length" = "stop") => {
  const stream = createAssistantMessageEventStream()
  const message = fauxAssistantMessage(fauxText(text), { stopReason })
  stream.push({ type: "done", reason: stopReason, message })
  stream.end(message)
  return stream
}

const ceilingRefusal = "max_tokens is too large: 65536. This model supports at most 8192 completion tokens, whereas you provided 65536."

describe("streamWithinOutputCeiling", () => {
  it("retries a refused ceiling at the number the provider allows", async () => {
    const sent: number[] = []
    const stream = streamWithinOutputCeiling(maxTokens => {
      sent.push(maxTokens)
      return maxTokens > 8_192 ? refusal(ceilingRefusal) : answer("站台的灯亮了。")
    }, 65_536)
    const result = await stream.result()
    expect(sent).toEqual([65_536, 8_192])
    expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "站台的灯亮了。" }] })
  })

  it("halves a refusal that names no ceiling, then gives up with the provider's message", async () => {
    const sent: number[] = []
    const stream = streamWithinOutputCeiling(maxTokens => {
      sent.push(maxTokens)
      return refusal("max_tokens must be less than max_model_len")
    }, 65_536)
    const result = await stream.result()
    expect(sent).toEqual([65_536, 32_768, 16_384, 8_192])
    expect(result).toMatchObject({ stopReason: "error", errorMessage: "max_tokens must be less than max_model_len" })
  })

  it("starts a later request under the ceiling the provider already refused", async () => {
    const sent: number[] = []
    const ceilingKey = `memo-${Math.random()}`
    const turn = async () => (await streamWithinOutputCeiling(maxTokens => {
      sent.push(maxTokens)
      return maxTokens > 8_192 ? refusal(ceilingRefusal) : answer("站台的灯亮了。")
    }, 65_536, undefined, ceilingKey).result()).stopReason
    expect(await turn()).toBe("stop")
    expect(await turn()).toBe("stop")
    expect(sent).toEqual([65_536, 8_192, 8_192])
  })

  it("does not replay a request that already streamed content", async () => {
    const sent: number[] = []
    const stream = streamWithinOutputCeiling(maxTokens => {
      sent.push(maxTokens)
      const failed = createAssistantMessageEventStream()
      const partial = fauxAssistantMessage(fauxText("灯声刚刚落下，"), { stopReason: "length" })
      const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: ceilingRefusal })
      failed.push({ type: "start", partial })
      failed.push({ type: "text_delta", contentIndex: 0, delta: "灯声刚刚落下，", partial })
      failed.push({ type: "error", reason: "error", error })
      failed.end(error)
      return failed
    }, 65_536)
    const result = await stream.result()
    expect(sent).toEqual([65_536])
    expect(result).toMatchObject({ stopReason: "error" })
  })
})
