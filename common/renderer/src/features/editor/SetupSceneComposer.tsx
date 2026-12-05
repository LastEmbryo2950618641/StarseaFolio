import { useEffect, useState } from "react"
import type { RevisionDraftVersion, SetupInterviewAction, SynopsisConversationListResult, SynopsisConversationSession } from "@starseafolio/contracts"
import { invokeBackend } from "../../api/client.js"

type Buffer = { text: string; base: string }
const stamp = (id?: string, digest?: string): string => JSON.stringify([id ?? null, digest ?? null])
const empty = (): Buffer => ({ text: "", base: "" })
function restore(key: string): Buffer {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null") as Partial<Buffer> | null
    if (typeof item?.text === "string" && typeof item.base === "string") return { text: item.text, base: item.base }
  } catch { /* Storage can be unavailable; the controlled textarea still works. */ }
  return empty()
}

type Preview = { key: string; draft: RevisionDraftVersion | null } | { key: string; error: string }

/** Author text is never a chat message. Keep its observed base even if the same version is edited in place. */
export function SetupSceneComposer({ session, workspaceRootRef, questionId, fieldLabel, busy, onAction }: Readonly<{
  session: SynopsisConversationSession; workspaceRootRef: string | undefined; questionId: string; fieldLabel: string
  busy: boolean; onAction(text: string, action: SetupInterviewAction): Promise<boolean>
}>): React.JSX.Element {
  const { projectId, sessionId, chapterSequence, draftVersionId, lastDraftDigest } = session
  const binding = { sessionId, chapterSequence, questionId }
  const storageKey = `worldseed.scene-input:${JSON.stringify([workspaceRootRef, projectId, sessionId, chapterSequence, questionId])}`
  const [buffer, setBuffer] = useState(() => restore(storageKey))
  const [reload, setReload] = useState(0)
  const [preview, setPreview] = useState<Preview>()
  const [needsCheck, setNeedsCheck] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const readKey = JSON.stringify([draftVersionId, lastDraftDigest, reload])
  useEffect(() => {
    let current = true
    const load = async (): Promise<RevisionDraftVersion | null> => {
      if (workspaceRootRef === undefined) throw new Error("尚未打开试写所属书籍。")
      const project = { projectId, workspaceRootRef }
      let versionId = draftVersionId
      if (reload > 0) {
        const live = (await invokeBackend<SynopsisConversationListResult>("synopsis.conversation.list", project)).session
        if (live?.sessionId !== sessionId || live.chapterSequence !== chapterSequence || live.setupInterview?.mode !== "scene"
          || live.setupInterview.questionId !== questionId) throw new Error("访谈或焦点章已变化，请回到原章查看。")
        versionId = live.draftVersionId
      }
      if (!versionId) return null
      const draft = await invokeBackend<RevisionDraftVersion>("chapter.revision.draftVersion.read", { ...project, versionId })
      if (draft.projectId !== projectId || draft.versionId !== versionId || !draft.isLatest) throw new Error("草稿已变更，请重新读取最新稿。")
      return draft
    }
    void load().then(draft => { if (current) setPreview({ key: readKey, draft }) }, cause => {
      if (current) setPreview({ key: readKey, error: cause instanceof Error ? cause.message : String(cause) })
    })
    return () => { current = false }
  }, [readKey, reload, projectId, workspaceRootRef, sessionId, chapterSequence, questionId, draftVersionId])

  const view = preview?.key === readKey ? preview : undefined
  const draft = view && "draft" in view ? view.draft : undefined // undefined = not read; null = confirmed empty
  const base = draft === undefined ? stamp(draftVersionId, lastDraftDigest) : stamp(draft?.versionId, draft?.bodyDigest)
  const changed = buffer.text.length > 0 && buffer.base !== base
  const review = needsCheck || changed
  const remember = (next: Buffer): void => {
    setBuffer(next)
    try {
      if (next.text.length > 0) sessionStorage.setItem(storageKey, JSON.stringify(next))
      else sessionStorage.removeItem(storageKey)
    } catch { /* No storage quota: keep the live buffer until explicit save. */ }
  }
  const save = async (): Promise<void> => {
    if (busy || draft === undefined || review || !buffer.text.trim()) return
    const ok = await onAction(buffer.text, { ...binding, kind: "save", expectedVersionId: draft?.versionId ?? null,
      ...(draft ? { expectedBodyDigest: draft.bodyDigest } : {}) })
    if (ok) { remember(empty()); setExpanded(true) }
    else { setNeedsCheck(true); setExpanded(true); setReload(n => n + 1) }
  }
  return <section className="creation-desk-composer" aria-label="章节试写">
    <div className="creation-desk-interview-switch">
      <span>第 {chapterSequence} 章试写 · 访谈停在「{fieldLabel}」</span>
      <button type="button" disabled={busy || buffer.text.length > 0}
        title={buffer.text.length ? "请先保存这一幕；不想保留可清空输入框。" : undefined}
        onClick={() => { void onAction("继续原访谈", { ...binding, kind: "resume" }) }}>继续原访谈</button>
    </div>
    {view === undefined ? <p className="creation-desk-saved-scene" role="status">正在读取本章草稿…</p>
      : "error" in view ? <div className="creation-desk-interview-switch" role="alert">{view.error}
        <button type="button" onClick={() => setReload(n => n + 1)}>重新读取草稿</button></div>
      : view.draft ? <details className="creation-desk-saved-scene" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
        <summary>已存草稿 · {view.draft.label} · {view.draft.heading}</summary>
        <pre>{view.draft.body}</pre></details> : null}
    {review && buffer.text.length > 0 ? <div className="creation-desk-interview-switch" role="status">
      <span>试写文字已保留。请核对当前草稿，再决定是否保存。</span>
      <button type="button" disabled={busy || draft === undefined} onClick={() => {
        remember({ ...buffer, base }); setNeedsCheck(false)
      }}>已核对当前草稿</button></div> : null}
    <textarea aria-label="这一幕的正文" placeholder={draft ? "接着写下一幕，保存时追加到上方草稿末尾。" : "写下这一幕。这里只保存草稿，不发布、不作为访谈答案。"}
      rows={4} maxLength={80000} readOnly={busy} value={buffer.text} onChange={e => {
        const text = e.currentTarget.value
        remember({ text, base: buffer.text.length > 0 ? buffer.base : base })
        if (!text) setNeedsCheck(false)
      }} />
    <div className="creation-desk-composer-actions">
      <button type="button" className="creation-desk-send" disabled={busy || draft === undefined || review || !buffer.text.trim()}
        onClick={() => { void save() }}>{draft ? "追加这一幕" : "保存这一幕"}</button>
    </div>
  </section>
}
