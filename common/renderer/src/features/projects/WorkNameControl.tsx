import { useEffect, useRef, useState } from "react"
import { ChevronDown, History, PencilLine, RefreshCw } from "lucide-react"

import type { DesktopModelProfile, OpenProject } from "../../api/client.js"
import type { ProjectRefreshWorkMetadataResult } from "@starseafolio/contracts"
import { invokeBackend } from "../../api/client.js"
import { rememberWorkName, readWorkNameHistory } from "./work-name-history.js"

type Props = Readonly<{
  project: OpenProject
  statusLabel: string
  running: boolean
  model?: DesktopModelProfile
  onRenamed(displayName?: string, description?: string): void
}>

export function WorkNameControl({ project, statusLabel, running, model, onRenamed }: Props): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const onRenamedRef = useRef(onRenamed)
  useEffect(() => { onRenamedRef.current = onRenamed }, [onRenamed])
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(project.displayName)
  const [description, setDescription] = useState(project.description ?? "")
  const [descriptionDraft, setDescriptionDraft] = useState(project.description ?? "")
  const [editingDescription, setEditingDescription] = useState(false)
  const [history, setHistory] = useState<readonly string[]>(() => readWorkNameHistory(project.projectId))
  const [busy, setBusy] = useState<"load" | "refresh-title" | "refresh-description" | "save">()
  const requestVersionRef = useRef(0)
  const [error, setError] = useState<string>()

  useEffect(() => {
    requestVersionRef.current += 1
    setBusy(undefined)
  }, [project.projectId, project.workspaceRootRef])

  useEffect(() => {
    setDraft(project.displayName)
    setHistory(readWorkNameHistory(project.projectId))
    setEditing(false)
    setError(undefined)
  }, [project.displayName, project.projectId])

  useEffect(() => {
    setDescription(project.description ?? "")
    setDescriptionDraft(project.description ?? "")
    setEditingDescription(false)
  }, [project.projectId, project.description])

  useEffect(() => {
    if (!open) {
      requestVersionRef.current += 1
      setBusy(undefined)
      return
    }
    let active = true
    const projectId = project.projectId
    const requestVersion = ++requestVersionRef.current
    setBusy("load")
    void invokeBackend<{ displayName: string; description: string }>("project.metadata.read", {
      projectId: project.projectId,
      workspaceRootRef: project.workspaceRootRef,
    }).then((metadata) => {
      if (!active || projectId !== project.projectId || requestVersion !== requestVersionRef.current) return
      setDescription(metadata.description)
      setDescriptionDraft(metadata.description)
      onRenamedRef.current(metadata.displayName, metadata.description)
    }).catch((cause: unknown) => {
      if (active && requestVersion === requestVersionRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    }).finally(() => {
      if (active && requestVersion === requestVersionRef.current) setBusy(undefined)
    })
    return () => { active = false; requestVersionRef.current += 1 }
  }, [open, project.projectId, project.workspaceRootRef])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
        setEditing(false)
        setEditingDescription(false)
      }
    }
    document.addEventListener("mousedown", onPointerDown)
    return () => { document.removeEventListener("mousedown", onPointerDown) }
  }, [open])

  const applyName = async (displayName: string, nextDescription?: string): Promise<void> => {
    const trimmed = displayName.trim()
    if (trimmed.length === 0 || (trimmed === project.displayName && nextDescription === undefined)) {
      setEditing(false)
      return
    }
    const projectId = project.projectId
    const requestVersion = ++requestVersionRef.current
    setBusy("save")
    setError(undefined)
    try {
      const renamed = await invokeBackend<OpenProject>("project.rename", {
        projectId,
        workspaceRootRef: project.workspaceRootRef,
        displayName: trimmed,
        ...(nextDescription === undefined ? {} : { description: nextDescription }),
      })
      if (projectId !== project.projectId || requestVersion !== requestVersionRef.current) return
      setHistory(rememberWorkName(projectId, renamed.displayName))
      setDescription(renamed.description ?? description)
      setDescriptionDraft(renamed.description ?? description)
      onRenamedRef.current(renamed.displayName, nextDescription === undefined ? undefined : renamed.description)
      setEditing(false)
      setEditingDescription(false)
    } catch (cause) {
      if (requestVersion === requestVersionRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestVersion === requestVersionRef.current) setBusy(undefined)
    }
  }

  const refreshMetadata = async (target: "displayName" | "description"): Promise<void> => {
    if (model === undefined) {
      setError("模型配置尚未加载完成，请稍候再生成")
      return
    }
    const projectId = project.projectId
    const requestVersion = ++requestVersionRef.current
    setBusy(target === "displayName" ? "refresh-title" : "refresh-description")
    setError(undefined)
    try {
      const result = await invokeBackend<ProjectRefreshWorkMetadataResult>("project.refreshWorkMetadata", {
        projectId,
        workspaceRootRef: project.workspaceRootRef,
        target,
        ...(target === "displayName" ? { historyNames: readWorkNameHistory(projectId) } : {}),
        model: {
          baseUrl: model.baseUrl,
          model: model.model,
          credentialRef: model.credentialRef,
          apiProtocol: model.apiProtocol,
          contextWindowTokens: model.contextWindowTokens,
          thinkingModeEnabled: false,
          reasoningEffort: model.reasoningEffort,
          jsonModeEnabled: model.jsonModeEnabled,
          disableResponseStorage: model.disableResponseStorage,
          serviceTier: model.serviceTier,
        },
      })
      if (projectId !== project.projectId || requestVersion !== requestVersionRef.current) return
      if (result.target === "displayName") {
        setDraft(result.displayName)
        onRenamedRef.current(result.displayName)
        setHistory(rememberWorkName(projectId, result.displayName))
      } else {
        setDescription(result.description)
        setDescriptionDraft(result.description)
        onRenamedRef.current(undefined, result.description)
      }
    } catch (cause) {
      if (requestVersion === requestVersionRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestVersion === requestVersionRef.current) setBusy(undefined)
    }
  }

  return <div className={`work-name-control${open ? " open" : ""}`} ref={rootRef} data-testid="work-name-control">
    <button
      type="button"
      className="work-name-trigger"
      aria-expanded={open}
      aria-haspopup="menu"
      onClick={() => { setOpen((current) => !current); setEditing(false); setEditingDescription(false); setError(undefined) }}
    >
      <span className="work-name-trigger-label">{project.displayName}</span>
      <i className={running ? "running" : ""} />
      <em>{statusLabel}</em>
      <ChevronDown size={13} />
    </button>
    {open ? <div className="work-name-menu" role="menu">
      <div className="work-name-menu-actions">
        <button type="button" disabled={busy !== undefined} data-testid="work-name-refresh" aria-label="AI生成标题" title="AI生成标题" onClick={() => { void refreshMetadata("displayName") }}>
          <RefreshCw size={13} className={busy === "refresh-title" ? "work-name-spin" : undefined} />
          AI生成标题
        </button>
        <button type="button" disabled={busy !== undefined} data-testid="work-name-edit" onClick={() => {
          setEditing(true)
          setDraft(project.displayName)
        }}>
          <PencilLine size={13} />
          输入标题
        </button>
      </div>
      {editing ? <form className="work-name-edit-row" onSubmit={(event) => {
        event.preventDefault()
        void applyName(draft)
      }}>
        <input
          value={draft}
          maxLength={200}
          autoFocus
          disabled={busy !== undefined}
          data-testid="work-name-input"
          onChange={(event) => { setDraft(event.target.value) }}
        />
        <button type="submit" disabled={busy !== undefined || draft.trim().length === 0}>保存</button>
      </form> : null}
      <section className="work-name-overview" aria-label="书籍信息">
        <strong className="work-name-current-title" data-testid="work-name-current-title">{project.displayName}</strong>
        <div className="work-name-description-heading">
          <span>书籍简介</span>
          <div className="work-name-description-actions">
            <button type="button" aria-label="AI刷新书籍简介" title="AI刷新书籍简介" disabled={busy !== undefined} data-testid="work-description-refresh" onClick={() => { void refreshMetadata("description") }}>
              <RefreshCw size={12} className={busy === "refresh-description" ? "work-name-spin" : undefined} />
            </button>
            <button type="button" aria-label="编辑书籍简介" title="编辑书籍简介" disabled={busy !== undefined} onClick={() => {
            setDescriptionDraft(description)
            setEditingDescription((current) => !current)
          }}><PencilLine size={12} /></button>
          </div>
        </div>
        {editingDescription ? <form className="work-name-description-form" onSubmit={(event) => {
          event.preventDefault()
          void applyName(project.displayName, descriptionDraft)
        }}>
          <textarea aria-label="书籍简介" value={descriptionDraft} maxLength={300} rows={5}
            disabled={busy !== undefined} onChange={(event) => { setDescriptionDraft(event.target.value) }} />
          <div><small>{descriptionDraft.length}/300</small><button type="submit" disabled={busy !== undefined}>保存简介</button></div>
        </form> : <p className="work-name-description" data-testid="work-name-description">{description || "暂无简介"}</p>}
      </section>
      {history.filter((entry) => entry !== project.displayName).length === 0 ? null : <><p className="work-name-empty"><History size={12} />历史标题</p><ul className="work-name-history">
        {history.filter((entry) => entry !== project.displayName).map((entry) => <li key={entry}>
          <button
            type="button"
            disabled={busy !== undefined || entry === project.displayName}
            onClick={() => { void applyName(entry) }}
          >
            {entry}
          </button>
        </li>)}
      </ul></>}
      {error === undefined ? null : <p className="work-name-error" role="alert">{error}</p>}
    </div> : null}
  </div>
}
