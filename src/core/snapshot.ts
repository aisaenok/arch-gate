import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { canonicalJson } from "./canonical.js";
import { FACT_DEFINITIONS, isKnownFactKind } from "./facts.js";
import type {
  AnalysisDiagnostic, ArchitectureModel, CoverageGap, EvaluationResult, Fact,
  FactEvidence, RepositoryRelation, ResolvedRepository, RuleDefinition, Violation
} from "./model.js";

export interface SnapshotRepository {
  id: string;
  type: ResolvedRepository["type"];
  roles: string[];
  configuration: Record<string, string | string[] | boolean | null>;
}

export interface ArchitectureSnapshot {
  version: 1;
  repositories: SnapshotRepository[];
  relations: RepositoryRelation[];
  rules: RuleDefinition[];
  facts: Fact[];
  evidence: FactEvidence[];
  violations: Violation[];
  gaps: CoverageGap[];
  diagnostics: AnalysisDiagnostic[];
}

export interface Counted<T> {
  value: T;
  count: number;
}

export interface MultisetDelta<T> {
  added: Counted<T>[];
  removed: Counted<T>[];
}

export interface EvidenceDelta {
  added: FactEvidence[];
  removed: FactEvidence[];
  changed: { before: FactEvidence; after: FactEvidence }[];
}

export interface ArchitectureDiff {
  version: 1;
  status: "complete" | "partial";
  facts: MultisetDelta<Fact>;
  repositories: MultisetDelta<SnapshotRepository>;
  relations: MultisetDelta<RepositoryRelation>;
  rules: MultisetDelta<RuleDefinition>;
  violations: MultisetDelta<Violation>;
  violationComparison: "comparable" | "incomparable";
  evidence: EvidenceDelta;
  coverage: { before: string[]; after: string[] };
  gaps: MultisetDelta<CoverageGap>;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted<T>(items: readonly T[]): T[] {
  return items.map(value => ({ value, key: canonicalJson(value) }))
    .sort((a, b) => compareStrings(a.key, b.key)).map(item => item.value);
}

function repositorySnapshot(repository: ResolvedRepository): SnapshotRepository {
  const { id, type, root } = repository;
  const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const paths = (files: string[]) => files.map(relative).sort();
  const configuration: SnapshotRepository["configuration"] = {};
  if (repository.type === "typescript") {
    Object.assign(configuration, {
      sourceDir: relative(repository.sourceDir),
      generatedRuntimeDirs: paths(repository.generatedRuntimeDirs),
      allowDirectHttpDirs: paths(repository.allowDirectHttpDirs),
      allowManualContractTypeDirs: paths(repository.allowManualContractTypeDirs),
      httpModules: [...repository.httpModules].sort()
    });
  } else if (repository.type === "java") {
    Object.assign(configuration, {
      sourceDirs: paths(repository.sourceDirs),
      frameworks: [...repository.frameworks].sort()
    });
  } else {
    configuration.openapiFile = relative(repository.openapiFile);
  }
  if (repository.type !== "openapi") {
    configuration.scipIndexConfigured = !!repository.scipIndexFile;
    configuration.scipFreshnessConfigured = !!repository.scipFreshness;
    if (repository.scipFreshness) {
      configuration.scipFreshnessInputs = paths(repository.scipFreshness.inputPaths);
    }
  }
  return { id, type, roles: [...repository.roles].sort(), configuration };
}

export function createSnapshot(
  model: ArchitectureModel, rules: RuleDefinition[], result: EvaluationResult
): ArchitectureSnapshot {
  if (result.baseline) throw new Error("snapshot requires raw violations before baseline");
  return {
    version: 1,
    repositories: sorted(Object.values(model.repositories).map(repositorySnapshot)),
    relations: sorted(model.relations),
    rules: sorted(rules),
    facts: sorted(model.facts),
    evidence: sorted(model.evidence),
    violations: sorted(result.violations),
    gaps: sorted(result.gaps),
    diagnostics: sorted(result.diagnostics ?? [])
  };
}

function evidenceKey(item: FactEvidence): string {
  return canonicalJson([item.repositoryId, item.producer, item.factKind]);
}

export function snapshotCoverage(snapshot: ArchitectureSnapshot): string[] {
  const issues = new Set<string>();
  const evidence = new Map(snapshot.evidence.map(item => [evidenceKey(item), item]));
  for (const repo of snapshot.repositories) {
    for (const [factKind, definition] of Object.entries(FACT_DEFINITIONS)) {
      if (definition.producer !== repo.type) continue;
      const key = canonicalJson([repo.id, repo.type, factKind]);
      const item = evidence.get(key);
      if (!item) issues.add(`${repo.id}/${factKind}: missing evidence`);
      else if (item.status !== "complete") issues.add(`${repo.id}/${factKind}: ${item.status}`);
    }
  }
  for (const item of snapshot.evidence) {
    if (item.status !== "complete") issues.add(`${item.repositoryId}/${item.factKind}: ${item.status}`);
  }
  for (const gap of snapshot.gaps) {
    issues.add(`${gap.rule}/${gap.repositoryId ?? "*"}/${gap.fact}: ${gap.message}`);
  }
  for (const diagnostic of snapshot.diagnostics) {
    if (diagnostic.code === "scip-freshness") issues.add(diagnostic.message);
  }
  return [...issues].sort();
}

function count<T>(items: readonly T[], identity: (value: T) => string): Map<string, Counted<T>> {
  const counts = new Map<string, Counted<T>>();
  for (const value of sorted(items)) {
    const key = identity(value);
    const previous = counts.get(key);
    if (previous) previous.count++;
    else counts.set(key, { value, count: 1 });
  }
  return counts;
}

function multiset<T>(
  before: readonly T[], after: readonly T[], identity: (value: T) => string = canonicalJson
): MultisetDelta<T> {
  const left = count(before, identity);
  const right = count(after, identity);
  const added: Counted<T>[] = [];
  const removed: Counted<T>[] = [];
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(key);
    const b = right.get(key);
    const change = (b?.count ?? 0) - (a?.count ?? 0);
    if (change > 0) added.push({ value: b!.value, count: change });
    if (change < 0) removed.push({ value: a!.value, count: -change });
  }
  return { added, removed };
}

function evidenceDiff(before: FactEvidence[], after: FactEvidence[]): EvidenceDelta {
  const left = new Map(before.map(item => [evidenceKey(item), item]));
  const right = new Map(after.map(item => [evidenceKey(item), item]));
  const result: EvidenceDelta = { added: [], removed: [], changed: [] };
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(key);
    const b = right.get(key);
    if (!a) result.added.push(b!);
    else if (!b) result.removed.push(a);
    else if (canonicalJson(a) !== canonicalJson(b)) result.changed.push({ before: a, after: b });
  }
  return result;
}

function changed<T>(delta: MultisetDelta<T>): boolean {
  return delta.added.length !== 0 || delta.removed.length !== 0;
}

export function diffSnapshots(before: ArchitectureSnapshot, after: ArchitectureSnapshot): ArchitectureDiff {
  const coverage = { before: snapshotCoverage(before), after: snapshotCoverage(after) };
  const status = coverage.before.length || coverage.after.length ? "partial" : "complete";
  const repositories = multiset(before.repositories, after.repositories);
  const relations = multiset(before.relations, after.relations);
  const rules = multiset(before.rules, after.rules);
  const violationComparison = status === "partial" || changed(repositories) || changed(relations) || changed(rules)
    ? "incomparable" : "comparable";
  return {
    version: 1, status,
    facts: multiset(before.facts, after.facts),
    repositories, relations, rules,
    violations: multiset(before.violations, after.violations, item => canonicalJson([item.rule, item.fingerprint])),
    violationComparison,
    evidence: evidenceDiff(before.evidence, after.evidence),
    coverage,
    gaps: multiset(before.gaps, after.gaps)
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}
function primitive(value: unknown): boolean {
  return value === null || ["string", "boolean"].includes(typeof value) ||
    (typeof value === "number" && Number.isFinite(value));
}

export function parseSnapshot(text: string): ArchitectureSnapshot {
  const raw: unknown = JSON.parse(text);
  if (!record(raw) || raw.version !== 1) throw new Error("unsupported architecture snapshot version");
  for (const field of ["repositories", "relations", "rules", "facts", "evidence", "violations", "gaps", "diagnostics"]) {
    if (!Array.isArray(raw[field])) throw new Error(`invalid snapshot ${field}`);
  }
  const snapshot = raw as unknown as ArchitectureSnapshot;
  const ids = new Set<string>();
  for (const repo of snapshot.repositories) {
    if (!record(repo) || !nonempty(repo.id) || !["typescript", "java", "openapi"].includes(repo.type) ||
      !strings(repo.roles) || !record(repo.configuration) ||
      !Object.values(repo.configuration).every(value => primitive(value) || strings(value)) ||
      ids.has(repo.id)) throw new Error("invalid snapshot repository");
    ids.add(repo.id);
  }
  for (const relation of snapshot.relations) {
    if (!record(relation) || !nonempty(relation.type) || !ids.has(relation.from) || !ids.has(relation.to)) {
      throw new Error("invalid snapshot relation");
    }
  }
  for (const rule of snapshot.rules) {
    if (!record(rule) || !nonempty(rule.id) || !record(rule.select) || !nonempty(rule.select.fact) ||
      !isKnownFactKind(rule.select.fact) || !Array.isArray(rule.assert) || !rule.assert.every(record)) {
      throw new Error("invalid snapshot rule");
    }
  }
  for (const fact of snapshot.facts) {
    if (!record(fact) || !nonempty(fact.kind) || !isKnownFactKind(fact.kind) ||
      typeof fact.repositoryId !== "string" || !ids.has(fact.repositoryId) ||
      !Object.values(fact).every(primitive)) throw new Error("invalid snapshot fact");
  }
  const evidenceKeys = new Set<string>();
  for (const item of snapshot.evidence) {
    if (!record(item) || !ids.has(item.repositoryId) || !nonempty(item.factKind) || !isKnownFactKind(item.factKind) ||
      item.producer !== FACT_DEFINITIONS[item.factKind].producer ||
      !["complete", "partial", "unavailable"].includes(item.status) ||
      (item.message !== undefined && typeof item.message !== "string")) throw new Error("invalid snapshot evidence");
    const key = evidenceKey(item);
    if (evidenceKeys.has(key)) throw new Error("duplicate snapshot evidence");
    evidenceKeys.add(key);
  }
  for (const violation of snapshot.violations) {
    if (!record(violation) || !nonempty(violation.rule) || typeof violation.message !== "string" ||
      typeof violation.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(violation.fingerprint)) {
      throw new Error("invalid snapshot violation fingerprint");
    }
  }
  for (const gap of snapshot.gaps) {
    if (!record(gap) || !nonempty(gap.rule) || !nonempty(gap.fact) || typeof gap.message !== "string") {
      throw new Error("invalid snapshot gap");
    }
  }
  for (const diagnostic of snapshot.diagnostics) {
    if (!record(diagnostic) || !nonempty(diagnostic.code) || typeof diagnostic.message !== "string") {
      throw new Error("invalid snapshot diagnostic");
    }
  }
  return snapshot;
}

export async function readSnapshot(file: string): Promise<ArchitectureSnapshot> {
  return parseSnapshot(await readFile(file, "utf8"));
}

export async function writeSnapshot(file: string, snapshot: ArchitectureSnapshot): Promise<void> {
  const text = JSON.stringify(JSON.parse(canonicalJson(snapshot)), null, 2) + "\n";
  parseSnapshot(text);
  await writeFile(file, text, { flag: "wx" });
}
