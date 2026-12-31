import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { AccountInputError, booksRootFor, createAccountStore, filterAccountProjects, pathOutsideAccount, SyncConflictError } from "./account-store.mjs"
import { createCaptchaStore } from "./captcha.mjs"
import { deriveMasterKey } from "./crypto.mjs"
import { createEmailCodeStore, createSmtpMailer, normalizeEmail } from "./email-code.mjs"
import { createSyncMaterializer } from "./sync-materialize.mjs"
import { createAccountWriter } from "./account-writer.mjs"
import { accountCover, importChunk } from "./account-library.mjs"

const PROTOCOL_VERSION = "worldseed.v1"
const FAILURE_WINDOW_MS = 10 * 60 * 1000
const FAILURE_LIMIT = 20
const LOGIN_BODY_LIMIT = 256 * 1024
const RPC_BODY_LIMIT = 8 * 1024 * 1024
const SYNC_BODY_LIMIT = 32 * 1024 * 1024
const ACCOUNT_SCOPED_METHODS = new Set(["project.create", "project.list", "project.open", "project.validate", "workspace.list", "model.list"])

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
  })
  res.end(payload)
}

function rpcOk(requestId, data) {
  return { protocolVersion: PROTOCOL_VERSION, requestId, ok: true, data }
}

function rpcFail(requestId, message) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: {
      code: "scope_violation",
      message,
      recoverable: true,
      diagnosticId: randomUUID(),
    },
  }
}

function clientIp(req) {
  const real = req.headers["x-real-ip"]
  if (typeof real === "string" && real.trim().length > 0) return real.trim()
  return req.socket.remoteAddress ?? "local"
}

function bearer(req) {
  const header = req.headers.authorization
  if (typeof header !== "string") return ""
  return /^Bearer\s+(\S+)$/iu.exec(header.trim())?.[1] ?? ""
}

async function readBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new AccountInputError("请求过大", 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function callUpstream({ upstream, serviceToken, method, path, body }) {
  const target = new URL(upstream)
  return new Promise((resolveResponse, reject) => {
    const headers = { authorization: `Bearer ${serviceToken}` }
    if (body.length > 0) {
      headers["content-type"] = "application/json"
      headers["content-length"] = Buffer.byteLength(body)
    }
    const upstreamRequest = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method,
      path,
      headers,
    }, (upstreamResponse) => {
      const chunks = []
      upstreamResponse.on("data", (chunk) => { chunks.push(chunk) })
      upstreamResponse.on("end", () => {
        resolveResponse({
          status: upstreamResponse.statusCode ?? 502,
          contentType: upstreamResponse.headers["content-type"] ?? "application/json; charset=utf-8",
          body: Buffer.concat(chunks),
        })
      })
    })
    upstreamRequest.setTimeout(0)
    upstreamRequest.on("error", reject)
    upstreamRequest.end(body)
  })
}

function writeUpstream(res, result) {
  res.writeHead(result.status, {
    "content-type": result.contentType,
    "cache-control": "no-store",
    "content-length": result.body.length,
    "x-content-type-options": "nosniff",
  })
  res.end(result.body)
}

export function createAccountGate(options) {
  const captchas = options.captchas ?? createCaptchaStore()
  const emailCodes = options.emailCodes ?? createEmailCodeStore()
  const mailer = options.mailer ?? createSmtpMailer({
    host: options.smtpHost ?? process.env.WORLDSEED_SMTP_HOST ?? "smtp.qq.com",
    port: Number(options.smtpPort ?? process.env.WORLDSEED_SMTP_PORT ?? 465),
    user: options.smtpUser ?? process.env.WORLDSEED_SMTP_USER,
    password: options.smtpPassword ?? process.env.WORLDSEED_SMTP_PASSWORD,
  })
  const store = options.store ?? createAccountStore(options.accountsFile, {
    masterKey: options.masterKey ?? (() => deriveMasterKey(process.env.ACCOUNT_GATE_MASTER_KEY || "starseafolio-local-dev-master-key")),
    syncRoot: options.syncRoot,
  })
  const materializer = options.materializer === null
    ? undefined
    : options.materializer ?? createSyncMaterializer({
      booksRoot: options.booksRoot,
      upstream: options.upstream,
      serviceToken: options.serviceToken,
    })
  async function internal(path, input) {
    const response = await callUpstream({ upstream: options.upstream, serviceToken: options.serviceToken,
      method: "POST", path: `/internal/${path}`, body: Buffer.from(JSON.stringify(input)) })
    const payload = JSON.parse(response.body.toString("utf8"))
    if (response.status !== 200 || payload.ok !== true) throw new AccountInputError(typeof payload.error === "string" ? payload.error : "服务器未确认写入，请检查后端版本", 409)
    return payload.data
  }
  const dataRoot = dirname(resolve(options.accountsFile))
  const writer = options.legacySync === true ? undefined : createAccountWriter(dataRoot, accountId => internal("account-barrier", { accountId }))
  const failures = new Map()
  const projectsByAccount = new Map()
  const tasksByAccount = new Map()
  const upstream = new URL(options.upstream)
  if (upstream.protocol !== "http:") throw new Error("account gate upstream must be http")

  const tooManyFailures = (ip) => {
    const now = Date.now()
    const recent = (failures.get(ip) ?? []).filter((at) => now - at < FAILURE_WINDOW_MS)
    failures.set(ip, recent)
    return recent.length >= FAILURE_LIMIT
  }
  const noteFailure = (ip) => {
    const recent = failures.get(ip) ?? []
    recent.push(Date.now())
    failures.set(ip, recent)
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) return
      if (error instanceof AccountInputError) {
        sendJson(res, error.statusCode, { error: error.message })
        return
      }
      if (error instanceof SyncConflictError) {
        sendJson(res, 409, { conflict: true, error: error.message, ...error.details })
        return
      }
      if (error instanceof SyntaxError) {
        sendJson(res, 400, { error: "请求无效" })
        return
      }
      console.error("account-gate", error instanceof Error ? error.message : "failed")
      sendJson(res, 500, { error: "服务暂时不可用" })
    })
  })
  server.once("close", () => writer?.close())
  server.requestTimeout = 0
  server.headersTimeout = 60_000

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.method === "GET" && url.pathname === "/auth/health") {
      sendJson(res, 200, { ok: true, writerProtocol: writer ? 2 : 1, replicaProtocol: writer ? 3 : 0 })
      return
    }
    if (req.method === "GET" && url.pathname === "/auth/captcha") {
      sendJson(res, 200, captchas.issue())
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/email-code") {
      await issueEmailCode(req, res)
      return
    }
    if (req.method === "GET" && url.pathname === "/health") {
      writeUpstream(res, await callUpstream({
        upstream: options.upstream,
        serviceToken: options.serviceToken,
        method: "GET",
        path: url.pathname,
        body: Buffer.alloc(0),
      }))
      return
    }
    if (writer && req.method === "POST" && url.pathname.startsWith("/writer/")) {
      const {session,token} = await requireSession(req)
      const account = session.accountId
      const action = url.pathname.slice(8)
      if (action === "replica") {
        const result = await writer.run(account, token, req.headers, async () => {
          const request = JSON.parse((await readBody(req, 4 * 1024 ** 2)).toString("utf8"))
          const reply = await internal("replica", { request, account, root: booksRootFor(options.booksRoot, account) })
          if (request.op === "install" || request.op === "archive") {
            projectsByAccount.delete(account)
            tasksByAccount.delete(account)
          }
          return reply
        })
        sendJson(res, 200, result)
      } else if (action === "inventory") {
        const data = await writer.run(account,token,req.headers,async () => {
          const result = await callUpstream({upstream:options.upstream,serviceToken:options.serviceToken,method:"POST",path:"/rpc",
            body:Buffer.from(JSON.stringify({protocolVersion:PROTOCOL_VERSION,requestId:randomUUID(),method:"project.list",payload:{}}))})
          const listed = JSON.parse(result.body.toString("utf8"))
          if (!listed.ok || !Array.isArray(listed.data?.projects)) throw new AccountInputError("服务器书架读取失败",503)
          const projects = filterAccountProjects(options.booksRoot,account,listed.data).projects
          const snapshot = await store.syncPull(account)
          const legacy = JSON.parse(snapshot.files["account/project-books.json"] ?? '{"books":[]}').books
          return {projects,legacy,head:snapshot.head}
        },true)
        sendJson(res,200,data)
      } else if (action === "checkpoint" || action === "release" || action === "handoff") {
        sendJson(res,200,await writer.checkpoint(account,token,req.headers,action !== "checkpoint",action === "handoff"))
      } else if (action === "chunk" || action === "commit") {
        const result = await writer.run(account,token,req.headers,async row => importChunk({
          root:dataRoot,account,writer,row,headers:req.headers,data:await readBody(req,5*1024**2),commit:action === "commit",
          restore: async input => {
            if (input.replaceId !== undefined) {
              const snapshot = await store.syncPull(account)
              const legacy = JSON.parse(snapshot.files["account/project-books.json"] ?? '{"books":[]}').books
              if (!legacy.some(item=>item.bookId===input.bookId)) throw new AccountInputError("仅允许升级旧版同步创建的空项目",409)
            }
            const result = await internal("account-import",{...input,booksRoot:options.booksRoot})
            projectsByAccount.delete(account)
            tasksByAccount.delete(account)
            return result
          },
        }),true)
        sendJson(res,200,result)
      } else {
        sendJson(res,200,writer.claim(account,token,req.headers,action,req.headers["x-writer-client"]))
      }
      return
    }
    if (writer && req.method === "POST" && ["/rpc","/sync/api-keys","/cover","/auth/password","/sync/push"].includes(url.pathname)) {
      const {session,token} = await requireSession(req)
      const execute = async () => {
        if (url.pathname === "/sync/push") throw new AccountInputError("旧版快照不能覆盖服务器书库，请升级客户端",409)
        if (url.pathname === "/cover") {
          const body = JSON.parse((await readBody(req,9*1024**2)).toString("utf8"))
          sendJson(res,200,await accountCover(options.booksRoot,session.accountId,body.workspaceRootRef,body.dataUrl))
        } else if (url.pathname === "/rpc") await rpc(req,res)
        else if (url.pathname === "/auth/password") await changePassword(req,res)
        else await sync(req,res,url)
      }
      if (session.anonymous) await execute()
      else await writer.run(session.accountId,token,req.headers,execute)
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/logout") {
      if (writer) {
        const {session,token} = await requireSession(req)
        if (writer.isOwner(session.accountId,token)) throw new AccountInputError("请先同步并释放当前设备的编辑权",423)
      }
      await store.dropSession(bearer(req))
      res.writeHead(204, { "cache-control": "no-store" })
      res.end()
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/login") {
      await authenticate(req, res, false)
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/register") {
      await authenticate(req, res, true)
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/anonymous") {
      await anonymous(req, res)
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/auto-login") {
      await autoLogin(req, res)
      return
    }
    if (req.method === "POST" && url.pathname === "/auth/password") {
      await changePassword(req, res)
      return
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      await rpc(req, res)
      return
    }
    if (url.pathname.startsWith("/sync/")) {
      if (writer && ["/sync/head", "/sync/pull", "/sync/diff"].includes(url.pathname)) {
        throw new AccountInputError("请更新客户端后使用服务器书库，旧版快照已停用", 409)
      }
      await sync(req, res, url)
      return
    }
    sendJson(res, 404, { error: "not found" })
  }

  async function requireSession(req) {
    const token = bearer(req)
    if (token.length === 0 || token === options.serviceToken) throw new AccountInputError("请先登录", 401)
    const session = await store.sessionForToken(token)
    if (session === undefined) throw new AccountInputError("登录已失效，请重新登录", 401)
    return { token, session }
  }

  async function anonymous(req, res) {
    const ip = clientIp(req)
    if (tooManyFailures(ip)) throw new AccountInputError("尝试过于频繁，请稍后再试", 429)
    let result
    try {
      result = await store.createAnonymous({ booksRoot: options.booksRoot })
    } catch (error) {
      if (error instanceof AccountInputError) noteFailure(ip)
      throw error
    }
    await mkdir(result.booksRoot, { recursive: true })
    sendJson(res, 200, result)
  }

  async function autoLogin(req, res) {
    const ip = clientIp(req)
    if (tooManyFailures(ip)) throw new AccountInputError("尝试过于频繁，请稍后再试", 429)
    const body = JSON.parse((await readBody(req, LOGIN_BODY_LIMIT)).toString("utf8"))
    try {
      const result = await store.autoLogin({
        account: body?.account,
        password: body?.password,
        booksRoot: options.booksRoot,
      })
      sendJson(res, 200, result)
    } catch (error) {
      if (error instanceof AccountInputError) noteFailure(ip)
      throw error
    }
  }

  async function changePassword(req, res) {
    const { session } = await requireSession(req)
    const body = JSON.parse((await readBody(req, LOGIN_BODY_LIMIT)).toString("utf8"))
    const result = await store.changePassword(session.accountId, {
      oldPassword: body?.oldPassword,
      newPassword: body?.newPassword,
      booksRoot: options.booksRoot,
    })
    writer?.rotate(session.accountId,bearer(req),result.apiToken)
    await mkdir(result.booksRoot, { recursive: true })
    sendJson(res, 200, result)
  }

  async function sync(req, res, url) {
    const { session } = await requireSession(req)
    const accountId = session.accountId
    const path = url.pathname
    if (req.method === "GET" && path === "/sync/head") {
      sendJson(res, 200, await store.syncHead(accountId))
      return
    }
    if (req.method === "GET" && path === "/sync/pull") {
      sendJson(res, 200, await store.syncPull(accountId, url.searchParams.get("since") ?? undefined))
      return
    }
    if (req.method === "POST" && path === "/sync/push") {
      const body = JSON.parse((await readBody(req, SYNC_BODY_LIMIT)).toString("utf8"))
      const result = await store.syncPush(accountId, body ?? {})
      if (materializer !== undefined) {
        await materializer.materialize(accountId, body?.files ?? {})
      }
      sendJson(res, 200, result)
      return
    }
    if (req.method === "GET" && path === "/sync/diff") {
      sendJson(res, 200, await store.syncDiff(
        accountId,
        url.searchParams.get("from") ?? undefined,
        url.searchParams.get("to") ?? undefined,
      ))
      return
    }
    if (req.method === "GET" && path === "/sync/key-context") {
      sendJson(res, 200, await store.keyContext(accountId))
      return
    }
    if (req.method === "POST" && path === "/sync/api-keys") {
      const body = JSON.parse((await readBody(req, SYNC_BODY_LIMIT)).toString("utf8"))
      sendJson(res, 200, await store.saveEncryptedApiKeys(accountId, body?.encryptedApiKeys))
      return
    }
    const sessionMatch = /^\/sync\/session\/([A-Za-z0-9_-]{1,64})$/u.exec(path)
    if (req.method === "GET" && sessionMatch !== null) {
      const content = await store.readSessionPayload(accountId, sessionMatch[1])
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      res.end(content)
      return
    }
    sendJson(res, 404, { error: "not found" })
  }

  async function issueEmailCode(req, res) {
    const ip = clientIp(req)
    if (tooManyFailures(ip)) throw new AccountInputError("尝试过于频繁，请稍后再试", 429)
    if (mailer === undefined) throw new AccountInputError("邮件服务未配置", 503)
    const body = JSON.parse((await readBody(req, LOGIN_BODY_LIMIT)).toString("utf8"))
    const email = normalizeEmail(body?.email)
    if (email === undefined) throw new AccountInputError("请输入有效的邮箱地址")
    let code
    try {
      code = emailCodes.issue(email)
    } catch (error) {
      throw new AccountInputError(error instanceof Error ? error.message : "验证码发送过于频繁", 429)
    }
    try {
      await mailer.send(email, "星海余页账户验证码", `您的星海余页验证码是 ${code}，5 分钟内有效。如非本人操作请忽略。`)
    } catch (error) {
      console.error("account-gate email", error instanceof Error ? error.message : "send failed")
      throw new AccountInputError("邮件发送失败，请稍后重试", 502)
    }
    sendJson(res, 200, { ok: true })
  }

  async function authenticate(req, res, registering) {
    const ip = clientIp(req)
    if (tooManyFailures(ip)) throw new AccountInputError("尝试过于频繁，请稍后再试", 429)
    const body = JSON.parse((await readBody(req, LOGIN_BODY_LIMIT)).toString("utf8"))
    const email = registering ? normalizeEmail(body?.email) : undefined
    const emailCode = registering ? body?.emailCode : undefined
    if (email !== undefined && typeof emailCode === "string") {
      if (!emailCodes.take(email, emailCode)) {
        noteFailure(ip)
        throw new AccountInputError("邮箱验证码不正确或已过期")
      }
    } else if (!captchas.take(body?.captchaId, body?.captchaCode)) {
      noteFailure(ip)
      throw new AccountInputError("验证码不正确")
    }
    let result
    try {
      result = await store[registering ? "register" : "login"]({
        account: body?.account,
        password: body?.password,
        ...(registering ? { avatarDataUrl: body?.avatarDataUrl } : {}),
        booksRoot: options.booksRoot,
      })
    } catch (error) {
      if (error instanceof AccountInputError) noteFailure(ip)
      throw error
    }
    try {
      await mkdir(result.booksRoot, { recursive: true })
    } catch {
      throw new AccountInputError("书籍目录创建失败", 500)
    }
    sendJson(res, 200, result)
  }

  async function rpc(req, res) {
    const token = bearer(req)
    if (token.length === 0 || token === options.serviceToken) {
      sendJson(res, 401, { error: "请先登录" })
      return
    }
    const session = await store.sessionForToken(token)
    if (session === undefined) {
      sendJson(res, 401, { error: "请先登录" })
      return
    }
    const request = JSON.parse((await readBody(req, RPC_BODY_LIMIT)).toString("utf8"))
    if (request === null || typeof request !== "object" || typeof request.method !== "string" || typeof request.requestId !== "string") {
      throw new AccountInputError("请求无效")
    }
    if (request.method === "project.replica") throw new AccountInputError("仅允许本机同步服务调用", 403)
    // Device-local ZIP tickets are not multi-tenant upload capabilities.
    if (request.method === "project.importZip" || request.method === "project.exportZip" || request.method === "project.exportLightZip") {
      sendJson(res, 200, rpcFail(request.requestId, "整书 ZIP 迁移请使用安卓或电脑本机客户端"))
      return
    }
    if (request.method === "model.profiles.read") {
      sendJson(res, 200, rpcOk(request.requestId, await store.readProfiles(session.accountId)))
      return
    }
    if (request.method === "model.profiles.save") {
      sendJson(res, 200, rpcOk(request.requestId, await store.saveProfiles(session.accountId, request.payload)))
      return
    }
    if (pathOutsideAccount(options.booksRoot, session.accountId, request.payload) !== undefined) {
      sendJson(res, 200, rpcFail(request.requestId, "书籍路径不属于当前账户"))
      return
    }
    const accountProjects = projectsByAccount.get(session.accountId) ?? new Set()
    const accountTasks = tasksByAccount.get(session.accountId) ?? new Set()
    const projectIds = collectValues(request.payload, "projectId")
    if (projectIds.some((id) => !accountProjects.has(id)) && request.method !== "project.create") {
      sendJson(res, 200, rpcFail(request.requestId, "项目不属于当前账户"))
      return
    }
    const taskIds = collectValues(request.payload, "taskId")
    if (taskIds.some((id) => !accountTasks.has(id))) {
      sendJson(res, 200, rpcFail(request.requestId, "任务不属于当前账户"))
      return
    }
    if (!ACCOUNT_SCOPED_METHODS.has(request.method) && projectIds.length === 0 && taskIds.length === 0) {
      sendJson(res, 200, rpcFail(request.requestId, "请求缺少账户范围"))
      return
    }
    const decryptedKeys = await store.decryptApiKeys(session.accountId)
    const hydrated = hydrateModelApiKeys(request, decryptedKeys)
    const upstreamResult = await callUpstream({
      upstream: options.upstream,
      serviceToken: options.serviceToken,
      method: "POST",
      path: urlPath(req),
      body: Buffer.from(JSON.stringify(hydrated)),
    })
    if (upstreamResult.status === 200) {
      try {
        const parsed = JSON.parse(upstreamResult.body.toString("utf8"))
        if (parsed?.ok === true) {
          if (request.method === "project.create" && typeof request.payload?.projectId === "string") {
            accountProjects.add(request.payload.projectId)
          }
          if (request.method === "project.open" && typeof parsed.data?.projectId === "string") {
            accountProjects.add(parsed.data.projectId)
          }
          for (const id of collectValues(parsed.data, "taskId")) accountTasks.add(id)
          projectsByAccount.set(session.accountId, accountProjects)
          tasksByAccount.set(session.accountId, accountTasks)
        }
      } catch {
        // Keep the upstream body when it is not a JSON RPC envelope.
      }
    }
    if (request.method === "project.list" && upstreamResult.status === 200) {
      try {
        const parsed = JSON.parse(upstreamResult.body.toString("utf8"))
        if (parsed && parsed.ok === true) {
          parsed.data = filterAccountProjects(options.booksRoot, session.accountId, parsed.data)
          for (const project of parsed.data?.projects ?? []) accountProjects.add(project.projectId)
          projectsByAccount.set(session.accountId, accountProjects)
          upstreamResult.body = Buffer.from(JSON.stringify(parsed))
          upstreamResult.contentType = "application/json; charset=utf-8"
        }
      } catch {
        // Keep the upstream body when it is not the project list envelope.
      }
    }
    writeUpstream(res, upstreamResult)
  }

  return { server, captchas, emailCodes, mailer, store }
}

function hydrateModelApiKeys(value, decryptedKeys) {
  if (Array.isArray(value)) return value.map((item) => hydrateModelApiKeys(item, decryptedKeys))
  if (value === null || typeof value !== "object") return value
  const copy = { ...value }
  if (typeof copy.credentialRef === "string" && (typeof copy.apiKey !== "string" || copy.apiKey.length === 0)) {
    const serverKey = decryptedKeys[copy.credentialRef]
    if (typeof serverKey === "string" && serverKey.length > 0) copy.apiKey = serverKey
  }
  if (copy.model !== null && typeof copy.model === "object" && !Array.isArray(copy.model)) {
    const model = { ...copy.model }
    const provided = typeof model.apiKey === "string" ? model.apiKey.trim() : ""
    if (provided.length === 0 && typeof model.credentialRef === "string") {
      const serverKey = decryptedKeys[model.credentialRef]
      if (typeof serverKey === "string" && serverKey.length > 0) model.apiKey = serverKey
    }
    copy.model = model
  }
  for (const [key, child] of Object.entries(copy)) {
    if (key !== "model") copy[key] = hydrateModelApiKeys(child, decryptedKeys)
  }
  return copy
}

function urlPath(req) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  return `${url.pathname}${url.search}`
}

function collectValues(value, key, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, key, found)
  } else if (value !== null && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) {
      if (childKey === key && typeof child === "string") found.push(child)
      else collectValues(child, key, found)
    }
  }
  return found
}

function runningAsCli() {
  const entry = process.argv[1]
  if (!entry) return false
  return import.meta.url === pathToFileURL(resolve(entry)).href
}

if (runningAsCli()) {
  const serviceToken = (process.env.WORLDSEED_API_TOKEN ?? "").trim()
  if (serviceToken.length === 0) {
    console.error("account-gate: WORLDSEED_API_TOKEN is missing")
    process.exit(1)
  }
  const { server } = createAccountGate({
    accountsFile: process.env.ACCOUNT_GATE_FILE ?? "/var/lib/worldseed/data/web-accounts.json",
    booksRoot: process.env.ACCOUNT_GATE_BOOKS_ROOT ?? "/var/lib/worldseed/books",
    syncRoot: process.env.ACCOUNT_GATE_SYNC_ROOT ?? resolve(dirname(process.env.ACCOUNT_GATE_FILE ?? "/var/lib/worldseed/data/web-accounts.json"), "sync"),
    upstream: process.env.ACCOUNT_GATE_UPSTREAM ?? "http://127.0.0.1:8787",
    serviceToken,
  })
  const port = Number(process.env.ACCOUNT_GATE_PORT ?? 8791)
  server.listen(port, "127.0.0.1", () => {
    console.log(`account-gate listening on 127.0.0.1:${port}`)
  })
}
