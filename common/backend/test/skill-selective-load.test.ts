import { resolve } from "node:path"

import { describe, expect, it } from "vitest"
import {
  INGESTION_SKILLS,
  ingestionStagePromptDocForPhase,
  PLATFORM_BASE_RULE_RESOURCES,
  SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES,
  WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES,
  defaultPromptIdsForPhase,
} from "@starseafolio/prompt-contracts"

import { resolveWhitelistedSkillScript } from "../src/application/chapters/skill-script-whitelist.js"
import { NodePromptResourceAdapter } from "../src/infrastructure/prompts/node-prompt-resource-adapter.js"

const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
const fixedRuleIds = [
  "webnovel-deslop", "webnovel-dialogue", "webnovel-human", "webnovel-emotion",
  "style-bible", "naming-consistency", "dialogue-subtext", "style-profile",
]
const passivePromptIds = [
  "starsea-writing", "discuss-workflow", "plot-synopsis", "book-cold-start", "formal-draft-writing",
  "settings-revision",
]
const explicitSkills = [
  ["user-to-synopsis", "# 梗概写作与编辑"],
  ["synopsis-to-outline", "# 细纲写作与编辑"],
  ["outline-to-draft", "# 草稿写作与编辑"],
  ["setting-logic-review", "# 设定与现实逻辑审核"],
  ["draft-style-review", "# 去 AI 味审核"],
] as const

describe("skill selective loading", () => {
  it("keeps platform system composites free of vendor fulltext and the former skill index", () => {
    for (const resources of [PLATFORM_BASE_RULE_RESOURCES, SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES]) {
      for (const vendor of WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES) expect(resources).not.toContain(vendor)
      expect(resources.some((path) => path.includes("skill-index"))).toBe(false)
    }
  })

  it("keeps only world and base rules sticky, with phase-gated prose and query rules", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const overview = await adapter.loadWorldRulesOverview()
    expect(overview.text).toContain("你负责虚构小说的创作与续写")
    const defaultTurn = await adapter.loadTurnSystemRules()
    const defaultDiscuss = await adapter.loadSynopsisDiscussSystemRules()
    for (const { text } of [defaultTurn, defaultDiscuss]) {
      expect(text).toContain("# 世界推演规则总览")
      expect(text).not.toContain("平台 Skill 索引")
      expect(text).not.toContain("# 去 AI 味（deslop）")
      expect(text).not.toContain("# 设定集默认查询规则")
      expect(text).not.toContain("《去 AI 味与写作声音》")
      expect(text).not.toContain("# 06 写作描写")
    }
    const draft = await adapter.loadTurnSystemRules({ phase: "draft" })
    expect(draft.text).toContain("## 局部改稿保真")
    expect(draft.text).not.toContain("# 去 AI 味（deslop）")
    expect(draft.text).toContain("图的局部组织与查询路径")
    expect(draft.text).not.toContain("作者承担创作责任")
    const proseDiscuss = await adapter.loadSynopsisDiscussSystemRules({ includeProseRules: true })
    expect(proseDiscuss.text).not.toContain("图的局部组织与查询路径")
    for (const { text } of [draft, proseDiscuss, await adapter.loadSynopsisDiscussSystemRules({ includeWritingDescription: true })]) {
      expect(text.split("## 正文基本要求")).toHaveLength(2)
      expect(text).toMatch(/## 正文基本要求[\s\S]*先把事情写通[\s\S]*按人物自身的思路与声口写每个角色[\s\S]*把句子放回正文判断[\s\S]*## 场面重心与信息投放/u)
      expect(text).toContain("不替人物添加没有依据的知识、观点或口头禅")
      expect(text).toContain("叙述偏短不等于对白也偏短，某类配角的示例不等于所有配角的声口")
      expect(text).toContain("不另加请示、表态或新发现作为条件")
      expect(text).toMatch(/若只改写法，保留原来的论点、前提与回应[\s\S]*行动顺序、视角、信息揭示时机/u)
      expect(text).toContain("## 自动场景调度")
      expect(text).toContain("## 局部改稿保真")
      expect(text.split("## 场面重心与信息投放")).toHaveLength(2)
      expect(text.split("## 交锋、举证与人物措辞")).toHaveLength(2)
      expect(text.split("只为递出下一句解释的空追问才值得压缩")).toHaveLength(2)
      expect(text).toContain("针对前提、证据或推论的追问和来回，本身就是交锋")
      expect(text).not.toMatch(/# 对话与台词（dialogue）|战术话轮与高密度台词专项|\*\*信息随对话展开\*\*/u)
    }
    expect(proseDiscuss.text).not.toContain("# 批量推演规划（卷粒度）")
    expect(proseDiscuss.text).not.toContain("Stage 6：文风档案生成与单独重建")
    const query = await adapter.loadTurnSystemRules({ phase: "draft", workflow: "query" })
    expect(query.text).toContain("# 查询事实规则")
    expect(query.text).toContain("设定集/readme.md")
    expect(query.text).not.toMatch(/交给出现规划|original_work_download|不得开始正式推演/u)
    expect(query.text).not.toContain("# 06 写作描写")
    expect(query.text).not.toContain("# 去 AI 味（deslop）")
    expect(query.text).not.toContain("图的局部组织与查询路径")
    const commitReview = await adapter.loadTurnSystemRules({ phase: "commit_review" })
    expect(commitReview.text).toContain("作者承担创作责任")
    expect(commitReview.text).toContain("图的局部组织与查询路径")
    expect((await adapter.loadTurnSystemRules({ phase: "revision_review" })).text)
      .toContain("# 修订审核规则")
  })

  it("lists and explicitly loads only the three composition writing skills and two review skills", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    expect((await adapter.listSkills()).map(({ id }) => id)).toEqual(explicitSkills.map(([id]) => id))
    for (const id of [...fixedRuleIds, ...passivePromptIds, "edit-draft"]) {
      await expect(adapter.loadSkill(id)).rejects.toThrow(`Unknown skill: ${id}`)
    }
    for (const [id, heading] of explicitSkills) {
      const skill = await adapter.loadSkill(id, { includeReferences: false })
      expect(skill).toMatchObject({ skillId: id, includeReferences: false })
      expect(skill.text).toContain(`【skill:${id}】`)
      expect(skill.text).toContain(heading)
      await expect(adapter.loadPrompt(id)).rejects.toThrow(`Unknown passive prompt: ${id}`)
    }

    const draftSkill = await adapter.loadSkill("outline-to-draft")
    expect(draftSkill.text).toContain("回读新旧接缝")
    expect(draftSkill.text).toContain("普通 `edit_file` 或专用 `edit_draft`")
    expect(draftSkill.text).toContain("普通 `write_file` 或专用 `write_draft`")
    expect(draftSkill.text).toContain("正文写法遵循系统提示词《06 写作描写》")
    expect(draftSkill.text).toContain("`draft_chunk_accepted` 只表示收到分块")
    expect(draftSkill.text).toContain("有 `draftVersionId` 才能报告已保存版本")
    expect(draftSkill.text).toContain("`saved: false` 仅为完整构思的临时稿")
    const references = await adapter.loadSkill("outline-to-draft", { includeReferences: true })
    const naming = "命名、称谓、术语与可识别性一致性专项"
    expect(draftSkill.text).not.toContain(naming)
    expect(references.text).toContain(naming)
    expect(references.text).not.toMatch(/## 场面重心与信息投放|## 交锋、举证与人物措辞|# 对话与台词（dialogue）|战术话轮与高密度台词专项/u)
    expect(draftSkill.text).toContain("铜铃只响一次")
    const review = await adapter.loadSkill("draft-style-review")
    expect(review.text).toContain('{"verdict":"pass","issues":[],"ops":[]}')
    expect(review.text).toContain('{"loadSkills":["outline-to-draft"]')
    expect(review.text).toContain("为可安全局部修复的正文问题提供实际替换")
  })

  it("loads only passive prompts in the default packs for each phase", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const explicitBodies = await Promise.all(explicitSkills.map(async ([id]) => (
      (await adapter.loadSkill(id)).text.replace(/^【skill:[^\n]+\n\n---\n\n/u, "").trim()
    )))
    for (const [phase, expected] of [
      ["synopsis_discuss", ["discuss-workflow", "plot-synopsis"]],
      ["draft", ["formal-draft-writing"]],
    ] as const) {
      expect(defaultPromptIdsForPhase(phase)).toEqual(expected)
      const pack = await adapter.loadDefaultPromptPack(phase)
      expect(pack.text).toContain(`【prompt-pack:${phase}】`)
      expect(pack.text.match(/【prompt:[a-z0-9-]+】/gu)).toEqual(expected.map((id) => `【prompt:${id}】`))
      expect(pack.text).not.toMatch(/【skill(?:-pack)?:/u)
      for (const body of explicitBodies) {
        expect(body.length).toBeGreaterThan(0)
        expect(pack.text).not.toContain(body)
      }
    }
    const formalDraftPack = await adapter.loadDefaultPromptPack("draft")
    expect(formalDraftPack.text).toContain("# 用户要求 + 梗概 + 细纲 → 正文草稿")
    expect(formalDraftPack.text).toContain("artifact.contentMarkdown")
    const extractionPack = await adapter.loadDefaultPromptPack("settings_extraction")
    expect(defaultPromptIdsForPhase("settings_extraction")).toEqual([])
    expect(extractionPack.text).not.toContain("一主题一文件优先")
    expect((await adapter.loadSkill("ingestion-settings-extraction", { includeReferences: true })).text)
      .toContain("一主题一文件优先")
  })

  it("resolves only the selected ingestion guide and reference through explicit loading", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const shared = await adapter.loadChapterIngestion()
    expect(INGESTION_SKILLS).toHaveLength(19)
    expect(new Set(INGESTION_SKILLS.map(({ phase }) => phase)).size).toBe(INGESTION_SKILLS.length)
    for (const { id, phase } of INGESTION_SKILLS) {
      const primary = await adapter.loadSkill(id)
      const complete = await adapter.loadSkill(id, { includeReferences: true })
      const phasePrompt = await adapter.loadChapterIngestion(phase)
      expect(shared.text).not.toContain(id)
      const doc = ingestionStagePromptDocForPhase(phase)
      if (doc === undefined) {
        expect(["revision_review", "semantic_review"]).toContain(phase)
        expect(phasePrompt).toEqual(shared)
      } else {
        expect(phasePrompt.ref).toContain(doc.resourcePath)
        expect(phasePrompt.text).toContain(`当前入库子阶段 \`${phase}\``)
        expect(phasePrompt.text).toContain(`\`${id}\``)
      }
      expect(phasePrompt.text).not.toContain(`# ${phase}`)
      expect(complete).toMatchObject({ skillId: id, includeReferences: true })
      expect(complete.text).toContain(`# ${phase}`)
      expect(complete.text.length).toBeGreaterThan(primary.text.length)
      for (const other of INGESTION_SKILLS.filter((item) => item.id !== id)) {
        expect(phasePrompt.text).not.toContain(`\`${other.id}\``)
      }
    }
  })

  it("loads shared discussion guidance from the editable compose phase sections", async () => {
    const composePath = "resources/v1/prompt-docs/stages/02-compose.md"
    const composeOverride = [
      "<!-- skill:plot-synopsis -->\n旧情节提示\n<!-- /skill:plot-synopsis -->",
      "<!-- phase:plot-synopsis -->\n情节阶段覆写\n<!-- /phase:plot-synopsis -->",
      "<!-- skill:discuss-workflow -->\n旧工作流提示\n<!-- /skill:discuss-workflow -->",
      "<!-- phase:discuss-workflow -->\n讨论阶段覆写\n<!-- /phase:discuss-workflow -->",
    ].join("\n")
    const adapter = new NodePromptResourceAdapter(packageRoot, {
      readOverride: (path) => Promise.resolve(path === composePath ? composeOverride : undefined),
    })
    const pack = await adapter.loadDefaultPromptPack("synopsis_discuss")
    expect(pack.text).toContain("情节阶段覆写")
    expect(pack.text).toContain("讨论阶段覆写")
    expect(pack.text).not.toMatch(/旧情节提示|旧工作流提示/u)
  })

  it("loads the passive book guides from their standalone resources", async () => {
    const overrides = new Map([
      ["resources/v1/prompt-docs/stages/02-compose.md", [
        "<!-- skill:book-cold-start -->\n旧开书段落\n<!-- /skill:book-cold-start -->",
        "<!-- skill:starsea-writing -->\n旧写作段落\n<!-- /skill:starsea-writing -->",
      ].join("\n")],
      ["resources/skills/book-cold-start/SKILL.md", "独立开书资源"],
      ["resources/skills/starsea-writing/SKILL.md", "独立写作资源"],
    ])
    const adapter = new NodePromptResourceAdapter(packageRoot, {
      readOverride: (path) => Promise.resolve(overrides.get(path)),
    })
    const coldStart = await adapter.loadPrompt("book-cold-start")
    expect(coldStart.text).toContain("【prompt:book-cold-start】")
    expect(coldStart.text).toContain("独立开书资源")
    expect(coldStart.text).not.toContain("旧开书段落")
    const writing = await adapter.loadPrompt("starsea-writing")
    expect(writing.text).toContain("【prompt:starsea-writing】")
    expect(writing.text).toContain("独立写作资源")
    expect(writing.text).not.toContain("旧写作段落")
  })

  it("loads the canonical compose phase prompt for synopsis discussion", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const phase = await adapter.loadComposePrompt()
    const full = await adapter.loadComposePrompt("full")
    const edit = await adapter.loadComposePrompt("edit")
    const review = await adapter.loadComposePrompt("review")
    expect((await adapter.loadPhase("synopsis_discuss")).ref).toContain("prompt-docs/stages/02-compose.md")
    for (const prompt of [phase, full, edit, review]) {
      expect(prompt.ref).toContain("prompt-docs/stages/02-compose.md")
      expect(prompt.text).toContain("创作台构思")
    }
    for (const prompt of [phase, full, edit]) {
      expect(prompt.text).toContain("本轮只讨论时用普通文本")
      expect(prompt.text).toContain("显式调用 `load_skill`")
      for (const [id, heading] of explicitSkills) {
        expect(prompt.text).toContain(`\`${id}\``)
        expect(prompt.text).not.toContain(heading)
      }
    }
    expect(phase.text).not.toContain("## 完整构思")
    expect(phase.text).not.toContain("只读写本轮任务所需的材料")
    expect(review.text).not.toContain("load_skill")
    for (const [id, heading] of explicitSkills) {
      expect(review.text).not.toContain(id)
      expect(review.text).not.toContain(heading)
    }
    expect(full.text).toContain("## 完整构思")
    expect(full.text).toContain("调用 `composition_review`")
    expect(full.text).toContain("两审都通过，才保存最终草稿版本")
    expect(full.text).toContain("<composition-review-result>")
    expect(edit.text).toContain("只读写本轮任务所需的材料")
    const formalDraft = await adapter.loadDefaultPromptPack("draft")
    for (const { text } of [phase, edit, review, formalDraft]) {
      expect(text).not.toMatch(/<composition-review-result>|调用 `composition_review`/u)
    }
    expect(review.text).toContain("只给结论与建议")
    expect(review.text).not.toContain("只读写本轮任务所需的材料")
  })

  it("does not expose the retired deslop skill script through the skill whitelist", () => {
    expect(resolveWhitelistedSkillScript({
      promptPackageRoot: packageRoot,
      skillId: "webnovel-deslop",
      scriptBasename: "scan-template-tells.mjs",
    })).toBeUndefined()
  })
})
