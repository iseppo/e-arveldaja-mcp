import { describe, expect, it } from "vitest";
import { comparePayloads } from "../scripts/replay/compare.js";
import { EXEMPTIONS, type Exemption } from "../scripts/replay/exemptions.js";
import { ROUTE_IDS, ROUTES } from "../scripts/replay/routes.js";
import { matchesPattern, schemaNodes, type SchemaNode } from "../scripts/replay/schema-walk.js";

// The reviewed exemption list (scripts/replay/exemptions.ts) stays minimal and
// leaf-only: each entry names a real path of each route it lists, a volatile or
// display entry never covers a subtree, and nothing that carries a decision
// (stored text, amounts, ids, codes, dates) is exempt.

const nodesOf = new Map(ROUTE_IDS.map(id => [id, schemaNodes(ROUTES[id].schema)]));
const matching = (entry: Exemption, id: typeof ROUTE_IDS[number]): SchemaNode[] =>
  nodesOf.get(id)!.filter(node => matchesPattern(entry.path, node.path));

/** Keys that carry a decision: never exempt. */
const DECISION_KEY = /(^|_)(amount|amounts|id|ids|code|codes|date|dates|currency|description|stored|status|reason|type|direction|account|dimension)(_|$)/;

describe("replay exemption contract", () => {
  it("every entry has a reason, routes, and no route lists one path twice", () => {
    const seen = new Set<string>();
    for (const entry of EXEMPTIONS) {
      expect(entry.reason.trim().length, entry.path).toBeGreaterThan(20);
      expect(entry.routes.length, entry.path).toBeGreaterThan(0);
      for (const id of entry.routes) {
        const key = `${id} ${entry.path}`;
        expect(seen.has(key), key).toBe(false);
        seen.add(key);
      }
    }
  });

  it("each entry matches a schema path of every route it names, of the kind it claims", () => {
    for (const entry of EXEMPTIONS) {
      for (const id of entry.routes) {
        const nodes = matching(entry, id);
        expect(nodes.length, `${entry.path} on ${id}`).toBeGreaterThan(0);
        for (const node of nodes) {
          if (entry.kind === "volatile" || entry.kind === "display") {
            // A leaf, or the value of a loose record (the comparator ignores it only while it is a primitive).
            const leaf = node.kind === "leaf" || (node.kind === "unknown" && node.path.endsWith(".*"));
            expect(leaf, `${entry.path} on ${id} is ${node.kind}, not a leaf`).toBe(true);
          }
          if (entry.kind === "unordered") expect(node.kind, `${entry.path} on ${id}`).toBe("array");
          if (entry.kind === "notice") {
            expect(node.kind, `${entry.path} on ${id}`).toBe("array");
            expect(node.optional, `${entry.path} on ${id} must be optional`).toBe(true);
            const below = nodesOf.get(id)!.filter(other => other.path.startsWith(`${node.path}[]`) && other.kind === "leaf");
            expect(below.length).toBeGreaterThan(0);
            for (const leaf of below) expect(leaf.types.every(type => type === "string" || type === "literal"), `${leaf.path} is not text`).toBe(true);
          }
        }
      }
    }
  });

  it("no exempt leaf carries a decision (amounts, ids, codes, dates, stored text, status)", () => {
    for (const entry of EXEMPTIONS.filter(item => item.kind !== "unordered")) {
      const key = entry.path.split(/[.[\]]+/).filter(Boolean).at(-1)!;
      expect(DECISION_KEY.test(key), `${entry.path} names a decision field`).toBe(false);
    }
  });
});

describe("comparePayloads", () => {
  const route = ROUTES.reconcile_inter_account_transfers;
  const base = { plan_handle: "a", pairs: [{ amount: 12, note: "x" }, { amount: 13, note: "y" }] };

  it("an exempt leaf may differ or be absent; everything else differs exactly", () => {
    expect(comparePayloads(route, base, { ...base, plan_handle: "b" })).toEqual([]);
    const { plan_handle: _omit, ...withoutHandle } = base;
    expect(comparePayloads(route, base, withoutHandle)).toEqual([]);
    expect(comparePayloads(route, base, { ...base, pairs: [{ amount: 120, note: "x" }, base.pairs[1]] })).toEqual(["pairs[0].amount: 12 → 120"]);
    expect(comparePayloads(route, base, { ...base, pairs: [{ amount: 12, note: "x " }, base.pairs[1]] })).toEqual(["pairs[0].note: \"x\" → \"x \""]);
  });

  it("an exempt path holding a subtree is compared (a subtree is never exempt)", () => {
    expect(comparePayloads(route, base, { ...base, plan_handle: { id: 1 } })).toEqual(["plan_handle: \"a\" → {\"id\":1}"]);
    expect(comparePayloads(route, { ...base, plan_handle: { id: 1 } }, { ...base, plan_handle: { id: 2 } })).toEqual(["plan_handle.id: 1 → 2"]);
  });

  it("arrays are ordered by default: a swap, a drop and a duplicate all differ", () => {
    const [first, second] = base.pairs;
    expect(comparePayloads(route, base, { ...base, pairs: [second, first] }).length).toBeGreaterThan(0);
    expect(comparePayloads(route, base, { ...base, pairs: [first] })).toEqual([`pairs[1]: ${JSON.stringify(second)} → absent`]);
    expect(comparePayloads(route, base, { ...base, pairs: [first, second, second] })).toEqual([`pairs[2]: absent → ${JSON.stringify(second)}`]);
  });

  it("an unordered array is a multiset: order is free, multiplicity counts", () => {
    const list: Exemption[] = [{ routes: [route.id], path: "pairs", kind: "unordered", reason: "synthetic test entry: order carries no meaning here" }];
    const [first, second] = base.pairs;
    expect(comparePayloads(route, base, { ...base, pairs: [second, first] }, list)).toEqual([]);
    expect(comparePayloads(route, base, { ...base, pairs: [first, second, second] }, list)).toEqual([`pairs[]: + ${JSON.stringify({ amount: 13, note: "y" })}`]);
  });

  it("a notice list may appear or vanish; another route's notice path is compared", () => {
    const camt = ROUTES["process_camt053/dry_run"];
    const tip = { id: "lhv_mcp_available", message: "m", message_et: "e" };
    expect(comparePayloads(camt, { result: 1 }, { result: 1, tips: [tip] })).toEqual([]);
    expect(comparePayloads(route, { pairs: [] }, { pairs: [], tips: [tip] })).toEqual([`tips: absent → ${JSON.stringify([tip])}`]);
  });
});
