import { version } from "./utilities.js";
import type { Writable } from "node:stream";
import type { FileChange } from "../../domain/file-change.js";
import type { ReviewResult } from "../../domain/review-result.js";
import {
  SarifReporter,
  TerminalReporter,
} from "../../adapters/output/index.js";
import {
  ReportSafety,
  safeTree,
  strings,
} from "../../adapters/output/safety.js";

export function writeOutput(stream: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error("Report output failed"));
    stream.once("error", failed);
    try {
      stream.write(text, (error) => {
        if (error) {
          failed();
        } else {
          stream.removeListener("error", failed);
          resolve();
        }
      });
    } catch {
      stream.removeListener("error", failed);
      failed();
    }
  });
}
export async function emitReviewReport(
  result: ReviewResult,
  changes: FileChange[],
  format: "text" | "json" | "sarif",
  knownSecrets: string[] = [],
  stdout: Writable = process.stdout,
  stderr: Writable = process.stderr,
) {
  const safety = new ReportSafety(
    [...strings(result), ...strings(changes)],
    knownSecrets,
  );
  const payload =
    format === "sarif"
      ? new SarifReporter({ knownSecrets, version }).render(result, changes)
      : format === "json"
        ? `${JSON.stringify(safeTree(result, safety))}\n`
        : new TerminalReporter({ stdout, stderr, knownSecrets }).render(
            result,
            changes,
          );
  const diagnostics = result.diagnostics
    .map((d) => `${safety.text(`${d.level}: ${d.code}: ${d.message}`)}\n`)
    .join("");
  // Serialize before writing; no card/progress text can enter machine stdout.
  await writeOutput(stdout, payload);
  if (diagnostics) await writeOutput(stderr, diagnostics);
}
