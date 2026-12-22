import { describe, expect, it } from "vitest"

import {
  AGENT_MEMORY_INDEX_MAX_BYTES,
  AGENT_MEMORY_INDEX_MAX_LINES,
  AGENT_MEMORY_INDEX_PATH,
  mergeAuthorMemory, projectAuthorMemory, readAuthorMemoryEntries, authorMemoryIndex, type AuthorMemoryEntry,
  isAgentMemoryIndexPath,
  isAgentMemoryPath,
  resolveAgentMemoryTopicPath,
  truncateAgentMemoryIndex,
} from "../src/application/chapters/agent-memory.js"

describe("agent memory helpers", () => {
  const first = { id: "a1", fragment: 1, text: "这里台词已经明说了，别再解释生气。" }
  const second = { id: "a2", fragment: 3, text: "又复述情绪了，读者从对白能看出来。" }
  const rule: AuthorMemoryEntry = { key: "对白情绪复述", scope: "observation", when: "对白已给出情绪", change: "删去同义旁白",
    readerBenefit: "让读者自己体会", exception: "内心与话语矛盾时保留反差", evidence: [{ id: first.id, quote: first.text }] }

  it("keeps an observation out of writing, promotes independent feedback once and honors a newer exception", () => {
    const old = "# 作者手记\n手工文字\n"
    const observed = mergeAuthorMemory(old, [rule], [first])
    expect(readAuthorMemoryEntries(observed)).toEqual([rule])
    expect(projectAuthorMemory(observed)).toBe(old.trim())
    const repeated = { ...rule, scope: "recurring" as const, evidence: [{ id: second.id, quote: second.text }] }
    const confirmed = mergeAuthorMemory(observed, [repeated], [second])
    expect(readAuthorMemoryEntries(confirmed)[0]?.evidence).toHaveLength(2)
    expect(projectAuthorMemory(confirmed)).toContain(rule.exception)
    expect(mergeAuthorMemory(confirmed, [repeated], [second])).toBe(confirmed)
    const later = { id: "a3", fragment: 1, text: "今后全书独白段除外，保留人物自我分析。" }
    const changed = mergeAuthorMemory(confirmed, [{ ...rule, scope: "book", exception: "独白段保留自我分析",
      evidence: [{ id: later.id, quote: later.text }] }], [later])
    expect(readAuthorMemoryEntries(changed)).toHaveLength(1)
    expect(projectAuthorMemory(changed)).toContain("独白段保留自我分析")
    expect(projectAuthorMemory(changed)).not.toContain(rule.exception)
    expect(changed.startsWith(old)).toBe(true)
    expect(authorMemoryIndex(authorMemoryIndex(old))).toBe(authorMemoryIndex(old))
  })

  it("rejects invented quotes, non-author ids and repeated citations of a single author message", () => {
    expect(mergeAuthorMemory("", [{ ...rule, evidence: [{ id: "tool", quote: first.text }] }], [first])).toBe("")
    expect(mergeAuthorMemory("", [{ ...rule, evidence: [{ id: first.id, quote: second.text }] }], [first])).toBe("")
    expect(mergeAuthorMemory("", [{ ...rule, scope: "recurring", evidence: [...rule.evidence, ...rule.evidence] }], [first])).toBe("")
  })

  it("recognizes Agent记忆 paths", () => {
    expect(isAgentMemoryPath(AGENT_MEMORY_INDEX_PATH)).toBe(true)
    expect(isAgentMemoryIndexPath(AGENT_MEMORY_INDEX_PATH)).toBe(true)
    expect(isAgentMemoryPath("提示词/系统记忆/系统提示词/preferences.md")).toBe(true)
    expect(isAgentMemoryPath("设定集/readme.md")).toBe(false)
  })

  it("resolves topic filenames under Agent记忆", () => {
    expect(resolveAgentMemoryTopicPath("preferences.md")).toBe("提示词/系统记忆/系统提示词/preferences.md")
    expect(resolveAgentMemoryTopicPath("提示词/系统记忆/系统提示词/纠错.md"))
      .toBe("提示词/系统记忆/系统提示词/纠错.md")
    expect(() => resolveAgentMemoryTopicPath("MEMORY.md")).toThrow(/不能覆盖 MEMORY/)
    expect(() => resolveAgentMemoryTopicPath("../逃逸.md")).toThrow()
    expect(() => resolveAgentMemoryTopicPath("nested/file.md")).toThrow(/单层/)
  })

  it("truncates oversized MEMORY.md indexes", () => {
    const lines = Array.from({ length: AGENT_MEMORY_INDEX_MAX_LINES + 20 }, (_, index) => `- item ${String(index)}`)
    const result = truncateAgentMemoryIndex(["# index", "", ...lines].join("\n"))
    expect(result.truncated).toBe(true)
    expect(result.text.split("\n").length).toBeLessThanOrEqual(AGENT_MEMORY_INDEX_MAX_LINES + 3)
    expect(new TextEncoder().encode(result.text).byteLength).toBeLessThanOrEqual(AGENT_MEMORY_INDEX_MAX_BYTES + 200)
  })
})
