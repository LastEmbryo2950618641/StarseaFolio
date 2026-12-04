import { describe, expect, it } from "vitest"

import {
  displayStageForProceedStage,
  PROCEED_DISPLAY_STAGE_LABELS,
  PROCEED_DISPLAY_STAGE_ORDER,
} from "../src/features/editor/proceed-mode.js"

describe("创作台章节进度", () => {
  it("依次显示新章要求、构思、正文确认", () => {
    expect(PROCEED_DISPLAY_STAGE_ORDER.map((stage) => PROCEED_DISPLAY_STAGE_LABELS[stage])).toEqual([
      "新章要求", "构思", "正文确认",
    ])
  })

  it("根据后端进度显示阶段，草稿就绪时进入正文确认", () => {
    expect(displayStageForProceedStage("chapter_requirements")).toBe("chapter_requirements")
    expect(displayStageForProceedStage("synopsis_discuss")).toBe("compose_discuss")
    expect(displayStageForProceedStage("outline_discuss")).toBe("compose_discuss")
    expect(displayStageForProceedStage("draft_discuss")).toBe("body_discuss")
    expect(displayStageForProceedStage("body_discuss")).toBe("body_discuss")
  })
})
