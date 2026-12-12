# StarseaFolio Mobile（Android）

手机工作台预览与 Windows 复用 `common/renderer`，通过同一套 `ClientRequest` / `ClientResponse` 访问当前本地后端。旧 Expo 精简界面保留作原生迁移参考，不再是默认 Web 预览。

## 安装

共享工作台预览只需仓库根目录的 pnpm 依赖。本目录的 Expo 原生壳**不在**根 workspace 的默认 `pnpm -r` 里，原生联调时另行安装：

```bash
# 仓库根
pnpm --filter @starseafolio/contracts build

cd android/mobile
npm ci
```

## 运行

```bash
cd android/mobile
npm install
```

### 电脑浏览器调试（推荐）

```bash
npm run web
```

也可在仓库根目录运行 `corepack pnpm dev:android`，打开 `http://localhost:8081/`。

启动命令先构建当前后端，再启动本机 HTTP 后端和共享工作台；使用桌面版的本地书库与当前共享 Markdown 规则，避免旧远端服务缺少新接口。后端仅绑定本机，浏览器经开发代理访问；临时认证由启动脚本管理。

预览具备讨论、章节列表、卷与章节详情、草稿版本、目录、写作设置、任务与图谱等共享界面。开发预览使用电脑书库。独立 APK 使用手机上的独立书库。

### 手机 Expo Go

```bash
npx expo start
```

用 Expo Go 扫码联调旧原生壳。其界面尚未接入新的共享工作台，不用于验收手机功能完整性。需要看旧 Web 界面时使用 `npm run web:legacy`。

### 本地 APK 打包

安装 Node.js 22、JDK 17、Gradle 8.10.2 和 Android SDK（API 35、Build Tools 35.0.0、NDK 26.1.10909125、CMake 3.22.1）。设置 `JAVA_HOME`、`ANDROID_HOME`，将 Gradle 加入 `PATH` 或设置 `GRADLE_HOME`，并接受 SDK 许可。在仓库根目录执行：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm package:apk --check
corepack pnpm package:apk
```

脚本从 `android/native/` 打包共享工作台和本机后端。首次构建需要下载 Maven 依赖和锁定版本的 Android Node.js 库。可通过 `STARSEAFOLIO_ANDROID_NODE_ARCHIVE` 指定已下载的运行库 ZIP，构建时仍会校验 SHA-256。

产物为 `android/mobile/release/Starsea-Folio-0.0.1-Android-migration.apk`，默认支持 Android 11 及以上的 ARM64 设备。可设置 `STARSEAFOLIO_ANDROID_ARCHITECTURES=arm64-v8a,x86_64` 增加模拟器架构。`--debug` 生成使用本机调试证书的调试包，`--prepare-only` 仅生成内置资源包。调试包不是迁移版发布密钥签署的 APK，安装它前先确认手机上没有相同应用 ID 的另一版本。

迁移版 APK 使用独立应用 ID `com.worldseed.starseafolio.migration`，可与已有 `com.worldseed.mobile` 应用并存。先保留旧应用，在旧应用书架逐本「导出 ZIP」，再在迁移版主书架「从 ZIP 恢复书籍」；确认新版本中的作品、章节、草稿和设定均能打开后，再自行决定是否卸载旧版。不要先卸载旧版或清除数据：本机书库保存在应用私有目录，卸载会删除其中尚未导出的数据。迁移版后续更新必须使用同一固定发布密钥且版本号递增。

发布 APK 使用固定 PKCS#12 密钥。打包前设置 `STARSEAFOLIO_ANDROID_KEYSTORE`（密钥文件路径）、`STARSEAFOLIO_ANDROID_KEYSTORE_PASSWORD`、`STARSEAFOLIO_ANDROID_KEY_ALIAS`；可用 `STARSEAFOLIO_ANDROID_KEY_PASSWORD` 指定独立私钥密码。打包通过 `STARSEAFOLIO_ANDROID_SIGNING_CERT_SHA256` 校验产物的 SHA-256 证书指纹，不匹配时拒绝交付。设置 `STARSEAFOLIO_ANDROID_VERSION_CODE` 为递增整数；首次迁移版从 `STARSEAFOLIO_ANDROID_VERSION_CODE=177` 开始；GitHub Actions 以发布流水线分配的单调递增 `buildNumber` 作为 APK 版本号。调试包仍使用本机调试签名，仅供开发，不可作为发布更新包。

## 目前的平台差异

创作台随应用启动，书库、Markdown 和章节草稿在本机读写，无需填写 Worldseed 服务地址或令牌。外部 AI 模型仍需使用提供商的地址、密钥和网络。Android 目前不提供桌面 Bash 工具和独立 Node CLI，原作资料的内置 CLI 路径仍待适配。

## 相关文档

- 平台目录与迁移边界：[平台源码目录](../../docs/platform-source-layout.md)
- 当前 HTTP 运行方式：[服务端部署](../../docs/deploy-server-android.md)
