import { z } from "zod";

/** revisionId is opaque; byteLength is the original byte count from the adapter. */
export const SourceSnapshotSchema = z.strictObject({
  revisionId: z.string().min(1),
  content: z.string(),
  byteLength: z.number().int().nonnegative(),
  encoding: z.literal("utf-8"),
  eol: z.enum(["lf", "crlf", "mixed", "none"]),
});

export type SourceSnapshot = z.infer<typeof SourceSnapshotSchema>;
