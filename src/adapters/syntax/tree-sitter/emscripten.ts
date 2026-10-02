// web-tree-sitter 0.27.0 references this ambient type without shipping it.
// Emit this module and its declaration so packed TypeScript consumers see it too.
export {};
declare global {
  interface EmscriptenModule {
    wasmBinary: Uint8Array<ArrayBuffer>;
    locateFile(path: string, prefix: string): string;
  }
}
