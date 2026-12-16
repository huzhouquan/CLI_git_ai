import { type FileChange, FileChangeSchema } from "../../domain/file-change.js";
import {
  type AnalysisCoverage,
  AnalysisCoverageSchema,
} from "../../domain/gate-decision.js";
import { type ReviewUnit, ReviewUnitSchema } from "../../domain/review-unit.js";
import {
  AuthenticationError,
  ModelCancelledError,
  SemanticReviewError,
} from "../../ports/semantic-reviewer.js";

export type AnalysisLayer = "semantic" | "deterministic" | "fallback";
export type SoftReason =
  | "binary"
  | "unsupported-language"
  | "generated"
  | "over-budget"
  | "parse-failed"
  | "parse-fallback"
  | "api-failure"
  | "unreviewed";
export type HardReason =
  | "git-corruption"
  | "invalid-configuration"
  | "authentication"
  | "internal-contract"
  | "unexpected-error"
  | "required-analyzer-unavailable"
  | "output-failure"
  | "cancelled";
export interface ChangedLine {
  side: "base" | "target";
  line: number;
}
export interface CoverageIssue {
  severity: "soft" | "hard";
  reason: SoftReason | HardReason;
  fileChangeId: string | null;
  path: string | null;
  layer: AnalysisLayer | null;
  changedLines: ChangedLine[];
  /** Safe port code only, never an exception message or cause. */
  errorCode?: string;
}
export interface LayerCoverage {
  analyzedFiles: number;
  analyzedChangedLines: number;
}
export interface CoverageReport {
  state: "complete" | "soft-degradation" | "hard-failure";
  toolError: boolean;
  /** Assign directly to ReviewResult.coverage (and decision.coverage in M4). */
  coverage: AnalysisCoverage;
  layers: Record<AnalysisLayer, LayerCoverage>;
  files: Array<{
    fileChangeId: string;
    path: string;
    totalChangedLines: number;
    analyzedChangedLines: number;
    layers: Record<AnalysisLayer, ChangedLine[]>;
  }>;
  issues: CoverageIssue[];
  fileCoverageRatio: number | null;
  changedLineCoverageRatio: number | null;
}
export class CoverageHardFailure extends Error {
  constructor(readonly report: CoverageReport) {
    super("Review execution failed; result is a tool error");
    this.name = "CoverageHardFailure";
  }
}
interface FileState {
  file: FileChange;
  lines: Map<string, ChangedLine>;
  reviewed: Record<AnalysisLayer, Set<string>>;
  visited: Set<AnalysisLayer>;
}
const layers: AnalysisLayer[] = ["semantic", "deterministic", "fallback"];
const key = (line: ChangedLine) => `${line.side}:${line.line}`;
const compareLines = (a: ChangedLine, b: ChangedLine) =>
  a.side.localeCompare(b.side, "en") || a.line - b.line;

/** Local execution bookkeeping only: no policy, findings, network or provider dependencies. */
export class CoverageTracker {
  private readonly files = new Map<string, FileState>();
  private readonly issues: CoverageIssue[] = [];
  private readonly attempts = new Map<
    AnalysisLayer,
    { success: number; failed: number }
  >();
  private closed = false;
  private hard = false;

  constructor(
    files: readonly FileChange[],
    private readonly requiredLayers: readonly AnalysisLayer[] = ["semantic"],
  ) {
    this.requiredLayers = [...requiredLayers];
    if (
      requiredLayers.length === 0 ||
      requiredLayers.some((layer) => !layers.includes(layer))
    )
      this.fail("invalid-configuration");
    for (const input of files) {
      const parsed = FileChangeSchema.safeParse(input);
      if (!parsed.success || this.files.has(input.id))
        this.fail("internal-contract");
      const file = parsed.data;
      const lines = new Map<string, ChangedLine>();
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === "context") continue;
          const changed: ChangedLine =
            line.kind === "addition"
              ? { side: "target", line: line.targetLine }
              : { side: "base", line: line.baseLine };
          lines.set(key(changed), changed);
        }
      }
      this.files.set(file.id, {
        file,
        lines,
        reviewed: {
          semantic: new Set(),
          deterministic: new Set(),
          fallback: new Set(),
        },
        visited: new Set(),
      });
      if (file.isBinary) this.skipFile(file.id, "binary");
    }
  }

  private assertOpen(): void {
    if (this.hard) throw new CoverageHardFailure(this.snapshot());
    if (this.closed) this.fail("internal-contract");
  }

  private file(id: string): FileState {
    const entry = this.files.get(id);
    if (!entry) return this.fail("internal-contract");
    return entry;
  }

  private unit(
    input: ReviewUnit,
    submittedOnly = false,
  ): { unit: ReviewUnit; entry: FileState; lines: ChangedLine[] } {
    const parsed = ReviewUnitSchema.safeParse(input);
    if (!parsed.success) return this.fail("internal-contract");
    const unit = parsed.data;
    const entry = this.file(unit.fileChangeId);
    if (
      entry.file.isBinary ||
      entry.file[`${unit.primarySide}Path`] !== unit.path
    )
      return this.fail("internal-contract");
    // Intersect with actual diff lines; scope context never inflates the denominator.
    const lines = [...entry.lines.values()].filter(
      (line) =>
        (!submittedOnly &&
          line.side === unit.primarySide &&
          unit.changedRanges.some(
            (range) =>
              line.line >= range.startLine && line.line <= range.endLine,
          )) ||
        unit.context.some(
          (block) =>
            block.side === line.side &&
            block.path === entry.file[`${line.side}Path`] &&
            block.range !== null &&
            line.line >= block.range.startLine &&
            line.line <= block.range.endLine,
        ),
    );
    return { unit, entry, lines };
  }

  private issue(
    entry: FileState,
    reason: SoftReason,
    layer: AnalysisLayer,
    lines: ChangedLine[],
    errorCode?: string,
  ): void {
    const issue: CoverageIssue = {
      severity: "soft",
      reason,
      fileChangeId: entry.file.id,
      path: entry.file.targetPath ?? entry.file.basePath,
      layer,
      changedLines: [...lines].sort(compareLines),
      ...(errorCode === undefined ? {} : { errorCode }),
    };
    if (
      !this.issues.some(
        (existing) => JSON.stringify(existing) === JSON.stringify(issue),
      )
    )
      this.issues.push(issue);
  }

  skipFile(
    id: string,
    reason: SoftReason,
    layer: AnalysisLayer = "semantic",
  ): void {
    this.assertOpen();
    const entry = this.file(id);
    this.issue(entry, reason, layer, [...entry.lines.values()]);
  }

  skipUnits(
    units: readonly ReviewUnit[],
    reason: SoftReason,
    layer: AnalysisLayer = "semantic",
  ): void {
    this.assertOpen();
    for (const input of units) {
      const { entry, lines } = this.unit(input);
      this.issue(entry, reason, layer, lines);
    }
  }

  /** Call only after analyzer/response validation succeeds, including valid empty findings. */
  recordSuccess(
    units: readonly ReviewUnit[],
    layer: AnalysisLayer = "semantic",
  ): void {
    this.assertOpen();
    if (units.length === 0) return;
    for (const input of units) {
      const { unit, entry, lines } = this.unit(input, true);
      const fallback =
        unit.scopeKind === "fallback-window" ||
        unit.fallbackReason !== null ||
        // Archived/missing rule syntax also forces the deterministic scanner into lexical mode.
        (layer === "deterministic" && unit.syntax === undefined);
      const truncated =
        unit.budget?.truncated === true || unit.truncationReason !== null;
      const actualLayer = fallback && layer === "semantic" ? "fallback" : layer;
      entry.visited.add(actualLayer);
      for (const line of lines) entry.reviewed[actualLayer].add(key(line));
      if (fallback) this.issue(entry, "parse-fallback", actualLayer, lines);
      if (truncated) this.issue(entry, "over-budget", actualLayer, lines);
    }
    const count = this.attempts.get(layer) ?? { success: 0, failed: 0 };
    count.success++;
    this.attempts.set(layer, count);
  }

  /** Call once after transport retries are exhausted, never for intermediate attempts. */
  recordFailure(
    units: readonly ReviewUnit[],
    error: unknown,
    layer: AnalysisLayer = "semantic",
  ): void {
    this.assertOpen();
    if (error instanceof AuthenticationError) this.fail("authentication");
    if (error instanceof ModelCancelledError) this.fail("cancelled");
    if (!(error instanceof SemanticReviewError)) this.fail("unexpected-error");
    if (units.length === 0) this.fail("internal-contract");
    for (const input of units) {
      const { entry, lines } = this.unit(input);
      this.issue(entry, "api-failure", layer, lines, error.code);
    }
    const count = this.attempts.get(layer) ?? { success: 0, failed: 0 };
    count.failed++;
    this.attempts.set(layer, count);
  }

  /** Sticky, immediate interruption: never returns a success-shaped result. */
  fail(reason: HardReason): never {
    if (!this.hard) {
      this.hard = true;
      this.issues.push({
        severity: "hard",
        reason,
        fileChangeId: null,
        path: null,
        layer: null,
        changedLines: [],
      });
    }
    throw new CoverageHardFailure(this.snapshot());
  }

  /** Readable during execution; pending/unreviewed work is never complete. */
  snapshot(): CoverageReport {
    const issues = structuredClone(this.issues);
    const counts: Record<AnalysisLayer, LayerCoverage> = {
      semantic: { analyzedFiles: 0, analyzedChangedLines: 0 },
      deterministic: { analyzedFiles: 0, analyzedChangedLines: 0 },
      fallback: { analyzedFiles: 0, analyzedChangedLines: 0 },
    };
    let totalChangedLines = 0;
    let analyzedChangedLines = 0;
    let analyzedFiles = 0;
    const files: CoverageReport["files"] = [];
    for (const entry of this.files.values()) {
      totalChangedLines += entry.lines.size;
      const union = new Set(
        layers.flatMap((layer) => [...entry.reviewed[layer]]),
      );
      analyzedChangedLines += union.size;
      if (entry.visited.size > 0) analyzedFiles++;
      for (const layer of layers) {
        if (entry.visited.has(layer)) counts[layer].analyzedFiles++;
        counts[layer].analyzedChangedLines += entry.reviewed[layer].size;
      }
      const layerLines = (layer: AnalysisLayer) =>
        [...entry.lines.values()]
          .filter((line) => entry.reviewed[layer].has(key(line)))
          .sort(compareLines);
      files.push({
        fileChangeId: entry.file.id,
        path: (entry.file.targetPath ?? entry.file.basePath) as string,
        totalChangedLines: entry.lines.size,
        analyzedChangedLines: union.size,
        layers: {
          semantic: layerLines("semantic"),
          deterministic: layerLines("deterministic"),
          fallback: layerLines("fallback"),
        },
      });
      const missing = [...entry.lines.values()].filter((line) =>
        this.requiredLayers.some(
          (layer) => !entry.reviewed[layer].has(key(line)),
        ),
      );
      const unvisited = this.requiredLayers.some(
        (layer) => !entry.visited.has(layer),
      );
      const fileIssues = issues.filter(
        (issue) => issue.fileChangeId === entry.file.id,
      );
      const unexplained = missing.filter(
        (line) =>
          !fileIssues.some((issue) =>
            issue.changedLines.some((affected) => key(affected) === key(line)),
          ),
      );
      if (unexplained.length > 0 || (unvisited && fileIssues.length === 0)) {
        issues.push({
          severity: "soft",
          reason: "unreviewed",
          fileChangeId: entry.file.id,
          path: entry.file.targetPath ?? entry.file.basePath,
          layer: null,
          changedLines: unexplained.sort(compareLines),
        });
      }
    }
    issues.sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b), "en"),
    );
    const skippedFiles = [
      ...new Map(
        issues
          .filter((issue) => issue.path !== null)
          .map((issue) => [
            JSON.stringify([issue.path, issue.reason]),
            { path: issue.path as string, reason: issue.reason },
          ]),
      ).values(),
    ];
    const complete = !this.hard && issues.length === 0;
    const coverage = AnalysisCoverageSchema.parse({
      totalFiles: this.files.size,
      analyzedFiles,
      totalChangedLines,
      analyzedChangedLines,
      skippedFiles,
      complete,
    });
    return {
      state: this.hard
        ? "hard-failure"
        : complete
          ? "complete"
          : "soft-degradation",
      toolError: this.hard,
      coverage,
      layers: counts,
      issues,
      files: files.sort((a, b) =>
        a.fileChangeId.localeCompare(b.fileChangeId, "en"),
      ),
      fileCoverageRatio:
        this.files.size === 0 ? null : analyzedFiles / this.files.size,
      changedLineCoverageRatio:
        totalChangedLines === 0
          ? null
          : analyzedChangedLines / totalChangedLines,
    };
  }

  finish(): CoverageReport {
    if (this.hard) throw new CoverageHardFailure(this.snapshot());
    for (const layer of this.requiredLayers) {
      const count = this.attempts.get(layer);
      if (count && count.failed > 0 && count.success === 0)
        this.fail("required-analyzer-unavailable");
    }
    this.closed = true;
    return this.snapshot();
  }
}
