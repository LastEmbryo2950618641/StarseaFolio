import { describe, expect, it } from "vitest"

import {
  API_PROTOCOL_OPTIONS,
  MAX_OUTPUT_TOKENS_OPTIONS,
  OPENAI_WIRE_STYLE_OPTIONS,
  PROTOCOL_FAMILY_OPTIONS,
  apiProtocolFromFamily,
  createProfileFromPreset,
  openAIWireStyleOf,
  protocolFamilyOf,
  MODEL_PROVIDER_PRESETS,
} from "../src/features/settings/model-provider-presets.js"

describe("model provider presets", () => {
  it("exposes OpenAI/Anthropic family with OpenAI wire styles", () => {
    expect(PROTOCOL_FAMILY_OPTIONS.map((item) => item.value)).toEqual(["openai", "anthropic", "gemini"])
    expect(OPENAI_WIRE_STYLE_OPTIONS.map((item) => item.value)).toEqual([
      "chat_completions",
      "responses",
    ])
    expect(API_PROTOCOL_OPTIONS.map((item) => item.value)).toEqual([
      "openai_chat_completions",
      "openai_responses",
      "anthropic_messages",
    ])
    expect(apiProtocolFromFamily("openai", "chat_completions")).toBe("openai_chat_completions")
    expect(apiProtocolFromFamily("openai", "responses")).toBe("openai_responses")
    expect(apiProtocolFromFamily("anthropic")).toBe("anthropic_messages")
    expect(protocolFamilyOf("anthropic_messages")).toBe("anthropic")
    expect(openAIWireStyleOf("openai_responses")).toBe("responses")
  })

  it("auto-fills differentiated vendor defaults without forcing JSON mode", () => {
    expect(MODEL_PROVIDER_PRESETS.map((item) => item.id)).toEqual([
      "deepseek",
      "zhipu",
      "openai",
      "anthropic",
      "gemini",
      "custom",
    ])
    expect(createProfileFromPreset("gemini")).toMatchObject({ apiProtocol: "gemini_generate_content", baseUrl: "https://generativelanguage.googleapis.com/v1beta" })
    expect(createProfileFromPreset("deepseek")).toMatchObject({
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      apiProtocol: "openai_chat_completions",
      thinkingModeEnabled: true,
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("zhipu")).toMatchObject({
      name: "智谱",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiProtocol: "openai_chat_completions",
      thinkingModeEnabled: false,
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("openai")).toMatchObject({
      apiProtocol: "openai_responses",
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("anthropic")).toMatchObject({
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com",
      apiProtocol: "anthropic_messages",
      model: "claude-sonnet-4-5",
      thinkingModeEnabled: true,
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("custom")).toMatchObject({
      name: "自定义服务",
      baseUrl: "",
      apiProtocol: "openai_chat_completions",
      thinkingModeEnabled: false,
      jsonModeEnabled: true,
      hasApiKey: false,
      apiKey: "",
    })
  })

  it("gives each vendor a different output-token default and offers common values", () => {
    expect(createProfileFromPreset("deepseek").maxOutputTokens).toBe(65_536)
    expect(createProfileFromPreset("openai").maxOutputTokens).toBe(32_768)
    expect(createProfileFromPreset("anthropic").maxOutputTokens).toBe(8_192)
    expect(createProfileFromPreset("zhipu").maxOutputTokens).toBe(8_192)
    expect(createProfileFromPreset("custom").maxOutputTokens).toBe(16_384)
    expect(new Set(MODEL_PROVIDER_PRESETS.map((item) => item.defaults.maxOutputTokens)).size).toBeGreaterThan(1)
    expect(MAX_OUTPUT_TOKENS_OPTIONS.map((item) => item.value)).toEqual([8_192, 16_384, 32_768, 65_536, 131_072])
  })
})
