import { describe, expect, test } from "vitest";
import {
  GitRawParseError,
  parseGitRawMetadata,
} from "../../../../src/adapters/input/git/git-raw-parser.js";

const zero40 = "0".repeat(40);
const old40 = "a".repeat(40);
const new40 = "b".repeat(40);
const old64 = "a".repeat(64);
const new64 = "b".repeat(64);

function raw(
  status: string,
  paths: readonly string[],
  options: {
    oldMode?: string;
    newMode?: string;
    oldOid?: string;
    newOid?: string;
    separator?: string;
  } = {},
): string {
  const separator = options.separator ?? " ";
  const fields = [
    options.oldMode ?? "100644",
    options.newMode ?? "100644",
    options.oldOid ?? old40,
    options.newOid ?? new40,
    status,
  ];
  return `:${fields.join(separator)}\0${paths.join("\0")}\0`;
}

describe("parseGitRawMetadata", () => {
  test.each(["", "  \t\r\n "])(
    "returns an empty array for blank input",
    (input) => {
      expect(parseGitRawMetadata(input)).toEqual([]);
    },
  );

  test("parses added, deleted and modified records in order", () => {
    const input =
      raw("A", ["new file.ts"], { oldMode: "000000", oldOid: zero40 }) +
      raw("D", ["old file.ts"], { newMode: "000000", newOid: zero40 }) +
      raw("M", ["src/code.ts"]);

    expect(parseGitRawMetadata(input)).toEqual([
      {
        oldMode: "000000",
        newMode: "100644",
        oldOid: zero40,
        newOid: new40,
        status: "added",
        score: null,
        oldPath: null,
        newPath: "new file.ts",
      },
      {
        oldMode: "100644",
        newMode: "000000",
        oldOid: old40,
        newOid: zero40,
        status: "deleted",
        score: null,
        oldPath: "old file.ts",
        newPath: null,
      },
      {
        oldMode: "100644",
        newMode: "100644",
        oldOid: old40,
        newOid: new40,
        status: "modified",
        score: null,
        oldPath: "src/code.ts",
        newPath: "src/code.ts",
      },
    ]);
  });

  test("consumes both paths for rename and copy before the next record", () => {
    const input =
      raw("R100", ["src/old name.ts", "src/new name.ts"]) +
      raw("C090", ["src/source.ts", "src/copied.ts"]) +
      raw("M", ["src/after.ts"]);

    expect(
      parseGitRawMetadata(input).map(({ status, score, oldPath, newPath }) => ({
        status,
        score,
        oldPath,
        newPath,
      })),
    ).toEqual([
      {
        status: "renamed",
        score: 100,
        oldPath: "src/old name.ts",
        newPath: "src/new name.ts",
      },
      {
        status: "copied",
        score: 90,
        oldPath: "src/source.ts",
        newPath: "src/copied.ts",
      },
      {
        status: "modified",
        score: null,
        oldPath: "src/after.ts",
        newPath: "src/after.ts",
      },
    ]);
  });

  test("preserves spaces, Chinese, quotes, tabs, newlines and punctuation in paths", () => {
    const oldPath = '目录/old "quoted" name\tline\npart!#$&.ts';
    const newPath = '目录/new "quoted" name\tline\npart!#$&.ts';
    const [record] = parseGitRawMetadata(raw("R087", [oldPath, newPath]));
    expect(record.oldPath).toBe(oldPath);
    expect(record.newPath).toBe(newPath);
    expect(record.score).toBe(87);
  });

  test("accepts tab-separated metadata fields and SHA-256 OIDs", () => {
    const [record] = parseGitRawMetadata(
      raw("M", ["a file.bin"], {
        oldOid: old64,
        newOid: new64,
        separator: "\t",
      }),
    );
    expect(record.oldOid).toBe(old64);
    expect(record.newOid).toBe(new64);
    expect(record.newPath).toBe("a file.bin");
  });

  test("preserves mode-only changes with identical object IDs", () => {
    const [record] = parseGitRawMetadata(
      raw("M", ["script.sh"], {
        oldMode: "100644",
        newMode: "100755",
        newOid: old40,
      }),
    );
    expect(record).toMatchObject({
      oldMode: "100644",
      newMode: "100755",
      oldOid: old40,
      newOid: old40,
      status: "modified",
    });
  });

  test.each([
    ["120000", "100644", "link"],
    ["100644", "160000", "submodule"],
  ])("parses a type change from mode %s to %s", (oldMode, newMode, path) => {
    expect(
      parseGitRawMetadata(raw("T", [path], { oldMode, newMode }))[0],
    ).toMatchObject({
      status: "type-changed",
      oldMode,
      newMode,
      oldPath: path,
      newPath: path,
    });
  });

  test("accepts Git's optional rewrite score on M", () => {
    expect(parseGitRawMetadata(raw("M075", ["rewritten.ts"]))[0]).toMatchObject(
      {
        status: "modified",
        score: 75,
      },
    );
  });

  test.each(["U", "UU", "AA", "DD"])(
    "rejects an unmerged status %s explicitly",
    (status) => {
      expect(() => parseGitRawMetadata(raw(status, ["conflicted.ts"]))).toThrow(
        /unmerged status/,
      );
    },
  );

  test.each([
    [raw("R100", ["only-old.ts"]), /second path/],
    [raw("M", ["file.ts"]).slice(0, -1), /NUL terminator for first path/],
    [raw("M", [""]), /empty first path/],
    [
      raw("M", ["file.ts"], { oldOid: old40, newOid: new64 }),
      /different lengths/,
    ],
    [raw("R101", ["a", "b"]), /score out of range/],
    [raw("R", ["a", "b"]), /invalid score/],
    [raw("A050", ["a"]), /invalid score/],
    [raw("X", ["a"]), /unsupported status/],
    ["noise\0file.ts\0", /malformed metadata header/],
    [`${raw("M", ["a"])}\0`, /malformed metadata header/],
  ])("rejects malformed raw data with a parse error", (input, reason) => {
    try {
      parseGitRawMetadata(input);
      throw new Error("Expected GitRawParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(GitRawParseError);
      expect((error as Error).message).toMatch(reason);
    }
  });
});
