import "./emscripten.js";
import type { Node, Tree } from "web-tree-sitter";
import { SourceIndex } from "../../../engine/context/source-index.js";
import type {
  SyntaxNodeView,
  SyntaxTreeView,
} from "../../../engine/context/syntax-node-view.js";
import { selectLanguageProfile } from "./languages/language-profile.js";
import { treeSitterNodeCoordinates } from "./node-coordinates.js";
import type { TreeSitterManager } from "./tree-sitter-manager.js";
import type { SyntaxLanguage } from "./wasm-assets.js";

export interface ProjectionOptions {
  path?: string;
  language?: SyntaxLanguage;
  signal?: AbortSignal;
  maxNodes?: number;
}

// Only simple, explicit parameter bindings. Do not exempt globalThis.Function.
function parameterShadowsFunction(call: Node) {
  for (let owner = call.parent; owner; owner = owner.parent) {
    if (
      ![
        "function_declaration",
        "function_expression",
        "method_definition",
        "arrow_function",
      ].includes(owner.type)
    )
      continue;
    const body = owner.childForFieldName("body");
    if (!body || call.startIndex < body.startIndex) continue;
    if (owner.childForFieldName("parameter")?.text === "Function") return true;
    if (
      owner
        .childForFieldName("parameters")
        ?.namedChildren.some(
          (p) => p?.childForFieldName("pattern")?.text === "Function",
        )
    )
      return true;
  }
  return false;
}

function staticCallee(node: Node | null): string | null {
  if (!node) return null;
  if (node.type === "identifier") return node.text;
  if (node.type === "parenthesized_expression")
    return staticCallee(node.namedChildren[0] ?? null);
  if (
    node.type === "member_expression" ||
    node.type === "subscript_expression"
  ) {
    const object = staticCallee(node.childForFieldName("object"));
    const property = node.childForFieldName("property");
    const index = node.childForFieldName("index");
    const name =
      property?.text ??
      (index?.type === "string" ? index.text.slice(1, -1) : null);
    return object && name && /^[A-Za-z_$][\w$]*$/.test(name)
      ? `${object}.${name}`
      : null;
  }
  return null;
}
/** Must execute inside the tree owner's guard. One cursor, iterative traversal.
 * Do not copy text per node: nested source substrings can require quadratic space.
 */
export function projectTree(
  tree: Tree,
  index: SourceIndex,
  options: ProjectionOptions = {},
): SyntaxTreeView {
  const profile = selectLanguageProfile(options);
  const maxNodes = options.maxNodes ?? 100_000;
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1)
    throw new RangeError("maxNodes must be a positive safe integer");
  options.signal?.throwIfAborted();
  const cursor = tree.walk();
  const nodes: SyntaxNodeView[] = [];
  const parents: number[] = [];
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      if (nodes.length >= maxNodes)
        return { root: null, nodes: [], unavailableReason: "projection-limit" };
      const node = cursor.currentNode;
      const id = nodes.length;
      const parent = parents.at(-1) ?? null;
      const projected = profile.project(node, index.source);
      const coordinates = treeSitterNodeCoordinates(node, index);
      const view: SyntaxNodeView = {
        id,
        ...projected,
        named: node.isNamed,
        range:
          parent === null
            ? { startLine: 1, endLine: index.lineCount }
            : coordinates.lineRange,
        utf16Range:
          parent === null
            ? { start: 0, end: index.utf16Length }
            : coordinates.utf16Range,
        children: [],
        parent,
        hasError: node.hasError,
        missing: node.isMissing,
      };
      const ruleKinds: Record<
        string,
        NonNullable<SyntaxNodeView["ruleSyntax"]>["kind"]
      > = {
        call_expression: "call",
        new_expression: "construct",
        debugger_statement: "debugger",
        comment: "comment",
        string: "string",
        string_fragment: "string",
      };
      const ruleKind = ruleKinds[node.type];
      if (ruleKind) {
        const callee = node.childForFieldName(
          ruleKind === "construct" ? "constructor" : "function",
        );
        view.ruleSyntax = {
          kind: ruleKind,
          callee:
            callee?.type === "identifier" &&
            callee.text === "Function" &&
            parameterShadowsFunction(node)
              ? null
              : staticCallee(callee),
        };
      }
      nodes.push(view);
      if (parent !== null) nodes[parent].children.push(id);
      if (cursor.gotoFirstChild()) {
        parents.push(id);
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent())
          return {
            root: 0,
            nodes,
            unavailableReason: null,
            ruleSyntaxVersion: 1,
          };
        parents.pop();
      }
    }
  } finally {
    cursor.delete();
  }
}

/** Resolves only AFTER withTree's finally has deleted the native tree. */
export async function projectSyntaxTree(
  manager: TreeSitterManager,
  source: string,
  options: ProjectionOptions = {},
): Promise<SyntaxTreeView> {
  const profile = selectLanguageProfile(options);
  const index = new SourceIndex(source);
  return manager.withTree(source, (tree) => projectTree(tree, index, options), {
    ...options,
    language: profile.grammar,
  });
}
