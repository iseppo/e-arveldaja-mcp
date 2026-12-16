import { readFileSync } from "node:fs";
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
