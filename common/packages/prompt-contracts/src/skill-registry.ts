import type { AIPhase } from "@starseafolio/contracts"

/** A skill is available only through an explicit load_skill request. */
export type SkillDefinition = Readonly<{
  id: string
  name: string
  summary: string
  primaryResource: string
  referenceResources: readonly string[]
  scriptsDir?: string
  treeVisibility: "primary" | "reference" | "hidden"
}>

/** Prompt documents that the host may inject without a load_skill request. */
export type PassivePromptDefinition = Readonly<{
  id: string
  resourcePath: string
  stageDocument?: string
  stageMarker?: string
  defaultPhases: readonly (AIPhase | "synopsis_discuss")[]
}>

/** Explicitly loadable platform skills. */
export const PLATFORM_SKILLS: readonly SkillDefinition[] = Object.freeze([
  {
    id: "edit-draft",
    name: "已有草稿局部修订",
    summary: "局部改已有草稿前加载的编辑用法、去 AI 味提醒和自检。",
    primaryResource: "resources/v1/edit-draft-guide.md",
    referenceResources: [],
    treeVisibility: "primary",
  },
  {
    id: "draft-style-review",
    name: "去 AI 味审核",
    summary: "对照本章梗概、细纲和草稿，给出风格审核结论及可定位的修改意见。",
    primaryResource: "resources/skills/draft-style-review/SKILL.md",
    referenceResources: [],
    treeVisibility: "primary",
  },
] as const)

/** Host-injected prompt resources. These are intentionally absent from listSkills. */
export const PASSIVE_PROMPTS: readonly PassivePromptDefinition[] = Object.freeze([
  {
    id: "starsea-writing",
    resourcePath: "resources/skills/starsea-writing/SKILL.md",
    stageDocument: "compose",
    stageMarker: "skill:starsea-writing",
    defaultPhases: ["synopsis_discuss"],
  },
  {
    id: "discuss-workflow",
    resourcePath: "resources/v1/discuss-creation-desk-workflow.md",
    stageDocument: "compose",
    stageMarker: "skill:discuss-workflow",
    defaultPhases: ["synopsis_discuss"],
  },
  {
    id: "plot-synopsis",
    resourcePath: "resources/v1/plot-synopsis-guide.md",
    stageDocument: "compose",
    stageMarker: "skill:plot-synopsis",
    defaultPhases: ["synopsis_discuss"],
  },
  {
    id: "book-cold-start",
    resourcePath: "resources/skills/book-cold-start/SKILL.md",
    stageDocument: "compose",
    stageMarker: "skill:book-cold-start",
    defaultPhases: [],
  },
  {
    id: "user-to-synopsis",
    resourcePath: "resources/v1/user-to-synopsis-guide.md",
    stageDocument: "compose",
    stageMarker: "skill:user-to-synopsis",
    defaultPhases: [],
  },
  {
    id: "synopsis-to-outline",
    resourcePath: "resources/v1/synopsis-to-outline-guide.md",
    stageDocument: "compose",
    stageMarker: "skill:synopsis-to-outline",
    defaultPhases: [],
  },
  {
    id: "outline-to-draft",
    resourcePath: "resources/v1/outline-to-draft-guide.md",
    stageDocument: "compose",
    stageMarker: "skill:outline-to-draft",
    defaultPhases: ["draft"],
  },
  {
    id: "settings-revision",
    resourcePath: "resources/v1/settings-revision-guide.md",
    stageDocument: "ingestion",
    stageMarker: "skill:settings-revision",
    defaultPhases: ["settings_extraction"],
  },
] as const)

const skillById = new Map(PLATFORM_SKILLS.map((skill) => [skill.id, skill]))
const passivePromptById = new Map(PASSIVE_PROMPTS.map((prompt) => [prompt.id, prompt]))

export function resolveSkillDefinition(skillId: string): SkillDefinition | undefined {
  return skillById.get(skillId.trim())
}

export function listPlatformSkills(): readonly SkillDefinition[] {
  return PLATFORM_SKILLS
}

export function resolvePassivePromptDefinition(promptId: string): PassivePromptDefinition | undefined {
  return passivePromptById.get(promptId.trim())
}

export function listPassivePrompts(): readonly PassivePromptDefinition[] {
  return PASSIVE_PROMPTS
}

export function defaultPromptIdsForPhase(phase: AIPhase | "synopsis_discuss"): readonly string[] {
  return PASSIVE_PROMPTS
    .filter((prompt) => prompt.defaultPhases.includes(phase))
    .map((prompt) => prompt.id)
}

export function formatSkillEvidenceHeader(skillId: string, includeReferences: boolean): string {
  return `【skill:${skillId}】${includeReferences ? "（含 references）" : "（仅 SKILL 正文）"}`
}

export function formatPromptEvidenceHeader(promptId: string): string {
  return `【prompt:${promptId}】`
}

export const SYNOPSIS_PROMPTS_PROTOCOL = "synopsis-prompts-v1" as const
