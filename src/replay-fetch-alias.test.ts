import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { describe, expect, it } from "vitest";
import { moduleFiles } from "../scripts/architecture-ast.js";

// The replay and capture GET-only guards (scripts/replay/snapshot-client.ts)
// replace globalThis.fetch. A src module that keeps its own reference to fetch
// when it loads (`const f = fetch`, `globalThis.fetch.bind(…)`, an imported
// fetch) would send past them. Calls through the global are fine: they read it
// at call time. Function bodies run at call time too, so they are not walked.

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression",
  "ClassMethod", "ClassPrivateMethod", "ObjectMethod",
]);
const TYPE_ONLY_ALLOWED = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

function isFetchReference(node: Node): boolean {
  if (node.type === "Identifier") return node.name === "fetch";
  if (node.type === "MemberExpression" && node.object.type === "Identifier" && GLOBAL_OBJECTS.has(node.object.name)) {
    return node.computed
      ? node.property.type === "StringLiteral" && node.property.value === "fetch"
      : node.property.type === "Identifier" && node.property.name === "fetch";
  }
  return false;
}

function moduleLevelFetchAliases(code: string): string[] {
  const program = parse(code, { sourceType: "module", plugins: ["typescript"], createImportExpressions: true }).program;
  const found: string[] = [];
  const visit = (node: Node, parent: Node | null, key: string): void => {
    if (FUNCTION_TYPES.has(node.type)) return;
    if (node.type.startsWith("TS") && !TYPE_ONLY_ALLOWED.has(node.type)) return;
    if (node.type === "ImportSpecifier" || node.type === "ImportDefaultSpecifier" || node.type === "ImportNamespaceSpecifier") {
      if (node.local.name === "fetch") found.push(code.slice(node.start!, node.end!));
      return;
    }
    if (isFetchReference(node)) {
      const called = parent?.type === "CallExpression" && key === "callee";
      const propertyKey = (parent?.type === "ObjectProperty" || parent?.type === "ClassProperty") && key === "key";
      const memberName = parent?.type === "MemberExpression" && key === "property" && !parent.computed;
      if (!called && !propertyKey && !memberName) found.push(code.slice(node.start!, node.end!));
      if (node.type === "MemberExpression") return;
    }
    for (const [childKey, value] of Object.entries(node)) {
      if (childKey === "leadingComments" || childKey === "trailingComments" || childKey === "innerComments") continue;
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === "object" && typeof (child as { type?: unknown }).type === "string") visit(child as Node, node, childKey);
      }
    }
  };
  for (const statement of program.body) visit(statement, null, "body");
  return found;
}

describe("no module-level fetch alias in src", () => {
  it("finds the aliases it is meant to find", () => {
    expect(moduleLevelFetchAliases("const f = fetch;")).toEqual(["fetch"]);
    expect(moduleLevelFetchAliases("export const f = globalThis.fetch;")).toEqual(["globalThis.fetch"]);
    expect(moduleLevelFetchAliases("const f = globalThis.fetch.bind(globalThis);")).toEqual(["globalThis.fetch"]);
    expect(moduleLevelFetchAliases("const f = fetch.bind(globalThis);")).toEqual(["fetch"]);
    expect(moduleLevelFetchAliases("const c = { send: fetch };")).toEqual(["fetch"]);
    expect(moduleLevelFetchAliases("import { fetch } from \"undici\";")).toEqual(["fetch"]);
    expect(moduleLevelFetchAliases("const f = globalThis[\"fetch\"] as typeof fetch;")).toEqual(["globalThis[\"fetch\"]"]);
  });

  it("leaves calls and call-time reads alone", () => {
    expect(moduleLevelFetchAliases("await fetch(url); globalThis.fetch(url);")).toEqual([]);
    expect(moduleLevelFetchAliases("function f() { const g = fetch; return g(url); }")).toEqual([]);
    expect(moduleLevelFetchAliases("const f = (x = fetch) => x(url);")).toEqual([]);
    expect(moduleLevelFetchAliases("type F = typeof fetch; const o = { fetch: 1 }; o.fetch;")).toEqual([]);
  });

  it("src modules hold no module-level reference to fetch", () => {
    const offenders = moduleFiles("src", ".ts").flatMap(file =>
      moduleLevelFetchAliases(readFileSync(join("src", file), "utf8")).map(text => `${file}: ${text}`));
    expect(offenders).toEqual([]);
  });
});
