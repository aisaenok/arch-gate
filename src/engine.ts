import { analyzeIntent } from "./analyzers/intent.js";
import { analyzeJavaRepository } from "./analyzers/java.js";
import { analyzeOpenApiRepository } from "./analyzers/openapi.js";
import { analyzeTypeScriptRepository } from "./analyzers/typescript.js";
import { evaluateRules } from "./core/engine.js";
import { createSnapshot, type ArchitectureSnapshot } from "./core/snapshot.js";
import {
  loadScipWorkspace
} from "./scip/input.js";
import type {
  AnalysisDiagnostic,
  AnalysisResult,
  ArchitectureIntent,
  ArchitectureModel,
  Fact,
  FactEvidence,
  ResolvedGateConfig,
  EvaluationResult,
  EvaluationTrace,
  RuleTrace
} from "./core/model.js";

export interface BuildModelOptions {
  analyzeTypeScript?: boolean;
  extraAnalysis?: AnalysisResult;
}

export async function buildArchitectureModel(
  config: ResolvedGateConfig,
  options: BuildModelOptions = {}
): Promise<ArchitectureModel> {
  const analyzeTypeScript = options.analyzeTypeScript ?? true;
  const facts: Fact[] = [...(options.extraAnalysis?.facts ?? [])];
  const evidence: FactEvidence[] = [
    ...(options.extraAnalysis?.evidence ?? [])
  ];
  const diagnostics: AnalysisDiagnostic[] = [
    ...(options.extraAnalysis?.diagnostics ?? [])
  ];

  const analyzedRepositories = Object.values(
    config.repositories
  ).filter(
    (repository) =>
      repository.type === "java" ||
      (repository.type === "typescript" &&
        analyzeTypeScript)
  );
  const scipWorkspace =
    await loadScipWorkspace(
      analyzedRepositories
    );

  for (const repository of Object.values(config.repositories)) {
    let analysis: AnalysisResult | undefined;

    if (repository.type === "openapi") {
      analysis = await analyzeOpenApiRepository(repository);
    } else if (
      repository.type === "typescript" &&
      analyzeTypeScript
    ) {
      analysis = await analyzeTypeScriptRepository(
        repository,
        {
          scipIndex:
            scipWorkspace.getIndex(
              repository.id
            ),
          scipWorkspace
        }
      );
    } else if (repository.type === "java") {
      analysis = await analyzeJavaRepository(repository, {
        scipIndex:
          scipWorkspace.getIndex(
            repository.id
          ),
        scipWorkspace
      });
    }

    if (analysis) {
      const issue = scipWorkspace.getInputIssue(repository.id);
      if (issue) {
        diagnostics.push({
          severity: "warning",
          code: "scip-freshness",
          repositoryId: repository.id,
          message: issue
        });
        if (repository.type === "typescript") {
          analysis.facts = analysis.facts.filter((fact) => fact.kind === "type-declaration");
        }
        analysis.evidence = analysis.evidence.map((item) =>
          item.factKind === "type-declaration" ? item : { ...item, status: "partial", message: issue }
        );
      }
      facts.push(...analysis.facts);
      evidence.push(...analysis.evidence);
      diagnostics.push(...(analysis.diagnostics ?? []));
    }
  }

  return {
    repositories: config.repositories,
    relations: config.relations,
    facts,
    evidence,
    diagnostics
  };
}

function includeFreshnessGaps(result: EvaluationResult): EvaluationResult {
  const freshnessGaps = (result.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.code === "scip-freshness")
    .map((diagnostic) => ({
      rule: "SCIP_FRESHNESS",
      fact: "scip-index",
      repositoryId: diagnostic.repositoryId,
      message: diagnostic.message
    }));
  if (freshnessGaps.length === 0) return result;
  return {
    ...result,
    status: result.status === "fail" ? "fail" : "partial",
    gaps: [...result.gaps, ...freshnessGaps]
  };
}

export async function explainRule(config: ResolvedGateConfig, ruleId: string): Promise<EvaluationTrace> {
  const rule = config.rules.find(candidate => candidate.id === ruleId);
  if (!rule || rule.scope === "plan") throw new Error(`Unknown check rule "${ruleId}"`);
  const model = await buildArchitectureModel(config);
  let trace: RuleTrace | undefined;
  const result = includeFreshnessGaps(evaluateRules(model, config.rules, "check", value => { trace = value; }, ruleId));
  if (!trace) throw new Error(`No evaluation trace for rule "${ruleId}"`);
  return { result, trace };
}

export async function runSnapshot(config: ResolvedGateConfig): Promise<ArchitectureSnapshot> {
  const model = await buildArchitectureModel(config);
  const result = includeFreshnessGaps(evaluateRules(model, config.rules, "check"));
  return createSnapshot(model, config.rules, result);
}

export async function runCheck(
  config: ResolvedGateConfig
): Promise<EvaluationResult> {
  const model = await buildArchitectureModel(config);
  return includeFreshnessGaps(evaluateRules(model, config.rules, "check"));
}

export async function runPlan(
  config: ResolvedGateConfig,
  intent: ArchitectureIntent
): Promise<EvaluationResult> {
  const model = await buildArchitectureModel(config, {
    analyzeTypeScript: false,
    extraAnalysis: analyzeIntent(intent)
  });

  return includeFreshnessGaps(evaluateRules(model, config.rules, "plan"));
}
