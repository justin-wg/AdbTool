import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const targets = {
  macos: ["darwin", "37.0.3", "f89baeb829903ceaf3ac92a78a2d25152728049d6316ebeaaca06d716e64842d", ["adb"]],
  windows: ["win", "37.0.1", "45f4d63113e895ebde0c90f194099a4676b6ac653bd28d54314a9e022bbc1a99", ["adb.exe", "AdbWinApi.dll", "AdbWinUsbApi.dll"]],
};
const target = process.argv[2] ?? { darwin: "macos", win32: "windows" }[process.platform];
if (!Object.hasOwn(targets, target)) throw new Error("Choose macos or windows");
const [suffix, version, expected, binaries] = targets[target];
const archive = process.argv[3];
const bytes = archive ? await readFile(archive) : await fetch(
  `https://dl.google.com/android/repository/platform-tools_r${version}-${suffix}.zip`,
).then(async (response) => {
  if (!response.ok) throw new Error(`ADB download failed (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
});
if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("ADB archive SHA-256 mismatch");

const stage = await mkdtemp(join(tmpdir(), "adbtool-platform-"));
try {
  const zip = join(stage, "platform-tools.zip");
  await writeFile(zip, bytes);
  const files = [...binaries, "NOTICE.txt"];
  const unpacked = spawnSync("tar", ["-xf", zip, "-C", stage, ...files.map((file) => `platform-tools/${file}`)], { stdio: "inherit" });
  if (unpacked.status !== 0) throw unpacked.error ?? new Error("Could not extract ADB components");
  const dest = fileURLToPath(new URL(`../src-tauri/adb-runtime/${target}/`, import.meta.url));
  await mkdir(dest, { recursive: true });
  for (const file of files) await copyFile(join(stage, "platform-tools", file), join(dest, file));
  if (target === "macos") await chmod(join(dest, "adb"), 0o755);
  console.log(`Prepared ADB ${version} for ${target}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
