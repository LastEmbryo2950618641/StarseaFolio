import { join } from "node:path"
import type { SqliteDatabase } from "kysely"
import { bookDocumentFilename } from "../filesystem/node-internal-store-adapter.js"
import { projectMigrations } from "./migrations/project-migrations.js"
import { openNativeDatabase, openProjectDatabase } from "./sqlite-database.js"

const MIN_ARCHIVE_SCHEMA = 59
type Snapshot = { version: number; schemaDigest: string; tables: Record<string, unknown[][]> }
const rows = (db: SqliteDatabase, query: string, args: readonly unknown[] = []) => db.prepare(query).all(args) as Record<string, unknown>[]
function catalog(db: SqliteDatabase) {
  // Only local, trusted schema names enter SQL. Skip FTS shadow tables and migration metadata.
  const names = rows(db, "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name")
  return names.map(({ name }) => ({ name: String(name), columns: rows(db, "SELECT name FROM pragma_table_info(?) ORDER BY cid", [name]).map(c => String(c.name)) }))
}
export function dataVersion(db: SqliteDatabase): unknown { return rows(db, "PRAGMA data_version")[0]?.data_version }
export function readBookTables(db: SqliteDatabase): Buffer {
  const tables: Snapshot["tables"] = Object.create(null)
  db.prepare("BEGIN").run([])
  try {
    const applied = rows(db, "SELECT version,digest FROM schema_migrations ORDER BY version DESC LIMIT 1")[0]
    const migration = typeof applied?.version === "number" ? projectMigrations[applied.version - 1] : undefined
    if (!migration || migration.version < MIN_ARCHIVE_SCHEMA || migration.digest !== applied?.digest) throw new Error("请先在当前版本打开一次书籍再导出")
    for (const { name, columns } of catalog(db)) {
      tables[name] = rows(db, `SELECT * FROM "${name}"`).map(row => columns.map(c => row[c]))
    }
    db.prepare("COMMIT").run([])
    return Buffer.from(JSON.stringify({ version: migration.version, schemaDigest: migration.digest, tables }))
  } catch (error) { try { db.prepare("ROLLBACK").run([]) } catch { /* already committed */ } throw error }
}

export async function restoreBookTables(path: string, data: Buffer, projectId: string, documents: Set<string>, storeRoot: string) {
  const snapshot = JSON.parse(data.toString("utf8")) as Snapshot
  const migration = projectMigrations[snapshot?.version - 1]
  if (migration === undefined || !Number.isSafeInteger(snapshot.version) || snapshot.version < MIN_ARCHIVE_SCHEMA || snapshot.schemaDigest !== migration.digest) throw new Error("书籍包的数据库版本不受支持，请使用相同或更新的客户端")
  const schema = await openProjectDatabase(path, snapshot.version)
  await schema.destroy()
  const db = openNativeDatabase(path)
  try {
    const spec = catalog(db)
    if (!snapshot.tables || Object.keys(snapshot.tables).length !== spec.length) throw new Error("书籍包数据表不完整")
    db.prepare("BEGIN").run([]); db.prepare("PRAGMA defer_foreign_keys = ON").run([])
    for (const { name, columns } of spec) {
      const records = snapshot.tables[name]
      if (!Array.isArray(records)) throw new Error(`书籍包缺少数据表：${name}`)
      const statement = db.prepare(`INSERT INTO "${name}" (${columns.map(c => `"${c}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
      for (const row of records) {
        if (!Array.isArray(row) || row.length !== columns.length) throw new Error(`书籍包数据行无效：${name}`)
        statement.run(row.map((value, i) => {
          const col = columns[i]!
          if ((col === "project_id" || (name === "projects" && col === "id")) && value !== projectId) throw new Error("书籍包包含不属于本书的记录")
          if (value !== null && typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))) throw new Error("书籍包字段类型无效")
          if (col === "content_ref" && typeof value === "string" && !(name === "context_segments" && /^digest:[a-f\d]+$/iu.test(value))) {
            const file = bookDocumentFilename(value, projectId)
            if (!documents.has(file)) throw new Error(`书籍包缺少正文或证据对象：${file}`)
            return join(storeRoot, "objects", "documents", file)
          }
          return value
        }))
      }
    }
    const [project] = rows(db, "SELECT name, created_at FROM projects JOIN project_manifests ON projects.id=project_manifests.project_id WHERE id=?", [projectId])
    if (!project || typeof project.name !== "string" || !project.name.trim() || typeof project.created_at !== "number") throw new Error("书籍包没有有效的作品信息")
    db.prepare("INSERT INTO retrieval_fts(projection_id, project_id, scope_id, visibility, semantic_text) SELECT id, project_id, scope_id, visibility, semantic_text FROM retrieval_projections").run([])
    if (rows(db, "PRAGMA foreign_key_check").length) throw new Error("书籍包中章节或会话的关联已损坏")
    db.prepare("COMMIT").run([])
    return { displayName: project.name, createdAtMs: project.created_at }
  } finally { db.close() }
}
