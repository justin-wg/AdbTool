import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { Download, Eraser, PackageMinus, Power, Trash2 } from "lucide-react";
import { bytes, message, request, type AndroidApp, type AppMetadata, type AppStorage, type Device } from "./adb";
import { Button, ErrorLine, Modal, Sections } from "./ui";

type UninstallMode = "keep_data" | "remove_data";

export function ClearAppData({ name, packageName, userId, device, close, cleared }: {
  name: string; packageName: string; userId: number; device: Device; close: () => void; cleared: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function clear() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await request("clear_app_data", { target: device.target, package: packageName, userId });
      cleared();
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  }

  return <Modal title="清除应用数据" description={`${device.name} · Android 用户 ${userId}`} close={close} dismissible={!busy}>
    <div className="dialog-body">
      <div className="label-cell"><div><strong>{name}</strong>{name !== packageName && <code>{packageName}</code>}</div></div>
      <p>应用会保留。此用户的应用数据和缓存会被删除，包括本地登录状态、设置和应用内保存的数据。清除后无法撤回。</p>
      {error && <ErrorLine>{error}</ErrorLine>}
      <footer className="dialog-actions">
        <Button autoFocus disabled={busy} onClick={close}>取消</Button>
        <Button icon={Eraser} variant="danger" disabled={busy} onClick={() => void clear()}>{busy ? "正在清除…" : "确认清除数据"}</Button>
      </footer>
    </div>
  </Modal>;
}

export function AppOperations({ app, name, metadata, device, useSu, close, removed }: {
  app: AndroidApp; name: string; metadata?: AppMetadata; device: Device; useSu: boolean; close: () => void; removed: (notice: string) => void;
}) {
  const [section, setSection] = useState("操作");
  const [action, setAction] = useState<"menu" | "toggle" | "clear_data" | UninstallMode>("menu");
  const [changing, setChanging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [notice, setNotice] = useState("");
  const [storage, setStorage] = useState<AppStorage>();
  const [storageRevision, setStorageRevision] = useState(0);
  const [storageError, setStorageError] = useState("");
  const [uninstallError, setUninstallError] = useState("");
  const args = { target: device.target, package: app.package, userId: app.user_id };

  useEffect(() => {
    let active = true;
    request<AppStorage>("app_storage", { ...args, useSu })
      .then((result) => { if (active) setStorage(result); })
      .catch((reason) => { if (active) setStorageError(message(reason)); });
    return () => { active = false; };
  }, [device.target.serial, device.target.transport_id, device.target.server_port, app.package, app.user_id, useSu, storageRevision]);

  async function applyAction(mode: UninstallMode | "toggle") {
    if (changing) return;
    setChanging(true); setUninstallError("");
    try {
      if (mode === "toggle") {
        await request("set_system_app_enabled", { ...args, enabled: !app.enabled });
        removed(app.enabled ? "已停用应用" : "已启用应用");
      } else {
        await request("uninstall_app", { ...args, mode });
        removed(mode === "keep_data" ? "已卸载，保留应用数据和缓存" : "已卸载并清除应用数据");
      }
    } catch (reason) { setUninstallError(message(reason)); }
    finally { setChanging(false); }
  }

  async function exportApk() {
    setExporting(true); setExportError(""); setNotice("");
    try {
      const split = await request<boolean>("app_has_split_apks", args);
      const extension = split ? "tar" : "apk";
      const local = await save({
        defaultPath: `${app.package}.${extension}`,
        filters: [{ name: split ? "APK 文件集（TAR）" : "Android APK", extensions: [extension] }],
      });
      if (!local) return;
      await request("export_apk", { ...args, useSu, split, local });
      setNotice(split ? "已导出完整 APK 文件集" : "APK 导出完成");
    } catch (reason) { setExportError(message(reason)); }
    finally { setExporting(false); }
  }

  if (action === "clear_data") return <ClearAppData name={name} packageName={app.package} userId={app.user_id} device={device}
    close={() => setAction("menu")} cleared={() => {
      setStorage(undefined); setStorageError(""); setStorageRevision((value) => value + 1);
      setNotice("已清除应用数据"); setAction("menu");
    }} />;

  const toggleText = app.enabled ? "停用应用" : "启用应用";
  const title = { menu: "应用详情", toggle: toggleText, keep_data: "卸载并保留数据", remove_data: "卸载并清除数据" }[action];
  const date = (timestamp?: number | null) => timestamp == null ? null : new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
  const infoRows = ([
    ["版本", metadata?.version_name], ["版本代码", metadata?.version_code],
    ["首次安装", date(metadata?.first_install_time)], ["最近更新", date(metadata?.last_update_time)],
    ["最低 Android API", metadata?.min_sdk], ["目标 Android API", metadata?.target_sdk],
  ] as const).filter(([, value]) => value != null);
  const storageRows = storage && ([
    ["应用", storage.app_bytes], ["应用数据（不含缓存）", storage.data_bytes],
    ["缓存", storage.cache_bytes], ["总占用", storage.total_bytes],
    ...(storage.apk_bytes == null ? [] : [["APK 文件合计", storage.apk_bytes] as const]),
  ] as const);

  return <Modal title={title} description={`${device.name} · Android 用户 ${app.user_id}`} close={close} dismissible={!changing && !exporting}>
    <div className="dialog-body">
      <div className="label-cell"><div><strong>{name}</strong>{name !== app.package && <code>{app.package}</code>}</div></div>
      {action === "menu" ? <>
        <Sections label="应用详情分类" options={["操作", "版本信息", "空间占用"]} value={section} change={setSection} />
        {section === "版本信息" && <section className="panel field-group"><h3>版本与安装信息</h3><dl>
          {infoRows.length ? infoRows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)
            : <div><dt>版本</dt><dd className="muted">暂无版本信息</dd></div>}
        </dl></section>}
        {section === "空间占用" && <>
        {!storage && !storageError && <p role="status" className="muted">正在读取空间占用…</p>}
        {storageError && <ErrorLine>{storageError}</ErrorLine>}
        {storageRows && <section className="panel field-group"><h3>空间占用</h3><dl>{storageRows.map(([label, size]) =>
          <div key={label}><dt>{label}</dt><dd>{size == null ? "设备未提供" : bytes(size)}</dd></div>)}</dl></section>}
        {storage?.warning && <details className="app-metadata-error"><summary>查看统计不可用的原因</summary><pre>{storage.warning}</pre></details>}
        </>}
        {section === "操作" && <>
        <p className="muted">{metadata?.version_name && `版本 ${metadata.version_name} · `}{storage?.total_bytes != null ? `总占用 ${bytes(storage.total_bytes)}` : storageError || storage ? "暂无总占用数据" : "正在读取空间占用…"}</p>
        {exportError && <ErrorLine>{exportError}</ErrorLine>}
        {notice && <p role="status" className="muted">{notice}</p>}
        <div className="app-operation-list">
          <Button icon={Download} disabled={exporting} onClick={() => void exportApk()}>{exporting ? "正在导出 APK…" : "导出 APK"}</Button>
          <Button icon={Eraser} disabled={exporting || app.package === "android"} title={app.package === "android" ? "Android 系统框架的数据不可清除" : undefined}
            onClick={() => setAction("clear_data")}>清除应用数据</Button>
          {app.system ? <>
          <Button icon={Power} disabled={!app.can_toggle || exporting} onClick={() => { setUninstallError(""); setAction("toggle"); }}>{toggleText}</Button>
          {!app.can_toggle && <small className="muted">此系统应用的启停操作不可用。</small>}
        </> : <>
          <Button icon={PackageMinus} disabled={exporting} onClick={() => { setUninstallError(""); setAction("keep_data"); }}>卸载并保留数据</Button>
          <Button icon={Trash2} disabled={exporting} onClick={() => { setUninstallError(""); setAction("remove_data"); }}>卸载并清除数据</Button>
        </>}</div></>}
      </> : <>
        <p>{action === "toggle" ? (app.enabled ? "停用后，此用户需要重新启用应用才能启动。" : "为此用户重新启用该应用。")
          : action === "keep_data" ? "卸载后保留此用户的应用数据和缓存。" : "卸载时会删除此用户的应用数据和缓存。"}</p>
        {uninstallError && <ErrorLine>{uninstallError}</ErrorLine>}
        <footer className="dialog-actions">
          <Button autoFocus disabled={changing} onClick={() => setAction("menu")}>取消</Button>
          <Button variant={action === "toggle" && !app.enabled ? "primary" : "danger"} icon={action === "toggle" ? Power : Trash2} disabled={changing} onClick={() => void applyAction(action)}>{changing ? "处理中…" : title}</Button>
        </footer>
      </>}
    </div>
  </Modal>;
}
