import { describe, expect, it } from "vitest";
import { treeSitterNodeCoordinates } from "../../../src/adapters/syntax/tree-sitter/node-coordinates.js";
import { TreeSitterManager } from "../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import {
  SourceIndex,
  SourceIndexError,
  type SourceIndexErrorCode,
  utf8ByteRangeToSlice,
} from "../../../src/engine/context/source-index.js";

function expectIndexError(action: () => unknown, code: SourceIndexErrorCode) {
  expect(action).toThrow(SourceIndexError);
  expect(action).toThrow(
    expect.objectContaining({ name: "SourceIndexError", code }),
  );
}

describe("SourceIndex fixed encoding vector", () => {
  const source = "A中😀\r\nB";
  const index = new SourceIndex(source);

  it.each([
    ["A", 0, 0, 1, 1],
    ["中", 1, 1, 1, 2],
    ["😀", 4, 2, 1, 3],
    ["CR", 8, 4, 1, 5],
    ["LF", 9, 5, 1, 6],
    ["B", 10, 6, 2, 1],
    ["EOF", 11, 7, 2, 2],
  ] as const)(
    "maps %s at byte %i / UTF-16 %i / line %i / column %i",
    (_name, byte, utf16, line, col) => {
      expect(index.utf16ToUtf8Byte(utf16)).toBe(byte);
      expect(index.utf8ByteToUtf16(byte)).toBe(utf16);
      expect(index.utf16ToLineCol(utf16)).toEqual({ line, col });
      expect(index.lineColToUtf16(line, col)).toBe(utf16);
    },
  );

  it("uses half-open emoji/EOF ranges and preserves CRLF", () => {
    expect(index.source).toBe(source);
    expect(index.utf16Length).toBe(7);
    expect(index.utf8ByteLength).toBe(11);
    expect(index.lineCount).toBe(2);
    expect(index.utf8ByteRangeToSlice(4, 8)).toBe("😀");
    expect(utf8ByteRangeToSlice(source, 4, 8)).toBe("😀");
    expect(index.utf8ByteRangeToSlice(8, 10)).toBe("\r\n");
    expect(index.utf8ByteRangeToSlice(10, 11)).toBe("B");
    expect(index.utf8ByteRangeToSlice(11, 11)).toBe("");
    expect(index.utf16RangeToLineRange({ start: 2, end: 4 })).toEqual({
      startLine: 1,
      endLine: 1,
    });
    expect(index.utf16RangeToLineRange({ start: 6, end: 7 })).toEqual({
      startLine: 2,
      endLine: 2,
    });
    expect(index.lineRangeToUtf16Range({ startLine: 1, endLine: 1 })).toEqual({
      start: 0,
      end: 6,
    });
    expect(index.lineRangeToUtf16Range({ startLine: 1, endLine: 2 })).toEqual({
      start: 0,
      end: 7,
    });
  });

  it.each([2, 3, 5, 6, 7])(
    "rejects UTF-8 continuation byte %i on both slice ends",
    (byte) => {
      expectIndexError(
        () => index.utf8ByteToUtf16(byte),
        "INVALID_UTF8_BOUNDARY",
      );
      expectIndexError(
        () => index.utf8ByteRangeToSlice(byte, 11),
        "INVALID_UTF8_BOUNDARY",
      );
      expectIndexError(
        () => index.utf8ByteRangeToSlice(0, byte),
        "INVALID_UTF8_BOUNDARY",
      );
    },
  );

  it("rejects UTF-16 3 and line 1 column 4 inside the surrogate pair in every API", () => {
    expectIndexError(() => index.utf16ToUtf8Byte(3), "INVALID_UTF16_BOUNDARY");
    expectIndexError(() => index.utf16ToLineCol(3), "INVALID_UTF16_BOUNDARY");
    expectIndexError(
      () => index.lineColToUtf16(1, 4),
      "INVALID_UTF16_BOUNDARY",
    );
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: 3, end: 4 }),
      "INVALID_UTF16_BOUNDARY",
    );
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: 2, end: 3 }),
      "INVALID_UTF16_BOUNDARY",
    );
  });
});

describe("line, column and range semantics", () => {
  it.each([
    "",
    "ASCII",
    "中😀",
    "e\u0301\u0308",
    "\0\t\r",
    "\ufeffabc",
    "a\u2028b\u2029c",
  ])("indexes a single line without normalizing %j", (source) => {
    const index = new SourceIndex(source);
    expect(index.lineCount).toBe(1);
    expect(index.utf8ByteLength).toBe(Buffer.byteLength(source, "utf8"));
    expect(index.utf16ToLineCol(source.length)).toEqual({
      line: 1,
      col: source.length + 1,
    });
    expect(index.lineColToUtf16(1, source.length + 1)).toBe(source.length);
    expect(index.lineRangeToUtf16Range({ startLine: 1, endLine: 1 })).toEqual({
      start: 0,
      end: source.length,
    });
    expect(
      index.utf16RangeToLineRange({ start: 0, end: source.length }),
    ).toEqual({ startLine: 1, endLine: 1 });
    expect(index.utf8ByteRangeToSlice(0, index.utf8ByteLength)).toBe(source);
  });

  it("counts each combining mark independently", () => {
    const index = new SourceIndex("e\u0301\u0308中");
    expect(
      [0, 1, 2, 3, 4].map((offset) => index.utf16ToUtf8Byte(offset)),
    ).toEqual([0, 1, 3, 5, 8]);
    expect(index.utf16ToLineCol(2)).toEqual({ line: 1, col: 3 });
    expect(index.utf8ByteRangeToSlice(1, 3)).toBe("\u0301");
    expect(index.utf8ByteRangeToSlice(3, 5)).toBe("\u0308");
  });

  it("keeps CR and LF on the preceding line, including empty lines and a trailing EOF line", () => {
    const source = "a\r\n\n中\r\nb\rc\n";
    const index = new SourceIndex(source);
    expect(index.lineCount).toBe(5);
    const lineStarts = [0, 3, 4, 7, 11];
    const lineEnds = [3, 4, 7, 11, 11];
    for (let line = 1; line <= 5; line++) {
      expect(index.lineColToUtf16(line, 1)).toBe(lineStarts[line - 1]);
      expect(
        index.lineRangeToUtf16Range({ startLine: line, endLine: line }),
      ).toEqual({ start: lineStarts[line - 1], end: lineEnds[line - 1] });
    }
    expect(index.utf16ToLineCol(1)).toEqual({ line: 1, col: 2 });
    expect(index.utf16ToLineCol(2)).toEqual({ line: 1, col: 3 });
    expect(index.utf16ToLineCol(8)).toEqual({ line: 4, col: 2 });
    expect(index.utf16ToLineCol(9)).toEqual({ line: 4, col: 3 });
    expectIndexError(() => index.lineColToUtf16(1, 4), "INVALID_COLUMN");
    expectIndexError(() => index.lineColToUtf16(5, 2), "INVALID_COLUMN");
  });

  it("excludes a following line at an exclusive end and anchors empty ranges", () => {
    const index = new SourceIndex("😀\r\nB\n");
    expect(index.utf16RangeToLineRange({ start: 0, end: 2 })).toEqual({
      startLine: 1,
      endLine: 1,
    });
    expect(index.utf16RangeToLineRange({ start: 0, end: 4 })).toEqual({
      startLine: 1,
      endLine: 1,
    });
    expect(index.utf16RangeToLineRange({ start: 3, end: 5 })).toEqual({
      startLine: 1,
      endLine: 2,
    });
    expect(index.utf16RangeToLineRange({ start: 4, end: 4 })).toEqual({
      startLine: 2,
      endLine: 2,
    });
    expect(index.utf16RangeToLineRange({ start: 0, end: 6 })).toEqual({
      startLine: 1,
      endLine: 2,
    });
    expect(index.utf16RangeToLineRange({ start: 6, end: 6 })).toEqual({
      startLine: 3,
      endLine: 3,
    });
    expect(index.lineRangeToUtf16Range({ startLine: 3, endLine: 3 })).toEqual({
      start: 6,
      end: 6,
    });
    // Whole-line projection loses columns and an empty trailing line by definition.
    expect(index.lineRangeToUtf16Range({ startLine: 1, endLine: 3 })).toEqual({
      start: 0,
      end: 6,
    });
  });
});

describe("structured input rejection", () => {
  const index = new SourceIndex("A中😀\r\nB");

  it.each([-1, 12, Number.MAX_SAFE_INTEGER])(
    "rejects out-of-source offset %s",
    (offset) => {
      expectIndexError(() => index.utf16ToUtf8Byte(offset), "OUT_OF_BOUNDS");
      expectIndexError(() => index.utf16ToLineCol(offset), "OUT_OF_BOUNDS");
      expectIndexError(() => index.utf8ByteToUtf16(offset), "OUT_OF_BOUNDS");
    },
  );

  it.each([
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects non-safe-integer offset %s", (offset) => {
    expectIndexError(() => index.utf16ToUtf8Byte(offset), "INVALID_OFFSET");
    expectIndexError(() => index.utf16ToLineCol(offset), "INVALID_OFFSET");
    expectIndexError(() => index.utf8ByteToUtf16(offset), "INVALID_OFFSET");
  });

  it.each([0, -1, 3, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid line %s",
    (line) => {
      expectIndexError(() => index.lineColToUtf16(line, 1), "INVALID_LINE");
      expectIndexError(
        () => index.lineRangeToUtf16Range({ startLine: line, endLine: 2 }),
        "INVALID_LINE",
      );
      expectIndexError(
        () => index.lineRangeToUtf16Range({ startLine: 1, endLine: line }),
        "INVALID_LINE",
      );
    },
  );

  it.each([0, -1, 7, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid column %s",
    (col) => {
      expectIndexError(() => index.lineColToUtf16(1, col), "INVALID_COLUMN");
    },
  );

  it("rejects reversed ranges, boundaries beyond EOF, and bad endpoint numbers", () => {
    expectIndexError(
      () => index.lineRangeToUtf16Range({ startLine: 2, endLine: 1 }),
      "INVALID_RANGE",
    );
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: 6, end: 4 }),
      "INVALID_RANGE",
    );
    expectIndexError(() => index.utf8ByteRangeToSlice(10, 4), "INVALID_RANGE");
    expectIndexError(() => index.utf16ToUtf8Byte(8), "OUT_OF_BOUNDS");
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: 0, end: 8 }),
      "OUT_OF_BOUNDS",
    );
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: -1, end: 7 }),
      "OUT_OF_BOUNDS",
    );
    expectIndexError(
      () => index.utf16RangeToLineRange({ start: 0, end: Number.NaN }),
      "INVALID_OFFSET",
    );
    expectIndexError(() => index.utf8ByteRangeToSlice(0, 12), "OUT_OF_BOUNDS");
    expectIndexError(() => index.utf8ByteRangeToSlice(-1, 11), "OUT_OF_BOUNDS");
    expectIndexError(
      () => index.utf8ByteRangeToSlice(0, 0.5),
      "INVALID_OFFSET",
    );
    expect(() => index.utf16ToUtf8Byte(3)).toThrow(
      expect.objectContaining({ unit: "utf16", value: 3 }),
    );
  });

  it.each(["\ud800", "\udfff", "a\ud800b", "\ud800\ud800", "😀\udc00"])(
    "rejects unpaired surrogates instead of replacing them: %j",
    (source) => {
      expectIndexError(() => new SourceIndex(source), "INVALID_SOURCE_UTF16");
    },
  );
});

describe("bidirectional boundary invariants", () => {
  it("round-trips every scalar boundary and rejects every interior offset against independent UTF-8 encoding", () => {
    const alphabet = [
      "A",
      "\0",
      "\t",
      "\r",
      "\n",
      "\u007f",
      "\u0080",
      "\u07ff",
      "\u0800",
      "中",
      "\ud7ff",
      "\ue000",
      "\uffff",
      "😀",
      "\u{10000}",
      "\u{10ffff}",
      "e",
      "\u0301",
      "\u0308",
    ];
    let seed = 0x12345678;
    let source = "";
    for (let i = 0; i < 500; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      source += alphabet[seed % alphabet.length];
    }
    const index = new SourceIndex(source);
    const byUtf16 = new Map<number, number>([[0, 0]]);
    const byByte = new Map<number, number>([[0, 0]]);
    let utf16 = 0;
    let byte = 0;
    for (const scalar of source) {
      utf16 += scalar.length;
      byte += Buffer.byteLength(scalar, "utf8");
      byUtf16.set(utf16, byte);
      byByte.set(byte, utf16);
    }
    expect(index.utf8ByteLength).toBe(Buffer.byteLength(source, "utf8"));
    for (let offset = 0; offset <= source.length; offset++) {
      if (!byUtf16.has(offset)) {
        expectIndexError(
          () => index.utf16ToUtf8Byte(offset),
          "INVALID_UTF16_BOUNDARY",
        );
        continue;
      }
      expect(index.utf16ToUtf8Byte(offset)).toBe(byUtf16.get(offset));
      const prefixLines = source.slice(0, offset).split("\n");
      const position = index.utf16ToLineCol(offset);
      expect(position).toEqual({
        line: prefixLines.length,
        col: prefixLines[prefixLines.length - 1].length + 1,
      });
      expect(index.lineColToUtf16(position.line, position.col)).toBe(offset);
    }
    for (let offset = 0; offset <= byte; offset++) {
      if (byByte.has(offset))
        expect(index.utf8ByteToUtf16(offset)).toBe(byByte.get(offset));
      else
        expectIndexError(
          () => index.utf8ByteToUtf16(offset),
          "INVALID_UTF8_BOUNDARY",
        );
    }
  });

  it("maps long ASCII runs around non-ASCII checkpoints and the final EOF", () => {
    const source = `${"a".repeat(100_000)}😀${"b".repeat(100_000)}中\nZ`;
    const index = new SourceIndex(source);
    for (const offset of [
      0,
      99_999,
      100_000,
      100_002,
      150_000,
      200_002,
      200_003,
      200_004,
      source.length,
    ]) {
      const byte = Buffer.byteLength(source.slice(0, offset), "utf8");
      expect(index.utf16ToUtf8Byte(offset)).toBe(byte);
      expect(index.utf8ByteToUtf16(byte)).toBe(offset);
    }
  });
});

describe("locked web-tree-sitter coordinate contract", () => {
  it.each(["typescript", "tsx"] as const)(
    "converts real %s nodes from JS UTF-16 to UTF-8 bytes and finding lines",
    async (language) => {
      const source =
        language === "tsx"
          ? 'const 中 = "😀";\r\nconst 视图 = <div>e\u0301😀</div>;\n'
          : 'const 中 = "😀";\r\nfunction 函数() { return "e\u0301😀"; }\n';
      const index = new SourceIndex(source);
      const manager = new TreeSitterManager();
      try {
        const coordinates = await manager.withTree(
          source,
          (tree) => {
            expect(tree.rootNode.hasError).toBe(false);
            expect(tree.rootNode.endIndex).toBe(source.length);
            expect(tree.rootNode.endIndex).not.toBe(
              Buffer.byteLength(source, "utf8"),
            );
            const strings = tree.rootNode.descendantsOfType("string");
            expect(strings[0].startIndex).toBe(10);
            expect(strings[0].endIndex).toBe(14);
            expect(strings[0].startPosition).toEqual({ row: 0, column: 10 });
            expect(treeSitterNodeCoordinates(strings[0], index)).toEqual({
              utf16Range: { start: 10, end: 14 },
              utf8ByteRange: { start: 12, end: 18 },
              lineRange: { startLine: 1, endLine: 1 },
            });
            const nodes = [
              tree.rootNode,
              ...tree.rootNode.descendantsOfType([
                "string",
                "identifier",
                "lexical_declaration",
                "function_declaration",
                "jsx_text",
              ]),
            ];
            return nodes.map((node) => {
              const result = treeSitterNodeCoordinates(node, index);
              expect(result.utf8ByteRange).toEqual({
                start: Buffer.byteLength(source.slice(0, node.startIndex)),
                end: Buffer.byteLength(source.slice(0, node.endIndex)),
              });
              expect(
                index.utf8ByteRangeToSlice(
                  result.utf8ByteRange.start,
                  result.utf8ByteRange.end,
                ),
              ).toBe(node.text);
              expect(
                source.slice(result.utf16Range.start, result.utf16Range.end),
              ).toBe(node.text);
              expect(result.lineRange).toEqual({
                startLine: source.slice(0, node.startIndex).split("\n").length,
                endLine: source
                  .slice(
                    0,
                    node.endIndex > node.startIndex
                      ? node.endIndex - 1
                      : node.endIndex,
                  )
                  .split("\n").length,
              });
              return result;
            });
          },
          { language },
        );
        expect(
          coordinates.some((range) => range.lineRange.startLine === 2),
        ).toBe(true);
        expect(JSON.parse(JSON.stringify(coordinates))).toEqual(coordinates);
        expect(manager.stats.activeTrees).toBe(0);
      } finally {
        manager.close();
      }
    },
  );
});
