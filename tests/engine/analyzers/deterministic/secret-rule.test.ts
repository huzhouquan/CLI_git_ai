import { describe, expect, it } from "vitest";
import { analyze } from "./helpers.js";

// Synthetic, nonfunctional values only; never use production credentials.
const keys = [
  "AKIA" + "Z9Q7W5E3R1T8Y6U4",
  "sk-" + "q7W9e2R4t6Y8u1I3o5P0a2S4",
  "ghp_" + "Q7w9E2r4T6y8U1i3O5p0A2s4",
  "a7B9c2D4e6F8g1H3i5J0k2L4",
  "-----BEGIN PRIVATE KEY-----",
];
describe.each([false, true])("secrets fallback=%s", (fallback) => {
  it.each(keys)(
    "detects and fully redacts synthetic credential %#",
    async (key) => {
      const findings = await analyze(`const apiKey = '${key}';`, fallback);
      expect(findings).toHaveLength(1);
      expect(findings[0].ruleId).toBe("secret-rule");
      expect(findings[0].evidence[0]).toContain("[REDACTED]");
      expect(JSON.stringify(findings)).not.toContain(key);
    },
  );
  it.each([
    "sk-placeholder-test",
    "sk-0000000000000000000000000000",
    "your-api-key-here",
    "00000000",
    "sk-test-key-abcdefghijklmnopqrstuvwxyz",
    "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "a descriptive string with many words",
  ])("excludes placeholders/prose %#", async (key) => {
    expect(await analyze(`const apiKey = '${key}';`, fallback)).toEqual([]);
  });
  it("does not treat an unrelated high-entropy ID as a credential", async () => {
    expect(await analyze(`const identifier = '${keys[3]}';`, fallback)).toEqual(
      [],
    );
  });
  it("does not leak another credential from the same line", async () => {
    const findings = await analyze(
      `console.log('${keys[1]}', '${keys[0]}'); // TODO: ${keys[2]}`,
      fallback,
    );
    for (const key of keys) expect(JSON.stringify(findings)).not.toContain(key);
    expect(findings.filter((f) => f.ruleId === "secret-rule")).toHaveLength(3);
  });
});
