import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { validateConfigShape } from "./shape.js";
import {
  assertFactField,
  assertKnownFactKind
} from "../core/facts.js";
import type {
  JavaFramework,
  MemberOfSelector,
  RawGateConfig,
  RepositoryRelation,
  ResolvedGateConfig,
  ResolvedScipFreshness,
  ResolvedRepository,
  RuleCondition,
  RuleDefinition,
  RuleSelector
} from "../core/model.js";

const JAVA_FRAMEWORKS = new Set<JavaFramework>(["jax-rs"]);

function requireRoles(repositoryId: string, roles: unknown): string[] {
  if (!Array.isArray(roles) || roles.some((role) => typeof role !== "string")) {
    throw new Error(`Repository "${repositoryId}" must define roles as an array of strings`);
  }

  return roles;
}

function requireJavaFrameworks(
  repositoryId: string,
  frameworks: unknown
): JavaFramework[] {
  if (frameworks === undefined) return [];

  if (!Array.isArray(frameworks) || frameworks.some((item) => typeof item !== "string")) {
    throw new Error(
      `Java repository "${repositoryId}" must define frameworks as an array of strings`
    );
  }

  for (const framework of frameworks) {
    if (!JAVA_FRAMEWORKS.has(framework as JavaFramework)) {
      throw new Error(
        `Java repository "${repositoryId}" references unsupported framework "${framework}". Supported: ${[...JAVA_FRAMEWORKS].join(", ")}`
      );
    }
  }

  return frameworks as JavaFramework[];
}

function validateRelations(
  repositories: RawGateConfig["repositories"],
  relations: unknown
): RepositoryRelation[] {
  if (relations === undefined) return [];

  if (!Array.isArray(relations)) {
    throw new Error("Config relations must be an array");
  }

  const result: RepositoryRelation[] = [];
  const seen = new Set<string>();

  for (const [index, value] of relations.entries()) {
    if (!value || typeof value !== "object") {
      throw new Error(`Relation at index ${index} must be an object`);
    }

    const relation = value as Partial<RepositoryRelation>;

    if (
      typeof relation.type !== "string" ||
      relation.type.trim() === "" ||
      typeof relation.from !== "string" ||
      relation.from.trim() === "" ||
      typeof relation.to !== "string" ||
      relation.to.trim() === ""
    ) {
      throw new Error(
        `Relation at index ${index} must define non-empty type, from and to`
      );
    }

    if (!Object.hasOwn(repositories, relation.from)) {
      throw new Error(
        `Relation "${relation.type}" references unknown source repository "${relation.from}"`
      );
    }

    if (!Object.hasOwn(repositories, relation.to)) {
      throw new Error(
        `Relation "${relation.type}" references unknown target repository "${relation.to}"`
      );
    }

    const key = JSON.stringify([relation.type, relation.from, relation.to]);
    if (seen.has(key)) {
      throw new Error(
        `Duplicate repository relation "${relation.type}": ${relation.from} -> ${relation.to}`
      );
    }

    seen.add(key);
    result.push({
      type: relation.type,
      from: relation.from,
      to: relation.to
    });
  }

  return result;
}

const BOOLEAN_FIELDS = new Set([
  "operationKeyKnown", "sourceGenerated", "directHttpAllowed", "resolved", "internal",
  "throughGeneratedRuntime", "sourceDirectHttpAllowed", "definesShape", "contractTypeProvenance"
]);
const REPOSITORY_FIELDS = new Set(["repositoryId", "consumerRepositoryId", "providerRepositoryId", "sourceRepositoryId"]);

function validateRepositoryField(kind: string, field: string, context: string): void {
  assertFactField(kind, field, context);
  if (!REPOSITORY_FIELDS.has(field)) throw new Error(`${context} field "${field}" must identify a repository`);
}

function validateEquality(kind: string, field: string, value: unknown, context: string): void {
  assertFactField(kind, field, context);
  const expected = BOOLEAN_FIELDS.has(field) ? "boolean" : field === "argumentIndex" ? "number" : "string";
  if (typeof value !== expected) throw new Error(`${context} equals for "${field}" must be a ${expected}`);
}

function validateSelector(
  ruleId: string,
  selector: RuleSelector,
  context: string
): void {
  assertKnownFactKind(selector.fact, context);

  for (const role of selector.repositoryRoles ?? []) {
    validateRepositoryField(selector.fact, role.field, context);
  }

  for (const condition of selector.where ?? []) {
    validateEquality(selector.fact, condition.field, condition.equals, context);
  }
}

function validateMemberOf(
  ruleId: string,
  currentFact: string,
  selector: MemberOfSelector,
  relationTypes: Set<string>
): void {
  const context = `Rule "${ruleId}" memberOf`;
  assertKnownFactKind(selector.fact, context);
  assertFactField(selector.fact, selector.field, context);

  for (const role of selector.repositoryRoles ?? []) {
    validateRepositoryField(selector.fact, role.field, context);
  }

  for (const condition of selector.where ?? []) {
    validateEquality(selector.fact, condition.field, condition.equals, context);
  }

  if (selector.repositoryMatch && selector.repositoryRelation) {
    throw new Error(
      `${context} cannot define both repositoryMatch and repositoryRelation`
    );
  }

  if (selector.repositoryMatch) {
    validateRepositoryField(selector.fact, selector.repositoryMatch.sourceField, context);
    validateRepositoryField(currentFact, selector.repositoryMatch.currentField, context);
  }

  if (selector.repositoryRelation) {
    const relation = selector.repositoryRelation;
    const hasType =
      typeof relation.type === "string" &&
      relation.type.trim() !== "";
    const hasPath = relation.path !== undefined;

    if (hasType === hasPath) {
      throw new Error(
        `${context} repositoryRelation must define exactly one of type or path`
      );
    }

    if (hasType) {
      if (!relationTypes.has(relation.type!)) {
        throw new Error(
          `${context} references unknown repository relation type "${relation.type}"`
        );
      }

      if (
        relation.direction !== undefined &&
        relation.direction !== "outgoing" &&
        relation.direction !== "incoming"
      ) {
        throw new Error(
          `${context} repositoryRelation.direction must be outgoing or incoming`
        );
      }
    } else {
      if (relation.direction !== undefined) {
        throw new Error(
          `${context} repositoryRelation.direction is only valid with direct type; path steps define their own direction`
        );
      }

      if (
        !Array.isArray(relation.path) ||
        relation.path.length === 0
      ) {
        throw new Error(
          `${context} repositoryRelation.path must be a non-empty array`
        );
      }

      for (const [index, step] of relation.path.entries()) {
        if (
          !step ||
          typeof step.type !== "string" ||
          step.type.trim() === ""
        ) {
          throw new Error(
            `${context} repositoryRelation.path[${index}] must define a non-empty type`
          );
        }

        if (!relationTypes.has(step.type)) {
          throw new Error(
            `${context} references unknown repository relation type "${step.type}" in path[${index}]`
          );
        }

        if (
          step.direction !== undefined &&
          step.direction !== "outgoing" &&
          step.direction !== "incoming"
        ) {
          throw new Error(
            `${context} repositoryRelation.path[${index}].direction must be outgoing or incoming`
          );
        }
      }
    }

    if (
      relation.quantifier !== undefined &&
      relation.quantifier !== "any" &&
      relation.quantifier !== "all"
    ) {
      throw new Error(
        `${context} repositoryRelation.quantifier must be any or all`
      );
    }

    validateRepositoryField(
      currentFact,
      relation.currentField,
      `${context} repositoryRelation.currentField`
    );
    validateRepositoryField(
      selector.fact,
      relation.candidateField,
      `${context} repositoryRelation.candidateField`
    );
  }
}

function validateCondition(
  ruleId: string,
  factKind: string,
  condition: RuleCondition,
  relationTypes: Set<string>
): void {
  const operators = [
    Object.prototype.hasOwnProperty.call(condition, "equals"),
    typeof condition.hasRole === "string",
    typeof condition.repositoryExists === "boolean",
    condition.memberOf !== undefined
  ].filter(Boolean).length;

  if (operators !== 1) {
    throw new Error(
      `Rule "${ruleId}" condition for field "${condition.field}" must define exactly one operator`
    );
  }

  const context = `Rule "${ruleId}"`;
  assertFactField(factKind, condition.field, context);
  if (Object.hasOwn(condition, "equals")) validateEquality(factKind, condition.field, condition.equals, context);
  if (condition.hasRole !== undefined || condition.repositoryExists !== undefined) validateRepositoryField(factKind, condition.field, context);

  if (condition.memberOf) {
    validateMemberOf(
      ruleId,
      factKind,
      condition.memberOf,
      relationTypes
    );
  }
}

function validateRule(
  rule: RuleDefinition,
  relationTypes: Set<string>
): void {
  if (!rule.id || !rule.description || !rule.select?.fact) {
    throw new Error("Every rule must define id, description and select.fact");
  }

  validateSelector(rule.id, rule.select, `Rule "${rule.id}" selector`);

  if (!Array.isArray(rule.assert) || rule.assert.length === 0) {
    throw new Error(`Rule "${rule.id}" must define at least one assertion`);
  }

  for (const condition of rule.assert) {
    validateCondition(
      rule.id,
      rule.select.fact,
      condition,
      relationTypes
    );
  }

  if (rule.sourceField) {
    assertFactField(
      rule.select.fact,
      rule.sourceField,
      `Rule "${rule.id}" sourceField`
    );
  }

  if (rule.targetField) {
    assertFactField(
      rule.select.fact,
      rule.targetField,
      `Rule "${rule.id}" targetField`
    );
  }
}

function resolveScipFreshness(
  id: string, root: string, scipIndex: unknown, raw: unknown
): ResolvedScipFreshness | undefined {
  if (raw === undefined) return undefined;
  if (typeof scipIndex !== "string" || scipIndex.trim() === "") {
    throw new Error(`Repository "${id}" needs scipIndex when scipFreshness is configured`);
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`Repository "${id}" has invalid scipFreshness`);
  }
  const { manifest, inputs } = raw as { manifest?: unknown; inputs?: unknown };
  if (
    typeof manifest !== "string" || !manifest.trim() ||
    !Array.isArray(inputs) || inputs.length === 0 ||
    inputs.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new Error(`Repository "${id}" scipFreshness requires a manifest path and non-empty input paths`);
  }
  return {
    manifestFile: path.resolve(root, manifest),
    inputPaths: [...new Set(inputs.map((item) => path.resolve(root, item)))]
  };
}

export async function loadConfig(configFile: string): Promise<ResolvedGateConfig> {
  const absoluteConfig = path.resolve(configFile);
  const configDir = path.dirname(absoluteConfig);
  const raw: unknown = parse(await readFile(absoluteConfig, "utf8"));
  validateConfigShape(raw);

  if (!raw.repositories || Object.keys(raw.repositories).length === 0) {
    throw new Error("Config must define at least one repository");
  }

  if (!Array.isArray(raw.rules)) {
    throw new Error("Config must define rules as an array");
  }

  const relations = validateRelations(
    raw.repositories,
    raw.relations
  );
  const relationTypes = new Set(
    relations.map((relation) => relation.type)
  );

  raw.rules.forEach((rule) =>
    validateRule(rule, relationTypes)
  );

  const repositories: Record<string, ResolvedRepository> = {};

  for (const [id, repository] of Object.entries(raw.repositories)) {
    const root = path.resolve(configDir, repository.root);
    const roles = requireRoles(id, repository.roles);

    if (repository.type === "typescript") {
      repositories[id] = {
        id,
        type: "typescript",
        root,
        roles,
        sourceDir: path.resolve(root, repository.sourceDir ?? "src"),
        generatedRuntimeDirs: (repository.generatedRuntimeDirs ?? []).map((dir) =>
          path.resolve(root, dir)
        ),
        allowDirectHttpDirs: (repository.allowDirectHttpDirs ?? []).map((dir) =>
          path.resolve(root, dir)
        ),
        allowManualContractTypeDirs: (
          repository.allowManualContractTypeDirs ?? []
        ).map((dir) => path.resolve(root, dir)),
        httpModules: repository.httpModules ?? ["axios"],
        scipIndexFile: repository.scipIndex
          ? path.resolve(root, repository.scipIndex)
          : undefined,
        scipFreshness: resolveScipFreshness(id, root, repository.scipIndex, repository.scipFreshness)
      };
      continue;
    }

    if (repository.type === "openapi") {
      if (!repository.openapi) {
        throw new Error(`OpenAPI repository "${id}" must define "openapi"`);
      }

      repositories[id] = {
        id,
        type: "openapi",
        root,
        roles,
        openapiFile: path.resolve(root, repository.openapi)
      };
      continue;
    }

    if (repository.type === "java") {
      repositories[id] = {
        id,
        type: "java",
        root,
        roles,
        sourceDirs: (repository.sourceDirs ?? ["."]).map((dir) =>
          path.resolve(root, dir)
        ),
        frameworks: requireJavaFrameworks(id, repository.frameworks),
        scipIndexFile: repository.scipIndex
          ? path.resolve(root, repository.scipIndex)
          : undefined,
        scipFreshness: resolveScipFreshness(id, root, repository.scipIndex, repository.scipFreshness)
      };
      continue;
    }

    const unsupported = repository as { type?: string };
    throw new Error(
      `Unsupported repository type "${unsupported.type ?? "<missing>"}" for "${id}"`
    );
  }

  return {
    configFile: absoluteConfig,
    repositories,
    relations,
    rules: raw.rules
  };
}
