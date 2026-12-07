import { randomUUID } from "node:crypto"
import { access, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type Message } from "@earendil-works/pi-ai"
import { PROTOCOL_VERSION, type SynopsisConversationDeleteTurnResult, type SynopsisConversationSendResult } from "@starseafolio/contracts"
import Database from "better-sqlite3"
import { afterEach, expect, it, vi } from "vitest"
import { BackendContainer, BackendFacade } from "../src/index.js"
import { openChapterHarness, prepareChapterPlanning, type ChapterHarness } from "./helpers/chapter-coordination-harness.js"
import { piAuthorFixture, piCall } from "./helpers/pi-author-fixture.js"
import { bindPiAuthorModel } from "../src/infrastructure/models/pi-author-model.js"
import { defaultDeepSeekRuntimeConfig } from "@starseafolio/config"
import { SqliteSynopsisConversationRepository } from "../src/infrastructure/sqlite/repositories/sqlite-synopsis-conversation-repository.js"
import { openProjectDatabase } from "../src/infrastructure/sqlite/sqlite-database.js"

type Scope = Pick<ChapterHarness, "workspaceRootRef" | "projectId">
const promptPackageRoot = fileURLToPath(new URL("../../packages/prompt-contracts/", import.meta.url))
const path = "表现输出/本作品描写/灯声.md", second = "表现输出/本作品描写/站名.md"
const body = "# 灯声\n\n电灯嗡了一声，售票员才把票递出来。"
const create = (p: string, id: string) => fauxToolCall("write_file", { path: p, mode: "create", content: body }, { id })
const batch = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" })
const roots: string[] = []
const facades = new Set<BackendFacade>()
afterEach(async () => {
  for (const facade of facades) await facade.close()
  facades.clear()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function book(respond: Parameters<typeof piAuthorFixture>[0]) {
  const harness = await openChapterHarness("独立 Pi 回合", { model: piAuthorFixture(respond) })
  roots.push(harness.root); facades.add(harness.facade)
  await prepareChapterPlanning(harness)
  return harness
}
async function rpc<T = SynopsisConversationSendResult>(facade: BackendFacade, { projectId, workspaceRootRef }: Scope, method: string, payload: object = {}) {
  const reply = await facade.handle({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), method,
    payload: { projectId, workspaceRootRef, ...payload } })
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.data as T
}
function chat(h: Scope & { facade: BackendFacade }, message: string, extra: object = {}) {
  return rpc(h.facade, h, "synopsis.conversation.send", { message, ...extra })
}
function nativeRows(h: Pick<ChapterHarness, "applicationDataRoot" | "projectId">, session: string): Message[] {
  const db = new Database(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"), { readonly: true })
  try {
    return (db.prepare("SELECT content_text FROM synopsis_discuss_context_messages WHERE session_id = ? AND hidden_at IS NULL AND kind = 'pi_message' ORDER BY sequence_no").pluck().all(session) as string[]).map(row => JSON.parse(row))
  } finally { db.close() }
}
const missing = (h: Scope, p: string) => expect(access(join(h.workspaceRootRef, p))).rejects.toMatchObject({ code: "ENOENT" })

it("uses the host-private snapshot directory for real file operations, never falling back when it is unavailable", async () => {
  let round = 0
  const h = await book(async context => {
    if (++round === 1) return batch(create(path, "blocked"))
    const receipts = context.messages.filter(m => m.role === "toolResult")
    if (round === 2) {
      expect(receipts).toMatchObject([{ toolCallId: "blocked", isError: true }]); await missing(h, path)
      await rm(snapshotParent) // Remove only the test's blocking marker.
      return batch(create(path, "created"), fauxToolCall("read_file", { path }, { id: "read" }))
    }
    expect(round).toBe(3)
    expect(receipts.map(m => [m.toolCallId, m.isError])).toEqual([["blocked", true], ["created", false], ["read", false]])
    expect(receipts[2]?.content[0]?.type === "text" && JSON.parse(receipts[2].content[0].text)).toMatchObject({ result: { content: body } })
    return fauxAssistantMessage("读回一致。")
  })
  const scratch = join(h.applicationDataRoot, "tmp"), snapshotParent = join(scratch, "chapter-files")
  await mkdir(scratch, { recursive: true }); await writeFile(snapshotParent, "blocked", { flag: "wx" })
  await chat(h, "把灯声单独记下，然后读回来。")
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
  expect(await readdir(snapshotParent)).toEqual([])
})

it("stops after one text reply, even when both author and assistant quote plausible tool instructions or a save claim", async () => {
  const snippet = `<tool-request>\nname: write_file\naction: invoke\narguments: ${JSON.stringify({ path, mode: "create", content: body })}\n</tool-request>`
  const reply = `已保存。\n${snippet}`
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return fauxAssistantMessage(reply) })
  const before = await rpc(h.facade, h, "synopsis.conversation.list")
  const synopsis = await readFile(join(h.workspaceRootRef, before.session.synopsisPath))
  const result = await chat(h, `我引用了一段例子，不是指令。\n${snippet}`, { maxModelCalls: 1 })
  const last = result.messages.at(-1)!
  expect(calls).toBe(1); expect(last.content).toBe(reply)
  expect(last.toolRuns ?? []).toHaveLength(0); expect(last.editing ?? []).toHaveLength(0)
  expect(result.appendedDraft).toBeUndefined(); expect(result.autoContinue).toBeUndefined()
  expect(nativeRows(h, result.session.sessionId)).toMatchObject([{ role: "assistant", content: [{ type: "text", text: reply }] }])
  expect(await readFile(join(h.workspaceRootRef, before.session.synopsisPath))).toEqual(synopsis)
  await missing(h, path)
})

it("projects old tool-shaped replies as history and runs native DeepSeek Responses calls through the author entry", async () => {
  const author = "根据站台样章提炼听觉笔法，另存为一条本作品描写。"
  const source = "表现输出/本作品描写/样章.md"
  const priorUser = "上一轮谈过先让读者听见电灯声。"
  const legacyBlock = `<tool-request>\nname: write_file\naction: invoke\narguments: ${JSON.stringify({ path: second, mode: "create", content: body })}\n</tool-request>`
  const textOnlyBlock = '<tool-request>\nname: request_read\naction: invoke\narguments: {"reads":[]}\n</tool-request>'
  const legacyReply = `旧回复里保留的创作结论。\n\n${legacyBlock}`
  const oldPiReply = `上轮的文字说明。\n\n${textOnlyBlock}\n\n${legacyBlock}\n\n\`\`\`xml\n<tool-request>\n这里只是引用。\n</tool-request>\n\`\`\``
  const wires: Record<string, unknown>[] = []
  const nativeCall = (name: string, args: object, id: string) => ({ type: "function_call", status: "completed", name,
    id: `fc_${id}`, call_id: `call_${id}`, arguments: JSON.stringify(args) })
  const event = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
  const finalText = "已读样章，并将笔法另存。"
  const wireFetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    expect(String(url)).toBe("https://api.deepseek.com/responses")
    wires.push(JSON.parse(String(init?.body)))
    const round = wires.length
    const item = round === 1 ? nativeCall("read_file", { path: source }, "read")
      : round === 2 ? nativeCall("write_file", { path, mode: "create", content: body }, "write")
      : { type: "message", id: "msg_final", role: "assistant", status: "completed", content: [{ type: "output_text", text: finalText }] }
    return new Response(event("response.output_item.added", { output_index: 0, item })
      + event("response.output_item.done", { output_index: 0, item })
      + event("response.completed", { response: { id: `resp_${round}`, status: "completed", output: [item] } }),
    { headers: { "Content-Type": "text/event-stream" } })
  })
  const authorModel = bindPiAuthorModel({ ...defaultDeepSeekRuntimeConfig, model: "deepseek-flash",
    apiProtocol: "openai_responses", thinkingModeEnabled: false, maxAttempts: 1 }, async () => "fixture-key")
  const h = await openChapterHarness("旧对话升级", { model: { ...piAuthorFixture(() => { throw new Error("unexpected fixture") }), authorModel } })
  roots.push(h.root); facades.add(h.facade)
  await prepareChapterPlanning(h)
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, source, body)
  const { session } = await rpc(h.facade, h, "synopsis.conversation.list")
  const db = await openProjectDatabase(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"))
  const repo = new SqliteSynopsisConversationRepository(db)
  try {
    await repo.appendDiscussContextMessages({ projectId: h.projectId, sessionId: session.sessionId, createdAtMs: Date.now(), messages: [
      { role: "user", kind: "author_message", content: priorUser },
      { role: "assistant", kind: "phase_response", content: legacyReply },
      { role: "assistant", kind: "phase_response", content: JSON.stringify({ artifact: { assistantMessage: legacyBlock } }) },
      { role: "assistant", kind: "pi_message", content: JSON.stringify({ ...fauxAssistantMessage(oldPiReply),
        api: "openai-responses", provider: "deepseek", model: "deepseek-flash" }) },
    ] })
    const before = await repo.listDiscussContextMessages(session.sessionId)
    vi.stubGlobal("fetch", wireFetch)
    const result = await chat(h, author)
    expect(result.messages.at(-1)).toMatchObject({ content: finalText, toolRuns: [
      { name: "read_file", status: "completed" }, { name: "write_file", status: "completed" },
    ] })
    expect(wires).toHaveLength(3)
    expect(wires[0]).toMatchObject({ model: "deepseek-flash", reasoning: { effort: "none" }, tool_choice: "auto",
      tools: expect.arrayContaining(["request_read", "read_file", "write_file"].map(name => expect.objectContaining({ type: "function", name }))) })
    const first = JSON.stringify(wires[0]?.input)
    expect(first).toContain(author); expect(first).toContain(priorUser)
    expect(first).not.toContain("chapterDraftProposal(s)"); expect(first).not.toContain("apply-action.mjs")
    expect(first).toContain("旧回复里保留的创作结论。"); expect(first).toContain("上轮的文字说明。"); expect(first).toContain("这里只是引用。")
    expect(first).not.toContain(JSON.stringify(legacyBlock).slice(1, -1)); expect(first).not.toContain(JSON.stringify(textOnlyBlock).slice(1, -1))
    const nativeItems = (wire: Record<string, unknown>) => (wire.input as Record<string, unknown>[])
      .filter(item => item.type === "function_call" || item.type === "function_call_output")
    expect(nativeItems(wires[0]!)).toEqual([])
    expect(nativeItems(wires[1]!)).toMatchObject([
      { type: "function_call", call_id: "call_read", name: "read_file" },
      { type: "function_call_output", call_id: "call_read", output: expect.stringContaining("电灯嗡了一声") },
    ])
    expect(nativeItems(wires[2]!).slice(2)).toMatchObject([
      { type: "function_call", call_id: "call_write", name: "write_file" },
      { type: "function_call_output", call_id: "call_write", output: expect.stringContaining("file_written") },
    ])
    const after = await repo.listDiscussContextMessages(session.sessionId)
    for (const row of before.filter(m => m.kind === "phase_response" || m.kind === "pi_message")) expect(after).toContainEqual(row)
    expect(nativeRows(h, session.sessionId).filter(m => m.role === "toolResult")).toMatchObject([
      { toolName: "read_file", isError: false }, { toolName: "write_file", isError: false },
    ])
    expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
    await missing(h, second)
  } finally { vi.unstubAllGlobals(); await db.destroy() }
})

it.each([{}, { confirmationMode: "user_key" }, { confirmationMode: "user_all" }])("permits a real read but not a write in Plan, independently of confirmation settings (%j)", async policy => {
  let n = 0
  const h = await book(context => {
    if (++n === 1) return batch(create(second, "plan-write"), fauxToolCall("read_file", { path }, { id: "plan-read" }))
    expect(n).toBe(2)
    const results = context.messages.filter(m => m.role === "toolResult")
    expect(results).toMatchObject([{ toolCallId: "plan-write", isError: true }, { toolCallId: "plan-read", isError: false }])
    expect(results[1]?.content[0]?.type === "text" && JSON.parse(results[1].content[0].text)).toMatchObject({ result: { content: body } })
    return fauxAssistantMessage("我读到了，未修改。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, body)
  const data = await chat(h, "看看灯声这一段。", { agentMode: "plan", ...policy })
  expect(n).toBe(2); expect(data.messages.at(-1)?.toolRuns?.map(r => r.status)).toEqual(["failed", "completed"])
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body); await missing(h, second)
})

it.each(["reject", "stop"] as const)("does not run a later tool in the same batch after %s at the confirmation prompt", async decision => {
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return batch(create(path, "first-write"), create(second, "next-write")) })
  const waiting = await chat(h, "把两条站台描写分开记。", { confirmationMode: "user_all" })
  const id = waiting.messages.at(-1)?.choices?.find(c => c.action === "confirm_discuss_write")?.confirmationId
  expect(id).toBeTruthy(); await missing(h, path); await missing(h, second)
  if (decision === "reject") {
    const result = await chat(h, "取消这项操作", { discussWriteDecision: { confirmationId: id, decision } })
    expect(result.messages.at(-1)?.content).toContain("作者已取消")
  } else {
    await rpc(h.facade, h, "synopsis.conversation.discardLastUserTurn", { sessionId: waiting.session.sessionId })
  }
  await vi.waitFor(() => expect(nativeRows(h, waiting.session.sessionId).filter(m => m.role === "toolResult")).toMatchObject([
    { toolCallId: "first-write", isError: true }, { toolCallId: "next-write", isError: true },
  ]))
  const view = await rpc(h.facade, h, "synopsis.conversation.list")
  expect(view.messages.flatMap(m => [...(m.choices ?? [])]).filter(c => c.confirmationId === id)).toHaveLength(0)
  expect(view.messages.at(-1)?.toolRuns?.some(r => r.status === "running" || r.status === "completed")).toBe(false)
  if (decision === "stop") expect(view.messages.at(-1)?.error).toBe("用户停止对话")
  await expect(chat(h, "确认", { discussWriteDecision: { confirmationId: id, decision: "approve" } })).rejects.toThrow("确认请求已失效")
  expect(calls).toBe(1); await missing(h, path); await missing(h, second)
})

it("shows confirmation controls only while their owning callback is live; an unfinished export cannot restore them", async () => {
  let calls = 0
  const h = await book(() => { expect(++calls).toBe(1); return batch(create(path, "unfinished")) })
  const waiting = await chat(h, "把灯声另存，等我确认。", { confirmationMode: "user_all" })
  const card = waiting.messages.at(-1)!, id = card.choices!.find(c => c.action === "confirm_discuss_write")!.confirmationId!
  const sessionId = waiting.session.sessionId
  let output: { ticket: string }
  try {
    const live = await rpc(h.facade, h, "synopsis.conversation.list")
    expect(live.messages.find(m => m.messageId === card.messageId)?.choices).toEqual(card.choices)
    const db = new Database(join(h.applicationDataRoot, "projects", h.projectId, "project.sqlite"), { readonly: true })
    try { expect(db.prepare("SELECT choices_json FROM synopsis_conversation_messages WHERE id = ?").pluck().get(card.messageId)).toBeNull() }
    finally { db.close() }
    expect(nativeRows(h, sessionId)).toMatchObject([{ role: "assistant", content: [{ id: "unfinished" }] }])
    output = await rpc(h.facade, h, "project.exportZip")
  } finally { await chat(h, "取消", { discussWriteDecision: { confirmationId: id, decision: "reject" } }) }
  const app = join(h.root, "restored-runtime"), target = { projectId: h.projectId, workspaceRootRef: join(h.root, "restored-book") }, ticket = randomUUID()
  await mkdir(join(app, "book-transfer"), { recursive: true })
  await copyFile(join(h.applicationDataRoot, "book-transfer", `out-${output.ticket}.zip`), join(app, "book-transfer", `in-${ticket}.zip`))
  let resumedCalls = 0
  const facade = new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot, model: piAuthorFixture(context => {
    expect(++resumedCalls).toBe(1)
    expect(context.messages.some(m => m.role === "assistant" && m.content.some(b => b.type === "toolCall" && b.id === "unfinished"))).toBe(true)
    expect(context.messages.some(m => m.role === "toolResult" && m.toolCallId === "unfinished")).toBe(false)
    return fauxAssistantMessage("上轮没有执行回执。")
  }) })); facades.add(facade)
  await rpc(facade, target, "project.importZip", { ticket }); await rpc(facade, target, "project.open")
  const legacyChoice = { action: "continue_discuss", label: "确认执行" }
  // Older clients stored the buttons along with actual durable choices. Detect actions by contract, never their labels.
  const db = new Database(join(app, "projects", h.projectId, "project.sqlite"))
  try { db.prepare("UPDATE synopsis_conversation_messages SET choices_json=? WHERE id=?").run(JSON.stringify([...card.choices!, legacyChoice]), card.messageId) }
  finally { db.close() }
  const list = await rpc(facade, target, "synopsis.conversation.list")
  expect(list.session.sessionId).toBe(sessionId)
  expect(list.messages.find(m => m.messageId === card.messageId)?.choices).toEqual([legacyChoice])
  await expect(chat({ ...target, facade }, "确认", { discussWriteDecision: { confirmationId: id, decision: "approve" } })).rejects.toThrow("确认请求已失效")
  const next = await chat({ ...target, facade }, "只说明状态，不补做。")
  expect(next.messages.find(m => m.messageId === card.messageId)?.choices).toEqual([legacyChoice])
  expect(nativeRows({ projectId: h.projectId, applicationDataRoot: app }, sessionId).filter(m => m.role === "toolResult")).toEqual([])
  expect(resumedCalls).toBe(1); await missing(target, path); await missing(h, path)
})

it("does not execute a truncated call; Pi can retry with complete arguments and read the newly created file in the same batch", async () => {
  let n = 0
  const h = await book(async context => {
    const results = context.messages.filter(m => m.role === "toolResult")
    if (++n === 1) return fauxAssistantMessage(create(path, "cut"), { stopReason: "length" })
    if (n === 2) {
      expect(results).toMatchObject([{ toolCallId: "cut", isError: true }]); await missing(h, path)
      return batch(create(path, "complete"), fauxToolCall("read_file", { path }, { id: "read-created" }))
    }
    expect(n).toBe(3)
    expect(results.map(m => [m.toolCallId, m.isError])).toEqual([["cut", true], ["complete", false], ["read-created", false]])
    expect(results[2]?.content[0]?.type === "text" && JSON.parse(results[2].content[0].text)).toMatchObject({ result: { content: body } })
    expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
    return fauxAssistantMessage("已重新提交并读回。")
  })
  const result = await chat(h, "把灯声记下来。", { maxModelCalls: 1 })
  expect(result.budgetAdvisory).toBeDefined(); expect(n).toBe(3)
})

it.each(["aborted", "error", "length"] as const)("keeps an already-verified write if the provider ends with %s, without blaming the author", async stop => {
  let n = 0
  const message = "模拟服务返回中断原因"
  const h = await book(context => {
    if (++n === 1) return batch(create(path, "persisted-write"))
    expect(n).toBe(2)
    expect(context.messages.at(-1)?.role === "toolResult" || context.messages.some(m => m.role === "toolResult" && m.toolCallId === "persisted-write" && !m.isError)).toBe(true)
    return fauxAssistantMessage(fauxText("不完整的答复"), { stopReason: stop, ...(stop === "length" ? {} : { errorMessage: message }) })
  })
  await expect(chat(h, "保存灯声。不要改章节。" )).rejects.toThrow(stop === "aborted" ? /模型.*中断/u : stop === "length" ? /长度上限/u : message)
  const result = await rpc(h.facade, h, "synopsis.conversation.list")
  const last = result.messages.at(-1)!
  expect(last.error).toBeTruthy(); expect(last.error).not.toContain("用户停止")
  expect(last.toolRuns).toMatchObject([{ runId: "persisted-write", status: "completed" }])
  expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
  expect(nativeRows(h, result.session.sessionId).filter(m => m.role === "toolResult")).toMatchObject([{ toolCallId: "persisted-write", isError: false }])
})

it("hides and restores a complete signed tool exchange, without resurrecting compacted calls", async () => {
  let calls = 0, read: boolean | undefined
  const thought = { ...fauxThinking("先听一听。"), thinkingSignature: "archive-sig" }
  const h = await book(context => {
    if (++calls === 1) return fauxAssistantMessage([thought, fauxToolCall("read_file", { path }, { id: "archive-read" }),
      fauxToolCall("write_synopsis", { action: "describe" }, { id: "archive-desc" })], { stopReason: "toolUse" })
    if (read !== undefined) {
      const results = context.messages.filter(m => m.role === "toolResult").map(m => m.toolCallId)
      expect(results).toEqual(read ? ["archive-read", "archive-desc"] : [])
      const blocks = context.messages.flatMap(m => m.role === "assistant" ? m.content : [])
      expect(blocks.filter(b => b.type === "toolCall").map(b => b.id)).toEqual(results)
      expect(blocks.some(b => b.type === "thinking" && b.thinkingSignature === thought.thinkingSignature)).toBe(read)
    }
    return fauxAssistantMessage("这里只讨论灯声。")
  })
  await h.workspace.saveUserMarkdown(h.workspaceRootRef, path, body)
  const first = await chat(h, "听一听灯声，只讨论。"), sessionId = first.session.sessionId
  const target = first.messages.at(-1)!.messageId, original = nativeRows(h, sessionId)
  expect(original).toHaveLength(4)
  const remove = () => rpc<SynopsisConversationDeleteTurnResult>(h.facade, h, "synopsis.conversation.deleteTurn", { sessionId, messageId: target })
  const undo = (r: SynopsisConversationDeleteTurnResult) => rpc(h.facade, h, "synopsis.conversation.restoreTurn", {
    sessionId, messageIds: r.deletedMessageIds, contextIds: r.deletedContextIds,
  })
  read = true; await chat(h, "留一轮不删除。")
  const removed = await remove(); expect(removed.deletedMessageIds).toContain(target)
  expect(nativeRows(h, sessionId)).toHaveLength(1)
  read = false; await chat(h, "删除后再看看。")
  const restored = await undo(removed)
  expect(restored.messages.find(m => m.messageId === target)?.toolRuns?.map(r => [r.runId, r.status])).toEqual([["archive-read", "completed"], ["archive-desc", "completed"]])
  expect(nativeRows(h, sessionId).slice(0, 4)).toEqual(original)
  read = true; await chat(h, "撤销后再看看。")
  // Four author turns so far. At the start of turn 13 the host folds turns 1–4.
  for (let i = 5; i <= 12; i++) await chat(h, `后续讨论 ${i}。`)
  read = false; await chat(h, "折叠后核对。")
  const before = nativeRows(h, sessionId); expect(before).toHaveLength(9)
  const folded = await remove(); await undo(folded)
  expect(nativeRows(h, sessionId)).toEqual(before)
  await chat(h, "撤销删除也不应取消折叠。")
  expect(calls).toBe(15); expect(await readFile(join(h.workspaceRootRef, path), "utf8")).toBe(body)
}, 60_000)

it("exports a real signed tool turn, reopens the imported book, and does not reuse a past describe as write permission", async () => {
  const first = "雨停时让售票员收起灯。", next = "只讨论上一条，不改梗概。"
  const thought = { ...fauxThinking("先核对灯的意象。"), thinkingSignature: "local-signature-1" }
  let n = 0, restoredCalls = 0
  const h = await book(() => {
    if (++n === 1) return fauxAssistantMessage([thought, create(path, "book-write"), fauxToolCall("write_synopsis", { action: "describe" }, { id: "old-description" })], { stopReason: "toolUse" })
    expect(n).toBe(2); return fauxAssistantMessage("灯声已另存。")
  })
  const sent = await chat(h, first)
  expect(sent.messages.at(-1)?.thinkingRounds).toEqual(expect.arrayContaining([expect.objectContaining({ round: 1, text: thought.thinking })]))
  const original = nativeRows(h, sent.session.sessionId)
  expect(original).toMatchObject([{ role: "assistant", content: [thought, { id: "book-write" }, { id: "old-description" }] },
    { role: "toolResult", toolCallId: "book-write" }, { role: "toolResult", toolCallId: "old-description" }, { role: "assistant" }])
  const output = await rpc<{ ticket: string }>(h.facade, h, "project.exportZip")
  const app = join(h.root, "imported-library"), target = { projectId: h.projectId, workspaceRootRef: join(h.root, "imported-workspace") }
  const ticket = randomUUID()
  await mkdir(join(app, "book-transfer"), { recursive: true })
  await copyFile(join(h.applicationDataRoot, "book-transfer", `out-${output.ticket}.zip`), join(app, "book-transfer", `in-${ticket}.zip`))
  await h.facade.close(); facades.delete(h.facade)
  const model = piAuthorFixture(context => {
    expect(context.messages.filter(m => m.role === "user" && m.content === first)).toHaveLength(1)
    expect(context.messages.filter(m => m.role === "user" && m.content === next)).toHaveLength(1)
    for (const message of original) expect(context.messages).toContainEqual(message)
    if (++restoredCalls === 1) return piCall("write_synopsis", { action: "invoke", markdown: "不应保存的替换。" })
    expect(restoredCalls).toBe(2)
    const last = context.messages.filter(m => m.role === "toolResult").at(-1)!
    expect(last.isError).toBe(true)
    expect(last.content[0]?.type === "text" && JSON.parse(last.content[0].text)).toMatchObject({ code: "describe_required" })
    return fauxAssistantMessage("只讨论，不改梗概。")
  })
  const open = async () => { const f = new BackendFacade(await BackendContainer.open({ applicationDataRoot: app, promptPackageRoot, model })); facades.add(f); return f }
  const importer = await open()
  await rpc(importer, target, "project.importZip", { ticket })
  await importer.close(); facades.delete(importer)
  const desktop = await open()
  await rpc(desktop, target, "project.open")
  const before = await readFile(join(target.workspaceRootRef, sent.session.synopsisPath))
  expect(nativeRows({ applicationDataRoot: app, projectId: h.projectId }, sent.session.sessionId)).toEqual(original)
  const continued = await chat({ ...target, facade: desktop }, next)
  expect(continued.session.sessionId).toBe(sent.session.sessionId); expect(restoredCalls).toBe(2)
  expect(await readFile(join(target.workspaceRootRef, path), "utf8")).toBe(body)
  expect(await readFile(join(target.workspaceRootRef, sent.session.synopsisPath))).toEqual(before)
})
