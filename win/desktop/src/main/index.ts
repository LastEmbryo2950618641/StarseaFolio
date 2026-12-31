import { cpSync, existsSync } from "node:fs"
import { loadEnvFile } from "node:process"
import { join, resolve } from "node:path"

import { app, BrowserWindow, dialog, safeStorage, screen, session } from "electron"
import { randomUUID } from "node:crypto"
import { configureRuntimeDiagnostics, runtimeLog } from "@starseafolio/backend"
import { runtimeDiagnosticsConfigFromEnvironment } from "@starseafolio/config"

import { BackendProcess } from "./backend-process.js"
import { addWorkDirectory, defaultWorkDirectory, readAppSettings } from "./app-settings.js"
import { readDesktopBookList, readModelProfiles, registerIpcRouter, unregisterIpcRouter } from "./ipc-router.js"
import { installApplicationMenu } from "./menu.js"
import { secureWindow } from "./security.js"
import { FileCredentialVault } from "./credential-vault.js"
import { DesktopAccountService } from "./account-service.js"
import { registerWindowControls, unregisterWindowControls } from "./window-controls.js"
import { registerNativeMenuActions, unregisterNativeMenuActions } from "./native-menu-actions.js"

const backend = new BackendProcess()

const appDataDirectory = app.getPath("appData")
const legacyUserDataPath = join(appDataDirectory, "WorldSeed")
const userDataPath = process.env.WORLDSEED_ELECTRON_USER_DATA !== undefined
  && process.env.WORLDSEED_ELECTRON_USER_DATA.trim().length > 0
  ? resolve(process.env.WORLDSEED_ELECTRON_USER_DATA.trim())
  : join(appDataDirectory, "StarseaFolio")

if (
  process.env.WORLDSEED_ELECTRON_USER_DATA === undefined
  && existsSync(legacyUserDataPath)
  && !existsSync(userDataPath)
) {
  cpSync(legacyUserDataPath, userDataPath, { recursive: true, errorOnExist: true })
}

app.setPath("userData", userDataPath)
if (!app.requestSingleInstanceLock()) app.quit()
app.on("second-instance",()=>{
  const existing=BrowserWindow.getAllWindows()[0]
  if (existing?.isMinimized()) existing.restore()
  existing?.focus()
})

if (!app.isPackaged && process.env.WORLDSEED_CDP_PORT !== undefined) {
  app.commandLine.appendSwitch("remote-debugging-port", process.env.WORLDSEED_CDP_PORT)
}

async function createWindow(
  credentials: FileCredentialVault,
  applicationDataRoot: string,
  accounts: DesktopAccountService,
): Promise<BrowserWindow> {
  const display = screen.getPrimaryDisplay()
  const workArea = display.workArea
  const scaleFactor = display.scaleFactor
  const width = Math.min(1540, Math.floor(workArea.width / scaleFactor))
  const height = Math.min(960, Math.floor(workArea.height / scaleFactor))
  const window = new BrowserWindow({
    x: Math.floor(workArea.x / scaleFactor),
    y: Math.floor(workArea.y / scaleFactor),
    width,
    height,
    minWidth: Math.min(1180, width),
    minHeight: Math.min(720, height),
    show: false,
    frame: false,
    backgroundColor: "#1e1f22",
    icon: join(import.meta.dirname, "../../resources/icon.png"),
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  secureWindow(window)
  installApplicationMenu(window)
  registerWindowControls(window)
  registerNativeMenuActions(window)
  registerIpcRouter(backend, window, credentials, applicationDataRoot, accounts)
  let approved = false, closing = false
  window.on("close", event=>{
    if (approved || !accounts.cloud || accounts.cloud.state === "released") return
    if (accounts.cloud.state === "waiting") {
      if (accounts.cloud.takeoverPending) {
        event.preventDefault()
        if (closing) return
        closing = true
        void accounts.cloud.cancelTakeover().then(() => { approved = true; window.close() })
      }
      return
    }
    event.preventDefault()
    if (closing) return
    closing=true
    void (async()=>{
      const safe=await window.webContents.executeJavaScript('window.dispatchEvent(new Event("worldseed:before-handoff",{cancelable:true}))') as unknown
      if (safe!==true) throw new Error("仍有未保存的文档，请保存后再退出。")
      window.setEnabled(false)
      await accounts.writer("release")
      approved=true
      window.close()
    })().catch((error:unknown)=>{
      closing=false
      window.setEnabled(true)
      void dialog.showMessageBox(window,{type:"warning",message:"未释放编辑权",detail:error instanceof Error?error.message:"请完成同步后退出"})
    })
  })
  window.once("ready-to-show", () => { window.show(); })
  if (process.env.ELECTRON_RENDERER_URL !== undefined) {
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    await window.loadFile(join(import.meta.dirname, "../renderer/index.html"))
  }
  return window
}

void app.whenReady().then(async () => {
  loadDevelopmentEnvironment()
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => { callback(false); })
  const applicationDataRoot = resolve(process.env.WORLDSEED_APP_DATA_ROOT ?? join(app.getPath("userData"), "runtime"))
  const diagnostics = runtimeDiagnosticsConfigFromEnvironment(
    process.env,
    join(applicationDataRoot, "logs", "worldseed.log"),
    !app.isPackaged,
  )
  configureRuntimeDiagnostics(diagnostics)
  const promptPackageRoot = resolve(
    process.env.WORLDSEED_PROMPT_ROOT
      ?? (app.isPackaged
        ? join(process.resourcesPath, "prompt-contracts")
        : join(app.getAppPath(), "..", "..", "common", "packages", "prompt-contracts")),
  )
  const credentials = new FileCredentialVault(join(applicationDataRoot, "credentials.json"), {
    encrypt: (value) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储不可用，无法保存 API Key")
      return safeStorage.encryptString(value).toString("base64")
    },
    decrypt: (value) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储不可用，无法读取 API Key")
      return safeStorage.decryptString(Buffer.from(value, "base64"))
    },
  })
  runtimeLog("info", "electron-main", "application.ready", {
    applicationDataRoot,
    diagnostics,
    packaged: app.isPackaged,
  })
  const nikowenkuRuntimeDirectory = app.isPackaged
    ? join(process.resourcesPath, "tools", "nikowenku-archive")
    : join(app.getAppPath(), "..", "..", "common", "tools", "nikowenku-archive")
  backend.start({ applicationDataRoot, promptPackageRoot, nikowenkuRuntimeDirectory, diagnostics })
  const accounts = new DesktopAccountService(
    applicationDataRoot,
    credentials,
    () => readModelProfiles(backend, credentials),
    undefined,
    () => readDesktopBookList(backend, applicationDataRoot),
    {
      localBarrier: async () => {
        const result = await backend.invoke({protocolVersion:"worldseed.v1",requestId:randomUUID(),method:"project.syncBarrier",payload:{}})
        if (!result.ok) throw new Error(result.error.message)
      },
      models: {
        read: () => readModelProfiles(backend,credentials),
        save: async profiles=>{
          const result=await backend.invoke({protocolVersion:"worldseed.v1",requestId:randomUUID(),method:"model.profiles.save",payload:profiles})
          if(!result.ok)throw new Error(result.error.message)
        },
        choose:async (account,local,remote)=>{
          const choice=await dialog.showMessageBox({type:"question",title:"模型配置同步",message:`本机有 ${String(local)} 个模型，账户「${account}」有 ${String(remote)} 个。`,
            detail:"选择要保留的配置列表，会替换另一端的模型参数和当前选择。此操作不会上传本机 API Key。取消则保留两端配置，暂不同步模型。",
            buttons:["使用本机配置","使用账号配置","暂不同步"],defaultId:2,cancelId:2})
          return choice.response===0?"push":choice.response===1?"pull":"skip"
        },
      },
      replica: {
        local: async (account, request) => {
          const settings=await readAppSettings(applicationDataRoot)
          const root=settings?.activeWorkDirectory || defaultWorkDirectory()
          if (!settings?.workDirectories.includes(root) && (request.op==="install" || request.op==="fork")) await addWorkDirectory(applicationDataRoot,root)
          const result=await backend.invoke({protocolVersion:"worldseed.v1",requestId:randomUUID(),method:"project.replica",payload:{account,root,request}})
          if(!result.ok)throw new Error(result.error.message)
          return result.data
        },
        fork:async (title,deleted)=>(await dialog.showMessageBox({type:"question",title:"书籍版本冲突",message:`《${title}》${deleted?"已在服务器删除，本机仍有修改":"本机与服务器版本不同"}`,
          detail:`是否将本机版本独立成书？将保留本机的正文、设定、讨论和历史，${deleted?"不恢复已删除的原书":"并自动下载服务器上的原书"}。暂不处理不会覆盖任一版本。`,buttons:["独立成书，保留本机版本","暂不处理"],defaultId:1,cancelId:1})).response===0,
      },
      confirm: async (account,books) => (await dialog.showMessageBox({
        type:"question",title:"关联本机书籍",buttons:["关联并同步","仅保留在本机"],defaultId:1,cancelId:1,
        message:`将以下本地作品关联至账户「${account}」？`,
        detail:`${books.map(b=>b.displayName).join("、")}\n\n两个模式共用本机书籍。账号模式同步已关联的作品，本地模式离线保存。`,
      })).response===0,
    },
  )
  await accounts.init()
  await createWindow(credentials, applicationDataRoot, accounts)
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow(credentials, applicationDataRoot, accounts)
  })
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit()
})

app.on("will-quit", () => {
  unregisterNativeMenuActions()
  unregisterWindowControls()
  unregisterIpcRouter()
  backend.close()
})

function loadDevelopmentEnvironment(): void {
  if (app.isPackaged) return
  const envPath = resolve(app.getAppPath(), "..", "..", ".env")
  if (existsSync(envPath)) loadEnvFile(envPath)
}
