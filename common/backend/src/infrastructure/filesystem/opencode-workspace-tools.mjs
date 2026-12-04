import { createHash, randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises"
import path from "node:path"
import { replace as upstreamReplace } from "./vendor/opencode/edit-match.mjs"

const MAX_LINE_LENGTH = 2000
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`
const MAX_BYTES = 50 * 1024
const MAX_FILE_BYTES = 16 * 1024 * 1024
const DEFAULT_READ_LIMIT = 2000

export const fileToolDefinitions = [
  { name: "read", description: "读取工作区内文件或列出目录，可按行分页。", inputSchema: { type: "object", properties: { filePath: { type: "string" }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 0 } }, required: ["filePath"], additionalProperties: false } },
  { name: "edit", description: "按 OpenCode 编辑匹配规则替换文件内容。expectedDigest 可选，填写预期源文件 SHA-256 以避免修改过期内容。", inputSchema: { type: "object", properties: { filePath: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" }, replaceAll: { type: "boolean" }, expectedDigest: { type: "string" } }, required: ["filePath", "oldString", "newString"], additionalProperties: false } },
  { name: "write", description: "创建或完整替换工作区内文本文件。expectedDigest 可选，填写预期源文件 SHA-256 以避免覆盖过期内容。", inputSchema: { type: "object", properties: { filePath: { type: "string" }, content: { type: "string" }, expectedDigest: { type: "string" } }, required: ["filePath", "content"], additionalProperties: false } },
]

function fail(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}
const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const within = (base, target) => {
  const rel = path.relative(base, target)
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
}
const abortIfNeeded = signal => { if (signal?.aborted) throw fail("ABORTED", "操作已取消。") }
const isWindows = process.platform === "win32"
const pathKey = value => isWindows ? value.toLowerCase() : value

function validateRawPath(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) throw fail("INVALID_PATH", "filePath 必须是非空路径。")
  if (isWindows) {
    const root = path.win32.parse(filePath).root
    if (/^[\\/]{2}/.test(filePath) || /^[a-z]:$/i.test(root)) throw fail("INVALID_PATH", "请使用本地盘绝对路径或工作区相对路径。")
    const components = filePath.slice(root.length).split(/[\\/]/)
    for (const component of components) {
      if (component === "." || component === "..") continue
      if (/[:*?<>|"\u0001-\u001f]/u.test(component)) throw fail("INVALID_PATH", "不允许使用 Windows ADS 或无效路径字符。")
      if (/[. ]$/.test(component) || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\s*\.|$)/i.test(component)) {
        throw fail("INVALID_PATH", "不允许使用 Windows 设备名称或尾随点/空格组件。")
      }
    }
  }
}

export async function createWorkspaceTools({ root, home, permission = "workspace", confirm = async () => false, withFileLock = async (_path, action) => action() }) {
  if (!["ask", "workspace", "full"].includes(permission)) throw fail("INVALID_PERMISSION", "permission 必须是 ask、workspace 或 full。")
  if (!root || !home) throw fail("INVALID_CONFIG", "必须配置 root 和受保护的 home 路径。")
  const workspaceRoot = await realpath(root)
  const protectedHome = await canonicalExistingOrFuture(home)
  const rootKey = pathKey(workspaceRoot)
  const homeKey = pathKey(protectedHome)
  if (within(protectedHome, workspaceRoot)) throw fail("INVALID_CONFIG", "工作区不可位于 agent home 内。")

  async function canonicalExistingOrFuture(input) {
    let current = path.resolve(input)
    const suffix = []
    while (true) {
      try {
        return path.join(await realpath(current), ...suffix)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
        const node = await lstat(current).catch(err => {
          if (err.code === "ENOENT") return null
          throw err
        })
        if (node?.isSymbolicLink()) throw fail("INVALID_TARGET", "目标路径包含无法解析的链接。")
        const parent = path.dirname(current)
        if (parent === current) throw error
        suffix.unshift(path.basename(current))
        current = parent
      }
    }
  }

  function checkAccess(target) {
    const key = pathKey(target)
    if (within(homeKey, key)) throw fail("PROTECTED_PATH", "该路径属于 agent 配置或状态目录，禁止访问。")
    if (permission !== "full" && !within(rootKey, key)) throw fail("OUTSIDE_WORKSPACE", "目标路径位于工作区之外。")
  }

  async function resolveTarget(filePath) {
    validateRawPath(filePath)
    const absolute = path.resolve(workspaceRoot, filePath)
    checkAccess(absolute)
    const canonical = await canonicalExistingOrFuture(absolute)
    checkAccess(canonical)
    return canonical
  }

  async function assertSamePath(requestedPath, canonical) {
    const current = await resolveTarget(requestedPath)
    if (pathKey(current) !== pathKey(canonical)) throw fail("PATH_CHANGED", "目标路径解析结果已变化，取消操作。")
  }

  async function snapshot(file, signal) {
    abortIfNeeded(signal)
    const expected = await lstat(file, { bigint: true }).catch(error => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!expected) return { exists: false, bytes: Buffer.alloc(0), fileDigest: digest("") }
    if (!expected.isFile() || expected.nlink !== 1n) throw fail("INVALID_TARGET", "目标必须是不含硬链接别名的普通文件。")
    if (expected.size > BigInt(MAX_FILE_BYTES)) throw fail("FILE_TOO_LARGE", `文件超过 ${MAX_FILE_BYTES / (1024 * 1024)} MiB 安全上限；请使用更小的文本文件。`, { maxBytes: MAX_FILE_BYTES })
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat({ bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== expected.ino || stat.dev !== expected.dev) throw fail("FILE_CHANGED", "打开文件前目标已变化。")
      const chunks = []
      let total = 0
      while (true) {
        abortIfNeeded(signal)
        const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_FILE_BYTES + 1 - total))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        if (bytesRead === 0) break
        total += bytesRead
        if (total > MAX_FILE_BYTES) throw fail("FILE_TOO_LARGE", `文件超过 ${MAX_FILE_BYTES / (1024 * 1024)} MiB 安全上限；请使用更小的文本文件。`, { maxBytes: MAX_FILE_BYTES })
        chunks.push(chunk.subarray(0, bytesRead))
      }
      const bytes = Buffer.concat(chunks, total)
      return { exists: true, bytes, fileDigest: digest(bytes), stat }
    } finally {
      await handle.close()
    }
  }

  function decodeText(bytes) {
    if (bytes.includes(0)) throw fail("BINARY_FILE", "拒绝读取包含 NUL 字节的二进制文件。")
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw fail("BINARY_FILE", "该文件不是有效的 UTF-8 文本。")
    }
  }

  async function authorizeWrite(file, operation, signal) {
    if (permission !== "ask") return
    abortIfNeeded(signal)
    const approved = await confirm(`${operation} ${file}?`, signal)
    abortIfNeeded(signal)
    if (!approved) throw fail("PERMISSION_DENIED", `未获准${operation}：${file}`)
  }

  async function atomicWrite(requestedPath, file, bytes, initial, signal, assertOwned = () => {}) {
    abortIfNeeded(signal)
    await mkdir(path.dirname(file), { recursive: true })
    await assertSamePath(requestedPath, file)
    const temp = path.join(path.dirname(file), `.nikoniko-tmp-${randomBytes(12).toString("hex")}`)
    let handle
    let createdTemp = false
    try {
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      createdTemp = true
      if (initial.stat) await handle.chmod(Number(initial.stat.mode & 0o777n))
      await handle.writeFile(bytes, { signal })
      await handle.sync()
      await handle.close()
      handle = undefined
      await verifyUnchanged(requestedPath, file, initial, signal)
      abortIfNeeded(signal)
      assertOwned()
      await assertSamePath(requestedPath, file)
      abortIfNeeded(signal)
      if (initial.exists) await rename(temp, file)
      else await link(temp, file)
    } catch (error) {
      if (signal?.aborted) throw fail("ABORTED", "操作已取消。")
      if (error.code === "EEXIST") throw fail("FILE_CHANGED", "文件在写入前已创建；未覆盖，请重新读取后重试。")
      if (["FILE_CHANGED", "PATH_CHANGED", "PROTECTED_PATH", "OUTSIDE_WORKSPACE", "INVALID_TARGET", "LEASE_LOST", "ABORTED"].includes(error.code)) throw error
      throw fail("WRITE_FAILED", `写入未成功：${error.message}`)
    } finally {
      if (handle) await handle.close().catch(() => {})
      if (createdTemp) await rm(temp, { force: true }).catch(() => {})
    }
  }

  async function verifyUnchanged(requestedPath, file, initial, signal) {
    await assertSamePath(requestedPath, file)
    const current = await snapshot(file, signal)
    if (current.exists !== initial.exists || current.fileDigest !== initial.fileDigest || current.stat?.ino !== initial.stat?.ino || current.stat?.dev !== initial.stat?.dev || current.stat?.mtimeNs !== initial.stat?.mtimeNs || current.stat?.ctimeNs !== initial.stat?.ctimeNs) {
      throw fail("FILE_CHANGED", "等待期间文件已变化；未覆盖，请重新读取后重试。", { observedDigest: initial.fileDigest, actualDigest: current.fileDigest })
    }
  }

  async function editOrWrite(name, input, signal) {
    const file = await resolveTarget(input.filePath)
    const initial = await snapshot(file, signal)
    const beforeDigest = initial.fileDigest
    if (!initial.exists && name === "edit" && input.oldString !== "") throw fail("NOT_FOUND", `编辑目标不存在：${file}`)
    if (input.expectedDigest !== undefined && input.expectedDigest !== beforeDigest) throw fail("DIGEST_MISMATCH", "文件摘要与 expectedDigest 不一致。", { expectedDigest: input.expectedDigest, actualDigest: beforeDigest })
    const loadedText = initial.exists ? decodeText(initial.bytes) : ""
    let nextText
    if (name === "edit") {
      if (typeof input.oldString !== "string" || typeof input.newString !== "string") throw fail("INVALID_INPUT", "oldString 和 newString 必须是字符串。")
      const ending = loadedText.includes("\r\n") ? "\r\n" : "\n"
      const oldString = input.oldString.replaceAll("\r\n", "\n").replaceAll("\n", ending)
      const newString = input.newString.replaceAll("\r\n", "\n").replaceAll("\n", ending)
      try { nextText = upstreamReplace(loadedText, oldString, newString, input.replaceAll === true) } catch (error) { throw fail("EDIT_CONFLICT", error.message) }
    } else {
      if (typeof input.content !== "string") throw fail("INVALID_INPUT", "content 必须是字符串。")
      nextText = input.content
    }
    if (loadedText.startsWith("\uFEFF") && !nextText.startsWith("\uFEFF")) nextText = `\uFEFF${nextText}`
    const nextBytes = Buffer.from(nextText, "utf8")
    if (initial.exists && nextBytes.equals(initial.bytes)) {
      await verifyUnchanged(input.filePath, file, initial, signal)
      return { path: file, fileDigest: beforeDigest, bytes: initial.bytes.length, written: false, operation: name }
    }

    return withFileLock(file, async (assertOwned = () => {}) => {
      abortIfNeeded(signal)
      assertOwned()
      await assertSamePath(input.filePath, file)
      const latest = await snapshot(file, signal)
      if (latest.exists !== initial.exists || latest.fileDigest !== beforeDigest) throw fail("FILE_CHANGED", "确认或等待期间文件已变化；未覆盖，请重新读取后重试。", { observedDigest: beforeDigest, actualDigest: latest.fileDigest })
      await authorizeWrite(file, name === "edit" ? "编辑" : "写入", signal)
      await assertSamePath(input.filePath, file)
      const afterConfirm = await snapshot(file, signal)
      if (afterConfirm.exists !== initial.exists || afterConfirm.fileDigest !== beforeDigest) throw fail("FILE_CHANGED", "确认期间文件已变化；未覆盖，请重新读取后重试。", { observedDigest: beforeDigest, actualDigest: afterConfirm.fileDigest })
      assertOwned()
      await atomicWrite(input.filePath, file, nextBytes, initial, signal, assertOwned)
      return { path: file, fileDigest: digest(nextBytes), bytes: nextBytes.length, written: true, operation: name }
    })
  }

  async function read(input, signal, rawSnapshot = false) {
    const file = await resolveTarget(input.filePath)
    let info
    try { info = await lstat(file) } catch (error) { throw fail(error.code === "ENOENT" ? "NOT_FOUND" : "READ_FAILED", `无法访问路径：${error.message}`) }
    if (info.isSymbolicLink()) throw fail("INVALID_TARGET", "拒绝读取符号链接路径。")
    const offset = input.offset ?? 1
    const limit = input.limit ?? DEFAULT_READ_LIMIT
    if (!Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit) || limit < 0) throw fail("INVALID_INPUT", "offset 必须大于等于 1，limit 必须是非负整数。")
    abortIfNeeded(signal)
    if (info.isDirectory()) {
      await assertSamePath(input.filePath, file)
      const all = (await readdir(file, { withFileTypes: true })).map(item => item.name + (item.isDirectory() ? "/" : "")).sort((a, b) => a.localeCompare(b))
      await assertSamePath(input.filePath, file)
      const selected = all.slice(offset - 1, offset - 1 + limit)
      return { path: file, fileDigest: null, entries: selected, offset, totalEntries: all.length, truncated: offset - 1 + selected.length < all.length }
    }
    if (!info.isFile()) throw fail("INVALID_TARGET", "只支持读取普通文件或目录。")
    const loaded = await snapshot(file, signal)
    await assertSamePath(input.filePath, file)
    const text = decodeText(loaded.bytes)
    if (rawSnapshot) return { text }
    const lineText = text.replace(/^\uFEFF/, "")
    const allLines = lineText.split(/\r\n|\n|\r/)
    if (lineText === "") allLines.length = 0
    else if (/(?:\r\n|\n|\r)$/.test(lineText)) allLines.pop()
    const raw = []
    let bytes = 0
    let cut = false
    let more = false
    for (const line of allLines.slice(offset - 1)) {
      if (raw.length >= limit) { more = true; break }
      const clipped = line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX : line
      const size = Buffer.byteLength(clipped, "utf8") + (raw.length ? 1 : 0)
      if (bytes + size > MAX_BYTES) { cut = true; more = true; break }
      raw.push(clipped); bytes += size
    }
    if (offset - 1 > allLines.length || (offset - 1 === allLines.length && allLines.length > 0)) throw fail("OFFSET_OUT_OF_RANGE", `Offset ${offset} 超出文件行数（${allLines.length}）。`)
    const last = raw.length ? offset + raw.length - 1 : offset - 1
    const next = last + 1
    let output = `<path>${file}</path>\n<type>file</type>\n<content>\n${raw.map((line, i) => `${i + offset}: ${line}`).join("\n")}`
    if (cut) output += `\n\n(Output capped at 50 KB. Showing lines ${offset}-${last}. Use offset=${next} to continue.)`
    else if (more) output += `\n\n(Showing lines ${offset}-${last} of ${allLines.length}. Use offset=${next} to continue.)`
    else output += `\n\n(End of file - total ${allLines.length} lines)`
    output += "\n</content>"
    return { path: file, fileDigest: loaded.fileDigest, output, text: raw.join("\n"), lineStart: offset, lineEnd: last, totalLines: allLines.length, truncated: more || cut }
  }

  return {
    // Versioned chapter documents consume the original text, not the display page.
    readSnapshot: async (filePath, signal) => {
      const result = await read({ filePath }, signal, true)
      if (typeof result.text !== "string") throw fail("INVALID_TARGET", "章节副本必须是普通文本文件。")
      return result.text
    },
    /** @param {"read" | "edit" | "write"} name @param {{filePath: string, content?: string, oldString?: string, newString?: string, replaceAll?: boolean, expectedDigest?: string, offset?: number, limit?: number}} input @param {{signal?: AbortSignal}} options */
    execute: async (name, input, { signal } = {}) => {
      try {
        if (!input || typeof input !== "object" || Array.isArray(input)) throw fail("INVALID_INPUT", "工具参数必须为对象。")
        if (name === "read") return await read(input, signal)
        if (name === "edit" || name === "write") return await editOrWrite(name, input, signal)
        throw fail("UNKNOWN_TOOL", `未知文件工具：${name}`)
      } catch (error) {
        if (!error.code) error.code = "IO_ERROR"
        throw error
      }
    },
  }
}
