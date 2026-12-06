import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { IndexSchema, SymbolRole } from "@scip-code/scip";
import { loadConfig } from "../src/config/load.js";
import { buildArchitectureModel, runCheck } from "../src/engine.js";
import { generateFreshScipIndex, verifyScipFreshness } from "../src/scip/freshness.js";
import { loadScipWorkspace } from "../src/scip/input.js";

const symbol = "scip-java maven fixture 1.0.0 dev/example/Controller#status().";
const relativePath = "src/Controller.java";
const source = 'package dev.example;\n@Path("/api") public class Controller {\n @GET public String status() { return "ok"; }\n}\n';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "arch-gate-freshness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"));
  const sourceFile = path.join(root, relativePath);
  const dependency = path.join(root, "dependencies.lock");
  const configFile = path.join(root, "arch-gate.yml");
  await writeFile(sourceFile, source);
  await writeFile(dependency, "dependency=1\n");
  await writeFile(configFile, [
    "repositories:",
    "  backend:",
    "    type: java",
    "    root: .",
    "    roles: [api-provider]",
    "    sourceDirs: [src]",
    "    frameworks: [jax-rs]",
    "    scipIndex: index.scip",
    "    scipFreshness:",
    "      manifest: index.scip.manifest.json",
    "      inputs: [src, dependencies.lock]",
    "rules: []",
    ""
  ].join("\n"));
  const config = await loadConfig(configFile);
  const repository = config.repositories.backend!;
  assert.equal(repository.type, "java");
  if (repository.type !== "java") throw new Error("expected Java repository");
  const bytes = Buffer.from(toBinary(IndexSchema, create(IndexSchema, {
    documents: [{
      relativePath,
      symbols: [{ symbol, displayName: "status" }],
      occurrences: [{ range: [2, 20, 26], symbol, symbolRoles: SymbolRole.Definition }]
    }]
  })));
  const indexCommand = (code = "") => [
    process.execPath, "--input-type=module", "-e",
    `import { writeFileSync } from "node:fs"; ${code}; writeFileSync("index.scip", Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64"));`
  ];
  const generate = (code = "") => generateFreshScipIndex(repository, indexCommand(code));
  return { root, config, repository, sourceFile, dependency, bytes, generate, indexCommand };
}

test("fresh manifest loads exact index; stale source excludes federation ownership", async (t) => {
  const { config, repository, sourceFile, generate } = await fixture(t);
  await generate();
  const valid = await verifyScipFreshness(repository);
  assert.equal(valid.status, "valid");
  const workspace = await loadScipWorkspace([repository]);
  assert.equal(workspace.resolveDefinition(symbol).status, "found");
  assert.equal((await runCheck(config)).status, "pass");

  await writeFile(sourceFile, source.replace('"ok"', '"no"'));
  const invalid = await verifyScipFreshness(repository);
  assert.equal(invalid.status, "invalid");
  if (invalid.status === "invalid") assert.match(invalid.message, /changed src\/Controller.java/);
  const stale = await loadScipWorkspace([repository]);
  assert.equal(stale.getIndex(repository.id), undefined);
  assert.equal(stale.resolveDefinition(symbol).status, "missing");
  const model = await buildArchitectureModel(config);
  assert.equal(model.facts[0]?.operationKey, "GET /api");
  assert.equal(model.evidence[0]?.status, "partial");

  const result = await runCheck(config);
  assert.equal(result.status, "partial");
  assert.ok(result.gaps.some((gap) => gap.rule === "SCIP_FRESHNESS" && gap.repositoryId === "backend"));
});

test("freshness detects dependency changes and additions and deletions under input roots", async (t) => {
  const { root, repository, dependency, generate } = await fixture(t);
  await generate();
  await writeFile(dependency, "dependency=2\n");
  let result = await verifyScipFreshness(repository);
  assert.equal(result.status, "invalid");
  if (result.status === "invalid") assert.match(result.message, /changed dependencies.lock/);

  await writeFile(dependency, "dependency=1\n");
  const added = path.join(root, "src/Added.java");
  await writeFile(added, "class Added {}\n");
  result = await verifyScipFreshness(repository);
  assert.equal(result.status, "invalid");
  if (result.status === "invalid") assert.match(result.message, /added src\/Added.java/);
  await generate();
  await rm(added);
  result = await verifyScipFreshness(repository);
  assert.equal(result.status, "invalid");
  if (result.status === "invalid") assert.match(result.message, /removed src\/Added.java/);
});

test("index tampering and missing or malformed manifest cannot pass", async (t) => {
  const { config, repository, bytes, generate } = await fixture(t);
  await generate();
  await writeFile(repository.scipIndexFile!, Buffer.concat([bytes, Buffer.from([0])]));
  let result = await verifyScipFreshness(repository);
  assert.equal(result.status, "invalid");
  if (result.status === "invalid") assert.match(result.message, /index digest changed/);
  await writeFile(repository.scipIndexFile!, bytes);
  await writeFile(repository.scipFreshness!.manifestFile, "{}");
  assert.equal((await runCheck(config)).status, "partial");
  await rm(repository.scipFreshness!.manifestFile);
  assert.equal((await runCheck(config)).status, "partial");
});

test("indexer cannot publish manifest after input mutation or unsuccessful regeneration", async (t) => {
  const { repository, generate } = await fixture(t);
  await generate();
  await assert.rejects(() => generate('writeFileSync("dependencies.lock", "dependency=2")'), /inputs changed/);
  assert.equal((await verifyScipFreshness(repository)).status, "invalid");
  await generate();
  await assert.rejects(() => generateFreshScipIndex(repository, [process.execPath, "-e", "process.exit(1)"]), /indexer failed/);
  assert.equal((await verifyScipFreshness(repository)).status, "invalid");
  await generate();
  await assert.rejects(() => generateFreshScipIndex(repository, [process.execPath, "-e", ""]), /ENOENT/);
  assert.equal((await verifyScipFreshness(repository)).status, "invalid");
});

test("declared freshness inputs must cover all indexed documents", async (t) => {
  const { repository, dependency, generate } = await fixture(t);
  repository.scipFreshness!.inputPaths = [dependency];
  await assert.rejects(() => generate(), /outside declared freshness inputs/);
  assert.equal((await verifyScipFreshness(repository)).status, "invalid");
});

test("output overlap is rejected before deleting a previous index", async (t) => {
  const { repository, root, generate, bytes } = await fixture(t);
  await generate();
  repository.scipFreshness!.inputPaths = [root];
  await assert.rejects(() => generate(), /overlaps an index or manifest output/);
  assert.deepEqual(await readFile(repository.scipIndexFile!), bytes);
});
