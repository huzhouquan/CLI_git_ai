import type { LineRange } from "../../domain/line-range.js";
import { serializeUntrustedJson } from "../../domain/untrusted-json.js";
import {
  type ContextBlock,
  type ReviewUnit,
  ReviewUnitSchema,
} from "../../domain/review-unit.js";
import {
  CharacterTokenCounter,
  type TokenCounterPort,
} from "../../ports/token-counter.js";

type DeepReadonly<T> = T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;

/** Accepts the frozen M2 builder output without importing its implementation. */
export type BudgetReviewUnit = DeepReadonly<ReviewUnit>;

export interface BudgetConfig {
  repoMaxTokens: number;
  /** Conservative per-file allowance: each file pays its own projected request overhead. */
  fileMaxTokens: number;
  maxUnitsPerFile: number;
  /** Maximum serialized single-unit payload, including its JSON wrapper. */
  maxTokensPerUnit: number;
  maxTokensPerRequest: number;
  systemInstructionTokens: number;
  reservedOutputTokens: number;
  safetyMargin: number;
  /** Reserve the full request allowance for each possible retry; default 0. */
  maxRetries?: number;
}

export interface ReviewBatchPayload {
  units: Array<
    Omit<ReviewUnit, "context" | "budget" | "estimatedByteLength"> & {
      contextRefs: number[];
      truncated: boolean;
      omittedContextKinds: ContextBlock["source"][];
    }
  >;
  contexts: ContextBlock[];
}

/**
 * Canonical model data envelope. Scheduling estimates are intentionally excluded.
 * Future adapters must send this exact data string or re-budget their serialization.
 * Identical blocks share storage only within the same owning file; references
 * retain each unit's complete context and provenance (path, side, range, source).
 */
export function serializeReviewBatch(units: readonly ReviewUnit[]): string {
  return serialize(units, true);
}

function serialize(units: readonly ReviewUnit[], deduplicate: boolean): string {
  const payload: ReviewBatchPayload = { units: [], contexts: [] };
  const indices = new Map<string, number>();
  for (const unit of units) {
    const refs: number[] = [];
    for (const block of unit.context) {
      const canonical: ContextBlock = {
        path: block.path,
        side: block.side,
        range:
          block.range === null
            ? null
            : {
                startLine: block.range.startLine,
                endLine: block.range.endLine,
              },
        content: block.content,
        source: block.source,
      };
      const key = JSON.stringify([unit.path, canonical]);
      let index = deduplicate ? indices.get(key) : undefined;
      if (index === undefined) {
        index = payload.contexts.length;
        payload.contexts.push(canonical);
        indices.set(key, index);
      }
      if (!refs.includes(index)) refs.push(index);
    }
    payload.units.push({
      id: unit.id,
      fileChangeId: unit.fileChangeId,
      path: unit.path,
      primarySide: unit.primarySide,
      scopeKind: unit.scopeKind,
      scopeName: unit.scopeName,
      range: unit.range,
      changedRanges: unit.changedRanges,
      fallbackReason: unit.fallbackReason,
      truncationReason: unit.truncationReason,
      contextRefs: refs,
      truncated: unit.budget?.truncated ?? false,
      omittedContextKinds: unit.budget?.omittedContextKinds ?? [],
    });
  }
  return serializeUntrustedJson(payload);
}

export interface TokenBudgetBatch {
  id: string;
  /** Independent, complete units; deduplication is represented in serializedRequest. */
  units: ReviewUnit[];
  serializedRequest: string;
  payloadTokens: number;
  /** System + serialized payload, excluding output and safety reserves. */
  inputTokens: number;
  /** Full per-attempt allowance: input + reserved output + safety. */
  totalTokens: number;
  /** Full allowance for the first attempt and all configured retries. */
  budgetedTokens: number;
}

export type BudgetLimit =
  | "unit"
  | "request"
  | "repo"
  | "file-tokens"
  | "file-units";

export interface UnitBudgetCoverage {
  unitId: string;
  path: string;
  primarySide: ReviewUnit["primarySide"];
  changedRanges: LineRange[];
  status: "scheduled" | "skipped";
  reason: "over-budget" | null;
  limit: BudgetLimit | null;
  truncated: boolean;
  omittedContextKinds: ContextBlock["source"][];
}

export interface TokenBudgetPlan {
  batches: TokenBudgetBatch[];
  effectiveCapacity: number;
  maxRetries: number;
  budgetedTokens: number;
  reservedRetryTokens: number;
  remainingRepoTokens: number;
  /** Planning coverage only: scheduled does not mean analyzed successfully. */
  coverage: {
    totalUnits: number;
    scheduledUnits: number;
    skippedUnits: number;
    truncatedUnits: number;
    totalFiles: number;
    scheduledFiles: number;
    complete: boolean;
    units: UnitBudgetCoverage[];
    files: Array<{
      path: string;
      scheduledUnitIds: string[];
      skippedUnitIds: string[];
      budgetedTokens: number;
    }>;
  };
  metrics: {
    batchCount: number;
    /** One request for each scheduled unit, after any truncation. */
    standaloneRequestCount: number;
    requestsSaved: number;
    payloadTokens: number;
    standalonePayloadTokens: number;
    /** Same batches serialized without context sharing minus their actual payloads. */
    contextTokensSaved: number;
    /** Payload tokens / (batch count * effectiveCapacity); zero for no batches. */
    utilization: number;
  };
}

interface MeasuredUnit {
  unit: ReviewUnit;
  estimatedTokens: number;
  payloadTokens: number;
  limit: "unit" | "request" | null;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function compareIdentity(a: ReviewUnit, b: ReviewUnit): number {
  return (
    compareText(a.path, b.path) ||
    compareText(a.primarySide, b.primarySide) ||
    (a.range?.startLine ?? 0) - (b.range?.startLine ?? 0) ||
    compareText(a.id, b.id)
  );
}

function safeCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a nonnegative safe integer`);
  }
  return value;
}

function sum(values: readonly number[]): number {
  return safeCount(
    values.reduce((total, value) => total + value, 0),
    "token sum",
  );
}

/** Union coverage without allocating an array per source line. */
function preservesAnchors(unit: ReviewUnit, context: ContextBlock[]): boolean {
  const ranges = context
    .flatMap((block) =>
      block.path === unit.path && block.side === unit.primarySide && block.range
        ? [block.range]
        : [],
    )
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return unit.changedRanges.every((changed) => {
    let next = changed.startLine;
    for (const range of ranges) {
      if (range.startLine > next) break;
      if (range.endLine >= changed.endLine) return true;
      next = Math.max(next, range.endLine + 1);
    }
    return false;
  });
}

function priority(unit: ReviewUnit): number {
  if (unit.budget) return unit.budget.priority;
  const weight = {
    function: 30,
    method: 30,
    class: 20,
    interface: 20,
    module: 10,
    file: 5,
    "fallback-window": 0,
  }[unit.scopeKind];
  return safeCount(
    weight +
      unit.changedRanges.reduce(
        (count, range) => count + range.endLine - range.startLine + 1,
        0,
      ),
    "unit priority",
  );
}

/**
 * Pure pre-dispatch planning; no model, networking, concurrency or retry execution.
 * The counter must be deterministic. Every candidate is recounted after sharing
 * context; estimates order units but never authorize a request's final size.
 */
export class TokenBudgetPlanner {
  private readonly config: Readonly<Required<BudgetConfig>>;
  private readonly fixedTokens: number;
  readonly effectiveCapacity: number;

  constructor(
    config: BudgetConfig,
    private readonly counter: TokenCounterPort = new CharacterTokenCounter(),
  ) {
    const resolved = { ...config, maxRetries: config.maxRetries ?? 0 };
    for (const [key, value] of Object.entries(resolved)) safeCount(value, key);
    // Also validate required keys at runtime, including callers outside TypeScript.
    for (const key of [
      "repoMaxTokens",
      "fileMaxTokens",
      "maxUnitsPerFile",
      "maxTokensPerUnit",
      "maxTokensPerRequest",
      "systemInstructionTokens",
      "reservedOutputTokens",
      "safetyMargin",
    ] as const)
      safeCount(resolved[key], key);
    this.fixedTokens = sum([
      resolved.systemInstructionTokens,
      resolved.reservedOutputTokens,
      resolved.safetyMargin,
    ]);
    if (resolved.maxTokensPerRequest <= this.fixedTokens) {
      throw new RangeError(
        "maxTokensPerRequest must exceed fixed request reserves",
      );
    }
    safeCount(resolved.maxRetries + 1, "attempt count");
    this.config = Object.freeze(resolved);
    this.effectiveCapacity = resolved.maxTokensPerRequest - this.fixedTokens;
  }

  private async count(text: string): Promise<number> {
    return safeCount(
      await this.counter.countTokens(text),
      "countTokens result",
    );
  }

  private allowance(payloadTokens: number): number {
    return safeCount(
      sum([payloadTokens, this.fixedTokens]) * (this.config.maxRetries + 1),
      "request allowance",
    );
  }

  private async measure(unit: ReviewUnit): Promise<MeasuredUnit> {
    const estimatedTokens = safeCount(
      await this.counter.countUnitTokens(unit),
      "countUnitTokens result",
    );
    if (unit.budget) unit.budget.estimatedTokens = estimatedTokens;
    const payloadTokens = await this.count(serializeReviewBatch([unit]));
    return {
      unit,
      estimatedTokens,
      payloadTokens,
      limit:
        payloadTokens > this.config.maxTokensPerUnit
          ? "unit"
          : payloadTokens > this.effectiveCapacity
            ? "request"
            : null,
    };
  }

  private async prepare(unit: ReviewUnit): Promise<MeasuredUnit> {
    unit.budget = {
      priority: priority(unit),
      estimatedTokens: 0,
      truncated: unit.budget?.truncated ?? false,
      omittedContextKinds: [
        ...new Set(unit.budget?.omittedContextKinds ?? []),
      ].sort(compareText),
    };
    let measured = await this.measure(unit);
    if (!measured.limit) return measured;
    // Drop whole context layers only. Patch evidence on BOTH sides is never removed.
    // Scope/fallback may go only if remaining blocks still cover all change anchors.
    for (const source of [
      "adjacent",
      "declaration",
      "imports",
      "scope",
      "fallback",
    ] as const) {
      const context = unit.context.filter((block) => block.source !== source);
      if (
        context.length === unit.context.length ||
        context.length === 0 ||
        !preservesAnchors(unit, context)
      )
        continue;
      unit.context = context;
      unit.estimatedByteLength = sum(
        context.map(
          (block) => new TextEncoder().encode(block.content).byteLength,
        ),
      );
      unit.budget.truncated = true;
      unit.budget.omittedContextKinds = [
        ...new Set([...unit.budget.omittedContextKinds, source]),
      ].sort(compareText);
      unit.truncationReason = unit.truncationReason
        ? `${unit.truncationReason}; token-budget omitted ${source}`
        : `token-budget omitted ${source}`;
      measured = await this.measure(unit);
      if (!measured.limit) return measured;
    }
    return measured;
  }

  async plan(input: readonly BudgetReviewUnit[]): Promise<TokenBudgetPlan> {
    // Schema validation both clones frozen inputs and canonicalizes metadata keys.
    const units = input.map((unit) => ReviewUnitSchema.parse(unit));
    const ids = new Set<string>();
    for (const unit of units) {
      if (ids.has(unit.id))
        throw new Error(`Duplicate ReviewUnit id: ${unit.id}`);
      ids.add(unit.id);
    }
    const prepared: MeasuredUnit[] = [];
    for (const unit of units.sort(compareIdentity))
      prepared.push(await this.prepare(unit));
    prepared.sort(
      (a, b) =>
        (b.unit.budget?.priority ?? 0) - (a.unit.budget?.priority ?? 0) ||
        b.estimatedTokens - a.estimatedTokens ||
        compareIdentity(a.unit, b.unit),
    );

    const batches: TokenBudgetBatch[] = [];
    const entries: UnitBudgetCoverage[] = [];
    const fileCosts = new Map<string, number>();
    const fileCounts = new Map<string, number>();
    const batchFileCosts: Map<string, number>[] = [];
    let repoCost = 0;
    let standalonePayloadTokens = 0;

    for (const item of prepared) {
      const { unit } = item;
      let limit: BudgetLimit | null = item.limit;
      const fileCount = fileCounts.get(unit.path) ?? 0;
      if (!limit && fileCount >= this.config.maxUnitsPerFile)
        limit = "file-units";
      let best:
        | {
            index: number;
            batch: TokenBudgetBatch;
            fileCost: number;
            repoCost: number;
            projectedFileCost: number;
          }
        | undefined;
      if (!limit) {
        // Existing bins first. New bin is a fallback, never a competing best fit.
        for (let index = 0; index <= batches.length; index++) {
          if (index === batches.length && best) break;
          const previous = batches[index];
          const candidateUnits = [...(previous?.units ?? []), unit];
          const serializedRequest = serializeReviewBatch(candidateUnits);
          const payloadTokens = await this.count(serializedRequest);
          if (payloadTokens > this.effectiveCapacity) continue;
          const projectedFileCost = this.allowance(
            await this.count(
              serializeReviewBatch(
                candidateUnits.filter(
                  (candidate) => candidate.path === unit.path,
                ),
              ),
            ),
          );
          const fileCost = safeCount(
            (fileCosts.get(unit.path) ?? 0) -
              (batchFileCosts[index]?.get(unit.path) ?? 0) +
              projectedFileCost,
            "file allowance",
          );
          if (fileCost > this.config.fileMaxTokens) {
            limit = "file-tokens";
            continue;
          }
          const budgetedTokens = this.allowance(payloadTokens);
          const nextRepoCost = safeCount(
            repoCost - (previous?.budgetedTokens ?? 0) + budgetedTokens,
            "repository allowance",
          );
          if (nextRepoCost > this.config.repoMaxTokens) {
            limit = "repo";
            continue;
          }
          if (!best || payloadTokens > best.batch.payloadTokens) {
            best = {
              index,
              fileCost,
              repoCost: nextRepoCost,
              projectedFileCost,
              batch: {
                id:
                  previous?.id ?? `batch-${String(index + 1).padStart(4, "0")}`,
                units: candidateUnits,
                serializedRequest,
                payloadTokens,
                inputTokens: sum([
                  payloadTokens,
                  this.config.systemInstructionTokens,
                ]),
                totalTokens: sum([payloadTokens, this.fixedTokens]),
                budgetedTokens,
              },
            };
          }
        }
        if (best) {
          limit = null;
          batches[best.index] = best.batch;
          batchFileCosts[best.index] ??= new Map();
          batchFileCosts[best.index].set(unit.path, best.projectedFileCost);
          fileCosts.set(unit.path, best.fileCost);
          fileCounts.set(unit.path, fileCount + 1);
          repoCost = best.repoCost;
          standalonePayloadTokens = sum([
            standalonePayloadTokens,
            item.payloadTokens,
          ]);
        } else limit ??= "request";
      }
      entries.push({
        unitId: unit.id,
        path: unit.path,
        primarySide: unit.primarySide,
        changedRanges: unit.changedRanges,
        status: limit ? "skipped" : "scheduled",
        reason: limit ? "over-budget" : null,
        limit,
        truncated: unit.budget?.truncated ?? false,
        omittedContextKinds: unit.budget?.omittedContextKinds ?? [],
      });
    }

    const payloadTokens = sum(batches.map((batch) => batch.payloadTokens));
    let unsharedTokens = 0;
    for (const batch of batches)
      unsharedTokens = sum([
        unsharedTokens,
        await this.count(serialize(batch.units, false)),
      ]);
    const scheduledUnits = entries.filter(
      (entry) => entry.status === "scheduled",
    ).length;
    const truncatedUnits = entries.filter((entry) => entry.truncated).length;
    const files = [...new Set(units.map((unit) => unit.path))]
      .sort(compareText)
      .map((path) => ({
        path,
        scheduledUnitIds: entries
          .filter(
            (entry) => entry.path === path && entry.status === "scheduled",
          )
          .map((entry) => entry.unitId),
        skippedUnitIds: entries
          .filter((entry) => entry.path === path && entry.status === "skipped")
          .map((entry) => entry.unitId),
        budgetedTokens: fileCosts.get(path) ?? 0,
      }));
    return {
      batches,
      effectiveCapacity: this.effectiveCapacity,
      maxRetries: this.config.maxRetries,
      budgetedTokens: repoCost,
      reservedRetryTokens:
        repoCost - sum(batches.map((batch) => batch.totalTokens)),
      remainingRepoTokens: this.config.repoMaxTokens - repoCost,
      coverage: {
        totalUnits: units.length,
        scheduledUnits,
        skippedUnits: units.length - scheduledUnits,
        truncatedUnits,
        totalFiles: files.length,
        scheduledFiles: files.filter((file) => file.scheduledUnitIds.length > 0)
          .length,
        complete: scheduledUnits === units.length && truncatedUnits === 0,
        units: entries,
        files,
      },
      metrics: {
        batchCount: batches.length,
        standaloneRequestCount: scheduledUnits,
        requestsSaved: scheduledUnits - batches.length,
        payloadTokens,
        standalonePayloadTokens,
        contextTokensSaved: unsharedTokens - payloadTokens,
        utilization:
          batches.length === 0
            ? 0
            : payloadTokens / (batches.length * this.effectiveCapacity),
      },
    };
  }
}
