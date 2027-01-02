import { textForProfile } from "../tool-profile.js";
import { noteNotStarted, stopBeforeNextItem } from "../invocation-stop.js";
import { WISE_LANE_B_GAP_DAYS, WISE_MANUAL_LOOKALIKE_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import {
  firstSpaceToken,
  isStrictImporterWiseDescription,
  lenientWiseTag,
  mentionsWiseTag,
  reviewedWiseTagId,
  startsWithReviewedTag,
  startsWithWiseTag,
  wiseDirectionMarker,
  wiseTagIdentity,
} from "../ledger-markers/description-codec.js";
import { createHash } from "node:crypto";
import type { AccountDimension, BankAccount, Client, Journal, Transaction } from "../types/api.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import {
  assertFileInputSnapshotIdentity,
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  planBoundFileReference,
  storedSourceBindings,
  type SourceReReadFailureReason,
  type FileInputSource,
  type FileInputSnapshot,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import {
  PlanStoreError,
  type ExecutionPlanInput,
  type PlanData,
  type PlanRecord,
  type StoredExecutionPlan,
} from "../plan-store.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { isRecord } from "../record-utils.js";
import { logAudit } from "../audit-log.js";
import { reportProgress } from "../progress.js";
import { isNonVoidTransaction } from "../transaction-status.js";
import { signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { snapshotBankTransaction } from "../banking/transaction-material-snapshot.js";
import { journalBankDirection } from "../bank-transaction-journal-direction.js";
import { findRegistrationJournal } from "../banking/receipt-ledger-check.js";
import { reviewedFxOf, wiseActivityConflictKey } from "./activity-identity.js";
import type { ReviewedActivity } from "./activity.js";
import { createBankTransaction, effectiveBankTransactionFields } from "../bank-transaction-create.js";
import { accountBindingRefusal } from "../banking/account-binding-refusal.js";
import { hasPayrollWording, payrollLiabilityCandidates, resolvePayrollLiability, salaryPaymentEvidence } from "../banking/salary-payment.js";
import { isMutationIndeterminate, MutationIndeterminateError } from "../mutation-outcome.js";
import { CompanySwitchConfirmationRequiredError } from "../connection-safety.js";
import { BookingGuard, companyLedgerLockScope } from "../booking-guard.js";
import { findDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import { LockBusyError, withOwnedFileLock } from "../file-lock.js";
import { tmpdir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { buildBankDimensionCandidates } from "../resolution/bank-account-resolution.js";
import { buildBankAccountLookups } from "../tools/inter-account-utils.js";
import { camtRecheckWindow, selectClientByName } from "../camt/executor.js";
import { pendingWriteIdentities, recordPendingCamtWrite, resolveRemovedPendingWrites } from "../camt/pending-writes.js";
import { isLiveClient } from "../api/clients.api.js";
import { companyIdentityKey, normalizeCompanyName, sameCompanyIdentity } from "../company-name.js";
import { roundMoney } from "../money.js";
import {
  ecbProvenanceFingerprint,
  readFrozenFxOutcomes,
  resolveFrozenFxOutcomes,
  type EcbRateDeps,
  type FrozenFxOutcomes,
  type FxOutcome,
} from "../fx/ecb-rates.js";
import { resolveWiseRowCounterparts, wiseCounterpartHoldReview } from "./counterpart.js";
import {
  bankIdentitiesByDimension,
  bookedAmountForWiseRow,
  ownSideAmountForWiseRow,
  classifyWiseOwnTransfer,
  counterpartyNameForWiseRow,
  isJarTransfer,
  isPositiveSafeInteger,
  isWiseClientName,
  isWiseCounterpartyName,
  isWiseOwnActivityRow,
  isWiseTransferCandidate,
  normalizeWiseCompanyName,
  normalizeWiseDirection,
  preflightWiseCsv,
  resolveOwnCompanyClientId,
  resolveWiseCardClientFromHistory,
  resolveWiseFeeAccountDimensionId,
  sourceDirectionForWiseDirection,
  uniqueActivePostingDimensions,
  validateWiseDateRange,
  wiseCardClientEvidence,
  wiseExternalEndpointIsForeign,
  wiseRowAmounts,
  wiseRowDate,
} from "./preflight.js";
import { presentWiseForeignInvoiceNote, presentWiseInvoiceDecision } from "./invoice-presentation.js";
import {
  activityJournalConflict,
  approvalDigest,
  buildWiseSideJournalIndex,
  createdTransactionMatchesApprovedPayload,
  exactStateMatches,
  journalClaimsActivityId,
  journalLabelledWithWiseId,
  dimensionNetEurCents,
  knownWiseLabelsFor,
  labelledAsSameTransferFee,
  labelledWithOtherWiseId,
  matchWiseLegTag,
  nonTransferFeeJournalIds,
  otherWiseRegistration,
  orderedIdsEqual,
  projectWiseCommands,
  sortedUniqueIds,
  conflictsWithWiseLeg,
  storedRowNamesWiseCounterparty,
  wiseTag,
  wisePlanCommandId,
  wisePlanReviewProjection,
  wiseFxKeys,
  wiseRowNeedsClientResolution,
  wiseFeeHandBookingEvidence,
  wiseLegEvidence,
  wiseStoredReference,
  wiseTransferFeeDiffering,
  wiseTransferPostedNearby,
  WISE_APPROVAL_DOMAIN,
  WISE_COMMAND_VERSION,
  WISE_PLAN_COMMAND_CATEGORY,
  WISE_PLAN_DOMAIN,
} from "./projection.js";
import type {
  FeeCreateCommand,
  ImportRejectedField,
  WiseCounterpartOverride,
  InterAccountCommand,
  MainCreateCommand,
  WiseCreatedEntry,
  WiseImportCommand,
  WiseInterAccountResult,
  WiseAcknowledgedJournalHold,
  WiseClientResolution,
  WiseJournalizedTransferMapping,
  WiseRow,
  WiseSkippedEntry,
  WiseSkippedJarRow,
  WiseTransferDecision,
  WiseTransferReview,
} from "./types.js";
import { createWiseLedgerRecheck, WiseLedgerReadsDisagreeError } from "./recheck-window.js";
import type { WiseProjectionInput } from "./projection.js";
import type { WiseImportRenderData } from "./presenter.js";

const WISE_MAX_FILE_SIZE = 10 * 1024 * 1024;

// EXECUTION LOCK: a module-level, per-connection serialization gate. Two Wise
// executes against the same connection never interleave their read-then-write
// windows. Kept module-level (not per-instance) exactly as before.
const wiseExecutionLocks = new Map<string, Promise<void>>();

async function acquireWiseExecutionLock(key: string): Promise<() => Promise<void>> {
  const previous = wiseExecutionLocks.get(key) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const tail = previous.then(() => gate);
  wiseExecutionLocks.set(key, tail);
  await previous;
  const releaseQueue = () => {
    releaseGate();
    if (wiseExecutionLocks.get(key) === tail) wiseExecutionLocks.delete(key);
  };
  // Another process (a second MCP client of the same company) waits on the file.
  const lockPath = resolvePath(
    process.env.EARVELDAJA_LOCK_DIR ?? resolvePath(tmpdir(), "e-arveldaja-mcp-locks"),
    `${createHash("sha256").update(key).digest("hex")}.lock`,
  );
  try {
    return await new Promise<() => Promise<void>>((acquired, failed) => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const done = withOwnedFileLock(lockPath, async () => {
        acquired(async () => { release(); await done.catch(() => undefined); releaseQueue(); });
        await held;
      }, { timeoutMs: 30_000, pollMs: 25 });
      done.catch(failed);
    });
  } catch (error) {
    releaseQueue();
    throw error;
  }
}

/** What to do with an own-transfer Wise row left in PROJECT. When a
 * precondition blocked the confirm (a journal that may already book the
 * transfer, a changed client or counterpart), confirming it by hand could book the transfer twice. */
export function interAccountOrphanHint(apiId: number, blockedByPrecondition: boolean, clientUpdated: boolean): string {
  const client = clientUpdated
    ? " Its client was already set to the company's own client before the confirm failed."
    : "";
  const where = textForProfile(" on the standard or full profile");
  return blockedByPrecondition
    ? `Transaction ${apiId} was created but left in PROJECT status because a check stopped the confirmation (see the status).${client} If a journal already books it, delete the row after the owner approves (delete_transaction(${apiId})${where}). Otherwise run reconcile_bank_transactions mode 'inter_account_dry_run'; a rerun of the import skips this row.`
    : `Transaction ${apiId} was created but left in PROJECT status. Rerunning the import will skip it via wise_id dedup.${client} Confirm it with confirm_transaction(${apiId})${where} against the target bank account, or after the owner approves delete_transaction(${apiId}) and rerun.`;
}

/** The fee dimension when it is given or unambiguous, else undefined (the
 * strict resolveWiseFeeAccountDimensionId reports why once a fee row needs it). */
function optionalWiseFeeAccountDimensionId(
  accountDimensions: AccountDimension[],
  feeAccountDimensionId: number | undefined,
  deprecatedFeeAccountRelationId: number | undefined,
): number | undefined {
  try {
    return resolveWiseFeeAccountDimensionId(accountDimensions, feeAccountDimensionId, deprecatedFeeAccountRelationId);
  } catch {
    return undefined;
  }
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export type WiseFailure =
  | { kind: "preflight"; rejected: ImportRejectedField[] }
  | { kind: "plan_store_error"; code: string; message: string }
  | { kind: "plan_handle_required" }
  | { kind: "digest_mismatch" }
  | { kind: "plan_drift"; detail: string; reason?: SourceReReadFailureReason }
  | { kind: "ownership_reapproval_required" }
  | { kind: "wise_client_not_found" }
  | { kind: "wise_activity_account_mismatch" }
  | { kind: "wise_activity_csv_conflict"; detail: string }
  | { kind: "wise_activity_review_required"; detail?: string }
  | { kind: "wise_dimension_not_bank_account" };

export type WiseRunResult =
  | { readonly ok: true; readonly data: WiseImportRenderData }
  | { readonly ok: false; readonly failure: WiseFailure };

/**
 * Thrown by the typed WiseOperations facade for failure kinds whose byte-exact
 * MCP envelope needs data beyond {code,message,retry} (preflight rejected
 * fields, the real plan-store error code, plan-drift detail). It carries the
 * FULL discriminated WiseFailure so the tool/presenter layer can project it via
 * renderWiseFailure — mirroring CamtPreflightRejectedError. Not an MCP type; the
 * operation interface still returns OperationOutcome<T> for the simple kinds.
 */
export class WiseOperationFailedError extends Error {
  constructor(readonly failure: WiseFailure) {
    super("Wise operation failed");
    this.name = "WiseOperationFailedError";
  }
}

const WISE_NOT_OWN_TRANSFER_HELD_REASON =
  "not_own_transfer_ids lists this transfer, but the row is held for its counterpart bank account (see its own review), so the decision is not applied and the row is not imported. Resolve that hold with the owner first.";
const WISE_NOT_OWN_TRANSFER_EVIDENCE_REASON = (dimensionId: number) =>
  `not_own_transfer_ids lists this transfer, but own-account evidence (or the counterpart_overrides choice) shows it goes to or from own bank account ${dimensionId}. The row is not imported. Check that bank's rows with the owner: if it is an own transfer, drop the ID from not_own_transfer_ids; otherwise book it with the owner.`;

/** The review for an owner's not_own_transfer_ids decision the evidence contradicts. */
function notOwnConflictReview(row: WiseRow, reason: string, decision: WiseTransferDecision): WiseTransferReview {
  return {
    wise_id: row.id,
    code: "not_own_transfer_conflicts_evidence",
    reason,
    source_verified: decision.sourceVerified,
    target_verified: decision.targetVerified,
    approval_required: false,
  };
}

export interface WiseRunInput {
  readonly source: FileInputSource;
  readonly reviewedActivity?: ReviewedActivity;
  readonly approvedWiseIds?: readonly string[];
  readonly accountsDimensionsId: number;
  readonly feeAccountDimensionsId: number | undefined;
  readonly feeAccountRelationId: number | undefined;
  readonly interAccountDimensionId: number | undefined;
  readonly confirmOwnTransferIds: string[] | undefined;
  /** Exact Wise IDs the owner says are not own transfers (not_own_transfer_ids):
   * imported as ordinary payments unless own-account evidence contradicts it. */
  readonly notOwnTransferIds?: readonly string[];
  /** Operator-reviewed Wise ID → labelled journal mappings (journalized_transfer_ids). */
  readonly journalizedTransferIds?: readonly WiseJournalizedTransferMapping[];
  /** Owner acknowledgements (acknowledged_journal_holds): journals that do not
   * book a held Wise transfer. */
  readonly acknowledgedJournalHolds?: readonly WiseAcknowledgedJournalHold[];
  /** Owner choices (counterpart_overrides): the bank a transfer row with
   * own-account evidence on several banks goes to or from. */
  readonly counterpartOverrides?: readonly WiseCounterpartOverride[];
  readonly approvedCommandDigest: string | undefined;
  readonly dateFrom: string | undefined;
  readonly dateTo: string | undefined;
  readonly skipJarTransfers: boolean | undefined;
  /** ADDITIVE (bank façade): an immutable snapshot captured ONCE upstream under
   * the unified bank_input operation, threaded by identity so the Wise op does
   * not read the source a second time. Absent for the granular
   * import_wise_transactions path, which captures internally under wise_input. */
  readonly snapshot?: FileInputSnapshot;
  /** The file-reference operation `snapshot` was captured under (default wise_input). */
  readonly sourceOperation?: string;
  /** ECB source for the dry run's non-EUR rates (tests inject an offline
   * fetch). Execute never fetches: it replays the plan's frozen rates. */
  readonly ecb?: EcbRateDeps;
}

export interface WisePrepareRunInput extends WiseRunInput {
  /** Issue a server plan handle for the reviewed dry run (default true). A
   * preview-only caller passes false: no plan is issued, no plan_handle returned. */
  readonly mintPlanHandle?: boolean;
}

// Signed tags alone cannot settle a disagreement with a confirmed posting.
function reviewedMovementConflicts(row: WiseRow, tx: Transaction, bank: AccountDimension, journals: Journal[], otherLegJournal?: Journal): string[] {
  const incoming = normalizeWiseDirection(row.direction) === "IN";
  const direction = incoming ? "incoming" : "outgoing";
  const fields: string[] = [];
  if (tx.accounts_dimensions_id !== bank.id) fields.push("bank account");
  if (tx.amount !== row.sourceAmount) fields.push("amount");
  if ((tx.cl_currencies_id ?? "EUR") !== "EUR") fields.push("currency");
  if (tx.date !== wiseRowDate(row)) fields.push("booking date");
  const displayName = (value?: string | null) => value?.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
  if (!displayName(tx.bank_account_name) || displayName(tx.bank_account_name) !== displayName(counterpartyNameForWiseRow(row))) fields.push("counterparty");
  if (signedBankTransactionDirection(tx) !== direction) fields.push("direction");
  if (!isPositiveSafeInteger(tx.id)) return [...fields, "stored transaction ID"];
  if (fields.length) return fields;
  const registration = findRegistrationJournal(journals, tx.id);
  if (journals.some(j => !j.is_deleted && j !== registration[0] && j !== otherLegJournal && journalClaimsActivityId(j, row.id))) return ["additional journal"];
  if (tx.status === "PROJECT") return registration.length ? ["unexpected registration journal"] : [];
  if (tx.status !== "CONFIRMED") return ["stored transaction status"];
  if (registration.length !== 1) return ["registration journal count"];
  if (registration[0]!.effective_date !== tx.date) fields.push("journal date");
  if (journalBankDirection(tx, registration, bank.accounts_id) !== direction) fields.push("journal direction");
  if (dimensionNetEurCents(registration[0]!, tx.accounts_dimensions_id) !== (incoming ? 1 : -1) * Math.round(tx.amount * 100)) {
    fields.push("journal amount");
  }
  return fields;
}

function reviewedKey(tx: Transaction): string | undefined {
  const tag = reviewedWiseTagId(tx.description);
  return tag && wiseActivityConflictKey(tag);
}

// The legacy CSV matcher can accept a currency-only match and then create a
// separate fee. A manually verified draft may already include that fee.
// Check even non-completed rows so a subsequent reversal is never silent.
class ReviewedDraftConflict extends Error {
  constructor(readonly wiseId: string, rowIndex: number, fields: string[]) {
    // Only the canonical resource ID and server-owned field names may leave the importer.
    super(`Wise CSV data row ${rowIndex + 1} (${wiseId}) conflicts with a reviewed draft on ${[...new Set(fields)].join(", ")}. ` +
      "This Wise ID and all its legs are on hold. Compare the original Wise record with the stored payment and any fees. Resolve the discrepancy with the owner before a fresh preview. Date filters do not clear this hold.");
  }
}

function reviewedDraftConflicts(rows: WiseRow[], transactions: Transaction[], bank: AccountDimension, journals: Journal[]): Map<string, ReviewedDraftConflict> {
  const conflicts = new Map<string, ReviewedDraftConflict>();
  const drafts = new Map<string, Transaction>();
  const repeated = new Set<string>();
  for (const tx of transactions) {
    const key = reviewedKey(tx);
    if (!key) continue;
    if (drafts.has(key)) repeated.add(key);
    drafts.set(key, tx);
  }
  if (!drafts.size) return conflicts;
  for (const row of rows) {
    const key = wiseActivityConflictKey(row.id);
    if (!key) continue;
    const tx = drafts.get(key);
    if (!tx) continue;
    const fields: string[] = [];
    if (row.id !== key || !startsWithReviewedTag(tx.description, key)) fields.push("Wise ID");
    // The reviewed draft books this Wise ID alone: any other leg of it
    // (a stray WISE:FEE:<id> or a second WISE:<id> row) would double-book.
    if (transactions.some(other => other !== tx && reviewedKey(other) !== key && activityTagKey(other) === key)) fields.push("additional Wise leg");
    const direction = normalizeWiseDirection(row.direction);
    if (repeated.has(key)) fields.push("duplicate Wise ID");
    if (row.status !== "COMPLETED") fields.push("status");
    if (direction !== "IN" && direction !== "OUT") fields.push("direction");
    if (isJarTransfer(row)) fields.push("Jar transfer");
    const fx = reviewedFxOf(tx.description);
    if (fx) {
      // A foreign card payment drafted at the EUR debited: the CSV principal
      // and its EUR fee together must equal that draft, so the fee is not
      // booked twice. The stored draft is then the principal's identity.
      const debited = Math.round(row.sourceAmount * 100) + Math.round(row.sourceFeeAmount * 100);
      if (!row.id.startsWith("CARD_TRANSACTION-")) fields.push("Wise ID");
      if (row.targetFeeAmount || (row.sourceFeeAmount && row.sourceFeeCurrency !== "EUR")) fields.push("fee");
      if (row.sourceCurrency !== "EUR" || row.targetCurrency !== fx.currency ||
          Math.round(row.targetAmount * 100) !== Math.round(Number(fx.amount) * 100)) fields.push("currency");
      if (debited !== Math.round(tx.amount * 100)) fields.push("amount");
      fields.push(...reviewedMovementConflicts({ ...row, sourceAmount: tx.amount }, tx, bank, journals));
    } else {
      if (row.sourceFeeAmount || row.targetFeeAmount) fields.push("fee");
      if (row.sourceCurrency !== "EUR" || row.targetCurrency !== "EUR") fields.push("currency");
      if (row.sourceAmount !== row.targetAmount) fields.push("amount");
      fields.push(...reviewedMovementConflicts(row, tx, bank, journals));
    }
    if (fields.length && !conflicts.has(key)) conflicts.set(key, new ReviewedDraftConflict(key, row.rowIndex, fields));
    repeated.add(row.id);
  }
  return conflicts;
}

function filteredMovementReviews(rows: WiseRow[], transactions: Transaction[]): WiseTransferReview[] {
  const reviews: WiseTransferReview[] = [];
  for (const row of rows) {
    const base = { wise_id: row.id, approval_required: false, source_verified: false, target_verified: false };
    if (row.status !== "COMPLETED") {
      const matches = transactions.filter(tx => {
        const tag = wiseTag(tx.description);
        return tag && (matchWiseLegTag(tag, "WISE:" + row.id) || matchWiseLegTag(tag, "WISE:FEE:" + row.id) ||
          (wiseActivityConflictKey(row.id) && wiseActivityConflictKey(tag) === wiseActivityConflictKey(row.id)));
      });
      if (matches.length) reviews.push({ ...base, code: "wise_imported_row_no_longer_completed",
        reason: "A previously imported Wise ID is no longer completed. Check the original payment, any reversal and fees with the owner.",
        ledger_transaction_ids: sortedUniqueIds(matches.flatMap(tx => tx.id === undefined ? [] : [tx.id])) });
    } else if (normalizeWiseDirection(row.direction) === "NEUTRAL" || !(ownSideAmountForWiseRow(row) > 0)) {
      const fees = [row.sourceFeeAmount && row.sourceFeeAmount + " " + row.sourceFeeCurrency,
        row.targetFeeAmount && row.targetFeeAmount + " " + row.targetFeeCurrency].filter(Boolean);
      reviews.push({ ...base, code: "wise_movement_requires_review",
        reason: `Wise movement outside this import on ${wiseRowDate(row)} (${row.sourceAmount} ${row.sourceCurrency} to ${row.targetAmount} ${row.targetCurrency}, fees ${fees.join(", ") || "none"}). Check both balances and book only missing legs manually.` });
    }
  }
  return reviews;
}

function activityHold(index: number, reason: string) {
  return {
    ok: false,
    failure: {
      kind: "wise_activity_review_required",
      detail: `Wise activity index ${index} (zero-based) requires review for ${reason}. No drafts were created. Reconcile this row with the owner or use the Wise CSV before a fresh preview.`,
    },
  } as const;
}

/** A person the company pays salary to: a staff client, or a client on a live
 * journal posting to the payroll liability account (a payroll journal, or an
 * earlier bank row confirmed to it, whose registration carries the payee). With
 * several accounts named "Võlad töövõtjatele" every candidate counts (astra r2). */
function isPayrollRecipient(
  clientId: number | undefined, clients: readonly Client[], journals: readonly Journal[], payrollAccounts: readonly number[],
): boolean {
  if (clientId === undefined) return false;
  if (clients.some(client => client.id === clientId && client.is_staff === true)) return true;
  return payrollAccounts.length > 0 && journals.some(journal => !journal.is_deleted && journal.clients_id === clientId &&
    (journal.postings ?? []).some(posting => !posting.is_deleted && payrollAccounts.includes(posting.accounts_id)));
}

/**
 * An outgoing transfer to a payroll recipient whose purpose the draft could not show: no payment reference, or one
 * whose payroll wording the stored row would lose (astra r2: the end of a long reference). Salary or advance is the
 * owner's call.
 */
function payrollRecipientHold(rows: readonly WiseRow[], payrollAccounts: readonly number[], cause: "no_reference" | "reference_cut" = "no_reference") {
  const liability = payrollAccounts.length === 0 ? "" : " " + payrollAccounts.join("/");
  return {
    ok: false,
    failure: {
      kind: "wise_activity_review_required",
      detail: `Wise activity index ${rows.map(row => row.rowIndex).join(", ")} (zero-based) requires review for ` +
        (cause === "no_reference"
          ? "payroll_recipient_salary_or_advance: an outgoing transfer without a payment reference to a person the company pays salary to "
          : "payroll_recipient_salary_or_advance: an outgoing transfer whose payment reference names payroll " +
            "only in a part the stored draft cannot keep (the reference is longer than the transaction text allows) ") +
        (cause === "no_reference"
          ? `(a staff client, or a client with postings on the payroll liability${liability}): `
          : `(whatever the payee is called: it need not match a payroll client): `) + `${rows.map(row => row.id).join(", ")}. ` +
        (cause === "no_reference"
          ? `The Wise activity list omits payment references. Look each transfer up in Wise (wise_list_activities search by keyword such as "palk", ` +
            `or the transfer's details) and add the reference it shows as verified.reference; if it has none, ask the owner whether it is salary `
          : "Ask the owner whether it is salary ") +
        `(payroll liability${liability}) or an advance or other payment, and set verified.payroll_recipient_purpose to ` +
        `"salary" or "advance_or_other". A salary payment is then linked to the payroll calculation in e-arveldaja by the owner (never booked straight to the payroll liability). ` +
        `No drafts were created. Run a fresh preview.`,
    },
  } as const;
}

const activityTagKey = (tx: Transaction) => {
  const tag = lenientWiseTag(tx.description)?.id;
  return tag && wiseActivityConflictKey(tag);
};

// A payment entered by hand has no WISE: tag and may differ from the EUR
// debited. Candidates are rows on the Wise account within two days of the
// booking date (a hand entry may carry the card's transaction date or the
// next working day) that no Wise ID claims, in any direction: a hand
// entry may be stored with the wrong type. Every row's exact amount counts,
// as before. A foreign card payment also counts an untagged row in its fee
// band, from the EUR debited less max(3 %, 0.50 EUR) (Wise's conversion fee
// plus a weekend or fixed part; a principal-only entry, 18.50 of 18.64)
// up to the EUR debited plus max(1 %, 0.10 EUR) (a typo or rounding). Two
// untagged rows on one day that sum exactly to the EUR debited count as
// principal + fee. A EUR row also counts an untagged row within 1 % that
// names the counterparty (a typo in the amount). Only a row carrying the
// importer's strict signed tag of another Wise ID (its main, fee, split or
// return leg) is no candidate. A candidate with any other WISE: marker in
// its description or reference is `tagged`: the owner cannot release it
// with not_duplicate_of. A row with an unreadable date counts as near.
const markedWise = (tx: Transaction) => [tx.description, tx.ref_number].some(text => mentionsWiseTag(text));
function manualLookalikes(row: WiseRow, transactions: Transaction[], bank: AccountDimension): { untagged: Transaction[]; tagged: Transaction[] } {
  const day = Date.parse(wiseRowDate(row));
  const debited = Math.round(row.sourceAmount * 100);
  const near = transactions.filter(tx => {
    const gap = Date.parse(tx.date) - day;
    return tx.accounts_dimensions_id === bank.id && (!Number.isFinite(gap) || Math.abs(gap) <= WISE_MANUAL_LOOKALIKE_WINDOW_DAYS * 86_400_000) &&
      activityTagKey(tx) !== row.id && !isStrictImporterWiseDescription(tx.description);
  });
  const eur = (tx: Transaction) => {
    const amount = (tx.cl_currencies_id ?? "EUR") === "EUR" ? tx.amount : tx.base_amount;
    return amount === undefined || !Number.isFinite(amount) ? undefined : Math.round(Math.abs(amount) * 100);
  };
  const found = new Set(near.filter(tx => eur(tx) === debited));
  const untagged = near.filter(tx => eur(tx));
  if (row.reviewedFx) {
    const floor = debited - Math.max(Math.round(debited * 0.03), 50);
    const ceiling = debited + Math.max(Math.round(debited * 0.01), 10);
    for (const tx of untagged) if (eur(tx)! >= floor && eur(tx)! <= ceiling) found.add(tx);
    for (const [i, a] of untagged.entries()) {
      for (const b of untagged.slice(i + 1)) {
        if (a.date === b.date && eur(a)! + eur(b)! === debited) found.add(a).add(b);
      }
    }
  } else {
    for (const tx of untagged) {
      if (Math.abs(eur(tx)! - debited) * 100 <= debited && storedRowNamesWiseCounterparty(row, tx)) found.add(tx);
    }
  }
  return { untagged: [...found].filter(tx => !markedWise(tx)), tagged: [...found].filter(markedWise) };
}

const describeIds = (txs: Transaction[]) => {
  const ids = sortedUniqueIds(txs.flatMap(tx => tx.id === undefined ? [] : [tx.id]));
  const unknown = txs.length - ids.length;
  return { ids, text: [...ids, ...(unknown ? [`${unknown} without an ID`] : [])].join(", ") };
};

function manualDuplicateHold(row: WiseRow, lookalikes: Transaction[]) {
  const { ids, text } = describeIds(lookalikes);
  const release = ids.length === lookalikes.length
    ? `otherwise confirm it is a different payment by setting verified.not_duplicate_of to [${ids.join(", ")}] on this row ` +
      "(a transaction without an ID can never be released this way)"
    : "a transaction without an ID can never be released with verified.not_duplicate_of, so resolve it with the owner in e-arveldaja first";
  return activityHold(row.rowIndex, `a possible manual duplicate (wise_possible_manual_duplicate) of ${row.id}: ` +
    `untagged ledger transaction(s) ${text} on the Wise account ` +
    `within two days of ${wiseRowDate(row)} look like this payment. If this payment was already entered by hand, do not import it; ` +
    release);
}

// Activity is not a statement. Even a verified manual payment is draft-only.
// The CSV path can tolerate a tag-only skip or an advisory lookalike. Here
// require a unique, signed match; unlabelled lookalikes are manualLookalikes.
// "stored": the one tagged main row (and fee leg) proves this movement is
// already imported (bank, date, payee, currency, cents, signed direction,
// status and registration all agree); the projection skips it as imported.
type ActivityLedgerState = "absent" | "stored" | "conflict";
function activityConflict(row: WiseRow, transactions: Transaction[], bank: AccountDimension, journals: Journal[]): ActivityLedgerState {
  const state = (conflicting: boolean): ActivityLedgerState => conflicting ? "conflict" : "stored";
  const tagged = transactions.filter(tx => activityTagKey(tx) === row.id);
  if (!tagged.length) return "absent";
  const first = (tx: Transaction) => firstSpaceToken(tx.description);
  const main = tagged.filter(tx => first(tx) === `WISE:${row.id}`);
  // A foreign card payment the CSV booked as principal + Wise fee is this
  // EUR debit only when both legs together equal it exactly.
  const fees = row.reviewedFx ? tagged.filter(tx => first(tx) === `WISE:FEE:${row.id}`) : [];
  if (main.length !== 1 || fees.length > 1 || main.length + fees.length !== tagged.length) return "conflict";
  const fee = fees[0];
  if (!fee) return state(reviewedMovementConflicts(row, main[0]!, bank, journals).length > 0);
  // The fee leg needs the same stored-state proof as the principal.
  if (!isPositiveSafeInteger(fee.id) || !(main[0]!.amount > 0)) return "conflict";
  const feeRegistration = findRegistrationJournal(journals, fee.id);
  if (fee.status === "PROJECT" ? feeRegistration.length !== 0
    : fee.status !== "CONFIRMED" || feeRegistration.length !== 1 || feeRegistration[0]!.effective_date !== fee.date ||
      journalBankDirection(fee, feeRegistration, bank.accounts_id) !== "outgoing" ||
      dimensionNetEurCents(feeRegistration[0]!, fee.accounts_dimensions_id) !== -Math.round(fee.amount * 100)) return "conflict";
  return state(fee.accounts_dimensions_id !== bank.id || (fee.cl_currencies_id ?? "EUR") !== "EUR" || fee.date !== main[0]!.date ||
    !(fee.amount > 0) || wiseDirectionMarker(fee.description, { caseSensitive: true, allowTrailingWhitespace: false }) !== "OUT" ||
    Math.round(main[0]!.amount * 100) + Math.round(fee.amount * 100) !== Math.round(row.sourceAmount * 100) ||
    reviewedMovementConflicts({ ...row, sourceAmount: main[0]!.amount }, main[0]!, bank, journals, feeRegistration[0]).length > 0);
}

// A ledger row whose reference names this Wise ID is this payment, whatever
// its amount or date (the description tag is checked by activityConflict).
function referenceNamesWiseId(row: WiseRow, transactions: Transaction[]): Transaction[] {
  return transactions.filter(tx => activityTagKey(tx) !== row.id &&
    (tx.ref_number ?? "").split(/\s+/).some(token => token !== "" && wiseActivityConflictKey(token) === row.id));
}

// The owner's not_duplicate_of also releases the registration journal of a
// named confirmed, unmarked row on the Wise account: exactly one, and only
// when it does not itself claim this Wise ID.
function releasedRegistrationJournals(row: WiseRow | undefined, wiseId: string, transactions: Transaction[], journals: Journal[], dimension: number): Set<Journal> {
  const released = new Set<Journal>();
  for (const id of row?.reviewedNotDuplicateOf ?? []) {
    const named = transactions.filter(tx => tx.id === id);
    const tx = named[0];
    if (named.length !== 1 || !tx || tx.status !== "CONFIRMED" || tx.accounts_dimensions_id !== dimension || markedWise(tx)) continue;
    const registration = findRegistrationJournal(journals, id);
    if (registration.length === 1 && !journalClaimsActivityId(registration[0]!, wiseId)) released.add(registration[0]!);
  }
  return released;
}

const currencies = new Set(Intl.supportedValuesOf("currency"));
function isWiseEuroAccount(accounts: BankAccount[], dimension: AccountDimension, companyName: string): boolean {
  const matches = accounts.filter(account => account.accounts_dimensions_id === dimension.id);
  const bank = matches[0];
  if (!bank || matches.length !== 1) return false;
  if (bank.beneficiary_name?.trim() && !sameCompanyIdentity(bank.beneficiary_name, companyName)) return false;
  const wise = /\b(?:transfer)?wise\b/i;
  if (bank.bank_name?.trim() && !wise.test(bank.bank_name)) return false;
  const labels = [bank.account_name_est, bank.account_name_eng, dimension.title_est, dimension.title_eng];
  // Some dimensions omit the currency. Only an explicit EUR label can substitute.
  if (dimension.cl_currencies_id == null ? !labels.some(name => /\bEUR\b/i.test(name ?? ""))
    : dimension.cl_currencies_id !== "EUR") return false;
  for (const name of [...labels, bank.bank_name]) {
    if (name?.toUpperCase().split(/[^A-Z]+/).some(token => token !== "EUR" && currencies.has(token))) return false;
    if (/\b(?:dollar(?:s|it|id)?|pounds?|sterling|nael(?:a|ad)?)\b/i.test(name ?? "")) return false;
  }
  const bic = bank.swift_code?.trim();
  if (bic) return /^TRWI[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/i.test(bic);
  return [bank.bank_name, ...labels].some(name => wise.test(name ?? ""));
}

async function lookupPaymentClient(api: ApiContext, name: string, activityClients?: readonly Client[]): Promise<WiseClientResolution> {
  // findByName filters raw substrings first and misses e.g. "AS Vendor"
  // when the payment says "Vendor AS". Check the entire activity snapshot
  // for normalized matches, retaining substring ambiguity for weaker hits.
  const normalized = normalizeCompanyName(name);
  let selected: Client | undefined;
  if (activityClients) {
    const identity = companyIdentityKey(name);
    const lower = name.toLowerCase();
    const live = activityClients.filter(isLiveClient);
    const exact = live.filter(c => normalizeCompanyName(c.name) === normalized ||
      (identity !== "" && companyIdentityKey(c.name) === identity));
    if (exact.length > 1) return { ambiguous: true };
    selected = exact[0];
    if (!selected) {
      // Substring hits are weak evidence. A name under 4 letters or digits
      // (e.g. "X") counts only as a whole word, else no client. Several weak
      // hits flag the row ambiguous without a client but never hold it.
      const words = (text: string) => text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      const own = words(name);
      const weak = live.filter(c => own.join("").length >= 4 ? c.name.toLowerCase().includes(lower)
        : own.length > 0 && words(c.name).some((_word, start, all) => own.every((word, offset) => all[start + offset] === word)));
      return weak.length > 1 ? { ambiguous: true, weak: true } : {};
    }
    // Never strip a contradictory legal form to establish identity. Without
    // a stated form, keep the original substring requirement as well.
    if (identity ? companyIdentityKey(selected.name) !== identity : !selected.name.toLowerCase().includes(lower)) {
      return { ambiguous: true };
    }
  } else {
    const resolution = selectClientByName(normalized, (await api.clients.findByName(name)).filter(isLiveClient));
    if (resolution.exact_match_count > 1) return { ambiguous: true };
    if (resolution.match_type === "exact_name") selected = resolution.selected;
  }
  return selected?.id !== undefined
    ? { clients_id: selected.id, match_type: "exact_name", matched_client_name: selected.name, matched_client_code: selected.code ?? null }
    : {};
}

/**
 * Shared dry-run / execute orchestration. All api I/O (file capture, ledger,
 * bank, invoice, journal, purchase-invoice reads, mutations, audit, execution
 * lock) lives here; the byte-stable command building and digest assembly stay
 * pure in ./projection. On execute the reviewed plan is consumed ONCE by the
 * caller (burn-before-validate) and passed in as `storedWisePlan`.
 */
async function runWiseImport(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: WiseRunInput,
  executeRequested: boolean,
  storedWisePlan: StoredExecutionPlan | undefined,
  mintPlanHandle = true,
  /** Execute: the caller holds the company's Wise execution lock (taken before the plan was consumed). */
  executionLockHeld = false,
): Promise<WiseRunResult> {
  const {
    source,
    accountsDimensionsId: accounts_dimensions_id,
    feeAccountDimensionsId: fee_account_dimensions_id,
    feeAccountRelationId: fee_account_relation_id,
    interAccountDimensionId: inter_account_dimension_id,
    confirmOwnTransferIds: confirm_own_transfer_ids,
    notOwnTransferIds: not_own_transfer_ids,
    journalizedTransferIds: journalized_transfer_ids,
    acknowledgedJournalHolds: acknowledged_journal_holds,
    counterpartOverrides: counterpart_overrides,
    approvedCommandDigest: approved_command_digest,
    dateFrom: date_from,
    dateTo: date_to,
    skipJarTransfers: skip_jar_transfers,
  } = input;

  validateWiseDateRange(date_from, date_to);

  const skipJars = skip_jar_transfers !== false;
  const activity = input.reviewedActivity;
  let inputSnapshot: FileInputSnapshot | undefined;
  let rawCsvSha256: string | undefined;
  let rows: WiseRow[];
  let sourceIdentity: WiseImportRenderData["sourceIdentity"];
  if (storedWisePlan && (storedWisePlan.sourceIdentities[0]?.source_kind === "wise_mcp_reviewed") !== !!activity) {
    return { ok: false, failure: { kind: "plan_drift", detail: "the Wise source kind changed" } };
  }
  if (activity) {
    rows = activity.rows.map(row => ({ ...row }));
    if (input.snapshot || source.file_path !== undefined || source.file_ref !== undefined ||
        [fee_account_dimensions_id, fee_account_relation_id, inter_account_dimension_id, date_from, date_to,
          confirm_own_transfer_ids, journalized_transfer_ids, acknowledged_journal_holds, counterpart_overrides].some(v => v !== undefined) ||
        !skipJars || !rows.length || new Set(rows.map(r => r.id)).size !== rows.length ||
        new Set(rows.map(r => r.rowIndex)).size !== rows.length ||
        rows.some(r => !/^(?:CARD_TRANSACTION|TRANSFER)-[1-9]\d{0,18}$/.test(r.id) ||
          r.status !== "COMPLETED" || !["IN", "OUT"].includes(r.direction) ||
          r.sourceCurrency !== "EUR" || r.targetCurrency !== "EUR" || r.sourceFeeAmount !== 0 || r.targetFeeAmount !== 0 ||
          r.sourceAmount !== r.targetAmount || !Number.isFinite(r.sourceAmount) || r.sourceAmount <= 0 || isJarTransfer(r) ||
          (r.reviewedFx !== undefined && (!r.id.startsWith("CARD_TRANSACTION-") || r.direction !== "OUT" ||
            !/^[A-Z]{3}$/.test(r.reviewedFx.currency) || r.reviewedFx.currency === "EUR" ||
            !/^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(r.reviewedFx.amount) || r.reviewedFx.amount === "0.00")) ||
          r.reference.length > 140 ||
          (r.reviewedPayrollPurpose !== undefined && (!["salary", "advance_or_other"].includes(r.reviewedPayrollPurpose) ||
            !r.id.startsWith("TRANSFER-") || r.direction !== "OUT")) ||
          (r.reviewedNotDuplicateOf !== undefined && (!r.reviewedNotDuplicateOf.length || r.reviewedNotDuplicateOf.length > 20 ||
            r.reviewedNotDuplicateOf.some(id => !isPositiveSafeInteger(id)) ||
            new Set(r.reviewedNotDuplicateOf).size !== r.reviewedNotDuplicateOf.length)) ||
          (isWiseTransferCandidate(r) && !not_own_transfer_ids?.includes(r.id)))) {
      return { ok: false, failure: { kind: "wise_activity_review_required" } };
    }
    sourceIdentity = {
      source_kind: "wise_mcp_reviewed", profile_id: activity.profileId, balance_id: activity.balanceId,
      digest_sha256: activity.digest, rows_sha256: sha256(canonicalPlanJson(rows)),
    };
    if (storedWisePlan && !exactStateMatches(sourceIdentity, storedWisePlan.sourceIdentities[0])) {
      return { ok: false, failure: { kind: "plan_drift", detail: "the reviewed activity changed" } };
    }
  } else {
    try {
      // ADDITIVE snapshot threading (bank façade): reuse the pre-captured immutable
      // bytes when present so a bank_input file_ref is never re-resolved under
      // wise_input and the source is read only once. The granular path passes no
      // snapshot and captures internally under wise_input — byte-identical.
      inputSnapshot = input.snapshot ?? await capturePlanBoundFileInputSnapshot({
        ...(source.file_path !== undefined ? { file_path: source.file_path } : {}),
        ...(source.file_ref !== undefined ? { file_ref: source.file_ref } : {}),
      }, storedSourceBindings(storedWisePlan?.privatePayload)[0], {
        runtimeSafetyContext,
        operation: FILE_REFERENCE_OPERATIONS.wise,
        allowedExtensions: [".csv"],
        maxSize: WISE_MAX_FILE_SIZE,
      });
    } catch (error) {
      // On execute the handle is already burned; a source that cannot be
      // re-read to match the reviewed plan is drift, not a fresh failure.
      if (executeRequested && error instanceof FileInputSnapshotError) {
        const { reason, message } = describeSourceReReadFailure(error.code);
        return { ok: false, failure: { kind: "plan_drift", reason, detail: `the Wise source could not be re-read to match the reviewed plan: ${message}` } };
      }
      throw error;
    }
    const csvBytes = inputSnapshot.bytes();
    const csv = csvBytes.toString("utf8");
    sourceIdentity = inputSnapshot.identity;
    rawCsvSha256 = sha256(csvBytes);
    // Preflight before the cache clear, every API read, progress report, audit
    // entry, and mutation. A valid digest over a malformed CSV fails here and
    // never hands back a replacement digest.
    const preflight = preflightWiseCsv(csv);
    if (!preflight.ok) return { ok: false, failure: { kind: "preflight", rejected: preflight.rejected_fields } };
    rows = preflight.rows;
  }
  // Planning is always side-effect free: this branch only compiles command
  // payloads. Approved execution consumes them after the digest gate below.
  // Every list and reference record this run reads is read from the API, not
  // from a cache; other connections and data the import never reads keep theirs.
  api.transactions.invalidateListCache();
  api.journals.invalidateListCache();
  api.clients.invalidateListCache();
  api.purchaseInvoices?.invalidateListCache();

  // Filter rows
  let skippedJarCount = 0;
  const skippedJarRows: WiseSkippedJarRow[] = [];
  const inDateRange = (row: WiseRow) => {
    const date = wiseRowDate(row);
    return (!date_from || date >= date_from) && (!date_to || date <= date_to);
  };
  let eligible = rows.filter(r => {
    if (r.status !== "COMPLETED") return false;
    if (normalizeWiseDirection(r.direction) === "NEUTRAL") return false;
    // A blank or zero own-side amount is never booked; filteredMovementReviews holds the row.
    if (!(ownSideAmountForWiseRow(r) > 0)) return false;
    if (skipJars && isJarTransfer(r)) {
      skippedJarCount++;
      skippedJarRows.push({
        wise_id: r.id,
        reason: "Jar / self-transfer detected (pass skip_jar_transfers=false to include)",
        amount: r.sourceAmount !== 0 ? r.sourceAmount : r.targetAmount,
        date: wiseRowDate(r),
      });
      return false;
    }
    return inDateRange(r);
  });

  let hintedRows = eligible.filter(isWiseTransferCandidate);
  const approvedTransferIds = confirm_own_transfer_ids ?? [];
  if (new Set(approvedTransferIds).size !== approvedTransferIds.length) {
    throw new Error("confirm_own_transfer_ids must contain unique exact Wise transfer IDs.");
  }
  const acknowledgements = acknowledged_journal_holds ?? [];
  if (new Set(acknowledgements.map(hold => hold.wise_id)).size !== acknowledgements.length) {
    throw new Error("acknowledged_journal_holds must list each Wise ID once.");
  }
  // Sorted and de-duplicated: the order the operator lists them in is not a decision.
  const canonicalAcknowledgements: WiseAcknowledgedJournalHold[] = acknowledgements
    .map(({ wise_id, journal_ids }) => ({ wise_id, journal_ids: sortedUniqueIds(journal_ids) }))
    .sort((left, right) => left.wise_id < right.wise_id ? -1 : left.wise_id > right.wise_id ? 1 : 0);
  const overrideEntries = counterpart_overrides ?? [];
  if (new Set(overrideEntries.map(entry => entry.wise_id)).size !== overrideEntries.length) {
    throw new Error("counterpart_overrides must list each Wise ID once.");
  }
  // Sorted like the acknowledgements: the listing order is not a decision.
  const canonicalOverrides: WiseCounterpartOverride[] = overrideEntries
    .map(({ wise_id, dimension_id }) => ({ wise_id, dimension_id }))
    .sort((left, right) => left.wise_id < right.wise_id ? -1 : left.wise_id > right.wise_id ? 1 : 0);
  const counterpartOverrideMap = new Map(canonicalOverrides.map(entry => [entry.wise_id, entry.dimension_id]));
  const eligibleHintIds = new Set(hintedRows.map(row => row.id));
  if (approvedTransferIds.some(id => !eligibleHintIds.has(id))) {
    throw new Error(
      "confirm_own_transfer_ids must reference eligible TRANSFER-* or BANK_DETAILS_PAYMENT_RETURN-* rows in this CSV exactly."
    );
  }
  const notOwnTransferIds = not_own_transfer_ids ?? [];
  if (new Set(notOwnTransferIds).size !== notOwnTransferIds.length) {
    throw new Error("not_own_transfer_ids must contain unique exact Wise transfer IDs.");
  }
  if (notOwnTransferIds.some(id => !eligibleHintIds.has(id))) {
    throw new Error(
      "not_own_transfer_ids must reference eligible TRANSFER-* or BANK_DETAILS_PAYMENT_RETURN-* rows in this CSV exactly."
    );
  }
  if (notOwnTransferIds.some(id => approvedTransferIds.includes(id))) {
    throw new Error("A Wise ID cannot be in both confirm_own_transfer_ids and not_own_transfer_ids.");
  }

  // Bank accounts and the posting dimensions are read for every run: the Wise
  // dimension itself must be a configured bank account (Step 1 gate below).
  const accountDimensionsSnapshot: AccountDimension[] = await api.readonly.getAccountDimensions({ fresh: true });
  const bankAccountsSnapshot: BankAccount[] = await api.readonly.getBankAccounts({ fresh: true });
  const { dimensions: bankDimensionIds, identityDimensions } = bankIdentitiesByDimension(bankAccountsSnapshot);
  const postingDimensionsSnapshot = uniqueActivePostingDimensions(accountDimensionsSnapshot);
  const configuredDimensions = new Set(
    [...bankDimensionIds].filter(id => postingDimensionsSnapshot.has(id)),
  );
  // Get existing transactions for duplicate detection
  const wholeTransactions = await api.transactions.listAll();
  const existingTx = wholeTransactions.filter(isNonVoidTransaction);

  // A Wise dimension that is not a configured bank account (unlinked, deleted,
  // or duplicated) would book every row onto a non-bank account. Same path on
  // dry run and execute, so an old handle executed after unlinking writes nothing.
  if (!isPositiveSafeInteger(accounts_dimensions_id) || !configuredDimensions.has(accounts_dimensions_id)) {
    return { ok: false, failure: { kind: "wise_dimension_not_bank_account" } };
  }

  // Astra high B3: uncertain writes of this Wise account in this process that
  // the fresh list does not show yet hold their Wise IDs (the projection's
  // last pass); a live read showing the row deleted, VOID or gone frees one.
  const pendingKey = wisePendingWriteKey(api);
  await resolveRemovedPendingWrites(api, pendingKey, accounts_dimensions_id, existingTx);
  const pendingWriteTags = pendingWriteIdentities(pendingKey, accounts_dimensions_id, existingTx, tx => wiseTag(tx.description));

  const wiseBank = postingDimensionsSnapshot.get(accounts_dimensions_id)!;
  // Read journal evidence before any activity or reviewed skip.
  // Journals are also read for every transfer CSV (counterpart evidence, Lane B and
  // the Wise-side holds), and when a confirmed untagged row on the Wise account
  // shares a date with a statement row: its registration journal may prove its
  // direction (wise_untagged_ledger_unique). Otherwise they are read after the
  // first projection when it plans a main create (below). The snapshot is
  // digest-bound.
  const eligibleDates = new Set(eligible.map(wiseRowDate));
  const untaggedLookalikePossible = existingTx.some(tx =>
    tx.status === "CONFIRMED" && tx.accounts_dimensions_id === accounts_dimensions_id &&
    !startsWithWiseTag(tx.description, true) && eligibleDates.has(tx.date));
  // Aliases still conflict. Read the actual registration before reporting which fields differ.
  const csvIds = new Set(rows.map(row => wiseActivityConflictKey(row.id) ?? row.id));
  const reviewedCsvMatch = (tx: Transaction) => csvIds.has(reviewedKey(tx) ?? "");
  const journalsReadUpFront = !!activity || hintedRows.length > 0 || untaggedLookalikePossible || existingTx.some(reviewedCsvMatch);
  let journalsRead = journalsReadUpFront;
  let journalSnapshot: Journal[] = journalsReadUpFront
    ? await api.journals.listAllWithPostings()
    : [];

  let invoiceInfoSnapshot: Awaited<ReturnType<typeof api.readonly.getInvoiceInfo>> | undefined;
  const csvReviews: WiseTransferReview[] = [];
  const fxSkipped: WiseSkippedEntry[] = [];
  // Eligible rows skipped as already imported before projection still count as eligible.
  let preSkippedEligible = 0;
  let recheckRows = rows;
  if (!activity) {
    const conflicts = reviewedDraftConflicts(rows, existingTx, wiseBank, journalSnapshot);
    if (conflicts.size) {
      const clear = (row: WiseRow) => !conflicts.has(wiseActivityConflictKey(row.id) ?? "");
      eligible = eligible.filter(clear);
      hintedRows = hintedRows.filter(clear);
      recheckRows = rows.filter(clear);
      for (const conflict of conflicts.values()) {
        if (!eligible.length) return { ok: false, failure: { kind: "wise_activity_csv_conflict", detail: conflict.message } };
        csvReviews.push({ wise_id: conflict.wiseId, code: "wise_activity_csv_conflict", reason: conflict.message,
          approval_required: false, source_verified: false, target_verified: false });
      }
    }
    csvReviews.push(...filteredMovementReviews(recheckRows.filter(inDateRange), existingTx));
    // A consistent foreign card payment drafted at the EUR debited already
    // books the CSV principal and its fee: plan neither leg.
    const fxDrafts = new Map(existingTx.flatMap(tx => reviewedFxOf(tx.description) ? [[reviewedKey(tx)!, tx] as const] : []));
    for (const row of eligible.filter(row => fxDrafts.has(row.id))) {
      const tx = fxDrafts.get(row.id)!;
      preSkippedEligible++;
      fxSkipped.push({ wise_id: row.id, kind: "already_imported",
        reason: "Already imported (Wise ID match): reviewed draft at the EUR amount debited" });
      if (row.sourceFeeAmount > 0) fxSkipped.push({ wise_id: `FEE:${row.id}`, kind: "already_imported",
        reason: "Fee included in the reviewed draft at the EUR amount debited (Wise fee not separated)" });
      if (tx.status === "PROJECT") csvReviews.push({ wise_id: row.id, code: "wise_leg_unconfirmed", approval_required: false,
        source_verified: false, target_verified: false, ...(tx.id === undefined ? {} : { ledger_transaction_ids: [tx.id] }),
        reason: `Stored Wise transaction ${tx.id ?? "(unknown ID)"} is still a draft. Check its booking and confirmation with the owner before retrying. No duplicate will be created.` });
    }
    eligible = eligible.filter(row => !fxDrafts.has(row.id));
    hintedRows = hintedRows.filter(row => !fxDrafts.has(row.id));
  }
  // Rows whose stored main row proves them already imported (Astra high N5):
  // they skip as imported and never raise the payroll purpose question.
  const provenStoredActivityRows = new Set<WiseRow>();
  if (activity) {
    invoiceInfoSnapshot = await api.readonly.getInvoiceInfo({ fresh: true });
    const legalName = invoiceInfoSnapshot.invoice_company_name ?? undefined;
    if (!sameCompanyIdentity(activity.companyName, legalName) ||
        !isWiseEuroAccount(bankAccountsSnapshot, postingDimensionsSnapshot.get(accounts_dimensions_id)!, activity.companyName)) {
      return { ok: false, failure: { kind: "wise_activity_account_mismatch" } };
    }
    for (const row of rows) {
      if (!wiseExternalEndpointIsForeign(row, identityDimensions, normalizeWiseCompanyName(legalName), legalName)) {
        return activityHold(row.rowIndex, "unverified third-party ownership");
      }
      const ledgerState = activityConflict(row, existingTx, wiseBank, journalSnapshot);
      if (ledgerState === "conflict") {
        return activityHold(row.rowIndex, "a conflicting or similar ledger transaction");
      }
      if (ledgerState === "stored") provenStoredActivityRows.add(row);
      const referenced = referenceNamesWiseId(row, existingTx);
      if (referenced.length) {
        return activityHold(row.rowIndex, `a conflicting or similar ledger transaction (candidate_transaction_ids: ${describeIds(referenced).text}): its reference names ${row.id}`);
      }
      // The owner's not_duplicate_of releases only the rows it names, every one of them.
      // A row carrying any WISE: marker is never released by the owner.
      const lookalikes = manualLookalikes(row, existingTx, wiseBank);
      if (lookalikes.tagged.length) {
        return activityHold(row.rowIndex, `a conflicting or similar ledger transaction (candidate_transaction_ids: ${describeIds(lookalikes.tagged).text})`);
      }
      if (lookalikes.untagged.some(tx => tx.id === undefined || !row.reviewedNotDuplicateOf?.includes(tx.id))) {
        return manualDuplicateHold(row, lookalikes.untagged);
      }
    }
    // activityConflict proved the CSV principal + fee equal this EUR debit.
    const csvFeePair = (row: WiseRow) => !!row.reviewedFx && existingTx.some(tx => firstSpaceToken(tx.description) === `WISE:FEE:${row.id}`);
    for (const row of eligible.filter(csvFeePair)) {
      preSkippedEligible++;
      fxSkipped.push({ wise_id: row.id, kind: "already_imported",
        reason: "Already imported (Wise ID match): the CSV booked this card payment as principal plus Wise fee, together the EUR amount debited" });
    }
    eligible = eligible.filter(row => !csvFeePair(row));
  }
  let autoDetectedInterAccountDimId: number | undefined;
  const otherDimensions = new Set([...configuredDimensions].filter(id => id !== accounts_dimensions_id));
  const bankAccountLookups = buildBankAccountLookups(bankAccountsSnapshot, accountDimensionsSnapshot);
  const transferDecisions = new Map<WiseRow, WiseTransferDecision>();
  if (hintedRows.length > 0) {
    invoiceInfoSnapshot ??= await api.readonly.getInvoiceInfo({ fresh: true });
    const wiseDimensionId = accounts_dimensions_id;
    const otherBankDimensions = [...bankDimensionIds].filter(id => id !== wiseDimensionId);
    autoDetectedInterAccountDimId = otherBankDimensions.length === 1 ? otherBankDimensions[0] : undefined;
    // Each transfer row finds its own counterpart from the other banks'
    // stored transactions; the explicit inter_account_dimension_id (or the
    // only other bank) is a fallback that never overrides evidence. A row
    // without a determinable counterpart is held on its own (counterpartHold).
    const counterparts = resolveWiseRowCounterparts({
      rows: hintedRows,
      allRows: rows,
      wiseDim: wiseDimensionId,
      otherDims: otherDimensions,
      existingTx,
      journals: journalSnapshot,
      lookups: bankAccountLookups,
      companyLegalName: invoiceInfoSnapshot.invoice_company_name ?? undefined,
      explicit: inter_account_dimension_id,
      overrides: counterpartOverrideMap,
    });
    const ownCompanyIdentity = normalizeWiseCompanyName(invoiceInfoSnapshot.invoice_company_name);
    const approvedSet = new Set(approvedTransferIds);
    const notOwnSet = new Set(notOwnTransferIds);

    // No other configured bank account (e.g. a Wise-only company): unchanged
    // from before, the explicit / auto-detected value is classified as given
    // and the row is created unconfirmed with its review.
    const unresolvedTargetDimensionId = inter_account_dimension_id === undefined
      ? autoDetectedInterAccountDimId
      : isPositiveSafeInteger(inter_account_dimension_id)
        ? inter_account_dimension_id
        : undefined;

    for (const row of hintedRows) {
      const resolution = counterparts.get(row);
      const resolvedDim = resolution === undefined
        ? unresolvedTargetDimensionId
        : "dim" in resolution ? resolution.dim : undefined;
      const decision = classifyWiseOwnTransfer(
        row,
        wiseDimensionId,
        resolvedDim,
        configuredDimensions,
        identityDimensions,
        invoiceInfoSnapshot.invoice_company_name ?? undefined,
        approvedSet.has(row.id),
      );
      // A confirmed third-party payment needs no counterpart bank. Only the
      // absence of all candidate evidence makes the dimension hold moot.
      if (notOwnSet.has(row.id) && resolution !== undefined && "hold" in resolution &&
        resolution.hold.code === "wise_transfer_dimensions_unverified" &&
        resolution.hold.evidence_transaction_ids.length === 0) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          externalPayment: "owner",
        });
        continue;
      }
      // No inter_account_dimension_id, no own-account evidence of any kind and
      // an external endpoint that is provably not an own account: a payment to
      // or from a third party, as with a fallback counterpart below, not an
      // own transfer to hold.
      if (inter_account_dimension_id === undefined && resolution !== undefined && "hold" in resolution && !approvedSet.has(row.id) &&
        resolution.hold.code === "wise_transfer_dimensions_unverified" &&
        resolution.hold.evidence_transaction_ids.length === 0 &&
        wiseExternalEndpointIsForeign(row, identityDimensions, ownCompanyIdentity, invoiceInfoSnapshot.invoice_company_name ?? undefined)) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          externalPayment: "automatic",
        });
        continue;
      }
      if (resolution !== undefined && "hold" in resolution) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          counterpartHold: wiseCounterpartHoldReview(row, resolution.hold, decision.sourceVerified, decision.targetVerified),
          ...(resolution.hold.selected_by_override === true ? { counterpartOverrideApplied: true as const } : {}),
          // The counterpart hold stays; the owner's decision is reported on
          // its own, unbound to the row (holdRow replaces a row's reviews).
          ...(notOwnSet.has(row.id)
            ? { notOwnConflict: notOwnConflictReview(row, WISE_NOT_OWN_TRANSFER_HELD_REASON, decision) }
            : {}),
        });
        continue;
      }
      // Own-account evidence (or the owner's pick among the evidenced banks)
      // says the row is an own transfer: the owner's not-own decision
      // contradicts it, so the row is held rather than booked either way.
      if (notOwnSet.has(row.id) && resolution !== undefined &&
        (resolution.basis === "evidence" || resolution.basis === "owner_selected" || resolution.otherEvidenceDims !== undefined)) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          counterpartHold: notOwnConflictReview(row, resolution.otherEvidenceDims !== undefined
            ? "not_own_transfer_ids lists this transfer, but candidate own-account bank rows remain uncertain. The row is not imported. Review those bank rows with the owner before treating it as a third-party payment."
            : WISE_NOT_OWN_TRANSFER_EVIDENCE_REASON(resolution.dim), decision),
          ...(resolution.basis === "owner_selected" ? { counterpartOverrideApplied: true as const } : {}),
        });
        continue;
      }
      if (notOwnSet.has(row.id)) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          externalPayment: "owner",
        });
        continue;
      }
      // A transfer whose counterpart is only the fallback (no own-account
      // evidence of any strength) and whose external endpoint is provably not
      // an own account pays a third party: it is imported as an ordinary,
      // unconfirmed row instead of waiting on an ownership review. It stays a
      // transfer candidate, so every Wise-side hold still applies to it.
      if (
        resolution !== undefined &&
        (resolution.basis === "explicit" || resolution.basis === "only_other_bank") &&
        resolution.otherEvidenceDims === undefined &&
        decision.review?.code === "wise_transfer_ownership_unverified" &&
        wiseExternalEndpointIsForeign(row, identityDimensions, ownCompanyIdentity, invoiceInfoSnapshot.invoice_company_name ?? undefined)
      ) {
        transferDecisions.set(row, {
          sourceVerified: decision.sourceVerified,
          targetVerified: decision.targetVerified,
          externalPayment: "automatic",
        });
        continue;
      }
      transferDecisions.set(row, resolution !== undefined
        ? {
            ...decision,
            counterpartBasis: resolution.basis,
            ...(resolution.basis === "owner_selected" ? { counterpartOverrideApplied: true as const } : {}),
          }
        : decision);
    }
  }

  // Resolve the conditional own-company read BEFORE the pure projection so the
  // command build receives every ledger snapshot as data.
  const approvedTransferDecisions = [...transferDecisions.values()].filter(
    decision => decision.ownershipBasis !== undefined,
  );
  let ownCompanyClientMatches: Awaited<ReturnType<typeof api.clients.findByName>> = [];
  if (approvedTransferDecisions.length > 0 && invoiceInfoSnapshot?.invoice_company_name) {
    ownCompanyClientMatches = (await api.clients.findByName(invoiceInfoSnapshot.invoice_company_name)).filter(isLiveClient);
  }
  const ownCompanyClientId = resolveOwnCompanyClientId(
    invoiceInfoSnapshot?.invoice_company_name ?? undefined,
    ownCompanyClientMatches,
  );

  // Rows booked as ordinary payments get their client by the CAMT
  // counterparty-name rule, so they can be confirmed without a manual
  // clients_id (the API refuses a payment with no buyer/supplier). The
  // resolved id joins the create payload and so binds the digest.
  const clientResolutions = new Map<WiseRow, WiseClientResolution>();
  const clientResolutionsByName = new Map<string, WiseClientResolution>();
  const activityClients = activity ? await api.clients.listAll() : undefined;
  const historyCandidates = new Map<WiseRow, number>();
  const wiseCounterpartyRows: WiseRow[] = [];
  for (const row of eligible) {
    if (!wiseRowNeedsClientResolution(transferDecisions.get(row))) continue;
    // Only the counterparty endpoint names the client: the recipient of an
    // outgoing row, the sender of an incoming one. A blank one leaves the
    // client unresolved rather than falling back to the own-company endpoint.
    const direction = sourceDirectionForWiseDirection(row.direction);
    const name =
      direction === "OUT" ? row.targetName :
      direction === "IN" ? row.sourceName :
      undefined;
    const normalizedName = normalizeCompanyName(name);
    if (!name || !normalizedName) continue;
    // The lookup is a substring match on the name as written: key the cache
    // on that (as CAMT does), not on the normalized form.
    const cacheKey = name.trim().replace(/\s+/g, " ").toLowerCase();
    let resolution = clientResolutionsByName.get(cacheKey);
    if (resolution === undefined) {
      resolution = await lookupPaymentClient(api, name, activityClients);
      clientResolutionsByName.set(cacheKey, resolution);
    }
    if (activity && resolution.ambiguous && !resolution.weak) {
      return activityHold(row.rowIndex, "ambiguous client identity");
    }
    // Wise's own activity row (an ACCRUAL_CHARGE asset fee, a fee, interest or
    // charge paid to "TransferWise") with no client of that name: the row takes
    // the Wise client the fee rows use, else the API refuses to confirm it (H5,
    // live 2026-12-19). A transfer or card payment to a company whose name only
    // starts with "Wise" (Wise Media OÜ) keeps the history lookup below.
    if (resolution.clients_id === undefined && resolution.ambiguous !== true && isWiseOwnActivityRow(row) && isWiseCounterpartyName(name)) {
      wiseCounterpartyRows.push(row);
      continue;
    }
    // No exact-name client (and no exact-name ambiguity): an outgoing card row
    // may take the client its earlier confirmed payments to the merchant
    // consistently carry. Per row, never cached by name: it depends on the
    // row's date.
    if (resolution.clients_id === undefined && resolution.ambiguous !== true) {
      const { clients_id: historyClientsId, ambiguous } = wiseCardClientEvidence(row, existingTx, accounts_dimensions_id);
      if (activity && ambiguous) {
        return activityHold(row.rowIndex, "ambiguous card payment history");
      }
      if (historyClientsId !== undefined) {
        historyCandidates.set(row, historyClientsId);
        continue;
      }
    }
    clientResolutions.set(row, resolution);
  }
  if (wiseCounterpartyRows.length > 0) {
    const currentClients = activityClients ?? await api.clients.listAll();
    const wiseClients = currentClients.filter(c => c.id !== undefined && isWiseClientName(c.name) && isLiveClient(c));
    // Several live Wise clients: the one earlier Wise fee rows of this account carry, else none (with a note).
    const feeRowClients = new Set(existingTx.filter(tx => tx.accounts_dimensions_id === accounts_dimensions_id && tx.is_deleted !== true &&
      wiseTagIdentity(tx.description)?.leg === "fee").map(tx => tx.clients_id));
    const usedByFees = wiseClients.filter(c => feeRowClients.has(c.id));
    const wiseClient = wiseClients.length === 1 ? wiseClients[0] : usedByFees.length === 1 ? usedByFees[0] : undefined;
    for (const row of wiseCounterpartyRows) {
      clientResolutions.set(row, wiseClient?.id !== undefined
        ? { clients_id: wiseClient.id, match_type: "wise_client", matched_client_name: wiseClient.name, matched_client_code: wiseClient.code ?? null }
        : wiseClients.length > 1 ? { ambiguous: true } : {});
    }
  }
  // The historical client must still be live: read the clients fresh (preview
  // and execute alike) and leave a missing, deleted or deactivated one unset.
  // The resulting clients_id joins the create payload and so the digest: a
  // client deactivated after review drops it at execute, which is plan drift.
  if (historyCandidates.size > 0) {
    if (!activityClients) api.clients.invalidateListCache();
    const currentClients = activityClients ?? await api.clients.listAll();
    for (const [row, clientsId] of historyCandidates) {
      const client = currentClients.find(candidate => candidate.id === clientsId);
      const live = client !== undefined && isLiveClient(client);
      clientResolutions.set(row, live ? {
        clients_id: clientsId, match_type: "confirmed_history", matched_client_name: client.name, matched_client_code: client.code ?? null,
      } : {});
    }
  }

  let payrollCandidates: WiseRow[] = [];
  let payrollAccounts: readonly number[] = [];
  if (activity && activityClients) {
    payrollAccounts = payrollLiabilityCandidates(resolvePayrollLiability(await api.readonly.getAccounts({ fresh: true })));
    payrollCandidates = eligible.filter(row => row.id.startsWith("TRANSFER-") && row.direction === "OUT" &&
      !row.reviewedPayrollPurpose && !provenStoredActivityRows.has(row) &&
      isPayrollRecipient(clientResolutions.get(row)?.clients_id, activityClients, journalSnapshot, payrollAccounts));
    // The reference as the draft stores it (Astra high N2): one that is only the reviewed marker is no reference.
    const payrollRows = payrollCandidates.filter(row => !wiseStoredReference(row));
    if (payrollRows.length) return payrollRecipientHold(payrollRows, payrollAccounts);
  }

  const paymentRows = eligible.filter(r => sourceDirectionForWiseDirection(r.direction) === "OUT" && bookedAmountForWiseRow(r) > 0);
  const purchaseInvoicesApi = api.purchaseInvoices;
  const hasPaymentCandidates = paymentRows.length > 0 && purchaseInvoicesApi !== undefined;
  const allPurchaseInvoices = hasPaymentCandidates ? await purchaseInvoicesApi.listAll() : [];

  const projectionInput = {
    reviewedActivity: !!activity,
    eligible,
    allRows: rows,
    accountsDimensionsId: accounts_dimensions_id,
    accountDimensions: accountDimensionsSnapshot,
    // Known up front when given or unambiguous, so every pass sees which
    // journal postings are fee expenses (a stored fee row is never expensed
    // twice); a missing or ambiguous one fails only if a fee row survives.
    feeAccountDimensionsId: optionalWiseFeeAccountDimensionId(accountDimensionsSnapshot, fee_account_dimensions_id, fee_account_relation_id),
    wiseClientId: undefined as number | undefined,
    existingTx,
    transferDecisions,
    postingDimensionsSnapshot,
    bankDimensionIds,
    journalSnapshot,
    createInterAccountGuard: (ownDimensionIds: Set<number>, journals: Journal[]) =>
      BookingGuard.fromSnapshot(api, journals, ownDimensionIds),
    findDuplicatePostings: findDuplicatePostingsInJournals,
    approvedTransferIds: new Set(approvedTransferIds),
    journalizedTransferIds: journalized_transfer_ids,
    acknowledgedJournalHolds: canonicalAcknowledgements,
    counterpartOverrides: canonicalOverrides,
    ownCompanyClientId,
    allPurchaseInvoices,
    clientResolutions,
    companyLegalName: invoiceInfoSnapshot?.invoice_company_name ?? undefined,
    bankAccountLookups,
    pendingWriteTags,
  };
  let finalProjectionInput: WiseProjectionInput = projectionInput;
  let projected = projectWiseCommands(projectionInput);
  // A planned main create (e.g. a card row) may already be booked by a manual
  // journal labelled with its Wise ID (exact-label pass), and a planned fee by
  // a manual fee journal (fee pass): read the journals and re-project. Same
  // condition on dry run and execute, so the digest agrees.
  if (!journalsReadUpFront && projected.commands.some(command =>
    command.action === "main_create" || command.action === "fee_create_and_confirm")) {
    journalSnapshot = await api.journals.listAllWithPostings();
    journalsRead = true;
    projectionInput.journalSnapshot = journalSnapshot;
    projected = projectWiseCommands(projectionInput);
  }

  // Fee dimension and Wise client are resolved only when a fee row survives
  // dedup, so a fully imported re-run never needs (or fails on) them.
  let feeAccountDimensionsId: number | undefined;
  let allClientsSnapshot: Awaited<ReturnType<typeof api.clients.listAll>> = [];
  if (projected.feeResolutionRequired) {
    feeAccountDimensionsId = resolveWiseFeeAccountDimensionId(accountDimensionsSnapshot, fee_account_dimensions_id, fee_account_relation_id);
    allClientsSnapshot = await api.clients.listAll();
    const wiseClient = allClientsSnapshot.find(c => isWiseClientName(c.name) && isLiveClient(c));
    // Without a Wise client the fee rows can be created but never confirmed;
    // refuse the whole import up-front instead of leaving stray PROJECT rows.
    if (!wiseClient?.id) {
      return { ok: false, failure: { kind: "wise_client_not_found" } };
    }
    finalProjectionInput = { ...projectionInput, feeAccountDimensionsId, wiseClientId: wiseClient.id };
    projected = projectWiseCommands(finalProjectionInput);
  }

  // ECB rates of the non-EUR main and fee creates (the API refuses a non-EUR
  // row without currency_rate). The dry run resolves each row date's rate once
  // and freezes every outcome, success or failure, in the plan; execute
  // replays exactly those and never fetches. A key the plan never resolved
  // means the plan no longer fits the ledger and source: plan drift. The
  // outcomes bind the digest, so a different rate needs a new plan.
  const fxKeys = wiseFxKeys(projected.commands);
  let fxOutcomes: FrozenFxOutcomes = {};
  if (fxKeys.length > 0) {
    if (executeRequested) {
      const frozen = readFrozenFxOutcomes(storedWisePlan?.privatePayload);
      const unbound = fxKeys.filter(key => !Object.prototype.hasOwnProperty.call(frozen, key));
      if (unbound.length > 0) {
        return { ok: false, failure: { kind: "plan_drift", detail: `the reviewed plan holds no ECB rate for ${unbound.join(", ")} (fx_rate_unbound)` } };
      }
      fxOutcomes = Object.fromEntries(fxKeys.map(key => [key, frozen[key]!]));
    } else {
      fxOutcomes = await resolveFrozenFxOutcomes(fxKeys, input.ecb);
    }
    projected = projectWiseCommands({ ...finalProjectionInput, fxOutcomes });
  }
  const fxFingerprint = (outcome: FxOutcome) => outcome.ok ? ecbProvenanceFingerprint(outcome.rate) : { code: outcome.code };
  // Astra r2: the full sanitized reference is read before the description budget. When it names payroll but the
  // stored draft would not (the wording sat in the cut-off end), the owner answers the purpose question instead.
  // Astra final B5: every new outgoing transfer, whatever the recipient's name resolves to. A payee that matches no
  // payroll client exactly ("Mari Ann Maasikas" for the staff client "Mari Maasikas") must not lose the wording either.
  const lostPayrollWording = (activity ? eligible : []).filter(row => {
    if (!row.id.startsWith("TRANSFER-") || row.direction !== "OUT" || row.reviewedPayrollPurpose || provenStoredActivityRows.has(row)) return false;
    const reference = wiseStoredReference(row);
    if (!reference || !hasPayrollWording(reference)) return false;
    const command = projected.commands.find(c => c.action === "main_create" && c.row_index === row.rowIndex);
    if (command === undefined || command.action !== "main_create") return false;
    const stored = effectiveBankTransactionFields(command.create_payload);
    return !salaryPaymentEvidence({
      description: stored.description, ref_number: stored.ref_number, bank_account_name: command.create_payload.bank_account_name,
    }).explicitSalary;
  });
  if (lostPayrollWording.length) return payrollRecipientHold(lostPayrollWording, payrollAccounts, "reference_cut");
  const commands = projected.commands;
  const created = projected.created;
  const skipped = projected.skipped;
  skipped.push(...fxSkipped);
  const ownershipReviews = projected.ownershipReviews;
  ownershipReviews.push(...csvReviews);
  const invoiceFixCandidates = projected.invoiceFixCandidates.map(presentWiseInvoiceDecision);
  const alreadyJournalized = projected.alreadyJournalized;
  if (activity) {
    // manualLookalikes already held every exact-amount untagged row of the
    // movement until the owner named it in not_duplicate_of: such a row is
    // released here too, never by a partial naming.
    for (let i = ownershipReviews.length - 1; i >= 0; i--) {
      const review = ownershipReviews[i]!;
      const named = rows.find(row => row.id === review.wise_id)?.reviewedNotDuplicateOf;
      if (review.code === "wise_untagged_ledger_match" && review.ledger_transaction_ids?.length &&
          review.ledger_transaction_ids.every(id => named?.includes(id))) ownershipReviews.splice(i, 1);
    }
    const index = buildWiseSideJournalIndex(journalSnapshot, accounts_dimensions_id);
    for (const command of [...commands, ...alreadyJournalized]) {
      if ("action" in command && command.action !== "main_create") continue;
      const released = releasedRegistrationJournals(rows.find(row => row.rowIndex === command.row_index), command.wise_id,
        existingTx, journalSnapshot, accounts_dimensions_id);
      const journalConflict = activityJournalConflict(command, journalSnapshot, index, accounts_dimensions_id, released);
      if (journalConflict) {
        const { journalIds } = journalConflict;
        return activityHold(command.row_index, `a conflicting ledger journal${journalIds.length ? ` (candidate_journal_ids: ${journalIds.join(", ")})` : ""}`);
      }
    }
  }
  const firstInvoiceMatch = invoiceFixCandidates[0];
  if (activity && firstInvoiceMatch) {
    const { row_index, wise_id, invoice_id } = firstInvoiceMatch;
    return activityHold(row_index, `Wise payment ${wise_id} matching purchase invoice ID ${invoice_id} (${invoiceFixCandidates.length} candidate pair(s) in this selection). Check the invoice amount and currency with the owner`);
  }
  if (activity && (ownershipReviews.length ||
      commands.some(command => command.action !== "main_create" || command.booked_currency !== "EUR") ||
      (executeRequested && !orderedIdsEqual([...(input.approvedWiseIds ?? [])], commands.map(command => command.wise_id))))) {
    return { ok: false, failure: { kind: "wise_activity_review_required" } };
  }
  // Rows held because their counterpart is unresolved or contradicted. Info
  // only: the other rows proceed (no whole-plan block).
  const counterpartHoldReviews = ownershipReviews.filter(review => review.counterpart_candidate_dimension_ids !== undefined);

  const canonicalPlanningArgs = {
    source_identity: sourceIdentity,
    accounts_dimensions_id,
    fee_account_dimensions_id,
    fee_account_relation_id,
    resolved_fee_account_dimensions_id: feeAccountDimensionsId,
    inter_account_dimension_id,
    resolved_inter_account_dimension_id: inter_account_dimension_id ?? autoDetectedInterAccountDimId,
    confirm_own_transfer_ids: [...approvedTransferIds].sort(),
    // The owner's not-own decision changes how rows are presented and held,
    // so it binds the digest and the plan scope. Omitted when empty, keeping
    // earlier plans byte-identical.
    ...(notOwnTransferIds.length > 0 ? { not_own_transfer_ids: [...notOwnTransferIds].sort() } : {}),
    // The mapping changes which rows are created, so it binds the digest and
    // the plan scope. Omitted when empty, keeping earlier plans byte-identical.
    ...(journalized_transfer_ids !== undefined && journalized_transfer_ids.length > 0
      ? {
          journalized_transfer_ids: journalized_transfer_ids
            .map(({ wise_id, journal_id }) => ({ wise_id, journal_id }))
            .sort((left, right) => left.wise_id < right.wise_id ? -1 : left.wise_id > right.wise_id ? 1 : left.journal_id - right.journal_id),
        }
      : {}),
    // Acknowledgements release held rows, so they bind the digest and the plan
    // scope too. Omitted when empty, keeping earlier plans byte-identical.
    ...(canonicalAcknowledgements.length > 0 ? { acknowledged_journal_holds: canonicalAcknowledgements } : {}),
    // An override decides a row's counterpart: it binds the digest and the
    // plan scope. Omitted when empty, keeping earlier plans byte-identical.
    ...(canonicalOverrides.length > 0 ? { counterpart_overrides: canonicalOverrides } : {}),
    date_from,
    date_to,
    skip_jar_transfers: skipJars,
  };
  const approvedCommandDigest = commands.length > 0
    ? approvalDigest({
        domain: WISE_APPROVAL_DOMAIN,
        version: WISE_COMMAND_VERSION,
        connection_fingerprint: api.transactions.connectionFingerprint,
        ...(activity ? {
          reviewed_activity_sha256: sourceIdentity.digest_sha256,
          reviewed_clients: eligible.map(row => ({ wise_id: row.id, resolution: clientResolutions.get(row) ?? null })),
        } : { raw_csv_sha256: rawCsvSha256 }),
        planning_args: canonicalPlanningArgs,
        commands,
        already_journalized: alreadyJournalized.map(assertion => ({
          wise_id: assertion.wise_id,
          row_key: assertion.row_key,
          existing_journal_id: assertion.existing_journal_id,
          current_journal_state: assertion.current_journal_state,
        })),
        current_state: {
          transactions: existingTx,
          account_dimensions: accountDimensionsSnapshot,
          bank_accounts: bankAccountsSnapshot,
          invoice_info: invoiceInfoSnapshot,
          clients: allClientsSnapshot,
          own_company_client_matches: ownCompanyClientMatches,
          journals: journalSnapshot,
        },
        // Omitted without non-EUR creates, keeping EUR digests byte-identical.
        ...(fxKeys.length > 0
          ? { fx_outcomes: Object.fromEntries(fxKeys.map(key => [key, fxFingerprint(fxOutcomes[key]!)])) }
          : {}),
      })
    : undefined;

  // The enumerated set of ownership-transfer rows that REQUIRE explicit operator
  // approval, in the exact order the preview presents them (eligible/hinted
  // order). A row is in the set whether or not it was approved this run.
  const unverifiedOwnershipIds = hintedRows
    .filter(row => {
      const decision = transferDecisions.get(row);
      return decision !== undefined &&
        (decision.ownershipBasis === "operator_approved" ||
          decision.review?.code === "wise_transfer_ownership_unverified");
    })
    .map(row => row.id);

  // DRY RUN: issue an immutable server plan the operator reviews.
  let planHandle: string | undefined;
  if (!executeRequested && mintPlanHandle && commands.length > 0 && approvedCommandDigest !== undefined) {
    const planInput: ExecutionPlanInput = {
      normalizedArgs: stripUndefinedDeep(canonicalPlanningArgs) as PlanRecord,
      sourceIdentities: [stripUndefinedDeep({ ...sourceIdentity }) as PlanRecord],
      liveSnapshot: stripUndefinedDeep({ connection_fingerprint: api.transactions.connectionFingerprint }),
      commands: commands.map((command, index) => ({
        id: wisePlanCommandId(index),
        category: WISE_PLAN_COMMAND_CATEGORY[command.action],
        reviewProjection: wisePlanReviewProjection(command),
      })),
      counts: {
        total_csv_rows: rows.length,
        eligible: eligible.length + preSkippedEligible,
        filtered_out: rows.length - eligible.length - preSkippedEligible,
        would_create: created.length,
        command_count: commands.length,
        already_journalized: alreadyJournalized.length,
        needs_review: ownershipReviews.length,
        invoice_currency_fixes: invoiceFixCandidates.length,
      },
      totals: {
        command_count: commands.length,
        inter_account_commands: commands.filter(command => command.action === "inter_account").length,
        fee_commands: commands.filter(command => command.action === "fee_create_and_confirm").length,
      },
      exclusions: skipped.map(entry => stripUndefinedDeep({ wise_id: entry.wise_id, reason: entry.reason })),
      reviews: ownershipReviews.map(review => stripUndefinedDeep({ ...review })),
      privatePayload: {
        digest: approvedCommandDigest,
        approved_transfer_ids: [...approvedTransferIds],
        unverified_ownership_ids: [...unverifiedOwnershipIds],
        normalized_args: canonicalPlanJson(canonicalPlanningArgs),
        ...(inputSnapshot ? { source_paths: [planBoundFileReference(source, inputSnapshot, input.sourceOperation ?? FILE_REFERENCE_OPERATIONS.wise)] } : {}),
        ...(fxKeys.length > 0 ? { fx_outcomes: fxOutcomes as unknown as PlanData } : {}),
      },
    };
    planHandle = runtimeSafetyContext.planStore.issue(WISE_PLAN_DOMAIN, planInput);
  }

  // EXECUTE gates (zero mutations on any failure), before the mutation loop.
  // Ownership re-preview is checked first so a mismatched approval yields a
  // clear ownership signal rather than a generic digest mismatch.
  if (executeRequested && storedWisePlan) {
    const storedPrivate = isRecord(storedWisePlan.privatePayload) ? storedWisePlan.privatePayload : undefined;
    const storedApprovedIds = Array.isArray(storedPrivate?.approved_transfer_ids)
      ? (storedPrivate!.approved_transfer_ids as PlanData[]).filter((value): value is string => typeof value === "string")
      : undefined;
    if (!storedApprovedIds || !orderedIdsEqual([...approvedTransferIds].sort(), [...storedApprovedIds].sort())) {
      return { ok: false, failure: { kind: "ownership_reapproval_required" } };
    }
    try {
      if (inputSnapshot) assertFileInputSnapshotIdentity(inputSnapshot, storedWisePlan.sourceIdentities[0], {
        allowedExtensions: [".csv"],
        maxSize: WISE_MAX_FILE_SIZE,
      });
    } catch (error) {
      if (!(error instanceof FileInputSnapshotError)) throw error;
      return {
        ok: false,
        failure: {
          kind: "plan_drift",
          reason: describeSourceReReadFailure(error.code).reason,
          detail: error.code === "file_input_changed"
            ? "the Wise source file (bytes or location) changed since the plan was reviewed"
            : "the reviewed Wise plan's source identity is invalid",
        },
      };
    }
    if (canonicalPlanJson(storedWisePlan.normalizedArgs) !== canonicalPlanJson(canonicalPlanningArgs)) {
      return { ok: false, failure: { kind: "plan_drift", detail: "the import arguments changed since the plan was reviewed" } };
    }
    const storedDigest = storedPrivate?.digest;
    if (typeof storedDigest !== "string" || storedDigest !== approvedCommandDigest) {
      return { ok: false, failure: { kind: "plan_drift", detail: "the reviewed command plan no longer matches the current ledger and source" } };
    }
    if (canonicalPlanJson(storedPrivate?.unverified_ownership_ids ?? null) !== canonicalPlanJson([...unverifiedOwnershipIds])) {
      return { ok: false, failure: { kind: "plan_drift", detail: "the set of unverified ownership transfers changed since the plan was reviewed" } };
    }
  }

  if (executeRequested && (
    approvedCommandDigest === undefined || approved_command_digest !== approvedCommandDigest
  )) {
    return { ok: false, failure: { kind: "digest_mismatch" } };
  }
  if (!executeRequested && approved_command_digest !== undefined && approvedCommandDigest === undefined) {
    return { ok: false, failure: { kind: "digest_mismatch" } };
  }

  // Throttled: only the first in-window notification of a tight loop is ever
  // emitted, so one call reports the same progress.
  await reportProgress(0, eligible.length);

  const interAccountResults: WiseInterAccountResult[] = [];

  if (executeRequested) {
    // executeWiseImport holds the company's Wise lock for the whole run.
    const releaseExecutionLock = executionLockHeld
      ? async () => undefined
      : await acquireWiseExecutionLock(`${api.transactions.connectionFingerprint}\0wise`);
    try {
      created.splice(0, created.length);
      const runtimeIds = new Map<string, number>();
      const successfulCommands = new Set<string>();
      // The pre-write checks read the dates of the rows this run writes ± 35
      // days again and take the rest from the whole reads above (as CAMT
      // does). Every check is about a command's own row (its nearby bookings,
      // its Wise ID, its history); rows without a command (filtered out, held,
      // already imported) only lend their IDs and amounts from the statement.
      const writtenRows = new Set(commands.map(command => command.row_index));
      const recheck = createWiseLedgerRecheck(
        api,
        camtRecheckWindow({
          entries: eligible.filter(row => writtenRows.has(row.rowIndex)).map(row => ({ date: wiseRowDate(row) })),
          statement_metadata: { period: {} },
        }),
        { transactions: wholeTransactions, journals: journalsRead ? journalSnapshot : undefined },
        () => new Set(runtimeIds.values()),
      );
      let stoppedIndeterminate = false;
      // Per-transfer-leg Wise-side guard: immediately before each write of a
      // transfer row (main create, fee create, fee confirm, inter-account
      // confirm) the journals are read again and the plan's identity and
      // evidence checks re-run. Every write reads fresh: the execution lock is
      // per process, so another process may write between two legs. Exempt:
      // the leg's proven coverage, this run's own registration journals, and
      // journals unchanged since the reviewed snapshot (so execute is never
      // stricter than the preview, and an acknowledgement holds only while its
      // journals are unchanged). A block or a failed read skips the rest of
      // that row; other rows proceed. Non-transfer fees repeat the fee pass
      // on fresh journals before both creation and confirmation.
      const holdCheckByRow = new Map(projected.holdCheckRows.map(check => [check.row_index, check]));
      const rowsByIndex = new Map(eligible.map(row => [row.rowIndex, row]));
      const wiseLabels = knownWiseLabelsFor(rows, existingTx);
      const snapshotJournals = new Map(journalSnapshot.filter(journal => journal.id !== undefined).map(journal => [journal.id!, journal]));
      const blockedRows = new Set<number>();
      const reviewedById = new Map(existingTx.map(tx => [tx.id, tx]));
      const createdLegs = new Map<number, MainCreateCommand | FeeCreateCommand>();
      const sourceRowOf = (tx: Transaction): WiseRow | undefined => {
        if (tx.id === undefined) return undefined;
        const created = createdLegs.get(tx.id);
        if (created && wiseTag(tx.description) === `WISE:${created.wise_id}`) return rowsByIndex.get(created.row_index);
        const claimed = projected.claimedLegs.get(tx.id);
        return claimed && exactStateMatches(tx, reviewedById.get(tx.id)) ? claimed : undefined;
      };
      // The projection has already assigned unchanged stored legs one-to-one.
      // Recheck identity on transactions even when their journals have not
      // appeared yet. Only skip the validated draft and known sibling legs.
      const guardTransactionIdentity = (
        command: MainCreateCommand | FeeCreateCommand, fresh: Transaction[], draftId?: number,
      ): void => {
        const row = rowsByIndex.get(command.row_index);
        if (!row) throw new Error("Missing reviewed Wise source row");
        const kind = command.action === "main_create" ? "main" : "fee";
        const expected = `WISE:${command.wise_id}`;
        const conflict = fresh.find(tx => {
          if (!isNonVoidTransaction(tx) || (draftId !== undefined && tx.id === draftId)) return false;
          const tag = wiseTag(tx.description);
          if (tag === expected) return true;
          return conflictsWithWiseLeg(tx, row, kind, sourceRowOf(tx));
        });
        if (!conflict) return;
        blockedRows.add(command.row_index);
        const phase = draftId === undefined ? "create" : "confirmation";
        throw new Error(`Stale transaction precondition: an equivalent Wise transaction appeared before ${phase} (transaction ${conflict.id ?? "without ID"})`);
      };
      const liveConflicts = new Map<string, ReviewedDraftConflict>();
      const wiseSideBlock = (command: WiseImportCommand, legKind: "main" | "fee", freshJournals: Journal[], freshTransactions: Transaction[]): string | undefined => {
        const check = holdCheckByRow.get(command.row_index);
        const leg = check?.legs[legKind];
        const row = rowsByIndex.get(command.row_index);
        if (check === undefined || leg === undefined || row === undefined) return undefined;
        if (check.nonTransferFee) {
          const current = new Map(freshJournals.map(journal => [journal.id, journal]));
          const unchanged = (id: number) => current.has(id) && exactStateMatches(current.get(id), snapshotJournals.get(id));
          const acknowledged = new Set(check.acknowledged_ids ?? []);
          for (const id of acknowledged) {
            if (!unchanged(id)) return `journal ${id} changed or disappeared after the fee acknowledgement. Review the fee again.`;
          }
          const { legId, mainJournalIds } = check.nonTransferFee;
          const ids = nonTransferFeeJournalIds(row, legId, leg.leg, new Set(mainJournalIds.filter(unchanged)), {
            sourceRowOf,
            journalSnapshot: freshJournals, existingTx: freshTransactions.filter(isNonVoidTransaction),
            accountsDimensionsId: command.wise_dimension_id, knownWiseLabels: wiseLabels,
            wiseSideIndex: buildWiseSideJournalIndex(freshJournals, command.wise_dimension_id),
          }).filter(id => !acknowledged.has(id));
          return ids.length ? `journal ${ids.join(", ")} may already book this Wise fee. Review the fee again.` : undefined;
        }
        const createdHere = new Set(runtimeIds.values());
        const exempt = (journal: Journal | undefined, coverage: ReadonlySet<number>) => journal?.id !== undefined && (
          coverage.has(journal.id) ||
          (journal.operation_type === "TRANSACTION" && journal.operations_id !== undefined && createdHere.has(journal.operations_id)) ||
          (exactStateMatches(journal, snapshotJournals.get(journal.id)) &&
            !otherWiseRegistration(journal, row, command.wise_dimension_id, existingTx, journalSnapshot)));
        const rowCoverage = new Set([...(check.legs.main?.coverage ?? []), ...(check.legs.fee?.coverage ?? [])]);
        const identityIds = freshJournals
          .filter(journal => journal.id !== undefined && !journal.is_deleted && !exempt(journal, rowCoverage) &&
            (journalLabelledWithWiseId(journal, row.id) || (legKind === "fee" && labelledAsSameTransferFee(journal, row))))
          .map(journal => journal.id!);
        if (identityIds.length > 0) {
          return `journal ${identityIds.sort((left, right) => left - right).join(", ")} labelled with this Wise transfer appeared or changed before the ${legKind} leg was written`;
        }
        const wiseSide = buildWiseSideJournalIndex(freshJournals, command.wise_dimension_id);
        const skipOther = (journal: Journal) => labelledWithOtherWiseId(journal, row, wiseLabels) ||
          otherWiseRegistration(journal, row, command.wise_dimension_id, freshTransactions, freshJournals);
        const evidence = wiseLegEvidence(wiseSide, leg.leg, skipOther);
        // B2, as in the plan: a fee-only or combined hand journal up to 7 days away.
        const handBookedFee = legKind === "fee" ? wiseFeeHandBookingEvidence(wiseSide, row, skipOther) : [];
        const byId = new Map(freshJournals.map(journal => [journal.id, journal]));
        const legCoverage = new Set(leg.coverage);
        const blocking = sortedUniqueIds(evidence.certain, evidence.uncertain, handBookedFee)
          .filter(id => !exempt(byId.get(id), legCoverage));
        return blocking.length > 0
          ? `journal ${blocking.join(", ")} on the Wise account may already book this transfer's ${legKind} leg (appeared or changed since the reviewed plan)`
          : undefined;
      };
      // The row's counterpart, resolved again from the fresh ledger, must
      // still be the one the plan confirms against.
      const counterpartDrift = (row: WiseRow, command: InterAccountCommand, freshTransactions: Transaction[], freshJournals: Journal[]): string | undefined => {
        if (otherDimensions.size === 0) return undefined;
        const resolution = resolveWiseRowCounterparts({
          rows: [row],
          allRows: rows,
          wiseDim: command.wise_dimension_id,
          otherDims: otherDimensions,
          existingTx: freshTransactions.filter(isNonVoidTransaction),
          journals: freshJournals,
          lookups: bankAccountLookups,
          companyLegalName: invoiceInfoSnapshot?.invoice_company_name ?? undefined,
          explicit: inter_account_dimension_id,
          overrides: counterpartOverrideMap,
        }).get(row);
        const resolved = resolution === undefined ? undefined : "dim" in resolution ? resolution.dim : undefined;
        return resolved === command.counterpart_dimension_id
          ? undefined
          : `Stale counterpart precondition: the transfer's counterpart bank account is no longer ${command.counterpart_dimension_id} (${resolution !== undefined && "hold" in resolution ? resolution.hold.code : "changed"})`;
      };
      // G1, as in the plan: journals on the Wise account that may already book
      // this own transfer more than one day away, or from the other bank at an
      // amount a fee explains. Exempt: this run's own
      // registrations, journals the plan found other rows own, acknowledged
      // journals unchanged since the reviewed snapshot, another Wise ID's
      // label and another stored Wise row's registration.
      const transferPostedNearby = (transfer: InterAccountCommand, freshJournals: Journal[], freshTransactions: Transaction[]): number[] => {
        const row = rowsByIndex.get(transfer.row_index);
        const check = holdCheckByRow.get(transfer.row_index);
        const acknowledged = new Set(check?.acknowledged_ids ?? []);
        const claimed = new Set(check?.claimed_by_other_rows ?? []);
        const createdHere = new Set(runtimeIds.values());
        const journals = freshJournals.filter(journal =>
          !(journal.operation_type === "TRANSACTION" && journal.operations_id !== undefined && createdHere.has(journal.operations_id)));
        const amounts = row === undefined ? [transfer.booked_amount] : wiseRowAmounts(row);
        const skip = (journal: Journal): boolean => journal.id !== undefined && (claimed.has(journal.id) ||
          (acknowledged.has(journal.id) && exactStateMatches(journal, snapshotJournals.get(journal.id))) ||
          (row !== undefined && (labelledWithOtherWiseId(journal, row, wiseLabels) ||
            otherWiseRegistration(journal, row, transfer.wise_dimension_id, freshTransactions, freshJournals))));
        return [...new Set([...wiseTransferPostedNearby(findDuplicatePostingsInJournals, journals, {
          accountId: accountDimensionsSnapshot.find(dimension =>
            dimension.id === transfer.wise_dimension_id && dimension.is_deleted !== true)?.accounts_id,
          dimensionId: transfer.wise_dimension_id,
          amounts,
          date: transfer.date,
          direction: transfer.source_direction,
        }, skip), ...wiseTransferFeeDiffering(journals, freshTransactions, {
          dimensionId: transfer.wise_dimension_id,
          targetDimensionId: transfer.counterpart_dimension_id,
          amounts,
          date: transfer.date,
          direction: transfer.source_direction,
        }, skip)])];
      };
      // Reads the journals and runs the guard for one leg; a failed read skips
      // the row. Before the main create of a row the plan confirms against
      // another bank, the counterpart is re-resolved too (on the same fresh
      // read), so a changed counterpart writes nothing for the row.
      const readWiseLeg = async (command: MainCreateCommand | FeeCreateCommand, legKind: "main" | "fee"): Promise<Transaction[]> => {
        const interAccount = legKind === "main"
          ? commands.find((candidate): candidate is InterAccountCommand =>
            candidate.action === "inter_account" && candidate.row_index === command.row_index)
          : undefined;
        if (holdCheckByRow.get(command.row_index)?.legs[legKind] === undefined && interAccount === undefined) {
          const transactions = await recheck.readTransactions();
          if (!transactions.some(reviewedCsvMatch)) {
            recheckDrafts(command, transactions, []);
            return transactions;
          }
          // A reviewed draft also requires a journal read. Do not retain
          // these transaction rows through that await.
        }
        let freshJournals: Journal[];
        try {
          freshJournals = await recheck.readJournals();
        } catch (error) {
          blockedRows.add(command.row_index);
          if (error instanceof WiseLedgerReadsDisagreeError) throw error;
          throw new Error(`Wise-side journal re-check failed before the ${legKind} leg was written: ${error instanceof Error ? error.message : String(error)}`);
        }
        // A competing import can create a second PROJECT during the journal
        // read. Read transactions last, including drafts with no journal yet.
        const freshTransactions = await recheck.readTransactions();
        recheckDrafts(command, freshTransactions, freshJournals);
        const block = wiseSideBlock(command, legKind, freshJournals, freshTransactions);
        if (block !== undefined) {
          blockedRows.add(command.row_index);
          throw new Error(`Stale Wise-side precondition: ${block}`);
        }
        // G1 before either leg of an own transfer is written (main, then fee).
        const transfer = commands.find((candidate): candidate is InterAccountCommand =>
          candidate.action === "inter_account" && candidate.row_index === command.row_index);
        const nearby = transfer === undefined ? [] : transferPostedNearby(transfer, freshJournals, freshTransactions);
        if (nearby.length > 0) {
          blockedRows.add(command.row_index);
          throw new Error(`Stale Wise-side precondition: journal ${nearby.join(", ")} on the Wise account may already book this transfer (appeared or changed since the reviewed plan)`);
        }
        const row = rowsByIndex.get(command.row_index);
        const drift = interAccount === undefined || row === undefined
          ? undefined
          : counterpartDrift(row, interAccount, freshTransactions, freshJournals);
        if (drift !== undefined) {
          blockedRows.add(command.row_index);
          throw new Error(drift);
        }
        return freshTransactions;
      };
      // A client taken from confirmed history must still be the one that
      // history and the live client list give, on the same fresh read as the
      // create: a payment confirmed or a client deactivated after the execute
      // projection stops the row before anything is written.
      const guardHistoryClient = (command: MainCreateCommand, freshTransactions: Transaction[], currentClients: readonly Client[]): void => {
        const row = rowsByIndex.get(command.row_index);
        if (row === undefined || clientResolutions.get(row)?.match_type !== "confirmed_history") return;
        const approved = command.create_payload.clients_id;
        const resolved = resolveWiseCardClientFromHistory(row, freshTransactions.filter(isNonVoidTransaction), accounts_dimensions_id);
        let live = false;
        if (resolved !== undefined && resolved === approved) {
          const client = currentClients.find(candidate => candidate.id === resolved);
          live = client !== undefined && isLiveClient(client) &&
            (!activity || (client.name === clientResolutions.get(row)?.matched_client_name &&
              (client.code ?? null) === clientResolutions.get(row)?.matched_client_code));
        }
        if (resolved !== approved || !live) {
          blockedRows.add(command.row_index);
          throw new Error(`Stale client precondition: the client from earlier payments to this merchant is no longer ${String(approved)} or is no longer active`);
        }
      };
      const recheckDrafts = (command: WiseImportCommand, freshTransactions: Transaction[], journals: Journal[]) => {
        if (activity) return;
        const conflicts = reviewedDraftConflicts(recheckRows, freshTransactions.filter(isNonVoidTransaction), wiseBank, journals);
        // Retain every observed conflict for this run, including aliases.
        // A different ID must not strand the fee or transfer of a good row.
        for (const [key, conflict] of conflicts) liveConflicts.set(key, conflict);
        const row = rowsByIndex.get(command.row_index);
        if (!row) throw new Error("Missing reviewed Wise source row");
        const key = wiseActivityConflictKey(row.id);
        const conflict = key && liveConflicts.get(key);
        if (conflict) {
          blockedRows.add(command.row_index);
          throw conflict;
        }
      };
      // Recheck the leg on fresh ledger data before each create.
      const createLeg = async (command: MainCreateCommand | FeeCreateCommand, legKind: "main" | "fee"): Promise<number> => {
        const row = rowsByIndex.get(command.row_index)!;
        const history = command.action === "main_create" && clientResolutions.get(row)?.match_type === "confirmed_history";
        let freshClients: Client[] = [];
        if (activity) {
          if (!exactStateMatches(await api.readonly.getAccountDimensions({ fresh: true }), accountDimensionsSnapshot) ||
              !exactStateMatches(await api.readonly.getBankAccounts({ fresh: true }), bankAccountsSnapshot) ||
              !exactStateMatches(await api.readonly.getInvoiceInfo({ fresh: true }), invoiceInfoSnapshot)) {
            throw new Error("The Wise ledger or account changed before draft creation. Review the remaining payments again.");
          }
        }
        if (activity || history) {
          api.clients.invalidateListCache();
          freshClients = await api.clients.listAll();
        }
        if (activity) {
          const name = row.direction === "IN" ? row.sourceName : row.targetName;
          const live = await lookupPaymentClient(api, name, freshClients);
          if (!exactStateMatches(live, clientResolutionsByName.get(name.trim().replace(/\s+/g, " ").toLowerCase()))) {
            throw new Error("The selected Wise counterparty changed or became ambiguous before creation. Review the payment again.");
          }
          // Both cards and transfers must still have the full journal snapshot
          // that passed activityJournalConflict, regardless of CSV exemptions.
          if (!exactStateMatches(await recheck.readJournals(), journalSnapshot)) {
            throw new Error("The Wise journals changed before draft creation. Review the remaining payments again.");
          }
        }
        // All asynchronous client and account lookups must precede the
        // transaction read. A concurrent importer may create an unposted row.
        const freshTransactions = await readWiseLeg(command, legKind);
        if (activity) {
          const ownDrafts = new Set(runtimeIds.values());
          const prior = freshTransactions.filter(tx => isNonVoidTransaction(tx) && (tx.id === undefined || !ownDrafts.has(tx.id)));
          if (!exactStateMatches(prior, existingTx)) {
            throw new Error("The Wise ledger or account changed before draft creation. Review the remaining payments again.");
          }
        }
        if (history) guardHistoryClient(command, freshTransactions, freshClients);
        guardTransactionIdentity(command, freshTransactions);
        if (!(command.create_payload.amount > 0)) {
          throw new Error(`Wise ${command.wise_id}: refusing to create a bank transaction with amount ${command.create_payload.amount}.`);
        }
        const result = await createBankTransaction(api, command.create_payload, command.source_direction === "IN" ? "incoming" : "outgoing");
        const apiId = result?.created_object_id;
        if (!isPositiveSafeInteger(apiId)) {
          throw new MutationIndeterminateError({
            operation: "create", entity: "transactions", businessKey: command.row_key,
            affectedCaches: ["transactions"], cause: new Error("Wise creation returned no usable object ID"),
            nextAction: "Verify the bank transaction before retrying the import.",
          });
        }
        runtimeIds.set(command.row_key, apiId);
        createdLegs.set(apiId, command);
        return apiId;
      };
      const createdEntryFor = (command: MainCreateCommand | FeeCreateCommand, apiId: number, status: string): WiseCreatedEntry => ({
        wise_id: command.wise_id,
        date: command.date,
        type: command.transaction_type,
        source_direction: command.source_direction,
        amount: command.booked_amount,
        description: command.create_payload.description ?? "",
        status,
        api_id: apiId,
        ...(command.fx !== undefined
          ? { currency_rate: command.fx.rate, currency_rate_date: command.fx.rate_date, eur_amount: command.fx.eur_amount }
          : {}),
      });
      for (const [commandIndex, command] of commands.entries()) {
      // The fee of a row created in this run belongs to that row. Transfer confirmations come after all rows, each an item of its own.
      if (!(command.action === "fee_create_and_confirm" && command.depends_on) && stopBeforeNextItem(commands.length - commandIndex, "Wise import steps")) {
        for (const remaining of commands.slice(commandIndex)) {
          skipped.push({ wise_id: remaining.wise_id, reason: "Not attempted: the call was stopped", kind: "error" });
        }
        break;
      }
      if (command.depends_on && !successfulCommands.has(command.depends_on)) {
        skipped.push({
          wise_id: command.wise_id,
          reason: "Skipped because main transaction was not created",
          kind: "dependency",
        });
        continue;
      }
      if (blockedRows.has(command.row_index)) {
        skipped.push({
          wise_id: command.wise_id,
          reason: "Skipped because an earlier Wise-side check of this transfer failed",
          kind: "error",
        });
        // The main row may already exist: report it as left in PROJECT.
        const orphanId = command.action === "inter_account" && command.depends_on
          ? runtimeIds.get(command.depends_on)
          : undefined;
        if (command.action === "inter_account" && orphanId !== undefined) {
          interAccountResults.push({
            api_id: orphanId,
            wise_id: command.wise_id,
            amount: command.booked_amount,
            status: "not_confirmed: an earlier Wise-side check of this transfer failed",
            ownership_basis: command.ownership_basis,
            orphan_project_transaction_id: orphanId,
            orphan_action_hint: interAccountOrphanHint(orphanId, true, false),
          });
        }
        continue;
      }
      try {
        if (command.action === "main_create") {
          const apiId = await createLeg(command, "main");
          successfulCommands.add(command.row_key);
          logAudit({
            tool: "import_wise_transactions", action: "IMPORTED", entity_type: "transaction",
            entity_id: apiId,
            summary: `Imported Wise transaction ${command.booked_amount} ${command.booked_currency} on ${command.date}`,
            details: {
              date: command.date,
              amount: command.booked_amount,
              type: command.source_direction === "IN" ? "D" : "C",
              source_direction: command.source_direction,
              wise_id: command.wise_id,
              ...(activity ? { source_kind: sourceIdentity.source_kind, source_digest: sourceIdentity.digest_sha256 } : {}),
              ...(command.fx !== undefined ? { currency_rate: command.fx.rate, eur_amount: command.fx.eur_amount } : {}),
              approved_command_digest: approvedCommandDigest,
              command_version: WISE_COMMAND_VERSION,
            },
          });
          const sourceRow = rowsByIndex.get(command.row_index);
          const clientsId = command.create_payload.clients_id;
          created.push({
            ...createdEntryFor(command, apiId, "created"),
            source_row: sourceRow,
            ...(clientsId !== undefined && clientsId !== null
              ? { clients_id: clientsId }
              : sourceRow !== undefined && clientResolutions.get(sourceRow)?.ambiguous === true ? { client_ambiguous: true as const } : {}),
          });
          continue;
        }

        if (command.action === "fee_create_and_confirm") {
          const apiId = await createLeg(command, "fee");
          logAudit({
            tool: "import_wise_transactions", action: "IMPORTED", entity_type: "transaction",
            entity_id: apiId,
            summary: `Imported Wise fee ${command.booked_amount} ${command.booked_currency} on ${command.date}`,
            details: {
              date: command.date,
              amount: command.booked_amount,
              wise_id: command.wise_id,
              approved_command_digest: approvedCommandDigest,
              command_version: WISE_COMMAND_VERSION,
            },
          });
          try {
            // A non-EUR fee is confirmed with the server's own EUR base
            // amount (distribution amounts are base EUR), read back after the
            // create; it must equal the plan's round(fee / rate, 2) to the
            // cent, else the row stays in PROJECT for the owner.
            // Pin the under-lock comparison to a detail read. A list can
            // omit server fields. Still check the list for edits and other
            // drafts after this GET, as the last read before confirmation.
            // Journals too: the confirm guards may read their cached list.
            api.transactions.invalidateListCache();
            api.journals.invalidateListCache();
            const stored = await api.transactions.get(apiId);
            let distribution = command.confirmation_distribution;
            if (command.fx !== undefined) {
              const baseAmount = stored?.id === apiId ? stored.base_amount : undefined;
              if (typeof baseAmount !== "number" || !Number.isFinite(baseAmount) ||
                Math.round(baseAmount * 100) !== Math.round(command.fx.eur_amount * 100)) {
                throw new Error(
                  `Fee transaction ${apiId} was created but left in PROJECT status: its stored EUR base amount ` +
                  `(${typeof baseAmount === "number" ? baseAmount.toFixed(2) : "missing"}) is not the reviewed ` +
                  `${command.fx.eur_amount.toFixed(2)} EUR (${command.booked_amount} ${command.booked_currency} at ECB rate ${command.fx.rate}). ` +
                  `Rerunning the import will skip it via wise_id dedup. Check its rate in e-arveldaja, then confirm it against the fee account ` +
                  `with confirm_transaction(${apiId})${textForProfile(" on the standard or full profile")} using its base amount, or after the owner approves delete_transaction(${apiId}) and rerun the import preview.`,
                );
              }
              distribution = (distribution ?? []).map(entry => ({ ...entry, amount: roundMoney(baseAmount) }));
            }
            const freshTransactions = await readWiseLeg(command, "fee");
            const createdTransaction = freshTransactions.find(transaction => transaction.id === apiId);
            if (!createdTransactionMatchesApprovedPayload(stored, apiId, command.create_payload, command.fx) ||
                !createdTransactionMatchesApprovedPayload(createdTransaction, apiId, command.create_payload, command.fx)) {
              throw new Error(`Stale created transaction precondition: fee transaction ${apiId} is missing or changed before confirmation`);
            }
            guardTransactionIdentity(command, freshTransactions, apiId);
            await api.transactions.confirm(apiId, distribution, {
              expectedTransaction: snapshotBankTransaction(stored), expectedLinkedInvoices: {},
            });
            successfulCommands.add(command.row_key);
            logAudit({
              tool: "import_wise_transactions", action: "CONFIRMED", entity_type: "transaction",
              entity_id: apiId,
              summary: `Auto-confirmed Wise fee transaction ${apiId}: ${command.booked_amount} ${command.booked_currency} on ${command.date}`,
              details: {
                amount: command.booked_amount,
                currency: command.booked_currency,
                ...(command.fx !== undefined ? { currency_rate: command.fx.rate, eur_amount: command.fx.eur_amount } : {}),
                date: command.date,
                wise_id: command.wise_id,
                approved_command_digest: approvedCommandDigest,
                command_version: WISE_COMMAND_VERSION,
              },
            });
            created.push({
              ...createdEntryFor(command, apiId, "created_and_confirmed"),
              // Fee rows carry no source_row, so this is the only way the
              // presenter can tell what currency the row was booked in.
              booked_currency: command.booked_currency,
            });
          } catch (error) {
            if (isMutationIndeterminate(error)) throw error;
            const errorMessage = error instanceof Error ? error.message : String(error);
            skipped.push({
              wise_id: command.wise_id,
              reason: `Fee confirmation failed: ${errorMessage}`,
              failed_step: "confirm", draft_id: apiId,
              ...(error instanceof ReviewedDraftConflict ? { reviewed_draft_conflict_id: error.wiseId } : {}),
              kind: "error",
              ...(accountBindingRefusal(error) ? { review_reason: accountBindingRefusal(error) } : {}),
            });
            created.push({
              ...createdEntryFor(command, apiId, `created (confirm failed: ${wrapUntrustedOcr(errorMessage)})`),
              booked_currency: command.booked_currency,
            });
          }
          continue;
        }

        if (command.action === "inter_account") {
          const apiId = command.depends_on ? runtimeIds.get(command.depends_on) : undefined;
          if (apiId === undefined) throw new Error("Inter-account command dependency returned no transaction ID");
          let clientUpdated = false;
          const guardInterAccount = async () => {
            const freshJournals = await recheck.readJournals();
            api.transactions.invalidateListCache();
            const detail = await api.transactions.get(apiId);
            const freshTransactions = await recheck.readTransactions();
            recheckDrafts(command, freshTransactions, freshJournals);
            const currentTransaction = freshTransactions.find(transaction => transaction.id === apiId);
            const parentCreateCommand = commands.find((candidate): candidate is MainCreateCommand =>
              candidate.action === "main_create" && candidate.row_key === command.depends_on
            );
            const payload = parentCreateCommand?.create_payload;
            const approved = payload && clientUpdated ? { ...payload, ...command.client_update } : payload;
            if (!parentCreateCommand || !approved || !createdTransactionMatchesApprovedPayload(detail, apiId, approved) ||
                !createdTransactionMatchesApprovedPayload(currentTransaction, apiId, approved)) {
              throw new Error(`Stale created transaction precondition: inter-account transaction ${apiId} is missing or changed before confirmation`);
            }
            // Same Lane B resolution as the plan (±1 day + transfer-leg window, labelled journals
            // identity-only), minus the registration journals this run's own
            // confirmations created (operations_id = a transaction created here).
            const createdHere = new Set(runtimeIds.values());
            const priorJournals = freshJournals.filter(journal =>
              !(journal.operation_type === "TRANSACTION" && journal.operations_id !== undefined && createdHere.has(journal.operations_id))
            );
            // Journals the owner acknowledged as not this transfer
            // (acknowledged_journal_holds) are exempt only while unchanged
            // since the reviewed snapshot; the exact-label check below never is.
            const acknowledgedIds = new Set(holdCheckByRow.get(command.row_index)?.acknowledged_ids ?? []);
            const sourceRow = rowsByIndex.get(command.row_index);
            // As in the plan: another stored Wise row's registration journal is never this row's.
            const pairJournals = priorJournals.filter(journal => !(journal.id !== undefined && acknowledgedIds.has(journal.id) &&
              exactStateMatches(journal, snapshotJournals.get(journal.id))) &&
              !(sourceRow !== undefined && otherWiseRegistration(journal, sourceRow, command.wise_dimension_id, freshTransactions, freshJournals)));
            const freshGuard = BookingGuard.fromSnapshot(
              api,
              pairJournals,
              new Set([command.wise_dimension_id, command.counterpart_dimension_id]),
            );
            const journalQuery = {
              sourceDim: command.wise_dimension_id,
              targetDim: command.counterpart_dimension_id,
              amount: command.booked_amount,
              date: command.date,
              maxGapDays: WISE_LANE_B_GAP_DAYS,
              transferLegWindow: true,
              reference: command.wise_id,
            };
            // The booked amount and, with a same-currency fee, the net of it.
            const journalQueries = (sourceRow === undefined ? [command.booked_amount] : wiseRowAmounts(sourceRow))
              .map(amount => ({ ...journalQuery, amount }));
            if (journalQueries.some(query =>
              freshGuard.resolveInterAccount(query, { consume: false }).status !== "none" ||
              freshGuard.hasOtherLabelledInterAccount(query)
            )) {
              throw new Error("Stale inter-account precondition: a matching journal appeared before confirmation");
            }
            // As in the plan: a journal labelled with this Wise ID is this
            // transfer's identity whatever amount it books.
            if (priorJournals.some(journal => !journal.is_deleted && journalLabelledWithWiseId(journal, command.wise_id))) {
              throw new Error("Stale inter-account precondition: a journal labelled with this Wise transfer appeared before confirmation");
            }
            // The full Wise-side guard on the main leg, beyond the pair.
            const wiseSide = wiseSideBlock(command, "main", freshJournals, freshTransactions);
            if (wiseSide !== undefined) throw new Error(`Stale Wise-side precondition: ${wiseSide}`);
            // As in the plan (G1), again right before the confirm.
            const postedNearby = transferPostedNearby(command, freshJournals, freshTransactions);
            if (postedNearby.length > 0) {
              throw new Error(`Stale inter-account precondition: journal ${postedNearby.join(", ")} on the Wise account may already book this transfer`);
            }
            // Checked again at the confirm (first before the main create).
            const drift = sourceRow === undefined ? undefined : counterpartDrift(sourceRow, command, freshTransactions, freshJournals);
            if (drift !== undefined) throw new Error(drift);
            guardTransactionIdentity(parentCreateCommand, freshTransactions, apiId);
            return snapshotBankTransaction(detail);
          };
          try {
            // The other bank's row confirmed at the same time waits for this check and confirm, or this one sees its journal.
            await api.transactions.withConfirmLock("own_transfer", async () => {
              let expectedTransaction = await guardInterAccount();
              if (command.client_update) {
                await api.transactions.update(apiId, command.client_update);
                clientUpdated = true;
                expectedTransaction = await guardInterAccount();
              }
              if (!command.confirmation_distribution) throw new Error("Inter-account confirmation distribution is missing");
              await api.transactions.confirm(apiId, command.confirmation_distribution, {
                expectedTransaction, expectedLinkedInvoices: {},
              });
            });
            successfulCommands.add(command.row_key);
            const createdEntry = created.find(entry => entry.api_id === apiId);
            if (createdEntry) createdEntry.status = "created_and_confirmed_inter_account";
            logAudit({
              tool: "import_wise_transactions", action: "CONFIRMED", entity_type: "transaction",
              entity_id: apiId,
              summary: `Confirmed Wise inter-account transfer ${command.booked_amount} ${command.booked_currency}`,
              details: {
                amount: command.booked_amount,
                wise_id: command.wise_id,
                target_dimension_id: command.posting_dimension_id,
                ownership_basis: command.ownership_basis,
                approved_command_digest: approvedCommandDigest,
                command_version: WISE_COMMAND_VERSION,
              },
            });
            interAccountResults.push({
              api_id: apiId,
              wise_id: command.wise_id,
              amount: command.booked_amount,
              status: "confirmed_inter_account",
              ownership_basis: command.ownership_basis,
            });
          } catch (error) {
            if (isMutationIndeterminate(error)) throw error;
            const errorMessage = error instanceof Error ? error.message : String(error);
            skipped.push({
              wise_id: command.wise_id,
              reason: `Inter-account confirmation failed: ${errorMessage}`,
              failed_step: "confirm", draft_id: apiId,
              ...(error instanceof ReviewedDraftConflict ? { reviewed_draft_conflict_id: error.wiseId } : {}),
              kind: "error",
              ...(accountBindingRefusal(error) ? { review_reason: accountBindingRefusal(error) } : {}),
            });
            interAccountResults.push({
              api_id: apiId,
              wise_id: command.wise_id,
              amount: command.booked_amount,
              status: `confirm_failed: ${wrapUntrustedOcr(errorMessage)}`,
              ownership_basis: command.ownership_basis,
              orphan_project_transaction_id: apiId,
              orphan_action_hint: interAccountOrphanHint(apiId, errorMessage.startsWith("Stale "), clientUpdated),
            });
          }
          continue;
        }

      } catch (err) {
        // The company-switch stop ends the whole import (nothing was sent).
        if (err instanceof CompanySwitchConfirmationRequiredError) throw err;
        if (err instanceof ReviewedDraftConflict) {
          skipped.push({ wise_id: command.wise_id, kind: "error", reason: err.message, reviewed_draft_conflict_id: err.wiseId });
          blockedRows.add(command.row_index);
          continue;
        }
        if (isMutationIndeterminate(err)) {
          // The write may or may not have committed. Reporting it as a plain
          // skip/failure would invite a re-run that double-books, and carrying
          // on would build later commands on an unknown state — so stop here,
          // like the CAMT importer, and name every command left unattempted.
          const transactionId = command.action === "inter_account"
            ? command.depends_on && runtimeIds.get(command.depends_on)
            : runtimeIds.get(command.row_key);
          if (transactionId && command.action === "fee_create_and_confirm") {
            created.push({ ...createdEntryFor(command, transactionId, "confirmation_unknown"),
              booked_currency: command.booked_currency });
          } else if (transactionId && command.action === "inter_account") {
            const status = err.operation === "update" ? "client_update_unknown" : "confirmation_unknown";
            const entry = created.find(row => row.api_id === transactionId);
            if (entry) entry.status = status;
            interAccountResults.push({ api_id: transactionId, wise_id: command.wise_id,
              amount: command.booked_amount, status, ownership_basis: command.ownership_basis });
          }
          // Astra high B3: later previews and executes in this process hold
          // this Wise ID until a fresh read shows the write's outcome.
          const createCommand = command.action === "inter_account"
            ? commands.find((candidate): candidate is MainCreateCommand => candidate.action === "main_create" && candidate.row_key === command.depends_on)
            : command;
          const identity = wiseTag(createCommand?.create_payload.description);
          if (identity !== undefined) {
            recordPendingCamtWrite({
              key: wisePendingWriteKey(api),
              dimension: command.wise_dimension_id,
              date: command.date,
              amount: command.booked_amount,
              description: createCommand?.create_payload.description ?? undefined,
              identity,
              ...(transactionId ? { transactionId } : {}),
            });
          }
          logAudit({ tool: "import_wise_transactions", action: "MUTATION_INDETERMINATE", entity_type: "transaction",
            ...(transactionId ? { entity_id: transactionId } : {}),
            summary: "Wise import stopped after an uncertain bank write.",
            details: { operation: err.operation, wise_id: command.wise_id, automatic_retry_forbidden: true } });
          skipped.push({
            wise_id: command.wise_id,
            outcome_unknown: true,
            ...(transactionId ? { transaction_id: transactionId } : {}),
            reason: `Outcome unknown (${command.action}): the API call for Wise row ${command.wise_id} may or may not have been applied. ` +
              `Import stopped. Check ${transactionId ? "transaction " + transactionId : "bank transactions"} and journals before any new plan. Never retry automatically.`,
            kind: "error",
          });
          noteNotStarted(commands.length - commandIndex - 1, "Wise import steps");
          for (const remaining of commands.slice(commands.indexOf(command) + 1)) {
            skipped.push({
              wise_id: remaining.wise_id,
              reason: "Not attempted: import stopped after an indeterminate mutation",
              kind: "error",
            });
          }
          stoppedIndeterminate = true;
          break;
        }
        skipped.push({
          wise_id: command.wise_id,
          reason: err instanceof Error ? err.message : String(err),
          failed_step: "create",
          kind: "error",
        });
      }
    }
      // Already-journalized rows: no write depends on them, so their journals
      // are re-checked once, after every write and still inside the lock. This
      // check only reports; it never throws after writes.
      if (alreadyJournalized.length > 0) {
        if (stoppedIndeterminate) {
          for (const assertion of alreadyJournalized) {
            skipped.push({
              wise_id: assertion.wise_id,
              reason: "Not attempted: import stopped after an indeterminate mutation",
              kind: "error",
            });
          }
        } else {
          let freshJournals: Journal[] | undefined;
          let readError: string | undefined;
          try {
            // One whole read per run: a mapped journal may have any date.
            api.journals.invalidateListCache();
            freshJournals = await api.journals.listAllWithPostings();
          } catch (error) {
            readError = error instanceof Error ? error.message : String(error);
          }
          for (const assertion of alreadyJournalized) {
            if (freshJournals === undefined) {
              skipped.push({
                wise_id: assertion.wise_id,
                reason: `Already-journalized re-check failed: journal ${assertion.existing_journal_id} could not be read (${readError})`,
                kind: "error",
              });
              continue;
            }
            const expectedJournal = freshJournals.find(journal => journal.id === assertion.existing_journal_id);
            if (!expectedJournal || !exactStateMatches(expectedJournal, assertion.current_journal_state)) {
              const reason = `Stale already-journalized precondition: expected journal ${assertion.existing_journal_id} changed before acceptance`;
              skipped.push({ wise_id: assertion.wise_id, reason, kind: "error" });
              interAccountResults.push({
                wise_id: assertion.wise_id,
                amount: assertion.booked_amount,
                status: `precondition_failed: ${reason}`,
                ...(assertion.ownership_basis !== undefined ? { ownership_basis: assertion.ownership_basis } : {}),
              });
              continue;
            }
            interAccountResults.push({
              wise_id: assertion.wise_id,
              amount: assertion.booked_amount,
              status: "already_journalized",
              ...(assertion.ownership_basis !== undefined ? { ownership_basis: assertion.ownership_basis } : {}),
              journal_id: assertion.existing_journal_id,
            });
          }
        }
      }
    } finally {
      await releaseExecutionLock();
    }
  }

  const mode = executeRequested ? "EXECUTED" : "DRY_RUN";
  const data: WiseImportRenderData = {
    mode,
    executeRequested,
    source,
    sourceIdentity,
    accountsDimensionsId: accounts_dimensions_id,
    totalCsvRows: rows.length,
    eligibleCount: eligible.length + preSkippedEligible,
    skippedJarCount,
    skippedJarRows,
    created,
    skipped,
    commands,
    alreadyJournalized,
    approvedCommandDigest,
    planHandle,
    autoDetectedInterAccountDimId,
    hasHintedRows: hintedRows.length > 0,
    interAccountResults,
    ownershipReviews,
    invoiceFixCandidates,
    ...(projected.foreignInvoiceNotes.length > 0 ? { foreignInvoiceNotes: projected.foreignInvoiceNotes.map(note => presentWiseForeignInvoiceNote(note, !!activity)) } : {}),
    ...(projected.acknowledgedHolds.length > 0 ? { acknowledgedHolds: projected.acknowledgedHolds } : {}),
    ...(projected.transfersTreatedAsPayments.length > 0 ? { transfersTreatedAsPayments: projected.transfersTreatedAsPayments } : {}),
    ...(counterpartHoldReviews.length > 0
      ? (() => {
          const labels = new Map(buildBankDimensionCandidates(bankAccountsSnapshot, accountDimensionsSnapshot)
            .map(candidate => [candidate.accounts_dimensions_id, candidate.label]));
          return {
            transferCounterpart: {
              unresolved_row_count: counterpartHoldReviews.filter(review => review.code === "wise_transfer_dimensions_unverified").length,
              conflict_row_count: counterpartHoldReviews.filter(review => review.code === "wise_transfer_counterpart_conflict").length,
              candidates: sortedUniqueIds(otherDimensions).map(id => ({
                accounts_dimensions_id: id,
                label: labels.get(id) ?? `Dimension ${id}`,
              })),
            },
          };
        })()
      : {}),
    args: {
      feeAccountDimensionsId: fee_account_dimensions_id,
      feeAccountRelationId: fee_account_relation_id,
      interAccountDimensionId: inter_account_dimension_id,
      confirmOwnTransferIds: confirm_own_transfer_ids,
      ...(not_own_transfer_ids !== undefined ? { notOwnTransferIds: not_own_transfer_ids } : {}),
      journalizedTransferIds: journalized_transfer_ids,
      acknowledgedJournalHolds: acknowledged_journal_holds,
      counterpartOverrides: counterpart_overrides,
      dateFrom: date_from,
      dateTo: date_to,
      skipJarTransfers: skip_jar_transfers,
    },
  };
  return { ok: true, data };
}

/** The pending-write store's key of a Wise import (Astra high B3): the API server and connection. */
function wisePendingWriteKey(api: ApiContext): string {
  return `wise\0${String(api.journals.apiBaseUrl ?? "")}\0${String(api.journals.connectionFingerprint ?? "")}`;
}

export async function prepareWiseImport(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: WisePrepareRunInput,
): Promise<WiseRunResult> {
  return runWiseImport(api, runtimeSafetyContext, input, false, undefined, input.mintPlanHandle !== false);
}

export async function executeWiseImport(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: WiseRunInput,
  planHandle: string | undefined,
): Promise<WiseRunResult> {
  // Layered execute gate: BOTH a live server plan handle AND the M04 digest are
  // required. A digest without a handle cannot execute — checked before any file
  // read, ledger read, cache flush, or mutation. The handle is CONSUMED on every
  // execute attempt (burn-before-validate): a replayed or drifted execute burns
  // it, forcing a fresh reviewed dry run.
  if (typeof planHandle !== "string" || planHandle.length === 0) {
    return { ok: false, failure: { kind: "plan_handle_required" } };
  }
  // The company lookup and the lock come before the plan is consumed: when
  // either fails, nothing was written and the reviewed plan is still usable.
  let lockScope: string;
  try {
    lockScope = await companyLedgerLockScope(api);
  } catch (error) {
    return { ok: false, failure: { kind: "plan_store_error", code: "company_identity_unavailable", message: (error as Error).message } };
  }
  // Per company (not per credential or Wise dimension), across processes: the
  // in-process queue plus a file lock, like the CAMT row lock.
  let releaseExecutionLock: () => Promise<void>;
  try {
    releaseExecutionLock = await acquireWiseExecutionLock(`${lockScope}\0wise`);
  } catch (error) {
    if (error instanceof LockBusyError) {
      return { ok: false, failure: { kind: "plan_store_error", code: "execution_lock_busy",
        message: "Another Wise import of this company is still running. Nothing was written and the plan was not used." } };
    }
    throw error;
  }
  try {
    let storedWisePlan: StoredExecutionPlan;
    try {
      storedWisePlan = runtimeSafetyContext.planStore.consume(planHandle, WISE_PLAN_DOMAIN);
    } catch (error) {
      if (error instanceof PlanStoreError) return { ok: false, failure: { kind: "plan_store_error", code: error.code, message: error.message } };
      throw error;
    }
    return await runWiseImport(api, runtimeSafetyContext, input, true, storedWisePlan, true, true);
  } finally {
    await releaseExecutionLock();
  }
}
