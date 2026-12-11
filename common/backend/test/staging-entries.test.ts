import { describe, expect, it } from "vitest"

import {
  assertStagingMarkdownEdit,
  evictStagingEntries,
  mergeStagingPatches,
  parseStagingEntries,
  serializeStagingEntries,
  STAGING_FILE_KEYS,
} from "../src/application/chapters/staging-entries.js"

describe("staging entries", () => {
  it("round-trips parse and serialize", () => {
    const markdown = serializeStagingEntries("本章讨论笔记", [{
      entryId: "e1",
      title: "清冷求道",
      body: "基调已确认",
      status: "open",
      updatedAtMs: 100,
    }])
    const parsed = parseStagingEntries(markdown)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.entryId).toBe("e1")
    expect(parsed[0]?.title).toBe("清冷求道")
    expect(parsed[0]?.body).toContain("基调已确认")
  })

  it.each(Object.values(STAGING_FILE_KEYS))("preserves managed entry metadata in %s", (path) => {
    const before = serializeStagingEntries("暂存资料", [{
      entryId: "entry-1", title: "旧标题", body: "旧正文", status: "pending_promote",
      updatedAtMs: 100, sourceMessageId: "message-1", promoteTargetPath: "设定集/线索.md",
    }]).replaceAll("\n", "\r\n")
    const edited = before.replaceAll("旧标题", "新标题").replace("旧正文", "新正文")
    expect(() => assertStagingMarkdownEdit(path, before, edited)).not.toThrow()
    for (const changed of [
      before.replace("entry-1", "entry-2"),
      before.replace("pending_promote", "settled"),
      before.replace("message-1", "message-2"),
      before.replace("设定集/线索.md", "设定集/新线索.md"),
      "# 移除全部条目",
      `${before}\r\n## entry:added\r\n`,
    ]) expect(() => assertStagingMarkdownEdit(path, before, changed)).toThrow("暂存条目只能修改标题或内容")
  })

  it("merges patches without downgrading settled", () => {
    const merged = mergeStagingPatches(
      [{
        entryId: "e1",
        title: "旧",
        body: "旧正文",
        status: "settled",
        updatedAtMs: 1,
        settledAtMs: 1,
      }],
      [{ entryId: "e1", title: "新", body: "新正文", status: "open" }],
      50,
      () => "x",
    )
    expect(merged[0]?.status).toBe("settled")
    expect(merged[0]?.body).toBe("新正文")
  })

  it("evicts settled before open when over budget", () => {
    const openEntry = {
      entryId: "open",
      title: "进行中",
      body: "y".repeat(20),
      status: "open" as const,
      updatedAtMs: 2,
    }
    const settledEntry = {
      entryId: "old-settled",
      title: "旧已落盘",
      body: "x".repeat(400),
      status: "settled" as const,
      updatedAtMs: 1,
      settledAtMs: 1,
    }
    const openOnlyChars = serializeStagingEntries("本章讨论笔记", [openEntry]).length
    const files = {
      "暂存区/本章讨论笔记.md": [settledEntry, openEntry],
    }
    const result = evictStagingEntries(
      files,
      openOnlyChars + 10,
      (_key, entries) => serializeStagingEntries("本章讨论笔记", entries),
    )
    expect(result.removedTitles).toContain("旧已落盘")
    expect(result.files["暂存区/本章讨论笔记.md"]?.some((entry) => entry.entryId === "open")).toBe(true)
  })
})
