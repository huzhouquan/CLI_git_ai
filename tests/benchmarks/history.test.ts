import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { score } from "../../benchmarks/history/metrics.js";

it("keeps missing denominators distinct from measured zeros", () => {
  expect(score([], "incremental")).toMatchObject({
    precision: null,
    recall: null,
    fpr: null,
    fnr: null,
  });
  expect(
    score(
      [
        {
          expected: "block",
          baseline: "pass",
          targetOnly: "pass",
          incremental: "pass",
        },
      ],
      "incremental",
    ),
  ).toEqual({
    tp: 0,
    fp: 0,
    tn: 0,
    fn: 1,
    precision: null,
    recall: 0,
    fpr: null,
    fnr: 1,
  });
});
it("counts both directions of classification errors", () => {
  const rows = (["block", "pass"] as const).flatMap((expected) =>
    (["block", "pass"] as const).map((incremental) => ({
      expected,
      baseline: expected,
      targetOnly: expected,
      incremental,
    })),
  );
  expect(score(rows, "incremental")).toEqual({
    tp: 1,
    fp: 1,
    tn: 1,
    fn: 1,
    precision: 0.5,
    recall: 0.5,
    fpr: 0.5,
    fnr: 0.5,
  });
});
it("matches the pinned commits and labels and recomputes the published scores", () => {
  const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
  const manifest = read("benchmarks/history/manifest.json");
  const result = read("benchmarks/results/history-v13.json");
  expect(manifest).toHaveLength(12);
  expect(new Set(manifest.map((m: { head: string }) => m.head)).size).toBe(12);
  expect(result.providerUsage).toBeNull();
  for (const [i, row] of manifest.entries()) {
    expect(result.real.rows[i]).toMatchObject({
      id: row.head,
      expected: row.expected,
    });
    for (const side of ["parent", "head"]) {
      expect(row[side]).toMatch(/^[a-f0-9]{40}$/);
      expect(row[`${side}Digest`]).toMatch(/^[a-f0-9]{64}$/);
    }
  }
  expect(result.real.rows).toHaveLength(manifest.length);
  expect(result.synthetic.rows).toHaveLength(7);
  for (const group of [result.real, result.synthetic]) {
    for (const row of group.rows)
      expect(row.exit).toBe(row.incremental === "pass" ? 0 : 1);
    for (const key of ["incremental", "targetOnly", "baseline"] as const)
      expect(group[key]).toEqual(score(group.rows, key));
  }
});
