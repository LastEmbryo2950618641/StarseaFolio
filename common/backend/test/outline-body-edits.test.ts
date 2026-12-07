import { randomUUID } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import { synopsisDiscussArtifactSchema } from "@starseafolio/prompt-contracts"
import { describe, expect, it } from "vitest"

import { digest } from "../src/core/identity/digest.js"
import { createOpenCodeChapterFileTools } from "../src/infrastructure/filesystem/opencode-chapter-file-tools.js"
import { openChapterHarness, prepareChapterPlanning, prepareVolumePlanning, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"
import { piAuthorFixture, piCall, piReceipts } from "./helpers/pi-author-fixture.js"

// Script only the model's native replies. Neither this queue nor the model writes any book files.
async function withHarness(steps: readonly FauxResponseFactory[], run: (h: ChapterHarness) => Promise<void>) {
  let next = 0
  const model = piAuthorFixture((...args) => {
    const step = steps[next++]
    if (!step) throw new Error("Unexpected model request after final reply")
    return step(...args)
  })
  const h = await openChapterHarness("Outline Body Edits Test", { model })
  try {
    await run(h)
    expect(next).toBe(steps.length)
  } finally {
    try { await h.container.close() } finally { rmSync(h.root, { recursive: true, force: true }) }
  }
}

async function rpc(h: ChapterHarness, method: string, payload: Record<string, unknown> = {}) {
  const response = await h.facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
    payload: { projectId: h.projectId, workspaceRootRef: h.workspaceRootRef, ...payload } })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as SynopsisConversationSendResult
}

const send = (h: ChapterHarness, message: string, opts: Record<string, unknown> = {}) =>
  rpc(h, "synopsis.conversation.send", { message, ...opts })
const read = (h: ChapterHarness, path: string) => readFileSync(join(h.workspaceRootRef, path), "utf8")
const outlinePathOf = (synopsis: string) => synopsis.replace("[剧情梗概].md", "[剧情细纲].md")
const marker = "> 作者手改标记"
async function handEdit(h: ChapterHarness) {
  await prepareChapterPlanning(h)
  const path = outlinePathOf((await rpc(h, "synopsis.conversation.list")).session.synopsisPath)
  const content = `${read(h, path).trimEnd()}\n\n${marker}\n`
  writeFileSync(join(h.workspaceRootRef, path), content, "utf8") // A manual change, before the author turn.
  return { path, content }
}
function completed(data: SynopsisConversationSendResult) {
  return data.messages.at(-1)?.toolRuns?.map(r => [r.name, r.status]) ?? []
}
function confirmation(data: SynopsisConversationSendResult) {
  const id = data.messages.at(-1)?.choices?.find(c => c.action === "confirm_discuss_write")?.confirmationId
  if (!id) throw new Error("Missing live confirmation for the pending write")
  return { discussWriteDecision: { confirmationId: id, decision: "approve" } }
}

describe("synopsisDiscussArtifactSchema bodyEdits", () => {
  it("rejects outlineBody and bodyEdits in the same artifact", () => {
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "同时交两通道", outlineBody: "# 细纲\n\n内容",
      bodyEdits: { target: "outline", ops: [{ oldText: "内容", newText: "改" }] }, finalSelfReview: "mutex",
    }).success).toBe(false)
  })

  it("accepts bodyEdits alone", () => {
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "局部改", planningWriteIntent: { outline: "patch" },
      bodyEdits: { target: "outline", ops: [{ oldText: "旧", newText: "新" }] }, finalSelfReview: "ok",
    }).success).toBe(true)
  })
})

describe("native outline editing in ordinary author turns", () => {
  it("writes a full outline on confirmation, then edits one scene without changing the others", async () => {
    let synopsisPath = "", outlinePath = ""
    const synopsis = "# 第一章 雨夜站台 剧情梗概\n\n林序发现名单上有人抹去了最后一个名字；雨停前，他必须决定要不要把原件交还。"
    const outline = "# 第一章 雨夜站台 剧情细纲\n\n### 场 1 开场\n林序拿到名单。\n\n### 场 2 推进\n他慢慢翻到最后一页。\n\n### 场 3 落点\n他留下了原件。"
    const op = { oldText: "他慢慢翻到最后一页。", newText: "铃一响，他翻到最后一页。" }, patched = outline.replace(op.oldText, op.newText)
    await withHarness([
      () => piCall("write_file", { path: synopsisPath, content: synopsis }),
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "synopsis_written", result: { persisted: true, markdown: synopsis } }); return fauxAssistantMessage("梗概已写入。") },
      () => piCall("write_file", { path: outlinePath, content: outline }),
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "outline_written", result: { persisted: true, markdown: outline } }); return fauxAssistantMessage("细纲已写入。") },
      () => piCall("read_file", { path: outlinePath }),
      ctx => {
        const last = piReceipts(ctx).at(-1)
        expect(last).toMatchObject({ status: "file_read", result: { content: outline, baseDigest: digest(outline) } })
        return piCall("edit_file", { path: outlinePath, baseDigest: last.result.baseDigest, ops: [op] })
      },
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "outline_written", result: { persisted: true, markdown: patched } }); return fauxAssistantMessage("只改了第二场。") },
    ], async h => {
      await prepareVolumePlanning(h)
      synopsisPath = (await rpc(h, "synopsis.conversation.start", { title: "雨夜站台" })).session.synopsisPath
      outlinePath = outlinePathOf(synopsisPath)
      await send(h, "雨夜站台，林序追查名单")
      expect(read(h, synopsisPath)).toBe(synopsis)
      const before = await h.workspace.readMarkdown(h.workspaceRootRef, outlinePath).catch(() => undefined)
      const waiting = await send(h, "用这份梗概写细纲", { confirmationMode: "user_all" })
      expect(await h.workspace.readMarkdown(h.workspaceRootRef, outlinePath).catch(() => undefined)).toBe(before)
      await send(h, "确认执行", confirmation(waiting))
      expect(read(h, outlinePath)).toBe(outline)
      const result = await send(h, "再修改细纲：收紧场2张力")
      expect(completed(result)).toEqual([["read_file", "completed"], ["edit_file", "completed"]])
      expect(read(h, outlinePath)).toBe(patched)
      expect(read(h, synopsisPath)).toBe(synopsis)
    })
  })

  it("keeps a hand-edited outline unchanged when the user only wants to discuss it", async () => {
    let path = "", content = ""
    const request = "先讨论怎么收紧场2张力，暂不修改细纲文件"
    await withHarness([
      ctx => { expect(ctx.messages).toContainEqual(expect.objectContaining({ role: "user", content: request })); return piCall("read_file", { path }) },
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "file_read", result: { content } }); return fauxAssistantMessage("先只讨论方案：把铃响提前到翻页前。") },
    ], async h => {
      const manual = await handEdit(h); path = manual.path; content = manual.content
      const result = await send(h, request)
      expect(completed(result)).toEqual([["read_file", "completed"]])
      expect(result.messages.at(-1)?.content).toContain("先只讨论方案")
      expect(read(h, path)).toBe(content)
    })
  })

  it("patches the manually saved revision with the native outline tool and preserves its other bytes", async () => {
    let path = "", content = "", baseDigest = ""
    const op = { oldText: marker, newText: `${marker}\n\n场2按用户要求收紧` }
    await withHarness([
      () => piCall("read_file", { path }),
      ctx => {
        const readback = piReceipts(ctx).at(-1)
        expect(readback).toMatchObject({ status: "file_read", result: { content, baseDigest: digest(content) } })
        baseDigest = readback.result.baseDigest
        return piCall("write_outline", { action: "describe" })
      },
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ name: "write_outline", status: "described" }); return piCall("write_outline", { action: "invoke", mode: "patch", baseDigest, ops: [op] }) },
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "outline_written", result: { mode: "patch", persisted: true, markdown: content.replace(marker, op.newText) } }); return fauxAssistantMessage("已局部修订细纲。") },
    ], async h => {
      const manual = await handEdit(h); path = manual.path; content = manual.content
      const result = await send(h, "再修改细纲：收紧场2张力")
      expect(result.messages.at(-1)?.toolRuns).toContainEqual(expect.objectContaining({ name: "write_outline", action: "invoke", status: "completed" }))
      expect(read(h, path)).toBe(content.replace(marker, op.newText))
    })
  })

  it("replaces a hand-edited outline after a full rewrite request and the bound confirmation", async () => {
    let path = "", content = ""
    const rewritten = "# 第一章 雨夜旧站台 剧情细纲\n\n## 分场节拍\n- 林烬绕开关闭的入口，从行李房借来钥匙，再取回名单。\n\n## 信息边界\n直到交还钥匙才揭示名单上的空行。"
    await withHarness([
      () => piCall("write_outline", { action: "describe" }),
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ name: "write_outline", status: "described" }); return piCall("read_file", { path }) },
      ctx => {
        const readback = piReceipts(ctx).at(-1)
        expect(readback).toMatchObject({ status: "file_read", result: { content, baseDigest: digest(content) } })
        return piCall("write_outline", { action: "invoke", mode: "full", baseDigest: readback.result.baseDigest, markdown: rewritten })
      },
      ctx => { expect(piReceipts(ctx).at(-1)).toMatchObject({ status: "outline_written", result: { mode: "full", persisted: true, markdown: rewritten, baseDigest: digest(rewritten) } }); return fauxAssistantMessage("整份细纲已替换。") },
    ], async h => {
      const manual = await handEdit(h); path = manual.path; content = manual.content
      const waiting = await send(h, "使用这个重新写整篇细纲", { confirmationMode: "user_all" })
      expect(read(h, path)).toBe(content)
      const result = await send(h, "确认", confirmation(waiting))
      expect(result.messages.at(-1)?.toolRuns).toContainEqual(expect.objectContaining({ name: "write_outline", action: "invoke", status: "completed" }))
      expect(read(h, path)).toBe(rewritten)
    })
  })

  it("reports a missing anchor from the chapter file adapter", async () => {
    await expect(createOpenCodeChapterFileTools(tmpdir()).edit("## 分场节拍\n场1：旧冲突\n", [
      { oldText: "不存在的锚点", newText: "新" },
    ])).rejects.toMatchObject({ details: { code: "old_text_not_found", failedOpIndex: 0, matchCount: 0 } })
  })
})
