import { z } from "zod";

/** Inclusive, 1-based source line range. Empty sides use null, never line 0. */
export const LineRangeSchema = z
  .strictObject({
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .refine((range) => range.startLine <= range.endLine, {
    message: "endLine must be >= startLine",
    path: ["endLine"],
  });

export type LineRange = z.infer<typeof LineRangeSchema>;
