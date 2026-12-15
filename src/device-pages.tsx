import { useAppIcons } from "./app-icons";
import { Spacer, useVirtualRows } from "./virtual-rows";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, ArrowUpRight, BatteryCharging, Cpu, Download, HardDrive, Info, LayoutGrid, MoreHorizontal, PackagePlus, Play, RefreshCw, Search, ShieldCheck, Smartphone, Terminal, Wifi } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { appLabel, bytes, connectWireless, formatAddress, message, outputOf, parseFields, parseInternalStorage, parseMemoryCapacity, parseNetworkInterfaces, parseProperties, quickAddress, request, type AndroidApp, type AppMetadata, type Device, type DeviceInfo, type FrameSize } from "./adb";
import { Badge, Button, Empty, ErrorLine, Heading, Modal, Pager, Sections, usePages } from "./ui";
import { AppOperations } from "./app-operations";
import { ApkInstallPreview, type ApkPreview } from "./apk-preview";

const labels: Record<string, string> = {
  properties: "系统属性", battery: "电池", size: "屏幕尺寸", density: "屏幕密度", storage: "存储",
  memory: "内存", cpu: "处理器", network: "网络接口", routes: "路由", kernel: "内核",
  packages: "已安装应用", display: "显示服务", private: "私有目录", mounts: "挂载点", processes: "进程",
};

export function permissionLabel(info: DeviceInfo | undefined) {
  return info ? { shell: "Shell", su: "Root · su", adbd: "Root · adbd" }[info.permission] : "权限待检测";
}

export function resolutionOf(info: DeviceInfo | undefined) {
  const screen = parseFields(outputOf(info, "size"));
  return (screen["Override size"] || screen["Physical size"])?.replace("x", " × ");
}

function Group({ title, icon: Icon, rows, listRef }: { title: string; icon: typeof Cpu; rows: [string, ReactNode][]; listRef?: (node: HTMLElement | null) => void }) {
  return <section className="panel field-group">
    <h3><Icon size={16} />{title}</h3>
    <dl ref={listRef}>{rows.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value || <span className="muted">设备未提供</span>}</dd></div>)}</dl>
  </section>;
}

export function Details({ device, info, loading, error, refresh, authorize, notify }: {
  device: Device; info: DeviceInfo | undefined; loading: boolean; error: string; refresh: () => void; authorize: (value: boolean) => Promise<void>;
  notify: (text: string) => void;
}) {
  const [section, setSection] = useState("概览");
  const [sourceKey, setSourceKey] = useState("");
  const source = info?.sections.find(item => item.key === sourceKey) ?? info?.sections[0];
  const [asking, setAsking] = useState(false);
  const props = parseProperties(outputOf(info, "properties"));
  const power = parseFields(outputOf(info, "battery"));
  const memory = parseMemoryCapacity(outputOf(info, "memory"));
  const density = parseFields(outputOf(info, "density"));
  const storage = parseInternalStorage(outputOf(info, "storage"));
  const network = parseNetworkInterfaces(outputOf(info, "network"), outputOf(info, "routes"));
  const primaryNetwork = network.find(item => item.gateways.length) ?? network.find(item => item.ipv4.length) ?? network[0];
  const networkPages = usePages(network.length, device.target.serial);
  const networkRows: [string, ReactNode][] = network.slice(networkPages.start, networkPages.end).map(({ name, mac, ipv4, ipv6, gateways }) => [
    name,
    <span className="network-values">
      {[["IPv4", ipv4.join(", ")], ["IPv6", ipv6.join(", ")], ["MAC", mac], ["默认网关", gateways.join(", ")]]
        .map(([label, value]) => value && <span key={label}><small className="muted">{label}</small> <code>{value}</code></span>)}
    </span>,
  ]);
  const androidVersion = props["ro.build.version.release"];
  const androidApi = props["ro.build.version.sdk"];
  const battery = power.level != null ? `${power.level}%` : undefined;
  const temperature = power.temperature != null ? `${Number(power.temperature) / 10} °C` : undefined;
  const mainResolution = resolutionOf(info);
  const exportInfo = async () => {
    if (!info) return;
    try {
      const path = await save({ defaultPath: "device-report.json", filters: [{ name: "JSON", extensions: ["json"] }] });
      if (path) {
        await request("save_text", { path, text: JSON.stringify({ device, info, queried_at: new Date().toISOString() }, null, 2) });
        notify("设备报告已保存");
      }
    } catch (error) { notify(message(error)); }
  };
  const root = async (enable: boolean) => {
    setAsking(true);
    try { await authorize(enable); } catch (error) { notify(message(error)); } finally { setAsking(false); }
  };

  return <>
    <Heading title="设备详细信息" description={`读取 ${device.name} 在当前权限下可访问的设备数据`}>
      {info?.su_available && <Button icon={ShieldCheck} onClick={() => void root(info.permission === "shell")} disabled={asking}>{asking ? "正在验证" : info.permission === "shell" ? "使用 Root 查询" : "切回 Shell"}</Button>}
      <Button icon={RefreshCw} onClick={refresh} disabled={loading}>{loading ? "正在读取" : "刷新信息"}</Button>
      <Button icon={Download} onClick={() => void exportInfo()} disabled={!info}>导出报告</Button>
    </Heading>
    {error && <ErrorLine>{error}</ErrorLine>}
    {!info && !error && <Empty icon={Activity} title="正在读取设备信息" />}
    {info && <>
      <Sections label="设备信息分类" options={["概览", "网络接口", "原始输出"]} value={section} change={setSection} />
      {section === "概览" && <>
      <div className="summary panel">
        {([[Smartphone, "系统版本", androidVersion ? `Android ${androidVersion}` : "—"],
          [BatteryCharging, "电池", [battery, temperature].filter(Boolean).join(" · ") || "—"],
          [HardDrive, "内部存储总量", bytes(storage?.total ?? null), `可用 ${bytes(storage?.available ?? null)}`],
          [Cpu, "内存总量", bytes(memory.total ?? null), `${memory.available == null && memory.free != null ? "空闲" : "可用"} ${bytes(memory.available ?? memory.free ?? null)}`]] as const).map(([Icon, label, value, detail]) =>
          <div key={label}><span className="icon-tile"><Icon size={18} /></span><div>
            <small>{label}</small><strong>{value}</strong>{detail && <small>{detail}</small>}
          </div></div>)}
      </div>
      <div className="field-grid overview-grid">
        <Group title="系统与连接" icon={Smartphone} rows={[
          ["型号", props["ro.product.model"] || device.name],
          ["Android API / ABI", [androidApi, props["ro.product.cpu.abi"]].filter(Boolean).join(" / ")],
          ["安全补丁", props["ro.build.version.security_patch"]],
          ["ADB 连接", device.connection],
          ["序列号", device.target.serial],
          ["调试权限", <Badge tone={info.permission === "shell" ? "neutral" : "accent"}>{permissionLabel(info)}</Badge>],
        ]} />
        <Group title="硬件" icon={Cpu} rows={[
          ["硬件平台", props["ro.soc.model"] || props["ro.hardware"]],
          ["屏幕分辨率", mainResolution],
          ["屏幕密度", density["Override density"] || density["Physical density"]],
          ["电池电压", power.voltage ? `${power.voltage} mV` : null],
          ["内核", outputOf(info, "kernel").trim().split(" ").slice(0, 3).join(" ")],
        ]} />
        <Group title="网络信息" icon={Wifi} rows={[
          ["接口", primaryNetwork?.name], ["IP 地址", primaryNetwork?.ipv4[0] ?? primaryNetwork?.ipv6[0]], ["MAC", primaryNetwork?.mac],
        ]} />
      </div></>}
      {section === "网络接口" && <><Pager model={networkPages} label="网络接口" /><Group listRef={networkPages.listRef} title="网络信息" icon={Wifi} rows={networkRows.length ? networkRows : [["网络接口", null]]} /></>}
      {section === "原始输出" && <><div className="notice"><Info size={16} /><span>{info.permission === "shell" ? "当前以 Shell 权限查询。受限字段会在原始输出里标出。" : "Root 查询已启用，附加显示私有目录、挂载点和进程信息。"} </span></div>
      <section className="panel raw-sections">
        <h3><Terminal size={16} />查询来源与原始输出</h3>
        {source && <><div className="source-select"><select aria-label="查询来源" value={source.key} onChange={e => setSourceKey(e.target.value)}>
          {info.sections.map(item => <option key={item.key} value={item.key}>{labels[item.key] ?? item.key}</option>)}
        </select><code>{source.source}</code><Badge tone={source.result.ok ? "neutral" : "warning"}>{source.result.ok ? "已读取" : "读取失败"}</Badge></div>
          <pre>{[source.result.text, source.result.error].filter(Boolean).join("\n") || "设备未返回数据"}</pre></>}
      </section></>}
    </>}
  </>;
}

export function AppIcon({ png }: { png?: string }) {
  const [failed, setFailed] = useState<string>();
  return png && png !== failed
    ? <img className="installed-app-icon" src={`data:image/png;base64,${png}`} loading="lazy" decoding="async" alt="" width={35} height={35} onError={() => setFailed(png)} />
    : <span className="icon-tile" aria-hidden="true"><LayoutGrid size={16} /></span>;
}

export function Apps({ device, apps, metadata, metadataError, pending, error, useSu, refresh, notify }: {
  device: Device; apps: AndroidApp[]; metadata?: Record<string, AppMetadata>; metadataError?: string; pending: boolean; error: string; useSu: boolean; refresh: () => void; notify: (text: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("launchable");
  const [working, setWorking] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const token = useRef("");
  const [preview, setPreview] = useState<ApkPreview>();
  const [installError, setInstallError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [operations, setOperations] = useState<{ app: AndroidApp; name: string }>();
  const search = query.trim().toLowerCase();
  const listComplete = !pending && !error;
  const indexed = useMemo(() => apps.map(app => {
    const details = metadata?.[app.package];
    const name = appLabel(app.package, details?.label);
    return { app, name, details, keywords: (name + "\n" + app.package).toLowerCase() };
  }), [apps, metadata]);
  const visible = useMemo(() => indexed.filter(({ app, keywords }) =>
    (filter === "all" || (filter === "launchable" ? app.component : !app.system)) && keywords.includes(search)), [indexed, filter, search]);
  const range = useVirtualRows(visible.length, 62);
  const shown = visible.slice(range.start, range.end);
  const icons = useAppIcons(device.target, apps, metadata, shown.map(row => row.app));
  useLayoutEffect(() => { range.surface.current?.scrollTo(0, 0); }, [filter, search]);
  const start = async (app: AndroidApp, independent: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking(app.package);
    try {
      if (independent) await openMirror(device, app, metadata?.[app.package]?.label);
      else await request("launch_app", { target: device.target, component: app.component });
      notify(independent ? "独立窗口已打开" : "已向主屏幕发送启动请求");
    } catch (error) { notify(message(error)); } finally { inFlight.current = false; setWorking(""); }
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (token.current) void request("discard_apk", { token: token.current }).catch(() => undefined);
      token.current = "";
    };
  }, []);

  async function selectApk(file?: File) {
    if (inFlight.current || operations || token.current) return;
    inFlight.current = true;
    setWorking("preview");
    let keepPreview = false;
    const current = crypto.randomUUID();
    token.current = current;
    try {
      let path: string | null = null;
      if (file) {
        await request("begin_apk_drop", { token: current, name: file.name, size: file.size });
        const chunkSize = 1024 * 1024;
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          if (token.current !== current) return;
          const chunk = await file.slice(offset, offset + chunkSize).arrayBuffer();
          await invoke("append_apk_drop", chunk, { headers: { "x-apk-token": current, "x-apk-offset": String(offset) } });
        }
      } else {
        path = await open({ multiple: false, filters: [{ name: "Android APK", extensions: ["apk"] }] });
        if (!path) return;
      }
      if (token.current !== current) return;
      const apk = await request<ApkPreview>("inspect_apk", { target: device.target, path, token: current });
      if (token.current !== current) return;
      setInstallError("");
      if (apk.installed_version || apk.install_block) {
        keepPreview = true;
        setPreview(apk);
        return;
      }
      await performInstall(current);
    } catch (error) {
      if (mounted.current) notify(message(error));
    } finally {
      inFlight.current = false;
      if (mounted.current) setWorking("");
      // Only a matching, open confirmation keeps the staged APK.
      if (token.current !== current || !keepPreview) {
        void request("discard_apk", { token: current }).catch(() => undefined);
        if (token.current === current) token.current = "";
      }
    }
  }

  function closePreview() {
    if (inFlight.current) return;
    const current = token.current;
    token.current = "";
    setPreview(undefined);
    if (current) void request("discard_apk", { token: current }).catch(() => undefined);
  }

  async function performInstall(current: string) {
    setWorking("install");
    const result = await request<string>("install_apk", { token: current });
    if (token.current !== current) return;
    token.current = "";
    setPreview(undefined);
    notify(result);
    refresh();
  }

  async function install() {
    if (!preview || preview.install_block || !token.current || inFlight.current) return;
    inFlight.current = true;
    setInstallError("");
    try {
      await performInstall(token.current);
    } catch (error) {
      if (mounted.current) setInstallError(message(error));
    } finally {
      inFlight.current = false;
      if (mounted.current) setWorking("");
    }
  }
  return <>
    <Heading title="设备应用" description={`管理 ${device.name} 上的应用`}>
      <Button icon={RefreshCw} disabled={pending} onClick={refresh}>刷新</Button>
    </Heading>
    <button type="button" className="apk-drop" data-dragging={dragging} disabled={Boolean(working)}
      aria-busy={working === "preview" || working === "install"}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = working || operations || preview ? "none" : "copy";
        setDragging(event.dataTransfer.dropEffect === "copy");
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        const files = event.dataTransfer.files;
        if (files.length !== 1 || !/\.apk$/i.test(files[0].name)) { notify("每次请拖入一个 APK 文件"); return; }
        void selectApk(files[0]);
      }} onClick={() => void selectApk()}>
      <PackagePlus size={22} aria-hidden="true" />
      <span><strong>{working === "preview" ? "正在读取 APK…" : working === "install" ? "正在安装…" : "安装 APK"}</strong>
        <small>{dragging ? "松开以安装 APK" : "拖入或点击选择 APK。新应用直接安装，已有同包名应用时先确认版本。"}</small></span>
    </button>
    <div className="filters">
      <label className="search-box"><Search size={16} /><input aria-label="搜索应用" placeholder="查找应用或包名" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
      <select aria-label="应用范围" value={filter} onChange={(e) => setFilter(e.target.value)}><option value="launchable">可启动应用</option><option value="user">第三方应用</option><option value="all">全部应用</option></select>
      {(visible.length > 0 || listComplete) && <small className="muted">{visible.length} / {apps.length} 个应用</small>}
    </div>
    {error && <ErrorLine>{visible.length ? "应用列表刷新失败，以下是上次读取的结果。" : "应用列表读取失败。"} <code>{error}</code></ErrorLine>}
    {!error && metadataError && <div className="error-line"><Info size={16} aria-hidden="true" />
      <details className="app-metadata-error"><summary>应用信息读取失败 · 查看原因</summary><pre>{metadataError}</pre></details>
    </div>}
    {icons.error && <ErrorLine>应用图标读取失败 · {icons.error}</ErrorLine>}
    <section ref={range.surface} className="panel table-panel app-surface" tabIndex={0} aria-label="应用列表">
      <table aria-rowcount={visible.length + 1}><thead><tr><th scope="col">应用 / 包名</th><th scope="col">版本</th><th scope="col">类别</th><th scope="col" className="row-actions">操作</th></tr></thead>
        <tbody><Spacer height={range.before} span={4} />
        {shown.map(({ app, name, details }, i) => <tr key={app.package} data-index={range.start + i}
          aria-rowindex={range.start + i + 2} ref={range.rows.measureElement}>
          <td><div className="label-cell"><AppIcon png={icons.icon(app)} /><div title={name + " · " + app.package}><strong>{name}</strong>{name !== app.package && <code>{app.package}</code>}</div></div></td>
          <td className="app-version">{details?.version_name ?? (details?.version_code ? `代码 ${details.version_code}` : "—")}</td>
          <td><div className="actions"><Badge>{app.system ? "系统" : "第三方"}</Badge>{!app.enabled && <Badge tone="warning">已停用</Badge>}</div></td>
          <td className="row-actions"><div className="actions">{app.component ? <>
            <Button icon={Play} onClick={() => void start(app, false)} disabled={Boolean(working) || !app.enabled}>主屏幕打开</Button>
            <Button icon={ArrowUpRight} variant="primary" onClick={() => void start(app, true)} disabled={Boolean(working) || !app.enabled}>独立打开</Button>
          </> : <span className="muted">设备未提供启动入口</span>}
            <Button icon={MoreHorizontal} aria-label={`${name}更多操作`} title="更多操作" onClick={() => setOperations({ app, name })} disabled={Boolean(working)} />
          </div></td>
        </tr>)}<Spacer height={range.after} span={4} /></tbody>
      </table>
      {!visible.length && pending && <Empty icon={LayoutGrid} title="正在读取应用" />}
      {!visible.length && listComplete && <Empty icon={LayoutGrid} title="没有匹配的应用" />}
    </section>
    {preview && <ApkInstallPreview apk={preview} device={device.name} installing={working === "install"}
      error={installError} close={closePreview} install={() => void install()} />}
    {operations && <AppOperations {...operations} metadata={metadata?.[operations.app.package]} device={device} useSu={useSu} close={() => setOperations(undefined)}
      removed={(notice) => { setOperations(undefined); refresh(); notify(notice); }} />}
  </>;
}

export function AppLauncher({ device, apps, metadata, error, retry, close, started }: {
  device: Pick<Device, "target" | "name">; apps?: AndroidApp[]; metadata?: Record<string, AppMetadata>;
  error?: string; retry: () => void; close: () => void; started: () => void;
}) {
  const [query, setQuery] = useState("");
  const [independent, setIndependent] = useState(false);
  const [opening, setOpening] = useState("");
  const [failure, setFailure] = useState("");
  const busy = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => { searchInput.current?.focus(); }, []);
  const search = query.trim().toLowerCase();
  const choices = useMemo(() => (apps ?? []).filter(app => app.enabled && app.component)
    .map(app => ({ app, name: appLabel(app.package, metadata?.[app.package]?.label) }))
    .filter(({ name, app }) => name.toLowerCase().includes(search) || app.package.toLowerCase().includes(search))
    .sort((a, b) => a.name.localeCompare(b.name)), [apps, metadata, search]);
  const pages = usePages(choices.length, search);
  const visible = choices.slice(pages.start, pages.end);
  const icons = useAppIcons(device.target, apps, metadata, visible.map(row => row.app));
  async function launch(app: AndroidApp) {
    if (busy.current) return;
    busy.current = true; setOpening(app.package); setFailure("");
    try {
      if (independent) await openMirror(device, app, metadata?.[app.package]?.label);
      else { await request("launch_app", { target: device.target, component: app.component }); started(); }
      close();
    } catch (reason) { setFailure(message(reason)); }
    finally { busy.current = false; setOpening(""); }
  }
  return <Modal title="打开应用" description={device.name} close={close} dismissible={!opening}>
    <div className="dialog-body">
      <label className="search-box"><input ref={searchInput} aria-label="搜索可启动应用" placeholder="输入应用名或包名，回车打开第一项"
        value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && visible[0]) { e.preventDefault(); void launch(visible[0].app); }
        }} /></label>
      <div className="list-toolbar"><select aria-label="打开方式" disabled={!!opening} value={independent ? "window" : "screen"}
        onChange={e => setIndependent(e.target.value === "window")}><option value="screen">当前投屏打开</option><option value="window">独立窗口打开</option></select>
        <Pager model={pages} label="可启动应用" /></div>
      {error && <ErrorLine>{error}<Button onClick={retry} icon={RefreshCw}>重试</Button></ErrorLine>}
      {failure && <ErrorLine>{failure}</ErrorLine>}
      {!error && !visible.length && <Empty title={!apps ? "正在读取应用" : "没有匹配的可启动应用"} />}
      <div ref={pages.listRef} className="launcher-list">{visible.map(({ app, name }) =>
        <button key={app.package} type="button" className="launcher-option" disabled={!!opening} onClick={() => void launch(app)}>
          <AppIcon png={icons.icon(app)} /><span><strong>{opening === app.package ? "正在打开…" : name}</strong><code>{app.package}</code></span>
        </button>)}</div>
    </div>
  </Modal>;
}

export async function openMirror(device: Pick<Device, "target" | "name">, app?: AndroidApp, deviceLabel?: string | null, popup?: { popupLabel: string; frameSize?: FrameSize }) {
  await request("open_mirror", {
    target: device.target, deviceName: device.name,
    package: app?.package ?? null, title: app ? appLabel(app.package, deviceLabel) : "实时镜像",
    ...popup,
  });
}

interface LanService { name: string; address: string; kind: "pair" | "wireless" | "legacy"; server_port: number }

export function Connect({ devices, notify, refresh, close }: { devices: Device[]; notify: (text: string) => void; refresh: (address?: string) => void; close: () => void }) {
  const [mode, setMode] = useState<"discover" | "pair" | "connect" | "usb">("discover");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [pair, setPair] = useState("");
  const [serverPort, setServerPort] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string }>();
  const [services, setServices] = useState<LanService[]>();
  const [discoveryError, setDiscoveryError] = useState("");

  useEffect(() => {
    if (mode !== "discover") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function scan() {
      try {
        const found = await request<LanService[]>("list_lan_devices");
        if (active) { setServices(found); setDiscoveryError(""); }
      } catch (error) {
        if (active) { setServices([]); setDiscoveryError(message(error)); }
      } finally {
        if (active) timer = setTimeout(scan, 3000);
      }
    }
    void scan();
    return () => { active = false; clearTimeout(timer); };
  }, [mode]);

  async function connect(address: string, pairingCode: string | null, serverPort?: number) {
    if (busy) return;
    setBusy(true); setFeedback(undefined);
    try {
      const result = pairingCode === null ? await connectWireless(address, serverPort)
        : await request<string>("connect_device", { address, pairingCode, serverPort });
      if (mode === "connect") {
        close();
      } else {
        setFeedback({ ok: true, text: result });
        notify(pairingCode === null ? "设备已连接" : "无线配对成功");
      }
      refresh(pairingCode === null ? address : undefined);
    } catch (error) { setFeedback({ ok: false, text: message(error) }); } finally { setBusy(false); }
  }

  function selectService(service: LanService) {
    if (service.kind !== "pair") {
      void connect(service.address, null, service.server_port);
      return;
    }
    const separator = service.address.lastIndexOf(":");
    setHost(service.address.slice(0, separator).replace(/^\[|\]$/g, ""));
    setPort(service.address.slice(separator + 1));
    setServerPort(service.server_port); setPair(""); setFeedback(undefined); setMode("pair");
  }

  function start(event: React.FormEvent) {
    event.preventDefault();
    if (mode === "usb") { refresh(); return; }
    if (mode === "pair") {
      void connect(formatAddress(host, port), pair, serverPort);
    } else if (mode === "connect") {
      void connect(quickAddress(host, port), null);
    }
  }

  const pages = usePages(services?.length ?? 0, mode);
  const connectionFeedback = feedback && (feedback.ok ? <div className="notice" role="status">{feedback.text}</div> : <ErrorLine>{feedback.text}</ErrorLine>);
  return <Modal title="连接设备" description="使用 USB 或局域网连接安卓设备" close={close} dismissible={mode !== "connect" || !busy}>
    <div className="dialog-tabs">
      {([["discover", "局域网发现", Search], ["pair", "无线配对", Wifi], ["connect", "IP 直连", ArrowUpRight], ["usb", "USB 指引", Smartphone]] as const).map(([key, label, Icon]) =>
        <Button key={key} icon={Icon} aria-pressed={mode === key} disabled={busy} onClick={() => {
          if (mode === key) return;
          setMode(key); setPort(""); setPair(""); setServerPort(undefined); setFeedback(undefined);
        }}>{label}</Button>)}
    </div>
    {mode === "discover" ? <div className="dialog-body">
      <div className="notice"><Info size={16} /><span>列表自动刷新。首次配对时，请在安卓设备上打开「使用配对码配对设备」。</span></div>
      {discoveryError ? <ErrorLine>{discoveryError}</ErrorLine> : !services ? <p role="status" className="muted">正在发现局域网 ADB 设备…</p> :
        services.length === 0 ? <Empty icon={Wifi} title="暂未发现设备"><p>请确认设备已开启无线调试，且和电脑在同一局域网。</p></Empty> :
        <><Pager model={pages} label="发现的设备" /><ul ref={pages.listRef} className="lan-services" aria-label="发现的局域网设备">
          {services.slice(pages.start, pages.end).map((service) => {
            const pairing = service.kind === "pair";
            const connected = !pairing && devices.some((device) => device.state === "device" &&
              (device.target.serial === service.address ||
                (service.kind === "wireless" && device.target.serial.replace(/\.$/, "").replace(/\.local$/, "") === `${service.name}._adb-tls-connect._tcp`)));
            return <li className="panel lan-service" key={`${service.kind}|${service.address}`}>
              <div className="label-cell"><div><strong>{service.name}</strong><code>{service.address}</code></div></div>
              <Badge>{pairing ? "配对地址" : service.kind === "legacy" ? "ADB TCP/IP" : "连接地址"}</Badge>
              <Button icon={pairing ? Wifi : ArrowUpRight} disabled={busy || connected}
                aria-label={`${connected ? "已连接" : pairing ? "配对" : "连接"} ${service.name} ${service.address}`}
                onClick={() => selectService(service)}>{connected ? "已连接" : pairing ? "配对" : "连接"}</Button>
            </li>;
          })}
        </ul></>}
      {busy && <p className="muted" role="status">正在连接设备…</p>}
      {connectionFeedback}
    </div> : <form className="dialog-body" onSubmit={start}>
      {mode === "usb" ? <div className="notice"><Info size={16} /><span>使用支持数据传输的 USB 线。打开设备的「开发者选项 → USB 调试」，并在设备上允许本机调试。</span></div> :
        <>
          <div className="notice"><Info size={16} /><span>{mode === "pair" ? "在 Android 11 及以上手机的「无线调试」中选择「使用配对码配对设备」。" : "输入无线调试首页显示的连接地址，或设备已开启 ADB TCP/IP 服务的地址。"}</span></div>
          <div className="two-fields">
            <label>设备 IP 地址<input value={host} onChange={(event) => setHost(event.target.value)} placeholder="192.168.1.32" required /></label>
            <label>{mode === "pair" ? "配对端口" : "连接端口"}<input value={port} onChange={(event) => setPort(event.target.value)} placeholder={mode === "pair" ? "37521" : "5555"} inputMode="numeric" pattern="[0-9]{1,5}" required={mode === "pair"} /></label>
          </div>
          {mode === "pair" && <label className="pair-code">六位配对码<input value={pair} onChange={(event) => setPair(event.target.value)} inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="off" autoFocus={serverPort !== undefined} required /></label>}
          <small className="muted">请保持安卓设备和电脑处于同一局域网。</small>
        </>}
      {connectionFeedback}
      <footer className="dialog-actions"><Button type="submit" icon={mode === "usb" ? RefreshCw : Wifi} variant="primary" disabled={busy}>{busy ? "正在连接" : mode === "pair" ? "配对并发现设备" : mode === "connect" ? "连接设备" : "刷新设备"}</Button></footer>
    </form>}
  </Modal>;
}
