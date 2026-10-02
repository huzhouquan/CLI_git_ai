import { afterEach, describe, expect, it, vi } from "vitest";
import { Node, Parser, Tree, TreeCursor } from "web-tree-sitter";
import { projectSyntaxTree } from "../../../../src/adapters/syntax/tree-sitter/syntax-tree-projector.js";
import { AstScopeLocator } from "../../../../src/engine/context/ast-scope-locator.js";
import {
  TreeSitterManager,
  withCursor,
} from "../../../../src/adapters/syntax/tree-sitter/tree-sitter-manager.js";

afterEach(() => vi.restoreAllMocks());

describe("scope projection and location ownership", () => {
  it.each(["success", "syntax-error", "projection-limit", "engine-error"])(
    "releases before entering Engine: %s",
    async (branch) => {
      const manager = new TreeSitterManager();
      const deleted = vi.spyOn(Tree.prototype, "delete");
      const cursorDeleted = vi.spyOn(TreeCursor.prototype, "delete");
      const source =
        branch === "syntax-error"
          ? "function f() {\n return (\n"
          : "function f() {\n return 1;\n}";
      try {
        const view = await projectSyntaxTree(manager, source, {
          maxNodes: branch === "projection-limit" ? 1 : 1000,
        });
        expect(deleted).toHaveBeenCalledTimes(1);
        expect(cursorDeleted).toHaveBeenCalledTimes(1);
        expect(manager.stats.activeTrees).toBe(0);
        vi.spyOn(Node.prototype, "type", "get").mockImplementation(() => {
          throw new Error("Native node accessed after release");
        });
        const locate = () =>
          new AstScopeLocator().locate({
            source,
            tree: view,
            side: "target",
            changedRanges: [
              { startLine: branch === "engine-error" ? 0 : 2, endLine: 2 },
            ],
          });
        if (branch === "engine-error") expect(locate).toThrow("INVALID_LINE");
        else {
          const scopes = locate();
          expect(scopes[0].kind).toBe(
            branch === "success" ? "function" : "fallback-window",
          );
          expect(JSON.parse(JSON.stringify(scopes))).toEqual(scopes);
          expect(JSON.parse(JSON.stringify(view))).toEqual(view);
        }
        expect(deleted).toHaveBeenCalledTimes(1);
      } finally {
        manager.close();
      }
    },
  );

  it.each(["throw", "cancel"])(
    "cleans cursor and tree after projection %s",
    async (branch) => {
      const manager = new TreeSitterManager();
      const abort = new AbortController();
      const deleted = vi.spyOn(Tree.prototype, "delete");
      const cursorDeleted = vi.spyOn(TreeCursor.prototype, "delete");
      const native = TreeCursor.prototype.gotoFirstChild;
      vi.spyOn(TreeCursor.prototype, "gotoFirstChild").mockImplementationOnce(
        function (this: TreeCursor) {
          if (branch === "throw") throw new Error("projection failed");
          const result = native.call(this);
          abort.abort(new Error("projection canceled"));
          return result;
        },
      );
      try {
        await expect(
          projectSyntaxTree(manager, "function f() { return 1; }", {
            signal: abort.signal,
          }),
        ).rejects.toThrow(
          branch === "throw" ? "projection failed" : "projection canceled",
        );
        expect(deleted).toHaveBeenCalledTimes(1);
        expect(cursorDeleted).toHaveBeenCalledTimes(1);
        expect(manager.stats).toMatchObject({ busy: 0, activeTrees: 0 });
      } finally {
        manager.close();
      }
      expect(manager.stats.parsers).toBe(0);
    },
  );

  it("releases each base/target tree once when the second projection fails", async () => {
    const manager = new TreeSitterManager();
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const cursorDeleted = vi.spyOn(TreeCursor.prototype, "delete");
    try {
      const base = await projectSyntaxTree(
        manager,
        "function before() { return 1; }",
      );
      expect(deleted).toHaveBeenCalledTimes(1);
      vi.spyOn(TreeCursor.prototype, "gotoFirstChild").mockImplementationOnce(
        () => {
          throw new Error("target failed");
        },
      );
      await expect(
        projectSyntaxTree(manager, "function after() { return 2; }"),
      ).rejects.toThrow("target failed");
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(new Set(deleted.mock.contexts).size).toBe(2);
      expect(cursorDeleted).toHaveBeenCalledTimes(2);
      expect(JSON.parse(JSON.stringify(base))).toEqual(base);
      expect(manager.stats.activeTrees).toBe(0);
    } finally {
      manager.close();
    }
  });

  it("cancels Engine traversal with both sides already freed", async () => {
    const manager = new TreeSitterManager();
    const source = "function f() {\n return 1;\n}";
    const deleted = vi.spyOn(Tree.prototype, "delete");
    try {
      const base = await projectSyntaxTree(manager, source);
      const target = await projectSyntaxTree(manager, source);
      const abort = new AbortController();
      let checks = 0;
      const original = abort.signal.throwIfAborted.bind(abort.signal);
      vi.spyOn(abort.signal, "throwIfAborted").mockImplementation(() => {
        if (++checks === 6) abort.abort();
        original();
      });
      const side = { source, changedRanges: [{ startLine: 2, endLine: 2 }] };
      expect(() =>
        new AstScopeLocator().locateSides(
          { base: { ...side, tree: base }, target: { ...side, tree: target } },
          abort.signal,
        ),
      ).toThrow();
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(new Set(deleted.mock.contexts).size).toBe(2);
      expect(manager.stats.activeTrees).toBe(0);
    } finally {
      manager.close();
    }
  });
});

describe("native resource ownership", () => {
  it("rejects invalid pool sizes and closing during initialization creates no lease", async () => {
    for (const size of [0, -1, 1.5, 33, Number.NaN]) {
      expect(() => new TreeSitterManager(size)).toThrow(RangeError);
    }
    const manager = new TreeSitterManager();
    const pending = manager.withTree("x", () => null);
    manager.close();
    await expect(pending).rejects.toThrow("closed");
    expect(manager.stats.parsers).toBe(0);
  });

  it("deletes a tree canceled immediately after parse without invoking the callback", async () => {
    const manager = new TreeSitterManager();
    const abort = new AbortController();
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const original = Parser.prototype.parse;
    vi.spyOn(Parser.prototype, "parse").mockImplementationOnce(function (
      this: Parser,
      ...args
    ) {
      const tree = original.apply(this, args);
      abort.abort();
      return tree;
    });
    const callback = vi.fn();
    try {
      await expect(
        manager.withTree("const x = 1", callback, { signal: abort.signal }),
      ).rejects.toThrow();
      expect(callback).not.toHaveBeenCalled();
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(manager.stats.activeTrees).toBe(0);
    } finally {
      manager.close();
    }
  });

  it("discards a parser if reset fails without masking the callback error", async () => {
    const manager = new TreeSitterManager();
    const deleted = vi.spyOn(Parser.prototype, "delete");
    vi.spyOn(Parser.prototype, "reset").mockImplementationOnce(() => {
      throw new Error("reset failed");
    });
    try {
      await expect(
        manager.withTree("x", () => {
          throw new Error("analysis failed");
        }),
      ).rejects.toThrow("analysis failed");
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(manager.stats.parsers).toBe(0);
      await manager.withTree("y", (tree) =>
        expect(tree.rootNode.type).toBe("program"),
      );
    } finally {
      manager.close();
    }
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "throw", "reject", "fallback", "cancel"])(
    "deletes each tree exactly once: %s",
    async (branch) => {
      const manager = new TreeSitterManager();
      const deleted = vi.spyOn(Tree.prototype, "delete");
      const parserDeleted = vi.spyOn(Parser.prototype, "delete");
      const abort = new AbortController();
      try {
        const run = manager.withTree(
          branch === "fallback" ? "const x =" : "const x = 1",
          (tree) => {
            if (branch === "throw") throw new Error("callback failure");
            if (branch === "reject")
              return Promise.reject(new Error("async failure"));
            if (branch === "cancel") abort.abort();
            return tree.rootNode.hasError ? "fallback" : "ok";
          },
          { signal: abort.signal },
        );
        if (["throw", "reject", "cancel"].includes(branch))
          await expect(run).rejects.toThrow();
        else
          await expect(run).resolves.toBe(
            branch === "fallback" ? "fallback" : "ok",
          );
        expect(deleted).toHaveBeenCalledTimes(1);
        expect(manager.stats).toMatchObject({
          activeTrees: 0,
          busy: 0,
          parsers: 1,
        });
      } finally {
        manager.close();
        manager.close();
      }
      expect(parserDeleted).toHaveBeenCalledTimes(1);
    },
  );

  it("does not allocate on pre-cancel and resets a parser after null/throw", async () => {
    const manager = new TreeSitterManager();
    const deleted = vi.spyOn(Tree.prototype, "delete");
    try {
      await expect(
        manager.withTree("x", () => null, { signal: AbortSignal.abort() }),
      ).rejects.toThrow();
      expect(manager.stats.parsers).toBe(0);
      await manager.withTree("x", () => null);
      const parse = vi.spyOn(Parser.prototype, "parse");
      parse.mockReturnValueOnce(null);
      await expect(manager.withTree("x", () => null)).rejects.toThrow(
        "no tree",
      );
      parse.mockImplementationOnce(() => {
        throw new Error("parse failure");
      });
      await expect(manager.withTree("x", () => null)).rejects.toThrow(
        "parse failure",
      );
      await manager.withTree("const x = 1", (tree) =>
        expect(tree.rootNode.hasError).toBe(false),
      );
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(manager.stats.activeTrees).toBe(0);
    } finally {
      manager.close();
    }
  });

  it("releases base/target independently, including partial failure and cursor errors", async () => {
    const manager = new TreeSitterManager();
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const cursorDeleted = vi.spyOn(TreeCursor.prototype, "delete");
    try {
      await expect(
        manager.withTree("const base = 1", async (base) => {
          await withCursor(base, (cursor) => cursor.gotoFirstChild());
          return manager.withTree("const target = 2", (target) =>
            withCursor(target, () => {
              throw new Error("target failed");
            }),
          );
        }),
      ).rejects.toThrow("target failed");
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(new Set(deleted.mock.contexts).size).toBe(2);
      expect(cursorDeleted).toHaveBeenCalledTimes(2);
      expect(manager.stats).toMatchObject({
        activeTrees: 0,
        busy: 0,
        parsers: 2,
      });
    } finally {
      manager.close();
    }
    expect(manager.stats.parsers).toBe(0);
  });

  it("bounds leases and delays close/cancel deletion until async callback settles", async () => {
    const manager = new TreeSitterManager(1);
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const parserDeleted = vi.spyOn(Parser.prototype, "delete");
    const abort = new AbortController();
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const run = manager.withTree(
      "x",
      async (tree) => {
        entered();
        await blocked;
        expect(tree.rootNode.type).toBe("program");
      },
      { signal: abort.signal },
    );
    await started;
    await expect(manager.withTree("y", () => null)).rejects.toThrow("capacity");
    abort.abort();
    manager.close();
    manager.close();
    expect(deleted).not.toHaveBeenCalled();
    expect(parserDeleted).not.toHaveBeenCalled();
    release();
    await expect(run).rejects.toThrow();
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(parserDeleted).toHaveBeenCalledTimes(1);
    expect(manager.stats).toMatchObject({
      parsers: 0,
      busy: 0,
      activeTrees: 0,
    });
    await expect(manager.withTree("z", () => null)).rejects.toThrow("closed");
  });

  it("reuses native allocations over 1500 real parses after warmup", async () => {
    const manager = new TreeSitterManager(1);
    const source = "export function test(x: number) { return x + 1; }\n".repeat(
      100,
    );
    const analyze = () =>
      manager.withTree(source, (tree) =>
        expect(tree.rootNode.hasError).toBe(false),
      );
    try {
      for (let i = 0; i < 200; i++) await analyze();
      const samples: ReturnType<typeof process.memoryUsage>[] = [
        process.memoryUsage(),
      ];
      // Record calls without retaining every JS wrapper (which would skew memory).
      let treesDeleted = 0;
      const nativeDelete = Tree.prototype.delete;
      const seen = new WeakSet<Tree>();
      const deletion = vi
        .spyOn(Tree.prototype, "delete")
        .mockImplementation(function (this: Tree) {
          expect(seen.has(this)).toBe(false);
          seen.add(this);
          treesDeleted++;
          nativeDelete.call(this);
        });
      for (let batch = 0; batch < 3; batch++) {
        for (let i = 0; i < 500; i++) {
          await analyze();
          deletion.mockClear();
          expect(manager.stats.activeTrees).toBe(0);
        }
        samples.push(process.memoryUsage());
      }
      expect(treesDeleted).toBe(1500);
      // WASM linear memory contributes to external/arrayBuffers, not V8 heapUsed.
      // The identical workload is warmed up; allow 8 MiB allocator high-water slack.
      for (const key of ["external", "arrayBuffers"] as const) {
        expect(
          Math.max(...samples.map((s) => s[key])) - samples[0][key],
        ).toBeLessThan(8 * 1024 * 1024);
      }
      manager.close();
      expect(manager.stats).toEqual({
        parsers: 0,
        busy: 0,
        activeTrees: 0,
        closed: true,
      });
      console.log(
        "WASM lifecycle metrics",
        JSON.stringify({
          parses: 1500,
          treesDeleted,
          samples,
          handles: manager.stats,
        }),
      );
    } finally {
      manager.close();
    }
  }, 30_000);
});
