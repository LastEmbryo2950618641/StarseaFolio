import "./polyfill-random-uuid.js"
import { StrictMode, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import { startWebWriter } from "./bridge/account-writer.js"
import { WebAccountDock } from "./account/WebAccountDock.js"
import { installHttpWorldseedBridge } from "./bridge/http-worldseed.js"
import { ensureAnonymousSession, webAccountsEnabled } from "./bridge/session.js"
import { scopeWebAccountStorage } from "./bridge/account-storage.js"

const mobileViewport = window.matchMedia("(max-width: 900px)")
const subscribeViewport = (notify: () => void): (() => void) => {
  mobileViewport.addEventListener("change", notify)
  return () => { mobileViewport.removeEventListener("change", notify) }
}

async function boot(): Promise<void> {
  const session = webAccountsEnabled ? await ensureAnonymousSession() : await import("./bridge/session.js").then(({ loadWebSession }) => loadWebSession())
  if (webAccountsEnabled && !(await startWebWriter(session))) return
  if (webAccountsEnabled) scopeWebAccountStorage()
  // Must install before any renderer modules evaluate (they snapshot window.worldseed).
  installHttpWorldseedBridge(session)
  document.body.classList.add("starseafolio-web")
  if (webAccountsEnabled) document.body.classList.add("web-accounts")

  await import("@renderer/monaco.js")
  await import("@renderer/styles/global.css")
  await import("./styles/mobile.css")
  await import("./styles/account.css")
  const { App } = await import("@renderer/app/App.js")
  function WebWorkbench(): React.JSX.Element {
    const mobileLayout = useSyncExternalStore(subscribeViewport, () => mobileViewport.matches)
    return <App mobileLayout={mobileLayout} androidApp={session.localAndroid === true} localManualDrafts={session.localAndroid === true} />
  }

  const root = document.getElementById("root")
  if (root === null) throw new Error("Web root is missing")

  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <WebWorkbench />
        {webAccountsEnabled ? <WebAccountDock /> : null}
      </QueryClientProvider>
    </StrictMode>,
  )
}

void boot().catch((error: unknown) => {
  const root = document.getElementById("root")
  if (root !== null) root.textContent = error instanceof Error ? error.message : "创作台无法启动，请重新打开。"
  console.error("Workbench failed to start", error)
})
