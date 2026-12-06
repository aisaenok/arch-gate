import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBaseline, createBaseline, parseBaseline, pruneBaseline, violationFingerprint
} from "../src/core/baseline.js";
import { evaluateRules } from "../src/core/engine.js";
import type { ArchitectureModel, Fact, RuleDefinition, EvaluationResult } from "../src/core/model.js";

const rule: RuleDefinition = {
  id: "API001",
  description: "no direct HTTP",
  scope: "check",
  select: { fact: "http-call" },
  assert: [{ field: "sourceGenerated", equals: true }],
  sourceField: "source",
  targetField: "operationKey"
};

const fact: Fact = {
  kind: "http-call", repositoryId: "frontend",
  source: "src/feature.ts:10:2", sourceFile: "src/feature.ts",
  transport: "fetch", method: "GET", path: "/api", operationKey: "GET /api",
  operationKeyKnown: true, sourceGenerated: false, directHttpAllowed: false
};

function evaluate(facts: Fact[], rules = [rule], partial = false, repositoryId = "frontend") {
  const model: ArchitectureModel = {
    repositories: {
      [repositoryId]: {
        type: "typescript", id: repositoryId, root: "/checkout",
        roles: ["api-consumer"], sourceDir: "/checkout/src",
        generatedRuntimeDirs: [], allowDirectHttpDirs: [], allowManualContractTypeDirs: [], httpModules: ["axios"]
      }
    },
    relations: [],
    facts,
    evidence: [{
      repositoryId, producer: "typescript", factKind: "http-call",
      status: partial ? "partial" : "complete"
    }]
  };
  return evaluateRules(model, rules, "check");
}

test("baseline accepts exact existing violations but never additional occurrences", () => {
  const raw = evaluate([fact]);
  assert.equal(raw.status, "fail");
  const baseline = createBaseline(raw);
  assert.equal(baseline.entries[0]?.count, 1);
  assert.equal(applyBaseline(raw, baseline).status, "pass");
  const duplicate = applyBaseline(evaluate([fact, fact]), baseline);
  assert.equal(duplicate.status, "fail");
  assert.equal(duplicate.violations.length, 1);
  assert.equal(duplicate.baseline?.accepted.length, 1);
  assert.equal(baseline.entries[0]?.count, 1);

  const otherOperation = { ...fact, path: "/other", operationKey: "GET /other" };
  const changed = applyBaseline(evaluate([otherOperation]), baseline);
  assert.equal(changed.status, "fail");
  assert.equal(changed.baseline?.unused[0]?.count, 1);
  const moved = applyBaseline(evaluate([{ ...fact, source: "src/feature.ts:11:2" }]), baseline);
  assert.equal(moved.status, "fail");
});

test("fingerprint binds repository, semantic policy, scope and fact, not message or property order", () => {
  const before = evaluate([fact]).violations[0]!.fingerprint;
  const reordered = Object.fromEntries(Object.entries(fact).reverse()) as Fact;
  const renamed = {
    ...rule, description: "new wording",
    assert: [{ ...rule.assert[0]!, message: "other wording" }]
  };
  assert.equal(evaluate([reordered], [renamed]).violations[0]!.fingerprint, before);
  const changedRule = { ...rule, assert: [{ field: "sourceGenerated", equals: "true" }] };
  assert.notEqual(evaluate([fact], [changedRule]).violations[0]!.fingerprint, before);
  assert.notEqual(evaluate([{ ...fact, repositoryId: "other" }], [rule], false, "other").violations[0]!.fingerprint, before);
  const topology = { repositories: [], relations: [] };
  assert.notEqual(
    violationFingerprint(rule, rule.assert[0]!, fact, "plan", topology),
    violationFingerprint(rule, rule.assert[0]!, fact, "check", topology)
  );
});

test("baseline never accepts coverage gaps and cannot be created or pruned on incomplete evidence", () => {
  const baseline = createBaseline(evaluate([fact]));
  const raw = evaluate([fact], [rule], true);
  assert.equal(raw.status, "fail");
  const applied = applyBaseline(raw, baseline);
  assert.equal(applied.status, "partial");
  assert.equal(applied.violations.length, 0);
  assert.equal(applied.gaps.length, 1);
  assert.equal(applyBaseline(evaluate([fact, fact], [rule], true), baseline).status, "fail");
  assert.throws(() => createBaseline(raw), /incomplete evidence/);
  assert.throws(() => pruneBaseline(baseline, raw), /incomplete evidence/);
});

test("prune removes unused counts but cannot accept new violations", () => {
  const baseline = createBaseline(evaluate([fact, fact]));
  const newFact = { ...fact, source: "src/other.ts:1:1", sourceFile: "src/other.ts" };
  const current = evaluate([fact, newFact]);
  const pruned = pruneBaseline(baseline, current);
  assert.equal(pruned.entries.length, 1);
  assert.equal(pruned.entries[0]?.count, 1);
  assert.equal(applyBaseline(current, pruned).status, "fail");
  const empty = pruneBaseline(pruned, evaluate([]));
  assert.equal(empty.entries.length, 0);
  assert.equal(applyBaseline(evaluate([fact]), empty).status, "fail");
});

test("baseline schema rejects duplicates, invalid counts, versions and missing fingerprints", () => {
  const baseline = createBaseline(evaluate([fact]));
  assert.deepEqual(parseBaseline(JSON.stringify(baseline)), baseline);
  const entry = baseline.entries[0]!;
  for (const bad of [
    { ...baseline, version: 2 },
    { ...baseline, entries: [entry, entry] },
    { ...baseline, entries: [{ ...entry, count: 0 }] },
    { ...baseline, entries: [{ ...entry, count: 1.5 }] },
    { ...baseline, entries: [{ ...entry, fingerprint: "" }] }
  ]) assert.throws(() => parseBaseline(JSON.stringify(bad)), /invalid baseline|duplicate baseline/);
  const result: EvaluationResult = { status: "fail", violations: [{ rule: "API001", message: "unknown" }], gaps: [] };
  assert.throws(() => createBaseline(result), /no valid fingerprint/);
  assert.equal(applyBaseline(result, baseline).status, "fail");
});
