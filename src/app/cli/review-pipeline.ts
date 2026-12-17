import { cleanBatchMarker } from "./semantic-cache.js";
import type { StagedChanges } from "../../adapters/input/git/staged-git-change-source.js";
import { SEMANTIC_REVIEW_SYSTEM_MESSAGE } from "../../adapters/llm/prompt-safety.js";
import {
  DefensiveResponseParser,
  ResponseValidationError,
} from "../../adapters/llm/response-parser.js";
import { classifyRisks } from "../../engine/findings/incremental.js";
import type { Finding } from "../../domain/finding.js";
import {
  type ReviewResult,
  ReviewResultSchema,
} from "../../domain/review-result.js";
import { ReviewUnitSchema } from "../../domain/review-unit.js";
import { DeterministicAnalyzer } from "../../engine/analyzers/deterministic/index.js";
import { TokenBudgetPlanner } from "../../engine/budget/token-budget-planner.js";
import { CoverageTracker } from "../../engine/coverage/coverage-tracker.js";
import {
  deduplicateFindings,
  FindingNormalizationError,
  normalizeFinding,
} from "../../engine/findings/index.js";
import { evaluateGate } from "../../engine/policy/index.js";
import type {
  SemanticReviewerPort,
  SemanticReviewResponse,
} from "../../ports/semantic-reviewer.js";
import { CharacterTokenCounter } from "../../ports/token-counter.js";
import { buildDebugContext } from "./debug-context.js";
import type { ReviewConfig } from "./review-config.js";

/** App-layer composition: frozen Index snapshots, no source reads from the worktree. */
export async function runReviewPipeline(
  input: StagedChanges,
  config: ReviewConfig,
  signal: AbortSignal,
  semantic?: SemanticReviewerPort,
  semanticSkip?: "fork-pr" | "missing-api-key",
  cacheDir?: string,
  impact = false,
  extra?: { sources: Map<string, string>; skipped: number },
) {
  signal.throwIfAborted();
  if (config.semantic.enabled && !semantic && !semanticSkip)
    throw new Error("Semantic analyzer unavailable");
  const excluded: ReviewResult["diagnostics"] = [];
  const changes = input.changes.filter((file) => {
    const path = file.targetPath ?? file.basePath ?? "";
    if (file.isBinary) return true;
    const code =
      !file.hunks.length &&
      (file.base?.content ?? "") === (file.target?.content ?? "")
        ? "no-text-changes"
        : [file.basePath, file.targetPath].every(
              (p) => !p || /\.md$/i.test(p),
            ) && !config.policy.coveragePolicy.requireFullCoverage
          ? "documentation"
          : null;
    if (!code) return true;
    excluded.push({
      path,
      code,
      level: "info",
      message: `Outside review scope: ${path}`,
    });
    return false;
  });
  const tracker = new CoverageTracker(
    changes,
    config.semantic.enabled ? ["deterministic", "semantic"] : ["deterministic"],
  );
  const context = await buildDebugContext(changes, signal, true);
  const units = context.units.map((unit) => ReviewUnitSchema.parse(unit));
  const findings: Finding[] = [];
  const raw = await new DeterministicAnalyzer().analyze(units);
  findings.push(
    ...(await classifyRisks(
      raw.map((finding) => normalizeFinding(finding, { units })),
      changes,
      units,
    )),
  );
  tracker.recordSuccess(units, "deterministic");
  for (const diagnostic of context.diagnostics) {
    const file = changes.find(
      (file) =>
        file.targetPath === diagnostic.path ||
        file.basePath === diagnostic.path,
    );
    if (file && diagnostic.reason === "unsupported-language")
      tracker.skipFile(file.id, "unsupported-language", "deterministic");
  }
  const diagnostics: ReviewResult["diagnostics"] = input.diagnostics.map(
    (d) => ({
      code: d.reason,
      level: "warning",
      message: d.reason,
      path: d.path,
    }),
  );
  diagnostics.push(...excluded);
  if (impact) {
    const { impactOf, attachSignatures } = await import(
      "../../engine/context/impact.js"
    );
    const affected = impactOf(changes, extra?.sources);
    diagnostics.push({
      level: "info",
      code: "impact-scope",
      message: `Relative imports: ${extra?.sources.size ?? 0} additional TS snapshots, ${extra?.skipped ?? 0} skipped; required argument increases only`,
      path: null,
    });
    if (extra?.skipped)
      diagnostics.push({
        level: "warning",
        code: "impact-incomplete",
        path: null,
        message: "Impact scan omitted unsupported or over-limit snapshots",
      });
    for (const item of affected)
      diagnostics.push({
        level: "warning",
        code: "argument-count-increased",
        path: item.path,
        message: `${item.path}:${item.line} calls ${item.provider}#${item.name} with ${item.received} args, now requires ${item.required}`,
      });
    attachSignatures(units, affected);
  }
  if (config.semantic.enabled && semanticSkip) {
    for (const file of changes)
      tracker.skipFile(file.id, "unreviewed", "semantic");
    diagnostics.push({
      code: "semantic-skipped",
      level: "warning",
      message: `Semantic review skipped: ${semanticSkip}`,
      path: null,
    });
  }
  if (semantic && config.semantic.enabled && !semanticSkip) {
    const counter = new CharacterTokenCounter();
    const plan = await new TokenBudgetPlanner(
      {
        ...config.budget,
        systemInstructionTokens: counter.countTokens(
          SEMANTIC_REVIEW_SYSTEM_MESSAGE,
        ),
        reservedOutputTokens: config.semantic.maxCompletionTokens,
        maxRetries: config.semantic.maxRetries,
      },
      counter,
    ).plan(units);
    tracker.skipUnits(
      units.filter((unit) =>
        plan.coverage.units.some(
          (item) => item.unitId === unit.id && item.status === "skipped",
        ),
      ),
      "over-budget",
    );
    for (const batch of plan.batches) {
      signal.throwIfAborted();
      const marker = cacheDir
        ? cleanBatchMarker(cacheDir, [
            SEMANTIC_REVIEW_SYSTEM_MESSAGE,
            config,
            batch.units,
          ])
        : null;
      if (await marker?.hit()) {
        tracker.recordSuccess(batch.units);
        diagnostics.push({
          level: "info",
          code: "semantic-cache-hit",
          path: null,
          message: "Reused clean semantic batch",
        });
        continue;
      }
      let response: SemanticReviewResponse;
      try {
        response = await semantic.review(batch.units, {
          signal,
          model: config.semantic.model,
          timeoutMs: config.semantic.timeoutMs,
        });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ResponseValidationError)
          tracker.fail("internal-contract");
        tracker.recordFailure(batch.units, error);
        continue;
      }
      // Contract violations are hard failures, not retryable transport degradation.
      const parsed = new DefensiveResponseParser().parse(response.rawFindings, {
        fileChanges: input.changes,
        units: batch.units,
      });
      if (parsed.coverage.complete && response.rawFindings.length === 0)
        await marker?.save();
      for (const finding of parsed.findings) {
        try {
          findings.push(
            normalizeFinding(
              { ...finding, risk: undefined },
              { units: batch.units },
            ),
          );
        } catch (error) {
          if (!(error instanceof FindingNormalizationError)) throw error;
          tracker.skipUnits(batch.units, "parse-failed");
          diagnostics.push({
            code: "finding-outside-changes",
            level: "warning",
            message: "Semantic finding rejected by changed-line normalization",
            path: finding.location?.path ?? null,
          });
        }
      }
      tracker.recordSuccess(batch.units);
      if (!parsed.coverage.complete)
        tracker.skipUnits(batch.units, "parse-failed");
    }
  }
  signal.throwIfAborted();
  const coverage = tracker.finish();
  // Ingest can omit oversized blobs/submodules before a FileChange exists. Never lose those skips.
  const absent = input.diagnostics.filter(
    (d) =>
      !input.changes.some(
        (file) => file.targetPath === d.path || file.basePath === d.path,
      ),
  );
  if (absent.length) {
    coverage.coverage.totalFiles += new Set(absent.map((d) => d.path)).size;
    coverage.coverage.skippedFiles.push(...absent);
    coverage.coverage.complete = false;
    coverage.state = "soft-degradation";
  }
  for (const issue of coverage.issues)
    diagnostics.push({
      code: issue.reason,
      level: "warning",
      message: issue.reason,
      path: issue.path,
    });
  const merged = deduplicateFindings(findings);
  const decision = evaluateGate(merged, coverage, config.policy);
  const result = ReviewResultSchema.parse({
    schemaVersion: "1",
    findings: merged,
    decision,
    coverage: coverage.coverage,
    diagnostics,
  });
  return { result, coverage };
}
