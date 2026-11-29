import { describe, expect, it } from "vitest"

import { composeArtifactFromText } from "../src/application/chapters/compose-artifact.js"
import { extractWriteToolsFromTaggedMessage } from "./helpers/discuss-fixture-text.js"

describe("leftover compose tags are ordinary prose for host write path", () => {
  it("does not treat leftover compose-draft tags as a required write protocol error when intent is empty", () => {
    const leftover = "说明如下。\n<compose-draft>\n# 标题\n残留标签当普通正文。\n</compose-draft>"
    const artifact = composeArtifactFromText(leftover, {})
    expect(artifact.chapterDraftProposal).toBeUndefined()
    expect(artifact.assistantMessage).toContain("说明如下")
  })

  it("maps tagged fixtures into write_* tool queue for tests", () => {
    const queued = extractWriteToolsFromTaggedMessage([
      "已整理构思。",
      "<compose-synopsis>\n# 梗概\n林烬上车。\n</compose-synopsis>",
      "<compose-outline>\n# 细纲\n场1：上车。\n</compose-outline>",
      "<compose-draft>\n# 雨夜\n\n广播响了。\n</compose-draft>",
    ].join("\n\n"))
    expect(queued.tools.map((tool) => `${tool.name}:${tool.action}`)).toEqual([
      "write_synopsis:describe",
      "write_synopsis:invoke",
      "write_outline:describe",
      "write_outline:invoke",
      "write_draft:describe",
      "write_draft:invoke",
    ])
    expect(queued.finalMessage).toContain("已整理构思")
  })
})
