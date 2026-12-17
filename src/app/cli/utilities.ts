import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Command } from "commander";
import { GitExecutor } from "../../adapters/input/git/git-executor.js";
import {
  readWasmAsset,
  wasmDirectory,
} from "../../adapters/syntax/tree-sitter/wasm-assets.js";
import { loadReviewConfig, ReviewInputError } from "./review-config.js";

export const version: string = createRequire(import.meta.url)(
  "../../../package.json",
).version;
export function registerUtilities(program: Command) {
  program
    .command("init")
    .description("Create aigit.json without overwriting existing files")
    .action(async () => {
      const config = {
        policy: {
          minSeverityToBlock: "error",
          minConfidenceToBlock: 0.8,
          exemptions: [],
        },
        semantic: { enabled: false },
      };
      try {
        await writeFile("aigit.json", `${JSON.stringify(config, null, 2)}\n`, {
          flag: "wx",
        });
      } catch {
        throw new ReviewInputError(
          "INIT_FAILED",
          "Cannot create aigit.json. Check permissions or use the existing file with --config aigit.json.",
        );
      }
      process.stdout.write(
        "Created aigit.json. Run aigit review --staged --config aigit.json\n",
      );
    });
  program
    .command("doctor")
    .description("Check local prerequisites without contacting a provider")
    .option("--config <path>")
    .action(async ({ config }: { config?: string }) => {
      const checks: Record<string, boolean> = {
        node: Number(process.versions.node.split(".")[0]) >= 22,
      };
      try {
        await new GitExecutor().execute(["rev-parse", "--show-toplevel"]);
        checks.repository = true;
      } catch {
        checks.repository = false;
      }
      for (const asset of ["runtime", "typescript", "tsx"] as const) {
        try {
          await readWasmAsset(asset, wasmDirectory);
          checks[asset] = true;
        } catch {
          checks[asset] = false;
        }
      }
      const settings = await loadReviewConfig(config);
      if (settings.semantic.enabled)
        checks.credentials = !!process.env.OPENAI_API_KEY?.trim();
      for (const [name, ok] of Object.entries(checks))
        process.stdout.write(`${ok ? "OK" : "FAIL"} ${name}\n`);
      if (Object.values(checks).includes(false)) process.exitCode = 2;
    });
}
