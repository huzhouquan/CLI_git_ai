import { createHash } from "node:crypto";
import { type Finding, FindingSchema } from "../../../domain/finding.js";
import type { ReviewUnit } from "../../../domain/review-unit.js";
import type { Scan } from "./scanner.js";

export interface Hit {
  ruleId: string;
  start: number;
  end: number;
  title: string;
  evidence: string;
  severity: Finding["severity"];
}
export type Rule = (scan: Scan) => Hit[];

export function finding(
  unit: ReviewUnit,
  scan: Scan,
  hit: Hit,
): Finding | null {
  const start = scan.line(hit.start);
  const end = scan.line(Math.max(hit.start, hit.end - 1));
  const changed = unit.changedRanges.find(
    (range) => range.startLine <= end && range.endLine >= start,
  );
  if (!changed) return null;
  const line = Math.max(start, changed.startLine);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        unit.path,
        unit.primarySide,
        hit.ruleId,
        line,
        hit.start,
        hit.evidence,
      ]),
    )
    .digest("hex");
  return FindingSchema.parse({
    id: `deterministic:${fingerprint}`,
    fingerprint,
    source: "deterministic",
    ruleId: hit.ruleId,
    category: "deterministic",
    severity: hit.severity,
    confidence: scan.confidence,
    title: hit.title,
    message: hit.title,
    evidence: [hit.evidence],
    remediation: null,
    location: {
      path: unit.path,
      side: unit.primarySide,
      range: { startLine: line, endLine: line },
    },
    reviewUnitId: unit.id,
    tags: [scan.confidence === 0.6 ? "lexical-fallback" : "ast"],
  });
}
