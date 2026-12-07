import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeOpenApiRepository } from "../src/analyzers/openapi.js";
import { analyzeJavaRepository } from "../src/analyzers/java.js";
import { evaluateRules } from "../src/core/engine.js";
import type { ResolvedOpenApiRepository, ResolvedJavaRepository } from "../src/core/model.js";

const operation = { operationId: "read", responses: { "200": { description: "OK" } } };
const document = { openapi: "3.1.0", info: { title: "Test", version: "1" } };
async function openapi(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-openapi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository: ResolvedOpenApiRepository = {
    id: "contract", type: "openapi", root, roles: ["contract"], openapiFile: path.join(root, "openapi.json")
  };
  return async (value: unknown) => {
    await writeFile(repository.openapiFile, JSON.stringify(value));
    return analyzeOpenApiRepository(repository);
  };
}
test("reject malformed OpenAPI inputs instead of establishing complete empty evidence", async t => {
  const analyze = await openapi(t);
  for (const bad of [
    {}, null, { ...document, openapi: "2.0", paths: {} },
    { ...document, info: {}, paths: {} },
    { ...document, openapi: "3.0.3", components: {} },
    { ...document, paths: [] },
    { ...document, paths: { invalid: {} } },
    { ...document, paths: { "/test": { geet: operation } } },
    { ...document, paths: { "/test": { get: null } } },
    { ...document, paths: { "/test": { get: { operationId: "read" } } } },
    { ...document, paths: { "/test": { get: { ...operation, operationId: false } } } },
    { ...document, paths: { "/test": { get: operation }, "/other": { get: operation } } },
    { ...document, paths: { "/test": {} }, components: { schemas: [] } }
  ]) await assert.rejects(() => analyze(bad), /OpenAPI/);
  const empty = await analyze({ ...document, paths: {} });
  assert.equal(empty.facts.length, 0);
  assert.ok(empty.evidence.every(item => item.status === "complete"));
});
test("local path item reference uses the consumer route and decodes JSON Pointer escapes", async t => {
  const analyze = await openapi(t);
  const result = await analyze({
    ...document, paths: { "/items/{id}": { $ref: "#/components/pathItems/A~1B~0C" } },
    components: { pathItems: { "A/B~C": { get: operation } }, schemas: { Request: { type: "object" } } }
  });
  const fact = result.facts.find(item => item.kind === "contract-operation");
  assert.equal(fact?.operationKey, "GET /items/{}");
  assert.equal(fact?.operationId, "read");
  assert.ok(result.evidence.every(item => item.status === "complete"));
});
test("unresolved, external, cyclic and ambiguous path references yield partial while known facts survive", async t => {
  const analyze = await openapi(t);
  for (const item of [
    { $ref: "./other.json" }, { $ref: "https://example.invalid/paths.json" },
    { $ref: "#/components/pathItems/missing" }, { $ref: "#/paths/~1unknown" },
    { $ref: "#/paths/~1known", post: operation }
  ]) {
    const result = await analyze({ ...document, paths: { "/known": { get: operation }, "/unknown": item } });
    assert.equal(result.facts.filter(fact => fact.kind === "contract-operation").length, 1);
    assert.equal(result.evidence.find(e => e.factKind === "contract-operation")?.status, "partial");
    assert.equal(result.evidence.find(e => e.factKind === "contract-schema")?.status, "complete");
  }
});
async function java(t: TestContext, source: string) {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-java-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository: ResolvedJavaRepository = {
    id: "backend", type: "java", root, roles: ["provider"], sourceDirs: [root], frameworks: ["jax-rs"]
  };
  await writeFile(path.join(root, "Controller.java"), source);
  const analysis = await analyzeJavaRepository(repository);
  const result = evaluateRules({ repositories: { backend: repository }, relations: [], ...analysis }, [{
    id: "PATH", description: "all routes must be known", select: { fact: "backend-endpoint" },
    assert: [{ field: "repositoryId", repositoryExists: true }]
  }], "check");
  return { analysis, result };
}
test("constant and concatenated JAX-RS paths are not guessed", async t => {
  for (const annotation of ["Controller.BASE", '"/prefix" + Controller.BASE', 'Controller.BASE + "/suffix"']) {
    const { analysis, result } = await java(t, `
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
@Path(${annotation})
public class Controller {
  static final String BASE = "/actual";
  @GET public String get() { return "ok"; }
}
`);
    assert.equal(analysis.facts.length, 0);
    assert.equal(result.status, "partial");
    assert.match(analysis.evidence[0]?.message ?? "", /unresolved class @Path expression/);
  }
});
test("unknown method path does not discard independent valid endpoint", async t => {
  const { analysis, result } = await java(t, `
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
@jakarta.ws.rs.Path(value = "/api")
public class Controller {
  static final String BASE = "/actual";
  @GET @Path(BASE) public String unknown() { return "ok"; }
  @GET @Path("/known") public String known() { return "ok"; }
  @GET public String base() { return "ok"; }
}
`);
  assert.equal(result.status, "partial");
  assert.match(analysis.evidence[0]?.message ?? "", /unresolved method @Path expression/);
  assert.deepEqual(analysis.facts.map(fact => fact.operationKey).sort(), ["GET /api", "GET /api/known"]);
});
