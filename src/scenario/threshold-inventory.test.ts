import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { moduleFiles } from "../../scripts/architecture-ast.js";
import { CONSTANT_BOUNDARIES, THRESHOLD_CATEGORIES, THRESHOLD_INVENTORY, type ConstantBoundary } from "../__fixtures__/boundary-mutation.js";

// Astra EV2 D (S8): a numeric decision threshold must not appear in production
// without being registered as a constant boundary (probed and mutation-checked)
// or listed in THRESHOLD_INVENTORY with its category.
//
// Detection rule (static, per module, by name):
// - a threshold is a module-level `const NAME = <numeric literal expression>`
//   with an UPPER_CASE name, in any production module under src/;
// - it is detected when its value reaches a decision: an operand of `<`, `<=`,
//   `>` or `>=` (through arithmetic, `??`, `||`, `?:`, unary minus and Math.*
//   calls such as Math.abs/Math.max), through local `const`/`let`
//   initialisers or parameter defaults that are themselves compared, or as an
//   argument at a parameter position that some function of src/ (matched by
//   name) compares, transitively, or as a value returned by a function
//   (matched by name, called as a plain function) whose call result is
//   compared, transitively (a limit computed by a helper, compared by its caller).
// Not detected (scope, stated honestly): inline numeric literals (`<= 0.02`,
// a parameter default `relative = 0.001`), constants in equality comparisons
// (`===`), slice bounds (`.slice(0, N)`: an evidence-selection window is
// registered by hand, see `selection` in CONSTANT_BOUNDARIES), values returned
// by a method call, values held in objects, arrays or class fields, constants read
// through a namespace or property access, and functions passed by reference
// or called through a member of another name. Those need review by hand.

const SRC = fileURLToPath(new URL("../", import.meta.url));

/** The Babel AST fields the scan reads. */
interface Node {
  type: string; loc?: { start: { line: number } }; operator?: string; name?: string; kind?: string;
  left?: Node; right?: Node; argument?: Node; expression?: Node; consequent?: Node; alternate?: Node;
  callee?: Node; object?: Node; property?: Node; arguments?: Node[]; body?: Node | Node[];
  declaration?: Node; declarations?: Node[]; id?: Node; init?: Node; key?: Node; params?: Node[];
}
const SKIP = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments", "typeAnnotation", "returnType", "typeParameters"]);
function* children(node: Node): Generator<Node> {
  const isNode = (value: unknown): value is Node => typeof (value as Node | null)?.type === "string";
  for (const [key, value] of Object.entries(node)) {
    if (SKIP.has(key)) continue;
    if (Array.isArray(value)) { for (const child of value) if (isNode(child)) yield child; }
    else if (isNode(value)) yield value;
  }
}
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const RELATIONAL = new Set(["<", "<=", ">", ">="]);
const WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"]);

const isNumeric = (node: Node | null | undefined): boolean => !!node && (node.type === "NumericLiteral" ||
  (node.type === "UnaryExpression" && node.operator === "-" && isNumeric(node.argument)) ||
  (node.type === "BinaryExpression" && ["*", "/", "+", "-"].includes(node.operator!) && isNumeric(node.left) && isNumeric(node.right)) ||
  (WRAPPERS.has(node.type) && isNumeric(node.expression)));

/** Identifiers whose numeric value flows into `node`. */
function flow(node: Node | null | undefined, out = new Set<string>()): Set<string> {
  if (!node) return out;
  if (node.type === "Identifier") out.add(node.name!);
  else if (node.type === "BinaryExpression" && ["+", "-", "*", "/", "%", "**"].includes(node.operator!)) { flow(node.left, out); flow(node.right, out); }
  else if (node.type === "LogicalExpression") { flow(node.left, out); flow(node.right, out); }
  else if (node.type === "ConditionalExpression") { flow(node.consequent, out); flow(node.alternate, out); }
  else if (node.type === "UnaryExpression") flow(node.argument, out);
  else if (WRAPPERS.has(node.type)) flow(node.expression, out);
  else if (node.type === "CallExpression" && node.callee!.type === "MemberExpression" && node.callee!.object!.name === "Math") for (const arg of node.arguments!) flow(arg, out);
  // A plain function call's result: the token `()name` marks it, so the values that function returns are
  // followed (see `returning`). Method calls are left out: `.slice()` would match any src function named slice.
  else if (node.type === "CallExpression" && node.callee!.type === "Identifier") out.add(`()${node.callee!.name}`);
  return out;
}

/** Nodes of a function (or program) body, not descending into nested functions. */
function* own(root: Node): Generator<Node> {
  const stack = [...children(root)];
  while (stack.length > 0) {
    const node = stack.pop()!;
    yield node;
    if (!FUNCTIONS.has(node.type)) stack.push(...children(node));
  }
}
const calleeName = (call: Node): string | undefined => call.callee!.type === "Identifier" ? call.callee!.name :
  call.callee!.type === "MemberExpression" && call.callee!.property!.type === "Identifier" ? call.callee!.property!.name : undefined;

/** Threshold name → `file:line` of each read that reaches a decision, over `sources` (file → text). */
export function detectThresholds(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const programs = new Map([...sources].map(([file, text]) => [file, parse(text, { sourceType: "module", plugins: ["typescript"] }).program as unknown as Node]));
  const constants = new Set<string>();
  for (const program of programs.values()) {
    for (let statement of program.body as Node[]) {
      if (statement.type === "ExportNamedDeclaration" && statement.declaration) statement = statement.declaration;
      if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue;
      for (const declaration of statement.declarations!) {
        if (declaration.id!.type === "Identifier" && /^[A-Z][A-Z0-9_]*$/.test(declaration.id!.name!) && isNumeric(declaration.init)) constants.add(declaration.id!.name!);
      }
    }
  }
  const functions: Array<{ file: string; fn: Node; name?: string }> = [];
  for (const [file, program] of programs) {
    const visit = (node: Node, name?: string): void => {
      if (FUNCTIONS.has(node.type)) functions.push({ file, fn: node, name: node.id?.name ?? node.key?.name ?? name });
      const childName = node.type === "VariableDeclarator" && node.id!.type === "Identifier" ? node.id!.name :
        node.type === "ObjectProperty" && node.key?.type === "Identifier" ? node.key.name : undefined;
      for (const child of children(node)) visit(child, childName);
    };
    visit(program);
  }
  const decisionParams = new Map<string, Set<number>>();
  /** Functions whose call result reaches a decision: what they return does too. */
  const returning = new Set<string>();
  const reaching = (fn: Node, name?: string): Set<string> => {
    const out = new Set<string>();
    const locals: Array<[string, Set<string>]> = [];
    if (name !== undefined && returning.has(name) && fn.body && !Array.isArray(fn.body) && fn.body.type !== "BlockStatement") flow(fn.body, out);
    for (const node of own(fn)) {
      if (name !== undefined && returning.has(name) && node.type === "ReturnStatement") flow(node.argument, out);
      if (node.type === "BinaryExpression" && RELATIONAL.has(node.operator!)) { flow(node.left, out); flow(node.right, out); }
      if (node.type === "CallExpression") {
        const positions = decisionParams.get(calleeName(node) ?? "");
        node.arguments!.forEach((arg, index) => { if (positions?.has(index)) flow(arg, out); });
      }
      if (node.type === "VariableDeclarator" && node.id!.type === "Identifier" && node.init) locals.push([node.id!.name!, flow(node.init)]);
    }
    for (const param of fn.params ?? []) if (param.type === "AssignmentPattern" && param.left!.type === "Identifier") locals.push([param.left!.name!, flow(param.right)]);
    for (let changed = true; changed;) {
      changed = false;
      for (const [name, from] of locals) if (out.has(name)) for (const source of from) if (!out.has(source)) { out.add(source); changed = true; }
    }
    return out;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const { fn, name } of functions) {
      if (!name) continue;
      const reached = reaching(fn, name);
      for (const token of reached) if (token.startsWith("()") && !returning.has(token.slice(2))) { returning.add(token.slice(2)); changed = true; }
      const positions = decisionParams.get(name) ?? new Set<number>();
      const before = positions.size;
      (fn.params ?? []).forEach((param, index) => {
        const id = param.type === "AssignmentPattern" ? param.left! : param;
        if (id.type === "Identifier" && reached.has(id.name!)) positions.add(index);
      });
      if (positions.size > before) { decisionParams.set(name, positions); changed = true; }
    }
  }
  const hits = new Map<string, string[]>();
  const hit = (name: string, file: string, node: Node) => { if (constants.has(name)) (hits.get(name) ?? hits.set(name, []).get(name)!).push(`${file}:${node.loc!.start.line}`); };
  for (const { file, fn, name } of functions) {
    const reached = reaching(fn, name);
    for (const node of own(fn)) if (node.type === "Identifier" && reached.has(node.name!)) hit(node.name!, file, node);
  }
  for (const [file, program] of programs) {
    for (const node of own(program)) if (node.type === "BinaryExpression" && RELATIONAL.has(node.operator!)) for (const name of [...flow(node.left), ...flow(node.right)]) hit(name, file, node);
  }
  return hits;
}

const production = () => new Map(moduleFiles(SRC, ".ts").map(file => [file, readFileSync(join(SRC, file), "utf8")]));
const registered = new Set(Object.values(CONSTANT_BOUNDARIES).map(boundary => boundary.constant as string));
/** Registered evidence-selection windows (`.slice(0, N)`), a form the scan does not detect (see `pointwise`). */
const selectionWindows = new Set(Object.values(CONSTANT_BOUNDARIES as Record<string, ConstantBoundary>)
  .filter(boundary => boundary.pointwise !== undefined && boundary.site.includes(".slice(")).map(boundary => boundary.constant));

describe("S8 threshold inventory (Astra EV2 D)", () => {
  const detected = detectThresholds(production());

  it("every detected decision threshold is a registered constant boundary or listed with its category", () => {
    const unlisted = [...detected.keys()].filter(name => !registered.has(name) && !(name in THRESHOLD_INVENTORY));
    expect(unlisted.map(name => `${name} at ${detected.get(name)!.join(", ")}`)).toEqual([]);
  });

  it("the inventory names no constant the scan no longer detects, and nothing registered twice", () => {
    expect(Object.keys(THRESHOLD_INVENTORY).filter(name => !detected.has(name))).toEqual([]);
    expect(Object.keys(THRESHOLD_INVENTORY).filter(name => registered.has(name))).toEqual([]);
    expect([...registered].filter(name => !detected.has(name) && !selectionWindows.has(name))).toEqual([]);
    // A selection window the scan starts to detect drops its by-hand registration reason.
    expect([...selectionWindows].filter(name => detected.has(name))).toEqual([]);
    for (const category of new Set(Object.values(THRESHOLD_INVENTORY))) expect(THRESHOLD_CATEGORIES[category].length).toBeGreaterThan(60);
  });

  it("reports the inventory (registered / exempt by category / ocr_followon / unprobed): no threshold is left unprobed", () => {
    const byCategory: Record<string, number> = {};
    for (const category of Object.values(THRESHOLD_INVENTORY)) byCategory[category] = (byCategory[category] ?? 0) + 1;
    console.info(`thresholds detected: ${detected.size}; registered: ${registered.size} (${[...registered].join(", ")}); by category: ${JSON.stringify(byCategory)}; ` +
      `ocr_followon (F-OCR-THRESHOLD-PROBES, not exempt): ${byCategory.ocr_followon ?? 0}; unprobed: ${byCategory.unprobed ?? 0}`);
    expect(registered.size - selectionWindows.size + Object.keys(THRESHOLD_INVENTORY).length).toBe(detected.size);
    // Owner decision 2026-12-16: every decision threshold is probed; the OCR geometry ones are the tracked follow-on.
    expect(byCategory.unprobed ?? 0).toBe(0);
    expect(byCategory.ocr_followon).toBe(15);
  });

  // The rule itself, on synthetic modules: each form it claims is detected, each form it leaves out is not.
  it("detects a threshold compared directly, through a local, a default, Math.abs, or passed to a comparing function", () => {
    const found = detectThresholds(new Map([
      ["a.ts", [
        "export const DIRECT = 5;", "export const VIA_LOCAL = 0.1;", "export const VIA_DEFAULT = 2;", "export const VIA_ABS = 0.02;", "export const VIA_ARG = 0.01;",
        "export const PAGE = 50 * 2;", "export const EQUAL_ONLY = 3;", "export const UNUSED = 9;",
        "export function within(a: number, b: number, relative = 0.001) { return Math.abs(a - b) <= Math.max(0.02, b * relative); }",
        "export function decide(x: number, opts?: { t?: number }, limit = VIA_DEFAULT) {",
        "  const t = opts?.t ?? VIA_LOCAL;",
        "  const cents = Math.round(t * 100);",
        "  if (x > DIRECT || x * 100 < cents || x >= limit || Math.abs(x) <= VIA_ABS) return true;",
        "  if (x === EQUAL_ONLY) return true;",
        "  return within(x, 1, VIA_ARG) && [1, 2].slice(0, PAGE).length === 2;",
        "}",
      ].join("\n")],
    ]));
    expect([...found.keys()].sort()).toEqual(["DIRECT", "VIA_ABS", "VIA_ARG", "VIA_DEFAULT", "VIA_LOCAL"]);
  });

  it("detects a threshold returned by a helper whose result its caller compares (Astra EV3 I4), not a slice bound", () => {
    const found = detectThresholds(new Map([
      ["b.ts", [
        "export const RELATIVE = 0.03;", "export const FLOOR = 100;", "export const WINDOW = 10;", "export const UNCOMPARED = 0.5;",
        "export function limitCents(base: number) { return Math.max(FLOOR, Math.round(base * RELATIVE)); }",
        "const scaled = (base: number) => base * UNCOMPARED;",
        "export function plan(diff: number, base: number, rows: number[]) {",
        "  const limit = limitCents(base);",
        "  scaled(base);",
        "  return Math.abs(diff) > limit && rows.slice(0, WINDOW).length > 0;",
        "}",
      ].join("\n")],
    ]));
    expect([...found.keys()].sort()).toEqual(["FLOOR", "RELATIVE"]);
  });
});
