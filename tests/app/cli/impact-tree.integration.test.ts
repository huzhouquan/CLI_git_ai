import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execa } from "execa";
import { it, expect } from "vitest";
it("follows cyclic re-exports and namespaces into unchanged callers in both staged and PR trees", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "aigit-graph-"));
  const git = async (...args: string[]) =>
    (await execa("git", args, { cwd })).stdout;
  const write = (p: string, s: string) => writeFile(join(cwd, p), s);
  try {
    await git("init", "-q");
    await git("config", "user.name", "test");
    await git("config", "user.email", "test@example.invalid");
    await write("api.ts", "export function go(a:string){}\n");
    await write(
      "one.ts",
      "export {go as save} from './api'; export * from './two';\n",
    );
    await write("two.ts", "export * from './one';\n");
    await write("caller.ts", "import * as db from './two'; db.save('x');\n");
    await write(
      "other.ts",
      "import { save as f } from './two'; f('a'); function local(f:Function){f('a')}\n",
    );
    await write("big.ts", " ".repeat(530000));
    await git("add", ".");
    await git("commit", "-qm", "before");
    const base = await git("rev-parse", "HEAD");
    await write("api.ts", "export function go(a:string,id:number){}\n");
    await git("add", "api.ts");
    await write("caller.ts", "throw Error('must not execute')");
    for (const pr of [false, true]) {
      const args = ["--staged"];
      const event = join(cwd, "event.json");
      if (pr) {
        await git("commit", "-qm", "after");
        const head = await git("rev-parse", "HEAD");
        args.splice(0, 1, "--base", base, "--head", head);
        const repo = { id: 1, full_name: "test/repo" };
        await writeFile(
          event,
          JSON.stringify({
            number: 1,
            repository: repo,
            pull_request: {
              base: { sha: base, repo },
              head: { sha: head, repo },
            },
          }),
        );
      }
      const result = await execa(
        process.execPath,
        [
          resolve("dist/app/cli/main.js"),
          "review",
          ...args,
          "--impact",
          "--format",
          "json",
        ],
        {
          cwd,
          env: {
            GITHUB_REPOSITORY: "test/repo",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: event,
          },
        },
      );
      const report = JSON.parse(result.stdout);
      expect(report.coverage.totalFiles).toBe(1);
      expect(
        report.diagnostics
          .filter(
            (d: { code: string }) => d.code === "argument-count-increased",
          )
          .map((d: { path: string }) => d.path)
          .sort(),
      ).toEqual(["caller.ts", "other.ts"]);
      expect(result.stderr).toContain("impact-incomplete");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
it("recognizes an intact moved function without exempting a new module", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "aigit-move-"));
  const git = (...args: string[]) => execa("git", args, { cwd });
  try {
    await git("init", "-q");
    const body = "export function run(x:string){return eval(x);}\n";
    const padding = Array.from(
      { length: 10 },
      (_, i) => `export const a${i}=${i};\n`,
    ).join("");
    await writeFile(join(cwd, "a.ts"), body + padding);
    await git("add", ".");
    await git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    );
    for (const cross of [false, true]) {
      await writeFile(join(cwd, "a.ts"), cross ? padding : padding + body);
      if (cross) await writeFile(join(cwd, "b.ts"), body);
      await git("add", ".");
      const result = await execa(
        process.execPath,
        [
          resolve("dist/app/cli/main.js"),
          "review",
          "--staged",
          "--format",
          "json",
        ],
        { cwd, reject: false },
      );
      expect(result.exitCode, result.stderr).toBe(cross ? 1 : 0);
      expect(JSON.parse(result.stdout).findings[0].tags).toContain(
        "structural-move",
      );
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
