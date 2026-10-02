import { describe, expect, it } from "vitest";
import { projectSyntaxTree } from "../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import { DiffHunkSchema } from "../../../src/domain/diff-hunk.js";
import { ReviewUnitSchema } from "../../../src/domain/review-unit.js";
import {
  AstScopeLocator,
  type LocatedScope,
} from "../../../src/engine/context/ast-scope-locator.js";
import {
  SourceIndex,
  SourceIndexError,
} from "../../../src/engine/context/source-index.js";
import type {
  SyntaxNodeView,
  SyntaxTreeView,
} from "../../../src/engine/context/syntax-node-view.js";

const range = (startLine: number, endLine = startLine) => ({
  startLine,
  endLine,
});
interface FakeNode {
  kind: SyntaxNodeView["kind"];
  start: number;
  end: number;
  children?: FakeNode[];
  arrow?: boolean;
  error?: boolean;
  missing?: boolean;
}
function fake(source: string, spec: FakeNode): SyntaxTreeView {
  const nodes: SyntaxNodeView[] = [];
  const index = new SourceIndex(source);
  function add(node: FakeNode, parent: number | null) {
    const id = nodes.length;
    const lines = range(node.start, node.end);
    const view: SyntaxNodeView = {
      id,
      kind: node.kind,
      named: true,
      range: lines,
      utf16Range: index.lineRangeToUtf16Range(lines),
      name: `${node.kind}-${id}`,
      parent,
      children: [],
      hasError: node.error ?? false,
      missing: node.missing ?? false,
      preferEnclosingCallable: node.arrow ?? false,
    };
    nodes.push(view);
    for (const child of node.children ?? []) view.children.push(add(child, id));
    return id;
  }
  return { root: add(spec, null), nodes, unavailableReason: null };
}
const fakeSource = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
  "\n",
);
const tree = fake(fakeSource, {
  kind: "file",
  start: 1,
  end: 20,
  children: [
    {
      kind: "function",
      start: 1,
      end: 7,
      children: [
        {
          kind: "other",
          start: 2,
          end: 6,
          children: [{ kind: "other", start: 3, end: 3 }],
        },
      ],
    },
    {
      kind: "class",
      start: 9,
      end: 18,
      children: [
        {
          kind: "method",
          start: 10,
          end: 13,
          children: [{ kind: "function", start: 11, end: 12, arrow: true }],
        },
        { kind: "method", start: 14, end: 17 },
      ],
    },
  ],
});
const locator = new AstScopeLocator();
const locateFake = (ranges: ReturnType<typeof range>[], override = tree) =>
  locator.locate({
    side: "target",
    source: fakeSource,
    tree: override,
    changedRanges: ranges,
  });

describe("pure scope ascension", () => {
  it("ascends from a deepest non-semantic leaf to a complete function", () => {
    expect(locateFake([range(3)])).toMatchObject([
      {
        kind: "function",
        range: range(1, 7),
        changedRanges: [range(3)],
        fallbackReason: null,
      },
    ]);
  });
  it("merges disjoint hunks in one closure with stable sorted changed ranges", () => {
    const input = [range(5), range(2), range(5)];
    const result = locateFake(input);
    expect(result).toHaveLength(1);
    expect(result[0].changedRanges).toEqual([range(2), range(5)]);
    expect(input).toEqual([range(5), range(2), range(5)]);
    expect(locateFake([...input].reverse())).toEqual(result);
  });
  it("promotes a nested arrow to its owning method", () => {
    expect(locateFake([range(11)])).toMatchObject([
      { kind: "method", range: range(10, 13) },
    ]);
  });
  it("promotes a range crossing methods to class, crossing function/class to file", () => {
    expect(locateFake([range(12, 15)])).toMatchObject([
      { kind: "class", range: range(9, 18) },
    ]);
    expect(locateFake([range(6, 10)])).toMatchObject([
      { kind: "file", range: range(1, 20) },
    ]);
  });
  it("keeps independent sibling closures for independent hunks", () => {
    expect(
      locateFake([range(3), range(15)]).map((scope) => scope.kind),
    ).toEqual(["function", "method"]);
  });
  it("absorbs descendant groups after an enclosing scope is selected", () => {
    expect(locateFake([range(11), range(9), range(15)])).toMatchObject([
      { kind: "class", changedRanges: [range(9), range(11), range(15)] },
    ]);
    expect(locateFake([range(11), range(9), range(15)])).toHaveLength(1);
  });
  it("uses enclosing file for whitespace/top-level changes", () => {
    expect(locateFake([range(8)])).toMatchObject([{ kind: "file" }]);
  });
  it("uses the common parent when multiple sibling nodes share a changed line", () => {
    const inline = fake(fakeSource, {
      kind: "file",
      start: 1,
      end: 20,
      children: [
        { kind: "function", start: 2, end: 2 },
        { kind: "function", start: 2, end: 2 },
      ],
    });
    expect(locateFake([range(2)], inline)).toMatchObject([{ kind: "file" }]);
  });
  it("is independent of native nodes and round-trips projected data through JSON", () => {
    const serialized = JSON.parse(JSON.stringify(tree)) as SyntaxTreeView;
    expect(locateFake([range(3)], serialized)).toEqual(locateFake([range(3)]));
  });
});

describe("deterministic fallback and defensive boundaries", () => {
  it.each(["error", "missing"] as const)(
    "falls back for %s in the selected closure even away from the changed line",
    (flag) => {
      const broken = fake(fakeSource, {
        kind: "file",
        start: 1,
        end: 20,
        children: [
          {
            kind: "function",
            start: 1,
            end: 12,
            children: [
              {
                kind: flag === "error" ? "error" : "other",
                start: 10,
                end: 10,
                missing: flag === "missing",
              },
            ],
          },
        ],
      });
      expect(locateFake([range(3)], broken)).toMatchObject([
        {
          kind: "fallback-window",
          range: range(1, 8),
          fallbackReason: "syntax-error",
        },
      ]);
    },
  );
  it("does not degrade a healthy closure because an unrelated sibling is broken", () => {
    const broken = structuredClone(tree);
    broken.nodes[0].hasError = true;
    broken.nodes[4].hasError = true;
    expect(locateFake([range(3)], broken)[0].kind).toBe("function");
  });
  it("bounds and merges overlapping fallback windows deterministically", () => {
    const result = locator.locate({
      side: "base",
      source: fakeSource,
      tree: null,
      changedRanges: [range(20), range(3), range(10)],
    });
    expect(result).toMatchObject([
      {
        side: "base",
        kind: "fallback-window",
        range: range(1, 20),
        changedRanges: [range(3), range(10), range(20)],
        fallbackReason: "no-tree",
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe(fakeSource);
  });
  it("keeps separated fallback windows separate and supports zero context", () => {
    const limited = new AstScopeLocator({ fallbackContextLines: 0 });
    const result = limited.locate({
      side: "target",
      source: fakeSource,
      tree: null,
      changedRanges: [range(2), range(19)],
    });
    expect(result.map((scope) => scope.range)).toEqual([range(2), range(19)]);
  });
  it("degrades excessive scope lines and UTF-8 byte sizes at exact thresholds", () => {
    expect(
      new AstScopeLocator({ maxScopeLines: 7 }).locate({
        side: "target",
        source: fakeSource,
        tree,
        changedRanges: [range(3)],
      })[0].kind,
    ).toBe("function");
    expect(
      new AstScopeLocator({ maxScopeLines: 6 }).locate({
        side: "target",
        source: fakeSource,
        tree,
        changedRanges: [range(3)],
      })[0],
    ).toMatchObject({
      kind: "fallback-window",
      fallbackReason: "scope-too-large",
    });
    const source = "中😀";
    const small = fake(source, { kind: "function", start: 1, end: 1 });
    for (const bytes of [6, 7]) {
      const result = new AstScopeLocator({ maxScopeBytes: bytes }).locate({
        side: "target",
        source,
        tree: small,
        changedRanges: [range(1)],
      });
      expect(result[0].kind).toBe(bytes === 7 ? "function" : "fallback-window");
    }
  });
  it("degrades absent semantic blocks, malformed links and projection limits", () => {
    expect(
      locateFake(
        [range(3)],
        fake(fakeSource, { kind: "other", start: 1, end: 20 }),
      )[0].fallbackReason,
    ).toBe("no-scope");
    const malformed = structuredClone(tree);
    malformed.nodes[1].parent = 1;
    expect(locateFake([range(3)], malformed)[0].fallbackReason).toBe(
      "invalid-tree",
    );
    expect(
      locateFake([range(3)], {
        root: null,
        nodes: [],
        unavailableReason: "projection-limit",
      })[0].fallbackReason,
    ).toBe("projection-limit");
  });
  it("handles empty source/no changes and does not mask invalid input or cancellation", () => {
    expect(
      locator.locate({
        side: "base",
        source: "",
        tree: null,
        changedRanges: [],
      }),
    ).toEqual([]);
    expect(
      locator.locate({
        side: "base",
        source: "",
        tree: null,
        changedRanges: [range(1)],
      })[0],
    ).toMatchObject({ range: range(1), content: "" });
    expect(() => locateFake([range(0)])).toThrow(SourceIndexError);
    expect(() => locateFake([range(21)])).toThrow(SourceIndexError);
    expect(() =>
      locator.locate(
        { side: "base", source: fakeSource, tree, changedRanges: [range(3)] },
        AbortSignal.abort(),
      ),
    ).toThrow();
    expect(() => new AstScopeLocator({ fallbackContextLines: -1 })).toThrow(
      RangeError,
    );
    expect(() => new AstScopeLocator({ maxScopeBytes: 0 })).toThrow(RangeError);
  });
});

async function analyze(
  source: string,
  changedRanges: ReturnType<typeof range>[],
  options: {
    language?: "typescript" | "tsx";
    maxNodes?: number;
    maxScopeLines?: number;
  } = {},
) {
  const manager = new TreeSitterManager();
  try {
    const projected = await projectSyntaxTree(manager, source, options);
    expect(manager.stats.activeTrees).toBe(0);
    expect(JSON.parse(JSON.stringify(projected))).toEqual(projected);
    return new AstScopeLocator(options).locate({
      side: "target",
      source,
      tree: projected,
      changedRanges,
    });
  } finally {
    manager.close();
  }
}

describe("real TypeScript and TSX scopes", () => {
  it("finds a complete exported function and merges two hunks", async () => {
    const source = [
      "export function greet(名字: string) {",
      '  const text = "😀";',
      "  // context",
      "  return 名字 + text;",
      "}",
    ].join("\r\n");
    const scopes = await analyze(source, [range(2), range(4)]);
    expect(scopes).toHaveLength(1);
    expect(scopes[0]).toMatchObject({
      kind: "function",
      name: "greet",
      range: range(1, 5),
      content: source,
      changedRanges: [range(2), range(4)],
    });
  });
  const classSource = [
    "class Example {",
    "  count = 1;",
    "  run() {",
    "    const nested = () => {",
    "      return this.count;",
    "    };",
    "    return nested();",
    "  }",
    "  get value() {",
    "    return this.count;",
    "  }",
    "  set value(next: number) {",
    "    this.count = next;",
    "  }",
    "}",
  ].join("\n");
  it.each([
    [5, "method", "run", 3, 8],
    [10, "method", "value", 9, 11],
    [13, "method", "value", 12, 14],
    [2, "class", "Example", 1, 15],
  ] as const)(
    "locates class change on line %i",
    async (line, kind, name, start, end) => {
      expect(await analyze(classSource, [range(line)])).toMatchObject([
        { kind, name, range: range(start, end) },
      ]);
    },
  );
  it("promotes a range crossing class methods to the whole class", async () => {
    expect(await analyze(classSource, [range(7, 10)])).toMatchObject([
      { kind: "class", range: range(1, 15) },
    ]);
  });
  it("keeps independent functions but promotes one range spanning functions", async () => {
    const source = [
      "function a() {",
      "  return 1;",
      "}",
      "",
      "function b() {",
      "  return 2;",
      "}",
    ].join("\n");
    expect(
      (await analyze(source, [range(2), range(6)])).map((scope) => scope.name),
    ).toEqual(["a", "b"]);
    expect(await analyze(source, [range(2, 6)])).toMatchObject([
      { kind: "file", range: range(1, 7) },
    ]);
  });
  it("keeps a nested declaration as the minimum function but lifts nested arrows", async () => {
    const source = [
      "function outer() {",
      "  function inner() {",
      "    return 1;",
      "  }",
      "  const callback = () => {",
      "    return inner();",
      "  };",
      "}",
    ].join("\n");
    expect(await analyze(source, [range(3)])).toMatchObject([
      { kind: "function", name: "inner", range: range(2, 4) },
    ]);
    expect(await analyze(source, [range(6)])).toMatchObject([
      { kind: "function", name: "outer", range: range(1, 8) },
    ]);
  });
  it("retains standalone arrow functions and JSX bodies", async () => {
    const source = [
      "const View = () => (",
      "  <div>",
      "    中😀",
      "  </div>",
      ");",
    ].join("\n");
    expect(
      await analyze(source, [range(3)], { language: "tsx" }),
    ).toMatchObject([{ kind: "function", name: "View", range: range(1, 5) }]);
  });
  it("locates interface and namespace boundaries", async () => {
    expect(
      await analyze("interface Shape {\n  size: number;\n}", [range(2)]),
    ).toMatchObject([{ kind: "interface", name: "Shape" }]);
    expect(
      await analyze("namespace Box {\n  export const x = 1;\n}", [range(2)]),
    ).toMatchObject([{ kind: "module", name: "Box" }]);
  });
  it.each([
    "function broken() {\n  return (\n",
    "function broken() {\n  return 1;\n",
    "const x = <div>\n  test\n",
  ])("falls back for incomplete syntax %j", async (source) => {
    const result = await analyze(source, [range(2)], { language: "tsx" });
    expect(result).toMatchObject([
      { kind: "fallback-window", fallbackReason: "syntax-error" },
    ]);
    expect(result[0].content).toBe(source);
  });
  it("degrades generated large nodes and excessive projection sizes", async () => {
    const source = [
      "function generated() {",
      ...Array.from({ length: 30 }, (_, i) => `  const x${i} = ${i};`),
      "}",
    ].join("\n");
    expect(
      await analyze(source, [range(15)], { maxScopeLines: 10 }),
    ).toMatchObject([
      {
        kind: "fallback-window",
        range: range(10, 20),
        fallbackReason: "scope-too-large",
      },
    ]);
    expect(await analyze(source, [range(15)], { maxNodes: 3 })).toMatchObject([
      {
        kind: "fallback-window",
        range: range(10, 20),
        fallbackReason: "projection-limit",
      },
    ]);
  });
});

describe("base/target alignment and serializable review contract", () => {
  it("uses only base deletion lines even when the target hunk contains context", async () => {
    const base = "function gone() {\n  return 1;\n}\nconst keep = 2;";
    const target = "const keep = 2;";
    const manager = new TreeSitterManager();
    try {
      const baseTree = await projectSyntaxTree(manager, base);
      const targetTree = await projectSyntaxTree(manager, target);
      const hunk = DiffHunkSchema.parse({
        baseRange: range(1, 4),
        targetRange: range(1),
        lines: [
          {
            kind: "deletion",
            content: "function gone() {",
            baseLine: 1,
            targetLine: null,
          },
          {
            kind: "deletion",
            content: "  return 1;",
            baseLine: 2,
            targetLine: null,
          },
          { kind: "deletion", content: "}", baseLine: 3, targetLine: null },
          {
            kind: "context",
            content: "const keep = 2;",
            baseLine: 4,
            targetLine: 1,
          },
        ],
      });
      const scopes = locator.locateHunks({
        base: { source: base, tree: baseTree },
        target: { source: target, tree: targetTree },
        hunks: [hunk],
      });
      expect(scopes).toHaveLength(1);
      expect(scopes[0]).toMatchObject({
        side: "base",
        kind: "function",
        name: "gone",
        changedRanges: [range(1, 3)],
      });
      expect(manager.stats.activeTrees).toBe(0);
      expect(
        locator.locateHunks({
          base: { source: base, tree: baseTree },
          hunks: [
            { ...hunk, targetRange: null, lines: hunk.lines.slice(0, 3) },
          ],
        }),
      ).toEqual(scopes);
    } finally {
      manager.close();
    }
  });
  it("keeps side-local line numbers for replacements and target-only additions", () => {
    const hunk = DiffHunkSchema.parse({
      baseRange: range(3),
      targetRange: range(15),
      lines: [
        { kind: "deletion", content: "old", baseLine: 3, targetLine: null },
        { kind: "addition", content: "new", baseLine: null, targetLine: 15 },
      ],
    });
    const input = { source: fakeSource, tree };
    const result = locator.locateHunks({
      base: input,
      target: input,
      hunks: [hunk],
    });
    expect(result).toMatchObject([
      { side: "base", changedRanges: [range(3)] },
      { side: "target", changedRanges: [range(15)] },
    ]);
    expect(
      locator.locateHunks({
        target: input,
        hunks: [
          { baseRange: null, targetRange: range(15), lines: [hunk.lines[1]] },
        ],
      }),
    ).toHaveLength(1);
    expect(() => locator.locateHunks({ target: input, hunks: [hunk] })).toThrow(
      "Missing base",
    );
  });
  it("can serialize scope data into the existing ReviewUnit contract after native release", async () => {
    // Contract fixture only; production ReviewUnit assembly remains task 2.5.
    const [scope] = await analyze("interface Shape {\n size: number;\n}", [
      range(2),
    ]);
    const review = toReviewUnit(scope);
    expect(JSON.parse(JSON.stringify(review))).toEqual(review);
    expect(review.scopeKind).toBe("interface");
  });
});

function toReviewUnit(scope: LocatedScope) {
  return ReviewUnitSchema.parse({
    id: "scope-test",
    fileChangeId: "change-test",
    path: "test.ts",
    primarySide: scope.side,
    scopeKind: scope.kind,
    scopeName: scope.name,
    range: scope.range,
    changedRanges: scope.changedRanges,
    context: [
      {
        path: "test.ts",
        side: scope.side,
        range: scope.range,
        content: scope.content,
        source: scope.fallbackReason ? "fallback" : "scope",
      },
    ],
    estimatedByteLength: Buffer.byteLength(scope.content),
    fallbackReason: scope.fallbackReason,
    truncationReason: null,
  });
}
