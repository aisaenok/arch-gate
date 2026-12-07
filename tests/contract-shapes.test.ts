import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeOpenApiRepository } from "../src/analyzers/openapi.js";
import { createSnapshot, diffSnapshots } from "../src/core/snapshot.js";
import { analyzeImpact } from "../src/core/impact.js";
import { evaluateRules } from "../src/core/engine.js";
import { FACT_DEFINITIONS } from "../src/core/facts.js";
import type { ArchitectureModel, ResolvedOpenApiRepository, RuleDefinition } from "../src/core/model.js";

const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
function document(type = "string") {
  return {
    openapi: "3.1.0", info: { title: "Shape audit", version: "1" },
    paths: {
      "/items": { get: { operationId: "read", responses: { "200": { $ref: "#/components/responses/Read" } } } },
      "/other": { get: { operationId: "other", responses: { "200": { description: "OK" } } } }
    },
    components: {
      responses: { Read: { description: "OK", content: { "application/json": { schema: ref("Envelope") } } } },
      schemas: {
        Envelope: { type: "object", properties: { item: ref("Item") } },
        Item: { type: "object", properties: { value: { type }, next: ref("Item") } },
        Unused: { type: "string" }
      }
    }
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-contract-shape-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository: ResolvedOpenApiRepository = {
    id: "contracts", type: "openapi", root, roles: ["contract"], openapiFile: path.join(root, "openapi.json")
  };
  return async (value: unknown) => {
    await writeFile(repository.openapiFile, JSON.stringify(value));
    const analysis = await analyzeOpenApiRepository(repository);
    const model: ArchitectureModel = {
      repositories: { contracts: repository }, relations: [], ...analysis
    };
    return { analysis, model, snapshot: createSnapshot(model, [], evaluateRules(model, [], "check")) };
  };
}

test("schema shape changes propagate through recursive schema and response references without changing old identity facts", async t => {
  const capture = await fixture(t);
  const before = await capture(document());
  const after = await capture(document("integer"));
  const diff = diffSnapshots(before.snapshot, after.snapshot);
  assert.equal(diff.status, "complete");
  assert.equal(diff.facts.added.length, 1);
  assert.equal(diff.facts.removed.length, 1);
  assert.equal(diff.facts.added[0]?.value.kind, "contract-schema-shape");
  assert.equal(diff.facts.added[0]?.value.name, "Item");
  assert.notEqual(diff.facts.added[0]?.value.shapeHash, diff.facts.removed[0]?.value.shapeHash);
  const impact = analyzeImpact(before.snapshot, after.snapshot);
  assert.equal(impact.status, "complete");
  assert.equal(impact.seeds.length, 1);
  const envelope = impact.after.find(w => w.node.kind === "schema" && w.node.name === "Envelope");
  assert.equal(envelope?.distance, 1);
  const operation = impact.after.find(w => w.node.kind === "operation" && w.node.operationKey === "GET /items");
  assert.equal(operation?.distance, 2);
  assert.equal(operation?.via?.reason.kind, "contract-schema-reference");
  assert.ok(!impact.after.some(w => w.node.kind === "operation" && w.node.operationKey === "GET /other"));
  assert.ok(!impact.after.some(w => w.node.kind === "schema" && w.node.name === "Unused"));
});

test("canonical object ordering is stable, inline operation and referenced response changes are detected", async t => {
  const capture = await fixture(t);
  const value = document();
  const before = await capture(value);
  function reverse(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(reverse);
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, val]) => [k, reverse(val)])) : v;
  }
  const reordered = await capture(reverse(value));
  assert.deepEqual(diffSnapshots(before.snapshot, reordered.snapshot).facts, { added: [], removed: [] });
  value.components.responses.Read.description = "Changed";
  const changed = await capture(value);
  const diff = diffSnapshots(before.snapshot, changed.snapshot);
  assert.equal(diff.facts.added.length, 1);
  assert.equal(diff.facts.added[0]?.value.kind, "contract-operation-shape");
  assert.equal(diff.facts.added[0]?.value.operationKey, "GET /items");
});

test("external and unsupported nested references cannot claim shape coverage, while operation identity remains available", async t => {
  const capture = await fixture(t);
  for (const target of ["./external.json", "#/components/schemas/Missing", "#/components/schemas/Item/properties/value"]) {
    const value = document();
    value.components.schemas.Envelope.properties.item.$ref = target;
    const { analysis, snapshot } = await capture(value);
    assert.equal(analysis.evidence.find(e => e.factKind === "contract-schema-shape")?.status, "partial");
    assert.equal(analysis.evidence.find(e => e.factKind === "contract-schema-reference")?.status, "partial");
    assert.equal(analysis.evidence.find(e => e.factKind === "contract-operation")?.status, "complete");
    assert.ok(analysis.facts.some(f => f.kind === "contract-schema" && f.name === "Envelope"));
    assert.ok(!analysis.facts.some(f => f.kind === "contract-schema-shape" && f.name === "Envelope"));
    assert.equal(diffSnapshots(snapshot, snapshot).status, "partial");
  }
});

test("old snapshots missing new evidence are partial and old rule fingerprints stay independent of shape", async t => {
  const capture = await fixture(t);
  const before = await capture(document());
  const after = await capture(document("number"));
  const rule: RuleDefinition = {
    id: "IDENTITY", description: "legacy operation rule", select: { fact: "contract-operation" },
    assert: [{ field: "method", equals: "POST" }]
  };
  assert.deepEqual(evaluateRules(before.model, [rule], "check"), evaluateRules(after.model, [rule], "check"));
  const legacy = { ...before.snapshot, facts: before.snapshot.facts.filter(f => !["contract-schema-shape", "contract-operation-shape", "contract-schema-reference"].includes(f.kind)),
    evidence: before.snapshot.evidence.filter(e => ["contract-operation", "contract-schema"].includes(e.factKind)) };
  assert.equal(diffSnapshots(legacy, after.snapshot).status, "partial");
});
