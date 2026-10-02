import type { ChangeKind } from "../../../domain/file-change.js";

/** Metadata from one `git diff --raw -z` record. Paths are kept verbatim. */
export interface GitRawMetadata {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: ChangeKind;
  score: number | null;
  oldPath: string | null;
  newPath: string | null;
}

export class GitRawParseError extends Error {
  constructor(
    message: string,
    readonly recordIndex: number,
    readonly utf16Offset: number,
  ) {
    super(
      `Invalid Git raw record ${recordIndex + 1} at UTF-16 offset ${utf16Offset}: ${message}`,
    );
    this.name = "GitRawParseError";
  }
}

const HEADER_PATTERN =
  /^:([0-7]{6})[ \t]+([0-7]{6})[ \t]+([0-9a-f]{40}|[0-9a-f]{64})[ \t]+([0-9a-f]{40}|[0-9a-f]{64})[ \t]+([A-Z][A-Z0-9]*)$/;

const STATUS_KIND: Readonly<Record<string, ChangeKind>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
};

/** Parse NUL-delimited raw Git metadata without interpreting path characters. */
export function parseGitRawMetadata(input: string): GitRawMetadata[] {
  if (input.trim().length === 0) return [];

  const records: GitRawMetadata[] = [];
  let cursor = 0;

  function readNulField(label: string): string {
    const end = input.indexOf("\0", cursor);
    if (end < 0) {
      throw new GitRawParseError(
        `missing NUL terminator for ${label}`,
        records.length,
        cursor,
      );
    }
    const field = input.slice(cursor, end);
    cursor = end + 1;
    return field;
  }

  function readPath(label: string): string {
    const start = cursor;
    const path = readNulField(label);
    if (path.length === 0) {
      throw new GitRawParseError(`empty ${label}`, records.length, start);
    }
    return path;
  }

  while (cursor < input.length) {
    const headerStart = cursor;
    const header = readNulField("metadata header");
    const match = HEADER_PATTERN.exec(header);
    if (!match) {
      throw new GitRawParseError(
        "malformed metadata header",
        records.length,
        headerStart,
      );
    }

    const [, oldMode, newMode, oldOid, newOid, statusToken] = match;
    if (oldOid.length !== newOid.length) {
      throw new GitRawParseError(
        "old and new OIDs have different lengths",
        records.length,
        headerStart,
      );
    }
    if (
      statusToken.includes("U") ||
      statusToken === "AA" ||
      statusToken === "DD"
    ) {
      throw new GitRawParseError(
        `unmerged status ${statusToken} is not supported`,
        records.length,
        headerStart,
      );
    }

    const statusCode = statusToken[0];
    const status = STATUS_KIND[statusCode];
    if (status === undefined) {
      throw new GitRawParseError(
        `unsupported status ${statusToken}`,
        records.length,
        headerStart,
      );
    }

    const scoreText = statusToken.slice(1);
    const requiresScore = statusCode === "R" || statusCode === "C";
    const allowsScore = requiresScore || statusCode === "M";
    if (
      (requiresScore && scoreText.length === 0) ||
      (scoreText.length > 0 && (!allowsScore || !/^\d{3}$/.test(scoreText)))
    ) {
      throw new GitRawParseError(
        `invalid score for status ${statusToken}`,
        records.length,
        headerStart,
      );
    }
    const score = scoreText.length > 0 ? Number(scoreText) : null;
    if (score !== null && score > 100) {
      throw new GitRawParseError(
        `score out of range for status ${statusToken}`,
        records.length,
        headerStart,
      );
    }

    const firstPath = readPath("first path");
    const secondPath = requiresScore ? readPath("second path") : null;
    records.push({
      oldMode,
      newMode,
      oldOid,
      newOid,
      status,
      score,
      oldPath: statusCode === "A" ? null : firstPath,
      newPath: statusCode === "D" ? null : (secondPath ?? firstPath),
    });
  }

  return records;
}
