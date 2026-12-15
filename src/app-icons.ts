import { useEffect, useRef, useState } from "react";
import { message, request, targetKey, type AndroidApp, type AppMetadata, type Target } from "./adb";

const cache = new Map<string, string | null>();
const cacheLimit = 2048;

// Re-read the viewport between batches instead of queuing every scroll position.
export function useAppIcons(target: Target, apps: AndroidApp[] | undefined, metadata: Record<string, AppMetadata> | undefined, viewport: AndroidApp[]) {
  const priority = useRef(viewport);
  const resume = useRef<() => void>(undefined);
  const [, redraw] = useState(0);
  const [error, setError] = useState("");
  const device = targetKey(target);
  const key = (app: AndroidApp) => {
    const info = metadata?.[app.package];
    return JSON.stringify([device, app.user_id, app.package, info?.last_update_time, info?.version_code]);
  };
  useEffect(() => { priority.current = viewport; resume.current?.(); });
  useEffect(() => {
    if (!apps?.length || !metadata) return;
    let active = true;
    let cursor = 0;
    let running = false;
    setError("");
    const list = apps;
    const user = list[0].user_id;
    const available = (app: AndroidApp) => app.user_id === user && !cache.has(key(app));
    async function load() {
      running = true;
      while (active) {
        const batch = new Set(priority.current.filter(available).slice(0, 32));
        const limit = batch.size ? 32 : 64;
        while (cursor < Math.min(list.length, cacheLimit) && batch.size < limit) {
          const app = list[cursor++];
          if (available(app)) batch.add(app);
        }
        if (!batch.size) break;
        const icons = await request<Record<string, string>>("installed_app_icons", {
          target, user, packages: Array.from(batch, app => app.package),
        });
        if (!active) return;
        for (const app of batch) cache.set(key(app), icons[app.package] ?? null);
        while (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
        redraw(i => i + 1);
      }
      running = false;
    }
    resume.current = () => {
      if (!running) void load().catch(reason => { if (active) setError(message(reason)); });
    };
    resume.current();
    return () => { active = false; resume.current = undefined; };
  }, [device, apps, metadata]);
  return { icon: (app: AndroidApp) => cache.get(key(app)) ?? undefined, error };
}
