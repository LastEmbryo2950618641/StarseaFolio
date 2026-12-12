/**
 * Update-check logic shared by the Android WebView bridge.
 *
 * Product convention (same as the Windows updater): `0.0.1-N` is an
 * increasing build. The build number decides order; a remote manifest is
 * actionable only when its build number is strictly greater than local.
 * This module is deliberately free of DOM / Node APIs so it can be unit
 * tested and reused by the local HTTP proxy.
 */

export type LocalIdentity = Readonly<{
  productName: string
  version: string
  buildNumber: string
}>

export type RemoteManifest = Readonly<{
  version: string
  buildNumber: string
  downloadUrl: string
  productName?: string
  releaseNotes?: string
}>

/** Returns negative if a < b, 0 if equal, positive if a > b. */
export function compareBuildNumbers(a: string, b: string): number | undefined {
  if (!/^\d+$/u.test(a) || !/^\d+$/u.test(b)) return undefined
  const left = Number(a)
  const right = Number(b)
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return undefined
  return left === right ? 0 : left > right ? 1 : -1
}

/**
 * A remote build is actionable only when its build number is a valid integer
 * strictly greater than the local build number. Malformed identities never
 * trigger an update (fail closed; never downgrade or loop).
 */
export function isUpdateAvailable(local: LocalIdentity, remote: RemoteManifest): boolean {
  const delta = compareBuildNumbers(remote.buildNumber, local.buildNumber)
  return delta !== undefined && delta > 0
}

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function isSafeHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}

/** Parse and validate a release manifest. Rejects missing fields and non-HTTPS download URLs. */
export function parseUpdateManifest(raw: unknown): RemoteManifest {
  if (raw === null || typeof raw !== "object") throw new Error("更新清单格式无效")
  const record = raw as Record<string, unknown>
  const version = trimString(record.version)
  const buildNumber = trimString(record.buildNumber)
  const downloadUrl = trimString(record.downloadUrl)
  if (version.length === 0 || buildNumber.length === 0 || downloadUrl.length === 0) {
    throw new Error("更新清单缺少 version / buildNumber / downloadUrl")
  }
  if (!/^\d+$/u.test(buildNumber)) throw new Error("更新清单的 buildNumber 无效")
  if (!isSafeHttpsUrl(downloadUrl)) throw new Error("更新清单的下载地址必须使用 HTTPS")
  return {
    version,
    buildNumber,
    downloadUrl,
    ...(trimString(record.productName).length > 0 ? { productName: trimString(record.productName) } : {}),
    ...(trimString(record.releaseNotes).length > 0 ? { releaseNotes: trimString(record.releaseNotes) } : {}),
  }
}

export type UpdateCheckOutcome = Readonly<{
  checkedAtMs: number
  updateAvailable: boolean
  local: LocalIdentity
  remote?: RemoteManifest
  reason?: string
}>

/**
 * Fetch a manifest through the provided loader (the local HTTP proxy), parse
 * it, and decide whether an update is available. Network/parse failures are
 * reported as reason strings with `updateAvailable: false` so the UI can show
 * an actionable error without throwing across the bridge.
 */
export async function checkUpdate(
  local: LocalIdentity,
  loadManifest: () => Promise<unknown>,
): Promise<UpdateCheckOutcome> {
  const checkedAtMs = Date.now()
  try {
    const remote = parseUpdateManifest(await loadManifest())
    const updateAvailable = isUpdateAvailable(local, remote)
    return {
      checkedAtMs,
      updateAvailable,
      local,
      remote,
      reason: updateAvailable ? "发现更高版本" : "当前已是最新版本",
    }
  } catch (error) {
    return {
      checkedAtMs,
      updateAvailable: false,
      local,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
