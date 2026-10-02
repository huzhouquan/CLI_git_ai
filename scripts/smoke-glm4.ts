import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { OpenAICompatibleReviewer } from "../src/adapters/llm/openai-compatible/index.js";
import { FileChangeSchema } from "../src/domain/file-change.js";
import { ReviewUnitSchema } from "../src/domain/review-unit.js";
import { CoverageTracker } from "../src/engine/coverage/coverage-tracker.js";
import { CharacterTokenCounter } from "../src/ports/token-counter.js";

/** Explicit manual network smoke only; never imported by Vitest or the CLI. */
async function main(): Promise<void> {
  loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  const apiKey = process.env.OPENAI_API_KEY;
  const baseURL = process.env.OPENAI_BASE_URL;
  const model = process.env.OPENAI_MODEL;
  if (!apiKey || !baseURL || !model) throw new Error("missing-configuration");
  // This script is specifically authorized for the configured GLM service.
  const endpoint = new URL(baseURL);
  if (
    endpoint.origin !== "https://open.bigmodel.cn" ||
    endpoint.pathname.replace(/\/$/, "") !== "/api/paas/v4"
  )
    throw new Error("unexpected-endpoint");

  const before =
    "export function firstName(users: Array<{ name: string }>): string {\n  return users[0]?.name ?? 'unknown';\n}\n";
  const after =
    "export function firstName(users: Array<{ name: string }>): string {\n  return users[0].name;\n}\n";
  const snapshot = (content: string) => ({
    content,
    byteLength: Buffer.byteLength(content),
    revisionId: "synthetic-smoke",
    encoding: "utf-8",
    eol: "lf",
  });
  const file = FileChangeSchema.parse({
    id: "smoke-change",
    kind: "modified",
    basePath: "smoke/first-name.ts",
    targetPath: "smoke/first-name.ts",
    baseMode: "100644",
    targetMode: "100644",
    similarity: null,
    isBinary: false,
    languageHint: "typescript",
    origin: "staged",
    base: snapshot(before),
    target: snapshot(after),
    hunks: [
      {
        baseRange: { startLine: 2, endLine: 2 },
        targetRange: { startLine: 2, endLine: 2 },
        lines: [
          {
            kind: "deletion",
            baseLine: 2,
            targetLine: null,
            content: "  return users[0]?.name ?? 'unknown';",
          },
          {
            kind: "addition",
            baseLine: null,
            targetLine: 2,
            content: "  return users[0].name;",
          },
        ],
      },
    ],
  });
  const unit = ReviewUnitSchema.parse({
    id: "smoke-unit",
    fileChangeId: file.id,
    path: file.targetPath,
    primarySide: "target",
    scopeKind: "function",
    scopeName: "firstName",
    range: { startLine: 1, endLine: 3 },
    changedRanges: [{ startLine: 2, endLine: 2 }],
    context: [
      {
        path: file.basePath,
        side: "base",
        range: { startLine: 1, endLine: 3 },
        source: "scope",
        content: before,
      },
      {
        path: file.targetPath,
        side: "target",
        range: { startLine: 1, endLine: 3 },
        source: "scope",
        content: after,
      },
    ],
    estimatedByteLength: Buffer.byteLength(before + after),
    fallbackReason: null,
    truncationReason: null,
    budget: {
      priority: 1,
      estimatedTokens: 100,
      truncated: false,
      omittedContextKinds: [],
    },
  });
  const tracker = new CoverageTracker([file]);
  const client = new OpenAICompatibleReviewer({
    apiKey,
    baseURL,
    model,
    temperature: 0,
    concurrency: 1,
    timeoutMs: 60_000,
    maxRetries: 0,
    maxCompletionTokens: 2048,
  });
  // reviewValidated invokes DefensiveResponseParser, including schema and local range validation.
  const response = await client.reviewValidated([unit], [file], {
    repairBudget: {
      counter: new CharacterTokenCounter(),
      maxInputTokens: 12_000,
      maxOutputTokens: 2048,
    },
  });
  if (response.coverage.complete) tracker.recordSuccess([unit]);
  else tracker.skipUnits([unit], "parse-failed");
  const output = {
    model,
    latencyMs: Math.round(response.latencyMs),
    usage: response.usage,
    repaired: response.repaired,
    findings: response.findings,
    warnings: response.warnings,
    parserCoverage: response.coverage,
    coverageReport: tracker.finish(),
  };
  // Defense in depth against any unexpected credential echo from the provider.
  process.stdout.write(
    `${JSON.stringify(output, null, 2).split(apiKey).join("[REDACTED]")}\n`,
  );
  if (!response.coverage.complete) process.exitCode = 1;
}

main().catch(() => {
  // Never print raw configuration, provider errors, source, causes or stack traces.
  process.stderr.write(
    "GLM smoke failed; no valid complete response (credentials redacted).\n",
  );
  process.exitCode = 1;
});
