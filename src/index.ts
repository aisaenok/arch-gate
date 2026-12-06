#!/usr/bin/env node
import path from "node:path";
import { loadIntent } from "./analyzers/intent.js";
import { loadConfig } from "./config/load.js";
import { runCheck, runPlan } from "./engine.js";
import { report } from "./report.js";
import { generateFreshScipIndex } from "./scip/freshness.js";
import type {
  EvaluationResult,
  OutputFormat
} from "./core/model.js";

interface CliOptions {
  command: "check" | "plan";
  configFile: string;
  intentFile?: string;
  format: OutputFormat;
}

function usage(): never {
  console.error(
    `Usage:\n  arch-gate check --config <file> [--format text|json]\n  arch-gate plan <intent.json> --config <file> [--format text|json]\\n  arch-gate scip-index --config <file> --repository <id> -- <indexer> [args...]`
  );
  process.exit(2);
}

function parseArgs(argv: string[]): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "plan") usage();

  let configFile: string | undefined;
  let intentFile: string | undefined;
  let format: OutputFormat = "text";

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--config") {
      configFile = rest[++i];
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

  return { command, configFile, intentFile, format };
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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "scip-index") {
    await indexCommand(argv.slice(1));
    return;
  }
  const options = parseArgs(argv);
  const config = await loadConfig(options.configFile);

  const result =
    options.command === "check"
      ? await runCheck(config)
      : await runPlan(
          config,
          await loadIntent(path.resolve(options.intentFile!))
        );

  report(result, options.format);
  process.exitCode = exitCode(result);
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : String(error);
  console.error(`Architecture Gate error: ${message}`);
  process.exitCode = 2;
});
