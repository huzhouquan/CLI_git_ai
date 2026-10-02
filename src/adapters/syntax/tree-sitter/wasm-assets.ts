import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export type SyntaxLanguage = "typescript" | "tsx";
export type WasmAsset = "runtime" | SyntaxLanguage;
export type InitErrorCode =
  | "ASSET_MISSING"
  | "ASSET_READ_FAILED"
  | "INVALID_WASM"
  | "RUNTIME_INIT_FAILED"
  | "GRAMMAR_LOAD_FAILED"
  | "ABI_MISMATCH"
  | "ASSET_ROOT_CONFLICT";

export class SyntaxParserInitError extends Error {
  override readonly name = "SyntaxParserInitError";
  constructor(
    readonly code: InitErrorCode,
    readonly asset: WasmAsset,
    readonly assetPath: string,
    cause?: unknown,
  ) {
    super(`Tree-sitter ${code}: ${asset} at ${assetPath}`, { cause });
  }
}

// Source execution uses the same staged assets as the release. Run build first.
// Compiled location: dist/adapters/syntax/tree-sitter/wasm-assets.js.
export const wasmDirectory = new URL(
  import.meta.url.endsWith(".ts") ? "../../../../dist/wasm/" : "../../../wasm/",
  import.meta.url,
);

export function resolveWasmAsset(
  asset: WasmAsset,
  directory: URL = wasmDirectory,
): string {
  const name =
    asset === "runtime" ? "tree-sitter.wasm" : `tree-sitter-${asset}.wasm`;
  return fileURLToPath(new URL(name, directory));
}

export async function readWasmAsset(asset: WasmAsset, directory: URL) {
  const path = resolveWasmAsset(asset, directory);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch (cause) {
    const missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
    throw new SyntaxParserInitError(
      missing ? "ASSET_MISSING" : "ASSET_READ_FAILED",
      asset,
      path,
      cause,
    );
  }
  // Reject damaged binaries before entering Emscripten's abort path.
  if (!WebAssembly.validate(bytes)) {
    throw new SyntaxParserInitError("INVALID_WASM", asset, path);
  }
  return bytes;
}
