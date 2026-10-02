import { z } from "zod";

/** Validate canonical repository-relative POSIX paths without rewriting names. */
export const RepositoryPathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.includes("\\") &&
      !path.includes("\0") &&
      !/^[A-Za-z]:/.test(path) &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    { message: "Expected a repository-relative POSIX path" },
  );

export type RepositoryPath = z.infer<typeof RepositoryPathSchema>;
