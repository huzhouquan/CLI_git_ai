import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { matchFindings } from "../../benchmarks/matcher.js";
import {
  accounting,
  evaluateBaseline,
  latency,
  quality,
} from "../../benchmarks/metrics.js";
import {
  executeOffline,
  loadFixture,
  missingUsage,
  runBenchmark,
} from "../../benchmarks/runner.js";
import {
  type Attempt,
  BenchmarkResultSchema,
  DatasetSchema,
  type Execution,
  type GroundTruthLabel,
} from "../../benchmarks/types.js";
import { finding } from "../adapters/output/fixtures.js";

const fixture = await loadFixture("tests/benchmarks/fixtures/smoke");
const label = (line = 2, id = "label"): GroundTruthLabel => ({
  id,
  version: "1.0.0",
  ruleId: "debug-rule",
  category: "deterministic",
  path: "src/中文 100%.ts",
  side: "target",
  range: { startLine: line, endLine: line },
});
const prediction = (line = 2) =>
  finding({
    location: {
      path: label().path,
      side: "target",
      range: { startLine: line, endLine: line },
    },
  });
const zero = [
  {
    kind: "initial" as const,
    usage: {
      source: "not-applicable" as const,
      input: 0,
      output: 0,
      cacheRead: 0,
    },
  },
];
const success: Execution = {
  status: "success",
  reason: null,
  findings: [],
  analyzedChangedLines: 1,
  attempts: zero,
};

describe("quality, latency and matching contracts", () => {
  it("computes TP=3 FP=1 FN=2 exactly", () => {
    expect(quality(3, 1, 2)).toMatchObject({
      precision: { value: 0.75 },
      recall: { value: 0.6 },
      falseDiscoveryRate: { value: 0.25 },
    });
    expect(quality(3, 1, 2)).not.toHaveProperty("falsePositiveRate");
  });
  it("uses nearest-rank P95 = 19 for 1..20 and retains slow failures", () => {
    expect(
      latency(Array.from({ length: 20 }, (_, i) => i + 1)).p95Ms.value,
    ).toBe(19);
    expect(latency([1, 2, 30000]).p95Ms.value).toBe(30000);
  });
  it("returns explained null for undefined denominators", () => {
    expect(quality(0, 0, 0).precision).toEqual({
      value: null,
      reason: "no-predictions",
    });
    expect(quality(0, 1, 0).recall).toEqual({
      value: null,
      reason: "no-positive-labels",
    });
    expect(latency([]).p95Ms).toEqual({ value: null, reason: "no-samples" });
    expect(() => quality(-1, 0, 0)).toThrow();
    expect(() => latency([Number.NaN])).toThrow();
  });
  it("counts repeated identical predictions as FP, never additional TP", () => {
    expect(
      matchFindings([prediction(), prediction(), prediction()], [label()]),
    ).toMatchObject({ tp: 1, fp: 2, fn: 0 });
  });
  it.each([
    [0, 1, 0],
    [1, 1, 1],
    [2, 4, 1],
    [2, 5, 0],
  ])("tolerance %i line %i => TP %i", (tolerance, line, tp) => {
    expect(matchFindings([prediction(line)], [label()], tolerance).tp).toBe(tp);
  });
  it("checks both endpoints, side, path, rule and category", () => {
    const mismatches = [
      finding({ location: null }),
      finding({ ruleId: "other" }),
      finding({ category: "security" }),
      finding({
        location: { side: "target", path: "other.ts", range: label().range },
      }),
      finding({
        location: { path: label().path, side: "base", range: label().range },
      }),
      finding({
        location: {
          path: label().path,
          side: "target",
          range: { startLine: 2, endLine: 10 },
        },
      }),
    ];
    for (const item of mismatches)
      expect(matchFindings([item], [label()], 2).tp).toBe(0);
  });
  it("maximizes one-to-one matches and stays invariant under shuffled inputs", () => {
    const labels = [label(1, "a"), label(3, "b")];
    const items = [prediction(2), prediction(1)];
    expect(matchFindings(items, labels, 1)).toMatchObject({
      tp: 2,
      fp: 0,
      fn: 0,
    });
    expect(matchFindings(items.reverse(), labels.reverse(), 1)).toMatchObject({
      tp: 2,
      fp: 0,
      fn: 0,
    });
  });
  it("rejects missing annotations, duplicate labels and invalid paths", () => {
    const invalid = structuredClone(fixture.dataset);
    const raw = invalid as unknown as { cases: Record<string, unknown>[] };
    delete raw.cases[0].labels;
    expect(() => DatasetSchema.parse(invalid)).toThrow();
    expect(() =>
      DatasetSchema.parse({
        ...fixture.dataset,
        cases: [{ ...fixture.dataset.cases[0], path: "../outside.ts" }],
      }),
    ).toThrow();
    expect(() => matchFindings([], [label(), label()])).toThrow();
    const item = fixture.dataset.cases[0];
    expect(() =>
      DatasetSchema.parse({
        ...fixture.dataset,
        cases: [
          {
            ...item,
            labels: [
              item.labels[0],
              { ...item.labels[0], id: "duplicate-anchor" },
            ],
          },
        ],
      }),
    ).toThrow();
  });
});

describe("usage and versioned cost accounting", () => {
  const price = {
    ...fixture.price,
    source: "Synthetic arithmetic test prices, not a provider quote",
    perMillion: { input: 2, output: 8, cacheRead: 0.5 },
  };
  const attempts: Attempt[] = [
    {
      kind: "initial",
      usage: { source: "provider", input: 1000, output: 100, cacheRead: 500 },
    },
    {
      kind: "retry",
      usage: { source: "provider", input: 200, output: 50, cacheRead: 100 },
    },
  ];
  it("counts disjoint cache/input/output and retry costs exactly once", () => {
    const cost = accounting(attempts, price, 100);
    expect(cost).toMatchObject({
      input: 1200,
      output: 150,
      cacheRead: 600,
      total: 1950,
      retryTokens: 350,
      estimated: false,
    });
    expect(cost.cost).toBeCloseTo(0.0039, 12);
    expect(cost.retryCost).toBeCloseTo(0.00085, 12);
    expect(cost.costPerThousandChangedLines.value).toBeCloseTo(0.039, 12);
  });
  it("never fills missing usage with zero, even at free rates", () => {
    const cost = accounting([...attempts, ...missingUsage], fixture.price, 100);
    expect(cost.total).toBeNull();
    expect(cost.cost).toBeNull();
    expect(cost.missingReason).toBe("missing-usage");
    expect(accounting([], fixture.price, 0).cost).toBeNull();
  });
  it("marks estimates and preserves partial known counters", () => {
    const cost = accounting(
      [
        {
          kind: "retry",
          usage: { source: "estimated", input: 10, output: null, cacheRead: 0 },
        },
      ],
      price,
      0,
    );
    expect(cost).toMatchObject({
      input: 10,
      output: null,
      estimated: true,
      cost: null,
      retryTokens: null,
    });
    expect(
      accounting(zero, fixture.price, 0).costPerThousandChangedLines,
    ).toEqual({ value: null, reason: "no-changed-lines" });
  });
  it("uses inclusive baseline bounds and fails unknown quality", () => {
    const b = fixture.baseline;
    const values = {
      precision: b.minPrecision,
      recall: b.minRecall,
      coverage: b.minCoverage,
      failureRate: b.maxFailureRate,
      p95Ms: b.maxP95Ms,
    };
    expect(evaluateBaseline(b, values).passed).toBe(true);
    expect(
      evaluateBaseline(b, { ...values, p95Ms: b.maxP95Ms + 1 }).violations,
    ).toEqual(["p95Ms"]);
    expect(evaluateBaseline(b, { ...values, precision: null }).passed).toBe(
      false,
    );
    expect(
      evaluateBaseline(b, { ...values, recall: b.minRecall - 0.001 }).passed,
    ).toBe(false);
  });
});

describe("runner and offline safety", () => {
  it("includes failed, timeout and truncated samples and separates warmups", async () => {
    const data = {
      ...fixture.dataset,
      cases: fixture.dataset.cases.slice(0, 4),
    };
    let n = 0;
    const statuses = ["success", "failed", "timeout", "truncated"] as const;
    const result = await runBenchmark(
      data,
      { ...fixture.config, warmups: 1 },
      fixture.price,
      fixture.baseline,
      async () => ({
        ...success,
        status: statuses[n++ % 4],
        attempts: missingUsage,
      }),
    );
    expect(result.latency.all.count).toBe(4);
    expect(result.latency.warmup.count).toBe(4);
    expect(result.latency.failed.count).toBe(1);
    expect(result.latency.timeout.count).toBe(1);
    expect(result.latency.truncated.count).toBe(1);
    expect(result.failureRate.value).toBe(0.75);
    expect(result.quality.fn).toBe(4);
    expect(result.accounting.total).toBeNull();
    expect(BenchmarkResultSchema.parse(result)).toEqual(result);
  });
  it("records exceptions as samples with FN and missing telemetry", async () => {
    const data = { ...fixture.dataset, cases: [fixture.dataset.cases[0]] };
    const result = await runBenchmark(
      data,
      fixture.config,
      fixture.price,
      fixture.baseline,
      async () => {
        throw new Error("synthetic failure");
      },
    );
    expect(result.latency.all.count).toBe(1);
    expect(result.quality.fn).toBe(1);
    expect(result.coverage.value).toBe(0);
    expect(result.accounting.cost).toBeNull();
  });
  it("rejects mismatched baseline identity before execution", async () => {
    await expect(
      runBenchmark(fixture.dataset, fixture.config, fixture.price, {
        ...fixture.baseline,
        datasetVersion: "2.0.0",
      }),
    ).rejects.toThrow("identity mismatch");
  });
  it("blocks fetch, HTTP and socket requests without opening network connections", async () => {
    await expect(fetch("https://example.invalid")).rejects.toThrow(
      "network access is disabled",
    );
    const http = await import("node:http");
    const net = await import("node:net");
    expect(() => http.get("http://example.invalid")).toThrow(
      "network access is disabled",
    );
    expect(() => net.connect(443, "example.invalid")).toThrow(
      "network access is disabled",
    );
  });
  it("kills an overdue worker and records a timeout rather than omitting it", async () => {
    const result = await executeOffline(fixture.dataset.cases[0], 1);
    expect(result.status).toBe("timeout");
    expect(result.attempts[0].usage.source).toBe("missing");
  });
  it("executes actual CLI smoke twice with stable quality and valid JSON", async () => {
    const run = () =>
      execa(
        process.execPath,
        [
          "--import",
          "tsx",
          resolve("benchmarks/runner.ts"),
          "--fixture",
          "tests/benchmarks/fixtures/smoke",
        ],
        { timeout: 30000, reject: false },
      );
    const first = await run();
    const second = await run();
    expect(first.exitCode, first.stderr).toBe(0);
    expect(second.exitCode, second.stderr).toBe(0);
    const a = BenchmarkResultSchema.parse(JSON.parse(first.stdout));
    const b = BenchmarkResultSchema.parse(JSON.parse(second.stdout));
    expect(a.quality).toMatchObject({ tp: 4, fp: 0, fn: 0 });
    expect(a.quality).toEqual(b.quality);
    expect(a.dataset.sha256).toBe(b.dataset.sha256);
    expect(a.accounting).toMatchObject({
      total: 0,
      cost: 0,
      sources: ["not-applicable"],
    });
    expect(a.samples).toHaveLength(6);
    expect(a.baseline.passed).toBe(true);
    expect(a.environment.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  }, 60000);
  it("keeps smoke aliases identical and the corpus independently versioned", async () => {
    const alternate = await loadFixture("benchmarks/fixtures/smoke");
    expect(alternate).toEqual(fixture);
    const corpus = await loadFixture("benchmarks/corpus/v1");
    expect(corpus.dataset.cases).toHaveLength(30);
    expect(
      corpus.dataset.cases.filter((item) => item.labels.length === 0),
    ).toHaveLength(10);
    expect(
      JSON.parse(await readFile("package.json", "utf8")).scripts.benchmark,
    ).toBe("tsx benchmarks/runner.ts");
  });
});
