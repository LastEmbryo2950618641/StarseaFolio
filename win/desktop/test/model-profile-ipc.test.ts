import { expect, it, vi } from "vitest"
import type { ClientRequest } from "@starseafolio/contracts"

import type { BackendProcess } from "../src/main/backend-process.js"
import type { FileCredentialVault } from "../src/main/credential-vault.js"
import { registerIpcRouter } from "../src/main/ipc-router.js"

const { handlers, writeClipboardText } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  writeClipboardText: vi.fn(),
}))

vi.mock("electron", () => ({
  app: {},
  clipboard: { writeText: writeClipboardText },
  dialog: {},
  net: {},
  shell: {},
  ipcMain: { handle: (channel: string, handler: (event: unknown, payload: unknown) => unknown) => { handlers.set(channel, handler) } },
}))

it("copies the exact absolute path through the native clipboard from the main frame only", () => {
  const mainFrame = {}
  const webContents = { mainFrame }
  registerIpcRouter({} as BackendProcess, { webContents } as Parameters<typeof registerIpcRouter>[1], {} as FileCredentialVault, "unused")
  const copy = handlers.get("worldseed:copy-file-path")
  if (copy === undefined) throw new Error("Missing copy file path handler")
  const event = { sender: webContents, senderFrame: mainFrame }
  const path = "C:\\Books\\名册归位\\提示词\\基础规则\\阶段提示词\\02-构思阶段.md"

  expect(() => copy({ ...event, senderFrame: {} }, path)).toThrow("main window frame")
  expect(() => copy(event, "阶段提示词/02-构思阶段.md")).toThrow("absolute file path")
  expect(writeClipboardText).not.toHaveBeenCalled()
  copy(event, path)
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(path)
})

it("returns the committed custom selection and 3M context from the desktop save", async () => {
  const custom = {
    id: "custom",
    name: "Custom service",
    baseUrl: "https://example.test/v1",
    model: "manual-model",
    credentialRef: "model-profile:custom",
    contextWindowTokens: 3_000_000,
  }
  const deepSeek = {
    ...custom,
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    credentialRef: "model-profile:deepseek",
    contextWindowTokens: 1_000_000,
  }
  const invoke = vi.fn(async (request: ClientRequest) => {
    if (request.method !== "model.profiles.save") throw new Error(`Unexpected ${request.method}`)
    return { ok: true, data: request.payload }
  })
  const vault = { has: vi.fn(async (ref: string) => ref === custom.credentialRef), set: vi.fn(), remove: vi.fn() }
  registerIpcRouter({ invoke } as unknown as BackendProcess, {} as Parameters<typeof registerIpcRouter>[1], vault as unknown as FileCredentialVault, "unused")
  const save = handlers.get("worldseed:model-profiles:save")
  if (save === undefined) throw new Error("Missing model profiles save handler")

  await expect(save(undefined, {
    profiles: [{ ...deepSeek, apiKey: "", hasApiKey: false }, { ...custom, apiKey: "test-key", hasApiKey: true }],
    activeProfileId: custom.id,
  })).resolves.toMatchObject({
    activeProfileId: custom.id,
    profiles: [expect.objectContaining({ id: deepSeek.id }), { ...custom, apiKey: "", hasApiKey: true }],
  })
  expect(invoke).toHaveBeenCalledOnce()
  expect(vault.set).toHaveBeenCalledWith(custom.credentialRef, "test-key")
  expect(invoke.mock.calls[0]?.[0].payload).not.toHaveProperty("profiles.1.apiKey")
})
