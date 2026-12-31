import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { Readable } from "node:stream"
import { createGunzip, createGzip } from "node:zlib"
import { idSchema, storedObjectReferenceIdSchema } from "@starseafolio/contracts"
import { fixedTopLevelDirectories } from "../../core/workspace/project-manifest.js"
import { catalog, dataVersion } from "../sqlite/book-transfer-data.js"
import { openNativeDatabase, openProjectDatabase } from "../sqlite/sqlite-database.js"
import { projectMigrations } from "../sqlite/migrations/project-migrations.js"
import { bookDocumentFilename, type NodeInternalStoreAdapter } from "./node-internal-store-adapter.js"

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const schema =
  projectMigrations.at(-1) ??
  (() => {
    throw new Error("项目数据库没有迁移定义")
  })()
const workspaceDirs: readonly string[] = fixedTopLevelDirectories
const maxLine = 48 * 1024 * 1024
const maxTotal = 2 * 1024 ** 3
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
function permitted(path: string): boolean {
  if (
    path.length > 1024 ||
    /\p{Cc}/u.test(path) ||
    path.split("/").some((s) => !s || s === "." || s === ".." || /[\\:]/u.test(s))
  )
    return false
  if (path.startsWith("workspace/")) {
    const bookPath = path.slice(10)
    if (/^\.worldseed\/cover\.(?:png|jpg|jpeg|gif|webp|bmp)$/iu.test(bookPath) || bookPath === ".folio/ui-state.json")
      return true
    return (
      workspaceDirs.includes(bookPath.split("/")[0] ?? "") &&
      /\.(?:md|json|txt|png|jpg|jpeg|webp|gif|bmp|pdf)$/iu.test(bookPath)
    )
  }
  if (path.startsWith("objects/documents/"))
    return (
      /^objects\/documents\/[^/]+\.md$/u.test(path) &&
      storedObjectReferenceIdSchema.safeParse(path.slice(18, -3)).success
    )
  return (
    /^objects\/(?:prompts|external-content)\//u.test(path) ||
    /^history\.git\/(?:objects\/[a-f0-9]{2}\/[a-f0-9]{38}|refs\/heads\/worldseed-history)$/u.test(path)
  )
}
export async function replicaStamp(workspace:string,store:string) {
  const state = createHash("sha256")
  for(const file of ["project.sqlite", "project.sqlite-wal"]) {
    const s=await lstat(join(store,file),{bigint:true}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;return undefined})
    state.update([file,s?.ino,s?.size,s?.mtimeNs,s?.ctimeNs].join(":"))
  }
  for (const [root,prefix] of [[workspace,"workspace"],[join(store,"objects"),"objects"],[join(store,"history.git"),"history.git"]] as const) {
    for (const item of await inventory(root,prefix)) state.update(JSON.stringify(item))
  }
  return state.digest("hex")
}
async function inventory(root: string, prefix: string) {
  const files: Array<{ path: string; file: string; stamp: number; changed: number; size: number }> = []
  async function visit(parent: string, base: string) {
    for (const entry of (await readdir(parent, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `${base}/${entry.name}`,
        file = join(parent, entry.name)
      if (
        path === "workspace/.folio/host.json" ||
        path === "workspace/.folio/actions" ||
        path === "workspace/.folio/runs" ||
        path === "workspace/.git"
      )
        continue
      if (["history.git/config", "history.git/HEAD", "history.git/hooks", "history.git/info"].includes(path)) continue
      check(!entry.isSymbolicLink(), "书籍目录中不能包含链接")
      if (entry.isDirectory()) {
        await visit(file, path)
        continue
      }
      check(entry.isFile() && permitted(path), `不支持的书籍文件：${path}`)
      const info = await lstat(file)
      check(info.size <= 32 * 1024 ** 2, `单项文件超过 32 MiB：${path}`)
      files.push({ path, file, stamp: info.mtimeMs, changed: info.ctimeMs, size: info.size })
    }
  }
  check(relative(root, await realpath(root)) === "", "不能迁移链接目录")
  await visit(root, prefix)
  return files
}

/** Stream logical rows, not an executable client-supplied SQLite database. Keep the WAL read snapshot open through the last inventory check. */
export function accountRecords(workspace: string, store: string, projectId: string, portable = false) {
  idSchema.parse(projectId)
  async function* records() {
    const db = openNativeDatabase(join(store, "project.sqlite"), true)
    const scan = async () => [
      ...(await inventory(workspace, "workspace")),
      ...(await inventory(join(store, "objects"), "objects")),
      ...(await inventory(join(store, "history.git"), "history.git")),
    ]
    try {
      const version = dataVersion(db)
      db.prepare("BEGIN").run([])
      const migration = db
        .prepare("SELECT version,digest FROM schema_migrations ORDER BY version DESC LIMIT 1")
        .all([])[0] as { version: number; digest: string }
      check(
        migration.version === schema.version && migration.digest === schema.digest,
        "请先用当前版本在本地打开这本书以升级数据库",
      )
      const files = await scan()
      const initial = JSON.stringify(files)
      if (portable) files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      yield JSON.stringify(["book", projectId, schema.version, schema.digest]) + "\n"
      for (const item of files) {
        const data = await readFile(item.file)
        yield JSON.stringify(["file", item.path, sha(data), data.toString("base64")]) + "\n"
      }
      for (const { name, columns } of catalog(db)) {
        check(/^[a-z_0-9]+$/u.test(name), "数据表名称异常")
        yield JSON.stringify(["table", name, columns]) + "\n"
        let count = 0
        for (const row of db.prepare(`SELECT * FROM "${name}"`).iterate([]) as Iterable<Record<string, unknown>>) {
          if (portable) {
            if (name === "project_manifests") row.digest = "portable"
            if (name === "project_manifests" || name === "projects") row.updated_at = 0
            if (typeof row.content_ref === "string" && !row.content_ref.startsWith("digest:")) {
              row.content_ref = `projects/${projectId}/objects/documents/${bookDocumentFilename(row.content_ref,projectId)}`
            }
          }
          yield JSON.stringify(["row", ...columns.map((c) => row[c])]) + "\n"
          count++
        }
        yield JSON.stringify(["count", count]) + "\n"
      }
      db.prepare("COMMIT").run([])
      check(
        version === dataVersion(db) && initial === JSON.stringify(await scan()),
        "迁移期间书籍发生变动，请保存后重试",
      )
      yield JSON.stringify(["end", files.length]) + "\n"
    } finally {
      db.close()
    }
  }
  return records()
}
export function streamAccountBook(workspace: string, store: string, projectId: string) {
  return Readable.from(accountRecords(workspace, store, projectId)).compose(createGzip({ level: 3 }))
}

async function* lines(archive: string | AsyncIterable<Buffer>) {
  let total = 0,
    line = ""
  const stream = (typeof archive === "string" ? createReadStream(archive).compose(createGunzip()) : Readable.from(archive,{objectMode:false})).setEncoding("utf8")
  for await (const part of stream) {
    total += Buffer.byteLength(part as string)
    check(total <= maxTotal, "整书解压超过限制")
    line += part as string
    let index: number
    while ((index = line.indexOf("\n")) !== -1) {
      check(index < maxLine, "迁移记录过大")
      const record: unknown = JSON.parse(line.slice(0, index))
      check(Array.isArray(record), "无效的迁移记录")
      yield record as unknown[]
      line = line.slice(index + 1)
    }
    check(line.length < maxLine, "迁移记录过大")
  }
  check(!line, "迁移文件截断")
}

export async function restoreAccountBook(
  archive: string | AsyncIterable<Buffer>,
  workspace: string,
  projectId: string,
  internal: NodeInternalStoreAdapter,
  destinationDocuments?: string,
) {
  idSchema.parse(projectId)
  const store = await internal.prepareProject(projectId, workspace)
  const created = await openProjectDatabase(store.projectDatabaseRef)
  await created.destroy()
  const db = openNativeDatabase(store.projectDatabaseRef)
  const spec = catalog(db)
  const files = new Map<string, string>()
  const counts: Record<string, number> = {}
  let header = false,
    finished = false,
    index = 0,
    count = 0
  let insert: ReturnType<typeof db.prepare> | undefined
  try {
    db.prepare("BEGIN").run([])
    db.prepare("PRAGMA defer_foreign_keys=ON").run([])
    for await (const [kind, ...values] of lines(archive)) {
      check(!finished, "书籍包结束后存在额外数据")
      const [a, b, c] = values
      if (!header) {
        check(
          kind === "book" && a === projectId && b === schema.version && c === schema.digest,
          "项目或数据库版本不一致",
        )
        header = true
      } else if (kind === "file") {
        check(
          !index &&
            !insert &&
            typeof a === "string" &&
            permitted(a) &&
            !files.has(a) &&
            files.size < 50000 &&
            typeof c === "string",
          "无效、重复或过多的书籍对象",
        )
        const data = Buffer.from(c, "base64")
        check(sha(data) === b, "书籍文件摘要不一致")
        const file = a.startsWith("workspace/") ? join(workspace, a.slice(10)) : join(store.internalStoreRef, a)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, data, { flag: "wx", mode: 0o600 })
        files.set(a, b)
      } else if (kind === "table") {
        const table = spec[index]
        check(
          !insert && table && table.name === a && JSON.stringify(table.columns) === JSON.stringify(b),
          "数据库结构不一致",
        )
        insert = db.prepare(
          `INSERT INTO "${table.name}" (${table.columns.map((col) => `"${col}"`).join(",")}) VALUES (${table.columns.map(() => "?").join(",")})`,
        )
        count = 0
      } else if (kind === "row") {
        const table = spec[index]
        check(insert && table && values.length === table.columns.length, "书籍表行不完整")
        insert.run(
          values.map((value, i) => {
            const col = table.columns[i]
            check(
              value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value)),
              "无效数据类型",
            )
            if (col === "project_id" || (table.name === "projects" && col === "id"))
              check(value === projectId, "记录不属于本书")
            if (
              col === "content_ref" &&
              typeof value === "string" &&
              !(table.name === "context_segments" && /^digest:[a-f\d]+$/iu.test(value))
            ) {
              const file = bookDocumentFilename(value, projectId)
              check(files.has(`objects/documents/${file}`), "缺少正文或证据对象")
              return join(destinationDocuments ?? store.documentsRef, file)
            }
            if (col === "git_commit_oid" && typeof value === "string")
              check(files.has(`history.git/objects/${value.slice(0, 2)}/${value.slice(2)}`), "缺少历史提交")
            return value
          }),
        )
        count++
      } else if (kind === "count") {
        check(insert && count === a, "数据表记录数量不符")
        const table = spec[index++]
        check(table, "无效的数据表序号")
        counts[table.name] = count
        insert = undefined
      } else {
        check(kind === "end" && index === spec.length && !insert && a === files.size, "迁移清单不完整")
        finished = true
      }
    }
    check(finished && counts.projects === 1 && counts.project_manifests === 1, "缺少项目清单或结束标记")
    db.prepare(
      "INSERT INTO retrieval_fts(projection_id, project_id, scope_id, visibility, semantic_text) SELECT id,project_id,scope_id,visibility,semantic_text FROM retrieval_projections",
    ).run([])
    check(!db.prepare("PRAGMA foreign_key_check").all([]).length, "项目外键校验失败")
    db.prepare("COMMIT").run([])
    const project = db.prepare("SELECT name,created_at FROM projects").all([])[0] as {
      name: string
      created_at: number
    }
    return { store, files, counts, project }
  } finally {
    db.close()
  }
}
