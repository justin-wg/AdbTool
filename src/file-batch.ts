import { remoteJoin, type Entry } from "./adb.ts";

export function selectFiles(entries: Entry[], selected: Set<string>, name: string, anchor: string | undefined,
  toggle: boolean, range: boolean) {
  if (range && anchor) {
    const start = entries.findIndex(item => item.name === anchor);
    const end = entries.findIndex(item => item.name === name);
    if (start >= 0 && end >= 0) {
      const next = new Set(toggle ? selected : []);
      for (let i = Math.min(start, end); i <= Math.max(start, end); i++) next.add(entries[i].name);
      return next;
    }
  }
  if (!toggle) return new Set([name]);
  const next = new Set(selected);
  if (!next.delete(name)) next.add(name);
  return next;
}

function splitName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

export function renamePlan(items: Entry[], entries: Entry[], pattern: string, edits: Map<string, string>) {
  const occupied = new Set(entries.map(item => item.name));
  const used = new Set<string>();
  const duplicates = new Set<string>();
  const names = items.map(({ name, kind }, i) => {
    const [stem, ext] = kind === "dir" ? [name, ""] : splitName(name);
    const next = edits.get(name) ?? pattern.replace(/\{name\}|\{n\}/g,
      token => token === "{name}" ? stem : String(i + 1).padStart(2, "0")) + ext;
    if (used.has(next)) duplicates.add(next);
    used.add(next);
    return next;
  });
  return items.map((item, i) => {
    const next = names[i];
    let error = "";
    try { remoteJoin("/", next); } catch { error = "名称无效"; }
    if (duplicates.has(next)) error = "名称重复";
    else if (item.name !== next && occupied.has(next)) error = "目标已存在";
    return { item, next, error };
  });
}

// A device filename must stay a single local path component, including on Windows.
export function downloadNames(items: Entry[], windows: boolean) {
  const used = new Set<string>();
  return items.map(({ name, kind }) => {
    let leaf = name.replace(/[\/\0]/g, "_");
    if (windows) {
      leaf = leaf.replace(/[<>:"\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "_");
      if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(leaf)) leaf = "_" + leaf;
    }
    if (!leaf || leaf === "." || leaf === "..") leaf = "_";
    if (kind === "dir") leaf += ".tar";
    const [stem, ext] = splitName(leaf);
    for (let n = 2; used.has(leaf.normalize().toLowerCase()); n++) leaf = `${stem} (${n})${ext}`;
    used.add(leaf.normalize().toLowerCase());
    return leaf;
  });
}
