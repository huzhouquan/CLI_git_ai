import "./offline-guard.ts";
import { CoverageHardFailure } from "../dist/engine/coverage/coverage-tracker.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectStagedChanges } from "../dist/adapters/input/git/staged-git-change-source.js";
import { ReviewConfigSchema } from "../dist/app/cli/review-config.js";
import { runReviewPipeline } from "../dist/app/cli/review-pipeline.js";
import { ModelTimeoutError } from "../dist/ports/semantic-reviewer.js";

const cwd = mkdtempSync(join(tmpdir(), "aigit-offline-"));
try {
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "demo.ts"), "export const answer = 42;\n");
  execFileSync("git", ["add", "demo.ts"], { cwd });
  const changes = await collectStagedChanges({ cwd });
  const rows = [];
  for (const [name, expectedCalls, complete] of [
    ["timeout", 1, false],
    ["missing-usage", 1, true],
    ["cached", 0, true],
    ["over-budget", 0, false],
  ]) {
    let calls = 0;
    const run = runReviewPipeline(
      changes,
      ReviewConfigSchema.parse({
        semantic: { enabled: true, model: "offline-double" },
        budget: name === "over-budget" ? { repoMaxTokens: 1 } : {},
      }),
      new AbortController().signal,
      {
        async review() {
          calls++;
          if (name === "timeout") throw new ModelTimeoutError();
          return {
            rawFindings: [],
            usage: {
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
            },
            latencyMs: 0,
          };
        },
      },
      undefined,
      join(cwd, "markers"),
    );
    if (name === "timeout") {
      await assert.rejects(run, (error) => {
        assert.ok(error instanceof CoverageHardFailure);
        assert.equal(error.report.coverage.complete, false);
        assert.ok(
          error.report.issues.some((i) => i.errorCode === "model-timeout"),
        );
        const diagnostics = error.report.issues.map((i) => i.reason);
        assert.ok(diagnostics.includes("required-analyzer-unavailable"));
        rows.push({
          name,
          calls,
          complete,
          diagnostics,
          decision: "tool-error",
        });
        return true;
      });
      assert.equal(calls, expectedCalls);
      continue;
    }
    const result = await run;
    const diagnostics = result.result.diagnostics.map((d) => d.code);
    assert.equal(calls, expectedCalls, name);
    assert.equal(result.result.coverage.complete, complete, name);
    assert.equal(
      result.result.decision.status,
      name === "over-budget" ? "block" : "pass",
    );
    assert.equal(diagnostics.includes("semantic-cache-hit"), name === "cached");
    if (name === "over-budget") assert.ok(diagnostics.includes("over-budget"));
    rows.push({
      name,
      calls,
      complete,
      diagnostics,
      decision: result.result.decision.status,
    });
  }
  console.log(
    JSON.stringify({ mode: "offline", providerUsage: null, rows }, null, 2),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
