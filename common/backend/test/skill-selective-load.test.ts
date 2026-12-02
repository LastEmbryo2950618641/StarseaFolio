import { resolve } from "node:path"

import { describe, expect, it } from "vitest"
import {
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
  "starsea-writing", "discuss-workflow", "plot-synopsis", "book-cold-start", "user-to-synopsis",
  "synopsis-to-outline", "outline-to-draft", "settings-revision",
]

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
    }
    const draft = await adapter.loadTurnSystemRules({ phase: "draft" })
    expect(draft.text).toContain("# 去 AI 味（deslop）")
    expect(draft.text).toContain("图的局部组织与查询路径")
    expect(draft.text).not.toContain("作者承担创作责任")
    const proseDiscuss = await adapter.loadSynopsisDiscussSystemRules({ includeProseRules: true })
    expect(proseDiscuss.text).toContain("# 对话与台词（dialogue）")
    expect(proseDiscuss.text).not.toContain("图的局部组织与查询路径")
    expect(proseDiscuss.text).not.toContain("# 批量推演规划（卷粒度）")
    expect(proseDiscuss.text).not.toContain("Stage 6：文风档案生成与单独重建")
    const query = await adapter.loadTurnSystemRules({ phase: "draft", workflow: "query" })
    expect(query.text).toContain("# 查询事实规则")
    expect(query.text).not.toContain("# 去 AI 味（deslop）")
    expect(query.text).not.toContain("图的局部组织与查询路径")
    const commitReview = await adapter.loadTurnSystemRules({ phase: "commit_review" })
    expect(commitReview.text).toContain("作者承担创作责任")
    expect(commitReview.text).toContain("图的局部组织与查询路径")
    expect((await adapter.loadTurnSystemRules({ phase: "revision_review" })).text)
      .toContain("# 修订审核规则")
  })

  it("only lists and explicitly loads the two on-demand skills", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    expect((await adapter.listSkills()).map(({ id }) => id)).toEqual(["edit-draft", "draft-style-review"])
    for (const id of [...fixedRuleIds, ...passivePromptIds]) {
      await expect(adapter.loadSkill(id)).rejects.toThrow(`Unknown skill: ${id}`)
    }

    const editDraft = await adapter.loadSkill("edit-draft", { includeReferences: false })
    expect(editDraft.skillId).toBe("edit-draft")
    expect(editDraft.text).toContain("【skill:edit-draft】")
    expect(editDraft.text).toContain("去 AI 味提醒")
    expect(editDraft.text).toContain("自检")

    const review = await adapter.loadSkill("draft-style-review")
    expect(review.skillId).toBe("draft-style-review")
    expect(review.text).toContain("【skill:draft-style-review】")
    expect(review.text).toContain("# 去 AI 味审核")
    expect(review.text).toContain('{"verdict":"pass","issues":[],"ops":[]}')
    expect(review.text).toContain("每个可安全局部修复的问题都应给出实际替换")
  })

  it("loads only passive prompts in the default packs for each phase", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const explicitBodies = await Promise.all(["edit-draft", "draft-style-review"].map(async (id) => (
      (await adapter.loadSkill(id)).text.replace(/^【skill:[^\n]+\n\n---\n\n/u, "").trim()
    )))
    for (const [phase, expected] of [
      ["synopsis_discuss", ["discuss-workflow", "plot-synopsis"]],
      ["draft", ["outline-to-draft"]],
      ["settings_extraction", ["settings-revision"]],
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
    const extractionPack = await adapter.loadDefaultPromptPack("settings_extraction")
    expect(extractionPack.text).toContain("# 设定集修订规则")
    expect(extractionPack.text).toContain("一主题一文件优先")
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
    expect(phase.text).toContain("本轮只讨论时用普通文本")
    expect(phase.text).not.toContain("<review-draft-style/>")
    expect(phase.text).not.toContain("完整构思材料齐备后")
    expect(full.text).toContain("完整构思材料齐备后")
    expect(full.text).toContain("完整构思的交稿与去 AI 味审核")
    expect(full.text).toContain("<review-draft-style/>")
    expect(edit.text).toContain("只读写本轮任务所需的材料")
    expect(edit.text).not.toContain("<review-draft-style/>")
    expect(review.text).not.toContain("<review-draft-style/>")
    expect((await adapter.loadDefaultPromptPack("draft")).text).not.toContain("<review-draft-style/>")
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
