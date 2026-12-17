import type { FileChange } from "../../../domain/file-change.js";
import { RepositoryPathSchema } from "../../../domain/repository-path.js";
import { GitBlobReader } from "./file-change-assembler.js";
import { GitExecutor } from "./git-executor.js";

// ls-tree -l sizes are used before reading any content. Account for each path,
// even when multiple files share an OID and cat-file deduplicates its input.
export async function collectImpactSources(
  tree: string,
  changes: FileChange[],
  cwd: string,
  signal: AbortSignal,
) {
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(tree))
    throw Error("Invalid snapshot");
  const changed = new Set(changes.map((c) => c.targetPath));
  const sources = new Map<string, string>();
  const { stdout } = await new GitExecutor().execute(
    ["ls-tree", "-rlz", "--full-tree", tree],
    { cwd, signal },
  );
  const entries: { path: string; oid: string }[] = [];
  let skipped = 0,
    total = 0;
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    if (!/\.[cm]?tsx?$/.test(path) || changed.has(path)) continue;
    const [mode, type, oid, size] = record.slice(0, tab).trim().split(/\s+/);
    const bytes = Number(size);
    if (
      tab < 0 ||
      !RepositoryPathSchema.safeParse(path).success ||
      path.includes("\uFFFD") ||
      !/^100(644|755)$/.test(mode) ||
      type !== "blob" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      entries.length >= 2000 ||
      bytes > 512 * 1024 ||
      total + bytes > 12 * 1024 * 1024
    ) {
      skipped++;
      continue;
    }
    total += bytes;
    entries.push({ path, oid });
  }
  const blobs = await new GitBlobReader().read(
    entries.map((e) => e.oid),
    { cwd, signal, maxBlobBytes: 512 * 1024, maxTotalBytes: 12 * 1024 * 1024 },
  );
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const { path, oid } of entries) {
    const value = blobs.get(oid);
    if (value?.type !== "blob" || value.payload.includes(0)) {
      skipped++;
      continue;
    }
    try {
      sources.set(path, decoder.decode(value.payload));
    } catch {
      skipped++;
    }
  }
  return { sources, skipped };
}
