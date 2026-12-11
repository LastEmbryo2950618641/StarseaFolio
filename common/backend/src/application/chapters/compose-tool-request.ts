import type { SynopsisDiscussArtifact } from "@starseafolio/prompt-contracts"

import { ComposeProtocolError } from "./compose-artifact.js"

export type ComposeToolRequest = NonNullable<SynopsisDiscussArtifact["toolRequest"]>

// This grammar belongs only to the legacy structured compose flow, never to a Pi author turn.
// Mask Markdown examples without shifting offsets into the original response (including CRLF).
function protocolSurface(text: string): string {
  let fence: string | undefined
  return text.split("\n").map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.trimEnd())
    if (fence !== undefined) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined
    } else if (marker) {
      fence = marker[1]!
    } else if (!/^ {0,3}>|^(?: {4}|\t)/u.test(line)) return line
    return " ".repeat(line.length)
  }).join("\n")
}

/** Omit obsolete protocol blocks from model-facing history without interpreting or validating their arguments. */
export function omitHistoricalToolRequests(text: string): string {
  if (!text.includes("<")) return text
  const surface = protocolSurface(text)
  const tags = surface.matchAll(/^ {0,3}<(\/?)(tool-request|compose-tool-request|toolRequest|request_read)>[ \t]*(?:\r?\n|$)/gmu)
  let open: { name: string; start: number; bodyStart: number } | undefined
  let kept = ""
  let previous = 0
  for (const tag of tags) {
    const end = tag.index + tag[0].length
    const name = tag[2]!
    if (!tag[1]) {
      // An incomplete block must not consume the prose before a later block.
      open = { name, start: tag.index, bodyStart: end }
      continue
    }
    if (open?.name === name) {
      const body = surface.slice(open.bodyStart, tag.index).trimStart()
      const header = name === "request_read" ? /^(?:reads[ \t]*:|\{)/u : /^(?:name[ \t]*[:=]|\{)/u
      if (header.test(body)) {
        kept += text.slice(previous, open.start)
        previous = end
      }
    }
    open = undefined
  }
  return kept + text.slice(previous)
}

function hasStructuredRead(body: string): boolean {
  const value = body.trim()
  try {
    if (value.startsWith("reads:")) return Array.isArray(JSON.parse(value.slice("reads:".length)))
    return value.startsWith("{") && Array.isArray(JSON.parse(value)?.reads)
  } catch { return false }
}
const TOOL_NAMES = new Set([
  "chapter_workflow", "publish_draft", "restage_chapter", "bash", "todo_write", "memory_write",
  "load_skill", "conversation_archive", "graph_search", "original_work_search", "original_work_download",
  "character_update", "rename_chapter",
  "write_synopsis", "write_outline", "write_draft", "edit_draft",
  "read_file", "write_file", "edit_file",
])

/** Parse the optional plain-text tool request block used for non-native tools. */
export function parseComposeToolRequest(text: string): {
  text: string
  toolRequest?: ComposeToolRequest
} {
  if (!text.includes("<")) return { text }
  const surface = protocolSurface(text)
  // A native-only read printed as a standalone structured block needs correction, never dispatch.
  for (const read of surface.matchAll(/^ {0,3}<request_read>[ \t]*\r?\n([\s\S]*?)^ {0,3}<\/request_read>[ \t]*\r?$/gmu)) {
    if (hasStructuredRead(read[1]!)) throw new ComposeProtocolError("request_read 只能使用原生函数调用，不能写作文本标签。")
  }
  const tags = [...surface.matchAll(/^ {0,3}<(\/?)(tool-request|compose-tool-request|toolRequest)>[ \t]*\r?$/gmu)]
  const [open, close] = tags
  if (!open) return { text }
  if (!close || tags.length !== 2 || open[1] !== "" || close[1] !== "/" || open[2] !== close[2]) {
    throw new ComposeProtocolError("工具请求块不完整或重复。")
  }
  const start = open.index, end = close.index + close[0].length
  const body = text.slice(start + open[0].length, close.index).trim()
  let parsed: Record<string, unknown>
  if (body.startsWith("{")) {
    try {
      parsed = JSON.parse(body) as Record<string, unknown>
    } catch {
      throw new ComposeProtocolError("工具请求 JSON 无法解析。")
    }
  } else {
    parsed = {}
    for (const line of body.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const match = /^([A-Za-z]+)\s*([:=])\s*([\s\S]*)$/u.exec(trimmed)
      if (match === null || Object.hasOwn(parsed, match[1]!)) {
        throw new ComposeProtocolError("工具请求块存在重复字段或无效行。")
      }
      const field = match[1]!
      const value = match[3]!
      if (match[2] === "=" && value.startsWith('"')) {
        try {
          // An attribute value may wrap an already serialized arguments object.
          parsed[field] = JSON.parse(value)
        } catch {
          throw new ComposeProtocolError("工具请求块中的引号值无法解析。")
        }
      } else {
        parsed[field] = value
      }
    }
  }
  const name = parsed.name
  const action = parsed.action ?? (name === "read_file" || name === "write_file" || name === "edit_file" ? "invoke" : undefined)
  if (name === "request_read") {
    throw new ComposeProtocolError("request_read 只能使用原生函数调用，不能写在 <tool-request> 文本块里。")
  }
  if (typeof name !== "string" || !TOOL_NAMES.has(name)) throw new ComposeProtocolError("工具请求缺少有效工具名。")
  if (action !== "describe" && action !== "invoke") throw new ComposeProtocolError("工具请求的 action 必须为 describe 或 invoke。")
  const rawArguments = parsed.arguments
  const argumentText = rawArguments === undefined
    ? undefined
    : typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments)
  if (action === "invoke" && argumentText !== undefined) {
    try {
      JSON.parse(argumentText)
    } catch {
      throw new ComposeProtocolError("工具请求的 arguments 必须是有效 JSON。")
    }
  }
  if (action === "describe" && argumentText !== undefined) {
    throw new ComposeProtocolError("describe 工具请求不应带 arguments。")
  }
  return {
    text: `${text.slice(0, start)}\n${text.slice(end)}`.trim(),
    toolRequest: {
      name: name as ComposeToolRequest["name"],
      action,
      ...(argumentText === undefined ? {} : { arguments: argumentText }),
    },
  }
}
