import { Download } from "lucide-react"

export type BookExportProgressState = Readonly<{
  displayName: string
  light: boolean
  percent: number
  label: string
}>

export function BookExportProgressDialog({ state }: Readonly<{ state: BookExportProgressState }>): React.JSX.Element {
  const percent = Math.max(0, Math.min(100, Math.round(state.percent)))
  const done = percent >= 100
  return <div className="dialog-backdrop" role="presentation">
    <section
      className="book-export-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="book-export-title"
      data-testid="book-export-progress"
    >
      <header>
        <span className="work-name-prompt-icon"><Download size={16} /></span>
        <div>
          <strong id="book-export-title">{done ? "打包完成" : "正在打包书籍"}</strong>
          <small>《{state.displayName}》· {state.light ? "轻量包" : "治理整包"}</small>
        </div>
      </header>
      <div className="book-export-progress-body">
        <div className="book-export-progress-head">
          <span>{state.label}</span>
          <strong data-testid="book-export-percent">{percent}%</strong>
        </div>
        <div
          className="book-export-progress-track"
          role="progressbar"
          aria-label="打包进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          data-testid="book-export-progress-bar"
        >
          <div className={`book-export-progress-fill${done ? " is-done" : ""}`} style={{ width: `${percent}%` }} />
        </div>
        <p>{done ? "打包已完成，请在弹出的保存窗口选择保存位置。" : "打包期间请勿关闭窗口，达到 100% 即表示打包完成。"}</p>
      </div>
    </section>
  </div>
}
