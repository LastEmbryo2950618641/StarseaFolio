import { describe, expect, it } from "vitest"

import {
  DISCUSS_PROVIDER_TOOL_NAMES,
  DISCUSS_PROVIDER_TOOLS,
  parseDiscussNativeToolCall,
} from "../src/application/chapters/discuss-provider-tools.js"

describe("discuss provider tools", () => {
  it("exposes every discuss tool with a valid provider schema", () => {
    expect(DISCUSS_PROVIDER_TOOLS).toHaveLength(DISCUSS_PROVIDER_TOOL_NAMES.length)
    for (const tool of DISCUSS_PROVIDER_TOOLS) {
      expect(tool.type).toBe("function")
      const parameters = tool.function.parameters as {
        required: readonly string[]
        properties: Record<string, unknown>
      }
      if (tool.function.name === "request_read") {
        expect(parameters.required).toContain("reads")
      } else if (["read_file", "write_file", "edit_file"].includes(tool.function.name)) {
        expect(parameters.properties.path).toEqual(expect.objectContaining({ type: "string" }))
        expect(parameters.required ?? []).not.toContain("action")
      } else if (tool.function.name === "graph_search") {
        expect(parameters.required).not.toContain("action")
        expect(parameters.properties).toMatchObject({
          query: { maxLength: 500 }, exactKeys: { minItems: 1, maxItems: 12 }, anchorIds: { minItems: 1, maxItems: 12 },
          maxDepth: { minimum: 0, maximum: 3 }, limit: { minimum: 1, maximum: 20 },
        })
      } else {
        expect(parameters.required).toContain("action")
      }
    }
  })

  it("flattens write_* / edit_draft schemas without nested arguments string", () => {
    for (const name of ["write_synopsis", "write_outline", "write_draft", "edit_draft"] as const) {
      const tool = DISCUSS_PROVIDER_TOOLS.find((item) => item.function.name === name)
      expect(tool).toBeDefined()
      const properties = (tool!.function.parameters as { properties: Record<string, unknown> }).properties
      expect(properties.arguments).toBeUndefined()
      expect(properties.action).toBeDefined()
    }
    const synopsis = DISCUSS_PROVIDER_TOOLS.find((item) => item.function.name === "write_synopsis")!
    expect(synopsis.function.parameters).toMatchObject({
      required: ["action"],
      properties: {
        mode: { enum: ["full", "patch"] },
        markdown: { type: "string" },
        ops: { type: "array", items: { required: ["oldText", "newText"] } },
        baseDigest: { type: "string" },
      },
    })
    const compositionReview = DISCUSS_PROVIDER_TOOLS.find((item) => item.function.name === "composition_review")!
    expect(compositionReview.function.parameters).toMatchObject({ required: ["action"], properties: { draftSnapshotId: { type: "string" } } })
    expect((compositionReview.function.parameters as { properties: Record<string, unknown> }).properties.draftVersionId).toBeUndefined()
    expect((compositionReview.function.parameters as { anyOf?: unknown }).anyOf).toBeUndefined()
    const draft = DISCUSS_PROVIDER_TOOLS.find((item) => item.function.name === "write_draft")!
    const draftProps = (draft.function.parameters as { properties: Record<string, unknown> }).properties
    expect(draftProps.body).toBeDefined()
    expect(draftProps.mode).toBeDefined()
    expect(draftProps.chunkIndex).toBeDefined()
    expect(draftProps.done).toBeDefined()
  })
})

describe("parseDiscussNativeToolCall", () => {
  it("packs graph lookup arguments without a describe round", () => {
    const args = { exactKeys: ["柳渡旧站"], anchorIds: ["node-1"], direction: "out", maxDepth: 2, limit: 6 }
    expect(parseDiscussNativeToolCall("graph_search", JSON.stringify(args))).toEqual({ action: "invoke", arguments: JSON.stringify(args) })
    expect(() => parseDiscussNativeToolCall("graph_search", JSON.stringify({ action: "describe", ...args }))).toThrow()
  })
  it.each([
    ["read_file", { path: "工作草稿/第1章.md" }],
    ["write_file", { path: "工作草稿/第1章.md", content: "雨停了。" }],
    ["edit_file", { path: "工作草稿/第1章.md", ops: [{ oldText: "雨停了。", newText: "雨还在下。" }] }],
  ])("accepts path-based %s without a separate describe call", (name, args) => {
    expect(parseDiscussNativeToolCall(name, JSON.stringify(args))).toEqual({
      action: "invoke",
      arguments: JSON.stringify(args),
    })
  })

  it("accepts flat write_draft fields", () => {
    expect(parseDiscussNativeToolCall("write_draft", JSON.stringify({
      action: "invoke",
      body: "正文段落",
      heading: "开端",
    }))).toEqual({
      action: "invoke",
      arguments: JSON.stringify({ body: "正文段落", heading: "开端" }),
    })
  })

  it("accepts flat write_synopsis patch fields", () => {
    const args = { mode: "patch", ops: [{ oldText: "旧段落", newText: "新段落" }], baseDigest: "synopsis-digest" }
    expect(parseDiscussNativeToolCall("write_synopsis", JSON.stringify({ action: "invoke", ...args }))).toEqual({
      action: "invoke",
      arguments: JSON.stringify(args),
    })
  })

  it("accepts legacy nested arguments string", () => {
    const nested = JSON.stringify({ body: "旧路径正文" })
    expect(parseDiscussNativeToolCall("write_draft", JSON.stringify({
      action: "invoke",
      arguments: nested,
    }))).toEqual({
      action: "invoke",
      arguments: nested,
    })
  })

  it("throws SyntaxError on unterminated tool JSON", () => {
    expect(() => parseDiscussNativeToolCall("write_draft", '{"action":"invoke","body":"未闭合'))
      .toThrow(SyntaxError)
  })

  it("packs flat chunk fields for host toolRequest", () => {
    expect(parseDiscussNativeToolCall("write_draft", JSON.stringify({
      action: "invoke",
      mode: "chunk",
      chunkIndex: 0,
      done: false,
      body: "第一块",
    }))).toEqual({
      action: "invoke",
      arguments: JSON.stringify({
        mode: "chunk",
        chunkIndex: 0,
        done: false,
        body: "第一块",
      }),
    })
  })
})
