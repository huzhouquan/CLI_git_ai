import { z } from "zod";
import { RepositoryPathSchema } from "./repository-path.js";

export const AnalysisCoverageSchema = z
  .strictObject({
    totalFiles: z.number().int().nonnegative(),
    analyzedFiles: z.number().int().nonnegative(),
    totalChangedLines: z.number().int().nonnegative(),
    analyzedChangedLines: z.number().int().nonnegative(),
    skippedFiles: z.array(
      z.strictObject({
        path: RepositoryPathSchema,
        reason: z.string().min(1),
      }),
    ),
    complete: z.boolean(),
  })
  .refine(
    (coverage) =>
      coverage.analyzedFiles <= coverage.totalFiles &&
      coverage.analyzedChangedLines <= coverage.totalChangedLines &&
      (!coverage.complete ||
        (coverage.analyzedFiles === coverage.totalFiles &&
          coverage.analyzedChangedLines === coverage.totalChangedLines &&
          coverage.skippedFiles.length === 0)),
    { message: "Coverage counts and completeness must be consistent" },
  );

export type AnalysisCoverage = z.infer<typeof AnalysisCoverageSchema>;

export const TriggeredPolicySchema = z.strictObject({
  policy: z.enum([
    "incremental-risk",
    "ignored-rule",
    "blocked-rule",
    "severity-confidence",
    "low-confidence",
    "full-coverage",
    "degradation",
  ]),
  effect: z.enum(["block", "notice", "ignore"]),
  findingId: z.string().min(1).nullable(),
  ruleId: z.string().min(1).nullable(),
  reason: z.string().min(1),
});

/** Records a decision; this schema does not evaluate policy or map exit codes. */
export const GateDecisionSchema = z
  .strictObject({
    status: z.enum(["pass", "block", "indeterminate"]),
    blockingFindingIds: z.array(z.string().min(1)),
    triggers: z.array(z.string().min(1)),
    counts: z.strictObject({
      info: z.number().int().nonnegative(),
      warning: z.number().int().nonnegative(),
      error: z.number().int().nonnegative(),
      critical: z.number().int().nonnegative(),
    }),
    coverage: AnalysisCoverageSchema,
    /** Optional for archived results; PolicyEngine always supplies these fields. */
    decision: z.enum(["pass", "block"]).optional(),
    triggeredPolicies: z.array(TriggeredPolicySchema).optional(),
    summary: z.string().min(1).optional(),
  })
  .refine(
    (value) => value.decision === undefined || value.decision === value.status,
    {
      message: "Decision and status must agree",
      path: ["decision"],
    },
  );

export type GateDecision = z.infer<typeof GateDecisionSchema>;
