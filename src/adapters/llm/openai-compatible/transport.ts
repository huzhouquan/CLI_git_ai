import { serializeUntrustedJson } from "../../../domain/untrusted-json.js";
import { InvalidModelResponseError } from "../../../ports/semantic-reviewer.js";
import { ReportSafety, strings } from "../../output/safety.js";
import type { SafePromptMessage } from "../prompt-safety.js";

// Apply to decoded data before re-escaping JSON. Preserve tabs and CRLF for source coordinates.
export function redactMessages(
  messages: readonly SafePromptMessage[],
  apiKey: string,
) {
  return messages.map((m) => {
    if (m.role !== "user") return m;
    const payload = JSON.parse(m.content);
    const safety = new ReportSafety(
      strings(payload),
      apiKey.length >= 8 ? [apiKey] : [],
    );
    const clean = JSON.stringify(payload, (key, v) =>
      typeof v === "string"
        ? safety.redact(
            key === "content" ? v.split(apiKey).join("[REDACTED]") : v,
          )
        : v,
    );
    return { ...m, content: serializeUntrustedJson(JSON.parse(clean)) };
  });
}

export async function boundedText(
  response: Response,
  limit: number,
  signal: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new InvalidModelResponseError();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (Number(response.headers.get("content-length")) > limit) {
      cancel();
      throw new InvalidModelResponseError();
    }
    const decoder = new TextDecoder();
    let bytes = 0,
      text = "";
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        cancel();
        throw new InvalidModelResponseError();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
