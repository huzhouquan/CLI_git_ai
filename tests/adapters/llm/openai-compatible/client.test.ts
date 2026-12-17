import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenAICompatibleReviewer,
  type OpenAICompatibleConfig,
  resolveOpenAICompatibleConfig,
  SEMANTIC_REVIEW_SYSTEM_MESSAGE,
} from "../../../../src/adapters/llm/openai-compatible/index.js";
import { serializeReviewBatch } from "../../../../src/engine/budget/token-budget-planner.js";
import {
  AuthenticationError,
  ContextWindowExceededError,
  InvalidModelResponseError,
  ModelCancelledError,
  ModelTimeoutError,
  NetworkUnavailableError,
  RateLimitExceededError,
  SemanticReviewError,
  type SemanticReviewerPort,
} from "../../../../src/ports/semantic-reviewer.js";
import { reviewUnit } from "../../../ports/fixtures.js";

it("masks credential assignments and echoed values before transmission", async () => {
  const token = "mockValue817239secret";
  fetchMock.mockResolvedValueOnce(json(completion()));
  const source = `const apiKey = "${token}"; // 中文\n// ${token} ${KEY}`;
  await client().review([reviewUnit(source)]);
  const body = String(fetchMock.mock.calls[0][1]?.body);
  expect(body).not.toContain(token);
  expect(body).not.toContain(KEY);
  expect(body).toContain("中文");
  expect(body).toContain("[REDACTED]");
});
it.each([200, 400])(
  "cancels oversize chunked HTTP %i without retry",
  async (status) => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(600000));
        c.enqueue(new Uint8Array(600000));
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, { status, headers: { "Content-Length": "8" } }),
    );
    await expect(client().review([])).rejects.toBeInstanceOf(
      InvalidModelResponseError,
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);
it("rejects remote plaintext endpoints before fetch", () => {
  expect(() => client({ baseURL: "http://provider.invalid/v1" })).toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});
const KEY = "mock-key-for-test-SECRET";
const ENV_KEY = "mock-environment-key-SECRET";
const fetchMock = vi.fn<typeof fetch>();

function client(options: OpenAICompatibleConfig = {}) {
  return new OpenAICompatibleReviewer({
    apiKey: KEY,
    baseURL: "https://llm.invalid/v1",
    retryMinTimeoutMs: 10,
    retryMaxTimeoutMs: 1000,
    ...options,
  });
}

function completion(findings: unknown[] = []) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: JSON.stringify({ findings }) },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  };
}

function json(
  body: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function httpError(
  status: number,
  headers: HeadersInit = {},
  code = "unknown_error",
) {
  // Deliberately poison every provider error message with credentials.
  return json(
    {
      error: {
        message: `provider echoed ${KEY}`,
        code,
        type: "invalid_request_error",
      },
    },
    status,
    headers,
  );
}

function signalOf(init: RequestInit | undefined): AbortSignal {
  if (!init?.signal) throw new Error("Mock expected a request AbortSignal");
  return init.signal;
}

function safeError(error: unknown, ErrorClass: typeof SemanticReviewError) {
  // Boolean assertions keep even a failing test's diagnostics from echoing a key.
  expect(error instanceof SemanticReviewError).toBe(true);
  expect(error instanceof ErrorClass).toBe(true);
  for (const text of [
    inspect(error, { depth: 10 }),
    String(error),
    JSON.stringify(error),
  ]) {
    expect(text.includes(KEY)).toBe(false);
    expect(text.includes(ENV_KEY)).toBe(false);
  }
  expect(error).not.toHaveProperty("cause");
}

// No test captures or invokes the original fetch. All destinations are intercepted.
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  vi.setSystemTime(new Date("2026-09-22T00:00:00Z"));
  vi.stubEnv("OPENAI_API_KEY", "");
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("Unexpected mock fetch invocation"));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(vi.mocked(console.log).mock.calls.length).toBe(0);
    expect(vi.mocked(console.warn).mock.calls.length).toBe(0);
    expect(vi.mocked(console.error).mock.calls.length).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

describe("configuration, credentials and request contract", () => {
  it("sends standard Chat Completions JSON and preserves raw candidates and actual usage", async () => {
    const raw = [
      { title: "unvalidated", confidence: "not yet normalized" },
      null,
      7,
    ];
    fetchMock.mockResolvedValueOnce(json(completion(raw)));
    const unit = reviewUnit('const value = "source-marker";');
    const units = Object.freeze([unit]);
    const before = structuredClone(units);
    const port: SemanticReviewerPort = client();
    const result = await port.review(units, {});
    expect(result).toEqual({
      rawFindings: raw,
      usage: {
        promptTokens: 12,
        completionTokens: 8,
        totalTokens: 20,
        cachedPromptTokens: 4,
        reasoningTokens: 2,
      },
      latencyMs: 0,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://llm.invalid/v1/chat/completions");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization") === `Bearer ${KEY}`).toBe(true);
    expect(headers.get("Content-Type")).toBe("application/json");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      stream: false,
      n: 1,
      max_completion_tokens: 1024,
    });
    expect(body.messages).toEqual([
      { role: "system", content: SEMANTIC_REVIEW_SYSTEM_MESSAGE },
      { role: "user", content: serializeReviewBatch(units) },
    ]);
    expect(body.messages[0].content).not.toContain("source-marker");
    expect(String(init?.body).includes(KEY)).toBe(false);
    expect(units).toEqual(before);
  });

  it("allows configured model and per-call overrides without silently dropping temperature", async () => {
    fetchMock.mockImplementation(async () => json(completion()));
    const adapter = client({
      model: "configured-model",
      temperature: 0.2,
      maxCompletionTokens: 200,
    });
    await adapter.review([], {});
    await adapter.review([], { model: "override-model", temperature: 0.7 });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      model: "configured-model",
      temperature: 0.2,
      max_completion_tokens: 200,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      model: "override-model",
      temperature: 0.7,
    });
  });

  it("reads OPENAI_API_KEY only when no explicit key is supplied", async () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    fetchMock.mockImplementation(async () => json(completion()));
    await new OpenAICompatibleReviewer().review([], {});
    await client().review([], {});
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).get("Authorization") ===
        `Bearer ${ENV_KEY}`,
    ).toBe(true);
    expect(
      new Headers(fetchMock.mock.calls[1][1]?.headers).get("Authorization") ===
        `Bearer ${KEY}`,
    ).toBe(true);
  });

  it.each([undefined, "", "   "])(
    "fails without credentials (%j) before any fetch",
    (apiKey) => {
      try {
        new OpenAICompatibleReviewer({ apiKey });
        throw new Error("Expected failure");
      } catch (error) {
        safeError(error, AuthenticationError);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("does not replace an explicitly empty key with an environment secret", () => {
    vi.stubEnv("OPENAI_API_KEY", ENV_KEY);
    expect(() => client({ apiKey: "" })).toThrow(AuthenticationError);
  });

  it.each([
    ["https://llm.invalid", "https://llm.invalid/v1/chat/completions"],
    ["https://llm.invalid/v1/", "https://llm.invalid/v1/chat/completions"],
    [
      "http://localhost:1234/custom/v1",
      "http://localhost:1234/custom/v1/chat/completions",
    ],
  ])("normalizes API root %s", (baseURL, endpoint) => {
    expect(
      resolveOpenAICompatibleConfig({ apiKey: KEY, baseURL }).endpoint,
    ).toBe(endpoint);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { baseURL: `https://user:${KEY}@llm.invalid` },
    { baseURL: `https://llm.invalid/?key=${KEY}` },
    { baseURL: `not-a-url-${KEY}` },
    { baseURL: "file:///tmp/key" },
    { concurrency: 0 },
    { concurrency: 1.5 },
    { maxRetries: -1 },
    { timeoutMs: 0 },
    { timeoutMs: 2_147_483_648 },
    { temperature: Number.NaN },
    { temperature: 3 },
    { model: " " },
    { retryMinTimeoutMs: 100, retryMaxTimeoutMs: 50 },
    { maxCompletionTokens: 0 },
  ])(
    "rejects invalid configuration without exposing its values (case %#)",
    (options) => {
      try {
        client(options);
        throw new Error("Expected failure");
      } catch (error) {
        safeError(error, InvalidModelResponseError);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([{ timeoutMs: -1 }, { temperature: 10 }, { model: "" }])(
    "validates per-call options %j",
    async (options) => {
      safeError(
        await client()
          .review([], options)
          .catch((error: unknown) => error),
        InvalidModelResponseError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("does not expose configuration secrets when the client is inspected", () => {
    expect(
      inspect(client(), { showHidden: true, depth: 10 }).includes(KEY),
    ).toBe(false);
  });

  it("rejects credentials with embedded control characters without exposing them", () => {
    try {
      client({ apiKey: `${KEY}\nInjected` });
      throw new Error("Expected failure");
    } catch (error) {
      safeError(error, AuthenticationError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("retry state machine", () => {
  it("honors Retry-After seconds and returns success after bounded retries", async () => {
    fetchMock
      .mockResolvedValueOnce(httpError(429, { "Retry-After": "2" }))
      .mockResolvedValueOnce(httpError(429, { "Retry-After": "3" }))
      .mockResolvedValueOnce(json(completion()));
    const pending = client().review([], {});
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).latencyMs).toBe(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("maps exhausted 429 retries with safe retry advice and no extra attempts", async () => {
    fetchMock.mockImplementation(async () =>
      httpError(429, { "Retry-After": "0.05" }),
    );
    const pending = client()
      .review([], {})
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    safeError(error, RateLimitExceededError);
    expect(error).toMatchObject({ retryAfterMs: 50 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("parses HTTP-date retry advice", async () => {
    fetchMock
      .mockResolvedValueOnce(
        httpError(429, {
          "Retry-After": new Date(Date.now() + 2000).toUTCString(),
        }),
      )
      .mockResolvedValueOnce(json(completion()));
    const pending = client().review([], {});
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "invalid-header", "-1", "9999999999999999999999"])(
    "uses exponential backoff with jitter when Retry-After=%j is unusable",
    async (header) => {
      vi.mocked(Math.random).mockReturnValue(0.5);
      fetchMock.mockImplementation(async () =>
        httpError(429, header ? { "Retry-After": header } : {}),
      );
      const pending = client()
        .review([], {})
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(14);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(29);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      const error = await pending;
      safeError(error, RateLimitExceededError);
      expect(error).toMatchObject({ retryAfterMs: 60 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps a valid zero retry hint on exhaustion", async () => {
    fetchMock.mockResolvedValueOnce(httpError(429, { "Retry-After": "0" }));
    const error = await client({ maxRetries: 0 })
      .review([], {})
      .catch((error: unknown) => error);
    safeError(error, RateLimitExceededError);
    expect(error).toMatchObject({ retryAfterMs: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([500, 502, 503, 504])(
    "retries transient HTTP %i and succeeds",
    async (status) => {
      fetchMock
        .mockResolvedValueOnce(httpError(status))
        .mockResolvedValueOnce(json(completion()));
      const pending = client().review([], {});
      await vi.advanceTimersByTimeAsync(9);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("uses increasing delays across 500/503 retries and preserves one immutable request body", async () => {
    fetchMock
      .mockResolvedValueOnce(httpError(500))
      .mockResolvedValueOnce(httpError(503))
      .mockResolvedValueOnce(json(completion()));
    const unit = reviewUnit();
    const pending = client().review([unit], {});
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unit.context[0].content = "mutated while retrying";
    await vi.advanceTimersByTimeAsync(19);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).latencyMs).toBe(30);
    expect(
      new Set(fetchMock.mock.calls.map(([, init]) => init?.body)).size,
    ).toBe(1);
  });

  it("recovers from network/DNS failure without exposing the raw cause", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError(`DNS failed: ${KEY}`))
      .mockResolvedValueOnce(json(completion()));
    const pending = client().review([], {});
    await vi.advanceTimersByTimeAsync(10);
    expect((await pending).rawFindings).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["network", "server"])(
    "maps exhausted %s attempts without leaking credentials",
    async (kind) => {
      if (kind === "network") fetchMock.mockRejectedValue(new TypeError(KEY));
      else fetchMock.mockImplementation(async () => httpError(503));
      const pending = client()
        .review([], {})
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30);
      safeError(await pending, NetworkUnavailableError);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    [400, InvalidModelResponseError],
    [401, AuthenticationError],
    [403, AuthenticationError],
    [404, InvalidModelResponseError],
    [408, ModelTimeoutError],
    [422, InvalidModelResponseError],
    [501, InvalidModelResponseError],
  ] as const)(
    "fails HTTP %i immediately without retry",
    async (status, ErrorClass) => {
      fetchMock.mockResolvedValueOnce(httpError(status));
      safeError(
        await client()
          .review([], {})
          .catch((error: unknown) => error),
        ErrorClass,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each(["context_length_exceeded", "context_window_exceeded"])(
    "classifies %s without retry",
    async (code) => {
      fetchMock.mockResolvedValueOnce(httpError(400, {}, code));
      safeError(
        await client()
          .review([], {})
          .catch((error: unknown) => error),
        ContextWindowExceededError,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );
});

describe("response envelope and untrusted errors", () => {
  it("keeps unavailable usage null rather than inventing zero or totals", async () => {
    const data: Record<string, unknown> = completion();
    delete data.usage;
    fetchMock.mockResolvedValueOnce(json(data));
    expect((await client().review([], {})).usage).toEqual({
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedPromptTokens: null,
      reasoningTokens: null,
    });
  });

  it.each([
    ["non-JSON HTTP body", () => new Response(`<html>${KEY}</html>`)],
    [
      "non-JSON model content",
      () =>
        json({
          ...completion(),
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: KEY },
            },
          ],
        }),
    ],
    ["no choices", () => json({ ...completion(), choices: [] })],
    [
      "missing findings",
      () =>
        json({
          ...completion(),
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({ error: KEY }),
              },
            },
          ],
        }),
    ],
    [
      "length cutoff",
      () =>
        json({
          ...completion(),
          choices: [{ ...completion().choices[0], finish_reason: "length" }],
        }),
    ],
    [
      "refusal",
      () =>
        json({
          ...completion(),
          choices: [
            {
              ...completion().choices[0],
              message: { ...completion().choices[0].message, refusal: KEY },
            },
          ],
        }),
    ],
    [
      "tool call",
      () =>
        json({
          ...completion(),
          choices: [
            {
              ...completion().choices[0],
              message: {
                ...completion().choices[0].message,
                tool_calls: [{ function: { name: KEY } }],
              },
            },
          ],
        }),
    ],
    [
      "invalid usage",
      () => json({ ...completion(), usage: { prompt_tokens: -1 } }),
    ],
  ] as const)(
    "rejects %s without retry or leaking data",
    async (_name, makeResponse) => {
      fetchMock.mockResolvedValueOnce(makeResponse());
      safeError(
        await client()
          .review([], {})
          .catch((error: unknown) => error),
        InvalidModelResponseError,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("retries a disconnected response stream and retains no raw read error", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(KEY));
            },
          }),
        ),
      )
      .mockResolvedValueOnce(json(completion()));
    const pending = client().review([], {});
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("deadline, cancellation and concurrency", () => {
  function delayedFetch(delayMs = 25) {
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const signal = signalOf(init);
          active++;
          peak = Math.max(peak, active);
          const abort = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            active--;
            reject(new Error(KEY));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            active--;
            resolve(json(completion()));
          }, delayMs);
          signal.addEventListener("abort", abort, { once: true });
        }),
    );
    return { active: () => active, peak: () => peak };
  }

  it("rejects already cancelled work without entering fetch", async () => {
    const signal = AbortSignal.abort(new Error(KEY));
    safeError(
      await client()
        .review([], { signal })
        .catch((error: unknown) => error),
      ModelCancelledError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts the in-flight request on timeout with no retries", async () => {
    const running = delayedFetch(100);
    const pending = client()
      .review([], { timeoutMs: 10 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    safeError(await pending, ModelTimeoutError);
    expect(signalOf(fetchMock.mock.calls[0][1]).aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(running.active()).toBe(0);
  });

  it("aborts active work on caller cancellation and removes the caller listener", async () => {
    const running = delayedFetch(100);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = client()
      .review([], { signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error(KEY));
    safeError(await pending, ModelCancelledError);
    expect(signalOf(fetchMock.mock.calls[0][1]).aborted).toBe(true);
    expect(running.active()).toBe(0);
    expect(remove).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "timeout"] as const)(
    "settles queued %s promptly without cancelling neighbors or later dispatching it",
    async (mode) => {
      delayedFetch(100);
      const adapter = client({ concurrency: 1 });
      const first = adapter.review([], {});
      const controller = new AbortController();
      const queued = adapter
        .review([], { signal: controller.signal, timeoutMs: 10 })
        .catch((error: unknown) => error);
      const third = adapter.review([], {});
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "cancel") controller.abort(KEY);
      else await vi.advanceTimersByTimeAsync(10);
      safeError(
        await queued,
        mode === "cancel" ? ModelCancelledError : ModelTimeoutError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([first, third]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["cancel", "timeout"] as const)(
    "interrupts Retry-After sleep on %s without another attempt",
    async (mode) => {
      fetchMock.mockResolvedValueOnce(
        httpError(429, { "Retry-After": "8640000000" }),
      );
      const controller = new AbortController();
      const pending = client()
        .review([], { signal: controller.signal, timeoutMs: 25 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "cancel") controller.abort(KEY);
      else await vi.advanceTimersByTimeAsync(25);
      safeError(
        await pending,
        mode === "cancel" ? ModelCancelledError : ModelTimeoutError,
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("interrupts p-retry exponential backoff on cancellation", async () => {
    fetchMock.mockResolvedValueOnce(httpError(503));
    const controller = new AbortController();
    const pending = client()
      .review([], { signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(KEY);
    safeError(await pending, ModelCancelledError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("includes response body reads in the deadline", async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      const signal = signalOf(init);
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              "abort",
              () => controller.error(new Error(KEY)),
              { once: true },
            );
          },
        }),
      );
    });
    const pending = client()
      .review([], { timeoutMs: 10 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    safeError(await pending, ModelTimeoutError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([1, 3, 4])(
    "limits ten concurrent requests to %i active fetches",
    async (concurrency) => {
      const running = delayedFetch();
      const adapter = concurrency === 4 ? client() : client({ concurrency });
      const pending = Promise.all(
        Array.from({ length: 10 }, () => adapter.review([], {})),
      );
      await vi.advanceTimersByTimeAsync(250);
      const results = await pending;
      expect(running.peak()).toBe(concurrency);
      expect(running.active()).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(10);
      expect(results).toHaveLength(10);
      expect(results[9].latencyMs).toBe(Math.ceil(10 / concurrency) * 25);
    },
  );

  it("holds a concurrency slot until the response body is read", async () => {
    let bodies = 0;
    let peak = 0;
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              bodies++;
              peak = Math.max(peak, bodies);
              setTimeout(() => {
                controller.enqueue(
                  new TextEncoder().encode(JSON.stringify(completion())),
                );
                controller.close();
                bodies--;
              }, 10);
            },
          }),
        ),
    );
    const adapter = client({ concurrency: 2 });
    const pending = Promise.all(
      Array.from({ length: 6 }, () => adapter.review([], {})),
    );
    await vi.advanceTimersByTimeAsync(30);
    await pending;
    expect(peak).toBe(2);
  });

  it("releases the slot while backing off so another review can proceed", async () => {
    fetchMock
      .mockResolvedValueOnce(httpError(429, { "Retry-After": "1" }))
      .mockImplementation(async () => json(completion()));
    const adapter = client({ concurrency: 1 });
    const first = adapter.review([], {});
    await vi.advanceTimersByTimeAsync(0);
    const second = await adapter.review([], {});
    expect(second.latencyMs).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("cleans up on success and ignores late cancellation", async () => {
    fetchMock.mockResolvedValueOnce(json(completion()));
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const result = await client().review([], { signal: controller.signal });
    controller.abort(KEY);
    expect(remove).toHaveBeenCalled();
    expect(result.rawFindings).toEqual([]);
    expect(signalOf(fetchMock.mock.calls[0][1]).aborted).toBe(false);
  });
});
