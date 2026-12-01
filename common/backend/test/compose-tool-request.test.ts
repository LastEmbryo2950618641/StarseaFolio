import { describe, expect, it } from "vitest"

import { parseComposeToolRequest } from "../src/application/chapters/compose-tool-request.js"

describe("compose tool request protocol", () => {
  it("parses a key-value invoke request and removes the block", () => {
    const parsed = parseComposeToolRequest([
      "先登记任务。",
      "<tool-request>",
      "name: todo_write",
      "action: invoke",
      'arguments: {"merge":false,"todos":[]}',
      "</tool-request>",
    ].join("\n"))
    expect(parsed.text).toBe("先登记任务。")
    expect(parsed.toolRequest).toEqual({
      name: "todo_write",
      action: "invoke",
      arguments: '{"merge":false,"todos":[]}',
    })
  })

  it("accepts the JSON body form and the aliases models emit", () => {
    const parsed = parseComposeToolRequest('<compose-tool-request>\n{"name":"todo_write","action":"describe"}\n</compose-tool-request>')
    expect(parsed.text).toBe("")
    expect(parsed.toolRequest).toEqual({ name: "todo_write", action: "describe" })
    expect(parseComposeToolRequest("<toolRequest>\nname: chapter_workflow\naction: describe\n</toolRequest>").toolRequest)
      .toMatchObject({ name: "chapter_workflow", action: "describe" })
  })

  it("accepts XML-attribute style fields with quotes and blank lines", () => {
    const args = { markdown: '# 梗概\n正文含有"引号"。' }
    const parsed = parseComposeToolRequest([
      "<tool-request>",
      'name="write_synopsis"',
      "",
      'action="invoke"',
      `arguments=${JSON.stringify(JSON.stringify(args))}`,
      "</tool-request>",
    ].join("\n"))
    expect(parsed.toolRequest).toEqual({
      name: "write_synopsis",
      action: "invoke",
      arguments: JSON.stringify(args),
    })
  })

  it("accepts unquoted equals-style fields", () => {
    const parsed = parseComposeToolRequest(
      "<tool-request>\nname=todo_write\naction=describe\n</tool-request>",
    )
    expect(parsed.toolRequest).toEqual({ name: "todo_write", action: "describe" })
  })

  it("rejects unknown tools, bad actions and mixed compose writes", () => {
    expect(() => parseComposeToolRequest("<tool-request>\nname: nope\naction: describe\n</tool-request>"))
      .toThrow(/工具名/u)
    expect(() => parseComposeToolRequest("<tool-request>\nname: todo_write\naction: run\n</tool-request>"))
      .toThrow(/action/u)
    expect(() => parseComposeToolRequest("<tool-request>\nname: todo_write\naction: invoke\narguments: nope\n</tool-request>"))
      .toThrow(/arguments/u)
  })

  it("points a text-wrapped read to its native channel without treating invented tags as tools", () => {
    expect(() => parseComposeToolRequest('<tool-request>\nname: request_read\naction: invoke\narguments: {"reads":[]}\n</tool-request>'))
      .toThrow(/request_read.*原生函数调用/u)
    const text = '<request_read>普通文本</request_read>'
    expect(parseComposeToolRequest(text)).toEqual({ text })
  })

  it("accepts rename_chapter, update_work_metadata, write_* and edit_draft", () => {
    expect(parseComposeToolRequest([
      "<tool-request>",
      "name: rename_chapter",
      "action: invoke",
      'arguments: {"title":"新章名"}',
      "</tool-request>",
    ].join("\n")).toolRequest).toEqual({
      name: "rename_chapter",
      action: "invoke",
      arguments: '{"title":"新章名"}',
    })
    expect(parseComposeToolRequest(
      '<tool-request>\nname: update_work_metadata\naction: describe\n</tool-request>',
    ).toolRequest).toEqual({ name: "update_work_metadata", action: "describe" })
    expect(parseComposeToolRequest([
      "<tool-request>",
      "name: write_synopsis",
      "action: invoke",
      'arguments: {"markdown":"# 梗概\\n内容"}',
      "</tool-request>",
    ].join("\n")).toolRequest).toMatchObject({ name: "write_synopsis", action: "invoke" })
    expect(parseComposeToolRequest([
      "<tool-request>",
      "name: write_outline",
      "action: invoke",
      'arguments: {"markdown":"# 细纲\\n内容"}',
      "</tool-request>",
    ].join("\n")).toolRequest).toMatchObject({ name: "write_outline", action: "invoke" })
    expect(parseComposeToolRequest([
      "<tool-request>",
      "name: write_draft",
      "action: invoke",
      'arguments: {"body":"正文","heading":"标题"}',
      "</tool-request>",
    ].join("\n")).toolRequest).toMatchObject({ name: "write_draft", action: "invoke" })
    expect(parseComposeToolRequest([
      "<tool-request>",
      "name: edit_draft",
      "action: invoke",
      'arguments: {"ops":[{"oldText":"a","newText":"b"}]}',
      "</tool-request>",
    ].join("\n")).toolRequest).toMatchObject({ name: "edit_draft", action: "invoke" })
  })
})
