import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { buildTree, WorkspaceTree } from "../src/features/workspace/WorkspaceTree.js"
import { WorkspaceNameDialog } from "../src/features/workspace/WorkspaceNameDialog.js"
import {
  canCreateFolderInDirectory,
  canCreateMarkdownInDirectory,
  canDeleteWorkspacePath,
  resolveCreateDestination,
  resolveWorkspaceLockKind,
} from "../src/features/workspace/workspace-locks.js"

describe("workspace locks", () => {
  it("keeps the characters folder fixed and exposes only character creation there", () => {
    expect(resolveWorkspaceLockKind("设定集/人物")).toBe("immutable_scaffold")
    expect(canDeleteWorkspacePath("设定集/人物")).toBe(false)
    expect(canCreateFolderInDirectory("设定集/人物")).toBe(false)
    expect(canCreateMarkdownInDirectory("设定集/人物")).toBe(true)
    expect(canCreateMarkdownInDirectory("设定集/人物/子目录")).toBe(false)
    expect(resolveCreateDestination("设定集/人物/林照.json")).toBe("设定集/人物")
    expect(resolveWorkspaceLockKind("世界推演规则/人物设定.md")).toBe("immutable_scaffold")
    expect(canDeleteWorkspacePath("设定集/人物/林照.json")).toBe(true)
  })
  it("locks platform rules and scaffolding without treating every top-level folder as read-only", () => {
    expect(resolveWorkspaceLockKind("设定集")).toBe("immutable_scaffold")
    expect(resolveWorkspaceLockKind("设定集/readme.md")).toBe("immutable_scaffold")
    expect(resolveWorkspaceLockKind("设定集/人物/顾青衡.md")).toBeUndefined()
    expect(resolveWorkspaceLockKind("世界推演规则/基础规则/base-rules.md")).toBe("immutable_scaffold")
    expect(resolveWorkspaceLockKind("章节正文/第一章 开端.md")).toBe("chapter_workflow")
    expect(resolveWorkspaceLockKind("章节正文/第一章 开端 [剧情梗概].md")).toBeUndefined()
    expect(canDeleteWorkspacePath("设定集/人物/顾青衡.md")).toBe(true)
    expect(canDeleteWorkspacePath("设定集/readme.md")).toBe(false)
    expect(canCreateMarkdownInDirectory("表现输出/笔风规则")).toBe(true)
    expect(canCreateFolderInDirectory("表现输出/笔风规则")).toBe(true)
    expect(canCreateFolderInDirectory("章节正文")).toBe(true)
    expect(canCreateFolderInDirectory("章节正文/第一卷 测试")).toBe(false)
    expect(canCreateMarkdownInDirectory("世界推演规则/基础规则")).toBe(false)
    expect(resolveWorkspaceLockKind("提示词/系统记忆/系统提示词")).toBeUndefined()
    expect(resolveWorkspaceLockKind("提示词/系统记忆/系统提示词/MEMORY.md")).toBeUndefined()
    expect(canCreateMarkdownInDirectory("提示词/系统记忆/系统提示词")).toBe(false)
    expect(canCreateFolderInDirectory("提示词/系统记忆/系统提示词")).toBe(false)
    expect(canCreateMarkdownInDirectory("提示词/用户规则/阶段提示词")).toBe(true)
    expect(canCreateMarkdownInDirectory("提示词/用户规则")).toBe(false)
    expect(canCreateFolderInDirectory("提示词/用户规则/系统提示词")).toBe(false)
    expect(canCreateFolderInDirectory("提示词/用户规则")).toBe(false)
    expect(resolveCreateDestination("设定集/人物/顾青衡.md")).toBe("设定集/人物")
    expect(resolveCreateDestination("世界推演规则/基础规则/base-rules.md")).toBe("设定集")
    expect(resolveCreateDestination("表现输出/笔风规则")).toBe("表现输出/笔风规则")
  })

  it("treats the prompt library as editable but keeps prompt files from being deleted", () => {
    expect(resolveWorkspaceLockKind("提示词")).toBeUndefined()
    expect(resolveWorkspaceLockKind("提示词/基础规则/系统提示词")).toBeUndefined()
    expect(resolveWorkspaceLockKind("提示词/基础规则/系统提示词/写作基调.md")).toBeUndefined()
    expect(resolveWorkspaceLockKind("世界推演规则/总览.md")).toBe("immutable_scaffold")
    expect(resolveWorkspaceLockKind("世界推演规则/基础规则")).toBe("immutable_scaffold")
    expect(canCreateMarkdownInDirectory("提示词")).toBe(false)
    expect(canCreateMarkdownInDirectory("提示词/基础规则/系统提示词")).toBe(false)
    expect(canCreateFolderInDirectory("提示词")).toBe(false)
    expect(canCreateFolderInDirectory("提示词/用户规则/阶段提示词/梗概阶段")).toBe(false)
    expect(canCreateMarkdownInDirectory("世界推演规则/基础规则")).toBe(false)
    expect(canDeleteWorkspacePath("提示词/基础规则/系统提示词/写作基调.md")).toBe(false)
    expect(canDeleteWorkspacePath("世界推演规则/基础规则/base-rules.md")).toBe(false)
    expect(canDeleteWorkspacePath("世界推演规则/总览.md")).toBe(false)
    expect(resolveCreateDestination("提示词/基础规则/系统提示词/写作基调.md")).toBe("设定集")
    expect(resolveCreateDestination("提示词")).toBe("设定集")
  })

  it("allows markdown but not nested folders under 本作品描写", () => {
    expect(resolveWorkspaceLockKind("表现输出/本作品描写")).toBe("immutable_scaffold")
    expect(canCreateMarkdownInDirectory("表现输出/本作品描写")).toBe(true)
    expect(canCreateFolderInDirectory("表现输出/本作品描写")).toBe(false)
    expect(canDeleteWorkspacePath("表现输出/本作品描写/压抑氛围.md")).toBe(true)
    expect(canDeleteWorkspacePath("表现输出/本作品描写")).toBe(false)
    expect(resolveCreateDestination("表现输出/本作品描写")).toBe("表现输出/本作品描写")
  })

  it("does not mark every top-level directory with a read-only lock badge", () => {
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [
        { path: "设定集", kind: "directory" },
        { path: "设定集/人物.md", kind: "file" },
        { path: "参考文件", kind: "directory" },
        { path: "表现输出/笔风规则", kind: "directory" },
        { path: "世界推演规则/基础规则", kind: "directory" },
        { path: "世界推演规则/基础规则/base-rules.md", kind: "file" },
      ],
      selectedPath: "设定集/人物.md",
      onSelect: () => {},
      onSelectLineage: () => {},
      onRefresh: () => {},
      onCreateMarkdown: () => {},
      onCreateDirectory: () => {},
      onDeletePath: () => {},
    }))
    expect(html).toContain('aria-label="新建 Markdown"')
    expect(html).toContain('aria-label="新建文件夹"')
    expect(html).not.toContain("上传")
    // Selection path expands ancestors; unrelated folders stay collapsed by default.
    expect(html).toContain('aria-label="设定集"')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('aria-label="在 设定集 下新建 Markdown"')
    expect(html).toContain('aria-label="删除 人物.md"')
    expect(html).toContain('aria-label="表现输出"')
    expect(html).not.toContain('aria-label="在 笔风规则 下新建 Markdown"')
    // Collapsed platform-rules folder: no nested lock badge rendered, and no top-level "只读".
    expect(html).not.toContain("只读</span>")
  })

  it("renders prompt files with a prompt badge instead of the platform read-only lock", () => {
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [
        { path: "世界推演规则", kind: "directory" },
        { path: "世界推演规则/基础规则", kind: "directory" },
        { path: "世界推演规则/基础规则/base-rules.md", kind: "file" },
        { path: "提示词", kind: "directory" },
        { path: "提示词/基础规则/系统提示词", kind: "directory" },
        { path: "提示词/基础规则/系统提示词/写作基调.md", kind: "file" },
      ],
      selectedPath: "提示词/基础规则/系统提示词/写作基调.md",
      onSelect: () => {},
      onSelectLineage: () => {},
      onRefresh: () => {},
      onCreateMarkdown: () => {},
      onCreateDirectory: () => {},
      onDeletePath: () => {},
    }))
    expect(html).not.toContain("平台只读")
    expect(html).not.toContain("tree-row-lock")
    expect(html).toContain('aria-label="写作基调.md（系统）"')
    expect(html).not.toContain('aria-label="在 系统提示词 下新建 Markdown"')
    expect(html).not.toContain('aria-label="在 提示词 下新建文件夹"')
    expect(html).not.toContain('aria-label="删除 写作基调.md"')
  })

  it("shows file creation on user rule categories and requires a prompt type before naming", () => {
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [{ path: "提示词/用户规则/阶段提示词", kind: "directory" }, { path: "提示词/系统记忆/系统提示词", kind: "directory" }],
      selectedPath: "提示词/用户规则/阶段提示词/草稿阶段.md",
      onSelect: () => {}, onSelectLineage: () => {}, onRefresh: () => {},
      onCreateMarkdown: () => {}, onCreateDirectory: () => {},
    }))
    expect(html).not.toContain('aria-label="在 用户规则 下新建文件夹"')
    expect(html).toContain('aria-label="在 阶段提示词 下新建 Markdown"')
    expect(html).not.toContain('aria-label="在 阶段提示词 下新建文件夹"')
    const dialog = renderToStaticMarkup(React.createElement(WorkspaceNameDialog, {
      kind: "file", parentPath: "提示词/用户规则/阶段提示词", onConfirm: () => {}, onCancel: () => {},
    }))
    expect(dialog).toContain("请选择提示词类型")
    expect(dialog).toContain('class="creation-desk-focus-trigger"')
    expect(dialog).toContain('aria-haspopup="listbox"')
    expect(dialog).not.toContain("<select")
    expect(dialog).not.toContain("<input")
    expect(dialog).toMatch(/data-testid="workspace-name-confirm" disabled/)
  })

  it("shows 卷大纲 while retaining the original workspace path", () => {
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [{ path: "大纲", kind: "directory" }, { path: "大纲/第一卷.梗概.md", kind: "file" }],
      selectedPath: undefined,
      onSelect: () => {}, onSelectLineage: () => {}, onRefresh: () => {},
    }))
    expect(html).toContain('data-tree-path="大纲"')
    expect(html).toContain('aria-label="卷大纲"')
    expect(html).toContain(">卷大纲</span>")
    expect(html).not.toContain('data-tree-path="卷大纲"')
  })

  it("orders 提示词 right after 世界推演规则", () => {
    const tree = buildTree([
      { path: "设定集", kind: "directory" },
      { path: "提示词", kind: "directory" },
      { path: "世界推演规则", kind: "directory" },
    ])
    expect(tree.filter((node) => node.kind === "directory").map((node) => node.path))
      .toEqual(["世界推演规则", "提示词", "设定集"])
  })

  it("shows the root skill library next to prompts with read-only skill entries", () => {
    const skillPath = "技能/draft-style-review.md"
    const html = renderToStaticMarkup(React.createElement(WorkspaceTree, {
      entries: [
        { path: "设定集", kind: "directory" },
        { path: skillPath, kind: "file", displayName: "去 AI 味审核" },
        { path: "提示词", kind: "directory" },
        { path: "提示词/技能/去AI味.md", kind: "file" },
        { path: "技能", kind: "directory" },
      ],
      selectedPath: skillPath,
      onSelect: () => {}, onSelectLineage: () => {}, onRefresh: () => {},
      onCreateMarkdown: () => {}, onCreateDirectory: () => {}, onDeletePath: () => {},
    }))
    expect(html.indexOf('aria-label="提示词"')).toBeLessThan(html.indexOf('aria-label="技能"'))
    expect(html.indexOf('aria-label="技能"')).toBeLessThan(html.indexOf('aria-label="设定集"'))
    expect(html).toContain('aria-label="去 AI 味审核（技能）"')
    expect(html).toContain('class="tree-row-virtual-badge">技能</span>')
    expect(html).not.toContain("提示词/技能/")
    expect(html).not.toContain('aria-label="新建 Markdown"')
    expect(html).not.toContain('aria-label="在 技能 下新建文件夹"')
    expect(canDeleteWorkspacePath(skillPath)).toBe(false)
    expect(canCreateMarkdownInDirectory("技能")).toBe(false)
    expect(canCreateFolderInDirectory("技能")).toBe(false)
  })

  it("assembles nested inventory even when parents are missing from the list", () => {
    const tree = buildTree([
      { path: "设定集/人物/顾青衡.md", kind: "file" },
      { path: "表现输出/笔风规则/默认笔风规则.md", kind: "file" },
    ])
    const settings = tree.find((node) => node.path === "设定集")
    expect(settings?.children[0]?.path).toBe("设定集/人物")
    expect(settings?.children[0]?.children[0]?.path).toBe("设定集/人物/顾青衡.md")
  })
})
