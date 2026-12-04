import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"

import {
  idSchema,
  storedObjectReferenceIdSchema,
  type ProjectId,
} from "@starseafolio/contracts"

import type {
  InternalProjectStore,
  InternalStorePort,
} from "../../application/index.js"

export class NodeInternalStoreAdapter implements InternalStorePort {
  private readonly applicationDataRoot: string

  public constructor(applicationDataRoot: string, private readonly bookId?: ProjectId) {
    this.applicationDataRoot = resolve(applicationDataRoot)
  }

  public async prepareProject(projectId: ProjectId, workspaceRootRef: string): Promise<InternalProjectStore> {
    idSchema.parse(projectId)
    await mkdir(this.applicationDataRoot, { recursive: true })
    const appRoot = await realpath(this.applicationDataRoot)
    const workspaceRoot = await realpath(resolve(workspaceRootRef))
    const store = buildStore(appRoot, projectId)
    assertRootsSeparated(workspaceRoot, store.internalStoreRef)
    await Promise.all([
      mkdir(store.documentsRef, { recursive: true }),
      mkdir(store.promptsRef, { recursive: true }),
      mkdir(store.externalContentRef, { recursive: true }),
      mkdir(store.indexesRef, { recursive: true }),
      mkdir(store.modelCacheRef, { recursive: true }),
      mkdir(store.recoveryRef, { recursive: true }),
      mkdir(store.historyGitRef, { recursive: true }),
      mkdir(store.historyCheckoutRef, { recursive: true }),
      mkdir(store.historyRecoveryRef, { recursive: true }),
    ])
    return { ...store, internalStoreRef: await realpath(store.internalStoreRef) }
  }

  public async inspectProject(
    projectId: ProjectId,
    workspaceRootRef: string,
    internalStoreRef: string,
  ): Promise<InternalProjectStore> {
    idSchema.parse(projectId)
    const workspaceRoot = await realpath(resolve(workspaceRootRef))
    const internalRoot = await realpath(resolve(internalStoreRef))
    assertRootsSeparated(workspaceRoot, internalRoot)
    const expected = buildStore(await realpath(this.applicationDataRoot), projectId)
    if (internalRoot !== await realpath(expected.internalStoreRef)) {
      throw new Error("Registered internal store does not match the application project location")
    }
    await Promise.all([
      access(expected.projectDatabaseRef),
      access(expected.documentsRef),
      access(expected.promptsRef),
      access(expected.externalContentRef),
      access(expected.indexesRef),
      access(expected.modelCacheRef),
      access(expected.recoveryRef),
      access(expected.historyGitRef),
      access(expected.historyCheckoutRef),
      access(expected.historyRecoveryRef),
    ])
    return { ...expected, internalStoreRef: internalRoot }
  }

  public async writeImmutableDocument(
    store: InternalProjectStore,
    sourceId: string,
    content: string,
  ): Promise<string> {
    storedObjectReferenceIdSchema.parse(sourceId)
    const path = join(store.documentsRef, `${sourceId}.md`)
    assertContained(store.documentsRef, path)
    try {
      await writeFile(path, content, { encoding: "utf8", flag: "wx" })
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error
      const existing = await readFile(path, "utf8")
      if (existing !== content) throw new Error(`Immutable document already exists with different content: ${sourceId}`)
    }
    return path
  }

  public async readDocument(contentRef: string): Promise<string> {
    if (this.bookId !== undefined) {
      // Historical manifests hash the original reference. Resolve its book/object identity,
      // never its device-specific prefix (or a reference into another book).
      const file = bookDocumentFilename(contentRef, this.bookId)
      const store = buildStore(await realpath(this.applicationDataRoot), this.bookId)
      const expected = join(store.documentsRef, file)
      const path = await realpath(expected)
      if (relative(expected, path) !== "") throw new Error("正文对象不能是链接")
      return readFile(path, "utf8")
    }
    const path = await realpath(resolve(contentRef))
    assertContained(this.applicationDataRoot, path)
    return readFile(path, "utf8")
  }
}

export function bookDocumentFilename(ref: string, projectId: string): string {
  const parts = ref.replaceAll("\\", "/").split("/").slice(-5)
  const file = parts[4] ?? ""
  if (parts[0] !== "projects" || parts[1] !== projectId || parts[2] !== "objects" || parts[3] !== "documents"
    || !file.endsWith(".md") || !storedObjectReferenceIdSchema.safeParse(file.slice(0, -3)).success) {
    throw new Error("正文引用不属于这本书的文档对象")
  }
  return file
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "EEXIST"
}

function buildStore(applicationDataRoot: string, projectId: ProjectId): InternalProjectStore {
  const internalStoreRef = join(applicationDataRoot, "projects", projectId)
  const objectsRef = join(internalStoreRef, "objects")
  return {
    projectId,
    internalStoreRef,
    projectDatabaseRef: join(internalStoreRef, "project.sqlite"),
    documentsRef: join(objectsRef, "documents"),
    promptsRef: join(objectsRef, "prompts"),
    externalContentRef: join(objectsRef, "external-content"),
    indexesRef: join(internalStoreRef, "indexes"),
    modelCacheRef: join(internalStoreRef, "model-cache"),
    recoveryRef: join(internalStoreRef, "recovery"),
    historyGitRef: join(internalStoreRef, "history.git"),
    historyCheckoutRef: join(internalStoreRef, "history-checkout"),
    historyRecoveryRef: join(internalStoreRef, "emergency-recovery"),
  }
}

function assertRootsSeparated(workspaceRoot: string, internalRoot: string): void {
  if (isContained(workspaceRoot, internalRoot) || isContained(internalRoot, workspaceRoot)) {
    throw new Error("User workspace and internal project storage must be physically separate")
  }
}

function assertContained(root: string, target: string): void {
  if (!isContained(resolve(root), resolve(target))) {
    throw new Error("Internal object path escapes the application data root")
  }
}

function isContained(root: string, target: string): boolean {
  const fromRoot = relative(root, target)
  return fromRoot.length === 0 || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot))
}
