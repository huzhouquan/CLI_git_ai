import type { FileChange } from "../../../src/domain/file-change.js";
import type { Finding } from "../../../src/domain/finding.js";
import type { ReviewUnit } from "../../../src/domain/review-unit.js";
import type { ResponseValidationContext } from "../../../src/adapters/llm/response-parser.js";

export function validationContext(): ResponseValidationContext {
  const before =
    'import x from "x";\nconst n = 1;\nfunction f() {\n  return true;\n}\n// comment\nconst z = 0;\nexport { f };';
  const after = before.replace("return true", "return false");
  const snapshot = (content: string) => ({
    content,
    byteLength: new TextEncoder().encode(content).length,
    revisionId: "fixture",
    encoding: "utf-8" as const,
    eol: "lf" as const,
  });
  const file: FileChange = {
    id: "change-1",
    kind: "modified",
    basePath: "src/a.ts",
    targetPath: "src/a.ts",
    baseMode: "100644",
    targetMode: "100644",
    similarity: null,
    isBinary: false,
    languageHint: "typescript",
    origin: "staged",
    base: snapshot(before),
    target: snapshot(after),
    hunks: [
      {
        baseRange: { startLine: 4, endLine: 4 },
        targetRange: { startLine: 4, endLine: 4 },
        lines: [
          {
            kind: "deletion",
            baseLine: 4,
            targetLine: null,
            content: "  return true;",
          },
          {
            kind: "addition",
            baseLine: null,
            targetLine: 4,
            content: "  return false;",
          },
        ],
      },
    ],
  };
  const unit: ReviewUnit = {
    id: "unit-1",
    fileChangeId: file.id,
    path: "src/a.ts",
    primarySide: "target",
    scopeKind: "function",
    scopeName: "f",
    range: { startLine: 3, endLine: 5 },
    changedRanges: [{ startLine: 4, endLine: 4 }],
    context: [
      {
        path: "src/a.ts",
        side: "target",
        range: { startLine: 3, endLine: 5 },
        source: "scope",
        content: "function f() {\n  return false;\n}",
      },
      {
        path: "src/a.ts",
        side: "base",
        range: { startLine: 4, endLine: 4 },
        source: "patch",
        content: "-  return true;",
      },
      {
        path: "src/a.ts",
        side: "target",
        range: { startLine: 4, endLine: 4 },
        source: "patch",
        content: "+  return false;",
      },
    ],
    estimatedByteLength: 60,
    fallbackReason: null,
    truncationReason: null,
    budget: {
      priority: 31,
      estimatedTokens: 20,
      truncated: false,
      omittedContextKinds: [],
    },
  };
  return { fileChanges: [file], units: [unit] };
}

export function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "finding-1",
    fingerprint: "fixture-fingerprint",
    source: "llm",
    ruleId: "logic-return",
    category: "correctness",
    severity: "error",
    confidence: 0.9,
    title: "Changed return value",
    message: "The return value changes behavior.",
    evidence: ["return false;"],
    remediation: null,
    location: {
      path: "src/a.ts",
      side: "target",
      range: { startLine: 4, endLine: 4 },
    },
    reviewUnitId: "unit-1",
    tags: [],
    ...overrides,
  };
}
