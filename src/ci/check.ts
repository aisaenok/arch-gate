import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config/load.js";
import { parseBaseline, applyBaseline } from "../core/baseline.js";
import { runSnapshot } from "../engine.js";
import { snapshotCoverage } from "../core/snapshot.js";
import type { EvaluationResult, ResolvedGateConfig } from "../core/model.js";

const exec = promisify(execFile);
interface CiManifest {
  version: 1;
  configSha256: string;
  baselineSha256: string | null;
  repositories: Record<string, string>;
  requiredCheckRules: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function parseCiManifest(source: string): CiManifest {
  const value: unknown = JSON.parse(source);
  const fields = ["version", "configSha256", "baselineSha256", "repositories", "requiredCheckRules"];
  if (!record(value) || Object.keys(value).length !== fields.length ||
      Object.keys(value).some(key => !fields.includes(key)) ||
      value.version !== 1 || !digest(value.configSha256) ||
      !(value.baselineSha256 === null || digest(value.baselineSha256)) ||
      !record(value.repositories) || !Object.keys(value.repositories).length ||
      !Object.entries(value.repositories).every(([id, sha]) => id.trim() && typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) ||
      !Array.isArray(value.requiredCheckRules) || !value.requiredCheckRules.length ||
      !value.requiredCheckRules.every(id => typeof id === "string" && id.trim()) ||
      new Set(value.requiredCheckRules).size !== value.requiredCheckRules.length) {
    throw new Error("invalid CI manifest");
  }
  return value as unknown as CiManifest;
}
async function verifiedBytes(file: string, expected: string): Promise<Buffer> {
  const bytes = await readFile(file);
  if (sha256(bytes) !== expected) throw new Error(`CI digest mismatch: ${file}`);
  return bytes;
}
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", root, ...args], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  });
  return stdout.trim();
}
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}
async function checkPath(root: string, file: string): Promise<void> {
  const absolute = path.resolve(file);
  if (!inside(root, absolute)) throw new Error(`CI configured path escapes repository root: ${file}`);
  // Check real existing ancestors too, including output paths that do not yet exist.
  let current = absolute;
  for (;;) {
    try {
      if (!inside(root, await realpath(current))) throw new Error(`CI configured path resolves outside repository root: ${file}`);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

async function verifyRepositories(config: ResolvedGateConfig, manifest: CiManifest): Promise<void> {
  const ids = Object.keys(config.repositories).sort();
  if (JSON.stringify(ids) !== JSON.stringify(Object.keys(manifest.repositories).sort())) {
    throw new Error("CI manifest repository IDs must exactly match configuration");
  }
  const checkRules = config.rules.filter(rule => rule.scope !== "plan").map(rule => rule.id);
  if (manifest.requiredCheckRules.some(id => !checkRules.includes(id))) {
    throw new Error("CI required check rule missing or inactive");
  }
  const verified = new Map<string, string>();
  for (const repo of Object.values(config.repositories)) {
    const root = path.resolve(repo.root);
    if (await realpath(root) !== root) throw new Error(`CI repository root must not use a symbolic link: ${repo.id}`);
    const checkout = await git(root, ["rev-parse", "--show-toplevel"]);
    if (!verified.has(checkout)) {
      const head = await git(root, ["rev-parse", "HEAD"]);
      // Generated/index/dependency outputs may be untracked. Tracked inputs must remain unchanged.
      const dirty = await git(root, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"]);
      if (dirty) throw new Error(`CI checkout has modified tracked files: ${repo.id}`);
      verified.set(checkout, head);
    }
    if (verified.get(checkout) !== manifest.repositories[repo.id]) throw new Error(`CI revision mismatch: ${repo.id}`);
    if (repo.type === "openapi") {
      await checkPath(root, repo.openapiFile);
      await git(root, ["ls-files", "--error-unmatch", "--", path.relative(root, repo.openapiFile)]);
      continue;
    }
    if (!repo.scipIndexFile || !repo.scipFreshness) throw new Error(`CI requires SCIP freshness for ${repo.id}`);
    const paths = [repo.scipIndexFile, repo.scipFreshness.manifestFile];
    // Explicit freshness inputs may include hoisted packages and external resolved dependencies.
    for (const input of repo.scipFreshness.inputPaths) {
      if (inside(root, input)) await checkPath(root, input);
      else if (await realpath(input) !== path.resolve(input)) throw new Error(`CI external freshness input must use its real path: ${input}`);
    }
    if (repo.type === "java") paths.push(...repo.sourceDirs);
    else paths.push(repo.sourceDir, ...repo.generatedRuntimeDirs, ...repo.allowDirectHttpDirs, ...repo.allowManualContractTypeDirs);
    for (const file of paths) await checkPath(root, file);
  }
}

export interface CiResult {
  manifest: CiManifest;
  result: EvaluationResult;
  coverage: string[];
}

export async function runCiCheck(configFile: string, manifestFile: string, baselineFile?: string): Promise<CiResult> {
  const manifest = parseCiManifest(await readFile(manifestFile, "utf8"));
  await verifiedBytes(configFile, manifest.configSha256);
  const config = await loadConfig(configFile);
  if ((manifest.baselineSha256 === null) !== (baselineFile === undefined)) {
    throw new Error("CI baseline must match manifest presence");
  }
  const baseline = baselineFile ? parseBaseline((await verifiedBytes(baselineFile, manifest.baselineSha256!)).toString("utf8")) : undefined;
  await verifyRepositories(config, manifest);
  const snapshot = await runSnapshot(config);
  // Detect persistent checkout/policy mutations after analysis as well.
  await verifyRepositories(config, manifest);
  await verifiedBytes(configFile, manifest.configSha256);
  if (baselineFile) await verifiedBytes(baselineFile, manifest.baselineSha256!);
  const coverage = snapshotCoverage(snapshot);
  const raw: EvaluationResult = {
    status: snapshot.violations.length ? "fail" : coverage.length ? "partial" : "pass",
    violations: snapshot.violations, diagnostics: snapshot.diagnostics,
    gaps: [...snapshot.gaps, ...coverage.map(message => ({ rule: "CI_COVERAGE", fact: "coverage", message }))]
  };
  return { manifest, result: baseline ? applyBaseline(raw, baseline) : raw, coverage };
}
