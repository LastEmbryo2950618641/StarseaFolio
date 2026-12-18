import { useRef, useState } from "react"

import {
  defaultNetworkSettings,
  parseNetworkSettings,
  type NetworkSettings,
} from "@starseafolio/config"

const STORAGE_KEY = "worldseed.networkPreferences.v1"

export type { NetworkSettings }

export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = { ...defaultNetworkSettings }

export function loadNetworkPreferences(): NetworkSettings {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw === null || raw === undefined) return { ...DEFAULT_NETWORK_SETTINGS }
    return parseNetworkSettings(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_NETWORK_SETTINGS }
  }
}

export const DEFAULT_PROXY_URL = "http://127.0.0.1:7897"

export function saveNetworkPreferences(settings: NetworkSettings): NetworkSettings {
  const next = parseNetworkSettings(settings)
  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  return next
}

export function modelProxyOptions(settings = loadNetworkPreferences()): { proxyUrl?: string } {
  return settings.proxyEnabled ? { proxyUrl: settings.proxyUrl ?? DEFAULT_PROXY_URL } : {}
}

export function useNetworkPreferences() {
  const [preferences, setPreferences] = useState(loadNetworkPreferences)
  const current = useRef(preferences)
  const update = (patch: Partial<NetworkSettings>): "saved" | "unchanged" | "failed" => {
    const next = parseNetworkSettings({ ...current.current, ...patch })
    if (JSON.stringify(next) === JSON.stringify(current.current)) return "unchanged"
    try {
      current.current = saveNetworkPreferences(next)
      setPreferences(current.current)
      return "saved"
    } catch {
      return "failed"
    }
  }
  return [preferences, update] as const
}
