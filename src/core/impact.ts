import { canonicalJson } from "./canonical.js";
import { relatedRepositoryIds } from "./relations.js";
import { selectFacts, type FactSelectionModel } from "./selectors.js";
import { diffSnapshots, type ArchitectureSnapshot, type Counted } from "./snapshot.js";
import type { Fact, FactValue } from "./model.js";

export type ImpactNode =
  | { kind: "file"; repositoryId: string; path: string }
  | { kind: "operation"; repositoryId: string; operationKey: string }
  | { kind: "schema"; repositoryId: string; name: string };

export type ImpactReason =
  | { kind: "module-dependency" | "http-reach" | "api-boundary-type" | "contract-schema-reference"; fact: Fact }
  | { kind: "policy-match"; ruleId: string; field: string; memberField: string; negated: boolean; current: Fact; candidate: Fact };

export interface ImpactEdge {
  from: ImpactNode;
  to: ImpactNode;
  reason: ImpactReason;
}

export interface ImpactSeed {
  node: ImpactNode;
  added: Counted<Fact>[];
  removed: Counted<Fact>[];
}

export interface ImpactWitness {
  node: ImpactNode;
  seed: ImpactNode;
  distance: number;
  // The predecessor's witness is in the same snapshot's traversal.
  via?: ImpactEdge;
}

export interface ArchitectureImpact {
  version: 1;
  status: "complete" | "partial";
  seeds: ImpactSeed[];
  before: ImpactWitness[];
  after: ImpactWitness[];
  affectedRepositories: string[];
  coverage: { before: string[]; after: string[] };
  configurationChanges: {
    repositories: string[];
    rules: string[];
    relations: boolean;
  };
  limitations: string[];
}

interface Graph {
  nodes: Map<string, ImpactNode>;
  outgoing: Map<string, Map<string, ImpactEdge>>;
}

function stringValue(fact: Fact, field: string): string | undefined {
  const value = fact[field];
  return typeof value === "string" && value.length ? value : undefined;
}

function localFile(repositoryId: string, value: string | undefined): ImpactNode | undefined {
  // Snapshots only identify files relative to the owning repository.
  if (!value || /^(?:[A-Za-z]:|[\\/])/.test(value) || value.split(/[\\/]/).includes("..")) return undefined;
  return { kind: "file", repositoryId, path: value };
}

function factNode(fact: Fact): ImpactNode | undefined {
  const repositoryId = stringValue(fact, "repositoryId");
  if (!repositoryId) return undefined;
  if (fact.kind === "contract-schema-reference") {
    const key = stringValue(fact, "consumerKey");
    if (!key) return undefined;
    if (fact.consumerKind === "operation") return { kind: "operation", repositoryId, operationKey: key };
    if (fact.consumerKind === "schema") return { kind: "schema", repositoryId, name: key };
    return undefined;
  }
  if (fact.kind === "contract-operation" || fact.kind === "contract-operation-shape") {
    const operationKey = stringValue(fact, "operationKey");
    return operationKey ? { kind: "operation", repositoryId, operationKey } : undefined;
  }
  if (fact.kind === "contract-schema" || fact.kind === "contract-schema-shape") {
    const name = stringValue(fact, "name");
    return name ? { kind: "schema", repositoryId, name } : undefined;
  }
  return localFile(repositoryId, stringValue(fact, "sourceFile"));
}

function nodeKey(node: ImpactNode): string {
  return canonicalJson(node);
}

function register(graph: Graph, node: ImpactNode): string {
  const key = nodeKey(node);
  graph.nodes.set(key, node);
  return key;
}

function addEdge(graph: Graph, from: ImpactNode | undefined, to: ImpactNode | undefined, reason: ImpactReason): void {
  if (!from || !to) return;
  const fromKey = register(graph, from);
  const toKey = register(graph, to);
  if (fromKey === toKey) return;
  let edges = graph.outgoing.get(fromKey);
  if (!edges) graph.outgoing.set(fromKey, edges = new Map());
  const edge = { from, to, reason };
  edges.set(canonicalJson(edge), edge);
}

function localEdges(graph: Graph, snapshot: ArchitectureSnapshot): void {
  for (const fact of snapshot.facts) {
    const node = factNode(fact);
    if (!node) continue;
    register(graph, node);
    if (fact.kind === "contract-schema-reference") {
      const name = stringValue(fact, "schemaName");
      if (name) addEdge(graph, { kind: "schema", repositoryId: node.repositoryId, name }, node, { kind: "contract-schema-reference", fact });
    } else if (fact.kind === "module-dependency" && fact.internal === true && fact.resolved === true) {
      addEdge(graph, localFile(node.repositoryId, stringValue(fact, "targetFile")), node, {
        kind: "module-dependency", fact
      });
    } else if (fact.kind === "http-reach") {
      addEdge(graph, localFile(node.repositoryId, stringValue(fact, "terminalFile")), node, {
        kind: "http-reach", fact
      });
    } else if (fact.kind === "api-boundary-type") {
      addEdge(graph, localFile(node.repositoryId, stringValue(fact, "targetFile")), node, {
        kind: "api-boundary-type", fact
      });
    }
  }
}

function policyEdges(graph: Graph, snapshot: ArchitectureSnapshot): void {
  const model: FactSelectionModel & Pick<ArchitectureSnapshot, "relations"> = {
    repositories: Object.fromEntries(snapshot.repositories.map(repository => [repository.id, repository])),
    facts: snapshot.facts,
    relations: snapshot.relations
  };
  for (const rule of snapshot.rules) {
    if (rule.scope === "plan") continue;
    const currentFacts = selectFacts(model, rule.select);
    for (const condition of rule.assert) {
      const selector = condition.memberOf;
      if (!selector) continue;
      const candidates = new Map<FactValue, Fact[]>();
      for (const candidate of selectFacts(model, selector)) {
        const value = candidate[selector.field];
        if (value === undefined || value === null || value === "") continue;
        const matching = candidates.get(value) ?? [];
        matching.push(candidate);
        candidates.set(value, matching);
      }
      for (const current of currentFacts) {
        const value = current[condition.field];
        const node = factNode(current);
        if (!node || value === undefined || value === null || value === "") continue;
        const relation = selector.repositoryRelation;
        const related = relation ? relatedRepositoryIds(model, current, relation) : undefined;
        for (const candidate of candidates.get(value) ?? []) {
          if (relation) {
            const id = stringValue(candidate, relation.candidateField);
            if (!id || !related?.has(id)) continue;
          } else if (selector.repositoryMatch) {
            const match = selector.repositoryMatch;
            const id = stringValue(current, match.currentField);
            if (!id || candidate[match.sourceField] !== id) continue;
          }
          addEdge(graph, factNode(candidate), node, {
            kind: "policy-match", ruleId: rule.id, field: condition.field,
            memberField: selector.field, negated: !!condition.not, current, candidate
          });
        }
      }
    }
  }
}

function graphFor(snapshot: ArchitectureSnapshot): Graph {
  const graph: Graph = { nodes: new Map(), outgoing: new Map() };
  localEdges(graph, snapshot);
  policyEdges(graph, snapshot);
  return graph;
}

function trace(graph: Graph, seeds: ImpactSeed[]): ImpactWitness[] {
  const visited = new Map<string, ImpactWitness>();
  const queue: string[] = [];
  for (const { node } of seeds) {
    const key = nodeKey(node);
    if (!graph.nodes.has(key) || visited.has(key)) continue;
    visited.set(key, { node, seed: node, distance: 0 });
    queue.push(key);
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const key = queue[cursor]!;
    const previous = visited.get(key)!;
    const edges = graph.outgoing.get(key);
    if (!edges) continue;
    for (const edgeKey of [...edges.keys()].sort()) {
      const edge = edges.get(edgeKey)!;
      const target = nodeKey(edge.to);
      if (visited.has(target)) continue;
      visited.set(target, {
        node: edge.to, seed: previous.seed, distance: previous.distance + 1, via: edge
      });
      queue.push(target);
    }
  }
  return [...visited.values()];
}

export function analyzeImpact(before: ArchitectureSnapshot, after: ArchitectureSnapshot): ArchitectureImpact {
  const diff = diffSnapshots(before, after);
  const byNode = new Map<string, ImpactSeed>();
  const unmapped = new Set<string>();
  for (const direction of ["added", "removed"] as const) {
    for (const change of diff.facts[direction]) {
      const node = factNode(change.value);
      if (!node) {
        unmapped.add(change.value.kind);
        continue;
      }
      const key = nodeKey(node);
      const seed = byNode.get(key) ?? { node, added: [], removed: [] };
      seed[direction].push(change);
      byNode.set(key, seed);
    }
  }
  const seeds = [...byNode.keys()].sort().map(key => byNode.get(key)!);
  const beforeWitnesses = trace(graphFor(before), seeds);
  const afterWitnesses = trace(graphFor(after), seeds);
  const repositories = [...new Set([
    ...diff.repositories.added.map(item => item.value.id),
    ...diff.repositories.removed.map(item => item.value.id),
    ...diff.relations.added.flatMap(item => [item.value.from, item.value.to]),
    ...diff.relations.removed.flatMap(item => [item.value.from, item.value.to])
  ])].sort();
  const rules = [...new Set([
    ...diff.rules.added.map(item => item.value.id),
    ...diff.rules.removed.map(item => item.value.id)
  ])].sort();
  const relations = diff.relations.added.length > 0 || diff.relations.removed.length > 0;
  const limitations: string[] = [];
  if (repositories.length || rules.length || relations) {
    limitations.push("Repository configuration, relations or rules changed; review policy/topology impact separately.");
  }
  if (unmapped.size) limitations.push("Changed facts without supported impact nodes: " + [...unmapped].sort().join(", "));
  const affectedRepositories = [...new Set([
    ...repositories,
    ...seeds.map(seed => seed.node.repositoryId),
    ...beforeWitnesses.map(witness => witness.node.repositoryId),
    ...afterWitnesses.map(witness => witness.node.repositoryId)
  ])].sort();
  return {
    version: 1,
    status: diff.status === "partial" || limitations.length > 0 ? "partial" : "complete",
    seeds, before: beforeWitnesses, after: afterWitnesses, affectedRepositories,
    coverage: diff.coverage,
    configurationChanges: { repositories, rules, relations },
    limitations
  };
}
