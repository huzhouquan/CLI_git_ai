import {
  AuthenticationError,
  InvalidModelResponseError,
} from "../../../ports/semantic-reviewer.js";

export interface OpenAICompatibleConfig {
  /** Explicit credentials win over OPENAI_API_KEY; tests must provide a dummy key. */
  apiKey?: string;
  /** API root, typically https://host/v1. Never a complete completion endpoint. */
  baseURL?: string;
  model?: string;
  temperature?: number;
  concurrency?: number;
  /** End-to-end deadline including queue, retries and body reads. Default 60 seconds. */
  timeoutMs?: number;
  /** Must not exceed the planner's reserved retry count. Default 2. */
  maxRetries?: number;
  retryMinTimeoutMs?: number;
  retryMaxTimeoutMs?: number;
  /** Must match the planner's reservedOutputTokens. Default 1024. */
  maxCompletionTokens?: number;
}

export interface ResolvedOpenAICompatibleConfig {
  readonly apiKey: string;
  readonly endpoint: string;
  readonly model: string;
  readonly temperature: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryMinTimeoutMs: number;
  readonly retryMaxTimeoutMs: number;
  readonly maxCompletionTokens: number;
}

const MAX_TIMER_MS = 2_147_483_647;

function invalidConfig(): never {
  // Never interpolate configuration values: they can contain credentials.
  throw new InvalidModelResponseError("Invalid model client configuration");
}

export function validateReviewSettings(
  model: string,
  temperature: number,
  timeoutMs: number,
): void {
  if (
    typeof model !== "string" ||
    !model.trim() ||
    !Number.isFinite(temperature) ||
    temperature < 0 ||
    temperature > 2 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMER_MS
  )
    invalidConfig();
}

/** No network or .env file loading. Never log or attach the returned credentials to errors. */
export function resolveOpenAICompatibleConfig(
  options: OpenAICompatibleConfig = {},
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedOpenAICompatibleConfig {
  const suppliedKey = options.apiKey ?? environment.OPENAI_API_KEY;
  const apiKey = typeof suppliedKey === "string" ? suppliedKey.trim() : "";
  if (
    !apiKey ||
    [...apiKey].some(
      (character) =>
        character.charCodeAt(0) <= 32 || character.charCodeAt(0) >= 127,
    )
  )
    throw new AuthenticationError();
  let endpoint: string;
  try {
    const base = new URL(options.baseURL ?? "https://api.openai.com/v1");
    if (
      !["http:", "https:"].includes(base.protocol) ||
      (base.protocol === "http:" &&
        !["127.0.0.1", "[::1]", "localhost"].includes(base.hostname)) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      invalidConfig();
    const path = base.pathname.replace(/\/+$/, "") || "/v1";
    base.pathname = `${path}/chat/completions`;
    endpoint = base.toString();
  } catch {
    invalidConfig();
  }
  const config: ResolvedOpenAICompatibleConfig = {
    apiKey,
    endpoint,
    model: options.model ?? "gpt-4o-mini",
    temperature: options.temperature ?? 0,
    concurrency: options.concurrency ?? 4,
    timeoutMs: options.timeoutMs ?? 60_000,
    maxRetries: options.maxRetries ?? 2,
    retryMinTimeoutMs: options.retryMinTimeoutMs ?? 1000,
    retryMaxTimeoutMs: options.retryMaxTimeoutMs ?? 30_000,
    maxCompletionTokens: options.maxCompletionTokens ?? 1024,
  };
  validateReviewSettings(config.model, config.temperature, config.timeoutMs);
  for (const value of [config.concurrency, config.maxCompletionTokens]) {
    if (!Number.isSafeInteger(value) || value < 1) invalidConfig();
  }
  for (const value of [
    config.maxRetries,
    config.retryMinTimeoutMs,
    config.retryMaxTimeoutMs,
  ]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMER_MS)
      invalidConfig();
  }
  if (config.retryMaxTimeoutMs < config.retryMinTimeoutMs) invalidConfig();
  return Object.freeze(config);
}
