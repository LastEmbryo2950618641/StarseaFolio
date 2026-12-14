import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"

import { defaultDeepSeekRuntimeConfig } from "@starseafolio/config"
import { PROTOCOL_VERSION, type PhaseRequestEnvelope } from "@starseafolio/contracts"
import { describe, expect, it } from "vitest"
import { prepareIngestionPhase } from "../src/application/turns/ports/ai-model-port.js"

import {
  AnthropicMessagesModelAdapter,
  createAnthropicMessagesClient,
  createModelFromSelection,
  FakeAiModelAdapter,
  NodePromptResourceAdapter,
} from "../src/index.js"

const promptRoot = fileURLToPath(new URL("../../../common/packages/prompt-contracts/", import.meta.url))

describe("AnthropicMessagesModelAdapter", () => {
  it.each([undefined, '{"output_config":{"format":{"type":"json_schema","schema":{"type":"object","properties":{},"additionalProperties":true}}}}'])("posts Messages API JSON parameters (%s) and assembles a phase result with usage", async (jsonModeParameters) => {
    const request = createRequest()
    const fake = await new FakeAiModelAdapter().execute(request)
    const modelJson = JSON.stringify({
      outcome: fake.result.outcome,
      ...(fake.result.artifact === undefined ? {} : { artifact: fake.result.artifact }),
      requestedReads: fake.result.requestedReads.map((item) => ({
        reason: item.reason,
        expectedEvidence: item.expectedEvidence,
        query: item.query,
      })),
      citedReadIds: fake.result.citedReadIds,
      unresolvedDependencies: fake.result.unresolvedDependencies.map((dependency) => ({
        description: dependency.description,
        requiredFor: dependency.requiredFor,
        disposition: dependency.disposition,
      })),
      reason: fake.result.reason,
      selfReview: fake.result.selfReview,
    })

    let capturedBody: Record<string, unknown> | undefined
    const fetchImpl = async (_url: string, init?: { body?: string }) => {
      capturedBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>
      return new Response(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: modelJson }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 120,
          output_tokens: 40,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 5,
        },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const adapter = new AnthropicMessagesModelAdapter(
      {
        ...defaultDeepSeekRuntimeConfig,
        apiProtocol: "anthropic_messages",
        jsonModeParameters,
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        maxAttempts: 1,
        maxSchemaRepairAttempts: 0,
      },
      { getSecret: () => Promise.resolve("anthropic-test-key") },
      new NodePromptResourceAdapter(promptRoot),
      fetchImpl,
    )

    const execution = await adapter.execute(request)
    expect(execution.result.outcome).toBe(fake.result.outcome)
    expect(execution.usage.inputTokens).toBeGreaterThan(0)
    expect(execution.usage.outputTokens).toBeGreaterThan(0)
    expect(capturedBody?.model).toBe("claude-sonnet-4-5")
    expect(typeof capturedBody?.max_tokens).toBe("number")
    expect(Array.isArray(capturedBody?.messages)).toBe(true)
    expect(typeof capturedBody?.system).toBe("string")
    if (jsonModeParameters === undefined) {
      expect(capturedBody?.output_config).toMatchObject({ format: { type: "json_schema", schema: expect.any(Object) } })
    } else {
      expect(capturedBody?.output_config).toEqual(JSON.parse(jsonModeParameters).output_config)
    }
    expect(capturedBody).not.toHaveProperty("response_format")
  })

  it.each([false, true])("offers and assembles native request_read over Anthropic Messages (stream=%s)", async (stream) => {
    const request = createRequest({ phase: "synopsis_discuss", promptRef: "v1:synopsis_discuss" })
    const args = JSON.stringify({ reads: [{ reason: "核对旧站台设定", expectedEvidence: "站台资料", query: {
      exactKeys: ["旧站台"], sourceKinds: ["reference"],
    } }] })
    let body: Record<string, unknown> | undefined
    const fetchImpl = async (_url: string, init?: { body?: string }) => {
      body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>
      if (stream) {
        const events = [
          { type: "message_start", message: { id: "msg_read", usage: { input_tokens: 10 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "我先核对资料。" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先核对资料。" } },
          { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool_read", name: "request_read", input: {} } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: args } },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
          { type: "message_stop" },
        ]
        const streamBody = new ReadableStream({ start(controller) {
          for (const event of events) controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
          controller.close()
        } })
        return new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({ id: "msg_read", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 4 },
        content: [{ type: "text", text: "我先核对资料。" }, { type: "tool_use", id: "tool_read", name: "request_read", input: JSON.parse(args) }],
      })
    }
    const adapter = new AnthropicMessagesModelAdapter({
      ...defaultDeepSeekRuntimeConfig, apiProtocol: "anthropic_messages", baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5", maxAttempts: 1, maxSchemaRepairAttempts: 0,
    }, { getSecret: () => Promise.resolve("test-key") }, new NodePromptResourceAdapter(promptRoot), fetchImpl)
    const partial = [] as string[]
    const execution = await adapter.execute(request, {
      outputMode: "text",
      discussToolNames: ["request_read"],
      ...(stream ? { onPartial: (event) => { if (event.contentDelta) partial.push(event.contentDelta) } } : {}),
    })
    expect((body?.tools as Array<{ name: string }>).map(tool => tool.name)).toEqual(["request_read"])
    expect(execution.result.outcome).toBe("request_read")
    expect(execution.result.artifact).toMatchObject({ assistantMessage: "我先核对资料。" })
    expect(execution.result.requestedReads).toMatchObject([{
      reason: "核对旧站台设定", expectedEvidence: "站台资料", query: { exactKeys: ["旧站台"], sourceKinds: ["reference"] },
    }])
    expect(execution.result.requestedReads[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    if (stream) expect(partial.join("")).toBe("我先核对资料。")
  })

  it.each([false, true])("returns a native ingestion Skill error and still delivers the phase (stream=%s)", async (stream) => {
    const base = createRequest()
    const request = { ...base, input: { ...base.input as object, workflow: "revision" } }
    const fake = await new FakeAiModelAdapter().execute(request)
    const prompts = new NodePromptResourceAdapter(promptRoot)
    const { prompt, skill } = await prepareIngestionPhase(prompts, request.phase)
    const id = "toolu_skill"
    const toolUse = { type: "tool_use", id, name: "load_skill", input: { skillId: skill!.id } }
    const final = { outcome: fake.result.outcome, artifact: fake.result.artifact,
      requestedReads: [], citedReadIds: [], unresolvedDependencies: [], reason: fake.result.reason, selfReview: fake.result.selfReview }
    const thinking = { type: "thinking", thinking: "需要核对细则。", signature: "signed-thought" }
    const rawRequests: Record<string, unknown>[] = []
    const adapter = new AnthropicMessagesModelAdapter({
      ...defaultDeepSeekRuntimeConfig, apiProtocol: "anthropic_messages", baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5", maxAttempts: 1, maxSchemaRepairAttempts: 0, thinkingModeEnabled: true, reasoningEffort: "high",
    }, { getSecret: () => Promise.resolve("test-key") }, prompts, async (_url, init) => {
      rawRequests.push(JSON.parse(init?.body ?? "{}"))
      const first = rawRequests.length === 1
      const text = JSON.stringify(final)
      if (!stream) return Response.json({ id: `msg_${rawRequests.length}`, stop_reason: first ? "tool_use" : "end_turn",
        usage: { input_tokens: 10, output_tokens: 4 }, content: first ? [thinking, toolUse] : [{ type: "text", text }] })
      const events = [
        { type: "message_start", message: { id: `msg_${rawRequests.length}`, usage: { input_tokens: 10 } } },
        ...(first ? [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinking.thinking } },
          { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: thinking.signature } },
          { type: "content_block_start", index: 1, content_block: { ...toolUse, input: {} } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(toolUse.input) } },
        ] : [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        ]),
        { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } })
    })
    const execution = await adapter.execute(request, { phasePrompt: prompt,
      ingestionSkill: { ...skill!, load: async () => { throw new Error("guide unavailable") } },
      ...(stream ? { onPartial: () => undefined } : {}) })
    expect(execution.result.outcome).toBe(fake.result.outcome)
    expect(execution.usage).toMatchObject({ modelCalls: 2, inputTokens: 20, outputTokens: 8 })
    expect(rawRequests[0]?.tools).toMatchObject([{ name: "load_skill",
      input_schema: { properties: { skillId: { enum: [skill!.id] } } } }])
    const messages = rawRequests[1]?.messages as Array<{ role: string; content: unknown }>
    expect(messages.at(-2)).toEqual({ role: "assistant", content: [thinking, toolUse] })
    expect(messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true,
      content: expect.stringContaining("skill_load_failed") }] })
    for (const wire of rawRequests) expect(JSON.stringify(wire)).toContain("沿用作者已确认提交的正文版本和范围")
  })

  it("createModelFromSelection routes anthropic_messages to Anthropic adapter", () => {
    const adapter = createModelFromSelection(promptRoot, {
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
      apiKey: "anthropic-key",
      apiProtocol: "anthropic_messages",
      contextWindowTokens: 200_000,
    })
    expect(adapter).toBeInstanceOf(AnthropicMessagesModelAdapter)
    expect(adapter.info.model).toBe("claude-sonnet-4-5")
  })

  it("merges system roles and keeps alternating user/assistant turns", async () => {
    const client = createAnthropicMessagesClient({
      baseUrl: "https://api.anthropic.com",
      getApiKey: () => Promise.resolve("key"),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init?.body ?? "{}") as {
          system?: string
          messages: Array<{ role: string; content: string }>
        }
        expect(body.system).toContain("sys-a")
        expect(body.system).toContain("sys-b")
        expect(body.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"])
        expect(body.messages[0]?.content).toContain("u1")
        expect(body.messages[0]?.content).toContain("u2")
        return new Response(JSON.stringify({
          id: "msg_merge",
          content: [{ type: "text", text: "{\"ok\":true}" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }), { status: 200, headers: { "content-type": "application/json" } })
      },
    })

    const response = await client.complete({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "sys-a" },
        { role: "system", content: "sys-b" },
        { role: "user", content: "u1" },
        { role: "user", content: "u2" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "u3" },
      ],
    })
    expect(response.content).toContain("ok")
  })
})

function createRequest(overrides: Partial<PhaseRequestEnvelope> = {}): PhaseRequestEnvelope {
  const projectId = randomUUID()
  const taskId = randomUUID()
  return {
    schemaVersion: 1,
    envelopeId: randomUUID(),
    projectId,
    taskId,
    turnId: randomUUID(),
    contextId: randomUUID(),
    scopeId: randomUUID(),
    phase: "interpret",
    protocolVersion: PROTOCOL_VERSION,
    promptRef: "v1:interpret",
    promptDigest: "prompt-digest",
    contextViewRef: "context-digest",
    committedReadIds: [],
    visiblePendingIds: [],
    remainingBudget: {
      maxCalls: 12,
      remainingCalls: 12,
      maxInputTokens: 1000,
      remainingInputTokens: 1000,
      maxOutputTokens: 1000,
      remainingOutputTokens: 1000,
      deadlineAtMs: Date.now() + 10_000,
    },
    input: {
      workflow: "turn",
      userInput: "test",
      chapterSequence: 1,
      sourceId: randomUUID(),
      sourceUnitIds: [],
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    },
    ...overrides,
  }
}
