import { join, resolve } from "node:path"
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { idSchema } from "@starseafolio/contracts"
import { handleReplica, recoverReplica } from "../infrastructure/filesystem/book-replica.js"
import { restoreAccountBook } from "../infrastructure/filesystem/account-book.js"
import { openNativeDatabase } from "../infrastructure/sqlite/sqlite-database.js"
import { randomUUID } from "node:crypto"

import {
  ProjectLifecycleService,
  type AIModelPort,
  type ModelCatalogPort,
  type ModelProfileStorePort,
  type CreatedProject,
  type CreateProjectInput,
} from "../application/index.js"
import type { InternalProjectStore, ProjectRepositoryFactory, WorkspaceDefaultDocuments, WorkspacePort } from "../application/workspace/index.js"
import type { RegisteredProject } from "../application/projects/index.js"
import { NodeInternalStoreAdapter, NodeWorkspaceAdapter } from "../infrastructure/filesystem/index.js"
import { NodePromptResourceAdapter, PromptLibraryService } from "../infrastructure/prompts/index.js"
import { setPromptOverrideResolver } from "../core/runtime-prompt.js"
import {
  createModelFromEnvironment,
  createModelFromSelection,
  DeepSeekModelCatalogAdapter,
  type DeepSeekModelSelection,
} from "../infrastructure/models/index.js"
import {
  SqliteProjectRegistryRepository,
  SqliteModelProfileStore,
  SqliteProjectRepositoryFactory,
  openRegistryDatabase,
} from "../infrastructure/sqlite/index.js"
import type { Kysely } from "kysely"
import type { RegistryDatabase } from "../infrastructure/sqlite/database-types.js"
import { readBundledPromptMarkdown } from "../core/runtime-prompt.js"
import { ProjectRuntime } from "./project-runtime.js"
import { WorkActivity } from "../application/work-activity.js"
import { BookTransferService } from "../infrastructure/filesystem/book-transfer.js"
import { SharedPresentationLibrary } from "../infrastructure/filesystem/shared-presentation-library.js"
import type { ChapterFileToolsPort } from "../application/chapters/chapter-file-tools-port.js"

export type BackendContainerOptions = Readonly<{
  applicationDataRoot: string
  onWorkActivity?: (busy: boolean) => void
  promptPackageRoot: string
  nikowenkuRuntimeDirectory?: string
  chapterFileTools?: ChapterFileToolsPort
  model?: AIModelPort
  modelCatalog?: ModelCatalogPort
  modelProfiles?: ModelProfileStorePort
  workspaceDefaults?: WorkspaceDefaultDocuments
  createId?: () => string
  now?: () => number
}>

export class BackendContainer {
  public readonly activity: WorkActivity
  public readonly workspace: NodeWorkspaceAdapter
  private readonly sharedPresentation: SharedPresentationLibrary
  public readonly bookTransfer: BookTransferService
  public readonly internalStore: NodeInternalStoreAdapter
  public readonly model: AIModelPort
  public readonly modelCatalog: ModelCatalogPort
  public readonly modelProfiles: ModelProfileStorePort
  public readonly createId: () => string
  public readonly now: () => number
  private readonly lifecycle: ProjectLifecycleService
  private readonly registryDatabase: Kysely<RegistryDatabase>
  private readonly projectRepositoryFactory: ProjectRepositoryFactory
  private readonly promptPackageRoot: string
  private readonly applicationDataRoot: string
  private readonly nikowenkuRuntimeDirectory: string | undefined
  private readonly chapterFileTools: ChapterFileToolsPort | undefined
  private readonly workspaceDefaults: WorkspaceDefaultDocuments | undefined
  private readonly promptLibrary: PromptLibraryService
  private cachedDefaults: Readonly<{ revision: number; defaults: WorkspaceDefaultDocuments }> | undefined
  private currentRuntime: ProjectRuntime | undefined

  private constructor(
    options: BackendContainerOptions,
    registryDatabase: Kysely<RegistryDatabase>,
  ) {
    this.activity = new WorkActivity(options.onWorkActivity)
    this.registryDatabase = registryDatabase
    this.sharedPresentation = new SharedPresentationLibrary(
      resolve(options.applicationDataRoot),
      resolve(options.promptPackageRoot, "resources/presentation"),
    )
    this.workspace = new NodeWorkspaceAdapter(this.sharedPresentation.root)
    this.internalStore = new NodeInternalStoreAdapter(options.applicationDataRoot)
    this.applicationDataRoot = resolve(options.applicationDataRoot)
    this.promptPackageRoot = resolve(options.promptPackageRoot)
    this.promptLibrary = new PromptLibraryService(
      this.promptPackageRoot,
      join(this.applicationDataRoot, "prompt-library"),
    )
    setPromptOverrideResolver({
      runtimePath: (file) => this.promptLibrary.runtimeOverridePath(file),
      resourcePath: (path) => this.promptLibrary.resourceOverridePath(path),
    })
    this.nikowenkuRuntimeDirectory = options.nikowenkuRuntimeDirectory
    this.chapterFileTools = options.chapterFileTools
    this.model = options.model ?? createModelFromEnvironment(
      this.promptPackageRoot,
      this.promptLibrary,
    )
    this.modelCatalog = options.modelCatalog ?? new DeepSeekModelCatalogAdapter()
    this.createId = options.createId ?? randomUUID
    this.now = options.now ?? Date.now
    this.modelProfiles = options.modelProfiles ?? new SqliteModelProfileStore(this.registryDatabase, this.now)
    this.workspaceDefaults = options.workspaceDefaults
    this.projectRepositoryFactory = new SqliteProjectRepositoryFactory()
    const registry = new SqliteProjectRegistryRepository(this.registryDatabase)
    this.bookTransfer = new BookTransferService(this.applicationDataRoot, registry, this.internalStore,
      (input) => this.createProject(input),
      (input) => this.lifecycle.deleteRegistered(input))
    this.lifecycle = new ProjectLifecycleService(
      registry,
      this.workspace,
      this.internalStore,
      this.projectRepositoryFactory,
    )
  }

  public static async open(options: BackendContainerOptions): Promise<BackendContainer> {
    const applicationDataRoot = resolve(options.applicationDataRoot)
    const registryDatabase = await openRegistryDatabase(join(applicationDataRoot, "registry.sqlite"))
    try {
      const container = new BackendContainer(options, registryDatabase)
      await recoverReplica(applicationDataRoot, registryDatabase)
      await container.bookTransfer.cleanExpired()
      await container.sharedPresentation.initialize()
      const projects = await registryDatabase.selectFrom("registered_projects")
        .select("workspace_root_ref").orderBy("workspace_root_ref").execute()
      for (const project of projects) await container.sharedPresentation.migrate(project.workspace_root_ref)
      return container
    } catch (error) {
      await registryDatabase.destroy()
      throw error
    }
  }

  public async createProject(input: Omit<CreateProjectInput, "defaults" | "nowMs">): Promise<CreatedProject> {
    const defaults = await this.resolveWorkspaceDefaults()
    const created = await this.lifecycle.create({
      ...input,
      defaults,
      nowMs: this.now(),
    })
    await this.openRuntime(created.internalStore, input.workspaceRootRef, input.projectId)
    return created
  }

  public async openProject(workspaceRootRef: string): Promise<CreatedProject> {
    await this.sharedPresentation.migrate(workspaceRootRef)
    const defaults = await this.resolveWorkspaceDefaults()
    const opened = await this.lifecycle.openByWorkspace(workspaceRootRef, this.now(), defaults)
    await this.openRuntime(opened.internalStore, opened.manifest.workspaceRootRef, opened.manifest.id)
    return opened
  }

  public async listProjects(): Promise<readonly RegisteredProject[]> {
    return this.lifecycle.listRegistered()
  }

  public async deleteProject(input: Readonly<{
    projectId: string
    workspaceRootRef: string
    mode: "keep_data" | "include_data"
  }>): Promise<void> {
    const resolvedRoot = resolve(input.workspaceRootRef)
    if (
      this.currentRuntime !== undefined
      && this.currentRuntime.projectId === input.projectId
      && this.currentRuntime.workspaceRootRef === resolvedRoot
      && !this.currentRuntime.isClosed()
    ) {
      await this.currentRuntime.close()
      this.currentRuntime = undefined
    }
    await this.lifecycle.deleteRegistered(input)
  }

  public async peekProjectDisplayName(project: RegisteredProject): Promise<string | undefined> {
    return this.lifecycle.peekDisplayName(project)
  }

  public async getRuntime(projectId: string, workspaceRootRef: string): Promise<ProjectRuntime> {
    const resolvedRoot = resolve(workspaceRootRef)
    if (
      this.currentRuntime !== undefined
      && this.currentRuntime.projectId === projectId
      && this.currentRuntime.workspaceRootRef === resolvedRoot
      && !this.currentRuntime.isClosed()
    ) {
      return this.currentRuntime
    }
    const opened = await this.openProject(workspaceRootRef)
    if (opened.manifest.id !== projectId) {
      throw new Error("The workspace belongs to a different project")
    }
    if (this.currentRuntime === undefined || this.currentRuntime.isClosed()) {
      throw new Error("Project runtime failed to open")
    }
    return this.currentRuntime
  }

  /** Private gate endpoint. Stage into fresh directories, then switch only the registry in one transaction. */
  public async replica(raw: unknown, server: boolean) {
    return handleReplica(this.applicationDataRoot, this.registryDatabase, raw, server, async id => {
      if (this.currentRuntime?.projectId === id) {
        await this.currentRuntime.close()
        this.currentRuntime = undefined
      }
    })
  }

  public async importAccountBook(raw: unknown) {
    const input = raw as { accountId: string; ticket: string; projectId: string; bookId: string; booksRoot: string; replaceId?: string }
    const {accountId, bookId} = input
    const projectId = idSchema.parse(input.projectId), ticket = idSchema.parse(input.ticket)
    if (!/^[0-9a-f]{16}$/u.test(accountId) || !/^[a-zA-Z0-9_-]{1,120}$/u.test(bookId)) throw new Error("书籍标识无效")
    const root = await realpath(join(input.booksRoot,"accounts",accountId))
    const archive = join(this.applicationDataRoot,"account-incoming",accountId,ticket)
    const prior = await this.registryDatabase.selectFrom("registered_projects").selectAll().where("project_id","=",projectId).executeTakeFirst()
    if (prior) {
      if (resolve(prior.workspace_root_ref,"..") !== root) throw new Error("项目 ID 已被使用，不能覆盖")
      return {projectId,existing:true}
    }
    const old = await this.registryDatabase.selectFrom("registered_projects").selectAll().where("workspace_root_ref","=",join(root,bookId)).executeTakeFirst()
    if (old?.project_id !== input.replaceId) throw new Error("服务器书架已变动，请重新核对")
    if (old) {
      if (this.currentRuntime?.projectId === old.project_id) {
        await this.currentRuntime.close()
        this.currentRuntime = undefined
      }
      const db = openNativeDatabase(join(old.internal_store_ref,"project.sqlite"))
      try {
        for (const table of ["document_versions","chapter_index","nodes","history_entries","synopsis_conversation_messages","revision_draft_versions","tasks","creative_setup_states"]) {
          if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).all([]).length) throw new Error("服务器已有创作记录，拒绝用本地副本覆盖")
        }
      } finally { db.close() }
    }
    const workspace = join(root,projectId), storeRoot = join(this.applicationDataRoot,"projects",projectId)
    await mkdir(join(this.applicationDataRoot,"projects"),{recursive:true})
    await mkdir(storeRoot,{mode:0o700})
    let createdWorkspace = false
    try {
      await mkdir(workspace,{mode:0o700})
      createdWorkspace = true
      const {files,counts,project} = await restoreAccountBook(archive,workspace,projectId,this.internalStore)
      if (old) {
        for (const [name,hash] of files) {
          if (!name.startsWith("workspace/") || name.startsWith("workspace/.folio/")) continue
          const existing = await readFile(join(old.workspace_root_ref,name.slice(10))).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e
            return undefined
          })
          // These are regenerated from the installed backend's own prompt resources on open.
          // Preserve the old directory intact; never apply this exception to author files.
          const platformDocument = name === "workspace/世界推演规则/人物设定.md" || name === "workspace/世界推演规则/总览.md"
            || /^workspace\/世界推演规则\/基础规则\/(?:content-handling|webnovel-prose-logic|plot-synopsis-guide|settings-query-guide|settings-revision-guide|discuss-creation-desk-workflow|batch-volume-deduction-plan)\.md$/u.test(name)
          if (!platformDocument && existing && createHash("sha256").update(existing).digest("hex") !== hash) throw new Error(`服务器存在不同版本：${name}，未覆盖`)
        }
        await writeFile(join(old.internal_store_ref,`registry-before-${ticket}.json`),JSON.stringify(old),{flag:"wx",mode:0o600})
      }
      await this.registryDatabase.transaction().execute(async tx => {
        if (old) {
          const removed = await tx.deleteFrom("registered_projects").where("project_id","=",old.project_id).where("workspace_root_ref","=",old.workspace_root_ref).executeTakeFirst()
          if (removed.numDeletedRows !== 1n) throw new Error("书架已变动")
        }
        await tx.insertInto("registered_projects").values({project_id:projectId,workspace_root_ref:workspace,internal_store_ref:storeRoot,created_at:project.created_at,last_opened_at:this.now()}).execute()
      })
      return {projectId,counts,files:files.size}
    } catch (error) {
      if (createdWorkspace) await rm(workspace,{recursive:true,force:true})
      await rm(storeRoot,{recursive:true,force:true})
      throw error
    }
  }

  public async validateProject(workspaceRootRef: string): Promise<Awaited<ReturnType<WorkspacePort["validate"]>>> {
    return this.workspace.validate(workspaceRootRef)
  }

  public getCurrentRuntime(): ProjectRuntime | undefined {
    return this.currentRuntime
  }

  public createModelFromSelection(selection: DeepSeekModelSelection): AIModelPort {
    return createModelFromSelection(this.promptPackageRoot, selection, this.promptLibrary)
  }

  public async close(): Promise<void> {
    await this.currentRuntime?.close()
    await this.registryDatabase.destroy()
  }

  private async openRuntime(store: InternalProjectStore, workspaceRootRef: string, projectId: string): Promise<void> {
    const previous = this.currentRuntime
    // A recreated workbench may re-open the same book while its Node job is still running or awaiting the author.
    if (this.activity.hasTasks && previous?.projectId === projectId && !previous.isClosed()
      && previous.workspaceRootRef === resolve(workspaceRootRef)) return
    this.currentRuntime = undefined
    if (previous !== undefined && !previous.isClosed()) {
      await previous.close()
    }
    this.currentRuntime = await ProjectRuntime.open(
      projectId,
      resolve(workspaceRootRef),
      store,
      new NodeInternalStoreAdapter(this.applicationDataRoot, projectId),
      this.promptPackageRoot,
      this.workspace,
      this.applicationDataRoot,
      this.nikowenkuRuntimeDirectory,
      this.promptLibrary,
      this.chapterFileTools,
      this.activity,
    )
    await this.currentRuntime.ensureSettingsLineageSeeded()
    await this.currentRuntime.rematerializeMissingPublishedBodies()
  }

  private async resolveWorkspaceDefaults(): Promise<WorkspaceDefaultDocuments> {
    if (this.workspaceDefaults !== undefined) return this.workspaceDefaults
    await this.promptLibrary.ensureSeeded()
    if (this.cachedDefaults?.revision === this.promptLibrary.currentRevision) {
      return this.cachedDefaults.defaults
    }
    const prompts = new NodePromptResourceAdapter(this.promptPackageRoot, this.promptLibrary)
    const [
      worldRulesOverview,
      baseRules,
      contentHandling,
      webnovelProseLogic,
      plotSynopsisGuide,
      settingsQueryGuide,
      settingsRevisionGuide,
      discussCreationDeskWorkflow,
    ] = await Promise.all([
      prompts.loadWorldRulesOverview(),
      prompts.loadBaseRules(),
      prompts.loadContentHandling(),
      prompts.loadWebnovelProseLogic(),
      prompts.loadPlotSynopsisGuide(),
      prompts.loadSettingsQueryGuide(),
      prompts.loadSettingsRevisionGuide(),
      prompts.loadDiscussCreationDeskWorkflow(),
    ])
    const readSeed = (name: string) => readBundledPromptMarkdown(`resources/v1/workspace/${name}.md`, this.promptPackageRoot)
    const [
      agentMemoryIndex,
      settingsReadme,
      referencesReadme,
      descriptionRules,
      proseStyleRules,
      stagingReadme,
      stagingNotes,
      stagingCharacters,
      stagingWorld,
      stagingPromoteIndex,
    ] = await Promise.all([
      readSeed("agent-memory-index"),
      readSeed("settings-index"),
      readSeed("reference-index"),
      readSeed("description-placeholder"),
      readSeed("prose-placeholder"),
      readSeed("staging-index"),
      readSeed("staging-notes"),
      readSeed("staging-characters"),
      readSeed("staging-world"),
      readSeed("staging-promotion"),
    ])
    const defaults: WorkspaceDefaultDocuments = {
      worldRulesOverview: worldRulesOverview.text,
      baseRules: baseRules.text,
      contentHandling: contentHandling.text,
      webnovelProseLogic: webnovelProseLogic.text,
      plotSynopsisGuide: plotSynopsisGuide.text,
      settingsQueryGuide: settingsQueryGuide.text,
      settingsRevisionGuide: settingsRevisionGuide.text,
      discussCreationDeskWorkflow: discussCreationDeskWorkflow.text,
      agentMemoryIndex,
      settingsReadme,
      referencesReadme,
      descriptionRules,
      proseStyleRules,
      stagingReadme,
      stagingNotes,
      stagingCharacters,
      stagingWorld,
      stagingPromoteIndex,
      promptLibraryFiles: await this.promptLibrary.buildWorkspaceMirrorFiles(),
    }
    this.cachedDefaults = { revision: this.promptLibrary.currentRevision, defaults }
    return defaults
  }
}
