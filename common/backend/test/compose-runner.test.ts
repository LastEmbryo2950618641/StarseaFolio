import { describe, expect, it } from "vitest"

import { COMPOSE_TAGS } from "@starseafolio/prompt-contracts"
import { runComposeTurn } from "../src/application/chapters/compose-runner.js"
import { composeProgressForEvent } from "../src/application/chapters/compose-stage.js"

describe("compose runner", () => {
  it("discards completed stages and an open tag from a failed stream before replaying", async () => {
    const text = "<compose-synopsis>新梗概</compose-synopsis>\n<compose-outline>新细纲</compose-outline>\n<compose-draft>新正文</compose-draft>"
    const visible: unknown[] = []
    let resets = 0
    const result = await runComposeTurn({
      model: { execute: async (_request, options) => {
        options?.onPartial?.({ contentDelta: "<compose-synopsis>旧梗概</compose-synopsis>\n<compose-outl" })
        options?.onPartial?.({ resetAttempt: true })
        options?.onPartial?.({ contentDelta: text })
        return { result: { artifact: { assistantMessage: text } } } as never
      } },
      request: { phase: "synopsis_discuss" } as never,
      phasePrompt: { ref: "test", version: "v1", digest: "x", text: "compose" },
      onPartial: partial => {
        if (partial.resetAttempt) {
          expect(visible.length).toBeGreaterThan(0)
          visible.length = 0
          resets++
        }
      },
      onStage: event => visible.push(event),
    })
    expect(resets).toBe(1)
    expect(visible).toEqual(result.events)
    expect(result.events.map(composeProgressForEvent).filter(Boolean)).toHaveLength(6)
    expect(result.artifact).toMatchObject({ synopsisBody: "新梗概", outlineBody: "新细纲" })
    expect(JSON.stringify(result)).not.toContain("旧梗概")
  })

  it("streams tags into stage events and returns a parsed artifact", async () => {
    const chunks = [
      `${COMPOSE_TAGS.synopsisStart}\n梗概\n${COMPOSE_TAGS.synopsisEnd}\n`,
      `<compose-outl`,
      `ine>\n细纲\n${COMPOSE_TAGS.outlineEnd}\n${COMPOSE_TAGS.draftStart}\n# 第一章\n正文\n${COMPOSE_TAGS.draftEnd}`,
    ]
    const stageEvents: string[] = []
    const result = await runComposeTurn({
      model: {
        execute: async (_request, options) => {
          for (const chunk of chunks) options?.onPartial?.({ contentDelta: chunk })
          return {
            result: { artifact: { assistantMessage: chunks.join("") } },
            usage: { inputTokens: 10, outputTokens: 20, latencyMs: 1 },
          } as never
        },
      },
      request: { phase: "synopsis_discuss" } as never,
      phasePrompt: { ref: "test", version: "v1", digest: "x", text: "compose" },
      onStage: (event) => {
        const progress = composeProgressForEvent(event)
        if (progress !== undefined) stageEvents.push(`${progress.stage}:${progress.status}`)
      },
    })
    expect(result.artifact.synopsisBody).toBe("梗概")
    expect(result.artifact.outlineBody).toBe("细纲")
    expect(result.artifact.chapterDraftProposal?.heading).toBe("第一章")
    expect(stageEvents).toEqual([
      "synopsis_discuss:running",
      "synopsis_discuss:done",
      "outline_discuss:running",
      "outline_discuss:done",
      "draft_discuss:running",
      "draft_discuss:done",
    ])
  })
})
