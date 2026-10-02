import {
  AnalysisCoverageSchema,
  GateDecisionSchema,
  type AnalysisCoverage,
  type GateDecision,
} from "../../domain/gate-decision.js";
import type { CoverageReport } from "../../engine/coverage/coverage-tracker.js";

/** Hard failure is sticky and always wins, even if an earlier policy blocked. */
export function mapDecisionToExitCode(
  gateDecision: GateDecision | null | undefined,
  coverage: AnalysisCoverage | CoverageReport | null | undefined,
  hardError?: unknown,
): 0 | 1 | 2 {
  if (hardError !== undefined && hardError !== null) return 2;
  if (!coverage) return 2;
  if (
    "coverage" in coverage &&
    (coverage.toolError ||
      coverage.state === "hard-failure" ||
      coverage.issues.some((issue) => issue.severity === "hard"))
  )
    return 2;
  const data = "coverage" in coverage ? coverage.coverage : coverage;
  if (!AnalysisCoverageSchema.safeParse(data).success) return 2;
  const parsed = GateDecisionSchema.safeParse(gateDecision);
  if (!parsed.success || parsed.data.status === "indeterminate") return 2;
  return parsed.data.status === "block" ? 1 : 0;
}
