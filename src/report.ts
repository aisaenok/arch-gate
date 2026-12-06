import type {
  EvaluationResult,
  OutputFormat
} from "./core/model.js";

export function report(
  result: EvaluationResult,
  format: OutputFormat
): void {
  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.status === "pass",
          status: result.status,
          violations: result.violations,
          baseline: result.baseline,
          gaps: result.gaps,
          diagnostics: result.diagnostics ?? []
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (result.status === "pass") {
    console.log("Architecture Gate: PASS");
  } else if (result.status === "fail") {
    console.error(
      `Architecture Gate: FAIL (${result.violations.length} violation${result.violations.length === 1 ? "" : "s"})`
    );
  } else {
    console.error(
      `Architecture Gate: PARTIAL (${result.gaps.length} evidence gap${result.gaps.length === 1 ? "" : "s"})`
    );
  }

  for (const violation of result.violations) {
    console.error(`\n${violation.rule}: ${violation.message}`);
    if (violation.source) {
      console.error(`Source: ${violation.source}`);
    }
    if (violation.target) {
      console.error(`Target: ${violation.target}`);
    }
    for (const [key, value] of Object.entries(
      violation.details ?? {}
    )) {
      console.error(`${key}: ${value}`);
    }
  }

  if (result.baseline) {
    console.log(`Baseline: ${result.baseline.accepted.length} accepted, ${result.baseline.unused.reduce((n, entry) => n + entry.count, 0)} unused violation(s)`);
    for (const violation of result.baseline.accepted) {
      console.log(`- ACCEPTED ${violation.rule}: ${violation.source ?? "(no source)"}${violation.target ? " -> " + violation.target : ""}`);
    }
    for (const entry of result.baseline.unused) {
      console.log(`- UNUSED ${entry.rule}: ${entry.source ?? "(no source)"} (${entry.count})`);
    }
  }

  if (result.gaps.length > 0) {
    console.error("\nEvidence gaps:");
    for (const gap of result.gaps) {
      const repository = gap.repositoryId
        ? ` [${gap.repositoryId}]`
        : "";
      console.error(
        `- ${gap.rule}: ${gap.fact}${repository}: ${gap.message}`
      );
    }
  }

  const diagnostics = result.diagnostics ?? [];
  if (diagnostics.length > 0) {
    console.error("\nDiagnostics:");
    for (const diagnostic of diagnostics) {
      const repository = diagnostic.repositoryId
        ? ` [${diagnostic.repositoryId}]`
        : "";
      console.error(
        `- ${diagnostic.severity.toUpperCase()} ${diagnostic.code}${repository}: ${diagnostic.message}`
      );
      for (const [key, value] of Object.entries(
        diagnostic.details ?? {}
      )) {
        console.error(`  ${key}: ${value}`);
      }
    }
  }
}
