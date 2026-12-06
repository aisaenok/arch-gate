import path from "node:path";
import type { ScipIndex } from "./index.js";

export interface ScipDocumentCoverage {
  missingDocuments: string[];
  message?: string;
}

export function checkScipDocumentCoverage(
  index: ScipIndex,
  repositoryRoot: string,
  sourceFiles: readonly string[]
): ScipDocumentCoverage {
  const relativePaths = new Set(sourceFiles.map((file) =>
    path.relative(repositoryRoot, file).split(path.sep).join("/")
  ));
  const missingDocuments = [...relativePaths]
    .filter((file) => !index.getDocument(file))
    .sort();

  if (missingDocuments.length === 0) return { missingDocuments };

  const examples = missingDocuments.slice(0, 3).join(", ");
  return {
    missingDocuments,
    message: `SCIP index is missing ${missingDocuments.length} analyzed source document(s): ${examples}${missingDocuments.length > 3 ? ", ..." : ""}`
  };
}
