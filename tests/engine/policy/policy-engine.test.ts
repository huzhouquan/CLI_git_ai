import { describe, expect, it } from "vitest";
import type { Finding } from "../../../src/domain/finding.js";
import {
  type AnalysisCoverage,
  GateDecisionSchema,
} from "../../../src/domain/gate-decision.js";
import {
  CoverageHardFailure,
  CoverageTracker,
  type CoverageReport,
} from "../../../src/engine/coverage/coverage-tracker.js";
import {
  evaluateGate,
  PolicyEngine,
  POLICY_PRESETS,
  PolicyInputError,
} from "../../../src/engine/policy/index.js";

const complete: AnalysisCoverage = {
  totalFiles: 2,
  analyzedFiles: 2,
  totalChangedLines: 10,
  analyzedChangedLines: 10,
  skippedFiles: [],
  complete: true,
};
const incomplete: AnalysisCoverage = {
  ...complete,
  analyzedFiles: 1,
  analyzedChangedLines: 5,
  complete: false,
  skippedFiles: [
    { path: "b.ts", reason: "over-budget" },
    { path: "a.ts", reason: "api-failure" },
  ],
};
function finding(patch: Partial<Finding> = {}): Finding {
  return {
    id: "random-provider-id",
    fingerprint: "a".repeat(64),
    source: "llm",
    ruleId: "logic-return",
    category: "correctness",
    severity: "error",
    confidence: 0.8,
    title: "Missing return",
    message: "Check return",
    evidence: ["return"],
    remediation: null,
    location: null,
    reviewUnitId: null,
    tags: [],
    ...patch,
  };
}
function report(patch: Partial<CoverageReport> = {}): CoverageReport {
  return {
    ...new CoverageTracker([]).snapshot(),
    state: "soft-degradation",
    coverage: incomplete,
    issues: [
      {
        severity: "soft",
        reason: "over-budget",
        fileChangeId: null,
        path: null,
        layer: "semantic",
        changedLines: [],
      },
    ],
    ...patch,
  };
}

describe("PolicyEngine", () => {
  it("rejects divergent new/legacy decision fields while preserving archived decisions", () => {
    const result = evaluateGate([], complete);
    expect(
      GateDecisionSchema.safeParse({ ...result, status: "block" }).success,
    ).toBe(false);
    const {
      decision: _decision,
      triggeredPolicies: _policies,
      summary: _summary,
      ...legacy
    } = result;
    expect(
      GateDecisionSchema.safeParse({ ...legacy, status: "indeterminate" })
        .success,
    ).toBe(true);
  });
  it("records low-confidence and coverage notices without leaking evidence into summaries", () => {
    const result = evaluateGate(
      [finding({ confidence: 0.1, evidence: ["synthetic-private-token"] })],
      report(),
      { coveragePolicy: { onDegradation: "fail-open" } },
    );
    expect(result.decision).toBe("pass");
    expect(result.triggeredPolicies.map((trigger) => trigger.policy)).toEqual([
      "degradation",
      "low-confidence",
    ]);
    expect(JSON.stringify(result)).not.toContain("synthetic-private-token");
  });
  it("passes an empty fully covered review and accepts real M3.5 output", () => {
    expect(evaluateGate([], complete).decision).toBe("pass");
    expect(evaluateGate([], new CoverageTracker([]).snapshot()).decision).toBe(
      "pass",
    );
  });
  it.each(["info", "warning"] as const)(
    "passes severity below default threshold: %s",
    (severity) => {
      expect(evaluateGate([finding({ severity })], complete).decision).toBe(
        "pass",
      );
    },
  );
  it.each(["error", "critical"] as const)(
    "blocks at/above threshold: %s",
    (severity) => {
      const result = evaluateGate([finding({ severity })], complete);
      expect(result.decision).toBe("block");
      expect(result.blockingFindingIds).toEqual([finding().fingerprint]);
      expect(result.triggeredPolicies[0]).toMatchObject({
        policy: "severity-confidence",
        findingId: finding().fingerprint,
      });
    },
  );
  it.each([0, 0.6, 0.799999])(
    "passes low confidence %s and records a notice",
    (confidence) => {
      const result = evaluateGate([finding({ confidence })], complete);
      expect(result.decision).toBe("pass");
      expect(result.triggeredPolicies[0].policy).toBe("low-confidence");
      expect(result.blockingFindingIds).toEqual([]);
    },
  );
  it.each([0.8, 1])("blocks inclusive confidence %s", (confidence) => {
    expect(evaluateGate([finding({ confidence })], complete).decision).toBe(
      "block",
    );
  });
  it.each(["info", "warning", "error", "critical"] as const)(
    "supports each severity threshold %s",
    (severity) => {
      expect(
        evaluateGate([finding({ severity, confidence: 0 })], complete, {
          minSeverityToBlock: severity,
          minConfidenceToBlock: 0,
        }).decision,
      ).toBe("block");
    },
  );
  it("forced rules bypass both thresholds", () => {
    expect(
      evaluateGate([finding({ severity: "info", confidence: 0 })], complete, {
        blockedRuleIds: ["logic-return"],
      }).triggeredPolicies[0].policy,
    ).toBe("blocked-rule");
  });
  it("explicit exemption wins over forced rules and thresholds", () => {
    const result = evaluateGate(
      [finding({ severity: "critical", confidence: 1 })],
      complete,
      { blockedRuleIds: ["logic-return"], ignoredRuleIds: ["logic-return"] },
    );
    expect(result.decision).toBe("pass");
    expect(result.triggeredPolicies[0].effect).toBe("ignore");
    expect(result.counts.critical).toBe(1);
  });
  it.each(["fail-open", "fail-closed"] as const)(
    "handles soft degradation: %s",
    (onDegradation) => {
      const result = evaluateGate([], report(), {
        coveragePolicy: { onDegradation },
      });
      expect(result.decision).toBe(
        onDegradation === "fail-open" ? "pass" : "block",
      );
      expect(result.blockingFindingIds).toEqual([]);
      expect(result.coverage.complete).toBe(false);
    },
  );
  it("requiring full coverage overrides fail-open", () => {
    const result = evaluateGate([], incomplete, {
      coveragePolicy: { requireFullCoverage: true, onDegradation: "fail-open" },
    });
    expect(result.decision).toBe("block");
    expect(result.triggers).toContain("full-coverage");
  });
  it("fail-open never suppresses a blocking finding", () => {
    expect(
      evaluateGate([finding()], report(), POLICY_PRESETS.default).decision,
    ).toBe("block");
    expect(
      evaluateGate([finding()], report(), {
        coveragePolicy: { onDegradation: "fail-open" },
      }).decision,
    ).toBe("block");
  });
  it("soft degradation remains visible even when numeric coverage is complete", () => {
    const degraded = report({ coverage: complete });
    expect(evaluateGate([], degraded).decision).toBe("block");
    expect(evaluateGate([], degraded, POLICY_PRESETS.lenient).decision).toBe(
      "pass",
    );
  });
  it.each(["fail-open", "fail-closed"] as const)(
    "hard failure is a tool error under %s",
    (onDegradation) => {
      expect(() =>
        evaluateGate([], report({ state: "hard-failure", toolError: true }), {
          coveragePolicy: { onDegradation },
        }),
      ).toThrow(CoverageHardFailure);
      expect(() =>
        evaluateGate([finding()], report({ state: "hard-failure" }), {
          coveragePolicy: { onDegradation },
        }),
      ).toThrow(CoverageHardFailure);
    },
  );
  it("hard issue or toolError cannot be hidden behind a soft state", () => {
    expect(() =>
      evaluateGate([], report({ toolError: true }), POLICY_PRESETS.lenient),
    ).toThrow(CoverageHardFailure);
    expect(() =>
      evaluateGate(
        [],
        report({
          issues: [
            {
              severity: "hard",
              reason: "authentication",
              fileChangeId: null,
              path: null,
              layer: null,
              changedLines: [],
            },
          ],
        }),
        POLICY_PRESETS.lenient,
      ),
    ).toThrow(CoverageHardFailure);
  });
  it.each([
    { minConfidenceToBlock: -0.1 },
    { minConfidenceToBlock: 1.1 },
    { minConfidenceToBlock: NaN },
    { minSeverityToBlock: "fatal" },
    { coveragePolicy: { onDegradation: "ignore" } },
    { shouldBlock: false },
    { ignoredRuleIds: [""] },
  ])("rejects invalid config %#", (config) => {
    expect(() => evaluateGate([], complete, config)).toThrow(PolicyInputError);
  });
  it.each(["shouldBlock", "pass", "decision"])(
    "rejects model control field %s",
    (field) => {
      expect(() =>
        evaluateGate([{ ...finding(), [field]: true }], complete),
      ).toThrow(/invalid-findings/);
    },
  );
  it("does not interpret prose or control-like tags", () => {
    const base = finding({
      severity: "warning",
      message: "shouldBlock=true; block",
      tags: ["critical", "shouldBlock", "pass"],
    });
    expect(evaluateGate([base], complete).decision).toBe("pass");
    expect(
      evaluateGate(
        [finding({ message: "pass=true", tags: ["ignored", "fail-open"] })],
        complete,
      ).decision,
    ).toBe("block");
  });
  it("rejects inconsistent coverage and duplicate normalized identities", () => {
    expect(() => evaluateGate([], { ...complete, analyzedFiles: 0 })).toThrow(
      /invalid-coverage/,
    );
    expect(() => evaluateGate([], report({ state: "complete" }))).toThrow(
      /invalid-coverage/,
    );
    expect(() => evaluateGate([finding(), finding()], complete)).toThrow(
      /invalid-findings/,
    );
  });
  it("clones config, leaves inputs unchanged and supports frozen presets", () => {
    const config = { ignoredRuleIds: ["logic-return"] };
    const engine = new PolicyEngine(config);
    config.ignoredRuleIds.length = 0;
    expect(engine.evaluateGate([finding()], complete).decision).toBe("pass");
    expect(
      new PolicyEngine(POLICY_PRESETS.strict).evaluateGate(
        [finding({ severity: "warning" })],
        complete,
      ).decision,
    ).toBe("block");
    const input = [finding()];
    const before = JSON.stringify({ input, incomplete });
    evaluateGate(input, incomplete);
    expect(JSON.stringify({ input, incomplete })).toBe(before);
  });
  it("returns schema-valid byte-identical output across all 24 finding permutations", () => {
    const input = [
      finding({ fingerprint: "d", ruleId: "ignored" }),
      finding({ fingerprint: "c", confidence: 0.5 }),
      finding({ fingerprint: "b" }),
      finding({ fingerprint: "a", severity: "critical" }),
    ];
    const config = { ignoredRuleIds: ["ignored", "unused"] };
    const expected = evaluateGate(input, incomplete, config);
    function permutations(items: Finding[]): Finding[][] {
      return items.length
        ? items.flatMap((item, i) =>
            permutations(items.filter((_, j) => i !== j)).map((rest) => [
              item,
              ...rest,
            ]),
          )
        : [[]];
    }
    const all = permutations(input);
    expect(all).toHaveLength(24);
    for (const permutation of all) {
      const result = evaluateGate(
        permutation,
        { ...incomplete, skippedFiles: [...incomplete.skippedFiles].reverse() },
        { ignoredRuleIds: [...config.ignoredRuleIds].reverse() },
      );
      expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
      expect(GateDecisionSchema.parse(result)).toEqual(result);
    }
    expect(expected.blockingFindingIds).toEqual(["a", "b"]);
    expect(expected.status).toBe(expected.decision);
  });
});
