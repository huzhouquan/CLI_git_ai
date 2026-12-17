import { collectImpactSources } from "../../../adapters/input/git/impact-sources.js";
import { Command } from "commander";
import { collectStagedChanges } from "../../../adapters/input/git/staged-git-change-source.js";
import { PullRequestGitChangeSource } from "../../../adapters/input/github/pull-request-change-source.js";
import { OpenAICompatibleReviewer } from "../../../adapters/llm/openai-compatible/client.js";
import { mapDecisionToExitCode } from "../../exit/local-exit-code-mapper.js";
import { buildDebugContext, formatDebugContext } from "../debug-context.js";
import { emitReviewReport, writeOutput } from "../report-output.js";
import { loadReviewConfig, ReviewInputError } from "../review-config.js";
import { runReviewPipeline } from "../review-pipeline.js";

export function createReviewCommand(signal: AbortSignal): Command {
  return new Command("review")
    .exitOverride()
    .description(
      "Review staged changes or immutable PR commits with local policy",
    )
    .option(
      "--cache-dir <path>",
      "Trusted local directory for clean semantic batch markers (staged only)",
    )
    .option(
      "--impact",
      "Check callers in the staged tree or PR head for required argument changes",
    )
    .option("--explain", "Explain policy decisions and coverage on stderr")
    .option("--staged", "Review the Git Index")
    .option("--base <sha>", "PR base SHA (verified against the Actions event)")
    .option("--head <sha>", "PR head SHA (verified against the Actions event)")
    .option("--debug-context", "Inspect raw static review contexts (no gate)")
    .option("--debug-changes", "Inspect raw FileChanges as JSON (no gate)")
    .option("--config <path>", "Explicit JSON review configuration")
    .option("--format <type>", "Output format: text, json, sarif")
    .option("--cwd <path>", "Git working directory", process.cwd())
    .action(
      async (options: {
        staged?: boolean;
        cacheDir?: string;
        impact?: boolean;
        explain?: boolean;
        base?: string;
        head?: string;
        debugContext?: boolean;
        debugChanges?: boolean;
        config?: string;
        format?: string;
        cwd: string;
      }) => {
        const prMode = options.base !== undefined || options.head !== undefined;
        if (
          (!options.staged && !prMode) ||
          (options.staged && prMode) ||
          (prMode && (!options.base || !options.head))
        )
          throw new ReviewInputError(
            "MODE_INVALID",
            "Choose --staged or both --base and --head",
          );
        if (options.debugContext && options.debugChanges)
          throw new ReviewInputError("MODE_INVALID", "Conflicting debug modes");
        if ((options.debugContext || options.debugChanges) && options.config)
          throw new ReviewInputError(
            "MODE_INVALID",
            "Debug mode does not evaluate policy configuration",
          );
        const format =
          options.format ?? (options.debugChanges ? "json" : "text");
        if (
          !["json", "text", "sarif"].includes(format) ||
          (options.debugChanges && format !== "json") ||
          (options.debugContext && format === "sarif")
        )
          throw new ReviewInputError(
            "FORMAT_INVALID",
            "Unsupported output format. Use text, json or sarif.",
          );
        const config = await loadReviewConfig(options.config);
        if (
          options.cacheDir &&
          (prMode ||
            !config.semantic.enabled ||
            !process.env.OPENAI_API_KEY?.trim())
        )
          throw new ReviewInputError(
            "CACHE_MODE",
            "Use --cache-dir with staged semantic review and credentials only.",
          );
        const source = prMode ? new PullRequestGitChangeSource() : undefined;
        const staged = source
          ? {
              changes: await source.collectChanges({
                baseSha: options.base,
                headSha: options.head,
                cwd: options.cwd,
                signal,
              }),
              diagnostics: [],
              tree: source.trustContext?.headSha,
            }
          : await collectStagedChanges({ cwd: options.cwd, signal });
        if (options.debugContext || options.debugChanges) {
          const debug = options.debugContext
            ? await buildDebugContext(staged.changes, signal)
            : null;
          const diagnostics = [
            ...staged.diagnostics,
            ...(debug?.diagnostics ?? []),
          ];
          const emittedDiagnostics = new Set<string>();
          for (const diagnostic of diagnostics) {
            const key = JSON.stringify(diagnostic);
            if (emittedDiagnostics.has(key)) continue;
            emittedDiagnostics.add(key);
            await writeOutput(process.stderr, `${key}\n`);
          }
          await writeOutput(
            process.stdout,
            debug
              ? format === "json"
                ? `${JSON.stringify(debug.units)}\n`
                : formatDebugContext(debug.units)
              : `${JSON.stringify(staged.changes)}\n`,
          );
          return;
        }
        const semanticSkip =
          prMode && config.semantic.enabled
            ? source?.trustContext?.isFork
              ? "fork-pr"
              : !process.env.OPENAI_API_KEY?.trim()
                ? "missing-api-key"
                : undefined
            : undefined;
        const semantic =
          config.semantic.enabled && !semanticSkip
            ? {
                review: (
                  ...args: Parameters<OpenAICompatibleReviewer["review"]>
                ) =>
                  new OpenAICompatibleReviewer({
                    ...config.semantic,
                    concurrency: 1,
                  }).review(...args),
              }
            : undefined;
        const { result, coverage } = await runReviewPipeline(
          staged,
          config,
          signal,
          semantic,
          semanticSkip,
          options.cacheDir,
          options.impact,
          options.impact && staged.tree
            ? await collectImpactSources(
                staged.tree,
                staged.changes,
                options.cwd,
                signal,
              )
            : undefined,
        );
        if (options.explain) {
          for (const trigger of result.decision.triggeredPolicies ?? []) {
            result.diagnostics.push({
              level: "info",
              code: trigger.policy,
              path: null,
              message: `${trigger.effect} ${trigger.ruleId ?? "coverage"}: ${trigger.reason}`,
            });
          }
          if (!result.decision.triggeredPolicies?.length)
            result.diagnostics.push({
              level: "info",
              code: "policy",
              message: "No blocking policy matched",
              path: null,
            });
        }
        await emitReviewReport(
          result,
          staged.changes,
          format as "text" | "json" | "sarif",
          config.semantic.enabled && !semanticSkip && process.env.OPENAI_API_KEY
            ? [process.env.OPENAI_API_KEY]
            : [],
        );
        signal.throwIfAborted();
        if (process.exitCode !== 2)
          process.exitCode = mapDecisionToExitCode(result.decision, coverage);
      },
    );
}
