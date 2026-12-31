import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { dirname, join, resolve } from "node:path"
import { URL } from "node:url"

import { booksRootFor, isInsideRoot } from "./account-store.mjs"

const BOOK_FILE = /^books\/w\d+\/([^/]+)\/(.+)$/u
const SKIPPED_BOOKS = new Set(["_held-folio"])
const SESSION_FILE = /^sessions\/[A-Za-z0-9_-]{1,64}\.json$/u
const BOOK_MANIFEST_PATH = "account/project-books.json"
const MAX_BOOKS_PER_SYNC = 200

function decodeContent(value) {
  return typeof value === "string" && value.startsWith("b64:")
    ? Buffer.from(value.slice(4), "base64")
    : Buffer.from(String(value ?? ""), "utf8")
}

/**
 * The desktop work directory may hold many folders that are not registered
 * projects. The sync snapshot carries the authoritative book list so the web
 * shelf registers exactly the same books as the desktop shelf.
 */
function parseBookManifest(files) {
  const raw = files[BOOK_MANIFEST_PATH]
  if (typeof raw !== "string") return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.books)) return undefined
  const books = new Map()
  for (const item of parsed.books) {
    if (item === null || typeof item !== "object") continue
    if (typeof item.bookId !== "string" || typeof item.displayName !== "string") continue
    const bookId = item.bookId
    const displayName = item.displayName.trim()
    if (
      bookId.length === 0
      || bookId === "."
      || bookId === ".."
      || bookId.includes("/")
      || bookId.includes("\\")
      || bookId.includes("\0")
      || SKIPPED_BOOKS.has(bookId)
      || displayName.length === 0
      || displayName.length > 200
    ) continue
    books.set(bookId, displayName)
  }
  return books
}

function callRpc({ upstream, serviceToken, method, payload }) {
  const target = new URL(upstream)
  const path = target.pathname === "/" ? "/rpc" : `${target.pathname}${target.search}`
  const body = Buffer.from(JSON.stringify({
    protocolVersion: "worldseed.v1",
    requestId: randomUUID(),
    method,
    payload,
  }), "utf8")
  return new Promise((resolveResponse, reject) => {
    const upstreamRequest = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: "POST",
      path,
      headers: {
        authorization: `Bearer ${serviceToken}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    }, (upstreamResponse) => {
      const chunks = []
      upstreamResponse.on("data", (chunk) => { chunks.push(chunk) })
      upstreamResponse.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        try {
          resolveResponse(JSON.parse(text))
        } catch {
          reject(new Error(`上游响应无效 (${upstreamResponse.statusCode ?? 0})`))
        }
      })
    })
    upstreamRequest.setTimeout(60_000, () => upstreamRequest.destroy(new Error("上游请求超时")))
    upstreamRequest.on("error", reject)
    upstreamRequest.end(body)
  })
}

/**
 * Materialize a desktop sync snapshot into the account's web bookshelf, so the
 * web workbench (which reads booksRoot + the backend project registry) sees the
 * same books that the desktop client pushed into the Git sync repository.
 */
export function createSyncMaterializer(options) {
  const booksRoot = resolve(options.booksRoot)
  let queue = Promise.resolve()

  async function materialize(accountId, files) {
    const run = queue.then(() => materializeNow(accountId, files), () => materializeNow(accountId, files))
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  async function materializeNow(accountId, files) {
    if (files === null || typeof files !== "object" || Array.isArray(files)) return
    const root = booksRootFor(booksRoot, accountId)
    await mkdir(root, { recursive: true })

    const grouped = new Map()
    for (const [path, content] of Object.entries(files)) {
      const match = BOOK_FILE.exec(path)
      if (match === null) continue
      const [, bookId, relativePath] = match
      if (SKIPPED_BOOKS.has(bookId) || SESSION_FILE.test(relativePath)) continue
      if (relativePath.startsWith("/") || relativePath.includes("..") || relativePath.includes("\0")) continue
      const entries = grouped.get(bookId) ?? new Map()
      entries.set(relativePath, content)
      grouped.set(bookId, entries)
    }
    const bookManifest = parseBookManifest(files)
    if (bookManifest !== undefined) {
      for (const bookId of [...grouped.keys()]) {
        if (!bookManifest.has(bookId)) grouped.delete(bookId)
      }
    }
    if (grouped.size === 0) return
    if (grouped.size > MAX_BOOKS_PER_SYNC) {
      throw new Error(`单次同步书籍数量超过上限 (${MAX_BOOKS_PER_SYNC})`)
    }

    const listed = await callRpc({
      upstream: options.upstream,
      serviceToken: options.serviceToken,
      method: "project.list",
      payload: {},
    })
    if (listed?.ok !== true) {
      throw new Error(listed?.error?.message ?? "读取网页书架失败")
    }
    const registered = new Map()
    for (const project of listed.data?.projects ?? []) {
      if (!isInsideRoot(root, project.workspaceRootRef)) continue
      const relative = project.workspaceRootRef.slice(root.length + 1)
      const bookId = relative.split("/")[0]
      if (bookId !== undefined && bookId.length > 0) registered.set(bookId, project)
    }

    for (const [bookId, entries] of grouped) {
      const targetRoot = join(root, bookId)
      if (!isInsideRoot(root, targetRoot) || targetRoot === root) continue
      const expectedName = bookManifest?.get(bookId)
      const existing = registered.get(bookId)
      if (existing === undefined) {
        // Without the authoritative book manifest never promote a folder to a book.
        if (expectedName === undefined) continue
        const created = await callRpc({
          upstream: options.upstream,
          serviceToken: options.serviceToken,
          method: "project.create",
          payload: {
            projectId: randomUUID(),
            displayName: expectedName,
            workspaceRootRef: targetRoot,
          },
        })
        if (created?.ok !== true) {
          throw new Error(`注册书籍「${bookId}」失败：${created?.error?.message ?? "未知错误"}`)
        }
      } else if (expectedName !== undefined && existing.displayName !== expectedName) {
        const renamed = await callRpc({
          upstream: options.upstream,
          serviceToken: options.serviceToken,
          method: "project.rename",
          payload: {
            projectId: existing.projectId,
            workspaceRootRef: existing.workspaceRootRef,
            displayName: expectedName,
          },
        })
        if (renamed?.ok !== true) {
          throw new Error(`更新书籍「${bookId}」名称失败：${renamed?.error?.message ?? "未知错误"}`)
        }
      }
      for (const [relativePath, content] of entries) {
        const target = join(targetRoot, relativePath)
        if (!isInsideRoot(targetRoot, target)) continue
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, decodeContent(content))
      }
    }
  }

  return { materialize }
}
