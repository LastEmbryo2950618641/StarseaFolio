import { afterEach, describe, expect, it, vi } from "vitest"
import { PROTOCOL_VERSION } from "@starseafolio/contracts"

import { installHttpWorldseedBridge } from "../src/bridge/http-worldseed.js"
import { clearWebSession, DEFAULT_BOOKS_ROOT, loadWebSession, saveWebSession } from "../src/bridge/session.js"

describe("web account session", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it.each(["https://111.229.32.85", "https://nikoniko.cn"])("keeps public account requests on %s", async (origin) => {
    vi.resetModules()
    vi.stubGlobal("window", { location: new URL(`${origin}/StarseaFolio/`) })
    const session = await import("../src/bridge/session.js")
    let stored: string | null = null
    vi.stubGlobal("localStorage", {
      getItem: () => stored,
      setItem: (_key: string, value: string) => { stored = value },
    })
    const account = {
      apiToken: "account-session-token-value",
      accountId: "0123456789abcdef",
      booksRoot: "/var/lib/worldseed/books/accounts/0123456789abcdef",
      password: "test-password",
    }
    const request = vi.fn().mockResolvedValue(Response.json(account))
    vi.stubGlobal("fetch", request)
    const base = `${origin}/worldseed`
    expect((await session.ensureAnonymousSession()).apiBaseUrl).toBe(base)
    expect(request).toHaveBeenCalledWith(`${base}/auth/anonymous`, { method: "POST" })
    expect(session.loadWebSession()).toMatchObject({ apiBaseUrl: base, anonymous: true })
    session.saveWebSession({ ...account, apiBaseUrl: "https://nikoniko.cn/worldseed/" })
    expect(session.loadWebSession()).toMatchObject({ apiBaseUrl: base, accountId: account.accountId })
    session.saveWebSession({ ...account, apiBaseUrl: "https://custom.example/api/" })
    expect(session.loadWebSession().apiBaseUrl).toBe("https://custom.example/api")
  })

  it("ignores a stored service token that is not tied to an account", () => {
    const memory = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => { memory.set(key, value) },
      removeItem: (key: string) => { memory.delete(key) },
    })
    localStorage.setItem("worldseed.web.session.v1", JSON.stringify({
      apiBaseUrl: "https://nikoniko.cn/worldseed",
      apiToken: "shared-service-token",
    }))
    expect(loadWebSession()).toEqual({ apiBaseUrl: "https://nikoniko.cn/worldseed", apiToken: "" })

    saveWebSession({
      apiBaseUrl: "https://nikoniko.cn/worldseed/",
      apiToken: "account-session-token-value",
      accountId: "0123456789abcdef",
      accountName: "星海",
      avatarDataUrl: "data:image/png;base64,aaaa",
      booksRoot: "/var/lib/worldseed/books/accounts/0123456789abcdef",
    })
    expect(loadWebSession()).toMatchObject({
      apiBaseUrl: "https://nikoniko.cn/worldseed",
      accountId: "0123456789abcdef",
      accountName: "星海",
      booksRoot: "/var/lib/worldseed/books/accounts/0123456789abcdef",
    })
    clearWebSession()
    expect(loadWebSession().apiToken).toBe("")
  })

  it("does not read or create shared books before login", async () => {
    vi.stubGlobal("window", {})
    vi.stubGlobal("fetch", vi.fn())
    const bridge = installHttpWorldseedBridge({ apiBaseUrl: "https://backend.example", apiToken: "" })
    const response = await bridge.invoke({
      protocolVersion: PROTOCOL_VERSION,
      requestId: crypto.randomUUID(),
      method: "project.list",
      payload: {},
    })
    expect(response.ok).toBe(true)
    if (response.ok) expect(response.data).toEqual({ projects: [] })
    expect(fetch).not.toHaveBeenCalled()
    expect(bridge.defaultWorkDirectoryPath).toBe(`${DEFAULT_BOOKS_ROOT}/accounts/signed-out`)
    await expect(bridge.allocateBookPath()).rejects.toThrow("请先登录")
  })
})
