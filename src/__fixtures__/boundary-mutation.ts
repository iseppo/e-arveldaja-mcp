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
export const unitStep = (unit: string): number => unit === "eur" ? 0.01 : unit === "ratio" ? 0.0001 : 1;

/** A constant boundary's move: its `step`, else one unit of its `unit`. */
const boundaryStep = (boundary: ConstantBoundary): number => boundary.step ?? unitStep(boundary.unit);

/**
 * The registered site with its constant moved one step: `widen` admits more
 * input (raises a maximum, lowers a minimum), `narrow` admits less.
 */
export function movedSite(boundary: ConstantBoundary, move: "widen" | "narrow"): string {
  const raise = (move === "widen") === ((boundary.bound ?? "max") === "max");
  // The moved value as a literal (12 significant digits), so float drift of `value ± step` cannot blur it.
  const moved = Number((boundary.value + (raise ? 1 : -1) * boundaryStep(boundary)).toPrecision(12));
  return boundary.site.replace(boundary.constant, `(${moved} /* ${boundary.constant} ${raise ? "+" : "-"} ${boundaryStep(boundary)} */)`);
}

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
  lightyear_overlap: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_hand_amount: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_usd_income: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_replacement: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_entry_before: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_entry_after: { harness: "scenario/window-boundary-probes.test.ts" },
  lightyear_settlement: { harness: "scenario/window-boundary-probes.test.ts" },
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
  /** Module under src/ that defines the constant, when not `module` itself. */
  readonly definedIn?: string;
  readonly value: number;
  /**
   * `ratio`: a relative bound, moved by one basis point (0.0001); its probes straddle it at adjacent cents of the input.
   * `cents` / `count` / `days` / `confidence` (a 0–100 score) / `characters` / `milliseconds`: moved by one.
   */
  readonly unit: "seconds" | "milliseconds" | "eur" | "cents" | "ratio" | "count" | "days" | "confidence" | "characters";
  /** The move, when one unit of `unit` is not the constant's granularity (stated in `decision`). */
  readonly step?: number;
  /**
   * `max` (default): the input is inside at or below the value (a tolerance, a cap); `min`: inside at or
   * above it (a minimum confidence, count or length). Decides which way `widen` moves the constant.
   */
  readonly bound?: "max" | "min";
  /**
   * The one move that cannot change a decision, and why (another registered site applies the same bound to
   * every candidate this site lets through): the check then requires the copy moved that way to leave the
   * pair's probe unchanged, and the other move to change it.
   */
  readonly dominated?: { readonly move: "widen" | "narrow"; readonly reason: string };
  /** Edge-paired probes only: the input's granularity (default one unit; `ratio`: one cent, `cents` inputs; 1 for inputs given in cents). */
  readonly inputStep?: number;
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
  /**
   * The site has no inside/outside edge, and why: an evidence-selection window (`.slice(0, N)` of the newest
   * candidates, where one row more and one row less each change what the later checks see) or an equality
   * with the value. The check then requires each move to change some probe's decision, without an edge pair.
   * A `.slice(` window is invisible to the static threshold scan, so it is registered by this reason alone.
   */
  readonly pointwise?: string;
  /** Test file (under src/) that runs assertConstantBoundary for it. */
  readonly harness: string;
}

export const CONSTANT_BOUNDARIES = {
  vat_eu_acquisition: {
    module: "reporting/year-check/vat.ts", constant: "LIMITED_GOODS_THRESHOLD_EUR", definedIn: "limited-vat-guidance.ts",
    value: 10_000, unit: "eur", site: "goods ? LIMITED_GOODS_THRESHOLD_EUR : VAT_REGISTRATION_THRESHOLD_EUR",
    decision: "year check: ask about registration only above the calendar-year EU goods acquisition limit",
    sides: ["positive"], groups: ["single", "multi"],
    scope: "the annual acquisition total must exceed a positive ceiling, credits reduce that total",
    harness: "reporting/year-check/vat.test.ts",
  },
  lightyear_blocking_journals: {
    module: "lightyear/opening-anomalies.ts", constant: "MAX_BLOCKING_JOURNALS", definedIn: "lightyear/account-facts.ts", value: 50, unit: "count",
    site: ".slice(0, MAX_BLOCKING_JOURNALS)",
    decision: "Lightyear opening: show every repeated document group only if all blocking journal IDs fit. Even one omitted ID prevents a historical review.",
    sides: ["positive"], groups: ["multi"],
    scope: "One count of distinct journals across all repeated documents. A repeated document always involves multiple journals.",
    harness: "lightyear/opening-anomalies.test.ts",
  },
  lightyear_review_links: {
    module: "lightyear/opening-conflicts.ts", constant: "MAX_BLOCKING_JOURNALS", definedIn: "lightyear/account-facts.ts", value: 50, unit: "count",
    site: ".max(MAX_BLOCKING_JOURNALS)",
    decision: "Lightyear opening: the historical review request accepts at most 50 journal-to-movement links.",
    sides: ["positive"], groups: ["single"],
    scope: "The count applies to one request's entire link array, irrespective of how the documents are grouped.",
    harness: "lightyear/opening-conflicts.test.ts",
  },
  lightyear_saved_review_links: {
    module: "lightyear/account-facts.ts", constant: "MAX_BLOCKING_JOURNALS", value: 50, unit: "count",
    site: "review.links.length > MAX_BLOCKING_JOURNALS",
    decision: "Lightyear opening: refuse a saved historical review with more journal links than the owner could have approved.",
    sides: ["positive"], groups: ["single"],
    scope: "One saved opening contains a single array of approved links, checked as a whole.",
    harness: "lightyear/coverage.test.ts",
  },
  lightyear_statement_pairing: {
    module: "lightyear/trade-extraction.ts", constant: "PAIRING_WINDOW_SECONDS", value: 60, unit: "seconds",
    site: "Math.abs(ts - convTs) <= PAIRING_WINDOW_SECONDS",
    decision: "trade↔conversion pairing in another currency than EUR and USD: a same-day same-amount group pairs through its edges within ±60 s (CLAUDE.md, assignOneToOne)",
    sides: ["negative", "positive"], groups: ["multi"],
    scope: "a group of one trade and one conversion pairs at any distance (the site is never read), so only multi-candidate groups have this boundary",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  lightyear_identity_proceeds: {
    module: "lightyear/trade-projection.ts", constant: "IDENTITY_PROCEEDS_RELATIVE_BOUND", value: 0.01, unit: "ratio",
    site: "withinProceedsTolerance(consideration, gains[idx]!.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)",
    decision: "FX sell exact-identity fallback: a sell outside the ordinary proceeds tolerance takes its sole exact-identity gains row only within 1 % (+ EUR 0.02) of the row's proceeds (CLAUDE.md, matchSellsToCapitalGains)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "the fallback takes a row only when it is the sell's one exact-identity row with one same-day owner; several candidates are refused before the bound is read (the ambiguity branches), so there is no multi-candidate group",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  lightyear_pool_sell_proceeds: {
    module: "lightyear/trade-planner.ts", constant: "IDENTITY_PROCEEDS_RELATIVE_BOUND", definedIn: "lightyear/trade-projection.ts", value: 0.01, unit: "ratio",
    site: "!withinProceedsTolerance(gross / 100, gain.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)",
    decision: "USD pool sale kept in USD: its ECB-valued proceeds must lie within 1 % (+ EUR 0.02) of its gains row, else the sale is held pool_sell_proceeds_conflict (planLightyearTrades)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one sale against the one gains row its identity matched (matchSellsToCapitalGains decides the row first): there is no candidate group",
    harness: "tools/lightyear-pool-trades.test.ts",
  },
  statement_balance_tolerance: {
    module: "statement-balance-check.ts", constant: "STATEMENT_BALANCE_TOLERANCE_EUR", value: 0.10, unit: "eur",
    site: "opts?.tolerance ?? STATEMENT_BALANCE_TOLERANCE_EUR",
    decision: "statement closing-balance tripwire: within_tolerance for a closing within ±EUR 0.10 of the expected ledger balance",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one statement balance against one ledger balance: there is no candidate group",
    harness: "scenario/constant-boundary-probes.test.ts",
  },
  month_overview_negative_cash: {
    module: "reporting/month-overview.ts", constant: "STATEMENT_BALANCE_TOLERANCE_EUR", definedIn: "statement-balance-check.ts", value: 0.10, unit: "eur",
    site: "cents < -toCents(STATEMENT_BALANCE_TOLERANCE_EUR)",
    decision: "monthly overview: a cash account whose month-end ledger balance is more than EUR 0.10 below zero raises the negative_cash question and makes the cash block provisional (negativeCash)",
    sides: ["negative"], groups: ["single"],
    scope: "only a balance below zero is asked about, and each bank account is compared with zero on its own: there is no positive side and no candidate group",
    harness: "reporting/month-overview.test.ts",
  },
  month_overview_silent_bank_empty: {
    module: "reporting/month-overview.ts", constant: "STATEMENT_BALANCE_TOLERANCE_EUR", definedIn: "statement-balance-check.ts", value: 0.10, unit: "eur",
    site: "<= toCents(STATEMENT_BALANCE_TOLERANCE_EUR)",
    decision: "monthly overview: a bank account without rows is asked about (bank_rows_missing) unless its ledger balance at the end of that month is within EUR 0.10 of zero, when it was probably closed (silentBanks)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one bank account's balance against zero, month by month: there is no candidate group",
    harness: "reporting/month-overview.test.ts",
  },
  month_overview_missing_documents: {
    module: "reporting/month-overview.ts", constant: "MISSING_DOCUMENTS_MIN_EUR", value: 100, unit: "eur", bound: "min",
    site: "sum < MISSING_DOCUMENTS_MIN_EUR",
    decision: "monthly overview: missing source documents of at least EUR 100 in total make profit and unusual costs provisional; a smaller total is listed but leaves them settled (openQuestions)",
    sides: ["positive"], groups: ["single"],
    scope: "a one-sided minimum on the month's absolute total: there is no negative side and no candidate group",
    harness: "reporting/month-overview.test.ts",
  },
  // ---- Astra EV3 (owner 2026-12-16): every decision threshold of the inventory, probed per site.
  // money tolerances
  ecb_invoice_rate_match: {
    module: "fx/invoice-rate-check.ts", constant: "ECB_RATE_RELATIVE_TOLERANCE", value: 0.005, unit: "ratio", inputStep: 0.0001,
    site: "withinRelativeTolerance(rate, outcome.rate.rate, ECB_RATE_RELATIVE_TOLERANCE)",
    decision: "foreign purchase invoice ECB check: a currency_rate within 0.5 % of the ECB rate of its date matches, else it deviates (a hold note with a proposed correction)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice rate against one ECB rate: there is no candidate group; the input is the rate in 0.0001 steps",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  fx_line_min_limit: {
    module: "banking/reconciliation/fx-settlement.ts", constant: "FX_LINE_MIN_LIMIT_EUR", value: 1, unit: "eur",
    site: "toCents(FX_LINE_MIN_LIMIT_EUR)",
    decision: "full FX settlement: a payment differing from the invoice EUR base by at most max(EUR 1.00, 3 % of the base) gets an automatic exchange-difference line, more is held (planFxSettlement)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one payment against one invoice: there is no candidate group; probed on a base below EUR 33.34, where the EUR 1.00 floor is the limit",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  fx_invoice_max_days: {
    module: "banking/reconciliation/fx-settlement.ts", constant: "FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT", value: 62, unit: "days",
    site: "days > FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT",
    decision: "full FX settlement: an invoice dated at most 62 days before the payment can take an FX line, an older one is a date problem (review) (fxInvoiceDateProblem)",
    sides: ["positive"], groups: ["single"],
    scope: "the bound is one-sided (invoice before payment); an invoice after the payment is the purchase_prepayment window's; one invoice date against one payment date",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  one_sided_eur_conflict: {
    module: "banking/reconciliation/amount-resolution.ts", constant: "ONE_CENT", definedIn: "money-cents.ts", value: 1, unit: "cents",
    site: "centsWithinTolerance(toCents(left), toCents(right), ONE_CENT)",
    decision: "one-sided transfer EUR amount: a EUR amount and its base_amount (or a foreign row's base and amount / rate) more than one cent apart are one_sided_eur_amount_conflict (resolveOneSidedTransferAmount)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one row's two EUR figures: there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  lightyear_legacy_cent_match: {
    module: "lightyear/fx.ts", constant: "LEGACY_CENT_MATCH_TOLERANCE", value: 0.0100000001, unit: "eur", inputStep: 1,
    site: "Math.abs(roundMoney(left) - roundMoney(right)) <= LEGACY_CENT_MATCH_TOLERANCE",
    decision: "Lightyear amounts agree to the cent (agreesToCent): a rate fits a trade's EUR and foreign net within EUR 0.01, else the rate is contradictory (resolveFxPair; also the legacy conversion pairing, gross = net + tax + fee and the distribution EUR checks)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one EUR amount against one converted amount (the one rate of the probe): a candidate group is decided by resolveFxPair's orientation rules after this comparison",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  lightyear_legacy_reservation_prefilter: {
    module: "lightyear/conversion-reservations.ts", constant: "LEGACY_CENT_MATCH_TOLERANCE", definedIn: "lightyear/fx.ts", value: 0.0100000001, unit: "eur", inputStep: 1,
    site: "roundedConversionAmount,\n          LEGACY_CENT_MATCH_TOLERANCE,",
    decision: "statement conversion reservation, legacy (cent-tolerant) pass: the index visits conversions within EUR 0.01 of a trade's conversion amount; a visited one is reserved for the trade (collectTradeReservedConversionRefs)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one trade against one conversion: there is no candidate group",
    dominated: { move: "widen", reason: "every conversion the widened index visits is still filtered by agreesToCent with the same EUR 0.01 (lightyear_legacy_cent_match), so a wider prefilter reserves nothing more" },
    harness: "scenario/threshold-probes-money.test.ts",
  },
  lightyear_min_fx_rate_pair: {
    module: "lightyear/fx.ts", constant: "MIN_FX_RATE", value: 0.0001, unit: "ratio", step: 0.000001, inputStep: 0.000001, bound: "min",
    site: "rate < MIN_FX_RATE",
    decision: "Lightyear FX pair: a statement rate below 0.0001 is invalid_rate (resolveFxPair refuses the trade's EUR resolution); moved by 0.000001, the precision of a statement rate",
    sides: ["positive"], groups: ["single"],
    scope: "a rate floor: only rates at or above it are inside (the positive side); one rate is probed, a list is refused at its first invalid rate",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  lightyear_min_fx_rate_fee: {
    module: "lightyear/trade-extraction.ts", constant: "MIN_FX_RATE", definedIn: "lightyear/fx.ts", value: 0.0001, unit: "ratio", step: 0.000001, inputStep: 0.000001, bound: "min",
    site: "rate < MIN_FX_RATE ||",
    decision: "Lightyear trade fee in EUR: a foreign fee converts only at a rate of at least 0.0001, else it is unknown (null) and the trade's EUR cost leaves it out (tradeFeeInEur, also read by book_lightyear_trades)",
    sides: ["positive"], groups: ["single"],
    scope: "a rate floor: only rates at or above it are inside (the positive side); one trade's one rate, no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  currency_rounding_small: {
    module: "tools/currency-rounding.ts", constant: "SMALL_ROUNDING_THRESHOLD", value: 0.1, unit: "eur", inputStep: 1,
    site: "abs < SMALL_ROUNDING_THRESHOLD",
    decision: "reconcile_currency_rounding: a settled foreign invoice's EUR residual below EUR 0.10 is a small residual (booked as an FX journal, offered the in-place rate fix: small_residual_options; small_rounding on opt-in), from EUR 0.10 a plain fx_difference (categorizeDiff)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice's residual: each invoice is categorized alone, there is no candidate group",
    harness: "tools/currency-rounding.test.ts",
  },
  currency_rounding_fx_limit: {
    module: "tools/currency-rounding.ts", constant: "FX_DIFFERENCE_LIMIT", value: 1, unit: "eur", inputStep: 1,
    site: "abs <= FX_DIFFERENCE_LIMIT",
    decision: "reconcile_currency_rounding: a residual up to EUR 1.00 is an fx_difference (FX journal), above it review (categorizeDiff)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice's residual: each invoice is categorized alone, there is no candidate group",
    harness: "tools/currency-rounding.test.ts",
  },
  currency_rounding_opt_in: {
    module: "tools/currency-rounding.ts", constant: "SMALL_ROUNDING_THRESHOLD", value: 0.1, unit: "eur", inputStep: 1,
    site: "Math.abs(c.diff_eur) < SMALL_ROUNDING_THRESHOLD",
    decision: "reconcile_currency_rounding: adjust_invoice_rate_invoice_ids may name only an invoice whose residual is below EUR 0.10; any other is refused",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one opted-in invoice: each named invoice is checked alone, there is no candidate group",
    dominated: { move: "widen", reason: "an opted-in invoice must also be in-place eligible, which needs a small residual by categorizeDiff (currency_rounding_small): a wider site here admits nothing more" },
    harness: "tools/currency-rounding.test.ts",
  },
  limited_vat_charged_vat_total: {
    module: "limited-vat.ts", constant: "TOLERANCE", value: 0.005, unit: "eur", inputStep: 1,
    site: "Math.abs(invoice.vat_price ?? 0) > TOLERANCE",
    decision: "limited_vat month: a foreign purchase invoice whose supplier charged VAT (its VAT total beyond EUR 0.005, either sign) is a review item, never booked (supplierChargedVat)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice's figures: each invoice is classified alone, there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  limited_vat_charged_gross_net: {
    module: "limited-vat.ts", constant: "TOLERANCE", value: 0.005, unit: "eur", inputStep: 1,
    site: "Math.abs(invoice.gross_price - invoice.net_price) > TOLERANCE",
    decision: "limited_vat month: a foreign purchase invoice whose supplier charged VAT (its gross − net beyond EUR 0.005, either sign) is a review item, never booked (supplierChargedVat)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice's figures: each invoice is classified alone, there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  limited_vat_charged_item_vat: {
    module: "limited-vat.ts", constant: "TOLERANCE", value: 0.005, unit: "eur", inputStep: 1,
    site: "Math.abs(item.vat_amount ?? 0) > TOLERANCE",
    decision: "limited_vat month: a foreign purchase invoice whose supplier charged VAT (a row's VAT amount beyond EUR 0.005, either sign) is a review item, never booked (supplierChargedVat)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one invoice's figures: each invoice is classified alone, there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  sale_invoice_line_vat_replaced: {
    module: "tools/crud/sale-invoices.ts", constant: "VAT_EPSILON", value: 0.005, unit: "eur", inputStep: 1,
    site: "(rate ?? 0) > 0 || Math.abs(amount ?? 0) > VAT_EPSILON",
    decision: "sale invoice VAT readback check: a line sent without VAT reads back with a VAT amount above EUR 0.005 in size: vat_replaced (saleInvoiceVatCheck warning)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "VAT is compared by size (a credit note has negative VAT); one readback, no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  sale_invoice_total_vat_replaced: {
    module: "tools/crud/sale-invoices.ts", constant: "VAT_EPSILON", value: 0.005, unit: "eur", inputStep: 1,
    site: "(allZero && Math.abs(invoiceVat ?? 0) > VAT_EPSILON)",
    decision: "sale invoice VAT readback check: every line sent without VAT and the invoice reads back with VAT above EUR 0.005 in size: vat_replaced (saleInvoiceVatCheck warning)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "VAT is compared by size (a credit note has negative VAT); one readback, no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  sale_invoice_vat_on_non_vat_payer: {
    module: "tools/crud/sale-invoices.ts", constant: "VAT_EPSILON", value: 0.005, unit: "eur", inputStep: 1,
    site: "company_vat_status === \"none\") && Math.abs(invoiceVat ?? 0) > VAT_EPSILON",
    decision: "sale invoice VAT readback check: a limited or non-VAT company's sale invoice reads back with VAT above EUR 0.005 in size: vat_on_non_vat_payer (saleInvoiceVatCheck warning)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "VAT is compared by size (a credit note has negative VAT); one readback, no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  reading_money_near: {
    module: "document-reading-check.ts", constant: "MONEY_TOLERANCE", value: 0.005, unit: "eur", inputStep: 1,
    site: "tolerance = MONEY_TOLERANCE",
    decision: "document reading check: an answered amount is the document's value only within EUR 0.005 (near: the proof quote must carry it, the read trio and A1 coverage compare with it), else the reading is held",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one answered gross against the one document value: there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  reading_a1_larger_value: {
    module: "document-reading-check.ts", constant: "MONEY_TOLERANCE", value: 0.005, unit: "eur", inputStep: 1,
    site: "value > gross + MONEY_TOLERANCE",
    decision: "document reading check A1: a document value more than EUR 0.005 above the accepted gross is a larger value that must be cited as a gross competitor, else competitor_omitted",
    sides: ["positive"], groups: ["single"],
    scope: "A1 looks only at values above the gross (one-sided); one extra value, no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  unconfirmed_small_expense: {
    module: "tools/analyze-unconfirmed.ts", constant: "MAX_EXPENSE_AMOUNT", value: 50, unit: "eur", inputStep: 1,
    site: "absAmount <= MAX_EXPENSE_AMOUNT",
    decision: "analyze_unconfirmed_transactions: an outgoing bank row of at most EUR 50 whose description is a known fee pattern is suggested as confirm_expense, a larger one is not",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one row's magnitude (|amount|): the input is the outgoing amount, positive; each row is suggested alone",
    harness: "tools/analyze-unconfirmed.test.ts",
  },
  receipt_ledger_bank_leg: {
    module: "banking/receipt-ledger-check.ts", constant: "RECEIPT_LEDGER_AMOUNT_TOLERANCE", value: 0.01, unit: "eur", inputStep: 1,
    site: "exactEuroAmount(expected), Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100)",
    decision: "receipt ledger check: the registration journal's bank leg must post the transaction's EUR amount within EUR 0.01, else ledger_posting_mismatch (checkReceiptLedger)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one transaction's one bank leg: there is no candidate group",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  receipt_ledger_per_account: {
    module: "banking/receipt-ledger-check.ts", constant: "RECEIPT_LEDGER_AMOUNT_TOLERANCE", value: 0.01, unit: "eur", inputStep: 1,
    site: "exactInvoiceSum(invoices.filter(inv=>inv.ledger_accounts_id===id)),Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100)",
    decision: "receipt ledger check: each receivable/payable account must carry its own invoices' amounts within EUR 0.01, even when the contra total agrees, else ledger_posting_mismatch",
    sides: ["negative", "positive"], groups: ["multi"],
    scope: "the per-account bound only differs from the contra total with several invoice accounts (two accounts off in opposite directions), so only that group is probed",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  receipt_ledger_contra_total: {
    module: "banking/receipt-ledger-check.ts", constant: "RECEIPT_LEDGER_AMOUNT_TOLERANCE", value: 0.01, unit: "eur", inputStep: 1,
    site: "exactInvoiceSum(invoices), Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100)",
    decision: "receipt ledger check: the contra leg must post the linked invoices' total within EUR 0.01, else ledger_posting_mismatch",
    sides: ["negative", "positive"], groups: ["multi"],
    scope: "with one invoice account the per-account bound is the same comparison; the total is probed with two accounts each a cent off in the same direction",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  // counts, days and lengths
  history_min_streak: {
    module: "receipts/counterparty-booking-history.ts", constant: "MIN_STREAK", value: 3, unit: "count", bound: "min",
    site: "streak < MIN_STREAK && !shortButConsistent",
    decision: "counterparty booking history: the newest treatment is suggested (review-only) after an unbroken run of at least 3 rows; a shorter run only when the whole history is consistent on a strong identity (lookupCounterpartyHistory)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum count: only runs at or above it are inside (the positive side); one counterparty's history, its suggestion is one treatment",
    harness: "receipts/counterparty-booking-history.test.ts",
  },
  history_min_consistent: {
    module: "receipts/counterparty-booking-history.ts", constant: "MIN_CONSISTENT", value: 2, unit: "count", bound: "min",
    site: "streak >= MIN_CONSISTENT",
    decision: "counterparty booking history: a history whose every row (at least 2) carries one treatment, on a strong identity (client, IBAN or legal-form name) to a non-bank account, is suggested below the 3-row streak",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum count: only histories at or above it are inside (the positive side); one counterparty's history, its suggestion is one treatment",
    harness: "receipts/counterparty-booking-history.test.ts",
  },
  supplier_history_min_recent: {
    module: "currency-equivalent-check.ts", constant: "SUPPLIER_HISTORY_MIN_INVOICES", value: 3, unit: "count", bound: "min",
    site: "recent.length < SUPPLIER_HISTORY_MIN_INVOICES",
    decision: "receipt currency-equivalent check: a supplier's currency history is a signal only with at least 3 recent invoices (supplierCurrencySignal; the signal makes an extracted EUR-equivalent amount a review)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum count: only histories at or above it are inside (the positive side); one supplier's history",
    dominated: { move: "widen", reason: "a history of 2 invoices also fails the same minimum on its dominant currency's count (supplier_history_min_count), so a lower minimum here admits nothing more" },
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  supplier_history_min_count: {
    module: "currency-equivalent-check.ts", constant: "SUPPLIER_HISTORY_MIN_INVOICES", value: 3, unit: "count", bound: "min",
    site: "count < SUPPLIER_HISTORY_MIN_INVOICES",
    decision: "receipt currency-equivalent check: the dominant currency must carry at least 3 of the recent invoices",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum count: only counts at or above it are inside (the positive side); one supplier's history",
    dominated: { move: "widen", reason: "2 invoices of at least 3 recent ones are at most a 67 % share, below the 80 % share minimum (supplier_history_min_share), so a lower minimum here admits nothing more" },
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  supplier_history_min_share: {
    module: "currency-equivalent-check.ts", constant: "SUPPLIER_HISTORY_MIN_SHARE", value: 0.8, unit: "ratio", step: 0.1, inputStep: 1, bound: "min",
    site: "count / recent.length < SUPPLIER_HISTORY_MIN_SHARE",
    decision: "receipt currency-equivalent check: the dominant currency must carry at least 80 % of the recent invoices (window 10); moved by 0.1, one invoice of a full window",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum share: only shares at or above it are inside (the positive side); probed on a full 10-invoice window, input = invoices in the dominant currency",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  camt_identity_prefix: {
    module: "camt/day-reconciliation.ts", constant: "IDENTITY_PREFIX_MIN_LENGTH", value: 16, unit: "characters", bound: "min",
    site: "shorter.length >= IDENTITY_PREFIX_MIN_LENGTH",
    decision: "cross-source day reconciliation: a statement entry and a booked row of the other source agree on identity when one's text is a prefix of the other's of at least 16 characters (identityAgrees); an agreed lone same-key pair is skipped quietly (identity_agreed), otherwise it stays a possible_duplicate review",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum length: only prefixes at or above it are inside (the positive side); one entry against one booked row (several are held before identity is read)",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  printed_reference_min_digits: {
    module: "document-reading-reference.ts", constant: "REFERENCE_MIN_DIGITS", value: 4, unit: "characters", bound: "min",
    site: "digits.length < REFERENCE_MIN_DIGITS",
    decision: "document reading: a labelled payment reference (viitenumber) is taken only with at least 4 digits and a valid 7-3-1 check digit (printedPaymentReference)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum length: only references at or above it are inside (the positive side); one printed reference (several distinct ones are ambiguous after this filter)",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  journal_reference_token_join: {
    module: "journal-reference-scan.ts", constant: "MAX_TOKEN_JOIN", value: 3, unit: "count",
    site: "addRunJoins(keys, tokens.map(journalReferenceKey), MAX_TOKEN_JOIN)",
    decision: "journal reference scan: a document reference matches journal text spread over at most 3 adjacent whitespace tokens (textCarriesStrongReference; the duplicate journal-reference hold)",
    sides: ["positive"], groups: ["single"],
    scope: "a maximum count of joined tokens (positive side only); probed with tokens of two sub-tokens each, so the 4-sub-token run cannot reach the join; one reference against one text",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  journal_reference_subtoken_join: {
    module: "journal-reference-scan.ts", constant: "MAX_SUBTOKEN_JOIN", value: 4, unit: "count",
    site: "addRunJoins(keys, subTokens.map(journalReferenceKey), MAX_SUBTOKEN_JOIN)",
    decision: "journal reference scan: a document reference matches a run of at most 4 adjacent sub-tokens (split at - / . _) inside journal text",
    sides: ["positive"], groups: ["single"],
    scope: "a maximum count of joined sub-tokens (positive side only); probed inside one token, so no token join can produce the run; one reference against one text",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  // matching and reconciliation confidences (0–100 scores)
  receipt_possible_match_candidate: {
    module: "tools/receipt-inbox-matching.ts", constant: "POSSIBLE_MATCH_THRESHOLD", value: 70, unit: "confidence", bound: "min",
    site: "candidate.confidence >= POSSIBLE_MATCH_THRESHOLD",
    decision: "receipt inbox: a bank row is a candidate payment for a receipt's invoice only at a score of at least 70 (findBestTransactionMatch; auto-linking then needs 90)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); one bank row (ties among several are ambiguous after this filter)",
    harness: "scenario/threshold-probes-confidence.test.ts",
  },
  classification_possible_sale_match: {
    module: "receipts/classification-policy.ts", constant: "POSSIBLE_MATCH_THRESHOLD", value: 70, unit: "confidence", bound: "min",
    site: "if (confidence >= POSSIBLE_MATCH_THRESHOLD) {\n        return { ...identity(\"sale_invoice\"",
    decision: "bank-row classification: an incoming row scoring at least 70 against an open sale invoice is classified as that invoice's payment (findExistingInvoiceMatch), not left for other classification",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); the first open invoice reaching it wins, so one invoice is probed",
    harness: "scenario/threshold-probes-confidence.test.ts",
  },
  classification_possible_purchase_match: {
    module: "receipts/classification-policy.ts", constant: "POSSIBLE_MATCH_THRESHOLD", value: 70, unit: "confidence", bound: "min",
    site: "if (confidence >= POSSIBLE_MATCH_THRESHOLD) {\n        return { ...identity(\"purchase_invoice\"",
    decision: "bank-row classification: an outgoing row scoring at least 70 against an open purchase invoice is classified as that invoice's payment (findExistingInvoiceMatch)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); the first open invoice reaching it wins, so one invoice is probed",
    harness: "scenario/threshold-probes-confidence.test.ts",
  },
  receipt_exact_auto_link: {
    module: "tools/receipt-inbox-booking.ts", constant: "EXACT_MATCH_THRESHOLD", value: 90, unit: "confidence", bound: "min",
    site: "candidate.confidence >= EXACT_MATCH_THRESHOLD && !crossCurrencyMatch && bankLinkApproved",
    decision: "receipt inbox: a created purchase invoice is auto-linked (and confirmed against) its bank candidate only at a score of at least 90 (canAutoLink; the dry run reserves that row)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); one best candidate (a tie is ambiguous before this)",
    harness: "scenario/threshold-probes-confidence.test.ts",
  },
  receipt_exact_link_recheck: {
    module: "tools/receipt-inbox-booking.ts", constant: "EXACT_MATCH_THRESHOLD", value: 90, unit: "confidence", bound: "min",
    site: "score.candidate.confidence < EXACT_MATCH_THRESHOLD ||",
    decision: "receipt inbox: right before the auto-link, the freshly read bank row must still score at least 90 against the created invoice, else the invoice is held (match_score) and not linked",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); one approved bank row",
    harness: "scenario/threshold-probes-confidence.test.ts",
  },
  suggest_default_min_confidence: {
    module: "banking/reconciliation/executor.ts", constant: "SUGGEST_DEFAULT_MIN_CONFIDENCE", value: 50, unit: "confidence", bound: "min",
    site: "input.minConfidence ?? SUGGEST_DEFAULT_MIN_CONFIDENCE",
    decision: "reconcile suggest: without a min_confidence, an invoice is suggested for a bank row only at a score of at least 50 (runSuggestMatches)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); one invoice candidate per row (several are ranked after this filter)",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  exact_confirm_default_min_confidence: {
    module: "banking/reconciliation/executor.ts", constant: "EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE", definedIn: "banking/reconciliation/duplicate-policy.ts", value: 90, unit: "confidence", bound: "min",
    site: "input.minConfidence ?? EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE",
    decision: "reconcile exact confirm: without a min_confidence, a bank row is auto-confirmed against an invoice scoring at least 90 (prepareExactConfirm / loadExactMatchProjection)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum score: only scores at or above it are inside (the positive side); one invoice candidate (several are held as ambiguous after this filter)",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  exact_confirm_ref_rule: {
    module: "banking/reconciliation/duplicate-policy.ts", constant: "EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE", value: 90, unit: "confidence",
    site: "const refRuleApplies = threshold <= EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE",
    decision: "reconcile exact confirm: an exact amount plus the invoice's unique reference on a direction-proven row confirms below the score only while min_confidence is at most 90 (a higher one opts out of the rule)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on the caller's min_confidence (positive values only); one row with one referenced invoice",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  exact_confirm_document_rule: {
    module: "banking/reconciliation/duplicate-policy.ts", constant: "EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE", value: 90, unit: "confidence",
    site: "const documentRuleApplies = threshold <= EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE",
    decision: "reconcile exact confirm: an exact amount plus the invoice number named in the payment text confirms below the score only while min_confidence is at most 90",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on the caller's min_confidence (positive values only); one row naming one invoice",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  split_suggestion_confidence: {
    module: "banking/reconciliation/executor.ts", constant: "SPLIT_SUGGESTION_CONFIDENCE", value: 60, unit: "confidence",
    site: "SPLIT_SUGGESTION_CONFIDENCE >= threshold",
    decision: "reconcile suggest: a payment text naming several invoices of one client that add up to the payment is suggested as a split (scored 60) only while min_confidence is at most 60",
    sides: ["positive"], groups: ["multi"],
    scope: "a cap on the caller's min_confidence (positive values only); the split is itself a group of named invoices, probed with two",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  one_sided_plan_min_confidence: {
    module: "banking/reconciliation/executor.ts", constant: "ONE_SIDED_MIN_CONFIDENCE", definedIn: "banking/reconciliation/inter-account-matcher.ts", value: 50, unit: "confidence", bound: "min",
    site: "confidence < ONE_SIDED_MIN_CONFIDENCE || !targetDimension",
    decision: "inter-account reconciliation: a row whose counterparty is the company itself, with no mirror row, is planned as a one-sided transfer to the inferred own account only at an inferred confidence of at least 50 (runInterAccountMatching)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum confidence: only confidences at or above it are inside (the positive side); one row with one inferred target (several targets are held before this)",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  one_sided_execute_min_confidence: {
    module: "banking/reconciliation/executor.ts", constant: "ONE_SIDED_MIN_CONFIDENCE", definedIn: "banking/reconciliation/inter-account-matcher.ts", value: 50, unit: "confidence", bound: "min",
    site: "sourceInference.confidence >= ONE_SIDED_MIN_CONFIDENCE",
    decision: "inter-account execute: a planned one-sided transfer is confirmed only when the fresh re-inference still names the planned account at a confidence of at least 50 (executeInterAccount verification)",
    sides: ["positive"], groups: ["single"],
    scope: "a minimum confidence: only confidences at or above it are inside (the positive side); one planned row",
    harness: "scenario/threshold-probes-reconciliation.test.ts",
  },
  // receipt amounts
  receipt_explicit_trio_mismatch: {
    module: "receipts/amount-adjudication.ts", constant: "AMOUNT_TRIO_TOLERANCE", value: 0.02, unit: "eur", inputStep: 1,
    site: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) {\n    codes.push",
    decision: "receipt amounts: labelled net + VAT more than EUR 0.02 from the labelled gross is explicit_trio_mismatch (an amount conflict: the receipt is held)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_explicit_overridden: {
    module: "receipts/amount-adjudication.ts", constant: "AMOUNT_TRIO_TOLERANCE", value: 0.02, unit: "eur", inputStep: 1,
    site: "!readAmountsWithinCents(finalValue, explicitValue, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "receipt amounts: a labelled amount more than EUR 0.02 from the final (reconciled) value is explicit_<field>_overridden (an amount conflict)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_ocr_shift_final_trio: {
    module: "receipts/amount-adjudication.ts", constant: "AMOUNT_TRIO_TOLERANCE", value: 0.02, unit: "eur", inputStep: 1,
    site: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) return { explicit }",
    decision: "receipt amounts (OCR): a labelled amount read 10/100/1000 times too large is repaired only when the final net + VAT is within EUR 0.02 of the final gross",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_ocr_shift_confirming_amount: {
    module: "receipts/amount-adjudication.ts", constant: "AMOUNT_TRIO_TOLERANCE", value: 0.02, unit: "eur", inputStep: 1,
    site: "readAmountsWithinCents(explicit[field]!, final[field]!, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "receipt amounts (OCR): the decimal-shift repair needs the two other labelled amounts within EUR 0.02 of their final values",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_fallback_gross_labelled: {
    module: "receipts/amount-adjudication.ts", constant: "AMOUNT_TRIO_TOLERANCE", value: 0.02, unit: "eur", inputStep: 1,
    site: "readAmountsWithinCents(roundMoney(explicitAmounts.net + explicitAmounts.vat), fallbackCandidate.amount, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "receipt amounts (G3): an unlabelled fallback gross counts as evidenced only within EUR 0.02 of the labelled net + VAT, else gross_unlabelled (held)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_fallback_cap: {
    module: "receipts/amount-adjudication.ts", constant: "MAX_RECEIPT_FALLBACK_AMOUNT", value: 50_000, unit: "eur", inputStep: 1,
    site: "candidate.amount <= MAX_RECEIPT_FALLBACK_AMOUNT",
    decision: "receipt amounts: an unlabelled amount above EUR 50,000 is never taken as the fallback gross",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one candidate amount (positive values; credit amounts are not fallback candidates); one candidate, the pick among several is by score after this filter",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_vat_rate_share_cap: {
    module: "receipts/amount-adjudication.ts", constant: "MAX_PLAUSIBLE_VAT_RATE", value: 0.27, unit: "ratio",
    site: "vatCents > restCents * MAX_PLAUSIBLE_VAT_RATE + VAT_RATE_SHARE_SLACK_CENTS",
    decision: "receipt amounts: a VAT above 27 % (the highest EU standard rate) of the gross minus that VAT, plus 2 cents of rounding slack, belongs to no rate and is never used: the layout, text and merge paths drop it, a final one is vat_above_any_rate_share (vatAboveAnyRateShare; live smoke 2026-12-19, VAT 154.88 read on gross 220.45)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one VAT against its gross: only larger VATs are outside (the positive side); one receipt's figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_vat_rate_share_slack: {
    module: "receipts/amount-adjudication.ts", constant: "VAT_RATE_SHARE_SLACK_CENTS", value: 2, unit: "cents",
    site: "vatCents > restCents * MAX_PLAUSIBLE_VAT_RATE + VAT_RATE_SHARE_SLACK_CENTS",
    decision: "receipt amounts: the VAT-share cap (receipt_vat_rate_share_cap) lets a VAT up to 2 cents above 27 % of the gross minus VAT through, so tiny receipts and summed per-line VAT roundings at 24 % stay plausible",
    sides: ["positive"], groups: ["single"],
    scope: "a slack on one VAT against its gross: only larger VATs are outside (the positive side); one receipt's figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  mixed_vat_subtotal: {
    module: "tools/receipt-extraction.ts", constant: "AMOUNT_TRIO_TOLERANCE", definedIn: "receipts/amount-adjudication.ts", value: 0.02, unit: "eur", inputStep: 1,
    site: "readAmountsWithinCents(roundMoney(subtotal + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "mixed VAT rates (non-taxed + one rated line): the breakdown is proven only when its subtotals + VAT are within EUR 0.02 of the gross (detectMixedVatRates; a proven breakdown books two lines instead of holding)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  mixed_vat_net: {
    module: "tools/receipt-extraction.ts", constant: "AMOUNT_TRIO_TOLERANCE", definedIn: "receipts/amount-adjudication.ts", value: 0.02, unit: "eur", inputStep: 1,
    site: "readAmountsWithinCents(roundMoney(gross - vat), net, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "mixed VAT rates: proven only when gross − VAT is within EUR 0.02 of the net",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  mixed_vat_rated_vat: {
    module: "tools/receipt-extraction.ts", constant: "AMOUNT_TRIO_TOLERANCE", definedIn: "receipts/amount-adjudication.ts", value: 0.02, unit: "eur", inputStep: 1,
    site: "readAmountsWithinCents(roundMoney(onlyRated.net * onlyRated.rate / 100), vat, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "mixed VAT rates: proven only when the rated line's net × its rate is within EUR 0.02 of the VAT",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_trio_consistency: {
    module: "tools/receipt-extraction.ts", constant: "AMOUNT_TRIO_TOLERANCE", definedIn: "receipts/amount-adjudication.ts", value: 0.02, unit: "eur", inputStep: 1,
    site: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
    decision: "receipt amount plausibility: final net + VAT more than EUR 0.02 from the final gross is trio_mismatch (amountConsistencyIssues; the receipt is held)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  mixed_vat_explains_nets: {
    module: "tools/receipt-extraction.ts", constant: "AMOUNT_TRIO_TOLERANCE", definedIn: "receipts/amount-adjudication.ts", value: 0.02, unit: "eur", inputStep: 1,
    site: ".some(explained => readAmountsWithinCents(explained, candidate, Math.round(AMOUNT_TRIO_TOLERANCE * 100)))",
    decision: "mixed VAT rates: a proven breakdown clears the net conflict codes only when every labelled net is within EUR 0.02 of one of its subtotals or the net (extractReceiptFieldsFromText)",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one receipt's amounts: each comparison is one pair of figures, there is no candidate group",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_layout_over_max_cell: {
    module: "tools/receipt-extraction.ts", constant: "MAX_RECEIPT_FALLBACK_AMOUNT", definedIn: "receipts/amount-adjudication.ts", value: 50_000, unit: "eur", inputStep: 1,
    site: "if (amount > MAX_RECEIPT_FALLBACK_AMOUNT) {",
    decision: "receipt layout amounts: a cell above EUR 50,000 is never bound as an amount, only recorded as over-maximum evidence (labelled_amount_over_max holds the receipt)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one cell amount (positive values); one labelled cell",
    dominated: { move: "widen", reason: "an over-maximum cell on a label's own row is flagged by the label-row check too (receipt_layout_label_row_over_max), so a higher cap here alone flags nothing less" },
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_layout_label_row_over_max: {
    module: "tools/receipt-extraction.ts", constant: "MAX_RECEIPT_FALLBACK_AMOUNT", definedIn: "receipts/amount-adjudication.ts", value: 50_000, unit: "eur", inputStep: 1,
    site: "labelOwnRowMoneyValues(label).some(value => Math.abs(value) > MAX_RECEIPT_FALLBACK_AMOUNT)",
    decision: "receipt layout amounts: a label whose own row prints a money value above EUR 50,000 is labelled_amount_over_max (held)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one value of the label's row (its magnitude); one labelled row",
    dominated: { move: "widen", reason: "the cell check still records the over-maximum cell (receipt_layout_over_max_cell), and a label that would bind it is flagged, so a higher cap here alone flags nothing less" },
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_merge_text_gross_plausible: {
    module: "tools/receipt-extraction.ts", constant: "MAX_RECEIPT_FALLBACK_AMOUNT", definedIn: "receipts/amount-adjudication.ts", value: 50_000, unit: "eur", inputStep: 1,
    site: "Math.abs(textAmounts.total_gross) <= MAX_RECEIPT_FALLBACK_AMOUNT",
    decision: "receipt amounts: when the layout and text grosses disagree, the text gross is preferred only up to EUR 50,000 (mergeLayoutAmounts)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one text gross (its magnitude); one layout gross against one text gross",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  receipt_text_labelled_over_max: {
    module: "tools/receipt-extraction.ts", constant: "MAX_RECEIPT_FALLBACK_AMOUNT", definedIn: "receipts/amount-adjudication.ts", value: 50_000, unit: "eur", inputStep: 1,
    site: "Math.abs(amount) > MAX_RECEIPT_FALLBACK_AMOUNT",
    decision: "receipt text amounts: a total, VAT or net label whose amount is above EUR 50,000 is labelled_amount_over_max (held, never silently kept or dropped)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one labelled amount (its magnitude); one labelled line",
    harness: "scenario/threshold-probes-receipt-amounts.test.ts",
  },
  // ---- Astra EV3 S8 I2–I5 (2026-12-16): constants the inventory exempted or missed that decide bookings.
  // I2: the storage cap of a bank reference, read as "a reference this long may have been cut".
  ref_number_wire_cap: {
    module: "ref-number.ts", constant: "REF_NUMBER_MAX_LENGTH", value: 20, unit: "characters",
    site: "trimmed.length <= REF_NUMBER_MAX_LENGTH",
    decision: "write boundary: a bank reference up to 20 characters is stored whole, a longer one is cut to 20 with the full value woven into the description (canonicalRefNumber)",
    sides: ["positive"], groups: ["single"],
    scope: "a cap on one reference's length (positive lengths only); one reference, no candidate group",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  wise_instruction_reference_trust: {
    module: "banking/reconciliation/inter-account-matcher.ts", constant: "REF_NUMBER_MAX_LENGTH", definedIn: "ref-number.ts", value: 20, unit: "characters", inputStep: 1,
    site: "ref.length >= REF_NUMBER_MAX_LENGTH",
    decision: "inter-account reconciliation: a Wise top-up's stored reference shorter than 20 characters is its full reference, so its \"/<id>\" suffix is the LHV instruction id that breaks a same-amount tie (the executor confirms and deletes the named mirror); at 20 or more it may be cut and counts only through the full reference woven into the description (wiseReferenceInstructionIdOf)",
    sides: ["positive"], groups: ["single"],
    scope: "a length cap on one stored reference: the tie between candidates is decided after each candidate's id is read here (probed through the executor in tools/bank-reconciliation.test.ts)",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  camt_legacy_reference_cap: {
    module: "camt/day-reconciliation.ts", constant: "REF_NUMBER_MAX_LENGTH", definedIn: "ref-number.ts", value: 20, unit: "characters", inputStep: 1,
    site: "row.ref_number.length >= REF_NUMBER_MAX_LENGTH) return false;",
    decision: "cross-source day reconciliation: a CAMT row's reference without the r=p flag stands for an LHV entry's payment reference (with name and IBAN agreeing) only when shorter than 20 characters; at the storage cap it may be cut and proves nothing (legacyReferenceAgrees)",
    sides: ["positive"], groups: ["single"],
    scope: "a length cap on one stored reference; one entry against one booked row (several same-key rows are held before this check)",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  lhv_row_reference_cap: {
    module: "camt/day-reconciliation.ts", constant: "REF_NUMBER_MAX_LENGTH", definedIn: "ref-number.ts", value: 20, unit: "characters", inputStep: 1,
    site: "? row.ref_number.length >= REF_NUMBER_MAX_LENGTH",
    decision: "cross-source day reconciliation: an LHV-sourced row's reference without the r=p flag proves a CAMT entry's reference only when shorter than 20 characters; at the cap it may be a cut longer reference (mayProveOtherSource)",
    sides: ["positive"], groups: ["single"],
    scope: "a length cap on one stored reference; one entry against one booked row",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  state_treasury_cut_text: {
    module: "banking/reconciliation/state-treasury-match.ts", constant: "CUT_LENGTH", value: 147, unit: "characters", inputStep: 1,
    site: "(tx.description?.length ?? 0) >= CUT_LENGTH",
    decision: "exact matching: a state treasury payment whose stored description (marker included) is shorter than 147 characters is whole unless its marker tells otherwise, so the invoice number in it is complete; from 147 characters (up to 3 spaces are trimmed at a cut) the text may have been cut inside the number or have lost its end, and is held unless the marker or the shortened token shows that it is whole (readStateTreasuryPayment)",
    sides: ["positive"], groups: ["single"],
    scope: "a length cap on one stored description (positive lengths only); one payment against the one invoice its text names",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  lhv_reference_completeness_proof: {
    module: "camt/duplicate-identity.ts", constant: "REF_NUMBER_MAX_LENGTH", definedIn: "ref-number.ts", value: 20, unit: "characters",
    site: "ref.value?.length === REF_NUMBER_MAX_LENGTH",
    decision: "LHV import marker: an LHV reference of exactly 20 characters that was not cut gets the r=p proof that it is complete (renderCamtMarkerForm), so a later cross-source check may trust it at the cap",
    sides: ["positive"], groups: ["single"],
    scope: "one reference's length against one value; one entry",
    pointwise: "an equality with the cap: 20 characters carry the proof, 19 need none and 21 are cut; each move one character loses the proof at 20",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  // I3: EMTA registration freshness: a change of registration type at expiry changes VAT eligibility.
  emta_lookup_reuse: {
    module: "company-vat-status.ts", constant: "EMTA_LOOKUP_MAX_AGE_MS", value: 7 * 86_400_000, unit: "milliseconds", inputStep: 1,
    site: "startedAt - Date.parse(stored.looked_up_at) < EMTA_LOOKUP_MAX_AGE_MS",
    decision: "company VAT status: a stored EMTA registration younger than 7 days is reused without asking EMTA; at 7 days EMTA is asked again, so a registration that changed type (full → limited) decides VAT eligibility (companyVatStatusFromInfo, isCompanyVatRegistered)",
    sides: ["positive"], groups: ["single"],
    scope: "an age cap on one stored lookup (ages are positive); one VAT number's record, probed with a cold in-process cache (the in-process reuse is emta_success_reuse)",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  emta_lookup_stale: {
    module: "company-vat-status.ts", constant: "EMTA_LOOKUP_MAX_AGE_MS", value: 7 * 86_400_000, unit: "milliseconds", inputStep: 1,
    site: "now - Date.parse(winner.looked_up_at) >= EMTA_LOOKUP_MAX_AGE_MS",
    decision: "company VAT status: a stored EMTA registration 7 days old or older is reported stale (limited_vat status and the sale-invoice VAT notes say the answer is old and its re-check failed) (winningLookup)",
    sides: ["positive"], groups: ["single"],
    scope: "an age cap on one stored lookup (ages are positive); one VAT number's record",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  emta_success_reuse: {
    module: "emta-kmkr.ts", constant: "SUCCESS_REUSE_MS", value: 7 * 86_400_000, unit: "milliseconds", inputStep: 1,
    site: "cached.outcome.ok ? SUCCESS_REUSE_MS",
    decision: "EMTA KMKR lookup: an in-process answer younger than 7 days is reused without asking EMTA, so a warm cache keeps a registration type EMTA has since changed (lookupEmtaKmkrCached)",
    sides: ["positive"], groups: ["single"],
    scope: "an age cap on one cached answer (ages are positive); one VAT number",
    harness: "scenario/threshold-probes-references.test.ts",
  },
  // I4: the relative term of the automatic FX-line limit, returned by fxLineLimitCents to its callers.
  fx_line_relative_limit: {
    module: "banking/reconciliation/fx-settlement.ts", constant: "FX_LINE_RELATIVE_LIMIT", value: 0.03, unit: "ratio", step: 0.00001, inputStep: 0.01,
    site: "Math.round(toCents(invoiceBase) * FX_LINE_RELATIVE_LIMIT)",
    decision: "full FX settlement: above a EUR 33.34 base the automatic exchange-difference line is allowed up to 3 % of the invoice EUR base, more is held (fxLineLimitCents, read by planFxSettlement and by the confirm-time gain-row check in api/transactions.api.ts); moved by 0.00001 (0.1 basis point), one cent on a EUR 1,000 base",
    sides: ["negative", "positive"], groups: ["single"],
    scope: "one payment against one invoice: there is no candidate group; probed on a EUR 1,000 base, where 3 % (EUR 30.00) is above the EUR 1.00 floor",
    harness: "scenario/threshold-probes-money.test.ts",
  },
  // I5: the supplier history window feeding the registered count and share minimums.
  supplier_history_window: {
    module: "currency-equivalent-check.ts", constant: "SUPPLIER_HISTORY_WINDOW", value: 10, unit: "count",
    site: ".slice(0, SUPPLIER_HISTORY_WINDOW)",
    decision: "receipt currency-equivalent check: the supplier's 10 newest live invoices are the history the count and share minimums read (supplierCurrencySignal); one invoice more or less in the window moves the share across 80 % and with it the currency_equivalent_ambiguity review",
    sides: ["positive"], groups: ["single"],
    scope: "one supplier's history; the window selects which invoices count, so its probes are histories longer than the window",
    pointwise: "an evidence-selection window: 8 USD of the 10 newest is a signal, 8 of 11 (window 11) and 7 of 9 (window 9) are not, so both moves drop a signal; no edge pair straddles it",
    harness: "scenario/threshold-probes-matching.test.ts",
  },
  // EV3 I1 follow-on: the attachment-check limits that now hold a receipt (attachment_check_incomplete).
  receipt_attachment_check_budget: {
    module: "receipts/already-booked.ts", constant: "MAX_ATTACHMENT_CHECKS", value: 20, unit: "count",
    site: "remaining: MAX_ATTACHMENT_CHECKS",
    decision: "receipt batch already-attached check: at most 20 attachment downloads per run (newAttachmentCheckBudget); a receipt whose matching invoice would be the 21st check is held as attachment_check_incomplete (unexamined invoice listed), never reported already attached or created",
    sides: ["positive"], groups: ["single"],
    scope: "a run-wide count of checks: the probe is the number of checks the run needs up to and including the matching invoice; one receipt's outcome, one invoice carries its bytes",
    harness: "receipts/already-booked.boundary.test.ts",
  },
  owner_attachment_check_budget: {
    module: "receipts/owner-booking.ts", constant: "MAX_ATTACHMENT_CHECKS", definedIn: "receipts/already-booked.ts", value: 20, unit: "count", inputStep: 1,
    site: "++checked > MAX_ATTACHMENT_CHECKS",
    decision: "owner-expense receipt booking: the purchase-attachment review downloads at most 20 invoices (ownerPurchaseHold); an invoice carrying the receipt as the 20th check is owner_receipt_already_attached, as the 21st the review stops with owner_purchase_check_unavailable (nothing booked)",
    sides: ["positive"], groups: ["single"],
    scope: "a count of checks in one review: the probe is the position of the matching invoice in the check order; one receipt, one invoice carries its bytes",
    harness: "receipts/already-booked.boundary.test.ts",
  },
  history_evidence_journals: {
    module: "receipts/counterparty-booking-history.ts", constant: "EVIDENCE_JOURNALS", value: 5, unit: "count",
    site: ".slice(0, EVIDENCE_JOURNALS)",
    decision: "counterparty booking history: the suggestion cites the journals of the 5 newest rows of the streak (last_journal_ids), the evidence the owner reviews and the classification plan carries as history_journal_ids",
    sides: ["positive"], groups: ["single"],
    scope: "one counterparty's streak; the window selects which journals are cited, so its probes are streaks longer than the window",
    pointwise: "an evidence-selection window: of a 6-row streak the 5th newest journal is cited and the 6th is not; window 4 drops the 5th and window 6 cites the 6th, so both moves change the evidence; no edge pair straddles it",
    harness: "receipts/counterparty-booking-history.test.ts",
  },
  // Session 2026-12-20: the supplier history the e-invoice advisory / batch hold reads.
  einvoice_supplier_history_window: {
    module: "documents/einvoice-supplier.ts", constant: "EINVOICE_SUPPLIER_HISTORY_WINDOW", value: 5, unit: "count",
    site: ".slice(0, EINVOICE_SUPPLIER_HISTORY_WINDOW)",
    decision: "e-invoice supplier signal: an e-invoice (payment_type E-arve) among the supplier's 5 newest confirmed purchase invoices makes the single-document tools warn supplier_sends_einvoices and holds the receipt_batch row (einvoiceSupplierInvoiceIds)",
    sides: ["positive"], groups: ["single"],
    scope: "one supplier's history; the window selects which invoices count, so its probes are histories longer than the window",
    pointwise: "an evidence-selection window: of 6 confirmed invoices an e-invoice as the 5th newest counts and as the 6th does not; window 4 drops the 5th and window 6 counts the 6th, so both moves change the decision; no edge pair straddles it",
    harness: "documents/einvoice-supplier.test.ts",
  },
} as const satisfies Record<string, ConstantBoundary>;

export type ConstantBoundaryName = keyof typeof CONSTANT_BOUNDARIES;

// ------------------------------------------------------ threshold inventory
//
// Astra EV2 D: every named numeric constant of production src/ that reaches a
// decision (see scenario/threshold-inventory.test.ts for the detection rule)
// is a registered constant boundary (CONSTANT_BOUNDARIES, probed both ways at
// adjacent units and mutation-checked) or listed here with its category. A
// category other than `unprobed` is an exemption whose reason is stated in
// THRESHOLD_CATEGORIES; `unprobed` names a decision threshold no probe moves
// yet: an open gap, listed so it is reviewed, not an exemption.

export type ThresholdCategory = "size" | "budget" | "display" | "time" | "unit" | "ocr_followon" | "unprobed";

export const THRESHOLD_CATEGORIES: Record<ThresholdCategory, string> = {
  size: "a size or safety limit on input, output or work (bytes, characters, items, nesting, pages, OCR crops): exceeding it refuses or truncates the input with an error or note, it never chooses between two bookings",
  budget: "a read or retry budget: exhausting it fails closed (an error, a hold, or work reported as unread), it never books on its own",
  display: "a display cap or page size: it bounds how much of an answer is listed (with a truncation flag or a cursor), not what is decided",
  time: "a cache age, timeout, retry delay or lock wait in seconds or milliseconds that determines when to re-read or give up",
  unit: "a unit conversion constant (milliseconds per day, bytes per pixel, render DPI, the OS pipe buffer): not a policy value",
  ocr_followon: "NOT AN EXEMPTION: a reading/OCR geometry or OCR-confidence threshold (line gaps, column windows, smudge and skew limits, OCR confidence floors); probing it needs rendered image or OCR-geometry fixtures, tracked as follow-on F-OCR-THRESHOLD-PROBES",
  unprobed: "OPEN GAP: a decision threshold (amount or ratio tolerance, confidence, count, geometry) that no probe moves yet; registering it in CONSTANT_BOUNDARIES with probes is owner-handoff work",
};

/** Every detected threshold that is not a registered constant boundary, by constant name. */
export const THRESHOLD_INVENTORY: Record<string, ThresholdCategory> = {
  // size (58)
  MAX_INCOME_ROWS: "size",
  MAX_DOCUMENT_ENTRY_BYTES: "size", BODY_SNIFF_MAX_CHARS: "size", RATE_LIMIT_LOG_MAX_BYTES: "size",
  ARIREGISTER_MAX_BYTES: "size", FAILURE_DETAIL_TEXT_MAX: "size", BINARY_RESPONSE_MAX_BYTES: "size", CACHE_MAX_ENTRIES: "size", CSV_MAX_SIZE_DEFAULT: "size",
  ECB_CACHE_MAX_ENTRIES: "size", ECB_MAX_BODY_BYTES: "size", EMTA_MAX_BODY_BYTES: "size", JOURNAL_TITLE_MAX_LENGTH: "size",
  LHV_PROVISIONAL_ROW_IDS_MAX: "size", LIST_PAGE_SIZE: "size", LOST_VALUE_MAX_CROPS: "size", LOST_VALUE_MAX_PAGES: "size", LOST_VALUE_OCR_QUEUE_MAX: "size",
  MAX_CANONICAL_PATH_CHARS: "size", MAX_COMMANDS: "size", MAX_COMPANY_DATA_BYTES: "size", MAX_INLINE_DOCUMENT_BYTES: "size",
  MAX_INVOICE_DOCUMENT_SIZE: "size", MAX_JSON_INPUT_SIZE: "size", MAX_KNOWN_OBJECTS_PER_COMMAND: "size", MAX_KNOWN_OBJECTS_TOTAL: "size",
  MAX_MAPPING_BYTES: "size", MAX_PAGES: "size", MAX_PLAN_ARRAY_ITEMS: "size", MAX_PLAN_CANONICAL_BYTES: "size", MAX_PLAN_DEPTH: "size",
  MAX_PLAN_NODES: "size", MAX_PLAN_OBJECT_KEYS: "size", MAX_PLAN_STRING_CHARS: "size", MAX_RAW_INPUT_BYTES: "size", MAX_READINGS: "size",
  MAX_RECEIPT_BATCH_TOTAL_SIZE: "size", MAX_RECEIPT_SIZE: "size", MAX_RENDER_BYTES: "size", MAX_RULE_FILE_BYTES: "size", MAX_SOURCE_BYTES: "size",
  MAX_STRIP_PASSES: "size", MAX_UNAMBIGUOUS_MONEY_CENTS: "size", MAX_UNTRUSTED_TEXT_CHARS: "size", MAX_UPLOAD_FILE_NAME_BYTES: "size",
  MIN_AUTO_BOOKING_RULE_MATCH_LENGTH: "size", OBJ_STM_MAX_COUNT: "size", OBJ_STM_TOTAL_MAX_BYTES: "size", PACKET_MAX_LINES: "size",
  PACKET_MAX_TEXT_BYTES: "size", PNG_CROP_MAX_INPUT_PIXELS: "size", PNG_CROP_MAX_OUTPUT_BYTES: "size", PROOF_MAX_BYTES: "size",
  READING_MAX_BYTES: "size", SALE_ITEM_TITLE_MAX_LENGTH: "size", STREAM_KEYWORD_MAX_COUNT: "size",
  TRANSACTION_DESCRIPTION_MAX_LENGTH: "size", WISE_BANK_ACCOUNT_NAME_MAX_LENGTH: "size",
  // budget (11)
  CASH_FLOW_ACCOUNT_REVIEW_JOURNAL_LIMIT: "budget", LIST_BASE_MIN_PAGES: "budget", MAX_ATTACHMENT_READS: "budget",
  MAX_MONTH_CANDIDATES: "budget", MAX_LOTS: "budget", QUESTIONS_SHOWN: "budget", MONTH_PAGE: "budget", MAX_RETRIES: "budget", MAX_STORE_HANDLE_ATTEMPTS: "budget",
  MAX_PAYMENT_LINK_READS: "budget", PAYROLL_LINK_READ_LIMIT: "budget",
  // display (17)
  PAGE: "display", INCOME_PAGE: "display", MAX_JOURNAL_HINTS: "display",
  MAX_CANDIDATE_INVOICES: "display",
  COMPACT_ITEM_CAP: "display", EARLIER_UNCONFIRMED_ID_CAP: "display", EXECUTION_PLAN_PAGE_SIZE: "display", GUIDED_PLAN_PAGE_SIZE: "display",
  MAX_DETAILED_DIFFS: "display", MAX_EXPOSED_ISSUES: "display", MAX_GUIDED_PLAN_PAGE_SIZE: "display", MAX_ROWS_PER_DIFF: "display",
  LISTED: "display", MAX_IMPORTED_TEXT_CHARS: "display", MAX_LISTED_DIMENSIONS: "display",
  PROMPT_SURFACE_LIMIT: "display", STANDALONE_LIST_CAP: "display", ZERO_WRITE_HELD_LIST_CHARS: "display",
  // time (15)
  INITIAL_RETRY_DELAY_MS: "time", MAX_RATE_LIMIT_DELAY_MS: "time", MAX_RATE_LIMIT_TOTAL_DELAY_MS: "time",
  AUDIT_LABEL_FAILURE_RETRY_MS: "time", AUDIT_LOCK_SLOW_WAIT_MS: "time", BUNDLE_LOCK_MAX_WAIT_MS: "time", COMPANY_IDENTITY_RETRY_MS: "time",
  FAILURE_RETRY_MS: "time", LIST_BASE_MAX_AGE_MS: "time", LONG_RUNNING_SNAPSHOT_MS: "time", PROGRESS_THROTTLE_MS: "time",
  REFERENCE_TTL_SECONDS: "time", STORE_TTL_SECONDS: "time",
  SENT_HISTORY_MS: "time", SLOWDOWN_STEP_MS: "time",
  // unit (6); CENT_SNAP_NOISE is float representation error of a cent value (1e-13 relative), no money bound;
  // FLOAT_NOISE_MIN_DIGITS is DBL_DIG + 1 (a double keeps every decimal of up to 15 significant digits), pinned both
  // ways by src/ev4-exact-observations.test.ts (a 15-digit spelling is literal, a 16-digit one is noise)
  BYTES_PER_PIXEL: "unit", CENT_SNAP_NOISE: "unit", FLOAT_NOISE_MIN_DIGITS: "unit", LINUX_PIPE_BUF_BYTES: "unit", LOST_VALUE_RENDER_DPI: "unit", MS_PER_DAY: "unit",
  // ocr_followon (15): F-OCR-THRESHOLD-PROBES
  BUYER_BLOCK_LINE_GAP_FACTOR: "ocr_followon", COLUMN_PROXIMITY_THRESHOLD: "ocr_followon",
  HIGH_IMAGE_COVERAGE_FOR_PARTIAL_OCR: "ocr_followon", IDENTITY_BLOCK_LABEL_PITCH_FACTOR: "ocr_followon",
  LEADER_BAND_MAX_SCALE_SKEW: "ocr_followon", LEADER_SMUDGE_MAX: "ocr_followon", LEADER_SMUDGE_MAX_CONFIDENCE: "ocr_followon",
  LOST_VALUE_MAX_AXIS_RATIO_SKEW: "ocr_followon", LOW_FIELD_OCR_CONFIDENCE_THRESHOLD: "ocr_followon",
  LOW_INVOICE_NUMBER_OCR_CONFIDENCE_THRESHOLD: "ocr_followon", LOW_OCR_CONFIDENCE_THRESHOLD: "ocr_followon",
  SAME_ROW_Y_TOLERANCE: "ocr_followon", SUPPLIER_NAME_COLUMN_X_WINDOW: "ocr_followon", SUPPLIER_NAME_REGION_Y_ABOVE_WINDOW: "ocr_followon",
  SUPPLIER_NAME_REGION_Y_WINDOW: "ocr_followon",
};


export interface ConstantProbe<M> {
  readonly id: string;
  /** Signed input offset (input − reference) in the boundary's unit: ±value is inside, ±(value + one unit) outside. */
  readonly offset: number;
  readonly group: "single" | "multi";
  /** The decision, made by `module` (the real one, or a rewritten copy). */
  run(module: M): unknown;
  /** The decision as stated, at the real value. */
  readonly expected: unknown;
  /**
   * `ratio` boundaries only: the side of the bound the input lies on, and the
   * input in cents. A relative bound falls between two cents of the input, so
   * its pair is an inside and an outside probe one cent apart. Any other
   * boundary may pair its probes the same way with `edge` and `input` (the
   * input value, `inputStep` apart): needed when the value is not itself an
   * input (EUR 0.005), for minimum bounds, or for strict comparisons.
   */
  readonly edge?: "inside" | "outside";
  readonly cents?: number;
  readonly input?: number;
}

const SRC_ROOT = new URL("../", import.meta.url);

/** The module source with its site rewritten, and its relative imports pointed at the real modules. */
export function rewrittenModuleSource(boundary: ConstantBoundary, move: "widen" | "narrow"): string {
  return replacedModuleSource(boundary.module, boundary.site, movedSite(boundary, move));
}

/** `module`'s source with `site` (which must occur exactly once) replaced, relative imports pointed at the real modules. */
function replacedModuleSource(module: string, site: string, replacement: string): string {
  const source = readFileSync(new URL(module, SRC_ROOT), "utf8");
  if (source.split(site).length !== 2) throw new Error(`${module}: the site "${site}" must occur exactly once`);
  const directory = new URL(".", new URL(module, SRC_ROOT));
  return source.replace(site, () => replacement)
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

/**
 * A fresh copy of `module` (under src/) with `site` replaced: the mutation check of a fix, e.g. the
 * comparison put back the way it was before, so a test can show its cases tell the two apart.
 */
export async function loadMutant<M>(module: string, site: string, replacement: string): Promise<M> {
  const file = join(mkdtempSync(join(tmpdir(), "boundary-mutant-")), `revert-${module.replace(/\W+/g, "-")}.ts`);
  writeFileSync(file, replacedModuleSource(module, site, replacement));
  return await import(pathToFileURL(file).href) as M;
}

/** Edge-paired probes: `[input, side (−1 below / +1 above the reference), edge, stated decision]`. */
export function edgeProbes<M>(label: string, rows: ReadonlyArray<readonly [number, -1 | 1, "inside" | "outside", unknown]>,
  run: (module: M, input: number) => unknown, group: "single" | "multi" = "single"): Array<ConstantProbe<M>> {
  return rows.map(([input, side, edge, expected]) => ({ id: `${label} ${input} (${edge})`, offset: side, group, edge, input, expected, run: (module: M) => run(module, input) }));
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
  const step = boundaryStep(boundary);
  const inputStep = boundary.inputStep ?? (boundary.unit === "ratio" ? 1 : step);
  const inputOf = (probe: ConstantProbe<M>) => probe.input ?? probe.cents;
  const real = await loadModule<M>(boundary);
  for (const probe of probes) {
    if (!same(await probe.run(real), probe.expected)) throw new Error(`${name} ${probe.id}: decides ${JSON.stringify(await probe.run(real))}, stated ${JSON.stringify(probe.expected)}`);
  }
  const copies = { widen: await loadModule<M>(boundary, "widen"), narrow: await loadModule<M>(boundary, "narrow") };
  if (boundary.pointwise !== undefined) {
    const changed: Partial<Record<"widen" | "narrow", string>> = {};
    for (const move of ["widen", "narrow"] as const) {
      for (const probe of probes) {
        let moved: unknown;
        try {
          moved = await probe.run(copies[move]);
        } catch (error) {
          throw new Error(`${name} ${move} ${probe.id}: the rewritten site threw: ${String(error)}`, { cause: error });
        }
        if (same(moved, probe.expected)) continue;
        if (!sameKind(moved, probe.expected)) throw new Error(`${name} ${move} ${probe.id}: answered a ${decisionKind(moved)}, not a ${decisionKind(probe.expected)} decision`);
        changed[move] = probe.id;
        break;
      }
      if (changed[move] === undefined) throw new Error(`${name}: the site moved one unit (${move}) changes no probe's decision`);
    }
    return { name, pairs: [{ side: "pointwise", group: "single", inside: changed.narrow!, outside: changed.widen! }] };
  }
  const pairs: Array<{ side: string; group: string; inside: string; outside: string }> = [];
  for (const side of boundary.sides) {
    for (const group of boundary.groups) {
      const sign = side === "negative" ? -1 : 1;
      const at = (offset: number) => probes.filter(probe => probe.group === group && round(probe.offset) === round(sign * offset));
      const edge = (kind: "inside" | "outside") => probes.filter(probe => probe.group === group && probe.edge === kind && Math.sign(probe.offset) === sign && inputOf(probe) !== undefined);
      const edged = boundary.unit === "ratio" || probes.some(probe => probe.edge !== undefined);
      const candidates = edged
        ? edge("inside").flatMap(inside => edge("outside").filter(outside => Math.abs(Math.abs(inputOf(outside)! - inputOf(inside)!) - inputStep) < inputStep * 1e-6).map(outside => ({ inside, outside })))
        : at(boundary.value).flatMap(inside => at(boundary.value + step).map(outside => ({ inside, outside })));
      const pair = candidates.find(({ inside, outside }) => !same(inside.expected, outside.expected));
      if (pair === undefined) {
        throw new Error(edged
          ? `${name}: no ${group} inside/outside probe pair one input step (${inputStep}) apart on the ${side} side that decide differently`
          : `${name}: no ${group} probe pair at ${sign * boundary.value} and ${sign * (boundary.value + step)} that decide differently`);
      }
      for (const [move, probe] of [["widen", pair.outside], ["narrow", pair.inside]] as const) {
        let moved: unknown;
        try {
          moved = await probe.run(copies[move]);
        } catch (error) {
          throw new Error(`${name} ${move} ${probe.id}: the rewritten site threw: ${String(error)}`, { cause: error });
        }
        if (boundary.dominated?.move === move) {
          if (!same(moved, probe.expected)) throw new Error(`${name}: the site moved one unit (${move}) changes ${probe.id}, so the move is not dominated`);
          continue;
        }
        if (same(moved, probe.expected)) throw new Error(`${name}: the site moved one unit (${move}) does not change ${probe.id}`);
        if (!sameKind(moved, probe.expected)) throw new Error(`${name} ${move} ${probe.id}: answered a ${decisionKind(moved)}, not a ${decisionKind(probe.expected)} decision`);
      }
      pairs.push({ side, group, inside: pair.inside.id, outside: pair.outside.id });
    }
  }
  return { name, pairs };
}
