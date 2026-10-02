import { z } from "zod";
import type { FileChange } from "../../../domain/file-change.js";
import { type Finding, FindingSchema } from "../../../domain/finding.js";
import {
  type GateDecision,
  GateDecisionSchema,
} from "../../../domain/gate-decision.js";
import { digest } from "../safety.js";
import {
  GitHubAnnotationsReporter,
  type GitHubFindingPresentation,
  markdownText,
} from "./annotations-reporter.js";

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const BindingSchema = z.strictObject({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  pullRequestNumber: z.number().int().positive(),
  runId: z.string().regex(/^\d+$/),
  headSha: sha,
});
const ArtifactSchema = z.strictObject({
  version: z.literal(1),
  binding: BindingSchema,
  findings: z.array(FindingSchema),
  decision: GateDecisionSchema,
});
export type GitHubReviewBinding = z.infer<typeof BindingSchema>;

export function createGitHubReviewArtifact(
  findings: readonly Finding[],
  decision: GateDecision,
  binding: GitHubReviewBinding,
): string {
  return JSON.stringify(
    ArtifactSchema.parse({ version: 1, binding, findings, decision }),
  );
}
export const githubReviewArtifactDigest = digest;

export interface PRReviewPayload {
  commit_id: string;
  event: "COMMENT";
  body: string;
  comments: {
    path: string;
    line: number;
    side: "RIGHT";
    body: string;
    start_line?: number;
    start_side?: "RIGHT";
  }[];
}
export interface GitHubReviewClient {
  getHead(binding: GitHubReviewBinding, token: string): Promise<string>;
  createReview(
    binding: GitHubReviewBinding,
    payload: PRReviewPayload,
    token: string,
  ): Promise<void>;
}

class GitHubRequestError extends Error {
  constructor(readonly status: number) {
    super("GitHub review request failed");
  }
}

/** No shell, hooks, environment secrets, or retries. Fetch can be replaced in offline hosts. */
export class GitHubRESTReviewClient implements GitHubReviewClient {
  constructor(private readonly request: typeof fetch = fetch) {}
  private async call(
    binding: GitHubReviewBinding,
    token: string,
    payload?: PRReviewPayload,
  ): Promise<Response> {
    BindingSchema.parse(binding);
    const response = await this.request(
      `https://api.github.com/repos/${binding.repository}/pulls/${binding.pullRequestNumber}${payload ? "/reviews" : ""}`,
      {
        method: payload ? "POST" : "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new GitHubRequestError(response.status);
    return response;
  }
  async getHead(binding: GitHubReviewBinding, token: string): Promise<string> {
    const response = await this.call(binding, token);
    return z.object({ head: z.object({ sha }) }).parse(await response.json())
      .head.sha;
  }
  async createReview(
    binding: GitHubReviewBinding,
    payload: PRReviewPayload,
    token: string,
  ): Promise<void> {
    await this.call(binding, token, payload);
  }
}

export interface TrustedReviewContext extends GitHubReviewBinding {
  /** Obtain these from the trusted job, never from the downloaded artifact itself. */
  expectedArtifactDigest: string;
  currentHeadSha: string;
  gateDecision: GateDecision;
  changes: readonly FileChange[];
  canWrite: boolean;
  isFork: boolean;
}
export interface PRReviewReport {
  status: "posted" | "fallback" | "rejected";
  diagnostic: string;
  gateDecision: GateDecision;
  summary: string;
  fallbacks: GitHubFindingPresentation[];
}
export interface GitHubPRReviewReporterOptions {
  client?: GitHubReviewClient;
  token?: string;
  maxArtifactBytes?: number;
  /** Local summary file sink. Receives escaped Markdown; never executable workflow commands. */
  summary?: (text: string) => void | Promise<void>;
}

export class GitHubPRReviewReporter {
  constructor(private readonly options: GitHubPRReviewReporterOptions = {}) {}

  async report(
    artifact: string,
    context: TrustedReviewContext,
  ): Promise<PRReviewReport> {
    let summary = `aigit gate: ${context.gateDecision.status.toUpperCase()}`;
    let fallbacks: GitHubFindingPresentation[] = [];
    const finish = async (
      status: PRReviewReport["status"],
      diagnostic: string,
    ): Promise<PRReviewReport> => {
      let code = diagnostic;
      try {
        await this.options.summary?.(`${summary}\n\nReport: ${diagnostic}`);
      } catch {
        code = `${diagnostic}; local-summary-write-failed`;
      }
      return {
        status,
        diagnostic: code,
        summary,
        fallbacks,
        gateDecision: context.gateDecision,
      };
    };
    try {
      const limit = this.options.maxArtifactBytes ?? 1_048_576;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        Buffer.byteLength(artifact, "utf8") > limit
      )
        return finish("rejected", "artifact-size-limit");
      // A digest is only provenance evidence when delivered via a separately trusted channel.
      if (digest(artifact) !== context.expectedArtifactDigest)
        return finish("rejected", "artifact-integrity-mismatch");
      const input = ArtifactSchema.parse(JSON.parse(artifact));
      const binding = BindingSchema.parse({
        repository: context.repository,
        pullRequestNumber: context.pullRequestNumber,
        runId: context.runId,
        headSha: context.headSha,
      });
      if (
        Object.entries(binding).some(
          ([key, value]) =>
            input.binding[key as keyof GitHubReviewBinding] !== value,
        )
      )
        return finish("rejected", "artifact-origin-mismatch");
      if (
        JSON.stringify(input.decision) !==
        JSON.stringify(GateDecisionSchema.parse(context.gateDecision))
      )
        return finish("rejected", "artifact-decision-mismatch");
      if (
        !sha.safeParse(context.currentHeadSha).success ||
        context.headSha !== context.currentHeadSha
      )
        return finish("rejected", "stale-head");
      const rendered = new GitHubAnnotationsReporter().render(
        input.findings,
        context.gateDecision,
        context.changes,
        this.options.token ? [this.options.token] : [],
      );
      summary = rendered.summary;
      fallbacks = rendered.findings.filter((item) => !item.anchor);
      if (!this.options.token || !context.canWrite || context.isFork)
        return finish("fallback", "read-only-or-missing-token");
      const payload: PRReviewPayload = {
        commit_id: binding.headSha,
        event: "COMMENT",
        body: summary,
        comments: rendered.findings.flatMap((item) =>
          item.anchor
            ? [
                {
                  path: item.anchor.path,
                  line: item.anchor.line,
                  side: "RIGHT" as const,
                  ...(item.anchor.startLine !== item.anchor.line
                    ? {
                        start_line: item.anchor.startLine,
                        start_side: "RIGHT" as const,
                      }
                    : {}),
                  body: `${markdownText(item.title)}\n\n${markdownText(item.message)}`,
                },
              ]
            : [],
        ),
      };
      // Avoid API limits without partial posting or lossy truncation; retain the complete local summary.
      if (
        payload.comments.length > 50 ||
        Buffer.byteLength(JSON.stringify(payload), "utf8") > 60_000
      )
        return finish("fallback", "review-size-limit");
      const client = this.options.client ?? new GitHubRESTReviewClient();
      if (
        (await client.getHead(binding, this.options.token)) !== binding.headSha
      )
        return finish("rejected", "stale-remote-head");
      await client.createReview(binding, payload, this.options.token);
      return finish("posted", "review-posted");
    } catch (error) {
      // Never expose exception bodies (which may include credentials) or alter the gate.
      if (
        error instanceof GitHubRequestError &&
        (error.status === 401 || error.status === 403)
      )
        return finish("fallback", "github-permission-denied");
      return finish("fallback", "review-unavailable-or-invalid-report");
    }
  }
}
