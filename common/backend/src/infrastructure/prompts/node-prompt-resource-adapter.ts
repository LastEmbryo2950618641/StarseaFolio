import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import type { AIPhase } from "@starseafolio/contracts"
import {
  AFTER_USER_MESSAGE_PROMPT_DOC,
  BEFORE_USER_MESSAGE_PROMPT_DOC,
  BASE_RULES_RESOURCE,
  CONTENT_HANDLING_RESOURCE,
  DISCUSS_CREATION_DESK_WORKFLOW_RESOURCE,
  PLOT_SYNOPSIS_GUIDE_RESOURCE,
  PROMPT_CONTRACT_VERSION,
  SETTINGS_QUERY_GUIDE_RESOURCE,
  SETTINGS_REVISION_GUIDE_RESOURCE,
  WEBNOVEL_PROSE_LOGIC_RESOURCE,
  WORLD_RULES_OVERVIEW_RESOURCE,
  WRITING_VOICE_PROMPT_DOC,
  WRITING_DESCRIPTION_PROMPT_DOC,
  PLATFORM_BASE_RULE_RESOURCES,
  PROSE_RULE_RESOURCES,
  QUERY_FACTS_PROMPT_DOC,
  REVISION_AUDIT_PROMPT_DOC,
  SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES,
  defaultPromptIdsForPhase,
  CHAPTER_INGESTION_PROMPT_DOC,
  ingestionStagePromptDocForPhase,
  tryExtractPromptDocSection,
  sharedStageMarkdown,
  STAGE_PROMPT_DOCS,
  formatPromptEvidenceHeader,
  formatSkillEvidenceHeader,
  listPlatformSkills,
  resolvePassivePromptDefinition,
  resolvePromptDefinition,
  resolveSkillDefinition,
  stagePromptDocForPhase,
  SYNOPSIS_PROMPTS_PROTOCOL,
} from "@starseafolio/prompt-contracts"

import type {
  LoadedSkillResource,
  PromptResource,
  PromptResourcePort,
  UserMessageBracketInput,
  UserMessageBrackets,
} from "../../application/index.js"
import { digest } from "../../core/index.js"
import { renderRuntimePrompt } from "../../core/runtime-prompt.js"
import type { PromptLibraryService } from "./prompt-library.js"

export class NodePromptResourceAdapter implements PromptResourcePort {
  public constructor(
    private readonly promptPackageRoot: string,
    private readonly promptLibrary?: Pick<PromptLibraryService, "readOverride">,
  ) {}

  public async loadWorldRulesOverview(): Promise<PromptResource> {
    return this.load(WORLD_RULES_OVERVIEW_RESOURCE)
  }

  public async loadBaseRules(): Promise<PromptResource> {
    return this.load(BASE_RULES_RESOURCE)
  }

  public async loadContentHandling(): Promise<PromptResource> {
    return this.load(CONTENT_HANDLING_RESOURCE)
  }

  public async loadWebnovelProseLogic(): Promise<PromptResource> {
    return this.load(WEBNOVEL_PROSE_LOGIC_RESOURCE)
  }

  public async loadPlotSynopsisGuide(): Promise<PromptResource> {
    return this.load(PLOT_SYNOPSIS_GUIDE_RESOURCE)
  }

  public async loadSettingsQueryGuide(): Promise<PromptResource> {
    return this.load(SETTINGS_QUERY_GUIDE_RESOURCE)
  }

  public async loadSettingsRevisionGuide(): Promise<PromptResource> {
    return this.load(SETTINGS_REVISION_GUIDE_RESOURCE)
  }

  public async loadDiscussCreationDeskWorkflow(): Promise<PromptResource> {
    return this.load(DISCUSS_CREATION_DESK_WORKFLOW_RESOURCE)
  }

  public async loadTurnSystemRules(input?: Parameters<PromptResourcePort["loadTurnSystemRules"]>[0]): Promise<PromptResource> {
    const resources: string[] = [...PLATFORM_BASE_RULE_RESOURCES]
    if (input?.workflow === "query") resources.push(QUERY_FACTS_PROMPT_DOC)
    else if (input?.includeProseRules === true || input?.phase === "draft") resources.push(...PROSE_RULE_RESOURCES)
    if (input?.phase === "revision_review") resources.push(REVISION_AUDIT_PROMPT_DOC)
    const formalPhase = input?.phase !== undefined && input.phase !== "synopsis_discuss" && input.phase !== "work_naming"
    const sections = formalPhase && input?.workflow !== "query" ? ["phase:world-graph"] : []
    if (input?.phase === "commit_review" && input.workflow !== "query") sections.push("phase:publication-duties")
    return this.loadComposite("turn-system-rules", resources, sections)
  }

  public async loadSynopsisDiscussSystemRules(input?: Parameters<PromptResourcePort["loadSynopsisDiscussSystemRules"]>[0]): Promise<PromptResource> {
    return this.loadComposite("synopsis-discuss-system-rules", [
      ...SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES,
      ...(input?.includeProseRules === true ? PROSE_RULE_RESOURCES
        : input?.includeWritingDescription === true ? [WRITING_DESCRIPTION_PROMPT_DOC] : []),
    ])
  }

  public async loadPhase(phase: AIPhase, stage?: "ingestion" | "compose"): Promise<PromptResource> {
    const doc = stagePromptDocForPhase(phase, stage)
    if (doc !== undefined) {
      const marker = `phase:${phase.replaceAll("_", "-")}`
      const text = tryExtractPromptDocSection(await this.readBundledOrOverride(doc.resourcePath), marker)
      if (text !== undefined) return this.sectionResource(doc.resourcePath, marker, text)
    }
    return this.load(resolvePromptDefinition(phase).resourcePath)
  }

  public async listSkills(): Promise<readonly Readonly<{
    id: string
    name: string
    summary: string
  }>[]> {
    return listPlatformSkills().map(({ id, name, summary }) => ({ id, name, summary }))
  }

  public async loadPrompt(promptId: string): Promise<PromptResource> {
    const prompt = resolvePassivePromptDefinition(promptId)
    if (prompt === undefined) throw new Error(`Unknown passive prompt: ${promptId}`)
    const stagePath = STAGE_PROMPT_DOCS.find((doc) => doc.id === prompt.stageDocument)?.resourcePath
    const marker = prompt.stageMarker
    const section = marker === undefined || stagePath === undefined ? undefined
      : tryExtractPromptDocSection(await this.readBundledOrOverride(stagePath), marker)
        ?? (prompt.stageDocument === "compose"
          ? tryExtractPromptDocSection(await readFile(resolve(this.promptPackageRoot, stagePath), "utf8"), marker)
          : undefined)
    const body = section ?? await this.readBundledOrOverride(prompt.resourcePath)
    const text = composePromptTexts([formatPromptEvidenceHeader(prompt.id), body])
    return {
      ref: `${PROMPT_CONTRACT_VERSION}:prompt:${prompt.id}`,
      version: PROMPT_CONTRACT_VERSION,
      digest: digest(text),
      text,
    }
  }

  public async loadSkill(
    skillId: string,
    options?: Readonly<{ includeReferences?: boolean }>,
  ): Promise<LoadedSkillResource> {
    const skill = resolveSkillDefinition(skillId)
    if (skill === undefined) {
      throw new Error(`Unknown skill: ${skillId}`)
    }
    const includeReferences = options?.includeReferences === true
    const paths = includeReferences
      ? [skill.primaryResource, ...skill.referenceResources]
      : [skill.primaryResource]
    const parts = await Promise.all(paths.map((resourcePath) => this.load(resourcePath)))
    const text = composePromptTexts([
      formatSkillEvidenceHeader(skill.id, includeReferences),
      ...parts.map((part) => part.text),
    ])
    return {
      skillId: skill.id,
      includeReferences,
      ref: `${PROMPT_CONTRACT_VERSION}:skill:${skill.id}${includeReferences ? "+refs" : ""}`,
      version: PROMPT_CONTRACT_VERSION,
      digest: digest(text),
      text,
    }
  }

  public async loadNewChapterDiscussion(): Promise<PromptResource> {
    return this.loadBusinessStage("new-chapter", "discuss:chapter-requirements")
  }

  public async loadComposePrompt(mode?: "full" | "edit" | "review"): Promise<PromptResource> {
    return this.loadBusinessStage(
      "compose",
      "phase:synopsis-discuss",
      ...(mode === "review" ? [] : ["phase:compose-skills"]),
      ...(mode === undefined ? [] : [`phase:compose-${mode}`]),
      ...(mode === "full" ? ["phase:compose-style-handoff"] : []),
    )
  }

  public async loadChapterIngestion(phase?: AIPhase): Promise<PromptResource> {
    const sharedPath = CHAPTER_INGESTION_PROMPT_DOC
    // Previous installations may still have marked appendices in an author-edited shared file.
    const shared = sharedStageMarkdown(await this.readBundledOrOverride(sharedPath))
    if (phase === undefined) return this.sectionResource(sharedPath, "stage", shared)
    const doc = ingestionStagePromptDocForPhase(phase)
    if (doc === undefined) return this.sectionResource(sharedPath, "stage", shared)

    const markdown = await this.readBundledOrOverride(doc.resourcePath)
    if (doc.phases.length === 1) {
      return this.sectionResource(doc.resourcePath, "stage", composePromptTexts([shared, markdown]))
    }
    const marker = `phase:${phase.replaceAll("_", "-")}`
    const section = tryExtractPromptDocSection(markdown, marker)
      ?? tryExtractPromptDocSection(await readFile(resolve(this.promptPackageRoot, doc.resourcePath), "utf8"), marker)
    return this.sectionResource(doc.resourcePath, marker, composePromptTexts([shared, sharedStageMarkdown(markdown), section ?? ""]))
  }

  private async loadBusinessStage(id: (typeof STAGE_PROMPT_DOCS)[number]["id"], ...sections: string[]): Promise<PromptResource> {
    const { resourcePath } = STAGE_PROMPT_DOCS.find((doc) => doc.id === id)!
    const markdown = await this.readBundledOrOverride(resourcePath)
    const shared = sharedStageMarkdown(markdown)
    const specific: string[] = []
    for (const section of sections) {
      const text = tryExtractPromptDocSection(markdown, section)
        ?? (section.startsWith("phase:compose-") && id === "compose"
          && (section !== "phase:compose-skills" || sections.some((marker) => /^phase:compose-(full|edit)$/u.test(marker)))
          ? tryExtractPromptDocSection(await readFile(resolve(this.promptPackageRoot, resourcePath), "utf8"), section)
          : undefined)
      if (text !== undefined) specific.push(text)
    }
    return this.sectionResource(resourcePath, "stage", specific.length === 0 ? shared : composePromptTexts([shared, ...specific]))
  }

  public loadAfterUserMessageReminder(): Promise<PromptResource> {
    return this.load(AFTER_USER_MESSAGE_PROMPT_DOC)
  }

  public async loadUserMessageBrackets(_input: UserMessageBracketInput): Promise<UserMessageBrackets> {
    const [before, after] = await Promise.all([
      this.readBundledOrOverride(BEFORE_USER_MESSAGE_PROMPT_DOC),
      this.readBundledOrOverride(AFTER_USER_MESSAGE_PROMPT_DOC),
    ])
    return { before, after }
  }

  private sectionResource(resourcePath: string, section: string, text: string): PromptResource {
    return { ref: `${PROMPT_CONTRACT_VERSION}:${resourcePath}#${section}`, version: PROMPT_CONTRACT_VERSION, digest: digest(text), text }
  }

  public async loadDefaultPromptPack(phase: AIPhase | "synopsis_discuss"): Promise<PromptResource> {
    const promptIds = defaultPromptIdsForPhase(phase)
    if (promptIds.length === 0) {
      const empty = `${formatPromptEvidenceHeader("none")}\n${renderRuntimePrompt("turn-context", "empty-prompt-pack", {}, this.promptPackageRoot)}\n`
      return {
        ref: `${PROMPT_CONTRACT_VERSION}:prompt-pack:${phase}:empty`,
        version: PROMPT_CONTRACT_VERSION,
        digest: digest(empty),
        text: empty,
      }
    }
    const loaded = await Promise.all(promptIds.map((id) => this.loadPrompt(id)))
    const envelope = JSON.stringify({
      protocol: SYNOPSIS_PROMPTS_PROTOCOL,
      kind: "default_prompt_pack",
      phase,
      promptIds,
    })
    const text = composePromptTexts([
      renderRuntimePrompt("turn-context", "phase-prompt-pack", { phase }, this.promptPackageRoot),
      envelope,
      ...loaded.map((part) => part.text),
    ])
    return {
      ref: `${PROMPT_CONTRACT_VERSION}:prompt-pack:${phase}`,
      version: PROMPT_CONTRACT_VERSION,
      digest: digest(text),
      text,
    }
  }

  private async load(resourcePath: string): Promise<PromptResource> {
    const text = await this.readBundledOrOverride(resourcePath)
    return {
      ref: `${PROMPT_CONTRACT_VERSION}:${resourcePath}`,
      version: PROMPT_CONTRACT_VERSION,
      digest: digest(text),
      text,
    }
  }

  private async readBundledOrOverride(resourcePath: string): Promise<string> {
    const override = await this.promptLibrary?.readOverride(resourcePath)
    return normalizePrompt(override ?? await readFile(resolve(this.promptPackageRoot, resourcePath), "utf8"))
  }

  private async loadComposite(
    refSuffix: string, resourcePaths: readonly string[], baseSections: readonly string[] = [],
  ): Promise<PromptResource> {
    const parts = await Promise.all(resourcePaths.map(async (resourcePath) => {
      const { text } = await this.load(resourcePath)
      if (resourcePath === WRITING_VOICE_PROMPT_DOC) return sharedStageMarkdown(text)
      if (resourcePath !== PLATFORM_BASE_RULE_RESOURCES[0]) return text
      return composePromptTexts([
        sharedStageMarkdown(text),
        ...baseSections.map((marker) => tryExtractPromptDocSection(text, marker) ?? ""),
      ])
    }))
    const text = composePromptTexts(parts)
    return {
      ref: `${PROMPT_CONTRACT_VERSION}:${refSuffix}`,
      version: PROMPT_CONTRACT_VERSION,
      digest: digest(text),
      text,
    }
  }
}

export function composePromptTexts(segments: readonly string[]): string {
  return segments
    .map((segment) => segment.replaceAll("\r\n", "\n").trim())
    .filter((segment) => segment.length > 0)
    .join("\n\n---\n\n") + "\n"
}

function normalizePrompt(text: string): string {
  return text.replaceAll("\r\n", "\n").trimEnd() + "\n"
}
