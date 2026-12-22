import { randomUUID } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import type { VisibleModelContextMessage } from "@starseafolio/contracts"
import { listPlatformSkills, synopsisDiscussArtifactSchema } from "@starseafolio/prompt-contracts"
import {
  executeSynopsisTool,
  hasVisibleToolDescription,
  isSynopsisToolAvailable,
  synopsisToolCatalog,
  type SynopsisToolContext,
  type SynopsisToolRequest,
  type SynopsisWorkflowToolCallbacks,
} from "../src/application/chapters/synopsis-workflow-tools.js"

const draft = { revisionTaskId: "revision-a", chapterId: "chapter-a", draftVersionId: "draft-a", draftLabel: "v1", heading: "Chapter 7", body: "Draft text" }
const context: SynopsisToolContext = {
  projectId: randomUUID(), workspaceRootRef: "workspace", sessionId: randomUUID(), chapterSequence: 7,
  model: { execute: vi.fn() }, maxModelCalls: 5, deadlineMs: 3000,
}

function message(result: Record<string, unknown>, role: "system" | "assistant" = "system"): VisibleModelContextMessage {
  return { messageId: randomUUID(), sequence: 1, role, kind: "phase_instruction", content: JSON.stringify(result) }
}

function setup() {
  const callbacks = {
    updateCharacter: vi.fn(async () => ({ relativePath: "设定集/人物/示例.json", content: "{}" })),
    renameChapter: vi.fn(async (input) => ({
      chapterSequence: input.chapterSequence,
      title: input.title,
      previousTitle: "旧标题",
      synopsisPath: `章节正文/第一卷 示例/第七章 ${input.title} [剧情梗概].md`,
      notices: [`已将本章规划文件重命名为「${input.title}」。`],
    })),
    writeSynopsis: vi.fn(async (input) => {
      const markdown = input.markdown ?? "# 梗概\n\n新句"
      return { markdown, charCount: markdown.replace(/\s+/gu, "").length }
    }),
    writeOutline: vi.fn(async (input) => (
      input.mode === "patch"
        ? { mode: "patch" as const, ops: input.ops ?? [], ...(input.baseDigest === undefined ? {} : { baseDigest: input.baseDigest }) }
        : { mode: "full" as const, markdown: input.markdown ?? "", charCount: (input.markdown ?? "").replace(/\s+/gu, "").length }
    )),
    writeDraft: vi.fn(async (input) => {
      if (input.mode === "chunk" && input.done !== true) {
        const index = input.chunkIndex ?? 0
        return {
          notices: [`已接收草稿分块 ${String(index)}`],
          chunk: {
            index,
            nextIndex: index + 1,
            receivedChars: input.body.replace(/\s+/gu, "").length,
            done: false as const,
          },
        }
      }
      return {
        ...draft,
        body: input.body,
        heading: input.heading ?? draft.heading,
        chapterSequence: input.chapterSequence,
        notices: ["已追加草稿版本。"],
        ...(input.mode === "chunk"
          ? {
              chunk: {
                index: input.chunkIndex ?? 0,
                nextIndex: (input.chunkIndex ?? 0) + 1,
                receivedChars: input.body.replace(/\s+/gu, "").length,
                done: true as const,
              },
            }
          : {}),
      }
    }),
    editDraft: vi.fn(async (input) => ({
      ...draft,
      body: "Edited draft text",
      chapterSequence: input.chapterSequence,
      appliedCount: input.ops.length,
      notices: [`已在现有草稿上应用 ${String(input.ops.length)} 处修订。`],
    })),
    executeWorkflowTool: vi.fn(async () => draft),
    publishDraft: vi.fn(async () => ({ ...draft, status: "graph_sync_pending" })),
    restageChapter: vi.fn(async () => ({
      chapterSequence: 7,
      targetStage: "synopsis" as const,
      reason: "rewrite",
      synopsisConfirmedCleared: true,
      focusKind: "plot_synopsis" as const,
      clearedOutlinePath: "章节正文/第一卷 示例/第七章 标题 [剧情细纲].md",
      archivedBodyPath: "章节正文/第一卷 示例/第七章 标题.md",
      retiredBodyPath: "章节正文/第一卷 示例/第七章 标题 [已回退].md",
    })),
    runBash: vi.fn(async () => ({
      cwd: "workspace",
      command: "echo ok",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "ok\n",
      stderr: "",
      truncated: false,
    })),
    writeTodos: vi.fn(async (input) => ({
      todos: input.todos,
      merge: input.merge === true,
    })),
    writeMemory: vi.fn(async (input) => ({
      relativePath: input.target === "index"
        ? "世界推演规则/Agent记忆/MEMORY.md"
        : `世界推演规则/Agent记忆/${input.filename ?? "topic.md"}`,
      target: input.target,
      truncated: false,
      byteLength: input.markdown.length,
    })),
    writeGoalProgress: vi.fn(async (input) => ({
      created: input.proposals.length,
      approved: input.proposals.length,
      pending: 0,
      failed: 0,
    })),
    loadSkill: vi.fn(async (input) => ({
      skillId: input.skillId,
      name: input.skillId,
      includeReferences: input.includeReferences === true,
      text: `【skill:${input.skillId}】demo`,
      digest: "skill-digest",
    })),
    compositionReview: vi.fn(async (input) => ({
      status: input.verdict === "pass" ? "review_recorded" as const : "review_rejected" as const,
      verdict: input.verdict,
      message: "review receipt",
    })),
    searchOriginalWork: vi.fn(async (input) => ({ title: input.title, output: "候选作品 https://example.com/book" })),
    downloadOriginalWork: vi.fn(async (input) => ({ title: input.title, output: "已导入", importedFiles: ["参考文件/原作资料/book/README.md"] })),
  } satisfies SynopsisWorkflowToolCallbacks
  const visibleMessages: VisibleModelContextMessage[] = []
  const listDrafts = vi.fn(async () => [draft])
  const execute = (request: SynopsisToolRequest, override: Partial<SynopsisToolContext> = {}) => executeSynopsisTool({
    request, context: { ...context, ...override }, callbacks, visibleMessages, listDrafts,
  })
  const describeTool = async (name: SynopsisToolRequest["name"]) => {
    const result = await execute({ name, action: "describe" })
    visibleMessages.push(message(result))
    return result
  }
  return { callbacks, visibleMessages, listDrafts, execute, describeTool }
}

describe("synopsis workflow progressive disclosure", () => {
  it("executes a bounded graph read directly without asking for write permission", async () => {
    const searchGraph = vi.fn(async () => ({ resultCount: 0, truncated: false, results: [] }))
    const authorizeInvoke = vi.fn(async () => false)
    const callbacks = { searchGraph } satisfies SynopsisWorkflowToolCallbacks
    const execute = (args: object) => executeSynopsisTool({
      request: { name: "graph_search", action: "invoke", arguments: JSON.stringify(args) },
      context, callbacks, visibleMessages: [], listDrafts: async () => [], authorizeInvoke, allowPublish: false,
    })
    expect(synopsisToolCatalog(callbacks, undefined, true)).toContain('"name":"graph_search"')
    expect(await execute({ exactKeys: [" 柳渡 ", "柳渡"] })).toMatchObject({ status: "graph_search_completed", result: { results: [] } })
    expect(searchGraph).toHaveBeenCalledWith({ ...context, exactKeys: ["柳渡"], direction: "both", maxDepth: 1, limit: 8 })
    for (const invalid of [{}, { query: " " }, { query: "长".repeat(501) }, { exactKeys: [] },
      { anchorIds: Array(13).fill("a") }, { anchorIds: ["a".repeat(201)] }, { query: "柳渡", limit: 21 },
      { anchorIds: ["a"], maxDepth: 4 }, { anchorIds: ["a"], direction: "invalid" }, { query: "柳渡", projectId: randomUUID() }]) {
      expect(await execute(invalid)).toMatchObject({ status: "error" })
    }
    expect(searchGraph).toHaveBeenCalledTimes(1)
    expect(authorizeInvoke).not.toHaveBeenCalled()
  })
  it("advertises only tool definitions and scenarios, with no invocation parameters", () => {
    const { callbacks } = setup()
    const catalog = synopsisToolCatalog(callbacks)
    expect(catalog).toContain("chapter_workflow")
    expect(catalog).toContain("publish_draft")
    expect(catalog).toContain("restage_chapter")
    expect(catalog).toContain("bash")
    expect(catalog).toContain("todo_write")
    expect(catalog).toContain("memory_write")
    expect(catalog).toContain("goal_progress")
    expect(catalog).toContain("推演目标进展")
    expect(catalog).toContain("load_skill")
    expect(catalog).toContain("rename_chapter")
    expect(catalog).not.toContain("update_work_metadata")
    expect(catalog).toContain("edit_draft")
    expect(catalog).toContain("write_synopsis")
    expect(catalog).toContain("write_outline")
    expect(catalog).toContain("write_draft")
    expect(catalog).toContain("写入梗概")
    expect(catalog).toContain("写入细纲")
    expect(catalog).toContain("写入草稿")
    expect(catalog).toContain("正文推演工具")
    expect(catalog).toContain("图治理工具")
    expect(catalog).toContain("工作区 Bash")
    expect(catalog).toContain("Todo 清单")
    expect(catalog).toContain("Agent 记忆")
    expect(catalog).toContain("加载 Skill")
    expect(catalog).toContain("章节改名")
    expect(catalog).not.toContain("作品元数据")
    expect(catalog).toContain("草稿局部修订")
    expect(catalog).toContain("original_work_search")
    expect(catalog).toContain("original_work_download")
    expect(catalog).not.toContain("original_work_crawl")
    expect(catalog).not.toContain("userInput")
    expect(catalog).not.toContain("revisionTaskId")
    expect(catalog).not.toContain("writingGuide")
    expect(JSON.parse(synopsisToolCatalog({})).tools).toEqual([])
  })

  it("keeps Todo optional in native catalog and description, without weakening the legacy guide", async () => {
    const { callbacks } = setup()
    const nativeCatalog = synopsisToolCatalog(callbacks, undefined, true)
    expect(nativeCatalog).toContain("按需使用")
    expect(nativeCatalog).not.toContain("用户每条可执行指令开始时必须先调用")
    expect(synopsisToolCatalog(callbacks)).toContain("用户每条可执行指令开始时必须先调用")
    const describe = (nativeAuthorTurn: boolean) => executeSynopsisTool({
      request: { name: "todo_write", action: "describe" }, context, callbacks, visibleMessages: [],
      listDrafts: async () => [], nativeAuthorTurn,
    })
    expect(await describe(true)).toMatchObject({ writingGuide: expect.stringContaining("按需") })
    expect(await describe(false)).toMatchObject({ writingGuide: expect.stringContaining("可执行任务必须先写再动手") })
  })

  it("describes and invokes write_synopsis / write_outline / write_draft", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("write_synopsis")
    expect(await execute({
      name: "write_synopsis",
      action: "invoke",
      arguments: JSON.stringify({ markdown: "# 梗概\r\n\r\n内容\r\n" }),
    })).toMatchObject({ status: "synopsis_written", result: { markdown: "# 梗概\n\n内容\n" } })
    expect(callbacks.writeSynopsis).toHaveBeenCalledWith({
      ...context,
      mode: "full",
      markdown: "# 梗概\n\n内容\n",
    })

    await describeTool("write_outline")
    expect(await execute({
      name: "write_outline",
      action: "invoke",
      arguments: JSON.stringify({ markdown: "# 细纲\n\n场1" }),
    })).toMatchObject({ status: "outline_written", result: { mode: "full" } })
    expect(await execute({
      name: "write_outline",
      action: "invoke",
      arguments: JSON.stringify({ mode: "patch", ops: [{ oldText: "旧", newText: "新" }] }),
    })).toMatchObject({ status: "outline_written", result: { mode: "patch" } })

    await describeTool("write_draft")
    expect(await execute({
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ body: "正文段落", heading: "雨夜" }),
    })).toMatchObject({ status: "draft_written", result: { body: "正文段落", heading: "雨夜" } })

    expect(await execute({
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ mode: "chunk", chunkIndex: 0, done: false, body: "第一块正文" }),
    })).toMatchObject({
      status: "draft_chunk_accepted",
      result: { chunk: { index: 0, done: false } },
    })
    expect(await execute({
      name: "write_draft",
      action: "invoke",
      arguments: JSON.stringify({ mode: "chunk", chunkIndex: 1, done: true, body: "第二块正文" }),
    })).toMatchObject({
      status: "draft_written",
      result: { body: "第二块正文", chunk: { done: true } },
    })
  })

  it.each([{}, { baseDigest: "current-digest" }])("forwards exact synopsis patch arguments after describe: %o", async (optional) => {
    const { execute, callbacks, describeTool } = setup()
    const args = { mode: "patch", ops: [{ oldText: " 旧句\n", newText: "" }], ...optional }
    const request = { name: "write_synopsis", action: "invoke", arguments: JSON.stringify(args) } as const
    expect(await execute(request)).toMatchObject({ code: "describe_required" })
    expect(await describeTool("write_synopsis")).toMatchObject({
      parameters: {
        mode: expect.stringContaining("patch"),
        markdown: expect.stringContaining("full"),
        ops: expect.stringContaining("oldText"),
        baseDigest: expect.stringContaining("digest"),
      },
      writingGuide: expect.stringContaining("局部修订已有梗概"),
    })
    expect(await execute(request)).toMatchObject({ status: "synopsis_written", result: { markdown: "# 梗概\n\n新句" } })
    expect(callbacks.writeSynopsis).toHaveBeenCalledExactlyOnceWith({ ...context, ...args })
  })

  it.each([
    { mode: "other", markdown: "梗概" },
    { mode: "patch", ops: [] },
    { mode: "patch", ops: [{ oldText: "", newText: "新句" }] },
    { mode: "patch", ops: [{ oldText: "旧句" }] },
    { mode: "patch", ops: [{ oldText: "旧句", newText: "新句" }], baseDigest: " " },
    { mode: "patch", ops: [{ oldText: "旧句", newText: "新句" }], chapterSequence: 8 },
  ])("rejects invalid synopsis writes before calling the callback: %o", async (args) => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("write_synopsis")
    expect(await execute({
      name: "write_synopsis", action: "invoke", arguments: JSON.stringify(args),
    })).toMatchObject({ status: "error", code: "tool_failed" })
    expect(callbacks.writeSynopsis).not.toHaveBeenCalled()
  })

  it("describes and invokes edit_draft", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("edit_draft")
    expect(await execute({
      name: "edit_draft",
      action: "invoke",
      arguments: JSON.stringify({ ops: [{ oldText: "旧句", newText: "新句" }] }),
    })).toMatchObject({
      status: "draft_edited",
      result: { appliedCount: 1, body: "Edited draft text" },
    })
    expect(callbacks.editDraft).toHaveBeenCalledWith({
      ...context,
      ops: [{ oldText: "旧句", newText: "新句" }],
    })
  })

  it("rejects edit_draft without ops", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("edit_draft")
    expect(await execute({
      name: "edit_draft",
      action: "invoke",
      arguments: JSON.stringify({ ops: [] }),
    })).toMatchObject({ status: "error", message: expect.stringContaining("ops") })
    expect(callbacks.editDraft).not.toHaveBeenCalled()
  })

  it("describes and invokes rename_chapter", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("rename_chapter")
    expect(await execute({
      name: "rename_chapter",
      action: "invoke",
      arguments: JSON.stringify({ title: "新章名" }),
    })).toMatchObject({
      status: "chapter_renamed",
      result: { title: "新章名", previousTitle: "旧标题" },
    })
    expect(callbacks.renameChapter).toHaveBeenCalledWith({ ...context, title: "新章名" })
  })

  it("requires a described structured composition review and rejects inconsistent verdicts", async () => {
    const { execute, callbacks, describeTool } = setup()
    const description = await describeTool("composition_review")
    expect(description).toMatchObject({ status: "described", parameters: {
      synopsisDigest: expect.any(String), outlineDigest: expect.any(String), draftSnapshotId: expect.any(String),
    } })
    const valid = {
      synopsisDigest: "synopsis-digest", outlineDigest: "outline-digest", draftSnapshotId: "temporary-draft", draftDigest: "draft-digest",
      settingLogic: { verdict: "pass", issues: [] }, deslop: { verdict: "pass", issues: [] }, verdict: "pass",
    }
    expect(await execute({ name: "composition_review", action: "invoke", arguments: JSON.stringify(valid) }))
      .toMatchObject({ status: "review_recorded", verdict: "pass" })
    expect(callbacks.compositionReview).toHaveBeenCalledWith({ ...context, ...valid })
    expect(await execute({ name: "composition_review", action: "invoke", arguments: JSON.stringify({
      ...valid, settingLogic: { verdict: "revise", issues: ["线索与设定冲突"] }, verdict: "pass",
    }) })).toMatchObject({ status: "error" })
    expect(await execute({ name: "composition_review", action: "invoke", arguments: JSON.stringify({
      ...valid, deslop: { verdict: "pass", issues: ["cannot pass with issue"] },
    }) })).toMatchObject({ status: "error" })
    expect(callbacks.compositionReview).toHaveBeenCalledOnce()
  })

  it("requires a described composition review before invoking it", async () => {
    const { execute, callbacks } = setup()
    expect(await execute({ name: "composition_review", action: "invoke", arguments: JSON.stringify({}) }))
      .toMatchObject({ status: "error" })
    expect(callbacks.compositionReview).not.toHaveBeenCalled()
  })

  it("describes and invokes load_skill", async () => {
    const { execute, callbacks, describeTool } = setup()
    const description = await describeTool("load_skill")
    const skillIds = ["user-to-synopsis", "synopsis-to-outline", "outline-to-draft", "setting-logic-review", "draft-style-review"]
    expect(description).toMatchObject({ status: "described", parameters: { skillId: "string (required；使用技能目录中的 id)" } })
    const catalog = listPlatformSkills().map(({ id, name, summary }) => ({ id, name, summary }))
    expect(catalog.map(({ id }) => id)).toEqual(skillIds)
    expect(description.skills).toEqual(catalog)
    expect(callbacks.loadSkill).not.toHaveBeenCalled()
    for (const skillId of skillIds) {
      expect(await execute({
        name: "load_skill",
        action: "invoke",
        arguments: JSON.stringify({ skillId, includeReferences: false }),
      })).toMatchObject({
        status: "skill_loaded",
        protocol: "synopsis-skills-v1",
        skillId,
        result: { skillId, text: `【skill:${skillId}】demo` },
      })
      expect(callbacks.loadSkill).toHaveBeenLastCalledWith({ ...context, skillId, includeReferences: false })
    }
    expect(await execute({
      name: "load_skill", action: "invoke", arguments: JSON.stringify({ skillId: "ingestion-settings-extraction" }),
    })).toMatchObject({ status: "error", code: "skill_not_available" })
    expect(callbacks.loadSkill).toHaveBeenCalledTimes(skillIds.length)
  })

  it("searches and imports inferred original-work references through progressive tools", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("original_work_search")
    expect(await execute({
      name: "original_work_search", action: "invoke", arguments: JSON.stringify({ title: "原作标题" }),
    })).toMatchObject({ status: "reference_candidates_found", result: { title: "原作标题" } })
    await describeTool("original_work_download")
    expect(await execute({
      name: "original_work_download", action: "invoke",
      arguments: JSON.stringify({ title: "原作标题", bookId: "wenku8-1", chapterLimit: 1, startChapter: 2 }),
    })).toMatchObject({ status: "reference_imported", result: { importedFiles: ["参考文件/原作资料/book/README.md"] } })
    expect(callbacks.searchOriginalWork).toHaveBeenCalledOnce()
    expect(callbacks.downloadOriginalWork).toHaveBeenCalledOnce()
    expect(callbacks.downloadOriginalWork).toHaveBeenCalledWith({ ...context, title: "原作标题", bookId: "wenku8-1", chapterLimit: 1, startChapter: 2 })
  })

  it.each([
    { url: "https://example.com/unverified-book" },
    { startChapter: 0 },
    { startChapter: 1.5 },
  ])("rejects obsolete URLs and invalid chapter ranges before executing a download: %o", async (extra) => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("original_work_download")
    expect(await execute({
      name: "original_work_download", action: "invoke",
      arguments: JSON.stringify({ title: "原作标题", bookId: "wenku8-1", chapterLimit: 1, ...extra }),
    })).toMatchObject({ status: "error", code: "tool_failed" })
    expect(callbacks.downloadOriginalWork).not.toHaveBeenCalled()
  })

  it("passes sample filters without a fake title and reports host refusal at the search step", async () => {
    const { execute, callbacks, describeTool } = setup()
    expect(JSON.stringify(await describeTool("original_work_search"))).toContain("platform")
    vi.mocked(callbacks.searchOriginalWork!).mockRejectedValueOnce(new Error("书库请求失败：不允许访问此主机地址"))
    expect(await execute({ name: "original_work_search", action: "invoke", arguments: JSON.stringify({ platform: "刺猬猫" }) }))
      .toMatchObject({ status: "error", code: "reference_access_denied", message: expect.stringContaining("未开始下载") })
    expect(callbacks.searchOriginalWork).toHaveBeenCalledWith({ ...context, title: "", platform: "刺猬猫" })
    expect(callbacks.downloadOriginalWork).not.toHaveBeenCalled()
  })

  it("defaults original-work lookup to canon unless the user names a derivative work", async () => {
    const { execute, describeTool } = setup()
    const result = await describeTool("original_work_search")
    expect(JSON.stringify(result)).toContain("默认搜索用户提到作品的原作/正史资料")
    expect(JSON.stringify(result)).toContain("不得为了调用抓取工具而改抓同名网文")
  })

  it("rejects original-work downloads without an explicit import limit", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("original_work_download")
    expect(await execute({
      name: "original_work_download", action: "invoke",
      arguments: JSON.stringify({ title: "原作标题", bookId: "wenku8-1" }),
    })).toMatchObject({ status: "error", message: expect.stringContaining("必须限定导入范围") })
    expect(callbacks.downloadOriginalWork).not.toHaveBeenCalled()
  })

  it("returns a recoverable rejection for an unverified candidate so the agent searches again", async () => {
    const { execute, callbacks, describeTool, visibleMessages } = setup()
    vi.mocked(callbacks.downloadOriginalWork!).mockRejectedValueOnce(new Error("该候选没有可核对的作品简介；请先通过网络搜索补查作品介绍"))
    await describeTool("original_work_download")
    const result = await execute({ name: "original_work_download", action: "invoke",
      arguments: JSON.stringify({ title: "Fate/stay night", bookId: "wenku8-1", chapterLimit: 1 }) })
    expect(result).toMatchObject({ status: "reference_candidate_rejected", code: "candidate_not_verified" })
    expect(visibleMessages).not.toContainEqual(expect.objectContaining({ content: expect.stringContaining("archive_unavailable") }))
  })

  it("describes and invokes memory_write", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("memory_write")
    expect(await execute({
      name: "memory_write",
      action: "invoke",
      arguments: JSON.stringify({
        target: "index",
        markdown: "# Agent 记忆索引\n\n- 偏好短句\n",
      }),
    })).toMatchObject({
      status: "memory_written",
      result: {
        relativePath: "世界推演规则/Agent记忆/MEMORY.md",
        target: "index",
      },
    })
    expect(callbacks.writeMemory).toHaveBeenCalledWith({
      ...context,
      target: "index",
      markdown: "# Agent 记忆索引\n\n- 偏好短句\n",
    })
    expect(await execute({
      name: "memory_write",
      action: "invoke",
      arguments: JSON.stringify({
        target: "topic",
        filename: "preferences.md",
        markdown: "# 偏好\n\n短句。\n",
      }),
    })).toMatchObject({
      status: "memory_written",
      result: {
        relativePath: "世界推演规则/Agent记忆/preferences.md",
        target: "topic",
      },
    })
  })

  it("opens goal_progress only when the host supplies the goal callback", () => {
    const { callbacks } = setup()
    expect(isSynopsisToolAvailable("goal_progress", callbacks)).toBe(true)
    expect(isSynopsisToolAvailable("goal_progress", {})).toBe(false)
  })

  it("describes and invokes goal_progress with validated proposals", async () => {
    const { execute, callbacks, describeTool } = setup()
    const described = await describeTool("goal_progress")
    expect(described.status).toBe("described")
    const goalId = randomUUID()
    const proposals = [{
      payload: { kind: "set_chapter_progress", goalId, chapterSequence: 7, summary: "本章埋下信件伏笔" },
      reason: "本章焦点",
    }]
    expect(await execute({
      name: "goal_progress",
      action: "invoke",
      arguments: JSON.stringify({ proposals }),
    })).toMatchObject({ status: "goal_progress_submitted", result: { created: 1, approved: 1 } })
    expect(callbacks.writeGoalProgress).toHaveBeenCalledWith({ ...context, proposals })
  })

  it("rejects malformed goal_progress proposals before calling the callback", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("goal_progress")
    const result = await execute({
      name: "goal_progress",
      action: "invoke",
      arguments: JSON.stringify({
        proposals: [{ payload: { kind: "set_chapter_progress", goalId: "not-a-uuid", chapterSequence: 7, summary: "x" } }],
      }),
    })
    expect(result.status).toBe("error")
    expect(callbacks.writeGoalProgress).not.toHaveBeenCalled()
  })

  it("invokes todo_write without a prior describe", async () => {
    const { execute, callbacks } = setup()
    const todos = [{ id: "1", content: "读设定", status: "in_progress" as const }]
    expect(await execute({
      name: "todo_write",
      action: "invoke",
      arguments: JSON.stringify({ todos, merge: false }),
    })).toMatchObject({ status: "todos_updated", result: { todos, merge: false } })
    expect(callbacks.writeTodos).toHaveBeenCalledWith({ ...context, todos, merge: false })
  })

  it("returns a todo_write argument error instead of blocking on describe", async () => {
    const { execute, callbacks } = setup()
    expect(await execute({
      name: "todo_write",
      action: "invoke",
      arguments: JSON.stringify({ todos: [] }),
    })).toMatchObject({ status: "error", message: "todos 必须为非空数组" })
    expect(callbacks.writeTodos).not.toHaveBeenCalled()
  })

  it("describes and invokes todo_write", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("todo_write")
    const todos = [{ id: "1", content: "读设定", status: "in_progress" as const }]
    expect(await execute({
      name: "todo_write",
      action: "invoke",
      arguments: JSON.stringify({ todos, merge: false }),
    })).toMatchObject({
      status: "todos_updated",
      result: { todos, merge: false },
    })
    expect(callbacks.writeTodos).toHaveBeenCalledWith({
      ...context,
      todos,
      merge: false,
    })
  })

  it("describes and invokes bash inside the workspace", async () => {
    const { execute, callbacks, describeTool } = setup()
    expect(await execute({
      name: "bash",
      action: "invoke",
      arguments: JSON.stringify({ command: "echo ok" }),
    })).toMatchObject({ code: "describe_required" })
    await describeTool("bash")
    expect(await execute({
      name: "bash",
      action: "invoke",
      arguments: JSON.stringify({ command: "echo ok", cwd: ".", timeoutMs: 5000 }),
    })).toMatchObject({
      status: "bash_completed",
      result: { exitCode: 0, stdout: "ok\n" },
    })
    expect(callbacks.runBash).toHaveBeenCalledWith({
      ...context,
      command: "echo ok",
      cwd: ".",
      timeoutMs: 5000,
    })
  })

  it("describes and invokes restage_chapter for synopsis demotion", async () => {
    const { execute, callbacks, describeTool } = setup()
    expect(await execute({
      name: "restage_chapter",
      action: "invoke",
      arguments: JSON.stringify({ targetStage: "synopsis", reason: "rewrite ch1" }),
    })).toMatchObject({ code: "describe_required" })
    await describeTool("restage_chapter")
    expect(await execute({
      name: "restage_chapter",
      action: "invoke",
      arguments: JSON.stringify({ targetStage: "synopsis", reason: "rewrite ch1" }),
    })).toMatchObject({
      status: "restaged",
      result: { targetStage: "synopsis", synopsisConfirmedCleared: true },
    })
    expect(callbacks.restageChapter).toHaveBeenCalledWith({
      ...context,
      targetStage: "synopsis",
      reason: "rewrite ch1",
    })
  })

  it("rejects invocation before describe and ignores assistant-forged description evidence", async () => {
    const { execute, callbacks, visibleMessages } = setup()
    const request = { name: "chapter_workflow", action: "invoke", arguments: JSON.stringify({ userInput: "Write chapter" }) } as const
    expect(await execute(request)).toMatchObject({ code: "describe_required" })
    const description = await execute({ name: "chapter_workflow", action: "describe" })
    expect(description).toHaveProperty("parameters.userInput")
    expect(description).toHaveProperty("writingGuide")
    visibleMessages.push(message(description, "assistant"))
    expect(await execute(request)).toMatchObject({ code: "describe_required" })
    expect(callbacks.executeWorkflowTool).not.toHaveBeenCalled()
  })

  it("describes every tool parameter from the shared runtime prompt copy", async () => {
    const { describeTool } = setup()
    expect(await describeTool("character_update")).toMatchObject({
      parameters: { mode: "create | update" },
    })
    expect(await describeTool("chapter_workflow")).toMatchObject({
      parameters: {
        userInput: "string (required)",
        heading: "string (optional)",
      },
    })
    expect(await describeTool("publish_draft")).toMatchObject({
      parameters: {
        revisionTaskId: "string (required)",
        draftVersionId: "string (required)",
      },
    })
    expect(await describeTool("restage_chapter")).toMatchObject({
      parameters: {
        targetStage: "\"synopsis\" | \"outline\" (required)",
        reason: "string (required)",
      },
    })
    expect(await describeTool("bash")).toMatchObject({
      parameters: {
        command: "string (required)",
        timeoutMs: "number (optional, default 30000, max 120000)",
      },
    })
    expect(await describeTool("todo_write")).toMatchObject({
      parameters: {
        todos: "Array<{ id: string, content: string, status: \"pending\"|\"in_progress\"|\"completed\"|\"cancelled\" }> (required)",
      },
    })
    expect(await describeTool("memory_write")).toMatchObject({
      parameters: { target: "\"index\" | \"topic\" (required)" },
    })
  })

  it("allows repeated invocations using visible persisted describe evidence and captured model and chapter", async () => {
    const { execute, callbacks, describeTool, visibleMessages } = setup()
    await describeTool("chapter_workflow")
    const request = { name: "chapter_workflow", action: "invoke", arguments: JSON.stringify({ userInput: "Write chapter", heading: "Test" }) } as const
    expect(await execute(request)).toMatchObject({ status: "draft_created", result: draft })
    expect(await execute(request)).toMatchObject({ status: "draft_created" })
    expect(callbacks.executeWorkflowTool).toHaveBeenCalledTimes(2)
    expect(callbacks.executeWorkflowTool).toHaveBeenLastCalledWith({ ...context, userInput: "Write chapter", heading: "Test" })
    // A new call has no in-memory permission state; persisted system evidence suffices.
    expect(hasVisibleToolDescription(JSON.parse(JSON.stringify(visibleMessages)), "chapter_workflow")).toBe(true)
    visibleMessages.splice(0)
    expect(await execute(request)).toMatchObject({ code: "describe_required" })
    expect(callbacks.executeWorkflowTool).toHaveBeenCalledTimes(2)
  })

  it("passes chapterSequences for multi-chapter draft invokes", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("chapter_workflow")
    callbacks.executeWorkflowTool.mockResolvedValueOnce({
      ...draft,
      drafts: [
        { ...draft, chapterSequence: 1 },
        { ...draft, revisionTaskId: "r2", draftVersionId: "d2", chapterSequence: 2 },
      ],
    })
    expect(await execute({
      name: "chapter_workflow",
      action: "invoke",
      arguments: JSON.stringify({ userInput: "Write volume drafts", chapterSequences: [1, 2] }),
    })).toMatchObject({ status: "drafts_created", chapterCount: 2 })
    expect(callbacks.executeWorkflowTool).toHaveBeenCalledWith({
      ...context,
      userInput: "Write volume drafts",
      chapterSequences: [1, 2],
    })
  })

  it("omits chapter_workflow from catalog and returns clear error when callback is disabled", async () => {
    const callbacks: SynopsisWorkflowToolCallbacks = {
      publishDraft: vi.fn(),
      restageChapter: vi.fn(),
      runBash: vi.fn(),
      writeTodos: vi.fn(),
    }
    const catalog = JSON.parse(synopsisToolCatalog(callbacks)) as { tools: readonly { name: string }[] }
    expect(catalog.tools.some((tool) => tool.name === "chapter_workflow")).toBe(false)
    const result = await executeSynopsisTool({
      request: { name: "chapter_workflow", action: "describe" },
      context,
      callbacks,
      visibleMessages: [],
      listDrafts: async () => [],
    })
    expect(result).toMatchObject({
      code: "tool_unavailable",
      message: expect.stringContaining("正文推演工具未启用"),
    })
  })

  it.each(["{", "[]", "null", '{"userInput":""}', '{"userInput":"write","chapterSequence":8}', '{"userInput":"write","model":{}}'])("rejects malformed or undisclosed arguments: %s", async (args) => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("chapter_workflow")
    expect(await execute({ name: "chapter_workflow", action: "invoke", arguments: args })).toMatchObject({ code: "tool_failed" })
    expect(callbacks.executeWorkflowTool).not.toHaveBeenCalled()
  })

  it("requires a separate publish description and validates the exact revision/version pair", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("chapter_workflow")
    const request = { name: "publish_draft", action: "invoke", arguments: JSON.stringify({ revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId }) } as const
    expect(await execute(request)).toMatchObject({ code: "describe_required" })
    expect(await describeTool("publish_draft")).toMatchObject({ drafts: [draft] })
    expect(await execute({ ...request, arguments: JSON.stringify({ revisionTaskId: "other-revision", draftVersionId: draft.draftVersionId }) })).toMatchObject({ code: "draft_not_in_focus" })
    expect(await execute({ ...request, arguments: JSON.stringify({ revisionTaskId: draft.revisionTaskId, draftVersionId: "other-draft" }) })).toMatchObject({ code: "draft_not_in_focus" })
    expect(callbacks.publishDraft).not.toHaveBeenCalled()
    expect(await execute(request)).toMatchObject({ status: "publication_submitted", result: { status: "graph_sync_pending" } })
    expect(callbacks.publishDraft).toHaveBeenCalledWith({ ...context, revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId })
  })

  it("requires a fresh publish decision when the draft changes while the card is open", async () => {
    const { callbacks, visibleMessages, listDrafts, describeTool } = setup()
    await describeTool("publish_draft")
    const confirmPublish = vi.fn(async () => {
      listDrafts.mockResolvedValue([{ ...draft, draftVersionId: "draft-b", draftLabel: "v2" }])
      return { kind: "option", optionIndex: 0 } as const
    })
    const result = await executeSynopsisTool({
      request: { name: "publish_draft", action: "invoke", arguments: JSON.stringify({ revisionTaskId: draft.revisionTaskId, draftVersionId: draft.draftVersionId }) },
      context, callbacks, visibleMessages, listDrafts, confirmPublish,
    })
    expect(confirmPublish).toHaveBeenCalledExactlyOnceWith(draft)
    expect(result).toMatchObject({ status: "error", code: "draft_not_in_focus", confirmation: { draft, answer: { kind: "option", optionIndex: 0 } } })
    expect(callbacks.publishDraft).not.toHaveBeenCalled()
  })

  it("returns callback failures for agent correction without creating success evidence", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("chapter_workflow")
    callbacks.executeWorkflowTool.mockRejectedValueOnce(new Error("Draft pipeline failed"))
    expect(await execute({ name: "chapter_workflow", action: "invoke", arguments: '{"userInput":"write"}' })).toMatchObject({ status: "error", message: "Draft pipeline failed" })
  })

  it("propagates cancellation instead of converting it to a recoverable tool error", async () => {
    const { execute, callbacks, describeTool } = setup()
    await describeTool("chapter_workflow")
    const cancellation = new AbortController()
    callbacks.executeWorkflowTool.mockImplementationOnce(async () => {
      cancellation.abort(new Error("Cancelled"))
      throw new Error("Pipeline interrupted")
    })
    await expect(execute({ name: "chapter_workflow", action: "invoke", arguments: '{"userInput":"write"}' }, { signal: cancellation.signal })).rejects.toThrow("Cancelled")
  })

  it("keeps the phase schema opaque and disallows tool requests mixed with writes or choices", () => {
    const artifact = { assistantMessage: "Working", finalSelfReview: "OK", toolRequest: { name: "chapter_workflow", action: "invoke", arguments: "opaque JSON parsed after describe" } }
    expect(synopsisDiscussArtifactSchema.safeParse(artifact).success).toBe(true)
    expect(synopsisDiscussArtifactSchema.safeParse({ ...artifact, synopsisBody: "overwrite" }).success).toBe(false)
    expect(synopsisDiscussArtifactSchema.safeParse({ ...artifact, chapterDraftProposal: { heading: "Test", body: "Draft" } }).success).toBe(false)
    expect(synopsisDiscussArtifactSchema.safeParse({ ...artifact, choices: [] }).success).toBe(false)
    expect(synopsisDiscussArtifactSchema.safeParse({ ...artifact, toolRequest: { ...artifact.toolRequest, arguments: { userInput: "write" } } }).success).toBe(false)
  })
})
