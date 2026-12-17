import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";

// Run from the source checkout after build/pack. No source node_modules junctions.
const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({
  options: {
    archive: { type: "string" },
    "pnpm-path": { type: "string" },
    "store-dir": { type: "string" },
  },
});
assert(values.archive, "Provide --archive <packed .tgz>");
const archive = resolve(values.archive);
const bootstrap = join(root, ".tmp/pnpm-bootstrap/package/bin/pnpm.cjs");
const candidates = [
  values["pnpm-path"],
  /pnpm\.[cm]?js$/.test(process.env.npm_execpath ?? "")
    ? process.env.npm_execpath
    : undefined,
  bootstrap,
  ...(process.env.PATH ?? "")
    .split(delimiter)
    .map((folder) => join(folder, "node_modules/pnpm/bin/pnpm.cjs")),
];
const pnpm = candidates.find((path) => path && existsSync(path));
assert(pnpm, "Provide --pnpm-path <pnpm.cjs> for your installation");
const modules = parse(
  readFileSync(join(root, "node_modules/.modules.yaml"), "utf8"),
);
const store = values["store-dir"] ?? dirname(modules.storeDir);
const required = [
  "dist/app/cli/main.js",
  "dist/app/cli/main.d.ts",
  "dist/domain/index.js",
  "dist/domain/index.d.ts",
  "dist/wasm/tree-sitter.wasm",
  "dist/wasm/tree-sitter-typescript.wasm",
  "dist/wasm/tree-sitter-tsx.wasm",
  "dist/wasm/LICENSE.web-tree-sitter",
  "dist/wasm/LICENSE.vscode-tree-sitter-wasm",
  "README.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "config/ci-review.json",
  "docs/architecture.md",
  "docs/data-model.md",
  "docs/ci-integration.md",
  "docs/benchmark.md",
  "scripts/post-review.mjs",
  "benchmarks/history/manifest.json",
  ".github/workflows/ai-gatekeeper.yml",
  ".env.example",
];
const packed = readFileSync(archive);
const entries = execFileSync("tar", ["-tzf", "-"], {
  encoding: "utf8",
  input: packed,
})
  .trim()
  .split(/\r?\n/);
for (const entry of entries) {
  assert(entry.startsWith("package/") && !entry.includes("\\"), entry);
  assert(!entry.split("/").includes(".."), `Unsafe archive path: ${entry}`);
  assert(
    !/(?:^|\/)(?:node_modules|\.tmp|\.git|\.env)(?:\/|$)/.test(entry),
    entry,
  );
}
for (const path of required) assert(entries.includes(`package/${path}`), path);
assert(entries.filter((entry) => entry.endsWith(".d.ts")).length > 40);
assert(entries.filter((entry) => entry.endsWith(".js")).length > 40);

const temporary = realpathSync(mkdtempSync(join(tmpdir(), "aigit 离线发布 ")));
const installed = join(temporary, "package");
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|localappdata|appdata|home|homedrive|homepath)$/i.test(
      key,
    ),
  ),
);
env.CI = "true";
env.NO_COLOR = "1";
env.GIT_CONFIG_NOSYSTEM = "1";
env.GIT_CONFIG_GLOBAL = join(temporary, "empty-git-config");
writeFileSync(env.GIT_CONFIG_GLOBAL, "");

function run(executable, args, cwd = temporary) {
  return execFileSync(executable, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
try {
  // Avoid passing a Unicode path through the Windows tar command line.
  execFileSync("tar", ["-xzf", "-"], { cwd: temporary, env, input: packed });
  copyFileSync(join(root, "pnpm-lock.yaml"), join(installed, "pnpm-lock.yaml"));
  const manifest = JSON.parse(
    readFileSync(join(installed, "package.json"), "utf8"),
  );
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.bin.aigit, "./dist/app/cli/main.js");
  for (const path of required) assert(existsSync(join(installed, path)), path);
  const installArgs = [
    resolve(pnpm),
    "install",
    "--offline",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--store-dir",
    store,
    "--config.manage-package-manager-versions=false",
    "--config.update-notifier=false",
  ];
  run(process.execPath, [...installArgs, "--prod"], installed);
  assert(!existsSync(join(installed, "node_modules/vitest")));

  const guard = join(temporary, "offline.mjs");
  writeFileSync(
    guard,
    `import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import http2 from "node:http2";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";
const deny = () => { throw new Error("Release smoke forbids network"); };
globalThis.fetch = deny;
globalThis.WebSocket = deny;
http.request = http.get = https.request = https.get = deny;
net.connect = net.createConnection = tls.connect = http2.connect = dgram.createSocket = deny;
net.Socket.prototype.connect = deny;
syncBuiltinESMExports();
`,
  );
  const repository = join(temporary, "独立 Git 仓库");
  mkdirSync(repository);
  run("git", ["init", "--quiet", repository]);
  run("git", ["config", "user.name", "Offline Release"], repository);
  run("git", ["config", "user.email", "offline@example.invalid"], repository);
  run(
    "git",
    ["config", "core.hooksPath", join(temporary, "no-hooks")],
    repository,
  );
  writeFileSync(join(repository, "README.md"), "offline release fixture\n");
  run("git", ["add", "README.md"], repository);
  run("git", ["commit", "--quiet", "-m", "fixture"], repository);
  writeFileSync(
    join(repository, "中文 示例.ts"),
    "export function greet(): string {\n  return '你好😀';\n}\n",
  );
  writeFileSync(
    join(repository, "View.tsx"),
    "export function View() {\n  return <div>离线</div>;\n}\n",
  );
  run("git", ["add", "--", "中文 示例.ts", "View.tsx"], repository);
  const entry = join(installed, "dist/app/cli/main.js");
  const cli = (args, cwd = repository) => {
    const response = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(guard).href, entry, "review", ...args],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.ifError(response.error);
    assert.equal(response.signal, null);
    return response;
  };
  const debug = cli(["--staged", "--debug-context", "--format", "json"]);
  assert.equal(debug.status, 0, debug.stderr);
  assert.equal(debug.stderr, "");
  const units = JSON.parse(debug.stdout);
  for (const path of ["中文 示例.ts", "View.tsx"]) {
    const scoped = units.filter((unit) => unit.path === path);
    assert(scoped.length > 0, `Missing AST: ${path}`);
    assert(scoped.every((unit) => unit.fallbackReason === null));
  }
  const pass = cli(["--staged", "--format", "json"]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).decision.decision, "pass");
  writeFileSync(
    join(repository, "中文 示例.ts"),
    "export function greet(value: string) {\n  return eval(value);\n}\n",
  );
  run("git", ["add", "--", "中文 示例.ts"], repository);
  const formats = {};
  for (const format of ["text", "json", "sarif"]) {
    const response = cli(["--staged", "--format", format]);
    assert.equal(response.status, 1, response.stderr);
    assert.equal(response.stderr, "");
    assert(!response.stdout.includes("\u001b"));
    if (format === "json")
      assert.equal(JSON.parse(response.stdout).decision.decision, "block");
    if (format === "sarif") {
      const report = JSON.parse(response.stdout);
      assert.equal(report.version, "2.1.0");
      assert.equal(report.runs[0].tool.driver.name, "aigit");
      assert(report.runs[0].results.length > 0);
      assert(
        report.runs[0].results.every((result) => result.partialFingerprints),
      );
    }
    formats[format] = response.status;
  }
  const hard = cli(["--staged", "--format", "sarif"], temporary);
  assert.equal(hard.status, 2);
  assert.equal(hard.stdout, "");
  // Full frozen install in the same initially empty extraction, also offline.
  run(process.execPath, installArgs, installed);
  assert(existsSync(join(installed, "node_modules/vitest")));
  process.stdout.write(
    `${JSON.stringify(
      {
        archive,
        sha256: createHash("sha256")
          .update(readFileSync(archive))
          .digest("hex"),
        bytes: readFileSync(archive).length,
        entries: entries.length,
        javascriptFiles: entries.filter((path) => path.endsWith(".js")).length,
        declarationFiles: entries.filter((path) => path.endsWith(".d.ts"))
          .length,
        wasm: required.filter((path) => path.endsWith(".wasm")),
        licenses: required.filter((path) => path.includes("LICENSE")),
        installation:
          "offline frozen-lockfile; production-only smoke, then full development dependencies; ignore-scripts",
        sourceNodeModulesLinked: false,
        ast: ["typescript", "tsx"],
        exitCodes: {
          pass: pass.status,
          blockingFormats: formats,
          hardFailure: hard.status,
        },
      },
      null,
      2,
    )}\n`,
  );
} finally {
  const child = relative(realpathSync(tmpdir()), temporary);
  assert(
    child &&
      !isAbsolute(child) &&
      child !== ".." &&
      !child.startsWith(`..${sep}`),
  );
  assert(temporary.startsWith(join(realpathSync(tmpdir()), "aigit 离线发布 ")));
  rmSync(temporary, { recursive: true, force: true });
}
