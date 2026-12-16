import { describe, expect, it, vi } from "vitest";
import {
  createGitHubReviewArtifact,
  GitHubPRReviewReporter,
  GitHubRESTReviewClient,
  githubReviewArtifactDigest,
  type TrustedReviewContext,
} from "../../../../src/adapters/output/github/index.js";
import {
  change,
  finding,
  review,
  sourceSecretFixture,
  syntheticKey,
} from "../fixtures.js";

const binding = {
  repository: "owner/repo",
  pullRequestNumber: 42,
  runId: "1234",
  headSha: "a".repeat(40),
};
function setup() {
  const result = review([finding({ severity: "error" })]);
  const artifact = createGitHubReviewArtifact(
    result.findings,
    result.decision,
    binding,
  );
  const context: TrustedReviewContext = {
    ...binding,
    currentHeadSha: binding.headSha,
    expectedArtifactDigest: githubReviewArtifactDigest(artifact),
    gateDecision: result.decision,
    changes: [change()],
    canWrite: true,
    isFork: false,
  };
  const client = {
    getHead: vi.fn().mockResolvedValue(binding.headSha),
    createReview: vi.fn().mockResolvedValue(undefined),
  };
  const summary = vi.fn();
  const reporter = new GitHubPRReviewReporter({
    client,
    token: "dummy-offline-token",
    summary,
  });
  return { artifact, context, client, summary, reporter };
}
describe("GitHubPRReviewReporter (offline)", () => {
  it.each(["posted", "fallback"] as const)(
    "redacts source-discovered secrets in %s reviews using only a mock client",
    async (mode) => {
      const { secret, result, changes } = sourceSecretFixture();
      const artifact = createGitHubReviewArtifact(
        result.findings,
        result.decision,
        binding,
      );
      const { context, client, summary } = setup();
      context.expectedArtifactDigest = githubReviewArtifactDigest(artifact);
      context.gateDecision = result.decision;
      context.changes = changes;
      context.canWrite = mode === "posted";
      const reporter = new GitHubPRReviewReporter({
        client,
        summary,
        token: "dummy-offline-token",
      });
      const report = await reporter.report(artifact, context);
      expect(report.status).toBe(mode);
      expect(report.gateDecision).toBe(result.decision);
      expect(report.summary).toContain("&#91;REDACTED&#93;");
      expect(JSON.stringify(report)).not.toContain(secret);
      expect(JSON.stringify(summary.mock.calls)).not.toContain(secret);
      if (mode === "posted") {
        expect(client.createReview).toHaveBeenCalledOnce();
        const payload = client.createReview.mock.calls[0][1];
        expect(payload.comments).toHaveLength(1);
        expect(JSON.stringify(payload)).not.toContain(secret);
        expect(payload.comments[0].body).toContain("&#91;REDACTED&#93;");
      } else {
        expect(client.getHead).not.toHaveBeenCalled();
        expect(client.createReview).not.toHaveBeenCalled();
      }
    },
  );

  it("submits a commit-bound COMMENT with RIGHT changed-line coordinates", async () => {
    const { reporter, artifact, context, client } = setup();
    const before = JSON.stringify(context.gateDecision);
    const result = await reporter.report(artifact, context);
    expect(result.status).toBe("posted");
    expect(client.getHead).toHaveBeenCalledTimes(1);
    expect(client.createReview).toHaveBeenCalledWith(
      binding,
      expect.objectContaining({
        commit_id: binding.headSha,
        event: "COMMENT",
        body: expect.stringContaining("BLOCK"),
        comments: [
          expect.objectContaining({
            path: "src/中文 100%.ts",
            line: 2,
            side: "RIGHT",
          }),
        ],
      }),
      "dummy-offline-token",
    );
    expect(result.gateDecision).toBe(context.gateDecision);
    expect(JSON.stringify(context.gateDecision)).toBe(before);
  });
  it.each(["missing-token", "read-only", "fork"])(
    "falls back without API calls: %s",
    async (mode) => {
      const { artifact, context, client, summary } = setup();
      context.canWrite = mode !== "read-only";
      context.isFork = mode === "fork";
      const result = await new GitHubPRReviewReporter({
        client,
        summary,
        token: mode === "missing-token" ? undefined : "dummy",
      }).report(artifact, context);
      expect(result.status).toBe("fallback");
      expect(result.summary).toContain("BLOCK");
      expect(client.getHead).not.toHaveBeenCalled();
      expect(client.createReview).not.toHaveBeenCalled();
      expect(summary).toHaveBeenCalledOnce();
    },
  );
  it.each([403, 401, 500])(
    "isolates HTTP %i with no retries or gate changes",
    async (status) => {
      const { artifact, context, client, reporter } = setup();
      client.createReview.mockRejectedValue(
        Object.assign(new Error(syntheticKey), { status }),
      );
      const result = await reporter.report(artifact, context);
      expect(result.status).toBe("fallback");
      expect(result.gateDecision.status).toBe("block");
      expect(result.gateDecision).toBe(context.gateDecision);
      expect(client.createReview).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(syntheticKey);
    },
  );
  it.each(["local", "remote"])("rejects stale %s head", async (mode) => {
    const { artifact, context, client, reporter } = setup();
    if (mode === "local") context.currentHeadSha = "b".repeat(40);
    else client.getHead.mockResolvedValue("b".repeat(40));
    const result = await reporter.report(artifact, context);
    expect(result.status).toBe("rejected");
    expect(result.diagnostic).toContain("stale");
    expect(client.createReview).not.toHaveBeenCalled();
  });
  it.each(["repository", "pullRequestNumber", "runId", "headSha"] as const)(
    "rejects mismatched %s provenance",
    async (field) => {
      const { artifact, context, client, reporter } = setup();
      const payload = JSON.parse(artifact);
      payload.binding[field] =
        field === "repository"
          ? "other/repo"
          : field === "pullRequestNumber"
            ? 43
            : field === "headSha"
              ? "b".repeat(40)
              : "9999";
      const forged = JSON.stringify(payload);
      context.expectedArtifactDigest = githubReviewArtifactDigest(forged);
      expect((await reporter.report(forged, context)).diagnostic).toBe(
        "artifact-origin-mismatch",
      );
      expect(client.getHead).not.toHaveBeenCalled();
    },
  );
  it("rejects tampered bytes even when origin fields match", async () => {
    const { artifact, context, client, reporter } = setup();
    expect((await reporter.report(`${artifact} `, context)).diagnostic).toBe(
      "artifact-integrity-mismatch",
    );
    expect(client.getHead).not.toHaveBeenCalled();
  });
  it("rejects invalid schema and forged gate decisions", async () => {
    const { artifact, context, client, reporter } = setup();
    const payload = JSON.parse(artifact);
    payload.decision = review([]).decision;
    let altered = JSON.stringify(payload);
    context.expectedArtifactDigest = githubReviewArtifactDigest(altered);
    expect((await reporter.report(altered, context)).diagnostic).toBe(
      "artifact-decision-mismatch",
    );
    payload.findings[0].shouldBlock = false;
    altered = JSON.stringify(payload);
    context.expectedArtifactDigest = githubReviewArtifactDigest(altered);
    const result = await reporter.report(altered, context);
    expect(result.status).toBe("fallback");
    expect(result.gateDecision.status).toBe("block");
    expect(client.getHead).not.toHaveBeenCalled();
  });
  it("rejects oversized artifacts before parsing or HTTP", async () => {
    const { artifact, context, client } = setup();
    const result = await new GitHubPRReviewReporter({
      client,
      token: "dummy",
      maxArtifactBytes: 20,
    }).report(artifact, context);
    expect(result.diagnostic).toBe("artifact-size-limit");
    expect(client.getHead).not.toHaveBeenCalled();
  });
  it("keeps base and file anchors in summary only; redacts secrets", async () => {
    const { context, client, reporter } = setup();
    const findings = [
      finding({
        location: {
          path: "old.ts",
          side: "base",
          range: { startLine: 99, endLine: 99 },
        },
        message: syntheticKey,
      }),
      finding({ location: null }),
    ];
    const artifact = createGitHubReviewArtifact(
      findings,
      context.gateDecision,
      binding,
    );
    context.expectedArtifactDigest = githubReviewArtifactDigest(artifact);
    const result = await reporter.report(artifact, context);
    expect(result.status).toBe("posted");
    const payload = client.createReview.mock.calls[0][1];
    expect(payload.comments).toEqual([]);
    expect(payload.body).toContain("base:99-99");
    expect(payload.body).toContain("base-side-deletion-context");
    expect(payload.body).not.toContain(syntheticKey);
  });
  it("isolates failure of the local summary sink", async () => {
    const { context, artifact, client } = setup();
    const result = await new GitHubPRReviewReporter({
      client,
      summary: () => {
        throw new Error("disk full");
      },
    }).report(artifact, context);
    expect(result.diagnostic).toContain("local-summary-write-failed");
    expect(result.gateDecision.status).toBe("block");
  });
  it("constructs multiline comments only for contiguous changed lines", async () => {
    const { context, client, reporter } = setup();
    const file = change();
    file.hunks = [
      {
        baseRange: null,
        targetRange: { startLine: 2, endLine: 3 },
        lines: [
          { kind: "addition", baseLine: null, targetLine: 2, content: "first" },
          {
            kind: "addition",
            baseLine: null,
            targetLine: 3,
            content: "second",
          },
        ],
      },
    ];
    context.changes = [file];
    const item = finding({
      location: {
        path: file.targetPath ?? "",
        side: "target",
        range: { startLine: 2, endLine: 3 },
      },
    });
    const artifact = createGitHubReviewArtifact(
      [item],
      context.gateDecision,
      binding,
    );
    context.expectedArtifactDigest = githubReviewArtifactDigest(artifact);
    expect((await reporter.report(artifact, context)).status).toBe("posted");
    expect(client.createReview.mock.calls[0][1].comments[0]).toMatchObject({
      line: 3,
      start_line: 2,
      side: "RIGHT",
      start_side: "RIGHT",
    });
  });
  it("retains complete local summary when API payload exceeds its budget", async () => {
    const { context, client, reporter } = setup();
    const items = Array.from({ length: 51 }, (_, index) =>
      finding({ fingerprint: `fingerprint-${index}` }),
    );
    const artifact = createGitHubReviewArtifact(
      items,
      context.gateDecision,
      binding,
    );
    context.expectedArtifactDigest = githubReviewArtifactDigest(artifact);
    const result = await reporter.report(artifact, context);
    expect(result.diagnostic).toBe("review-size-limit");
    expect(result.summary.match(/遗留调试输出/g)).toHaveLength(51);
    expect(client.getHead).not.toHaveBeenCalled();
  });
  it("handles malformed JSON without discarding the trusted blocking decision", async () => {
    const { context, reporter, client } = setup();
    const artifact = "{invalid";
    context.expectedArtifactDigest = githubReviewArtifactDigest(artifact);
    const result = await reporter.report(artifact, context);
    expect(result.status).toBe("fallback");
    expect(result.gateDecision.status).toBe("block");
    expect(client.getHead).not.toHaveBeenCalled();
  });
  it("handles head lookup failures without submitting a review", async () => {
    const { context, artifact, reporter, client } = setup();
    client.getHead.mockRejectedValue(new Error("offline"));
    expect((await reporter.report(artifact, context)).status).toBe("fallback");
    expect(client.getHead).toHaveBeenCalledOnce();
    expect(client.createReview).not.toHaveBeenCalled();
  });
  it("reports explicit permission diagnostics from the HTTP client", async () => {
    const { context, artifact } = setup();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("denied", { status: 403 }));
    const reporter = new GitHubPRReviewReporter({
      token: "dummy",
      client: new GitHubRESTReviewClient(request),
    });
    const result = await reporter.report(artifact, context);
    expect(result.diagnostic).toBe("github-permission-denied");
    expect(result.gateDecision.status).toBe("block");
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("GitHubRESTReviewClient (mock fetch only)", () => {
  it("uses GET then POST, commit binding, bearer auth and no redirects", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ head: { sha: binding.headSha } })),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 201 }));
    const client = new GitHubRESTReviewClient(request);
    expect(await client.getHead(binding, "dummy")).toBe(binding.headSha);
    const payload = {
      commit_id: binding.headSha,
      event: "COMMENT" as const,
      body: "summary",
      comments: [],
    };
    await client.createReview(binding, payload, "dummy");
    expect(request).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/owner/repo/pulls/42/reviews",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(payload),
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer dummy" }),
      }),
    );
  });
  it("does not retry or expose a 403 response body", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(syntheticKey, { status: 403 }));
    await expect(
      new GitHubRESTReviewClient(request).getHead(binding, "dummy"),
    ).rejects.toThrow("GitHub review request failed");
    expect(request).toHaveBeenCalledOnce();
  });
});
