import type { AIPhase } from "@starseafolio/contracts"

/** Canonical prompt documents. Runtime loads these directly; source files stay for compatibility. */
export const SYSTEM_PROMPT_DOCS = Object.freeze([
  "resources/v1/prompt-docs/system/01-world-and-base.md",
  "resources/v1/prompt-docs/system/02-content-and-safety.md",
  "resources/v1/prompt-docs/system/03-writing-voice.md",
  "resources/v1/prompt-docs/system/04-query-facts.md",
  "resources/v1/prompt-docs/system/05-revision-audit.md",
] as const)

export const AFTER_USER_MESSAGE_PROMPT_DOC = "resources/v1/prompt-docs/dynamic/02-after-user-message.md" as const
export const BEFORE_USER_MESSAGE_PROMPT_DOC = "resources/v1/prompt-docs/dynamic/01-before-user-message.md" as const

export type PromptDocDefinition = Readonly<{
  id: string
  resourcePath: string
  tag: "系统" | "消息前" | "消息后" | "新章节阶段" | "构思阶段" | "章节入库阶段"
}>

export const STAGE_PROMPT_DOCS = Object.freeze([
  { id: "new-chapter", resourcePath: "resources/v1/prompt-docs/stages/01-new-chapter.md", tag: "新章节阶段" },
  { id: "compose", resourcePath: "resources/v1/prompt-docs/stages/02-compose.md", tag: "构思阶段" },
  { id: "ingestion", resourcePath: "resources/v1/prompt-docs/stages/04-ingestion.md", tag: "章节入库阶段" },
] as const satisfies readonly PromptDocDefinition[])

export const DYNAMIC_PROMPT_DOCS = Object.freeze([
  { id: "before-user-message", resourcePath: "resources/v1/prompt-docs/dynamic/01-before-user-message.md", tag: "消息前" },
  { id: "after-user-message", resourcePath: "resources/v1/prompt-docs/dynamic/02-after-user-message.md", tag: "消息后" },
] as const satisfies readonly PromptDocDefinition[])

const NEW_CHAPTER_PHASES = ["interpret", "rule_assembly", "source_retrieval", "emergence_planning", "emergence_review"] as const
const INGESTION_PHASES = [
  "settings_extraction",
  "graph_governance",
  "graph_structure_plan",
  "graph_capacity_rewrite",
  "graph_spacetime_settlement",
  "graph_retrieval_design",
  "graph_governance_review",
  "semantic_review",
  "dependency_audit",
  "settlement_review",
  "frontier_settlement",
  "commit_review",
  "chapter_naming",
  "work_naming",
  "revision_review",
] as const

const STAGE_BY_PHASE: Record<string, (typeof STAGE_PROMPT_DOCS)[number]["id"]> = {
  ...Object.fromEntries(NEW_CHAPTER_PHASES.map((phase) => [phase, "new-chapter"])),
  synopsis_discuss: "compose",
  draft: "compose",
  ...Object.fromEntries(INGESTION_PHASES.map((phase) => [phase, "ingestion"])),
}

/** Section index for the legacy combined documents. It does not select the current business stage. */
export function stagePromptDocForPhase(phase: AIPhase): PromptDocDefinition | undefined {
  return STAGE_PROMPT_DOCS.find((doc) => doc.id === STAGE_BY_PHASE[phase])
}

/** Old stage documents include technical subphase and skill appendices. Only their shared prose
 * belongs on every call in that business stage. Plain author-edited Markdown passes through intact. */
export function sharedStageMarkdown(markdown: string): string {
  return markdown.replace(/<!-- ((?:phase|skill|discuss):[\w-]+) -->[\s\S]*?<!-- \/\1 -->/gu, "").trimEnd() + "\n"
}

export const STAGE_PROMPT_SECTIONS: Readonly<Record<string, Readonly<{ doc: string; marker: string }>>> = Object.freeze({
  "plot-synopsis": { doc: "compose", marker: "skill:plot-synopsis" },
  "discuss-workflow": { doc: "compose", marker: "skill:discuss-workflow" },
  "starsea-writing": { doc: "compose", marker: "skill:starsea-writing" },
  "user-to-synopsis": { doc: "compose", marker: "skill:user-to-synopsis" },
  "synopsis-to-outline": { doc: "compose", marker: "skill:synopsis-to-outline" },
  "book-cold-start": { doc: "compose", marker: "skill:book-cold-start" },
  "outline-to-draft": { doc: "compose", marker: "skill:outline-to-draft" },
  "settings-revision": { doc: "ingestion", marker: "skill:settings-revision" },
})

export function stagePromptDocForPrompt(promptId: string): PromptDocDefinition | undefined {
  const mapping = STAGE_PROMPT_SECTIONS[promptId]
  return mapping === undefined ? undefined : STAGE_PROMPT_DOCS.find((doc) => doc.id === mapping.doc)
}

/** @deprecated Stage sections are passive prompts, not skills. */
export const STAGE_SKILL_DOCS = STAGE_PROMPT_SECTIONS
/** @deprecated Stage sections are passive prompts, not skills. */
export const stagePromptDocForSkill = stagePromptDocForPrompt

export function extractPromptDocSection(markdown: string, marker: string): string {
  const start = `<!-- ${marker} -->`
  const end = `<!-- /${marker} -->`
  const startAt = markdown.indexOf(start)
  if (startAt < 0) throw new Error(`Missing prompt document section: ${marker}`)
  const contentAt = startAt + start.length
  const endAt = markdown.indexOf(end, contentAt)
  if (endAt < 0) throw new Error(`Unclosed prompt document section: ${marker}`)
  return markdown.slice(contentAt, endAt).trimStart().replace(/^## [^\n]*\n+/u, "").trim()
}

/** 旧版提示词库可能缺少新增 marker：命中返回正文，缺段或未闭合返回 undefined。 */
export function tryExtractPromptDocSection(markdown: string, marker: string): string | undefined {
  try {
    return extractPromptDocSection(markdown, marker)
  } catch {
    return undefined
  }
}
