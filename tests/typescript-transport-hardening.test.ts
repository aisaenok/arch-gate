import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeTypeScriptRepository } from "../src/analyzers/typescript.js";
import { loadScipIndex } from "../src/scip/index.js";
import { writeSyntheticTypeScriptScipIndex } from "./helpers/typescript-scip.js";
import type { ResolvedTypeScriptRepository } from "../src/core/model.js";

async function analyze(t: TestContext, code: string) {
  const root = await mkdtemp(path.join(tmpdir(), "arch-gate-transport-hardening-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "src");
  await mkdir(sourceDir);
  await writeFile(path.join(sourceDir, "probe.ts"), code);
  const repository: ResolvedTypeScriptRepository = {
    id: "frontend", type: "typescript", root, roles: ["consumer"], sourceDir,
    generatedRuntimeDirs: [], allowDirectHttpDirs: [], allowManualContractTypeDirs: [], httpModules: ["axios"]
  };
  const indexFile = await writeSyntheticTypeScriptScipIndex(root);
  t.after(() => rm(path.dirname(indexFile), { recursive: true, force: true }));
  return analyzeTypeScriptRepository(repository, { scipIndex: await loadScipIndex(indexFile) });
}

test("computed callable access cannot prove absence of transport", async t => {
  const result = await analyze(t, 'const transport = "fetch" as const;\nexport const send = () => globalThis[transport]("/audit");\n');
  assert.equal(result.facts.filter(fact => fact.kind === "http-call").length, 0);
  for (const kind of ["http-call", "http-reach"]) {
    const evidence = result.evidence.find(item => item.factKind === kind);
    assert.equal(evidence?.status, "partial");
    assert.match(evidence?.message ?? "", /unresolved computed callable access/);
  }
});

test("explicit unknown methods are not replaced with GET; absent and literal methods remain known", async t => {
  const result = await analyze(t, `
import axios from "axios";
export function send(method: "GET" | "POST", options: RequestInit, key: string) {
  fetch("/default");
  fetch("/empty", {});
  fetch("/literal", { method: "POST" });
  fetch("/shorthand", { method });
  fetch("/dynamic", { method: method });
  fetch("/options", options);
  fetch("/spread-after", { method: "POST", ...options });
  fetch("/spread-before", { ...options, method: "PATCH" });
  fetch("/computed", { [key]: "POST" });
  fetch("/computed-literal", { ["method"]: "DELETE" });
  fetch("/duplicate", { method: "POST", method: "PUT" });
  axios({ url: "/axios-default" });
  axios({ url: "/axios-dynamic", method });
  axios({ url: "/axios-spread", method: "POST", ...options });
  axios({ ...options, url: "/axios-known", method: "POST" });
  axios["get"]("/axios-bracket");
}
`);
  const calls = result.facts.filter(fact => fact.kind === "http-call");
  const byPath = new Map(calls.map(fact => [fact.path, fact]));
  for (const [url, method] of Object.entries({
    "/default": "GET", "/empty": "GET", "/literal": "POST",
    "/spread-before": "PATCH", "/computed-literal": "DELETE", "/duplicate": "PUT",
    "/axios-default": "GET", "/axios-known": "POST", "/axios-bracket": "GET"
  })) {
    assert.equal(byPath.get(url)?.operationKeyKnown, true, url);
    assert.equal(byPath.get(url)?.operationKey, method + " " + url, url);
  }
  for (const url of ["/shorthand", "/dynamic", "/options", "/spread-after", "/computed", "/axios-dynamic"]) {
    assert.equal(byPath.get(url)?.operationKeyKnown, false, url);
    assert.equal(byPath.get(url)?.method, "", url);
    assert.equal(byPath.get(url)?.operationKey, "", url);
  }
  assert.ok(calls.some(fact => fact.transport === "axios" && fact.path === "" && fact.method === "" && fact.operationKeyKnown === false));
  assert.equal(calls.length, 16);
});

test("ordinary statically identified calls do not become partial", async t => {
  const result = await analyze(t, 'const safe = { send: () => 1 };\nexport const run = () => safe.send();\n');
  assert.equal(result.facts.filter(fact => fact.kind === "http-call").length, 0);
  assert.equal(result.evidence.find(item => item.factKind === "http-call")?.status, "complete");
});

test("dynamic member on a known transport cannot silently become non-transport", async t => {
  const result = await analyze(t, 'import axios from "axios";\nexport const send = (method: "get" | "post") => axios[method]("/audit");\n');
  assert.equal(result.evidence.find(item => item.factKind === "http-call")?.status, "partial");
  assert.equal(result.evidence.find(item => item.factKind === "http-reach")?.status, "partial");
});
