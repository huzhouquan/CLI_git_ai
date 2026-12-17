#!/usr/bin/env node

import { registerUtilities, version } from "./utilities.js";
import { pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { GitExecutionError } from "../../adapters/input/git/git-executor.js";
import { mapDecisionToExitCode } from "../exit/local-exit-code-mapper.js";
import { createReviewCommand } from "./commands/review.js";
import { ReviewInputError } from "./review-config.js";
import { writeOutput } from "./report-output.js";

async function main(): Promise<void> {
  const controller = new AbortController();
  const outputFailed = () => {
    process.exitCode = 2;
    controller.abort();
  };
  process.stdout.on("error", outputFailed);
  process.stderr.on("error", outputFailed);
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const program = new Command()
    .name("aigit")
    .version(version)
    .description(
      "Review staged or PR changes with deterministic local policy gates",
    )
    .exitOverride();
  program.configureOutput({
    writeErr: (text) => process.stderr.write(text),
    writeOut: (text) => process.stdout.write(text),
  });
  registerUtilities(program);
  program.addCommand(createReviewCommand(controller.signal));
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return;
    process.exitCode = mapDecisionToExitCode(null, null, error);
    if (!(error instanceof CommanderError)) {
      const message =
        error instanceof GitExecutionError && error.kind === "not-repository"
          ? "Not a git repository"
          : "Review failed: tool, configuration, analysis, or output error";
      try {
        await writeOutput(
          process.stderr,
          `${JSON.stringify(error instanceof ReviewInputError ? { code: error.code, error: error.message } : { error: message })}\n`,
        );
      } catch {
        process.exitCode = 2;
      }
    }
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
