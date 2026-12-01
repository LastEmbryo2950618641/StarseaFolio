import type { PhaseRequestEnvelope } from "@starseafolio/contracts"
import { parseComposeDocument } from "@starseafolio/prompt-contracts"
import { synopsisConversationStreamHub } from "../../src/application/chapters/synopsis-conversation-stream-hub.js"
import type {
  AIModelPort,
  ModelExecutionOptions,
  PhaseModelExecution,
} from "../../src/application/turns/ports/ai-model-port.js"

type WriteToolCall = Readonly<{
  name: "write_synopsis" | "write_outline" | "write_draft"
  action: "describe" | "invoke"
  arguments?: string
}>

const WRITE_TOOL_NAMES = new Set(["write_synopsis", "write_outline", "write_draft"])

/** Satisfy the discuss todo gate the way scripted fixtures do via modelReply. */
function seedFixtureTodos(projectId: string): void {
  synopsisConversationStreamHub.setTodos(projectId, [
    { id: "write", content: "核对用户本轮要求", status: "completed" },
  ], Date.now())
}

/**
 * Wrap a fixture model so legacy artifact-shaped synopsis_discuss replies are
 * delivered as sequential write_* tool requests (then a short final message).
 */
export function textFixtureModel(model: AIModelPort): AIModelPort {
  let pendingTurnId: string | undefined
  let pendingTools: WriteToolCall[] = []
  let pendingFinal: Readonly<{
    assistantMessage: string
    extras: Record<string, unknown>
  }> | undefined

  return {
    ...model,
    execute: async (request, options) => {
      if (request.phase !== "synopsis_discuss") return model.execute(request, options)
      if (pendingTurnId !== request.turnId) {
        pendingTurnId = request.turnId
        pendingTools = []
        pendingFinal = undefined
      }

      if (pendingTools.length > 0) {
        const next = pendingTools.shift()!
        seedFixtureTodos(request.projectId)
        return toolContinueExecution(request, next, pendingFinal?.assistantMessage ?? "正在写入。")
      }
      if (pendingFinal !== undefined) {
        const final = pendingFinal
        pendingFinal = undefined
        return plainTextExecution(request, {
          assistantMessage: final.assistantMessage,
          finalSelfReview: "纯文本讨论响应。",
          ...final.extras,
        }, options)
      }

      const execution = await model.execute(request, options)
      const artifact = execution.result.artifact
      if (artifact === null || typeof artifact !== "object") return execution
      const record = artifact as Record<string, unknown>
      if (typeof record.assistantMessage !== "string") return execution
      if ("toolRequest" in record && record.toolRequest !== undefined) {
        const toolName = (record.toolRequest as { name?: string }).name
        if (typeof toolName === "string" && WRITE_TOOL_NAMES.has(toolName)) {
          seedFixtureTodos(request.projectId)
        }
        return execution
      }

      const fromFields = extractWriteToolQueue(record)
      const queued = fromFields.tools.length > 0
        ? fromFields
        : extractWriteToolsFromTaggedMessage(String(record.assistantMessage ?? ""))
      if (queued.tools.length === 0) {
        const passthrough: Record<string, unknown> = {
          assistantMessage: fixtureDiscussText(record),
          finalSelfReview: typeof record.finalSelfReview === "string"
            ? record.finalSelfReview
            : "纯文本讨论响应。",
        }
        // Keep write-intent / choices so host repair loops still see a claimed write
        // that omitted the body (legacy fixtures that assert the retry path).
        if (record.planningWriteIntent !== undefined) {
          passthrough.planningWriteIntent = record.planningWriteIntent
        }
        if (Array.isArray(record.choices)) passthrough.choices = record.choices
        if (record.continueTurn === true) passthrough.continueTurn = true
        if (typeof record.chapterTitle === "string") passthrough.chapterTitle = record.chapterTitle
        return {
          ...execution,
          result: {
            ...execution.result,
            artifact: passthrough,
          },
        }
      }
      seedFixtureTodos(request.projectId)
      pendingTools = queued.tools.slice(1)
      pendingFinal = { assistantMessage: queued.finalMessage, extras: queued.extras }
      return toolContinueExecution(request, queued.tools[0]!, queued.finalMessage)
    },
  }
}

/**
 * Test-only bridge: turn a legacy fixture-shaped discussion artifact into the
 * plain-text reply (non-write tags only). Write fields are handled as tools by
 * {@link textFixtureModel}.
 */
export function fixtureDiscussText(artifact: Record<string, unknown>): string {
  const parts: string[] = []
  const prose = typeof artifact.assistantMessage === "string" ? artifact.assistantMessage.trim() : ""
  if (/<\/?(?:compose-|creative-|chapter-title\b|volume-folder\b|chapter-focus\b|work-title\b|work-description\b|goal-proposals\b|continue-turn|tool-request)/u.test(prose)) {
    return prose
  }
  if (prose.length > 0) parts.push(prose)

  if (typeof artifact.chapterTitle === "string") parts.push(`<chapter-title>${artifact.chapterTitle}</chapter-title>`)
  if (typeof artifact.volumeFolderName === "string") parts.push(`<volume-folder>${artifact.volumeFolderName}</volume-folder>`)
  const focus = artifact.focusChange as { chapterSequence?: number; userRequestQuote?: string; focusKind?: string } | undefined
  if (focus?.chapterSequence !== undefined) {
    parts.push([
      "<chapter-focus>",
      String(focus.chapterSequence),
      ...(focus.userRequestQuote === undefined ? [] : [focus.userRequestQuote]),
      ...(focus.focusKind === undefined ? [] : [`focusKind: ${focus.focusKind}`]),
      "</chapter-focus>",
    ].join("\n"))
  }
  if (typeof artifact.workDisplayName === "string") parts.push(`<work-title>${artifact.workDisplayName}</work-title>`)
  if (typeof artifact.workDescription === "string") parts.push(`<work-description>${artifact.workDescription}</work-description>`)

  const choices = artifact.choices as Array<{ label?: string }> | undefined
  const labels = Array.isArray(choices) ? choices.filter((choice) => typeof choice.label === "string").map((choice) => choice.label!) : []
  if (labels.length > 1) {
    parts.push(`<creative-choices>\n${labels.map((label) => `- ${label}`).join("\n")}\n</creative-choices>`)
  }
  if (artifact.continueTurn === true) parts.push("<continue-turn/>")
  return parts.join("\n\n")
}

function pushDescribeInvoke(
  tools: WriteToolCall[],
  name: WriteToolCall["name"],
  args: Record<string, unknown>,
): void {
  tools.push({ name, action: "describe" })
  tools.push({ name, action: "invoke", arguments: JSON.stringify(args) })
}

/** Recover write_* queue from legacy tagged plain-text fixtures. */
export function extractWriteToolsFromTaggedMessage(text: string): Readonly<{
  tools: WriteToolCall[]
  finalMessage: string
  extras: Record<string, unknown>
}> {
  const tools: WriteToolCall[] = []
  const patchMatch = /<compose-outline-patch>([\s\S]*?)<\/compose-outline-patch>/u.exec(text)
  if (patchMatch !== null) {
    const ops: Array<{ oldText: string; newText: string }> = []
    const pair = /<search>\n?([\s\S]*?)\n?<\/search>\s*<replace>\n?([\s\S]*?)\n?<\/replace>/gu
    for (const match of patchMatch[1]!.matchAll(pair)) {
      ops.push({ oldText: match[1] ?? "", newText: match[2] ?? "" })
    }
    if (ops.length > 0) pushDescribeInvoke(tools, "write_outline", { mode: "patch", ops })
  }
  const expected = (["synopsis", "outline", "draft"] as const)
    .filter((section) => text.includes(`<compose-${section}>`))
  if (expected.length > 0) {
    const parsed = parseComposeDocument(text, expected)
    if (parsed.sections.synopsis?.trim()) {
      pushDescribeInvoke(tools, "write_synopsis", { markdown: parsed.sections.synopsis.trim() })
    }
    if (parsed.sections.outline?.trim() && tools.every((tool) => tool.name !== "write_outline")) {
      pushDescribeInvoke(tools, "write_outline", { markdown: parsed.sections.outline.trim() })
    }
    if (parsed.sections.draft?.trim()) {
      const draftText = parsed.sections.draft.trim()
      const lines = draftText.split("\n")
      const headingIndex = lines.findIndex((line) => /^#\s+\S/u.test(line))
      const heading = headingIndex < 0
        ? undefined
        : lines[headingIndex]!.replace(/^#\s+/u, "").trim()
      const body = headingIndex < 0
        ? draftText
        : [...lines.slice(0, headingIndex), ...lines.slice(headingIndex + 1)].join("\n").trim()
      pushDescribeInvoke(tools, "write_draft", {
        body,
        ...(heading === undefined ? {} : { heading }),
      })
    }
    // Keep host tags (chapter-title / volume-folder) in final prose so the
    // discuss text parser can still apply them after write_* tools finish.
    const visible = parsed.text.trim()
    return {
      tools,
      finalMessage: visible.length > 0 ? visible : "已完成构思。",
      extras: {},
    }
  }
  return { tools, finalMessage: text.trim() || "已完成讨论。", extras: {} }
}

export function extractWriteToolQueue(artifact: Record<string, unknown>): Readonly<{
  tools: WriteToolCall[]
  finalMessage: string
  extras: Record<string, unknown>
}> {
  const tools: WriteToolCall[] = []
  if (typeof artifact.synopsisBody === "string" && artifact.synopsisBody.trim().length > 0) {
    pushDescribeInvoke(tools, "write_synopsis", { markdown: artifact.synopsisBody })
  }
  const bodyEdits = artifact.bodyEdits as { ops?: Array<{ oldText?: string; newText?: string }>; baseDigest?: string } | undefined
  if (bodyEdits?.ops !== undefined && bodyEdits.ops.length > 0) {
    pushDescribeInvoke(tools, "write_outline", {
      mode: "patch",
      ops: bodyEdits.ops,
      ...(bodyEdits.baseDigest === undefined ? {} : { baseDigest: bodyEdits.baseDigest }),
    })
  } else if (typeof artifact.outlineBody === "string" && artifact.outlineBody.trim().length > 0) {
    pushDescribeInvoke(tools, "write_outline", { markdown: artifact.outlineBody })
  }
  const draft = artifact.chapterDraftProposal as { heading?: string; body?: string } | undefined
  if (draft !== undefined && typeof draft.body === "string" && draft.body.trim().length > 0) {
    pushDescribeInvoke(tools, "write_draft", {
      body: draft.body,
      ...(draft.heading === undefined ? {} : { heading: draft.heading }),
    })
  }

  const extras: Record<string, unknown> = {}
  if (Array.isArray(artifact.choices)) extras.choices = artifact.choices
  if (artifact.focusChange !== undefined) extras.focusChange = artifact.focusChange
  if (artifact.continueTurn === true) extras.continueTurn = true
  if (artifact.goalProposals !== undefined) extras.goalProposals = artifact.goalProposals
  if (artifact.stagingPromote !== undefined) extras.stagingPromote = artifact.stagingPromote
  if (artifact.planningWriteIntent !== undefined) extras.planningWriteIntent = artifact.planningWriteIntent
  if (typeof artifact.chapterTitle === "string") extras.chapterTitle = artifact.chapterTitle
  if (typeof artifact.volumeFolderName === "string") extras.volumeFolderName = artifact.volumeFolderName
  if (typeof artifact.workDisplayName === "string") extras.workDisplayName = artifact.workDisplayName
  if (typeof artifact.workDescription === "string") extras.workDescription = artifact.workDescription

  const prose = typeof artifact.assistantMessage === "string" ? artifact.assistantMessage.trim() : ""
  return {
    tools,
    finalMessage: prose.length > 0 ? prose : "已完成构思。",
    extras,
  }
}

function toolContinueExecution(
  request: PhaseRequestEnvelope,
  tool: WriteToolCall,
  assistantMessage: string,
): PhaseModelExecution {
  return {
    result: {
      schemaVersion: 1,
      envelopeId: request.envelopeId,
      contextId: request.contextId,
      phase: request.phase,
      outcome: "continue",
      requestedReads: [],
      citedReadIds: [...request.committedReadIds],
      producedArtifactIds: [],
      decisionRecordIds: [],
      unresolvedDependencies: [],
      reason: "Fixture write tool",
      selfReview: "Fixture",
      artifact: {
        assistantMessage,
        finalSelfReview: "正在调用写入工具。",
        toolRequest: {
          name: tool.name,
          action: tool.action,
          ...(tool.arguments === undefined ? {} : { arguments: tool.arguments }),
        },
      },
    },
    usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
  }
}

function plainTextExecution(
  request: PhaseRequestEnvelope,
  artifact: Record<string, unknown>,
  options?: ModelExecutionOptions,
): PhaseModelExecution {
  const message = String(artifact.assistantMessage ?? "已完成讨论。")
  options?.onPartial?.({ contentDelta: message })
  return {
    result: {
      schemaVersion: 1,
      envelopeId: request.envelopeId,
      contextId: request.contextId,
      phase: request.phase,
      outcome: "continue",
      requestedReads: [],
      citedReadIds: [...request.committedReadIds],
      producedArtifactIds: [],
      decisionRecordIds: [],
      unresolvedDependencies: [],
      reason: "Fixture",
      selfReview: "Fixture",
      artifact: {
        ...artifact,
        assistantMessage: message,
        finalSelfReview: typeof artifact.finalSelfReview === "string"
          ? artifact.finalSelfReview
          : "纯文本讨论响应。",
      },
    },
    usage: { inputTokens: 20, outputTokens: 10, latencyMs: 0, modelCalls: 1 },
  }
}
