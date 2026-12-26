import { randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it } from "vitest"
import { unzipSync } from "fflate"
import { PROTOCOL_VERSION } from "@starseafolio/contracts"
import { BackendContainer, BackendFacade } from "../src/index.js"
import { openProjectDatabase } from "../src/infrastructure/sqlite/sqlite-database.js"
import { SqliteSynopsisConversationRepository } from "../src/infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { IsomorphicGitHistoryAdapter } from "../src/infrastructure/history-git/isomorphic-git-history-adapter.js"
import { openChapterHarness, seedCommittedChapter } from "./helpers/chapter-coordination-harness.js"

const roots: string[] = []
const promptPackageRoot = fileURLToPath(new URL("../../packages/prompt-contracts/", import.meta.url))
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function rpc<T>(facade: BackendFacade, method: string, payload: Record<string, unknown>): Promise<T> {
  const result = await facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method, payload })
  if (!result.ok) throw new Error(`${method}: ${result.error.message}`)
  return result.data as T
}

it("moves a published chapter, editable draft, character, and discussion receipts between independent libraries", async () => {
  const oldRuntime = process.env.WORLDSEED_RUNTIME, oldDriver = process.env.WORLDSEED_SQLITE_DRIVER
  process.env.WORLDSEED_RUNTIME = "android"; process.env.WORLDSEED_SQLITE_DRIVER = "node"
  const harness = await openChapterHarness("迁移的书")
  const source = { ...harness, facade: new BackendFacade(harness.container, { localManualDrafts: true, automaticEvolutionEnabled: false }) }
  roots.push(source.root)
  const computer = await mkdtemp(join(tmpdir(), "starsea-desktop-transfer-"))
  roots.push(computer)
  const app = join(computer, "data"), workspace = join(computer, "books", "restored")
  const target = { projectId: source.projectId, workspaceRootRef: workspace }
  const transfer = join(computer, "from-phone.zip")
  const receipt = JSON.stringify({ status: "file_read", path: "设定集/人物/主角.json", content: "姓名：林烬" })
  const toolRun = { runId: randomUUID(), name: "read_file", action: "invoke" as const, status: "completed" as const, resultSummary: receipt }
  const draft = "手稿第一段。\n\n手稿最后一行。"
  const scope = { projectId: source.projectId, workspaceRootRef: source.workspaceRootRef }
  const coverDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII="
  let chapter: Awaited<ReturnType<typeof seedCommittedChapter>>, task: string, sessionId: string, person: string
  try {
    chapter = await seedCommittedChapter(source)
    person = await readFile(join(source.workspaceRootRef, "设定集/人物/主角.json"), "utf8")
    const version = await rpc<{ revisionTaskId: string }>(source.facade, "chapter.draft.start", {
      ...scope, chapterSequence: 2, source: "manual", heading: "第二章 归来", body: draft,
    })
    task = version.revisionTaskId
    const db = await openProjectDatabase(source.container.getCurrentRuntime()!.internalStore.projectDatabaseRef)
    try {
      const repo = new SqliteSynopsisConversationRepository(db)
      sessionId = (await repo.findBySequence(source.projectId, 1))!.sessionId
      await repo.appendMessage({ projectId: source.projectId, sessionId, messageId: randomUUID(), role: "assistant",
        content: "下章让林烬回到站台。", reasoningContent: "审核留档", toolRuns: [toolRun], createdAtMs: Date.now() })
      await repo.appendDiscussContextMessages({ projectId: source.projectId, sessionId, createdAtMs: Date.now(),
        messages: [{ role: "user", kind: "phase_request", content: receipt }] })
    } finally { await db.destroy() }
    // Export immediately, while the multi-file history commit is still being written.
    const historySave = source.container.getCurrentRuntime()!.saveManualHistory({ operationId: randomUUID(), name: "手机存档", createdAtMs: Date.now() })
    const [{ ticket }] = await Promise.all([rpc<{ ticket: string }>(source.facade, "project.exportZip", { ...scope, coverDataUrl }), historySave])
    await copyFile(join(source.applicationDataRoot, "book-transfer", `out-${ticket}.zip`), transfer)
  } finally {
    await source.facade.close()
    if (oldRuntime === undefined) delete process.env.WORLDSEED_RUNTIME; else process.env.WORLDSEED_RUNTIME = oldRuntime
    if (oldDriver === undefined) delete process.env.WORLDSEED_SQLITE_DRIVER; else process.env.WORLDSEED_SQLITE_DRIVER = oldDriver
  }
  await rename(source.workspaceRootRef, join(source.root, "workspace-offline"))
  await rename(source.applicationDataRoot, join(source.root, "data-offline"))
  const open = async () => new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot }))
  let desktop = await open()
  const upload = async (path = workspace) => {
    const ticket = randomUUID()
    await mkdir(join(app, "book-transfer"), { recursive: true })
    await copyFile(transfer, join(app, "book-transfer", `in-${ticket}.zip`))
    return rpc(desktop, "project.importZip", { workspaceRootRef: path, ticket })
  }
  try {
    expect(await rpc(desktop, "project.list", {})).toEqual({ projects: [] })
    await expect(upload()).resolves.toMatchObject({ ...target, displayName: "迁移的书", coverDataUrl })
    await expect(upload(join(computer, "books", "duplicate"))).rejects.toThrow(/已存在/)
    expect((await rpc<{ projects: unknown[] }>(desktop, "project.list", {})).projects).toMatchObject([target])
    await desktop.close(); desktop = await open()
    await rpc(desktop, "project.open", target)
    expect(await readFile(join(workspace, "设定集/人物/主角.json"), "utf8")).toBe(person)
    expect(await rpc(desktop, "chapter.read", { ...target, chapterId: chapter.chapterId })).toMatchObject({ body: chapter.body })
    expect(await rpc(desktop, "chapter.readRevision", { ...target, revisionTaskId: task })).toMatchObject({ proposedBody: draft, isInitialPublication: true })
    const conversation = await rpc<{ messages: unknown[] }>(desktop, "synopsis.conversation.list", target)
    expect(conversation.messages).toContainEqual(expect.objectContaining({ sessionId, content: "下章让林烬回到站台。", reasoningContent: "审核留档", toolRuns: [toolRun] }))
    const db = await openProjectDatabase(join(app, "projects", target.projectId, "project.sqlite"))
    try {
      expect((await new SqliteSynopsisConversationRepository(db).listDiscussContextMessages(sessionId)).map(m => m.content)).toContain(receipt)
      const history = await db.selectFrom("history_entries").select(["status", "git_commit_oid"]).where("name", "=", "手机存档").executeTakeFirstOrThrow()
      expect(history.status).toBe("ready")
      const snapshot = await new IsomorphicGitHistoryAdapter(join(app, "projects", target.projectId, "history.git")).readSnapshot(history.git_commit_oid!)
      expect(snapshot.manifest.projectId).toBe(target.projectId)
    } finally { await db.destroy() }
    await rpc(desktop, "chapter.revision.draftVersion.append", { ...target, revisionTaskId: task, source: "manual", heading: "第二章 归来", body: draft + "\n电脑续写。" })
    await desktop.close(); desktop = await open()
    const { versions } = await rpc<{ versions: { body: string }[] }>(desktop, "chapter.revision.draftVersion.list", { ...target, revisionTaskId: task })
    expect(versions.map(v => v.body)).toEqual([draft, draft + "\n电脑续写。"])
    expect(await rpc(desktop, "chapter.list", target)).toHaveLength(1)
  } finally { await desktop.close() }
}, 120_000)

it("exports a lightweight workspace-only ZIP and imports it as a fresh book without graph data", async () => {
  const oldRuntime = process.env.WORLDSEED_RUNTIME, oldDriver = process.env.WORLDSEED_SQLITE_DRIVER
  process.env.WORLDSEED_RUNTIME = "android"; process.env.WORLDSEED_SQLITE_DRIVER = "node"
  const harness = await openChapterHarness("轻量迁移的书")
  const source = { ...harness, facade: new BackendFacade(harness.container, { localManualDrafts: true, automaticEvolutionEnabled: false }) }
  roots.push(source.root)
  const computer = await mkdtemp(join(tmpdir(), "starsea-light-transfer-")); roots.push(computer)
  const app = join(computer, "data"), transfer = join(computer, "light.zip")
  const scope = { projectId: source.projectId, workspaceRootRef: source.workspaceRootRef }
  const coverDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII="
  let person: string, bytes: number
  try {
    await seedCommittedChapter(source)
    person = await readFile(join(source.workspaceRootRef, "设定集/人物/主角.json"), "utf8")
    const exported = await rpc<{ ticket: string; bytes: number }>(source.facade, "project.exportLightZip", { ...scope, displayName: "轻量迁移的书", coverDataUrl })
    bytes = exported.bytes
    const archive = await readFile(join(source.applicationDataRoot, "book-transfer", `out-${exported.ticket}.zip`))
    expect(archive.length).toBe(bytes)
    const names = Object.keys(unzipSync(archive))
    expect(names).toContain("starsea-book-lite.json")
    expect(names).not.toContain("starsea-book.json")
    expect(names).not.toContain("project/tables.json")
    expect(names.some(name => name.includes("/章节正文/"))).toBe(true)
    expect(names.some(name => name.startsWith("workspace/.folio/"))).toBe(false)
    await writeFile(transfer, archive)
  } finally {
    await source.facade.close()
    if (oldRuntime === undefined) delete process.env.WORLDSEED_RUNTIME; else process.env.WORLDSEED_RUNTIME = oldRuntime
    if (oldDriver === undefined) delete process.env.WORLDSEED_SQLITE_DRIVER; else process.env.WORLDSEED_SQLITE_DRIVER = oldDriver
  }
  const open = async () => new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot }))
  let desktop = await open()
  const upload = async (path: string) => {
    const ticket = randomUUID()
    await mkdir(join(app, "book-transfer"), { recursive: true })
    await copyFile(transfer, join(app, "book-transfer", `in-${ticket}.zip`))
    return rpc<{ projectId: string; displayName: string; workspaceRootRef: string; coverDataUrl?: string }>(desktop, "project.importZip", { workspaceRootRef: path, ticket })
  }
  try {
    const first = await upload(join(computer, "books", "light-1"))
    expect(first).toMatchObject({ displayName: "轻量迁移的书", coverDataUrl, workspaceRootRef: join(computer, "books", "light-1") })
    expect(first.projectId).not.toBe(source.projectId)
    expect(await readFile(join(first.workspaceRootRef, "设定集/人物/主角.json"), "utf8")).toBe(person)
    expect(await rpc(desktop, "chapter.list", { projectId: first.projectId, workspaceRootRef: first.workspaceRootRef })).toEqual([])
    expect(await rpc<{ messages: unknown[] }>(desktop, "synopsis.conversation.list", { projectId: first.projectId, workspaceRootRef: first.workspaceRootRef })).toMatchObject({ messages: [] })
    expect(bytes).toBeLessThan(1024 * 1024)
    const second = await upload(join(computer, "books", "light-2"))
    expect(second.projectId).not.toBe(first.projectId)
    await desktop.close(); desktop = await open()
    await rpc(desktop, "project.open", { projectId: first.projectId, workspaceRootRef: first.workspaceRootRef })
    expect(await readFile(join(first.workspaceRootRef, "设定集/人物/主角.json"), "utf8")).toBe(person)
  } finally { await desktop.close() }
}, 120_000)

it("rejects a damaged upload without registering an empty book or replacing existing files", async () => {
  const root = await mkdtemp(join(tmpdir(), "starsea-invalid-archive-")); roots.push(root)
  const app = join(root, "app"), target = join(root, "books", "existing")
  const facade = new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot }))
  try {
    const ticket = randomUUID()
    await mkdir(join(app, "book-transfer"), { recursive: true }); await mkdir(target, { recursive: true })
    await writeFile(join(target, "keep.txt"), "keep")
    await writeFile(join(app, "book-transfer", `in-${ticket}.zip`), "not a zip")
    await expect(rpc(facade, "project.importZip", { ticket, workspaceRootRef: target })).rejects.toThrow(/ZIP|书籍包/)
    expect(await rpc(facade, "project.list", {})).toEqual({ projects: [] })
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("keep")
  } finally { await facade.close() }
})
