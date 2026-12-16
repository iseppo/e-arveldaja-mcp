/**
 * Leaf coverage of a route schema by a set of answers: every schema path must
 * be present and non-empty (a non-empty string, array or record, a non-null
 * value) in at least one answer, and every union branch must be taken by at
 * least one, including the root's own branches (a route's answer variants,
 * required as `#n`). A requirement no answer meets is reported as "leaf unreached".
 * Arrays of `never` (a contract slot the route never fills) are not required.
 *
 * Requirements are keyed by their enclosing union branches as well as their path
 * (`results[].pool.relief_eur @ #0 > results[]#1`: the path inside root variant 0
 * and row branch 1), so two branches at one path (a variant's row union and
 * another variant's row schema, or two row kinds sharing a key) are never one
 * requirement: each branch's own leaves must be reached inside that branch.
 */
import type { z } from "zod";
import { elementOf, nodeKind, recordValueOf, shapeOf, tupleItemsOf, unionMembers } from "./schema-walk.js";

const isEmpty = (value: unknown): boolean =>
  value === null
  || (typeof value === "string" && value.length === 0)
  || (Array.isArray(value) && value.length === 0)
  || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0);

/** A requirement: the path, then the union branches that enclose it (outermost first). */
const keyOf = (path: string, scope: readonly string[]): string => scope.length ? `${path} @ ${scope.join(" > ")}` : path;

/** Whether a schema slot can never hold a value: every member `never`, or an array of `never` only. */
function neverFilled(schema: z.ZodType): boolean {
  return unionMembers(schema).every(member => nodeKind(member) === "never"
    || (nodeKind(member) === "array" && unionMembers(elementOf(member)).every(item => nodeKind(item) === "never")));
}

/** A leaf the producer always leaves empty (every member the literal "" or null): reached when present. */
const alwaysEmpty = (members: readonly z.ZodType[]): boolean => members.every(member => {
  const def = (member as unknown as { _zod: { def: { type: string; values?: unknown[] } } })._zod.def;
  return def.type === "null" || (def.type === "literal" && def.values?.length === 1 && def.values[0] === "");
});

/** The children of one union member: [child schema, child path]. */
function childrenOf(member: z.ZodType, path: string): Array<[z.ZodType, string]> {
  const kind = nodeKind(member);
  if (kind === "object") return Object.entries(shapeOf(member)).map(([key, child]) => [child, path ? `${path}.${key}` : key]);
  if (kind === "array") return [[elementOf(member), `${path}[]`]];
  if (kind === "record") return [[recordValueOf(member), path ? `${path}.*` : "*"]];
  if (kind === "tuple") return tupleItemsOf(member).map((item, index) => [item, `${path}[${index}]`]);
  return [];
}

/** The requirements a schema sets: each path, plus `path#n` for each union branch, each within its enclosing branches. */
export function coverageRequirements(schema: z.ZodType): string[] {
  const out = new Set<string>();
  const visit = (current: z.ZodType, path: string, scope: readonly string[], depth: number): void => {
    if (depth > 40) throw new Error(`schema deeper than 40 at ${path}`);
    if (neverFilled(current)) return;
    if (path) out.add(keyOf(path, scope));
    const members = unionMembers(current);
    members.forEach((member, index) => {
      if (nodeKind(member) === "never") return;
      if (members.length > 1) out.add(keyOf(`${path}#${index}`, scope));
      const inner = members.length > 1 ? [...scope, `${path}#${index}`] : scope;
      for (const [child, childPath] of childrenOf(member, path)) visit(child, childPath, inner, depth + 1);
    });
  };
  visit(schema, "", [], 0);
  return [...out];
}

/** The requirements the answers meet. */
export function coverageReached(schema: z.ZodType, answers: readonly unknown[]): Set<string> {
  const reached = new Set<string>();
  const visit = (current: z.ZodType, value: unknown, path: string, scope: readonly string[]): void => {
    if (value === undefined) return;
    const members = unionMembers(current);
    if (path && (!isEmpty(value) || ((value === "" || value === null) && alwaysEmpty(members)))) reached.add(keyOf(path, scope));
    if (value === null) return;
    members.forEach((member, index) => {
      if (!member.safeParse(value).success) return;
      if (members.length > 1) reached.add(keyOf(`${path}#${index}`, scope));
      descend(member, value, path, members.length > 1 ? [...scope, `${path}#${index}`] : scope);
    });
  };
  const descend = (member: z.ZodType, value: unknown, path: string, scope: readonly string[]): void => {
    const kind = nodeKind(member);
    if (kind === "object" && typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(shapeOf(member))) visit(child, (value as Record<string, unknown>)[key], path ? `${path}.${key}` : key, scope);
    } else if (kind === "array" && Array.isArray(value)) {
      for (const item of value) visit(elementOf(member), item, `${path}[]`, scope);
    } else if (kind === "record" && typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) visit(recordValueOf(member), item, path ? `${path}.*` : "*", scope);
    } else if (kind === "tuple" && Array.isArray(value)) {
      tupleItemsOf(member).forEach((item, index) => visit(item, value[index], `${path}[${index}]`, scope));
    }
  };
  for (const answer of answers) visit(schema, answer, "", []);
  return reached;
}

/** "leaf unreached: <path>" for every requirement no answer meets (empty = fully covered). */
export function unreachedLeaves(schema: z.ZodType, answers: readonly unknown[]): string[] {
  const reached = coverageReached(schema, answers);
  return coverageRequirements(schema).filter(requirement => !reached.has(requirement)).map(requirement => `leaf unreached: ${requirement}`);
}
