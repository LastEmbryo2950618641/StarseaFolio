import { fauxAssistantMessage } from "@earendil-works/pi-ai"
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { PROTOCOL_VERSION, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import type { AIModelPort } from "../src/application/turns/ports/ai-model-port.js"
import { piAuthorFixture, piCall, piReceipts } from "./helpers/pi-author-fixture.js"
import { openChapterHarness, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"

const harnesses: ChapterHarness[] = []
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.container.close()
    rmSync(harness.root, { recursive: true, force: true })
  }
})

async function openHarness(name: string, model: AIModelPort, creativeSetupReady = false): Promise<ChapterHarness> {
  const harness = await openChapterHarness(name, { model, creativeSetupReady })
  harnesses.push(harness)
  return harness
}

async function start(harness: ChapterHarness) {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.start",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, title: "星火" },
  })
  if (!response.ok) throw new Error(response.error.message)
  return (response.data as SynopsisConversationSendResult)
}

async function send(harness: ChapterHarness, message: string) {
  const response = await harness.facade.handle({
    protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method: "synopsis.conversation.send",
    payload: { projectId: harness.projectId, workspaceRootRef: harness.workspaceRootRef, message, maxModelCalls: 12 },
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as SynopsisConversationSendResult
}

describe("volume chapter-writing gate", () => {
  it("refuses chapter writes while the volume is not in the writing phase and guides the model to finish volume preparation", async () => {
    const synopsisText = "# 第一章 星火\n\n旧站台亮起第一盏灯。"
    let step = 0
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++step) {
        case 1: return piCall("write_synopsis", { action: "describe" })
        case 2:
          expect(last).toMatchObject({ name: "write_synopsis", status: "described" })
          return piCall("write_synopsis", { action: "invoke", mode: "full", markdown: synopsisText })
        case 3:
          expect(last).toMatchObject({ name: "write_synopsis", status: "error" })
          expect(String(last?.code)).toContain("volume")
          expect(String(last?.message)).toContain("卷始")
          expect(String(last?.message)).toContain("开始编撰")
          return fauxAssistantMessage("当前卷尚未进入开始编撰，我先完成卷规划。")
        default: throw new Error("Unexpected extra round: " + step)
      }
    })
    const harness = await openHarness("Chapter write gate", model)
    const started = await start(harness)
    expect(started.session.volumeLifecycle?.phase).toBe("volume_start")

    const result = await send(harness, "写第一章梗概。")
    expect(step).toBe(3)
    const synopsisPath = started.session.synopsisPath
    expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, synopsisPath)).not.toContain("旧站台亮起第一盏灯")
    expect(result.session.volumeLifecycle?.phase).toBe("volume_start")
  })

  it("still allows volume-level material writes before the writing phase", async () => {
    const path = "暂存区/卷设定笔记.md"
    const content = "# 卷设定笔记\n\n主角来自旧站台。"
    let step = 0
    const model = piAuthorFixture(context => {
      const last = piReceipts(context).at(-1)
      switch (++step) {
        case 1: return piCall("write_file", { path, mode: "create", content })
        case 2:
          expect(last).toMatchObject({ name: "write_file", status: "file_written" })
          return fauxAssistantMessage("卷设定笔记已保存。")
        default: throw new Error("Unexpected extra round: " + step)
      }
    })
    const harness = await openHarness("Volume material still writable", model)
    await start(harness)
    await send(harness, "先记一条卷设定。")
    expect(step).toBe(2)
    expect(await harness.workspace.readMarkdown(harness.workspaceRootRef, path)).toBe(content)
  })
})
