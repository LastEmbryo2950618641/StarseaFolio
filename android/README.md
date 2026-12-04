# Android 平台

`native/` 是独立 APK 的原生入口，内置共享工作台、Node.js 后端和 SQLite。手机直接打开创作台，书库和草稿写入应用私有目录，无需输入 Worldseed 服务地址和令牌。`mobile/` 保留旧 Expo HTTP 客户端。

在仓库根目录运行 `corepack pnpm dev:android`，浏览器打开 `http://localhost:8081/`；手机与电脑同网时可打开终端打印的 Network 地址。预览使用本机桌面书库，不连接旧 VPS。

手机工作台有讨论、章节、目录、写作设置和工具入口；章节及卷详情以独立内容页显示。此预览需要电脑运行开发服务，尚不等同于独立 APK。

启动预览后运行 `corepack pnpm verify:mobile-workbench-dom`，会在 320、390、840 和 1366 像素宽度下检查书库、设置、目录文件、卷与章节详情、任务面板和导航；检查会拦截生成及内容写入请求。结果与截图位于 `output/mobile-workbench/`。

运行方式见 [mobile/README.md](mobile/README.md)。共享源码及本地 APK 的迁移边界见 [平台源码目录](../docs/platform-source-layout.md)。

运行 `corepack pnpm package:apk` 构建独立 APK，产物位于 `android/mobile/release/`。需要 JDK 17、Gradle 8.10.2 和 Android SDK，具体选项见 [打包说明](mobile/README.md#本地-apk-打包)。手动写作与本地读写可离线进行。调用外部 AI 模型、检索原作等在线能力需要网络。
