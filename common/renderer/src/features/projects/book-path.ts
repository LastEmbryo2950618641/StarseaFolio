export function folderLabelFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "")
  const segments = trimmed.split(/[\\/]/u).filter((part) => part.length > 0)
  return segments.at(-1) ?? path
}

export function joinWorkspacePath(parent: string, child: string): string {
  const separator = parent.includes("\\") ? "\\" : "/"
  const normalizedChild = child.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "")
  return `${parent.replace(/[\\/]+$/u, "")}${separator}${normalizedChild.split("/").join(separator)}`
}

function normalizePath(path: string): string {
  const trimmed = path.trim()
  // Settings can use forward slashes on Windows; the project registry stores native realpaths.
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/iu.test(trimmed)
  const normalized = windows ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed
  return normalized === "/" ? normalized : normalized.replace(/\/+$/u, "")
}

/** True when workspace is inside one of the configured software work directories. */
export function isUnderWorkDirectories(workspaceRootRef: string, workDirectories: readonly string[]): boolean {
  if (workDirectories.length === 0) return true
  const target = normalizePath(workspaceRootRef)
  return workDirectories.some((directory) => {
    const root = normalizePath(directory)
    if (root.length === 0) return false
    return target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`)
  })
}
