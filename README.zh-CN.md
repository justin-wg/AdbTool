<p align="center">
  <img src="./src-tauri/icons/icon.png" width="88" alt="ADB 工具集图标">
</p>

<h1 align="center">AdbTool · ADB 工具集</h1>

<p align="center">面向 Windows 和 macOS 的桌面 ADB 工具集。连接 Android 设备，投屏控制、预览 APK、管理应用和传输文件。</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><a href="https://github.com/justin-wg/AdbTool/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/justin-wg/AdbTool?style=flat-square"></a> <a href="https://github.com/justin-wg/AdbTool/releases"><img alt="下载次数" src="https://img.shields.io/github/downloads/justin-wg/AdbTool/total?style=flat-square"></a></p>

<p align="center"><a href="#界面截图">界面截图</a> · <a href="#功能">功能</a> · <a href="#下载">下载</a> · <a href="#连接设备">连接设备</a> · <a href="#源码构建">源码构建</a></p>

## 为什么做 AdbTool

这个项目开始的初衷其实为了创造一个更符合自己使用习惯的adb 工具，在使用了诸如 Escrcpy 以及其他同类软件时，始终觉得不顺手，比如 Escrcpy 中设备底部那一系列的按钮，除了常见的几个按钮，其他的我可能需要悬停一会我才能知道按钮是做什么的（并没有贬低 Escrcpy 的设计）。所以就按照自己的想法做一个更符合自己使用习惯的一个 adb 工具，当然，因为我本身是一个软件开发者，里面可能附带很多可能大部分人都用不上的功能，但仍希望它也能成为你觉得顺手的工具。

## 界面截图

连上设备，首页就能看到电量、剩余存储、可用内存和网络地址。以下截图来自当前 main 分支，使用示例设备数据，点击图片可查看原图。

[![设备信息首页，当前选中通过 USB 连接的示例 Pixel 8，侧栏还有一台通过 Wi-Fi 连接的平板](./docs/screenshots/overview.png)](./docs/screenshots/overview.png)

| 文件管理 | 实时控制 | 设备服务 |
| --- | --- | --- |
| [![Download 以蓝色选中，鼠标经过的 DCIM 显示灰色底色](./docs/screenshots/files.png)](./docs/screenshots/files.png) | [![投屏主窗口右侧工具栏直接显示通知栏、保存截图和更多操作](./docs/screenshots/mirror-tools.png)](./docs/screenshots/mirror-tools.png) | [![服务列表上方显示刷新错误，下方保留上次读取的两条记录](./docs/screenshots/services.png)](./docs/screenshots/services.png) |
| 鼠标移到 DCIM 时，Download 仍是当前操作对象。 | 在主窗口直接展开通知栏或保存截图。 | 刷新失败时，可以查看错误原因和上次读到的服务。 |

| 投屏画质 | 命令手册 |
| --- | --- |
| [![投屏画质设置，可调整分辨率上限、视频码率和帧率](./docs/screenshots/mirror-quality.png)](./docs/screenshots/mirror-quality.png) | [![深色主题的命令手册，显示 dumpsys battery 示例及参数说明](./docs/screenshots/commands.png)](./docs/screenshots/commands.png) |
| 网络慢时可一键选「弱网」，也可以单独调整每个参数。 | 忘了参数怎么写？选中命令，就能查用法、复制适用于当前设备的示例。 |

## 功能

- **USB 和 Wi-Fi 多设备管理。** 自动发现局域网中开启无线调试的设备，支持配对码配对，也可输入 IP 和端口直接连接。可为设备添加备注、删除记录，按在线状态、名称或连接方式排序。
- **Wi-Fi 重连。** 启动时对已保存的离线地址各尝试连接一次。已连接的设备意外掉线后，最多自动重试三次，可在设备页立即重连或停止重试。手动断开后，本次运行期间不会主动回连。
- **设备概览。** 查看 Android 版本、硬件、电池、屏幕、网络地址，以及存储和内存的总量及可用量。支持导出 JSON，并可在设备授权时通过 `su` 查询更多信息。
- **应用管理。** 查看设备上的应用名称、图标、包名、版本和可读取的空间占用。支持启动应用、导出 APK、清除应用数据，以及保留数据或清除数据卸载。符合条件的系统应用可停用或重新启用。
- **APK 安装。** 将 APK 拖入虚线框内任意位置，或点击选择文件。新应用直接安装；设备已有同包名应用时，会展示设备版本和待安装版本的名称、版本代码及 Manifest，确认后才安装。
- **文件管理和存储分析。** 支持拖拽上传、双击预览、编辑文本文件，多选后可批量重命名、下载和删除。按应用和目录分析空间占用。
- **连续滚动和布局记忆。** 应用列表和文件列表支持连续滚动，无需翻页。拖动设备栏右侧的分隔线可调整宽度，双击恢复默认。下次启动会恢复设备栏宽度和主窗口大小。
- **实时投屏和控制。** 可将当前投屏画面直接录制为电脑上的 MP4（仅视频）。用鼠标键盘操作 Android，支持截图、返回、主页、电源和音量等操作。可按网络状况调整分辨率、码率和帧率。镜像可按屏幕比例弹出，鼠标移到窗口边缘时显示工具栏。兼容设备上的应用可在独立窗口运行，设备工具栏也提供关机和重启操作。
- **ADB 命令手册。** 查看命令用途、参数说明和可复制示例。根据已连接设备的 Android 版本、工具和权限检查可用性。
- **Android 服务。** 查看已声明的服务及运行状态，区分正在运行的前台与后台服务。Android 权限允许时可启动或停止服务。
- **多种主题。** 支持跟随系统、浅色和深色模式，并可切换主题色。

## 下载

在 [GitHub Releases](https://github.com/justin-wg/AdbTool/releases/latest) 下载当前版本。

| 平台 | 发布包 | 使用方式 |
| --- | --- | --- |
| macOS 13.3 及以上，Apple 芯片 | `AdbTool-<version>-macos-arm64.dmg` | 打开磁盘映像，将应用拖到「应用程序」。 |
| Windows x86、x64 安装版 | `AdbTool-<version>-windows-<arch>-setup.exe` | 按 Windows 位数选择安装包。如果缺少 WebView2 Runtime，安装器会联网下载并安装。 |
| Windows x86、x64 单文件便携版 | `AdbTool-<version>-windows-<arch>-portable.exe` | 已有 WebView2 Runtime 时直接运行。缺少时可使用安装版，或先安装微软 Evergreen Runtime。 |

AdbTool 启动时优先查找系统 `PATH` 中的 ADB，找不到时使用内置版本。状态栏可查看当前 ADB 的版本和来源。

从 v0.1.26 起，软件会在启动时检查 GitHub 的最新正式版。点击状态栏版本号可重新检查，或下载匹配当前平台的更新。Windows 可选择安装版或单文件版。从 v0.1.28 起，在 macOS 上选择「下载、安装并重启」会校验 DMG、替换当前应用并重新启动。从 v0.1.26 或 v0.1.27 首次升级时仍需手动打开一次 DMG。从 v0.1.29 起，Windows 安装版更新通过大小和 SHA-256 校验后会启动安装程序，随后退出当前应用。安装程序显示进度，完成后重新打开应用。单文件版更新保存到「下载」文件夹，供手动替换。Windows 安装版和单文件版在同一桌面会话中共用一个运行实例。检查或下载失败时会显示可点击的 Release 链接。v0.1.25 用户首次升级请从 [GitHub Releases](https://github.com/justin-wg/AdbTool/releases/latest) 下载。

## 连接设备

1. 在 Android 设备上打开开发者选项，启用 USB 调试或无线调试。
2. USB 连接后，在设备上确认调试授权。Wi-Fi 可通过「连接设备 → 局域网发现」查找设备，也可直接填写地址。直连省略端口时使用 `5555`。手动配对时填写 Android 配对弹窗中显示的配对端口。
3. 选择设备查看概览。应用私有存储、服务控制和应用独立窗口等功能取决于 Android 版本、设备支持和已授予的权限。

## 源码构建

使用 Node.js 22.18 或更高版本及当前稳定版 Rust。macOS 需要安装 Xcode Command Line Tools，Windows 需要 MSVC C++ 构建工具和 WebView2 运行时。[Tauri 环境要求](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
npm run prepare:adb
npm run prepare:scrcpy
npm run tauri dev
```

执行测试并构建当前平台的发布包：

```sh
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri build
```

macOS 磁盘映像生成在 `src-tauri/target/release/bundle/dmg/`。

在 Windows 上准备 MSVC 的 x86 和 x64 C++ 构建工具后，可分别构建两种架构。

```sh
rustup target add i686-pc-windows-msvc x86_64-pc-windows-msvc
npm run tauri build -- --target i686-pc-windows-msvc
npm run tauri build -- --target x86_64-pc-windows-msvc
```

单文件 `adbtool.exe` 生成在 `src-tauri/target/<target>/release/`，安装程序生成在该目录的 `bundle/nsis/` 子目录。单文件内置的 Loader 用于加载系统已有的 WebView2 Runtime。[微软 WebView2 下载页](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)

发布更新时，以 `vX.Y.Z` 为标签创建正式 Release，按下载表中的文件名上传各平台发布包，再将其发布为 Latest。为支持 v0.1.26 内置的更新器，请同时提供便携版的旧名副本 `AdbTool-<version>-windows-<arch>.exe`。新版更新器优先显示带 `-portable` 的文件。应用使用 GitHub 提供的附件大小和 SHA-256 摘要校验下载。

## 第三方组件

- **投屏**使用 scrcpy 3.3.3 和 Tango ADB。仓库附有 scrcpy 的许可证。[scrcpy v3.3.3](https://github.com/Genymobile/scrcpy/releases/tag/v3.3.3) · [许可证](./public/vendor/LICENSE-scrcpy.txt) · [Tango](https://tangoadb.dev/scrcpy/)
- **内置 ADB**来自 Android SDK Platform-Tools。构建脚本按平台下载并校验归档文件，同时保留第三方声明。[Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)

## 许可证

AdbTool 原创代码采用 GNU 通用公共许可证第 3 版（仅限此版本，SPDX 标识为 `GPL-3.0-only`）。第三方组件保留各自的许可证和署名。[项目许可证](./LICENSE) · [第三方许可证核对说明](./docs/third-party-licenses.md)
