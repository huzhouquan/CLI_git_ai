import type { ReviewUnit } from "../domain/review-unit.js";

/** Counts are nonnegative safe integers. Supports local and asynchronous counters. */
export interface TokenCounterPort {
  countTokens(text: string): Promise<number> | number;
  countUnitTokens(unit: ReviewUnit): Promise<number> | number;
}

/**
 * Default fallback: ceil(UTF-16 code units / 4), including whitespace.
 * This is a rough estimate, not a tokenizer or a guaranteed upper bound;
 * non-English source can be underestimated. Empty text costs zero.
 * Unit estimates count the full JSON representation, including metadata and
 * context. Model-specific messages, system instructions and output reserves
 * are excluded: planners must count the final request separately.
 */
export class CharacterTokenCounter implements TokenCounterPort {
  countTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  countUnitTokens(unit: ReviewUnit): number {
    return this.countTokens(JSON.stringify(unit));
  }
}
