import { readFile, readdir, writeFile, mkdir, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join, posix, relative, resolve, sep } from "node:path"

import {
  buildTreeFromFlatFiles,
  initBare,
  isAncestor,
  readCommit,
  readFlatTree,
  readRef,
  writeCommit,
  writeObject,
  writeRef,
} from "../../../../common/web/server/git-object-store.mjs"
import { deriveKeyPairFromPassword, openSecret, sealSecret } from "../../../../common/web/server/crypto.mjs"
import type { DesktopModelProfiles, DesktopSyncConflict, DesktopSyncProgress, DesktopSyncStatus } from "@starseafolio/contracts"
import { readAppSettings } from "./app-settings.js"
import type { FileCredentialVault } from "./credential-vault.js"

export type DesktopSyncOutcome = Readonly<{
  status: DesktopSyncStatus
  message?: string
  lastSyncAtMs?: number
  conflicts?: readonly DesktopSyncConflict[]
}>

export type DesktopAccountRuntime = Readonly<{
  apiBaseUrl: string
  apiToken: string
  accountId: string
  accountName?: string
  keySalt: string
  publicKey: string
  keyVersion: number
  encryptedApiKeys: Readonly<Record<string, string>>
}>

export type DesktopBookEntry = Readonly<{
  projectId?: string
  workspaceRootRef?: string
  bookId: string
  displayName: string
}>

type RemotePull = Readonly<{
  head?: string
  commit?: Readonly<{ oid: string, tree: string, parents: readonly string[], message: string }>
  commitRaw?: string
  files?: Record<string, string>
  sinceIsAncestor?: boolean
}>

const TEXT_EXTENSIONS = new Set([".md", ".json", ".txt", ".yaml", ".yml", ".csv", ".mjs", ".ts", ".tsx"])
const SKIP_DIRECTORIES = new Set([".git", "node_modules", "dist", "out", "release", "logs", "credentials"])
const MAX_FILE_BYTES = 8 * 1024 * 1024
const SYNC_REF = "refs/heads/starsea-sync"
const SESSION_PATH = /^books\/w\d+\/sessions\/[A-Za-z0-9_-]{1,64}\.json$/u
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/u

export class DesktopSyncService {
  private readonly gitdir: string
  private running = false
  private scannedFiles = 0

  public constructor(
    private readonly applicationDataRoot: string,
    private readonly vault: FileCredentialVault,
    private readonly getAccount: () => DesktopAccountRuntime | undefined,
    private readonly readModelProfiles: () => Promise<DesktopModelProfiles>,
    private readonly onRemoteKeys?: (encryptedApiKeys: Record<string, string>) => void,
    private readonly onProgress?: (progress: DesktopSyncProgress) => void,
    private readonly readBookList?: () => Promise<readonly DesktopBookEntry[]>,
  ) {
    this.gitdir = join(applicationDataRoot, "sync", "repo.git")
  }

  private report(percent: number, label: string): void {
    this.onProgress?.({ percent, label })
  }

  public async run(): Promise<DesktopSyncOutcome> {
    const account = this.getAccount()
    if (account === undefined || account.apiToken.length === 0) {
      return { status: "idle" }
    }
    if (this.running) return { status: "syncing" }
    this.running = true
    try {
      this.report(5, "准备同步")
      await initBare(this.gitdir)
      const base = account.apiBaseUrl.replace(/\/+$/u, "")
      const localHead = await readRef(this.gitdir, SYNC_REF)
      let remote: RemotePull
      try {
        this.report(18, "拉取远端数据")
        const response = await fetch(`${base}/sync/pull${localHead === undefined ? "" : `?since=${localHead}`}`, {
          headers: { Authorization: `Bearer ${account.apiToken}` },
        })
        if (!response.ok) return { status: "offline", message: "远端同步服务暂不可用，已切换为本地模式" }
        remote = await response.json() as RemotePull
      } catch {
        return { status: "offline", message: "无法连接远端同步服务，本地使用不受影响" }
      }

      this.report(36, "收集本机书籍")
      const workDirectories = (await readAppSettings(this.applicationDataRoot))?.workDirectories ?? []
      const localFiles = await this.collectLocalFiles(account, workDirectories)
      const remoteFiles = remote.files ?? {}
      const remoteHead = remote.head

      this.report(54, "核对同步历史")
      const commitRaw = remote.commitRaw
      if (remoteHead !== undefined && commitRaw !== undefined) {
        await writeObject(this.gitdir, "commit", Buffer.from(commitRaw, "base64"))
        await buildTreeFromFlatFiles(this.gitdir, remoteFiles)
      }

      const localTree = await buildTreeFromFlatFiles(this.gitdir, localFiles)
      // Commit local changes first so a divergent remote commit produces a real
      // Git fork instead of silently fast-forwarding over the user's offline edits.
      let effectiveLocalHead = localHead
      if (localHead !== undefined) {
        const headCommit = await readCommit(this.gitdir, localHead).catch(() => undefined)
        if (headCommit !== undefined && headCommit.tree !== localTree) {
          effectiveLocalHead = await writeCommit(this.gitdir, {
            tree: localTree,
            parents: [localHead],
            message: "local-snapshot\n",
          })
          await writeRef(this.gitdir, SYNC_REF, effectiveLocalHead)
        }
      }
      this.report(64, "比对提交记录")

      if (localHead === undefined && remoteHead === undefined) {
        return this.pushSnapshot(account, localFiles, undefined, "initial")
      }
      if (localHead === undefined) {
        return this.applyRemote(account, remoteHead!, remoteFiles, workDirectories)
      }
      if (remoteHead === undefined || effectiveLocalHead === undefined) {
        return this.pushSnapshot(account, localFiles, undefined, "push", effectiveLocalHead)
      }
      if (effectiveLocalHead === remoteHead) {
        return { status: "synced", lastSyncAtMs: Date.now() }
      }
      const remoteInLocal = await isAncestor(this.gitdir, remoteHead, effectiveLocalHead)
      const localInRemote = await isAncestor(this.gitdir, effectiveLocalHead, remoteHead)
      if (localInRemote && effectiveLocalHead === localHead) {
        return this.applyRemote(account, remoteHead, remoteFiles, workDirectories)
      }
      if (remoteInLocal) {
        return this.pushSnapshot(account, localFiles, remoteHead, "advance", effectiveLocalHead)
      }
      return this.buildConflict(account, localHead, remoteHead, localFiles, remoteFiles)
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : "同步失败",
      }
    } finally {
      this.running = false
    }
  }

  public async resolveConflict(choice: "local" | "remote"): Promise<DesktopSyncOutcome> {
    const account = this.getAccount()
    if (account === undefined) return { status: "idle" }
    this.report(10, "读取远端同步状态")
    const base = account.apiBaseUrl.replace(/\/+$/u, "")
    const localHead = await readRef(this.gitdir, SYNC_REF)
    const pullResponse = await fetch(`${base}/sync/pull`, {
      headers: { Authorization: `Bearer ${account.apiToken}` },
    })
    if (!pullResponse.ok) return { status: "offline", message: "无法连接远端同步服务" }
    const remote = await pullResponse.json() as RemotePull
    const workDirectories = (await readAppSettings(this.applicationDataRoot))?.workDirectories ?? []
    if (remote.head === undefined) return { status: "error", message: "远端尚无同步提交" }
    if (choice === "remote") {
      return this.applyRemote(account, remote.head, remote.files ?? {}, workDirectories)
    }
    this.report(36, "收集本机书籍")
    const localFiles = await this.collectLocalFiles(account, workDirectories)
    return this.pushSnapshot(account, localFiles, remote.head, "resolve-local", localHead)
  }

  private async pushSnapshot(
    account: DesktopAccountRuntime,
    files: Record<string, string>,
    parent: string | undefined,
    message: string,
    fallbackParent?: string,
  ): Promise<DesktopSyncOutcome> {
    const base = account.apiBaseUrl.replace(/\/+$/u, "")
    this.report(72, "整理历史会话")
    const sessionPayloads = await this.collectSessionPayloads(files)
    const payload = Buffer.from(JSON.stringify({ parent: parent ?? null, files, message, sessionPayloads }), "utf8")
    this.report(82, "上传本机变更")
    const report = (percent: number, label: string): void => { this.report(percent, label) }
    let uploaded = 0
    const chunkSize = 128 * 1024
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (uploaded >= payload.length) {
          controller.close()
          return
        }
        const end = Math.min(uploaded + chunkSize, payload.length)
        controller.enqueue(payload.subarray(uploaded, end))
        uploaded = end
        report(82 + Math.round(uploaded / payload.length * 10), "上传本机变更")
      },
    })
    const response = await fetch(`${base}/sync/push`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(payload.length),
        Authorization: `Bearer ${account.apiToken}`,
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
    if (response.status === 409) {
      const pull = await fetch(`${base}/sync/pull`, {
        headers: { Authorization: `Bearer ${account.apiToken}` },
      })
      if (pull.ok) {
        const remote = await pull.json() as RemotePull
        if (remote.head !== undefined && remote.commitRaw !== undefined) {
          await writeObject(this.gitdir, "commit", Buffer.from(remote.commitRaw, "base64"))
          if (remote.files !== undefined) await buildTreeFromFlatFiles(this.gitdir, remote.files)
          const outcome = await this.buildConflict(
            account,
            parent ?? fallbackParent ?? "",
            remote.head,
            files,
            remote.files ?? {},
          )
          if (outcome.status === "conflict") return outcome
        }
      }
      return { status: "conflict", message: "远端与本地出现分叉，需要你决定保留哪一份" }
    }
    if (!response.ok) {
      return { status: "offline", message: "远端写入失败，本地数据保持不变" }
    }
    const result = await response.json() as { head: string }
    this.report(92, "确认远端提交")
    const refreshed = await fetch(`${base}/sync/pull`, {
      headers: { Authorization: `Bearer ${account.apiToken}` },
    })
    if (refreshed.ok) {
      const remote = await refreshed.json() as RemotePull
      if (remote.commitRaw !== undefined && remote.files !== undefined) {
        await buildTreeFromFlatFiles(this.gitdir, remote.files)
        await writeObject(this.gitdir, "commit", Buffer.from(remote.commitRaw, "base64"))
        await writeRef(this.gitdir, SYNC_REF, remote.head ?? result.head)
      }
    } else if (fallbackParent !== undefined) {
      await writeRef(this.gitdir, SYNC_REF, fallbackParent)
    }
    return { status: "synced", lastSyncAtMs: Date.now() }
  }

  private async applyRemote(
    account: DesktopAccountRuntime,
    remoteHead: string,
    remoteFiles: Record<string, string>,
    workDirectories: readonly string[],
  ): Promise<DesktopSyncOutcome> {
    this.report(72, "整理远端文件")
    const localFiles = await this.collectLocalFiles(account, workDirectories)
    for (const path of Object.keys(localFiles)) {
      // Session bodies are pointerized: they live on demand at /sync/session/:id,
      // never in the synced Git tree, so a fast-forward must not delete local copies.
      if (SESSION_PATH.test(path)) continue
      if (!(path in remoteFiles)) {
        const target = this.resolveWorkPath(path, workDirectories)
        if (target !== undefined) await rm(target, { force: true })
      }
    }
    const remoteEntries = Object.entries(remoteFiles)
    this.report(76, "写入远端变更")
    for (let index = 0; index < remoteEntries.length; index += 1) {
      const [path, value] = remoteEntries[index]!
      if (localFiles[path] === value) continue
      const target = this.resolveWorkPath(path, workDirectories)
      if (target !== undefined) {
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, decodeContent(value))
      }
      this.report(76 + Math.round((index + 1) / remoteEntries.length * 16), "写入远端变更")
    }
    this.report(94, "完成同步校验")
    const pointers = remoteFiles["history/pointers.json"]
    if (pointers !== undefined) {
      await mkdir(join(this.applicationDataRoot, "sync"), { recursive: true })
      await writeFile(join(this.applicationDataRoot, "sync", "pointers.json"), pointers, "utf8")
    }
    await this.applyRemoteKeys(account, remoteFiles["account/model-profiles.json"])
    await buildTreeFromFlatFiles(this.gitdir, remoteFiles)
    await writeRef(this.gitdir, SYNC_REF, remoteHead)
    return { status: "synced", lastSyncAtMs: Date.now() }
  }

  /** Download a pointerized session body on demand and cache it in the local workspace. */
  public async downloadSession(sessionId: string): Promise<string | undefined> {
    const account = this.getAccount()
    if (account === undefined || !SESSION_ID.test(sessionId)) return undefined
    const pointersPath = join(this.applicationDataRoot, "sync", "pointers.json")
    let url: string | undefined
    try {
      const parsed = JSON.parse(await readFile(pointersPath, "utf8")) as { pointers?: Record<string, { url?: string }> }
      url = parsed.pointers?.[sessionId]?.url
    } catch {
      return undefined
    }
    const expected = `${account.apiBaseUrl.replace(/\/+$/u, "")}/sync/session/${sessionId}`
    if (url !== expected) return undefined
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${account.apiToken}` },
    })
    if (!response.ok) return undefined
    const payload = await response.text()
    const workDirectories = (await readAppSettings(this.applicationDataRoot))?.workDirectories ?? []
    const root = workDirectories[0]
    if (root !== undefined) {
      const target = join(root, "sessions", `${sessionId}.json`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, payload, "utf8")
    }
    return payload
  }

  private async applyRemoteKeys(account: DesktopAccountRuntime, profileJson: string | undefined): Promise<void> {
    if (profileJson === undefined) return
    let encrypted: Record<string, string> | undefined
    try {
      const parsed = JSON.parse(profileJson) as { encryptedApiKeys?: Record<string, string> }
      encrypted = parsed.encryptedApiKeys
    } catch {
      return
    }
    if (encrypted === undefined) return
    const password = await this.vault.get("desktop:account:password").catch(() => undefined)
    if (password === undefined || account.keySalt.length === 0) return
    const pair = await deriveKeyPairFromPassword(password, account.keySalt)
    if (pair.publicKeyBase64 !== account.publicKey) return
    for (const [reference, sealed] of Object.entries(encrypted)) {
      try {
        const plaintext = await openSecret(sealed, pair.privateKeyJwk)
        if (plaintext.length > 0) await this.vault.set(reference, plaintext)
      } catch {
        // Skip ciphertext that cannot be opened with the current password.
      }
    }
    this.onRemoteKeys?.(encrypted)
  }

  private async buildConflict(
    account: DesktopAccountRuntime,
    localHead: string,
    remoteHead: string,
    localFiles: Record<string, string>,
    remoteFiles: Record<string, string>,
  ): Promise<DesktopSyncOutcome> {
    this.report(74, "检测同步冲突")
    const baseOid = await this.findCommonAncestor(localHead, remoteHead)
    const baseFiles = baseOid === undefined ? {} : await readFlatTree(
      this.gitdir,
      (await readCommit(this.gitdir, baseOid)).tree,
    )
    const conflicts: DesktopSyncConflict[] = []
    for (const path of new Set([...Object.keys(localFiles), ...Object.keys(remoteFiles)])) {
      const base = baseFiles[path]
      const local = localFiles[path]
      const remote = remoteFiles[path]
      if (local === remote) continue
      if (base === local && remote !== undefined) {
        // Only remote changed: fast-forward safe.
        continue
      }
      if (base === remote && local !== undefined) {
        // Only local changed: push safe.
        continue
      }
      conflicts.push({
        path,
        kind: local === undefined ? "removed" : remote === undefined ? "added" : "changed",
        ...(local === undefined ? {} : { localValue: local.slice(0, 400) }),
        ...(remote === undefined ? {} : { remoteValue: remote.slice(0, 400) }),
      })
    }
    if (conflicts.length === 0) {
      // All differences are one-sided; treat as fast-forward in the safer direction.
      const base = account.apiBaseUrl.replace(/\/+$/u, "")
      const response = await fetch(`${base}/sync/push`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${account.apiToken}` },
        body: JSON.stringify({ parent: remoteHead, files: localFiles, message: "one-sided-merge" }),
      })
      if (response.ok) {
        const result = await response.json() as { head: string }
        await buildTreeFromFlatFiles(this.gitdir, localFiles)
        await writeRef(this.gitdir, SYNC_REF, result.head)
        return { status: "synced", lastSyncAtMs: Date.now() }
      }
    }
    return {
      status: "conflict",
      message: `检测到 ${conflicts.length} 项同步异常（本地与远端出现分叉），请选择保留哪一份`,
      conflicts,
    }
  }

  private async findCommonAncestor(left: string, right: string): Promise<string | undefined> {
    const visited = new Set<string>()
    const queue = [left]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      if (await isAncestor(this.gitdir, current, right)) return current
      try {
        const commit = await readCommit(this.gitdir, current)
        queue.push(...commit.parents)
      } catch {
        // Ignore missing objects.
      }
    }
    return undefined
  }

  private async collectLocalFiles(
    account: DesktopAccountRuntime,
    workDirectories: readonly string[],
  ): Promise<Record<string, string>> {
    const files: Record<string, string> = {}
    this.scannedFiles = 0
    // Device-local workspace paths are intentionally excluded from the shared Git tree.
    for (let index = 0; index < workDirectories.length; index += 1) {
      const root = workDirectories[index]
      if (root === undefined || !existsSync(root)) continue
      await this.walk(root, root, `books/w${index}`, files)
    }
    const profiles = await this.readModelProfiles().catch(() => undefined)
    if (profiles !== undefined) {
      const publicProfiles = profiles.profiles.map((profile) => {
        const copy = { ...profile } as Record<string, unknown>
        delete copy.apiKey
        delete copy.hasApiKey
        return copy
      })
      const sealed = { ...account.encryptedApiKeys } as Record<string, string>
      const password = await this.vault.get("desktop:account:password")
      if (password !== undefined && account.keySalt.length > 0) {
        const pair = await deriveKeyPairFromPassword(password, account.keySalt)
        if (pair.publicKeyBase64 === account.publicKey) {
          for (const profile of profiles.profiles) {
            const reference = profile.credentialRef
            const plaintext = profile.apiKey?.trim()
            if (plaintext !== undefined && plaintext.length > 0) {
              sealed[reference] = await sealSecret(plaintext, account.publicKey)
            }
          }
        }
      }
      files["account/model-profiles.json"] = JSON.stringify({
        profiles: publicProfiles,
        activeProfileId: profiles.activeProfileId,
        encryptedApiKeys: sealed,
      }, null, 2)
    }
    const pointersPath = join(this.applicationDataRoot, "sync", "pointers.json")
    if (existsSync(pointersPath)) {
      files["history/pointers.json"] = await readFile(pointersPath, "utf8")
    }
    // A work directory may contain folders that are not registered projects.
    // Publish the authoritative book list so the web materializer only registers real books.
    if (this.readBookList !== undefined) {
      try {
        const books = await this.readBookList()
        files["account/project-books.json"] = JSON.stringify({ books: books.map(({bookId,displayName}) => ({bookId,displayName})) }, null, 2)
      } catch {
        // Without a trustworthy manifest the web materializer will not register folders as books.
      }
    }
    return files
  }

  private async walk(root: string, current: string, prefix: string, files: Record<string, string>): Promise<void> {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.endsWith(".zip") || entry.name.endsWith(".log")) continue
      const absolute = join(current, entry.name)
      const relativePosix = relative(root, absolute).split(sep).join(posix.sep)
      const path = `${prefix}/${relativePosix}`
      if (entry.isDirectory()) {
        await this.walk(root, absolute, prefix, files)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const buffer = await readFile(absolute)
        if (buffer.length > MAX_FILE_BYTES) continue
        const dot = absolute.lastIndexOf(".")
        const ext = dot >= 0 ? absolute.slice(dot).toLowerCase() : ""
        files[path] = TEXT_EXTENSIONS.has(ext)
          ? buffer.toString("utf8")
          : `b64:${buffer.toString("base64")}`
        this.scannedFiles += 1
        this.report(36 + Math.min(16, Math.round(this.scannedFiles / 150 * 16)), "收集本机书籍")
      } catch {
        // Skip unreadable files.
      }
    }
  }

  private resolveWorkPath(path: string, workDirectories: readonly string[]): string | undefined {
    const match = /^books\/w(\d+)\/(.+)$/u.exec(path)
    if (match === null) return undefined
    const root = workDirectories[Number(match[1])]
    const relative = match[2]
    if (root === undefined || relative === undefined) return undefined
    const target = resolve(root, relative.split(posix.sep).join(sep))
    const normalizedRoot = resolve(root)
    if (target === normalizedRoot || !target.startsWith(`${normalizedRoot}${sep}`)) return undefined
    return target
  }

  private async collectSessionPayloads(files: Record<string, string>): Promise<Record<string, string>> {
    const payloads: Record<string, string> = {}
    const pointers: Record<string, Readonly<{ url: string }>> = {}
    if (files["history/pointers.json"] !== undefined) {
      try {
        const parsed = JSON.parse(files["history/pointers.json"]) as { pointers?: Record<string, { url?: string }> }
        for (const [id, pointer] of Object.entries(parsed.pointers ?? {})) {
          if (typeof pointer.url === "string") pointers[id] = { url: pointer.url }
        }
      } catch {
        // Ignore malformed pointer file.
      }
    }
    for (const [path, value] of Object.entries(files)) {
      if (!SESSION_PATH.test(path)) continue
      const id = path.slice(path.lastIndexOf("/") + 1, -".json".length)
      payloads[id] = decodeContent(value)
      const account = this.getAccount()
      if (account !== undefined) {
        pointers[id] = { url: `${account.apiBaseUrl.replace(/\/+$/u, "")}/sync/session/${id}` }
      }
      delete files[path]
    }
    if (Object.keys(payloads).length > 0) {
      files["history/pointers.json"] = JSON.stringify({ pointers }, null, 2)
      await mkdir(join(this.applicationDataRoot, "sync"), { recursive: true })
      await writeFile(join(this.applicationDataRoot, "sync", "pointers.json"), files["history/pointers.json"], "utf8")
    }
    return payloads
  }
}

function decodeContent(value: string): string {
  return value.startsWith("b64:") ? Buffer.from(value.slice(4), "base64").toString("utf8") : value
}
