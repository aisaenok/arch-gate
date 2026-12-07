import type { RawGateConfig } from "../core/model.js";

type ObjectValue = Record<string, unknown>;

function object(value: unknown, context: string, keys?: readonly string[]): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${context} must be an object`);
  }
  const result = value as ObjectValue;
  if (keys) {
    for (const key of Object.keys(result)) {
      if (!keys.includes(key)) throw new Error(`${context} has unknown field "${key}"`);
    }
  }
  return result;
}

function string(value: unknown, context: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${context} must be a non-empty string`);
}

function array(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  return value;
}

function strings(value: unknown, context: string): void {
  for (const [index, item] of array(value, context).entries()) string(item, `${context}[${index}]`);
}

function optional(value: ObjectValue, key: string, context: string, validate: (value: unknown, context: string) => void): void {
  if (Object.hasOwn(value, key)) validate(value[key], `${context}.${key}`);
}

function boolean(value: unknown, context: string): void {
  if (typeof value !== "boolean") throw new Error(`${context} must be a boolean`);
}

function scalar(value: unknown, context: string): void {
  if (value !== null && typeof value !== "string" && typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))) {
    throw new Error(`${context} must be a scalar fact value`);
  }
}

function selectors(value: ObjectValue, context: string): void {
  string(value.fact, `${context}.fact`);
  if (Object.hasOwn(value, "repositoryRoles")) {
    for (const [i, item] of array(value.repositoryRoles, `${context}.repositoryRoles`).entries()) {
      const label = `${context}.repositoryRoles[${i}]`;
      const role = object(item, label, ["field", "role"]);
      string(role.field, label + ".field");
      string(role.role, label + ".role");
    }
  }
  if (Object.hasOwn(value, "where")) {
    for (const [i, item] of array(value.where, `${context}.where`).entries()) {
      const label = `${context}.where[${i}]`;
      const filter = object(item, label, ["field", "equals"]);
      string(filter.field, label + ".field");
      scalar(filter.equals, label + ".equals");
    }
  }
}

function member(value: unknown, context: string): void {
  const selector = object(value, context, ["fact", "field", "repositoryRoles", "where", "repositoryMatch", "repositoryRelation"]);
  selectors(selector, context);
  string(selector.field, context + ".field");
  if (Object.hasOwn(selector, "repositoryMatch")) {
    const label = context + ".repositoryMatch";
    const match = object(selector.repositoryMatch, label, ["sourceField", "currentField"]);
    string(match.sourceField, label + ".sourceField");
    string(match.currentField, label + ".currentField");
  }
  if (Object.hasOwn(selector, "repositoryRelation")) {
    const label = context + ".repositoryRelation";
    const relation = object(selector.repositoryRelation, label, ["type", "path", "currentField", "candidateField", "direction", "quantifier"]);
    string(relation.currentField, label + ".currentField");
    string(relation.candidateField, label + ".candidateField");
    for (const key of ["type", "direction", "quantifier"]) optional(relation, key, label, string);
    if (Object.hasOwn(relation, "path")) {
      for (const [i, item] of array(relation.path, label + ".path").entries()) {
        const stepLabel = `${label}.path[${i}]`;
        const step = object(item, stepLabel, ["type", "direction"]);
        string(step.type, stepLabel + ".type");
        optional(step, "direction", stepLabel, string);
      }
    }
  }
}

function rule(value: unknown, context: string): string {
  const item = object(value, context, ["id", "description", "scope", "select", "assert", "sourceField", "targetField"]);
  string(item.id, context + ".id");
  string(item.description, context + ".description");
  if (Object.hasOwn(item, "scope") && !["check", "plan", "both"].includes(item.scope as string)) {
    throw new Error(`${context}.scope must be check, plan or both`);
  }
  optional(item, "sourceField", context, string);
  optional(item, "targetField", context, string);
  selectors(object(item.select, context + ".select", ["fact", "repositoryRoles", "where"]), context + ".select");
  for (const [i, value] of array(item.assert, context + ".assert").entries()) {
    const label = `${context}.assert[${i}]`;
    const assertion = object(value, label, ["field", "equals", "hasRole", "repositoryExists", "memberOf", "not", "message"]);
    string(assertion.field, label + ".field");
    optional(assertion, "equals", label, scalar);
    optional(assertion, "hasRole", label, string);
    optional(assertion, "repositoryExists", label, boolean);
    optional(assertion, "memberOf", label, member);
    optional(assertion, "not", label, boolean);
    optional(assertion, "message", label, string);
  }
  return item.id as string;
}

function repository(value: unknown, context: string): void {
  const item = object(value, context);
  const base = ["type", "root", "roles"];
  const scip = ["scipIndex", "scipFreshness"];
  switch (item.type) {
    case "typescript":
      object(item, context, [...base, ...scip, "sourceDir", "generatedRuntimeDirs", "allowDirectHttpDirs", "allowManualContractTypeDirs", "httpModules"]);
      optional(item, "sourceDir", context, string);
      for (const key of ["generatedRuntimeDirs", "allowDirectHttpDirs", "allowManualContractTypeDirs", "httpModules"]) optional(item, key, context, strings);
      break;
    case "java":
      object(item, context, [...base, ...scip, "sourceDirs", "frameworks"]);
      for (const key of ["sourceDirs", "frameworks"]) optional(item, key, context, strings);
      if (Array.isArray(item.sourceDirs) && item.sourceDirs.length === 0) throw new Error(context + ".sourceDirs must not be empty");
      break;
    case "openapi":
      object(item, context, [...base, "openapi"]);
      string(item.openapi, context + ".openapi");
      break;
    default:
      throw new Error(`${context} has unsupported repository type "${String(item.type)}"`);
  }
  string(item.root, context + ".root");
  strings(item.roles, context + ".roles");
  optional(item, "scipIndex", context, string);
  if (Object.hasOwn(item, "scipFreshness")) {
    const label = context + ".scipFreshness";
    const freshness = object(item.scipFreshness, label, ["manifest", "inputs"]);
    string(freshness.manifest, label + ".manifest");
    strings(freshness.inputs, label + ".inputs");
  }
}

export function validateConfigShape(value: unknown): asserts value is RawGateConfig {
  const config = object(value, "Config", ["repositories", "relations", "rules"]);
  const repositories = object(config.repositories, "Config.repositories");
  for (const [id, value] of Object.entries(repositories)) {
    string(id, "Repository ID");
    if (id === "@intent" || Object.hasOwn(Object.prototype, id) || id === "prototype") {
      throw new Error(`Reserved repository ID "${id}"`);
    }
    repository(value, `Repository "${id}"`);
  }
  if (Object.hasOwn(config, "relations")) {
    for (const [i, relation] of array(config.relations, "Config.relations").entries()) {
      const context = `Relation[${i}]`;
      const item = object(relation, context, ["type", "from", "to"]);
      for (const key of ["type", "from", "to"]) string(item[key], context + "." + key);
    }
  }
  const seen = new Set<string>();
  for (const [i, item] of array(config.rules, "Config.rules").entries()) {
    const id = rule(item, `Rule[${i}]`);
    if (seen.has(id)) throw new Error(`Duplicate rule ID "${id}"`);
    seen.add(id);
  }
}
