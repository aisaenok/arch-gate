import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config/load.js";
import { runCheck } from "../src/engine.js";
import { evaluateRules } from "../src/core/engine.js";
import { applyBaseline, createBaseline } from "../src/core/baseline.js";
import type { ArchitectureModel, Fact, RuleDefinition, RuleTrace } from "../src/core/model.js";

const rule: RuleDefinition = {
  id: "AUDIT", description: "only GET", scope: "check",
  select: { fact: "contract-operation" },
  assert: [{ field: "method", equals: "GET" }]
};
const repository = { type: "openapi", root: ".", roles: ["contract"], openapi: "openapi.json" };
const config = { repositories: { contracts: repository }, rules: [rule] };

test("strict configuration rejects malformed or unknown policy fields before evaluation", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-hardening-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "arch-gate.json");
  await writeFile(path.join(root, "openapi.json"), JSON.stringify({
    openapi: "3.0.3", info: { title: "test", version: "1" },
    paths: { "/test": { post: { operationId: "test", responses: { "200": { description: "ok" } } } } }
  }));
  async function load(value: unknown) {
    await writeFile(file, JSON.stringify(value));
    return loadConfig(file);
  }
  assert.equal((await runCheck(await load(config))).status, "fail");
  const bad: Array<[unknown, RegExp]> = [
    [null, /Config must be an object/],
    [{ ...config, extra: true }, /unknown field "extra"/],
    [{ ...config, rules: [{ ...rule, scope: "chek" }] }, /scope must be check/],
    [{ ...config, rules: [rule, rule] }, /Duplicate rule ID/],
    [{ ...config, rules: [{ ...rule, enabled: false }] }, /unknown field "enabled"/],
    [{ ...config, rules: [{ ...rule, select: { fact: "contract-operation", wher: [] } }] }, /unknown field "wher"/],
    [{ ...config, rules: [{ ...rule, select: { fact: "contract-operation", where: [{ field: "method" }] } }] }, /scalar fact value/],
    [{ ...config, rules: [{ ...rule, select: { fact: "contract-operation", where: [{ field: "method", equals: true }] } }] }, /must be a string/],
    [{ ...config, rules: [{ ...rule, assert: [{ field: "method", equals: "GET", not: "false" }] }] }, /must be a boolean/],
    [{ ...config, rules: [{ ...rule, assert: [{ field: "method", equals: "GET", repositoryExists: "false" }] }] }, /must be a boolean/],
    [{ ...config, rules: [{ ...rule, assert: [{ field: "method", memberOf: null }] }] }, /must be an object/],
    [{ ...config, rules: [{ ...rule, assert: [{ field: "method", hasRole: "contract" }] }] }, /must identify a repository/],
    [{ ...config, rules: [{ ...rule, assert: [{ field: "method", memberOf: { fact: "contract-operation", field: "method", repositoryRelation: { type: "uses", currentField: "repositoryId", candidateField: "repositoryId", directon: "outgoing" } } }] }] }, /unknown field "directon"/],
    [{ ...config, repositories: { contracts: { ...repository, roles: "contract" } } }, /roles must be an array/],
    [{ ...config, repositories: { contracts: { ...repository, openapi: "" } } }, /non-empty string/],
    [{ ...config, repositories: { contracts: { ...repository, sourceDir: "src" } } }, /unknown field "sourceDir"/],
    [{ ...config, repositories: JSON.parse('{"__proto__":{"type":"openapi","root":".","roles":[],"openapi":"openapi.json"}}') }, /Reserved repository ID/],
    [{ ...config, relations: [{ type: "uses", from: "contracts", to: "constructor" }] }, /unknown target repository/],
    [{ ...config, repositories: { backend: { type: "java", root: ".", roles: [], sourceDirs: [] } } }, /sourceDirs must not be empty/]
  ];
  for (const [value, pattern] of bad) await assert.rejects(() => load(value), pattern);
});

const endpoint: Fact = { kind: "contract-operation", repositoryId: "first", operationId: "audit", method: "POST" };
function model(facts: Fact[] = []): ArchitectureModel {
  return {
    repositories: {
      first: { id: "first", type: "openapi", root: "/first", roles: ["contract"], openapiFile: "/first/openapi.json" },
      second: { id: "second", type: "openapi", root: "/second", roles: ["contract"], openapiFile: "/second/openapi.json" },
      backend: { id: "backend", type: "java", root: "/backend", roles: ["contract"], sourceDirs: [], frameworks: [] }
    },
    relations: [], facts,
    evidence: [{ repositoryId: "first", producer: "openapi", factKind: "contract-operation", status: "complete" }]
  };
}

test("missing producer evidence is PARTIAL with and without repository role filters", () => {
  const input = model();
  for (const select of [rule.select, { ...rule.select, repositoryRoles: [{ field: "repositoryId", role: "contract" }] }]) {
    const traces: RuleTrace[] = [];
    const result = evaluateRules(input, [{ ...rule, select }], "check", trace => traces.push(trace));
    assert.equal(result.status, "partial");
    assert.deepEqual(result.gaps.map(gap => gap.repositoryId), ["second"]);
    assert.deepEqual(traces[0]?.selectorGaps, result.gaps);
  }
  input.evidence.push({ repositoryId: "second", producer: "test", factKind: "contract-operation", status: "complete" });
  assert.equal(evaluateRules(input, [rule], "check").status, "partial");
  input.evidence.push({ repositoryId: "second", producer: "openapi", factKind: "contract-operation", status: "complete" });
  assert.equal(evaluateRules(input, [rule], "check").status, "pass");
});

test("absence assertions require all expected producer evidence; positive matches remain sufficient", () => {
  const input = model([endpoint]);
  input.facts.push({ kind: "contract-schema", repositoryId: "first", name: "audit" });
  // Source selector is complete, candidate selector has a missing repository.
  input.evidence.push(
    { repositoryId: "first", producer: "openapi", factKind: "contract-schema", status: "complete" },
    { repositoryId: "second", producer: "openapi", factKind: "contract-schema", status: "complete" }
  );
  const membership: RuleDefinition = {
    ...rule, select: { fact: "contract-schema" },
    assert: [{ field: "name", memberOf: { fact: "contract-operation", field: "operationId" } }]
  };
  assert.equal(evaluateRules(input, [membership], "check").status, "pass");
  input.facts = input.facts.filter(fact => fact.kind !== "contract-operation");
  assert.equal(evaluateRules(input, [membership], "check").status, "partial");
  const negated = { ...membership, assert: [{ ...membership.assert[0]!, not: true }] };
  assert.equal(evaluateRules(input, [negated], "check").status, "partial");
  input.evidence.push({ repositoryId: "second", producer: "openapi", factKind: "contract-operation", status: "complete" });
  assert.equal(evaluateRules(input, [membership], "check").status, "fail");
  assert.equal(evaluateRules(input, [negated], "check").status, "pass");
});

test("baseline cannot mask missing producer coverage even when known violations remain", () => {
  const input = model([endpoint]);
  const incomplete = evaluateRules(input, [rule], "check");
  assert.equal(incomplete.status, "fail");
  assert.throws(() => createBaseline(incomplete), /incomplete evidence/);
  input.evidence.push({ repositoryId: "second", producer: "openapi", factKind: "contract-operation", status: "complete" });
  const baseline = createBaseline(evaluateRules(input, [rule], "check"));
  const applied = applyBaseline(incomplete, baseline);
  assert.equal(applied.status, "partial");
  assert.equal(applied.baseline?.accepted.length, 1);
});
