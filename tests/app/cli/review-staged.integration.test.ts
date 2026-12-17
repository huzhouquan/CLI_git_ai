import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { FileChangeSchema } from "../../../src/domain/file-change.js";
import { StagedGitChangeSource } from "../../../src/adapters/input/git/staged-git-change-source.js";
it("aligns file-to-directory replacements and repeated blobs while skipping oversized input", async () => {
  const dir = await repository();
  await writeFile(join(dir, "old.ts"), "old");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-qm", "base"]);
  await rm(join(dir, "old.ts"));
  await (await import("node:fs/promises")).mkdir(join(dir, "old.ts"));
  for (const p of ["old.ts/a.ts", "中文.ts"])
    await writeFile(join(dir, p), "const x=1;\n");
  await writeFile(join(dir, "b.ts"), "x".repeat(80));
  await git(dir, ["add", "."]);
  const { changes, diagnostics } =
    await new StagedGitChangeSource().collectStagedChanges({
      cwd: dir,
      maxBlobBytes: 30,
    });
  expect(changes.map((c) => c.targetPath)).toEqual([
    null,
    "old.ts/a.ts",
    "中文.ts",
  ]);
  expect(changes[1].target?.revisionId).toBe(changes[2].target?.revisionId);
  expect(diagnostics).toEqual([{ path: "b.ts", reason: "blob-too-large" }]);
});
const cli = resolve("dist/app/cli/main.js");
const dirs: string[] = [];
async function repository(init = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aigit CLI 中文 "));
  dirs.push(dir);
  if (init) {
    await git(dir, ["init", "-q"]);
    await git(dir, ["config", "user.email", "test@example.invalid"]);
    await git(dir, ["config", "user.name", "Test"]);
    await git(dir, ["config", "core.autocrlf", "false"]);
  }
  return dir;
}
const git = (cwd: string, args: string[]) => execa("git", args, { cwd });
const run = (cwd: string, args = ["--staged"]) =>
  execa(
    process.execPath,
    [cli, "review", "--debug-changes", ...args, "--cwd", cwd],
    {
      reject: false,
    },
  );
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

describe("built review --staged CLI", () => {
  it("outputs one schema-valid JSON array for an added file, even after worktree removal", async () => {
    const dir = await repository();
    await writeFile(join(dir, "中文 file.ts"), "const staged = 1;\n");
    await git(dir, ["add", "."]);
    await rm(join(dir, "中文 file.ts"));
    const result = await run(dir, ["--staged", "--format", "json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const changes = FileChangeSchema.array().parse(JSON.parse(result.stdout));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: "added",
      targetPath: "中文 file.ts",
      target: { content: "const staged = 1;\n" },
    });
    expect(changes[0]?.hunks[0]?.lines[0]?.content).toBe("const staged = 1;");
  });

  it("keeps both snapshots and hunks anchored to staged modifications", async () => {
    const dir = await repository();
    await writeFile(join(dir, "file.ts"), "base\n");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-qm", "base"]);
    await writeFile(join(dir, "file.ts"), "staged\n");
    await git(dir, ["add", "."]);
    await writeFile(join(dir, "file.ts"), "dirty\n");
    const result = await run(dir);
    expect(result.exitCode).toBe(0);
    const [change] = FileChangeSchema.array().parse(JSON.parse(result.stdout));
    expect(change?.base?.content).toBe("base\n");
    expect(change?.target?.content).toBe("staged\n");
    expect(change?.hunks[0]?.lines.map((line) => line.content)).toEqual([
      "base",
      "staged",
    ]);
    expect(result.stdout).not.toContain("dirty");
  });

  it("reports binary and oversized skips only on stderr", async () => {
    const dir = await repository();
    await writeFile(join(dir, "binary.bin"), Buffer.from([0, 10, 255]));
    await writeFile(
      join(dir, "large.txt"),
      Buffer.alloc(20 * 1024 * 1024 + 1, 65),
    );
    await git(dir, ["add", "."]);
    const result = await run(dir);
    expect(result.exitCode).toBe(0);
    const changes = FileChangeSchema.array().parse(JSON.parse(result.stdout));
    expect(changes).toHaveLength(1);
    expect(changes[0]?.isBinary).toBe(true);
    expect(result.stderr).toContain('"reason":"binary"');
    expect(result.stderr).toContain('"reason":"blob-too-large"');
  });

  it("returns an empty array for an unborn empty Index", async () => {
    const result = await run(await repository());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toBe("");
  });

  it("reports Git failure with code 2 and empty stdout", async () => {
    const result = await run(await repository(false));
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/not a git repository/i);
  });

  it.each([
    ["--format", "json"],
    ["--staged", "--format", "text"],
    ["--staged", "--unknown"],
  ])("rejects invalid CLI options %j", async (...args) => {
    const result = await run(await repository(), args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("collects rename, deletion and mode-only metadata", async () => {
    const dir = await repository();
    for (const file of ["old.txt", "delete.txt", "mode.sh"])
      await writeFile(join(dir, file), `${file}\n`);
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-qm", "base"]);
    await git(dir, ["mv", "old.txt", "新 name.txt"]);
    await git(dir, ["rm", "delete.txt"]);
    await git(dir, ["update-index", "--chmod=+x", "mode.sh"]);
    const result = await run(dir);
    expect(result.exitCode).toBe(0);
    const changes = FileChangeSchema.array().parse(JSON.parse(result.stdout));
    expect(changes.map((change) => change.kind)).toEqual(
      expect.arrayContaining(["renamed", "deleted", "modified"]),
    );
    expect(
      changes.find((change) => change.targetPath === "mode.sh")?.hunks,
    ).toEqual([]);
  });

  it("propagates cancellation without returning partial changes", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new StagedGitChangeSource().collectStagedChanges({
        cwd: await repository(),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ kind: "cancelled" });
  });
});
