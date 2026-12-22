import type { SynopsisConversationStreamRun } from "@starseafolio/contracts"

const MAX_ARG_CHARS = 120

export function compositionToolLabel(name: string) {
  if (name === "temporary_draft") return "临时草稿"
  if (name === "review_setting_logic") return "设定集与治理图审核"
  if (name === "review_composition_style") return "AI 味道与文风审核"
  return undefined
}

/** Body-heavy write tools: collapse huge markdown/body into a char count in the call signature. */
const WRITE_BODY_TOOLS = new Set([
  "write_synopsis",
  "write_outline",
  "write_draft",
])

/**
 * Claude Code–style call signature for discuss tool/bash activity:
 * `run(command)` or `run(toolName, key=value, …)`.
 */
export function formatSynopsisToolRunCall(run: Readonly<{
  name: string
  action: "describe" | "invoke"
  arguments?: string | undefined
}>): string {
  if (run.name === "review_draft_style") return "去 AI 味审核"
  if (run.action === "describe") {
    if (run.name === "load_skill") {
      const skillId = extractLoadSkillId(run.arguments)
      return skillId === undefined
        ? "load_skill(action=describe)"
        : `load_skill(${skillId}, action=describe)`
    }
    return `run(${run.name}, action=describe)`
  }
  const parsed = tryParseArgs(run.arguments)
  if (run.name === "load_skill") {
    const skillId = stringField(parsed, "skillId")
    const withRefs = parsed?.includeReferences === true
    if (skillId === undefined) return "load_skill()"
    return withRefs ? `load_skill(${skillId}, includeReferences=true)` : `load_skill(${skillId})`
  }
  if (run.name === "bash") {
    const command = stringField(parsed, "command") ?? (run.arguments?.trim() || "")
    const cwd = stringField(parsed, "cwd")
    if (cwd === undefined || cwd.length === 0) return `run(${quoteArg(command)})`
    return `run(${quoteArg(command)}, cwd=${quoteArg(cwd)})`
  }
  if (WRITE_BODY_TOOLS.has(run.name) && parsed !== undefined) {
    return formatWriteToolCall(run.name, parsed)
  }
  if (run.name === "edit_draft" && parsed !== undefined) {
    return formatEditDraftCall(parsed)
  }
  if (parsed === undefined) {
    const raw = run.arguments?.trim()
    return raw === undefined || raw.length === 0
      ? `run(${run.name})`
      : `run(${run.name}, ${truncate(raw)})`
  }
  const parts = Object.entries(parsed).map(([key, value]) => `${key}=${formatValue(value)}`)
  return parts.length === 0 ? `run(${run.name})` : `run(${run.name}, ${parts.join(", ")})`
}

export function formatSynopsisToolRunStatus(run: Pick<SynopsisConversationStreamRun, "status">): string {
  if (run.status === "running") return "执行中"
  if (run.status === "failed") return "失败"
  return "完成"
}

/** Collapsed run-block title: show tool / skill name instead of a bare "run". */
export function formatSynopsisRunningSegmentLabel(
  items: readonly Readonly<{
    name: string
    action: "describe" | "invoke"
    arguments?: string | undefined
    status: SynopsisConversationStreamRun["status"]
  }>[],
  options?: Readonly<{ streaming?: boolean }>,
): string {
  const streaming = options?.streaming === true
  const active = items.some((item) => item.status === "running")
  if (items.length > 0 && items.every((item) => item.name === "load_skill")) {
    const ids = [...new Set(items
      .map((item) => extractLoadSkillId(item.arguments))
      .filter((id): id is string => id !== undefined))]
    if (ids.length === 1) {
      return streaming && active ? `loading skill · ${ids[0]}` : `loaded skill · ${ids[0]}`
    }
    if (ids.length > 1) {
      return streaming && active
        ? `loading skills · ${ids.join(", ")}`
        : `loaded skills · ${ids.join(", ")}`
    }
    return streaming && active ? "loading skill" : "loaded skill"
  }
  if (items.length > 0 && items.every((item) => item.name === "bash")) {
    return streaming && active ? "running" : "run"
  }
  if (items.length > 0 && items.every((item) => item.name === "write_draft")) {
    const chunkIndexes = items
      .map((item) => extractWriteDraftChunkIndex(item.arguments))
      .filter((index): index is number => index !== undefined)
    if (chunkIndexes.length === 1) {
      const label = `write_draft · chunk ${String(chunkIndexes[0])}`
      return streaming && active ? `running · ${label}` : label
    }
    if (chunkIndexes.length > 1) {
      const label = `write_draft · chunks ${chunkIndexes.join(",")}`
      return streaming && active ? `running · ${label}` : label
    }
  }
  const names = [...new Set(items.map((item) => compositionToolLabel(item.name) ?? item.name).filter((name) => name.trim().length > 0))]
  if (names.length === 1) {
    const toolName = names[0]!
    return streaming && active ? `running · ${toolName}` : toolName
  }
  if (names.length > 1 && names.length <= 3) {
    const joined = names.join(", ")
    return streaming && active ? `running · ${joined}` : joined
  }
  return streaming && active ? "running" : "run"
}

export function extractLoadSkillId(raw: string | undefined): string | undefined {
  return stringField(tryParseArgs(raw), "skillId")
}

function formatWriteToolCall(name: string, parsed: Record<string, unknown>): string {
  const parts: string[] = []
  if (name === "write_outline" && parsed.mode === "patch") {
    const ops = Array.isArray(parsed.ops) ? parsed.ops.length : 0
    parts.push("mode=patch", `ops=${String(ops)}`)
    const digest = stringField(parsed, "baseDigest")
    if (digest !== undefined) parts.push(`baseDigest=${quoteArg(digest)}`)
    return `run(${name}, ${parts.join(", ")})`
  }
  if (name === "write_draft" && parsed.mode === "chunk") {
    parts.push("mode=chunk")
    if (typeof parsed.chunkIndex === "number") parts.push(`chunkIndex=${String(parsed.chunkIndex)}`)
    if (parsed.done === true) parts.push("done=true")
    const body = stringField(parsed, "body")
    if (body !== undefined) parts.push(`body=${charCountLabel(body)}`)
    const heading = stringField(parsed, "heading")
    if (heading !== undefined) parts.push(`heading=${quoteArg(heading)}`)
    return `run(${name}, ${parts.join(", ")})`
  }
  const markdown = stringField(parsed, "markdown")
  if (markdown !== undefined) parts.push(`markdown=${charCountLabel(markdown)}`)
  const body = stringField(parsed, "body")
  if (body !== undefined) parts.push(`body=${charCountLabel(body)}`)
  const heading = stringField(parsed, "heading")
  if (heading !== undefined) parts.push(`heading=${quoteArg(heading)}`)
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "markdown" || key === "body" || key === "heading" || key === "mode" || key === "ops"
      || key === "chunkIndex" || key === "done") continue
    parts.push(`${key}=${formatValue(value)}`)
  }
  return parts.length === 0 ? `run(${name})` : `run(${name}, ${parts.join(", ")})`
}

function extractWriteDraftChunkIndex(raw: string | undefined): number | undefined {
  const parsed = tryParseArgs(raw)
  if (parsed?.mode !== "chunk") return undefined
  return typeof parsed.chunkIndex === "number" ? parsed.chunkIndex : undefined
}

function formatEditDraftCall(parsed: Record<string, unknown>): string {
  const parts: string[] = []
  const ops = Array.isArray(parsed.ops) ? parsed.ops.length : undefined
  if (ops !== undefined) parts.push(`ops=${String(ops)}`)
  const heading = stringField(parsed, "heading")
  if (heading !== undefined) parts.push(`heading=${quoteArg(heading)}`)
  const digest = stringField(parsed, "baseDigest")
  if (digest !== undefined) parts.push(`baseDigest=${quoteArg(digest)}`)
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "ops" || key === "heading" || key === "baseDigest") continue
    parts.push(`${key}=${formatValue(value)}`)
  }
  return parts.length === 0 ? "run(edit_draft)" : `run(edit_draft, ${parts.join(", ")})`
}

function charCountLabel(text: string): string {
  const chars = text.replace(/\s+/gu, "").length
  return `${String(chars)}字`
}

function tryParseArgs(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

function stringField(parsed: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = parsed?.[key]
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return quoteArg(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value === null) return "null"
  try {
    return quoteArg(JSON.stringify(value))
  } catch {
    return quoteArg(String(value))
  }
}

function quoteArg(value: string): string {
  const truncated = truncate(value)
  if (/^[\w./:@%+=,-]+$/u.test(truncated) && !truncated.includes(" ")) return truncated
  return JSON.stringify(truncated)
}

function truncate(value: string): string {
  if (value.length <= MAX_ARG_CHARS) return value
  return `${value.slice(0, MAX_ARG_CHARS - 1)}…`
}
