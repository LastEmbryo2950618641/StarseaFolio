import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
type Path = (string | number)[]
type Edit = { op: "set"; path: Path; value: unknown } | { op: "remove"; path: Path }
  | { op: "replace_text"; old: string; replacement: string }

export const phaseJsonEditTool = {
  type: "function",
  function: {
    name: "edit_phase_json",
    description: "Apply only the listed edits to the current temporary phase JSON file.",
    parameters: { type: "object", required: ["edits"], properties: { edits: { type: "array", items: {
      type: "object", required: ["op"], properties: {
        op: { enum: ["set", "remove", "replace_text"] },
        path: { type: "array", items: { anyOf: [{ type: "string" }, { type: "integer" }] } },
        value: {}, old: { type: "string" }, replacement: { type: "string" },
      },
    } } } },
  },
} as const

function readEdits(value: unknown): Edit[] {
  const edits = isContainer(value) ? (value as { edits?: unknown }).edits : undefined
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > 32) throw new Error("Expected 1–32 JSON edits")
  return edits.map((edit: unknown) => {
    if (!isContainer(edit)) throw new Error("Invalid JSON edit")
    const { op, path, value, old, replacement } = edit as Record<string, unknown>
    if (op === "replace_text" && typeof old === "string" && old.length > 0 && old.length <= 4096
      && typeof replacement === "string" && replacement.length <= 4096) return { op, old, replacement }
    if ((op === "remove" || (op === "set" && Object.hasOwn(edit, "value"))) && Array.isArray(path)
      && path.length > 0 && path.length <= 32 && path.every((key: unknown) => (
        typeof key === "string" ? key.length <= 256 && !["__proto__", "prototype", "constructor"].includes(key)
          : typeof key === "number" && Number.isSafeInteger(key) && key >= 0
      ))) return op === "remove" ? { op, path } : { op, path, value }
    throw new Error("Invalid JSON edit operation or path")
  })
}

export class PhaseJsonFile {
  private constructor(private readonly directory: string, private readonly file: string) {}

  static async create(): Promise<PhaseJsonFile> {
    const directory = await mkdtemp(join(tmpdir(), "worldseed-phase-json-"))
    return new PhaseJsonFile(directory, join(directory, "candidate.json"))
  }

  async save(raw: string): Promise<void> { await writeFile(this.file, raw, { encoding: "utf8", mode: 0o600 }) }
  read(): Promise<string> { return readFile(this.file, "utf8") }
  async close(): Promise<void> {
    try { await unlink(this.file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    await rmdir(this.directory)
  }

  async edit(args: string): Promise<string> {
    if (args.length > 16_384) throw new Error("JSON repair patch exceeds 16384 characters")
    const edits = readEdits(JSON.parse(args))
    let raw = await this.read()
    for (const edit of edits) {
      if (edit.op === "replace_text") {
        const start = raw.indexOf(edit.old)
        if (start < 0 || raw.indexOf(edit.old, start + 1) >= 0) throw new Error("replace_text.old must match exactly once")
        raw = raw.slice(0, start) + edit.replacement + raw.slice(start + edit.old.length)
        continue
      }
      const value: unknown = JSON.parse(raw)
      let parent = value
      for (const key of edit.path.slice(0, -1)) {
        if (!isContainer(parent) || !Object.hasOwn(parent, key)) throw new Error("JSON patch parent path does not exist")
        parent = (parent as Record<string | number, unknown>)[key]
      }
      const key = edit.path.at(-1)!
      if (!isContainer(parent)) throw new Error("JSON patch parent is not an object or array")
      if (Array.isArray(parent)) {
        if (typeof key !== "number" || key > parent.length || (edit.op === "remove" && key === parent.length)) throw new Error("Invalid JSON patch array index")
        if (edit.op === "remove") parent.splice(key, 1)
        else parent[key] = edit.value
      } else if (edit.op === "remove") {
        if (!Object.hasOwn(parent, key)) throw new Error("JSON patch field does not exist")
        delete (parent as Record<string | number, unknown>)[key]
      } else {
        Object.defineProperty(parent, key, { value: edit.value, enumerable: true, writable: true, configurable: true })
      }
      raw = JSON.stringify(value, null, 2)
    }
    // Apply the entire patch atomically with respect to validation: a bad edit never replaces the previous candidate.
    const parsed: unknown = JSON.parse(raw)
    if (!isContainer(parsed) || Array.isArray(parsed)) throw new Error("Patched phase result must be a JSON object")
    if (raw === await this.read()) throw new Error("JSON repair patch made no changes")
    await this.save(raw)
    return this.read()
  }
}

function isContainer(value: unknown): value is object { return typeof value === "object" && value !== null }

export function phaseJsonRepairExcerpt(raw: string, error: unknown): string {
  const issues = isContainer(error) && Array.isArray((error as { issues?: unknown }).issues)
    ? (error as { issues: { path: PropertyKey[]; message: string }[] }).issues : []
  try {
    const parsed: unknown = JSON.parse(raw)
    const paths = issues.slice(0, 12).map(({ path, message }) => {
      // Artifact validators report paths relative to artifact, while envelope validators report root paths.
      const first = path[0]
      const resolved = isContainer(parsed) && first !== undefined && !Object.hasOwn(parsed, first) && Object.hasOwn(parsed, "artifact")
        ? ["artifact", ...path] : path
      const parent = resolved.slice(0, -1).reduce<unknown>((value, key) => (
        isContainer(value) && Object.hasOwn(value, key) ? (value as Record<PropertyKey, unknown>)[key] : undefined
      ), parsed)
      return { path: resolved, message, parent: JSON.stringify(parent)?.slice(0, 550) }
    })
    const message = error instanceof Error ? error.message : String(error)
    const matchingRefs: { path: (string | number)[]; value: string }[] = []
    const visit = (value: unknown, path: (string | number)[]): void => {
      if (matchingRefs.length >= 16 || path.length > 32) return
      if (typeof value === "string" && value.length > 0 && value.length < 180 && message.includes(value)) matchingRefs.push({ path, value })
      else if (Array.isArray(value)) value.forEach((entry, index) => visit(entry, [...path, index]))
      else if (isContainer(value)) Object.entries(value).forEach(([key, entry]) => visit(entry, [...path, key]))
    }
    if (issues.length === 0) visit(parsed, [])
    return JSON.stringify({ paths, matchingRefs, candidatePreview: raw.length <= 3200 ? raw : undefined }).slice(0, 9500)
  } catch (syntax) {
    const message = syntax instanceof Error ? syntax.message : String(syntax)
    const position = Number(message.match(/position (\d+)/u)?.[1] ?? raw.length)
    return JSON.stringify({ position, length: raw.length, first: raw.slice(0, 450), nearError: raw.slice(Math.max(0, position - 950), position + 950), last: raw.slice(-450) })
  }
}
