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

describe("Pi author model output budget", () => {
  it("uses the configured maxOutputTokens instead of a hard-coded ceiling", () => {
    const binding = bindPiAuthorModel(
      { ...defaultDeepSeekRuntimeConfig, maxOutputTokens: 131_072 },
      async () => "local-test-key",
    )
    expect(binding.model.maxTokens).toBe(131_072)
    expect(binding.model.maxTokens).not.toBe(16_384)
  })

  it("answers a provider that refuses the configured ceiling with the ceiling it does allow", async () => {
    const requested: number[] = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { max_tokens?: number; max_completion_tokens?: number }
      const ceiling = body.max_tokens ?? body.max_completion_tokens ?? 0
      requested.push(ceiling)
      if (ceiling > 8_192) {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: {
          message: `max_tokens is too large: ${ceiling}. This model supports at most 8192 completion tokens, whereas you provided ${ceiling}.`,
        } }))
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(chatSse)
    })
    const baseUrl = await listen(server)
    try {
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, maxOutputTokens: 65_536,
        thinkingModeEnabled: false, maxAttempts: 1, timeoutMs: 3500, serviceTier: "default" }, async () => "local-test-key")
      const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel }, streamFn: binding.streamFn })
      await agent.prompt("写一句站台描写。")
      expect(requested).toEqual([65_536, 8_192])
      expect(agent.state.errorMessage).toBeUndefined()
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] })
    } finally { await close(server) }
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

  it("accepts a 120-second Retry-After and cancels the wait without another request", async () => {
    let requests = 0
    const server = createServer((req, res) => {
      requests += 1
      req.resume()
      res.writeHead(524, { "Content-Type": "application/json", "Retry-After": "120" })
        .end(JSON.stringify({ error: { message: "upstream temporarily unavailable" } }))
    })
    const baseUrl = await listen(server)
    const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, thinkingModeEnabled: false }, async () => "local-test-key")
    const onRetry = vi.fn<NonNullable<NonNullable<Parameters<typeof binding.streamFn>[2]>["onRetry"]>>()
    const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel },
      streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
    const startedAt = Date.now()
    const turn = agent.prompt("写一句站台描写。")
    try {
      await vi.waitFor(() => expect(onRetry).toHaveBeenCalledOnce())
      expect(onRetry).toHaveBeenCalledWith({ phase: "waiting", retryCount: 1, maxRetries: 5,
        retryAtMs: expect.any(Number) })
      const progress = onRetry.mock.calls[0]![0]
      if (progress.phase !== "waiting") throw new Error("Expected Pi to be waiting for the next request")
      expect(progress.retryAtMs).toBeGreaterThanOrEqual(startedAt + 120_000)
      expect(progress.retryAtMs).toBeLessThanOrEqual(Date.now() + 120_000)
      agent.abort()
      await turn
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" })
      expect(requests).toBe(1)
      expect(onRetry).toHaveBeenCalledOnce()
    } finally { agent.abort(); await turn; await close(server) }
  })

  it.each(["disconnect", "timeout"] as const)("retries a request after a %s before response headers", async (failure) => {
    let requests = 0
    const server = createServer((req, res) => {
      requests += 1
      req.resume()
      if (requests === 1) {
        if (failure === "disconnect") req.socket.destroy()
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(chatSse)
    })
    const baseUrl = await listen(server)
    try {
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl,
        maxAttempts: 2, timeoutMs: 750, thinkingModeEnabled: false }, async () => "local-test-key")
      const onRetry = vi.fn()
      const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel },
        streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
      await agent.prompt("写一句站台描写。")
      expect(requests).toBe(2)
      expect(onRetry.mock.calls.map(([progress]) => progress.phase)).toEqual(["waiting", "requesting"])
      expect(agent.state.errorMessage).toBeUndefined()
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] })
    } finally { await close(server) }
  })

  it("reports exhaustion after exactly five retries with the default attempt limit", async () => {
    let requests = 0
    const server = createServer((req, res) => {
      requests += 1
      req.resume()
      res.writeHead(524, { "Content-Type": "application/json", "Retry-After-Ms": "1" })
        .end(JSON.stringify({ error: { message: "upstream temporarily unavailable" } }))
    })
    const baseUrl = await listen(server)
    try {
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, thinkingModeEnabled: false }, async () => "local-test-key")
      const onRetry = vi.fn()
      const agent = new Agent({ initialState: { model: binding.model, thinkingLevel: binding.thinkingLevel },
        streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
      await agent.prompt("写一句站台描写。")
      expect(requests).toBe(6)
      expect(onRetry.mock.calls.map(([{ phase, retryCount, maxRetries }]) => [phase, retryCount, maxRetries])).toEqual([
        ...[1, 2, 3, 4, 5].flatMap(n => [["waiting", n, 5], ["requesting", n, 5]]),
        ["exhausted", 5, 5],
      ])
      expect(agent.state.errorMessage).toContain("upstream temporarily unavailable")
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" })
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
