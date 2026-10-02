import { describe, expect, expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  type FileChange,
  FileChangeSchema,
  DiffHunkSchema,
  DiffLineSchema,
  LineRangeSchema,
  RepositoryPathSchema,
  SourceSnapshotSchema,
} from "../../src/domain/index.js";

const snapshot = {
  revisionId: "opaque-revision",
  content: "hello\n",
  byteLength: 6,
  encoding: "utf-8",
  eol: "lf",
} as const;

const modified = {
  id: "change-1",
  kind: "modified",
  basePath: "src/中文 file.ts",
  targetPath: "src/中文 file.ts",
  baseMode: "100644",
  targetMode: "100644",
  similarity: null,
  isBinary: false,
  languageHint: "typescript",
  base: snapshot,
  target: snapshot,
  hunks: [],
  origin: "staged",
} satisfies FileChange;

describe("FileChange", () => {
  test("accepts modified and infers the public type from the schema", () => {
    const parsed = FileChangeSchema.parse(modified);
    expect(parsed).toEqual(modified);
    expectTypeOf(parsed).toEqualTypeOf<FileChange>();
  });

  test("accepts an added file without a base snapshot", () => {
    const { base: _base, ...added } = modified;
    const value = {
      ...added,
      kind: "added",
      basePath: null,
      baseMode: null,
      hunks: [
        {
          baseRange: null,
          targetRange: { startLine: 1, endLine: 1 },
          lines: [
            {
              kind: "addition",
              content: "hello",
              baseLine: null,
              targetLine: 1,
            },
          ],
        },
      ],
    };
    expect(FileChangeSchema.parse(value)).toEqual(value);
  });

  test("accepts a deleted file without a target snapshot", () => {
    const { target: _target, ...deleted } = modified;
    const value = {
      ...deleted,
      kind: "deleted",
      targetPath: null,
      targetMode: null,
      hunks: [
        {
          baseRange: { startLine: 1, endLine: 1 },
          targetRange: null,
          lines: [
            {
              kind: "deletion",
              content: "hello",
              baseLine: 1,
              targetLine: null,
            },
          ],
        },
      ],
    };
    expect(FileChangeSchema.parse(value)).toEqual(value);
  });

  test.each(["renamed", "copied", "type-changed"])(
    "accepts %s metadata",
    (kind) => {
      expect(FileChangeSchema.safeParse({ ...modified, kind }).success).toBe(
        true,
      );
    },
  );

  test("accepts binary metadata without text snapshots", () => {
    const { base: _base, target: _target, ...binary } = modified;
    expect(
      FileChangeSchema.safeParse({ ...binary, isBinary: true }).success,
    ).toBe(true);
    expect(
      FileChangeSchema.safeParse({ ...modified, isBinary: true }).success,
    ).toBe(false);
  });

  test.each([
    { kind: "unmerged" },
    { basePath: "" },
    { targetPath: "" },
    { id: undefined },
    { kind: "added" },
    { kind: "deleted" },
    { basePath: null },
    { targetMode: "invalid" },
    { similarity: -1 },
    { similarity: 101 },
    {
      hunks: [
        {
          baseRange: { startLine: -1, endLine: 1 },
          targetRange: null,
          lines: [],
        },
      ],
    },
  ])("rejects invalid metadata %j", (override) => {
    expect(() => FileChangeSchema.parse({ ...modified, ...override })).toThrow(
      z.ZodError,
    );
  });
});

describe("paths and line ranges", () => {
  test.each([
    "",
    "/absolute",
    "C:/absolute",
    "C:relative",
    "a\\b",
    "../a",
    "a/../b",
    "./a",
    "a//b",
    "a/",
    "a\0b",
  ])("rejects %j", (path) => {
    expect(() => RepositoryPathSchema.parse(path)).toThrow(z.ZodError);
  });
  test.each(["src/中文 file.ts", "a b/😀.ts", "file.ts", "a/..name"])(
    "preserves %j",
    (path) => {
      expect(RepositoryPathSchema.parse(path)).toBe(path);
    },
  );
  test.each([
    { startLine: 0, endLine: 1 },
    { startLine: -1, endLine: 1 },
    { startLine: 2, endLine: 1 },
    { startLine: 1, endLine: 1.5 },
  ])("rejects invalid range %j", (range) => {
    expect(() => LineRangeSchema.parse(range)).toThrow(z.ZodError);
  });
  test("accepts an inclusive single-line range", () => {
    expect(LineRangeSchema.parse({ startLine: 1, endLine: 1 })).toEqual({
      startLine: 1,
      endLine: 1,
    });
  });
});

describe("diff and snapshot contracts", () => {
  test.each([
    { kind: "context", content: "", baseLine: 1, targetLine: null },
    { kind: "addition", content: "", baseLine: 1, targetLine: 1 },
    { kind: "deletion", content: "", baseLine: 1, targetLine: 1 },
    { kind: "addition", content: "", baseLine: null, targetLine: 0 },
  ])("rejects invalid side/line combinations %j", (line) => {
    expect(() => DiffLineSchema.parse(line)).toThrow(z.ZodError);
  });
  test("checks hunk lines against both closed ranges", () => {
    const hunk = {
      baseRange: { startLine: 1, endLine: 2 },
      targetRange: { startLine: 1, endLine: 2 },
      lines: [
        { kind: "context", content: "", baseLine: 1, targetLine: 1 },
        { kind: "deletion", content: "old", baseLine: 2, targetLine: null },
        { kind: "addition", content: "new", baseLine: null, targetLine: 2 },
      ],
    };
    expect(DiffHunkSchema.parse(hunk)).toEqual(hunk);
    expect(DiffHunkSchema.safeParse({ ...hunk, baseRange: null }).success).toBe(
      false,
    );
    expect(
      DiffHunkSchema.safeParse({
        ...hunk,
        targetRange: { startLine: 2, endLine: 3 },
      }).success,
    ).toBe(false);
  });
  test.each(["lf", "crlf", "mixed", "none"])(
    "accepts EOL metadata %s",
    (eol) => {
      expect(SourceSnapshotSchema.safeParse({ ...snapshot, eol }).success).toBe(
        true,
      );
    },
  );
  test("accepts empty snapshots and rejects malformed metadata", () => {
    expect(
      SourceSnapshotSchema.safeParse({
        ...snapshot,
        content: "",
        byteLength: 0,
        eol: "none",
      }).success,
    ).toBe(true);
    for (const override of [
      { byteLength: -1 },
      { byteLength: 1.5 },
      { encoding: "utf-16" },
      { eol: "invalid" },
      { revisionId: "" },
    ]) {
      expect(
        SourceSnapshotSchema.safeParse({ ...snapshot, ...override }).success,
      ).toBe(false);
    }
  });
});
