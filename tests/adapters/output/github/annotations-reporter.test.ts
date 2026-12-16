import { describe, expect, it, vi } from "vitest";
import {
  escapeWorkflowCommand,
  GitHubAnnotationsReporter,
} from "../../../../src/adapters/output/github/index.js";
import {
  change,
  finding,
  review,
  sourceSecretFixture,
  syntheticKey,
} from "../fixtures.js";

describe("GitHubAnnotationsReporter", () => {
  const reporter = new GitHubAnnotationsReporter();
  it.each(["base", "target", "hunk"] as const)(
    "redacts source-discovered secrets from %s in commands, summaries and presentation data",
    (source) => {
      const { secret, result, changes } = sourceSecretFixture(source);
      const before = JSON.stringify({ result, changes });
      const output = reporter.render(result.findings, result.decision, changes);
      expect(output.commands).toHaveLength(1);
      expect(output.commands[0]).toContain("[REDACTED]");
      expect(output.summary).toContain("&#91;REDACTED&#93;");
      expect(JSON.stringify(output)).not.toContain(secret);
      expect(JSON.stringify({ result, changes })).toBe(before);
    },
  );

  it.each([
    ["critical", "error"],
    ["error", "error"],
    ["warning", "warning"],
    ["info", "notice"],
  ] as const)("maps %s to %s", (severity, level) => {
    const result = review([finding({ severity })]);
    const output = reporter.render(result.findings, result.decision, [
      change(),
    ]);
    expect(output.commands[0]).toMatch(
      new RegExp(`^::${level} file=src/中文 100%25.ts,line=2,endLine=2,title=`),
    );
  });
  it("encodes all five reserved characters once", () => {
    expect(escapeWorkflowCommand("%,:\r\n::set-output")).toBe(
      "%25%2C%3A%0D%0A%3A%3Aset-output",
    );
  });
  it("prevents commands injected via message, title or path", () => {
    const attack = "evil%,:\r\n::set-output name=owned::yes";
    const file = change();
    file.targetPath = `src/${attack}.ts`;
    const result = review([
      finding({
        title: attack,
        message: attack,
        evidence: [],
        remediation: null,
        location: {
          path: file.targetPath,
          side: "target",
          range: { startLine: 2, endLine: 2 },
        },
      }),
    ]);
    const command = reporter.render(result.findings, result.decision, [file])
      .commands[0];
    expect(command).not.toMatch(/[\r\n]/);
    expect(command.match(/::/g)).toHaveLength(2);
    expect(command).toContain(escapeWorkflowCommand(attack));
    expect(command).not.toContain("::set-output");
  });
  it.each([
    "base",
    "file",
    "global",
    "context",
    "outside",
    "mixed-range",
  ] as const)("falls back for %s without invented target lines", (kind) => {
    const item = finding();
    if (kind === "global") item.location = null;
    else
      item.location = {
        path: change().targetPath ?? "",
        side: kind === "base" ? "base" : "target",
        range:
          kind === "file"
            ? null
            : {
                startLine: kind === "context" ? 1 : kind === "outside" ? 10 : 2,
                endLine:
                  kind === "context"
                    ? 1
                    : kind === "outside"
                      ? 10
                      : kind === "mixed-range"
                        ? 3
                        : 2,
              },
      };
    const result = review([item]);
    const output = reporter.render(result.findings, result.decision, [
      change(),
    ]);
    expect(output.commands).toEqual([]);
    expect(output.findings[0].anchor).toBeUndefined();
    expect(output.findings[0].properties.originalLocation).toEqual(
      item.location,
    );
    if (kind === "base")
      expect(output.findings[0].properties.reason).toBe(
        "base-side-deletion-context",
      );
    expect(output.summary).toContain(item.title);
  });
  it("redacts credentials across commands, properties and summary", () => {
    const result = review([
      finding({
        title: syntheticKey,
        message: `token=${syntheticKey}`,
        evidence: [syntheticKey],
      }),
    ]);
    const output = reporter.render(result.findings, result.decision, [
      change(),
    ]);
    expect(JSON.stringify(output)).not.toContain(syntheticKey);
    expect(output.commands[0]).toContain("[REDACTED]");
  });
  it("supports no findings, multiple findings and stable ordering", () => {
    const empty = review([]);
    expect(reporter.render([], empty.decision, []).commands).toEqual([]);
    const items = [
      finding(),
      finding({ title: "另一个发现", fingerprint: "b".repeat(64) }),
    ];
    const decision = review(items).decision;
    expect(reporter.render(items, decision, [change()])).toEqual(
      reporter.render([...items].reverse(), decision, [change()]),
    );
  });
  it("writes only commands to the command sink and fallback to summary", () => {
    const result = review([
      finding(),
      finding({ location: null, fingerprint: "b".repeat(64) }),
    ]);
    const command = vi.fn();
    const summary = vi.fn();
    reporter.report(result.findings, result.decision, [change()], {
      command,
      summary,
    });
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0][0]).toMatch(/^::warning .*\n$/);
    expect(summary).toHaveBeenCalledTimes(1);
    expect(summary.mock.calls[0][0]).toContain("global");
  });
});
