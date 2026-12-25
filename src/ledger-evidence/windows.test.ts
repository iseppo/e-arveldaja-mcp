import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as windows from "./windows.js";
import { EVIDENCE_POLICIES } from "./windows.js";
import { WIDE_PAIR_MAX_BUSINESS_DAYS as dateUtilsWidePair } from "../date-utils.js";
import { DUPLICATE_AMOUNT_TOLERANCE as guardAmountTolerance, DUPLICATE_SCAN_WINDOW_DAYS as guardScanDays } from "../bank-posting-duplicate-guard.js";
import { CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS as daySettlementDays } from "../camt/day-reconciliation.js";
import { PURCHASE_PREPAYMENT_DAYS as fxPrepaymentDays } from "../banking/reconciliation/fx-settlement.js";
import { MAX_INTER_ACCOUNT_DATE_GAP_DAYS as reconcileCap } from "../banking/reconciliation/executor.js";

describe("evidence window table", () => {
  // Values as they were at each site before the table (master 17d77f0f). A
  // change here is a behaviour change: run the gap sweep and the replay first.
  it("pins every window value and unit", () => {
    const pinned = Object.fromEntries(Object.entries(EVIDENCE_POLICIES).map(([name, policy]) => [name, `${policy.value} ${policy.unit}`]));
    expect(pinned).toEqual({
      transfer_leg_business_days: "2 business_days",
      transfer_leg_calendar_bound: "7 calendar_days",
      reconcile_default_max_date_gap: "1 calendar_days",
      reconcile_max_date_gap_cap: "31 calendar_days",
      reconcile_wide_leg_exact_date: "0 calendar_days",
      confirm_transaction_lane_b_gap: "1 calendar_days",
      wise_lane_b_gap: "1 calendar_days",
      camt_lane_b: "1 calendar_days",
      camt_own_transfer_settlement: "3 calendar_days",
      transfer_leg_ack_filter_neighbour: "14 calendar_days",
      bank_posting_duplicate_scan: "7 calendar_days",
      bank_posting_amount_tolerance: "0.01 eur",
      camt_identity_marker: "3 calendar_days",
      camt_posting_scan: "1 calendar_days",
      cross_source_settlement: "7 calendar_days",
      unconfirmed_duplicate: "1 calendar_days",
      wise_same_movement: "1 calendar_days",
      wise_side_journal: "1 calendar_days",
      wise_manual_lookalike: "2 calendar_days",
      wise_invoice_payment: "5 calendar_days",
      purchase_prepayment: "5 calendar_days",
      purchase_invoice_same_amount: "7 calendar_days",
      purchase_invoice_same_amount_gross: "0.02 eur",
      reading_indeterminate_marker: "7 calendar_days",
      reading_indeterminate_marker_gross: "0.02 eur",
      receipt_same_gross: "7 calendar_days",
      receipt_attachment_priority: "7 calendar_days",
      lightyear_legacy_distribution: "1 calendar_days",
      lightyear_cross_source_trade: "1 calendar_days",
      lightyear_cross_source_income_month: "1 calendar_days",
    });
  });

  it("states one question per window", () => {
    for (const [name, policy] of Object.entries(EVIDENCE_POLICIES)) {
      expect(policy.question.trim().length, name).toBeGreaterThan(20);
      expect(policy.question, name).not.toContain("\n");
    }
  });

  it("binds each named export to its own table row", () => {
    const bindings: Record<string, keyof typeof EVIDENCE_POLICIES> = {
      WIDE_PAIR_MAX_BUSINESS_DAYS: "transfer_leg_business_days",
      TRANSFER_LEG_WINDOW_CALENDAR_DAYS: "transfer_leg_calendar_bound",
      RECONCILE_DEFAULT_MAX_DATE_GAP_DAYS: "reconcile_default_max_date_gap",
      MAX_INTER_ACCOUNT_DATE_GAP_DAYS: "reconcile_max_date_gap_cap",
      RECONCILE_WIDE_LEG_EXACT_DATE_GAP_DAYS: "reconcile_wide_leg_exact_date",
      CONFIRM_TRANSACTION_LANE_B_GAP_DAYS: "confirm_transaction_lane_b_gap",
      WISE_LANE_B_GAP_DAYS: "wise_lane_b_gap",
      CAMT_LANE_B_WINDOW_DAYS: "camt_lane_b",
      CAMT_SETTLEMENT_WINDOW_DAYS: "camt_own_transfer_settlement",
      TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS: "transfer_leg_ack_filter_neighbour",
      DUPLICATE_SCAN_WINDOW_DAYS: "bank_posting_duplicate_scan",
      DUPLICATE_AMOUNT_TOLERANCE: "bank_posting_amount_tolerance",
      CAMT_IDENTITY_WINDOW_DAYS: "camt_identity_marker",
      CAMT_POSTING_SCAN_WINDOW_DAYS: "camt_posting_scan",
      CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS: "cross_source_settlement",
      UNCONFIRMED_DUPLICATE_WINDOW_DAYS: "unconfirmed_duplicate",
      WISE_SAME_MOVEMENT_WINDOW_DAYS: "wise_same_movement",
      WISE_SIDE_JOURNAL_WINDOW_DAYS: "wise_side_journal",
      WISE_MANUAL_LOOKALIKE_WINDOW_DAYS: "wise_manual_lookalike",
      WISE_INVOICE_PAYMENT_WINDOW_DAYS: "wise_invoice_payment",
      PURCHASE_PREPAYMENT_DAYS: "purchase_prepayment",
      PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS: "purchase_invoice_same_amount",
      PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE: "purchase_invoice_same_amount_gross",
      READING_MARKER_WINDOW_DAYS: "reading_indeterminate_marker",
      READING_MARKER_GROSS_TOLERANCE: "reading_indeterminate_marker_gross",
      RECEIPT_SAME_GROSS_WINDOW_DAYS: "receipt_same_gross",
      RECEIPT_ATTACHMENT_PRIORITY_WINDOW_DAYS: "receipt_attachment_priority",
      LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS: "lightyear_legacy_distribution",
      LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS: "lightyear_cross_source_trade",
      LIGHTYEAR_INCOME_MONTH_PAD_DAYS: "lightyear_cross_source_income_month",
    };
    const exported = Object.keys(windows).filter(name => name !== "EVIDENCE_POLICIES").sort();
    expect(exported).toEqual(Object.keys(bindings).sort());
    expect(new Set(Object.values(bindings)).size).toBe(Object.keys(EVIDENCE_POLICIES).length);
    for (const [name, key] of Object.entries(bindings)) {
      expect((windows as unknown as Record<string, number>)[name], name).toBe(EVIDENCE_POLICIES[key].value);
    }
  });

  it("the old exporting modules re-export the table values", () => {
    expect(dateUtilsWidePair).toBe(EVIDENCE_POLICIES.transfer_leg_business_days.value);
    expect(guardScanDays).toBe(EVIDENCE_POLICIES.bank_posting_duplicate_scan.value);
    expect(guardAmountTolerance).toBe(EVIDENCE_POLICIES.bank_posting_amount_tolerance.value);
    expect(daySettlementDays).toBe(EVIDENCE_POLICIES.cross_source_settlement.value);
    expect(fxPrepaymentDays).toBe(EVIDENCE_POLICIES.purchase_prepayment.value);
    expect(reconcileCap).toBe(EVIDENCE_POLICIES.reconcile_max_date_gap_cap.value);
  });
});

// Groundwork for ratchet R (PLAN §4, R2): no new bare day-window literal in the
// modules that answer "already booked?" / "the other leg?". Take the window
// from windows.ts instead. A line that is not such a window goes into ALLOWED
// with a reason.
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCANNED_DIRS = ["camt", "wise", "banking", "lhv", "lightyear", "receipts", "documents", "ledger-evidence"];
const SCANNED_FILES = [
  "booking-guard.ts", "bank-posting-duplicate-guard.ts", "journal-reference-scan.ts", "date-utils.ts",
  "tools/analyze-unconfirmed.ts", "tools/crud/transactions.ts", "tools/crud/journals.ts",
  "tools/bank-reconciliation.ts", "tools/wise-import.ts", "tools/camt-import.ts",
];
const WINDOW_LITERAL_PATTERNS: RegExp[] = [
  // const NAME_WINDOW_DAYS = 7 (and the other R2 names)
  /\bconst\s+[A-Z0-9_]*(?:_WINDOW_DAYS|_GAP_DAYS|_DATE_GAP\w*|_PREPAYMENT_DAYS|_BUSINESS_DAYS|_CALENDAR_DAYS)\s*=\s*\d/,
  // { maxGapDays: 1 } / maxDateGap ?? 1 (a `?? 0` default means "no extra days", not a window)
  /\b(?:maxGapDays|windowDays|window_days|maxDateGap|max_date_gap)\s*(?::\s*\d|\?\?\s*[1-9])/,
  // 2 * 86_400_000
  /\b\d+(?:\.\d+)?\s*\*\s*(?:86_?400_?000|MS_PER_DAY|DAY_MS)\b|\b(?:86_?400_?000|MS_PER_DAY|DAY_MS)\s*\*\s*\d/,
  // gap <= 86400000 (one day in ms)
  /[<>]=?\s*86_?400_?000\b/,
  // [-1, 0, 1] / [-1, 0, +1] day offsets
  /\[\s*-1\s*,\s*0\s*,\s*\+?1\s*\]/,
  // for (let offset = -1; offset <= 1; ...) — a symmetric offset loop with a literal bound
  /\bfor\s*\(\s*let\s+\w+\s*=\s*-\s*\d+\s*;\s*\w+\s*<=?\s*[1-9]\d*\s*;/,
  // withinDateWindow(a, b, 7) — a literal window passed to a window helper
  /\b(?:withinDateWindow|withinDays|possibleFeePair|candidateDates|shiftDate|interAccountDateWindows)\([^;]*,\s*-?[1-9]\d*\s*[,)]/,
  // shiftDay(date, -1) — a literal day shift (its own arguments only: `.slice(0, 7)` after it is not a shift)
  /\bshiftDay\([^;(),]*,\s*-?[1-9]\d*\s*\)/,
  // days <= 7, dayDiff > 5, gap > 2
  /\b\w*(?:[dD]ays?|[gG]ap|dayDiff)\w*\)?\s*[<>]=?\s*[1-9]\d*\b/,
  // Math.abs(day(a) - b) <= 1
  /Math\.abs\([^;]*(?:day|Day|date|Date)[^;]*\)\s*[<>]=?\s*[1-9]\d*\b/,
];
/** file → the exact (trimmed) matching lines allowed there, each with its reason. */
const ALLOWED: Record<string, string[]> = {
  // Month arithmetic: 32 days from the 1st always lands in the next month; the pad is LIGHTYEAR_INCOME_MONTH_PAD_DAYS.
  "lightyear/cross-source.ts": [
    // The day after the last booked one, named in a refusal text; not a matching window.
    'isMcpReference(first.reference) ? "Lightyear MCP activity" : "the Account Statement CSV"} with a period that starts on ${shiftDay(last, 1)}.`',
    "const nextMonth = shiftDay(`${month}-01`, 32).slice(0, 7) + \"-01\"; // 32: past any month end, not a window",
  ],
  // Wise activity visibility vs booking date (±1 day): an input-consistency check, not a duplicate window.
  "wise/activity.ts": ["Math.abs(Date.parse(day) - Date.parse(visible.slice(0, 10))) <= 86_400_000;"],
  // ±1 integer-euro amount buckets of the invoice index (close_amount lookup), not days.
  "banking/reconciliation/invoice-index.ts": [
    "for (let offset = -1; offset <= 1; offset++) {",
    "for (let offset = -1; offset <= 1; offset++) {",
  ],
};

function sourceFiles(): string[] {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
  return [...SCANNED_DIRS.flatMap(dir => walk(join(SRC, dir))), ...SCANNED_FILES.map(file => join(SRC, file))]
    .filter(path => path.endsWith(".ts") && !path.endsWith(".test.ts") && relative(SRC, path).split("\\").join("/") !== "ledger-evidence/windows.ts");
}

function windowLiteralLines(source: string): string[] {
  return source.split("\n").filter(line => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && WINDOW_LITERAL_PATTERNS.some(pattern => pattern.test(line)));
}

describe("window literal ratchet", () => {
  it("finds no bare day-window literal outside windows.ts beyond the allowed lines", () => {
    const found: Record<string, string[]> = {};
    for (const path of sourceFiles()) {
      const hits = windowLiteralLines(readFileSync(path, "utf8")).map(line => line.trim());
      if (hits.length > 0) found[relative(SRC, path).split("\\").join("/")] = hits;
    }
    expect(found).toEqual(ALLOWED);
  });

  it("catches the literal shapes the table replaced", () => {
    for (const line of [
      "const LANE_B_WINDOW_DAYS = 1;",
      "export const DUPLICATE_SCAN_WINDOW_DAYS = 7;",
      "  maxGapDays: 1,",
      "const value = maxDateGap ?? 1;",
      "Math.abs(gap) <= 2 * 86_400_000) &&",
      "return !Number.isFinite(gap) || gap <= 86400000;",
      "...[-1, 0, 1].flatMap(offset => x)",
      "if (!Number.isFinite(dayDiff) || dayDiff > 5) continue;",
      "return days === undefined || Math.abs(days) <= 7;",
      "Math.abs(dayOf(j.effective_date) - dayOf(date)) <= 1);",
      "...[-1, 0, +1].map(offset => x)",
      "for (let offset = -1; offset <= 1; offset++) {",
      "if (withinDateWindow(date, candidateDate, 7)) return true;",
      "const pair = possibleFeePair(tx, other, 2, reciprocalIbans);",
    ]) expect(windowLiteralLines(line), line).toHaveLength(1);
    expect(windowLiteralLines("for (let offset = -CAMT_LANE_B_WINDOW_DAYS; offset <= CAMT_LANE_B_WINDOW_DAYS; offset++) {")).toEqual([]);
    expect(windowLiteralLines("withinDateWindow(date, candidateDate, PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS)")).toEqual([]);
    expect(windowLiteralLines("const gap = Math.abs(a - b); // <= 7 days")).toEqual([]);
    expect(windowLiteralLines("const from = shiftDay(`${month}-01`, -1);")).toHaveLength(1);
    expect(windowLiteralLines("const n = shiftDay(d, 1).slice(0, 7);")).toHaveLength(1);
    expect(windowLiteralLines("const n = shiftDay(d, LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS).slice(0, 7);")).toEqual([]);
  });
});
