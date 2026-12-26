import { createHash } from "node:crypto"
import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { join, relative } from "node:path"
import { crc32 } from "node:zlib"
import { Zip, ZipDeflate } from "fflate"
import { fromBufferPromise } from "yauzl"
import { BOOK_ZIP_MAX_BYTES, folioUiStateSchema, idSchema, storedObjectReferenceIdSchema } from "@starseafolio/contracts"
import { fixedTopLevelDirectories } from "../../core/workspace/project-manifest.js"
import { isSharedPresentationPath } from "../../core/workspace/work-description-rules.js"
import { openNativeDatabase } from "../sqlite/sqlite-database.js"
import { dataVersion, readBookTables } from "../sqlite/book-transfer-data.js"
import type { InternalProjectStore } from "../../application/workspace/index.js"

const MAX_ENTRIES = 12_000, MAX_TOTAL = 192 * 1024 * 1024
const LITE_MAX_TOTAL = BOOK_ZIP_MAX_BYTES
const nameOfManifest = "starsea-book.json", nameOfData = "project/tables.json"
const nameOfLiteManifest = "starsea-book-lite.json"
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const topDirs: readonly string[] = fixedTopLevelDirectories
const coverPattern = /^workspace\/\.worldseed\/cover\.(png|jpe?g|gif|webp|bmp)$/iu
const maxSize = (path: string) => path === nameOfData ? 96 * 1024 * 1024 : path === nameOfManifest || path === nameOfLiteManifest ? 4 * 1024 * 1024 : 32 * 1024 * 1024
const isFolioRuntimePath = (name: string) => name === "workspace/.folio/" || name.startsWith("workspace/.folio/")

function safePath(path: string) {
  const bare = path.replace(/\/$/u, "")
  if (!bare || bare.length > 1024 || bare.split("/").some(p => !p || p === "." || p === ".." || /[<>:"\\|?*\u0000-\u001f]|[ .]$/u.test(p) || /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p))) throw new Error(`ZIP 条目路径不可跨端使用：${path}`)
}
function allowed(name: string): boolean {
  const directory = name.endsWith("/"), path = name.replace(/\/$/u, "")
  if (path === nameOfData || path === nameOfManifest) return !directory
  if (path.startsWith("workspace/")) {
    const bookPath = path.slice(10), top = bookPath.split("/")[0]!
    if (top === ".folio") return (directory && bookPath === ".folio") || (!directory && bookPath === ".folio/ui-state.json")
    if (top === ".worldseed") return (directory && bookPath === ".worldseed") || (!directory && coverPattern.test(path))
    return topDirs.includes(top) && !isSharedPresentationPath(bookPath) && (directory || /\.md$/iu.test(path) || /^设定集\/人物\/[^/]+\.json$/u.test(bookPath))
  }
  if (path.startsWith("store/objects/documents/")) return !directory && /^store\/objects\/documents\/[^/]+\.md$/u.test(path) && storedObjectReferenceIdSchema.safeParse(path.split("/").at(-1)!.slice(0,-3)).success
  if (/^store\/objects\/(?:prompts|external-content)(?:\/|$)/u.test(path)) return true
  return directory && /^(?:store\/(?:objects(?:\/documents)?))$/u.test(path)
}

type DiskItem = { name: string; path: string; size: number; stamp: number }
async function inventory(root: string, prefix: string): Promise<DiskItem[]> {
  const result: DiskItem[] = []
  async function visit(parent: string, parentName: string) {
    for (const entry of (await readdir(parent, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      const path = join(parent, entry.name), name = `${parentName}/${entry.name}${entry.isDirectory() ? "/" : ""}`
      if (entry.isSymbolicLink() && (allowed(name) || allowed(name + "/"))) throw new Error(`书籍目录含有链接：${name}`)
      if (!allowed(name)) continue
      safePath(name)
      const stat = await lstat(path)
      if ((!stat.isFile() && !stat.isDirectory()) || stat.isDirectory() !== entry.isDirectory() || relative(path, await realpath(path)) !== "") throw new Error(`书籍文件不是普通文件：${name}`)
      if (!entry.isDirectory() && stat.size > maxSize(name)) throw new Error(`书籍文件过大：${name}`)
      result.push({ name, path, size: entry.isDirectory() ? 0 : stat.size, stamp: entry.isDirectory() ? 0 : stat.mtimeMs })
      if (result.length > MAX_ENTRIES) throw new Error("书籍包条目过多")
      if (entry.isDirectory()) await visit(path, name.slice(0,-1))
    }
  }
  await visit(root, prefix)
  return result
}

class SnapshotChanged extends Error {}

export type BookZipProgress = (percent: number, label: string) => void | Promise<void>
const yieldTick = () => new Promise<void>(resolve => setImmediate(resolve))

async function compressEntries(entries: Record<string, Uint8Array>, onProgress?: BookZipProgress) {
  const names = Object.keys(entries)
  const chunks: Uint8Array[] = []
  let failure: Error | undefined
  const archive = new Zip((error, data) => {
    if (error) failure = error
    else if (data.length > 0) chunks.push(data)
  })
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!
    const entry = new ZipDeflate(name, { level: 4 })
    archive.add(entry)
    entry.push(entries[name]!, true)
    if (failure) throw failure
    if ((i + 1) % 12 === 0 || i + 1 === names.length) {
      await onProgress?.(70 + Math.round(25 * (i + 1) / names.length), "正在压缩打包…")
      await yieldTick()
    }
  }
  archive.end()
  if (failure) throw failure
  return Buffer.concat(chunks)
}

export async function exportBookZip(workspace: string, store: InternalProjectStore, coverDataUrl?: string,
  beforeSnapshot?: () => Promise<void>, onProgress?: BookZipProgress) {
  // The UI can show a published chapter before its automatic history save completes.
  // Wait for actual local writes, not model jobs or an arbitrary delay; still detect concurrent changes.
  for (let attempt = 1; ; attempt++) {
    await beforeSnapshot?.()
    try { return await snapshotBook(workspace, store, coverDataUrl, onProgress) }
    catch (error) { if (!(error instanceof SnapshotChanged) || attempt >= 3) throw error }
  }
}

async function snapshotBook(workspace: string, store: InternalProjectStore, coverDataUrl?: string, onProgress?: BookZipProgress) {
  const db = openNativeDatabase(store.projectDatabaseRef)
  const scan = async () => [...await inventory(workspace, "workspace"), ...await inventory(store.internalStoreRef, "store")]
  try {
    await onProgress?.(8, "正在盘点书籍目录…")
    const initial = dataVersion(db), items = await scan()
    const entries: Record<string, Uint8Array> = Object.create(null)
    await onProgress?.(15, "正在读取治理数据…")
    entries[nameOfData] = readBookTables(db)
    await onProgress?.(25, "正在读取设定与正文文件…")
    if (entries[nameOfData].length > maxSize(nameOfData) || items.reduce((s,f) => s + f.size, entries[nameOfData].length) > MAX_TOTAL) throw new Error("书籍内容超过整书迁移大小限制")
    let doneBytes = 0
    const totalBytes = Math.max(1, items.reduce((sum, item) => sum + item.size, 0))
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      entries[item.name] = item.name.endsWith("/") ? Buffer.alloc(0) : await readFile(item.path)
      doneBytes += item.size
      if ((i + 1) % 12 === 0 || i + 1 === items.length) {
        await onProgress?.(25 + Math.round(38 * doneBytes / totalBytes), "正在读取设定与正文文件…")
        await yieldTick()
      }
    }
    await onProgress?.(65, "正在核对文件变化…")
    const after = await scan(), changed = items.find((item, i) => item.name !== after[i]?.name || item.size !== after[i]?.size || item.stamp !== after[i]?.stamp)
    if (changed || items.length !== after.length) throw new SnapshotChanged(`导出时书籍文件发生变化（${changed?.name ?? "目录"}），请在保存后重新导出`)
    if (initial !== dataVersion(db)) throw new SnapshotChanged("导出时书籍记录发生变化，请在保存或讨论结束后重新导出")
    if (coverDataUrl) {
      const [, type, bytes] = /^data:image\/(png|jpeg|gif|webp|bmp);base64,(.+)$/u.exec(coverDataUrl) ?? []
      if (!type || !bytes) throw new Error("书籍封面格式无效")
      for (const key of Object.keys(entries)) if (coverPattern.test(key)) delete entries[key]
      entries[`workspace/.worldseed/cover.${type === "jpeg" ? "jpg" : type}`] = Buffer.from(bytes, "base64")
    }
    const names = Object.keys(entries)
    if (names.length >= MAX_ENTRIES || new Set(names.map(keyOf)).size !== names.length) throw new Error("书籍包含过多或在目标平台重名的文件")
    entries[nameOfManifest] = json({ format: "starseafolio.book", version: 2, projectId: store.projectId,
      files: Object.fromEntries(names.map(k => [k, hash(entries[k]!)])) })
    if (Object.values(entries).reduce((s,b) => s+b.length,0) > MAX_TOTAL || entries[nameOfManifest].length > maxSize(nameOfManifest)) throw new Error("书籍包内容过大")
    await onProgress?.(70, "正在压缩打包…")
    const zip = await compressEntries(entries, onProgress)
    if (zip.length > BOOK_ZIP_MAX_BYTES) throw new Error("整书 ZIP 超过 64 MiB 限制")
    await onProgress?.(100, "打包完成")
    return zip
  } finally { db.close() }
}
const keyOf = (name: string) => name.replace(/\/$/u, "").normalize("NFC").toLowerCase()
export async function parseBookZip(buffer: Buffer) {
  const files = new Map<string, Buffer>(), keys = new Set<string>()
  if (buffer.length > BOOK_ZIP_MAX_BYTES) throw new Error("整书 ZIP 超过 64 MiB 限制")
  const zip = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true }).catch(() => { throw new Error("不是有效的整书 ZIP，或文件已损坏") })
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error("ZIP 条目过多")
    let total = 0
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName, key = keyOf(name), kind = (entry.externalFileAttributes >>> 16) & 0xf000
      safePath(name)
      if (!allowed(name) || keys.has(key) || entry.isEncrypted() || (kind !== 0 && kind !== (name.endsWith("/") ? 0x4000 : 0x8000))) throw new Error(`ZIP 包含不支持或重复的条目：${name}`)
      keys.add(key); total += entry.uncompressedSize
      if (total > MAX_TOTAL || entry.uncompressedSize > maxSize(name) || (name.endsWith("/") && entry.uncompressedSize !== 0)) throw new Error("ZIP 解压大小超过限制")
      const stream = await zip.openReadStreamPromise(entry), chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of stream) {
        bytes += chunk.length
        if (bytes > entry.uncompressedSize) throw new Error("ZIP 条目长度不符")
        chunks.push(chunk as Buffer)
      }
      const data = Buffer.concat(chunks, bytes)
      if (bytes !== entry.uncompressedSize || crc32(data) !== entry.crc32) throw new Error(`ZIP 完整性校验失败：${name}`)
      files.set(name, data)
    }
  } finally { zip.close() }
  const manifest = JSON.parse(files.get(nameOfManifest)?.toString("utf8") ?? "null") as { format: string; version: number; projectId: string; files: Record<string,string> } | null
  files.delete(nameOfManifest)
  if (!manifest || manifest.format !== "starseafolio.book" || (manifest.version !== 1 && manifest.version !== 2) || !idSchema.safeParse(manifest.projectId).success || !manifest.files || Object.keys(manifest.files).length !== files.size || !files.has(nameOfData)) throw new Error("不是受支持的星海余页整书迁移包，或清单不完整")
  for (const [name, data] of files) if (manifest.files[name] !== hash(data)) throw new Error(`书籍包清单校验失败：${name}`)
  const data = files.get(nameOfData)!; files.delete(nameOfData)
  const covers = [...files.keys()].filter(k => coverPattern.test(k))
  if (covers.length > 1 || (covers[0] && files.get(covers[0])!.length > 6 * 1024 * 1024)) throw new Error("书籍包封面异常")
  const cover = covers[0], type = cover?.split(".").at(-1)?.toLowerCase()
  const ui = files.get("workspace/.folio/ui-state.json")
  if (ui) folioUiStateSchema.parse(JSON.parse(ui.toString("utf8")))
  return { projectId: manifest.projectId, data, files, ...(cover ? { coverDataUrl: `data:image/${type === "jpg" ? "jpeg" : type};base64,${files.get(cover)!.toString("base64")}` } : {}) }
}

/**
 * Lightweight book archive: workspace directories and prose/setting files only.
 * No graph database, discussion history, checkpoints, or .folio UI runtime state.
 */
export async function exportLightBookZip(workspace: string, displayName: string, coverDataUrl?: string,
  onProgress?: BookZipProgress): Promise<Buffer> {
  const name = displayName.trim()
  if (!name || name.length > 200) throw new Error("书籍名称无效")
  if (coverDataUrl) {
    const [, type, bytes] = /^data:image\/(png|jpeg|gif|webp|bmp);base64,(.+)$/u.exec(coverDataUrl) ?? []
    if (!type || !bytes) throw new Error("书籍封面格式无效")
    if (Buffer.from(bytes, "base64").length > 6 * 1024 * 1024) throw new Error("书籍封面过大")
  }
  await onProgress?.(8, "正在盘点书籍目录…")
  const items = (await inventory(workspace, "workspace")).filter(item => !isFolioRuntimePath(item.name))
  const entries: Record<string, Uint8Array> = Object.create(null)
  let total = 0, doneBytes = 0
  const totalBytes = Math.max(1, items.reduce((sum, item) => sum + item.size, 0))
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.name.endsWith("/")) entries[item.name] = Buffer.alloc(0)
    else {
      if (total + item.size > LITE_MAX_TOTAL) throw new Error("轻量书籍 ZIP 超过 64 MiB 限制")
      entries[item.name] = await readFile(item.path)
      total += item.size
      doneBytes += item.size
    }
    if ((i + 1) % 12 === 0 || i + 1 === items.length) {
      await onProgress?.(10 + Math.round(55 * doneBytes / totalBytes), "正在读取设定与正文文件…")
      await yieldTick()
    }
  }
  const names = Object.keys(entries)
  if (names.length >= MAX_ENTRIES || new Set(names.map(keyOf)).size !== names.length) throw new Error("书籍包含过多或在目标平台重名的文件")
  entries[nameOfLiteManifest] = json({
    format: "starseafolio.book.lite", version: 1, name,
    files: Object.fromEntries(names.map(k => [k, hash(entries[k]!)])),
    ...(coverDataUrl ? { coverDataUrl } : {}),
  })
  await onProgress?.(70, "正在压缩打包…")
  const zip = await compressEntries(entries, onProgress)
  if (zip.length > BOOK_ZIP_MAX_BYTES) throw new Error("轻量书籍 ZIP 超过 64 MiB 限制")
  await onProgress?.(100, "打包完成")
  return zip
}

export async function detectBookZipKind(buffer: Buffer): Promise<"full" | "lite"> {
  if (buffer.length > BOOK_ZIP_MAX_BYTES) throw new Error("书籍 ZIP 不是普通文件或超过 64 MiB")
  const zip = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true }).catch(() => { throw new Error("不是有效的整书 ZIP，或文件已损坏") })
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === nameOfLiteManifest) return "lite"
      if (entry.fileName === nameOfManifest || entry.fileName === nameOfData) return "full"
    }
    throw new Error("不是受支持的星海余页整书迁移包，或清单不完整")
  } finally { zip.close() }
}

export async function parseLightBookZip(buffer: Buffer) {
  const files = new Map<string, Buffer>(), keys = new Set<string>()
  if (buffer.length > BOOK_ZIP_MAX_BYTES) throw new Error("轻量书籍 ZIP 超过 64 MiB 限制")
  const zip = await fromBufferPromise(buffer, { strictFileNames: true, validateEntrySizes: true }).catch(() => { throw new Error("不是有效的整书 ZIP，或文件已损坏") })
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error("ZIP 条目过多")
    let total = 0
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName, key = keyOf(name), kind = (entry.externalFileAttributes >>> 16) & 0xf000
      safePath(name)
      if ((name !== nameOfLiteManifest && !allowed(name)) || isFolioRuntimePath(name) || keys.has(key) || entry.isEncrypted()
        || (kind !== 0 && kind !== (name.endsWith("/") ? 0x4000 : 0x8000))) throw new Error(`ZIP 包含不支持或重复的条目：${name}`)
      keys.add(key); total += entry.uncompressedSize
      if (total > LITE_MAX_TOTAL || entry.uncompressedSize > maxSize(name) || (name.endsWith("/") && entry.uncompressedSize !== 0)) throw new Error("ZIP 解压大小超过限制")
      const stream = await zip.openReadStreamPromise(entry), chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of stream) {
        bytes += chunk.length
        if (bytes > entry.uncompressedSize) throw new Error("ZIP 条目长度不符")
        chunks.push(chunk as Buffer)
      }
      const data = Buffer.concat(chunks, bytes)
      if (bytes !== entry.uncompressedSize || crc32(data) !== entry.crc32) throw new Error(`ZIP 完整性校验失败：${name}`)
      files.set(name, data)
    }
  } finally { zip.close() }
  const raw = files.get(nameOfLiteManifest)?.toString("utf8")
  const manifest = raw === undefined ? null : JSON.parse(raw) as {
    format: string; version: number; name: string; files: Record<string,string>; coverDataUrl?: string
  } | null
  files.delete(nameOfLiteManifest)
  const workspaceFiles = new Map<string, Buffer>()
  for (const [name, data] of files) {
    if (!name.startsWith("workspace/") || name.endsWith("/")) continue
    workspaceFiles.set(name.slice(10), data)
  }
  if (!manifest || manifest.format !== "starseafolio.book.lite" || manifest.version !== 1
    || typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.length > 200
    || !manifest.files || Object.keys(manifest.files).length !== files.size || workspaceFiles.size === 0) {
    throw new Error("不是受支持的星海余页轻量书籍包，或清单不完整")
  }
  for (const [name, data] of files) if (manifest.files[name] !== hash(data)) throw new Error(`书籍包清单校验失败：${name}`)
  const coverDataUrl = manifest.coverDataUrl
  if (coverDataUrl !== undefined && !/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+=*$/u.test(coverDataUrl)
    || (coverDataUrl !== undefined && Buffer.from(coverDataUrl.split(",")[1] ?? "", "base64").length > 6 * 1024 * 1024)) {
    throw new Error("书籍包封面异常")
  }
  return { displayName: manifest.name.trim(), files: workspaceFiles, ...(coverDataUrl ? { coverDataUrl } : {}) }
}
