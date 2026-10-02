import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import {
  TerminalReporter,
  wrapText,
} from "../../../../src/adapters/output/terminal/reporter.js";
import { change, finding, review, syntheticKey } from "../fixtures.js";

function setup(
  tty = false,
  env: Record<string, string | undefined> = {},
  columns = 60,
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    reporter: new TerminalReporter({
      stdout: { isTTY: tty, write: (text) => stdout.push(text) },
      stderr: { write: (text) => stderr.push(text) },
      env,
      columns,
    }),
  };
}
describe("TerminalReporter", () => {
  it("redacts private key bodies split across separate diff lines", () => {
    const diff = change();
    diff.hunks[0].lines = [
      "-----BEGIN PRIVATE KEY-----",
      "SYNTHETICBODY1234567890",
      "-----END PRIVATE KEY-----",
    ].map((content, i) => ({
      kind: "addition",
      targetLine: i + 1,
      baseLine: null,
      content,
    }));
    const text = setup().reporter.render(review(), [diff]);
    expect(text).not.toContain("SYNTHETICBODY1234567890");
    expect(text).not.toContain("BEGIN PRIVATE KEY");
  });
  it("wraps English at spaces and gracefully handles invalid width settings", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(() => wrapText("text", 0)).toThrow(RangeError);
    expect(setup(false, {}, NaN).reporter.render(review())).toContain(
      "GATE PASS",
    );
  });
  it("renders a grouped Chinese finding card with target-only diff anchor", () => {
    const text = setup().reporter.render(review(), [change()]);
    expect(text).toMatchSnapshot();
    expect(text).toContain("> + 2 |   console.log('中文');");
    expect(text).not.toContain("return oldValue");
  });
  it.each(["critical", "error", "warning", "info"] as const)(
    "colors %s on TTY only",
    (severity) => {
      const text = setup(true).reporter.render(review([finding({ severity })]));
      expect(text).toContain("\u001b[");
      expect(stripVTControlCharacters(text)).toBe(
        setup(false).reporter.render(review([finding({ severity })])),
      );
      expect(text).toMatchSnapshot();
    },
  );
  it.each(["", "1", "false"])(
    "NO_COLOR presence disables color: %j",
    (NO_COLOR) => {
      expect(setup(true, { NO_COLOR }).reporter.render(review())).not.toContain(
        "\u001b",
      );
    },
  );
  it("non-TTY disables color, including FORCE_COLOR", () => {
    expect(
      setup(false, { FORCE_COLOR: "1" }).reporter.render(review()),
    ).not.toContain("\u001b");
  });
  it.each([1, 2, 4, 8, 12, 20, 40])(
    "wraps full-width text and emoji within %s columns",
    (width) => {
      const text = setup(false, {}, width).reporter.render(
        review([finding({ message: "中文😀👨‍👩‍👧‍👦e\u0301".repeat(8) })]),
      );
      for (const line of text.split("\n"))
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      expect(text).not.toContain("�");
    },
  );
  it("does not split grapheme clusters", () => {
    expect(wrapText("中😀e\u0301文", 2)).toEqual(["中", "😀", "e\u0301", "文"]);
  });
  it("renders file-level and global findings without fabricated lines", () => {
    const text = setup().reporter.render(
      review([
        finding({ location: { path: "a.ts", side: "target", range: null } }),
        finding({ fingerprint: "b".repeat(64), location: null }),
      ]),
    );
    expect(text).toMatchSnapshot();
    expect(text).toContain("file-level");
    expect(text).toContain("Global findings");
    expect(text).not.toContain("L1");
  });
  it("renders empty findings and skipped coverage reasons", () => {
    const input = review([]);
    input.coverage = {
      ...input.coverage,
      complete: false,
      analyzedFiles: 0,
      analyzedChangedLines: 0,
      skippedFiles: [{ path: "big.ts", reason: "over-budget" }],
    };
    input.decision.coverage = input.coverage;
    expect(setup().reporter.render(input)).toMatchSnapshot();
  });
  it("groups findings once per file and sorts lines", () => {
    const input = review([
      finding({
        fingerprint: "b".repeat(64),
        location: {
          path: "src/中文 100%.ts",
          side: "target",
          range: { startLine: 5, endLine: 5 },
        },
      }),
      finding(),
    ]);
    const text = setup().reporter.render(input);
    expect(text.split("src/中文 100%.ts [target]")).toHaveLength(2);
    expect(text.indexOf("L2")).toBeLessThan(text.indexOf("L5"));
  });
  it("keeps deletion snippets on base and never shows the target replacement", () => {
    const text = setup().reporter.render(
      review([
        finding({
          location: {
            path: "src/中文 100%.ts",
            side: "base",
            range: { startLine: 2, endLine: 2 },
          },
        }),
      ]),
      [change()],
    );
    expect(text).toContain("[base]");
    expect(text).toContain("> - 2 |   return oldValue;");
    expect(text).not.toContain("console.log('中文')");
  });
  it("isolates JSON stdout, diagnostics and progress stderr", () => {
    const { reporter, stdout, stderr } = setup(true);
    const input = review();
    input.diagnostics = [
      {
        code: "degraded",
        level: "warning",
        message: "Partial review",
        path: null,
      },
    ];
    reporter.progress("Reviewing...");
    reporter.write(input, { format: "json" });
    expect(JSON.parse(stdout.join(""))).toEqual(input);
    expect(stdout.join("")).not.toContain("\u001b");
    expect(stderr.join("")).toBe("Reviewing...\nwarning: Partial review\n");
  });
  it("redacts all report fields, diff snippets and terminal control sequences", () => {
    const { reporter, stdout, stderr } = setup(true);
    const input = review([
      finding({
        message: `\u001b[31mkey=${syntheticKey}\u001b[0m`,
        evidence: [syntheticKey],
      }),
    ]);
    input.diagnostics = [
      { code: "secret", level: "warning", message: syntheticKey, path: null },
    ];
    const diff = change();
    diff.hunks[0].lines[2].content = `console.log('${syntheticKey}');`;
    reporter.write(input, { changes: [diff] });
    reporter.progress(syntheticKey);
    expect(stdout.join("") + stderr.join("")).not.toContain(syntheticKey);
    expect(stdout.join("")).toContain("[REDACTED]");
    expect(
      setup().reporter.render(
        review([
          finding({
            message:
              "\u001b]8;;https://example.com\u0007click\u001b]8;;\u0007\u202Eunsafe",
          }),
        ]),
      ),
    ).not.toEqual(
      expect.stringMatching(
        new RegExp(`[${String.fromCharCode(27, 7, 0x202e)}]`, "u"),
      ),
    );
  });
  it("honors configured opaque secrets and propagates write failures", () => {
    const output: string[] = [];
    const reporter = new TerminalReporter({
      knownSecrets: ["opaque-value"],
      stdout: { write: (text) => output.push(text) },
      env: {},
    });
    reporter.write(review([finding({ message: "opaque-value" })]), {
      format: "json",
    });
    expect(output.join("")).not.toContain("opaque-value");
    expect(() =>
      new TerminalReporter({
        stdout: {
          write: () => {
            throw new Error("write failed");
          },
        },
      }).write(review()),
    ).toThrow("write failed");
  });
});
