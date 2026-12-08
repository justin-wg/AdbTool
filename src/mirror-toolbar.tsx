import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { Button } from "./ui";

export interface MirrorAction { label: string; icon: LucideIcon; run: () => void; disabled?: boolean }

export function MirrorToolbar({ actions, vertical, more, setMore }: {
  actions: MirrorAction[]; vertical: boolean; more: boolean; setMore: (open: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const area = ref.current?.parentElement;
    if (!area) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(area);
    return () => observer.disconnect();
  }, []);
  const rowHeight = 30, cellWidth = 98, gap = 3, borderAndPadding = 10;
  const rows = vertical ? Math.max(1, Math.floor((size.height - borderAndPadding + gap) / (rowHeight + gap))) : size.height >= 480 ? 2 : 1;
  const cols = vertical ? 1 : Math.max(1, Math.floor((size.width - borderAndPadding + gap) / (cellWidth + gap)));
  const capacity = rows * cols;
  const shown = capacity >= actions.length ? actions.length : capacity - 1;
  const overflow = actions.slice(shown);
  useEffect(() => { if (!overflow.length && more) setMore(false); }, [overflow.length, more, setMore]);
  useEffect(() => {
    if (!more) return;
    const outside = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setMore(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { setMore(false); trigger.current?.focus(); } };
    window.addEventListener("pointerdown", outside); window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape); };
  }, [more, setMore]);
  const render = (action: MirrorAction) => <Button key={action.label} icon={action.icon} disabled={action.disabled}
    onClick={() => { setMore(false); action.run(); }}>{action.label}</Button>;
  return <div className="mirror-tools" ref={ref} role="group" aria-label="安卓系统操作"
    style={{gridTemplateColumns: `repeat(${Math.min(cols, actions.length)}, ${cellWidth}px)`}}>
    {actions.slice(0, shown).map(render)}
    {overflow.length > 0 && <button ref={trigger} className="button" type="button" aria-expanded={more} onClick={() => setMore(!more)}>
      <MoreHorizontal size={16} aria-hidden />更多操作
    </button>}
    {more && overflow.length > 0 && <div className="mirror-more" role="group" aria-label="更多投屏操作"
      style={{maxHeight: Math.max(80, vertical ? size.height : size.height - rows * (rowHeight + gap) - 22)}}>{overflow.map(render)}</div>}
  </div>;
}
