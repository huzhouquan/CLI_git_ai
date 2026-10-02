import type { ReviewUnit } from "../../../domain/review-unit.js";

export interface Token {
  kind: "code" | "comment" | "string";
  text: string;
  start: number;
  end: number;
}

/** Conservative JS/TS lexer. Templates recurse into expressions; quoted text is data. */
export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let previous: string | undefined;
  const push = (kind: Token["kind"], start: number) => {
    const text = source.slice(start, i);
    tokens.push({ kind, text, start, end: i });
    if (kind === "code") previous = text;
  };
  const quoted = (quote: string) => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") i += 2;
      else if (source[i++] === quote) break;
    }
    push("string", start);
  };
  const code = (expression = false) => {
    let depth = 0;
    while (i < source.length) {
      const start = i;
      const c = source[i];
      if (expression && c === "}" && depth === 0) {
        i++;
        return;
      }
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (c === "'" || c === '"') {
        quoted(c);
        continue;
      }
      if (c === "`") {
        let fragment = i++;
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "`") {
            i++;
            push("string", fragment);
            break;
          }
          if (source.slice(i, i + 2) === "${") {
            push("string", fragment);
            i += 2;
            code(true);
            fragment = i;
          } else i++;
        }
        if (i === source.length && fragment < i && source[i - 1] !== "`")
          push("string", fragment);
        continue;
      }
      if (source.slice(i, i + 2) === "//") {
        while (i < source.length && source[i] !== "\n") i++;
        push("comment", start);
        continue;
      }
      if (source.slice(i, i + 2) === "/*") {
        const end = source.indexOf("*/", i + 2);
        i = end < 0 ? source.length : end + 2;
        push("comment", start);
        continue;
      }
      if (
        c === "/" &&
        (!previous || /^(?:=|\(|,|:|return|=>|!|\[)$/.test(previous))
      ) {
        i++;
        let bracket = false;
        while (i < source.length && source[i] !== "\n") {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "[") bracket = true;
          if (source[i] === "]") bracket = false;
          if (source[i++] === "/" && !bracket) break;
        }
        push("string", start);
        continue;
      }
      if (c === "{") depth++;
      if (c === "}") depth--;
      const word = /^[\p{ID_Start}_$][\p{ID_Continue}$]*/u.exec(
        source.slice(i),
      );
      i += word?.[0].length ?? 1;
      push("code", start);
    }
  };
  code();
  return tokens;
}

export interface Scan {
  source: string;
  startLine: number;
  tokens: Token[];
  syntax: ReviewUnit["syntax"];
  confidence: number;
  line(offset: number): number;
  offset(line: number, column: number): number;
}

export function scans(unit: ReviewUnit): Scan[] {
  return unit.context
    .filter(
      (block) =>
        block.path === unit.path &&
        block.side === unit.primarySide &&
        (block.source === "scope" || block.source === "fallback") &&
        block.range !== null,
    )
    .map((block) => {
      const startLine = block.range?.startLine ?? 1;
      const starts = [0];
      for (let i = 0; i < block.content.length; i++)
        if (block.content[i] === "\n") starts.push(i + 1);
      const syntax =
        unit.scopeKind !== "fallback-window" && !unit.fallbackReason
          ? unit.syntax
          : undefined;
      return {
        source: block.content,
        startLine,
        tokens: lex(block.content),
        syntax,
        confidence: syntax ? 1 : 0.6,
        line(offset: number) {
          let low = 0;
          let high = starts.length;
          while (low < high) {
            const mid = (low + high) >>> 1;
            if (starts[mid] <= offset) low = mid + 1;
            else high = mid;
          }
          return startLine + low - 1;
        },
        offset(line: number, column: number) {
          return (
            (starts[line - startLine] ?? block.content.length) + column - 1
          );
        },
      };
    });
}
