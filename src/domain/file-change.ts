import { z } from "zod";
import { DiffHunkSchema } from "./diff-hunk.js";
import { RepositoryPathSchema } from "./repository-path.js";
import { SourceSnapshotSchema } from "./source-snapshot.js";

export const ChangeKindSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "type-changed",
]);

export type ChangeKind = z.infer<typeof ChangeKindSchema>;

export const FileChangeSchema = z
  .strictObject({
    id: z.string().min(1),
    kind: ChangeKindSchema,
    basePath: RepositoryPathSchema.nullable(),
    targetPath: RepositoryPathSchema.nullable(),
    baseMode: z
      .string()
      .regex(/^[0-7]{6}$/)
      .nullable(),
    targetMode: z
      .string()
      .regex(/^[0-7]{6}$/)
      .nullable(),
    similarity: z.number().int().min(0).max(100).nullable(),
    isBinary: z.boolean(),
    languageHint: z.string().min(1).nullable(),
    base: SourceSnapshotSchema.optional(),
    target: SourceSnapshotSchema.optional(),
    hunks: z.array(DiffHunkSchema),
    origin: z.enum(["staged", "pull-request"]),
  })
  .superRefine((change, ctx) => {
    for (const side of ["base", "target"] as const) {
      const absent =
        side === "base" ? change.kind === "added" : change.kind === "deleted";
      for (const field of [`${side}Path`, `${side}Mode`] as const) {
        if ((change[field] === null) !== absent) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "Side metadata must match change kind",
          });
        }
      }
      if (absent && change[side] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [side],
          message: "Absent side cannot have a snapshot",
        });
      }
      if (
        absent &&
        change.hunks.some((hunk) => hunk[`${side}Range`] !== null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["hunks"],
          message: "Absent side cannot contain source lines",
        });
      }
    }
    if (
      change.isBinary &&
      (change.base !== undefined ||
        change.target !== undefined ||
        change.hunks.length > 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["isBinary"],
        message: "Binary changes must not contain text snapshots or hunks",
      });
    }
  });

export type FileChange = z.infer<typeof FileChangeSchema>;
