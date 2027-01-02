import { MAX_INTER_ACCOUNT_DATE_GAP_DAYS, RECONCILE_DEFAULT_MAX_DATE_GAP_DAYS, RECONCILE_WIDE_LEG_EXACT_DATE_GAP_DAYS } from "../../ledger-evidence/windows.js";
import { recheckRunJournals, type RunJournalReads } from "../../receipts/journal-recheck.js";
import type { ApiContext } from "../../tools/crud/shared.js";
import { isLiveClient } from "../../api/clients.api.js";
import { snapshotBankTransaction, compareBankTransactionMaterial, changedLinkedInvoiceFields, DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION, DIRECTION_TYPE_CONFLICT_REASON, invoiceDirectionConflictText, saleCreditNoteNextAction, PARTLY_SETTLED_NEXT_ACTION, TransactionMaterialDriftError } from "../transaction-material-snapshot.js";
import { findRegistrationJournal } from "../receipt-ledger-check.js";
import { confirmedDistributionEvidence } from "./confirmed-transfer-proof.js";
import { positiveEurAmount } from "../eur-amount-proof.js";
import { CONFIRM_ONE_LEG_INLINE, ONE_TRANSFER_ONE_LEG } from "./hold-registry.js";
import type { Journal, Transaction, SaleInvoice, PurchaseInvoice } from "../../types/api.js";
import { isProjectTransaction } from "../../transaction-status.js";
import { roundMoney } from "../../money.js";
import { normalizeCompanyName, sameCompanyIdentity } from "../../company-name.js";
import { bankPostingSideForInvoiceMatch, bankTransactionDirection, signedBankTransactionDirection, storedTypeContradictsMarker } from "../../bank-transaction-direction.js";
import { decodeInvoiceStatusCritical } from "../../api/critical-codecs.js";
import { logAudit } from "../../audit-log.js";
import { reportProgress } from "../../progress.js";
import { MutationIndeterminateError } from "../../mutation-outcome.js";
import { HttpError } from "../../http-client.js";
import { accountBindingRefusal } from "../account-binding-refusal.js";
import {
  LinkedInvoiceClientMismatchError,
  LinkedInvoiceClientsAmbiguousError,
} from "../../api/transactions.api.js";
import { PlanStoreError, type PlanRecord } from "../../plan-store.js";
import { isRecord } from "../../record-utils.js";
import { BookingGuard } from "../../booking-guard.js";
import type { RuntimeSafetyContext } from "../../runtime-safety-context.js";
import { buildBankAccountLookups, normalizeReference } from "../../tools/inter-account-utils.js";
import { toUtcDay } from "../../date-utils.js";
import {
  DUPLICATE_SCAN_WINDOW_DAYS,
  annotateDistinctSourceReferences,
  differentSourceReference,
  findDuplicateBankPostings,
  resolveBankDimensionsSafe,
  transactionSourceReferenceIdentity,
  type DuplicatePostingCandidate,
  type DuplicatePostingScanResult,
  type DuplicatePostingSuspect,
} from "../../bank-posting-duplicate-guard.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../../plan-canonicalization.js";
import {
  BANK_RECONCILIATION_PLAN_DOMAIN,
  buildReconciliationExecutionPlanInput,
  executeReconciliationCommands,
  reconClientUpdateCommandId,
  reconInvoiceConfirmCommandId,
  reconTransferConfirmCommandId,
  reconDeleteDuplicateCommandId,
  reconDeleteProposedMirrorCommandId,
  RECON_CONFIRM_INVOICE_CATEGORY,
  RECON_CONFIRM_TRANSFER_CATEGORY,
  RECON_DELETE_DUPLICATE_CATEGORY,
  RECON_DELETE_PROPOSED_MIRROR_CATEGORY,
  RECON_UPDATE_CLIENT_CATEGORY,
  reconItemOutcome,
  RECON_EXECUTION_INCOMPLETE,
  type ReconciliationExecutionCommand,
  type ReconItemOutcome,
  type ReconItemStatus,
} from "../../tools/bank-reconciliation-plan.js";
import { buildInvoiceIndex, getIndexedCandidates } from "./invoice-index.js";
import { journalReferenceKey } from "../../journal-reference-scan.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { countedNamedNumbers, describeInvoiceState, invoiceLabel, isSaleCreditNoteOrUnknownType, describeNamedNumbers, describeSplit, documentReferenceOnTransaction, splitPaymentOf, withLedgerNumbers, findSplitWithoutMatch, invoiceNumbersNamedInText, labelledNumberOnInvoice, longerNumberInvoices, longerNumberText, namedInvoicePoolEntries, otherNamedInvoice, paymentTextSuggestionNote, saleInvoiceNumber, unknownNamedNumber, voidedNamedInvoiceNote, type PaymentTextSplit, type SplitDistributionRow, storedTypeReversesInvoice } from "./document-reference.js";
import { legacyTruncatedCamtMarkerHint } from "../../camt/duplicate-identity.js";
import { matchScore, getInvoiceMatchEligibility, buildSuggestedDistribution, comparableTransactionAmount, sameAmountToTheCent, isAmbiguousForeignInvoiceBase, foreignSettlementOf, EXACT_FOREIGN_AMOUNT, type MatchCandidate } from "./match-score.js";
import { fxAccountProblem, fxInvoiceDateProblem, fxLineDistributionAmount, planFxSettlement, PURCHASE_PREPAYMENT_DAYS } from "./fx-settlement.js";
import { resolveFxAccount } from "../../account-resolution.js";
import { DEFAULT_FX_GAIN_ACCOUNT } from "../../accounting-defaults.js";
import { resolveOneSidedTransferAmount, transactionCurrency } from "./amount-resolution.js";
import {
  COUNTERPARTY_IBAN_NOT_REGISTERED,
  ONE_SIDED_MIN_CONFIDENCE,
  hasUnverifiableCamtMarker,
  inferOneSidedTransfer,
  isCamtCounterpartyIbanOmitted,
  journalsClaimingTransferReference,
  otherLabelledTransferJournals,
  resolveTransfer,
  resolveWithReferences,
  transferReferenceClaim,
  transferReferenceOf,
  transferReferencesOf,
  unverifiedMarkerTransferClaim,
  getTransferPairCompatibility,
  evaluateTransferPair,
  camtInstructionIdOf,
  isLhvMcpStatementRow,
  wiseReferenceInstructionIdOf,
  getReciprocalTargetEvidence,
  hasTransferPairOriginEvidence,
  mirrorIbanConflict,
  sourceIbanConflicts,
  feeDifferingJournalReason,
  exchangeDifferingJournalReason,
  exchangeDifferingTransferJournals,
  feeDifferingTransferJournals,
  journalNamesAnotherRowOf,
  journalRegistersForeignRow,
  nearbyTransferJournals,
  otherPossibleBookings,
  possibleFeePair,
  hasMirrorPostingEvidence,
  journalMovesTransfer,
  businessDaysApart,
  transferPairDateAllowance,
  WIDE_PAIR_MAX_BUSINESS_DAYS,
  type InterAccountMatchLookups,
  type OneSidedInference,
  type TransferResolution,
} from "./inter-account-matcher.js";
import { bankConfirmationPartial } from "../confirmation-outcome.js";
import { stateTreasuryClientIds } from "../state-treasury.js";
import { computeExactMatchProjection, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, verifiedCamtDirection } from "./duplicate-policy.js";
import {
  checkReceiptLedger,
  invoiceLinksFromTransaction,
  type LinkedReceiptInvoice,
} from "../receipt-ledger-check.js";
import {
  exactMatchFingerprint,
  buildInterAccountPlanCommandProjections,
  interAccountFingerprint,
} from "./projection.js";
import { exactMatchReviewCommands } from "./presenter.js";
import type { PlanExecutionReport, PlanFailureDetail } from "../../plan-execution.js";
import { unwrapUntrustedOcr, wrapUntrustedOcr } from "../../mcp-json.js";
import { ecbRateHoldNote, type InvoiceRateCheckInput } from "../../fx/invoice-rate-check.js";
import type { FxOutcome } from "../../fx/ecb-rates.js";
import type {
  BlockedDuplicateSuspect,
  ExactConfirmExecution,
  ExactConfirmExecutionInput,
  ExactConfirmInput,
  ExactConfirmLedgerCheckFailure,
  ExactConfirmLedgerChecks,
  ExactConfirmPreview,
  ExactMatchProjection,
  InterAccountConfirmAction,
  InterAccountExecution,
  InterAccountExecutionInput,
  InterAccountInput,
  InterAccountMatchResult,
  InterAccountMirrorDeleteAction,
  InterAccountPreview,
  PairResult,
  AmbiguousPairResult,
  OneSidedResult,
  ReconciliationSuggestCompact,
  ReconciliationSuggestions,
  SuggestMatchRow,
  DocumentReferenceCandidateRow,
  SkippedAlreadyHandledRow,
  AmbiguousReflessRow,
  CrossCurrencyRow,
  InterAccountErrorRow,
  SuggestMatchesInput,
} from "./types.js";

/** Its own entry: the confirmation that follows may still be refused. */
function logClientUpdate(tool: string, transactionId: number, clientsId: number | null | undefined): void {
  logAudit({ tool, action: "UPDATED", entity_type: "transaction", entity_id: transactionId,
    summary: `Set the client of transaction ${transactionId} before confirming it`, details: { clients_id: clientsId } });
}

/**
 * Error code for a non-indeterminate confirm failure. The api's pre-mutation
 * refusals (payer/invoice client mismatch, ambiguous linked-invoice clients)
 * carry their own
 * category so the report says why the register was refused, not a generic
 * `confirm_failed`.
 */
/**
 * The sanitized cause of a reconciliation step that threw (owner request 2026-12-19: a live
 * `preparation_failed` lost its cause): `detail` for the MCP item (upstream message and any
 * non-HTTP error text sandbox-wrapped), `plain` (unwrapped) for the local audit log. Only the
 * HTTP status, a stable code and error top lines: URLs and query strings are cut out.
 */
function reconFailureCause(error: unknown): { detail: PlanFailureDetail; plain: Record<string, unknown> } {
  const http = error instanceof HttpError ? error : undefined;
  const category = isRecord(error) && typeof error.category === "string" && /^[a-z][a-z0-9_.-]{0,127}$/.test(error.category)
    ? error.category : undefined;
  const errorCode = http?.code ?? (http?.upstream_not_found ? "upstream_not_found" : undefined) ?? category;
  const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  const message = rawMessage?.split("\n")[0]!.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]").replace(/\?\S*/g, "").slice(0, 300) || undefined;
  const upstreamPlain = http?.upstream_detail !== undefined ? unwrapUntrustedOcr(http.upstream_detail) : undefined;
  const status = http?.status;
  return {
    detail: {
      ...(status !== undefined ? { http_status: status } : {}),
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
      ...(http?.upstream_detail !== undefined ? { upstream_detail: http.upstream_detail } : {}),
      // An HttpError's message is the server's own top line; any other error text may echo external data.
      ...(message !== undefined ? { message: http ? message : wrapUntrustedOcr(message) ?? message } : {}),
    },
    plain: {
      ...(status !== undefined ? { http_status: status } : {}),
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
      ...(upstreamPlain !== undefined ? { upstream_message: upstreamPlain } : {}),
      ...(message !== undefined ? { message } : {}),
    },
  };
}

/** One line for the audit summary: the plain cause. */
function plainCauseText(plain: Record<string, unknown>): string {
  return [plain.http_status !== undefined ? `HTTP ${String(plain.http_status)}` : undefined, plain.error_code, plain.upstream_message ?? plain.message]
    .filter(part => part !== undefined && part !== "").join(", ");
}

/**
 * Run the reviewed commands; a step that throws in its prepare is recorded in the
 * local audit log with its plain cause and keeps the sanitized cause on its item.
 */
function runReconCommands(commands: ReconciliationExecutionCommand[], tool: string): Promise<PlanExecutionReport> {
  return executeReconciliationCommands(commands.map(command => ({
    ...command,
    prepare: async () => {
      try {
        return await command.prepare();
      } catch (error) {
        const { plain } = reconFailureCause(error);
        const transactionId = /-tx-(\d+)$/.exec(command.id)?.[1];
        logAudit({
          tool, action: "PREPARE_FAILED", entity_type: "transaction",
          ...(transactionId !== undefined ? { entity_id: Number(transactionId) } : {}),
          summary: `Check before ${command.id} failed: ${plainCauseText(plain) || "unknown error"}. Nothing was written by this step.`,
          details: { command_id: command.id, category: command.category, ...plain },
        });
        throw error;
      }
    },
  })), { describeFailure: error => reconFailureCause(error).detail });
}

/** A confirm that threw: audit entry with the plain cause; the sanitized cause for the item. */
function confirmFailureDetail(error: unknown, tool: string, transactionId: number, errorCode: string): PlanFailureDetail {
  const { detail, plain } = reconFailureCause(error);
  logAudit({
    tool, action: "CONFIRM_FAILED", entity_type: "transaction", entity_id: transactionId,
    summary: `Confirm of transaction ${transactionId} failed (${errorCode}): ${plainCauseText(plain) || "unknown error"}`,
    details: { failure_code: errorCode, ...plain },
  });
  return detail;
}

function confirmRefusalErrorCode(err: unknown): string {
  if (err instanceof TransactionMaterialDriftError) return err.category;
  if (err instanceof LinkedInvoiceClientMismatchError
    || err instanceof LinkedInvoiceClientsAmbiguousError) {
    return err.category;
  }
  if (err instanceof HttpError && err.code === "transaction_client_missing") return err.code;
  return "confirm_failed";
}

export { MAX_INTER_ACCOUNT_DATE_GAP_DAYS };

// ---------------------------------------------------------------------------
// I/O ORCHESTRATION. Every api read/write, audit, plan issue/consume, duplicate
// scan, and progress report lives here; the byte-stable digests and pure
// matching helpers are imported. Rich failures (dynamic plan-store code, drift
// detail) THROW a typed carrier; the simple plan_handle_required kind returns a
// discriminated failure the operations layer reprojects to OperationOutcome.error.
// ---------------------------------------------------------------------------

export type ReconFailure =
  | { kind: "plan_handle_required"; category: string; message: string }
  | { kind: "plan_store_error"; category: string; message: string }
  | { kind: "plan_drift"; category: string; message: string };

export type ReconExecResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: ReconFailure };

/**
 * Thrown for failure kinds whose byte-exact MCP envelope carries data beyond a
 * fixed discriminant (the real plan-store error code + message, the specific
 * plan-drift detail). Mirrors WiseOperationFailedError / CamtPreflightRejectedError.
 */
export class ReconciliationOperationFailedError extends Error {
  constructor(readonly failure: ReconFailure) {
    super("Bank reconciliation operation failed");
    this.name = "ReconciliationOperationFailedError";
  }
}

function validateInterAccountDateGap(maxDateGap: number | undefined): number {
  const value = maxDateGap ?? RECONCILE_DEFAULT_MAX_DATE_GAP_DAYS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_INTER_ACCOUNT_DATE_GAP_DAYS) {
    throw new Error(`max_date_gap must be an integer between 0 and ${MAX_INTER_ACCOUNT_DATE_GAP_DAYS}.`);
  }
  return value;
}

// === Suggest =================================================================

/** The suggestion path's default minimum confidence. */
export const SUGGEST_DEFAULT_MIN_CONFIDENCE = 50;
/** A split the payment text lists and the amounts prove; ranks as a suggestion only (never confirms by itself). */
const SPLIT_SUGGESTION_CONFIDENCE = 60;

/**
 * Suggest-only bonus for an exact-amount purchase invoice whose number or notes
 * order / cart reference the bank description carries as a whole token.
 * exact_amount (40) + 30 = 70 outranks every amount/name-only candidate
 * (max 40 + 15 = 55). The cap 85 keeps it strictly below the 90 auto-confirm
 * threshold and equals the Tier A cap: this score only ranks suggestions and
 * never confers confirmation authority. The exact-confirm path scores with
 * matchScore alone; a document reference reaches its reviewed plan only
 * through the separately guarded document_reference_exact rule
 * (duplicate-policy), never through this bonus.
 */
const DOCUMENT_REFERENCE_POINTS = 30;
const DOCUMENT_REFERENCE_CONFIDENCE_CAP = 85;
/**
 * A candidate the payment text contradicts (it names another invoice of the same client and kind, and not this
 * one) is capped here: below the 70 an exact amount plus a labelled number reaches, so the named invoice ranks first.
 */
const CONTRADICTED_CONFIDENCE_CAP = 65;
/** Days from an invoice date to the payment date (positive when the invoice is earlier); undefined if unreadable. */
function signedDayGap(invoiceDate: string | undefined, paymentDate: string): number | undefined {
  const parse = (value: string | undefined) => (value && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(`${value.slice(0, 10)}T00:00:00Z`) : NaN);
  const a = parse(invoiceDate);
  const b = parse(paymentDate);
  return Number.isNaN(a) || Number.isNaN(b) ? undefined : Math.round((b - a) / 86_400_000);
}

export async function runSuggestMatches(
  api: ApiContext,
  input: SuggestMatchesInput,
): Promise<ReconciliationSuggestions> {
  const threshold = input.minConfidence ?? SUGGEST_DEFAULT_MIN_CONFIDENCE;
  const documentReferenceCandidates: DocumentReferenceCandidateRow[] = [];
  const block_on_duplicate = input.blockOnDuplicate;

  // Read uncached: the 120 s list cache does not see invoices created or paid
  // by another process (a second MCP server, the e-arveldaja UI), so two
  // surfaces over the same books could report different matches (live
  // 2026-10-30: an invoice confirmed 9 s earlier elsewhere was missing).
  api.transactions.invalidateListCache({ forPreview: true });
  api.saleInvoices.invalidateListCache();
  api.purchaseInvoices.invalidateListCache();

  // Get all unconfirmed transactions
  const allTx = await api.transactions.listAll({ reportOnly: true });
  const unconfirmed = allTx.filter(isProjectTransaction);
  const requested = input.transactionIds !== undefined ? new Set(input.transactionIds) : undefined;
  const notPendingTransactionIds = requested === undefined ? undefined
    : [...requested].filter(id => !unconfirmed.some(tx => tx.id === id)).sort((a, b) => a - b);
  const evaluated = requested === undefined ? unconfirmed : unconfirmed.filter(tx => tx.id !== undefined && requested.has(tx.id));

  // Get unpaid invoices (including partially paid)
  const allSales = await api.saleInvoices.listAll();
  const openSales = allSales.filter((inv: SaleInvoice) => {
    const critical = decodeInvoiceStatusCritical(inv);
    return critical.payment_status !== "PAID" && critical.status === "CONFIRMED";
  });

  const allPurchases = await api.purchaseInvoices.listAll();
  const openPurchases = allPurchases.filter((inv: PurchaseInvoice) => {
    const critical = decodeInvoiceStatusCritical(inv);
    return critical.payment_status !== "PAID" && critical.status === "CONFIRMED";
  });

  const saleIndex = buildInvoiceIndex(openSales);
  const purchaseIndex = buildInvoiceIndex(openPurchases);
  // Every invoice a payment text may name ("Arve nr 128"); paid ones too, as in the exact-confirm veto.
  const namedInvoicePool = [
    ...allSales.filter(inv => !isInvalidatedPurchaseInvoice(inv)).map(inv => ({ type: "sale_invoice" as const, id: inv.id!, number: saleInvoiceNumber(inv), clients_id: inv.clients_id })),
    ...allPurchases.filter(inv => !isInvalidatedPurchaseInvoice(inv)).map(inv => ({ type: "purchase_invoice" as const, id: inv.id!, number: inv.number ?? "", clients_id: inv.clients_id })),
  ];
  // The same invoices with status and amount (voided ones too), for what the owner is told about a named number.
  const readingPool = namedInvoicePoolEntries(allSales, allPurchases);
  // Cross-mechanism duplicate guard (Task 3): resolve bank dimensions once so
  // each matched row can be checked against already-booked cash movements.
  const suggestBankDimsResult = await resolveBankDimensionsSafe(api);
  const fxAccount = await resolveFxLineAccount(api, unconfirmed);
  const suggestDimById = new Map(suggestBankDimsResult.dimensions.map(d => [d.dimensionId, d]));
  const results: SuggestMatchRow[] = [];
  // Compact-only aggregates (guided surface). The FULL envelope ignores these,
  // so standard/full output stays byte-identical.
  const matchedTotals: ReconciliationSuggestCompact["matchedTotals"] = [];
  const matchedAccountIds = new Set<number>();
  let matchedDateFrom: string | undefined;
  let matchedDateTo: string | undefined;

  // One ECB attempt per currency and date in this call when the ECB is unreachable.
  const ecbDeps = { failedLookups: new Map<string, FxOutcome>() };
  for (const tx of evaluated) {
    const candidates: MatchCandidate[] = [];
    // Invoice date per candidate, for the tie-break below (not part of the payload).
    const invoiceDateOf = new Map<string, string | undefined>();
    const documentReferenceByInvoiceId = new Map<number, { inv: PurchaseInvoice; matchedReference: string }>();
    // Labelled numbers, plus a period- or amount-shaped one that is a live invoice's number.
    const namedNumberKeys = withLedgerNumbers(invoiceNumbersNamedInText(tx.description), readingPool);
    const { allowSaleInvoices, allowPurchaseInvoices } = getInvoiceMatchEligibility(tx);

    if (allowSaleInvoices) {
      for (const inv of getIndexedCandidates(saleIndex, tx.ref_number, tx.amount, tx.base_amount)) {
        const { confidence, reasons, partiallyPaidWarning } = matchScore(tx, inv, tx.amount);
        if (confidence >= threshold) {
          invoiceDateOf.set(`sale_invoice:${inv.id}`, inv.create_date ?? undefined);
          candidates.push({
            type: "sale_invoice",
            id: inv.id!,
            number: saleInvoiceNumber(inv),
            client_name: inv.client_name ?? "",
            clients_id: inv.clients_id,
            gross_price: inv.gross_price ?? 0,
            payment_status: inv.payment_status ?? "NOT_PAID",
            partially_paid_warning: partiallyPaidWarning,
            ref_number: inv.bank_ref_number,
            confidence,
            match_reasons: reasons,
          });
        }
      }
    }

    if (allowPurchaseInvoices) {
      const purchasePool = getIndexedCandidates(purchaseIndex, tx.ref_number, tx.amount, tx.base_amount);
      // A reviewed foreign amount finds its invoice by that amount: the EUR
      // amounts differ by the exchange difference, which the index cannot bound.
      const settled = foreignSettlementOf(tx);
      if (settled !== undefined) {
        for (const inv of openPurchases) {
          if (inv.cl_currencies_id === settled.currency && sameAmountToTheCent(inv.gross_price ?? Number.NaN, settled.amount) &&
              !purchasePool.includes(inv)) purchasePool.push(inv);
        }
      }
      for (const inv of purchasePool) {
        const scored = matchScore(tx, inv, tx.amount);
        const { reasons, partiallyPaidWarning } = scored;
        let confidence = scored.confidence;
        const matchedReference = reasons.includes("exact_amount")
          ? documentReferenceOnTransaction(tx.description, inv)
          : undefined;
        // A short labelled number ("Arve nr 128") counts like a document reference for the same counterparty only:
        // a suggestion ranking, never confirmation authority (the cap stays 85).
        const labelledNumber = matchedReference === undefined && reasons.includes("exact_amount")
          ? labelledNumberOnInvoice(namedNumberKeys, tx, inv)
          : undefined;
        if (matchedReference !== undefined || labelledNumber !== undefined) {
          reasons.push("document_reference");
          confidence = Math.max(confidence, Math.min(confidence + DOCUMENT_REFERENCE_POINTS, DOCUMENT_REFERENCE_CONFIDENCE_CAP));
        }
        if (confidence >= threshold) {
          if (matchedReference !== undefined) documentReferenceByInvoiceId.set(inv.id!, { inv, matchedReference });
          invoiceDateOf.set(`purchase_invoice:${inv.id}`, inv.create_date ?? undefined);
          candidates.push({
            type: "purchase_invoice",
            id: inv.id!,
            number: inv.number,
            client_name: inv.client_name,
            clients_id: inv.clients_id,
            gross_price: inv.gross_price ?? 0,
            payment_status: inv.payment_status ?? "NOT_PAID",
            partially_paid_warning: partiallyPaidWarning,
            ref_number: inv.bank_ref_number,
            confidence,
            match_reasons: reasons,
          });
        }
      }
    }

    // Keep a warning for every other named invoice; cap only candidates the text does not name.
    const otherNamedByCandidate = new Map<string, { type: MatchCandidate["type"]; id: number }>();
    if (namedNumberKeys.size > 0) {
      for (const candidate of candidates) {
        const named = otherNamedInvoice(namedNumberKeys, candidate, namedInvoicePool);
        if (named === undefined) continue;
        otherNamedByCandidate.set(`${candidate.type}:${candidate.id}`, named);
        if (!namedNumberKeys.has(journalReferenceKey(candidate.number))) {
          candidate.confidence = Math.min(candidate.confidence, CONTRADICTED_CONFIDENCE_CAP);
        }
      }
      // A capped candidate below the caller's threshold is not suggested at all.
      for (let i = candidates.length - 1; i >= 0; i--) if (candidates[i]!.confidence < threshold) candidates.splice(i, 1);
    }
    // No single invoice matches, but the text lists invoices of one client that add up to the payment exactly:
    // suggest that split (the first listed invoice stands as best_match; the split is in split_distribution).
    let splitOnly: PaymentTextSplit | undefined;
    if (candidates.length === 0 && namedNumberKeys.size > 1 && SPLIT_SUGGESTION_CONFIDENCE >= threshold) {
      splitOnly = findSplitWithoutMatch(tx, splitPaymentOf(tx), namedNumberKeys, readingPool,
        { sale: allowSaleInvoices, purchase: allowPurchaseInvoices });
      const first = splitOnly?.split[0];
      const inv = first === undefined ? undefined
        : (first.related_table === "sale_invoices" ? allSales : allPurchases).find(invoice => invoice.id === first.related_id);
      if (splitOnly !== undefined && inv !== undefined) {
        candidates.push({
          type: splitOnly.type,
          id: inv.id!,
          number: splitOnly.type === "sale_invoice" ? saleInvoiceNumber(inv as SaleInvoice) : (inv as PurchaseInvoice).number ?? "",
          client_name: inv.client_name ?? "",
          clients_id: inv.clients_id,
          gross_price: inv.gross_price ?? 0,
          payment_status: inv.payment_status ?? "NOT_PAID",
          partially_paid_warning: false,
          ref_number: inv.bank_ref_number,
          confidence: SPLIT_SUGGESTION_CONFIDENCE,
          match_reasons: ["payment_text_split"],
        });
      } else {
        splitOnly = undefined;
      }
    }
    if (candidates.length > 0) {
      // Equal scores (e.g. a monthly subscription of one amount) are ordered by the invoice date: one dated on or
      // before the payment, or a purchase invoice within the prepayment window, beats a later one.
      // Then the nearest date wins. Ranking only: the tie is reported.
      const dateRank = (candidate: MatchCandidate): [number, number] => {
        const days = tx.date ? signedDayGap(invoiceDateOf.get(`${candidate.type}:${candidate.id}`), tx.date) : undefined;
        const prepaidDays = candidate.type === "purchase_invoice" ? PURCHASE_PREPAYMENT_DAYS : 0;
        return days === undefined ? [2, 0] : [days >= -prepaidDays ? 0 : 1, Math.abs(days)];
      };
      const reversed = (candidate: MatchCandidate): boolean => {
        const invoice = (candidate.type === "sale_invoice" ? openSales : openPurchases).find(inv => inv.id === candidate.id);
        return invoice !== undefined && storedTypeReversesInvoice(tx, candidate.type, invoice);
      };
      candidates.sort((a, b) => {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        // An invoice the row's stored direction cannot settle never outranks an equal one it can.
        const wrongWay = Number(reversed(a)) - Number(reversed(b));
        if (wrongWay !== 0) return wrongWay;
        const [ra, da] = dateRank(a);
        const [rb, db] = dateRank(b);
        return ra - rb || da - db;
      });
      const bestMatch = candidates[0]!;
      const tiedWithBest = candidates.filter((candidate) => candidate.confidence === bestMatch.confidence).length;
      // A document-reference invoice that did not win this row is listed
      // separately so it is not hidden behind the chosen best match.
      for (const candidate of candidates.slice(1)) {
        const docRef = candidate.type === "purchase_invoice" ? documentReferenceByInvoiceId.get(candidate.id) : undefined;
        if (docRef === undefined) continue;
        // RAW domain strings — the presenter wraps the free-text fields.
        documentReferenceCandidates.push({
          transaction_id: tx.id,
          date: tx.date,
          amount: tx.amount,
          description: tx.description ?? undefined,
          bank_account_name: tx.bank_account_name ?? undefined,
          invoice: {
            type: "purchase_invoice",
            id: docRef.inv.id!,
            number: docRef.inv.number,
            client_name: docRef.inv.client_name,
            gross_price: docRef.inv.gross_price ?? 0,
            payment_status: docRef.inv.payment_status ?? "NOT_PAID",
          },
          matched_reference: docRef.matchedReference,
          match_reasons: candidate.match_reasons,
        });
      }
      const crossCurrency =
        (bestMatch.match_reasons.includes("exact_base_amount") ||
          bestMatch.match_reasons.includes("cross_currency_conflict")) &&
        !bestMatch.match_reasons.includes("exact_amount");
      const ambiguousForeignBase = isAmbiguousForeignInvoiceBase(
        candidates.map(c => ({ confidence: c.confidence, reasons: c.match_reasons })),
      );
      const namedOther = otherNamedByCandidate.get(`${bestMatch.type}:${bestMatch.id}`);
      // A labelled-number winner may have displaced the invoice identified by
      // the structured bank reference. Preserve that evidence even after ranking.
      // A reference the winner carries too (one viitenumber per customer) contradicts nothing.
      const inSplit = new Set(splitOnly?.split.map(row => row.related_id) ?? []);
      const referencedOthers = tx.ref_number && bestMatch.ref_number !== tx.ref_number
        && namedNumberKeys.has(journalReferenceKey(bestMatch.number))
        ? (bestMatch.type === "purchase_invoice" ? allPurchases : allSales).filter(invoice =>
          invoice.id !== bestMatch.id && invoice.clients_id === bestMatch.clients_id && invoice.bank_ref_number === tx.ref_number
          && !isInvalidatedPurchaseInvoice(invoice) && !inSplit.has(invoice.id!))
        : [];
      // A number carried only by a voided invoice of the client does not make this a multi-invoice payment.
      const namesMultiple = countedNamedNumbers(namedNumberKeys, bestMatch.clients_id, bestMatch.type, readingPool, bestMatch.number).size > 1;
      // Astra D1: one named number, not the match's own, that no invoice of the client carries yet.
      const namesUnknown = unknownNamedNumber(namedNumberKeys, bestMatch.clients_id, bestMatch.type, readingPool, bestMatch.number, tx.ref_number) !== undefined;
      // The number read may be only a part: "Arve 1024 2" is 1024/2 when such an invoice exists.
      const longer = splitOnly !== undefined ? [] : longerNumberInvoices(tx, { ...bestMatch,
        matched_document_reference: bestMatch.type === "purchase_invoice" ? documentReferenceByInvoiceId.get(bestMatch.id)?.matchedReference : undefined }, readingPool);
      // The bank reference's invoices all being paid already leaves the invoice the text names as the payment's
      // likely target: its distribution is offered, the row still needs review.
      const referencedAllPaid = referencedOthers.length > 0 && referencedOthers.every(invoice => invoice.payment_status === "PAID");
      // The payment's reviewed foreign amount settles this foreign invoice in
      // full: its row is the invoice's EUR base, the difference an FX row.
      let invoiceAmount = tx.amount;
      let fxDistribution: { related_table: "accounts"; related_id: number; amount: number } | undefined;
      let fxNote: string | undefined;
      let fxHold: string | undefined;
      if (bestMatch.match_reasons.includes(EXACT_FOREIGN_AMOUNT)) {
        const invoice = bestMatch.type === "purchase_invoice" ? openPurchases.find(inv => inv.id === bestMatch.id) : undefined;
        const planned = invoice === undefined ? undefined : planFxSettlement(tx, invoice);
        const dateProblem = planned !== undefined && planned.kind !== "hold" ? fxInvoiceDateProblem(invoice!.create_date, tx.date) : undefined;
        const plan = dateProblem !== undefined ? { kind: "hold" as const, reason: dateProblem } : planned;
        if (plan?.kind === "exact") {
          invoiceAmount = plan.invoiceAmount;
        } else if (plan?.kind === "line" && fxAccount !== undefined && fxAccount.problem === undefined) {
          invoiceAmount = plan.invoiceAmount;
          fxDistribution = { related_table: "accounts", related_id: fxAccount.accountsId, amount: fxLineDistributionAmount(plan) };
          fxNote = `This payment of ${plan.foreignAmount.toFixed(2)} ${plan.foreignCurrency} settles ${bestMatch.type} #${bestMatch.id} in full: `
            + `the invoice row is its EUR base ${plan.invoiceAmount.toFixed(2)} (the invoice keeps its own rate) and the `
            + `${plan.difference.toFixed(2)} EUR exchange ${plan.direction} (exchange difference incl. Wise fee) goes to account ${fxAccount.accountsId} (fx_difference_distribution). `
            + (plan.direction === "gain"
              // confirm_transaction refuses a negative row next to an invoice; only the reviewed auto-confirm plan books a gain.
              ? `An exchange gain is a negative row, which confirm_transaction refuses: confirm it with reconcile_bank_transactions mode "dry_run_auto_confirm" and then "execute_auto_confirm" with transaction_ids: [${tx.id}].`
              : "Confirm with both rows.");
        } else {
          fxHold = plan === undefined ? "the payment's foreign amount cannot be proven to settle it in full"
            : plan.kind === "hold" ? plan.reason
            : `it needs a ${plan.difference.toFixed(2)} EUR exchange-${plan.direction} line (exchange difference incl. Wise fee) and ${fxAccount?.problem ?? "the FX account could not be read"}`;
          // Advisory: does the invoice's own rate agree with ECB? Never changes the hold.
          const ecbNote = invoice !== undefined ? await ecbRateHoldNote(invoiceRateCheckInput(invoice), ecbDeps) : undefined;
          if (ecbNote !== undefined) fxHold = `${fxHold} ${ecbNote}`;
        }
      }
      const creditNote = bestMatch.type === "sale_invoice" && openSales.some(inv => inv.id === bestMatch.id && isSaleCreditNoteOrUnknownType(inv));
      const bestReversed = reversed(bestMatch);
      const distribution = bestReversed || creditNote || crossCurrency || ambiguousForeignBase || namedOther || namesMultiple || namesUnknown || longer.length > 0 || fxHold !== undefined || (referencedOthers.length > 0 && !referencedAllPaid)
        ? undefined
        : buildSuggestedDistribution(
            bestMatch.type,
            bestMatch.id,
            invoiceAmount,
            bestMatch.partially_paid_warning,
          );
      // Cross-mechanism duplicate guard (Task 3): read-only annotation.
      const suggestDim = suggestDimById.get(tx.accounts_dimensions_id);
      let possibleDuplicatePostings: DuplicatePostingSuspect[] | undefined;
      const eur = positiveEurAmount(tx);
      if (suggestDim && tx.date && eur.ok) {
        const scan = await annotateDistinctSourceReferences(
          await findDuplicateBankPostings(api, {
            accountId: suggestDim.accountId,
            dimensionId: suggestDim.dimensionId,
            amount: eur.value,
            direction: bankPostingSideForInvoiceMatch(tx, bestMatch.type),
            date: tx.date,
          }, { reportOnly: true }),
          () => transactionSourceReferenceIdentity(tx),
          async () => allTx,
        );
        if (scan.scan_available && scan.suspects.length > 0) {
          possibleDuplicatePostings = scan.suspects;
        }
      }
      // Every reason this row needs a human before it is confirmed. They are
      // joined into the ONE manual_review_required field rather than each
      // assignment overwriting the last, so a row carrying several problems
      // (a third-party payer on a partially-paid invoice) reports all of them.
      const manualReviewNotes: string[] = [];
      if (!eur.ok) {
        manualReviewNotes.push(`Duplicate posting scan skipped (${eur.reason}). Verify the EUR valuation and check for existing postings before confirmation.`);
      }
      if (tx.clients_id != null && bestMatch.clients_id != null && bestMatch.clients_id !== tx.clients_id) {
        manualReviewNotes.push(
          `Payer client ${tx.clients_id} differs from the matched ${bestMatch.type}'s client ${bestMatch.clients_id}; `
          + "confirming as-is files the receipt in the payer's sub-ledger. "
          + "Ask on whose behalf the payer paid. Only after verification and approval, confirm with reassign_client_to_invoice: true or match manually.");
      }
      if (creditNote) {
        manualReviewNotes.push(`sale_invoice #${bestMatch.id} is a credit note (money owed to the customer), so no distribution is proposed. ${saleCreditNoteNextAction(tx.type)}`);
      }
      if (bestMatch.partially_paid_warning) {
        manualReviewNotes.push(`Invoice is PARTIALLY_PAID: it already has a payment or a credit note. ${PARTLY_SETTLED_NEXT_ACTION} Ask how to allocate pending payments. They do not reduce the booked balance.`);
      }
      if (referencedOthers.length > 0) {
        const stateText = (invoice: SaleInvoice | PurchaseInvoice) => {
          const entry = readingPool.find(candidate => candidate.type === bestMatch.type && candidate.id === invoice.id);
          return entry ? describeInvoiceState(entry) : `${(invoice.gross_price ?? 0).toFixed(2)}`;
        };
        const numberOf = (invoice: SaleInvoice | PurchaseInvoice) => bestMatch.type === "sale_invoice" ? saleInvoiceNumber(invoice as SaleInvoice) : (invoice as PurchaseInvoice).number;
        const best = invoiceLabel(bestMatch.type, bestMatch.id, bestMatch.number);
        const referenced = referencedOthers.map(invoice => invoiceLabel(bestMatch.type, invoice.id!, numberOf(invoice)));
        if (referencedAllPaid && distribution !== undefined) {
          manualReviewNotes.push(`The payment text names ${best} (${bestMatch.gross_price.toFixed(2)}), but the structured bank reference identifies `
            + `${referenced.join(", ")}, ${referenced.length === 1 ? "which is" : "which are"} already paid. The payment most likely settles ${best}: the distribution is proposed; `
            + "confirm it if the owner agrees.");
        } else {
          const options = referencedOthers.map(invoice => invoiceLabel(bestMatch.type, invoice.id!, numberOf(invoice), `bank reference, ${stateText(invoice)}`));
          manualReviewNotes.push(`The payment text names ${best} (${bestMatch.gross_price.toFixed(2)}), but the structured bank reference identifies `
            + `${referenced.join(", ")}. Ask which invoice this payment settles: `
            + `${[invoiceLabel(bestMatch.type, bestMatch.id, bestMatch.number, "named in the text"), ...options].join(" or ")}; nothing is confirmed until then.`);
        }
      }
      let splitDistribution: SplitDistributionRow[] | undefined;
      if (splitOnly !== undefined) {
        splitDistribution = splitOnly.doubt === undefined ? splitOnly.split : undefined;
        manualReviewNotes.push(`No single invoice matches the payment, but its text names ${describeNamedNumbers(splitOnly.readings)}. `
          + (splitOnly.doubt ?? `These invoices add up exactly to the payment: ${describeSplit(splitOnly.split)}. If that is right, confirm the transaction `
          + `with this split (split_distribution: ${JSON.stringify(splitOnly.split)}).`));
      } else if (namedOther !== undefined || namesMultiple || namesUnknown) {
        const { note, split } = paymentTextSuggestionNote(splitPaymentOf(tx), bestMatch, namedNumberKeys, readingPool);
        splitDistribution = split;
        manualReviewNotes.push(note.replace(/\(distributions (\[.*?\])\)/u, "(split_distribution: $1)"));
      }
      // A ready split may hold both the shorter and the longer number; a doubted one has said this already.
      const longerNote = longer.some(inv => !splitDistribution?.some(row => row.related_id === inv.id)) ? longerNumberText(longer) : undefined;
      if (longerNote !== undefined && !manualReviewNotes.some(text => text.includes(longerNote))) {
        manualReviewNotes.push(`The payment text gives the number of ${invoiceLabel(bestMatch.type, bestMatch.id, bestMatch.number)}, ${longerNote} `
          + "Ask which invoice this payment settles; no distribution is proposed until then.");
      }
      const voidedNote = namedOther === undefined && !namesMultiple && referencedOthers.length === 0
        ? voidedNamedInvoiceNote(bestMatch, namedNumberKeys, readingPool) : undefined;
      if (tiedWithBest > 1) {
        manualReviewNotes.push(
          `${tiedWithBest} invoices score equally; the date breaks the tie and a purchase invoice can be dated up to ${PURCHASE_PREPAYMENT_DAYS} days after the payment. `
          + "Check the invoice number or period before confirming.");
      }
      if (ambiguousForeignBase) {
        manualReviewNotes.push(
          `ambiguous_foreign_invoice_base: ${candidates.map(c => `${c.type} #${c.id}`).join(", ")} `
          + "compete on a foreign-currency invoice base amount; pick the invoice manually.");
      }
      if (fxHold !== undefined) {
        manualReviewNotes.push(`fx_difference_review: ${bestMatch.type} #${bestMatch.id} matches the payment's foreign amount, but ${fxHold}`);
      }
      if (crossCurrency) {
        manualReviewNotes.push("Cross-currency match: tx amount is in a different currency than the invoice gross. Compute the correct distribution amount manually before confirming.");
      }
      // No other advice applies to this row until its direction is settled, a proposed split included.
      if (bestReversed) {
        const { reason, nextAction } = invoiceDirectionConflictText(bestMatch.type);
        manualReviewNotes.splice(0, manualReviewNotes.length, `The best match is ${bestMatch.type} #${bestMatch.id}, but ${reason}. ${nextAction}`);
        splitDistribution = undefined;
      }
      // RAW domain strings — the presenter is the sole sandbox site and wraps
      // every free-text field (description/bank_account_name/ref_number,
      // best_match.number/client_name/ref_number, possible_duplicate_postings)
      // in renderSuggestPayload (full) or renderSuggestCompact (compact).
      results.push({
        transaction_id: tx.id,
        date: tx.date,
        amount: tx.amount,
        description: tx.description ?? undefined,
        bank_account_name: tx.bank_account_name ?? undefined,
        ref_number: tx.ref_number ?? undefined,
        best_match: {
          type: bestMatch.type,
          id: bestMatch.id,
          number: bestMatch.number,
          client_name: bestMatch.client_name,
          clients_id: bestMatch.clients_id,
          gross_price: bestMatch.gross_price,
          payment_status: bestMatch.payment_status,
          partially_paid_warning: bestMatch.partially_paid_warning,
          ref_number: bestMatch.ref_number ?? undefined,
          confidence: bestMatch.confidence,
          match_reasons: bestMatch.match_reasons,
        },
        other_candidate_count: candidates.length - 1,
        ...(distribution ? { distribution } : {}),
        ...(distribution && fxDistribution ? { fx_difference_distribution: fxDistribution } : {}),
        ...(splitDistribution ? { split_distribution: splitDistribution } : {}),
        ...(voidedNote ? { notes: [voidedNote] } : {}),
        ...(distribution && fxDistribution && fxNote ? { fx_note: fxNote } : {}),
        ...(possibleDuplicatePostings
          ? { possible_duplicate_postings: possibleDuplicatePostings }
          : {}),
        ...(possibleDuplicatePostings && block_on_duplicate === true
          ? { duplicate_blocked: true }
          : {}),
        ...(manualReviewNotes.length > 0
          ? { manual_review_required: manualReviewNotes.join(" ") }
          : {}),
      });
      matchedTotals.push({
        currency: transactionCurrency(tx),
        direction: bankPostingSideForInvoiceMatch(tx, bestMatch.type) === "D" ? "incoming" : "outgoing",
        amount: tx.amount,
      });
      if (tx.accounts_dimensions_id != null) matchedAccountIds.add(tx.accounts_dimensions_id);
      if (tx.date) {
        if (matchedDateFrom === undefined || tx.date < matchedDateFrom) matchedDateFrom = tx.date;
        if (matchedDateTo === undefined || tx.date > matchedDateTo) matchedDateTo = tx.date;
      }
    }
  }

  return {
    totalUnconfirmed: evaluated.length,
    matched: results.length,
    unmatched: evaluated.length - results.length,
    matches: results,
    ...(notPendingTransactionIds !== undefined && notPendingTransactionIds.length > 0 ? { notPendingTransactionIds } : {}),
    ...(documentReferenceCandidates.length > 0 ? { documentReferenceCandidates } : {}),
    ...(suggestBankDimsResult.scanAvailable ? {} : { duplicateScanNote: suggestBankDimsResult.scanNote }),
    compact: {
      matchedTotals,
      accountLabels: [...matchedAccountIds].map(String),
      ...(matchedDateFrom !== undefined ? { dateFrom: matchedDateFrom } : {}),
      ...(matchedDateTo !== undefined ? { dateTo: matchedDateTo } : {}),
    },
  };
}

// === Exact-match confirm =====================================================

/** Lists identify work; only pending or unclassified rows need detail reads. */
async function loadPendingTransactions(api: ApiContext, listed: Transaction[]): Promise<Transaction[]> {
  const candidates = listed.filter(tx => !tx.is_deleted && tx.status !== "CONFIRMED" && tx.status !== "VOID");
  const detailed = await Promise.all(candidates.map(async tx => {
    const row = await api.transactions.get(tx.id!);
    if (!row || typeof row.status !== "string" || !["PROJECT", "CONFIRMED", "VOID"].includes(row.status)) {
      throw new Error(`Transaction ${tx.id} has an unresolved status; pending bank work cannot be determined.`);
    }
    return row;
  }));
  return detailed.filter(isProjectTransaction);
}

/**
 * Cross-mechanism duplicate guard for the exact-match confirm flow (Task 3).
 * Runs identically in the dry-run and execute paths so the re-derived execute
 * projection matches the reviewed plan fingerprint.
 */
async function enrichExactMatchProjectionWithDuplicateGuard(
  api: ApiContext,
  projection: ExactMatchProjection,
  blockOnDuplicate: boolean,
  allTransactions: readonly Transaction[],
  pendingTransactions: readonly Transaction[],
  reportOnly: boolean,
): Promise<void> {
  if (projection.confirms.length === 0) return;

  const bankDimsResult = await resolveBankDimensionsSafe(api);
  if (!bankDimsResult.scanAvailable) {
    projection.duplicateScanNote ??= bankDimsResult.scanNote;
    return;
  }
  const dimById = new Map(bankDimsResult.dimensions.map(d => [d.dimensionId, d]));

  const surviving = [];
  const blocked: BlockedDuplicateSuspect[] = [];
  // RAW scan inputs for the POSSIBLE-duplicate warning lines. The presenter is
  // the sole sandbox site: it formats these with wrapUntrustedOcr on the
  // untrusted journal title. Stored raw so the executor never sandboxes.
  const warningInputs: Array<{ scan: DuplicatePostingScanResult; candidate: DuplicatePostingCandidate }> = [];

  for (const descriptor of projection.confirms) {
    const dim = descriptor.accountsDimensionsId != null ? dimById.get(descriptor.accountsDimensionsId) : undefined;
    if (!dim || descriptor.date == null) {
      surviving.push(descriptor);
      continue;
    }

    const candidate: DuplicatePostingCandidate = {
      accountId: dim.accountId,
      dimensionId: dim.dimensionId,
      amount: descriptor.baseAmount,
      direction: descriptor.direction,
      date: descriptor.date,
    };
    // The source-reference annotation is advisory: it never changes which
    // suspects block, and the plan fingerprint binds only their journal ids.
    const scan = await annotateDistinctSourceReferences(
      await findDuplicateBankPostings(api, candidate, { reportOnly }),
      () => {
        const transaction = pendingTransactions.find(tx => tx.id === descriptor.transactionId);
        return transaction ? transactionSourceReferenceIdentity(transaction) : undefined;
      },
      async () => allTransactions,
    );

    if (!scan.scan_available) {
      projection.duplicateScanNote ??= scan.scan_note;
      warningInputs.push({ scan, candidate });
      surviving.push(descriptor);
      continue;
    }

    if (scan.suspects.length > 0) {
      descriptor.possibleDuplicatePostings = scan.suspects;
      warningInputs.push({ scan, candidate });
      if (blockOnDuplicate) {
        blocked.push({
          transaction_id: descriptor.transactionId,
          reason: scan.suspects.some(s => s.amount === null)
            ? "Possible cross-mechanism duplicate. A nearby bank posting has no verified EUR amount. Check the listed journals before confirming."
            : `Possible cross-mechanism duplicate: an already-booked same-key cash movement exists (journal(s) ${scan.suspects.map(s => s.journal_id).join(", ")}). Blocked from auto-confirm; verify before booking.`,
          conflicting_journal_ids: scan.suspects.map(s => s.journal_id),
          suspects: scan.suspects,
        });
        continue;
      }
    }
    surviving.push(descriptor);
  }

  projection.confirms = surviving;
  projection.blockedDuplicateSuspects = blocked;
  if (warningInputs.length > 0) projection.duplicateWarningInputs = warningInputs;
}

/** The reviewed arguments; transaction_ids only when given, so unlimited plans keep their bytes. */
function exactMatchPlanArgs(threshold: number, blockOnDuplicate: boolean, transactionIds: readonly number[] | undefined): Record<string, unknown> {
  return {
    min_confidence: threshold, block_on_duplicate: blockOnDuplicate,
    ...(transactionIds !== undefined ? { transaction_ids: [...new Set(transactionIds)].sort((a, b) => a - b) } : {}),
  };
}

function issueExactMatchPlan(
  runtimeSafetyContext: RuntimeSafetyContext,
  projection: ExactMatchProjection,
  threshold: number,
  blockOnDuplicate: boolean,
  transactionIds: readonly number[] | undefined,
): string {
  const planInput = buildReconciliationExecutionPlanInput({
    normalizedArgs: exactMatchPlanArgs(threshold, blockOnDuplicate, transactionIds) as PlanRecord,
    sourceIdentities: [],
    liveSnapshot: { kind: "exact_match_confirm" },
    reviewCommands: exactMatchReviewCommands(projection),
    fingerprint: exactMatchFingerprint(projection, threshold),
    counts: {
      total_unconfirmed: projection.totalUnconfirmed,
      would_confirm: projection.confirms.length,
      skipped: projection.skipped.length,
      third_party_payer_reviews: projection.thirdPartyPayerReviews.length,
    },
    totals: {},
    exclusions: projection.skipped.map(row => stripUndefinedDeep({ transaction_id: row.transaction_id, reason: row.reason })),
    reviews: projection.thirdPartyPayerReviews.map(row => stripUndefinedDeep({ ...row })),
  });
  return runtimeSafetyContext.planStore.issue(BANK_RECONCILIATION_PLAN_DOMAIN, planInput);
}

function buildExactMatchCommands(api: ApiContext, projection: ExactMatchProjection): ReconciliationExecutionCommand[] {
  const commands: ReconciliationExecutionCommand[] = [];
  for (const descriptor of projection.confirms) {
    let clientWritten = false;
    const checkMaterial = async (fresh: Transaction) => {
      if (!descriptor.transactionMaterial || !descriptor.invoiceMaterial) return false;
      const comparison = compareBankTransactionMaterial(descriptor.transactionMaterial, fresh,
        clientWritten && descriptor.invoiceClientsId != null ? { client: {from: descriptor.clientsId, to: descriptor.invoiceClientsId} } : {});
      if (!comparison.ok) return false;
      const resource = descriptor.invoiceTable === "sale_invoices" ? api.saleInvoices : api.purchaseInvoices;
      resource.invalidateListCache();
      const invoice = await resource.get(descriptor.invoiceId);
      if (changedLinkedInvoiceFields(descriptor.invoiceMaterial, invoice).length) return false;
      api.transactions.invalidateListCache();
      const finalTx=await api.transactions.get(descriptor.transactionId);
      return compareBankTransactionMaterial(descriptor.transactionMaterial, finalTx,
        clientWritten && descriptor.invoiceClientsId != null ? {client:{from:descriptor.clientsId,to:descriptor.invoiceClientsId}} : {}).ok;
    };
    if (descriptor.needsClientUpdate) {
      commands.push({
        id: reconClientUpdateCommandId(descriptor.transactionId),
        category: RECON_UPDATE_CLIENT_CATEGORY,
        prepare: async () => {
          api.transactions.invalidateListCache(); // uncached: gates the mutation below
          const fresh = await api.transactions.get(descriptor.transactionId);
          if (!(await checkMaterial(fresh))) return {outcome: "drift", error_code: "transaction_material_drift"};
          if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "transaction_not_project" };
          if (fresh.clients_id != null) return { outcome: "drift", error_code: "client_already_set" };
          return { outcome: "ready" };
        },
        mutate: async () => {
          try {
            await api.transactions.update(descriptor.transactionId, { clients_id: descriptor.invoiceClientsId ?? undefined });
            logClientUpdate("auto_confirm_exact_matches", descriptor.transactionId, descriptor.invoiceClientsId);
            clientWritten = true;
            return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: descriptor.transactionId, outcome: "updated" }] };
          } catch (err) {
            if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown" };
            return { outcome: "failed", error_code: "client_update_failed", mutation_occurred: false };
          }
        },
      });
    }
    commands.push({
      id: reconInvoiceConfirmCommandId(descriptor.transactionId),
      category: RECON_CONFIRM_INVOICE_CATEGORY,
      ...(descriptor.needsClientUpdate ? { continues_previous: true } : {}),
      prepare: async () => {
        api.transactions.invalidateListCache(); // uncached: gates the mutation below
        const fresh = await api.transactions.get(descriptor.transactionId);
        if (!(await checkMaterial(fresh))) return {outcome: "drift", error_code: "transaction_material_drift"};
        if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "transaction_not_project" };
        if (roundMoney(fresh.amount) !== roundMoney(descriptor.amount)) return { outcome: "drift", error_code: "amount_changed" };
        if (transactionCurrency(fresh) !== descriptor.currency) return { outcome: "drift", error_code: "currency_changed" };
        if (!descriptor.needsClientUpdate && (fresh.clients_id ?? null) !== descriptor.clientsId) {
          return { outcome: "drift", error_code: "client_changed" };
        }
        return { outcome: "ready" };
      },
      mutate: async () => {
        const fx = descriptor.fxDifference;
        const distributions = [
          { related_table: descriptor.invoiceTable, related_id: descriptor.invoiceId, amount: fx?.invoiceAmount ?? descriptor.amount },
          ...(fx ? [{ related_table: "accounts", related_id: fx.accountsId, amount: fx.distributionAmount }] : []),
        ];
        try {
          await api.transactions.confirm(
            descriptor.transactionId,
            distributions,
            { autoFixClientsId: descriptor.clientResolution === "reassign" && descriptor.clientsId === null,
              // The proven state treasury: moved to the invoice's client by the confirm itself, which restores it when RIK refuses.
              ...(descriptor.clientResolution === "reassign" && descriptor.invoiceClientsId !== null
                ? { reassignClientToInvoice: true, approvedClientTransition: { from: descriptor.clientsId, to: descriptor.invoiceClientsId } } : {}),
              ...(fx ? { fxDifferenceAccountsId: fx.accountsId } : {}),
              expectedTransaction: descriptor.transactionMaterial && {...descriptor.transactionMaterial, clients_id: clientWritten ? descriptor.invoiceClientsId : descriptor.clientsId},
              expectedLinkedInvoices: descriptor.invoiceMaterial ? {[`${descriptor.invoiceTable}:${descriptor.invoiceId}`]: descriptor.invoiceMaterial} : {},
            },
          );
          logAudit({
            tool: "auto_confirm_exact_matches", action: "CONFIRMED", entity_type: "transaction",
            entity_id: descriptor.transactionId,
            summary: `Confirmed transaction ${descriptor.transactionId} against ${descriptor.invoiceType} #${descriptor.invoiceId} (${descriptor.invoiceNumber})`,
            details: { amount: descriptor.amount, distributions,
              ...(descriptor.clientResolution === "reassign" ? { client_reassigned_to_invoice: true, previous_clients_id: descriptor.clientsId, clients_id: descriptor.invoiceClientsId } : {}),
              ...(fx ? { fx_difference: { direction: fx.direction, amount: fx.amount, foreign_amount: fx.foreignAmount, foreign_currency: fx.foreignCurrency } } : {}) },
          });
          return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: descriptor.transactionId, outcome: "confirmed" }] };
        } catch (err) {
          const failed = (code: string) => confirmFailureDetail(err, "auto_confirm_exact_matches", descriptor.transactionId, code);
          if (err instanceof TransactionMaterialDriftError) return {outcome: "failed", error_code: err.category, mutation_occurred: err.mutation_occurred, known_objects: err.known_objects,
            failure_detail: failed(err.category)};
          if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown", failure_detail: failed("mutation_outcome_unknown") };
          // A differing payer other than the state treasury leaves `confirms` as a
          // third-party-payer review, so the api guard should never fire here. Mapped anyway: if the
          // ledger changed between projection and mutate, the reason the
          // register was refused must reach the report, not a generic failure.
          const code = confirmRefusalErrorCode(err);
          // A reassigned client that could not be restored is a real change of the row.
          const partial = bankConfirmationPartial(err, descriptor.transactionId);
          const changed = partial?.mutation_occurred === true && partial.rollback !== "restored";
          return { outcome: "failed", error_code: code, mutation_occurred: changed, ...(changed ? { known_objects: partial.known_objects } : {}), failure_detail: failed(code) };
        }
      },
    });
  }
  return commands;
}

/**
 * Post-confirm receipt-ledger invariant for the exact-match batch (section D).
 *
 * The register call returns no journal id and copies `journal.clients_id` from
 * the TRANSACTION, so a confirm that "succeeded" can still have filed the
 * receivable/payable leg under the wrong client. This runs ONE journals read
 * after every command has executed (`transactions.confirm` already invalidates
 * the `/journals` cache, so the read is fresh) and asserts the invariant for
 * each transaction that actually completed its confirm.
 *
 * Fail-safe: the confirms are already committed, so a ledger read that throws
 * becomes a warning, never a failure of the batch.
 */
async function runPostConfirmLedgerChecks(
  api: ApiContext,
  projection: ExactMatchProjection,
  executionReport: PlanExecutionReport,
): Promise<ExactConfirmLedgerChecks> {
  const completedIds = new Set(executionReport.command_partitions.completed.map(item => item.command_id));
  const confirmed = projection.confirms.filter(
    descriptor => completedIds.has(reconInvoiceConfirmCommandId(descriptor.transactionId)));
  if (confirmed.length === 0) return { checked: 0, ok: 0, failures: [] };

  const failures: ExactConfirmLedgerCheckFailure[] = [];
  const unverified: NonNullable<ExactConfirmLedgerChecks["unverified"]> = [];
  // No cause text is carried on any of these warnings: an upstream body would
  // be untrusted here, and the presenter is the only module allowed to sandbox.
  const warnings: string[] = [];
  let checked = 0;
  let ok = 0;

  let journals;
  try {
    // No write depends on this check, so an incremental refresh is enough.
    journals = await api.journals.listAllWithPostings(undefined, { reportOnly: true });
  } catch {
    return {
      checked: 0,
      ok: 0,
      failures: [],
      warnings: ["Post-confirm receipt-ledger verification could not be completed because the ledger read failed. "
        + "The confirmations above are done; verify the registration journals with list_journals."],
    };
  }

  for (const descriptor of confirmed) {
    // Scoped per transaction: one unreadable invoice must not cancel the
    // verification of every other confirm in the batch.
    try {
      const tx = await api.transactions.get(descriptor.transactionId);
      // The confirmed transaction's own items are what the ledger recorded. A
      // transaction that carries no invoice link has no invoice client to
      // compare against, so there is nothing to assert.
      const links = invoiceLinksFromTransaction(tx);
      if (links.length === 0) {
        checked += 1;
        const journal = findRegistrationJournal(journals, descriptor.transactionId);
        unverified.push({transaction_id: descriptor.transactionId, ...(journal.length === 1 && journal[0]!.id != null ? {journal_id:journal[0]!.id} : {}), reasons:["invoice_leg: confirmed GET has no invoice distribution evidence"]});
        continue;
      }
      // Counted from here on: this transaction has an invoice leg, so its check
      // was attempted whether or not the reads below succeed.
      checked += 1;
      if (descriptor.transactionMaterial) {
        const actual=snapshotBankTransaction(tx);
        const identity=(row: typeof actual) => {const {items,status,clients_id,...rest}=row;return rest;};
        if (tx.status!=="CONFIRMED" || actual.clients_id!==descriptor.invoiceClientsId || canonicalPlanJson(identity(actual))!==canonicalPlanJson(identity(descriptor.transactionMaterial))) {
          const journal=findRegistrationJournal(journals,descriptor.transactionId);
          const journalId=journal.length===1?journal[0]!.id:undefined;
          failures.push({transaction_id:descriptor.transactionId,...(journalId!=null?{journal_id:journalId}:{}),code:"ledger_posting_mismatch",details:{transaction_id:descriptor.transactionId,transaction_clients_id:actual.clients_id,invoice_clients_id:descriptor.invoiceClientsId,invoice_table:descriptor.invoiceTable,invoice_id:descriptor.invoiceId,...(journalId!=null?{journal_id:journalId}:{}),leg:"reviewed_source",expected_type:descriptor.direction,expectation_source:"reviewed_material"}});
          continue;
        }
      }
      const invoices: LinkedReceiptInvoice[] = [];
      for (const link of links) {
        if (link.table === "sale_invoices") {
          const invoice = await api.saleInvoices.get(link.id);
          invoices.push({
            table: "sale_invoices",
            id: link.id,
            amount: link.amount,
            clients_id: invoice?.clients_id ?? null,
            ledger_accounts_id: invoice?.receivable_accounts_id ?? null,
            gross_price: invoice.gross_price, sale_invoice_type: invoice.sale_invoice_type, credit_sale_invoices_id: invoice.credit_sale_invoices_id,
            paid_in_cash: invoice.paid_in_cash,
          });
        } else {
          const invoice = await api.purchaseInvoices.get(link.id);
          invoices.push({
            table: "purchase_invoices",
            id: link.id,
            amount: link.amount,
            clients_id: invoice?.clients_id ?? null,
            ledger_accounts_id: invoice?.liability_accounts_id ?? null,
            gross_price: invoice.gross_price,
            paid_in_cash: invoice.paid_in_cash,
          });
        }
      }

      const result = checkReceiptLedger({ tx, invoices, journals });
      if (result.ok) {
        if (result.unverified?.length) unverified.push({transaction_id: descriptor.transactionId, journal_id: result.journal_id, reasons: result.unverified});
        else ok += 1;
        continue;
      }
      failures.push({
        transaction_id: descriptor.transactionId,
        ...(typeof result.details.journal_id === "number" ? { journal_id: result.details.journal_id } : {}),
        code: result.code,
        details: result.details,
      });
      logAudit({
        tool: "auto_confirm_exact_matches",
        action: "LEDGER_CHECK_FAILED",
        entity_type: "transaction",
        entity_id: descriptor.transactionId,
        summary: `Post-confirm receipt-ledger check failed for transaction ${descriptor.transactionId}: ${result.code}`,
        details: result.details,
      });
    } catch {
      warnings.push(
        `Post-confirm receipt-ledger verification could not be completed for transaction ${descriptor.transactionId}. `
        + "It IS confirmed; verify its registration journal with list_journals.");
    }
  }
  return { checked, ok, failures, ...(unverified.length ? {unverified} : {}), ...(warnings.length > 0 ? { warnings } : {}) };
}

async function loadExactMatchProjection(
  api: ApiContext,
  input: ExactConfirmInput,
  opts?: { fresh?: boolean },
): Promise<{ projection: ExactMatchProjection; threshold: number; purchases: readonly PurchaseInvoice[] }> {
  const threshold = input.minConfidence ?? EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  // Preview and execute both need fresh lists. A payment may have settled since preview.
  // Execute (`fresh`) walks them in full; the preview may refresh them incrementally.
  const reportOnly = opts?.fresh !== true;
  if (opts?.fresh) api.journals.invalidateListCache();
  api.transactions.invalidateListCache({ forPreview: reportOnly });
  api.saleInvoices.invalidateListCache();
  api.purchaseInvoices.invalidateListCache();
  const allTx = await api.transactions.listAll({ reportOnly });
  const unconfirmed = await loadPendingTransactions(api, allTx);
  const total = unconfirmed.length;
  for (let i = 0; i < total; i++) await reportProgress(i, total);

  if (total === 0) {
    const projection = computeExactMatchProjection([], [], [], threshold);
    if (input.transactionIds !== undefined) limitProjectionToTransactions(projection, input.transactionIds, []);
    return { projection, threshold, purchases: [] };
  }

  // Decode fail-closed: a malformed payment_status (e.g. 42) must stop the run, not count as
  // "not PAID", or a settled invoice could be paid a second time.
  // RIK live check (2026-12-22, two companies, 153 paid purchases and 41 paid sales):
  // list and detail matched on every scalar, including notes, base amounts and rate.
  // The projection never uses a paid invoice's detail arrays. A live paid purchase
  // can still compete by order reference, so read it if the list omits notes (null means no notes).
  const useListRow = (inv: SaleInvoice | PurchaseInvoice, kind: "sale" | "purchase") => {
    const { payment_status, status } = decodeInvoiceStatusCritical(inv);
    if (payment_status !== "PAID") return false;
    if (isInvalidatedPurchaseInvoice(inv)) return true;
    if (status !== "CONFIRMED") return false;
    return kind === "sale" || (Object.hasOwn(inv, "notes") && (inv.notes === null || typeof inv.notes === "string"));
  };
  const listedSales = await api.saleInvoices.listAll();
  const allSales = await Promise.all(listedSales.map(inv => useListRow(inv, "sale") ? inv : api.saleInvoices.get(inv.id!)));
  const listedPurchases = await api.purchaseInvoices.listAll();
  const allPurchases = await Promise.all(listedPurchases.map(inv => useListRow(inv, "purchase") ? inv : api.purchaseInvoices.get(inv.id!)));

  const fxAccount = await resolveFxLineAccount(api, unconfirmed, opts?.fresh === true);
  const isOpen = (inv: SaleInvoice | PurchaseInvoice) => {
    const critical = decodeInvoiceStatusCritical(inv);
    return critical.payment_status !== "PAID" && critical.status === "CONFIRMED";
  };
  const treasuryClientIds = await loadStateTreasuryClientIds(api, unconfirmed);
  const projection = computeExactMatchProjection(unconfirmed, allSales.filter(isOpen), allPurchases.filter(isOpen), threshold, allPurchases, allSales, fxAccount, treasuryClientIds);
  if (input.transactionIds !== undefined) limitProjectionToTransactions(projection, input.transactionIds, unconfirmed);
  await enrichExactMatchProjectionWithDuplicateGuard(api, projection, input.blockOnDuplicate === true, allTx, unconfirmed, reportOnly);
  return { projection, threshold, purchases: allPurchases };
}

/**
 * The state treasury's clients. An unreadable client list fails the run like an unreadable invoice list: without the
 * treasury's own holds a cut text could be confirmed by reference.
 */
async function loadStateTreasuryClientIds(api: ApiContext, pending: readonly Transaction[]): Promise<ReadonlySet<number>> {
  return pending.some(tx => tx.clients_id != null) ? stateTreasuryClientIds(await api.clients.listAllCached(120)) : new Set();
}

/**
 * transaction_ids: only the requested rows stay in the plan. Every pending row
 * is still projected first, so competing rows (same invoice, same foreign
 * amount) keep holding a requested row exactly as in a company-wide run.
 * Requested ids that are not pending bank transactions are reported.
 */
function limitProjectionToTransactions(projection: ExactMatchProjection, ids: readonly number[], pending: readonly Transaction[]): void {
  const requested = new Set(ids);
  const inScope = (id: number | undefined) => id !== undefined && requested.has(id);
  projection.confirms = projection.confirms.filter(descriptor => inScope(descriptor.transactionId));
  projection.skipped = projection.skipped.filter(row => inScope(row.transaction_id));
  projection.thirdPartyPayerReviews = projection.thirdPartyPayerReviews.filter(review => inScope(review.transaction_id));
  if (projection.paymentTextNotes !== undefined) projection.paymentTextNotes = projection.paymentTextNotes.filter(note => inScope(note.transaction_id));
  const pendingIds = new Set(pending.map(tx => tx.id));
  for (const id of [...requested].sort((a, b) => a - b)) {
    if (!pendingIds.has(id)) {
      projection.skipped.push({ transaction_id: id, reason: `transaction_not_pending: transaction ${id} is not a pending (unconfirmed) bank transaction; nothing is confirmed for it.` });
    }
  }
  projection.totalUnconfirmed = [...requested].filter(id => pendingIds.has(id)).length;
}

/** The rate-check input for a stored purchase invoice. */
function invoiceRateCheckInput(invoice: PurchaseInvoice): InvoiceRateCheckInput {
  return {
    currency: invoice.cl_currencies_id, currency_rate: invoice.currency_rate, date: invoice.create_date,
    gross_price: invoice.gross_price, net_price: invoice.net_price, vat_price: invoice.vat_price,
    base_gross_price: invoice.base_gross_price, base_net_price: invoice.base_net_price, base_vat_price: invoice.base_vat_price,
  };
}

const FX_REVIEW_PURCHASE = /^fx_difference_review: purchase_invoice #(\d+) /;

async function annotateFxReviewsWithEcb(projection: ExactMatchProjection, purchases: readonly PurchaseInvoice[]): Promise<void> {
  const ecbDeps = { failedLookups: new Map<string, FxOutcome>() };
  for (const row of projection.skipped) {
    const id = FX_REVIEW_PURCHASE.exec(row.reason)?.[1];
    const invoice = id === undefined ? undefined : purchases.find(inv => inv.id === Number(id));
    const note = invoice === undefined ? undefined : await ecbRateHoldNote(invoiceRateCheckInput(invoice), ecbDeps);
    if (note !== undefined) row.reason = `${row.reason} ${note}`;
  }
}

/**
 * The FX account for exchange-difference lines (the same name-resolved
 * "Kasum/kahjum valuutakursi muutustest", default 8500, that
 * reconcile_currency_rounding uses), read only when a pending row carries a
 * reviewed foreign amount (`undefined` when none does). An unreadable chart
 * or an unusable account is returned as `problem` (naming the error class),
 * and a row needing an FX line is then held for review.
 */
async function resolveFxLineAccount(
  api: ApiContext, pending: readonly Transaction[], fresh = false,
): Promise<{ accountsId: number; problem?: string } | undefined> {
  if (!pending.some(tx => foreignSettlementOf(tx) !== undefined)) return undefined;
  try {
    const accounts = await api.readonly.getAccounts(fresh ? { fresh: true } : {});
    const accountsId = resolveFxAccount(accounts);
    const problem = fxAccountProblem(accounts, accountsId);
    return { accountsId, ...(problem !== undefined ? { problem } : {}) };
  } catch (error) {
    const kind = error instanceof Error ? error.name : typeof error;
    return { accountsId: DEFAULT_FX_GAIN_ACCOUNT, problem: `the chart of accounts could not be read (${kind}), so the FX account cannot be checked` };
  }
}

export async function prepareExactConfirm(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: ExactConfirmInput,
): Promise<ExactConfirmPreview> {
  const { projection, threshold, purchases } = await loadExactMatchProjection(api, input);
  const planHandle = issueExactMatchPlan(runtimeSafetyContext, projection, threshold, input.blockOnDuplicate === true, input.transactionIds);
  // Dry run only, after the plan is issued: the fingerprint reads skipped
  // reasons, and execute (fresh, no ECB fetch) must reproduce them exactly.
  // A held foreign invoice then says whether its rate agrees with ECB.
  await annotateFxReviewsWithEcb(projection, purchases);
  return { projection, planHandle, threshold };
}

export async function executeExactConfirm(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: ExactConfirmExecutionInput,
): Promise<ReconExecResult<ExactConfirmExecution>> {
  const { projection, threshold } = await loadExactMatchProjection(api, input, { fresh: true });

  const plan_handle = input.planHandle;
  if (typeof plan_handle !== "string" || plan_handle.length === 0) {
    return { ok: false, failure: { kind: "plan_handle_required", category: "plan_handle_required", message: "A reviewed execution-plan handle from the reconciliation dry run is required to confirm matches." } };
  }
  let storedPlan;
  try {
    storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, BANK_RECONCILIATION_PLAN_DOMAIN);
  } catch (error) {
    if (error instanceof PlanStoreError) return { ok: false, failure: { kind: "plan_store_error", category: error.code, message: error.message } };
    throw error;
  }

  const storedFingerprint = isRecord(storedPlan.privatePayload) ? storedPlan.privatePayload.fingerprint : undefined;
  if (typeof storedFingerprint !== "string" || storedFingerprint !== exactMatchFingerprint(projection, threshold)) {
    return { ok: false, failure: { kind: "plan_drift", category: "plan_drift", message: "The reviewed reconciliation plan no longer matches the current ledger." } };
  }
  if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(exactMatchPlanArgs(threshold, input.blockOnDuplicate === true, input.transactionIds) as PlanRecord)) {
    return { ok: false, failure: { kind: "plan_drift", category: "plan_drift", message: "The reconciliation arguments changed since the plan was reviewed." } };
  }

  const executionReport = await runReconCommands(buildExactMatchCommands(api, projection), "auto_confirm_exact_matches");
  const ledgerChecks = await runPostConfirmLedgerChecks(api, projection, executionReport);
  return { ok: true, data: { projection, executionReport, threshold, ledgerChecks } };
}

// === Inter-account transfers =================================================

function requiresCurrencyReview(a: Transaction, b: Transaction): boolean {
  return transactionCurrency(a) !== transactionCurrency(b) || !sameAmountToTheCent(a.amount, b.amount);
}

/** Another row already takes the one matching journal (existing, or planned earlier in this run). */
const SAME_KEY_JOURNAL_TAKEN_REASON =
  "An existing or planned transfer journal with the same amount, date and accounts already covers another row, and its reference does not tell them apart: this may be a genuine second transfer or a duplicate mirror leg. Check both statements. Only if it is a real second transfer, confirm one row of it inline, never both legs.";

const COUNT_EQUAL_TRANSFERS = "count the equal transfers on both bank statements before treating it as booked";

const currencyReviewReason = "The transfer legs differ in currency or nominal amount. A shared EUR value alone cannot prove the distribution. " + ONE_TRANSFER_ONE_LEG;

// Every claimant is measured against the same journal, even if an earlier
// matching phase has already consumed or held it. A damaged marker can veto
// a delete, never authorize one.
function competingMirrors(
  pending: Transaction[], row: Transaction, target: number, amountEur: number,
  journalDate: string, maxGap: number, lookups: InterAccountMatchLookups,
  cache: Map<number, OneSidedInference>,
): Transaction[] {
  const day = toUtcDay(journalDate);
  return pending.filter(other => {
    if (other.id === row.id || other.accounts_dimensions_id !== row.accounts_dimensions_id ||
      Math.abs(toUtcDay(other.date) - day) > maxGap * 86_400_000) return false;
    const damaged = hasUnverifiableCamtMarker(other);
    const claim = damaged ? unverifiedMarkerTransferClaim(other, lookups) : inferOneSidedTransfer(other, lookups, cache);
    if (claim?.targetDimension !== target && !claim?.ambiguousTargetDimensions?.includes(target)) return false;
    if (damaged) return sameAmountToTheCent(comparableTransactionAmount(other), amountEur);
    const resolved = resolveOneSidedTransferAmount(other);
    return resolved.ok && sameAmountToTheCent(resolved.amountEur, amountEur);
  });
}

export async function runInterAccountMatching(
  api: ApiContext,
  input: InterAccountInput,
  opts?: { fresh?: boolean; pendingAtMatch?: Map<number, ReturnType<typeof snapshotBankTransaction>>; ledgerAtMatch?: { journals: readonly Journal[]; rows: readonly Transaction[] } },
): Promise<InterAccountMatchResult> {
  const maxGap = validateInterAccountDateGap(input.maxDateGap);
  const target_accounts_dimensions_id = input.targetAccountsDimensionsId;
  if (opts?.fresh) {
    // Execute: the transaction list and the BookingGuard journal snapshot gate
    // confirms and journal creates (existing-journal detection) — read them
    // uncached so a transfer booked elsewhere since the dry run is not booked twice.
    api.transactions.invalidateListCache();
    api.journals.invalidateListCache();
  }

  const confirmActions: InterAccountConfirmAction[] = [];

  // Selection now relies on list status, so do not reuse a cached CONFIRMED
  // row after it has been invalidated back to PROJECT in another session.
  const reportOnly = opts?.fresh !== true;
  api.transactions.invalidateListCache({ forPreview: reportOnly });
  const [listedTx, bankAccounts, accountDimensions, invoiceInfo] = await Promise.all([
    api.transactions.listAll({ reportOnly }),
    api.readonly.getBankAccounts({fresh:true}),
    api.readonly.getAccountDimensions({fresh:true}),
    api.readonly.getInvoiceInfo(),
  ]);
  const unconfirmed = await loadPendingTransactions(api, listedTx);
  if (opts?.pendingAtMatch) {
    for (const tx of unconfirmed) opts.pendingAtMatch.set(tx.id!, snapshotBankTransaction(tx));
  }
  const allTx = new Map(unconfirmed.map(tx => [tx.id!, tx]));
  const companyName = normalizeCompanyName(invoiceInfo.invoice_company_name ?? "");

  const { ownIbanToDimension, dimensionToIban, dimensionToTitle, dimensionToAccountsId, ownDimensionIds, ownIbansWithoutDimension } =
    buildBankAccountLookups(bankAccounts, accountDimensions);

  const lookups: InterAccountMatchLookups = {
    ownIbanToDimension,
    dimensionToIban,
    ownIbansWithoutDimension,
    companyName,
    companyLegalName: invoiceInfo.invoice_company_name ?? "",
    targetAccountsDimensionsId: target_accounts_dimensions_id,
  };

  // A row whose CAMT marker sig fails the checksum has an unverifiable
  // statement identity (IBAN, direction): it never takes part in automatic
  // pairing, one-sided confirms or mirror handling. Rows it would otherwise
  // have touched as an own transfer are reported for review below.
  // A row whose signed marker contradicts its stored type would be booked the
  // wrong way round (its confirm is refused), so it is held here as well,
  // before a client is written for it.
  const typeConflicts = unconfirmed.filter(tx => storedTypeContradictsMarker(tx) && !hasUnverifiableCamtMarker(tx));
  const pairable = unconfirmed.filter(tx => !hasUnverifiableCamtMarker(tx) && !storedTypeContradictsMarker(tx));

  // Rows of unknown direction stay on the outgoing side. An incoming leg here
  // needs a signed marker, because this phase deletes it: a leg proven only by
  // its stored `D` goes to phase 1b, which holds the pair or that leg.
  const outgoing = pairable.filter(tx => bankTransactionDirection(tx) !== "incoming");
  const incoming = pairable.filter(tx => signedBankTransactionDirection(tx) === "incoming");

  const matchedPairs: PairResult[] = [];
  const ambiguousPairs: AmbiguousPairResult[] = [];
  const matchedOneSided: OneSidedResult[] = [];
  const skippedAlreadyHandled: SkippedAlreadyHandledRow[] = [];
  const ambiguousRefless: AmbiguousReflessRow[] = [];
  const crossCurrencyPairs: CrossCurrencyRow[] = [];
  const errors: InterAccountErrorRow[] = [];
  const consumedTxIds = new Set<number>();
  const blockedOneSidedTxIds = new Set<number>();
  const deleteProposedMirrors = input.deleteProposedMirrors === true;
  const keepIncoming = input.keepSide === "incoming";
  const mirrorDeleteActions: InterAccountMirrorDeleteAction[] = [];

  function finish(companyClientsId: number | null): InterAccountMatchResult {
    const planCommandProjections = buildInterAccountPlanCommandProjections(confirmActions, companyClientsId, mirrorDeleteActions);
    const normalizedArgs = stripUndefinedDeep({ max_date_gap: maxGap, target_accounts_dimensions_id,
      ...(deleteProposedMirrors ? { delete_proposed_mirrors: true } : {}),
      ...(keepIncoming ? { keep_side: "incoming" } : {}) }) as PlanRecord;
    const fingerprint = interAccountFingerprint({ normalizedArgs, planCommandProjections, skippedAlreadyHandled,
      ambiguousPairs, ambiguousRefless, crossCurrencyPairs });
    const companyLegalName = (invoiceInfo.invoice_company_name ?? "").trim();
    const warnings = companyLegalName && !sameCompanyIdentity(companyLegalName, companyLegalName)
      ? ["Company name has no legal form; own-transfer detection relies on IBANs only."] : [];
    return { totalUnconfirmed: unconfirmed.length, invoiceInfo, dimensionToIban, dimensionToTitle,
      dimensionToAccountsId, matchedPairs, matchedOneSided, ambiguousPairs, skippedAlreadyHandled,
      ambiguousRefless, crossCurrencyPairs, errors, confirmActions,
      ...(deleteProposedMirrors ? { mirrorDeleteActions } : {}), companyClientsId, normalizedArgs,
      fingerprint, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  // With no pending bank rows there is nothing to pair, deduplicate or confirm.
  if (unconfirmed.length === 0) return finish(null);

  // Load one BookingGuard snapshot of existing confirmed inter-account journals.
  const guard = await BookingGuard.load(api, { ownDimensionIds, reportOnly });
  if (opts?.ledgerAtMatch) Object.assign(opts.ledgerAtMatch, { journals: guard.journals, rows: listedTx });

  const DAY_MS = 86_400_000;

  /** The listed row of a leg's own account that `journalId` registers under another bank reference: an equal transfer from or to that account, not this one. */
  function otherRowRegisteredBy(journalId: number, legs: readonly Transaction[]): { row_id: number; leg_id: number } | undefined {
    const journal = guard.journals.find(j => j.id === journalId);
    if (journal?.operation_type !== "TRANSACTION" || journal.operations_id == null) return undefined;
    const row = listedTx.find(candidate => candidate.id === journal.operations_id);
    const leg = row && legs.find(candidate => candidate.id !== row.id &&
      differentSourceReference(transactionSourceReferenceIdentity(candidate), transactionSourceReferenceIdentity(row)));
    return leg ? { row_id: row.id!, leg_id: leg.id! } : undefined;
  }

  /** The nearest unnumbered journal of `journalIds` within `maxGapDays` of the row that no other waiting row of its account was matched to. */
  function freeBookingOf(row: Transaction, journalIds: readonly number[], maxGapDays: number): number | undefined {
    const distance = (journal: Journal) => Math.abs(toUtcDay(journal.effective_date) - toUtcDay(row.date)) / DAY_MS;
    return guard.journals.filter(journal => journalIds.includes(journal.id!) && normalizeReference(journal.document_number) === "" &&
      distance(journal) <= maxGapDays && !skippedAlreadyHandled.some(handled => handled.existing_journal_id === journal.id &&
        allTx.get(handled.transaction_id)?.accounts_dimensions_id === row.accounts_dimensions_id))
      .sort((a, b) => distance(a) - distance(b))[0]?.id;
  }

  /**
   * B1: a journal labelled with either leg's bank reference decides first (the
   * booking when it alone moves the transfer, else review); with no Lane B
   * answer, a journal moving the transfer under another label is a review too,
   * never a distinct transfer to book beside it.
   */
  function resolveExistingJournal(
    tx: Transaction, targetDim: number, amount: number, maxGapDays: number, consume: boolean, counterpart?: Transaction,
  ): TransferResolution {
    const claim = transferReferenceClaim(counterpart ? [tx, counterpart] : [tx], guard.journals, tx, targetDim, amount);
    if (claim !== undefined) return claim;
    const resolve = (consumeJournal: boolean) => resolveWithReferences(transferReferencesOf(tx, guard.journals), (reference, consumeNow) => resolveTransfer(
      guard,
      { sourceDim: tx.accounts_dimensions_id, targetDim, amount, date: tx.date, maxGapDays, reference },
      tx, consumeNow,
    ), consumeJournal);
    const probe = resolve(false);
    if (probe.status === "matched" && probe.pool === "snapshot" && probe.matched_on !== "reference") {
      // Not consumed: the journal stays free for its own transfer's other row.
      const other = otherRowRegisteredBy(probe.journal_id, counterpart ? [tx, counterpart] : [tx]);
      if (other) {
        // Each waiting row may have its own booking: a journal made from the other account's side.
        const near = nearbyTransferJournals(guard.journals, tx, targetDim, amount, journal => registersRowOn(journal.id!, [tx.accounts_dimensions_id]));
        const counterNear = counterpart ? nearbyTransferJournals(guard.journals, counterpart, tx.accounts_dimensions_id, amount,
          journal => registersRowOn(journal.id!, [counterpart.accounts_dimensions_id])) : [];
        const booking = freeBookingOf(tx, near, maxGapDays);
        const counterBooking = counterpart ? freeBookingOf(counterpart, counterNear, maxGapDays) : undefined;
        if (booking !== undefined && (!counterpart || counterBooking !== undefined)) {
          return { status: "matched", journal_id: booking, matched_on: "refless", pool: "snapshot",
            ...(counterBooking !== undefined ? { counterpart_journal_id: counterBooking } : {}) };
        }
        return { status: "uncovered", kind: "registers_other_row", journal_id: probe.journal_id, ...other,
          journal_ids: [...new Set([...near, ...counterNear])].filter(id => id !== probe.journal_id) };
      }
    }
    const resolution = consume ? resolve(true) : probe;
    if (resolution.status !== "none") return resolution;
    const day = toUtcDay(tx.date);
    const otherLabelled = otherLabelledTransferJournals(guard.journals, tx, targetDim, amount,
      day - maxGapDays * DAY_MS, day + maxGapDays * DAY_MS);
    return otherLabelled.length > 0 ? { status: "uncovered", kind: "moves_transfer_other_label", journal_ids: otherLabelled } : resolution;
  }

  const wideLegQuery = (tx: Transaction, targetDim: number, amount: number, date: string, consume: boolean) =>
    resolveWithReferences(transferReferencesOf(tx, guard.journals), (reference, consumeNow) => resolveTransfer(
      guard, { sourceDim: tx.accounts_dimensions_id, targetDim, amount, date, maxGapDays: RECONCILE_WIDE_LEG_EXACT_DATE_GAP_DAYS, reference }, tx, consumeNow,
    ), consume);

  /** True when `journalId` registers a listed bank row of one of `dims`: that
   * row's own booking (a separate transfer from that account), never a pending
   * row's other leg. */
  function registersRowOn(journalId: number, dims: readonly number[]): boolean {
    const journal = guard.journals.find(j => j.id === journalId);
    if (journal?.operation_type !== "TRANSACTION" || journal.operations_id == null) return false;
    const row = listedTx.find(candidate => candidate.id === journal.operations_id);
    return row !== undefined && dims.includes(row.accounts_dimensions_id);
  }

  /** Existing-journal check for a pair whose legs are further apart than
   * max_date_gap: only journals dated from max_date_gap before the earlier leg
   * to max_date_gap after the later one count (nearest the outgoing leg first),
   * and a journal registering a row of either leg's own account is skipped. */
  function resolveWidePairJournal(txOut: Transaction, txIn: Transaction, amount: number): TransferResolution {
    const claim = transferReferenceClaim([txOut, txIn], guard.journals, txOut, txIn.accounts_dimensions_id, amount);
    if (claim !== undefined) return claim;
    const outDay = toUtcDay(txOut.date);
    const inDay = toUtcDay(txIn.date);
    const days: number[] = [];
    for (let day = Math.min(outDay, inDay) - maxGap * DAY_MS; day <= Math.max(outDay, inDay) + maxGap * DAY_MS; day += DAY_MS) {
      days.push(day);
    }
    days.sort((a, b) => Math.abs(a - outDay) - Math.abs(b - outDay) || a - b);
    const legDims = [txOut.accounts_dimensions_id, txIn.accounts_dimensions_id];
    for (const day of days) {
      const date = new Date(day).toISOString().slice(0, 10);
      const probe = wideLegQuery(txOut, txIn.accounts_dimensions_id, amount, date, false);
      if (probe.status === "none") continue;
      if ((probe.status === "uncovered" || (probe.status === "matched" && probe.pool === "snapshot")) &&
        registersRowOn(probe.journal_id, legDims)) continue;
      return probe.status === "matched" ? wideLegQuery(txOut, txIn.accounts_dimensions_id, amount, date, true) : probe;
    }
    const otherLabelled = otherLabelledTransferJournals(guard.journals, txOut, txIn.accounts_dimensions_id, amount,
      Math.min(outDay, inDay) - maxGap * DAY_MS, Math.max(outDay, inDay) + maxGap * DAY_MS);
    return otherLabelled.length > 0 ? { status: "uncovered", kind: "moves_transfer_other_label", journal_ids: otherLabelled } : { status: "none" };
  }

  /** Two rows booked by two journals belong to two equal transfers, so the owner checks the count. */
  const handledPairReason = (resolution: { journal_id: number; counterpart_journal_id?: number }): string =>
    resolution.counterpart_journal_id === undefined || resolution.counterpart_journal_id === resolution.journal_id ? "Already journalized"
      : `Already journalized: the two rows of this pair match two different journals (#${resolution.journal_id}, #${resolution.counterpart_journal_id}) of equal transfers, so ${COUNT_EQUAL_TRANSFERS}`;

  /** Review reason for an `uncovered` row, by why its journal(s) do not settle it. */
  function uncoveredReason(resolution: Extract<TransferResolution, { status: "uncovered" }>, amount: number, sourceTitle: string, targetTitle: string): string {
    if (resolution.kind === "does_not_move") {
      return `Journal #${resolution.journal_id} matches this transfer's reference or key, but it does not move ${amount} EUR between ${sourceTitle} and ${targetTitle} in this row's direction, so it is not this row's booking. Check the bank statement and the journal, then correct the journal or confirm one row of the transfer inline, never both legs.`;
    }
    if (resolution.kind === "registers_other_row" && resolution.journal_ids.length > 0) {
      return `Journal #${resolution.journal_id} books bank row ${resolution.row_id} of the same account as transaction ${resolution.leg_id}, under another bank reference. Journal(s) ${resolution.journal_ids.map(id => `#${id}`).join(", ")} also move ${amount} EUR between ${sourceTitle} and ${targetTitle} in this direction within ${DUPLICATE_SCAN_WINDOW_DAYS} days, so transaction ${resolution.leg_id} may already be booked from the other account's side. Compare both bank statements and count the equal transfers. If a listed journal is this movement, book nothing and delete the waiting row after the owner approves. Only if the statements show one more transfer than the journals book, confirm one row of it inline after the owner approves, never both legs.`;
    }
    if (resolution.kind === "registers_other_row") {
      return `Journal #${resolution.journal_id} books bank row ${resolution.row_id} of the same account as transaction ${resolution.leg_id}, and the two rows carry different bank references: transaction ${resolution.leg_id} looks like a second, equal transfer of ${amount} EUR between ${sourceTitle} and ${targetTitle} that is not booked yet. Compare both bank statements. If it is, confirm one row of it inline after the owner approves, never both legs. Only if it is a copy of row ${resolution.row_id}, delete it after the owner approves.`;
    }
    const ids = resolution.journal_ids.map(id => `#${id}`).join(", ");
    const claim = resolution.kind === "moves_transfer_other_label"
      ? `Journal(s) ${ids} already move ${amount} EUR between ${sourceTitle} and ${targetTitle} in this row's direction under a document number no imported leg carries (possibly this transfer booked from the other account's side)`
      : `Journal(s) ${ids} carry this transfer's bank reference (more than one journal, or one not yet registered), so this transfer may already be booked`;
    return `${claim}. Do not confirm the row: if one of them is this movement, nothing is left to book (register it if it is still a draft, correct any duplicate journal) and delete the PROJECT row(s) after the owner approves. Only if the owner confirms it is a separate transfer, confirm one row of it inline, never both legs.`;
  }

  function recordInterAccountJournal(
    sourceDim: number | undefined, targetDim: number | undefined,
    amount: number, date: string, journalId: number | undefined, referenceNumber?: string | null,
  ): void {
    if (sourceDim === undefined || targetDim === undefined) return;
    guard.recordInterAccount(
      { sourceDim, targetDim, amount, date, reference: referenceNumber },
      journalId,
    );
  }

  let companyClientsIdResolved = false;
  let resolvedCompanyClientsId: number | null = null;
  async function resolveCompanyClientsId(): Promise<number | null> {
    if (companyClientsIdResolved) return resolvedCompanyClientsId;
    companyClientsIdResolved = true;
    if (companyName) {
      const clients = (await api.clients.findByName(invoiceInfo.invoice_company_name ?? "")).filter(isLiveClient);
      const exact = clients.find(c => normalizeCompanyName(c.name) === companyName);
      resolvedCompanyClientsId = exact?.id ?? null;
    }
    return resolvedCompanyClientsId;
  }

  const oneSidedInferenceCache = new Map<number, OneSidedInference>();

  for (const tx of unconfirmed) {
    if (!tx.id || !hasUnverifiableCamtMarker(tx)) continue;
    const claim = unverifiedMarkerTransferClaim(tx, lookups);
    if (!claim) continue;
    const claimedTargets = claim.targetDimension !== undefined ? [claim.targetDimension] : claim.ambiguousTargetDimensions ?? [];
    ambiguousRefless.push({
      transaction_ids: [tx.id], amount: tx.amount, date: tx.date,
      source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
      target_account: claimedTargets.length > 0
        ? claimedTargets.map(d => dimensionToTitle.get(d) ?? `dim:${d}`).join(" / ")
        : claim.unbookableOwnIban ?? "",
      code: "camt_marker_unverified",
      reason: `Transaction ${tx.id} looks like an own-account transfer, but its CAMT statement marker fails the signature check, so its statement identity (counterparty IBAN, direction) cannot be verified. It is excluded from automatic matching; check the bank statement and resolve it manually.` +
        (legacyTruncatedCamtMarkerHint(tx) ? ` ${legacyTruncatedCamtMarkerHint(tx)}` : ""),
    });
  }

  // The rows that may be the other leg of a contradicting row wait with it: they are neither paired nor booked alone.
  const mayBeOtherLeg = (row: Transaction, other: Transaction): boolean => {
    if (other.id === row.id || other.accounts_dimensions_id === row.accounts_dimensions_id) return false;
    const direction = signedBankTransactionDirection(row);
    if (signedBankTransactionDirection(other) === direction) return false;
    const [out, inc] = direction === "outgoing" ? [row, other] : [other, row];
    if (evaluateTransferPair(out, inc, lookups, DUPLICATE_SCAN_WINDOW_DAYS).kind === "admitted") return true;
    const claim = inferOneSidedTransfer(other, lookups, oneSidedInferenceCache);
    if (claim.targetDimension !== row.accounts_dimensions_id && !claim.ambiguousTargetDimensions?.includes(row.accounts_dimensions_id)) return false;
    const reciprocalIbans = [claim, inferOneSidedTransfer(row, lookups, oneSidedInferenceCache)]
      .every(side => side.reasons.includes("counterparty_iban_is_own_account"));
    return possibleFeePair(out, inc, DUPLICATE_SCAN_WINDOW_DAYS) !== undefined ||
      possibleFeePair(out, inc, maxGap, reciprocalIbans) !== undefined ||
      sameAmountToTheCent(comparableTransactionAmount(out), comparableTransactionAmount(inc)) &&
      Math.abs(toUtcDay(out.date) - toUtcDay(inc.date)) / DAY_MS <= DUPLICATE_SCAN_WINDOW_DAYS;
  };
  for (const tx of typeConflicts) {
    if (!tx.id) continue;
    const claim = unverifiedMarkerTransferClaim(tx, lookups);
    const otherLegs = unconfirmed.filter(other => other.id && mayBeOtherLeg(tx, other));
    if (!claim && otherLegs.length === 0) continue;
    for (const other of otherLegs) consumedTxIds.add(other.id!);
    const targets = claim?.targetDimension !== undefined ? [claim.targetDimension]
      : claim?.ambiguousTargetDimensions ?? [...new Set(otherLegs.map(other => other.accounts_dimensions_id))];
    ambiguousRefless.push({
      transaction_ids: [tx.id, ...otherLegs.map(other => other.id!)], amount: tx.amount, date: tx.date,
      source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
      target_account: targets.length > 0
        ? targets.map(d => dimensionToTitle.get(d) ?? `dim:${d}`).join(" / ") : claim?.unbookableOwnIban ?? claim?.selfIban ?? "",
      code: "transfer_direction_type_conflict",
      reason: `${DIRECTION_TYPE_CONFLICT}: transaction ${tx.id} looks like an own-account transfer, but ${DIRECTION_TYPE_CONFLICT_REASON}. `
        + (otherLegs.length > 0 ? `Transaction(s) ${otherLegs.map(other => other.id).join(", ")} may be its other side and wait with it. ` : "")
        + DIRECTION_TYPE_CONFLICT_NEXT_ACTION,
    });
  }

  // A pair held back from both pair matching and one-sided booking (booking
  // each leg one-sided would double-book it) is reported, never dropped silently.
  function reportBlockedPair(
    out: Transaction, inc: Transaction, confidence: number,
    code: "counterpart_lacks_own_origin" | "conflicting_transfer_amounts",
  ): void {
    blockedOneSidedTxIds.add(out.id!);
    blockedOneSidedTxIds.add(inc.id!);
    ambiguousPairs.push({
      outgoing_transaction_id: out.id!,
      amount: out.amount,
      date_out: out.date,
      from_dimension_id: out.accounts_dimensions_id,
      candidate_incoming_transaction_ids: [inc.id!],
      candidate_incoming_dimension_ids: [inc.accounts_dimensions_id],
      confidence,
      code,
      reason: code === "counterpart_lacks_own_origin"
        ? `Transactions ${out.id} and ${inc.id} may be related, but the account details do not establish both sides of an own-account transfer. Check both statements before booking either row.`
        : `Transactions ${out.id} and ${inc.id} point at each other's account, but their EUR amount evidence is missing or conflicting, so they cannot be booked as one transfer automatically. Each foreign leg needs an explicit base amount agreeing with its currency rate when provided. Check the bank statements and book the transfer once at the correct EUR amount.`,
    });
  }

  // Reserve contradictory rows and their plausible mirrors before any greedy
  // match. Otherwise the other leg alone can still book the same transfer.
  for (const { tx, selfIban, mirrors } of sourceIbanConflicts(pairable, lookups, oneSidedInferenceCache, maxGap)) {
    consumedTxIds.add(tx.id!);
    for (const { other, confidence } of mirrors) {
      consumedTxIds.add(other.id!);
      const [out, inc] = bankTransactionDirection(tx) === "incoming" || bankTransactionDirection(other) === "outgoing"
        ? [other, tx] : [tx, other];
      reportBlockedPair(out, inc, confidence, "counterpart_lacks_own_origin");
    }
    if (!mirrors.length) ambiguousRefless.push({
      transaction_ids: [tx.id!], amount: tx.amount, date: tx.date,
      source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
      target_account: selfIban, code: "source_iban_conflict",
      reason: "The counterparty IBAN identifies only the source account. Check the statement and correct the account details before reconciling.",
    });
  }

  // Plan §5, the incoming side: an LHV MCP credit with more than one plausible
  // outgoing counterpart (e.g. two equal Wise debits to the account) cannot
  // be paired either; each of those outgoing rows goes to review.
  const lhvIncomingCounterparts = new Map<number, number>();
  for (const txIn of incoming) {
    if (!txIn.id || !isLhvMcpStatementRow(txIn)) continue;
    lhvIncomingCounterparts.set(txIn.id, outgoing.filter(txOut =>
      txOut.id && evaluateTransferPair(txOut, txIn, lookups, maxGap).kind === "admitted").length);
  }
  // Reserve every plausible mirror of an ambiguous MCP debit before pairing.
  // Otherwise a competing debit can consume one, making the rest look unique.
  const ambiguousLhvDebitByMirror = new Map<number, number>();
  for (const txOut of outgoing) {
    if (!txOut.id || !isLhvMcpStatementRow(txOut)) continue;
    const mirrors = incoming.filter(txIn =>
      txIn.id && evaluateTransferPair(txOut, txIn, lookups, maxGap).kind === "admitted");
    if (mirrors.length > 1) {
      for (const mirror of mirrors) ambiguousLhvDebitByMirror.set(mirror.id!, txOut.id);
    }
  }

  // --- Phase 1: C↔D pair matching ---
  // Select against the full snapshot. Consuming even a single incoming row
  // during selection can hide a later instruction conflict or a tie.
  // `dateGap` is max_date_gap, or (no candidate within it) the calendar gap
  // of legs at most WIDE_PAIR_MAX_BUSINESS_DAYS business days apart.
  type PairChoice = { confidence: number; reasons: string[]; comparableAmount: number; dateGap?: number };
  const choices: Array<{ txOut: Transaction; bestCandidate: PairChoice & { txIn: Transaction } }> = [];
  // Confirmed row id → the date gap its pair was admitted with (execute re-checks with it).
  const pairDateGaps = new Map<number, number>();
  const incomingClaims = new Map<number, number>();
  for (let i = 0; i < outgoing.length; i++) {
    const txOut = outgoing[i]!;
    if (!txOut.id || consumedTxIds.has(txOut.id)) continue;
    await reportProgress(i, outgoing.length);

    let candidates: Array<PairChoice & { txIn: Transaction }> = [];

    for (const txIn of incoming) {
      if (!txIn.id || consumedTxIds.has(txIn.id)) continue;

      const dateGap = transferPairDateAllowance(txOut, txIn, maxGap, DUPLICATE_SCAN_WINDOW_DAYS);
      const evaluation = evaluateTransferPair(txOut, txIn, lookups, dateGap);
      // A leg beyond max_date_gap only pairs when admitted; anything else is
      // left to the one-sided wide-window check, which holds it for review.
      if (dateGap > maxGap && evaluation.kind !== "admitted") continue;
      if (evaluation.kind === "conflicting_amounts") {
        const txOutOneSided = inferOneSidedTransfer(txOut, lookups, oneSidedInferenceCache);
        const txInOneSided = inferOneSidedTransfer(txIn, lookups, oneSidedInferenceCache);
        const mutuallyConsistentOneSidedTargets =
          txOutOneSided.targetDimension === txIn.accounts_dimensions_id &&
          txInOneSided.targetDimension === txOut.accounts_dimensions_id;
        if (mutuallyConsistentOneSidedTargets) {
          reportBlockedPair(txOut, txIn, evaluation.confidence, "conflicting_transfer_amounts");
        }
        continue;
      }
      if (evaluation.kind !== "admitted") continue;

      candidates.push({
        txIn,
        confidence: evaluation.confidence,
        reasons: dateGap > maxGap
          ? [...evaluation.reasons, `business_day_gap_${businessDaysApart(txOut.date, txIn.date)}`]
          : evaluation.reasons,
        comparableAmount: evaluation.comparableAmount,
        ...(dateGap > maxGap ? { dateGap } : {}),
      });
    }

    if (candidates.length === 0) continue;

    // Candidates within max_date_gap decide as before. Only without one may a
    // leg further away pair, and only when it is the sole such candidate.
    const inWindow = candidates.filter(candidate => candidate.dateGap === undefined);
    if (inWindow.length > 0) {
      candidates = inWindow;
    } else if (candidates.length > 1) {
      ambiguousPairs.push({
        outgoing_transaction_id: txOut.id,
        amount: txOut.amount,
        date_out: txOut.date,
        from_dimension_id: txOut.accounts_dimensions_id,
        candidate_incoming_transaction_ids: candidates.map(candidate => candidate.txIn.id!),
        candidate_incoming_dimension_ids: candidates.map(candidate => candidate.txIn.accounts_dimensions_id),
        confidence: Math.max(...candidates.map(candidate => candidate.confidence)),
        code: "transfer_leg_outside_date_gap",
        reason: `Transactions ${candidates.map(candidate => candidate.txIn.id).join(", ")} could each be the other side of transfer ${txOut.id}: same EUR amount, at most ${WIDE_PAIR_MAX_BUSINESS_DAYS} business days apart but beyond max_date_gap ${maxGap}. Check the bank statements, then ${CONFIRM_ONE_LEG_INLINE}, or confirm each separately if they are separate transfers.`,
      });
      blockedOneSidedTxIds.add(txOut.id);
      for (const candidate of candidates) blockedOneSidedTxIds.add(candidate.txIn.id!);
      continue;
    }

    candidates.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return (a.txIn.id ?? 0) - (b.txIn.id ?? 0);
    });

    const topConfidence = candidates[0]!.confidence;
    // Plan §5: an LHV MCP row carries no instruction id, so nothing can show a
    // lower-scored candidate is the real counterpart. Several plausible
    // counterparts, even with unequal scores, go to review; no one-sided fallback.
    const ambiguousLhvIncoming = candidates.filter(candidate => (lhvIncomingCounterparts.get(candidate.txIn.id!) ?? 0) > 1);
    const reserved = candidates.find(candidate => ambiguousLhvDebitByMirror.has(candidate.txIn.id!));
    if (reserved || ambiguousLhvIncoming.length > 0) {
      ambiguousPairs.push({
        outgoing_transaction_id: txOut.id,
        amount: txOut.amount,
        date_out: txOut.date,
        from_dimension_id: txOut.accounts_dimensions_id,
        candidate_incoming_transaction_ids: candidates.map(candidate => candidate.txIn.id!),
        candidate_incoming_dimension_ids: candidates.map(candidate => candidate.txIn.accounts_dimensions_id),
        confidence: topConfidence,
        code: "instruction_id_unavailable",
        reason: ambiguousLhvIncoming.length > 0
          ? `Incoming transaction ${ambiguousLhvIncoming.map(candidate => candidate.txIn.id).join(", ")} came from an LHV MCP statement, which carries no payment instruction id, and more than one outgoing transaction (${txOut.id} among them) could be its other side. Check both statements and ${CONFIRM_ONE_LEG_INLINE}.`
          : `Incoming transaction ${reserved!.txIn.id} is one of several possible mirrors of LHV MCP debit ${ambiguousLhvDebitByMirror.get(reserved!.txIn.id!)}. The statement has no payment instruction id. Check both statements and ${CONFIRM_ONE_LEG_INLINE}.`,
      });
      blockedOneSidedTxIds.add(txOut.id);
      for (const candidate of candidates) blockedOneSidedTxIds.add(candidate.txIn.id!);
      continue;
    }
    let topCandidates = candidates.filter(candidate => candidate.confidence === topConfidence);
    // Payment instruction id (LHV Refs/InstrId = the Wise reference's "/<id>"
    // suffix): identity evidence only among candidates that already pass every
    // amount/date/account guard. It breaks a same-confidence tie when exactly
    // one tied candidate carries it. If none of the top candidates is named,
    // hold both the leaders and every named candidate, even on a tie.
    const instructionId = camtInstructionIdOf(txOut);
    const instructionMatches = instructionId === undefined
      ? []
      : candidates.filter(candidate => wiseReferenceInstructionIdOf(candidate.txIn) === instructionId);
    if (instructionMatches.length > 0) {
      const tiedMatches = topCandidates.filter(candidate => instructionMatches.includes(candidate));
      if (topCandidates.length > 1 && tiedMatches.length === 1) {
        topCandidates = tiedMatches;
      } else if (tiedMatches.length === 0) {
        const named = instructionMatches.map(candidate => candidate.txIn);
        const leaders = topCandidates.map(candidate => candidate.txIn);
        const disputed = [...leaders, ...named];
        ambiguousPairs.push({
          outgoing_transaction_id: txOut.id,
          amount: txOut.amount,
          date_out: txOut.date,
          from_dimension_id: txOut.accounts_dimensions_id,
          candidate_incoming_transaction_ids: disputed.map(tx => tx.id!),
          candidate_incoming_dimension_ids: disputed.map(tx => tx.accounts_dimensions_id),
          confidence: topConfidence,
          code: "instruction_id_conflict",
          reason: `Outgoing transaction ${txOut.id} best matches incoming ${leaders.map(tx => tx.id).join(", ")}, but its payment instruction id names incoming ${named.map(tx => tx.id).join(", ")} instead (Wise reference suffix). Check both statements and ${CONFIRM_ONE_LEG_INLINE}.`,
        });
        blockedOneSidedTxIds.add(txOut.id);
        for (const tx of disputed) blockedOneSidedTxIds.add(tx.id!);
        continue;
      }
      if (topCandidates.length === 1 && instructionMatches.includes(topCandidates[0]!)) {
        topCandidates[0]!.reasons.push("instruction_id_matches_reference");
      }
    }
    if (topCandidates.length > 1) {
      const disputed = [...new Set([...topCandidates, ...instructionMatches])];
      ambiguousPairs.push({
        outgoing_transaction_id: txOut.id,
        amount: txOut.amount,
        date_out: txOut.date,
        from_dimension_id: txOut.accounts_dimensions_id,
        candidate_incoming_transaction_ids: disputed.map(candidate => candidate.txIn.id!),
        candidate_incoming_dimension_ids: disputed.map(candidate => candidate.txIn.accounts_dimensions_id),
        confidence: topConfidence,
        reason: `Multiple incoming transactions matched outgoing transaction ${txOut.id} with the same confidence ${topConfidence}.`,
      });
      blockedOneSidedTxIds.add(txOut.id);
      for (const candidate of disputed) blockedOneSidedTxIds.add(candidate.txIn.id!);
      continue;
    }

    const bestCandidate = topCandidates[0]!;
    choices.push({ txOut, bestCandidate });
    const id = bestCandidate.txIn.id!;
    incomingClaims.set(id, (incomingClaims.get(id) ?? 0) + 1);
  }

  for (const { txOut, bestCandidate } of choices) {
    if (!txOut.id) continue;
    const txIn = bestCandidate.txIn;
    if (blockedOneSidedTxIds.has(txOut.id) || blockedOneSidedTxIds.has(txIn.id!) || incomingClaims.get(txIn.id!) !== 1) {
      blockedOneSidedTxIds.add(txOut.id);
      blockedOneSidedTxIds.add(txIn.id!);
      ambiguousPairs.push({
        outgoing_transaction_id: txOut.id, amount: txOut.amount, date_out: txOut.date,
        from_dimension_id: txOut.accounts_dimensions_id, candidate_incoming_transaction_ids: [txIn.id!],
        candidate_incoming_dimension_ids: [txIn.accounts_dimensions_id], confidence: bestCandidate.confidence,
        reason: "A transaction in this pair has competing matches or conflicting evidence. Check both statements before booking either row.",
      });
      continue;
    }

    const fromTitle = dimensionToTitle.get(txOut.accounts_dimensions_id) ?? `dim:${txOut.accounts_dimensions_id}`;
    const toTitle = dimensionToTitle.get(txIn.accounts_dimensions_id) ?? `dim:${txIn.accounts_dimensions_id}`;

    const pairGap = bestCandidate.dateGap ?? maxGap;
    const resolution = bestCandidate.dateGap !== undefined
      ? resolveWidePairJournal(txOut, txIn, bestCandidate.comparableAmount)
      : resolveExistingJournal(txOut, txIn.accounts_dimensions_id, bestCandidate.comparableAmount, maxGap, true, txIn);
    if (resolution.status === "matched") {
      consumedTxIds.add(txOut.id);
      consumedTxIds.add(txIn.id!);
      skippedAlreadyHandled.push(
        { transaction_id: txOut.id, amount: txOut.amount, date: txOut.date, source_account: dimensionToTitle.get(txOut.accounts_dimensions_id) ?? "", existing_journal_id: resolution.journal_id, reason: handledPairReason(resolution) },
        { transaction_id: txIn.id!, amount: txIn.amount, date: txIn.date, source_account: dimensionToTitle.get(txIn.accounts_dimensions_id) ?? "", existing_journal_id: resolution.counterpart_journal_id ?? resolution.journal_id, reason: handledPairReason(resolution) },
      );
      continue;
    }
    if (resolution.status === "ambiguous_refless" || resolution.status === "uncovered") {
      consumedTxIds.add(txOut.id);
      consumedTxIds.add(txIn.id!);
      ambiguousRefless.push({
        transaction_ids: [txOut.id, txIn.id!], amount: txOut.amount, date: txOut.date,
        source_account: fromTitle, target_account: toTitle,
        reason: resolution.status === "uncovered" ? uncoveredReason(resolution, bestCandidate.comparableAmount, fromTitle, toTitle) : SAME_KEY_JOURNAL_TAKEN_REASON,
      });
      continue;
    }

    consumedTxIds.add(txOut.id);
    consumedTxIds.add(txIn.id!);

    if (requiresCurrencyReview(txOut, txIn)) {
      crossCurrencyPairs.push({
        transaction_ids: [txOut.id, txIn.id!],
        amount_out: txOut.amount, amount_in: txIn.amount, date: txOut.date,
        source_account: fromTitle, target_account: toTitle,
        reason: currencyReviewReason,
      });
      continue;
    }

    // #11 keep_side "incoming": confirm the incoming leg against the sending
    // account and delete the outgoing one — only when the incoming leg's CAMT
    // marker proves it is money in (checksum-verified CRDT); else review.
    if (keepIncoming && verifiedCamtDirection(txIn) !== "incoming") {
      consumedTxIds.delete(txOut.id);
      consumedTxIds.delete(txIn.id!);
      ambiguousPairs.push({
        outgoing_transaction_id: txOut.id,
        amount: txOut.amount,
        date_out: txOut.date,
        from_dimension_id: txOut.accounts_dimensions_id,
        candidate_incoming_transaction_ids: [txIn.id!],
        candidate_incoming_dimension_ids: [txIn.accounts_dimensions_id],
        confidence: bestCandidate.confidence,
        code: "direction_unresolved",
        reason: `keep_side "incoming" needs a checksum-verified incoming CAMT marker on transaction ${txIn.id}; without it the incoming leg cannot be confirmed safely. Re-run with keep_side "outgoing" or ${CONFIRM_ONE_LEG_INLINE}.`,
      });
      blockedOneSidedTxIds.add(txOut.id);
      blockedOneSidedTxIds.add(txIn.id!);
      continue;
    }
    if (keepIncoming) {
      matchedPairs.push({
        outgoing_transaction_id: txOut.id, incoming_transaction_id: txIn.id!,
        amount: txOut.amount, date_out: txOut.date, date_in: txIn.date,
        from_account: fromTitle, to_account: toTitle,
        from_dimension_id: txOut.accounts_dimensions_id, to_dimension_id: txIn.accounts_dimensions_id,
        description_out: txOut.description ?? undefined, description_in: txIn.description ?? undefined,
        confidence: bestCandidate.confidence, match_reasons: bestCandidate.reasons,
        status: "would_confirm", incoming_action: "would_confirm", outgoing_action: "would_delete_duplicate", kept_side: "incoming",
      });
      confirmActions.push({
        confirmedTxId: txIn.id!,
        confirmedClientsId: txIn.clients_id ?? null,
        confirmedNominalAmount: txIn.amount,
        confirmedCurrency: transactionCurrency(txIn),
        targetDimensionId: txOut.accounts_dimensions_id,
        distributionAmount: bestCandidate.comparableAmount,
        deleteTxId: txOut.id,
        auditSummary: `Confirmed inter-account incoming ${bestCandidate.comparableAmount} EUR (${fromTitle} -> ${toTitle})`,
        auditDetails: { amount: txIn.amount, date: txIn.date, paired_outgoing_id: txOut.id, kept_side: "incoming" },
        deleteAuditSummary: `Deleted duplicate outgoing row ${txOut.id} after confirming incoming ${txIn.id} (${fromTitle} -> ${toTitle})`,
        deleteAuditDetails: { amount: txOut.amount, date: txOut.date, paired_incoming_id: txIn.id },
      });
      pairDateGaps.set(txIn.id!, pairGap);
      recordInterAccountJournal(
        txOut.accounts_dimensions_id, txIn.accounts_dimensions_id, bestCandidate.comparableAmount, txOut.date,
        undefined, transferReferenceOf(txOut, guard.journals),
      );
      if (txIn.clients_id == null) await resolveCompanyClientsId();
      continue;
    }
    matchedPairs.push({
      outgoing_transaction_id: txOut.id, incoming_transaction_id: txIn.id!,
      amount: txOut.amount, date_out: txOut.date, date_in: txIn.date,
      from_account: fromTitle, to_account: toTitle,
      from_dimension_id: txOut.accounts_dimensions_id, to_dimension_id: txIn.accounts_dimensions_id,
      description_out: txOut.description ?? undefined, description_in: txIn.description ?? undefined,
      confidence: bestCandidate.confidence, match_reasons: bestCandidate.reasons,
      status: "would_confirm", incoming_action: "would_delete_duplicate",
    });
    confirmActions.push({
      confirmedTxId: txOut.id,
      confirmedClientsId: txOut.clients_id ?? null,
      confirmedNominalAmount: txOut.amount,
      confirmedCurrency: transactionCurrency(txOut),
      targetDimensionId: txIn.accounts_dimensions_id,
      // Base EUR (H10, af62766): the same unit the BookingGuard key and the
      // one-sided confirms use. Equal to the nominal for plain EUR rows.
      distributionAmount: bestCandidate.comparableAmount,
      deleteTxId: txIn.id!,
      auditSummary: `Confirmed inter-account outgoing ${bestCandidate.comparableAmount} EUR (${fromTitle} -> ${toTitle})`,
      auditDetails: { amount: txOut.amount, date: txOut.date, paired_incoming_id: txIn.id },
      deleteAuditSummary: `Deleted duplicate incoming row ${txIn.id} after confirming outgoing ${txOut.id} (${fromTitle} -> ${toTitle})`,
      deleteAuditDetails: { amount: txIn.amount, date: txIn.date, paired_outgoing_id: txOut.id },
    });
    pairDateGaps.set(txOut.id, pairGap);
    recordInterAccountJournal(
      txOut.accounts_dimensions_id, txIn.accounts_dimensions_id, bestCandidate.comparableAmount, txOut.date,
      undefined, transferReferenceOf(txOut, guard.journals),
    );
    if (txOut.clients_id == null) await resolveCompanyClientsId();
  }

  // --- Phase 1b: reciprocal pairs with strong mutual target evidence ---
  // Pairs phase 1 did not take, whatever their stored types: an unsigned pair
  // must reach the direction check below, never a one-sided confirm.
  const phaseOneRemaining = pairable.filter(
    tx => tx.id && !consumedTxIds.has(tx.id) && !blockedOneSidedTxIds.has(tx.id),
  );

  // These comparisons are symmetric. Collect each selected edge once and
  // check both endpoints for competing choices before consuming either.
  type ReciprocalChoice = PairChoice & { counterpart: Transaction };
  const reciprocalChoices = new Map<string, { tx: Transaction; bestCandidate: ReciprocalChoice }>();
  const reciprocalClaims = new Map<number, number>();
  for (const tx of phaseOneRemaining) {
    if (!tx.id) continue;

    const txInference = inferOneSidedTransfer(tx, lookups, oneSidedInferenceCache);
    if (txInference.confidence < 50 || !txInference.targetDimension) continue;

    const candidates: ReciprocalChoice[] = [];

    for (const other of phaseOneRemaining) {
      if (!other.id || other.id === tx.id) continue;
      if (isCamtCounterpartyIbanOmitted(tx) || isCamtCounterpartyIbanOmitted(other)) continue;
      if (other.accounts_dimensions_id !== txInference.targetDimension) continue;

      const otherInference = inferOneSidedTransfer(other, lookups, oneSidedInferenceCache);
      if (otherInference.confidence < 50 || otherInference.targetDimension !== tx.accounts_dimensions_id) continue;

      const reciprocalEvidence = getReciprocalTargetEvidence(tx, other, txInference, otherInference, dimensionToIban);
      if (!reciprocalEvidence) continue;

      const compatibility = getTransferPairCompatibility(tx, other, maxGap);
      if (!compatibility) continue;

      if (compatibility.conflictingComparableAmounts) {
        if (tx.id < other.id) reportBlockedPair(tx, other, compatibility.confidence, "conflicting_transfer_amounts");
        continue;
      }

      candidates.push({
        counterpart: other,
        confidence: Math.min(compatibility.confidence + reciprocalEvidence.confidenceBonus, 100),
        reasons: [...compatibility.reasons, ...reciprocalEvidence.reasons],
        comparableAmount: compatibility.txAComparableAmount,
      });
    }

    if (candidates.length === 0) continue;

    candidates.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return (a.counterpart.id ?? 0) - (b.counterpart.id ?? 0);
    });

    const topConfidence = candidates[0]!.confidence;
    const topCandidates = candidates.filter(candidate => candidate.confidence === topConfidence);
    if (topCandidates.length > 1) {
      ambiguousPairs.push({
        outgoing_transaction_id: tx.id,
        amount: tx.amount,
        date_out: tx.date,
        from_dimension_id: tx.accounts_dimensions_id,
        candidate_incoming_transaction_ids: topCandidates.map(candidate => candidate.counterpart.id!),
        candidate_incoming_dimension_ids: topCandidates.map(candidate => candidate.counterpart.accounts_dimensions_id),
        confidence: topConfidence,
        reason: `Multiple reciprocal own-account candidates matched transaction ${tx.id} with confidence ${topConfidence}.`,
      });
      blockedOneSidedTxIds.add(tx.id);
      for (const candidate of topCandidates) blockedOneSidedTxIds.add(candidate.counterpart.id!);
      continue;
    }

    const bestCandidate = topCandidates[0]!;
    const otherId = bestCandidate.counterpart.id!;
    const key = `${Math.min(tx.id, otherId)}:${Math.max(tx.id, otherId)}`;
    if (reciprocalChoices.has(key)) continue;
    reciprocalChoices.set(key, { tx, bestCandidate });
    for (const id of [tx.id, otherId]) reciprocalClaims.set(id, (reciprocalClaims.get(id) ?? 0) + 1);
  }

  for (const { tx, bestCandidate } of reciprocalChoices.values()) {
    const reciprocal = bestCandidate.counterpart;
    if (!tx.id || !reciprocal.id) continue;
    if ([tx.id, reciprocal.id].some(id => blockedOneSidedTxIds.has(id) || reciprocalClaims.get(id) !== 1)) {
      if (!blockedOneSidedTxIds.has(tx.id) || !blockedOneSidedTxIds.has(reciprocal.id)) {
        ambiguousPairs.push({
          outgoing_transaction_id: tx.id, amount: tx.amount, date_out: tx.date,
          from_dimension_id: tx.accounts_dimensions_id, candidate_incoming_transaction_ids: [reciprocal.id],
          candidate_incoming_dimension_ids: [reciprocal.accounts_dimensions_id], confidence: bestCandidate.confidence,
          reason: "A transaction in this reciprocal pair has competing matches or conflicting evidence. Check both statements before booking either row.",
        });
      }
      blockedOneSidedTxIds.add(tx.id);
      blockedOneSidedTxIds.add(reciprocal.id);
      continue;
    }

    // The stored type is no proof of which account the money left (older rows
    // may carry a wrong one). Confirming the wrong leg books the transfer reversed (the
    // confirmed row's own account becomes the source). Only a signed importer
    // marker proving "outgoing" on exactly one leg settles it; anything else is
    // a human decision, independent of listing order. (The
    // signed marker is the whole proof; `type === "C"` only refuses a leg whose
    // stored type contradicts it.)
    const txProvenOutgoing = signedBankTransactionDirection(tx) === "outgoing" && tx.type === "C";
    const reciprocalProvenOutgoing = signedBankTransactionDirection(reciprocal) === "outgoing" && reciprocal.type === "C";
    if (txProvenOutgoing === reciprocalProvenOutgoing) {
      ambiguousPairs.push({
        outgoing_transaction_id: tx.id,
        amount: tx.amount,
        date_out: tx.date,
        from_dimension_id: tx.accounts_dimensions_id,
        candidate_incoming_transaction_ids: [reciprocal.id],
        candidate_incoming_dimension_ids: [reciprocal.accounts_dimensions_id],
        confidence: bestCandidate.confidence,
        code: "direction_unresolved",
        reason: `Transactions ${tx.id} and ${reciprocal.id} look like the two legs of one own-account transfer, but no single leg has a signed outgoing statement marker (the stored row type alone does not prove it: older rows may carry a wrong one), so which account the money left cannot be determined. After the owner confirms it from the bank statements, confirm that leg against the other bank account and delete the mirror row, each only with explicit approval.`,
      });
      blockedOneSidedTxIds.add(tx.id);
      blockedOneSidedTxIds.add(reciprocal.id);
      continue;
    }
    const source = txProvenOutgoing ? tx : reciprocal;
    const counterpart = txProvenOutgoing ? reciprocal : tx;
    if (!hasTransferPairOriginEvidence(counterpart, source, lookups)) {
      // Not a deletable mirror, yet both legs infer each other's account:
      // booking each one-sided would double-book. Leave both for review.
      reportBlockedPair(source, counterpart, bestCandidate.confidence, "counterpart_lacks_own_origin");
      continue;
    }
    const sourceId = source.id!;
    const counterpartId = counterpart.id!;
    // Base EUR, the same unit the BookingGuard key and one-sided confirms use.
    const distributionAmount = bestCandidate.comparableAmount;

    const fromTitleEarly = dimensionToTitle.get(source.accounts_dimensions_id) ?? `dim:${source.accounts_dimensions_id}`;
    const toTitleEarly = dimensionToTitle.get(counterpart.accounts_dimensions_id) ?? `dim:${counterpart.accounts_dimensions_id}`;

    // #11 keep_side "incoming", as in Phase 1: only a checksum-verified CRDT
    // marker on the incoming leg lets it be confirmed; else review. Checked
    // before existing-journal matching, so an unproven incoming leg is never
    // reported as already journalized (Astra rr2 C1). The held source still
    // claims its matching journal, so a later same-key row cannot become that
    // journal's sole claimant (Astra rr3).
    if (keepIncoming && verifiedCamtDirection(counterpart) !== "incoming") {
      resolveExistingJournal(source, counterpart.accounts_dimensions_id, distributionAmount, maxGap, true, counterpart);
      ambiguousPairs.push({
        outgoing_transaction_id: sourceId,
        amount: source.amount,
        date_out: source.date,
        from_dimension_id: source.accounts_dimensions_id,
        candidate_incoming_transaction_ids: [counterpartId],
        candidate_incoming_dimension_ids: [counterpart.accounts_dimensions_id],
        confidence: bestCandidate.confidence,
        code: "direction_unresolved",
        reason: `keep_side "incoming" needs a checksum-verified incoming CAMT marker on transaction ${counterpartId}; without it the incoming leg cannot be confirmed safely. Re-run with keep_side "outgoing" or ${CONFIRM_ONE_LEG_INLINE}.`,
      });
      blockedOneSidedTxIds.add(sourceId);
      blockedOneSidedTxIds.add(counterpartId);
      continue;
    }
    // A mirror without a signed incoming direction reads the same as a separate
    // transfer (back to the source, or on to an account not set up here). The
    // source's signed OUT marker proves its own booking, so it stays free for
    // the one-sided path; only the mirror's delete is unsafe, so the mirror goes
    // to review. An automatic delete needs the importer's signed incoming
    // marker, whatever IBAN or name the mirror carries (Astra rr1 C1).
    if (signedBankTransactionDirection(counterpart) !== "incoming") {
      blockedOneSidedTxIds.add(counterpartId);
      ambiguousRefless.push({
        transaction_ids: [counterpartId], amount: counterpart.amount, date: counterpart.date,
        source_account: fromTitleEarly, target_account: toTitleEarly,
        code: "mirror_direction_unproven",
        reason: `Transaction ${counterpartId} looks like the mirror row of transfer ${sourceId} (${fromTitleEarly} -> ${toTitleEarly}), which is handled on its own (see its own row). The row has no signed statement direction, so it could also be a separate transfer back. Check the bank statement. If it is the mirror, delete it after the owner approves. If it is a real transfer back, confirm it inline.`,
      });
      continue;
    }

    const resolution = resolveExistingJournal(source, counterpart.accounts_dimensions_id, distributionAmount, maxGap, true, counterpart);
    if (resolution.status === "matched") {
      consumedTxIds.add(sourceId);
      consumedTxIds.add(counterpartId);
      skippedAlreadyHandled.push(
        {
          transaction_id: sourceId,
          amount: source.amount,
          date: source.date,
          source_account: dimensionToTitle.get(source.accounts_dimensions_id) ?? "",
          existing_journal_id: resolution.journal_id,
          reason: handledPairReason(resolution),
        },
        {
          transaction_id: counterpartId,
          amount: counterpart.amount,
          date: counterpart.date,
          source_account: dimensionToTitle.get(counterpart.accounts_dimensions_id) ?? "",
          existing_journal_id: resolution.counterpart_journal_id ?? resolution.journal_id,
          reason: handledPairReason(resolution),
        },
      );
      continue;
    }
    if (resolution.status === "ambiguous_refless" || resolution.status === "uncovered") {
      consumedTxIds.add(sourceId);
      consumedTxIds.add(counterpartId);
      ambiguousRefless.push({
        transaction_ids: [sourceId, counterpartId], amount: source.amount, date: source.date,
        source_account: fromTitleEarly, target_account: toTitleEarly,
        reason: resolution.status === "uncovered" ? uncoveredReason(resolution, distributionAmount, fromTitleEarly, toTitleEarly) : SAME_KEY_JOURNAL_TAKEN_REASON,
      });
      continue;
    }

    const fromTitle = fromTitleEarly;
    const toTitle = toTitleEarly;

    consumedTxIds.add(sourceId);
    consumedTxIds.add(counterpartId);

    if (requiresCurrencyReview(source, counterpart)) {
      crossCurrencyPairs.push({
        transaction_ids: [sourceId, counterpartId],
        amount_out: source.amount, amount_in: counterpart.amount, date: source.date,
        source_account: fromTitle, target_account: toTitle,
        reason: currencyReviewReason,
      });
      continue;
    }

    if (keepIncoming) {
      matchedPairs.push({
        outgoing_transaction_id: sourceId, incoming_transaction_id: counterpartId,
        amount: source.amount, date_out: source.date, date_in: counterpart.date,
        from_account: fromTitle, to_account: toTitle,
        from_dimension_id: source.accounts_dimensions_id, to_dimension_id: counterpart.accounts_dimensions_id,
        description_out: source.description ?? undefined, description_in: counterpart.description ?? undefined,
        confidence: bestCandidate.confidence, match_reasons: bestCandidate.reasons,
        status: "would_confirm", incoming_action: "would_confirm", outgoing_action: "would_delete_duplicate", kept_side: "incoming",
      });
      confirmActions.push({
        confirmedTxId: counterpartId,
        confirmedClientsId: counterpart.clients_id ?? null,
        confirmedNominalAmount: counterpart.amount,
        confirmedCurrency: transactionCurrency(counterpart),
        targetDimensionId: source.accounts_dimensions_id,
        distributionAmount,
        deleteTxId: sourceId,
        auditSummary: `Confirmed reciprocal inter-account incoming ${distributionAmount} EUR (${fromTitle} -> ${toTitle})`,
        auditDetails: { amount: counterpart.amount, date: counterpart.date, paired_outgoing_id: sourceId, kept_side: "incoming" },
        deleteAuditSummary: `Deleted reciprocal outgoing row ${sourceId} after confirming incoming ${counterpartId} (${fromTitle} -> ${toTitle})`,
        deleteAuditDetails: { amount: source.amount, date: source.date, paired_incoming_id: counterpartId },
      });
      recordInterAccountJournal(
        source.accounts_dimensions_id, counterpart.accounts_dimensions_id, distributionAmount, source.date,
        undefined, transferReferenceOf(source, guard.journals),
      );
      if (counterpart.clients_id == null) await resolveCompanyClientsId();
      continue;
    }

    matchedPairs.push({
      outgoing_transaction_id: sourceId,
      incoming_transaction_id: counterpartId,
      amount: source.amount,
      date_out: source.date,
      date_in: counterpart.date,
      from_account: fromTitle,
      to_account: toTitle,
      from_dimension_id: source.accounts_dimensions_id,
      to_dimension_id: counterpart.accounts_dimensions_id,
      description_out: source.description ?? undefined,
      description_in: counterpart.description ?? undefined,
      confidence: bestCandidate.confidence,
      match_reasons: bestCandidate.reasons,
      status: "would_confirm",
      incoming_action: "would_delete_duplicate",
    });
    confirmActions.push({
      confirmedTxId: sourceId,
      confirmedClientsId: source.clients_id ?? null,
      confirmedNominalAmount: source.amount,
      confirmedCurrency: transactionCurrency(source),
      targetDimensionId: counterpart.accounts_dimensions_id,
      distributionAmount,
      deleteTxId: counterpartId,
      auditSummary: `Confirmed reciprocal inter-account transfer ${distributionAmount} EUR (${fromTitle} -> ${toTitle})`,
      auditDetails: { amount: source.amount, date: source.date, paired_counterpart_id: counterpartId },
      deleteAuditSummary: `Deleted reciprocal duplicate row ${counterpartId} after confirming ${sourceId} (${fromTitle} -> ${toTitle})`,
      deleteAuditDetails: { amount: counterpart.amount, date: counterpart.date, paired_confirmed_id: sourceId },
    });
    recordInterAccountJournal(
      source.accounts_dimensions_id, counterpart.accounts_dimensions_id, distributionAmount, source.date,
      undefined, transferReferenceOf(source, guard.journals),
    );
    if (source.clients_id == null) await resolveCompanyClientsId();
  }

  // An unsigned `C` whose incoming leg is proven only by its stored `D`, without the mutual evidence
  // phase 1b needs: booking either leg alone would trust that `C`, so both wait for review.
  const isFreeUnsigned = (tx: Transaction) => tx.id && !consumedTxIds.has(tx.id) && !blockedOneSidedTxIds.has(tx.id) &&
    signedBankTransactionDirection(tx) === undefined;
  const typeOnlyIncoming = pairable.filter(tx => isFreeUnsigned(tx) && tx.type === "D");
  for (const txOut of outgoing.filter(isFreeUnsigned)) {
    let confidence = 0;
    const mirrors = typeOnlyIncoming.filter(txIn => {
      const pair = evaluateTransferPair(txOut, txIn, lookups, maxGap);
      if (pair.kind === "admitted") confidence = Math.max(confidence, pair.confidence);
      return pair.kind === "admitted";
    });
    if (mirrors.length === 0) continue;
    ambiguousPairs.push({
      outgoing_transaction_id: txOut.id!, amount: txOut.amount, date_out: txOut.date,
      from_dimension_id: txOut.accounts_dimensions_id, candidate_incoming_transaction_ids: mirrors.map(tx => tx.id!),
      candidate_incoming_dimension_ids: mirrors.map(tx => tx.accounts_dimensions_id), confidence, code: "direction_unresolved",
      reason: `Transactions ${[txOut, ...mirrors].map(tx => tx.id).join(" and ")} look like the two sides of one own-account transfer, but nothing on the outgoing row proves that the money left that account (its stored type alone does not). Check both statements before booking either row.`,
    });
    for (const tx of [txOut, ...mirrors]) blockedOneSidedTxIds.add(tx.id!);
  }

  // --- Phase 2: one-sided transfers (counterparty = company name or own IBAN) ---
  const remaining = pairable.filter(
    tx => tx.id && !consumedTxIds.has(tx.id) && !blockedOneSidedTxIds.has(tx.id),
  );
  // Pending rows not yet settled by a pair (rows held for review included):
  // the reciprocal-leg pool for the wide-window check below.
  const unpairedPending = pairable.filter(tx => tx.id && !consumedTxIds.has(tx.id));

  type WideLegCandidate =
    | { kind: "row"; tx: Transaction; businessDays: number; feeDeducted?: true }
    | { kind: "journal"; journalId: number; date: string; businessDays: number };
  // The other leg of a transfer can be dated further away than max_date_gap
  // (a non-instant transfer over a weekend). Before a row is booked one-sided,
  // look for it within ±DUPLICATE_SCAN_WINDOW_DAYS: a pending row on the target
  // account claiming this account with the same EUR amount and no conflicting
  // signed direction, or an existing journal (Lane B) booking this transfer from
  // the other account's side. A pending row whose amount differs only by a
  // plausible fee (the in-window possibleFeePair limits) is a candidate too:
  // review only, never paired.
  function wideReciprocalLegs(tx: Transaction, targetDim: number, amountEur: number): WideLegCandidate[] {
    const day = toUtcDay(tx.date);
    const direction = signedBankTransactionDirection(tx);
    const found: WideLegCandidate[] = [];
    for (const other of unpairedPending) {
      if (other.id === tx.id || other.accounts_dimensions_id !== targetDim) continue;
      const days = Math.abs(toUtcDay(other.date) - day) / DAY_MS;
      if (days <= maxGap || days > DUPLICATE_SCAN_WINDOW_DAYS) continue;
      const otherDirection = signedBankTransactionDirection(other);
      if (direction !== undefined && direction === otherDirection) continue;
      const claim = inferOneSidedTransfer(other, lookups, oneSidedInferenceCache);
      if (claim.targetDimension !== tx.accounts_dimensions_id && !claim.ambiguousTargetDimensions?.includes(tx.accounts_dimensions_id)) continue;
      const resolved = resolveOneSidedTransferAmount(other);
      if (!resolved.ok) continue;
      if (sameAmountToTheCent(resolved.amountEur, amountEur)) {
        found.push({ kind: "row", tx: other, businessDays: businessDaysApart(tx.date, other.date) });
      } else if (possibleFeePair(tx, other, DUPLICATE_SCAN_WINDOW_DAYS, false, maxGap)) {
        found.push({ kind: "row", tx: other, businessDays: businessDaysApart(tx.date, other.date), feeDeducted: true });
      }
    }
    for (let offset = maxGap + 1; offset <= DUPLICATE_SCAN_WINDOW_DAYS; offset++) {
      for (const sign of [-1, 1]) {
        const date = new Date(day + sign * offset * DAY_MS).toISOString().slice(0, 10);
        const probe = wideLegQuery(tx, targetDim, amountEur, date, false);
        // In-run entries are this run's own bookings, whose rows the pool above covers.
        if (probe.status !== "matched" || probe.pool !== "snapshot") continue;
        // A journal registering a row of this same account is a separate
        // transfer from this account, not this row's other leg.
        if (registersRowOn(probe.journal_id, [tx.accounts_dimensions_id])) continue;
        found.push({ kind: "journal", journalId: probe.journal_id, date, businessDays: businessDaysApart(tx.date, date) });
      }
    }
    return found;
  }

  // Two rows that would each be booked one-sided against each other's account
  // are two legs of ONE transfer when their amounts differ only by a plausible
  // fee (Phase 1 needs equal amounts, so a fee-deducted transfer reaches here).
  // Booking both would double-book it, so route both to review instead.
  // Tolerance: a non-zero difference of at most transferFeeLimitCents (max(5
  // EUR, 5 %)), on the comparable (base EUR) amounts, within the pairing date gap —
  // waived when both legs' counterparty IBANs prove the reciprocal transfer.
  // Rows already covered by an existing journal keep the journal path.
  for (let i = 0; i < remaining.length; i++) {
    const a = remaining[i]!;
    const aTarget = inferOneSidedTransfer(a, lookups, oneSidedInferenceCache);
    if (aTarget.confidence < 50 || !aTarget.targetDimension) continue;
    for (let j = i + 1; j < remaining.length; j++) {
      const b = remaining[j]!;
      if (b.accounts_dimensions_id !== aTarget.targetDimension) continue;
      const bTarget = inferOneSidedTransfer(b, lookups, oneSidedInferenceCache);
      if (bTarget.confidence < 50 || bTarget.targetDimension !== a.accounts_dimensions_id) continue;
      const reciprocalIbans =
        aTarget.reasons.includes("counterparty_iban_is_own_account") &&
        bTarget.reasons.includes("counterparty_iban_is_own_account");
      const pair = possibleFeePair(a, b, maxGap, reciprocalIbans, maxGap);
      if (!pair) continue;
      const { out, inc, directionsProven, exchangeOnly, aAmount, bAmount } = pair;
      // An existing journal already covering either leg is handled by the
      // one-sided journal check below (skip / ambiguous_refless), not here.
      const covered = (tx: Transaction, target: number, amount: number) =>
        resolveExistingJournal(tx, target, amount, maxGap, false).status !== "none";
      if (covered(a, b.accounts_dimensions_id, aAmount) || covered(b, a.accounts_dimensions_id, bAmount)) continue;

      if (exchangeOnly) {
        reportBlockedPair(out, inc, Math.min(aTarget.confidence, bTarget.confidence), "conflicting_transfer_amounts");
        continue;
      }
      blockedOneSidedTxIds.add(a.id!);
      blockedOneSidedTxIds.add(b.id!);
      ambiguousPairs.push({
        outgoing_transaction_id: out.id!,
        amount: out.amount,
        date_out: out.date,
        from_dimension_id: out.accounts_dimensions_id,
        candidate_incoming_transaction_ids: [inc.id!],
        candidate_incoming_dimension_ids: [inc.accounts_dimensions_id],
        confidence: Math.min(aTarget.confidence, bTarget.confidence),
        code: "possible_fee_deducted_transfer",
        reason: directionsProven
          ? `Possible fee-deducted transfer: outgoing ${out.id} (${out.amount}) and incoming ${inc.id} (${inc.amount}). If they are the same transfer, confirm the outgoing leg with the fee split and remove the incoming mirror after the owner approves; otherwise confirm each separately.`
          : `Possible fee-deducted transfer: transactions ${out.id} (${out.amount}) and ${inc.id} (${inc.amount}) point at each other's account with near-equal amounts, but their bank direction is unresolved. Check the bank statements: if they are the same transfer, book it once with the fee split; otherwise confirm each separately.`,
      });
    }
  }

  // Positive evidence that `tx` (a Phase 2 row already covered by `journalId`)
  // mirrors that journal's confirmed counterpart transaction, or undefined.
  // Report-only: the operator resolves a proposal with delete_transaction.
  async function mirrorProposalFor(tx: Transaction, targetDimension: number, journalId: number): Promise<NonNullable<SkippedAlreadyHandledRow["mirror_proposal"]> | "conflict" | undefined> {
    const journal = guard.journals.find(j => j.id === journalId);
    if (!journal || journal.is_deleted || journal.registered !== true || journal.operation_type !== "TRANSACTION") return undefined;
    // Only a matched registration journal needs a historical counterpart's
    // detail. Unrelated confirmed transaction history cannot affect this proof.
    if (journal.operations_id != null && !allTx.has(journal.operations_id)
      && listedTx.some(row => row.id === journal.operations_id)) {
      allTx.set(journal.operations_id, await api.transactions.get(journal.operations_id));
    }
    const counterpart = journal.operations_id != null ? allTx.get(journal.operations_id) : undefined;
    if (!counterpart || counterpart.is_deleted || counterpart.status !== "CONFIRMED") return undefined;
    // A same-side duplicate is already booked, never the opposite bank leg.
    if (counterpart.accounts_dimensions_id === tx.accounts_dimensions_id ||
        !ownDimensionIds.has(counterpart.accounts_dimensions_id)) return undefined;
    if (mirrorIbanConflict(tx, counterpart, lookups)) return "conflict";
    if (counterpart.accounts_dimensions_id !== targetDimension || !sameAmountToTheCent(counterpart.amount, tx.amount)) return undefined;
    if (!hasMirrorPostingEvidence(tx, counterpart, targetDimension, journal, lookups)) return undefined;
    return {
      counterpart_transaction_id: counterpart.id!,
      journal_id: journalId,
      evidence: [
        "journal_is_counterpart_transaction",
        "counterpart_confirmed_on_target_account",
        "same_eur_amount",
        "own_origin_evidence",
        "posting_side_matches_signed_direction",
        "sole_same_key_candidate",
      ],
    };
  }
  const mirrorProposals: Array<{ row: SkippedAlreadyHandledRow; proposal: NonNullable<SkippedAlreadyHandledRow["mirror_proposal"]> }> = [];
  // The journal each review matched counts as claimed.
  const mirrorReviewJournalClaims = new Map<number, number>();
  // The journal of a row held although it matched one, by transaction id.
  const heldRowJournals = new Map<number, number>();

  // A journal is another row's booking only once that row was matched to it:
  // a row that depends on it waits until every other row was settled (its
  // second turn), so the order of the rows does not matter.
  const oneSidedQueue = [...remaining];
  const secondTurn = new Set<number>();
  const bookedForAnotherRowOn = (dimensionId: number) => (journal: Journal): boolean => skippedAlreadyHandled.some(row =>
    row.existing_journal_id === journal.id && allTx.get(row.transaction_id)?.accounts_dimensions_id === dimensionId &&
    // A handled pair (no target dimension) does not prove it for a journal that registers a third row.
    (row.target_dimension_id !== undefined || !registersRowOn(row.existing_journal_id, [...ownDimensionIds])));
  for (const tx of oneSidedQueue) {
    if (!tx.id || blockedOneSidedTxIds.has(tx.id) || consumedTxIds.has(tx.id)) continue;
    const { targetDimension, confidence, reasons, ambiguousTargetDimensions, unbookableOwnIban } =
      inferOneSidedTransfer(tx, lookups, oneSidedInferenceCache);

    if (unbookableOwnIban) {
      // The company's own money, but the account on the other side cannot be booked:
      // never redirect it to a different own account.
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: tx.amount, date: tx.date,
        source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
        target_account: unbookableOwnIban,
        code: "own_account_not_bookable",
        reason: `The counterparty IBAN ${unbookableOwnIban} is an own bank account without an accounting dimension, so the transfer cannot be booked to it; give that bank account a dimension in e-arveldaja, then reconcile again, or confirm inline.`,
      });
      continue;
    }

    if (ambiguousTargetDimensions) {
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: tx.amount, date: tx.date,
        source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
        target_account: ambiguousTargetDimensions.map(d => dimensionToTitle.get(d) ?? `dim:${d}`).join(" / "),
        reason: `The counterparty IBAN backs several own accounts (dimensions ${ambiguousTargetDimensions.join(", ")}); pass target_accounts_dimensions_id naming one of them, or confirm inline.`,
      });
      continue;
    }
    if (!targetDimension && reasons.includes("counterparty_name_matches_company")) {
      // The payer is the company itself, but several own accounts could be
      // the other side: report it rather than silently dropping the row.
      const otherDimensions = [...dimensionToIban.keys()].filter(d => d !== tx.accounts_dimensions_id);
      const unregisteredIban = reasons.includes(COUNTERPARTY_IBAN_NOT_REGISTERED);
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: tx.amount, date: tx.date,
        source_account: dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`,
        target_account: otherDimensions.map(d => dimensionToTitle.get(d) ?? `dim:${d}`).join(" / "),
        // A target parameter would not help an unregistered IBAN: it is held until its mirror row proves it.
        ...(unregisteredIban
          ? {
            code: "unregistered_iban_needs_mirror" as const,
            reason: `The counterparty is the company itself, but its counterparty IBAN is not a registered own bank account and several own accounts could be the other side (dimensions ${otherDimensions.join(", ")}). It is booked automatically only once the other account's mirror row proves the transfer; register the account or confirm inline.`,
          }
          : {
            reason: `The counterparty is the company itself, but several own accounts could be the other side (dimensions ${otherDimensions.join(", ")}); pass target_accounts_dimensions_id naming one of them, or confirm inline.`,
          }),
      });
      continue;
    }
    if (confidence < ONE_SIDED_MIN_CONFIDENCE || !targetDimension) continue;

    const sourceTitle = dimensionToTitle.get(tx.accounts_dimensions_id) ?? `dim:${tx.accounts_dimensions_id}`;
    const targetTitle = dimensionToTitle.get(targetDimension) ?? `dim:${targetDimension}`;

    const amountResolution = resolveOneSidedTransferAmount(tx);
    if (!amountResolution.ok) {
      errors.push({
        transaction_ids: [tx.id],
        code: amountResolution.code,
        reason: amountResolution.reason,
      });
      continue;
    }
    const { nominalAmount, currency, amountEur } = amountResolution;

    let resolution = resolveExistingJournal(tx, targetDimension, amountEur, maxGap, true);
    let wideJournalMatch = false;
    if (resolution.status === "none") {
      const wideLegs = wideReciprocalLegs(tx, targetDimension, amountEur);
      const near = wideLegs.filter(leg => leg.businessDays <= WIDE_PAIR_MAX_BUSINESS_DAYS);
      if (near.length === 1 && near[0]!.kind === "journal") {
        // The one existing journal within two business days is this row's
        // other leg, as if it were inside max_date_gap.
        resolution = wideLegQuery(tx, targetDimension, amountEur, near[0]!.date, true);
        wideJournalMatch = true;
      } else if (wideLegs.length > 0) {
        // Several candidates, a candidate row pairing could not admit, or one
        // further than two business days: never book either leg one-sided.
        consumedTxIds.add(tx.id);
        const rows = wideLegs.flatMap(leg => leg.kind === "row" ? [leg.tx] : []);
        // A row already matched to a journal claims it, so the search above may not find that journal again: it is named from the match.
        const journalIds = [...new Set([
          ...wideLegs.flatMap(leg => leg.kind === "journal" ? [leg.journalId] : []),
          ...rows.flatMap(row => heldRowJournals.get(row.id!) ?? []),
          ...skippedAlreadyHandled.filter(skipped => rows.some(row => row.id === skipped.transaction_id)).map(skipped => skipped.existing_journal_id),
        ])];
        for (const row of rows) blockedOneSidedTxIds.add(row.id!);
        // A named journal may already book this transfer, so it is checked before any confirmation is offered.
        const nextStep = journalIds.length > 0
          ? ` First check whether existing journal(s) #${journalIds.join(", #")} already move this money between the two accounts. If so, the transfer is booked: never confirm this row${rows.length > 0 ? " or the other one(s)" : ""}; after the owner approves, delete every draft row of this transfer whose bank account the journal already moves (importing the same statement later may create it again: delete it again). Only a movement that the bank statements show is not booked yet is confirmed inline, with block_on_duplicate: true.`
          : " Check the bank statements: if they are one transfer, raise max_date_gap or confirm one of them inline, never both; if they are separate transfers, confirm each inline. Confirm with block_on_duplicate: true.";
        const feeRows = wideLegs.flatMap(leg => leg.kind === "row" && leg.feeDeducted ? [leg.tx.id] : []);
        const feeNote = feeRows.length > 0 ? ` Transaction(s) ${feeRows.join(", ")} differ by a possible fee: if one transfer, book it once with the fee split.` : "";
        const reason = `Transaction ${tx.id} (${amountEur} EUR, ${sourceTitle} -> ${targetTitle}) may be the same transfer as ${rows.length > 0 ? `transaction(s) ${rows.map(row => row.id).join(", ")}` : "an existing booking"} dated within ±${DUPLICATE_SCAN_WINDOW_DAYS} days but beyond max_date_gap ${maxGap}, and it cannot be paired automatically (several candidates, a leg more than ${WIDE_PAIR_MAX_BUSINESS_DAYS} business days away, or missing pair evidence).${feeNote}${nextStep}`;
        if (rows.length > 0) {
          ambiguousPairs.push({
            outgoing_transaction_id: tx.id, amount: tx.amount, date_out: tx.date,
            from_dimension_id: tx.accounts_dimensions_id,
            candidate_incoming_transaction_ids: rows.map(row => row.id!),
            candidate_incoming_dimension_ids: rows.map(row => row.accounts_dimensions_id),
            confidence: Math.min(confidence, 100), code: "transfer_leg_outside_date_gap", reason,
          });
        } else {
          ambiguousRefless.push({
            transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
            source_account: sourceTitle, target_account: targetTitle, code: "transfer_leg_outside_date_gap", reason,
          });
        }
        continue;
      }
    }
    // An unsigned row is covered by a journal of either direction, so a journal that matched only on
    // the amount/date key could as well book a separate transfer the other way: the row stays in
    // review. A shared transfer reference is independent evidence of the same movement (Astra rr1 C1).
    if (resolution.status === "matched" && resolution.matched_on !== "reference" &&
      signedBankTransactionDirection(tx) === undefined) {
      consumedTxIds.add(tx.id);
      heldRowJournals.set(tx.id, resolution.journal_id);
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle,
        code: "mirror_direction_unproven",
        reason: `Journal #${resolution.journal_id} books a ${amountEur} EUR transfer between ${sourceTitle} and ${targetTitle}, and transaction ${tx.id} may be its mirror row. The row has no signed statement direction, so it could also be a separate transfer the other way. Check the bank statement. If it is the mirror, delete it after the owner approves. If it is a real transfer, confirm it inline.`,
      });
      continue;
    }
    if (resolution.status === "matched" && wideJournalMatch && resolution.matched_on !== "reference" &&
      guard.journals.find(j => j.id === resolution.journal_id)?.operation_type === "TRANSACTION") {
      // A ref-less registration journal found only beyond max_date_gap books a
      // bank row of the other account; it cannot be told apart from a separate
      // transfer whose other leg is not imported yet.
      consumedTxIds.add(tx.id);
      heldRowJournals.set(tx.id, resolution.journal_id);
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle, code: "transfer_leg_outside_date_gap",
        reason: `Journal #${resolution.journal_id} (dated beyond max_date_gap ${maxGap}) registers a ${amountEur} EUR bank row between ${sourceTitle} and ${targetTitle}. Transaction ${tx.id} may be that transfer's other leg, or a separate transfer whose other leg is not imported yet. Check the bank statements: if it is the other leg, delete it after the owner approves; if it is a separate transfer, confirm it inline.`,
      });
      continue;
    }
    if (resolution.status === "matched") {
      consumedTxIds.add(tx.id);
      const journal = guard.journals.find(j => j.id === resolution.journal_id);
      const sameKeyCandidates = journal ? competingMirrors(unconfirmed, tx, targetDimension, amountEur,
        journal.effective_date, maxGap, lookups, oneSidedInferenceCache) : [];
      if (sameKeyCandidates.length > 0) {
        const ids = [tx.id, ...sameKeyCandidates.map(other => other.id!)];
        for (const id of ids) {
          consumedTxIds.add(id);
        }
        // Every member's journal claim counts, not only this row's: a later
        // row must not become the sole claimant of a journal a member matched.
        // Read straight from the journal snapshot, independent of what this run
        // has consumed: any live journal on this account pair with this EUR
        // amount within the date gap that is ref-less or carries the member's
        // reference is a competing claim.
        const competingJournalIds = (member: Transaction): number[] => {
          const references = new Set(transferReferencesOf(member, guard.journals).map(normalizeReference));
          return guard.journals.filter(j => {
            if (j.id == null || j.is_deleted || j.registered !== true) return false;
            if (Math.abs(toUtcDay(j.effective_date) - toUtcDay(member.date)) / 86_400_000 > maxGap) return false;
            const journalReference = normalizeReference(j.document_number);
            if (journalReference !== "" && !references.has(journalReference)) return false;
            const legOn = (dim: number) => j.postings.some(p =>
              !p.is_deleted && p.accounts_dimensions_id === dim && sameAmountToTheCent(Math.abs(p.base_amount ?? p.amount), amountEur));
            return legOn(member.accounts_dimensions_id) && legOn(targetDimension);
          }).map(j => j.id!);
        };
        const claimedJournalIds = new Set([resolution.journal_id, ...[tx, ...sameKeyCandidates].flatMap(competingJournalIds)]);
        for (const journalId of claimedJournalIds) {
          mirrorReviewJournalClaims.set(journalId, (mirrorReviewJournalClaims.get(journalId) ?? 0) + 1);
        }
        ambiguousRefless.push({
          transaction_ids: ids, amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
          source_account: sourceTitle, target_account: targetTitle,
          reason: `Transactions ${ids.join(", ")} have the same EUR amount on ${sourceTitle} and ${targetTitle} within ±${maxGap} days of journal #${resolution.journal_id}. The journal books only one movement. Check the bank statements and obtain owner approval before deleting any mirror or confirming a separate transfer.`,
        });
        continue;
      }
      const row: SkippedAlreadyHandledRow = {
        transaction_id: tx.id, amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, source_dimension_id: tx.accounts_dimensions_id,
        target_account: targetTitle, target_dimension_id: targetDimension,
        existing_journal_id: resolution.journal_id,
        reason: "Already journalized from the other account side",
      };
      const mirrorCheck = await mirrorProposalFor(tx, targetDimension, resolution.journal_id);
      // The proposed-mirror delete re-verifies within max_date_gap only: a
      // journal found beyond it is reported, never proposed for deletion.
      const proposal = wideJournalMatch && mirrorCheck !== "conflict" ? undefined : mirrorCheck;
      if (proposal === "conflict") {
        mirrorReviewJournalClaims.set(resolution.journal_id, (mirrorReviewJournalClaims.get(resolution.journal_id) ?? 0) + 1);
        ambiguousRefless.push({
          transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
          source_account: sourceTitle, target_account: targetTitle,
          code: "mirror_iban_conflict",
          reason: `The counterparty IBAN on the transaction behind journal #${resolution.journal_id} does not establish this account as its mirror. Check both statements before booking or deleting the row.`,
        });
        continue;
      }
      skippedAlreadyHandled.push(row);
      if (proposal) mirrorProposals.push({ row, proposal });
      continue;
    }
    if (resolution.status === "ambiguous_refless" || resolution.status === "uncovered") {
      consumedTxIds.add(tx.id);
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle,
        reason: resolution.status === "uncovered" ? uncoveredReason(resolution, amountEur, sourceTitle, targetTitle) : SAME_KEY_JOURNAL_TAKEN_REASON,
      });
      continue;
    }

    if (reasons.includes(COUNTERPARTY_IBAN_NOT_REGISTERED)) {
      consumedTxIds.add(tx.id);
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle, code: "unregistered_iban_needs_mirror",
        reason: `The counterparty name is the company's, but its counterparty IBAN is not a registered own bank account (an own account not set up in e-arveldaja, or a payment provider's pooled account). It is booked automatically only once the other account's mirror row proves the transfer; register the account or confirm inline if this is a transfer to ${targetTitle}.`,
      });
      continue;
    }

    const booksOther = (journal: Journal): boolean => registersRowOn(journal.id!, [tx.accounts_dimensions_id]) ||
      bookedForAnotherRowOn(tx.accounts_dimensions_id)(journal);
    // A journal under another label (e.g. a Wise ID) beyond max_date_gap that
    // already moves this amount: the wide search above skips labelled journals.
    const namesAnotherRow = journalNamesAnotherRowOf(tx, listedTx);
    const labelledJournalIds = nearbyTransferJournals(guard.journals, tx, targetDimension, amountEur, journal =>
      normalizeReference(journal.document_number) === "" || booksOther(journal) || namesAnotherRow(journal));
    // The other leg may already be booked at its own amount (a fee was taken
    // on the way): booking this one too would count the transfer twice.
    const feeJournalIds = feeDifferingTransferJournals(guard.journals, {
      dimensionId: tx.accounts_dimensions_id, targetDim: targetDimension, amountsEur: [amountEur], date: tx.date,
      direction: signedBankTransactionDirection(tx), maxGap,
    }, booksOther);
    // Or at the other bank's EUR value, when one side is in another currency.
    const exchangeJournalIds = exchangeDifferingTransferJournals(guard.journals, tx, targetDimension, journalRegistersForeignRow(listedTx), booksOther);
    if (labelledJournalIds.length + feeJournalIds.length + exchangeJournalIds.length > 0 && !secondTurn.has(tx.id)) {
      secondTurn.add(tx.id);
      oneSidedQueue.push(tx);
      continue;
    }
    consumedTxIds.add(tx.id);
    if (labelledJournalIds.length > 0) {
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle, code: "transfer_leg_outside_date_gap",
        reason: `${uncoveredReason({ status: "uncovered", kind: "moves_transfer_other_label", journal_ids: labelledJournalIds }, amountEur, sourceTitle, targetTitle)} The journal is dated within ${DUPLICATE_SCAN_WINDOW_DAYS} days of the row. Importing the statement again may bring a deleted row back: then book nothing and delete it again.`,
      });
      continue;
    }
    if (feeJournalIds.length > 0) {
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle, code: "possible_fee_deducted_transfer",
        reason: feeDifferingJournalReason(tx, amountEur, sourceTitle, targetTitle, feeJournalIds, guard.journals),
      });
      continue;
    }
    if (exchangeJournalIds.length > 0) {
      ambiguousRefless.push({
        transaction_ids: [tx.id], amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
        source_account: sourceTitle, target_account: targetTitle, code: "conflicting_transfer_amounts",
        reason: exchangeDifferingJournalReason(tx, amountEur, sourceTitle, targetTitle, exchangeJournalIds),
      });
      continue;
    }

    matchedOneSided.push({
      transaction_id: tx.id, type: tx.type, amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date,
      source_account: sourceTitle, source_dimension_id: tx.accounts_dimensions_id,
      target_account: targetTitle, target_dimension_id: targetDimension,
      description: tx.description ?? undefined, counterparty_name: tx.bank_account_name ?? undefined,
      confidence: Math.min(confidence, 100), match_reasons: reasons, status: "would_confirm",
    });
    confirmActions.push({
      confirmedTxId: tx.id,
      confirmedClientsId: tx.clients_id ?? null,
      confirmedNominalAmount: tx.amount,
      confirmedCurrency: transactionCurrency(tx),
      targetDimensionId: targetDimension,
      distributionAmount: amountEur,
      auditSummary: `Confirmed one-sided inter-account transfer ${amountEur} EUR (${sourceTitle} -> ${targetTitle})`,
      auditDetails: { amount: nominalAmount, currency, amount_eur: amountEur, date: tx.date },
    });
    recordInterAccountJournal(
      tx.accounts_dimensions_id, targetDimension, amountEur, tx.date,
      undefined, transferReferenceOf(tx, guard.journals),
    );
    if (tx.clients_id == null) await resolveCompanyClientsId();
  }

  // A proposal needs the journal to have no other claimant in this run, and the row no other possible booking.
  for (const { row, proposal } of mirrorProposals) {
    const others = otherPossibleBookings(guard.journals, listedTx, allTx.get(row.transaction_id)!, row.target_dimension_id!, row.amount_eur!,
      proposal.journal_id, journalsTakenByOtherRows(skippedAlreadyHandled, listedTx, row), maxGap);
    if (others.length > 0) {
      row.reason = `Journal(s) ${[proposal.journal_id, ...others].map(id => `#${id}`).join(", ")} each match this row, so it cannot be told which one books it, or whether it is one more equal transfer that is not booked: ${COUNT_EQUAL_TRANSFERS}. Its deletion is not proposed.`;
      continue;
    }
    const claimants = skippedAlreadyHandled.filter(other => other.existing_journal_id === proposal.journal_id).length +
      (mirrorReviewJournalClaims.get(proposal.journal_id) ?? 0);
    if (claimants !== 1) continue;
    row.mirror_proposal = proposal;
    row.next_action = {
      tool: "reconcile_bank_transactions",
      args: {
        mode: "inter_account_dry_run",
        ...(input.maxDateGap !== undefined ? { max_date_gap: input.maxDateGap } : {}),
        ...(target_accounts_dimensions_id !== undefined ? { target_accounts_dimensions_id } : {}),
        ...(input.keepSide !== undefined ? { keep_side: input.keepSide } : {}),
        delete_proposed_mirrors: true,
      },
      approval_required: false,
    };
    row.reason = `Already journalized from the other account side: journal #${proposal.journal_id} books confirmed transaction ${proposal.counterpart_transaction_id}, and this PROJECT row is its likely mirror. Verify against the bank statements; to delete it, re-run the inter-account dry run with delete_proposed_mirrors: true (next_action), review the deletion it puts in the plan, and execute that plan with the same arguments only after the owner explicitly approves; reconcile never deletes it automatically.`;
    if (deleteProposedMirrors) {
      // Opt-in: the reviewed plan carries this deletion; execute re-verifies it.
      mirrorDeleteActions.push({
        transactionId: row.transaction_id,
        journalId: proposal.journal_id,
        counterpartTransactionId: proposal.counterpart_transaction_id,
        targetDimensionId: row.target_dimension_id!,
        material: snapshotBankTransaction(allTx.get(row.transaction_id)!),
      });
      row.reason = `Already journalized from the other account side: journal #${proposal.journal_id} books confirmed transaction ${proposal.counterpart_transaction_id}, and this PROJECT row is its likely mirror. delete_proposed_mirrors put its deletion in this plan: verify against the bank statements before approving execute.`;
      delete row.next_action;
    }
  }

  const companyClientsId = await resolveCompanyClientsId();
  for (const action of confirmActions) {
    const source = allTx.get(action.confirmedTxId)!;
    const mirror = action.deleteTxId == null ? undefined : allTx.get(action.deleteTxId);
    action.sourceMaterial = snapshotBankTransaction(source);
    if (mirror) action.mirrorMaterial = snapshotBankTransaction(mirror);
    action.mappingMaterial = transferMappingMaterial(bankAccounts, accountDimensions);
    const pair = matchedPairs.find(row => (row.kept_side === "incoming" ? row.incoming_transaction_id : row.outgoing_transaction_id) === action.confirmedTxId);
    const single = matchedOneSided.find(row => row.transaction_id === action.confirmedTxId);
    const reasons = pair?.match_reasons ?? single?.match_reasons ?? [];
    action.pairEvidence = {kind: pair ? reasons.some(reason => reason.startsWith("same_type_")) ? "reciprocal_target" : "reciprocal" : "one_sided",
      reasons, maxDateGap: pairDateGaps.get(action.confirmedTxId) ?? maxGap, sourceSide: action.sourceMaterial.trusted_direction === "incoming" ? "D" : "C"};
  }
  return finish(companyClientsId);
}

/** The journals matched to the other waiting rows of this row's account. */
function journalsTakenByOtherRows(handled: readonly SkippedAlreadyHandledRow[], rows: readonly Transaction[], row: Pick<SkippedAlreadyHandledRow, "transaction_id">): Set<number> {
  const accountOf = (id: number) => rows.find(tx => tx.id === id)?.accounts_dimensions_id;
  return new Set(handled.filter(other => other.transaction_id !== row.transaction_id && accountOf(other.transaction_id) === accountOf(row.transaction_id))
    .map(other => other.existing_journal_id));
}

// Helper to build the account distribution used by inter-account confirms.
function transferMappingMaterial(bankAccounts: Parameters<typeof buildBankAccountLookups>[0], dimensions: Parameters<typeof buildBankAccountLookups>[1]): string {
  const mapping = buildBankAccountLookups(bankAccounts, dimensions);
  return canonicalPlanJson({iban: [...mapping.dimensionToIban].sort((a,b)=>a[0]-b[0]),
    accounts:[...mapping.dimensionToAccountsId].sort((a,b)=>a[0]-b[0]),
    own:[...mapping.ownIbanToDimension].map(([iban,dims])=>[iban,[...dims].sort((a,b)=>a-b)]).sort()});
}

function buildAccountDistribution(dimensionToAccountsId: Map<number, number>, targetDimensionId: number, amount: number) {
  const accountsId = dimensionToAccountsId.get(targetDimensionId);
  if (!accountsId) {
    throw new Error(`Cannot resolve accounts_id for dimension ${targetDimensionId}. Check in e-arveldaja that the dimension is active and linked to an account.`);
  }
  return {
    related_table: "accounts" as const,
    related_id: accountsId,
    related_sub_id: targetDimensionId,
    amount,
  };
}

export async function prepareInterAccount(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: InterAccountInput,
): Promise<InterAccountPreview> {
  const match = await runInterAccountMatching(api, input);
  if (input.mintPlanHandles === false) return { match };
  const planCommandProjections = buildInterAccountPlanCommandProjections(match.confirmActions, match.companyClientsId, match.mirrorDeleteActions);

  const planHandle = runtimeSafetyContext.planStore.issue(
    BANK_RECONCILIATION_PLAN_DOMAIN,
    buildReconciliationExecutionPlanInput({
      normalizedArgs: match.normalizedArgs as PlanRecord,
      sourceIdentities: [],
      liveSnapshot: { kind: "inter_account" },
      reviewCommands: planCommandProjections.map(command => ({
        id: command.id,
        category: command.category,
        reviewProjection: stripUndefinedDeep({ ...command, category: undefined, id: undefined }),
      })),
      fingerprint: match.fingerprint,
      counts: {
        total_unconfirmed: match.totalUnconfirmed,
        matched_pairs: match.matchedPairs.length,
        matched_one_sided: match.matchedOneSided.length,
        ...(match.mirrorDeleteActions !== undefined ? { proposed_mirror_deletes: match.mirrorDeleteActions.length } : {}),
      },
      totals: {},
      exclusions: [...match.skippedAlreadyHandled, ...match.ambiguousRefless, ...match.crossCurrencyPairs].map(row => stripUndefinedDeep(row as unknown as PlanRecord)),
      reviews: match.ambiguousPairs.map(row => stripUndefinedDeep(row as unknown as PlanRecord)),
    }),
  );

  return { match, planHandle };
}

export async function executeInterAccount(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  input: InterAccountExecutionInput,
): Promise<ReconExecResult<InterAccountExecution>> {
  const pendingAtMatch = new Map<number, ReturnType<typeof snapshotBankTransaction>>();
  const ledgerAtMatch: { journals: readonly Journal[]; rows: readonly Transaction[] } = { journals: [], rows: [] };
  const match = await runInterAccountMatching(api, input, { fresh: true, pendingAtMatch, ledgerAtMatch });
  const dimensionToAccountsId = match.dimensionToAccountsId;
  const companyClientsId = match.companyClientsId;

  const plan_handle = input.planHandle;
  if (typeof plan_handle !== "string" || plan_handle.length === 0) {
    return { ok: false, failure: { kind: "plan_handle_required", category: "plan_handle_required", message: "A reviewed execution-plan handle from the inter-account dry run is required to confirm transfers." } };
  }
  let storedPlan;
  try {
    storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, BANK_RECONCILIATION_PLAN_DOMAIN);
  } catch (error) {
    if (error instanceof PlanStoreError) return { ok: false, failure: { kind: "plan_store_error", category: error.code, message: error.message } };
    throw error;
  }
  const storedFingerprint = isRecord(storedPlan.privatePayload) ? storedPlan.privatePayload.fingerprint : undefined;
  if (typeof storedFingerprint !== "string" || storedFingerprint !== match.fingerprint) {
    return { ok: false, failure: { kind: "plan_drift", category: "plan_drift", message: "The reviewed inter-account plan no longer matches the current ledger." } };
  }
  if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(match.normalizedArgs)) {
    return { ok: false, failure: { kind: "plan_drift", category: "plan_drift", message: "The inter-account arguments changed since the plan was reviewed." } };
  }

  const commands: ReconciliationExecutionCommand[] = [];
  // The first recheck of this run reads the whole ledger, each later one the
  // days around its pair again (accepted as in the CAMT and receipt imports).
  const runJournals: RunJournalReads = { whole: {} };
  const ownConfirmed = new Set<number>();
  const recheckJournals = async (rows: readonly Transaction[]): Promise<Journal[] | undefined> => {
    api.journals.invalidateListCache();
    const journals = await recheckRunJournals(api.journals, runJournals, rows.map(row => row.date), ownConfirmed);
    return runJournals.disagree ? undefined : journals;
  };
  for (const action of match.confirmActions) {
    const needsClientUpdate = action.confirmedClientsId == null && companyClientsId != null;
    let clientWritten = false;
    let sourceConfirmed = false;
    let checkedLegs: Transaction[] = [];
    const sourceExpected = () => action.sourceMaterial && ({...action.sourceMaterial,
      clients_id: clientWritten ? companyClientsId : action.sourceMaterial.clients_id});
    const verifyPairEvidence = (source: Transaction, mirror: Transaction | undefined, bankAccounts: Parameters<typeof buildBankAccountLookups>[0], accountDimensions: Parameters<typeof buildBankAccountLookups>[1]) => {
      if (!action.pairEvidence) return false;
      const mapping = buildBankAccountLookups(bankAccounts, accountDimensions);
      const lookups: InterAccountMatchLookups = {...mapping, companyName:normalizeCompanyName(match.invoiceInfo.invoice_company_name ?? ""), companyLegalName:match.invoiceInfo.invoice_company_name ?? "", targetAccountsDimensionsId:input.targetAccountsDimensionsId};
      const sourceInference = inferOneSidedTransfer(source, lookups, new Map());
      if (!mirror) return sourceInference.targetDimension === action.targetDimensionId && sourceInference.confidence >= ONE_SIDED_MIN_CONFIDENCE && !sourceInference.reasons.includes(COUNTERPARTY_IBAN_NOT_REGISTERED);
      if (requiresCurrencyReview(source, mirror)) return false;
      const compatibility = getTransferPairCompatibility(source, mirror, action.pairEvidence.maxDateGap);
      if (!compatibility || compatibility.conflictingComparableAmounts || !sameAmountToTheCent(compatibility.txAComparableAmount, action.distributionAmount)) return false;
      // A mirror paired in phase 1b is deleted only on the importer's signed direction opposite to the kept leg
      // (incoming beside a kept outgoing source), checked again at the final delete check (Astra rr1 C1).
      if (action.pairEvidence.kind === "reciprocal_target" &&
        signedBankTransactionDirection(mirror) !== (action.pairEvidence.sourceSide === "D" ? "outgoing" : "incoming")) return false;
      if (action.pairEvidence.kind === "reciprocal_target") {
        const mirrorInference = inferOneSidedTransfer(mirror, lookups, new Map());
        return hasTransferPairOriginEvidence(source, mirror, lookups) &&
          sourceInference.targetDimension === mirror.accounts_dimensions_id &&
          mirrorInference.targetDimension === source.accounts_dimensions_id &&
          !!getReciprocalTargetEvidence(source, mirror, sourceInference, mirrorInference, mapping.dimensionToIban);
      }
      // Re-run the Phase-1 admission predicate itself on the fresh rows. A
      // kept incoming leg (sourceSide "D") is the pair's incoming side.
      const keptIncoming = action.pairEvidence.sourceSide === "D";
      const [txOut, txIn] = keptIncoming ? [mirror, source] : [source, mirror];
      if (signedBankTransactionDirection(txIn) !== "incoming" || bankTransactionDirection(txOut) === "incoming") return false;
      if (hasUnverifiableCamtMarker(txOut) || hasUnverifiableCamtMarker(txIn)) return false;
      if (keptIncoming && verifiedCamtDirection(txIn) !== "incoming") return false;
      const evaluation = evaluateTransferPair(txOut, txIn, lookups, action.pairEvidence.maxDateGap);
      return evaluation.kind === "admitted" && sameAmountToTheCent(evaluation.comparableAmount, action.distributionAmount);
    };
    /**
     * B1 at the write: a journal labelled with either leg's bank reference, or
     * one moving this transfer under another label, may book it already (it can
     * appear after the plan was matched). So may one that began to move it since
     * the plan was matched, under no label or at an amount that a fee or the
     * other bank's exchange rate explains: what was there then, the matching has
     * weighed. `except` is the row's own registration journal.
     */
    const transferJournalClaimed = (legs: readonly Transaction[], journals: readonly Journal[], except?: number) => {
      const others = journals.filter(journal => except === undefined || journal.id !== except);
      if (journalsClaimingTransferReference(legs, others).length > 0) return true;
      const gap = Math.max(validateInterAccountDateGap(input.maxDateGap), action.pairEvidence?.maxDateGap ?? 0);
      const days = legs.map(leg => toUtcDay(leg.date));
      const source = legs.find(leg => leg.id === action.confirmedTxId) ?? legs[0]!;
      if (otherLabelledTransferJournals(others, source, action.targetDimensionId, action.distributionAmount,
        Math.min(...days) - gap * 86_400_000, Math.max(...days) + gap * 86_400_000).length > 0) return true;
      // This run's own registrations and those of another row of a leg's account book other transfers.
      const booksOther = (journal: Journal) => journal.operation_type === "TRANSACTION" && journal.operations_id != null &&
        (ownConfirmed.has(journal.operations_id) || ledgerAtMatch.rows.some(row => row.id === journal.operations_id &&
          legs.every(leg => leg.id !== row.id) && legs.some(leg => leg.accounts_dimensions_id === row.accounts_dimensions_id)));
      const moving = (list: readonly Journal[]) => [
        ...nearbyTransferJournals(list, source, action.targetDimensionId, action.distributionAmount, booksOther),
        ...feeDifferingTransferJournals(list, { dimensionId: source.accounts_dimensions_id, targetDim: action.targetDimensionId,
          amountsEur: [action.distributionAmount], date: source.date, direction: signedBankTransactionDirection(source), maxGap: gap }, booksOther),
        ...exchangeDifferingTransferJournals(list, source, action.targetDimensionId, journalRegistersForeignRow(ledgerAtMatch.rows), booksOther),
      ];
      const weighed = new Set(moving(ledgerAtMatch.journals));
      return moving(others).some(id => !weighed.has(id));
    };
    const verifyTransferMaterial = async (source: Transaction) => {
      const expected = sourceExpected();
      if (!expected || !compareBankTransactionMaterial(expected, source).ok) return false;
      let mirror: Transaction | undefined;
      if (action.deleteTxId != null) {
        mirror = await api.transactions.get(action.deleteTxId);
        if (!action.mirrorMaterial || !compareBankTransactionMaterial(action.mirrorMaterial, mirror).ok || !isProjectTransaction(mirror)) return false;
      }
      const [bankAccounts, accountDimensions] = await Promise.all([api.readonly.getBankAccounts({fresh:true}), api.readonly.getAccountDimensions({fresh:true})]);
      if (action.mappingMaterial !== transferMappingMaterial(bankAccounts, accountDimensions)) return false;
      api.transactions.invalidateListCache();
      const finalSource=await api.transactions.get(action.confirmedTxId);
      if (!compareBankTransactionMaterial(expected,finalSource).ok) return false;
      if (action.deleteTxId!=null) {
        mirror=await api.transactions.get(action.deleteTxId);
        if (!action.mirrorMaterial || !compareBankTransactionMaterial(action.mirrorMaterial,mirror).ok || !isProjectTransaction(mirror)) return false;
      }
      return verifyPairEvidence(finalSource, mirror, bankAccounts, accountDimensions);
    };
    if (needsClientUpdate) {
      commands.push({
        id: reconClientUpdateCommandId(action.confirmedTxId),
        category: RECON_UPDATE_CLIENT_CATEGORY,
        prepare: async () => {
          api.transactions.invalidateListCache(); // uncached: gates the mutation below
          const fresh = await api.transactions.get(action.confirmedTxId);
          if (!(await verifyTransferMaterial(fresh))) return {outcome: "drift", error_code: "transaction_material_drift"};
          if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "transaction_not_project" };
          if (fresh.clients_id != null) return { outcome: "drift", error_code: "client_already_set" };
          return { outcome: "ready" };
        },
        mutate: async () => {
          try {
            await api.transactions.update(action.confirmedTxId, { clients_id: companyClientsId ?? undefined });
            logClientUpdate("reconcile_inter_account_transfers", action.confirmedTxId, companyClientsId);
            clientWritten = true;
            return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: action.confirmedTxId, outcome: "updated" }] };
          } catch (err) {
            if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown" };
            return { outcome: "failed", error_code: "client_update_failed", mutation_occurred: false };
          }
        },
      });
    }
    commands.push({
      id: reconTransferConfirmCommandId(action.confirmedTxId),
      category: RECON_CONFIRM_TRANSFER_CATEGORY,
      ...(needsClientUpdate ? { continues_previous: true } : {}),
      prepare: async () => {
        api.transactions.invalidateListCache(); // uncached: gates the mutation below
        const fresh = await api.transactions.get(action.confirmedTxId);
        if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "transaction_not_project" };
        const mirror = action.deleteTxId != null ? await api.transactions.get(action.deleteTxId) : undefined;
        checkedLegs = mirror ? [fresh, mirror] : [fresh];
        const ledger = await recheckJournals(checkedLegs);
        if (!ledger) return {outcome: "drift", error_code: "ledger_reads_disagree"};
        if (transferJournalClaimed(checkedLegs, ledger)) return {outcome: "drift", error_code: "transfer_journal_claimed"};
        if (!(await verifyTransferMaterial(fresh))) return {outcome: "drift", error_code: "transaction_material_drift"};
        if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "transaction_not_project" };
        if (roundMoney(fresh.amount) !== roundMoney(action.confirmedNominalAmount)) return { outcome: "drift", error_code: "amount_changed" };
        if (transactionCurrency(fresh) !== action.confirmedCurrency) return { outcome: "drift", error_code: "currency_changed" };
        return { outcome: "ready" };
      },
      mutate: async () => {
        let distribution;
        try {
          distribution = buildAccountDistribution(dimensionToAccountsId, action.targetDimensionId, action.distributionAmount);
        } catch {
          return { outcome: "failed", error_code: "distribution_unresolvable", mutation_occurred: false };
        }
        try {
          // The lock confirm_transaction holds: the other row confirmed since the check above has its journal by now.
          // No invalidation here: a confirm in this server clears the cached list, otherwise nothing is read again.
          const claimed = await api.transactions.withConfirmLock("own_transfer", async () => {
            const ledger = await recheckRunJournals(api.journals, runJournals, checkedLegs.map(leg => leg.date), ownConfirmed);
            if (runJournals.disagree) return "ledger_reads_disagree";
            if (transferJournalClaimed(checkedLegs, ledger)) return "transfer_journal_claimed";
            await api.transactions.confirm(action.confirmedTxId, [distribution], { autoFixClientsId: false, expectedTransaction: sourceExpected(), expectedLinkedInvoices: {} });
            return undefined;
          });
          if (claimed) return { outcome: "failed", error_code: claimed, mutation_occurred: false };
          sourceConfirmed = true;
          ownConfirmed.add(action.confirmedTxId);
          logAudit({
            tool: "reconcile_inter_account_transfers", action: "CONFIRMED", entity_type: "transaction",
            entity_id: action.confirmedTxId,
            summary: action.auditSummary,
            details: action.auditDetails,
          });
          return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: action.confirmedTxId, outcome: "confirmed" }] };
        } catch (err) {
          const refusal = accountBindingRefusal(err);
          if (refusal) {
            match.errors.push({ transaction_ids: [action.confirmedTxId], code: refusal.code,
              account_number: refusal.account_number, upstream_detail: refusal.upstream_detail, reason: refusal.next_action });
            return { outcome: "failed", error_code: refusal.code, mutation_occurred: false,
              failure_detail: confirmFailureDetail(err, "reconcile_inter_account_transfers", action.confirmedTxId, refusal.code) };
          }
          const failed = (code: string) => confirmFailureDetail(err, "reconcile_inter_account_transfers", action.confirmedTxId, code);
          if (err instanceof TransactionMaterialDriftError) return {outcome: "failed", error_code: err.category, mutation_occurred: err.mutation_occurred, known_objects: err.known_objects,
            failure_detail: failed(err.category)};
          if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown", failure_detail: failed("mutation_outcome_unknown") };
          const code = confirmRefusalErrorCode(err);
          return { outcome: "failed", error_code: code, mutation_occurred: false, failure_detail: failed(code) };
        }
      },
    });
    if (action.deleteTxId !== undefined) {
      const deleteTxId = action.deleteTxId;
      commands.push({
        id: reconDeleteDuplicateCommandId(deleteTxId),
        category: RECON_DELETE_DUPLICATE_CATEGORY,
        continues_previous: true,
        prepare: async () => {
          api.transactions.invalidateListCache(); // uncached: gates the mutation below
          let fresh = await api.transactions.get(deleteTxId);
          if (!fresh || !isProjectTransaction(fresh)) return { outcome: "drift", error_code: "duplicate_not_project" };
          if (!sourceConfirmed || !action.mirrorMaterial || !compareBankTransactionMaterial(action.mirrorMaterial, fresh).ok) return {outcome: "drift", error_code: "mirror_material_drift"};
          let source = await api.transactions.get(action.confirmedTxId);
          const expected = sourceExpected();
          if (!expected || source.status !== "CONFIRMED" || source.is_deleted || !compareBankTransactionMaterial(expected, {...source, status: expected.status!, items: []}).ok || expected.items.length) return {outcome: "drift", error_code: "confirmed_source_material_drift"};
          const [bankAccounts, accountDimensions] = await Promise.all([api.readonly.getBankAccounts({fresh:true}), api.readonly.getAccountDimensions({fresh:true})]);
          if (action.mappingMaterial !== transferMappingMaterial(bankAccounts, accountDimensions) || !verifyPairEvidence(source, fresh, bankAccounts, accountDimensions)) return {outcome: "drift", error_code: "bank_mapping_drift"};
          const allJournals = await recheckJournals([source, fresh]);
          if (!allJournals) return {outcome: "drift", error_code: "ledger_reads_disagree"};
          const journals = findRegistrationJournal(allJournals, action.confirmedTxId);
          if (journals.length !== 1) return {outcome: "drift", error_code: "registration_journal_unproven"};
          let journal = journals[0]!;
          if (transferJournalClaimed([source, fresh], allJournals, journal.id)) return {outcome: "drift", error_code: "transfer_journal_claimed"};
          if ((journal.postings?.length ?? 0)===0 && journal.id!=null) journal=await api.journals.get(journal.id);
          if(findRegistrationJournal([journal],action.confirmedTxId).length!==1) return {outcome:"drift",error_code:"registration_journal_unproven"};
          action.registrationJournalId = journal.id;
          // Journal/reference reads above may await another actor's correction.
          // Re-read source and make the reviewed mirror the final awaited read.
          const [finalBanks,finalDimensions]=await Promise.all([api.readonly.getBankAccounts({fresh:true}),api.readonly.getAccountDimensions({fresh:true})]);
          if(action.mappingMaterial!==transferMappingMaterial(finalBanks,finalDimensions)) return {outcome:"drift",error_code:"bank_mapping_drift"};
          // A new or changed candidate on either side may invalidate the
          // selection while confirmation is in flight. Unchanged alternatives
          // already weighed by the matcher (e.g. InstrId ties) remain valid.
          api.transactions.invalidateListCache();
          const listed = await api.transactions.listAll();
          if (!listed.some(tx => tx.id === deleteTxId && isProjectTransaction(tx))) return { outcome: "drift", error_code: "duplicate_not_project" };
          const others = await loadPendingTransactions(api, listed.filter(tx => tx.id !== deleteTxId && tx.id !== action.confirmedTxId));
          const maxGap = Math.max(validateInterAccountDateGap(input.maxDateGap), action.pairEvidence?.maxDateGap ?? 0);
          for (const other of others) {
            if (![source, fresh].some(leg => leg.accounts_dimensions_id !== other.accounts_dimensions_id &&
              getTransferPairCompatibility(leg, other, maxGap))) continue;
            const previous = pendingAtMatch.get(other.id!);
            if (!previous || !compareBankTransactionMaterial(previous, other).ok) {
              return { outcome: "drift", error_code: "pair_candidates_changed" };
            }
          }
          api.transactions.invalidateListCache();
          source=await api.transactions.get(action.confirmedTxId);
          fresh=await api.transactions.get(deleteTxId);
          if(!compareBankTransactionMaterial(action.mirrorMaterial,fresh).ok || !isProjectTransaction(fresh)) return {outcome:"drift",error_code:"mirror_material_drift"};
          if(source.status!=="CONFIRMED" || source.is_deleted || !compareBankTransactionMaterial(expected,{...source,status:expected.status!,items:[]}).ok || !verifyPairEvidence(source,fresh,finalBanks,finalDimensions)) return {outcome:"drift",error_code:"confirmed_source_material_drift"};
          const postings = (journal.postings ?? []).filter(p => !p.is_deleted);
          if (postings.some(p=>!positiveEurAmount(p,journal.cl_currencies_id).ok)) return {outcome:"drift",error_code:"registration_eur_unproven"};
          const targetAccount = dimensionToAccountsId.get(action.targetDimensionId);
          const sourceSide = action.pairEvidence!.sourceSide;
          const targetSide = sourceSide === "D" ? "C" : "D";
          const correct = postings.length === 2 && postings.some(p => p.accounts_id === expected.accounts_id && p.accounts_dimensions_id === expected.accounts_dimensions_id && p.type === sourceSide && sameAmountToTheCent(p.base_amount ?? p.amount, action.distributionAmount))
            && postings.some(p => p.accounts_id === targetAccount && p.accounts_dimensions_id === action.targetDimensionId && p.type === targetSide && sameAmountToTheCent(p.base_amount ?? p.amount, action.distributionAmount));
          if (!correct) return {outcome: "drift", error_code: "registration_postings_mismatch"};
          const distributionProof=confirmedDistributionEvidence(source, [buildAccountDistribution(dimensionToAccountsId, action.targetDimensionId, action.distributionAmount)]);
          if (!distributionProof.ok) return {outcome: "drift", error_code: "confirmed_distribution_drift"};
          action.linkageEvidence=distributionProof.linkage_absent?"absent_actual_journal_proves_distribution":"get_distribution";
          return { outcome: "ready" };
        },
        mutate: async () => {
          try {
            await api.transactions.delete(deleteTxId);
            logAudit({
              tool: "reconcile_inter_account_transfers", action: "DELETED", entity_type: "transaction",
              entity_id: deleteTxId,
              summary: action.deleteAuditSummary ?? `Deleted duplicate mirror row ${deleteTxId} after confirming ${action.confirmedTxId}`,
              details: action.deleteAuditDetails ?? { paired_confirmed_id: action.confirmedTxId },
            });
            return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: deleteTxId, outcome: "deleted" }] };
          } catch (err) {
            if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown" };
            return { outcome: "failed", error_code: "delete_failed", mutation_occurred: false };
          }
        },
      });
    }
  }

  for (const action of match.mirrorDeleteActions ?? []) {
    // Every read gates the delete: the row must still be the reviewed PROJECT
    // row, and the journal must still book its confirmed counterpart with the
    // same posting, currency, origin and direction evidence as the proposal.
    const verifyMirror = async (): Promise<string | undefined> => {
      const [bankAccounts, accountDimensions] = await Promise.all([
        api.readonly.getBankAccounts({ fresh: true }),
        api.readonly.getAccountDimensions({ fresh: true }),
      ]);
      const companyLegalName = match.invoiceInfo.invoice_company_name ?? "";
      const lookups = { ...buildBankAccountLookups(bankAccounts, accountDimensions), companyLegalName,
        companyName: normalizeCompanyName(companyLegalName), targetAccountsDimensionsId: input.targetAccountsDimensionsId };
      api.transactions.invalidateListCache();
      const row = await api.transactions.get(action.transactionId);
      if (!row || !isProjectTransaction(row)) return "mirror_not_project";
      if (!compareBankTransactionMaterial(action.material, row).ok) return "mirror_material_drift";
      const counterpart = await api.transactions.get(action.counterpartTransactionId);
      if (!counterpart || counterpart.is_deleted || counterpart.status !== "CONFIRMED"
        || counterpart.accounts_dimensions_id !== action.targetDimensionId
        || !sameAmountToTheCent(counterpart.amount, action.material.amount ?? Number.NaN)) return "mirror_counterpart_drift";
      api.journals.invalidateListCache();
      const journals = await api.journals.listAllWithPostings();
      const journal = journals.find(j => j.id === action.journalId);
      if (!journal || journal.is_deleted || journal.registered !== true || journal.operation_type !== "TRANSACTION"
        || journal.operations_id !== action.counterpartTransactionId) return "mirror_journal_drift";
      // Sides alone are not enough: the journal must still move the reviewed
      // plain-EUR amount (the matching pass's journalMovesTransfer coverage).
      if (!hasMirrorPostingEvidence(row, counterpart, action.targetDimensionId, journal, lookups)
        || !journalMovesTransfer(journal, row, action.targetDimensionId, action.material.amount ?? Number.NaN)) return "mirror_journal_drift";
      const maxGap = validateInterAccountDateGap(input.maxDateGap);
      if (!(Math.abs(toUtcDay(row.date) - toUtcDay(journal.effective_date)) <= maxGap * 86_400_000)) return "mirror_journal_drift";
      api.transactions.invalidateListCache();
      const listed = await api.transactions.listAll();
      if (!listed.some(tx => tx.id === row.id && isProjectTransaction(tx))) return "mirror_not_project";
      // The command re-reads the reviewed row last, after this competing-row scan.
      const pending = await loadPendingTransactions(api, listed.filter(tx => tx.id !== row.id));
      if (competingMirrors(pending, row, action.targetDimensionId, row.amount, journal.effective_date, maxGap, lookups, new Map()).length) {
        return "mirror_not_unique";
      }
      if (otherPossibleBookings(journals, listed, row, action.targetDimensionId, row.amount, action.journalId,
        journalsTakenByOtherRows(match.skippedAlreadyHandled, listed, { transaction_id: action.transactionId }), maxGap).length > 0) return "mirror_not_unique";
      return undefined;
    };
    commands.push({
      id: reconDeleteProposedMirrorCommandId(action.transactionId),
      category: RECON_DELETE_PROPOSED_MIRROR_CATEGORY,
      prepare: async () => {
        const drift = await verifyMirror();
        if (drift) return { outcome: "drift", error_code: drift };
        // The journal read may await another actor: make the row the final read.
        api.transactions.invalidateListCache();
        const row = await api.transactions.get(action.transactionId);
        if (!row || !isProjectTransaction(row) || !compareBankTransactionMaterial(action.material, row).ok) {
          return { outcome: "drift", error_code: "mirror_material_drift" };
        }
        return { outcome: "ready" };
      },
      mutate: async () => {
        try {
          await api.transactions.delete(action.transactionId);
          logAudit({
            tool: "reconcile_inter_account_transfers", action: "DELETED", entity_type: "transaction",
            entity_id: action.transactionId,
            summary: `Deleted proposed mirror row ${action.transactionId} of confirmed transaction ${action.counterpartTransactionId} (journal ${action.journalId})`,
            details: { journal_id: action.journalId, counterpart_transaction_id: action.counterpartTransactionId, delete_proposed_mirrors: true },
          });
          return { outcome: "completed", known_objects: [{ entity_type: "transaction", entity_id: action.transactionId, outcome: "deleted" }] };
        } catch (err) {
          if (err instanceof MutationIndeterminateError) return { outcome: "indeterminate", error_code: "mutation_outcome_unknown" };
          return { outcome: "failed", error_code: "delete_failed", mutation_occurred: false };
        }
      },
    });
  }

  const errorsBeforeExecution = match.errors.length;
  const executionReport = await runReconCommands(commands, "reconcile_inter_account_transfers");
  const completedIds = new Set(executionReport.command_partitions.completed.map(item => item.command_id));
  // Every planned item ends confirmed or as an error row naming its outcome, so
  // error_count can never read 0 for a run that stopped part-way (H6, live 2026-12-19).
  // A row the confirm itself already reported (account_not_bank_bindable) is not repeated.
  const reportedDuringExecution = new Set(match.errors.slice(errorsBeforeExecution).flatMap(row => row.transaction_ids));
  const recordIncomplete = (transactionIds: number[], outcome: ReconItemOutcome, reason = outcome.reason!) => {
    if (transactionIds.some(id => reportedDuringExecution.has(id))) return;
    match.errors.push({ transaction_ids: transactionIds, code: RECON_EXECUTION_INCOMPLETE, reason,
      execution_status: outcome.status as Exclude<ReconItemStatus, "confirmed">,
      ...(outcome.code !== undefined ? { failure_code: outcome.code } : {}),
      ...(outcome.failure_detail !== undefined ? { failure_detail: outcome.failure_detail } : {}) });
  };
  const transferOutcome = (transactionId: number) => reconItemOutcome(executionReport, transactionId,
    [reconClientUpdateCommandId(transactionId), reconTransferConfirmCommandId(transactionId)]);
  for (const row of match.skippedAlreadyHandled) {
    if (completedIds.has(reconDeleteProposedMirrorCommandId(row.transaction_id))) row.mirror_deleted = true;
  }
  for (const action of match.mirrorDeleteActions ?? []) {
    const outcome = reconItemOutcome(executionReport, action.transactionId, [reconDeleteProposedMirrorCommandId(action.transactionId)]);
    if (outcome.status === "confirmed") continue;
    recordIncomplete([action.transactionId], outcome,
      `Proposed mirror row ${action.transactionId} was not deleted (${outcome.status}${outcome.code !== undefined ? `: ${outcome.code}` : ""}). Re-read it and run a fresh dry run before retrying.`);
  }
  for (const pair of match.matchedPairs) {
    // keep_side "incoming" (#11) confirms the incoming leg and deletes the outgoing one.
    const keptIncoming = pair.kept_side === "incoming";
    const confirmedId = keptIncoming ? pair.incoming_transaction_id : pair.outgoing_transaction_id;
    const deletedId = keptIncoming ? pair.outgoing_transaction_id : pair.incoming_transaction_id;
    const action=match.confirmActions.find(action=>action.confirmedTxId===confirmedId);
    if(action?.registrationJournalId!=null)pair.registration_journal_id=action.registrationJournalId;
    if(action?.linkageEvidence)pair.linkage_evidence=action.linkageEvidence;
    const outcome = transferOutcome(confirmedId);
    const confirmed = outcome.status === "confirmed";
    const deleted = completedIds.has(reconDeleteDuplicateCommandId(deletedId));
    pair.status = outcome.status;
    if (!confirmed) {
      if (outcome.code !== undefined) pair.failure_code = outcome.code;
      if (outcome.failure_detail !== undefined) pair.failure_detail = outcome.failure_detail;
      recordIncomplete([pair.outgoing_transaction_id, pair.incoming_transaction_id], outcome);
    }
    // The confirm went through but the duplicate leg's delete did not (failed, indeterminate or not attempted):
    // an error row with the delete's outcome, recorded like a mirror delete's.
    const recordOrphan = () => {
      const deleteOutcome = reconItemOutcome(executionReport, deletedId, [reconDeleteDuplicateCommandId(deletedId)]);
      pair.incoming_note = deleteOutcome.status === "indeterminate"
        ? `Transaction ${confirmedId} was confirmed; the outcome of deleting row ${deletedId} is unknown (it may be deleted). Re-read both transactions and the registration journal before any correction; do not retry automatically.`
        : `Transaction ${confirmedId} was confirmed; row ${deletedId} was retained. Re-read both transactions and the registration journal for manual review before any correction. See execution_report for the stop reason.`;
      match.errors.push({ transaction_ids: [pair.outgoing_transaction_id, pair.incoming_transaction_id],
        ...(action?.registrationJournalId != null ? { journal_id: action.registrationJournalId } : {}),
        code: RECON_EXECUTION_INCOMPLETE, reason: pair.incoming_note,
        execution_status: deleteOutcome.status as Exclude<ReconItemStatus, "confirmed">,
        ...(deleteOutcome.code !== undefined ? { failure_code: deleteOutcome.code } : {}),
        ...(deleteOutcome.failure_detail !== undefined ? { failure_detail: deleteOutcome.failure_detail } : {}) });
    };
    if (keptIncoming) {
      pair.incoming_action = confirmed ? "confirmed" : "not_confirmed";
      pair.outgoing_action = deleted ? "deleted" : confirmed ? "orphan" : "would_delete_duplicate";
      if (confirmed && !deleted) recordOrphan();
      continue;
    }
    if (deleted) {
      pair.incoming_action = "deleted";
    } else if (confirmed) {
      pair.incoming_action = "orphan";
      recordOrphan();
    } else {
      pair.incoming_action = "would_delete_duplicate";
    }
  }
  for (const single of match.matchedOneSided) {
    const outcome = transferOutcome(single.transaction_id);
    single.status = outcome.status;
    if (outcome.status === "confirmed") continue;
    if (outcome.code !== undefined) single.failure_code = outcome.code;
    if (outcome.failure_detail !== undefined) single.failure_detail = outcome.failure_detail;
    recordIncomplete([single.transaction_id], outcome);
  }

  return { ok: true, data: { match, executionReport } };
}
