# Versioned offline benchmark suite

Run the corpus or smoke suite from the repository root:

```sh
pnpm run benchmark
pnpm run benchmark -- --fixture tests/benchmarks/fixtures/smoke
pnpm run benchmark -- --fixture benchmarks/corpus/v1 --output benchmarks/results/corpus-v1.json
```

Use `pnpm --silent run benchmark ...` when redirecting stdout to a JSON consumer;
ordinary pnpm prints its own script banner. The runner itself emits only one JSON
result on stdout. Configuration/input/output failure returns 2, a failed baseline
returns 1 with the complete result, and a passing baseline returns 0.

## Pinned external history and semantic replay

See [methods and results](../docs/history.md). Only the explicit preparation command fetches public source snapshots. History replay and semantic replay run with network calls disabled. CI uses the synthetic semantic replay and requires no downloaded source.

## Dataset and matching

`corpus/v1/dataset.json` contains **30 deliberately synthetic TypeScript fixtures**:
20 labeled positives and 10 explicitly annotated negatives, including target
additions and base deletions. Sources are data, never executed. Expected labels
were curated explicitly from rule intent, not copied from a benchmark run. This
is a rule regression corpus, not an independent production sample or a claim of
human-expert review. All credential-shaped strings were invented for tests; the
private-key samples contain headers only, not usable private keys.

Each dataset/label has a semantic version. Labels specify rule, category, POSIX
path, side and 1-based inclusive range. Cases must explicitly include a complete
label list; an absent list is an error, whereas `[]` marks a negative sample.
Duplicate IDs/annotation anchors, mismatched side/path, invalid ranges and version
mismatches are rejected. The canonical smoke fixture has six cases; its copy in
`tests/benchmarks/fixtures/smoke` supports the requested acceptance command and is
checked for equality in tests.

`matcher.ts` uses deterministic maximum-cardinality bipartite matching. An edge
requires identical rule/category/path/side and **both range endpoints** within
the configured tolerance. Stable ordering and distance preference resolve ties;
augmenting paths prevent a locally greedy choice from losing another valid match.
Each prediction and annotation is used at most once. Duplicate predictions remain
in the input: extras count as FP. File-level predictions cannot match line labels.

`metrics.ts` reports micro Precision = TP/(TP+FP), Recall = TP/(TP+FN), and
**False Discovery Rate** = FP/(TP+FP), plus category/analyzer groups. There is no
FPR: this finding-level task defines no enumerable TN population. Negative
fixtures test spurious findings; their count is not silently substituted for TN.
Undefined denominators produce `{value: null, reason: ...}`.

## Timing, coverage and failure accounting

Each default run processes cases serially in fresh, killable Node processes.
Timing begins before input serialization and scheduling, and ends after AST
context assembly, analysis, normalization/deduplication, output parsing, matching,
accounting and sample serialization. This cold-process benchmark includes Node,
tsx and WASM startup. It does **not** measure Git ingestion, CLI rendering, remote
model latency, or a warm long-running service. Deterministic rules do not need
model request packing/retries; an injected executor's complete awaited work is
inside the measured interval. Such an executor must honor its supplied deadline.

P95 is the sorted sample at 1-based index `ceil(0.95*N)`, with no interpolation.
All measured samples—including failed, timeout and truncated executions—appear
in the main latency distribution. Empty prediction output from a failure leaves
positive annotations as FN. Failed/timeout/truncated counts and timings also have
separate groups. Warmups are recorded separately rather than silently discarded;
quality and headline latency exclude them, while total accounting includes them.
The shipped config uses one repetition and zero warmups with a 10-second per-case
deadline. Overdue default workers are killed; a timeout record remains in results.

Coverage is analyzed changed lines / total changed lines across measured case
exposures. Here the entire source is an added/deleted fixture, including deliberate
context-comment lines. Non-success statuses contribute to the failure rate;
degraded AST contexts are recorded as truncated, not silently accepted as full
success. Repetitions repeat the corpus exposures; micro counts scale accordingly.

## Token and price semantics

Every sample retains an array of initial/retry attempt usage. Input excludes cache
read tokens; providers whose prompt total includes cached tokens must subtract
the cache count at their adapter boundary. Output, cache read, and retry overhead
are reported separately. Costs sum every attempt once; retry costs are a subset
of total costs, not an additional charge applied twice. Missing counters remain
null, and a partial aggregate preserves known categories while total/cost become
null. Estimates are explicitly marked and never relabeled provider measurements.

`prices.json` is a dated USD price table for `none/deterministic`, with zero model
rates because the default runner makes no model calls. These are **not** current
GLM/OpenAI price claims. Deterministic token usage is explicitly `not-applicable`
with known zeros. Missing telemetry—even under zero prices—remains unknown.
Tests use a separate synthetic nonzero price table to verify input/output/cache
and retry charges. Each sample has cost and cost per 1,000 changed lines; measured,
warmup and combined totals are separate. Hardware, electricity and CI runner costs
are outside this model-token accounting.

## Reproducibility, safety and baseline

Results record dataset/config SHA-256, tool source plus lockfile SHA-256, Node/tsx/
Tree-sitter versions, OS, architecture, CPU count/model, memory, fixed seed,
temperature=null, model identity, repetitions and cache state. Exact quality is
reproducible for these fixtures; wall-clock values and timestamps necessarily vary.

The CLI supports no live provider mode. Both parent and worker block fetch, HTTP,
HTTPS, sockets, TLS, UDP, HTTP/2 and WebSocket entry points. Workers receive a small
environment allowlist without API credentials/proxy settings/NODE_OPTIONS. This
is defense in depth for trusted static-analysis code, not an OS sandbox for running
arbitrary untrusted plugins. Sources are parsed only. Real-model benchmarking would
need a separate explicit opt-in adapter, dated provider prices, all-attempt usage,
model settings and its own acceptance; it is not claimed by these offline results.

`baseline.json` was set before measurements: Precision/Recall >= 0.95, coverage
>= 1, failure rate <= 0, P95 <= 10,000 ms. These are synthetic smoke regression
limits, not production latency SLOs. Null metrics fail the baseline. Baselines bind
to dataset/config versions; changes require versioned review, not post-run tuning
to make failures pass. A saved 100% score only describes this small curated corpus.

Acceptance results and sample sizes are recorded in `results/README.md`.
