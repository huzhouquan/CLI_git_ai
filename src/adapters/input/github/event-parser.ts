import { z } from "zod";

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const RepositorySchema = z.object({
  id: z.number().int().positive(),
  full_name: z
    .string()
    .min(3)
    .regex(/^[^/\s]+\/[^/\s]+$/),
});
const PullRequestEventSchema = z.object({
  number: z.number().int().positive(),
  repository: RepositorySchema,
  pull_request: z.object({
    base: z.object({
      sha: z.string().regex(SHA_PATTERN),
      repo: RepositorySchema,
    }),
    head: z.object({
      sha: z.string().regex(SHA_PATTERN),
      repo: RepositorySchema,
    }),
  }),
});

export type PullRequestEventErrorCode =
  | "unsupported-event"
  | "invalid-event-payload"
  | "repository-mismatch"
  | "invalid-sha";

export class PullRequestEventError extends Error {
  readonly hardFailure = true;
  readonly diagnostic: {
    severity: "hard";
    code: PullRequestEventErrorCode;
    message: string;
  };

  constructor(code: PullRequestEventErrorCode, message: string) {
    super(message);
    this.name = "PullRequestEventError";
    this.diagnostic = { severity: "hard", code, message };
  }
}

export interface PullRequestTrustContext {
  readonly eventName: "pull_request";
  readonly pullRequestNumber: number;
  readonly repository: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly baseRepository: string;
  readonly headRepository: string;
  readonly isFork: boolean;
  /** This input adapter only reads immutable Git objects; it has no write path. */
  readonly permissionMode: "read-only";
  readonly headCodeExecuted: false;
  readonly secretsForwarded: false;
  readonly semanticAnalysis: "not-run";
}

export interface PullRequestEventContextOptions {
  readonly eventName?: string;
  readonly repository?: string;
}

function sameRepositoryName(left: string, right: string): boolean {
  return left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US");
}

/** Parse only immutable commit identities and repository ownership from a PR event. */
export function parsePullRequestEvent(
  payload: unknown,
  options: PullRequestEventContextOptions,
): PullRequestTrustContext {
  if (options.eventName !== "pull_request") {
    throw new PullRequestEventError(
      "unsupported-event",
      "Only the pull_request Actions event is supported; pull_request_target is rejected",
    );
  }
  if (!options.repository || !/^[^/\s]+\/[^/\s]+$/.test(options.repository)) {
    throw new PullRequestEventError(
      "repository-mismatch",
      "The expected GitHub repository identity is missing or invalid",
    );
  }

  const parsed = PullRequestEventSchema.safeParse(payload);
  if (!parsed.success) {
    throw new PullRequestEventError(
      "invalid-event-payload",
      "The GitHub pull_request event payload is incomplete or malformed",
    );
  }

  const { repository, pull_request: pullRequest } = parsed.data;
  if (
    !sameRepositoryName(options.repository, repository.full_name) ||
    !sameRepositoryName(
      repository.full_name,
      pullRequest.base.repo.full_name,
    ) ||
    repository.id !== pullRequest.base.repo.id
  ) {
    throw new PullRequestEventError(
      "repository-mismatch",
      "The pull request base does not belong to the configured GitHub repository",
    );
  }

  const baseSha = pullRequest.base.sha.toLowerCase();
  const headSha = pullRequest.head.sha.toLowerCase();
  if (
    !SHA_PATTERN.test(baseSha) ||
    !SHA_PATTERN.test(headSha) ||
    baseSha.length !== headSha.length
  ) {
    throw new PullRequestEventError(
      "invalid-sha",
      "The pull request must provide full, matching-format base and head commit SHAs",
    );
  }

  const baseRepository = pullRequest.base.repo.full_name;
  const headRepository = pullRequest.head.repo.full_name;
  const isFork = pullRequest.head.repo.id !== pullRequest.base.repo.id;
  if (!isFork && !sameRepositoryName(baseRepository, headRepository)) {
    throw new PullRequestEventError(
      "repository-mismatch",
      "The pull request head repository identity is inconsistent",
    );
  }

  return Object.freeze({
    eventName: "pull_request",
    pullRequestNumber: parsed.data.number,
    repository: repository.full_name,
    baseSha,
    headSha,
    baseRepository,
    headRepository,
    isFork,
    permissionMode: "read-only",
    headCodeExecuted: false,
    secretsForwarded: false,
    semanticAnalysis: "not-run",
  });
}
