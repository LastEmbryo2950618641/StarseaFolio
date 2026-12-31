import { mkdtemp, rm } from "node:fs/promises"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createAccountGate } from "../server/account-gate.mjs"

const avatar = "data:image/png;base64,aaaa"
const serviceToken = "service-token"

describe("email verification codes", () => {
  let directory: string | undefined
  let gateServer: Server | undefined

  afterEach(async () => {
    await close(gateServer)
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    directory = undefined
    gateServer = undefined
  })

  it("sends a code to the user email and consumes it once on registration", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-email-"))
    const sent: { to: string, text: string }[] = []
    const createGate = createAccountGate as unknown as (options: Record<string, unknown>) => {
      server: Server
      captchas: { codeFor: (id: string) => string | undefined }
    }
    const gate = createGate({
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: directory,
      syncRoot: join(directory, "sync"),
      upstream: "http://127.0.0.1:1",
      serviceToken,
      mailer: { send: (to: string, _subject: string, text: string) => { sent.push({ to, text }); return Promise.resolve() } },
    })
    gateServer = gate.server
    const base = `http://127.0.0.1:${String(await listen(gateServer))}`
    const email = "reader@example.com"
    const send = (): Promise<Response> => fetch(`${base}/auth/email-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    })

    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(429)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.to).toBe(email)
    const code = /\d{6}/u.exec(sent[0]?.text ?? "")?.[0]
    expect(code).toBeDefined()

    const register = (emailCode: string): Promise<Response> => fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "读者", password: "secret12", captchaId: "", captchaCode: "", email, emailCode, avatarDataUrl: avatar }),
    })
    expect((await register(code === "000000" ? "999999" : "000000")).status).toBe(400)
    const created = await register(code ?? "")
    expect(created.status).toBe(200)
    expect(await created.json()).toMatchObject({ accountName: "读者" })
    expect((await register(code ?? "")).status).toBe(400)

    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "读者", password: "secret12", captchaId: captcha.id, captchaCode: gate.captchas.codeFor(captcha.id) }),
    })
    expect(login.status).toBe(200)
  }, 20_000)
})

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("missing port")
  return address.port
}

async function close(server: Server | undefined): Promise<void> {
  if (server === undefined || !server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
  })
}
