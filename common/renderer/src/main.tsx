import { StrictMode, useEffect, useMemo, useState } from "react"
import type { DesktopAccountState } from "@starseafolio/contracts"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import { App } from "./app/App.js"
import { UploadStats } from "./features/account/UploadStats.js"
import "./monaco.js"
import "./styles/global.css"

const root = document.getElementById("root")
if (root === null) throw new Error("Renderer root is missing")

function DesktopWorkspace() {
  const bridge = window.worldseed
  const [account, setAccount] = useState<DesktopAccountState>()
  const [error, setError] = useState("")
  const client = useMemo(() => new QueryClient(), [account?.accountId, account?.mode, account?.writerState])
  useEffect(() => {
    let alive = true
    const update = (s: DesktopAccountState) => {
      if (alive) setAccount(s)
    }
    const off = bridge?.onDesktopAccountUpdate?.(update)
    void bridge
      ?.desktopAccountState?.()
      .then(update)
      .catch(() => setError("无法读取账户状态"))
    return () => {
      alive = false
      off?.()
    }
  }, [bridge])
  if (!account && bridge?.desktopAccountState) return <p>{error || "正在连接书库…"}</p>
  const cloud = account?.mode === "account" && account.writerState !== undefined
  const action = (fn: () => Promise<unknown>) => {
    setError("")
    void fn().catch((e: unknown) => setError(e instanceof Error ? e.message : "交接失败"))
  }
  if (cloud && account.writerState !== "active") {
    const progress = account.syncProgress
    return (
      <div className="desktop-account-backdrop">
        <div className="desktop-account-panel desktop-account-sync-panel" role="dialog">
          <h2>
            {account.syncStatus === "syncing"
              ? "正在同步服务器书库"
              : account.writerState === "released"
                ? "已释放编辑权"
                : account.syncStatus === "error" && account.writerState !== "waiting" ? "同步尚未完成" : "等待编辑权"}
          </h2>
          <p>{error || progress?.label || account.syncMessage || "另一设备需要先同步并释放编辑权。"}</p>
          {account.syncStatus === "syncing" ? (
            <>
              <progress aria-label="同步进度" style={{ width: "100%" }} max={100} value={progress?.percent ?? 0} />
              <UploadStats progress={progress} />
              <div style={{ textAlign: "right", fontSize: 12 }}>同步进度 {progress?.percent ?? 0}%</div>
            </>
          ) : (
            <div className="desktop-account-actions">
              <button
                className="desktop-account-submit"
                disabled={account.takeoverPending}
                onClick={() => action(async () => bridge?.desktopWriter?.("request"))}
              >
                {account.takeoverPending ? "已申请，等待同步" : account.writerState === "waiting" ? "申请接管" : "在此设备继续"}
              </button>
              <button
                className="desktop-account-secondary"
                onClick={() => action(async () => bridge?.desktopAccountSelectLocal?.())}
              >
                返回本地模式
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }
  return (
    <>
      <QueryClientProvider key={cloud ? account.accountId : "local"} client={client}>
        <App />
      </QueryClientProvider>
      {cloud && account.handoffRequested ? (
        <div
          style={{
            position: "fixed",
            zIndex: 12000,
            top: 12,
            left: "30%",
            background: "#273044",
            color: "white",
            borderRadius: 10,
            padding: 14,
          }}
        >
          {account.syncMessage || "另一台设备已申请接管，待保存和同步完成后将自动交接。"}
        </div>
      ) : null}
    </>
  )
}
createRoot(root).render(
  <StrictMode>
    <DesktopWorkspace />
  </StrictMode>,
)
