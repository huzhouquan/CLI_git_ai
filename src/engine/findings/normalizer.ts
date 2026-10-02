import { createHash } from "node:crypto";
import { z } from "zod";
import { type Finding, FindingSchema } from "../../domain/finding.js";
import { LineRangeSchema } from "../../domain/line-range.js";
import { RepositoryPathSchema } from "../../domain/repository-path.js";
import type { ReviewUnit } from "../../domain/review-unit.js";

/** Builder-derived anchors only; deeply frozen ReviewUnits are accepted. */
export interface FindingNormalizationContext {
  units: readonly {
    readonly id: ReviewUnit["id"];
    readonly path: ReviewUnit["path"];
    readonly primarySide: ReviewUnit["primarySide"];
    readonly changedRanges: readonly Readonly<{
      startLine: number;
      endLine: number;
    }>[];
  }[];
  /** Backslashes are converted only with explicit Windows provenance. */
  pathFormat?: "posix" | "windows";
}

export class FindingNormalizationError extends Error {
  override readonly name = "FindingNormalizationError";
  constructor(
    readonly code:
      | "invalid-finding"
      | "invalid-context"
      | "unknown-anchor"
      | "outside-changed-lines",
  ) {
    // Deliberately omit input and Zod details: evidence may contain credentials.
    super(`Finding normalization failed: ${code}`);
  }
}

export const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
export const normalizeText = (text: string): string =>
  text.replace(/\s+/gu, " ").trim();
const text = z.string().transform(normalizeText).pipe(z.string().min(1));
const nullableText = z.preprocess(
  (value) =>
    value === undefined || (typeof value === "string" && !value.trim())
      ? null
      : value,
  text.nullable(),
);
const enumValue = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
    schema,
  );
const numberValue = z.preprocess(
  (value) =>
    typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())
      ? Number(value.trim())
      : value,
  z.number().finite(),
);
const line = numberValue.pipe(
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
);
const range = z
  .strictObject({ startLine: line, endLine: line.optional() })
  .transform((value) => ({
    ...value,
    endLine: value.endLine ?? value.startLine,
  }))
  .pipe(LineRangeSchema);

function canonicalPath(value: string, format: "posix" | "windows"): string {
  const path = format === "windows" ? value.replaceAll("\\", "/") : value;
  // Reject absolutes and traversal BEFORE removing harmless dot segments.
  if (
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    path.split("/").includes("..")
  )
    throw new FindingNormalizationError("invalid-finding");
  return RepositoryPathSchema.parse(
    path
      .split("/")
      .filter((part) => part !== "." && part !== "")
      .join("/"),
  );
}

function inputSchema(format: "posix" | "windows") {
  return FindingSchema.extend({
    id: z.string().optional(),
    fingerprint: z.string().optional(),
    source: enumValue(FindingSchema.shape.source),
    ruleId: text,
    category: enumValue(FindingSchema.shape.category),
    severity: enumValue(FindingSchema.shape.severity),
    confidence: numberValue.pipe(FindingSchema.shape.confidence),
    title: text,
    message: text,
    evidence: z.array(text),
    remediation: nullableText,
    reviewUnitId: nullableText,
    tags: z.array(text).default([]),
    location: z
      .strictObject({
        path: z.string().transform((value) => canonicalPath(value, format)),
        side: enumValue(FindingSchema.shape.location.unwrap().shape.side),
        range: range.nullable().default(null),
      })
      .nullable()
      .default(null),
  });
}

type Identity = Pick<Finding, "ruleId" | "location" | "title" | "evidence">;

/** v1 identity excludes analyzer, random IDs, severity, confidence and provenance. */
export function generateFindingFingerprint(finding: Identity): string {
  const location = finding.location;
  const identity = [
    "finding:v1",
    normalizeText(finding.ruleId),
    location?.path ?? null,
    location?.side ?? null,
    location?.range?.startLine ?? null,
    location?.range?.endLine ?? null,
    normalizeText(finding.title),
    [...new Set(finding.evidence.map(normalizeText))].sort(compareText),
  ];
  return createHash("sha256")
    .update(JSON.stringify(identity), "utf8")
    .digest("hex");
}

/** @internal Field normalization only; deduplication consumes previously anchored Findings. */
export function canonicalizeFinding(
  input: unknown,
  pathFormat: "posix" | "windows" = "posix",
): Finding {
  try {
    const parsed = inputSchema(pathFormat).parse(input);
    const canonical = {
      ...parsed,
      evidence: [...new Set(parsed.evidence)].sort(compareText),
      tags: [...new Set(parsed.tags)].sort(compareText),
    };
    const fingerprint = generateFindingFingerprint(canonical);
    return FindingSchema.parse({
      ...canonical,
      id: `finding:${fingerprint}`,
      fingerprint,
    });
  } catch {
    throw new FindingNormalizationError("invalid-finding");
  }
}

const anchorsSchema = z.array(
  z.object({
    id: z.string().min(1),
    path: RepositoryPathSchema,
    primarySide: z.enum(["base", "target"]),
    changedRanges: z.array(LineRangeSchema),
  }),
);

/** Invalid anchors are rejected, never silently moved, clamped, or dropped. */
export function normalizeFinding(
  input: unknown,
  context: FindingNormalizationContext = { units: [] },
): Finding {
  const finding = canonicalizeFinding(input, context.pathFormat);
  const parsed = anchorsSchema.safeParse(context.units);
  if (
    !parsed.success ||
    new Set(parsed.data.map((unit) => unit.id)).size !== parsed.data.length
  )
    throw new FindingNormalizationError("invalid-context");
  const units = parsed.data.filter(
    (unit) => finding.reviewUnitId === null || unit.id === finding.reviewUnitId,
  );
  if (finding.reviewUnitId !== null && !units.length)
    throw new FindingNormalizationError("unknown-anchor");
  const location = finding.location;
  if (!location) return finding;
  const eligible = units.filter(
    (unit) => unit.path === location.path && unit.primarySide === location.side,
  );
  if (!eligible.length) throw new FindingNormalizationError("unknown-anchor");
  if (!location.range) return finding;
  // The entire reported interval must be changed; a wide range cannot hide history.
  const ranges = eligible
    .flatMap((unit) => unit.changedRanges)
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  let next = location.range.startLine;
  for (const part of ranges) {
    if (part.startLine > next) break;
    if (part.endLine >= next) next = part.endLine + 1;
    if (next > location.range.endLine) return finding;
  }
  throw new FindingNormalizationError("outside-changed-lines");
}
