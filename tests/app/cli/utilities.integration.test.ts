import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execa } from "execa";
import { it, expect } from "vitest";
import { z } from "zod";
import { ReviewConfigSchema } from "../../../src/app/cli/review-config.js";
it("exports the same config schema used by the CLI", async () => {
  expect(
    JSON.parse(await readFile("config/review.schema.json", "utf8")),
  ).toEqual(z.toJSONSchema(ReviewConfigSchema, { io: "input" }));
});
it("initializes once, checks the repository and explains precise exemptions", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "aigit-user-"));
  const cli = (...args: string[]) =>
    execa(process.execPath, [resolve("dist/app/cli/main.js"), ...args], {
      cwd,
      reject: false,
    });
  try {
    expect((await cli("--version")).stdout).toBe(
      JSON.parse(await readFile("package.json", "utf8")).version,
    );
    expect((await cli("doctor")).exitCode).toBe(2);
    await execa("git", ["init", "-q"], { cwd });
    expect((await cli("init")).exitCode).toBe(0);
    expect((await cli("doctor", "--config", "aigit.json")).exitCode).toBe(0);
    const exemption = {
      ruleId: "dangerous-api-rule",
      path: "sample.ts",
      reason: "parser fixture",
    };
    await writeFile(
      join(cwd, "aigit.json"),
      JSON.stringify({ policy: { exemptions: [exemption] } }),
    );
    expect((await cli("init")).exitCode).toBe(2);
    for (const p of ["sample.ts", "other.ts"]) {
      await writeFile(join(cwd, p), "eval(input);\n");
      await execa("git", ["add", p], { cwd });
      const result = await cli(
        "review",
        "--staged",
        "--config",
        "aigit.json",
        "--explain",
        "--format",
        "json",
      );
      expect(result.stderr).toContain("parser fixture");
      expect(result.exitCode).toBe(p === "sample.ts" ? 0 : 1);
      expect(JSON.parse(result.stdout).decision.blockingFindingIds.length).toBe(
        result.exitCode,
      );
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
