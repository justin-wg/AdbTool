import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";

const widthKey = "adbtool-device-sidebar-width";

function readWidth() {
  try {
    const value = Number(localStorage.getItem(widthKey));
    if (Number.isInteger(value) && value > 0) return value;
  } catch { /* Use the responsive default. */ }
  return null;
}

export function DeviceSidebar({ children }: { children: ReactNode }) {
  const [preferred, setPreferred] = useState(readWidth);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [drag, setDrag] = useState<{ id: number; x: number; width: number }>();
  useLayoutEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  // Keep the preferred width intact when the main window temporarily shrinks.
  const min = viewport <= 650 ? 132 : 170;
  const max = Math.max(min, Math.min(480, viewport - 680));
  const clamp = (value: number) => Math.max(min, Math.min(max, Math.round(value)));
  const width = clamp(preferred ?? (viewport <= 1050 ? 183 : 220));

  useEffect(() => {
    if (drag) return;
    try {
      if (preferred === null) localStorage.removeItem(widthKey);
      else localStorage.setItem(widthKey, String(preferred));
    } catch { /* Keep the session width. */ }
  }, [preferred, drag]);

  return <aside className="devices" style={{ width }}>
    {children}
    <div className="device-divider" role="separator" tabIndex={0}
      aria-label="设备列表宽度" aria-orientation="vertical"
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
      title="拖动调整设备列表宽度，双击恢复默认" data-dragging={!!drag}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ id: event.pointerId, x: event.clientX, width });
      }}
      onPointerMove={event => {
        if (drag?.id === event.pointerId) setPreferred(clamp(drag.width + event.clientX - drag.x));
      }}
      onLostPointerCapture={event => {
        if (drag?.id === event.pointerId) setDrag(undefined);
      }}
      onDoubleClick={() => setPreferred(null)}
      onKeyDown={event => {
        const step = event.shiftKey ? 40 : 10;
        switch (event.key) {
          case "ArrowLeft": setPreferred(clamp(width - step)); break;
          case "ArrowRight": setPreferred(clamp(width + step)); break;
          case "Home": setPreferred(min); break;
          case "End": setPreferred(max); break;
          case "Enter": setPreferred(null); break;
          default: return;
        }
        event.preventDefault();
      }}
    />
  </aside>;
}
