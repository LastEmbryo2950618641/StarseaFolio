export type SearchReplaceOp = Readonly<{ oldText: string; newText: string }>

export type ChapterEditFailure = Readonly<{
  code: "invalid_edit_ops" | "old_text_not_found" | "old_text_not_unique" | "file_tool_edit_failed"
  failedOpIndex?: number
  matchCount?: number
  nearbyText?: readonly string[]
}>

type ChapterPatchErrorDetails = Omit<ChapterEditFailure, "code"> & Readonly<{
  code: ChapterEditFailure["code"] | "base_digest_mismatch" | "edit_base_missing"
  baseDigest?: string
  draftVersionId?: string
  draftLabel?: string
}>

/** A patch failed before any of its operations were saved. */
export class ChapterPatchError extends Error {
  constructor(message: string, readonly details: ChapterPatchErrorDetails) {
    super(message)
  }
}

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n")
}

/** Runs file operations on chapter snapshots. The caller owns authorization and persistence. */
export interface ChapterFileToolsPort {
  read(content: string, signal?: AbortSignal): Promise<string>
  write(content: string, signal?: AbortSignal): Promise<string>
  edit(content: string, ops: readonly SearchReplaceOp[], signal?: AbortSignal): Promise<string>
}
