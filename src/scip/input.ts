import type {
  ResolvedRepository
} from "../core/model.js";
import {
  loadScipIndex
} from "./index.js";
import { ScipWorkspace, type ScipWorkspaceRepository } from "./workspace.js";
import { verifyScipFreshness } from "./freshness.js";

type ScipRepository = Extract<
  ResolvedRepository,
  { type: "java" | "typescript" }
>;

function hasScipInput(
  repository: ResolvedRepository
): repository is ScipRepository {
  return (
    repository.type === "java" ||
    repository.type === "typescript"
  );
}

export async function loadScipWorkspace(
  repositories: readonly ResolvedRepository[]
): Promise<ScipWorkspace> {
  type Loaded = { entry: ScipWorkspaceRepository } | { repositoryId: string; issue: string };
  const loaded = await Promise.all(repositories.filter(hasScipInput).map(async (repository): Promise<Loaded | undefined> => {
    if (repository.scipFreshness) {
      const result = await verifyScipFreshness(repository);
      if (result.status === "invalid") {
        return { repositoryId: repository.id, issue: result.message };
      }
      return { entry: { repositoryId: repository.id, repositoryRoot: repository.root, index: result.index } };
    }
    if (!repository.scipIndexFile) return undefined;
    return {
      entry: {
        repositoryId: repository.id,
        repositoryRoot: repository.root,
        index: await loadScipIndex(repository.scipIndexFile)
      }
    };
  }));

  const entries: ScipWorkspaceRepository[] = [];
  const issues = new Map<string, string>();
  for (const result of loaded) {
    if (!result) continue;
    if ("entry" in result) entries.push(result.entry);
    else issues.set(result.repositoryId, result.issue);
  }
  return new ScipWorkspace(entries, issues);
}
