import { readFile } from "node:fs/promises";
import { z } from "zod";
import { PolicyConfigSchema } from "../../engine/policy/index.js";

export class ReviewInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ReviewConfigSchema = z.strictObject({
  policy: PolicyConfigSchema.prefault({}),
  semantic: z
    .strictObject({
      enabled: z.boolean().default(false),
      model: z.string().min(1).default("glm-4-flash"),
      baseURL: z.url().default("https://open.bigmodel.cn/api/paas/v4"),
      maxRetries: count.max(5).default(0),
      timeoutMs: count.min(1).max(300000).default(30000),
      maxCompletionTokens: count.min(1).default(1024),
    })
    .prefault({}),
  budget: z
    .strictObject({
      repoMaxTokens: count.default(100000),
      fileMaxTokens: count.default(50000),
      maxUnitsPerFile: count.default(100),
      maxTokensPerUnit: count.default(12000),
      maxTokensPerRequest: count.default(16000),
      safetyMargin: count.default(256),
    })
    .prefault({}),
});
export type ReviewConfig = z.infer<typeof ReviewConfigSchema>;
export async function loadReviewConfig(path?: string): Promise<ReviewConfig> {
  try {
    return ReviewConfigSchema.parse(
      path ? JSON.parse(await readFile(path, "utf8")) : {},
    );
  } catch (error) {
    const fields =
      error instanceof z.ZodError
        ? error.issues.map((i) => i.path.join(".")).filter(Boolean)
        : [];
    throw new ReviewInputError(
      "CONFIG_INVALID",
      "Invalid review configuration. " +
        (fields.length
          ? `Check ${fields.join(", ")}`
          : "Check --config path, JSON syntax and allowed keys."),
    );
  }
}
