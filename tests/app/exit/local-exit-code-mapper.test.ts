import { describe, expect, it } from "vitest";
import { evaluateGate } from "../../../src/engine/policy/index.js";
import { CoverageTracker } from "../../../src/engine/coverage/coverage-tracker.js";
import { mapDecisionToExitCode } from "../../../src/app/exit/local-exit-code-mapper.js";
import { finding } from "../../adapters/output/fixtures.js";

const complete = new CoverageTracker([]).snapshot();
const partial = { ...complete.coverage, complete: false };
describe("mapDecisionToExitCode", () => {
  it("passes complete empty reviews", () => {
    expect(mapDecisionToExitCode(evaluateGate([], complete), complete)).toBe(0);
  });
  it("maps blockers to 1", () => {
    expect(
      mapDecisionToExitCode(
        evaluateGate([finding({ severity: "error" })], complete),
        complete,
      ),
    ).toBe(1);
  });
  it.each(["fail-open", "fail-closed"] as const)(
    "respects local %s decisions on soft degradation",
    (onDegradation) => {
      const gate = evaluateGate([], partial, {
        coveragePolicy: { onDegradation },
      });
      expect(mapDecisionToExitCode(gate, partial)).toBe(
        onDegradation === "fail-open" ? 0 : 1,
      );
    },
  );
  it.each([
    new Error("Git corruption"),
    new Error("Invalid config"),
    new Error("Authentication"),
    new Error("Write failed"),
    new Error("Unhandled"),
  ])("gives hard errors priority over both pass and block %#", (error) => {
    for (const findings of [[], [finding({ severity: "critical" })]]) {
      expect(
        mapDecisionToExitCode(
          evaluateGate(findings, complete),
          complete,
          error,
        ),
      ).toBe(2);
    }
  });
  it("hard coverage wins even if the prior decision passed", () => {
    const gate = evaluateGate([], complete);
    expect(
      mapDecisionToExitCode(gate, { ...complete, state: "hard-failure" }),
    ).toBe(2);
    expect(mapDecisionToExitCode(gate, { ...complete, toolError: true })).toBe(
      2,
    );
  });
  it("rejects missing or indeterminate decisions and invalid coverage", () => {
    expect(mapDecisionToExitCode(null, complete)).toBe(2);
    expect(mapDecisionToExitCode(evaluateGate([], complete), null)).toBe(2);
    const { decision: _decision, ...legacy } = evaluateGate([], complete);
    expect(
      mapDecisionToExitCode({ ...legacy, status: "indeterminate" }, complete),
    ).toBe(2);
    expect(
      mapDecisionToExitCode(evaluateGate([], complete), {
        ...complete.coverage,
        analyzedFiles: 5,
      }),
    ).toBe(2);
  });
});
