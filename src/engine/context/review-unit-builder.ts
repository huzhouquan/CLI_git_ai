import type { DiffLine } from "../../domain/diff-hunk.js";
import { type FileChange, FileChangeSchema } from "../../domain/file-change.js";
import type { LineRange } from "../../domain/line-range.js";
import {
  type ContextBlock,
  type ReviewUnit,
  type ReviewUnitBudget,
  ReviewUnitBudgetSchema,
  ReviewUnitSchema,
} from "../../domain/review-unit.js";
import {
  AstScopeLocator,
  type LocatedScope,
  type SyntaxSide,
} from "./ast-scope-locator.js";
import { SourceIndex, type Utf16Range } from "./source-index.js";
import type {
  SyntaxNodeMetadata,
  SyntaxNodeView,
  SyntaxTreeView,
} from "./syntax-node-view.js";

type Side = "base" | "target";
type DeepReadonly<T> = T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;
export type ImmutableReviewUnit = DeepReadonly<
  Omit<ReviewUnit, "budget"> & { budget: ReviewUnitBudget }
>;

/** Structural port: the Adapter's LanguageProfile satisfies this without an Engine import. */
export interface ReviewContextProfile {
  imports(
    tree: SyntaxTreeView,
  ): { nodeId: number; data: NonNullable<SyntaxNodeMetadata["import"]> }[];
  declarations(tree: SyntaxTreeView): SyntaxNodeView[];
}
export interface ReviewUnitSyntax {
  base?: { tree: SyntaxTreeView | null; profile?: ReviewContextProfile };
  target?: { tree: SyntaxTreeView | null; profile?: ReviewContextProfile };
}

export class ReviewUnitBuildError extends Error {
  override readonly name = "ReviewUnitBuildError";
  constructor(
    readonly code: "MISSING_SNAPSHOT" | "INVALID_CONTEXT" | "UNASSIGNED_CHANGE",
    message: string,
  ) {
    super(message);
  }
}

interface EditRun {
  side: Side;
  lines: Exclude<DiffLine, { kind: "context" }>[];
}
const schema = ReviewUnitSchema.extend({ budget: ReviewUnitBudgetSchema });
const projectedProfile: ReviewContextProfile = {
  imports(tree) {
    return tree.nodes.flatMap((node) =>
      node.metadata?.import?.topLevel
        ? [{ nodeId: node.id, data: node.metadata.import }]
        : [],
    );
  },
  declarations(tree) {
    return tree.nodes.filter((node) => node.metadata?.declaration?.topLevel);
  },
};

function freeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
function contains(range: LineRange, line: number) {
  return range.startLine <= line && line <= range.endLine;
}
function encloses(outer: LineRange, inner: LineRange) {
  return contains(outer, inner.startLine) && contains(outer, inner.endLine);
}
function runs(change: FileChange, compareBase: boolean): EditRun[] {
  const result: EditRun[] = [];
  for (const hunk of change.hunks) {
    let pending: EditRun["lines"] = [];
    const flush = () => {
      if (pending.length)
        result.push({
          side: pending.some((line) => line.kind === "addition")
            ? "target"
            : "base",
          lines: pending,
        });
      if (
        compareBase &&
        pending.some((l) => l.kind === "addition") &&
        pending.some((l) => l.kind === "deletion")
      )
        result.push({
          side: "base",
          lines: pending.filter((l) => l.kind === "deletion"),
        });
      pending = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "context") flush();
      else pending.push(line);
    }
    flush();
  }
  return result;
}

/** Conservative lexical reference check; shadows/comments may retain extra context. */
function references(content: string, name: string): boolean {
  if (content.includes("\\u") || name.includes("…")) return true;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?<![$\\p{ID_Continue}])${escaped}(?![$\\p{ID_Continue}])`,
    "u",
  ).test(content);
}

export class ReviewUnitBuilder {
  constructor(
    private readonly locator: Pick<
      AstScopeLocator,
      "locateSides"
    > = new AstScopeLocator(),
  ) {}

  build(
    input: FileChange,
    syntax: ReviewUnitSyntax = {},
    signal?: AbortSignal,
    compareBase = false,
  ): readonly ImmutableReviewUnit[] {
    signal?.throwIfAborted();
    const change = FileChangeSchema.parse(input);
    if (change.isBinary || change.hunks.length === 0) return Object.freeze([]);
    const edits = runs(change, compareBase);
    if (!edits.length) return Object.freeze([]);
    const indices: Partial<Record<Side, SourceIndex>> = {};
    const locateInput: Partial<
      Record<Side, SyntaxSide & { changedRanges: LineRange[] }>
    > = {};
    for (const side of ["base", "target"] as const) {
      const snapshot = change[side];
      const required = edits.some((edit) =>
        edit.lines.some((line) => line[`${side}Line`] !== null),
      );
      if (!snapshot && required)
        throw new ReviewUnitBuildError(
          "MISSING_SNAPSHOT",
          `Missing ${side} snapshot for diff evidence`,
        );
      if (!snapshot) continue;
      const index = new SourceIndex(snapshot.content);
      indices[side] = index;
      const changedRanges = edits
        .filter((edit) => edit.side === side)
        .flatMap((edit) =>
          edit.lines.flatMap((line) => {
            const number = line[`${side}Line`];
            return number === null
              ? []
              : [{ startLine: number, endLine: number }];
          }),
        );
      locateInput[side] = {
        source: snapshot.content,
        tree: syntax[side]?.tree ?? null,
        changedRanges,
      };
    }
    const scopes = this.locator.locateSides(locateInput, signal);
    const assigned = new Set<EditRun>();
    const pool = new Map<string, DeepReadonly<ContextBlock>>();
    const units: ImmutableReviewUnit[] = [];
    for (const scope of scopes) {
      signal?.throwIfAborted();
      const related = edits.filter(
        (edit) =>
          edit.side === scope.side &&
          edit.lines.every((line) => {
            const number = line[`${scope.side}Line`];
            return (
              number === null ||
              scope.changedRanges.some((range) => contains(range, number))
            );
          }),
      );
      if (!related.length) continue;
      for (const edit of related) assigned.add(edit);
      const side = scope.side;
      const index = indices[side];
      const path = change[`${side}Path`];
      if (!index || !path)
        throw new ReviewUnitBuildError(
          "MISSING_SNAPSHOT",
          `Scope has no ${side} source`,
        );
      const context: ContextBlock[] = [];
      const seen = new Set<string>();
      const add = (block: ContextBlock) => {
        const key = JSON.stringify([
          block.path,
          block.side,
          block.source,
          block.content,
          block.source === "imports" ? null : block.range,
        ]);
        if (!seen.has(key)) {
          seen.add(key);
          context.push(block);
        }
      };
      const wholeScope = index.lineRangeToUtf16Range(scope.range);
      add({
        path,
        side,
        range: { ...scope.range },
        content: index.source.slice(wholeScope.start, wholeScope.end),
        source: scope.fallbackReason ? "fallback" : "scope",
      });
      this.patchBlocks(change, related, indices).forEach(add);
      // A malformed/missing projection is never used for secondary context.
      const tree = syntax[side]?.tree;
      if (
        tree?.root !== null &&
        tree &&
        !["invalid-tree", "projection-limit", "no-tree"].includes(
          scope.fallbackReason ?? "",
        )
      ) {
        const profile = syntax[side]?.profile ?? projectedProfile;
        this.supportingBlocks(tree, profile, scope, index, path).forEach(add);
        const referenceText = context
          .filter((block) => block.side === side)
          .map((block) => block.content)
          .join("\n");
        for (const imported of profile.imports(tree)) {
          signal?.throwIfAborted();
          const node = tree.nodes[imported.nodeId];
          if (!node || node.hasError || encloses(scope.range, node.range))
            continue;
          if (
            imported.data.bindings.length &&
            !imported.data.bindings.some((binding) =>
              references(referenceText, binding.local),
            )
          )
            continue;
          const offsets = node.utf16Range;
          index.utf16RangeToLineRange(offsets);
          add({
            path,
            side,
            range: { ...node.range },
            content: index.source.slice(offsets.start, offsets.end),
            source: "imports",
          });
        }
      }
      const chars = context.reduce(
        (sum, block) => sum + block.content.length,
        0,
      );
      const byteLength = context.reduce(
        (sum, block) =>
          sum + new TextEncoder().encode(block.content).byteLength,
        0,
      );
      const weight = {
        function: 30,
        method: 30,
        class: 20,
        interface: 20,
        module: 10,
        file: 5,
        "fallback-window": 0,
      }[scope.kind];
      const unit = schema.parse({
        id: `review:${encodeURIComponent(change.id)}:${side}:${scope.kind}:${scope.range.startLine}:${scope.range.endLine}`,
        fileChangeId: change.id,
        path,
        primarySide: side,
        scopeKind: scope.kind,
        scopeName: scope.name,
        range: scope.range,
        changedRanges: scope.changedRanges,
        context,
        syntax:
          // The locator validates this scope; errors elsewhere must not discard its AST.
          !scope.fallbackReason && tree?.ruleSyntaxVersion === 1
            ? tree.nodes.flatMap((node) => {
                if (!node.ruleSyntax || !encloses(scope.range, node.range))
                  return [];
                const start =
                  index.source.lastIndexOf("\n", node.utf16Range.start - 1) + 1;
                const end =
                  index.source.lastIndexOf("\n", node.utf16Range.end - 1) + 1;
                return [
                  {
                    ...node.ruleSyntax,
                    range: node.range,
                    startColumn: node.utf16Range.start - start + 1,
                    endColumn: node.utf16Range.end - end + 1,
                  },
                ];
              })
            : undefined,
        estimatedByteLength: byteLength,
        fallbackReason: scope.fallbackReason,
        truncationReason: null,
        budget: {
          priority:
            weight +
            scope.changedRanges.reduce(
              (sum, range) => sum + range.endLine - range.startLine + 1,
              0,
            ),
          estimatedTokens: Math.ceil(chars / 3.5),
          truncated: false,
          omittedContextKinds: [],
        },
      });
      // Schema parsing clones inputs. Intern only our validated blocks, never caller data.
      const frozenContext = unit.context.map((block) => {
        const key = JSON.stringify(block);
        let shared = pool.get(key);
        if (!shared) {
          shared = freeze(block);
          pool.set(key, shared);
        }
        return shared;
      });
      units.push(freeze({ ...unit, context: frozenContext }));
    }
    if (assigned.size !== edits.length)
      throw new ReviewUnitBuildError(
        "UNASSIGNED_CHANGE",
        "Locator did not cover every edit run",
      );
    return freeze(units);
  }

  /** Side-specific diff fragments: prefixes preserve edit kind; ranges refer to that side only. */
  private patchBlocks(
    change: FileChange,
    edits: EditRun[],
    indices: Partial<Record<Side, SourceIndex>>,
  ): ContextBlock[] {
    const blocks: ContextBlock[] = [];
    for (const side of ["base", "target"] as const) {
      const lines = new Map<number, string>();
      for (const edit of edits)
        for (const line of edit.lines) {
          const number = line[`${side}Line`];
          if (number !== null) {
            const content = (side === "base" ? "-" : "+") + line.content;
            const previous = lines.get(number);
            if (previous !== undefined && previous !== content)
              throw new ReviewUnitBuildError(
                "INVALID_CONTEXT",
                `Conflicting patch evidence on ${side} line ${number}`,
              );
            lines.set(number, content);
          }
        }
      const ordered = [...lines].sort(([a], [b]) => a - b);
      for (let position = 0; position < ordered.length; ) {
        const first = position;
        while (
          position + 1 < ordered.length &&
          ordered[position + 1][0] === ordered[position][0] + 1
        )
          position++;
        const range = {
          startLine: ordered[first][0],
          endLine: ordered[position][0],
        };
        const path = change[`${side}Path`];
        const index = indices[side];
        if (!path || !index)
          throw new ReviewUnitBuildError(
            "MISSING_SNAPSHOT",
            `Patch has no ${side} snapshot`,
          );
        index.lineRangeToUtf16Range(range);
        blocks.push({
          path,
          side,
          range,
          source: "patch",
          content: ordered
            .slice(first, position + 1)
            .map(([, text]) => text)
            .join("\n"),
        });
        position++;
      }
    }
    return blocks;
  }

  private supportingBlocks(
    tree: SyntaxTreeView,
    profile: ReviewContextProfile,
    scope: LocatedScope,
    index: SourceIndex,
    path: string,
  ): ContextBlock[] {
    const blocks: ContextBlock[] = [];
    const selected = tree.nodes.find(
      (node) =>
        node.kind === scope.kind &&
        node.name === scope.name &&
        node.range.startLine === scope.range.startLine &&
        node.range.endLine === scope.range.endLine,
    );
    const ancestors = new Set<number>();
    let parent = selected?.parent == null ? null : tree.nodes[selected.parent];
    while (parent) {
      ancestors.add(parent.id);
      parent = parent.parent === null ? null : tree.nodes[parent.parent];
    }
    const candidates = new Map<
      number,
      { node: SyntaxNodeView; source: "declaration" | "adjacent" }
    >();
    for (const id of ancestors) {
      const node = tree.nodes[id];
      if (["class", "interface", "module", "function"].includes(node.kind))
        candidates.set(id, { node, source: "declaration" });
    }
    const siblings =
      selected?.parent == null
        ? []
        : tree.nodes[selected.parent].children
            .map((id) => tree.nodes[id])
            .filter((node) => node.kind === "method");
    for (const node of [...profile.declarations(tree), ...siblings]) {
      if (
        !candidates.has(node.id) &&
        node.name &&
        references(scope.content, node.name)
      )
        candidates.set(node.id, { node, source: "adjacent" });
    }
    for (const { node, source } of [...candidates.values()].sort(
      (a, b) => a.node.utf16Range.start - b.node.utf16Range.start,
    )) {
      if (node.hasError || encloses(scope.range, node.range)) continue;
      const signature = node.metadata?.signature;
      const supplied = node.metadata?.signatureRange;
      let offsets: Utf16Range | null = supplied ?? null;
      if (
        !offsets &&
        signature &&
        !node.metadata?.signatureTruncated &&
        index.source.startsWith(signature, node.utf16Range.start)
      )
        offsets = {
          start: node.utf16Range.start,
          end: node.utf16Range.start + signature.length,
        };
      if (!offsets || offsets.start === offsets.end) continue;
      if (
        offsets.start < node.utf16Range.start ||
        offsets.end > node.utf16Range.end
      )
        throw new ReviewUnitBuildError(
          "INVALID_CONTEXT",
          "Signature range escapes its declaration",
        );
      const range = index.utf16RangeToLineRange(offsets);
      if (encloses(scope.range, range)) continue;
      blocks.push({
        path,
        side: scope.side,
        range,
        content: index.source.slice(offsets.start, offsets.end),
        source,
      });
    }
    return blocks;
  }
}
