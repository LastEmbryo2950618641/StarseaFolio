import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

import { BASE_RULES_RESOURCE, PLATFORM_BASE_RULE_RESOURCES, promptDefinitions } from "../src/index.js"

describe("user revision authority", () => {
  it("prioritizes explicit revisions and requires dependent planning to be updated through native writes", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const baseRules = readFileSync(resolve(packageRoot, BASE_RULES_RESOURCE), "utf8")
    const discussion = readFileSync(resolve(packageRoot, promptDefinitions.synopsis_discuss.resourcePath), "utf8")
    expect(baseRules).toContain("用户最新明确的创作或修订指令")
    expect(baseRules).toContain("旧答案、旧设定、旧规划和历史 AI 提案")
    expect(baseRules).toContain("不得将规划目标当成已发生事实")
    expect(baseRules).toContain("不能以“已确认”或“图中已有”为由拒绝用户修订")
    const activeBase = readFileSync(resolve(packageRoot, PLATFORM_BASE_RULE_RESOURCES[0]!), "utf8")
    expect(activeBase).toContain("按作者本轮明确的目标、范围和宿主发放的权限")
    expect(activeBase).toContain("明确修订走当前修订通道")
    expect(activeBase).toContain("规划不自动成为授权或已发生的事实")
    expect(discussion).toContain("授权内受影响的材料走当前结构化字段或专用工具提交")
    expect(discussion).toContain("范围外的关联问题只指出")
    expect(discussion).toContain("设定修订保留其暂存与确认流程")
    expect(discussion).toContain("收到成功回执后再报告改动")
    expect(discussion).toContain("实质歧义才向作者确认")
  })
})
