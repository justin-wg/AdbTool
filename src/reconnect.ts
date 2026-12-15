import { startupConnections, type Device, type SavedDevice } from "./adb.ts";

type Candidate = ReturnType<typeof startupConnections>[number];
type Attempt = Candidate & { due: number; retry: number };

// A cold start gets a single pass. Only a device seen online in this session
// gets a grace period and bounded retries after an unexpected loss.
const delays = [2000, 8000, 20000];
const keys = (serial: string, endpoint?: string | null) =>
  [serial.toLowerCase(), ...(endpoint ? [endpoint.toLowerCase()] : [])];
const matches = (item: SavedDevice, ids: Set<string>) =>
  keys(item.serial, item.endpoint).some(id => ids.has(id));

export class ReconnectPlan {
  private previous?: Set<string>;
  private ignored = new Set<string>();
  private jobs = new Map<string, Attempt>();
  private running = new Set<Attempt>();

  observe(history: SavedDevice[], live: Device[], now: number) {
    const online = new Set(live.filter(d => d.state === "device" && d.connection === "Wi-Fi")
      .flatMap(d => keys(d.target.serial, d.endpoint)));
    const candidates = startupConnections(history, live);
    const eligible = new Set(candidates.map(c => c.address));
    for (const address of this.jobs.keys()) {
      if (!eligible.has(address)) this.jobs.delete(address);
    }
    for (const candidate of candidates) {
      const { item, address } = candidate;
      if (this.jobs.has(address) || matches(item, this.ignored)) continue;
      if (!this.previous) this.jobs.set(address, { ...candidate, retry: -1, due: now });
      else if (matches(item, this.previous)) {
        this.jobs.set(address, { ...candidate, retry: 0, due: now + delays[0] });
      }
    }
    // A deliberate disconnect suppresses that transition, including any stale
    // snapshots in flight. A subsequent fresh connection can recover normally.
    for (const id of this.ignored) if (!online.has(id)) this.ignored.delete(id);
    this.previous = online;
  }

  cancel(serial: string, endpoint?: string | null) {
    const ids = new Set(keys(serial, endpoint));
    for (const id of ids) this.ignored.add(id);
    for (const [address, job] of this.jobs) {
      if (matches(job.item, ids)) this.jobs.delete(address);
    }
  }

  connected(address: string, endpoint?: string | null) {
    const ids = new Set(keys(address, endpoint));
    for (const id of ids) this.ignored.delete(id);
    for (const [key, job] of this.jobs) {
      if (matches(job.item, ids)) this.jobs.delete(key);
    }
  }

  take(now: number) {
    const ready: Attempt[] = [];
    let next = Infinity;
    for (const job of this.jobs.values()) {
      if (this.running.size >= 3) break;
      if (this.running.has(job)) continue;
      if (job.due > now) next = Math.min(next, job.due);
      else {
        this.running.add(job);
        ready.push(job);
      }
    }
    return { ready, next };
  }

  waiting() {
    const waiting = new Map<string, number>();
    for (const job of this.jobs.values()) {
      if (!this.running.has(job) && job.retry >= 0) waiting.set(job.item.serial, job.retry + 1);
    }
    return waiting;
  }

  finish(job: Attempt, now: number) {
    this.running.delete(job);
    if (this.jobs.get(job.address) !== job) return;
    if (job.retry < 0 || job.retry + 1 >= delays.length) this.jobs.delete(job.address);
    else job.due = now + delays[++job.retry];
  }
}
