import "../emscripten.js";
import type { Node } from "web-tree-sitter";
import type {
  SemanticScopeKind,
  SyntaxNodeView,
  SyntaxTreeView,
} from "../../../../engine/context/syntax-node-view.js";
import type { SyntaxLanguage } from "../wasm-assets.js";
import { typescriptProfile } from "./typescript-profile.js";
import { tsxProfile } from "./tsx-profile.js";

export type ProfileNodeData = Pick<
  SyntaxNodeView,
  "kind" | "name" | "preferEnclosingCallable" | "metadata"
>;
export interface LanguageProfile {
  readonly id: SyntaxLanguage;
  readonly grammar: SyntaxLanguage;
  readonly extensions: readonly string[];
  /** Adapter-only native access. Return values must contain copied data only. */
  project(node: Node, source: string): ProfileNodeData;
  classifyScope(
    node: SyntaxNodeView,
  ): Exclude<SemanticScopeKind, "file"> | null;
  symbol(node: SyntaxNodeView): {
    name: string | null;
    signature: string | null;
  };
  isTopLevelDeclaration(node: SyntaxNodeView): boolean;
  declarations(tree: SyntaxTreeView): SyntaxNodeView[];
  imports(tree: SyntaxTreeView): {
    nodeId: number;
    range: SyntaxNodeView["range"];
    data: NonNullable<NonNullable<SyntaxNodeView["metadata"]>["import"]>;
  }[];
}

const profiles: Readonly<Record<SyntaxLanguage, LanguageProfile>> =
  Object.freeze({ typescript: typescriptProfile, tsx: tsxProfile });

export function getLanguageProfile(language: SyntaxLanguage): LanguageProfile {
  if (!Object.hasOwn(profiles, language))
    throw new TypeError(`Unsupported syntax language: ${language}`);
  return profiles[language];
}

/** Filename routing only. Both OS separator styles are supported; no cwd or IO. */
export function languageProfileForPath(path: string): LanguageProfile | null {
  const name = path.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  return (
    Object.values(profiles).find((profile) =>
      profile.extensions.includes(extension),
    ) ?? null
  );
}

export function selectLanguageProfile(options: {
  path?: string;
  language?: SyntaxLanguage;
}): LanguageProfile {
  const routed =
    options.path === undefined ? null : languageProfileForPath(options.path);
  if (options.path !== undefined && !routed)
    throw new TypeError(`Unsupported syntax file extension: ${options.path}`);
  if (routed && options.language && routed.grammar !== options.language)
    throw new TypeError("File extension and requested grammar disagree");
  return routed ?? getLanguageProfile(options.language ?? "typescript");
}
