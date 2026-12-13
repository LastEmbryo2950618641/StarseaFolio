/**
 * Real-model acceptance for the author-typed wizard entry.
 *
 * Connects to the running desktop app over CDP and drives the same backend the UI
 * drives, so the active model profile (and its credential, injected by the main
 * process) is exactly the one the author uses.
 *
 * Goal: one typed idea must start the volume and walk
 *   卷始 → 风格 → 主角 → 主线 → 支线 → 构思 → 开始编撰
 * landing real files at each stage instead of only narrating.
 *
 * Env:
 *   WORLDSEED_ACCEPTANCE_CDP_URL (default http://127.0.0.1:9230)
 *   WORLDSEED_REAL_WORKSPACE     (default .worldseed-data/author-wizard/book-<stamp>)
 *   WORLDSEED_REAL_REPORT        (default .worldseed-data/author-wizard/report-<stamp>.json)
 *   WORLDSEED_REAL_MAX_TURNS     (default 40)
 *   WORLDSEED_REAL_KEEP          "1" keeps the test project registered
 */
import { randomUUID } from "node:crypto"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { chromium } from "playwright-core"

const cdpUrl = process.env.WORLDSEED_ACCEPTANCE_CDP_URL ?? "http://127.0.0.1:9230"
const runStamp = new Date().toISOString().replace(/[:.]/gu, "-")
const workspaceRootRef = resolve(process.env.WORLDSEED_REAL_WORKSPACE ?? `.worldseed-data/author-wizard/book-${runStamp}`)
const reportPath = resolve(process.env.WORLDSEED_REAL_REPORT ?? `.worldseed-data/author-wizard/report-${runStamp}.json`)
const maxWizardTurns = Number(process.env.WORLDSEED_REAL_MAX_TURNS ?? 40)
const keepProject = process.env.WORLDSEED_REAL_KEEP === "1"

const FIRST_IDEA = process.env.WORLDSEED_REAL_IDEA
  ?? "穿成反派之后，我决定先改变自己的命运。想写偏日常带点悬疑的轻小说，主角是被塞进反派身份的社畜。"

const turns = []
const report = { startedAt: new Date().toISOString(), cdpUrl, workspaceRootRef, firstIdea: FIRST_IDEA, turns }

function log(id, status, evidence) {
  const text = typeof evidence === "string" ? evidence : JSON.stringify(evidence)
  console.log(`[${status}] ${id}: ${text.length > 320 ? `${text.slice(0, 320)}…` : text}`)
}

const assistantOf = (result) => result.messages.filter((message) => message.role === "assistant").at(-1)?.content ?? ""
const choicesOf = (result) => result.messages.filter((message) => message.role === "assistant").at(-1)?.choices ?? []

async function walk(dir, prefix = "") {
  const output = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return output
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) output.push(...await walk(join(dir, entry.name), relative))
    else output.push(relative)
  }
  return output
}

async function connect() {
  const browser = await chromium.connectOverCDP(cdpUrl)
  const pages = browser.contexts().flatMap((context) => context.pages())
  const page = pages.find((candidate) => candidate.url().includes("localhost:5173"))
    ?? pages[0]
  if (page === undefined) throw new Error(`No renderer page at ${cdpUrl}`)
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await page.evaluate(() => typeof window.worldseed?.invoke === "function").catch(() => false)
    if (ready) return { browser, page }
    await new Promise((done) => setTimeout(done, 500))
  }
  throw new Error("renderer bridge window.worldseed.invoke is unavailable")
}

async function main() {
  await mkdir(workspaceRootRef, { recursive: true })
  const { browser, page } = await connect()

  const call = (method, payload) => page.evaluate(async ({ protocolVersion, method, payload }) => {
    const response = await window.worldseed.invoke({ protocolVersion, requestId: crypto.randomUUID(), method, payload })
    if (!response.ok) throw new Error(`${method}: ${response.error.message}`)
    return response.data
  }, { protocolVersion: "worldseed.v1", method, payload })

  const activeModel = await page.evaluate(async () => {
    const profiles = await window.worldseed.readModelProfiles()
    const active = profiles.profiles.find((profile) => profile.id === profiles.activeProfileId)
    return active === undefined ? null : {
      name: active.name,
      selection: {
        baseUrl: active.baseUrl,
        model: active.model,
        credentialRef: active.credentialRef,
        apiProtocol: active.apiProtocol,
        contextWindowTokens: active.contextWindowTokens,
        thinkingModeEnabled: active.thinkingModeEnabled,
        reasoningEffort: active.reasoningEffort,
        jsonModeEnabled: active.jsonModeEnabled,
        disableResponseStorage: active.disableResponseStorage,
        serviceTier: active.serviceTier,
      },
    }
  })
  report.activeModel = { name: activeModel?.name ?? null, model: activeModel?.selection?.model ?? null, baseUrl: activeModel?.selection?.baseUrl ?? null }
  log("model", "pass", report.activeModel)
  if (activeModel === null) throw new Error("当前没有激活的模型配置")
  // The main process injects the real key when the selection carries no apiKey —
  // exactly the path the composer uses.
  const modelSelection = activeModel.selection

  const projectId = randomUUID()
  await call("project.create", { projectId, displayName: `作者打字开书验收·${runStamp}`, workspaceRootRef })
  const started = await call("synopsis.conversation.start", { projectId, workspaceRootRef })
  log("wizard.start", "pass", { phase: started.session.volumeLifecycle?.phase ?? null })

  const send = (message, extra = {}) => call("synopsis.conversation.send", {
    projectId,
    workspaceRootRef,
    message,
    model: modelSelection,
    maxModelCalls: 24,
    deadlineMs: 900_000,
    ...extra,
  })

  const listState = () => call("synopsis.conversation.list", { projectId, workspaceRootRef })

  // A provider stream can close mid-turn. Retry the transport error; if the answer
  // already landed, the nonce is stale — read the session back instead of re-sending.
  const sendTurn = async (message, extra, label) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await send(message, extra)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log(`${label}.attempt${String(attempt)}`, "warn", reason.slice(0, 200))
        if (/已变化|已过期|nonce|stale/iu.test(reason)) return await listState()
        const retryable = /stream closed|ECONNRESET|fetch failed|timed out|overloaded|terminated|429|500|502|503|504/iu.test(reason)
        if (!retryable) throw error
        await new Promise((done) => setTimeout(done, 5_000 * attempt))
      }
    }
    log(`${label}.fallback`, "warn", "重试耗尽，改读会话状态继续")
    return await listState()
  }

  // The whole point: a plain typed idea, no preciseAction, no button.
  let current = await sendTurn(FIRST_IDEA, {}, "wizard.idea")
  let phase = current.session.volumeLifecycle?.phase
  const volumeStateOnDisk = (await walk(workspaceRootRef)).some((path) => /卷状态\.md$/u.test(path))
  const startedByIdea = phase !== "volume_start" && volumeStateOnDisk
  log("wizard.idea_starts_volume", startedByIdea ? "pass" : "fail", {
    phase, volumeStateOnDisk,
    choices: choicesOf(current).map((choice) => choice.label),
    awaiting: current.awaitingSetupInput === undefined ? null : `${current.awaitingSetupInput.scope}/${current.awaitingSetupInput.field}`,
  })
  turns.push({ index: 1, input: FIRST_IDEA, phase, choices: choicesOf(current).map((choice) => choice.label), assistant: assistantOf(current) })
  if (!startedByIdea) throw new Error(`作者首句没有开卷，仍停在 ${String(phase)}`)

  for (let index = 2; index <= maxWizardTurns; index += 1) {
    if (phase === "writing" || phase === "volume_end") break
    const prompt = nextAuthorMessage(current, phase)
    const before = await walk(workspaceRootRef)
    current = await sendTurn(prompt.message, prompt.extra, `wizard.turn${String(index)}`)
    phase = current.session.volumeLifecycle?.phase
    const added = (await walk(workspaceRootRef)).filter((path) => !before.includes(path))
    turns.push({
      index, input: prompt.message, answered: prompt.answeredField ?? null, phase, addedFiles: added,
      choices: choicesOf(current).map((choice) => choice.label), assistant: assistantOf(current),
    })
    log(`wizard.turn${String(index)}`, "pass", { phase, added, choices: choicesOf(current).map((choice) => choice.label) })
  }

  const files = await walk(workspaceRootRef)
  report.finalPhase = phase
  report.files = files
  report.checklist = {
    volumeStateWritten: files.some((path) => /卷状态\.md$/u.test(path)),
    workStyleWritten: files.some((path) => /作品风格\.md$/u.test(path)),
    protagonistWritten: files.some((path) => /设定集\/人物\/主角\.json$/u.test(path)),
    volumePlanWritten: files.some((path) => /^大纲\/.*批量计划\.md$/u.test(path)),
    volumeSynopsisWritten: files.some((path) => /^大纲\/.*梗概\.md$/u.test(path)),
    volumeOutlineWritten: files.some((path) => /^大纲\/[^/]+\.md$/u.test(path) && !/梗概|批量计划|卷状态/u.test(path)),
    reachedWriting: phase === "writing" || phase === "volume_end",
    noChapterBodyWritten: !files.some((path) => /^正文\//u.test(path)),
  }
  report.completedAt = new Date().toISOString()
  report.status = Object.values(report.checklist).every(Boolean) ? "pass" : "fail"

  if (!keepProject) {
    await call("project.delete", { projectId, workspaceRootRef, mode: "keep_data" }).catch((error) => {
      report.projectCleanup = `skipped: ${error instanceof Error ? error.message : String(error)}`
    })
  }
  await mkdir(resolve(reportPath, ".."), { recursive: true })
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  console.log(JSON.stringify({ status: report.status, finalPhase: phase, checklist: report.checklist, reportPath, workspaceRootRef }, null, 2))
  await browser.close()
  process.exit(report.status === "pass" ? 0 : 1)
}

const PROTAGONIST_ANSWERS = [
  "谨慎，记性极好，习惯先算清代价再动手；被塞进反派角色时第一反应是保命，不是翻盘。",
  "黑色短发，眼下一颗小痣，常穿深灰连帽衫，右手腕有旧烫伤。",
  "二十七岁，前公司职员，加班熬出胃病。",
  "在城郊老小区长大，父母常年不在，习惯自己处理麻烦。",
  "先活过这一卷，再弄清楚是谁把他塞进这本书里。",
  "姓名沈砚。",
  "没有。",
]
const VOLUME_ANSWERS = [
  "沈砚睁眼发现自己是原著里三天后就要被打脸的反派，第一件事是把送去羞辱主角的请柬换成赔罪礼。",
  "他靠提前知道剧情躲开第一场死局，却在旧书库翻到一本写着他自己名字的读者笔记。",
  "他要在身份暴露前拿到能改写结局的东西，并决定要不要把主角一起拖下水。",
  "读者笔记在中段第二次出现；旧书库管理员是关键人物，支线跟着他走。",
]
const answerPools = { protagonist: [...PROTAGONIST_ANSWERS], volume: [...VOLUME_ANSWERS] }

function nextAuthorMessage(current, phase) {
  const question = current.awaitingSetupInput
  if (question !== undefined) {
    const key = question.scope.startsWith("volume") ? "volume" : question.scope
    const pool = answerPools[key] ?? []
    const answer = pool.shift() ?? "你按刚才的设定替我定，细节你拿主意。"
    return { message: answer, extra: { setupAnswerTo: question.questionId }, answeredField: `${question.scope}/${question.field}` }
  }
  if (choicesOf(current).some((choice) => choice.workStyleSelection !== undefined)) {
    return { message: "按你的推荐来定风格。" }
  }
  if (phase === "conception") {
    return { message: "就按这个走向规划第一卷：八章、每章三千字，卷梗概和卷大纲都写进文件。" }
  }
  return { message: "就这个方向，继续下一步。" }
}

main().catch(async (error) => {
  log("fatal", "fail", error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error))
  report.completedAt = new Date().toISOString()
  report.status = "fail"
  try {
    await mkdir(resolve(reportPath, ".."), { recursive: true })
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.error(`report: ${reportPath}`)
  } catch { /* keep the original error */ }
  process.exit(1)
})
