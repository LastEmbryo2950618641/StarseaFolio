import { clipboard, dialog, ipcMain, type BrowserWindow } from "electron"
import { randomUUID } from "node:crypto"
import { dirname, posix, win32 } from "node:path"
import { copyFile, lstat, mkdir, rm } from "node:fs/promises"
import { constants } from "node:fs"
import { bookTransferPath } from "@starseafolio/backend"
import { BOOK_ZIP_MAX_BYTES } from "@starseafolio/contracts"
import {
  chapterGraphRevisionRetryPayloadSchema,
  folioActionEnqueuePayloadSchema,
  chapterReviewRevisionPayloadSchema,
  chapterSubmitRevisionPayloadSchema,
  clientRequestSchema,
  modelCatalogRequestSchema,
  modelProfilesDraftSavePayloadSchema,
  modelProfilesReadPayloadSchema,
  PROTOCOL_VERSION,
  synopsisBeginTurnPayloadSchema,
  synopsisConversationSendPayloadSchema,
  synopsisConversationRefreshChoicesPayloadSchema,
  turnResumePayloadSchema,
  turnStartPayloadSchema,
  worldEvolvePayloadSchema,
  worldQueryPayloadSchema,
  type ClientRequest,
  type ModelProfilesReadResult,
} from "@starseafolio/contracts"

import type { BackendProcess } from "./backend-process.js"
import type { DesktopModelProfiles } from "../preload/worldseed-bridge.js"
import type { FileCredentialVault } from "./credential-vault.js"
import type { DesktopAccountService } from "./account-service.js"
import type { DesktopBookEntry } from "./sync-service.js"
import { resolveModelCredential } from "./model-credential-resolution.js"
import { errorDetails, runtimeLog } from "@starseafolio/backend"
import {
  addWorkDirectory,
  readAppSettings,
  removeWorkDirectory,
  saveUpdatePrefs,
  setActiveWorkDirectory,
  toAppSettingsReadResult,
} from "./app-settings.js"
import {
  checkForUpdate,
  defaultUpdatePrefs,
  readLocalAppIdentity,
  shouldAutoCheck,
  type AppUpdatePrefs,
  type UpdateCheckIntervalHours,
} from "./app-update.js"
import {
  cancelActiveUpdateDownload,
  launchInstallerAndQuit,
  resolveUpdateDownloadPath,
  startUpdateInstallerDownload,
} from "./app-update-download.js"
import { allocateUniqueBookPath } from "./book-path.js"
import { readBookCoverDataUrl, readImageFileDataUrl, setBookCoverFromDataUrl } from "./book-cover.js"

const MODEL_CREDENTIAL_PAYLOAD_SCHEMAS = {
  "turn.start": turnStartPayloadSchema,
  "turn.resume": turnResumePayloadSchema,
  "world.query": worldQueryPayloadSchema,
  "world.evolve": worldEvolvePayloadSchema,
  "chapter.reviewRevision": chapterReviewRevisionPayloadSchema,
  "chapter.submitRevision": chapterSubmitRevisionPayloadSchema,
  "chapter.graphRevision.retry": chapterGraphRevisionRetryPayloadSchema,
  "folio.action.enqueue": folioActionEnqueuePayloadSchema,
  "synopsis.conversation.send": synopsisConversationSendPayloadSchema,
  "synopsis.conversation.refreshChoices": synopsisConversationRefreshChoicesPayloadSchema,
  "synopsis.conversation.beginTurn": synopsisBeginTurnPayloadSchema,
} as const

type ModelCredentialMethod = keyof typeof MODEL_CREDENTIAL_PAYLOAD_SCHEMAS

export function registerIpcRouter(
  backend: BackendProcess,
  window: BrowserWindow,
  vault: FileCredentialVault,
  applicationDataRoot: string,
  accounts?: DesktopAccountService,
): void {
  ipcMain.handle("worldseed:request", async (event, request: unknown, options: unknown) => {
    const parsed = clientRequestSchema.parse(request)
    const waitTimeoutMs = parseWaitTimeoutMs(options)
    const startedAtMs = Date.now()
    const logLevel = parsed.method === "turn.status" ? "debug" : "info"
    runtimeLog(logLevel, "ipc-router", "request.received", {
      requestId: parsed.requestId,
      method: parsed.method,
      waitTimeoutMs,
    })
    try {
      if (parsed.method === "project.replica") throw new Error("同步接口只允许桌面主进程调用")
      const invokeLocal = async () => backend.invoke(await resolveRequest(parsed, vault), {
        waitTimeoutMs,
        onWaitTimeout: (info) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("worldseed:backend-wait-timeout", info)
          }
        },
      })
      const response = accounts?.cloud ? await accounts.cloud.run(invokeLocal) : await invokeLocal()
      if (response.ok && !["project.list","workspace.list","workspace.read","chapter.list","chapter.draft.list","turn.status","history.list","project.metadata.read"].includes(parsed.method)) accounts?.markLocalChange()
      runtimeLog(response.ok ? logLevel : "error", "ipc-router", "request.completed", {
        requestId: parsed.requestId,
        method: parsed.method,
        ok: response.ok,
        elapsedMs: Date.now() - startedAtMs,
        ...(response.ok ? {} : { error: response.error }),
      })
      return response
    } catch (error) {
      runtimeLog("error", "ipc-router", "request.failed", {
        requestId: parsed.requestId,
        method: parsed.method,
        elapsedMs: Date.now() - startedAtMs,
        error: errorDetails(error),
      })
      throw error
    }
  })
  ipcMain.handle("worldseed:copy-file-path", (event, absolutePath: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error("Copying file paths is only available to the main window frame")
    }
    if (typeof absolutePath !== "string" || absolutePath.includes("\0")
      || (!posix.isAbsolute(absolutePath) && !win32.isAbsolute(absolutePath))) {
      throw new Error("Expected an absolute file path")
    }
    clipboard.writeText(absolutePath)
  })
  ipcMain.handle("worldseed:backend-continue-wait", (_event, requestId: unknown) => {
    if (typeof requestId !== "string" || requestId.trim().length === 0) return false
    return backend.continueWait(requestId)
  })
  ipcMain.handle("worldseed:backend-abandon", (_event, requestId: unknown) => {
    if (typeof requestId !== "string" || requestId.trim().length === 0) return false
    return backend.abandon(requestId)
  })
  ipcMain.handle("worldseed:model-profiles:read", () => readModelProfiles(backend, vault))
  ipcMain.handle("worldseed:model-profiles:save", async (_event, input: unknown) => {
    const save = () => saveModelProfiles(backend, vault, input)
    const saved = accounts?.cloud ? await accounts.cloud.run(save) : await save()
    accounts?.markLocalChange()
    return saved
  })
  ipcMain.handle("worldseed:model-credential:get", async (_event, input: unknown) => {
    const credentialRef = typeof input === "string"
      ? input.trim()
      : (input !== null && typeof input === "object" && typeof (input as { credentialRef?: unknown }).credentialRef === "string"
        ? (input as { credentialRef: string }).credentialRef.trim()
        : "")
    if (credentialRef.length === 0) return undefined
    const value = await vault.get(credentialRef)
    return value === undefined || value.trim().length === 0 ? undefined : value
  })
  ipcMain.handle("worldseed:model-list", (_event, input: unknown) => listModels(backend, vault, input))
  ipcMain.handle("worldseed:app-settings:read", async () => {
    const stored = await readAppSettings(applicationDataRoot)
    return toAppSettingsReadResult(stored)
  })
  ipcMain.handle("worldseed:app-settings:save", async (_event, input: unknown) => {
    const directoryPath = parseDirectoryPathPayload(input, "workDirectory")
    const saved = await addWorkDirectory(applicationDataRoot, directoryPath)
    return toAppSettingsReadResult(saved)
  })
  ipcMain.handle("worldseed:app-settings:work-directory:add", async (_event, input: unknown) => {
    const directoryPath = parseDirectoryPathPayload(input, "directoryPath")
    const saved = await addWorkDirectory(applicationDataRoot, directoryPath)
    return toAppSettingsReadResult(saved)
  })
  ipcMain.handle("worldseed:app-settings:work-directory:set-active", async (_event, input: unknown) => {
    const directoryPath = parseDirectoryPathPayload(input, "directoryPath")
    const saved = await setActiveWorkDirectory(applicationDataRoot, directoryPath)
    return toAppSettingsReadResult(saved)
  })
  ipcMain.handle("worldseed:app-settings:work-directory:remove", async (_event, input: unknown) => {
    const payload = parseRemoveWorkDirectoryPayload(input)
    const saved = await removeWorkDirectory(applicationDataRoot, payload)
    return toAppSettingsReadResult(saved)
  })
  ipcMain.handle("worldseed:app-update:info", async () => {
    const stored = await readAppSettings(applicationDataRoot)
    const local = await readLocalAppIdentity()
    const update = stored?.update ?? defaultUpdatePrefs()
    return { local, update }
  })
  ipcMain.handle("worldseed:app-update:save-prefs", async (_event, input: unknown) => {
    const prefs = parseUpdatePrefsPayload(input)
    const saved = await saveUpdatePrefs(applicationDataRoot, prefs)
    return toAppSettingsReadResult(saved)
  })
  ipcMain.handle("worldseed:app-update:check", async (_event, input: unknown) => {
    const force = input !== null && typeof input === "object" && (input as { force?: unknown }).force === true
    const startup = input !== null && typeof input === "object" && (input as { startup?: unknown }).startup === true
    const stored = await readAppSettings(applicationDataRoot)
    const prefs = stored?.update ?? defaultUpdatePrefs()
    if (!force && !shouldAutoCheck(prefs, Date.now(), startup)) {
      const local = await readLocalAppIdentity()
      return {
        checkedAtMs: prefs.lastCheckedAtMs ?? Date.now(),
        updateAvailable: false,
        local,
        skipped: true,
        reason: "未到检测间隔",
      }
    }
    const result = await checkForUpdate(prefs)
    await saveUpdatePrefs(applicationDataRoot, {
      ...prefs,
      lastCheckedAtMs: result.checkedAtMs,
    })
    return { ...result, skipped: false }
  })
  ipcMain.handle("worldseed:app-update:download-start", async (event, input: unknown) => {
    const payload = parseUpdateDownloadStartPayload(input)
    const destinationPath = resolveUpdateDownloadPath(
      payload.downloadUrl,
      payload.version,
      payload.buildNumber,
    )
    const handle = await startUpdateInstallerDownload({
      downloadUrl: payload.downloadUrl,
      destinationPath,
      onProgress: (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("worldseed:app-update:download-progress", progress)
        }
      },
    })
    try {
      const installerPath = await handle.done
      return { ok: true as const, installerPath }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("已取消下载")
      }
      if (/aborted|取消|AbortError/iu.test(message)) {
        throw new Error("已取消下载")
      }
      throw error instanceof Error ? error : new Error(message)
    }
  })
  ipcMain.handle("worldseed:app-update:download-cancel", async () => {
    cancelActiveUpdateDownload()
    return { ok: true as const }
  })
  ipcMain.handle("worldseed:app-update:install-and-quit", async (_event, input: unknown) => {
    const installerPath = parseInstallerPathPayload(input)
    launchInstallerAndQuit(installerPath)
    return { ok: true as const }
  })
  ipcMain.handle("worldseed:book-zip:pick", async (event) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error("请选择主窗口中的书籍包")
    const result = await dialog.showOpenDialog(window, { title: "从 ZIP 恢复书籍", properties: ["openFile"], filters: [{ name: "星海余页整书包", extensions: ["zip"] }] })
    const source = result.filePaths[0]
    if (result.canceled || !source) return undefined
    const info = await lstat(source)
    if (!info.isFile() || info.size > BOOK_ZIP_MAX_BYTES) throw new Error("请选择不超过 64 MiB 的 ZIP 文件")
    const ticket = randomUUID(), target = bookTransferPath(applicationDataRoot, "in", ticket)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target, constants.COPYFILE_EXCL)
    return ticket
  })
  ipcMain.handle("worldseed:book-zip:save", async (event, ticket: unknown, filename: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || typeof ticket !== "string" || typeof filename !== "string") throw new Error("书籍保存参数无效")
    const source = bookTransferPath(applicationDataRoot, "out", ticket)
    const suggested = filename.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").slice(0, 120)
    try {
      const result = await dialog.showSaveDialog(window, { title: "导出整书 ZIP", defaultPath: suggested, filters: [{ name: "ZIP", extensions: ["zip"] }] })
      if (result.canceled || !result.filePath) return "cancelled"
      await copyFile(source, result.filePath)
      return "saved"
    } finally { await rm(source, { force: true }) }
  })
  ipcMain.handle("worldseed:book-path:allocate", async (_event, input: unknown) => {
    const workDirectory = parseWorkDirectoryPayload(input)
    return allocateUniqueBookPath(workDirectory)
  })
  ipcMain.handle("worldseed:select-directory", async (_event, input: unknown) => {
    const options = parseSelectDirectoryPayload(input)
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      title: options.title ?? "选择目录",
      ...(options.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
    })
    return result.canceled ? undefined : result.filePaths[0]
  })
  ipcMain.handle("worldseed:select-markdown-files", async (_event, input: unknown) => {
    const options = parseSelectDirectoryPayload(input)
    const result = await dialog.showOpenDialog(window, {
      properties: ["openFile", "multiSelections"],
      title: options.title ?? "选择 Markdown 文件",
      filters: [{ name: "Markdown", extensions: ["md"] }],
      ...(options.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
    })
    return result.canceled ? [] : result.filePaths
  })
  ipcMain.handle("worldseed:select-image-file", async (_event, input: unknown) => {
    const options = parseSelectDirectoryPayload(input)
    const result = await dialog.showOpenDialog(window, {
      properties: ["openFile"],
      title: options.title ?? "选择封面图片",
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
      ...(options.defaultPath === undefined ? {} : { defaultPath: options.defaultPath }),
    })
    return result.canceled ? undefined : result.filePaths[0]
  })
  ipcMain.handle("worldseed:image-file:read", async (_event, input: unknown) => {
    if (input === null || typeof input !== "object") throw new Error("无效的图片参数")
    const sourcePath = (input as { sourcePath?: unknown }).sourcePath
    if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) throw new Error("图片路径不能为空")
    return readImageFileDataUrl(sourcePath.trim())
  })
  ipcMain.handle("worldseed:book-cover:get", async (_event, input: unknown) => {
    const workspaceRootRef = parseWorkspaceRootPayload(input)
    return (await readBookCoverDataUrl(workspaceRootRef)) ?? null
  })
  ipcMain.handle("worldseed:book-cover:set", async (_event, input: unknown) => {
    const payload = parseBookCoverSetPayload(input)
    const task = () => setBookCoverFromDataUrl(payload.workspaceRootRef, payload.dataUrl)
    const saved = accounts?.cloud ? await accounts.cloud.run(task) : await task()
    accounts?.markLocalChange()
    return saved
  })

  if (accounts !== undefined) {
    accountUpdateUnsubscribe = accounts.onUpdate((state) => {
      if (!window.isDestroyed()) window.webContents.send("worldseed:account-update", state)
    })
    ipcMain.handle("worldseed:account:state", () => accounts.getState())
    ipcMain.handle("worldseed:account:captcha", () => accounts.captcha())
    ipcMain.handle("worldseed:account:email-code", (_event, email: unknown) => accounts.emailCode(email))
    let switching = false
    const guarded = async <T>(task:()=>Promise<T>) => {
      if (switching) throw new Error("正在切换账号，请稍后再试")
      switching = true
      try {
        const safe = await window.webContents.executeJavaScript('window.dispatchEvent(new Event("worldseed:before-handoff",{cancelable:true}))') as unknown
        if (safe !== true) throw new Error("请先保存所有文档，再切换设备或账户")
        window.setEnabled(false)
        return await task()
      } finally {
        switching = false
        if (!window.isDestroyed()) window.setEnabled(true)
      }
    }
    accounts.setHandoffGuard(async release => {
      if (window.isDestroyed() || window.webContents.isLoadingMainFrame() || switching) return
      await guarded(async () => {
        const clean = await window.webContents.executeJavaScript('window.dispatchEvent(new Event("worldseed:before-handoff",{cancelable:true}))') as unknown
        if (clean !== true) throw new Error("仍有文档未保存")
        await release()
      })
    })
    ipcMain.handle("worldseed:account:login", (_event, input: unknown) => guarded(()=>accounts.login(input as never)))
    ipcMain.handle("worldseed:account:register", (_event, input: unknown) => guarded(()=>accounts.register(input as never)))
    ipcMain.handle("worldseed:account:resume", (_event, id: string) => guarded(() => accounts.resume(id)))
    ipcMain.handle("worldseed:account:forget", (_event, id: string) => guarded(() => accounts.forget(id)))
    ipcMain.handle("worldseed:account:local", () => guarded(()=>accounts.selectLocal()))
    ipcMain.handle("worldseed:account:logout", () => guarded(()=>accounts.logout()))
    ipcMain.handle("worldseed:account:password", (_event, input: unknown) => accounts.changePassword(input as never))
    ipcMain.handle("worldseed:account:sync", () => guarded(()=>accounts.triggerSync()))
    ipcMain.handle("worldseed:account:writer", (_event, action:unknown) => action === "release" ? guarded(()=>accounts.writer("release")) : accounts.writer("request"))
    ipcMain.handle("worldseed:account:resolve-conflict", (_event, choice: unknown) => accounts.resolveConflict(choice === "remote" ? "remote" : "local"))
    ipcMain.handle("worldseed:account:session", (_event, sessionId: unknown) => accounts.downloadSession(typeof sessionId === "string" ? sessionId : ""))
  }
}

let accountUpdateUnsubscribe: (() => void) | undefined

export function unregisterIpcRouter(): void {
  accountUpdateUnsubscribe?.()
  accountUpdateUnsubscribe = undefined
  ipcMain.removeHandler("worldseed:request")
  ipcMain.removeHandler("worldseed:copy-file-path")
  ipcMain.removeHandler("worldseed:backend-continue-wait")
  ipcMain.removeHandler("worldseed:backend-abandon")
  ipcMain.removeHandler("worldseed:model-profiles:read")
  ipcMain.removeHandler("worldseed:model-profiles:save")
  ipcMain.removeHandler("worldseed:model-list")
  ipcMain.removeHandler("worldseed:app-settings:read")
  ipcMain.removeHandler("worldseed:app-settings:save")
  ipcMain.removeHandler("worldseed:app-settings:work-directory:add")
  ipcMain.removeHandler("worldseed:app-settings:work-directory:set-active")
  ipcMain.removeHandler("worldseed:app-settings:work-directory:remove")
  ipcMain.removeHandler("worldseed:app-update:info")
  ipcMain.removeHandler("worldseed:app-update:save-prefs")
  ipcMain.removeHandler("worldseed:app-update:check")
  ipcMain.removeHandler("worldseed:app-update:download-start")
  ipcMain.removeHandler("worldseed:app-update:download-cancel")
  ipcMain.removeHandler("worldseed:app-update:install-and-quit")
  ipcMain.removeHandler("worldseed:book-zip:pick")
  ipcMain.removeHandler("worldseed:book-zip:save")
  ipcMain.removeHandler("worldseed:book-path:allocate")
  ipcMain.removeHandler("worldseed:select-directory")
  ipcMain.removeHandler("worldseed:select-markdown-files")
  ipcMain.removeHandler("worldseed:select-image-file")
  ipcMain.removeHandler("worldseed:image-file:read")
  ipcMain.removeHandler("worldseed:book-cover:get")
  ipcMain.removeHandler("worldseed:book-cover:set")
  ipcMain.removeHandler("worldseed:account:state")
  ipcMain.removeHandler("worldseed:account:captcha")
  ipcMain.removeHandler("worldseed:account:email-code")
  ipcMain.removeHandler("worldseed:account:login")
  ipcMain.removeHandler("worldseed:account:register")
  ipcMain.removeHandler("worldseed:account:resume")
  ipcMain.removeHandler("worldseed:account:forget")
  ipcMain.removeHandler("worldseed:account:local")
  ipcMain.removeHandler("worldseed:account:logout")
  ipcMain.removeHandler("worldseed:account:password")
  ipcMain.removeHandler("worldseed:account:sync")
  ipcMain.removeHandler("worldseed:account:writer")
  ipcMain.removeHandler("worldseed:account:resolve-conflict")
  ipcMain.removeHandler("worldseed:account:session")
}

function parseUpdatePrefsPayload(input: unknown): AppUpdatePrefs {
  if (input === null || typeof input !== "object") throw new Error("无效的更新设置")
  const record = input as Record<string, unknown>
  const updateUrl = typeof record.updateUrl === "string" ? record.updateUrl.trim() : ""
  if (updateUrl.length === 0) throw new Error("更新地址不能为空")
  const interval = record.checkIntervalHours
  const checkIntervalHours = interval === undefined || interval === null || interval === ""
    ? undefined
    : interval === 1 || interval === 2 || interval === 4 || interval === 8 || interval === 24
      ? interval as UpdateCheckIntervalHours
      : undefined
  if (interval !== undefined && interval !== null && interval !== "" && checkIntervalHours === undefined) {
    throw new Error("检测间隔仅支持 1/2/4/8/24 小时")
  }
  const base = defaultUpdatePrefs()
  return {
    updateUrl,
    ...(checkIntervalHours === undefined ? {} : { checkIntervalHours }),
    ...(typeof record.lastCheckedAtMs === "number" ? { lastCheckedAtMs: record.lastCheckedAtMs } : {}),
    compareMode: record.compareMode === "semver" ? "semver" : (base.compareMode ?? "any_change"),
  }
}

function parseUpdateDownloadStartPayload(input: unknown): Readonly<{
  downloadUrl: string
  version: string
  buildNumber: string
}> {
  if (input === null || typeof input !== "object") throw new Error("无效的下载参数")
  const record = input as Record<string, unknown>
  const downloadUrl = typeof record.downloadUrl === "string" ? record.downloadUrl.trim() : ""
  const version = typeof record.version === "string" ? record.version.trim() : ""
  const buildNumber = typeof record.buildNumber === "string"
    ? record.buildNumber.trim()
    : typeof record.buildNumber === "number"
      ? String(record.buildNumber)
      : ""
  if (downloadUrl.length === 0) throw new Error("下载地址不能为空")
  if (version.length === 0) throw new Error("版本号不能为空")
  if (buildNumber.length === 0) throw new Error("构建号不能为空")
  return { downloadUrl, version, buildNumber }
}

function parseInstallerPathPayload(input: unknown): string {
  if (input === null || typeof input !== "object") throw new Error("无效的安装参数")
  const installerPath = (input as { installerPath?: unknown }).installerPath
  if (typeof installerPath !== "string" || installerPath.trim().length === 0) {
    throw new Error("安装包路径不能为空")
  }
  return installerPath.trim()
}

function parseWaitTimeoutMs(options: unknown): number {
  if (options === null || typeof options !== "object") return 600_000
  const raw = (options as { waitTimeoutMs?: unknown }).waitTimeoutMs
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 600_000
  return Math.min(7_200_000, Math.max(60_000, Math.floor(raw)))
}

function parseDirectoryPathPayload(input: unknown, key: "directoryPath" | "workDirectory"): string {
  if (input === null || typeof input !== "object" || !(key in input)) {
    throw new Error("无效的目录参数")
  }
  const directoryPath = (input as Record<string, unknown>)[key]
  if (typeof directoryPath !== "string" || directoryPath.trim().length === 0) {
    throw new Error("目录路径不能为空")
  }
  return directoryPath.trim()
}

function parseWorkDirectoryPayload(input: unknown): string {
  return parseDirectoryPathPayload(input, "workDirectory")
}

function parseRemoveWorkDirectoryPayload(input: unknown): Readonly<{
  directoryPath: string
  mode: "keep_data" | "include_data"
}> {
  if (input === null || typeof input !== "object") throw new Error("无效的移除参数")
  const payload = input as { directoryPath?: unknown; mode?: unknown }
  const directoryPath = typeof payload.directoryPath === "string" ? payload.directoryPath.trim() : ""
  if (directoryPath.length === 0) throw new Error("目录路径不能为空")
  if (payload.mode !== "keep_data" && payload.mode !== "include_data") {
    throw new Error("无效的移除模式")
  }
  return { directoryPath, mode: payload.mode }
}

function parseSelectDirectoryPayload(input: unknown): { title?: string; defaultPath?: string } {
  if (input === undefined || input === null) return {}
  if (typeof input !== "object") throw new Error("无效的目录选择参数")
  const payload = input as { title?: unknown; defaultPath?: unknown }
  return {
    ...(typeof payload.title === "string" && payload.title.length > 0 ? { title: payload.title } : {}),
    ...(typeof payload.defaultPath === "string" && payload.defaultPath.length > 0
      ? { defaultPath: payload.defaultPath }
      : {}),
  }
}

function parseWorkspaceRootPayload(input: unknown): string {
  if (input === null || typeof input !== "object") throw new Error("无效的工作区参数")
  const workspaceRootRef = (input as { workspaceRootRef?: unknown }).workspaceRootRef
  if (typeof workspaceRootRef !== "string" || workspaceRootRef.trim().length === 0) {
    throw new Error("工作区路径不能为空")
  }
  return workspaceRootRef.trim()
}

function parseBookCoverSetPayload(input: unknown): Readonly<{ workspaceRootRef: string; dataUrl: string }> {
  if (input === null || typeof input !== "object") throw new Error("无效的封面参数")
  const record = input as { workspaceRootRef?: unknown; dataUrl?: unknown }
  const workspaceRootRef = typeof record.workspaceRootRef === "string" ? record.workspaceRootRef.trim() : ""
  const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl.trim() : ""
  if (workspaceRootRef.length === 0) throw new Error("工作区路径不能为空")
  if (dataUrl.length === 0) throw new Error("裁剪图片不能为空")
  return { workspaceRootRef, dataUrl }
}

export async function readModelProfiles(backend: BackendProcess, vault: FileCredentialVault): Promise<DesktopModelProfiles> {
  modelProfilesReadPayloadSchema.parse({})
  const stored = await invokeData<ModelProfilesReadResult>(backend, "model.profiles.read", {})
  return withModelCredentialStatus(stored, vault)
}

/** Resolve the registered projects (not every folder in the work directory) for sync. */
export async function readDesktopBookList(
  backend: BackendProcess,
  applicationDataRoot: string,
): Promise<readonly DesktopBookEntry[]> {
  const settings = await readAppSettings(applicationDataRoot)
  const roots = (settings?.workDirectories ?? []).map((root) =>
    root.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
  )
  const listed = await invokeData<{
    projects?: readonly { projectId: string, displayName?: unknown, workspaceRootRef?: unknown }[]
  }>(backend, "project.list", {})
  const books: DesktopBookEntry[] = []
  for (const project of listed.projects ?? []) {
    if (typeof project.workspaceRootRef !== "string" || typeof project.displayName !== "string") continue
    const displayName = project.displayName.trim()
    if (displayName.length === 0) continue
    const normalized = project.workspaceRootRef.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase()
    for (const root of roots) {
      const prefix = `${root}/`
      if (!normalized.startsWith(prefix)) continue
      const bookId = normalized.slice(prefix.length).split("/")[0]
      if (bookId === undefined || bookId.length === 0 || bookId.includes("..")) continue
      books.push({ bookId, displayName, projectId: project.projectId, workspaceRootRef: project.workspaceRootRef })
      break
    }
  }
  return books
}

async function withModelCredentialStatus(stored: ModelProfilesReadResult, vault: FileCredentialVault): Promise<DesktopModelProfiles> {
  return {
    profiles: await Promise.all(stored.profiles.map(async (profile) => ({
      ...profile,
      apiKey: "",
      hasApiKey: await vault.has(profile.credentialRef),
    }))),
    activeProfileId: stored.activeProfileId,
  }
}

async function saveModelProfiles(backend: BackendProcess, vault: FileCredentialVault, rawInput: unknown): Promise<DesktopModelProfiles> {
  const input = modelProfilesDraftSavePayloadSchema.parse(rawInput)
  await Promise.all(input.profiles.map(async (profile) => {
    if (profile.apiKey.trim().length > 0) await vault.set(profile.credentialRef, profile.apiKey.trim())
    else if (!profile.hasApiKey) await vault.remove(profile.credentialRef)
  }))
  const stored = await invokeData<ModelProfilesReadResult>(backend, "model.profiles.save", {
    profiles: input.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl,
      model: profile.model,
      credentialRef: profile.credentialRef,
      apiProtocol: profile.apiProtocol,
      contextWindowTokens: profile.contextWindowTokens,
      maxOutputTokens: profile.maxOutputTokens,
      thinkingModeEnabled: profile.thinkingModeEnabled,
      reasoningEffort: profile.reasoningEffort,
      jsonModeEnabled: profile.jsonModeEnabled,
      ...(profile.jsonModeParameters === undefined ? {} : { jsonModeParameters: profile.jsonModeParameters }),
      disableResponseStorage: profile.disableResponseStorage,
      serviceTier: profile.serviceTier,
    })),
    activeProfileId: input.activeProfileId,
  })
  return withModelCredentialStatus(stored, vault)
}

async function listModels(backend: BackendProcess, vault: FileCredentialVault, rawInput: unknown): Promise<unknown> {
  const input = modelCatalogRequestSchema.parse(rawInput)
  const apiKey = input.apiKey?.trim().length === 0 || input.apiKey === undefined ? await vault.get(input.credentialRef) : input.apiKey
  if (apiKey === undefined || apiKey.trim().length === 0) throw new Error("DeepSeek API Key is not configured")
  return invokeData(backend, "model.list", { baseUrl: input.baseUrl, apiKey, apiProtocol: input.apiProtocol, proxyUrl: input.proxyUrl })
}

async function resolveRequest(request: ClientRequest, vault: FileCredentialVault): Promise<ClientRequest> {
  if (process.env.WORLDSEED_FAKE_MODEL?.trim() === "1") {
    return stripModelSelection(request)
  }
  if (!isModelCredentialMethod(request.method)) return request
  const schema = MODEL_CREDENTIAL_PAYLOAD_SCHEMAS[request.method]
  const payload = schema.parse(request.payload)
  return { ...request, payload: await resolveModelCredential(payload, vault) }
}

function isModelCredentialMethod(method: ClientRequest["method"]): method is ModelCredentialMethod {
  return Object.hasOwn(MODEL_CREDENTIAL_PAYLOAD_SCHEMAS, method)
}

function stripModelSelection(request: ClientRequest): ClientRequest {
  if (request.payload === undefined || typeof request.payload !== "object" || request.payload === null) return request
  if (!("model" in request.payload)) return request
  const { model: _model, ...payload } = request.payload as Record<string, unknown> & { model?: unknown }
  return { ...request, payload }
}

async function invokeData<T>(backend: BackendProcess, method: ClientRequest["method"], payload: unknown): Promise<T> {
  const response = await backend.invoke({
    protocolVersion: PROTOCOL_VERSION,
    requestId: randomUUID(),
    method,
    payload,
  })
  if (!response.ok) throw new Error(response.error.message)
  return response.data as T
}
