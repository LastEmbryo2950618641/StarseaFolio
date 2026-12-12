import { describe, expect, it } from "vitest"
import {
  checkUpdate,
  compareBuildNumbers,
  isUpdateAvailable,
  parseUpdateManifest,
  type LocalIdentity,
} from "../src/bridge/app-update-logic.js"

const local: LocalIdentity = { productName: "星海余页", version: "0.0.1-178", buildNumber: "178" }

describe("Android update-check logic", () => {
  it("orders builds numerically and never treats equal or older remotes as updates", () => {
    expect(compareBuildNumbers("179", "178")).toBe(1)
    expect(compareBuildNumbers("178", "178")).toBe(0)
    expect(compareBuildNumbers("177", "178")).toBe(-1)
    expect(compareBuildNumbers("17", "178")).toBe(-1)
    expect(compareBuildNumbers("abc", "178")).toBeUndefined()
    const manifest = { version: "0.0.1-178", buildNumber: "178", downloadUrl: "https://example.com/a.apk" }
    expect(isUpdateAvailable(local, manifest)).toBe(false)
    expect(isUpdateAvailable(local, { ...manifest, buildNumber: "177" })).toBe(false)
    expect(isUpdateAvailable(local, { ...manifest, buildNumber: "179" })).toBe(true)
  })

  it("parses a valid manifest and rejects malformed or insecure ones", () => {
    const parsed = parseUpdateManifest({
      version: "0.0.1-179", buildNumber: "179",
      downloadUrl: "https://github.com/org/repo/releases/download/v0.0.1-179/app.apk",
      productName: "星海余页",
    })
    expect(parsed).toMatchObject({ version: "0.0.1-179", buildNumber: "179", productName: "星海余页" })
    expect(() => parseUpdateManifest({ version: "x", buildNumber: "179", downloadUrl: "https://e.com/a.apk" })).not.toThrow()
    expect(() => parseUpdateManifest({ version: "x", buildNumber: "nope", downloadUrl: "https://e.com/a.apk" })).toThrow()
    expect(() => parseUpdateManifest({ version: "x", buildNumber: "179", downloadUrl: "http://e.com/a.apk" })).toThrow(/HTTPS/)
    expect(() => parseUpdateManifest({ version: "x", buildNumber: "179", downloadUrl: "" })).toThrow()
  })

  it("reports update availability through the injected loader", async () => {
    const remote = { version: "0.0.1-179", buildNumber: "179", downloadUrl: "https://example.com/a.apk" }
    const newer = await checkUpdate(local, async () => remote)
    expect(newer.updateAvailable).toBe(true)
    expect(newer.remote?.buildNumber).toBe("179")

    const older = await checkUpdate(local, async () => ({ ...remote, buildNumber: "177" }))
    expect(older.updateAvailable).toBe(false)
  })

  it("fails closed with a reason when the manifest cannot be loaded", async () => {
    const result = await checkUpdate(local, async () => { throw new Error("网络不可用") })
    expect(result.updateAvailable).toBe(false)
    expect(result.reason).toContain("网络不可用")
  })
})
