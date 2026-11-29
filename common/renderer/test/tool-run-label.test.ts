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
})
