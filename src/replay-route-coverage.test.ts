/**
 * S4 leaf coverage: the base fixtures of every replay route (real tool runs, and
 * real presenter renders for the leaves no small ledger scenario reaches) must
 * each pass the route schema, and together reach every leaf path, optional key
 * and union branch of it. A schema slot no fixture fills fails as
 * "leaf unreached: <path>": either a fixture is missing, or the producer can
 * never emit it on this route and the route schema must say so (dry-run
 * narrowing in scripts/replay/routes.ts, each with its producer line).
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { lightyearFixtures } from "./__fixtures__/replay-lightyear-fixtures.js";
import { presenterFixtures, toolRunFixtures, type RouteFixture } from "./__fixtures__/replay-route-fixtures.js";
import { ROUTE_IDS, ROUTES, validateRoute } from "../scripts/replay/routes.js";
import { normalizeDecisions } from "../scripts/replay/decisions.js";
import { coverageRequirements, unreachedLeaves } from "../scripts/replay/coverage.js";
import { OPEN_RECORDS } from "../scripts/replay/open-records.js";
import { elementOf, nodeKind, recordValueOf, schemaNodes, shapeOf, tupleItemsOf, unionMembers } from "../scripts/replay/schema-walk.js";

let toolRuns: RouteFixture[] = [];
let fixtures: RouteFixture[] = [];

beforeAll(async () => {
  toolRuns = [...await toolRunFixtures(), ...await lightyearFixtures()];
  fixtures = [...toolRuns, ...presenterFixtures(toolRuns)];
}, 120_000);

describe("replay route fixtures", () => {
  it("every fixture passes its route schema", () => {
    const failures = fixtures.flatMap(fixture => {
      const valid = validateRoute(ROUTES[fixture.route], fixture.payload);
      return valid.ok ? [] : [`${fixture.route} / ${fixture.name}: ${valid.problems.slice(0, 3).join("; ")}`];
    });
    expect(failures).toEqual([]);
  });

  it.each(ROUTE_IDS)("%s has a tool-run fixture", id => {
    expect(toolRuns.some(fixture => fixture.route === id)).toBe(true);
  });

  it.each(ROUTE_IDS)("%s: every leaf, optional key and union branch is reached", id => {
    expect(unreachedLeaves(ROUTES[id].schema, fixtures.filter(fixture => fixture.route === id).map(fixture => fixture.payload))).toEqual([]);
  });
});

/** Union sites of a schema (one per path within its enclosing branches), each with its branch count: a walk apart from coverage.ts. */
function unionSites(schema: z.ZodType): number[] {
  const out: number[] = [];
  const visit = (current: z.ZodType, depth: number): void => {
    if (depth > 40) return;
    const members = unionMembers(current).filter(member => nodeKind(member) !== "never");
    if (members.length > 1) out.push(members.length);
    for (const member of members) {
      const kind = nodeKind(member);
      const children = kind === "object" ? Object.values(shapeOf(member)) : kind === "array" ? [elementOf(member)] : kind === "record" ? [recordValueOf(member)]
        : kind === "tuple" ? tupleItemsOf(member) : [];
      for (const child of children) {
        // An array of `never` is a slot the route never fills: no requirement inside it.
        if (unionMembers(child).every(item => nodeKind(item) === "never" || (nodeKind(item) === "array" && unionMembers(elementOf(item)).every(inner => nodeKind(inner) === "never")))) continue;
        visit(child, depth + 1);
      }
    }
  };
  visit(schema, 0);
  return out;
}

describe("coverage walker keys requirements by enclosing branch", () => {
  const row = (kind: string) => z.strictObject({ kind: z.literal(kind), amount: z.number() });
  const twoBranch = z.union([
    z.strictObject({ variant: z.literal("a"), rows: z.array(z.union([row("x"), row("y")])) }),
    z.strictObject({ variant: z.literal("b"), rows: z.array(row("y")) }),
  ]);

  it("a union whose branches share a path with another variant's schema: reaching one branch fails", () => {
    const answers = [{ variant: "a", rows: [{ kind: "x", amount: 1 }] }, { variant: "b", rows: [{ kind: "y", amount: 1 }] }];
    expect(unreachedLeaves(twoBranch, answers)).toEqual([
      "leaf unreached: rows[]#1 @ #0",
      "leaf unreached: rows[].kind @ #0 > rows[]#1",
      "leaf unreached: rows[].amount @ #0 > rows[]#1",
    ]);
    expect(unreachedLeaves(twoBranch, [...answers, { variant: "a", rows: [{ kind: "y", amount: 2 }] }])).toEqual([]);
  });

  it("a leaf reached in one variant does not cover the same path in another", () => {
    const schema = z.union([z.strictObject({ variant: z.literal("a"), note: z.string().optional() }), z.strictObject({ variant: z.literal("b"), note: z.string().optional() })]);
    expect(unreachedLeaves(schema, [{ variant: "a", note: "n" }, { variant: "b" }])).toEqual(["leaf unreached: note @ #1"]);
  });

  it.each(ROUTE_IDS)("%s: no two branches collapse into one requirement", id => {
    const branchRequirements = coverageRequirements(ROUTES[id].schema).filter(requirement => /^[^@]*#\d+( @ |$)/.test(requirement));
    expect(branchRequirements.length).toBe(unionSites(ROUTES[id].schema).reduce((sum, count) => sum + count, 0));
  });
});

describe("replay route inventories", () => {
  it.each(ROUTE_IDS)("%s: every object is strict unless open-records.ts lists it as a dynamic-key record", id => {
    const listed = OPEN_RECORDS.filter(entry => entry.routes.includes(id)).map(entry => entry.path);
    const open = schemaNodes(ROUTES[id].schema).filter(node => node.open || node.kind === "record" || node.kind === "unknown");
    const unlisted = open.filter(node => !listed.includes(node.path) && !listed.some(path => node.path === `${path}.*`))
      .map(node => `${node.path} (${node.open ? "object accepting unnamed keys" : node.kind})`);
    expect(unlisted).toEqual([]);
    for (const path of listed) expect(open.some(node => node.path === path && node.kind === "record"), `${path} is no record on ${id}`).toBe(true);
  });
});

/**
 * Every answer site of book_lightyear_trades and book_lightyear_distributions is named here. A dry-run answer
 * is one route variant, so it enters validation and
 * the fixture coverage above (each variant is a root union branch); an execute answer is not replayed. A new
 * `toMcpJson(` site, or one whose call changes, fails until it is classified.
 */
const LIGHTYEAR_ANSWER_SITES: ReadonlyArray<{ site: string; tool: keyof typeof ROUTES; variants: readonly string[] } | { site: string; notDryRun: string }> = [
  { site: 'toMcpJson({ status: review?.differences ?', tool: "book_lightyear_trades", variants: ["opening_question"] },
  { site: 'toMcpJson(renderTradesPayload({ mode: "DRY_RUN",', tool: "book_lightyear_trades", variants: ["trade_run"] },
  { site: 'toMcpJson(renderTradesPayload({ mode: "EXECUTED",', notDryRun: "the execute branch (dry_run false with a plan handle)" },
  { site: "toMcpJson(payload)", tool: "book_lightyear_distributions", variants: ["distribution_run", "zero_bookable"] },
];

describe("replay route variants", () => {
  it("only a reviewed Lightyear opening without confirmed differences can carry a confirmation", () => {
    const route = ROUTES.book_lightyear_trades;
    const answer = (name: string) => toolRuns.find(f => f.route === route.id && f.name === name)!.payload as Record<string, unknown>;
    const estimate = answer("MCP opening before start"), difference = answer("MCP opening cost difference"), reviewed = answer("MCP opening question");
    expect(estimate.opening_cost_review).toBeUndefined();
    expect(reviewed.opening_confirmation).toBeTypeOf("string");
    expect(normalizeDecisions(route, false, difference)).toMatchObject({
      counts: { create: 0, skip: 0, hold: 1 }, holds: [{ code: "opening_cost_review_required" }],
    });
    for (const payload of [estimate, difference])
      expect(validateRoute(route, { ...payload, opening_confirmation: reviewed.opening_confirmation }).ok).toBe(false);
    expect(validateRoute(route, { ...difference, status: reviewed.status }).ok).toBe(false);
    expect(validateRoute(route, { ...reviewed, opening_confirmation: undefined }).ok).toBe(false);
  });

  it("every Lightyear booking answer site is a named route variant or an execute answer", () => {
    const block = ["trades", "distributions"].map(name => readFileSync(new URL(`./tools/lightyear-${name}.ts`, import.meta.url), "utf8")).join("\n");
    const sites = [...block.matchAll(/toMcpJson\(/g)].map(match => block.slice(match.index, match.index + 80).replace(/\s+/g, " "));
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) expect(LIGHTYEAR_ANSWER_SITES.filter(entry => site.startsWith(entry.site)), site).toHaveLength(1);
    for (const entry of LIGHTYEAR_ANSWER_SITES) expect(sites.filter(site => site.startsWith(entry.site)), entry.site).toHaveLength(1);
    for (const id of ["book_lightyear_trades", "book_lightyear_distributions"] as const) {
      expect(LIGHTYEAR_ANSWER_SITES.flatMap(entry => "tool" in entry && entry.tool === id ? entry.variants : []).sort())
        .toEqual([...ROUTES[id].variants ?? []].sort());
    }
  });

  it.each(ROUTE_IDS)("%s: a route with variants is a root union of exactly those, each reached by a fixture", id => {
    const root = schemaNodes(ROUTES[id].schema).find(node => node.path === "")!;
    expect(root.branches).toBe(ROUTES[id].variants?.length ?? 1);
  });
});
