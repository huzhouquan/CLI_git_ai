import { describe, expect, expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  type Finding,
  FindingSchema,
  FindingLocationSchema,
  AnalysisCoverageSchema,
  GateDecisionSchema,
  ReviewResultSchema,
  ReviewUnitSchema,
  ContextBlockSchema,
} from "../../src/domain/index.js";

const finding = {
  id: "finding-1",
  fingerprint: "fingerprint-1",
  source: "deterministic",
  ruleId: "example-rule",
  category: "correctness",
  severity: "error",
  confidence: 0.9,
  title: "Example finding",
  message: "Example diagnostic",
  evidence: ["Example evidence"],
  remediation: null,
  location: {
    path: "src/main.ts",
    side: "target",
    range: { startLine: 1, endLine: 2 },
  },
  reviewUnitId: null,
  tags: [],
} satisfies Finding;

const coverage = {
  totalFiles: 1,
  analyzedFiles: 1,
  totalChangedLines: 2,
  analyzedChangedLines: 2,
  skippedFiles: [],
  complete: true,
};
const decision = {
  status: "block",
  blockingFindingIds: [finding.id],
  triggers: ["error-threshold"],
  counts: { info: 0, warning: 0, error: 1, critical: 0 },
  coverage,
};

describe("Finding", () => {
  test("parses a valid finding and infers its public type", () => {
    const parsed = FindingSchema.parse(finding);
    expect(parsed).toEqual(finding);
    expectTypeOf(parsed).toEqualTypeOf<Finding>();
    expectTypeOf<Finding>().not.toHaveProperty("shouldBlock");
  });
  test.each([0, 0.5, 1])("accepts confidence %s", (confidence) => {
    expect(FindingSchema.safeParse({ ...finding, confidence }).success).toBe(
      true,
    );
  });
  test.each([-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects confidence %s",
    (confidence) => {
      expect(() => FindingSchema.parse({ ...finding, confidence })).toThrow(
        z.ZodError,
      );
    },
  );
  test.each(["info", "warning", "error", "critical"])(
    "accepts severity %s",
    (severity) => {
      expect(FindingSchema.safeParse({ ...finding, severity }).success).toBe(
        true,
      );
    },
  );
  test.each(Object.keys(finding))(
    "rejects missing required field %s",
    (key) => {
      const value: Record<string, unknown> = { ...finding };
      delete value[key];
      expect(() => FindingSchema.parse(value)).toThrow(z.ZodError);
    },
  );
  test.each([
    { severity: "fatal" },
    { category: "invalid" },
    { source: "unknown" },
    { shouldBlock: true },
    { title: "" },
    { location: { ...finding.location, path: "../file" } },
    { location: { ...finding.location, range: { startLine: 0, endLine: 1 } } },
  ])("rejects invalid finding %j", (override) => {
    expect(() => FindingSchema.parse({ ...finding, ...override })).toThrow(
      z.ZodError,
    );
  });
  test("supports base-side, file-level and global findings", () => {
    expect(
      FindingLocationSchema.safeParse({ ...finding.location, side: "base" })
        .success,
    ).toBe(true);
    expect(
      FindingSchema.safeParse({
        ...finding,
        location: { ...finding.location, range: null },
      }).success,
    ).toBe(true);
    expect(
      FindingSchema.safeParse({ ...finding, location: null }).success,
    ).toBe(true);
  });
});

describe("review and decision contracts", () => {
  test("round-trips a versioned review result as JSON", () => {
    const result = {
      schemaVersion: "1",
      findings: [finding],
      decision,
      coverage,
      diagnostics: [],
    };
    expect(
      ReviewResultSchema.parse(JSON.parse(JSON.stringify(result))),
    ).toEqual(result);
    expect(
      ReviewResultSchema.safeParse({ ...result, schemaVersion: "2" }).success,
    ).toBe(false);
  });
  test.each(["pass", "block", "indeterminate"])(
    "accepts decision status %s",
    (status) => {
      expect(
        GateDecisionSchema.safeParse({ ...decision, status }).success,
      ).toBe(true);
    },
  );
  test("rejects invalid status, counts, coverage and diagnostic paths", () => {
    expect(
      GateDecisionSchema.safeParse({ ...decision, status: "unknown" }).success,
    ).toBe(false);
    expect(
      GateDecisionSchema.safeParse({
        ...decision,
        counts: { ...decision.counts, error: -1 },
      }).success,
    ).toBe(false);
    for (const override of [
      { analyzedFiles: 2 },
      { analyzedChangedLines: 3 },
      { totalFiles: -1 },
      { analyzedFiles: 0 },
    ]) {
      expect(
        AnalysisCoverageSchema.safeParse({ ...coverage, ...override }).success,
      ).toBe(false);
    }
    expect(
      ReviewResultSchema.safeParse({
        schemaVersion: "1",
        findings: [],
        decision,
        coverage,
        diagnostics: [
          {
            code: "skipped",
            level: "warning",
            message: "Skipped",
            path: "/absolute",
          },
        ],
      }).success,
    ).toBe(false);
  });
  test("represents skipped files without marking coverage complete", () => {
    const partial = {
      ...coverage,
      analyzedFiles: 0,
      analyzedChangedLines: 0,
      complete: false,
      skippedFiles: [{ path: "image.png", reason: "binary" }],
    };
    expect(AnalysisCoverageSchema.parse(partial)).toEqual(partial);
  });
  test("validates review context and rejects malformed ranges and scope kinds", () => {
    const context = {
      path: "src/main.ts",
      side: "target",
      range: { startLine: 1, endLine: 2 },
      content: "example",
      source: "scope",
    };
    const unit = {
      id: "unit-1",
      fileChangeId: "change-1",
      path: context.path,
      primarySide: "target",
      scopeKind: "file",
      scopeName: null,
      range: context.range,
      changedRanges: [context.range],
      context: [context],
      estimatedByteLength: 7,
      fallbackReason: null,
      truncationReason: null,
    };
    expect(ReviewUnitSchema.parse(unit)).toEqual(unit);
    expect(
      ReviewUnitSchema.safeParse({ ...unit, scopeKind: "invalid" }).success,
    ).toBe(false);
    expect(
      ContextBlockSchema.safeParse({
        ...context,
        range: { startLine: 2, endLine: 1 },
      }).success,
    ).toBe(false);
  });
});
