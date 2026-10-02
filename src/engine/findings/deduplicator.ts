import type { Finding } from "../../domain/finding.js";
import {
  canonicalizeFinding,
  compareText,
  normalizeText,
} from "./normalizer.js";

export interface FindingDeduplicationOptions {
  /** Explicit semantic equivalences, not fuzzy guesses from prose. Values are canonical rule IDs. */
  ruleAliases?: Readonly<Record<string, string>>;
}

const aliases: Readonly<Record<string, string>> = Object.freeze({
  "hardcoded-secret": "secret-rule",
  "exposed-secret": "secret-rule",
  "api-key-leak": "secret-rule",
  "console-log": "console-call",
  "no-console": "console-call",
  "no-debugger": "debugger-statement",
  "no-eval": "dangerous-api-rule",
  "dynamic-code-execution": "dangerous-api-rule",
});
const severity = { critical: 3, error: 2, warning: 1, info: 0 } as const;
const side = { target: 0, base: 1 } as const;

/** Locale-independent code-unit ordering; absent anchors sort after concrete anchors. */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    Number(a.location === null) - Number(b.location === null) ||
    compareText(a.location?.path ?? "", b.location?.path ?? "") ||
    (a.location ? side[a.location.side] : 2) -
      (b.location ? side[b.location.side] : 2) ||
    (a.location?.range?.startLine ?? Infinity) -
      (b.location?.range?.startLine ?? Infinity) ||
    severity[b.severity] - severity[a.severity] ||
    compareText(a.fingerprint, b.fingerprint)
  );
}

function preference(a: Finding, b: Finding): number {
  return (
    Number(b.source === "deterministic") -
      Number(a.source === "deterministic") ||
    b.confidence - a.confidence ||
    severity[b.severity] - severity[a.severity] ||
    compareText(a.fingerprint, b.fingerprint) ||
    compareText(JSON.stringify(a), JSON.stringify(b))
  );
}

function defectKey(
  finding: Finding,
  options: FindingDeduplicationOptions,
): string {
  const override =
    options.ruleAliases && Object.hasOwn(options.ruleAliases, finding.ruleId)
      ? options.ruleAliases[finding.ruleId]
      : undefined;
  let rule =
    override ??
    (Object.hasOwn(aliases, finding.ruleId)
      ? aliases[finding.ruleId]
      : finding.ruleId);
  // 4.1 debug-rule contains several distinct defects; do not collapse TODO into console.
  if (rule === "debug-rule") {
    const evidence = finding.evidence.join(" ");
    if (/^console debugging call$/.test(evidence)) rule = "console-call";
    else if (evidence === "debugger") rule = "debugger-statement";
    else if (/^(TODO|FIXME|HACK):$/.test(evidence))
      rule = `comment:${evidence}`;
    else return JSON.stringify([rule, finding.title, finding.evidence]);
  }
  if (
    override ||
    Object.values(options.ruleAliases ?? {}).includes(rule) ||
    [
      "secret-rule",
      "console-call",
      "debugger-statement",
      "dangerous-api-rule",
    ].includes(rule) ||
    rule.startsWith("comment:")
  )
    return JSON.stringify([rule]);
  // Unknown rules require matching rule, title and evidence. Never merge by category alone.
  return JSON.stringify([rule, finding.title, finding.evidence]);
}

interface Group {
  winner: Finding;
  start: number | null;
  end: number | null;
  members: Finding[];
}

/** Accepts normalized/anchored Findings; no anchor inference and no Gate decisions. */
export function deduplicateFindings(
  findings: readonly Finding[],
  options: FindingDeduplicationOptions = {},
): Finding[] {
  if (
    options.ruleAliases &&
    Object.entries(options.ruleAliases).some(
      ([key, value]) =>
        !normalizeText(key) ||
        key !== normalizeText(key) ||
        !normalizeText(value) ||
        value !== normalizeText(value) ||
        (Object.hasOwn(options.ruleAliases ?? {}, value) &&
          options.ruleAliases?.[value] !== value),
    )
  )
    throw new TypeError("Invalid rule alias");
  const ordered = findings
    .map((value) => canonicalizeFinding(value))
    .sort(preference);
  const buckets = new Map<string, Group[]>();
  for (const finding of ordered) {
    const location = finding.location;
    const key = JSON.stringify([
      location?.path ?? null,
      location?.side ?? null,
      location === null ? "global" : location.range === null ? "file" : "line",
      defectKey(finding, options),
    ]);
    const groups = buckets.get(key) ?? [];
    const range = location?.range;
    // Require a common intersection, not transitive overlap through a broad report.
    const group = groups.find(
      (candidate) =>
        !range ||
        (candidate.start !== null &&
          candidate.end !== null &&
          range.startLine <= candidate.end &&
          range.endLine >= candidate.start),
    );
    if (group) {
      group.members.push(finding);
      if (range) {
        group.start = Math.max(group.start ?? range.startLine, range.startLine);
        group.end = Math.min(group.end ?? range.endLine, range.endLine);
      }
    } else {
      groups.push({
        winner: finding,
        start: range?.startLine ?? null,
        end: range?.endLine ?? null,
        members: [finding],
      });
      buckets.set(key, groups);
    }
  }
  return [...buckets.values()]
    .flatMap((groups) =>
      groups.map((group) => {
        const winner = group.winner;
        const highest = group.members.reduce(
          (best, item) =>
            severity[item.severity] > severity[best] ? item.severity : best,
          winner.severity,
        );
        // Do not union LLM evidence/message into deterministic findings: it can reintroduce secrets.
        return canonicalizeFinding({
          ...winner,
          severity: highest,
          location:
            winner.location && group.start !== null && group.end !== null
              ? {
                  ...winner.location,
                  range: { startLine: group.start, endLine: group.end },
                }
              : winner.location,
          tags: [
            ...new Set(
              group.members.flatMap((item) => [
                ...item.tags,
                `source:${item.source}`,
              ]),
            ),
          ].sort(compareText),
        });
      }),
    )
    .sort(compareFindings);
}
