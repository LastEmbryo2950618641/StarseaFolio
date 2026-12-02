import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  extractPromptDocSection,
  STAGE_PROMPT_DOCS,
  stagePromptDocForPhase,
  stagePromptDocForPrompt,
  sharedStageMarkdown,
  BEFORE_USER_MESSAGE_PROMPT_DOC,
  AFTER_USER_MESSAGE_PROMPT_DOC,
} from "../src/prompt-docs.js"

function readResource(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
}

describe("user message brackets", () => {
  it("keeps both editable files independent of subphase and query protocols", () => {
    const before = readResource(BEFORE_USER_MESSAGE_PROMPT_DOC)
    const after = readResource(AFTER_USER_MESSAGE_PROMPT_DOC)
    expect(before).toContain("本轮输入原文")
    expect(before).toContain("引用文字与参考材料")
    expect(after).toContain("范围、条件与输出要求")
    expect(after).not.toContain("《去 AI 味与写作声音》")
    expect(after.length).toBeLessThan(150)
    expect(before + after).not.toMatch(/<!--|queryGrounding|work_style_revision/u)
  })

  it("keeps author edits outside legacy subphase appendices on every business-stage request", () => {
    const doc = "# 入库\n\n公共 A\n\n<!-- phase:test -->\n旧协议\n<!-- /phase:test -->\n<!-- phase:compose-full -->\n完整构思\n<!-- /phase:compose-full -->\n<!-- phase:compose-edit -->\n直接编辑\n<!-- /phase:compose-edit -->\n<!-- phase:compose-review -->\n只读终审\n<!-- /phase:compose-review -->\n<!-- discuss:chapter-requirements -->\n新章要求\n<!-- /discuss:chapter-requirements -->\n公共 B\n"
    expect(sharedStageMarkdown(doc)).toContain("公共 A")
    expect(sharedStageMarkdown(doc)).toContain("公共 B")
    for (const privateSection of ["旧协议", "完整构思", "直接编辑", "只读终审", "新章要求"]) {
      expect(sharedStageMarkdown(doc)).not.toContain(privateSection)
    }
    expect(sharedStageMarkdown("# 自定义，无标记\n")).toBe("# 自定义，无标记\n")
  })
})

describe("canonical compose stage", () => {
  const composePath = "resources/v1/prompt-docs/stages/02-compose.md"

  it("keeps the editable stage focused on chapter composition", () => {
    expect(STAGE_PROMPT_DOCS.map((doc) => doc.id)).toEqual(["new-chapter", "compose", "ingestion"])
    expect(stagePromptDocForPhase("synopsis_discuss")?.resourcePath).toBe(composePath)

    const document = readResource(composePath)
    const discussion = extractPromptDocSection(document, "phase:synopsis-discuss")
    const fullCompose = extractPromptDocSection(document, "phase:compose-full")
    const directEdit = extractPromptDocSection(document, "phase:compose-edit")
    const readOnlyReview = extractPromptDocSection(document, "phase:compose-review")
    for (const text of ["本轮只讨论时用普通文本", "本轮获准的材料"]) {
      expect(discussion).toContain(text)
    }
    for (const text of ["复用有效材料", "draft_written", "<review-draft-style/>"]) {
      expect(fullCompose).toContain(text)
    }
    expect(directEdit).toContain("只读写本轮任务所需的材料")
    expect(readOnlyReview).toContain("只给结论与建议")
    expect(discussion).not.toContain("<review-draft-style/>")
    expect(discussion).not.toContain("draft_written")
    expect(sharedStageMarkdown(document)).not.toContain("完整构思")
    expect(sharedStageMarkdown(document)).not.toContain("直接编辑")
    expect(sharedStageMarkdown(document)).not.toContain("只读终审")
    expect(document).not.toMatch(/开始推演|批量推演|start_turn|chapterDraftProposal|write_synopsis → write_outline → write_draft/u)
    expect(document).not.toMatch(/<!-- phase:draft -->|<!-- skill:book-cold-start -->/u)
  })

  it("keeps the chapter writing guides editable and individually addressable", () => {
    const document = readResource(composePath)
    const guides = {
      "plot-synopsis": "章末落点",
      "discuss-workflow": "本轮授权",
      "user-to-synopsis": "作者已有明确分场或草稿时",
      "synopsis-to-outline": "作者有成稿或明确分场时",
      "outline-to-draft": "上一章结尾或相关已发布章节段落",
    }
    for (const [id, guidance] of Object.entries(guides)) {
      expect(stagePromptDocForPrompt(id)?.resourcePath).toBe(composePath)
      expect(extractPromptDocSection(document, `skill:${id}`)).toContain(guidance)
      expect(sharedStageMarkdown(document)).not.toContain(guidance)
    }
    expect(stagePromptDocForPrompt("starsea-writing")?.resourcePath).toBe(composePath)
    expect(document).not.toContain("<!-- skill:starsea-writing -->")
  })
})
