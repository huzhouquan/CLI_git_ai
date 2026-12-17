import type { ReviewUnit } from "../../domain/review-unit.js";
import { posix } from "node:path";
import ts from "typescript";
import type { FileChange } from "../../domain/file-change.js";

type Impact = {
  path: string;
  line: number;
  provider: string;
  name: string;
  received: number;
  required: number;
  signature: string;
};
function parse(path: string, text: string) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}
function exportsOf(source: ts.SourceFile) {
  const info = new Map<string, ts.FunctionDeclaration>();
  const ambiguous = new Set<string>();
  for (const node of source.statements) {
    if (
      !ts.isFunctionDeclaration(node) ||
      !node.name ||
      !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    const name = node.name.text;
    if (
      info.has(name) ||
      !node.body ||
      node.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ||
      node.parameters.some(
        (p) =>
          p.dotDotDotToken ||
          p.initializer ||
          p.questionToken ||
          p.name.getText() === "this",
      )
    )
      ambiguous.add(name);
    info.set(name, node);
  }
  for (const name of ambiguous) info.delete(name);
  return info;
}

// This is a closed virtual filesystem. Neither tsconfig nor dependencies from
// the worktree can affect binding, and no code from the reviewed commit runs.
export function impactOf(
  changes: FileChange[],
  additional: ReadonlyMap<string, string> = new Map(),
): Impact[] {
  const sources = new Map<string, ts.SourceFile>();
  const changed = new Map<
    string,
    Map<string, { old: number; required: number; signature: string }>
  >();
  for (const c of changes) {
    const path = c.targetPath;
    if (!path || !c.target || !/\.[cm]?tsx?$/.test(path)) continue;
    const source = parse(path, c.target.content);
    sources.set(path, source);
    if (!c.base || c.basePath !== path) continue;
    const prior = exportsOf(parse(path, c.base.content));
    for (const [name, fn] of exportsOf(source)) {
      const old = prior.get(name)?.parameters.length;
      if (old === undefined || old >= fn.parameters.length) continue;
      if (!changed.has(path)) changed.set(path, new Map());
      changed.get(path)?.set(name, {
        old,
        required: fn.parameters.length,
        signature: source.text.slice(fn.getStart(), fn.body?.getStart()).trim(),
      });
    }
  }
  if (!changed.size) return [];
  for (const [p, text] of additional)
    if (!sources.has(p)) sources.set(p, parse(p, text));
  const program = ts.createProgram(
    [...sources.keys()],
    {
      noLib: true,
      module: ts.ModuleKind.ESNext,
      types: [],
      target: ts.ScriptTarget.Latest,
      jsx: ts.JsxEmit.Preserve,
    },
    {
      resolveModuleNames: (specs, from) =>
        specs.map((spec) => {
          if (!/^\.\.?\//.test(spec)) return undefined;
          const name = posix.join(posix.dirname(from), spec);
          const stem = name.replace(/\.[cm]?[jt]sx?$/, "");
          const paths = [
            name,
            ...[
              ".ts",
              ".tsx",
              ".mts",
              ".cts",
              "/index.ts",
              "/index.tsx",
              "/index.mts",
              "/index.cts",
            ].map((s) => `${stem}${s}`),
          ];
          const resolvedFileName = paths.find((p) => sources.has(p));
          return resolvedFileName ? { resolvedFileName } : undefined;
        }),
      getSourceFile: (p) => sources.get(p),
      fileExists: (p) => sources.has(p),
      readFile: (p) => sources.get(p)?.text,
      getDefaultLibFileName: () => "",
      writeFile: () => {},
      getCurrentDirectory: () => "",
      getCanonicalFileName: (p) => p,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  );
  const checker = program.getTypeChecker();
  const output: Impact[] = [];
  for (const [path, source] of sources) {
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        (ts.isIdentifier(node.expression) ||
          ts.isPropertyAccessExpression(node.expression)) &&
        !node.arguments.some(ts.isSpreadElement)
      ) {
        const sym = checker.getSymbolAtLocation(node.expression);
        const resolved =
          sym &&
          (sym.flags & ts.SymbolFlags.Alias
            ? checker.getAliasedSymbol(sym)
            : sym);
        const decl = resolved?.valueDeclaration;
        const provider = decl?.getSourceFile().fileName;
        const name = resolved?.getName();
        const details =
          provider &&
          name &&
          path !== provider &&
          decl &&
          ts.isFunctionDeclaration(decl)
            ? changed.get(provider)?.get(name)
            : undefined;
        const entry =
          details && provider && name
            ? { provider, name, ...details }
            : undefined;
        if (
          entry &&
          node.arguments.length >= entry.old &&
          node.arguments.length < entry.required
        ) {
          const { old: _old, ...detail } = entry;
          output.push({
            path,
            ...detail,
            received: node.arguments.length,
            line:
              source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return output;
}
export function attachSignatures(units: ReviewUnit[], impacts: Impact[]) {
  for (const u of units) {
    if (u.primarySide !== "target") continue;
    for (const item of impacts) {
      if (
        u.path !== item.path ||
        !u.changedRanges.some(
          (r) => item.line >= r.startLine && item.line <= r.endLine,
        )
      )
        continue;
      if (
        u.context.some(
          (b) => b.path === item.provider && b.content === item.signature,
        )
      )
        continue;
      u.context.push({
        source: "declaration",
        range: null,
        path: item.provider,
        side: "target",
        content: item.signature,
      });
      u.estimatedByteLength += Buffer.byteLength(item.signature);
      if (u.budget)
        u.budget.estimatedTokens += Math.ceil(item.signature.length / 4);
    }
  }
}
