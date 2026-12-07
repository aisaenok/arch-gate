import type {
  ArchitectureModel,
  CoverageGap,
  ConditionProof,
  RuleTrace,
  EvaluationResult,
  Fact,
  RuleCondition,
  RuleDefinition,
  RuleScope,
  RuleSelector,
  Violation
} from "./model.js";
import {
  evaluateCondition,
  relatedMemberMatches
} from "./conditions.js";
import {
  FACT_DEFINITIONS,
  isKnownFactKind
} from "./facts.js";
import {
  relatedRepositoryIds,
  repositoryRelationDescription
} from "./relations.js";
import { selectFacts } from "./selectors.js";
import { violationFingerprint } from "./baseline.js";

type ConditionStatus = "pass" | "fail" | "partial";

interface ConditionEvaluation {
  status: ConditionStatus;
  gaps?: CoverageGap[];
  details?: Record<string, string>;
  proof?: ConditionProof;
}

function ruleApplies(
  rule: RuleDefinition,
  scope: RuleScope
): boolean {
  const ruleScope = rule.scope ?? "both";
  if (!["check", "plan", "both"].includes(ruleScope)) throw new Error(`Rule "${rule.id}" has invalid scope "${ruleScope}"`);
  return ruleScope === "both" || ruleScope === scope;
}

function factField(
  fact: Fact,
  field: string | undefined
): string | undefined {
  if (!field) return undefined;
  const value = fact[field];
  return value === null || value === undefined
    ? undefined
    : String(value);
}

function repositoryIdsForSelector(
  model: ArchitectureModel,
  selector: RuleSelector
): Set<string> | undefined {
  const roles = selector.repositoryRoles ?? [];
  if (
    roles.length === 0 ||
    roles.some((role) => role.field !== "repositoryId")
  ) {
    return undefined;
  }

  return new Set(
    Object.values(model.repositories)
      .filter((repository) =>
        roles.every((role) =>
          repository.roles.includes(role.role)
        )
      )
      .map((repository) => repository.id)
  );
}

// Intent evidence is global; repository analyzers have one expected producer per repository.
function expectedEvidenceRepositories(model: ArchitectureModel, selector: RuleSelector): Set<string> | undefined {
  const roleIds = repositoryIdsForSelector(model, selector);
  if (!isKnownFactKind(selector.fact)) return roleIds;
  const producer = FACT_DEFINITIONS[selector.fact].producer;
  if (producer === "intent") return new Set(["@intent"]);
  return new Set(Object.values(model.repositories)
    .filter(repository => repository.type === producer && (!roleIds || roleIds.has(repository.id)))
    .map(repository => repository.id));
}

function relevantEvidence(model: ArchitectureModel, factKind: string, repositoryIds?: Set<string>) {
  const producer = isKnownFactKind(factKind) ? FACT_DEFINITIONS[factKind].producer : undefined;
  return model.evidence.filter(item => item.factKind === factKind &&
    (!producer || item.producer === producer) &&
    (!repositoryIds || repositoryIds.has(item.repositoryId)));
}

function selectorCoverage(
  model: ArchitectureModel,
  rule: RuleDefinition,
  selector: RuleSelector
): CoverageGap[] {
  const repositoryIds = expectedEvidenceRepositories(model, selector);
  const evidence = relevantEvidence(model, selector.fact, repositoryIds);
  if (repositoryIds?.size === 0 || (!repositoryIds && evidence.length === 0)) {
    return [{
      rule: rule.id, fact: selector.fact,
      message: repositoryIds?.size === 0
        ? `No configured repository matches the producer and roles required by fact "${selector.fact}".`
        : `No analyzer evidence exists for fact "${selector.fact}".`
    }];
  }
  const missing = [...(repositoryIds ?? [])].filter(id => !evidence.some(item => item.repositoryId === id));
  return [
    ...missing.map(id => evidenceGap(model, rule, selector.fact, id)),
    ...evidence.filter(item => item.status !== "complete").map(item => ({
      rule: rule.id, fact: selector.fact, repositoryId: item.repositoryId,
      message: item.message ?? `Evidence for fact "${selector.fact}" is ${item.status}.`
    }))
  ];
}

function baseCoverageGaps(
  model: ArchitectureModel,
  rule: RuleDefinition
): CoverageGap[] {
  return selectorCoverage(
    model,
    rule,
    rule.select
  );
}

function repositoryCannotProduceFact(
  model: ArchitectureModel,
  factKind: string,
  repositoryId: string
): boolean {
  if (!isKnownFactKind(factKind)) return false;

  const producer = FACT_DEFINITIONS[factKind].producer;
  if (producer === "intent") return false;

  const repository = model.repositories[repositoryId];
  return (
    repository !== undefined &&
    repository.type !== producer
  );
}

function evidenceIsComplete(
  model: ArchitectureModel,
  factKind: string,
  repositoryId: string
): boolean {
  if (
    repositoryCannotProduceFact(
      model,
      factKind,
      repositoryId
    )
  ) {
    return true;
  }
  const evidence = relevantEvidence(model, factKind, new Set([repositoryId]));

  return (
    evidence.length > 0 &&
    evidence.every((item) => item.status === "complete")
  );
}

function evidenceGap(
  model: ArchitectureModel,
  rule: RuleDefinition,
  factKind: string,
  repositoryId: string
): CoverageGap {
  const evidence = relevantEvidence(model, factKind, new Set([repositoryId]));

  if (evidence.length === 0) {
    return {
      rule: rule.id,
      fact: factKind,
      repositoryId,
      message:
        `No analyzer evidence exists for fact "${factKind}" in repository "${repositoryId}".`
    };
  }

  const nonComplete = evidence.find(
    (item) => item.status !== "complete"
  );

  return {
    rule: rule.id,
    fact: factKind,
    repositoryId,
    message:
      nonComplete?.message ??
      `Evidence for fact "${factKind}" is incomplete.`
  };
}

function invertStatus(
  status: ConditionStatus,
  not: boolean | undefined
): ConditionStatus {
  if (!not || status === "partial") return status;
  return status === "pass" ? "fail" : "pass";
}

function genericMemberCondition(
  model: ArchitectureModel,
  rule: RuleDefinition,
  fact: Fact,
  condition: RuleCondition,
  trace = false
): ConditionEvaluation | undefined {
  const selector = condition.memberOf;

  if (!selector || selector.repositoryRelation) {
    return undefined;
  }

  const value = fact[condition.field];
  let candidates = selectFacts(model, {
    fact: selector.fact,
    repositoryRoles: selector.repositoryRoles,
    where: selector.where
  });

  let repositoryIds: Set<string> | undefined;
  let proof: ConditionProof | undefined;

  if (selector.repositoryMatch) {
    const currentRepository =
      fact[selector.repositoryMatch.currentField];

    if (typeof currentRepository !== "string") {
      return {
        status: "partial",
        gaps: [
          {
            rule: rule.id,
            fact: selector.fact,
            message:
              `Fact "${fact.kind}" does not contain repository field "${selector.repositoryMatch.currentField}" required by repositoryMatch.`
          }
        ]
      };
    }

    repositoryIds = new Set([currentRepository]);
    candidates = candidates.filter(
      (candidate) =>
        candidate[
          selector.repositoryMatch!.sourceField
        ] === currentRepository
    );
  } else {
    repositoryIds = expectedEvidenceRepositories(model, selector);
  }

  const matches = trace ? candidates.filter(candidate => candidate[selector.field] === value) : undefined;
  const matching = matches ? matches.length > 0 : candidates.some(candidate => candidate[selector.field] === value);
  if (trace) {
    proof = {
      candidateCount: candidates.length,
      matchingFacts: matches,
      matchingRepositories: [...new Set((matches ?? []).map(candidate => String(candidate.repositoryId ?? "")))].filter(Boolean).sort(),
      relatedRepositories: repositoryIds ? [...repositoryIds].sort() : undefined,
      evidence: relevantEvidence(model, selector.fact, repositoryIds)
    };
  }

  if (matching) {
    return {
      status: condition.not ? "fail" : "pass",
      proof
    };
  }

  let unknownRepositories: string[] = [];

  if (repositoryIds) {
    if (repositoryIds.size === 0) {
      return {
        status: "partial",
        proof,
        gaps: [
          {
            rule: rule.id,
            fact: selector.fact,
            message:
              `No configured repository matches the roles required by fact "${selector.fact}".`
          }
        ]
      };
    }

    unknownRepositories = [...repositoryIds].filter(
      (repositoryId) =>
        !evidenceIsComplete(
          model,
          selector.fact,
          repositoryId
        )
    );
  } else {
    const evidence = model.evidence.filter(
      (item) => item.factKind === selector.fact
    );

    if (
      evidence.length === 0 ||
      evidence.some(
        (item) => item.status !== "complete"
      )
    ) {
      const gaps =
        evidence.length === 0
          ? [
              {
                rule: rule.id,
                fact: selector.fact,
                message:
                  `No analyzer evidence exists for fact "${selector.fact}".`
              }
            ]
          : evidence
              .filter(
                (item) => item.status !== "complete"
              )
              .map((item) => ({
                rule: rule.id,
                fact: selector.fact,
                repositoryId: item.repositoryId,
                message:
                  item.message ??
                  `Evidence for fact "${selector.fact}" is ${item.status}.`
              }));

      return {
        status: "partial",
        proof,
        gaps
      };
    }
  }

  if (unknownRepositories.length > 0) {
    return {
      status: "partial",
      proof: proof ? { ...proof, unknownRepositories: [...unknownRepositories].sort() } : undefined,
      gaps: unknownRepositories.map(
        (repositoryId) =>
          evidenceGap(
            model,
            rule,
            selector.fact,
            repositoryId
          )
      )
    };
  }

  return {
    status: condition.not ? "pass" : "fail",
    proof
  };
}

function relationCondition(
  model: ArchitectureModel,
  rule: RuleDefinition,
  fact: Fact,
  condition: RuleCondition,
  trace = false
): ConditionEvaluation | undefined {
  const selector = condition.memberOf;
  const relation = selector?.repositoryRelation;

  if (!selector || !relation) return undefined;

  const related = relatedRepositoryIds(
    model,
    fact,
    relation
  );

  if (!related) {
    return {
      status: "partial",
      gaps: [
        {
          rule: rule.id,
          fact: selector.fact,
          message:
            `Fact "${fact.kind}" does not contain repository field "${relation.currentField}" required by repository relation path "${repositoryRelationDescription(relation)}".`
        }
      ]
    };
  }

  if (related.size === 0) {
    const currentRepository =
      fact[relation.currentField];

    return {
      status: "partial",
      gaps: [
        {
          rule: rule.id,
          fact: selector.fact,
          repositoryId:
            typeof currentRepository === "string"
              ? currentRepository
              : undefined,
          message:
            `Repository relation path "${repositoryRelationDescription(relation)}" reaches no repositories from "${String(currentRepository)}".`
        }
      ]
    };
  }

  const { matching, matchingFacts, candidateCount } = relatedMemberMatches(
    model,
    fact,
    condition.field,
    selector,
    trace
  );
  const quantifier = relation.quantifier ?? "any";

  let status: ConditionStatus;
  let unknown = new Set<string>();
  let missing = new Set<string>();

  if (quantifier === "any") {
    if (matching.size > 0) {
      status = "pass";
    } else {
      unknown = new Set(
        [...related].filter(
          (repositoryId) =>
            !evidenceIsComplete(
              model,
              selector.fact,
              repositoryId
            )
        )
      );

      status =
        unknown.size > 0 ? "partial" : "fail";
      missing = new Set(related);
    }
  } else {
    missing = new Set(
      [...related].filter(
        (repositoryId) =>
          !matching.has(repositoryId)
      )
    );

    if (missing.size === 0) {
      status = "pass";
    } else {
      unknown = new Set(
        [...missing].filter(
          (repositoryId) =>
            !evidenceIsComplete(
              model,
              selector.fact,
              repositoryId
            )
        )
      );

      const provenMissing = [...missing].filter(
        (repositoryId) =>
          !unknown.has(repositoryId)
      );

      status =
        provenMissing.length > 0
          ? "fail"
          : "partial";
    }
  }

  const finalStatus = invertStatus(
    status,
    condition.not
  );

  const proof: ConditionProof | undefined = trace ? {
    quantifier,
    candidateCount,
    matchingFacts,
    relatedRepositories: [...related].sort(),
    matchingRepositories: [...matching].sort(),
    missingRepositories: [...related].filter(id => !matching.has(id)).sort(),
    unknownRepositories: [...unknown].sort(),
    evidence: relevantEvidence(model, selector.fact, related)
  } : undefined;

  if (finalStatus === "partial") {
    return {
      status: "partial",
      proof,
      gaps: [...unknown].map((repositoryId) =>
        evidenceGap(
          model,
          rule,
          selector.fact,
          repositoryId
        )
      )
    };
  }

  return {
    status: finalStatus,
    proof,
    details: {
      quantifier,
      relatedRepositories: [...related].join(","),
      matchingRepositories: [...matching].join(","),
      missingRepositories: [...missing].join(",")
    }
  };
}

function addUniqueGaps(
  target: CoverageGap[],
  seen: Set<string>,
  gaps: CoverageGap[]
): void {
  for (const gap of gaps) {
    const key =
      `${gap.rule}|${gap.fact}|${gap.repositoryId ?? ""}|${gap.message}`;

    if (seen.has(key)) continue;
    seen.add(key);
    target.push(gap);
  }
}

export function evaluateRules(
  model: ArchitectureModel,
  rules: RuleDefinition[],
  scope: RuleScope,
  onRuleTrace?: (trace: RuleTrace) => void,
  traceRuleId?: string
): EvaluationResult {
  const violations: Violation[] = [];
  const topology = {
    repositories: Object.values(model.repositories).map(({ id, type, roles }) =>
      ({ id, type, roles: [...roles].sort() })
    ).sort((a, b) => a.id.localeCompare(b.id)),
    relations: model.relations.map(({ type, from, to }) => ({ type, from, to }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  };
  const gaps: CoverageGap[] = [];
  const seenGaps = new Set<string>();

  for (const rule of rules) {
    if (!ruleApplies(rule, scope)) continue;

    const selectorGaps = baseCoverageGaps(model, rule);
    addUniqueGaps(gaps, seenGaps, selectorGaps);
    const facts = selectFacts(model, rule.select);
    const tracing = !!onRuleTrace && (!traceRuleId || traceRuleId === rule.id);
    const repositoryIds = tracing ? expectedEvidenceRepositories(model, rule.select) : undefined;
    const trace: RuleTrace | undefined = tracing ? {
      rule,
      scope,
      selectedFactCount: facts.length,
      selectorEvidence: relevantEvidence(model, rule.select.fact, repositoryIds),
      selectorGaps,
      decisions: []
    } : undefined;

    for (const fact of facts) {
      for (const [assertionIndex, condition] of rule.assert.entries()) {
        const evaluation: ConditionEvaluation = relationCondition(model, rule, fact, condition, tracing)
          ?? genericMemberCondition(model, rule, fact, condition, tracing)
          ?? { status: evaluateCondition(model, fact, condition) ? "pass" : "fail" };
        const status = evaluation.status;
        let violation: Violation | undefined;
        if (status === "partial") {
          addUniqueGaps(gaps, seenGaps, evaluation.gaps ?? []);
        } else if (status === "fail") {
          violation = {
            rule: rule.id,
            fingerprint: violationFingerprint(rule, condition, fact, scope, topology, evaluation.details),
            message: condition.message ?? rule.description,
            source: factField(fact, rule.sourceField),
            target: factField(fact, rule.targetField),
            details: { fact: fact.kind, field: condition.field, ...(evaluation.details ?? {}) }
          };
          violations.push(violation);
        }
        if (trace) {
          const value = fact[condition.field];
          const repository = typeof value === "string" && (condition.hasRole !== undefined || condition.repositoryExists !== undefined)
            ? { id: value, exists: model.repositories[value] !== undefined, roles: model.repositories[value]?.roles ?? [] }
            : undefined;
          trace.decisions.push({
            fact, assertion: condition, assertionIndex, actualValue: value,
            status, proof: evaluation.proof ?? (repository ? { repository } : undefined),
            gaps: evaluation.gaps ?? [], violation
          });
        }
      }
    }
    if (trace) onRuleTrace!(trace);
  }

  return {
    status:
      violations.length > 0
        ? "fail"
        : gaps.length > 0
          ? "partial"
          : "pass",
    violations,
    gaps,
    diagnostics: model.diagnostics ?? []
  };
}
