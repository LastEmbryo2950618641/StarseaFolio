import { afterEach, describe, expect, it, vi } from "vitest"

import {
  DISCUSS_CONFIRMATION_MODE_OPTIONS,
  isDiscussConfirmationMode,
  loadDiscussConfirmationMode,
  persistDiscussConfirmationMode,
} from "../src/features/editor/discuss-agent-mode.js"

const key = "worldseed.creation-desk.confirmation-mode"

afterEach(() => { vi.unstubAllGlobals() })

describe("讨论确认模式", () => {
  it("只提供关键确认和全部确认", () => {
    expect(DISCUSS_CONFIRMATION_MODE_OPTIONS.map(({ value, label }) => [value, label])).toEqual([
      ["user_key", "User key confirmation"],
      ["user_all", "User all confirmation"],
    ])
    expect(isDiscussConfirmationMode("user_key")).toBe(true)
    expect(isDiscussConfirmationMode("user_all")).toBe(true)
    for (const legacyMode of ["auto", "plan", "accept_edits", "precise", "batch"]) {
      expect(isDiscussConfirmationMode(legacyMode)).toBe(false)
    }
  })

  it("默认使用关键确认，忽略旧模式设置并保存全部确认", () => {
    const storage = new Map([
      ["worldseed.creation-desk.discuss-agent-mode", "auto"],
      ["worldseed.creation-desk.proceed-mode", "batch"],
    ])
    vi.stubGlobal("window", { localStorage: {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => { storage.set(name, value) },
    } })
    expect(loadDiscussConfirmationMode()).toBe("user_key")
    persistDiscussConfirmationMode("user_all")
    expect(storage.get(key)).toBe("user_all")
    expect(loadDiscussConfirmationMode()).toBe("user_all")
    storage.set(key, "plan")
    expect(loadDiscussConfirmationMode()).toBe("user_key")
  })
})
