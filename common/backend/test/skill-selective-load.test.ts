import { resolve } from "node:path"

import { describe, expect, it } from "vitest"
import {
  PLATFORM_BASE_RULE_RESOURCES,
  SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES,
  WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES,
  defaultSkillIdsForPhase,
} from "@starseafolio/prompt-contracts"

import { resolveWhitelistedSkillScript } from "../src/application/chapters/skill-script-whitelist.js"
import { NodePromptResourceAdapter } from "../src/infrastructure/prompts/node-prompt-resource-adapter.js"

const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")

describe("skill selective loading", () => {
  it("keeps platform system composites free of vendor fulltext", () => {
    for (const vendor of WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES) {
      expect(PLATFORM_BASE_RULE_RESOURCES).not.toContain(vendor)
    }
    expect(PLATFORM_BASE_RULE_RESOURCES.some((path) => path.includes("skill-index"))).toBe(false)
    // 独立 skill 索引已移除：写作规则并入系统提示词，阶段 skill 由默认包注入。
    expect(SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES.some((path) => path.includes("skill-index"))).toBe(false)
  })

  it("loads skill bodies and default packs from adapter", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const system = await adapter.loadTurnSystemRules()
    const discussSystem = await adapter.loadSynopsisDiscussSystemRules()
    const overview = await adapter.loadWorldRulesOverview()
    expect(system.text).toContain(overview.text.trim())
    expect(discussSystem.text).toContain(overview.text.trim())
    expect(overview.text).toContain("你负责虚构小说的创作与续写")
    expect(system.text).not.toContain("平台 Skill 索引")
    expect(discussSystem.text).not.toContain("平台 Skill 索引")
    expect(system.text).toContain("专项参考要点")
    expect(discussSystem.text).toContain("专项参考要点")
    expect(system.text).toContain("# 去 AI 味（deslop）")
    expect(system.text).toContain("不得把明确意思改写成抽象概念、象征或口号")
    expect(system.text).toContain("使用现代中文，不擅自转成古白话、文言句法或仿古腔")
    expect(system.text).toContain("把人变成规矩")

    const skill = await adapter.loadSkill("webnovel-deslop", { includeReferences: false })
    expect(skill.skillId).toBe("webnovel-deslop")
    expect(skill.text).toContain("【skill:webnovel-deslop】")
    expect(skill.text).toContain("去 AI 味")

    const pack = await adapter.loadDefaultSkillPack("synopsis_discuss")
    expect(defaultSkillIdsForPhase("synopsis_discuss")).toEqual([
      "starsea-writing",
      "discuss-workflow",
      "plot-synopsis",
    ])
    for (const id of defaultSkillIdsForPhase("synopsis_discuss")) {
      expect(pack.text).toContain(`【skill:${id}】`)
    }
    // 阶段 skill 不再进 discuss 默认包（由 service 按本轮动作拼进 phasePrompt）。
    expect(pack.text.match(/【skill:[a-z0-9-]+】/gu)).toHaveLength(3)
    for (const stageSkillId of [
      "user-to-synopsis",
      "synopsis-to-outline",
      "book-cold-start",
      "settings-revision",
      "webnovel-deslop",
      "webnovel-dialogue",
      "outline-to-draft",
      "edit-draft",
    ]) {
      expect(pack.text).not.toContain(`【skill:${stageSkillId}】`)
    }

    const editDraft = await adapter.loadSkill("edit-draft", { includeReferences: false })
    expect(editDraft.skillId).toBe("edit-draft")
    expect(editDraft.text).toContain("【skill:edit-draft】")
    expect(editDraft.text).toContain("去 AI 味提醒")
    expect(editDraft.text).toContain("自检")

    const draftPack = await adapter.loadDefaultSkillPack("draft")
    expect(defaultSkillIdsForPhase("draft")).toEqual(["outline-to-draft"])
    for (const id of defaultSkillIdsForPhase("draft")) {
      expect(draftPack.text).toContain(`【skill:${id}】`)
    }

    // settings_extraction 默认挂载《设定集修订规则》，且与 draft 包互不串味。
    const extractionPack = await adapter.loadDefaultSkillPack("settings_extraction")
    expect(defaultSkillIdsForPhase("settings_extraction")).toEqual(["settings-revision"])
    expect(extractionPack.text).toContain("【skill-pack:settings_extraction】")
    expect(extractionPack.text).toContain("【skill:settings-revision】")
    expect(extractionPack.text.match(/【skill:[a-z0-9-]+】/gu)).toHaveLength(1)
    expect(extractionPack.text).toContain("# 设定集修订规则")
    expect(extractionPack.text).toContain("一主题一文件优先")
    for (const id of defaultSkillIdsForPhase("draft")) {
      expect(extractionPack.text).not.toContain(`【skill:${id}】`)
    }
  })

  it("registers the audit-only skill and loads its standalone content on demand", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    expect(await adapter.listSkills()).toContainEqual(expect.objectContaining({
      id: "draft-style-review",
      name: "去 AI 味审核",
      injectPolicy: "onDemand",
      defaultPhases: [],
    }))
    const review = await adapter.loadSkill("draft-style-review")
    expect(review.text).toContain("# 去 AI 味审核")
    expect(review.text).toContain('{"verdict":"pass","issues":[]}')
    expect(review.text).toContain("不生成、续写、重写或替换小说段落")
  })

  it("loads the canonical compose phase prompt for synopsis discussion", async () => {
    const adapter = new NodePromptResourceAdapter(packageRoot)
    const phase = await adapter.loadComposePrompt()
    // 讨论默认取构思阶段文档；无显式 stage 时按技术子阶段取对应小节。
    expect((await adapter.loadPhase("synopsis_discuss")).ref).toContain("prompt-docs/stages/02-compose.md")
    expect(phase.ref).toContain("prompt-docs/stages/02-compose.md")
    expect(phase.text).toContain("创作台构思的回复协议")
    expect(phase.text).toContain("本轮只讨论时用普通文本")
    expect(phase.text).toContain("完整构思默认一次交齐")
  })

  it("resolves whitelisted skill scripts only", () => {
    const ok = resolveWhitelistedSkillScript({
      promptPackageRoot: packageRoot,
      skillId: "webnovel-deslop",
      scriptBasename: "scan-template-tells.mjs",
    })
    expect(ok?.replaceAll("\\", "/")).toContain("webnovel-deslop/scripts/scan-template-tells.mjs")
    expect(resolveWhitelistedSkillScript({
      promptPackageRoot: packageRoot,
      skillId: "webnovel-deslop",
      scriptBasename: "../secret.mjs",
    })).toBeUndefined()
  })
})
