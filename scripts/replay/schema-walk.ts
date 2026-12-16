/**
 * Walks a route schema (zod v4) into its JSON paths. A path is the dotted key
 * path with `[]` for any array index and `*` for any record key, e.g.
 * `result.execution.skipped[].journal_ids[]`. Used by the exemption contract
 * (compare.ts), the fixture leaf coverage and the mutation generator.
 */
import type { z } from "zod";

/** The kinds of node a path can name. A leaf is a primitive, literal or enum. */
export type NodeKind = "leaf" | "object" | "array" | "record" | "tuple" | "unknown" | "never";

export interface SchemaNode {
  path: string;
  kind: NodeKind;
  /** The key may be absent (`.optional()`). */
  optional: boolean;
  /** The value may be null (`.nullable()`). */
  nullable: boolean;
  /** Union branches at this path (1 when it is no union). */
  branches: number;
  /** The zod types of the branches here (e.g. "string", "literal", "object"). */
  types: string[];
  /**
   * An object branch here accepts keys its shape does not name: a catchall (kept) or a plain
   * z.object (stripped before comparison). Strict objects reject them.
   */
  open: boolean;
}

type Def = { type: string; [key: string]: unknown };
const defOf = (schema: z.ZodType): Def => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** The schema under optional / nullable / lazy / pipe wrappers, with the wrappers it passed. */
export function unwrapSchema(schema: z.ZodType): { schema: z.ZodType; optional: boolean; nullable: boolean } {
  let current = schema;
  let optional = false;
  let nullable = false;
  for (;;) {
    const def = defOf(current);
    if (def.type === "optional") { optional = true; current = def.innerType as z.ZodType; continue; }
    if (def.type === "nullable") { nullable = true; current = def.innerType as z.ZodType; continue; }
    if (def.type === "lazy") { current = (def.getter as () => z.ZodType)(); continue; }
    if (def.type === "pipe") { current = def.in as z.ZodType; continue; }
    return { schema: current, optional, nullable };
  }
}

const LEAF_TYPES = new Set(["string", "number", "boolean", "literal", "enum", "null", "undefined", "bigint"]);

/** The union members of a schema (the schema itself when it is no union), each unwrapped. */
export function unionMembers(schema: z.ZodType): z.ZodType[] {
  const inner = unwrapSchema(schema).schema;
  const def = defOf(inner);
  return def.type === "union" ? (def.options as z.ZodType[]).flatMap(unionMembers) : [inner];
}

export function nodeKind(schema: z.ZodType): NodeKind {
  const def = defOf(unwrapSchema(schema).schema);
  if (LEAF_TYPES.has(def.type)) return "leaf";
  if (def.type === "object") return "object";
  if (def.type === "array") return "array";
  if (def.type === "record") return "record";
  if (def.type === "tuple") return "tuple";
  if (def.type === "never") return "never";
  return "unknown";
}

/** Whether an object schema accepts unnamed keys (a catchall, or a plain z.object that strips them). */
export function isOpenObject(schema: z.ZodType): boolean {
  const def = defOf(unwrapSchema(schema).schema);
  if (def.type !== "object") return false;
  const catchall = def.catchall as z.ZodType | undefined;
  return catchall === undefined || defOf(catchall).type !== "never";
}

/** The object shape of an object schema. */
export function shapeOf(schema: z.ZodType): Record<string, z.ZodType> {
  return defOf(unwrapSchema(schema).schema).shape as Record<string, z.ZodType>;
}

/** The element schema of an array schema. */
export function elementOf(schema: z.ZodType): z.ZodType {
  return defOf(unwrapSchema(schema).schema).element as z.ZodType;
}

/** The value schema of a record schema. */
export function recordValueOf(schema: z.ZodType): z.ZodType {
  return defOf(unwrapSchema(schema).schema).valueType as z.ZodType;
}

/** The item schemas of a tuple schema. */
export function tupleItemsOf(schema: z.ZodType): z.ZodType[] {
  return defOf(unwrapSchema(schema).schema).items as z.ZodType[];
}

/** Every path of the schema with its node kinds (a union path lists each branch's kind once). */
export function schemaNodes(schema: z.ZodType): SchemaNode[] {
  const nodes = new Map<string, SchemaNode & { kinds: Set<NodeKind> }>();
  const visit = (current: z.ZodType, path: string, depth: number): void => {
    if (depth > 40) throw new Error(`schema deeper than 40 at ${path}`);
    const { optional, nullable } = unwrapSchema(current);
    const members = unionMembers(current);
    for (const member of members) {
      const kind = nodeKind(member);
      const node = nodes.get(path) ?? { path, kind, optional: false, nullable: false, branches: 0, types: [], open: false, kinds: new Set<NodeKind>() };
      node.open ||= isOpenObject(member);
      const type = defOf(unwrapSchema(member).schema).type;
      if (!node.types.includes(type)) node.types.push(type);
      node.optional ||= optional || unwrapSchema(member).optional;
      node.nullable ||= nullable || unwrapSchema(member).nullable || defOf(member).type === "null";
      node.kinds.add(kind);
      node.branches = members.length;
      nodes.set(path, node);
      if (kind === "object") for (const [key, child] of Object.entries(shapeOf(member))) visit(child, path ? `${path}.${key}` : key, depth + 1);
      if (kind === "array") visit(elementOf(member), `${path}[]`, depth + 1);
      if (kind === "record") visit(recordValueOf(member), path ? `${path}.*` : "*", depth + 1);
      if (kind === "tuple") tupleItemsOf(member).forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
    }
  };
  visit(schema, "", 0);
  return [...nodes.values()].map(({ kinds, ...node }) => ({
    ...node,
    // A path whose branches mix kinds (a leaf or an object) is a leaf only if every branch is.
    kind: kinds.size === 1 ? node.kind : kinds.has("object") ? "object" : kinds.has("array") ? "array" : node.kind,
  }));
}

/**
 * The pattern of a concrete value path: array indices become `[]`. Record keys
 * stay literal here; a pattern matches them with `*`.
 */
export function patternOf(path: ReadonlyArray<string | number>): string {
  let out = "";
  for (const part of path) out += typeof part === "number" ? "[]" : out ? `.${part}` : part;
  return out;
}

/** Whether a concrete path pattern (from patternOf) matches a schema/exemption pattern (`*` = one key, `[n]` = a tuple index). */
export function matchesPattern(path: string, pattern: string): boolean {
  if (path === pattern) return true;
  if (!pattern.includes("*") && !/\[\d+\]/.test(pattern)) return false;
  const regex = new RegExp(`^${pattern.split(/(\*|\[\d+\])/).map(part => part === "*" ? "[^.\\[]+" : /^\[\d+\]$/.test(part) ? "\\[\\]" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}$`);
  return regex.test(path);
}
