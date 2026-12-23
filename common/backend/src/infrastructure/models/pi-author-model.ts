import type { DeepSeekRuntimeConfig } from "@starseafolio/config"
import { lazyStream } from "@earendil-works/pi-ai/api/lazy"
import type { AssistantMessageEventStream, Model, SimpleStreamOptions } from "@earendil-works/pi-ai"
import { Dispatcher1Wrapper, getGlobalDispatcher, ProxyAgent } from "undici"
import type { AuthorModelBinding } from "../../application/turns/ports/ai-model-port.js"
import { streamWithinOutputCeiling } from "./output-cap-stream.js"
import { recoverModelStream } from "./recover-model-stream.js"

/** Apply per-request timeouts, including HTTP forward proxies. Agent defaults alone can be
 * overridden by fetch or lost when the proxy constructs a separate forwarding client. */
export function projectModelFetch({ proxyUrl, timeoutMs }: Pick<DeepSeekRuntimeConfig, "proxyUrl" | "timeoutMs">): typeof globalThis.fetch {
  return async (input, init) => {
    const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined
    try {
      const transport = (proxy ?? getGlobalDispatcher()).compose(dispatch => (options, handler) =>
        dispatch({ ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler))
      // Bridge Node/Electron's built-in fetch to bundled Undici; keep the SDK's AbortSignal.
      const dispatcher = new Dispatcher1Wrapper(transport)
      return await globalThis.fetch(input, { ...init, dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]> })
    } finally {
      // Only the project proxy is ours. Graceful close drains the stream without blocking its reader.
      void proxy?.close()
    }
  }
}

/** Use Pi's provider implementations, not the phase/artifact adapter. No secrets enter the transcript. */
export function bindPiAuthorModel(config: DeepSeekRuntimeConfig, getKey: () => Promise<string>): AuthorModelBinding {
  const api = ({ openai_chat_completions: "openai-completions", openai_responses: "openai-responses", gemini_generate_content: "google-generative-ai", anthropic_messages: "anthropic-messages" } as const)[config.apiProtocol]
  const endpoint = new URL(config.baseUrl)
  const deepseek = endpoint.hostname === "api.deepseek.com"
  const thinkingLevel = config.thinkingModeEnabled && config.reasoningEffort !== "none" ? config.reasoningEffort : "off"
  const modelFetch = projectModelFetch(config)
  const model: AuthorModelBinding["model"] = {
    id: config.model, name: config.model, api, baseUrl: config.baseUrl,
    provider: api === "google-generative-ai" ? "google" : deepseek ? "deepseek" : api === "anthropic-messages" ? "anthropic" : "openai",
    // DeepSeek accepts an explicit off setting on both OpenAI protocols. Pi emits it for reasoning-capable models.
    reasoning: (deepseek && api !== "anthropic-messages") || config.thinkingModeEnabled, contextWindow: config.contextWindowTokens,
    maxTokens: config.maxOutputTokens,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(api === "openai-completions" ? { compat: { supportsStrictMode: false, supportsDeveloperRole: false,
      ...(deepseek ? { thinkingFormat: "deepseek" as const, maxTokensField: "max_tokens" as const } : {}) } } : {}),
  }
  const stream = (requireTool: boolean): AuthorModelBinding["streamFn"] => (selected, liveContext, options) => lazyStream(selected, async () => {
      // Pi appends the in-flight assistant to its live array when it sees start.
      const context = { ...liveContext, messages: [...liveContext.messages] }
      const apiKey = (await getKey()).trim()
      if (!apiKey) throw new Error("创作模型未配置 API Key。")
      if (selected.api !== api) throw new Error("创作模型与配置的接口协议不一致。")
      const transport: SimpleStreamOptions = { ...options, apiKey,
        // Accept the provider's Retry-After independently of the timeout for each request.
        timeoutMs: config.timeoutMs, maxRetries: config.maxAttempts - 1, maxRetryDelayMs: 0,
        fetch: config.proxyUrl ? modelFetch : options?.fetch ?? modelFetch,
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
      const request = await (async (): Promise<(maxTokens: number, attempt: SimpleStreamOptions) => AssistantMessageEventStream> => {
        switch (api) {
          case "openai-completions": {
            const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions")
            return (maxTokens, attempt) => streamSimple(selected as Model<typeof api>, context, { ...attempt, maxTokens })
          }
          case "openai-responses": {
            const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses")
            return (maxTokens, attempt) => streamSimple(selected as Model<typeof api>, context, { ...attempt, maxTokens })
          }
          case "google-generative-ai": {
            const { streamSimple } = await import("@earendil-works/pi-ai/api/google-generative-ai")
            return (maxTokens, attempt) => streamSimple(selected as Model<typeof api>, context, { ...attempt, maxTokens,
              onPayload: payload => {
                const params = payload as { config?: { tools?: unknown[]; toolConfig?: unknown } }
                if (requireTool && params.config?.tools?.length) params.config.toolConfig = { functionCallingConfig: { mode: "ANY" } }
                return payload
              } })
          }
          case "anthropic-messages": {
            const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages")
            return (maxTokens, attempt) => streamSimple(selected as Model<typeof api>, context, { ...attempt, maxTokens })
          }
        }
      })()
      // The configured ceiling can exceed what this model actually produces; the provider's own
      // refusal carries the real number, so answer it with that instead of failing the turn.
      const retryBudget = { used: 0 }
      return streamWithinOutputCeiling(maxTokens => lazyStream(selected,
        async () => recoverModelStream(attempt => request(maxTokens, attempt), transport, retryBudget), undefined, options?.signal),
        options?.maxTokens ?? config.maxOutputTokens, options?.signal, `${api}|${config.baseUrl}|${config.model}`)
    }, undefined, options?.signal)
  // Anthropic and DeepSeek Chat Completions restrict required tool choice in thinking mode.
  const supportsRequiredTool = api === "google-generative-ai" || thinkingLevel === "off" || api === "openai-responses" || (api === "openai-completions" && !deepseek)
  return { model, thinkingLevel, streamFn: stream(false),
    ...(supportsRequiredTool ? { streamWithRequiredTool: stream(true) } : {}),
  }
}
