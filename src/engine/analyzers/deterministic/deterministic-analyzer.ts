import type { Finding } from "../../../domain/finding.js";
import type { ReviewUnit } from "../../../domain/review-unit.js";
import type { AnalyzerPort } from "../../../ports/analyzer.js";
import { finding } from "./rule.js";
import { dangerousApiRule } from "./rules/dangerous-api-rule.js";
import { debugRule } from "./rules/debug-rule.js";
import { secretRule } from "./rules/secret-rule.js";
import { scans } from "./scanner.js";

export class DeterministicAnalyzer implements AnalyzerPort {
  readonly id = "deterministic";
  readonly category = "deterministic" as const;
  async analyze(units: readonly ReviewUnit[]): Promise<Finding[]> {
    const result: Finding[] = [];
    for (const unit of units)
      for (const scan of scans(unit))
        for (const rule of [secretRule, debugRule, dangerousApiRule])
          for (const hit of rule(scan)) {
            const value = finding(unit, scan, hit);
            if (value) result.push(value);
          }
    return result;
  }
}
