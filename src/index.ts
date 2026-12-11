#!/usr/bin/env node
import path from "node:path";
import { loadIntent } from "./analyzers/intent.js";
import { loadConfig } from "./config/load.js";
import { runCiCheck } from "./ci/check.js";
import { runCheck, runPlan, runSnapshot, explainRule } from "./engine.js";
import { report } from "./report.js";
import { applyBaseline, createBaseline, readBaseline, writeBaseline, pruneBaseline } from "./core/baseline.js";
import { generateFreshScipIndex } from "./scip/freshness.js";
import { diffSnapshots, readSnapshot, snapshotCoverage, writeSnapshot } from "./core/snapshot.js";
import { analyzeImpact, type ImpactNode } from "./core/impact.js";
import type {
  EvaluationResult,
  OutputFormat
} from "./core/model.js";

interface CliOptions {
  command: "check" | "plan";
  configFile: string;
  intentFile?: string;
  format: OutputFormat;
  baselineFile?: string;
}

function usage(): never {
  console.error(
    `Usage:\n  arch-gate check --config <file> [--format text|json] [--baseline <file>]\n  arch-gate ci-check --config <file> --manifest <file> [--baseline <file>]\n  arch-gate plan <intent.json> --config <file> [--format text|json]\n  arch-gate baseline create --config <file> --output <file>\n  arch-gate baseline prune --config <file> --output <file>\n  arch-gate snapshot --config <file> --output <file>\n  arch-gate diff --before <file> --after <file> [--format text|json]\n  arch-gate impact --before <file> --after <file> [--format text|json]\n  arch-gate explain --config <file> --rule <id> [--format text|json]\n  arch-gate scip-index --config <file> --repository <id> -- <indexer> [args...]`
  );
  process.exit(2);
}

function parseArgs(argv: string[]): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "plan") usage();

  let configFile: string | undefined;
  let intentFile: string | undefined;
  let format: OutputFormat = "text";
  let baselineFile: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--config") {
      configFile = rest[++i];
    } else if (arg === "--baseline" && command === "check" && !baselineFile) {
      baselineFile = rest[++i];
      if (!baselineFile || baselineFile.startsWith("--")) usage();
    } else if (arg === "--format") {
      const value = rest[++i];
      if (value !== "text" && value !== "json") usage();
      format = value;
    } else if (
      command === "plan" &&
      !arg.startsWith("-") &&
      !intentFile
    ) {
      intentFile = arg;
    } else {
      usage();
    }
  }

  if (!configFile || (command === "plan" && !intentFile)) {
    usage();
  }

  return { command, configFile, intentFile, format, baselineFile };
}

function exitCode(result: EvaluationResult): number {
  if (result.status === "pass") return 0;
  if (result.status === "fail") return 1;
  return 3;
}

async function indexCommand(argv: string[]): Promise<void> {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) usage();
  const options = argv.slice(0, separator);
  let configFile: string | undefined;
  let repositoryId: string | undefined;
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1];
    if (!value) usage();
    if (options[i] === "--config" && !configFile) configFile = value;
    else if (options[i] === "--repository" && !repositoryId) repositoryId = value;
    else usage();
  }
  if (!configFile || !repositoryId) usage();
  const config = await loadConfig(configFile);
  const repository = config.repositories[repositoryId];
  if (!repository || (repository.type !== "java" && repository.type !== "typescript")) {
    throw new Error(`Repository "${repositoryId}" is not a configured SCIP source repository`);
  }
  await generateFreshScipIndex(repository, argv.slice(separator + 1));
  console.log(`SCIP index and freshness manifest generated for "${repositoryId}"`);
}

async function baselineCommand(argv: string[]): Promise<void> {
  const [action, ...options] = argv;
  if (action !== "create" && action !== "prune") usage();
  let configFile: string | undefined;
  let output: string | undefined;
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1];
    if (!value || value.startsWith("--")) usage();
    if (options[i] === "--config" && !configFile) configFile = value;
    else if (options[i] === "--output" && !output) output = value;
    else usage();
  }
  if (!configFile || !output) usage();
  const config = await loadConfig(configFile);
  if (path.resolve(output) === config.configFile) throw new Error("baseline output must not overwrite config");
  const existing = action === "prune" ? await readBaseline(output) : undefined;
  const result = await runCheck(config);
  if (result.gaps.length > 0) {
    report(result, "text");
    throw new Error("cannot create or prune baseline with incomplete evidence");
  }
  const baseline = existing ? pruneBaseline(existing, result) : createBaseline(result);
  await writeBaseline(output, baseline, action === "prune");
  console.log(`Baseline ${action === "create" ? "created" : "pruned"}: ${baseline.entries.reduce((n, entry) => n + entry.count, 0)} accepted violation(s)`);
}

function namedOptions(argv: string[], allowed: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!;
    const value = argv[i + 1];
    if (!allowed.includes(key) || values.has(key) || !value || value.startsWith("--")) usage();
    values.set(key, value);
  }
  return values;
}

async function snapshotCommand(argv: string[]): Promise<void> {
  const options = namedOptions(argv, ["--config", "--output"]);
  const configFile = options.get("--config");
  const output = options.get("--output");
  if (!configFile || !output) usage();
  const config = await loadConfig(configFile);
  const snapshot = await runSnapshot(config);
  await writeSnapshot(output, snapshot);
  const issues = snapshotCoverage(snapshot);
  console.log(`Snapshot: ${snapshot.facts.length} fact(s), ${snapshot.violations.length} raw violation(s); ${issues.length ? "PARTIAL" : "COMPLETE"}`);
  for (const issue of issues) console.error(issue);
  process.exitCode = issues.length ? 3 : 0;
}

async function diffCommand(argv: string[]): Promise<void> {
  const options = namedOptions(argv, ["--before", "--after", "--format"]);
  const beforeFile = options.get("--before");
  const afterFile = options.get("--after");
  const format = options.get("--format") ?? "text";
  if (!beforeFile || !afterFile || (format !== "text" && format !== "json")) usage();
  const [before, after] = await Promise.all([readSnapshot(beforeFile), readSnapshot(afterFile)]);
  const diff = diffSnapshots(before, after);
  if (format === "json") {
    console.log(JSON.stringify(diff, null, 2));
  } else {
    console.log(`Architecture Diff: ${diff.status.toUpperCase()}`);
    console.log("Violation comparison: " + diff.violationComparison.toUpperCase());
    if (diff.status === "partial" || diff.violationComparison === "incomparable") {
      console.log("Observed deltas are not proof of resolved violations.");
    }
    for (const key of ["repositories", "relations", "rules", "facts", "violations", "gaps"] as const) {
      const delta = diff[key];
      const sum = (items: readonly { count: number }[]) => items.reduce((n, item) => n + item.count, 0);
      console.log(`${key}: +${sum(delta.added)} -${sum(delta.removed)}`);
      for (const item of delta.added) console.log(`  +${item.count} ${JSON.stringify(item.value)}`);
      for (const item of delta.removed) console.log(`  -${item.count} ${JSON.stringify(item.value)}`);
    }
    console.log(`evidence: +${diff.evidence.added.length} -${diff.evidence.removed.length} ~${diff.evidence.changed.length}`);
    for (const item of diff.evidence.added) console.log("  + " + JSON.stringify(item));
    for (const item of diff.evidence.removed) console.log("  - " + JSON.stringify(item));
    for (const item of diff.evidence.changed) console.log("  ~ " + JSON.stringify(item));
    for (const side of ["before", "after"] as const) {
      for (const issue of diff.coverage[side]) console.log(`coverage (${side}): ${issue}`);
    }
  }
  process.exitCode = diff.status === "partial" ? 3 : 0;
}

function impactNodeLabel(node: ImpactNode): string {
  const name = node.kind === "file" ? node.path : node.kind === "operation" ? node.operationKey : node.name;
  return `${node.repositoryId}:${node.kind}:${name}`;
}

async function impactCommand(argv: string[]): Promise<void> {
  const options = namedOptions(argv, ["--before", "--after", "--format"]);
  const beforeFile = options.get("--before");
  const afterFile = options.get("--after");
  const format = options.get("--format") ?? "text";
  if (!beforeFile || !afterFile || (format !== "text" && format !== "json")) usage();
  const [before, after] = await Promise.all([readSnapshot(beforeFile), readSnapshot(afterFile)]);
  const impact = analyzeImpact(before, after);
  if (format === "json") {
    console.log(JSON.stringify(impact, null, 2));
  } else {
    console.log(`Architecture Impact: ${impact.status.toUpperCase()} (potential impact)`);
    console.log("Affected repositories: " + (impact.affectedRepositories.join(", ") || "(none observed)"));
    for (const seed of impact.seeds) {
      console.log(`Changed ${impactNodeLabel(seed.node)}: +${seed.added.reduce((n, item) => n + item.count, 0)} -${seed.removed.reduce((n, item) => n + item.count, 0)} facts`);
    }
    for (const side of ["before", "after"] as const) {
      console.log(`Impact (${side} snapshot):`);
      for (const witness of impact[side]) {
        if (!witness.via) continue;
        const reason = witness.via.reason;
        const label = reason.kind === "policy-match" ? `policy-match ${reason.ruleId}` : reason.kind;
        console.log(`  ${impactNodeLabel(witness.via.from)} -> ${impactNodeLabel(witness.node)} [${label}; distance ${witness.distance}]`);
      }
      for (const issue of impact.coverage[side]) console.log(`coverage (${side}): ${issue}`);
    }
    for (const limitation of impact.limitations) console.log(limitation);
  }
  process.exitCode = impact.status === "partial" ? 3 : 0;
}

async function explainCommand(argv: string[]): Promise<void> {
  const options = namedOptions(argv, ["--config", "--rule", "--format"]);
  const configFile = options.get("--config");
  const rule = options.get("--rule");
  const format = options.get("--format") ?? "text";
  if (!configFile || !rule || (format !== "text" && format !== "json")) usage();
  const explanation = await explainRule(await loadConfig(configFile), rule);
  const { result, trace } = explanation;
  if (format === "json") {
    console.log(JSON.stringify(explanation, null, 2));
  } else {
    console.log(`Architecture Explain: ${trace.rule.id} — ${trace.rule.description}`);
    console.log(`Raw gate status: ${result.status.toUpperCase()}`);
    console.log(`Selector: ${JSON.stringify(trace.rule.select)}; selected facts: ${trace.selectedFactCount}`);
    console.log("Selector evidence: " + JSON.stringify(trace.selectorEvidence));
    for (const gap of trace.selectorGaps) console.log("Selector gap: " + gap.message);
    for (const decision of trace.decisions) {
      console.log(`${decision.status.toUpperCase()} assertion #${decision.assertionIndex + 1}: ${JSON.stringify(decision.assertion)}`);
      console.log("  Fact: " + JSON.stringify(decision.fact));
      console.log("  Actual: " + (JSON.stringify(decision.actualValue) ?? "(absent)"));
      if (decision.proof) console.log("  Proof: " + JSON.stringify(decision.proof));
      for (const gap of decision.gaps) console.log("  Gap: " + gap.message);
      if (decision.violation) console.log("  Violation fingerprint: " + decision.violation.fingerprint);
    }
    for (const gap of result.gaps.filter(gap => gap.rule === "SCIP_FRESHNESS")) console.log("Freshness gap: " + gap.message);
  }
  process.exitCode = exitCode(result);
}

async function ciCheckCommand(argv: string[]): Promise<void> {
  const options = namedOptions(argv, ["--config", "--manifest", "--baseline"]);
  const config = options.get("--config");
  const manifest = options.get("--manifest");
  if (!config || !manifest) usage();
  const result = await runCiCheck(config, manifest, options.get("--baseline"));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = exitCode(result.result);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "ci-check") {
    await ciCheckCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "explain") {
    await explainCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "impact") {
    await impactCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "snapshot") {
    await snapshotCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "diff") {
    await diffCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "baseline") {
    await baselineCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "scip-index") {
    await indexCommand(argv.slice(1));
    return;
  }
  const options = parseArgs(argv);
  const config = await loadConfig(options.configFile);

  const baseline = options.baselineFile ? await readBaseline(options.baselineFile) : undefined;
  const rawResult =
    options.command === "check"
      ? await runCheck(config)
      : await runPlan(
          config,
          await loadIntent(path.resolve(options.intentFile!))
        );

  const result = baseline ? applyBaseline(rawResult, baseline) : rawResult;
  report(result, options.format);
  process.exitCode = exitCode(result);
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : String(error);
  console.error(`Architecture Gate error: ${message}`);
  process.exitCode = 2;
});
