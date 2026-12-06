import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  create,
  toBinary
} from "@bufbuild/protobuf";
import {
  IndexSchema
} from "@scip-code/scip";
import {
  analyzeTypeScriptRepository
} from "../src/analyzers/typescript.js";
import type {
  Fact,
  ResolvedTypeScriptRepository
} from "../src/core/model.js";
import {
  parseScipIndex,
  type ScipIndex
} from "../src/scip/index.js";
import {
  ScipWorkspace
} from "../src/scip/workspace.js";

interface Fixture {
  repository: ResolvedTypeScriptRepository;
  scip: ScipIndex;
  emptyScip: ScipIndex;
}

async function fixture(
  t: test.TestContext
): Promise<Fixture> {
  const root = await mkdtemp(
    path.join(
      os.tmpdir(),
      "arch-gate-ts-scip-module-"
    )
  );

  t.after(async () => {
    await rm(root, {
      recursive: true,
      force: true
    });
  });

  const sourceDir = path.join(root, "src");
  await mkdir(sourceDir, { recursive: true });

  await Promise.all([
    writeFile(
      path.join(sourceDir, "usage.ts"),
      `import { get } from "./barrel.js";

export const load = () => get("/api/applications");
`,
      "utf8"
    ),
    writeFile(
      path.join(sourceDir, "barrel.ts"),
      `export { get } from "./http.js";
`,
      "utf8"
    ),
    writeFile(
      path.join(sourceDir, "http.ts"),
      `export const get = (url: string) => url;
`,
      "utf8"
    )
  ]);

  const barrelModule =
    "scip-typescript npm fixture 1.0.0 src/\`barrel.ts\`/";
  const httpGet =
    "scip-typescript npm fixture 1.0.0 src/\`http.ts\`/get.";

  const index = create(IndexSchema, {
    documents: [
      {
        relativePath: "src/usage.ts",
        occurrences: [
          {
            range: [0, 9, 12],
            symbol: httpGet
          },
          {
            range: [0, 20, 33],
            symbol: barrelModule
          },
          { range: [2, 26, 29], symbol: httpGet }
        ]
      },
      {
        relativePath: "src/barrel.ts",
        symbols: [
          {
            symbol: barrelModule,
            displayName: "barrel"
          }
        ]
      },
      {
        relativePath: "src/http.ts",
        symbols: [
          {
            symbol: httpGet,
            displayName: "get"
          }
        ]
      }
    ]
  });

  const emptyIndex = create(IndexSchema, {
    documents: [
      {
        relativePath: "src/usage.ts"
      },
      {
        relativePath: "src/barrel.ts",
        symbols: [
          {
            symbol: barrelModule,
            displayName: "barrel"
          }
        ]
      }
    ]
  });

  return {
    repository: {
      id: "frontend",
      type: "typescript",
      root,
      roles: ["api-consumer"],
      sourceDir,
      generatedRuntimeDirs: [],
      allowDirectHttpDirs: [],
      allowManualContractTypeDirs: [],
      httpModules: ["axios"]
    },
    scip: parseScipIndex(
      toBinary(IndexSchema, index)
    ),
    emptyScip: parseScipIndex(
      toBinary(IndexSchema, emptyIndex)
    )
  };
}

function moduleDependencies(
  facts: Fact[]
): Fact[] {
  return facts.filter(
    (fact) => fact.kind === "module-dependency"
  );
}

test("SCIP module specifier preserves the imported barrel as module dependency target", async (t) => {
  const current = await fixture(t);

  const analysis = await analyzeTypeScriptRepository(
    current.repository,
    {
      scipIndex: current.scip
    }
  );

  const usageDependency = moduleDependencies(
    analysis.facts
  ).find(
    (fact) =>
      fact.sourceFile === "src/usage.ts" &&
      fact.specifier === "./barrel.js"
  );

  assert.ok(usageDependency);
  assert.equal(
    usageDependency.targetFile,
    "src/barrel.ts"
  );
  assert.equal(
    usageDependency.resolved,
    true
  );
  assert.equal(
    usageDependency.internal,
    true
  );

  const evidence = analysis.evidence.find(
    (item) =>
      item.factKind === "module-dependency"
  );
  assert.equal(evidence?.status, "complete");
});

test("configured SCIP is authoritative for TypeScript module resolution", async (t) => {
  const current = await fixture(t);

  const analysis = await analyzeTypeScriptRepository(
    current.repository,
    {
      scipIndex: current.emptyScip
    }
  );

  const usageDependency = moduleDependencies(
    analysis.facts
  ).find(
    (fact) =>
      fact.sourceFile === "src/usage.ts" &&
      fact.specifier === "./barrel.js"
  );

  assert.ok(usageDependency);
  assert.equal(
    usageDependency.targetFile,
    ""
  );
  assert.equal(
    usageDependency.resolved,
    false
  );

  const evidence = analysis.evidence.find(
    (item) =>
      item.factKind === "module-dependency"
  );
  assert.equal(evidence?.status, "partial");
});

test("relative imports without SCIP produce partial module evidence instead of compiler fallback", async (t) => {
  const current = await fixture(t);

  const analysis = await analyzeTypeScriptRepository(
    current.repository
  );

  const usageDependency = moduleDependencies(
    analysis.facts
  ).find(
    (fact) =>
      fact.sourceFile === "src/usage.ts" &&
      fact.specifier === "./barrel.js"
  );

  assert.ok(usageDependency);
  assert.equal(
    usageDependency.targetFile,
    ""
  );
  assert.equal(
    usageDependency.resolved,
    false
  );

  const moduleEvidence = analysis.evidence.find(
    (item) =>
      item.factKind === "module-dependency"
  );
  assert.equal(
    moduleEvidence?.status,
    "partial"
  );
  assert.match(
    moduleEvidence?.message ?? "",
    /lack SCIP module resolution/
  );

  const reachEvidence = analysis.evidence.find(
    (item) =>
      item.factKind === "http-reach"
  );
  assert.equal(
    reachEvidence?.status,
    "partial"
  );
});


test("SCIP transport identity survives a local re-export", async (t) => {
  const root = await mkdtemp(
    path.join(
      os.tmpdir(),
      "arch-gate-ts-scip-transport-"
    )
  );

  t.after(async () => {
    await rm(root, {
      recursive: true,
      force: true
    });
  });

  const sourceDir = path.join(root, "src");
  await mkdir(sourceDir, { recursive: true });

  const usageSource = [
    'import { http } from "./barrel.js";',
    "",
    'export const load = () => http.get("/api/admin");',
    ""
  ].join("\n");

  await Promise.all([
    writeFile(
      path.join(sourceDir, "barrel.ts"),
      'export { default as http } from "axios";\n',
      "utf8"
    ),
    writeFile(
      path.join(sourceDir, "usage.ts"),
      usageSource,
      "utf8"
    )
  ]);

  const axiosDefault =
    "scip-typescript npm axios 1.7.9 `index.d.ts`/axios.";
  const barrelModule =
    "scip-typescript npm fixture 1.0.0 src/`barrel.ts`/";

  const usageLines = usageSource.split("\n");
  const importSpecifier =
    '"./barrel.js"';
  const moduleStart =
    usageLines[0]!.indexOf(importSpecifier);
  const httpStart =
    usageLines[2]!.indexOf("http");

  const index = create(IndexSchema, {
    documents: [
      {
        relativePath: "src/usage.ts",
        occurrences: [
          {
            range: [
              0,
              moduleStart,
              moduleStart +
                importSpecifier.length
            ],
            symbol: barrelModule
          },
          {
            range: [
              2,
              httpStart,
              httpStart + 4
            ],
            symbol: axiosDefault
          }
        ]
      },
      {
        relativePath: "src/barrel.ts",
        symbols: [
          {
            symbol: barrelModule,
            displayName: "barrel"
          }
        ]
      }
    ]
  });

  const analysis = await analyzeTypeScriptRepository(
    {
      id: "frontend",
      type: "typescript",
      root,
      roles: ["api-consumer"],
      sourceDir,
      generatedRuntimeDirs: [],
      allowDirectHttpDirs: [],
      allowManualContractTypeDirs: [],
      httpModules: ["axios"]
    },
    {
      scipIndex: parseScipIndex(
        toBinary(IndexSchema, index)
      )
    }
  );

  const calls = analysis.facts.filter(
    (fact) => fact.kind === "http-call"
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.transport, "axios");
  assert.equal(calls[0]?.method, "GET");
  assert.equal(
    calls[0]?.operationKey,
    "GET /api/admin"
  );
});


test("SCIP resolves local type alias provenance to generated request type", async (t) => {
  const root = await mkdtemp(
    path.join(
      os.tmpdir(),
      "arch-gate-ts-scip-type-provenance-"
    )
  );

  t.after(async () => {
    await rm(root, {
      recursive: true,
      force: true
    });
  });

  const sourceDir = path.join(root, "src");
  const generatedDir = path.join(
    sourceDir,
    "generated"
  );
  await mkdir(generatedDir, {
    recursive: true
  });

  const featureSource = [
    'import type { CreateRequest } from "./generated/models.js";',
    'import { create } from "./generated/runtime.js";',
    "",
    "type Alias = CreateRequest;",
    "",
    "export function run() {",
    '  const request: Alias = { name: "test" };',
    "  return create(request);",
    "}",
    ""
  ].join("\n");

  const modelsSource = [
    "export interface CreateRequest {",
    "  name: string;",
    "}",
    ""
  ].join("\n");

  const runtimeSource = [
    'import type { CreateRequest } from "./models.js";',
    "",
    "export function create(",
    "  request: CreateRequest",
    "): Promise<void> {",
    "  void request;",
    "  return Promise.resolve();",
    "}",
    ""
  ].join("\n");

  await Promise.all([
    writeFile(
      path.join(sourceDir, "feature.ts"),
      featureSource,
      "utf8"
    ),
    writeFile(
      path.join(generatedDir, "models.ts"),
      modelsSource,
      "utf8"
    ),
    writeFile(
      path.join(generatedDir, "runtime.ts"),
      runtimeSource,
      "utf8"
    ),
    writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true
        },
        include: ["src"]
      }),
      "utf8"
    )
  ]);

  const aliasSymbol =
    "scip-typescript npm fixture 1.0.0 src/`feature.ts`/Alias#";
  const requestSymbol =
    "scip-typescript npm fixture 1.0.0 src/generated/`models.ts`/CreateRequest#";
  const modelsModule =
    "scip-typescript npm fixture 1.0.0 src/generated/`models.ts`/";
  const runtimeModule =
    "scip-typescript npm fixture 1.0.0 src/generated/`runtime.ts`/";

  const featureLines = featureSource.split("\n");
  const aliasDefinitionStart =
    featureLines[3]!.indexOf("Alias");
  const aliasTargetStart =
    featureLines[3]!.indexOf(
      "CreateRequest"
    );
  const aliasUsageStart =
    featureLines[6]!.indexOf("Alias");
  const modelsSpecifier =
    '"./generated/models.js"';
  const runtimeSpecifier =
    '"./generated/runtime.js"';

  const index = create(IndexSchema, {
    documents: [
      {
        relativePath: "src/feature.ts",
        occurrences: [
          {
            range: [
              0,
              featureLines[0]!.indexOf(
                modelsSpecifier
              ),
              featureLines[0]!.indexOf(
                modelsSpecifier
              ) + modelsSpecifier.length
            ],
            symbol: modelsModule
          },
          {
            range: [
              1,
              featureLines[1]!.indexOf(
                runtimeSpecifier
              ),
              featureLines[1]!.indexOf(
                runtimeSpecifier
              ) + runtimeSpecifier.length
            ],
            symbol: runtimeModule
          },
          {
            range: [
              3,
              aliasDefinitionStart,
              aliasDefinitionStart + 5
            ],
            symbol: aliasSymbol
          },
          {
            range: [
              3,
              aliasTargetStart,
              aliasTargetStart +
                "CreateRequest".length
            ],
            symbol: requestSymbol
          },
          {
            range: [
              6,
              aliasUsageStart,
              aliasUsageStart + 5
            ],
            symbol: aliasSymbol
          }
        ],
        symbols: [
          {
            symbol: aliasSymbol,
            displayName: "Alias"
          }
        ]
      },
      {
        relativePath:
          "src/generated/models.ts",
        symbols: [
          {
            symbol: modelsModule,
            displayName: "models"
          },
          {
            symbol: requestSymbol,
            displayName: "CreateRequest"
          }
        ]
      },
      {
        relativePath:
          "src/generated/runtime.ts",
        symbols: [
          {
            symbol: runtimeModule,
            displayName: "runtime"
          }
        ]
      }
    ]
  });

  const analysis =
    await analyzeTypeScriptRepository(
      {
        id: "frontend",
        type: "typescript",
        root,
        roles: ["api-consumer"],
        sourceDir,
        generatedRuntimeDirs: [
          generatedDir
        ],
        allowDirectHttpDirs: [],
        allowManualContractTypeDirs: [],
        httpModules: ["axios"]
      },
      {
        scipIndex: parseScipIndex(
          toBinary(IndexSchema, index)
        )
      }
    );

  const boundary = analysis.facts.find(
    (fact) =>
      fact.kind === "api-boundary-type"
  );

  assert.ok(boundary);
  assert.equal(
    boundary.contractTypeProvenance,
    true
  );
});


test("cross-repository type provenance requires federated SCIP definition instead of checker fallback", async (t) => {
  const parent = await mkdtemp(
    path.join(
      os.tmpdir(),
      "arch-gate-ts-scip-federation-"
    )
  );

  t.after(async () => {
    await rm(parent, {
      recursive: true,
      force: true
    });
  });

  const consumerRoot = path.join(
    parent,
    "consumer"
  );
  const generatedRoot = path.join(
    parent,
    "generated-client"
  );
  const consumerSource = path.join(
    consumerRoot,
    "src"
  );
  const generatedSource = path.join(
    generatedRoot,
    "src"
  );

  await Promise.all([
    mkdir(consumerSource, {
      recursive: true
    }),
    mkdir(generatedSource, {
      recursive: true
    })
  ]);

  const featureSource = [
    'import type { CreateRequest } from "@generated/models";',
    'import { create } from "@generated/runtime";',
    "",
    "type Alias = CreateRequest;",
    "",
    "export function run() {",
    '  const request: Alias = { name: "test" };',
    "  return create(request);",
    "}",
    ""
  ].join("\n");

  const modelsSource = [
    "export interface CreateRequest {",
    "  name: string;",
    "}",
    ""
  ].join("\n");

  const runtimeSource = [
    'import type { CreateRequest } from "./models.js";',
    "",
    "export function create(",
    "  request: CreateRequest",
    "): Promise<void> {",
    "  void request;",
    "  return Promise.resolve();",
    "}",
    ""
  ].join("\n");

  await Promise.all([
    writeFile(
      path.join(
        consumerSource,
        "feature.ts"
      ),
      featureSource,
      "utf8"
    ),
    writeFile(
      path.join(
        generatedSource,
        "models.ts"
      ),
      modelsSource,
      "utf8"
    ),
    writeFile(
      path.join(
        generatedSource,
        "runtime.ts"
      ),
      runtimeSource,
      "utf8"
    ),
    writeFile(
      path.join(
        consumerRoot,
        "tsconfig.json"
      ),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          baseUrl: ".",
          paths: {
            "@generated/*": [
              "../generated-client/src/*"
            ]
          }
        },
        include: ["src"]
      }),
      "utf8"
    )
  ]);

  const aliasSymbol =
    "scip-typescript npm consumer 1.0.0 src/\`feature.ts\`/Alias#";
  const requestSymbol =
    "scip-typescript npm generated-client 1.0.0 src/\`models.ts\`/CreateRequest#";

  const lines = featureSource.split("\n");
  const aliasDefinitionStart =
    lines[3]!.indexOf("Alias");
  const aliasTargetStart =
    lines[3]!.indexOf("CreateRequest");
  const aliasUsageStart =
    lines[6]!.indexOf("Alias");

  const consumerIndex = parseScipIndex(
    toBinary(
      IndexSchema,
      create(IndexSchema, {
        documents: [
          {
            relativePath: "src/feature.ts",
            occurrences: [
              {
                range: [
                  3,
                  aliasDefinitionStart,
                  aliasDefinitionStart + 5
                ],
                symbol: aliasSymbol
              },
              {
                range: [
                  3,
                  aliasTargetStart,
                  aliasTargetStart +
                    "CreateRequest".length
                ],
                symbol: requestSymbol
              },
              {
                range: [
                  6,
                  aliasUsageStart,
                  aliasUsageStart + 5
                ],
                symbol: aliasSymbol
              }
            ],
            symbols: [
              {
                symbol: aliasSymbol,
                displayName: "Alias"
              }
            ]
          }
        ],
        externalSymbols: [
          {
            symbol: requestSymbol,
            displayName: "CreateRequest"
          }
        ]
      })
    )
  );

  const generatedIndex = parseScipIndex(
    toBinary(
      IndexSchema,
      create(IndexSchema, {
        documents: [
          {
            relativePath: "src/models.ts",
            symbols: [
              {
                symbol: requestSymbol,
                displayName: "CreateRequest"
              }
            ]
          }
        ]
      })
    )
  );

  const repository: ResolvedTypeScriptRepository = {
    id: "consumer",
    type: "typescript",
    root: consumerRoot,
    roles: ["api-consumer"],
    sourceDir: consumerSource,
    generatedRuntimeDirs: [
      generatedSource
    ],
    allowDirectHttpDirs: [],
    allowManualContractTypeDirs: [],
    httpModules: ["axios"]
  };

  const withoutWorkspace =
    await analyzeTypeScriptRepository(
      repository,
      {
        scipIndex: consumerIndex
      }
    );

  assert.equal(
    withoutWorkspace.facts.some(
      (fact) =>
        fact.kind === "api-boundary-type"
    ),
    false
  );

  const missingEvidence =
    withoutWorkspace.evidence.find(
      (item) =>
        item.factKind === "api-boundary-type"
    );

  assert.equal(
    missingEvidence?.status,
    "partial"
  );
  assert.match(
    missingEvidence?.message ?? "",
    /configured SCIP workspace/
  );

  const workspace = new ScipWorkspace([
    {
      repositoryId: "consumer",
      repositoryRoot: consumerRoot,
      index: consumerIndex
    },
    {
      repositoryId: "generated-client",
      repositoryRoot: generatedRoot,
      index: generatedIndex
    }
  ]);

  const withWorkspace =
    await analyzeTypeScriptRepository(
      repository,
      {
        scipIndex: consumerIndex,
        scipWorkspace: workspace
      }
    );

  const boundary = withWorkspace.facts.find(
    (fact) =>
      fact.kind === "api-boundary-type"
  );

  assert.ok(boundary);
  assert.equal(
    boundary.contractTypeProvenance,
    true
  );

  const evidence = withWorkspace.evidence.find(
    (item) =>
      item.factKind === "api-boundary-type"
  );

  assert.equal(evidence?.status, "complete");

  const ambiguousWorkspace = new ScipWorkspace([
    {
      repositoryId: "consumer",
      repositoryRoot: consumerRoot,
      index: consumerIndex
    },
    {
      repositoryId: "generated-client",
      repositoryRoot: generatedRoot,
      index: generatedIndex
    },
    {
      repositoryId: "generated-client-copy",
      repositoryRoot: path.join(
        parent,
        "generated-client-copy"
      ),
      index: generatedIndex
    }
  ]);

  const withAmbiguousWorkspace =
    await analyzeTypeScriptRepository(
      repository,
      {
        scipIndex: consumerIndex,
        scipWorkspace: ambiguousWorkspace
      }
    );

  assert.equal(
    withAmbiguousWorkspace.facts.some(
      (fact) =>
        fact.kind === "api-boundary-type"
    ),
    false
  );

  const ambiguousEvidence =
    withAmbiguousWorkspace.evidence.find(
      (item) =>
        item.factKind === "api-boundary-type"
    );

  assert.equal(
    ambiguousEvidence?.status,
    "partial"
  );
  assert.match(
    ambiguousEvidence?.message ?? "",
    /match multiple SCIP workspace definitions/
  );
});


test("a configured SCIP index missing an analyzed TypeScript document cannot prove complete HTTP coverage", async (t) => {
  const { repository, scip } = await fixture(t);
  await writeFile(path.join(repository.sourceDir, "unindexed.ts"), 'export const load = () => fetch("/unindexed");\n');
  const analysis = await analyzeTypeScriptRepository(repository, { scipIndex: scip });
  for (const kind of ["http-call", "http-reach", "module-dependency", "api-boundary-type"]) {
    const evidence = analysis.evidence.find((item) => item.factKind === kind);
    assert.equal(evidence?.status, "partial", kind);
    assert.match(evidence?.message ?? "", /src\/unindexed\.ts/);
  }
  assert.equal(analysis.evidence.find((item) => item.factKind === "type-declaration")?.status, "complete");
});

test("empty but present TypeScript document is not a document coverage gap", async (t) => {
  const { repository, scip } = await fixture(t);
  await writeFile(path.join(repository.sourceDir, "empty.ts"), "// no symbols\n");
  scip.raw.documents.push(create(IndexSchema, { documents: [{ relativePath: "src/empty.ts" }] }).documents[0]!);
  const analysis = await analyzeTypeScriptRepository(repository, {
    scipIndex: parseScipIndex(toBinary(IndexSchema, scip.raw))
  });
  assert.equal(analysis.evidence.find((item) => item.factKind === "http-call")?.status, "complete");
});


test("missing and ambiguous transport occurrences do not prove absence of HTTP calls", async (t) => {
  const { repository, scip } = await fixture(t);
  const relativePath = "src/probe.ts";
  const code = 'export const probe = () => fetch("/probe");\n';
  await writeFile(path.join(repository.sourceDir, "probe.ts"), code);
  const start = code.indexOf("fetch");
  const fetchSymbol = "scip-typescript npm typescript 5.9.3 lib/`lib.dom.d.ts`/fetch().";
  const otherSymbol = "scip-typescript npm fixture 1.0.0 src/`probe.ts`/fetch().";
  async function analyze(symbols: string[]) {
    const document = create(IndexSchema, {
      documents: [{
        relativePath,
        occurrences: symbols.map(symbol => ({ range: [0, start, start + 5], symbol }))
      }]
    }).documents[0]!;
    const index = create(IndexSchema, { ...scip.raw, documents: [...scip.raw.documents, document] });
    return analyzeTypeScriptRepository(repository, { scipIndex: parseScipIndex(toBinary(IndexSchema, index)) });
  }
  for (const [symbols, reason] of [[[], "missing"], [[fetchSymbol, otherSymbol], "ambiguous"]] as const) {
    const result = await analyze([...symbols]);
    assert.equal(result.facts.some(fact => fact.kind === "http-call"), false);
    for (const kind of ["http-call", "http-reach"]) {
      const evidence = result.evidence.find(item => item.factKind === kind);
      assert.equal(evidence?.status, "partial");
      assert.match(evidence?.message ?? "", new RegExp(`src/probe\\.ts:.*${reason} SCIP transport identity`));
    }
  }
  const valid = await analyze([fetchSymbol, fetchSymbol]);
  assert.equal(valid.facts.filter(fact => fact.kind === "http-call").length, 1);
  assert.equal(valid.evidence.find(item => item.factKind === "http-call")?.status, "complete");
  const ordinary = await analyze([otherSymbol]);
  assert.equal(ordinary.facts.some(fact => fact.kind === "http-call"), false);
  assert.equal(ordinary.evidence.find(item => item.factKind === "http-call")?.status, "complete");
});


test("merged standard-library type and value occurrences do not make JSON.stringify unresolved", async (t) => {
  const { repository, scip } = await fixture(t);
  const relativePath = "src/json.ts";
  const code = 'export const serialize = (value: string) => JSON.stringify(value);\n';
  await writeFile(path.join(repository.sourceDir, "json.ts"), code);
  const json = code.indexOf("JSON");
  const stringify = code.indexOf("stringify");
  const global = "scip-typescript npm typescript 5.9.3 lib/";
  const symbols = [
    global + "`lib.es5.d.ts`/JSON#",
    global + "`lib.es5.d.ts`/JSON.",
    global + "`lib.es2015.symbol.wellknown.d.ts`/JSON#"
  ];

  async function analyze(receiverSymbols: string[]) {
    const document = create(IndexSchema, {
      documents: [{
        relativePath,
        occurrences: [
          ...receiverSymbols.map(symbol => ({ range: [0, json, json + 4], symbol })),
          { range: [0, stringify, stringify + 9], symbol: global + "`lib.es5.d.ts`/JSON#stringify()." }
        ]
      }]
    }).documents[0]!;
    return analyzeTypeScriptRepository(repository, {
      scipIndex: parseScipIndex(toBinary(IndexSchema, create(IndexSchema, {
        ...scip.raw, documents: [...scip.raw.documents, document]
      })))
    });
  }

  const good = await analyze(symbols);
  assert.equal(good.facts.filter(fact => fact.kind === "http-call").length, 0);
  assert.equal(good.evidence.find(item => item.factKind === "http-call")?.status, "complete");

  for (const conflicting of [
    [...symbols, "scip-typescript npm fixture 1.0.0 src/`json.ts`/JSON."],
    [...symbols, "scip-typescript npm fixture 1.0.0 src/`json.ts`/JSON#"]
  ]) {
    const bad = await analyze(conflicting);
    assert.equal(bad.evidence.find(item => item.factKind === "http-call")?.status, "partial");
    assert.match(bad.evidence.find(item => item.factKind === "http-call")?.message ?? "", /ambiguous SCIP transport identity/);
  }
});
