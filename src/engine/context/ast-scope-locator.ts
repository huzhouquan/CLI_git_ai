import type { DiffHunk } from "../../domain/diff-hunk.js";
import type { LineRange } from "../../domain/line-range.js";
import { SourceIndex, type Utf16Range } from "./source-index.js";
import type {
  SemanticScopeKind,
  SyntaxFallbackReason,
  SyntaxNodeView,
  SyntaxTreeView,
} from "./syntax-node-view.js";

export interface SyntaxSide {
  source: string;
  tree: SyntaxTreeView | null;
}

export interface LocatedScope {
  side: "base" | "target";
  kind: SemanticScopeKind | "fallback-window";
  name: string | null;
  range: LineRange;
  utf16Range: Utf16Range;
  changedRanges: LineRange[];
  content: string;
  fallbackReason: SyntaxFallbackReason | null;
}

export interface ScopeLocatorOptions {
  fallbackContextLines?: number;
  maxScopeLines?: number;
  maxScopeBytes?: number;
}

function intersects(a: LineRange, b: LineRange): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

function contains(a: LineRange, b: LineRange): boolean {
  return a.startLine <= b.startLine && a.endLine >= b.endLine;
}

function normalize(ranges: readonly LineRange[]): LineRange[] {
  const sorted = ranges
    .map((range) => ({ ...range }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const result: LineRange[] = [];
  for (const range of sorted) {
    const previous = result.at(-1);
    if (previous && range.startLine <= previous.endLine + 1)
      previous.endLine = Math.max(previous.endLine, range.endLine);
    else result.push(range);
  }
  return result;
}

function isScope(node: SyntaxNodeView): boolean {
  return node.named && node.kind !== "other" && node.kind !== "error";
}

function ascend(
  node: SyntaxNodeView,
  nodes: readonly SyntaxNodeView[],
): SyntaxNodeView | null {
  let scope: SyntaxNodeView | null = node;
  while (scope && !isScope(scope))
    scope = scope.parent === null ? null : nodes[scope.parent];
  while (scope?.preferEnclosingCallable) {
    let parent = scope.parent === null ? null : nodes[scope.parent];
    while (parent && parent.kind !== "function" && parent.kind !== "method") {
      parent = parent.parent === null ? null : nodes[parent.parent];
    }
    if (!parent) break;
    scope = parent;
  }
  return scope;
}

function commonAncestor(
  a: SyntaxNodeView,
  b: SyntaxNodeView,
  nodes: readonly SyntaxNodeView[],
): SyntaxNodeView {
  const ancestors = new Set<number>();
  let current: SyntaxNodeView | null = a;
  while (current) {
    ancestors.add(current.id);
    current = current.parent === null ? null : nodes[current.parent];
  }
  current = b;
  while (!ancestors.has(current.id) && current.parent !== null)
    current = nodes[current.parent];
  return current;
}

/** No native parser/node imports. Input and output can cross a JSON boundary. */
export class AstScopeLocator {
  private readonly contextLines: number;
  private readonly maxLines: number;
  private readonly maxBytes: number;

  constructor(options: ScopeLocatorOptions = {}) {
    this.contextLines = options.fallbackContextLines ?? 5;
    this.maxLines = options.maxScopeLines ?? 300;
    this.maxBytes = options.maxScopeBytes ?? 64 * 1024;
    for (const [name, value, minimum] of [
      ["fallbackContextLines", this.contextLines, 0],
      ["maxScopeLines", this.maxLines, 1],
      ["maxScopeBytes", this.maxBytes, 1],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < minimum)
        throw new RangeError(`${name} is out of bounds`);
    }
  }

  locate(
    input: SyntaxSide & {
      side: "base" | "target";
      changedRanges: readonly LineRange[];
    },
    signal?: AbortSignal,
  ): LocatedScope[] {
    signal?.throwIfAborted();
    const index = new SourceIndex(input.source);
    for (const range of input.changedRanges) index.lineRangeToUtf16Range(range);
    const changes = normalize(input.changedRanges);
    if (changes.length === 0) return [];
    const nodes = input.tree?.nodes ?? [];
    const unavailable =
      input.tree?.unavailableReason ??
      (!input.tree ? "no-tree" : this.validateTree(input.tree, index, signal));
    const groups: { node: SyntaxNodeView; changes: LineRange[] }[] = [];
    const fallback: { change: LineRange; reason: SyntaxFallbackReason }[] = [];
    for (const change of changes) {
      signal?.throwIfAborted();
      if (unavailable || input.tree?.root == null) {
        fallback.push({ change, reason: unavailable ?? "no-scope" });
        continue;
      }
      let deepest = nodes[input.tree.root];
      for (;;) {
        signal?.throwIfAborted();
        const hits = deepest.children
          .map((id) => nodes[id])
          // Keywords/punctuation share lines with their named declaration.
          // Counting `export` as a sibling hit incorrectly promotes a whole
          // deleted declaration to file scope.
          .filter((child) => child.named && intersects(child.range, change));
        if (hits.length !== 1 || !contains(hits[0].range, change)) break;
        deepest = hits[0];
      }
      const node = ascend(deepest, nodes);
      if (node) groups.push({ node, changes: [change] });
      else fallback.push({ change, reason: "no-scope" });
    }

    // Sort enclosing intervals first, then fold overlaps through their LCA.
    // A promotion can reach back into earlier groups, so use a stack.
    const merged: typeof groups = [];
    groups.sort(
      (a, b) =>
        a.node.range.startLine - b.node.range.startLine ||
        b.node.range.endLine - a.node.range.endLine,
    );
    for (const group of groups) {
      signal?.throwIfAborted();
      let current: (typeof groups)[number] | null = group;
      while (
        current &&
        merged.length &&
        intersects(merged[merged.length - 1].node.range, current.node.range)
      ) {
        const previous = merged.pop();
        if (!previous) break;
        const changes = normalize([...previous.changes, ...current.changes]);
        const parent = ascend(
          commonAncestor(previous.node, current.node, nodes),
          nodes,
        );
        if (parent) current = { node: parent, changes };
        else {
          fallback.push(
            ...changes.map((change) => ({
              change,
              reason: "no-scope" as const,
            })),
          );
          current = null;
        }
      }
      if (current) merged.push(current);
    }
    const result: LocatedScope[] = [];
    const errorNodes = nodes.filter(
      (node) => node.kind === "error" || node.missing,
    );
    for (const group of merged) {
      signal?.throwIfAborted();
      const node = group.node;
      const utf16Range = index.lineRangeToUtf16Range(node.range);
      const bytes =
        index.utf16ToUtf8Byte(utf16Range.end) -
        index.utf16ToUtf8Byte(utf16Range.start);
      const reason: SyntaxFallbackReason | null =
        node.hasError ||
        errorNodes.some((error) => intersects(error.range, node.range))
          ? "syntax-error"
          : node.range.endLine - node.range.startLine + 1 > this.maxLines ||
              bytes > this.maxBytes
            ? "scope-too-large"
            : null;
      if (reason)
        fallback.push(...group.changes.map((change) => ({ change, reason })));
      else
        result.push({
          side: input.side,
          kind: node.kind as SemanticScopeKind,
          name: node.name,
          range: { ...node.range },
          utf16Range,
          changedRanges: group.changes,
          content: input.source.slice(utf16Range.start, utf16Range.end),
          fallbackReason: null,
        });
    }

    const windows = fallback
      .map(({ change, reason }) => ({
        range: {
          startLine: Math.max(1, change.startLine - this.contextLines),
          endLine: Math.min(
            index.lineCount,
            change.endLine + this.contextLines,
          ),
        },
        changes: [change],
        reason,
      }))
      .sort(
        (a, b) =>
          a.range.startLine - b.range.startLine ||
          a.range.endLine - b.range.endLine ||
          a.reason.localeCompare(b.reason),
      );
    for (let i = 0; i < windows.length - 1; ) {
      const a = windows[i];
      const b = windows[i + 1];
      if (intersects(a.range, b.range)) {
        a.range.endLine = Math.max(a.range.endLine, b.range.endLine);
        a.changes = normalize([...a.changes, ...b.changes]);
        a.reason = [a.reason, b.reason].sort()[0];
        windows.splice(i + 1, 1);
      } else i++;
    }
    for (const window of windows) {
      signal?.throwIfAborted();
      const utf16Range = index.lineRangeToUtf16Range(window.range);
      result.push({
        side: input.side,
        kind: "fallback-window",
        name: null,
        range: window.range,
        utf16Range,
        changedRanges: window.changes,
        content: input.source.slice(utf16Range.start, utf16Range.end),
        fallbackReason: window.reason,
      });
    }
    return result.sort(
      (a, b) =>
        a.range.startLine - b.range.startLine ||
        a.range.endLine - b.range.endLine ||
        a.kind.localeCompare(b.kind),
    );
  }

  /** Explicit side inputs; no fabricated target anchor for deleted source. */
  locateSides(
    input: {
      base?: SyntaxSide & { changedRanges: readonly LineRange[] };
      target?: SyntaxSide & { changedRanges: readonly LineRange[] };
    },
    signal?: AbortSignal,
  ): LocatedScope[] {
    const result: LocatedScope[] = [];
    for (const side of ["base", "target"] as const) {
      signal?.throwIfAborted();
      const value = input[side];
      if (value) result.push(...this.locate({ ...value, side }, signal));
    }
    return result;
  }

  /** Diff hunk ranges contain context. Only actual addition/deletion lines change. */
  locateHunks(
    input: {
      hunks: readonly DiffHunk[];
      base?: SyntaxSide;
      target?: SyntaxSide;
    },
    signal?: AbortSignal,
  ): LocatedScope[] {
    const sides: Parameters<AstScopeLocator["locateSides"]>[0] = {};
    for (const side of ["base", "target"] as const) {
      const changes = input.hunks.flatMap((hunk) =>
        hunk.lines.flatMap((line) => {
          const number =
            side === "base" && line.kind === "deletion"
              ? line.baseLine
              : side === "target" && line.kind === "addition"
                ? line.targetLine
                : null;
          return number === null
            ? []
            : [{ startLine: number, endLine: number }];
        }),
      );
      const value = input[side];
      if (!value && changes.length)
        throw new Error(`Missing ${side} snapshot for changed lines`);
      if (value) sides[side] = { ...value, changedRanges: changes };
    }
    return this.locateSides(sides, signal);
  }

  private validateTree(
    tree: SyntaxTreeView,
    index: SourceIndex,
    signal?: AbortSignal,
  ): "invalid-tree" | "no-scope" | null {
    if (tree.root === null && tree.nodes.length === 0) return "no-scope";
    if (tree.root !== 0 || !tree.nodes.length) return "invalid-tree";
    const incoming = new Uint32Array(tree.nodes.length);
    for (let id = 0; id < tree.nodes.length; id++) {
      signal?.throwIfAborted();
      const node = tree.nodes[id];
      if (
        node.id !== id ||
        (id === 0
          ? node.parent !== null
          : node.parent === null ||
            !Number.isInteger(node.parent) ||
            node.parent < 0 ||
            node.parent >= id)
      )
        return "invalid-tree";
      try {
        index.lineRangeToUtf16Range(node.range);
        index.utf16RangeToLineRange(node.utf16Range);
      } catch {
        return "invalid-tree";
      }
      if (node.parent !== null) {
        const parent = tree.nodes[node.parent];
        if (
          !contains(parent.range, node.range) ||
          parent.utf16Range.start > node.utf16Range.start ||
          parent.utf16Range.end < node.utf16Range.end
        )
          return "invalid-tree";
      }
      for (const child of node.children) {
        if (
          !Number.isInteger(child) ||
          child <= id ||
          !tree.nodes[child] ||
          tree.nodes[child].parent !== id ||
          ++incoming[child] !== 1
        )
          return "invalid-tree";
      }
      if (id > 0 && incoming[id] !== 1) return "invalid-tree";
    }
    const root = tree.nodes[0];
    return root.range.startLine !== 1 || root.range.endLine !== index.lineCount
      ? "invalid-tree"
      : null;
  }
}
