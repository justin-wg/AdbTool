import { test } from "node:test";
import assert from "node:assert/strict";
import { appLabel, startupConnections, canDisconnect, sortDevices, defaultMirrorQuality, devicesWithHistory, parseInternalStorage, parseMemoryCapacity, parseNetworkInterfaces, parseProperties, quickAddress, readDeviceHistory, readMirrorQuality, rememberDevices, remoteJoin, scrcpyVirtualDisplayId } from "../src/adb.ts";
import { availability, guideExample, guides } from "../src/commands.ts";

test("device properties keep values intact and skip malformed lines", () => {
  assert.deepEqual(parseProperties("[ro.build.version.sdk]: [29]\r\n[ro.product.model]: [Pico Neo 3]\ninvalid"), {
    "ro.build.version.sdk": "29", "ro.product.model": "Pico Neo 3",
  });
});

test("internal storage prefers /data and does not sum duplicated mounts", () => {
  const shared = "/dev/fuse 4096 2048 2048 50% /storage/emulated\r\n";
  const data = "/dev/block/dm-4 8192 8192 0 100% /data\n";
  assert.deepEqual(parseInternalStorage(shared + data), { total: 8192 * 1024, available: 0 });
  assert.deepEqual(parseInternalStorage(shared), { total: 4096 * 1024, available: 2048 * 1024 });
  assert.equal(parseInternalStorage("tmpfs 8192 0 8192 0% /dev"), undefined);
});

test("memory keeps available and free values distinct and preserves zero", () => {
  assert.deepEqual(parseMemoryCapacity("MemTotal: 4096 kB\r\nMemFree: 256 kB\r\nMemAvailable: 0 kB\r\n"),
    { total: 4194304, available: 0, free: 262144 });
  assert.deepEqual(parseMemoryCapacity("MemTotal: 4096 kB\nMemFree: 64 kB\nMemAvailable: unavailable"),
    { total: 4194304, available: null, free: 65536 });
});

test("network information keeps interface addresses and default gateways separate", () => {
  const addresses = `1: lo: <LOOPBACK,UP>
    inet 127.0.0.1/8 scope host lo
2: wlan0: <UP>
    link/ether 7a:00:11:22:33:44 brd ff:ff:ff:ff:ff:ff
    inet 192.0.2.20/24 scope global wlan0
    inet6 2001:db8::20/64 scope global
    inet6 fe80::20/64 scope link
3: tun0@NONE: <UP>
    inet 100.64.0.20/32 scope global tun0
4: dummy0: <DOWN>
    link/ether 00:00:00:00:00:00 brd ff:ff:ff:ff:ff:ff`;
  const route = "default via 192.0.2.1 dev wlan0 proto dhcp\n192.0.2.0/24 dev wlan0\ndefault dev tun0";
  assert.deepEqual(parseNetworkInterfaces(addresses, route), [
    { name: "wlan0", mac: "7a:00:11:22:33:44", ipv4: ["192.0.2.20"], ipv6: ["2001:db8::20", "fe80::20"], gateways: ["192.0.2.1"] },
    { name: "tun0", ipv4: ["100.64.0.20"], ipv6: [], gateways: [] },
  ]);
  assert.deepEqual(parseNetworkInterfaces("", "default via 192.0.2.1 dev wlan0"), []);
});

test("quick connect defaults to 5555 and handles IPv6 and a pasted endpoint", () => {
  assert.equal(quickAddress(" 100.64.1.8 ", ""), "100.64.1.8:5555");
  assert.equal(quickAddress("100.64.1.8:52123", ""), "100.64.1.8:52123");
  assert.equal(quickAddress("100.64.1.8:52123", "5038"), "100.64.1.8:5038");
  assert.equal(quickAddress("fe80::1%4", ""), "[fe80::1%4]:5555");
  assert.equal(quickAddress("[fd7a:115c:a1e0::6]:5011", ""), "[fd7a:115c:a1e0::6]:5011");
});

test("device history keeps the note offline and reuses it when the transport changes", () => {
  const device = { target: { serial: "headset", transport_id: 7, server_port: 5046 }, name: "Pico", state: "device", connection: "USB", product: null };
  const [saved] = rememberDevices([], [device]);
  const history = readDeviceHistory(JSON.stringify([{ ...saved, note: "展厅头显" }]));
  assert.deepEqual(rememberDevices([], [{ ...device, state: "unauthorized" }]), []);
  const [offline] = devicesWithHistory([], history);
  assert.equal(offline.name, "展厅头显");
  assert.equal(offline.state, "offline");
  assert.equal(offline.target.server_port, 0);
  const reconnected = { ...device, name: "Pico Neo 3", target: { ...device.target, transport_id: 1, server_port: 5037 } };
  const updated = rememberDevices(history, [reconnected]);
  assert.equal(updated[0].name, "Pico Neo 3");
  assert.deepEqual(devicesWithHistory([reconnected], updated), [{ ...reconnected, name: "展厅头显" }]);
  assert.deepEqual(readDeviceHistory("broken"), []);
});

test("saved stream quality allows supported settings and falls back for invalid values", () => {
  const low = { maxSize: 720, videoBitRate: 1_000_000, maxFps: 24 };
  assert.deepEqual(readMirrorQuality(JSON.stringify(low)), low);
  assert.deepEqual(readMirrorQuality(JSON.stringify({ maxSize: -1, videoBitRate: "10", maxFps: 30 })), { ...defaultMirrorQuality, maxFps: 30 });
});

test("file names stay within the current remote directory", () => {
  assert.equal(remoteJoin("/sdcard/Download/", "设置 02.txt"), "/sdcard/Download/设置 02.txt");
  for (const name of ["", ".", "..", "../x", "a/b", "\0"]) assert.throws(() => remoteJoin("/sdcard", name));
});

test("Back targets the virtual display created by this scrcpy session", () => {
  assert.equal(scrcpyVirtualDisplayId("[server] INFO: New display: 900x1600/320 (id=37)"), "37");
  assert.equal(scrcpyVirtualDisplayId("[server] INFO: New display: 900x1600/320 (id=0)"), undefined);
  assert.equal(scrcpyVirtualDisplayId("[server] INFO: Starting app on display 37"), undefined);
});

test("app names prefer the Android label and fall back to an available name", () => {
  assert.equal(appLabel("com.android.settings", " Settings "), "Settings");
  assert.equal(appLabel("com.tencent.mm", "微信"), "微信");
  assert.equal(appLabel("com.android.settings", "com.android.settings"), "设置");
  assert.equal(appLabel("com.example.unknown", null), "com.example.unknown");
});

test("manual distinguishes Android version, detected programs and Root permissions", () => {
  const pair = guides.find((guide) => guide.name === "adb pair");
  const packages = guides.find((guide) => guide.name === "pm list packages");
  const root = guides.find((guide) => guide.scope === "root");
  const selected = { serial: "unit-test", transport_id: 42, server_port: 5037 };
  assert.equal(availability(pair, 29, {}, "shell", true, false), "Android 版本不支持");
  assert.equal(availability(packages, 29, { pm: true }, "shell", true, false), "已检测到命令");
  assert.equal(availability(root, 36, {}, "shell", true, true), "需要 Root");
  assert.equal(guideExample(packages, selected), "adb -t 42 shell pm list packages -3");
  assert.equal(guideExample(pair, selected), "adb pair 192.168.1.32:37521");
  assert.equal(guideExample(packages, { ...selected, server_port: 5046 }), "adb -P 5046 -t 42 shell pm list packages -3");
});

test("Wi-Fi history retains the last resolved endpoint for offline devices", () => {
  const device = { target: {serial: "adb-test._adb-tls-connect._tcp", server_port: 5037, transport_id: 1}, state: "device", connection: "Wi-Fi", name: "Test", endpoint: "[fd00::9]:40001" };
  const history = rememberDevices([], [device]);
  assert.equal(devicesWithHistory([], history)[0].endpoint, device.endpoint);
  assert.equal(rememberDevices(history, [{...device, endpoint: null}]), history);
});

test("device ordering uses remarks, natural names and live Wi-Fi targets only", () => {
  const usb = { target: { serial: "usb", server_port: 5037 }, name: "Test 10", connection: "USB", state: "device" };
  const wifi = { target: { serial: "192.0.2.1:5555", server_port: 5040 }, name: "Phone", connection: "Wi-Fi", state: "device" };
  const saved = [{ serial: wifi.target.serial, connection: "Wi-Fi", name: "Phone", note: "Test 2" },
    { serial: "192.0.2.3:5555", connection: "Wi-Fi", name: "Test 1" }];
  const list = devicesWithHistory([usb, wifi], saved);
  assert.deepEqual(sortDevices(list, "online").map(d => d.name), ["Test 2", "Test 10", "Test 1"]);
  assert.deepEqual(sortDevices(list, "name").map(d => d.name), ["Test 1", "Test 2", "Test 10"]);
  assert.deepEqual(list.filter(canDisconnect).map(d => d.target), [wifi.target]);
});

test("startup retries only offline Wi-Fi records and deduplicates serials and resolved endpoints", () => {
  const saved = (serial, endpoint, connection = "Wi-Fi") => ({ serial, name: "Test", endpoint, connection });
  const history = [
    saved("usb", "192.0.2.8:5555", "USB"), saved("emulator-5554", undefined, "模拟器"),
    saved("192.0.2.1:5555"), saved("192.0.2.2:5555"), saved("192.0.2.3:5555"),
    saved("phone.local:8888", "192.0.2.4:8888"), saved("192.0.2.4:8888"),
    saved("adb-test._adb-tls-connect._tcp", "[fd00::9]:40001"), saved("[fd00::9]:40001"),
    saved("invalid"), saved("test:0"), saved("bad:65536"), saved("-bad:123"), saved("bad host:5555"),
  ];
  const live = [
    { target: { serial: "192.0.2.1:5555" }, state: "unauthorized" },
    { target: { serial: "192.0.2.2:5555" }, state: "offline" },
    { target: { serial: "adb-other._adb-tls-connect._tcp" }, state: "device", endpoint: "192.0.2.3:5555" },
  ];
  assert.deepEqual(startupConnections(history, live).map(item => item.address),
    ["192.0.2.2:5555", "phone.local:8888", "[fd00::9]:40001"]);
});

test("reconnecting by an mDNS device's address preserves its note and avoids duplicate history", () => {
  const endpoint = "192.0.2.12:37221";
  const history = [{ serial: "adb-test._adb-tls-connect._tcp", name: "Test", note: "展厅", connection: "Wi-Fi", endpoint }];
  const wifi = { target: { serial: endpoint, server_port: 5037 }, name: "Headset", connection: "Wi-Fi", state: "device", endpoint };
  const updated = rememberDevices(history, [wifi]);
  assert.deepEqual(updated, [{ ...history[0], name: wifi.name, serial: endpoint }]);
  assert.equal(devicesWithHistory([wifi], updated)[0].name, "展厅");
  assert.deepEqual(startupConnections(updated, [wifi]), []);
});
