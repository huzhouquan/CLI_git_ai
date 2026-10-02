import { describe, expect, it } from "vitest";
import { languageProfileForPath } from "../../../../src/adapters/syntax/tree-sitter/languages/language-profile.js";
import { tsxProfile } from "../../../../src/adapters/syntax/tree-sitter/languages/tsx-profile.js";
import { projectSyntaxTree } from "../../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { TreeSitterManager } from "../../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import { AstScopeLocator } from "../../../../src/engine/context/ast-scope-locator.js";

async function project(source: string) {
  const manager = new TreeSitterManager();
  try {
    const tree = await projectSyntaxTree(manager, source, {
      path: "src/视图.tsx",
    });
    expect(manager.stats.activeTrees).toBe(0);
    return tree;
  } finally {
    manager.close();
  }
}
describe("TSX profile", () => {
  it.each(["view.tsx", "src/View.TSX", "C:\\work\\View.tsx"])(
    "routes %s to TSX grammar",
    (path) => {
      expect(languageProfileForPath(path)).toBe(tsxProfile);
      expect(tsxProfile.grammar).toBe("tsx");
    },
  );
  it("extracts nested JSX, fragments, member tags, attributes and self-closing tags without creating fake scopes", async () => {
    const source = [
      "export function View() {",
      " return <>",
      '  <div className="box" data-value={1}>',
      '   <UI.Item title="中😀" disabled />',
      "  </div>",
      " </>;",
      "}",
    ].join("\n");
    const tree = await project(source);
    expect(tree.nodes[0].hasError).toBe(false);
    const jsx = tree.nodes.filter((node) => node.metadata?.jsx);
    expect(jsx.map((node) => node.metadata?.jsx)).toEqual([
      { kind: "fragment", name: null },
      { kind: "element", name: "div" },
      { kind: "attribute", name: "className" },
      { kind: "attribute", name: "data-value" },
      { kind: "self-closing", name: "UI.Item" },
      { kind: "attribute", name: "title" },
      { kind: "attribute", name: "disabled" },
    ]);
    expect(jsx.every((node) => tsxProfile.classifyScope(node) === null)).toBe(
      true,
    );
    expect(
      new AstScopeLocator().locate({
        side: "target",
        source,
        tree,
        changedRanges: [{ startLine: 4, endLine: 4 }],
      }),
    ).toMatchObject([
      { kind: "function", name: "View", range: { startLine: 1, endLine: 7 } },
    ]);
    expect(JSON.parse(JSON.stringify(tree))).toEqual(tree);
  });
  it.each([
    "export const Generic = <T,>(props: { value: T }) => <div>{String(props.value)}</div>;",
    "const Generic = <T extends object>(props: T) => <Widget {...props} />;",
    "function Generic<T>(props: {value: T}) { return <div>{String(props.value)}</div>; }",
    "export const Generic = function<T>(props: {value: T}) { return <div />; };",
  ])("handles generic component and JSX disambiguation: %s", async (source) => {
    const tree = await project(source);
    expect(tree.nodes[0].hasError).toBe(false);
    const fn = tree.nodes.find((node) => node.kind === "function");
    expect(fn?.name).toBe("Generic");
    expect(fn?.metadata?.signature).toContain("<T");
    expect(fn?.metadata?.signature).not.toContain("<div");
    expect(tree.nodes.some((node) => node.metadata?.jsx)).toBe(true);
  });
  it("uses the actual grammar for the same <T> prefix instead of guessing JSX", async () => {
    const arrow = await project("const generic = <T>(value: T) => value;");
    expect(arrow.nodes[0].hasError).toBe(false);
    expect(
      arrow.nodes.some(
        (node) => node.kind === "function" && node.name === "generic",
      ),
    ).toBe(true);
    expect(arrow.nodes.some((node) => node.metadata?.jsx)).toBe(false);
    const jsx = await project("const tag = <T>value</T>;");
    expect(jsx.nodes[0].hasError).toBe(false);
    expect(jsx.nodes.some((node) => node.metadata?.jsx?.name === "T")).toBe(
      true,
    );
  });
  it("preserves syntax-error fallback for an unclosed JSX tag", async () => {
    const source = "const broken = <T>value;";
    const tree = await project(source);
    expect(tree.nodes[0].hasError).toBe(true);
    expect(
      new AstScopeLocator().locate({
        side: "target",
        source,
        tree,
        changedRanges: [{ startLine: 1, endLine: 1 }],
      }),
    ).toMatchObject([
      { kind: "fallback-window", fallbackReason: "syntax-error" },
    ]);
  });
  it("inherits TS import/declaration rules and names anonymous callbacks", async () => {
    const tree = await project(
      'import React, { type FC } from "react";\ninterface Props { name: string; }\nconst View: FC<Props> = (props) => <button onClick={() => props.name}>{props.name}</button>;',
    );
    expect(tree.nodes[0].hasError).toBe(false);
    expect(tsxProfile.imports(tree)[0].data).toMatchObject({
      moduleText: "react",
      bindings: [
        { local: "React", typeOnly: false },
        { local: "FC", typeOnly: true },
      ],
    });
    expect(tsxProfile.declarations(tree).map((node) => node.name)).toEqual([
      "Props",
      "View",
    ]);
    expect(
      tree.nodes
        .filter((node) => node.kind === "function")
        .map((node) => node.name),
    ).toEqual(["View", "anonymous"]);
  });
});
