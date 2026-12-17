import { execa } from "execa";

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface GitExecuteOptions {
  input?: string;
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}

export interface GitExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type GitExecutionErrorKind =
  | "git-not-found"
  | "not-repository"
  | "timeout"
  | "cancelled"
  | "max-buffer"
  | "non-zero-exit"
  | "spawn-failed";

export class GitExecutionError extends Error {
  readonly kind: GitExecutionErrorKind;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    kind: GitExecutionErrorKind,
    result: { exitCode?: number; stdout?: string; stderr?: string },
    cause?: unknown,
  ) {
    const detail = result.stderr?.trim();
    super(detail ? `Git ${kind}: ${detail}` : `Git ${kind}`, { cause });
    this.name = "GitExecutionError";
    this.kind = kind;
    this.exitCode = result.exitCode ?? null;
    this.stdout = result.stdout ?? "";
    this.stderr = result.stderr ?? "";
  }
}

export interface GitProcessOptions {
  input?: string;
  cwd?: string;
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
}

export interface GitProcessOutcome {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  code?: string;
  timedOut?: boolean;
  isCanceled?: boolean;
  isMaxBuffer?: boolean;
}

export type GitProcessRunner = (
  file: "git",
  args: readonly string[],
  options: GitProcessOptions,
) => Promise<GitProcessOutcome>;

const runGitProcess: GitProcessRunner = async (file, args, options) =>
  execa(file, [...args], {
    input: options.input,
    cwd: options.cwd,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    cancelSignal: options.signal,
    reject: false,
    shell: false,
    windowsHide: true,
    stripFinalNewline: false,
    env: { LC_ALL: "C" },
  });

function failureKind(
  result: GitProcessOutcome,
  signal?: AbortSignal,
): GitExecutionErrorKind {
  if (result.code === "ENOENT") return "git-not-found";
  if (result.timedOut) return "timeout";
  if (result.isCanceled || signal?.aborted) return "cancelled";
  if (result.isMaxBuffer) return "max-buffer";
  if (/not a git repository/i.test(result.stderr ?? "")) {
    return "not-repository";
  }
  if (result.exitCode !== undefined && result.exitCode !== 0) {
    return "non-zero-exit";
  }
  return "spawn-failed";
}

function toOutcome(error: unknown): GitProcessOutcome {
  if (typeof error !== "object" || error === null) return {};
  const value = error as Record<string, unknown>;
  return {
    stdout: typeof value.stdout === "string" ? value.stdout : undefined,
    stderr: typeof value.stderr === "string" ? value.stderr : undefined,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : undefined,
    code: typeof value.code === "string" ? value.code : undefined,
    timedOut: value.timedOut === true,
    isCanceled: value.isCanceled === true,
    isMaxBuffer: value.isMaxBuffer === true,
  };
}

export class GitExecutor {
  constructor(private readonly runner: GitProcessRunner = runGitProcess) {}

  async execute(
    args: readonly string[],
    options: GitExecuteOptions = {},
  ): Promise<GitExecutionResult> {
    if (options.signal?.aborted) {
      throw new GitExecutionError("cancelled", {});
    }

    const processOptions: GitProcessOptions = {
      ...(options.input === undefined ? {} : { input: options.input }),
      cwd: options.cwd,
      timeout: options.timeout ?? DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER_BYTES,
      signal: options.signal,
    };

    let outcome: GitProcessOutcome;
    try {
      outcome = await this.runner("git", args, processOptions);
    } catch (error) {
      const result = toOutcome(error);
      throw new GitExecutionError(
        failureKind(result, options.signal),
        result,
        error,
      );
    }

    if (
      outcome.exitCode !== 0 ||
      outcome.timedOut ||
      outcome.isCanceled ||
      outcome.isMaxBuffer
    ) {
      throw new GitExecutionError(
        failureKind(outcome, options.signal),
        outcome,
      );
    }

    return {
      stdout: outcome.stdout ?? "",
      stderr: outcome.stderr ?? "",
      exitCode: 0,
    };
  }
}
