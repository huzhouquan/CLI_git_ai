import { it, expect } from "vitest";
import type { FileChange } from "../../../src/domain/file-change.js";
import { impactOf } from "../../../src/engine/context/impact.js";
it.each([
  ["a:string,b:number", "go('x')", 1],
  ["a:string,b?:number", "go('x')", 0],
  ["a:string,...rest:number[]", "go('x')", 0],
  ["a:string,b:number", "go(...args)", 0],
  ["a:string,b:number", "go('x',1)", 0],
  ["a:string,b:number", "function f(go:Function){go('x')}", 0],
] as const)("resolves %s in %s", (args, call, count) => {
  const input = [
    {
      basePath: "api.ts",
      targetPath: "api.ts",
      base: { content: "export function go(a:string){}" },
      target: { content: `export function go(${args}){}` },
    },
    {
      targetPath: "app.ts",
      target: { content: `import {go} from './api'; ${call}` },
    },
  ] as FileChange[];
  expect(impactOf(input)).toHaveLength(count);
});
