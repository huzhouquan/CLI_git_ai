import "./offline-guard.js";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execa } from "execa";
import { matchFindings } from "./matcher.js";
import {
  accounting,
  combineQuality,
  evaluateBaseline,
  latency,
  quality,
  ratio,
} from "./metrics.js";
import {
  type Baseline,
  BaselineSchema,
  type BenchmarkCase,
  type BenchmarkConfig,
  BenchmarkResultSchema,
  ConfigSchema,
  type Dataset,
  DatasetSchema,
  type Execution,
  ExecutionSchema,
  type PriceTable,
  PriceTableSchema,
  type Quality,
  type Sample,
} from "./types.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const json = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as unknown;
export const missingUsage = [
  {
    kind: "initial" as const,
    usage: {
      source: "missing" as const,
      input: null,
      output: null,
      cacheRead: null,
    },
  },
];
export type Executor = (
  item: BenchmarkCase,
  timeoutMs: number,
) => Promise<Execution>;

export const executeOffline: Executor = async (item, timeoutMs) => {
  const child = await execa(
    process.execPath,
    ["--import", "tsx", join(root, "benchmarks/worker.ts")],
    {
      cwd: root,
      input: JSON.stringify(item),
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      reject: false,
      extendEnv: false,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        NO_COLOR: "1",
      },
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  if (child.timedOut || child.exitCode !== 0)
    return {
      status: child.timedOut ? "timeout" : "failed",
      reason: child.timedOut ? "deadline-exceeded" : "worker-failed",
      findings: [],
      attempts: missingUsage,
      analyzedChangedLines: 0,
    };
  return ExecutionSchema.parse(JSON.parse(child.stdout));
};

async function sourceDigest() {
  async function files(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const result: string[] = [];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) result.push(...(await files(path)));
      else if (path.endsWith(".ts")) result.push(path);
    }
    return result;
  }
  const paths = [
    ...(await files(join(root, "src"))),
    ...(await files(join(root, "benchmarks"))),
  ].sort();
  const digest = createHash("sha256");
  for (const path of paths)
    digest
      .update(path.slice(root.length).replaceAll("\\", "/"))
      .update(await readFile(path, "utf8"));
  digest.update(await readFile(join(root, "pnpm-lock.yaml"), "utf8"));
  return digest.digest("hex");
}
function grouped(samples: Sample[]) {
  const categories = [
    ...new Set(samples.flatMap((sample) => Object.keys(sample.byCategory))),
  ].sort();
  return Object.fromEntries(
    categories.map((category) => [
      category,
      combineQuality(
        samples.map(
          (sample) => sample.byCategory[category] ?? quality(0, 0, 0),
        ),
      ),
    ]),
  );
}

/** Executor must honor the deadline; the default uses a killable, network-denied child process. */
export async function runBenchmark(
  rawDataset: Dataset,
  rawConfig: BenchmarkConfig,
  rawPrice: PriceTable,
  rawBaseline: Baseline,
  execute: Executor = executeOffline,
) {
  const dataset = DatasetSchema.parse(rawDataset);
  const config = ConfigSchema.parse(rawConfig);
  const price = PriceTableSchema.parse(rawPrice);
  const baseline = BaselineSchema.parse(rawBaseline);
  if (
    baseline.datasetId !== dataset.id ||
    baseline.datasetVersion !== dataset.version ||
    baseline.configVersion !== config.version ||
    price.model !== config.model
  )
    throw new Error("Dataset/config/price/baseline identity mismatch");
  const samples: Sample[] = [];
  for (let round = -config.warmups; round < config.repetitions; round++) {
    for (const item of dataset.cases) {
      const started = performance.now();
      let execution: Execution;
      try {
        execution = ExecutionSchema.parse(
          await execute(item, config.timeoutMs),
        );
        if (execution.analyzedChangedLines > item.source.split("\n").length)
          throw new Error("Invalid coverage");
      } catch {
        execution = {
          status: "failed",
          reason: "invalid-or-failed-execution",
          findings: [],
          attempts: missingUsage,
          analyzedChangedLines: 0,
        };
      }
      const matched = matchFindings(
        execution.findings,
        item.labels,
        config.toleranceLines,
      );
      const categories = [
        ...new Set([
          ...item.labels.map((label) => label.category),
          ...execution.findings.map((finding) => finding.category),
        ]),
      ].sort();
      const byCategory: Record<string, Quality> = Object.fromEntries(
        categories.map((category) => {
          const match = matchFindings(
            execution.findings.filter((f) => f.category === category),
            item.labels.filter((l) => l.category === category),
            config.toleranceLines,
          );
          return [category, quality(match.tp, match.fp, match.fn)];
        }),
      );
      const changedLines = item.source.split("\n").length;
      const sample: Sample = {
        caseId: item.id,
        repetition: round < 0 ? round + config.warmups : round,
        warmup: round < 0,
        durationMs: 0,
        status: execution.status,
        reason: execution.reason,
        changedLines,
        analyzedChangedLines: execution.analyzedChangedLines,
        quality: quality(matched.tp, matched.fp, matched.fn),
        byCategory,
        attempts: execution.attempts,
        accounting: accounting(execution.attempts, price, changedLines),
      };
      // Include assembly, scheduling/startup, analyzer, parsing, matching, accounting and sample serialization.
      JSON.stringify(sample);
      sample.durationMs = performance.now() - started;
      samples.push(sample);
    }
  }
  const measured = samples.filter((sample) => !sample.warmup);
  const warmup = samples.filter((sample) => sample.warmup);
  const totalLines = measured.reduce((n, sample) => n + sample.changedLines, 0);
  const micro = combineQuality(measured.map((sample) => sample.quality));
  const times = (items: Sample[]) =>
    latency(items.map((sample) => sample.durationMs));
  const allLatency = times(measured);
  const coverage = ratio(
    measured.reduce((n, sample) => n + sample.analyzedChangedLines, 0),
    totalLines,
    "no-changed-lines",
  );
  const failureRate = ratio(
    measured.filter((sample) => sample.status !== "success").length,
    measured.length,
    "no-samples",
  );
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const dependencyVersion = async (name: string) =>
    (
      JSON.parse(
        await readFile(
          join(root, "node_modules", name, "package.json"),
          "utf8",
        ),
      ) as { version: string }
    ).version;
  return BenchmarkResultSchema.parse({
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    offline: true,
    dataset: {
      id: dataset.id,
      version: dataset.version,
      sha256: hash(JSON.stringify(dataset)),
      cases: dataset.cases.length,
      negativeCases: dataset.cases.filter((item) => item.labels.length === 0)
        .length,
    },
    config,
    configSha256: hash(JSON.stringify(config)),
    priceTable: price,
    environment: {
      node: process.version,
      os: `${process.platform} ${release()}`,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? "unknown",
      logicalCpus: cpus().length,
      memoryBytes: totalmem(),
      toolVersion: pkg.version,
      sourceSha256: await sourceDigest(),
      tsxVersion: await dependencyVersion("tsx"),
      treeSitterVersion: await dependencyVersion("web-tree-sitter"),
    },
    samples,
    quality: micro,
    byCategory: grouped(measured),
    byAnalyzer: { deterministic: micro },
    latency: {
      all: allLatency,
      success: times(measured.filter((s) => s.status === "success")),
      failed: times(measured.filter((s) => s.status === "failed")),
      timeout: times(measured.filter((s) => s.status === "timeout")),
      truncated: times(measured.filter((s) => s.status === "truncated")),
      warmup: times(warmup),
    },
    coverage,
    failureRate,
    accounting: accounting(
      measured.flatMap((sample) => sample.attempts),
      price,
      totalLines,
    ),
    warmupAccounting: accounting(
      warmup.flatMap((sample) => sample.attempts),
      price,
      warmup.reduce((n, sample) => n + sample.changedLines, 0),
    ),
    totalAccounting: accounting(
      samples.flatMap((sample) => sample.attempts),
      price,
      samples.reduce((n, sample) => n + sample.changedLines, 0),
    ),
    baseline: evaluateBaseline(baseline, {
      precision: micro.precision.value,
      recall: micro.recall.value,
      coverage: coverage.value,
      failureRate: failureRate.value,
      p95Ms: allLatency.p95Ms.value,
    }),
  });
}

export async function loadFixture(path: string) {
  return {
    dataset: DatasetSchema.parse(await json(join(path, "dataset.json"))),
    config: ConfigSchema.parse(await json(join(path, "config.json"))),
    price: PriceTableSchema.parse(
      await json(join(root, "benchmarks/prices.json")),
    ),
    baseline: BaselineSchema.parse(await json(join(path, "baseline.json"))),
  };
}
async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  let fixture = join(root, "benchmarks/corpus/v1");
  let output: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    if (!["--fixture", "--output"].includes(args[i]) || !args[i + 1])
      throw new Error("Invalid benchmark arguments");
    if (args[i] === "--fixture") fixture = resolve(args[i + 1]);
    else output = resolve(args[i + 1]);
  }
  const input = await loadFixture(fixture);
  const result = await runBenchmark(
    input.dataset,
    input.config,
    input.price,
    input.baseline,
  );
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (output) await writeFile(output, serialized);
  process.stdout.write(serialized);
  process.exitCode = result.baseline.passed ? 0 : 1;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch {
    process.stderr.write(
      "Benchmark failed: invalid fixture, configuration or output\n",
    );
    process.exitCode = 2;
  }
}
