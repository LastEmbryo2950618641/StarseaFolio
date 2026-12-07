import { link } from "node:fs/promises"
import { tmpdir } from "node:os"
import { describe, expect, it, vi } from "vitest"

import { createOpenCodeChapterFileTools } from "../src/infrastructure/filesystem/opencode-chapter-file-tools.js"
import { replace } from "../src/infrastructure/filesystem/vendor/opencode/edit-match.mjs"

// Model the mobile filesystem capability, not the host platform or the author's wording.
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  link: vi.fn(async () => { throw Object.assign(new Error("hard links unavailable"), { code: "EACCES" }) }),
}))

const { read, write, edit } = createOpenCodeChapterFileTools(tmpdir())

describe("embedded OpenCode chapter tools", () => {
  it("reads and writes an entire UTF-8 snapshot without display truncation", async () => {
    const chapter = `\uFEFF${"这是完整章节的一行。".repeat(8_000)}\r\n末尾\r\n`
    expect(await read(chapter)).toBe(chapter)
    expect(await write(chapter)).toBe(chapter)
  })

  it("writes concurrent independent snapshots on filesystems without hard links", async () => {
    const texts = ["", "站台。\r\n", "\uFEFF书稿\n"]
    expect(await Promise.all(texts.map(content => write(content)))).toEqual(texts)
    expect(link).not.toHaveBeenCalled()
  })

  it("applies successive replacements while preserving BOM, CRLF and unrelated text", async () => {
    await expect(edit("\uFEFF开头\r\n旧内容\r\n结尾\r\n", [
      { oldText: "旧内容", newText: "新内容" },
      { oldText: "新内容\n结尾", newText: "修订内容\n结尾" },
    ])).resolves.toBe("\uFEFF开头\r\n修订内容\r\n结尾\r\n")
  })

  it("delegates whitespace-tolerant matches to OpenCode", async () => {
    await expect(edit("# 细纲\n  - 旧约定  \n- 保留场景\n", [
      { oldText: "    - 旧约定", newText: "  - 新约定  " },
    ])).resolves.toBe("# 细纲\n  - 新约定  \n- 保留场景\n")
  })

  it.each(["\n", "\r\n"])("preserves non-target bytes when a whole line matches only after whitespace normalization (%j)", async (eol) => {
    const body = ["\uFEFF首段。", "", "第二段有  两处空格。", "", "收尾。", ""].join(eol)
    await expect(edit(body, [{ oldText: "第二段有 两处空格。", newText: "第二段改好。" }]))
      .resolves.toBe(body.replace("第二段有  两处空格。", "第二段改好。"))
  })

  it("keeps the last CRLF of a loosely matched multiline block and leaves mixed line endings alone", async () => {
    const body = "\uFEFF首行。\n上一段。\r\n  锚点  \r\n第二行  \r\n\n尾段。\n"
    await expect(edit(body, [{ oldText: "锚点\n第二行", newText: "新一行\n新二行" }]))
      .resolves.toBe("\uFEFF首行。\n上一段。\r\n新一行\r\n新二行\r\n\n尾段。\n")
  })

  it("edits repeated fuzzy CRLF matches literally without consuming their line breaks", () => {
    expect(replace("旧  句\r\n旧  句\r\n", "旧 句", "$&", true)).toBe("$&\r\n$&\r\n")
  })

  it("reports the failing operation after a preceding operation succeeded on the snapshot", async () => {
    const source = "“都起来。”\n\n一屋子人起得参差不齐。\n\n他指了指门口。"
    const intermediate = source.replace("都起来", "慢慢起来")
    await expect(edit(source, [
      { oldText: "都起来", newText: "慢慢起来" },
      { oldText: "“起来。”\n\n一屋子人起得参差不齐。\n\n“按印。”", newText: "替换后的段落" },
    ])).rejects.toMatchObject({ details: {
      code: "old_text_not_found", failedOpIndex: 1, matchCount: 0, nearbyText: [intermediate],
    } })
  })

  it("reports repeated anchors and includes examples from the snapshot", async () => {
    await expect(edit("甲说同一句。\n乙说同一句。\n", [{ oldText: "同一句", newText: "改" }]))
      .rejects.toMatchObject({ details: { code: "old_text_not_unique", failedOpIndex: 0, nearbyText: [expect.any(String), expect.any(String)] } })
  })

  it("rejects an empty batch, an empty anchor, and a no-op", async () => {
    for (const ops of [[], [{ oldText: "", newText: "新" }], [{ oldText: "旧", newText: "旧" }]]) {
      await expect(edit("旧", ops)).rejects.toMatchObject({ details: { code: "invalid_edit_ops" } })
    }
  })

  it("propagates cancellation before operating on a snapshot", async () => {
    const reason = new Error("取消章节操作")
    const signal = AbortSignal.abort(reason)
    await expect(edit("旧", [{ oldText: "旧", newText: "新" }], signal)).rejects.toBe(reason)
  })
})
