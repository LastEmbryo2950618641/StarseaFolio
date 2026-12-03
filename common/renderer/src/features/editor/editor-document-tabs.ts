export const MAX_OPEN_EDITOR_DOCUMENTS = 10

export type EditorDocument = Readonly<{
  path: string
  content?: string
  savedContent?: string
}>

export function openEditorDocument(
  documents: readonly EditorDocument[],
  path: string,
): Readonly<{ accepted: boolean; documents: readonly EditorDocument[] }> {
  if (documents.some((document) => document.path === path)) return { accepted: true, documents }
  if (documents.length >= MAX_OPEN_EDITOR_DOCUMENTS) return { accepted: false, documents }
  return { accepted: true, documents: [...documents, { path }] }
}

export function updateEditorDocument(
  documents: readonly EditorDocument[],
  path: string,
  changes: Partial<Pick<EditorDocument, "content" | "savedContent">>,
): readonly EditorDocument[] {
  return documents.map((document) => document.path === path ? { ...document, ...changes } : document)
}

export function saveEditorDocument(
  documents: readonly EditorDocument[],
  path: string,
  savedContent: string,
): readonly EditorDocument[] {
  return updateEditorDocument(documents, path, { savedContent })
}

export type EditorTabCloseScope = "all" | "right" | "left"

export function editorTabCloseTargets(
  documents: readonly Pick<EditorDocument, "path">[],
  anchorPath: string,
  scope: EditorTabCloseScope,
): string[] {
  const index = documents.findIndex((document) => document.path === anchorPath)
  if (index < 0) return []
  if (scope === "right") return documents.slice(index + 1).map(({ path }) => path)
  if (scope === "left") return documents.slice(0, index).map(({ path }) => path)
  return documents.map(({ path }) => path)
}

export function closeEditorDocuments(
  documents: readonly EditorDocument[],
  paths: ReadonlySet<string>,
  activePath: string | undefined,
): Readonly<{ documents: readonly EditorDocument[]; activePath: string | undefined }> {
  const remaining = documents.filter((document) => !paths.has(document.path))
  const activeIndex = documents.findIndex((document) => document.path === activePath)
  if (activeIndex < 0 || activePath === undefined || !paths.has(activePath)) return { documents: remaining, activePath }
  const next = documents.slice(activeIndex + 1).find((document) => !paths.has(document.path)) ?? remaining.at(-1)
  return { documents: remaining, activePath: next?.path }
}
