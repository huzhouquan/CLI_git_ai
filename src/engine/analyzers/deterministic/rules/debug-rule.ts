import type { Hit, Rule } from "../rule.js";

export const debugRule: Rule = (scan) => {
  const hits: Hit[] = [];
  const add = (start: number, end: number, evidence: string) =>
    hits.push({
      ruleId: "debug-rule",
      start,
      end,
      evidence,
      title: "Remove leftover debugging or resolve the comment marker",
      severity: "warning",
    });
  if (scan.syntax) {
    for (const node of scan.syntax) {
      if (
        node.kind === "debugger" ||
        (node.kind === "call" &&
          /^console(?:\.(?:log|debug|info|warn|error|trace|dir)|\[['"](?:log|debug|info|warn|error|trace|dir)['"]\])(?:\?\.)?$/.test(
            (node.callee ?? "").replaceAll("?.", ".").replace(/\.$/, ""),
          ))
      )
        add(
          scan.offset(node.range.startLine, node.startColumn),
          scan.offset(node.range.endLine, node.endColumn),
          node.kind === "debugger" ? "debugger" : "console debugging call",
        );
      if (node.kind === "comment") {
        const start = scan.offset(node.range.startLine, node.startColumn);
        const end = scan.offset(node.range.endLine, node.endColumn);
        for (const match of scan.source
          .slice(start, end)
          .matchAll(/\b(?:TODO|FIXME|HACK):/g))
          add(
            start + match.index,
            start + match.index + match[0].length,
            match[0],
          );
      }
    }
  } else {
    const tokens = scan.tokens.filter((token) => token.kind === "code");
    tokens.forEach((token, i) => {
      if (
        token.text === "debugger" &&
        ![".", "function"].includes(tokens[i - 1]?.text) &&
        ![":", "("].includes(tokens[i + 1]?.text)
      )
        add(token.start, token.end, "debugger");
      if (
        token.text === "console" &&
        tokens[i - 1]?.text !== "." &&
        tokens[i + 1]?.text === "." &&
        /^(log|debug|info|warn|error|trace|dir)$/.test(
          tokens[i + 2]?.text ?? "",
        ) &&
        tokens[i + 3]?.text === "("
      )
        add(token.start, tokens[i + 3].end, "console debugging call");
    });
    for (const token of scan.tokens.filter((token) => token.kind === "comment"))
      for (const match of token.text.matchAll(/\b(?:TODO|FIXME|HACK):/g))
        add(
          token.start + match.index,
          token.start + match.index + match[0].length,
          match[0],
        );
  }
  return hits.sort((a, b) => a.start - b.start);
};
