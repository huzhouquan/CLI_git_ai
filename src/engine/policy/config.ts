import { z } from "zod";
import { RepositoryPathSchema } from "../../domain/repository-path.js";
import { FindingSeveritySchema } from "../../domain/finding.js";

const ruleIds = z
  .array(
    z
      .string()
      .min(1)
      .refine((value) => value === value.trim()),
  )
  .default([]);
export const PolicyConfigSchema = z.strictObject({
  minSeverityToBlock: FindingSeveritySchema.default("error"),
  minConfidenceToBlock: z.number().finite().min(0).max(1).default(0.8),
  blockedRuleIds: ruleIds,
  ignoredRuleIds: ruleIds,
  exemptions: z
    .array(
      z.strictObject({
        path: RepositoryPathSchema,
        ruleId: z.string().min(1),
        reason: z.string().trim().min(1).max(200),
      }),
    )
    .default([]),
  coveragePolicy: z
    .strictObject({
      requireFullCoverage: z.boolean().default(false),
      onDegradation: z
        .enum(["fail-open", "fail-closed"])
        .default("fail-closed"),
    })
    .prefault({}),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;
export type PolicyConfigInput = z.input<typeof PolicyConfigSchema>;

function preset(input: PolicyConfigInput) {
  const config = PolicyConfigSchema.parse(input);
  return Object.freeze({
    ...config,
    blockedRuleIds: Object.freeze(config.blockedRuleIds),
    exemptions: Object.freeze(
      config.exemptions.map((entry) => Object.freeze(entry)),
    ),
    ignoredRuleIds: Object.freeze(config.ignoredRuleIds),
    coveragePolicy: Object.freeze(config.coveragePolicy),
  });
}
export const POLICY_PRESETS = Object.freeze({
  default: preset({}),
  strict: preset({
    minSeverityToBlock: "warning",
    minConfidenceToBlock: 0.8,
    coveragePolicy: { requireFullCoverage: true, onDegradation: "fail-closed" },
  }),
  lenient: preset({
    minSeverityToBlock: "critical",
    minConfidenceToBlock: 0.9,
    coveragePolicy: { requireFullCoverage: false, onDegradation: "fail-open" },
  }),
});
export const DEFAULT_POLICY_CONFIG = POLICY_PRESETS.default;
