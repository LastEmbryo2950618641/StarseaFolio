import { createServer } from "node:http"
import { connect } from "node:net"
import { once } from "node:events"
import { expect, it } from "vitest"
import { defaultDeepSeekRuntimeConfig } from "@starseafolio/config"
import { modelProxyUrlSchema } from "@starseafolio/contracts"
import { DeepSeekModelCatalogAdapter } from "../src/infrastructure/models/deepseek/deepseek-model-catalog-adapter.js"
import { createGeminiClient } from "../src/infrastructure/models/gemini-client.js"
import { bindPiAuthorModel } from "../src/infrastructure/models/pi-author-model.js"
import { normalizeContext } from "@earendil-works/pi-ai"

it("routes Gemini catalog and native streams through a local proxy only when enabled", async () => {
  const seen: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    seen.push([req.headers["x-goog-api-key"], req.headers.authorization, req.url, body && JSON.parse(body)])
    if (req.method === "GET") return res.end(JSON.stringify({ models: [{ name: "models/gemini-test", supportedGenerationMethods: ["generateContent"] }, { name: "models/embed", supportedGenerationMethods: ["embedContent"] }] }))
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = (server.address() as { port: number }).port
  let tunnels = 0
  const proxy = createServer((req, res) => {
    tunnels++
    server.emit("request", req, res)
  })
  proxy.on("connect", (_, socket, head) => {
    tunnels++
    const target = connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      target.write(head)
      socket.pipe(target).pipe(socket)
    })
    socket.on("close", () => target.destroy())
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  try {
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    const input = { baseUrl: `http://127.0.0.1:${port}/v1beta`, apiKey: "test-only", apiProtocol: "gemini_generate_content" as const }
    const catalog = new DeepSeekModelCatalogAdapter()
    expect((await catalog.list({ ...input, proxyUrl })).models.map(m => m.id)).toEqual(["gemini-test"])
    expect(tunnels).toBe(1)
    await catalog.list(input)
    expect(tunnels).toBe(1)
    const config = { ...defaultDeepSeekRuntimeConfig, ...input, proxyUrl, maxAttempts: 1, model: "gemini-test" }
    const binding = bindPiAuthorModel(config, async () => input.apiKey)
    const stream = await binding.streamFn(binding.model, normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] }), {})
    expect((await stream.result()).content).toMatchObject([{ text: "ok" }])
    expect(tunnels).toBe(2)
    const client = createGeminiClient(config, input.apiKey)
    expect((await client.complete({ model: config.model, messages: [{ role: "user", content: "hello" }], responseFormat: { type: "json_object" } })).content).toBe("ok")
    expect(seen).toHaveLength(4)
    for (const row of seen) expect(row).toEqual(["test-only", undefined, expect.not.stringContaining("test-only"), expect.anything()])
    expect(seen[3]).toMatchObject(["test-only", undefined, expect.stringContaining("/v1beta/models/gemini-test:streamGenerateContent"), { generationConfig: { responseMimeType: "application/json" } }])
  } finally { proxy.close(); server.close(); server.closeAllConnections() }
}, 15000)

it("rejects invalid proxies and embedded credentials", () => {
  for (const url of ["file:///tmp", "http://foo:bar@localhost", "bad", "http://localhost/path"]) expect(modelProxyUrlSchema.safeParse(url).success).toBe(false)
})
