import "./offline-guard.js";
import { buildDebugContext } from "../src/app/cli/debug-context.js";
import { FileChangeSchema } from "../src/domain/file-change.js";
import { ReviewUnitSchema } from "../src/domain/review-unit.js";
import { DeterministicAnalyzer } from "../src/engine/analyzers/deterministic/index.js";
import {
  deduplicateFindings,
  normalizeFinding,
} from "../src/engine/findings/index.js";
import { BenchmarkCaseSchema, ExecutionSchema } from "./types.js";

try {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  const item = BenchmarkCaseSchema.parse(JSON.parse(input));
  const lines = item.source.split("\n");
  const range = { startLine: 1, endLine: lines.length };
  const base = item.side === "base";
  const change = FileChangeSchema.parse({
    id: item.id,
    kind: base ? "deleted" : "added",
    basePath: base ? item.path : null,
    targetPath: base ? null : item.path,
    baseMode: base ? "100644" : null,
    targetMode: base ? null : "100644",
    similarity: null,
    isBinary: false,
    languageHint: "typescript",
    origin: "staged",
    [item.side]: {
      revisionId: "synthetic-v1",
      content: item.source,
      byteLength: Buffer.byteLength(item.source),
      encoding: "utf-8",
      eol: lines.length > 1 ? "lf" : "none",
    },
    hunks: [
      {
        baseRange: base ? range : null,
        targetRange: base ? null : range,
        lines: lines.map((content, index) => ({
          kind: base ? "deletion" : "addition",
          content,
          baseLine: base ? index + 1 : null,
          targetLine: base ? null : index + 1,
        })),
      },
    ],
  });
  const context = await buildDebugContext(
    [change],
    new AbortController().signal,
  );
  const units = context.units.map((unit) => ReviewUnitSchema.parse(unit));
  const findings = deduplicateFindings(
    (await new DeterministicAnalyzer().analyze(units)).map((finding) =>
      normalizeFinding(finding, { units }),
    ),
  );
  const covered = new Set(
    units.flatMap((unit) =>
      unit.changedRanges.flatMap((r) =>
        Array.from(
          { length: r.endLine - r.startLine + 1 },
          (_, i) => r.startLine + i,
        ),
      ),
    ),
  );
  const degraded =
    context.diagnostics.length > 0 ||
    units.some(
      (unit) => unit.truncationReason !== null || unit.fallbackReason !== null,
    );
  const result = ExecutionSchema.parse({
    status: degraded ? "truncated" : "success",
    findings,
    analyzedChangedLines: covered.size,
    reason: degraded ? "context-degraded" : null,
    attempts: [
      {
        kind: "initial",
        usage: { source: "not-applicable", input: 0, output: 0, cacheRead: 0 },
      },
    ],
  });
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stderr.write("Benchmark worker failed\n");
  process.exitCode = 2;
}
