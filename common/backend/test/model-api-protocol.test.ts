import { channel } from "node:diagnostics_channel"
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

  it("does not pin later Responses requests to a smaller successful profile or one-off cap", async () => {
    const requested: number[] = []
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      requested.push(JSON.parse(Buffer.concat(chunks).toString()).max_output_tokens)
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(localReply("openai_responses"))
    })
    const baseUrl = await listen(server)
    try {
      for (const maxOutputTokens of [8192, 16384, 32768]) {
        const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, baseUrl, apiProtocol: "openai_responses",
          model: "deepseek-flash", contextWindowTokens: 300000, maxOutputTokens }, async () => "local-test-key")
        const agent = new Agent({ initialState: { model: binding.model }, streamFn: binding.streamFn })
        await agent.prompt("短句。")
        expect(agent.state.errorMessage).toBeUndefined()
      }
      expect(requested).toEqual([8192, 16384, 32768])
    } finally { await close(server) }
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
  if (protocol === "gemini_generate_content") return `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] })}\n\n`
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
  it.each([false, true])("sets both Undici timeouts on the actual model request without changing other requests (proxy=%s)", async proxy => {
    const server = createServer((req, res) => {
      req.resume()
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(chatSse)
    })
    const url = await listen(server)
    const created = channel("undici:request:create")
    const timeouts: [number | undefined, number | undefined][] = []
    const record = (data: unknown) => {
      const { request } = data as { request: { path: string; headersTimeout?: number; bodyTimeout?: number } }
      if (request.path.endsWith("/chat/completions") || request.path === "/control") {
        timeouts.push([request.headersTimeout, request.bodyTimeout])
      }
    }
    created.subscribe(record)
    try {
      await (await fetch(`${url}/control`)).text()
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, timeoutMs: 480_000, maxAttempts: 1,
        thinkingModeEnabled: false, ...(proxy ? { baseUrl: "http://writer.invalid", proxyUrl: url } : { baseUrl: url }) }, async () => "test-key")
      const agent = new Agent({ initialState: { model: binding.model }, streamFn: binding.streamFn })
      await agent.prompt("继续。")
      expect(agent.state.errorMessage).toBeUndefined()
      await (await fetch(`${url}/control`)).text()
      expect(timeouts).toEqual([timeouts[0], [480_000, 480_000], timeouts[0]])
      expect(timeouts[0]).not.toContain(480_000)
    } finally { created.unsubscribe(record); await close(server) }
  })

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

  it.each(["openai_chat_completions", "openai_responses", "anthropic_messages", "gemini_generate_content"] as const)(
    "retries a severed live SSE socket without appending the partial assistant to the request: %s", async apiProtocol => {
    const partial = "未完成的半句"
    const first = {
      openai_chat_completions: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: partial } }] })}\n\n`,
      openai_responses: event("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_first", role: "assistant", content: [] } })
        + event("response.output_text.delta", { output_index: 0, item_id: "msg_first", content_index: 0, delta: partial }),
      anthropic_messages: localReply("anthropic_messages").split("event: content_block_stop")[0]!.replace(text, partial),
      gemini_generate_content: `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: partial }] } }] })}\n\n`,
    }[apiProtocol]
    const bodies: string[] = []
    let cut = () => {}
    let sawPartial = false
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      bodies.push(Buffer.concat(chunks).toString())
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      if (bodies.length > 1) { res.end(localReply(apiProtocol)); return }
      cut = () => res.destroy()
      res.write(first)
    })
    const url = await listen(server)
    try {
      const route = apiProtocol === "openai_chat_completions" ? { baseUrl: url } : { baseUrl: "http://writer.invalid", proxyUrl: url }
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, ...route, apiProtocol, model: "writer-local",
        maxAttempts: 2, timeoutMs: 3500, thinkingModeEnabled: false }, async () => "local-test-key")
      const onRetry = vi.fn()
      const agent = new Agent({ initialState: { model: binding.model },
        streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
      agent.subscribe(update => {
        if (update.type === "message_update" && update.assistantMessageEvent.type === "text_delta" && update.assistantMessageEvent.delta === partial) {
          sawPartial = true
          cut()
        }
      })
      await agent.prompt("写一句站台描写。")
      expect(sawPartial, agent.state.errorMessage).toBe(true)
      expect(bodies).toHaveLength(2)
      expect(JSON.parse(bodies[1]!)).toEqual(JSON.parse(bodies[0]!))
      expect(onRetry.mock.calls.map(([r]) => r.phase)).toEqual(["waiting", "requesting"])
      expect(agent.state.messages.map(m => m.role)).toEqual(["user", "assistant"])
      expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] })
    } finally { await close(server) }
  })

  it.each(["stop", "mixed", "exhausted", "disabled"] as const)("handles read ECONNABORTED after HTTP 200: %s", async mode => {
    const wire = vi.fn<typeof globalThis.fetch>(async () => {
      if (mode === "mixed" && wire.mock.calls.length === 1) {
        return new Response("gateway timeout", { status: 524, headers: { "Retry-After-Ms": "1" } })
      }
      return new Response(new ReadableStream({ start(controller) {
        controller.error(new TypeError("terminated", { cause: new Error("read ECONNABORTED") }))
      } }), { headers: { "Content-Type": "text/event-stream" } })
    })
    vi.stubGlobal("fetch", wire)
    try {
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, maxAttempts: mode === "disabled" ? 1 : 2,
        thinkingModeEnabled: false }, async () => "local-test-key")
      const onRetry = vi.fn()
      const agent = new Agent({ initialState: { model: binding.model },
        streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
      if (mode === "stop") onRetry.mockImplementationOnce(() => agent.abort())
      await agent.prompt("继续。")
      expect(wire).toHaveBeenCalledTimes(mode === "disabled" || mode === "stop" ? 1 : 2)
      expect(onRetry.mock.calls.map(([r]) => r.phase)).toEqual(mode === "disabled" ? [] : mode === "stop" ? ["waiting"] : ["waiting", "requesting", "exhausted"])
      expect(agent.state.messages.at(-1)).toMatchObject(mode === "stop" ? { stopReason: "aborted" }
        : { stopReason: "error", errorMessage: expect.stringContaining("read ECONNABORTED") })
    } finally { vi.unstubAllGlobals() }
  })

  it.each(["gemini_generate_content", "openai_responses", "anthropic_messages"] as const)(
    "shares the last retry between a 503 and a truncated response: %s", async apiProtocol => {
      let calls = 0
      const server = createServer((req, res) => {
        req.resume()
        if (++calls === 1) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After-Ms": "1" })
            .end(JSON.stringify({ error: { code: 503, message: "service unavailable" } }))
        } else {
          const unfinished = localReply(apiProtocol).split(/event: (?:message_stop|response.completed)/u)[0]!.replace(',"finishReason":"STOP"', "")
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(unfinished)
        }
      })
      try {
        const baseUrl = await listen(server)
        const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, apiProtocol, baseUrl,
          maxAttempts: 2, thinkingModeEnabled: false }, async () => "local-test-key")
        const onRetry = vi.fn()
        const agent = new Agent({ initialState: { model: binding.model },
          streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, onRetry }) })
        await agent.prompt("继续。")
        expect(calls).toBe(2)
        expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", content: [] })
        expect(onRetry).toHaveBeenLastCalledWith({ phase: "exhausted", maxRetries: 1, retryCount: 1 })
      } finally { await close(server) }
    })

  it.each(["insufficient_quota: 429", "billing: server error", "invalid_api_key: 503", "insufficient balance: 429", "鉴权失败：连接已关闭", "余额不足 429", "authentication_error: server error"])(
    "does not replay a permanent error sent inside the SSE stream: %s", async message => {
      const wire = vi.fn(async () => new Response(`data: ${JSON.stringify({ error: { message } })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } }))
      vi.stubGlobal("fetch", wire)
      try {
        const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, maxAttempts: 2,
          thinkingModeEnabled: false }, async () => "local-test-key")
        const agent = new Agent({ initialState: { model: binding.model }, streamFn: binding.streamFn })
        await agent.prompt("继续。")
        expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(message) })
        expect(wire).toHaveBeenCalledTimes(1)
      } finally { vi.unstubAllGlobals() }
    })

  it.each([
    ["openai_chat_completions", 429, "insufficient balance"],
    ["openai_responses", 429, "insufficient_quota"],
    ["anthropic_messages", 503, "authentication_error"],
    ["gemini_generate_content", 429, "账户余额不足"],
    ["openai_chat_completions", 401, "upstream temporarily unavailable"],
    ["openai_chat_completions", 403, "server error"],
  ] as const)("does not retry a permanent HTTP failure: %s %s %s", async (apiProtocol, status, message) => {
    const wire = vi.fn(async () => Response.json({ error: { code: status, message } },
      { status, headers: { "Retry-After-Ms": "1" } }))
    const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, apiProtocol, baseUrl: "http://writer.invalid",
      maxAttempts: 2, thinkingModeEnabled: false }, async () => "local-test-key")
    const onRetry = vi.fn()
    const agent = new Agent({ initialState: { model: binding.model },
      streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, fetch: wire, onRetry }) })
    await agent.prompt("继续。")
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(message) })
    expect(wire).toHaveBeenCalledTimes(1)
    expect(onRetry).not.toHaveBeenCalled()
  })

  it.each(["openai_chat_completions", "openai_responses", "anthropic_messages", "gemini_generate_content"] as const)(
    "backs off for a per-minute quota without losing HTTP status or retry progress: %s", async apiProtocol => {
      let attempts = 0
      const wire = vi.fn(async () => ++attempts === 1
        ? Response.json({ error: { code: 429, message: "Quota exceeded for requests per minute. Check billing for details." } },
          { status: 429, headers: { "Retry-After-Ms": "10" } })
        : new Response(localReply(apiProtocol), { headers: { "Content-Type": "text/event-stream" } }))
      const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, apiProtocol, baseUrl: "http://writer.invalid",
        maxAttempts: 2, thinkingModeEnabled: false }, async () => "local-test-key")
      const onRetry = vi.fn()
      const onResponse = vi.fn()
      const agent = new Agent({ initialState: { model: binding.model },
        streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, fetch: wire, onRetry, onResponse }) })
      await agent.prompt("继续。")
      expect(wire).toHaveBeenCalledTimes(2)
      expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] })
      expect(onRetry.mock.calls.map(([r]) => [r.phase, r.retryCount])).toEqual([["waiting", 1], ["requesting", 1]])
      expect(onResponse.mock.calls[0]?.[0].status).toBe(429)
    })

  it.each(["openai_chat_completions", "gemini_generate_content"] as const)(
    "does not refill the retry budget when negotiating the output cap after a temporary 429: %s", async apiProtocol => {
    const caps: number[] = []
    const wire = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const payload = JSON.parse(String(init?.body))
      caps.push(payload.max_tokens ?? payload.max_completion_tokens ?? payload.generationConfig.maxOutputTokens)
      if (caps.length === 1) return Response.json({ error: { code: 429, message: "rate limit" } }, { status: 429, headers: { "Retry-After-Ms": "10" } })
      if (caps.length === 2) return Response.json({ error: { code: 400, message: "max_tokens is too large; at most 8192" } }, { status: 400 })
      if (apiProtocol === "gemini_generate_content") return new Response(localReply(apiProtocol).replace(`,"finishReason":"STOP"`, ""),
        { headers: { "Content-Type": "text/event-stream" } })
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "未完成" } }] })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } })
    })
    const binding = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, apiProtocol, model: "cap-network-test", maxOutputTokens: 65536,
      maxAttempts: 2, thinkingModeEnabled: false }, async () => "local-test-key")
    const onRetry = vi.fn()
    const agent = new Agent({ initialState: { model: binding.model },
      streamFn: (model, context, options) => binding.streamFn(model, context, { ...options, fetch: wire, onRetry }) })
    await agent.prompt("继续。")
    expect(caps).toEqual([65536, 65536, 8192])
    expect(onRetry.mock.calls.map(([r]) => r.phase)).toEqual(["waiting", "requesting", "exhausted"])
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", content: [] })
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
