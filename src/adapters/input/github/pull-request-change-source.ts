import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type FileChange,
  FileChangeSchema,
} from "../../../domain/file-change.js";
import {
  type FileChangeAssembleOptions,
  FileChangeAssembler,
} from "../git/file-change-assembler.js";
import { GitExecutor } from "../git/git-executor.js";
import { parseGitRawMetadata } from "../git/git-raw-parser.js";
import { parsePatchFiles } from "../git/patch-parser.js";
import {
  PullRequestEventError,
  type PullRequestTrustContext,
  parsePullRequestEvent,
} from "./event-parser.js";

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type PullRequestChangeSourceErrorCode =
  | "event-payload-unavailable"
  | "event-payload-invalid"
  | "revision-not-found"
  | "shallow-clone"
  | "merge-base-not-found"
  | "invalid-git-output";

export class PullRequestChangeSourceError extends Error {
  readonly hardFailure = true;
  readonly diagnostic: {
    severity: "hard";
    code: PullRequestChangeSourceErrorCode;
    message: string;
    hint?: string;
  };

  constructor(
    code: PullRequestChangeSourceErrorCode,
    message: string,
    hint?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "PullRequestChangeSourceError";
    this.diagnostic = {
      severity: "hard",
      code,
      message,
      ...(hint ? { hint } : {}),
    };
  }
}

export interface PullRequestChangeSourceInput {
  /** Optional assertions; the Actions event payload remains authoritative. */
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly repository?: string;
  readonly eventName?: string;
  readonly eventPayload?: unknown;
  readonly eventPath?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly maxBlobBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxBuffer?: number;
  readonly timeout?: number;
}

type GitCommandPort = Pick<GitExecutor, "execute">;

/** Reads a PR exclusively from immutable Git object IDs; never checks out or runs head code. */
export class PullRequestGitChangeSource {
  private _trustContext: PullRequestTrustContext | null = null;

  constructor(
    private readonly git: GitCommandPort = new GitExecutor(),
    private readonly assembler: FileChangeAssembler = new FileChangeAssembler(),
  ) {}

  get trustContext(): PullRequestTrustContext | null {
    return this._trustContext;
  }

  async collectChanges(
    input: PullRequestChangeSourceInput = {},
  ): Promise<FileChange[]> {
    this._trustContext = null;
    input.signal?.throwIfAborted();
    const payload = await this.loadEventPayload(input);
    const trust = parsePullRequestEvent(payload, {
      eventName: input.eventName ?? process.env.GITHUB_EVENT_NAME,
      repository: input.repository ?? process.env.GITHUB_REPOSITORY,
    });
    this.assertShaMatches(input.baseSha, trust.baseSha, "base");
    this.assertShaMatches(input.headSha, trust.headSha, "head");
    this._trustContext = trust;

    const requestedCwd = resolve(input.cwd ?? process.cwd());
    const root = await this.git
      .execute(["rev-parse", "--show-toplevel"], {
        cwd: requestedCwd,
        signal: input.signal,
        timeout: input.timeout,
        maxBuffer: input.maxBuffer,
      })
      .then((result) => result.stdout.trim());
    if (!root) {
      throw new PullRequestChangeSourceError(
        "invalid-git-output",
        "Git did not return a repository root for the pull request checkout",
      );
    }
    const cwd = resolve(root);
    const execute = async (args: readonly string[]) =>
      this.git.execute(args, {
        cwd,
        signal: input.signal,
        timeout: input.timeout,
        maxBuffer: input.maxBuffer,
      });

    await this.verifyCommit(execute, trust.baseSha, "base", input.signal);
    await this.verifyCommit(execute, trust.headSha, "head", input.signal);
    try {
      const mergeBase = (
        await execute(["merge-base", trust.baseSha, trust.headSha])
      ).stdout.trim();
      if (
        !SHA_PATTERN.test(mergeBase) ||
        mergeBase.length !== trust.baseSha.length
      ) {
        throw new PullRequestChangeSourceError(
          "invalid-git-output",
          "Git returned an invalid merge-base commit ID",
        );
      }
    } catch (error) {
      if (error instanceof PullRequestChangeSourceError) throw error;
      if (input.signal?.aborted) throw error;
      await this.throwMergeBaseFailure(execute, error);
    }

    const comparison = `${trust.baseSha}...${trust.headSha}`;
    const rawOutput = await execute([
      "diff",
      "--raw",
      "-z",
      "--no-abbrev",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      comparison,
    ]);
    const patchOutput = await execute([
      "diff",
      "--patch",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      comparison,
    ]);
    const metadata = parseGitRawMetadata(rawOutput.stdout);
    const patches = parsePatchFiles(patchOutput.stdout);
    const assembleOptions: FileChangeAssembleOptions = {
      cwd,
      signal: input.signal,
      timeout: input.timeout,
      maxBuffer: input.maxBuffer,
      maxBlobBytes: input.maxBlobBytes,
      maxTotalBytes: input.maxTotalBytes,
      // The source is anchored to immutable commits and must not inspect the checkout Index.
      indexFingerprint: () => `${trust.baseSha}:${trust.headSha}`,
      origin: "pull-request",
    };
    return FileChangeSchema.array().parse(
      await this.assembler.assemble(metadata, patches, assembleOptions),
    );
  }

  private async loadEventPayload(
    input: PullRequestChangeSourceInput,
  ): Promise<unknown> {
    if (input.eventPayload !== undefined) return input.eventPayload;
    const eventPath = input.eventPath ?? process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
      throw new PullRequestChangeSourceError(
        "event-payload-unavailable",
        "The Actions event payload is required to verify repository ownership and PR origin",
        "Provide eventPayload or set GITHUB_EVENT_PATH to a trusted pull_request event file.",
      );
    }
    let text: string;
    try {
      text = await readFile(eventPath, "utf8");
    } catch (error) {
      throw new PullRequestChangeSourceError(
        "event-payload-unavailable",
        "The configured GitHub Actions event payload could not be read",
        "Provide a trusted GITHUB_EVENT_PATH created by the Actions runner.",
        { cause: error },
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new PullRequestChangeSourceError(
        "event-payload-invalid",
        "The GitHub Actions event payload is not valid JSON",
        undefined,
        { cause: error },
      );
    }
  }

  private assertShaMatches(
    supplied: string | undefined,
    expected: string,
    side: "base" | "head",
  ): void {
    if (supplied === undefined) return;
    if (!SHA_PATTERN.test(supplied) || supplied.toLowerCase() !== expected) {
      throw new PullRequestEventError(
        "invalid-sha",
        `The supplied ${side} SHA does not match the trusted pull_request event`,
      );
    }
  }

  private async verifyCommit(
    execute: (args: readonly string[]) => ReturnType<GitCommandPort["execute"]>,
    sha: string,
    side: "base" | "head",
    signal?: AbortSignal,
  ): Promise<void> {
    let output: string;
    try {
      output = (
        await execute(["rev-parse", "--verify", `${sha}^{commit}`])
      ).stdout
        .trim()
        .toLowerCase();
    } catch (error) {
      if (signal?.aborted) throw error;
      let shallowOutput: string | null = null;
      try {
        shallowOutput = (
          await execute(["rev-parse", "--is-shallow-repository"])
        ).stdout.trim();
      } catch {
        // Preserve the more actionable missing-revision error if status probing fails.
      }
      if (shallowOutput === "true") {
        throw new PullRequestChangeSourceError(
          "shallow-clone",
          `The pull request ${side} commit is unavailable in this shallow checkout`,
          "Set actions/checkout fetch-depth: 0 so the exact base and head commits are fetched.",
          { cause: error },
        );
      }
      throw new PullRequestChangeSourceError(
        "revision-not-found",
        `The pull request ${side} commit is unavailable in this checkout`,
        "Fetch the exact base and head commits before running the PR adapter.",
        { cause: error },
      );
    }
    if (output !== sha) {
      throw new PullRequestChangeSourceError(
        "revision-not-found",
        `Git could not resolve the exact pull request ${side} commit SHA`,
        "Fetch the exact base and head commits before running the PR adapter.",
      );
    }
  }

  private async throwMergeBaseFailure(
    execute: (args: readonly string[]) => ReturnType<GitCommandPort["execute"]>,
    cause: unknown,
  ): Promise<never> {
    let shallowOutput: string;
    try {
      shallowOutput = (
        await execute(["rev-parse", "--is-shallow-repository"])
      ).stdout.trim();
    } catch (error) {
      throw new PullRequestChangeSourceError(
        "merge-base-not-found",
        "Git could not determine the pull request merge-base",
        "Fetch both immutable commits and their common history before retrying.",
        { cause: error },
      );
    }
    if (shallowOutput === "true") {
      throw new PullRequestChangeSourceError(
        "shallow-clone",
        "No merge-base is available because the Actions checkout is shallow",
        "Set actions/checkout fetch-depth: 0 so the base and head history is available.",
        { cause },
      );
    }
    if (shallowOutput !== "false") {
      throw new PullRequestChangeSourceError(
        "invalid-git-output",
        "Git returned an invalid shallow-repository status",
        undefined,
        { cause },
      );
    }
    throw new PullRequestChangeSourceError(
      "merge-base-not-found",
      "No common ancestor exists for the supplied pull request commits",
      "Verify the repository and fetch both histories before retrying.",
      { cause },
    );
  }
}
