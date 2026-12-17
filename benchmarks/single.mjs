import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
const baseline = resolve(process.argv[2]);
const current = resolve("dist/app/cli/main.js");
const cwd = mkdtempSync(join(tmpdir(), "aigit-single-"));
try {
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "app.ts"), "export const n=1;\n");
  git("add", "app.ts");
  const trace = join(cwd, "trace").replaceAll("\\", "/");
  const run = (cli, traced = false) => {
    const start = performance.now();
    const stdout = execFileSync(
      process.execPath,
      [cli, "review", "--staged", "--format", "json"],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_TRACE2_EVENT: traced ? trace : "0" },
      },
    );
    const elapsed = Math.round(performance.now() - start);
    const report = JSON.parse(stdout);
    assert.equal(report.coverage.analyzedFiles, 1);
    assert.equal(report.coverage.complete, true);
    return elapsed;
  };
  const samples = { baseline: [], current: [] };
  const paths = { baseline, current };
  for (let i = 0; i < 12; i++)
    for (const k of i % 2 ? ["current", "baseline"] : ["baseline", "current"])
      samples[k].push(run(paths[k]));
  const results = {};
  for (const k of Object.keys(samples)) {
    const values = samples[k].toSorted((a, b) => a - b);
    writeFileSync(trace, "");
    run(paths[k], true);
    results[k] = {
      ms: samples[k],
      p50: values[5],
      p95: values[11],
      gitStarts: readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s))
        .filter((e) => e.event === "start").length,
    };
  }
  console.log(
    JSON.stringify(
      { platform: process.platform, node: process.version, results },
      null,
      2,
    ),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
