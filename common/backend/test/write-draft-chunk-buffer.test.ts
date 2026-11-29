import { describe, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"

import { SynopsisConversationService } from "../src/application/chapters/synopsis-conversation-service.js"
import type { SynopsisToolContext } from "../src/application/chapters/synopsis-workflow-tools.js"

/**
 * Drive private acceptWriteDraftChunk via a thin subclass harness.
 * Ensures chunk sequencing and single finalize without a full discuss loop.
 */
class ChunkHarness extends SynopsisConversationService {
  async accept(
    request: SynopsisToolContext & {
      body: string
      heading?: string
      chunkIndex?: number
      done?: boolean
    },
    buffer: Readonly<{ chunks: readonly string[]; heading?: string; nextIndex: number }> | undefined,
  ) {
    let current = buffer
    const result = await (this as unknown as {
      acceptWriteDraftChunk: (input: {
        request: typeof request
        buffer: typeof buffer
        setBuffer: (next: typeof buffer) => void
      }) => Promise<{
        notices: readonly string[]
        chunk?: { index: number; nextIndex: number; receivedChars: number; done: boolean }
        body?: string
        heading?: string
        draftVersionId?: string
      }>
    }).acceptWriteDraftChunk({
      request,
      buffer: current,
      setBuffer: (next) => { current = next },
    })
    return { result, buffer: current }
  }
}

describe("write_draft chunk buffer", () => {
  it("accumulates chunks then finalizes one draft body", async () => {
    const executeWrite = vi.fn(async (input: { body: string; heading?: string }) => ({
      revisionTaskId: "rev",
      chapterId: "ch",
      draftVersionId: "v1",
      draftLabel: "v1",
      heading: input.heading ?? "正文",
      body: input.body,
      chapterSequence: 1,
      notices: ["已追加草稿版本 v1。"],
    }))
    const harness = new ChunkHarness({
      createId: () => randomUUID(),
      now: () => Date.now(),
    } as never)
    ;(harness as unknown as { executeWriteDraftTool: typeof executeWrite }).executeWriteDraftTool = executeWrite

    const context = {
      projectId: randomUUID(),
      workspaceRootRef: "ws",
      sessionId: randomUUID(),
      chapterSequence: 1,
      model: { execute: vi.fn() },
    } as SynopsisToolContext

    const first = await harness.accept({
      ...context,
      body: "第一块。",
      heading: "雨夜",
      chunkIndex: 0,
      done: false,
    }, undefined)
    expect(first.result.chunk).toMatchObject({ index: 0, done: false, nextIndex: 1 })
    expect(first.result.draftVersionId).toBeUndefined()
    expect(executeWrite).not.toHaveBeenCalled()

    const second = await harness.accept({
      ...context,
      body: "第二块。",
      chunkIndex: 1,
      done: true,
    }, first.buffer)
    expect(second.result.chunk).toMatchObject({ done: true })
    expect(second.result.body).toBe("第一块。第二块。")
    expect(executeWrite).toHaveBeenCalledWith(expect.objectContaining({
      body: "第一块。第二块。",
      heading: "雨夜",
    }))
    expect(second.buffer).toBeUndefined()
  })

  it("rejects out-of-order chunkIndex without writing", async () => {
    const executeWrite = vi.fn()
    const harness = new ChunkHarness({
      createId: () => randomUUID(),
      now: () => Date.now(),
    } as never)
    ;(harness as unknown as { executeWriteDraftTool: typeof executeWrite }).executeWriteDraftTool = executeWrite

    const context = {
      projectId: randomUUID(),
      workspaceRootRef: "ws",
      sessionId: randomUUID(),
      chapterSequence: 1,
      model: { execute: vi.fn() },
    } as SynopsisToolContext

    await expect(harness.accept({
      ...context,
      body: "错序",
      chunkIndex: 2,
      done: false,
    }, { chunks: ["第一块。"], nextIndex: 1 })).rejects.toThrow(/序号应为 1/)
    expect(executeWrite).not.toHaveBeenCalled()
  })
})
