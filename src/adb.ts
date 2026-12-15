import { invoke } from "@tauri-apps/api/core";

export interface Target { serial: string; transport_id: number | null; server_port: number }
export interface FrameSize { width: number; height: number }
export interface Device { target: Target; name: string; state: string; connection: string; endpoint?: string | null; product: string | null }
export interface SavedDevice { serial: string; name: string; connection: string; endpoint?: string; note?: string }
export const deviceHistoryKey = "adbtool-device-history";
export interface DeviceList { devices: Device[]; tracking: boolean; adb_version: string; adb_path: string; adb_from_path: boolean; server_port: number }
export interface Section { key: string; source: string; result: { ok: boolean; text: string; error: string } }
export interface DeviceInfo { permission: "shell" | "su" | "adbd"; su_available: boolean; sections: Section[] }
export interface AndroidApp { package: string; component: string | null; system: boolean; user_id: number; enabled: boolean; can_toggle: boolean }
export interface AppMetadata {
  label: string | null;
  png: string | null;
  version_name: string | null;
  version_code: string | null;
  first_install_time: number | null;
  last_update_time: number | null;
  min_sdk: number | null;
  target_sdk: number | null;
}
export interface AppStorage {
  app_bytes: number | null; data_bytes: number | null; cache_bytes: number | null;
  total_bytes: number | null; apk_bytes: number | null; warning: string | null;
}
export interface Entry { name: string; kind: "file" | "dir" | "link"; size: number | null; modified: number | null }

export const request = invoke;
const pendingConnections = new Map<string, Promise<string>>();

export function connectWireless(address: string, serverPort?: number) {
  const key = address.toLowerCase();
  const pending = pendingConnections.get(key);
  if (pending) return pending;
  const result = request<string>("connect_device", { address, pairingCode: null, serverPort })
    .finally(() => pendingConnections.delete(key));
  pendingConnections.set(key, result);
  return result;
}
export const targetKey = ({ serial, transport_id, server_port }: Target) => `${server_port}|${serial}|${transport_id ?? ""}`;
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function formatAddress(host: string, port: string) {
  const address = host.trim();
  return `${address.includes(":") && !address.startsWith("[") ? `[${address}]` : address}:${port.trim()}`;
}

export function quickAddress(host: string, port: string) {
  const address = host.trim();
  const pasted = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address);
  return formatAddress(pasted?.[1] ?? address, port.trim() || pasted?.[2] || "5555");
}

export function readDeviceHistory(raw: string | null): SavedDevice[] {
  try {
    const items: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(items) ? items.filter((item): item is SavedDevice => item != null &&
      typeof item.serial === "string" && !!item.serial && typeof item.name === "string" &&
      typeof item.connection === "string" && (item.endpoint == null || typeof item.endpoint === "string") && (item.note === undefined || typeof item.note === "string")) : [];
  } catch { return []; }
}

export function wirelessAddress(serial: string, endpoint?: string | null) {
  for (const value of [serial, endpoint]) {
    if (!value || value.length > 255) continue;
    const match = /^(?:[a-z0-9_][a-z0-9_.-]*|\[[0-9a-f:.]+(?:%[a-z0-9_.-]+)?\]):(\d{1,5})$/i.exec(value);
    if (match && +match[1] > 0 && +match[1] <= 65535) return value;
  }
  return "";
}

export function startupConnections(history: SavedDevice[], live: Device[]) {
  const seen = new Set<string>();
  for (const d of live) {
    if (d.state === "offline") continue;
    seen.add(d.target.serial.toLowerCase());
    if (d.endpoint) seen.add(d.endpoint.toLowerCase());
  }
  const queue = [];
  for (const item of history) {
    if (item.connection !== "Wi-Fi") continue;
    const address = wirelessAddress(item.serial, item.endpoint);
    const keys = [item.serial, item.endpoint || address, address].map(key => key.toLowerCase());
    if (!address || keys.some(key => seen.has(key))) continue;
    keys.forEach(key => seen.add(key));
    queue.push({ item, address });
  }
  return queue;
}

export function rememberDevices(history: SavedDevice[], devices: Device[]): SavedDevice[] {
  const saved = new Map(history.map((entry) => [entry.serial, entry]));
  let changed = false;
  for (const device of devices) {
    if (device.state !== "device") continue;
    const serial = device.target.serial;
    // Connecting a wireless-debugging service by IP may change its ADB serial.
    let previous = saved.get(serial);
    if (!previous && device.connection === "Wi-Fi" && device.endpoint) {
      previous = history.find(item => item.connection === "Wi-Fi" && item.endpoint === device.endpoint &&
        (item.serial.includes("._adb") || serial.includes("._adb")) &&
        (item.serial === device.endpoint || serial === device.endpoint) &&
        !devices.some(d => d.target.serial === item.serial));
      if (previous) saved.delete(previous.serial);
    }
    const endpoint = device.endpoint ?? previous?.endpoint;
    if (previous?.serial === serial && previous.name === device.name && previous.connection === device.connection && previous.endpoint === endpoint) continue;
    saved.set(serial, { ...previous, serial, name: device.name, connection: device.connection, ...(endpoint && { endpoint }) });
    changed = true;
  }
  return changed ? [...saved.values()] : history;
}

export function devicesWithHistory(live: Device[], history: SavedDevice[]): Device[] {
  const notes = new Map(history.map((entry) => [entry.serial, entry.note]));
  const onlineOrDiscovered = new Set(live.map((device) => device.target.serial));
  return [
    ...live.map((device) => ({ ...device, name: notes.get(device.target.serial) || device.name })),
    ...history.filter((entry) => !onlineOrDiscovered.has(entry.serial)).map((entry) => ({
      target: { serial: entry.serial, transport_id: null, server_port: 0 },
      name: entry.note || entry.name, connection: entry.connection, ...(entry.endpoint && { endpoint: entry.endpoint }), state: "offline", product: null,
    })),
  ];
}

export const deviceSorts = { online: "在线优先", name: "设备名称", connection: "连接方式" };
export type DeviceSort = keyof typeof deviceSorts;

const nameOrder = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
export function sortDevices(devices: Device[], order: DeviceSort) {
  const rank = (d: Device) => d.state === "device" ? 0 : d.state === "offline" ? 2 : 1;
  return [...devices].sort((a, b) => {
    if (order === "online" && rank(a) !== rank(b)) return rank(a) - rank(b);
    if (order === "connection" && a.connection !== b.connection) return nameOrder.compare(a.connection, b.connection);
    return nameOrder.compare(a.name, b.name) || nameOrder.compare(targetKey(a.target), targetKey(b.target));
  });
}

export function canDisconnect(device: Device) {
  return device.connection === "Wi-Fi" && device.target.server_port > 0;
}

export const mirrorQualityOptions = {
  maxSize: [480, 720, 1024, 1280, 1600, 1920, 0],
  videoBitRate: [500_000, 1_000_000, 2_000_000, 3_000_000, 5_000_000, 8_000_000, 12_000_000],
  maxFps: [15, 24, 30, 45, 60],
};
export const defaultMirrorQuality = { maxSize: 1600, videoBitRate: 5_000_000, maxFps: 60 };
export type MirrorQuality = typeof defaultMirrorQuality;
export const mirrorQualityKey = "adbtool-mirror-quality";

export function readMirrorQuality(raw: string | null): MirrorQuality {
  try {
    const values = JSON.parse(raw ?? "null") as Partial<MirrorQuality> | null;
    if (!values) return defaultMirrorQuality;
    const quality = { ...defaultMirrorQuality };
    for (const key of Object.keys(quality) as (keyof MirrorQuality)[]) {
      const value = values[key];
      if (typeof value === "number" && mirrorQualityOptions[key].includes(value)) quality[key] = value;
    }
    return quality;
  } catch { return defaultMirrorQuality; }
}

export const deviceState = (state: string) => ({
  device: "在线", unauthorized: "待授权", offline: "离线", "no permissions": "权限不足",
  recovery: "恢复模式", sideload: "侧载模式", bootloader: "引导模式", connecting: "连接中",
}[state] ?? state);

export function parseProperties(text: string) {
  return Object.fromEntries(text.split("\n").flatMap((line) => {
    const match = /^\[([^\]]+)]\s*:\s*\[(.*)]\s*$/.exec(line);
    return match ? [[match[1], match[2]]] : [];
  }));
}

export function parseFields(text: string) {
  return Object.fromEntries(text.split("\n").flatMap((line) => {
    const index = line.indexOf(":");
    return index > 0 ? [[line.slice(0, index).trim(), line.slice(index + 1).trim()]] : [];
  }));
}

function kibibytes(value: string | undefined) {
  if (!value || !/^\d+$/.test(value)) return null;
  const size = Number(value) * 1024;
  return Number.isSafeInteger(size) ? size : null;
}

export function parseMemoryCapacity(text: string) {
  const fields = parseFields(text);
  const read = (key: string) => kibibytes(/^(\d+)\s+kB$/.exec(fields[key] ?? "")?.[1]);
  return { total: read("MemTotal"), available: read("MemAvailable"), free: read("MemFree") };
}

export function parseInternalStorage(text: string) {
  let shared: { total: number; available: number } | undefined;
  for (const line of text.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 6) continue;
    const [blocks, , free, , mount] = columns.slice(-5);
    if (!["/data", "/storage/emulated", "/storage/emulated/0", "/sdcard"].includes(mount)) continue;
    const total = kibibytes(blocks);
    const available = kibibytes(free);
    if (total == null || available == null || total === 0 || available > total) continue;
    if (mount === "/data") return { total, available };
    shared ??= { total, available };
  }
  return shared;
}

interface NetworkInterface {
  name: string;
  mac?: string;
  ipv4: string[];
  ipv6: string[];
  gateways: string[];
}

export function parseNetworkInterfaces(addresses: string, routes: string) {
  const interfaces = new Map<string, NetworkInterface>();
  let current: NetworkInterface | undefined;
  for (const line of addresses.split("\n")) {
    const header = /^\d+:\s+([^\s:]+):/.exec(line.trim());
    if (header) {
      const name = header[1].split("@")[0];
      current = name === "lo" ? undefined : { name, ipv4: [], ipv6: [], gateways: [] };
      if (current) interfaces.set(name, current);
    } else if (current) {
      const mac = /^\s*link\/ether\s+((?:[\da-f]{2}:){5}[\da-f]{2})(?=\s|$)/i.exec(line)?.[1];
      if (mac && mac !== "00:00:00:00:00:00") current.mac = mac;
      const ip = /^\s*inet(6?)\s+([^\s/]+)/.exec(line);
      if (ip) (ip[1] ? current.ipv6 : current.ipv4).push(ip[2]);
    }
  }
  for (const line of routes.split("\n")) {
    if (!/^\s*default\s/.test(line)) continue;
    const name = /\bdev\s+(\S+)/.exec(line)?.[1];
    const gateway = /\bvia\s+(\S+)/.exec(line)?.[1];
    const entry = name && interfaces.get(name);
    if (gateway && entry && !entry.gateways.includes(gateway)) entry.gateways.push(gateway);
  }
  return Array.from(interfaces.values()).filter(({ mac, ipv4, ipv6, gateways }) => mac || ipv4.length || ipv6.length || gateways.length);
}

export function outputOf(info: DeviceInfo | undefined, key: string) {
  const section = info?.sections.find((item) => item.key === key);
  return section?.result.ok ? section.result.text : "";
}

export function bytes(value: number | null) {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  const unit = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** unit).toFixed(1)} ${["B", "KB", "MB", "GB"][unit]}`;
}

export function remoteJoin(path: string, name: string) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error("文件名不能包含斜杠，也不能是 . 或 ..");
  }
  return `${path.replace(/\/+$/, "")}/${name}`;
}

export function appLabel(packageName: string, deviceLabel?: string | null) {
  const name = deviceLabel?.trim();
  if (name && name !== packageName) return name;
  const labels: Record<string, string> = {
    "com.android.settings": "设置",
    "com.android.documentsui": "文件",
    "com.google.android.documentsui": "文件",
    "com.android.camera2": "相机",
    "com.google.android.GoogleCamera": "相机",
    "com.google.android.calculator": "计算器",
    "com.android.calculator2": "计算器",
    "com.google.android.deskclock": "时钟",
    "com.android.deskclock": "时钟",
    "com.android.chrome": "Chrome",
    "com.pico.browser": "Pico 浏览器",
  };
  return labels[packageName] ?? packageName;
}
export function scrcpyVirtualDisplayId(line: string) {
  return /^\[server\] INFO: New display: .+ \(id=([1-9]\d*)\)$/.exec(line.trim())?.[1];
}
