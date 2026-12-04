import type { DiscussConfirmationMode } from "@starseafolio/contracts"

const STORAGE_KEY = "worldseed.creation-desk.confirmation-mode"

export const DISCUSS_CONFIRMATION_MODE_OPTIONS = [
  { value: "user_key", label: "User key confirmation", hint: "阶段转换由后端询问；普通修改可直接执行" },
  { value: "user_all", label: "User all confirmation", hint: "阶段转换与修改都由后端询问" },
] as const satisfies ReadonlyArray<Readonly<{
  value: DiscussConfirmationMode
  label: string
  hint: string
}>>

export function isDiscussConfirmationMode(value: string): value is DiscussConfirmationMode {
  return value === "user_key" || value === "user_all"
}

export function loadDiscussConfirmationMode(): DiscussConfirmationMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)?.trim() ?? ""
    if (isDiscussConfirmationMode(raw)) return raw
  } catch {
    // ignore storage failures
  }
  return "user_key"
}

export function persistDiscussConfirmationMode(mode: DiscussConfirmationMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    // ignore storage failures
  }
}
