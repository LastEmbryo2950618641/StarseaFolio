export type WebSession = Readonly<{
  apiBaseUrl: string
  apiToken: string
  accountId?: string
  accountName?: string
  avatarDataUrl?: string
  booksRoot?: string
  /** Anonymous Web account password cached locally for key derivation and auto re-auth. */
  password?: string
  keySalt?: string
  publicKey?: string
  keyVersion?: number
  encryptedApiKeys?: Readonly<Record<string, string>>
  anonymous?: boolean
  /** Android local preview talks to the machine backend and does not use web accounts. */
  offlinePreview?: boolean
  localAndroid?: boolean
}>

const STORAGE_KEY = "worldseed.web.session.v1"

const legacyApiBase = "https://nikoniko.cn/worldseed"

// Production serves the SPA and the account gate on the same HTTPS origin.
// Local HTTP dev servers without a reverse proxy still use the public API.
const publicApiBase = typeof window !== "undefined" && window.location.protocol === "https:"
  ? `${window.location.origin}/worldseed`
  : legacyApiBase

/** Logged-out web never falls back to the shared service token. */
export const DEFAULT_WEB_SESSION: WebSession = {
  apiBaseUrl: publicApiBase,
  apiToken: "",
}

const androidApp = import.meta.env.MODE === "android-apk"
const previewApiBase = import.meta.env.VITE_WORLDSEED_API_BASE_URL as string | undefined
const previewSession: WebSession | undefined = previewApiBase === undefined || previewApiBase.trim().length === 0
  ? undefined
  : {
    apiBaseUrl: new URL(previewApiBase, window.location.origin).href.replace(/\/+$/u, ""),
    apiToken: "",
    offlinePreview: true,
  }

const androidSession = androidApp ? readAndroidSession() : undefined

/** Web login is only rendered for the public browser app. */
export const webAccountsEnabled = !androidApp && previewSession === undefined

function readAndroidSession(): WebSession | undefined {
  if (window.location.protocol !== "http:" || window.location.hostname !== "127.0.0.1") return
  const params = new URLSearchParams(window.location.hash.slice(1))
  const token = params.get("local-session")
  const booksRoot = params.get("books-root")
  if (token === null || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return
  if (booksRoot === null || !booksRoot.startsWith("/") || !booksRoot.endsWith("/books")) return
  // Keep the process-scoped token in memory and out of WebView history and storage.
  window.history.replaceState(null, "", window.location.pathname)
  return { apiBaseUrl: window.location.origin, apiToken: token, booksRoot, localAndroid: true }
}

/** 服务端书籍根目录（与 mobile / 部署约定一致）。 */
export const DEFAULT_BOOKS_ROOT = (import.meta.env.VITE_WORLDSEED_BOOKS_ROOT as string | undefined) ?? "/var/lib/worldseed/books"

export function modelCredentialScope(session: WebSession): string {
  return session.accountId === undefined ? session.apiBaseUrl : `${session.apiBaseUrl}\u0000${session.accountId}`
}

export function loadWebSession(): WebSession {
  if (androidApp) {
    if (androidSession === undefined) throw new Error("本机创作台会话无法建立，请重新打开应用。")
    return androidSession
  }
  if (previewSession !== undefined) return previewSession
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return DEFAULT_WEB_SESSION
    const parsed = JSON.parse(raw) as Partial<WebSession>
    const apiBaseUrl = typeof parsed.apiBaseUrl === "string" && parsed.apiBaseUrl.trim().length > 0
      ? parsed.apiBaseUrl.trim().replace(/\/+$/u, "")
      : DEFAULT_WEB_SESSION.apiBaseUrl
    // Only migrate the old default on the existing deployment's alternate origin.
    // A different host must never inherit credentials meant for the public API.
    const legacyOnIp = apiBaseUrl === legacyApiBase && publicApiBase === "https://111.229.32.85/worldseed"
    return accountSession(parsed, legacyOnIp ? publicApiBase : apiBaseUrl)
  } catch {
    return DEFAULT_WEB_SESSION
  }
}

export function saveWebSession(session: WebSession): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    apiBaseUrl: session.apiBaseUrl.trim().replace(/\/+$/u, ""),
    apiToken: session.apiToken.trim(),
    accountId: session.accountId ?? "",
    accountName: session.accountName ?? "",
    avatarDataUrl: session.avatarDataUrl ?? "",
    booksRoot: session.booksRoot ?? "",
    password: session.password ?? "",
    keySalt: session.keySalt ?? "",
    publicKey: session.publicKey ?? "",
    keyVersion: session.keyVersion ?? 1,
    encryptedApiKeys: session.encryptedApiKeys ?? {},
    anonymous: session.anonymous === true,
  }))
}

/** Allocate a random isolated server account for anonymous Web visitors. */
export async function ensureAnonymousSession(): Promise<WebSession> {
  const existing = loadWebSession()
  if (existing.apiToken.length > 0 || existing.offlinePreview === true || existing.localAndroid === true) return existing
  const response = await fetch(`${DEFAULT_WEB_SESSION.apiBaseUrl}/auth/anonymous`, { method: "POST" })
  if (!response.ok) throw new Error("无法分配临时账户，请稍后重试")
  const body = await response.json() as Partial<WebSession> & { error?: string }
  if (typeof body.apiToken !== "string" || typeof body.accountId !== "string"
    || typeof body.booksRoot !== "string" || typeof body.password !== "string") {
    throw new Error(body.error ?? "临时账户响应无效")
  }
  const session: WebSession = {
    apiBaseUrl: DEFAULT_WEB_SESSION.apiBaseUrl,
    apiToken: body.apiToken,
    accountId: body.accountId,
    accountName: body.accountName,
    avatarDataUrl: body.avatarDataUrl,
    booksRoot: body.booksRoot,
    password: body.password,
    keySalt: body.keySalt,
    publicKey: body.publicKey,
    keyVersion: body.keyVersion,
    encryptedApiKeys: body.encryptedApiKeys ?? {},
    anonymous: true,
  }
  saveWebSession(session)
  return session
}

export function clearWebSession(): void {
  localStorage.removeItem(STORAGE_KEY)
}

function accountSession(parsed: Partial<WebSession>, apiBaseUrl: string): WebSession {
  const accountId = typeof parsed.accountId === "string" ? parsed.accountId.trim() : ""
  const apiToken = typeof parsed.apiToken === "string" ? parsed.apiToken.trim() : ""
  const booksRoot = typeof parsed.booksRoot === "string" ? parsed.booksRoot.trim() : ""
  const accountName = typeof parsed.accountName === "string" ? parsed.accountName.trim() : ""
  const avatarDataUrl = typeof parsed.avatarDataUrl === "string" ? parsed.avatarDataUrl : ""
  if (!/^[0-9a-f]{16}$/u.test(accountId) || apiToken.length < 20 || !isAccountBooksRoot(booksRoot)) {
    return { apiBaseUrl, apiToken: "" }
  }
  return {
    apiBaseUrl,
    apiToken,
    accountId,
    booksRoot,
    ...(accountName.length > 0 ? { accountName } : {}),
    ...(avatarDataUrl.startsWith("data:image/") ? { avatarDataUrl } : {}),
    ...(typeof parsed.password === "string" && parsed.password.length > 0 ? { password: parsed.password } : {}),
    ...(typeof parsed.keySalt === "string" ? { keySalt: parsed.keySalt } : {}),
    ...(typeof parsed.publicKey === "string" ? { publicKey: parsed.publicKey } : {}),
    ...(typeof parsed.keyVersion === "number" ? { keyVersion: parsed.keyVersion } : {}),
    ...(parsed.encryptedApiKeys !== undefined && typeof parsed.encryptedApiKeys === "object"
      ? { encryptedApiKeys: parsed.encryptedApiKeys } : {}),
    ...(parsed.anonymous === true ? { anonymous: true } : {}),
  }
}

function isAccountBooksRoot(value: string): boolean {
  if (!value.startsWith("/") || value.includes("..") || value.includes("\0")) return false
  return /\/accounts\/[0-9a-f]{16}$/u.test(value)
}

export function allocateBookWorkspaceRef(booksRoot: string = DEFAULT_BOOKS_ROOT): string {
  const adjectives = ["amber", "azure", "calm", "cedar", "dawn", "ember", "golden", "misty", "quiet", "silver"]
  const nouns = ["atlas", "bridge", "chapter", "harbor", "ledger", "quill", "river", "studio", "voyage", "window"]
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)] ?? "amber"
  const noun = nouns[Math.floor(Math.random() * nouns.length)] ?? "atlas"
  const suffix = Math.random().toString(16).slice(2, 6)
  const root = booksRoot.replace(/\/+$/u, "")
  return `${root}/${adj}-${noun}-${suffix}`
}
