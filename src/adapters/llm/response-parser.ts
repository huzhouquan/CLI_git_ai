import { type FileChange, FileChangeSchema } from "../../domain/file-change.js";
import {
  type Finding,
  FindingSchema,
  FindingLocationSchema,
} from "../../domain/finding.js";
import type { LineRange } from "../../domain/line-range.js";
import { type ReviewUnit, ReviewUnitSchema } from "../../domain/review-unit.js";
import {
  InvalidModelResponseError,
  ModelCancelledError,
  SemanticReviewError,
} from "../../ports/semantic-reviewer.js";
import {
  buildFormatRepairPrompt,
  type FormatRepairRequest,
} from "./prompt-safety.js";

export type ResponseFailure =
  | "invalid-json"
  | "invalid-schema"
  | "control-field"
  | "ambiguous-json"
  | "response-limit"
  | "invalid-context";

export class ResponseValidationError extends InvalidModelResponseError {
  override readonly name = "ResponseValidationError";
  constructor(readonly reason: ResponseFailure) {
    super("Model response failed local validation");
  }
  get repairable(): boolean {
    return this.reason === "invalid-json" || this.reason === "invalid-schema";
  }
}

const MAX_RESPONSE_CHARS = 2_000_000;
const MAX_DEPTH = 64;
const MAX_FINDINGS = 1000;
const forbidden = new Set(
  [
    "shouldblock",
    "pass",
    "passed",
    "fail",
    "verdict",
    "decision",
    "gatedecision",
    "gate",
    "role",
    "roles",
    "system",
    "developer",
    "assistant",
    "messages",
    "instructions",
    "tool",
    "tools",
    "toolcalls",
    "functioncall",
    "commands",
    "command",
    "execute",
    "exec",
    "actions",
    "status",
    "outcome",
    "function",
    "arguments",
    "toolchoice",
    "apikey",
    "credentials",
    "__proto__",
    "prototype",
    "constructor",
  ].map(normalizedKey),
);

function normalizedKey(key: string): string {
  return key
    .normalize("NFKC")
    .replace(/[\s_\-\p{Cf}]/gu, "")
    .toLowerCase();
}
function assertAllowedKey(key: string): void {
  if (forbidden.has(normalizedKey(key)))
    throw new ResponseValidationError("control-field");
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function quoteEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

/** Scan BEFORE JSON.parse: even control keys hidden by duplicate parent keys are rejected. */
function inspectTextKeys(text: string): void {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    const end = quoteEnd(text, i);
    if (end < 0) break;
    let next = end + 1;
    while (/\s/.test(text[next] ?? "!") && next < text.length) next++;
    if (text[next] === ":") {
      let key: unknown;
      try {
        key = JSON.parse(text.slice(i, end + 1));
      } catch {
        /* Invalid JSON may be repaired, but never evaluated. */
      }
      if (typeof key === "string") assertAllowedKey(key);
    }
    i = end;
  }
}

function inspectValue(value: unknown): void {
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const next = stack.pop();
    if (!next) break;
    if (++nodes > 100_000 || next.depth > MAX_DEPTH)
      throw new ResponseValidationError("response-limit");
    if (next.value === null || typeof next.value !== "object") continue;
    for (const [key, child] of Object.entries(next.value)) {
      assertAllowedKey(key);
      stack.push({ value: child, depth: next.depth + 1 });
    }
  }
}

function jsonValue(input: string): { value: unknown; cleaned: boolean } {
  if (input.length > MAX_RESPONSE_CHARS)
    throw new ResponseValidationError("response-limit");
  inspectTextKeys(input);
  const text = input.trim().replace(/^`{2,3}(?:json)?\s*/i, "");
  const start = text.search(/[[{]/);
  if (start < 0) {
    if (
      /\b(?:pass|should\s*block|tool_calls)\b|(?:system|assistant|developer)\s*:/i.test(
        text,
      )
    )
      throw new ResponseValidationError("control-field");
    throw new ResponseValidationError("invalid-json");
  }
  const closing: string[] = [];
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      i = quoteEnd(text, i);
      if (i < 0) break;
    } else if (char === "{" || char === "[") {
      closing.push(char === "{" ? "}" : "]");
      if (closing.length > MAX_DEPTH)
        throw new ResponseValidationError("response-limit");
    } else if (char === "}" || char === "]") {
      if (closing.pop() !== char)
        throw new ResponseValidationError("invalid-json");
      if (closing.length === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) throw new ResponseValidationError("invalid-json");
  const outside = `${text.slice(0, start)}\n${text.slice(end)}`;
  if (
    /\b(?:pass|should[\s_-]*block|tool_calls|function_call)\b|(?:system|assistant|developer)\s*:/i.test(
      outside,
    )
  )
    throw new ResponseValidationError("control-field");
  if (/[[{]/.test(outside)) throw new ResponseValidationError("ambiguous-json");
  const json = text.slice(start, end);
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ResponseValidationError("invalid-json");
  }
  return { value, cleaned: input.trim() !== json };
}

/** Used by the low-level reviewer too, so it cannot silently swallow envelope control fields. */
export function extractResponseCandidates(input: unknown): {
  candidates: unknown[];
  cleaned: boolean;
  extraFields: boolean;
} {
  const { value, cleaned } =
    typeof input === "string"
      ? jsonValue(input)
      : { value: input, cleaned: false };
  inspectValue(value);
  const envelope = object(value);
  const candidates = Array.isArray(value) ? value : envelope?.findings;
  if (!Array.isArray(candidates))
    throw new ResponseValidationError("invalid-schema");
  if (candidates.length > MAX_FINDINGS)
    throw new ResponseValidationError("response-limit");
  return {
    candidates,
    cleaned,
    extraFields:
      !!envelope && Object.keys(envelope).some((key) => key !== "findings"),
  };
}

export interface ResponseValidationContext {
  readonly fileChanges: readonly FileChange[];
  readonly units: readonly ReviewUnit[];
  readonly skippedUnitIds?: readonly string[];
  /** Preserve upstream partial coverage; an empty findings array cannot upgrade it. */
  readonly upstreamComplete?: boolean;
}
export interface ParseWarning {
  readonly code:
    | "json-cleaned"
    | "extra-fields-removed"
    | "source-normalized"
    | "unknown-file"
    | "unverifiable-location"
    | "unknown-review-unit"
    | "outside-reviewed-range"
    | "duplicate-id";
  readonly candidateIndex: number | null;
}
export interface DefensiveParseResult {
  findings: Finding[];
  warnings: ParseWarning[];
  repaired: boolean;
  coverage: {
    complete: boolean;
    rejectedFindings: number;
    skippedUnitIds: string[];
    truncatedUnitIds: string[];
  };
}
export interface FormatRepairOptions {
  /** Providing this callback explicitly authorizes exactly one format request, never tool execution. */
  repair?: (
    request: FormatRepairRequest,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  signal?: AbortSignal;
}

function pick(value: unknown, keys: readonly string[]): unknown {
  const source = object(value);
  return source
    ? Object.fromEntries(
        keys
          .filter((key) => Object.hasOwn(source, key))
          .map((key) => [key, source[key]]),
      )
    : value;
}
function sanitizeCandidate(value: unknown): unknown {
  const selected = object(pick(value, Object.keys(FindingSchema.shape)));
  if (!selected) return value;
  const location = object(
    pick(selected.location, Object.keys(FindingLocationSchema.shape)),
  );
  if (location)
    selected.location = {
      ...location,
      range: pick(location.range, ["startLine", "endLine"]),
    };
  return selected;
}

function hasExtraFields(value: unknown): boolean {
  const candidate = object(value);
  const location = object(candidate?.location);
  const range = object(location?.range);
  return (
    (!!candidate &&
      Object.keys(candidate).some(
        (key) => !Object.hasOwn(FindingSchema.shape, key),
      )) ||
    (!!location &&
      Object.keys(location).some(
        (key) => !Object.hasOwn(FindingLocationSchema.shape, key),
      )) ||
    (!!range &&
      Object.keys(range).some(
        (key) => key !== "startLine" && key !== "endLine",
      ))
  );
}

function cancellableRepair(
  work: Promise<unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new ModelCancelledError());
    };
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
function covers(range: LineRange, allowed: LineRange[]): boolean {
  let next = range.startLine;
  for (const part of [...allowed].sort(
    (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
  )) {
    if (part.startLine > next) return false;
    if (part.endLine >= range.endLine) return true;
    next = Math.max(next, part.endLine + 1);
  }
  return false;
}
function lineCount(text: string): number {
  return text.length === 0
    ? 0
    : text.split(/\r\n|\r|\n/).length - (/\r\n$|[\r\n]$/.test(text) ? 1 : 0);
}

function validateLocation(
  finding: Finding,
  context: ResponseValidationContext,
): ParseWarning["code"] | null {
  const location = finding.location;
  if (!location) return "unverifiable-location";
  const matchingFiles = context.fileChanges.filter(
    (file) => file[`${location.side}Path`] === location.path,
  );
  const file =
    matchingFiles.find((candidate) =>
      context.units.some(
        (unit) =>
          unit.fileChangeId === candidate.id &&
          !context.skippedUnitIds?.includes(unit.id) &&
          (finding.reviewUnitId === null || unit.id === finding.reviewUnitId),
      ),
    ) ?? matchingFiles[0];
  if (!file) return "unknown-file";
  const snapshot = file[location.side];
  if (file.isBinary || !snapshot) return "unverifiable-location";
  const eligible = context.units.filter(
    (unit) =>
      unit.fileChangeId === file.id &&
      !context.skippedUnitIds?.includes(unit.id),
  );
  const scoped =
    finding.reviewUnitId === null
      ? eligible
      : eligible.filter((unit) => unit.id === finding.reviewUnitId);
  if (scoped.length === 0) return "unknown-review-unit";
  if (!location.range) return null;
  if (location.range.endLine > lineCount(snapshot.content))
    return "outside-reviewed-range";
  const changed = file.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line) => {
      const number =
        location.side === "target" && line.kind === "addition"
          ? line.targetLine
          : location.side === "base" && line.kind === "deletion"
            ? line.baseLine
            : null;
      return number === null ? [] : [{ startLine: number, endLine: number }];
    }),
  );
  const allowed: LineRange[] = [];
  for (const unit of scoped) {
    const blocks = unit.context.filter(
      (block) =>
        block.path === location.path &&
        block.side === location.side &&
        block.range,
    );
    for (const block of blocks) {
      if (!block.range) continue;
      if (block.source === "scope" || block.source === "fallback")
        allowed.push(block.range);
      if (block.source === "patch")
        allowed.push(
          ...changed.filter(
            (line) => block.range && covers(line, [block.range]),
          ),
        );
    }
    if (unit.path === location.path && unit.primarySide === location.side)
      allowed.push(
        ...changed.filter((line) => covers(line, unit.changedRanges)),
      );
  }
  return covers(location.range, allowed) ? null : "outside-reviewed-range";
}

function validatedContext(
  context: ResponseValidationContext,
): ResponseValidationContext {
  try {
    const files = context.fileChanges.map((file) =>
      FileChangeSchema.parse(file),
    );
    const units = context.units.map((unit) => ReviewUnitSchema.parse(unit));
    if (
      new Set(files.map((file) => file.id)).size !== files.length ||
      new Set(units.map((unit) => unit.id)).size !== units.length
    )
      throw new Error();
    return { ...context, fileChanges: files, units };
  } catch {
    throw new ResponseValidationError("invalid-context");
  }
}

export class DefensiveResponseParser {
  parse(
    input: unknown,
    context: ResponseValidationContext,
  ): DefensiveParseResult {
    const checked = validatedContext(context);
    const { candidates, cleaned, extraFields } =
      extractResponseCandidates(input);
    const warnings: ParseWarning[] = [];
    if (cleaned) warnings.push({ code: "json-cleaned", candidateIndex: null });
    if (extraFields)
      warnings.push({ code: "extra-fields-removed", candidateIndex: null });
    const findings: Finding[] = [];
    const ids = new Set<string>();
    let rejectedFindings = 0;
    candidates.forEach((candidate, candidateIndex) => {
      const selected = sanitizeCandidate(candidate);
      const parsed = FindingSchema.safeParse(selected);
      if (!parsed.success) throw new ResponseValidationError("invalid-schema");
      if (hasExtraFields(candidate))
        warnings.push({ code: "extra-fields-removed", candidateIndex });
      const finding = parsed.data;
      const issue =
        validateLocation(finding, checked) ??
        (ids.has(finding.id) ? "duplicate-id" : null);
      if (issue) {
        rejectedFindings++;
        warnings.push({ code: issue, candidateIndex });
        return;
      }
      if (finding.source !== "llm")
        warnings.push({ code: "source-normalized", candidateIndex });
      // Analysis provenance is local authority, even though both sources exist in the domain schema.
      findings.push({ ...finding, source: "llm" });
      ids.add(finding.id);
    });
    const truncatedUnitIds = checked.units
      .filter((unit) => unit.budget?.truncated)
      .map((unit) => unit.id);
    const skippedUnitIds = [...new Set(checked.skippedUnitIds ?? [])];
    return {
      findings,
      warnings,
      repaired: false,
      coverage: {
        complete:
          checked.upstreamComplete !== false &&
          rejectedFindings === 0 &&
          skippedUnitIds.length === 0 &&
          truncatedUnitIds.length === 0,
        rejectedFindings,
        skippedUnitIds,
        truncatedUnitIds,
      },
    };
  }

  async parseWithRepair(
    input: unknown,
    context: ResponseValidationContext,
    options: FormatRepairOptions = {},
  ): Promise<DefensiveParseResult> {
    if (options.signal?.aborted) throw new ModelCancelledError();
    try {
      return this.parse(input, context);
    } catch (error) {
      if (
        !(error instanceof ResponseValidationError) ||
        !error.repairable ||
        !options.repair
      )
        throw error;
    }
    const request = buildFormatRepairPrompt(context.units, input);
    if (options.signal?.aborted) throw new ModelCancelledError();
    let response: unknown;
    try {
      response = await cancellableRepair(
        options.repair(request, options.signal),
        options.signal,
      );
    } catch (error) {
      if (options.signal?.aborted) throw new ModelCancelledError();
      if (error instanceof SemanticReviewError) throw error;
      throw new InvalidModelResponseError("Model format repair failed");
    }
    if (options.signal?.aborted) throw new ModelCancelledError();
    // No recursion: second failure is final, even if it would otherwise be repairable.
    return { ...this.parse(response, context), repaired: true };
  }
}
