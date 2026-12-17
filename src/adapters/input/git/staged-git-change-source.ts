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
  tree?: string;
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
    // Both commands are independent of pathspecs. Wait for the snapshot before reading diffs.
    const [rootText, tree] = await Promise.all([
      run(["rev-parse", "--show-toplevel"]),
      run(["write-tree"]),
    ]);
    const root = rootText.trimEnd();
    const execute = async (args: string[]) =>
      (await this.git.execute(args, { ...options, cwd: root })).stdout;
    const fingerprint = async () => (await execute(["write-tree"])).trim();
    const before = tree.trim();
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
    const blobs = raw.filter(
      (e) => e.oldMode !== "160000" && e.newMode !== "160000",
    );
    const objects = (entry: (typeof raw)[number]) => [
      ...new Set(
        [entry.oldOid, entry.newOid].filter((oid) => !/^0+$/.test(oid)),
      ),
    ];
    const ids = [...new Set(blobs.flatMap(objects))];
    const sizes = new Map<string, number>();
    if (ids.length) {
      const response = await this.git.execute(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        {
          ...options,
          cwd: root,
          input: `${ids.join("\n")}\n`,
        },
      );
      const rows = response.stdout.trimEnd().split(/\r?\n/);
      if (rows.length !== ids.length) throw Error("Missing Git size records");
      rows.forEach((row, i) => {
        const [oid, kind, size] = row.split(" ");
        if (
          oid !== ids[i] ||
          kind !== "blob" ||
          !/^\d+$/.test(size) ||
          !Number.isSafeInteger(Number(size))
        )
          throw Error("Invalid Git size record");
        sizes.set(oid, Number(size));
      });
    }
    let total = 0;
    const excluded: string[] = [];
    const selected = raw.filter((entry) => {
      const path = entry.newPath ?? entry.oldPath ?? "";
      const paths = [
        ...new Set(
          [entry.oldPath, entry.newPath].filter((p): p is string => p !== null),
        ),
      ];
      for (const p of paths) RepositoryPathSchema.parse(p);
      const skip = (reason: StagedDiagnostic["reason"]) => {
        diagnostics.push({ path, reason });
        excluded.push(...paths.map((p) => `:(exclude,literal)${p}`));
        return false;
      };
      if (entry.oldMode === "160000" || entry.newMode === "160000")
        return skip("submodule");
      const bytes = objects(entry).map((oid) => sizes.get(oid) ?? Infinity);
      if (
        bytes.some((n) => n > (options.maxBlobBytes ?? DEFAULT_BLOB_MAX_BYTES))
      )
        return skip("blob-too-large");
      const sum = bytes.reduce((a, b) => a + b, 0);
      if (total + sum > (options.maxTotalBytes ?? DEFAULT_TOTAL_BLOB_MAX_BYTES))
        return skip("total-size-limit");
      total += sum;
      return true;
    });
    if (selected.length) {
      const patch = await execute([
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
        ...excluded,
      ]);
      const assembled = await new FileChangeAssembler().assemble(
        selected,
        parsePatchFiles(patch),
        { ...options, cwd: root, indexFingerprint: () => before },
      );
      for (const change of assembled) {
        if (change.isBinary)
          diagnostics.push({
            path: change.targetPath ?? change.basePath ?? "",
            reason: "binary",
          });
        changes.push(change);
      }
    }
    if ((await fingerprint()) !== before)
      throw new Error("Index changed during staged collection");
    if (options.signal?.aborted) throw new Error("Collection cancelled");
    return { changes, diagnostics, tree: before };
  }
}

export const collectStagedChanges = (
  options?: StagedCollectOptions,
): Promise<StagedChanges> =>
  new StagedGitChangeSource().collectStagedChanges(options);
