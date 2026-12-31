import type { DesktopSyncProgress } from "@starseafolio/contracts"

function size(bytes: number) {
  if (bytes < 1024) return `${String(Math.floor(bytes))} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 ** 2).toFixed(2)} MiB`
}

export function UploadStats({ progress }: { progress: DesktopSyncProgress | undefined }) {
  const upload = progress?.upload
  if (!upload) return null
  const { uploadedBytes, totalBytes, bytesPerSecond, verifying } = upload
  const percent = Math.floor((uploadedBytes * 1000) / totalBytes) / 10
  return (
    <div className="desktop-account-sync-status" style={{ flexWrap: "wrap", fontVariantNumeric: "tabular-nums" }}>
      <span>
        已上传 {size(uploadedBytes)} / {size(totalBytes)}（{percent}%）
      </span>
      <span>
        {verifying
          ? uploadedBytes === totalBytes
            ? "上传完毕"
            : "等待校验"
          : `上传速度 ${bytesPerSecond === null ? "测量中…" : `${size(bytesPerSecond)}/s`}`}
      </span>
    </div>
  )
}
