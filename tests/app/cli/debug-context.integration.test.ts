import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { ReviewUnitSchema } from "../../../src/domain/review-unit.js";

const cli = resolve("dist/app/cli/main.js");
const dirs: string[] = [];
const git = (cwd: string, args: string[]) => execa("git", args, { cwd });
async function repository(init = true) {
  const cwd = await mkdtemp(join(tmpdir(), "aigit context 中文 "));
  dirs.push(cwd);
  if (init) {
    await git(cwd, ["init", "-q"]);
    await git(cwd, ["config", "user.email", "test@example.invalid"]);
    await git(cwd, ["config", "user.name", "Test"]);
    await git(cwd, ["config", "core.autocrlf", "false"]);
  }
  return cwd;
}
const run = (
  cwd: string,
  args = ["--staged", "--debug-context", "--format", "json"],
) => execa(process.execPath, [cli, "review", ...args], { cwd, reject: false });
afterEach(async () => {
  for (const cwd of dirs.splice(0))
    await rm(cwd, { recursive: true, force: true });
});

const ts = (value: string) =>
  [
    'import { tax } from "./tax";',
    "",
    "export function calculateTax() {",
    `  return tax(${JSON.stringify(value)});`,
    "}",
    "",
  ].join("\r\n");
const tsx = (value: string) =>
  [
    'import { Button } from "./ui";',
    "",
    "export function Card() {",
    `  return <Button label="${value}" />;`,
    "}",
    "",
  ].join("\n");

async function fixture() {
  const cwd = await repository();
  await writeFile(join(cwd, "tax.ts"), ts("before"));
  await writeFile(join(cwd, "card.tsx"), tsx("before"));
  await writeFile(
    join(cwd, "broken.ts"),
    "export function broken() {\n  return 1;\n}\n",
  );
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-qm", "base"]);
  await writeFile(join(cwd, "tax.ts"), ts("中文😀"));
  await writeFile(join(cwd, "card.tsx"), tsx("staged"));
  await writeFile(
    join(cwd, "broken.ts"),
    "export function broken() {\n  return (\n",
  );
  await git(cwd, ["add", "."]);
  // The CLI must read Index blobs, including after worktree deletion.
  await writeFile(join(cwd, "tax.ts"), "DIRTY WORKTREE");
  await rm(join(cwd, "card.tsx"));
  return cwd;
}

describe("built review --staged --debug-context", () => {
  it("emits schema-valid static TS/TSX scopes and syntax fallback from Index", async () => {
    const cwd = await fixture();
    const result = await run(cwd);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout).not.toContain("DIRTY WORKTREE");
    const units = ReviewUnitSchema.array().parse(JSON.parse(result.stdout));
    expect(units).toHaveLength(3);
    for (const [path, name] of [
      ["tax.ts", "calculateTax"],
      ["card.tsx", "Card"],
    ]) {
      const unit = units.find((item) => item.path === path);
      expect(unit).toMatchObject({
        primarySide: "target",
        scopeKind: "function",
        scopeName: name,
        range: { startLine: 3, endLine: 5 },
        changedRanges: [{ startLine: 4, endLine: 4 }],
        fallbackReason: null,
        budget: { truncated: false, omittedContextKinds: [] },
      });
      expect(
        unit?.context.filter((block) => block.source === "imports"),
      ).toHaveLength(1);
      expect(
        unit?.context.find((block) => block.source === "scope")?.content,
      ).toBe(
        `${(path === "tax.ts" ? ts("中文😀") : tsx("staged"))
          .split("\n")
          .slice(2, 5)
          .join("\n")}\n`,
      );
    }
    expect(units.find((unit) => unit.path === "broken.ts")).toMatchObject({
      scopeKind: "fallback-window",
      fallbackReason: expect.any(String),
      context: expect.arrayContaining([
        expect.objectContaining({ source: "fallback", side: "target" }),
      ]),
    });
    expect((await run(cwd)).stdout).toBe(result.stdout);
  });

  it("prints human scopes, changed lines, imports and full slices by default", async () => {
    const cwd = await fixture();
    const result = await run(cwd, ["--staged", "--debug-context"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain('File: "tax.ts"');
    expect(result.stdout).toContain("Primary Side: target");
    expect(result.stdout).toContain("function: calculateTax [L3-L5]");
    expect(result.stdout).toContain("Changed: L4-L4");
    expect(result.stdout).toContain("Imports: 1");
    expect(result.stdout).toContain("Fallback: none");
    expect(result.stdout).toContain("fallback-window");
    expect(result.stdout).toContain("--- scope | target");
    expect(result.stdout).toContain('return tax("中文😀")');
    expect(result.stdout).not.toContain("\u001b");
    expect(
      (await run(cwd, ["--staged", "--debug-context", "--format", "text"]))
        .stdout,
    ).toBe(result.stdout);
  });

  it("assembles Base deletions and Target additions with mts/cts routing", async () => {
    const cwd = await repository();
    await writeFile(join(cwd, "gone.mts"), ts("gone"));
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-qm", "base"]);
    await git(cwd, ["rm", "gone.mts"]);
    await writeFile(
      join(cwd, "new.cts"),
      "export function fresh() { return 10; }\n",
    );
    await git(cwd, ["add", "."]);
    const result = await run(cwd);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const units = ReviewUnitSchema.array().parse(JSON.parse(result.stdout));
    expect(units.map((unit) => [unit.path, unit.primarySide])).toEqual([
      ["gone.mts", "base"],
      ["new.cts", "target"],
    ]);
    for (const unit of units)
      expect(
        unit.context.every((block) => block.side === unit.primarySide),
      ).toBe(true);
  });

  it("marks unsupported and binary files on stderr without polluting JSON", async () => {
    const cwd = await repository();
    await writeFile(join(cwd, "notes.md"), "# note\n");
    await writeFile(join(cwd, "binary.ts"), Buffer.from([0, 255, 10]));
    await git(cwd, ["add", "."]);
    const result = await run(cwd);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr.split("\n").map((line) => JSON.parse(line))).toEqual(
      expect.arrayContaining([
        { path: "notes.md", reason: "unsupported-language" },
        { path: "binary.ts", reason: "binary" },
      ]),
    );
    expect(
      result.stderr.split("\n").filter((line) => line.includes('"binary"')),
    ).toHaveLength(1);
  });

  it("returns empty output for an empty Index", async () => {
    const cwd = await repository();
    const json = await run(cwd);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual([]);
    expect((await run(cwd, ["--staged", "--debug-context"])).stdout).toBe(
      "No review contexts.",
    );
  });

  it("locates a class method and a deleted function on their respective sides", async () => {
    const cwd = await repository();
    const source = [
      "export class Calculator {",
      "  calculate() {",
      "    return 1;",
      "  }",
      "}",
      "",
      "export function removed() {",
      "  return 99;",
      "}",
      "",
    ].join("\n");
    await writeFile(join(cwd, "class.ts"), source);
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-qm", "base"]);
    await writeFile(
      join(cwd, "class.ts"),
      source
        .split("\n")
        .slice(0, 6)
        .concat("")
        .join("\n")
        .replace("return 1", "return 2"),
    );
    await git(cwd, ["add", "."]);
    const result = await run(cwd);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const units = ReviewUnitSchema.array().parse(JSON.parse(result.stdout));
    expect(units).toHaveLength(2);
    expect(units).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          primarySide: "target",
          scopeKind: "method",
          scopeName: "calculate",
          range: { startLine: 2, endLine: 4 },
        }),
        expect.objectContaining({
          primarySide: "base",
          scopeKind: "function",
          scopeName: "removed",
          range: { startLine: 7, endLine: 9 },
        }),
      ]),
    );
    expect(
      units.find((unit) => unit.primarySide === "target")?.context,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "declaration",
          content: "class Calculator",
        }),
      ]),
    );
  });

  it("escapes source terminal controls and marks mode-only changes", async () => {
    const cwd = await repository();
    await writeFile(join(cwd, "mode.ts"), "const mode = 1;\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-qm", "base"]);
    await git(cwd, ["update-index", "--chmod=+x", "mode.ts"]);
    await writeFile(
      join(cwd, "escape.ts"),
      'export const color = "\u001b[31m";\n',
    );
    await git(cwd, ["add", "escape.ts"]);
    const result = await run(cwd, ["--staged", "--debug-context"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout).toContain("\\u001b[31m");
    expect(JSON.parse(result.stderr)).toEqual({
      path: "mode.ts",
      reason: "no-text-changes",
    });
    const json = await run(cwd);
    expect(json.exitCode).toBe(0);
    expect(json.stdout).not.toContain("\u001b");
    expect(
      ReviewUnitSchema.array().parse(JSON.parse(json.stdout)),
    ).toHaveLength(1);
  });

  it("reports fatal Git failure on stderr with code 2", async () => {
    const result = await run(await repository(false));
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/not a git repository/i);
  });

  it.each([
    ["--debug-context"],
    ["--staged", "--debug-context", "--format", "yaml"],
    ["--staged", "--debug-context", "--format"],
    ["--staged", "--debug-context", "--unknown"],
  ])("rejects invalid arguments %j", async (...args) => {
    const result = await run(await repository(), args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
