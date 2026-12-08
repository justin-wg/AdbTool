import { useState } from "react";
import { PackagePlus } from "lucide-react";
import { bytes } from "./adb";
import { Button, ErrorLine, Modal, Sections, Pager, usePages } from "./ui";

export interface ApkPreview {
  installed_version: { version_name: string | null; version_code: string | null } | null;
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

function versionLabel(version: { version_name: string | null; version_code: string | null }) {
  return [version.version_name, version.version_code && `版本代码 ${version.version_code}`].filter(Boolean).join(" · ") || "未能读取版本";
}

export function ApkInstallPreview({ apk, device, installing, error, close, install }: {
  apk: ApkPreview; device: string; installing: boolean; error: string; close: () => void; install: () => void;
}) {
  const [section, setSection] = useState("安装信息");
  const [category, setCategory] = useState(0);
  const entries = apk.sections[category]?.entries ?? [];
  const pages = usePages(entries.length, String(category));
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
  return <Modal title={apk.installed_version ? "确认安装此版本？" : "安装前预览"} description={"目标设备 · " + device} close={close} dismissible={!installing}>
    <div className="dialog-tabs"><Sections label="APK 信息分类" options={["安装信息", "文件与兼容性", "权限与组件", "Manifest"]} value={section} change={setSection} /></div>
    <div className="dialog-body apk-preview" key={section}>
      {section === "安装信息" && apk.installed_version && <section className="panel field-group">
        <h3>设备已存在同包名应用 · {apk.package}</h3>
        <dl>
          <div><dt>设备上的版本</dt><dd>{versionLabel(apk.installed_version)}</dd></div>
          <div><dt>待安装的版本</dt><dd>{versionLabel(apk)}</dd></div>
        </dl>
      </section>}
      {(section === "文件与兼容性" || section === "安装信息") && <section className="panel field-group">
        <h3><PackagePlus size={16} />{apk.name ?? apk.package}</h3>
        <dl>{(section === "文件与兼容性" ? rows.slice(3) : apk.installed_version ? [["文件", apk.file_name]] : rows.slice(0, 3)).map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      </section>}
      {section === "安装信息" && apk.notes.map((note, index) => <p key={index} className="notice">{note}</p>)}
      {section === "权限与组件" && (apk.sections.length ? <>
        <select aria-label="Manifest 项目类别" value={category} onChange={e => setCategory(Number(e.target.value))}>
          {apk.sections.map(({ title, entries }, index) => <option key={title} value={index}>{title}（{entries.length} 项）</option>)}
        </select>
        <Pager model={pages} label="清单项目" />
        <section className="panel apk-preview-section">
        <ul ref={pages.listRef}>{entries.slice(pages.start, pages.end).map(({ tag, name, attributes }, index) => <li key={index}>
          <code>{name ?? tag}</code>
          {name && <small className="muted">{tag}</small>}
          {attributes.length > 0 && <div className="apk-manifest-attributes">
            {attributes.map(([key, value], position) => <code key={position}>{key}={value}</code>)}
          </div>}
        </li>)}</ul>
      </section></> : <p className="muted">此 APK 没有可列出的权限或组件。</p>)}
      {section === "Manifest" && <section className="panel apk-preview-section">
        <pre>{apk.manifest}</pre>
      </section>}
      {(apk.install_block || error) && <ErrorLine>{apk.install_block || error}</ErrorLine>}
    </div>
    <footer className="dialog-actions modal-footer">
        <Button onClick={close} disabled={installing}>取消</Button>
        <Button icon={PackagePlus} variant="primary" onClick={install} disabled={installing || !!apk.install_block}>
          {installing ? "正在安装…" : "确认安装"}
        </Button>
    </footer>
  </Modal>;
}
