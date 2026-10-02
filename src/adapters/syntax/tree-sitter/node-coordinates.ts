import "./emscripten.js";
import type { Node } from "web-tree-sitter";
import type { LineRange } from "../../../domain/line-range.js";
import type {
  SourceIndex,
  Utf16Range,
  Utf8ByteRange,
} from "../../../engine/context/source-index.js";

export interface NodeCoordinates {
  utf16Range: Utf16Range;
  utf8ByteRange: Utf8ByteRange;
  lineRange: LineRange;
}

/** web-tree-sitter@0.27.0 Parser.parse(string) exposes UTF-16 indices.
 * Unlike the native C API, these JS indices must NOT be treated as UTF-8 bytes.
 * Call inside withTree, with the index for that exact source; return only data.
 */
export function treeSitterNodeCoordinates(
  node: Node,
  index: SourceIndex,
): NodeCoordinates {
  const utf16Range = { start: node.startIndex, end: node.endIndex };
  const lineRange = index.utf16RangeToLineRange(utf16Range);
  return {
    utf16Range,
    utf8ByteRange: {
      start: index.utf16ToUtf8Byte(utf16Range.start),
      end: index.utf16ToUtf8Byte(utf16Range.end),
    },
    lineRange,
  };
}
