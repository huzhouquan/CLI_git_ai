import type { ReviewUnit } from "../domain/review-unit.js";

export interface ReviewOptions {
  /** Already aborted and in-flight cancellation both reject with ModelCancelledError. */
  signal?: AbortSignal;
  /** Positive, finite milliseconds for the entire call; expiry is ModelTimeoutError. */
  timeoutMs?: number;
  /** Omitted values use adapter configuration. Unsupported values must not be silently ignored. */
  model?: string;
  temperature?: number;
}

/** Actual provider-reported usage, never estimates. null means unavailable, not zero. */
export interface SemanticTokenUsage {
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  /** Subset of promptTokens; must not be added to totalTokens again. */
  readonly cachedPromptTokens?: number | null;
  /** Subset of completionTokens, when reported. */
  readonly reasoningTokens?: number | null;
}

export interface SemanticReviewResponse {
  /** Untrusted, uncleaned candidates; validation into Finding belongs downstream. */
  readonly rawFindings: readonly unknown[];
  /** Nonnegative integer counts or null; preserve provider accounting. */
  readonly usage: SemanticTokenUsage;
  /** Finite, nonnegative elapsed wall time in milliseconds for the entire call. */
  readonly latencyMs: number;
}

/**
 * Adapters must not mutate units or options. Reject with SemanticReviewError,
 * translating provider-specific errors at the adapter boundary. Do not return
 * partial success on cancellation/timeout. Cancellation is never a timeout.
 * Clean up timers/listeners on every completion path. No retry policy lives here.
 */
export interface SemanticReviewerPort {
  review(
    units: readonly ReviewUnit[],
    options: ReviewOptions,
  ): Promise<SemanticReviewResponse>;
}

export type SemanticReviewErrorCode =
  | "authentication"
  | "rate-limit-exceeded"
  | "context-window-exceeded"
  | "model-timeout"
  | "model-cancelled"
  | "network-unavailable"
  | "invalid-model-response";

/** Safe messages only: adapters must not include credentials or source prompts. */
export abstract class SemanticReviewError extends Error {
  abstract readonly code: SemanticReviewErrorCode;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class AuthenticationError extends SemanticReviewError {
  readonly code = "authentication";
  constructor(message = "Model authentication failed") {
    super(message);
  }
}

export class RateLimitExceededError extends SemanticReviewError {
  readonly code = "rate-limit-exceeded";
  /** Suggested delay in milliseconds; null means the provider gave no advice. */
  readonly retryAfterMs: number | null;

  constructor(
    message = "Model rate limit exceeded",
    retryAfterMs: number | null = null,
  ) {
    super(message);
    if (
      retryAfterMs !== null &&
      (!Number.isFinite(retryAfterMs) || retryAfterMs < 0)
    ) {
      throw new RangeError(
        "retryAfterMs must be finite and nonnegative or null",
      );
    }
    this.retryAfterMs = retryAfterMs;
  }
}

export class ContextWindowExceededError extends SemanticReviewError {
  readonly code = "context-window-exceeded";
  constructor(message = "Model context window exceeded") {
    super(message);
  }
}

export class ModelTimeoutError extends SemanticReviewError {
  readonly code = "model-timeout";
  constructor(message = "Model request timed out") {
    super(message);
  }
}

export class ModelCancelledError extends SemanticReviewError {
  readonly code = "model-cancelled";
  constructor(message = "Model request cancelled") {
    super(message);
  }
}

export class NetworkUnavailableError extends SemanticReviewError {
  readonly code = "network-unavailable";
  constructor(message = "Model network unavailable") {
    super(message);
  }
}

export class InvalidModelResponseError extends SemanticReviewError {
  readonly code = "invalid-model-response";
  constructor(message = "Invalid model response") {
    super(message);
  }
}
