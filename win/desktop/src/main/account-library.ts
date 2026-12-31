import { createHash, randomUUID } from "node:crypto"
import { join } from "node:path"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import { streamAccountBook } from "@starseafolio/backend"
import { sealSecret } from "../../../../common/web/server/crypto.mjs"
import {
  modelProfilesDraftSavePayloadSchema,
  modelProfilesSavePayloadSchema,
  type DesktopModelProfiles,
} from "@starseafolio/contracts"
import {
  clientResponseSchema,
  PROTOCOL_VERSION,
  type ClientRequest,
  type DesktopAccountState,
  type DesktopSyncProgress,
} from "@starseafolio/contracts"
import type { DesktopAccountRuntime, DesktopBookEntry } from "./sync-service.js"
import type { FileCredentialVault } from "./credential-vault.js"

type Claim = {
  owned: boolean
  available: boolean
  requested: boolean
  queued?: boolean
  client: string
  generation?: string
  importing?: string
  version: number
}
type Book = { projectId: string; displayName: string; workspaceRootRef: string }
type Listing = { projects: Book[]; legacy: DesktopBookEntry[] }
import { DeferredBooks, reconcile, type ReplicaHooks } from "./book-reconcile.js"
export type LibraryHooks = {
  replica?: ReplicaHooks
  models?: {
    read: () => Promise<DesktopModelProfiles>
    save: (profiles: unknown) => Promise<void>
    choose: (account: string, local: number, remote: number) => Promise<"push" | "pull" | "skip">
  }
  localBarrier: () => Promise<void>
  confirm: (account: string, books: readonly DesktopBookEntry[]) => Promise<boolean>
}
export class AccountLibrary {
  public state: NonNullable<DesktopAccountState["writerState"]> = "preparing"
  public requested = false
  public root = ""
  private device = ""
  private generation = ""
  private pending = 0
  private switching = false
  private waiting = false
  private failedImport = false
  private unconfirmedTransfer = false
  private confirmingHandoff = false
  public constructor(
    private appRoot: string,
    private vault: FileCredentialVault,
    private account: () => DesktopAccountRuntime | undefined,
    private books: () => Promise<readonly DesktopBookEntry[]>,
    private hooks: LibraryHooks,
    private progress: (value: DesktopSyncProgress) => void,
  ) {}
  private requireAccount() {
    const account = this.account()
    if (!account) throw new Error("请先登录")
    return account
  }
  public headers(): Record<string, string> {
    return {
      "x-writer-device": this.device,
      "x-writer-client": "desktop",
      ...(this.generation ? { "x-writer-generation": this.generation } : {}),
    }
  }
  private async post<T>(path: string, input: unknown = {}, extra: Record<string, string> = {}): Promise<T> {
    const account = this.account()
    if (!account) throw new Error("请先登录")
    const response = await fetch(`${account.apiBaseUrl}/${path}`, {
      method: "POST",
      ...(path === "writer/cancel" ? { signal: AbortSignal.timeout(3000) }
        : ["writer/status", "writer/renew", "writer/handoff", "writer/request"].includes(path) ? { signal: AbortSignal.timeout(30000) } : {}),
      headers: {
        Authorization: `Bearer ${account.apiToken}`,
        "content-type": Buffer.isBuffer(input) ? "application/octet-stream" : "application/json",
        ...this.headers(),
        ...extra,
      },
      body: Buffer.isBuffer(input) ? new Uint8Array(input) : JSON.stringify(input),
    })
    const result = (await response.json()) as T & { error?: string }
    if (!response.ok) throw new Error(result.error ?? `服务器拒绝操作（${String(response.status)}）`)
    return result
  }
  private async rpc(request: ClientRequest) {
    return clientResponseSchema.parse(await this.post("rpc", request))
  }
  public async run<T>(task: () => Promise<T>) {
    if (this.state !== "active" || this.switching) throw new Error("本机尚未取得编辑权，不能操作服务器书库")
    this.pending++
    try {
      return await task()
    } finally {
      this.pending--
    }
  }
  public invoke(request: ClientRequest) {
    return this.run(() => this.rpc(request))
  }
  public cover(workspaceRootRef: string, dataUrl?: string) {
    return this.run(async () => (await this.post<{ dataUrl?: string }>("cover", { workspaceRootRef, dataUrl })).dataUrl)
  }
  public profiles(input?: unknown) {
    return this.run(async () => {
      const account = this.requireAccount()
      const context = await this.postContext()
      const sealed = { ...context.encryptedApiKeys }
      const draft = input === undefined ? undefined : modelProfilesDraftSavePayloadSchema.parse(input)
      if (draft) {
        for (const profile of draft.profiles) {
          if (profile.apiKey.trim())
            sealed[profile.credentialRef] = await sealSecret(profile.apiKey.trim(), account.publicKey)
          else if (!profile.hasApiKey) Reflect.deleteProperty(sealed, profile.credentialRef)
        }
        await this.post("sync/api-keys", { encryptedApiKeys: sealed })
      }
      const result = await this.rpc({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: draft ? "model.profiles.save" : "model.profiles.read",
        payload: draft ? modelProfilesSavePayloadSchema.parse(draft) : {},
      })
      if (!result.ok) throw new Error(result.error.message)
      const stored = result.data as DesktopModelProfiles
      return {
        ...stored,
        profiles: stored.profiles.map((profile) => ({
          ...profile,
          apiKey: "",
          hasApiKey: Boolean(sealed[profile.credentialRef]),
        })),
      }
    })
  }
  private async postContext() {
    const account = this.requireAccount()
    const response = await fetch(`${account.apiBaseUrl}/sync/key-context`, {
      headers: { Authorization: `Bearer ${account.apiToken}`, ...this.headers() },
    })
    if (!response.ok) throw new Error("服务器模型配置读取失败")
    return response.json() as Promise<{ encryptedApiKeys: Record<string, string> }>
  }
  public get takeoverPending() { return this.state === "waiting" && this.waiting }
  public async poll() {
    if (this.switching || this.state === "released") return false
    if (this.confirmingHandoff) {
      await this.checkpoint(true, true)
      return false
    }
    if (this.state === "preparing") return false
    const generation = this.generation, account = this.account()?.apiToken, pending = this.takeoverPending
    const status = await this.post<Claim>(pending ? "writer/renew" : "writer/status")
    if (this.switching || generation !== this.generation || account !== this.account()?.apiToken || pending !== this.takeoverPending) return false
    this.requested = status.owned && status.generation === generation && status.requested
    if (pending && !status.available && status.queued === false) {
      this.waiting = false
      throw new Error("接管申请已失效，请重新申请")
    }
    return pending && status.available
  }
  public async cancelTakeover() {
    if (!this.takeoverPending) return
    this.waiting = false
    await this.post("writer/cancel").catch(() => undefined)
  }
  private async reconcileModels(interactive: boolean) {
    const hooks = this.hooks.models
    if (!hooks) return
    const account = this.requireAccount()
    const owner = `${account.apiBaseUrl}/${account.accountId}`
    const key = `desktop:profiles:v3:${owner}`
    const base = await this.vault.get(key)
    const bound = await this.vault.get("desktop:profiles:owner")
    const local = modelProfilesSavePayloadSchema.parse(await hooks.read())
    const rpc = async (save: boolean) => {
      const response = await this.rpc({
        protocolVersion: PROTOCOL_VERSION,
        requestId: randomUUID(),
        method: save ? "model.profiles.save" : "model.profiles.read",
        payload: save ? local : {},
      })
      if (!response.ok) throw new Error(response.error.message)
      return modelProfilesSavePayloadSchema.parse(response.data)
    }
    const remote = await rpc(false)
    const signature = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex")
    const a = signature(local),
      b = signature(remote)
    if (a === b) {
      await this.vault.set(key, a)
      await this.vault.set("desktop:profiles:owner", owner)
      return
    }
    if (base === `skip:${a}:${b}`) return
    let decision: "push" | "pull" | "skip"
    if (bound === owner && base === b) decision = "push"
    else if (bound === owner && base === a) decision = "pull"
    else if (interactive)
      decision = await hooks.choose(
        account.accountName ?? account.accountId,
        local.profiles.length,
        remote.profiles.length,
      )
    else throw new Error("请点击立即同步，选择要保留的模型配置")
    if (decision === "skip") {
      await this.vault.set(key, `skip:${a}:${b}`)
      return
    }
    const incoming = decision === "pull" ? remote : local,
      previous = decision === "pull" ? local : remote
    for (const p of incoming.profiles) {
      if (!/^model-profile:[a-zA-Z0-9_.-]+$/u.test(p.credentialRef)) throw new Error("模型凭据引用无效")
      const before = previous.profiles.find((old) => old.credentialRef === p.credentialRef)
      if (before && before.baseUrl !== p.baseUrl)
        throw new Error("模型服务地址已改变，请在本机添加独立配置，避免复用旧密钥")
    }
    if (decision === "pull") {
      if (!interactive) throw new Error("服务器模型配置已变动，请点击立即同步")
      if (signature(modelProfilesSavePayloadSchema.parse(await hooks.read())) !== a)
        throw new Error("本机模型配置已变化，请重试")
      await hooks.save(remote)
    } else if (signature(await rpc(true)) !== a) throw new Error("服务器模型配置未确认")
    await this.vault.set(key, decision === "pull" ? b : a)
    await this.vault.set("desktop:profiles:owner", owner)
  }
  private async reconcileBooks(interactive: boolean) {
    const account = this.requireAccount()
    const hooks = this.hooks.replica
    if (!hooks) throw new Error("缺少本机同步接口")
    await this.reconcileModels(interactive)
    return reconcile({
      account: account.accountId,
      owner: `${account.apiBaseUrl}/${account.accountId}`,
      vault: this.vault,
      hooks,
      books: await this.books(),
      remote: (q) => this.post("writer/replica", q),
      confirm: (books) => this.hooks.confirm(account.accountName ?? account.accountId, books),
      progress: (p) => {
        if (interactive) this.progress(p)
      },
      interactive,
    })
  }
  public async syncLocalChanges() {
    if (!this.hooks.replica || this.switching || this.state !== "active") throw new Error("当前设备暂不可同步")
    await this.hooks.localBarrier()
    await this.reconcileBooks(false)
    await this.hooks.localBarrier()
    const receipt = await this.post<{ released?: unknown; version: number }>("writer/checkpoint")
    if (receipt.released !== false || !Number.isSafeInteger(receipt.version)) throw new Error("服务器未确认本次写入")
  }
  public async connect(root: string, request = false) {
    if (this.confirmingHandoff) throw new Error("等待服务器确认交接，暂时不能重新接管")
    if (this.switching) throw new Error("正在切换设备")
    this.switching = true
    try {
      this.root = root
      if (this.hooks.replica) {
        const health = await fetch(`${this.requireAccount().apiBaseUrl}/auth/health`, {
          signal: AbortSignal.timeout(12000),
        })
        if (!health.ok || ((await health.json()) as { replicaProtocol?: number }).replicaProtocol !== 3)
          throw new Error("请先升级服务器同步服务，本地书库未修改")
      }
      this.device = (await this.vault.get("desktop:writer-device")) ?? randomUUID()
      await this.vault.set("desktop:writer-device", this.device)
      this.progress({ percent: 5, label: "确认服务器编辑权" })
      const owner = await this.post<Claim>(request ? "writer/request" : "writer/claim")
      if (!owner.owned || !owner.generation) {
        this.generation = ""
        this.state = "waiting"
        this.waiting = request
        throw new Error(`${owner.client}正在使用此账号，${request ? "服务器确认原设备同步后将自动接管。" : "可申请接管。"}`)
      }
      this.state = "preparing"
      this.generation = owner.generation
      this.waiting = false
      await this.hooks.localBarrier()
      const account = this.requireAccount()
      let upload: DesktopSyncProgress["upload"]
      const marker = `desktop:server-library:${account.accountId}`
      const pending = `${marker}:pending`
      if (this.hooks.replica && !owner.importing) {
        this.unconfirmedTransfer = true
        const result = await this.reconcileBooks(true)
        if (result.totalBytes) upload = { ...result, verifying: true, bytesPerSecond: null }
      } else if (!(await this.vault.get(marker)) || owner.importing) {
        this.progress({ percent: 10, label: "核对服务器书架与本地注册项目" })
        const inventory = await this.post<Listing>("writer/inventory")
        const local = await this.books()
        const prior = await this.vault.get(pending)
        const plan = prior
          ? (JSON.parse(prior) as { id: string; ticket: string; replaceId?: string }[])
          : local
              .filter((book) => book.projectId && !inventory.projects.some((p) => p.projectId === book.projectId))
              .map((book) => {
                const legacy = inventory.legacy.find(
                  (item) => item.bookId === book.bookId && item.displayName === book.displayName,
                )
                const placeholder =
                  legacy &&
                  inventory.projects.find(
                    (p) =>
                      p.workspaceRootRef.replaceAll("\\", "/") === `${root.replaceAll("\\", "/")}/${book.bookId}` &&
                      p.displayName === book.displayName,
                  )
                if (!book.projectId) throw new Error("缺少注册项目编号")
                return {
                  id: book.projectId,
                  ticket: randomUUID(),
                  ...(placeholder ? { replaceId: placeholder.projectId } : {}),
                }
              })
        if (plan.length && !prior) {
          if (
            !(await this.hooks.confirm(
              account.accountName ?? account.accountId,
              local.filter((book) => plan.some((p) => p.id === book.projectId)),
            ))
          ) {
            const released = await this.post<{ released: boolean }>("writer/release")
            if (!released.released) throw new Error("未确认释放")
            this.state = "released"
            this.generation = ""
            throw new Error("已取消首次迁移，本地书籍未修改")
          }
          await this.vault.set(pending, JSON.stringify(plan))
        }
        this.failedImport = true
        const remaining = plan.filter(
          (entry) => owner.importing === entry.ticket || !inventory.projects.some((p) => p.projectId === entry.id),
        )
        if (remaining.length) {
          // Stage each stream once: only the final compressed sizes match the wire payload.
          const dir = await mkdtemp(join(this.appRoot, "upload-"))
          try {
            const packages = []
            let totalBytes = 0
            for (const [index, entry] of remaining.entries()) {
              const book = local.find((b) => b.projectId === entry.id)
              if (!book?.workspaceRootRef) throw new Error("待迁移的本地书籍缺失，未释放编辑权")
              this.progress({
                percent: 10 + Math.floor((5 * index) / remaining.length),
                label: `正在打包 ${String(index + 1)}/${String(remaining.length)}《${book.displayName}》，计算总大小…`,
              })
              const path = join(dir, `${String(index)}.gz`)
              await pipeline(
                streamAccountBook(book.workspaceRootRef, join(this.appRoot, "projects", entry.id), entry.id),
                createWriteStream(path, { flags: "wx", mode: 0o600 }),
              )
              const { size } = await stat(path)
              if (!size || size > 768 * 1024 ** 2)
                throw new Error(`《${book.displayName}》压缩包为空或超过 768 MiB 上限`)
              totalBytes += size
              packages.push({ book, entry, path, size })
            }
            let completed = 0
            for (const [index, item] of packages.entries()) {
              const report = (offset: number, bytesPerSecond: number | null, verifying: boolean) => {
                const uploadedBytes = completed + offset
                upload = { uploadedBytes, totalBytes, bytesPerSecond, verifying }
                this.progress({
                  percent: 15 + Math.floor((78 * uploadedBytes) / totalBytes),
                  upload,
                  label: `${verifying ? "服务器正在校验并恢复" : "正在上传"} ${String(index + 1)}/${String(packages.length)}《${item.book.displayName}》`,
                })
              }
              await this.upload(item.book, item.entry, item.path, item.size, report)
              completed += item.size
            }
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        }
        const listing = await this.rpc({
          protocolVersion: PROTOCOL_VERSION,
          requestId: randomUUID(),
          method: "project.list",
          payload: {},
        })
        if (!listing.ok) throw new Error(listing.error.message)
        const remote = (listing.data as Listing).projects
        for (const item of plan)
          if (!remote.some((p) => p.projectId === item.id)) throw new Error("服务器书架未确认迁移项目")
        await this.vault.set(marker, "ready")
        await this.vault.remove(pending)
        this.failedImport = false
      } else {
        const result = await this.rpc({
          protocolVersion: PROTOCOL_VERSION,
          requestId: randomUUID(),
          method: "project.list",
          payload: {},
        })
        if (!result.ok) throw new Error(result.error.message)
      }
      this.progress({ percent: 96, label: "等待服务器确认写入", ...(upload ? { upload } : {}) })
      const receipt = await this.post<{ version: number; released?: unknown }>("writer/checkpoint")
      if (receipt.released !== false || !Number.isSafeInteger(receipt.version) || receipt.version <= owner.version)
        throw new Error("未收到服务器版本确认")
      this.unconfirmedTransfer = false
      this.state = "active"
      this.requested = owner.requested
    } catch (error) {
      if (error instanceof DeferredBooks) this.unconfirmedTransfer = false
      throw error
    } finally {
      this.switching = false
    }
  }
  private async upload(
    book: DesktopBookEntry,
    entry: { id: string; ticket: string; replaceId?: string },
    path: string,
    size: number,
    report: (offset: number, rate: number | null, verifying: boolean) => void,
  ) {
    const digest = createHash("sha256")
    let offset = 0
    const samples = [{ time: performance.now(), bytes: 0 }]
    const update = () => {
      const now = performance.now()
      while (samples.length > 1 && (samples[1]?.time ?? now) <= now - 6000) samples.shift()
      const first = samples[0]
      const last = samples.at(-1)
      const stalled = last && now - last.time >= 10000
      const rate = first && offset ? ((offset - first.bytes) * 1000) / Math.max(1, now - first.time) : null
      report(offset, stalled ? 0 : rate, false)
    }
    update()
    const timer = setInterval(update, 1000)
    try {
      for await (const part of createReadStream(path, { highWaterMark: 1024 ** 2 })) {
        const chunk = Buffer.from(part as Uint8Array)
        const ack = await this.post<{ offset: number }>("writer/chunk", chunk, {
          "x-import-id": entry.ticket,
          "x-import-offset": String(offset),
          "x-import-sha256": createHash("sha256").update(chunk).digest("hex"),
        })
        if (ack.offset !== offset + chunk.length) throw new Error("服务器分块确认失败")
        offset = ack.offset
        digest.update(chunk)
        samples.push({ time: performance.now(), bytes: offset })
        update()
      }
    } finally {
      clearInterval(timer)
    }
    if (offset !== size) throw new Error("实际上传大小与书籍包不一致")
    report(offset, null, true)
    const receipt = await this.post<{ projectId: string }>(
      "writer/commit",
      {
        projectId: entry.id,
        bookId: book.bookId,
        replaceId: entry.replaceId,
        bytes: offset,
        sha256: digest.digest("hex"),
      },
      { "x-import-id": entry.ticket },
    )
    if (receipt.projectId !== entry.id) throw new Error("整书恢复未确认")
  }
  public async checkpoint(release: boolean, automatic = false) {
    if (this.unconfirmedTransfer) throw new Error("服务器未确认同步，请在此设备重试后交接")
    if (this.pending || this.switching || this.failedImport) throw new Error("仍有操作或迁移未完成，编辑权未释放")
    if (!this.generation) {
      if (release) {
        await this.cancelTakeover()
        return
      }
      throw new Error("本机尚未取得编辑权")
    }
    this.switching = true
    try {
      if (this.hooks.replica && this.state === "active") {
        await this.hooks.localBarrier()
        await this.reconcileBooks(!automatic)
        await this.hooks.localBarrier()
      }
      if (automatic) this.confirmingHandoff = true
      const receipt = await this.post<{ version: number; released: boolean }>(
        automatic ? "writer/handoff" : release ? "writer/release" : "writer/checkpoint",
      )
      if (receipt.released !== release || !Number.isSafeInteger(receipt.version)) throw new Error("缺少服务器确认")
      if (release) {
        this.state = "released"
        this.generation = ""
        this.requested = false
        this.confirmingHandoff = false
      }
    } catch (cause) {
      if (release) {
        const status = await this.post<Claim>("writer/status").catch(() => undefined)
        if (this.confirmingHandoff) {
          if (!status) {
            this.state = "preparing"
            throw new Error("正在核实交接回执，已暂停编辑")
          }
          this.confirmingHandoff = false
          if (status.owned && status.generation === this.generation) {
            this.state = "active"
            this.requested = status.requested
          }
        }
        if (status && (!status.owned || status.generation !== this.generation)) {
          this.state = "waiting"
          this.generation = ""
          this.waiting = false
        }
      }
      throw cause
    } finally {
      this.switching = false
    }
  }
}
