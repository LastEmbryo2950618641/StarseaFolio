import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { modelProxyUrlSchema } from "@starseafolio/contracts"
import { Globe } from "lucide-react"

import {
  DEFAULT_NETWORK_SETTINGS,
  DEFAULT_PROXY_URL,
  useNetworkPreferences,
} from "./network-preferences.js"

export function NetworkSettingsPanel(): React.JSX.Element {
  const [preferences, persist] = useNetworkPreferences()
  const [address, setAddress] = useState(preferences.proxyUrl ?? DEFAULT_PROXY_URL)
  const [notice, setNotice] = useState<"saved" | "failed" | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  function update(patch: Partial<typeof preferences>) {
    const result = persist(patch)
    if (result === "unchanged") return
    window.clearTimeout(timer.current)
    setNotice(result)
    timer.current = window.setTimeout(() => setNotice(null), result === "saved" ? 2000 : 4000)
  }
  const valid = modelProxyUrlSchema.safeParse(address.trim()).success
  const timeoutMinutes = Math.max(1, Math.round(preferences.requestTimeoutMs / 60_000))
  const retryCount = Math.max(0, preferences.maxAttempts - 1)

  return <section className="settings-page" data-testid="network-settings-panel">
    {notice && createPortal(<div role={notice === "saved" ? "status" : "alert"} style={{
      position: "fixed", top: "max(12px, env(safe-area-inset-top))", left: "50%", transform: "translateX(-50%)",
      zIndex: 2147483647, pointerEvents: "none", borderRadius: 10, padding: "9px 22px", fontSize: 14,
      background: notice === "saved" ? "#205746" : "#902f38", color: "white", boxShadow: "0 4px 16px #0003",
    }}>{notice === "saved" ? "配置已更改" : "配置保存失败，请重试"}</div>, document.body)}
    <header>
      <span><Globe size={18} /></span>
      <div>
        <h2>网络</h2>
        <p>控制模型单次 HTTP 请求的超时与失败重试；与「推演执行」里的整轮等待上限相互独立。</p>
      </div>
    </header>
    <div className="settings-fields">
      <label className="settings-field-row">
        <span>
          <strong>单次请求超时</strong>
          <small>默认 {String(Math.round(DEFAULT_NETWORK_SETTINGS.requestTimeoutMs / 60_000))} 分钟；超时后按重试次数再试</small>
        </span>
        <span className="settings-number-input">
          <input
            aria-label="单次请求超时"
            type="number"
            min={1}
            max={120}
            step={1}
            value={timeoutMinutes}
            onChange={(event) => {
              const minutes = Math.min(120, Math.max(1, Number(event.target.value) || 1))
              update({ requestTimeoutMs: minutes * 60_000 })
            }}
          />
          <em>分钟</em>
        </span>
      </label>
      <label className="settings-field-row">
        <span>
          <strong>重试次数</strong>
          <small>首次请求失败后再次尝试的次数，默认 {String(DEFAULT_NETWORK_SETTINGS.maxAttempts - 1)} 次（最多 {String(DEFAULT_NETWORK_SETTINGS.maxAttempts)} 次尝试）</small>
        </span>
        <span className="settings-number-input">
          <input
            aria-label="重试次数"
            type="number"
            min={0}
            max={9}
            step={1}
            value={retryCount}
            onChange={(event) => {
              const retries = Math.min(9, Math.max(0, Number(event.target.value) || 0))
              update({ maxAttempts: retries + 1 })
            }}
          />
          <em>次</em>
        </span>
      </label>
      <label className="settings-field-row network-proxy-row">
        <span><strong>启用本地代理</strong><small>仅用于模型列表和模型请求。Android 上的 127.0.0.1 指手机本机。</small></span>
        <button type="button" className={`model-toggle${preferences.proxyEnabled ? " enabled" : ""}`}
          role="switch" aria-label="启用本地代理" aria-checked={!!preferences.proxyEnabled}
          disabled={!valid && !preferences.proxyEnabled}
          onClick={() => update({ proxyEnabled: !preferences.proxyEnabled, ...(valid ? { proxyUrl: address.trim() } : {}) })}>
          <i aria-hidden="true" /><strong>{preferences.proxyEnabled ? "已开启" : "已关闭"}</strong>
        </button>
      </label>
      <label className="settings-field-row">
        <span><strong>网络代理地址</strong><small>支持 HTTP / HTTPS，关闭代理后保留地址。可在模型配置中测试连接。</small></span>
        <span className="settings-number-input"><input type="url" aria-label="网络代理地址" spellCheck={false}
          value={address} aria-invalid={!valid} placeholder={DEFAULT_PROXY_URL}
          onChange={(event) => setAddress(event.target.value)}
          onBlur={(event) => {
            if (event.relatedTarget?.id !== "reset-network-proxy" && valid && address.trim() !== (preferences.proxyUrl ?? DEFAULT_PROXY_URL)) update({ proxyUrl: address.trim() })
          }}
          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }} /></span>
        {!valid && <small role="alert">请输入有效的 HTTP(S) 地址，不含账号、密码和路径。当前改动未保存。</small>}
      </label>
      <button type="button" id="reset-network-proxy" className="secondary-command network-proxy-reset"
        onClick={() => {
          setAddress(DEFAULT_PROXY_URL)
          if (preferences.proxyUrl && preferences.proxyUrl !== DEFAULT_PROXY_URL) update({ proxyUrl: DEFAULT_PROXY_URL })
        }}>恢复默认地址（7897）</button>
    </div>
  </section>
}
