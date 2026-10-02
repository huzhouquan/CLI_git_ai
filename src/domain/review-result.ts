import { z } from "zod";
import { FindingSchema } from "./finding.js";
import { AnalysisCoverageSchema, GateDecisionSchema } from "./gate-decision.js";
import { RepositoryPathSchema } from "./repository-path.js";

export const ReviewResultSchema = z.strictObject({
  schemaVersion: z.literal("1"),
  findings: z.array(FindingSchema),
  decision: GateDecisionSchema,
  coverage: AnalysisCoverageSchema,
  diagnostics: z.array(
    z.strictObject({
      code: z.string().min(1),
      level: z.enum(["info", "warning", "error"]),
      message: z.string().min(1),
      path: RepositoryPathSchema.nullable(),
    }),
  ),
});

export type ReviewResult = z.infer<typeof ReviewResultSchema>;
