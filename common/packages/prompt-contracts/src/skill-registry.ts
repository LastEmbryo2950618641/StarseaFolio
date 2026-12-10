import type { AIPhase } from "@starseafolio/contracts"

type SkillResources = Readonly<{
  id: string
  primaryResource: string
  referenceResources: readonly string[]
  scriptsDir?: string
  treeVisibility: "primary" | "reference" | "hidden"
}>

/** A skill is available only through an explicit load_skill request. */
export type SkillDefinition = SkillResources & Readonly<{ name: string; summary: string }>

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
    id: "user-to-synopsis",
    name: "梗概写作与编辑",
    summary: "按作者意图编写、重写或局部编辑本章梗概。",
    primaryResource: "resources/skills/user-to-synopsis/SKILL.md",
    referenceResources: [],
    treeVisibility: "primary",
  },
  {
    id: "synopsis-to-outline",
    name: "细纲写作与编辑",
    summary: "将本章要求和梗概落实为分场，或修订已有细纲。",
    primaryResource: "resources/skills/synopsis-to-outline/SKILL.md",
    referenceResources: [],
    treeVisibility: "primary",
  },
  {
    id: "outline-to-draft",
    name: "草稿写作与编辑",
    summary: "新写、续写、重写或局部修订草稿，核对前文与设定。",
    primaryResource: "resources/skills/outline-to-draft/SKILL.md",
    referenceResources: [
      "resources/vendor/chinese-webnovel-skills/skills/dialogue.md",
      "resources/vendor/webnovel-handbook/docs/core-writing/106-naming-address-terminology-recognition-consistency.md",
      "resources/vendor/webnovel-handbook/docs/advanced-craft/75-dialogue-subtext-tactical-conversation.md",
    ],
    treeVisibility: "primary",
  },
  {
    id: "setting-logic-review",
    name: "设定与现实逻辑审核",
    summary: "对照当前作品设定、已读证据、梗概、细纲和草稿，审核设定一致性与现实因果逻辑。",
    primaryResource: "resources/skills/setting-logic-review/SKILL.md",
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
    defaultPhases: [],
  },
  {
    id: "discuss-workflow",
    resourcePath: "resources/v1/discuss-creation-desk-workflow.md",
    stageDocument: "compose",
    stageMarker: "phase:discuss-workflow",
    defaultPhases: ["synopsis_discuss"],
  },
  {
    id: "plot-synopsis",
    resourcePath: "resources/v1/plot-synopsis-guide.md",
    stageDocument: "compose",
    stageMarker: "phase:plot-synopsis",
    defaultPhases: ["synopsis_discuss"],
  },
  {
    id: "book-cold-start",
    resourcePath: "resources/skills/book-cold-start/SKILL.md",
    defaultPhases: [],
  },
  {
    // Formal deduction has no discuss tool loop and receives its own writing prompt.
    id: "formal-draft-writing",
    resourcePath: "resources/v1/outline-to-draft-guide.md",
    defaultPhases: ["draft"],
  },
] as const)

const INGESTION_SKILL_PHASES = [
  "revision_review", "settings_extraction", "work_style_revision", "interpret", "rule_assembly",
  "source_retrieval", "emergence_planning", "emergence_review", "dependency_audit", "graph_governance",
  "graph_structure_plan", "graph_capacity_rewrite", "graph_spacetime_settlement", "graph_retrieval_design",
  "graph_governance_review", "semantic_review", "settlement_review", "frontier_settlement", "commit_review",
] as const satisfies readonly AIPhase[]

export type IngestionSkillPhase = (typeof INGESTION_SKILL_PHASES)[number]
export type IngestionSkillDefinition = SkillResources & Readonly<{ phase: IngestionSkillPhase }>

/** Ingestion uses a scoped catalog. Its skills are never offered to the creation desk. */
export const INGESTION_SKILLS: readonly IngestionSkillDefinition[] = Object.freeze(
  INGESTION_SKILL_PHASES.map((phase): IngestionSkillDefinition => {
    const phasePath = phase.replaceAll("_", "-")
    const id = `ingestion-${phasePath}`
    return {
      phase, id,
      primaryResource: `resources/skills/${id}/SKILL.md`,
      referenceResources: [`resources/v1/phases/${phasePath}.md`],
      treeVisibility: "hidden",
    }
  }),
)

const ingestionSkillByPhase = new Map<AIPhase, IngestionSkillDefinition>(INGESTION_SKILLS.map((skill) => [skill.phase, skill]))

export function ingestionSkillForPhase(phase: AIPhase): IngestionSkillDefinition | undefined {
  return ingestionSkillByPhase.get(phase)
}

/** Requested from the title menu only; not available in the discussion or ingestion catalogs. */
export const WORK_METADATA_SKILL = Object.freeze({
  id: "work-metadata",
  name: "书名与简介",
  summary: "按作者点击的入口，只生成新的书名或简介。",
  primaryResource: "resources/skills/work-metadata/SKILL.md",
  referenceResources: [],
  treeVisibility: "primary",
} satisfies SkillDefinition)

export function listWorkspaceSkills(): readonly SkillDefinition[] {
  return [...PLATFORM_SKILLS, WORK_METADATA_SKILL]
}

const skillById = new Map([...listWorkspaceSkills(), ...INGESTION_SKILLS].map((skill) => [skill.id, skill]))
const passivePromptById = new Map(PASSIVE_PROMPTS.map((prompt) => [prompt.id, prompt]))

export function resolveSkillDefinition(skillId: string): SkillDefinition | IngestionSkillDefinition | undefined {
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
