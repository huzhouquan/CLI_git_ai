export {
  normalizeFinding,
  generateFindingFingerprint,
  FindingNormalizationError,
  type FindingNormalizationContext,
} from "./normalizer.js";
export {
  deduplicateFindings,
  compareFindings,
  type FindingDeduplicationOptions,
} from "./deduplicator.js";
