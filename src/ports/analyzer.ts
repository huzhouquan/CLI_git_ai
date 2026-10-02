import type { Finding } from "../domain/finding.js";
import type { ReviewUnit } from "../domain/review-unit.js";

/** Common contract for semantic and deterministic analyzers; inputs are not mutated. */
export interface AnalyzerPort {
  readonly id: string;
  readonly category: "deterministic" | "semantic";
  analyze(units: readonly ReviewUnit[]): Promise<Finding[]>;
}
