import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { aiPhaseValues } from "@starseafolio/contracts"
import { describe, expect, it } from "vitest"

import {
  BASE_RULES_RESOURCE,
  WORLD_RULES_OVERVIEW_RESOURCE,
  CONTENT_HANDLING_RESOURCE,
  OUTLINE_TO_DRAFT_GUIDE_RESOURCE,
  PLOT_SYNOPSIS_GUIDE_RESOURCE,
  SETTINGS_QUERY_GUIDE_RESOURCE,
  SETTINGS_REVISION_GUIDE_RESOURCE,
  WEBNOVEL_PROSE_LOGIC_RESOURCE,
  WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES,
  WRITING_DESCRIPTION_PROMPT_DOC,
  WRITING_VOICE_PROMPT_DOC,
  PLATFORM_BASE_RULE_RESOURCES,
  SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES,
  PLATFORM_SKILLS,
  WORK_METADATA_SKILL,
  defaultPromptIdsForPhase,
  resolveSkillDefinition,
  resolvePassivePromptDefinition,
  assertFrontierSettlementCoversReview,
  assertGraphGovernanceReferenceContract,
  assertPhaseReferenceContract,
  assertSpacetimeGovernanceCoverage,
  graphStructurePlanArtifactSchema,
  graphSpacetimeSettlementArtifactSchema,
  graphGovernanceArtifactSchema,
  isAllowedPhaseTransition,
  parsePhaseResult,
  phaseArtifactJsonSchema,
  promptDefinitions,
  settingsExtractionArtifactSchema,
  synopsisDiscussArtifactSchema,
  synopsisPresentationWriteSchema,
} from "../src/index.js"

const envelopeId = "00000000-0000-4000-8000-000000000001"
const contextId = "00000000-0000-4000-8000-000000000002"

describe("prompt contracts", () => {
  it("rejects graph structure plans whose AI decisions do not cover every proposal", () => {
    expect(() => graphStructurePlanArtifactSchema.parse({
      proposals: [
        {
          proposalRef: "proposal:first",
          mutation: { operation: "create_node", ref: "local:first", data: { content: "first" } },
          reason: "Create the first node",
          selfReview: "The first node is needed",
        },
        {
          proposalRef: "proposal:second",
          mutation: { operation: "create_node", ref: "local:second", data: { content: "second" } },
          reason: "Create the second node",
          selfReview: "The second node is needed",
        },
      ],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [{
        decisionKind: "create",
        proposalRefs: ["proposal:first"],
        reason: "Only the first proposal has an AI decision",
        payload: {},
        selfReview: "The second proposal is intentionally left uncovered for this regression test",
      }],
    })).toThrow(/decision records must cover every proposal/u)
  })

  it("ships one immutable resource for every phase", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const resources = [
      WORLD_RULES_OVERVIEW_RESOURCE,
      BASE_RULES_RESOURCE,
      CONTENT_HANDLING_RESOURCE,
      WEBNOVEL_PROSE_LOGIC_RESOURCE,
      PLOT_SYNOPSIS_GUIDE_RESOURCE,
      SETTINGS_QUERY_GUIDE_RESOURCE,
      SETTINGS_REVISION_GUIDE_RESOURCE,
      ...WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES,
      ...aiPhaseValues.map((phase) => promptDefinitions[phase].resourcePath),
      ...PLATFORM_SKILLS.map(({ primaryResource }) => primaryResource),
      WORK_METADATA_SKILL.primaryResource,
    ]

    expect(new Set(resources).size).toBe(resources.length)
    for (const resource of resources) {
      const path = resolve(packageRoot, resource)
      expect(existsSync(path), resource).toBe(true)
      expect(readFileSync(path, "utf8").trim().length, resource).toBeGreaterThan(80)
    }
  })

  it("keeps platform system documents thin and skill index discuss-only", () => {
    expect(PLATFORM_BASE_RULE_RESOURCES).toHaveLength(1)
    expect(SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES).toEqual(PLATFORM_BASE_RULE_RESOURCES)
    expect(SYNOPSIS_DISCUSS_BASE_RULE_RESOURCES).not.toContain("resources/v1/prompt-docs/system/06-discuss-skill-index.md")
    for (const vendor of WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES) {
      expect(PLATFORM_BASE_RULE_RESOURCES).not.toContain(vendor)
    }
    expect(defaultPromptIdsForPhase("draft")).toEqual(["formal-draft-writing"])
    expect(resolvePassivePromptDefinition("formal-draft-writing")?.resourcePath).toBe(OUTLINE_TO_DRAFT_GUIDE_RESOURCE)
    expect(defaultPromptIdsForPhase("settings_extraction")).toEqual([])
    expect(defaultPromptIdsForPhase("synopsis_discuss")).toEqual(["discuss-workflow", "plot-synopsis"])
    const skillIds = ["user-to-synopsis", "synopsis-to-outline", "outline-to-draft", "setting-logic-review", "draft-style-review"]
    expect(PLATFORM_SKILLS.map(({ id }) => id)).toEqual(skillIds)
    for (const id of skillIds) {
      expect(resolveSkillDefinition(id)).toMatchObject({
        primaryResource: `resources/skills/${id}/SKILL.md`,
        treeVisibility: "primary",
      })
      expect(resolvePassivePromptDefinition(id)).toBeUndefined()
    }
    for (const id of ["formal-draft-writing", "book-cold-start", "settings-revision", "edit-draft"]) {
      expect(resolveSkillDefinition(id)).toBeUndefined()
    }
  })

  it("uses shared Markdown rules for cold-start category and prose recommendations", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const readResource = (resource: string): string => readFileSync(resolve(packageRoot, resource), "utf8")
    const coldStart = readResource("resources/skills/book-cold-start/SKILL.md")
    const stylePack = readResource("resources/skills/book-cold-start/references/style-pack-spec.md")

    expect(coldStart).toContain("表现输出/小说大类规则/")
    expect(coldStart).toContain("表现输出/小说次大类规则/")
    expect(coldStart).toContain("表现输出/笔风规则/")
    expect(stylePack).toContain("结合用户构思、目标读者和所选 Markdown 正文描述倾向")
    expect(stylePack).toContain("每一种写法都可按场景调整")
    expect(stylePack).not.toContain("题材默认")
  })

  it("infers fanfiction source titles and checks local chapter references before nikowenku-archive", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const readResource = (resource: string): string => readFileSync(resolve(packageRoot, resource), "utf8")
    const referenceGuide = readResource(SETTINGS_QUERY_GUIDE_RESOURCE)
    const discussWorkflow = readResource("resources/v1/discuss-creation-desk-workflow.md")

    expect(referenceGuide).toContain("参考文件/原作资料/")
    expect(referenceGuide).toContain("original_work_search")
    expect(referenceGuide).toContain("不要要求用户先")
    expect(referenceGuide).toContain("request_read")
    expect(referenceGuide).toContain("AU")
    expect(referenceGuide).toContain("original_work_download")
    expect(discussWorkflow).toContain("同人原作核验")
    const composeStage = readResource("resources/v1/prompt-docs/stages/02-compose.md")
    expect(composeStage).toContain("同人任务确需核实原作时")
    expect(discussWorkflow).not.toContain("original_work_search")
    expect(discussWorkflow).not.toContain("original_work_download")
  })

  it("ships chinese-webnovel-skills vendor write rules verbatim-ish (MIT attribution header)", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    for (const resource of WEBNOVEL_VENDOR_WRITE_RULE_RESOURCES) {
      const text = readFileSync(resolve(packageRoot, resource), "utf8")
      expect(text).toContain("tance-mang/chinese-webnovel-skills")
      expect(text).toContain("不改正文")
    }
  })

  it("ships autonomous graph evolution and bounded retrieval standards to executable prompts", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const readResource = (resource: string): string => readFileSync(resolve(packageRoot, resource), "utf8")
    const baseRules = readResource(BASE_RULES_RESOURCE)
    const sourceRetrieval = readResource(promptDefinitions.source_retrieval.resourcePath)
    const graphGovernance = readResource(promptDefinitions.graph_governance.resourcePath)
    const graphStructurePlan = readResource(promptDefinitions.graph_structure_plan.resourcePath)
    const graphSpacetimeSettlement = readResource(promptDefinitions.graph_spacetime_settlement.resourcePath)
    const graphRetrievalDesign = readResource(promptDefinitions.graph_retrieval_design.resourcePath)
    const graphGovernanceReview = readResource(promptDefinitions.graph_governance_review.resourcePath)
    const frontierSettlement = readResource(promptDefinitions.frontier_settlement.resourcePath)
    const semanticReview = readResource(promptDefinitions.semantic_review.resourcePath)
    const settlementReview = readResource(promptDefinitions.settlement_review.resourcePath)
    const commitReview = readResource(promptDefinitions.commit_review.resourcePath)
    const dependencyAudit = readResource(promptDefinitions.dependency_audit.resourcePath)
    const draft = readResource(promptDefinitions.draft.resourcePath)
    const ruleAssembly = readResource(promptDefinitions.rule_assembly.resourcePath)
    const turnContext = readResource("resources/v1/runtime/turn-context.md")

    expect(baseRules).toContain("图的局部组织与查询路径由你自主定义和演化")
    expect(baseRules).toContain("演化过程与当前有效状态")
    expect(baseRules).toContain("可被用户精确复述、追问或作为后续指代的原文片段")
    expect(baseRules).toContain("本轮实际读取的图信息是过去万事万物的演化和当前有效状态的首要依据")
    expect(baseRules).toContain("一句话可以是世界生成的起点")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("当前任务是虚构长篇的世界生成与正文交付")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("在适用的内容规则内直接回应作者要求")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("第一句就是交付物本身")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).not.toContain("禁止在思考中讨论题材是否可写")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("在明确适用范围内遵守用户规则")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("人物身心状态由世界因果推出")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("禁止为体面补选择")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("一夜如常")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("《世界推演规则总览》的 T0–T4 条件")
    expect(readResource(CONTENT_HANDLING_RESOURCE)).toContain("可用可信的信息来源或按作者授权切换视点呈现指定场面")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("遵守内容处理规则")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("chapterBodyMarkdown")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("1 ≤ N ≤ 当前焦点章序")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).not.toContain("本轮仍禁止")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("可用 `request_read`")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("不限制**只读查询已发布正文")
    expect(sourceRetrieval).toContain("已有局部图自身形成的组织方式")
    expect(sourceRetrieval).not.toContain("检索未命中不等于本轮不能推演")
    expect(turnContext).toContain("## source-write")
    expect(turnContext).toContain("检索未命中不等于本轮不能推演")
    expect(turnContext).toContain("## source-query")
    expect(turnContext).toContain("## draft-query")
    expect(turnContext).toContain("## draft-write")
    expect(sourceRetrieval).toContain("`missingEvidence` 和 `nextExpansionHints` 都必须是数组")
    expect(sourceRetrieval).toContain("应用内部已提交、不可变的原文单元投影")
    expect(sourceRetrieval).toContain("禁止读取工作区章节文件时")
    expect(sourceRetrieval).toContain("查询精确原话、标题或其他逐字内容时必须提供 `exactKeys`")
    expect(sourceRetrieval).toContain("`relatedOwnerRefs`")
    expect(readResource(promptDefinitions.emergence_planning.resourcePath)).toContain("本阶段不能声明 `local:*`")
    expect(graphGovernance).toContain("自主定义和重构局部图的组织与查询语义")
    expect(graphGovernance).toContain("retrievalProjections[].exactKeys")
    expect(graphGovernance).toContain("不是 `mutations` 数组、节点或连接的逐项清单")
    expect(graphStructurePlan).toContain("自包含的最新当前投影")
    expect(graphSpacetimeSettlement).toContain("仅仅可读、相关或出现在场景中不构成锚点用途")
    expect(graphRetrievalDesign).toContain("每个 Source 单元必须具有非空图返回路径")
    expect(graphGovernanceReview).toContain("自包含的最新当前投影")
    expect(graphGovernanceReview).toContain("仅因节点可读、相关或在场景中出现而充当锚点")
    expect(frontierSettlement).toContain("不能因为某个无关节点可读")
    expect(semanticReview).toContain("不是修改项、节点或连接的逐项清单")
    expect(draft).toContain("artifact.contentMarkdown")
    expect(draft).not.toContain("缺少会影响承接的旧事实时")
    expect(turnContext).toContain("缺少会影响承接的旧事实时")
    expect(turnContext).not.toMatch(/查询回答草稿|禁止层|草稿指南 §2/u)
    expect(readResource(WRITING_DESCRIPTION_PROMPT_DOC)).toContain("限知叙述跟着视点能感知、记得或合理推知的内容")
    const interpret = readResource(promptDefinitions.interpret.resourcePath)
    expect(interpret).toContain("在适用的内容规则和本轮授权范围内")
    expect(interpret).toContain("用 `workflow` 区分正式推演 `turn`、只读查询 `query`、后台演化 `evolution` 和章节修订 `revision`")
    expect(semanticReview).toContain("有限预算内")
    expect(semanticReview).toContain("可精确复述或再次指代的正文片段")
    expect(settlementReview).toContain("演化过程与当前有效状态")
    expect(commitReview).toContain("准确恢复相关当前状态、历史过程和原文")
    expect(dependencyAudit).toContain("AI 自主提炼")
    expect(dependencyAudit).toContain("不使用固定时间词表")
    expect(dependencyAudit).toContain("`temporalClaims`")
    expect(dependencyAudit).toContain("主体、动作或状态以及结果")
    expect(graphSpacetimeSettlement).toContain("`temporalClaimSettlements`")
    expect(graphSpacetimeSettlement).toContain("恰好覆盖")
    expect(graphGovernanceReview).toContain("`temporalClaimAssessments`")
    expect(commitReview).toContain("`continuityAdvice`")
    expect(commitReview).toContain("不能阻断提交")
    expect(ruleAssembly).toContain("这些内容只作为判断输入，绝不能复制到输出")
    expect(ruleAssembly).toContain("设定集默认查询规则")
    expect(sourceRetrieval).toContain("设定集默认查询规则")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("设定集修订规则")
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).toContain("表现输出/本作品描写/*.md")
    const synopsisPrompt = readResource(promptDefinitions.synopsis_discuss.resourcePath)
    expect(synopsisPrompt).toContain("开书顺序与硬门禁")
    expect(synopsisPrompt).toContain("按 `book-cold-start`")
    const coldStart = readResource("resources/skills/book-cold-start/SKILL.md")
    expect(coldStart).toContain("表现输出/本作品描写/作品风格.md")
    expect(coldStart).toContain("8 节均有正向定义")
    expect(coldStart).toContain("人称指称")
    expect(coldStart).toContain("表现输出/笔风规则/")
    expect(coldStart).toContain("时代科技生活")
    expect(coldStart).toContain("回复格式、资料渠道和写入由当前入口规定")
    expect(coldStart).not.toMatch(/presentationWrites|continue_discuss|`request_read`|`todo_write`/u)
    expect(defaultPromptIdsForPhase("synopsis_discuss")).toContain("discuss-workflow")
    expect(defaultPromptIdsForPhase("synopsis_discuss")).toContain("plot-synopsis")
    expect(defaultPromptIdsForPhase("synopsis_discuss")).not.toContain("book-cold-start")
    const draftSkill = readResource("resources/skills/outline-to-draft/SKILL.md")
    expect(draftSkill).toContain("回读新旧接缝")
    expect(draftSkill).toContain("正文写法遵循系统提示词《06 写作描写》")
    expect(defaultPromptIdsForPhase("settings_extraction")).toEqual([])
    expect(defaultPromptIdsForPhase("synopsis_discuss")).not.toContain("settings-revision")
    const settingsExtractionPrompt = readResource(promptDefinitions.settings_extraction.resourcePath)
    expect(settingsExtractionPrompt).toContain("《设定集默认查询规则》")
    expect(settingsExtractionPrompt).not.toContain("本阶段默认已挂载")
    expect(readResource(SETTINGS_REVISION_GUIDE_RESOURCE)).toContain("# 设定集修订规则")
    for (const skillId of ["webnovel-deslop", "webnovel-dialogue"]) {
      expect(resolveSkillDefinition(skillId)).toBeUndefined()
    }
    expect(readResource(promptDefinitions.synopsis_discuss.resourcePath)).not.toContain("presentationWrites 给出完整 Markdown、`relativePath`（仅 `表现输出/描写规则/*.md`")
    expect(readResource(PLOT_SYNOPSIS_GUIDE_RESOURCE)).toContain("表现输出/本作品描写/")
    expect(readResource(PLOT_SYNOPSIS_GUIDE_RESOURCE)).toContain("作品风格.md")
    expect(readResource(PLOT_SYNOPSIS_GUIDE_RESOURCE)).toContain("具体句段、描写密度和机位由执笔时按场面决定")
    const draftGuide = readResource(OUTLINE_TO_DRAFT_GUIDE_RESOURCE)
    expect(draftGuide).toContain("`作品风格.md` 和已发布正文")
    expect(draftGuide).toContain("以作者最新明确指令为准")
    expect(draftGuide).toContain("字数按本轮单章长度设置与作者明确要求核验")
    expect(readResource("resources/presentation/表现输出/描写规则/感官描写.md")).toContain("按场面、人物视点和作品语气决定")
    expect(ruleAssembly).toContain("不写正文、资料摘要或推理过程")
    const ruleAssemblyChecklist = readResource("resources/v1/runtime/provider-phase-checklists.md").split(/## rule-assembly\r?\n/u)[1]?.split(/\r?\n## /u)[0]
    expect(ruleAssemblyChecklist).toContain("selectedWorkspacePaths must contain unique paths")
    expect(ruleAssemblyChecklist).toContain("selectionReasons must have exactly the same path keys")
    expect(sourceRetrieval).toMatch(/purpose: "as_of_chapter"[^\n]+`1 ≤ N < 当前推演章序`/u)
    expect(sourceRetrieval).toMatch(/purpose: "past_chapter_text"[^\n]+`1 ≤ N ≤ 当前推演章序`/u)
  })

  it("rejects a result from the wrong phase", () => {
    expect(() => parsePhaseResult("draft", {
      schemaVersion: 1,
      envelopeId,
      contextId,
      phase: "source_retrieval",
      outcome: "continue",
      artifact: {
        executedRequestIds: [],
        returnedReadIds: [],
        rejectedCandidateIds: [],
        missingEvidence: [],
        nextExpansionHints: [],
      },
      requestedReads: [],
      citedReadIds: [],
      producedArtifactIds: [],
      decisionRecordIds: [],
      unresolvedDependencies: [],
      reason: "Retrieval completed",
      selfReview: "Only returned reads were cited",
    })).toThrow("Phase mismatch")
  })

  it("permits only declared forward and revision transitions", () => {
    expect(isAllowedPhaseTransition("draft", "chapter_naming")).toBe(true)
    expect(isAllowedPhaseTransition("dependency_audit", "source_retrieval")).toBe(true)
    expect(isAllowedPhaseTransition("interpret", "commit_review")).toBe(false)
    expect(aiPhaseValues).not.toContain("context_compaction")
    expect(aiPhaseValues).not.toContain("context_compaction_review")
  })

  it("uses one semantic artifact contract without backend-owned UUID fields", () => {
    for (const phase of aiPhaseValues) {
      const schema = JSON.stringify(phaseArtifactJsonSchema(phase))
      expect(schema, phase).not.toContain('"format":"uuid"')
    }
  })

  it("exposes optional deduction-goal fields on synopsis_discuss and semantic_review artifacts", () => {
    const synopsis = JSON.stringify(phaseArtifactJsonSchema("synopsis_discuss"))
    expect(synopsis).toContain("goalProposals")
    expect(synopsis).toContain("narrativeKind")
    expect(synopsis).not.toContain('"format":"uuid"')

    const semantic = phaseArtifactJsonSchema("semantic_review") as { required?: string[] }
    expect(JSON.stringify(semantic)).toContain("goalCompliance")
    expect(semantic.required ?? []).not.toContain("goalCompliance")
  })

  it("mentions narrative goal taxonomy in synopsis discuss prompt", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const prompt = readFileSync(
      resolve(packageRoot, promptDefinitions.synopsis_discuss.resourcePath),
      "utf8",
    )
    expect(prompt).toContain("narrativeKind")
    expect(prompt).toContain("hookScheduleAudit")
    expect(prompt).toContain("不确定的兑现章可以暂不填")
    expect(prompt).toContain("本轮授权产物")
    expect(prompt).toContain("通过角色字段工具写入")
    expect(prompt).not.toContain("姓名、性别、性格、背景")
  })

  it("keeps the prose translation and artifact rules for formal deduction", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const guide = readFileSync(resolve(packageRoot, OUTLINE_TO_DRAFT_GUIDE_RESOURCE), "utf8")
    expect(guide).toContain("# 用户要求 + 梗概 + 细纲 → 正文草稿")
    expect(guide).toContain("回读核对剧情必达项")
    expect(guide).toContain("正文写法见《06 写作描写》")
    expect(guide).not.toMatch(/## 场面重心与信息投放|## 交锋、举证与人物措辞|内部思维链/u)
    expect(guide).toContain("规定词语或形式才查字面；规定事件就数实际发生")
    expect(guide).toContain("字数按本轮单章长度设置与作者明确要求核验")
    expect(guide).not.toContain("标题不计")
    expect(guide).toContain("场内切镜不另算一场")
    expect(guide).toContain("artifact.contentMarkdown")
    expect(guide).toContain("`selfReview`")
    const runtime = readFileSync(resolve(packageRoot, "resources/v1/runtime/turn-context.md"), "utf8")
    expect(runtime).toContain("正式写稿随附的 `formal-draft-writing` 负责底稿、验收和交付")
    expect(defaultPromptIdsForPhase("draft")).toContain("formal-draft-writing")
    expect(runtime).not.toContain("世界推演规则/基础规则/outline-to-draft-guide.md")
  })

  it("preserves explicit user scope, status changes, and chapter length across writing stages", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const userToSynopsis = readFileSync(resolve(packageRoot, "resources/skills/user-to-synopsis/SKILL.md"), "utf8")
    const synopsisToOutline = readFileSync(resolve(packageRoot, "resources/skills/synopsis-to-outline/SKILL.md"), "utf8")
    const outlineToDraft = readFileSync(resolve(packageRoot, "resources/skills/outline-to-draft/SKILL.md"), "utf8")
    const plotSynopsis = readFileSync(resolve(packageRoot, PLOT_SYNOPSIS_GUIDE_RESOURCE), "utf8")
    const synopsisDiscuss = readFileSync(resolve(packageRoot, promptDefinitions.synopsis_discuss.resourcePath), "utf8")
    const voice = readFileSync(resolve(packageRoot, WRITING_VOICE_PROMPT_DOC), "utf8").split("<!-- /source:v1/webnovel-prose-logic.md -->")[0]
    const description = readFileSync(resolve(packageRoot, WRITING_DESCRIPTION_PROMPT_DOC), "utf8")

    expect(userToSynopsis).toContain("作者已有明确分场或草稿时，可从中提取")
    expect(plotSynopsis).toContain("用户本轮明确要求重写或改变既有事实时")
    expect(userToSynopsis).toContain("保留作者指定的人物或群体、行动、结果、数量、时点、场景尺度、节奏和手法")
    expect(userToSynopsis).toContain("用行动、转折、反应与因果概括")
    expect(userToSynopsis).toContain("除作者明确指定的改写范围外，保留已确认的正文事实与设定")
    expect(synopsisToOutline).toContain("把作者最新要求与有效梗概转成可执笔的分场")
    expect(synopsisToOutline).toContain("人物动机、时空、视点、节奏、知情界限或场末状态")
    expect(synopsisToOutline).toContain("区分前文已发生的事件和本章新增的结果")
    expect(synopsisToOutline).toContain("原话怎样说由人物性格决定")
    expect(outlineToDraft).toContain("续写先细读上一章结尾或相关已发布章节段落")
    expect(outlineToDraft).toContain("依据作者指定稿续写或修订，未指定时先用当前工作稿")
    expect(outlineToDraft).toContain("局部修改保留范围外的场景和文字，只做必要衔接")
    expect(outlineToDraft).toContain("回读成文核对必达场面、章末结果、人物／对象覆盖和可辨识性、视点、设定及时空连续性")
    expect(outlineToDraft).toContain("正文写法遵循系统提示词《06 写作描写》")
    expect(outlineToDraft).toContain("字数按界面口径核验，标题不计，去空白后计字符，标点计入")
    expect(synopsisDiscuss).toContain("planningWriteIntent")
    expect(synopsisDiscuss).toContain("授权内受影响的材料走当前结构化字段或专用工具提交")
    const compose = readFileSync(resolve(packageRoot, "resources/v1/prompt-docs/stages/02-compose.md"), "utf8")
    expect(compose).toContain("写入仅限本轮获准的材料")
    expect(compose).toContain("规划材料不等同于修改目标或设定")
    expect(voice).toContain("不设固定章数")
    expect(voice).not.toContain("蒙太奇保结果")
    expect(description).toContain("别用提要代替")
    expect(description).toContain("感官、神态和心理挑当下有用的写")
  })

  it("keeps scene structure and chapter endings adaptive to the requested story", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const outlineToDraft = readFileSync(resolve(packageRoot, "resources/skills/outline-to-draft/SKILL.md"), "utf8")
    const synopsisToOutline = readFileSync(resolve(packageRoot, "resources/skills/synopsis-to-outline/SKILL.md"), "utf8")
    const plotSynopsis = readFileSync(resolve(packageRoot, PLOT_SYNOPSIS_GUIDE_RESOURCE), "utf8")
    const userToSynopsis = readFileSync(resolve(packageRoot, "resources/skills/user-to-synopsis/SKILL.md"), "utf8")
    const description = readFileSync(resolve(packageRoot, WRITING_DESCRIPTION_PROMPT_DOC), "utf8")

    expect(outlineToDraft).toContain("续写先细读上一章结尾")
    expect(description).toContain("快切能略去过场，但不能让关键行动、各方反应和结果混在一起")
    expect(description).toContain("氛围、闲谈和停顿有用就留下")
    expect(synopsisToOutline).toContain("不给每场套同一栏目")
    expect(synopsisToOutline).toContain("安静场面可以靠视角、关系或氛围组织，不补造冲突")
    expect(plotSynopsis).toContain("结尾也可以完成事件、落在情绪或关系变化")
    expect(userToSynopsis).toContain("写清本章从哪里接起")
    expect(userToSynopsis).toContain("结尾可以落在事件、关系或情绪上，不强设新钩子")
    expect(description).toContain("章末可以落在一个结果、一段关系或余味上，不必另起一个钩子")
  })

  it("accepts model-interpreted planning write intents without parsing the user message", () => {
    const parsed = synopsisDiscussArtifactSchema.parse({
      assistantMessage: "按用户要求重写梗概并局部修订细纲。",
      synopsisBody: "# 梗概\n\n新梗概。",
      bodyEdits: {
        target: "outline",
        ops: [{ oldText: "旧内容", newText: "新内容" }],
      },
      planningWriteIntent: {
        synopsis: "rewrite",
        outline: "patch",
        draft: "write",
        volume: "whole_volume",
      },
      finalSelfReview: "The user explicitly requested both changes.",
    })

    expect(parsed.planningWriteIntent).toEqual({
      synopsis: "rewrite",
      outline: "patch",
      draft: "write",
      volume: "whole_volume",
    })
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "无效规划写入意图",
      planningWriteIntent: { synopsis: "patch" },
      finalSelfReview: "Synopsis only allows create or rewrite.",
    }).success).toBe(false)
  })

  it("requires matching intent for every structured planning write", () => {
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "已重写梗概。",
      synopsisBody: "# 新梗概\n\n内容。",
      finalSelfReview: "完整梗概已按最新要求更新。",
    }).success).toBe(false)
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "已更新细纲。",
      outlineBody: "# 细纲\n\n内容。",
      planningWriteIntent: { outline: "rewrite" },
      finalSelfReview: "完整细纲与写入意图一致。",
    }).success).toBe(true)
    expect(synopsisDiscussArtifactSchema.safeParse({
      assistantMessage: "已写草稿。",
      chapterDraftProposal: { base: "body", heading: "第一章", body: "正文。" },
      planningWriteIntent: { draft: "write" },
      finalSelfReview: "草稿与写入意图一致。",
    }).success).toBe(true)
  })

  it("requires character personality in settings revision, formal deduction and composition", () => {
    const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
    const revision = readFileSync(resolve(packageRoot, SETTINGS_REVISION_GUIDE_RESOURCE), "utf8")
    const guide = readFileSync(resolve(packageRoot, OUTLINE_TO_DRAFT_GUIDE_RESOURCE), "utf8")
    const extraction = readFileSync(
      resolve(packageRoot, promptDefinitions.settings_extraction.resourcePath),
      "utf8",
    )
    expect(revision).toContain("人物一人一份")
    expect(revision).toContain("characterOperations")
    expect(revision).toContain("姓名、性别、性格、背景")
    const description = readFileSync(resolve(packageRoot, WRITING_DESCRIPTION_PROMPT_DOC), "utf8")
    expect(description).toContain("从已有设定、经历、立场和正文言行判断")
    expect(description).toContain("即使处于被动，也有他自己的判断")
    expect(guide).toContain("按已读设定与前文复核承接处的时空、人物状态、称谓、关系和伏笔")
    expect(guide).not.toContain("characterOperations")
    const draftSkill = readFileSync(resolve(packageRoot, "resources/skills/outline-to-draft/SKILL.md"), "utf8")
    expect(draftSkill).toContain("核对人物称谓、关系、伤势与资源")
    expect(draftSkill).toContain("正文写法遵循系统提示词《06 写作描写》")
    expect(draftSkill).not.toContain("characterOperations")
    expect(extraction).toContain("姓名")
    expect(extraction).toContain("性别")
  })

  it("keeps rule assembly semantic and lets the runtime own its snapshot identity", () => {
    const result = phaseArtifactJsonSchema("rule_assembly")
    expect(JSON.stringify(result)).toContain("selectedWorkspacePaths")
    expect(JSON.stringify(result)).not.toContain("ruleSnapshotId")
    expect(JSON.stringify(result)).not.toContain("presentationRuleVersionIds")
  })

  it("keeps backend document references out of the draft artifact", () => {
    expect(JSON.stringify(phaseArtifactJsonSchema("draft"))).not.toContain("contentRef")
  })

  it("requires existing planning references to point at graph identities read this turn", () => {
    const planning = {
      decisions: [{
        pressureEvidenceRefs: [],
        action: "reuse",
        existingAnchorRefs: ["chapter-evidence-id"],
        timeAnchorRefs: [],
        locationAnchorRefs: [],
        informationBoundaryRefs: [],
        reason: "Continue the same traveler",
      }],
    }

    expect(() => {
      assertPhaseReferenceContract("emergence_planning", planning, {
        readableEvidenceIds: new Set(),
        readableGraphIds: new Set(["traveler-node-id"]),
        readableWorkspacePaths: new Set(),
      })
    })
      .toThrow("owner IDs read in this turn")
  })

  it("rejects undeclared local graph handles without interpreting their semantics", () => {
    const governance = {
      mutations: [{
        operation: "create_node",
        ref: "local:place",
        data: { content: { relatedRef: "local:missing" } },
      }],
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [],
    }

    expect(() => assertGraphGovernanceReferenceContract(governance, new Set()))
      .toThrow("readable graph owners or declared local handles")
  })

  it("rejects undeclared local handles in graph retrieval design", () => {
    expect(() => assertPhaseReferenceContract(
      "graph_retrieval_design",
      {
        projections: [],
        sourceSettlements: [{
          sourceUnitIndex: 0,
          graphRefs: [{ targetKind: "node", targetRef: "local:stale_handle" }],
          reason: "Return through the referenced graph owner",
          status: "bound",
        }],
      },
      {
        readableGraphIds: new Set(["node_1"]),
        readableEvidenceIds: new Set(),
        readableWorkspacePaths: new Set(),
        declaredLocalGraphRefs: new Set(["local:current_handle"]),
      },
    )).toThrow("readable graph owners or declared local handles")
  })

  it("accepts readable owners and current local handles in graph retrieval design", () => {
    expect(() => assertPhaseReferenceContract(
      "graph_retrieval_design",
      {
        projections: [
          { ownerRef: "node_1", exactKeys: ["existing"], semanticText: "Existing owner" },
          { ownerRef: "local:current_handle", exactKeys: ["current"], semanticText: "Current owner" },
        ],
        sourceSettlements: [{
          sourceUnitIndex: 0,
          graphRefs: [
            { targetKind: "node", targetRef: "node_1" },
            { targetKind: "node", targetRef: "local:current_handle", proposalRef: "proposal:current" },
          ],
          reason: "Return through both graph owners",
          status: "bound",
        }],
      },
      {
        readableGraphIds: new Set(["node_1"]),
        readableEvidenceIds: new Set(),
        readableWorkspacePaths: new Set(),
        declaredLocalGraphRefs: new Set(["local:current_handle"]),
      },
    )).not.toThrow()
  })

  it("does not impose a code-owned graph creation count", () => {
    const governance = {
      mutations: [
        { operation: "create_node", ref: "local:first", data: { content: {} } },
        { operation: "create_node", ref: "local:second", data: { content: {} } },
      ],
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [],
    }

    expect(() => assertGraphGovernanceReferenceContract(governance, new Set())).not.toThrow()
  })

  it("requires frontier settlement to preserve the AI-approved frontier set", () => {
    const review = {
      approvedMutationIndexes: [],
      rejectedMutationIndexes: [],
      approvedSpacetimeBindingIndexes: [],
      rejectedSpacetimeBindingIndexes: [],
      approvedMutationSpacetimeSettlementIndexes: [],
      rejectedMutationSpacetimeSettlementIndexes: [],
      approvedAffectedFrontierRefs: ["local:frontier"],
      rejectedAffectedFrontierRefs: [],
      verificationProbeAssessments: [],
      sceneInventoryComplete: true,
      graphStillDiscoverable: true,
      graphStillConcise: true,
      continuityPreserved: true,
      spacetimeContinuityPreserved: true,
    }
    const settlement = {
      frontiers: [{
        frontierAnchorRef: "local:not-approved",
        disposition: "active",
        lastSceneAnchorRefs: ["local:scene"],
        lastTimeAnchorRefs: ["local:time"],
        lastLocationAnchorRefs: ["local:place"],
        correspondenceRefs: [],
        reason: "continue later",
        revisitCondition: "when local pressure changes",
      }],
    }

    expect(() => assertFrontierSettlementCoversReview(review, settlement))
      .toThrow("must contain every approved reference exactly once")
  })

  it("rejects a frontier time anchor that was not established by spacetime governance", () => {
    const review = {
      approvedMutationIndexes: [],
      rejectedMutationIndexes: [],
      approvedSpacetimeBindingIndexes: [0],
      rejectedSpacetimeBindingIndexes: [],
      approvedMutationSpacetimeSettlementIndexes: [],
      rejectedMutationSpacetimeSettlementIndexes: [],
      approvedAffectedFrontierRefs: ["local:frontier"],
      rejectedAffectedFrontierRefs: [],
      verificationProbeAssessments: [],
      sceneInventoryComplete: true,
      graphStillDiscoverable: true,
      graphStillConcise: true,
      continuityPreserved: true,
      spacetimeContinuityPreserved: true,
    }
    const governance = {
      mutations: [],
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [{
        sceneIndex: 0,
        sceneAnchorRef: "local:scene",
        sourceUnitIndexes: [],
        temporalReferenceRefs: ["local:time"],
        timeAnchorRefs: ["local:time"],
        spatialReferenceRefs: ["local:place"],
        locationAnchorRefs: ["local:place"],
        predecessorSceneIndexes: [],
        predecessorSceneAnchorRefs: [],
        transitionPathRefs: [],
        correspondenceRefs: [],
        explanation: "Established scene anchors",
        selfReview: "Each anchor has one governed role",
      }],
      affectedFrontierRefs: ["local:frontier"],
      archiveOutletRefs: [],
      decisionRecords: [],
    }
    const settlement = {
      frontiers: [{
        frontierAnchorRef: "local:frontier",
        disposition: "active",
        lastSceneAnchorRefs: ["local:scene"],
        lastTimeAnchorRefs: ["local:object"],
        lastLocationAnchorRefs: ["local:place"],
        correspondenceRefs: [],
        reason: "continue later",
        revisitCondition: "when local pressure changes",
      }],
    }

    expect(() => assertFrontierSettlementCoversReview(review, settlement, governance))
      .toThrow("time anchors must come from approved spacetime bindings")
  })

  it("allows a background frontier to reuse only its own previously read anchors", () => {
    const review = {
      approvedMutationIndexes: [],
      rejectedMutationIndexes: [],
      approvedSpacetimeBindingIndexes: [],
      rejectedSpacetimeBindingIndexes: [],
      approvedMutationSpacetimeSettlementIndexes: [],
      rejectedMutationSpacetimeSettlementIndexes: [],
      approvedAffectedFrontierRefs: ["local:frontier"],
      rejectedAffectedFrontierRefs: [],
      verificationProbeAssessments: [],
      sceneInventoryComplete: true,
      graphStillDiscoverable: true,
      graphStillConcise: true,
      continuityPreserved: true,
      spacetimeContinuityPreserved: true,
    }
    const governance = {
      mutations: [],
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: ["local:frontier"],
      archiveOutletRefs: [],
      decisionRecords: [],
    }
    const projection = {
      kind: "frontier_settlement",
      version: 1,
      sourceArtifactDigests: {
        graph_governance: "digest-governance",
        semantic_review: "digest-review",
        settlement_review: "digest-settlement",
      },
      pendingScope: { scopeId: "scope_1", candidateDigest: "digest-scope" },
      projectionDigest: "digest-projection",
      unresolvedIssues: [],
      affectedFrontierRefs: ["local:frontier"],
      approvedSceneBindings: [],
      archiveOutletRefs: [],
      correspondenceRefs: [],
      priorFrontierStates: [{
        frontierAnchorRef: "local:frontier",
        lastSceneAnchorRefs: ["local:old-scene"],
        lastTimeAnchorRefs: ["local:old-time"],
        lastLocationAnchorRefs: ["local:old-place"],
        correspondenceRefs: [],
      }],
    }
    const settlement = {
      frontiers: [{
        frontierAnchorRef: "local:frontier",
        disposition: "active",
        lastSceneAnchorRefs: ["local:old-scene"],
        lastTimeAnchorRefs: ["local:old-time"],
        lastLocationAnchorRefs: ["local:old-place"],
        correspondenceRefs: [],
        reason: "continue later",
        revisitCondition: "when local pressure changes",
      }],
    }

    expect(() => assertFrontierSettlementCoversReview(review, settlement, governance, projection)).not.toThrow()
    expect(() => assertFrontierSettlementCoversReview(review, {
      frontiers: [{
        ...settlement.frontiers[0],
        lastTimeAnchorRefs: ["local:unrelated-time"],
      }],
    }, governance, projection)).toThrow("previously read anchors")
  })

  it("rejects duplicate narrative source coverage across scene bindings", () => {
    const dependency = {
      missingDependencies: [],
      unplannedContent: [],
      sceneContinuity: [{
        sceneIndex: 0,
        sceneDescription: "one scene",
        predecessorSceneIndexes: [],
        predecessorSceneRefs: [],
        predecessorRequired: false,
        predecessorReason: "none",
        correspondenceRequired: false,
        correspondenceReason: "none",
        timeContinuity: "pass",
        locationContinuity: "pass",
        crossReferenceContinuity: "pass",
        reason: "continuous",
      }],
      temporalClaims: [],
      informationBoundary: "pass",
    }
    const governance = {
      mutations: [],
      retrievalProjections: [],
      settlementRecords: [
        { sourceUnitIndex: 0, graphRefs: [], reason: "settled", status: "settled" },
        { sourceUnitIndex: 1, graphRefs: [], reason: "settled", status: "settled" },
      ],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [{
        sceneIndex: 0,
        sceneAnchorRef: "scene",
        sourceUnitIndexes: [0, 0, 1],
        temporalReferenceRefs: ["time"],
        timeAnchorRefs: ["time"],
        spatialReferenceRefs: ["space"],
        locationAnchorRefs: ["space"],
        predecessorSceneIndexes: [],
        predecessorSceneAnchorRefs: [],
        transitionPathRefs: [],
        correspondenceRefs: [],
        explanation: "covers the scene",
        selfReview: "duplicate source unit is invalid",
      }],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [],
    }

    expect(() => assertSpacetimeGovernanceCoverage(dependency, governance, 2))
      .toThrow("Scene source coverage must contain every index exactly once")
  })

  it("rejects staged world effects without an effective scene", () => {
    expect(() => graphSpacetimeSettlementArtifactSchema.parse({
      sceneSpacetimeBindings: [],
      temporalClaimSettlements: [],
      proposalSettlements: [{
        proposalRefs: ["proposal:world-effect"],
        effectDisposition: "world_effect",
        effectiveSceneBindingIndexes: [],
        effectiveExistingSceneAnchorRefs: [],
        currentEntryRefs: ["local:world-effect"],
        predecessorRevisionRequired: false,
        predecessorRevisionReadRefs: [],
        historicalReturnRefs: ["local:world-effect"],
        reason: "The proposal changes the persistent world",
        selfReview: "No effective scene was established",
      }],
    })).toThrow("world_effect requires an effective scene")
  })

  it("requires no-change graph governance to contain no mutations", () => {
    expect(() => graphGovernanceArtifactSchema.parse({
      executionMode: "no_change",
      mutations: [{
        operation: "create_node",
        ref: "local:new",
        data: { content: "new fact" },
      }],
      retrievalProjections: [],
      settlementRecords: [],
      mutationSpacetimeSettlements: [],
      sceneSpacetimeBindings: [],
      affectedFrontierRefs: [],
      archiveOutletRefs: [],
      decisionRecords: [],
    })).toThrow("no_change graph governance cannot contain mutations")
  })

  it("restricts presentationWrites to this-work overlay files with size caps", () => {
    expect(synopsisPresentationWriteSchema.parse({
      relativePath: "表现输出/本作品描写/压抑氛围.md",
      markdown: "# 压抑\n",
      mode: "create",
    }).relativePath).toBe("表现输出/本作品描写/压抑氛围.md")
    expect(() => synopsisPresentationWriteSchema.parse({
      relativePath: "表现输出/描写规则/近景跟随.md",
      markdown: "# 近景\n",
      mode: "create",
    })).toThrow(/本作品描写/)
    expect(() => synopsisPresentationWriteSchema.parse({
      relativePath: "表现输出/本作品描写/nested/x.md",
      markdown: "# nested\n",
      mode: "create",
    })).toThrow(/本作品描写/)
    expect(() => synopsisPresentationWriteSchema.parse({
      relativePath: "表现输出/本作品描写/过长.md",
      markdown: "字".repeat(4001),
      mode: "update",
    })).toThrow()
  })

  it("treats empty synopsisBody as omitted so schema repair can continue", () => {
    const parsed = synopsisDiscussArtifactSchema.parse({
      assistantMessage: "先把戏核收窄，再决定要不要重写细纲。",
      finalSelfReview: "本轮只改对话，没有覆盖空梗概。",
      synopsisBody: "",
    })
    expect(parsed.synopsisBody).toBeUndefined()
  })

  it("allows settings_extraction artifacts without finalSelfReview", () => {
    const parsed = settingsExtractionArtifactSchema.parse({
      summary: "本轮无新设定需要沉淀。",
      proposals: [],
    })
    expect(parsed.finalSelfReview).toBeUndefined()
    expect(settingsExtractionArtifactSchema.parse({
      summary: "抽出一处地点。",
      proposals: [],
      finalSelfReview: "已自检。",
    }).finalSelfReview).toBe("已自检。")
  })

  it("accepts chapterDraftProposal and promote_draft_to_body", () => {
    const parsed = synopsisDiscussArtifactSchema.parse({
      assistantMessage: "已写入新草稿。",
      planningWriteIntent: { draft: "write" },
      chapterDraftProposal: {
        heading: "第一章 虫与蝶",
        body: "雨还在下。",
      },
      choices: [{
        label: "是否确认用这份草稿覆盖正式正文（当前正文将备份为旧版本）",
        action: "promote_draft_to_body",
      }],
      finalSelfReview: "Official file unchanged.",
    })
    expect(parsed.chapterDraftProposal?.body).toBe("雨还在下。")
    expect(parsed.choices?.[0]?.action).toBe("promote_draft_to_body")
  })

  it("accepts AI-selected creation-desk settings and requires a complete word-count range", () => {
    const parsed = synopsisDiscussArtifactSchema.parse({
      assistantMessage: "已按本书类型设置笔风和单章篇幅。",
      creationDeskSettings: {
        descriptionRulePath: "表现输出/描写规则/自动.md",
        proseStyleRulePath: "表现输出/笔风规则/网文白话.md",
        minimumWordCount: 2500,
        maximumWordCount: 3500,
        boundaryPace: "advance_allowed",
        causalityFocus: "action",
      },
      finalSelfReview: "设置值完整且范围有效。",
    })
    expect(parsed.creationDeskSettings?.proseStyleRulePath).toBe("表现输出/笔风规则/网文白话.md")
    expect(() => synopsisDiscussArtifactSchema.parse({
      assistantMessage: "只调整了最小字数。",
      creationDeskSettings: { minimumWordCount: 2500 },
      finalSelfReview: "范围不完整。",
    })).toThrow(/minimumWordCount.*maximumWordCount|同时/u)
    expect(() => synopsisDiscussArtifactSchema.parse({
      assistantMessage: "范围颠倒。",
      creationDeskSettings: { minimumWordCount: 4000, maximumWordCount: 3000 },
      finalSelfReview: "范围无效。",
    })).toThrow(/最小字数/u)
  })

  it("accepts volumeChapterPlans and chapterDraftProposals for batch volume workflow", () => {
    const parsed = synopsisDiscussArtifactSchema.parse({
      assistantMessage: "本卷规划与草稿已齐。",
      planningWriteIntent: { volume: "whole_volume", draft: "write" },
      volumePlanMeta: { targetWordCount: 80_000, targetChapterCount: 2 },
      volumeChapterPlans: [{
        chapterSequence: 1,
        chapterTitle: "抵达",
        synopsisBody: "# 第一章 抵达\n\n主角到站。",
        outlineBody: "# 第一章 抵达\n\n## 分场\n- 到站",
      }, {
        chapterSequence: 2,
        synopsisBody: "# 第二章 离开\n\n主角离开。",
        outlineBody: "# 第二章 离开\n\n## 分场\n- 离开",
      }],
      chapterDraftProposals: [{
        chapterSequence: 1,
        heading: "第一章 抵达",
        body: "雨还在下。",
      }],
      finalSelfReview: "Batch fields valid.",
    })
    expect(parsed.volumeChapterPlans).toHaveLength(2)
    expect(parsed.chapterDraftProposals?.[0]?.chapterSequence).toBe(1)
    expect(parsed.volumePlanMeta?.targetChapterCount).toBe(2)
  })

  it("requires both volume targets and accepts a distinct volume synopsis artifact", () => {
    const base = {
      assistantMessage: "卷规划已完成。",
      finalSelfReview: "卷级产物有效。",
    }
    expect(synopsisDiscussArtifactSchema.safeParse({
      ...base,
      volumePlanMeta: { targetChapterCount: 8 },
    }).success).toBe(false)
    const parsed = synopsisDiscussArtifactSchema.parse({
      ...base,
      volumePlanMeta: { targetChapterCount: 8, targetWordCount: 24_000 },
      volumeSynopsis: { markdown: "# 第一卷梗概\n主线与卷末转折。" },
      arcPlan: { markdown: "# 第一卷大纲\n第一章与第二章的关键事件。" },
    })
    expect(parsed.volumeSynopsis?.markdown).toContain("卷末转折")
  })
})
