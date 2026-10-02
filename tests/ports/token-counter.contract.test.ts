import { describe, expect, it } from "vitest";
import {
  CharacterTokenCounter,
  type TokenCounterPort,
} from "../../src/ports/index.js";
import { reviewUnit } from "./fixtures.js";

describe("CharacterTokenCounter fallback", () => {
  it.each([
    ["", 0],
    ["a", 1],
    ["abcd", 1],
    ["abcde", 2],
    ["        ", 2],
    ["\r\n\t\0", 1],
    ["中文字符测试", 2],
    ["😀😀😀", 2],
  ])("estimates UTF-16 text %j as %i tokens", (text, expected) => {
    expect(new CharacterTokenCounter().countTokens(text)).toBe(expected);
  });

  it("handles very large text without truncation or integer overflow", () => {
    const text = "x".repeat(10_000_001);
    const count = new CharacterTokenCounter().countTokens(text);
    expect(count).toBe(2_500_001);
    expect(Number.isSafeInteger(count)).toBe(true);
  });

  it("counts serialized metadata, all context and escaping without mutating the unit", () => {
    const unit = reviewUnit('"中文"\n\\');
    unit.context.push({
      ...unit.context[0],
      source: "imports",
      content: "import x;",
    });
    unit.budget = {
      priority: 1,
      estimatedTokens: 999,
      truncated: false,
      omittedContextKinds: [],
    };
    const snapshot = structuredClone(unit);
    const counter = new CharacterTokenCounter();
    expect(counter.countUnitTokens(unit)).toBe(
      counter.countTokens(JSON.stringify(unit)),
    );
    expect(counter.countUnitTokens(unit)).toBeGreaterThan(
      counter.countTokens(unit.context[0].content),
    );
    expect(unit).toEqual(snapshot);
  });

  it("counts metadata even when there is no context", () => {
    const unit = reviewUnit("");
    unit.context = [];
    const counter = new CharacterTokenCounter();
    expect(counter.countUnitTokens(unit)).toBeGreaterThan(0);
    expect(counter.countUnitTokens(unit)).toBe(
      Math.ceil(JSON.stringify(unit).length / 4),
    );
  });

  it.each([false, true])(
    "supports a substitutable counter with async=%s",
    async (asynchronous) => {
      const fallback = new CharacterTokenCounter();
      const port: TokenCounterPort = asynchronous
        ? {
            async countTokens(text) {
              return fallback.countTokens(text);
            },
            async countUnitTokens(unit) {
              return fallback.countUnitTokens(unit);
            },
          }
        : fallback;
      for (const text of ["", "abcde", "中".repeat(1_000_001)]) {
        expect(await port.countTokens(text)).toBe(fallback.countTokens(text));
        expect(await port.countUnitTokens(reviewUnit(text))).toBe(
          fallback.countUnitTokens(reviewUnit(text)),
        );
      }
    },
  );
});
