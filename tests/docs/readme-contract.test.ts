import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { latency, quality } from "../../benchmarks/metrics.js";
import { BenchmarkResultSchema } from "../../benchmarks/types.js";
import { createReviewCommand } from "../../src/app/cli/commands/review.js";
import { mapDecisionToExitCode } from "../../src/app/exit/local-exit-code-mapper.js";
import { FindingSchema, ReviewResultSchema } from "../../src/domain/index.js";
import { evaluateGate } from "../../src/engine/policy/index.js";
import { finding } from "../adapters/output/fixtures.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const documentPaths = [
  "README.md",
  "docs/getting-started.md",
  "docs/architecture.md",
  "docs/data-model.md",
  "docs/ci-integration.md",
  "docs/benchmark.md",
  "docs/demo.md",
  "docs/roadmap.md",
  "docs/release.md",
];
const documents = documentPaths.map((path) => ({ path, text: read(path) }));
const readme = read("README.md");
const allText = documents.map((doc) => doc.text).join("\n");

function example(marker: string): unknown {
  const text = read("docs/data-model.md");
  const start = text.indexOf(`<!-- contract:${marker} -->`);
  expect(start).toBeGreaterThanOrEqual(0);
  const match = text.slice(start).match(/```json\s*([\s\S]*?)```/);
  expect(match).not.toBeNull();
  return JSON.parse(match?.[1] ?? "null");
}

describe("documentation contracts", () => {
  it("registers every documented review option with Commander", () => {
    const flags = new Set(
      createReviewCommand(new AbortController().signal).options.map(
        (option) => option.long,
      ),
    );
    const commands = allText.match(/(?:aigit|main\.js) review[^\n`]*/g) ?? [];
    expect(commands.length).toBeGreaterThan(10);
    for (const command of commands) {
      for (const match of command.matchAll(/--[a-z][a-z-]+/g)) {
        expect(flags.has(match[0]), command).toBe(true);
      }
    }
    for (const required of [
      "--staged",
      "--base",
      "--head",
      "--format",
      "--debug-context",
    ]) {
      expect(flags.has(required)).toBe(true);
      expect(readme).toContain(required);
    }
    for (const format of ["text", "json", "sarif"])
      expect(readme).toContain(`--format ${format}`);
  });

  it("resolves every local Markdown link and documented repository path", () => {
    for (const doc of documents) {
      for (const match of doc.text.matchAll(/\]\(([^)]+)\)/g)) {
        const path = match[1].split("#")[0];
        if (!path || /^[a-z]+:/i.test(path)) continue;
        expect(
          existsSync(resolve(root, dirname(doc.path), path)),
          `${doc.path}: ${path}`,
        ).toBe(true);
      }
      for (const match of doc.text.matchAll(
        /`((?:src|tests|config|benchmarks|\.github)\/[\w./-]+)`/g,
      )) {
        expect(existsSync(resolve(root, match[1])), match[1]).toBe(true);
      }
    }
    for (const path of [
      "src/domain/index.ts",
      "src/ports/index.ts",
      "src/adapters/output/index.ts",
      ".github/workflows/ai-gatekeeper.yml",
      ".env.example",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
    ])
      expect(existsSync(resolve(root, path)), path).toBe(true);
  });

  it("documents provider environment names with their actual readers", () => {
    const names = [...new Set(allText.match(/\bOPENAI_[A-Z_]+\b/g))].sort();
    expect(names).toEqual([
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
    ]);
    const config = read("src/adapters/llm/openai-compatible/config.ts");
    const command = read("src/app/cli/commands/review.ts");
    const smoke = read("scripts/smoke-glm4.ts");
    expect(config).toContain("environment.OPENAI_API_KEY");
    expect(command).toContain("process.env.OPENAI_API_KEY");
    for (const name of names) expect(smoke).toContain(`process.env.${name}`);
    for (const name of ["OPENAI_BASE_URL", "OPENAI_MODEL"]) {
      expect(config).not.toContain(`environment.${name}`);
      expect(command).not.toContain(`process.env.${name}`);
    }
    expect(readme).toContain("仅 scripts/smoke-glm4.ts 独立联调脚本读取");
    const source = read(
      "src/adapters/input/github/pull-request-change-source.ts",
    );
    for (const name of [
      "GITHUB_EVENT_NAME",
      "GITHUB_EVENT_PATH",
      "GITHUB_REPOSITORY",
    ]) {
      expect(readme).toContain(name);
      expect(source).toContain(`process.env.${name}`);
    }
    expect(read("src/adapters/output/terminal/reporter.ts")).toContain(
      "NO_COLOR",
    );
    expect(read(".env.example")).toContain("does NOT auto-load .env");
  });

  it("parses the documented domain examples and rejects model control fields", () => {
    const sample = FindingSchema.parse(example("finding"));
    const result = ReviewResultSchema.parse(example("review-result"));
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.schemaVersion).toBe("1");
    expect(
      FindingSchema.safeParse({ ...sample, shouldBlock: true }).success,
    ).toBe(false);
    expect(allText).toContain("Finding");
    expect(allText).toContain("shouldBlock");
  });

  it("keeps the documented 0/1/2 matrix tied to the local policy mapper", () => {
    const coverage = ReviewResultSchema.parse(
      example("review-result"),
    ).coverage;
    const pass = evaluateGate([], coverage);
    const block = evaluateGate([finding({ severity: "error" })], coverage);
    expect(mapDecisionToExitCode(pass, coverage)).toBe(0);
    expect(mapDecisionToExitCode(block, coverage)).toBe(1);
    expect(
      mapDecisionToExitCode(block, coverage, new Error("output failed")),
    ).toBe(2);
    for (const onDegradation of ["fail-open", "fail-closed"] as const) {
      const partial = { ...coverage, complete: false };
      expect(
        mapDecisionToExitCode(
          evaluateGate([], partial, { coveragePolicy: { onDegradation } }),
          partial,
        ),
      ).toBe(onDegradation === "fail-open" ? 0 : 1);
    }
    for (const row of ["| 0 |", "| 1 |", "| 2 |"])
      expect(readme).toContain(row);
    expect(readme).toContain("硬故障");
  });

  it("binds the documented Fork/SARIF boundaries to the YAML template", () => {
    const workflow = parse(read(".github/workflows/ai-gatekeeper.yml"));
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.permissions).toEqual({});
    const readonly = workflow.jobs["review-readonly"];
    expect(readonly.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(readonly)).not.toMatch(/secrets\.|OPENAI_API_KEY/);
    expect(workflow.jobs["publish-sarif"].permissions["security-events"]).toBe(
      "write",
    );
    expect(workflow.jobs.gate.if).toBe("always()");
    expect(workflow.jobs.gate.steps[0].run).toContain('exit "$code"');
    expect(allText).toContain("Base");
    expect(allText).toContain("baseAnchor");
    expect(readme).toContain("persist-credentials: false");
  });

  it("checks archived benchmark numbers and formulas instead of invented claims", () => {
    const result = BenchmarkResultSchema.parse(
      JSON.parse(read("benchmarks/results/corpus-v1.json")),
    );
    expect(result.dataset.cases).toBe(30);
    expect(result.dataset.negativeCases).toBe(10);
    expect(result.quality.tp).toBe(20);
    expect(result.quality.fp).toBe(0);
    expect(result.quality.fn).toBe(0);
    expect(readme).toContain(
      result.latency.all.p95Ms.value?.toFixed(2) ?? "null",
    );
    expect(readme).toContain(
      result.latency.all.meanMs.value?.toFixed(2) ?? "null",
    );
    expect(quality(3, 1, 2).precision.value).toBe(0.75);
    expect(quality(3, 1, 2).recall.value).toBe(0.6);
    expect(
      latency(Array.from({ length: 20 }, (_, i) => i + 1)).p95Ms.value,
    ).toBe(19);
    expect(quality(0, 0, 0).precision.value).toBeNull();
    expect(allText).toContain("False Discovery Rate");
    expect(allText).toContain("合成");
    expect(allText).toContain("冷启动");
    expect(allText).toContain("启发式估算");
  });

  it("does not claim skipped files or pending platforms were reviewed", () => {
    for (const doc of documents) {
      expect(doc.text).not.toMatch(
        /(?:已审查所有|审查了被跳过|跳过文件也已完成语义)/,
      );
    }
    expect(readme).toContain("被跳过文件不计入语义分析覆盖");
    for (const reason of ["binary", "submodule", "unsupported"])
      expect(readme).toContain(reason);
    expect(readme).toContain("macOS/Linux");
    expect(read("docs/ci-integration.md")).toContain(
      "尚未完成真实 GitHub Actions Fork PR",
    );
    expect(read("docs/ci-integration.md")).toContain("50006469895");
    expect(read("docs/release.md")).toContain("private: true");
  });
});
