import { z } from "zod";
import {
  AccountingSchema,
  type Attempt,
  AttemptSchema,
  type Baseline,
  BaselineSchema,
  type PriceTable,
  PriceTableSchema,
  type Quality,
  QualitySchema,
} from "./types.js";

export function ratio(
  numerator: number,
  denominator: number,
  reason = "zero-denominator",
) {
  z.number().finite().nonnegative().parse(numerator);
  z.number().finite().nonnegative().parse(denominator);
  return denominator === 0
    ? { value: null, reason }
    : { value: numerator / denominator, reason: null };
}
export function quality(tp: number, fp: number, fn: number): Quality {
  return QualitySchema.parse({
    tp,
    fp,
    fn,
    precision: ratio(tp, tp + fp, "no-predictions"),
    recall: ratio(tp, tp + fn, "no-positive-labels"),
    falseDiscoveryRate: ratio(fp, tp + fp, "no-predictions"),
  });
}
export function combineQuality(values: readonly Quality[]): Quality {
  return quality(
    values.reduce((n, v) => n + v.tp, 0),
    values.reduce((n, v) => n + v.fp, 0),
    values.reduce((n, v) => n + v.fn, 0),
  );
}
export function latency(values: readonly number[]) {
  const sorted = z
    .array(z.number().finite().nonnegative())
    .parse(values)
    .sort((a, b) => a - b);
  return {
    count: sorted.length,
    meanMs: ratio(
      sorted.reduce((a, b) => a + b, 0),
      sorted.length,
      "no-samples",
    ),
    p95Ms: {
      value: sorted.length ? sorted[Math.ceil(0.95 * sorted.length) - 1] : null,
      reason: sorted.length ? null : "no-samples",
    },
  };
}
const sum = (values: readonly (number | null)[]) =>
  values.some((n) => n === null)
    ? null
    : values.reduce<number>((a, b) => a + (b as number), 0);

/** Token categories are disjoint. Initial and retry attempts are all billed exactly once. */
export function accounting(
  rawAttempts: readonly Attempt[],
  rawPrice: PriceTable,
  changedLines: number,
) {
  const attempts = z.array(AttemptSchema).parse(rawAttempts);
  const price = PriceTableSchema.parse(rawPrice);
  z.number().int().nonnegative().parse(changedLines);
  const subtotal = (items: readonly Attempt[]) => {
    const input = sum(items.map((a) => a.usage.input));
    const output = sum(items.map((a) => a.usage.output));
    const cacheRead = sum(items.map((a) => a.usage.cacheRead));
    const total = sum([input, output, cacheRead]);
    return {
      input,
      output,
      cacheRead,
      total,
      cost:
        total === null
          ? null
          : ((input as number) * price.perMillion.input +
              (output as number) * price.perMillion.output +
              (cacheRead as number) * price.perMillion.cacheRead) /
            1_000_000,
    };
  };
  const totals = attempts.length
    ? subtotal(attempts)
    : { input: null, output: null, cacheRead: null, total: null, cost: null };
  const retries = attempts.length
    ? subtotal(attempts.filter((a) => a.kind === "retry"))
    : { total: null, cost: null };
  return AccountingSchema.parse({
    ...totals,
    sources: [...new Set(attempts.map((a) => a.usage.source))].sort(),
    estimated: attempts.some((a) => a.usage.source === "estimated"),
    retryTokens: retries.total,
    retryCost: retries.cost,
    currency: price.currency,
    missingReason: totals.total === null ? "missing-usage" : null,
    costPerThousandChangedLines:
      totals.cost === null
        ? { value: null, reason: "missing-usage" }
        : ratio(totals.cost * 1000, changedLines, "no-changed-lines"),
  });
}
export function evaluateBaseline(
  raw: Baseline,
  values: {
    precision: number | null;
    recall: number | null;
    coverage: number | null;
    failureRate: number | null;
    p95Ms: number | null;
  },
) {
  const baseline = BaselineSchema.parse(raw);
  const checks = [
    ["precision", values.precision, baseline.minPrecision, "min"],
    ["recall", values.recall, baseline.minRecall, "min"],
    ["coverage", values.coverage, baseline.minCoverage, "min"],
    ["failureRate", values.failureRate, baseline.maxFailureRate, "max"],
    ["p95Ms", values.p95Ms, baseline.maxP95Ms, "max"],
  ] as const;
  const violations = checks
    .filter(
      ([, value, threshold, bound]) =>
        value === null ||
        (bound === "min" ? value < threshold : value > threshold),
    )
    .map(([name]) => name);
  return {
    version: baseline.version,
    passed: violations.length === 0,
    violations,
  };
}
