import { useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

// Table spacers preserve native column sizing and sticky headings. In icon view
// virtualize whole rows so a window resize never splits a row across two ranges.
export function useVirtualRows(count: number, height: number, grid = false) {
  const surface = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const anchor = useRef(0);
  const columns = grid ? Math.max(1, Math.floor((width - 24 + 7) / (112 + 7))) : 1;
  useLayoutEffect(() => {
    const node = surface.current;
    if (!node || !grid) { anchor.current = 0; return; }
    const resize = () => {
      anchor.current = Math.floor(node.scrollTop / height) * columns;
      setWidth(node.clientWidth);
    };
    setWidth(node.clientWidth);
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, [grid, height, columns]);
  const rows = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    count: Math.ceil(count / columns), getScrollElement: () => surface.current,
    estimateSize: () => height, overscan: grid ? 3 : 8,
  });
  useLayoutEffect(() => {
    rows.measure();
    const node = surface.current;
    if (node && grid) node.scrollTop = Math.floor(anchor.current / columns) * height;
  }, [rows, height, columns, grid]);
  const items = rows.getVirtualItems();
  const first = items[0], last = items.at(-1);
  return { surface, columns, rows, start: (first?.index ?? 0) * columns,
    end: last ? (last.index + 1) * columns : 0,
    before: first?.start ?? 0, after: Math.max(0, rows.getTotalSize() - (last?.end ?? 0)) };
}

export function Spacer({ height, span }: { height: number; span: number }) {
  return height > 0 ? <tr aria-hidden="true"><td colSpan={span} style={{ height, padding: 0, border: 0 }} /></tr> : null;
}
