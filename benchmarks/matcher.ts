import { z } from "zod";
import { type Finding, FindingSchema } from "../src/domain/finding.js";
import { quality } from "./metrics.js";
import { type GroundTruthLabel, GroundTruthLabelSchema } from "./types.js";

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Deterministic maximum-cardinality bipartite matching; both endpoints must be within tolerance. */
export function matchFindings(
  rawFindings: readonly Finding[],
  rawLabels: readonly GroundTruthLabel[],
  toleranceLines = 0,
) {
  z.number().int().nonnegative().max(100).parse(toleranceLines);
  const predictions = z
    .array(FindingSchema)
    .parse(rawFindings)
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        compare(JSON.stringify(a.finding), JSON.stringify(b.finding)) ||
        a.index - b.index,
    );
  const labels = z
    .array(GroundTruthLabelSchema)
    .parse(rawLabels)
    .sort((a, b) => compare(a.id, b.id));
  if (new Set(labels.map((l) => l.id)).size !== labels.length)
    throw new Error("Duplicate label IDs");
  const edges = predictions.map(({ finding }) =>
    labels
      .flatMap((label, index) => {
        const location = finding.location;
        if (
          !location?.range ||
          location.path !== label.path ||
          location.side !== label.side ||
          finding.ruleId !== label.ruleId ||
          finding.category !== label.category
        )
          return [];
        const start = Math.abs(
          location.range.startLine - label.range.startLine,
        );
        const end = Math.abs(location.range.endLine - label.range.endLine);
        return start <= toleranceLines && end <= toleranceLines
          ? [{ index, distance: start + end }]
          : [];
      })
      .sort((a, b) => a.distance - b.distance || a.index - b.index)
      .map((edge) => edge.index),
  );
  const owners = new Map<number, number>();
  function assign(prediction: number, visited: Set<number>): boolean {
    for (const label of edges[prediction]) {
      if (visited.has(label)) continue;
      visited.add(label);
      const previous = owners.get(label);
      if (previous === undefined || assign(previous, visited)) {
        owners.set(label, prediction);
        return true;
      }
    }
    return false;
  }
  for (let index = 0; index < predictions.length; index++)
    assign(index, new Set());
  const matches = [...owners]
    .sort(([a], [b]) => a - b)
    .map(([label, prediction]) => ({
      labelId: labels[label].id,
      predictionIndex: predictions[prediction].index,
    }));
  return {
    matches,
    ...quality(
      matches.length,
      predictions.length - matches.length,
      labels.length - matches.length,
    ),
  };
}
