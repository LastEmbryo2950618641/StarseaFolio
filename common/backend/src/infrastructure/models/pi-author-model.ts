import type { DeepSeekRuntimeConfig } from "@starseafolio/config"
import { lazyStream } from "@earendil-works/pi-ai/api/lazy"
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai"
import { Dispatcher1Wrapper, ProxyAgent } from "undici"
import type { AuthorModelBinding } from "../../application/turns/ports/ai-model-port.js"

/** Bridge the bundled proxy to Node/Electron's built-in fetch without setting a process-wide proxy. */
function projectProxyFetch(proxyUrl: string): typeof globalThis.fetch {
  return async (input, init) => {
    const dispatcher = new Dispatcher1Wrapper(new ProxyAgent(proxyUrl))
    try {
      // Node types its own Undici minor's full Dispatcher; fetch only uses dispatch, which the wrapper bridges.
      return await globalThis.fetch(input, { ...init, dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]> })
    } finally {
      // Graceful close drains the streaming body. Waiting here would withhold it from the SDK.
      void dispatcher.close()
    }
  }
}

/** Use Pi's provider implementations, not the phase/artifact adapter. No secrets enter the transcript. */
export function bindPiAuthorModel(config: DeepSeekRuntimeConfig, getKey: () => Promise<string>): AuthorModelBinding {
  const api = ({ openai_chat_completions: "openai-completions", openai_responses: "openai-responses", anthropic_messages: "anthropic-messages" } as const)[config.apiProtocol]
  const endpoint = new URL(config.baseUrl)
  const deepseek = endpoint.hostname === "api.deepseek.com"
  const thinkingLevel = config.thinkingModeEnabled && config.reasoningEffort !== "none" ? config.reasoningEffort : "off"
  const proxyFetch = config.proxyUrl ? projectProxyFetch(config.proxyUrl) : undefined
  const model: AuthorModelBinding["model"] = {
    id: config.model, name: config.model, api, baseUrl: config.baseUrl,
    provider: deepseek ? "deepseek" : api === "anthropic-messages" ? "anthropic" : "openai",
    // DeepSeek accepts an explicit off setting on both OpenAI protocols. Pi emits it for reasoning-capable models.
    reasoning: (deepseek && api !== "anthropic-messages") || config.thinkingModeEnabled, contextWindow: config.contextWindowTokens,
    maxTokens: Math.min(16384, Math.max(1, Math.floor(config.contextWindowTokens / 2))),
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(api === "openai-completions" ? { compat: { supportsStrictMode: false, supportsDeveloperRole: false,
      ...(deepseek ? { thinkingFormat: "deepseek" as const, maxTokensField: "max_tokens" as const } : {}) } } : {}),
  }
  const stream = (requireTool: boolean): AuthorModelBinding["streamFn"] => (selected, context, options) => lazyStream(selected, async () => {
      const apiKey = (await getKey()).trim()
      if (!apiKey) throw new Error("创作模型未配置 API Key。")
      if (selected.api !== api) throw new Error("创作模型与配置的接口协议不一致。")
      const transport: SimpleStreamOptions = { ...options, apiKey,
        // Accept the provider's Retry-After independently of the timeout for each request.
        timeoutMs: config.timeoutMs, maxRetries: config.maxAttempts - 1, maxRetryDelayMs: 0,
        ...(proxyFetch ? { fetch: proxyFetch } : {}),
        onPayload: (payload) => {
          if (!payload || typeof payload !== "object") return payload
          const hasTools = "tools" in payload && Array.isArray(payload.tools) && payload.tools.length > 0
          if (api === "anthropic-messages") {
            return requireTool && hasTools ? { ...payload, tool_choice: { type: "any" } } : payload
          }
          const explicitAuto = deepseek && api === "openai-responses" && hasTools && !("tool_choice" in payload)
          return { ...payload, ...(requireTool && hasTools ? { tool_choice: "required" } : explicitAuto ? { tool_choice: "auto" } : {}),
            ...(api === "openai-responses" && config.disableResponseStorage ? { store: false } : {}),
            ...(config.serviceTier === "auto" ? {} : { service_tier: config.serviceTier }) }
        },
      }
      // Narrow the tagged model together with its protocol-specific compatibility settings.
      switch (api) {
        case "openai-completions": return (await import("@earendil-works/pi-ai/api/openai-completions")).streamSimple(selected as Model<typeof api>, context, transport)
        case "openai-responses": return (await import("@earendil-works/pi-ai/api/openai-responses")).streamSimple(selected as Model<typeof api>, context, transport)
        case "anthropic-messages": return (await import("@earendil-works/pi-ai/api/anthropic-messages")).streamSimple(selected as Model<typeof api>, context, transport)
      }
    }, undefined, options?.signal)
  // Anthropic and DeepSeek Chat Completions restrict required tool choice in thinking mode.
  const supportsRequiredTool = thinkingLevel === "off" || api === "openai-responses" || (api === "openai-completions" && !deepseek)
  return { model, thinkingLevel, streamFn: stream(false),
    ...(supportsRequiredTool ? { streamWithRequiredTool: stream(true) } : {}),
  }
}
