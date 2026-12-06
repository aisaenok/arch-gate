import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import type {
  BaselineEntry, EvaluationResult, Fact, RuleCondition, RuleDefinition,
  RuleScope, Violation, ViolationBaseline
} from "./model.js";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function violationFingerprint(
  rule: RuleDefinition,
  condition: RuleCondition,
  fact: Fact,
  scope: RuleScope,
  topology: unknown,
  details?: Record<string, string>
): string {
  const { message: _message, ...assertion } = condition;
  const normalizedDetails = details ? Object.fromEntries(
    Object.entries(details).map(([key, value]) => [
      key,
      ["relatedRepositories", "matchingRepositories", "missingRepositories"].includes(key)
        ? value.split(",").sort().join(",")
        : value
    ])
  ) : undefined;
  const identity = {
    version: 1,
    rule: rule.id,
    scope,
    select: rule.select,
    assertion,
    fact,
    topology,
    details: normalizedDetails
  };
  return createHash("sha256").update(JSON.stringify(canonical(identity))).digest("hex");
}

function requireComplete(result: EvaluationResult): void {
  if (result.gaps.length > 0 || result.status === "partial") {
    throw new Error("cannot create or prune baseline with incomplete evidence");
  }
}

function validFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function key(entry: Pick<BaselineEntry, "rule" | "fingerprint">): string {
  return JSON.stringify([entry.rule, entry.fingerprint]);
}

function sorted(entries: BaselineEntry[]): BaselineEntry[] {
  return entries.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

export function createBaseline(result: EvaluationResult): ViolationBaseline {
  requireComplete(result);
  const entries = new Map<string, BaselineEntry>();
  for (const violation of result.violations) {
    if (!validFingerprint(violation.fingerprint)) {
      throw new Error(`violation "${violation.rule}" has no valid fingerprint`);
    }
    const entry: BaselineEntry = {
      fingerprint: violation.fingerprint,
      rule: violation.rule,
      source: violation.source,
      target: violation.target,
      count: 1
    };
    const previous = entries.get(key(entry));
    if (previous) previous.count++;
    else entries.set(key(entry), entry);
  }
  return { version: 1, entries: sorted([...entries.values()]) };
}

export function parseBaseline(text: string): ViolationBaseline {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object") throw new Error("invalid baseline");
  const { version, entries } = raw as Partial<ViolationBaseline>;
  if (version !== 1 || !Array.isArray(entries)) throw new Error("invalid baseline version or entries");
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || !validFingerprint(entry.fingerprint) ||
        typeof entry.rule !== "string" || !entry.rule.trim() ||
        !Number.isSafeInteger(entry.count) || entry.count <= 0 ||
        (entry.source !== undefined && typeof entry.source !== "string") ||
        (entry.target !== undefined && typeof entry.target !== "string")) {
      throw new Error("invalid baseline entry");
    }
    const id = key(entry);
    if (seen.has(id)) throw new Error("duplicate baseline entry");
    seen.add(id);
  }
  return { version: 1, entries: sorted(entries.map(entry => ({
    fingerprint: entry.fingerprint, rule: entry.rule, source: entry.source,
    target: entry.target, count: entry.count
  }))) };
}

export async function readBaseline(file: string): Promise<ViolationBaseline> {
  return parseBaseline(await readFile(file, "utf8"));
}

export async function writeBaseline(file: string, baseline: ViolationBaseline, replace = false): Promise<void> {
  const content = JSON.stringify(baseline, null, 2) + "\n";
  if (!replace) {
    await writeFile(file, content, { flag: "wx" });
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function applyBaseline(result: EvaluationResult, baseline: ViolationBaseline): EvaluationResult {
  const remaining = new Map(baseline.entries.map(entry => [key(entry), { ...entry }]));
  const accepted: Violation[] = [];
  const violations: Violation[] = [];

  for (const violation of result.violations) {
    const entry = validFingerprint(violation.fingerprint)
      ? remaining.get(key({ rule: violation.rule, fingerprint: violation.fingerprint }))
      : undefined;
    if (entry && entry.count > 0) {
      entry.count--;
      accepted.push(violation);
    } else {
      violations.push(violation);
    }
  }
  const unused = sorted([...remaining.values()].filter(entry => entry.count > 0));
  return {
    ...result,
    status: violations.length > 0 ? "fail" : result.gaps.length > 0 || result.status === "partial" ? "partial" : "pass",
    violations,
    baseline: { accepted, unused }
  };
}

export function pruneBaseline(baseline: ViolationBaseline, result: EvaluationResult): ViolationBaseline {
  requireComplete(result);
  const applied = applyBaseline(result, baseline);
  return createBaseline({ ...applied, violations: applied.baseline!.accepted });
}
