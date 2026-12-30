import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { deflateSync, inflateSync } from "node:zlib"

const SYNC_REF = "refs/heads/starsea-sync"
const FILE_MODE = "100644"

function objectPath(gitdir, oid) {
  if (!/^[0-9a-f]{40}$/u.test(oid)) throw new Error("Invalid git object id")
  return join(gitdir, "objects", oid.slice(0, 2), oid.slice(2))
}

export async function initBare(gitdir) {
  await mkdir(join(gitdir, "objects"), { recursive: true })
  await mkdir(join(gitdir, "refs", "heads"), { recursive: true })
  if (!existsSync(join(gitdir, "HEAD"))) {
    await writeFile(join(gitdir, "HEAD"), `ref: ${SYNC_REF}\n`, "utf8")
  }
}

export async function writeObject(gitdir, type, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
  const header = Buffer.from(`${type} ${body.length}\0`, "utf8")
  const full = Buffer.concat([header, body])
  const oid = createHash("sha1").update(full).digest("hex")
  const target = objectPath(gitdir, oid)
  if (!existsSync(target)) {
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
    await writeFile(temporary, deflateSync(full))
    try {
      await writeFile(target, deflateSync(full), { flag: "wx" })
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
    } finally {
      try { await import("node:fs/promises").then(({ rm }) => rm(temporary, { force: true })) } catch { /* ignore */ }
    }
  }
  return oid
}

export async function readObject(gitdir, oid) {
  const raw = inflateSync(await readFile(objectPath(gitdir, oid)))
  const separator = raw.indexOf(0)
  if (separator < 0) throw new Error("Invalid git object")
  const header = raw.subarray(0, separator).toString("utf8")
  const match = /^([a-z]+) (\d+)$/u.exec(header)
  if (match === null) throw new Error("Invalid git object header")
  const body = raw.subarray(separator + 1)
  if (body.length !== Number(match[2])) throw new Error("Invalid git object size")
  return { type: match[1], content: body }
}

export async function writeBlob(gitdir, content) {
  return writeObject(gitdir, "blob", content)
}

export async function readBlob(gitdir, oid) {
  const object = await readObject(gitdir, oid)
  if (object.type !== "blob") throw new Error("Expected git blob")
  return object.content
}

function treeSortKey(entry) {
  return entry.name.endsWith("/") || entry.isTree ? `${entry.name}/` : entry.name
}

function compareBuf(a, b) {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}

export async function writeTree(gitdir, entries) {
  const sorted = [...entries].sort((left, right) => {
    const a = Buffer.from(treeSortKey(left), "utf8")
    const b = Buffer.from(treeSortKey(right), "utf8")
    return compareBuf(a, b)
  })
  const chunks = []
  for (const entry of sorted) {
    if (!/^[0-9a-f]{40}$/u.test(entry.oid)) throw new Error("Invalid tree entry oid")
    chunks.push(Buffer.from(`${entry.mode ?? FILE_MODE} ${entry.name}\0`, "utf8"))
    chunks.push(Buffer.from(entry.oid, "hex"))
  }
  return writeObject(gitdir, "tree", Buffer.concat(chunks))
}

export async function readTree(gitdir, oid) {
  const object = await readObject(gitdir, oid)
  if (object.type !== "tree") throw new Error("Expected git tree")
  const entries = []
  let offset = 0
  while (offset < object.content.length) {
    const space = object.content.indexOf(0x20, offset)
    const nul = object.content.indexOf(0, space + 1)
    if (space < 0 || nul < 0 || nul + 21 > object.content.length) throw new Error("Invalid git tree entry")
    const mode = object.content.subarray(offset, space).toString("utf8")
    const name = object.content.subarray(space + 1, nul).toString("utf8")
    const entryOid = object.content.subarray(nul + 1, nul + 21).toString("hex")
    entries.push({ mode, name, oid: entryOid })
    offset = nul + 21
  }
  return entries
}

export async function writeCommit(gitdir, input) {
  const identity = `${input.authorName ?? "StarseaFolio Sync"} <${input.authorEmail ?? "sync@starseafolio.local"}> ${input.timestamp ?? Math.floor(Date.now() / 1000)} +0000`
  const lines = [
    `tree ${input.tree}`,
    ...input.parents.map((parent) => `parent ${parent}`),
    `author ${identity}`,
    `committer ${identity}`,
    "",
    input.message ?? "sync\n",
  ]
  return writeObject(gitdir, "commit", lines.join("\n"))
}

export async function readCommit(gitdir, oid) {
  const object = await readObject(gitdir, oid)
  if (object.type !== "commit") throw new Error("Expected git commit")
  const text = object.content.toString("utf8")
  const split = text.indexOf("\n\n")
  if (split < 0) throw new Error("Invalid git commit")
  const headers = text.slice(0, split).split("\n")
  const tree = headers.find((line) => line.startsWith("tree "))?.slice(5)
  const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7))
  if (tree === undefined) throw new Error("Git commit has no tree")
  return { oid, tree, parents, message: text.slice(split + 2) }
}

export async function readCommitRaw(gitdir, oid) {
  const object = await readObject(gitdir, oid)
  if (object.type !== "commit") throw new Error("Expected git commit")
  return object.content
}

export async function writeRef(gitdir, ref, oid) {
  if (!/^[0-9a-f]{40}$/u.test(oid)) throw new Error("Invalid ref oid")
  const target = join(gitdir, ref)
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${oid}\n`, "utf8")
  const { rename, rm } = await import("node:fs/promises")
  try {
    await rename(temporary, target)
  } catch (error) {
    if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error
    await rm(target, { force: true })
    await rename(temporary, target)
  }
}

export async function readRef(gitdir, ref = SYNC_REF) {
  try {
    const value = (await readFile(join(gitdir, ref), "utf8")).trim()
    return /^[0-9a-f]{40}$/u.test(value) ? value : undefined
  } catch (error) {
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}

export async function isAncestor(gitdir, ancestorOid, descendantOid) {
  if (ancestorOid === descendantOid) return true
  if (ancestorOid === undefined || descendantOid === undefined) return false
  const seen = new Set()
  const queue = [descendantOid]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === ancestorOid) return true
    if (seen.has(current) || current === undefined) continue
    seen.add(current)
    try {
      const commit = await readCommit(gitdir, current)
      queue.push(...commit.parents)
    } catch {
      // Missing object: treat as non-ancestor.
    }
  }
  return false
}

export async function buildTreeFromFlatFiles(gitdir, files) {
  const root = createNode()
  for (const [path, content] of Object.entries(files)) {
    if (!isValidPath(path)) throw new Error(`Invalid sync path: ${path}`)
    const segments = path.split("/")
    const name = segments.pop()
    let node = root
    for (const segment of segments) {
      if (!node.dirs.has(segment)) node.dirs.set(segment, createNode())
      node = node.dirs.get(segment)
    }
    if (node.files.has(name)) throw new Error(`Duplicate sync path: ${path}`)
    node.files.set(name, await writeBlob(gitdir, content))
  }
  return writeNode(gitdir, root)
}

function createNode() {
  return { files: new Map(), dirs: new Map() }
}

async function writeNode(gitdir, node) {
  const entries = []
  for (const [name, oid] of node.files) entries.push({ mode: FILE_MODE, name, oid })
  for (const [name, child] of node.dirs) {
    entries.push({ mode: "040000", name, oid: await writeNode(gitdir, child), isTree: true })
  }
  return writeTree(gitdir, entries)
}

export function isValidPath(path) {
  return typeof path === "string"
    && path.length > 0
    && path.length <= 1024
    && !path.startsWith("/")
    && !path.includes("\0")
    && !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
}

export async function readFlatTree(gitdir, treeOid, prefix = "") {
  const files = {}
  for (const entry of await readTree(gitdir, treeOid)) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.mode === "040000") {
      Object.assign(files, await readFlatTree(gitdir, entry.oid, path))
    } else if (entry.mode === FILE_MODE) {
      files[path] = (await readBlob(gitdir, entry.oid)).toString("utf8")
    }
  }
  return files
}

export async function diffFlatTrees(gitdir, fromTreeOid, toTreeOid) {
  const before = fromTreeOid === undefined ? {} : await readFlatTree(gitdir, fromTreeOid)
  const after = toTreeOid === undefined ? {} : await readFlatTree(gitdir, toTreeOid)
  const added = []
  const changed = []
  const removed = []
  for (const path of Object.keys(after)) {
    if (!(path in before)) added.push(path)
    else if (before[path] !== after[path]) changed.push(path)
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) removed.push(path)
  }
  return { added, changed, removed }
}
