import assert from "node:assert/strict";
import test from "node:test";
import { createSnapshot, diffSnapshots, parseSnapshot, snapshotCoverage } from "../src/core/snapshot.js";
import { evaluateRules } from "../src/core/engine.js";
import type { ArchitectureModel, Fact, RuleDefinition } from "../src/core/model.js";

const rule: RuleDefinition = {
  id: "API001",
  description: "contract methods must be GET",
  select: { fact: "contract-operation" },
  assert: [{ field: "method", equals: "GET" }],
  sourceField: "operationId"
};

const operation: Fact = {
  kind: "contract-operation", repositoryId: "contracts", method: "POST",
  operationId: "create", path: "/api", operationKey: "POST /api"
};

function fixture(facts: Fact[], root = "/workspace/first", partial = false, rules = [rule]) {
  const model: ArchitectureModel = {
    repositories: {
      contracts: {
        id: "contracts", type: "openapi", root,
        roles: ["api-contract"], openapiFile: root + "/openapi.yml"
      }
    },
    relations: [],
    facts,
    evidence: [
      { repositoryId: "contracts", producer: "openapi", factKind: "contract-operation", status: partial ? "partial" : "complete" },
      { repositoryId: "contracts", producer: "openapi", factKind: "contract-schema", status: "complete" },
      ...["contract-schema-shape", "contract-operation-shape", "contract-schema-reference"].map(factKind => ({ repositoryId: "contracts", producer: "openapi", factKind, status: "complete" as const }))
    ]
  };
  return createSnapshot(model, rules, evaluateRules(model, rules, "check"));
}

test("snapshot diff preserves multiplicity and raw violation fingerprints", () => {
  const before = fixture([operation, operation]);
  const other = { ...operation, operationId: "another", path: "/other", operationKey: "POST /other" };
  const after = fixture([operation, other], "/workspace/second");
  const diff = diffSnapshots(before, after);
  assert.equal(diff.status, "complete");
  assert.equal(diff.violationComparison, "comparable");
  assert.deepEqual(diff.repositories, { added: [], removed: [] });
  assert.deepEqual(diff.facts.added, [{ value: other, count: 1 }]);
  assert.deepEqual(diff.facts.removed, [{ value: operation, count: 1 }]);
  assert.equal(diff.violations.added[0]?.count, 1);
  assert.equal(diff.violations.removed[0]?.count, 1);
  assert.notEqual(diff.violations.added[0]?.value.fingerprint, diff.violations.removed[0]?.value.fingerprint);
});

test("unchanged snapshots ignore ordering and checkout directory", () => {
  const a = fixture([operation, { ...operation, operationId: "another" }]);
  const b = fixture([...a.facts].reverse().map(fact =>
    Object.fromEntries(Object.entries(fact).reverse()) as Fact
  ), "/another/checkout");
  b.evidence.reverse();
  const diff = diffSnapshots(a, b);
  assert.equal(diff.status, "complete");
  for (const key of ["facts", "violations", "rules", "repositories", "relations", "gaps"] as const) {
    assert.deepEqual(diff[key], { added: [], removed: [] });
  }
  assert.deepEqual(diff.evidence, { added: [], removed: [], changed: [] });
});

test("incomplete or absent producer evidence never proves resolved violations", () => {
  const before = fixture([operation]);
  const after = fixture([], "/workspace/second", true);
  const diff = diffSnapshots(before, after);
  assert.equal(diff.status, "partial");
  assert.equal(diff.violationComparison, "incomparable");
  assert.equal(diff.violations.removed.length, 1);
  assert.equal(diff.evidence.changed[0]?.before.status, "complete");
  assert.equal(diff.evidence.changed[0]?.after.status, "partial");
  assert.ok(diff.coverage.after.length > 0);

  const missing = fixture([]);
  missing.evidence = missing.evidence.filter(item => item.factKind !== "contract-schema");
  assert.match(snapshotCoverage(missing).join("\n"), /contract-schema: missing evidence/);
  assert.equal(diffSnapshots(before, missing).status, "partial");
});

test("policy and topology changes are explicit and invalidate violation comparability", () => {
  const before = fixture([operation]);
  const after = fixture([operation], "/workspace/second", false, [{
    ...rule, assert: [{ field: "method", equals: "POST" }]
  }]);
  const diff = diffSnapshots(before, after);
  assert.equal(diff.status, "complete");
  assert.equal(diff.violationComparison, "incomparable");
  assert.equal(diff.rules.added.length, 1);
  assert.equal(diff.rules.removed.length, 1);
  const changed = fixture([operation]);
  changed.repositories[0]!.roles.push("new-role");
  assert.equal(diffSnapshots(before, changed).violationComparison, "incomparable");
});

test("versioned snapshot parsing rejects malformed facts, missing fingerprints and duplicate evidence", () => {
  const snapshot = fixture([operation]);
  assert.deepEqual(parseSnapshot(JSON.stringify(snapshot)), JSON.parse(JSON.stringify(snapshot)));
  for (const invalid of [
    { ...snapshot, version: 2 },
    { ...snapshot, facts: [{ ...operation, kind: "unknown" }] },
    { ...snapshot, violations: [{ ...snapshot.violations[0], fingerprint: "x" }] },
    { ...snapshot, evidence: [...snapshot.evidence, snapshot.evidence[0]] }
  ]) assert.throws(() => parseSnapshot(JSON.stringify(invalid)), /snapshot/);
});
