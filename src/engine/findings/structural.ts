import { createHash } from "node:crypto";
import ts from "typescript";
import type { Finding } from "../../domain/finding.js";
import type { FileChange } from "../../domain/file-change.js";

// Hash a whole top-level named function (or a single-statement module).
// Tree boundaries preserve ASI-sensitive structure. Ignore trivia, never literal data.
function signature(node: ts.Node, source: ts.SourceFile) {
  const hash = createHash("sha256");
  const stack: (ts.Node | null)[] = [node];
  while (stack.length) {
    const current = stack.pop();
    if (!current) {
      hash.update("]");
      continue;
    }
    const children = current.getChildren(source);
    hash.update(
      JSON.stringify([
        current.kind,
        children.length ? null : current.getText(source),
      ]),
    );
    stack.push(null);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return hash.digest("hex");
}

export function structuralPairs(findings: Finding[], changes: FileChange[]) {
  const groups = new Map<string, Finding[]>();
  const buckets = new Map<string, Finding[]>();
  for (const f of findings) {
    if (
      !f.location?.range ||
      !f.tags.includes("ast") ||
      f.ruleId !== "dangerous-api-rule"
    )
      continue;
    const k = JSON.stringify([f.location.path, f.location.side]);
    const bucket = buckets.get(k) ?? [];
    bucket.push(f);
    buckets.set(k, bucket);
  }
  for (const file of changes)
    for (const side of ["base", "target"] as const) {
      const path = file[`${side}Path`];
      const text = file[side]?.content;
      const pending = buckets.get(JSON.stringify([path, side]));
      if (!path || !text || !pending || text.length > 1024 * 1024) continue;
      const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
      );
      const cache = new Map<ts.Node, string>();
      for (const f of pending) {
        const line = f.location?.range?.startLine;
        if (!line) continue;
        const owners = source.statements.filter(
          (n) =>
            source.getLineAndCharacterOfPosition(n.getStart(source)).line <
              line &&
            source.getLineAndCharacterOfPosition(n.getEnd()).line + 1 >= line,
        );
        if (owners.length !== 1) continue;
        const owner = owners[0];
        const named = ts.isFunctionDeclaration(owner) && !!owner.name;
        if (!named && source.statements.length !== 1) continue;
        const fingerprint = cache.get(owner) ?? signature(owner, source);
        cache.set(owner, fingerprint);
        const key = JSON.stringify([f.ruleId, fingerprint]);
        const bucket = groups.get(key) ?? [];
        bucket.push(f);
        groups.set(key, bucket);
      }
    }
  const consumed = new Set<Finding>();
  const matches: Finding[] = [];
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const left = group.find((f) => f.location?.side === "base");
    const right = group.find((f) => f.location?.side === "target");
    if (!left || !right) continue;
    const samePath = left.location?.path === right.location?.path;
    const moved =
      !samePath ||
      left.location?.range?.startLine !== right.location?.range?.startLine;
    // Different modules can bind the same identifier differently. Preserve the block.
    matches.push({
      ...right,
      risk: samePath ? "existing" : "uncertain",
      tags: [...right.tags, moved ? "structural-move" : "structural-match"],
    });
    consumed.add(left);
    consumed.add(right);
  }
  return { matches, unmatched: findings.filter((f) => !consumed.has(f)) };
}
