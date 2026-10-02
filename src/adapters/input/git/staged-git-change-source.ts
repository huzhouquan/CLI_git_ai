import { resolve } from "node:path";
import type { FileChange } from "../../../domain/file-change.js";
import { RepositoryPathSchema } from "../../../domain/repository-path.js";
import {
  DEFAULT_BLOB_MAX_BYTES,
  DEFAULT_TOTAL_BLOB_MAX_BYTES,
  FileChangeAssembler,
} from "./file-change-assembler.js";
import { GitExecutor, type GitExecuteOptions } from "./git-executor.js";
import { parseGitRawMetadata } from "./git-raw-parser.js";
import { parsePatchFiles } from "./patch-parser.js";

export interface StagedDiagnostic {
  path: string;
  reason: "binary" | "submodule" | "blob-too-large" | "total-size-limit";
}
export interface StagedChanges {
  changes: FileChange[];
  diagnostics: StagedDiagnostic[];
}
export interface StagedCollectOptions extends GitExecuteOptions {
  maxBlobBytes?: number;
  maxTotalBytes?: number;
}

export class StagedGitChangeSource {
  constructor(private readonly git = new GitExecutor()) {}

  async collectStagedChanges(
    options: StagedCollectOptions = {},
  ): Promise<StagedChanges> {
    const run = async (args: string[]) =>
      (
        await this.git.execute(args, {
          ...options,
          cwd: resolve(options.cwd ?? "."),
        })
      ).stdout;
    const root = (await run(["rev-parse", "--show-toplevel"])).trimEnd();
    const execute = async (args: string[]) =>
      (await this.git.execute(args, { ...options, cwd: root })).stdout;
    const fingerprint = async () => (await execute(["write-tree"])).trim();
    const before = await fingerprint();
    const raw = parseGitRawMetadata(
      await execute([
        "diff",
        "--cached",
        "--raw",
        "-z",
        "--no-abbrev",
        "--find-renames",
        "--no-ext-diff",
      ]),
    );
    const changes: FileChange[] = [];
    const diagnostics: StagedDiagnostic[] = [];
    let total = 0;
    for (const entry of raw) {
      if (options.signal?.aborted) throw new Error("Collection cancelled");
      const paths = [
        ...new Set(
          [entry.oldPath, entry.newPath].filter(
            (path): path is string => path !== null,
          ),
        ),
      ];
      for (const path of paths) RepositoryPathSchema.parse(path);
      const path = entry.newPath ?? entry.oldPath ?? "";
      if (entry.oldMode === "160000" || entry.newMode === "160000") {
        diagnostics.push({ path, reason: "submodule" });
        continue;
      }
      const sizes = await Promise.all(
        [
          ...new Set(
            [entry.oldOid, entry.newOid].filter((oid) => !/^0+$/.test(oid)),
          ),
        ].map(async (oid) => {
          const size = Number((await execute(["cat-file", "-s", oid])).trim());
          if (!Number.isSafeInteger(size) || size < 0)
            throw new Error("Invalid Git object size");
          return size;
        }),
      );
      if (
        sizes.some(
          (size) => size > (options.maxBlobBytes ?? DEFAULT_BLOB_MAX_BYTES),
        )
      ) {
        diagnostics.push({ path, reason: "blob-too-large" });
        continue;
      }
      const bytes = sizes.reduce((sum, size) => sum + size, 0);
      if (
        total + bytes >
        (options.maxTotalBytes ?? DEFAULT_TOTAL_BLOB_MAX_BYTES)
      ) {
        diagnostics.push({ path, reason: "total-size-limit" });
        continue;
      }
      total += bytes;
      const patch = await execute([
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--",
        ...paths,
      ]);
      const files = parsePatchFiles(patch);
      const assembled = await new FileChangeAssembler().assemble(
        [entry],
        files,
        { ...options, cwd: root, indexFingerprint: async () => before },
      );
      for (const change of assembled) {
        if (change.isBinary) diagnostics.push({ path, reason: "binary" });
        changes.push(change);
      }
    }
    if ((await fingerprint()) !== before)
      throw new Error("Index changed during staged collection");
    if (options.signal?.aborted) throw new Error("Collection cancelled");
    return { changes, diagnostics };
  }
}

export const collectStagedChanges = (
  options?: StagedCollectOptions,
): Promise<StagedChanges> =>
  new StagedGitChangeSource().collectStagedChanges(options);
