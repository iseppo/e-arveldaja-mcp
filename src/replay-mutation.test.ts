/**
 * S5 generated mutation suite. Every leaf, array and object of every base
 * fixture (src/__fixtures__/replay-route-fixtures.ts) is mutated by each
 * operator that fits it; each mutant must fail its route's validation or make
 * comparePayloads report a difference. A mutant of an exempt leaf
 * (scripts/replay/exemptions.ts) must pass with an EMPTY difference, which
 * proves that changing only a handle still replays identical.
 *
 * Operators: numbers +1, −1, ×10; ID-named integers also swapped with a
 * sibling ID; strings with a space appended or prepended, the case changed,
 * replaced; booleans flipped; null ↔ value; arrays: an element dropped,
 * duplicated, two swapped, moved to a sibling array; objects: each key
 * removed, an unknown key added. Route swap: each fixture under every other
 * route, mode, delegate, inner mode and detail must fail validation. The
 * route and evidence-source swaps also run through runEntry on a synthetic
 * corpus in each position (recording, capture, replay).
 *
 * Linked volatile values (exemptions.ts EXEMPTION_LINKS: the plan handle, the
 * input file and their echoes in the workflow's next-call arguments): a mutant
 * that changes or removes one member alone must fail validation, even though
 * each member is exempt from comparison; renaming the anchor and every echo
 * together must stay valid, with an empty difference when every member is exempt.
 *
 * Volatile anchors (the plan handle, the input file: exempt from comparison, so the route fixes their presence
 * and content, scripts/replay/routes.ts planAnchor, fileAnchor, requestAnchorProblems): each anchor an answer
 * holds must fail validation when removed, blanked, or blanked together with every echo, and a plan handle
 * added to a no-plan answer must fail; the same mutants also fail through runEntry in each position.
 */
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { lightyearFixtures } from "./__fixtures__/replay-lightyear-fixtures.js";
import { camtSlimAnswers, presenterFixtures, toolRunFixtures, type RouteFixture } from "./__fixtures__/replay-route-fixtures.js";
import { comparePayloads, exemptionsFor } from "../scripts/replay/compare.js";
import { EXEMPTION_LINKS, type ExemptionLink } from "../scripts/replay/exemptions.js";
import { normalizeDecisions } from "../scripts/replay/decisions.js";
import { ROUTE_IDS, ROUTES, validateRoute, type ReplayRoute, type RouteId } from "../scripts/replay/routes.js";
import { matchesPattern, patternOf } from "../scripts/replay/schema-walk.js";
import { runEntry } from "../scripts/replay/run.js";
import type { ReplaySession } from "../scripts/replay/session.js";
import type { AcceptancePins } from "../scripts/replay/corpus.js";
import { encodeStoreHandle, isCanonicalStoreHandle, STORE_HANDLE_BYTES } from "./handle-store-core.js";
import { ExecutionPlanStore, PlanStoreError } from "./plan-store.js";

type Path = Array<string | number>;
type Mutant = {
  op: string;
  /** The locations the mutant changes (exempt only when every one is). */
  targets: Path[];
  payload: unknown;
  /** Exempt string edits must stay valid; other exempt mutants may fail validation. */
  mustStayValid?: boolean;
};

const DELETE = Symbol("delete");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const ID_KEY = /(^|_)ids?$/;

function getAt(root: unknown, path: Path): unknown {
  let current = root;
  for (const part of path) current = (current as Record<string | number, unknown>)[part];
  return current;
}

/** A copy of `root` with the value at `path` replaced (or removed), copying only along the path. */
function setAt(root: unknown, path: Path, value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = [...root];
    if (rest.length === 0 && value === DELETE) copy.splice(head as number, 1);
    else copy[head as number] = setAt(root[head as number], rest, value);
    return copy;
  }
  const copy = { ...(root as Record<string, unknown>) };
  if (rest.length === 0 && value === DELETE) delete copy[head as string];
  else copy[head as string] = setAt(copy[head as string], rest, value);
  return copy;
}

function walk(value: unknown, path: Path, visit: (value: unknown, path: Path) => void): void {
  visit(value, path);
  if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index], visit));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) walk(item, [...path, key], visit);
}

/** The key a leaf is named by: its own key, or its array's key. */
function keyOf(path: Path): string {
  for (let index = path.length - 1; index >= 0; index--) if (typeof path[index] === "string") return path[index] as string;
  return "";
}

/** A non-null primitive seen at each leaf pattern of a route (the "value" of null → value). */
function samples(payloads: readonly unknown[]): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const payload of payloads) {
    walk(payload, [], (value, path) => {
      if (value !== null && typeof value !== "object" && !out.has(patternOf(path))) out.set(patternOf(path), value);
    });
  }
  return out;
}

function mutants(payload: unknown, sampleAt: Map<string, unknown>): Mutant[] {
  const out: Mutant[] = [];
  const add = (op: string, targets: Path[], next: unknown, mustStayValid = false) => {
    if (!same(next, payload)) out.push({ op, targets, payload: next, mustStayValid });
  };
  walk(payload, [], (value, path) => {
    if (Array.isArray(value)) {
      if (value.length === 0) return;
      add("array drop first", [path], setAt(payload, [...path, 0], DELETE));
      if (value.length > 1) add("array drop last", [path], setAt(payload, [...path, value.length - 1], DELETE));
      add("array duplicate", [path], setAt(payload, path, [value[0], ...value]));
      if (value.length > 1) add("array swap", [path], setAt(payload, path, [value[1], value[0], ...value.slice(2)]));
      // Move the first element to each sibling array (for example a skip to a needs_review row).
      const parentPath = path.slice(0, -1);
      const parent = getAt(payload, parentPath);
      if (isObject(parent)) {
        for (const [key, sibling] of Object.entries(parent)) {
          if (key === path.at(-1) || !Array.isArray(sibling)) continue;
          const moved = setAt(setAt(payload, [...path, 0], DELETE), [...parentPath, key], [...sibling, value[0]]);
          add(`array move to ${key}`, [path, [...parentPath, key]], moved);
        }
      }
      return;
    }
    if (isObject(value)) {
      for (const key of Object.keys(value)) add("object remove key", [[...path, key]], setAt(payload, [...path, key], DELETE));
      add("object add unknown key", [[...path, "__mutant__"]], setAt(payload, [...path, "__mutant__"], "x"));
      return;
    }
    if (path.length === 0) return;
    if (value === null) {
      add("null to value", [path], setAt(payload, path, sampleAt.get(patternOf(path)) ?? 1));
      return;
    }
    add("value to null", [path], setAt(payload, path, null));
    if (typeof value === "number") {
      add("number +1", [path], setAt(payload, path, value + 1));
      add("number -1", [path], setAt(payload, path, value - 1));
      add("number ×10", [path], setAt(payload, path, value * 10));
      if (ID_KEY.test(keyOf(path)) && Number.isInteger(value)) {
        // Swapped with a sibling ID: another ID of the same array, or another ID-named key of the same object.
        const parentPath = path.slice(0, -1);
        const parent = getAt(payload, parentPath);
        const siblings: Path[] = Array.isArray(parent)
          ? parent.flatMap((item, index) => typeof item === "number" && item !== value ? [[...parentPath, index]] : [])
          : isObject(parent) ? Object.entries(parent).flatMap(([key, item]) => key !== path.at(-1) && ID_KEY.test(key) && typeof item === "number" && item !== value ? [[...parentPath, key]] : []) : [];
        const [other] = siblings;
        if (other) add("id sibling swap", [path, other], setAt(setAt(payload, path, getAt(payload, other)), other, value));
      }
    } else if (typeof value === "string") {
      add("string space appended", [path], setAt(payload, path, `${value} `), true);
      add("string space prepended", [path], setAt(payload, path, ` ${value}`), true);
      const upper = value.toUpperCase();
      add("string case changed", [path], setAt(payload, path, upper !== value ? upper : value.toLowerCase()), true);
      add("string replaced", [path], setAt(payload, path, "MUTANT-REPLACED"), true);
    } else if (typeof value === "boolean") {
      add("boolean flipped", [path], setAt(payload, path, !value));
    }
  });
  return out;
}

/**
 * Whether every location a mutant changes is exempt on `route`: "leaf" when a volatile/display leaf
 * is among them (its string edits must stay valid), "notice" when only notice content is touched
 * (the schema still pins it, so such a mutant may fail validation), else false.
 */
function exemptTargets(route: ReplayRoute, mutant: Mutant, original: unknown): "leaf" | "notice" | false {
  const exemptions = exemptionsFor(route);
  const leafExempt = (pattern: string) => exemptions.some(entry => (entry.kind === "volatile" || entry.kind === "display") && matchesPattern(pattern, entry.path));
  const noticeCovers = (pattern: string) => exemptions.some(entry => entry.kind === "notice" &&
    (pattern === entry.path || pattern.startsWith(`${entry.path}[`) || pattern.startsWith(`${entry.path}.`)));
  const unordered = (pattern: string) => exemptions.some(entry => entry.kind === "unordered" && matchesPattern(pattern, entry.path));
  const kinds = mutant.targets.map(target => {
    const pattern = patternOf(target);
    if (noticeCovers(pattern)) return "notice";
    if (mutant.op === "array swap" && unordered(pattern)) return "leaf";
    const before = target.at(-1) === "__mutant__" ? undefined : getAt(original, target);
    const primitive = (value: unknown) => value === undefined || value === null || typeof value !== "object";
    return primitive(before) && primitive(getAt(mutant.payload, target)) && leafExempt(pattern) ? "leaf" : false;
  });
  if (kinds.some(kind => kind === false)) return false;
  return kinds.includes("leaf") ? "leaf" : "notice";
}

/** The paths of a link's anchor and echoes in `payload` that hold the anchor's value (the anchor first). */
function linkMembers(link: ExemptionLink, payload: unknown): Path[] {
  const anchorPath = link.anchor.split(".");
  const value = getAt(payload, anchorPath);
  if (typeof value !== "string") return [];
  const members: Path[] = [anchorPath];
  walk(payload, [], (leaf, path) => {
    if (leaf === value && link.echoes.some(echo => matchesPattern(patternOf(path), echo))) members.push(path);
  });
  return members;
}

const isLinkMember = (link: ExemptionLink, path: Path) =>
  patternOf(path) === link.anchor || link.echoes.some(echo => matchesPattern(patternOf(path), echo));

/** A value at `path`, or undefined when the path does not exist. */
const lookup = (root: unknown, path: Path): unknown => path.reduce<unknown>((current, part) => isObject(current) || Array.isArray(current)
  ? (current as Record<string | number, unknown>)[part] : undefined, root);

/** The input-file anchors: a request naming a file_path fixes their presence (routes.ts requestAnchorProblems). */
const FILE_ANCHORS = new Set(["delegated_args.file_path", "source_file"]);

/** The volatile anchors of a route: its volatile exemptions that are no link's echo. */
function anchorsOf(id: RouteId): string[] {
  const echoes = EXEMPTION_LINKS.flatMap(link => link.routes.includes(id) ? link.echoes : []);
  return exemptionsFor(ROUTES[id]).filter(entry => entry.kind === "volatile" && !echoes.includes(entry.path)).map(entry => entry.path);
}

/** The request arguments an answer implies for its anchors: a file_path when it echoes an input file. */
function anchorArgs(id: RouteId, payload: unknown): Record<string, unknown> {
  return anchorsOf(id).some(anchor => FILE_ANCHORS.has(anchor) && typeof lookup(payload, anchor.split(".")) === "string") ? { file_path: "input:statement" } : {};
}

/** A canonical plan handle (the plan store's own encoding of 32 bytes) other than `handle`. */
function freshHandle(handle: unknown): string {
  for (const fill of [0xa5, 0x5a]) {
    const fresh = encodeStoreHandle(new Uint8Array(STORE_HANDLE_BYTES).fill(fill))!;
    if (fresh !== handle) return fresh;
  }
  throw new Error("no fresh handle");
}

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Forms of a canonical handle that ExecutionPlanStore.consume rejects as plan_handle_invalid
 * (isCanonicalStoreHandle false): one character short or long, a character outside base64url, leading or
 * trailing whitespace, the whole handle a space, and non-canonical trailing bits (the 43rd character carries
 * 4 data bits and 2 zero bits; flipping its lowest bit sets a pad bit, so it still decodes to 32 bytes).
 */
function malformedHandles(handle: string): Array<{ form: string; value: string }> {
  const last = BASE64URL.indexOf(handle.at(-1)!);
  return [
    { form: "truncated by one character", value: handle.slice(0, -1) },
    { form: "extended by one character", value: `${handle}A` },
    { form: "a character outside base64url", value: `+${handle.slice(1)}` },
    { form: "a leading space", value: ` ${handle}` },
    { form: "a trailing space", value: `${handle} ` },
    { form: "replaced by a single space", value: " " },
    { form: "non-canonical trailing bits", value: `${handle.slice(0, -1)}${BASE64URL[last ^ 1]}` },
  ];
}

/** The paths of an anchor and its echoes holding the anchor's value in `payload`. */
function anchorMembers(id: RouteId, anchor: string, payload: unknown): Path[] {
  const link = EXEMPTION_LINKS.find(entry => entry.routes.includes(id) && entry.anchor === anchor);
  return link ? linkMembers(link, payload) : [anchor.split(".")];
}

/**
 * The anchor mutants of one answer: each anchor it holds removed, blanked, and blanked with every echo; a plan
 * anchor it lacks (a no-plan variant) added; a plan handle replaced, together with every echo, by each form the
 * plan store rejects (malformedHandles). Every one must fail validation.
 */
function anchorMutants(id: RouteId, payload: unknown): Array<{ op: string; payload: unknown }> {
  const out: Array<{ op: string; payload: unknown }> = [];
  for (const anchor of anchorsOf(id)) {
    const path = anchor.split(".");
    const value = lookup(payload, path);
    if (typeof value !== "string") {
      if (!FILE_ANCHORS.has(anchor) && isObject(lookup(payload, path.slice(0, -1)))) {
        out.push({ op: `${anchor} added to a no-plan answer`, payload: setAt(payload, path, freshHandle(undefined)) });
      }
      continue;
    }
    const members = anchorMembers(id, anchor, payload);
    out.push({ op: `${anchor} removed`, payload: setAt(payload, path, DELETE) });
    out.push({ op: `${anchor} blanked`, payload: setAt(payload, path, "") });
    if (members.length > 1) out.push({ op: `${anchor} blanked with its ${members.length - 1} echoes`, payload: members.reduce<unknown>((next, member) => setAt(next, member, ""), payload) });
    if (FILE_ANCHORS.has(anchor)) continue;
    for (const { form, value: malformed } of malformedHandles(value)) {
      out.push({ op: `${anchor} ${form} with its ${members.length - 1} echoes`, payload: members.reduce<unknown>((next, member) => setAt(next, member, malformed), payload) });
    }
  }
  return out;
}

const WRAPPER_MODES: Record<string, readonly string[]> = {
  process_camt053: ["parse", "dry_run", "execute"],
  reconcile_bank_transactions: ["suggest", "dry_run_auto_confirm", "execute_auto_confirm", "inter_account_dry_run", "execute_inter_account"],
};
const DELEGATES = ["parse_camt053", "import_camt053", "reconcile_transactions", "auto_confirm_exact_matches", "reconcile_inter_account_transfers"];

/** The same answer under another route, mode, delegate or inner mode: each must fail validation. */
function routeSwaps(route: ReplayRoute, payload: unknown, all: readonly RouteFixture[]): Array<{ op: string; route: ReplayRoute; payload: unknown }> {
  const out: Array<{ op: string; route: ReplayRoute; payload: unknown }> = [];
  for (const id of ROUTE_IDS) if (id !== route.id) out.push({ op: `as route ${id}`, route: ROUTES[id], payload });
  if (!isObject(payload)) return out;
  if (route.wrapper) {
    for (const mode of WRAPPER_MODES[route.tool] ?? []) if (mode !== route.wrapper.mode) out.push({ op: `wrapper mode ${mode}`, route, payload: { ...payload, mode } });
    for (const delegate of DELEGATES) if (delegate !== route.wrapper.delegate) out.push({ op: `delegate ${delegate}`, route, payload: { ...payload, delegated_tool: delegate } });
    if (isObject(payload.result)) out.push({ op: "inner mode EXECUTED", route, payload: { ...payload, result: { ...payload.result, mode: "EXECUTED" } } });
  } else if (payload.mode === "DRY_RUN") {
    out.push({ op: "mode EXECUTED", route, payload: { ...payload, mode: "EXECUTED" } });
  }
  // Another route's answer put into this wrapper's `result`.
  if (route.wrapper && isObject(payload.result)) {
    for (const other of all) if (other.route !== route.wrapper.delegate && !ROUTES[other.route].wrapper) out.push({ op: `result from ${other.route}`, route, payload: { ...payload, result: other.payload } });
  }
  return out;
}

let fixtures: RouteFixture[] = [];
let toolRuns: RouteFixture[] = [];
// Register one test per Wise fixture before the async fixture builders run.
const wiseFixtureNames = ["wise first import", "wise presenter 1", "wise presenter 2", "wise presenter 3"];
const counts = new Map<RouteId, { mutants: number; invalid: number; differing: number; exemptIdentical: number; exemptInvalid: number; swaps: number; renames: number; anchors: number }>();

beforeAll(async () => {
  toolRuns = [...await toolRunFixtures(), ...await lightyearFixtures()];
  fixtures = [...toolRuns, ...presenterFixtures(toolRuns)];
  expect(fixtures.filter(fixture => fixture.route === "import_wise_transactions").map(fixture => fixture.name)).toEqual(wiseFixtureNames);
}, 120_000);

afterAll(() => {
  const lines = ROUTE_IDS.map(id => {
    const c = counts.get(id);
    return c ? `${id}: ${c.mutants} mutants (${c.invalid} invalid, ${c.differing} differing, ${c.exemptIdentical} exempt with empty diff, ${c.exemptInvalid} exempt refused as invalid input), ${c.swaps} route swaps, ${c.renames} consistent link renames, ${c.anchors} anchor mutants` : `${id}: not run`;
  });
  console.info(`replay mutation suite\n  ${lines.join("\n  ")}`);
});

describe("generated replay mutants", () => {
  function checkRoute(id: RouteId, index?: number) {
    const route = ROUTES[id];
    const own = fixtures.filter(fixture => fixture.route === id);
    // Null substitutions still draw from every fixture on this route, in order.
    const sampleAt = samples(own.map(fixture => fixture.payload));
    const survivors: string[] = [];
    const falseFailures: string[] = [];
    const tally = counts.get(id) ?? { mutants: 0, invalid: 0, differing: 0, exemptIdentical: 0, exemptInvalid: 0, swaps: 0, renames: 0, anchors: 0 };
    const before = { ...tally };
    for (const fixture of index === undefined ? own : own.slice(index, index + 1)) {
      const base = validateRoute(route, fixture.payload);
      if (!base.ok) throw new Error(`${fixture.name}: base fixture fails its route: ${base.problems[0]}`);
      const links = EXEMPTION_LINKS.filter(link => link.routes.includes(id)).map(link => ({ link, members: linkMembers(link, base.payload) }));
      for (const { link, members } of links) {
        if (members.length === 0) continue;
        // Consistent rename: the anchor and every echo get the same new value.
        tally.renames++;
        // A plan handle is renamed to a fresh canonical handle (the only kind the plan store accepts), a file path by suffix.
        const anchorValue = getAt(base.payload, link.anchor.split("."));
        const next = FILE_ANCHORS.has(link.anchor) ? `${String(anchorValue)}-renamed` : freshHandle(anchorValue);
        const renamed = members.reduce<unknown>((payload, path) => setAt(payload, path, next), base.payload);
        const valid = validateRoute(route, renamed);
        const where = `${fixture.name}: consistent rename of ${link.anchor} (${members.length} members)`;
        if (!valid.ok) falseFailures.push(`${where}: fails validation (${valid.problems[0]})`);
        else if (members.every(path => exemptTargets(route, { op: "rename", targets: [path], payload: renamed }, base.payload))) {
          const diff = comparePayloads(route, base.payload, valid.payload);
          if (diff.length) falseFailures.push(`${where}: differs (${diff[0]})`);
        }
      }
      const args = anchorArgs(id, base.payload);
      const withArgs = validateRoute(route, base.payload, args);
      if (!withArgs.ok) throw new Error(`${fixture.name}: base fixture fails its anchor request: ${withArgs.problems[0]}`);
      for (const mutant of anchorMutants(id, base.payload)) {
        tally.anchors++;
        if (validateRoute(route, mutant.payload, args).ok) survivors.push(`${fixture.name}: ${mutant.op} still validates`);
      }
      // Positive control: each plan handle (with its echoes) renamed to a fresh canonical handle replays identical.
      for (const anchor of anchorsOf(id).filter(item => !FILE_ANCHORS.has(item))) {
        const value = lookup(base.payload, anchor.split("."));
        if (typeof value !== "string") continue;
        const members = anchorMembers(id, anchor, base.payload);
        const fresh = freshHandle(value);
        const renamed = members.reduce<unknown>((payload, path) => setAt(payload, path, fresh), base.payload);
        const valid = validateRoute(route, renamed, args);
        const where = `${fixture.name}: ${anchor} renamed to a fresh canonical handle`;
        if (!valid.ok) falseFailures.push(`${where}: fails validation (${valid.problems[0]})`);
        else if (comparePayloads(route, base.payload, valid.payload).length) falseFailures.push(`${where}: differs`);
      }
      for (const mutant of mutants(base.payload, sampleAt)) {
        tally.mutants++;
        const where = `${fixture.name}: ${mutant.op} at ${mutant.targets.map(patternOf).join(" → ")}`;
        const valid = validateRoute(route, mutant.payload);
        const diff = valid.ok ? comparePayloads(route, base.payload, valid.payload) : null;
        // One member of a linked group changed or removed alone (the group has another member here): the link fails.
        if (links.some(({ link, members }) => members.length > 1 && mutant.targets.every(target => isLinkMember(link, target)))) {
          tally.invalid++;
          if (diff !== null) survivors.push(`${where}: breaks a link of ${mutant.targets.map(patternOf).join(", ")} but validates`);
          continue;
        }
        const exempt = exemptTargets(route, mutant, base.payload);
        if (exempt) {
          // An exempt mutant either replays identical (empty difference) or is refused as invalid input (a notice
          // edit the schema still pins): counted apart, so neither total hides the other.
          if (diff === null) tally.exemptInvalid++;
          else tally.exemptIdentical++;
          if (diff !== null && diff.length) falseFailures.push(`${where}: exempt but differs (${diff[0]})`);
          // A plan-handle string edit stays valid only when it is still a canonical handle; any other must fail.
          const handleEdit = mutant.targets.length === 1 && keyOf(mutant.targets[0]) === "plan_handle" && mutant.mustStayValid;
          if (handleEdit) {
            const canonical = isCanonicalStoreHandle(getAt(mutant.payload, mutant.targets[0]));
            if (canonical && diff === null) falseFailures.push(`${where}: a canonical handle edit fails validation`);
            if (!canonical && diff !== null) survivors.push(`${where}: a non-canonical plan handle validates`);
          } else if (diff === null && exempt === "leaf" && mutant.mustStayValid) falseFailures.push(`${where}: exempt but fails validation`);
          continue;
        }
        if (diff === null) tally.invalid++;
        else if (diff.length) tally.differing++;
        else survivors.push(where);
      }
      for (const swap of routeSwaps(route, base.payload, fixtures)) {
        tally.swaps++;
        if (validateRoute(swap.route, swap.payload).ok) survivors.push(`${fixture.name}: ${swap.op} still validates`);
      }
    }
    counts.set(id, tally);
    expect(survivors.slice(0, 20)).toEqual([]);
    expect(falseFailures.slice(0, 20)).toEqual([]);
    // Check each chunk independently while retaining the per-route totals.
    expect(tally.mutants).toBeGreaterThan(before.mutants);
    expect(tally.anchors).toBeGreaterThan(before.anchors);
  }

  for (const id of ROUTE_IDS) {
    const title = `${id}: every mutant fails validation or differs; every exempt mutant passes identical`;
    if (id === "import_wise_transactions") {
      wiseFixtureNames.forEach((name, index) => {
        it(`${title} [${index + 1}/${wiseFixtureNames.length}: ${name}]`, () => checkRoute(id, index), 120_000);
      });
    } else {
      it(title, () => checkRoute(id), 300_000);
    }
  }

  it("every generated malformed handle is one the plan store refuses as plan_handle_invalid; the rename handle is canonical", () => {
    const store = new ExecutionPlanStore({ getActiveScope: () => { throw new Error("scope is read only after the handle check"); } });
    const handles = new Set<string>();
    for (const fixture of fixtures) {
      walk(fixture.payload, [], (value, path) => { if (keyOf(path) === "plan_handle" && typeof value === "string") handles.add(value); });
    }
    expect(handles.size).toBeGreaterThan(0);
    for (const handle of handles) {
      expect(isCanonicalStoreHandle(handle), handle).toBe(true);
      expect(isCanonicalStoreHandle(freshHandle(handle))).toBe(true);
      expect(freshHandle(handle)).not.toBe(handle);
      for (const { form, value } of malformedHandles(handle)) {
        const refusal = (() => { try { store.consume(value, "replay"); } catch (error) { return error; } return undefined; })();
        expect(refusal, `${handle}: ${form}`).toBeInstanceOf(PlanStoreError);
        expect((refusal as PlanStoreError).code, `${handle}: ${form}`).toBe("plan_handle_invalid");
      }
    }
  });

  it("the slim CAMT envelope (another detail) fails both CAMT routes", () => {
    const process = fixtures.find(fixture => fixture.route === "process_camt053/dry_run")!.payload as Record<string, unknown>;
    for (const slim of camtSlimAnswers()) {
      expect(validateRoute(ROUTES.import_camt053, slim).ok).toBe(false);
      expect(validateRoute(ROUTES["process_camt053/dry_run"], { ...process, result: slim }).ok).toBe(false);
    }
  });
});

// --- route and evidence-source swaps through runEntry -------------------------

const SNAPSHOT = { version: 1, captured_at: "2026-12-15T10:00:00.000Z", responses: {} };
const META = { captured_at: SNAPSHOT.captured_at, finished_at: SNAPSHOT.captured_at, request_count: 0, snapshot_entries: 0,
  refused_before_sending: [], changed_during_capture: [], case_clocks: {} };

/** The arguments of a dry-run case on `route`. */
function caseArgs(route: ReplayRoute): Record<string, unknown> {
  return { ...(route.wrapper ? { mode: route.wrapper.mode } : {}), ...(route.detail ? { detail: route.detail } : {}) };
}

describe("route and evidence-source swaps through runEntry (synthetic corpus)", () => {
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  const savedFetch = globalThis.fetch;
  const dirs: string[] = [];

  afterEach(() => {
    globalThis.fetch = savedFetch;
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(ROUTE_IDS)("%s: another route's answer fails as the recording, the capture and the replay; both or no sources fail", async id => {
    const route = ROUTES[id];
    const own = toolRuns.find(fixture => fixture.route === id)!.payload;
    const corpus = mkdtempSync(join(tmpdir(), "replay-mutation-"));
    dirs.push(corpus);
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(join(entry, "captured"), { recursive: true });
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    write(join(entry, "snapshot.json"), SNAPSHOT);
    write(join(entry, "meta.json"), META);
    const recordedFile = join(corpus, "recorded.json");
    const setCase = (recorded: Record<string, unknown>) =>
      write(join(entry, "cases.json"), { company: "acme", cases: [{ id: "case", tool: route.tool, args: caseArgs(route), recorded: { source: "synthetic", ...recorded } }] });
    const set = (position: "recording" | "capture", payload: unknown) => position === "recording"
      ? write(recordedFile, { isError: false, result: payload })
      : write(join(entry, "captured", "case.json"), { isError: false, payload });
    let replayAnswer: unknown = own;
    const startSession = async (): Promise<ReplaySession> => ({ call: async () => ({ isError: false, payload: replayAnswer }), close: async () => undefined });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const run = async () => {
      log.mockClear();
      const code = await runEntry(entry, { rows: false, write: false, descriptions: false, acceptance: false }, { startSession });
      return { code, output: log.mock.calls.flat().join("\n") };
    };
    try {
      set("recording", own);
      set("capture", own);
      setCase({ file: recordedFile });
      expect((await run()).code).toBe(0);

      for (const other of ROUTE_IDS.filter(otherId => otherId !== id)) {
        const foreign = toolRuns.find(fixture => fixture.route === other)!.payload;
        for (const position of ["recording", "capture", "replay"] as const) {
          if (position === "replay") replayAnswer = foreign;
          else set(position, foreign);
          const { code, output } = await run();
          expect(code, `${other} as the ${position}`).toBe(1);
          expect(output, `${other} as the ${position}`).toMatch(
            position === "recording" ? /case: recorded evidence shape:/ : position === "capture" ? /case: capture shape:/ : /case: replay payload shape:/);
          if (position === "replay") replayAnswer = own;
          else set(position, own);
        }
      }

      // Evidence sources: matching counts alone pass; both sources, no source, a missing file and other counts fail.
      const ownCounts = normalizeDecisions(route, false, validateRoute(route, own).ok ? (validateRoute(route, own) as { payload: unknown }).payload : own).counts;
      setCase({ counts: ownCounts });
      expect((await run()).code).toBe(0);
      setCase({ counts: ownCounts, file: recordedFile });
      expect((await run()).output).toMatch(/case: recorded evidence declares both file and counts/);
      setCase({});
      expect((await run()).output).toMatch(/case: recorded evidence declares neither file nor counts/);
      setCase({ file: join(corpus, "absent.json") });
      const missing = await run();
      expect(missing.code).toBe(1);
      expect(missing.output).toMatch(/case: recorded evidence missing/);
      setCase({ counts: { ...ownCounts, create: ownCounts.create + 1 } });
      expect((await run()).output).toMatch(/case: replay differs from recorded counts/);
    } finally {
      log.mockRestore();
    }
  }, 120_000);
});

describe("anchor mutants through runEntry (synthetic corpus)", () => {
  const savedFetch = globalThis.fetch;
  const savedCwd = process.cwd();
  const dirs: string[] = [];
  afterEach(() => {
    globalThis.fetch = savedFetch;
    process.chdir(savedCwd);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each(ROUTE_IDS)("%s: a removed, blank or blank-group anchor (or a handle on a no-plan answer) fails as the recording, the capture and the replay", async id => {
    const route = ROUTES[id];
    const corpus = mkdtempSync(join(tmpdir(), "replay-anchor-"));
    dirs.push(corpus);
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(join(entry, "captured"), { recursive: true });
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    write(join(entry, "snapshot.json"), SNAPSHOT);
    write(join(entry, "meta.json"), META);
    const recordedFile = join(corpus, "recorded.json");
    const capturePath = join(entry, "captured", "case.json");
    let replayAnswer: unknown;
    const startSession = async (): Promise<ReplaySession> => ({ call: async () => ({ isError: false, payload: replayAnswer }), close: async () => undefined });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const run = async () => {
      log.mockClear();
      const code = await runEntry(entry, { rows: false, write: false, descriptions: false, acceptance: false }, { startSession });
      return { code, output: log.mock.calls.flat().join("\n") };
    };
    let tried = 0;
    try {
      for (const fixture of toolRuns.filter(item => item.route === id)) {
        const own = fixture.payload;
        const mutantsHere = anchorMutants(id, own);
        if (mutantsHere.length === 0) continue;
        write(join(entry, "cases.json"), { company: "acme", cases: [{ id: "case", tool: route.tool, args: { ...caseArgs(route), ...anchorArgs(id, own) },
          recorded: { source: "synthetic", file: recordedFile } }] });
        const reset = () => {
          write(recordedFile, { isError: false, result: own });
          write(capturePath, { isError: false, payload: own });
          replayAnswer = own;
        };
        reset();
        expect((await run()).code, `${fixture.name}: unchanged`).toBe(0);
        for (const mutant of mutantsHere) {
          for (const position of ["recording", "capture", "replay"] as const) {
            if (position === "recording") write(recordedFile, { isError: false, result: mutant.payload });
            else if (position === "capture") write(capturePath, { isError: false, payload: mutant.payload });
            else replayAnswer = mutant.payload;
            const { code, output } = await run();
            const where = `${fixture.name}: ${mutant.op} as the ${position}`;
            expect(code, where).toBe(1);
            expect(output, where).toMatch(
              position === "recording" ? /case: recorded evidence shape:/ : position === "capture" ? /case: capture shape:/ : /case: replay payload shape:/);
            tried++;
            reset();
          }
        }
      }
    } finally {
      log.mockRestore();
    }
    expect(tried).toBeGreaterThan(0);
  }, 120_000);
});

// --- recorded evidence pins under --acceptance (competing answers, source aliases) ----

describe("recorded evidence pins under --acceptance (synthetic corpus)", () => {
  const savedFetch = globalThis.fetch;
  const savedCwd = process.cwd();
  const dirs: string[] = [];
  afterEach(() => {
    globalThis.fetch = savedFetch;
    process.chdir(savedCwd);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** The first generated non-exempt single-number mutant of `payload` (a one-fact change). */
  function changedAnswer(route: ReplayRoute, payload: unknown): unknown {
    const valid = validateRoute(route, payload);
    if (!valid.ok) throw new Error(`${route.id}: base fixture fails its route`);
    const found = mutants(valid.payload, new Map()).find(mutant => mutant.op === "number +1" && !exemptTargets(route, mutant, valid.payload));
    if (!found) throw new Error(`${route.id}: no numeric leaf to change`);
    return found.payload;
  }

  it.each(ROUTE_IDS)("%s: each envelope holds one answer; a recording is never the capture; a change to either answer fails", async id => {
    const route = ROUTES[id];
    const own = toolRuns.find(fixture => fixture.route === id)!.payload;
    const changed = changedAnswer(route, own);
    const corpus = mkdtempSync(join(tmpdir(), "replay-pins-"));
    dirs.push(corpus);
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(join(entry, "captured"), { recursive: true });
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    write(join(entry, "snapshot.json"), SNAPSHOT);
    write(join(entry, "meta.json"), META);
    const capturePath = join(entry, "captured", "case.json");
    const recordedFile = join(corpus, "recorded.json");
    const setCase = (file: string) =>
      write(join(entry, "cases.json"), { company: "acme", cases: [{ id: "case", tool: route.tool, args: caseArgs(route), recorded: { source: "synthetic", file } }] });
    const pins: AcceptancePins = { required_companies: ["acme"], cases: { acme: { case: { evidence: "payload" } } } };
    const startSession = async (): Promise<ReplaySession> => ({ call: async () => ({ isError: false, payload: own }), close: async () => undefined });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const run = async () => {
      log.mockClear();
      const code = await runEntry(entry, { rows: false, write: false, descriptions: false, acceptance: true }, { startSession, pins });
      return { code, output: log.mock.calls.flat().join("\n") };
    };
    try {
      write(capturePath, { isError: false, payload: own });
      write(recordedFile, { isError: false, result: own });
      setCase(recordedFile);
      expect((await run()).code, "a separate identical recording passes").toBe(0);

      // Competing answers: both keys (each answer changed independently, or neither) and no key, in each position.
      const envelopes: Array<[string, Record<string, unknown>]> = [
        ["both keys, equal answers", { result: own, payload: own }],
        ["both keys, result changed", { result: changed, payload: own }],
        ["both keys, payload changed", { result: own, payload: changed }],
        ["no answer key", {}],
      ];
      for (const [position, path] of [["recording", recordedFile], ["capture", capturePath]] as const) {
        for (const [label, envelope] of envelopes) {
          write(path, { isError: false, ...envelope });
          const { code, output } = await run();
          expect(code, `${position}: ${label}`).toBe(1);
          expect(output, `${position}: ${label}`).toMatch(/exactly one answer key is required/);
        }
        // Repeated object members (JSON.parse keeps the last): two answers, or one nested key twice, are refused at input.
        const key = position === "recording" ? "result" : "payload";
        const ownText = JSON.stringify(own);
        for (const [label, text] of [
          ["the answer key twice, changed first", `{"isError":false,"${key}":${JSON.stringify(changed)},"${key}":${ownText}}`],
          ["a nested member twice", `{"isError":false,"${key}":{"mode":"EXECUTED",${ownText.slice(1)}}`],
        ] as const) {
          writeFileSync(path, text);
          const { code, output } = await run();
          expect(code, `${position}: ${label}`).toBe(1);
          expect(output, `${position}: ${label}`).toMatch(/RepeatedMemberError/);
        }
        write(path, { isError: false, [key]: changed });
        expect((await run()).code, `${position}: single changed answer`).toBe(1);
        write(path, { isError: false, [position === "recording" ? "result" : "payload"]: own });
      }
      expect((await run()).code).toBe(0);

      // Source aliases: the recording path resolves to the capture (direct, symlink, '..', hard link);
      // the stale recording elsewhere holds a changed answer that must not be the one compared.
      write(recordedFile, { isError: false, result: changed });
      const symlink = join(corpus, "alias-link.json");
      symlinkSync(capturePath, symlink);
      const hardlink = join(corpus, "alias-hard.json");
      linkSync(capturePath, hardlink);
      const dotted = join(entry, "captured", "..", "captured", "case.json");
      for (const [label, file] of [["direct", capturePath], ["symlink", symlink], ["dot segments", dotted], ["hard link", hardlink]] as const) {
        setCase(file);
        const { code, output } = await run();
        expect(code, label).toBe(1);
        expect(output, label).toMatch(/recorded evidence resolves to the capture itself/);
      }
      setCase(recordedFile);
      expect((await run()).code, "the changed recording itself fails").toBe(1);
    } finally {
      log.mockRestore();
    }
  }, 120_000);
});
