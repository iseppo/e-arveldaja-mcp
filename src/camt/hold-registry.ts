import type { HoldProfile, HoldRegistry, HoldSpec } from "../hold-spec.js";
import type {
  CAMT_BOOKING_DATE_MISMATCH,
  CAMT_SPLIT_ENTRY_DAY,
  CROSS_SOURCE_AMBIGUOUS,
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  PROVISIONAL_DAY,
  WRITE_OUTCOME_PENDING,
} from "./day-reconciliation.js";
import type { CamtJournalReviewCode } from "./journal-coverage.js";
import type { CAMT_SETTLEMENT_TIME_UNREADABLE } from "./parser.js";
import type {
  CAMT_CLIENT_CODE_AMBIGUOUS,
  CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT,
  CAMT_LEGACY_AMOUNT_MISMATCH,
  CAMT_LOSSY_IDENTITY_AMBIGUOUS,
  CAMT_MARKER_CONFLICT_REVIEW,
  CAMT_MARKER_IDENTITY_UNFIT,
  CAMT_TRANSFER_LEG_ACKNOWLEDGED,
  CAMT_UNSPLIT_ENTRY,
  LHV_BOOKED_ROW_MISMATCH,
  LHV_CURRENCY_MISMATCH,
} from "./projection.js";
import type { CAMT_REVIEW_ACKNOWLEDGED, CamtAckRefusalCode } from "./review-acknowledgement.js";
import type { CamtTransferLegAckRefusal } from "./types.js";

// CAMT / LHV statement hold and review codes (refactor C1). Type-only imports:
// this module adds no runtime edge into the CAMT modules.

/** Cross-source day reviews (CAMT_DAY_REVIEW_CODES). */
export type CamtDayReviewCode =
  | typeof CROSS_SOURCE_AMBIGUOUS
  | typeof CROSS_SOURCE_BALANCE_GATE
  | typeof CROSS_SOURCE_POSSIBLE_DUPLICATE
  | typeof CAMT_BOOKING_DATE_MISMATCH
  | typeof PROVISIONAL_DAY
  | typeof CAMT_SPLIT_ENTRY_DAY
  | typeof WRITE_OUTCOME_PENDING;

/** Row holds that are not day reviews. */
export type CamtRowHoldCode =
  | typeof CAMT_CLIENT_CODE_AMBIGUOUS
  | typeof CAMT_MARKER_IDENTITY_UNFIT
  | typeof CAMT_MARKER_CONFLICT_REVIEW
  | typeof CAMT_LOSSY_IDENTITY_AMBIGUOUS
  | typeof CAMT_UNSPLIT_ENTRY
  | typeof CAMT_LEGACY_AMOUNT_MISMATCH
  | typeof LHV_CURRENCY_MISMATCH
  | typeof LHV_BOOKED_ROW_MISMATCH
  | typeof CAMT_SETTLEMENT_TIME_UNREADABLE;

/** Skip codes of rows left out on purpose (not holds). */
export type CamtReportedSkipCode =
  | "camt_native_import_match"
  | typeof CAMT_TRANSFER_LEG_ACKNOWLEDGED
  | typeof CAMT_REVIEW_ACKNOWLEDGED
  | typeof CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT;

/** Every `skip_code` a CAMT projection row can carry. */
export type CamtSkipCode = CamtDayReviewCode | CamtRowHoldCode | CamtReportedSkipCode;

/** Every `review_code` a CAMT projection row can carry. */
export type CamtJournalReviewRowCode = CamtJournalReviewCode | "camt_duplicate_journal_conflict";

/** Review rows and notices without a skip or review code of their own. */
export type CamtReviewFlagCode =
  | "camt_partial_legacy_import"
  | "camt_allocation_unverified"
  | "camt_transfer_leg_acknowledgement_unused"
  | "camt_row_not_written"
  | "camt_inline_source"
  | "camt_possible_client";

/** Refusals of an owner acknowledgement: the row stays held under its review code. */
export type CamtAcknowledgementRefusalCode = CamtTransferLegAckRefusal | CamtAckRefusalCode;

const STATEMENT_TOOLS = ["process_camt053", "import_camt053", "process_bank_input", "accounting_inbox"] as const;
const ALL_PROFILES: readonly HoldProfile[] = ["guided", "guided-sales", "standard", "full"];
const STANDARD_FULL: readonly HoldProfile[] = ["standard", "full"];

/** Where the transfer-leg acknowledgement argument is declared. */
const TRANSFER_LEG_ACK = {
  kind: "owner_acknowledgement",
  tools: ["process_camt053", "import_camt053", "process_bank_input"],
  argument: "acknowledged_transfer_legs",
  profiles: ALL_PROFILES,
} as const;

/** #10(b): continue_accounting_workflow prepare_action on the inbox's camt_journal_review item. */
const JOURNAL_REVIEW_ACK = {
  kind: "owner_acknowledgement",
  tools: ["continue_accounting_workflow"],
  argument: "action",
  profiles: ALL_PROFILES,
} as const;

const createByHand = (what: string) => ({
  kind: "ledger_correction", what, tools: ["create_transaction"], profiles: STANDARD_FULL,
} as const);
const correctStoredRow = (what: string) => ({
  kind: "ledger_correction", what, tools: ["update_transaction", "delete_transaction", "invalidate_transaction"], profiles: STANDARD_FULL,
} as const);

function camt<C extends string>(code: C, effect: HoldSpec["effect"], exit: HoldSpec["exit"]): HoldSpec<C> {
  return { code, domain: "camt", effect, exit, emitted_by: STATEMENT_TOOLS };
}

export const CAMT_SKIP_SPECS = {
  // Cross-source day reviews.
  cross_source_ambiguous: camt("cross_source_ambiguous", "review", {
    kind: "none",
    reason: "A booked row may be the same movement but is not an exact match; no argument releases the entry, and it is held again on every import of the day.",
    suggested_exit: "An owner acknowledgement naming the ledger transaction that books the entry (like acknowledged_transfer_legs), or a create-anyway acknowledgement when it is a separate payment.",
  }),
  cross_source_balance_gate: camt("cross_source_balance_gate", "blocks_write", {
    kind: "clears_when",
    evidence: "The statement's closing balance reconciles to the cent with the books plus the proposed creates (import the missing rows of the other source, or a range with a signed closing balance). " +
      "A statement saved before its last day ended has a provisional close: fetch the same dates through LHV MCP (a complete past range ending yesterday, starting at least 7 days before the first missing row) or download a new CAMT after that day.",
  }),
  cross_source_possible_duplicate: camt("cross_source_possible_duplicate", "review", {
    kind: "none",
    reason: "An unmatched booked row of the same date, cents and direction holds the entry; the owner can only compare and book a separate payment by hand.",
    suggested_exit: "An owner acknowledgement that the named transaction is (skip) or is not (create) this movement.",
  }),
  camt_booking_date_mismatch: camt("camt_booking_date_mismatch", "blocks_write", {
    kind: "none",
    reason: "The booking date is not the settlement day, so the day cannot be reconciled; the statement data does not change on re-import.",
    suggested_exit: "A per-day owner acknowledgement after comparing the day with the bank statement, or reconciling on the settlement day.",
  }),
  provisional_day: camt("provisional_day", "blocks_write", {
    kind: "clears_when",
    evidence: "The day is closed: import it again the next day (an LHV row of today can be released with statement_period.provisional_row_ids).",
  }),
  camt_split_entry_day: camt("camt_split_entry_day", "review", {
    kind: "none",
    reason: "Split CAMT entries never match across sources and are never created; nothing releases them.",
    suggested_exit: "Book the legs by hand (create_transaction) and an owner acknowledgement that silences the entry on later imports.",
  }),
  write_outcome_pending: camt("write_outcome_pending", "blocks_write", {
    kind: "clears_when",
    evidence: "A write with a known created id: that row is listed, or a live read shows it deleted, VOID or gone. A write without a created id stays pending for the rest of the server session: check the ledger and settle it, then a new session (restart) and a fresh dry run.",
  }),
  // Row holds.
  camt_client_code_ambiguous: camt("camt_client_code_ambiguous", "review", {
    kind: "ledger_correction",
    what: "Resolve the duplicate client records that share the registry code, then re-run the preview.",
    tools: ["update_client", "deactivate_client"],
    profiles: STANDARD_FULL,
  }),
  camt_marker_identity_unfit: camt("camt_marker_identity_unfit", "review",
    createByHand("The bank reference and counterparty account do not fit a verifiable marker: book the row by hand.")),
  camt_marker_conflict_review: camt("camt_marker_conflict_review", "review",
    correctStoredRow("Check the transaction with the contradictory marker, correct or delete it, then re-run the preview.")),
  camt_lossy_identity_ambiguous: camt("camt_lossy_identity_ambiguous", "review",
    createByHand("A shortened stored row matches several entries: create only the missing rows by hand.")),
  camt_unsplit_entry: camt("camt_unsplit_entry", "review",
    createByHand("Batch legs could not be verified: compare with the statement and book missing rows by hand.")),
  camt_legacy_amount_mismatch: camt("camt_legacy_amount_mismatch", "review",
    correctStoredRow("An earlier batch import stored a wrong amount: correct it after the owner approves.")),
  lhv_currency_mismatch: camt("lhv_currency_mismatch", "review",
    createByHand("An LHV row in another currency: book it by hand from the bank statement.")),
  lhv_booked_row_mismatch: camt("lhv_booked_row_mismatch", "review",
    correctStoredRow("The stored LHV row with this bank reference has another amount, currency or date: correct it after the owner approves.")),
  camt_settlement_time_unreadable: camt("camt_settlement_time_unreadable", "review", {
    kind: "none",
    reason: "The value date or booking time cannot be read, so the row is never created; it is not counted as held on the compact surface and the inbox raises no follow-up for it.",
    suggested_exit: "List it as a held row (compact warning + inbox follow-up) and let the owner book it by hand or acknowledge the booking day.",
  }),
  // Reported skips.
  camt_native_import_match: camt("camt_native_import_match", "advisory", {
    kind: "not_a_hold", reason: "Automatic match to the row e-arveldaja's own bank import created; reported with that transaction.",
  }),
  camt_transfer_leg_acknowledged: camt("camt_transfer_leg_acknowledged", "advisory", {
    kind: "not_a_hold", reason: "The owner's acknowledged_transfer_legs entry released a camt_journal_transfer_leg_review hold in this run.",
  }),
  camt_review_acknowledged: camt("camt_review_acknowledged", "advisory", {
    kind: "not_a_hold", reason: "A stored owner acknowledgement (#10b) quiets a journal review whose key still matches.",
  }),
  inter_account_other_side_kept: camt("inter_account_other_side_kept", "advisory", {
    kind: "not_a_hold", reason: "skip_inter_account_legs: the other account's statement books the transfer.",
  }),
} as const satisfies HoldRegistry<CamtSkipCode>;

export const CAMT_JOURNAL_REVIEW_SPECS = {
  camt_journal_posting_review: camt("camt_journal_posting_review", "review", JOURNAL_REVIEW_ACK),
  camt_journal_identity_stale: camt("camt_journal_identity_stale", "review", JOURNAL_REVIEW_ACK),
  camt_journal_transfer_leg_review: camt("camt_journal_transfer_leg_review", "review", TRANSFER_LEG_ACK),
  camt_journal_conflict: camt("camt_journal_conflict", "review", {
    kind: "none",
    reason: "A labelled journal of unverified source, a repeated reference or a draft journal may book the row; not acknowledgeable, so a journal that does book it raises the review on every import.",
    suggested_exit: "Make it acknowledgeable through continue_accounting_workflow when exactly one registered journal is named.",
  }),
  camt_journal_inconsistent_amounts: camt("camt_journal_inconsistent_amounts", "review", {
    kind: "ledger_correction",
    what: "The labelled journal's bank amounts do not net: correct the journal, then re-run the preview.",
    tools: ["update_journal", "invalidate_journal"],
    profiles: STANDARD_FULL,
  }),
  camt_journal_direction_conflict: camt("camt_journal_direction_conflict", "review",
    correctStoredRow("Only once the same movement is proved and booked wrongly: invalidate, delete and re-import after the owner approves; a separate movement is created by hand.")),
  camt_duplicate_journal_conflict: camt("camt_duplicate_journal_conflict", "review",
    correctStoredRow("An existing confirmed transaction is booked wrongly (direction or amount): correct it after the owner approves.")),
} as const satisfies HoldRegistry<CamtJournalReviewRowCode>;

export const CAMT_REVIEW_FLAG_SPECS = {
  camt_partial_legacy_import: camt("camt_partial_legacy_import", "review", {
    kind: "none",
    reason: "A prior batch import may cover the entry; the note asks for a manual check and nothing records the answer.",
    suggested_exit: "An owner acknowledgement of the covering transactions, stored like the #10b journal acknowledgements.",
  }),
  camt_allocation_unverified: camt("camt_allocation_unverified", "review",
    correctStoredRow("Check the allocation against the statement before confirming the drafts; correct only with owner approval.")),
  camt_transfer_leg_acknowledgement_unused: camt("camt_transfer_leg_acknowledgement_unused", "advisory", {
    kind: "fix_input", what: "Drop the acknowledged_transfer_legs entry that names no held movement and journal.",
  }),
  camt_row_not_written: camt("camt_row_not_written", "review", {
    kind: "clears_when",
    evidence: "A fresh dry run of the same statement decides the row again (the executed plan is used up). A row not created or not attempted is offered again; a row whose create outcome is unknown holds its days (write_outcome_pending) for the rest of the server session when no created id came back.",
  }),
  camt_inline_source: camt("camt_inline_source", "advisory", {
    kind: "fix_input", what: "Pass the same unchanged inline file_path on the first execute call (or with the fresh dry run); the suggested arguments never carry an inline statement.",
  }),
  camt_possible_client: camt("camt_possible_client", "advisory", {
    kind: "not_a_hold", reason: "The row is imported without a client. The notice names a client whose name only contains the counterparty's name.",
  }),
} as const satisfies HoldRegistry<CamtReviewFlagCode>;

const fixAck = (what: string) => ({ kind: "fix_input", what } as const);

export const CAMT_ACK_REFUSAL_SPECS = {
  transfer_leg_ack_journal_mismatch: camt("transfer_leg_ack_journal_mismatch", "review", fixAck("Copy the journal id from the hold's transfer_leg_acknowledgement.")),
  transfer_leg_ack_listed_twice: camt("transfer_leg_ack_listed_twice", "review", fixAck("List the movement identity once, with the hold's journal.")),
  transfer_leg_ack_journal_acknowledged_twice: camt("transfer_leg_ack_journal_acknowledged_twice", "review", fixAck("Name each journal for one movement only.")),
  transfer_leg_ack_not_held: camt("transfer_leg_ack_not_held", "advisory", fixAck("Drop the entry: no row of this statement is held for it.")),
  transfer_leg_ack_date_filter_neighbour: camt("transfer_leg_ack_date_filter_neighbour", "review", fixAck("Run the import without date_from / date_to.")),
  transfer_leg_ack_nonunique_movement: camt("transfer_leg_ack_nonunique_movement", "review", {
    kind: "none",
    reason: "The statement holds the movement identity more than once, so no acknowledgement can name one row; the hold stays on every import.",
    suggested_exit: "Acknowledge by statement position or bank reference as well, or book the legs by hand and acknowledge each.",
  }),
  transfer_leg_ack_journal_already_claimed: camt("transfer_leg_ack_journal_already_claimed", "review", {
    kind: "none",
    reason: "Another entry of the statement names the same journal; one journal books one movement, so neither can be acknowledged.",
    suggested_exit: "Let the owner pick which entry the journal books and hold only the other one.",
  }),
  transfer_leg_ack_multiple_journals: camt("transfer_leg_ack_multiple_journals", "review", {
    kind: "none",
    reason: "The hold names more than one journal; the acknowledgement takes exactly one.",
    suggested_exit: "Accept an acknowledgement that picks one of the named journals and states the others are different movements.",
  }),
  camt_ack_journal_mismatch: camt("camt_ack_journal_mismatch", "review", fixAck("Acknowledge the journal the current review names (re-run the inbox scan).")),
  camt_ack_needs_inbox_scan: camt("camt_ack_needs_inbox_scan", "review", fixAck("Run accounting_inbox (scan) on the statement in this server process, then acknowledge.")),
  camt_ack_nonunique_movement: camt("camt_ack_nonunique_movement", "review", {
    kind: "none",
    reason: "The movement is not unique in the statement or across the connection's kept statements; the journal review cannot be acknowledged.",
    suggested_exit: "Bind the acknowledgement to the statement digest and position, not only the movement identity.",
  }),
  camt_ack_multiple_candidates: camt("camt_ack_multiple_candidates", "review", {
    kind: "none",
    reason: "The review names more than one journal; only a single-journal review is acknowledgeable.",
    suggested_exit: "Let the owner pick one journal and state the others are different movements.",
  }),
  camt_ack_journal_already_claimed: camt("camt_ack_journal_already_claimed", "review", {
    kind: "none",
    reason: "The journal is already claimed by another statement row or acknowledgement.",
    suggested_exit: "Show both rows and let the owner move the claim.",
  }),
} as const satisfies HoldRegistry<CamtAcknowledgementRefusalCode>;
