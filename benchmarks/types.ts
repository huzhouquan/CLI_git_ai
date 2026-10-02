import { z } from "zod";
import { FindingSchema } from "../src/domain/finding.js";
import { LineRangeSchema } from "../src/domain/line-range.js";
import { RepositoryPathSchema } from "../src/domain/repository-path.js";

const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const finite = z.number().finite().nonnegative();
export const GroundTruthLabelSchema = z.strictObject({
  id: z.string().min(1),
  version,
  ruleId: z.string().min(1),
  category: FindingSchema.shape.category,
  path: RepositoryPathSchema,
  side: z.enum(["base", "target"]),
  range: LineRangeSchema,
});
export type GroundTruthLabel = z.infer<typeof GroundTruthLabelSchema>;
export const BenchmarkCaseSchema = z
  .strictObject({
    id: z.string().min(1),
    source: z.string().min(1),
    path: RepositoryPathSchema,
    side: z.enum(["base", "target"]),
    labels: z.array(GroundTruthLabelSchema),
    annotation: z.literal("complete"),
  })
  .superRefine((item, ctx) => {
    if (
      new Set(item.labels.map((label) => label.id)).size !== item.labels.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate label ID" });
    const anchors = item.labels.map(({ id: _id, ...label }) =>
      JSON.stringify(label),
    );
    if (new Set(anchors).size !== anchors.length)
      ctx.addIssue({ code: "custom", message: "Duplicate annotation anchor" });
    for (const label of item.labels) {
      if (
        label.path !== item.path ||
        label.side !== item.side ||
        label.range.endLine > item.source.split("\n").length
      )
        ctx.addIssue({
          code: "custom",
          message: "Label must refer to this source and side",
        });
    }
  });
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;
export const DatasetSchema = z
  .strictObject({
    id: z.string().min(1),
    version,
    description: z.string().min(1),
    provenance: z.literal("synthetic-manually-labeled"),
    cases: z.array(BenchmarkCaseSchema).min(1),
  })
  .superRefine((data, ctx) => {
    if (new Set(data.cases.map((item) => item.id)).size !== data.cases.length)
      ctx.addIssue({ code: "custom", message: "Duplicate case ID" });
    if (
      data.cases.some((item) =>
        item.labels.some((label) => label.version !== data.version),
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "Label version must match dataset",
      });
  });
export type Dataset = z.infer<typeof DatasetSchema>;
export const UsageSchema = z
  .strictObject({
    source: z.enum(["provider", "estimated", "missing", "not-applicable"]),
    /** Input excludes cacheRead; adapters subtract cache tokens from inclusive provider input. */
    input: count.nullable(),
    output: count.nullable(),
    cacheRead: count.nullable(),
  })
  .superRefine((usage, ctx) => {
    if (
      usage.source === "not-applicable" &&
      [usage.input, usage.output, usage.cacheRead].some((n) => n !== 0)
    )
      ctx.addIssue({
        code: "custom",
        message: "No model calls means measured zero tokens",
      });
    if (
      usage.source === "missing" &&
      [usage.input, usage.output, usage.cacheRead].some((n) => n !== null)
    )
      ctx.addIssue({
        code: "custom",
        message: "Missing telemetry must be null",
      });
  });
export const AttemptSchema = z.strictObject({
  kind: z.enum(["initial", "retry"]),
  usage: UsageSchema,
});
export type Attempt = z.infer<typeof AttemptSchema>;
export const PriceTableSchema = z.strictObject({
  version,
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  model: z.string().min(1),
  source: z.string().min(1),
  perMillion: z.strictObject({
    input: finite,
    output: finite,
    cacheRead: finite,
  }),
});
export type PriceTable = z.infer<typeof PriceTableSchema>;
export const ConfigSchema = z.strictObject({
  version,
  repetitions: count.min(1).max(100),
  warmups: count.max(10),
  toleranceLines: count.max(100),
  timeoutMs: count.min(1).max(300000),
  analyzer: z.literal("deterministic"),
  model: z.literal("none/deterministic"),
  temperature: z.null(),
  seed: count,
  cacheState: z.literal("fresh-process-per-case"),
});
export type BenchmarkConfig = z.infer<typeof ConfigSchema>;
export const BaselineSchema = z.strictObject({
  version,
  datasetId: z.string(),
  datasetVersion: version,
  configVersion: version,
  minPrecision: z.number().min(0).max(1),
  minRecall: z.number().min(0).max(1),
  minCoverage: z.number().min(0).max(1),
  maxFailureRate: z.number().min(0).max(1),
  maxP95Ms: finite,
});
export type Baseline = z.infer<typeof BaselineSchema>;
export const MetricSchema = z.strictObject({
  value: finite.nullable(),
  reason: z.string().nullable(),
});
export const QualitySchema = z.strictObject({
  tp: count,
  fp: count,
  fn: count,
  precision: MetricSchema,
  recall: MetricSchema,
  falseDiscoveryRate: MetricSchema,
});
export type Quality = z.infer<typeof QualitySchema>;
export const ExecutionSchema = z.strictObject({
  status: z.enum(["success", "failed", "timeout", "truncated"]),
  findings: z.array(FindingSchema),
  attempts: z.array(AttemptSchema).min(1),
  analyzedChangedLines: count,
  reason: z.string().nullable(),
});
export type Execution = z.infer<typeof ExecutionSchema>;
export const AccountingSchema = z.strictObject({
  sources: z.array(UsageSchema.shape.source),
  estimated: z.boolean(),
  input: count.nullable(),
  output: count.nullable(),
  cacheRead: count.nullable(),
  total: count.nullable(),
  retryTokens: count.nullable(),
  cost: finite.nullable(),
  retryCost: finite.nullable(),
  costPerThousandChangedLines: MetricSchema,
  currency: z.string(),
  missingReason: z.string().nullable(),
});
export const SampleSchema = z.strictObject({
  caseId: z.string(),
  repetition: count,
  warmup: z.boolean(),
  durationMs: finite,
  status: ExecutionSchema.shape.status,
  reason: z.string().nullable(),
  changedLines: count,
  analyzedChangedLines: count,
  quality: QualitySchema,
  byCategory: z.record(z.string(), QualitySchema),
  attempts: z.array(AttemptSchema).min(1),
  accounting: AccountingSchema,
});
export type Sample = z.infer<typeof SampleSchema>;
const LatencySchema = z.strictObject({
  count,
  meanMs: MetricSchema,
  p95Ms: MetricSchema,
});
export const BenchmarkResultSchema = z.strictObject({
  schemaVersion: z.literal("1.0.0"),
  dataset: z.strictObject({
    id: z.string(),
    version,
    sha256: z.string(),
    cases: count,
    negativeCases: count,
  }),
  config: ConfigSchema,
  configSha256: z.string(),
  priceTable: PriceTableSchema,
  environment: z.strictObject({
    node: z.string(),
    os: z.string(),
    arch: z.string(),
    cpu: z.string(),
    logicalCpus: count,
    memoryBytes: count,
    toolVersion: z.string(),
    sourceSha256: z.string(),
    tsxVersion: z.string(),
    treeSitterVersion: z.string(),
  }),
  generatedAt: z.string(),
  offline: z.literal(true),
  samples: z.array(SampleSchema),
  quality: QualitySchema,
  byCategory: z.record(z.string(), QualitySchema),
  byAnalyzer: z.record(z.string(), QualitySchema),
  latency: z.strictObject({
    all: LatencySchema,
    success: LatencySchema,
    failed: LatencySchema,
    timeout: LatencySchema,
    truncated: LatencySchema,
    warmup: LatencySchema,
  }),
  failureRate: MetricSchema,
  coverage: MetricSchema,
  accounting: AccountingSchema,
  warmupAccounting: AccountingSchema,
  totalAccounting: AccountingSchema,
  baseline: z.strictObject({
    version,
    passed: z.boolean(),
    violations: z.array(z.string()),
  }),
});
export type BenchmarkResult = z.infer<typeof BenchmarkResultSchema>;
