import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { BookExportProgressDialog } from "../src/features/projects/BookExportProgressDialog.js"
import { ProjectLauncher } from "../src/features/projects/ProjectLauncher.js"
import { WorkNamePromptDialog } from "../src/features/projects/WorkNamePromptDialog.js"
import { exportBookZip, exportLightBookZip, restoreBookZip } from "../src/api/client.js"
import { isUnderWorkDirectories } from "../src/features/projects/book-path.js"
import { defaultBookCoverSrc } from "../src/features/projects/default-book-cover.js"
import { RemoveWorkDirectoryDialog } from "../src/features/settings/RemoveWorkDirectoryDialog.js"
import { WorkDirectorySettingsPanel } from "../src/features/settings/WorkDirectorySettingsPanel.js"
import {
  ModelConfigurationDialog,
  catalogSignature,
  hasValidBaseUrl,
  isOfficialDeepSeekEndpoint,
  normalizeProfile,
  type ModelProfile,
} from "../src/features/settings/ModelConfigurationDialog.js"
import {
  API_PROTOCOL_OPTIONS,
  createProfileFromPreset,
  MODEL_PROVIDER_PRESETS,
} from "../src/features/settings/model-provider-presets.js"

function completeProfile(partial: Partial<ModelProfile> & Pick<ModelProfile, "id" | "name" | "baseUrl" | "model" | "credentialRef">): ModelProfile {
  return {
    apiKey: "",
    hasApiKey: false,
    apiProtocol: "openai_chat_completions",
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 65_536,
    thinkingModeEnabled: true,
    reasoningEffort: "high",
    jsonModeEnabled: false,
    disableResponseStorage: true,
    serviceTier: "auto",
    ...partial,
  }
}

describe("ProjectLauncher", () => {
  it("renders book library grid with add card", () => {
    const html = renderToStaticMarkup(React.createElement(ProjectLauncher, { onOpen: vi.fn() }))

    expect(html).toContain("我的书籍")
    expect(html).toContain("launcher-book-grid")
    expect(html).toContain("添加书籍")
    expect(html).toContain("launcher-create-project")
    expect(html).not.toContain("在工作目录下新建")
    expect(html).not.toContain("打开其他目录中的书籍")
    expect(html).not.toContain("建立一个新世界")
    expect(html).not.toContain("创建并进入")
    expect(html).not.toContain("项目名称")
  })

  it("keeps restored books on the cold-start shelf across Windows path spellings, without matching sibling libraries", () => {
    const registered = "C:\\Users\\Writer\\books\\gentle-garden"
    expect(isUnderWorkDirectories(registered, ["c:/Users/Writer/books/"])).toBe(true)
    expect(isUnderWorkDirectories("C:/Users/Writer/books/gentle-garden", ["C:\\Users\\Writer\\books"])).toBe(true)
    expect(isUnderWorkDirectories("\\\\SERVER\\share\\books\\gentle-garden", ["//server/share/books/"])).toBe(true)
    expect(isUnderWorkDirectories("C:/Users/Writer/books-old/gentle-garden", ["C:\\Users\\Writer\\books"])).toBe(false)
    expect(isUnderWorkDirectories("D:/Users/Writer/books/gentle-garden", ["C:/Users/Writer/books"])).toBe(false)
    expect(isUnderWorkDirectories("/data/books/gentle-garden", ["/data/books/"])).toBe(true)
    expect(isUnderWorkDirectories("/data/Books/gentle-garden", ["/data/books"])).toBe(false)
  })

  it("restores the selected archive without first creating a blank book; cancellation does nothing", async () => {
    const zip = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce("upload")
    const book = { projectId: "book", displayName: "离线记录", workspaceRootRef: "/books/restored" }
    const invoke = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === "project.importZip") return { ok: true, data: book }
      if (request.method === "project.exportZip") return { ok: true, data: { ticket: "download" } }
      if (request.method === "project.exportLightZip") return { ok: true, data: { ticket: "light-download" } }
      if (request.method === "project.exportProgress") return { ok: true, data: { active: true, percent: 42, phase: "compressing", label: "正在压缩打包…" } }
      throw new Error(`unexpected method: ${request.method}`)
    })
    const save = vi.fn().mockResolvedValue("saved")
    vi.stubGlobal("window", { worldseed: { invoke, pickBookZip: zip, saveBookZip: save, getBookCover: async () => undefined } })
    try {
      const dialog = renderToStaticMarkup(React.createElement(WorkNamePromptDialog, { folderLabel: "restored", onCancel: vi.fn(), onConfirm: vi.fn(), onRestoreZip: vi.fn() }))
      expect(dialog).toContain("从 ZIP 恢复 / 导入书籍")
      expect(await restoreBookZip(book.workspaceRootRef)).toBeUndefined()
      expect(invoke).not.toHaveBeenCalled()
      expect(await restoreBookZip(book.workspaceRootRef)).toEqual(book)
      const progress: number[] = []
      expect(await exportBookZip(book, event => { progress.push(event.percent) })).toBe("saved")
      expect(await exportLightBookZip(book, event => { progress.push(event.percent) })).toBe("saved")
      const methods = invoke.mock.calls.map(([request]) => request.method)
      expect(methods).toContain("project.exportProgress")
      expect(methods.filter(m => m === "project.exportZip")).toHaveLength(1)
      expect(methods.filter(m => m === "project.exportLightZip")).toHaveLength(1)
      expect(progress).toContain(42)
      expect(progress.filter(p => p === 100)).toHaveLength(2)
      expect(save).toHaveBeenCalledWith("download", "离线记录.zip")
      expect(save).toHaveBeenCalledWith("light-download", "离线记录-轻量.zip")
      expect(invoke.mock.calls.find(([request]) => request.method === "project.exportLightZip")![0].payload).toMatchObject({ displayName: "离线记录" })
    } finally { vi.unstubAllGlobals() }
  })

  it("shows real export progress and a completed state at 100%", () => {
    const running = renderToStaticMarkup(React.createElement(BookExportProgressDialog, {
      state: { displayName: "离线记录", light: false, percent: 42, label: "正在压缩打包…" },
    }))
    expect(running).toContain("正在打包书籍")
    expect(running).toContain("42%")
    expect(running).toContain('aria-valuenow="42"')
    expect(running).toContain("width:42%")
    const done = renderToStaticMarkup(React.createElement(BookExportProgressDialog, {
      state: { displayName: "离线记录", light: true, percent: 100, label: "打包完成，正在保存文件…" },
    }))
    expect(done).toContain("打包完成")
    expect(done).toContain("100%")
    expect(done).toContain("轻量包")
    expect(done).toContain('aria-valuenow="100"')
  })

  it("generates a deterministic non-placeholder cover for a book without a custom image", () => {
    const first = defaultBookCoverSrc("万炉纪")
    const second = defaultBookCoverSrc("万炉纪")

    expect(first).toBe(second)
    expect(first).toMatch(/^data:image\/svg\+xml;charset=utf-8,/u)
    const svg = decodeURIComponent(first)
    expect(svg).toContain("万炉纪")
    expect(svg).toContain("StarseaFolio")
    expect(svg).toMatch(/#(?:f3c744|ffd34f|ffb83f|ffbd45)/iu)
    expect(svg).not.toMatch(/linearGradient|pattern|<circle/iu)
    expect(defaultBookCoverSrc("另一部作品")).not.toBe(first)
  })
})

describe("Work directory settings", () => {
  it("renders remove dialog with both removal options visible", () => {
    const html = renderToStaticMarkup(React.createElement(RemoveWorkDirectoryDialog, {
      directoryPath: "C:\\Users\\Example\\.worldseed",
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    }))

    expect(html).toContain("remove-work-directory-dialog")
    expect(html).toContain("不包括数据")
    expect(html).toContain("包括数据(高危)")
  })

  it("renders work directory settings panel without bridge", () => {
    const html = renderToStaticMarkup(React.createElement(WorkDirectorySettingsPanel))
    expect(html).toContain("工作目录")
    expect(html).toContain("添加目录")
    expect(html).toContain("C:\\Users\\Example\\.worldseed")
  })
})

describe("ModelConfigurationDialog", () => {
  const profiles: readonly ModelProfile[] = [
    completeProfile({
      id: "deepseek-chat",
      name: "DeepSeek Chat",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      credentialRef: "model-profile:deepseek-chat",
    }),
    completeProfile({
      id: "deepseek-reasoner",
      name: "DeepSeek Reasoner",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-reasoner",
      credentialRef: "model-profile:deepseek-reasoner",
    }),
  ]

  it("renders the model list with add-entry for provider sheet", () => {
    const html = renderToStaticMarkup(React.createElement(ModelConfigurationDialog, {
      profiles,
      activeProfileId: "deepseek-chat",
      onClose: vi.fn(),
      onSave: vi.fn(),
    }))

    expect(html).toContain("模型配置")
    expect(html).toContain("model-configuration-list")
    expect(html).toContain("添加配置")
    expect(html).toContain("选择厂商或自定义服务")
    expect(html).toContain("DeepSeek Chat")
    expect(html).toContain("DeepSeek Reasoner")
    expect(html).toContain("model-add-profile")
  })

  it("renders an editable model selector and accepts a configured 3M context window", () => {
    const profile = {
      ...createProfileFromPreset("custom"),
      baseUrl: "https://example.test/v1",
      model: "manual-model-id",
      contextWindowTokens: 3_000_000,
      hasApiKey: true,
    }
    const html = renderToStaticMarkup(React.createElement(ModelConfigurationDialog, {
      profiles: [profile],
      activeProfileId: profile.id,
      onClose: vi.fn(),
      onSave: vi.fn(),
    }))

    const modelInput = html.match(/<input[^>]+placeholder="手动输入模型名称"[^>]*>/u)?.[0]
    expect(modelInput).toContain('value="manual-model-id"')
    expect(html).toMatch(/<button[^>]+aria-label="选择模型"[^>]+aria-haspopup="dialog"[^>]+disabled=""/u)
    expect(html).toContain('aria-label="重新获取模型列表"')
    expect(html).not.toContain("<datalist")
    const contextInput = html.match(/<input[^>]+type="number"[^>]*>/u)?.[0]
    expect(contextInput).toContain('value="3000000"')
    expect(contextInput).not.toContain("max=")
  })

  it("exposes OpenAI/Anthropic families and vendor presets with differentiated defaults", () => {
    expect(API_PROTOCOL_OPTIONS.map((item) => item.value)).toEqual([
      "openai_chat_completions",
      "openai_responses",
      "anthropic_messages",
    ])
    expect(MODEL_PROVIDER_PRESETS.map((item) => item.id)).toEqual([
      "deepseek",
      "zhipu",
      "openai",
      "anthropic",
      "gemini",
      "custom",
    ])
    expect(createProfileFromPreset("deepseek")).toMatchObject({
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      apiProtocol: "openai_chat_completions",
      thinkingModeEnabled: true,
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("zhipu")).toMatchObject({
      name: "智谱",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiProtocol: "openai_chat_completions",
      thinkingModeEnabled: false,
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("anthropic")).toMatchObject({
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com",
      apiProtocol: "anthropic_messages",
      jsonModeEnabled: true,
    })
    expect(createProfileFromPreset("custom")).toMatchObject({
      name: "自定义服务",
      apiProtocol: "openai_chat_completions",
      jsonModeEnabled: true,
      thinkingModeEnabled: false,
    })
  })

  it("normalizes profile data and validates DeepSeek endpoints", () => {
    expect(normalizeProfile(completeProfile({
      id: "profile",
      name: "  主账号  ",
      baseUrl: " https://api.deepseek.com ",
      model: " deepseek-chat ",
      credentialRef: "model-profile:profile",
      apiKey: " secret ",
      hasApiKey: true,
    }))).toMatchObject({
      name: "主账号",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "secret",
    })

    expect(isOfficialDeepSeekEndpoint("https://api.deepseek.com/v1")).toBe(true)
    expect(isOfficialDeepSeekEndpoint("https://example.com")).toBe(false)
    expect(hasValidBaseUrl("https://api.deepseek.com")).toBe(true)
    expect(hasValidBaseUrl("http://api.deepseek.com")).toBe(false)
    expect(catalogSignature(profiles[0]!)).toBe("openai_chat_completions\u0000https://api.deepseek.com\u0000model-profile:deepseek-chat")
  })
})
