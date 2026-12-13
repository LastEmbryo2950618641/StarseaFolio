import type { ChapterReadingPreferences } from "./chapter-reading-preferences.js"
import { ChapterReadingToolbar } from "./ChapterReadingToolbar.js"

type Props = Readonly<{
  preferences: ChapterReadingPreferences
  paneLabel: string
  wordCount: number
  onReadingChange(patch: Partial<ChapterReadingPreferences>): void
  statusHint: string | undefined
  error: string | undefined
}>

export function ChapterWorkspaceToolbar(props: Props): React.JSX.Element {
  return <div className="chapter-workspace-toolbar" data-testid="chapter-workspace-toolbar">
    {props.error === undefined ? null : <div className="revision-error" role="alert"><span>{props.error}</span></div>}
    <div className="chapter-workspace-toolbar-row">
      <ChapterReadingToolbar
        preferences={props.preferences}
        onReadingChange={props.onReadingChange}
      />
      <span className="chapter-reading-toolbar-meta">
        {props.paneLabel} · {String(props.wordCount)} 字
        {props.statusHint !== undefined
            ? <>
                <span className="chapter-toolbar-meta-sep" aria-hidden="true">·</span>
                <span data-testid="chapter-revision-blocked-hint">{props.statusHint}</span>
              </>
            : null}
      </span>
    </div>
  </div>
}
