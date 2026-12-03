import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { WorkspaceTree } from "../src/features/workspace/WorkspaceTree.js"
import { BASE_RULE_FILE_DISPLAY_NAMES, workspaceTreeLabel } from "../src/features/workspace/workspace-tree-labels.js"
import { isSharedPresentationRulePath, resolveWorkspaceAbsolutePath } from "../src/features/workspace/workspace-paths.js"

describe("workspace tree labels", () => {
  it("maps platform base rules to readable Chinese names without touching their real paths", () => {
    expect(Object.keys(BASE_RULE_FILE_DISPLAY_NAMES)).toHaveLength(11)
    expect(new Set(Object.values(BASE_RULE_FILE_DISPLAY_NAMES)).size).toBe(11)
    for (const [path, label] of Object.entries(BASE_RULE_FILE_DISPLAY_NAMES)) {
      expect(path.startsWith("世界推演规则/基础规则/")).toBe(true)
      expect(path.endsWith(".md")).toBe(true)
      expect(label.length).toBeGreaterThan(0)
    }
    expect(workspaceTreeLabel("世界推演规则/基础规则/base-rules.md", "base-rules.md")).toBe("基础规则")
    expect(workspaceTreeLabel("世界推演规则/基础规则/batch-volume-deduction-plan.md", "batch-volume-deduction-plan.md"))
      .toBe("整卷推演规划")
  })

  it("keeps the real file name for unmapped files", () => {
    expect(workspaceTreeLabel("设定集/人物/林照.md", "林照.md")).toBe("林照.md")
    expect(workspaceTreeLabel("世界推演规则/总览.md", "总览.md")).toBe("总览.md")
  })

  it("keeps the Chinese display labels for existing legacy skill mirrors", () => {
    expect(workspaceTreeLabel("世界推演规则/基础规则/user-to-synopsis-guide.md", "user-to-synopsis-guide.md"))
      .toBe("用户要求→梗概")
    expect(workspaceTreeLabel("世界推演规则/基础规则/synopsis-to-outline-guide.md", "synopsis-to-outline-guide.md"))
      .toBe("梗概→细纲")
    expect(workspaceTreeLabel("世界推演规则/基础规则/outline-to-draft-guide.md", "outline-to-draft-guide.md"))
      .toBe("细纲→正文草稿")
  })

  it("renders new prompt-document labels and keeps the real name in the hover title", () => {
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [
        { path: "提示词", kind: "directory" },
        { path: "提示词/基础规则", kind: "directory" },
        { path: "提示词/基础规则/系统提示词", kind: "directory" },
        { path: "提示词/基础规则/系统提示词/01-世界与基础规则.md", kind: "file" },
      ],
      selectedPath: "提示词/基础规则/系统提示词/01-世界与基础规则.md",
      onSelect: () => {},
      onSelectLineage: () => {},
      onRefresh: () => {},
    }))
    expect(html).toContain(">01-世界与基础规则.md</span>")
    expect(html).toContain("写作基调.md（系统）".replace("写作基调.md", "01-世界与基础规则.md"))
  })

  it("renders a separate editable file and phase badge for each ingestion stage", () => {
    const directory = "提示词/基础规则/阶段提示词"
    const stages = ["抽取并写入设定", "风格抽取与融合", "准备修订与证据", "分析依赖与影响",
      "生成图变更", "独立审核与查询验证", "更新推演前沿", "校验并提交"]
    const files = stages.map((label, index) => `${String(index + 5).padStart(2, "0")}-${label}.md`)
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: files.map((name) => ({ path: `${directory}/${name}`, kind: "file" as const })),
      selectedPath: `${directory}/${files[0]}`,
      onSelect: () => {},
      onSelectLineage: () => {},
      onRefresh: () => {},
    }))
    for (const [index, label] of stages.entries()) {
      expect(html).toContain(`${files[index]}（${label}）`)
      expect(html).toContain(`class="tree-row-virtual-badge">${label}</span>`)
    }
  })

  it("resolves the Chinese compose prompt path without adding a line suffix", () => {
    expect(resolveWorkspaceAbsolutePath("提示词/基础规则/阶段提示词/02-构思阶段.md", {
      workspaceRootRef: "C:\\Books\\名册归位",
    })).toBe("C:\\Books\\名册归位\\提示词\\基础规则\\阶段提示词\\02-构思阶段.md")
  })

  it("resolves absolute paths for project files and shared presentation rules", () => {
    const roots = { workspaceRootRef: "C:\\Books\\雾港纪事", sharedPresentationRoot: "D:\\SharedRules" }
    expect(resolveWorkspaceAbsolutePath("设定集/人物/林照.md", roots))
      .toBe("C:\\Books\\雾港纪事\\设定集\\人物\\林照.md")
    expect(resolveWorkspaceAbsolutePath("表现输出/描写规则/压抑氛围.md", roots))
      .toBe("D:\\SharedRules\\表现输出\\描写规则\\压抑氛围.md")
    expect(resolveWorkspaceAbsolutePath("表现输出/笔风规则/冷硬叙事.md", { workspaceRootRef: "C:\\Books\\雾港纪事" }))
      .toBe("C:\\Books\\雾港纪事\\表现输出\\笔风规则\\冷硬叙事.md")
    expect(isSharedPresentationRulePath("表现输出/描写规则/压抑氛围.md")).toBe(true)
    expect(isSharedPresentationRulePath("表现输出/描写规则")).toBe(false)
    expect(isSharedPresentationRulePath("设定集/人物/林照.md")).toBe(false)
  })
})
