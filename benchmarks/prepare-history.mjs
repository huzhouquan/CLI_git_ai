import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { manifest, cache, digest } from "./history/snapshots.mjs";
mkdirSync(cache, { recursive: true });
for (const row of manifest) {
  for (const side of ["parent", "head"]) {
    const sha = row[side];

    const response = await fetch(
      `https://raw.githubusercontent.com/${row.repo}/${sha}/${row.path}`,
      { redirect: "error", signal: AbortSignal.timeout(25000) },
    );
    if (!response.ok) throw Error(`${sha} HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (digest(data) !== row[`${side}Digest`])
      throw Error(`Snapshot mismatch ${sha}`);
    writeFileSync(join(cache, sha), data);
    console.log(row.repo, sha, data.length);
  }
}
