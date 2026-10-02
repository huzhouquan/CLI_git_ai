import type { LineRange } from "../../domain/line-range.js";
import type { Utf16Range } from "./source-index.js";

export type SemanticScopeKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "module"
  | "file";
export type SyntaxFallbackReason =
  | "no-tree"
  | "invalid-tree"
  | "no-scope"
  | "syntax-error"
  | "scope-too-large"
  | "projection-limit";

/** Plain data only. Links are array IDs, not references or native handles. */
export interface SyntaxNodeView {
  id: number;
  kind: SemanticScopeKind | "other" | "error";
  named: boolean;
  range: LineRange;
  utf16Range: Utf16Range;
  name: string | null;
  children: number[];
  parent: number | null;
  hasError: boolean;
  missing: boolean;
  /** Anonymous callback scopes may need the surrounding callable's signature. */
  preferEnclosingCallable: boolean;
  metadata?: SyntaxNodeMetadata;
  ruleSyntax?: {
    kind: "call" | "construct" | "debugger" | "comment" | "string";
    callee: string | null;
  };
}

/** Language-neutral facts copied while the native tree is alive. */
export interface SyntaxNodeMetadata {
  signature: string | null;
  /** Exact source header before body, even when display signature is shortened. */
  signatureRange?: Utf16Range | null;
  signatureTruncated: boolean;
  declaration: {
    kind:
      | "function"
      | "class"
      | "interface"
      | "type"
      | "variable"
      | "enum"
      | "module";
    topLevel: boolean;
    exported: boolean;
  } | null;
  import: {
    /** Original spelling inside quotes; escapes are preserved, never evaluated. */
    moduleText: string;
    typeOnly: boolean;
    topLevel: boolean;
    bindings: {
      kind: "default" | "named" | "namespace" | "require";
      imported: string;
      local: string;
      typeOnly: boolean;
    }[];
  } | null;
  accessor: "get" | "set" | null;
  decorators: string[];
  jsx: {
    kind: "element" | "self-closing" | "fragment" | "attribute";
    name: string | null;
  } | null;
}

export interface SyntaxTreeView {
  ruleSyntaxVersion?: 1;
  root: number | null;
  nodes: SyntaxNodeView[];
  unavailableReason: "projection-limit" | null;
}
