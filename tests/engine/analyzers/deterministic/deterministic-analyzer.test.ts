import { expect, it } from "vitest";
import { FindingSchema } from "../../../../src/domain/finding.js";
import { DeterministicAnalyzer } from "../../../../src/engine/analyzers/deterministic/index.js";
import { units } from "./helpers.js";

it.each(["base", "target"] as const)(
  "filters unchanged history and preserves %s anchors",
  async (side) => {
    const input = await units(
      "console.log('history');\nconst apiKey = 'sk-q7W9e2R4t6Y8u1I3o5P0a2S4';\neval(input);",
      false,
      side,
    );
    for (const unit of input)
      unit.changedRanges = [{ startLine: 3, endLine: 3 }];
    const findings = await new DeterministicAnalyzer().analyze(input);
    expect(findings).toHaveLength(1);
    expect(findings[0].location).toEqual({
      path: "src/test.ts",
      side,
      range: { startLine: 3, endLine: 3 },
    });
  },
);
it("keeps the Finding contract, inputs and output order deterministic", async () => {
  const input = await units("console.log('x'); eval(input); // TODO: fix");
  const before = JSON.stringify(input);
  const analyzer = new DeterministicAnalyzer();
  const first = await analyzer.analyze(input);
  expect(await analyzer.analyze(input)).toEqual(first);
  expect(JSON.stringify(input)).toBe(before);
  for (const finding of first) {
    expect(FindingSchema.safeParse(finding).success).toBe(true);
    expect(finding.category).toBe("deterministic");
    expect(finding).not.toHaveProperty("shouldBlock");
  }
});
it("ignores opposite-side and supporting blocks", async () => {
  const input = await units("const ok = 1;");
  input[0].context.push(
    {
      path: "src/test.ts",
      side: "base",
      range: { startLine: 1, endLine: 1 },
      content: "eval(input);",
      source: "scope",
    },
    {
      path: "src/test.ts",
      side: "target",
      range: { startLine: 1, endLine: 1 },
      content: "eval(input);",
      source: "adjacent",
    },
  );
  expect(await new DeterministicAnalyzer().analyze(input)).toEqual([]);
});
it("missing syntax degrades explicitly even for an archived scope unit", async () => {
  const input = await units("eval(input);");
  delete input[0].syntax;
  const findings = await new DeterministicAnalyzer().analyze(input);
  expect(findings[0].confidence).toBe(0.6);
  expect(findings[0].tags).toContain("lexical-fallback");
});
