export function normalizeChapterHeading(value: string): string {
  const normalized = value.trim()
  if (normalized.length === 0) throw new Error("Chapter heading cannot be empty")
  if (normalized.includes("\n") || normalized.includes("\r")) {
    throw new Error("Chapter heading must be a single line")
  }
  if (/^#+(?:\s|$)/u.test(normalized)) {
    throw new Error("Chapter heading must be plain text without Markdown markers")
  }
  return normalized
}

export function assembleChapterDocument(heading: string, body: string): string {
  const title = `# ${normalizeChapterHeading(heading)}`
  return body.length === 0 ? title : `${title}\n\n${body}`
}

/** Remove only a recognized first-line H1 and its one Markdown separator, never body whitespace. */
export function unwrapChapterDocument(content: string, headings: readonly string[]): string | undefined {
  const header = /^\uFEFF?#[ \t]+([^\r\n]*)(?:\r\n|\n|\r|$)/u.exec(content)
  if (header === null || !headings.includes(header[1]!.trimEnd())) return undefined
  return content.slice(header[0].length).replace(/^(?:\r\n|\n|\r)/u, "")
}

export function readChapterBody(heading: string, content: string): string {
  return unwrapChapterDocument(content, [normalizeChapterHeading(heading)]) ?? content
}

export function countDraftBodyCharacters(body: string): number {
  return body.replace(/\s+/gu, "").length
}

export function formatChapterSequenceLabel(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence <= 0) {
    throw new Error("Chapter sequence must be a positive integer")
  }
  return `第${formatChineseNumeral(sequence)}章`
}

function formatChineseNumeral(value: number): string {
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"]
  if (value <= 10) return ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"][value] ?? String(value)
  if (value < 20) return `十${digits[value % 10] ?? ""}`.replace(/十$/u, "十")
  if (value < 100) {
    const tens = Math.floor(value / 10)
    const ones = value % 10
    const tensPart = tens === 1 ? "十" : `${digits[tens] ?? String(tens)}十`
    return ones === 0 ? tensPart : `${tensPart}${digits[ones] ?? String(ones)}`
  }
  if (value < 1000) {
    const hundreds = Math.floor(value / 100)
    const remainder = value % 100
    const hundredsPart = `${digits[hundreds] ?? String(hundreds)}百`
    if (remainder === 0) return hundredsPart
    if (remainder < 10) return `${hundredsPart}零${formatChineseNumeral(remainder)}`
    return `${hundredsPart}${formatChineseNumeral(remainder)}`
  }
  return String(value)
}

export function parseChapterSequenceFromLabel(label: string): number | undefined {
  const trimmed = label.trim()
  const match = trimmed.match(/^第(\d+)章/u) ?? trimmed.match(/^第([零一二三四五六七八九十百]+)章/u)
  if (match === null) return undefined
  const token = match[1]
  if (token === undefined) return undefined
  if (/^\d+$/u.test(token)) return Number(token)
  return parseChineseChapterNumeral(token)
}

function parseChineseChapterNumeral(value: string): number | undefined {
  if (value.length === 0) return undefined
  const digits: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  }
  if (value === "十") return 10
  if (value.startsWith("十")) {
    const rest = value.slice(1)
    if (rest.length === 0) return 10
    return digits[rest] === undefined ? undefined : 10 + digits[rest]
  }
  if (value.endsWith("十") && value.length === 2) {
    const tens = digits[value[0] ?? ""]
    return tens === undefined ? undefined : tens * 10
  }
  if (value.includes("十")) {
    const parts = value.split("十")
    const tensPart = parts[0] ?? ""
    const onesPart = parts[1] ?? ""
    const tens = tensPart.length === 0 ? 1 : digits[tensPart]
    if (tens === undefined) return undefined
    if (onesPart.length === 0) return tens * 10
    const ones = digits[onesPart]
    return ones === undefined ? undefined : tens * 10 + ones
  }
  return digits[value]
}
