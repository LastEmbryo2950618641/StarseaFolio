import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"

import type {
  DesktopAccountState,
  DesktopModelProfiles,
  DesktopSyncConflict,
  DesktopSyncStatus,
} from "@starseafolio/contracts"
import { deriveKeyPairFromPassword } from "../../../../common/web/server/crypto.mjs"
import type { FileCredentialVault } from "./credential-vault.js"
import { DesktopSyncService, type DesktopAccountRuntime, type DesktopSyncOutcome } from "./sync-service.js"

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

export class DesktopAccountService {
  private readonly stateFile: string
  private readonly syncService: DesktopSyncService
  private persisted: PersistedState
  private apiToken = ""
  private autoLoginOk = false
  private syncStatus: DesktopSyncStatus = "idle"
  private syncMessage: string | undefined
  private lastSyncAtMs: number | undefined
  private conflicts: readonly DesktopSyncConflict[] = []
  private timer: NodeJS.Timeout | undefined
  private readonly listeners = new Set<(state: DesktopAccountState) => void>()

  public constructor(
    private readonly applicationDataRoot: string,
    private readonly vault: FileCredentialVault,
    readModelProfiles: () => Promise<DesktopModelProfiles>,
  ) {
    this.stateFile = join(applicationDataRoot, "account-state.json")
    this.persisted = {
      mode: "local",
      hasChosenMode: false,
      apiBaseUrl: DEFAULT_API_BASE_URL,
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
    )
  }

  public getState(): DesktopAccountState {
    return {
      mode: this.persisted.mode,
      hasChosenMode: this.persisted.hasChosenMode,
      ...(this.persisted.accountId === undefined ? {} : { accountId: this.persisted.accountId }),
      ...(this.persisted.accountName === undefined ? {} : { accountName: this.persisted.accountName }),
      ...(this.persisted.avatarDataUrl === undefined ? {} : { avatarDataUrl: this.persisted.avatarDataUrl }),
      ...(this.persisted.keyVersion === undefined ? {} : { keyVersion: this.persisted.keyVersion }),
      autoLoginOk: this.autoLoginOk,
      syncStatus: this.syncStatus,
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
    if (this.persisted.mode === "account") {
      const password = await this.vault.get(PASSWORD_VAULT_REF).catch(() => undefined)
      if (password !== undefined && this.persisted.accountName !== undefined) {
        try {
          const result = await this.postAuth("auto-login", {
            account: this.persisted.accountName,
            password,
          })
          await this.applyAuth(result, password)
          this.autoLoginOk = true
        } catch {
          this.autoLoginOk = false
          this.syncStatus = "offline"
          this.syncMessage = "自动登录失败，本地数据仍可正常使用，请重新登录账户"
        }
      }
    }
    this.startTimer()
    this.emit()
    if (this.apiToken.length > 0) void this.runSync()
  }

  public async captcha(): Promise<Readonly<{ id: string, image: string }>> {
    const response = await fetch(`${this.baseUrl()}/auth/captcha`)
    if (!response.ok) throw new Error("验证码获取失败")
    return response.json() as Promise<Readonly<{ id: string, image: string }>>
  }

  public async login(input: Readonly<{
    account: string
    password: string
    captchaId: string
    captchaCode: string
  }>): Promise<DesktopAccountState> {
    const result = await this.postAuth("login", input)
    await this.applyAuth(result, input.password)
    this.autoLoginOk = true
    this.emit()
    await this.runSync()
    return this.getState()
  }

  public async register(input: Readonly<{
    account: string
    password: string
    captchaId: string
    captchaCode: string
    avatarDataUrl?: string
  }>): Promise<DesktopAccountState> {
    const result = await this.postAuth("register", input)
    await this.applyAuth(result, input.password)
    this.autoLoginOk = true
    this.emit()
    await this.runSync()
    return this.getState()
  }

  public async selectLocal(): Promise<DesktopAccountState> {
    this.persisted = { ...this.persisted, mode: "local", hasChosenMode: true }
    this.apiToken = ""
    this.autoLoginOk = false
    this.syncStatus = "idle"
    this.syncMessage = undefined
    this.conflicts = []
    await this.vault.remove(PASSWORD_VAULT_REF).catch(() => undefined)
    await this.save(this.persisted)
    this.emit()
    return this.getState()
  }

  public async logout(): Promise<DesktopAccountState> {
    if (this.apiToken.length > 0) {
      await fetch(`${this.baseUrl()}/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiToken}` },
      }).catch(() => undefined)
    }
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
      },
      body: JSON.stringify(input),
    })
    const body = await response.json() as AuthResult & { error?: string }
    if (!response.ok) throw new Error(body.error ?? "修改密码失败")
    await this.applyAuth(body, input.newPassword)
    await this.vault.set(PASSWORD_VAULT_REF, input.newPassword)
    this.emit()
    await this.runSync()
    return this.getState()
  }

  public async triggerSync(): Promise<DesktopAccountState> {
    await this.runSync()
    return this.getState()
  }

  public async resolveConflict(choice: "local" | "remote"): Promise<DesktopAccountState> {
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

  private async applyAuth(result: AuthResult, password: string): Promise<void> {
    if (result.keySalt.length > 0) {
      const pair = await deriveKeyPairFromPassword(password, result.keySalt)
      if (pair.publicKeyBase64 !== result.publicKey) throw new Error("本地密钥派生与服务端公钥不一致")
    }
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
    await this.vault.set(PASSWORD_VAULT_REF, password)
    await this.save(this.persisted)
  }

  private async runSync(): Promise<void> {
    if (this.persisted.mode !== "account" || this.apiToken.length === 0) return
    this.syncStatus = "syncing"
    this.emit()
    const outcome = await this.syncService.run()
    this.applyOutcome(outcome)
  }

  private applyOutcome(outcome: DesktopSyncOutcome): void {
    this.syncStatus = outcome.status
    this.syncMessage = outcome.message
    this.conflicts = outcome.conflicts ?? []
    if (outcome.lastSyncAtMs !== undefined) this.lastSyncAtMs = outcome.lastSyncAtMs
    this.emit()
  }

  private startTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (this.persisted.mode === "account" && this.apiToken.length > 0 && this.conflicts.length === 0) {
        void this.runSync()
      }
    }, SYNC_INTERVAL_MS)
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
          : DEFAULT_API_BASE_URL,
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
      return { mode: "local", hasChosenMode: false, apiBaseUrl: DEFAULT_API_BASE_URL }
    }
  }

  private async save(state: PersistedState): Promise<void> {
    await mkdir(this.applicationDataRoot, { recursive: true })
    await writeFile(this.stateFile, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  }
}
