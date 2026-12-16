import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { default as formatsModule } from "ajv-formats";
import { describe, expect, it, vi } from "vitest";
import { SarifReporter } from "../../../../src/adapters/output/sarif/reporter.js";
import {
  finding,
  review,
  sourceSecretFixture,
  syntheticKey,
} from "../fixtures.js";

const ajv = new Ajv({ strict: false, allErrors: true });
const addFormats = formatsModule as unknown as (ajv: Ajv) => void;
addFormats(ajv);
const schema = JSON.parse(
  readFileSync(
    new URL("./fixtures/sarif-schema-2.1.0.json", import.meta.url),
    "utf8",
  ),
);
const validate = ajv.compile(schema);
const reporter = new SarifReporter();

describe("SarifReporter", () => {
  it.each(["base", "target", "hunk"] as const)(
    "redacts ordinary findings using secrets discovered in the %s source",
    (source) => {
      const { secret, result, changes } = sourceSecretFixture(source);
      const output = reporter.render(result, changes);
      expect(output).not.toContain(secret);
      expect(output).toContain("[REDACTED]");
      expect(
        validate(JSON.parse(output)),
        JSON.stringify(validate.errors),
      ).toBe(true);
    },
  );

  it.each([
    "AKIAZ9Q7W5E3R1T8Y6U4",
    "ghp_Q7w9E2r4T6y8U1i3O5p0A2s4",
    "xoxb-1234567890-abcdefghijk",
    "eyJabc.defghi.jklmnop",
    "password=Ab7xY9pQr2N4z6F8kLm3V5wS",
  ])("masks synthetic credential family %#", (key) => {
    const output = reporter.render(review([finding({ message: key })]));
    expect(output).not.toContain(key);
    expect(output).toContain("[REDACTED]");
    expect(validate(JSON.parse(output))).toBe(true);
  });
  it("redacts caller-supplied opaque keys and masks all secret-rule prose", () => {
    const output = new SarifReporter({
      knownSecrets: ["opaque-key-value"],
    }).render(review([finding({ message: "opaque-key-value" })]));
    expect(output).not.toContain("opaque-key-value");
    const secret = reporter.render(
      review([
        finding({
          ruleId: "secret-rule",
          message: "unrecognized-sensitive-content",
          title: "unrecognized-sensitive-content",
        }),
      ]),
    );
    expect(secret).not.toContain("unrecognized-sensitive-content");
  });
  it("validates against the full pinned offline SARIF 2.1.0 schema", () => {
    const output = JSON.parse(reporter.render(review()));
    expect(validate(output), JSON.stringify(validate.errors)).toBe(true);
    expect(output.$schema).toBe(
      "https://json.schemastore.org/sarif-2.1.0.json",
    );
    expect(output.version).toBe("2.1.0");
    expect(output.runs[0].tool.driver).toMatchObject({
      name: "aigit",
      version: "0.1.0",
    });
    expect(output).toMatchSnapshot();
  });
  it.each([
    ["critical", "error"],
    ["error", "error"],
    ["warning", "warning"],
    ["info", "note"],
  ] as const)("maps %s to %s", (severity, level) => {
    const output = JSON.parse(reporter.render(review([finding({ severity })])));
    expect(output.runs[0].results[0].level).toBe(level);
    expect(validate(output), JSON.stringify(validate.errors)).toBe(true);
  });
  it("URI-encodes each segment preserving percent, Unicode, spaces and punctuation", () => {
    const path = "目录/a %20#?(').ts";
    const output = JSON.parse(
      reporter.render(
        review([
          finding({
            location: {
              path,
              side: "target",
              range: { startLine: 2, endLine: 4 },
            },
          }),
        ]),
      ),
    );
    const physical = output.runs[0].results[0].locations[0].physicalLocation;
    expect(physical.artifactLocation.uri).toBe(
      "%E7%9B%AE%E5%BD%95/a%20%2520%23%3F%28%27%29.ts",
    );
    expect(decodeURIComponent(physical.artifactLocation.uri)).toBe(path);
    expect(physical.region).toEqual({ startLine: 2, endLine: 4 });
    expect(validate(output)).toBe(true);
  });
  it("does not anchor base deletions to target and retains original coordinates in properties", () => {
    const location = {
      path: "old.ts",
      side: "base" as const,
      range: { startLine: 20, endLine: 22 },
    };
    const output = JSON.parse(reporter.render(review([finding({ location })])));
    const result = output.runs[0].results[0];
    expect(result).not.toHaveProperty("locations");
    expect(result.properties.baseAnchor).toEqual(location);
    expect(result.properties.locationOmittedReason).toContain(
      "base-side-deletion",
    );
    expect(validate(output)).toBe(true);
  });
  it("keeps file-level and global findings without fabricated regions", () => {
    const output = JSON.parse(
      reporter.render(
        review([
          finding({ location: null }),
          finding({
            fingerprint: "b".repeat(64),
            location: { path: "file.ts", side: "target", range: null },
          }),
        ]),
      ),
    );
    expect(
      output.runs[0].results[0].locations[0].physicalLocation,
    ).not.toHaveProperty("region");
    expect(output.runs[0].results[1]).not.toHaveProperty("locations");
    expect(validate(output)).toBe(true);
  });
  it("uses sorted rule directories and consistent ruleIndex references", () => {
    const input = review([
      finding({ ruleId: "z-rule" }),
      finding({ ruleId: "a-rule", fingerprint: "b".repeat(64) }),
      finding({ ruleId: "z-rule", fingerprint: "c".repeat(64) }),
    ]);
    const run = JSON.parse(reporter.render(input)).runs[0];
    expect(
      run.tool.driver.rules.map((rule: { id: string }) => rule.id),
    ).toEqual(["a-rule", "z-rule"]);
    for (const result of run.results)
      expect(run.tool.driver.rules[result.ruleIndex].id).toBe(result.ruleId);
    expect(
      reporter.render({ ...input, findings: [...input.findings].reverse() }),
    ).toBe(reporter.render(input));
  });
  it("preserves M4.2 fingerprint in GitHub and aigit fingerprint fields", () => {
    const first = reporter.render(review());
    expect(reporter.render(review())).toBe(first);
    expect(JSON.parse(first).runs[0].results[0].partialFingerprints).toEqual({
      primaryLocationLineHash: finding().fingerprint,
      "aigitFingerprint/v1": finding().fingerprint,
    });
  });
  it("records coverage/degradation and diagnostics without changing the gate", () => {
    const input = review();
    input.coverage = {
      ...input.coverage,
      complete: false,
      analyzedFiles: 0,
      analyzedChangedLines: 0,
      skippedFiles: [{ path: "large.ts", reason: "over-budget" }],
    };
    input.decision.coverage = input.coverage;
    input.diagnostics = [
      {
        code: "over-budget",
        level: "warning",
        message: "Partial analysis",
        path: "large.ts",
      },
    ];
    const run = JSON.parse(reporter.render(input)).runs[0];
    expect(run.properties.degradation).toBe(true);
    expect(run.properties.coverage).toEqual(input.coverage);
    expect(run.properties.gateStatus).toBe(input.decision.status);
    expect(run.invocations[0].toolExecutionNotifications[0].message.text).toBe(
      "Partial analysis",
    );
    expect(validate(JSON.parse(reporter.render(input)))).toBe(true);
  });
  it("redacts keys across prose, metadata, private key bodies and diagnostics", () => {
    const pem =
      "-----BEGIN PRIVATE KEY-----\nSYNTHETICPRIVATEBODY123456\n-----END PRIVATE KEY-----";
    const input = review([
      finding({
        title: syntheticKey,
        message: `\u001b[31m${syntheticKey}\u001b[0m`,
        evidence: [pem],
        tags: [syntheticKey],
      }),
    ]);
    input.diagnostics = [
      { code: "credential", level: "warning", message: pem, path: null },
    ];
    const output = reporter.render(input);
    expect(output).not.toContain(syntheticKey);
    expect(output).not.toContain("SYNTHETICPRIVATEBODY");
    expect(output).not.toContain("\\u001b");
    expect(output).not.toContain("\u001b");
    expect(validate(JSON.parse(output))).toBe(true);
  });
  it("discovers generic assignments and redacts bare occurrences elsewhere", () => {
    const key = "Ab7xY9pQr2N4z6F8kLm3V5wS";
    const input = review([
      finding({ title: key, message: `api_key='${key}'`, evidence: [key] }),
    ]);
    expect(reporter.render(input)).not.toContain(key);
  });
  it("omits a secret-bearing path and masks sensitive rule IDs", () => {
    const input = review([
      finding({
        ruleId: syntheticKey,
        location: {
          path: `${syntheticKey}/file.ts`,
          side: "target",
          range: { startLine: 1, endLine: 1 },
        },
      }),
    ]);
    const output = reporter.render(input);
    const run = JSON.parse(output).runs[0];
    expect(output).not.toContain(syntheticKey);
    expect(run.results[0]).not.toHaveProperty("locations");
    expect(run.tool.driver.rules[0].id).toBe(run.results[0].ruleId);
    expect(validate(JSON.parse(output))).toBe(true);
  });
  it("is offline, does not mutate input and supports empty results", () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("network forbidden"));
    try {
      const input = review([]);
      const before = JSON.stringify(input);
      const output = JSON.parse(reporter.render(input));
      expect(output.runs[0].results).toEqual([]);
      expect(output.runs[0].tool.driver.rules).toEqual([]);
      expect(validate(output)).toBe(true);
      expect(JSON.stringify(input)).toBe(before);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
  it("validates the committed minimal upload fixture, and rejects corrupted SARIF", () => {
    const fixture = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("./fixtures/minimal.sarif", import.meta.url)),
        "utf8",
      ),
    );
    expect(validate(fixture), JSON.stringify(validate.errors)).toBe(true);
    const broken = structuredClone(fixture);
    broken.runs[0].results[0].locations[0].physicalLocation.region.startLine = 0;
    expect(validate(broken)).toBe(false);
    expect(validate({ ...fixture, version: "2.0.0" })).toBe(false);
  });
});
