import type { Target } from "./adb.ts";

export interface Guide {
  name: string;
  tool?: string;
  scope: "host" | "shell" | "root";
  description: string;
  usage: string;
  example: string;
  args: [string, string][];
  minApi?: number;
  target?: boolean;
  sensitive?: boolean;
}

export const guides: Guide[] = [
  { name: "pm list packages", tool: "pm", scope: "shell", description: "列出当前设备上的应用包名。", usage: "pm list packages [-3] [-s] [-f] [-d] [-e] [FILTER]", example: "pm list packages -3", args: [["-3", "只列第三方应用。"], ["-s", "只列系统应用。"], ["-f", "附带 APK 路径。"], ["-d / -e", "只列停用或启用的应用。"], ["FILTER", "按包名包含的字符串筛选。"]] },
  { name: "getprop", tool: "getprop", scope: "shell", description: "读取 Android 系统属性，如型号、版本、API 和 ABI。", usage: "getprop [NAME]", example: "getprop ro.build.version.sdk", args: [["NAME", "属性名。省略时列出当前权限可见的全部属性。"]] },
  { name: "dumpsys", tool: "dumpsys", scope: "shell", description: "查询 Android 系统服务运行状态。", usage: "dumpsys [-l] [SERVICE [ARGS…]]", example: "dumpsys battery", args: [["-l", "列出系统服务。"], ["SERVICE", "系统服务名，如 battery、display、meminfo。"], ["ARGS", "由所选服务定义的参数。"]] },
  { name: "wm size / density", tool: "wm", scope: "shell", description: "读取屏幕物理尺寸、覆盖尺寸或密度。", usage: "wm size | wm density", example: "wm size", args: [["size", "返回宽度和高度。"], ["density", "返回物理密度和覆盖密度（如有）。"]] },
  { name: "am start", tool: "am", scope: "shell", description: "启动一个允许由外部调用的 Android Activity。", usage: "am start [-W] [-a ACTION] -n COMPONENT", example: "am start -n com.android.settings/.Settings", args: [["-W", "等待启动返回结果。"], ["-a ACTION", "指定 Intent 操作，如 android.intent.action.VIEW。"], ["-n COMPONENT", "显式组件，写作 包名/Activity。"]], sensitive: true },
  { name: "input keyevent", tool: "input", scope: "shell", description: "发送 Android 系统按键。", usage: "input keyevent [--longpress] KEYCODE…", example: "input keyevent KEYCODE_HOME", args: [["--longpress", "发送长按。"], ["KEYCODE", "按键名或编号，如 KEYCODE_BACK、KEYCODE_VOLUME_UP。"]], sensitive: true },
  { name: "ip addr", tool: "ip", scope: "shell", description: "查看当前可读的网络接口和地址。", usage: "ip addr [show [dev IFACE]]", example: "ip addr show", args: [["show", "列出地址。"], ["dev IFACE", "限制到指定接口，如 wlan0。"]] },
  { name: "df", tool: "df", scope: "shell", description: "读取文件系统容量、占用和可用空间。", usage: "df [-k|-h] [PATH]", example: "df -k /sdcard", args: [["-k", "使用 1024 字节块。"], ["-h", "使用易读的容量单位。"], ["PATH", "只显示该路径所在的文件系统。"]] },
  { name: "logcat", tool: "logcat", scope: "shell", description: "读取当前权限可见的 Android 日志。", usage: "logcat [-d] [-b BUFFER] [-s FILTER…]", example: "logcat -d -b main", args: [["-d", "输出已有日志后退出。"], ["-b BUFFER", "选择日志缓冲区，如 main、system、crash。"], ["-s FILTER", "静默其他标签，仅保留指定标签和级别。"]] },
  { name: "screencap", tool: "screencap", scope: "shell", description: "捕获设备主屏幕。受保护的画面可能为空。", usage: "screencap [-p] [FILE]", example: "screencap -p /sdcard/screen.png", args: [["-p", "使用 PNG 格式。"], ["FILE", "终端上的设备路径。省略时输出到标准输出。"]], sensitive: true },
  { name: "cmd -l", tool: "cmd", scope: "shell", description: "枚举当前系统公开的 cmd 服务。", usage: "cmd -l | cmd SERVICE help", example: "cmd -l", args: [["-l", "列出服务。"], ["SERVICE help", "读取该服务实现提供的帮助。"]] },
  { name: "adb devices", scope: "host", description: "列出本机 ADB 服务识别的设备。", usage: "adb devices [-l]", example: "devices -l", args: [["-l", "附带型号、连接详情和 transport ID。"]] },
  { name: "adb pair", scope: "host", description: "用安卓无线调试页面提供的配对码建立信任。", usage: "adb pair HOST:PAIR_PORT", example: "pair 192.168.1.32:37521", minApi: 30, args: [["HOST", "设备在局域网中的地址。"], ["PAIR_PORT", "配对弹窗内的端口。连接端口可能不同。"], ["配对码", "在 adb 的交互提示中输入设备显示的六位码。"]] },
  { name: "adb connect", scope: "host", description: "连接已配对或已开启 TCP/IP 调试的设备。", usage: "adb connect HOST[:PORT]", example: "connect 192.168.1.32:5555", args: [["HOST", "设备地址。"], ["PORT", "设备的连接端口。传统 TCP/IP 模式常用 5555。"]] },
  { name: "adb push", scope: "host", target: true, description: "把本机上的文件或目录上传到设备。", usage: "adb -s SERIAL push [-a] LOCAL REMOTE", example: "push demo.txt /sdcard/Download/", args: [["SERIAL", "目标设备序列号。"], ["-a", "保留文件时间戳和模式（由设备支持）。"], ["LOCAL", "本机路径。"], ["REMOTE", "设备目标路径。已有文件可能被覆盖。"]], sensitive: true },
  { name: "adb pull", scope: "host", target: true, description: "从设备下载文件或目录。", usage: "adb -s SERIAL pull [-a] REMOTE [LOCAL]", example: "pull /sdcard/Download/demo.txt ./", args: [["SERIAL", "目标设备序列号。"], ["-a", "尝试保留文件时间戳和模式。"], ["REMOTE", "设备源路径。"], ["LOCAL", "本机目标目录或文件。"]] },
  { name: "adb install", scope: "host", target: true, description: "在设备上安装 APK。", usage: "adb -s SERIAL install [-r] [-t] [-g] APK", example: "install -r demo.apk", args: [["-r", "更新现有应用并保留其数据。"], ["-t", "允许安装测试 APK。"], ["-g", "授予应用运行时权限。"], ["APK", "本机 APK 文件路径。"]], sensitive: true },
  { name: "su -c id", scope: "root", description: "检查当前调试会话是否能以 Root 身份运行命令。", usage: "su -c COMMAND", example: "su -c 'id -u'", args: [["-c", "通过 su 执行单次命令。"], ["COMMAND", "待执行的完整命令。id -u 返回 0 表示获得 Root。"]], sensitive: true },
  { name: "adb uninstall", scope: "host", target: true, description: "卸载指定 Android 用户的应用。", usage: "adb uninstall --user USER_ID [-k] PACKAGE", example: "uninstall --user 0 -k com.example.app", args: [["--user USER_ID", "指定卸载对象所属的 Android 用户。"], ["-k", "保留此用户的应用数据和缓存。省略时会清除数据。"], ["PACKAGE", "应用包名，例如 com.example.app。"]], sensitive: true },
];

export function guideExample(guide: Guide, target?: Target) {
  const adb = target && target.server_port !== 5037 ? `adb -P ${target.server_port}` : "adb";
  const selector = target?.transport_id != null ? ` -t ${target.transport_id}` : " -s SERIAL";
  if (guide.scope === "host") return `${adb}${guide.target ? selector : ""} ${guide.example}`;
  return `${adb}${selector} shell ${guide.example}`;
}

export function availability(
  guide: Guide, api: number, probes: Record<string, boolean> | undefined,
  permission: string | undefined, adbReady: boolean, suAvailable: boolean | undefined,
) {
  if (guide.minApi && api && api < guide.minApi) return "Android 版本不支持";
  if (guide.scope === "host") {
    if (!adbReady) return "ADB 未就绪";
    return guide.target || guide.minApi ? "预期支持" : "电脑端可用";
  }
  if (guide.scope === "root") {
    if (suAvailable === false) return "未检测到 su";
    return permission === "su" ? "Root 已授权" : "需要 Root";
  }
  if (!probes || !guide.tool) return "待检测";
  return probes[guide.tool] ? "已检测到命令" : "设备未提供";
}
