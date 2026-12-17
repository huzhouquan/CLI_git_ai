import { Buffer } from "node:buffer";
import type { Readable, Writable } from "node:stream";
import { execa } from "execa";
import type { DiffHunk } from "../../../domain/diff-hunk.js";
import {
  type FileChange,
  FileChangeSchema,
} from "../../../domain/file-change.js";
import { RepositoryPathSchema } from "../../../domain/repository-path.js";
import type { SourceSnapshot } from "../../../domain/source-snapshot.js";
import type { GitRawMetadata } from "./git-raw-parser.js";
import type { ParsedPatchFile } from "./patch-parser.js";

export const DEFAULT_BLOB_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TOTAL_BLOB_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_BATCH_HEADER_MAX_BYTES = 4 * 1024;
export const DEFAULT_STDERR_MAX_BYTES = 64 * 1024;
export const DEFAULT_BATCH_TIMEOUT_MS = 30_000;

const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_PATTERN = /^(?:0{40}|0{64})$/;

export type GitBlobReaderErrorKind =
  | "invalid-oid"
  | "missing-object"
  | "non-blob-object"
  | "header-too-large"
  | "blob-too-large"
  | "total-size-limit"
  | "malformed-frame"
  | "truncated-frame"
  | "separator-missing"
  | "timeout"
  | "cancelled"
  | "process-failed";

export class GitBlobReaderError extends Error {
  constructor(
    readonly kind: GitBlobReaderErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`Git blob read ${kind}: ${message}`, options);
    this.name = "GitBlobReaderError";
  }
}

export interface GitBatchFrame {
  oid: string;
  type: string;
  size: number;
  payload: Buffer;
  missing: boolean;
}

export interface GitBatchParserOptions {
  maxBlobBytes?: number;
  maxTotalBytes?: number;
  maxHeaderBytes?: number;
}

/**
 * Incremental parser for `git cat-file --batch` output.  It never searches
 * for a payload terminator: the byte count in the header is authoritative.
 */
export class GitBatchFrameParser {
  readonly maxBlobBytes: number;
  readonly maxTotalBytes: number;
  readonly maxHeaderBytes: number;
  private pending = Buffer.alloc(0);
  private state: "header" | "payload" | "separator" = "header";
  private current:
    | {
        oid: string;
        type: string;
        size: number;
        payload: Buffer;
        offset: number;
        missing: boolean;
      }
    | undefined;
  private totalBytes = 0;
  private _peakBufferedBytes = 0;

  constructor(options: GitBatchParserOptions = {}) {
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_BLOB_MAX_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_TOTAL_BLOB_MAX_BYTES;
    this.maxHeaderBytes =
      options.maxHeaderBytes ?? DEFAULT_BATCH_HEADER_MAX_BYTES;
    if (
      !Number.isSafeInteger(this.maxBlobBytes) ||
      this.maxBlobBytes < 0 ||
      !Number.isSafeInteger(this.maxTotalBytes) ||
      this.maxTotalBytes < 0 ||
      !Number.isSafeInteger(this.maxHeaderBytes) ||
      this.maxHeaderBytes < 1
    ) {
      throw new RangeError(
        "Git batch parser limits must be non-negative integers",
      );
    }
  }

  get peakBufferedBytes(): number {
    return this._peakBufferedBytes;
  }

  push(chunk: Uint8Array | Buffer): GitBatchFrame[] {
    if (chunk.length === 0) return [];
    const incoming = Buffer.from(chunk);
    const maximumPending = this.maxHeaderBytes + this.maxBlobBytes + 1;
    if (incoming.length > maximumPending) {
      const frames: GitBatchFrame[] = [];
      let offset = 0;
      while (offset < incoming.length) {
        const available = Math.max(1, maximumPending - this.pending.length);
        const end = Math.min(incoming.length, offset + available);
        frames.push(...this.push(incoming.subarray(offset, end)));
        offset = end;
      }
      return frames;
    }
    if (
      this.pending.length + incoming.length > maximumPending &&
      this.pending.length < maximumPending
    ) {
      const frames: GitBatchFrame[] = [];
      let offset = 0;
      while (offset < incoming.length) {
        const available = Math.max(1, maximumPending - this.pending.length);
        const end = Math.min(incoming.length, offset + available);
        frames.push(...this.push(incoming.subarray(offset, end)));
        offset = end;
      }
      return frames;
    }
    if (this.pending.length + incoming.length > maximumPending) {
      throw new GitBlobReaderError(
        "malformed-frame",
        `buffered frame data exceeds ${maximumPending} bytes`,
      );
    }
    this.pending =
      this.pending.length === 0
        ? incoming
        : Buffer.concat([this.pending, incoming]);
    this._peakBufferedBytes = Math.max(
      this._peakBufferedBytes,
      this.pending.length,
    );

    const frames: GitBatchFrame[] = [];
    while (true) {
      if (this.state === "header") {
        const newline = this.pending.indexOf(0x0a);
        if (newline < 0) {
          if (this.pending.length > this.maxHeaderBytes) {
            throw new GitBlobReaderError(
              "header-too-large",
              `header exceeds ${this.maxHeaderBytes} bytes`,
            );
          }
          break;
        }
        if (newline > this.maxHeaderBytes) {
          throw new GitBlobReaderError(
            "header-too-large",
            `header exceeds ${this.maxHeaderBytes} bytes`,
          );
        }
        const header = this.pending.subarray(0, newline).toString("ascii");
        this.pending = this.pending.subarray(newline + 1);
        this.current = this.parseHeader(header);
        if (this.current.missing) {
          frames.push({
            oid: this.current.oid,
            type: this.current.type,
            size: 0,
            payload: Buffer.alloc(0),
            missing: true,
          });
          this.current = undefined;
          continue;
        }
        this.state = "payload";
      }

      if (this.state === "payload") {
        const current = this.current;
        if (current === undefined) {
          throw new GitBlobReaderError(
            "malformed-frame",
            "missing payload state",
          );
        }
        const available = Math.min(
          current.size - current.offset,
          this.pending.length,
        );
        if (available > 0) {
          this.pending.copy(current.payload, current.offset, 0, available);
          current.offset += available;
          this.pending = this.pending.subarray(available);
        }
        if (current.offset < current.size) break;
        this.state = "separator";
      }

      if (this.state === "separator") {
        if (this.pending.length === 0) break;
        if (this.pending[0] !== 0x0a) {
          throw new GitBlobReaderError(
            "separator-missing",
            `expected LF after ${this.current?.size ?? 0}-byte payload`,
          );
        }
        const current = this.current;
        if (current === undefined) {
          throw new GitBlobReaderError(
            "malformed-frame",
            "missing frame metadata",
          );
        }
        this.pending = this.pending.subarray(1);
        frames.push({
          oid: current.oid,
          type: current.type,
          size: current.size,
          payload: current.payload,
          missing: false,
        });
        this.current = undefined;
        this.state = "header";
      }
    }
    return frames;
  }

  finish(): void {
    if (
      this.state !== "header" ||
      this.current !== undefined ||
      this.pending.length !== 0
    ) {
      throw new GitBlobReaderError(
        "truncated-frame",
        `stream ended while reading ${this.state} data`,
      );
    }
  }

  private parseHeader(header: string): {
    oid: string;
    type: string;
    size: number;
    payload: Buffer;
    offset: number;
    missing: boolean;
  } {
    const fields = header.split(" ");
    if (fields.length === 2 && fields[1] === "missing") {
      if (!OID_PATTERN.test(fields[0])) {
        throw new GitBlobReaderError(
          "malformed-frame",
          "invalid missing-object OID",
        );
      }
      return {
        oid: fields[0],
        type: "missing",
        size: 0,
        payload: Buffer.alloc(0),
        offset: 0,
        missing: true,
      };
    }
    if (fields.length !== 3 || !OID_PATTERN.test(fields[0])) {
      throw new GitBlobReaderError("malformed-frame", "invalid batch header");
    }
    const sizeText = fields[2];
    if (!/^\d+$/.test(sizeText)) {
      throw new GitBlobReaderError("malformed-frame", "invalid object size");
    }
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size)) {
      throw new GitBlobReaderError(
        "malformed-frame",
        "object size is not safe",
      );
    }
    if (size > this.maxBlobBytes) {
      throw new GitBlobReaderError(
        "blob-too-large",
        `object ${fields[0]} declares ${size} bytes (limit ${this.maxBlobBytes})`,
      );
    }
    if (this.totalBytes + size > this.maxTotalBytes) {
      throw new GitBlobReaderError(
        "total-size-limit",
        `object batch exceeds ${this.maxTotalBytes} bytes`,
      );
    }
    this.totalBytes += size;
    return {
      oid: fields[0],
      type: fields[1],
      size,
      payload: Buffer.allocUnsafe(size),
      offset: 0,
      missing: false,
    };
  }
}

export async function parseGitBatchFrames(
  chunks: AsyncIterable<Uint8Array | Buffer> | Iterable<Uint8Array | Buffer>,
  options: GitBatchParserOptions = {},
): Promise<GitBatchFrame[]> {
  const parser = new GitBatchFrameParser(options);
  const frames: GitBatchFrame[] = [];
  for await (const chunk of chunks) {
    frames.push(...parser.push(chunk));
  }
  parser.finish();
  return frames;
}

export interface BlobReadResult {
  oid: string;
  type: string;
  payload: Buffer;
}

export interface GitBlobReaderOptions extends GitBatchParserOptions {
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface BlobReader {
  read(
    oids: readonly string[],
    options?: GitBlobReaderOptions,
  ): Promise<ReadonlyMap<string, BlobReadResult>>;
}

async function drainStderr(
  stream: Readable | null,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (stream === null) return { text: "", truncated: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size < maxBytes) {
      const remaining = maxBytes - size;
      chunks.push(buffer.subarray(0, remaining));
      size += Math.min(buffer.length, remaining);
    }
    if (size >= maxBytes && buffer.length > maxBytes - size) truncated = true;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

async function writeQueries(
  stream: Writable | null,
  oids: readonly string[],
): Promise<void> {
  if (stream === null) {
    throw new GitBlobReaderError("process-failed", "git stdin is unavailable");
  }
  for (const oid of oids) {
    if (!stream.write(`${oid}\n`)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          stream.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          stream.off("drain", onDrain);
          reject(error);
        };
        stream.once("drain", onDrain);
        stream.once("error", onError);
      });
    }
  }
  stream.end();
}

function asBufferChunk(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk));
}

/** Read object contents from Git without consulting workspace files. */
export class GitBlobReader implements BlobReader {
  constructor(private readonly defaults: GitBlobReaderOptions = {}) {}

  async read(
    requestedOids: readonly string[] | string,
    options: GitBlobReaderOptions = {},
  ): Promise<ReadonlyMap<string, BlobReadResult>> {
    const mergedOptions: GitBlobReaderOptions = {
      ...this.defaults,
      ...options,
    };
    const oidList =
      typeof requestedOids === "string" ? [requestedOids] : requestedOids;
    const oids = [...new Set(oidList)];
    for (const oid of oids) {
      if (!OID_PATTERN.test(oid) || ZERO_OID_PATTERN.test(oid)) {
        throw new GitBlobReaderError("invalid-oid", `invalid object ID ${oid}`);
      }
    }
    if (oids.length === 0) return new Map();
    if (mergedOptions.signal?.aborted) {
      throw new GitBlobReaderError("cancelled", "operation was cancelled");
    }

    const maxBlobBytes =
      mergedOptions.maxBlobBytes ??
      mergedOptions.maxBuffer ??
      DEFAULT_BLOB_MAX_BYTES;
    const maxTotalBytes =
      mergedOptions.maxTotalBytes ??
      mergedOptions.maxBuffer ??
      DEFAULT_TOTAL_BLOB_MAX_BYTES;
    const subprocess = execa("git", ["cat-file", "--batch"], {
      cwd: mergedOptions.cwd,
      timeout: mergedOptions.timeout ?? DEFAULT_BATCH_TIMEOUT_MS,
      cancelSignal: mergedOptions.signal,
      reject: false,
      shell: false,
      windowsHide: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      buffer: false,
      encoding: "buffer",
    });
    const stderrPromise = drainStderr(
      subprocess.stderr as unknown as Readable | null,
      mergedOptions.maxStderrBytes ?? DEFAULT_STDERR_MAX_BYTES,
    );
    const parser = new GitBatchFrameParser({
      maxBlobBytes,
      maxTotalBytes,
      maxHeaderBytes: options.maxHeaderBytes,
    });
    const frames: GitBatchFrame[] = [];
    let parseError: unknown;
    try {
      // Drain stdout while feeding stdin so large batches cannot fill both pipes.
      const writing = writeQueries(
        subprocess.stdin as unknown as Writable | null,
        oids,
      );
      void writing.catch(() => subprocess.kill());
      const stdout =
        subprocess.stdout as unknown as AsyncIterable<unknown> | null;
      if (stdout === null) {
        throw new GitBlobReaderError(
          "process-failed",
          "git stdout is unavailable",
        );
      }
      for await (const chunk of stdout) {
        frames.push(...parser.push(asBufferChunk(chunk)));
      }
      await writing;
      parser.finish();
    } catch (error) {
      parseError = error;
      subprocess.kill();
      try {
        await subprocess;
      } catch {
        // The original parser/process error is more useful to callers.
      }
    }

    let result: {
      exitCode?: number;
      timedOut?: boolean;
      isCanceled?: boolean;
      code?: string;
    };
    try {
      result = await subprocess;
    } catch (error) {
      const value = typeof error === "object" && error !== null ? error : {};
      result = value as typeof result;
    }
    const stderr = await stderrPromise;
    if (parseError !== undefined) {
      if (parseError instanceof GitBlobReaderError) throw parseError;
      const processError =
        typeof parseError === "object" && parseError !== null
          ? (parseError as {
              timedOut?: boolean;
              isCanceled?: boolean;
              code?: string;
            })
          : {};
      if (processError.isCanceled || mergedOptions.signal?.aborted) {
        throw new GitBlobReaderError("cancelled", "operation was cancelled", {
          cause: parseError,
        });
      }
      if (processError.timedOut) {
        throw new GitBlobReaderError("timeout", "git cat-file timed out", {
          cause: stderr.text,
        });
      }
      throw new GitBlobReaderError("process-failed", "batch stream failed", {
        cause: parseError,
      });
    }
    if (result.isCanceled || mergedOptions.signal?.aborted) {
      throw new GitBlobReaderError("cancelled", "operation was cancelled");
    }
    if (result.timedOut) {
      throw new GitBlobReaderError("timeout", "git cat-file timed out", {
        cause: stderr.text,
      });
    }
    if (result.code === "ENOENT") {
      throw new GitBlobReaderError(
        "process-failed",
        "git executable was not found",
        {
          cause: stderr.text,
        },
      );
    }
    if (result.exitCode !== undefined && result.exitCode !== 0) {
      throw new GitBlobReaderError(
        "process-failed",
        stderr.text.trim() || `git exited with code ${result.exitCode}`,
      );
    }

    const byOid = new Map<string, BlobReadResult>();
    for (const frame of frames) {
      if (frame.missing) {
        throw new GitBlobReaderError(
          "missing-object",
          `object ${frame.oid} is missing`,
        );
      }
      if (frame.type !== "blob") {
        throw new GitBlobReaderError(
          "non-blob-object",
          `object ${frame.oid} has type ${frame.type}`,
        );
      }
      byOid.set(frame.oid, {
        oid: frame.oid,
        type: frame.type,
        payload: frame.payload,
      });
    }
    for (const oid of oids) {
      if (!byOid.has(oid)) {
        throw new GitBlobReaderError(
          "truncated-frame",
          `no frame returned for ${oid}`,
        );
      }
    }
    return byOid;
  }
}

export type IndexFingerprint = () => string | Promise<string>;

export interface FileChangeAssembleOptions extends GitBlobReaderOptions {
  /** Optional caller-supplied Index fingerprint checked before and after reads. */
  indexFingerprint?: IndexFingerprint;
  /** Data source provenance; staged remains the default for existing callers. */
  origin?: FileChange["origin"];
}

async function readIndexFingerprint(
  options: FileChangeAssembleOptions,
): Promise<string> {
  try {
    const result = await execa("git", ["write-tree"], {
      cwd: options.cwd,
      timeout: options.timeout ?? DEFAULT_BATCH_TIMEOUT_MS,
      cancelSignal: options.signal,
      maxBuffer: 1024,
      reject: false,
      shell: false,
      windowsHide: true,
      stripFinalNewline: false,
      env: { LC_ALL: "C" },
    });
    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr.trim() || `git write-tree exited ${result.exitCode}`,
      );
    }
    const tree = result.stdout.trim();
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) {
      throw new Error("git write-tree returned an invalid tree ID");
    }
    return tree;
  } catch (error) {
    throw new FileChangeAssemblerError(
      "contract",
      "could not fingerprint the Git Index",
      { cause: error },
    );
  }
}

export class FileChangeAssemblerError extends Error {
  constructor(
    readonly kind:
      | "metadata-patch-mismatch"
      | "invalid-path"
      | "invalid-oid"
      | "index-changed"
      | "contract",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`FileChange assembly ${kind}: ${message}`, options);
    this.name = "FileChangeAssemblerError";
  }
}

function requiredOid(oid: string, label: string): string | null {
  if (ZERO_OID_PATTERN.test(oid)) return null;
  if (!OID_PATTERN.test(oid)) {
    throw new FileChangeAssemblerError(
      "invalid-oid",
      `${label} has invalid OID ${oid}`,
    );
  }
  return oid;
}

function validatePath(path: string | null, label: string): string | null {
  if (path === null) return null;
  const result = RepositoryPathSchema.safeParse(path);
  if (!result.success) {
    throw new FileChangeAssemblerError(
      "invalid-path",
      `${label} is not a safe repository path`,
    );
  }
  return result.data;
}

function detectEol(content: string): SourceSnapshot["eol"] {
  if (content.length === 0) return "none";
  const crlf = (content.match(/\r\n/g) ?? []).length;
  const withoutCrlf = content.replace(/\r\n/g, "");
  const lf = (withoutCrlf.match(/\n/g) ?? []).length;
  if (crlf > 0 && lf > 0) return "mixed";
  if (crlf > 0) return "crlf";
  if (lf > 0) return "lf";
  return "none";
}

function decodeText(payload: Buffer): string | null {
  if (payload.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    return null;
  }
}

function snapshot(
  oid: string,
  content: string,
  byteLength: number,
): SourceSnapshot {
  return {
    revisionId: oid,
    content,
    byteLength,
    encoding: "utf-8",
    eol: detectEol(content),
  };
}

function languageHint(path: string | null): string | null {
  if (path === null) return null;
  const extension = path.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
  if (extension === undefined) return null;
  const aliases: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    json: "json",
  };
  return aliases[extension] ?? extension;
}

function changeId(metadata: GitRawMetadata, targetPath: string | null): string {
  return [
    metadata.status,
    metadata.oldOid,
    metadata.newOid,
    targetPath ?? metadata.oldPath ?? "",
  ].join(":");
}

export type PatchInput = readonly ParsedPatchFile[] | readonly DiffHunk[];

function patchFilesFromInput(
  patches: PatchInput,
  metadataCount: number,
): readonly ParsedPatchFile[] {
  if (patches.length === 0) return [];
  if ("hunks" in patches[0]) {
    return patches as readonly ParsedPatchFile[];
  }
  const hunks = patches as readonly DiffHunk[];
  if (metadataCount === 1) return [{ hunks: [...hunks] }];
  if (metadataCount === hunks.length) {
    return hunks.map((hunk) => ({ hunks: [hunk] }));
  }
  return [];
}

export class FileChangeAssembler {
  constructor(private readonly blobReader: BlobReader = new GitBlobReader()) {}

  async assemble(
    metadata: readonly GitRawMetadata[],
    patches: PatchInput,
    options: FileChangeAssembleOptions = {},
  ): Promise<FileChange[]> {
    const patchFiles = patchFilesFromInput(patches, metadata.length);
    if (metadata.length !== patchFiles.length) {
      throw new FileChangeAssemblerError(
        "metadata-patch-mismatch",
        `raw metadata has ${metadata.length} files but patch has ${patchFiles.length}`,
      );
    }
    const indexFingerprint =
      options.indexFingerprint ??
      (options.cwd === undefined
        ? undefined
        : () => readIndexFingerprint(options));
    const before = indexFingerprint ? await indexFingerprint() : undefined;

    const prepared = metadata.map((entry, index) => {
      const basePath = validatePath(
        entry.oldPath,
        `metadata[${index}].oldPath`,
      );
      const targetPath = validatePath(
        entry.newPath,
        `metadata[${index}].newPath`,
      );
      if (
        entry.status === "added" &&
        (basePath !== null || targetPath === null)
      ) {
        throw new FileChangeAssemblerError(
          "metadata-patch-mismatch",
          "added record has invalid paths",
        );
      }
      if (
        entry.status === "deleted" &&
        (basePath === null || targetPath !== null)
      ) {
        throw new FileChangeAssemblerError(
          "metadata-patch-mismatch",
          "deleted record has invalid paths",
        );
      }
      const baseOid = requiredOid(entry.oldOid, `metadata[${index}].oldOid`);
      const targetOid = requiredOid(entry.newOid, `metadata[${index}].newOid`);
      if (entry.status !== "added" && baseOid === null) {
        throw new FileChangeAssemblerError(
          "invalid-oid",
          `metadata[${index}].oldOid is missing for ${entry.status}`,
        );
      }
      if (entry.status !== "deleted" && targetOid === null) {
        throw new FileChangeAssemblerError(
          "invalid-oid",
          `metadata[${index}].newOid is missing for ${entry.status}`,
        );
      }
      const submodule =
        entry.oldMode === "160000" || entry.newMode === "160000";
      return {
        entry,
        basePath,
        targetPath,
        baseOid,
        targetOid,
        submodule,
        patch: patchFiles[index],
      };
    });

    const oids = prepared.flatMap(({ baseOid, targetOid, submodule }) =>
      submodule
        ? []
        : [baseOid, targetOid].filter((oid): oid is string => oid !== null),
    );
    const blobs = await this.blobReader.read(oids, options);
    const after = indexFingerprint ? await indexFingerprint() : undefined;
    if (before !== undefined && after !== before) {
      throw new FileChangeAssemblerError(
        "index-changed",
        "Index changed while collecting Git object snapshots",
      );
    }

    const changes = prepared.map(
      ({
        entry,
        basePath,
        targetPath,
        baseOid,
        targetOid,
        submodule,
        patch,
      }) => {
        const baseBlob = baseOid === null ? undefined : blobs.get(baseOid);
        const targetBlob =
          targetOid === null ? undefined : blobs.get(targetOid);
        if (baseBlob !== undefined && baseBlob.type !== "blob" && !submodule) {
          throw new FileChangeAssemblerError(
            "contract",
            `base object ${baseBlob.oid} has type ${baseBlob.type}`,
          );
        }
        if (
          targetBlob !== undefined &&
          targetBlob.type !== "blob" &&
          !submodule
        ) {
          throw new FileChangeAssemblerError(
            "contract",
            `target object ${targetBlob.oid} has type ${targetBlob.type}`,
          );
        }
        if (!submodule && baseOid !== null && baseBlob === undefined) {
          throw new FileChangeAssemblerError(
            "invalid-oid",
            `base object ${baseOid} was not returned`,
          );
        }
        if (!submodule && targetOid !== null && targetBlob === undefined) {
          throw new FileChangeAssemblerError(
            "invalid-oid",
            `target object ${targetOid} was not returned`,
          );
        }

        const baseText =
          submodule || baseBlob === undefined
            ? undefined
            : decodeText(baseBlob.payload);
        const targetText =
          submodule || targetBlob === undefined
            ? undefined
            : decodeText(targetBlob.payload);
        const binary =
          submodule ||
          (baseBlob !== undefined && baseText === null) ||
          (targetBlob !== undefined && targetText === null);
        const hunks: DiffHunk[] = binary ? [] : patch.hunks;
        const value: FileChange = {
          id: changeId(entry, targetPath),
          kind: entry.status,
          basePath,
          targetPath,
          baseMode: entry.status === "added" ? null : entry.oldMode,
          targetMode: entry.status === "deleted" ? null : entry.newMode,
          similarity: entry.score,
          isBinary: binary,
          languageHint: languageHint(targetPath ?? basePath),
          ...(binary ||
          baseText === undefined ||
          baseText === null ||
          baseBlob === undefined
            ? {}
            : {
                base: snapshot(baseBlob.oid, baseText, baseBlob.payload.length),
              }),
          ...(binary ||
          targetText === undefined ||
          targetText === null ||
          targetBlob === undefined
            ? {}
            : {
                target: snapshot(
                  targetBlob.oid,
                  targetText,
                  targetBlob.payload.length,
                ),
              }),
          hunks,
          origin: options.origin ?? "staged",
        };
        const parsed = FileChangeSchema.safeParse(value);
        if (!parsed.success) {
          throw new FileChangeAssemblerError(
            "contract",
            parsed.error.issues.map((issue) => issue.message).join("; "),
            { cause: parsed.error },
          );
        }
        return parsed.data;
      },
    );
    return changes;
  }
}

export const assembleFileChanges = (
  metadata: readonly GitRawMetadata[],
  patches: PatchInput,
  options?: FileChangeAssembleOptions,
  blobReader?: BlobReader,
): Promise<FileChange[]> =>
  new FileChangeAssembler(blobReader).assemble(metadata, patches, options);
