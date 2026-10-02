import { projectSyntaxTree } from "../../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import { FileChangeSchema } from "../../../../src/domain/file-change.js";
import { ReviewUnitSchema } from "../../../../src/domain/review-unit.js";
import { DeterministicAnalyzer } from "../../../../src/engine/analyzers/deterministic/index.js";
import { ReviewUnitBuilder } from "../../../../src/engine/context/review-unit-builder.js";

export async function units(
  source: string,
  fallback = false,
  side: "base" | "target" = "target",
) {
  const lines = source.split("\n");
  const range = { startLine: 1, endLine: lines.length };
  const change = FileChangeSchema.parse({
    id: "synthetic",
    kind: side === "base" ? "deleted" : "added",
    basePath: side === "base" ? "src/test.ts" : null,
    targetPath: side === "target" ? "src/test.ts" : null,
    baseMode: side === "base" ? "100644" : null,
    targetMode: side === "target" ? "100644" : null,
    similarity: null,
    isBinary: false,
    languageHint: "typescript",
    origin: "staged",
    [side]: {
      content: source,
      revisionId: "fixture",
      byteLength: Buffer.byteLength(source),
      encoding: "utf-8",
      eol: source.includes("\r\n") ? "crlf" : lines.length > 1 ? "lf" : "none",
    },
    hunks: [
      {
        baseRange: side === "base" ? range : null,
        targetRange: side === "target" ? range : null,
        lines: lines.map((content, i) => ({
          kind: side === "base" ? "deletion" : "addition",
          content,
          baseLine: side === "base" ? i + 1 : null,
          targetLine: side === "target" ? i + 1 : null,
        })),
      },
    ],
  });
  const manager = new TreeSitterManager();
  try {
    const tree = fallback
      ? null
      : await projectSyntaxTree(manager, source, { language: "typescript" });
    return new ReviewUnitBuilder()
      .build(change, { [side]: { tree } })
      .map((unit) => ReviewUnitSchema.parse(unit));
  } finally {
    manager.close();
  }
}
export async function analyze(source: string, fallback = false) {
  return new DeterministicAnalyzer().analyze(await units(source, fallback));
}
