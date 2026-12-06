import assert from "node:assert/strict";
import test from "node:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { IndexSchema } from "@scip-code/scip";
import { parseScipIndex } from "../src/scip/index.js";
import { resolveTypeScriptSymbolOccurrence, resolveTypeScriptValueOccurrence } from "../src/scip/typescript-resolution.js";

const range = { line: 2, startCharacter: 4, endCharacter: 8 };
const global = "scip-typescript npm fixture 1.0.0 src/`a.ts`/";

function fixture(value = "local 0") {
  return parseScipIndex(toBinary(IndexSchema, create(IndexSchema, {
    documents: [
      {
        relativePath: "src/a.ts",
        occurrences: [
          { range: [2, 4, 8], symbol: value },
          { range: [2, 4, 8], symbol: value },
          { range: [2, 4, 8], symbol: "" },
          { range: [2, 4, 3, 8], symbol: "ignored" },
          {
            range: [99, 99, 99],
            typedRange: { case: "singleLineRange", value: { line: 2, startCharacter: 4, endCharacter: 8 } },
            symbol: global + "value."
          },
          { range: [3, 4, 8], symbol: global + "value." },
          { range: [3, 4, 8], symbol: global + "value#" },
          { range: [4, 4, 8], symbol: value }
        ]
      },
      {
        relativePath: "src/b.ts",
        occurrences: [{ range: [2, 4, 8], symbol: "local 1" }]
      }
    ]
  })));
}

test("range cache preserves deduplication, order, typed ranges, exact matches and missing results", () => {
  const index = fixture();
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(resolveTypeScriptSymbolOccurrence(index, "src/a.ts", range), {
      status: "ambiguous", symbols: ["local 0", global + "value."]
    });
    assert.deepEqual(resolveTypeScriptSymbolOccurrence(index, "src/a.ts", { ...range, endCharacter: 7 }), { status: "missing" });
    assert.deepEqual(resolveTypeScriptSymbolOccurrence(index, "src/a.ts", { line: 99, startCharacter: 99, endCharacter: 99 }), { status: "missing" });
    assert.deepEqual(resolveTypeScriptSymbolOccurrence(index, "src/a.ts", { ...range, line: 4 }), { status: "found", symbol: "local 0" });
    assert.deepEqual(resolveTypeScriptValueOccurrence(index, "src/a.ts", { ...range, line: 3 }), { status: "found", symbol: global + "value." });
    assert.deepEqual(resolveTypeScriptSymbolOccurrence(index, "src/missing.ts", range), { status: "missing" });
  }
});

test("range caches are isolated by document and index snapshot and cannot be mutated through resolution results", () => {
  const first = fixture();
  const resolution = resolveTypeScriptSymbolOccurrence(first, "src/a.ts", range);
  assert.equal(resolution.status, "ambiguous");
  if (resolution.status !== "ambiguous") throw Error("expected ambiguous resolution");
  resolution.symbols.splice(0, resolution.symbols.length, "corrupted");
  assert.deepEqual(resolveTypeScriptSymbolOccurrence(first, "src/a.ts", range), {
    status: "ambiguous", symbols: ["local 0", global + "value."]
  });
  assert.deepEqual(resolveTypeScriptSymbolOccurrence(first, "src/b.ts", range), { status: "found", symbol: "local 1" });
  const second = fixture("local 2");
  assert.deepEqual(resolveTypeScriptSymbolOccurrence(second, "src/a.ts", range), {
    status: "ambiguous", symbols: ["local 2", global + "value."]
  });
});
