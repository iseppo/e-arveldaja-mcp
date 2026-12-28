import { DUPLICATE_SCAN_WINDOW_DAYS, WISE_LANE_B_GAP_DAYS, WISE_SAME_MOVEMENT_WINDOW_DAYS, WISE_SIDE_JOURNAL_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import {
  exactWiseTag,
  lenientWiseTag,
  registrationWiseTag,
  startsWithWiseFeeTag,
  startsWithWiseTag,
  wiseDirectionMarker,
  wiseFeeTagOf,
  wiseJournalLabel,
  wiseLegTagMatch,
  wiseTagIdPart,
  WISE_PURPOSE_ADVANCE_OR_OTHER_TAG,
  WISE_PURPOSE_SALARY_WORD,
  outsideOwnerAnswerSlot,
  withoutOwnerAnswerTokens,
} from "../ledger-markers/description-codec.js";
import { createHash } from "node:crypto";
import type { AccountDimension, Journal, PurchaseInvoice, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { PlanData } from "../plan-store.js";
import { decideWiseInvoiceFixes, type WiseInvoiceDecision } from "./invoice-decisions.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";
import { roundMoney } from "../money.js";
import { interAccountLaneBDates, type BookingGuard } from "../booking-guard.js";
import type { findDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import { canonicalRefNumber } from "../ref-number.js";
import {
  bankReferenceClipped,
  effectiveBankTransactionFields,
  refNumberCarriesImporterMarker,
  TRANSACTION_DESCRIPTION_MAX_LENGTH,
  weaveFullRefIntoDescription,
  withoutImporterMarkerText,
} from "../bank-transaction-create.js";
import { isNonVoidTransaction, isProjectTransaction } from "../transaction-status.js";
import { bankReferenceLookupKey, journalDocumentReferenceKeys } from "../camt/duplicate-identity.js";
import { reviewedFxNarrative, wiseActivityConflictKey, withoutReviewedMarker } from "./activity-identity.js";
import { buildInterAccountJournalIndex, normalizeReference, UNKNOWN_JOURNAL_ID, type BankAccountLookups } from "../tools/inter-account-utils.js";
import { signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { sameCompanyIdentity } from "../company-name.js";
import { counterpartyIbanOf, feeDifferingTransferJournals, journalRegistersRowOn } from "../banking/reconciliation/inter-account-matcher.js";
import { toUtcDay } from "../date-utils.js";
import { findRegistrationJournal } from "../banking/receipt-ledger-check.js";
import { journalBankDirection, provenBankDirection } from "../bank-transaction-journal-direction.js";
import { ecbProvenanceFingerprint, fxOutcomeKey, replayApplicableFx, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import {
  bookedAmountForWiseRow,
  bookedCurrencyForWiseRow,
  bookedFeeAmountForWiseRow,
  bookedFeeCurrencyForWiseRow,
  buildAccountDistributionFromDimension,
  counterpartyNameForWiseRow,
  isWiseTransferCandidate,
  normalizeWiseCurrency,
  oppositeSideForWiseRow,
  sourceDirectionForWiseDirection,
  transactionTypeForWiseDirection,
  wiseLegAmountNetOfFee,
  wiseRowAmounts,
  wiseRowDate,
  withWiseSourceDirection,
  WISE_BANK_ACCOUNT_NAME_MAX_LENGTH,
} from "./preflight.js";
import {
  WISE_COMMAND_VERSION,
  type FeeCreateCommand,
  type MainCreateCommand,
  type TransactionCreatePayload,
  type WiseCommandFx,
  type WiseAlreadyJournalizedAssertion,
  type WiseCreatedEntry,
  type WiseImportCommand,
  type WiseAcknowledgedJournalHold,
  type WiseCounterpartOverride,
  type WiseJournalizedTransferMapping,
  type WiseRow,
  type WiseSkippedEntry,
  type WiseTransferDecision,
  type WiseTransferJournalCandidate,
  type WiseTransferReview,
  type WiseTransferTreatedAsPayment,
  type WiseClientResolution,
  type WiseForeignInvoiceNote,
} from "./types.js";

// Pure command building, digest assembly and paged review. No display wrappers.
export { WISE_COMMAND_VERSION };
export const WISE_APPROVAL_DOMAIN = "e-arveldaja-mcp/wise-import";
export const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map(key => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

export function approvalDigest(snapshot: unknown): string {
  return sha256(JSON.stringify(canonicalize(snapshot)));
}

export function createdTransactionMatchesApprovedPayload(
  transaction: Awaited<ReturnType<ApiContext["transactions"]["listAll"]>>[number] | undefined,
  apiId: number,
  payload: TransactionCreatePayload,
  fx?: WiseCommandFx,
): transaction is Transaction {
  if (!transaction || transaction.id !== apiId || !isProjectTransaction(transaction)) {
    return false;
  }
  const sameOptional = (actual: unknown, expected: unknown) =>
    expected === undefined || expected === null
      ? actual === undefined || actual === null
      : actual === expected;
  // Wise creates an unallocated draft. A pre-existing distribution or a
  // bank identity added since POST must never become part of the approved
  // snapshot. An empty bank field can be returned as null, omitted or "".
  const sameBankField = (actual?: string | null, expected?: string) =>
    (actual ?? "") === (expected ?? "");
  // The write boundary (createBankTransaction) canonicalizes the reference to
  // the cap and, when truncated, weaves the full ref into the description. Mirror
  // that exactly so the stored transaction still matches the approved payload for
  // an over-cap ref — otherwise a legitimate inter-account/fee confirm aborts
  // with a false "Stale created transaction precondition".
  const effective = effectiveBankTransactionFields(payload);
  const expectedRefNumber = effective.ref_number;
  const expectedDescription = effective.description;
  // `type` is not compared: the description's [source_direction=IN|OUT] marker
  // pins the direction, and the confirm refuses a stored type that contradicts it.
  return transaction.accounts_dimensions_id === payload.accounts_dimensions_id &&
    (transaction.items == null || (Array.isArray(transaction.items) && transaction.items.length === 0)) &&
    sameBankField(transaction.bank_account_no, payload.bank_account_no) &&
    sameBankField(transaction.bank_ref_number, payload.bank_ref_number) &&
    transaction.amount === payload.amount &&
    transaction.cl_currencies_id === payload.cl_currencies_id &&
    (fx
      ? transaction.currency_rate === Number(fx.rate) && transaction.base_amount === fx.eur_amount
      : payload.cl_currencies_id === "EUR" && (transaction.currency_rate ?? 1) === 1 &&
        (transaction.base_amount ?? payload.amount) === payload.amount) &&
    transaction.date === payload.date &&
    sameOptional(transaction.bank_account_name, payload.bank_account_name) &&
    sameOptional(transaction.ref_number, expectedRefNumber) &&
    sameOptional(transaction.description, expectedDescription) &&
    sameOptional(transaction.clients_id, payload.clients_id);
}

export function exactStateMatches(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function commandIdentity(row: WiseRow, action: string): string {
  return sha256(`${row.rowIndex}\0${action}\0${row.id}`);
}

// The server-plan domain that binds a reviewed Wise dry run to its execute. It
// is layered ON TOP of the M04 command digest: execute requires BOTH a live
// plan handle (one-attempt, scope/domain/TTL server binding) AND the operator's
// approved_command_digest (command-integrity check). Distinct from the
// file-reference operation discriminator "wise_input".
export const WISE_PLAN_DOMAIN = "wise_import";

// Plan-store command categories per action (lowercase, DOMAIN_PATTERN-safe).
export const WISE_PLAN_COMMAND_CATEGORY: Readonly<Record<WiseImportCommand["action"], string>> = Object.freeze({
  main_create: "wise_main_create",
  fee_create_and_confirm: "wise_fee_create_and_confirm",
  inter_account: "wise_inter_account",
});

/** Stable, position-derived plan-command id. Deterministic across dry run and
 * execute because the command list enumerates in a fixed order. */
export function wisePlanCommandId(index: number): string {
  return `wise-cmd-${index}`;
}

/** Safe, review-only projection of a compiled Wise command for the paged plan
 * review surface. The Wise ID is a preflight-validated identifier (emitted
 * raw); every other field is server-derived or numeric. Executable payloads never enter here. */
export function wisePlanReviewProjection(command: WiseImportCommand): PlanData {
  return stripUndefinedDeep({
    action: command.action,
    date: command.date,
    booked_amount: command.booked_amount,
    booked_currency: command.booked_currency,
    source_direction: command.source_direction,
    // Validated at preflight (WISE_ID_REGEX) plus server-built FEE:/leg
    // affixes: an identifier, emitted raw like every other Wise id.
    wise_id: command.wise_id,
    // Server-derived numeric client of a planned bank row (e.g. inferred from
    // confirmed card history), so the owner can check it before approving.
    ...(command.action === "main_create" && command.create_payload.clients_id !== undefined
      ? { clients_id: command.create_payload.clients_id }
      : {}),
    // A non-EUR row: the frozen ECB rate it is created at and its EUR amount.
    ...(command.action !== "inter_account" && command.fx !== undefined
      ? { currency_rate: command.fx.rate, currency_rate_date: command.fx.rate_date, eur_amount: command.fx.eur_amount }
      : {}),
  });
}

/** The ECB rate keys (`CCY:date`) of the non-EUR rows these commands create. */
export function wiseFxKeys(commands: readonly WiseImportCommand[]): string[] {
  const keys = new Set<string>();
  for (const command of commands) {
    if (command.action === "inter_account" || command.booked_currency === "EUR") continue;
    keys.add(fxOutcomeKey(command.booked_currency, command.date));
  }
  return [...keys].sort();
}

export function orderedIdsEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// --- Pure command building ---------------------------------------------------

export interface WiseProjectionInput {
  readonly reviewedActivity?: boolean;
  readonly eligible: WiseRow[];
  /** Every row of the parsed statement, before the status, Jar and date
   * filters. Automatic matches (wise_transfer_journal_unique_legacy,
   * wise_untagged_ledger_unique) must be unique against all of them, already
   * imported or filtered out or not. */
  readonly allRows: readonly WiseRow[];
  readonly accountsDimensionsId: number;
  readonly accountDimensions: AccountDimension[];
  readonly feeAccountDimensionsId: number | undefined;
  readonly wiseClientId: number | undefined;
  /** Non-void ledger transactions, already fetched by the operation layer. */
  readonly existingTx: Transaction[];
  readonly transferDecisions: Map<WiseRow, WiseTransferDecision>;
  readonly postingDimensionsSnapshot: Map<number, AccountDimension>;
  /** Every own bank account dimension the company has configured
   * (getBankAccounts), not only this statement's transfer endpoints. */
  readonly bankDimensionIds: ReadonlySet<number>;
  readonly journalSnapshot: Journal[];
  /** Lane B guard over `journalSnapshot`, built fresh per projection pass
   * (resolution consumes matched ref-less journals). */
  readonly createInterAccountGuard: (ownDimensionIds: Set<number>, journals: Journal[]) => BookingGuard;
  /** The bank-posting duplicate scan (G1: an own transfer already booked within 7 days). */
  readonly findDuplicatePostings: DuplicatePostingFinder;
  /** Exact Wise IDs the operator passed in confirm_own_transfer_ids. */
  readonly approvedTransferIds: ReadonlySet<string>;
  /** Operator-reviewed journalized_transfer_ids: Wise ID → the labelled
   * inter-account journal that already books it. */
  readonly journalizedTransferIds?: readonly WiseJournalizedTransferMapping[];
  /** Owner acknowledgements (acknowledged_journal_holds): Wise ID → journals
   * that do not book it. Never an assertion; releases a held row only when it
   * covers the row's full evidence. */
  readonly acknowledgedJournalHolds?: readonly WiseAcknowledgedJournalHold[];
  /** Owner choices (counterpart_overrides), already applied to the transfer
   * decisions; listed here only to report the unused ones. */
  readonly counterpartOverrides?: readonly WiseCounterpartOverride[];
  readonly ownCompanyClientId: number | undefined;
  readonly allPurchaseInvoices: PurchaseInvoice[];
  /** Counterparty-name client lookups for rows that are not own transfers
   * (wiseRowNeedsClientResolution); a resolved clients_id joins the row's
   * main create payload. */
  readonly clientResolutions?: ReadonlyMap<WiseRow, WiseClientResolution>;
  /** ECB outcomes frozen by the dry run (`CCY:date`, wiseFxKeys). Given, the
   * last pass sets each non-EUR create's currency_rate from it and holds a row
   * whose rate is missing or failed (wise_fx_rate_unavailable); never a
   * guessed rate. Omitted only by the operation layer's preliminary passes. */
  readonly fxOutcomes?: FrozenFxOutcomes;
  /** Astra high B3: the tags of this Wise account's uncertain writes in this
   * process that a fresh read has not resolved (pendingWriteIdentities), with
   * the transaction ids known for them. Every row of such a Wise ID that
   * would write is held (wise_write_outcome_pending). */
  readonly pendingWriteTags?: ReadonlyMap<string, readonly number[]>;
  /** Company name (invoice_info) and own bank-account lookups: identify a stored
   * PROJECT row on the counterpart bank as another own transfer (C5). Without
   * the name every same-key PROJECT row counts (fail closed). */
  readonly companyLegalName?: string;
  readonly bankAccountLookups?: BankAccountLookups;
}

/** A row booked as an ordinary payment needs a client to be confirmable:
 * every row except an own-transfer candidate (whose client is the own company,
 * set by its inter_account command) and a row held for its counterpart. */
export function wiseRowNeedsClientResolution(decision: WiseTransferDecision | undefined): boolean {
  return decision === undefined || decision.externalPayment !== undefined;
}

export interface WiseProjectionOutput {
  /** One-to-one sibling assignments. Only these unchanged transactions can
   * explain another leg of the same identity when execution repeats the guard. */
  claimedLegs: Map<number, WiseRow>;
  commands: WiseImportCommand[];
  created: WiseCreatedEntry[];
  skipped: WiseSkippedEntry[];
  mainCommandKeysByRow: Map<number, string>;
  ownershipReviews: WiseTransferReview[];
  invoiceFixCandidates: WiseInvoiceDecision[];
  /** Info only: foreign invoices a EUR-funded row pays in full (reconciliation books the FX difference). */
  foreignInvoiceNotes: WiseForeignInvoiceNote[];
  /** Approved own transfers an existing journal already books: no command, no
   * write. Bound into the plan digest and re-checked once after the writes. */
  alreadyJournalized: WiseAlreadyJournalizedAssertion[];
  /** True when a fee row still needs booking but the fee dimension / Wise
   * client were not supplied: resolve them and project again. */
  feeResolutionRequired: boolean;
  /** Transfers and non-transfer fees that keep commands after the hold pass, with each pending
   * Wise leg and its proven coverage: execute re-checks exactly these. */
  holdCheckRows: WiseHoldCheckRow[];
  /** Rows released by acknowledged_journal_holds, with the journals the
   * acknowledgement exempts (info only, not a review). */
  acknowledgedHolds: WiseAcknowledgedJournalHold[];
  /** Transfer rows imported as ordinary payments (externalPayment) that
   * still create their row after the hold pass (info only, not a review). */
  transfersTreatedAsPayments: WiseTransferTreatedAsPayment[];
}

export interface WiseHoldCheckLeg {
  readonly leg: WiseLeg;
  readonly coverage: number[];
}

export interface WiseHoldCheckRow {
  readonly nonTransferFee?: { legId: string; mainJournalIds: number[] };
  readonly row_index: number;
  readonly wise_id: string;
  readonly legs: { readonly main?: WiseHoldCheckLeg; readonly fee?: WiseHoldCheckLeg };
  readonly acknowledged_ids?: number[];
  /** G1: journals another row of the statement owns (mapped to another Wise ID,
   * or that row's Lane B candidate moving its amount its way); never this
   * transfer's booking. Execute skips them as the plan did. */
  readonly claimed_by_other_rows?: number[];
}

// Inter-account route for Wise review rows: merged tool (registered on every
// profile) first, granular tool as the standard/full alternative.
const WISE_INTER_ACCOUNT_ROUTE =
  "preview it with reconcile_bank_transactions mode 'inter_account_dry_run' (reconcile_inter_account_transfers on the standard/full profile) and run mode 'execute_inter_account' with that preview's plan_handle only for the actions the user approved; a row the preview leaves out (e.g. a foreign-currency leg without EUR base evidence) still needs its counterpart or rate resolved, or manual booking";
const WISE_TRANSFER_CROSS_CURRENCY_REASON =
  `Wise transfer is not a same-currency EUR movement, so its booked amount is not the base EUR the counterpart bank account records. The row is imported unconfirmed; ${WISE_INTER_ACCOUNT_ROUTE}.`;
const WISE_JOURNAL_HOLD_RELEASE =
  "Use acknowledged_journal_holds [{ wise_id, journal_ids: <required_acknowledgement_ids> }] only when the owner confirms every one of those journals is a different movement: the row is then created as a new transaction under its reviewed treatment (an own-account transfer is confirmed against its counterpart account; a third-party payment in not_own_transfer_ids stays PROJECT for later reconciliation).";
const WISE_TRANSFER_JOURNAL_AMBIGUOUS_REASON =
  `A same-amount journal on the Wise account within one day of this Wise transfer cannot be told apart from this transfer (ambiguous or differently labelled). The row and its fee are not imported. First check whether a candidate journal IS this transfer (likely when date and amount agree): then re-run with journalized_transfer_ids [{ wise_id, journal_id }] to record it as already journalized (validated; the journal needs a document number). ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_TRANSFER_LEG_WINDOW_REASON =
  `A same-amount journal between these two accounts is dated more than one day but at most two business days from this Wise transfer (e.g. booked on the Friday of a Friday → Monday transfer). It may be this transfer booked on the other leg's day, or a different transfer, so the row and its fee are not imported. If the journal IS this transfer, nothing needs booking (give it a document number and re-run with journalized_transfer_ids [{ wise_id, journal_id }] to record it). ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_TRANSFER_POSTED_NEARBY_REASON =
  `A journal on the Wise account already moves this amount in this direction more than one day away (up to 7 days) from this Wise transfer, outside the one-day and two-business-day windows (e.g. the transfer booked by hand on the day the money left the other bank before a long weekend or public holiday, or the Wise side entered by hand). It may be this transfer, so the row and its fee are not imported and nothing is booked again. If the journal IS this transfer, give it this Wise transfer's ID as its document number (e.g. ${"`"}TRANSFER-123${"`"}) and re-run with journalized_transfer_ids [{ wise_id, journal_id }] to record it: later imports then skip the row as already booked. A bank row's registration journal cannot take a document number, so a Wise row entered by hand stays held on later imports. ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_TRANSFER_FEE_DIFFERS_REASON =
  `A journal already moves a slightly different amount between this Wise account and the other bank account in this direction, so it may be this transfer booked from the other bank's statement, with a fee taken on the way. The row and its fee are not imported and nothing is booked again. Compare both bank statements. If the journal IS this transfer, do not acknowledge it. After the owner approves and names the fee account, book it once as one journal dated as this Wise transfer, with its ID as the document number, moving each bank account's own statement amount and the difference to the fee account: a journal made by hand is corrected (invalidate_journal, update_journal, confirm_journal); a bank row's registration journal cannot be edited, so run invalidate_transaction on that row, create and confirm the new journal, then delete the row. Later imports then find the Wise row booked. Importing the other bank's statement again may bring its deleted row back for review: then book nothing and delete it again. ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_TRANSFER_JOURNAL_INCONSISTENT_REASON =
  "A journal labelled with this Wise transfer's ID already exists, but it is not the journal that books this row's amount (gross, or net of a fee the journal also books) in this row's direction. The transfer may already be booked, so the row and its fee are not imported. Correct or remove the labelled journal, then re-run the preview.";
const WISE_LEGACY_LEG_AMBIGUOUS_REASON =
  "A bank row stored by an older release under this plain Wise ID (before split-leg tags and the currency fix) could be any of several legs of this ID, so which leg is still missing cannot be told. This leg and its fee are not imported; compare the stored row with the Wise statement and book the missing leg manually.";
const WISE_STORED_LEG_DIRECTION_MISMATCH_REASON =
  "A bank row stored under this Wise ID moves money in the other direction, so it is not this leg. This leg and its fee are not imported; compare the stored row with the Wise statement and book the missing leg manually.";
const WISE_TRANSFER_MAPPING_REJECTED_REASON =
  "The journalized_transfer_ids mapping for this Wise transfer was not accepted, so the row resolves as if unmapped: it may still be skipped as already journalized, imported, or held for review (not imported); see this row's own result. Check the mapping. Rejected because";
const WISE_TRANSFER_MAPPING_UNUSED_REASON =
  "This journalized_transfer_ids mapping was not used:";
const WISE_UNTAGGED_LEDGER_MATCH_REASON =
  "A bank row without a WISE: identity tag, already stored on this Wise account, has the same date, amount and currency. It may be this movement entered by hand. Advisory only: the row is still imported; if it duplicates the stored row, remove one of them.";
const WISE_UNTAGGED_LEDGER_MATCH_TRANSFER_REASON =
  "A bank row without a WISE: identity tag, already stored on this Wise account, has the same date, amount and currency as this transfer. It may be this transfer entered by hand, so the row and its fee are not imported. If the stored row is this transfer, nothing is left to do; otherwise book the transfer with the owner.";
const WISE_TRANSFER_JOURNAL_EXISTING_ELSEWHERE_REASON =
  `A registered journal already moves this amount on the Wise account within one day of this transfer (or may, for a journal of several Wise postings). The row and its fee are not imported. First check whether one of those journals IS this transfer: then its principal is already booked (an inter-account journal can be recorded with journalized_transfer_ids), but its fee is booked only when a journal in fee_leg_journal_ids books it (otherwise see unbooked_fee). ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_WRITE_OUTCOME_PENDING_REASON = (transactionIds: readonly number[]): string =>
  `An earlier import in this server session wrote this Wise movement with an unknown outcome (the answer was lost)${transactionIds.length > 0 ? `: transaction ${transactionIds.join(", ")}` : ""}, and e-arveldaja does not list it yet (its lists can lag a write). The write may have been applied, so the row is not imported again. ` +
  "Nothing to do if it was: the hold clears by itself once the transaction is listed (a later preview then skips the row as already imported). " +
  `${transactionIds.length > 0 ? "If it was not applied, delete the transaction (or check that it is gone): a read showing it deleted, VOID or missing clears the hold." : "No transaction id came back, so only a listed row of this Wise ID or a server restart clears the hold; compare the Wise account with the statement first."} Never retry the write by hand.`;
const WISE_FEE_BOOKED_NEARBY_REASON =
  `A journal on the Wise account already moves this transfer's fee (a fee-only journal), or the transfer together with its fee (one combined journal), up to 7 days from this Wise transfer. It may be this transfer's fee booked by hand, so the row and its fee are not imported and nothing is booked again. If a journal in fee_leg_journal_ids books this fee, the fee is done; the principal still needs its own booking or proof. ${WISE_JOURNAL_HOLD_RELEASE}`;
const WISE_EXACT_LABEL_POSSIBLE_DOUBLE_BOOKING_REASON = (journalId: number, releasable: boolean): string =>
  `Journal ${journalId} (journal_id) is labelled with this Wise ID and books this movement on the Wise account, but another booking of the same amount in the same direction within one day is also on the Wise account (candidate_journal_ids, ledger_transaction_ids), so the movement may be booked twice. The row and its fee are not imported. Check them with the owner: if one also books this movement, remove the duplicate booking (after approval) and re-run the preview. ${releasable
    ? `Only if the owner confirms every journal in required_acknowledgement_ids is a different movement, re-run with acknowledged_journal_holds [{ wise_id, journal_ids: <required_acknowledgement_ids> }]: the row is then recorded as already journalized by journal ${journalId} (nothing is created).`
    : "A stored bank row in ledger_transaction_ids has no registration journal among them, so this hold cannot be acknowledged: delete or correct that row with the owner, then re-run the preview."}`;
const WISE_TRANSFER_ALREADY_IMPORTED_REASON =
  `This Wise transfer was already imported by an earlier run, so confirm_own_transfer_ids does not act on it. If the existing bank transaction is already CONFIRMED, nothing is left to do; if it is still unconfirmed (PROJECT), ${WISE_INTER_ACCOUNT_ROUTE}.`;

/** The distinct ids of `lists`, ascending. */
const WISE_FX_RATE_UNAVAILABLE_REASON = (currency: string, date: string, code: string, splitLegs: boolean, ownTransfer: boolean): string =>
  `No ECB reference rate for ${currency} on ${date} (${code}). e-arveldaja needs an exchange rate for a non-EUR bank row and the import never guesses one, so this row and its fee are not imported` +
  (splitLegs ? "; every leg of this Wise ID (the conversion's other leg too) is held with it, so the movement is never booked half-way" : "") +
  ". Re-run the dry run later (the ECB publishes a business day's rate that afternoon); for a currency the ECB does not publish, book the row manually with its rate." +
  (ownTransfer ? " As an own transfer in another currency it is then created unconfirmed, for reconcile_inter_account_transfers." : "");

/** EUR base of a foreign amount at an ECB rate (FOREIGN units per 1 EUR):
 * round(amount / rate, 2) half-up in exact decimal arithmetic, as the API
 * computes base_amount (binary floats misround half cents: 2.01 / 1.2). */
export function eurAmountAtRate(amount: number, rate: string): number {
  const [whole = "", fraction = ""] = rate.split(".");
  const rateUnits = BigInt(`${whole}${fraction}`);
  const amountCents = BigInt(Math.round(Math.abs(amount) * 100));
  if (rateUnits <= 0n) throw new Error(`ECB rate must be positive: ${rate}`);
  // eur cents = amountCents * 10^scale / rateUnits, half-up.
  const numerator = amountCents * 10n ** BigInt(fraction.length);
  const cents = (2n * numerator + rateUnits) / (2n * rateUnits);
  return (amount < 0 ? -1 : 1) * Number(cents) / 100;
}

export function sortedUniqueIds(...lists: readonly Iterable<number>[]): number[] {
  return [...new Set(lists.flatMap(list => [...list]))].sort((left, right) => left - right);
}

const cents = (value: number): number => Math.round(value * 100);

/**
 * Whether `journal` is labelled with this Wise transfer's ID (bare or as
 * WISE:{id}), by the shared journal document-reference key contract. Amount
 * plays no part: an exact-reference journal is this transfer's identity
 * whatever it books.
 */
export function journalLabelledWithWiseId(journal: Journal, wiseId: string): boolean {
  const keys = journalDocumentReferenceKeys(journal.document_number);
  return [wiseId, `WISE:${wiseId}`].some(reference => {
    const key = bankReferenceLookupKey(reference);
    return key !== undefined && keys.includes(key);
  });
}

/** A label shaped like a Wise ID (TRANSFER-123, CARD_TRANSACTION-9001). */
const WISE_ID_SHAPED_LABEL = /^[A-Z]+(?:_[A-Z]+)*-\d+$/;

/**
 * Signed net (D +, C −) in base EUR cents that `journal` posts on
 * `dimensionId`, or `undefined` when a posting there cannot show its EUR
 * amount (foreign currency without a base amount, or a missing / non-finite
 * amount) or has no side.
 */
export function dimensionNetEurCents(journal: Journal, dimensionId: number): number | undefined {
  let net = 0;
  for (const posting of journal.postings ?? []) {
    if (posting.is_deleted || posting.accounts_dimensions_id !== dimensionId) continue;
    const currency = (posting.cl_currencies_id ?? journal.cl_currencies_id ?? "EUR").toUpperCase();
    if ((posting.base_amount == null && currency !== "EUR") || (posting.type !== "D" && posting.type !== "C")) return undefined;
    const eur = posting.base_amount ?? posting.amount;
    if (!Number.isFinite(eur)) return undefined;
    net += (posting.type === "D" ? 1 : -1) * Math.round(eur * 100);
  }
  return net;
}

/** Whether two ISO dates are at most `days` apart; an unreadable date is near
 * anything (fails closed for a uniqueness check). */
function withinDays(left: string | undefined, right: string | undefined, days: number): boolean {
  const day = (value: string | undefined) => /^\d{4}-\d{2}-\d{2}/.test(value ?? "") ? toUtcDay(value!) : NaN;
  const gap = Math.abs(day(left) - day(right));
  return !Number.isFinite(gap) || gap <= days * 86400000;
}

/** Whether two ISO dates are within the Wise same-movement window (one day). */
export function withinOneDay(left: string | undefined, right: string | undefined): boolean {
  return withinDays(left, right, WISE_SAME_MOVEMENT_WINDOW_DAYS);
}

/** Keep the exact token for positive matches. Fold aliases only to stop a
 * write, never to claim an existing transaction as a successful import. */
function parseWiseTag(description?: string | null) {
  const token = lenientWiseTag(description);
  if (!token) return undefined;
  const id = token.id;
  const kind = token.fee ? "fee" : "main";
  const tag = "WISE:" + (kind === "fee" ? "FEE:" : "") + id;
  return { id, kind, tag, exact: token.match === tag };
}

/**
 * The row's Reference with any owner-reviewed marker removed: what the draft
 * stores and what the payroll purpose question reads (Astra high N2), so a
 * reference that is only the marker counts as no reference.
 */
export function wiseStoredReference(row: Pick<WiseRow, "reference">): string | undefined {
  return storedReferenceText(row.reference ?? "") || undefined;
}

/**
 * The CSV / activity Reference as the draft stores it: statement free text loses the owner-reviewed marker, every
 * owner-answer token (astra r2: external text never supplies the answer) and importer-marker text (astra r2, B3:
 * so an over-cap reference can always be woven and its stored prefix shows the cut).
 */
function storedReferenceText(raw: string): string {
  return withoutOwnerAnswerTokens(withoutImporterMarkerText(withoutReviewedMarker(raw)));
}

/** The row's Reference as read and as stored (owner-reviewed marker removed, as `ref_number` is). */
function rowReferences(row: WiseRow): string[] {
  const raw = row.reference ?? "";
  const stored = storedReferenceText(raw);
  return stored === raw ? [raw] : [raw, stored];
}

export function wiseTag(description?: string | null): string | undefined {
  return exactWiseTag(description);
}

/** Whether a stored description tag is `prefix` (e.g. `WISE:{id}`) itself or
 * `prefix` with a generated split-leg suffix (`:CUR` or `:CUR-n`); a suffixed
 * tag also gives its currency. Any other continuation is a distinct ID. */
export const matchWiseLegTag = wiseLegTagMatch;

/** Unlabelled registration of a distinct, confirmed Wise payment. Do not
 * discard uncertain tags, ambiguous registrations or contradictory amounts. */
export function otherWiseRegistration(journal: Journal, row: WiseRow, dimension: number,
  transactions: readonly Transaction[], journals: readonly Journal[]): boolean {
  if (journal.operation_type !== "TRANSACTION" || !journal.registered || journal.is_deleted ||
      !journal.operations_id || normalizeReference(journal.document_number)) return false;
  const sources = transactions.filter(tx => tx.id === journal.operations_id && isNonVoidTransaction(tx));
  const tx = sources[0];
  if (sources.length !== 1 || !tx || tx.status !== "CONFIRMED" || tx.accounts_dimensions_id !== dimension ||
      tx.date !== journal.effective_date || (tx.cl_currencies_id ?? "EUR") !== "EUR" || !(tx.amount > 0)) return false;
  const tag = registrationWiseTag(tx.description);
  const id = tag?.id;
  if (!id || id === row.id.trim().toUpperCase() || wiseActivityConflictKey(row.id) === id ||
      rowReferences(row).some(reference => normalizeReference(reference) === normalizeReference(id))) return false;
  const direction = wiseDirectionMarker(tx.description, { caseSensitive: true });
  if (!direction || (tag?.fee && direction !== "OUT")) return false;
  return journals.filter(j => j.operation_type === "TRANSACTION" && j.operations_id === tx.id && !j.is_deleted).length === 1 &&
    dimensionNetEurCents(journal, dimension) === (direction === "IN" ? 1 : -1) * Math.round(tx.amount * 100);
}

/** The bank-posting duplicate scan (injected: the guard module imports this one). */
export type DuplicatePostingFinder = typeof findDuplicatePostingsInJournals;

/**
 * G1: journals that may already book an own transfer's Wise leg further away
 * than the Lane B windows. The bank-posting duplicate scan
 * (`bank_posting_duplicate_scan`: ±DUPLICATE_SCAN_WINDOW_DAYS, registered
 * journals, same direction, the row's gross or net-of-fee EUR amount to the
 * cent like the ±1 day band, or an unvalued posting) on the Wise account,
 * beyond ±WISE_SIDE_JOURNAL_WINDOW_DAYS (the Wise-side hold
 * pass, wiseLegEvidence, decides that band); journals `skip` names (labelled
 * with another Wise ID, another stored Wise row's registration) book another
 * movement. The plan and the execute recheck both call it, so the dry run
 * holds exactly what execute would refuse.
 */
export function wiseTransferPostedNearby(
  findDuplicatePostings: DuplicatePostingFinder,
  journals: Journal[],
  query: { accountId: number | undefined; dimensionId: number; amounts: readonly number[]; date: string; direction: "IN" | "OUT" },
  skip: (journal: Journal) => boolean,
): number[] {
  const accountId = query.accountId;
  // Fail closed: without the account the scan cannot rule anything out.
  if (accountId === undefined) throw new Error(`The Wise account of dimension ${query.dimensionId} was not found; the duplicate posting scan cannot run.`);
  const byId = new Map(journals.map(journal => [journal.id, journal]));
  return sortedUniqueIds(query.amounts.flatMap(amount => findDuplicatePostings(journals, {
    accountId, dimensionId: query.dimensionId, amount, date: query.date,
    direction: query.direction === "IN" ? "D" : "C",
  }, { amountTolerance: 0 }).filter(suspect => suspect.day_distance > WISE_SIDE_JOURNAL_WINDOW_DAYS).map(suspect => suspect.journal_id).filter(id => {
    const journal = byId.get(id);
    return journal !== undefined && !skip(journal);
  })));
}

/**
 * Journals that may already book an own transfer from its other bank at that
 * side's amount, because a fee was taken on the way (100.00 left the bank,
 * 97.00 reached Wise): {@link feeDifferingTransferJournals}. `skip` as in
 * {@link wiseTransferPostedNearby}; the plan and the execute recheck both call it.
 */
export function wiseTransferFeeDiffering(
  journals: readonly Journal[], transactions: readonly Transaction[],
  query: { dimensionId: number; targetDimensionId: number; amounts: readonly number[]; date: string; direction: "IN" | "OUT" },
  skip: (journal: Journal) => boolean,
): number[] {
  const registersWiseRow = journalRegistersRowOn(query.dimensionId, transactions);
  return sortedUniqueIds(feeDifferingTransferJournals(journals, {
    dimensionId: query.dimensionId, targetDim: query.targetDimensionId, amountsEur: query.amounts, date: query.date,
    direction: query.direction === "IN" ? "incoming" : "outgoing", maxGap: WISE_LANE_B_GAP_DAYS,
  }, journal => registersWiseRow(journal) || skip(journal)));
}

/** Wise IDs and references a journal label could name: the statement's rows
 * and the WISE: tags already stored. */
export function knownWiseLabelsFor(allRows: readonly WiseRow[], existingTx: readonly Transaction[]): string[] {
  return [...new Set([
    ...allRows.flatMap(row => [row.id, ...rowReferences(row)]),
    ...existingTx.flatMap(tx => { const tag = wiseTag(tx.description); return tag === undefined ? [] : wiseTagIdPart(tag); }),
  ].filter(label => normalizeReference(label) !== ""))];
}

/** The fee reference the import generates for one leg (`legId` = the row's
 * ID, or ID:<CCY>[-n] for a split leg): its fee row's tag and the label a
 * hand-booked fee journal is told to carry. */
export function wiseFeeDocumentNumber(legId: string): string {
  return `WISE:FEE:${legId}`;
}

/** Whether `journal` carries a fee label of this row's transfer in this
 * leg's currency: `WISE:FEE:<id>`, or `WISE:FEE:<id>:<CCY>` / `:<CCY>-<n>`
 * with any `n`. Split-leg numbers depend on the export's row order and
 * contents, so such a journal may book this leg's fee whatever its number
 * (Astra verify3 M2); another currency's suffix is another leg. */
export function labelledAsSameTransferFee(journal: Journal, row: WiseRow): boolean {
  const label = normalizeReference(journal.document_number).toUpperCase();
  return matchesWiseLegIdentity(label, row, "fee");
}

/** Split numbering depends on the export. An unsuffixed tag cannot prove
 * another movement, and the suffix currency always describes the main leg. */
export function matchesWiseLegIdentity(tag: string, row: WiseRow, kind: "main" | "fee"): boolean {
  const match = matchWiseLegTag(tag.toUpperCase(), `WISE:${kind === "fee" ? "FEE:" : ""}${row.id.toUpperCase()}`);
  return match !== undefined && (match.suffixCurrency === undefined || match.suffixCurrency === bookedCurrencyForWiseRow(row));
}

/** Match conservatively in both preview and execution. Legacy unsuffixed
 * non-EUR main rows of another currency are a separate balance, even when
 * that leg is absent from a partial export. Fee currency alone proves less. */
export function conflictsWithWiseLeg(tx: Transaction, row: WiseRow, kind: "main" | "fee", sibling?: WiseRow): boolean {
  const token = parseWiseTag(tx.description);
  if (token?.kind !== kind) return false;
  const { id, tag } = token;
  if (!matchesWiseLegIdentity(tag, row, kind)) {
    // A genuine suffix of another currency identifies a different leg.
    const alias = wiseActivityConflictKey(id);
    return alias !== undefined && alias === wiseActivityConflictKey(row.id) && !matchWiseLegTag(id.toUpperCase(), row.id.toUpperCase());
  }
  if (sibling?.id === row.id && sibling.rowIndex !== row.rowIndex) return false;
  return !(kind === "main" && token.exact && id === row.id &&
    /^[A-Z]{3}$/.test(tx.cl_currencies_id ?? "") && tx.cl_currencies_id !== "EUR" &&
    tx.cl_currencies_id !== bookedCurrencyForWiseRow(row));
}

/** Whether `journal` is labelled with a Wise ID other than this row's. A fee
 * label of this transfer in this leg's currency is never "another movement"
 * (Astra verify M2). */
export function labelledWithOtherWiseId(journal: Journal, row: WiseRow, knownWiseLabels: readonly string[]): boolean {
  const label = normalizeReference(journal.document_number);
  const references = rowReferences(row);
  if (label === "" || journalLabelledWithWiseId(journal, row.id) || references.some(reference => label === normalizeReference(reference))) return false;
  if (labelledAsSameTransferFee(journal, row)) return false;
  return startsWithWiseTag(label, false) || WISE_ID_SHAPED_LABEL.test(label) ||
    knownWiseLabels.some(other => other !== row.id && !references.includes(other) && journalLabelledWithWiseId(journal, other));
}

/** One live posting on the Wise account dimension. */
interface WiseSidePosting {
  /** D +1, C −1; 0 when the posting carries no side or no readable amount. */
  readonly sign: 1 | -1 | 0;
  readonly currency: string;
  readonly nominalCents: number;
  /** Base EUR cents; undefined for a foreign posting without a base amount. */
  readonly eurCents: number | undefined;
}

interface WiseSideJournal {
  readonly journal: Journal;
  readonly postings: readonly WiseSidePosting[];
}

/** Registered, live journals with at least one live posting on the Wise
 * dimension, bucketed by effective date. One index per journal snapshot. */
export interface WiseSideJournalIndex {
  readonly byDay: ReadonlyMap<string, readonly WiseSideJournal[]>;
  /** Journals whose date cannot be read: near every leg. */
  readonly undated: readonly WiseSideJournal[];
  readonly all: readonly WiseSideJournal[];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

export function buildWiseSideJournalIndex(journals: readonly Journal[], wiseDim: number): WiseSideJournalIndex {
  const byDay = new Map<string, WiseSideJournal[]>();
  const undated: WiseSideJournal[] = [];
  const all: WiseSideJournal[] = [];
  for (const journal of journals) {
    if (journal.registered !== true || journal.is_deleted === true || journal.id === undefined) continue;
    const postings = (journal.postings ?? []).flatMap((posting): WiseSidePosting[] => {
      if (posting.is_deleted || posting.accounts_dimensions_id !== wiseDim) return [];
      const currency = (posting.cl_currencies_id ?? journal.cl_currencies_id ?? "EUR").toUpperCase();
      // A missing or non-finite amount cannot be compared: no side, so the
      // journal is uncertain evidence.
      const readable = Number.isFinite(posting.amount) && (posting.base_amount == null || Number.isFinite(posting.base_amount));
      if (!readable) return [{ sign: 0, currency, nominalCents: 0, eurCents: undefined }];
      return [{
        sign: posting.type === "D" ? 1 : posting.type === "C" ? -1 : 0,
        currency,
        nominalCents: Math.round(posting.amount * 100),
        eurCents: posting.base_amount != null ? Math.round(posting.base_amount * 100)
          : currency === "EUR" ? Math.round(posting.amount * 100) : undefined,
      }];
    });
    if (postings.length === 0) continue;
    const entry = { journal, postings };
    all.push(entry);
    if (ISO_DAY.test(journal.effective_date ?? "")) {
      const day = journal.effective_date.slice(0, 10);
      byDay.set(day, [...(byDay.get(day) ?? []), entry]);
    } else {
      undated.push(entry);
    }
  }
  return { byDay, undated, all };
}

export function journalClaimsActivityId(journal: Journal, wiseId: string): boolean {
  const label = journal.document_number?.trim().replace(/^BANK:\s*/i, "") ?? "";
  return wiseActivityConflictKey(label) === wiseId || journalLabelledWithWiseId(journal, wiseId);
}

// Fileless verification cannot distinguish two movements from a document
// number like INV-123. Only exclude the exact journal that proves coverage.
// Any other label for this resource (including fees and split legs) conflicts
// even outside the amount/date window used for unlabelled movements.
// `released`: registration journals of rows the owner named in
// not_duplicate_of (never one claiming this Wise ID; the caller checks).
export function activityJournalConflict(
  command: MainCreateCommand | WiseAlreadyJournalizedAssertion,
  journals: readonly Journal[],
  index: WiseSideJournalIndex,
  dimension: number,
  released: ReadonlySet<Journal> = new Set(),
): { readonly journalIds: readonly number[] } | undefined {
  const covered = "existing_journal_id" in command
    ? journals.find(journal => !journal.is_deleted && journal.id === command.existing_journal_id)
    : undefined;
  let conflict = "existing_journal_id" in command && (!covered || covered.effective_date !== command.date ||
      dimensionNetEurCents(covered, dimension) !== (command.source_direction === "IN" ? 1 : -1) * cents(command.booked_amount));
  const ids = new Set<number>();
  if (conflict && covered?.id !== undefined) ids.add(covered.id);
  for (const journal of journals) {
    if (journal.is_deleted || journal === covered) continue;
    if (journalClaimsActivityId(journal, command.wise_id)) {
      conflict = true;
      if (journal.id !== undefined) ids.add(journal.id);
      continue;
    }
    if (released.has(journal)) continue;
    // The indexed evidence below omits journals without a record ID.
    if (journal.id === undefined && journal.registered && withinDays(journal.effective_date, command.date, WISE_SIDE_JOURNAL_WINDOW_DAYS) &&
        journal.postings?.some(p => !p.is_deleted && p.accounts_dimensions_id === dimension)) conflict = true;
  }
  const evidence = wiseLegEvidence(index, {
    date: command.date, direction: command.source_direction, currency: command.booked_currency, amounts: [command.booked_amount],
  }, journal => journal === covered || (released.has(journal) && !journalClaimsActivityId(journal, command.wise_id)));
  for (const id of [...evidence.certain, ...evidence.uncertain]) { conflict = true; ids.add(id); }
  return conflict ? { journalIds: sortedUniqueIds(ids) } : undefined;
}

/** A pending Wise bank leg of a statement row: its main movement (gross, and
 * net of a same-currency fee) or its fee (always outgoing). */
export interface WiseLeg {
  readonly date: string;
  readonly direction: "IN" | "OUT";
  readonly currency: string;
  readonly amounts: readonly number[];
}

function wiseMainLeg(row: WiseRow): WiseLeg | undefined {
  const direction = sourceDirectionForWiseDirection(row.direction);
  if (!direction) return undefined;
  return {
    date: wiseRowDate(row),
    direction,
    currency: bookedCurrencyForWiseRow(row),
    amounts: wiseRowAmounts(row),
  };
}

function wiseFeeLeg(row: WiseRow): WiseLeg | undefined {
  const fee = bookedFeeAmountForWiseRow(row);
  if (!(fee > 0)) return undefined;
  return {
    date: wiseRowDate(row),
    direction: "OUT",
    currency: bookedFeeCurrencyForWiseRow(row, bookedCurrencyForWiseRow(row)),
    amounts: [fee],
  };
}

/**
 * Journals on the Wise account that may book `leg` (±`windowDays`, default
 * ±1 day; journals `skip` names, e.g. labelled with another Wise ID, are left out).
 * Certain: the journal's Wise postings in total, or any single one, move one
 * of the leg's amounts in its direction (base EUR for an EUR leg, else the
 * nominal in the leg's currency). Uncertain: a composite journal (≥2 Wise
 * postings, one in the leg's direction) whose same-direction postings cannot
 * be shown to stay below the leg, or a lone same-direction posting with no
 * shared currency. Opposite-direction-only or different amounts: no evidence.
 */
export function wiseLegEvidence(
  index: WiseSideJournalIndex,
  leg: WiseLeg,
  skip: (journal: Journal) => boolean,
  windowDays: number = WISE_SIDE_JOURNAL_WINDOW_DAYS,
): { certain: number[]; uncertain: number[] } {
  const dir = leg.direction === "IN" ? 1 : -1;
  const legCents = leg.amounts.map(amount => Math.round(amount * 100));
  const comparable = (posting: WiseSidePosting): number | undefined =>
    leg.currency === "EUR" ? posting.eurCents : posting.currency === leg.currency ? posting.nominalCents : undefined;
  let nearby: readonly WiseSideJournal[];
  if (ISO_DAY.test(leg.date)) {
    const day = toUtcDay(leg.date);
    nearby = [
      ...Array.from({ length: 2 * windowDays + 1 }, (_, i) => i - windowDays).flatMap(offset => index.byDay.get(new Date(day + offset * 86400000).toISOString().slice(0, 10)) ?? []),
      ...index.undated,
    ];
  } else {
    nearby = index.all;
  }
  const certain = new Set<number>();
  const uncertain = new Set<number>();
  for (const { journal, postings } of nearby) {
    if (skip(journal)) continue;
    // A Wise posting without a side cannot be ruled out either way.
    if (postings.some(posting => posting.sign === 0)) {
      uncertain.add(journal.id!);
      continue;
    }
    const values = postings.map(comparable);
    const total = values.every(value => value !== undefined)
      ? postings.reduce((sum, posting, i) => sum + posting.sign * values[i]!, 0)
      : undefined;
    const single = postings.some((posting, i) => posting.sign === dir && values[i] !== undefined && legCents.includes(values[i]!));
    if (single || (total !== undefined && legCents.includes(dir * total))) {
      certain.add(journal.id!);
      continue;
    }
    const sameDirection = postings.filter(posting => posting.sign === dir);
    if (sameDirection.length === 0) continue;
    if (postings.length >= 2) {
      const sameValues = sameDirection.map(comparable);
      const shownBelow = sameValues.every(value => value !== undefined) &&
        sameValues.reduce<number>((sum, value) => sum + value!, 0) < Math.min(...legCents);
      if (!shownBelow) uncertain.add(journal.id!);
    } else if (comparable(sameDirection[0]!) === undefined) {
      uncertain.add(journal.id!);
    }
  }
  return { certain: sortedUniqueIds(certain), uncertain: sortedUniqueIds(uncertain) };
}

/**
 * Astra high B2: a hand booking of this row's fee as far away as the principal
 * checks reach (±DUPLICATE_SCAN_WINDOW_DAYS): a journal whose Wise postings,
 * in total or singly, move the fee out (a fee-only journal), or move the
 * payment together with its fee in the row's direction (one combined journal,
 * e.g. D cost 100 + D fee 0.50 / C Wise 100.50). Only exact amounts count
 * (the wider uncertain shapes stay ±1 day, wiseLegEvidence); `skip` as there.
 * Evidence only: the caller holds the row for the owner, never treats it as
 * the booking.
 */
export function wiseFeeHandBookingEvidence(
  index: WiseSideJournalIndex,
  row: WiseRow,
  skip: (journal: Journal) => boolean,
): number[] {
  const feeLeg = wiseFeeLeg(row);
  if (feeLeg === undefined) return [];
  const mainLeg = wiseMainLeg(row);
  const combined = mainLeg === undefined ? undefined : wiseLegAmountNetOfFee(row, bookedAmountForWiseRow(row));
  const legs = combined === undefined ? [feeLeg] : [feeLeg, { ...mainLeg!, amounts: [combined] }];
  return sortedUniqueIds(...legs.map(leg => wiseLegEvidence(index, leg, skip, DUPLICATE_SCAN_WINDOW_DAYS).certain));
}

/** Lower-case letter/digit tokens of a free-text field. */
function textTokens(value: string | null | undefined): string[] {
  return (value ?? "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(token => token !== "");
}

/** Name tokens that identify no one: legal forms, payment and Wise words. */
const GENERIC_NAME_TOKENS = new Set([
  "as", "oü", "ou", "mtü", "fie", "ltd", "llc", "inc", "gmbh", "ab", "oy", "sa", "bv", "plc", "co", "com", "the", "and",
  "wise", "card", "payment", "transfer", "fee", "bank", "money", "kaardimakse", "makse", "ülekanne", "teenustasu",
]);

/**
 * Positive identity evidence that an untagged stored row IS this Wise row, not
 * only a same-date same-amount movement: its ref_number or description holds
 * the Wise ID's numeric part as a whole token, or the Wise counterparty name
 * (at least 3 characters beyond generic words) occurs as a whole-token run in
 * its bank_account_name or description. A structured ref_number that is
 * neither the Wise ID number nor the Wise reference contradicts it. Works on
 * the raw API strings (the projection never sees sandbox markers).
 */
function untaggedRowNamesWiseRow(row: WiseRow, tx: Transaction): boolean {
  const idNumber = row.id.match(/-(\d{6,})$/)?.[1];
  const ref = normalizeReference(tx.ref_number);
  const refIsIdNumber = idNumber !== undefined && textTokens(ref).includes(idNumber);
  // The row's reference as read, or as stored (owner-reviewed marker removed).
  if (ref !== "" && !refIsIdNumber &&
    !rowReferences(row).some(reference =>
      ref.toUpperCase() === normalizeReference(reference).toUpperCase())) return false;
  if (refIsIdNumber || (idNumber !== undefined && textTokens(tx.description).includes(idNumber))) return true;
  return storedRowNamesWiseCounterparty(row, tx);
}

/**
 * The Wise counterparty name (at least 3 characters beyond generic words)
 * occurs as a whole-token run in the stored row's bank_account_name or
 * description.
 */
export function storedRowNamesWiseCounterparty(row: WiseRow, tx: Transaction): boolean {
  const name = textTokens(counterpartyNameForWiseRow(row));
  if (name.filter(token => !GENERIC_NAME_TOKENS.has(token)).join("").length < 3) return false;
  return [tx.bank_account_name, tx.description].some(field => {
    const tokens = textTokens(field);
    return tokens.some((_token, start) => name.every((token, offset) => tokens[start + offset] === token));
  });
}

interface StoredWiseLeg {
  readonly tx: Transaction;
  readonly tag: string;
  /** Booked currency named by a WISE:{id}:{CUR} tag; undefined for a plain tag. */
  readonly suffixCurrency: string | undefined;
}

function mainLegValue(leg: WiseRow): { amount: number; currency: string } {
  return { amount: bookedAmountForWiseRow(leg), currency: bookedCurrencyForWiseRow(leg) };
}

function feeLegValue(leg: WiseRow): { amount: number; currency: string } | undefined {
  return bookedFeeAmountForWiseRow(leg) > 0
    ? { amount: bookedFeeAmountForWiseRow(leg), currency: bookedFeeCurrencyForWiseRow(leg, bookedCurrencyForWiseRow(leg)) }
    : undefined;
}

/** Split numbering is local to an export. Pair the stored main and fee
 * by their shared tag, then identify the source row by both amounts. Never
 * use the new CSV position to break a tie or reuse a stored suffix. */
function assignNumberedSplit(
  id: string, legs: WiseRow[], mains: StoredWiseLeg[], fees: StoredWiseLeg[],
  suffixes: Map<WiseRow, string>,
): Map<WiseRow, { main?: StoredWiseLeg; fee?: StoredWiseLeg }> | undefined {
  type Pair = { main?: StoredWiseLeg; fee?: StoredWiseLeg };
  const pairs = new Map<string, Pair>();
  const ids = new Set<number>();
  for (const kind of ["main", "fee"] as const) {
    const prefix = kind === "main" ? `WISE:${id}` : `WISE:FEE:${id}`;
    for (const entry of kind === "main" ? mains : fees) {
      const suffix = entry.tag.slice(prefix.length + 1);
      const pair = pairs.get(suffix) ?? {};
      if (pair[kind] || entry.tx.id === undefined || ids.has(entry.tx.id)) return;
      ids.add(entry.tx.id);
      pair[kind] = entry;
      pairs.set(suffix, pair);
    }
  }
  const matched = new Map<WiseRow, Pair>();
  const assigned = new Map<WiseRow, string>();
  for (const [suffix, pair] of pairs) {
    const candidates = legs.filter(leg => {
      if (pair.main && !storedLegMatches(pair.main, leg, mainLegValue(leg), legs.length, [], 1)) return false;
      const fee = feeLegValue(leg);
      return !pair.fee || (fee && storedLegMatches(pair.fee, leg, fee, legs.length, [], 1));
    });
    const [leg] = candidates;
    if (!leg || candidates.length !== 1 || matched.has(leg)) return;
    matched.set(leg, pair);
    assigned.set(leg, suffix);
  }
  const used = new Set(pairs.keys());
  for (const leg of legs) {
    if (assigned.has(leg)) continue;
    const currency = bookedCurrencyForWiseRow(leg);
    let suffix = suffixes.get(leg) ?? currency;
    for (let n = 1; used.has(suffix); n++) suffix = `${currency}-${n}`;
    assigned.set(leg, suffix);
    used.add(suffix);
  }
  for (const [leg, suffix] of assigned) {
    if (suffix) suffixes.set(leg, suffix);
    else suffixes.delete(leg); // Preserve the plain tag for its missing half.
  }
  return matched;
}

/** The other currency in the `[14 USD @ 1.1667]` note, written only on a converted row. */
function convertedToCurrency(tx: Transaction): string | undefined {
  return /\[\d+(?:\.\d+)? ([A-Z]{3}) @ \d+(?:\.\d+)?\]/.exec(tx.description ?? "")?.[1];
}

/** Whether a stored WISE-tagged row accounts for an exported leg, by matching
 * pass: 1 currency and amount; 2 currency; 3 (plain tag) amount only — rows
 * stored before the currency fix carry EUR; 4 (plain tag, several exported
 * legs) any leg, as the previous release booked the first one. A leg-suffixed
 * tag only ever matches a leg of its own booked currency. Passes 3 and 4 serve
 * only that EUR-stored legacy row, and only while no still-unclaimed exported
 * leg of the ID is in EUR: a row stored in another explicit currency is its own leg, so it never
 * hides a missing leg of a different currency. For a lone outgoing card leg,
 * check the stored conversion evidence before falling back to amount alone. */
function storedLegMatches(
  entry: StoredWiseLeg,
  leg: WiseRow,
  value: { amount: number; currency: string },
  exportedLegs: number,
  exportedCurrencies: readonly string[],
  pass: number,
): boolean {
  if (entry.suffixCurrency !== undefined && entry.suffixCurrency !== bookedCurrencyForWiseRow(leg)) return false;
  const storedCurrency = entry.tx.cl_currencies_id ?? "EUR";
  const sameCurrency = storedCurrency === value.currency;
  const sameAmount = Math.abs(entry.tx.amount! - value.amount) < 0.005;
  const legacyEurRow = entry.suffixCurrency === undefined && storedCurrency === "EUR" &&
    !exportedCurrencies.includes(storedCurrency);
  // Even a multi-row export can omit the EUR balance. Neither the amount
  // fallback nor the last remaining leg may override a different conversion.
  if (pass >= 3 && legacyEurRow && leg.id.startsWith("CARD_TRANSACTION-") &&
      entry.tag === wiseJournalLabel(leg.id) && sourceDirectionForWiseDirection(leg.direction) === "OUT") {
    const description = entry.tx.description ?? "";
    const converted = convertedToCurrency(entry.tx);
    const target = oppositeSideForWiseRow(leg);
    const marked = wiseDirectionMarker(description) !== undefined;
    if (marked && (converted || target.currency !== value.currency)) return false;
    // Older releases stored every currency as EUR. Their FX note names
    // the actual amount received by the merchant, not just its currency.
    if (converted && (converted === value.currency || !description.includes(`[${target.amount} ${target.currency} @ ${leg.exchangeRate}]`))) return false;
    // A long name, category or reference could have crowded out the FX note.
    if (!converted && description.length + ` [1 ${value.currency} @ 1]`.length > TRANSACTION_DESCRIPTION_MAX_LENGTH &&
        (marked || bankReferenceClipped(entry.tx))) return false;
  }
  switch (pass) {
    case 1: return sameCurrency && sameAmount;
    case 2: return sameCurrency;
    case 3: {
      if (!legacyEurRow || !sameAmount) return false;
      if (exportedLegs !== 1 || sourceDirectionForWiseDirection(leg.direction) !== "OUT") return true;
      return convertedToCurrency(entry.tx) !== value.currency;
    }
    default: return legacyEurRow && exportedLegs > 1;
  }
}

// Candidate selection only. The original conflict predicate still decides
// currency, split siblings and legacy aliases. Keep all lists in ledger order
// because the first conflict determines the transaction shown to the owner.
function indexWiseTransactions(transactions: readonly Transaction[], dimension: number, ids: Iterable<string>) {
  const exact = new Map<string, Transaction[]>();
  const legs = new Map<string, StoredWiseLeg[]>();
  const conflicts = new Map<string, Transaction[]>();
  const untagged = new Map<Transaction["date"], Transaction[]>();
  const conflictKey = (id: string) => wiseActivityConflictKey(id) ?? id.toUpperCase();
  // Only requested IDs need split and conflict candidates. Exact tags
  // still cover the whole ledger for fee and transfer checks.
  for (const id of ids) {
    legs.set(wiseJournalLabel(id), []);
    legs.set(wiseFeeDocumentNumber(id), []);
    conflicts.set(conflictKey(id), []);
  }
  function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const bucket = map.get(key);
    if (bucket) bucket.push(value);
    else map.set(key, [value]);
  }
  for (const tx of transactions) {
    if (tx.accounts_dimensions_id === dimension && tx.id !== undefined &&
        isNonVoidTransaction(tx) && !startsWithWiseTag(tx.description, true)) {
      append(untagged, tx.date, tx);
    }
    const token = parseWiseTag(tx.description);
    if (!token) continue;
    const key = conflictKey(token.id);
    conflicts.get(key)?.push(tx);
    const separator = token.id.lastIndexOf(":");
    if (separator >= 0) {
      const parent = conflictKey(token.id.slice(0, separator));
      if (parent !== key) conflicts.get(parent)?.push(tx);
    }
    if (!token.exact) continue;
    const { tag } = token;
    append(exact, tag, tx);
    legs.get(tag)?.push({ tx, tag, suffixCurrency: undefined });
    const prefix = tag.slice(0, tag.lastIndexOf(":"));
    const siblings = legs.get(prefix);
    if (siblings) {
      const match = matchWiseLegTag(tag, prefix);
      if (match) siblings.push({ tx, tag, ...match });
    }
  }
  return { exact, legs, untagged, conflictsFor: (id: string) => conflicts.get(conflictKey(id)) ?? [] };
}

export function projectWiseCommands(input: WiseProjectionInput): WiseProjectionOutput {
  const {
    eligible,
    allRows,
    accountsDimensionsId,
    accountDimensions,
    feeAccountDimensionsId,
    wiseClientId,
    existingTx,
    transferDecisions,
    postingDimensionsSnapshot,
    bankDimensionIds,
    journalSnapshot,
    createInterAccountGuard,
    findDuplicatePostings,
    approvedTransferIds,
    journalizedTransferIds = [],
    acknowledgedJournalHolds = [],
    counterpartOverrides = [],
    ownCompanyClientId,
    allPurchaseInvoices,
    clientResolutions,
    fxOutcomes,
    pendingWriteTags,
    companyLegalName,
    bankAccountLookups,
  } = input;
  const accounts_dimensions_id = accountsDimensionsId;
  const knownWiseLabels = knownWiseLabelsFor(allRows, existingTx);
  const acknowledgedIds = new Map(acknowledgedJournalHolds.map(hold => [hold.wise_id, new Set(hold.journal_ids)]));
  // Ambiguous rows whose acknowledgement covers every candidate: they go on
  // through the ordinary flow, and the hold pass releases them only when the
  // acknowledgement covers the row's full evidence (else this review holds).
  const pendingReleaseReviews = new Map<WiseRow, WiseTransferReview>();
  // The statement row each row-specific review belongs to. Split legs of one
  // Wise ID share row.id, so the review's wise_id cannot tell them apart.
  const reviewRows = new Map<WiseTransferReview, number>();
  const forRow = (row: WiseRow, review: WiseTransferReview): WiseTransferReview => {
    reviewRows.set(review, row.rowIndex);
    return review;
  };

  // The explicit direction marker a stored row carries, "?" when it has none.
  // Only the marker counts: the read-back `type` is unreliable (0.22.0 forced "C").
  const markedWiseDirection = (description?: string | null): "IN" | "OUT" | "?" => {
    const marked = wiseDirectionMarker(description);
    return marked === undefined ? "?" : (marked.toUpperCase() as "IN" | "OUT");
  };

  // Wise exports a card payment funded from two balances as two rows sharing
  // one ID (e.g. a USD-balance leg and a converted EUR leg carrying the fee).
  // Each is its own cash movement, so a split leg is identified by ID + booked
  // currency: WISE:{id}:{CUR} (WISE:FEE:{id}:{CUR} for its fee). A single-row
  // ID keeps the plain WISE:{id} tag.
  // The legs come from the whole statement (completed money movements of an
  // eligible ID, in file order), so a leg the date filter dropped still
  // counts: a stored row of that leg never stands in for the leg exported here.
  const legsById = new Map<string, WiseRow[]>();
  const eligibleByIndex = new Map(eligible.map(row => [row.rowIndex, row]));
  const eligibleIdSet = new Set(eligible.map(row => row.id));
  for (const candidate of allRows) {
    if (!eligibleIdSet.has(candidate.id)) continue;
    const row = eligibleByIndex.get(candidate.rowIndex) ?? (
      candidate.status === "COMPLETED" && sourceDirectionForWiseDirection(candidate.direction) !== undefined &&
      !(candidate.sourceAmount === 0 && candidate.targetAmount === 0) ? candidate : undefined);
    if (row !== undefined) legsById.set(row.id, [...(legsById.get(row.id) ?? []), row]);
  }
  // Eligible rows absent from allRows (callers that pass a narrower allRows).
  for (const row of eligible) {
    const legs = legsById.get(row.id) ?? [];
    if (!legs.includes(row)) legsById.set(row.id, [...legs, row]);
  }
  // Stored rows carrying an identity of an exported ID, plain or leg-suffixed.
  const storedIndex = indexWiseTransactions(existingTx, accounts_dimensions_id, legsById.keys());
  const seenWiseIds = new Set(storedIndex.exact.keys());
  const legSuffix = new Map<WiseRow, string>();
  const storedMainLegs = (id: string) => storedIndex.legs.get(wiseJournalLabel(id)) ?? [];
  const storedFeeLegs = (id: string) => storedIndex.legs.get(wiseFeeDocumentNumber(id)) ?? [];
  for (const [id, legs] of legsById) {
    const storedMain = storedMainLegs(id);
    const storedFee = storedFeeLegs(id);
    if (legs.length < 2) {
      // A lone exported leg whose ID already has a stored leg-suffixed tag, or a
      // stored row it does not match, is one leg of a split: tag it by currency
      // too, so the identity does not depend on which legs the export holds.
      const leg = legs[0]!;
      const stored = [...storedMain, ...storedFee];
      const split = stored.some(entry => entry.suffixCurrency !== undefined) ||
        (storedMain.length > 0 && !storedMain.some(entry => [1, 2, 3].some(pass => storedLegMatches(entry, leg, mainLegValue(leg), legs.length, [mainLegValue(leg).currency], pass))));
      if (!split) continue;
      const currency = bookedCurrencyForWiseRow(leg);
      const taken = new Set(stored.map(entry => entry.tag.slice(entry.tag.lastIndexOf(":") + 1)));
      let suffix = currency;
      for (let n = 1; taken.has(suffix); n++) suffix = `${currency}-${n}`;
      legSuffix.set(leg, suffix);
      continue;
    }
    for (const leg of legs) {
      const currency = bookedCurrencyForWiseRow(leg);
      const sameCurrency = legs.filter(other => bookedCurrencyForWiseRow(other) === currency);
      legSuffix.set(leg, sameCurrency.length > 1 ? `${currency}-${sameCurrency.indexOf(leg) + 1}` : currency);
    }
  }
  const legIdOf = (row: WiseRow): string => legSuffix.has(row) ? `${row.id}:${legSuffix.get(row)}` : row.id;
  const numberedIds = new Set<string>();
  const unresolvedSplits = new Set<string>();
  const claimedMainLegs = new Map<WiseRow, Transaction>();
  const claimedFeeLegs = new Map<WiseRow, Transaction>();
  for (const [id, legs] of legsById) {
    const mains = storedMainLegs(id);
    const fees = storedFeeLegs(id);
    if ([...mains, ...fees].some(entry => !Number.isFinite(entry.tx.amount))) {
      unresolvedSplits.add(id);
      continue;
    }
    // A one-row export cannot establish whether a different amount is
    // a legacy value or a missing sibling, even if its plain tag matches.
    const lone = legs.length === 1 ? legs[0] : undefined;
    const differentAmount = (entry: StoredWiseLeg, value: ReturnType<typeof feeLegValue>) =>
      lone && value && storedLegMatches(entry, lone, value, 1, [], 2) && !storedLegMatches(entry, lone, value, 1, [], 1);
    // Older releases stored incoming payments net of the target fee.
    const legacyNet = lone && sourceDirectionForWiseDirection(lone.direction) === "IN"
      ? wiseLegAmountNetOfFee(lone, bookedAmountForWiseRow(lone)) : undefined;
    const partialConflict = lone && (mains.some(entry => differentAmount(entry, mainLegValue(lone)) &&
      !(entry.suffixCurrency === undefined && entry.tx.amount === legacyNet)) ||
      fees.some(entry => differentAmount(entry, feeLegValue(lone))));
    if (new Set(legs.map(bookedCurrencyForWiseRow)).size === legs.length &&
        !partialConflict && ![...mains, ...fees].some(entry => entry.suffixCurrency && /-\d+$/.test(entry.tag))) continue;
    numberedIds.add(id);
    const assignments = assignNumberedSplit(id, legs, mains, fees, legSuffix);
    if (!assignments) {
      unresolvedSplits.add(id);
      continue;
    }
    for (const [leg, pair] of assignments) {
      if (pair.main) claimedMainLegs.set(leg, pair.main.tx);
      if (pair.fee) claimedFeeLegs.set(leg, pair.fee.tx);
    }
  }
  // Each stored row accounts for at most one exported leg of its ID, matched by
  // booked currency and amount whatever its tag form, so a one-leg export, a
  // reordered export and a ledger written by releases before split-leg tags
  // (which booked only the FIRST leg as WISE:{id} and the first fee-bearing
  // leg's fee as WISE:FEE:{id}) all resolve to the legs really missing.
  // A plain row whose amount-only / any-leg pass still fits several legs
  // cannot say which one it is: the ID's unclaimed legs go to review.
  const ambiguousLegacyIds = new Set<string>();
  const claimStoredLegs = (
    storedById: (id: string) => StoredWiseLeg[],
    value: (leg: WiseRow) => { amount: number; currency: string } | undefined,
    claimed: Map<WiseRow, Transaction>,
  ): void => {
    for (const [id, legs] of legsById) {
      if (numberedIds.has(id) || unresolvedSplits.has(id)) continue;
      const stored = storedById(id);
      // Leg-tagged rows (WISE:{id}:{CUR}) claim their legs first, then plain
      // rows run the passes against the legs left, whatever the ledger order.
      phases: for (const legTagged of [true, false]) {
        const open = new Set(stored.filter(entry => (entry.suffixCurrency !== undefined) === legTagged));
        for (let pass = 1; pass <= 4; pass++) {
          for (const entry of [...open]) {
            // Legs another stored row already accounts for are out of the EUR gate.
            const currencies = legs.filter(leg => !claimed.has(leg)).flatMap(leg => value(leg)?.currency ?? []);
            const candidates = legs.filter(candidate => {
              const candidateValue = value(candidate);
              // A plain EUR fee alone does not identify a foreign card leg.
              // Only use the pre-currency fallback alongside its plain EUR main.
              if (pass >= 3 && claimed === claimedFeeLegs && id.startsWith("CARD_TRANSACTION-") &&
                  sourceDirectionForWiseDirection(candidate.direction) === "OUT") {
                const main = claimedMainLegs.get(candidate);
                if (!main || wiseTag(main.description) !== wiseJournalLabel(id) || (main.cl_currencies_id ?? "EUR") !== "EUR") return false;
              }
              return !claimed.has(candidate) && candidateValue !== undefined &&
                storedLegMatches(entry, candidate, candidateValue, legs.length, currencies, pass);
            });
            if (candidates.length === 0) continue;
            // Before currencies and direction markers, a plain EUR row could
            // represent the USD leg instead. Check the remaining foreign legs
            // before a EUR match consumes it and leaves that USD leg to create.
            if (!legTagged && pass <= 2 && legs.length > 1 && id.startsWith("CARD_TRANSACTION-") &&
                (entry.tx.cl_currencies_id ?? "EUR") === "EUR" && !wiseDirectionMarker(entry.tx.description) &&
                legs.some(other => {
                  const amount = value(other);
                  return !claimed.has(other) && amount && amount.currency !== "EUR" &&
                    sourceDirectionForWiseDirection(other.direction) === "OUT" &&
                    storedLegMatches(entry, other, amount, 1, [], 3);
                })) {
              ambiguousLegacyIds.add(id);
              break phases;
            }
            // A same-currency row of another amount (pass 2) that fits several
            // legs cannot say which leg it is either.
            if (pass >= 2 && candidates.length > 1) {
              ambiguousLegacyIds.add(id);
              break phases;
            }
            claimed.set(candidates[0]!, entry.tx);
            open.delete(entry);
          }
        }
      }
    }
  };
  claimStoredLegs(storedMainLegs, mainLegValue, claimedMainLegs);
  claimStoredLegs(storedFeeLegs, feeLegValue, claimedFeeLegs);
  const claimedLegs = new Map<number, WiseRow>();
  for (const [leg, tx] of [...claimedMainLegs, ...claimedFeeLegs]) {
    if (tx.id !== undefined) claimedLegs.set(tx.id, leg);
  }
  const sourceRowOf = (tx: Transaction) => tx.id === undefined ? undefined : claimedLegs.get(tx.id);

  const created: WiseCreatedEntry[] = [];
  const skipped: WiseSkippedEntry[] = [];
  const commands: WiseImportCommand[] = [];
  const alreadyJournalized: WiseAlreadyJournalizedAssertion[] = [];
  const mainCommandKeysByRow = new Map<number, string>();
  const alreadyImportedApprovalReviews: WiseTransferReview[] = [];
  const unconfirmed: WiseTransferReview[] = [];
  const flagDraft = (wiseId: string, tx: Transaction | undefined) => {
    if (!tx || !isProjectTransaction(tx)) return;
    unconfirmed.push({ wise_id: wiseId, code: "wise_leg_unconfirmed", source_verified: false, target_verified: false,
      approval_required: false, ledger_transaction_ids: tx.id === undefined ? [] : [tx.id],
      reason: `Stored Wise transaction ${tx.id ?? "(unknown ID)"} is still a draft. Check its booking and confirmation with the owner before retrying. No duplicate will be created.` });
  };
  const legacyLegReviews: WiseTransferReview[] = [];

  for (let i = 0; i < eligible.length; i++) {
    const row = eligible[i]!;
    const date = wiseRowDate(row);
    const type = transactionTypeForWiseDirection(row.direction);
    const sourceDirection = sourceDirectionForWiseDirection(row.direction);
    if (!type || !sourceDirection) {
      skipped.push({ wise_id: row.id, reason: `Unsupported Wise direction "${row.direction}"`, kind: "unsupported_direction" });
      continue;
    }
    const amount = bookedAmountForWiseRow(row);
    const fee = bookedFeeAmountForWiseRow(row);
    const transactionCurrency = bookedCurrencyForWiseRow(row);
    const legId = legIdOf(row);
    const wiseIdTag = `WISE:${legId}`;
    const feeWiseIdTag = wiseFeeDocumentNumber(legId);
    if (unresolvedSplits.has(row.id)) {
      // This hold precedes journal matching. Keep labelled fees visible
      // without allowing a journal acknowledgement to release the split.
      const feeIds = sortedUniqueIds(journalSnapshot.flatMap(journal =>
        fee > 0 && !journal.is_deleted && journal.id !== undefined && labelledAsSameTransferFee(journal, row) ? [journal.id] : []));
      const feeNote = feeIds.length
        ? ` ${feeIds.length === 1 ? `Journal ${feeIds[0]} carries` : `Journals ${feeIds.join(", ")} carry`} this transfer's fee label in ${transactionCurrency}. Check whether any of them already books this fee.`
        : "";
      legacyLegReviews.push(forRow(row, {
        wise_id: legId, code: "wise_legacy_leg_ambiguous", source_verified: false, target_verified: false,
        approval_required: false,
        ...(feeIds.length ? { fee_leg_journal_ids: feeIds } : {}),
        reason: "The stored Wise payments and fees do not uniquely match this split. Compare each amount and currency against the complete Wise statement, then retry with all parts of the payment." + feeNote,
      }));
      continue;
    }
    const mainAlreadyImported = claimedMainLegs.has(row) || (!numberedIds.has(row.id) && seenWiseIds.has(wiseIdTag));
    // Do not undo a refused card fee assignment by falling back to its tag.
    const feeTagImported = claimedFeeLegs.has(row) || (!numberedIds.has(row.id) && seenWiseIds.has(feeWiseIdTag) &&
      !(row.id.startsWith("CARD_TRANSACTION-") && sourceDirection === "OUT" && storedIndex.exact.has(feeWiseIdTag)));
    if (ambiguousLegacyIds.has(row.id) && (!claimedMainLegs.has(row) || (fee > 0 && !claimedFeeLegs.has(row)))) {
      legacyLegReviews.push(forRow(row, {
        wise_id: legId,
        code: "wise_legacy_leg_ambiguous",
        reason: WISE_LEGACY_LEG_AMBIGUOUS_REASON,
        source_verified: false,
        target_verified: false,
        approval_required: false,
      }));
      continue;
    }
    // The WISE:{id} tag is the dedup identity and the source-direction marker is
    // mandatory, so neither is ever truncated: a row whose main (or fee)
    // description cannot fit them within the description cap is not booked.
    if (
      withWiseSourceDirection(wiseIdTag, sourceDirection).length > TRANSACTION_DESCRIPTION_MAX_LENGTH ||
      (fee > 0 && withWiseSourceDirection(`${wiseFeeDocumentNumber(legId)} Wise teenustasu`, "OUT").length > TRANSACTION_DESCRIPTION_MAX_LENGTH)
    ) {
      skipped.push({
        wise_id: row.id,
        reason: `Wise ID is too long (${row.id.length} characters) for its WISE: identity tag and source-direction marker to fit the ${TRANSACTION_DESCRIPTION_MAX_LENGTH}-character transaction description; book this row manually.`,
        kind: "error",
      });
      continue;
    }
    const counterpartyName = counterpartyNameForWiseRow(row);
    const oppositeSide = oppositeSideForWiseRow(row);

    // Build description
    const narrativeParts: string[] = [];
    if (input.reviewedActivity) narrativeParts.push("[wise_reviewed]");
    if (input.reviewedActivity && row.reviewedFx) narrativeParts.push(reviewedFxNarrative(row.reviewedFx));
    // The owner's answer travels in the draft, early so the cap never trims it: "salary" as the payroll word (the
    // unconfirmed-row analysis then says to link the payment to the payroll calculation in e-arveldaja, not an expense
    // or 1360), "advance_or_other" as its tag, which suppresses the amount-only payroll hint (reviewedWisePayrollPurpose).
    if (input.reviewedActivity && row.reviewedPayrollPurpose === "salary") narrativeParts.push(WISE_PURPOSE_SALARY_WORD);
    if (input.reviewedActivity && row.reviewedPayrollPurpose === "advance_or_other") narrativeParts.push(WISE_PURPOSE_ADVANCE_OR_OTHER_TAG);
    const mandatoryNarrative = narrativeParts.join(" ");
    // External text never occupies the owner-answer slot right after [wise_reviewed] (astra r2).
    const narrativeName = counterpartyName && outsideOwnerAnswerSlot(withoutReviewedMarker(counterpartyName));
    const narrativeCategory = row.category && outsideOwnerAnswerSlot(withoutReviewedMarker(row.category));
    if (narrativeName) narrativeParts.push(narrativeName);
    if (narrativeCategory && narrativeCategory !== "General") narrativeParts.push(`(${narrativeCategory})`);
    const fxNote = oppositeSide.currency !== transactionCurrency ? `[${oppositeSide.amount} ${oppositeSide.currency} @ ${row.exchangeRate}]` : "";
    if (fxNote) narrativeParts.push(fxNote);
    const narrative = narrativeParts.join(" ");
    // Transactions.description maxLength is 150: trim only the narrative so the
    // WISE:{id} identity prefix and the trailing [source_direction=…] marker
    // always survive (mirrors CAMT's metadata-marker budget).
    const fullNarrativeBudget = TRANSACTION_DESCRIPTION_MAX_LENGTH - withWiseSourceDirection(wiseIdTag, sourceDirection).length - 1;
    // A reference over the ref_number cap is stored as its prefix and woven in
    // full before the direction marker (Astra high B3). The optional narrative
    // (name, category, FX note) gives way to it, so the description always shows
    // the reference was cut: in full when it fits beside the mandatory markers,
    // else its fitting part (still longer than the prefix). A reference that
    // cannot be woven (marker text, or no room at all) stores no prefix: a cut
    // reference never poses as a complete one.
    const storedReference = wiseStoredReference(row);
    const canonicalRef = canonicalRefNumber(storedReference);
    const referenceRoom = fullNarrativeBudget - (mandatoryNarrative ? mandatoryNarrative.length + 1 : 0);
    const wovenReference = !canonicalRef.truncated || !canonicalRef.full || refNumberCarriesImporterMarker(canonicalRef.full)
      ? undefined
      : canonicalRef.full.length <= referenceRoom ? canonicalRef.full
      : canonicalRef.full.slice(0, Math.max(0, referenceRoom)).trimEnd();
    // Woven only when longer than the stored prefix, so the stored row shows the cut (bankReferenceClipped).
    const referenceWoven = wovenReference !== undefined && canonicalRefNumber(wovenReference).truncated;
    if (canonicalRef.truncated && !referenceWoven && !mainAlreadyImported) {
      // Astra r2 (B3): a cut reference that cannot show its cut would lose what it names (an invoice number, a
      // salary word) with no trace on the stored row: stop for the original instead of drafting it.
      skipped.push({
        wise_id: legId,
        reason: `The payment reference is longer than ${canonicalRef.value?.length ?? 20} characters and does not fit in the transaction description ` +
          "beside the Wise identity, so the stored row could not show that it was cut. Check the original transfer and book this row manually.",
        kind: "error",
      });
      continue;
    }
    const narrativeBudget = referenceWoven
      ? Math.max(mandatoryNarrative.length, fullNarrativeBudget - wovenReference.length - 1)
      : fullNarrativeBudget;
    let cappedNarrative = narrative.length > narrativeBudget ? narrative.slice(0, Math.max(0, narrativeBudget)).trimEnd() : narrative;
    // Keep the conversion intact before the reference. Only the name and category can give way.
    if (fxNote && narrative.length > narrativeBudget && transactionCurrency === "EUR" && sourceDirection === "OUT" &&
        row.id.startsWith("CARD_TRANSACTION-") && fxNote.length + (mandatoryNarrative ? mandatoryNarrative.length + 1 : 0) <= narrativeBudget) {
      const prefix = narrative.slice(0, Math.max(0, narrativeBudget - fxNote.length - 1)).trimEnd();
      cappedNarrative = prefix ? `${prefix} ${fxNote}` : fxNote;
    }
    const desc = withWiseSourceDirection(cappedNarrative ? `${wiseIdTag} ${cappedNarrative}` : wiseIdTag, sourceDirection);
    const bankAccountName = counterpartyName?.slice(0, WISE_BANK_ACCOUNT_NAME_MAX_LENGTH);
    // Only a WISE: identity proves the row is stored: an untagged lookalike
    // gets the wise_untagged_ledger_match advisory below, never a silent skip.
    const conflict = storedIndex.conflictsFor(row.id).find(tx => {
      const sibling = sourceRowOf(tx);
      return (!mainAlreadyImported && conflictsWithWiseLeg(tx, row, "main", sibling)) ||
        (fee > 0 && !feeTagImported && conflictsWithWiseLeg(tx, row, "fee", sibling));
    });
    if (conflict) {
      legacyLegReviews.push(forRow(row, {
        wise_id: legId, code: "wise_legacy_leg_ambiguous", source_verified: false, target_verified: false,
        approval_required: false, ledger_transaction_ids: conflict.id === undefined ? [] : [conflict.id],
        reason: "A stored Wise tag could identify this movement or fee. Check the existing transaction against the statement before importing this row. If the payment was made from several balances, use a Wise export that contains all its parts.",
      }));
      continue;
    }
    // A stored row whose direction marker contradicts this leg is not this
    // leg: hold it for review instead of skipping it as imported.
    const storedMain = claimedMainLegs.get(row) ?? storedIndex.exact.get(wiseIdTag)?.[0];
    if (mainAlreadyImported && storedMain !== undefined &&
      ![sourceDirection, "?"].includes(markedWiseDirection(storedMain.description))) {
      legacyLegReviews.push(forRow(row, {
        wise_id: legId,
        code: "wise_legacy_leg_ambiguous",
        reason: WISE_STORED_LEG_DIRECTION_MISMATCH_REASON,
        source_verified: false,
        target_verified: false,
        approval_required: false,
      }));
      continue;
    }

    if (mainAlreadyImported) {
      if (!wiseRowNeedsClientResolution(transferDecisions.get(row)) && !approvedTransferIds.has(row.id)) flagDraft(legId, storedMain);
      skipped.push({
        wise_id: legId,
        reason: "Already imported (Wise ID match)",
        kind: "already_imported",
      });
      if (approvedTransferIds.has(row.id)) {
        const decision = transferDecisions.get(row);
        alreadyImportedApprovalReviews.push(forRow(row, {
          wise_id: row.id,
          code: "wise_transfer_already_imported",
          reason: WISE_TRANSFER_ALREADY_IMPORTED_REASON + (storedMain && isProjectTransaction(storedMain)
            ? ` Transaction ${storedMain.id ?? "(unknown ID)"} is still a draft.` : ""),
          ...(storedMain?.id && isProjectTransaction(storedMain) ? { ledger_transaction_ids: [storedMain.id] } : {}),
          source_verified: decision?.sourceVerified ?? false,
          target_verified: decision?.targetVerified ?? false,
          approval_required: false,
        }));
      }
    } else {
      const clientResolution = clientResolutions?.get(row);
      // The CSV Reference is statement free text: it loses any owner-reviewed
      // marker like the name and category do. The description is the one the
      // write boundary stores (it then finds the reference already woven, or no
      // room for more); a reference that cannot be woven is not sent at all.
      const refNumber = canonicalRef.truncated && !referenceWoven ? undefined : storedReference;
      const storedDesc = referenceWoven ? weaveFullRefIntoDescription(desc, wovenReference) : desc;
      const createPayload: TransactionCreatePayload = {
        accounts_dimensions_id,
        type,
        amount,
        cl_currencies_id: transactionCurrency,
        date,
        description: storedDesc,
        bank_account_name: bankAccountName,
        ref_number: refNumber,
        ...(clientResolution?.clients_id !== undefined ? { clients_id: clientResolution.clients_id } : {}),
      };
      commands.push({
        version: WISE_COMMAND_VERSION,
        action: "main_create",
        row_index: row.rowIndex,
        row_key: `row:${row.rowIndex}:main`,
        identity_hash: commandIdentity(row, "main"),
        wise_id: legId,
        date,
        transaction_type: type,
        source_direction: sourceDirection,
        booked_amount: amount,
        booked_currency: transactionCurrency,
        source_amount: row.sourceAmount,
        source_currency: normalizeWiseCurrency(row.sourceCurrency),
        target_amount: row.targetAmount,
        target_currency: normalizeWiseCurrency(row.targetCurrency),
        exchange_rate: row.exchangeRate,
        exchange_rate_orientation: "source_to_target",
        wise_dimension_id: accounts_dimensions_id,
        depends_on: null,
        create_payload: createPayload,
      });
      mainCommandKeysByRow.set(row.rowIndex, `row:${row.rowIndex}:main`);
      const counterpartDecision = transferDecisions.get(row);
      created.push({
        wise_id: legId,
        date,
        type,
        source_direction: sourceDirection,
        amount,
        description: storedDesc,
        status: "would_create",
        source_row: row,
        ...(counterpartDecision?.counterpartBasis !== undefined && counterpartDecision.targetDimensionId !== undefined
          ? { counterpart_dimension_id: counterpartDecision.targetDimensionId, counterpart_basis: counterpartDecision.counterpartBasis }
          : {}),
        ...(clientResolution?.clients_id !== undefined
          ? {
              clients_id: clientResolution.clients_id,
              ...(clientResolution.match_type !== undefined ? { client_match: clientResolution.match_type } : {}),
              ...(clientResolution.matched_client_name !== undefined ? { matched_client_name: clientResolution.matched_client_name } : {}),
            }
          : clientResolution?.ambiguous === true ? { client_ambiguous: true as const } : {}),
      });
      // Deliberately NOT feeding this row's signature back into the stored-row
      // set: within one statement the Wise ID is the identity, and seenWiseIds
      // already carries it. Two rows with distinct Wise IDs are two distinct
      // payments however alike they look — two identical card payments to the
      // same merchant on one day, or a payment and its same-day refund. Folding
      // planned rows into the duplicate set silently dropped the second one and
      // under-booked the account.
      seenWiseIds.add(wiseIdTag);
    }

    if (fee > 0) {
      const feeDesc = withWiseSourceDirection(`${feeWiseIdTag} Wise teenustasu`, "OUT");
      const feeCurrency = bookedFeeCurrencyForWiseRow(row, transactionCurrency);
      if (feeTagImported) {
        flagDraft(`FEE:${legId}`, claimedFeeLegs.get(row) ?? storedIndex.exact.get(feeWiseIdTag)?.[0]);
        skipped.push({
          wise_id: `FEE:${legId}`,
          reason: "Fee already imported (Wise ID match)",
          kind: "already_imported",
        });
        continue;
      }

      const feeType = "C" as const; // Fees are always outgoing regardless of main transaction direction

      // Resolved lazily by the caller: only a fee command that survives every
      // later pass (journal coverage, holds) needs the fee dimension and the
      // Wise client. Until then the command is provisional (no posting ids,
      // no client), so the later passes treat it exactly as the real one.
      const confirmationDistribution = feeAccountDimensionsId && wiseClientId
        ? [buildAccountDistributionFromDimension(accountDimensions, feeAccountDimensionsId, fee)]
        : [];
      commands.push({
        version: WISE_COMMAND_VERSION,
        action: "fee_create_and_confirm",
        row_index: row.rowIndex,
        row_key: `row:${row.rowIndex}:fee`,
        identity_hash: commandIdentity(row, "fee"),
        wise_id: `FEE:${legId}`,
        date,
        transaction_type: feeType,
        source_direction: "OUT",
        booked_amount: fee,
        booked_currency: feeCurrency,
        source_amount: row.sourceAmount,
        source_currency: normalizeWiseCurrency(row.sourceCurrency),
        target_amount: row.targetAmount,
        target_currency: normalizeWiseCurrency(row.targetCurrency),
        exchange_rate: row.exchangeRate,
        exchange_rate_orientation: "source_to_target",
        wise_dimension_id: accounts_dimensions_id,
        depends_on: mainCommandKeysByRow.get(row.rowIndex) ?? null,
        posting_account_id: confirmationDistribution[0]?.related_id ?? 0,
        posting_dimension_id: confirmationDistribution[0]?.related_sub_id ?? 0,
        create_payload: {
          accounts_dimensions_id,
          type: feeType,
          amount: fee,
          cl_currencies_id: feeCurrency,
          date,
          description: feeDesc,
          bank_account_name: "Wise",
          clients_id: wiseClientId ?? 0,
        },
        confirmation_distribution: confirmationDistribution,
        wise_client_id: wiseClientId ?? 0,
      });
      created.push({
        wise_id: `FEE:${legId}`,
        date,
        type: feeType,
        source_direction: "OUT",
        amount: fee,
        description: feeDesc,
        status: "would_create",
        booked_currency: feeCurrency,
      });
      seenWiseIds.add(feeWiseIdTag);
    }
  }

  const ownershipReviews = created.flatMap(entry => {
    if (!entry.source_row) return [];
    const review = transferDecisions.get(entry.source_row)?.review;
    return review ? [forRow(entry.source_row, review)] : [];
  });
  ownershipReviews.push(...alreadyImportedApprovalReviews, ...legacyLegReviews);

  // journalized_transfer_ids: an operator-reviewed claim that a labelled
  // journal (identity-only for Lane B) books this Wise transfer. Accepted only
  // when every check below holds; otherwise the row is created as usual and a
  // review names the reason. Checks on the mapping list itself come first, so
  // the verdict never depends on the CSV or mapping order.
  const mappingReview = (wiseId: string, code: "wise_transfer_mapping_rejected" | "unused_mapping", journalId: number, why: string,
    decision?: WiseTransferDecision): WiseTransferReview => ({
    wise_id: wiseId,
    code,
    reason: `${code === "unused_mapping" ? WISE_TRANSFER_MAPPING_UNUSED_REASON : WISE_TRANSFER_MAPPING_REJECTED_REASON} ${why}.`,
    source_verified: decision?.sourceVerified ?? false,
    target_verified: decision?.targetVerified ?? false,
    approval_required: false,
    journal_id: journalId,
  });
  const mappingReviews: WiseTransferReview[] = [];
  // G1: per transfer row, the journals other rows own (see WiseHoldCheckRow).
  const claimedByOtherRowsOf = new Map<number, number[]>();
  const pendingMappings = new Map<WiseRow, number>();
  const acceptedMappings = new Map<WiseRow, number>();
  // A rejected mapping is reported and otherwise ignored: the row resolves as
  // if unmapped (guard, fee coverage, review), never a forced second booking.
  const rejectMapping = (row: WiseRow, journalId: number, why: string) => {
    mappingReviews.push(mappingReview(row.id, "wise_transfer_mapping_rejected", journalId, why, transferDecisions.get(row)));
  };
  for (const [index, mapping] of journalizedTransferIds.entries()) {
    if (journalizedTransferIds.findIndex(other => other.wise_id === mapping.wise_id) !== index) continue;
    const legs = eligible.filter(row => row.id === mapping.wise_id);
    const pending = created.filter(entry => entry.source_row !== undefined && legs.includes(entry.source_row));
    if (pending.length === 0) {
      mappingReviews.push(mappingReview(mapping.wise_id, "unused_mapping", mapping.journal_id, legs.length === 0
        ? "no eligible row of this statement has this Wise ID"
        : "this Wise transfer was already imported by an earlier run"));
      continue;
    }
    const why = journalizedTransferIds.filter(other => other.wise_id === mapping.wise_id).length > 1
      ? "the Wise ID is listed more than once in journalized_transfer_ids"
      : legs.length > 1
        ? "several rows of this statement share the Wise ID, so the mapping cannot say which one the journal books"
        : new Set(journalizedTransferIds.filter(other => other.journal_id === mapping.journal_id).map(other => other.wise_id)).size > 1
          ? "another Wise ID is mapped to the same journal"
          : undefined;
    for (const entry of pending) {
      if (why !== undefined) rejectMapping(entry.source_row!, mapping.journal_id, why);
      else pendingMappings.set(entry.source_row!, mapping.journal_id);
    }
  }
  const eligibleIds = new Set(eligible.map(row => normalizeReference(row.id)));

  const hasForeignPostingWithoutBase = (journal: Journal): boolean =>
    (journal.postings ?? []).some(posting => !posting.is_deleted && posting.base_amount == null &&
      (posting.cl_currencies_id ?? journal.cl_currencies_id ?? "EUR").toUpperCase() !== "EUR");
  // Whether the journal's Wise-dimension postings net to `amount` in the
  // row's direction (IN debits the Wise account), in base EUR.
  const wiseLegMoves = (journal: Journal | undefined, row: WiseRow, amount: number): boolean => {
    const signedWiseCents = (journal?.postings ?? [])
      .filter(posting => !posting.is_deleted && posting.accounts_dimensions_id === accounts_dimensions_id)
      .reduce((sum, posting) => sum + (posting.type === "D" ? 1 : -1) * cents(posting.base_amount ?? posting.amount), 0);
    return journal !== undefined &&
      signedWiseCents === (sourceDirectionForWiseDirection(row.direction) === "IN" ? 1 : -1) * cents(amount);
  };
  const approvedTransferDecisions = [...transferDecisions.values()].filter(
    decision => decision.ownershipBasis !== undefined,
  );
  if (approvedTransferDecisions.length > 0) {
    const ownDimensionIds = new Set<number>([accounts_dimensions_id]);
    for (const decision of approvedTransferDecisions) {
      if (decision.targetDimensionId !== undefined) ownDimensionIds.add(decision.targetDimensionId);
    }
    // Fee coverage tells bank postings from the fee expense by every own bank
    // account, not only this statement's endpoints.
    const ownBankDimensionIds = new Set<number>([...ownDimensionIds, ...bankDimensionIds]);
    const ownBankAccountIds = new Set(accountDimensions
      .filter(dimension => dimension.id !== undefined && ownBankDimensionIds.has(dimension.id))
      .map(dimension => dimension.accounts_id));
    // Lane B, like reconcile_inter_account_transfers: ±1 day plus the
    // transfer-leg window (≤ 2 business days, one candidate date), labelled journals
    // identity-only, a matched ref-less journal consumed. Planned rows are NOT
    // recorded back: every row here is a Wise-side leg with a unique Wise ID,
    // so two of them are never the two legs of one transfer.
    // The registration journal of a stored Wise row with its own WISE: ID books
    // that row, never another statement row (cf. reconcile: a journal
    // registering a row of the leg's own account is not its other leg), so it
    // is no Lane B candidate for the rows planned here.
    // The plan filters once for all rows (`every`) because every row shares
    // one guard, whose consumption of a ref-less journal must carry across
    // rows; the executor builds a fresh guard per row and filters per row.
    // `every` is the stricter rule: a journal stays a candidate for all rows
    // when any planned row's ID or reference names its stored row, so the
    // plan never sees fewer candidates (fewer holds) than the executor.
    const plannedRows = created.flatMap(entry => entry.source_row === undefined ? [] : [entry.source_row]);
    const laneBJournals = journalSnapshot.filter(journal => !(plannedRows.length > 0 &&
      plannedRows.every(row => otherWiseRegistration(journal, row, accounts_dimensions_id, existingTx, journalSnapshot))));
    const guard = createInterAccountGuard(ownDimensionIds, laneBJournals);
    // The Wise account itself (the G1 posting scan is per account and dimension).
    const wiseAccountId = accountDimensions.find(dimension =>
      dimension.id === accounts_dimensions_id && dimension.is_deleted !== true)?.accounts_id;
    // The same Lane B index, read-only, to name the journals a review is about.
    const laneBIndex = buildInterAccountJournalIndex(laneBJournals, ownDimensionIds);
    const laneBCandidateIds = (targetDim: number, amounts: number[], date: string): number[] => {
      // The same dates the guard's Lane B query looks at, per amount.
      const ids = new Set(amounts.flatMap(amount => {
        const { inner, wide } = interAccountLaneBDates(laneBIndex, {
          sourceDim: accounts_dimensions_id, targetDim, amount, date, maxGapDays: WISE_LANE_B_GAP_DAYS, transferLegWindow: true,
        });
        return [...inner, ...wide].flatMap(candidateDate =>
          (laneBIndex.get(`${accounts_dimensions_id}|${targetDim}|${roundMoney(amount)}|${candidateDate}`) ?? [])
            .map(entry => entry.journal_id));
      }));
      ids.delete(UNKNOWN_JOURNAL_ID);
      return sortedUniqueIds(ids);
    };
    const describeCandidate = (journalId: number): WiseTransferJournalCandidate => {
      const journal = journalSnapshot.find(candidate => candidate.id === journalId);
      const counterpart = journal?.operation_type === "TRANSACTION" && journal.operations_id !== undefined
        ? existingTx.find(tx => tx.id === journal.operations_id && isNonVoidTransaction(tx) &&
            tx.accounts_dimensions_id !== accounts_dimensions_id && ownDimensionIds.has(tx.accounts_dimensions_id))
        : undefined;
      const counterpartKey = bankReferenceLookupKey(counterpart?.bank_ref_number ?? undefined);
      return {
        journal_id: journalId,
        ...(counterpart?.id !== undefined ? { counterpart_transaction_id: counterpart.id } : {}),
        label_source: counterpartKey !== undefined && journalDocumentReferenceKeys(journal?.document_number).includes(counterpartKey)
          ? "counterpart_bank_ref"
          : "other",
      };
    };
    // Lane B binds each journal amount to its own bank leg. A journal booking
    // this transfer net of the row's separate fee row carries the Wise leg at
    // the net amount. It stands in for the row (and its fee) only when it
    // reproduces the statement on both bank accounts: the Wise leg moves the
    // net amount in the row's direction, the counterpart leg moves the booked
    // amount the opposite way, no other own bank account is touched, and the
    // one remaining posting is a fee expense DEBIT of exactly the fee. Base
    // EUR, the basis the guard matched on. Anything else is reviewed.
    // Eligibility is the transfer coverage's own: a registered, live journal
    // whose postings all carry a EUR amount. A bank posting is any posting on
    // a configured own bank dimension or on a bank account's GL account
    // (e.g. 1020 with any or no dimension), never mistaken for the fee.
    const journalBooksRowNetOfFee = (
      journal: Journal | undefined,
      row: WiseRow,
      bookedAmount: number,
      targetDimensionId: number,
    ): boolean => {
      const netAmount = wiseLegAmountNetOfFee(row, bookedAmount);
      if (journal === undefined || netAmount === undefined) return false;
      if (journal.registered !== true || journal.is_deleted || hasForeignPostingWithoutBase(journal)) return false;
      const baseCents = (posting: { amount: number; base_amount?: number }) => cents(posting.base_amount ?? posting.amount);
      const postings = (journal.postings ?? []).filter(posting => !posting.is_deleted);
      const ownDimension = (posting: { accounts_id?: number | null; accounts_dimensions_id?: number | null }) =>
        ownBankDimensionIds.has(posting.accounts_dimensions_id ?? -1) || ownBankAccountIds.has(posting.accounts_id ?? -1);
      const nonBank = postings.filter(posting => !ownDimension(posting));
      const counterpartCents = postings
        .filter(posting => posting.accounts_dimensions_id === targetDimensionId)
        .reduce((sum, posting) => sum + (posting.type === "D" ? 1 : -1) * baseCents(posting), 0);
      const direction = sourceDirectionForWiseDirection(row.direction) === "IN" ? 1 : -1;
      return wiseLegMoves(journal, row, netAmount) &&
        postings.every(posting => !ownDimension(posting) ||
          posting.accounts_dimensions_id === accounts_dimensions_id || posting.accounts_dimensions_id === targetDimensionId) &&
        counterpartCents === -direction * cents(bookedAmount) &&
        nonBank.length === 1 && nonBank[0]!.type === "D" && baseCents(nonBank[0]!) === cents(bookedFeeAmountForWiseRow(row));
    };
    const statementKeys = allRows.map(row => ({ row, amounts: wiseRowAmounts(row), date: wiseRowDate(row) }));
    // G1: journals other rows own: mapped to another Wise ID, or another
    // statement row's Lane B candidate that moves that row's amount its way.
    const claimedByOtherRows = (row: WiseRow, targetDimensionId: number): number[] => sortedUniqueIds(
      journalizedTransferIds.filter(mapping => mapping.wise_id !== row.id).map(mapping => mapping.journal_id),
      statementKeys.filter(key => key.row.rowIndex !== row.rowIndex).flatMap(key =>
        laneBCandidateIds(targetDimensionId, key.amounts, key.date).filter(id =>
          wiseLegMoves(journalSnapshot.find(journal => journal.id === id), key.row, bookedAmountForWiseRow(key.row)))),
    );
    // G1: the journals on the Wise account that may already book this own
    // transfer more than one day away (wiseTransferPostedNearby).
    const booksOtherWiseMovement = (row: WiseRow, targetDimensionId: number): ((journal: Journal) => boolean) => {
      const claimed = claimedByOtherRows(row, targetDimensionId);
      claimedByOtherRowsOf.set(row.rowIndex, claimed);
      return journal => claimed.includes(journal.id!) || labelledWithOtherWiseId(journal, row, knownWiseLabels) ||
        otherWiseRegistration(journal, row, accounts_dimensions_id, existingTx, journalSnapshot);
    };
    const postedNearbyFor = (row: WiseRow, targetDimensionId: number): number[] =>
      wiseTransferPostedNearby(findDuplicatePostings, journalSnapshot, {
        accountId: wiseAccountId, dimensionId: accounts_dimensions_id, amounts: wiseRowAmounts(row), date: wiseRowDate(row),
        direction: sourceDirectionForWiseDirection(row.direction)!,
      }, booksOtherWiseMovement(row, targetDimensionId));
    // Journals booking it from the other bank at an amount a fee explains.
    const feeDifferingFor = (row: WiseRow, targetDimensionId: number): number[] =>
      wiseTransferFeeDiffering(journalSnapshot, existingTx, {
        dimensionId: accounts_dimensions_id, targetDimensionId, amounts: wiseRowAmounts(row), date: wiseRowDate(row),
        direction: sourceDirectionForWiseDirection(row.direction)!,
      }, booksOtherWiseMovement(row, targetDimensionId));
    const mappingRejection = (row: WiseRow, journalId: number): string | undefined => {
      const decision = transferDecisions.get(row);
      const targetDimensionId = decision?.targetDimensionId;
      if (!decision?.ownershipBasis || targetDimensionId === undefined || !postingDimensionsSnapshot.get(targetDimensionId)?.id) {
        return "the row is not an own transfer approved for inter-account booking";
      }
      if (bookedCurrencyForWiseRow(row) !== "EUR" || normalizeWiseCurrency(row.sourceCurrency) !== normalizeWiseCurrency(row.targetCurrency)) {
        return "the row is not a same-currency EUR transfer";
      }
      const journal = journalSnapshot.find(candidate => candidate.id === journalId);
      if (!journal) return "the journal is not in the ledger";
      if (journal.is_deleted) return "the journal is deleted";
      if (journal.registered !== true) return "the journal is not registered";
      const label = normalizeReference(journal.document_number);
      if (label === "") {
        return "the journal carries no document number; a ref-less journal is matched automatically, or reviewed when ambiguous";
      }
      // Lane B and the checks below compare base EUR: a foreign posting without
      // a base amount cannot show the EUR the row moved.
      if (hasForeignPostingWithoutBase(journal)) {
        return "the journal has foreign-currency postings without an EUR base amount";
      }
      const amount = bookedAmountForWiseRow(row);
      // Gross or net of the fee, as the dry run's own candidate search.
      const candidateIds = laneBCandidateIds(targetDimensionId, wiseRowAmounts(row), wiseRowDate(row));
      // Or the one journal the G1 scan holds this row on (more than one day away).
      const nearby = candidateIds.includes(journalId) ? [] : postedNearbyFor(row, targetDimensionId);
      if (!candidateIds.includes(journalId) && !(nearby.length === 1 && nearby[0] === journalId)) {
        return "the journal is not a same-amount transfer between this Wise account and the counterpart account within one day, nor the only journal on the Wise account moving this amount this way within 7 days";
      }
      if (!wiseLegMoves(journal, row, amount) && !journalBooksRowNetOfFee(journal, row, amount, targetDimensionId)) {
        return "the journal's Wise-account posting does not move this amount in this row's direction";
      }
      // Exact-reference claims are reserved across the whole statement, before
      // any mapping: a journal labelled with another row's Wise ID belongs to
      // that row, and a row whose own exact-reference journal exists is that
      // journal's.
      if (label !== normalizeReference(row.id) && eligibleIds.has(label)) {
        return "the journal is labelled with another Wise transfer of this statement, which owns it by exact reference";
      }
      // The guard also looks the row up net of its fee, so reserve there too.
      const identityIds = laneBCandidateIds(targetDimensionId, wiseRowAmounts(row), wiseRowDate(row));
      if (identityIds.some(id => id !== journalId &&
        normalizeReference(journalSnapshot.find(candidate => candidate.id === id)?.document_number) === normalizeReference(row.id))) {
        return "another journal already books this Wise transfer by exact reference";
      }
      return undefined;
    };
    for (const [row, journalId] of pendingMappings) {
      const why = mappingRejection(row, journalId);
      if (why !== undefined) rejectMapping(row, journalId, why);
      else acceptedMappings.set(row, journalId);
    }
    pendingMappings.clear();

    // Unique legacy match competitors: a journal is accepted automatically only
    // when no OTHER movement on the Wise account has its Lane B key (gross or
    // net of a fee, ±1 day): no other row of the parsed statement, whatever
    // its status, the date filter or whether it was imported before, and no
    // stored row on the Wise account (a stored main row also net of, or
    // grossed up by, its stored WISE:FEE: row). A key match in either
    // direction or currency counts, so the check fails closed.
    // Residual cross-file gap: accepting a journal writes nothing (no Wise
    // bank row, no journal edit, no audit entry; only the transfer's fee row,
    // if any, is stored, and it carries the fee amount, not the key). So when
    // TRANSFER-A (file 1) and TRANSFER-B (file 2) share a key and one
    // journal, and neither file contains the other transfer, each import
    // still sees that journal as unique and both are recorded as booked by it.
    // Only an import whose CSV holds both, or a ledger holding a stored row of
    // the other, is protected. A ledger holding an unconfirmed row of the other
    // transfer on the counterpart bank is protected too (unbookedCounterpartRows):
    // a key-only match is then held. The residual gap is a second transfer with
    // no stored row on either bank account.
    const storedWiseKeys = existingTx.flatMap(tx => {
      if (!isNonVoidTransaction(tx) || tx.accounts_dimensions_id !== accounts_dimensions_id || typeof tx.amount !== "number") return [];
      const tag = startsWithWiseFeeTag(tx.description) ? undefined : wiseTag(tx.description);
      const fees = tag === undefined ? [] : (storedIndex.exact.get(wiseFeeTagOf(tag)) ?? []).filter(fee =>
        isNonVoidTransaction(fee) && fee.accounts_dimensions_id === accounts_dimensions_id && typeof fee.amount === "number"
      ).map(fee => fee.amount);
      return [{ amounts: [tx.amount, ...fees.flatMap(fee => [tx.amount - fee, tx.amount + fee])], date: tx.date ?? "" }];
    });
    // Unconfirmed rows on the counterpart bank that may be the other leg of a
    // second same-key transfer: same amount within one day, not moving the same
    // way as the Wise row, paid to or from the company itself (C5).
    const unbookedCounterpartRows = (row: WiseRow, targetDimensionId: number, journalId?: number): number[] => {
      // A journal labelled with this row's Wise ID is identity evidence, never held.
      const journal = journalId === undefined ? undefined : journalSnapshot.find(candidate => candidate.id === journalId);
      if (journal !== undefined && journalLabelledWithWiseId(journal, row.id)) return [];
      const amounts = new Set(wiseRowAmounts(row).map(cents));
      const rowDirection = sourceDirectionForWiseDirection(row.direction) === "IN" ? "incoming" : "outgoing";
      return existingTx.filter(tx => {
        if (!isNonVoidTransaction(tx) || tx.status !== "PROJECT" || tx.accounts_dimensions_id !== targetDimensionId) return false;
        if (typeof tx.amount !== "number" || !amounts.has(cents(tx.amount)) || !withinOneDay(tx.date, wiseRowDate(row))) return false;
        if (signedBankTransactionDirection(tx) === rowDirection) return false;
        if (companyLegalName === undefined) return true;
        const iban = counterpartyIbanOf(tx);
        return (iban !== "" && bankAccountLookups?.ownIbanToDimension.get(iban)?.has(accounts_dimensions_id) === true) ||
          sameCompanyIdentity(tx.bank_account_name, companyLegalName);
      }).map(tx => tx.id!).sort((left, right) => left - right);
    };
    const mirrorReason = (dimensionId: number, rowIds: number[], amount: number): string =>
      `Confirming this transfer also books ${amount.toFixed(2)} on bank account ${dimensionId}, where unconfirmed bank row(s) ` +
      `${rowIds.join(", ")} carry the same amount within one day: if ${rowIds.length === 1 ? "it is" : "they are"} this transfer, ` +
      `${rowIds.length === 1 ? "it becomes a mirror" : "they become mirrors"} that books it twice, and that account's balance is off by ` +
      `${amount.toFixed(2)} until ${rowIds.length === 1 ? "it is" : "they are"} deleted. After the import, run reconcile_bank_transactions ` +
      "(inter_account_dry_run with delete_proposed_mirrors: true) and delete the proposed mirror after the owner approves; " +
      "if a row is a separate payment, leave it.";
    const secondTransferReason = (journalId: number, rowIds: number[]): string =>
      `Journal ${journalId} books one same-amount transfer between these accounts, but unconfirmed bank row(s) ` +
      `${rowIds.join(", ")} on the other account carry the same amount within one day, so this may be a second transfer. ` +
      `If those rows are a leftover mirror of the booked transfer, delete them after the owner approves and re-run. ` +
      `If this is a second transfer, re-run with acknowledged_journal_holds for journal ${journalId} so this row is imported.`;
    for (const entry of [...created]) {
      const row = entry.source_row;
      if (!row || entry.status !== "would_create") continue;
      const decision = transferDecisions.get(row);
      const ownershipBasis = decision?.ownershipBasis;
      const targetDimensionId = decision?.targetDimensionId;
      const targetDim = targetDimensionId === undefined
        ? undefined
        : postingDimensionsSnapshot.get(targetDimensionId);
      if (!decision || !ownershipBasis || targetDimensionId === undefined || !targetDim?.id) continue;
      // G1 recorded: with no mapping, the one journal more than one day away
      // that the owner labelled with this Wise ID and that passes every
      // mapping check stands in for the row, as a mapping to it would.
      const selfLabelledNearby = (): number | undefined => {
        if (journalizedTransferIds.some(mapping => mapping.wise_id === row.id)) return undefined;
        const nearby = postedNearbyFor(row, targetDimensionId);
        const journalId = nearby.length === 1 ? nearby[0]! : undefined;
        const journal = journalSnapshot.find(candidate => candidate.id === journalId);
        if (journalId === undefined || journal === undefined || !journalLabelledWithWiseId(journal, row.id)) return undefined;
        if (laneBCandidateIds(targetDimensionId, wiseRowAmounts(row), wiseRowDate(row)).includes(journalId)) return undefined;
        return mappingRejection(row, journalId) === undefined ? journalId : undefined;
      };
      const mappedJournalId = acceptedMappings.get(row) ?? selfLabelledNearby();

      const reviewFor = (code: WiseTransferReview["code"], reason: string): WiseTransferReview => ({
        wise_id: row.id,
        code,
        reason,
        source_verified: decision.sourceVerified,
        target_verified: decision.targetVerified,
        approval_required: false,
      });
      // Inter-account distribution amounts are base EUR (H10). A non-EUR or
      // cross-currency row's booked nominal is not that amount, so it is left
      // unconfirmed for reconcile_inter_account_transfers.
      if (
        mappedJournalId === undefined && (
          bookedCurrencyForWiseRow(row) !== "EUR" ||
          normalizeWiseCurrency(row.sourceCurrency) !== normalizeWiseCurrency(row.targetCurrency)
        )
      ) {
        ownershipReviews.push(forRow(row, reviewFor("wise_transfer_cross_currency", WISE_TRANSFER_CROSS_CURRENCY_REASON)));
        continue;
      }

      const query = {
        sourceDim: accounts_dimensions_id,
        targetDim: targetDimensionId,
        amount: entry.amount,
        date: entry.date,
        maxGapDays: WISE_LANE_B_GAP_DAYS,
        transferLegWindow: true,
        reference: row.id,
      };
      const feeKey = `row:${row.rowIndex}:fee`;
      // Net of the fee: see journalBooksRowNetOfFee.
      const netAmount = wiseLegAmountNetOfFee(row, entry.amount);
      const journalBooksNetOfFee = (journal: Journal | undefined): boolean =>
        journalBooksRowNetOfFee(journal, row, entry.amount, targetDimensionId);
      // Whether `journal` already books the fee this fee command would book.
      const journalBooksFee = (journal: Journal | undefined, feeCommand: WiseImportCommand | undefined): boolean =>
        feeCommand !== undefined &&
        feeCommand.booked_currency === bookedCurrencyForWiseRow(row) &&
        cents(feeCommand.booked_amount) === cents(bookedFeeAmountForWiseRow(row)) &&
        journalBooksNetOfFee(journal);
      // The legacy journal stands in for the row only when it books this
      // transfer exactly: gross on both bank legs and nothing else, or net of
      // the fee it also books.
      const journalBooksGross = (journal: Journal): boolean => {
        const direction = sourceDirectionForWiseDirection(row.direction) === "IN" ? 1 : -1;
        return (journal.postings ?? []).filter(posting => !posting.is_deleted).every(posting =>
            posting.accounts_dimensions_id === accounts_dimensions_id || posting.accounts_dimensions_id === targetDimensionId) &&
          dimensionNetEurCents(journal, accounts_dimensions_id) === direction * cents(entry.amount) &&
          dimensionNetEurCents(journal, targetDimensionId) === -direction * cents(entry.amount);
      };
      // wise_transfer_journal_unique_legacy: the row's ONLY same-key candidate
      // is accepted as already journalized, as an accepted mapping would be,
      // when it is registered and EUR-covered, books this transfer exactly in
      // this row's direction, names no other Wise transfer, no other mapping
      // names it, and no other statement row or stored Wise-account row has
      // its key (see statementKeys / storedWiseKeys).
      const uniqueLegacyJournalId = (candidateIds: number[]): number | undefined => {
        if (candidateIds.length !== 1) return undefined;
        const journalId = candidateIds[0]!;
        const journal = journalSnapshot.find(candidate => candidate.id === journalId);
        if (!journal || journal.registered !== true || journal.is_deleted || hasForeignPostingWithoutBase(journal)) return undefined;
        // Only within one day: a transfer-leg-window journal is always a hold.
        if (!withinOneDay(journal.effective_date, entry.date)) return undefined;
        if (!(journalBooksGross(journal) || journalBooksNetOfFee(journal))) return undefined;
        if (labelledWithOtherWiseId(journal, row, knownWiseLabels)) return undefined;
        if (statementKeys.some(key => key.row.rowIndex !== row.rowIndex &&
          laneBCandidateIds(targetDimensionId, key.amounts, key.date).includes(journalId))) return undefined;
        if (storedWiseKeys.some(key => laneBCandidateIds(targetDimensionId, key.amounts, key.date).includes(journalId))) return undefined;
        if (journalizedTransferIds.some(mapping => mapping.journal_id === journalId && mapping.wise_id !== row.id)) return undefined;
        if (journal.operation_type === "TRANSACTION" && existingTx.some(tx =>
          tx.id === journal.operations_id && tx.accounts_dimensions_id === accounts_dimensions_id)) return undefined;
        return journalId;
      };
      const dropFeeCommand = (feeCommand: WiseImportCommand) => {
        commands.splice(commands.indexOf(feeCommand), 1);
        const feeEntryIndex = created.findIndex(candidate => candidate.wise_id === feeCommand.wise_id);
        if (feeEntryIndex >= 0) created.splice(feeEntryIndex, 1);
      };
      // The row stays for review, but a candidate journal that already books
      // its fee keeps the fee out of the plan: confirming it would expense
      // the fee twice if that journal is this transfer.
      const pushJournalReview = (code: "wise_transfer_journal_ambiguous" | "wise_transfer_journal_inconsistent",
        reason: string, candidateIds: number[], ledgerTransactionIds: number[] = []): boolean => {
        // The G1 and fee-differing journals join every ambiguous hold of the row from its
        // first response, so the acknowledgement it asks for never changes between runs.
        if (code === "wise_transfer_journal_ambiguous") {
          candidateIds = sortedUniqueIds(candidateIds, postedNearbyFor(row, targetDimensionId), feeDifferingFor(row, targetDimensionId));
        }
        // A second ambiguous review of the row (a released Lane B hold, then
        // G1) covers the union: listed together, acknowledged together.
        const prior = code === "wise_transfer_journal_ambiguous" ? pendingReleaseReviews.get(row) : undefined;
        if (prior !== undefined) {
          candidateIds = sortedUniqueIds(candidateIds, prior.candidate_journal_ids ?? []);
          ledgerTransactionIds = sortedUniqueIds(ledgerTransactionIds, prior.ledger_transaction_ids ?? []);
          pendingReleaseReviews.delete(row);
        }
        const ledgerEvidence = ledgerTransactionIds.length > 0 ? { ledger_transaction_ids: ledgerTransactionIds } : {};
        const acknowledged = acknowledgedIds.get(row.id);
        if (code === "wise_transfer_journal_ambiguous" && acknowledged !== undefined && candidateIds.every(id => acknowledged.has(id))) {
          pendingReleaseReviews.set(row, forRow(row, {
            ...reviewFor(code, reason),
            candidate_journal_ids: candidateIds,
            candidates: candidateIds.map(describeCandidate),
            ...ledgerEvidence,
          }));
          return true;
        }
        const feeCommand = commands.find(command => command.row_key === feeKey);
        const feeHeldIds = candidateIds.filter(id => journalBooksFee(journalSnapshot.find(journal => journal.id === id), feeCommand));
        if (feeCommand && feeHeldIds.length > 0) dropFeeCommand(feeCommand);
        const feeHeldNote = feeCommand && feeHeldIds.length > 0
          ? ` Its fee row is not imported while journal${feeHeldIds.length === 1 ? "" : "s"} ${feeHeldIds.join(", ")} may already book it; if ${feeHeldIds.length === 1 ? "that journal is" : "none of those journals is"} this transfer, book the fee by hand.`
          : "";
        ownershipReviews.push(forRow(row, {
          ...reviewFor(code, reason + feeHeldNote),
          candidate_journal_ids: candidateIds,
          candidates: candidateIds.map(describeCandidate),
          ...(feeHeldIds.length > 0 ? { fee_held_journal_ids: feeHeldIds } : {}),
          ...ledgerEvidence,
        }));
        return false;
      };

      let existingJournalId = mappedJournalId;
      let uniqueLegacy = false;
      if (existingJournalId === undefined) {
        let resolution = guard.resolveInterAccount(query);
        let otherLabelled = resolution.status === "none" && guard.hasOtherLabelledInterAccount(query);
        // Look the net-of-fee Wise leg up too.
        if (resolution.status === "none" && !otherLabelled && netAmount !== undefined) {
          const netQuery = { ...query, amount: netAmount };
          resolution = guard.resolveInterAccount(netQuery);
          otherLabelled = resolution.status === "none" && guard.hasOtherLabelledInterAccount(netQuery);
        } else if (resolution.status === "none" && netAmount !== undefined) {
          // A differently labelled gross journal does not hide the row's own
          // exact-reference journal net of the fee: identity wins (a reference
          // match is never consumed, so this probe has no side effect).
          const netIdentity = guard.resolveInterAccount({ ...query, amount: netAmount }, { consume: false });
          // The identity must also move the net amount in this row's direction.
          if (netIdentity.status === "matched" && netIdentity.matched_on === "reference" &&
            wiseLegMoves(journalSnapshot.find(journal => journal.id === netIdentity.journal_id), row, netAmount)) {
            resolution = netIdentity;
            otherLabelled = false;
          }
        }
        // Found only beyond ±1 day (the transfer-leg window): never proof that
        // the row is booked, so hold it (create only after an acknowledgement).
        if (resolution.status === "matched" && resolution.transfer_leg_window) {
          if (!pushJournalReview("wise_transfer_journal_ambiguous", WISE_TRANSFER_LEG_WINDOW_REASON, [resolution.journal_id])) continue;
          resolution = { status: "none" };
          otherLabelled = false;
        }
        // Lane B keys are direction-blind: a matched journal (exact reference,
        // gross or net of the fee, or ref-less) stands in for the row only when
        // its Wise leg moves this row's gross amount, or the net amount while
        // also booking the fee, in the row's direction, in EUR. Otherwise the
        // row is created and reviewed.
        const matchedJournal = resolution.status === "matched"
          ? journalSnapshot.find(journal => journal.id === resolution.journal_id)
          : undefined;
        const matchUncovered = resolution.status === "matched" && (
          matchedJournal === undefined || hasForeignPostingWithoutBase(matchedJournal) ||
          !(wiseLegMoves(matchedJournal, row, entry.amount) || journalBooksNetOfFee(matchedJournal))
        );
        if (resolution.status === "ambiguous_refless" || otherLabelled || matchUncovered) {
          const candidateIds = laneBCandidateIds(targetDimensionId, wiseRowAmounts(row), entry.date);
          existingJournalId = uniqueLegacyJournalId(candidateIds);
          const secondRows = existingJournalId === undefined ? [] : unbookedCounterpartRows(row, targetDimensionId, existingJournalId);
          if (existingJournalId === undefined || secondRows.length > 0) {
            const reason = existingJournalId === undefined
              ? WISE_TRANSFER_JOURNAL_AMBIGUOUS_REASON
              : secondTransferReason(existingJournalId, secondRows);
            existingJournalId = undefined;
            // Released only by an acknowledgement (the hold pass decides);
            // never an assertion: the row is created under its reviewed treatment.
            if (!pushJournalReview("wise_transfer_journal_ambiguous", reason, candidateIds, secondRows)) continue;
          } else {
            uniqueLegacy = true;
          }
        } else {
          existingJournalId = resolution.status === "matched" ? resolution.journal_id : undefined;
          // A key-only (ref-less) match next to an unconfirmed same-key row on
          // the other bank may be another transfer's journal (C5).
          const secondRows = resolution.status === "matched" && resolution.matched_on !== "reference"
            ? unbookedCounterpartRows(row, targetDimensionId, resolution.journal_id)
            : [];
          if (existingJournalId !== undefined && secondRows.length > 0) {
            const journalId = existingJournalId;
            existingJournalId = undefined;
            const candidateIds = [...new Set([journalId, ...laneBCandidateIds(targetDimensionId, wiseRowAmounts(row), entry.date)])]
              .sort((left, right) => left - right);
            if (!pushJournalReview("wise_transfer_journal_ambiguous", secondTransferReason(journalId, secondRows), candidateIds, secondRows)) continue;
          }
        }
      }
      // Exact-reference identity is independent of the amount keys above: a
      // live journal labelled with this Wise ID that is not the journal
      // standing in for the row (e.g. it books another amount or direction)
      // means the transfer may already be booked, so the row is reviewed,
      // never confirmed or suppressed.
      const identityIds = journalSnapshot
        .filter(journal => journal.id !== undefined && !journal.is_deleted && journalLabelledWithWiseId(journal, row.id))
        .map(journal => journal.id!)
        .sort((left, right) => left - right);
      if (identityIds.some(id => id !== existingJournalId)) {
        pushJournalReview("wise_transfer_journal_inconsistent", WISE_TRANSFER_JOURNAL_INCONSISTENT_REASON, identityIds);
        continue;
      }
      const existingJournal = existingJournalId === undefined
        ? undefined
        : journalSnapshot.find(journal => journal.id === existingJournalId);

      let dependsOn = mainCommandKeysByRow.get(row.rowIndex) ?? null;
      if (existingJournalId !== undefined) {
        // The journal already books this transfer: creating the Wise row would
        // only leave a PROJECT duplicate of it. Drop the row (its fee, a
        // separate cash movement, still books) and report it as journalized.
        const mainIndex = commands.findIndex(command => command.row_key === dependsOn);
        if (mainIndex >= 0) commands.splice(mainIndex, 1);
        for (const command of commands) {
          if (command.depends_on === dependsOn) command.depends_on = null;
        }
        mainCommandKeysByRow.delete(row.rowIndex);
        created.splice(created.indexOf(entry), 1);
        skipped.push({
          wise_id: row.id,
          reason: uniqueLegacy
            ? `Already journalized (wise_transfer_journal_unique_legacy): inter-account journal ${existingJournalId} is the only same-amount journal within one day and books exactly this transfer; no Wise bank row created`
            : `Already journalized: inter-account journal ${existingJournalId} books this transfer; no Wise bank row created`,
          kind: "already_journalized",
          record_id: existingJournalId,
          ...(uniqueLegacy ? { auto_match: { code: "wise_transfer_journal_unique_legacy" as const, journal_id: existingJournalId } } : {}),
        });
        dependsOn = null;
        // A journal that books the transfer net of the fee already books the
        // fee too: booking the fee row would expense it twice.
        const feeCommand = commands.find(command => command.row_key === feeKey);
        if (feeCommand && journalBooksFee(existingJournal, feeCommand)) {
          dropFeeCommand(feeCommand);
          skipped.push({
            wise_id: feeCommand.wise_id,
            reason: `Fee already journalized: inter-account journal ${existingJournalId} books this transfer net of the fee`,
            kind: "already_journalized",
            record_id: existingJournalId,
            ...(uniqueLegacy ? { auto_match: { code: "wise_transfer_journal_unique_legacy" as const, journal_id: existingJournalId } } : {}),
          });
        }
      }

      const direction = sourceDirectionForWiseDirection(row.direction)!;
      if (existingJournalId !== undefined) {
        // Nothing to write: the assertion binds the journal into the plan
        // digest and execute re-checks it once after all writes.
        alreadyJournalized.push({
          row_index: row.rowIndex,
          row_key: `row:${row.rowIndex}:inter_account`,
          wise_id: row.id,
          date: entry.date,
          booked_amount: entry.amount,
          booked_currency: bookedCurrencyForWiseRow(row),
          source_direction: direction,
          ownership_basis: ownershipBasis,
          existing_journal_id: existingJournalId,
          current_journal_state: existingJournal ?? null,
        });
        continue;
      }
      // G1: Lane B looks only ±1 day plus the transfer-leg window. A journal
      // on the Wise account moving this amount in this direction within the
      // bank-posting scan's 7 days (a hand journal on the other leg's date, a
      // hand-entered Wise row) may already book it: hold, never book again.
      const postedNearby = postedNearbyFor(row, targetDimensionId);
      if (postedNearby.length > 0 &&
        !pushJournalReview("wise_transfer_journal_ambiguous", WISE_TRANSFER_POSTED_NEARBY_REASON, postedNearby)) continue;
      const feeDiffering = feeDifferingFor(row, targetDimensionId);
      if (feeDiffering.length > 0 &&
        !pushJournalReview("wise_transfer_journal_ambiguous", WISE_TRANSFER_FEE_DIFFERS_REASON, feeDiffering)) continue;
      const interAccountType = direction === "IN" ? "D" : "C";
      commands.push({
        version: WISE_COMMAND_VERSION,
        action: "inter_account",
        row_index: row.rowIndex,
        row_key: `row:${row.rowIndex}:inter_account`,
        identity_hash: commandIdentity(row, "inter_account"),
        wise_id: row.id,
        date: entry.date,
        transaction_type: interAccountType,
        source_direction: direction,
        booked_amount: entry.amount,
        booked_currency: bookedCurrencyForWiseRow(row),
        source_amount: row.sourceAmount,
        source_currency: normalizeWiseCurrency(row.sourceCurrency),
        target_amount: row.targetAmount,
        target_currency: normalizeWiseCurrency(row.targetCurrency),
        exchange_rate: row.exchangeRate,
        exchange_rate_orientation: "source_to_target",
        wise_dimension_id: accounts_dimensions_id,
        depends_on: dependsOn,
        counterpart_dimension_id: targetDimensionId,
        flow_source_dimension_id: direction === "IN" ? targetDimensionId : accounts_dimensions_id,
        flow_target_dimension_id: direction === "IN" ? accounts_dimensions_id : targetDimensionId,
        posting_account_id: targetDim.accounts_id,
        posting_dimension_id: targetDim.id,
        ownership_basis: ownershipBasis,
        client_update: ownCompanyClientId !== undefined
          ? { clients_id: ownCompanyClientId }
          : null,
        confirmation_distribution: [{
          related_table: "accounts" as const,
          related_id: targetDim.accounts_id,
          related_sub_id: targetDim.id,
          amount: entry.amount,
        }],
      });
      // Confirming this row books the transfer on the other bank too: an
      // unconfirmed row there for the same transfer then books it twice.
      const mirrors = unbookedCounterpartRows(row, targetDimensionId);
      if (mirrors.length > 0) {
        ownershipReviews.push(forRow(row, {
          ...reviewFor("wise_transfer_counterpart_mirror", mirrorReason(targetDimensionId, mirrors, entry.amount)),
          ledger_transaction_ids: mirrors,
        }));
      }
    }
  }

  // No approved own transfer at all: nothing a mapping could apply to.
  for (const [row, journalId] of pendingMappings) {
    rejectMapping(row, journalId, "the row is not an own transfer approved for inter-account booking");
  }
  ownershipReviews.push(...mappingReviews);

  // Holding a row: it loses all of its commands (main, fee, inter-account)
  // and its created entries, is skipped as "Held for review (<code>): not
  // imported", and carries exactly one review (mapping feedback aside). Only
  // this row's own reviews are replaced: split legs of one Wise ID share
  // row.id. A row whose transfer is already journalized holds only its fee
  // leg: the assertion stays, and the skip and review say so.
  const heldCodes = new Map<WiseRow, WiseTransferReview["code"]>();
  const holdRow = (row: WiseRow, holdReview: WiseTransferReview) => {
    const rowCommands = commands.filter(command => command.row_index === row.rowIndex);
    const commandWiseIds = new Set(rowCommands.map(command => command.wise_id));
    for (const command of rowCommands) commands.splice(commands.indexOf(command), 1);
    for (const entry of [...created]) {
      if (entry.source_row === row || commandWiseIds.has(entry.wise_id)) created.splice(created.indexOf(entry), 1);
    }
    mainCommandKeysByRow.delete(row.rowIndex);
    // The hold review takes the place of the row's first replaced review.
    let at = -1;
    for (const other of [...ownershipReviews]) {
      if (reviewRows.get(other) === row.rowIndex) {
        const index = ownershipReviews.indexOf(other);
        if (at < 0) at = index;
        ownershipReviews.splice(index, 1);
      }
    }
    const journalized = alreadyJournalized.find(assertion => assertion.row_index === row.rowIndex);
    const legId = legIdOf(row);
    const review = journalized === undefined ? holdReview : {
      ...holdReview,
      reason: `${holdReview.reason} Only this transfer's fee leg (FEE:${legId}) is held: the transfer itself is already journalized by journal ${journalized.existing_journal_id}.`,
    };
    skipped.push(journalized === undefined
      ? { wise_id: row.id, reason: `Held for review (${review.code}): not imported`, kind: "held" }
      : {
          wise_id: `FEE:${legId}`,
          reason: `Held for review (${review.code}): fee leg not imported; the transfer is already journalized by journal ${journalized.existing_journal_id}`,
          kind: "held",
          record_id: journalized.existing_journal_id,
        });
    heldCodes.set(row, review.code);
    reviewRows.set(review, row.rowIndex);
    ownershipReviews.splice(at < 0 ? ownershipReviews.length : at, 0, review);
  };
  const wiseSideIndex = buildWiseSideJournalIndex(journalSnapshot, accounts_dimensions_id);
  const registrationJournalIds = (tx: Transaction | undefined): number[] =>
    tx?.id === undefined ? [] : findRegistrationJournal(journalSnapshot, tx.id).map(journal => journal.id!);

  // Exact-label coverage, for a row (transfer or not) that is not an own
  // transfer handled above: when exactly one live journal is labelled with
  // this row's Wise ID, is registered, names no other Wise ID, is not the
  // registration journal of a stored Wise-account row, shows EUR for every
  // posting, and its Wise-account postings move this row's EUR amount in the
  // row's direction (gross, or net of the fee while debiting exactly the fee
  // on the fee account), that journal already books the row. No Wise bank row
  // is created, the assertion binds the journal into the plan digest and
  // execute re-checks it. The counterpart of a booked row is irrelevant, so
  // this precedes the counterpart and identity holds; anything else keeps
  // today's flow.
  // Rows an acknowledgement kept covered by their exact-label journal.
  const exactLabelAcknowledgedIds = new Set<string>();
  for (const entry of [...created]) {
    const row = entry.source_row;
    if (!row || entry.status !== "would_create") continue;
    const decision = transferDecisions.get(row);
    if (decision?.ownershipBasis !== undefined) continue;
    if (legsById.get(row.id)?.length !== 1 || legSuffix.has(row)) continue;
    // A split ID counts as split even when the date filter dropped its other leg.
    if (allRows.some(other => other.rowIndex !== row.rowIndex && other.id === row.id)) continue;
    if (alreadyJournalized.some(assertion => assertion.row_index === row.rowIndex)) continue;
    const mainKey = `row:${row.rowIndex}:main`;
    const mainIndex = commands.findIndex(command => command.row_key === mainKey && command.action === "main_create");
    if (mainIndex < 0 || bookedCurrencyForWiseRow(row) !== "EUR") continue;
    const labelled = journalSnapshot.filter(journal =>
      journal.id !== undefined && !journal.is_deleted && journalLabelledWithWiseId(journal, row.id));
    if (labelled.length !== 1) continue;
    const journal = labelled[0]!;
    const journalId = journal.id!;
    if (journal.registered !== true || hasForeignPostingWithoutBase(journal)) continue;
    if (knownWiseLabels.some(other => other !== row.id && journalLabelledWithWiseId(journal, other))) continue;
    if (journal.operation_type === "TRANSACTION" && existingTx.some(tx =>
      tx.id === journal.operations_id && tx.accounts_dimensions_id === accounts_dimensions_id)) continue;
    const fee = bookedFeeAmountForWiseRow(row);
    const netAmount = wiseLegAmountNetOfFee(row, entry.amount);
    const booksFee = feeAccountDimensionsId !== undefined && (journal.postings ?? []).some(posting =>
      !posting.is_deleted && posting.type === "D" && posting.accounts_dimensions_id === feeAccountDimensionsId &&
      cents(posting.base_amount ?? posting.amount) === cents(fee));
    const feeCommand = commands.find(command => command.row_key === `row:${row.rowIndex}:fee`);
    const feePending = feeCommand !== undefined && feeCommand.booked_currency === "EUR" &&
      cents(feeCommand.booked_amount) === cents(fee);
    // Net of the fee only while the fee row is still to be imported: a stored
    // fee row plus the journal's fee posting is a double expense to review.
    const booksNetOfFee = netAmount !== undefined && booksFee && feePending && wiseLegMoves(journal, row, netAmount);
    // Gross plus an exact fee debit also expenses the fee; importing the fee
    // row would book it twice, so leave such a journal to the normal flow.
    const booksGross = !(booksFee && cents(fee) > 0) && wiseLegMoves(journal, row, entry.amount);
    if (!booksGross && !booksNetOfFee) continue;
    // Skipping the row would hide a second booking of the same movement: the
    // hold pass never sees it. So the main leg's Wise-side evidence (the hold
    // pass's) without this journal, and the stored untagged rows moving its
    // amount in its direction within one day, hold the row and its fee
    // instead. Journals of another Wise ID or of a stored WISE:-tagged row
    // book another movement. An acknowledgement of every such journal keeps
    // the row covered by this journal; a stored row without one of them as
    // its registration journal cannot be acknowledged.
    const mainLeg = wiseMainLeg(row)!;
    const mainLegCents = mainLeg.amounts.map(cents);
    const ownRegistrationTxId = journal.operation_type === "TRANSACTION" ? journal.operations_id : undefined;
    const taggedRegistration = (other: Journal) => other.operation_type === "TRANSACTION" && existingTx.some(tx =>
      tx.id === other.operations_id && tx.accounts_dimensions_id === accounts_dimensions_id && startsWithWiseTag(tx.description, true));
    const otherEvidence = wiseLegEvidence(wiseSideIndex, mainLeg, other =>
      other.id === journalId || labelledWithOtherWiseId(other, row, knownWiseLabels) || taggedRegistration(other));
    const otherJournalIds = sortedUniqueIds(otherEvidence.certain, otherEvidence.uncertain);
    const otherRows = existingTx.filter(tx => isNonVoidTransaction(tx) && tx.id !== undefined && tx.id !== ownRegistrationTxId &&
      !startsWithWiseTag(tx.description, true) && tx.accounts_dimensions_id === accounts_dimensions_id &&
      typeof tx.amount === "number" && mainLegCents.includes(cents(tx.amount)) && withinOneDay(tx.date, mainLeg.date) &&
      [mainLeg.direction, "?"].includes(markedWiseDirection(tx.description)) && !registrationJournalIds(tx).includes(journalId));
    const unacknowledgeableRows = otherRows.filter(tx => !registrationJournalIds(tx).some(id => otherJournalIds.includes(id)));
    const acknowledged = acknowledgedIds.get(row.id);
    const releasedByAcknowledgement = otherJournalIds.length > 0 && unacknowledgeableRows.length === 0 &&
      acknowledged !== undefined && otherJournalIds.every(id => acknowledged.has(id));
    if ((otherJournalIds.length > 0 || otherRows.length > 0) && !releasedByAcknowledgement) {
      const releasable = unacknowledgeableRows.length === 0;
      holdRow(row, {
        wise_id: row.id,
        code: "wise_exact_label_possible_double_booking",
        reason: WISE_EXACT_LABEL_POSSIBLE_DOUBLE_BOOKING_REASON(journalId, releasable),
        source_verified: decision?.sourceVerified ?? false,
        target_verified: decision?.targetVerified ?? false,
        approval_required: false,
        journal_id: journalId,
        ...(otherJournalIds.length > 0 ? { candidate_journal_ids: otherJournalIds } : {}),
        ...(otherEvidence.uncertain.length > 0 ? { uncertain_journal_ids: otherEvidence.uncertain } : {}),
        ...(otherRows.length > 0 ? { ledger_transaction_ids: sortedUniqueIds(otherRows.map(tx => tx.id!)) } : {}),
        ...(releasable ? { required_acknowledgement_ids: otherJournalIds } : {}),
        ...(releasable && acknowledged !== undefined
          ? { unacknowledged_journal_ids: otherJournalIds.filter(id => !acknowledged.has(id)) }
          : {}),
      });
      continue;
    }
    if (releasedByAcknowledgement) exactLabelAcknowledgedIds.add(row.id);

    commands.splice(mainIndex, 1);
    for (const command of commands) {
      if (command.depends_on === mainKey) command.depends_on = null;
    }
    mainCommandKeysByRow.delete(row.rowIndex);
    created.splice(created.indexOf(entry), 1);
    // The ownership review asked whether to book the row as an own transfer;
    // the row is booked already, so it has nothing left to decide.
    const ownershipReviewIndex = decision?.review === undefined ? -1 : ownershipReviews.indexOf(decision.review);
    if (ownershipReviewIndex >= 0) ownershipReviews.splice(ownershipReviewIndex, 1);
    skipped.push({
      wise_id: row.id,
      reason: `Already journalized: journal ${journalId} is labelled with this Wise ID and books this movement on the Wise account; no Wise bank row created${releasedByAcknowledgement
        ? `; journal(s) ${otherJournalIds.join(", ")} acknowledged (acknowledged_journal_holds) as other movements`
        : ""}`,
      kind: "already_journalized",
      record_id: journalId,
    });
    // Net of the fee, the journal books the fee too: booking the fee row
    // would expense it twice.
    if (booksNetOfFee && feeCommand !== undefined) {
      commands.splice(commands.indexOf(feeCommand), 1);
      const feeEntryIndex = created.findIndex(candidate => candidate.wise_id === feeCommand.wise_id);
      if (feeEntryIndex >= 0) created.splice(feeEntryIndex, 1);
      skipped.push({
        wise_id: feeCommand.wise_id,
        reason: `Fee already journalized: journal ${journalId} books this movement net of the fee`,
        kind: "already_journalized",
        record_id: journalId,
      });
    }
    alreadyJournalized.push({
      row_index: row.rowIndex,
      row_key: `row:${row.rowIndex}:exact_label`,
      wise_id: row.id,
      date: entry.date,
      booked_amount: entry.amount,
      booked_currency: "EUR",
      source_direction: entry.source_direction,
      existing_journal_id: journalId,
      current_journal_state: journal,
    });
  }

  // An untagged stored row of the same movement on this account, e.g. a card
  // payment entered by hand. A stored direction marker, when present, must
  // agree. Advisory (the row is still created) unless the stored row is
  // provably this movement (wise_untagged_ledger_unique below).
  const untaggedLookalikes = new Map<WiseCreatedEntry, Transaction[]>();
  for (const entry of created) {
    const currency = entry.source_row ? bookedCurrencyForWiseRow(entry.source_row) : entry.booked_currency;
    if (currency === undefined) continue;
    untaggedLookalikes.set(entry, (storedIndex.untagged.get(entry.date) ?? []).filter(tx =>
      typeof tx.amount === "number" && Math.abs(tx.amount - entry.amount) < 0.005 &&
      (tx.cl_currencies_id ?? "EUR") === currency
    ));
  }
  // Movements a stored lookalike could be instead of this row: every row of
  // the parsed statement (any status, outside the date filter or already
  // imported) by its amount or fee, and every other stored row on the Wise
  // account, WISE:-tagged or not; same cents within one day, any currency
  // (the API reads every row back as EUR) and either direction.
  const wiseBankAccountsId = accountDimensions.find(dimension =>
    dimension.id === accounts_dimensions_id && dimension.is_deleted !== true)?.accounts_id;
  const lookalikeContested = (row: WiseRow, tx: Transaction): boolean => {
    const txCents = Math.round(tx.amount * 100);
    return allRows.some(other => other.rowIndex !== row.rowIndex &&
        withinOneDay(wiseRowDate(other), tx.date) &&
        [bookedAmountForWiseRow(other), bookedFeeAmountForWiseRow(other)].some(amount => Math.round(amount * 100) === txCents)) ||
      existingTx.some(other => other !== tx && other.id !== tx.id && isNonVoidTransaction(other) &&
        other.accounts_dimensions_id === accounts_dimensions_id && typeof other.amount === "number" &&
        Math.round(other.amount * 100) === txCents && withinOneDay(other.date, tx.date));
  };
  // wise_untagged_ledger_unique: the row is not created when its ONLY stored
  // lookalike is CONFIRMED, names this Wise row (untaggedRowNamesWiseRow),
  // could be no other statement row or stored row (lookalikeContested), and
  // its direction and amount are ledger-proven: one registration journal
  // that moves exactly this amount on the Wise account in the row's
  // direction (base EUR, to the cent), with no signed marker contradicting it
  // (provenBankDirection — an unsigned or unverifiable marker proves
  // nothing). A plain card/payment row only: a transfer or a reviewed row
  // keeps its create (and a transfer is then held by its lookalike), even a
  // transfer imported as an ordinary payment, which has neither a review nor
  // an inter-account command.
  const untaggedRowCovers = (entry: WiseCreatedEntry, tx: Transaction): boolean => {
    const row = entry.source_row;
    if (!row || tx.status !== "CONFIRMED" || typeof tx.amount !== "number") return false;
    if (isWiseTransferCandidate(row)) return false;
    if (Math.round(tx.amount * 100) !== Math.round(entry.amount * 100) || (tx.cl_currencies_id ?? "EUR") !== "EUR") return false;
    if (!commands.some(command => command.row_key === `row:${row.rowIndex}:main` && command.action === "main_create")) return false;
    if (commands.some(command => command.row_index === row.rowIndex && command.action === "inter_account")) return false;
    if (alreadyJournalized.some(assertion => assertion.row_index === row.rowIndex)) return false;
    if (ownershipReviews.some(review => review.wise_id === row.id || review.wise_id === entry.wise_id)) return false;
    if (!untaggedRowNamesWiseRow(row, tx) || lookalikeContested(row, tx)) return false;
    const direction = entry.source_direction === "IN" ? "incoming" : "outgoing";
    const journals = findRegistrationJournal(journalSnapshot, tx.id!);
    return journals.length === 1 &&
      journalBankDirection(tx, journals, wiseBankAccountsId) === direction &&
      provenBankDirection(tx, journals, wiseBankAccountsId) === direction &&
      dimensionNetEurCents(journals[0]!, accounts_dimensions_id) ===
        (direction === "incoming" ? 1 : -1) * Math.round(entry.amount * 100);
  };
  for (const [entry, lookalikes] of untaggedLookalikes) {
    const matches = lookalikes.filter(tx => [entry.source_direction, "?"].includes(markedWiseDirection(tx.description)));
    if (matches.length === 0) continue;
    if (lookalikes.length === 1 && untaggedRowCovers(entry, lookalikes[0]!)) {
      const mainKey = `row:${entry.source_row!.rowIndex}:main`;
      commands.splice(commands.findIndex(command => command.row_key === mainKey), 1);
      for (const command of commands) {
        if (command.depends_on === mainKey) command.depends_on = null;
      }
      mainCommandKeysByRow.delete(entry.source_row!.rowIndex);
      created.splice(created.indexOf(entry), 1);
      skipped.push({
        wise_id: entry.wise_id,
        reason: `Already imported (wise_untagged_ledger_unique): confirmed transaction ${lookalikes[0]!.id} without a WISE: tag is the only stored row of this movement on this Wise account; no Wise bank row created`,
        kind: "already_imported",
        record_id: lookalikes[0]!.id!,
        auto_match: { code: "wise_untagged_ledger_unique", transaction_id: lookalikes[0]!.id! },
      });
      continue;
    }
    const untaggedReview: WiseTransferReview = {
      wise_id: entry.wise_id,
      code: "wise_untagged_ledger_match",
      reason: WISE_UNTAGGED_LEDGER_MATCH_REASON,
      source_verified: false,
      target_verified: false,
      approval_required: false,
      ledger_transaction_ids: matches.map(tx => tx.id!),
    };
    // A fee entry has no source row: its command names the row.
    const entryRowIndex = entry.source_row?.rowIndex ?? commands.find(command => command.wise_id === entry.wise_id)?.row_index;
    if (entryRowIndex !== undefined) reviewRows.set(untaggedReview, entryRowIndex);
    ownershipReviews.push(untaggedReview);
  }

  const holdCheckRows: WiseHoldCheckRow[] = [];
  const acknowledgedHolds: WiseAcknowledgedJournalHold[] = [];
  // --- Hold pass: every eligible hinted (transfer) row that still has a
  // command (holdRow above).
  for (const row of eligible) {
    const decision = transferDecisions.get(row);
    const rowCommands = commands.filter(command => command.row_index === row.rowIndex);
    if (decision === undefined || rowCommands.length === 0) continue;
    // 1. Counterpart hold: hard, not releasable, its review is the only one.
    // A row its exact-label journal already books keeps only its fee leg,
    // which is confirmed against the fee account and needs no counterpart.
    const exactLabelled = alreadyJournalized.some(assertion =>
      assertion.row_index === row.rowIndex && assertion.row_key === `row:${row.rowIndex}:exact_label`);
    if (decision.counterpartHold !== undefined && !exactLabelled) {
      holdRow(row, decision.counterpartHold);
      continue;
    }
    const legId = legIdOf(row);
    const pendingMain = rowCommands.some(command => command.action === "main_create");
    const pendingFee = rowCommands.some(command => command.action === "fee_create_and_confirm");
    // Proven coverage, per leg: the row's own already-journalized assertion,
    // the registration journals of the stored rows Wise-ID dedup matched to
    // the leg, and the untagged stored row matched to it. Never a review
    // candidate or another row's stored transaction.
    const mainTag = wiseJournalLabel(legId);
    const untaggedUnique = skipped.find(entry => entry.wise_id === legId && entry.auto_match?.code === "wise_untagged_ledger_unique");
    const mainCoverage = new Set<number>([
      ...alreadyJournalized.filter(assertion => assertion.row_index === row.rowIndex).map(assertion => assertion.existing_journal_id),
      ...registrationJournalIds(claimedMainLegs.get(row)),
      ...(storedIndex.exact.get(mainTag) ?? []).flatMap(registrationJournalIds),
      ...(untaggedUnique?.auto_match?.code === "wise_untagged_ledger_unique"
        ? registrationJournalIds(existingTx.find(tx => tx.id === untaggedUnique.auto_match!.transaction_id))
        : []),
    ]);
    const feeCoverage = new Set<number>([
      ...registrationJournalIds(claimedFeeLegs.get(row)),
      ...(storedIndex.exact.get(wiseFeeTagOf(mainTag)) ?? []).flatMap(registrationJournalIds),
    ]);
    // 2. Exact-ID identity, independent of Lane B, ownership and currency: a
    // live journal labelled with this Wise ID that is not the row's proven
    // coverage means the transfer may already be booked.
    const identityIds = journalSnapshot
      .filter(journal => journal.id !== undefined && !journal.is_deleted && journalLabelledWithWiseId(journal, row.id) &&
        !mainCoverage.has(journal.id) && !feeCoverage.has(journal.id))
      .map(journal => journal.id!)
      .sort((left, right) => left - right);
    if (identityIds.length > 0) {
      const existing = ownershipReviews.find(review => reviewRows.get(review) === row.rowIndex && review.code === "wise_transfer_journal_inconsistent");
      holdRow(row, existing ?? {
        wise_id: row.id,
        code: "wise_transfer_journal_inconsistent",
        reason: WISE_TRANSFER_JOURNAL_INCONSISTENT_REASON,
        source_verified: decision.sourceVerified,
        target_verified: decision.targetVerified,
        approval_required: false,
        candidate_journal_ids: identityIds,
      });
      continue;
    }
    // 3. Other hard holds: a stored untagged lookalike of this transfer.
    const commandWiseIds = new Set(rowCommands.map(command => command.wise_id));
    const untaggedMatch = ownershipReviews.find(review => review.code === "wise_untagged_ledger_match" && commandWiseIds.has(review.wise_id));
    if (untaggedMatch) {
      holdRow(row, { ...untaggedMatch, wise_id: row.id, reason: WISE_UNTAGGED_LEDGER_MATCH_TRANSFER_REASON });
      continue;
    }
    // 4. Wise-side evidence of every pending leg, minus that leg's coverage,
    // plus the ambiguous review's candidates.
    const skipOtherLabelled = (journal: Journal) => labelledWithOtherWiseId(journal, row, knownWiseLabels) ||
      otherWiseRegistration(journal, row, accounts_dimensions_id, existingTx, journalSnapshot);
    const mainLeg = pendingMain ? wiseMainLeg(row) : undefined;
    const feeLeg = pendingFee ? wiseFeeLeg(row) : undefined;
    const evidenceFor = (leg: WiseLeg | undefined, coverage: Set<number>) => {
      const evidence = leg === undefined ? { certain: [], uncertain: [] } : wiseLegEvidence(wiseSideIndex, leg, skipOtherLabelled);
      return {
        certain: evidence.certain.filter(id => !coverage.has(id)),
        uncertain: evidence.uncertain.filter(id => !coverage.has(id)),
      };
    };
    const mainEvidence = evidenceFor(mainLeg, mainCoverage);
    const amountFeeEvidence = evidenceFor(feeLeg, feeCoverage);
    // A journal with this transfer's fee label in this currency may book this
    // leg's fee whatever its amount or split-leg number: it holds the fee.
    const sameTransferFeeIds = feeLeg === undefined ? [] : journalSnapshot
      .filter(journal => journal.id !== undefined && !journal.is_deleted && !feeCoverage.has(journal.id) && labelledAsSameTransferFee(journal, row))
      .map(journal => journal.id!);
    // B2: a fee-only or combined hand journal as far away as the principal checks reach.
    // The row's own proven main coverage books the payment, not the fee (as in the fee pass).
    const handBookedFeeIds = feeLeg === undefined ? [] :
      wiseFeeHandBookingEvidence(wiseSideIndex, row, skipOtherLabelled).filter(id => !feeCoverage.has(id) && !mainCoverage.has(id));
    const feeEvidence = {
      certain: sortedUniqueIds(amountFeeEvidence.certain, handBookedFeeIds),
      uncertain: sortedUniqueIds(amountFeeEvidence.uncertain, sameTransferFeeIds),
    };
    const otherNumberedFeeIds = sortedUniqueIds(sameTransferFeeIds.filter(id => normalizeReference(
      journalSnapshot.find(journal => journal.id === id)?.document_number).toUpperCase() !== wiseFeeDocumentNumber(legId).toUpperCase()));
    const ambiguous = ownershipReviews.find(review => reviewRows.get(review) === row.rowIndex && review.code === "wise_transfer_journal_ambiguous") ??
      pendingReleaseReviews.get(row);
    const evidenceIds = sortedUniqueIds(
      mainEvidence.certain, mainEvidence.uncertain, feeEvidence.certain, feeEvidence.uncertain,
      ambiguous?.candidate_journal_ids ?? [],
    );
    // 5. Decision: no evidence keeps the row; an acknowledgement listing
    // every evidence journal releases it into the ordinary flow.
    const acknowledged = acknowledgedIds.get(row.id);
    const unacknowledged = evidenceIds.filter(id => acknowledged?.has(id) !== true);
    if (evidenceIds.length === 0 || (acknowledged !== undefined && unacknowledged.length === 0)) {
      if (evidenceIds.length > 0) acknowledgedHolds.push({ wise_id: row.id, journal_ids: evidenceIds });
      holdCheckRows.push({
        row_index: row.rowIndex,
        wise_id: row.id,
        legs: {
          ...(mainLeg ? { main: { leg: mainLeg, coverage: sortedUniqueIds(mainCoverage) } } : {}),
          ...(feeLeg ? { fee: { leg: feeLeg, coverage: sortedUniqueIds(feeCoverage) } } : {}),
        },
        ...(evidenceIds.length > 0 ? { acknowledged_ids: evidenceIds } : {}),
        ...((claimedByOtherRowsOf.get(row.rowIndex)?.length ?? 0) > 0 ? { claimed_by_other_rows: claimedByOtherRowsOf.get(row.rowIndex)! } : {}),
      });
      continue;
    }
    // 6. Hold, with the full union to acknowledge from the first response.
    const uncertainIds = sortedUniqueIds(mainEvidence.uncertain, feeEvidence.uncertain);
    const feeLegIds = sortedUniqueIds(feeEvidence.certain, feeEvidence.uncertain);
    // The hold drops the fee command too: a fee no journal books stays visible as
    // unbooked, so "the transfer is already booked" never leaves it out (Astra M2).
    const unbookedFee = feeLeg !== undefined && feeLegIds.length === 0
      ? { wise_id: `FEE:${legId}`, amount: feeLeg.amounts[0]!, currency: feeLeg.currency, document_number: wiseFeeDocumentNumber(legId) }
      : undefined;
    // Only a hand-booked fee further than one day away: the ambiguous hold, not "within one day".
    const nearIds = new Set(sortedUniqueIds(mainEvidence.certain, mainEvidence.uncertain,
      amountFeeEvidence.certain, amountFeeEvidence.uncertain, sameTransferFeeIds));
    const onlyHandBookedFee = evidenceIds.every(id => !nearIds.has(id) && handBookedFeeIds.includes(id));
    const base: WiseTransferReview = ambiguous ?? {
      wise_id: row.id,
      code: onlyHandBookedFee ? "wise_transfer_journal_ambiguous" : "wise_transfer_journal_existing_elsewhere",
      reason: onlyHandBookedFee ? WISE_FEE_BOOKED_NEARBY_REASON : WISE_TRANSFER_JOURNAL_EXISTING_ELSEWHERE_REASON,
      source_verified: decision.sourceVerified,
      target_verified: decision.targetVerified,
      approval_required: false,
      candidate_journal_ids: evidenceIds,
    };
    const otherNumberedFeeNote = otherNumberedFeeIds.length > 0
      ? ` ${otherNumberedFeeIds.length === 1 ? `Journal ${otherNumberedFeeIds[0]} carries` : `Journals ${otherNumberedFeeIds.join(", ")} carry`} ` +
        `this transfer's fee label in ${feeLeg!.currency} but not this leg's own (${wiseFeeDocumentNumber(legId)}); ` +
        "split-leg numbers follow the export's row order and contents, so ask the owner whether one of them books this leg's fee " +
        `(${feeLeg!.amounts[0]!} ${feeLeg!.currency}). If one does, no further fee booking is needed (the principal still needs its own proof); acknowledge them only when the owner confirms each books another leg's fee.`
      : "";
    holdRow(row, {
      ...base,
      ...(otherNumberedFeeNote !== "" ? { reason: `${base.reason}${otherNumberedFeeNote}` } : {}),
      ...(unbookedFee !== undefined ? {
        reason: `${base.reason} No listed journal books this transfer's fee (${unbookedFee.amount} ${unbookedFee.currency}, ${unbookedFee.wise_id}): ` +
          "if a listed journal is this transfer, the fee is still unbooked and stays unresolved until the owner approves a fee-only booking " +
          `(a journal on the Wise account with document_number ${unbookedFee.document_number}, so a re-import recognises it). ` +
          "Never use acknowledged_journal_holds for that: it would book the transfer again.",
        unbooked_fee: unbookedFee,
      } : {}),
      required_acknowledgement_ids: evidenceIds,
      ...(uncertainIds.length > 0 ? { uncertain_journal_ids: uncertainIds } : {}),
      ...(feeLegIds.length > 0 ? { fee_leg_journal_ids: feeLegIds } : {}),
      ...(acknowledged !== undefined ? { unacknowledged_journal_ids: unacknowledged } : {}),
    });
  }

  applyWiseFeeHolds(
    { eligible, transferDecisions, legIdOf, existingTx, journalSnapshot, accountsDimensionsId,
      sourceRowOf, knownWiseLabels, wiseSideIndex, alreadyJournalized, registrationJournalIds, acknowledgedIds },
    { commands, created, acknowledgedHolds, holdRow, skipped, heldCodes, reviewRows, ownershipReviews, holdCheckRows },
  );

  // FX is last so a prior hold retains its own review.
  if (fxOutcomes !== undefined) {
    applyFrozenWiseFx(
      { eligible, transferDecisions, legIdOf, legsById, fxOutcomes },
      { commands, created, acknowledgedHolds, holdRow, holdCheckRows },
    );
  }

  // Astra high B3: an earlier write of this Wise ID in this process has an
  // unknown outcome and a fresh read does not show it yet (the API list can lag
  // a write): every row of the ID that would write is held, after every other
  // pass, so no new plan books the movement a second time.
  for (const row of eligible) {
    const pending = [...(pendingWriteTags ?? [])].filter(([tag]) => wiseLegTagMatch(wiseTagIdPart(tag), row.id) !== undefined);
    if (pending.length === 0 || !commands.some(command => command.row_index === row.rowIndex)) continue;
    const transactionIds = sortedUniqueIds(...pending.map(([, ids]) => ids));
    holdRow(row, {
      wise_id: row.id,
      code: "wise_write_outcome_pending",
      reason: WISE_WRITE_OUTCOME_PENDING_REASON(transactionIds),
      source_verified: false,
      target_verified: false,
      approval_required: false,
      ...(transactionIds.length > 0 ? { ledger_transaction_ids: transactionIds } : {}),
    });
  }

  // not_own_transfer_ids on a row held for its counterpart: the hold stays,
  // and the conflict is reported unbound to the row (as an unused
  // acknowledgement is), so holdRow never replaces it.
  for (const row of eligible) {
    const conflict = transferDecisions.get(row)?.notOwnConflict;
    if (conflict !== undefined && heldCodes.has(row) && !ownershipReviews.includes(conflict)) ownershipReviews.push(conflict);
  }

  // Transfer rows imported as ordinary payments, once per Wise ID: info for
  // the owner, not a review. A held row has lost its create and is not listed.
  const transfersTreatedAsPayments: WiseTransferTreatedAsPayment[] = [];
  for (const row of eligible) {
    const basis = transferDecisions.get(row)?.externalPayment;
    if (basis === undefined || transfersTreatedAsPayments.some(entry => entry.wise_id === row.id)) continue;
    if (!commands.some(command => command.row_key === `row:${row.rowIndex}:main` && command.action === "main_create")) continue;
    transfersTreatedAsPayments.push({ wise_id: row.id, basis });
  }

  // acknowledged_journal_holds entries that release nothing are reported, as
  // an unused journalized_transfer_ids mapping is. A row still held by a
  // releasable hold already names the journals its acknowledgement missed.
  for (const acknowledgement of acknowledgedJournalHolds) {
    if (acknowledgedHolds.some(hold => hold.wise_id === acknowledgement.wise_id) ||
      exactLabelAcknowledgedIds.has(acknowledgement.wise_id)) continue;
    const legs = eligible.filter(row => row.id === acknowledgement.wise_id);
    const codes = legs.flatMap(row => heldCodes.get(row) ?? []);
    // An FX hold is not a journal hold: the acknowledgement may still apply
    // once the rate is available, so it is not reported as unused.
    if (codes.some(code => code === "wise_transfer_journal_ambiguous" || code === "wise_transfer_journal_existing_elsewhere" ||
      code === "wise_exact_label_possible_double_booking" || code === "wise_fee_journal_existing_elsewhere" ||
      code === "wise_fx_rate_unavailable")) continue;
    const why = legs.length === 0
      ? "no eligible row of this statement has this Wise ID"
      : !legs.some(isWiseTransferCandidate)
        ? "the row is not a Wise transfer row, and only transfer rows and a pending fee are held by journals"
        : codes.length > 0
          ? `the row is held for ${codes[0]}, which an acknowledgement cannot release`
          : "the row is not held by a journal on the Wise account, so there is nothing to release";
    ownershipReviews.push({
      wise_id: acknowledgement.wise_id,
      code: "unused_acknowledgement",
      reason: `This acknowledged_journal_holds entry was not used: ${why}.`,
      source_verified: false,
      target_verified: false,
      approval_required: false,
    });
  }

  // counterpart_overrides entries that decided nothing are reported, as an
  // unused acknowledgement is.
  for (const override of counterpartOverrides) {
    const legs = eligible.filter(row => row.id === override.wise_id);
    if (legs.some(row => transferDecisions.get(row)?.counterpartOverrideApplied === true)) continue;
    const why = legs.length === 0
      ? "no eligible row of this statement has this Wise ID"
      : !legs.some(isWiseTransferCandidate)
        ? "the row is not a Wise transfer row"
        : "the row has no own-account evidence on another bank account to choose from (an override only picks among the evidenced bank accounts; for a row without evidence pass inter_account_dimension_id)";
    ownershipReviews.push({
      wise_id: override.wise_id,
      code: "unused_counterpart_override",
      reason: `This counterpart_overrides entry was not used: ${why}.`,
      source_verified: false,
      target_verified: false,
      approval_required: false,
    });
  }

  const { fixes: invoiceFixCandidates, foreignInvoiceNotes } = decideWiseInvoiceFixes(eligible, allPurchaseInvoices);

  return {
    claimedLegs,
    commands,
    created,
    skipped,
    mainCommandKeysByRow,
    ownershipReviews: [...ownershipReviews, ...unconfirmed],
    invoiceFixCandidates,
    foreignInvoiceNotes,
    alreadyJournalized,
    // Provisional fee commands left after every pass: the caller resolves the
    // fee dimension and the Wise client and projects again.
    feeResolutionRequired: (!feeAccountDimensionsId || !wiseClientId) &&
      commands.some(command => command.action === "fee_create_and_confirm"),
    holdCheckRows,
    acknowledgedHolds,
    transfersTreatedAsPayments,
  };
}

type WisePassRows = Pick<WiseProjectionInput, "eligible" | "transferDecisions"> & {
  legIdOf: (row: WiseRow) => string;
};

type WisePassEffects = Pick<WiseProjectionOutput, "commands" | "created" | "acknowledgedHolds"> & {
  // Removes the row's commands, created entries and main key, replacing any
  // reviews in place and appending the appropriate skip for that row.
  holdRow: (row: WiseRow, review: WiseTransferReview) => void;
};

type FeeEvidence = WisePassRows & Pick<WiseProjectionInput,
  "existingTx" | "journalSnapshot" | "accountsDimensionsId"
> & {
  sourceRowOf: (tx: Transaction) => WiseRow | undefined;
  knownWiseLabels: readonly string[];
  wiseSideIndex: WiseSideJournalIndex;
  alreadyJournalized: readonly WiseAlreadyJournalizedAssertion[];
  registrationJournalIds: (tx: Transaction | undefined) => number[];
  acknowledgedIds: ReadonlyMap<string, ReadonlySet<number>>;
};

type FeeEffects = WisePassEffects & Pick<WiseProjectionOutput, "skipped" | "ownershipReviews" | "holdCheckRows"> & {
  heldCodes: Map<WiseRow, WiseTransferReview["code"]>;
  reviewRows: Map<WiseTransferReview, number>;
};

/** Use identical journal evidence at preview, fee creation and confirmation. */
export function nonTransferFeeJournalIds(
  row: WiseRow, legId: string, feeLeg: WiseLeg, ownJournals: ReadonlySet<number>,
  { journalSnapshot, wiseSideIndex, knownWiseLabels, existingTx, accountsDimensionsId, sourceRowOf }:
    Pick<FeeEvidence, "journalSnapshot" | "wiseSideIndex" | "knownWiseLabels" | "existingTx" | "accountsDimensionsId" | "sourceRowOf">,
): number[] {
  // Only a proven sibling assignment separates same-currency split fees.
  // The numeric tag suffix alone is unreliable in reordered or partial exports.
  const otherTaggedRegistration = (journal: Journal) => journal.operation_type === "TRANSACTION" && existingTx.some(tx =>
    tx.id !== undefined && tx.id === journal.operations_id && tx.accounts_dimensions_id === accountsDimensionsId && wiseTag(tx.description) &&
    !conflictsWithWiseLeg(tx, row, "fee", sourceRowOf(tx)));
  // A split ID's generated leg (FEE:<id>:<CCY>) is also matched by the unsuffixed fee reference
  // (WISE:FEE:<id>): it cannot say which leg's fee it books, so every fee leg of the ID is held (Astra rr1 C2).
  const feeKeys = [...new Set([legId, row.id])].flatMap(id => [`WISE:FEE:${id}`, `FEE:${id}`])
    .flatMap(reference => bankReferenceLookupKey(reference) ?? []);
  const labelledAsThisFee = (journal: Journal) =>
    journalDocumentReferenceKeys(journal.document_number).some(key => feeKeys.includes(key)) || labelledAsSameTransferFee(journal, row);
  // The row's own proven main coverage books the payment, not the fee: it is no amount
  // evidence (Astra full2 C2). A fee label on it still holds, through identityIds below.
  const skip = (journal: Journal) => !labelledAsThisFee(journal) && (
    labelledWithOtherWiseId(journal, row, knownWiseLabels) || otherTaggedRegistration(journal) ||
    (journal.id !== undefined && ownJournals.has(journal.id)));
  const amountEvidence = wiseLegEvidence(wiseSideIndex, feeLeg, skip);
  // B2: a fee-only or combined hand journal up to 7 days away.
  const handBookedIds = wiseFeeHandBookingEvidence(wiseSideIndex, row, skip);
  const identityIds = journalSnapshot
    .filter(journal => journal.id !== undefined && !journal.is_deleted && (
      labelledAsThisFee(journal) ||
      (journalLabelledWithWiseId(journal, row.id) && !ownJournals.has(journal.id))))
    .map(journal => journal.id!);
  return sortedUniqueIds(amountEvidence.certain, amountEvidence.uncertain, handBookedIds, identityIds);
}

function applyWiseFeeHolds(
  { eligible, transferDecisions, legIdOf, existingTx, journalSnapshot, accountsDimensionsId, sourceRowOf,
    knownWiseLabels, wiseSideIndex, alreadyJournalized, registrationJournalIds, acknowledgedIds }: FeeEvidence,
  { commands, created, acknowledgedHolds, holdRow, skipped, heldCodes, reviewRows, ownershipReviews, holdCheckRows }: FeeEffects,
): void {
  // --- Fee pass (C2): a non-transfer row whose fee command survives (e.g. a
  // fee-only retry after an interrupted import) is held when a journal on the
  // Wise account may already book that fee: one moving the fee out within one
  // day, or one labelled with the fee's or the row's Wise ID. Journals of
  // another Wise ID, registration journals of distinct WISE:-tagged rows and the
  // row's own exact-label or main registration journal book other movements.
  for (const row of eligible) {
    if (transferDecisions.get(row) !== undefined) continue;
    const feeCommand = commands.find(command => command.row_index === row.rowIndex && command.action === "fee_create_and_confirm");
    const feeLeg = feeCommand === undefined ? undefined : wiseFeeLeg(row);
    if (feeCommand === undefined || feeLeg === undefined) continue;
    const legId = legIdOf(row);
    const ownJournals = new Set<number>([
      ...alreadyJournalized.filter(assertion => assertion.row_index === row.rowIndex).map(assertion => assertion.existing_journal_id),
      ...existingTx.filter(tx => wiseTag(tx.description) === `WISE:${legId}`).flatMap(registrationJournalIds),
    ]);
    const evidenceIds = nonTransferFeeJournalIds(row, legId, feeLeg, ownJournals, {
      existingTx, journalSnapshot, accountsDimensionsId, knownWiseLabels, wiseSideIndex, sourceRowOf,
    });
    const acknowledged = acknowledgedIds.get(row.id);
    if (evidenceIds.length === 0 || evidenceIds.every(id => acknowledged?.has(id))) {
      if (evidenceIds.length) acknowledgedHolds.push({ wise_id: row.id, journal_ids: evidenceIds });
      holdCheckRows.push({
        row_index: row.rowIndex, wise_id: row.id,
        nonTransferFee: { legId, mainJournalIds: [...ownJournals] },
        legs: { fee: { leg: feeLeg, coverage: [] } },
        ...(evidenceIds.length ? { acknowledged_ids: evidenceIds } : {}),
      });
      continue;
    }
    const review: WiseTransferReview = {
      wise_id: row.id,
      code: "wise_fee_journal_existing_elsewhere",
      reason: `Journal(s) ${evidenceIds.join(", ")} on the Wise account may already book this row's fee. Show them to the owner. ` +
        "If one books this fee, nothing more is needed. Only if the owner confirms each is a different movement, " +
        "rerun with acknowledged_journal_holds listing all of them.",
      source_verified: false,
      target_verified: false,
      approval_required: false,
      candidate_journal_ids: evidenceIds,
      required_acknowledgement_ids: evidenceIds,
      fee_leg_journal_ids: evidenceIds,
      ...(acknowledged !== undefined ? { unacknowledged_journal_ids: evidenceIds.filter(id => !acknowledged.has(id)) } : {}),
    };
    if (commands.some(command => command.row_index === row.rowIndex && command.action === "main_create")) {
      holdRow(row, review);
      continue;
    }
    // The payment row is already stored: hold only the fee leg.
    commands.splice(commands.indexOf(feeCommand), 1);
    const feeEntryIndex = created.findIndex(entry => entry.wise_id === feeCommand.wise_id);
    if (feeEntryIndex >= 0) created.splice(feeEntryIndex, 1);
    skipped.push({
      wise_id: `FEE:${legId}`,
      reason: "Held for review (wise_fee_journal_existing_elsewhere): fee leg not imported; the payment row is already stored",
      kind: "held",
    });
    heldCodes.set(row, review.code);
    reviewRows.set(review, row.rowIndex);
    ownershipReviews.push(review);
  }
}

type WiseFxInput = WisePassRows & {
  legsById: ReadonlyMap<string, readonly WiseRow[]>;
  fxOutcomes: FrozenFxOutcomes;
};

function applyFrozenWiseFx(
  { eligible, transferDecisions, legIdOf, legsById, fxOutcomes }: WiseFxInput,
  { commands, created, acknowledgedHolds, holdRow, holdCheckRows }: WisePassEffects & Pick<WiseProjectionOutput, "holdCheckRows">,
): void {
  // --- FX pass: every non-EUR main or fee create carries the ECB rate the dry
  // run froze for its row date as currency_rate (FOREIGN units per 1 EUR): the
  // API refuses a non-EUR row without one and stores base_amount =
  // round(amount / rate, 2), the EUR amount a fee's confirmation distribution
  // must sum to. A missing or failed rate holds the row and its fee (never a
  // guessed rate, never 1); other rows are unaffected. Last, so a hold above
  // keeps its own review.
  const foreignCreatesOf = (row: WiseRow) => commands.filter((command): command is MainCreateCommand | FeeCreateCommand =>
    command.row_index === row.rowIndex && command.action !== "inter_account" && command.booked_currency !== "EUR");
  // The first missing or failed rate of each Wise ID: every leg of that ID
  // (a split conversion's EUR and foreign legs) is held together, so the
  // movement is never booked half-way.
  const failedById = new Map<string, { currency: string; date: string; code: string }>();
  for (const row of eligible) {
    if (failedById.has(row.id)) continue;
    for (const command of foreignCreatesOf(row)) {
      const outcome = replayApplicableFx(fxOutcomes, command.booked_currency, command.date);
      if (!outcome.ok) {
        failedById.set(row.id, { currency: command.booked_currency, date: command.date, code: outcome.code });
        break;
      }
    }
  }
  for (const row of eligible) {
    const failed = failedById.get(row.id);
    if (failed !== undefined) {
      if (!commands.some(command => command.row_index === row.rowIndex)) continue;
      const decision = transferDecisions.get(row);
      holdRow(row, {
        wise_id: legIdOf(row),
        code: "wise_fx_rate_unavailable",
        reason: WISE_FX_RATE_UNAVAILABLE_REASON(failed.currency, failed.date, failed.code,
          (legsById.get(row.id)?.length ?? 1) > 1, decision?.ownershipBasis !== undefined),
        source_verified: decision?.sourceVerified ?? false,
        target_verified: decision?.targetVerified ?? false,
        approval_required: false,
      });
      // A released journal hold no longer applies: the row writes nothing.
      for (const hold of [...acknowledgedHolds]) {
        if (hold.wise_id === row.id) acknowledgedHolds.splice(acknowledgedHolds.indexOf(hold), 1);
      }
      continue;
    }
    for (const command of foreignCreatesOf(row)) {
      const outcome = replayApplicableFx(fxOutcomes, command.booked_currency, command.date);
      if (!outcome.ok) continue;
      const fx: WiseCommandFx = { ...ecbProvenanceFingerprint(outcome.rate), eur_amount: eurAmountAtRate(command.booked_amount, outcome.rate.rate) };
      command.fx = fx;
      command.create_payload.currency_rate = Number(outcome.rate.rate);
      // Distribution amounts are base EUR (the server's base_amount).
      if (command.action === "fee_create_and_confirm") {
        command.confirmation_distribution = (command.confirmation_distribution ?? []).map(distribution => ({ ...distribution, amount: fx.eur_amount }));
      }
      const entry = created.find(candidate => candidate.wise_id === command.wise_id);
      if (entry !== undefined) {
        entry.currency_rate = fx.rate;
        entry.currency_rate_date = fx.rate_date;
        entry.eur_amount = fx.eur_amount;
      }
    }
  }
  // Only rows that still write are re-checked at execute.
  for (const check of [...holdCheckRows]) {
    if (!commands.some(command => command.row_index === check.row_index)) holdCheckRows.splice(holdCheckRows.indexOf(check), 1);
  }
}
