import { createColors } from "picocolors";
import stringWidth from "string-width";
import type { FileChange } from "../../../domain/file-change.js";
import type { Finding } from "../../../domain/finding.js";
import type { ReviewResult } from "../../../domain/review-result.js";
import { compareFindings } from "../../../engine/findings/index.js";
import { readResult, ReportSafety, safeTree, strings } from "../safety.js";

export interface OutputStream {
  write(text: string): unknown;
  isTTY?: boolean;
  columns?: number;
}
export interface TerminalReporterOptions {
  stdout?: OutputStream;
  stderr?: OutputStream;
  env?: Readonly<Record<string, string | undefined>>;
  columns?: number;
  knownSecrets?: readonly string[];
}
const segments = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Wrap graphemes, never split a CJK glyph or emoji sequence. */
export function wrapText(text: string, width: number): string[] {
  if (!Number.isSafeInteger(width) || width < 1)
    throw new RangeError("Invalid terminal width");
  const output: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    let used = 0;
    for (const { segment } of segments.segment(paragraph)) {
      const size = stringWidth(segment);
      if (size > width) {
        if (line) output.push(line);
        output.push("?");
        line = "";
        used = 0;
        continue;
      }
      if (used + size > width && line) {
        if (segment === " ") {
          output.push(line);
          line = "";
          used = 0;
          continue;
        }
        const boundary = line.lastIndexOf(" ");
        output.push(boundary > 0 ? line.slice(0, boundary) : line);
        line = boundary > 0 ? line.slice(boundary + 1) : "";
        used = stringWidth(line);
      }
      line += segment;
      used += size;
    }
    output.push(line);
  }
  return output;
}

export class TerminalReporter {
  private readonly stdout: OutputStream;
  private readonly stderr: OutputStream;
  constructor(private readonly options: TerminalReporterOptions = {}) {
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
  }
  private width() {
    const width = this.options.columns ?? this.stdout.columns ?? 80;
    return Number.isFinite(width)
      ? Math.max(1, Math.min(200, Math.floor(width)))
      : 80;
  }
  render(input: ReviewResult, changes: readonly FileChange[] = []): string {
    const result = readResult(input);
    const safety = new ReportSafety(
      [...strings(result), ...strings(changes)],
      this.options.knownSecrets,
    );
    const env = this.options.env ?? process.env;
    const colors = createColors(
      this.stdout.isTTY === true && env.NO_COLOR === undefined,
    );
    const width = this.width();
    const output: string[] = [];
    const line = (
      text: string,
      color: (text: string) => string = (value) => value,
    ) => output.push(...wrapText(safety.text(text), width).map(color));
    const gate = result.decision.status.toUpperCase();
    line(
      `GATE ${gate}`,
      result.decision.status === "pass" ? colors.green : colors.red,
    );
    const coverage = result.coverage;
    line(
      `Coverage: ${coverage.analyzedFiles}/${coverage.totalFiles} files; ${coverage.analyzedChangedLines}/${coverage.totalChangedLines} changed lines; ${coverage.complete ? "complete" : "incomplete"}`,
    );
    line(
      `Findings: ${result.findings.length}; blocking: ${result.decision.blockingFindingIds.length}`,
    );
    for (const skipped of [...coverage.skippedFiles].sort((a, b) =>
      a.path < b.path
        ? -1
        : a.path > b.path
          ? 1
          : a.reason < b.reason
            ? -1
            : a.reason > b.reason
              ? 1
              : 0,
    ))
      line(`Skipped ${skipped.path}: ${skipped.reason}`);
    if (!result.findings.length) line("No findings.");
    let group = "";
    for (const finding of [...result.findings].sort(compareFindings)) {
      const anchor = finding.location;
      const heading = anchor
        ? `${anchor.path} [${anchor.side}]`
        : "Global findings";
      if (heading !== group) {
        output.push("");
        line(heading, colors.bold);
        group = heading;
      }
      const color = {
        critical: (text: string) => colors.bold(colors.magenta(text)),
        error: colors.red,
        warning: colors.yellow,
        info: colors.cyan,
      }[finding.severity];
      line("─".repeat(width));
      const location = anchor?.range
        ? `L${anchor.range.startLine}${anchor.range.endLine === anchor.range.startLine ? "" : `-${anchor.range.endLine}`}`
        : anchor
          ? "file-level"
          : "global";
      line(
        `${finding.severity.toUpperCase()} ${location} | ${finding.ruleId}`,
        color,
      );
      if (finding.risk)
        line(
          `Risk: ${finding.risk} | ${result.decision.blockingFindingIds.includes(finding.fingerprint) ? "blocking" : "non-blocking"}`,
        );
      if (/secret|credential|api[-_]?key|token/i.test(finding.ruleId))
        line("Potential credential exposure. Sensitive details redacted.");
      else {
        line(finding.title, colors.bold);
        line(finding.message);
        for (const evidence of finding.evidence) line(`Evidence: ${evidence}`);
        if (finding.remediation) line(`Fix: ${finding.remediation}`);
      }
      for (const text of this.diff(finding, changes)) {
        line(text, text.startsWith(">") ? color : (value) => value);
      }
    }
    return `${output.join("\n")}\n`;
  }
  private diff(finding: Finding, changes: readonly FileChange[]): string[] {
    const anchor = finding.location;
    if (!anchor?.range) return [];
    const change = changes.find(
      (file) => file[`${anchor.side}Path`] === anchor.path,
    );
    if (!change) return [];
    const output: string[] = [];
    for (const hunk of change.hunks)
      for (const line of hunk.lines) {
        const number = line[`${anchor.side}Line`];
        if (
          number === null ||
          number < anchor.range.startLine - 1 ||
          number > anchor.range.endLine + 1
        )
          continue;
        const marked =
          number >= anchor.range.startLine && number <= anchor.range.endLine;
        output.push(
          `${marked ? ">" : " "} ${line.kind === "addition" ? "+" : line.kind === "deletion" ? "-" : " "} ${number} | ${line.content}`,
        );
        if (output.length >= 8) return [...output, "… diff excerpt truncated"];
      }
    return output;
  }
  /** JSON mode never emits cards/ANSI into stdout. Diagnostics and progress are stderr-only. */
  write(
    input: ReviewResult,
    options: { format?: "text" | "json"; changes?: readonly FileChange[] } = {},
  ): void {
    const result = readResult(input);
    const safety = new ReportSafety(
      [...strings(result), ...strings(options.changes ?? [])],
      this.options.knownSecrets,
    );
    const text =
      options.format === "json"
        ? `${JSON.stringify(safeTree(result, safety))}\n`
        : this.render(result, options.changes);
    this.stdout.write(text);
    for (const diagnostic of result.diagnostics)
      this.stderr.write(
        `${safety.text(`${diagnostic.level}: ${diagnostic.message}`)}\n`,
      );
  }
  progress(message: string): void {
    const safety = new ReportSafety([message], this.options.knownSecrets);
    this.stderr.write(`${safety.text(message)}\n`);
  }
}
