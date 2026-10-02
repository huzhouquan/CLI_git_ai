import "../emscripten.js";
import type { Node } from "web-tree-sitter";
import type {
  SemanticScopeKind,
  SyntaxNodeMetadata,
} from "../../../../engine/context/syntax-node-view.js";
import type { LanguageProfile, ProfileNodeData } from "./language-profile.js";

const scopes = new Map<string, SemanticScopeKind>([
  ["program", "file"],
  ["function_declaration", "function"],
  ["function_expression", "function"],
  ["generator_function", "function"],
  ["generator_function_declaration", "function"],
  ["arrow_function", "function"],
  ["function_signature", "function"],
  ["method_definition", "method"],
  ["abstract_method_signature", "method"],
  ["class_declaration", "class"],
  ["abstract_class_declaration", "class"],
  ["class", "class"],
  ["interface_declaration", "interface"],
  ["internal_module", "module"],
  ["module", "module"],
]);
const declarations = new Map<
  string,
  NonNullable<SyntaxNodeMetadata["declaration"]>["kind"]
>([
  ["function_declaration", "function"],
  ["generator_function_declaration", "function"],
  ["function_signature", "function"],
  ["class_declaration", "class"],
  ["abstract_class_declaration", "class"],
  ["interface_declaration", "interface"],
  ["type_alias_declaration", "type"],
  ["variable_declarator", "variable"],
  ["enum_declaration", "enum"],
  ["internal_module", "module"],
  ["module", "module"],
]);

export function boundedText(
  source: string,
  start: number,
  end: number,
  limit = 256,
): string {
  let cut = Math.min(end, start + limit);
  if (
    cut < end &&
    source.charCodeAt(cut) >= 0xdc00 &&
    source.charCodeAt(cut) <= 0xdfff
  )
    cut--;
  return source.slice(start, cut) + (cut < end ? "…" : "");
}
function text(node: Node, source: string) {
  return boundedText(source, node.startIndex, node.endIndex);
}
function token(node: Node, type: string) {
  return node.children.some((child) => !child.isNamed && child.type === type);
}

function placement(node: Node): { topLevel: boolean; exported: boolean } {
  let parent = node.parent;
  let exported = false;
  if (
    node.type === "internal_module" &&
    parent?.type === "expression_statement"
  )
    parent = parent.parent;
  if (node.type === "variable_declarator") parent = parent?.parent ?? null;
  while (
    parent &&
    (parent.type === "export_statement" ||
      parent.type === "ambient_declaration")
  ) {
    exported ||= parent.type === "export_statement";
    parent = parent.parent;
  }
  return { topLevel: parent?.type === "program", exported };
}

function symbolName(
  node: Node,
  source: string,
  semantic: boolean,
): string | null {
  let name = node.childForFieldName("name");
  if (
    !name &&
    (node.type === "arrow_function" ||
      node.type === "function_expression" ||
      node.type === "class" ||
      node.type === "generator_function")
  ) {
    let parent = node.parent;
    while (parent?.type === "parenthesized_expression") parent = parent.parent;
    if (
      parent &&
      ["variable_declarator", "public_field_definition", "pair"].includes(
        parent.type,
      )
    )
      name =
        parent.childForFieldName("name") ?? parent.childForFieldName("key");
    else if (parent?.type === "assignment_expression")
      name = parent.childForFieldName("left");
  }
  return name
    ? text(name, source)
    : semantic && node.type !== "program"
      ? "anonymous"
      : null;
}

function importData(node: Node, source: string): SyntaxNodeMetadata["import"] {
  if (node.type !== "import_statement" || node.hasError) return null;
  const requireClause = node.namedChildren.find(
    (child) => child.type === "import_require_clause",
  );
  const module =
    node.childForFieldName("source") ??
    requireClause?.childForFieldName("source");
  if (!module) return null;
  const typeOnly = token(node, "type");
  const bindings: NonNullable<SyntaxNodeMetadata["import"]>["bindings"] = [];
  if (requireClause) {
    const identifier = requireClause.namedChildren.find(
      (child) => child.type === "identifier",
    );
    if (identifier)
      bindings.push({
        kind: "require",
        imported: "*",
        local: text(identifier, source),
        typeOnly,
      });
  }
  const clause = node.namedChildren.find(
    (child) => child.type === "import_clause",
  );
  for (const child of clause?.namedChildren ?? []) {
    if (child.type === "identifier")
      bindings.push({
        kind: "default",
        imported: "default",
        local: text(child, source),
        typeOnly,
      });
    if (child.type === "namespace_import") {
      const identifier = child.namedChildren.find(
        (value) => value.type === "identifier",
      );
      if (identifier)
        bindings.push({
          kind: "namespace",
          imported: "*",
          local: text(identifier, source),
          typeOnly,
        });
    }
    if (child.type === "named_imports")
      for (const specifier of child.namedChildren) {
        if (specifier.type !== "import_specifier") continue;
        const name = specifier.childForFieldName("name");
        const alias = specifier.childForFieldName("alias") ?? name;
        if (name && alias)
          bindings.push({
            kind: "named",
            imported: text(name, source),
            local: text(alias, source),
            typeOnly: typeOnly || token(specifier, "type"),
          });
      }
  }
  return {
    moduleText: source.slice(module.startIndex + 1, module.endIndex - 1),
    typeOnly,
    topLevel: placement(node).topLevel,
    bindings,
  };
}

export function projectTypeScriptNode(
  node: Node,
  source: string,
): ProfileNodeData {
  const scope = scopes.get(node.type);
  const declaration = declarations.get(node.type);
  const kind = scope ?? (node.type === "ERROR" ? "error" : "other");
  const useful = !!scope || !!declaration || node.type === "import_statement";
  if (!useful) return { kind, name: null, preferEnclosingCallable: false };
  const name = symbolName(node, source, !!scope || !!declaration);
  let body = node.childForFieldName("body");
  if (node.type === "variable_declarator") {
    const value = node.childForFieldName("value");
    body = value?.childForFieldName("body") ?? value;
  }
  const end = body?.startIndex ?? node.endIndex;
  const signature =
    scope === "file" || node.type === "import_statement"
      ? null
      : boundedText(source, node.startIndex, end, 4096).trimEnd();
  let signatureEnd = end;
  while (signatureEnd > node.startIndex && /\s/u.test(source[signatureEnd - 1]))
    signatureEnd--;
  const decorators = node.namedChildren.filter(
    (child) => child.type === "decorator",
  );
  if (node.parent?.type === "export_statement")
    decorators.push(
      ...node.parent.namedChildren.filter(
        (child) => child.type === "decorator",
      ),
    );
  return {
    kind,
    name,
    preferEnclosingCallable: node.type === "arrow_function",
    metadata: {
      signature,
      signatureRange:
        signature === null
          ? null
          : { start: node.startIndex, end: signatureEnd },
      signatureTruncated: signature !== null && end - node.startIndex > 4096,
      declaration: declaration
        ? { kind: declaration, ...placement(node) }
        : null,
      import: importData(node, source),
      accessor:
        kind === "method"
          ? token(node, "get")
            ? "get"
            : token(node, "set")
              ? "set"
              : null
          : null,
      decorators: decorators.map((value) => text(value, source)),
      jsx: null,
    },
  };
}

export const typescriptProfile: LanguageProfile =
  Object.freeze<LanguageProfile>({
    id: "typescript",
    grammar: "typescript",
    extensions: Object.freeze([".ts", ".mts", ".cts"]),
    project: projectTypeScriptNode,
    classifyScope(node) {
      return node.named &&
        ["function", "method", "class", "interface", "module"].includes(
          node.kind,
        )
        ? (node.kind as Exclude<SemanticScopeKind, "file">)
        : null;
    },
    symbol(node) {
      return { name: node.name, signature: node.metadata?.signature ?? null };
    },
    isTopLevelDeclaration(node) {
      return !!node.metadata?.declaration?.topLevel;
    },
    declarations(tree) {
      return tree.nodes.filter(
        (node) => !!node.metadata?.declaration?.topLevel,
      );
    },
    imports(tree) {
      return tree.nodes.flatMap((node) =>
        node.metadata?.import?.topLevel
          ? [
              {
                nodeId: node.id,
                range: { ...node.range },
                data: structuredClone(node.metadata.import),
              },
            ]
          : [],
      );
    },
  });
