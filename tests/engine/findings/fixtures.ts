import type { Finding } from "../../../src/domain/finding.js";
import type { FindingNormalizationContext } from "../../../src/engine/findings/index.js";

export const context: FindingNormalizationContext = {
  units: [
    {
      id: "target-unit",
      path: "src/main.ts",
      primarySide: "target",
      changedRanges: [
        { startLine: 10, endLine: 14 },
        { startLine: 16, endLine: 18 },
      ],
    },
    {
      id: "base-unit",
      path: "src/main.ts",
      primarySide: "base",
      changedRanges: [{ startLine: 20, endLine: 22 }],
    },
  ],
};

export function raw(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "random-id",
    fingerprint: "untrusted-fingerprint",
    source: "llm",
    ruleId: "logic-return",
    category: "correctness",
    severity: "warning",
    confidence: 0.8,
    title: "Return value is lost",
    message: "Check the return path",
    evidence: ["return result"],
    remediation: "Return the computed value",
    location: {
      path: "src/main.ts",
      side: "target",
      range: { startLine: 10, endLine: 10 },
    },
    reviewUnitId: "target-unit",
    tags: ["logic"],
    ...overrides,
  };
}

export const location = {
  path: "src/main.ts",
  side: "target" as const,
  range: { startLine: 10, endLine: 10 },
};
