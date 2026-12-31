import type { WebSession } from "./session.js"

type Status = {
  owned: boolean
  available: boolean
  requested: boolean
  queued?: boolean
  generation?: string
  client?: string
  released?: boolean
  version: number
}
let current: WebSession | undefined
let generation = "",
  device = "",
  inflight = 0,
  frozen = false,
  releasing = false
let unlockTab: (() => void) | undefined
let timer: number | undefined
let notice: HTMLDivElement | undefined
function workbench() {
  const root = document.getElementById("root")
  if (!root) throw new Error("创作台尚未初始化")
  return root
}
const reload = () => {
  location.reload()
  return Promise.resolve()
}
const formal = (session: WebSession) =>
  session.accountId !== undefined && !session.anonymous && !session.localAndroid && !session.offlinePreview
export function writerHeaders(session: WebSession): Record<string, string> {
  if (!formal(session)) return {}
  if (!generation || frozen || current?.apiToken !== session.apiToken) throw new Error("当前网页没有编辑权，请重新接管")
  return { "x-writer-device": device, "x-writer-generation": generation }
}
export async function writerFetch(session: WebSession, path: string, init: RequestInit) {
  const headers = writerHeaders(session)
  inflight++
  try {
    const combined = new Headers(init.headers)
    for (const [name, value] of Object.entries(headers)) combined.set(name, value)
    const result = await fetch(`${session.apiBaseUrl.replace(/\/+$/u, "")}${path}`, { ...init, headers: combined })
    if (result.status === 423) throw new Error("设备交接中或编辑权已变更")
    return result
  } finally {
    inflight--
  }
}
async function command(action: string): Promise<Status> {
  if (!current) throw new Error("尚未登录")
  const response = await fetch(`${current.apiBaseUrl}/writer/${action}`, {
    method: "POST",
    keepalive: action === "cancel",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: `Bearer ${current.apiToken}`,
      "x-writer-device": device,
      "x-writer-client": "web",
      ...(generation ? { "x-writer-generation": generation } : {}),
    },
  })
  const data = (await response.json()) as Status & { error?: string }
  if (!response.ok) throw new Error(data.error ?? "服务器未确认交接")
  return data
}
function banner(message: string, text: string, action: () => Promise<void>, block = false) {
  notice?.remove()
  const node = document.createElement("div")
  notice = node
  node.setAttribute("role", "alert")
  node.style.cssText =
    "position:fixed;z-index:100000;top:12px;left:50%;transform:translateX(-50%);background:#252931;color:white;box-shadow:0 6px 26px #1116;padding:14px 20px;border-radius:10px;font:14px/1.6 sans-serif;max-width:90vw;display:flex;align-items:center;gap:14px"
  if (block) {
    node.style.top = "35%"
    workbench().inert = true
  }
  const label = document.createElement("span"),
    button = document.createElement("button")
  label.textContent = message
  button.textContent = text
  button.style.cssText =
    "padding:8px 14px;white-space:nowrap;border:0;border-radius:6px;background:#5565dc;color:white;cursor:pointer"
  button.onclick = () => {
    button.disabled = true
    void action()
      .catch((e: unknown) => {
        label.textContent = e instanceof Error ? e.message : "交接失败"
      })
      .finally(() => {
        button.disabled = false
      })
  }
  node.append(label, button)
  document.body.append(node)
}
export async function releaseWebWriter(automatic = false) {
  if (!current || !generation) return
  if (releasing || inflight || !window.dispatchEvent(new Event("worldseed:before-handoff", { cancelable: true })))
    throw new Error("仍有未保存的内容或请求，请先完成保存再交接")
  releasing = true
  frozen = true
  workbench().inert = true
  try {
    const ack = await command(automatic ? "handoff" : "release")
    if (!ack.released || !Number.isSafeInteger(ack.version)) throw new Error("未收到服务器交接确认")
    generation = ""
    window.clearInterval(timer)
    unlockTab?.()
    unlockTab = undefined
    document
      .querySelectorAll<HTMLElement>(".web-account-button,.web-account-scrim,.web-account-backdrop")
      .forEach((el) => {
        el.inert = true
      })
    banner("已同步并释放编辑权。", "在此设备继续", reload, true)
  } catch (cause) {
    // If the release response was lost, don't resume editing until ownership is confirmed.
    try {
      const status = await command("status")
      if (status.owned && status.generation === generation) {
        frozen = false
        workbench().inert = false
      }
    } catch {
      /* leave frozen until the server can confirm */
    }
    if (frozen) {
      const retry = () => releaseWebWriter(automatic)
      banner("交接回执未确认，当前页面已暂停编辑，正在重试。", "重试确认", retry, true)
      if (automatic) window.setTimeout(() => {
        if (frozen && generation && !releasing) void retry().catch(() => undefined)
      }, 4000)
    }
    throw cause
  } finally {
    releasing = false
  }
}
export async function startWebWriter(session: WebSession) {
  if (!formal(session)) return true
  window.clearInterval(timer)
  generation = ""
  frozen = false
  current = session
  const key = `starsea.writer.${session.accountId ?? ""}`
  device = localStorage.getItem(key) ?? crypto.randomUUID()
  localStorage.setItem(key, device)
  // A second tab must not rotate the generation under the first tab's unsaved editor.
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    const acquired = await new Promise<boolean>((resolve, reject) => {
      void navigator.locks
        .request(key, { ifAvailable: true }, async (lock) => {
          resolve(Boolean(lock))
          if (lock)
            await new Promise<void>((done) => {
              unlockTab = done
            })
        })
        .catch(reject)
    })
    if (!acquired) {
      banner("当前浏览器已有编辑页面，请先在原页面同步并释放编辑权。", "重新检查", reload, true)
      return false
    }
  }
  let owner: Status
  try {
    owner = await command("claim")
  } catch (cause) {
    banner(cause instanceof Error ? cause.message : "无法确认服务器状态", "重新连接", reload, true)
    return false
  }
  if (!owner.owned || !owner.generation) {
    banner(
      `${owner.client ?? "另一设备"}正在编辑。申请后，原设备同步完成即可自动接管。`,
      "申请接管",
      async () => {
        const status = await command("request")
        if (status.owned) {
          location.reload()
          return
        }
        let waiting = true, checking = false
        const stop = () => {
          waiting = false
          window.clearInterval(timer)
          window.removeEventListener("pagehide", cancel)
        }
        const cancel = () => {
          stop()
          void command("cancel").catch(() => undefined)
        }
        window.addEventListener("pagehide", cancel, { once: true })
        banner("已申请接管，服务器确认同步后将自动进入。", "取消申请", async () => {
          stop()
          await command("cancel").catch(() => undefined)
          location.reload()
        }, true)
        timer = window.setInterval(async () => {
          if (!waiting || checking) return
          checking = true
          try {
            const s = await command("renew")
            if (!waiting) return
            if (s.available || s.queued === false) {
              stop()
              location.reload()
            }
          } catch { /* Keep waiting for a confirmed status after reconnect. */ }
          finally { checking = false }
        }, 3000)
      },
      true,
    )
    return false
  }
  generation = owner.generation
  const leaving = (event: PageTransitionEvent) => {
    if (
      event.persisted ||
      releasing ||
      frozen ||
      !generation ||
      inflight ||
      !window.dispatchEvent(new Event("worldseed:before-handoff", { cancelable: true }))
    )
      return
    // Closing a clean page only asks for release. The server still runs the full barrier.
    // If delivery fails, the same browser must reconnect; never expire a dirty owner.
    const headers = { Authorization: `Bearer ${session.apiToken}`, ...writerHeaders(session) }
    frozen = true
    void fetch(`${session.apiBaseUrl}/writer/release`, { method: "POST", headers, keepalive: true }).catch(
      () => undefined,
    )
  }
  window.addEventListener("pagehide", leaving, { once: true })
  let checking = false
  const check = async () => {
    if (checking || releasing || frozen || current !== session || !generation) return
    checking = true
    try {
      const state = await command("status")
      if (releasing || frozen || current !== session || state.generation !== generation || !state.owned) return
      if (!state.requested) {
        notice?.remove()
        return
      }
      if (inflight) return
      await releaseWebWriter(true)
    } catch (cause) {
      if (frozen || current !== session || !generation) return
      const reason = cause instanceof Error ? cause.message : "连接中断，编辑权未释放"
      banner(`${reason}。将自动重试。`, "立即重试", check)
    } finally { checking = false }
  }
  timer = window.setInterval(check, 4000)
  return true
}
