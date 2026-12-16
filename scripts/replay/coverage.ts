/**
 * Leaf coverage of a route schema by a set of answers: every schema path must
 * be present and non-empty (a non-empty string, array or record, a non-null
 * value) in at least one answer, and every union branch must be taken by at
 * least one, including the root's own branches (a route's answer variants,
 * required as `#n`). A requirement no answer meets is reported as "leaf unreached".
 * Arrays of `never` (a contract slot the route never fills) are not required.
 */
import type { z } from "zod";
import { elementOf, nodeKind, recordValueOf, schemaNodes, shapeOf, tupleItemsOf, unionMembers } from "./schema-walk.js";

const isEmpty = (value: unknown): boolean =>
  value === null
  || (typeof value === "string" && value.length === 0)
  || (Array.isArray(value) && value.length === 0)
  || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0);

/** The requirements a schema sets: each path, plus `path#n` for each union branch. */
export function coverageRequirements(schema: z.ZodType): string[] {
  const nodes = schemaNodes(schema);
  const never = nodes.filter(node => node.kind === "never").map(node => node.path);
  const underNever = (path: string) => never.some(prefix => path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`));
  const arraysOfNever = new Set(never.filter(path => path.endsWith("[]")).map(path => path.slice(0, -2)));
  const out: string[] = [];
  for (const node of nodes) {
    // The root's own union (answer variants) is required branch by branch.
    if (!node.path) {
      if (node.branches > 1) for (let index = 0; index < node.branches; index++) out.push(`#${index}`);
      continue;
    }
    if (underNever(node.path) || arraysOfNever.has(node.path)) continue;
    out.push(node.path);
    if (node.branches > 1) for (let index = 0; index < node.branches; index++) out.push(`${node.path}#${index}`);
  }
  return out;
}

/** The requirements the answers meet. */
export function coverageReached(schema: z.ZodType, answers: readonly unknown[]): Set<string> {
  const reached = new Set<string>();
  const visit = (current: z.ZodType, value: unknown, path: string): void => {
    if (value === undefined) return;
    if (path && !isEmpty(value)) reached.add(path);
    if (value === null) return;
    const members = unionMembers(current);
    members.forEach((member, index) => {
      if (!member.safeParse(value).success) return;
      if (members.length > 1) reached.add(`${path}#${index}`);
      descend(member, value, path);
    });
  };
  const descend = (member: z.ZodType, value: unknown, path: string): void => {
    const kind = nodeKind(member);
    if (kind === "object" && typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(shapeOf(member))) visit(child, (value as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    } else if (kind === "array" && Array.isArray(value)) {
      for (const item of value) visit(elementOf(member), item, `${path}[]`);
    } else if (kind === "record" && typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) visit(recordValueOf(member), item, path ? `${path}.*` : "*");
    } else if (kind === "tuple" && Array.isArray(value)) {
      tupleItemsOf(member).forEach((item, index) => visit(item, value[index], `${path}[${index}]`));
    }
  };
  for (const answer of answers) visit(schema, answer, "");
  return reached;
}

/** "leaf unreached: <path>" for every requirement no answer meets (empty = fully covered). */
export function unreachedLeaves(schema: z.ZodType, answers: readonly unknown[]): string[] {
  const reached = coverageReached(schema, answers);
  return coverageRequirements(schema).filter(requirement => !reached.has(requirement)).map(requirement => `leaf unreached: ${requirement}`);
}
