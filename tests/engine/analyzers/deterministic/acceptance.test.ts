import { expect, it } from "vitest";
import { analyze } from "./helpers.js";

it("fixed labeled corpus: 24 TP, 24 TN, zero FP/FN across AST and fallback", async () => {
  const positives = [
    "console.log(value);",
    "console.debug(value);",
    "debugger;",
    "// TODO: remove",
    "/* FIXME: fix */",
    "// HACK: replace",
    "eval(input);",
    "new Function(input);",
    "Function(input);",
    "const apiKey = 'sk-q7W9e2R4t6Y8u1I3o5P0a2S4';",
    "const token = 'a7B9c2D4e6F8g1H3i5J0k2L4';",
    "const key = '-----BEGIN PRIVATE KEY-----';",
  ];
  const negatives = [
    "// console.log(value);",
    "const text = 'console.log(value)';",
    "const text = 'TODO: description';",
    "const TODO = 1;",
    "const text = 'eval(input)';",
    "const evalResult = 1;",
    "const ref = eval;",
    "// new Function(input);",
    "const apiKey = 'sk-placeholder-test';",
    "const token = 'your-api-key-here';",
    "const token = '00000000';",
    "const text = /console.log()/;",
  ];
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  for (const fallback of [false, true]) {
    for (const source of positives) {
      if ((await analyze(source, fallback)).length === 1) tp++;
      else fn++;
    }
    for (const source of negatives) {
      if ((await analyze(source, fallback)).length === 0) tn++;
      else fp++;
    }
  }
  expect({ tp, tn, fp, fn }).toEqual({ tp: 24, tn: 24, fp: 0, fn: 0 });
});
