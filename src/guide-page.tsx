import { useEffect, useState } from "react";
import { BookOpen, Copy, Info, Lock, Search, Terminal } from "lucide-react";
import { message, request, type Device, type DeviceInfo } from "./adb";
import { availability, guideExample, guides } from "./commands";
import { Badge, Button, Empty, ErrorLine, Heading, usePages, Pager } from "./ui";

export function GuidePage({ device, info, api, adbReady, notify }: {
  device: Device | undefined; info: DeviceInfo | undefined; api: number;
  adbReady: boolean; notify: (text: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [selected, setSelected] = useState(guides[0].name);
  const [probes, setProbes] = useState<Record<string, boolean>>();
  const [probeError, setProbeError] = useState("");
  const [reference, setReference] = useState("");
  const [source, setSource] = useState("");
  const [running, setRunning] = useState(false);
  const visible = guides.filter((item) => (scope === "all" || item.scope === scope) && `${item.name} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  const pages = usePages(visible.length, JSON.stringify([scope, query]));
  const group = visible.slice(pages.start, pages.end);
  const guide = group.find(item => item.name === selected) ?? group[0];
  const status = guide ? availability(guide, api, probes, info?.permission, adbReady, info?.su_available) : "";
  useEffect(() => {
    let active = true;
    if (device?.state === "device") {
      request<Record<string, boolean>>("check_commands", { target: device.target })
        .then((result) => { if (active) setProbes(result); })
        .catch((error) => { if (active) setProbeError(message(error)); });
    }
    return () => { active = false; };
  }, [device?.target.serial, device?.target.transport_id, device?.state]);

  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); notify("命令已复制"); } catch (error) { notify(message(error)); }
  }

  async function showReference(value: string) {
    setSource(value); setRunning(true); setReference("");
    try {
      setReference(await request<string>("command_reference", { target: device?.target ?? null, source: value }));
    } catch (error) { setReference(message(error)); } finally { setRunning(false); }
  }

  return <>
    <Heading title="ADB 命令手册" description="按当前环境查看命令用途、参数和可用性">
      {api > 0 && <Badge>API {api}</Badge>}<Badge tone={info?.permission !== "shell" && info?.permission ? "accent" : "neutral"}>{info?.permission ? info.permission === "shell" ? "Shell" : "Root" : "权限待检测"}</Badge>
    </Heading>
    {probeError && <ErrorLine>{probeError}</ErrorLine>}
    <div className="guide-layout">
      <aside className="panel guide-index">
        <div className="guide-filter">
          <label className="search-box"><Search size={16} /><input aria-label="搜索命令" placeholder="搜索命令或用途" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <select aria-label="命令范围" value={scope} onChange={(event) => setScope(event.target.value)}><option value="all">全部命令</option><option value="shell">设备 Shell</option><option value="host">电脑端 ADB</option><option value="root">Root</option></select>
        </div>
        <Pager model={pages} label="命令索引" />
        <div ref={pages.listRef} className="guide-results">{group.map((item) => <button type="button" key={item.name} aria-pressed={guide?.name === item.name} onClick={() => setSelected(item.name)}>
          {item.scope === "root" ? <Lock size={16} /> : <Terminal size={16} />}<div><code>{item.name}</code><small>{item.description}</small></div>
        </button>)}</div>
        {!visible.length && <Empty icon={BookOpen} title="没有匹配的命令" />}
      </aside>
      <div className="guide-content">
        {guide && <section className="panel command-detail">
          <header><h3><code>{guide.name}</code></h3><Badge tone={status.includes("已检测") || status.includes("可用") ? "accent" : status.includes("需要") || status.includes("不支持") ? "warning" : "neutral"}>{status}</Badge></header>
          <p>{guide.description}</p>
          <div className="example">
            <div><span>命令示例</span><Button icon={Copy} onClick={() => void copy(guideExample(guide, device?.target))}>复制命令</Button></div>
            <code>{guideExample(guide, device?.target)}</code>
          </div>
          <div className="syntax"><strong>语法</strong><code>{guide.usage}</code></div>
          <details key={guide.name} className="reference"><summary>参数说明（{guide.args.length}）</summary><table className="parameters"><thead><tr><th scope="col">参数</th><th scope="col">含义</th></tr></thead>
            <tbody>{guide.args.map(([flag, meaning]) => <tr key={flag}><td><code>{flag}</code></td><td>{meaning}</td></tr>)}</tbody>
          </table></details>
          <div className="guide-note"><Info size={15} />{guide.sensitive ? "示例会改变设备状态或写入文件，执行前请核对目标。" : guide.scope === "shell" ? "命令探测确认了程序是否存在。具体参数和权限以设备帮助为准。" : "示例可复制到终端使用。"}</div>
        </section>}
        <details className="panel reference">
          <summary>当前环境的原始帮助</summary>
          <div className="actions">
            {([["desktop", "电脑端 ADB"], ["services", "设备服务列表"], ["packages", "包管理参数"], ["activity", "活动管理参数"]] as const).map(([value, label]) =>
              <Button key={value} disabled={running || (value === "desktop" ? !adbReady : device?.state !== "device")} aria-pressed={source === value} onClick={() => void showReference(value)}>{label}</Button>)}
          </div>
          {running && <p className="muted">正在读取帮助</p>}
          {reference && <pre>{reference}</pre>}
        </details>
      </div>
    </div>
  </>;
}
