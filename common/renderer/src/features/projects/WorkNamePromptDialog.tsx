import { useState } from "react"
import { BookMarked } from "lucide-react"

import { DEFAULT_WORK_NAME } from "./work-name-history.js"

type Props = Readonly<{
  folderLabel: string
  onConfirm(displayName: string): void
  onCancel(): void
  onRestoreZip?(): void
  busy?: boolean
  error?: string | undefined
}>

export function WorkNamePromptDialog({ folderLabel, onConfirm, onCancel, onRestoreZip, busy = false, error }: Props): React.JSX.Element {
  const [draft, setDraft] = useState("")

  const submit = (useDefault: boolean): void => {
    if (busy) return
    const trimmed = draft.trim()
    onConfirm(useDefault || trimmed.length === 0 ? DEFAULT_WORK_NAME : trimmed)
  }

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (!busy && event.target === event.currentTarget) onCancel()
  }}>
    <section className="work-name-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="work-name-prompt-title" data-testid="work-name-prompt-dialog">
      <header>
        <span className="work-name-prompt-icon"><BookMarked size={16} /></span>
        <div>
          <strong id="work-name-prompt-title">填写作品名</strong>
          <small>{folderLabel}</small>
        </div>
      </header>
      <div className="work-name-prompt-body">
        <label>
          <span>作品名</span>
          <input
            disabled={busy}
            value={draft}
            placeholder={DEFAULT_WORK_NAME}
            autoFocus
            maxLength={200}
            onChange={(event) => { setDraft(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit(false)
              if (event.key === "Escape") onCancel()
            }}
          />
        </label>
        <p>可跳过；跳过后默认使用「{DEFAULT_WORK_NAME}」。</p>
        {onRestoreZip && <div className="work-name-restore">
          <button type="button" disabled={busy} onClick={onRestoreZip} data-testid="work-name-restore-zip">从 ZIP 恢复 / 导入书籍</button>
          <p>整书包恢复书名、设定、章节、草稿与图治理现场，不含讨论、会话上下文与历史版本存档；轻量包只导入设定和正文，不含图治理数据。均不需要填写作品名。</p>
        </div>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p role="status">正在处理书籍，请稍候…</p>}
      </div>
      <footer>
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" disabled={busy} data-testid="work-name-prompt-skip" onClick={() => { submit(true) }}>跳过</button>
        <button className="dialog-primary-command" type="button" disabled={busy} data-testid="work-name-prompt-confirm" onClick={() => { submit(false) }}>创建书籍</button>
      </footer>
    </section>
  </div>
}
