import { Buffer } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BlobReader,
  FileChangeAssembler,
} from "../../../../src/adapters/input/git/file-change-assembler.js";
import {
  type GitExecuteOptions,
  GitExecutionError,
  type GitExecutionResult,
} from "../../../../src/adapters/input/git/git-executor.js";
import {
  PullRequestEventError,
  parsePullRequestEvent,
} from "../../../../src/adapters/input/github/event-parser.js";
import { PullRequestGitChangeSource } from "../../../../src/adapters/input/github/pull-request-change-source.js";
import {
  type FileChange,
  FileChangeSchema,
} from "../../../../src/domain/file-change.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const ZERO = "0".repeat(40);
const IDS = {
  modifiedBase: "1".repeat(40),
  modifiedHead: "2".repeat(40),
  added: "3".repeat(40),
  deleted: "4".repeat(40),
  renamedBase: "5".repeat(40),
  renamedHead: "6".repeat(40),
};

const repository = (id: number, full_name: string) => ({ id, full_name });
function eventPayload(overrides: Record<string, unknown> = {}) {
  const base = repository(101, "octo/project");
  const head = repository(202, "contributor/project");
  return {
    action: "synchronize",
    number: 12,
    repository: base,
    pull_request: {
      base: { sha: BASE, repo: base },
      head: { sha: HEAD, repo: head, ref: "feature/topic" },
    },
    ...overrides,
  };
}

function rawRecord(
  oldMode: string,
  newMode: string,
  oldOid: string,
  newOid: string,
  status: string,
  paths: readonly string[],
) {
  return `:${oldMode} ${newMode} ${oldOid} ${newOid} ${status}\0${paths.join("\0")}\0`;
}

const patch = [
  [
    "diff --git a/new.ts b/new.ts",
    "new file mode 100644",
    `index ${ZERO.slice(0, 7)}..${IDS.added.slice(0, 7)}`,
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1 @@",
    "+new",
    "",
  ].join("\n"),
  [
    "diff --git a/modify.ts b/modify.ts",
    `index ${IDS.modifiedBase.slice(0, 7)}..${IDS.modifiedHead.slice(0, 7)} 100644`,
    "--- a/modify.ts",
    "+++ b/modify.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
  ].join("\n"),
  [
    "diff --git a/delete.ts b/delete.ts",
    "deleted file mode 100644",
    `index ${IDS.deleted.slice(0, 7)}..${ZERO.slice(0, 7)}`,
    "--- a/delete.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-gone",
    "",
  ].join("\n"),
  [
    "diff --git a/old-name.ts b/new-name.ts",
    "similarity index 90%",
    "rename from old-name.ts",
    "rename to new-name.ts",
    `index ${IDS.renamedBase.slice(0, 7)}..${IDS.renamedHead.slice(0, 7)} 100644`,
    "--- a/old-name.ts",
    "+++ b/new-name.ts",
    "@@ -1 +1 @@",
    "-before",
    "+after",
    "",
  ].join("\n"),
].join("");

const raw = [
  rawRecord("000000", "100644", ZERO, IDS.added, "A", ["new.ts"]),
  rawRecord("100644", "100644", IDS.modifiedBase, IDS.modifiedHead, "M", [
    "modify.ts",
  ]),
  rawRecord("100644", "000000", IDS.deleted, ZERO, "D", ["delete.ts"]),
  rawRecord("100644", "100644", IDS.renamedBase, IDS.renamedHead, "R100", [
    "old-name.ts",
    "new-name.ts",
  ]),
].join("");

const blobs = new Map([
  [IDS.modifiedBase, "old\n"],
  [IDS.modifiedHead, "new\n"],
  [IDS.added, "new\n"],
  [IDS.deleted, "gone\n"],
  [IDS.renamedBase, "before\n"],
  [IDS.renamedHead, "after\n"],
]);
const temporaryRoots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

function fakeAssembler(): FileChangeAssembler {
  const reader: BlobReader = {
    async read(oids) {
      return new Map(
        oids.map((oid) => {
          const content = blobs.get(oid);
          if (content === undefined) throw new Error(`unexpected test OID`);
          return [oid, { oid, type: "blob", payload: Buffer.from(content) }];
        }),
      );
    },
  };
  return new FileChangeAssembler(reader);
}

type GitHandler = (
  args: readonly string[],
  options: GitExecuteOptions,
) => Promise<GitExecutionResult>;

function mockGit(handler?: GitHandler) {
  const calls: { args: readonly string[]; options: GitExecuteOptions }[] = [];
  const execute = vi.fn(async (args: readonly string[], options = {}) => {
    calls.push({ args: [...args], options });
    if (handler) return handler(args, options);
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
      return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse" && args[1] === "--verify")
      return {
        stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
        stderr: "",
        exitCode: 0,
      };
    if (args[0] === "merge-base")
      return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "diff" && args[1] === "--raw")
      return { stdout: raw, stderr: "", exitCode: 0 };
    if (args[0] === "diff" && args[1] === "--patch")
      return { stdout: patch, stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository")
      return { stdout: "false\n", stderr: "", exitCode: 0 };
    throw new Error(`Unexpected Git command: ${args[0]}`);
  });
  return { git: { execute }, calls, execute };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    repository: "octo/project",
    eventName: "pull_request",
    eventPayload: eventPayload(),
    cwd: "D:\\checkout",
    ...overrides,
  };
}

describe("PullRequestGitChangeSource", () => {
  it("resolves merge-base and maps added, modified, deleted, and renamed files", async () => {
    const { git, calls } = mockGit();
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    const changes = await source.collectChanges(input());

    expect(FileChangeSchema.array().parse(changes)).toEqual(changes);
    expect(
      changes.map(({ kind, basePath, targetPath, origin }) => ({
        kind,
        basePath,
        targetPath,
        origin,
      })),
    ).toEqual([
      {
        kind: "added",
        basePath: null,
        targetPath: "new.ts",
        origin: "pull-request",
      },
      {
        kind: "modified",
        basePath: "modify.ts",
        targetPath: "modify.ts",
        origin: "pull-request",
      },
      {
        kind: "deleted",
        basePath: "delete.ts",
        targetPath: null,
        origin: "pull-request",
      },
      {
        kind: "renamed",
        basePath: "old-name.ts",
        targetPath: "new-name.ts",
        origin: "pull-request",
      },
    ]);
    expect(
      calls
        .map(({ args }) => args)
        .find(([command]) => command === "merge-base"),
    ).toEqual(["merge-base", BASE, HEAD]);
    const diffCommands = calls
      .map(({ args }) => args)
      .filter(([command]) => command === "diff");
    expect(diffCommands).toHaveLength(2);
    expect(
      diffCommands.every((args) => args.includes(`${BASE}...${HEAD}`)),
    ).toBe(true);
    expect(changes[1]?.hunks[0]?.lines).toEqual([
      { kind: "deletion", content: "old", baseLine: 1, targetLine: null },
      { kind: "addition", content: "new", baseLine: null, targetLine: 1 },
    ]);
  });

  it("returns an empty list for a PR with no file changes", async () => {
    const { git } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify")
        return {
          stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
          stderr: "",
          exitCode: 0,
        };
      if (args[0] === "merge-base")
        return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "diff") return { stdout: "", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(source.collectChanges(input())).resolves.toEqual([]);
  });

  it("loads the optional Actions event payload from GITHUB_EVENT_PATH", async () => {
    const root = await mkdtemp(join(tmpdir(), "aigit-pr-event-"));
    temporaryRoots.push(root);
    const eventPath = join(root, "event.json");
    await writeFile(eventPath, JSON.stringify(eventPayload()));
    vi.stubEnv("GITHUB_EVENT_PATH", eventPath);
    const { git } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify")
        return {
          stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
          stderr: "",
          exitCode: 0,
        };
      if (args[0] === "merge-base")
        return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "diff") return { stdout: "", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(
      source.collectChanges({
        repository: "octo/project",
        eventName: "pull_request",
      }),
    ).resolves.toEqual([]);
  });

  it("reports shallow checkout as a structured hard failure with fetch-depth guidance", async () => {
    const { git } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify")
        return {
          stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
          stderr: "",
          exitCode: 0,
        };
      if (args[0] === "merge-base")
        throw new GitExecutionError("non-zero-exit", { exitCode: 1 });
      if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository")
        return { stdout: "true\n", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(source.collectChanges(input())).rejects.toMatchObject({
      name: "PullRequestChangeSourceError",
      hardFailure: true,
      diagnostic: {
        severity: "hard",
        code: "shallow-clone",
        hint: expect.stringContaining("fetch-depth: 0"),
      },
    });
  });

  it("distinguishes missing merge-base history from a shallow checkout", async () => {
    const { git } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify")
        return {
          stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
          stderr: "",
          exitCode: 0,
        };
      if (args[0] === "merge-base")
        throw new GitExecutionError("non-zero-exit", { exitCode: 1 });
      if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository")
        return { stdout: "false\n", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(source.collectChanges(input())).rejects.toMatchObject({
      diagnostic: { code: "merge-base-not-found" },
    });
  });

  it("rejects invalid and unavailable commit SHAs before running a diff", async () => {
    const invalid = eventPayload({
      pull_request: {
        base: { sha: BASE, repo: repository(101, "octo/project") },
        head: {
          sha: "--upload-pack=touch-pwned",
          repo: repository(202, "contributor/project"),
        },
      },
    });
    const invalidGit = mockGit();
    const invalidSource = new PullRequestGitChangeSource(
      invalidGit.git,
      fakeAssembler(),
    );
    await expect(
      invalidSource.collectChanges(input({ eventPayload: invalid })),
    ).rejects.toMatchObject({
      diagnostic: { code: "invalid-event-payload" },
    });
    expect(invalidGit.calls).toHaveLength(0);

    const unavailableGit = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        if (args[2] === `${HEAD}^{commit}`)
          throw new GitExecutionError("non-zero-exit", { exitCode: 128 });
        return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const unavailableSource = new PullRequestGitChangeSource(
      unavailableGit.git,
      fakeAssembler(),
    );
    await expect(
      unavailableSource.collectChanges(input()),
    ).rejects.toMatchObject({ diagnostic: { code: "revision-not-found" } });
    expect(
      unavailableGit.calls.some(({ args }) => args[0] === "merge-base"),
    ).toBe(false);
  });

  it("fails explicitly when the checkout has no Git repository root", async () => {
    const { git } = mockGit(async () => {
      throw new GitExecutionError("not-repository", { stderr: "not a repo" });
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(source.collectChanges(input())).rejects.toBeInstanceOf(
      GitExecutionError,
    );
  });

  it("diagnoses an unfetched PR commit as a shallow checkout before merge-base", async () => {
    const { git, calls } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        if (args[2] === `${HEAD}^{commit}`)
          throw new GitExecutionError("non-zero-exit", { exitCode: 128 });
        return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository")
        return { stdout: "true\n", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await expect(source.collectChanges(input())).rejects.toMatchObject({
      diagnostic: {
        code: "shallow-clone",
        hint: expect.stringContaining("fetch-depth: 0"),
      },
    });
    expect(calls.some(({ args }) => args[0] === "merge-base")).toBe(false);
  });

  it("passes only full immutable SHAs as argv and ignores hostile branch names", async () => {
    const maliciousRef = "--upload-pack=$(touch pwned); feature name";
    const payload = eventPayload({
      pull_request: {
        base: { sha: BASE, repo: repository(101, "octo/project") },
        head: {
          sha: HEAD,
          ref: maliciousRef,
          repo: repository(202, "contributor/project"),
        },
      },
    });
    const { git, calls } = mockGit();
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    await source.collectChanges(input({ eventPayload: payload }));

    expect(calls.every(({ args }) => Array.isArray(args))).toBe(true);
    expect(calls.flatMap(({ args }) => args).join(" ")).not.toContain(
      maliciousRef,
    );
    expect(calls.flatMap(({ args }) => args)).toContain(`${BASE}...${HEAD}`);
  });

  it("marks Fork PRs read-only and never forwards secrets or executes head code", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-secret-must-not-be-forwarded");
    const { git, calls } = mockGit(async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { stdout: "D:\\repos\\project\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--verify")
        return {
          stdout: `${args[2]?.startsWith(BASE) ? BASE : HEAD}\n`,
          stderr: "",
          exitCode: 0,
        };
      if (args[0] === "merge-base")
        return { stdout: `${BASE}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "diff") return { stdout: "", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
    const source = new PullRequestGitChangeSource(git, fakeAssembler());
    await source.collectChanges(input());

    expect(source.trustContext).toMatchObject({
      eventName: "pull_request",
      isFork: true,
      permissionMode: "read-only",
      headCodeExecuted: false,
      secretsForwarded: false,
      semanticAnalysis: "not-run",
    });
    expect(JSON.stringify(source.trustContext)).not.toContain("OPENAI_API_KEY");
    expect(JSON.stringify(source.trustContext)).not.toContain(
      "synthetic-secret-must-not-be-forwarded",
    );
    expect(JSON.stringify(calls)).not.toContain(
      "synthetic-secret-must-not-be-forwarded",
    );
    expect(
      calls.every(({ args }) =>
        ["rev-parse", "merge-base", "diff"].includes(args[0] ?? ""),
      ),
    ).toBe(true);
  });

  it("rejects pull_request_target, repository spoofing, and mismatched SHA assertions", () => {
    expect(() =>
      parsePullRequestEvent(eventPayload(), {
        eventName: "pull_request_target",
        repository: "octo/project",
      }),
    ).toThrow(PullRequestEventError);
    expect(() =>
      parsePullRequestEvent(eventPayload(), {
        eventName: "pull_request",
        repository: "attacker/project",
      }),
    ).toThrow(PullRequestEventError);
    expect(() =>
      parsePullRequestEvent(
        eventPayload({ repository: repository(999, "octo/project") }),
        { eventName: "pull_request", repository: "octo/project" },
      ),
    ).toThrow(PullRequestEventError);

    const { git } = mockGit();
    const source = new PullRequestGitChangeSource(git, fakeAssembler());
    return expect(
      source.collectChanges(input({ baseSha: HEAD })),
    ).rejects.toMatchObject({ diagnostic: { code: "invalid-sha" } });
  });

  it("identifies an in-repository PR separately from a Fork PR", () => {
    const sameRepository = repository(101, "octo/project");
    const context = parsePullRequestEvent(
      eventPayload({
        pull_request: {
          base: { sha: BASE, repo: sameRepository },
          head: { sha: HEAD, ref: "feature/local", repo: sameRepository },
        },
      }),
      { eventName: "pull_request", repository: "octo/project" },
    );

    expect(context).toMatchObject({
      isFork: false,
      permissionMode: "read-only",
      secretsForwarded: false,
      headCodeExecuted: false,
    });
  });

  it("uses Git without shell interpretation and preserves schema-checked domain output", async () => {
    const { git, calls } = mockGit();
    const source = new PullRequestGitChangeSource(git, fakeAssembler());

    const changes: FileChange[] = await source.collectChanges(input());

    expect(FileChangeSchema.array().parse(changes)).toHaveLength(4);
    expect(calls[0]?.options.cwd).toBe(resolve("D:\\checkout"));
    expect(
      calls
        .slice(1)
        .every(({ options }) => options.cwd === resolve("D:\\repos\\project")),
    ).toBe(true);
  });
});
