import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { parseCiManifest, runCiCheck } from "../src/ci/check.js";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const contract = (method: string) => ({
  openapi: "3.1.0", info: { title: "Test", version: "1" },
  paths: { "/test": { [method]: { responses: { "200": { description: "OK" } } } } }
});
async function fixture(t: TestContext) {
  const temp = await mkdtemp(path.join(tmpdir(), "arch-gate-ci-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  const checkout = path.join(root, "contracts");
  await mkdir(checkout);
  const api = path.join(checkout, "openapi.json");
  const configFile = path.join(root, "policy.json");
  const manifestFile = path.join(root, "manifest.json");
  const baselineFile = path.join(root, "baseline.json");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init");
  await writeFile(api, JSON.stringify(contract("get")));
  function commit() {
    git("add", "openapi.json");
    git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  const head = commit();
  const config = {
    repositories: { contracts: { type: "openapi", root: checkout, roles: ["contract"], openapi: "openapi.json" } },
    rules: [{ id: "API001", description: "only GET", scope: "check", select: { fact: "contract-operation" }, assert: [{ field: "method", equals: "GET" }] }]
  };
  const manifest = { version: 1, configSha256: "", baselineSha256: null as string | null, repositories: { contracts: head }, requiredCheckRules: ["API001"] };
  async function saveManifest() { await writeFile(manifestFile, JSON.stringify(manifest)); }
  async function saveConfig() {
    await writeFile(configFile, JSON.stringify(config));
    manifest.configSha256 = sha(await readFile(configFile));
    await saveManifest();
  }
  await saveConfig();
  const run = (baseline?: string) => runCiCheck(configFile, manifestFile, baseline);
  const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const command = (...extra: string[]) => spawnSync(process.execPath, [cli, "ci-check", "--config", configFile, "--manifest", manifestFile, ...extra], { encoding: "utf8" });
  return { root, checkout, api, config, manifest, configFile, baselineFile, manifestFile, saveManifest, saveConfig, commit, run, command };
}

test("strict CI profile succeeds on pinned clean revision and fails on policy/revision changes", async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).result.status, "pass");
  assert.equal(f.command().status, 0);
  await writeFile(f.configFile, "{}");
  await assert.rejects(() => f.run(), /digest mismatch/);
  await f.saveConfig();
  f.manifest.repositories.contracts = "0".repeat(40);
  await f.saveManifest();
  await assert.rejects(() => f.run(), /revision mismatch/);
});

test("strict CI blocks dirty checkouts, missing required rules and unchecked extra repositories", async t => {
  const f = await fixture(t);
  await writeFile(f.api, JSON.stringify(contract("post")));
  await assert.rejects(() => f.run(), /modified tracked files/);
  f.manifest.repositories.contracts = f.commit();
  await f.saveManifest();
  assert.equal((await f.run()).result.status, "fail");
  assert.equal(f.command().status, 1);
  f.config.rules = [];
  await f.saveConfig();
  await assert.rejects(() => f.run(), /required check rule/);
  f.config.rules = [{ id: "API001", description: "plan only", scope: "plan", select: { fact: "contract-operation" }, assert: [{ field: "method", equals: "GET" }] }];
  await f.saveConfig();
  await assert.rejects(() => f.run(), /required check rule/);
});

test("all analyzer coverage is required even if identity rules pass; baseline cannot bypass coverage", async t => {
  const f = await fixture(t);
  await writeFile(f.api, JSON.stringify({ ...contract("get"), components: { schemas: { Request: { $ref: "./missing.json" } } } }));
  f.manifest.repositories.contracts = f.commit();
  await f.saveManifest();
  const partial = await f.run();
  assert.equal(partial.result.status, "partial");
  assert.ok(partial.coverage.some(issue => issue.includes("contract-schema-shape")));
  assert.equal(f.command().status, 3);
  await writeFile(f.baselineFile, JSON.stringify({ version: 1, entries: [] }));
  await assert.rejects(() => f.run(f.baselineFile), /baseline must match/);
  f.manifest.baselineSha256 = sha(await readFile(f.baselineFile));
  await f.saveManifest();
  assert.equal((await f.run(f.baselineFile)).result.status, "partial");
  await assert.rejects(() => f.run(), /baseline must match/);
  await writeFile(f.baselineFile, "{}");
  await assert.rejects(() => f.run(f.baselineFile), /digest mismatch/);
});

test("strict CI rejects paths outside logical repository and missing SCIP freshness", async t => {
  const f = await fixture(t);
  f.config.repositories.contracts.openapi = "../outside.json";
  await f.saveConfig();
  await assert.rejects(() => f.run(), /escapes repository root/);
  await writeFile(path.join(f.root, "outside.json"), JSON.stringify(contract("get")));
  await symlink(path.join(f.root, "outside.json"), path.join(f.checkout, "alias.json"));
  f.config.repositories.contracts.openapi = "alias.json";
  await f.saveConfig();
  await assert.rejects(() => f.run(), /resolves outside repository root/);
  await writeFile(f.configFile, JSON.stringify({
    repositories: { contracts: { type: "typescript", root: f.checkout, roles: ["consumer"] } },
    rules: [{ id: "API001", description: "test", select: { fact: "http-call" }, assert: [{ field: "sourceGenerated", equals: true }] }]
  }));
  f.manifest.configSha256 = sha(await readFile(f.configFile));
  await f.saveManifest();
  await assert.rejects(() => f.run(), /requires SCIP freshness/);
});

test("CI manifest rejects unknown fields, missing rules and abbreviated revisions", () => {
  const value = { version: 1, configSha256: "a".repeat(64), baselineSha256: null, repositories: { contract: "a".repeat(40) }, requiredCheckRules: ["API001"] };
  assert.deepEqual(parseCiManifest(JSON.stringify(value)), value);
  for (const invalid of [{ ...value, extra: true }, { ...value, requiredCheckRules: [] }, { ...value, repositories: { contract: "abcd" } }]) {
    assert.throws(() => parseCiManifest(JSON.stringify(invalid)), /invalid CI manifest/);
  }
});
