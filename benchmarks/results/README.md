# Acceptance measurements — 2026-09-27

Saved raw results: `corpus-v1.json` and `smoke.json`. Adjacent `*.baseline.json`
files preserve the exact acceptance thresholds used for these runs. Dataset and
config versions are 1.0.0; each result contains their hashes and complete config.

| Metric | Corpus | Smoke |
| --- | ---: | ---: |
| Cases / measured samples | 30 / 30 | 6 / 6 |
| Labeled positives / negatives | 20 / 10 | 4 / 2 |
| TP / FP / FN | 20 / 0 / 0 | 4 / 0 / 0 |
| Precision | 1.0 | 1.0 |
| Recall | 1.0 | 1.0 |
| False Discovery Rate | 0.0 | 0.0 |
| Mean per-case wall time | 276.93 ms | 280.85 ms |
| Nearest-rank P95 | 285.02 ms | 287.74 ms |
| Changed-line coverage | 1.0 | 1.0 |
| Failure rate | 0.0 | 0.0 |
| Model tokens / retries | 0 / 0 | 0 / 0 |
| Model-token cost / 1,000 changed lines | USD 0 | USD 0 |
| Baseline | pass | pass |

Warmups=0, repetitions=1, one cold child process per case. Node v24.18.0,
Windows 11 (10.0.22631), x64, AMD Ryzen 9 7940HX, 32 logical CPUs,
16,340,426,752 bytes RAM; tsx 4.23.15 and web-tree-sitter 0.27.0. Both saved
results report the same tool-source/lockfile SHA-256. Measurements include process
and parser startup, not just rule execution. They exclude Git ingestion and live
model calls. These are curated regression fixtures, not production effectiveness
claims or statistically representative latency estimates.

```text
pnpm exec vitest run tests/benchmarks/benchmark-runner.test.ts
  Test Files  1 passed (1)
       Tests  22 passed (22)

pnpm run benchmark -- --fixture tests/benchmarks/fixtures/smoke
  baseline.passed = true; TP=4 FP=0 FN=0; samples=6; exit 0

pnpm run benchmark -- --fixture benchmarks/corpus/v1 --output benchmarks/results/corpus-v1.json
  baseline.passed = true; TP=20 FP=0 FN=0; samples=30; exit 0

pnpm run typecheck     exit 0
pnpm run lint          exit 0
pnpm run format:check  exit 0
pnpm run test
  Test Files  41 passed (41)
       Tests  1039 passed (1039)
```

Hard numerical tests assert TP=3/FP=1/FN=2 gives 0.75/0.60 precision/recall,
1..20 gives P95=19, and nonzero synthetic prices account for cached input and
retry costs exactly once. Tests also cover duplicate predictions, endpoint
tolerance, base/target independence, undefined denominators, missing/estimated
usage, warmup/failed/timeout/truncated sampling, a killed overdue worker, schema
validation and repeated CLI quality stability. The network-blocking tests reject
requests before opening connections; no provider credentials are required.

The Windows sandbox initially prevented tsx from reading OS user information
(`uv_os_get_passwd`); one permission-level verification resolved this environment
restriction. The reported CLI and full regression runs used that local execution
context, with the benchmark's network guard still active. No quota exhaustion or
unbounded retry loop occurred.
