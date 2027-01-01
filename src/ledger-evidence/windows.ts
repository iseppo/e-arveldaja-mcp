// The one table of duplicate- and transfer-related date and amount windows
// (refactor milestone 1, step D1; .omc/research/root-cause-2026-12-15/PLAN.md
// §1.1). Every "is this already booked?" / "is this the other leg?" check takes
// its window from here, so the windows can be seen and tested as a set.
//
// The values are the ones each site used before the table existed; moving a
// window here changes no behaviour. `windows.test.ts` pins every value, and a
// ratchet in the same test refuses new bare day-window literals in the
// matching modules. Changing a value is a behaviour change: run the scenario
// gap sweep (src/scenario/window-gap-sweep.test.ts) and the bank replay first.
//
// This module imports nothing (date-utils imports it).
//
// Scope rule: a row belongs here when it is a tolerance that decides whether
// two records are the same cash movement, the same document or the other leg
// of one transfer — a date distance, or an amount tolerance wider than
// equality to the cent, expressed as one number. Deliberately not here:
// - equality to the cent (`< 0.005`, e.g. Lightyear `amountTolerance: 0.005`,
//   receipt gross checks): an equality test, not a window;
// - `FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT` (62 days): decides whether an FX line
//   may be added to a settlement, not whether something is already booked;
// - the fee amount tolerances max(1 EUR, 2 %) in `possibleFeePair` and
//   max(5 EUR, 5 %) in `transferFeeLimitCents`: two-part relative tolerances,
//   kept in inter-account-matcher.ts (their date bounds come from this table);
// - ECB rate lookback/lookahead and the Wise activity visibility-vs-booking
//   date check: input validity, not identity.

export type EvidenceWindowUnit = "calendar_days" | "business_days" | "eur" | "basis_points";

export interface EvidencePolicy {
  readonly value: number;
  readonly unit: EvidenceWindowUnit;
  /** One line: the question this window answers. */
  readonly question: string;
}

export const EVIDENCE_POLICIES = {
  // --- Own-account transfers (BookingGuard Lane B, reconcile, CAMT/LHV, Wise) ---
  transfer_leg_business_days: {
    value: 2, unit: "business_days",
    question: "Up to how many business days apart can the two legs of one own transfer be and still be paired or held as one transfer (Fri → Mon)?",
  },
  transfer_leg_calendar_bound: {
    value: 7, unit: "calendar_days",
    question: "Calendar cap on the BookingGuard Lane B transfer-leg window (the business-day rule binds first).",
  },
  reconcile_default_max_date_gap: {
    value: 1, unit: "calendar_days",
    question: "Without max_date_gap, how far apart may reconcile pair two legs or find an existing journal for a leg?",
  },
  reconcile_max_date_gap_cap: {
    value: 31, unit: "calendar_days",
    question: "Largest max_date_gap the reconcile tools accept.",
  },
  reconcile_wide_leg_exact_date: {
    value: 0, unit: "calendar_days",
    question: "When reconcile looks for a journal on the other leg's date of a wide pair, how many days around that date does it look?",
  },
  confirm_transaction_lane_b_gap: {
    value: 1, unit: "calendar_days",
    question: "Around a bank row's date, where does confirm_transaction look for an existing own-transfer journal that makes it refuse the confirm?",
  },
  wise_lane_b_gap: {
    value: 1, unit: "calendar_days",
    question: "Around a Wise row's date, where does the Wise import look for an own-transfer journal that already books it (before the transfer-leg window)?",
  },
  camt_lane_b: {
    value: 1, unit: "calendar_days",
    question: "Within how many days does an own-transfer journal prove a CAMT/LHV row booked (beyond it: transfer-leg review)?",
  },
  camt_own_transfer_settlement: {
    value: 3, unit: "calendar_days",
    question: "Within how many days of an own-transfer journal does another same-amount statement entry make an acknowledged transfer leg ambiguous?",
  },
  transfer_leg_ack_filter_neighbour: {
    value: 14, unit: "calendar_days",
    question: "Within how many days of a held row does an entry left out by date_from/date_to refuse its transfer-leg acknowledgement (2 × the 7-day leg window)?",
  },

  // --- Same-mechanism / cross-mechanism duplicate scans on bank postings ---
  bank_posting_duplicate_scan: {
    value: 7, unit: "calendar_days",
    question: "How far apart may two same-direction, same-amount postings on one bank dimension be and still be a possible duplicate? Also reconcile's search radius for a wide leg.",
  },
  bank_posting_amount_tolerance: {
    value: 0.01, unit: "eur",
    question: "How far apart may two bank postings' EUR amounts be and still be a possible duplicate?",
  },
  camt_identity_marker: {
    value: 3, unit: "calendar_days",
    question: "How far from a CAMT/LHV row may a journal carrying that row's identity be dated before it is stale (review)?",
  },
  camt_posting_scan: {
    value: 1, unit: "calendar_days",
    question: "Within how many days does a same-amount posting on the statement's bank dimension hold a CAMT/LHV row for review?",
  },
  cross_source_settlement: {
    value: 7, unit: "calendar_days",
    question: "Within how many days can the same movement appear in two sources (CAMT vs LHV MCP), a provisional row, or a pending write?",
  },
  unconfirmed_duplicate: {
    value: 1, unit: "calendar_days",
    question: "Around an unconfirmed row's date, where does analyze_unconfirmed_transactions look for an already-booked journal?",
  },

  // --- Wise import ---
  wise_same_movement: {
    value: 1, unit: "calendar_days",
    question: "How far apart may a Wise row and a stored bank row or journal be dated and still be one movement (withinOneDay: counterpart classification and its competing rows, unbooked counterpart rows, untagged lookalikes and their contest, other rows of a split main leg, the unique legacy journal)?",
  },
  wise_side_journal: {
    value: 1, unit: "calendar_days",
    question: "Around a Wise leg's date, which journals on the Wise dimension (indexed by day, or without a record id) may already book that leg or its fee?",
  },
  wise_manual_lookalike: {
    value: 2, unit: "calendar_days",
    question: "How far from a Wise activity row may an untagged manual bank row be dated and still hold it as a possible duplicate?",
  },
  wise_invoice_payment: {
    value: 5, unit: "calendar_days",
    question: "How far from a Wise payment may an unpaid invoice of the same supplier be dated and still be the invoice it pays?",
  },
  purchase_prepayment: {
    value: 5, unit: "calendar_days",
    question: "How many days after its payment may a purchase invoice be dated and still be preferred as the invoice the payment settles?",
  },

  // --- Documents and receipts (invoice identity, not cash movements) ---
  purchase_invoice_same_amount: {
    value: 7, unit: "calendar_days",
    question: "How far apart may two invoices of one supplier with the same gross (other or blank number) be and still be a possible duplicate?",
  },
  purchase_invoice_same_amount_gross: {
    value: 0.02, unit: "eur",
    question: "How far apart may two invoices' gross amounts be and still count as the same amount for the duplicate scan?",
  },
  reading_indeterminate_marker: {
    value: 7, unit: "calendar_days",
    question: "How far apart may an uncertain earlier creation's invoice date and a new invoice's date be and still name the same document?",
  },
  reading_indeterminate_marker_gross: {
    value: 0.02, unit: "eur",
    question: "How far apart may an uncertain earlier creation's gross and a new invoice's gross be and still name the same document?",
  },
  receipt_same_gross: {
    value: 7, unit: "calendar_days",
    question: "How far from a receipt's date may an invoice with an attachment and a gross within EUR 0.02 be and still be checked as already booked?",
  },
  receipt_attachment_priority: {
    value: 7, unit: "calendar_days",
    question: "Within how many days of an owner receipt is a same-total purchase invoice's attachment compared first (all are compared)?",
  },

  // --- Lightyear ---
  lightyear_overlap: { value: 14, unit: "calendar_days", question: "How many days must the next reading include again to catch late settlement?" },
  lightyear_hand_amount: { value: 0.02, unit: "eur", question: "Can this investment or income posting be the movement, allowing for rounding?" },
  lightyear_usd_income: { value: 500, unit: "basis_points", question: "How far may a hand receipt differ from the ECB value of the net USD income?" },
  lightyear_replacement: { value: 1, unit: "calendar_days", question: "How far can a corrected timestamp move an otherwise identical fill?" },
  lightyear_entry_before: { value: 62, unit: "calendar_days", question: "How many days before a hand journal can a candidate movement fall?" },
  lightyear_entry_after: { value: 7, unit: "calendar_days", question: "How many days after a hand journal can a candidate movement fall?" },
  lightyear_settlement: {
    value: 7, unit: "calendar_days",
    question: "How many days after a Lightyear movement can it still settle, so that a reading may not show it yet?",
  },
} satisfies Record<string, EvidencePolicy>;

export type EvidencePolicyName = keyof typeof EVIDENCE_POLICIES;

// Named exports for the sites. Each is exactly its table row's value.
export const WIDE_PAIR_MAX_BUSINESS_DAYS = EVIDENCE_POLICIES.transfer_leg_business_days.value;
export const TRANSFER_LEG_WINDOW_CALENDAR_DAYS = EVIDENCE_POLICIES.transfer_leg_calendar_bound.value;
export const RECONCILE_DEFAULT_MAX_DATE_GAP_DAYS = EVIDENCE_POLICIES.reconcile_default_max_date_gap.value;
export const MAX_INTER_ACCOUNT_DATE_GAP_DAYS = EVIDENCE_POLICIES.reconcile_max_date_gap_cap.value;
export const RECONCILE_WIDE_LEG_EXACT_DATE_GAP_DAYS = EVIDENCE_POLICIES.reconcile_wide_leg_exact_date.value;
export const CONFIRM_TRANSACTION_LANE_B_GAP_DAYS = EVIDENCE_POLICIES.confirm_transaction_lane_b_gap.value;
export const WISE_LANE_B_GAP_DAYS = EVIDENCE_POLICIES.wise_lane_b_gap.value;
export const CAMT_LANE_B_WINDOW_DAYS = EVIDENCE_POLICIES.camt_lane_b.value;
export const CAMT_SETTLEMENT_WINDOW_DAYS = EVIDENCE_POLICIES.camt_own_transfer_settlement.value;
export const TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS = EVIDENCE_POLICIES.transfer_leg_ack_filter_neighbour.value;
export const DUPLICATE_SCAN_WINDOW_DAYS = EVIDENCE_POLICIES.bank_posting_duplicate_scan.value;
export const DUPLICATE_AMOUNT_TOLERANCE = EVIDENCE_POLICIES.bank_posting_amount_tolerance.value;
export const CAMT_IDENTITY_WINDOW_DAYS = EVIDENCE_POLICIES.camt_identity_marker.value;
export const CAMT_POSTING_SCAN_WINDOW_DAYS = EVIDENCE_POLICIES.camt_posting_scan.value;
export const CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS = EVIDENCE_POLICIES.cross_source_settlement.value;
export const UNCONFIRMED_DUPLICATE_WINDOW_DAYS = EVIDENCE_POLICIES.unconfirmed_duplicate.value;
export const WISE_SAME_MOVEMENT_WINDOW_DAYS = EVIDENCE_POLICIES.wise_same_movement.value;
export const WISE_SIDE_JOURNAL_WINDOW_DAYS = EVIDENCE_POLICIES.wise_side_journal.value;
export const WISE_MANUAL_LOOKALIKE_WINDOW_DAYS = EVIDENCE_POLICIES.wise_manual_lookalike.value;
export const WISE_INVOICE_PAYMENT_WINDOW_DAYS = EVIDENCE_POLICIES.wise_invoice_payment.value;
export const PURCHASE_PREPAYMENT_DAYS = EVIDENCE_POLICIES.purchase_prepayment.value;
export const PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS = EVIDENCE_POLICIES.purchase_invoice_same_amount.value;
export const PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE = EVIDENCE_POLICIES.purchase_invoice_same_amount_gross.value;
export const READING_MARKER_WINDOW_DAYS = EVIDENCE_POLICIES.reading_indeterminate_marker.value;
export const READING_MARKER_GROSS_TOLERANCE = EVIDENCE_POLICIES.reading_indeterminate_marker_gross.value;
export const RECEIPT_SAME_GROSS_WINDOW_DAYS = EVIDENCE_POLICIES.receipt_same_gross.value;
export const RECEIPT_ATTACHMENT_PRIORITY_WINDOW_DAYS = EVIDENCE_POLICIES.receipt_attachment_priority.value;
export const LIGHTYEAR_SETTLEMENT_WINDOW_DAYS = EVIDENCE_POLICIES.lightyear_settlement.value;
export const LIGHTYEAR_OVERLAP_DAYS = EVIDENCE_POLICIES.lightyear_overlap.value;
export const LIGHTYEAR_HAND_AMOUNT = EVIDENCE_POLICIES.lightyear_hand_amount.value;
export const LIGHTYEAR_USD_INCOME = EVIDENCE_POLICIES.lightyear_usd_income.value;
export const LIGHTYEAR_REPLACEMENT_DAYS = EVIDENCE_POLICIES.lightyear_replacement.value;
export const LIGHTYEAR_ENTRY_BEFORE_DAYS = EVIDENCE_POLICIES.lightyear_entry_before.value;
export const LIGHTYEAR_ENTRY_AFTER_DAYS = EVIDENCE_POLICIES.lightyear_entry_after.value;
