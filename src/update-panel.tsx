import { useCallback, useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { Download, FolderOpen, RefreshCw, X } from "lucide-react";
import { message, request } from "./adb";
import { Button, ErrorLine, Modal } from "./ui";

const releasePage = "https://github.com/justin-wg/AdbTool/releases/latest";
type Asset = { name: string; size: number };
type Offer = { tag: string; assets: Asset[] };
type Status = "checking" | "current" | "available" | "downloading" | "installing" | "saved" | "error";

function packageLabel(name: string) {
  if (name.endsWith(".dmg")) return "下载、安装并重启";
  return name.endsWith("-setup.exe") ? "Windows 安装版" : "Windows 单文件版";
}

export function UpdatePanel({ version }: { version: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>("checking");
  const [offer, setOffer] = useState<Offer | null>(null);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const [percent, setPercent] = useState(0);
  const [saved, setSaved] = useState("");
  const busy = useRef(false);

  function fail(reason: unknown) {
    setError(message(reason));
    setDismissed(false);
    setStatus("error");
  }

  const check = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setStatus("checking");
    setError("");
    setOffer(null);
    setSaved("");
    try {
      const next = await request<Offer | null>("check_update");
      setOffer(next);
      setStatus(next ? "available" : "current");
    } catch (e) { fail(e); }
    finally { busy.current = false; }
  }, []);

  useEffect(() => { void check(); }, [check]);

  async function download(asset: Asset) {
    if (!offer || busy.current) return;
    busy.current = true;
    setPercent(0);
    setError("");
    setStatus("downloading");
    try {
      const progress = new Channel<number>();
      const automatic = asset.name.endsWith(".dmg");
      progress.onmessage = value => {
        setPercent(value);
        if (automatic && value === 100) setStatus("installing");
      };
      setSaved(await request<string>("download_update", { tag: offer.tag, name: asset.name, progress }));
      setStatus(automatic ? "installing" : "saved");
    } catch (e) { fail(e); }
    finally { busy.current = false; }
  }

  function fallback() {
    return <div className="release-fallback">可前往 GitHub Releases 手动下载
      <a href={releasePage} onClick={event => {
        event.preventDefault();
        void request("open_release_page").catch(e => setError(`请复制链接到浏览器打开。 ${message(e)}`));
      }}>{releasePage}</a>
    </div>;
  }

  const caption = status === "available" ? `有新版本 ${offer?.tag}`
    : status === "error" ? "更新失败" : status === "downloading" ? `下载中 ${percent}%`
    : status === "installing" ? "正在安装更新" : status === "saved" ? "更新包已下载" : "检查更新";
  return <>
    <button type="button" className="update-entry" onClick={() => { setOpen(true); if (status === "current") void check(); }}>
      ADB 工具集 {version && `v${version}`} · {caption}
    </button>
    {!open && status === "error" && !dismissed && <div className="update-notice" role="status">
      <Button icon={X} className="update-dismiss" aria-label="收起更新提示" onClick={() => setDismissed(true)} />
      <strong>更新失败</strong>{fallback()}
    </div>}
    {open && <Modal title="软件更新" description={`当前版本 v${version || "…"} · GitHub Releases`} close={() => { setOpen(false); setDismissed(true); }}>
      <div className="dialog-body update-body">
        <div role="status">
          {status === "checking" && "正在检查最新版本…"}
          {status === "current" && "当前已是最新版本。"}
          {offer && status !== "saved" && <strong>可用版本 {offer.tag}</strong>}
          {status === "downloading" && <div>正在下载 {percent}%<progress max={100} value={percent} /></div>}
          {status === "installing" && <p>正在校验并安装更新，完成后会自动重新打开应用。</p>}
          {status === "saved" && <><strong>更新包已下载并通过 SHA-256 校验</strong><p className="update-path">{saved}</p>
            <p>{/-setup(?: \(\d+\))?\.exe$/i.test(saved) ? "退出当前应用，再运行下载的安装程序。" : "退出当前应用，再用下载的 EXE 替换旧文件。"}</p></>}
        </div>
        {error && <ErrorLine>{error}</ErrorLine>}
        {status === "error" && fallback()}
        <div className="dialog-actions">
          {offer && (status === "available" || status === "error") && offer.assets.map(asset =>
            <Button key={asset.name} icon={Download} onClick={() => void download(asset)}>
              {packageLabel(asset.name)} · {(asset.size / 1048576).toFixed(1)} MiB
            </Button>)}
          {status === "saved" && <Button icon={FolderOpen} onClick={() => void request("open_downloads").catch(e => setError(message(e)))}>打开下载文件夹</Button>}
          {status !== "checking" && status !== "downloading" && status !== "installing" && <Button icon={RefreshCw} onClick={() => void check()}>重新检查</Button>}
        </div>
      </div>
    </Modal>}
  </>;
}
