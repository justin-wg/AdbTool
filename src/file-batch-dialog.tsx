import { useMemo, useState } from "react";
import { message, remoteJoin, request, type Device, type Entry } from "./adb";
import { renamePlan } from "./file-batch";
import { Button, ErrorLine, Modal, Pager, usePages } from "./ui";

export function FileBatchDialog({ action, device, root, path, entries, items, close, finish }: {
  action: "rename" | "remove"; device: Device; root: boolean; path: string; entries: Entry[]; items: Entry[];
  close: () => void; finish: (failed: string[], completed: number) => void;
}) {
  const rename = action === "rename";
  const [pattern, setPattern] = useState("{name}");
  const [edits, setEdits] = useState(new Map<string, string>());
  const [progress, setProgress] = useState(0);
  const [failures, setFailures] = useState<{ name: string; reason: string }[]>([]);
  const { plan, changes, invalid } = useMemo(() => {
    const plan = rename ? renamePlan(items, entries, pattern, edits) : items.map(item => ({ item, next: "", error: "" }));
    return { plan, changes: plan.filter(row => !rename || row.item.name !== row.next), invalid: plan.find(row => row.error) };
  }, [rename, items, entries, pattern, edits]);
  const reporting = failures.length > 0;
  const pages = usePages(reporting ? failures.length : items.length, reporting ? "failures" : action);
  const busy = progress > 0;
  const canApply = !busy && !reporting && !invalid && changes.length > 0 && (!rename || !!pattern.trim());
  const dismiss = () => reporting ? finish(failures.map(f => f.name), changes.length - failures.length) : close();

  async function apply() {
    if (!canApply) return;
    const errors = [];
    for (const [i, { item, next }] of changes.entries()) {
      setProgress(i + 1);
      try {
        await request("file_action", { target: device.target, root, action, path: remoteJoin(path, item.name),
          to: rename ? remoteJoin(path, next) : null });
      } catch (reason) { errors.push({ name: item.name, reason: message(reason) }); }
    }
    if (!errors.length) finish([], changes.length);
    else { setFailures(errors); setProgress(0); }
  }

  return <Modal title={reporting ? `${changes.length - failures.length} 项成功，${failures.length} 项失败` :
    `${rename ? "批量重命名" : "批量删除"} · ${items.length} 项`} description={`${device.name} · ${path}`}
    close={dismiss} dismissible={!busy}>
    <div className="dialog-body batch-files">
      {reporting ? <p>关闭后将保留勾选的失败项。</p> : rename ? <>
        <label>命名规则<input autoFocus disabled={busy} value={pattern} placeholder="例如 照片_{n}"
          onFocus={e => e.target.select()} onChange={e => { setPattern(e.target.value); setEdits(new Map()); }} /></label>
        <small className="muted">{"{name} 代表原名，{n} 代表序号。例如 照片_{n} 会生成 照片_01.jpg，保留扩展名。调整规则会重置逐项修改。"}</small>
      </> : <ErrorLine>将永久删除以下 {items.length} 项{items.some(i => i.kind === "dir") && "及文件夹内的所有内容"}，此操作无法撤销。</ErrorLine>}
      <div className="list-toolbar"><strong>{reporting ? "失败详情" : rename ? "原名称 → 新名称" : "待删除项目"}</strong>
        <Pager label="操作清单" model={pages} /></div>
      <div className="batch-list" ref={pages.listRef}>
        {reporting ? failures.slice(pages.start, pages.end).map(f => <div key={f.name}><strong>{f.name}</strong><span>{f.reason}</span></div>) :
          plan.slice(pages.start, pages.end).map(({ item, next, error }) => <div key={item.name}>
            <span title={item.name}>{item.name}{item.kind === "dir" && "/"}</span>
            {rename && <input aria-label={item.name + " 的新名称"} value={next} disabled={busy} aria-invalid={!!error}
              onChange={e => setEdits(new Map(edits).set(item.name, e.target.value))} />}
          </div>)}
      </div>
      {invalid && <ErrorLine>{invalid.item.name} · {invalid.error}</ErrorLine>}
      <footer className="dialog-actions">
        <Button autoFocus={!rename} onClick={dismiss} disabled={busy}>{reporting ? "关闭" : "取消"}</Button>
        {!reporting && <Button variant={rename ? "primary" : "danger"} disabled={!canApply}
          onClick={() => void apply()}>{busy ? `处理中 ${progress} / ${changes.length}` : `${rename ? "重命名" : "确认删除"} ${changes.length} 项`}</Button>}
      </footer>
    </div>
  </Modal>;
}
