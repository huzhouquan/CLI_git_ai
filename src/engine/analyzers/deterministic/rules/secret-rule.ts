import type { Hit, Rule } from "../rule.js";

export function isPlaceholder(value: string): boolean {
  const body = value.replace(/^(?:sk-(?:proj-|svcacct-)?|AKIA|ASIA|ghp_)/, "");
  return (
    /placeholder|your[-_]?(?:api[-_]?)?key|example|dummy|fake|changeme|replace[-_]?me|test[-_]?key/i.test(
      value,
    ) ||
    /^(.)\1+$/.test(body) ||
    /^(?:0+|x+|test|sk-placeholder-test)$/i.test(value)
  );
}

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    result -= p * Math.log2(p);
  }
  return result;
}

/** Evidence never contains source lines, private key bodies, or complete credentials. */
export const secretRule: Rule = (scan) => {
  const hits: Hit[] = [];
  const add = (start: number, value: string, kind: string) => {
    if (isPlaceholder(value)) return;
    if (
      hits.some((hit) => hit.start <= start && hit.end >= start + value.length)
    )
      return;
    hits.push({
      ruleId: "secret-rule",
      start,
      end: start + value.length,
      title: "Potential hardcoded credential",
      severity: "critical",
      evidence: `${kind}: [REDACTED]`,
    });
  };
  for (const match of scan.source.matchAll(
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b|\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b|-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g,
  ))
    add(match.index, match[0], "credential pattern");
  // Generic entropy is meaningful only in credential assignments, not prose/hashes/IDs.
  for (const match of scan.source.matchAll(
    /\b(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|secret|password|token)["']?\s*[:=]\s*(["'`])([^\r\n"'`]{20,})\1/gi,
  )) {
    const value = match[2];
    if (
      entropy(value) >= 3.5 &&
      /[a-zA-Z]/.test(value) &&
      /[0-9_+/=-]/.test(value)
    )
      add(
        match.index + match[0].indexOf(value),
        value,
        "high-entropy credential",
      );
  }
  return hits;
};
