import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVersion } from "@tauri-apps/api/app";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ArrowUpRight, CircleCheck, Folder, Info, LayoutGrid, Monitor, Pencil, Plus, Power, RefreshCw, RotateCw, Server, Smartphone, Terminal, Usb, Wifi, X } from "lucide-react";
import { canDisconnect, deviceSorts, sortDevices, type DeviceSort, deviceHistoryKey, devicesWithHistory, deviceState, message, outputOf, parseProperties, quickAddress, readDeviceHistory, rememberDevices, request, targetKey, type AndroidApp, type AppMetadata, type Device, type DeviceInfo, type DeviceList, type FrameSize, type Target } from "./adb";
import { Apps, AppLauncher, Connect, Details, openMirror, permissionLabel } from "./device-pages";
import { Files, useTransfers } from "./file-page";
import { GuidePage } from "./guide-page";
import { Mirror } from "./mirror";
import { Services, type ServiceScan } from "./services";
import { Appearance, Badge, Button, Empty, ErrorLine, Modal, useTheme } from "./ui";
import { UpdatePanel } from "./update-panel";
import "./style.css";

const tabs = [
  ["info", "设备信息", Info], ["apps", "应用", LayoutGrid], ["files", "文件", Folder],
  ["mirror", "实时控制", Monitor], ["guide", "命令手册", Terminal], ["services", "服务", Server],
] as const;
type Tab = typeof tabs[number][0];
const powerLabels = { reboot: "重启", shutdown: "关机" } as const;
type PowerAction = keyof typeof powerLabels;

function useNotice() {
  const [notice, setNotice] = useState<{ text: string; recordingPath?: string }>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((text: string, recordingPath?: string) => {
    clearTimeout(timer.current);
    setNotice({ text, recordingPath });
    if (!recordingPath) timer.current = setTimeout(() => setNotice(undefined), 5500);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { notice, notify, dismiss: () => setNotice(undefined) };
}

function Toast({ notice, dismiss, notify }: ReturnType<typeof useNotice>) {
  if (!notice) return null;
  const { text, recordingPath } = notice;
  return <div className="toast" role="status"><span>{text}</span>
    {recordingPath && <Button icon={Folder} onClick={() => {
      void request("reveal_recording", { path: recordingPath }).catch(reason => notify(message(reason)));
    }}>打开文件位置</Button>}
    <Button icon={X} aria-label="关闭提示" onClick={dismiss} />
  </div>;
}

function useDeviceValue<T>(key: string, command: string, target: Target | undefined, extra: boolean) {
  const [state, setState] = useState<{ key: string; data?: T; error?: string; loading?: boolean }>({ key: "" });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!key || !target) return;
    let active = true;
    setState((prior) => prior.key === key ? { ...prior, loading: true, error: undefined } : { key, loading: true });
    request<T>(command, { target, ...(command === "device_info" || command === "list_services" ? { useSu: extra } : {}) })
      .then((data) => { if (active) setState({ key, data }); })
      .catch((reason) => { if (active) setState((prior) => ({ key, data: prior.key === key ? prior.data : undefined, error: message(reason) })); });
    return () => { active = false; };
  }, [key, command, target?.serial, target?.transport_id, target?.server_port, extra, revision]);
  return { ...(state.key === key ? state : { key, loading: !!key }), refresh: () => setRevision((value) => value + 1) };
}

function useInstalledApps(key: string, target?: Target) {
  const list = useDeviceValue<AndroidApp[]>(key, "installed_apps", target, false);
  const metadata = useDeviceValue<Record<string, AppMetadata>>(key, "installed_app_metadata", target, false);
  return { list, metadata };
}

function useMirrorPopouts(notify: (text: string) => void) {
  const [windows, setWindows] = useState(new Map<string, { label: string; opening: boolean }>());
  const listener = useRef<Promise<UnlistenFn> | undefined>(undefined);
  const forget = useCallback((label: string) => {
    setWindows((prior) => {
      for (const [serial, popup] of prior) {
        if (popup.label !== label) continue;
        const next = new Map(prior);
        next.delete(serial);
        return next;
      }
      return prior;
    });
  }, []);
  useEffect(() => {
    const subscription = listen<string>("mirror-closed", ({ payload }) => forget(payload));
    listener.current = subscription;
    void subscription.catch(() => undefined);
    return () => { void subscription.then((unlisten) => unlisten()).catch(() => undefined); };
  }, [forget]);

  async function show(device: Device, frameSize: FrameSize | undefined, pause: () => Promise<void>) {
    const serial = device.target.serial;
    if (windows.has(serial)) return;
    const label = `mirror-screen-${crypto.randomUUID()}`;
    setWindows((prior) => new Map(prior).set(serial, { label, opening: true }));
    try {
      await listener.current;
      await pause();
      await openMirror(device, undefined, undefined, { popupLabel: label, frameSize });
      setWindows((prior) => prior.get(serial)?.label === label
        ? new Map(prior).set(serial, { label, opening: false }) : prior);
    } catch (reason) {
      forget(label);
      notify(message(reason));
    }
  }

  async function restore(label: string) {
    try {
      if (!await request<boolean>("close_mirror", { label })) forget(label);
    } catch (reason) { notify(message(reason)); }
  }
  return { windows, show, restore };
}

function App() {
  const theme = useTheme();
  const toast = useNotice();
  const [liveDevices, setLiveDevices] = useState<Device[]>([]);
  const [history, setHistory] = useState(() => {
    try { return readDeviceHistory(localStorage.getItem(deviceHistoryKey)); } catch { return []; }
  });
  const [appVersion, setAppVersion] = useState("");
  const [adbVersion, setAdbVersion] = useState("");
  const [adbPath, setAdbPath] = useState("");
  const [adbFromPath, setAdbFromPath] = useState<boolean>();
  const [adbPort, setAdbPort] = useState(0);
  const [adbError, setAdbError] = useState("");
  const [detecting, setDetecting] = useState(true);
  const [order, setOrder] = useState<DeviceSort>(() => {
    try {
      const saved = localStorage.getItem("adbtool-device-sort");
      if (saved === "name" || saved === "connection") return saved;
    } catch { /* Use the default when storage is unavailable. */ }
    return "online";
  });
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectGroup, setDisconnectGroup] = useState<Device[]>([]);
  const [chosen, setChosen] = useState<Target>();
  const [tab, setTab] = useState<Tab>("info");
  const [connectOpen, setConnectOpen] = useState(false);
  const [quickHost, setQuickHost] = useState("");
  const [quickPort, setQuickPort] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [editing, setEditing] = useState<{ serial: string; model: string; note: string }>();
  const [power, setPower] = useState<{ device: Device; action: PowerAction; useSu: boolean }>();
  const [powerBusy, setPowerBusy] = useState(false);
  const [powerError, setPowerError] = useState("");
  const [suDevices, setSuDevices] = useState<Set<string>>(new Set());
  const transfers = useTransfers();
  const mirrorPopouts = useMirrorPopouts(toast.notify);
  const alive = useRef(true);
  const polling = useRef(false);
  const reloadDevices = useCallback(async () => {
    if (polling.current) return;
    polling.current = true;
    try {
      const result = await request<DeviceList>("devices");
      if (!alive.current) return;
      setLiveDevices(result.devices); setHistory((items) => rememberDevices(items, result.devices));
      setAdbVersion(result.adb_version); setAdbError("");
      setAdbPath(result.adb_path); setAdbFromPath(result.adb_from_path); setAdbPort(result.server_port);
    } catch (error) {
      if (alive.current) { setLiveDevices([]); setAdbError(message(error)); setAdbVersion(""); }
    } finally {
      polling.current = false;
      if (alive.current) setDetecting(false);
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void getVersion().then((version) => { if (alive.current) setAppVersion(version); }).catch(() => undefined);
    void reloadDevices();
    const timer = setInterval(() => void reloadDevices(), 2600);
    return () => { clearInterval(timer); alive.current = false; };
  }, [reloadDevices]);
  useEffect(() => {
    try { localStorage.setItem(deviceHistoryKey, JSON.stringify(history)); } catch { /* Storage may be disabled. */ }
  }, [history]);

  const devices = sortDevices(devicesWithHistory(liveDevices, history), order);
  const wireless = devices.filter(canDisconnect);
  async function disconnect(items: Device[]) {
    if (disconnecting || !items.length) return;
    setDisconnecting(true);
    setDisconnectGroup([]);
    try {
      const results = await Promise.allSettled(items.map(d => request("disconnect_device", { target: d.target })));
      const failures = results.flatMap((result, i) => result.status === "rejected" ? [items[i].name + " · " + message(result.reason)] : []);
      await reloadDevices();
      toast.notify([`已断开 ${items.length - failures.length} 台 Wi-Fi 设备`, ...failures].join("\n"));
    } finally { setDisconnecting(false); }
  }
  const device = (chosen && (devices.find((item) => targetKey(item.target) === targetKey(chosen)) ||
    devices.find((item) => item.target.serial === chosen.serial))) ??
    devices.find((item) => item.state === "device") ?? devices[0];
  const selected = device ? targetKey(device.target) : "";
  useEffect(() => { if (!detecting && !chosen && device) setChosen(device.target); }, [detecting, chosen, device]);
  const savedDevice = history.find((item) => item.serial === device?.target.serial);
  const mirrorPopup = device && mirrorPopouts.windows.get(device.target.serial);
  const ready = device?.state === "device" && !adbError;
  const usingSu = suDevices.has(selected);
  const deviceInfo = useDeviceValue<DeviceInfo>(ready ? selected : "", "device_info", device?.target, usingSu);
  const appKey = ready && (tab === "apps" || tab === "mirror") ? selected : "";
  const { list: appList, metadata: appMetadata } = useInstalledApps(appKey, device?.target);
  const info = deviceInfo.data;
  const useSu = info?.permission === "su";
  const serviceList = useDeviceValue<ServiceScan>(ready && tab === "services" ? selected : "", "list_services", device?.target, useSu);
  const attributes = parseProperties(outputOf(info, "properties"));
  const api = Number(attributes["ro.build.version.sdk"]) || 0;
  const online = devices.filter((d) => d.state === "device").length;
  const unauthorized = devices.filter((d) => d.state === "unauthorized").length;

  async function quickConnect(event: React.FormEvent) {
    event.preventDefault();
    if (quickBusy) return;
    const address = quickAddress(quickHost, quickPort);
    setQuickBusy(true);
    try {
      await request("connect_device", { address, pairingCode: null });
      setChosen({ serial: address, transport_id: null, server_port: 0 });
      toast.notify("设备已连接");
      await reloadDevices();
    } catch (reason) { toast.notify(message(reason)); }
    finally { setQuickBusy(false); }
  }

  async function confirmPower() {
    if (!power || powerBusy) return;
    setPowerBusy(true); setPowerError("");
    try {
      await request("device_power", { target: power.device.target, action: power.action, useSu: power.useSu });
      toast.notify(`已向 ${power.device.name} 发送${powerLabels[power.action]}请求`);
      setPower(undefined);
      void reloadDevices();
    } catch (reason) { setPowerError(message(reason)); }
    finally { setPowerBusy(false); }
  }

  async function authorize(enable: boolean) {
    if (!device) return;
    if (enable && !await request<boolean>("check_root", { target: device.target })) throw new Error("设备未授予 Root 权限");
    setSuDevices((prior) => {
      const next = new Set(prior);
      if (enable) next.add(selected); else next.delete(selected);
      return next;
    });
  }

  const help = device?.state === "unauthorized"
    ? "请在安卓设备上确认这台电脑的 USB 调试授权。"
    : device?.state === "offline" ? "检查 USB 线或网络连接，设备恢复在线后会自动刷新。"
      : device ? `当前设备状态为「${deviceState(device.state)}」。请在安卓设备启动后重新连接。`
        : "USB 连接后，请在安卓设备上开启 USB 调试并确认授权。也可使用无线调试。";

  return <div className="app">
    <header className="app-bar">
      <span className="brand-mark"><Terminal size={19} /></span><h1>ADB 工具集</h1>
      <div className="app-actions">
        <form className="quick-connect" aria-label="快速连接" onSubmit={(event) => void quickConnect(event)}>
          <input aria-label="直连 IP 地址" placeholder="设备 IP 地址" value={quickHost} onChange={(event) => setQuickHost(event.target.value)} required />
          <input aria-label="直连端口，默认 5555" placeholder="5555" inputMode="numeric" pattern="[0-9]{1,5}" value={quickPort} onChange={(event) => setQuickPort(event.target.value)} />
          <Button type="submit" icon={ArrowUpRight} disabled={quickBusy || detecting}>{quickBusy ? "连接中…" : "直连"}</Button>
        </form>
        <Appearance {...theme} /><Button icon={Plus} variant="primary" onClick={() => setConnectOpen(true)}>连接设备</Button><Button icon={RefreshCw} aria-label="刷新设备" title="刷新设备" onClick={() => void reloadDevices()} />
      </div>
    </header>
    <div className="workspace">
      <aside className="devices">
        <div className="devices-head"><h2>设备</h2><Badge>{online} 台在线</Badge></div>
        <div className="device-sort">
          <select aria-label="设备排序" value={order} onChange={e => {
            const next = e.target.value as DeviceSort;
            setOrder(next);
            try { localStorage.setItem("adbtool-device-sort", next); } catch { /* Keep the session order. */ }
          }}>{Object.entries(deviceSorts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
          {!!wireless.length && <Button variant="ghost" title="断开全部 Wi-Fi 设备" disabled={disconnecting}
            onClick={() => setDisconnectGroup(wireless)}>断开全部</Button>}
        </div>
        <div className="device-list" aria-label="已发现的安卓设备">
          {devices.map((d) => {
            const key = targetKey(d.target);
            const address = d.connection === "Wi-Fi" ? d.endpoint || (/^(\[[^\]]+\]|[^:]+):\d+$/.test(d.target.serial) ? d.target.serial : "") : "";
            const Icon = d.connection === "Wi-Fi" ? Wifi : d.connection === "USB" ? Smartphone : Monitor;
            const stateClass = d.state === "device" ? "online" : d.state === "offline" ? "offline" : "waiting";
            return <div className="device-row" key={key}>
              <button type="button" className="device" aria-pressed={selected === key} onClick={() => setChosen(d.target)} title={d.target.serial}>
                <span className="icon-tile"><Icon size={17} /></span>
                <span className="device-label">
                  <strong>{d.name}</strong>
                  <small title={d.target.server_port ? `ADB 服务端口 ${d.target.server_port}` : undefined}><span className={`connection-state ${stateClass}`}><i className={`status-dot ${stateClass}`} />{deviceState(d.state)}</span> · {d.connection}{d.target.server_port && d.target.server_port !== 5037 ? ` · ${d.target.server_port}` : ""}</small>
                  {address && <small className="device-address" title={address}>{address}</small>}
                </span>
              </button>
              {canDisconnect(d) && <Button variant="ghost" className="disconnect-device" aria-label={`断开 ${d.name} 的 Wi-Fi 连接`}
                disabled={disconnecting} onClick={() => void disconnect([d])}>断开</Button>}
            </div>;
          })}
          {!devices.length && <p>{detecting ? "正在发现设备" : "暂无设备"}</p>}
        </div>
        <div className="device-side-foot"><i className={`status-dot ${adbVersion ? "online" : "waiting"}`} />{detecting ? "正在启动 ADB 服务" : adbVersion ? "ADB 服务就绪" : "ADB 服务未就绪"}</div>
      </aside>
      <main className="device-workspace">
        <header className="device-top">
          <span className="icon-tile big">{device?.connection === "Wi-Fi" ? <Wifi size={22} /> : <Smartphone size={22} />}</span>
          <div><h2>{device?.name ?? "设备工作区"}</h2><small>{device ? `${device.target.serial} · ${device.connection}` : "USB / Wi-Fi"}</small></div>
          <div className="device-badges">
            {api > 0 && <Badge>Android {attributes["ro.build.version.release"]} · API {api}</Badge>}
            {device && <Badge tone={info?.permission && info.permission !== "shell" ? "accent" : "neutral"}>{ready ? permissionLabel(info) : deviceState(device.state)}</Badge>}
            {savedDevice && <Button icon={Pencil} onClick={() => setEditing({ serial: savedDevice.serial, model: savedDevice.name, note: savedDevice.note ?? "" })}>备注</Button>}
            {ready && device && <>
              <Button icon={RotateCw} onClick={() => { setPowerError(""); setPower({ device, action: "reboot", useSu }); }}>重启</Button>
              <Button icon={Power} onClick={() => { setPowerError(""); setPower({ device, action: "shutdown", useSu }); }}>关机</Button>
            </>}
          </div>
        </header>
        <nav className="tabs" role="tablist" aria-label="设备功能">
          {tabs.map(([id, label, Icon], index) => <button key={id} type="button" id={`tab-${id}`} aria-controls="device-page" role="tab" aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
            onKeyDown={(e) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
              e.preventDefault();
              const next = tabs[e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (index + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length][0];
              setTab(next); document.getElementById(`tab-${next}`)?.focus();
            }}
            onClick={() => setTab(id)}><Icon size={16} />{label}</button>)}
        </nav>
        <div className={`content page-${tab}`} id="device-page" role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {adbError && <ErrorLine>{adbError}</ErrorLine>}
          {tab === "guide" ? <GuidePage key={selected} device={device} info={info} api={api} adbReady={!!adbVersion} notify={toast.notify} /> :
            ready && device ? <>
              {tab === "info" && <Details key={selected} device={device} info={info} loading={!!deviceInfo.loading} error={deviceInfo.error ?? ""} refresh={deviceInfo.refresh} authorize={authorize} notify={toast.notify} />}
              {tab === "apps" && <Apps key={selected} device={device} apps={appList.data ?? []} metadata={appMetadata.data} metadataError={appMetadata.error} error={appList.error ?? ""} pending={!!appList.loading} useSu={info?.permission === "su"} refresh={() => { appList.refresh(); appMetadata.refresh(); }} notify={toast.notify} />}
              {tab === "files" && <Files key={selected} device={device} permission={info?.permission} transfers={transfers} notify={toast.notify} />}
              {tab === "services" && <Services key={selected} device={device} useSu={useSu} api={api} scan={serviceList.data}
                loading={!!serviceList.loading} error={serviceList.error} refresh={serviceList.refresh} notify={toast.notify} />}
              {tab === "mirror" && <div className="live-layout">
                <Mirror key={selected} target={device.target} notify={toast.notify}
                  renderLauncher={(close, started) => <AppLauncher device={device} apps={appList.data} metadata={appMetadata.data}
                    error={appList.error} retry={appList.refresh} close={close} started={started} />}
                  openWindow={(frameSize, pause) => void mirrorPopouts.show(device, frameSize, pause)}
                  popup={mirrorPopup && { opening: mirrorPopup.opening, restore: () => void mirrorPopouts.restore(mirrorPopup.label) }} />
              </div>}
            </> : <div className="panel no-device"><Empty icon={Usb} title={detecting ? "正在发现安卓设备" : device ? deviceState(device.state) : "连接安卓设备"}>
              <p>{help}</p><Button icon={Plus} variant="primary" onClick={() => setConnectOpen(true)}>连接设备</Button>
            </Empty></div>}
        </div>
      </main>
    </div>
    <footer className="app-foot"><span><i className={`status-dot ${online ? "online" : ""}`} />{online} 台在线{unauthorized > 0 && ` · ${unauthorized} 台待授权`}</span><UpdatePanel version={appVersion} /><span title={adbPath || undefined}>{adbVersion && <CircleCheck size={13} />}{adbFromPath == null ? "ADB" : adbFromPath ? "系统 ADB" : "内置 ADB"}{adbVersion ? ` ${adbVersion} · 端口 ${device?.target.server_port ?? adbPort}` : ""}</span></footer>
    {!!disconnectGroup.length && <Modal title="断开全部 Wi-Fi 设备？" close={() => setDisconnectGroup([])}>
      <div className="dialog-body">
        <p>将断开这 {disconnectGroup.length} 台 Wi-Fi 设备，正在进行的投屏和传输也会中断。</p>
        <footer className="dialog-actions">
          <Button onClick={() => setDisconnectGroup([])}>取消</Button>
          <Button variant="danger" onClick={() => void disconnect(disconnectGroup)}>确认断开</Button>
        </footer>
      </div>
    </Modal>}
    {connectOpen && <Connect devices={liveDevices} notify={toast.notify} refresh={() => void reloadDevices()} close={() => setConnectOpen(false)} />}
    {editing && <Modal title="设备名称备注" description={editing.serial} close={() => setEditing(undefined)}>
      <form className="dialog-body" onSubmit={(event) => {
        event.preventDefault();
        setHistory((items) => items.map((item) => item.serial === editing.serial ? { ...item, note: editing.note.trim() || undefined } : item));
        setEditing(undefined);
      }}>
        <label>备注名称<input autoFocus maxLength={60} placeholder={editing.model} value={editing.note} onChange={(event) => setEditing({ ...editing, note: event.target.value })} /></label>
        <small className="muted">留空会显示设备原名。</small>
        <footer className="dialog-actions"><Button type="submit" variant="primary">保存备注</Button></footer>
      </form>
    </Modal>}
    {power && <Modal title={`${powerLabels[power.action]}设备`} description={`${power.device.name} · ${power.device.target.serial}`} close={() => setPower(undefined)} dismissible={!powerBusy}>
      <div className="dialog-body">
        <p>{power.action === "shutdown" ? "关机将断开当前 ADB 连接并中断此设备上的操作。" : "重启将暂时断开 ADB 连接并中断此设备上的操作。"}</p>
        {powerError && <ErrorLine>{powerError}</ErrorLine>}
        <footer className="dialog-actions">
          <Button autoFocus disabled={powerBusy} onClick={() => setPower(undefined)}>取消</Button>
          <Button variant="danger" disabled={powerBusy} onClick={() => void confirmPower()}>{powerBusy ? "正在发送…" : `确认${powerLabels[power.action]}`}</Button>
        </footer>
      </div>
    </Modal>}
    <Toast {...toast} />
  </div>;
}

function Popup({ params }: { params: URLSearchParams }) {
  const theme = useTheme();
  const toast = useNotice();
  const serial = params.get("serial") ?? "";
  const rawTransport = params.get("transport");
  const target: Target = { serial, transport_id: rawTransport ? Number(rawTransport) : null, server_port: Number(params.get("serverPort")) };
  const packageName = params.get("app") ?? undefined;
  const name = params.get("device") ?? serial;
  const { list, metadata } = useInstalledApps(serial && !packageName ? targetKey(target) : "", target);
  const title = params.get("title") ?? "实时镜像";
  return <div className={packageName ? "popup" : "popup screen-popup"}>
    {packageName && <header className="app-bar">
      <span className="brand-mark"><Monitor size={19} /></span>
      <div><h1>{title}</h1><small>{name}</small></div>
      <div className="app-actions"><Appearance {...theme} /></div>
    </header>}
    <main>{serial ? <Mirror target={target} packageName={packageName} standalone notify={toast.notify}
      renderLauncher={packageName ? undefined : (close, started) => <AppLauncher device={{ name, target }} apps={list.data}
        metadata={metadata.data} error={list.error} retry={list.refresh} close={close} started={started} />} /> : <Empty title="缺少投屏设备" />}</main>
    <Toast {...toast} />
  </div>;
}

const query = new URLSearchParams(location.search);
document.addEventListener("contextmenu", (event) => event.preventDefault());
for (const event of ["dragover", "drop"] as const) {
  window.addEventListener(event, e => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
}

createRoot(document.getElementById("root")!).render(query.has("mirror") ? <Popup params={query} /> : <App />);
