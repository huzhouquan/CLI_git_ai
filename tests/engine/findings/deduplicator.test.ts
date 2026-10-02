import { describe, expect, it } from "vitest";
import { FindingSchema, type Finding } from "../../../src/domain/finding.js";
import {
  deduplicateFindings,
  generateFindingFingerprint,
  normalizeFinding,
} from "../../../src/engine/findings/index.js";
import { context, raw } from "./fixtures.js";

const normal = (patch: Partial<Finding> = {}) =>
  normalizeFinding(raw(patch), context);
const range = (
  startLine: number,
  endLine = startLine,
): Finding["location"] => ({
  path: "src/main.ts",
  side: "target",
  range: { startLine, endLine },
});
const secret = (patch: Partial<Finding> = {}) =>
  normal({
    source: "deterministic",
    ruleId: "secret-rule",
    category: "deterministic",
    title: "Potential hardcoded credential",
    evidence: ["credential pattern: [REDACTED]"],
    confidence: 0.6,
    ...patch,
  });

describe("deduplicateFindings", () => {
  it("uses the common intersection and remains idempotent with a preferred broad finding", () => {
    const values = [
      secret({ confidence: 1, location: range(10, 12) }),
      secret({ location: range(10) }),
      secret({ location: range(12) }),
    ];
    const result = deduplicateFindings(values);
    expect(result).toHaveLength(2);
    expect(result.map((f) => f.location?.range)).toEqual([
      { startLine: 10, endLine: 10 },
      { startLine: 12, endLine: 12 },
    ]);
    expect(deduplicateFindings(result)).toEqual(result);
    expect(deduplicateFindings([...values].reverse())).toEqual(result);
  });
  it("applies custom equivalence to both alias and canonical rule", () => {
    const values = [
      normal({ ruleId: "vendor-return", title: "Vendor description" }),
      normal(),
    ];
    expect(
      deduplicateFindings(values, {
        ruleAliases: { "vendor-return": "logic-return" },
      }),
    ).toHaveLength(1);
  });
  it("rejects ambiguous alias chains and empty identities", () => {
    expect(() =>
      deduplicateFindings([], { ruleAliases: { a: "b", b: "a" } }),
    ).toThrow("Invalid rule alias");
    expect(() => deduplicateFindings([], { ruleAliases: { a: " " } })).toThrow(
      "Invalid rule alias",
    );
  });
  it("merges cross-analyzer aliases, promotes severity, preserves deterministic redaction and confidence", () => {
    const local = secret({ severity: "warning", tags: ["ast"] });
    const llm = normal({
      ruleId: "hardcoded-secret",
      category: "security",
      severity: "critical",
      confidence: 0.99,
      evidence: ["synthetic-unmasked-token"],
      message: "synthetic-unmasked-token",
      remediation: "synthetic-unmasked-token",
      tags: ["semantic"],
    });
    const result = deduplicateFindings([llm, local]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      source: "deterministic",
      category: "deterministic",
      severity: "critical",
      confidence: 0.6,
      evidence: local.evidence,
      message: local.message,
      remediation: local.remediation,
      tags: ["ast", "semantic", "source:deterministic", "source:llm"],
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-unmasked-token");
    expect(result[0].fingerprint).toBe(generateFindingFingerprint(result[0]));
  });
  it("merges exact findings even with conflicting IDs and input fingerprints", () => {
    const result = deduplicateFindings([
      normal(),
      { ...normal(), id: "other", fingerprint: "other" },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(`finding:${result[0].fingerprint}`);
  });
  it("does not trust a matching supplied fingerprint for unrelated defects", () => {
    const result = deduplicateFindings([
      raw(),
      raw({ ruleId: "other", fingerprint: raw().fingerprint }),
    ]);
    expect(result).toHaveLength(2);
  });
  it.each(["info", "warning", "error", "critical"] as const)(
    "preserves highest severity %s",
    (severity) => {
      const result = deduplicateFindings([
        secret({ severity: "info" }),
        secret({ severity }),
      ]);
      expect(result[0].severity).toBe(severity);
    },
  );
  it("merges overlap but not merely adjacent lines", () => {
    expect(
      deduplicateFindings([
        secret({ location: range(10, 11) }),
        secret({ location: range(11, 12) }),
      ]),
    ).toHaveLength(1);
    expect(
      deduplicateFindings([
        secret({ location: range(10) }),
        secret({ location: range(11) }),
      ]),
    ).toHaveLength(2);
  });
  it("does not transitively bridge disjoint defects through a broad LLM finding", () => {
    const result = deduplicateFindings([
      secret({ location: range(10) }),
      secret({ location: range(12) }),
      normal({ ruleId: "hardcoded-secret", location: range(10, 12) }),
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((f) => f.location?.range?.startLine)).toEqual([10, 12]);
  });
  it("keeps distinct rules/titles/evidence apart for unknown rule families", () => {
    expect(
      deduplicateFindings([
        normal(),
        normal({ ruleId: "other" }),
        normal({ title: "another issue" }),
        normal({ evidence: ["another expression"] }),
      ]),
    ).toHaveLength(4);
  });
  it("recognizes console aliases without merging same-line TODO comments", () => {
    const local = normal({
      source: "deterministic",
      ruleId: "debug-rule",
      evidence: ["console debugging call"],
    });
    const todo = normal({
      source: "deterministic",
      ruleId: "debug-rule",
      evidence: ["TODO:"],
    });
    const remote = normal({
      ruleId: "no-console",
      title: "Debug output left behind",
    });
    expect(deduplicateFindings([todo, remote, local])).toHaveLength(2);
  });
  it("supports explicit mappings for new analyzer rule vocabularies", () => {
    const remote = normal({ ruleId: "custom-credential-exposure" });
    expect(deduplicateFindings([secret(), remote])).toHaveLength(2);
    expect(
      deduplicateFindings([secret(), remote], {
        ruleAliases: { "custom-credential-exposure": "secret-rule" },
      }),
    ).toHaveLength(1);
  });
  it("deduplicates base deletions independently, even at target's same line number", () => {
    const base = raw({
      source: "deterministic",
      ruleId: "secret-rule",
      location: {
        path: "src/main.ts",
        side: "base",
        range: { startLine: 10, endLine: 10 },
      },
      reviewUnitId: null,
    });
    // Already anchored by the caller to its own diff; sides are distinct namespaces.
    const result = deduplicateFindings([
      base,
      { ...base, source: "llm" },
      secret(),
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((f) => f.location?.side)).toEqual(["target", "base"]);
  });
  it("keeps file/global/line levels separate and supports empty input", () => {
    const file = normal({
      location: { path: "src/main.ts", side: "target", range: null },
    });
    const global = normalizeFinding(
      raw({ location: null, reviewUnitId: null }),
    );
    const result = deduplicateFindings([file, file, global, global, normal()]);
    expect(result).toHaveLength(3);
    expect(result.map((f) => f.location?.range ?? null)).toEqual([
      { startLine: 10, endLine: 10 },
      null,
      null,
    ]);
    expect(result.at(-1)?.location).toBeNull();
    expect(deduplicateFindings([])).toEqual([]);
  });
  it("sorts path, target-before-base, line, descending severity and fingerprint", () => {
    const input = [
      raw({
        ruleId: "last-path",
        location: {
          path: "z.ts",
          side: "target",
          range: { startLine: 1, endLine: 1 },
        },
      }),
      raw({
        ruleId: "base-first-line",
        location: {
          path: "src/main.ts",
          side: "base",
          range: { startLine: 1, endLine: 1 },
        },
      }),
      raw({ ruleId: "later-line", severity: "critical", location: range(11) }),
      raw({ ruleId: "info", severity: "info" }),
      raw({ ruleId: "critical", severity: "critical" }),
      raw({ ruleId: "warning-b", severity: "warning" }),
      raw({ ruleId: "warning-a", severity: "warning" }),
    ];
    const output = deduplicateFindings(input);
    expect(output.slice(0, 4).map((f) => f.severity)).toEqual([
      "critical",
      "warning",
      "warning",
      "info",
    ]);
    expect(output[1].fingerprint < output[2].fingerprint).toBe(true);
    expect(output.slice(4).map((f) => f.ruleId)).toEqual([
      "later-line",
      "base-first-line",
      "last-path",
    ]);
  });
  it("breaks identical-identity ties by complete canonical content", () => {
    const a = normal({ message: "A", remediation: "B", tags: ["one"] });
    const b = normal({ message: "Z", remediation: "C", tags: ["two"] });
    expect(deduplicateFindings([a, b])).toEqual(deduplicateFindings([b, a]));
  });
  it("is immutable, schema compliant, policy-free and idempotent across 120 permutations", () => {
    const values = [
      secret(),
      normal({ ruleId: "hardcoded-secret", severity: "critical" }),
      secret({ location: range(11) }),
      normal(),
      normal({ severity: "error" }),
    ];
    const before = JSON.stringify(values);
    const expected = deduplicateFindings(values);
    function permutations(items: Finding[]): Finding[][] {
      if (!items.length) return [[]];
      return items.flatMap((item, i) =>
        permutations(items.filter((_, j) => i !== j)).map((rest) => [
          item,
          ...rest,
        ]),
      );
    }
    const all = permutations(values);
    expect(all).toHaveLength(120);
    for (const permutation of all)
      expect(deduplicateFindings(permutation)).toEqual(expected);
    expect(deduplicateFindings(expected)).toEqual(expected);
    expect(JSON.stringify(values)).toBe(before);
    for (const finding of expected) {
      expect(FindingSchema.safeParse(finding).success).toBe(true);
      expect(finding).not.toHaveProperty("shouldBlock");
    }
  });
  it("rejects injected policy fields instead of propagating them", () => {
    expect(() =>
      deduplicateFindings([{ ...normal(), shouldBlock: true } as Finding]),
    ).toThrow(/invalid-finding/);
  });
});
