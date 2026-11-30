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

  it("keeps fixed writing and settings rules in both system composites", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const overview = await adapter.loadWorldRulesOverview()
    expect(overview.text).toContain("你负责虚构小说的创作与续写")
    for (const { text } of [await adapter.loadTurnSystemRules(), await adapter.loadSynopsisDiscussSystemRules()]) {
      expect(text).toContain(overview.text.trim())
      expect(text).not.toContain("平台 Skill 索引")
      for (const body of [
        "# 去 AI 味（deslop）", "# 对话与台词（dialogue）", "# 人味 / 失控感（human）",
        "# 情绪描写 · 演出来别喊出来（emotion）", "# 37. 项目风格手册与角色声音规范",
        "# 106. 命名、称谓、术语与可识别性一致性专项", "# 75. 对话潜台词、战术话轮与高密度台词专项",
        "文风档案生成与单独重建", "# 设定集默认查询规则", "专项参考要点",
        "不得把明确意思改写成抽象概念、象征或口号", "使用现代中文，不擅自转成古白话、文言句法或仿古腔",
        "把人变成规矩",
      ]) expect(text).toContain(body)
    }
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
    expect(review.text).toContain('{"verdict":"pass","issues":[]}')
    expect(review.text).toContain("不生成、续写、重写或替换小说段落")
  })

  it("loads only passive prompts in the default packs for each phase", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const explicitBodies = await Promise.all(["edit-draft", "draft-style-review"].map(async (id) => (
      (await adapter.loadSkill(id)).text.replace(/^【skill:[^\n]+\n\n---\n\n/u, "").trim()
    )))
    for (const [phase, expected] of [
      ["synopsis_discuss", ["starsea-writing", "discuss-workflow", "plot-synopsis"]],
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
    // 讨论默认取构思阶段文档；无显式阶段时按技术子阶段取对应小节。
    expect((await adapter.loadPhase("synopsis_discuss")).ref).toContain("prompt-docs/stages/02-compose.md")
    expect(phase.ref).toContain("prompt-docs/stages/02-compose.md")
    expect(phase.text).toContain("创作台构思的回复协议")
    expect(phase.text).toContain("本轮只讨论时用普通文本")
    expect(phase.text).toContain("完整构思默认一次交齐")
  })

  it("does not expose the retired deslop skill script through the skill whitelist", () => {
    expect(resolveWhitelistedSkillScript({
      promptPackageRoot: packageRoot,
      skillId: "webnovel-deslop",
      scriptBasename: "scan-template-tells.mjs",
    })).toBeUndefined()
  })
})
