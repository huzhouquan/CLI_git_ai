import { describe, expect, it } from "vitest";
import { analyze } from "./helpers.js";

describe.each([false, true])("dangerous API fallback=%s", (fallback) => {
  it.each([
    "eval(input);",
    "new Function('return 1');",
    "Function(input);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source-code fixture, not interpolation
    "const x = `value ${eval(input)}`;",
  ])("detects %s", async (source) => {
    const findings = await analyze(source, fallback);
    expect(findings).toHaveLength(1);
    expect(findings[0].ruleId).toBe("dangerous-api-rule");
    expect(findings[0].confidence).toBe(fallback ? 0.6 : 1);
  });
  it.each([
    "const evalResult = 1;",
    "const text = 'eval(input)';",
    "// eval(input)",
    "const ref = eval;",
    "function eval(value) { return value; }",
    "object.eval(input);",
    "const x = /eval(input)/;",
  ])("suppresses %s", async (source) => {
    expect(await analyze(source, fallback)).toEqual([]);
  });
});
it("AST matches qualified globals", async () => {
  expect(await analyze("globalThis.eval(input);")).toHaveLength(1);
});
