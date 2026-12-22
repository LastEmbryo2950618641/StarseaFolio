import { digest } from "../../core/identity/digest.js"
import type { WorkspacePort } from "../workspace/ports/workspace-port.js"
import type { FoldAuthorMemory } from "../context/context-compacting-execution.js"

/** Project-local writing preferences and progressive topic index. */

export const AGENT_MEMORY_ROOT = "提示词/系统记忆/系统提示词" as const
export const AGENT_MEMORY_INDEX_PATH = `${AGENT_MEMORY_ROOT}/MEMORY.md` as const
export const AUTHOR_MEMORY_PATH = `${AGENT_MEMORY_ROOT}/系统记忆.md` as const

export type AuthorMemorySource = Readonly<{ id: string; text: string; fragment: number }>
export type AuthorMemoryEntry = Readonly<{
  key: string
  scope: "observation" | "recurring" | "book"
  when: string
  change: string
  readerBenefit: string
  exception: string
  evidence: readonly Readonly<{ id: string; quote: string }>[]
}>

const start = "<!-- worldseed-author-memory:v1 -->"
const end = "<!-- /worldseed-author-memory:v1 -->"
const managed = /<!-- worldseed-author-memory:v1 -->[\s\S]*?<!-- \/worldseed-author-memory:v1 -->/u
const limit = 24
const fields = ["when", "change", "readerBenefit", "exception"] as const
const singleLine = (value: unknown, max: number): value is string => typeof value === "string"
  && value.trim().length > 0 && value.length <= max && !/[\r\n<>]/u.test(value)

export function parseAuthorMemoryEntries(value: unknown): AuthorMemoryEntry[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, limit).flatMap((entry): AuthorMemoryEntry[] => {
    if (!entry || typeof entry !== "object" || typeof entry.key !== "string" || !/^[a-z0-9\u4e00-\u9fff-]{1,48}$/u.test(entry.key)
      || !["observation", "recurring", "book"].includes(entry.scope) || !fields.every(key => singleLine(entry[key], 300))
      || !Array.isArray(entry.evidence)) return []
    const evidence = (entry.evidence as unknown[]).slice(0, 4).flatMap(item => {
      if (!item || typeof item !== "object" || !("id" in item) || !("quote" in item)
        || !singleLine(item.id, 128) || !singleLine(item.quote, 200) || item.quote.trim().length < 4) return []
      return [{ id: item.id, quote: item.quote }]
    })
    return evidence.length ? [{ key: entry.key, scope: entry.scope, when: entry.when, change: entry.change,
      readerBenefit: entry.readerBenefit, exception: entry.exception, evidence }] : []
  })
}

export function readAuthorMemoryEntries(markdown: string): AuthorMemoryEntry[] {
  const block = managed.exec(markdown)?.[0]
  if (!block) return []
  const rows = block.replaceAll("\r\n", "\n").split(/^### /mu).slice(1).reverse()
  return parseAuthorMemoryEntries(rows.map(row => {
    const [heading, when, change, benefit, exception, ...quotes] = row.trim().split("\n")
    const [key, label] = (heading ?? "").split(" · ")
    const scope = label === "全书要求" ? "book" : label === "反复纠偏" ? "recurring" : "observation"
    return { key, scope, when: when?.replace(/^- 适用：/u, ""), change: change?.replace(/^- 写法：/u, ""),
      readerBenefit: benefit?.replace(/^- 读者收益：/u, ""), exception: exception?.replace(/^- 例外：/u, ""),
      evidence: quotes.flatMap(line => {
        const match = /^- 作者原话（([^）]+)）：「(.+)」$/u.exec(line)
        return match ? [{ id: match[1], quote: match[2] }] : []
      }) }
  }))
}

/** Keep only verbatim evidence from the author, never from model replies, receipts or summaries. */
export function mergeAuthorMemory(markdown: string, proposals: readonly AuthorMemoryEntry[], sources: readonly AuthorMemorySource[]): string {
  const known = new Map(sources.map(source => [source.id, source.text]))
  const prior = readAuthorMemoryEntries(markdown)
  const entries = new Map(prior.map(entry => [entry.key, entry]))
  for (const proposal of parseAuthorMemoryEntries(proposals)) {
    const old = entries.get(proposal.key)
    const fresh = proposal.evidence.filter(({ id, quote }) => known.get(id)?.includes(quote))
    if (!fresh.some(({ id }) => !old?.evidence.some(item => item.id === id))) continue
    if (old && proposal.scope === "observation" && old.scope !== "observation") continue
    const distinct = new Map([...(old?.evidence ?? []), ...fresh].map(item => [item.id, item]))
    if (proposal.scope === "recurring" && distinct.size < 2) continue
    if (entries.size >= limit && !old) {
      const replaceable = [...entries.values()].find(entry => entry.scope === "observation")
      if (!replaceable) continue
      entries.delete(replaceable.key)
    }
    entries.delete(proposal.key)
    entries.set(proposal.key, { ...proposal, evidence: [...distinct.values()].slice(-4) })
  }
  const list = [...entries.values()]
  if (JSON.stringify(list) === JSON.stringify(prior)) return markdown
  const block = [start, "## 作者创作偏好（从对话压缩提取）", ...list.slice().reverse().flatMap(entry => [
    `### ${entry.key} · ${entry.scope === "book" ? "全书要求" : entry.scope === "recurring" ? "反复纠偏" : "一次反馈，仅供核对"}`,
    `- 适用：${entry.when}`, `- 写法：${entry.change}`, `- 读者收益：${entry.readerBenefit}`,
    `- 例外：${entry.exception}`, ...entry.evidence.map(({ id, quote }) => `- 作者原话（${id}）：「${quote}」`), "",
  ]), end].join("\n")
  return managed.test(markdown) ? markdown.replace(managed, () => block) : `${markdown.trimEnd()}${markdown.trim() ? "\n\n" : ""}${block}\n`
}

/** The model sees conditional preferences as material, without the internal metadata or unconfirmed observations. */
export function projectAuthorMemory(markdown: string): string {
  const manual = truncateAgentMemoryIndex(markdown.replace(managed, "")).text.trim().slice(0, 3_000)
  const confirmed = readAuthorMemoryEntries(markdown).filter(entry => entry.scope !== "observation").reverse()
  const lines = confirmed.map(({ scope, when, change, readerBenefit, exception }) =>
    `- ${scope === "book" ? "全书要求" : "反复纠偏"}。适用：${when}。写法：${change}。读者收益：${readerBenefit}。例外：${exception}`)
  let view = manual
  for (const line of lines) {
    if (view.length + line.length + 1 > 6_000) break
    view = [view, line].filter(Boolean).join("\n")
  }
  return view
}

export function authorMemoryIndex(markdown: string): string {
  if (markdown.includes("系统记忆.md")) return markdown
  const link = "- [作者创作偏好](系统记忆.md) 按场景、读者收益和例外使用，单次反馈只供核对。"
  const empty = "（尚无条目。用户说「记住…」或确认纠错后，用 memory_write 更新。）"
  return markdown.includes(empty) ? markdown.replace(empty, link) : `${markdown}${markdown.endsWith("\n") ? "" : "\n"}${link}\n`
}

/** Stage per-chunk evidence. Only the messages successfully archived by the host may change a book. */
export function stageAuthorMemory(workspace: WorkspacePort, root: string, markdown: string,
  rows: readonly { messageId: string; role: string; kind: string; content?: string | null | undefined }[]) {
  const sources = new Map(rows.flatMap(row => row.role === "user" && row.kind === "author_message" && row.content
    ? [[row.messageId, row.content] as const] : []))
  const pending: { entries: readonly AuthorMemoryEntry[]; sources: readonly AuthorMemorySource[] }[] = []
  const fold: FoldAuthorMemory = {
    sources,
    get existing() { return readAuthorMemoryEntries(markdown) },
    accepted(entries, batch) {
      pending.push({ entries, sources: batch })
      markdown = mergeAuthorMemory(markdown, entries, batch)
    },
  }
  return { fold, async commit(ids: readonly string[], signal?: AbortSignal,
    confirm?: (summary: string, signal?: AbortSignal) => Promise<boolean>) {
    const archived = new Set(ids)
    const batches = pending.splice(0).filter(batch => batch.sources.every(source => archived.has(source.id)))
    if (!batches.length) return
    signal?.throwIfAborted()
    const before = await workspace.readMarkdown(root, AUTHOR_MEMORY_PATH)
    markdown = before
    const next = batches.reduce((current, batch) => mergeAuthorMemory(current, batch.entries, batch.sources), before)
    if (next === before) return
    if (confirm) {
      const prior = new Map(readAuthorMemoryEntries(before).map(entry => [entry.key, JSON.stringify(entry)]))
      const changes = readAuthorMemoryEntries(next).filter(entry => prior.get(entry.key) !== JSON.stringify(entry))
      const summary = changes.map(entry => `${entry.key}（${entry.when}）：${entry.change}。例外：${entry.exception}`).join("\n")
      if (!await confirm(`更新本书系统记忆和索引：\n${summary}`, signal)) return
    }
    signal?.throwIfAborted()
    await workspace.saveUserMarkdown(root, AUTHOR_MEMORY_PATH, next, false, digest(before))
    markdown = next
    const index = await workspace.readMarkdown(root, AGENT_MEMORY_INDEX_PATH)
    const updated = authorMemoryIndex(index)
    if (index !== updated) {
      signal?.throwIfAborted()
      await workspace.saveUserMarkdown(root, AGENT_MEMORY_INDEX_PATH, updated, false, digest(index))
    }
  } }
}

/** Match Codex MEMORY.md startup budget: first 200 lines or 25KB. */
export const AGENT_MEMORY_INDEX_MAX_LINES = 200
export const AGENT_MEMORY_INDEX_MAX_BYTES = 25_000


export function isAgentMemoryPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/")
  return normalized === AGENT_MEMORY_ROOT
    || normalized.startsWith(`${AGENT_MEMORY_ROOT}/`)
}

export function isAgentMemoryIndexPath(relativePath: string): boolean {
  return relativePath.replaceAll("\\", "/") === AGENT_MEMORY_INDEX_PATH
}

/** Validate topic filename (basename only or under Agent记忆/). */
export function resolveAgentMemoryTopicPath(filename: string): string {
  const raw = filename.trim().replaceAll("\\", "/")
  if (raw.length === 0) throw new Error("filename 不能为空")
  if (raw.includes("..") || raw.startsWith("/") || /^[A-Za-z]:/u.test(raw)) {
    throw new Error("filename 必须为相对路径")
  }
  const underRoot = raw.startsWith(`${AGENT_MEMORY_ROOT}/`)
    ? raw
    : `${AGENT_MEMORY_ROOT}/${raw.replace(/^\.\//u, "")}`
  if (!underRoot.endsWith(".md")) throw new Error("主题文件必须为 .md")
  if (underRoot === AGENT_MEMORY_INDEX_PATH) {
    throw new Error("主题文件不能覆盖 MEMORY.md；索引请用 target=index")
  }
  if (!underRoot.startsWith(`${AGENT_MEMORY_ROOT}/`)) {
    throw new Error(`主题文件必须位于 ${AGENT_MEMORY_ROOT}/`)
  }
  const rest = underRoot.slice(AGENT_MEMORY_ROOT.length + 1)
  if (rest.includes("/")) throw new Error("主题文件只能放在 Agent记忆/ 根下（单层文件名）")
  if (!/^[A-Za-z0-9_./\u4e00-\u9fff-]+\.md$/u.test(rest)) {
    throw new Error("主题文件名含非法字符")
  }
  return underRoot
}

export function truncateAgentMemoryIndex(markdown: string): Readonly<{
  text: string
  truncated: boolean
}> {
  const normalized = markdown.replaceAll("\r\n", "\n")
  const lines = normalized.split("\n")
  let text = lines.length > AGENT_MEMORY_INDEX_MAX_LINES
    ? lines.slice(0, AGENT_MEMORY_INDEX_MAX_LINES).join("\n")
    : normalized
  let truncated = lines.length > AGENT_MEMORY_INDEX_MAX_LINES
  const encoder = new TextEncoder()
  if (encoder.encode(text).byteLength > AGENT_MEMORY_INDEX_MAX_BYTES) {
    truncated = true
    let lo = 0
    let hi = text.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      if (encoder.encode(text.slice(0, mid)).byteLength <= AGENT_MEMORY_INDEX_MAX_BYTES) lo = mid
      else hi = mid - 1
    }
    const cut = text.slice(0, lo)
    const lastNl = cut.lastIndexOf("\n")
    text = lastNl > 0 ? cut.slice(0, lastNl) : cut
  }
  if (!truncated) return { text, truncated: false }
  return {
    text: `${text}\n\n…（索引已截断至 ${String(AGENT_MEMORY_INDEX_MAX_LINES)} 行 / ${String(AGENT_MEMORY_INDEX_MAX_BYTES)} 字节；详情见主题文件）\n`,
    truncated: true,
  }
}
