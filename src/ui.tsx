import { useEffect, useId, useRef, useState, useLayoutEffect, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Monitor, Moon, Palette, Sun, X, type LucideIcon } from "lucide-react";
import { emit, listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";

export function Button({ icon: Icon, variant = "plain", children, className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon; variant?: "plain" | "primary" | "ghost" | "danger"; children?: ReactNode;
}) {
  return <button type="button" className={`button ${variant} ${className}`} {...props}>
    {Icon && <Icon aria-hidden size={16} />}{children}
  </button>;
}

export function Badge({ children, tone = "neutral", dot = false }: { children: ReactNode; tone?: "neutral" | "accent" | "warning" | "online"; dot?: boolean }) {
  return <span className={`badge ${tone}`}>{dot && <i className="status-dot" />}{children}</span>;
}

export function Heading({ title, description, children }: { title: string; description?: string; children?: ReactNode }) {
  return <header className="page-heading">
    <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
    {children && <div className="actions">{children}</div>}
  </header>;
}

export function Empty({ icon: Icon = CircleAlert, title, children }: { icon?: LucideIcon; title: string; children?: ReactNode }) {
  return <div className="empty"><span className="icon-tile"><Icon size={21} /></span><strong>{title}</strong>{children && <div>{children}</div>}</div>;
}

export function ErrorLine({ children }: { children: ReactNode }) {
  return <div className="error-line" role="alert"><CircleAlert size={16} /><span>{children}</span></div>;
}

export function Modal({ title, description, close, children, dismissible = true }: { title: string; description?: string; close: () => void; children: ReactNode; dismissible?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="dialog" aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); if (dismissible) close(); }}>
    <header className="dialog-heading">
      <div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div>
      <Button icon={X} aria-label="关闭" onClick={close} disabled={!dismissible} />
    </header>{children}
  </dialog>;
}

type Theme = { mode: "system" | "light" | "dark"; accent: "pine" | "ocean" | "iris" };
const themeKey = "adbtool-theme";
function readTheme(): Theme {
  try {
    const settings = JSON.parse(localStorage.getItem(themeKey) ?? "{}");
    return {
      mode: ["light", "dark"].includes(settings.mode) ? settings.mode : "system",
      accent: ["ocean", "iris"].includes(settings.accent) ? settings.accent : "pine",
    };
  } catch {
    return { mode: "system", accent: "pine" };
  }
}

export function useTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.dataset.mode = theme.mode === "system" ? media.matches ? "dark" : "light" : theme.mode;
      document.documentElement.dataset.accent = theme.accent;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    const sync = () => setTheme(readTheme());
    const dispose = isTauri() ? listen<Theme>("appearance-changed", ({ payload }) => {
      localStorage.setItem(themeKey, JSON.stringify(payload));
      setTheme(readTheme());
    }) : null;
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      void dispose?.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, []);
  return { theme, change: (next: Theme) => {
    localStorage.setItem(themeKey, JSON.stringify(next));
    setTheme(next);
    if (isTauri()) void emit("appearance-changed", next).catch(() => undefined);
  } };
}

export function Appearance({ theme, change }: ReturnType<typeof useTheme>) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return <div className="appearance" ref={ref}>
    <Button icon={Palette} onClick={() => setOpen(!open)} aria-expanded={open}>外观 <ChevronDown size={13} /></Button>
    {open && <div className="popover" aria-label="外观与配色">
      <span>颜色模式</span>
      <div className="segments">
        {([["system", "跟随系统", Monitor], ["light", "浅色", Sun], ["dark", "深色", Moon]] as const).map(([mode, label, Icon]) =>
          <Button key={mode} icon={Icon} aria-pressed={mode === theme.mode} onClick={() => change({ ...theme, mode })}>{label}</Button>)}
      </div>
      <span>强调色</span>
      <div className="accents">
        {([["pine", "松绿"], ["ocean", "海蓝"], ["iris", "暮紫"]] as const).map(([accent, label]) =>
          <Button key={accent} aria-pressed={accent === theme.accent} onClick={() => change({ ...theme, accent })}><i className={`swatch ${accent}`} />{label}</Button>)}
      </div>
      <small>主题会同步应用到主窗口和应用弹窗。</small>
    </div>}
  </div>;
}

export function Sections<T extends string>({ label, options, value, change }: {
  label: string; options: readonly T[]; value: T; change: (value: T) => void;
}) {
  return <div className="section-switch" role="group" aria-label={label}>
    {options.map(option => <Button key={option} aria-pressed={value === option} onClick={() => change(option)}>{option}</Button>)}
  </div>;
}

export function usePages(count: number, scope: string) {
  const [list, listRef] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState(5);
  const [position, setPosition] = useState({ scope, index: 0 });
  const index = scope === position.scope ? Math.min(position.index, Math.max(0, count - 1)) : 0;
  if (index !== position.index || scope !== position.scope) setPosition({ scope, index });
  const page = Math.floor(index / size) + 1;
  const pages = Math.max(1, Math.ceil(count / size));
  const start = (page - 1) * size;

  useLayoutEffect(() => {
    const row = list?.children[index - start];
    const area = list?.closest<HTMLElement>("dialog, .content");
    if (!list || !row || !area) return;
    function measure() {
      const first = list?.firstElementChild;
      const anchor = list?.children[index - start];
      if (!list || !area || !first || !anchor) return;
      const height = anchor.getBoundingClientRect().height;
      if (height <= 0) return;
      const style = getComputedStyle(list);
      const gap = parseFloat(style.rowGap) || 0;
      const columns = style.display === "grid" ? style.gridTemplateColumns.split(" ").length : 1;
      // Ignore scroll position. Reserve the space used by controls below the list.
      let top = first.getBoundingClientRect().top - area.getBoundingClientRect().top;
      let below = 0;
      for (let node: HTMLElement | null = list; node; node = node.parentElement) {
        top += node.scrollTop;
        const css = getComputedStyle(node);
        below += parseFloat(css.paddingBottom) || 0;
        if (node === area) break;
        const parent = node.parentElement;
        if (!parent) break;
        const layout = getComputedStyle(parent);
        if (layout.display === "grid" && layout.gridTemplateColumns.split(" ").length > 1) continue;
        for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
          if (sibling.matches("dialog, [hidden]")) continue;
          const rect = sibling.getBoundingClientRect();
          if (rect.height && getComputedStyle(sibling).position !== "absolute") below += rect.height + (parseFloat(layout.rowGap) || 0);
        }
      }
      const limit = area instanceof HTMLDialogElement ? (parseFloat(getComputedStyle(area).maxHeight) || window.innerHeight) : area.clientHeight;
      setSize(Math.max(1, Math.floor((limit - top - below + gap) / (height + gap))) * columns);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area); observer.observe(list); observer.observe(row);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [list, count, scope, start, index]);

  return { start, end: start + size, page, pages, listRef,
    go: (next: number) => setPosition({ scope, index: (Math.max(1, Math.min(next, pages)) - 1) * size }) };
}

export function Pager({ model, label }: { model: ReturnType<typeof usePages>; label: string }) {
  if (model.pages < 2) return null;
  return <nav className="pager" aria-label={label}>
    <Button icon={ChevronLeft} title="上一页" aria-label={label + "上一页"} disabled={model.page === 1} onClick={() => model.go(model.page - 1)} />
    <div className="pager-position"><input key={model.page} title="输入页码，按回车跳转" onFocus={e => e.currentTarget.select()} style={{ width: `calc(${String(model.pages).length}ch + 12px)` }} aria-label={label + "页码"} type="number" min={1} max={model.pages} defaultValue={model.page}
      onBlur={e => { const n = e.currentTarget.valueAsNumber; if (Number.isInteger(n)) model.go(n);
        e.currentTarget.value = String(Number.isInteger(n) ? Math.max(1, Math.min(model.pages, n)) : model.page); }}
      onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
      <span className="pager-separator" aria-hidden="true">/</span>
      <span aria-label={`共 ${model.pages} 页`}>{model.pages}</span>
    </div>
    <Button icon={ChevronRight} title="下一页" aria-label={label + "下一页"} disabled={model.page === model.pages} onClick={() => model.go(model.page + 1)} />
  </nav>;
}
