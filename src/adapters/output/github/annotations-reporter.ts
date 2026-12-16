import { z } from "zod";
import {
  type FileChange,
  FileChangeSchema,
} from "../../../domain/file-change.js";
import { type Finding, FindingSchema } from "../../../domain/finding.js";
import {
  type GateDecision,
  GateDecisionSchema,
} from "../../../domain/gate-decision.js";
import { compare, ReportSafety, strings } from "../safety.js";
import { escapeWorkflowCommand } from "./workflow-command-escaper.js";

export interface GitHubFindingPresentation {
  fingerprint: string;
  title: string;
  message: string;
  level: "error" | "warning" | "notice";
  anchor?: { path: string; line: number; startLine: number };
  properties: { reason: string; originalLocation: Finding["location"] };
}
export interface AnnotationsReport {
  commands: string[];
  summary: string;
  findings: GitHubFindingPresentation[];
}

/** Treat all model/source text as plain Markdown text, including mentions. */
export function markdownText(text: string): string {
  return text.replace(
    /[&<>@\\`*_{}[\]()#!|~]/g,
    (c) => `&#${c.charCodeAt(0)};`,
  );
}

export class GitHubAnnotationsReporter {
  render(
    findings: readonly Finding[],
    decision: GateDecision,
    changes: readonly FileChange[],
    knownSecrets: readonly string[] = [],
  ): AnnotationsReport {
    const parsed = z.array(FindingSchema).parse(findings);
    const gate = GateDecisionSchema.parse(decision);
    const files = z.array(FileChangeSchema).parse(changes);
    const safety = new ReportSafety(
      strings([parsed, gate, files]),
      knownSecrets,
    );
    // Retain CR for workflow encoding, while applying the shared secret/control sanitizer.
    const clean = (text: string) =>
      text
        .split("\r")
        .map((part) => safety.text(part))
        .join("\r");
    const items: GitHubFindingPresentation[] = parsed
      .map((finding) => {
        const location = finding.location;
        const range = location?.range;
        const path = location ? clean(location.path) : null;
        const item: GitHubFindingPresentation = {
          fingerprint: clean(finding.fingerprint),
          title: clean(finding.title),
          message: clean(
            [finding.message, ...finding.evidence, finding.remediation ?? ""]
              .filter(Boolean)
              .join("\n"),
          ),
          level:
            finding.severity === "info"
              ? "notice"
              : finding.severity === "warning"
                ? "warning"
                : "error",
          properties: {
            reason:
              location?.side === "base"
                ? "base-side-deletion-context"
                : !range
                  ? "file-or-global-level"
                  : "outside-changed-lines",
            originalLocation: location
              ? { ...location, path: path ?? "" }
              : null,
          },
        };
        if (location?.side === "target" && range && path === location.path) {
          const inHunk = files.some(
            (file) =>
              !file.isBinary &&
              file.targetPath === path &&
              file.hunks.some((hunk) => {
                const lines = new Set(
                  hunk.lines
                    .filter((line) => line.kind === "addition")
                    .map((line) => line.targetLine),
                );
                const length = range.endLine - range.startLine + 1;
                return (
                  length <= lines.size &&
                  [...lines].filter(
                    (line) =>
                      line !== null &&
                      line >= range.startLine &&
                      line <= range.endLine,
                  ).length === length
                );
              }),
          );
          if (inHunk) {
            item.anchor = {
              path,
              line: range.endLine,
              startLine: range.startLine,
            };
            item.properties.reason = "target-changed-lines";
          }
        }
        return item;
      })
      .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
    const commands = items.flatMap((item) =>
      item.anchor
        ? [
            `::${item.level} file=${escapeWorkflowCommand(item.anchor.path)},line=${item.anchor.startLine},endLine=${item.anchor.line},title=${escapeWorkflowCommand(item.title)}::${escapeWorkflowCommand(item.message)}`,
          ]
        : [],
    );
    const summary = [
      `aigit gate: ${gate.status.toUpperCase()}`,
      `Coverage: ${gate.coverage.analyzedChangedLines}/${gate.coverage.totalChangedLines} changed lines; complete=${gate.coverage.complete}`,
      ...items.map((item) => {
        const original = item.properties.originalLocation;
        const position = original
          ? `${original.path} (${original.side}${original.range ? `:${original.range.startLine}-${original.range.endLine}` : ":file"})`
          : "global";
        return `- ${item.level}: ${markdownText(item.title)} — ${markdownText(position)} [${item.properties.reason}]\n  ${markdownText(item.message).replace(/\r?\n/g, "\n  ")}`;
      }),
      ...gate.coverage.skippedFiles.map(
        (file) =>
          `- Skipped: ${markdownText(clean(file.path))}: ${markdownText(clean(file.reason))}`,
      ),
    ].join("\n");
    return { commands, summary, findings: items };
  }

  /** Workflow commands go to stdout; summary is an injected Job Summary file sink. */
  report(
    findings: readonly Finding[],
    decision: GateDecision,
    changes: readonly FileChange[],
    sinks: { command: (text: string) => void; summary: (text: string) => void },
  ): AnnotationsReport {
    const result = this.render(findings, decision, changes);
    for (const command of result.commands) sinks.command(`${command}\n`);
    sinks.summary(result.summary);
    return result;
  }
}
