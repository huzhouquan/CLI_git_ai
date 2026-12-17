import { languageProfileForPath } from "../../adapters/syntax/tree-sitter/languages/language-profile.js";
import { projectSyntaxTree } from "../../adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../adapters/syntax/tree-sitter/tree-sitter-manager.js";
import { SyntaxParserInitError } from "../../adapters/syntax/tree-sitter/wasm-assets.js";
import type { FileChange } from "../../domain/file-change.js";
import {
  type ImmutableReviewUnit,
  ReviewUnitBuilder,
  type ReviewUnitSyntax,
} from "../../engine/context/review-unit-builder.js";

export interface ContextDiagnostic {
  path: string;
  reason: string;
  side?: "base" | "target";
  code?: string;
}

/** Serial composition over staged snapshots only; never reads worktree source. */
export async function buildDebugContext(
  changes: FileChange[],
  signal: AbortSignal,
  compareBase = false,
) {
  const manager = new TreeSitterManager(1);
  const builder = new ReviewUnitBuilder();
  const units: ImmutableReviewUnit[] = [];
  const diagnostics: ContextDiagnostic[] = [];
  try {
    for (const change of changes) {
      signal.throwIfAborted();
      const path = change.targetPath ?? change.basePath ?? "";
      if (change.isBinary) {
        diagnostics.push({ path, reason: "binary" });
        continue;
      }
      if (!languageProfileForPath(path)) {
        diagnostics.push({ path, reason: "unsupported-language" });
        continue;
      }
      if (change.hunks.length === 0) {
        diagnostics.push({ path, reason: "no-text-changes" });
        continue;
      }
      const syntax: ReviewUnitSyntax = {};
      for (const side of ["base", "target"] as const) {
        const snapshot = change[side];
        const sidePath = change[`${side}Path`];
        if (!snapshot || !sidePath) continue;
        const profile = languageProfileForPath(sidePath);
        if (!profile) {
          syntax[side] = { tree: null };
          diagnostics.push({
            path: sidePath,
            side,
            reason: "unsupported-language",
          });
          continue;
        }
        try {
          syntax[side] = {
            tree: await projectSyntaxTree(manager, snapshot.content, {
              path: sidePath,
              signal,
            }),
            profile,
          };
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof SyntaxParserInitError)) throw error;
          diagnostics.push({
            path: sidePath,
            side,
            reason: "syntax-unavailable",
            code: error.code,
          });
          syntax[side] = { tree: null, profile };
        }
      }
      units.push(...builder.build(change, syntax, signal, compareBase));
    }
    return { units, diagnostics };
  } finally {
    manager.close();
  }
}

function range(value: { startLine: number; endLine: number } | null): string {
  return value ? `L${value.startLine}-L${value.endLine}` : "none";
}

/** Escape terminal control characters from source without introducing ANSI. */
function safe(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Escape untrusted source controls for terminal display.
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function formatDebugContext(
  units: readonly ImmutableReviewUnit[],
): string {
  if (!units.length) return "No review contexts.\n";
  return `${units
    .map((unit) =>
      [
        `File: ${JSON.stringify(unit.path)}`,
        `Primary Side: ${unit.primarySide}`,
        `Scope: ${unit.scopeKind}: ${safe(unit.scopeName ?? "anonymous")} [${range(unit.range)}]`,
        `Changed: ${unit.changedRanges.map(range).join(", ")}`,
        `Imports: ${unit.context.filter((block) => block.source === "imports").length}`,
        `Fallback: ${unit.fallbackReason ?? "none"}`,
        `Estimated tokens: ${unit.budget.estimatedTokens}; priority: ${unit.budget.priority}`,
        ...unit.context.flatMap((block) => [
          `--- ${block.source} | ${block.side} | ${JSON.stringify(block.path)} | ${range(block.range)} ---`,
          safe(block.content),
        ]),
      ].join("\n"),
    )
    .join("\n\n")}\n`;
}
