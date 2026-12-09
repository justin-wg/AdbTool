import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { Resource } from "@tauri-apps/api/core";
import { FilePreview } from "./file-preview";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ArrowUp, ChartBar, CircleCheck, Download, File as FileIcon, Folder, FolderOpen, FolderPlus, House, LayoutGrid, Link, List, Pencil, RefreshCw, Shield, Table2, Trash2, Upload } from "lucide-react";
import { bytes, message, remoteJoin, request, type Device, type DeviceInfo, type Entry } from "./adb";
import { Badge, Button, Empty, ErrorLine, Heading, Modal, Pager, usePages } from "./ui";
import { StorageAnalysis } from "./storage-analysis";

interface Task {
  id: string; name: string; device: string; direction: "upload" | "download"; state: "active" | "done" | "error";
  bytes?: number; total?: number; error?: string;
}

export function useTransfers() {
  const [tasks, setTasks] = useState<Task[]>([]);
  useEffect(() => {
    const subscription = listen<{ id: string; bytes: number; total: number }>("transfer-progress", ({ payload }) => {
      setTasks((items) => items.map((task) => task.id === payload.id ? { ...task, bytes: payload.bytes, total: payload.total } : task));
    });
    return () => { void subscription.then((unsubscribe) => unsubscribe()).catch(() => undefined); };
  }, []);
  return { tasks, start: async (device: Device, root: boolean, direction: Task["direction"], name: string, remote: string, local: string | File, folder = false) => {
    const id = crypto.randomUUID();
    setTasks((items) => [{ id, name, device: device.name, direction, state: "active" }, ...items]);
    let staged: Resource | undefined;
    try {
      if (typeof local !== "string") {
        staged = new Resource(await request<number>("begin_file_drop", { size: local.size }));
        const chunkSize = 1024 * 1024;
        for (let offset = 0; offset < local.size; offset += chunkSize) {
          const data = await local.slice(offset, offset + chunkSize).arrayBuffer();
          await request("append_file_drop", data, { headers: {
            "x-file-id": String(staged.rid), "x-file-offset": String(offset),
          } });
        }
      }
      await request("transfer_file", { id, target: device.target, root, direction, remote, local: staged ? { rid: staged.rid } : local, folder });
      setTasks((items) => items.map((item) => item.id === id ? { ...item, state: "done" } : item));
      return true;
    } catch (error) {
      setTasks((items) => items.map((item) => item.id === id ? { ...item, state: "error", error: message(error) } : item));
      return false;
    } finally { await staged?.close().catch(() => undefined); }
  } };
}

const initialPath = "/sdcard";
const views = [["details", "详情", Table2], ["list", "列表", List], ["grid", "图标", LayoutGrid]] as const;
type FileOperation = "new_folder" | "rename" | "remove";

export function Files({ device, permission, transfers, notify }: {
  device: Device; permission: DeviceInfo["permission"] | undefined; transfers: ReturnType<typeof useTransfers>; notify: (text: string) => void;
}) {
  const root = permission === "su";
  const [path, setPath] = useState(initialPath);
  const [address, setAddress] = useState(initialPath);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selected, setSelected] = useState("");
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [view, setView] = useState<(typeof views)[number][0]>("details");
  const [analysis, setAnalysis] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; entry?: Entry }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const [dialog, setDialog] = useState<{ type: FileOperation; directory: string; entry?: Entry }>();
  const [name, setName] = useState("");
  const [operationError, setOperationError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Entry>();
  const [dropDirectory, setDropDirectory] = useState<string>();
  const [queueOpen, setQueueOpen] = useState(false);
  const pages = usePages(entries.length, JSON.stringify([path, view]));
  const queuePages = usePages(transfers.tasks.length, String(queueOpen));
  const shown = entries.slice(pages.start, pages.end);
  const entry = shown.find((item) => item.name === selected);

  useEffect(() => {
    if (analysis) return;
    let active = true;
    setLoading(true); setError("");
    request<Entry[]>("list_files", { target: device.target, root, path })
      .then((list) => { if (active) { setEntries(list); setSelected((current) => list.some((item) => item.name === current) ? current : ""); } })
      .catch((reason) => { if (active) { setError(message(reason)); setEntries([]); setSelected(""); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [device.target.serial, device.target.transport_id, device.target.server_port, path, root, reload, analysis]);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") setMenu(undefined); };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", dismiss); window.removeEventListener("keydown", escape); };
  }, [menu]);

  function navigate(next: string) {
    const normalized = next.replace(/\/+$/, "") || "/";
    setMenu(undefined);
    setPath(normalized); setAddress(normalized); setSelected(""); setEntries([]);
    if (normalized === path) setReload((i) => i + 1);
  }

  async function transfer(direction: Task["direction"], item?: Entry) {
    setMenu(undefined);
    try {
      if (direction === "upload") {
        const directory = item?.kind === "dir" ? remoteJoin(path, item.name) : path;
        const paths = await open({ multiple: true, directory: false });
        if (!paths) return;
        await Promise.all((Array.isArray(paths) ? paths : [paths]).map(async (local) => {
          const filename = local.split(/[\\/]/).at(-1) ?? "";
          return transfers.start(device, root, direction, filename, remoteJoin(directory, filename), local);
        }));
        setReload((n) => n + 1);
      } else if (item) {
        const folder = item.kind === "dir";
        const local = await save({ defaultPath: folder ? `${item.name}.tar` : item.name });
        if (local) await transfers.start(device, root, direction, item.name, remoteJoin(path, item.name), local, folder);
      }
    } catch (reason) { notify(message(reason)); }
  }

  function openEntry(item: Entry) {
    setMenu(undefined);
    if (item.kind === "dir") navigate(remoteJoin(path, item.name));
    else setPreview(item);
  }

  function dragTarget(event: DragEvent) {
    const folder = (event.target as Element).closest<HTMLElement>("[data-folder]")?.dataset.folder;
    return folder ? remoteJoin(path, folder) : path;
  }

  async function dropFiles(event: DragEvent) {
    event.preventDefault();
    setDropDirectory(undefined);
    if (loading || error) return;
    const directory = dragTarget(event);
    const files = Array.from(event.dataTransfer.files);
    if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
      notify("请拖入普通文件，暂不支持上传文件夹。");
      return;
    }
    if (!files.length) return;
    setMenu(undefined);
    let uploaded = 0;
    for (const file of files) {
      if (await transfers.start(device, root, "upload", file.name, remoteJoin(directory, file.name), file)) uploaded++;
    }
    if (uploaded) setReload(n => n + 1);
    notify(uploaded === files.length ? `已上传 ${uploaded} 个文件到 ${directory}` : `已上传 ${uploaded} / ${files.length} 个文件，失败原因可在传输队列查看`);
  }

  function action(type: FileOperation, item?: Entry) {
    if (type !== "new_folder" && !item) return;
    setMenu(undefined);
    setOperationError("");
    setName(type === "rename" ? item?.name ?? "" : "");
    setDialog({ type, directory: path, entry: item });
  }

  async function mutate(event: React.FormEvent) {
    event.preventDefault();
    if (!dialog || busy) return;
    setBusy(true); setOperationError("");
    try {
      const from = remoteJoin(dialog.directory, dialog.type === "new_folder" ? name : dialog.entry!.name);
      const to = dialog.type === "rename" ? remoteJoin(dialog.directory, name) : null;
      if (from === to) { setDialog(undefined); return; }
      await request("file_action", { target: device.target, root, action: dialog.type, path: from, to });
      setSelected(""); setDialog(undefined); setReload((i) => i + 1);
    } catch (reason) { setOperationError(message(reason)); } finally { setBusy(false); }
  }

  function openContext(x: number, y: number, item?: Entry) {
    if (loading || error) return;
    setSelected(item?.name ?? "");
    const height = item?.kind === "dir" ? 207 : item ? 169 : 94;
    setMenu({ x: Math.max(8, Math.min(x, window.innerWidth - 228)), y: Math.max(8, Math.min(y, window.innerHeight - height)), entry: item });
  }

  function pointerContext(event: MouseEvent, item?: Entry) {
    event.preventDefault(); event.stopPropagation();
    openContext(event.clientX, event.clientY, item);
  }

  function keyboardContext(event: KeyboardEvent, item?: Entry) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault(); event.stopPropagation();
    const location = event.currentTarget.getBoundingClientRect();
    openContext(location.left + 8, location.top + 16, item);
  }

  function fileButton(item: Entry, grid = false) {
    const Icon = item.kind === "dir" ? Folder : item.kind === "link" ? Link : FileIcon;
    return <button type="button" className={grid ? "file-tile" : "file-name"} aria-pressed={selected === item.name}
      onClick={() => setSelected(item.name)}
      onKeyDown={(event) => { keyboardContext(event, item); if (event.key === "Enter") { event.preventDefault(); openEntry(item); } }}>
      <Icon size={grid ? 32 : 16} /><span>{item.name}</span>
    </button>;
  }

  if (analysis) return <StorageAnalysis device={device} permission={permission} initialPath={path} notify={notify}
    close={() => setAnalysis(false)} browse={(next) => { navigate(next); setAnalysis(false); }} />;

  return <>
    <Heading title="设备文件" description={`浏览和传输 ${device.name} 上的文件`}>
      <Button onClick={() => setQueueOpen(true)}>传输队列{transfers.tasks.length > 0 && `（${transfers.tasks.length}）`}</Button>
      <Button icon={ChartBar} onClick={() => { setMenu(undefined); setAnalysis(true); }}>存储分析</Button>
      <Button icon={FolderPlus} onClick={() => action("new_folder")} disabled={loading}>新建文件夹</Button>
      <Button icon={Upload} variant="primary" disabled={loading} onClick={() => void transfer("upload")}>上传文件</Button>
    </Heading>
    <div className="file-layout" data-dragging={!!dropDirectory}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = loading || error ? "none" : "copy";
        if (!loading && !error) setDropDirectory(dragTarget(event));
      }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropDirectory(undefined); }}
      onDrop={event => void dropFiles(event).catch(reason => notify(message(reason)))}>
      {dropDirectory && <div role="status" className="drop-destination"><Upload size={16} />松开上传到 {dropDirectory}</div>}
      <div className="file-main">
        <form className="path-bar panel" onSubmit={(event) => { event.preventDefault(); navigate(address); }}>
          <Button icon={House} aria-label="返回 /sdcard" title="返回 /sdcard" onClick={() => navigate(initialPath)} />
          <Button icon={ArrowUp} aria-label="上一级目录" disabled={path === "/"} onClick={() => navigate(path.slice(0, path.lastIndexOf("/")) || "/")} />
          <FolderOpen size={17} />
          <input aria-label="设备路径" value={address} onChange={(event) => setAddress(event.target.value)} />
          <Button type="submit">前往</Button><Button icon={RefreshCw} aria-label="刷新目录" onClick={() => setReload((i) => i + 1)} disabled={loading} />
        </form>
        <div className="list-toolbar"><div className="file-view-controls" role="group" aria-label="文件视图">{views.map(([value, label, Icon]) =>
          <Button key={value} icon={Icon} aria-pressed={view === value} onClick={() => { setView(value); setMenu(undefined); }}>{label}</Button>)}</div>
        <Pager model={pages} label="当前目录" /></div>
        {error && <ErrorLine>{error}</ErrorLine>}
        <section className="panel table-panel file-surface" tabIndex={0} aria-label="当前目录文件"
          onContextMenu={pointerContext} onKeyDown={(event) => keyboardContext(event)}>
          {view === "grid" ? <ul ref={pages.listRef} className="file-grid">{shown.map((item) => <li key={item.name}
            data-folder={item.kind === "dir" ? item.name : undefined} data-drop-target={!!dropDirectory && item.kind === "dir" && dropDirectory === remoteJoin(path, item.name)} onDoubleClick={() => openEntry(item)}
            onContextMenu={(event) => pointerContext(event, item)}>{fileButton(item, true)}</li>)}</ul> :
            <table><thead><tr><th scope="col">名称</th>{view === "details" && <th scope="col">修改时间</th>}<th scope="col">大小</th></tr></thead>
              <tbody ref={pages.listRef}>{shown.map((item) => <tr key={item.name} data-selected={selected === item.name} data-folder={item.kind === "dir" ? item.name : undefined} data-drop-target={!!dropDirectory && item.kind === "dir" && dropDirectory === remoteJoin(path, item.name)}
                onDoubleClick={() => openEntry(item)} onContextMenu={(event) => pointerContext(event, item)}>
                <td>{fileButton(item)}</td>
                {view === "details" && <td className="file-date">{item.modified ? new Date(item.modified * 1000).toLocaleString("zh-CN", { hour12: false }) : "—"}</td>}
                <td>{item.kind === "dir" ? "—" : bytes(item.size)}</td>
              </tr>)}</tbody>
            </table>}
          {!entries.length && !error && <Empty icon={FolderOpen} title={loading ? "正在读取目录" : "文件夹为空"} />}
        </section>
        <div className="panel selected-bar">
          <span className="muted">{entry ? "已选 1 项" : "双击打开 · 拖入上传"}</span>
          <div className="actions">
            {entry?.kind === "dir" && <Button icon={FolderOpen} variant="ghost" onClick={() => navigate(remoteJoin(path, entry.name))}>打开文件夹</Button>}
            <Button icon={Download} variant="ghost" disabled={!entry || loading} onClick={() => void transfer("download", entry)}>{entry?.kind === "dir" ? "下载为 TAR" : "下载"}</Button>
            <Button icon={Pencil} variant="ghost" disabled={!entry || loading} onClick={() => action("rename", entry)}>重命名</Button>
            <Button icon={Trash2} variant="ghost" disabled={!entry || loading} onClick={() => action("remove", entry)}>删除</Button>
          </div>
        </div>
      </div>
    </div>
    {preview && <FilePreview target={device.target} root={root} path={remoteJoin(path, preview.name)}
      regular={preview.kind === "file"} saved={() => setReload(n => n + 1)}
      close={() => setPreview(undefined)} download={() => void transfer("download", preview)} />}
    {queueOpen && <Modal title="传输队列" close={() => setQueueOpen(false)}>
      <div className="dialog-body transfer-panel"><Pager model={queuePages} label="传输任务" />
        <h3><Badge tone="accent">{transfers.tasks.filter((item) => item.state === "active").length} 项进行中</Badge></h3>
        {transfers.tasks.length === 0 && <p className="muted">上传和下载任务会显示在这里。</p>}
        <div ref={queuePages.listRef} className="transfer-list">{transfers.tasks.slice(queuePages.start, queuePages.end).map((item) => <div key={item.id} className="transfer-item">
          <strong>{item.state === "done" ? <CircleCheck size={16} /> : item.direction === "download" ? <Download size={16} /> : <Upload size={16} />}{item.name}</strong>
          <small>{item.device} · {item.direction === "download" ? "下载" : "上传"} · {item.state === "active" ? "传输中" : item.state === "done" ? "已完成" : "失败"}</small>
          {item.state === "active" && <progress aria-label={`${item.name} 传输进度`} value={item.total ? item.bytes : undefined} max={item.total || 1} />}
          {item.error && <span className="transfer-error">{item.error}</span>}
        </div>)}</div>
        <footer><Shield size={15} />{permission && permission !== "shell" ? "Root · 当前授权" : "Shell · 当前权限"}</footer>
      </div>
    </Modal>}
    {menu && createPortal(<div className="file-context panel" ref={menuRef} role="group" aria-label="文件右键操作" style={{ left: menu.x, top: menu.y }}>
      {menu.entry ? <>
        {menu.entry.kind === "dir" && <Button icon={FolderOpen} variant="ghost" onClick={() => navigate(remoteJoin(path, menu.entry!.name))}>打开文件夹</Button>}
        <Button icon={Upload} variant="ghost" onClick={() => void transfer("upload", menu.entry)}>{menu.entry.kind === "dir" ? "上传到此文件夹" : "上传到所在目录"}</Button>
        <Button icon={Download} variant="ghost" onClick={() => void transfer("download", menu.entry)}>{menu.entry.kind === "dir" ? "下载为 TAR" : "下载"}</Button>
        <Button icon={Pencil} variant="ghost" onClick={() => action("rename", menu.entry)}>重命名</Button>
        <Button icon={Trash2} variant="ghost" onClick={() => action("remove", menu.entry)}>删除</Button>
      </> : <>
        <Button icon={FolderPlus} variant="ghost" onClick={() => action("new_folder")}>新建文件夹</Button>
        <Button icon={Upload} variant="ghost" onClick={() => void transfer("upload")}>上传文件</Button>
      </>}
    </div>, document.body)}
    {dialog && <Modal title={dialog.type === "new_folder" ? "新建文件夹" : dialog.type === "rename" ? "重命名" : "删除设备文件"} close={() => setDialog(undefined)} dismissible={!busy}>
      <form className="dialog-body" onSubmit={(event) => void mutate(event)}>
        {dialog.type === "remove" ? <p>确定从 {device.name} 删除 <strong>{remoteJoin(dialog.directory, dialog.entry!.name)}</strong>{dialog.entry?.kind === "dir" ? " 及其所有内容" : ""}？这个操作无法撤销。</p> :
          <label>{dialog.type === "rename" ? "新名称" : "文件夹名称"}<input autoFocus required value={name} onChange={(event) => setName(event.target.value)} /></label>}
        {operationError && <ErrorLine>{operationError}</ErrorLine>}
        <footer className="dialog-actions">
          <Button autoFocus={dialog.type === "remove"} onClick={() => setDialog(undefined)} disabled={busy}>取消</Button>
          <Button type="submit" variant={dialog.type === "remove" ? "danger" : "primary"} disabled={busy}>{busy ? "处理中" : dialog.type === "remove" ? "确认删除" : "保存"}</Button>
        </footer>
      </form>
    </Modal>}
  </>;
}
