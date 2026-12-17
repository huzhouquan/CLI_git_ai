import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
export const cache = ".tmp/history-v13";
export const manifest = JSON.parse(
  readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
);
if (!Array.isArray(manifest) || !manifest.length)
  throw Error("Missing history");
for (const row of manifest) {
  if (
    !["microsoft/vscode", "angular/angular", "vercel/next.js"].includes(
      row.repo,
    ) ||
    !/^([\w-][\w.-]*\/)*[\w-][\w.-]*\.ts$/.test(row.path) ||
    !["pass", "block"].includes(row.expected)
  )
    throw Error("Invalid source");
  for (const side of ["parent", "head"]) {
    if (
      !/^[0-9a-f]{40}$/.test(row[side]) ||
      !/^[0-9a-f]{64}$/.test(row[`${side}Digest`])
    )
      throw Error("Invalid revision");
  }
}
export const digest = (data) => createHash("sha256").update(data).digest("hex");
export function snapshot(row, side) {
  const data = readFileSync(join(cache, row[side]));
  if (digest(data) !== row[`${side}Digest`])
    throw Error(`Snapshot mismatch ${row[side]}`);
  return data;
}
