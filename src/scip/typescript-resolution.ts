import type {
  Occurrence
} from "@scip-code/scip";
import type { ScipIndex } from "./index.js";

export interface TypeScriptScipSourceRange {
  line: number;
  startCharacter: number;
  endCharacter: number;
}

export interface TypeScriptScipModuleResolution {
  symbol: string;
  targetFile?: string;
  resolved: boolean;
}

function occurrenceRange(
  occurrence: Occurrence
): TypeScriptScipSourceRange | undefined {
  if (occurrence.typedRange.case === "singleLineRange") {
    return {
      line: occurrence.typedRange.value.line,
      startCharacter:
        occurrence.typedRange.value.startCharacter,
      endCharacter:
        occurrence.typedRange.value.endCharacter
    };
  }

  if (
    occurrence.range.length === 3
  ) {
    return {
      line: occurrence.range[0]!,
      startCharacter: occurrence.range[1]!,
      endCharacter: occurrence.range[2]!
    };
  }

  return undefined;
}

function sameRange(
  left: TypeScriptScipSourceRange,
  right: TypeScriptScipSourceRange
): boolean {
  return (
    left.line === right.line &&
    left.startCharacter === right.startCharacter &&
    left.endCharacter === right.endCharacter
  );
}


export type TypeScriptScipSymbolResolution =
  | { status: "found"; symbol: string }
  | { status: "missing" }
  | { status: "ambiguous"; symbols: string[] };

export function resolveTypeScriptSymbolOccurrence(
  index: ScipIndex,
  sourceFile: string,
  range: TypeScriptScipSourceRange
): TypeScriptScipSymbolResolution {
  const symbols = [...new Set(index.getOccurrences(sourceFile)
    .filter((occurrence) => {
      const current = occurrenceRange(occurrence);
      return !!occurrence.symbol && !!current && sameRange(current, range);
    })
    .map((occurrence) => occurrence.symbol))];
  if (symbols.length === 0) return { status: "missing" };
  if (symbols.length > 1) return { status: "ambiguous", symbols };
  return { status: "found", symbol: symbols[0]! };
}

function isMergedTypeDeclaration(typeSymbol: string, valueSymbol: string): boolean {
  if (!typeSymbol.endsWith("#") || !valueSymbol.endsWith(".")) return false;
  if (typeSymbol.slice(0, -1) === valueSymbol.slice(0, -1)) return true;

  // TypeScript's global standard-library declarations are augmented across lib files.
  const global = /^scip-typescript npm typescript ([^ ]+) lib\/`?lib\.[^/]+`?\/([A-Za-z_$][\w$]*)[.#]$/;
  const type = global.exec(typeSymbol);
  const value = global.exec(valueSymbol);
  return !!type && !!value && type[1] === value[1] && type[2] === value[2];
}

export function resolveTypeScriptValueOccurrence(
  index: ScipIndex,
  sourceFile: string,
  range: TypeScriptScipSourceRange
): TypeScriptScipSymbolResolution {
  const resolution = resolveTypeScriptSymbolOccurrence(index, sourceFile, range);
  if (resolution.status !== "ambiguous") return resolution;

  const values = resolution.symbols.filter((symbol) => !symbol.endsWith("#"));
  if (values.length !== 1) return resolution;

  const value = values[0]!;
  if (resolution.symbols.every((symbol) =>
    symbol === value || isMergedTypeDeclaration(symbol, value)
  )) {
    return { status: "found", symbol: value };
  }
  return resolution;
}

export function resolveTypeScriptSymbolAtRange(
  index: ScipIndex,
  sourceFile: string,
  range: TypeScriptScipSourceRange
): string | undefined {
  const resolution = resolveTypeScriptSymbolOccurrence(index, sourceFile, range);
  return resolution.status === "found" ? resolution.symbol : undefined;
}

export function typeScriptExternalPackageName(
  symbol: string
): string | undefined {
  const match =
    /^scip-typescript npm ([^ ]+) ([^ ]+) /.exec(
      symbol
    );
  return match?.[1];
}

export function typeScriptExternalMemberName(
  symbol: string
): string | undefined {
  const descriptor =
    symbol.slice(symbol.lastIndexOf("/") + 1);
  const member =
    descriptor.includes("#")
      ? descriptor.slice(
          descriptor.lastIndexOf("#") + 1
        )
      : descriptor;

  const match =
    /^([^().]+)(?:\(\))?\.$/.exec(member);

  return match?.[1];
}

export function resolveTypeScriptModuleSpecifierWithScip(
  index: ScipIndex,
  sourceFile: string,
  range: TypeScriptScipSourceRange
): TypeScriptScipModuleResolution | undefined {
  const symbol =
    resolveTypeScriptSymbolAtRange(
      index,
      sourceFile,
      range
    );

  if (!symbol) {
    return undefined;
  }

  const definingDocument =
    index.getDefiningDocument(symbol);

  return {
    symbol,
    targetFile: definingDocument?.relativePath,
    resolved: true
  };
}
