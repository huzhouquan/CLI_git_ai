import { describe, expect, test, vi } from "vitest";
import {
  DEFAULT_GIT_MAX_BUFFER_BYTES,
  DEFAULT_GIT_TIMEOUT_MS,
  GitExecutionError,
  GitExecutor,
  type GitProcessOutcome,
  type GitProcessRunner,
} from "../../../../src/adapters/input/git/git-executor.js";

function fakeRunner(outcome: GitProcessOutcome): GitProcessRunner {
  return vi.fn(async () => outcome);
}

describe("GitExecutor", () => {
  test("passes a literal argument array, cwd and default limits", async () => {
    const runner = fakeRunner({
      stdout: "output\n",
      stderr: "hint\n",
      exitCode: 0,
    });
    const executor = new GitExecutor(runner);
    const args = [
      "diff",
      "--cached",
      "--",
      "folder with spaces/a;$(echo x).ts",
    ];

    await expect(
      executor.execute(args, { cwd: "C:\\work space\\repo" }),
    ).resolves.toEqual({
      stdout: "output\n",
      stderr: "hint\n",
      exitCode: 0,
    });
    expect(runner).toHaveBeenCalledExactlyOnceWith("git", args, {
      cwd: "C:\\work space\\repo",
      timeout: DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
      signal: undefined,
    });
  });

  test("passes explicit timeout, buffer limit and AbortSignal", async () => {
    const runner = fakeRunner({ exitCode: 0 });
    const signal = new AbortController().signal;
    await new GitExecutor(runner).execute(["status"], {
      cwd: "/tmp/repo with spaces",
      timeout: 1200,
      maxBuffer: 4096,
      signal,
    });
    expect(runner).toHaveBeenCalledExactlyOnceWith("git", ["status"], {
      cwd: "/tmp/repo with spaces",
      timeout: 1200,
      maxBuffer: 4096,
      signal,
    });
  });

  test.each([
    [{ code: "ENOENT" }, "git-not-found"],
    [
      { exitCode: 128, stderr: "fatal: not a git repository (or any parent)" },
      "not-repository",
    ],
    [{ timedOut: true, stderr: "process timed out" }, "timeout"],
    [{ isCanceled: true }, "cancelled"],
    [{ isMaxBuffer: true }, "max-buffer"],
    [{ exitCode: 2, stderr: "fatal: invalid option" }, "non-zero-exit"],
  ] as const)("classifies a failed process as %s", async (outcome, kind) => {
    await expect(
      new GitExecutor(fakeRunner(outcome)).execute(["status"]),
    ).rejects.toMatchObject({
      name: "GitExecutionError",
      kind,
      exitCode: "exitCode" in outcome ? outcome.exitCode : null,
      stderr: "stderr" in outcome ? outcome.stderr : "",
    });
  });

  test("preserves stderr and exit code on a business failure", async () => {
    const executor = new GitExecutor(
      fakeRunner({
        exitCode: 129,
        stdout: "partial",
        stderr: "unknown option\n",
      }),
    );
    try {
      await executor.execute(["bad-option"]);
      throw new Error("Expected a GitExecutionError");
    } catch (error) {
      expect(error).toBeInstanceOf(GitExecutionError);
      expect(error).toMatchObject({
        kind: "non-zero-exit",
        exitCode: 129,
        stdout: "partial",
        stderr: "unknown option\n",
      });
      expect((error as Error).message).toContain("unknown option");
    }
  });

  test("classifies a rejected spawn error and retains its cause", async () => {
    const spawnError = Object.assign(new Error("spawn git ENOENT"), {
      code: "ENOENT",
    });
    const runner: GitProcessRunner = vi.fn(async () => {
      throw spawnError;
    });
    await expect(
      new GitExecutor(runner).execute(["status"]),
    ).rejects.toMatchObject({
      kind: "git-not-found",
      cause: spawnError,
    });
  });

  test("recognizes an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = fakeRunner({ exitCode: 0 });
    const executor = new GitExecutor(runner);
    await expect(
      executor.execute(["status"], { signal: controller.signal }),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(runner).not.toHaveBeenCalled();
  });

  test("runs the installed Git executable through execa", async () => {
    const result = await new GitExecutor().execute(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^git version /);
    expect(result.stderr).toBe("");
  });
});
