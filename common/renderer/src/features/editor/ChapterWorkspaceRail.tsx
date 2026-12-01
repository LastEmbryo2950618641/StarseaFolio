import { useId, useState } from "react"
import { BookOpenText, FilePenLine, ScrollText } from "lucide-react"
import { CachedMarkdown } from "./CachedMarkdown.js"

export type ChapterRailTab = "outline" | "synopsis" | "draft"

type Props = Readonly<{
  synopsisMarkdown?: string
  outlineMarkdown?: string
  draftMarkdown?: string
  synopsisPath?: string
  outlinePath?: string
  draftPath?: string
  activeTab?: ChapterRailTab
  onOpenFile?(path: string): void
  onOpenDraft?(): void
}>

const TABS = {
  outline: { label: "剧情细纲", icon: ScrollText },
  synopsis: { label: "剧情梗概", icon: BookOpenText },
  draft: { label: "工作草稿", icon: FilePenLine },
} as const

const TAB_ORDER = ["outline", "synopsis", "draft"] as const

export function ChapterWorkspaceRail(props: Props): React.JSX.Element {
  const [uncontrolledTab, setUncontrolledTab] = useState<ChapterRailTab>("outline")
  const tab = props.activeTab ?? uncontrolledTab
  const panelId = useId()
  const { label: title } = TABS[tab]
  const markdown = { outline: props.outlineMarkdown, synopsis: props.synopsisMarkdown, draft: props.draftMarkdown }[tab]
  const filePath = { outline: props.outlinePath, synopsis: props.synopsisPath, draft: props.draftPath }[tab]
  const onOpen = tab === "draft" ? props.onOpenDraft
    : filePath !== undefined && props.onOpenFile !== undefined ? () => { props.onOpenFile?.(filePath) } : undefined

  return <aside className="chapter-workspace-rail" data-testid="chapter-workspace-rail">
    <div className="chapter-rail-tabs" data-testid="chapter-rail-tabs" role="tablist" aria-label="章节侧栏">
      {TAB_ORDER.map((item) => {
        const { label, icon: Icon } = TABS[item]
        return <button
          key={item}
          id={`${panelId}-${item}`}
          type="button"
          role="tab"
          className={tab === item ? "active" : ""}
          aria-selected={tab === item}
          aria-controls={panelId}
          data-testid={`chapter-rail-tab-${item}`}
          onClick={() => { setUncontrolledTab(item) }}
        >
          <Icon size={12} aria-hidden="true" />
          {label}
        </button>
      })}
    </div>
    <div
      id={panelId}
      className="chapter-rail-document"
      data-testid={`chapter-${tab}-panel`}
      role="tabpanel"
      aria-labelledby={`${panelId}-${tab}`}
    >
      <div className="chapter-rail-document-head">
        <div className="chapter-rail-document-label">
          <strong>{title}</strong>
          {filePath === undefined ? null : <small className="chapter-rail-document-path" title={filePath}>{filePath}</small>}
        </div>
        {onOpen === undefined ? null : <button type="button" className="chapter-rail-document-open" onClick={onOpen}>在编辑器打开</button>}
      </div>
      {markdown === undefined || markdown.trim().length === 0
        ? <p className="chapter-synopsis-empty">本章无{title}记录</p>
        : <CachedMarkdown text={markdown} className="md-document-preview chapter-rail-markdown" />}
    </div>
  </aside>
}
