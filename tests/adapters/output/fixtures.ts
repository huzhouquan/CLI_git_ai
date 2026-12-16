import type { FileChange } from "../../../src/domain/file-change.js";
import type { Finding } from "../../../src/domain/finding.js";
import type { ReviewResult } from "../../../src/domain/review-result.js";
import { evaluateGate } from "../../../src/engine/policy/index.js";

export function finding(patch: Partial<Finding> = {}): Finding {
  return {
    id: "fixture",
    fingerprint: "a".repeat(64),
    source: "deterministic",
    ruleId: "debug-rule",
    category: "deterministic",
    severity: "warning",
    confidence: 1,
    title: "遗留调试输出",
    message: "请移除调试调用，避免泄漏运行数据。",
    evidence: ["console debugging call"],
    remediation: "Remove console.log",
    location: {
      path: "src/中文 100%.ts",
      side: "target",
      range: { startLine: 2, endLine: 2 },
    },
    reviewUnitId: null,
    tags: ["ast"],
    ...patch,
  };
}
export function review(findings: Finding[] = [finding()]): ReviewResult {
  const coverage = {
    totalFiles: 1,
    analyzedFiles: 1,
    totalChangedLines: 1,
    analyzedChangedLines: 1,
    skippedFiles: [],
    complete: true,
  };
  return {
    schemaVersion: "1",
    findings,
    coverage,
    decision: evaluateGate(findings, coverage),
    diagnostics: [],
  };
}
export function change(): FileChange {
  return {
    id: "file",
    kind: "modified",
    basePath: "src/中文 100%.ts",
    targetPath: "src/中文 100%.ts",
    baseMode: "100644",
    targetMode: "100644",
    similarity: null,
    isBinary: false,
    languageHint: "typescript",
    origin: "staged",
    hunks: [
      {
        baseRange: { startLine: 1, endLine: 3 },
        targetRange: { startLine: 1, endLine: 3 },
        lines: [
          {
            kind: "context",
            baseLine: 1,
            targetLine: 1,
            content: "function run() {",
          },
          {
            kind: "deletion",
            baseLine: 2,
            targetLine: null,
            content: "  return oldValue;",
          },
          {
            kind: "addition",
            baseLine: null,
            targetLine: 2,
            content: "  console.log('中文');",
          },
          { kind: "context", baseLine: 3, targetLine: 3, content: "}" },
        ],
      },
    ],
  };
}
export const syntheticKey = "sk-" + "q7W9e2R4t6Y8u1I3o5P0a2S4";

/** Opaque synthetic value is discoverable only from its source assignment. */
export function sourceSecretFixture(
  source: "base" | "target" | "hunk" = "target",
) {
  const secret = "Q7w9E2r4T6y8U1i3O5p0A2s4";
  const content = `const api_key = "${secret}";`;
  const file = change();
  if (source === "hunk") file.hunks[0].lines[2].content = content;
  else
    file[source] = {
      content,
      byteLength: Buffer.byteLength(content),
      revisionId: "fixture",
      encoding: "utf-8",
      eol: "none",
    };
  const result = review([
    finding({
      source: "llm",
      category: "correctness",
      ruleId: "logic-return",
      severity: "error",
      title: `Incorrect value ${secret}`,
      message: `Value ${secret} changes behavior.`,
      evidence: [`Observed ${secret}`],
      remediation: `Replace ${secret}`,
      tags: [`value:${secret}`],
    }),
  ]);
  result.diagnostics.push({
    code: "source-note",
    level: "warning",
    message: `Observed ${secret}`,
    path: null,
  });
  return { secret, changes: [file], result };
}
