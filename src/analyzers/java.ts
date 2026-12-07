import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/java";
import { operationKey } from "../core/routes.js";
import type { ScipIndex } from "../scip/index.js";
import { checkScipDocumentCoverage } from "../scip/coverage.js";
import { ScipWorkspace } from "../scip/workspace.js";
import {
  javaDefinitionLine,
  javaDefinitionSymbolsAt,
  resolveJavaEndpointImplementationsWithScip
} from "../scip/java-resolution.js";
import type {
  AnalysisResult,
  Fact,
  FactEvidence,
  ResolvedJavaRepository
} from "../core/model.js";

const HTTP_ANNOTATIONS = new Map([
  ["GET", "GET"],
  ["POST", "POST"],
  ["PUT", "PUT"],
  ["PATCH", "PATCH"],
  ["DELETE", "DELETE"],
  ["HEAD", "HEAD"],
  ["OPTIONS", "OPTIONS"]
]);

interface AnnotationInfo {
  name: string;
  value?: string;
  attributes: Map<string, string>;
}

interface EndpointDraft {
  className: string;
  methodName: string;
  offset: number;
  definitionOffset: number;
  operationId: string;
  method: string;
  path: string;
}

interface ParsedFile {
  file: string;
  source: string;
  root: SyntaxNode;
}

export interface JavaInterfaceEndpointCandidate {
  interfaceSourceFile: string;
  interfaceDefinitionLine: number;
  interfaceMethodName: string;
}

export interface JavaAnalysisOptions {
  scipIndex?: ScipIndex;
  scipWorkspace?: ScipWorkspace;
}

interface ClassInfo {
  name: string;
  file: ParsedFile;
  methodNodes: SyntaxNode[];
  directEndpoints: EndpointDraft[];
  unresolvedClassPath?: boolean;
}

interface InterfaceEndpointEntry {
  candidate: JavaInterfaceEndpointCandidate;
}

function relativeToRoot(file: string, root: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

async function walkJava(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });

  const files: string[] = [];

  for (const entry of entries) {
    if (
      entry.name === ".git" ||
      entry.name === "target" ||
      entry.name === "build" ||
      entry.name === "node_modules"
    ) {
      continue;
    }

    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkJava(absolute)));
    } else if (entry.isFile() && entry.name.endsWith(".java")) {
      files.push(absolute);
    }
  }

  return files;
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (
    let child = node.firstChild;
    child;
    child = child.nextSibling
  ) {
    result.push(child);
  }
  return result;
}

function directChild(
  node: SyntaxNode,
  name: string
): SyntaxNode | undefined {
  return directChildren(node).find((child) => child.name === name);
}

function firstDescendant(
  node: SyntaxNode,
  name: string
): SyntaxNode | undefined {
  for (const child of directChildren(node)) {
    if (child.name === name) return child;
    const nested = firstDescendant(child, name);
    if (nested) return nested;
  }
  return undefined;
}

function annotationNodes(node: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];

  const visit = (current: SyntaxNode): void => {
    for (const child of directChildren(current)) {
      if (
        child.name === "Annotation" ||
        child.name === "MarkerAnnotation"
      ) {
        result.push(child);
        continue;
      }
      visit(child);
    }
  };

  visit(node);
  return result;
}

function sourceText(node: SyntaxNode, source: string): string {
  return source.slice(node.from, node.to);
}

function decodeJavaString(raw: string): string {
  const body = raw.slice(1, -1);
  return body
    .replace(/\\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

// Accept only a complete simple literal, not the first string inside a Java expression.
function literalPath(text: string): string | undefined {
  const match = text.match(/^@\s*(?:[A-Za-z_$][\w$]*\.)*Path\s*\(\s*(?:value\s*=\s*)?"([^"\\\r\n]*)"\s*\)$/);
  return match?.[1];
}

function parseAnnotation(text: string): AnnotationInfo | undefined {
  const nameMatch = text.match(
    /^@\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)/
  );
  if (!nameMatch) return undefined;

  const attributes = new Map<string, string>();
  const operationIdMatch = text.match(
    /\boperationId\s*=\s*("(?:\\.|[^"\\])*")/
  );
  if (operationIdMatch) {
    attributes.set(
      "operationId",
      decodeJavaString(operationIdMatch[1])
    );
  }

  return {
    name: nameMatch[1],
    value: nameMatch[1] === "Path" ? literalPath(text) : undefined,
    attributes
  };
}

function annotations(
  node: SyntaxNode | undefined,
  source: string
): AnnotationInfo[] {
  if (!node) return [];
  return annotationNodes(node)
    .map((annotation) =>
      parseAnnotation(sourceText(annotation, source))
    )
    .filter(
      (annotation): annotation is AnnotationInfo =>
        annotation !== undefined
    );
}

function joinPaths(base: string, child: string): string {
  const parts = [base, child]
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.replace(/^\/+|\/+$/g, ""));

  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

function definitionName(
  node: SyntaxNode,
  source: string
): string {
  const definition = firstDescendant(node, "Definition");
  return definition ? sourceText(definition, source) : "";
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= offset) low = mid + 1;
    else high = mid;
  }

  return Math.max(1, low);
}

function hasParseError(root: SyntaxNode): boolean {
  const cursor = root.cursor();

  do {
    if (cursor.type.isError) return true;
  } while (cursor.next());

  return false;
}

function methodDefinitionNode(
  methodNode: SyntaxNode
): SyntaxNode | undefined {
  const directDefinition = directChild(
    methodNode,
    "Definition"
  );
  if (directDefinition) return directDefinition;

  const header = directChild(methodNode, "methodHeader");
  const declarator = header
    ? firstDescendant(header, "methodDeclarator")
    : undefined;

  return declarator
    ? firstDescendant(declarator, "Definition")
    : undefined;
}

function methodName(
  methodNode: SyntaxNode,
  source: string
): string {
  const definition = methodDefinitionNode(methodNode);
  return definition ? sourceText(definition, source) : "";
}

function endpointFromMethod(
  methodNode: SyntaxNode,
  className: string,
  classPath: string,
  source: string
): EndpointDraft | undefined {
  const modifiers = directChild(methodNode, "Modifiers");
  const methodAnnotations = annotations(modifiers, source);

  const httpAnnotation = methodAnnotations.find((annotation) =>
    HTTP_ANNOTATIONS.has(annotation.name)
  );
  if (!httpAnnotation) return undefined;

  const method = HTTP_ANNOTATIONS.get(httpAnnotation.name)!;
  const methodPath =
    methodAnnotations.find((annotation) => annotation.name === "Path")
      ?.value ?? "";

  const operationId =
    methodAnnotations
      .find((annotation) => annotation.name === "Operation")
      ?.attributes.get("operationId") ?? "";

  const definition = methodDefinitionNode(methodNode);

  return {
    className,
    methodName: methodName(methodNode, source),
    offset: methodNode.from,
    definitionOffset: definition?.from ?? methodNode.from,
    operationId,
    method,
    path: joinPaths(classPath, methodPath)
  };
}

function collectMethodNodeList(
  typeNode: SyntaxNode
): SyntaxNode[] {
  const body =
    directChild(typeNode, "ClassBody") ??
    directChild(typeNode, "InterfaceBody");

  if (!body) return [];

  return directChildren(body).filter(
    (child) => child.name === "MethodDeclaration"
  );
}

function directEndpoints(
  typeNode: SyntaxNode,
  source: string,
  reportIssue: (message: string) => void
): EndpointDraft[] {
  const modifiers = directChild(typeNode, "Modifiers");
  const classAnnotations = annotations(modifiers, source);
  const classPathAnnotation = classAnnotations.find(annotation => annotation.name === "Path");
  const className = definitionName(typeNode, source);
  if (classPathAnnotation && classPathAnnotation.value === undefined) {
    reportIssue(`${className}: unresolved class @Path expression`);
    return [];
  }
  const classPath = classPathAnnotation?.value ?? "";

  const body =
    directChild(typeNode, "ClassBody") ??
    directChild(typeNode, "InterfaceBody");
  if (!body) return [];

  const endpoints: EndpointDraft[] = [];
  for (const child of directChildren(body)) {
    if (child.name !== "MethodDeclaration") continue;
    const pathAnnotation = annotations(directChild(child, "Modifiers"), source)
      .find(annotation => annotation.name === "Path");
    if (pathAnnotation && pathAnnotation.value === undefined) {
      reportIssue(`${className}.${methodName(child, source)}: unresolved method @Path expression`);
      continue;
    }
    const endpoint = endpointFromMethod(
      child,
      className,
      classPath,
      source
    );
    if (endpoint) endpoints.push(endpoint);
  }

  return endpoints;
}

function topLevelTypes(
  file: ParsedFile
): Array<{ node: SyntaxNode; kind: "class" | "interface" }> {
  const result: Array<{
    node: SyntaxNode;
    kind: "class" | "interface";
  }> = [];

  for (const child of directChildren(file.root)) {
    if (child.name === "ClassDeclaration") {
      result.push({ node: child, kind: "class" });
    } else if (child.name === "InterfaceDeclaration") {
      result.push({ node: child, kind: "interface" });
    }
  }

  return result;
}

type InterfaceEndpointResolution =
  | { endpoint?: EndpointDraft; error?: never }
  | { error: string; endpoint?: never };

async function resolveInterfaceEndpoint(
  symbol: string,
  workspace: ScipWorkspace,
  repositoryId: string,
  localFiles: ReadonlyMap<string, ParsedFile>,
  ancestors: ReadonlySet<string>
): Promise<InterfaceEndpointResolution> {
  if (ancestors.has(symbol)) {
    return { error: `Cyclic SCIP interface relationship at "${symbol}"` };
  }

  const resolution = workspace.resolveDefinition(symbol);
  if (resolution.status === "missing") {
    return { error: `SCIP interface symbol "${symbol}" has no workspace definition` };
  }
  if (resolution.status === "ambiguous") {
    return {
      error: `SCIP interface symbol "${symbol}" has definitions in multiple workspace repositories: ${resolution.definitions
        .map((definition) => definition.repositoryId).join(", ")}`
    };
  }

  const definition = resolution.definition;
  const line = javaDefinitionLine(definition.index, symbol);
  const name = definition.index.getSymbolInformation(symbol)?.displayName;
  if (line === undefined || !name) {
    return { error: `SCIP interface symbol "${symbol}" has incomplete definition metadata` };
  }

  let file = localFiles.get(definition.absolutePath);
  if (!file) {
    if (definition.repositoryId === repositoryId) {
      return { error: `SCIP interface definition "${definition.document.relativePath}" is outside parsed Java sources` };
    }
    let source: string;
    try {
      source = await readFile(definition.absolutePath, "utf8");
    } catch {
      return { error: `SCIP interface definition "${definition.absolutePath}" is unavailable` };
    }
    const root = parser.parse(source).topNode;
    if (hasParseError(root)) {
      return { error: `SCIP interface definition "${definition.absolutePath}" could not be parsed` };
    }
    file = { file: definition.absolutePath, source, root };
  }

  const starts = lineStarts(file.source);
  const matches: Array<{ type: SyntaxNode; method: SyntaxNode }> = [];
  for (const type of topLevelTypes(file)) {
    if (type.kind !== "interface") continue;
    for (const method of collectMethodNodeList(type.node)) {
      if (
        methodName(method, file.source) === name &&
        lineAt(starts, methodDefinitionNode(method)?.from ?? method.from) === line
      ) {
        matches.push({ type: type.node, method });
      }
    }
  }

  if (matches.length !== 1) {
    return {
      error: `${definition.document.relativePath}:${line}: expected one parsed Java interface method for SCIP symbol "${symbol}", found ${matches.length}`
    };
  }

  const match = matches[0]!;
  const pathIssues: string[] = [];
  const endpoint = directEndpoints(match.type, file.source, issue => pathIssues.push(issue))
    .find((candidate) => candidate.offset === match.method.from);
  if (pathIssues.length) return { error: pathIssues.join("; ") };
  if (endpoint) return { endpoint };

  const methodAnnotations = annotations(directChild(match.method, "Modifiers"), file.source);
  if (methodAnnotations.some((annotation) => annotation.name === "Path" || annotation.name === "Consumes" || annotation.name === "Produces")) {
    return { error: `Unsupported partial JAX-RS metadata on SCIP interface method "${symbol}"` };
  }

  return resolveInterfaceTargets(
    definition.index.getImplementationTargets(symbol),
    workspace,
    repositoryId,
    localFiles,
    new Set([...ancestors, symbol])
  );
}

async function resolveInterfaceTargets(
  symbols: readonly string[],
  workspace: ScipWorkspace,
  repositoryId: string,
  localFiles: ReadonlyMap<string, ParsedFile>,
  ancestors: ReadonlySet<string> = new Set()
): Promise<InterfaceEndpointResolution> {
  const endpoints = new Map<string, EndpointDraft>();
  for (const symbol of symbols) {
    const result = await resolveInterfaceEndpoint(
      symbol, workspace, repositoryId, localFiles, ancestors
    );
    if (result.error !== undefined) return { error: result.error };
    if (result.endpoint) {
      const endpoint = result.endpoint;
      endpoints.set(JSON.stringify([endpoint.method, endpoint.path, endpoint.operationId]), endpoint);
    }
  }

  if (endpoints.size > 1) {
    return { error: `Conflicting inherited JAX-RS metadata for SCIP targets: ${symbols.join(", ")}` };
  }
  return { endpoint: endpoints.values().next().value };
}

function endpointFacts(
  repository: ResolvedJavaRepository,
  file: string,
  source: string,
  endpoints: EndpointDraft[]
): Fact[] {
  const sourceFile = relativeToRoot(file, repository.root);
  const starts = lineStarts(source);

  return endpoints.map((endpoint) => ({
    kind: "backend-endpoint",
    repositoryId: repository.id,
    source: `${sourceFile}:${lineAt(starts, endpoint.offset)}:1`,
    sourceFile,
    framework: "jax-rs",
    className: endpoint.className,
    methodName: endpoint.methodName,
    operationId: endpoint.operationId,
    method: endpoint.method,
    path: endpoint.path,
    operationKey: operationKey(endpoint.method, endpoint.path)
  }));
}

export async function analyzeJavaRepository(
  repository: ResolvedJavaRepository,
  options: JavaAnalysisOptions = {}
): Promise<AnalysisResult> {
  if (!repository.frameworks.includes("jax-rs")) {
    return {
      facts: [],
      evidence: [
        {
          repositoryId: repository.id,
          producer: "java",
          factKind: "backend-endpoint",
          status: "unavailable",
          message:
            "No supported Java endpoint framework is declared. Configure frameworks: [jax-rs] to enable JAX-RS endpoint facts."
        }
      ]
    };
  }

  const sourceDirFailures: string[] = [];
  const discoveredFiles: string[] = [];

  for (const directory of repository.sourceDirs) {
    try {
      const info = await stat(directory);
      if (!info.isDirectory()) {
        sourceDirFailures.push(
          `${relativeToRoot(
            directory,
            repository.root
          )}: configured Java sourceDir is not a directory`
        );
        continue;
      }

      discoveredFiles.push(...(await walkJava(directory)));
    } catch {
      sourceDirFailures.push(
        `${relativeToRoot(
          directory,
          repository.root
        )}: configured Java sourceDir is unavailable`
      );
    }
  }

  const files = [...new Set(discoveredFiles)];

  const parsedFiles: ParsedFile[] = [];
  const parseFailures: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    const tree = parser.parse(source);

    if (hasParseError(tree.topNode)) {
      parseFailures.push(
        `${relativeToRoot(
          file,
          repository.root
        )}: Java syntax tree contains error nodes`
      );
      continue;
    }

    parsedFiles.push({
      file,
      source,
      root: tree.topNode
    });
  }

  const interfaceEndpointEntries: InterfaceEndpointEntry[] = [];
  const classes: ClassInfo[] = [];
  const interfaces: ClassInfo[] = [];
  const pathFailures: string[] = [];

  for (const file of parsedFiles) {
    const reportIssue = (issue: string) => pathFailures.push(`${relativeToRoot(file.file, repository.root)}: ${issue}`);
    for (const type of topLevelTypes(file)) {
      const name = definitionName(type.node, file.source);

      if (type.kind === "interface") {
        const endpoints = directEndpoints(
          type.node,
          file.source,
          reportIssue
        );
        interfaces.push({ name, file, methodNodes: collectMethodNodeList(type.node), directEndpoints: endpoints });
        const starts = lineStarts(file.source);
        const sourceFile = relativeToRoot(
          file.file,
          repository.root
        );

        for (const endpoint of endpoints) {
          interfaceEndpointEntries.push({
            candidate: {
              interfaceSourceFile: sourceFile,
              interfaceDefinitionLine: lineAt(
                starts,
                endpoint.definitionOffset
              ),
              interfaceMethodName: endpoint.methodName
            }
          });
        }
        continue;
      }

      classes.push({
        name,
        file,
        methodNodes: collectMethodNodeList(type.node),
        unresolvedClassPath: annotations(directChild(type.node, "Modifiers"), file.source)
          .some(annotation => annotation.name === "Path" && annotation.value === undefined),
        directEndpoints: directEndpoints(
          type.node,
          file.source,
          reportIssue
        )
      });
    }
  }

  const facts: Fact[] = [];
  const scipInheritedByClass = new Map<
    ClassInfo,
    EndpointDraft[]
  >();
  const scipResolutionFailures: string[] = [];

  if (options.scipIndex) {
    const coverage = checkScipDocumentCoverage(
      options.scipIndex, repository.root, files
    );
    if (coverage.message) scipResolutionFailures.push(coverage.message);

    for (const entry of interfaceEndpointEntries) {
      const resolution =
        resolveJavaEndpointImplementationsWithScip(
          options.scipIndex,
          entry.candidate
        );

      if (resolution.interfaceSymbols.length !== 1) {
        scipResolutionFailures.push(
          `${entry.candidate.interfaceSourceFile}:${entry.candidate.interfaceDefinitionLine}: SCIP interface method definition is missing or ambiguous`
        );
        continue;
      }

      for (
        const symbol of
        resolution.incompleteImplementationSymbols
      ) {
        scipResolutionFailures.push(
          `${entry.candidate.interfaceSourceFile}:${entry.candidate.interfaceDefinitionLine}: SCIP implementation "${symbol}" has incomplete local definition metadata`
        );
      }

      for (const target of resolution.implementations) {
        const matches: Array<{
          info: ClassInfo;
          method: SyntaxNode;
        }> = [];

        for (const info of [...classes, ...interfaces]) {
          if (
            relativeToRoot(
              info.file.file,
              repository.root
            ) !== target.implementationSourceFile
          ) {
            continue;
          }

          const starts = lineStarts(info.file.source);
          for (const method of info.methodNodes) {
            const definition = methodDefinitionNode(method);
            const definitionLine = lineAt(
              starts,
              definition?.from ?? method.from
            );

            if (
              definitionLine ===
                target.implementationDefinitionLine &&
              methodName(method, info.file.source) ===
                target.implementationMethodName
            ) {
              matches.push({ info, method });
            }
          }
        }

        if (matches.length !== 1) {
          scipResolutionFailures.push(
            `${target.implementationSourceFile}:${target.implementationDefinitionLine}: expected one parsed Java method for SCIP implementation, found ${matches.length}`
          );
          continue;
        }

      }
    }

    const workspace = options.scipWorkspace ?? new ScipWorkspace([{
      repositoryId: repository.id,
      repositoryRoot: repository.root,
      index: options.scipIndex
    }]);
    const localFiles = new Map(parsedFiles.map((file) => [file.file, file]));

    for (const info of classes) {
      if (info.unresolvedClassPath) continue;
      const sourceFile = relativeToRoot(info.file.file, repository.root);
      const starts = lineStarts(info.file.source);

      for (const method of info.methodNodes) {
        const methodAnnotations = annotations(directChild(method, "Modifiers"), info.file.source);
        if (methodAnnotations.some(annotation => HTTP_ANNOTATIONS.has(annotation.name))) continue;
        if (methodAnnotations.some(annotation => annotation.name === "Path" && annotation.value === undefined)) continue;
        const definition = methodDefinitionNode(method);
        const definitionLine = lineAt(starts, definition?.from ?? method.from);
        const symbols = javaDefinitionSymbolsAt(
          options.scipIndex, sourceFile, definitionLine, methodName(method, info.file.source)
        );
        if (!options.scipIndex.getDocument(sourceFile)) continue;
        if (symbols.length !== 1) {
          scipResolutionFailures.push(`${sourceFile}:${definitionLine}: missing or ambiguous SCIP implementation method definition`);
          continue;
        }

        const targets = options.scipIndex.getImplementationTargets(symbols[0]!);
        if (targets.length === 0) continue;

        const result = await resolveInterfaceTargets(targets, workspace, repository.id, localFiles);
        if (result.error !== undefined) {
          scipResolutionFailures.push(`${sourceFile}:${definitionLine}: ${result.error}`);
          continue;
        }
        if (!result.endpoint) continue;

        const inherited = scipInheritedByClass.get(info) ?? [];
        inherited.push({
          ...result.endpoint,
          className: info.name,
          offset: method.from,
          definitionOffset: definition?.from ?? method.from
        });
        scipInheritedByClass.set(info, inherited);
      }
    }
  }

  for (const info of classes) {
    const inheritedEndpoints =
      scipInheritedByClass.get(info) ?? [];

    const seen = new Set<string>();
    const endpoints = [
      ...info.directEndpoints,
      ...inheritedEndpoints
    ].filter((endpoint) => {
      const key =
        `${endpoint.methodName}|${endpoint.method}|${endpoint.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    facts.push(
      ...endpointFacts(
        repository,
        info.file.file,
        info.file.source,
        endpoints
      )
    );
  }

  if (!options.scipIndex && interfaceEndpointEntries.length > 0) {
    scipResolutionFailures.push(
      "SCIP index is required to resolve JAX-RS interface endpoint implementations"
    );
  }

  const evidenceFailures = [
    ...sourceDirFailures,
    ...parseFailures,
    ...pathFailures,
    ...scipResolutionFailures
  ];

  const evidence: FactEvidence = evidenceFailures.length
    ? {
        repositoryId: repository.id,
        producer: "java",
        factKind: "backend-endpoint",
        status: "partial",
        message:
          `Java endpoint analysis incomplete: ${evidenceFailures
            .slice(0, 3)
            .join("; ")}`
      }
    : {
        repositoryId: repository.id,
        producer: "java",
        factKind: "backend-endpoint",
        status: "complete"
      };

  return {
    facts,
    evidence: [evidence]
  };
}
