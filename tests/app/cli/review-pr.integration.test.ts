import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Ajv } from "ajv";
import formatsModule from "ajv-formats";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";

const cli = resolve("dist/app/cli/main.js");
const roots: string[] = [];
const git = (cwd: string, args: string[]) => execa("git", args, { cwd });
async function fixture(fork: boolean, source: string, failClosed = false) {
  const cwd = await mkdtemp(join(tmpdir(), "aigit-pr-cli-"));
  roots.push(cwd);
  await git(cwd, ["init", "-q"]);
  await git(cwd, ["config", "user.name", "Offline Test"]);
  await git(cwd, ["config", "user.email", "offline@example.invalid"]);
  await git(cwd, ["config", "core.autocrlf", "false"]);
  await writeFile(join(cwd, "code.ts"), "export const clean = 1;\n");
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"]);
  const base = (await git(cwd, ["rev-parse", "HEAD"])).stdout;
  await writeFile(join(cwd, "code.ts"), source);
  await git(cwd, ["add", "."]);
  await git(cwd, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "head"]);
  const head = (await git(cwd, ["rev-parse", "HEAD"])).stdout;
  // The CLI must use immutable blobs even when worktree contents disagree.
  await writeFile(
    join(cwd, "code.ts"),
    "throw new Error('MUST NOT EXECUTE');\n",
  );
  const repository = { id: 1, full_name: "owner/project" };
  const event = join(cwd, "event.json");
  await writeFile(
    event,
    JSON.stringify({
      number: 7,
      repository,
      pull_request: {
        base: { sha: base, repo: repository },
        head: {
          sha: head,
          repo: fork ? { id: 2, full_name: "fork/project" } : repository,
        },
      },
    }),
  );
  const config = join(cwd, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      semantic: { enabled: true },
      policy: {
        coveragePolicy: {
          onDegradation: failClosed ? "fail-closed" : "fail-open",
        },
      },
    }),
  );
  const preload = join(cwd, "offline.mjs");
  await writeFile(
    preload,
    "globalThis.fetch = async () => { throw new Error('No network permitted in this test'); };\n",
  );
  return { cwd, base, head, event, config, preload };
}
const ajv = new Ajv({ strict: false });
(formatsModule as unknown as (ajv: Ajv) => void)(ajv);
const validate = ajv.compile(
  JSON.parse(
    await readFile(
      "tests/adapters/output/sarif/fixtures/sarif-schema-2.1.0.json",
      "utf8",
    ),
  ),
);
afterEach(async () => {
  for (const cwd of roots.splice(0))
    await rm(cwd, { recursive: true, force: true });
});
describe("built PR CLI (offline immutable Git fixtures)", () => {
  it.each([
    [false, "export const clean = 2;\n", false, 0],
    [true, "export const clean = 2;\n", false, 0],
    [true, "eval(untrusted);\n", false, 1],
    [true, "export const clean = 2;\n", true, 1],
  ] as const)(
    "Fork=%s, source=%s, failClosed=%s => %i",
    async (fork, source, failClosed, code) => {
      const f = await fixture(fork, source, failClosed);
      const result = await execa(
        process.execPath,
        [
          "--import",
          pathToFileURL(f.preload).href,
          cli,
          "review",
          "--base",
          f.base,
          "--head",
          f.head,
          "--cwd",
          f.cwd,
          "--config",
          f.config,
          "--format",
          "sarif",
        ],
        {
          reject: false,
          env: {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: f.event,
            GITHUB_REPOSITORY: "owner/project",
            OPENAI_API_KEY: fork ? "dummy-must-not-be-used" : "",
            NO_COLOR: "1",
          },
        },
      );
      expect(result.exitCode, result.stderr).toBe(code);
      const sarif = JSON.parse(result.stdout);
      expect(validate(sarif), JSON.stringify(validate.errors)).toBe(true);
      expect(sarif.runs[0].properties.coverage.complete).toBe(false);
      expect(sarif.runs[0].properties.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "semantic-skipped",
          message: expect.stringContaining(
            fork ? "fork-pr" : "missing-api-key",
          ),
        }),
      );
      expect(result.stdout).not.toContain("MUST NOT EXECUTE");
      expect(result.stdout).not.toContain("dummy-must-not-be-used");
    },
    20000,
  );
  it.each(["mismatched-sha", "mixed-modes", "missing-head"])(
    "rejects %s with tool exit 2",
    async (mode) => {
      const f = await fixture(true, "eval(untrusted);\n");
      const args = [
        "--base",
        mode === "mismatched-sha" ? "f".repeat(40) : f.base,
      ];
      if (mode !== "missing-head") args.push("--head", f.head);
      if (mode === "mixed-modes") args.push("--staged");
      const result = await execa(
        process.execPath,
        [cli, "review", ...args, "--cwd", f.cwd, "--format", "sarif"],
        {
          reject: false,
          env: {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: f.event,
            GITHUB_REPOSITORY: "owner/project",
            OPENAI_API_KEY: "",
          },
        },
      );
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
    },
    20000,
  );
});
