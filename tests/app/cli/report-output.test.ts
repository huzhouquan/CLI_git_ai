import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { emitReviewReport } from "../../../src/app/cli/report-output.js";
import { ReviewResultSchema } from "../../../src/domain/review-result.js";
import { sourceSecretFixture } from "../../adapters/output/fixtures.js";

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

describe("report output safety across formats", () => {
  it.each(["text", "json", "sarif"] as const)(
    "redacts source-only secrets in %s output and diagnostics without changing the gate",
    async (format) => {
      for (const source of ["base", "target", "hunk"] as const) {
        const { secret, result, changes } = sourceSecretFixture(source);
        const before = JSON.stringify({ result, changes });
        const stdout = capture();
        const stderr = capture();
        await emitReviewReport(
          result,
          changes,
          format,
          [],
          stdout.stream,
          stderr.stream,
        );
        expect(stdout.text()).not.toContain(secret);
        expect(stderr.text()).not.toContain(secret);
        expect(stdout.text()).toContain("[REDACTED]");
        expect(stderr.text()).toContain("[REDACTED]");
        expect(JSON.stringify({ result, changes })).toBe(before);
        if (format === "json") {
          const parsed = ReviewResultSchema.parse(JSON.parse(stdout.text()));
          expect(parsed.decision).toEqual(result.decision);
        } else if (format === "sarif")
          expect(JSON.parse(stdout.text()).runs[0].properties.gateStatus).toBe(
            result.decision.status,
          );
        else expect(stdout.text()).toContain("GATE BLOCK");
      }
    },
  );
});
