// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Assert literal GitHub Actions expressions, not JS interpolation.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { z } from "zod";

const text = await readFile(".github/workflows/ai-gatekeeper.yml", "utf8");
const document = parseDocument(text, { uniqueKeys: true });
const stepSchema = z.object({
  id: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  if: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  "continue-on-error": z.boolean().optional(),
});
const workflow = z
  .object({
    on: z
      .object({ pull_request: z.object({ types: z.array(z.string()) }) })
      .strict(),
    permissions: z.record(z.string(), z.string()),
    jobs: z.record(
      z.string(),
      z.object({
        if: z.string(),
        needs: z.array(z.string()).optional(),
        permissions: z.record(z.string(), z.string()),
        "timeout-minutes": z.number(),
        steps: z.array(stepSchema),
        outputs: z.record(z.string(), z.string()).optional(),
      }),
    ),
  })
  .parse(document.toJS());
const jobs = workflow.jobs;
const reviews = [jobs["review-trusted"], jobs["review-readonly"]];
const steps = Object.values(jobs).flatMap((job) => job.steps);

describe("AI Gatekeeper YAML contract", () => {
  it("parses YAML with unique keys and pull_request only", () => {
    expect(document.errors).toEqual([]);
    expect(workflow.on.pull_request.types).toContain("synchronize");
    expect(workflow.permissions).toEqual({});
  });
  it("limits automatic reviews to opted-in same-repository requests", () => {
    const job = jobs["post-review"];
    expect(
      Object.entries(jobs)
        .filter(([, j]) => j.permissions["pull-requests"] === "write")
        .map(([k]) => k),
    ).toEqual(["post-review"]);
    expect(job.if).toContain("vars.AIGIT_POST_REVIEW == 'true'");
    expect(job.if).toContain(
      "head.repo.id == github.event.pull_request.base.repo.id",
    );
    expect(job.steps[0].with?.ref).toContain("pull_request.base.sha");
    expect(job.steps.at(-1)?.run).toBe("node scripts/post-review.mjs");
    expect(JSON.stringify(job)).not.toMatch(/OPENAI_API_KEY|secrets\./);
  });
  it("pins all actions to 40-digit SHAs with version comments", () => {
    for (const step of steps.filter((step) => step.uses)) {
      expect(step.uses).toMatch(/^[\w-]+\/[\w/-]+@[a-f0-9]{40}$/);
      expect(
        text.split("\n").find((line) => line.includes(step.uses ?? "")),
      ).toMatch(/# v\d+\.\d+\.\d+/);
    }
  });
  it("builds base code and treats head as data with full history and no credentials", () => {
    for (const job of reviews) {
      const checkout = job.steps.filter((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkout).toHaveLength(2);
      expect(checkout[0].with?.ref).toBe(
        "${{ github.event.pull_request.base.sha }}",
      );
      expect(checkout[1].with?.ref).toBe(
        "${{ github.event.pull_request.head.sha }}",
      );
      expect(checkout[1].with?.path).toBe("pr-data");
      for (const step of checkout)
        expect(step.with).toMatchObject({
          "fetch-depth": 0,
          "persist-credentials": false,
        });
      for (const step of job.steps.filter((step) => step.run)) {
        expect(step.run).not.toMatch(
          /cd\s+pr-data|working-directory|checkout.*head|git\s+(?:reset|switch)/,
        );
        expect(step.run).not.toContain("${{ github.event");
      }
      expect(JSON.stringify(job)).toContain(
        "--frozen-lockfile --ignore-scripts",
      );
    }
  });
  it("isolates Fork and Dependabot from secrets, writes and shared cache", () => {
    const readonly = jobs["review-readonly"];
    expect(readonly.if).toContain(
      "head.repo.id != github.event.pull_request.base.repo.id",
    );
    expect(readonly.if).toContain("github.actor == 'dependabot[bot]'");
    expect(readonly.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(readonly)).not.toMatch(
      /secrets\.|OPENAI_API_KEY|actions\/cache/,
    );
    const trusted = jobs["review-trusted"];
    expect(trusted.permissions).toEqual({ contents: "read" });
    expect(trusted.if).toContain(
      "head.repo.id == github.event.pull_request.base.repo.id",
    );
    expect(trusted.if).toContain("github.actor != 'dependabot[bot]'");
    const secretSteps = trusted.steps.filter((step) =>
      JSON.stringify(step).includes("secrets."),
    );
    expect(secretSteps).toHaveLength(1);
    expect(secretSteps[0].id).toBe("review");
    expect(secretSteps[0].env?.OPENAI_API_KEY).toContain(
      "vars.AIGIT_ENABLE_SEMANTIC == 'true'",
    );
  });
  it("pins pnpm, caches trusted dependencies only and bounds execution time", () => {
    for (const job of Object.values(jobs))
      expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
    for (const job of reviews) {
      expect(
        job.steps.some(
          (step) =>
            step.run === "npm install --global pnpm@10.30.3 --ignore-scripts",
        ),
      ).toBe(true);
      expect(
        job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))
          ?.with,
      ).toMatchObject({ "node-version": "22", "package-manager-cache": false });
    }
    const cache = jobs["review-trusted"].steps.find((step) =>
      step.uses?.startsWith("actions/cache@"),
    );
    expect(cache?.with?.key).toContain("aigit-trusted-");
    expect(cache?.with?.["restore-keys"]).toBeUndefined();
    expect(cache?.with?.path).toBe("${{ runner.temp }}/aigit-pnpm-store");
  });
  it("grants upload privileges only to an opt-in trusted data-only job", () => {
    expect(
      Object.entries(jobs)
        .filter(([, job]) => job.permissions["security-events"] === "write")
        .map(([name]) => name),
    ).toEqual(["publish-sarif"]);
    const job = jobs["publish-sarif"];
    expect(job.if).toContain("always()");
    expect(job.if).toContain(
      "head.repo.id == github.event.pull_request.base.repo.id",
    );
    expect(job.if).toContain("vars.AIGIT_UPLOAD_SARIF == 'true'");
    expect(job.steps.some((step) => step.uses?.includes("checkout"))).toBe(
      false,
    );
    const upload = job.steps.find((step) => step.id === "upload");
    expect(upload?.if).toContain("always()");
    expect(upload?.uses).toMatch(
      /^github\/codeql-action\/upload-sarif@[a-f0-9]{40}$/,
    );
    expect(upload?.with).toMatchObject({
      sarif_file: "report/aigit-report.sarif",
      sha: "${{ github.event.pull_request.head.sha }}",
      ref: "refs/pull/${{ github.event.pull_request.number }}/head",
    });
    expect(upload?.["continue-on-error"]).toBe(true);
  });
  it("retains SARIF after failure and restores the exit code after publication", () => {
    for (const job of reviews) {
      const review = job.steps.find((step) => step.id === "review");
      expect(review?.run).toContain('--base "$BASE_SHA" --head "$HEAD_SHA"');
      expect(review?.run).toContain("--format sarif");
      expect(review?.run).toContain("code=$?");
      expect(review?.run).toContain('>> "$GITHUB_OUTPUT"');
      expect(review?.["continue-on-error"]).toBeUndefined();
      const artifact = job.steps.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      );
      expect(artifact?.if).toBe("always()");
      expect(artifact?.with?.path).toBe(
        "${{ runner.temp }}/aigit-report.sarif",
      );
      expect(artifact?.with?.name).toContain("github.run_attempt");
    }
    expect(jobs.gate.needs).toEqual([
      "review-trusted",
      "review-readonly",
      "publish-sarif",
    ]);
    expect(jobs.gate.if).toBe("always()");
    expect(jobs.gate.permissions).toEqual({});
    expect(jobs.gate.steps[0].run).toContain('exit "$code"');
  });
  it("documents supported configuration and a trackable empty-key template", async () => {
    const env = await readFile(".env.example", "utf8");
    expect(env).toMatch(/OPENAI_API_KEY=\r?\n/);
    expect(env).toContain("AIGIT_ENABLE_SEMANTIC");
    expect(env).toContain("AIGIT_UPLOAD_SARIF");
    expect(env).toContain("does NOT auto-load");
    expect(await readFile(".gitignore", "utf8")).toContain("!.env.example");
  });
});

async function bashPath() {
  if (process.platform !== "win32") return "bash";
  const git = (await execa("where.exe", ["git"])).stdout.split(/\r?\n/)[0];
  return resolve(dirname(git), "../bin/bash.exe");
}
describe("actual YAML shell exit codes (offline)", () => {
  it.each([0, 1, 2, 7])(
    "captures and restores code %i",
    async (code) => {
      const root = await mkdtemp(join(tmpdir(), "aigit-workflow-"));
      try {
        const bash = await bashPath();
        for (const [index, job] of reviews.entries()) {
          const output = join(root, `output-${index}`);
          const script =
            job.steps.find((step) => step.id === "review")?.run ?? "";
          const simulated = script.replace(
            /^.*node dist\/app\/cli\/main\.js.*$/m,
            '(exit "$SIMULATED_CODE")',
          );
          expect(simulated).not.toBe(script);
          await execa(
            bash,
            ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", simulated],
            {
              env: {
                SIMULATED_CODE: String(code),
                RUNNER_TEMP: root,
                GITHUB_OUTPUT: output,
                GITHUB_STEP_SUMMARY: join(root, "summary"),
              },
            },
          );
          const captured = (await readFile(output, "utf8")).match(
            /exit_code=(\d+)/,
          )?.[1];
          const result = await execa(
            bash,
            [
              "--noprofile",
              "--norc",
              "-e",
              "-o",
              "pipefail",
              "-c",
              jobs.gate.steps[0].run ?? "",
            ],
            {
              env: {
                TRUSTED_CODE: index === 0 ? captured : "",
                READONLY_CODE: index === 1 ? captured : "",
                TRUSTED_RESULT: index === 0 ? "success" : "skipped",
                READONLY_RESULT: index === 1 ? "success" : "skipped",
                GITHUB_STEP_SUMMARY: join(root, "summary"),
              },
              reject: false,
            },
          );
          expect(result.exitCode).toBe(code <= 2 ? code : 2);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    20000,
  );
  it.each(["failure", "cancelled", "missing"])(
    "keeps setup %s as tool error",
    async (state) => {
      const root = await mkdtemp(join(tmpdir(), "aigit-setup-"));
      try {
        const result = await execa(
          await bashPath(),
          ["--noprofile", "--norc", "-c", jobs.gate.steps[0].run ?? ""],
          {
            env: {
              TRUSTED_CODE: state === "missing" ? "" : "1",
              READONLY_CODE: "",
              TRUSTED_RESULT: state,
              READONLY_RESULT: "skipped",
              GITHUB_STEP_SUMMARY: join(root, "summary"),
            },
            reject: false,
          },
        );
        expect(result.exitCode).toBe(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
