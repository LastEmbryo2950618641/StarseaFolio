import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { appendFile, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { AccountInputError, booksRootFor } from "./account-store.mjs"

const active = new Set()
const check = (ok, message) => {
  if (!ok) throw new AccountInputError(message, 409)
}
export async function importChunk({ root, account, writer, row, headers, data, commit, restore }) {
  const ticket = headers["x-import-id"]
  check(typeof ticket === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(ticket), "无效的上传编号")
  const directory = join(root, "account-incoming", account)
  const path = join(directory, ticket)
  check(!active.has(account), "本账户已有上传正在处理")
  active.add(account)
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!commit) {
      const offset = Number(headers["x-import-offset"])
      check(
        Number.isSafeInteger(offset) && offset >= 0 && offset + data.length <= 768 * 1024 ** 2 && data.length > 0,
        "分块大小或偏移不正确",
      )
      check(createHash("sha256").update(data).digest("hex") === headers["x-import-sha256"], "分块摘要不一致")
      if (offset === 0) {
        writer.begin(account, row.generation, ticket)
        await writeFile(path, data, { mode: 0o600 })
      } else {
        check(row.importing === ticket && (await stat(path)).size === offset, "分块顺序不一致，请重试")
        await appendFile(path, data)
      }
      return { offset: offset + data.length }
    }
    check(row.importing === ticket, "没有匹配的待提交项目")
    const { projectId, bookId, replaceId, sha256, bytes } = JSON.parse(data.toString("utf8"))
    check((await stat(path)).size === bytes, "书籍包长度不符")
    const hash = createHash("sha256")
    for await (const part of createReadStream(path)) hash.update(part)
    check(hash.digest("hex") === sha256, "整书摘要不一致")
    const result = await restore({ projectId, bookId, replaceId, accountId: account, ticket })
    check(result?.projectId === projectId, "服务器未确认书籍恢复")
    writer.finish(account, ticket)
    await unlink(path).catch(() => undefined)
    return result
  } finally {
    active.delete(account)
  }
}

export async function accountCover(booksRoot, account, workspace, dataUrl) {
  const root = await realpath(booksRootFor(booksRoot, account))
  if (
    typeof workspace !== "string" ||
    relative(root, dirname(resolve(workspace))) !== "" ||
    relative(await realpath(workspace), resolve(workspace)) !== ""
  )
    throw new AccountInputError("书籍目录不属于该账户", 403)
  const dir = join(workspace, ".worldseed")
  if (dataUrl !== undefined) await mkdir(dir, { recursive: true })
  const canonical = await realpath(dir).catch((e) => {
    if (e.code !== "ENOENT") throw e
  })
  if (!canonical) return {}
  check(relative(canonical, dir) === "", "封面目录不可使用链接")
  const covers = (await readdir(dir, { withFileTypes: true }))
    .filter((f) => f.isFile() && /^cover\.(png|jpe?g|gif|webp|bmp)$/iu.test(f.name))
    .map((f) => f.name)
  if (dataUrl === undefined) {
    if (!covers.length) return {}
    const type = covers[0].split(".").pop().toLowerCase().replace(/^jpg$/u, "jpeg")
    const buffer = await readFile(join(dir, covers[0]))
    return { dataUrl: `data:image/${type};base64,${buffer.toString("base64")}` }
  }
  const match =
    typeof dataUrl === "string" && /^data:image\/(png|jpeg|gif|webp|bmp);base64,([a-zA-Z0-9+/]+=*)$/u.exec(dataUrl)
  check(match, "封面格式无效")
  const bytes = Buffer.from(match[2], "base64")
  check(bytes.length && bytes.length <= 6 * 1024 ** 2, "封面不能超过 6 MiB")
  const target = `cover.${match[1] === "jpeg" ? "jpg" : match[1]}`
  const tmp = join(dir, randomUUID())
  await writeFile(tmp, bytes, { flag: "wx", mode: 0o600, flush: true })
  await rename(tmp, join(dir, target))
  for (const prior of covers) if (prior !== target) await unlink(join(dir, prior))
  return { dataUrl }
}
