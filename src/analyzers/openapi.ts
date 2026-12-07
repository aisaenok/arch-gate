import { readFile } from "node:fs/promises";
import path from "node:path";
import { operationKey } from "../core/routes.js";
import type { AnalysisResult, Fact, ResolvedOpenApiRepository } from "../core/model.js";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
const PATH_FIELDS = new Set(["summary", "description", "servers", "parameters"]);
type DocumentObject = Record<string, unknown>;

function object(value: unknown, context: string): DocumentObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid OpenAPI ${context}: expected object`);
  }
  return value as DocumentObject;
}

function nonempty(value: unknown, context: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid OpenAPI ${context}: expected non-empty string`);
  }
}

async function parseDocument(file: string): Promise<DocumentObject> {
  const source = await readFile(file, "utf8");
  const ext = path.extname(file).toLowerCase();
  let raw: unknown;
  if (ext === ".json") raw = JSON.parse(source);
  else if (ext === ".yaml" || ext === ".yml") raw = (await import("yaml")).parse(source);
  else throw new Error(`Unsupported OpenAPI file extension: ${ext || "<none>"}`);
  const document = object(raw, "document");
  if (typeof document.openapi !== "string" || !/^3\.[01]\.\d+$/.test(document.openapi)) {
    throw new Error("Invalid or unsupported OpenAPI version (expected 3.0.x or 3.1.x)");
  }
  const info = object(document.info, "info");
  nonempty(info.title, "info.title");
  nonempty(info.version, "info.version");
  if (document.openapi.startsWith("3.0.") && !Object.hasOwn(document, "paths")) {
    throw new Error("Invalid OpenAPI 3.0 document: paths is required");
  }
  if (!["paths", "components", "webhooks"].some(key => Object.hasOwn(document, key))) {
    throw new Error("Invalid OpenAPI document: expected paths, components or webhooks");
  }
  return document;
}

function pointer(document: DocumentObject, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let value: unknown = document;
  let fragment: string;
  try { fragment = decodeURIComponent(ref.slice(2)); } catch { return undefined; }
  for (const token of fragment.split("/")) {
    if (/~(?![01])/.test(token)) return undefined;
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as DocumentObject)[key];
  }
  return value;
}

function resolvePathItem(document: DocumentObject, value: unknown, label: string, issues: string[]): DocumentObject | undefined {
  let item = object(value, label);
  const seen = new Set<unknown>();
  while (Object.hasOwn(item, "$ref")) {
    nonempty(item.$ref, label + ".$ref");
    if (seen.has(item) || seen.size >= 100) {
      issues.push(`${label}: cyclic or excessively deep Path Item reference`);
      return undefined;
    }
    seen.add(item);
    if (Object.keys(item).some(key => key !== "$ref" && !key.startsWith("x-"))) {
      issues.push(`${label}: Path Item reference with siblings is unsupported`);
      return undefined;
    }
    const target = pointer(document, item.$ref as string);
    if (target === undefined) {
      issues.push(`${label}: unresolved or external Path Item reference ${item.$ref}`);
      return undefined;
    }
    item = object(target, label + " reference target");
  }
  return item;
}

export async function analyzeOpenApiRepository(repository: ResolvedOpenApiRepository): Promise<AnalysisResult> {
  const document = await parseDocument(repository.openapiFile);
  const facts: Fact[] = [];
  const issues: string[] = [];
  const paths = Object.hasOwn(document, "paths") ? object(document.paths, "paths") : {};
  const components = Object.hasOwn(document, "components") ? object(document.components, "components") : {};
  const schemas = Object.hasOwn(components, "schemas") ? object(components.schemas, "components.schemas") : {};
  const operationIds = new Set<string>();
  const operationKeys = new Set<string>();
  if (Object.hasOwn(document, "webhooks") && Object.keys(object(document.webhooks, "webhooks")).length > 0) {
    issues.push("OpenAPI webhooks are not modeled as contract operations");
  }

  for (const [apiPath, value] of Object.entries(paths)) {
    if (apiPath.startsWith("x-")) continue;
    if (!apiPath.startsWith("/")) throw new Error(`Invalid OpenAPI path "${apiPath}"`);
    const item = resolvePathItem(document, value, apiPath, issues);
    if (!item) continue;
    for (const [method, raw] of Object.entries(item)) {
      if (PATH_FIELDS.has(method) || method.startsWith("x-")) continue;
      if (!HTTP_METHODS.has(method)) throw new Error(`Invalid OpenAPI Path Item field "${method}" at ${apiPath}`);
      const operation = object(raw, method + " " + apiPath);
      if (Object.hasOwn(operation, "$ref")) {
        issues.push(`${method} ${apiPath}: operation reference is unsupported`);
        continue;
      }
      const responses = object(operation.responses, method + " " + apiPath + ".responses");
      if (!Object.keys(responses).some(key => !key.startsWith("x-"))) {
        throw new Error(`Invalid OpenAPI operation ${method} ${apiPath}: responses must not be empty`);
      }
      if (Object.hasOwn(operation, "operationId")) {
        nonempty(operation.operationId, method + " " + apiPath + ".operationId");
        const id = operation.operationId as string;
        if (operationIds.has(id)) throw new Error(`Duplicate OpenAPI operationId "${id}"`);
        operationIds.add(id);
      }
      const upperMethod = method.toUpperCase();
      const key = operationKey(upperMethod, apiPath);
      if (operationKeys.has(key)) throw new Error(`Duplicate normalized OpenAPI operation "${key}"`);
      operationKeys.add(key);
      facts.push({
        kind: "contract-operation", repositoryId: repository.id,
        operationId: (operation.operationId as string | undefined) ?? `${upperMethod} ${apiPath}`,
        method: upperMethod, path: apiPath, operationKey: key
      });
    }
  }

  for (const [name, schema] of Object.entries(schemas)) {
    nonempty(name, "schema name");
    if (typeof schema !== "boolean" || !String(document.openapi).startsWith("3.1.")) object(schema, "schema " + name);
    facts.push({ kind: "contract-schema", repositoryId: repository.id, name });
  }

  return {
    facts,
    evidence: [
      {
        repositoryId: repository.id, producer: "openapi", factKind: "contract-operation",
        status: issues.length ? "partial" : "complete",
        message: issues.length ? issues.slice(0, 3).join("; ") : undefined
      },
      { repositoryId: repository.id, producer: "openapi", factKind: "contract-schema", status: "complete" }
    ]
  };
}
