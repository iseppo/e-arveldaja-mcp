import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Node } from "@babel/types";

// Keep in sync with tsconfig.json. Compare with dist independently after a clean
// build so a changed compiler exclusion or a stale output cannot hide an edge.
export function moduleFiles(root: string, extension: ".ts" | ".js", dir = ""): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (extension === ".ts" && (/^__(fixtures|integration)__$/.test(file) || /\.(test|d)\.ts$/.test(file))) return [];
    if (entry.isDirectory()) return moduleFiles(root, extension, file);
    if (!entry.isFile()) throw new Error(`Unexpected entry: ${file}`);
    return file.endsWith(extension) ? [file] : [];
  }).sort();
}

export function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const child of value) walk(child, visit);
  } else if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
    visit(value as Node);
    for (const child of Object.values(value)) walk(child, visit);
  }
}

export function unwrap(node: Node): Node {
  switch (node.type) {
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TSInstantiationExpression":
      return unwrap(node.expression);
    default: return node;
  }
}

export function literal(node: Node): string | undefined {
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked ?? undefined;
}

export function memberName(node: Node): string | undefined {
  if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return;
  return !node.computed && node.property.type === "Identifier" ? node.property.name : literal(node.property);
}
