// Diagnostic wrapper only. No builds, index generation, policy edits or baseline updates.
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const [gateArg, configArg, outputArg, ...extra] = process.argv.slice(2);
if (!gateArg || !configArg || !outputArg || extra.length) {
  console.error("Usage: node pilot/run.mjs <gate-root> <config-file> <new-output-dir>");
  process.exit(2);
}
const gateRoot = path.resolve(gateArg);
const configFile = path.resolve(configArg);
const output = path.resolve(outputArg);
const cli = path.join(gateRoot, "dist/src/index.js");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const write = (name, value) => writeFile(path.join(output, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return result.status === 0 ? result.stdout.trim() : null;
}
async function metadata(config) {
  const repositories = {};
  for (const [id, repository] of Object.entries(config.repositories)) {
    const status = git(repository.root, ["status", "--porcelain=v1", "--untracked-files=no"]);
    repositories[id] = {
      head: git(repository.root, ["rev-parse", "HEAD"]),
      trackedDirty: status === null ? null : status !== "",
      indexSha256: repository.scipIndexFile
        ? await readFile(repository.scipIndexFile).then(hash, () => null) : null,
      freshnessConfigured: Boolean(repository.scipFreshness)
    };
  }
  return { configSha256: hash(await readFile(configFile)), repositories };
}
async function run(name, args) {
  const start = performance.now();
  const child = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true
  });
  await writeFile(path.join(output, name + ".stdout.txt"), child.stdout ?? "", { flag: "wx" });
  await writeFile(path.join(output, name + ".stderr.txt"), (child.stderr ?? "") + (child.error ? "\n" + child.error.message : ""), { flag: "wx" });
  return { exitCode: child.status ?? 2, signal: child.signal, elapsedMs: Math.round(performance.now() - start), executionError: child.error?.message ?? null };
}
async function main() {
  const { loadConfig } = await import(pathToFileURL(path.join(gateRoot, "dist/src/config/load.js")).href);
  const config = await loadConfig(configFile);
  await mkdir(output); // Require a new directory; never overwrite previous evidence.
  const pkg = JSON.parse(await readFile(path.join(gateRoot, "package.json"), "utf8"));
  const toolRevision = await readFile(path.join(gateRoot, "REVISION"), "utf8").then(x => x.trim(), () => git(gateRoot, ["rev-parse", "HEAD"]));
  const before = await metadata(config);
  const check = await run("check", ["check", "--config", configFile, "--format", "json"]);
  let snapshot = null;
  if ([0, 1, 3].includes(check.exitCode)) {
    snapshot = await run("snapshot", ["snapshot", "--config", configFile, "--output", path.join(output, "snapshot.json")]);
  }
  const after = await metadata(config);
  const changedDuringRun = JSON.stringify(before) !== JSON.stringify(after);
  await write("run.json", {
    mode: "advisory", startedWith: before, endedWith: after, changedDuringRun,
    node: process.version, platform: process.platform, toolVersion: pkg.version, toolRevision,
    check, snapshot
  });
  console.log("Pilot evidence: " + output);
  console.log("Check exit: " + check.exitCode + "; snapshot exit: " + (snapshot?.exitCode ?? "not run"));
  if (changedDuringRun) console.error("Inputs changed during analysis; discard results and repeat.");
  // Preserve the actual check outcome. Snapshot is independent and recorded separately.
  process.exitCode = changedDuringRun ? 2 : check.exitCode;
}
main().catch(error => {
  console.error("Pilot error: " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
});
