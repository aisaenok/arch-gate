import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadConfig } from "../src/config/load.js";

const gate = fileURLToPath(new URL("../../", import.meta.url));
test("pilot policy template contains all seven check rules and source indexes", async () => {
  const config = await loadConfig(path.join(gate, "pilot/arch-gate.pilot.yml"));
  assert.deepEqual(config.rules.map(rule => rule.id), ["API001","API002","API003","API004","API005","API006","API007"]);
  assert.ok(config.repositories.frontend?.type === "typescript" && config.repositories.frontend.scipIndexFile);
  assert.ok(config.repositories.backend?.type === "java" && config.repositories.backend.scipIndexFile);
});

test("pilot runner records actual fail and independent snapshot without overwriting evidence", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-pilot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, "config.json");
  await writeFile(path.join(root, "openapi.json"), JSON.stringify({
    openapi: "3.0.3", info: { title: "Pilot", version: "1" },
    paths: { "/test": { post: { responses: { "200": { description: "OK" } } } } }
  }));
  await writeFile(config, JSON.stringify({
    repositories: { contracts: { type: "openapi", root: ".", roles: ["contract"], openapi: "openapi.json" } },
    rules: [{ id: "TEST", description: "GET only", select: { fact: "contract-operation" }, assert: [{ field: "method", equals: "GET" }] }]
  }));
  const output = path.join(root, "result");
  const run = () => spawnSync(process.execPath, [path.join(gate, "pilot/run.mjs"), gate, config, output], { encoding: "utf8" });
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const original = await readFile(path.join(output, "run.json"), "utf8");
  const report = JSON.parse(original);
  assert.equal(report.check.exitCode, 1);
  assert.equal(report.snapshot.exitCode, 0);
  assert.equal(report.changedDuringRun, false);
  assert.equal(JSON.parse(await readFile(path.join(output, "check.stdout.txt"), "utf8")).status, "fail");
  assert.ok(JSON.parse(await readFile(path.join(output, "snapshot.json"), "utf8")).facts.length > 0);
  assert.equal(run().status, 2);
  assert.equal(await readFile(path.join(output, "run.json"), "utf8"), original);
});
