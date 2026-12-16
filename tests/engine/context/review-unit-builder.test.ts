import { describe, expect, it, vi } from "vitest";
import { getLanguageProfile } from "../../../src/adapters/syntax/tree-sitter/languages/language-profile.js";
import { projectSyntaxTree } from "../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import {
  type DiffHunk,
  DiffHunkSchema,
} from "../../../src/domain/diff-hunk.js";
import {
  type FileChange,
  FileChangeSchema,
} from "../../../src/domain/file-change.js";
import { ReviewUnitSchema } from "../../../src/domain/review-unit.js";
import { AstScopeLocator } from "../../../src/engine/context/ast-scope-locator.js";
import {
  type ImmutableReviewUnit,
  ReviewUnitBuilder,
  ReviewUnitBuildError,
  type ReviewUnitSyntax,
} from "../../../src/engine/context/review-unit-builder.js";

const range = (startLine: number, endLine = startLine) => ({
  startLine,
  endLine,
});
function replacement(
  baseLine: number,
  targetLine: number,
  before: string,
  after: string,
): DiffHunk {
  return DiffHunkSchema.parse({
    baseRange: range(baseLine),
    targetRange: range(targetLine),
    lines: [
      { kind: "deletion", baseLine, targetLine: null, content: before },
      { kind: "addition", baseLine: null, targetLine, content: after },
    ],
  });
}
function wholeFile(source: string, side: "base" | "target"): DiffHunk {
  const lines = source.split(/\r?\n/);
  return DiffHunkSchema.parse({
    baseRange: side === "base" ? range(1, lines.length) : null,
    targetRange: side === "target" ? range(1, lines.length) : null,
    lines: lines.map((content, i) =>
      side === "base"
        ? { kind: "deletion", content, baseLine: i + 1, targetLine: null }
        : { kind: "addition", content, baseLine: null, targetLine: i + 1 },
    ),
  });
}
function file(
  base: string | undefined,
  target: string | undefined,
  hunks: DiffHunk[],
  rename = false,
): FileChange {
  const snapshot = (content: string | undefined, revisionId: string) =>
    content === undefined
      ? undefined
      : {
          content,
          revisionId,
          byteLength: Buffer.byteLength(content),
          encoding: "utf-8",
          eol: content.includes("\r\n")
            ? "crlf"
            : content.includes("\n")
              ? "lf"
              : "none",
        };
  return FileChangeSchema.parse({
    id: "change:fixture",
    kind:
      base === undefined
        ? "added"
        : target === undefined
          ? "deleted"
          : rename
            ? "renamed"
            : "modified",
    basePath: base === undefined ? null : rename ? "old/旧.ts" : "src/test.ts",
    targetPath:
      target === undefined ? null : rename ? "new/新.ts" : "src/test.ts",
    baseMode: base === undefined ? null : "100644",
    targetMode: target === undefined ? null : "100644",
    similarity: rename ? 90 : null,
    isBinary: false,
    languageHint: "typescript",
    base: snapshot(base, "before"),
    target: snapshot(target, "after"),
    hunks,
    origin: "staged",
  });
}
async function views(
  change: FileChange,
  language: "typescript" | "tsx" = "typescript",
): Promise<ReviewUnitSyntax> {
  const manager = new TreeSitterManager();
  const result: ReviewUnitSyntax = {};
  try {
    for (const side of ["base", "target"] as const) {
      const snapshot = change[side];
      if (snapshot)
        result[side] = {
          tree: await projectSyntaxTree(manager, snapshot.content, {
            language,
          }),
          profile: getLanguageProfile(language),
        };
    }
    expect(manager.stats.activeTrees).toBe(0);
    return result;
  } finally {
    manager.close();
  }
}
function check(units: readonly ImmutableReviewUnit[]) {
  expect(Object.isFrozen(units)).toBe(true);
  for (const unit of units) {
    expect(ReviewUnitSchema.parse(unit)).toEqual(unit);
    expect(JSON.parse(JSON.stringify(unit))).toEqual(unit);
    expect(Object.isFrozen(unit)).toBe(true);
    expect(Object.isFrozen(unit.context)).toBe(true);
    expect(unit.context.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(unit.budget.omittedContextKinds)).toBe(true);
    expect(unit.budget.truncated).toBe(false);
    expect(unit.budget.omittedContextKinds).toEqual([]);
    expect(unit.truncationReason).toBeNull();
    expect(unit.budget.estimatedTokens).toBe(
      Math.ceil(
        unit.context.reduce((n, block) => n + block.content.length, 0) / 3.5,
      ),
    );
    expect(unit.estimatedByteLength).toBe(
      unit.context.reduce(
        (n, block) => n + Buffer.byteLength(block.content),
        0,
      ),
    );
  }
  return units;
}
async function build(change: FileChange, builder = new ReviewUnitBuilder()) {
  return check(builder.build(change, await views(change)));
}

describe("scope and patch assembly", () => {
  it("merges adjacent patch fragments and rejects conflicting evidence", async () => {
    const base = "function f() {\n a(1);\n b(1);\n}";
    const target = base.replaceAll("(1)", "(2)");
    const hunks = [
      replacement(2, 2, " a(1);", " a(2);"),
      replacement(3, 3, " b(1);", " b(2);"),
    ];
    const [unit] = await build(file(base, target, hunks));
    expect(
      unit.context.filter((block) => block.source === "patch"),
    ).toMatchObject([
      { side: "base", range: range(2, 3), content: "- a(1);\n- b(1);" },
      { side: "target", range: range(2, 3), content: "+ a(2);\n+ b(2);" },
    ]);
    const conflict = file(base, target, [
      ...hunks,
      replacement(2, 2, " a(1);", " wrong();"),
    ]);
    expect(() => new ReviewUnitBuilder().build(conflict)).toThrow(
      "Conflicting patch evidence",
    );
  });
  it("builds one target unit for a replacement with full scope, relevant imports and both patch sides", async () => {
    const base =
      'import { helper } from "lib";\nfunction f() {\n  return helper(1);\n}';
    const target = base.replace("helper(1)", "helper(2)");
    const [unit] = await build(
      file(base, target, [
        replacement(3, 3, "  return helper(1);", "  return helper(2);"),
      ]),
    );
    expect(unit).toMatchObject({
      primarySide: "target",
      scopeKind: "function",
      scopeName: "f",
      range: range(2, 4),
      changedRanges: [range(3)],
      budget: { priority: 31 },
    });
    expect(
      unit.context.find((block) => block.source === "scope")?.content,
    ).toBe(target.slice(target.indexOf("function")));
    expect(
      unit.context.filter((block) => block.source === "imports"),
    ).toMatchObject([
      {
        side: "target",
        range: range(1),
        content: 'import { helper } from "lib";',
      },
    ]);
    expect(
      unit.context.filter((block) => block.source === "patch"),
    ).toMatchObject([
      { side: "base", range: range(3), content: "-  return helper(1);" },
      { side: "target", range: range(3), content: "+  return helper(2);" },
    ]);
  });
  it("merges disjoint hunks in one function without deduplicating identical payloads at different lines", async () => {
    const base =
      "function f() {\n  const x = 0;\n  use(1);\n  // gap\n  use(1);\n}";
    const target = base.replaceAll("use(1)", "use(2)");
    const hunks = [
      replacement(3, 3, "  use(1);", "  use(2);"),
      replacement(5, 5, "  use(1);", "  use(2);"),
    ];
    const units = await build(file(base, target, hunks));
    expect(units).toHaveLength(1);
    expect(units[0].changedRanges).toEqual([range(3), range(5)]);
    expect(
      units[0].context
        .filter((block) => block.source === "patch" && block.side === "target")
        .map((block) => block.range),
    ).toEqual([range(3), range(5)]);
    const syntax = await views(file(base, target, hunks));
    expect(
      new ReviewUnitBuilder().build(
        file(base, target, [...hunks].reverse()),
        syntax,
      ),
    ).toEqual(units);
  });
  it("keeps independent functions separate and shares immutable import blocks", async () => {
    const base =
      'import { helper } from "lib";\nfunction a() {\n return helper(1);\n}\n\nfunction b() {\n return helper(1);\n}';
    const target = base.replaceAll("helper(1)", "helper(2)");
    const units = await build(
      file(base, target, [
        replacement(3, 3, " return helper(1);", " return helper(2);"),
        replacement(7, 7, " return helper(1);", " return helper(2);"),
      ]),
    );
    expect(units.map((unit) => unit.scopeName)).toEqual(["a", "b"]);
    expect(new Set(units.map((unit) => unit.id)).size).toBe(2);
    expect(units[0].context.find((block) => block.source === "imports")).toBe(
      units[1].context.find((block) => block.source === "imports"),
    );
    expect(
      units[0].context
        .filter((block) => block.source === "patch")
        .every((block) => block.range?.startLine === 3),
    ).toBe(true);
  });
  it("handles multiple edit runs in one hunk without attributing context to changes", async () => {
    const base = "function f() {\n old();\n keep();\n other();\n}";
    const target = "function f() {\n next();\n keep();\n latest();\n}";
    const hunk = DiffHunkSchema.parse({
      baseRange: range(2, 4),
      targetRange: range(2, 4),
      lines: [
        ...replacement(2, 2, " old();", " next();").lines,
        { kind: "context", content: " keep();", baseLine: 3, targetLine: 3 },
        ...replacement(4, 4, " other();", " latest();").lines,
      ],
    });
    const [unit] = await build(file(base, target, [hunk]));
    expect(unit.changedRanges).toEqual([range(2), range(4)]);
    expect(
      unit.context
        .filter((block) => block.source === "patch")
        .some((block) => block.content.includes("keep")),
    ).toBe(false);
  });
  it("uses file scope for a top-level change and avoids imports already inside primary content", async () => {
    const base = 'import { x } from "lib";\nconst answer = x;';
    const target = base.replace("= x", "= x + 1");
    const [unit] = await build(
      file(base, target, [
        replacement(2, 2, "const answer = x;", "const answer = x + 1;"),
      ]),
    );
    expect(unit.scopeKind).toBe("file");
    expect(unit.context.filter((block) => block.source === "imports")).toEqual(
      [],
    );
    expect(unit.context[0].content).toBe(target);
  });
});

describe("side and boundary contracts", () => {
  it.each(["target", "base"] as const)(
    "assembles a whole-file %s-only change",
    async (side) => {
      const source = "function one() {\n return 1;\n}";
      const change = file(
        side === "base" ? source : undefined,
        side === "target" ? source : undefined,
        [wholeFile(source, side)],
      );
      const units = await build(change);
      expect(units).toHaveLength(1);
      expect(units[0].primarySide).toBe(side);
      expect(units[0].context.every((block) => block.side === side)).toBe(true);
    },
  );
  it("locates a removed function in base even when target has context in the hunk", async () => {
    const base = "function gone() {\n return 1;\n}\nconst keep = 2;";
    const target = "const keep = 2;";
    const hunk = DiffHunkSchema.parse({
      baseRange: range(1, 4),
      targetRange: range(1),
      lines: [
        ...wholeFile(base.split("\n").slice(0, 3).join("\n"), "base").lines,
        { kind: "context", content: target, baseLine: 4, targetLine: 1 },
      ],
    });
    const [unit] = await build(file(base, target, [hunk]));
    expect(unit).toMatchObject({
      primarySide: "base",
      scopeName: "gone",
      changedRanges: [range(1, 3)],
    });
    expect(unit.context.every((block) => block.side === "base")).toBe(true);
  });
  it("keeps a pure deletion separate from an unrelated replacement in the same file", async () => {
    const base =
      "function gone() { return 0; }\nfunction stay() {\n return 1;\n}";
    const target = "function stay() {\n return 2;\n}";
    const deletion = {
      baseRange: range(1),
      targetRange: null,
      lines: [
        {
          kind: "deletion" as const,
          content: base.split("\n")[0],
          baseLine: 1,
          targetLine: null,
        },
      ],
    };
    const units = await build(
      file(base, target, [
        deletion,
        replacement(3, 2, " return 1;", " return 2;"),
      ]),
    );
    expect(units.map((unit) => [unit.primarySide, unit.scopeName])).toEqual([
      ["base", "gone"],
      ["target", "stay"],
    ]);
  });
  it("preserves old/new paths and side-local line numbers for rename replacements", async () => {
    const base = "function f() {\n return 1;\n}";
    const target = "// new header\nfunction f() {\n return 2;\n}";
    const [unit] = await build(
      file(base, target, [replacement(2, 3, " return 1;", " return 2;")], true),
    );
    expect(unit.path).toBe("new/新.ts");
    expect(
      unit.context.filter((block) => block.source === "patch"),
    ).toMatchObject([
      { path: "old/旧.ts", side: "base", range: range(2) },
      { path: "new/新.ts", side: "target", range: range(3) },
    ]);
  });
  it("preserves CRLF and Unicode snapshots while estimating actual bytes", async () => {
    const base = 'function 名字() {\r\n return "中😀";\r\n}';
    const target = base.replace("中😀", "文😀");
    const [unit] = await build(
      file(base, target, [
        replacement(2, 2, ' return "中😀";', ' return "文😀";'),
      ]),
    );
    expect(unit.context[0].content).toBe(target);
    expect(unit.estimatedByteLength).toBeGreaterThan(
      unit.context.reduce((n, block) => n + block.content.length, 0),
    );
  });
});

describe("context enrichment and deduplication", () => {
  it("deduplicates repeated imports, preserves side effects and omits unreferenced bindings", async () => {
    const base = [
      'import { helper } from "lib";',
      'import { helper } from "lib";',
      'import { helperExtra } from "unused";',
      'import "setup";',
      "function f() {",
      " return helper(1);",
      "}",
    ].join("\n");
    const target = base.replace("helper(1)", "helper(2)");
    const [unit] = await build(
      file(base, target, [
        replacement(6, 6, " return helper(1);", " return helper(2);"),
      ]),
    );
    expect(
      unit.context
        .filter((block) => block.source === "imports")
        .map((block) => block.content),
    ).toEqual(['import { helper } from "lib";', 'import "setup";']);
  });
  it("uses a pure injected profile and deduplicates repeated profile results", async () => {
    const base =
      'import { helper } from "lib";\nfunction f() {\n return helper(1);\n}';
    const target = base.replace("helper(1)", "helper(2)");
    const change = file(base, target, [
      replacement(3, 3, " return helper(1);", " return helper(2);"),
    ]);
    const syntax = await views(change);
    const profile = getLanguageProfile("typescript");
    const imports = vi.fn((tree: Parameters<typeof profile.imports>[0]) => [
      ...profile.imports(tree),
      ...profile.imports(tree),
    ]);
    if (!syntax.target) throw new Error("target missing");
    syntax.target.profile = {
      declarations: (tree) => profile.declarations(tree),
      imports,
    };
    const [unit] = check(new ReviewUnitBuilder().build(change, syntax));
    expect(imports).toHaveBeenCalledTimes(1);
    expect(
      unit.context.filter((block) => block.source === "imports"),
    ).toHaveLength(1);
  });
  it("includes exact outer class and referenced sibling/type signatures without their bodies", async () => {
    const base = [
      'import { Base } from "lib";',
      "type Result = number;",
      "class Box extends Base {",
      " run(): Result {",
      "  return this.helper(1);",
      " }",
      " helper(value: number): Result {",
      "  return value;",
      " }",
      "}",
    ].join("\n");
    const target = base.replace("helper(1)", "helper(2)");
    const [unit] = await build(
      file(base, target, [
        replacement(
          5,
          5,
          "  return this.helper(1);",
          "  return this.helper(2);",
        ),
      ]),
    );
    expect(unit.scopeKind).toBe("method");
    expect(
      unit.context.filter((block) => block.source === "declaration"),
    ).toMatchObject([{ range: range(3), content: "class Box extends Base" }]);
    expect(
      unit.context.filter((block) => block.source === "adjacent"),
    ).toMatchObject([
      { range: range(2), content: "type Result = number;" },
      { range: range(7), content: "helper(value: number): Result" },
    ]);
    expect(
      unit.context.find((block) => block.source === "imports")?.content,
    ).toContain("Base");
    expect(
      unit.context
        .filter((block) => block.source === "adjacent")
        .some((block) => block.content.includes("return value")),
    ).toBe(false);
  });
  it("supports TSX profiles without importing grammar rules into the builder", async () => {
    const base =
      'import { Button } from "ui";\nconst View = () => (\n <Button title="old" />\n);';
    const target = base.replace('"old"', '"new"');
    const change = file(base, target, [
      replacement(3, 3, ' <Button title="old" />', ' <Button title="new" />'),
    ]);
    const [unit] = check(
      new ReviewUnitBuilder().build(change, await views(change, "tsx")),
    );
    expect(unit.scopeName).toBe("View");
    expect(
      unit.context.filter((block) => block.source === "imports"),
    ).toHaveLength(1);
  });
});

describe("fallback, immutability and schema", () => {
  it("preserves healthy scope syntax when an unchanged sibling has a syntax error", async () => {
    const base =
      "function broken() {\n  const = ;\n}\n\nfunction valid() {\n  return 1;\n}";
    const target = base.replace("return 1;", "return eval(userInput);");
    const [unit] = await build(
      file(base, target, [
        replacement(6, 6, "  return 1;", "  return eval(userInput);"),
      ]),
    );
    expect(unit).toMatchObject({
      scopeKind: "function",
      scopeName: "valid",
      fallbackReason: null,
    });
    expect(unit.syntax).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "call",
          callee: "eval",
          range: range(6),
        }),
      ]),
    );
  });

  it("wraps syntax errors in a valid fallback unit", async () => {
    const base = "function f() {\n return 1;\n}";
    const target = "function f() {\n return (\n}";
    const [unit] = await build(
      file(base, target, [replacement(2, 2, " return 1;", " return (")]),
    );
    expect(unit).toMatchObject({
      scopeKind: "fallback-window",
      fallbackReason: "syntax-error",
    });
    expect(unit.context[0].source).toBe("fallback");
  });
  it("falls back for huge functions without falsely marking initial budget as truncated", async () => {
    const base = [
      "function generated() {",
      ...Array.from({ length: 30 }, (_, i) => ` use(${i});`),
      "}",
    ].join("\n");
    const target = base.replace("use(14)", "use(99)");
    const [unit] = await build(
      file(base, target, [replacement(16, 16, " use(14);", " use(99);")]),
      new ReviewUnitBuilder(new AstScopeLocator({ maxScopeLines: 10 })),
    );
    expect(unit).toMatchObject({
      range: range(11, 21),
      fallbackReason: "scope-too-large",
      budget: { truncated: false, omittedContextKinds: [] },
    });
  });
  it("works without syntax data and supports binary/mode-only/context-only skips", () => {
    const change = file("old", "new", [replacement(1, 1, "old", "new")]);
    expect(check(new ReviewUnitBuilder().build(change))[0].fallbackReason).toBe(
      "no-tree",
    );
    expect(new ReviewUnitBuilder().build(file("same", "same", []))).toEqual([]);
    expect(
      new ReviewUnitBuilder().build({
        ...file("same", "same", []),
        isBinary: true,
        base: undefined,
        target: undefined,
      }),
    ).toEqual([]);
    const contextHunk = DiffHunkSchema.parse({
      baseRange: range(1),
      targetRange: range(1),
      lines: [{ kind: "context", content: "same", baseLine: 1, targetLine: 1 }],
    });
    expect(
      new ReviewUnitBuilder().build(file("same", "same", [contextHunk])),
    ).toEqual([]);
  });
  it("deep-freezes outputs, leaves inputs mutable, and generates deterministic IDs", async () => {
    const change = file(
      "function f() { return 1; }",
      "function f() { return 2; }",
      [
        replacement(
          1,
          1,
          "function f() { return 1; }",
          "function f() { return 2; }",
        ),
      ],
    );
    const syntax = await views(change);
    const before = JSON.stringify(change);
    const builder = new ReviewUnitBuilder();
    const units = check(builder.build(change, syntax));
    expect(builder.build(change, syntax)).toEqual(units);
    expect(JSON.stringify(change)).toBe(before);
    expect(Object.isFrozen(change)).toBe(false);
    expect(Object.isFrozen(syntax.target?.tree)).toBe(false);
    expect(() => Object.assign(units[0].budget, { priority: 0 })).toThrow(
      TypeError,
    );
    expect(() =>
      Object.assign(units[0].context[0].range ?? {}, { startLine: 99 }),
    ).toThrow(TypeError);
  });
  it("rejects missing snapshots, unassigned edits and cancellation", () => {
    const change = file("old", "new", [replacement(1, 1, "old", "new")]);
    expect(() =>
      new ReviewUnitBuilder().build({ ...change, base: undefined }),
    ).toThrow(ReviewUnitBuildError);
    expect(() =>
      new ReviewUnitBuilder({ locateSides: () => [] }).build(change),
    ).toThrow("Locator did not cover");
    expect(() =>
      new ReviewUnitBuilder().build(change, {}, AbortSignal.abort()),
    ).toThrow();
  });
  it("does not accept a locator that covers only part of a contiguous edit", () => {
    const source = "line one\nline two";
    const change = file(undefined, source, [wholeFile(source, "target")]);
    const locator = new AstScopeLocator();
    const partial = new ReviewUnitBuilder({
      locateSides: (input) =>
        locator.locateSides({
          target: input.target
            ? { ...input.target, changedRanges: [range(1)] }
            : undefined,
        }),
    });
    expect(() => partial.build(change)).toThrow("Locator did not cover");
  });
  it("accepts archived units without budget and rejects invalid new budget shapes", () => {
    const [unit] = check(
      new ReviewUnitBuilder().build(
        file("old", "new", [replacement(1, 1, "old", "new")]),
      ),
    );
    const { budget, ...legacy } = unit;
    expect(ReviewUnitSchema.parse(legacy)).toEqual(legacy);
    for (const invalid of [
      { ...budget, priority: -1 },
      { ...budget, estimatedTokens: 1.5 },
      { ...budget, truncated: "false" },
      { ...budget, omittedContextKinds: ["unknown"] },
    ]) {
      expect(
        ReviewUnitSchema.safeParse({ ...unit, budget: invalid }).success,
      ).toBe(false);
    }
  });
});
