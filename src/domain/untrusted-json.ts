/** Reversible JSON data escaping, not a claim that a model will ignore injected instructions. */
export function serializeUntrustedJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Expected JSON data");
  return json.replace(
    /[<>&`\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
