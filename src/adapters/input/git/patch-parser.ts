import parseDiff from "parse-diff";
import {
  type DiffHunk,
  type DiffLine,
  DiffHunkSchema,
} from "../../../domain/diff-hunk.js";

export interface ParsedPatchFile {
  /** One entry per patch file, including mode-only and binary files. */
  hunks: DiffHunk[];
}

export class PatchParseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(`Invalid unified patch: ${message}`, { cause });
    this.name = "PatchParseError";
  }
}

const ANSI_CSI = new RegExp(
  String.raw`${String.fromCharCode(27)}\[[0-?]*[ -/]*[@-~]`,
  "g",
);
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

export function sanitizePatch(input: string): string {
  return input
    .replace(ANSI_CSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line !== NO_NEWLINE_MARKER)
    .join("\n");
}

function range(start: number, count: number): DiffHunk["baseRange"] {
  return count === 0 ? null : { startLine: start, endLine: start + count - 1 };
}

function normalizeLine(change: parseDiff.Change): DiffLine {
  switch (change.type) {
    case "normal":
      return {
        kind: "context",
        content: change.content.slice(1),
        baseLine: change.ln1,
        targetLine: change.ln2,
      };
    case "add":
      return {
        kind: "addition",
        content: change.content.slice(1),
        baseLine: null,
        targetLine: change.ln,
      };
    case "del":
      return {
        kind: "deletion",
        content: change.content.slice(1),
        baseLine: change.ln,
        targetLine: null,
      };
  }
}

/** Preserve file order for later alignment with authoritative raw metadata. */
export function parsePatchFiles(input: string): ParsedPatchFile[] {
  const cleaned = sanitizePatch(input);
  if (cleaned.trim().length === 0) return [];

  let files: parseDiff.File[];
  try {
    files = parseDiff(cleaned);
  } catch (error) {
    throw new PatchParseError("parse-diff could not read the patch", error);
  }
  if (files.length === 0) {
    throw new PatchParseError("no file patch was recognized");
  }

  // parse-diff silently ignores malformed hunk headers; fail instead of losing code.
  const headerCount = cleaned
    .split("\n")
    .filter((line) => line.startsWith("@@")).length;
  const chunkCount = files.reduce(
    (count, file) => count + file.chunks.length,
    0,
  );
  if (headerCount !== chunkCount) {
    throw new PatchParseError("a hunk header could not be parsed");
  }

  return files.map((file, fileIndex) => ({
    hunks: file.chunks.map((chunk, chunkIndex) => {
      const result = DiffHunkSchema.safeParse({
        header: chunk.content,
        baseRange: range(chunk.oldStart, chunk.oldLines),
        targetRange: range(chunk.newStart, chunk.newLines),
        lines: chunk.changes.map(normalizeLine),
      });
      if (!result.success) {
        throw new PatchParseError(
          `file ${fileIndex + 1}, hunk ${chunkIndex + 1} violates DiffHunk contract`,
          result.error,
        );
      }
      return result.data;
    }),
  }));
}

/** Return normalized hunks only; file paths from parse-diff are never exposed. */
export function parsePatchToHunks(input: string): DiffHunk[] {
  return parsePatchFiles(input).flatMap((file) => file.hunks);
}
