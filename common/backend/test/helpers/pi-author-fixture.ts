import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai"
import type { AIModelPort } from "../../src/application/turns/ports/ai-model-port.js"
import { FakeAiModelAdapter } from "../../src/infrastructure/models/fake-ai-model-adapter.js"

// Only the provider's replies are scripted. Pi serializes the requests, runs the actual
// Worldseed tools and schedules every subsequent model turn. Nothing here writes a file.
export function piAuthorFixture(respond: FauxResponseFactory, settings?: {
  contextWindow: number
  compressContext?: NonNullable<AIModelPort["compressContext"]>
  /** Observes the output ceiling each provider request is sent with. */
  onRequest?: (maxTokens: number | undefined) => void
}): AIModelPort {
  const provider = createFauxCore({ tokensPerSecond: 0, ...(settings ? { models: [{ id: "faux-creative", contextWindow: settings.contextWindow }] } : {}) })
  const business = new FakeAiModelAdapter()
  return {
    info: business.info,
    ...(settings?.compressContext === undefined ? {} : { compressContext: settings.compressContext }),
    authorModel: { model: provider.getModel(), thinkingLevel: "off", streamFn(model, context, options) {
      provider.appendResponses([respond])
      settings?.onRequest?.(options?.maxTokens)
      return provider.streamSimple(model, context, options)
    } },
    async classifyDiscussTurn() { throw new Error("Ordinary author turn unexpectedly called the classifier") },
    execute(request, options) {
      if (request.phase === "synopsis_discuss") throw new Error("Ordinary author turn unexpectedly entered the business loop")
      return business.execute(request, options)
    },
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
