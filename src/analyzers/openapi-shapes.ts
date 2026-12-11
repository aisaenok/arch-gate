import { createHash } from "node:crypto";
import { canonicalJson } from "../core/canonical.js";
import type { Fact, FactEvidence } from "../core/model.js";

type ObjectValue = Record<string, unknown>;
type ShapeOwner = { kind: "schema" | "operation"; key: string };
const VERSION = "sha256-v1";

function record(value: unknown): value is ObjectValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function pointerTokens(ref: string): string[] | undefined {
  if (!ref.startsWith("#/")) return undefined;
  try {
    const tokens = decodeURIComponent(ref.slice(2)).split("/");
    if (tokens.some(token => /~(?![01])/.test(token))) return undefined;
    return tokens.map(token => token.replace(/~1/g, "/").replace(/~0/g, "~"));
  } catch { return undefined; }
}

export function localPointer(document: ObjectValue, ref: string): unknown {
  const tokens = pointerTokens(ref);
  if (!tokens) return undefined;
  let value: unknown = document;
  for (const key of tokens) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as ObjectValue)[key];
  }
  return value;
}

interface ShapeResult {
  hash?: string;
  schemas: Set<string>;
  issues: string[];
}

function scanShape(document: ObjectValue, value: unknown): ShapeResult {
  const schemas = new Set<string>();
  const issues = new Set<string>();
  const references = new Map<string, unknown>();
  const active = new Set<object>();
  let budget = 100_000;
  function visit(node: unknown, depth: number, propertyMap = false): void {
    if (--budget < 0 || depth > 128) {
      issues.add("shape traversal limit exceeded");
      return;
    }
    if (node === null || typeof node === "string" || typeof node === "boolean" ||
        (typeof node === "number" && Number.isFinite(node))) return;
    if (!node || typeof node !== "object" || active.has(node)) {
      issues.add("non-JSON or cyclic value in contract shape");
      return;
    }
    if (!Array.isArray(node) && ![Object.prototype, null].includes(Object.getPrototypeOf(node))) {
      issues.add("non-JSON object in contract shape");
      return;
    }
    active.add(node);
    if (record(node) && !propertyMap) {
      if (["$id", "$anchor", "$dynamicAnchor", "$dynamicRef", "$recursiveRef", "$recursiveAnchor"].some(key => Object.hasOwn(node, key))) {
        issues.add("schema resource or dynamic reference semantics are unsupported");
      }
      if (Object.hasOwn(node, "$ref")) {
        const ref = node.$ref;
        const tokens = typeof ref === "string" ? pointerTokens(ref) : undefined;
        // Named components are the supported reference boundary. Nested pointers can change resource scope.
        const target = tokens?.length === 3 && tokens[0] === "components" && typeof ref === "string"
          ? localPointer(document, ref) : undefined;
        if (!tokens || (!record(target) && !(tokens[1] === "schemas" && String(document.openapi).startsWith("3.1.") && typeof target === "boolean"))) {
          issues.add("unresolved or unsupported component reference: " + String(ref));
        } else if (tokens[1] === "schemas") {
          schemas.add(tokens[2]!);
        } else {
          const key = canonicalJson(tokens);
          if (!references.has(key)) {
            references.set(key, target);
            visit(target, depth + 1);
          }
        }
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (budget < 0) break;
      // Property names are arbitrary, not JSON Schema keywords.
      visit(child, depth + 1, !propertyMap && (key === "properties" || key === "patternProperties" || key === "$defs" || key === "definitions" || key === "dependentSchemas"));
    }
    active.delete(node);
  }
  visit(value, 0);
  if (issues.size) return { schemas, issues: [...issues].sort() };
  const hash = createHash("sha256").update(canonicalJson({
    version: VERSION, openapi: document.openapi,
    dialect: document.jsonSchemaDialect ?? null, value,
    references: [...references.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  })).digest("hex");
  return { hash, schemas, issues: [] };
}

export class ContractShapes {
  readonly facts: Fact[] = [];
  private readonly schemaIssues: string[] = [];
  private readonly operationIssues: string[] = [];
  constructor(private readonly document: ObjectValue, private readonly repositoryId: string) {}

  add(owner: ShapeOwner, value: unknown): void {
    const result = scanShape(this.document, value);
    const issues = owner.kind === "schema" ? this.schemaIssues : this.operationIssues;
    for (const issue of result.issues) issues.push(`${owner.kind} ${owner.key}: ${issue}`);
    if (result.hash) {
      const identity: Record<string, string> = owner.kind === "schema" ? { name: owner.key } : { operationKey: owner.key };
      this.facts.push({
        kind: owner.kind === "schema" ? "contract-schema-shape" : "contract-operation-shape",
        repositoryId: this.repositoryId, ...identity,
        shapeHash: result.hash, shapeVersion: VERSION
      });
    }
    for (const schemaName of [...result.schemas].sort()) {
      this.facts.push({
        kind: "contract-schema-reference", repositoryId: this.repositoryId,
        consumerKind: owner.kind, consumerKey: owner.key, schemaName
      });
    }
  }

  evidence(operationDiscoveryIssues: string[]): FactEvidence[] {
    const operation = [...operationDiscoveryIssues, ...this.operationIssues];
    const evidence = (factKind: string, issues: string[]): FactEvidence => ({
      repositoryId: this.repositoryId, producer: "openapi", factKind,
      status: issues.length ? "partial" : "complete",
      message: issues.length ? issues.slice(0, 3).join("; ") : undefined
    });
    return [
      evidence("contract-schema-shape", this.schemaIssues),
      evidence("contract-operation-shape", operation),
      evidence("contract-schema-reference", [...this.schemaIssues, ...operation])
    ];
  }
}
