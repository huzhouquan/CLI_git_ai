import { z } from "zod";
import { LineRangeSchema } from "./line-range.js";

export const DiffLineSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("context"),
    content: z.string(),
    baseLine: z.number().int().positive(),
    targetLine: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("addition"),
    content: z.string(),
    baseLine: z.null(),
    targetLine: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("deletion"),
    content: z.string(),
    baseLine: z.number().int().positive(),
    targetLine: z.null(),
  }),
]);

export type DiffLine = z.infer<typeof DiffLineSchema>;

export const DiffHunkSchema = z
  .strictObject({
    header: z.string().startsWith("@@ ").optional(),
    baseRange: LineRangeSchema.nullable(),
    targetRange: LineRangeSchema.nullable(),
    lines: z.array(DiffLineSchema).min(1),
  })
  .superRefine((hunk, ctx) => {
    for (const side of ["base", "target"] as const) {
      const range = hunk[`${side}Range`];
      const numbers = hunk.lines.flatMap((line) => {
        const number = line[`${side}Line`];
        return number === null ? [] : [number];
      });
      if (
        range === null
          ? numbers.length !== 0
          : numbers.length !== range.endLine - range.startLine + 1 ||
            numbers.some((number, index) => number !== range.startLine + index)
      ) {
        ctx.addIssue({
          code: "custom",
          path: [`${side}Range`],
          message: "Range must match the contiguous source lines on this side",
        });
      }
    }
  });

export type DiffHunk = z.infer<typeof DiffHunkSchema>;
