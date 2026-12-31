import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import {
  deriveKeyPairFromPassword,
  deriveMasterKey,
  generateSalt,
  openSecret,
  privateKeyJwkFromSeed,
  sealSecret,
  unwrapPrivateSeed,
  wrapPrivateSeed,
} from "./crypto.mjs"
import {
  buildTreeFromFlatFiles,
  diffFlatTrees,
  initBare,
  isAncestor,
  readCommit,
  readCommitRaw,
  readFlatTree,
  readRef,
  writeCommit,
  writeRef,
} from "./git-object-store.mjs"

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_SESSIONS = 20
const MAX_SEALED_KEYS = 200
const MAX_SYNC_FILES = 20_000
const MAX_SYNC_PAYLOAD_BYTES = 64 * 1024 * 1024
const ANONYMOUS_AVATAR = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

export const DEFAULT_MODEL_PROFILES = Object.freeze({
  profiles: Object.freeze([{
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    credentialRef: "model-profile:deepseek",
    apiProtocol: "openai_chat_completions",
    contextWindowTokens: 1_000_000,
    thinkingModeEnabled: true,
    reasoningEffort: "high",
    jsonModeEnabled: false,
    disableResponseStorage: true,
    serviceTier: "auto",
  }]),
  activeProfileId: "deepseek",
})

export class AccountInputError extends Error {
  constructor(message, statusCode = 400) {
    super(message)
    this.name = "AccountInputError"
    this.statusCode = statusCode
  }
}

export function normalizeAccountName(name) {
  const trimmed = typeof name === "string" ? name.trim() : ""
  if (!/^[\p{L}\p{N}_-]{2,32}$/u.test(trimmed)) {
    throw new AccountInputError("账户名需要 2 到 32 位，只能包含字母、数字、下划线或短横线")
  }
  return trimmed
}

export function accountIdFor(name) {
  return createHash("sha256").update(normalizeAccountName(name)).digest("hex").slice(0, 16)
}

export function booksRootFor(booksRoot, accountId) {
  return resolve(booksRoot, "accounts", accountId)
}

export function isInsideRoot(root, target) {
  if (typeof target !== "string" || target.length === 0 || target.includes("\0")) return false
  const local = relative(resolve(root), resolve(target))
  return !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)
}

const PATH_KEYS = new Set(["workspaceRootRef", "sourceFolder"])

export function collectGuardedPaths(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectGuardedPaths(item, found)
    return found
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "sourcePaths" && Array.isArray(child)) {
        for (const item of child) if (typeof item === "string") found.push(item)
      } else if (PATH_KEYS.has(key) && typeof child === "string") found.push(child)
      else collectGuardedPaths(child, found)
    }
  }
  return found
}

export function pathOutsideAccount(booksRoot, accountId, payload) {
  const root = booksRootFor(booksRoot, accountId)
  return collectGuardedPaths(payload).find((target) => !isInsideRoot(root, target))
}

export function filterAccountProjects(booksRoot, accountId, data) {
  if (data === null || typeof data !== "object" || !Array.isArray(data.projects)) return data
  const root = booksRootFor(booksRoot, accountId)
  return {
    ...data,
    projects: data.projects.filter((project) => (
      project !== null
      && typeof project === "object"
      && typeof project.workspaceRootRef === "string"
      && isInsideRoot(root, project.workspaceRootRef)
    )),
  }
}

export function hashPassword(password) {
  assertPassword(password)
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32)
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`
}

export function verifyPassword(password, stored) {
  const parts = typeof stored === "string" ? stored.split(":") : []
  if (parts.length !== 3 || parts[0] !== "scrypt") return false
  const salt = Buffer.from(parts[1], "hex")
  const expected = Buffer.from(parts[2], "hex")
  if (salt.length === 0 || expected.length === 0) return false
  const actual = scryptSync(password, salt, expected.length)
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function assertPassword(password) {
  if (typeof password !== "string" || password.length < 6 || password.length > 72) {
    throw new AccountInputError("密码需要 6 到 72 位")
  }
}

export function assertAvatar(value) {
  if (typeof value !== "string" || !/^data:image\/(png|jpeg|webp|svg\+xml)[;,]/u.test(value)) {
    throw new AccountInputError("请选择头像")
  }
  if (value.length > 120_000) throw new AccountInputError("头像图片过大，请裁剪后再试")
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex")
}

function liveSessions(sessions) {
  const now = Date.now()
  return Object.fromEntries(Object.entries(sessions ?? {}).filter(([, expiresAt]) => typeof expiresAt === "number" && expiresAt > now))
}

function rememberSession(sessions, token) {
  const next = Object.entries(liveSessions(sessions))
  next.push([hashToken(token), Date.now() + SESSION_TTL_MS])
  next.sort((left, right) => left[1] - right[1])
  while (next.length > MAX_SESSIONS) next.shift()
  return Object.fromEntries(next)
}

function publicProfiles(input) {
  if (input === null || typeof input !== "object" || !Array.isArray(input.profiles)) {
    throw new AccountInputError("模型配置无效")
  }
  if (input.profiles.length === 0 || input.profiles.length > 50 || typeof input.activeProfileId !== "string") {
    throw new AccountInputError("模型配置无效")
  }
  const profiles = input.profiles.map((profile) => {
    if (profile === null || typeof profile !== "object" || typeof profile.id !== "string") {
      throw new AccountInputError("模型配置无效")
    }
    const copy = { ...profile }
    delete copy.apiKey
    delete copy.hasApiKey
    return copy
  })
  if (!profiles.some((profile) => profile.id === input.activeProfileId)) throw new AccountInputError("模型配置无效")
  return { profiles, activeProfileId: input.activeProfileId }
}

function assertEncryptedApiKeys(value) {
  if (value === undefined) return {}
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new AccountInputError("API Key 密文格式无效")
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_SEALED_KEYS) throw new AccountInputError("API Key 数量过多", 413)
  const clean = {}
  for (const [reference, sealed] of entries) {
    if (!/^[\w.:-]{1,128}$/u.test(reference) || typeof sealed !== "string"
      || !/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(sealed)) {
      throw new AccountInputError("API Key 密文格式无效")
    }
    clean[reference] = sealed
  }
  return clean
}

async function ensureKeyMaterial(account, password, masterKey) {
  if (typeof account.keySalt === "string" && typeof account.publicKey === "string"
    && typeof account.privateKeyEncrypted === "string") {
    return
  }
  const salt = generateSalt()
  const pair = await deriveKeyPairFromPassword(password, salt)
  account.keySalt = Buffer.from(salt).toString("base64url")
  account.publicKey = pair.publicKeyBase64
  account.privateKeyEncrypted = await wrapPrivateSeed(pair.seed, masterKey)
  account.keyVersion = 1
  account.encryptedApiKeys = {}
}

async function privateKeyJwkFor(account, password, masterKey) {
  await ensureKeyMaterial(account, password, masterKey)
  const seed = await unwrapPrivateSeed(account.privateKeyEncrypted, masterKey)
  return privateKeyJwkFromSeed(seed)
}

async function sessionPayload(accountId, account, apiToken, booksRoot) {
  return {
    created: account.created === true,
    apiToken,
    accountId,
    accountName: account.name,
    avatarDataUrl: account.avatarDataUrl,
    booksRoot: booksRootFor(booksRoot, accountId),
    keySalt: account.keySalt,
    publicKey: account.publicKey,
    keyVersion: account.keyVersion ?? 1,
    encryptedApiKeys: structuredClone(account.encryptedApiKeys ?? {}),
  }
}

async function readState(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"))
    return parsed !== null && typeof parsed === "object" && parsed.accounts && typeof parsed.accounts === "object"
      ? parsed
      : { accounts: {} }
  } catch (error) {
    if (error && error.code === "ENOENT") return { accounts: {} }
    throw error
  }
}

async function writeState(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(data), { mode: 0o600 })
  try {
    await rename(temporary, filePath)
  } catch (error) {
    if (!error || (error.code !== "EEXIST" && error.code !== "EPERM")) throw error
    await rm(filePath, { force: true })
    await rename(temporary, filePath)
  }
}

export class SyncConflictError extends Error {
  constructor(message, details) {
    super(message)
    this.name = "SyncConflictError"
    this.statusCode = 409
    this.details = details
  }
}

export function createAccountStore(filePath, options = {}) {
  let cachedMasterKey
  const resolveMasterKey = async () => {
    if (cachedMasterKey !== undefined) return cachedMasterKey
    const supplied = typeof options.masterKey === "function" ? await options.masterKey() : await options.masterKey
    cachedMasterKey = supplied ?? await deriveMasterKey(
      process.env.ACCOUNT_GATE_MASTER_KEY || "starseafolio-local-dev-master-key",
    )
    return cachedMasterKey
  }
  const syncRoot = options.syncRoot ?? resolve(dirname(filePath), "sync")
  let queue = Promise.resolve()
  const enqueue = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  const gitdirFor = (accountId) => join(syncRoot, accountId, "repo.git")
  const sessionsDirFor = (accountId) => join(syncRoot, accountId, "sessions")
  async function requireAccount(state, accountId) {
    const account = state.accounts[accountId]
    if (account === undefined) throw new AccountInputError("账户不存在")
    return account
  }

  async function issueSession(state, account, accountId, booksRoot, created = false) {
    const apiToken = randomBytes(32).toString("base64url")
    account.sessions = rememberSession(account.sessions, apiToken)
    await writeState(filePath, state)
    return sessionPayload(accountId, { ...account, created }, apiToken, booksRoot)
  }

  return {
    async register(input) {
      return enqueue(async () => {
        const name = normalizeAccountName(input.account)
        assertPassword(input.password)
        assertAvatar(input.avatarDataUrl)
        const accountId = accountIdFor(name)
        const state = await readState(filePath)
        if (state.accounts[accountId] !== undefined) throw new AccountInputError("账户名已注册")
        const salt = generateSalt()
        const pair = await deriveKeyPairFromPassword(input.password, salt)
        state.accounts[accountId] = {
          name,
          passwordHash: hashPassword(input.password),
          avatarDataUrl: input.avatarDataUrl,
          profiles: structuredClone(DEFAULT_MODEL_PROFILES),
          keySalt: Buffer.from(salt).toString("base64url"),
          publicKey: pair.publicKeyBase64,
          privateKeyEncrypted: await wrapPrivateSeed(pair.seed, await resolveMasterKey()),
          keyVersion: 1,
          encryptedApiKeys: {},
          sessions: {},
        }
        const result = await issueSession(state, state.accounts[accountId], accountId, input.booksRoot, true)
        result.password = input.password
        return result
      })
    },
    async createAnonymous(input) {
      const suffix = randomBytes(8).toString("hex")
      const name = `anon-${suffix}`
      const password = randomBytes(24).toString("base64url")
      return enqueue(async () => {
        const accountId = accountIdFor(name)
        const state = await readState(filePath)
        if (state.accounts[accountId] !== undefined) throw new AccountInputError("临时账户冲突，请重试")
        const salt = generateSalt()
        const pair = await deriveKeyPairFromPassword(password, salt)
        state.accounts[accountId] = {
          name,
          passwordHash: hashPassword(password),
          avatarDataUrl: ANONYMOUS_AVATAR,
          profiles: structuredClone(DEFAULT_MODEL_PROFILES),
          keySalt: Buffer.from(salt).toString("base64url"),
          publicKey: pair.publicKeyBase64,
          privateKeyEncrypted: await wrapPrivateSeed(pair.seed, await resolveMasterKey()),
          keyVersion: 1,
          encryptedApiKeys: {},
          sessions: {},
          anonymous: true,
        }
        const result = await issueSession(state, state.accounts[accountId], accountId, input.booksRoot, true)
        result.password = password
        result.anonymous = true
        return result
      })
    },
    async login(input) {
      return enqueue(async () => {
        const name = normalizeAccountName(input.account)
        assertPassword(input.password)
        const accountId = accountIdFor(name)
        const state = await readState(filePath)
        const existing = await requireAccount(state, accountId)
        if (!verifyPassword(input.password, existing.passwordHash)) throw new AccountInputError("密码不正确")
        await ensureKeyMaterial(existing, input.password, await resolveMasterKey())
        return issueSession(state, existing, accountId, input.booksRoot, false)
      })
    },
    async autoLogin(input) {
      return enqueue(async () => {
        const name = normalizeAccountName(input.account)
        assertPassword(input.password)
        const accountId = accountIdFor(name)
        const state = await readState(filePath)
        const existing = await requireAccount(state, accountId)
        if (!verifyPassword(input.password, existing.passwordHash)) throw new AccountInputError("缓存的密码已失效，请重新登录")
        await ensureKeyMaterial(existing, input.password, await resolveMasterKey())
        return issueSession(state, existing, accountId, input.booksRoot, false)
      })
    },
    async changePassword(accountId, input) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        assertPassword(input.oldPassword)
        assertPassword(input.newPassword)
        if (!verifyPassword(input.oldPassword, account.passwordHash)) throw new AccountInputError("原密码不正确")
        await ensureKeyMaterial(account, input.oldPassword, await resolveMasterKey())
        const oldJwk = await privateKeyJwkFor(account, input.oldPassword, await resolveMasterKey())
        const oldKeys = assertEncryptedApiKeys(account.encryptedApiKeys)
        const plaintexts = {}
        for (const [reference, sealed] of Object.entries(oldKeys)) {
          try {
            plaintexts[reference] = await openSecret(sealed, oldJwk)
          } catch {
            throw new AccountInputError(`无法解封密钥 ${reference}，密码轮换已取消`)
          }
        }
        const newSalt = generateSalt()
        const nextPair = await deriveKeyPairFromPassword(input.newPassword, newSalt)
        const nextKeys = {}
        for (const [reference, plaintext] of Object.entries(plaintexts)) {
          nextKeys[reference] = await sealSecret(plaintext, nextPair.publicKeyBase64)
        }
        account.passwordHash = hashPassword(input.newPassword)
        account.keySalt = Buffer.from(newSalt).toString("base64url")
        account.publicKey = nextPair.publicKeyBase64
        account.privateKeyEncrypted = await wrapPrivateSeed(nextPair.seed, await resolveMasterKey())
        account.keyVersion = (account.keyVersion ?? 1) + 1
        account.encryptedApiKeys = nextKeys
        account.sessions = {}
        return issueSession(state, account, accountId, input.booksRoot, false)
      })
    },
    async saveEncryptedApiKeys(accountId, sealedMap) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        account.encryptedApiKeys = assertEncryptedApiKeys(sealedMap)
        await writeState(filePath, state)
        return {
          keyVersion: account.keyVersion ?? 1,
          encryptedApiKeys: structuredClone(account.encryptedApiKeys),
        }
      })
    },
    async decryptApiKeys(accountId) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        if (typeof account.privateKeyEncrypted !== "string") return {}
        const seed = await unwrapPrivateSeed(account.privateKeyEncrypted, await resolveMasterKey())
        const jwk = privateKeyJwkFromSeed(seed)
        const result = {}
        for (const [reference, sealed] of Object.entries(assertEncryptedApiKeys(account.encryptedApiKeys))) {
          try {
            result[reference] = await openSecret(sealed, jwk)
          } catch {
            // Keep working with the other keys if one ciphertext is corrupt.
          }
        }
        return result
      })
    },
    async keyContext(accountId) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        return {
          keySalt: account.keySalt,
          publicKey: account.publicKey,
          keyVersion: account.keyVersion ?? 1,
          encryptedApiKeys: structuredClone(account.encryptedApiKeys ?? {}),
        }
      })
    },
    sessionForToken(token) {
      return enqueue(async () => {
        if (typeof token !== "string" || token.length < 20) return undefined
        const state = await readState(filePath)
        const hash = hashToken(token)
        const now = Date.now()
        for (const [accountId, account] of Object.entries(state.accounts)) {
          const expiresAt = account.sessions?.[hash]
          if (typeof expiresAt === "number" && expiresAt > now) {
            return { accountId, accountName: account.name, avatarDataUrl: account.avatarDataUrl, anonymous: account.anonymous === true }
          }
        }
        return undefined
      })
    },
    dropSession(token) {
      return enqueue(async () => {
        if (typeof token !== "string" || token.length === 0) return
        const state = await readState(filePath)
        const hash = hashToken(token)
        let changed = false
        for (const account of Object.values(state.accounts)) {
          if (account.sessions && Object.prototype.hasOwnProperty.call(account.sessions, hash)) {
            delete account.sessions[hash]
            changed = true
          }
        }
        if (changed) await writeState(filePath, state)
      })
    },
    readProfiles(accountId) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        if (account.profiles === undefined) {
          account.profiles = structuredClone(DEFAULT_MODEL_PROFILES)
          await writeState(filePath, state)
        }
        return structuredClone(account.profiles)
      })
    },
    saveProfiles(accountId, profiles) {
      return enqueue(async () => {
        const state = await readState(filePath)
        const account = await requireAccount(state, accountId)
        account.profiles = publicProfiles(profiles)
        await writeState(filePath, state)
        return structuredClone(account.profiles)
      })
    },
    async syncHead(accountId) {
      return enqueue(async () => {
        await initBare(gitdirFor(accountId))
        return { head: await readRef(gitdirFor(accountId)) }
      })
    },
    async syncPull(accountId, since) {
      return enqueue(async () => {
        const gitdir = gitdirFor(accountId)
        await initBare(gitdir)
        const head = await readRef(gitdir)
        if (head === undefined) return { head: undefined, commit: undefined, files: {}, sinceIsAncestor: true }
        const commit = await readCommit(gitdir, head)
        const files = await readFlatTree(gitdir, commit.tree)
        const sinceIsAncestor = typeof since === "string" && /^[0-9a-f]{40}$/u.test(since)
          ? await isAncestor(gitdir, since, head)
          : since === undefined
        return {
          head,
          commit,
          commitRaw: (await readCommitRaw(gitdir, head)).toString("base64"),
          files,
          sinceIsAncestor,
        }
      })
    },
    async syncPush(accountId, input) {
      return enqueue(async () => {
        const gitdir = gitdirFor(accountId)
        await initBare(gitdir)
        const head = await readRef(gitdir)
        const parent = typeof input.parent === "string" && /^[0-9a-f]{40}$/u.test(input.parent) ? input.parent : undefined
        if (parent !== head) {
          throw new SyncConflictError("远端已有新的同步提交，本地与远端不在同一条提交线上", {
            parent,
            head,
          })
        }
        const files = input.files
        if (files === null || typeof files !== "object" || Array.isArray(files)) {
          throw new AccountInputError("同步文件内容无效")
        }
        const entries = Object.entries(files)
        if (entries.length > MAX_SYNC_FILES) throw new AccountInputError("同步文件数量过多", 413)
        let total = 0
        for (const [path, content] of entries) {
          if (typeof content !== "string") throw new AccountInputError("同步文件内容无效")
          total += Buffer.byteLength(content, "utf8")
          if (total > MAX_SYNC_PAYLOAD_BYTES) throw new AccountInputError("同步内容过大", 413)
        }
        const tree = await buildTreeFromFlatFiles(gitdir, files)
        const next = await writeCommit(gitdir, {
          tree,
          parents: parent === undefined ? [] : [parent],
          message: typeof input.message === "string" ? input.message : "sync\n",
        })
        await writeRef(gitdir, "refs/heads/starsea-sync", next)
        if (input.sessionPayloads !== undefined && typeof input.sessionPayloads === "object" && !Array.isArray(input.sessionPayloads)) {
          const dir = sessionsDirFor(accountId)
          await mkdir(dir, { recursive: true })
          for (const [id, content] of Object.entries(input.sessionPayloads)) {
            if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id) || typeof content !== "string") continue
            await writeFile(join(dir, `${id}.json`), content, "utf8")
          }
        }
        return { head: next, parent }
      })
    },
    async syncDiff(accountId, from, to) {
      return enqueue(async () => {
        const gitdir = gitdirFor(accountId)
        await initBare(gitdir)
        const fromCommit = from === undefined ? undefined : await readCommit(gitdir, from)
        const toCommit = to === undefined ? undefined : await readCommit(gitdir, to)
        return diffFlatTrees(gitdir, fromCommit?.tree, toCommit?.tree)
      })
    },
    async readSessionPayload(accountId, id) {
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) throw new AccountInputError("会话标识无效")
      try {
        return await readFile(join(sessionsDirFor(accountId), `${id}.json`), "utf8")
      } catch (error) {
        if (error?.code === "ENOENT") throw new AccountInputError("远端会话不存在", 404)
        throw error
      }
    },
  }
}
