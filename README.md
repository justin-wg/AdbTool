<p align="center">
  <img src="./src-tauri/icons/icon.png" width="88" alt="AdbTool icon">
</p>

<h1 align="center">AdbTool</h1>

<p align="center">A desktop ADB toolkit for Windows and macOS. Connect Android devices, mirror and control screens, inspect APKs, and transfer files.</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://github.com/justin-wg/AdbTool/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/justin-wg/AdbTool?style=flat-square"></a> <a href="https://github.com/justin-wg/AdbTool/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/justin-wg/AdbTool/total?style=flat-square"></a></p>

<p align="center"><a href="#screenshots">Screenshots</a> · <a href="#features">Features</a> · <a href="#download">Download</a> · <a href="#connect-a-device">Connect a device</a> · <a href="#build-from-source">Build from source</a></p>

## Why I built AdbTool

I started this project because I wanted an ADB tool that fit the way I work. I tried Escrcpy and other tools like it, but I never felt quite at home with them. Take the row of buttons below the device screen in Escrcpy. I recognize the ones I use most, but for the others I sometimes have to hover for a moment to find out what they do. (I don’t mean that as a criticism of Escrcpy’s design.) So I decided to build an ADB tool around my own habits. Since I’m a software developer, it may include quite a few features that most people will never need. I still hope you’ll find it comfortable to use, too.

## Screenshots

The device overview puts battery level, free storage, memory, and network addresses on one screen. These screenshots show the current main branch with sample device data and English translations of the interface labels. The desktop release is in Simplified Chinese. Select an image to see it at full size.

[![Device overview for a sample Pixel 8 connected over USB, with a second device connected over Wi-Fi](./docs/screenshots/en/overview.png)](./docs/screenshots/en/overview.png)

| File manager | Live control | Android services |
| --- | --- | --- |
| [![Download selected in blue, with the pointer over DCIM in gray](./docs/screenshots/en/files.png)](./docs/screenshots/en/files.png) | [![Mirroring toolbar with visible Notifications, Save screenshot, and More actions labels](./docs/screenshots/en/mirror-tools.png)](./docs/screenshots/en/mirror-tools.png) | [![Service list showing a refresh error above two previously loaded records](./docs/screenshots/en/services.png)](./docs/screenshots/en/services.png) |
| Download stays selected when you hover over DCIM. | Open notifications or save a screenshot from the main window. | If a refresh fails, the last service list stays visible with the error. |

| Mirroring quality | Command reference |
| --- | --- |
| [![Mirroring settings with resolution, bitrate, and frame rate controls](./docs/screenshots/en/mirror-quality.png)](./docs/screenshots/en/mirror-quality.png) | [![Dark-themed command reference with a dumpsys battery example and parameter descriptions](./docs/screenshots/en/commands.png)](./docs/screenshots/en/commands.png) |
| Pick a preset for a slow connection, or tune each setting yourself. | Look up a command’s arguments and copy an example for the selected device. |

## Features

- **Multiple devices over USB or Wi-Fi.** Discover devices on the local network, pair with a code, or connect by IP and port. Rename or remove saved devices and sort the list by status, name, or connection type.
- **Wi-Fi reconnection.** AdbTool tries each saved offline address once at startup. If a connected device drops out, it retries up to three times. Reconnect immediately or stop retries from the device page. Manually disconnected devices stay disconnected until you reconnect them or restart AdbTool.
- **Device overview.** See Android and hardware details, battery and display information, network addresses, and total and available storage and memory. Export device information as JSON. Queries use available ADB permissions, with optional `su` on devices that grant it.
- **App management.** See installed app names, icons, package IDs, versions, and storage usage when available. Launch apps, export APKs, clear app data, or uninstall with the option to retain data. Enable or disable eligible system apps.
- **APK installation.** Drop an APK anywhere inside the dashed area or choose a file. New packages install immediately. For an existing package, review the installed and incoming version names and codes, inspect the manifest, and confirm before replacing it.
- **Files and storage analysis.** Drop files to upload, double-click to preview, and edit supported text files. Select multiple items to rename, download, or delete them together. See which apps and directories use the most storage.
- **Large lists and layout.** Scroll through apps and files without paging. Drag the edge of the device sidebar to resize it or double-click to reset it. The app remembers your sidebar width and main window size.
- **Live mirroring and control.** Record the mirror to a local MP4 (video only), use your mouse and keyboard, take screenshots, and send Android navigation, power, and volume controls. Adjust resolution, bitrate, and frame rate for your connection. Pop the mirror out into a window sized to the screen's aspect ratio, with controls that appear at the edges. Open eligible apps in separate virtual-display windows. Reboot or shut down from the device toolbar where supported.
- **ADB command reference.** Browse command syntax, parameter explanations, and copyable examples. Availability checks reflect the connected device's Android version, tools, and permissions.
- **Android services.** Browse declared services and see which are running in the foreground or background. Start or stop individual services where Android permits it.
- **Themes.** Follow the system appearance or choose light or dark mode and a color accent.

## Download

Get the current builds from [GitHub Releases](https://github.com/justin-wg/AdbTool/releases/latest).

| Platform | Package | How to run |
| --- | --- | --- |
| macOS 13.3 or later, Apple Silicon | `AdbTool-<version>-macos-arm64.dmg` | Open the disk image and drag the app into Applications. |
| Windows x86 or x64, installer | `AdbTool-<version>-windows-<arch>-setup.exe` | Choose your Windows architecture. Setup downloads and installs the Microsoft Edge WebView2 Runtime if it is missing. Internet access is required for that step. |
| Windows x86 or x64, portable | `AdbTool-<version>-windows-<arch>-portable.exe` | Run the EXE directly on a system with the WebView2 Runtime. On a clean system, use the installer or install Microsoft's Evergreen Runtime first. |

AdbTool uses ADB from your system `PATH` when available and falls back to its bundled copy. The status bar shows the active ADB version and source.

Starting with v0.1.26, the app checks the latest stable GitHub Release on launch. Click the version in the status bar to check again or download an update for your platform. On Windows, choose the installer or portable executable. From v0.1.28, choosing the macOS update downloads and verifies the DMG, replaces the installed app and relaunches it. The first upgrade from v0.1.26 or v0.1.27 requires opening the downloaded DMG once. Starting with v0.1.29 on Windows, selecting the installer verifies its size and SHA-256, launches setup and closes the app. Setup shows progress and reopens the app when finished. Portable updates are saved in Downloads for manual replacement. The Windows installer and portable builds share one running instance per desktop session. If the check or download fails, the app displays a link to the release page. To upgrade from v0.1.25, download the first update from [GitHub Releases](https://github.com/justin-wg/AdbTool/releases/latest).

## Connect a device

1. Enable developer options and USB debugging or wireless debugging on the Android device.
2. For USB, plug in the device and accept the debugging prompt. For Wi-Fi, use **Connect device → LAN discovery** to find devices, or enter an address directly. Direct connections use port `5555` if you omit the port. Use the separate port shown on Android's pairing screen when pairing manually.
3. Select the device to open its overview. Features such as private app storage, service controls, and virtual displays depend on Android version, device support, and granted permissions.

## Build from source

Use Node.js 22.18 or later and a current stable Rust toolchain. Install Xcode Command Line Tools on macOS, or the MSVC C++ build tools and WebView2 Runtime on Windows. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run prepare:adb
npm run prepare:scrcpy
npm run tauri dev
```

To check the code and build a release for the host platform:

```sh
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri build
```

The macOS disk image is under `src-tauri/target/release/bundle/dmg/`.

On Windows, use the MSVC x86 and x64 C++ build tools. Build both targets with these commands.

```sh
rustup target add i686-pc-windows-msvc x86_64-pc-windows-msvc
npm run tauri build -- --target i686-pc-windows-msvc
npm run tauri build -- --target x86_64-pc-windows-msvc
```

Each target writes the portable `adbtool.exe` to `src-tauri/target/<target>/release/` and the installer to its `bundle/nsis/` subdirectory. The loader included in the portable application opens an installed WebView2 Runtime. [Microsoft WebView2 download](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)

For app updates, publish a stable GitHub Release tagged `vX.Y.Z`. Upload the files using the names in the download table, then publish the release as Latest. To serve the updater built into v0.1.26, also upload a copy of each portable EXE under its legacy name, `AdbTool-<version>-windows-<arch>.exe`. Newer updaters prefer the `-portable` name. The app checks the size and SHA-256 digest reported by GitHub for each asset.

## Third-party components

- **Screen mirroring** uses scrcpy 3.3.3 and Tango ADB. The scrcpy license is included in the repository. [scrcpy v3.3.3](https://github.com/Genymobile/scrcpy/releases/tag/v3.3.3) · [License](./public/vendor/LICENSE-scrcpy.txt) · [Tango](https://tangoadb.dev/scrcpy/)
- **Bundled ADB** comes from Android SDK Platform-Tools. The build script downloads the platform-specific copy, verifies the archive checksum, and keeps its third-party notices. [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools)

## License

AdbTool’s original source code is licensed under the GNU General Public License, version 3 only (SPDX `GPL-3.0-only`). Third-party components retain their own licenses. [Project license](./LICENSE) · [Third-party license review](./docs/third-party-licenses.md)
