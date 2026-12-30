import { useCallback, useEffect, useMemo, useState } from "react"
import { createPortal } from "react-dom"
import { Download, Library, RefreshCw } from "lucide-react"

import {
  getBookCover,
  invokeBackend,
  type OpenProject,
} from "../../api/client.js"
import { UiTooltip, uiTooltipRich } from "../../components/UiTooltip.js"
import appBrandIcon from "../../assets/app-brand-icon.png"
import { isUnderWorkDirectories } from "./book-path.js"
import { BrowseAllBooksDialog } from "./BrowseAllBooksDialog.js"
import { defaultBookCoverSrc } from "./default-book-cover.js"
import { useWorkDirectory } from "./use-work-directory.js"
import { DesktopAccountDock } from "../account/DesktopAccountDock.js"

export type ProjectRailItem = Readonly<{
  projectId: string
  displayName: string
  workspaceRootRef: string
  lastOpenedAtMs: number
  iconUrl?: string
}>

type Props = Readonly<{
  activeProjectId?: string | undefined
  coverByProjectId?: Readonly<Record<string, string>>
  updateAvailable?: boolean
  updateChecking?: boolean
  updateError?: string | null
  onOpen(project: OpenProject): void
  /** Leave current book and return to the all-books launcher. */
  onBrowseAllBooks?(): void
  onUpdateClick?: () => void
}>

const RECENT_PROJECT_LIMIT = 5
const DESKTOP_RELEASES_URL = "https://github.com/LastEmbryo2950618641/StarseaFolio/releases"

function isWebHost(): boolean {
  return typeof document !== "undefined" && document.body.classList.contains("starseafolio-web")
}

function formatOpenedAgo(lastOpenedAtMs: number, nowMs: number): string {
  const deltaMs = Math.max(0, nowMs - lastOpenedAtMs)
  const minutes = Math.floor(deltaMs / 60_000)
  if (minutes < 1) return "刚刚打开"
  if (minutes < 60) return `${String(minutes)} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${String(days)} 天前`
  return new Date(lastOpenedAtMs).toLocaleDateString()
}

function projectIconSrc(item: ProjectRailItem): string {
  return item.iconUrl ?? defaultBookCoverSrc(item.displayName)
}

export function ProjectRail(props: Props): React.JSX.Element {
  const { activeProjectId, coverByProjectId = {}, onOpen, onBrowseAllBooks, updateAvailable = false, updateChecking = false, updateError = null, onUpdateClick } = props
  const workDirectoryState = useWorkDirectory()
  const [projects, setProjects] = useState<readonly ProjectRailItem[]>([])
  const [loadedCoverByProjectId, setLoadedCoverByProjectId] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [confirmBrowseAll, setConfirmBrowseAll] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const result = await invokeBackend<{ projects: readonly ProjectRailItem[] }>("project.list", {})
      const sorted = [...result.projects]
        .filter((project) => isUnderWorkDirectories(project.workspaceRootRef, workDirectoryState.workDirectories))
        .sort((left, right) => right.lastOpenedAtMs - left.lastOpenedAtMs)
        .slice(0, RECENT_PROJECT_LIMIT)
      setProjects(sorted)
      setNowMs(Date.now())
      setError(undefined)
      const covers = await Promise.all(sorted.map(async (project) => {
        try {
          const cover = await getBookCover(project.workspaceRootRef)
          return cover === undefined ? undefined : ([project.projectId, cover] as const)
        } catch {
          return undefined
        }
      }))
      const next: Record<string, string> = {}
      for (const entry of covers) {
        if (entry !== undefined) next[entry[0]] = entry[1]
      }
      setLoadedCoverByProjectId(next)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [workDirectoryState.workDirectories])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const switchTo = async (item: ProjectRailItem): Promise<void> => {
    if (item.projectId === activeProjectId) return
    setBusy(item.projectId)
    setError(undefined)
    try {
      const project = await invokeBackend<OpenProject>("project.open", {
        workspaceRootRef: item.workspaceRootRef,
      })
      onOpen(project)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const emptyHint = useMemo(() => projects.length === 0, [projects.length])
  const canBrowseAll = activeProjectId !== undefined && onBrowseAllBooks !== undefined

  return (
    <aside className="project-rail" aria-label="最近书籍" data-testid="project-rail">
      <div className="project-rail-header">
        <div className="project-rail-brand" title="星海余页 · StarseaFolio">
          <img className="project-rail-brand-mark" src={appBrandIcon} alt="" draggable={false} />
          <button
            type="button"
            className={`project-rail-update${updateAvailable ? " is-available" : ""}${updateError !== null ? " has-error" : ""}`}
            data-testid="project-rail-update"
            aria-label={updateAvailable ? "下载应用更新" : updateError !== null ? "检查更新失败，点击重试" : "检查应用更新"}
            title={updateError ?? (updateAvailable ? "有可用更新" : "检查更新")}
            disabled={updateChecking}
            onClick={() => { onUpdateClick?.() }}
          >
            <RefreshCw size={11} className={updateChecking ? "is-spinning" : undefined} aria-hidden="true" />
            {updateChecking ? "检查中" : updateAvailable ? "更新" : updateError !== null ? "重试" : "检查"}
          </button>
        </div>
        <div className="project-rail-separator" aria-hidden="true" />
      </div>

      <div className="project-rail-scroll">
        {emptyHint
          ? <p className="project-rail-empty">暂无最近书籍</p>
          : projects.map((item) => {
              const active = item.projectId === activeProjectId
              const openedAgo = formatOpenedAgo(item.lastOpenedAtMs, nowMs)
              return (
                <UiTooltip key={item.projectId} label={uiTooltipRich(item.displayName, openedAgo)} rich>
                  <button
                    type="button"
                    className={`project-rail-item${active ? " active" : ""}`}
                    aria-label={`${item.displayName}，${openedAgo}`}
                    aria-current={active ? "page" : undefined}
                    disabled={busy !== undefined || confirmBrowseAll}
                    onClick={() => { void switchTo(item); }}
                  >
                    <span className="project-rail-pill" aria-hidden="true" />
                    <span className="project-rail-icon project-rail-icon--image">
                      <img src={coverByProjectId[item.projectId] ?? loadedCoverByProjectId[item.projectId] ?? projectIconSrc(item)} alt="" draggable={false} />
                    </span>
                  </button>
                </UiTooltip>
              )
            })}
      </div>

      <div className="project-rail-footer">
        {isWebHost() ? (
          <UiTooltip label="下载桌面版 / 最新安装包">
            <a
              className="project-rail-item project-rail-action project-rail-download"
              href={DESKTOP_RELEASES_URL}
              target="_blank"
              rel="noreferrer"
              aria-label="下载桌面版"
              data-testid="project-rail-download-release"
            >
              <span className="project-rail-icon project-rail-icon--download">
                <Download size={17} strokeWidth={2.25} />
              </span>
            </a>
          </UiTooltip>
        ) : null}
        <div className="project-rail-separator" aria-hidden="true" />
        <UiTooltip label={canBrowseAll ? "浏览所有书籍" : "已在书籍浏览界面"}>
          <button
            type="button"
            className="project-rail-item project-rail-action"
            aria-label="浏览所有书籍"
            data-testid="project-rail-browse-all"
            disabled={busy !== undefined || !canBrowseAll || confirmBrowseAll}
            onClick={() => { setConfirmBrowseAll(true) }}
          >
            <span className="project-rail-icon project-rail-icon--action">
              <Library size={17} strokeWidth={2.25} />
            </span>
          </button>
        </UiTooltip>
        <DesktopAccountDock />
      </div>

      {error === undefined ? null : <div className="project-rail-error" role="alert">{error}</div>}
      {confirmBrowseAll
        ? createPortal(
            <BrowseAllBooksDialog
              onCancel={() => { setConfirmBrowseAll(false) }}
              onConfirm={() => {
                setConfirmBrowseAll(false)
                onBrowseAllBooks?.()
              }}
            />,
            document.body,
          )
        : null}
    </aside>
  )
}
