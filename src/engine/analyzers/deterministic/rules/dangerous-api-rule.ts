import type { Hit, Rule } from "../rule.js";

export const dangerousApiRule: Rule = (scan) => {
  const hits: Hit[] = [];
  const add = (start: number, end: number, evidence: string) =>
    hits.push({
      ruleId: "dangerous-api-rule",
      start,
      end,
      evidence,
      title: "Dynamic code execution requires review",
      severity: "error",
    });
  if (scan.syntax) {
    for (const node of scan.syntax) {
      if (
        (node.kind === "call" &&
          /^(?:(?:globalThis|window|global)\.)?(?:eval|Function)(?:\?\.)?$/.test(
            node.callee ?? "",
          )) ||
        (node.kind === "construct" &&
          /^(?:(?:globalThis|window|global)\.)?Function$/.test(
            node.callee ?? "",
          ))
      )
        add(
          scan.offset(node.range.startLine, node.startColumn),
          scan.offset(node.range.endLine, node.endColumn),
          "eval / Function dynamic execution",
        );
    }
  } else {
    const tokens = scan.tokens.filter((token) => token.kind === "code");
    tokens.forEach((token, i) => {
      if (
        /^(eval|Function)$/.test(token.text) &&
        tokens[i + 1]?.text === "(" &&
        !["function", "."].includes(tokens[i - 1]?.text)
      )
        add(
          token.start,
          tokens[i + 1].end,
          "eval / Function dynamic execution",
        );
    });
  }
  return hits;
};
