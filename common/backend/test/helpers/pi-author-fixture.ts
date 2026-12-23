import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai"
import type { AIModelPort } from "../../src/application/turns/ports/ai-model-port.js"
import { FakeAiModelAdapter } from "../../src/infrastructure/models/fake-ai-model-adapter.js"

// Only the provider's replies are scripted. Pi serializes the requests, runs the actual
// Worldseed tools and schedules every subsequent model turn. Nothing here writes a file.
export function piAuthorFixture(respond: FauxResponseFactory, settings?: {
  contextWindow: number
  compressContext?: NonNullable<AIModelPort["compressContext"]>
  /** Observes the output ceiling each provider request is sent with. */
  onRequest?: (maxTokens: number | undefined) => void
  ingestReply?: (context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> | undefined
}, beforePhase?: (phase: string, instruction?: { prompt: string; systemRules: string }) => Promise<void>): AIModelPort {
  const provider = createFauxCore({ tokensPerSecond: 0, ...(settings ? { models: [{ id: "faux-creative", contextWindow: settings.contextWindow }] } : {}) })
  const business = new FakeAiModelAdapter()
  return {
    info: business.info,
    ...(settings?.compressContext === undefined ? {} : { compressContext: settings.compressContext }),
    authorModel: { model: provider.getModel(), thinkingLevel: "off", streamFn(model, context, options) {
      // Publication shares the binding but has its own Pi transcript and tools. Do not
      // consume an author reply when ingestion submits a phase, including after resume.
      if (getCurrentTools(context.messages).some(tool => tool.name === "submit_phase_result")) {
        provider.appendResponses([async () => {
          const scripted = settings?.ingestReply?.(context)
          if (scripted !== undefined) return scripted
          const instruction = context.messages.at(-1)
          const content = instruction?.role === "user" ? instruction.content : ""
          const text = typeof content === "string" ? content : content.flatMap(c => c.type === "text" ? [c.text] : []).join("")
          const phase = /^当前步骤：([a-z_]+)/u.exec(text)?.[1]
          if (!phase) throw new Error("Missing Pi ingestion phase")
          await beforePhase?.(phase, { prompt: text, systemRules: getCurrentSystemPrompt(context.messages) })
          const artifact = ingestArtifact(phase)
          return piCall("submit_phase_result", { outcome: "continue", artifact, requestedReads: [], citedReadIds: [],
            unresolvedDependencies: [], reason: "本步核对完成", selfReview: "已核对正文，无需额外变更。" })
        }])
      } else {
        provider.appendResponses([respond])
        settings?.onRequest?.(options?.maxTokens)
      }
      return provider.streamSimple(model, context, options)
    } },
    async classifyDiscussTurn() { throw new Error("Ordinary author turn unexpectedly called the classifier") },
    async execute(request, options) {
      if (request.phase === "synopsis_discuss") throw new Error("Ordinary author turn unexpectedly entered the business loop")
      await beforePhase?.(request.phase)
      return business.execute(request, options)
    },
  }
}

function ingestArtifact(phase: string) {
  switch (phase) {
    case "settings_extraction": return { summary: "没有新增设定", proposals: [], finalSelfReview: "已核对设定。" }
    case "work_style_revision": return { summary: "正文无明显新文风可融", sections: [], finalSelfReview: "无需合并文风。" }
    case "graph_governance": return { executionMode: "no_change", mutations: [], retrievalProjections: [], settlementRecords: [],
      mutationSpacetimeSettlements: [], sceneSpacetimeBindings: [], affectedFrontierRefs: [], archiveOutletRefs: [], decisionRecords: [] }
    default: throw new Error(`Unexpected Pi ingestion phase: ${phase}`)
  }
}

export function piCall(name: string, args: ToolCall["arguments"]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" })
}

export function piReceipts(context: TranscriptContext) {
  return context.messages.flatMap(message => {
    if (message.role !== "toolResult" || message.content[0]?.type !== "text") return []
    return [JSON.parse(message.content[0].text)]
  })
}
