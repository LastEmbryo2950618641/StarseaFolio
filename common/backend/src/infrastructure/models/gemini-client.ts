import type { Context, AssistantMessage, Model, Tool } from "@earendil-works/pi-ai"
import type { DeepSeekRuntimeConfig } from "@starseafolio/config"
import type { DeepSeekCompletionClient, DeepSeekMessage } from "./deepseek/deepseek-model-adapter.js"
import { bindPiAuthorModel, projectModelFetch } from "./pi-author-model.js"
import { modelHttpFailure, type ModelHttpFailure } from "./model-request-retry.js"

function contextFor(model: string, messages: readonly DeepSeekMessage[], tools: readonly unknown[]): Context {
  const names = new Map<string, string>()
  const context: Context = { messages: [], systemPrompt: messages.filter(m => m.role === "system").map(m => m.content).join("\n\n"),
    tools: tools.map(tool => (tool as { function?: Tool }).function ?? tool as Tool) }
  for (const m of messages) {
    const timestamp = Date.now()
    if (m.role === "user") context.messages.push({ role: "user", content: m.content, timestamp })
    if (m.role === "tool" && m.toolCallId) context.messages.push({ role: "toolResult", toolCallId: m.toolCallId,
      toolName: names.get(m.toolCallId) ?? m.toolCallId, content: [{ type: "text", text: m.content }], isError: false, timestamp })
    if (m.role !== "assistant") continue
    const content: AssistantMessage["content"] = m.content ? [{ type: "text", text: m.content }] : []
    for (const call of m.toolCalls ?? []) {
      names.set(call.id, call.name)
      const signature = m.providerItems?.find(item => item.id === call.id)?.thoughtSignature
      content.push({ type: "toolCall", name: call.name, id: call.id, arguments: JSON.parse(call.arguments),
        ...(typeof signature === "string" ? { thoughtSignature: signature } : {}) })
    }
    context.messages.push({ role: "assistant", api: "google-generative-ai", provider: "google", model, content, timestamp,
      stopReason: m.toolCalls?.length ? "toolUse" : "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
  }
  return context
}

/** Reuse Pi's native Google codec for phase, review and compaction requests. The caller owns retries. */
export function createGeminiClient(config: DeepSeekRuntimeConfig, apiKey: string, request = projectModelFetch(config)): DeepSeekCompletionClient {
  const { model } = bindPiAuthorModel(config, async () => apiKey)
  return { async complete(input) {
    const { normalizeContext } = await import("@earendil-works/pi-ai")
    const { streamSimple } = await import("@earendil-works/pi-ai/api/google-generative-ai")
    const tools = input.toolChoice === "none" ? [] : input.tools ?? []
    let http: ModelHttpFailure | undefined
    const stream = streamSimple({ ...model as Model<"google-generative-ai">, id: input.model }, normalizeContext(contextFor(input.model, input.messages, tools)), {
      apiKey, timeoutMs: config.timeoutMs, maxRetries: 0, maxTokens: input.maxTokens ?? config.maxOutputTokens,
      fetch: async (url, init) => {
        const response = await request(url, init)
        if (!response.ok) http = await modelHttpFailure(response)
        return response
      },
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.thinking?.type === "enabled" && config.reasoningEffort !== "none" ? { reasoning: config.reasoningEffort } : {}),
      onPayload: payload => {
        if (input.responseFormat && !tools.length) {
          const params = payload as { config: Record<string, unknown> }
          params.config.responseMimeType = "application/json"
        }
        return payload
      },
    })
    for await (const event of stream) {
      if (event.type === "text_delta") input.onPartial?.({ contentDelta: event.delta })
      if (event.type === "thinking_delta") input.onPartial?.({ reasoningDelta: event.delta })
    }
    const result = await stream.result()
    if (result.stopReason === "error" || result.stopReason === "aborted") {
      input.signal?.throwIfAborted()
      throw Object.assign(new Error(result.errorMessage ?? "Gemini 请求失败"), { http })
    }
    const calls = result.content.filter(part => part.type === "toolCall")
    const u = result.usage
    return { content: result.content.map(part => part.type === "text" ? part.text : "").join(""),
      reasoningContent: result.content.map(part => part.type === "thinking" ? part.thinking : "").join(""),
      finishReason: calls.length ? "tool_calls" : result.stopReason,
      ...(result.responseId ? { responseId: result.responseId } : {}),
      ...(calls.length ? { providerItems: calls.map(call => ({ ...call })), toolCalls: calls.map(call => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })) } : {}),
      usage: { prompt_tokens: u.input + u.cacheRead, completion_tokens: u.output, total_tokens: u.totalTokens,
        prompt_tokens_details: { cached_tokens: u.cacheRead }, completion_tokens_details: { reasoning_tokens: u.reasoning } } }
  } }
}
