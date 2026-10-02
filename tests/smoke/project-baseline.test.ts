import assert from "node:assert/strict";
import { expect, expectTypeOf, test } from "vitest";
import * as cli from "../../src/app/cli/main.js";

test("supports TypeScript, native assertions, and ESM imports", () => {
  const baseline: { runtime: string; esm: boolean } = {
    runtime: "node",
    esm: true,
  };

  expectTypeOf(baseline).toEqualTypeOf<{ runtime: string; esm: boolean }>();
  assert.equal(baseline.runtime, "node");
  expect(baseline.esm).toBe(true);
  expect(Object.keys(cli)).toEqual([]);
  expect(import.meta.url).toMatch(/^file:/);
});
