import { describe, expect, test } from "vitest";
import { DiffHunkSchema } from "../../../../src/domain/diff-hunk.js";
import {
  PatchParseError,
  parsePatchFiles,
  parsePatchToHunks,
  sanitizePatch,
} from "../../../../src/adapters/input/git/patch-parser.js";

const modified = [
  "diff --git a/src/file.ts b/src/file.ts",
  "index aaaaaaa..bbbbbbb 100644",
  "--- a/src/file.ts",
  "+++ b/src/file.ts",
  "@@ -2,3 +2,4 @@",
  " one",
  "-old",
  "+new",
  " tail",
  "+extra",
  "",
].join("\n");

describe("parsePatchToHunks", () => {
  test("maps context, deletions and additions to precise 1-based lines", () => {
    const hunks = parsePatchToHunks(modified);
    expect(hunks).toEqual([
      {
        header: "@@ -2,3 +2,4 @@",
        baseRange: { startLine: 2, endLine: 4 },
        targetRange: { startLine: 2, endLine: 5 },
        lines: [
          { kind: "context", content: "one", baseLine: 2, targetLine: 2 },
          { kind: "deletion", content: "old", baseLine: 3, targetLine: null },
          { kind: "addition", content: "new", baseLine: null, targetLine: 3 },
          { kind: "context", content: "tail", baseLine: 4, targetLine: 4 },
          { kind: "addition", content: "extra", baseLine: null, targetLine: 5 },
        ],
      },
    ]);
    expect(DiffHunkSchema.parse(hunks[0])).toEqual(hunks[0]);
  });

  test("keeps independent ranges for multiple hunks", () => {
    const patch = [
      "diff --git a/file.ts b/file.ts",
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -1,2 +1,2 @@",
      " first",
      "-before",
      "+after",
      "@@ -10,2 +10,3 @@",
      " tenth",
      "+inserted",
      " eleventh",
      "",
    ].join("\n");
    const hunks = parsePatchToHunks(patch);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({
      baseRange: { startLine: 1, endLine: 2 },
      targetRange: { startLine: 1, endLine: 2 },
    });
    expect(hunks[1]).toMatchObject({
      header: "@@ -10,2 +10,3 @@",
      baseRange: { startLine: 10, endLine: 11 },
      targetRange: { startLine: 10, endLine: 12 },
      lines: [
        { kind: "context", content: "tenth", baseLine: 10, targetLine: 10 },
        {
          kind: "addition",
          content: "inserted",
          baseLine: null,
          targetLine: 11,
        },
        { kind: "context", content: "eleventh", baseLine: 11, targetLine: 12 },
      ],
    });
  });

  test("uses a null base range for a newly added file", () => {
    const patch = [
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+first",
      "+second",
      "",
    ].join("\n");
    expect(parsePatchToHunks(patch)).toEqual([
      {
        header: "@@ -0,0 +1,2 @@",
        baseRange: null,
        targetRange: { startLine: 1, endLine: 2 },
        lines: [
          { kind: "addition", content: "first", baseLine: null, targetLine: 1 },
          {
            kind: "addition",
            content: "second",
            baseLine: null,
            targetLine: 2,
          },
        ],
      },
    ]);
  });

  test("uses a null target range for a deleted file", () => {
    const patch = [
      "diff --git a/old.txt b/old.txt",
      "deleted file mode 100644",
      "--- a/old.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-first",
      "-second",
      "",
    ].join("\n");
    expect(parsePatchToHunks(patch)).toEqual([
      {
        header: "@@ -1,2 +0,0 @@",
        baseRange: { startLine: 1, endLine: 2 },
        targetRange: null,
        lines: [
          { kind: "deletion", content: "first", baseLine: 1, targetLine: null },
          {
            kind: "deletion",
            content: "second",
            baseLine: 2,
            targetLine: null,
          },
        ],
      },
    ]);
  });

  test("ignores no-newline markers without duplicating source lines", () => {
    const patch = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const [hunk] = parsePatchToHunks(patch);
    expect(hunk.lines).toEqual([
      { kind: "deletion", content: "old", baseLine: 1, targetLine: null },
      { kind: "addition", content: "new", baseLine: null, targetLine: 1 },
    ]);
  });

  test("normalizes CRLF and ANSI color before parsing", () => {
    const colored = modified.replace("-old", "\u001b[31m-old\u001b[0m");
    expect(parsePatchToHunks(colored.replace(/\n/g, "\r\n"))).toEqual(
      parsePatchToHunks(modified),
    );
    expect(sanitizePatch("\u001b[32m+line\u001b[0m\r\n")).toBe("+line\n");
  });

  test("preserves empty code lines and ignores timestamped file headers", () => {
    const patch = [
      "--- a/old name.ts\t2026-09-21 10:00:00 +0000",
      "+++ b/new name.ts\t2026-09-21 10:00:00 +0000",
      "@@ -1,2 +1,2 @@",
      " first",
      "-",
      "+",
      "",
    ].join("\n");
    const [hunk] = parsePatchToHunks(patch);
    expect(hunk.lines.slice(1)).toEqual([
      { kind: "deletion", content: "", baseLine: 2, targetLine: null },
      { kind: "addition", content: "", baseLine: null, targetLine: 2 },
    ]);
  });

  test.each([
    "diff --git a/tool.sh b/tool.sh\nold mode 100644\nnew mode 100755\n",
    "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
    "diff --git a/logo.png b/logo.png\nGIT binary patch\nliteral 0\nHcmV?d00001\n",
  ])("returns no hunks for a patch without text changes", (patch) => {
    expect(parsePatchToHunks(patch)).toEqual([]);
    expect(parsePatchFiles(patch)).toEqual([{ hunks: [] }]);
  });

  test.each(["", "  \t\r\n "])(
    "returns no files or hunks for blank input",
    (patch) => {
      expect(parsePatchToHunks(patch)).toEqual([]);
      expect(parsePatchFiles(patch)).toEqual([]);
    },
  );

  test("keeps file positions but never returns parse-diff paths", () => {
    const modeOnly = "diff --git a/x b/x\nold mode 100644\nnew mode 100755\n";
    const files = parsePatchFiles(modeOnly + modified);
    expect(files).toHaveLength(2);
    expect(files[0].hunks).toEqual([]);
    expect(files[1].hunks).toHaveLength(1);
    expect(Object.keys(files[1])).toEqual(["hunks"]);
  });

  test.each([
    ["garbage", /no file patch/],
    ["diff --git a/x b/x\n@@ broken @@\n", /hunk header/],
    ["diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n", /DiffHunk contract/],
  ])(
    "rejects a malformed patch instead of silently losing hunks",
    (patch, reason) => {
      expect(() => parsePatchToHunks(patch)).toThrow(PatchParseError);
      expect(() => parsePatchToHunks(patch)).toThrow(reason);
    },
  );
});
