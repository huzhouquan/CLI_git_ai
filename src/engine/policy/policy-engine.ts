import { z } from "zod";
import { type Finding, FindingSchema } from "../../domain/finding.js";
import {
  type AnalysisCoverage,
  AnalysisCoverageSchema,
  type GateDecision,
  GateDecisionSchema,
  type TriggeredPolicySchema,
} from "../../domain/gate-decision.js";
import {
  CoverageHardFailure,
  type CoverageReport,
} from "../coverage/coverage-tracker.js";
import { PolicyConfigSchema } from "./config.js";

export type PolicyGateDecision = GateDecision & {
  decision: "pass" | "block";
  triggeredPolicies: z.infer<typeof TriggeredPolicySchema>[];
  summary: string;
};
export class PolicyInputError extends Error {
  constructor(
    readonly code: "invalid-config" | "invalid-findings" | "invalid-coverage",
  ) {
    super(`Policy input rejected: ${code}`);
    this.name = "PolicyInputError";
  }
}
const rank = { info: 0, warning: 1, error: 2, critical: 3 } as const;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const reportSchema = z.object({
  state: z.enum(["complete", "soft-degradation", "hard-failure"]),
  toolError: z.boolean(),
  coverage: AnalysisCoverageSchema,
  issues: z.array(
    z.object({ severity: z.enum(["soft", "hard"]), reason: z.string().min(1) }),
  ),
});

/** Pure local evaluation. Model text/tags never act as control instructions. */
export function evaluateGate(
  findings: readonly Finding[],
  coverage: AnalysisCoverage | CoverageReport,
  config: unknown = {},
): PolicyGateDecision {
  const settings = PolicyConfigSchema.safeParse(config);
  if (!settings.success) throw new PolicyInputError("invalid-config");
  let analyzed: AnalysisCoverage;
  let soft = false;
  if (coverage && typeof coverage === "object" && "coverage" in coverage) {
    const parsed = reportSchema.safeParse(coverage);
    if (!parsed.success) throw new PolicyInputError("invalid-coverage");
    const report = parsed.data;
    if (
      report.state === "hard-failure" ||
      report.toolError ||
      report.issues.some((issue) => issue.severity === "hard")
    )
      throw new CoverageHardFailure(coverage);
    soft =
      report.state === "soft-degradation" ||
      report.issues.some((issue) => issue.severity === "soft");
    if (report.state === "complete" && (!report.coverage.complete || soft))
      throw new PolicyInputError("invalid-coverage");
    analyzed = report.coverage;
  } else {
    const parsed = AnalysisCoverageSchema.safeParse(coverage);
    if (!parsed.success) throw new PolicyInputError("invalid-coverage");
    analyzed = parsed.data;
  }
  const validated = z.array(FindingSchema).safeParse(findings);
  if (!validated.success) throw new PolicyInputError("invalid-findings");
  // 4.2 output has one entry per fingerprint; reject conflicting identity rather than guess.
  if (
    new Set(validated.data.map((f) => f.fingerprint)).size !==
    validated.data.length
  )
    throw new PolicyInputError("invalid-findings");
  const policy = settings.data;
  const ignored = new Set(policy.ignoredRuleIds);
  const forced = new Set(policy.blockedRuleIds);
  const blocking = new Set<string>();
  const triggeredPolicies: PolicyGateDecision["triggeredPolicies"] = [];
  const counts = { info: 0, warning: 0, error: 0, critical: 0 };
  const record = (
    name: z.infer<typeof TriggeredPolicySchema>["policy"],
    effect: "block" | "notice" | "ignore",
    reason: string,
    finding?: Finding,
  ) => {
    triggeredPolicies.push({
      policy: name,
      effect,
      findingId: finding?.fingerprint ?? null,
      ruleId: finding?.ruleId ?? null,
      reason,
    });
    if (effect === "block" && finding) blocking.add(finding.fingerprint);
  };
  for (const finding of validated.data) {
    counts[finding.severity]++;
    const exemption = policy.exemptions.find(
      (e) => e.path === finding.location?.path && e.ruleId === finding.ruleId,
    );
    if (ignored.has(finding.ruleId))
      record(
        "ignored-rule",
        "ignore",
        "Rule explicitly exempted by local configuration",
        finding,
      );
    else if (forced.has(finding.ruleId))
      record(
        "blocked-rule",
        "block",
        "Rule explicitly blocked regardless of severity or confidence",
        finding,
      );
    else if (exemption)
      record("ignored-rule", "ignore", exemption.reason, finding);
    else if (
      finding.source === "deterministic" &&
      (finding.risk === "existing" || finding.risk === "resolved")
    )
      record(
        "incremental-risk",
        "notice",
        `Risk ${finding.risk} in this change`,
        finding,
      );
    else if (rank[finding.severity] >= rank[policy.minSeverityToBlock]) {
      if (finding.confidence >= policy.minConfidenceToBlock)
        record(
          "severity-confidence",
          "block",
          `Severity >= ${policy.minSeverityToBlock}; confidence >= ${policy.minConfidenceToBlock}`,
          finding,
        );
      else
        record(
          "low-confidence",
          "notice",
          `Confidence below ${policy.minConfidenceToBlock}; finding does not block`,
          finding,
        );
    }
  }
  if (!analyzed.complete && policy.coveragePolicy.requireFullCoverage)
    record(
      "full-coverage",
      "block",
      "Full coverage required but analysis is incomplete",
    );
  if (soft || !analyzed.complete) {
    const closed = policy.coveragePolicy.onDegradation === "fail-closed";
    record(
      "degradation",
      closed ? "block" : "notice",
      closed
        ? "Degraded analysis: fail-closed"
        : "Degraded analysis: fail-open; finding blockers remain effective",
    );
  }
  triggeredPolicies.sort(
    (a, b) =>
      compare(a.policy, b.policy) ||
      compare(a.findingId ?? "", b.findingId ?? "") ||
      compare(a.ruleId ?? "", b.ruleId ?? "") ||
      compare(a.effect, b.effect) ||
      compare(a.reason, b.reason),
  );
  const blockingFindingIds = [...blocking].sort(compare);
  const decision = triggeredPolicies.some(
    (trigger) => trigger.effect === "block",
  )
    ? "block"
    : "pass";
  const canonicalCoverage = {
    ...analyzed,
    skippedFiles: [...analyzed.skippedFiles].sort(
      (a, b) => compare(a.path, b.path) || compare(a.reason, b.reason),
    ),
  };
  const summary = `${decision.toUpperCase()}: ${validated.data.length} findings; ${blockingFindingIds.length} blocking findings; coverage ${analyzed.complete ? "complete" : "incomplete"}; degradation ${soft || !analyzed.complete ? "present" : "none"}.`;
  const result: PolicyGateDecision = {
    status: decision,
    decision,
    blockingFindingIds,
    triggeredPolicies,
    summary,
    triggers: [
      ...new Set(
        triggeredPolicies
          .filter((trigger) => trigger.effect === "block")
          .map((trigger) => trigger.policy),
      ),
    ].sort(compare),
    counts,
    coverage: canonicalCoverage,
  };
  GateDecisionSchema.parse(result);
  return result;
}

export class PolicyEngine {
  private readonly config;
  constructor(config: unknown = {}) {
    const parsed = PolicyConfigSchema.safeParse(config);
    if (!parsed.success) throw new PolicyInputError("invalid-config");
    this.config = parsed.data;
  }
  evaluateGate(
    findings: readonly Finding[],
    coverage: AnalysisCoverage | CoverageReport,
  ): PolicyGateDecision {
    return evaluateGate(findings, coverage, this.config);
  }
}
