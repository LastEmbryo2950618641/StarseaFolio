import {
  PROTOCOL_VERSION,
  clientRequestSchema,
  clientResponseSchema,
  modelProfilesDraftSavePayloadSchema,
  modelProfilesSavePayloadSchema,
  type ClientRequest,
  type ClientResponse,
  type ModelListResult,
} from "@starseafolio/contracts"

import type { WorldseedBridge } from "@starseafolio/contracts"
import { chooseBrowserImage, readBrowserCover, saveBrowserCover } from "./browser-book-covers.js"
import { writerFetch } from "./account-writer.js"
import { browserModelCredentials } from "./browser-model-credentials.js"
import {
  allocateBookWorkspaceRef,
  DEFAULT_BOOKS_ROOT,
  modelCredentialScope,
  type WebSession,
} from "./session.js"
import {
  checkUpdate,
  type LocalIdentity,
  type RemoteManifest,
} from "./app-update-logic.js"

const ANDROID_UPDATE_URL = "/app-update/manifest"

/** Ask the native WebView for the installed APK identity (versionName / versionCode). */
function androidAppIdentity(session: WebSession): LocalIdentity {
  const value = window.prompt("starsea:app-update", JSON.stringify({ action: "identity", token: session.apiToken }))
  if (value === null) throw new Error("无法读取应用版本，请重新打开应用。")
  const result = JSON.parse(value) as { version?: string; buildNumber?: string; error?: string }
  if (result.error || !result.version || !result.buildNumber) throw new Error(result.error || "应用版本信息无效")
  return { productName: "星海余页 (StarseaFolio)", version: result.version, buildNumber: result.buildNumber }
}

/** Hand the download URL to the native layer, which opens it in the system browser. */
function androidOpenDownload(session: WebSession, downloadUrl: string): void {
  const value = window.prompt("starsea:app-update", JSON.stringify({ action: "open", token: session.apiToken, downloadUrl }))
  if (value === null) throw new Error("已取消打开下载")
  const result = JSON.parse(value) as { ok?: boolean; error?: string }
  if (result.error || result.ok !== true) throw new Error(result.error || "无法打开下载链接")
}

async function androidCheckUpdate(session: WebSession): Promise<Awaited<ReturnType<typeof checkUpdate>>> {
  const local = androidAppIdentity(session)
  return checkUpdate(local, async () => {
    const response = await fetch(ANDROID_UPDATE_URL, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    })
    if (!response.ok) throw new Error(`更新清单请求失败（HTTP ${String(response.status)}）`)
    return response.json()
  })
}

type DesktopModelProfile = Readonly<{
  id: string
  name: string
  baseUrl: string
  model: string
  credentialRef: string
  apiProtocol: "openai_chat_completions" | "openai_responses" | "anthropic_messages" | "gemini_generate_content"
  contextWindowTokens: number
  maxOutputTokens: number
  apiKey: string
  hasApiKey: boolean
  thinkingModeEnabled: boolean
  reasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  jsonModeEnabled: boolean
  jsonModeParameters?: string
  disableResponseStorage: boolean
  serviceTier: "auto" | "default" | "flex" | "priority" | "fast"
}>

type DesktopModelProfiles = Readonly<{
  profiles: readonly DesktopModelProfile[]
  activeProfileId: string
}>

type AppSettingsReadResult = Readonly<{
  defaultWorkDirectory: string
  workDirectories: readonly string[]
  activeWorkDirectory?: string
}>

function booksSettings(root: string): AppSettingsReadResult {
  return {
    defaultWorkDirectory: root,
    workDirectories: [root],
    activeWorkDirectory: root,
  }
}

function libraryRoot(session: WebSession): string {
  if (session.accountId !== undefined && session.booksRoot !== undefined && session.booksRoot.length > 0) return session.booksRoot
  if (session.offlinePreview === true || session.apiToken.trim().length > 0) return session.booksRoot ?? DEFAULT_BOOKS_ROOT
  return `${DEFAULT_BOOKS_ROOT}/accounts/signed-out`
}

function requireOwnedBooksRoot(session: WebSession): string {
  if (session.accountId !== undefined) {
    if (session.booksRoot === undefined || session.booksRoot.length === 0) throw new Error("请先登录")
    return session.booksRoot
  }
  if (session.offlinePreview === true || session.apiToken.trim().length > 0) return session.booksRoot ?? DEFAULT_BOOKS_ROOT
  throw new Error("请先登录")
}

async function remoteCover(session: WebSession, workspaceRootRef:string, dataUrl?:string) {
  const response=await writerFetch(session,"/cover",{method:"POST",headers:{Authorization:`Bearer ${session.apiToken}`,"content-type":"application/json"},body:JSON.stringify({workspaceRootRef,dataUrl})})
  const result=await response.json() as {dataUrl?:string;error?:string}
  if (!response.ok) throw new Error(result.error ?? "封面读取失败")
  return result.dataUrl
}

function coverStorageKey(session: WebSession, workspace: string): string {
  if (session.accountId !== undefined) return `${session.apiBaseUrl}\u0000${session.accountId}\u0000${workspace}`
  return `${session.apiBaseUrl}\u0000${workspace}`
}

async function asDesktopProfiles(raw: Readonly<{
  profiles: readonly Record<string, unknown>[]
  activeProfileId: string
}>, credentials: ReturnType<typeof browserModelCredentials>, session: WebSession): Promise<DesktopModelProfiles> {
  const profiles = await Promise.all(raw.profiles.map(async (profile) => {
    const id = typeof profile.id === "string" ? profile.id : "deepseek"
    const credentialRef = typeof profile.credentialRef === "string" ? profile.credentialRef : `model-profile:${id}`
    return {
      id,
      name: typeof profile.name === "string" ? profile.name : id,
      baseUrl: typeof profile.baseUrl === "string" ? profile.baseUrl : "https://api.deepseek.com",
      model: typeof profile.model === "string" ? profile.model : "deepseek-chat",
      credentialRef,
      apiProtocol: profile.apiProtocol === "openai_responses"
        ? "openai_responses" as const
        : profile.apiProtocol === "gemini_generate_content" ? "gemini_generate_content" as const
        : profile.apiProtocol === "anthropic_messages"
          ? "anthropic_messages" as const
          : "openai_chat_completions" as const,
      contextWindowTokens: typeof profile.contextWindowTokens === "number" ? profile.contextWindowTokens : 1_000_000,
      maxOutputTokens: typeof profile.maxOutputTokens === "number" ? profile.maxOutputTokens : 16_384,
      apiKey: "",
      hasApiKey: Boolean((await credentials.get(credentialRef))?.trim()) || session.encryptedApiKeys?.[credentialRef] !== undefined,
      thinkingModeEnabled: profile.thinkingModeEnabled !== false,
      reasoningEffort: (typeof profile.reasoningEffort === "string" ? profile.reasoningEffort : "high") as DesktopModelProfile["reasoningEffort"],
      jsonModeEnabled: profile.jsonModeEnabled !== false,
      ...(typeof profile.jsonModeParameters === "string" ? { jsonModeParameters: profile.jsonModeParameters } : {}),
      disableResponseStorage: profile.disableResponseStorage !== false,
      serviceTier: (typeof profile.serviceTier === "string" ? profile.serviceTier : "auto") as DesktopModelProfile["serviceTier"],
    }
  }))
  const firstProfile = profiles[0]
  if (firstProfile === undefined) throw new Error("模型配置为空，请先添加模型配置")
  const activeProfileId = profiles.some((profile) => profile.id === raw.activeProfileId)
    ? raw.activeProfileId
    : firstProfile.id
  return { profiles, activeProfileId }
}

/** Resolve the same credential reference used by the desktop vault, without changing model selection. */
async function resolveClientModel(session: WebSession, request: ClientRequest): Promise<ClientRequest> {
  const payload = request.payload
  if (payload === undefined || payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return request
  }
  if (!("model" in payload)) return request
  const model = (payload as Record<string, unknown>).model
  if (model === null || typeof model !== "object" || !("credentialRef" in model) || typeof model.credentialRef !== "string") return request
  const apiKey = await resolveApiKey(session, model.credentialRef, "apiKey" in model && typeof model.apiKey === "string" ? model.apiKey : undefined)
  return apiKey === undefined
    ? request
    : { ...request, payload: { ...payload, model: { ...model, apiKey } } }
}

/** Prefer a local key; when only a sealed server-held key exists, let the server hydrate it. */
async function resolveApiKey(session: WebSession, reference: string, supplied?: string): Promise<string | undefined> {
  const apiKey = supplied?.trim() || (await browserModelCredentials(modelCredentialScope(session)).get(reference))?.trim()
  if (apiKey) return apiKey
  if (session.publicKey !== undefined && session.encryptedApiKeys?.[reference] !== undefined) return undefined
  throw new Error("当前模型的 API Key 未保存在本机，请打开“模型配置”，填写 API Key 并保存后重试。")
}

async function postRpc(session: WebSession, request: ClientRequest): Promise<ClientResponse> {
  if (session.apiToken.trim().length === 0 && session.offlinePreview !== true) {
    if (request.method === "project.list") {
      return { protocolVersion: PROTOCOL_VERSION, requestId: request.requestId, ok: true, data: { projects: [] } }
    }
    throw new Error("请先登录")
  }
  const parsed = clientRequestSchema.parse(await resolveClientModel(session, request))
  const response = await writerFetch(session,"/rpc", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.apiToken}`,
    },
    body: JSON.stringify(parsed),
  })
  if (response.status === 401) {
    throw new Error(session.localAndroid === true ? "本机创作台会话已失效，请重新打开应用。" : "登录已失效，请重新登录")
  }
  const json: unknown = await response.json()
  return clientResponseSchema.parse(json)
}

// A prompt intercepted by the native WebView delegates only to Android's document picker.
// ZIP bytes stay in private storage until the user chooses a document URI.
function androidBookFile(session: WebSession, command: { action: "pick" } | { action: "save"; ticket: string; filename: string }): string {
  const value = window.prompt("starsea:book-document", JSON.stringify({ ...command, token: session.apiToken }))
  if (value === null) return "cancelled"
  const result = JSON.parse(value) as { value?: string; error?: string }
  if (!result.value || result.error) throw new Error(result.error || "系统文件选择器未返回结果")
  return result.value
}

async function rpcData<T>(session: WebSession, method: ClientRequest["method"], payload: unknown): Promise<T> {
  const response = await postRpc(session, {
    protocolVersion: PROTOCOL_VERSION,
    requestId: crypto.randomUUID(),
    method,
    payload,
  })
  if (!response.ok) {
    throw new Error(response.error.message)
  }
  return response.data as T
}

/**
 * Installs `window.worldseed` so the desktop renderer can run unchanged
 * against a remote HTTP backend.
 */
export function installHttpWorldseedBridge(session: WebSession): WorldseedBridge {
  const credentials = browserModelCredentials(modelCredentialScope(session))
  const root = libraryRoot(session)
  const bridge: WorldseedBridge = {
    defaultWorkDirectoryPath: root,
    ...(session.localAndroid === true ? {
      pickBookZip: async () => {
        const result = androidBookFile(session, { action: "pick" })
        return result === "cancelled" ? undefined : result
      },
      saveBookZip: async (ticket: string, filename: string) => {
        const result = androidBookFile(session, { action: "save", ticket, filename })
        if (result !== "saved" && result !== "cancelled") throw new Error("系统未确认 ZIP 已保存")
        return result
      },
    } : {}),
    invoke: async (request) => postRpc(session, request),
    continueBackendWait: async () => true,
    abandonBackendRequest: async () => true,
    onBackendWaitTimeout: () => () => undefined,
    readModelProfiles: async () => {
      const result = await rpcData<{
        profiles: readonly Record<string, unknown>[]
        activeProfileId: string
      }>(session, "model.profiles.read", {})
      return asDesktopProfiles(result, credentials, session)
    },
    saveModelProfiles: async (input) => {
      const drafts = modelProfilesDraftSavePayloadSchema.parse(input)
      // Send metadata only; the HTTP profile store deliberately does not store secrets.
      const result = await rpcData<{
        profiles: readonly Record<string, unknown>[]
        activeProfileId: string
      }>(session, "model.profiles.save", modelProfilesSavePayloadSchema.parse(drafts))
      for (const profile of drafts.profiles) {
        if (profile.apiKey.trim().length > 0) await credentials.set(profile.credentialRef, profile.apiKey.trim())
        else if (!profile.hasApiKey) await credentials.remove(profile.credentialRef)
      }
      const withKeys = drafts.profiles.filter((profile) => profile.apiKey.trim().length > 0)
      if (withKeys.length > 0 && session.publicKey !== undefined && session.apiToken.length > 0) {
        const { sealSecret } = await import("../../server/crypto.mjs")
        const sealed = { ...(session.encryptedApiKeys ?? {}) } as Record<string, string>
        for (const profile of withKeys) {
          sealed[profile.credentialRef] = await sealSecret(profile.apiKey.trim(), session.publicKey)
        }
        const synced = await writerFetch(session,"/sync/api-keys", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${session.apiToken}`,
          },
          body: JSON.stringify({ encryptedApiKeys: sealed }),
        })
        if (!synced.ok) throw new Error("服务器未确认密钥同步")
      }
      return asDesktopProfiles(result, credentials, session)
    },
    getModelCredential: async (credentialRef) => {
      const value = await credentials.get(credentialRef)
      return value === undefined || value.trim().length === 0 ? undefined : value
    },
    listModels: async (input) => {
      try {
        return await rpcData<ModelListResult>(session, "model.list", {
          baseUrl: input.baseUrl,
          apiProtocol: input.apiProtocol,
          proxyUrl: input.proxyUrl,
          apiKey: await resolveApiKey(session, input.credentialRef, input.apiKey),
        })
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error))
      }
    },
    readAppSettings: async () => booksSettings(root),
    saveAppSettings: async () => booksSettings(root),
    addWorkDirectory: async () => booksSettings(root),
    setActiveWorkDirectory: async () => booksSettings(root),
    removeWorkDirectory: async () => booksSettings(root),
    getAppUpdateInfo: async () => ({
      local: { productName: "StarseaFolio Web", version: "0.1.0", buildNumber: "web" },
      update: { updateUrl: "https://example.invalid/worldseed-web" },
    }),
    saveAppUpdatePrefs: async () => booksSettings(root),
    checkAppUpdate: async () => ({
      checkedAtMs: Date.now(),
      updateAvailable: false,
      local: { productName: "StarseaFolio Web", version: "0.1.0", buildNumber: "web" },
      skipped: true,
      reason: "web-build",
    }),
    startAppUpdateDownload: async () => {
      throw new Error("Web 版不支持应用内更新")
    },
    cancelAppUpdateDownload: async () => ({ ok: true as const }),
    installAppUpdateAndQuit: async () => {
      throw new Error("Web 版不支持应用内更新")
    },
    onAppUpdateDownloadProgress: () => () => undefined,
    // Android WebView: real update detection through the same-origin proxy, and
    // download handoff to the system browser via the native prompt bridge.
    ...(session.localAndroid === true ? {
      getAppUpdateInfo: async () => ({
        local: androidAppIdentity(session),
        update: { updateUrl: ANDROID_UPDATE_URL, checkIntervalHours: 24 as const, compareMode: "any_change" as const },
      }),
      checkAppUpdate: async (input?: { force?: boolean; startup?: boolean }) => {
        void input
        const result = await androidCheckUpdate(session)
        return {
          checkedAtMs: result.checkedAtMs,
          updateAvailable: result.updateAvailable,
          local: result.local,
          ...(result.remote === undefined ? {} : { remote: result.remote }),
          ...(result.reason === undefined ? {} : { reason: result.reason }),
        }
      },
      startAppUpdateDownload: async (input: { downloadUrl: string; version: string; buildNumber: string }) => {
        androidOpenDownload(session, input.downloadUrl)
        return { ok: true as const, installerPath: input.downloadUrl }
      },
      installAppUpdateAndQuit: async () => ({ ok: true as const }),
    } : {}),
    allocateBookPath: async () => allocateBookWorkspaceRef(requireOwnedBooksRoot(session)),
    selectDirectory: async () => requireOwnedBooksRoot(session),
    selectMarkdownFiles: async () => [],
    selectImageFile: chooseBrowserImage,
    readImageFile: async (source) => {
      if (!source.startsWith("data:image/")) throw new Error("无效的图片来源，请重新选择图片")
      return source
    },
    getBookCover: async (workspace) => {
      const key=coverStorageKey(session,workspace)
      if (!session.accountId || session.localAndroid || session.offlinePreview) return readBrowserCover(key)
      const cover=await remoteCover(session,workspace)
      if (cover) return cover
      const cached=await readBrowserCover(key)
      return cached ? remoteCover(session,workspace,cached) : undefined
    },
    setBookCover: async ({ workspaceRootRef, dataUrl }) => {
      if (!session.accountId || session.localAndroid || session.offlinePreview) return saveBrowserCover(coverStorageKey(session, workspaceRootRef), dataUrl)
      const saved=await remoteCover(session,workspaceRootRef,dataUrl)
      if (!saved) throw new Error("服务器没有确认封面保存")
      return saved
    },
    onCommand: () => () => undefined,
    windowControl: async () => undefined,
    onWindowMaximized: () => () => undefined,
    nativeMenu: async () => undefined,
  }

  window.worldseed = bridge
  return bridge
}
