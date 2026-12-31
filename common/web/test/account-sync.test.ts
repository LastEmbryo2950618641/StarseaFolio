import { createServer, type Server } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createAccountGate } from "../server/account-gate.mjs"
import { deriveKeyPairFromPassword, openSecret, sealSecret } from "../server/crypto.mjs"

type Session = {
  apiToken: string
  accountId: string
  accountName: string
  keySalt: string
  publicKey: string
  keyVersion: number
  encryptedApiKeys: Record<string, string>
  password: string
}

describe("account sync and password-derived key rotation", () => {
  let directory: string | undefined
  let upstreamServer: Server | undefined
  let gateServer: Server | undefined

  afterEach(async () => {
    await close(gateServer)
    await close(upstreamServer)
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    directory = undefined
    upstreamServer = undefined
    gateServer = undefined
  })

  it("syncs by fast-forward and rotates keypair on password change", async () => {
    directory = await mkdtemp(join(tmpdir(), "starsea-sync-"))
    upstreamServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })
    await listen(upstreamServer)
    const gate = createAccountGate({
      legacySync: true, // Isolated compatibility suite for the retired Git protocol.
      accountsFile: join(directory, "web-accounts.json"),
      booksRoot: join(directory, "books"),
      syncRoot: join(directory, "sync"),
      upstream: `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
      serviceToken: "svc",
    })
    gateServer = gate.server
    await listen(gateServer)
    const base = `http://127.0.0.1:${(gateServer.address() as { port: number }).port}`

    const anonymous = await (await fetch(`${base}/auth/anonymous`, { method: "POST" })).json() as Session
    expect(anonymous.accountId).toMatch(/^[0-9a-f]{16}$/u)
    expect(anonymous.publicKey).toBeTruthy()

    const captcha = await (await fetch(`${base}/auth/captcha`)).json() as { id: string }
    const registered = await (await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        account: "author",
        password: "first-password",
        captchaId: captcha.id,
        captchaCode: gate.captchas.codeFor(captcha.id),
        avatarDataUrl: "data:image/png;base64,aaaa",
      }),
    })).json() as Session

    const pair = await deriveKeyPairFromPassword("first-password", registered.keySalt)
    expect(pair.publicKeyBase64).toBe(registered.publicKey)
    const sealedKey = await sealSecret("sk-secret-abc", registered.publicKey)
    const savedKeys = await fetch(`${base}/sync/api-keys`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${registered.apiToken}` },
      body: JSON.stringify({ encryptedApiKeys: { "model-profile:deepseek": sealedKey } }),
    })
    expect(savedKeys.status).toBe(200)

    const head0 = await (await fetch(`${base}/sync/head`, {
      headers: { authorization: `Bearer ${registered.apiToken}` },
    })).json() as { head?: string }
    expect(head0.head).toBeUndefined()

    const push = await fetch(`${base}/sync/push`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${registered.apiToken}` },
      body: JSON.stringify({
        parent: null,
        files: { "books/a/chapter-1.md": "hello", "history/pointers.json": "{}" },
        sessionPayloads: { "sess-1": JSON.stringify({ messages: ["hi"] }) },
      }),
    })
    expect(push.status).toBe(200)
    const pushed = await push.json() as { head: string }
    expect(pushed.head).toMatch(/^[0-9a-f]{40}$/u)

    const stalePush = await fetch(`${base}/sync/push`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${registered.apiToken}` },
      body: JSON.stringify({ parent: null, files: { "books/a/chapter-1.md": "divergent" } }),
    })
    expect(stalePush.status).toBe(409)
    expect((await stalePush.json() as { conflict: boolean }).conflict).toBe(true)

    const pulled = await (await fetch(`${base}/sync/pull?since=${pushed.head}`, {
      headers: { authorization: `Bearer ${registered.apiToken}` },
    })).json() as { head: string, files: Record<string, string>, sinceIsAncestor: boolean }
    expect(pulled.head).toBe(pushed.head)
    expect(pulled.files["books/a/chapter-1.md"]).toBe("hello")
    expect(pulled.sinceIsAncestor).toBe(true)

    const sessionPayload = await (await fetch(`${base}/sync/session/sess-1`, {
      headers: { authorization: `Bearer ${registered.apiToken}` },
    })).json() as { messages: string[] }
    expect(sessionPayload.messages).toEqual(["hi"])

    const auto = await (await fetch(`${base}/auth/auto-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "author", password: "first-password" }),
    })).json() as Session
    expect(auto.apiToken).toBeTruthy()

    const rotated = await (await fetch(`${base}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${auto.apiToken}` },
      body: JSON.stringify({ oldPassword: "first-password", newPassword: "second-password" }),
    })).json() as Session
    expect(rotated.keyVersion).toBe(2)
    expect(rotated.publicKey).not.toBe(registered.publicKey)

    const nextPair = await deriveKeyPairFromPassword("second-password", rotated.keySalt)
    expect(nextPair.publicKeyBase64).toBe(rotated.publicKey)
    const opened = await openSecret(rotated.encryptedApiKeys["model-profile:deepseek"], nextPair.privateKeyJwk)
    expect(opened).toBe("sk-secret-abc")

    const expiredOldToken = await fetch(`${base}/sync/head`, {
      headers: { authorization: `Bearer ${auto.apiToken}` },
    })
    expect(expiredOldToken.status).toBe(401)
  }, 30_000)
})

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve() }) })
}

async function close(server: Server | undefined): Promise<void> {
  if (server === undefined || !server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
  })
}
