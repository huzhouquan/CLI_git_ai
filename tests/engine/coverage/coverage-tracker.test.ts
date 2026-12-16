import { describe, expect, it } from "vitest";
import { validationContext } from "../../adapters/llm/fixtures.js";
import { AnalysisCoverageSchema } from "../../../src/domain/gate-decision.js";
import { ReviewResultSchema } from "../../../src/domain/review-result.js";
import {
  CoverageHardFailure,
  CoverageTracker,
  type HardReason,
  type SoftReason,
} from "../../../src/engine/coverage/coverage-tracker.js";
import { evaluateGate } from "../../../src/engine/policy/index.js";
import {
  AuthenticationError,
  ModelCancelledError,
  ModelTimeoutError,
  NetworkUnavailableError,
} from "../../../src/ports/semantic-reviewer.js";

function fixture() {
  const { fileChanges, units } = validationContext();
  const file = fileChanges[0];
  const unit = units[0];
  unit.syntax = [];
  const second = structuredClone(file);
  second.id = "change-2";
  second.basePath = second.targetPath = "src/b.ts";
  const other = structuredClone(unit);
  other.id = "unit-2";
  other.fileChangeId = second.id;
  other.path = "src/b.ts";
  for (const block of other.context) block.path = "src/b.ts";
  return { file, unit, second, other };
}

describe("CoverageTracker offline contract", () => {
  it("records missing deterministic syntax as degradation even without findings", () => {
    const { file, unit } = fixture();
    delete unit.syntax;
    const tracker = new CoverageTracker([file], ["deterministic"]);
    tracker.recordSuccess([unit], "deterministic");
    const report = tracker.finish();
    expect(report.state).toBe("soft-degradation");
    expect(report.coverage.complete).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({
        reason: "parse-fallback",
        layer: "deterministic",
      }),
    ]);
    expect(evaluateGate([], report).status).toBe("block");
    expect(
      evaluateGate([], report, {
        coveragePolicy: { onDegradation: "fail-open" },
      }).status,
    ).toBe("pass");
  });

  it("an empty syntax array is valid AST analysis, not lexical fallback", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file], ["deterministic"]);
    tracker.recordSuccess([unit], "deterministic");
    expect(tracker.finish().coverage.complete).toBe(true);
  });

  it("an empty source payload cannot claim its declared changedRanges were reviewed", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([{ ...unit, context: [] }]);
    const report = tracker.finish();
    expect(report.coverage.analyzedChangedLines).toBe(0);
    expect(report.coverage.complete).toBe(false);
  });

  it("a partial skip does not conceal other unreviewed lines in the same file", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.skipUnits([{ ...unit, context: [] }], "over-budget");
    const report = tracker.finish();
    expect(
      report.issues.find((issue) => issue.reason === "unreviewed")
        ?.changedLines,
    ).toEqual([{ side: "base", line: 4 }]);
  });

  it("deleted files use base-side positions", () => {
    const { file, unit } = fixture();
    const { target: _target, ...deleted } = file;
    deleted.kind = "deleted";
    deleted.targetPath = deleted.targetMode = null;
    deleted.hunks = [
      {
        baseRange: { startLine: 4, endLine: 4 },
        targetRange: null,
        lines: [
          {
            kind: "deletion",
            baseLine: 4,
            targetLine: null,
            content: "  return true;",
          },
        ],
      },
    ];
    const tracker = new CoverageTracker([deleted]);
    tracker.recordSuccess([
      {
        ...unit,
        primarySide: "base",
        context: unit.context.filter((block) => block.side === "base"),
      },
    ]);
    const report = tracker.finish();
    expect(report.state).toBe("complete");
    expect(report.files[0]?.layers.semantic).toEqual([
      { side: "base", line: 4 },
    ]);
  });

  it("renamed files keep both snapshot paths but count a single file", () => {
    const { file, unit } = fixture();
    file.kind = "renamed";
    file.basePath = "src/old.ts";
    for (const block of unit.context)
      if (block.side === "base") block.path = "src/old.ts";
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit]);
    expect(tracker.finish().coverage).toMatchObject({
      totalFiles: 1,
      analyzedChangedLines: 2,
      complete: true,
    });
  });

  it("metadata-only changes require explicit review and have no line ratio", () => {
    const { file, unit } = fixture();
    file.hunks = [];
    const tracker = new CoverageTracker([file]);
    expect(tracker.snapshot().coverage.complete).toBe(false);
    tracker.recordSuccess([{ ...unit, changedRanges: [] }]);
    expect(tracker.finish().coverage.complete).toBe(true);
    expect(tracker.finish().changedLineCoverageRatio).toBeNull();
  });

  it("required layer configuration is copied and cannot be empty", () => {
    const { file, unit } = fixture();
    expect(() => new CoverageTracker([file], [])).toThrow(CoverageHardFailure);
    const required: Array<"semantic" | "deterministic"> = ["semantic"];
    const tracker = new CoverageTracker([file], required);
    required[0] = "deterministic";
    tracker.recordSuccess([unit], "deterministic");
    expect(tracker.finish().coverage.complete).toBe(false);
  });

  it("does not treat no findings or pending units as complete", () => {
    const { file } = fixture();
    const report = new CoverageTracker([file]).finish();
    expect(report.state).toBe("soft-degradation");
    expect(report.coverage.analyzedChangedLines).toBe(0);
    expect(report.issues[0]?.reason).toBe("unreviewed");
  });

  it("counts base deletions and target additions separately and unions duplicate hunks/units", () => {
    const { file, unit } = fixture();
    file.hunks.push(structuredClone(file.hunks[0]));
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit, { ...unit, id: "overlap" }]);
    tracker.recordSuccess([unit]);
    const report = tracker.finish();
    expect(report.state).toBe("complete");
    expect(report.coverage).toEqual({
      totalFiles: 1,
      analyzedFiles: 1,
      totalChangedLines: 2,
      analyzedChangedLines: 2,
      skippedFiles: [],
      complete: true,
    });
    expect(report.changedLineCoverageRatio).toBe(1);
    expect(report.layers.semantic.analyzedChangedLines).toBe(2);
  });

  it("does not count surrounding unchanged scope lines", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit]);
    expect(tracker.finish().coverage.totalChangedLines).toBe(2);
  });

  it("records binary files automatically without inventing changed lines", () => {
    const { file } = fixture();
    const { base: _base, target: _target, ...binary } = file;
    const report = new CoverageTracker([
      { ...binary, isBinary: true, hunks: [] },
    ]).finish();
    expect(report.state).toBe("soft-degradation");
    expect(report.coverage.skippedFiles).toEqual([
      { path: file.targetPath, reason: "binary" },
    ]);
    expect(report.changedLineCoverageRatio).toBeNull();
    expect(report.fileCoverageRatio).toBe(0);
  });

  it.each<SoftReason>([
    "unsupported-language",
    "generated",
    "over-budget",
    "parse-failed",
  ])("all skipped %s is soft, never complete", (reason) => {
    const { file } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.skipFile(file.id, reason);
    tracker.skipFile(file.id, reason);
    const report = tracker.finish();
    expect(report.state).toBe("soft-degradation");
    expect(report.toolError).toBe(false);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]?.changedLines).toEqual([
      { side: "base", line: 4 },
      { side: "target", line: 4 },
    ]);
    expect(report.coverage.complete).toBe(false);
  });

  it("reports AST fallback separately from full semantic analysis", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([
      { ...unit, scopeKind: "fallback-window", fallbackReason: "parse-failed" },
    ]);
    const report = tracker.finish();
    expect(report.layers.fallback.analyzedChangedLines).toBe(2);
    expect(report.layers.semantic.analyzedChangedLines).toBe(0);
    expect(report.state).toBe("soft-degradation");
    expect(report.issues[0]?.reason).toBe("parse-fallback");
  });

  it("context truncation cannot advertise full coverage despite all lines being submitted", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([
      {
        ...unit,
        budget: {
          priority: 31,
          estimatedTokens: 20,
          truncated: true,
          omittedContextKinds: ["imports"],
        },
      },
    ]);
    const report = tracker.finish();
    expect(report.changedLineCoverageRatio).toBe(1);
    expect(report.coverage.complete).toBe(false);
    expect(report.issues[0]?.reason).toBe("over-budget");
  });

  it("separates static from semantic coverage without double counting", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit], "deterministic");
    expect(tracker.snapshot().state).toBe("soft-degradation");
    tracker.recordSuccess([unit], "semantic");
    const report = tracker.finish();
    expect(report.coverage.analyzedChangedLines).toBe(2);
    expect(report.layers.deterministic.analyzedChangedLines).toBe(2);
    expect(report.layers.semantic.analyzedChangedLines).toBe(2);
    expect(report.state).toBe("complete");
  });

  it("single exhausted batch plus another valid batch is soft regardless of order", () => {
    const { file, unit, second, other } = fixture();
    const reports = [false, true].map((reverse) => {
      const tracker = new CoverageTracker([file, second]);
      const success = () => tracker.recordSuccess([unit]);
      const failure = () =>
        tracker.recordFailure(
          [other],
          new ModelTimeoutError("secret must not leak"),
        );
      for (const action of reverse ? [failure, success] : [success, failure])
        action();
      return tracker.finish();
    });
    expect(reports[0]).toEqual(reports[1]);
    expect(reports[0]?.state).toBe("soft-degradation");
    expect(reports[0]?.changedLineCoverageRatio).toBe(0.5);
    expect(reports[0]?.fileCoverageRatio).toBe(0.5);
    expect(JSON.stringify(reports)).not.toContain("secret must not leak");
    expect(reports[0]?.issues[0]?.errorCode).toBe("model-timeout");
  });

  it.each([new ModelTimeoutError(), new NetworkUnavailableError()])(
    "all required API attempts failing is hard: %s",
    (error) => {
      const { file, unit } = fixture();
      const tracker = new CoverageTracker([file]);
      tracker.recordFailure([unit], error);
      expect(() => tracker.finish()).toThrow(CoverageHardFailure);
      expect(tracker.snapshot().state).toBe("hard-failure");
      expect(
        tracker
          .snapshot()
          .issues.some(
            (issue) => issue.reason === "required-analyzer-unavailable",
          ),
      ).toBe(true);
    },
  );

  it("a working static analyzer cannot hide required semantic unavailability", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit], "deterministic");
    tracker.recordFailure([unit], new ModelTimeoutError());
    expect(() => tracker.finish()).toThrow(CoverageHardFailure);
  });

  it("optional semantic failure is soft when deterministic analysis is required", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file], ["deterministic"]);
    tracker.recordSuccess([unit], "deterministic");
    tracker.recordFailure([unit], new ModelTimeoutError());
    expect(tracker.finish().state).toBe("soft-degradation");
  });

  it.each([
    new AuthenticationError(),
    new ModelCancelledError(),
    new Error("private detail"),
  ])("fatal exceptions interrupt immediately: %s", (error) => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit]);
    expect(() => tracker.recordFailure([unit], error)).toThrow(
      CoverageHardFailure,
    );
    expect(() => tracker.recordSuccess([unit])).toThrow(CoverageHardFailure);
    expect(() => tracker.finish()).toThrow(CoverageHardFailure);
    expect(tracker.snapshot().coverage.complete).toBe(false);
    expect(JSON.stringify(tracker.snapshot())).not.toContain("private detail");
  });

  it.each<HardReason>([
    "git-corruption",
    "invalid-configuration",
    "internal-contract",
    "output-failure",
    "unexpected-error",
    "required-analyzer-unavailable",
  ])("%s stays a tool error even after successful analysis", (reason) => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit]);
    expect(() => tracker.fail(reason)).toThrow(CoverageHardFailure);
    const report = tracker.snapshot();
    expect(report.toolError).toBe(true);
    expect(report.state).toBe("hard-failure");
    expect(report).not.toHaveProperty("findings");
    expect(report).not.toHaveProperty("decision");
  });

  it("rejects duplicate file identity and unknown/mismatched units as internal contracts", () => {
    const { file, unit } = fixture();
    expect(() => new CoverageTracker([file, file])).toThrow(
      CoverageHardFailure,
    );
    for (const invalid of [
      { ...unit, fileChangeId: "missing" },
      { ...unit, path: "wrong.ts" },
    ]) {
      const tracker = new CoverageTracker([file]);
      expect(() => tracker.recordSuccess([invalid])).toThrow(
        CoverageHardFailure,
      );
    }
  });

  it("does not retain mutable caller inputs or expose mutable report internals", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    file.hunks.length = 0;
    tracker.skipUnits([unit], "over-budget");
    tracker.snapshot().issues.length = 0;
    expect(tracker.finish().coverage.totalChangedLines).toBe(2);
    expect(tracker.finish().issues.length).toBeGreaterThan(0);
    expect(() => tracker.recordSuccess([unit])).toThrow(CoverageHardFailure);
  });

  it("empty repository has complete coverage but undefined ratios", () => {
    const report = new CoverageTracker([]).finish();
    expect(report.state).toBe("complete");
    expect(report.changedLineCoverageRatio).toBeNull();
    expect(report.fileCoverageRatio).toBeNull();
  });

  it("survives ReviewResult schema validation and JSON round trip without extra coverage fields", () => {
    const { file, unit } = fixture();
    const tracker = new CoverageTracker([file]);
    tracker.recordSuccess([unit]);
    const { coverage } = tracker.finish();
    expect(AnalysisCoverageSchema.parse(coverage)).toEqual(coverage);
    const result = ReviewResultSchema.parse({
      schemaVersion: "1",
      findings: [],
      coverage,
      diagnostics: [],
      decision: {
        status: "indeterminate",
        blockingFindingIds: [],
        triggers: [],
        counts: { info: 0, warning: 0, error: 0, critical: 0 },
        coverage,
      },
    });
    expect(
      ReviewResultSchema.parse(JSON.parse(JSON.stringify(result))).coverage,
    ).toEqual(coverage);
  });
});
