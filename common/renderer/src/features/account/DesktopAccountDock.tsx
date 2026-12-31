import { useEffect, useRef, useState, type FormEvent } from "react"
import { createPortal } from "react-dom"
import { UploadStats } from "./UploadStats.js"
import { Cloud, HardDrive, RefreshCw, User, X } from "lucide-react"

import type { DesktopAccountState } from "@starseafolio/contracts"
import { UiTooltip } from "../../components/UiTooltip.js"

type Captcha = Readonly<{ id: string, image: string }>

const DEFAULT_AVATARS = [
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='64' height='64'><rect width='64' height='64' fill='%237aa2f7'/><circle cx='32' cy='25' r='12' fill='white'/><path d='M12 60c2-13 10-20 20-20s18 7 20 20' fill='white'/></svg>",
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='64' height='64'><rect width='64' height='64' fill='%2359c78b'/><circle cx='32' cy='25' r='12' fill='white'/><path d='M12 60c2-13 10-20 20-20s18 7 20 20' fill='white'/></svg>",
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='64' height='64'><rect width='64' height='64' fill='%23e0a458'/><circle cx='32' cy='25' r='12' fill='white'/><path d='M12 60c2-13 10-20 20-20s18 7 20 20' fill='white'/></svg>",
]

const EMPTY_STATE: DesktopAccountState = {
  mode: "local",
  hasChosenMode: false,
  autoLoginOk: false,
  syncStatus: "idle",
}

export function DesktopAccountDock(): React.JSX.Element | null {
  const bridge = typeof window !== "undefined" ? window.worldseed : undefined
  const supported = bridge?.desktopAccountState !== undefined
  const [state, setState] = useState<DesktopAccountState>(EMPTY_STATE)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<"mode" | "saved" | "auth" | "popover" | "password">("mode")
  const [authMode, setAuthMode] = useState<"login" | "register">("login")
  const [account, setAccount] = useState("")
  const [password, setPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [captchaCode, setCaptchaCode] = useState("")
  const [captcha, setCaptcha] = useState<Captcha | undefined>()
  const [email, setEmail] = useState("")
  const [emailCode, setEmailCode] = useState("")
  const [emailSending, setEmailSending] = useState(false)
  const [emailCooldown, setEmailCooldown] = useState(0)
  const [avatar, setAvatar] = useState(DEFAULT_AVATARS[0]!)
  const [oldPassword, setOldPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const [syncBannerOpen, setSyncBannerOpen] = useState(false)
  const [syncPercent, setSyncPercent] = useState(0)
  const syncTarget = useRef(0)
  const syncStartedAt = useRef(0)

  useEffect(() => {
    if (!supported || bridge === undefined || bridge.desktopAccountState === undefined) return
    let cancelled = false
    void bridge.desktopAccountState().then((current) => {
      if (!cancelled) setState(current)
    }).catch(() => undefined)
    const unsubscribe = bridge.onDesktopAccountUpdate?.((next) => {
      if (!cancelled) setState(next)
    })
    return () => { cancelled = true; unsubscribe?.() }
  }, [bridge, supported])

  useEffect(() => {
    const progress = state.syncProgress
    const startedAt = state.syncStartedAtMs
    if (progress === undefined || startedAt === undefined) {
      setSyncBannerOpen(false)
      return
    }
    syncTarget.current = progress.percent
    if (startedAt !== syncStartedAt.current) {
      syncStartedAt.current = startedAt
      setSyncPercent(0)
      setSyncBannerOpen(true)
    }
  }, [state.syncProgress, state.syncStartedAtMs])

  useEffect(() => {
    if (!syncBannerOpen) return
    const timer = setInterval(() => {
      const ceiling = Math.min(100, Math.round((Date.now() - syncStartedAt.current) / 1200 * 100))
      const next = Math.min(syncTarget.current, ceiling)
      setSyncPercent((current) => Math.max(current, next))
    }, 40)
    return () => { clearInterval(timer) }
  }, [syncBannerOpen])

  useEffect(() => {
    if (!syncBannerOpen || syncPercent < 100 || state.syncStatus === "syncing") return
    const timer = setTimeout(() => { setSyncBannerOpen(false) }, 700)
    return () => { clearTimeout(timer) }
  }, [syncBannerOpen, syncPercent, state.syncStatus])

  useEffect(() => {
    if (!open || view !== "auth" || authMode !== "login" || bridge?.desktopAccountCaptcha === undefined) return
    let cancelled = false
    setCaptcha(undefined)
    void bridge.desktopAccountCaptcha().then((next) => {
      if (!cancelled) setCaptcha(next)
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : "验证码获取失败")
    })
    return () => { cancelled = true }
  }, [open, view, authMode, bridge])

  function openDock(): void {
    if (open) {
      setOpen(false)
      return
    }
    setError("")
    setPending(false)
    if (state.mode === "account") {
      setView("popover")
    } else if (state.hasChosenMode) {
      setView("mode")
    } else {
      setView("mode")
    }
    setOpen(true)
  }

  async function selectLocal(): Promise<void> {
    if (bridge?.desktopAccountSelectLocal === undefined) return
    setPending(true)
    setError("")
    try {
      setState(await bridge.desktopAccountSelectLocal())
      setOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "切换失败")
    } finally {
      setPending(false)
    }
  }

  useEffect(() => {
    if (emailCooldown <= 0) return
    const timer = setTimeout(() => { setEmailCooldown((value) => Math.max(0, value - 1)) }, 1000)
    return () => { clearTimeout(timer) }
  }, [emailCooldown])

  if (!supported || bridge === undefined) return null

  const saved = state.savedAccounts ?? []
  function showLogin(name = "") {
    setAccount(name)
    setPassword("")
    setConfirmPassword("")
    setCaptchaCode("")
    setCaptcha(undefined)
    setError("")
    setAuthMode("login")
    setView("auth")
  }
  function chooseAccount() {
    setError("")
    if (saved.length) setView("saved")
    else showLogin()
  }
  async function savedAction(id: string, remove: boolean) {
    if (pending || !bridge) return
    setPending(true)
    setError("")
    try {
      const next = remove ? await bridge.desktopAccountForget?.(id) : await bridge.desktopAccountResume?.(id)
      if (!next) throw new Error("请更新桌面客户端")
      setState(next)
      if (!remove) setOpen(false)
      else if (!next.savedAccounts?.length) showLogin()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "账号操作失败")
    } finally { setPending(false) }
  }

  async function sendEmailCode(): Promise<void> {
    if (bridge?.desktopAccountEmailCode === undefined || emailSending || emailCooldown > 0) return
    const trimmed = email.trim()
    if (trimmed.length === 0) {
      setError("请输入邮箱地址")
      return
    }
    setEmailSending(true)
    setError("")
    try {
      await bridge.desktopAccountEmailCode(trimmed)
      setEmailCooldown(60)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "验证码发送失败")
    } finally {
      setEmailSending(false)
    }
  }

  async function submitAuth(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (bridge === undefined || pending) return
    if (authMode === "login" && captcha === undefined) {
      setError("请等待验证码")
      return
    }
    if (authMode === "register" && password !== confirmPassword) {
      setError("两次输入的密码不一致")
      return
    }
    if (authMode === "register" && (email.trim().length === 0 || emailCode.trim().length === 0)) {
      setError("请输入邮箱和邮件验证码")
      return
    }
    setPending(true)
    setError("")
    try {
      const next = authMode === "register"
        ? await bridge.desktopAccountRegister?.({
          account,
          password,
          captchaId: "",
          captchaCode: "",
          email: email.trim(),
          emailCode: emailCode.trim(),
          avatarDataUrl: avatar,
        })
        : await bridge.desktopAccountLogin?.({ account, password, captchaId: captcha?.id ?? "", captchaCode })
      if (next === undefined) throw new Error("当前客户端不支持账户登录")
      setState(next)
      setPassword("")
      setCaptchaCode("")
      setEmailCode("")
      setOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "认证失败")
      setCaptchaCode("")
      if (authMode === "login" && bridge.desktopAccountCaptcha !== undefined) {
        void bridge.desktopAccountCaptcha().then(setCaptcha).catch(() => undefined)
      }
    } finally {
      setPending(false)
    }
  }

  async function submitPassword(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (bridge?.desktopAccountChangePassword === undefined || pending) return
    setPending(true)
    setError("")
    try {
      setState(await bridge.desktopAccountChangePassword({ oldPassword, newPassword }))
      setOldPassword("")
      setNewPassword("")
      setView("popover")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "修改密码失败")
    } finally {
      setPending(false)
    }
  }

  const button = (
    <UiTooltip label={state.mode === "account" ? `账户 ${state.accountName ?? ""}` : "账户与同步"}>
      <button
        type="button"
        className="desktop-account-button"
        data-testid="desktop-account-button"
        aria-label={state.mode === "account" ? `账户 ${state.accountName ?? ""}` : "账户与同步"}
        onClick={openDock}
      >
        {state.mode === "account" && state.avatarDataUrl !== undefined
          ? <img alt="" src={state.avatarDataUrl} draggable={false} />
          : <User size={17} strokeWidth={2.2} />}
      </button>
    </UiTooltip>
  )

  const dialog = !open ? null : (
    <div className="desktop-account-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setOpen(false) }}>
      <div className="desktop-account-panel" role="dialog" aria-modal="true" aria-label="账户与同步" onMouseDown={(event) => { event.stopPropagation() }}>
        <div className="desktop-account-heading">
          <h2>{view === "saved" ? "选择账号" : view === "mode" ? "选择使用模式" : view === "auth" ? (authMode === "register" ? "注册账户" : "登录账户") : view === "password" ? "修改密码" : "账户与同步"}</h2>
          <button type="button" className="desktop-account-icon" aria-label="关闭" onClick={() => { setOpen(false) }}><X size={16} /></button>
        </div>
        {view === "mode" ? (
          <div className="desktop-account-mode">
            {error && <p className="desktop-account-error" role="alert">{error}</p>}
            <button type="button" className="desktop-account-choice" disabled={pending} onClick={chooseAccount}>
              <Cloud size={20} />
              <strong>账户模式</strong>
              <span>{saved.length ? "选择本机已登录过的账号，或使用其他账号。" : "登录或注册账号，使用服务器书库。"}</span>
            </button>
            <button type="button" className="desktop-account-choice" disabled={pending} onClick={() => { void selectLocal() }}>
              <HardDrive size={20} />
              <strong>本地模式</strong>
              <span>无需登录与注册，直接使用本机书库，不与远端同步。</span>
            </button>
          </div>
        ) : null}
        {view === "saved" && <div className="desktop-account-form">
          <p className="desktop-account-hint">{saved.some(item => item.needsLogin)
            ? "标为「重新登录」的账号在本机没有可用凭证。登录一次后，切换到本地模式或重启仍可直接登录。"
            : "点击账号即可登录。切换到本地模式会保留登录凭证，移除账号不会删除书籍。"}</p>
          <div className="desktop-saved-list">
            {saved.map(item => {
              const current = state.mode === "account" && item.accountId === state.accountId
              return <div className="desktop-saved-row" key={item.accountId}>
                <button type="button" className="desktop-account-choice" disabled={pending || current} onClick={() => {
                  if (item.needsLogin) showLogin(item.accountName)
                  else void savedAction(item.accountId, false)
                }}>
                  {item.avatarDataUrl ? <img src={item.avatarDataUrl} alt="" /> : <User size={20} />}
                  <strong title={item.accountName}>{item.accountName}</strong>
                  <span>{current ? "当前账号" : item.needsLogin ? "重新登录" : "直接登录"}</span>
                </button>
                {!current && <button type="button" className="desktop-account-secondary" disabled={pending} aria-label={`移除 ${item.accountName}`} onClick={() => {
                  if (window.confirm(`移除「${item.accountName}」在本机的登录记录？下次需要重新登录。`)) void savedAction(item.accountId, true)
                }}>移除</button>}
              </div>
            })}
          </div>
          {error && <p className="desktop-account-error" role="alert">{error}</p>}
          <button type="button" className="desktop-account-submit" disabled={pending} onClick={() => showLogin()}>使用其他账号登录或注册</button>
          <button type="button" className="desktop-account-secondary" disabled={pending} onClick={() => { setView(state.mode === "account" ? "popover" : "mode"); setError("") }}>返回</button>
        </div>}
        {view === "auth" ? (
          <form className="desktop-account-form" onSubmit={(event) => { void submitAuth(event) }}>
            <p className="desktop-account-hint">账号密码由服务器校验；登录成功后将自动同步书籍与对话内容。</p>
            <label className="desktop-account-field"><span>账户</span>
              <input autoComplete="username" maxLength={32} value={account} onChange={(event) => { setAccount(event.target.value) }} />
            </label>
            <label className="desktop-account-field"><span>密码</span>
              <input type="password" autoComplete={authMode === "register" ? "new-password" : "current-password"} maxLength={72} value={password} onChange={(event) => { setPassword(event.target.value) }} />
            </label>
            {authMode === "register" ? <>
              <label className="desktop-account-field"><span>确认密码</span>
                <input type="password" autoComplete="new-password" maxLength={72} value={confirmPassword} onChange={(event) => { setConfirmPassword(event.target.value) }} />
              </label>
              <div className="desktop-account-avatars">
                {DEFAULT_AVATARS.map((item, index) => (
                  <button key={index} type="button" aria-label={`头像 ${index + 1}`} aria-pressed={avatar === item} onClick={() => { setAvatar(item) }}>
                    <img alt="" src={item} />
                  </button>
                ))}
              </div>
            </> : null}
            {authMode === "register" ? <>
              <label className="desktop-account-field"><span>邮箱</span>
                <input type="email" autoComplete="email" value={email} onChange={(event) => { setEmail(event.target.value) }} />
              </label>
              <div className="desktop-account-captcha">
                <label className="desktop-account-field"><span>邮件验证码</span>
                  <input autoComplete="one-time-code" maxLength={6} value={emailCode} onChange={(event) => { setEmailCode(event.target.value) }} />
                </label>
                <button type="button" className="desktop-account-secondary desktop-account-send-code" disabled={emailSending || emailCooldown > 0} onClick={() => { void sendEmailCode() }}>
                  {emailSending ? "发送中…" : emailCooldown > 0 ? `${emailCooldown}s 后重发` : "发送验证码"}
                </button>
              </div>
            </> : <div className="desktop-account-captcha">
              <label className="desktop-account-field"><span>验证码</span>
                <input autoComplete="off" maxLength={6} value={captchaCode} onChange={(event) => { setCaptchaCode(event.target.value) }} />
              </label>
              {captcha === undefined ? <span className="desktop-account-captcha-loading">…</span> : <img alt="验证码" src={captcha.image} />}
            </div>}
            {error.length > 0 ? <p className="desktop-account-error" role="alert">{error}</p> : null}
            <button type="submit" className="desktop-account-submit" disabled={pending || (authMode === "login" ? captcha === undefined : false)}>{pending ? "处理中…" : authMode === "register" ? "注册并登录" : "登录"}</button>
            <button type="button" className="desktop-account-secondary" onClick={() => { setAuthMode(authMode === "login" ? "register" : "login"); setError(""); setCaptchaCode(""); setEmailCode(""); setEmailCooldown(0); setConfirmPassword(""); setCaptcha(undefined) }}>
              {authMode === "register" ? "已有账户？登录" : "没有账户？注册"}
            </button>
            {saved.length > 0 && <button type="button" className="desktop-account-secondary" disabled={pending} onClick={chooseAccount}>返回账号列表</button>}
          </form>
        ) : null}
        {view === "password" ? (
          <form className="desktop-account-form" onSubmit={(event) => { void submitPassword(event) }}>
            <p className="desktop-account-hint">修改密码会同时更换公私钥，并重新加密同步的 API Key。</p>
            <label className="desktop-account-field"><span>原密码</span>
              <input type="password" autoComplete="current-password" value={oldPassword} onChange={(event) => { setOldPassword(event.target.value) }} />
            </label>
            <label className="desktop-account-field"><span>新密码</span>
              <input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => { setNewPassword(event.target.value) }} />
            </label>
            {error.length > 0 ? <p className="desktop-account-error" role="alert">{error}</p> : null}
            <button type="submit" className="desktop-account-submit" disabled={pending || oldPassword.length === 0 || newPassword.length < 6}>{pending ? "处理中…" : "确认修改"}</button>
            <button type="button" className="desktop-account-secondary" onClick={() => { setView("popover"); setError("") }}>返回</button>
          </form>
        ) : null}
        {view === "popover" ? (
          <div className="desktop-account-popover">
            <div className="desktop-account-identity">
              {state.avatarDataUrl !== undefined ? <img alt="" src={state.avatarDataUrl} /> : null}
              <strong>{state.accountName ?? "已登录"}</strong>
            </div>
            <p className="desktop-account-hint">同步状态：{syncStatusLabel(state.syncStatus)}{state.syncMessage !== undefined ? ` · ${state.syncMessage}` : ""}</p>
            {error ? <p className="desktop-account-error" role="alert">{error}</p> : null}
            {state.writerState === "active" && <button type="button" className="desktop-account-secondary" onClick={()=>{
              if (!window.dispatchEvent(new Event("worldseed:before-handoff",{cancelable:true}))) {setError("请先保存所有文档");return}
              void bridge.desktopWriter?.("release").catch((cause:unknown)=>setError(cause instanceof Error?cause.message:"交接失败"))
            }}>同步并释放编辑权</button>}
            <div className="desktop-account-actions">
              <button type="button" className="desktop-account-secondary" disabled={pending} onClick={() => { void bridge.desktopSyncTrigger?.().then(setState).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "同步失败")) }}>
                <RefreshCw size={14} /> 立即同步
              </button>
              <button type="button" className="desktop-account-secondary" onClick={() => { setView("password"); setError("") }}>修改密码</button>
              <button type="button" className="desktop-account-secondary" disabled={pending} onClick={chooseAccount}>切换账号</button>
              <button type="button" className="desktop-account-secondary" onClick={() => { setView("mode"); setError("") }}>切换模式</button>
              <button type="button" className="desktop-account-secondary" disabled={pending} onClick={() => { void bridge.desktopAccountLogout?.().then((next) => { setState(next); setOpen(false) }).catch((cause:unknown)=>setError(cause instanceof Error?cause.message:"交接失败")) }}>退出登录</button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )

  const syncFinished = syncPercent >= 100 && state.syncStatus === "synced"
  const syncDialog = syncBannerOpen && state.mode === "account" ? (
    <div className="desktop-account-backdrop">
      <div className="desktop-account-panel desktop-account-sync-panel" role="dialog" aria-modal="true" aria-label={syncFinished ? "同步完成" : "正在同步账户数据"}>
        <div className="desktop-account-heading"><h2>{syncFinished ? "同步完成" : "正在同步账户数据"}</h2></div>
        <div
          className="desktop-account-progress-track"
          role="progressbar"
          aria-label="同步进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={syncPercent}
        >
          <div className="desktop-account-progress-fill" style={{ width: `${syncPercent}%` }} />
        </div>
        <UploadStats progress={state.syncProgress} />
        <p className="desktop-account-sync-status">
          <span>{syncFinished ? "同步完成" : state.syncProgress?.label ?? "正在同步"}</span>
          <span>{syncPercent}%</span>
        </p>
        <p className="desktop-account-hint">
          本地与账号模式共用本机书籍。切换设备前请保存全部文档，等待服务器确认后再交接。
        </p>
      </div>
    </div>
  ) : null

  const conflictDialog = state.syncStatus === "conflict" && state.conflicts !== undefined && state.conflicts.length > 0 ? (
    <div className="desktop-account-backdrop">
      <div className="desktop-account-panel desktop-account-conflict" role="dialog" aria-modal="true" aria-label="同步异常">
        <div className="desktop-account-heading"><h2>同步异常，需要你决策</h2></div>
        <p className="desktop-account-hint">本地与远端数据出现分叉（类似 Git 冲突），以下项目无法自动合并，请选择保留哪一份：</p>
        <ul className="desktop-account-conflict-list">
          {state.conflicts.slice(0, 40).map((item) => <li key={item.path}><strong>{item.path}</strong>（{item.kind}）</li>)}
        </ul>
        <div className="desktop-account-actions">
          <button type="button" className="desktop-account-submit" onClick={() => { void bridge.desktopResolveSyncConflict?.("local").then(setState) }}>保留本地</button>
          <button type="button" className="desktop-account-secondary" onClick={() => { void bridge.desktopResolveSyncConflict?.("remote").then(setState) }}>保留远端</button>
        </div>
      </div>
    </div>
  ) : null

  return <>{button}{createPortal(<>{dialog}{syncDialog}{conflictDialog}</>, document.body)}</>
}

function syncStatusLabel(status: DesktopAccountState["syncStatus"]): string {
  switch (status) {
    case "idle": return "未启用"
    case "syncing": return "同步中"
    case "synced": return "已同步"
    case "offline": return "离线可用"
    case "conflict": return "存在冲突"
    case "error": return "同步异常"
  }
}
