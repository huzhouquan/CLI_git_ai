import { z } from "zod";
import { LineRangeSchema } from "./line-range.js";
import { RepositoryPathSchema } from "./repository-path.js";

export const FindingSeveritySchema = z.enum([
  "info",
  "warning",
  "error",
  "critical",
]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingCategorySchema = z.enum([
  "deterministic",
  "correctness",
  "security",
  "performance",
  "maintainability",
  "style",
  "testing",
  "documentation",
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

/** null range denotes a file-level finding; null location denotes a global finding. */
export const FindingLocationSchema = z.strictObject({
  path: RepositoryPathSchema,
  side: z.enum(["base", "target"]),
  range: LineRangeSchema.nullable(),
});
export type FindingLocation = z.infer<typeof FindingLocationSchema>;

/** Strict parsing rejects policy fields such as shouldBlock instead of stripping them. */
export const FindingSchema = z.strictObject({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  source: z.enum(["deterministic", "llm"]),
  ruleId: z.string().min(1),
  category: FindingCategorySchema,
  severity: FindingSeveritySchema,
  confidence: z.number().min(0).max(1),
  title: z.string().min(1),
  message: z.string().min(1),
  evidence: z.array(z.string().min(1)),
  remediation: z.string().min(1).nullable(),
  location: FindingLocationSchema.nullable(),
  reviewUnitId: z.string().min(1).nullable(),
  risk: z
    .enum(["introduced", "existing", "resolved", "modified", "uncertain"])
    .optional(),
  tags: z.array(z.string().min(1)),
});

export type Finding = z.infer<typeof FindingSchema>;
