import assert from "node:assert/strict";
import test from "node:test";
import { analyzeImpact } from "../src/core/impact.js";
import { FACT_DEFINITIONS } from "../src/core/facts.js";
import type { ArchitectureSnapshot, SnapshotRepository } from "../src/core/snapshot.js";
import type { Fact, RuleDefinition } from "../src/core/model.js";

const repos: SnapshotRepository[] = [
  { id: "frontend", type: "typescript", roles: ["consumer"], configuration: {} },
  { id: "other", type: "typescript", roles: ["consumer"], configuration: {} },
  { id: "contract", type: "openapi", roles: ["contract"], configuration: {} },
  { id: "other-contract", type: "openapi", roles: ["contract"], configuration: {} },
  { id: "backend", type: "java", roles: ["provider"], configuration: {} }
];
const key = "GET /applications";
const operation: Fact = { kind: "contract-operation", repositoryId: "contract", operationKey: key, operationId: "get" };
const runtime: Fact = {
  kind: "http-call", repositoryId: "frontend", sourceFile: "src/runtime.ts",
  operationKey: key, sourceGenerated: true, operationKeyKnown: true
};
const endpoint: Fact = {
  kind: "backend-endpoint", repositoryId: "backend", sourceFile: "Controller.java", operationKey: key
};
function dependency(repositoryId: string, sourceFile: string, targetFile: string): Fact {
  return { kind: "module-dependency", repositoryId, sourceFile, targetFile, internal: true, resolved: true };
}
const rules: RuleDefinition[] = [
  {
    id: "API001", description: "generated HTTP uses its contract",
    select: { fact: "http-call", where: [{ field: "sourceGenerated", equals: true }] },
    assert: [{
      field: "operationKey", memberOf: {
        fact: "contract-operation", field: "operationKey",
        repositoryRelation: { type: "uses", currentField: "repositoryId", candidateField: "repositoryId" }
      }
    }]
  },
  {
    id: "API002", description: "backend implements its contract",
    select: { fact: "backend-endpoint" },
    assert: [{
      field: "operationKey", memberOf: {
        fact: "contract-operation", field: "operationKey",
        repositoryRelation: { type: "implements", currentField: "repositoryId", candidateField: "repositoryId" }
      }
    }]
  }
];
function snapshot(facts: Fact[]): ArchitectureSnapshot {
  return {
    version: 1, repositories: repos, rules,
    relations: [
      { type: "uses", from: "frontend", to: "contract" },
      { type: "uses", from: "other", to: "other-contract" },
      { type: "implements", from: "backend", to: "contract" }
    ],
    facts, evidence: repos.flatMap(repo => Object.entries(FACT_DEFINITIONS)
      .filter(([, definition]) => definition.producer === repo.type)
      .map(([factKind]) => ({ repositoryId: repo.id, producer: repo.type, factKind, status: "complete" as const }))),
    violations: [], gaps: [], diagnostics: []
  };
}

test("removed contract operation impacts only related generated runtime, backend and transitive consumers", () => {
  const others = [
    { ...operation, repositoryId: "other-contract" },
    runtime, endpoint, { ...runtime, repositoryId: "other" },
    { ...runtime, sourceFile: "src/manual.ts", sourceGenerated: false },
    dependency("frontend", "src/feature.ts", "src/runtime.ts"),
    dependency("frontend", "src/page.ts", "src/feature.ts"),
    dependency("frontend", "src/feature.ts", "src/page.ts"),
    dependency("other", "src/page.ts", "src/runtime.ts")
  ];
  const impact = analyzeImpact(snapshot([operation, ...others]), snapshot(others));
  assert.equal(impact.status, "complete");
  assert.deepEqual(impact.affectedRepositories, ["backend", "contract", "frontend"]);
  assert.equal(impact.seeds.length, 1);
  assert.equal(impact.seeds[0]?.node.kind, "operation");
  assert.equal(impact.seeds[0]?.removed.length, 1);
  assert.equal(impact.after.length, 0);
  assert.equal(impact.before.length, 5);
  const page = impact.before.find(item => item.node.kind === "file" && item.node.path === "src/page.ts");
  assert.equal(page?.distance, 3);
  assert.equal(page?.via?.reason.kind, "module-dependency");
  const runtimeWitness = impact.before.find(item => item.node.kind === "file" && item.node.path === "src/runtime.ts");
  assert.equal(runtimeWitness?.via?.reason.kind, "policy-match");
  if (runtimeWitness?.via?.reason.kind === "policy-match") assert.equal(runtimeWitness.via.reason.ruleId, "API001");
});

test("paths are independent per snapshot and do not invent mixed-version reachability", () => {
  const changed: Fact = { kind: "type-declaration", repositoryId: "frontend", sourceFile: "src/base.ts", name: "Old" };
  const unchanged = { ...changed, sourceFile: "src/other.ts", name: "Other" };
  const before = snapshot([changed, unchanged, dependency("frontend", "src/middle.ts", "src/base.ts")]);
  const after = snapshot([{ ...changed, name: "New" }, unchanged, dependency("frontend", "src/end.ts", "src/middle.ts")]);
  // New/removed imports are themselves seeds. Check each predecessor exists on the same side.
  const impact = analyzeImpact(before, after);
  for (const [side, state] of [["before", before], ["after", after]] as const) {
    for (const witness of impact[side]) {
      if (!witness.via || witness.via.reason.kind === "policy-match") continue;
      assert.ok(state.facts.some(fact => JSON.stringify(fact) === JSON.stringify(witness.via!.reason.kind === "policy-match" ? undefined : witness.via!.reason.fact)));
    }
  }
  assert.equal(impact.before.some(item => item.node.kind === "file" && item.node.path === "src/end.ts"), false);
  assert.equal(impact.after.some(item => item.node.kind === "file" && item.node.path === "src/other.ts"), false);
});

test("HTTP terminal and local boundary dependencies propagate while unresolved/external modules do not", () => {
  const changed = { ...runtime, operationKey: "GET /new" };
  const links: Fact[] = [
    { kind: "http-reach", repositoryId: "frontend", sourceFile: "src/reach.ts", terminalFile: "src/runtime.ts" },
    { kind: "api-boundary-type", repositoryId: "frontend", sourceFile: "src/boundary.ts", targetFile: "src/runtime.ts" },
    { ...dependency("frontend", "src/external.ts", "src/runtime.ts"), internal: false },
    { ...dependency("frontend", "src/unresolved.ts", "src/runtime.ts"), resolved: false },
    { kind: "api-boundary-type", repositoryId: "frontend", sourceFile: "src/foreign.ts", targetFile: "../outside/src/runtime.ts" }
  ];
  const impact = analyzeImpact(snapshot([runtime, ...links]), snapshot([changed, ...links]));
  assert.deepEqual(impact.after.map(item => item.node.kind === "file" ? item.node.path : "").sort(),
    ["src/boundary.ts", "src/reach.ts", "src/runtime.ts"]);
  assert.deepEqual(impact.after.filter(item => item.via).map(item => item.via?.reason.kind).sort(),
    ["api-boundary-type", "http-reach"]);
});

test("incomplete coverage and policy changes remain partial; unchanged snapshots have no impact", () => {
  const before = snapshot([operation, runtime]);
  const same = analyzeImpact(before, snapshot([runtime, operation]));
  assert.deepEqual(same.seeds, []);
  assert.deepEqual(same.affectedRepositories, []);
  const after = snapshot([runtime]);
  after.evidence = after.evidence.filter(item => item.repositoryId !== "contract");
  assert.equal(analyzeImpact(before, after).status, "partial");
  const policy = snapshot([operation, runtime]);
  policy.rules = policy.rules.filter(rule => rule.id !== "API001");
  const result = analyzeImpact(before, policy);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.configurationChanges.rules, ["API001"]);
  assert.ok(result.limitations.length);
});
