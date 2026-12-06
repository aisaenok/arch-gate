import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ResolvedRepository } from "../core/model.js";
import { parseScipIndex, type ScipIndex } from "./index.js";

type SourceRepository = Extract<ResolvedRepository, { type: "java" | "typescript" }>;

interface InputFile {
  path: string;
  sha256: string;
}

interface InputSnapshot {
  roots: string[];
  files: InputFile[];
}

interface ScipManifest extends InputSnapshot {
  version: 1;
  indexSha256: string;
}

export type ScipFreshnessResult =
  | { status: "valid"; index: ScipIndex }
  | { status: "invalid"; message: string };

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function contains(root: string, file: string): boolean {
  const name = path.relative(root, file);
  return name === "" || (!path.isAbsolute(name) && name !== ".." && !name.startsWith(".." + path.sep));
}

function pathsFor(repository: SourceRepository) {
  const freshness = repository.scipFreshness;
  if (!freshness || !repository.scipIndexFile || freshness.inputPaths.length === 0) {
    throw new Error("scipFreshness requires an index, manifest and declared inputs");
  }
  const indexFile = path.resolve(repository.scipIndexFile);
  const manifestFile = path.resolve(freshness.manifestFile);
  const inputPaths = [...new Set(freshness.inputPaths.map((input) => path.resolve(input)))];
  const outputs = [indexFile, manifestFile];

  if (contains(indexFile, manifestFile) || contains(manifestFile, indexFile)) {
    throw new Error("SCIP index and manifest outputs must be distinct files");
  }
  for (const input of inputPaths) {
    if (outputs.some((output) => contains(input, output) || contains(output, input))) {
      throw new Error(`SCIP input "${input}" overlaps an index or manifest output`);
    }
  }
  return { indexFile, manifestFile, inputPaths };
}

async function snapshot(repository: SourceRepository, inputPaths: string[]): Promise<InputSnapshot> {
  const files = new Map<string, string>();

  async function visit(file: string): Promise<void> {
    const info = await lstat(file);
    if (info.isSymbolicLink()) {
      throw new Error(`SCIP input "${relative(repository.root, file)}" is a symbolic link; declare its target explicitly`);
    }
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) {
        await visit(path.join(file, name));
      }
      return;
    }
    if (!info.isFile()) {
      throw new Error(`SCIP input "${relative(repository.root, file)}" is not a regular file`);
    }
    const key = relative(repository.root, file);
    if (!files.has(key)) files.set(key, sha256(await readFile(file)));
  }

  for (const input of inputPaths) await visit(input);

  return {
    roots: inputPaths.map((input) => relative(repository.root, input)).sort(),
    files: [...files.keys()].sort().map((key) => ({ path: key, sha256: files.get(key)! }))
  };
}

function checkDocumentInputs(index: ScipIndex, inputs: InputSnapshot): void {
  const files = new Set(inputs.files.map((file) => file.path));
  const missing = index.raw.documents
    .map((document) => document.relativePath)
    .filter((name) => !files.has(name));
  if (missing.length) {
    throw new Error(`SCIP index documents are outside declared freshness inputs: ${missing.slice(0, 3).join(", ")}`);
  }
}

function sameRoots(left: string[], right: string[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function checkSnapshot(saved: InputSnapshot, current: InputSnapshot): void {
  if (!sameRoots(saved.roots, current.roots)) {
    throw new Error("SCIP freshness input roots changed");
  }
  const previous = new Map(saved.files.map((file) => [file.path, file.sha256]));
  const actual = new Map(current.files.map((file) => [file.path, file.sha256]));
  const differences: string[] = [];
  for (const [file, digest] of actual) {
    if (!previous.has(file)) differences.push(`added ${file}`);
    else if (previous.get(file) !== digest) differences.push(`changed ${file}`);
  }
  for (const file of previous.keys()) {
    if (!actual.has(file)) differences.push(`removed ${file}`);
  }
  if (differences.length) {
    throw new Error(`SCIP freshness inputs changed: ${differences.slice(0, 3).join("; ")}`);
  }
}

function parseManifest(text: string): ScipManifest {
  const raw = JSON.parse(text) as Partial<ScipManifest> | null;
  const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (!raw || raw.version !== 1 || !digest(raw.indexSha256) ||
    !Array.isArray(raw.roots) || !raw.roots.every((root) => typeof root === "string") ||
    !Array.isArray(raw.files) || !raw.files.every((file) =>
      file && typeof file.path === "string" && digest(file.sha256)
    ) || new Set(raw.files.map((file) => file.path)).size !== raw.files.length) {
    throw new Error("invalid SCIP freshness manifest");
  }
  return raw as ScipManifest;
}

export async function verifyScipFreshness(repository: SourceRepository): Promise<ScipFreshnessResult> {
  try {
    const { indexFile, manifestFile, inputPaths } = pathsFor(repository);
    const manifest = parseManifest(await readFile(manifestFile, "utf8"));
    const bytes = await readFile(indexFile);
    if (manifest.indexSha256 !== sha256(bytes)) throw new Error("SCIP index digest changed");
    const inputs = await snapshot(repository, inputPaths);
    checkSnapshot(manifest, inputs);
    const index = parseScipIndex(bytes);
    checkDocumentInputs(index, inputs);
    return { status: "valid", index };
  } catch (error) {
    return {
      status: "invalid",
      message: `SCIP freshness cannot be verified: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function runIndexer(command: string[], cwd: string): Promise<void> {
  if (command.length === 0 || !command[0]) throw new Error("SCIP indexer command is required");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, stdio: "inherit", shell: false });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`SCIP indexer failed: ${signal ?? code}`));
    });
  });
}

export async function generateFreshScipIndex(repository: SourceRepository, command: string[]): Promise<void> {
  if (command.length === 0 || !command[0]) throw new Error("SCIP indexer command is required");
  const { indexFile, manifestFile, inputPaths } = pathsFor(repository);
  const before = await snapshot(repository, inputPaths);

  await rm(manifestFile, { force: true });
  await rm(indexFile, { force: true });
  await runIndexer(command, repository.root);

  const bytes = await readFile(indexFile);
  const after = await snapshot(repository, inputPaths);
  checkSnapshot(before, after);
  const index = parseScipIndex(bytes);
  checkDocumentInputs(index, after);
  const manifest: ScipManifest = { version: 1, indexSha256: sha256(bytes), ...after };

  await mkdir(path.dirname(manifestFile), { recursive: true });
  const temporary = `${manifestFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, manifestFile);
  } finally {
    await rm(temporary, { force: true });
  }
}
