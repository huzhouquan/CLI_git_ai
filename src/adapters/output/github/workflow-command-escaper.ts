/** Escape data and properties alike; percent must be encoded before other tokens. */
export function escapeWorkflowCommand(value: string): string {
  const escapes: Record<string, string> = {
    "%": "%25",
    "\r": "%0D",
    "\n": "%0A",
    ":": "%3A",
    ",": "%2C",
  };
  return value.replace(/[%\r\n:,]/g, (character) => escapes[character]);
}
