import type { FileChange } from "../../domain/file-change.js";
import type { Finding } from "../../domain/finding.js";
import type { ReviewUnit } from "../../domain/review-unit.js";

// Pair only inside a contiguous replacement. A second occurrence must never
// borrow the exemption of a different call, even in the same function.
export function classifyRisks(
  findings: Finding[],
  changes: FileChange[],
  units: ReviewUnit[],
): Finding[] {
  const index = new Map(units.map((u) => [u.id, u]));
  const anchors = new Map<string, { run: number; text: string }>();
  const lengths = new Map<number, number>();
  let run = 0;
  for (const change of changes)
    for (const hunk of change.hunks) {
      run++;
      for (const line of hunk.lines) {
        if (line.kind === "context") {
          run++;
          continue;
        }
        const item = { run, text: line.content };
        lengths.set(run, (lengths.get(run) ?? 0) + 1);
        anchors.set(
          JSON.stringify([
            change.id,
            line.kind === "addition" ? "target" : "base",
            line.targetLine ?? line.baseLine,
          ]),
          item,
        );
      }
    }
  const pairs = new Map<string, Finding[]>();
  const evidence = (f: Finding) => {
    const u = index.get(f.reviewUnitId ?? "");
    const n = f.location?.range?.startLine;
    return anchors.get(JSON.stringify([u?.fileChangeId, u?.primarySide, n]));
  };
  for (const f of findings) {
    const key = JSON.stringify([evidence(f)?.run, f.ruleId]);
    const group = pairs.get(key) ?? [];
    group.push(f);
    pairs.set(key, group);
  }
  const output: Finding[] = [];
  for (const group of pairs.values()) {
    const base = group.filter((f) => f.location?.side === "base");
    const target = group.filter((f) => f.location?.side === "target");
    if (!target.length) {
      for (const f of base) output.push({ ...f, risk: "resolved" });
      continue;
    }
    for (const f of target) {
      let risk: Finding["risk"] = base.length ? "uncertain" : "introduced";
      if (base.length === 1 && target.length === 1) {
        const old = base[0];
        const before = evidence(old),
          after = evidence(f);
        const unit = index.get(f.reviewUnitId ?? "");
        const previous = index.get(old.reviewUnitId ?? "");
        const line = f.location?.range?.startLine;
        const comment = unit?.syntax?.find(
          (n) => n.kind === "comment" && n.range.startLine === line,
        );
        // Only a trailing AST line comment after a complete single-line call.
        const suffix = comment && after?.text.slice(comment.startColumn - 1);
        const unchanged =
          before &&
          after &&
          lengths.get(after.run) === 2 &&
          unit?.scopeName === previous?.scopeName &&
          previous?.syntax &&
          f.ruleId === "dangerous-api-rule" &&
          suffix?.startsWith("//") &&
          comment &&
          before.text.trimEnd().endsWith(";") &&
          before.text.trimEnd() ===
            after.text.slice(0, comment.startColumn - 1).trimEnd() &&
          unit?.syntax?.some(
            (n) =>
              (n.kind === "call" || n.kind === "construct") &&
              n.range.startLine === line &&
              n.range.endLine === line,
          );
        risk = unchanged ? "existing" : "modified";
      }
      output.push({ ...f, risk });
    }
  }
  return output;
}
