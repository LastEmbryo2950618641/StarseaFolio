export type SearchReplaceOp = Readonly<{
  oldText: string
  newText: string
}>

export type SearchReplaceSuccess = Readonly<{
  ok: true
  content: string
  appliedCount: number
}>

export type SearchReplaceFailure = Readonly<{
  ok: false
  reason: string
  failedOpIndex: number
  code: "invalid_edit_ops" | "old_text_not_found" | "old_text_not_unique"
  matchCount?: number
  nearbyText?: readonly string[]
}>

/** A patch failed before any of its operations were saved. */
export class ChapterPatchError extends Error {
  constructor(message: string, readonly details: Readonly<{
    code: SearchReplaceFailure["code"] | "base_digest_mismatch" | "edit_base_missing"
    baseDigest?: string
    draftVersionId?: string
    draftLabel?: string
    failedOpIndex?: number
    matchCount?: number
    nearbyText?: readonly string[]
  }>) {
    super(message)
  }
}

export type SearchReplaceResult = SearchReplaceSuccess | SearchReplaceFailure

/** Apply sequential exact unique replacements. All-or-nothing. */
export function applySearchReplace(
  source: string,
  ops: readonly SearchReplaceOp[],
): SearchReplaceResult {
  if (ops.length === 0) {
    return { ok: false, code: "invalid_edit_ops", reason: "bodyEdits.ops 不能为空", failedOpIndex: -1 }
  }
  let content = normalizeNewlines(source)
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]!
    const oldText = normalizeNewlines(op.oldText)
    if (oldText.length === 0) {
      return {
        ok: false,
        code: "invalid_edit_ops",
        reason: `第 ${index + 1} 条 oldText 为空`,
        failedOpIndex: index,
      }
    }
    const occurrences = countOccurrences(content, oldText)
    if (occurrences === 0) {
      const preview = op.oldText.length <= 120 ? JSON.stringify(op.oldText) : `${JSON.stringify(op.oldText.slice(0, 120))}…`
      return {
        ok: false,
        code: "old_text_not_found",
        reason: `找不到要替换的原文（第 ${index + 1} 条 oldText 未命中）：${preview}`,
        failedOpIndex: index,
        matchCount: 0,
        nearbyText: findNearbyText(content, oldText),
      }
    }
    if (occurrences > 1) {
      const first = content.indexOf(oldText)
      return {
        ok: false,
        code: "old_text_not_unique",
        reason: `要替换的原文不唯一（第 ${index + 1} 条 oldText 出现 ${occurrences} 次）`,
        failedOpIndex: index,
        matchCount: occurrences,
        nearbyText: [
          excerptAt(content, first),
          excerptAt(content, content.indexOf(oldText, first + 1)),
        ],
      }
    }
    const at = content.indexOf(oldText)
    content = content.slice(0, at) + normalizeNewlines(op.newText) + content.slice(at + oldText.length)
  }
  return { ok: true, content, appliedCount: ops.length }
}

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n")
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return count
    count += 1
    from = at + 1
  }
}

function excerptAt(content: string, offset: number): string {
  return content.slice(Math.max(0, offset - 80), offset + 180)
}

/** Find a surviving line or prefix as evidence, never as a replacement target. */
function findNearbyText(content: string, oldText: string): readonly string[] {
  const lines = oldText.split("\n").map((line) => line.trim()).filter((line) => line.length >= 4).slice(0, 20)
  for (const probe of [...lines, ...lines.map((line) => line.slice(0, 20))]) {
    const first = content.indexOf(probe)
    if (first >= 0 && content.indexOf(probe, first + 1) < 0) return [excerptAt(content, first)]
  }
  return []
}
