import "./emscripten.js";
import {
  LANGUAGE_VERSION,
  Language,
  MIN_COMPATIBLE_VERSION,
  Parser,
  type Tree,
  type TreeCursor,
} from "web-tree-sitter";
import {
  readWasmAsset,
  resolveWasmAsset,
  type SyntaxLanguage,
  SyntaxParserInitError,
  wasmDirectory,
} from "./wasm-assets.js";

// Emscripten runtime and its two immutable language modules live for the process.
// Language has no delete API. Cache promises, including failures, to avoid races
// and retries against a potentially aborted runtime.
let runtime: Promise<void> | undefined;
let runtimePath: string | undefined;
const grammars = new Map<SyntaxLanguage, Promise<Language>>();
let loading: Promise<unknown> = Promise.resolve();

function initialize(directory: URL): Promise<void> {
  const path = resolveWasmAsset("runtime", directory);
  if (runtimePath && runtimePath !== path) {
    return Promise.reject(
      new SyntaxParserInitError("ASSET_ROOT_CONFLICT", "runtime", path),
    );
  }
  runtimePath = path;
  runtime ??= (async () => {
    const bytes = await readWasmAsset("runtime", directory);
    try {
      await Parser.init({ wasmBinary: bytes, locateFile: () => path });
    } catch (cause) {
      throw new SyntaxParserInitError(
        "RUNTIME_INIT_FAILED",
        "runtime",
        path,
        cause,
      );
    }
  })();
  return runtime;
}

async function grammar(language: SyntaxLanguage, directory: URL) {
  await initialize(directory);
  let pending = grammars.get(language);
  if (!pending) {
    // Dynamic linking mutates shared WASM state; serialize distinct grammars.
    pending = loading.then(async () => {
      const path = resolveWasmAsset(language, directory);
      const bytes = await readWasmAsset(language, directory);
      try {
        const result = await Language.load(bytes);
        if (
          result.abiVersion < MIN_COMPATIBLE_VERSION ||
          result.abiVersion > LANGUAGE_VERSION
        ) {
          throw new SyntaxParserInitError("ABI_MISMATCH", language, path);
        }
        return result;
      } catch (cause) {
        if (cause instanceof SyntaxParserInitError) throw cause;
        throw new SyntaxParserInitError(
          "GRAMMAR_LOAD_FAILED",
          language,
          path,
          cause,
        );
      }
    });
    grammars.set(language, pending);
    loading = pending;
  }
  return pending;
}

export class TreeSitterManager {
  private readonly idle: Parser[] = [];
  private readonly busy = new Set<Parser>();
  private closed = false;
  private activeTrees = 0;

  constructor(
    readonly capacity = 2,
    private readonly directory = wasmDirectory,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 32) {
      throw new RangeError("Parser capacity must be an integer from 1 to 32");
    }
  }

  get stats() {
    return {
      parsers: this.idle.length + this.busy.size,
      busy: this.busy.size,
      activeTrees: this.activeTrees,
      closed: this.closed,
    };
  }

  /** Borrow tree/nodes only within callback; return copied data, never handles.
   * Do not delete/copy/edit the borrowed tree. This guard owns its deletion.
   * No incremental oldTree is accepted: base/target each use their own guard.
   * Abort is cooperative; an async callback must settle before its tree is freed.
   */
  async withTree<T>(
    source: string,
    callback: (tree: Tree) => T | Promise<T>,
    options: { language?: SyntaxLanguage; signal?: AbortSignal } = {},
  ): Promise<T> {
    this.assertOpen();
    options.signal?.throwIfAborted();
    const language = options.language ?? "typescript";
    if (language !== "typescript" && language !== "tsx") {
      throw new TypeError("Only typescript and tsx grammars are supported");
    }
    const registered = await grammar(language, this.directory);
    this.assertOpen();
    options.signal?.throwIfAborted();
    if (this.busy.size >= this.capacity) {
      throw new Error("Tree-sitter parser pool is busy (capacity reached)");
    }
    const parser = this.idle.pop() ?? new Parser();
    this.busy.add(parser);
    let tree: Tree | null = null;
    try {
      try {
        parser.setLanguage(registered);
      } catch (cause) {
        throw new SyntaxParserInitError(
          "ABI_MISMATCH",
          language,
          resolveWasmAsset(language, this.directory),
          cause,
        );
      }
      tree = parser.parse(source, null, {
        progressCallback: () => options.signal?.aborted ?? false,
      });
      if (tree) this.activeTrees++;
      options.signal?.throwIfAborted();
      if (!tree) throw new Error("Tree-sitter parsing returned no tree");
      const result = await callback(tree);
      options.signal?.throwIfAborted();
      return result;
    } finally {
      try {
        if (tree) {
          try {
            tree.delete();
          } finally {
            this.activeTrees--;
          }
        }
      } finally {
        this.busy.delete(parser);
        if (this.closed) parser.delete();
        else {
          try {
            parser.reset();
            this.idle.push(parser);
          } catch {
            // A failed reset makes this lease unusable. Discard it without
            // replacing the callback's result/error during cleanup.
            parser.delete();
          }
        }
      }
    }
  }

  /** Idempotent. Busy leases are deleted when their callback settles. */
  close(): void {
    this.closed = true;
    for (const parser of this.idle.splice(0)) parser.delete();
  }

  private assertOpen() {
    if (this.closed) throw new Error("Tree-sitter manager is closed");
  }
}

/** Call within withTree; never retain the cursor or manually delete it. */
export async function withCursor<T>(
  tree: Tree,
  callback: (cursor: TreeCursor) => T | Promise<T>,
): Promise<T> {
  const cursor = tree.walk();
  try {
    return await callback(cursor);
  } finally {
    cursor.delete();
  }
}
