import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { createReadStream, createWriteStream, existsSync } from "node:fs"
import { copyFile, cp, mkdir, mkdtemp, readFile, rename } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { build } from "esbuild"
import { repository, run, runCli } from "../../scripts/packaging/build-utils.mjs"
import { assertProductVersion } from "../../scripts/packaging/version.mjs"

const options = process.argv.slice(2)
if (options.some((arg) => !["--debug", "--prepare-only", "--check", "--isolated"].includes(arg))) {
  throw new Error("Usage: pnpm package:apk [--debug] [--prepare-only] [--check] [--isolated]")
}
const debug = options.includes("--debug")
const version = await assertProductVersion()
const versionCode = Number(process.env.STARSEAFOLIO_ANDROID_VERSION_CODE ?? "177")
if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000) {
  throw new Error("STARSEAFOLIO_ANDROID_VERSION_CODE must be a positive Android version code")
}
const applicationId = process.env.STARSEAFOLIO_ANDROID_APPLICATION_ID ?? "com.worldseed.starseafolio.migration"
if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/u.test(applicationId)) throw new Error("Invalid STARSEAFOLIO_ANDROID_APPLICATION_ID")
const native = join(repository, "android/native")
if (!debug && !options.includes("--prepare-only") && !options.includes("--check")) {
  for (const name of ["STARSEAFOLIO_ANDROID_KEYSTORE", "STARSEAFOLIO_ANDROID_KEYSTORE_PASSWORD", "STARSEAFOLIO_ANDROID_KEY_ALIAS", "STARSEAFOLIO_ANDROID_SIGNING_CERT_SHA256"]) {
    if (!process.env[name]) throw new Error(`${name} is required for migration APK builds`)
  }
  if (!existsSync(process.env.STARSEAFOLIO_ANDROID_KEYSTORE)) throw new Error("Android migration signing keystore does not exist")
}
const expectedFingerprint = process.env.STARSEAFOLIO_ANDROID_SIGNING_CERT_SHA256?.replaceAll(":", "").toLowerCase()
if (!debug && !options.includes("--prepare-only") && !options.includes("--check") && !/^[0-9a-f]{64}$/u.test(expectedFingerprint)) {
  throw new Error("Expected signing certificate SHA-256 must contain 64 hexadecimal characters")
}
const buildRoot = join(native, "build")
const web = join(repository, "common/web")
const env = { ...process.env, CI: "1", STARSEA_WEB_BASE: "/" }
const windows = process.platform === "win32"
const architectures = env.STARSEAFOLIO_ANDROID_ARCHITECTURES ?? "arm64-v8a"
if (!architectures.split(",").every((arch) => ["arm64-v8a", "x86_64"].includes(arch))) {
  throw new Error("STARSEAFOLIO_ANDROID_ARCHITECTURES supports arm64-v8a and x86_64")
}

const javaHome = env.JAVA_HOME ?? (env.PATH ?? env.Path ?? "").split(delimiter)
  .filter(Boolean).map((part) => join(part, windows ? "javac.exe" : "javac"))
  .filter(existsSync).map((javac) => dirname(dirname(javac)))[0]
if (javaHome) env.JAVA_HOME = javaHome
const jdk = (command) => javaHome ? join(javaHome, "bin", `${command}${windows ? ".exe" : ""}`) : command
const gradle = env.GRADLE_HOME ? join(env.GRADLE_HOME, "bin", windows ? "gradle.bat" : "gradle") : "gradle"
const runGradle = (args) => windows
  ? run("cmd.exe", ["/d", "/c", gradle, ...args], { cwd: native, env })
  : run(gradle, args, { cwd: native, env })
if (!options.includes("--prepare-only")) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || [
    join(env.LOCALAPPDATA ?? join(homedir(), "AppData/Local"), "Android/Sdk"),
    join(homedir(), "Android/Sdk"), join(homedir(), "Library/Android/sdk"),
  ].find(existsSync)
  if (!sdk) throw new Error("Android SDK missing; set ANDROID_HOME")
  env.ANDROID_HOME = resolve(sdk)
  env.ANDROID_SDK_ROOT = env.ANDROID_HOME
  for (const packageFile of ["platforms/android-35/android.jar", "ndk/26.1.10909125/source.properties", "cmake/3.22.1/source.properties"]) {
    if (!existsSync(join(env.ANDROID_HOME, packageFile))) throw new Error(`Missing Android SDK component: ${packageFile}`)
  }
  await run(jdk("java"), ["-version"], { env })
  await runGradle(["--version"])
}
if (options.includes("--check")) process.exit(0)

await mkdir(buildRoot, { recursive: true })
const stage = await mkdtemp(join(buildRoot, "workbench-"))
const payload = join(stage, "payload")
const assets = join(stage, "assets")
const resources = join(stage, "res")
await mkdir(payload)
await mkdir(assets)
await runCli(repository, "typescript", "tsc", ["-b", "common/backend", "common/web", "--pretty", "false"])
await runCli(web, "vite", "vite", ["build", "--mode", "android-apk", "--emptyOutDir", "--outDir", join(payload, "web")], env)
await build({
  entryPoints: [join(repository, "common/backend/src/bootstrap/http-entry.ts")],
  outfile: join(payload, "backend.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  banner: { js: 'import { createRequire as bundleCreateRequire } from "node:module"; const require = bundleCreateRequire(import.meta.url);' },
  external: ["better-sqlite3", "bufferutil", "utf-8-validate"],
})
await copyFile(join(native, "local-runtime.mjs"), join(payload, "local-runtime.mjs"))
await mkdir(join(payload, "licenses"))
await copyFile(join(repository, "common/backend/src/infrastructure/models/licenses/pi-MIT.txt"), join(payload, "licenses/pi-MIT.txt"))
await copyFile(join(repository, "common/backend/src/infrastructure/filesystem/vendor/opencode/LICENSE"), join(payload, "licenses/opencode.txt"))
await cp(join(repository, "common/packages/prompt-contracts/resources"), join(payload, "prompt-contracts/resources"), { recursive: true })
await cp(join(repository, "common/tools/nikowenku-archive"), join(payload, "nikowenku-archive"), { recursive: true })
await run(jdk("jar"), ["cMf", join(assets, "workbench.zip"), "-C", payload, "."], { env })
console.log(`Local workbench payload: ${payload}`)
if (options.includes("--prepare-only")) process.exit(0)

const nodeVersion = "v24.19.0"
const nodeSha256 = "79bb668d2063c3587751fc53ac6f8a9c413b6c0a456885ac3700e02396cd391b"
const verifyNodeArchive = async (archive) => {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if (hash.digest("hex") !== nodeSha256) throw new Error("Android Node archive SHA-256 mismatch")
}
const archive = resolve(env.STARSEAFOLIO_ANDROID_NODE_ARCHIVE ?? join(buildRoot, `android-libnode-${nodeVersion}.zip`))
if (!existsSync(archive) && !env.STARSEAFOLIO_ANDROID_NODE_ARCHIVE) {
  const upstream = `https://github.com/AtFlun/nodejs-mobile/releases/download/${nodeVersion}/android-libnode.zip`
  console.log(`Downloading pinned Android Node ${nodeVersion}`)
  const response = await fetch(upstream, { signal: AbortSignal.timeout(300_000) })
  if (!response.ok || response.body === null) throw new Error(`Android Node download failed (${response.status})`)
  const pending = join(stage, "android-libnode.zip")
  await pipeline(Readable.fromWeb(response.body), createWriteStream(pending))
  await verifyNodeArchive(pending)
  await rename(pending, archive)
}
await verifyNodeArchive(archive)
const launcherResources = join(resources, "mipmap-xxxhdpi")
await mkdir(launcherResources, { recursive: true })
await copyFile(join(repository, "common/renderer/src/assets/app-brand-icon.png"), join(launcherResources, "starsea_launcher.png"))
await run(jdk("jar"), ["xf", archive], { cwd: stage, env })
const nodeRoot = join(stage, "libnode")
const variant = debug ? "debug" : "release"
const gradleBuildRoot = options.includes("--isolated") ? join(stage, "gradle-build") : buildRoot
await runGradle([
  debug ? ":assembleDebug" : ":assembleRelease", "--no-daemon", "--console=plain",
  ...(options.includes("--isolated") ? [`-PstarseaBuildRoot=${gradleBuildRoot}`] : []),
  `-PstarseaVersion=${version}`, `-PstarseaVersionCode=${versionCode}`,
  `-PstarseaApplicationId=${applicationId}`,
  `-PstarseaAbis=${architectures}`, `-PnodeMobileRoot=${nodeRoot}`,
  `-PstarseaAssets=${assets}`, `-PstarseaResources=${resources}`,
])
const output = options.includes("--isolated") ? join(stage, "release") : join(repository, "android/mobile/release")
await mkdir(output, { recursive: true })
const artifact = join(output, `Starsea-Folio-${version}-Android-${debug ? "debug" : "migration"}.apk`)
const gradleOutput = join(gradleBuildRoot, "outputs", "apk", variant)
const metadata = JSON.parse(await readFile(join(gradleOutput, "output-metadata.json"), "utf8"))
const apk = metadata.elements?.[0]?.outputFile
if (metadata.elements?.length !== 1 || typeof apk !== "string") throw new Error("Gradle did not produce a single APK")
const unsignedArtifact = join(output, `.starsea-unsigned-${process.pid}.apk`)
await copyFile(join(gradleOutput, apk), unsignedArtifact)
const buildTools = join(env.ANDROID_HOME ?? join(homedir(), "AppData/Local/Android/Sdk"), "build-tools/35.0.0")
const aapt = join(buildTools, windows ? "aapt.exe" : "aapt")
const apksignerJar = join(buildTools, "lib", "apksigner.jar")
if (!existsSync(aapt) || !existsSync(apksignerJar)) throw new Error(`Android Build Tools are incomplete: ${buildTools}`)
const packageInfo = execFileSync(aapt, ["dump", "badging", unsignedArtifact], { encoding: "utf8" })
const builtPackage = /^package: name='([^']+)' versionCode='([^']+)'/mu.exec(packageInfo)
if (builtPackage?.[1] !== applicationId || Number(builtPackage[2]) !== versionCode) {
  throw new Error(`Unexpected APK identity: ${builtPackage?.[0] ?? "missing package metadata"}`)
}
const signingOutput = execFileSync(jdk("java"), ["-jar", apksignerJar, "verify", "--print-certs", unsignedArtifact], { encoding: "utf8" })
const actualFingerprint = /certificate SHA-256 digest: ([0-9a-f:]+)/iu.exec(signingOutput)?.[1]?.replaceAll(":", "").toLowerCase()
if (!actualFingerprint || (!debug && actualFingerprint !== expectedFingerprint)) {
  throw new Error(`APK signing certificate mismatch: expected ${expectedFingerprint ?? "debug build"}, got ${actualFingerprint ?? "unknown"}`)
}
await rename(unsignedArtifact, artifact)
console.log(`APK package: ${applicationId}`)
console.log(`APK versionCode: ${versionCode}`)
console.log(`APK signer SHA-256: ${actualFingerprint}`)
console.log(`APK: ${artifact}`)
