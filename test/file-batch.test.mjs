import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadNames, renamePlan, selectFiles } from "../src/file-batch.ts";

const file = name => ({ kind: "file", name });
const dir = name => ({ kind: "dir", name });
const entries = [dir("a.b"), file("a.txt"), file("b.txt"), file("c.txt"), file(".env")];

test("selection supports toggling and backward ranges across the whole directory", () => {
  const first = new Set(["a.b"]);
  const next = selectFiles(entries, first, "c.txt", undefined, true, false);
  assert.deepEqual([...first], ["a.b"]);
  assert.deepEqual([...selectFiles(entries, next, "a.txt", "c.txt", true, true)], ["a.b", "c.txt", "a.txt", "b.txt"]);
  assert.deepEqual([...selectFiles(entries, next, "a.txt", "c.txt", false, true)], ["a.txt", "b.txt", "c.txt"]);
  assert.deepEqual([...selectFiles(entries, next, "c.txt", undefined, true, false)], ["a.b"]);
  assert.deepEqual([...selectFiles(entries, next, ".env", "missing", false, true)], [".env"]);
});

test("batch rename preserves extensions and literal dots in folders and hidden names", () => {
  const plan = renamePlan(entries, entries, "{n}_{name}", new Map([["b.txt", "custom.md"]]));
  assert.deepEqual(plan.map(row => row.next), ["01_a.b", "02_a.txt", "custom.md", "04_c.txt", "05_.env"]);
  assert.ok(plan.every(row => !row.error));
  assert.ok(renamePlan(entries, entries, "{name}", new Map()).every(row => !row.error && row.item.name === row.next));
});

test("rename rejects repeated, occupied and invalid destinations before the first change", () => {
  const selected = entries.slice(1, 3);
  const plan = edits => renamePlan(selected, entries, "new", new Map(edits));
  assert.deepEqual(plan([]).map(row => row.error), ["名称重复", "名称重复"]);
  assert.equal(plan([["a.txt", "c.txt"]])[0].error, "目标已存在");
  for (const name of ["", ".", "..", "../file", "a\0b"]) assert.equal(plan([["b.txt", name]])[1].error, "名称无效");
});

test("downloads stay inside the selected directory and avoid TAR, case and Windows filename collisions", () => {
  assert.deepEqual(downloadNames([dir("Photos"), file("Photos.tar"), file("photos.tar")], false),
    ["Photos.tar", "Photos (2).tar", "photos (3).tar"]);
  assert.deepEqual(downloadNames([file("..\\file"), file("C:other"), file("aux.txt"), file("a?b"), file("a*b")], true),
    [".._file", "C_other", "_aux.txt", "a_b", "a_b (2)"]);
});
