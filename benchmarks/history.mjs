import "./offline-guard.ts";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { manifest, snapshot } from "./history/snapshots.mjs";
import { score } from "./history/metrics.ts";

const guard = new URL("./offline-guard.ts", import.meta.url).href;
const loader = import.meta.resolve("tsx");
function replay(path, before, after, expected, id, rule) {
  const cwd = mkdtempSync(join(tmpdir(), "aigit-history-"));
  const git = (...args) => execFileSync("git", args, { cwd });
  try {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(file, before);
    git("add", "--", path);
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "base",
    );
    writeFileSync(file, after);
    git("add", "--", path);
    const config = join(cwd, "policy.json");
    writeFileSync(
      config,
      JSON.stringify({
        semantic: { enabled: false },
        policy: {
          minSeverityToBlock: "warning",
          minConfidenceToBlock: 0,
          ignoredRuleIds: [
            "debug-rule",
            "dangerous-api-rule",
            "secret-rule",
          ].filter((r) => r !== rule),
        },
      }),
    );
    const proc = spawnSync(
      process.execPath,
      [
        "--import",
        loader,
        "--import",
        guard,
        resolve("dist/app/cli/main.js"),
        "review",
        "--staged",
        "--format",
        "json",
        "--config",
        config,
      ],
      { cwd, encoding: "utf8", timeout: 30000 },
    );
    if (proc.error || ![0, 1].includes(proc.status))
      throw Error(`${id} tool error: ${proc.error ?? proc.stderr}`);
    const report = JSON.parse(proc.stdout);
    if (!report.coverage.complete || report.coverage.totalFiles !== 1)
      throw Error(`${id} incomplete coverage`);
    const hits = report.findings.filter((f) => f.ruleId === rule);
    const risks = hits.map((f) => f.risk);
    const targetOnly = hits.some((f) => f.location?.side === "target")
      ? "block"
      : "pass";
    return {
      id,
      expected,
      targetOnly,
      baseline: risks.length ? "block" : "pass",
      incremental: proc.status ? "block" : "pass",
      exit: proc.status,
      risks,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
function summarize(rows) {
  const incremental = score(rows, "incremental");
  if (incremental.fp + incremental.fn) process.exitCode = 1;
  return {
    targetOnly: score(rows, "targetOnly"),
    baseline: score(rows, "baseline"),
    incremental,
    rows,
  };
}
const fn = "function run(x:string){return eval(x);}\n";
const pad = Array.from({ length: 12 }, (_, i) => `const n${i}=${i};\n`).join(
  "",
);
const synthetic = [
  ["add", "void 0;", "eval(x);", "block"],
  ["remove", "eval(x);", "void 0;", "pass"],
  ["string", "void 0;", "const text = 'eval(x)';", "pass"],
  ["move", fn + pad, pad + fn, "pass"],
  ["changed argument", "eval(x);", "eval(y);", "block"],
  ["duplicate", fn, `${fn}eval(x);\n`, "block"],
  ["format", fn, "function run(x: string) { return eval( x ); }\n", "pass"],
];
const result = {
  mode: "offline",
  providerUsage: null,
  real: summarize(
    manifest.map((r) =>
      replay(
        r.path,
        snapshot(r, "parent"),
        snapshot(r, "head"),
        r.expected,
        r.head,
        "debug-rule",
      ),
    ),
  ),
  synthetic: summarize(
    synthetic.map(([id, b, a, label]) =>
      replay("case.ts", b, a, label, id, "dangerous-api-rule"),
    ),
  ),
};
console.log(JSON.stringify(result, null, 2));
