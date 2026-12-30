export type SyncTreeEntry = Readonly<{ mode: string, name: string, oid: string }>
export type SyncCommit = Readonly<{ oid: string, tree: string, parents: readonly string[], message: string }>

export function initBare(gitdir: string): Promise<void>
export function writeObject(gitdir: string, type: string, content: string | Uint8Array): Promise<string>
export function readObject(gitdir: string, oid: string): Promise<Readonly<{ type: string, content: Buffer }>>
export function writeBlob(gitdir: string, content: string | Uint8Array): Promise<string>
export function readBlob(gitdir: string, oid: string): Promise<Buffer>
export function writeTree(gitdir: string, entries: readonly SyncTreeEntry[]): Promise<string>
export function readTree(gitdir: string, oid: string): Promise<readonly SyncTreeEntry[]>
export function writeCommit(gitdir: string, input: Readonly<{
  tree: string
  parents?: readonly string[]
  message?: string
  timestamp?: number
  authorName?: string
  authorEmail?: string
}>): Promise<string>
export function readCommit(gitdir: string, oid: string): Promise<SyncCommit>
export function readCommitRaw(gitdir: string, oid: string): Promise<Buffer>
export function writeRef(gitdir: string, ref: string, oid: string): Promise<void>
export function readRef(gitdir: string, ref?: string): Promise<string | undefined>
export function isAncestor(gitdir: string, ancestorOid: string, descendantOid: string): Promise<boolean>
export function buildTreeFromFlatFiles(gitdir: string, files: Readonly<Record<string, string>>): Promise<string>
export function isValidPath(path: string): boolean
export function readFlatTree(gitdir: string, treeOid: string, prefix?: string): Promise<Record<string, string>>
export function diffFlatTrees(gitdir: string, fromTreeOid: string | undefined, toTreeOid: string | undefined): Promise<{
  added: string[]
  changed: string[]
  removed: string[]
}>
