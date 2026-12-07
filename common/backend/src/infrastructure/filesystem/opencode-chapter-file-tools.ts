import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ChapterPatchError, normalizeNewlines, type ChapterFileToolsPort } from "../../application/chapters/chapter-file-tools-port.js"
import { createWorkspaceTools } from "./opencode-workspace-tools.mjs"

type FileTools = Awaited<ReturnType<typeof createWorkspaceTools>>
const snapshotPath = "chapter.md"

/** The host owns the scratch directory. In particular, Android's system /tmp is not writable. */
export function createOpenCodeChapterFileTools(snapshotDirectory: string): ChapterFileToolsPort {
  async function withSnapshot<T>(
    initial: string,
    signal: AbortSignal | undefined,
    action: (tools: FileTools) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted()
    await mkdir(snapshotDirectory, { recursive: true, mode: 0o700 })
    const root = await mkdtemp(join(snapshotDirectory, "starseafolio-opencode-"))
    try {
      signal?.throwIfAborted()
      // Reserve our private working file exclusively. OpenCode can then atomically
      // replace it without a hard link. The real book's create-only gate is separate.
      await writeFile(join(root, snapshotPath), initial, {
        encoding: "utf8", flag: "wx", mode: 0o600,
        ...(signal === undefined ? {} : { signal }),
      })
      const tools = await createWorkspaceTools({ root, home: join(root, ".protected") })
      const result = await action(tools)
      signal?.throwIfAborted()
      return result
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof ChapterPatchError) throw error
      throw new Error(`OpenCode 章节文件工具：${safeToolMessage(error)}`)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  return {
    read(content, signal) {
      return withSnapshot(content, signal, (tools) => tools.readSnapshot(snapshotPath, signal))
    },

    write(content, signal) {
      return withSnapshot("", signal, async (tools) => {
        const options = signal === undefined ? {} : { signal }
        await tools.execute("write", { filePath: snapshotPath, content }, options)
        const written = await tools.readSnapshot(snapshotPath, signal)
        if (written !== content) throw new Error("整稿写入后的内容与提交内容不一致。")
        return written
      })
    },

    async edit(content, ops, signal) {
      signal?.throwIfAborted()
      if (ops.length === 0) {
        throw new ChapterPatchError("编辑操作不能为空。", { code: "invalid_edit_ops" })
      }
      return withSnapshot(content, signal, async (tools) => {
        const options = signal === undefined ? {} : { signal }
        for (const [failedOpIndex, { oldText, newText }] of ops.entries()) {
          const oldString = normalizeNewlines(oldText)
          const newString = normalizeNewlines(newText)
          try {
            await tools.execute("edit", { filePath: snapshotPath, oldString, newString }, options)
          } catch (error) {
            signal?.throwIfAborted()
            const reason = safeToolMessage(error)
            const conflict = error instanceof Error && "code" in error && error.code === "EDIT_CONFLICT"
            const fail = (code: ChapterPatchError["details"]["code"], message: string, details = {}) =>
              new ChapterPatchError(`第 ${failedOpIndex + 1} 条编辑失败：${message}`, { code, failedOpIndex, ...details })
            if (conflict && reason.startsWith("Could not find oldString")) {
              const current = normalizeNewlines(await tools.readSnapshot(snapshotPath, signal))
              const preview = `${JSON.stringify(oldText.slice(0, 120))}${oldText.length > 120 ? "…" : ""}`
              throw new ChapterPatchError(
                `找不到要替换的原文（第 ${failedOpIndex + 1} 条 oldText 未命中）：${preview}`,
                { code: "old_text_not_found", failedOpIndex, matchCount: 0, nearbyText: nearbyAnchors(current, oldString) },
              )
            }
            if (conflict && reason.startsWith("Found multiple matches")) {
              const current = normalizeNewlines(await tools.readSnapshot(snapshotPath, signal))
              const first = current.indexOf(oldString)
              const second = first < 0 ? -1 : current.indexOf(oldString, first + 1)
              throw fail("old_text_not_unique", "要替换的原文不唯一，请补充上下文。", {
                nearbyText: second < 0 ? [] : [excerptAt(current, first), excerptAt(current, second)],
              })
            }
            if (conflict && (oldString === "" || oldString === newString)) {
              throw fail("invalid_edit_ops", oldString === "" ? "oldText 不能为空。" : "oldText 与 newText 相同。")
            }
            throw fail("file_tool_edit_failed", `OpenCode 章节文件工具：${reason}`)
          }
        }
        return tools.readSnapshot(snapshotPath, signal)
      })
    },
  }
}

function safeToolMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/starseafolio-opencode-[^\\/\s'"：]+/gu, "章节副本")
}

function excerptAt(content: string, offset: number): string {
  return content.slice(Math.max(0, offset - 80), offset + 180)
}

/** Diagnostics only, run after OpenCode rejects an anchor. */
function nearbyAnchors(content: string, oldText: string): readonly string[] {
  const lines = oldText.split("\n").map((line) => line.trim()).filter((line) => line.length >= 4).slice(0, 20)
  for (const probe of [...lines, ...lines.map((line) => line.slice(0, 20))]) {
    const at = content.indexOf(probe)
    if (at >= 0 && content.indexOf(probe, at + 1) < 0) return [excerptAt(content, at)]
  }
  return []
}
