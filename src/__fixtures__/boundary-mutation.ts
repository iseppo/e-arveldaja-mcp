import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { EVIDENCE_POLICIES as Policies, EvidencePolicyName } from "../ledger-evidence/windows.js";

// Evidence-checks plan S8: a shared boundary-mutation harness. A test file
// mocks the window table with getters that read an override map and record
// every export read (trackedWindows); assertBoundaryReached then moves one
// policy's value one unit wider and one unit narrower (a calendar day, a
// business day or EUR 0.01) and requires, in each direction, a probe whose
// decision changes, whose run read the moved policy's export, and whose
// unmoved decision is reproducible. That attributes the change to the moved
// policy: nothing else differs between the two runs.
//
// BOUNDARY_REGISTRY names, for every policy of the table, the test file that
// runs it through the harness, or an exemption with the reason and the test
// that proves the exemption (scenario/window-boundary-registry.test.ts checks
// both, and that no production module copies a window into a module-level
// constant, which an override could not move).
//
// Usage (the factory must import this module lazily: vi.mock is hoisted):
//   const windows = vi.hoisted(() => newWindowState());
//   vi.mock("../ledger-evidence/windows.js", async importOriginal =>
//     (await import("../__fixtures__/boundary-mutation.js")).trackedWindows(await importOriginal(), windows));

export interface WindowState {
  /** Export name → the value its getter returns instead of the table's. */
  readonly overrides: Map<string, number>;
  /** Export names read since the last clear. */
  readonly reads: Set<string>;
}

export const newWindowState = (): WindowState => ({ overrides: new Map(), reads: new Set() });

/** The windows module with every export a getter that records the read and honours an override. */
export function trackedWindows(actual: Record<string, unknown>, state: WindowState): Record<string, unknown> {
  const mocked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    Object.defineProperty(mocked, name, {
      enumerable: true,
      get: () => {
        state.reads.add(name);
        return state.overrides.has(name) ? state.overrides.get(name) : value;
      },
    });
  }
  return mocked;
}

const WINDOWS_SOURCE = new URL("../ledger-evidence/windows.ts", import.meta.url);

/** Policy → the named exports that carry its value (`export const X = EVIDENCE_POLICIES.<policy>.value`). */
export const WINDOW_EXPORTS: ReadonlyMap<string, readonly string[]> = (() => {
  const exports = new Map<string, string[]>();
  for (const match of readFileSync(WINDOWS_SOURCE, "utf8").matchAll(/^export const ([A-Z][A-Z0-9_]*) = EVIDENCE_POLICIES\.([a-z_]+)\.value;$/gm)) {
    exports.set(match[2]!, [...(exports.get(match[2]!) ?? []), match[1]!]);
  }
  return exports;
})();

/** One unit of a policy's window: a day (calendar or business) or one cent. */
export const unitStep = (unit: string): number => unit === "eur" ? 0.01 : 1;

export interface BoundaryProbe<T = unknown> {
  readonly id: string;
  /** Which move this probe is built to show (both if unset). */
  readonly direction?: "widen" | "narrow";
  /** The probe's decision; compared with JSON equality. */
  run(): Promise<T> | T;
  /** The decision at the table's value, if known without a run (a golden); otherwise the probe is run unmoved, twice. */
  readonly expected?: T;
}

export interface BoundaryReach {
  readonly policy: string;
  readonly value: number;
  readonly widened: { readonly to: number; readonly probe: string };
  /** `floor`: the value is 0 and the registry records the floor (BOUNDARY_REGISTRY …floor) with its proof test. */
  readonly narrowed: { readonly to: number; readonly probe: string } | "floor";
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * The kind of a decision: its JSON type, and for an object its sorted keys. A
 * moved run must answer with a decision of the unmoved one's kind (null, "no
 * match", goes with any kind), so an error text, a missing field or another
 * shape never counts as a changed decision.
 */
export function decisionKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return `object{${Object.keys(value).sort().join(",")}}`;
  return typeof value;
}

const sameKind = (left: unknown, right: unknown) => left === null || right === null || decisionKind(left) === decisionKind(right);

/**
 * Moves `policy` one unit wider and one unit narrower; in each direction some
 * probe's decision must change, and that probe's moved run must have read
 * one of the policy's exports. Throws naming the direction no probe reached.
 */
export async function assertBoundaryReached(
  policies: typeof Policies,
  state: WindowState,
  policy: EvidencePolicyName,
  probes: readonly BoundaryProbe[],
): Promise<BoundaryReach> {
  const { value, unit } = policies[policy];
  const exports = WINDOW_EXPORTS.get(policy) ?? [];
  if (exports.length === 0) throw new Error(`${policy} has no named window export to move`);
  if (probes.length === 0) throw new Error(`${policy} has no probe`);
  const step = unitStep(unit);
  const reach: Partial<Record<"widen" | "narrow", { to: number; probe: string }>> = {};
  const misses: string[] = [];
  for (const direction of ["widen", "narrow"] as const) {
    const to = round(direction === "widen" ? value + step : value - step);
    // A window of 0 is the exact date (or amount). Narrowing it is skipped only
    // when the registry records that floor with a test proving −1 decides as 0.
    if (to < 0) {
      const coverage = BOUNDARY_REGISTRY[policy];
      if (!("harness" in coverage) || coverage.floor === undefined) {
        throw new Error(`${policy} ${value} → ${to} (${direction}): below zero, and the registry records no floor with a proof for it`);
      }
      continue;
    }
    for (const probe of probes.filter(candidate => candidate.direction === undefined || candidate.direction === direction)) {
      state.overrides.clear();
      const baseline = probe.expected ?? await probe.run();
      state.reads.clear();
      for (const name of exports) state.overrides.set(name, to);
      let moved: unknown;
      try {
        moved = await probe.run();
      } catch (error) {
        // An exception is no decision: it fails the check instead of counting as a change.
        throw new Error(`${policy} ${value} → ${to} (${direction}) ${probe.id}: the moved run threw: ${String(error)}`, { cause: error });
      } finally {
        state.overrides.clear();
      }
      const read = exports.some(name => state.reads.has(name));
      if (same(baseline, moved)) { misses.push(`${direction} ${probe.id}: unchanged`); continue; }
      if (!sameKind(moved, baseline)) {
        throw new Error(`${policy} ${value} → ${to} (${direction}) ${probe.id}: the moved run answered a ${decisionKind(moved)}, not a ${decisionKind(baseline)} decision`);
      }
      if (!read) { misses.push(`${direction} ${probe.id}: changed without reading ${exports.join("/")}`); continue; }
      // The unmoved decision is reproducible, so the change is the moved policy's.
      if (probe.expected === undefined && !same(baseline, await probe.run())) { misses.push(`${direction} ${probe.id}: not reproducible unmoved`); continue; }
      reach[direction] = { to, probe: probe.id };
      break;
    }
    if (reach[direction] === undefined) {
      throw new Error(`${policy} ${value} → ${to} (${direction}): no probe's decision changed through ${exports.join("/")}\n${misses.join("\n")}`);
    }
  }
  return { policy, value, widened: reach.widen!, narrowed: reach.narrow ?? "floor" };
}

export type BoundaryCoverage =
  /**
   * Runs through assertBoundaryReached in the named test file (under src/).
   * `floor`: the value is 0 and cannot narrow; `proof` names the test showing
   * that −1 decides exactly as 0 (the reason the narrow move is skipped).
   */
  | { readonly harness: string; readonly floor?: { readonly reason: string; readonly proof: { readonly file: string; readonly test: string } } }
  /** Not movable as a window; `proof` names the test (file + test title) that shows why. */
  | { readonly exempt: string; readonly proof: { readonly file: string; readonly test: string } };

/** Every evidence policy: where its boundary is moved both ways, or why it is not (S8 registry; replaces NOT_SWEPT). */
export const BOUNDARY_REGISTRY: Record<EvidencePolicyName, BoundaryCoverage> = {
  transfer_leg_business_days: { harness: "scenario/window-gap-sweep.test.ts" },
  reconcile_default_max_date_gap: { harness: "scenario/window-gap-sweep.test.ts" },
  reconcile_wide_leg_exact_date: {
    harness: "scenario/window-gap-sweep.test.ts",
    floor: {
      reason: "the value is 0 (the other leg's exact date); its one read site passes it as maxGapDays to the booking guard's inter-account date windows, which clamp it with Math.max(0, …), so −1 decides exactly as 0",
      proof: { file: "scenario/window-gap-sweep.test.ts", test: "reconcile_wide_leg_exact_date: narrowed to −1 it decides exactly as 0 (the booking-guard clamp)" },
    },
  },
  wise_lane_b_gap: { harness: "scenario/window-gap-sweep.test.ts" },
  camt_lane_b: { harness: "scenario/window-gap-sweep.test.ts" },
  bank_posting_duplicate_scan: { harness: "scenario/window-gap-sweep.test.ts" },
  camt_posting_scan: { harness: "scenario/window-gap-sweep.test.ts" },
  cross_source_settlement: { harness: "scenario/window-gap-sweep.test.ts" },
  wise_same_movement: { harness: "scenario/window-gap-sweep.test.ts" },
  wise_manual_lookalike: { harness: "scenario/window-gap-sweep.test.ts" },
  transfer_leg_calendar_bound: {
    exempt: "dominated by transfer_leg_business_days: no two dates more than the dominating calendar distance apart are within 2 business days, so the cap decides nothing until it drops below that distance",
    proof: { file: "scenario/window-boundary-probes.test.ts", test: "transfer_leg_calendar_bound is dominated by the business-day rule" },
  },
  reconcile_max_date_gap_cap: { harness: "scenario/window-boundary-probes.test.ts" },
  confirm_transaction_lane_b_gap: { harness: "scenario/window-boundary-probes.test.ts" },
  camt_own_transfer_settlement: { harness: "scenario/window-boundary-probes.test.ts" },
  transfer_leg_ack_filter_neighbour: { harness: "scenario/window-boundary-probes.test.ts" },
  bank_posting_amount_tolerance: { harness: "scenario/window-boundary-probes.test.ts" },
  camt_identity_marker: { harness: "scenario/window-boundary-probes.test.ts" },
  unconfirmed_duplicate: { harness: "scenario/window-boundary-probes.test.ts" },
  wise_side_journal: { harness: "scenario/window-boundary-probes.test.ts" },
  wise_invoice_payment: { harness: "scenario/window-boundary-probes.test.ts" },
  purchase_prepayment: { harness: "scenario/window-boundary-probes.test.ts" },
  purchase_invoice_same_amount: { harness: "scenario/window-boundary-probes.test.ts" },
  purchase_invoice_same_amount_gross: { harness: "scenario/window-boundary-probes.test.ts" },
  reading_indeterminate_marker: { harness: "documents/reading-operations-create.test.ts" },
  reading_indeterminate_marker_gross: { harness: "documents/reading-operations-create.test.ts" },
  receipt_same_gross: { harness: "scenario/window-boundary-probes.test.ts" },
  receipt_attachment_priority: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_legacy_distribution: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_cross_source_trade: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_cross_source_income_month: { harness: "scenario/window-boundary-probes.test.ts" },
};

// ------------------------------------------------------ constant boundaries
//
// Astra EV #7: boundaries CLAUDE.md claims for these flows that are module
// constants, not windows of the table, so no getter can move them: the ±60 s
// Lightyear trade↔conversion rules and the EUR 0.10 statement closing-balance
// tolerance. They are registered here, apart from the window table, and
// pinned on the input side: for every side of the offset and every candidate
// group the boundary claims, a probe at the value (inside) and one unit past it
// (outside) must decide as stated, and differently. The proof that those
// probes pin the comparison itself is a mutation check: the registered site is
// rewritten one unit wider and one unit narrower in a copy of its module (its
// relative imports pointed at the real modules, nothing under src/ written),
// and the copy must change the outside probe's decision (widened) and the
// inside probe's (narrowed) in every pair. Production code is untouched.

export interface ConstantBoundary {
  /** Module under src/ that makes the decision. */
  readonly module: string;
  /** The constant the comparison reads. */
  readonly constant: string;
  readonly value: number;
  readonly unit: "seconds" | "eur";
  /** The comparison, exactly as written in the module (once); the mutation check rewrites `constant` in it. */
  readonly site: string;
  /** What the comparison decides. */
  readonly decision: string;
  /** Offset sides (input minus reference) at which the comparison has this boundary. */
  readonly sides: ReadonlyArray<"negative" | "positive">;
  /** Candidate groups probed: one candidate, or several in one decision. */
  readonly groups: ReadonlyArray<"single" | "multi">;
  /** Why a side or group is not probed (required when sides or groups are not both). */
  readonly scope?: string;
  /** Test file (under src/) that runs assertConstantBoundary for it. */
  readonly harness: string;
}

export const CONSTANT_BOUNDARIES = {
  lightyear_statement_pairing: {
    module: "lightyear/trade-extraction.ts", constant: "FUNDING_WINDOW_SECONDS", value: 60, unit: "seconds",
    site: "Math.abs(ts - convTs) <= FUNDING_WINDOW_SECONDS",
    decision: "statement trade↔conversion pairing: a same-day same-amount group pairs through its edges within ±60 s (CLAUDE.md, assignOneToOne)",
    sides: ["negative", "positive"], groups: ["multi"],
    scope: "a group of one trade and one conversion pairs at any distance (the site is never read), so only multi-candidate groups have this boundary",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  lightyear_smaller_conversion: {
    module: "lightyear/trade-extraction.ts", constant: "FUNDING_WINDOW_SECONDS", value: 60, unit: "seconds",
    site: "conversion.ts >= ts - FUNDING_WINDOW_SECONDS",
    decision: "USD pool buy relief: a buy links the one smaller EUR→USD conversion in [buy − 60 s, buy] (poolTradePass)",
    sides: ["negative"], groups: ["single", "multi"],
    scope: "the window is one-sided: a conversion after the buy is outside at any distance (the `conversion.ts <= ts` bound, probed at 0 and +1 s as stated decisions)",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  lightyear_mcp_eligibility: {
    module: "lightyear/mcp-activity.ts", constant: "FUNDING_WINDOW_SECONDS", value: 60, unit: "seconds",
    site: "Math.abs(fill - exchange) <= FUNDING_WINDOW_SECONDS",
    decision: "MCP activity: a USD trade is drafted per trade / monthly only with its one exact conversion within ±60 s (eligible_for_mixed_draft)",
    sides: ["negative", "positive"], groups: ["single", "multi"],
    scope: "multi = several USD trades, each with its own exact conversion; a same-amount group is decided by the statement pairing site first (lightyear_statement_pairing)",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  statement_balance_tolerance: {
    module: "statement-balance-check.ts", constant: "STATEMENT_BALANCE_TOLERANCE_EUR", value: 0.10, unit: "eur",
    site: "opts?.tolerance ?? STATEMENT_BALANCE_TOLERANCE_EUR",
    decision: "statement closing-balance tripwire: within_tolerance for a closing within ±EUR 0.10 of the expected ledger balance",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one statement balance against one ledger balance: there is no candidate group",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
} as const satisfies Record<string, ConstantBoundary>;

export type ConstantBoundaryName = keyof typeof CONSTANT_BOUNDARIES;

export interface ConstantProbe<M> {
  readonly id: string;
  /** Signed input offset (input − reference) in the boundary's unit: ±value is inside, ±(value + one unit) outside. */
  readonly offset: number;
  readonly group: "single" | "multi";
  /** The decision, made by `module` (the real one, or a rewritten copy). */
  run(module: M): unknown;
  /** The decision as stated, at the real value. */
  readonly expected: unknown;
}

const SRC_ROOT = new URL("../", import.meta.url);

/** The module source with its site rewritten, and its relative imports pointed at the real modules. */
export function rewrittenModuleSource(boundary: ConstantBoundary, move: "widen" | "narrow"): string {
  const source = readFileSync(new URL(boundary.module, SRC_ROOT), "utf8");
  if (source.split(boundary.site).length !== 2) throw new Error(`${boundary.module}: the site "${boundary.site}" must occur exactly once`);
  const step = unitStep(boundary.unit);
  const moved = boundary.site.replace(boundary.constant, `(${boundary.constant} ${move === "widen" ? "+" : "-"} ${step})`);
  const directory = new URL(".", new URL(boundary.module, SRC_ROOT));
  return source.replace(boundary.site, moved)
    .replace(/((?:from|import)\s*\(?\s*)"(\.{1,2}\/[^"]+)\.js"/g, (_, prefix: string, relative: string) =>
      `${prefix}"${new URL(`${relative}.ts`, directory).pathname}"`);
}

async function loadModule<M>(boundary: ConstantBoundary, move?: "widen" | "narrow"): Promise<M> {
  if (move === undefined) return await import(new URL(boundary.module, SRC_ROOT).href) as M;
  // A fresh file per load (os.tmpdir() is the test file's own temp root), so no module cache is shared.
  const file = join(mkdtempSync(join(tmpdir(), "boundary-mutant-")), `${move}-${boundary.module.replace(/\W+/g, "-")}.ts`);
  writeFileSync(file, rewrittenModuleSource(boundary, move));
  return await import(pathToFileURL(file).href) as M;
}

export interface ConstantReach {
  readonly name: string;
  /** Per side and group: the inside and outside probes, each changed by the narrowed and widened copy. */
  readonly pairs: ReadonlyArray<{ readonly side: string; readonly group: string; readonly inside: string; readonly outside: string }>;
}

/**
 * Checks a constant boundary (see above): every probe decides as stated with
 * the real module; for each registered side and group, a probe at ±value and
 * one at ±(value + one unit) decide differently; the copy with the site one
 * unit wider changes the outside probe of every pair, the one unit narrower
 * copy the inside probe. An exception or a decision of another kind fails.
 */
export async function assertConstantBoundary<M>(name: ConstantBoundaryName, probes: ReadonlyArray<ConstantProbe<M>>): Promise<ConstantReach> {
  const boundary: ConstantBoundary = CONSTANT_BOUNDARIES[name];
  const step = unitStep(boundary.unit);
  const real = await loadModule<M>(boundary);
  for (const probe of probes) {
    if (!same(await probe.run(real), probe.expected)) throw new Error(`${name} ${probe.id}: decides ${JSON.stringify(await probe.run(real))}, stated ${JSON.stringify(probe.expected)}`);
  }
  const copies = { widen: await loadModule<M>(boundary, "widen"), narrow: await loadModule<M>(boundary, "narrow") };
  const pairs: Array<{ side: string; group: string; inside: string; outside: string }> = [];
  for (const side of boundary.sides) {
    for (const group of boundary.groups) {
      const sign = side === "negative" ? -1 : 1;
      const at = (offset: number) => probes.filter(probe => probe.group === group && round(probe.offset) === round(sign * offset));
      const pair = at(boundary.value).flatMap(inside => at(boundary.value + step).map(outside => ({ inside, outside })))
        .find(({ inside, outside }) => !same(inside.expected, outside.expected));
      if (pair === undefined) throw new Error(`${name}: no ${group} probe pair at ${sign * boundary.value} and ${sign * (boundary.value + step)} that decide differently`);
      for (const [move, probe] of [["widen", pair.outside], ["narrow", pair.inside]] as const) {
        let moved: unknown;
        try {
          moved = await probe.run(copies[move]);
        } catch (error) {
          throw new Error(`${name} ${move} ${probe.id}: the rewritten site threw: ${String(error)}`, { cause: error });
        }
        if (same(moved, probe.expected)) throw new Error(`${name}: the site moved one unit (${move}) does not change ${probe.id}`);
        if (!sameKind(moved, probe.expected)) throw new Error(`${name} ${move} ${probe.id}: answered a ${decisionKind(moved)}, not a ${decisionKind(probe.expected)} decision`);
      }
      pairs.push({ side, group, inside: pair.inside.id, outside: pair.outside.id });
    }
  }
  return { name, pairs };
}
