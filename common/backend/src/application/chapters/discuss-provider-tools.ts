/** Provider-level function tools for discuss native tool calling. */
export const DISCUSS_PROVIDER_TOOL_NAMES = [
  "request_read",
  "graph_search",
  "character_update",
  "rename_chapter",
  "write_synopsis",
  "write_outline",
  "write_draft",
  "edit_draft",
  "composition_review",
  "read_file",
  "write_file",
  "edit_file",
  "chapter_workflow",
  "publish_draft",
  "restage_chapter",
  "bash",
  "todo_write",
  "memory_write",
  "load_skill",
  "conversation_archive",
  "original_work_search",
  "original_work_download",
  "goal_progress",
] as const

export type DiscussProviderToolName = (typeof DISCUSS_PROVIDER_TOOL_NAMES)[number]

const DISCUSS_PROVIDER_TOOL_NAME_SET = new Set<string>(DISCUSS_PROVIDER_TOOL_NAMES)

export function isDiscussProviderToolName(name: string): name is DiscussProviderToolName {
  return DISCUSS_PROVIDER_TOOL_NAME_SET.has(name)
}

const TOOL_SUMMARIES: Readonly<Record<DiscussProviderToolName, string>> = {
  request_read: "读取讨论所需资料；一次可提交多个读取请求",
  graph_search: "直接只读检索本书已入库世界图。至少提供 query（关键词）、exactKeys（精确名称）或 anchorIds（已知节点 ID）之一；未传 action 时直接查询。",
  character_update: "人物字段读取或更新",
  rename_chapter: "重命名当前焦点章标题（梗概/细纲/正文同步）",
  write_synopsis: "写入当前焦点章完整梗概，或 mode=patch 局部修订",
  write_outline: "写入当前焦点章完整细纲，或 mode=patch 局部修订",
  write_draft: "提交当前焦点章完整草稿；超长可用 mode=chunk 分块。是否保存以回执为准",
  edit_draft: "在已有草稿上做局部 search/replace 修订。普通创作可直接 invoke；baseDigest 用最新草稿摘要或本轮待修候选摘要",
  composition_review: "单独提交当前梗概、细纲和临时稿的双审结果。两项通过后自动保存草稿，退回时按问题修订复审",
  read_file: "读取目录中授权的章节材料或单书文件，返回正文与版本摘要",
  write_file: "写入授权的章节材料；create 在公布的单书目录新建，不覆盖；chunk 仅限草稿",
  edit_file: "用精确替换编辑目录中的文件，单书文件必须提交读取时的 baseDigest",
  chapter_workflow: "正文推演工具：读取、梗概/细纲/草稿与图治理",
  publish_draft: "请求作者确认将指定草稿版本审核并入库。",
  restage_chapter: "回退章节到指定阶段",
  bash: "工作区只读/受限 Bash",
  todo_write: "维护本轮 Todo 清单",
  memory_write: "写入 Agent 记忆索引或主题",
  load_skill: "按需加载平台 Skill",
  conversation_archive: "读取历史会话存档",
  original_work_search: "搜索原作资料或按平台和分类选择文风样本",
  original_work_download: "下载同人原作章节",
  goal_progress: "提交推演目标提案（新增目标或填写本章进展）；按项目设置自动采纳或待作者采纳，不改变确认权限",
}

const FLAT_TOOLS = new Set<DiscussProviderToolName>([
  "graph_search",
  "write_synopsis",
  "write_outline",
  "write_draft",
  "edit_draft",
  "read_file",
  "write_file",
  "edit_file",
])

const LEGACY_WRAPPED_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    arguments: { type: "string", description: "工具参数 JSON 字符串" },
  },
  required: ["action"],
  additionalProperties: false,
} as const

function planningWriteSchema(label: "梗概" | "细纲") {
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: ["describe", "invoke"] },
      mode: { type: "string", enum: ["full", "patch"], description: `full=整份${label}（默认）；patch=局部 ops` },
      markdown: { type: "string", description: `完整${label} Markdown（mode=full）` },
      ops: {
        type: "array",
        description: "mode=patch 时 1–20 对 oldText/newText",
        items: {
          type: "object",
          properties: {
            oldText: { type: "string" },
            newText: { type: "string" },
          },
          required: ["oldText", "newText"],
          additionalProperties: false,
        },
      },
      baseDigest: { type: "string", description: `可选；与当前${label} digest 对齐` },
    },
    required: ["action"],
    additionalProperties: false,
  } as const
}

const WRITE_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    mode: {
      type: "string",
      enum: ["full", "chunk"],
      description: "full=一次交齐；chunk=分块，仅宿主对草稿开放，按 chunkIndex 递增，最后一块 done=true",
    },
    body: { type: "string", description: "草稿正文（full 为全文；chunk 为本块文本）" },
    heading: { type: "string", description: "可选标题；仅 full 或 chunkIndex=0" },
    chunkIndex: { type: "integer", minimum: 0, description: "chunk 模式块序号，从 0 起" },
    done: { type: "boolean", description: "chunk 模式最后一块为 true" },
  },
  required: ["action"],
  additionalProperties: false,
} as const

const FILE_EDIT_OP_SCHEMA = {
  type: "object",
  properties: {
    oldText: { type: "string", minLength: 1 },
    newText: { type: "string" },
  },
  required: ["oldText", "newText"],
  additionalProperties: false,
} as const

const READ_FILE_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    path: { type: "string", minLength: 1 },
  },
  required: [],
  additionalProperties: false,
} as const

const WRITE_FILE_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    path: { type: "string", minLength: 1 },
    content: { type: "string" },
    mode: { type: "string", enum: ["full", "chunk", "create"], description: "create=在本轮目录公布的单书目录新建，不覆盖；chunk 仅限工作草稿" },
    chunkIndex: { type: "integer", minimum: 0 },
    done: { type: "boolean" },
  },
  required: [],
  additionalProperties: false,
} as const

const EDIT_FILE_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    path: { type: "string", minLength: 1 },
    ops: { type: "array", minItems: 1, maxItems: 20, items: FILE_EDIT_OP_SCHEMA },
    baseDigest: { type: "string", minLength: 1 },
  },
  required: [],
  additionalProperties: false,
} as const

const COMPOSITION_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    synopsisDigest: { type: "string", minLength: 1 },
    outlineDigest: { type: "string", minLength: 1 },
    draftSnapshotId: { type: "string", minLength: 1 },
    draftDigest: { type: "string", minLength: 1 },
    settingLogic: {
      type: "object", properties: {
        verdict: { type: "string", enum: ["pass", "revise"] },
        issues: { type: "array", items: { type: "string", minLength: 1 } },
      }, required: ["verdict", "issues"], additionalProperties: false,
    },
    deslop: {
      type: "object", properties: {
        verdict: { type: "string", enum: ["pass", "revise"] },
        issues: { type: "array", items: { type: "string", minLength: 1 } },
      }, required: ["verdict", "issues"], additionalProperties: false,
    },
    verdict: { type: "string", enum: ["pass", "revise"] },
  },
  required: ["action"],
  additionalProperties: false,
} as const

const EDIT_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["describe", "invoke"] },
    ops: {
      type: "array",
      minItems: 1, maxItems: 20,
      description: "同一稿合并提交 1–20 对唯一精确替换；字数不合格时仅提交针对候选稿的新补丁",
      items: {
        type: "object",
        properties: {
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["oldText", "newText"],
        additionalProperties: false,
      },
    },
    heading: { type: "string", description: "可选草稿标题" },
    baseDigest: { type: "string", description: "可选；与当前草稿 digest 对齐" },
  },
  required: ["action"],
  additionalProperties: false,
} as const

function schemaForTool(name: DiscussProviderToolName): Record<string, unknown> {
  if (name === "graph_search") {
    return {
      type: "object",
      properties: {
        action: { type: "string", enum: ["describe", "invoke"] },
        query: { type: "string", minLength: 1, maxLength: 500, description: "实体、关系或世界事实的关键词" },
        exactKeys: { type: "array", minItems: 1, maxItems: 12, items: { type: "string", minLength: 1, maxLength: 200 } },
        anchorIds: { type: "array", minItems: 1, maxItems: 12, items: { type: "string", minLength: 1, maxLength: 200 } },
        direction: { type: "string", enum: ["out", "in", "both"] },
        maxDepth: { type: "integer", minimum: 0, maximum: 3 },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: [],
      additionalProperties: false,
    }
  }
  if (name === "request_read") {
    return {
      type: "object",
      properties: {
        reads: {
          type: "array",
          items: {
            type: "object",
            properties: {
              reason: { type: "string" },
              expectedEvidence: { type: "string" },
              query: {
                type: "object",
                properties: {
                  exactKeys: { type: "array", items: { type: "string" } },
                  semanticTexts: { type: "array", items: { type: "string" } },
                  anchorIds: { type: "array", items: { type: "string" } },
                  directions: { type: "array", items: { type: "string", enum: ["out", "in", "both"] } },
                  maxCandidates: { type: "integer", minimum: 1 },
                  maxDepth: { type: "integer", minimum: 0 },
                  sourceKinds: {
                    type: "array",
                    items: {
                      type: "string",
                      enum: ["graph", "revision", "source", "rule", "reference", "web"],
                    },
                  },
                  conversationArchive: { type: "object", additionalProperties: true },
                  sourceIds: { type: "array", items: { type: "string" } },
                  sourceBoundary: { type: "string", enum: ["start", "end"] },
                  readMode: { type: "string", enum: ["read_full", "list", "grep"] },
                  grepContextLines: { type: "integer", minimum: 0, maximum: 20 },
                  grepMaxMatchesPerFile: { type: "integer", minimum: 1, maximum: 80 },
                  lineStart: { type: "integer", minimum: 1 },
                  lineEnd: { type: "integer", minimum: 1 },
                  purpose: { type: "string", enum: ["current", "as_of_chapter", "past_chapter_text"] },
                  asOfChapterSequence: { type: "integer", minimum: 1 },
                  entityHints: { type: "array", items: { type: "string" }, maxItems: 12 },
                  maxChars: { type: "integer", minimum: 1, maximum: 12000 },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
            required: ["reason", "expectedEvidence"],
          },
        },
      },
      required: ["reads"],
      additionalProperties: false,
    }
  }
  if (name === "write_synopsis" || name === "write_outline") {
    return planningWriteSchema(name === "write_synopsis" ? "梗概" : "细纲")
  }
  if (name === "write_draft") return { ...WRITE_DRAFT_SCHEMA }
  if (name === "edit_draft") return { ...EDIT_DRAFT_SCHEMA }
  if (name === "composition_review") return { ...COMPOSITION_REVIEW_SCHEMA }
  if (name === "read_file") return { ...READ_FILE_SCHEMA }
  if (name === "write_file") return { ...WRITE_FILE_SCHEMA }
  if (name === "edit_file") return { ...EDIT_FILE_SCHEMA }
  return { ...LEGACY_WRAPPED_SCHEMA }
}

export const DISCUSS_PROVIDER_TOOLS = Object.freeze(DISCUSS_PROVIDER_TOOL_NAMES.map((name) => ({
  type: "function" as const,
  function: {
    name,
    description: TOOL_SUMMARIES[name],
    parameters: schemaForTool(name),
  },
})))

export type ParsedDiscussNativeToolCall = Readonly<{
  action: "describe" | "invoke"
  /** Host toolRequest.arguments: JSON string of invoke params (no action wrapper). */
  arguments?: string
}>

/**
 * Normalize native tool-call JSON into host toolRequest shape.
 * Accepts flat write_* / edit_draft fields or legacy `{ action, arguments }` wrapping.
 */
export function parseDiscussNativeToolCall(
  toolName: string,
  rawArguments: string,
): ParsedDiscussNativeToolCall {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new SyntaxError(`工具调用 arguments JSON 无法解析: ${message}`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("工具调用 arguments 必须是 JSON 对象")
  }
  const record = parsed as Record<string, unknown>
  const action = record.action === "describe" || record.action === "invoke"
    ? record.action
    : "invoke"

  if (typeof record.arguments === "string") {
    if (action === "describe" && record.arguments.trim().length > 0) {
      throw new Error("describe 工具请求不应带 arguments")
    }
    if (action === "invoke" && record.arguments.trim().length > 0) {
      try {
        JSON.parse(record.arguments)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new SyntaxError(`嵌套 arguments JSON 无法解析: ${message}`)
      }
      return { action, arguments: record.arguments }
    }
    return { action }
  }

  if (FLAT_TOOLS.has(toolName as DiscussProviderToolName) || hasFlatWriteFields(record)) {
    const { action: _drop, ...rest } = record
    const keys = Object.keys(rest)
    if (action === "describe") {
      if (keys.length > 0) throw new Error("describe 工具请求不应带参数字段")
      return { action }
    }
    if (keys.length === 0) return { action }
    return { action, arguments: JSON.stringify(rest) }
  }

  if (action === "describe") return { action }
  if (keysBesidesAction(record).length === 0) return { action }
  // Legacy-shaped but flat extras on non-write tools: pack remaining fields.
  const { action: _a, ...rest } = record
  return { action, arguments: JSON.stringify(rest) }
}

function hasFlatWriteFields(record: Record<string, unknown>): boolean {
  return record.markdown !== undefined
    || record.body !== undefined
    || record.path !== undefined
    || record.content !== undefined
    || record.ops !== undefined
    || record.chunkIndex !== undefined
    || record.done !== undefined
}

function keysBesidesAction(record: Record<string, unknown>): string[] {
  return Object.keys(record).filter((key) => key !== "action")
}
