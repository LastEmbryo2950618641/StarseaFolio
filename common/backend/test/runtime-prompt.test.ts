import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

import { renderRuntimePrompt, setPromptOverrideResolver } from "../src/core/runtime-prompt.js"

it("uses the edited Markdown on the next render and substitutes request values only once", () => {
  const root = mkdtempSync(join(tmpdir(), "worldseed-runtime-prompt-"))
  const directory = join(root, "resources/v1/runtime")
  const file = join(directory, "example.md")
  try {
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, "# Test\r\n\r\n## draft\r\n\r\nFirst {{value}}\r\n\r\n## other\r\n\r\nIgnored\r\n")
    expect(renderRuntimePrompt("example", "draft", { value: "{{authorText}}" }, root)).toBe("First {{authorText}}")

    writeFileSync(file, "# Test\n\n## draft\n\nUpdated instruction {{value}}\n")
    expect(renderRuntimePrompt("example", "draft", { value: 7 }, root)).toBe("Updated instruction 7")
    expect(() => renderRuntimePrompt("example", "other", {}, root)).toThrow("Missing runtime prompt section")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("can supply a new section in a bundled prompt while preserving older custom sections", () => {
  const root = mkdtempSync(join(tmpdir(), "worldseed-runtime-prompt-override-"))
  const file = join(root, "discuss-tools.md")
  try {
    writeFileSync(file, "# Custom\n\n## describe-required\n\ncustom guide\n")
    setPromptOverrideResolver({ runtimePath: () => file, resourcePath: () => undefined })
    expect(renderRuntimePrompt("discuss-tools", "describe-required", {}, undefined, true)).toBe("custom guide")
    expect(renderRuntimePrompt("discuss-tools", "edit-file-guide", {}, undefined, true)).toContain("baseDigest")
    expect(() => renderRuntimePrompt("discuss-tools", "edit-file-guide")).toThrow("Missing runtime prompt section")
  } finally {
    setPromptOverrideResolver(undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
