import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectStagedChanges } from "../dist/adapters/input/git/staged-git-change-source.js";
import { PullRequestGitChangeSource } from "../dist/adapters/input/github/pull-request-change-source.js";
import { buildDebugContext } from "../dist/app/cli/debug-context.js";
import { impactOf, attachSignatures } from "../dist/engine/context/impact.js";
import { CharacterTokenCounter } from "../dist/ports/token-counter.js";

const counter = new CharacterTokenCounter();
const repo = { id: 1, full_name: "huzhouquan/CLI_git_ai" };
const rows = [];
async function measure(name, changes, expected) {
  const files = changes.filter(
    (c) => /\.tsx?$/.test(c.targetPath ?? c.basePath) && !c.isBinary,
  );
  const context = await buildDebugContext(
    files,
    new AbortController().signal,
    true,
  );
  const units = structuredClone(context.units);
  const bodies = () => units.flatMap((u) => u.context.map((b) => b.content));
  const ast = bodies();
  const impacts = impactOf(files);
  attachSignatures(units, impacts);
  const scenarios = {
    diff: files.flatMap((f) =>
      f.hunks.flatMap((h) => h.lines.map((l) => l.content)),
    ),
    full: files.flatMap((f) =>
      [f.base?.content, f.target?.content].filter(Boolean),
    ),
    ast,
    linked: bodies(),
  };
  const estimates = Object.fromEntries(
    Object.entries(scenarios).map(([key, blocks]) => [
      key,
      counter.countTokens(blocks.join("\n")),
    ]),
  );
  assert.equal(impacts.length, expected, name);
  rows.push({
    name,
    files: files.length,
    expected,
    detected: impacts.length,
    estimates,
  });
}
for (const head of [
  "67ca080ec69503a4d2ad1e436a26f5d3e3512934",
  "7c71619568f8a3cb9420c23fd318ecdeedc4c361",
]) {
  const base = execFileSync("git", ["rev-parse", `${head}^`], {
    encoding: "utf8",
  }).trim();
  const changes = await new PullRequestGitChangeSource().collectChanges({
    repository: repo.full_name,
    eventName: "pull_request",
    eventPayload: {
      number: 1,
      repository: repo,
      pull_request: { base: { repo, sha: base }, head: { repo, sha: head } },
    },
  });
  await measure(
    `${base}...${head}`,
    changes.filter((c) => c.targetPath?.startsWith("src/")),
    0,
  );
}
const cwd = mkdtempSync(join(tmpdir(), "aigit-context-"));
const git = (...args) => execFileSync("git", args, { cwd });
try {
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "api.ts"), "export function save(x:string){}\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "initial",
  );
  writeFileSync(
    join(cwd, "api.ts"),
    "export function save(x:string,id:number){}\n",
  );
  for (const [call, expected] of [
    ["write('x');", 1],
    ["write('x',1);", 0],
  ]) {
    writeFileSync(
      join(cwd, "app.ts"),
      `import {save as write} from './api.js';\n${call}\n`,
    );
    git("add", ".");
    await measure(
      expected ? "missing argument" : "updated caller",
      (await collectStagedChanges({ cwd })).changes,
      expected,
    );
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
console.log(
  JSON.stringify({ mode: "offline", providerUsage: null, rows }, null, 2),
);
