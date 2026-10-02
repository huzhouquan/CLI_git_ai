# Third-party notices

The project source is distributed under the root MIT LICENSE. Bundled WASM
resources retain their upstream terms:

| Bundled resource | Source dependency | Included license |
| --- | --- | --- |
| tree-sitter.wasm | web-tree-sitter 0.27.0 | dist/wasm/LICENSE.web-tree-sitter |
| tree-sitter-typescript.wasm, tree-sitter-tsx.wasm | @vscode/tree-sitter-wasm 0.3.1 | dist/wasm/LICENSE.vscode-tree-sitter-wasm |

`scripts/copy-wasm.mjs` copies these resources and their license texts during
build. Other npm dependencies are installed separately with their own package
licenses. The tarball includes compiled project code and WASM assets; it does
not bundle the entire npm dependency graph.
