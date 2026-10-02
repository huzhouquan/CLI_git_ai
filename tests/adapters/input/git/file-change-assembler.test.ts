import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import {
  FileChangeAssembler,
  GitBatchFrameParser,
  GitBlobReader,
  GitBlobReaderError,
  parseGitBatchFrames,
  type BlobReader,
  type BlobReadResult,
} from "../../../../src/adapters/input/git/file-change-assembler.js";
import type { GitRawMetadata } from "../../../../src/adapters/input/git/git-raw-parser.js";
import type { ParsedPatchFile } from "../../../../src/adapters/input/git/patch-parser.js";

const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "cccccccccccccccccccccccccccccccccccccccc";
const D = "dddddddddddddddddddddddddddddddddddddddd";
const ZERO = "0000000000000000000000000000000000000000";

const oneHunk = {
  header: "@@ -1 +1 @@",
  baseRange: { startLine: 1, endLine: 1 },
  targetRange: { startLine: 1, endLine: 1 },
  lines: [
    {
      kind: "deletion" as const,
      content: "old",
      baseLine: 1,
      targetLine: null,
    },
    {
      kind: "addition" as const,
      content: "new",
      baseLine: null,
      targetLine: 1,
    },
  ],
};

const emptyPatch = (): ParsedPatchFile => ({ hunks: [] });
const patch = (hunks = [oneHunk]): ParsedPatchFile => ({ hunks });

function metadata(overrides: Partial<GitRawMetadata> = {}): GitRawMetadata {
  return {
    oldMode: "100644",
    newMode: "100644",
    oldOid: A,
    newOid: B,
    status: "modified",
    score: null,
    oldPath: "src/old.ts",
    newPath: "src/new.ts",
    ...overrides,
  };
}

function fakeReader(
  records: Record<string, string | Uint8Array>,
  type = "blob",
): BlobReader {
  return {
    async read(oids) {
      const result = new Map<string, BlobReadResult>();
      for (const oid of oids) {
        const value = records[oid];
        if (value === undefined) throw new Error(`unexpected OID ${oid}`);
        result.set(oid, {
          oid,
          type,
          payload: Buffer.from(value),
        });
      }
      return result;
    },
  };
}

function frame(oid: string, type: string, payload: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from(`${oid} ${type} ${payload.length}\n`),
    Buffer.from(payload),
    Buffer.from("\n"),
  ]);
}

describe("GitBatchFrameParser", () => {
  it("uses byte sizes across header and payload chunk boundaries", async () => {
    const binary = Buffer.from([0x00, 0x0a, 0xff, 0x00, 0x0d]);
    const input = frame(A, "blob", binary);
    const chunks = [
      input.subarray(0, 5),
      input.subarray(5, 11),
      input.subarray(11, 12),
      input.subarray(12),
    ];
    const result = await parseGitBatchFrames(chunks, {
      maxBlobBytes: binary.length,
      maxTotalBytes: binary.length,
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      oid: A,
      type: "blob",
      size: 5,
      missing: false,
    });
    expect(result[0]?.payload).toEqual(binary);
  });

  it("parses consecutive frames and preserves a payload newline", () => {
    const parser = new GitBatchFrameParser();
    const result = parser.push(
      Buffer.concat([
        frame(A, "blob", Buffer.from("a\n")),
        frame(B, "blob", Buffer.from("b")),
      ]),
    );
    parser.finish();
    expect(result.map((item) => item.payload.toString())).toEqual(["a\n", "b"]);
    expect(parser.peakBufferedBytes).toBeLessThanOrEqual(1024);
  });

  it("accepts missing records but rejects non-terminated streams", async () => {
    const parser = new GitBatchFrameParser();
    expect(parser.push(Buffer.from(`${A} missing\n`))[0]?.missing).toBe(true);
    parser.finish();
    await expect(
      parseGitBatchFrames([Buffer.from(`${A} blob 3\nab`)]),
    ).rejects.toMatchObject({
      kind: "truncated-frame",
    });
  });

  it("enforces per-blob and cumulative thresholds at the boundary", async () => {
    const exact = frame(A, "blob", Buffer.from("123"));
    const parser = new GitBatchFrameParser({
      maxBlobBytes: 3,
      maxTotalBytes: 6,
    });
    expect(parser.push(exact)).toHaveLength(1);
    expect(parser.push(frame(B, "blob", Buffer.from("123")))).toHaveLength(1);
    parser.finish();
    await expect(
      parseGitBatchFrames([frame(C, "blob", Buffer.from("1234"))], {
        maxBlobBytes: 3,
      }),
    ).rejects.toMatchObject({ kind: "blob-too-large" });
    await expect(
      parseGitBatchFrames(
        [
          Buffer.concat([
            frame(C, "blob", Buffer.from("123")),
            frame(D, "blob", Buffer.from("4")),
          ]),
        ],
        { maxBlobBytes: 3, maxTotalBytes: 3 },
      ),
    ).rejects.toMatchObject({ kind: "total-size-limit" });
  });

  it.each([
    ["blob-too-large", Buffer.from(`${A} blob 4\nabc\n`), { maxBlobBytes: 3 }],
    ["header-too-large", Buffer.from("x".repeat(20)), { maxHeaderBytes: 4 }],
    ["separator-missing", Buffer.from(`${A} blob 1\naX`), {}],
  ] as const)(
    "rejects %s without aggregating unbounded data",
    async (kind, input, options) => {
      await expect(parseGitBatchFrames([input], options)).rejects.toMatchObject(
        { kind },
      );
    },
  );
});

describe("FileChangeAssembler", () => {
  it("reads the staged blob after the worktree is changed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aigit-staged-"));
    try {
      await execa("git", ["init", "-q"], { cwd: dir });
      await execa("git", ["config", "user.email", "aigit@example.invalid"], {
        cwd: dir,
      });
      await execa("git", ["config", "user.name", "aigit"], { cwd: dir });
      const file = join(dir, "tracked.ts");
      await writeFile(file, "staged A\n", "utf8");
      await execa("git", ["add", "tracked.ts"], { cwd: dir });
      await writeFile(file, "unstaged B\n", "utf8");
      const oid = (
        await execa("git", ["rev-parse", ":tracked.ts"], { cwd: dir })
      ).stdout.trim();
      const assembled = await new FileChangeAssembler(
        new GitBlobReader(),
      ).assemble(
        [
          metadata({
            status: "added",
            oldOid: ZERO,
            newOid: oid,
            oldPath: null,
            newPath: "tracked.ts",
          }),
        ],
        [emptyPatch()],
        { cwd: dir },
      );
      expect(assembled[0]?.target?.content).toBe("staged A\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an already-aborted read before spawning Git", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new GitBlobReader().read([A], { signal: controller.signal }),
    ).rejects.toMatchObject({
      kind: "cancelled",
    });
  });

  it("assembles added, deleted, modified, rename and copy changes from OID blobs", async () => {
    const reader = fakeReader({
      [A]: "before\n",
      [B]: "after\n",
      [C]: "copied\n",
      [D]: "renamed\n",
    });
    const assembler = new FileChangeAssembler(reader);
    const values = await assembler.assemble(
      [
        metadata({
          status: "added",
          oldOid: ZERO,
          oldPath: null,
          newPath: "中文/new file.ts",
        }),
        metadata({ status: "deleted", newOid: ZERO, newPath: null }),
        metadata(),
        metadata({
          status: "renamed",
          oldOid: C,
          newOid: D,
          score: 100,
          oldPath: "old.ts",
          newPath: "new.ts",
        }),
        metadata({
          status: "copied",
          oldOid: A,
          newOid: C,
          score: 90,
          oldPath: "old.ts",
          newPath: "copy.ts",
        }),
      ],
      [emptyPatch(), emptyPatch(), patch(), patch(), patch()],
    );

    expect(values.map((value) => value.kind)).toEqual([
      "added",
      "deleted",
      "modified",
      "renamed",
      "copied",
    ]);
    expect(values[0]).toMatchObject({
      target: { revisionId: B },
      basePath: null,
    });
    expect(values[0]?.base).toBeUndefined();
    expect(values[1]).toMatchObject({
      base: { revisionId: A },
      targetPath: null,
    });
    expect(values[1]?.target).toBeUndefined();
    expect(values[2]?.base?.content).toBe("before\n");
    expect(values[3]).toMatchObject({
      similarity: 100,
      basePath: "old.ts",
      targetPath: "new.ts",
    });
    expect(values[4]).toMatchObject({ similarity: 90, targetPath: "copy.ts" });
  });

  it("keeps snapshots anchored to supplied Index OIDs and checks optional Index consistency", async () => {
    const calls: string[] = [];
    const fingerprint = "index-a";
    const assembler = new FileChangeAssembler({
      async read(oids) {
        calls.push(...oids);
        return new Map([
          [A, { oid: A, type: "blob", payload: Buffer.from("staged A") }],
          [B, { oid: B, type: "blob", payload: Buffer.from("staged B") }],
        ]);
      },
    });
    const result = await assembler.assemble([metadata()], [patch()], {
      indexFingerprint: () => fingerprint,
    });
    expect(calls).toEqual([A, B]);
    expect(result[0]?.target?.content).toBe("staged B");

    let reads = 0;
    await expect(
      assembler.assemble([metadata()], [patch()], {
        indexFingerprint: () => {
          reads += 1;
          return reads === 1 ? "index-a" : "index-b";
        },
      }),
    ).rejects.toMatchObject({ kind: "index-changed" });
  });

  it("skips binary, submodule and mode-only text hunks safely", async () => {
    const assembler = new FileChangeAssembler(
      fakeReader({
        [A]: Buffer.from([0, 1, 2, 10]),
        [B]: Buffer.from([0, 1, 2, 11]),
      }),
    );
    const binary = await assembler.assemble([metadata()], [patch()], {});
    expect(binary[0]).toMatchObject({ isBinary: true, hunks: [] });
    expect(binary[0]?.base).toBeUndefined();
    expect(binary[0]?.target).toBeUndefined();

    const submodule = await new FileChangeAssembler(fakeReader({})).assemble(
      [metadata({ oldMode: "160000", newMode: "160000" })],
      [emptyPatch()],
    );
    expect(submodule[0]).toMatchObject({ isBinary: true, hunks: [] });

    const modeOnly = await new FileChangeAssembler(
      fakeReader({ [A]: "same", [B]: "same" }),
    ).assemble(
      [
        metadata({
          oldMode: "100644",
          newMode: "100755",
          oldOid: A,
          newOid: B,
        }),
      ],
      [emptyPatch()],
    );
    expect(modeOnly[0]).toMatchObject({
      hunks: [],
      baseMode: "100644",
      targetMode: "100755",
      isBinary: false,
    });
  });

  it("rejects unsafe paths, missing OIDs and patch/metadata count mismatches", async () => {
    const assembler = new FileChangeAssembler(
      fakeReader({ [A]: "a", [B]: "b" }),
    );
    await expect(
      assembler.assemble([metadata({ oldPath: "../escape" })], [patch()]),
    ).rejects.toMatchObject({ kind: "invalid-path" });
    await expect(
      assembler.assemble([metadata({ newOid: "not-an-oid" })], [patch()]),
    ).rejects.toMatchObject({ kind: "invalid-oid" });
    await expect(
      assembler.assemble([metadata(), metadata()], [patch()]),
    ).rejects.toMatchObject({ kind: "metadata-patch-mismatch" });
    await expect(
      assembler.assemble([metadata({ oldPath: "C:/escape.ts" })], [patch()]),
    ).rejects.toThrow("invalid-path");
    await expect(
      assembler.assemble(
        [metadata({ oldPath: "\\\\server\\share\\file.ts" })],
        [patch()],
      ),
    ).rejects.toThrow("invalid-path");
  });

  it("rejects a non-blob object returned by an injected reader", async () => {
    const assembler = new FileChangeAssembler(
      fakeReader({ [A]: "tree", [B]: "tree" }, "tree"),
    );
    await expect(
      assembler.assemble([metadata()], [patch()]),
    ).rejects.toMatchObject({ kind: "contract" });
  });
});

describe("GitBlobReaderError contract", () => {
  it("keeps parser errors classifiable", () => {
    const error = new GitBlobReaderError("cancelled", "cancelled by caller");
    expect(error).toBeInstanceOf(Error);
    expect(error.kind).toBe("cancelled");
  });
});
