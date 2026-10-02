import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { Finding } from "../../src/domain/finding.js";
import type { ReviewUnit } from "../../src/domain/review-unit.js";
import {
  type AnalyzerPort,
  AuthenticationError,
  ContextWindowExceededError,
  InvalidModelResponseError,
  ModelCancelledError,
  ModelTimeoutError,
  NetworkUnavailableError,
  RateLimitExceededError,
  type ReviewOptions,
  SemanticReviewError,
  type SemanticReviewerPort,
  type SemanticReviewResponse,
} from "../../src/ports/index.js";
import { reviewUnit } from "./fixtures.js";

type MockFailure =
  | "auth"
  | "throttle"
  | "context"
  | "timeout"
  | "offline"
  | "bad-json";

// Deliberately fictional provider vocabulary. Mapping belongs to adapters, not ports.
function translateFailure(failure: MockFailure): SemanticReviewError {
  switch (failure) {
    case "auth":
      return new AuthenticationError();
    case "throttle":
      return new RateLimitExceededError("Model rate limit exceeded", 1500);
    case "context":
      return new ContextWindowExceededError();
    case "timeout":
      return new ModelTimeoutError();
    case "offline":
      return new NetworkUnavailableError();
    case "bad-json":
      return new InvalidModelResponseError();
  }
}

class MockAdapter implements SemanticReviewerPort {
  readonly calls: { units: readonly ReviewUnit[]; options: ReviewOptions }[] =
    [];

  constructor(
    private readonly response: SemanticReviewResponse,
    private readonly failure?: MockFailure,
  ) {}

  async review(
    units: readonly ReviewUnit[],
    options: ReviewOptions,
  ): Promise<SemanticReviewResponse> {
    if (options.signal?.aborted) throw new ModelCancelledError();
    this.calls.push({ units, options });
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(work);
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        cleanup();
        reject(new ModelCancelledError());
      };
      const work = setTimeout(() => {
        cleanup();
        if (this.failure) reject(translateFailure(this.failure));
        else resolve();
      }, 20);
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (options.timeoutMs !== undefined) {
        timeout = setTimeout(() => {
          cleanup();
          reject(new ModelTimeoutError());
        }, options.timeoutMs);
      }
    });
    return { ...this.response, latencyMs: Date.now() - started };
  }
}

function response(): SemanticReviewResponse {
  return {
    // Invalid candidates intentionally survive the model boundary unchanged.
    rawFindings: [{ title: "candidate", confidence: "unvalidated" }, null, 42],
    usage: {
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
      cachedPromptTokens: 4,
      reasoningTokens: 2,
    },
    latencyMs: 0,
  };
}

afterEach(() => vi.useRealTimers());

describe("SemanticReviewerPort contract", () => {
  it("accepts readonly units/options and preserves raw output and actual usage", async () => {
    vi.useFakeTimers();
    const input = Object.freeze([reviewUnit()]);
    const snapshot = structuredClone(input);
    const controller = new AbortController();
    const options = Object.freeze({
      signal: controller.signal,
      timeoutMs: 100,
      model: "mock-model",
      temperature: 0,
    });
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const output = response();
    const adapter = new MockAdapter(output);
    const port: SemanticReviewerPort = adapter;
    const pending = port.review(input, options);
    await vi.advanceTimersByTimeAsync(20);
    const result = await pending;
    expect(adapter.calls).toEqual([{ units: input, options }]);
    expect(input).toEqual(snapshot);
    expect(result.rawFindings).toBe(output.rawFindings);
    expect(result.usage).toEqual(output.usage);
    expect(result.latencyMs).toBe(20);
    expect(remove).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    controller.abort();
    expect(result.rawFindings).toBe(output.rawFindings);
  });

  it("supports empty batches/default options and does not invent missing usage", async () => {
    vi.useFakeTimers();
    const output = {
      rawFindings: [],
      usage: { promptTokens: null, completionTokens: null, totalTokens: null },
      latencyMs: 0,
    } satisfies SemanticReviewResponse;
    const pending = new MockAdapter(output).review([], {});
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ...output, latencyMs: 20 });
  });

  it("rejects an already aborted signal before submitting work", async () => {
    const adapter = new MockAdapter(response());
    const signal = AbortSignal.abort("user cancellation");
    await expect(adapter.review([], { signal })).rejects.toBeInstanceOf(
      ModelCancelledError,
    );
    expect(adapter.calls).toEqual([]);
  });

  it.each(["cancel", "timeout"] as const)(
    "classifies active %s and releases resources",
    async (mode) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const pending = new MockAdapter(response()).review([reviewUnit()], {
        signal: controller.signal,
        timeoutMs: 10,
      });
      const assertion = expect(pending).rejects.toBeInstanceOf(
        mode === "cancel" ? ModelCancelledError : ModelTimeoutError,
      );
      if (mode === "cancel") controller.abort();
      else await vi.advanceTimersByTimeAsync(10);
      await assertion;
      expect(remove).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["auth", AuthenticationError, "authentication"],
    ["throttle", RateLimitExceededError, "rate-limit-exceeded"],
    ["context", ContextWindowExceededError, "context-window-exceeded"],
    ["timeout", ModelTimeoutError, "model-timeout"],
    ["offline", NetworkUnavailableError, "network-unavailable"],
    ["bad-json", InvalidModelResponseError, "invalid-model-response"],
  ] as const)(
    "maps %s to a catchable provider-independent error",
    async (failure, ErrorClass, code) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const port: SemanticReviewerPort = new MockAdapter(response(), failure);
      const caught = port
        .review([], { signal: controller.signal, timeoutMs: 100 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20);
      const error = await caught;
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(SemanticReviewError);
      expect(error).toBeInstanceOf(ErrorClass);
      expect(error).toMatchObject({ code, name: ErrorClass.name });
      expect(remove).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      if (error instanceof RateLimitExceededError)
        expect(error.retryAfterMs).toBe(1500);
    },
  );

  it("keeps cancellation distinct from timeout in the common hierarchy", () => {
    const error = new ModelCancelledError();
    expect(error).toBeInstanceOf(SemanticReviewError);
    expect(error).not.toBeInstanceOf(ModelTimeoutError);
    expect(error.code).toBe("model-cancelled");
  });

  it("distinguishes absent retry advice from immediate retry", () => {
    expect(new RateLimitExceededError().retryAfterMs).toBeNull();
    expect(new RateLimitExceededError(undefined, 0).retryAfterMs).toBe(0);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid retry advice %s",
    (delay) => {
      expect(() => new RateLimitExceededError(undefined, delay)).toThrow(
        RangeError,
      );
    },
  );

  it.each(["deterministic", "semantic"] as const)(
    "shares the AnalyzerPort contract with %s analyzers",
    async (category) => {
      const analyzer: AnalyzerPort = {
        id: `mock-${category}`,
        category,
        async analyze(_units) {
          return [];
        },
      };
      expectTypeOf(analyzer.analyze)
        .parameter(0)
        .toEqualTypeOf<readonly ReviewUnit[]>();
      expectTypeOf(analyzer.analyze).returns.toEqualTypeOf<
        Promise<Finding[]>
      >();
      expect(await analyzer.analyze(Object.freeze([reviewUnit()]))).toEqual([]);
    },
  );
});
