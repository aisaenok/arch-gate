import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRules } from "../src/core/engine.js";
import type { ArchitectureModel, Fact, RuleDefinition, RuleTrace } from "../src/core/model.js";

const current: Fact = {
  kind: "http-call", repositoryId: "frontend", sourceFile: "src/runtime.ts",
  source: "src/runtime.ts:1:1", operationKey: "GET /api", sourceGenerated: true
};
const operation: Fact = {
  kind: "contract-operation", repositoryId: "contract", operationKey: "GET /api", operationId: "get"
};
const rule: RuleDefinition = {
  id: "API001", description: "operation must be defined in all related contracts",
  select: { fact: "http-call" },
  assert: [{
    field: "operationKey", memberOf: {
      fact: "contract-operation", field: "operationKey",
      repositoryRelation: { type: "uses", currentField: "repositoryId", candidateField: "repositoryId", quantifier: "all" }
    }
  }],
  sourceField: "source", targetField: "operationKey"
};
function model(facts: Fact[], partial = false): ArchitectureModel {
  return {
    repositories: {
      frontend: {
        id: "frontend", type: "typescript", root: "/checkout/frontend", roles: ["consumer"],
        sourceDir: "/checkout/frontend/src", generatedRuntimeDirs: [],
        allowDirectHttpDirs: [], allowManualContractTypeDirs: [], httpModules: ["axios"]
      },
      contract: {
        id: "contract", type: "openapi", root: "/checkout/contract", roles: ["contract"],
        openapiFile: "/checkout/contract/openapi.yml"
      },
      other: {
        id: "other", type: "openapi", root: "/checkout/other", roles: ["contract"],
        openapiFile: "/checkout/other/openapi.yml"
      }
    },
    relations: [
      { type: "uses", from: "frontend", to: "contract" },
      { type: "uses", from: "frontend", to: "other" }
    ],
    facts,
    evidence: [
      { repositoryId: "frontend", factKind: "http-call", producer: "typescript", status: "complete" },
      { repositoryId: "contract", factKind: "contract-operation", producer: "openapi", status: "complete" },
      { repositoryId: "other", factKind: "contract-operation", producer: "openapi", status: partial ? "partial" : "complete" }
    ]
  };
}
function explain(input: ArchitectureModel, selected = rule) {
  const traces: RuleTrace[] = [];
  const result = evaluateRules(input, [selected], "check", trace => traces.push(trace), selected.id);
  assert.deepEqual(result, evaluateRules(input, [selected], "check"));
  assert.equal(traces.length, 1);
  return { result, trace: traces[0]! };
}

test("all-quantifier trace contains actual matches, proven missing repositories and identical fingerprint", () => {
  const { result, trace } = explain(model([current, operation]));
  const decision = trace.decisions[0]!;
  assert.equal(result.status, "fail");
  assert.equal(decision.status, "fail");
  assert.equal(decision.actualValue, "GET /api");
  assert.deepEqual(decision.proof?.matchingFacts, [operation]);
  assert.deepEqual(decision.proof?.relatedRepositories, ["contract", "other"]);
  assert.deepEqual(decision.proof?.missingRepositories, ["other"]);
  assert.deepEqual(decision.proof?.unknownRepositories, []);
  assert.equal(decision.proof?.quantifier, "all");
  assert.equal(decision.violation?.fingerprint, result.violations[0]?.fingerprint);
});
test("unknown evidence stays partial and does not become a violation", () => {
  const { result, trace } = explain(model([current, operation], true));
  assert.equal(result.status, "partial");
  assert.equal(trace.decisions[0]?.status, "partial");
  assert.deepEqual(trace.decisions[0]?.proof?.unknownRepositories, ["other"]);
  assert.ok(trace.decisions[0]?.gaps.length);
  assert.equal(trace.decisions[0]?.violation, undefined);
});
test("generic membership proof records matches even for negated assertion", () => {
  const generic: RuleDefinition = {
    ...rule, assert: [{
      field: "operationKey", not: true,
      memberOf: { fact: "contract-operation", field: "operationKey" }
    }]
  };
  const { trace } = explain(model([current, operation]), generic);
  assert.equal(trace.decisions[0]?.status, "fail");
  assert.deepEqual(trace.decisions[0]?.proof?.matchingFacts, [operation]);
  assert.equal(trace.decisions[0]?.proof?.candidateCount, 1);
});
test("simple role/equality decisions and zero-selection rules are explicit", () => {
  const simple: RuleDefinition = { ...rule, assert: [
    { field: "repositoryId", hasRole: "consumer" },
    { field: "sourceGenerated", equals: false }
  ] };
  const { trace } = explain(model([current]), simple);
  assert.equal(trace.selectedFactCount, 1);
  assert.equal(trace.decisions[0]?.status, "pass");
  assert.deepEqual(trace.decisions[0]?.proof?.repository, { id: "frontend", exists: true, roles: ["consumer"] });
  assert.equal(trace.decisions[1]?.status, "fail");
  assert.equal(trace.decisions[1]?.actualValue, true);
  const empty = explain(model([]));
  assert.equal(empty.trace.selectedFactCount, 0);
  assert.deepEqual(empty.trace.decisions, []);
  assert.equal(empty.result.status, "pass");
});
