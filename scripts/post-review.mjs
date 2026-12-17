// Runs from the base SHA. Never executes or imports code from the reviewed checkout.
import { PullRequestGitChangeSource } from "../dist/adapters/input/github/pull-request-change-source.js";
import { runReviewPipeline } from "../dist/app/cli/review-pipeline.js";
import { ReviewConfigSchema } from "../dist/app/cli/review-config.js";
import {
  GitHubPRReviewReporter,
  createGitHubReviewArtifact,
  githubReviewArtifactDigest,
} from "../dist/adapters/output/github/pr-review-reporter.js";
const token = process.env.AIGIT_REVIEW_TOKEN;
delete process.env.AIGIT_REVIEW_TOKEN;
const source = new PullRequestGitChangeSource();
const signal = AbortSignal.timeout(120000);
const changes = await source.collectChanges({ cwd: "pr-data", signal });
const trust = source.trustContext;
if (!trust || trust.isFork || process.env.GITHUB_ACTOR === "dependabot[bot]")
  throw Error("Read-only context");
const binding = {
  repository: trust.repository,
  pullRequestNumber: trust.pullRequestNumber,
  headSha: trust.headSha,
  runId: process.env.GITHUB_RUN_ID,
};
const { result } = await runReviewPipeline(
  { changes, diagnostics: [] },
  ReviewConfigSchema.parse({
    policy: { coveragePolicy: { onDegradation: "fail-open" } },
  }),
  signal,
);
const artifact = createGitHubReviewArtifact(
  result.findings,
  result.decision,
  binding,
);
const report = await new GitHubPRReviewReporter({ token }).report(artifact, {
  ...binding,
  expectedArtifactDigest: githubReviewArtifactDigest(artifact),
  currentHeadSha: trust.headSha,
  gateDecision: result.decision,
  changes,
  canWrite: true,
  isFork: false,
});
console.log("Deterministic review", report.status, report.diagnostic);
if (report.status !== "posted") process.exitCode = 1;
