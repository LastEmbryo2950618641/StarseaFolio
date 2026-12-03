import { describe, expect, it } from "vitest"
import {
  closeEditorDocuments,
  editorTabCloseTargets,
  openEditorDocument,
  saveEditorDocument,
  updateEditorDocument,
  type EditorDocument,
} from "../src/features/editor/editor-document-tabs.js"

describe("editor document tabs", () => {
  it("keeps independent unsaved buffers when opening and revisiting files", () => {
    let documents = openEditorDocument([], "设定集/甲.md").documents
    documents = updateEditorDocument(documents, "设定集/甲.md", { content: "原文甲", savedContent: "原文甲" })
    documents = updateEditorDocument(documents, "设定集/甲.md", { content: "未保存甲" })
    documents = openEditorDocument(documents, "设定集/乙.md").documents
    documents = updateEditorDocument(documents, "设定集/乙.md", { content: "原文乙", savedContent: "原文乙" })
    const revisited = openEditorDocument(documents, "设定集/甲.md")
    expect(revisited.documents).toHaveLength(2)
    expect(revisited.documents[0]).toEqual({ path: "设定集/甲.md", content: "未保存甲", savedContent: "原文甲" })
    expect(revisited.documents[1]?.content).toBe("原文乙")
  })

  it("blocks an eleventh distinct file, allows revisiting, and frees capacity after closing", () => {
    let documents: readonly EditorDocument[] = []
    for (let i = 1; i <= 10; i += 1) documents = openEditorDocument(documents, `设定集/${String(i)}.md`).documents
    const blocked = openEditorDocument(documents, "设定集/11.md")
    expect(blocked.accepted).toBe(false)
    expect(blocked.documents).toHaveLength(10)
    expect(openEditorDocument(documents, "设定集/1.md").accepted).toBe(true)
    const closed = closeEditorDocuments(documents, new Set(["设定集/4.md"]), "设定集/4.md")
    expect(openEditorDocument(closed.documents, "设定集/11.md").accepted).toBe(true)
  })

  it("uses the right-clicked file as the boundary and excludes it from directional closes", () => {
    const documents = [{ path: "甲.md" }, { path: "乙.md" }, { path: "丙.md" }, { path: "丁.md" }]
    expect(editorTabCloseTargets(documents, "乙.md", "right")).toEqual(["丙.md", "丁.md"])
    expect(editorTabCloseTargets(documents, "丙.md", "left")).toEqual(["甲.md", "乙.md"])
    expect(editorTabCloseTargets(documents, "甲.md", "left")).toEqual([])
    expect(editorTabCloseTargets(documents, "丁.md", "right")).toEqual([])
    expect(editorTabCloseTargets(documents, "未知.md", "all")).toEqual([])
  })

  it("closes all open files, including the anchor and active file", () => {
    const documents = [{ path: "甲.md" }, { path: "乙.md" }]
    const targets = editorTabCloseTargets(documents, "乙.md", "all")
    expect(targets).toEqual(["甲.md", "乙.md"])
    expect(closeEditorDocuments(documents, new Set(targets), "甲.md")).toEqual({ documents: [], activePath: undefined })
  })

  it("selects the first surviving file to the right, or the last survivor", () => {
    const documents = [{ path: "甲.md" }, { path: "乙.md" }, { path: "丙.md" }, { path: "丁.md" }]
    expect(closeEditorDocuments(documents, new Set(["乙.md", "丙.md"]), "乙.md").activePath).toBe("丁.md")
    expect(closeEditorDocuments(documents, new Set(["丙.md", "丁.md"]), "丙.md").activePath).toBe("乙.md")
  })

  it("keeps the active view and unsaved buffers when closing background files", () => {
    const active = { path: "甲.md", content: "未保存", savedContent: "原文" }
    const documents = [active, { path: "乙.md" }, { path: "丙.md" }]
    const targets = new Set(["乙.md", "丙.md"])
    expect(closeEditorDocuments(documents, targets, "甲.md")).toEqual({ documents: [active], activePath: "甲.md" })
    expect(closeEditorDocuments(documents, targets, undefined)).toEqual({ documents: [active], activePath: undefined })
  })

  it("does not overwrite newer edits when an earlier save completes", () => {
    const documents = [{ path: "甲.md", content: "保存期间的新修改", savedContent: "旧内容" }]
    expect(saveEditorDocument(documents, "甲.md", "本次保存内容")[0]).toEqual({
      path: "甲.md", content: "保存期间的新修改", savedContent: "本次保存内容",
    })
    expect(saveEditorDocument([], "已关闭.md", "保存内容")).toEqual([])
  })
})
