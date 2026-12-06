import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import {
  create,
  toBinary
} from "@bufbuild/protobuf";
import {
  IndexSchema,
  SymbolRole
} from "@scip-code/scip";
import { analyzeJavaRepository } from "../src/analyzers/java.js";
import { analyzeOpenApiRepository } from "../src/analyzers/openapi.js";
import { evaluateRules } from "../src/core/engine.js";
import {
  parseScipIndex
} from "../src/scip/index.js";
import {
  ScipWorkspace
} from "../src/scip/workspace.js";
import type {
  ArchitectureModel,
  ResolvedJavaRepository,
  ResolvedOpenApiRepository,
  RuleDefinition
} from "../src/core/model.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../");

function javaRepository(fixture: string): ResolvedJavaRepository {
  const repositoryRoot = path.join(root, `fixtures/${fixture}`);
  return {
    id: "backend",
    type: "java",
    root: repositoryRoot,
    roles: ["api-provider"],
    sourceDirs: [path.join(repositoryRoot, "src/main/java")],
    frameworks: ["jax-rs"]
  };
}

const contractRoot = path.join(root, "fixtures/api-contracts");
const contractRepository: ResolvedOpenApiRepository = {
  id: "contracts",
  type: "openapi",
  root: contractRoot,
  roles: ["api-contract"],
  openapiFile: path.join(contractRoot, "openapi.json")
};

const rule: RuleDefinition = {
  id: "BACKEND001",
  description: "backend endpoint exists in contract",
  scope: "check",
  select: {
    fact: "backend-endpoint",
    repositoryRoles: [
      { field: "repositoryId", role: "api-provider" }
    ]
  },
  assert: [
    {
      field: "operationKey",
      memberOf: {
        fact: "contract-operation",
        field: "operationKey",
        repositoryRoles: [
          { field: "repositoryId", role: "api-contract" }
        ]
      }
    }
  ],
  sourceField: "source",
  targetField: "operationKey"
};

test("extracts JAX-RS class + method path into normalized endpoint fact", async () => {
  const analysis = await analyzeJavaRepository(
    javaRepository("bh-jaxrs")
  );

  assert.equal(analysis.evidence[0]?.status, "complete");
  assert.equal(analysis.facts.length, 1);
  assert.equal(
    analysis.facts[0]?.operationKey,
    "GET /applications/{}"
  );
});

test("backend endpoint declared in OpenAPI passes", async () => {
  const java = await analyzeJavaRepository(
    javaRepository("bh-jaxrs")
  );
  const contract = await analyzeOpenApiRepository(
    contractRepository
  );

  const model: ArchitectureModel = {
    relations: [],
    repositories: {
      backend: javaRepository("bh-jaxrs"),
      contracts: contractRepository
    },
    facts: [...java.facts, ...contract.facts],
    evidence: [...java.evidence, ...contract.evidence]
  };

  const result = evaluateRules(model, [rule], "check");
  assert.equal(result.status, "pass");
});

test("backend endpoint absent from OpenAPI fails", async () => {
  const java = await analyzeJavaRepository(
    javaRepository("bh-jaxrs-invalid")
  );
  const contract = await analyzeOpenApiRepository(
    contractRepository
  );

  const model: ArchitectureModel = {
    relations: [],
    repositories: {
      backend: javaRepository("bh-jaxrs-invalid"),
      contracts: contractRepository
    },
    facts: [...java.facts, ...contract.facts],
    evidence: [...java.evidence, ...contract.evidence]
  };

  const result = evaluateRules(model, [rule], "check");
  assert.equal(result.status, "fail");
  assert.equal(result.violations[0]?.target, "GET /admin");
});


test("annotated JAX-RS interface without SCIP produces partial evidence", async () => {
  const analysis = await analyzeJavaRepository(
    javaRepository("bh-jaxrs-interface-only")
  );

  assert.equal(analysis.evidence[0]?.status, "partial");
  assert.match(
    analysis.evidence[0]?.message ?? "",
    /SCIP index is required/
  );
  assert.equal(analysis.facts.length, 0);
});

test("interface implementation is not guessed without SCIP", async () => {
  const analysis = await analyzeJavaRepository(
    javaRepository("bh-jaxrs-inherited")
  );

  assert.equal(analysis.evidence[0]?.status, "partial");
  assert.match(
    analysis.evidence[0]?.message ?? "",
    /SCIP index is required/
  );
  assert.equal(analysis.facts.length, 0);
});


test("interface overload analysis without SCIP remains partial", async () => {
  const analysis = await analyzeJavaRepository(
    javaRepository("bh-jaxrs-inherited-wrong-overload")
  );

  assert.equal(analysis.evidence[0]?.status, "partial");
  assert.equal(analysis.facts.length, 0);
});


test("missing configured Java sourceDir makes endpoint evidence partial", async () => {
  const repository = javaRepository("bh-jaxrs");
  repository.sourceDirs.push(
    path.join(repository.root, "target/generated-sources/missing")
  );

  const analysis = await analyzeJavaRepository(repository);

  assert.equal(analysis.facts.length, 1);
  assert.equal(analysis.evidence[0]?.status, "partial");
  assert.match(
    analysis.evidence[0]?.message ?? "",
    /configured Java sourceDir is unavailable/
  );
});


test("JAX-RS metadata is inherited from an interface in another SCIP repository", async (t) => {
  const parent = await mkdtemp(
    path.join(
      os.tmpdir(),
      "arch-gate-java-scip-federation-"
    )
  );

  t.after(async () => {
    await rm(parent, {
      recursive: true,
      force: true
    });
  });

  const apiRoot = path.join(parent, "api");
  const backendRoot = path.join(parent, "backend");
  const apiSource = path.join(
    apiRoot,
    "src/main/java/dev/example"
  );
  const backendSource = path.join(
    backendRoot,
    "src/main/java/dev/example"
  );

  await Promise.all([
    mkdir(apiSource, { recursive: true }),
    mkdir(backendSource, { recursive: true })
  ]);

  const interfaceSource = [
    "package dev.example;",
    "",
    "import jakarta.ws.rs.GET;",
    "import jakarta.ws.rs.Path;",
    "",
    '@Path("/applications")',
    "public interface ApplicationApi {",
    '  @GET @Path("/{id}")',
    "  String get();",
    "}",
    ""
  ].join("\n");

  const implementationSource = [
    "package dev.example;",
    "",
    "public class ApplicationController implements ApplicationApi {",
    "  public String get() {",
    '    return "ok";',
    "  }",
    "}",
    ""
  ].join("\n");

  const apiFile =
    "src/main/java/dev/example/ApplicationApi.java";
  const backendFile =
    "src/main/java/dev/example/ApplicationController.java";

  await Promise.all([
    writeFile(
      path.join(apiRoot, apiFile),
      interfaceSource,
      "utf8"
    ),
    writeFile(
      path.join(backendRoot, backendFile),
      implementationSource,
      "utf8"
    )
  ]);

  const interfaceSymbol =
    "scip-java maven api 1.0.0 dev/example/ApplicationApi#get().";
  const implementationSymbol =
    "scip-java maven backend 1.0.0 dev/example/ApplicationController#get().";

  const apiIndex = parseScipIndex(
    toBinary(
      IndexSchema,
      create(IndexSchema, {
        documents: [
          {
            relativePath: apiFile,
            symbols: [
              {
                symbol: interfaceSymbol,
                displayName: "get"
              }
            ],
            occurrences: [
              {
                range: [8, 9, 12],
                symbol: interfaceSymbol,
                symbolRoles: SymbolRole.Definition
              }
            ]
          }
        ]
      })
    )
  );

  const backendIndex = parseScipIndex(
    toBinary(
      IndexSchema,
      create(IndexSchema, {
        documents: [
          {
            relativePath: backendFile,
            symbols: [
              {
                symbol: implementationSymbol,
                displayName: "get",
                relationships: [
                  {
                    symbol: interfaceSymbol,
                    isImplementation: true
                  }
                ]
              }
            ],
            occurrences: [
              {
                range: [3, 16, 19],
                symbol: implementationSymbol,
                symbolRoles: SymbolRole.Definition
              }
            ]
          }
        ]
      })
    )
  );

  const workspace = new ScipWorkspace([
    {
      repositoryId: "api",
      repositoryRoot: apiRoot,
      index: apiIndex
    },
    {
      repositoryId: "backend",
      repositoryRoot: backendRoot,
      index: backendIndex
    }
  ]);

  const repository: ResolvedJavaRepository = {
    id: "backend",
    type: "java",
    root: backendRoot,
    roles: ["api-provider"],
    sourceDirs: [
      path.join(backendRoot, "src/main/java")
    ],
    frameworks: ["jax-rs"]
  };

  const analysis = await analyzeJavaRepository(
    repository,
    {
      scipIndex: backendIndex,
      scipWorkspace: workspace
    }
  );

  assert.equal(
    analysis.evidence[0]?.status,
    "complete"
  );
  assert.equal(analysis.facts.length, 1);
  assert.equal(
    analysis.facts[0]?.repositoryId,
    "backend"
  );
  assert.equal(
    analysis.facts[0]?.sourceFile,
    backendFile
  );
  assert.equal(
    analysis.facts[0]?.className,
    "ApplicationController"
  );
  assert.equal(
    analysis.facts[0]?.methodName,
    "get"
  );
  assert.equal(
    analysis.facts[0]?.operationKey,
    "GET /applications/{}"
  );
});


test("SCIP interface chains preserve endpoint evidence and reject unresolved branches", async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "arch-gate-java-chain-"));
  t.after(() => rm(parent, { recursive: true, force: true }));

  const base = "scip-java maven base 1.0.0 dev/example/GeneratedApi#get().";
  const middle = "scip-java maven middle 1.0.0 dev/example/ApplicationApi#get().";
  const concrete = "scip-java maven backend 1.0.0 dev/example/Controller#get().";
  const other = "scip-java maven other 1.0.0 dev/example/OtherApi#get().";

  async function entry(
    id: string, name: string, symbol: string, source: string,
    targets: string[]
  ) {
    const repositoryRoot = path.join(parent, id);
    const relativePath = `src/main/java/dev/example/${name}.java`;
    const filename = path.join(repositoryRoot, relativePath);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, source);
    const line = source.split("\n").findIndex((line) => line.includes("String get("));
    assert.ok(line >= 0);
    const index = parseScipIndex(toBinary(IndexSchema, create(IndexSchema, {
      documents: [{
        relativePath,
        symbols: [{
          symbol, displayName: "get",
          relationships: targets.map((target) => ({ symbol: target, isImplementation: true }))
        }],
        occurrences: [{ range: [line, 0, 3], symbol, symbolRoles: SymbolRole.Definition }]
      }]
    })));
    return { repositoryId: id, repositoryRoot, index };
  }

  const baseEntry = await entry("base", "GeneratedApi", base,
    'package dev.example;\n@Path("/applications")\npublic interface GeneratedApi {\n @GET @Path("/{id}")\n String get();\n}\n', []);
  const middleEntry = await entry("middle", "ApplicationApi", middle,
    "package dev.example;\npublic interface ApplicationApi extends GeneratedApi {\n @Override\n String get();\n}\n", [base]);
  const backendEntry = await entry("backend", "Controller", concrete,
    'package dev.example;\npublic class Controller implements ApplicationApi {\n public String get() { return "ok"; }\n}\n', [middle]);
  const otherEntry = await entry("other", "OtherApi", other,
    'package dev.example;\n@Path("/other")\npublic interface OtherApi {\n @GET\n String get();\n}\n', []);
  const repository: ResolvedJavaRepository = {
    id: "backend", type: "java", root: backendEntry.repositoryRoot,
    roles: ["api-provider"], frameworks: ["jax-rs"],
    sourceDirs: [path.join(backendEntry.repositoryRoot, "src/main/java")]
  };

  async function analyze(entries: typeof baseEntry[], backend = backendEntry) {
    return analyzeJavaRepository(repository, {
      scipIndex: backend.index,
      scipWorkspace: new ScipWorkspace([...entries, backend])
    });
  }

  const good = await analyze([baseEntry, middleEntry]);
  assert.equal(good.evidence[0]?.status, "complete");
  assert.equal(good.facts.length, 1);
  assert.equal(good.facts[0]?.operationKey, "GET /applications/{}");
  assert.equal(good.facts[0]?.repositoryId, "backend");
  assert.equal(good.facts[0]?.className, "Controller");

  const missing = await analyze([middleEntry]);
  assert.equal(missing.evidence[0]?.status, "partial");
  assert.match(missing.evidence[0]?.message ?? "", /no workspace definition/);
  assert.equal(missing.facts.length, 0);

  const ambiguous = await analyze([baseEntry, { ...baseEntry, repositoryId: "copy" }, middleEntry]);
  assert.equal(ambiguous.evidence[0]?.status, "partial");
  assert.match(ambiguous.evidence[0]?.message ?? "", /multiple workspace repositories/);
  assert.equal(ambiguous.facts.length, 0);

  const source = 'package dev.example;\npublic class Controller implements ApplicationApi {\n public String get() { return "ok"; }\n}\n';
  const redundant = await entry("backend", "Controller", concrete, source, [middle, base]);
  const duplicate = await analyze([baseEntry, middleEntry], redundant);
  assert.equal(duplicate.evidence[0]?.status, "complete");
  assert.equal(duplicate.facts.length, 1);

  const conflicting = await entry("backend", "Controller", concrete, source, [middle, other]);
  const conflict = await analyze([baseEntry, middleEntry, otherEntry], conflicting);
  assert.equal(conflict.evidence[0]?.status, "partial");
  assert.match(conflict.evidence[0]?.message ?? "", /Conflicting inherited JAX-RS metadata/);
  assert.equal(conflict.facts.length, 0);

  const cycleMiddle = await entry("middle", "ApplicationApi", middle,
    "package dev.example;\npublic interface ApplicationApi {\n String get();\n}\n", [middle]);
  const cycle = await analyze([cycleMiddle]);
  assert.equal(cycle.evidence[0]?.status, "partial");
  assert.match(cycle.evidence[0]?.message ?? "", /Cyclic SCIP interface relationship/);
  assert.equal(cycle.facts.length, 0);

  const ordinary = await entry("middle", "ApplicationApi", middle,
    "package dev.example;\npublic interface ApplicationApi {\n String get();\n}\n", []);
  const nonEndpoint = await analyze([ordinary]);
  assert.equal(nonEndpoint.evidence[0]?.status, "complete");
  assert.equal(nonEndpoint.facts.length, 0);
});
