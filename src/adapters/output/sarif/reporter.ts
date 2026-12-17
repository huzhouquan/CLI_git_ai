import type { FileChange } from "../../../domain/file-change.js";
import type { Finding } from "../../../domain/finding.js";
import type { ReviewResult } from "../../../domain/review-result.js";
import { compareFindings } from "../../../engine/findings/index.js";
import {
  compare,
  digest,
  readResult,
  ReportSafety,
  safeTree,
  strings,
} from "../safety.js";

export interface SarifReporterOptions {
  version?: string;
  knownSecrets?: readonly string[];
}
const level = {
  critical: "error",
  error: "error",
  warning: "warning",
  info: "note",
} as const;
export function repositoryUri(path: string): string {
  return path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

/** Local serialization only. No upload, checkout access, or API calls. */
export class SarifReporter {
  constructor(private readonly options: SarifReporterOptions = {}) {}
  render(input: ReviewResult, changes: readonly FileChange[] = []): string {
    const result = readResult(input);
    const safety = new ReportSafety(
      [
        ...strings(result),
        ...strings(changes),
        this.options.version ?? "0.1.0",
      ],
      this.options.knownSecrets,
    );
    const findings = [...result.findings].sort(compareFindings);
    const ruleIds = [...new Set(findings.map((f) => f.ruleId))].sort(compare);
    const ruleName = (id: string) =>
      safety.text(id) === id ? id : `redacted-rule-${digest(id)}`;
    const rules = ruleIds.map((id) => ({
      id: ruleName(id),
      shortDescription: { text: `aigit rule: ${ruleName(id)}` },
    }));
    const results = findings.map((finding) =>
      this.result(
        finding,
        ruleIds.indexOf(finding.ruleId),
        ruleName(finding.ruleId),
        safety,
      ),
    );
    const notifications = result.diagnostics
      .map((diagnostic) => ({
        level: diagnostic.level === "info" ? "note" : diagnostic.level,
        message: { text: safety.text(diagnostic.message) || "Diagnostic" },
        descriptor: { id: safety.text(diagnostic.code) || "diagnostic" },
      }))
      .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
    const coverage = {
      ...result.coverage,
      skippedFiles: [...result.coverage.skippedFiles].sort(
        (a, b) => compare(a.path, b.path) || compare(a.reason, b.reason),
      ),
    };
    return `${JSON.stringify(
      {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: {
                name: "aigit",
                version:
                  safety.text(this.options.version ?? "0.1.0") || "unknown",
                rules,
              },
            },
            results,
            invocations: [
              {
                executionSuccessful: result.decision.status !== "indeterminate",
                toolExecutionNotifications: notifications,
              },
            ],
            properties: safeTree(
              {
                coverage,
                gateStatus: result.decision.status,
                degradation:
                  !coverage.complete ||
                  result.decision.triggeredPolicies?.some(
                    (trigger) => trigger.policy === "degradation",
                  ) === true,
                diagnostics: [...result.diagnostics].sort((a, b) =>
                  compare(JSON.stringify(a), JSON.stringify(b)),
                ),
              },
              safety,
            ),
          },
        ],
      },
      null,
      2,
    )}\n`;
  }
  private result(
    finding: Finding,
    ruleIndex: number,
    ruleId: string,
    safety: ReportSafety,
  ) {
    const anchor = finding.location;
    const credential = /secret|credential|api[-_]?key|token/i.test(
      finding.ruleId,
    );
    const fingerprint = /^[a-f0-9]{64}$/.test(finding.fingerprint)
      ? finding.fingerprint
      : digest(finding.fingerprint);
    const properties: Record<string, unknown> = {
      source: finding.source,
      severity: finding.severity,
      confidence: finding.confidence,
      tags: finding.tags.map((tag) => safety.text(tag)).sort(compare),
    };
    const safePath = anchor ? safety.text(anchor.path) === anchor.path : false;
    if (anchor?.side === "base") {
      properties.baseAnchor = safeTree(anchor, safety);
      properties.locationOmittedReason =
        "base-side-deletion: no target location exists";
    } else if (anchor && !safePath)
      properties.locationOmittedReason = "sensitive-or-control-character-path";
    const locations =
      anchor?.side === "target" && safePath
        ? [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: repositoryUri(anchor.path),
                  uriBaseId: "%SRCROOT%",
                },
                ...(anchor.range
                  ? {
                      region: {
                        startLine: anchor.range.startLine,
                        endLine: anchor.range.endLine,
                      },
                    }
                  : {}),
              },
            },
          ]
        : undefined;
    return {
      ruleId,
      ruleIndex,
      ...(finding.risk
        ? {
            baselineState: {
              introduced: "new",
              existing: "unchanged",
              resolved: "absent",
              modified: "updated",
              uncertain: undefined,
            }[finding.risk],
          }
        : {}),
      level: level[finding.severity],
      message: {
        text: credential
          ? "Potential credential exposure. Sensitive details redacted."
          : safety.text(`${finding.title}\n${finding.message}`) || "Finding",
      },
      partialFingerprints: {
        primaryLocationLineHash: fingerprint,
        "aigitFingerprint/v1": fingerprint,
      },
      ...(locations ? { locations } : {}),
      properties,
    };
  }
}
