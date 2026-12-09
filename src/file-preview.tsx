import { useEffect, useState } from "react";
import { Download, Pencil, Save } from "lucide-react";
import { bytes, message, request, type Target } from "./adb";
import { Button, ErrorLine, Modal } from "./ui";

const imageTypes: Record<string, string> = {
  jpg: "jpeg", jpeg: "jpeg", png: "png", gif: "gif", webp: "webp",
  bmp: "bmp", avif: "avif", ico: "x-icon", heic: "heic", svg: "svg+xml",
};

function decodeText(data: Uint8Array, truncated: boolean) {
  const bom = data[0] === 255 && data[1] === 254 ? "utf-16le" : data[0] === 254 && data[1] === 255 ? "utf-16be" : undefined;
  if (!bom && data.includes(0)) throw new Error("无法预览此二进制文件，可下载到电脑查看。");
  for (const encoding of bom ? [bom] : ["utf-8", "gb18030"]) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(data, { stream: truncated });
      return { text, encoding: encoding.toUpperCase() };
    } catch { /* Try the next encoding. */ }
  }
  throw new Error("无法识别文件编码，可下载到电脑查看。");
}

type TextPreview = { text: string; encoding: string; truncated: boolean; formatted?: string; original: string; bom: boolean };
type Preview = { url: string } | TextPreview;

function formatJson(ext: string, text: string) {
  if (ext !== "json" || text.length > 512 * 1024) return;
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return undefined; }
}

function restoreLineEndings(draft: string, source: string) {
  const endings = source.match(/\r\n?|\n/g);
  if (!endings) return draft;
  let index = 0;
  return draft.replace(/\n/g, () => endings[index++] ?? endings[0]);
}

export function FilePreview({ target, root, path, regular, saved, close, download }: {
  target: Target; root: boolean; path: string; regular: boolean; saved: () => void; close: () => void; download: () => void;
}) {
  const [data, setData] = useState<Preview>();
  const [error, setError] = useState("");
  const [format, setFormat] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [discard, setDiscard] = useState<"close" | "cancel">();
  const editing = draft !== undefined;
  const source = data && "text" in data ? data : undefined;
  const editable = regular && source && !source.truncated && !!source.original;
  const dirty = editing && !!source && draft !== source.text.replace(/\r\n?/g, "\n");
  const name = path.split("/").at(-1)!;
  const ext = name.split(".").at(-1)!.toLowerCase();
  const imageType = Object.hasOwn(imageTypes, ext) ? imageTypes[ext] : undefined;
  const pdf = ext === "pdf";
  const limit = (imageType || pdf ? 16 : 2) * 1024 * 1024;
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    setData(undefined); setError(""); setFormat(false);
    request<ArrayBuffer>("preview_file", { target, root, path, limit }).then(async result => {
      if (!active) return;
      const bytes = new Uint8Array(result);
      const truncated = bytes.length > limit;
      if (imageType || pdf) {
        if (truncated) throw new Error("文件超过 16 MiB，请下载到电脑查看。");
        if (pdf && !navigator.pdfViewerEnabled) throw new Error("当前系统不支持内嵌 PDF 预览，请下载到电脑查看。");
        if (pdf && new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") throw new Error("此文件缺少有效的 PDF 文件头。");
        url = URL.createObjectURL(new Blob([bytes], { type: pdf ? "application/pdf" : "image/" + imageType }));
        setData({ url });
        return;
      }
      const decoded = decodeText(bytes.subarray(0, limit), truncated);
      const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      let original = "";
      if (regular && !truncated) {
        const hash = await crypto.subtle.digest("SHA-256", bytes);
        original = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      }
      if (active) setData({ ...decoded, truncated, original, bom, formatted: truncated ? undefined : formatJson(ext, decoded.text) });
    }).catch(reason => { if (active) setError(message(reason)); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [target.serial, target.server_port, target.transport_id, path, root, limit, imageType, ext, pdf, regular]);

  function leave(action: "close" | "cancel", confirmed = false) {
    if (saving) return;
    if (dirty && !confirmed) { setDiscard(action); return; }
    setDiscard(undefined); setDraft(undefined); setSaveError("");
    if (action === "close") close();
  }

  async function save() {
    if (!editable || !dirty || saving || discard) return;
    setSaveError("");
    const text = restoreLineEndings(draft, source.text);
    if (ext === "json") {
      try { JSON.parse(text); }
      catch (reason) { setSaveError("JSON 格式有误，请修改后再保存。 " + message(reason)); return; }
    }
    setSaving(true);
    try {
      const original = await request<string>("save_device_text", {
        target, root, path, text, encoding: source.encoding, bom: source.bom, original: source.original,
      });
      setData({ ...source, original, text, formatted: formatJson(ext, text) });
      setDraft(undefined); setJustSaved(true); saved();
    } catch (reason) { setSaveError(message(reason)); }
    finally { setSaving(false); }
  }

  return <Modal title={name} description={editing ? dirty ? "编辑中 · 尚未保存" : "编辑中" : justSaved ? "已保存到设备" : "预览"}
    close={() => discard ? setDiscard(undefined) : leave("close")} dismissible={!saving}>
    <div className="dialog-body file-preview">
      {error ? <ErrorLine>{error}</ErrorLine> : !data ? <p role="status">正在读取文件…</p> :
        "url" in data ? pdf ? <iframe title={name} src={data.url} /> : <img alt={name} src={data.url} onError={() => setError("图片损坏或当前系统不支持该格式。")} /> :
        <>
          <div className="list-toolbar">
            <small className="muted">{data.encoding}{data.truncated && ` · 仅显示前 ${bytes(limit)}，只读`}{!regular && " · 链接只读"}</small>
            {!editing && data.formatted && <Button aria-pressed={format} onClick={() => setFormat(!format)}>{format ? "查看原文" : "格式化 JSON"}</Button>}
          </div>
          {editing ? <textarea aria-label="编辑文件内容" autoFocus spellCheck={false} autoCapitalize="off"
            readOnly={saving || !!discard} value={draft} onChange={event => { setDraft(event.target.value); setSaveError(""); }}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                event.preventDefault(); void save();
              }
            }} /> : data.text ? <pre tabIndex={0}>{format ? data.formatted : data.text}</pre> : <p className="muted">文件为空</p>}
          {saveError && <ErrorLine>{saveError}</ErrorLine>}
        </>}
    </div>
    <footer className="dialog-actions modal-footer">
      {discard ? <>
        <span role="alert">放弃未保存的修改？</span>
        <Button onClick={() => setDiscard(undefined)}>继续编辑</Button>
        <Button variant="danger" onClick={() => leave(discard, true)}>放弃修改</Button>
      </> : editing ? <>
        <Button disabled={saving} onClick={() => leave("cancel")}>取消编辑</Button>
        <Button variant="primary" icon={Save} disabled={saving || !dirty} onClick={() => void save()}>{saving ? "正在保存…" : "保存到设备"}</Button>
      </> : <>
        <Button icon={Download} onClick={download}>下载文件</Button>
        {editable && <Button variant="primary" icon={Pencil} onClick={() => {
          setFormat(false); setJustSaved(false); setDraft(source.text.replace(/\r\n?/g, "\n"));
        }}>编辑</Button>}
      </>}
    </footer>
  </Modal>;
}
