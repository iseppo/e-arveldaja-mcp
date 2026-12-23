import type { CamtReviewAcknowledgementCandidate } from "./review-acknowledgement.js";
import type { Client, Transaction } from "../types/api.js";
import type { CreateBankTransactionRequest } from "../types/mutations.js";
import type { StatementBalanceCheck } from "../statement-balance-check.js";
import type { ImportRejectedField } from "./preflight.js";
import type { CamtJournalReviewRowCode, CamtRowHoldCode, CamtSkipCode } from "./hold-registry.js";

// --- Parsed statement data ---------------------------------------------------

export type { ImportRejectedField } from "./preflight.js";

export interface CamtBalance {
  amount: number;
  currency: string;
  direction?: string;
  date?: string;
}

export interface CamtStatementMetadata {
  /** Set for an LHV MCP statement (`lhv_json` input); absent for a CAMT.053 file. */
  source?: "lhv_mcp";
  /** LHV MCP range ending today: that day is provisional (P1 matches only; the rest is review). */
  provisional_day?: string;
  /**
   * LHV MCP range ending today with `statement_period.provisional_row_ids`:
   * the listed outgoing rows of today that may be created now, and the listed
   * ids that are not created, each with its reason.
   */
  provisional_row_opt_in?: CamtProvisionalRowOptIn;
  statement_id?: string;
  iban: string;
  currency?: string;
  bank_bic?: string;
  bank_name?: string;
  period: {
    from?: string;
    to?: string;
  };
  opening_balance?: CamtBalance;
  closing_balance?: CamtBalance;
  incomplete_day?: {
    date: string;
    created_at?: string;
    /** First day potentially affected, in the statement clock, for a future-dated end. */
    incomplete_from?: string;
    reason: "early_creation" | "partial_period" | "partial_balance" | "invalid_creation_time";
    message: string;
  };
}

export interface CamtProvisionalRowOptIn {
  /** The listed rows as bank references (`LHVT<accountsTransactionId>`), in the order given. */
  readonly requested: readonly string[];
  /** Listed rows the import creates now (set by the projection). */
  readonly created?: readonly string[];
  /** Listed rows not created, each with its reason. */
  readonly held: ReadonlyArray<{ readonly bank_reference: string; readonly reason: string }>;
}

export interface ParsedCamtEntry {
  date: string;
  amount: number;
  currency: string;
  direction: "CRDT" | "DBIT";
  /**
   * Ordinal of this leg within its own <Ntry> (0 for a single-leg entry).
   *
   * A multi-leg entry is split only at verified booked amounts — the legs
   * are parts of one booked total, never copies of each other. Without this
   * ordinal the batch duplicate key cannot tell "three 50.00 legs of a 150.00
   * bulk payment" from "the same 50.00 payment listed three times", and drops
   * the 2nd and 3rd, under-booking the account. Carrying the ordinal keeps
   * within-entry legs distinct while identical SEPARATE entries still collide
   * (both are leg 0 of their own entry), so cross-entry dedup is unchanged.
   *
   * Optional so hand-constructed entries keep their current behaviour.
   */
  leg_index?: number;
  original_amount?: number;
  original_currency?: string;
  counterparty_name?: string;
  counterparty_iban?: string;
  counterparty_reg_code?: string;
  description?: string;
  reference_number?: string;
  /** CAMT CdtrRefInf/Ref was supplied, even when equal to EndToEndId. */
  structured_reference?: true;
  end_to_end_id?: string;
  /**
   * The payment's Refs/InstrId. An LHV own-account DBIT carries a short
   * sequential number here that reappears as the "/<id>" suffix of the Wise
   * incoming leg's reference; a numeric one on a DBIT row is persisted in the
   * CAMT marker (`instr=`) for inter-account pair disambiguation only.
   */
  instruction_id?: string;
  bank_reference?: string;
  /** "lhv": an LHV MCP statement row (bank_reference `LHVT<id>`); absent = a CAMT.053 entry. */
  source?: "lhv";
  /**
   * The settlement instant (ISO date-time with an offset): LHV MCP
   * `settlementDtime`, CAMT.053.001.08 `ValDt/DtTm`. Stored in the marker as `t=`.
   */
  settlement_time?: string;
  /** Number of TxDtls legs of the CAMT entry this leg belongs to; set only when > 1 (split entry). */
  leg_count?: number;
  /** A CAMT entry whose BookgDt is not the Europe/Tallinn date of its ValDt/DtTm. */
  booking_date_mismatch?: true;
  /** A row that must not be created and goes to review (fixed text, positional id). */
  hold?: { code: CamtRowHoldCode; note: string };
  /**
   * An LHV MCP row of the provisional day the owner listed in
   * `statement_period.provisional_row_ids` and the adapter found eligible
   * (booked, outgoing, EUR, today): the provisional-day hold does not apply to
   * it. Every other check still does.
   */
  provisional_opt_in?: true;
  /**
   * The identity fields an earlier release stored for this leg where they
   * differ from today's (1007fde split multi-currency legs by bare originals
   * and left a detail-less entry's description empty). Each one adds a legacy
   * alias exact key, so a row stored before the upgrade still matches.
   * Internal: never rendered.
   */
  legacy_identities?: CamtLegacyIdentity[];
  /** Internal coverage modes consistent with the known leg amounts. */
  legacy_coverage?: "aggregate" | "aggregate_or_split";
  /**
   * Set when the entry could not be imported as parsed and needs a human look
   * (a batch with unverified leg amounts, held unsplit). Fixed text
   * addressed by positional row id; never carries file content.
   */
  review_note?: string;
  duplicate: boolean;
  duplicate_transaction_ids: number[];
}

/** The fields the CAMT description/marker renderer reads: a ParsedCamtEntry without batch duplicate flags. */
export type CamtRenderEntry = Omit<ParsedCamtEntry, "duplicate" | "duplicate_transaction_ids">;

export type CamtLegacyIdentity = Pick<ParsedCamtEntry,
  "amount" | "description" | "counterparty_name" | "counterparty_iban" | "reference_number" | "bank_reference">;

export interface CamtParseResult {
  /** Internal: the declared period can span more than this CAMT page. */
  partial_page?: true;
  /** Internal: the first CLBD is not unique or its date shifts in Tallinn. */
  ambiguous_close?: true;
  statement_metadata: CamtStatementMetadata;
  entries: ParsedCamtEntry[];
  summary: {
    entry_count: number;
    credit_count: number;
    credit_total: number;
    debit_count: number;
    debit_total: number;
    duplicate_count: number;
  };
}

export type CamtPreflightResult =
  | { ok: true; source: "camt" | "lhv_json"; value: CamtParseResult }
  | { ok: false; source: "camt" | "lhv_json"; rejected_fields: ImportRejectedField[] };

// --- Duplicate identity / lookups --------------------------------------------

export interface DuplicateLookup {
  byBankRef: Map<string, number[]>;
  byEntryKey: Map<string, number[]>;
  /** Rows by their CAMT marker `sig`, trusted or not (corroborated before use). */
  bySignature: Map<string, Transaction[]>;
  /** Rows by the dimension-scoped bank-reference key their CAMT marker carries (trusted or not). */
  byMarkerReference: Map<string, Transaction[]>;
  /** Rows whose CAMT marker is poisoned: never duplicate evidence, only hold evidence. */
  byPoisonedMarker: Transaction[];
}

export interface PossibleDuplicateLookup {
  byCandidateKey: Map<string, Transaction[]>;
}

export type PossibleDuplicateAction =
  | "link_confirmed_transaction_then_delete_new_project_transaction"
  | "review_status_before_cleanup";

export interface CamtPossibleDuplicateMatch {
  id: number;
  status?: string;
  counterparty?: string | null;
  description?: string | null;
  ref_number?: string | null;
  match_reasons: string[];
  /** The statement values for the existing row's empty fields (duplicate-identity.ts possibleDuplicateMatches). */
  suggested_patch_missing_fields: Partial<Pick<Transaction, "ref_number" | "bank_account_name" | "description">>;
  /** Statement bank reference / IBAN the existing row lacks. Both fields are readOnly in the API, so the
   * cleanup cannot copy them: deleting the new row loses them (shown so the owner decides knowingly). */
  metadata_not_kept?: Partial<Pick<Transaction, "bank_ref_number" | "bank_account_no">>;
}

// --- Client resolution / create payload --------------------------------------

export interface ClientResolution {
  candidate_client_ids?: number[];
  clients_id?: number;
  /**
   * `deactivated_only`: only a deactivated client matches; `clients_id` stays unset.
   * `single_name_match`: one client's name only contains the counterparty's name.
   * That is not identity: `clients_id` stays unset and `possible_client` names it.
   */
  match_type?: "reg_code" | "exact_name" | "single_name_match" | "deactivated_only" | "ambiguous_code";
  matched_client_name?: string;
  /** Set with `single_name_match` only: shown to the owner, never booked. */
  possible_client?: { id: number; name: string };
}

export interface ClientResolutionCache {
  byCode?: Map<string, ClientResolution>;
  byName: Map<string, ClientResolution>;
}

// The CAMT create payload feeds `createBankTransaction`, so it mirrors the
// caller-facing request type (non-null optional fields, matching the parsed
// CAMT entry field types) plus the server-derived `type` the projector sets from
// the statement direction. Assignable to CreateBankTransactionRequest at the
// write boundary.
export type CreateTransactionPayload = CreateBankTransactionRequest & {
  type: string;
};

// --- Projection --------------------------------------------------------------

export interface CamtCreateDescriptor {
  /** Position within identical reference-less rows for the locked duplicate recheck. */
  refLessOccurrence?: number;
  entry: ParsedCamtEntry;
  payload: CreateTransactionPayload;
  storedDescription?: string;
  clientResolution: ClientResolution;
  possibleDuplicateMatches: CamtPossibleDuplicateMatch[];
  batchDuplicateKey: string;
  /** The stored text is shorter than the statement text (the full text stays in the statement). */
  description_truncated?: { stored_length: number; full_length: number };
  /** The marker carries `x=i` instead of the counterparty IBAN (proven external). */
  counterparty_iban_omitted?: true;
  /** The counterparty IBAN is the company's own account on exactly one other bank dimension (#11). */
  inter_account_transfer?: CamtInterAccountTransferTag;
}

/** #11: which side of an own-account transfer this import books. */
export type CamtSkipInterAccountLegs = "none" | "outgoing" | "incoming";

/**
 * Owner acknowledgement for one run (acknowledged_transfer_legs): the entry
 * held as `camt_journal_transfer_leg_review` is the transfer journal
 * `journal_id` already books. Never persisted; bound into the plan.
 */
export interface CamtTransferLegAcknowledgement {
  movement_identity: string;
  journal_id: number;
}

/** Why an acknowledged_transfer_legs entry was not applied. */
export type CamtTransferLegAckRefusal =
  | "transfer_leg_ack_journal_mismatch"
  | "transfer_leg_ack_nonunique_movement"
  | "transfer_leg_ack_journal_already_claimed"
  | "transfer_leg_ack_multiple_journals"
  | "transfer_leg_ack_date_filter_neighbour"
  | "transfer_leg_ack_listed_twice"
  | "transfer_leg_ack_journal_acknowledged_twice"
  | "transfer_leg_ack_not_held";

export interface CamtInterAccountTransferTag {
  counterparty_dimension_id: number;
}

export interface CamtSkippedRow {
  registry_code?: string;
  candidate_client_ids?: number[];
  /** Existing rows account for this total, but the split needs a manual check. */
  allocation_unverified?: true;
  date: string;
  amount: number;
  /** Booked currency for the own-account transfer exclusion note. */
  currency?: string;
  bank_reference?: string;
  /** Held new rows only (balance gate, day holds, possible duplicate): the statement direction and raw counterparty name. */
  direction?: "CRDT" | "DBIT";
  counterparty?: string;
  duplicate_transaction_ids: number[];
  reason: string;
  /** The owner's sentence in Estonian, for holds that carry one (the provisional-close balance gate). Fixed text. */
  owner_sentence_et?: string;
  /** Set when the row needs a human look instead of being created or skipped
   * as a duplicate. Fixed text; never carries file content. */
  review_note?: string;
  /** Journals that already book (or may book) this movement. */
  journal_ids?: number[];
  /** Set when an existing journal may book this movement and needs review.
   * The projection always sets `review_note` with it. */
  review_code?: CamtJournalReviewRowCode;
  /** Machine-readable reason for an automatic skip (e.g. `camt_native_import_match`). Registry union (C1). */
  skip_code?: CamtSkipCode;
  /**
   * A `cross_source_ambiguous` skip whose one same-key row agrees with it by
   * identity and is booked by its confirmed registration journal: raised for
   * review only when the closing balance does not reconcile.
   */
  quiet_cross_source?: true;
  /** Review rows only: opaque sha256 leg identity (camtMovementIdentity), so
   * the same leg raised from overlapping statements can be recognised. */
  movement_identity?: string;
  /** An acknowledgeable journal review (#10b): what `prepare_action` records;
   * `refused` says why it cannot be acknowledged as it stands. */
  acknowledgement?: CamtReviewAcknowledgementCandidate;
  /** A journal review the owner acknowledged earlier (skip_code
   * `camt_review_acknowledged`, no review_code). */
  acknowledged_review?: { review_code: CamtJournalReviewRowCode; journal_ids: number[] };
  /** A `camt_journal_transfer_leg_review` hold: what acknowledged_transfer_legs
   * takes to skip it; `refused` says why a given acknowledgement did not apply. */
  transfer_leg_acknowledgement?: CamtTransferLegAcknowledgement & { refused?: CamtTransferLegAckRefusal };
  /** A left-out own-account transfer leg (skip_code `inter_account_other_side_kept`). */
  inter_account_transfer?: CamtInterAccountTransferTag;
  /**
   * Day-level reconciliation review (§3): the day, the number of unmatched
   * statement entries of that day (U) and the unmatched ledger rows (L).
   */
  reconciliation?: CamtDayReconciliationNote;
}

export interface CamtDayReconciliationNote {
  day: string;
  unmatched_statement_entries: number;
  unmatched_ledger_transaction_ids: number[];
}

export interface CamtImportProjection {
  parsed: CamtParseResult;
  statementMetadata: CamtStatementMetadata;
  descriptors: CamtCreateDescriptor[];
  skipped: CamtSkippedRow[];
  /** §3: the statement is an LHV MCP statement or the books hold LHV MCP rows in range (exact match + balance gate). */
  crossSourceMode: boolean;
  repeatedBankReferences: Set<string>;
  totalStatementEntries: number;
  eligibleEntries: number;
  filteredOut: number;
  /** acknowledged_transfer_legs entries that named no held entry of this statement. */
  unusedTransferLegAcknowledgements?: Array<CamtTransferLegAcknowledgement & { refused: CamtTransferLegAckRefusal }>;
}

export interface StatementBalanceCheckResult {
  check?: StatementBalanceCheck;
  comparisonUnavailable?: true;
  observedClosing?: Pick<StatementBalanceCheck, "dimension_id" | "statement_closing_balance" | "balance_date"> & {
    statement_currency: string;
  };
  persisted: boolean;
  notes: string[];
}

// Re-export so downstream modules can name the API interfaces used here.
export type { Client, Transaction };
