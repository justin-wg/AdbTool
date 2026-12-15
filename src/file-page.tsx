import { Spacer, useVirtualRows } from "./virtual-rows";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { Resource } from "@tauri-apps/api/core";
import { sep } from "@tauri-apps/api/path";
import { FileBatchDialog } from "./file-batch-dialog";
import { downloadNames, selectFiles } from "./file-batch";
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
  const [selected, setSelected] = useState(new Set<string>());
  const anchor = useRef<string | undefined>(undefined);
  const [batch, setBatch] = useState<{ action: "rename" | "remove"; items: Entry[] }>();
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
  const grid = view === "grid" && !analysis;
  const range = useVirtualRows(entries.length, grid ? 104 : 42, grid);
  const positions = useRef(new Map<string, number>());
  const restore = useRef<number | undefined>(undefined);
  const [dragSpeed, setDragSpeed] = useState(0);
  useEffect(() => {
    if (!dragSpeed || !dropDirectory) return;
    let frame: number;
    function scroll() {
      const node = range.surface.current;
      if (!node) return;
      node.scrollTop += dragSpeed;
      frame = requestAnimationFrame(scroll);
    }
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [dragSpeed, dropDirectory, range.surface]);
  useLayoutEffect(() => {
    if (!entries.length || restore.current === undefined || !range.surface.current) return;
    range.surface.current.scrollTop = restore.current;
    restore.current = undefined;
  }, [entries, range.surface]);
  const queuePages = usePages(transfers.tasks.length, String(queueOpen));
  const shown = entries.slice(range.start, range.end);
  const chosen = useMemo(() => selected.size ? entries.filter(item => selected.has(item.name)) : [], [entries, selected]);
  const entry = chosen.length === 1 ? chosen[0] : undefined;
  const multiple = chosen.length > 1;
  const all = chosen.length > 0 && chosen.length === entries.length;

  function selectAll(checked: boolean) {
    anchor.current = undefined;
    setSelected(new Set(checked ? entries.map(item => item.name) : []));
  }

  function choose(event: MouseEvent, item: Entry, checkbox = false) {
    const range = event.shiftKey;
    const toggle = checkbox || event.ctrlKey || event.metaKey;
    setSelected(selectFiles(entries, selected, item.name, anchor.current, toggle, range));
    if (!range || !anchor.current) anchor.current = item.name;
  }

  function checkbox(item: Entry) {
    return <input type="checkbox" className="file-check" aria-label={"选择 " + item.name} checked={selected.has(item.name)}
      readOnly onClick={event => { event.stopPropagation(); choose(event, item, true); }}
      onDoubleClick={event => event.stopPropagation()} onKeyDown={event => keyboardContext(event, item)} />;
  }

  useEffect(() => {
    if (analysis) return;
    let active = true;
    setLoading(true); setError("");
    request<Entry[]>("list_files", { target: device.target, root, path })
      .then((list) => { if (active) { setEntries(list); setSelected(current => new Set(list.filter(item => current.has(item.name)).map(item => item.name))); } })
      .catch((reason) => { if (active) { setError(message(reason)); setEntries([]); selectAll(false); } })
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
    if (range.surface.current && entries.length) positions.current.set(view + path, range.surface.current.scrollTop);
    restore.current = positions.current.get(view + normalized) ?? 0;
    setPath(normalized); setAddress(normalized); selectAll(false); setEntries([]);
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

  async function downloadSelected() {
    setMenu(undefined);
    if (entry) return transfer("download", entry);
    if (!multiple) return;
    try {
      const directory = await open({ directory: true, multiple: false, title: "选择保存目录 · 文件夹将分别下载为 TAR" });
      if (!directory) return;
      const separator = sep();
      const base = directory.endsWith(separator) ? directory : directory + separator;
      const names = downloadNames(chosen, separator === "\\");
      let done = 0;
      for (const [i, item] of chosen.entries()) {
        if (await transfers.start(device, root, "download", names[i], remoteJoin(path, item.name), base + names[i], item.kind === "dir")) done++;
      }
      notify(done === chosen.length ? `已下载 ${done} 项到 ${directory}` : `已下载 ${done} / ${chosen.length} 项，失败原因可在传输队列查看`);
    } catch (reason) { notify(message(reason)); }
  }

  function openEntry(item: Entry) {
    setMenu(undefined);
    if (item.kind === "dir") navigate(remoteJoin(path, item.name));
    else setPreview(item);
  }

  function dragTarget(event: DragEvent) {
    const target = document.elementFromPoint(event.clientX, event.clientY) ?? event.target as Element;
    const folder = target.closest<HTMLElement>("[data-folder]")?.dataset.folder;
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

  function action(type: FileOperation) {
    const item = entry;
    if (type !== "new_folder" && multiple) {
      setMenu(undefined); setBatch({ action: type, items: chosen }); return;
    }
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
      selectAll(false); setDialog(undefined); setReload((i) => i + 1);
    } catch (reason) { setOperationError(message(reason)); } finally { setBusy(false); }
  }

  function openContext(x: number, y: number, item?: Entry) {
    if (loading || error) return;
    if (!item) selectAll(false);
    else if (!selected.has(item.name)) { anchor.current = item.name; setSelected(new Set([item.name])); }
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
    return <button type="button" className={grid ? "file-tile" : "file-name"} title={item.name} aria-pressed={selected.has(item.name)}
      onKeyDown={(event) => { keyboardContext(event, item); if (event.key === "Enter") { event.preventDefault(); openEntry(item); } }}>
      <Icon size={grid ? 32 : 16} /><span>{item.name}</span>
    </button>;
  }

  if (analysis) return <StorageAnalysis device={device} permission={permission} initialPath={path} notify={notify}
    close={() => setAnalysis(false)} browse={(next) => { navigate(next); setAnalysis(false); }} />;

  const selectionActions = <>
    <Button icon={Download} variant="ghost" disabled={!chosen.length || loading} onClick={() => void downloadSelected()}>
      {entry?.kind === "dir" ? "下载为 TAR" : multiple ? "批量下载" : "下载"}</Button>
    <Button icon={Pencil} variant="ghost" disabled={!chosen.length || loading} onClick={() => action("rename")}>{multiple ? "批量重命名" : "重命名"}</Button>
    <Button icon={Trash2} variant="ghost" disabled={!chosen.length || loading} onClick={() => action("remove")}>{multiple ? "批量删除" : "删除"}</Button>
  </>;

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
        if (!loading && !error) {
          setDropDirectory(dragTarget(event));
          const rect = range.surface.current?.getBoundingClientRect();
          const y = event.clientY;
          setDragSpeed(!rect || y < rect.top || y > rect.bottom ? 0 :
            y < rect.top + 44 ? -9 : y > rect.bottom - 44 ? 9 : 0);
        }
      }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropDirectory(undefined); }}
      onDrop={event => void dropFiles(event).catch(reason => notify(message(reason)))}>
      {dropDirectory && <div role="status" className="drop-destination"><Upload size={16} />松开上传到 {dropDirectory}</div>}
      <div className="file-main" onKeyDown={event => {
        if (event.target instanceof HTMLInputElement && event.target.type !== "checkbox") return;
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
          event.preventDefault(); selectAll(true);
        } else if (event.key === "Escape" && !menu) selectAll(false);
      }}>
        <form className="path-bar panel" onSubmit={(event) => { event.preventDefault(); navigate(address); }}>
          <Button icon={House} aria-label="返回 /sdcard" title="返回 /sdcard" onClick={() => navigate(initialPath)} />
          <Button icon={ArrowUp} aria-label="上一级目录" disabled={path === "/"} onClick={() => navigate(path.slice(0, path.lastIndexOf("/")) || "/")} />
          <FolderOpen size={17} />
          <input aria-label="设备路径" value={address} onChange={(event) => setAddress(event.target.value)} />
          <Button type="submit">前往</Button><Button icon={RefreshCw} aria-label="刷新目录" onClick={() => setReload((i) => i + 1)} disabled={loading} />
        </form>
        <div className="list-toolbar"><div className="file-view-controls" role="group" aria-label="文件视图">{views.map(([value, label, Icon]) =>
          <Button key={value} icon={Icon} aria-pressed={view === value} onClick={() => { if (value !== view) { range.surface.current?.scrollTo(0, 0); setView(value); } setMenu(undefined); }}>{label}</Button>)}</div>
        <small className="muted">{loading ? "正在读取…" : error ? "" : `共 ${entries.length} 项`}</small></div>
        {error && <ErrorLine>{error}</ErrorLine>}
        <section ref={range.surface} className="panel table-panel file-surface" tabIndex={0} aria-label="当前目录文件"
          onClick={event => { if (event.target === event.currentTarget || event.target === event.currentTarget.querySelector("ul")) selectAll(false); }}
          onContextMenu={pointerContext} onKeyDown={(event) => keyboardContext(event)}>
          {view === "grid" ? <ul className="file-grid" style={{ gridTemplateColumns: `repeat(${range.columns}, minmax(0, 1fr))`,
            paddingTop: 12 + range.before, paddingBottom: 12 + range.after }}>{shown.map((item, i) => <li key={item.name}
            aria-posinset={range.start + i + 1} aria-setsize={entries.length}
            data-folder={item.kind === "dir" ? item.name : undefined} data-drop-target={!!dropDirectory && item.kind === "dir" && dropDirectory === remoteJoin(path, item.name)} onDoubleClick={() => openEntry(item)}
            onClick={event => choose(event, item)} onContextMenu={(event) => pointerContext(event, item)}>{checkbox(item)}{fileButton(item, true)}</li>)}</ul> :
            <table aria-rowcount={entries.length + 1}><thead><tr><th scope="col">名称</th>{view === "details" && <th scope="col">修改时间</th>}<th scope="col">大小</th></tr></thead>
              <tbody><Spacer height={range.before} span={view === "details" ? 3 : 2} />
              {shown.map((item, i) => <tr key={item.name} data-index={range.start + i} aria-rowindex={range.start + i + 2} data-selected={selected.has(item.name)} onClick={event => choose(event, item)} data-folder={item.kind === "dir" ? item.name : undefined} data-drop-target={!!dropDirectory && item.kind === "dir" && dropDirectory === remoteJoin(path, item.name)}
                onDoubleClick={() => openEntry(item)} onContextMenu={(event) => pointerContext(event, item)}>
                <td><div className="file-cell">{checkbox(item)}{fileButton(item)}</div></td>
                {view === "details" && <td className="file-date">{item.modified ? new Date(item.modified * 1000).toLocaleString("zh-CN", { hour12: false }) : "—"}</td>}
                <td>{item.kind === "dir" ? "—" : bytes(item.size)}</td>
              </tr>)}<Spacer height={range.after} span={view === "details" ? 3 : 2} /></tbody>
            </table>}
          {!entries.length && !error && <Empty icon={FolderOpen} title={loading ? "正在读取目录" : "文件夹为空"} />}
        </section>
        <div className="panel selected-bar">
          <div className="file-selection">
            <label title="选中当前目录的全部项目"><input className="file-check" type="checkbox"
              ref={node => { if (node) node.indeterminate = chosen.length > 0 && !all; }}
              checked={all} disabled={loading || !entries.length} onChange={event => selectAll(event.target.checked)} />全选</label>
            {chosen.length ? <button type="button" title="清空选择" onClick={() => selectAll(false)}>已选 {chosen.length} 项 ×</button> :
              <span className="muted">双击打开 · 拖入上传</span>}
          </div>
          <div className="actions">
            {entry?.kind === "dir" && <Button icon={FolderOpen} variant="ghost" onClick={() => navigate(remoteJoin(path, entry.name))}>打开文件夹</Button>}
            {selectionActions}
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
        {multiple ? <strong>已选 {chosen.length} 项</strong> : <>
          {menu.entry.kind === "dir" && <Button icon={FolderOpen} variant="ghost" onClick={() => navigate(remoteJoin(path, menu.entry!.name))}>打开文件夹</Button>}
          <Button icon={Upload} variant="ghost" onClick={() => void transfer("upload", menu.entry)}>{menu.entry.kind === "dir" ? "上传到此文件夹" : "上传到所在目录"}</Button>
        </>}
        {selectionActions}
      </> : <>
        <Button icon={FolderPlus} variant="ghost" onClick={() => action("new_folder")}>新建文件夹</Button>
        <Button icon={Upload} variant="ghost" onClick={() => void transfer("upload")}>上传文件</Button>
      </>}
    </div>, document.body)}
    {batch && <FileBatchDialog {...batch} device={device} root={root} path={path} entries={entries}
      close={() => setBatch(undefined)} finish={(failed, completed) => {
        anchor.current = undefined; setSelected(new Set(failed)); setBatch(undefined); setReload(i => i + 1);
        if (!failed.length) notify(`已${batch.action === "rename" ? "重命名" : "删除"} ${completed} 项`);
      }} />}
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
