import type { ReviewUnit } from "../../src/domain/review-unit.js";

export function reviewUnit(content = "const value = 1;"): ReviewUnit {
  return {
    id: "unit-1",
    fileChangeId: "change-1",
    path: "src/example.ts",
    primarySide: "target",
    scopeKind: "file",
    scopeName: null,
    range: { startLine: 1, endLine: 1 },
    changedRanges: [{ startLine: 1, endLine: 1 }],
    context: [
      {
        path: "src/example.ts",
        side: "target",
        range: { startLine: 1, endLine: 1 },
        content,
        source: "scope",
      },
    ],
    estimatedByteLength: Buffer.byteLength(content),
    fallbackReason: null,
    truncationReason: null,
  };
}
