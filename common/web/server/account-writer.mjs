import { createHash, randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { AccountInputError } from "./account-store.mjs"

const digest = (value) => createHash("sha256").update(value).digest("hex")
const blocked = (message) => {
  throw new AccountInputError(message, 423)
}

// The only writer is the account gate. No lease expiry: an absent peer is not a commit.
export function createAccountWriter(directory, barrier) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, "writers.sqlite"))
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS writers(account TEXT PRIMARY KEY, owner TEXT, session TEXT,
      generation TEXT, client TEXT, requested TEXT, version INTEGER NOT NULL DEFAULT 0,
      importing TEXT, pending INTEGER NOT NULL DEFAULT 0)`)
  // A restarted single gate keeps the owner and generation; only the backend barrier
  // can subsequently confirm that interrupted calls are no longer running.
  db.exec("UPDATE writers SET pending=0 WHERE pending<>0")
  db.exec(`CREATE TABLE IF NOT EXISTS last_release(account TEXT PRIMARY KEY, owner TEXT NOT NULL, session TEXT NOT NULL,
    generation TEXT NOT NULL, version INTEGER NOT NULL)`)
  // Only a request may expire. A writer is never evicted on a timer.
  const ttl = 90_000
  if (!db.prepare("PRAGMA table_info(writers)").all().some(column => column.name === "requested_until"))
    db.exec("ALTER TABLE writers ADD COLUMN requested_until INTEGER NOT NULL DEFAULT 0")
  const get = (account) => db.prepare("SELECT * FROM writers WHERE account=?").get(account)
  const live = row => Boolean(row?.requested && row.requested_until > Date.now())
  const rowFor = (account, token, headers) => {
    const row = get(account)
    if (
      !row?.owner ||
      row.owner !== digest(headers["x-writer-device"] ?? "") ||
      row.session !== digest(token) ||
      row.generation !== headers["x-writer-generation"]
    )
      blocked("当前设备没有编辑权，请重新接管")
    return row
  }
  const busy = new Set()
  const state = (row, owner) => ({
    owned: row?.owner === owner,
    available: !row?.owner && (!live(row) || row.requested === owner),
    client: row?.client ?? (live(row) ? "另一设备" : undefined),
    version: row?.version ?? 0,
    requested: row?.owner === owner && live(row),
    queued: live(row) && row.requested === owner,
    ...(row?.owner === owner ? { generation: row.generation, importing: row.importing } : {}),
  })
  function claim(account, token, headers, action, client) {
    const device = headers["x-writer-device"]
    if (typeof device !== "string" || !/^[0-9a-f-]{36}$/u.test(device)) throw new AccountInputError("缺少设备标识")
    const owner = digest(device)
    const row = get(account)
    if (action === "cancel") {
      db.prepare("UPDATE writers SET requested=NULL, requested_until=0 WHERE account=? AND requested=?").run(account, owner)
      return state(get(account), owner)
    }
    if (action === "status") {
      if (headers["x-writer-generation"]) rowFor(account, token, headers)
      else if (row?.owner === owner) return { available: false, owned: false, client: row.client, version: row.version }
      return state(row, owner)
    }
    if (action === "renew") {
      if (row?.owner && row.requested === owner && live(row))
        db.prepare("UPDATE writers SET requested_until=? WHERE account=?").run(Date.now() + ttl, account)
      return state(get(account), owner)
    }
    if (action === "request" && row?.owner && row.owner !== owner) {
      if (live(row) && row.requested !== owner) blocked("另一台设备正在接管，请稍后再试")
      db.prepare("UPDATE writers SET requested=?, requested_until=? WHERE account=?").run(owner, Date.now() + ttl, account)
      return state(get(account), owner)
    }
    if (action !== "claim" && action !== "request") throw new AccountInputError("未知设备操作")
    if (row?.owner && row.owner !== owner) return state(row, owner)
    if (!row?.owner && live(row) && row.requested !== owner) blocked("已为申请设备保留编辑权，请稍后再试")
    if (busy.has(account) || row?.pending) blocked("服务器仍有未确认的操作，不能换端")
    if (!row?.owner && headers["x-writer-generation"]) blocked("编辑权已经释放，请重新申请")
    if (row?.owner === owner && headers["x-writer-generation"] && row.generation !== headers["x-writer-generation"])
      blocked("编辑权已转移，请重新接管")
    if (row?.owner === owner && row.session === digest(token) && row.generation === headers["x-writer-generation"])
      return state(row, owner)
    db.prepare(
      `INSERT INTO writers(account,owner,session,generation,client) VALUES(?,?,?,?,?)
      ON CONFLICT(account) DO UPDATE SET owner=excluded.owner,session=excluded.session,
      generation=excluded.generation,client=excluded.client,
      requested=CASE WHEN owner IS NULL THEN NULL ELSE requested END,
      requested_until=CASE WHEN owner IS NULL THEN 0 ELSE requested_until END
      WHERE owner IS NULL OR owner=excluded.owner`,
    ).run(account, owner, digest(token), randomUUID(), client === "desktop" ? "桌面端" : "网页端")
    return state(get(account), owner)
  }
  async function run(account, token, headers, task, migration = false) {
    const row = rowFor(account, token, headers)
    if (busy.has(account) || (row.importing && !migration)) blocked("正在交接或迁移，暂时不可操作")
    db.prepare("UPDATE writers SET pending=pending+1 WHERE account=?").run(account)
    try {
      return await task(row)
    } finally {
      db.prepare("UPDATE writers SET pending=pending-1 WHERE account=?").run(account)
    }
  }
  async function checkpoint(account, token, headers, release, automatic = false) {
    if (release && headers["x-writer-generation"]) {
      // A lost acknowledgement must not release a subsequent owner's generation.
      const receipt = db
        .prepare("SELECT version FROM last_release WHERE account=? AND owner=? AND session=? AND generation=?")
        .get(account, digest(headers["x-writer-device"] ?? ""), digest(token), headers["x-writer-generation"])
      if (receipt) return { released: true, version: receipt.version }
    }
    const row = rowFor(account, token, headers)
    if (busy.has(account) || row.importing) blocked("书籍迁移或交接尚未完成")
    busy.add(account)
    try {
      if (row.pending) blocked("尚有请求未完成，请等待保存后重试")
      await barrier(account)
      db.exec("BEGIN IMMEDIATE")
      try {
        const latest = get(account)
        if (automatic && (!live(latest) || latest.requested !== row.requested)) blocked("接管申请已取消或过期")
        const change = db
          .prepare(
            release
              ? "UPDATE writers SET owner=NULL,session=NULL,generation=NULL,client=NULL,version=version+1 WHERE account=? AND generation=? AND pending=0 AND importing IS NULL"
              : "UPDATE writers SET version=version+1 WHERE account=? AND generation=? AND pending=0 AND importing IS NULL",
          )
          .run(account, row.generation)
        if (change.changes !== 1) blocked("交接状态发生变化，请重新确认")
        if (release)
          db.prepare("INSERT OR REPLACE INTO last_release VALUES(?,?,?,?,?)").run(
            account,
            row.owner,
            row.session,
            row.generation,
            row.version + 1,
          )
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
      return { released: release, version: row.version + 1 }
    } finally {
      busy.delete(account)
    }
  }
  return {
    claim,
    run,
    checkpoint,
    begin(account, generation, id) {
      const result = db
        .prepare(
          "UPDATE writers SET importing=? WHERE account=? AND generation=? AND pending=1 AND (importing IS NULL OR importing=?)",
        )
        .run(id, account, generation, id)
      if (result.changes !== 1) blocked("另一项操作仍在进行")
    },
    finish(account, id) {
      db.prepare("UPDATE writers SET importing=NULL WHERE account=? AND importing=?").run(account, id)
    },
    rotate(account, token, next) {
      db.prepare("UPDATE writers SET session=? WHERE account=? AND session=?").run(digest(next), account, digest(token))
    },
    isOwner(account, token) {
      return get(account)?.session === digest(token)
    },
    close() {
      db.close()
    },
  }
}
