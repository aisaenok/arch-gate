import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("compiled CLI accepts baseline option after format and preserves accepted violations", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-baseline-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const config = path.join(root, "arch-gate.yml");
  const baseline = path.join(root, "baseline.json");
  await writeFile(path.join(root, "openapi.json"), JSON.stringify({
    openapi: "3.0.0",
    info: { title: "Test", version: "1.0.0" },
    paths: { "/test": { get: { operationId: "test", responses: { "200": { description: "OK" } } } } }
  }));
  await writeFile(config, `repositories:
  contracts:
    type: openapi
    root: .
    openapi: openapi.json
    roles: [api-contract]
rules:
  - id: API001
    description: test violation
    scope: check
    select:
      fact: contract-operation
    assert:
      - field: method
        equals: POST
    sourceField: operationId
`);
  function run(args: string[], status: number) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(result.status, status, result.stdout + "\n" + result.stderr);
    return result.stdout;
  }
  run(["baseline", "create", "--config", config, "--output", baseline], 0);
  const original = await readFile(baseline, "utf8");
  const result = JSON.parse(run(["check", "--config", config, "--format", "json", "--baseline", baseline], 0));
  assert.equal(result.status, "pass");
  assert.equal(result.baseline.accepted.length, 1);
  assert.equal(result.violations.length, 0);
  assert.equal(await readFile(baseline, "utf8"), original);
  run(["check", "--config", config, "--baseline", baseline, "--format", "json"], 0);
});
