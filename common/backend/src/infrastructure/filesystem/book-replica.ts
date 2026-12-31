import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile, rename, realpath, rm, stat, statfs } from "node:fs/promises"
import { join, dirname, relative, resolve } from "node:path"
import { gzipSync, gunzipSync } from "node:zlib"
import type { Kysely } from "kysely"
import type { RegistryDatabase, RegisteredProjectRow } from "../sqlite/database-types.js"
import { accountRecords, restoreAccountBook, replicaStamp } from "./account-book.js"
import { NodeInternalStoreAdapter } from "./node-internal-store-adapter.js"
import { fixedWorkspaceEntries } from "../../core/workspace/project-manifest.js"
import { IsomorphicGitHistoryAdapter } from "../history-git/isomorphic-git-history-adapter.js"
import { digest } from "../../core/index.js"
import { openNativeDatabase } from "../sqlite/sqlite-database.js"
import { catalog } from "../sqlite/book-transfer-data.js"

type DB = Kysely<RegistryDatabase>
type Block = { hash: string; size: number }
type Head = { revision: string; blocks: Block[] }
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const valid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/u.test(x)
const safeId = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{1,120}$/u.test(x)
const limit = 1024 * 1024
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
async function atomic(path: string, content: string | Buffer) {
  const tmp = path + "." + randomUUID()
  await writeFile(tmp, content, { flag: "wx", mode: 0o600 })
  await rename(tmp, path)
}
// Block identity never depends on the operating system's gzip implementation.
function validateBlock(bytes: Buffer, id: string) {
  check(valid(id) && hash(gunzipSync(bytes, { maxOutputLength: limit })) === id, "内容块摘要不匹配")
}
async function block(dir: string, id: string) {
  check(valid(id), "无效内容块")
  const bytes = await readFile(join(dir, id))
  validateBlock(bytes, id)
  return bytes
}
const cache = new Map<string, { stamp: string; head: Head }>()
async function snapshot(row: RegisteredProjectRow, dir: string): Promise<Head> {
  const key = JSON.stringify([dir, row.internal_store_ref, row.workspace_root_ref])
  const stamp = await replicaStamp(row.workspace_root_ref, row.internal_store_ref)
  const previous = cache.get(key)
  if (previous?.stamp === stamp && previous.head.blocks.every((b) => existsSync(join(dir, b.hash))))
    return previous.head
  const blocks: Block[] = []
  let chunks: Buffer[] = [],
    length = 0
  async function flush() {
    if (!length) return
    const raw = Buffer.concat(chunks)
    const key = hash(raw)
    const path = join(dir, key)
    let size: number
    if (!existsSync(path)) {
      const space = await statfs(dir)
      check(space.bavail * space.bsize > 257 * 1024 ** 2, "分块缓存空间不足，未覆盖原书")
      const bytes = gzipSync(raw, { level: 3 })
      await atomic(path, bytes)
      size = bytes.length
    } else size = (await stat(path)).size
    blocks.push({ hash: key, size })
    chunks = []
    length = 0
  }
  for await (const line of accountRecords(row.workspace_root_ref, row.internal_store_ref, row.project_id, true)) {
    const data = Buffer.from(line)
    if (line.startsWith('["table",') || length + data.length > limit) await flush()
    for (let offset = 0; offset < data.length; offset += limit) {
      const part = data.subarray(offset, offset + limit)
      chunks.push(part)
      length += part.length
      if (length >= limit) await flush()
    }
  }
  await flush()
  const head = { revision: hash(JSON.stringify(blocks.map((b) => b.hash))), blocks }
  if (cache.size > 128) cache.clear()
  cache.set(key, { stamp, head })
  return head
}
function assemble(dir: string, head: Head) {
  check(
    Array.isArray(head.blocks) &&
      head.blocks.length > 0 &&
      head.blocks.length <= 10000 &&
      hash(JSON.stringify(head.blocks.map((b) => b.hash))) === head.revision,
    "版本清单无效",
  )
  async function* bytes() {
    let total = 0
    for (const b of head.blocks) {
      const raw = gunzipSync(await block(dir, b.hash), { maxOutputLength: limit })
      total += raw.length
      check(total <= 2 * 1024 ** 3, "书籍过大")
      yield raw
    }
  }
  return bytes()
}
// Recreate history commits with their original parentage. Never edit author text by string substitution.
async function rekey(store: string, from: string, to: string) {
  const db = openNativeDatabase(join(store, "project.sqlite"))
  try {
    const git = new IsomorphicGitHistoryAdapter(join(store, "history.git"))
    const rewritten = new Map<string, string>()
    const entries = db
      .prepare("SELECT git_commit_oid FROM history_entries WHERE git_commit_oid IS NOT NULL ORDER BY created_at,id")
      .all([]) as { git_commit_oid: string }[]
    const pending = new Set(entries.map((e) => e.git_commit_oid))
    while (pending.size) {
      const before = pending.size
      for (const oid of pending) {
        const s = await git.readSnapshot(oid)
        const parent = s.parentCommitOids[0]
        if (parent && pending.has(parent)) continue
        check(s.manifest.projectId === from, "历史项目身份不匹配")
        const { digest: oldDigest, ...rest } = s.manifest
        check(oldDigest.length > 0, "历史摘要缺失")
        const content = {
          ...rest,
          projectId: to,
          ...(rest.canonicalChapters
            ? {
                canonicalChapters: rest.canonicalChapters.map((item) => ({
                  ...item,
                  contentRef: item.contentRef.replaceAll(from, to),
                })),
              }
            : {}),
        }
        const manifest = { ...content, digest: digest(content) }
        const parentCommitOid = parent ? rewritten.get(parent) : undefined
        const next = await git.writeSnapshot({
          manifest,
          files: s.files,
          ...(parentCommitOid ? { parentCommitOid } : {}),
        })
        db.prepare("UPDATE history_entries SET git_commit_oid=?,manifest_digest=? WHERE git_commit_oid=?").run([
          next,
          manifest.digest,
          oid,
        ])
        rewritten.set(oid, next)
        pending.delete(oid)
      }
      check(before !== pending.size, "历史分支无法重建")
    }
    db.prepare("BEGIN").run([])
    db.prepare("PRAGMA defer_foreign_keys=ON").run([])
    for (const { name, columns } of catalog(db)) {
      if (columns.includes("project_id"))
        db.prepare(`UPDATE "${name}" SET project_id=? WHERE project_id=?`).run([to, from])
      if (columns.includes("content_ref"))
        db.prepare(`UPDATE "${name}" SET content_ref=replace(content_ref,?,?) WHERE content_ref IS NOT NULL`).run([
          from,
          to,
        ])
    }
    db.prepare("UPDATE projects SET id=?,name=name || ? WHERE id=?").run([to, "（本地分支）", from])
    db.prepare("UPDATE retrieval_fts SET project_id=? WHERE project_id=?").run([to, from])
    check(!db.prepare("pragma foreign_key_check").all([]).length, "分支引用不完整")
    db.prepare("COMMIT").run([])
  } finally {
    db.close()
  }
}
type Swap = { id: string; original: boolean; items: { target: string; stage: string; backup: string }[] }
export async function recoverReplica(app: string, db: DB) {
  const path = join(app, "replica-swap.json")
  if (!existsSync(path)) return
  const swap = JSON.parse(await readFile(path, "utf8")) as Swap
  const row = await db
    .selectFrom("registered_projects")
    .selectAll()
    .where("project_id", "=", swap.id)
    .executeTakeFirst()
  if (swap.original || !row)
    for (const { target, backup, stage } of swap.items.slice().reverse()) {
      if (!existsSync(stage) && existsSync(target) && (!swap.original || existsSync(backup)))
        await rename(target, stage)
      if (existsSync(backup) && !existsSync(target)) await rename(backup, target)
    }
  await rm(path)
}
export async function handleReplica(
  app: string,
  db: DB,
  raw: unknown,
  server: boolean,
  close: (id: string) => Promise<void>,
) {
  const {
    account,
    root,
    request: q,
  } = raw as {
    account: string
    root: string
    request: {
      op: string
      id: string
      hash: string
      data: string
      expected: string | null
      head: Head
      keys: string[]
      source: string
    }
  }
  check(/^[a-f0-9]{16}$/u.test(account) && typeof root === "string" && root.length > 0, "无效账号目录")
  const dir = join(app, "replica-v3", account)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (q.op === "missing") {
    check(Array.isArray(q.keys) && q.keys.length <= 10000 && q.keys.every(valid), "无效分块清单")
    return { keys: q.keys.filter((k) => !existsSync(join(dir, k))) }
  }
  if (q.op === "get") return { data: (await block(dir, q.hash)).toString("base64") }
  if (q.op === "put") {
    const bytes = Buffer.from(q.data, "base64")
    check(bytes.length <= limit + 4096, "传输校验失败")
    validateBlock(bytes, q.hash)
    const available = await statfs(dir)
    check(available.bavail * available.bsize > bytes.length + 256 * 1024 ** 2, "分块缓存空间不足，未覆盖原书")
    await atomic(join(dir, q.hash), bytes)
    return { size: bytes.length }
  }
  const registered = await db.selectFrom("registered_projects").selectAll().execute()
  const rows = registered.filter((r) => !server || relative(root, dirname(r.workspace_root_ref)) === "")
  if (q.op === "list") return { books: rows.map((r) => r.project_id) }
  check(safeId(q.id), "无效书籍编号")
  const id = q.id
  const row = rows.find((r) => r.project_id === id)
  check(row || !registered.some((r) => r.project_id === id), "书籍属于其他账号")
  if (q.op === "head") return row ? await snapshot(row, dir) : null
  check(q.op === "install" || q.op === "archive" || (!server && q.op === "fork"), "不支持的同步操作")
  if (row) await close(id)
  const verify = async () => {
    const current = row ? (await snapshot(row, dir)).revision : null
    check(current === q.expected, "书籍版本已变动，请重新同步")
  }
  await verify()
  if (q.op === "archive") {
    check(row, "书籍不存在")
    await atomic(join(dir, `deleted-${id}.json`), JSON.stringify({ row, revision: q.expected }))
    await db.deleteFrom("registered_projects").where("project_id", "=", id).executeTakeFirstOrThrow()
    return { archived: true }
  }
  const fork = q.op === "fork"
  const src = fork ? q.source : id
  check(safeId(src) && (!fork || (!row && src !== id)), "分支编号无效")
  if (!row) await mkdir(root, { recursive: true })
  const work = row?.workspace_root_ref ?? join(await realpath(root), id)
  const store = join(await realpath(app), "projects", id)
  if (!row) check(!existsSync(work) && !existsSync(store), "目标目录已有数据，未覆盖")
  if (row)
    check(
      relative(row.internal_store_ref, store) === "" && relative(await realpath(work), resolve(work)) === "",
      "原书路径发生变化",
    )
  const tag = randomUUID()
  const staging = join(dir, tag)
  const stageWork = join(dirname(work), `.replica-${tag}`)
  const archive = assemble(dir, q.head)
  const space = await statfs(dir)
  const estimate = q.head.blocks.reduce((n, b) => {
    check(Number.isSafeInteger(b.size) && b.size > 0 && b.size <= limit + 4096, "无效块大小")
    return n + b.size
  }, 0) * 4 + 256 * 1024 ** 2
  check(space.bavail * space.bsize > estimate, "可用磁盘空间不足，已保留原书，请腾出空间再同步")
  await mkdir(staging)
  await mkdir(stageWork, { mode: 0o700 })
  await mkdir(dirname(store), { recursive: true })
  try {
    const restored = await restoreAccountBook(
      archive,
      stageWork,
      src,
      new NodeInternalStoreAdapter(staging),
      join(app, "projects", src, "objects", "documents"),
    )
    for (const entry of fixedWorkspaceEntries)
      if (entry.entryKind === "directory") await mkdir(join(stageWork, entry.relativePath), { recursive: true })
    const stageStore = restored.store.internalStoreRef
    if (fork) await rekey(stageStore, src, id)
    const next = {
      project_id: id,
      workspace_root_ref: work,
      internal_store_ref: store,
      created_at: restored.project.created_at,
      last_opened_at: Date.now(),
    }
    const result = await snapshot({ ...next, workspace_root_ref: stageWork, internal_store_ref: stageStore }, dir)
    if (!fork) check(result.revision === q.head.revision, "落盘后版本不一致，保留原书")
    await verify()
    // Retain immutable manifests for recovery. Unchanged blocks are shared between revisions.
    const manifestDir = join(dir, "versions", id)
    await mkdir(manifestDir, {recursive:true,mode:0o700})
    if (row) {
      const before = await snapshot(row, dir)
      check(before.revision === q.expected, "切换前书籍已变动")
      const previousManifest = join(manifestDir, before.revision + ".json")
      if (!existsSync(previousManifest)) await atomic(previousManifest, JSON.stringify(before))
    }
    await atomic(join(manifestDir, result.revision + ".json"), JSON.stringify({ ...result, parentRevision: q.expected, ...(fork ? {forkedFrom:src,sourceRevision:q.head.revision} : {}) }))
    const swap: Swap = {
      id,
      original: !!row,
      items: [
        { target: work, stage: stageWork, backup: join(dirname(work), `.before-${tag}`) },
        { target: store, stage: stageStore, backup: join(dirname(store), `.before-${tag}`) },
      ],
    }
    const journal = join(app, "replica-swap.json")
    check(!existsSync(journal), "存在未完成的书籍恢复，请重启")
    await atomic(journal, JSON.stringify(swap))
    try {
      for (const item of swap.items) {
        if (row) await rename(item.target, item.backup)
        await rename(item.stage, item.target)
      }
      if (!row) await db.insertInto("registered_projects").values(next).executeTakeFirstOrThrow()
      await rm(journal)
    } catch (error) {
      await recoverReplica(app, db)
      throw error
    }
    return result
  } finally {
    if (!existsSync(join(app, "replica-swap.json"))) {
      await rm(staging, { recursive: true, force: true })
      await rm(stageWork, { recursive: true, force: true })
    }
  }
}
