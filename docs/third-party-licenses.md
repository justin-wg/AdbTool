# Third-party licenses

AdbTool's original source is licensed under [GPL-3.0-only](../LICENSE). The table records the dependency review against the v0.1.25 lockfiles and desktop builds. Upstream components retain their own licenses and copyright notices.

| Component | Terms and distribution details |
| --- | --- |
| React, React DOM, Tango ADB | MIT. Preserve the authors' copyright and license notices when distributing the bundled JavaScript. |
| Lucide React | ISC, with MIT notices for icons derived from Feather. The package's LICENSE includes both notices. |
| scrcpy 3.3.3, tinyh264, apk-info-axml 1.1.1 | Apache-2.0, compatible with GPLv3. Include the applicable license and attribution notices. The Android scrcpy server ships as a separate file. [scrcpy license](../public/vendor/LICENSE-scrcpy.txt) · [GNU compatibility notes](https://www.gnu.org/licenses/license-list.html#apache2) |
| Tauri and Rust dependencies | Tauri offers MIT or Apache-2.0. The 443 registry entries in Cargo.lock also include MPL-2.0 packages and packages with Unicode terms. For MPL-covered files shipped in the executable, preserve their notices and tell recipients how to obtain their corresponding source. The lockfile includes build tools and targets beyond the two release platforms. [Mozilla's MPL FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) |
| Android Platform-Tools | The macOS build includes adb 37.0.3. The Windows executable embeds adb 37.0.1, AdbWinApi.dll and AdbWinUsbApi.dll. Each build includes the upstream NOTICE.txt. The Android SDK agreement addresses redistribution and separately licensed open-source components in sections 3.4 and 3.5. [Platform-Tools terms](https://developer.android.com/tools/releases/platform-tools) · [AOSP Windows USB library definitions](https://android.googlesource.com/platform/development/+/3d6df7c6248470ced971787a888c60d9c0014b19/host/windows/Android.bp) |
| WebView2 | The Windows build uses the system WebView2 Runtime and statically links Microsoft's x64 loader through webview2-com-sys 0.39.1. The loader matches the one in Microsoft.Web.WebView2 1.0.3800.47. The SDK package contains Microsoft's BSD three-clause license and a third-party NOTICE.txt. [Microsoft SDK package](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47) · [Microsoft distribution guide](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution) |

Local MP4 recording in v0.1.30 uses mp4 0.14.0 by Alfred Gutierrez under the MIT license. [Bundled license](../public/vendor/LICENSE-mp4.txt)

Text editing in v0.1.31 uses encoding_rs 0.8.35 for GB18030. Its license is (Apache-2.0 OR MIT) AND BSD-3-Clause. The release notices archive includes the copyright statement and the Apache, MIT and WHATWG license texts.

The scrolling lists in v0.1.32 use @tanstack/react-virtual 3.14.34 and @tanstack/virtual-core 3.20.0 by Tanner Linsley under the MIT license. [Bundled license](../public/vendor/LICENSE-tanstack-virtual.txt)

## Binary distribution

The v0.1.25 release predates the project's GPL declaration. Its published materials include the application sources and build scripts, the scrcpy license and the ADB notices. A complete set of attributions for embedded components and their corresponding source or relinking materials still needs to be assembled for GPL binary distribution.

Two items warrant particular attention. The bundled macOS adb contains libusb implementation symbols and lists only system dynamic libraries. When redistributing it, identify the matching libusb source and fulfill the applicable LGPL relinking requirements. On Windows, account for the statically linked WebView2 loader when preparing Corresponding Source, and include the SDK notices with the distribution. [GNU guidance on static linking and LGPL](https://www.gnu.org/licenses/gpl-faq.html#LGPLStaticVsDynamic) · [GPLv3 source distribution terms](https://www.gnu.org/licenses/gpl-3.0.html#section6)
