import { randomUUID } from "node:crypto"
import type { DesktopSyncProgress } from "@starseafolio/contracts"
import type { DesktopBookEntry } from "./sync-service.js"
import type { FileCredentialVault } from "./credential-vault.js"

type Endpoint = (payload: Record<string, unknown>) => Promise<unknown>
export type ReplicaHooks = {
  local: (account: string, payload: Record<string, unknown>) => Promise<unknown>
  fork: (title: string, deleted: boolean) => Promise<boolean>
}
type Head = { revision: string; blocks: { hash: string; size: number }[] }
type Binding = { owner: string; base: string | null; branch?: { id: string; version: string }; forkedFrom?: string }
type Ledger = Record<string, Binding>
export class DeferredBooks extends Error {}
export function decide(base: string | null | undefined, local: string | null, remote: string | null) {
  if (local === remote) return "same"
  if (base === undefined) {
    if (!local) return "pull"
    if (!remote) return "push"
    return "fork"
  }
  if (base === remote) return local ? "push" : "delete-remote"
  if (base === local) return remote ? "pull" : "delete-local"
  return local ? "fork" : "pull"
}
export async function reconcile(options: {
  account: string
  owner: string
  vault: FileCredentialVault
  remote: Endpoint
  hooks: ReplicaHooks
  books: readonly DesktopBookEntry[]
  confirm: (books: readonly DesktopBookEntry[]) => Promise<boolean>
  progress: (p: DesktopSyncProgress) => void
  interactive: boolean
}) {
  const { remote, account, owner, vault, hooks, books, progress, interactive } = options
  const local: Endpoint = (q) => hooks.local(account, q)
  const ledger = JSON.parse((await vault.get("desktop:book-bindings:v3")) ?? "{}") as Ledger
  const save = () => vault.set("desktop:book-bindings:v3", JSON.stringify(ledger))
  const ids = async (e: Endpoint) => new Set(((await e({ op: "list" })) as { books: string[] }).books)
  const remoteIds = await ids(remote),
    localIds = await ids(local)
  const known = new Map(books.map((b) => [b.projectId, b]))
  const additions = books.filter(
    (b) => b.projectId && !Object.hasOwn(ledger, b.projectId) && !remoteIds.has(b.projectId),
  )
  const allowed = additions.length === 0 || (interactive && (await options.confirm(additions)))
  const skipped = new Set(allowed ? [] : additions.map((b) => b.projectId))
  if (interactive) for (const id of skipped) if (id) ledger[id] = { owner: "local-only", base: null }
  const pending = Object.keys(ledger).filter((id) => ledger[id]?.owner === owner && ledger[id].branch)
  const all = new Set([
    ...pending,
    ...remoteIds,
    ...localIds,
    ...Object.keys(ledger).filter((id) => ledger[id]?.owner === owner),
  ])
  const head = async (e: Endpoint, id: string) => (await e({ op: "head", id })) as Head | null
  const deferred: string[] = []
  type Job = {
    id: string
    from: Endpoint
    to: Endpoint
    source: Head
    expected: string | null
    missing: Set<string>
    title: string
  }
  const jobs: Job[] = []
  const seen = new Set<string>()
  async function plan(id: string, from: Endpoint, to: Endpoint, source: Head, expected: string | null, title: string) {
    const keys = source.blocks.map((b) => b.hash)
    const missing = new Set(((await to({ op: "missing", keys })) as { keys: string[] }).keys)
    jobs.push({ id, from, to, source, expected, title, missing })
  }
  for (const id of all) {
    if (seen.has(id) || skipped.has(id)) continue
    if (!/^[a-zA-Z0-9_-]{1,120}$/u.test(id) || id in Object.prototype) throw new Error("书籍标识异常")
    const binding = ledger[id]
    if (binding && binding.owner !== owner) {
      if (remoteIds.has(id)) throw new Error("同一书籍已绑定其他账号")
      continue
    }
    if (!binding && !remoteIds.has(id) && !known.has(id)) continue
    if (!binding && remoteIds.has(id) && localIds.has(id) && !known.has(id))
      throw new Error("同名标识的本机书籍不在当前工作目录，未自动关联")
    const title = known.get(id)?.displayName ?? id
    progress({ percent: 10, label: `核对版本《${title}》` })
    const l = localIds.has(id) ? await head(local, id) : null,
      r = remoteIds.has(id) ? await head(remote, id) : null
    const a = l?.revision ?? null,
      b = r?.revision ?? null
    const action = binding?.branch && a === binding.branch.version ? "fork" : decide(binding?.base, a, b)
    if (action === "same") {
      ledger[id] = { owner, base: a, ...(binding?.forkedFrom ? { forkedFrom: binding.forkedFrom } : {}) }
      continue
    }
    if (!interactive && action !== "push" && action !== "delete-remote") {
      deferred.push(title)
      continue
    }
    if (action === "push" && l) {
      await plan(id, local, remote, l, b, title)
      continue
    }
    if (action === "pull" && r) {
      await plan(id, remote, local, r, a, title)
      continue
    }
    if (action === "delete-remote" || action === "delete-local") {
      await (action === "delete-local" ? local : remote)({ op: "archive", id, expected: binding?.base })
      ledger[id] = { owner, base: null }
      await save()
      continue
    }
    if (!l) throw new Error("本机版本不可用")
    const prior = binding?.branch
    if (!prior && !(await hooks.fork(title, !r))) {
      deferred.push(title)
      continue
    }
    const branch = prior ?? { id: randomUUID(), version: l.revision }
    if (branch.version !== l.revision) throw new Error("分支创建期间本地版本变动，已保留两份数据，请检查")
    ledger[id] = { owner, base: binding?.base ?? null, branch }
    ledger[branch.id] ??= { owner, base: null, forkedFrom: id }
    await save()
    seen.add(branch.id)
    const copy =
      (await head(local, branch.id)) ??
      ((await local({ op: "fork", source: id, id: branch.id, expected: null, head: l })) as Head)
    const existing = await head(remote, branch.id)
    if (existing && existing.revision !== copy.revision) throw new Error("独立书籍已发生新修改，未覆盖")
    if (!existing) await plan(branch.id, local, remote, copy, null, title + "（本地分支）")
    else {
      // Commit succeeded but the acknowledgement was lost. Anchor the recovered copy
      // before opening either book can produce a second, spurious conflict.
      ledger[branch.id] = { owner, base: existing.revision, forkedFrom: id }
      await save()
    }
    if (r) await plan(id, remote, local, r, a, title)
    else
      jobs.push({
        id,
        from: remote,
        to: local,
        expected: a,
        source: { revision: "", blocks: [] },
        missing: new Set(),
        title,
      })
  }
  await save()
  const uploadKeys = new Map<string, number>()
  for (const job of jobs)
    if (job.to === remote)
      for (const block of job.source.blocks) if (job.missing.has(block.hash)) uploadKeys.set(block.hash, block.size)
  const totalBytes = [...uploadKeys.values()].reduce((a, b) => a + b, 0)
  let uploadedBytes = 0,
    elapsed = 0
  const transferred = new Set<string>()
  for (const [i, job] of jobs.entries()) {
    const { id, from, to, source, expected, title, missing } = job
    const pushing = to === remote
    const report = (verifying: boolean) => {
      progress({
        percent: totalBytes
          ? 15 + Math.floor((78 * uploadedBytes) / totalBytes)
          : 15 + Math.floor((78 * i) / jobs.length),
        label: `${verifying ? "正在校验" : pushing ? "正在上传" : "正在下载"}《${title}》`,
        ...(totalBytes
          ? {
              upload: {
                totalBytes,
                uploadedBytes,
                verifying: verifying || !pushing,
                bytesPerSecond: elapsed ? (uploadedBytes * 1000) / elapsed : null,
              },
            }
          : {}),
      })
    }
    report(false)
    for (const { hash, size } of source.blocks) {
      const key = String(pushing) + hash
      if (!missing.has(hash) || transferred.has(key)) continue
      const start = performance.now()
      const { data } = (await from({ op: "get", hash })) as { data: string }
      const ack = (await to({ op: "put", hash, data })) as { size: number }
      if (ack.size !== size) throw new Error("分块接收未确认")
      transferred.add(key)
      if (pushing) {
        uploadedBytes += size
        elapsed += performance.now() - start
      }
      report(false)
    }
    report(true)
    if (source.revision) {
      const installed = (await to({ op: "install", id, expected, head: source })) as Head
      if (installed.revision !== source.revision) throw new Error("书籍恢复校验失败")
    } else await to({ op: "archive", id, expected })
    const origin = ledger[id]?.forkedFrom
    ledger[id] = { owner, base: source.revision || null, ...(origin ? { forkedFrom: origin } : {}) }
    await save()
  }
  if (!interactive && skipped.size) throw new Error("有新增书籍待关联，请点击立即同步确认")
  if (deferred.length) throw new DeferredBooks(`书籍存在未解决的版本冲突：${deferred.join("、")}。请重新核对后再交接`)
  return { totalBytes, uploadedBytes, changed: jobs.length }
}
