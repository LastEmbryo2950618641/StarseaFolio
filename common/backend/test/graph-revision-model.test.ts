import { randomUUID } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { PROTOCOL_VERSION, type GraphRevisionModelActivity, type PhaseRequestEnvelope, type VisibleModelContextMessage } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { createGraphRevisionModel } from "../src/application/chapters/graph-revision-model.js"
import { FakeAiModelAdapter } from "../src/infrastructure/models/fake-ai-model-adapter.js"

const request = (): PhaseRequestEnvelope => ({
  schemaVersion: 1, protocolVersion: PROTOCOL_VERSION, projectId: randomUUID(), taskId: randomUUID(), turnId: randomUUID(),
  scopeId: randomUUID(), contextId: randomUUID(), envelopeId: randomUUID(), phase: "interpret", promptRef: "v1:interpret",
  promptDigest: "test", contextViewRef: "test", committedReadIds: [], visiblePendingIds: [],
  remainingBudget: { maxCalls: 10, remainingCalls: 10, maxInputTokens: 10000, remainingInputTokens: 10000,
    maxOutputTokens: 10000, remainingOutputTokens: 10000, deadlineAtMs: Date.now() + 60000 },
  input: { workflow: "revision", userInput: "Revised chapter", chapterSequence: 1, sourceUnitIds: [], phaseRunIds: [], readEvidence: [], retrievalGaps: [], artifacts: {} },
})

describe("graph revision model", () => {
  it("forwards compressContext so graph sync can fold long context", async () => {
    const fake = new FakeAiModelAdapter()
    const compressContext = vi.fn<NonNullable<AIModelPort["compressContext"]>>((input) => fake.compressContext(input))
    const wrapped = createGraphRevisionModel({ info: fake.info, execute: fake.execute.bind(fake), compressContext }, () => undefined)
    expect(wrapped.compressContext).toBeTypeOf("function")
    const result = await wrapped.compressContext!({ texts: ["old chapter history"] })
    expect(compressContext).toHaveBeenCalledOnce()
    expect(result.summary.length).toBeGreaterThan(0)
  })

  it("omits compressContext when the inner model lacks it", () => {
    const fake = new FakeAiModelAdapter()
    const wrapped = createGraphRevisionModel({ info: fake.info, execute: fake.execute.bind(fake) }, () => undefined)
    expect(wrapped.compressContext).toBeUndefined()
  })

  it("forwards the Pi author model so chapter ingest can keep one append-only session", () => {
    const fake = new FakeAiModelAdapter()
    const authorModel = { model: {}, streamFn: () => undefined, thinkingLevel: "off" } as unknown as NonNullable<AIModelPort["authorModel"]>
    const wrapped = createGraphRevisionModel({ info: fake.info, authorModel, execute: fake.execute.bind(fake) }, () => undefined)
    expect(wrapped.authorModel).toBe(authorModel)
  })

  it("keeps canonical prose, rules and this task while projecting out other phase exchanges", async () => {
    const input = request()
    const messages: VisibleModelContextMessage[] = ["system_rules", "canonical_chapter", "chapter_revision", "phase_request", "phase_response", "phase_instruction"].map((kind, sequence) => ({
      messageId: randomUUID(), sequence, role: "user", kind: kind as VisibleModelContextMessage["kind"], content: kind, taskId: "old-task",
    }))
    messages.push({ messageId: randomUUID(), sequence: 6, role: "user", kind: "phase_request", taskId: input.taskId, content: "current task" })
    const fake = new FakeAiModelAdapter()
    const execute = vi.fn<AIModelPort["execute"]>((req, options) => {
      expect(options?.contextMessages?.map((message) => message.content)).toEqual(["system_rules", "canonical_chapter", "chapter_revision", "current task"])
      expect(options?.contextChainId).toContain(input.taskId)
      return fake.execute(req)
    })
    await createGraphRevisionModel({ info: fake.info, execute }, () => undefined).execute(input, { contextMessages: messages, contextChainId: "shared-chain" })
    expect(messages).toHaveLength(7)
    expect(execute).toHaveBeenCalledOnce()
  })

  it("reports streamed activity and repair attempts, and clears activity on completion", async () => {
    const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
    const fake = new FakeAiModelAdapter()
    await createGraphRevisionModel({ execute: (req, options) => {
      options?.onPartial?.({ reasoningDelta: "thinking" })
      options?.onSchemaRepair?.()
      options?.onPartial?.({ contentDelta: "{}" })
      return fake.execute(req)
    } }, updates).execute(request())
    expect(updates.mock.calls.map(([activity]) => activity?.stage)).toEqual(["waiting", "thinking", "repairing", "responding", undefined])
    expect(updates.mock.calls[3]?.[0]).toMatchObject({ attempt: 2, contentCharacters: 2 })
  })

  it("resets counts and first-token grace on retry, ignoring late deltas even in the abort tick", async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
      const forward = vi.fn()
      const execute = vi.fn<AIModelPort["execute"]>(() => new Promise<never>(() => undefined))
      const pending = createGraphRevisionModel({ execute }, updates, { idleTimeoutMs: 1000, firstTokenTimeoutMs: 5000 })
        .execute(request(), { signal: controller.signal, onPartial: forward })
      const rejection = expect(pending).rejects.toThrow("user cancelled")
      const partial = execute.mock.calls[0]![1]!.onPartial!
      await vi.advanceTimersByTimeAsync(4000)
      partial({ reasoningDelta: "旧思考", contentDelta: "旧正文" })
      partial({ resetAttempt: true })
      await vi.advanceTimersByTimeAsync(4000)
      expect(updates.mock.calls.at(-1)?.[0]).toMatchObject({ stage: "waiting", attempt: 2, reasoningCharacters: 0, contentCharacters: 0 })
      partial({ contentDelta: "{}" })
      expect(updates.mock.calls.at(-1)?.[0]).toMatchObject({ stage: "responding", attempt: 2, reasoningCharacters: 0, contentCharacters: 2 })
      controller.abort(new Error("user cancelled"))
      partial({ resetAttempt: true })
      partial({ contentDelta: "late" })
      await rejection
      expect(forward.mock.calls.map(([p]) => p)).toEqual([{ reasoningDelta: "旧思考", contentDelta: "旧正文" }, { resetAttempt: true }, { contentDelta: "{}" }])
      expect(updates).toHaveBeenLastCalledWith(undefined)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it("ends a stalled provider even if it ignores cancellation, without late activity", async () => {
    vi.useFakeTimers()
    try {
      const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
      const stalled = vi.fn(() => new Promise<never>(() => undefined))
      const pending = createGraphRevisionModel({ execute: stalled }, updates, {
        idleTimeoutMs: 1000,
        firstTokenTimeoutMs: 1000,
      }).execute(request())
      const rejection = expect(pending).rejects.toThrow("未返回首包数据")
      await vi.advanceTimersByTimeAsync(1001)
      await rejection
      expect(stalled).toHaveBeenCalledOnce()
      expect(updates).toHaveBeenLastCalledWith(undefined)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it("allows a slow first token beyond the mid-stream idle window", async () => {
    vi.useFakeTimers()
    try {
      let partial: ((delta: { contentDelta: string }) => void) | undefined
      const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
      const fake = new FakeAiModelAdapter()
      const pending = createGraphRevisionModel({ execute: (req, options) => {
        partial = options?.onPartial
        return new Promise((resolve, reject) => {
          const onAbort = (): void => { reject(options?.signal?.reason) }
          options?.signal?.addEventListener("abort", onAbort, { once: true })
          const finish = (): void => {
            options?.signal?.removeEventListener("abort", onAbort)
            void fake.execute(req).then(resolve, reject)
          }
          ;(globalThis as { __finishGraphRevision?: () => void }).__finishGraphRevision = finish
        })
      } }, updates, {
        idleTimeoutMs: 1000,
        firstTokenTimeoutMs: 5000,
      }).execute(request())

      await vi.advanceTimersByTimeAsync(2500)
      expect(updates.mock.calls.at(-1)?.[0]).toMatchObject({ stage: "waiting" })
      partial?.({ contentDelta: "{" })
      expect(updates.mock.calls.at(-1)?.[0]).toMatchObject({ stage: "responding" })
      await vi.advanceTimersByTimeAsync(900)
      partial?.({ contentDelta: "}" })
      ;(globalThis as { __finishGraphRevision?: () => void }).__finishGraphRevision?.()
      await pending
      expect(updates).toHaveBeenLastCalledWith(undefined)
    } finally {
      delete (globalThis as { __finishGraphRevision?: () => void }).__finishGraphRevision
      vi.useRealTimers()
    }
  })

  it("uses the shorter idle window after the first token arrives", async () => {
    vi.useFakeTimers()
    try {
      let partial: ((delta: { contentDelta: string }) => void) | undefined
      const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
      const pending = createGraphRevisionModel({ execute: (_req, options) => {
        partial = options?.onPartial
        return new Promise<never>(() => undefined)
      } }, updates, {
        idleTimeoutMs: 1000,
        firstTokenTimeoutMs: 5000,
      }).execute(request())
      const rejection = expect(pending).rejects.toThrow("未返回数据")
      await vi.advanceTimersByTimeAsync(500)
      partial?.({ contentDelta: "a" })
      await vi.advanceTimersByTimeAsync(1001)
      await rejection
      expect(updates).toHaveBeenLastCalledWith(undefined)
    } finally { vi.useRealTimers() }
  })

  it("resets the inactivity deadline on each chunk and respects user cancellation", async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      let partial: ((delta: { contentDelta: string }) => void) | undefined
      const updates = vi.fn<(activity: GraphRevisionModelActivity | undefined) => void>()
      const pending = createGraphRevisionModel({ execute: (_req, options) => {
        partial = options?.onPartial
        return new Promise<never>(() => undefined)
      } }, updates, { idleTimeoutMs: 1000, firstTokenTimeoutMs: 1000 }).execute(request(), { signal: controller.signal })
      const rejection = expect(pending).rejects.toThrow("user cancelled")
      await vi.advanceTimersByTimeAsync(800)
      partial?.({ contentDelta: "a" })
      await vi.advanceTimersByTimeAsync(800)
      expect(updates.mock.calls.at(-1)?.[0]).toMatchObject({ stage: "responding" })
      controller.abort(new Error("user cancelled"))
      await rejection
      partial?.({ contentDelta: "late data" })
      expect(updates).toHaveBeenLastCalledWith(undefined)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
