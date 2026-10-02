import { z } from "zod";
import { LineRangeSchema } from "./line-range.js";
import { RepositoryPathSchema } from "./repository-path.js";

export const ReviewScopeKindSchema = z.enum([
  "function",
  "method",
  "class",
  "interface",
  "module",
  "file",
  "fallback-window",
]);

export type ReviewScopeKind = z.infer<typeof ReviewScopeKindSchema>;

export const ContextBlockSchema = z.strictObject({
  path: RepositoryPathSchema,
  side: z.enum(["base", "target"]),
  range: LineRangeSchema.nullable(),
  content: z.string(),
  source: z.enum([
    "scope",
    "patch",
    "imports",
    "declaration",
    "adjacent",
    "fallback",
  ]),
});

export type ContextBlock = z.infer<typeof ContextBlockSchema>;

/** Initial estimates only; scheduling/tokenization remains a later milestone. */
export const ReviewUnitBudgetSchema = z.strictObject({
  priority: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  truncated: z.boolean(),
  omittedContextKinds: z.array(ContextBlockSchema.shape.source),
});
export type ReviewUnitBudget = z.infer<typeof ReviewUnitBudgetSchema>;

/** Data contract only: no syntax traversal or budget scheduling. */
export const ReviewUnitSchema = z.strictObject({
  id: z.string().min(1),
  fileChangeId: z.string().min(1),
  path: RepositoryPathSchema,
  primarySide: z.enum(["base", "target"]),
  scopeKind: ReviewScopeKindSchema,
  scopeName: z.string().min(1).nullable(),
  range: LineRangeSchema.nullable(),
  changedRanges: z.array(LineRangeSchema),
  context: z.array(ContextBlockSchema),
  estimatedByteLength: z.number().int().nonnegative(),
  fallbackReason: z.string().min(1).nullable(),
  truncationReason: z.string().min(1).nullable(),
  // Optional for archived M1/M2 contracts; new builders always populate this.
  budget: ReviewUnitBudgetSchema.optional(),
  /** Absolute 1-based syntax ranges; no native nodes or parser offsets. */
  syntax: z
    .array(
      z.strictObject({
        kind: z.enum(["call", "construct", "debugger", "comment", "string"]),
        range: LineRangeSchema,
        // Columns are 1-based UTF-16, end exclusive, local to each endpoint line.
        startColumn: z.number().int().positive(),
        endColumn: z.number().int().positive(),
        callee: z.string().nullable(),
      }),
    )
    .optional(),
});

export type ReviewUnit = z.infer<typeof ReviewUnitSchema>;
