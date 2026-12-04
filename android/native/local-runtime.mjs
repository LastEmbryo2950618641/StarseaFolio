import { createReadStream } from "node:fs"
import { mkdir, realpath, stat, writeFile } from "node:fs/promises"
import { extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { pipeline } from "node:stream/promises"

const [, , filesDirectory, token] = process.argv
if (!filesDirectory || !/^[\w-]{43}$/u.test(token ?? "")) throw new Error("Missing local workbench startup parameters")
const root = fileURLToPath(new URL(".", import.meta.url))
const webRoot = join(root, "web")
const host = "127.0.0.1"
const port = 46387
// Android can expose the app-private directory through a system symlink.
const appDataRoot = resolve(await realpath(filesDirectory), "workbench")
process.env.WORLDSEED_PROMPT_ROOT = join(root, "prompt-contracts")
process.env.WORLDSEED_SQLITE_DRIVER = "node"
process.env.WORLDSEED_RUNTIME = "android"
await mkdir(join(appDataRoot, "books"), { recursive: true })
await mkdir(join(appDataRoot, "tmp"), { recursive: true })
process.env.TMPDIR = join(appDataRoot, "tmp")

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".json", "application/json"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".woff2", "font/woff2"],
  [".ttf", "font/ttf"], [".wasm", "application/wasm"],
])

async function serveWorkbench(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false
  // Vite emits flat hashed assets. Restrict all file serving to this allowlist.
  const path = url.pathname === "/" ? "index.html" : /^\/assets\/[\w.-]+$/u.test(url.pathname) ? url.pathname.slice(1) : undefined
  if (path === undefined) return false
  const file = join(webRoot, path)
  const info = await stat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info?.isFile()) return false
  res.writeHead(200, {
    "Content-Type": contentTypes.get(extname(file)) ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": path === "index.html" ? "no-store" : "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'",
  })
  if (req.method === "HEAD") res.end()
  else await pipeline(createReadStream(file), res).catch((error) => res.destroy(error))
  return true
}

// Keep this module separate from the bundle: the resource root must be set before backend imports evaluate.
const { startHttpBackend } = await import("./backend.mjs")
const { transport } = await startHttpBackend({
  WORLDSEED_APP_DATA_ROOT: appDataRoot,
  WORLDSEED_PROMPT_ROOT: process.env.WORLDSEED_PROMPT_ROOT,
  WORLDSEED_NIKOWENKU_RUNTIME_ROOT: join(root, "nikowenku-archive"),
  WORLDSEED_HTTP_HOST: host,
  WORLDSEED_HTTP_PORT: String(port),
  WORLDSEED_HTTP_CORS_ORIGIN: `http://${host}:${port}`,
  WORLDSEED_API_TOKEN: token,
}, serveWorkbench)
await writeFile(join(root, "ready"), "ready\n").catch(async (error) => {
  await transport.close()
  throw error
})
if (process.platform !== "android") {
  process.once("SIGTERM", () => { void transport.close() })
}
