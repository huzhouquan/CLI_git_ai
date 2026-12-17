import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  stat,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";

// Only a success marker for an empty validated response. Never serialize prompts,
// findings, source, credentials or policy decisions. Unavailable cache = miss.
export function cleanBatchMarker(directory: string, input: unknown) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["clean-v1", input]))
    .digest("hex");
  const path = join(directory, digest);
  return {
    async hit() {
      try {
        const info = await stat(path);
        return (
          info.isFile() &&
          info.size === 64 &&
          Date.now() - info.mtimeMs < 86400000 &&
          (await readFile(path, "utf8")) === digest
        );
      } catch {
        return false;
      }
    },
    async save() {
      const temp = `${path}.${randomUUID()}`;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temp, digest, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      } catch {
        await unlink(temp).catch(() => {});
      }
    },
  };
}
