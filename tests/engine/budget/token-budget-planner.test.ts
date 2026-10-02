import { describe, expect, it, vi } from "vitest";
import { FileChangeSchema } from "../../../src/domain/file-change.js";
import {
  type ContextBlock,
  type ReviewUnit,
  ReviewUnitSchema,
} from "../../../src/domain/review-unit.js";
import {
  type BudgetConfig,
  type ReviewBatchPayload,
  serializeReviewBatch,
  type TokenBudgetPlan,
  TokenBudgetPlanner,
} from "../../../src/engine/budget/token-budget-planner.js";
import { ReviewUnitBuilder } from "../../../src/engine/context/review-unit-builder.js";
import {
  CharacterTokenCounter,
  type TokenCounterPort,
} from "../../../src/ports/token-counter.js";

const defaults: BudgetConfig = {
  repoMaxTokens: 10_000,
  fileMaxTokens: 10_000,
  maxUnitsPerFile: 100,
  maxTokensPerUnit: 1000,
  maxTokensPerRequest: 100,
  systemInstructionTokens: 0,
  reservedOutputTokens: 0,
  safetyMargin: 0,
};

/** Deterministic artificial tokenizer: count source characters plus explicit wrapper cost. */
function counter(wrapper = 0, unitWrapper = 0): TokenCounterPort {
  return {
    countTokens(text) {
      const payload: ReviewBatchPayload = JSON.parse(text);
      return (
        wrapper +
        unitWrapper * payload.units.length +
        payload.contexts.reduce((n, block) => n + block.content.length, 0)
      );
    },
    countUnitTokens(unit) {
      return unit.context.reduce((n, block) => n + block.content.length, 0);
    },
  };
}

function unitBudget(priority = 1): NonNullable<ReviewUnit["budget"]> {
  return {
    priority,
    estimatedTokens: 9999,
    truncated: false,
    omittedContextKinds: [],
  };
}

function unit(
  id: string,
  tokens: number,
  overrides: Partial<ReviewUnit> = {},
): ReviewUnit {
  const path = overrides.path ?? `src/${id}.ts`;
  const side = overrides.primarySide ?? "target";
  const range = overrides.range ?? { startLine: 1, endLine: 1 };
  return {
    id,
    fileChangeId: `change:${path}`,
    path,
    primarySide: side,
    scopeKind: "function",
    scopeName: id,
    range,
    changedRanges: [range],
    context: [
      { path, side, range, content: "x".repeat(tokens), source: "patch" },
    ],
    estimatedByteLength: tokens,
    fallbackReason: null,
    truncationReason: null,
    budget: unitBudget(),
    ...overrides,
  };
}

function plan(
  units: ReviewUnit[],
  config: Partial<BudgetConfig> = {},
  tokens = counter(),
) {
  return new TokenBudgetPlanner({ ...defaults, ...config }, tokens).plan(units);
}

function assignment(result: TokenBudgetPlan): string[][] {
  return result.batches.map((batch) => batch.units.map((item) => item.id));
}

async function invariants(
  result: TokenBudgetPlan,
  input: ReviewUnit[],
  config = defaults,
  tokens = counter(),
) {
  const scheduled = result.batches.flatMap((batch) =>
    batch.units.map((item) => item.id),
  );
  const skipped = result.coverage.units
    .filter((entry) => entry.status === "skipped")
    .map((entry) => entry.unitId);
  expect([...scheduled, ...skipped].sort()).toEqual(
    input.map((item) => item.id).sort(),
  );
  expect(new Set([...scheduled, ...skipped]).size).toBe(input.length);
  expect(result.coverage.scheduledUnits).toBe(scheduled.length);
  expect(result.coverage.skippedUnits).toBe(skipped.length);
  expect(result.budgetedTokens).toBeLessThanOrEqual(config.repoMaxTokens);
  expect(result.budgetedTokens + result.remainingRepoTokens).toBe(
    config.repoMaxTokens,
  );
  expect(result.batches.reduce((n, batch) => n + batch.budgetedTokens, 0)).toBe(
    result.budgetedTokens,
  );
  for (const batch of result.batches) {
    expect(batch.totalTokens).toBeLessThanOrEqual(config.maxTokensPerRequest);
    expect(batch.serializedRequest).toBe(serializeReviewBatch(batch.units));
    expect(batch.payloadTokens).toBe(
      await tokens.countTokens(batch.serializedRequest),
    );
    expect(batch.totalTokens).toBe(
      batch.payloadTokens +
        config.systemInstructionTokens +
        config.reservedOutputTokens +
        config.safetyMargin,
    );
    const payload: ReviewBatchPayload = JSON.parse(batch.serializedRequest);
    batch.units.forEach((item, index) => {
      expect(ReviewUnitSchema.parse(item)).toEqual(item);
      expect(
        payload.units[index].contextRefs.map((ref) => payload.contexts[ref]),
      ).toEqual(item.context);
    });
  }
  for (const file of result.coverage.files) {
    expect(file.scheduledUnitIds.length).toBeLessThanOrEqual(
      config.maxUnitsPerFile,
    );
    expect(file.budgetedTokens).toBeLessThanOrEqual(config.fileMaxTokens);
  }
}

describe("deterministic best-fit decreasing", () => {
  it("packs [60,60,40,40] into two full bins, halving requests", async () => {
    const input = [unit("a", 60), unit("b", 60), unit("c", 40), unit("d", 40)];
    const result = await plan(input);
    expect(assignment(result)).toEqual([
      ["a", "c"],
      ["b", "d"],
    ]);
    expect(result.batches.map((batch) => batch.totalTokens)).toEqual([
      100, 100,
    ]);
    expect(result.metrics).toMatchObject({
      batchCount: 2,
      standaloneRequestCount: 4,
      requestsSaved: 2,
      utilization: 1,
    });
    expect(result.coverage.complete).toBe(true);
    await invariants(result, input);
  });

  it("uses best fit rather than first fit", async () => {
    const result = await plan([
      unit("a", 60),
      unit("b", 50),
      unit("c", 45),
      unit("d", 30),
      unit("e", 5),
    ]);
    expect(assignment(result)).toEqual([
      ["a", "d"],
      ["b", "c", "e"],
    ]);
    expect(result.batches.map((batch) => batch.totalTokens)).toEqual([90, 100]);
  });

  it.each([
    [40, 1],
    [41, 2],
  ])("combines 60+%i into %i batches", async (second, expected) => {
    const result = await plan([unit("a", 60), unit("b", second)]);
    expect(result.batches).toHaveLength(expected);
  });

  it("counts serialization wrapper and system/output/safety overhead before admission", async () => {
    const config = {
      ...defaults,
      systemInstructionTokens: 10,
      reservedOutputTokens: 20,
      safetyMargin: 5,
    };
    const tokens = counter(5);
    const input = [unit("a", 30), unit("b", 30)];
    const full = await new TokenBudgetPlanner(config, tokens).plan(input);
    expect(full.effectiveCapacity).toBe(65);
    expect(full.batches[0]).toMatchObject({
      payloadTokens: 65,
      inputTokens: 75,
      totalTokens: 100,
    });
    await invariants(full, input, config, tokens);
    const split = await new TokenBudgetPlanner(config, tokens).plan([
      unit("a", 31),
      unit("b", 30),
    ]);
    expect(split.batches).toHaveLength(2);
  });

  it("recounts final payload even when unit estimates severely undercount", async () => {
    const tokens = counter(5, 10);
    tokens.countUnitTokens = () => 1;
    const result = await plan([unit("a", 45), unit("b", 45)], {}, tokens);
    expect(result.batches.map((batch) => batch.payloadTokens)).toEqual([
      60, 60,
    ]);
  });

  it("uses risk priority before size, then path, side, line and id", async () => {
    const high = unit("high", 1);
    high.budget = unitBudget(2);
    const input = [
      unit("z", 10, { path: "b.ts" }),
      unit("target", 10, { path: "a.ts" }),
      unit("line2", 10, {
        path: "a.ts",
        primarySide: "base",
        range: { startLine: 2, endLine: 2 },
      }),
      unit("b", 10, { path: "a.ts", primarySide: "base" }),
      unit("a", 10, { path: "a.ts", primarySide: "base" }),
      high,
    ];
    const result = await plan(input);
    expect(assignment(result)).toEqual([
      ["high", "a", "b", "line2", "target", "z"],
    ]);
  });

  it("returns identical plans for all permutations of the benchmark input", async () => {
    const input = [unit("a", 60), unit("b", 60), unit("c", 40), unit("d", 40)];
    function permutations(items: ReviewUnit[]): ReviewUnit[][] {
      if (items.length === 0) return [[]];
      return items.flatMap((item, index) =>
        permutations(items.filter((_, i) => i !== index)).map((rest) => [
          item,
          ...rest,
        ]),
      );
    }
    const expected = await plan(input);
    for (const permutation of permutations(input))
      expect(await plan(permutation)).toEqual(expected);
  });

  it("preserves deterministic admission under shuffled priorities and file quotas", async () => {
    const input = [
      unit("a", 55),
      unit("b", 50),
      unit("c", 40, { path: "src/a.ts" }),
      unit("d", 20),
    ];
    input[3].budget = unitBudget(10);
    const config = { repoMaxTokens: 90, fileMaxTokens: 60, maxUnitsPerFile: 1 };
    const expected = await plan(input, config);
    for (const reordered of [
      [...input].reverse(),
      [input[2], input[0], input[3], input[1]],
    ]) {
      expect(await plan(reordered, config)).toEqual(expected);
    }
  });
});

describe("context sharing and dynamic budget recovery", () => {
  function sharedUnits() {
    const imports: ContextBlock = {
      path: "shared.ts",
      side: "target",
      range: { startLine: 1, endLine: 1 },
      content: "i".repeat(50),
      source: "imports",
    };
    return [
      unit("a", 10, { path: "shared.ts", range: { startLine: 2, endLine: 2 } }),
      unit("b", 10, { path: "shared.ts", range: { startLine: 3, endLine: 3 } }),
    ].map((item) => ({ ...item, context: [...item.context, { ...imports }] }));
  }

  it("shares imports with per-unit references, refills space and recomputes quota cost", async () => {
    const input = [...sharedUnits(), unit("c", 30)];
    const config = { ...defaults, repoMaxTokens: 100, fileMaxTokens: 70 };
    const result = await new TokenBudgetPlanner(config, counter()).plan(input);
    expect(assignment(result)).toEqual([["a", "b", "c"]]);
    expect(result.metrics).toMatchObject({
      standalonePayloadTokens: 150,
      payloadTokens: 100,
      contextTokensSaved: 50,
      requestsSaved: 2,
      utilization: 1,
    });
    expect(
      result.coverage.files.find((file) => file.path === "shared.ts")
        ?.budgetedTokens,
    ).toBe(70);
    expect(result.coverage.complete).toBe(true);
    await invariants(result, input, config);
  });

  it("can admit a fully shared unit even with zero remaining repo allowance", async () => {
    const first = unit("a", 60, { path: "shared.ts" });
    const second = { ...structuredClone(first), id: "b" };
    const result = await plan([first, second], {
      repoMaxTokens: 60,
      fileMaxTokens: 60,
    });
    expect(result.remainingRepoTokens).toBe(0);
    expect(result.coverage.scheduledUnits).toBe(2);
    expect(result.batches[0].payloadTokens).toBe(60);
  });

  it.each(["path", "side", "range", "source", "content"] as const)(
    "does not merge blocks that differ in %s",
    async (field) => {
      const a = unit("a", 20, { path: "shared.ts" });
      const b = { ...structuredClone(a), id: "b" };
      const block = b.context[0];
      if (field === "path") block.path = "other.ts";
      if (field === "side") block.side = "base";
      if (field === "range") block.range = { startLine: 2, endLine: 2 };
      if (field === "source") block.source = "scope";
      if (field === "content") block.content = "y".repeat(20);
      const result = await plan([a, b]);
      const payload: ReviewBatchPayload = JSON.parse(
        result.batches[0].serializedRequest,
      );
      expect(payload.contexts).toHaveLength(2);
      expect(result.metrics.contextTokensSaved).toBe(0);
    },
  );

  it("does not deduplicate across owning files or across separate requests", async () => {
    const a = unit("a", 60);
    const b = unit("b", 60, { context: structuredClone(a.context) });
    const result = await plan([a, b]);
    expect(result.batches).toHaveLength(2);
    expect(result.budgetedTokens).toBe(120);
    expect(result.metrics.contextTokensSaved).toBe(0);
  });

  it("uses real serialized JSON with the default fallback, including escapes and metadata", async () => {
    const input = sharedUnits();
    input[0].context[0].content = '"中文"\n\\';
    const config = {
      ...defaults,
      maxTokensPerRequest: 10_000,
      maxTokensPerUnit: 5000,
    };
    const tokens = new CharacterTokenCounter();
    const result = await new TokenBudgetPlanner(config).plan(input);
    await invariants(result, input, config, tokens);
    expect(result.batches[0].payloadTokens).toBe(
      Math.ceil(result.batches[0].serializedRequest.length / 4),
    );
    expect(result.metrics.contextTokensSaved).toBeGreaterThan(0);
  });
});

describe("hierarchical budget and planning coverage", () => {
  it("keeps high priority changes and reports low priority repo skips", async () => {
    const high = unit("high", 40);
    high.budget = unitBudget(10);
    const input = [unit("large-low", 60), high, unit("small-low", 20)];
    const result = await plan(input, { repoMaxTokens: 60 });
    expect(assignment(result)).toEqual([["high", "small-low"]]);
    expect(
      result.coverage.units.find((item) => item.unitId === "large-low"),
    ).toMatchObject({
      status: "skipped",
      reason: "over-budget",
      limit: "repo",
    });
    expect(result.coverage).toMatchObject({
      scheduledUnits: 2,
      skippedUnits: 1,
      complete: false,
    });
    expect(result.remainingRepoTokens).toBe(0);
  });

  it("includes output reserves and per-request overhead in repo and file allowances", async () => {
    const result = await plan([unit("a", 60), unit("b", 60)], {
      systemInstructionTokens: 5,
      reservedOutputTokens: 20,
      safetyMargin: 5,
      repoMaxTokens: 179,
    });
    expect(result.budgetedTokens).toBe(90);
    expect(result.coverage.units[1].limit).toBe("repo");
  });

  it("reserves retry cost up front without executing requests", async () => {
    const result = await plan([unit("a", 60), unit("b", 60)], {
      maxRetries: 1,
      repoMaxTokens: 239,
    });
    expect(result.budgetedTokens).toBe(120);
    expect(result.reservedRetryTokens).toBe(60);
    expect(result.maxRetries).toBe(1);
    expect(result.coverage.units[1].limit).toBe("repo");
    const fileLimited = await plan([unit("a", 60)], {
      maxRetries: 1,
      fileMaxTokens: 119,
    });
    expect(fileLimited.coverage.units[0].limit).toBe("file-tokens");
  });

  it.each([
    ["fileMaxTokens", 99, "file-tokens"],
    ["maxUnitsPerFile", 1, "file-units"],
  ] as const)(
    "enforces %s independently of other files",
    async (key, value, limit) => {
      const input = [
        unit("a", 60, { path: "shared.ts" }),
        unit("b", 40, {
          path: "shared.ts",
          range: { startLine: 2, endLine: 2 },
        }),
        unit("c", 40),
      ];
      const config = { ...defaults, [key]: value };
      const result = await new TokenBudgetPlanner(config, counter()).plan(
        input,
      );
      expect(assignment(result)).toEqual([["a", "c"]]);
      expect(
        result.coverage.units.find((entry) => entry.unitId === "b")?.limit,
      ).toBe(limit);
      expect(
        result.coverage.files.find((file) => file.path === "shared.ts"),
      ).toMatchObject({ scheduledUnitIds: ["a"], skippedUnitIds: ["b"] });
      await invariants(result, input, config);
    },
  );

  it("accumulates file tokens across batches, accepting equality and rejecting +1", async () => {
    const input = [
      unit("a", 60, { path: "shared.ts" }),
      unit("b", 60, { path: "shared.ts", range: { startLine: 2, endLine: 2 } }),
    ];
    expect(
      (await plan(input, { fileMaxTokens: 120 })).coverage.scheduledUnits,
    ).toBe(2);
    const limited = await plan(input, { fileMaxTokens: 119 });
    expect(limited.coverage.scheduledUnits).toBe(1);
    expect(limited.coverage.units[1].limit).toBe("file-tokens");
  });

  it("charges a conservative complete projection per file in a mixed batch", async () => {
    const result = await plan([unit("a", 20), unit("b", 20)], {
      systemInstructionTokens: 5,
      reservedOutputTokens: 5,
      fileMaxTokens: 30,
    });
    expect(result.budgetedTokens).toBe(50);
    expect(result.coverage.files.map((file) => file.budgetedTokens)).toEqual([
      30, 30,
    ]);
  });

  it("reports all units skipped with no fake analyzed coverage", async () => {
    const input = [unit("a", 10), unit("b", 20)];
    const result = await plan(input, { repoMaxTokens: 0 });
    expect(result.batches).toEqual([]);
    expect(result.coverage).toMatchObject({
      totalUnits: 2,
      scheduledUnits: 0,
      skippedUnits: 2,
      scheduledFiles: 0,
      complete: false,
    });
    expect(
      result.coverage.units.every(
        (entry) => entry.reason === "over-budget" && entry.limit === "repo",
      ),
    ).toBe(true);
    expect(result.metrics.utilization).toBe(0);
  });

  it("returns a complete empty plan for empty input", async () => {
    const result = await plan([]);
    expect(result.coverage).toMatchObject({
      totalUnits: 0,
      totalFiles: 0,
      complete: true,
    });
    expect(result.budgetedTokens).toBe(0);
    expect(result.metrics).toMatchObject({ requestsSaved: 0, utilization: 0 });
  });
});

describe("oversized units and context layers", () => {
  function oversized(): ReviewUnit {
    const item = unit("large", 30);
    item.context.push(
      { ...item.context[0], source: "scope", content: "s".repeat(120) },
      {
        ...item.context[0],
        source: "imports",
        range: { startLine: 10, endLine: 10 },
        content: "i".repeat(30),
      },
      {
        ...item.context[0],
        source: "declaration",
        range: { startLine: 11, endLine: 11 },
        content: "d".repeat(20),
      },
      {
        ...item.context[0],
        source: "adjacent",
        range: { startLine: 12, endLine: 12 },
        content: "a".repeat(10),
      },
    );
    return item;
  }

  it("trims whole layers and retains identity, changed anchors and patch evidence", async () => {
    const input = oversized();
    const before = structuredClone(input);
    const result = await plan([input]);
    const output = result.batches[0].units[0];
    expect(output.id).toBe(input.id);
    expect(output.changedRanges).toEqual(input.changedRanges);
    expect(output.context).toEqual([input.context[0]]);
    expect(output.budget).toMatchObject({
      truncated: true,
      omittedContextKinds: ["adjacent", "declaration", "imports", "scope"],
    });
    expect(output.estimatedByteLength).toBe(30);
    expect(output.truncationReason).toContain("token-budget");
    expect(result.coverage).toMatchObject({
      scheduledUnits: 1,
      truncatedUnits: 1,
      complete: false,
    });
    expect(input).toEqual(before);
  });

  it("stops trimming once a layer fits and preserves existing truncation provenance", async () => {
    const input = unit("a", 40);
    input.context.push({
      ...input.context[0],
      source: "adjacent",
      content: "a".repeat(70),
    });
    input.budget = {
      ...unitBudget(),
      truncated: true,
      omittedContextKinds: ["imports"],
    };
    input.truncationReason = "earlier limit";
    const result = await plan([input]);
    expect(result.batches[0].units[0].budget?.omittedContextKinds).toEqual([
      "adjacent",
      "imports",
    ]);
    expect(result.batches[0].units[0].truncationReason).toContain(
      "earlier limit",
    );
  });

  it("enforces a smaller unit limit even when the entire request would fit", async () => {
    const result = await plan([unit("a", 41)], { maxTokensPerUnit: 40 });
    expect(result.coverage.units[0]).toMatchObject({
      status: "skipped",
      reason: "over-budget",
      limit: "unit",
    });
    expect(
      (await plan([unit("a", 40)], { maxTokensPerUnit: 40 })).batches,
    ).toHaveLength(1);
  });

  it("does not remove the sole source of a changed line to force a fit", async () => {
    const item = unit("a", 101);
    item.context[0].source = "scope";
    item.context.push({
      ...item.context[0],
      source: "imports",
      range: { startLine: 2, endLine: 2 },
      content: "import",
    });
    const result = await plan([item]);
    expect(result.batches).toEqual([]);
    expect(result.coverage.units[0]).toMatchObject({
      reason: "over-budget",
      limit: "request",
      omittedContextKinds: ["imports"],
    });
  });

  it("preserves patch blocks on both sides, even when they alone exceed the limit", async () => {
    const item = oversized();
    item.context[0].content = "p".repeat(80);
    item.context.push({
      ...item.context[0],
      side: "base",
      content: "b".repeat(30),
    });
    const result = await plan([item]);
    expect(result.batches).toEqual([]);
    expect(result.coverage.units[0]).toMatchObject({
      status: "skipped",
      reason: "over-budget",
      limit: "request",
      truncated: true,
    });
    expect(result.coverage.units[0].omittedContextKinds).not.toContain("patch");
  });

  it("requires complete anchor coverage, including gaps between patch ranges", async () => {
    const item = unit("a", 1, { range: { startLine: 1, endLine: 3 } });
    item.context = [
      { ...item.context[0], source: "scope", content: "s".repeat(101) },
      { ...item.context[0], range: { startLine: 1, endLine: 1 }, content: "a" },
      { ...item.context[0], range: { startLine: 3, endLine: 3 }, content: "b" },
    ];
    expect((await plan([item])).batches).toEqual([]);
    item.context.push({
      ...item.context[1],
      range: { startLine: 2, endLine: 2 },
    });
    const result = await plan([item]);
    expect(result.batches).toHaveLength(1);
    expect(
      result.batches[0].units[0].context.every(
        (block) => block.source === "patch",
      ),
    ).toBe(true);
  });

  it("handles a very large function without slicing source or losing its parent identity", async () => {
    const item = oversized();
    item.context[1].content = "s".repeat(1_000_000);
    const result = await plan([item]);
    expect(result.batches[0].units[0].id).toBe("large");
    expect(result.batches[0].payloadTokens).toBe(30);
  });
});

describe("port boundaries and validation", () => {
  it("accepts frozen M2 ReviewUnitBuilder output and asynchronous counters", async () => {
    const change = FileChangeSchema.parse({
      id: "change",
      kind: "added",
      basePath: null,
      targetPath: "a.ts",
      baseMode: null,
      targetMode: "100644",
      similarity: null,
      isBinary: false,
      languageHint: "typescript",
      origin: "staged",
      target: {
        content: "const n = 1;",
        byteLength: 12,
        revisionId: "index",
        encoding: "utf-8",
        eol: "none",
      },
      hunks: [
        {
          baseRange: null,
          targetRange: { startLine: 1, endLine: 1 },
          lines: [
            {
              kind: "addition",
              baseLine: null,
              targetLine: 1,
              content: "const n = 1;",
            },
          ],
        },
      ],
    });
    const input = new ReviewUnitBuilder().build(change);
    const snapshot = JSON.stringify(input);
    const sync = counter();
    const asyncCounter: TokenCounterPort = {
      async countTokens(text) {
        return sync.countTokens(text);
      },
      async countUnitTokens(item) {
        return sync.countUnitTokens(item);
      },
    };
    const result = await new TokenBudgetPlanner(defaults, asyncCounter).plan(
      input,
    );
    expect(result).toEqual(
      await new TokenBudgetPlanner(defaults, sync).plan(input),
    );
    expect(result.coverage.scheduledUnits).toBe(input.length);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(Object.isFrozen(input[0].context)).toBe(true);
  });

  it("infers missing legacy priority from scope and changed lines", async () => {
    const a = unit("a", 10, { scopeKind: "file", budget: undefined });
    const b = unit("b", 10, { scopeKind: "function", budget: undefined });
    expect(assignment(await plan([a, b]))).toEqual([["b", "a"]]);
  });

  it("does not retain reservations between calls or read later config mutations", async () => {
    const config = { ...defaults };
    const planner = new TokenBudgetPlanner(config, counter());
    config.repoMaxTokens = 0;
    const input = [unit("a", 60)];
    const first = await planner.plan(input);
    expect(first.coverage.scheduledUnits).toBe(1);
    expect(await planner.plan(input)).toEqual(first);
  });

  it.each([
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects invalid token counter result %s", async (value) => {
    for (const method of ["countTokens", "countUnitTokens"] as const) {
      const tokens = counter();
      tokens[method] = () => value;
      await expect(plan([unit("a", 1)], {}, tokens)).rejects.toThrow(
        RangeError,
      );
    }
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid budget value %s",
    (value) => {
      for (const key of Object.keys(defaults) as (keyof BudgetConfig)[]) {
        expect(
          () => new TokenBudgetPlanner({ ...defaults, [key]: value }),
        ).toThrow(RangeError);
      }
      expect(
        () => new TokenBudgetPlanner({ ...defaults, maxRetries: value }),
      ).toThrow(RangeError);
    },
  );

  it("rejects exhausted request capacity and overflowing retry allowance", async () => {
    expect(
      () => new TokenBudgetPlanner({ ...defaults, reservedOutputTokens: 100 }),
    ).toThrow(RangeError);
    await expect(
      plan([unit("a", 60)], { maxRetries: Number.MAX_SAFE_INTEGER - 1 }),
    ).rejects.toThrow(RangeError);
  });

  it("rejects duplicate ids before counting or producing a partial plan", async () => {
    const tokens = counter();
    const count = vi.spyOn(tokens, "countTokens");
    await expect(
      plan([unit("a", 10), unit("a", 20)], {}, tokens),
    ).rejects.toThrow("Duplicate ReviewUnit id");
    expect(count).not.toHaveBeenCalled();
  });

  it("propagates async counter failures rather than silently treating them as zero", async () => {
    const tokens = counter();
    tokens.countTokens = async () => {
      throw new Error("counter unavailable");
    };
    await expect(plan([unit("a", 10)], {}, tokens)).rejects.toThrow(
      "counter unavailable",
    );
  });
});
