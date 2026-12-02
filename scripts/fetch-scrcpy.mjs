import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const version = "3.3.3";
const expected = "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0";
const file = new URL(`../public/vendor/scrcpy-server-v${version}`, import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const existing = await readFile(file).catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
if (existing && digest(existing) === expected) {
  console.log(`scrcpy server ${version} verified`);
} else {
  const response = await fetch(`https://github.com/Genymobile/scrcpy/releases/download/v${version}/scrcpy-server-v${version}`);
  if (!response.ok) throw new Error(`scrcpy download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== expected) throw new Error("scrcpy server SHA-256 mismatch");
  await writeFile(file, bytes);
}
