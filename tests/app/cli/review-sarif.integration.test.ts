import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";
import { Ajv } from "ajv";
import formatsModule from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { ReviewResultSchema } from "../../../src/domain/review-result.js";
it("reuses only clean validated semantic batches and invalidates on config or source changes", async () => {
  const cwd = await repository();
  const path = await config(cwd, { semantic: { enabled: true } });
  const hook = await preload(
    cwd,
    `globalThis.fetch = async () => new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'[]'}}]}),{status:200});`,
  );
  const cache = join(cwd, "cache");
  const review = async (hit: boolean) => {
    const result = await run(
      cwd,
      "json",
      ["--cache-dir", cache, "--config", path],
      hook,
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr.includes("semantic-cache-hit")).toBe(hit);
  };
  await review(false);
  await review(true);
  await review(true);
  const [name] = await (await import("node:fs/promises")).readdir(cache);
  expect(name).toMatch(/^[a-f0-9]{64}$/);
  await writeFile(join(cache, name), "corrupt");
  await review(false);
  await config(cwd, { semantic: { enabled: true, model: "new-model" } });
  await review(false);
  await writeFile(join(cwd, "中文 %.ts"), "export const changed=2;");
  await git(cwd, ["add", "中文 %.ts"]);
  await review(false);
}, 20000);
const cli = resolve("dist/app/cli/main.js");
const roots: string[] = [];
const git = (cwd: string, args: string[]) => execa("git", args, { cwd });
async function repository(
  source = "export const clean = 1;\n",
  name = "中文 %.ts",
) {
  const cwd = await mkdtemp(join(tmpdir(), "aigit-gate-"));
  roots.push(cwd);
  await git(cwd, ["init", "-q"]);
  await git(cwd, ["config", "core.autocrlf", "false"]);
  await writeFile(join(cwd, name), source);
  await git(cwd, ["add", "."]);
  return cwd;
}
async function config(cwd: string, data: unknown) {
  const path = join(cwd, "review-config.json");
  await writeFile(path, JSON.stringify(data));
  return path;
}
async function preload(cwd: string, source: string) {
  const path = join(cwd, "preload.mjs");
  await writeFile(path, source);
  return ["--import", pathToFileURL(path).href];
}
const run = (
  cwd: string,
  format: string,
  args: string[] = [],
  nodeArgs: string[] = [],
) =>
  execa(
    process.execPath,
    [
      ...nodeArgs,
      cli,
      "review",
      "--staged",
      "--cwd",
      cwd,
      "--format",
      format,
      ...args,
    ],
    {
      reject: false,
      env: { OPENAI_API_KEY: "synthetic-only-test-key", NO_COLOR: "1" },
      timeout: 20000,
    },
  );
const ajv = new Ajv({ strict: false, allErrors: true });
(formatsModule as unknown as (ajv: Ajv) => void)(ajv);
const validate = ajv.compile(
  JSON.parse(
    await readFile(
      new URL(
        "../../adapters/output/sarif/fixtures/sarif-schema-2.1.0.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
);
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

describe("built CLI policy gate", () => {
  it("checks named import aliases against staged signatures only", async () => {
    const cwd = await repository(
      "export function save(x:string){}\n",
      "api.ts",
    );
    await git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    ]);
    await writeFile(
      join(cwd, "api.ts"),
      "export function save(x:string,id:number){}\n",
    );
    await writeFile(
      join(cwd, "consumer.ts"),
      "import {save as store} from './api.js';\nstore('x');\nstore('x',2);\nfunction run(store:Function){store(1)}\n",
    );
    await git(cwd, ["add", "."]);
    await writeFile(join(cwd, "api.ts"), "export function save(x:string){}\n");
    const result = await run(cwd, "json", ["--impact"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const items = JSON.parse(result.stdout).diagnostics.filter(
      (d: { code: string }) => d.code === "argument-count-increased",
    );
    expect(items).toHaveLength(1);
    expect(items[0].message).toContain("consumer.ts:2");
  }, 20000);
  it.each([
    ["eval(x);", "", 0, "resolved"],
    ["eval(x);", "eval(x); // legacy", 0, "existing"],
    ["eval(x);", "eval( x );", 0, "existing"],
    [
      "function run(){eval(x);}",
      "function run() {\n  eval(x);\n}",
      0,
      "existing",
    ],
    ["function run(){eval(x);}", "function next(){eval(x);}", 1, "modified"],
    [
      "function run(){eval(x);}",
      "function run(){if (y) eval(x);}",
      1,
      "modified",
    ],
    ["eval('a b');", "eval('ab');", 1, "modified"],
    ["eval(x);", "eval(user);", 1, "modified"],
    ["eval(x);", "eval(x); eval(y);", 1, "uncertain"],
    ["eval(x);", "JSON.parse(x);", 0, "resolved"],
    ["const x=0;", "eval(x);", 1, "introduced"],
    [
      "const x=0;",
      "function run(Function:(x:string)=>string){return Function('x')}",
      0,
      undefined,
    ],
  ] as const)(
    "compares %s with %s",
    async (before, after, code, risk) => {
      const cwd = await repository(`${before}\n`, "a.ts");
      await git(cwd, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "base",
      ]);
      await writeFile(join(cwd, "a.ts"), after ? `${after}\n` : "");
      await writeFile(join(cwd, "README.md"), "docs");
      await git(cwd, ["add", "."]);
      const result = await run(cwd, "json");
      expect(result.exitCode, result.stderr).toBe(code);
      const report = ReviewResultSchema.parse(JSON.parse(result.stdout));
      expect(report.findings[0]?.risk).toBe(risk);
      expect(report.coverage.totalFiles).toBe(1);
    },
    20000,
  );
  it("excludes pure renames and empty files without claiming review", async () => {
    const cwd = await repository("export const x=1;\n", "a.ts");
    await git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    ]);
    await git(cwd, ["mv", "a.ts", "b.ts"]);
    await writeFile(join(cwd, "empty.ts"), "");
    await git(cwd, ["add", "."]);
    const result = await run(cwd, "json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).coverage.totalFiles).toBe(0);
  });
  it("explains incorrect formats", async () => {
    const result = await run(await repository(), "bad");
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("FORMAT_INVALID");
  });
  it.each([
    ["return eval(userInput);", 1],
    ["return 2;", 0],
  ] as const)(
    "keeps a healthy changed function reliable beside an unchanged syntax error: %s",
    async (replacement, code) => {
      const base =
        "function broken() {\n  const = ;\n}\n\nfunction valid() {\n  return 1;\n}\n";
      const cwd = await repository(base);
      await git(cwd, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "base",
      ]);
      await writeFile(
        join(cwd, "中文 %.ts"),
        base.replace("return 1;", replacement),
      );
      await git(cwd, ["add", "中文 %.ts"]);
      for (const format of ["text", "json", "sarif"]) {
        const output = await run(cwd, format);
        expect(output.exitCode, output.stderr).toBe(code);
        expect(output.stderr).toBe("");
        if (format === "json") {
          const result = ReviewResultSchema.parse(JSON.parse(output.stdout));
          expect(result.coverage.complete).toBe(true);
          expect(result.diagnostics).toEqual([]);
          if (code === 1)
            expect(result.findings).toEqual([
              expect.objectContaining({
                ruleId: "dangerous-api-rule",
                confidence: 1,
                location: expect.objectContaining({
                  range: { startLine: 6, endLine: 6 },
                }),
              }),
            ]);
          else expect(result.findings).toEqual([]);
        } else if (format === "sarif")
          expect(validate(JSON.parse(output.stdout))).toBe(true);
      }
    },
    15000,
  );

  it.each([
    ["pass", "export const clean = 1;", 0],
    ["block", "eval(userInput);", 1],
  ] as const)(
    "returns identical text/json/sarif exit codes for %s",
    async (_, source, code) => {
      const cwd = await repository(source);
      // Worktree edits cannot replace staged evidence.
      await writeFile(join(cwd, "中文 %.ts"), "const dirty = 'not staged';");
      for (const format of ["text", "json", "sarif"]) {
        const result = await run(cwd, format);
        expect(result.exitCode, result.stderr).toBe(code);
        expect(result.stderr).toBe("");
        expect(result.stdout).not.toContain("\u001b");
        expect(result.stdout).not.toContain("not staged");
        if (format === "json") {
          const review = ReviewResultSchema.parse(JSON.parse(result.stdout));
          expect(review.decision.status).toBe(code ? "block" : "pass");
          expect(review.coverage.complete).toBe(true);
        } else if (format === "sarif") {
          expect(
            validate(JSON.parse(result.stdout)),
            JSON.stringify(validate.errors),
          ).toBe(true);
        } else
          expect(result.stdout).toContain(code ? "GATE BLOCK" : "GATE PASS");
      }
    },
  );
  it.each(["fail-open", "fail-closed"] as const)(
    "keeps all formats consistent under soft %s",
    async (onDegradation) => {
      const cwd = await repository("unsupported\n", "notes.txt");
      const path = await config(cwd, {
        policy: { coveragePolicy: { onDegradation } },
      });
      for (const format of ["text", "json", "sarif"]) {
        const result = await run(cwd, format, ["--config", path]);
        expect(result.exitCode, result.stderr).toBe(
          onDegradation === "fail-open" ? 0 : 1,
        );
        expect(result.stderr).toContain("unsupported-language");
        if (format === "sarif") {
          const data = JSON.parse(result.stdout);
          expect(validate(data)).toBe(true);
          expect(data.runs[0].properties.coverage.complete).toBe(false);
        }
      }
    },
  );
  it("performs budget planning before optional semantic calls and reports budget skips", async () => {
    const cwd = await repository();
    const path = await config(cwd, {
      semantic: { enabled: true },
      budget: { repoMaxTokens: 0 },
      policy: { coveragePolicy: { onDegradation: "fail-open" } },
    });
    const hook = await preload(
      cwd,
      "globalThis.fetch = () => { throw new Error('must not call provider'); };\n",
    );
    const result = await run(cwd, "json", ["--config", path], hook);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).coverage.complete).toBe(false);
    expect(result.stderr).toContain("over-budget");
  });
  it("routes configured semantic output through validation and policy without real HTTP", async () => {
    const cwd = await repository();
    const path = await config(cwd, { semantic: { enabled: true } });
    const hook = await preload(
      cwd,
      `globalThis.fetch = async () => new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'[]'}}]}),{status:200});`,
    );
    const result = await run(cwd, "json", ["--config", path], hook);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).coverage.complete).toBe(true);
  });
  it("redacts a mock model's ordinary finding using an unchanged source credential in every format", async () => {
    const secret = "Q7w9E2r4T6y8U1i3O5p0A2s4";
    const base = `const api_key = "${secret}";\nexport function run() {\n  return api_key + 1;\n}\n`;
    const cwd = await repository(base);
    await git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    ]);
    await writeFile(join(cwd, "中文 %.ts"), base.replace("+ 1", "+ 2"));
    await git(cwd, ["add", "中文 %.ts"]);
    const path = await config(cwd, { semantic: { enabled: true } });
    const hook = await preload(
      cwd,
      `globalThis.fetch = async (_url, options) => {
        const request = JSON.parse(options.body);
        const unit = JSON.parse(request.messages.find(m => m.role === 'user').content).units[0];
        const finding = {
          id: 'mock-only', fingerprint: 'mock-only', source: 'llm',
          ruleId: 'logic-return', category: 'correctness', severity: 'error', confidence: 1,
          title: 'Incorrect value ${secret}', message: 'Value ${secret} changes behavior.',
          evidence: ['Observed ${secret}'], remediation: 'Replace ${secret}', tags: ['value:${secret}'],
          location: {path: unit.path, side: unit.primarySide, range: unit.changedRanges[0]}, reviewUnitId: unit.id
        };
        return new Response(JSON.stringify({choices: [{finish_reason: 'stop', message: {role: 'assistant', content: JSON.stringify([finding])}}]}), {status: 200});
      };`,
    );
    for (const format of ["text", "json", "sarif"]) {
      const output = await run(cwd, format, ["--config", path], hook);
      expect(output.exitCode, output.stderr).toBe(1);
      expect(output.stdout).not.toContain(secret);
      expect(output.stderr).not.toContain(secret);
      expect(output.stdout).toContain("[REDACTED]");
      if (format === "json") {
        const result = ReviewResultSchema.parse(JSON.parse(output.stdout));
        expect(result.coverage.complete).toBe(true);
        expect(result.findings).toEqual([
          expect.objectContaining({ ruleId: "logic-return", source: "llm" }),
        ]);
      } else if (format === "sarif")
        expect(validate(JSON.parse(output.stdout))).toBe(true);
    }
  }, 15000);

  it("authentication hard failure outranks existing local blockers and fail-open in every format", async () => {
    const cwd = await repository("eval(userInput);");
    expect((await run(cwd, "json")).exitCode).toBe(1);
    const path = await config(cwd, {
      semantic: { enabled: true },
      policy: { coveragePolicy: { onDegradation: "fail-open" } },
    });
    const hook = await preload(
      cwd,
      "globalThis.fetch = async () => new Response('{}',{status:401});",
    );
    for (const format of ["text", "json", "sarif"]) {
      const result = await run(cwd, format, ["--config", path], hook);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("synthetic-only-test-key");
    }
  });
  it("complete required semantic failure cannot become a fail-open pass", async () => {
    const cwd = await repository();
    const path = await config(cwd, {
      semantic: { enabled: true },
      policy: { coveragePolicy: { onDegradation: "fail-open" } },
    });
    const hook = await preload(
      cwd,
      "globalThis.fetch = async () => new Response('{}',{status:503});",
    );
    expect((await run(cwd, "sarif", ["--config", path], hook)).exitCode).toBe(
      2,
    );
  });
  it("returns 2 for corrupt Git objects and invalid configuration", async () => {
    const cwd = await repository("eval(userInput);");
    const path = await config(cwd, { policy: { minConfidenceToBlock: 2 } });
    expect((await run(cwd, "json", ["--config", path])).exitCode).toBe(2);
    await git(cwd, [
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      "f".repeat(40),
      "missing.ts",
    ]);
    const result = await run(cwd, "sarif");
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
  });
  it.each(["text", "json", "sarif"])(
    "returns 2 on asynchronous %s output failure after a policy block",
    async (format) => {
      const cwd = await repository("eval(userInput);");
      const hook = await preload(
        cwd,
        `process.stdout.write = function(text, callback) { queueMicrotask(() => { const error = new Error('synthetic write error'); callback?.(error); process.stdout.emit('error', error); }); return false; };`,
      );
      const result = await run(cwd, format, [], hook);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
    },
  );
  it("returns 2 on SARIF serialization failure without partial output", async () => {
    const cwd = await repository("eval(userInput);");
    const hook = await preload(
      cwd,
      `const stringify = JSON.stringify; JSON.stringify = function(value,...args) { if(value?.version === '2.1.0' && Array.isArray(value?.runs) && value.runs[0]?.tool?.driver?.name === 'aigit') throw new Error('serialization failed'); return stringify(value,...args); };`,
    );
    const result = await run(cwd, "sarif", [], hook);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
  });
  it("preserves deleted base anchors and redacts a staged synthetic credential", async () => {
    const cwd = await repository("eval(userInput);\n");
    await git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    ]);
    await git(cwd, ["rm", "中文 %.ts"]);
    const result = await run(cwd, "sarif");
    const output = JSON.parse(result.stdout);
    expect(result.exitCode).toBe(0);
    expect(output.runs[0].results[0].baselineState).toBe("absent");
    expect(output.runs[0].results[0]).not.toHaveProperty("locations");
    expect(output.runs[0].results[0].properties.baseAnchor.side).toBe("base");
    expect(validate(output)).toBe(true);
  });
});
