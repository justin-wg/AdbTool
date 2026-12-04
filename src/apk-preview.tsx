import { PackagePlus } from "lucide-react";
import { bytes } from "./adb";
import { Button, ErrorLine, Modal } from "./ui";

export interface ApkPreview {
  device_check: {
    summary: string;
    installed_fingerprints: string[];
    apk_fingerprints: string[];
    warning: string | null;
  } | null;
  file_name: string;
  size: number;
  sha256: string;
  package: string;
  name: string | null;
  version_name: string | null;
  version_code: string | null;
  min_sdk: string | null;
  target_sdk: string | null;
  max_sdk: string | null;
  compile_sdk: string | null;
  launch_activity: string | null;
  abis: string[];
  sections: { title: string; entries: { tag: string; name: string | null; attributes: [string, string][] }[] }[];
  manifest: string;
  notes: string[];
  install_block: string | null;
}

export function ApkInstallPreview({ apk, device, installing, error, close, install }: {
  apk: ApkPreview; device: string; installing: boolean; error: string; close: () => void; install: () => void;
}) {
  const rows = [
    ["包名", apk.package],
    ["版本", apk.version_name],
    ["版本代码", apk.version_code],
    ["最低 Android API", apk.min_sdk],
    ["目标 Android API", apk.target_sdk],
    ["最高 Android API", apk.max_sdk],
    ["编译 Android API", apk.compile_sdk],
    ["启动入口", apk.launch_activity],
    ["原生库架构", apk.abis.join("、")],
    ["文件", apk.file_name],
    ["文件大小", bytes(apk.size)],
    ["APK 文件 SHA-256", apk.sha256],
  ];
  return <Modal title="安装前预览" description={"目标设备 · " + device} close={close} dismissible={!installing}>
    <div className="dialog-body apk-preview">
      {apk.device_check && <section className="panel field-group">
        <h3>设备安装与签名检查</h3>
        <p className="notice">{apk.device_check.summary}</p>
        {apk.device_check.warning && <ErrorLine>{apk.device_check.warning}</ErrorLine>}
        <dl>{([
          ["原应用证书 SHA-256", apk.device_check.installed_fingerprints],
          ["待安装 APK 证书 SHA-256", apk.device_check.apk_fingerprints],
        ] as const).map(([label, fingerprints]) =>
          fingerprints.length > 0 && <div key={label}><dt>{label}</dt><dd>{fingerprints.map(fp => <code key={fp} style={{ display: "block" }}>{fp}</code>)}</dd></div>
        )}</dl>
      </section>}
      <section className="panel field-group">
        <h3><PackagePlus size={16} />{apk.name ?? apk.package}</h3>
        <dl>{rows.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      </section>
      {apk.notes.map((note, index) => <p key={index} className="notice">{note}</p>)}
      {apk.sections.map(({ title, entries }) => <details key={title} className="panel apk-preview-section">
        <summary>{title} <small className="muted">{entries.length} 项</small></summary>
        <ul>{entries.map(({ tag, name, attributes }, index) => <li key={index}>
          <code>{name ?? tag}</code>
          {name && <small className="muted">{tag}</small>}
          {attributes.length > 0 && <div className="apk-manifest-attributes">
            {attributes.map(([key, value], position) => <code key={position}>{key}={value}</code>)}
          </div>}
        </li>)}</ul>
      </details>)}
      <details className="panel apk-preview-section">
        <summary>AndroidManifest.xml</summary>
        <pre>{apk.manifest}</pre>
      </details>
      {(apk.install_block || error) && <ErrorLine>{apk.install_block || error}</ErrorLine>}
      <footer className="dialog-actions">
        <Button onClick={close} disabled={installing}>取消</Button>
        <Button icon={PackagePlus} variant="primary" onClick={install} disabled={installing || !!apk.install_block}>
          {installing ? "正在安装…" : "安装"}
        </Button>
      </footer>
    </div>
  </Modal>;
}
