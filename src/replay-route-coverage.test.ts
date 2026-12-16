/**
 * S4 leaf coverage: the base fixtures of every replay route (real tool runs, and
 * real presenter renders for the leaves no small ledger scenario reaches) must
 * each pass the route schema, and together reach every leaf path, optional key
 * and union branch of it. A schema slot no fixture fills fails as
 * "leaf unreached: <path>": either a fixture is missing, or the producer can
 * never emit it on this route and the route schema must say so (dry-run
 * narrowing in scripts/replay/routes.ts, each with its producer line).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { lightyearFixtures } from "./__fixtures__/replay-lightyear-fixtures.js";
import { presenterFixtures, toolRunFixtures, type RouteFixture } from "./__fixtures__/replay-route-fixtures.js";
import { ROUTE_IDS, ROUTES, validateRoute } from "../scripts/replay/routes.js";
import { unreachedLeaves } from "../scripts/replay/coverage.js";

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
