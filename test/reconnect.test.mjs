import { test } from "node:test";
import assert from "node:assert/strict";
import { ReconnectPlan } from "../src/reconnect.ts";

const saved = n => ({ serial: `192.0.2.${n}:5555`, name: "Phone", connection: "Wi-Fi" });
const live = (d, state = "device") => ({
  target: { serial: d.serial, server_port: 5037 }, endpoint: d.endpoint,
  connection: d.connection, state, name: d.name,
});

test("startup is bounded, cancels obsolete work and never loops for missing devices", () => {
  const plan = new ReconnectPlan();
  const history = [1, 2, 3, 4, 5, 6].map(saved);
  plan.observe(history, [], 0);
  const batch = plan.take(0).ready;
  assert.equal(batch.length, 3);
  assert.equal(plan.take(0).ready.length, 0);
  plan.cancel(history[3].serial);
  plan.observe(history, [live(history[4], "unauthorized")], 1);
  batch.forEach(job => plan.finish(job, 1));
  const last = plan.take(1).ready;
  assert.deepEqual(last.map(j => j.item), [history[5]]);
  plan.finish(last[0], 2);
  plan.observe(history, [], 100000);
  assert.deepEqual(plan.take(100000), { ready: [], next: Infinity });
});

test("a dropped Wi-Fi device gets three spaced attempts, even across repeated snapshots", () => {
  const plan = new ReconnectPlan();
  const d = saved(1);
  plan.observe([d], [live(d)], 0);
  plan.observe([d], [live(d, "offline")], 1000);
  for (const due of [3000, 11000, 31000]) {
    plan.observe([d], [], due - 10);
    assert.deepEqual(plan.take(due - 1), { ready: [], next: due });
    const [job] = plan.take(due).ready;
    assert.equal(job.address, d.serial);
    assert.equal(plan.take(due).ready.length, 0);
    plan.finish(job, due);
  }
  plan.observe([d], [], 60000);
  assert.deepEqual(plan.take(60000), { ready: [], next: Infinity });
});

test("disconnect, removal, authorization and spontaneous recovery cancel pending retries", () => {
  const d = saved(1);
  for (const reason of ["disconnect", "remove", "unauthorized", "device", "manual"]) {
    const plan = new ReconnectPlan();
    plan.observe([d], [live(d)], 0);
    if (reason === "disconnect") {
      plan.cancel(d.serial);
      plan.observe([d], [live(d)], 10);
    }
    plan.observe([d], [], 100);
    if (reason === "manual") plan.connected(d.serial);
    if (reason === "remove") plan.observe([], [], 200);
    if (reason === "device" || reason === "unauthorized") plan.observe([d], [live(d, reason)], 500);
    assert.equal(plan.take(9000).ready.length, 0, reason);
  }
});

test("cancelled in-flight attempts cannot reschedule and a later new session can recover", () => {
  const plan = new ReconnectPlan();
  const d = { ...saved(1), serial: "adb-demo._adb-tls-connect._tcp", endpoint: saved(1).serial };
  plan.observe([d], [live(d)], 0);
  plan.observe([d], [], 100);
  const [job] = plan.take(2100).ready;
  plan.cancel(d.endpoint);
  plan.finish(job, 2500);
  plan.observe([d], [], 2600);
  assert.equal(plan.take(12000).ready.length, 0);
  plan.observe([d], [live(d)], 13000);
  plan.observe([d], [], 14000);
  assert.equal(plan.take(16000).ready[0].address, d.endpoint);
});
