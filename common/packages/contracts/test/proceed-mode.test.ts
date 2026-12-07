import { describe, expect, it } from "vitest"

import {
  DEFAULT_CUSTOM_PROCEED_GATES,
  resolveDiscussPipelineStage,
  resolveDiscussProceedMode,
  resolveProceedAutonomy,
  resolveProceedNextChapterAutonomy,
  synopsisConversationSendPayloadSchema,
  synopsisConversationSendResultSchema,
  synopsisConversationStreamSnapshotSchema,
} from "../src/index.js"

const projectId = "00000000-0000-4000-8000-000000000010"
const workspaceRootRef = "C:\\Worldseed\\Proceed"

describe("discuss proceed mode contracts", () => {
  it("defaults missing proceedMode to single and maps legacy batchProceed", () => {
    expect(resolveDiscussProceedMode({})).toBe("single")
    expect(resolveDiscussProceedMode({ batchProceed: true })).toBe("batch")
    expect(resolveDiscussProceedMode({ batchProceed: false })).toBe("precise")
    expect(resolveDiscussProceedMode({ proceedMode: "precise", batchProceed: true })).toBe("precise")
  })

  it("resolves per-stage autonomy for single / precise / batch / custom", () => {
    expect(resolveProceedAutonomy({ mode: "precise", stage: "synopsis_discuss" })).toBe(false)
    expect(resolveProceedAutonomy({ mode: "single", stage: "synopsis_discuss" })).toBe(true)
    expect(resolveProceedAutonomy({ mode: "single", stage: "body_discuss" })).toBe(false)
    expect(resolveProceedAutonomy({ mode: "single", stage: "chapter_requirements" })).toBe(false)
    expect(resolveProceedAutonomy({ mode: "batch", stage: "body_discuss" })).toBe(true)
    expect(resolveProceedAutonomy({
      mode: "custom",
      stage: "body_discuss",
      customGates: { ...DEFAULT_CUSTOM_PROCEED_GATES, body_discuss: true },
    })).toBe(true)
    expect(resolveProceedAutonomy({
      mode: "custom",
      stage: "body_discuss",
      customGates: { ...DEFAULT_CUSTOM_PROCEED_GATES, body_discuss: false },
    })).toBe(false)
    expect(resolveProceedAutonomy({
      mode: "batch",
      stage: "synopsis_discuss",
      agentMode: "plan",
    })).toBe(false)
  })

  it("only auto-continues next chapter in batch or fully-auto custom", () => {
    expect(resolveProceedNextChapterAutonomy({ mode: "single" })).toBe(false)
    expect(resolveProceedNextChapterAutonomy({ mode: "precise" })).toBe(false)
    expect(resolveProceedNextChapterAutonomy({ mode: "batch" })).toBe(true)
    expect(resolveProceedNextChapterAutonomy({
      mode: "custom",
      customGates: DEFAULT_CUSTOM_PROCEED_GATES,
    })).toBe(false)
    expect(resolveProceedNextChapterAutonomy({
      mode: "custom",
      customGates: {
        chapter_requirements: true,
        synopsis_discuss: true,
        outline_discuss: true,
        draft_discuss: true,
        body_discuss: true,
      },
    })).toBe(true)
  })

  it("preserves a manual scene verbatim, trims ordinary answers and rejects mixed or unbound actions", () => {
    const text = " \n　　她挪开了椅子。\n  "
    const payload = { projectId, workspaceRootRef, message: text }
    const binding = { sessionId: projectId, chapterSequence: 1, questionId: "q" }
    const save = { ...binding, kind: "save", expectedVersionId: null }
    expect(synopsisConversationSendPayloadSchema.parse(payload).message).toBe(text.trim())
    expect(synopsisConversationSendPayloadSchema.parse({ ...payload, setupAction: save }).message).toBe(text)
    for (const mixed of [{ setupAnswerTo: "q" }, { automation: "batch_chapter" }, { preciseAction: "publish" }, { batchProceed: true }]) {
      expect(synopsisConversationSendPayloadSchema.safeParse({ ...payload, setupAction: save, ...mixed }).success).toBe(false)
    }
    for (const setupAction of [{ ...binding, kind: "save" }, { ...save, expectedVersionId: projectId }, { ...save, chapterSequence: 0 }]) {
      expect(synopsisConversationSendPayloadSchema.safeParse({ ...payload, setupAction }).success).toBe(false)
    }
    expect(synopsisConversationSendPayloadSchema.safeParse({ ...payload, message: "  \n", setupAction: save }).success).toBe(false)
  })

  it("does not let a host continuation carry an author decision", () => {
    const payload = { projectId, workspaceRootRef, message: "继续", autoContinued: true }
    expect(synopsisConversationSendPayloadSchema.parse(payload).autoContinued).toBe(true)
    expect(synopsisConversationSendPayloadSchema.parse({ ...payload, automation: "batch_chapter" }).automation).toBe("batch_chapter")
    for (const extra of [{ setupAnswerTo: "q" }, { preciseAction: "start_compose" }, { publishDraftVersionId: projectId },
      { setupAction: { kind: "resume", sessionId: projectId, chapterSequence: 1, questionId: "q" } },
      { discussWriteDecision: { confirmationId: projectId, decision: "approve" } }]) {
      expect(synopsisConversationSendPayloadSchema.safeParse({ ...payload, ...extra }).success).toBe(false)
    }
  })

  it("接收讨论确认模式，拒绝旧模式作为确认模式", () => {
    const payload = { projectId, workspaceRootRef, message: "继续讨论第一章" }
    for (const confirmationMode of ["user_key", "user_all"]) {
      const parsed = synopsisConversationSendPayloadSchema.parse({ ...payload, confirmationMode })
      expect(parsed.confirmationMode).toBe(confirmationMode)
      expect(parsed).not.toHaveProperty("agentMode")
      expect(parsed).not.toHaveProperty("proceedMode")
    }
    for (const confirmationMode of ["auto", "plan", "accept_edits", "precise", "batch"]) {
      expect(synopsisConversationSendPayloadSchema.safeParse({ ...payload, confirmationMode }).success).toBe(false)
    }
    const decision = synopsisConversationSendPayloadSchema.parse({
      ...payload,
      discussWriteDecision: {
        confirmationId: "00000000-0000-4000-8000-000000000011",
        decision: "approve",
      },
    })
    expect(decision.discussWriteDecision).toEqual({
      confirmationId: "00000000-0000-4000-8000-000000000011",
      decision: "approve",
    })
  })

  it("accepts proceedMode on send payload and migrates legacy batchProceed", () => {
    const withMode = synopsisConversationSendPayloadSchema.parse({
      projectId,
      workspaceRootRef,
      message: "继续写第一章",
      proceedMode: "single",
    })
    expect(withMode.proceedMode).toBe("single")

    const legacy = synopsisConversationSendPayloadSchema.parse({
      projectId,
      workspaceRootRef,
      message: "继续写第一章",
      batchProceed: true,
    })
    expect(legacy.batchProceed).toBe(true)
    expect(resolveDiscussProceedMode(legacy)).toBe("batch")

    const custom = synopsisConversationSendPayloadSchema.parse({
      projectId,
      workspaceRootRef,
      message: "继续写第一章",
      proceedMode: "custom",
      customProceedGates: {
        ...DEFAULT_CUSTOM_PROCEED_GATES,
        body_discuss: true,
      },
    })
    expect(custom.customProceedGates?.body_discuss).toBe(true)
  })

  it("derives pipeline stage from durable materials, not from discussion alone", () => {
    // 新章要求 → 梗概 → 细纲 → 草稿 → 正文确认（材料入库驱动「当前」）
    expect(resolveDiscussPipelineStage({
      synopsisReady: false,
      outlineReady: false,
      draftReady: false,
    })).toBe("chapter_requirements")
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: false,
      draftReady: false,
    })).toBe("synopsis_discuss")
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: true,
      draftReady: false,
    })).toBe("outline_discuss")
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: true,
      draftReady: true,
    })).toBe("draft_discuss")
    // Draft waiting for publish confirm stays on draft — not body confirm yet.
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: true,
      draftReady: true,
      awaitingBodyConfirm: true,
    })).toBe("draft_discuss")
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: true,
      draftReady: true,
      bodyIngestStarted: true,
    })).toBe("body_discuss")
    expect(resolveDiscussPipelineStage({
      synopsisReady: true,
      outlineReady: true,
      draftReady: true,
      chapterPublished: true,
    })).toBe("body_discuss")
  })

  it("carries proceedProgress on stream snapshot and send result", () => {
    const stream = synopsisConversationStreamSnapshotSchema.parse({
      status: "running",
      updatedAtMs: 1,
      proceedProgress: { stage: "outline_discuss", status: "running" },
    })
    expect(stream.proceedProgress).toEqual({ stage: "outline_discuss", status: "running" })

    const result = synopsisConversationSendResultSchema.pick({ proceedProgress: true }).parse({
      proceedProgress: { stage: "body_discuss", status: "waiting" },
    })
    expect(result.proceedProgress?.status).toBe("waiting")
  })
})
