import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { INGESTION_STAGE_PROMPT_DOCS, WRITING_DESCRIPTION_PROMPT_DOC } from "@starseafolio/prompt-contracts"

import { NodeWorkspaceAdapter } from "../src/infrastructure/filesystem/node-workspace-adapter.js"
import { NodePromptResourceAdapter } from "../src/infrastructure/prompts/node-prompt-resource-adapter.js"
import {
  PROMPT_LIBRARY_SEED_MANIFEST,
  PromptLibraryService,
  type PromptLibrarySeedManifest,
} from "../src/infrastructure/prompts/prompt-library.js"

const packageRoot = resolve(process.cwd(), "common/packages/prompt-contracts")
const writingDescriptionPath = "基础规则/系统提示词/06-写作描写.md"
const writingDescriptionMirror = `提示词/${writingDescriptionPath}`
const temporaryDirectories: string[] = []

async function temporaryLibrary(): Promise<PromptLibraryService> {
  const root = await mkdtemp(join(tmpdir(), "worldseed-prompt-library-"))
  temporaryDirectories.push(root)
  return new PromptLibraryService(packageRoot, root)
}

function normalizeSeedMarkdown(text: string): string {
  return text.replaceAll("\r\n", "\n").trimEnd() + "\n"
}

function seedDigest(markdown: string): string {
  return createHash("sha256").update(normalizeSeedMarkdown(markdown), "utf8").digest("hex")
}

async function readSeedManifest(library: PromptLibraryService): Promise<PromptLibrarySeedManifest> {
  const raw = await readFile(join(library.libraryRoot, PROMPT_LIBRARY_SEED_MANIFEST), "utf8")
  return JSON.parse(raw) as PromptLibrarySeedManifest
}

async function bundledMarkdown(entry: { resourcePath: string }): Promise<string> {
  return normalizeSeedMarkdown(await readFile(join(packageRoot, entry.resourcePath), "utf8"))
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

describe("prompt library", () => {
  it("seeds the fixed system/stage/dynamic prompt documents once", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    expect(library.entries).toHaveLength(19)
    expect(library.entries.some((entry) => entry.libraryPath === "基础规则/系统提示词/06-讨论技能索引.md")).toBe(false)
    expect(library.entries.some((entry) => entry.libraryPath === "基础规则/系统提示词/03-去AI味与写作声音.md")).toBe(true)
    expect(library.entries.some((entry) => entry.libraryPath === "基础规则/阶段提示词/02-构思阶段.md")).toBe(true)
    expect(library.entries.some((entry) => entry.libraryPath === "基础规则/消息前后/02-用户消息后.md")).toBe(true)

    const files = await library.buildWorkspaceMirrorFiles()
    const byPath = new Map(files.map((file) => [file.relativePath, file.markdown]))
    expect(byPath.has("提示词/基础规则/系统提示词/03-去AI味与写作声音.md")).toBe(true)
    expect(byPath.get(writingDescriptionMirror)).toContain("## 局部改稿保真")
    expect(byPath.has("提示词/基础规则/阶段提示词/02-构思阶段.md")).toBe(true)
    const ingestion = byPath.get("提示词/基础规则/阶段提示词/04-章节入库阶段.md")
    expect(ingestion).toContain("# 章节入库阶段")
    expect(ingestion).not.toMatch(/<!-- phase:|ingestion-settings-extraction/u)
    expect(INGESTION_STAGE_PROMPT_DOCS).toHaveLength(8)
    for (const doc of INGESTION_STAGE_PROMPT_DOCS) {
      const path = `提示词/基础规则/阶段提示词/${doc.workspaceFileName}`
      expect(byPath.get(path)).toBe(await bundledMarkdown(doc))
      expect(library.resolveWorkspacePath(path)?.entry.resourcePath).toBe(doc.resourcePath)
    }
    expect(byPath.has("提示词/基础规则/消息前后/02-用户消息后.md")).toBe(true)
  })

  it("drops retired library copies of the removed skill index", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const retiredPath = join(library.libraryRoot, "基础规则/系统提示词/06-讨论技能索引.md")
    await mkdir(join(library.libraryRoot, "基础规则/系统提示词"), { recursive: true })
    await writeFile(retiredPath, "# 旧索引\n", "utf8")

    await library.ensureSeeded()

    await expect(readFile(retiredPath, "utf8")).rejects.toThrow()
    expect(library.entries.some((entry) => entry.libraryPath === "基础规则/系统提示词/06-讨论技能索引.md")).toBe(false)
  })

  it("prefers a global override for a system prompt document", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const overridePath = join(library.libraryRoot, "基础规则/系统提示词/01-世界与基础规则.md")
    await writeFile(overridePath, "# 我的基础规则\n\nCUSTOM-BASE-RULES\n", "utf8")

    const adapter = new NodePromptResourceAdapter(packageRoot, library)
    expect((await adapter.loadTurnSystemRules()).text).toContain("CUSTOM-BASE-RULES")
    const mirrors = await library.buildWorkspaceMirrorFiles()
    expect(mirrors.find((file) => file.relativePath === "提示词/基础规则/系统提示词/01-世界与基础规则.md")?.markdown)
      .toContain("CUSTOM-BASE-RULES")
  })

  it("keeps the new-chapter document focused on discussion and loads technical phases independently", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const prompts = new NodePromptResourceAdapter(packageRoot, library)
    const document = await library.readEffective("resources/v1/prompt-docs/stages/01-new-chapter.md")
    expect(document).not.toContain("<!-- phase:")
    const discussion = await prompts.loadNewChapterDiscussion()
    expect(discussion.text).toContain("本阶段只和作者对齐本章要承接什么、推进什么，以及哪些要求还待确认")
    for (const phase of ["interpret", "rule_assembly", "source_retrieval", "emergence_planning", "emergence_review"] as const) {
      const path = `resources/v1/phases/${phase.replaceAll("_", "-")}.md`
      const prompt = await prompts.loadPhase(phase)
      expect(prompt.ref).toContain(path)
      expect(prompt.text.trim()).toBe((await bundledMarkdown({ resourcePath: path })).trim())
      expect(discussion.text).not.toContain(`# ${phase}`)
    }
  })

  it("applies markerless saved Markdown immediately and keeps the subphase protocol independent", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const prompts = new NodePromptResourceAdapter(packageRoot, library)
    await library.write("基础规则/消息前后/01-用户消息前.md", "前：作者自定义\n")
    await library.write("基础规则/消息前后/02-用户消息后.md", "后：作者自定义\n")
    for (const input of [{ phase: "draft", workflow: "query" }, { phase: "synopsis_discuss", purpose: "discuss_write_scope" }] as const) {
      expect(await prompts.loadUserMessageBrackets(input)).toEqual({ before: "前：作者自定义\n", after: "后：作者自定义\n" })
    }
    await library.write("基础规则/阶段提示词/01-新章节阶段.md", "新章专用\n")
    await library.write("基础规则/阶段提示词/02-构思阶段.md", "构思专用\n")
    await library.write("基础规则/阶段提示词/04-章节入库阶段.md", "入库专用\n")
    expect((await prompts.loadNewChapterDiscussion()).text).toBe("新章专用\n")
    expect((await prompts.loadComposePrompt()).text).toBe("构思专用\n")
    expect((await prompts.loadChapterIngestion()).text).toBe("入库专用\n")
    await library.write("基础规则/阶段提示词/04-章节入库阶段.md", [
      "入库专用", "<!-- phase:settings-extraction -->", "旧版详细技术正文", "<!-- /phase:settings-extraction -->",
    ].join("\n"))
    const editedPath = "基础规则/阶段提示词/07-准备修订与证据.md"
    await library.write(editedPath, [
      "这个业务阶段共有的作者要求",
      "<!-- phase:interpret -->", "职责覆写：解释本次入库范围。", "Skill ID：`ingestion-interpret`。", "<!-- /phase:interpret -->",
      "<!-- phase:rule-assembly -->", "同阶段另一内部步骤正文", "<!-- /phase:rule-assembly -->",
    ].join("\n"))
    const selected = await prompts.loadChapterIngestion("interpret")
    expect((await prompts.loadChapterIngestion()).text).toBe("入库专用\n")
    expect(selected.text).toContain("职责覆写：解释本次入库范围。")
    expect(selected.text).toContain("入库专用")
    expect(selected.text).toContain("这个业务阶段共有的作者要求")
    expect(selected.text).not.toContain("同阶段另一内部步骤正文")
    const sibling = await prompts.loadChapterIngestion("rule_assembly")
    expect(sibling.text).toContain("同阶段另一内部步骤正文")
    expect(sibling.text).not.toContain("职责覆写：解释本次入库范围。")
    expect((await prompts.loadChapterIngestion("source_retrieval")).text).toContain("`ingestion-source-retrieval`")
    const other = await prompts.loadChapterIngestion("settings_extraction")
    expect(other.text).toContain("从确认稿提取可复用设定")
    expect(other.text).not.toMatch(/旧版详细技术正文|这个业务阶段共有的作者要求/u)
    const mirrors = await library.buildWorkspaceMirrorFiles()
    expect(mirrors.find((file) => file.relativePath === `提示词/${editedPath}`)?.markdown)
      .toContain("职责覆写：解释本次入库范围。")
    expect((await prompts.loadPhase("interpret", "ingestion")).text).not.toContain("新章专用")
    expect((await prompts.loadPhase("revision_review", "ingestion")).text).toContain("revision_review")
    expect((await prompts.loadDefaultPromptPack("settings_extraction")).text).not.toContain("设定集修订规则")
    expect((await prompts.loadSkill("ingestion-settings-extraction", { includeReferences: true })).text).toContain("一主题一文件优先")
    expect((await prompts.loadSkill("outline-to-draft")).text).toContain("草稿")
    await library.write("基础规则/消息前后/02-用户消息后.md", "保存后的第二版\n")
    expect((await prompts.loadUserMessageBrackets({ phase: "interpret" })).after).toBe("保存后的第二版\n")
  })

  it("loads creation guidance from the slim compose document and keeps separate entry protocols", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const prompts = new NodePromptResourceAdapter(packageRoot, library)
    const compose = await prompts.loadComposePrompt("full")
    const discuss = await prompts.loadDefaultPromptPack("synopsis_discuss")
    expect(compose.text).toContain("<composition-review-result>")
    expect(compose.text).toContain("两审都通过，才保存最终草稿版本")
    expect((await prompts.loadComposePrompt()).text).not.toMatch(/<composition-review-result>|## 完整构思|## 直接编辑|## 只读终审/u)
    const edit = (await prompts.loadComposePrompt("edit")).text
    expect(edit).toContain("只读写本轮任务所需的材料")
    expect(edit).not.toContain("<composition-review-result>")
    const review = (await prompts.loadComposePrompt("review")).text
    expect(review).toContain("独立去 AI 味审核使用同一份草稿")
    expect(review).not.toContain("<composition-review-result>")
    expect(compose.text + discuss.text).not.toMatch(/开始推演|批量推演|start_turn|chapterDraftProposal|contentMarkdown|开书冷启动/u)
    const composeDraftSkill = (await prompts.loadSkill("outline-to-draft")).text
    expect(composeDraftSkill).toContain("【skill:outline-to-draft】")
    expect(composeDraftSkill).toContain("上一章结尾或相关已发布章节段落")
    const formalDraftPack = (await prompts.loadDefaultPromptPack("draft")).text
    expect(formalDraftPack).toContain("【prompt:formal-draft-writing】")
    expect(formalDraftPack).toContain("上一章结尾或相关已发布章节段落")
    expect(formalDraftPack).toContain("`artifact.contentMarkdown`")
    expect(formalDraftPack).not.toMatch(/【skill:outline-to-draft】|chapterDraftProposal|write_draft|latestDraftMarkdown|finalSelfReview|synopsis_discuss/u)
    expect((await prompts.loadPrompt("book-cold-start")).text).toContain("作品风格的 8 个小节")

    const formalDraft = await prompts.loadPhase("draft", "compose")
    expect(formalDraft.ref).toContain("resources/v1/phases/draft.md")
    expect(formalDraft.text.trim()).toBe((await readFile(join(packageRoot, "resources/v1/phases/draft.md"), "utf8")).trim())
    const mirrors = await library.buildWorkspaceMirrorFiles()
    expect(mirrors.find((file) => file.relativePath === "提示词/基础规则/阶段提示词/02-构思阶段.md")?.markdown)
      .toBe(await library.readEffective("resources/v1/prompt-docs/stages/02-compose.md"))
  })

  it("maps new prompt document paths back to one library entry", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    expect(library.resolveWorkspacePath("提示词/基础规则/阶段提示词/02-构思阶段.md")?.entry.libraryPath)
      .toBe("基础规则/阶段提示词/02-构思阶段.md")
    expect(library.resolveWorkspacePath("提示词/基础规则/消息前后/用户消息前/01-用户消息前.md")?.entry.libraryPath)
      .toBe("基础规则/消息前后/01-用户消息前.md")
    expect(library.resolveWorkspacePath("设定集/人物/主角.json")).toBeUndefined()
  })

  it("preserves a customized message prompt when moving it to the flat library", async () => {
    const library = await temporaryLibrary()
    const legacyDirectory = join(library.libraryRoot, "基础规则/消息前后/用户消息前")
    const resource = "resources/v1/prompt-docs/dynamic/01-before-user-message.md"
    await mkdir(legacyDirectory, { recursive: true })
    await writeFile(join(legacyDirectory, "01-用户消息前.md"), "自定义消息前提示词\n")

    await library.ensureSeeded()
    await library.ensureSeeded()

    expect(await library.readEffective(resource)).toBe("自定义消息前提示词\n")
    expect(await readFile(join(library.libraryRoot, "基础规则/消息前后/01-用户消息前.md"), "utf8"))
      .toBe("自定义消息前提示词\n")
  })

  it("materializes the prompt documents on project open", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const root = await mkdtemp(join(tmpdir(), "worldseed-prompt-workspace-"))
    temporaryDirectories.push(root)
    const oldBase = join(root, "提示词/基础规则/消息前后/用户消息前")
    const oldUser = join(root, "提示词/用户规则/消息前后/用户消息后")
    await mkdir(oldBase, { recursive: true })
    await mkdir(oldUser, { recursive: true })
    await mkdir(join(root, "提示词/基础规则/系统提示词"), { recursive: true })
    await writeFile(join(oldBase, "01-用户消息前.md"), "# 消息前\r\n")
    await writeFile(join(oldUser, "规则.md"), "自定义消息后规则\n")
    await writeFile(join(root, writingDescriptionMirror), "# 已过期的工作区镜像\n", "utf8")
    const editedDescription = "# 作者修改后的描写原则\n"
    const previousManifest = await readSeedManifest(library)
    await library.write(writingDescriptionPath, editedDescription)
    await library.ensureSeeded()
    const prompts = new NodePromptResourceAdapter(packageRoot, library)
    expect((await readSeedManifest(library)).seeds[writingDescriptionPath]).toBe(previousManifest.seeds[writingDescriptionPath])
    expect((await prompts.loadSynopsisDiscussSystemRules({ includeWritingDescription: true })).text).toContain(editedDescription.trim())
    expect((await prompts.loadTurnSystemRules({ phase: "draft", workflow: "turn" })).text).toContain(editedDescription.trim())
    await new NodeWorkspaceAdapter().ensurePlatformDocuments(root, {
      worldRulesOverview: "# 总览\n",
      baseRules: "# 规则\n",
      contentHandling: "",
      webnovelProseLogic: "",
      plotSynopsisGuide: "",
      settingsQueryGuide: "",
      settingsRevisionGuide: "",
      discussCreationDeskWorkflow: "",
      agentMemoryIndex: "",
      settingsReadme: "",
      referencesReadme: "",
      descriptionRules: "",
      proseStyleRules: "",
      stagingReadme: "",
      stagingNotes: "",
      stagingCharacters: "",
      stagingWorld: "",
      stagingPromoteIndex: "",
      promptLibraryFiles: await library.buildWorkspaceMirrorFiles(),
    })
    const adapter = new NodeWorkspaceAdapter()
    expect(await adapter.readMarkdown(root, writingDescriptionMirror)).toBe(editedDescription)
    const stageDirectory = "提示词/基础规则/阶段提示词"
    expect(await readdir(join(root, stageDirectory))).toEqual([
      "01-新章节阶段.md", "02-构思阶段.md", "04-章节入库阶段.md",
      ...INGESTION_STAGE_PROMPT_DOCS.map(({ workspaceFileName }) => workspaceFileName),
    ])
    for (const doc of INGESTION_STAGE_PROMPT_DOCS) {
      expect(await adapter.readMarkdown(root, `${stageDirectory}/${doc.workspaceFileName}`)).toBe(await bundledMarkdown(doc))
    }
    expect((await readdir(join(root, "提示词/基础规则/消息前后"))).sort()).toEqual([
      "01-用户消息前-旧版.md", "01-用户消息前.md", "02-用户消息后.md",
    ])
    expect(await adapter.readMarkdown(root, "提示词/用户规则/消息前后/用户消息后-规则.md")).toBe("自定义消息后规则\n")
    await expect(readdir(oldUser)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("records every seed digest and keeps user edits", async () => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const manifest = await readSeedManifest(library)
    expect(Object.keys(manifest.seeds).sort()).toEqual(library.entries.map((entry) => entry.libraryPath).sort())
    for (const entry of library.entries) {
      const bundled = await bundledMarkdown(entry)
      expect(await readFile(join(library.libraryRoot, entry.libraryPath), "utf8")).toBe(bundled)
      expect(manifest.seeds[entry.libraryPath]).toBe(seedDigest(bundled))
    }

    const targetPath = "基础规则/系统提示词/03-去AI味与写作声音.md"
    const seededDigest = manifest.seeds[targetPath]
    const edited = "# 本鱼改过的写作声音\n\nKEEP-MY-EDIT\n"
    await library.write(targetPath, edited)
    await library.ensureSeeded()
    expect(await readFile(join(library.libraryRoot, targetPath), "utf8")).toBe(edited)
    expect((await readSeedManifest(library)).seeds[targetPath]).toBe(seededDigest)
  })

  it.each([
    ["基础规则/阶段提示词/02-构思阶段.md", "resources/v1/prompt-docs/stages/02-compose.md"],
    [writingDescriptionPath, WRITING_DESCRIPTION_PROMPT_DOC],
  ])("updates %s when its file still matches the recorded seed digest", async (targetPath, resourcePath) => {
    const library = await temporaryLibrary()
    await library.ensureSeeded()
    const previousSeed = "# 旧版默认提示词\n\nOLD-SEED-CONTENT\n"
    await writeFile(join(library.libraryRoot, targetPath), previousSeed, "utf8")
    const manifest = await readSeedManifest(library)
    await writeFile(
      join(library.libraryRoot, PROMPT_LIBRARY_SEED_MANIFEST),
      `${JSON.stringify({ version: 1, seeds: { ...manifest.seeds, [targetPath]: seedDigest(previousSeed) } }, null, 2)}\n`,
      "utf8",
    )

    await library.ensureSeeded()
    const bundled = await bundledMarkdown({ resourcePath })
    expect(await readFile(join(library.libraryRoot, targetPath), "utf8")).toBe(bundled)
    expect((await readSeedManifest(library)).seeds[targetPath]).toBe(seedDigest(bundled))
    const mirrors = await library.buildWorkspaceMirrorFiles()
    expect(mirrors.find((file) => file.relativePath === `提示词/${targetPath}`)?.markdown).toBe(bundled)
  })

  it("seeds compose from the current document even when retired stage files exist", async () => {
    const library = await temporaryLibrary()
    const directory = join(library.libraryRoot, "基础规则/阶段提示词")
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "02-梗概阶段.md"), "旧梗概规则\n")
    await writeFile(join(directory, "细纲阶段.md"), "旧细纲规则\n")
    await writeFile(join(directory, "03-草稿阶段.md"), "旧草稿规则\n")
    await library.ensureSeeded()
    const compose = await bundledMarkdown({ resourcePath: "resources/v1/prompt-docs/stages/02-compose.md" })
    expect(await readFile(join(directory, "02-构思阶段.md"), "utf8")).toBe(compose)
  })

  it("serializes concurrent seeding without leaving temp files", async () => {
    const root = await mkdtemp(join(tmpdir(), "worldseed-prompt-library-shared-"))
    temporaryDirectories.push(root)
    const libraries = Array.from({ length: 4 }, () => new PromptLibraryService(packageRoot, root))
    await Promise.all(libraries.map((library) => library.ensureSeeded()))
    const [first] = libraries
    if (first === undefined) throw new Error("Expected at least one prompt library instance")
    const manifest = await readSeedManifest(first)
    expect(Object.keys(manifest.seeds)).toHaveLength(first.entries.length)
    const files = await readdir(root, { recursive: true })
    expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})
