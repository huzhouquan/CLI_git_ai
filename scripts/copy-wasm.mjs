import { copyFile, mkdir } from "node:fs/promises";

const destination = new URL("../dist/wasm/", import.meta.url);
await mkdir(destination, { recursive: true });
const assets = {
  "tree-sitter.wasm": import.meta.resolve(
    "web-tree-sitter/web-tree-sitter.wasm",
  ),
  "tree-sitter-typescript.wasm": import.meta.resolve(
    "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm",
  ),
  "tree-sitter-tsx.wasm": import.meta.resolve(
    "@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm",
  ),
  "LICENSE.web-tree-sitter": new URL(
    "./LICENSE",
    import.meta.resolve("web-tree-sitter"),
  ).href,
  "LICENSE.vscode-tree-sitter-wasm": import.meta.resolve(
    "@vscode/tree-sitter-wasm/LICENSE",
  ),
};
for (const [name, source] of Object.entries(assets)) {
  await copyFile(new URL(source), new URL(name, destination));
}
