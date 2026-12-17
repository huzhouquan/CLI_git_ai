import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const root = mkdtempSync(join(tmpdir(), "aigit-bench-"));
const cli = resolve("dist/app/cli/main.js");
const repeats = Number(process.argv[2] ?? 3);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 50)
  throw Error("Use 1 to 50 repeats");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const results = [];
try {
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  for (const count of [1, 10, 50, 100]) {
    for (let i = 0; i < count; i++)
      writeFileSync(join(root, `file${i}.ts`), `export const x = ${i};\n`);
    git("add", "--", "*.ts");
    const times = [];
    const trace = join(root, "trace").replaceAll("\\", "/");
    function run(traced) {
      const start = performance.now();
      const out = execFileSync(
        process.execPath,
        [cli, "review", "--staged", "--format", "json"],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, GIT_TRACE2_EVENT: traced ? trace : "0" },
        },
      );
      const elapsed = Math.round(performance.now() - start);
      const data = JSON.parse(out);
      if (
        data.coverage.analyzedFiles !== count ||
        !data.coverage.complete ||
        data.findings.length
      )
        throw Error("invalid run");
      return elapsed;
    }
    for (let n = 0; n < repeats; n++) times.push(run(false));
    writeFileSync(trace, "");
    run(true);
    const gitStarts = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "start").length;
    const sorted = [...times].sort((a, b) => a - b);
    const percentile = (p) => sorted[Math.ceil(p * repeats) - 1];
    results.push({
      count,
      times,
      medianMs: percentile(0.5),
      p95Ms: percentile(0.95),
      gitStarts,
    });
  }
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        node: process.version,
        git: git("--version").trim(),
        repeats,
        results,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
