import type { FileChange } from "../../domain/file-change.js";
import type { Finding } from "../../domain/finding.js";
import type { ReviewUnit } from "../../domain/review-unit.js";

// Pair unique structural matches first. For remaining findings, compare only
// inside a contiguous replacement and never reuse an exemption.
export async function classifyRisks(
  findings: Finding[],
  changes: FileChange[],
  units: ReviewUnit[],
): Promise<Finding[]> {
  const output: Finding[] = [];
  // Lazily load TypeScript only when two-sided structural matching is possible.
  if (
    findings.some((f) => f.location?.side === "base") &&
    findings.some((f) => f.location?.side === "target")
  ) {
    const { structuralPairs } = await import("./structural.js");
    const paired = structuralPairs(findings, changes);
    output.push(...paired.matches);
    findings = paired.unmatched;
  }
  const index = new Map(units.map((u) => [u.id, u]));
  const anchors = new Map<string, { run: number }>();
  let run = 0;
  for (const change of changes)
    for (const hunk of change.hunks) {
      run++;
      for (const line of hunk.lines) {
        if (line.kind === "context") {
          run++;
          continue;
        }
        const item = { run };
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
        risk = "modified";
      }
      output.push({ ...f, risk });
    }
  }
  return output;
}
