import { Buffer } from "node:buffer"
import { randomInt } from "node:crypto"
import { connect } from "node:tls"

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
const CODE_TTL_MS = 5 * 60 * 1000
const RESEND_COOLDOWN_MS = 60 * 1000
const DAILY_LIMIT = 20
const SMTP_TIMEOUT_MS = 15 * 1000

export function normalizeEmail(value) {
  if (typeof value !== "string") return undefined
  const email = value.trim().toLowerCase()
  if (email.length === 0 || email.length > 254 || !EMAIL_PATTERN.test(email)) return undefined
  return email
}

export function createEmailCodeStore() {
  const codes = new Map()
  const sends = new Map()

  function prune(now) {
    for (const [email, entry] of codes) {
      if (entry.expiresAt <= now) codes.delete(email)
    }
    for (const [email, timestamps] of sends) {
      const recent = timestamps.filter((at) => now - at < 24 * 60 * 60 * 1000)
      if (recent.length === 0) sends.delete(email)
      else sends.set(email, recent)
    }
  }

  return {
    issue(email) {
      const now = Date.now()
      prune(now)
      const recent = sends.get(email) ?? []
      const last = recent.at(-1)
      if (last !== undefined && now - last < RESEND_COOLDOWN_MS) {
        const seconds = Math.ceil((RESEND_COOLDOWN_MS - (now - last)) / 1000)
        throw new Error(`发送过于频繁，请 ${seconds} 秒后再试`)
      }
      if (recent.length >= DAILY_LIMIT) throw new Error("今日发送次数已用尽，请明天再试")
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
      codes.set(email, { code, expiresAt: now + CODE_TTL_MS, attempts: 0 })
      recent.push(now)
      sends.set(email, recent)
      return code
    },
    take(email, code) {
      const entry = codes.get(email)
      if (entry === undefined) return false
      if (entry.expiresAt <= Date.now()) {
        codes.delete(email)
        return false
      }
      if (entry.code === String(code ?? "").trim()) {
        codes.delete(email)
        return true
      }
      entry.attempts += 1
      if (entry.attempts >= 5) codes.delete(email)
      return false
    },
  }
}

export function createSmtpMailer(options) {
  const host = options.host
  const port = options.port
  const user = options.user
  const password = options.password
  if (!host || !port || !user || !password) return undefined

  async function send(to, subject, text) {
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port, servername: host })
      let buffer = ""
      let waiter = undefined
      let settled = false

      const fail = (error) => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(error instanceof Error ? error : new Error(`邮件发送失败：${String(error)}`))
      }
      const flush = () => {
        while (true) {
          const match = /^(\d{3})([ -])([^\r\n]*)\r\n/u.exec(buffer)
          if (match === null) break
          const line = buffer.slice(0, buffer.indexOf("\r\n") + 2)
          buffer = buffer.slice(line.length)
          if (waiter === undefined) continue
          const current = waiter
          if (match[2] === " ") {
            waiter = undefined
            current.resolve({ code: Number(match[1]), lines: [...current.lines, line.trimEnd()] })
          } else {
            current.lines.push(line.trimEnd())
          }
        }
      }
      const waitForReply = (check) => new Promise((resolveReply, rejectReply) => {
        waiter = {
          resolve: (reply) => {
            if (!check(reply)) rejectReply(new Error("邮件服务器拒绝请求"))
            else resolveReply(reply)
          },
          lines: [],
        }
        flush()
      })
      const sendCommand = async (line, check) => {
        const pending = waitForReply(check)
        socket.write(`${line}\r\n`)
        return pending
      }
      const writeRaw = (payload) => new Promise((resolveWrite, rejectWrite) => {
        socket.write(payload, (error) => { if (error != null) rejectWrite(error); else resolveWrite() })
      })

      socket.setTimeout(SMTP_TIMEOUT_MS, () => fail(new Error("邮件服务器连接超时")))
      socket.on("error", fail)
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        flush()
      })
      socket.on("connect", () => {
        void (async () => {
          try {
            await waitForReply((reply) => reply.code === 220)
            await sendCommand("EHLO localhost", (reply) => reply.code === 250)
            await sendCommand("AUTH LOGIN", (reply) => reply.code === 334)
            await sendCommand(Buffer.from(user).toString("base64"), (reply) => reply.code === 334)
            await sendCommand(Buffer.from(password).toString("base64"), (reply) => reply.code === 235)
            await sendCommand(`MAIL FROM:<${user}>`, (reply) => reply.code === 250)
            await sendCommand(`RCPT TO:<${to}>`, (reply) => reply.code === 250 || reply.code === 251)
            await sendCommand("DATA", (reply) => reply.code === 354)
            const message = [
              `From: ${user}`,
              `To: ${to}`,
              `Subject: ${subject}`,
              "MIME-Version: 1.0",
              "Content-Type: text/plain; charset=UTF-8",
              "",
              text,
              ".",
              "",
            ].join("\r\n")
            await writeRaw(message)
            await waitForReply((reply) => reply.code === 250)
            await sendCommand("QUIT", () => true)
            socket.end()
            resolve()
          } catch (error) {
            fail(error)
          }
        })()
      })
    })
  }

  return { send }
}
