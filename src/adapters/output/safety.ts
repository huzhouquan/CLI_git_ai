import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import {
  type ReviewResult,
  ReviewResultSchema,
} from "../../domain/review-result.js";

export function readResult(input: ReviewResult): ReviewResult {
  const parsed = ReviewResultSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid review report input");
  return parsed.data;
}
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Report boundary protection. Discover once, redact every occurrence across all fields. */
export class ReportSafety {
  private readonly secrets: string[];
  constructor(values: readonly string[], knownSecrets: readonly string[] = []) {
    const secrets = new Set(knownSecrets.filter((value) => value.length > 0));
    for (const original of [...values, values.join("\n")]) {
      const text = stripVTControlCharacters(original);
      for (const match of text.matchAll(
        /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
      ))
        secrets.add(match[0]);
      for (const match of text.matchAll(
        /(?:api[_-]?key|api[_-]?token|access[_-]?token|token|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|secret(?:[_-]?key)?|password|authorization)["']?\s*[:=]\s*["']?(?:Bearer\s+)?([A-Za-z0-9_+/.=-]{8,})|\bBearer\s+([A-Za-z0-9_+/.=-]{8,})/gi,
      ))
        secrets.add(match[1] ?? match[2]);
      for (const match of text.matchAll(
        /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/g,
      )) {
        secrets.add(match[0]);
        for (const line of match[0].split(/\r?\n/))
          if (line.trim()) secrets.add(line.trim());
      }
    }
    this.secrets = [...secrets].sort(
      (a, b) => b.length - a.length || compare(a, b),
    );
  }
  redact(value: string): string {
    let result = stripVTControlCharacters(value);
    for (const secret of this.secrets)
      result = result.split(secret).join("[REDACTED]");
    return result;
  }
  text(value: string): string {
    const result = this.redact(value);
    // Prevent terminal control and bidi spoofing, while retaining intended newlines.
    return Array.from(result, (c) => {
      const code = c.codePointAt(0) ?? 0;
      if (c === "\t") return "  ";
      if (c === "\n") return c;
      return code < 32 ||
        (code >= 127 && code <= 159) ||
        /[\u202a-\u202e\u2066-\u2069]/u.test(c)
        ? ""
        : c;
    }).join("");
  }
}

export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object")
    return Object.values(value).flatMap(strings);
  return [];
}
export function safeTree(value: unknown, safety: ReportSafety): unknown {
  if (typeof value === "string") return safety.text(value);
  if (Array.isArray(value))
    return value.map((child) => safeTree(child, safety));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        safeTree(child, safety),
      ]),
    );
  return value;
}
