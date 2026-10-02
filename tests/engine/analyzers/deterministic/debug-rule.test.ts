import { describe, expect, it } from "vitest";
import { analyze } from "./helpers.js";

describe.each([false, true])("debug rule fallback=%s", (fallback) => {
  it.each([
    "console.log('hello');",
    "debugger;",
    "// TODO: clean up",
    "/* FIXME: repair */",
    "// HACK: temporary",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source-code fixture, not interpolation
    "const x = `text ${console.log('value')}`;",
  ])("detects %s", async (source) => {
    const findings = await analyze(source, fallback);
    expect(findings).toHaveLength(1);
    expect(findings[0].ruleId).toBe("debug-rule");
    expect(findings[0].confidence).toBe(fallback ? 0.6 : 1);
  });
  it.each([
    "// console.log('hello');",
    "const x = 'console.log() TODO:';",
    "const TODO = 1;",
    "const x = `console.log() TODO:`;",
    "const x = /console.log()/;",
    "const x = { debugger: true };",
    "function log() {}",
    "console['lo g']('x');",
  ])("suppresses %s", async (source) => {
    expect(await analyze(source, fallback)).toEqual([]);
  });
  it("locates Chinese and CRLF comments without source echo", async () => {
    const findings = await analyze(
      'const 中文 = "文本";\r\n// TODO: 修复\r\nconsole.log(中文);',
      fallback,
    );
    expect(findings.map((f) => f.location?.range?.startLine)).toEqual([2, 3]);
  });
});
it.each([
  "console['log']('x');",
  "console?.log('x');",
  "console.log?.('x');",
  "console /* explanation */ .log('x');",
])("AST detects computed/optional calls: %s", async (source) => {
  expect(await analyze(source)).toHaveLength(1);
});
