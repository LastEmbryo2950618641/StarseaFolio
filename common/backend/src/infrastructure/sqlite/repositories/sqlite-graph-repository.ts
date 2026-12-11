import type { Kysely, Transaction } from "kysely"

import type {
  GraphLink,
  GraphNode,
  ProjectId,
  ScopeId,
} from "@starseafolio/contracts"

import {
  digest,
  type GraphReadScope,
  type GraphRepository,
  type GraphRevision,
  type GraphSlice,
  type GraphDegreeProfile,
  type NeighborhoodRead,
  type PersistedGraphRevision,
  type CurrentGraphOwnerRevision,
} from "../../../index.js"
import type {
  GraphRevisionRow,
  LinkHeadRow,
  LinkRow,
  NodeHeadRow,
  NodeRow,
  ProjectDatabase,
} from "../database-types.js"
import { decodeJson, encodeJson } from "../json-codec.js"

type ProjectTransaction = Transaction<ProjectDatabase>

export class SqliteGraphRepository implements GraphRepository {
  public constructor(private readonly database: Kysely<ProjectDatabase>) {}

  public async stageRevisions(
    projectId: ProjectId,
    scopeId: ScopeId,
    revisions: readonly GraphRevision[],
  ): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      await assertPendingScope(transaction, projectId, scopeId)
      for (const revision of revisions) {
        if (revision.scopeId !== scopeId) {
          throw new Error(`Revision ${revision.revisionId} belongs to a different scope`)
        }
        await stageRevision(transaction, projectId, scopeId, revision)
      }
    })
  }

  public async getNode(scope: GraphReadScope, nodeId: string): Promise<GraphNode | undefined> {
    const head = await resolveNodeHead(this.database, scope, nodeId)
    if (head === undefined || head.visibility === "retired") {
      return undefined
    }
    const row = await this.database.selectFrom("nodes")
      .selectAll()
      .where("project_id", "=", scope.projectId)
      .where("id", "=", nodeId)
      .where("revision_id", "=", head.revision_id)
      .executeTakeFirst()
    return row === undefined ? undefined : mapNode(row)
  }

  public async getLink(scope: GraphReadScope, linkId: string): Promise<GraphLink | undefined> {
    const head = await resolveLinkHead(this.database, scope, linkId)
    if (head === undefined || head.visibility === "retired") {
      return undefined
    }
    const row = await this.database.selectFrom("links")
      .selectAll()
      .where("project_id", "=", scope.projectId)
      .where("id", "=", linkId)
      .where("revision_id", "=", head.revision_id)
      .executeTakeFirst()
    return row === undefined ? undefined : mapLink(row)
  }

  public async getNeighborhood(input: NeighborhoodRead): Promise<GraphSlice> {
    const anchors = [...new Set(input.anchorIds)]
    let frontier = anchors.slice(0, input.maxNodes)
    const visitedNodeIds = new Set(frontier)
    const collectedLinks = new Map<string, GraphLink>()
    let truncated = frontier.length < anchors.length
    // Pending reads retain the existing overlay/retirement behavior. Committed
    // reads use indexed endpoint lookups rather than materializing the whole graph.
    const visibleLinks = input.scope.pendingScopeId !== undefined && input.maxDepth > 0 && frontier.length > 0
      ? await listVisibleLinks(this.database, input.scope) : undefined

    for (let depth = 0; depth < input.maxDepth && frontier.length > 0; depth += 1) {
      const frontierSet = new Set(frontier)
      const nextFrontier: string[] = []
      const remainingLinks = input.maxLinks - collectedLinks.size
      const links = visibleLinks ?? await listCommittedAdjacentLinks(
        this.database, input.scope.projectId, frontier, input.direction, [...collectedLinks.keys()], remainingLinks + 1,
      )
      for (const link of links) {
        if (collectedLinks.has(link.id)) {
          continue
        }
        const matchesOut = input.direction !== "in" && frontierSet.has(link.fromNodeId)
        const matchesIn = input.direction !== "out" && frontierSet.has(link.toNodeId)
        if (!matchesOut && !matchesIn) {
          continue
        }
        if (collectedLinks.size >= input.maxLinks) {
          truncated = true
          break
        }

        collectedLinks.set(link.id, link)
        const candidateIds = matchesOut && matchesIn
          ? [link.fromNodeId, link.toNodeId]
          : matchesOut ? [link.toNodeId] : [link.fromNodeId]
        for (const candidateId of candidateIds) {
          if (visitedNodeIds.has(candidateId)) {
            continue
          }
          if (visitedNodeIds.size >= input.maxNodes) {
            truncated = true
            break
          }
          visitedNodeIds.add(candidateId)
          nextFrontier.push(candidateId)
        }
      }
      frontier = nextFrontier
    }

    const nodes = (await Promise.all(
      [...visitedNodeIds].map((nodeId) => this.getNode(input.scope, nodeId)),
    )).filter((node): node is GraphNode => node !== undefined)

    return {
      nodes,
      links: [...collectedLinks.values()],
      visitedNodeIds: [...visitedNodeIds],
      truncated,
    }
  }

  public async getCurrentOwnerRevisions(
    scope: GraphReadScope,
    ownerIds: readonly string[],
  ): Promise<readonly CurrentGraphOwnerRevision[]> {
    const normalizedOwnerIds = [...new Set(ownerIds)]
    if (normalizedOwnerIds.length === 0) return []
    const committedNodes = await this.database.selectFrom("node_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", "committed")
      .where("node_id", "in", normalizedOwnerIds)
      .execute()
    const committedLinks = await this.database.selectFrom("link_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", "committed")
      .where("link_id", "in", normalizedOwnerIds)
      .execute()
    const revisions = new Map<string, CurrentGraphOwnerRevision>()
    for (const head of committedNodes) {
      revisions.set(`node:${head.node_id}`, {
        ownerKind: "node",
        ownerId: head.node_id,
        revisionId: head.revision_id,
        status: head.visibility === "retired" ? "retired" : "active",
      })
    }
    for (const head of committedLinks) {
      revisions.set(`link:${head.link_id}`, {
        ownerKind: "link",
        ownerId: head.link_id,
        revisionId: head.revision_id,
        status: head.visibility === "retired" ? "retired" : "active",
      })
    }
    if (scope.pendingScopeId !== undefined && await pendingScopeIsVisible(this.database, scope.pendingScopeId)) {
      const pendingNodes = await this.database.selectFrom("node_heads").selectAll()
        .where("project_id", "=", scope.projectId)
        .where("scope_key", "=", scope.pendingScopeId)
        .where("node_id", "in", normalizedOwnerIds)
        .execute()
      const pendingLinks = await this.database.selectFrom("link_heads").selectAll()
        .where("project_id", "=", scope.projectId)
        .where("scope_key", "=", scope.pendingScopeId)
        .where("link_id", "in", normalizedOwnerIds)
        .execute()
      for (const head of pendingNodes) {
        const key = `node:${head.node_id}`
        if (head.visibility === "retired") revisions.delete(key)
        else revisions.set(key, { ownerKind: "node", ownerId: head.node_id, revisionId: head.revision_id, status: "active" })
      }
      for (const head of pendingLinks) {
        const key = `link:${head.link_id}`
        if (head.visibility === "retired") revisions.delete(key)
        else revisions.set(key, { ownerKind: "link", ownerId: head.link_id, revisionId: head.revision_id, status: "active" })
      }
    }
    return [...revisions.values()]
  }

  public async getDegreeProfile(scope: GraphReadScope): Promise<GraphDegreeProfile> {
    const nodes = await listVisibleNodes(this.database, scope)
    const links = await listVisibleLinks(this.database, scope)
    const degrees = new Map(nodes.map((node) => [node.id, { inDegree: 0, outDegree: 0 }]))
    for (const link of links) {
      const from = degrees.get(link.fromNodeId) ?? { inDegree: 0, outDegree: 0 }
      from.outDegree += 1
      degrees.set(link.fromNodeId, from)
      const to = degrees.get(link.toNodeId) ?? { inDegree: 0, outDegree: 0 }
      to.inDegree += 1
      degrees.set(link.toNodeId, to)
    }
    return {
      nodeCount: nodes.length,
      linkCount: links.length,
      entries: [...degrees.entries()]
        .map(([nodeId, degree]) => ({ nodeId, ...degree }))
        .sort((left, right) => Math.max(right.inDegree, right.outDegree) - Math.max(left.inDegree, left.outDegree)
          || left.nodeId.localeCompare(right.nodeId)),
    }
  }

  public async readCommittedRevisions(projectId: ProjectId, revisionIds: readonly string[]) {
    if (revisionIds.length === 0) return []
    const rows = await this.database.selectFrom("graph_revisions as revision")
      .innerJoin("artifact_scopes as scope", "scope.id", "revision.scope_id")
      .innerJoin("active_scope_refs as active", (join) => join
        .onRef("active.scope_id", "=", "revision.scope_id")
        .onRef("active.project_id", "=", "revision.project_id"))
      .select(["revision.id", "revision.target_kind", "revision.target_id", "revision.after_json", "scope.committed_sequence"])
      .where("revision.project_id", "=", projectId)
      .where("scope.visibility", "=", "committed")
      .where("revision.id", "in", [...new Set(revisionIds)])
      .execute()
    return rows.flatMap(row => row.after_json === null || row.committed_sequence === null ? [] : [{
      ownerKind: row.target_kind, ownerId: row.target_id, ownerRevisionId: row.id,
      committedSequence: row.committed_sequence, value: decodeJson(row.after_json) as GraphNode | GraphLink,
    }])
  }

  public async listRevisions(
    projectId: ProjectId,
    targetKind: "node" | "link",
    targetId: string,
  ): Promise<readonly PersistedGraphRevision[]> {
    const rows = await this.database.selectFrom("graph_revisions")
      .innerJoin("active_scope_refs", (join) => join
        .onRef("active_scope_refs.scope_id", "=", "graph_revisions.scope_id")
        .onRef("active_scope_refs.project_id", "=", "graph_revisions.project_id"))
      .selectAll("graph_revisions")
      .where("graph_revisions.project_id", "=", projectId)
      .where("graph_revisions.target_kind", "=", targetKind)
      .where("graph_revisions.target_id", "=", targetId)
      .orderBy("graph_revisions.created_at")
      .orderBy("graph_revisions.id")
      .execute()
    return rows.map(mapRevision)
  }
}

async function listVisibleNodes(database: Kysely<ProjectDatabase>, scope: GraphReadScope): Promise<readonly GraphNode[]> {
  const committedHeads = await database.selectFrom("node_heads").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("scope_key", "=", "committed")
    .execute()
  const heads = new Map(committedHeads.map((head) => [head.node_id, head]))

  if (scope.pendingScopeId !== undefined && await pendingScopeIsVisible(database, scope.pendingScopeId)) {
    const pendingHeads = await database.selectFrom("node_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", scope.pendingScopeId)
      .execute()
    for (const head of pendingHeads) heads.set(head.node_id, head)
  }

  const activeHeads = [...heads.values()].filter((head) => head.visibility !== "retired")
  if (activeHeads.length === 0) return []
  const rows = await database.selectFrom("nodes").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("revision_id", "in", activeHeads.map((head) => head.revision_id))
    .execute()
  const rowsByRevision = new Map(rows.map((row) => [row.revision_id, row]))
  return activeHeads.flatMap((head) => {
    const row = rowsByRevision.get(head.revision_id)
    return row === undefined ? [] : [mapNode(row)]
  })
}

async function assertPendingScope(database: ProjectTransaction, projectId: ProjectId, scopeId: ScopeId): Promise<void> {
  const scope = await database.selectFrom("artifact_scopes")
    .select(["project_id", "visibility"])
    .where("id", "=", scopeId)
    .executeTakeFirst()
  if (scope?.project_id !== projectId || scope.visibility !== "pending") {
    throw new Error(`Pending scope is not writable: ${scopeId}`)
  }
}

async function stageRevision(
  transaction: ProjectTransaction,
  projectId: ProjectId,
  scopeId: ScopeId,
  revision: GraphRevision,
): Promise<void> {
  await transaction.insertInto("graph_revisions").values({
    id: revision.revisionId,
    project_id: projectId,
    scope_id: scopeId,
    target_kind: revision.targetKind,
    target_id: revision.targetId,
    operation: revision.operation,
    before_json: revision.before === null ? null : encodeJson(revision.before),
    after_json: revision.after === null ? null : encodeJson(revision.after),
    reason: revision.reason,
    self_review: revision.selfReview,
    predecessor_revision_id: revision.predecessorRevisionId ?? null,
    archive_outlet_ids_json: encodeJson(revision.archiveOutletIds),
    evidence_ids_json: encodeJson(revision.evidenceIds),
    created_at: revision.createdAtMs,
  }).executeTakeFirstOrThrow()

  const visibility = revision.operation === "retire" ? "retired" as const : "pending" as const
  const headDigest = digest({
    targetKind: revision.targetKind,
    targetId: revision.targetId,
    revisionId: revision.revisionId,
    after: revision.after,
  })

  if (revision.targetKind === "node") {
    if (revision.after !== null) {
      const node = revision.after as GraphNode
      await transaction.insertInto("nodes").values({
        id: node.id,
        project_id: projectId,
        scope_id: scopeId,
        visibility: "pending",
        content_json: encodeJson(node.content),
        metadata_json: node.metadata === undefined ? null : encodeJson(node.metadata),
        source_refs_json: node.sourceRefs === undefined ? null : encodeJson(node.sourceRefs),
        revision_id: revision.revisionId,
        created_at: revision.createdAtMs,
      }).executeTakeFirstOrThrow()
    }
    await transaction.insertInto("node_heads").values({
      project_id: projectId,
      scope_key: scopeId,
      source_scope_id: scopeId,
      node_id: revision.targetId,
      revision_id: revision.revisionId,
      visibility,
      effective_at: revision.createdAtMs,
      digest: headDigest,
    }).onConflict((conflict) => conflict.columns(["project_id", "scope_key", "node_id"]).doUpdateSet({
      revision_id: revision.revisionId,
      visibility,
      effective_at: revision.createdAtMs,
      digest: headDigest,
    })).execute()
    return
  }

  if (revision.after !== null) {
    const link = revision.after as GraphLink
    await transaction.insertInto("links").values({
      id: link.id,
      project_id: projectId,
      scope_id: scopeId,
      visibility: "pending",
      from_node_id: link.fromNodeId,
      to_node_id: link.toNodeId,
      content_json: link.content === undefined ? null : encodeJson(link.content),
      metadata_json: link.metadata === undefined ? null : encodeJson(link.metadata),
      source_refs_json: link.sourceRefs === undefined ? null : encodeJson(link.sourceRefs),
      revision_id: revision.revisionId,
      created_at: revision.createdAtMs,
    }).executeTakeFirstOrThrow()
  }
  await transaction.insertInto("link_heads").values({
    project_id: projectId,
    scope_key: scopeId,
    source_scope_id: scopeId,
    link_id: revision.targetId,
    revision_id: revision.revisionId,
    visibility,
    effective_at: revision.createdAtMs,
    digest: headDigest,
  }).onConflict((conflict) => conflict.columns(["project_id", "scope_key", "link_id"]).doUpdateSet({
    revision_id: revision.revisionId,
    visibility,
    effective_at: revision.createdAtMs,
    digest: headDigest,
  })).execute()
}

async function pendingScopeIsVisible(database: Kysely<ProjectDatabase>, scopeId: ScopeId): Promise<boolean> {
  const scope = await database.selectFrom("artifact_scopes").select("visibility").where("id", "=", scopeId).executeTakeFirst()
  return scope?.visibility === "pending"
}

async function resolveNodeHead(
  database: Kysely<ProjectDatabase>,
  scope: GraphReadScope,
  nodeId: string,
): Promise<NodeHeadRow | undefined> {
  if (scope.pendingScopeId !== undefined && await pendingScopeIsVisible(database, scope.pendingScopeId)) {
    const pending = await database.selectFrom("node_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", scope.pendingScopeId)
      .where("node_id", "=", nodeId)
      .executeTakeFirst()
    if (pending !== undefined) {
      return pending
    }
  }
  return database.selectFrom("node_heads").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("scope_key", "=", "committed")
    .where("node_id", "=", nodeId)
    .executeTakeFirst()
}

async function resolveLinkHead(
  database: Kysely<ProjectDatabase>,
  scope: GraphReadScope,
  linkId: string,
): Promise<LinkHeadRow | undefined> {
  if (scope.pendingScopeId !== undefined && await pendingScopeIsVisible(database, scope.pendingScopeId)) {
    const pending = await database.selectFrom("link_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", scope.pendingScopeId)
      .where("link_id", "=", linkId)
      .executeTakeFirst()
    if (pending !== undefined) {
      return pending
    }
  }
  return database.selectFrom("link_heads").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("scope_key", "=", "committed")
    .where("link_id", "=", linkId)
    .executeTakeFirst()
}

async function listCommittedAdjacentLinks(
  database: Kysely<ProjectDatabase>, projectId: ProjectId, frontier: string[],
  direction: NeighborhoodRead["direction"], excludedIds: string[], limit: number,
): Promise<readonly GraphLink[]> {
  let query = database.selectFrom("links as link")
    .innerJoin("link_heads as head", (join) => join
      .onRef("head.project_id", "=", "link.project_id")
      .onRef("head.link_id", "=", "link.id")
      .onRef("head.revision_id", "=", "link.revision_id"))
    .selectAll("link")
    .where("link.project_id", "=", projectId)
    .where("head.scope_key", "=", "committed")
    .where("head.visibility", "=", "committed")
    .where(eb => eb.or([
      ...(direction === "in" ? [] : [eb("link.from_node_id", "in", frontier)]),
      ...(direction === "out" ? [] : [eb("link.to_node_id", "in", frontier)]),
    ]))
  if (excludedIds.length > 0) query = query.where("link.id", "not in", excludedIds)
  return (await query.orderBy("link.id").limit(limit).execute()).map(mapLink)
}

async function listVisibleLinks(database: Kysely<ProjectDatabase>, scope: GraphReadScope): Promise<readonly GraphLink[]> {
  const committedHeads = await database.selectFrom("link_heads").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("scope_key", "=", "committed")
    .execute()
  const heads = new Map(committedHeads.map((head) => [head.link_id, head]))

  if (scope.pendingScopeId !== undefined && await pendingScopeIsVisible(database, scope.pendingScopeId)) {
    const pendingHeads = await database.selectFrom("link_heads").selectAll()
      .where("project_id", "=", scope.projectId)
      .where("scope_key", "=", scope.pendingScopeId)
      .execute()
    for (const head of pendingHeads) {
      heads.set(head.link_id, head)
    }
  }

  const activeHeads = [...heads.values()].filter((head) => head.visibility !== "retired")
  if (activeHeads.length === 0) {
    return []
  }
  const revisionIds = activeHeads.map((head) => head.revision_id)
  const rows = await database.selectFrom("links").selectAll()
    .where("project_id", "=", scope.projectId)
    .where("revision_id", "in", revisionIds)
    .execute()
  const rowsByRevision = new Map(rows.map((row) => [row.revision_id, row]))
  return activeHeads.flatMap((head) => {
    const row = rowsByRevision.get(head.revision_id)
    return row === undefined ? [] : [mapLink(row)]
  })
}

function mapNode(row: NodeRow): GraphNode {
  return {
    id: row.id,
    content: decodeJson(row.content_json),
    ...(row.metadata_json === null ? {} : { metadata: decodeJson(row.metadata_json) as Record<string, unknown> }),
    ...(row.source_refs_json === null ? {} : { sourceRefs: decodeJson(row.source_refs_json) as NonNullable<GraphNode["sourceRefs"]> }),
  }
}

function mapLink(row: LinkRow): GraphLink {
  return {
    id: row.id,
    fromNodeId: row.from_node_id,
    toNodeId: row.to_node_id,
    ...(row.content_json === null ? {} : { content: decodeJson(row.content_json) }),
    ...(row.metadata_json === null ? {} : { metadata: decodeJson(row.metadata_json) as Record<string, unknown> }),
    ...(row.source_refs_json === null ? {} : { sourceRefs: decodeJson(row.source_refs_json) as NonNullable<GraphLink["sourceRefs"]> }),
  }
}

function mapRevision(row: GraphRevisionRow): PersistedGraphRevision {
  return {
    revisionId: row.id,
    scopeId: row.scope_id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    operation: row.operation,
    before: row.before_json === null ? null : decodeJson(row.before_json) as GraphNode | GraphLink,
    after: row.after_json === null ? null : decodeJson(row.after_json) as GraphNode | GraphLink,
    ...(row.predecessor_revision_id === null ? {} : { predecessorRevisionId: row.predecessor_revision_id }),
    archiveOutletIds: decodeJson(row.archive_outlet_ids_json) as string[],
    reason: row.reason,
    selfReview: row.self_review,
    evidenceIds: decodeJson(row.evidence_ids_json) as string[],
    createdAtMs: row.created_at,
  }
}
