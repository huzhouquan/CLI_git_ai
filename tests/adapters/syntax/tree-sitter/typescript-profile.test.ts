import { afterEach, describe, expect, it, vi } from "vitest";
import { Node, Tree, TreeCursor } from "web-tree-sitter";
import {
  getLanguageProfile,
  languageProfileForPath,
  selectLanguageProfile,
} from "../../../../src/adapters/syntax/tree-sitter/languages/language-profile.js";
import { typescriptProfile as profile } from "../../../../src/adapters/syntax/tree-sitter/languages/typescript-profile.js";
import { projectSyntaxTree } from "../../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";

afterEach(() => vi.restoreAllMocks());
async function project(source: string, path = "test.ts") {
  const manager = new TreeSitterManager();
  try {
    const tree = await projectSyntaxTree(manager, source, { path });
    expect(tree.nodes[0].hasError).toBe(false);
    expect(manager.stats.activeTrees).toBe(0);
    return tree;
  } finally {
    manager.close();
  }
}

describe("profile registry", () => {
  it.each([
    "test.ts",
    "test.mts",
    "test.cts",
    "test.d.ts",
    "src/名字.TS",
    "C:\\work\\demo.MTS",
  ])("routes %s to TypeScript", (path) => {
    expect(languageProfileForPath(path)).toBe(profile);
    expect(selectLanguageProfile({ path }).grammar).toBe("typescript");
  });
  it.each([
    "test.js",
    "test.jsx",
    "test.tsx.bak",
    "src.ts/file",
    "README",
    "test.ts?raw",
    "",
  ])("does not guess unsupported path %j", (path) => {
    expect(languageProfileForPath(path)).toBeNull();
    expect(() => selectLanguageProfile({ path })).toThrow("Unsupported");
  });
  it("uses registered singletons and rejects ambiguous explicit grammar", () => {
    expect(getLanguageProfile("typescript")).toBe(profile);
    expect(selectLanguageProfile({})).toBe(profile);
    expect(() =>
      selectLanguageProfile({ path: "view.tsx", language: "typescript" }),
    ).toThrow("disagree");
    expect(() => getLanguageProfile("constructor" as "typescript")).toThrow(
      "Unsupported",
    );
    expect(Object.isFrozen(profile)).toBe(true);
  });
  it.each(["test.mts", "test.cts"])(
    "actually parses %s with its routed grammar",
    async (path) => {
      expect(
        (await project("export const f = <T>(x: T) => x;", path)).nodes.some(
          (node) => node.kind === "function" && node.name === "f",
        ),
      ).toBe(true);
    },
  );
});

describe("TypeScript symbols and declaration rules", () => {
  it.each([
    [
      "function plain<T>(x: T): { value: T } { return {value: x}; }",
      "plain",
      "function plain<T>(x: T): { value: T }",
    ],
    ["const arrow = <T>(x: T) => { return x; };", "arrow", "<T>(x: T) =>"],
    [
      "export const bar = function<T>(x: T) { return x; };",
      "bar",
      "function<T>(x: T)",
    ],
    [
      "const named = function inner() { return 1; };",
      "inner",
      "function inner()",
    ],
    ["consume(() => 1);", "anonymous", "() =>"],
    ["function* values() { yield 1; }", "values", "function* values()"],
    ["target.fn = () => 1;", "target.fn", "() =>"],
    ["const parenthesized = (() => 1);", "parenthesized", "() =>"],
  ])("extracts callable symbol from %s", async (source, name, signature) => {
    const tree = await project(source);
    const node = tree.nodes.find((value) => value.kind === "function");
    expect(node).toBeDefined();
    if (!node) throw new Error("function missing");
    expect(profile.classifyScope(node)).toBe("function");
    expect(profile.symbol(node)).toEqual({ name, signature });
    expect(node.metadata?.signatureTruncated).toBe(false);
    expect(source.slice(node.utf16Range.start, node.utf16Range.end)).toContain(
      signature,
    );
  });
  it("classifies decorated abstract classes, getters/setters and abstract methods", async () => {
    const tree = await project(
      [
        "@sealed",
        "export abstract class Box<T> {",
        "  abstract run(value: T): T;",
        "  get value(): number { return 1; }",
        "  set value(next: number) {}",
        "  get() { return 2; }",
        "}",
      ].join("\n"),
    );
    const box = tree.nodes.find((node) => node.kind === "class");
    expect(box).toMatchObject({
      name: "Box",
      metadata: {
        declaration: { kind: "class", topLevel: true, exported: true },
        decorators: ["@sealed"],
        signature: "abstract class Box<T>",
      },
    });
    const methods = tree.nodes.filter((node) => node.kind === "method");
    expect(methods.map((node) => [node.name, node.metadata?.accessor])).toEqual(
      [
        ["run", null],
        ["value", "get"],
        ["value", "set"],
        ["get", null],
      ],
    );
    expect(
      methods.every((node) => profile.classifyScope(node) === "method"),
    ).toBe(true);
  });
  it("distinguishes top-level interface/type/enum/variables from nested declarations and statements", async () => {
    const tree = await project(
      [
        "export interface Shape<T> { value: T; }",
        "export type Alias<T> = { value: T };",
        "enum Status { Ready }",
        "export const a = 1, b = 2;",
        "function outer() { const hidden = 1; function inner() {} }",
        "declare function external<T>(x: T): T;",
        "console.log(a);",
      ].join("\n"),
    );
    expect(
      profile
        .declarations(tree)
        .map((node) => [node.name, node.metadata?.declaration?.kind]),
    ).toEqual([
      ["Shape", "interface"],
      ["Alias", "type"],
      ["Status", "enum"],
      ["a", "variable"],
      ["b", "variable"],
      ["outer", "function"],
      ["external", "function"],
    ]);
    expect(
      profile
        .declarations(tree)
        .every((node) => profile.isTopLevelDeclaration(node)),
    ).toBe(true);
    const alias = tree.nodes.find((node) => node.name === "Alias");
    if (!alias) throw new Error("alias missing");
    expect(profile.classifyScope(alias)).toBeNull();
    expect(alias.metadata?.signature).toContain("type Alias<T> = { value: T }");
    const nested = tree.nodes.find((node) => node.name === "hidden");
    if (!nested) throw new Error("nested variable missing");
    expect(profile.isTopLevelDeclaration(nested)).toBe(false);
  });
  it("classifies interfaces and modules without treating nested namespace declarations as file-level", async () => {
    const tree = await project(
      "namespace Box { export interface Shape { size: number; } }",
    );
    expect(profile.declarations(tree).map((node) => node.name)).toEqual([
      "Box",
    ]);
    expect(
      tree.nodes
        .filter((node) => ["module", "interface"].includes(node.kind))
        .map((node) => profile.classifyScope(node)),
    ).toEqual(["module", "interface"]);
  });
  it("bounds huge signatures and preserves surrogate boundaries", async () => {
    const source = `function huge(value: "${"😀".repeat(2200)}") { return value; }`;
    const tree = await project(source);
    const fn = tree.nodes.find((node) => node.kind === "function");
    expect(fn?.metadata?.signatureTruncated).toBe(true);
    expect(fn?.metadata?.signature?.endsWith("…")).toBe(true);
    expect(fn?.metadata?.signature?.length).toBeLessThanOrEqual(4097);
    const signature = fn?.metadata?.signature ?? "";
    expect(Buffer.from(signature, "utf8").toString("utf8")).toBe(signature);
  });
});

describe("static import extraction", () => {
  it("extracts default/named/namespace/type-only and side-effect imports after native release", async () => {
    const source = [
      'import Default, { value, other as renamed, type Shape } from "pkg";',
      'import * as NS from "space";',
      'import type TypeDefault from "types";',
      'import type { A as B } from "only-types";',
      'import "side-effect";',
      'import { type as typeValue } from "keyword";',
      'import Legacy = require("legacy");',
      'const dynamic = import("dynamic");',
      'export { value } from "reexport";',
    ].join("\r\n");
    const tree = await project(source);
    vi.spyOn(Node.prototype, "type", "get").mockImplementation(() => {
      throw new Error("native access forbidden");
    });
    const imports = profile.imports(tree);
    expect(imports.map((value) => value.data.moduleText)).toEqual([
      "pkg",
      "space",
      "types",
      "only-types",
      "side-effect",
      "keyword",
      "legacy",
    ]);
    expect(imports[0].data.bindings).toEqual([
      {
        kind: "default",
        imported: "default",
        local: "Default",
        typeOnly: false,
      },
      { kind: "named", imported: "value", local: "value", typeOnly: false },
      { kind: "named", imported: "other", local: "renamed", typeOnly: false },
      { kind: "named", imported: "Shape", local: "Shape", typeOnly: true },
    ]);
    expect(imports[1].data.bindings).toEqual([
      { kind: "namespace", imported: "*", local: "NS", typeOnly: false },
    ]);
    expect(imports[2].data).toMatchObject({
      typeOnly: true,
      bindings: [{ kind: "default", typeOnly: true }],
    });
    expect(imports[3].data).toMatchObject({
      typeOnly: true,
      bindings: [{ imported: "A", local: "B", typeOnly: true }],
    });
    expect(imports[4].data.bindings).toEqual([]);
    expect(imports[5].data.bindings[0]).toMatchObject({
      imported: "type",
      local: "typeValue",
      typeOnly: false,
    });
    expect(imports[6].data.bindings[0]).toMatchObject({
      kind: "require",
      local: "Legacy",
    });
    expect(imports[6].range).toEqual({ startLine: 7, endLine: 7 });
    expect(JSON.parse(JSON.stringify(imports))).toEqual(imports);
    imports[0].data.bindings[0].local = "changed";
    expect(profile.imports(tree)[0].data.bindings[0].local).toBe("Default");
  });
  it("preserves escaped module spellings without executing or resolving them", async () => {
    const tree = await project(String.raw`import value from './\u0061';`);
    expect(profile.imports(tree)[0].data.moduleText).toBe(String.raw`./\u0061`);
  });
  it("maintains resource guards when a profile throws during projection", async () => {
    const manager = new TreeSitterManager();
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const cursorDeleted = vi.spyOn(TreeCursor.prototype, "delete");
    vi.spyOn(Node.prototype, "childForFieldName").mockImplementationOnce(() => {
      throw new Error("profile extraction failed");
    });
    try {
      await expect(
        projectSyntaxTree(manager, "function f() {}", { path: "file.ts" }),
      ).rejects.toThrow("profile extraction failed");
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(cursorDeleted).toHaveBeenCalledTimes(1);
      expect(manager.stats.activeTrees).toBe(0);
    } finally {
      manager.close();
    }
  });
});
