import { retryDelayMs } from "@earendil-works/pi-ai"

// A rate limit can mention both quota and billing, e.g. Gemini's per-minute quota help text.
const accountError = /insufficient[ _-]?(?:quota|balance|funds|credits?)|balance[ _-]?(?:is[ _-]?)?(?:insufficient|too[ _-]?low|exhausted)|credit balance|out[ _-]of[ _-]budget|monthly[ _-]usage[ _-]limit|billing(?:[ _-](?:hard[ _-]limit|disabled|error|not[ _-]active)|:)|account[ _-](?:disabled|suspended|deactivated|blocked)|invalid[ _-]?(?:api[ _-]?)?key|authentication[ _-]?(?:error|failed)|unauthori[sz]ed|forbidden|permission[ _-]denied|鉴权失败|认证失败|身份验证失败|余额不足|欠费|账号(?:已)?(?:停用|封禁)|账户(?:已)?(?:停用|封禁)/iu
const throttle = /per[ _-]?(?:second|minute)|rate[ _-]?limit|too many requests|\b(?:rpm|tpm)\b|retry in \d|每(?:分钟|秒)|限流|请求过于频繁/iu
const exhaustedQuota = /quota[ _-]?(?:exceeded|depleted|exhausted|reached)|exceeded your current quota|额度(?:已)?(?:用尽|不足|超限)|(?:Go|Free)UsageLimitError|subscription_sharing_\w*usage_limit_exceeded|"code"\s*:\s*"?1308(?!\d)/iu

export function permanentModelError(message: string): boolean {
  return accountError.test(message) || (!throttle.test(message) && exhaustedQuota.test(message))
}

export function retryableHttp(status: number, headers?: Headers): boolean {
  if (status === 401 || status === 402 || status === 403) return false
  const hint = headers?.get("x-should-retry")
  if (hint === "true" || hint === "false") return hint === "true"
  return status === 408 || status === 409 || status === 429 || status >= 500
}

export function transientModelError(message: string): boolean {
  return throttle.test(message) || /\b(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET)\b|fetch failed|connection (?:error|lost|closed)|socket hang up|other side closed|terminated|timed? out|timeout|stream (?:ended (?:before|without)|closed without|was interrupted)|overloaded|service unavailable|server error/iu.test(message)
}

export type ModelHttpFailure = Readonly<{ status: number; headers: Headers; permanent: boolean }>

/** Keep status and headers at the transport boundary: some codecs only expose a formatted message. */
export async function modelHttpFailure(response: Response): Promise<ModelHttpFailure> {
  const { status, headers } = response
  const body = retryableHttp(status, headers) ? await response.clone().text().catch(() => "") : ""
  return { status, headers, permanent: permanentModelError(body) }
}

export function modelRetryDelay(retry: number, headers?: Headers): number {
  const ms = headers?.get("retry-after-ms")?.trim()
  const after = headers?.get("retry-after")?.trim()
  const hint = ms && Number.isFinite(Number(ms)) ? Number(ms)
    : after ? (Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now()) : NaN
  // Node treats overflowing delays as 1 ms. Never hot-loop on an invalid server hint.
  if (Number.isFinite(hint)) return Math.max(0, Math.min(2_147_483_647, Math.ceil(hint)))
  return retryDelayMs({ baseDelayMs: 500, maxAgentDelayMs: 8000 }, retry)
}
