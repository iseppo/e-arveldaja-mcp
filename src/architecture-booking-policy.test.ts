import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { parse } from "@babel/parser";
import { expect, it } from "vitest";
import { memberName, unwrap, walk } from "../scripts/architecture-ast.js";

// A barrel is a dependency too. Inspect every allowed local dependency in turn.
const pure = new Set([
  "lightyear/journal-evidence.ts", "account-postings.ts", "money.ts",
  "purchase-invoice-policy.ts", "purchase-invoice-totals.ts", "purchase-invoice-readback-numbers.ts",
]);
const source = (file: string) => readFileSync("src/" + file, "utf8");
const program = (code: string) => parse(code, {
  sourceType: "module", plugins: ["typescript"], createImportExpressions: true,
}).program;
function target(file: string, specifier: string) {
  return specifier.startsWith(".")
    ? posix.join(posix.dirname(file), specifier.replace(/\.js$/, ".ts"))
    : specifier;
}

function unexpected(file: string, code: string) {
  const issues: string[] = [];
  const diagnostics = new Set<number>();
  walk(program(code), node => {
    // The existing reporting fallback in effectiveGross warns on missing data.
    // Allow only that diagnostic, never environment reads in decision code.
    if (file === "money.ts" && node.type === "CallExpression" &&
        code.slice(node.callee.start!, node.callee.end!) === "process.stderr.write" &&
        code.slice(node.start!, node.end!).includes("has no gross_price or base_gross_price")) {
      diagnostics.add(node.callee.start!);
    }
    if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
      if (!node.source || (node.type === "ImportDeclaration" ? node.importKind : node.exportKind) === "type") return;
      const path = target(file, node.source.value);
      if (path !== "node:util" && !pure.has(path)) issues.push(path);
    }
    if (node.type === "ImportExpression" || node.type === "TSImportEqualsDeclaration") issues.push("dynamic import");
    if (node.type === "Identifier" && ["fetch", "require", "process", "globalThis", "Date", "performance", "setTimeout"].includes(node.name)) {
      if (!diagnostics.has(node.start!)) issues.push(node.name);
    }
    if (memberName(node) === "random") issues.push("random");
  });
  return issues;
}

// Check direct named calls. Refusal before a write is covered by workflow tests.
function calls(file: string, code: string, owner: string, name: string) {
  const ast = program(code);
  const bindings = new Set<string>();
  for (const node of ast.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type" || target(file, node.source.value) !== owner) continue;
    for (const spec of node.specifiers) {
      if (spec.type === "ImportSpecifier" && spec.importKind !== "type" &&
          spec.imported.type === "Identifier" && spec.imported.name === name) bindings.add(spec.local.name);
    }
  }
  let called = false;
  walk(ast, node => {
    if (node.type !== "CallExpression") return;
    const fn = unwrap(node.callee);
    if (fn.type === "Identifier" && bindings.has(fn.name)) called = true;
  });
  return called;
}

it.each([...pure])("%s uses only reviewed pure dependencies", file => {
  expect(unexpected(file, source(file))).toEqual([]);
});
it.each(["api/purchase-invoices.api.ts", "documents/operations.ts", "documents/reading-operations.ts"])(
  "%s checks the shared purchase registration policy", file => {
    expect(calls(file, source(file), "purchase-invoice-policy.ts", "purchaseRegistrationRefusal")).toBe(true);
  },
);
it.each([
  ["lightyear/run.ts", "lightyear/coverage.ts", "coverageOf"],
  ["lightyear/coverage.ts", "lightyear/numbers.ts", "isUnchanged"],
  ["tools/lightyear-executor.ts", "lightyear/journal-evidence.ts", "checkJournalDetail"],
  ["tools/lightyear-executor.ts", "lightyear/numbers.ts", "isUnchanged"],
] as const)("%s checks Lightyear journal evidence through %s", (file, policy, name) => {
  expect(calls(file, source(file), policy, name)).toBe(true);
});
it("detects unreviewed re-exports, dynamic reads, ambient time and missing calls", () => {
  expect(unexpected("policy.ts", 'export * from "./barrel.js"; import("node:fs"); Date.now(); process.env;'))
    .toEqual(["barrel.ts", "dynamic import", "Date", "process"]);
  const uses = (code: string) => calls("tools/test.ts", code, "policy.ts", "check");
  expect(uses('import {check as prove} from "../policy.js"; prove();')).toBe(true);
  expect(uses('import {check} from "../policy.js"; // check()')).toBe(false);
  expect(uses('import {check} from "../other.js"; check()')).toBe(false);
});
