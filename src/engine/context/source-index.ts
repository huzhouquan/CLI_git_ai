import type { LineRange } from "../../domain/line-range.js";

/** 1-based line and UTF-16 code-unit column (not a visual column). */
export interface LineCol {
  line: number;
  col: number;
}

/** Zero-based UTF-16 offsets, start inclusive and end exclusive. */
export interface Utf16Range {
  start: number;
  end: number;
}

/** Zero-based UTF-8 byte offsets, start inclusive and end exclusive. */
export interface Utf8ByteRange {
  start: number;
  end: number;
}

export type SourceIndexErrorCode =
  | "INVALID_OFFSET"
  | "OUT_OF_BOUNDS"
  | "INVALID_UTF16_BOUNDARY"
  | "INVALID_UTF8_BOUNDARY"
  | "INVALID_LINE"
  | "INVALID_COLUMN"
  | "INVALID_RANGE"
  | "INVALID_SOURCE_UTF16";

export class SourceIndexError extends Error {
  override readonly name = "SourceIndexError";
  constructor(
    readonly code: SourceIndexErrorCode,
    readonly unit: "utf16" | "utf8-byte" | "line" | "column",
    readonly value: number,
  ) {
    super(`Source index ${code}: ${unit} ${value}`);
  }
}

/** Index of the first entry strictly greater than value. */
function upperBound(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (sorted[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Immutable index of the original, unnormalized source.
 * Build: O(N). Queries: O(log N), excluding the returned slice's length.
 * Memory: O(lines + non-ASCII scalars); ASCII runs require no per-character table.
 * LF alone advances the line; CR, combining marks, tabs and BOM are preserved.
 * Empty source has line 1; a trailing LF creates an empty EOF line.
 * Lone surrogates are rejected rather than silently replaced during UTF-8 encoding.
 */
export class SourceIndex {
  private readonly lineStarts = [0];
  // End checkpoints for non-ASCII scalars; between checkpoints ASCII has slope 1.
  private readonly utf16Ends = [0];
  private readonly byteEnds = [0];
  readonly utf8ByteLength: number;

  constructor(readonly source: string) {
    let byteOffset = 0;
    for (let offset = 0; offset < source.length; ) {
      const unit = source.charCodeAt(offset);
      let width = 1;
      let bytes = unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
      if (isHighSurrogate(unit)) {
        if (!isLowSurrogate(source.charCodeAt(offset + 1))) {
          throw new SourceIndexError("INVALID_SOURCE_UTF16", "utf16", offset);
        }
        width = 2;
        bytes = 4;
      } else if (isLowSurrogate(unit)) {
        throw new SourceIndexError("INVALID_SOURCE_UTF16", "utf16", offset);
      }
      offset += width;
      byteOffset += bytes;
      if (unit >= 0x80) {
        this.utf16Ends.push(offset);
        this.byteEnds.push(byteOffset);
      }
      if (unit === 0x0a) this.lineStarts.push(offset);
    }
    this.utf8ByteLength = byteOffset;
  }

  get utf16Length(): number {
    return this.source.length;
  }

  get lineCount(): number {
    return this.lineStarts.length;
  }

  lineColToUtf16(line: number, col: number): number {
    this.validateLine(line);
    const start = this.lineStarts[line - 1];
    // The LF belongs to this line; the position after it belongs to the next.
    const last =
      this.lineStarts[line] === undefined
        ? this.utf16Length
        : this.lineStarts[line] - 1;
    if (!Number.isSafeInteger(col) || col < 1 || col > last - start + 1) {
      throw new SourceIndexError("INVALID_COLUMN", "column", col);
    }
    const offset = start + col - 1;
    this.validateUtf16(offset);
    return offset;
  }

  utf16ToLineCol(offset: number): LineCol {
    this.validateUtf16(offset);
    const line = upperBound(this.lineStarts, offset);
    return { line, col: offset - this.lineStarts[line - 1] + 1 };
  }

  utf16ToUtf8Byte(offset: number): number {
    this.validateUtf16(offset);
    const checkpoint = upperBound(this.utf16Ends, offset) - 1;
    return this.byteEnds[checkpoint] + offset - this.utf16Ends[checkpoint];
  }

  utf8ByteToUtf16(byteOffset: number): number {
    this.validateOffset(byteOffset, this.utf8ByteLength, "utf8-byte");
    const checkpoint = upperBound(this.byteEnds, byteOffset) - 1;
    const offset =
      this.utf16Ends[checkpoint] + byteOffset - this.byteEnds[checkpoint];
    const nextEnd = this.utf16Ends[checkpoint + 1];
    if (nextEnd !== undefined) {
      const width = isLowSurrogate(this.source.charCodeAt(nextEnd - 1)) ? 2 : 1;
      // Until the next checkpoint only ASCII and the next scalar's start are valid.
      if (offset > nextEnd - width) {
        throw new SourceIndexError(
          "INVALID_UTF8_BOUNDARY",
          "utf8-byte",
          byteOffset,
        );
      }
    }
    return offset;
  }

  /** Whole lines, including their original LF/CRLF terminators, up to EOF. */
  lineRangeToUtf16Range(range: LineRange): Utf16Range {
    this.validateLine(range.startLine);
    this.validateLine(range.endLine);
    if (range.startLine > range.endLine) {
      throw new SourceIndexError("INVALID_RANGE", "line", range.endLine);
    }
    return {
      start: this.lineStarts[range.startLine - 1],
      end: this.lineStarts[range.endLine] ?? this.utf16Length,
    };
  }

  /** Lines touched by [start, end); empty ranges use their anchor's line.
   * A nonempty range ending at a line start does not include that next line.
   * This projection intentionally loses column detail and trailing empty lines.
   */
  utf16RangeToLineRange(range: Utf16Range): LineRange {
    this.validateUtf16(range.start);
    this.validateUtf16(range.end);
    this.validateOrder(range.start, range.end, "utf16");
    return {
      startLine: upperBound(this.lineStarts, range.start),
      // end - 1 can be a low surrogate; only line ownership is queried here.
      endLine: upperBound(
        this.lineStarts,
        range.end > range.start ? range.end - 1 : range.end,
      ),
    };
  }

  utf8ByteRangeToSlice(startByte: number, endByte: number): string {
    const start = this.utf8ByteToUtf16(startByte);
    const end = this.utf8ByteToUtf16(endByte);
    this.validateOrder(startByte, endByte, "utf8-byte");
    return this.source.slice(start, end);
  }

  private validateOffset(
    offset: number,
    length: number,
    unit: "utf16" | "utf8-byte",
  ) {
    if (!Number.isSafeInteger(offset)) {
      throw new SourceIndexError("INVALID_OFFSET", unit, offset);
    }
    if (offset < 0 || offset > length) {
      throw new SourceIndexError("OUT_OF_BOUNDS", unit, offset);
    }
  }

  private validateUtf16(offset: number) {
    this.validateOffset(offset, this.utf16Length, "utf16");
    if (
      isHighSurrogate(this.source.charCodeAt(offset - 1)) &&
      isLowSurrogate(this.source.charCodeAt(offset))
    ) {
      throw new SourceIndexError("INVALID_UTF16_BOUNDARY", "utf16", offset);
    }
  }

  private validateLine(line: number) {
    if (!Number.isSafeInteger(line) || line < 1 || line > this.lineCount) {
      throw new SourceIndexError("INVALID_LINE", "line", line);
    }
  }

  private validateOrder(
    start: number,
    end: number,
    unit: "utf16" | "utf8-byte",
  ) {
    if (start > end) throw new SourceIndexError("INVALID_RANGE", unit, end);
  }
}

/** One-shot safe slice; reuse SourceIndex for repeated O(log N) queries. */
export function utf8ByteRangeToSlice(
  source: string,
  startByte: number,
  endByte: number,
): string {
  return new SourceIndex(source).utf8ByteRangeToSlice(startByte, endByte);
}
