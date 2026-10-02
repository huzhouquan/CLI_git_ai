import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FindingSchema } from "../../../src/domain/finding.js";
import {
  FindingNormalizationError,
  generateFindingFingerprint,
  normalizeFinding,
} from "../../../src/engine/findings/index.js";
import { context, location, raw } from "./fixtures.js";

describe("normalizeFinding", () => {
  it("normalizes supported representations and remains schema-valid/idempotent", () => {
    const finding = normalizeFinding(
      {
        ...raw(),
        id: undefined,
        fingerprint: undefined,
        source: " LLM ",
        category: " CORRECTNESS ",
        severity: " WARNING ",
        confidence: "0.80",
        title: " Return\r\n value\t is lost ",
        message: " Check   the return path ",
        evidence: ["return\tresult", "return result"],
        tags: ["z", " a ", "a"],
        remediation: " ",
        location: {
          path: "./src//main.ts",
          side: " TARGET ",
          range: { startLine: "10" },
        },
      },
      context,
    );
    expect(FindingSchema.safeParse(finding).success).toBe(true);
    expect(finding).toMatchObject({
      source: "llm",
      category: "correctness",
      severity: "warning",
      confidence: 0.8,
      title: raw().title,
      evidence: ["return result"],
      tags: ["a", "z"],
      remediation: null,
    });
    expect(finding.location).toEqual(raw().location);
    expect(normalizeFinding(finding, context)).toEqual(finding);
    expect(finding.id).toBe(`finding:${finding.fingerprint}`);
  });

  it("converts Windows separators only with explicit provenance", () => {
    const input = raw({
      location: { ...location, path: ".\\src\\main.ts" },
    });
    expect(() => normalizeFinding(input, context)).toThrow(
      FindingNormalizationError,
    );
    expect(
      normalizeFinding(input, { ...context, pathFormat: "windows" }).location
        ?.path,
    ).toBe("src/main.ts");
  });
  it.each([
    "/src/main.ts",
    "C:/src/main.ts",
    "C:main.ts",
    "\\\\host\\share",
    "../main.ts",
    "src/../main.ts",
    "src/\0main.ts",
    "",
  ])("rejects unsafe path %j", (path) => {
    expect(() =>
      normalizeFinding(raw({ location: { ...location, path } }), {
        ...context,
        pathFormat: "windows",
      }),
    ).toThrow(FindingNormalizationError);
  });
  it("preserves Unicode, percent signs, case and spaces in real repository filenames", () => {
    const path = "目录/ A%20.ts ";
    const local = { units: [{ ...context.units[0], path }] };
    expect(
      normalizeFinding(raw({ location: { ...location, path } }), local).location
        ?.path,
    ).toBe(path);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, "0", "1e1", true])(
    "rejects invalid line %j",
    (startLine) => {
      expect(() =>
        normalizeFinding(
          {
            ...raw(),
            location: { ...raw().location, range: { startLine, endLine: 10 } },
          },
          context,
        ),
      ).toThrow(FindingNormalizationError);
    },
  );
  it("rejects reversed intervals instead of swapping coordinates", () => {
    expect(() =>
      normalizeFinding(
        raw({
          location: {
            ...location,
            range: { startLine: 12, endLine: 10 },
          },
        }),
        context,
      ),
    ).toThrow(FindingNormalizationError);
  });
  it.each([
    { severity: "fatal" },
    { category: "other" },
    { confidence: -0.1 },
    { confidence: 1.1 },
    { confidence: NaN },
    { title: " " },
    { evidence: [" "] },
    { shouldBlock: true },
  ])("rejects invalid fields and policy injection %#", (patch) => {
    expect(() => normalizeFinding({ ...raw(), ...patch }, context)).toThrow(
      FindingNormalizationError,
    );
  });
  it("rejects nested unknown fields rather than silently stripping them", () => {
    expect(() =>
      normalizeFinding(
        { ...raw(), location: { ...raw().location, shouldBlock: true } },
        context,
      ),
    ).toThrow(FindingNormalizationError);
  });

  it("preserves target additions and base deletions independently", () => {
    expect(normalizeFinding(raw(), context).location?.side).toBe("target");
    const base = raw({
      reviewUnitId: "base-unit",
      location: {
        path: "src/main.ts",
        side: "base",
        range: { startLine: 20, endLine: 21 },
      },
    });
    expect(normalizeFinding(base, context).location).toEqual(base.location);
    expect(() =>
      normalizeFinding(
        { ...base, location: { ...base.location, side: "target" } },
        context,
      ),
    ).toThrow(/unknown-anchor/);
    expect(() =>
      normalizeFinding(
        raw({ location: { ...location, side: "base" } }),
        context,
      ),
    ).toThrow(/unknown-anchor/);
  });
  it("does not accept an unchanged same-number line without an explicit unit ID", () => {
    expect(() =>
      normalizeFinding(
        raw({
          reviewUnitId: null,
          location: {
            path: "src/main.ts",
            side: "target",
            range: { startLine: 20, endLine: 20 },
          },
        }),
        context,
      ),
    ).toThrow(/outside-changed-lines/);
  });
  it.each([
    { startLine: 9, endLine: 10 },
    { startLine: 14, endLine: 16 },
    { startLine: 19, endLine: 19 },
  ])("rejects historical lines and gaps: %j", (range) => {
    expect(() =>
      normalizeFinding(raw({ location: { ...location, range } }), context),
    ).toThrow(/outside-changed-lines/);
  });
  it("accepts adjoining changed ranges without expanding or fabricating the location", () => {
    const local = {
      units: [
        {
          ...context.units[0],
          changedRanges: [
            { startLine: 12, endLine: 14 },
            { startLine: 10, endLine: 11 },
          ],
        },
      ],
    };
    const input = raw({
      location: { ...location, range: { startLine: 10, endLine: 14 } },
    });
    expect(normalizeFinding(input, local).location).toEqual(input.location);
  });
  it("requires anchoring context and a matching unit", () => {
    expect(() => normalizeFinding(raw())).toThrow(/unknown-anchor/);
    expect(() =>
      normalizeFinding(raw({ reviewUnitId: "unknown" }), context),
    ).toThrow(/unknown-anchor/);
    expect(() =>
      normalizeFinding(raw(), { units: [context.units[0], context.units[0]] }),
    ).toThrow(/invalid-context/);
  });
  it("keeps a renamed base path instead of projecting it to the target path", () => {
    const local = {
      units: [
        { ...context.units[1], path: "src/old.ts" },
        { ...context.units[0], path: "src/new.ts" },
      ],
    };
    const input = raw({
      reviewUnitId: "base-unit",
      location: {
        path: "src/old.ts",
        side: "base",
        range: { startLine: 20, endLine: 20 },
      },
    });
    expect(normalizeFinding(input, local).location).toEqual(input.location);
    expect(() =>
      normalizeFinding(
        { ...input, location: { ...input.location, path: "src/new.ts" } },
        local,
      ),
    ).toThrow(/unknown-anchor/);
  });
  it("keeps file-level and absent/global anchors without inventing line 1", () => {
    const file = normalizeFinding(
      { ...raw(), location: { path: "src/main.ts", side: "target" } },
      context,
    );
    expect(file.location?.range).toBeNull();
    const global = normalizeFinding({
      ...raw(),
      location: undefined,
      reviewUnitId: undefined,
    });
    expect(global.location).toBeNull();
    expect(global.reviewUnitId).toBeNull();
    expect(global.fingerprint).not.toBe(file.fingerprint);
  });
  it("does not mutate inputs or expose evidence in validation errors", () => {
    const input = raw({
      evidence: ["synthetic-sensitive-value"],
      confidence: 9,
    });
    const before = JSON.stringify({ input, context });
    try {
      normalizeFinding(input, context);
    } catch (error) {
      expect(String(error)).not.toContain("synthetic-sensitive-value");
    }
    expect(JSON.stringify({ input, context })).toBe(before);
  });
});

describe("generateFindingFingerprint", () => {
  it("uses a versioned, unambiguous SHA-256 identity tuple", () => {
    const input = raw();
    const expected = createHash("sha256")
      .update(
        JSON.stringify([
          "finding:v1",
          "logic-return",
          "src/main.ts",
          "target",
          10,
          10,
          input.title,
          input.evidence,
        ]),
      )
      .digest("hex");
    expect(generateFindingFingerprint(input)).toBe(expected);
    expect(expected).toMatch(/^[a-f0-9]{64}$/);
  });
  it("ignores whitespace, evidence ordering/duplicates and analyzer metadata", () => {
    const a = raw({
      evidence: [" first\r\n sample ", "second sample", "first sample"],
    });
    const b = raw({
      source: "deterministic",
      severity: "critical",
      confidence: 1,
      title: " Return\tvalue  is lost ",
      evidence: ["second\tsample", "first sample"],
      id: "other",
      fingerprint: "spoof",
      tags: ["other"],
      reviewUnitId: null,
    });
    expect(generateFindingFingerprint(a)).toBe(generateFindingFingerprint(b));
    expect(normalizeFinding(a, context).fingerprint).toBe(
      normalizeFinding(b, context).fingerprint,
    );
  });
  it.each([
    { ruleId: "another-rule" },
    { title: "Different defect" },
    { evidence: ["different"] },
    { location: null },
    {
      location: {
        path: "src/main.ts",
        side: "base" as const,
        range: { startLine: 10, endLine: 10 },
      },
    },
    {
      location: {
        path: "src/other.ts",
        side: "target" as const,
        range: { startLine: 10, endLine: 10 },
      },
    },
    {
      location: {
        path: "src/main.ts",
        side: "target" as const,
        range: { startLine: 10, endLine: 11 },
      },
    },
  ])("distinguishes identity dimension %#", (patch) => {
    expect(generateFindingFingerprint(raw(patch))).not.toBe(
      generateFindingFingerprint(raw()),
    );
  });
});
