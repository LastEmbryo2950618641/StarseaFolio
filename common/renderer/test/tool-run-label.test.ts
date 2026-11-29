import { describe, expect, it } from "vitest"

import {
  formatSynopsisRunningSegmentLabel,
  formatSynopsisToolRunCall,
} from "../src/features/editor/tool-run-label.js"

describe("formatSynopsisToolRunCall", () => {
  it("formats bash like Claude Code run(command)", () => {
    expect(formatSynopsisToolRunCall({
      name: "bash",
      action: "invoke",
      arguments: JSON.stringify({ command: "dir /b", cwd: "暂存区" }),
    })).toBe('run("dir /b", cwd="暂存区")')
  })

  it("formats named tools with key=value args", () => {
    expect(formatSynopsisToolRunCall({
      name: "restage_chapter",
      action: "invoke",
      arguments: JSON.stringify({ targetStage: "synopsis", reason: "rewrite" }),
    })).toBe("run(restage_chapter, targetStage=synopsis, reason=rewrite)")
  })

  it("marks describe actions explicitly", () => {
    expect(formatSynopsisToolRunCall({
      name: "bash",
      action: "describe",
    })).toBe("run(bash, action=describe)")
  })

  it("formats load_skill with the target skill id", () => {
    expect(formatSynopsisToolRunCall({
      name: "load_skill",
      action: "invoke",
      arguments: JSON.stringify({ skillId: "edit-draft" }),
    })).toBe("load_skill(edit-draft)")
    expect(formatSynopsisToolRunCall({
      name: "load_skill",
      action: "describe",
      arguments: JSON.stringify({ skillId: "edit-draft" }),
    })).toBe("load_skill(edit-draft, action=describe)")
  })

  it("summarizes write_* body args by character count", () => {
    expect(formatSynopsisToolRunCall({
      name: "write_synopsis",
      action: "invoke",
      arguments: JSON.stringify({ markdown: "第一章世界种子开局。这是更长的梗概正文。" }),
    })).toBe("run(write_synopsis, markdown=20字)")
    expect(formatSynopsisToolRunCall({
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ body: "清晨的雾气还未散尽。", heading: "开端" }),
    })).toBe('run(write_draft, body=10字, heading="开端")')
    expect(formatSynopsisToolRunCall({
      name: "write_outline",
      action: "invoke",
      arguments: JSON.stringify({ mode: "patch", ops: [{ oldText: "a", newText: "b" }] }),
    })).toBe("run(write_outline, mode=patch, ops=1)")
  })

  it("summarizes edit_draft ops count", () => {
    expect(formatSynopsisToolRunCall({
      name: "edit_draft",
      action: "invoke",
      arguments: JSON.stringify({
        ops: [
          { oldText: "旧句", newText: "新句" },
          { oldText: "另一处", newText: "" },
        ],
      }),
    })).toBe("run(edit_draft, ops=2)")
  })
})

describe("formatSynopsisRunningSegmentLabel", () => {
  it("names the loaded skill on the collapsed run row", () => {
    expect(formatSynopsisRunningSegmentLabel([{
      name: "load_skill",
      action: "invoke",
      arguments: JSON.stringify({ skillId: "edit-draft" }),
      status: "completed",
    }])).toBe("loaded skill · edit-draft")
    expect(formatSynopsisRunningSegmentLabel([{
      name: "load_skill",
      action: "invoke",
      arguments: JSON.stringify({ skillId: "edit-draft" }),
      status: "running",
    }], { streaming: true })).toBe("loading skill · edit-draft")
  })

  it("names write and edit tools on the collapsed run row", () => {
    expect(formatSynopsisRunningSegmentLabel([{
      name: "write_synopsis",
      action: "invoke",
      arguments: JSON.stringify({ markdown: "梗概" }),
      status: "completed",
    }])).toBe("write_synopsis")
    expect(formatSynopsisRunningSegmentLabel([{
      name: "edit_draft",
      action: "invoke",
      arguments: JSON.stringify({ ops: [{ oldText: "a", newText: "b" }] }),
      status: "running",
    }], { streaming: true })).toBe("running · edit_draft")
    expect(formatSynopsisRunningSegmentLabel([{
      name: "write_outline",
      action: "invoke",
      status: "completed",
    }, {
      name: "write_draft",
      action: "invoke",
      status: "completed",
    }])).toBe("write_outline, write_draft")
  })

  it("names write_draft chunk index on the collapsed run row", () => {
    expect(formatSynopsisRunningSegmentLabel([{
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ mode: "chunk", chunkIndex: 2, body: "块" }),
      status: "completed",
    }])).toBe("write_draft · chunk 2")
    expect(formatSynopsisToolRunCall({
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ mode: "chunk", chunkIndex: 1, done: true, body: "收尾段落。" }),
    })).toBe("run(write_draft, mode=chunk, chunkIndex=1, done=true, body=5字)")
  })
})
