import { useEffect, useState } from "react";
import { ArrowLeft, ArrowUp, ChartBar, Eraser, File, Folder, FolderOpen, Link, RefreshCw, Search } from "lucide-react";
import { appLabel, bytes, message, remoteJoin, request, type AppStorage, type Device, type DeviceInfo } from "./adb";
import { ClearAppData } from "./app-operations";
import { Button, Empty, ErrorLine, Heading, Pager, usePages } from "./ui";

interface DirectoryUsage { name: string; kind: "dir" | "file" | "link"; bytes: number | null; partial: boolean }
interface ApplicationUsage extends AppStorage { package: string; label: string }
interface AppScan { items: ApplicationUsage[]; scanned: number; user_id: number }

export function StorageAnalysis({ device, permission, initialPath, close, browse, notify }: {
  device: Device; permission: DeviceInfo["permission"] | undefined; initialPath: string; close: () => void; browse: (path: string) => void; notify: (text: string) => void;
}) {
  const [mode, setMode] = useState<"folders" | "apps">("folders");
  const [path, setPath] = useState(initialPath);
  const [address, setAddress] = useState(initialPath);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [directories, setDirectories] = useState<DirectoryUsage[]>([]);
  const [apps, setApps] = useState<AppScan>();
  const [appToClear, setAppToClear] = useState<{ name: string; packageName: string; userId: number }>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const useSu = permission === "su";

  useEffect(() => {
    let active = true;
    setLoading(true); setError(""); setDirectories([]); setApps(undefined);
    const target = device.target;
    const scan = mode === "folders"
      ? request<DirectoryUsage[]>("scan_directory_storage", { target, root: useSu, path }).then((items) => { if (active) setDirectories(items); })
      : request<AppScan>("scan_app_storage", { target, useSu }).then((result) => { if (active) setApps(result); });
    void scan.catch((reason) => { if (active) setError(message(reason)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [mode, path, revision, useSu, device.target.serial, device.target.server_port, device.target.transport_id]);

  function navigate(next: string) {
    const normalized = next.replace(/\/+$/, "") || "/";
    setPath(normalized); setAddress(normalized);
    if (normalized === path) setRevision((value) => value + 1);
  }

  const measured = directories.reduce((total, item) => total + (item.bytes ?? 0), 0);
  const incomplete = directories.filter((item) => item.partial || item.bytes == null).length;
  const appSearch = query.trim().toLowerCase();
  const visibleApps = apps?.items.filter((item) => `${item.label} ${item.package}`.toLowerCase().includes(appSearch)) ?? [];
  const pages = usePages(mode === "folders" ? directories.length : visibleApps.length, JSON.stringify([mode, path, appSearch]));
  const hasRows = mode === "folders" ? directories.length > 0 : visibleApps.length > 0;

  return <>
    <Heading title="存储分析" description={`${device.name} · 按占用从大到小排序`}>
      <Button icon={ArrowLeft} onClick={close}>返回文件</Button>
      <Button icon={RefreshCw} onClick={() => setRevision((value) => value + 1)} disabled={loading}>重新扫描</Button>
    </Heading>
    <div className="file-view-controls" role="group" aria-label="分析范围">
      <Button icon={Folder} aria-pressed={mode === "folders"} onClick={() => setMode("folders")}>目录占用</Button>
      <Button icon={ChartBar} aria-pressed={mode === "apps"} onClick={() => setMode("apps")}>应用占用</Button>
    </div>
    {mode === "folders" ? <>
      <form className="panel path-bar" onSubmit={(event) => { event.preventDefault(); navigate(address); }}>
        <Button icon={ArrowUp} aria-label="分析上一级目录" disabled={path === "/"} onClick={() => navigate(path.slice(0, path.lastIndexOf("/")) || "/")} />
        <FolderOpen size={17} /><input aria-label="分析目录" value={address} onChange={(event) => setAddress(event.target.value)} />
        <Button type="submit">分析</Button><Button onClick={() => navigate("/sdcard")}>共享存储</Button>
        {permission && permission !== "shell" && <Button onClick={() => navigate("/data")}>数据分区</Button>}
        <Button onClick={() => browse(path)}>在文件管理中打开</Button>
      </form>
      {!loading && !error && <p className="muted">已统计 {bytes(measured)} · {directories.length} 项{incomplete > 0 && ` · ${incomplete} 项未完整读取`}</p>}
    </> : <div className="filters">
      <label className="search-box"><Search size={16} /><input aria-label="搜索应用占用" placeholder="查找应用或包名" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {!loading && apps && <span className="muted">已读取 {apps.items.length} / {apps.scanned} 个应用{apps.items.length < apps.scanned && " · 部分应用未提供统计"}</span>}
    </div>}
    {error && <ErrorLine>{error}</ErrorLine>}
    {loading && <Empty icon={ChartBar} title={mode === "folders" ? "正在扫描目录" : "正在统计应用占用"}><p>读取时间取决于项目数量和设备速度。</p></Empty>}
    {!loading && !error && !hasRows && <Empty icon={ChartBar} title={mode === "folders" ? "目录没有可列出的项目" : "没有匹配的应用统计"} />}
    {!loading && !error && <Pager model={pages} label="空间统计" />}
    {!loading && !error && hasRows && <section className="panel table-panel storage-results">
      {mode === "folders" ? <table><thead><tr><th scope="col">名称</th><th scope="col">占用</th><th scope="col">占已统计空间</th></tr></thead>
        <tbody ref={pages.listRef}>{directories.slice(pages.start, pages.end).map((item) => {
          const Icon = item.kind === "dir" ? Folder : item.kind === "link" ? Link : File;
          return <tr key={item.name}>
            <td>{item.kind === "dir" ? <button type="button" className="file-name" onClick={() => navigate(remoteJoin(path, item.name))}><Icon size={16} /><span>{item.name}</span></button>
              : <span className="file-name"><Icon size={16} /><span>{item.name}</span></span>}</td>
            <td>{item.bytes == null ? "未读取" : `${item.partial ? "至少 " : ""}${bytes(item.bytes)}`}</td>
            <td>{item.bytes != null && measured > 0 && <div className="storage-share"><progress aria-label={`${item.name} 占已统计空间`} value={item.bytes} max={measured} /><small>{(item.bytes * 100 / measured).toFixed(1)}%</small></div>}</td>
          </tr>;
        })}</tbody>
      </table> : <table><thead><tr><th scope="col">应用 / 包名</th><th scope="col">应用</th><th scope="col">数据（不含缓存）</th><th scope="col">缓存</th><th scope="col">总占用</th><th scope="col" className="row-actions">操作</th></tr></thead>
        <tbody ref={pages.listRef}>{visibleApps.slice(pages.start, pages.end).map((item) => {
          const name = appLabel(item.package, item.label);
          return <tr key={item.package}><td><div className="label-cell"><div><strong>{name}</strong>{name !== item.package && <code>{item.package}</code>}</div></div></td>
            <td>{bytes(item.app_bytes)}</td><td>{bytes(item.data_bytes)}</td><td>{bytes(item.cache_bytes)}</td><td><strong>{bytes(item.total_bytes)}</strong></td>
            <td className="row-actions"><Button icon={Eraser} aria-label={`清除 ${name} 的应用数据`}
              disabled={!apps || item.package === "android"} title={item.package === "android" ? "Android 系统框架的数据不可清除" : undefined}
              onClick={() => { if (apps) setAppToClear({ name, packageName: item.package, userId: apps.user_id }); }}>清除应用数据</Button></td>
          </tr>;
        })}</tbody>
      </table>}
    </section>}
    {appToClear && <ClearAppData {...appToClear} device={device} close={() => setAppToClear(undefined)} cleared={() => {
      notify(`已清除 ${appToClear.name} 的应用数据`);
      setAppToClear(undefined); setRevision((value) => value + 1);
    }} />}
  </>;
}
