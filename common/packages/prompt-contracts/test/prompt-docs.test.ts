import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  extractPromptDocSection,
  STAGE_PROMPT_DOCS,
  CHAPTER_INGESTION_PROMPT_DOC,
  INGESTION_STAGE_PROMPT_DOCS,
  ingestionStagePromptDocForPhase,
  stagePromptDocForPhase,
  stagePromptDocForPrompt,
  sharedStageMarkdown,
  STAGE_PROMPT_SECTIONS,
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

it("keeps prose voice rules concise and specialist references available on demand", () => {
  const voice = readResource("resources/v1/prompt-docs/system/03-writing-voice.md")
  const shared = sharedStageMarkdown(voice)
  const description = readResource("resources/v1/prompt-docs/system/06-writing-description.md")
  expect(shared).toContain("人物的学养与专业性落在有根据的判断、证据和引用上")
  expect(shared).toContain("不得无依据替人物添加知识、观点或口头禅")
  expect(shared).toContain("《06 写作描写》")
  expect(shared).not.toMatch(/# 对话与台词（dialogue）|# 去 AI 味（deslop）|战术话轮与高密度台词专项/u)
  expect(voice.length).toBeLessThan(2500)
  expect(description).toContain("不强迫每句话承担战术")
  for (const resource of [
    "resources/vendor/chinese-webnovel-skills/skills/deslop.md",
    "resources/vendor/chinese-webnovel-skills/skills/dialogue.md",
    "resources/vendor/chinese-webnovel-skills/skills/human.md",
    "resources/vendor/chinese-webnovel-skills/skills/emotion.md",
    "resources/vendor/webnovel-handbook/docs/core-writing/04-character-and-dialogue.md",
    "resources/vendor/webnovel-handbook/docs/core-writing/37-project-style-bible-character-voice.md",
    "resources/vendor/webnovel-handbook/docs/core-writing/106-naming-address-terminology-recognition-consistency.md",
    "resources/vendor/webnovel-handbook/docs/advanced-craft/75-dialogue-subtext-tactical-conversation.md",
    "resources/vendor/oh-story-claudecode/skills/story-long-analyze/references/style-profile-generator.md",
    "resources/v1/webnovel-prose-logic.md",
  ]) expect(readResource(resource).trim().length, resource).toBeGreaterThan(80)
})

it("maps eight business stages to distinct Markdown files, independent of Skill count", () => {
  expect(STAGE_PROMPT_DOCS).toHaveLength(11)
  const shared = readResource(CHAPTER_INGESTION_PROMPT_DOC)
  expect(shared).not.toMatch(/<!-- phase:|ingestion-[a-z-]+/u)
  expect(INGESTION_STAGE_PROMPT_DOCS.map(({ tag }) => tag)).toEqual([
    "抽取并写入设定", "风格抽取与融合", "准备修订与证据", "分析依赖与影响",
    "生成图变更", "独立审核与查询验证", "更新推演前沿", "校验并提交",
  ])
  expect(new Set(INGESTION_STAGE_PROMPT_DOCS.map(({ resourcePath }) => resourcePath)).size).toBe(8)
  const members = INGESTION_STAGE_PROMPT_DOCS.flatMap((doc) => doc.phases)
  expect(new Set(members).size).toBe(members.length)
  for (const doc of INGESTION_STAGE_PROMPT_DOCS) {
    const markdown = readResource(doc.resourcePath)
    expect(markdown).toContain(`# ${doc.tag}`)
    for (const phase of doc.phases) {
      const step = phase.replaceAll("_", "-")
      const body = doc.phases.length > 1 ? extractPromptDocSection(markdown, `phase:${step}`) : markdown
      expect(ingestionStagePromptDocForPhase(phase)).toBe(doc)
      expect(body).toContain(`\`ingestion-${step}\``)
    }
  }
  expect(ingestionStagePromptDocForPhase("revision_review")).toBeUndefined()
  expect(ingestionStagePromptDocForPhase("semantic_review")).toBeUndefined()
})

describe("canonical compose stage", () => {
  const composePath = "resources/v1/prompt-docs/stages/02-compose.md"

  it("keeps the editable stage focused on chapter composition", () => {
    expect(STAGE_PROMPT_DOCS.slice(0, 3).map((doc) => doc.id)).toEqual(["new-chapter", "compose", "ingestion"])
    expect(stagePromptDocForPhase("synopsis_discuss")?.resourcePath).toBe(composePath)

    const document = readResource(composePath)
    const discussion = extractPromptDocSection(document, "phase:synopsis-discuss")
    const skillSelection = extractPromptDocSection(document, "phase:compose-skills")
    const fullCompose = extractPromptDocSection(document, "phase:compose-full")
    const styleHandoff = extractPromptDocSection(document, "phase:compose-style-handoff")
    const directEdit = extractPromptDocSection(document, "phase:compose-edit")
    const readOnlyReview = extractPromptDocSection(document, "phase:compose-review")
    for (const text of ["本轮只讨论时用普通文本", "本轮获准的材料"]) {
      expect(discussion).toContain(text)
    }
    for (const text of [
      "本轮获得写入授权且确有写改任务时",
      "显式调用 `load_skill`",
      "先 `describe`",
      "再 `invoke`",
      "写改梗概用 `user-to-synopsis`",
      "写改细纲用 `synopsis-to-outline`",
      "新写、续写或修订草稿用 `outline-to-draft`",
      "设定与现实逻辑审核用 `setting-logic-review`；去 AI 味审核用 `draft-style-review`",
      "在同一 Agent 回合内加载",
      "已有材料足以交接时直接复用",
      "本轮已加载的技能不重复调用",
    ]) expect(skillSelection).toContain(text)
    expect(fullCompose).toContain("按实际缺口决定复用、补写或回修")
    expect(fullCompose).toContain("`draftSnapshotId`")
    expect(fullCompose).toContain("不追加正式版本")
    for (const text of ["<composition-review-result>", "才保存最终草稿版本", "构思不发布正文"]) {
      expect(styleHandoff).toContain(text)
      expect(discussion).not.toContain(text)
    }
    expect(directEdit).toContain("只读写本轮任务所需的材料")
    expect(readOnlyReview).toContain("只给结论与建议")
    expect(readOnlyReview).not.toContain("load_skill")
    expect(sharedStageMarkdown(document)).not.toMatch(/完整构思|直接编辑|只读终审|load_skill/u)
    expect(document).not.toMatch(/开始推演|批量推演|start_turn|chapterDraftProposal|write_synopsis → write_outline → write_draft/u)
    expect(document).not.toMatch(/<!-- phase:draft -->|<!-- skill:book-cold-start -->/u)
  })

  it("keeps shared discussion guidance addressable as passive phase sections", () => {
    const document = readResource(composePath)
    const guides = {
      "plot-synopsis": "保持同章梗概、细纲和正文的标题对齐",
      "discuss-workflow": "旧回合、文件内容和选项都不能替代本轮授权",
    }
    for (const [id, guidance] of Object.entries(guides)) {
      expect(stagePromptDocForPrompt(id)?.resourcePath).toBe(composePath)
      expect(STAGE_PROMPT_SECTIONS[id]?.marker).toBe(`phase:${id}`)
      expect(extractPromptDocSection(document, `phase:${id}`)).toContain(guidance)
      expect(sharedStageMarkdown(document)).not.toContain(guidance)
    }
    const standaloneIds = [
      "user-to-synopsis", "synopsis-to-outline", "outline-to-draft", "draft-style-review",
      "book-cold-start", "starsea-writing", "formal-draft-writing",
    ]
    for (const id of standaloneIds) expect(stagePromptDocForPrompt(id)).toBeUndefined()
    expect(document).not.toMatch(/<!-- \/?skill:/u)
  })
})
