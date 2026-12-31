import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"

import type {
  SavedDesktopAccount,
  DesktopAccountState,
  DesktopModelProfiles,
  DesktopSyncConflict,
  DesktopSyncProgress,
  DesktopSyncStatus,
} from "@starseafolio/contracts"
import { deriveKeyPairFromPassword } from "../../../../common/web/server/crypto.mjs"
import type { FileCredentialVault } from "./credential-vault.js"
import { AccountLibrary, type LibraryHooks } from "./account-library.js"
import { DesktopSyncService, type DesktopAccountRuntime, type DesktopBookEntry, type DesktopSyncOutcome } from "./sync-service.js"

const DEFAULT_API_BASE_URL = process.env.STARSEA_API_BASE_URL?.trim() || "https://nikoniko.cn/worldseed"
const SYNC_INTERVAL_MS = 15_000
const PASSWORD_VAULT_REF = "desktop:account:password"

type PersistedState = Readonly<{
  mode: "local" | "account"
  hasChosenMode: boolean
  apiBaseUrl: string
  accountId?: string
  accountName?: string
  avatarDataUrl?: string
  keySalt?: string
  publicKey?: string
  keyVersion?: number
  encryptedApiKeys?: Record<string, string>
}>

type AuthResult = Readonly<{
  apiToken: string
  accountId: string
  accountName: string
  avatarDataUrl: string
  booksRoot: string
  keySalt: string
  publicKey: string
  keyVersion: number
  encryptedApiKeys: Record<string, string>
  password?: string
}>

type Remembered = Pick<AuthResult, "accountId" | "accountName" | "avatarDataUrl" | "booksRoot" | "publicKey" | "apiToken">

export class DesktopAccountService {
  private readonly sessions: FileCredentialVault
  private remembered: Remembered[] = []

  private async remember(entries: Remembered[]) {
    await this.sessions.set(this.baseUrl(), JSON.stringify(entries))
    this.remembered = entries
  }

  private savedAccounts(): SavedDesktopAccount[] {
    return this.remembered.map(({ accountId, accountName, avatarDataUrl, apiToken }) => ({
      accountId, accountName, avatarDataUrl, needsLogin: !apiToken,
    }))
  }

  private async validateSaved(id: string): Promise<AuthResult> {
    const entry = this.remembered.find(item => item.accountId === id)
    if (!entry?.apiToken) throw new Error("请重新登录此账号")
    const response = await fetch(`${this.baseUrl()}/sync/key-context`, {
      headers: { Authorization: `Bearer ${entry.apiToken}` }, redirect: "error", signal: AbortSignal.timeout(15000),
    })
    if (response.status === 401) {
      await this.remember(this.remembered.map(item => item === entry ? { ...entry, apiToken: "" } : item))
      this.emit()
      throw new Error("登录已失效，请重新登录此账号")
    }
    if (!response.ok) throw new Error("暂时无法验证账号，请稍后重试")
    const context = await response.json() as Pick<AuthResult, "keySalt" | "publicKey" | "keyVersion" | "encryptedApiKeys">
    if (!context.publicKey || context.publicKey !== entry.publicKey) throw new Error("账号认证信息已变更，请重新登录")
    return { ...entry, keySalt: context.keySalt, keyVersion: context.keyVersion, encryptedApiKeys: context.encryptedApiKeys }
  }

  public async resume(id: string) {
    if (this.persisted.mode === "account" && this.apiToken && this.persisted.accountId === id) return this.getState()
    const result = await this.validateSaved(id)
    await this.leaveCloud()
    await this.applyAuth(result)
    this.autoLoginOk = true
    void this.runSync(true)
    return this.getState()
  }

  public async forget(id: string) {
    if (this.persisted.mode === "account" && id === this.persisted.accountId) throw new Error("请先退出当前账号")
    const entry = this.remembered.find(item => item.accountId === id)
    if (!entry) throw new Error("找不到已保存的账号")
    await this.remember(this.remembered.filter(item => item !== entry))
    this.emit()
    if (entry.apiToken) await fetch(`${this.baseUrl()}/auth/logout`, {
      method: "POST", headers: { Authorization: `Bearer ${entry.apiToken}` }, redirect: "error", signal: AbortSignal.timeout(5000),
    }).catch(() => undefined)
    return this.getState()
  }
  private readonly stateFile: string
  private readonly syncService: DesktopSyncService
  private persisted: PersistedState
  private apiToken = ""
  private autoLoginOk = false
  private syncStatus: DesktopSyncStatus = "idle"
  private syncProgress: DesktopSyncProgress | undefined
  private syncStartedAtMs: number | undefined
  private syncVisible = false
  private syncInFlight: Promise<void> | undefined
  private syncMessage: string | undefined
  private lastSyncAtMs: number | undefined
  private conflicts: readonly DesktopSyncConflict[] = []
  private timer: NodeJS.Timeout | undefined
  private readonly listeners = new Set<(state: DesktopAccountState) => void>()

  public constructor(
    private readonly applicationDataRoot: string,
    private readonly vault: FileCredentialVault,
    readModelProfiles: () => Promise<DesktopModelProfiles>,
    private readonly defaultApiBaseUrl: string = DEFAULT_API_BASE_URL,
    readBookList?: () => Promise<readonly DesktopBookEntry[]>,
    hooks?: LibraryHooks,
  ) {
    if (hooks && readBookList) this.library = new AccountLibrary(applicationDataRoot,vault,()=>this.runtimeAccount(),readBookList,hooks,progress=>{
      this.syncProgress=progress
      this.emit()
    })
    this.sessions = vault.accountSessions()
    this.stateFile = join(applicationDataRoot, "account-state.json")
    this.persisted = {
      mode: "local",
      hasChosenMode: false,
      apiBaseUrl: this.defaultApiBaseUrl,
    }
    this.syncService = new DesktopSyncService(
      applicationDataRoot,
      vault,
      () => this.runtimeAccount(),
      readModelProfiles,
      (encryptedApiKeys) => {
        this.persisted = { ...this.persisted, encryptedApiKeys }
        void this.save(this.persisted)
      },
      (progress) => {
        if (!this.syncVisible) return
        this.syncProgress = progress
        this.emit()
      },
      readBookList,
    )
  }

  private readonly library?: AccountLibrary
  private booksRoot = ""
  public get cloud() { return this.persisted.mode === "account" ? this.library : undefined }

  public async writer(action:"request"|"release") {
    const library = this.cloud
    if (!library || this.syncInFlight) throw new Error("当前正在同步或不是账号模式")
    if (action === "release") {
      try {
        await library.checkpoint(true)
        await this.selectLocal()
      } catch (error) {
        this.applyOutcome({status:"error",message:error instanceof Error ? error.message : "未确认编辑权交接"})
        throw error
      }
    } else await this.runSync(true,true)
    return this.getState()
  }

  public getState(): DesktopAccountState {
    return {
      ...(this.cloud ? { writerState:this.cloud.state,handoffRequested:this.cloud.requested,takeoverPending:this.cloud.takeoverPending,cloudRoot:this.cloud.root } : {}),
      mode: this.persisted.mode,
      savedAccounts: this.savedAccounts(),
      hasChosenMode: this.persisted.hasChosenMode,
      ...(this.persisted.accountId === undefined ? {} : { accountId: this.persisted.accountId }),
      ...(this.persisted.accountName === undefined ? {} : { accountName: this.persisted.accountName }),
      ...(this.persisted.avatarDataUrl === undefined ? {} : { avatarDataUrl: this.persisted.avatarDataUrl }),
      ...(this.persisted.keyVersion === undefined ? {} : { keyVersion: this.persisted.keyVersion }),
      autoLoginOk: this.autoLoginOk,
      syncStatus: this.syncStatus,
      ...(this.syncProgress === undefined ? {} : { syncProgress: this.syncProgress }),
      ...(this.syncStartedAtMs === undefined ? {} : { syncStartedAtMs: this.syncStartedAtMs }),
      ...(this.syncMessage === undefined ? {} : { syncMessage: this.syncMessage }),
      ...(this.lastSyncAtMs === undefined ? {} : { lastSyncAtMs: this.lastSyncAtMs }),
      ...(this.conflicts.length === 0 ? {} : { conflicts: this.conflicts }),
    }
  }

  public onUpdate(listener: (state: DesktopAccountState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  public async init(): Promise<void> {
    this.persisted = await this.load()
    const { accountId, accountName, avatarDataUrl, mode } = this.persisted
    const stored = await this.sessions.get(this.baseUrl()).catch(() => undefined)
    if (stored) this.remembered = JSON.parse(stored) as Remembered[]
    // Older versions cleared the password on entering local mode. Never infer a session from a name.
    if (!stored && accountId && accountName) {
      this.remembered = [{ accountId, accountName, avatarDataUrl: avatarDataUrl ?? "", booksRoot: "", publicKey: "", apiToken: "" }]
    }
    if (mode === "account" && accountId && accountName) {
      try {
        if (this.remembered.some(item => item.accountId === accountId && item.apiToken)) {
          await this.applyAuth(await this.validateSaved(accountId))
        } else {
          const password = !stored ? await this.vault.get(PASSWORD_VAULT_REF) : undefined
          if (!password) throw new Error("请重新登录")
          const result = await this.postAuth("auto-login", { account: accountName, password })
          if (result.accountId !== accountId) throw new Error("账号不匹配")
          await this.applyAuth(result, password)
        }
        this.autoLoginOk = true
      } catch {
        this.autoLoginOk = false
        this.syncStatus = "offline"
        this.syncMessage = "自动登录失败，请返回本地模式后选择账号重试。"
      }
    }
    this.startTimer()
    this.emit()
    if (this.apiToken.length > 0) void this.runSync(true)
  }

  public async captcha(): Promise<Readonly<{ id: string, image: string }>> {
    const response = await fetch(`${this.baseUrl()}/auth/captcha`)
    if (!response.ok) throw new Error("验证码获取失败")
    return response.json() as Promise<Readonly<{ id: string, image: string }>>
  }

  public async emailCode(email: unknown): Promise<void> {
    const response = await fetch(`${this.baseUrl()}/auth/email-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(payload.error ?? "验证码发送失败")
    }
  }

  public async login(input: Readonly<{
    account: string
    password: string
    captchaId: string
    captchaCode: string
  }>): Promise<DesktopAccountState> {
    const result = await this.postAuth("login", input)
    await this.leaveCloud()
    await this.applyAuth(result, input.password)
    this.autoLoginOk = true
    this.emit()
    void this.runSync(true)
    return this.getState()
  }

  public async register(input: Readonly<{
    account: string
    password: string
    captchaId: string
    captchaCode: string
    email?: string
    emailCode?: string
    avatarDataUrl?: string
  }>): Promise<DesktopAccountState> {
    const result = await this.postAuth("register", input)
    await this.leaveCloud()
    await this.applyAuth(result, input.password)
    this.autoLoginOk = true
    this.emit()
    void this.runSync(true)
    return this.getState()
  }

  private async leaveCloud() {
    if (this.syncInFlight && this.cloud) throw new Error("同步尚未结束，请稍后再切换")
    if (this.cloud && this.apiToken && this.cloud.state!=="released") {
      try { await this.cloud.checkpoint(true) } finally { this.emit() }
    }
  }

  public async selectLocal(): Promise<DesktopAccountState> {
    await this.leaveCloud()
    await this.remember(this.remembered)
    this.persisted = { mode: "local", hasChosenMode: true, apiBaseUrl: this.baseUrl() }
    this.booksRoot = ""
    this.lastSyncAtMs = undefined
    this.apiToken = ""
    this.autoLoginOk = false
    this.syncStatus = "idle"
    this.syncProgress = undefined
    this.syncStartedAtMs = undefined
    this.syncVisible = false
    this.syncMessage = undefined
    this.conflicts = []
    await this.vault.remove(PASSWORD_VAULT_REF).catch(() => undefined)
    await this.save(this.persisted)
    this.emit()
    return this.getState()
  }

  public async logout(): Promise<DesktopAccountState> {
    await this.leaveCloud()
    if (this.apiToken.length > 0) {
      await fetch(`${this.baseUrl()}/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiToken}` },
      }).catch(() => undefined)
    }
    this.remembered = this.remembered.filter(item => item.accountId !== this.persisted.accountId)
    return this.selectLocal()
  }

  public async changePassword(input: Readonly<{
    oldPassword: string
    newPassword: string
  }>): Promise<DesktopAccountState> {
    if (this.apiToken.length === 0) throw new Error("尚未登录账户")
    const response = await fetch(`${this.baseUrl()}/auth/password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${this.apiToken}`,
        ...this.cloud?.headers(),
      },
      body: JSON.stringify(input),
    })
    const body = await response.json() as AuthResult & { error?: string }
    if (!response.ok) throw new Error(body.error ?? "修改密码失败")
    await this.applyAuth(body, input.newPassword)
    this.autoLoginOk = true
    this.emit()
    void this.runSync(true)
    return this.getState()
  }

  public async triggerSync(): Promise<DesktopAccountState> {
    await this.runSync(true)
    return this.getState()
  }

  public async resolveConflict(choice: "local" | "remote"): Promise<DesktopAccountState> {
    if (this.cloud) throw new Error("账号书库以服务器为准，不允许用旧快照覆盖")
    const outcome = await this.syncService.resolveConflict(choice)
    this.applyOutcome(outcome)
    return this.getState()
  }

  public async downloadSession(sessionId: string): Promise<string | undefined> {
    return this.syncService.downloadSession(sessionId)
  }

  public runtimeAccount(): DesktopAccountRuntime | undefined {
    if (this.apiToken.length === 0 || this.persisted.accountId === undefined
      || this.persisted.keySalt === undefined || this.persisted.publicKey === undefined) {
      return undefined
    }
    return {
      apiBaseUrl: this.baseUrl(),
      apiToken: this.apiToken,
      accountId: this.persisted.accountId,
      ...(this.persisted.accountName === undefined ? {} : { accountName: this.persisted.accountName }),
      keySalt: this.persisted.keySalt,
      publicKey: this.persisted.publicKey,
      keyVersion: this.persisted.keyVersion ?? 1,
      encryptedApiKeys: this.persisted.encryptedApiKeys ?? {},
    }
  }

  private baseUrl(): string {
    return this.persisted.apiBaseUrl.replace(/\/+$/u, "")
  }

  private async postAuth(route: string, body: Record<string, unknown>): Promise<AuthResult> {
    const response = await fetch(`${this.baseUrl()}/auth/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const payload = await response.json() as AuthResult & { error?: string }
    if (!response.ok) throw new Error(payload.error ?? "账户认证失败")
    return payload
  }

  private async applyAuth(result: AuthResult, password?: string): Promise<void> {
    if (password !== undefined && result.keySalt.length > 0) {
      const pair = await deriveKeyPairFromPassword(password, result.keySalt)
      if (pair.publicKeyBase64 !== result.publicKey) throw new Error("本地密钥派生与服务端公钥不一致")
    }
    const { accountId, accountName, avatarDataUrl, booksRoot, publicKey, apiToken } = result
    if (!apiToken || !accountId || !accountName || !booksRoot) throw new Error("服务器未返回完整的账号信息")
    await this.remember([{ accountId, accountName, avatarDataUrl, booksRoot, publicKey, apiToken }, ...this.remembered.filter(item => item.accountId !== accountId)])
    if (this.persisted.accountId !== accountId) {
      this.lastSyncAtMs = undefined
      this.syncMessage = undefined
      this.conflicts = []
    }
    this.booksRoot = result.booksRoot
    this.apiToken = result.apiToken
    this.persisted = {
      mode: "account",
      hasChosenMode: true,
      apiBaseUrl: this.baseUrl(),
      accountId: result.accountId,
      accountName: result.accountName,
      avatarDataUrl: result.avatarDataUrl,
      keySalt: result.keySalt,
      publicKey: result.publicKey,
      keyVersion: result.keyVersion,
      encryptedApiKeys: result.encryptedApiKeys ?? {},
    }
    if (this.library) await this.vault.remove(PASSWORD_VAULT_REF)
    else if (password !== undefined) await this.vault.set(PASSWORD_VAULT_REF, password)
    await this.save(this.persisted)
  }

  private async runSync(visible = true,request = false): Promise<void> {
    if (this.persisted.mode !== "account" || this.apiToken.length === 0) return
    if (this.syncInFlight !== undefined) {
      if (visible && !this.syncVisible) {
        this.syncVisible = true
        this.syncStartedAtMs = Date.now()
        this.syncProgress = { percent: 0, label: "准备同步" }
        this.emit()
      }
      await this.syncInFlight
      return
    }
    this.syncVisible = visible
    this.syncProgress = visible ? { percent: 0, label: "准备同步" } : undefined
    this.syncStartedAtMs = visible ? Date.now() : undefined
    this.syncStatus = "syncing"
    this.emit()
    const library=this.cloud
    const task = library ? (async()=>{
      try {
        if (library.state === "active") await library.checkpoint(false)
        else await library.connect(this.booksRoot,request)
        this.applyOutcome({status:"synced",lastSyncAtMs:Date.now()})
      } catch (error) {
        this.applyOutcome({status:library.takeoverPending ? "idle" : "error",message:error instanceof Error ? error.message : "服务器同步失败"})
      }
    })() : this.syncService.run().then((outcome) => this.applyOutcome(outcome))
    this.syncInFlight = task
    try {
      await task
    } finally {
      this.syncInFlight = undefined
      this.syncVisible = false
    }
  }

  private applyOutcome(outcome: DesktopSyncOutcome): void {
    if (outcome.status === "syncing") return
    this.syncStatus = outcome.status
    this.syncMessage = outcome.message
    this.conflicts = outcome.conflicts ?? []
    if (outcome.lastSyncAtMs !== undefined) this.lastSyncAtMs = outcome.lastSyncAtMs
    this.syncProgress = outcome.status === "synced" && this.syncVisible
      ? { ...this.syncProgress, percent: 100, label: "同步完成" }
      : undefined
    this.emit()
  }

  private localEpoch = 0
  private uploadedEpoch = 0
  public markLocalChange() {
    if (this.cloud?.state !== "active") return
    this.localEpoch++
    if (!this.syncVisible && this.syncStatus === "synced") this.applyOutcome({status:"idle",message:"本机修改等待上传"})
  }
  private flushBackground(library: AccountLibrary) {
    const epoch=this.localEpoch
    const task=library.syncLocalChanges().then(()=>{
      this.uploadedEpoch=epoch
      if (this.localEpoch===epoch) this.applyOutcome({status:"synced",lastSyncAtMs:Date.now()})
      else this.applyOutcome({status:"idle",message:"有新的本机修改等待同步"})
    }).catch((e:unknown)=>this.applyOutcome({status:"error",message:e instanceof Error?e.message:"本机变更尚未上传"}))
    this.syncInFlight=task
    void task.finally(()=>{if(this.syncInFlight===task)this.syncInFlight=undefined})
  }

  private polling = false
  private handoffGuard?: (release: () => Promise<void>) => Promise<void>
  public setHandoffGuard(guard: NonNullable<typeof this.handoffGuard>) { this.handoffGuard = guard }

  public async pollWriter(): Promise<void> {
    const cloud = this.cloud, token = this.apiToken
    if (!cloud || !token || this.syncInFlight || this.polling) return
    this.polling = true
    try {
      const previous = cloud.state
      const ready = await cloud.poll()
      if (this.cloud !== cloud || this.apiToken !== token || this.syncInFlight) return
      if (previous === "preparing" && cloud.state === "released") {
        this.uploadedEpoch = this.localEpoch
        this.applyOutcome({ status: "synced", message: "已同步并交接，当前设备已暂停编辑。", lastSyncAtMs: Date.now() })
      } else if (ready) {
        await this.runSync(true, true)
      } else if (cloud.state === "active" && cloud.requested && this.handoffGuard) {
        this.applyOutcome({ status: "idle", message: "另一台设备已申请接管，正在同步并自动交接…" })
        await this.handoffGuard(async () => {
          if (this.cloud !== cloud || this.apiToken !== token || this.syncInFlight || cloud.state !== "active" || !cloud.requested) return
          await cloud.checkpoint(true, true)
          this.uploadedEpoch = this.localEpoch
          this.applyOutcome({ status: "synced", message: "已同步并交接，当前设备已暂停编辑。", lastSyncAtMs: Date.now() })
        })
      } else if (cloud.state === "active" && this.localEpoch !== this.uploadedEpoch) {
        this.emit()
        this.flushBackground(cloud)
      } else this.emit()
    } catch (error) {
      if (this.cloud !== cloud || this.apiToken !== token) return
      const message = error instanceof Error ? error.message : "连接中断，编辑权未释放"
      this.applyOutcome({status: "error", message: cloud.requested ? `${message}。将自动重试交接。` : message})
    } finally { this.polling = false }
  }

  private startTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (this.persisted.mode === "account" && this.apiToken.length > 0 && this.conflicts.length === 0) {
        const cloud=this.cloud
        if (!cloud) void this.runSync(false)
        else void this.pollWriter()
      }
    }, this.library ? 4000 : SYNC_INTERVAL_MS)
    this.timer.unref?.()
  }

  private emit(): void {
    const state = this.getState()
    for (const listener of this.listeners) listener(state)
  }

  private async load(): Promise<PersistedState> {
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, "utf8")) as Partial<PersistedState>
      return {
        mode: parsed.mode === "account" ? "account" : "local",
        hasChosenMode: parsed.hasChosenMode === true,
        apiBaseUrl: typeof parsed.apiBaseUrl === "string" && parsed.apiBaseUrl.trim().length > 0
          ? parsed.apiBaseUrl
          : this.defaultApiBaseUrl,
        ...(typeof parsed.accountId === "string" ? { accountId: parsed.accountId } : {}),
        ...(typeof parsed.accountName === "string" ? { accountName: parsed.accountName } : {}),
        ...(typeof parsed.avatarDataUrl === "string" ? { avatarDataUrl: parsed.avatarDataUrl } : {}),
        ...(typeof parsed.keySalt === "string" ? { keySalt: parsed.keySalt } : {}),
        ...(typeof parsed.publicKey === "string" ? { publicKey: parsed.publicKey } : {}),
        ...(typeof parsed.keyVersion === "number" ? { keyVersion: parsed.keyVersion } : {}),
        ...(parsed.encryptedApiKeys !== undefined && typeof parsed.encryptedApiKeys === "object"
          ? { encryptedApiKeys: parsed.encryptedApiKeys } : {}),
      }
    } catch {
      return { mode: "local", hasChosenMode: false, apiBaseUrl: this.defaultApiBaseUrl }
    }
  }

  private async save(state: PersistedState): Promise<void> {
    await mkdir(this.applicationDataRoot, { recursive: true })
    await writeFile(this.stateFile, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  }
}
