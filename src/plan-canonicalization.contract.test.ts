import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { parse } from "@babel/parser";
import { expect, it } from "vitest";
import { moduleFiles } from "../scripts/architecture-ast.js";

it("imports shared plan helpers directly without domain re-exports", () => {
  const helpers = new Set(["canonicalPlanJson", "stripUndefinedDeep"]);
  const owner = "plan-canonicalization.js";
  const consumers = new Set<string>();
  const definitions: string[] = [];
  for (const file of moduleFiles("src", ".ts")) {
    const source = readFileSync(posix.join("src", file), "utf8");
    const resolve = (path: string) => posix.join(posix.dirname(file), path);
    const { program } = parse(source, { sourceType: "module", plugins: ["typescript"] });
    for (const statement of program.body) {
      if (statement.type === "ImportDeclaration") {
        for (const spec of statement.specifiers) {
          if (spec.type !== "ImportSpecifier") continue;
          const name = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (!helpers.has(name)) continue;
          expect(resolve(statement.source.value), file).toBe(owner);
          consumers.add(file);
        }
      } else if (statement.type === "ExportNamedDeclaration") {
        const declaration = statement.declaration;
        if (declaration?.type === "FunctionDeclaration" && declaration.id && helpers.has(declaration.id.name)) {
          definitions.push(file + ":" + declaration.id.name);
        }
        if (declaration?.type === "VariableDeclaration") {
          for (const { id } of declaration.declarations) {
            if (id.type === "Identifier" && helpers.has(id.name)) definitions.push(file + ":" + id.name);
          }
        }
        for (const spec of statement.specifiers) {
          const name = spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
          expect(helpers.has(name), file).toBe(false);
        }
      } else if (statement.type === "ExportAllDeclaration") {
        expect(resolve(statement.source.value), file).not.toBe(owner);
      }
    }
  }
  expect(definitions.sort()).toEqual(["plan-canonicalization.ts:canonicalPlanJson", "plan-canonicalization.ts:stripUndefinedDeep"]);
  expect([...consumers]).toEqual(expect.arrayContaining([
    "camt/executor.ts", "wise/executor.ts", "banking/reconciliation/projection.ts",
    "receipts/batch-operations.ts", "tools/lightyear-investments.ts",
  ]));
});
