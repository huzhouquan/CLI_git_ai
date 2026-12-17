import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Language, Parser } from "web-tree-sitter";
import { TreeSitterManager } from "../../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";
import {
  resolveWasmAsset,
  wasmDirectory,
} from "../../../../src/adapters/syntax/tree-sitter/wasm-assets.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
let temporary: string;
let installed: string;

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "aigit 离线 wasm "));
  // Pack the real release allowlist, then extract outside the source checkout.
  const packed = await execa(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      temporary,
      "--cache",
      join(temporary, "npm-cache"),
      "--offline",
      "--audit=false",
    ],
    {
      cwd: root,
      env: {
        npm_config_cache: join(temporary, "npm-cache"),
        npm_config_offline: "true",
        npm_config_audit: "false",
      },
    },
  );
  const [{ filename }] = JSON.parse(packed.stdout) as { filename: string }[];
  // Windows tar can lose Unicode characters in argv. Node sets cwd via UTF-16.
  await execa("tar", ["-xzf", filename], { cwd: temporary });
  installed = await realpath(join(temporary, "package"));
  await mkdir(join(installed, "node_modules"));
  // Only the JS runtime dependency is made available; grammar assets must be bundled.
  await symlink(
    await realpath(join(root, "node_modules/web-tree-sitter")),
    join(installed, "node_modules/web-tree-sitter"),
    "junction",
  );
}, 30_000);

afterAll(async () => {
  vi.restoreAllMocks();
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

async function runInstalled(extra = "") {
  const entry = pathToFileURL(
    join(installed, "dist/adapters/syntax/tree-sitter/tree-sitter-manager.js"),
  ).href;
  return execa(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import http from 'node:http';
    import https from 'node:https';
    const offline = () => { throw new Error('Network forbidden'); };
    globalThis.fetch = offline;
    http.request = https.request = http.get = https.get = offline;
    const { TreeSitterManager } = await import(${JSON.stringify(entry)});
    ${extra}
    const manager = new TreeSitterManager();
    try {
      const result = [];
      for (const language of ['typescript', 'tsx']) {
        result.push(await manager.withTree(language === 'tsx' ? 'const x = <div />' : 'const x: number = 1', tree => ({ type: tree.rootNode.type, error: tree.rootNode.hasError }), { language }));
      }
      console.log(JSON.stringify(result));
    } catch (error) {
      console.log(JSON.stringify({ name: error.name, code: error.code, asset: error.asset, path: error.assetPath }));
      process.exitCode = 2;
    } finally { manager.close(); }
  `,
    ],
    { cwd: temporary, reject: false },
  );
}

describe("offline WASM assets", () => {
  it("loads development assets and coalesces runtime/grammar initialization across managers", async () => {
    const init = vi.spyOn(Parser, "init");
    const load = vi.spyOn(Language, "load");
    const compile = vi.spyOn(WebAssembly, "compile");
    const instantiate = vi.spyOn(WebAssembly, "instantiate");
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("offline"));
    const managers = [new TreeSitterManager(), new TreeSitterManager()];
    try {
      expect(resolveWasmAsset("runtime")).toBe(
        fileURLToPath(new URL("tree-sitter.wasm", wasmDirectory)),
      );
      for (const language of ["typescript", "tsx"] as const) {
        await Promise.all(
          managers.map((m) =>
            m.withTree(
              language === "tsx" ? "const x = <div />" : "const x: number = 1",
              (tree) => expect(tree.rootNode.hasError).toBe(false),
              { language },
            ),
          ),
        );
      }
      const reads = vi.mocked(readFile).mock.calls.length;
      const compiles = compile.mock.calls.length;
      const instantiations = instantiate.mock.calls.length;
      expect(reads).toBe(3);
      for (let i = 0; i < 5; i++)
        await managers[0].withTree("let x = 1", () => undefined);
      expect(vi.mocked(readFile).mock.calls.length).toBe(reads);
      expect(compile.mock.calls.length).toBe(compiles);
      expect(instantiate.mock.calls.length).toBe(instantiations);
      expect(init).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(2);
      expect(
        load.mock.calls.every(([bytes]) => bytes instanceof Uint8Array),
      ).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      for (const manager of managers) manager.close();
      vi.restoreAllMocks();
    }
  });

  it("loads the actual packed release from a Unicode/space path with unrelated cwd and network disabled", async () => {
    const result = await runInstalled();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { type: "program", error: false },
      { type: "program", error: false },
    ]);
  });

  it.each([
    ["tree-sitter.wasm", "runtime", "ASSET_MISSING", null],
    ["tree-sitter-typescript.wasm", "typescript", "ASSET_MISSING", null],
    ["tree-sitter-tsx.wasm", "tsx", "ASSET_MISSING", null],
    ["tree-sitter.wasm", "runtime", "INVALID_WASM", new Uint8Array([1, 2, 3])],
    [
      "tree-sitter-typescript.wasm",
      "typescript",
      "INVALID_WASM",
      new Uint8Array([1, 2, 3]),
    ],
    // Valid WASM, but not an Emscripten runtime / Tree-sitter grammar.
    [
      "tree-sitter.wasm",
      "runtime",
      "RUNTIME_INIT_FAILED",
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    ],
    [
      "tree-sitter-typescript.wasm",
      "typescript",
      "GRAMMAR_LOAD_FAILED",
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    ],
  ] as const)(
    "diagnoses %s / %s / %s",
    async (name, asset, code, replacement) => {
      const path = join(installed, "dist/wasm", name);
      const original = await readFile(path);
      try {
        if (replacement) await writeFile(path, replacement);
        else await rm(path);
        const result = await runInstalled();
        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout)).toEqual({
          name: "SyntaxParserInitError",
          code,
          asset,
          path,
        });
      } finally {
        await writeFile(path, original);
      }
    },
  );

  it("wraps ABI mismatch before parser allocation", async () => {
    const result = await runInstalled(
      `
      const { Language } = await import('web-tree-sitter');
      Object.defineProperty(Language.prototype, 'abiVersion', { get: () => 999 });
    `.replace(
        "await import('web-tree-sitter')",
        `await import(${JSON.stringify(pathToFileURL(join(installed, "node_modules/web-tree-sitter/web-tree-sitter.js")).href)})`,
      ),
    );
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      name: "SyntaxParserInitError",
      code: "ABI_MISMATCH",
    });
  });
});
