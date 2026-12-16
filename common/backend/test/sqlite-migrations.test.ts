import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sql } from "kysely"
import { afterEach, describe, expect, it } from "vitest"

import {
  openProjectDatabase,
  openRegistryDatabase,
} from "../src/index.js"
import type { SqliteMigrationError } from "../src/index.js"

const temporaryDirectories: string[] = []

function temporaryDatabasePath(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), "worldseed-sqlite-"))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("SQLite migrations", () => {
  it("creates and reopens the isolated registry database", async () => {
    const path = temporaryDatabasePath("registry.sqlite")
    const first = await openRegistryDatabase(path)
    const tables = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
    `.execute(first)
    const migrations = await first.selectFrom("schema_migrations").selectAll().execute()

    expect(tables.rows.map((row) => row.name)).toEqual(["model_profiles", "registered_projects", "schema_migrations"])
    expect(migrations).toHaveLength(7)
    await first.destroy()

    const reopened = await openRegistryDatabase(path)
    expect(await reopened.selectFrom("schema_migrations").selectAll().execute()).toHaveLength(7)
    await reopened.destroy()
  })

  it("applies project migrations through 063 with required SQLite pragmas", async () => {
    const path = temporaryDatabasePath("project.sqlite")
    const database = await openProjectDatabase(path)
    const migrations = await database.selectFrom("schema_migrations").selectAll().orderBy("version").execute()
    const tables = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    `.execute(database)
    const tableNames = new Set(tables.rows.map((row) => row.name))
    const journalMode = await sql<{ journal_mode: string }>`PRAGMA journal_mode`.execute(database)
    const foreignKeys = await sql<{ foreign_keys: number }>`PRAGMA foreign_keys`.execute(database)
    const busyTimeout = await sql<{ timeout: number }>`PRAGMA busy_timeout`.execute(database)
    const frontierColumns = await sql<{ name: string }>`PRAGMA table_info(frontier_refs)`.execute(database)
    const sourceUnitColumns = await sql<{ name: string }>`PRAGMA table_info(source_units)`.execute(database)
    const chapterArtifactColumns = await sql<{ name: string }>`PRAGMA table_info(chapter_artifact_states)`.execute(database)
    const workStyleGateColumns = await sql<{ name: string }>`PRAGMA table_info(work_style_gate_states)`.execute(database)
    const creativeSetupColumns = await sql<{ name: string; pk: number }>`PRAGMA table_info(creative_setup_states)`.execute(database)

    expect(migrations.map((migration) => migration.version)).toEqual(Array.from({ length: 63 }, (_, index) => index + 1))
    const messages = await sql<{ name: string; notnull: number }>`PRAGMA table_info(synopsis_conversation_messages)`.execute(database)
    expect(messages.rows).toContainEqual(expect.objectContaining({ name: "turn_usage_json", notnull: 0 }))
    expect(tableNames).toEqual(expect.objectContaining(new Set([
      "projects",
      "project_manifests",
      "project_settings",
      "workspace_operations",
      "artifact_scopes",
      "turn_finalizations",
      "canonical_chapter_messages",
      "chapter_index",
      "chapter_lineage_snapshots",
      "chapter_revision_tasks",
      "revision_conversation_messages",
      "revision_draft_versions",
      "chapter_revision_finalizations",
      "chapter_revision_reviews",
      "chapter_revision_decisions",
      "model_context_chains",
      "id_counters",
      "model_context_messages",
      "active_scope_refs",
      "active_document_heads",
      "world_branches",
      "history_entries",
      "project_history_state",
      "history_finalizations",
      "history_retention_events",
      "tasks",
      "turn_budget_windows",
      "turn_budget_resets",
      "task_checkpoints",
      "task_checkpoint_heads",
      "operation_events",
      "turn_contexts",
      "context_segments",
      "phase_runs",
      "verification_probe_executions",
      "kv_usage",
      "nodes",
      "links",
      "node_heads",
      "link_heads",
      "graph_revisions",
      "document_versions",
      "source_units",
      "settlement_records",
      "scene_spacetime_bindings",
      "graph_revision_spacetime",
      "retrieval_projections",
      "retrieval_exact_keys",
      "retrieval_fts",
      "rule_snapshots",
      "ai_decision_records",
      "frontier_refs",
      "workspace_catalog_snapshots",
      "task_workspace_catalog_snapshots",
      "evidence_objects",
      "synopsis_conversation_sessions",
      "work_style_gate_states",
      "creative_setup_states",
      "synopsis_conversation_messages",
      "synopsis_discuss_context_messages",
      "chapter_synopsis",
      "deduction_goals",
      "deduction_goal_progress",
      "deduction_goal_proposals",
    ])))
    expect(journalMode.rows[0]?.journal_mode).toBe("wal")
    expect(foreignKeys.rows[0]?.foreign_keys).toBe(1)
    expect(busyTimeout.rows[0]?.timeout).toBe(5000)
    expect(chapterArtifactColumns.rows.map((column) => column.name)).toEqual(expect.arrayContaining([
      "synopsis_write_count",
      "outline_write_count",
      "body_write_count",
      "body_digest",
      "composition_review_json",
      "compose_gate_required",
    ]))
    expect(workStyleGateColumns.rows.map((column) => column.name)).toEqual(expect.arrayContaining([
      "novel_major_category_rule_path",
      "novel_subcategory_rule_path",
    ]))
    expect(creativeSetupColumns.rows.map(({ name, pk }) => ({ name, pk }))).toEqual([
      { name: "project_id", pk: 1 },
      { name: "scope", pk: 2 },
      { name: "state_json", pk: 0 },
      { name: "updated_at_ms", pk: 0 },
    ])
    expect(frontierColumns.rows.map((column) => column.name)).toEqual([
      "id",
      "project_id",
      "scope_id",
      "frontier_anchor_ref",
      "disposition",
      "last_scene_anchor_refs_json",
      "last_time_anchor_refs_json",
      "last_location_anchor_refs_json",
      "correspondence_refs_json",
      "last_processed_at",
      "reason",
      "revisit_condition",
    ])
    expect(sourceUnitColumns.rows.map((column) => column.name)).not.toContain("settlement_status")
    const revisionTaskColumns = await sql<{ name: string }>`PRAGMA table_info(chapter_revision_tasks)`.execute(database)
    const conversationColumns = await sql<{ name: string }>`PRAGMA table_info(revision_conversation_messages)`.execute(database)
    expect(revisionTaskColumns.rows.map((column) => column.name)).toContain("input_mode")
    expect(revisionTaskColumns.rows.map((column) => column.name)).toEqual(expect.arrayContaining([
      "chapter_sequence", "publish_path", "is_initial_publication",
    ]))
    expect(conversationColumns.rows.map((column) => column.name)).toEqual([
      "id",
      "project_id",
      "revision_task_id",
      "role",
      "content_text",
      "proposal_json",
      "created_at_ms",
    ])
    const sessionIndexes = await sql<{ name: string }>`
      PRAGMA index_list(synopsis_conversation_sessions)
    `.execute(database)
    expect(sessionIndexes.rows.map((index) => index.name)).toContain("synopsis_conversation_sessions_one_active")

    await sql`INSERT INTO retrieval_fts(projection_id, project_id, scope_id, visibility, semantic_text)
      VALUES ('projection', 'project', 'scope', 'committed', 'old bridge hidden key')`.execute(database)
    const match = await sql<{ projection_id: string }>`
      SELECT projection_id FROM retrieval_fts WHERE retrieval_fts MATCH 'bridge'
    `.execute(database)
    expect(match.rows).toEqual([{ projection_id: "projection" }])
    await database.destroy()
  })

  it("upgrades a v59 conversation without inventing provenance for historical text", async () => {
    const path = temporaryDatabasePath("legacy-conversation.sqlite")
    const legacy = await openProjectDatabase(path, 59)
    try {
      await sql`INSERT INTO projects(id,name,manifest_version,committed_sequence,created_at,updated_at)
        VALUES ('p','book',1,0,1,1)`.execute(legacy)
      await sql`INSERT INTO synopsis_conversation_sessions(session_id,project_id,chapter_sequence,synopsis_path,title,status,created_at_ms,updated_at_ms)
        VALUES ('s','p',1,'scene.md','chapter','active',1,1)`.execute(legacy)
      await sql`INSERT INTO synopsis_conversation_messages(id,project_id,session_id,role,content_text,created_at_ms)
        VALUES ('a','p','s','user','开始构思',2), ('b','p','s','user','我的原话',3)`.execute(legacy)
    } finally { await legacy.destroy() }
    const upgraded = await openProjectDatabase(path)
    try {
      expect(await upgraded.selectFrom("synopsis_conversation_messages").select(["id", "content_text", "input_origin"]).orderBy("id").execute())
        .toEqual([{ id: "a", content_text: "开始构思", input_origin: null }, { id: "b", content_text: "我的原话", input_origin: null }])
      await expect(sql`UPDATE synopsis_conversation_messages SET input_origin='author', role='assistant' WHERE id='a'`.execute(upgraded)).rejects.toThrow(/CHECK/i)
    } finally { await upgraded.destroy() }
  })

  it("upgrades v60 chapter artifacts without inventing review evidence or changing legacy eligibility", async () => {
    const path = temporaryDatabasePath("legacy-chapter-artifacts.sqlite")
    const legacy = await openProjectDatabase(path, 60)
    try {
      await sql`INSERT INTO projects(id,name,manifest_version,committed_sequence,created_at,updated_at)
        VALUES ('p','book',1,0,1,1)`.execute(legacy)
      await sql`INSERT INTO chapter_artifact_states(project_id, chapter_sequence, synopsis_content_state, outline_content_state,
        draft_content_state, synopsis_digest, outline_digest, draft_version_id, draft_digest, updated_at_ms)
        VALUES ('p',1,'ai_written','manual_modified','ai_written','synopsis','outline','v1','draft',20)`.execute(legacy)
    } finally { await legacy.destroy() }
    const upgraded = await openProjectDatabase(path)
    try {
      expect(await upgraded.selectFrom("schema_migrations").select("version").where("version", ">", 60).orderBy("version").execute())
        .toEqual([{ version: 61 }, { version: 62 }, { version: 63 }])
      expect(await upgraded.selectFrom("chapter_artifact_states").selectAll().executeTakeFirstOrThrow()).toMatchObject({
        project_id: "p", chapter_sequence: 1, synopsis_digest: "synopsis", outline_digest: "outline",
        draft_version_id: "v1", draft_digest: "draft", updated_at_ms: 20,
        composition_review_json: null, compose_gate_required: 0,
      })
    } finally { await upgraded.destroy() }
  })

  it("rejects databases newer than the running application", async () => {
    const path = temporaryDatabasePath("newer.sqlite")
    const database = await openProjectDatabase(path)
    await database.insertInto("schema_migrations").values({
      version: 999,
      name: "future",
      digest: "future",
      applied_at: Date.now(),
    }).execute()
    await database.destroy()

    await expect(openProjectDatabase(path)).rejects.toMatchObject({
      code: "database_too_new",
    } satisfies Partial<SqliteMigrationError>)
  })

  it("rejects an altered applied migration digest", async () => {
    const path = temporaryDatabasePath("altered.sqlite")
    const database = await openProjectDatabase(path)
    await database.updateTable("schema_migrations")
      .set({ digest: "altered" })
      .where("version", "=", 1)
      .execute()
    await database.destroy()

    await expect(openProjectDatabase(path)).rejects.toMatchObject({
      code: "migration_mismatch",
    } satisfies Partial<SqliteMigrationError>)
  })
})
