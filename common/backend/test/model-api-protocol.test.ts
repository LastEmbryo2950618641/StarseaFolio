import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Agent } from "@earendil-works/pi-agent-core"
import { defaultDeepSeekRuntimeConfig, type DeepSeekRuntimeConfig } from "@starseafolio/config"
import { modelApiProtocolSchema } from "@starseafolio/contracts"
import { describe, expect, it, vi } from "vitest"
import { bindPiAuthorModel } from "../src/infrastructure/models/pi-author-model.js"

describe("modelApiProtocolSchema", () => {
  it("accepts legacy OpenAI values and anthropic_messages", () => {
    expect(modelApiProtocolSchema.parse("openai_chat_completions")).toBe("openai_chat_completions")
    expect(modelApiProtocolSchema.parse("openai_responses")).toBe("openai_responses")
    expect(modelApiProtocolSchema.parse("anthropic_messages")).toBe("anthropic_messages")
  })

  it("rejects unknown protocols", () => {
    expect(() => modelApiProtocolSchema.parse("gemini")).toThrow()
  })
})

const text = "站台的灯亮了。"
const chatSse = `data: ${JSON.stringify({ id: "chat-local", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
const event = (type: string, data: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
function localReply(protocol: DeepSeekRuntimeConfig["apiProtocol"]) {
  if (protocol === "openai_chat_completions") return chatSse
  if (protocol === "openai_responses") {
    const item = { type: "message", id: "msg_local", role: "assistant", content: [{ type: "output_text", text }] }
    return event("response.output_item.done", { output_index: 0, item })
      + event("response.completed", { response: { id: "resp_local", status: "completed", output: [item] } })
  }
  return event("message_start", { message: { id: "msg_local", role: "assistant", type: "message", content: [], usage: { input_tokens: 4, output_tokens: 0 } } })
    + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
    + event("content_block_stop", { index: 0 }) + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })
    + event("message_stop")
}
async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
async function close(server: Server) {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
}

describe("Pi author model transport", () => {
  it.each([
    ["openai_chat_completions", "/chat/completions"], ["openai_responses", "/responses"], ["anthropic_messages", "/v1/messages"],
  ] as const)("streams %s through its own project proxy without contacting the origin directly", async (apiProtocol, path) => {
    let bypassed = 0
    const origin = createServer((_req, res) => { bypassed++; res.writeHead(503).end() })
    const baseUrl = await listen(origin)
    const wires: { url: string; key?: string; body: Record<string, unknown> }[] = []
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const key = apiProtocol === "anthropic_messages" ? req.headers["x-api-key"] : req.headers.authorization
      wires.push({ url: req.url!, key: String(key), body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(localReply(apiProtocol))
    })
    try {
      const proxyUrl = await listen(proxy)
      const getKey = vi.fn(async () => " local-test-key ")
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, proxyUrl, apiProtocol, model: "writer-local",
        thinkingModeEnabled: false, maxAttempts: 1, timeoutMs: 3500, serviceTier: "default" }, getKey)
      expect(getKey).not.toHaveBeenCalled()
      const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel }, streamFn: binding.streamFn })
      await agent.prompt("写一句站台描写。")
      expect(bypassed).toBe(0)
      expect(agent.state.errorMessage).toBeUndefined()
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] })
      expect(wires).toHaveLength(1)
      // Anthropic's beta Messages client may append its own query string to the same route.
      const routed = new URL(wires[0]!.url)
      expect(routed.origin + routed.pathname).toBe(`${baseUrl}${path}`)
      expect(wires[0]).toMatchObject({ key: apiProtocol === "anthropic_messages" ? "local-test-key" : "Bearer local-test-key",
        body: { model: "writer-local", stream: true, ...(apiProtocol === "openai_responses" ? { store: false } : {}), ...(apiProtocol !== "anthropic_messages" ? { service_tier: "default" } : {}) } })
      expect(JSON.stringify(agent.state.messages)).not.toContain("local-test-key")
      expect(getKey).toHaveBeenCalledOnce()
    } finally { await close(proxy); await close(origin) }
  })

  it("retries a 524 after the provider Retry-After delay and completes the same Pi prompt", async () => {
    let requests = 0
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain request */ }
      requests += 1
      if (requests === 1) {
        res.writeHead(524, { "Content-Type": "application/json", "Retry-After": "1" })
          .end(JSON.stringify({ error: { message: "upstream temporarily unavailable" } }))
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(chatSse)
    })
    const baseUrl = await listen(server)
    try {
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, maxAttempts: 2, timeoutMs: 3500,
        thinkingModeEnabled: false, serviceTier: "default" }, async () => "local-test-key")
      const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel }, streamFn: binding.streamFn })
      const startedAt = Date.now()
      await agent.prompt("写一句站台描写。")
      const elapsedMs = Date.now() - startedAt
      expect(requests).toBe(2)
      expect(elapsedMs).toBeGreaterThanOrEqual(850)
      expect(agent.state.errorMessage).toBeUndefined()
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] })
    } finally { await close(server) }
  })

  it.each([[true, "none", "disabled"], [false, "high", "disabled"], [true, "high", "enabled"]] as const)(
    "honors both DeepSeek thinking controls on the wire (%s, %s)", async (thinkingModeEnabled, reasoningEffort, expected) => {
      // Intercept the SDK's HTTP boundary: no request leaves the process, even on failure.
      const payloads: Record<string, unknown>[] = []
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)))
        return new Response(chatSse, { headers: { "Content-Type": "text/event-stream" } })
      })
      vi.stubGlobal("fetch", fetch)
      try {
        const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, maxAttempts: 1, thinkingModeEnabled, reasoningEffort }, async () => "local-test-key")
        const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel }, streamFn: binding.streamFn })
        await agent.prompt("继续。")
        expect(agent.state.errorMessage).toBeUndefined()
        expect(payloads).toMatchObject([{ thinking: { type: expected } }])
      } finally { vi.unstubAllGlobals() }
    })
})
