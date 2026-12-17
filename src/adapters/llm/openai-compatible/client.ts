import pLimit, { type LimitFunction } from "p-limit";
import pRetry from "p-retry";
import type { FileChange } from "../../../domain/file-change.js";
import type { ReviewUnit } from "../../../domain/review-unit.js";
import { boundedText, redactMessages } from "./transport.js";
import { serializeUntrustedJson } from "../../../domain/untrusted-json.js";
import type { TokenCounterPort } from "../../../ports/token-counter.js";
import {
  buildReviewPrompt,
  type PromptDetection,
  type SafePromptMessage,
} from "../prompt-safety.js";
import {
  DefensiveResponseParser,
  type DefensiveParseResult,
  extractResponseCandidates,
} from "../response-parser.js";
import {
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
  type SemanticTokenUsage,
} from "../../../ports/semantic-reviewer.js";
import {
  type OpenAICompatibleConfig,
  type ResolvedOpenAICompatibleConfig,
  resolveOpenAICompatibleConfig,
  validateReviewSettings,
} from "./config.js";

export { SEMANTIC_REVIEW_SYSTEM_MESSAGE } from "../prompt-safety.js";

export interface FormatRepairBudget {
  /** Counts the complete repair body; caller reserves this separate attempt in its cost budget. */
  readonly counter: TokenCounterPort;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}
export interface ValidatedReviewOptions extends ReviewOptions {
  /** Omitted means no repair HTTP request is authorized. */
  readonly repairBudget?: FormatRepairBudget;
  readonly skippedUnitIds?: readonly string[];
  readonly upstreamComplete?: boolean;
}
export interface ValidatedSemanticReviewResponse extends DefensiveParseResult {
  usage: SemanticTokenUsage;
  latencyMs: number;
  promptDetections: readonly PromptDetection[];
}
interface RawCompletion {
  content: string;
  usage: SemanticTokenUsage;
}

function requestBody(
  messages: readonly SafePromptMessage[],
  model: string,
  temperature: number,
  maxCompletionTokens: number,
  apiKey: string,
): string {
  return JSON.stringify({
    model,
    temperature,
    response_format: { type: "json_object" },
    max_completion_tokens: maxCompletionTokens,
    stream: false,
    n: 1,
    messages: redactMessages(messages, apiKey),
  });
}
function combinedUsage(
  first: SemanticTokenUsage,
  second?: SemanticTokenUsage,
): SemanticTokenUsage {
  if (!second) return first;
  const add = (a: number | null | undefined, b: number | null | undefined) =>
    a == null || b == null ? null : Number.isSafeInteger(a + b) ? a + b : null;
  return {
    promptTokens: add(first.promptTokens, second.promptTokens),
    completionTokens: add(first.completionTokens, second.completionTokens),
    totalTokens: add(first.totalTokens, second.totalTokens),
    cachedPromptTokens: add(
      first.cachedPromptTokens,
      second.cachedPromptTokens,
    ),
    reasoningTokens: add(first.reasoningTokens, second.reasoningTokens),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidModelResponseError();
  }
}

function tokenCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new InvalidModelResponseError();
  return value;
}

function parseUsage(value: unknown): SemanticTokenUsage {
  const usage = record(value);
  if (value !== undefined && value !== null && !usage)
    throw new InvalidModelResponseError();
  const promptDetails = record(usage?.prompt_tokens_details);
  const completionDetails = record(usage?.completion_tokens_details);
  return {
    promptTokens: tokenCount(usage?.prompt_tokens),
    completionTokens: tokenCount(usage?.completion_tokens),
    totalTokens: tokenCount(usage?.total_tokens),
    cachedPromptTokens: tokenCount(promptDetails?.cached_tokens),
    reasoningTokens: tokenCount(completionDetails?.reasoning_tokens),
  };
}

/** Only envelope validation here. Candidate Finding normalization belongs to task 3.4. */
function parseCompletion(value: unknown): RawCompletion {
  const outer = record(value);
  const choices = outer?.choices;
  const choice =
    Array.isArray(choices) && choices.length === 1
      ? record(choices[0])
      : undefined;
  const message = record(choice?.message);
  if (
    choice?.finish_reason !== "stop" ||
    message?.role !== "assistant" ||
    typeof message.content !== "string" ||
    message.refusal ||
    message.tool_calls ||
    message.function_call
  ) {
    throw new InvalidModelResponseError();
  }
  return { content: message.content, usage: parseUsage(outer?.usage) };
}

/** Retry-After delta seconds or HTTP date. Invalid advice falls back to p-retry backoff. */
function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const value = header.trim();
  const delay = /^\d+(?:\.\d+)?$/.test(value)
    ? Math.ceil(Number(value) * 1000)
    : /^[A-Za-z]{3}, /.test(value)
      ? Math.max(0, Date.parse(value) - Date.now())
      : Number.NaN;
  return Number.isSafeInteger(delay) && delay >= 0 ? delay : null;
}

function retryable(error: unknown): boolean {
  return (
    error instanceof RateLimitExceededError ||
    error instanceof NetworkUnavailableError
  );
}

/** Observe both settlements even after cancellation: no detached rejection leaks. */
function withSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    work.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

export class OpenAICompatibleReviewer implements SemanticReviewerPort {
  // Native private fields prevent incidental inspection from exposing credentials.
  readonly #config: ResolvedOpenAICompatibleConfig;
  readonly #limit: LimitFunction;

  constructor(options: OpenAICompatibleConfig = {}) {
    this.#config = resolveOpenAICompatibleConfig(options);
    this.#limit = pLimit(this.#config.concurrency);
  }

  async review(
    units: readonly ReviewUnit[],
    options: ReviewOptions = {},
  ): Promise<SemanticReviewResponse> {
    const started = performance.now();
    if (options.signal?.aborted) throw new ModelCancelledError();
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs;
    validateReviewSettings(
      options.model ?? this.#config.model,
      options.temperature ?? this.#config.temperature,
      timeoutMs,
    );
    let messages: readonly SafePromptMessage[];
    try {
      messages = buildReviewPrompt(units).messages;
    } catch {
      throw new InvalidModelResponseError("Invalid review request data");
    }
    const remaining = Math.ceil(timeoutMs - (performance.now() - started));
    if (remaining <= 0) throw new ModelTimeoutError();
    const result = await this.#request(messages, {
      ...options,
      timeoutMs: remaining,
    });
    const { candidates } = extractResponseCandidates(result.content);
    if (options.signal?.aborted) throw new ModelCancelledError();
    if (performance.now() - started >= timeoutMs) throw new ModelTimeoutError();
    return {
      rawFindings: candidates,
      usage: result.usage,
      latencyMs: performance.now() - started,
    };
  }

  /** Full local validation for callers that hold FileChanges. The raw port remains backward compatible. */
  async reviewValidated(
    units: readonly ReviewUnit[],
    fileChanges: readonly FileChange[],
    options: ValidatedReviewOptions = {},
  ): Promise<ValidatedSemanticReviewResponse> {
    const started = performance.now();
    if (options.signal?.aborted) throw new ModelCancelledError();
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs;
    const model = options.model ?? this.#config.model;
    const temperature = options.temperature ?? this.#config.temperature;
    validateReviewSettings(model, temperature, timeoutMs);
    const budget = options.repairBudget;
    if (
      budget &&
      [budget.maxInputTokens, budget.maxOutputTokens].some(
        (n) => !Number.isSafeInteger(n) || n <= 0,
      )
    )
      throw new InvalidModelResponseError("Invalid repair budget");
    const controller = new AbortController();
    const signal = controller.signal;
    const cancel = () => controller.abort(new ModelCancelledError());
    options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new ModelTimeoutError()),
      timeoutMs,
    );
    const remaining = () => {
      signal.throwIfAborted();
      const ms = Math.ceil(timeoutMs - (performance.now() - started));
      if (ms <= 0) throw new ModelTimeoutError();
      return ms;
    };
    try {
      const context = {
        fileChanges: structuredClone([...fileChanges]),
        units: structuredClone([...units]),
        skippedUnitIds: [...(options.skippedUnitIds ?? [])],
        upstreamComplete: options.upstreamComplete,
      };
      const prompt = buildReviewPrompt(context.units);
      const first = await this.#request(prompt.messages, {
        ...options,
        signal,
        timeoutMs: remaining(),
      });
      let repairUsage: SemanticTokenUsage | undefined;
      const parsed = await withSignal(
        new DefensiveResponseParser().parseWithRepair(first.content, context, {
          signal,
          repair: budget
            ? async (request) => {
                // Remove a provider-echoed credential before any prior output enters the repair payload.
                const messages = request.messages.map((message) => {
                  if (message.role === "system") return message;
                  const payload = JSON.parse(message.content);
                  payload.previousResponse = String(payload.previousResponse)
                    .split(this.#config.apiKey)
                    .join("[REDACTED]");
                  return {
                    ...message,
                    content: serializeUntrustedJson(payload),
                  };
                });
                const body = requestBody(
                  messages,
                  model,
                  temperature,
                  budget.maxOutputTokens,
                  this.#config.apiKey,
                );
                const tokens = await withSignal(
                  Promise.resolve(budget.counter.countTokens(body)),
                  signal,
                );
                if (!Number.isSafeInteger(tokens) || tokens < 0)
                  throw new InvalidModelResponseError(
                    "Invalid repair token count",
                  );
                if (tokens > budget.maxInputTokens)
                  throw new ContextWindowExceededError(
                    "Format repair exceeds reserved input budget",
                  );
                // A repair is exactly one HTTP attempt; it does not get another p-retry allowance.
                const repaired = await this.#request(
                  messages,
                  { ...options, signal, timeoutMs: remaining() },
                  0,
                  budget.maxOutputTokens,
                );
                repairUsage = repaired.usage;
                return repaired.content;
              }
            : undefined,
        }),
        signal,
      );
      remaining();
      return {
        ...parsed,
        usage: combinedUsage(first.usage, repairUsage),
        latencyMs: performance.now() - started,
        promptDetections: prompt.detections,
      };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof SemanticReviewError) throw error;
      throw new InvalidModelResponseError();
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  async #request(
    messages: readonly SafePromptMessage[],
    options: ReviewOptions,
    maxRetries = this.#config.maxRetries,
    maxCompletionTokens = this.#config.maxCompletionTokens,
  ): Promise<RawCompletion & { latencyMs: number }> {
    const started = performance.now();
    if (options.signal?.aborted) throw new ModelCancelledError();
    const model = options.model ?? this.#config.model;
    const temperature = options.temperature ?? this.#config.temperature;
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs;
    validateReviewSettings(model, temperature, timeoutMs);
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort(new ModelCancelledError());
    options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new ModelTimeoutError()),
      timeoutMs,
    );
    const check = () => {
      if (performance.now() - started >= timeoutMs && !signal.aborted)
        controller.abort(new ModelTimeoutError());
      signal.throwIfAborted();
    };
    let rateLimitError: RateLimitExceededError | undefined;
    try {
      let body: string;
      try {
        body = requestBody(
          messages,
          model,
          temperature,
          maxCompletionTokens,
          this.#config.apiKey,
        );
      } catch {
        throw new InvalidModelResponseError("Invalid review request data");
      }
      check();
      const result = await withSignal(
        pRetry(
          () =>
            withSignal(
              this.#limit(async () => {
                // Cancelled queued work must never reach fetch when its slot becomes available.
                check();
                const response = await this.#attempt(body, signal);
                check();
                return response;
              }),
              signal,
            ),
          {
            retries: maxRetries,
            minTimeout: this.#config.retryMinTimeoutMs,
            maxTimeout: this.#config.retryMaxTimeoutMs,
            factor: 2,
            randomize: true,
            signal,
            shouldRetry: ({ error }) => retryable(error),
            onFailedAttempt: async ({
              error,
              retriesLeft,
              attemptNumber,
              retryDelay,
            }) => {
              if (!(error instanceof RateLimitExceededError)) return;
              const advice =
                error.retryAfterMs ??
                (retriesLeft > 0
                  ? retryDelay
                  : Math.min(
                      this.#config.retryMaxTimeoutMs,
                      Math.round(
                        this.#config.retryMinTimeoutMs *
                          2 ** Math.min(attemptNumber - 1, 32) *
                          (1 + Math.random()),
                      ),
                    ));
              rateLimitError = new RateLimitExceededError(undefined, advice);
              // p-retry will wait retryDelay itself; total wait is max(header, backoff).
              if (retriesLeft > 0 && advice > retryDelay) {
                await wait(Math.min(advice - retryDelay, timeoutMs), signal);
              }
            },
          },
        ),
        signal,
      );
      check();
      return { ...result, latencyMs: performance.now() - started };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof RateLimitExceededError)
        throw rateLimitError ?? error;
      if (error instanceof SemanticReviewError) throw error;
      // No raw causes, HTTP bodies, status text, abort reasons or secrets cross the port.
      throw new InvalidModelResponseError();
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  async #attempt(body: string, signal: AbortSignal): Promise<RawCompletion> {
    let response: Response;
    try {
      response = await fetch(this.#config.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.#config.apiKey}`,
        },
        body,
        signal,
        // Do not forward a credential-bearing request to a redirected destination.
        redirect: "error",
      });
    } catch {
      signal.throwIfAborted();
      throw new NetworkUnavailableError();
    }
    signal.throwIfAborted();
    if (!response.ok) {
      if ([400, 413, 422].includes(response.status)) {
        let details: unknown;
        try {
          details = JSON.parse(await boundedText(response, 65536, signal));
        } catch {
          /* Classify by status when error JSON is unusable. */
        }
        signal.throwIfAborted();
        const error = record(record(details)?.error);
        if (
          ["context_length_exceeded", "context_window_exceeded"].includes(
            String(error?.code),
          ) ||
          error?.type === "context_length_exceeded"
        )
          throw new ContextWindowExceededError();
      } else {
        // Discard rather than retaining provider-controlled error text.
        try {
          await response.body?.cancel();
        } catch {
          /* The status still determines the safe error. */
        }
        signal.throwIfAborted();
      }
      if (response.status === 401 || response.status === 403)
        throw new AuthenticationError();
      if (response.status === 429)
        throw new RateLimitExceededError(
          undefined,
          retryAfterMs(response.headers.get("Retry-After")),
        );
      if ([500, 502, 503, 504].includes(response.status))
        throw new NetworkUnavailableError(
          "Model service temporarily unavailable",
        );
      if (response.status === 408) throw new ModelTimeoutError();
      throw new InvalidModelResponseError("Model request rejected");
    }
    let text: string;
    try {
      text = await boundedText(response, 1048576, signal);
    } catch (error) {
      if (error instanceof InvalidModelResponseError) throw error;
      signal.throwIfAborted();
      throw new NetworkUnavailableError();
    }
    signal.throwIfAborted();
    return parseCompletion(parseJson(text));
  }
}
