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
  const entries: ScipWorkspaceRepository[] = [];
  const issues = new Map<string, string>();

  for (const repository of repositories.filter(hasScipInput)) {
    if (repository.scipFreshness) {
      const result = await verifyScipFreshness(repository);
      if (result.status === "invalid") {
        issues.set(repository.id, result.message);
        continue;
      }
      entries.push({ repositoryId: repository.id, repositoryRoot: repository.root, index: result.index });
    } else if (repository.scipIndexFile) {
      entries.push({
        repositoryId: repository.id,
        repositoryRoot: repository.root,
        index: await loadScipIndex(repository.scipIndexFile)
      });
    }
  }

  return new ScipWorkspace(entries, issues);
}
