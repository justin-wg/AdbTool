import { useState } from "react";
import { Play, RefreshCw, Search, Server, Square } from "lucide-react";
import { appLabel, message, request, type Device } from "./adb";
import { Badge, Button, Empty, ErrorLine, Heading, Modal, Pager, usePages } from "./ui";

interface AppService {
  component: string; label: string; declares_foreground: boolean;
  state: "foreground" | "background" | "pending" | "stopped" | "unknown";
  start_requested: boolean; restriction: string;
}
export interface ServiceScan {
  user_id: number; apps: AppService[]; binders: { name: string; interface: string }[];
  apps_error: string | null; runtime_error: string | null; binder_error: string | null;
}

const states = { foreground: "运行中", background: "运行中", pending: "等待运行", stopped: "未运行", unknown: "未知" } as const;
const isRunning = (service: AppService) => service.state === "foreground" || service.state === "background";

export function Services({ device, useSu, api, scan, loading, error, refresh, notify }: {
  device: Device; useSu: boolean; api: number; scan?: ServiceScan; loading: boolean; error?: string;
  refresh: () => void; notify: (text: string) => void;
}) {
  const [section, setSection] = useState<"apps" | "binders">("apps");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<{ service: AppService; foreground: boolean; stop: boolean }>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const search = query.trim().toLowerCase();
  const apps = (scan?.apps ?? []).filter((service) =>
    (filter === "all" || (filter === "running" ? isRunning(service) : service.state === "stopped")) &&
    (service.component.toLowerCase().includes(search) || service.label.toLowerCase().includes(search)));
  const binders = (scan?.binders ?? []).filter((service) =>
    service.name.toLowerCase().includes(search) || service.interface.toLowerCase().includes(search));
  const pages = usePages(section === "apps" ? apps.length : binders.length, JSON.stringify([section, filter, search]));
  const scanComplete = !!scan && !loading && !error;
  const appsComplete = scanComplete && !scan.apps_error && (filter === "all" || !scan.runtime_error);
  const bindersComplete = scanComplete && !scan.binder_error;

  async function apply() {
    if (busy || !pending || !scan) return;
    setBusy(true); setActionError("");
    try {
      const action = pending.stop ? "stop" : pending.foreground ? "start_foreground" : "start";
      await request("manage_service", { target: device.target, userId: scan.user_id, component: pending.service.component, useSu, action });
      setPending(undefined);
      notify(pending.stop ? "已发送停止请求" : "已发送启动请求");
      refresh();
    } catch (reason) { setActionError(message(reason)); }
    finally { setBusy(false); }
  }

  return <>
    <Heading title="设备服务" description={scan ? `${device.name} · Android 用户 ${scan.user_id}` : device.name}>
      <Button icon={RefreshCw} disabled={loading || busy} onClick={refresh}>刷新</Button>
    </Heading>
    <div className="actions" role="group" aria-label="服务类别">
      <Button aria-pressed={section === "apps"} onClick={() => setSection("apps")}>应用服务</Button>
      <Button aria-pressed={section === "binders"} onClick={() => setSection("binders")}>系统 Binder</Button>
    </div>
    <div className="filters">
      <label className="search-box"><Search size={16} /><input aria-label="搜索服务" placeholder="搜索服务名或所属应用" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {section === "apps" && <select aria-label="筛选运行状态" value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="all">全部状态</option><option value="running">运行中</option><option value="stopped">未运行</option>
      </select>}
      <Pager model={pages} label="服务列表" />
    </div>
    {error && <ErrorLine>{scan ? "服务列表刷新失败，以下是上次读取的结果。" : "服务列表读取失败。"} <code>{error}</code></ErrorLine>}
    {section === "apps" ? <>
      {scan?.apps_error && <ErrorLine>已安装服务清单读取失败，仅显示可读取的运行记录。{scan.apps_error}</ErrorLine>}
      {scan?.runtime_error && <ErrorLine>运行状态读取失败。{scan.runtime_error}</ErrorLine>}
      <section className="panel table-panel">
        <table><thead><tr><th scope="col">服务 / 所属应用</th><th scope="col">运行类型</th><th scope="col">状态</th><th scope="col" className="row-actions">操作</th></tr></thead>
          <tbody ref={pages.listRef}>{apps.slice(pages.start, pages.end).map((service) => {
            const [pkg, name] = service.component.split("/");
            const running = isRunning(service);
            const stop = running || service.state === "pending";
            const restriction = service.restriction || (service.state === "unknown" ? "运行状态未知" :
              stop && !service.start_requested ? "服务由应用或系统绑定，无法单独停止" : "");
            return <tr key={service.component}>
              <td><div className="label-cell"><div><strong>{name.slice(name.lastIndexOf(".") + 1)}</strong><code title={name}>{appLabel(pkg, service.label)} · {pkg}</code></div></div></td>
              <td>{service.state === "foreground" ? "前台" : service.state === "background" ? "后台" : service.declares_foreground ? "声明前台类型" : "—"}</td>
              <td><Badge tone={running ? "online" : service.state === "pending" ? "warning" : "neutral"}>{states[service.state]}</Badge>
                {running && !service.start_requested && <small className="service-note muted">绑定中</small>}</td>
              <td className="row-actions service-controls">
                <Button icon={stop ? Square : Play} title={restriction || undefined} disabled={!!restriction || loading || !!error}
                  aria-label={`${stop ? "停止" : "启动"} ${service.component}`}
                  onClick={() => { setActionError(""); setPending({ service, foreground: service.declares_foreground, stop }); }}>{stop ? "停止" : "启动"}</Button>
                {restriction && <small className="service-note muted">{restriction}</small>}
              </td>
            </tr>;
          })}</tbody></table>
        {!apps.length && loading && <Empty icon={Server} title="正在读取服务" />}
        {!apps.length && appsComplete && <Empty icon={Server} title="没有可显示的应用服务" />}
      </section>
      {scan && (apps.length > 0 || appsComplete) && <small className="muted">{apps.length} / {scan.apps.length} 项应用服务</small>}
    </> : <>
      {scan?.binder_error && <ErrorLine>{scan.binder_error}</ErrorLine>}
      <section className="panel table-panel">
        <table><thead><tr><th scope="col">服务名</th><th scope="col">接口</th><th scope="col">状态</th></tr></thead>
          <tbody ref={pages.listRef}>{binders.slice(pages.start, pages.end).map((service) => <tr key={service.name}><td>{service.name}</td><td className="binder-interface"><code>{service.interface || "—"}</code></td><td><Badge tone="online">已注册</Badge></td></tr>)}</tbody>
        </table>
        {!binders.length && loading && <Empty icon={Server} title="正在读取系统 Binder" />}
        {!binders.length && bindersComplete && <Empty icon={Server} title="没有可显示的系统 Binder" />}
      </section>
      {scan && (binders.length > 0 || bindersComplete) && <small className="muted">{binders.length} / {scan.binders.length} 项 · 由系统管理</small>}
    </>}
    {pending && <Modal title={pending.stop ? "停止服务" : "启动服务"} description={`${device.name} · Android 用户 ${scan?.user_id}`}
      close={() => setPending(undefined)} dismissible={!busy}>
      <div className="dialog-body">
        <div className="label-cell"><div><code>{pending.service.component}</code></div></div>
        {pending.stop ? <p>停止该服务可能影响所属应用正在运行的功能。</p> :
          (api >= 26 || pending.service.declares_foreground) && <label className="filters">启动方式
            <select value={pending.foreground ? "foreground" : "normal"} disabled={busy}
              onChange={(event) => setPending({ ...pending, foreground: event.target.value === "foreground" })}>
              <option value="normal">普通启动</option><option value="foreground">按前台服务启动</option>
            </select>
          </label>}
        {actionError && <ErrorLine>{actionError}</ErrorLine>}
        <footer className="dialog-actions">
          <Button autoFocus disabled={busy} onClick={() => setPending(undefined)}>取消</Button>
          <Button variant={pending.stop ? "danger" : "primary"} disabled={busy || loading || !!error} onClick={() => void apply()}>
            {busy ? "处理中…" : pending.stop ? "停止服务" : "启动服务"}
          </Button>
        </footer>
      </div>
    </Modal>}
  </>;
}
