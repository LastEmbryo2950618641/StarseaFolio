import type BetterSqlite3 from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname } from "node:path"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { Kysely, SqliteDialect, type SqliteDatabase } from "kysely"

import type { ProjectDatabase, RegistryDatabase } from "./database-types.js"
import { migrateSqliteDatabase } from "./migrations/migration-runner.js"
import { projectMigrations } from "./migrations/project-migrations.js"
import { registryMigrations } from "./migrations/registry-migrations.js"

export const SQLITE_BUSY_TIMEOUT_MS = 5000

const require = createRequire(import.meta.url)

export function openNativeDatabase(path: string, readOnly = false): SqliteDatabase {
  const pragmas = `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};` + (readOnly ? " PRAGMA query_only = ON;" : " PRAGMA journal_mode = WAL;")
  if (process.platform !== "android" && process.env.WORLDSEED_SQLITE_DRIVER !== "node") {
    const Database = require("better-sqlite3") as typeof BetterSqlite3
    const database = new Database(path, { readonly: readOnly })
    database.exec(pragmas)
    return database
  }

  const { DatabaseSync: Database } = require("node:sqlite") as { DatabaseSync: typeof DatabaseSync }
  const database = new Database(path, { readOnly })
  database.exec(pragmas)
  return {
    close: () => { database.close() },
    prepare: (sql) => {
      const statement = database.prepare(sql)
      return {
        reader: statement.columns().length > 0,
        all: (parameters) => statement.all(...parameters as SQLInputValue[]).map((row) => ({ ...row })),
        run: (parameters) => statement.run(...parameters as SQLInputValue[]),
        iterate: function* (parameters) {
          for (const row of statement.iterate(...parameters as SQLInputValue[])) yield { ...row }
        },
      }
    },
  }
}

function createSqliteDatabase<Database>(path: string): Kysely<Database> {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true })
  }
  return new Kysely<Database>({
    dialect: new SqliteDialect({ database: openNativeDatabase(path) }),
  })
}

export async function openRegistryDatabase(path: string): Promise<Kysely<RegistryDatabase>> {
  const database = createSqliteDatabase<RegistryDatabase>(path)
  try {
    await migrateSqliteDatabase(database, registryMigrations)
    return database
  } catch (error) {
    await database.destroy()
    throw error
  }
}

export async function openProjectDatabase(path: string, throughVersion = projectMigrations.length): Promise<Kysely<ProjectDatabase>> {
  const database = createSqliteDatabase<ProjectDatabase>(path)
  try {
    await migrateSqliteDatabase(database, projectMigrations.slice(0, throughVersion))
    return database
  } catch (error) {
    await database.destroy()
    throw error
  }
}
