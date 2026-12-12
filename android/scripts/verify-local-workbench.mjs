import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { cp, mkdir, mkdtemp, readFile, realpath, symlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as delay } from "node:timers/promises"

const source = process.argv[2]
if (!source) throw new Error("Pass the payload directory printed by package-apk.mjs --prepare-only")
const sandbox = await mkdtemp(join(tmpdir(), "starsea-local-test-"))
const payload = join(sandbox, "payload")
await cp(resolve(source), payload, { recursive: true })
const privateDirectory = join(sandbox, "private")
await mkdir(join(privateDirectory, "files"), { recursive: true })
const systemAlias = join(sandbox, "system-alias")
await symlink(privateDirectory, systemAlias, process.platform === "win32" ? "junction" : "dir")
const files = join(systemAlias, "files")
const base = "http://127.0.0.1:46387"
const project = { projectId: randomUUID(), workspaceRootRef: join(await realpath(files), "workbench", "books", "smoke"), displayName: "离线验收" }
const document = { ...project, relativePath: "参考文件/离线验收.md" }
const content = "# 离线验收\n\n重新启动后读回的内容。\n"
const draftInput = { ...project, chapterSequence: 1, heading: "第1章", body: "（待撰写）" }
const draftBody = "雨落在站台上。\n\n她推开了门。"
let savedDraft
let secondDraft

async function withRuntime(test) {
  const token = randomBytes(32).toString("base64url")
  const child = spawn(process.execPath, [join(payload, "local-runtime.mjs"), files, token, "https://example.invalid/latest-android.json"], { stdio: ["ignore", "pipe", "pipe"] })
  const closed = once(child, "close")
  let logs = ""
  child.stdout.on("data", (data) => { logs += data })
  child.stderr.on("data", (data) => { logs += data })
  const request = (method, payload, headers) => fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ protocolVersion: "worldseed.v1", requestId: randomUUID(), method, payload }),
  })
  const rpc = async (method, args = {}) => {
    const response = await request(method, args, { Authorization: `Bearer ${token}` })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.data
  }
  try {
    const deadline = Date.now() + 15_000
    for (;;) {
      assert.equal(child.exitCode, null, logs)
      const response = await request("project.list", {}, { Authorization: `Bearer ${token}` }).catch(() => undefined)
      if (response?.ok) break
      assert.ok(Date.now() < deadline, logs)
      await delay(100)
    }
    await test({ request, rpc, token })
  } catch (error) {
    console.error(logs)
    throw error
  } finally {
    child.kill()
    await closed
  }
}

await withRuntime(async ({ request, rpc, token }) => {
  // Update-manifest proxy is mounted on the local origin; an unreachable test
  // URL yields 502 (never a 404/static asset), proving the route is wired.
  const manifestProbe = await fetch(`${base}/app-update/manifest`)
  assert.equal(manifestProbe.status, 502)
  const manifestError = JSON.parse(await manifestProbe.text())
  assert.ok(typeof manifestError.error === "string" && manifestError.error.length > 0)
  const page = await fetch(base)
  assert.equal(page.status, 200)
  const script = (await page.text()).match(/src="(\/assets\/[^"]+\.js)"/u)?.[1]
  assert.ok(script)
  assert.match(await (await fetch(`${base}${script}`)).text(), /local-session/u)
  assert.equal((await request("project.list", {})).status, 401)
  assert.equal((await request("project.list", {}, { Authorization: `Bearer ${token}`, Origin: "https://example.invalid" })).status, 403)
  assert.deepEqual((await rpc("project.list")).projects, [])
  assert.equal((await rpc("project.create", project)).projectId, project.projectId)
  assert.equal((await rpc("project.open", project)).projectId, project.projectId)
  await rpc("workspace.save", { ...document, content })
  assert.equal((await rpc("workspace.read", document)).content, content)

  const blocked = await request("chapter.draft.start", { ...draftInput, source: "workflow" }, { Authorization: `Bearer ${token}` })
  const blockedResult = await blocked.json()
  assert.equal(blockedResult.ok, false)
  assert.match(blockedResult.error.message, /尚未选择文风/u)
  const first = await rpc("chapter.draft.start", { ...draftInput, source: "manual" })
  assert.equal((await rpc("chapter.draft.start", { ...draftInput, source: "manual" })).versionId, first.versionId)
  savedDraft = await rpc("chapter.updateRevision", {
    ...project, revisionTaskId: first.revisionTaskId, draftVersionId: first.versionId,
    heading: "第1章 雨夜", body: draftBody,
  })
  secondDraft = await rpc("chapter.draft.start", { ...draftInput, chapterSequence: 2, heading: "第2章", source: "manual" })
  assert.deepEqual(await rpc("chapter.list", project), [])
})
await withRuntime(async ({ rpc }) => {
  assert.equal((await rpc("project.list")).projects[0]?.projectId, project.projectId)
  assert.equal((await rpc("project.open", project)).projectId, project.projectId)
  assert.equal((await rpc("workspace.read", document)).content, content)
  assert.equal(await readFile(join(project.workspaceRootRef, document.relativePath), "utf8"), content)
  const drafts = await rpc("chapter.draft.list", project)
  assert.equal(drafts.length, 2)
  const first = await rpc("chapter.readRevision", { ...project, revisionTaskId: savedDraft.revisionTaskId })
  assert.equal(first.heading, "第1章 雨夜")
  assert.equal(first.proposedBody, draftBody)
  assert.equal(first.isInitialPublication, true)
  assert.equal(drafts.find((draft) => draft.revisionTaskId === secondDraft.revisionTaskId)?.chapterSequence, 2)
  assert.deepEqual(await rpc("chapter.list", project), [])
})
console.log("Packaged runtime: local assets, authenticated RPC, Markdown and manual chapter saves, and fresh-process readback passed.")
