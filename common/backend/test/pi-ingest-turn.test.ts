import { randomUUID } from "node:crypto"

import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type ModelContextMessage, type PhaseRequestEnvelope } from "@starseafolio/contracts"
import { describe, expect, it } from "vitest"

import { restorePiIngestHistory, runPiIngestPhase } from "../src/application/chapters/pi-ingest-turn.js"
import type { AuthorModelBinding } from "../src/application/turns/ports/ai-model-port.js"

function request(phase: PhaseRequestEnvelope["phase"], taskId: string, turnId: string, body: string): PhaseRequestEnvelope {
  return {
    schemaVersion: 1,
    protocolVersion: PROTOCOL_VERSION,
    projectId: randomUUID(),
    taskId,
    turnId,
    scopeId: randomUUID(),
    contextId: randomUUID(),
    envelopeId: randomUUID(),
    phase,
    promptRef: `v1:${phase}`,
    promptDigest: "prompt",
    contextViewRef: "context",
    committedReadIds: [],
    visiblePendingIds: [],
    remainingBudget: {
      maxCalls: 12, remainingCalls: 12, maxInputTokens: 100_000, remainingInputTokens: 100_000,
      maxOutputTokens: 8_000, remainingOutputTokens: 8_000, deadlineAtMs: Date.now() + 60_000,
    },
    input: {
      workflow: "revision",
      userInput: body,
      chapterSequence: 1,
      sourceUnitIds: [],
      phaseRunIds: [],
      readEvidence: [],
      retrievalGaps: [],
      artifacts: {},
    },
  }
}

function binding(respond: (context: { messages: readonly { role: string; content?: unknown }[] }) => ReturnType<typeof fauxAssistantMessage>): AuthorModelBinding {
  const provider = createFauxCore({ tokensPerSecond: 0 })
  return {
    model: provider.getModel(),
    thinkingLevel: "off",
    streamFn(model, context, options) {
      provider.appendResponses([() => respond(context)])
      return provider.streamSimple(model, context, options)
    },
  }
}

describe("Pi ingest turn", () => {
  it.each(["error", "aborted"] as const)("keeps the reason but never restores partial ingest calls on %s", async stopReason => {
    const partial = fauxAssistantMessage(fauxToolCall("submit_phase_result", { reason: "未完成入库" }),
      { stopReason, errorMessage: "read ECONNABORTED" })
    const req = request("settings_extraction", randomUUID(), randomUUID(), "灯亮了。")
    const history: ModelContextMessage[] = []
    await expect(runPiIngestPhase({ binding: binding(() => partial), request: req, history,
      systemPrompt: "入库", phasePrompt: "抽取", now: Date.now,
      async persist(rows) {
        for (const row of rows) history.push({ ...row, sequence: history.length, messageId: randomUUID(), chainId: req.contextId,
          projectId: req.projectId, createdAtMs: Date.now(), tokenEstimate: 1, contentDigest: "test" })
      },
    })).rejects.toThrow("read ECONNABORTED")
    const last = history.at(-1)!
    expect(JSON.parse(last.content!)).toMatchObject({ stopReason, errorMessage: "read ECONNABORTED", content: [] })
    expect(restorePiIngestHistory([...history, { ...last, content: JSON.stringify(partial) }]).map(m => m.role)).toEqual(["user", "user"])
  })

  it("appends the next ingest phase onto the same Pi transcript instead of rebuilding the chapter body", async () => {
    const taskId = randomUUID()
    const turnId = randomUUID()
    const body = "雨夜里，旧站台尽头亮起一盏无人认领的灯。"
    const history: ModelContextMessage[] = []
    const transcripts: string[][] = []
    const author = binding((context) => {
      transcripts.push(context.messages.map((message) => JSON.stringify(message)))
      const last = context.messages.at(-1)
      if (last?.role === "toolResult") return fauxAssistantMessage("已提交")
      const workStyle = context.messages.some((message) => JSON.stringify(message).includes("work_style_revision"))
      return fauxAssistantMessage(fauxToolCall("submit_phase_result", workStyle ? {
        outcome: "continue",
        artifact: { summary: "正文无明显新文风可融", sections: [], finalSelfReview: "无需合并文风。" },
        requestedReads: [],
        citedReadIds: [],
        unresolvedDependencies: [],
        reason: "文风修订完成",
        selfReview: "已核对正文",
      } : {
        outcome: "continue",
        artifact: { summary: "本轮没有新增设定。", proposals: [], finalSelfReview: "无需落盘。" },
        requestedReads: [],
        citedReadIds: [],
        unresolvedDependencies: [],
        reason: "设定抽取完成",
        selfReview: "已核对正文",
        finalSelfReview: "无需落盘。",
      }), { stopReason: "toolUse" })
    })

    const persist = async (drafts: readonly { role: ModelContextMessage["role"]; kind: ModelContextMessage["kind"]; content?: string; taskId?: string; turnId?: string; phase?: ModelContextMessage["phase"] }[]) => {
      for (const draft of drafts) {
        history.push({
          messageId: randomUUID(),
          chainId: randomUUID(),
          projectId: randomUUID(),
          sequence: history.length,
          role: draft.role,
          kind: draft.kind,
          content: draft.content ?? "",
          contentDigest: "digest",
          tokenEstimate: 1,
          createdAtMs: Date.now(),
          ...(draft.taskId === undefined ? {} : { taskId: draft.taskId }),
          ...(draft.turnId === undefined ? {} : { turnId: draft.turnId }),
          ...(draft.phase === undefined ? {} : { phase: draft.phase }),
        })
      }
    }

    const first = await runPiIngestPhase({
      binding: author,
      request: request("settings_extraction", taskId, turnId, body),
      history,
      systemPrompt: "稳定的入库系统提示",
      phasePrompt: "当前步骤：settings_extraction",
      persist,
      now: () => Date.now(),
    })
    expect(first.result.outcome).toBe("continue")
    expect(first.result.phase).toBe("settings_extraction")
    expect(history.some((message) => message.content?.includes(body))).toBe(true)

    const secondRequest = request("work_style_revision", taskId, turnId, body)
    const second = await runPiIngestPhase({
      binding: author,
      request: secondRequest,
      history,
      systemPrompt: "稳定的入库系统提示",
      phasePrompt: "当前步骤：work_style_revision",
      persist,
      now: () => Date.now(),
    })
    expect(second.result.phase).toBe("work_style_revision")

    const contentOf = (entry: string) => {
      const message = JSON.parse(entry) as { role: string; content?: unknown }
      return { role: message.role, content: message.content }
    }
    const firstTranscript = (transcripts[0] ?? []).map(contentOf)
    const secondTranscript = (transcripts.find((entry, index) => index > 0 && entry.some((message) => message.includes("work_style_revision"))) ?? []).map(contentOf)
    expect(secondTranscript.length).toBeGreaterThan(firstTranscript.length)
    expect(secondTranscript.slice(0, firstTranscript.length)).toEqual(firstTranscript)
    expect(secondTranscript.filter((message) => JSON.stringify(message).includes(body))).toHaveLength(1)
  })
})
