import { isCharacterProfilePath } from "@starseafolio/contracts"
import { FileText, X } from "lucide-react"
import { CharacterInfoPanel } from "./CharacterInfoPanel.js"
import { UiTooltip } from "../../components/UiTooltip.js"
import { MarkdownDocumentView } from "./MarkdownDocumentView.js"

type Props = Readonly<{
  path: string
  content: string | undefined
  error?: string
  onClose(): void
  onOpenInEditor?(path: string): void
}>

export function isMarkdownDocumentPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/")
  return normalized.toLowerCase().endsWith(".md") && !normalized.startsWith("章节正文/")
}

export function MarkdownSidePanel(props: Props): React.JSX.Element {
  const title = props.path.split("/").at(-1) ?? props.path
  return (
    <aside className="md-side-panel" data-testid="md-side-panel">
      <header className="md-side-panel-header">
        <FileText size={14} />
        <div className="md-side-panel-title">
          <strong title={props.path}>{title}</strong>
          <small>{props.path}</small>
        </div>
        {props.onOpenInEditor === undefined ? null : (
          <UiTooltip label="在编辑器中打开">
            <button type="button" aria-label="在编辑器中打开" onClick={() => { props.onOpenInEditor?.(props.path) }}>打开</button>
          </UiTooltip>
        )}
        <UiTooltip label="关闭文档面板">
          <button type="button" aria-label="关闭文档面板" data-testid="md-side-panel-close" onClick={props.onClose}>
            <X size={14} />
          </button>
        </UiTooltip>
      </header>
      {props.error !== undefined ? <p className="md-side-panel-error" role="alert">{props.error}</p>
        : props.content === undefined ? <p role="status">正在读取文件…</p>
        : isCharacterProfilePath(props.path)
          ? <CharacterInfoPanel content={props.content} readOnly onContentChange={() => undefined} />
          : <MarkdownDocumentView content={props.content} readOnly onContentChange={() => undefined} />}
    </aside>
  )
}
