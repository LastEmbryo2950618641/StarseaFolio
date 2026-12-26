import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { BOOK_ZIP_MAX_BYTES, idSchema, type BookExportProgress } from "@starseafolio/contracts"
import type { ProjectRegistryRepository } from "../../application/projects/index.js"
import { restoreBookTables } from "../sqlite/book-transfer-data.js"
import { openNativeDatabase } from "../sqlite/sqlite-database.js"
import { NodeInternalStoreAdapter } from "./node-internal-store-adapter.js"
import { detectBookZipKind, exportBookZip, exportLightBookZip, parseBookZip, parseLightBookZip, type BookZipProgress } from "./book-transfer-zip.js"

export function bookTransferPath(appRoot: string, direction: "in" | "out", ticket: string) {
  return join(appRoot, "book-transfer", `${direction}-${idSchema.parse(ticket)}.zip`)
}
async function exclusiveDirectory(path: string) {
  try { await mkdir(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("目标目录已存在。没有覆盖任何文件，请选择新的书籍目录或书库。")
    throw error
  }
}
const inside = (root: string, child: string) => { const p = relative(root, child); return !isAbsolute(p) && p !== ".." && !p.startsWith("..\\") && !p.startsWith("../") }

export class BookTransferService {
  constructor(private readonly appRoot: string, private readonly registry: ProjectRegistryRepository,
    private readonly internal: NodeInternalStoreAdapter,
    private readonly createProject: (input: { projectId: string; displayName: string; workspaceRootRef: string }) => Promise<unknown>,
    private readonly deleteRegistered: (input: { projectId: string; workspaceRootRef: string; mode: "keep_data" | "include_data" }) => Promise<void>) {}

  private progressState: BookExportProgress = { active: false, percent: 0, phase: "idle", label: "" }

  public progress(): BookExportProgress {
    return this.progressState
  }

  private beginProgress(kind: "full" | "light", displayName: string) {
    this.progressState = { active: true, percent: 0, phase: "preparing", label: "正在准备打包…", kind, displayName }
  }

  private reportProgress(kind: "full" | "light", displayName: string): BookZipProgress {
    return (percent, label) => {
      this.progressState = {
        active: true, percent,
        phase: percent >= 100 ? "done" : percent >= 70 ? "compressing" : "reading",
        label, kind, displayName,
      }
    }
  }

  private finishProgress(kind: "full" | "light", displayName: string) {
    this.progressState = { active: false, percent: 100, phase: "done", label: "打包完成，正在保存文件…", kind, displayName }
  }

  private failProgress() {
    this.progressState = { active: false, percent: 0, phase: "failed", label: "打包失败" }
  }

  private async writeExportZip(zip: Buffer) {
    const ticket = randomUUID(), file = bookTransferPath(this.appRoot, "out", ticket)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, zip, { flag: "wx", mode: 0o600 })
    return { ticket, bytes: zip.length }
  }

  async export(input: { projectId: string; workspaceRootRef: string; coverDataUrl?: string | undefined }, beforeSnapshot?: () => Promise<void>) {
    const book = await this.registry.findById(input.projectId)
    if (!book || book.workspaceRootRef !== await realpath(input.workspaceRootRef)) throw new Error("导出的书籍和本机注册记录不一致")
    const displayName = basename(book.workspaceRootRef)
    this.beginProgress("full", displayName)
    try {
      const store = await this.internal.inspectProject(book.projectId, book.workspaceRootRef, book.internalStoreRef)
      const report = this.reportProgress("full", displayName)
      const zip = await exportBookZip(book.workspaceRootRef, store, input.coverDataUrl, beforeSnapshot, report)
      const result = await this.writeExportZip(zip)
      this.finishProgress("full", displayName)
      return result
    } catch (error) {
      this.failProgress()
      throw error
    }
  }

  async exportLight(input: { projectId: string; workspaceRootRef: string; displayName?: string | undefined; coverDataUrl?: string | undefined }) {
    const book = await this.registry.findById(input.projectId)
    if (!book || book.workspaceRootRef !== await realpath(input.workspaceRootRef)) throw new Error("导出的书籍和本机注册记录不一致")
    let displayName = input.displayName?.trim()
    if (!displayName) {
      const store = await this.internal.inspectProject(book.projectId, book.workspaceRootRef, book.internalStoreRef)
      const db = openNativeDatabase(store.projectDatabaseRef)
      try {
        const row = db.prepare("SELECT name FROM projects LIMIT 1").all([])[0] as { name?: unknown } | undefined
        displayName = typeof row?.name === "string" ? row.name : basename(book.workspaceRootRef)
      } finally { db.close() }
    }
    this.beginProgress("light", displayName)
    try {
      const report = this.reportProgress("light", displayName)
      const zip = await exportLightBookZip(book.workspaceRootRef, displayName, input.coverDataUrl, report)
      const result = await this.writeExportZip(zip)
      this.finishProgress("light", displayName)
      return result
    } catch (error) {
      this.failProgress()
      throw error
    }
  }

  private async lightWorkspacePath(requested: string) {
    if (!isAbsolute(requested)) throw new Error("请选择本机书库中的新目录")
    const parent = dirname(resolve(requested))
    if (parent === resolve(requested)) throw new Error("不能恢复到磁盘根目录")
    await mkdir(parent, { recursive: true })
    const workspace = join(await realpath(parent), basename(resolve(requested)))
    const app = await realpath(this.appRoot)
    if (inside(workspace, app) || (inside(app, workspace) && !inside(join(app, "books"), workspace)) || workspace === join(app, "books")) throw new Error("工作区与内部书库不能重叠")
    try { await mkdir(workspace) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if ((await readdir(workspace)).length > 0) throw new Error("目标目录已有文件，请选择新的书籍目录，避免覆盖现有内容。")
    }
    return workspace
  }

  private async importLight(buffer: Buffer, workspaceRootRef: string) {
    const archive = await parseLightBookZip(buffer)
    const workspace = await this.lightWorkspacePath(workspaceRootRef)
    const projectId = randomUUID()
    let created = false
    try {
      await this.createProject({ projectId, displayName: archive.displayName, workspaceRootRef: workspace })
      created = true
      for (const [relative, data] of archive.files) {
        const target = join(workspace, ...relative.split("/"))
        if (!inside(workspace, target)) throw new Error(`ZIP 条目路径不可跨端使用：${relative}`)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
      }
      return { projectId, workspaceRootRef: workspace, displayName: archive.displayName,
        ...(archive.coverDataUrl === undefined ? {} : { coverDataUrl: archive.coverDataUrl }) }
    } catch (error) {
      if (created) await this.deleteRegistered({ projectId, workspaceRootRef: workspace, mode: "include_data" }).catch(() => undefined)
      await rm(workspace, { recursive: true, force: true })
      throw error
    }
  }

  async import(input: { ticket: string; workspaceRootRef: string }, now: number) {
    const upload = bookTransferPath(this.appRoot, "in", input.ticket)
    const claimed = join(dirname(upload), `claimed-${randomUUID()}.zip`)
    await rename(upload, claimed).catch(error => { if (error.code === "ENOENT") throw new Error("未找到选择的书籍包，请重新选择 ZIP"); throw error })
    try {
      const meta = await lstat(claimed)
      if (!meta.isFile() || meta.size > BOOK_ZIP_MAX_BYTES) throw new Error("书籍 ZIP 不是普通文件或超过 64 MiB")
      const buffer = await readFile(claimed)
      if (await detectBookZipKind(buffer) === "lite") return this.importLight(buffer, input.workspaceRootRef)
      const archive = await parseBookZip(buffer)
      if (await this.registry.findById(archive.projectId)) throw new Error("此书已存在于本机书架，未覆盖现有版本。请直接打开已有书籍，或在另一台设备恢复。")
      if (!isAbsolute(input.workspaceRootRef)) throw new Error("请选择本机书库中的新目录")
      const requested = resolve(input.workspaceRootRef), parent = dirname(requested)
      if (parent === requested) throw new Error("不能恢复到磁盘根目录")
      await mkdir(parent, { recursive: true })
      const workspace = join(await realpath(parent), basename(requested))
      const app = await realpath(this.appRoot), projects = join(app, "projects"), storeRoot = join(projects, archive.projectId)
      // Android's managed books live in app/books. Never use the store or its parents as a workspace.
      if (inside(workspace, app) || (inside(app, workspace) && !inside(join(app, "books"), workspace)) || workspace === join(app, "books")) throw new Error("工作区与内部书库不能重叠")
      await mkdir(projects, { recursive: true })
      if (relative(projects, await realpath(projects)) !== "") throw new Error("内部书库不能使用链接")
      const owned: string[] = []
      try {
        await exclusiveDirectory(storeRoot); owned.push(storeRoot)
        await exclusiveDirectory(workspace); owned.push(workspace)
        const store = await this.internal.prepareProject(archive.projectId, workspace)
        for (const [name, data] of archive.files) {
          const split = name.indexOf("/")
          const target = join(name.startsWith("workspace/") ? workspace : storeRoot, name.slice(split + 1))
          if (name.endsWith("/")) await mkdir(target, { recursive: true })
          else { await mkdir(dirname(target), { recursive: true }); await writeFile(target, data, { flag: "wx" }) }
        }
        const project = await restoreBookTables(store.projectDatabaseRef, archive.data, archive.projectId,
          new Set(await readdir(store.documentsRef)), storeRoot)
        // Only fully written, validated books become visible. Never upsert or reuse an existing directory.
        await this.registry.register({ projectId: archive.projectId, workspaceRootRef: workspace, internalStoreRef: storeRoot,
          createdAtMs: project.createdAtMs, lastOpenedAtMs: now })
        return { projectId: archive.projectId, workspaceRootRef: workspace, displayName: project.displayName,
          ...(archive.coverDataUrl === undefined ? {} : { coverDataUrl: archive.coverDataUrl }) }
      } catch (error) {
        for (const path of owned.reverse()) await rm(path, { recursive: true, force: true })
        throw error
      }
    } finally { await rm(claimed, { force: true }) }
  }

  async cleanExpired(now = Date.now()) {
    const dir = join(this.appRoot, "book-transfer")
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (const f of await readdir(dir, { withFileTypes: true })) {
      if (!f.isFile() || !/^(?:in|out|claimed)-[a-f\d-]{36}\.zip$/iu.test(f.name)) continue
      const path = join(dir, f.name), stat = await lstat(path).catch(() => undefined)
      if (stat && now - stat.mtimeMs > 24 * 60 * 60 * 1000) await rm(path, { force: true })
    }
  }
}
