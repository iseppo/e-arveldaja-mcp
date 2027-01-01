import { stopBeforeNextItem } from "../invocation-stop.js";
import { recheckRunJournals, type RunJournalReads } from "./journal-recheck.js";
import { vatRatesInForceOn } from "../estonian-tax-rules.js";
import { retainedEarningsAccounts, shareCapitalAccountsTouched } from "../equity-journal-guard.js";
import { AccountingRulesInvalidError } from "../accounting-rules.js";
import { plainFailureOutcome as fail, plainSuccessOutcome as ok, type OperationOutcome } from "../operation-outcome.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { safeJsonParse, tagNotes } from "../tools/crud/shared.js";
import { isCompanyVatRegistered } from "../company-vat-status.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { ExecutionPlanInput, PlanData, PlanRecord } from "../plan-store.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { Account, Client, CreatePurchaseInvoiceData, PurchaseInvoice, PurchaseInvoiceItem, SaleInvoice, Transaction } from "../types/api.js";
import { roundMoney } from "../money.js";
import { DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION, PARTLY_SETTLED_NEXT_ACTION, snapshotBankTransaction, compareBankTransactionMaterial, snapshotLinkedInvoice, TransactionMaterialDriftError } from "../banking/transaction-material-snapshot.js";
import { bankConfirmationPartial } from "../banking/confirmation-outcome.js";
import { withPurchaseInvoiceLock, scanPurchaseIntakeDuplicates } from "../documents/purchase-invoice-lock.js";
import { draftFingerprint, draftReadbackMismatches } from "../documents/purchase-draft-verification.js";
import { registeredMaterialFingerprint } from "../purchase-invoice-draft-fingerprint.js";
import { InvoiceCreationError, type CreatedDraftCleanup } from "../api/purchase-invoices.api.js";
import { MutationIndeterminateError } from "../mutation-outcome.js";
import { accountBindingRefusal, type AccountBindingRefusal } from "../banking/account-binding-refusal.js";
import { reportProgress } from "../progress.js";
import { logAudit } from "../audit-log.js";
import { createWithFollowUpAudit } from "../documents/purchase-creation-audit.js";
import { isProjectTransaction } from "../transaction-status.js";
import { bankTransactionDirection, signedBankTransactionDirection, storedTypeContradictsMarker } from "../bank-transaction-direction.js";
import { isNotFoundHttpError } from "../http-client.js";
import { isLiveClient } from "../api/clients.api.js";
import type { AccountDimension, BankAccount, Journal } from "../types/api.js";
import { BookingGuard } from "../booking-guard.js";
import { normalizeCompanyName } from "../company-name.js";
import { buildBankAccountLookups } from "../tools/inter-account-utils.js";
import {
  bankReferenceLookupKey,
  extractCamtDescriptionMetadata,
  legacyTruncatedCamtMarkerHint,
  storedBankReferenceLookupKey,
} from "../camt/duplicate-identity.js";
import { buildCamtJournalCoverageContext, classifyCamtJournalCoverage, type CamtJournalCoverage } from "../camt/journal-coverage.js";
import type { ParsedCamtEntry } from "../camt/types.js";
import {
  counterpartyIbanOf,
  isCamtCounterpartyIbanOmitted,
  hasUnverifiableCamtMarker,
  inferOneSidedTransfer,
  type OneSidedInference,
} from "../banking/reconciliation/inter-account-matcher.js";
import {
  buildCounterpartyBookingHistory,
  lookupCounterpartyHistory,
  type CounterpartyBookingHistory,
  type CounterpartyHistoryResult,
  type CounterpartyHistorySuggestion,
} from "./counterparty-booking-history.js";
// canonicalBusinessText strips the display sandbox to recover the EXECUTABLE
// business value (M10). It is NOT wrapUntrustedOcr — the operation never wraps
// for output; the presenter owns all output-time sandboxing. Where the mutation
// loop must embed an untrusted fragment (a remitter-controlled counterparty, an
// upstream error body) into a note, it sandboxes just that span through the
// injected `wrapUntrustedText`, so this module never imports wrapUntrustedOcr.
// Note prose is otherwise server-authored and stays unfenced — a new notes.push
// that interpolates untrusted text must wrap that span itself.
import { canonicalBusinessText } from "../mcp-json.js";
import { applyPurchaseVatDefaults, fillArticleAccount, getPurchaseArticlesWithVat } from "../tools/purchase-vat-defaults.js";
import { NEEDS_STANDARD_PROFILE, textForProfile } from "../tool-profile.js";
import { validateItemDimensions } from "../account-validation.js";
import {
  type TransactionClassificationCategory,
  categorizeTransactionGroup,
  deriveAutoBookedNetAmount,
  deriveAutoBookedVatPrice,
  getAutoBookedVatConfig,
} from "../tools/receipt-extraction.js";
import { buildClassificationReviewGuidance } from "../estonian-accounting-guidance.js";
import { DEFAULT_ACCOUNTS_RECEIVABLE, DEFAULT_LIABILITY_ACCOUNT } from "../accounting-defaults.js";
import { isAmbiguousPostCreateFailure } from "../documents/create-outcome.js";
import { resolveClassificationSuggestion, resolveSupplierFromTransaction } from "./classification-resolution.js";
import {
  type ClassifiedTransactionGroupResult,
  type ClassifiedTransactionSuggestion,
  type PartialClassificationMutation,
  type PartialClassificationStatus,
  type TransactionGroup,
  type ExistingInvoiceMatch,
  type ClassificationPayrollGuidance,
  type ClassificationPayrollReview,
} from "./classification-types.js";
import { PAYROLL_REMAINDER_ROUTE_CODE, payrollPaymentGuidance, payrollRemainderRoutes, type PayrollRemainderRoute } from "../banking/payroll-remainder-route.js";
import {
  isPayrollLiabilityAccount, payrollLiabilityCandidates, resolvePayrollLiability, salaryPaymentEvidence, STANDARD_PAYROLL_LIABILITY_ACCOUNT,
} from "../banking/salary-payment.js";
import { SalaryPaymentRefusedError } from "../banking/salary-payment-guard.js";
import {
  buildOwnerCounterpartySet,
  existingInvoiceMatch,
  extractClassificationGroups,
  findExistingInvoiceMatch,
  groupTransactionsByCounterparty,
  invoiceClassificationStatus,
  OPEN_INVOICE_NEAR_AMOUNT,
  shouldProcessExpenseAsPurchaseInvoice,
  transactionClassificationStatus,
} from "./classification-policy.js";

const STOPPED_NOTE = "The call was stopped: the remaining payments were not started.";

// Typed classification operations. The interface references NO MCP types — inputs
// and results are plain typed data and the operation returns UNWRAPPED domain
// data. The presenter (./classification-presenter.js) owns ALL wrapUntrustedOcr
// (the analyze double-wrap of counterparty/description and the compact surface)
// plus the workflow / batch-execution envelope builders.
//
// The critical invariants are preserved EXACTLY: classifications_json is a
// pass-through frozen projection (no digest/plan binding); apply re-fetches each
// transaction by id and re-resolves the suggestion server-side; M10 de-sandboxes
// counterparty text with canonicalBusinessText BEFORE it drives rule-matching /
// audit; the three staged mutations (create+set-totals, confirm invoice, confirm
// transaction) stay distinct and guarded; an ambiguous post-create failure is
// surfaced as mutation_indeterminate and NEVER retried; a 404 skips while a
// transient 503/timeout/network is rethrown → group failed.

// P0-2: the execution-plan domain that binds a reviewed dry_run_apply preview to
// its execute_apply. A consumed handle is scope-bound (connection/company/profile)
// and consume-once; the fingerprint below proves the FRESH executable effect
// (which transactions, in which category/apply_mode, resolved to which supplier +
// booking) equals the reviewed one before the first API write.
export const BANK_CLASSIFICATION_PLAN_DOMAIN = "bank_classification";

/** Injected at the MCP boundary so this module never imports wrapUntrustedOcr.
 * Used only to sandbox an OCR-origin error message embedded in a note. */
export type WrapUntrustedText = (text: string | undefined | null) => string | undefined;

export interface UnmatchedAnalysisInput {
  accountsDimensionsId: number;
  dateFrom?: string;
  dateTo?: string;
}

/** A row the ledger context took out of classification. `counterparty` is raw
 * bank-statement text — the presenter wraps it. */
interface PartitionedRowBase {
  transaction_id: number;
  date: string;
  amount: number;
  counterparty?: string;
  next_action: string;
}

/** A journal books this row's bank reference: the PROJECT row is redundant. */
export interface AlreadyBookedRow extends PartitionedRowBase {
  journal_ids: number[];
  strength: "reference";
}

/** A transfer between own accounts; never classified or booked here. */
export interface OwnTransferRow extends PartitionedRowBase {
  /** null: no single own target (shared own IBAN, or a name-only match). */
  target_dimension_id: number | null;
  candidate_dimension_ids?: number[];
  confidence: number;
  reasons: string[];
}

/** Something in the ledger may already book this row; compare before acting. */
export interface PossibleDuplicateRow extends PartitionedRowBase {
  journal_ids: number[];
  code: string;
}

/** The row may pay an open invoice: reconcile it, never classify or book it here.
 * `invoice_number` / `matched_reference` are import-origin text — the presenter wraps them. */
export interface InvoiceMatchedRow extends PartitionedRowBase, ExistingInvoiceMatch {}

/** UNWRAPPED analysis result. `groups[].{normalized_counterparty,
 * display_counterparty}` and `transactions[].{description,bank_account_name}`
 * carry raw bank-statement text — the presenter wraps them. */
export interface UnmatchedAnalysisResult {
  accountsDimensionsId: number;
  dateFrom?: string;
  dateTo?: string;
  totalUnconfirmed: number;
  /** Rows classified into `groups` (the partitioned rows below are not counted). */
  totalUnmatched: number;
  categoryCounts: Record<string, number>;
  groups: ClassifiedTransactionGroupResult[];
  /** Rows that may pay an open sale/purchase invoice, taken out before the ledger check. */
  invoiceMatched: InvoiceMatchedRow[];
  alreadyBooked: AlreadyBookedRow[];
  ownTransfers: OwnTransferRow[];
  possibleDuplicates: PossibleDuplicateRow[];
  /** invoiceMatched + alreadyBooked + ownTransfers + possibleDuplicates. */
  totalPartitionedOut: number;
  /** Set when journals/bank accounts could not be read: no partition and no history ran. */
  ledgerContextUnavailable?: string;
}

export interface ApplyClassificationsInput {
  /** The pass-through frozen projection — a string or already-parsed object,
   * exactly as `apply_transaction_classifications` receives it. It is a
   * SELECTION/proposal only: at execute the server re-derives the canonical
   * effect and rejects any material difference vs the reviewed plan as drift. */
  classificationsJson: unknown;
  execute?: boolean;
  /** REQUIRED for execute (execute===true). The consume-once handle minted by
   * the matching dry_run_apply. A missing/replayed/out-of-scope/expired handle
   * fails closed BEFORE any API write. Ignored on dry run. */
  planHandle?: string;
}

export interface ApplyClassificationGroupResult {
  category: TransactionClassificationCategory;
  counterparty: string;
  status: "applied" | "skipped" | "dry_run_preview" | "failed";
  notes: string[];
  transactions: number[];
  /** An account_distribution group: its rows are confirmed straight to a GL account; no purchase invoice is created. */
  direct_confirmation?: true;
  /** Dry run: the purchase invoices execute would create, one per transaction that was not skipped. */
  would_create_invoices?: number;
  direct_partials?: Array<{
    transaction_id: number;
    confirmation: "unknown" | "not_attempted" | "failed";
    client_update?: { to: number; outcome: "updated" | "unknown" };
    automatic_retry_forbidden: true;
  }>;
  created_invoice_ids?: number[];
  linked_transaction_ids?: number[];
  partial_mutations?: PartialClassificationMutation[];
  creation_partial?: { attempted_transaction_id?: number; created_invoice_id?: number; cleanup: CreatedDraftCleanup; automatic_retry_forbidden: true };
  linked_pairs?: Array<{ transaction_id: number; invoice_id: number }>;
  review_reasons?: Array<(AccountBindingRefusal | ClassificationPayrollReview) & { transaction_id: number }>;
}

export interface ApplyClassificationsResult {
  mode: "DRY_RUN" | "EXECUTED";
  dryRun: boolean;
  summary: { applied: number; skipped: number; dry_run_preview: number; failed: number };
  results: ApplyClassificationGroupResult[];
  /** Minted on dry run only: the consume-once handle the caller must present to
   * execute_apply. Undefined after an execute. */
  planHandle?: string;
}

export interface ClassificationOperations {
  analyzeUnmatched(input: UnmatchedAnalysisInput): Promise<OperationOutcome<UnmatchedAnalysisResult>>;
  applyClassifications(input: ApplyClassificationsInput): Promise<OperationOutcome<ApplyClassificationsResult>>;
}

/** The outcome of the single per-transaction fetch done in the fingerprint pass,
 * reused by the mutation loop so a bookable transaction is fetched exactly once
 * before the post-create freshness re-read. */
type GatherOutcome =
  | { readonly kind: "ok"; readonly transaction: Transaction }
  | { readonly kind: "gone" }
  | { readonly kind: "deleted" }
  | { readonly kind: "confirmed" }
  | { readonly kind: "non_project"; readonly status?: string }
  | { readonly kind: "error"; readonly error: unknown };

/** Same material booking projection at plan time and immediately before writes. */
function classificationBooking(
  supplier: Client | undefined,
  suggestion: ClassifiedTransactionSuggestion,
  purchaseItem: PurchaseInvoiceItem,
  transaction: Transaction,
  netAmount: number,
  grossAmount: number,
  vatPrice: number,
): PlanRecord {
  return stripUndefinedDeep({
    supplier_client_id: supplier?.id ?? null,
    supplier_name: supplier?.name !== undefined ? canonicalBusinessText(supplier.name) : null,
    invoice_number: `AUTO-TX-${transaction.id}`,
    purchase_article_id: suggestion.purchase_article_id ?? null,
    purchase_account_id: purchaseItem.purchase_accounts_id ?? null,
    purchase_account_dimensions_id: purchaseItem.purchase_accounts_dimensions_id ?? null,
    liability_account_id: suggestion.liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
    vat_rate_dropdown: purchaseItem.vat_rate_dropdown ?? null,
    vat_accounts_id: purchaseItem.vat_accounts_id ?? null,
    vat_accounts_dimensions_id: purchaseItem.vat_accounts_dimensions_id ?? null,
    cl_vat_articles_id: purchaseItem.cl_vat_articles_id ?? null,
    reversed_vat_id: purchaseItem.reversed_vat_id ?? null,
    net_amount: netAmount,
    gross_amount: grossAmount,
    vat_price: vatPrice,
  }) as PlanRecord;
}

// --- F6 ledger context --------------------------------------------------------

interface LedgerContext {
  readonly journals: Journal[];
  readonly bankAccounts: BankAccount[];
  readonly accountDimensions: AccountDimension[];
  readonly companyLegalName: string;
}

interface LedgerPartition {
  alreadyBooked: AlreadyBookedRow[];
  ownTransfers: OwnTransferRow[];
  possibleDuplicates: PossibleDuplicateRow[];
  remaining: Transaction[];
}

/**
 * Every account an invoice settles on: the default payable/receivable plus the
 * liability and receivable accounts of all purchase and sale invoices, paid
 * included. A payment booked there settles an invoice, not a direct booking.
 */
function invoiceLedgerAccountIds(purchases: readonly PurchaseInvoice[], sales: readonly SaleInvoice[]): ReadonlySet<number> {
  const ids = new Set<number>([DEFAULT_LIABILITY_ACCOUNT, DEFAULT_ACCOUNTS_RECEIVABLE]);
  for (const invoice of purchases) if (typeof invoice.liability_accounts_id === "number") ids.add(invoice.liability_accounts_id);
  for (const invoice of sales) if (typeof invoice.receivable_accounts_id === "number") ids.add(invoice.receivable_accounts_id);
  return ids;
}

async function loadLedgerContext(api: ApiContext, readJournals = () => api.journals.listAllWithPostings()): Promise<LedgerContext | undefined> {
  try {
    const [journals, bankAccounts, accountDimensions, invoiceInfo] = await Promise.all([
      readJournals(),
      api.readonly.getBankAccounts(),
      api.readonly.getAccountDimensions(),
      api.readonly.getInvoiceInfo(),
    ]);
    return { journals, bankAccounts, accountDimensions, companyLegalName: invoiceInfo.invoice_company_name ?? "" };
  } catch {
    return undefined;
  }
}

/** The direction a row proves: a signed marker whose checksum (when it has one) verifies. */
function trustedDirection(transaction: Transaction): "incoming" | "outgoing" | undefined {
  return hasUnverifiableCamtMarker(transaction) ? undefined : signedBankTransactionDirection(transaction);
}

/** The stored row as a CAMT entry, so WP1's journal-coverage predicate judges it. */
function coverageEntry(transaction: Transaction, direction: ParsedCamtEntry["direction"]): ParsedCamtEntry {
  // The raw reference whose key is the row's stored (checksum-verified) key.
  const key = storedBankReferenceLookupKey(transaction);
  const reference = key === undefined
    ? undefined
    : [transaction.bank_ref_number ?? undefined, extractCamtDescriptionMetadata(transaction.description).bank_ref_number]
      .find(candidate => bankReferenceLookupKey(candidate) === key);
  return {
    date: transaction.date,
    amount: transaction.amount,
    currency: transaction.cl_currencies_id || "EUR",
    direction,
    counterparty_iban: counterpartyIbanOf(transaction) || undefined,
    bank_reference: reference,
    duplicate: false,
    duplicate_transaction_ids: [],
  };
}

function compareAction(journalIds: number[]): string {
  const target = journalIds.length > 0 ? `journal ${journalIds.join(", ")}` : "the own-account transfer journals of this date and amount";
  return `compare with ${target}; if it books this movement, delete the PROJECT row after explicit owner approval; otherwise classify normally`;
}

/**
 * Take out of classification every row the ledger already explains: a journal
 * that books its bank reference (alreadyBooked), any weaker journal hit
 * (possibleDuplicates), and transfers between own accounts (ownTransfers).
 * Returns a reason string when the bank account cannot be resolved.
 */
function partitionByLedgerContext(
  api: ApiContext,
  rows: Transaction[],
  ledgerTransactions: Transaction[],
  ledger: LedgerContext,
  dimensionId: number,
): LedgerPartition | string {
  const accountId: unknown = ledger.accountDimensions.find(dimension => dimension.id === dimensionId && !dimension.is_deleted)?.accounts_id;
  if (typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId <= 0) {
    return `The bank account of dimension ${dimensionId} could not be resolved, so journals, own transfers and booking history were not checked.`;
  }
  const lookups = buildBankAccountLookups(ledger.bankAccounts, ledger.accountDimensions);
  const toCamt = (direction: "incoming" | "outgoing") => direction === "incoming" ? "CRDT" as const : "DBIT" as const;
  // An unproven direction is checked both ways and can only reach review.
  const entriesFor = (transaction: Transaction): ParsedCamtEntry[] => {
    const direction = trustedDirection(transaction);
    return direction ? [coverageEntry(transaction, toCamt(direction))] : [coverageEntry(transaction, "CRDT"), coverageEntry(transaction, "DBIT")];
  };
  // Exclusivity (one journal books one movement) is judged over every PROJECT
  // row of the dimension, not only the date-filtered selection being classified.
  const selectedIds = new Set(rows.map(transaction => transaction.id));
  const competing = [
    ...rows,
    ...ledgerTransactions.filter(transaction => transaction.accounts_dimensions_id === dimensionId &&
      isProjectTransaction(transaction) && !selectedIds.has(transaction.id)),
  ];
  const hashOnlyKey = (transaction: Transaction) => coverageEntry(transaction, "CRDT").bank_reference === undefined
    ? storedBankReferenceLookupKey(transaction)
    : undefined;
  const coverageContext = buildCamtJournalCoverageContext({
    snapshot: {
      journals: ledger.journals,
      accountId,
      bankAccounts: ledger.bankAccounts,
      accountDimensions: ledger.accountDimensions,
      interAccountResolver: (journals, ownDimensionIds) => BookingGuard.fromSnapshot(api, journals, ownDimensionIds),
    },
    dimensionId,
    entries: competing.map(transaction => entriesFor(transaction)[0]!),
    entryReferenceKeys: competing.map(hashOnlyKey),
    ledgerTransactions,
  });
  const inferenceLookups = {
    ownIbanToDimension: lookups.ownIbanToDimension,
    dimensionToIban: lookups.dimensionToIban,
    ownIbansWithoutDimension: lookups.ownIbansWithoutDimension,
    companyName: normalizeCompanyName(ledger.companyLegalName),
    companyLegalName: ledger.companyLegalName,
    targetAccountsDimensionsId: undefined,
  };
  const inferenceCache = new Map<number, OneSidedInference>();

  const partition: LedgerPartition = {
    alreadyBooked: [],
    ownTransfers: [],
    possibleDuplicates: [],
    remaining: [],
  };
  const storedKeyCounts = new Map<string, number>();
  for (const transaction of competing) {
    const key = storedBankReferenceLookupKey(transaction);
    if (key !== undefined) storedKeyCounts.set(key, (storedKeyCounts.get(key) ?? 0) + 1);
  }
  for (const transaction of rows) {
    if (transaction.id === undefined) {
      partition.remaining.push(transaction);
      continue;
    }
    const base = {
      transaction_id: transaction.id,
      date: transaction.date,
      amount: transaction.amount,
      ...(transaction.bank_account_name ? { counterparty: transaction.bank_account_name } : {}),
    };

    // A contradictory IBAN cannot justify either an expense or deleting a
    // purported transfer mirror, even if a journal happens to match.
    const inference = inferOneSidedTransfer({ ...transaction, bank_account_no: counterpartyIbanOf(transaction) }, inferenceLookups, inferenceCache);
    if (inference.selfIban) {
      partition.ownTransfers.push({
        ...base, target_dimension_id: null, confidence: 0, reasons: inference.reasons,
        next_action: "The counterparty IBAN points to the source account. Verify the bank statement and correct the row before booking.",
      });
      continue;
    }

    // A marker that kept only the reference hash still carries the identity key.
    const storedKey = hashOnlyKey(transaction);
    const hits = entriesFor(transaction)
      .map(entry => classifyCamtJournalCoverage(entry, coverageContext, storedKey))
      .filter((coverage): coverage is Exclude<CamtJournalCoverage, { kind: "none" }> => coverage.kind !== "none")
      // A repeated hash-only key cannot prove which row a journal books.
      .map(coverage => storedKey !== undefined && coverage.kind === "identity" && (storedKeyCounts.get(storedKey) ?? 0) > 1
        ? { kind: "review" as const, code: "camt_journal_conflict" as const, journal_ids: coverage.journal_ids }
        : coverage);
    if (hits.length === 1 && hits[0]!.kind === "identity" && trustedDirection(transaction)) {
      partition.alreadyBooked.push({
        ...base,
        journal_ids: hits[0]!.journal_ids,
        strength: "reference",
        next_action: `verify that journal ${hits[0]!.journal_ids.join(", ")} books this movement, then ${textForProfile(`delete PROJECT transaction ${transaction.id} in the e-arveldaja UI`, `delete_transaction ${transaction.id} (the PROJECT row)`)} after explicit owner approval`,
      });
      continue;
    }
    if (hits.length > 0) {
      const journalIds = [...new Set(hits.flatMap(hit => hit.journal_ids))].sort((left, right) => left - right);
      partition.possibleDuplicates.push({
        ...base,
        journal_ids: journalIds,
        code: hits[0]!.kind === "review" ? hits[0]!.code : `journal_${hits[0]!.kind}`,
        next_action: compareAction(journalIds),
      });
      continue;
    }

    // An unverifiable CAMT marker proves neither IBAN nor direction (a flipped
    // dir= turns refunds into payments): never classified or booked, always review.
    if (hasUnverifiableCamtMarker(transaction)) {
      partition.possibleDuplicates.push({
        ...base,
        journal_ids: [],
        code: "camt_marker_unverified",
        next_action: legacyTruncatedCamtMarkerHint(transaction) ??
          "check the row against the bank statement: its CAMT marker checksum does not verify, so neither its direction nor its counterparty account is proven; correct or re-import the row, then classify again",
      });
      continue;
    }

    // The confirm refuses such a row, so nothing (client, supplier, invoice) is written for it either.
    if (storedTypeContradictsMarker(transaction)) {
      partition.possibleDuplicates.push({ ...base, journal_ids: [], code: DIRECTION_TYPE_CONFLICT, next_action: DIRECTION_TYPE_CONFLICT_NEXT_ACTION });
      continue;
    }

    const candidates = inference.ambiguousTargetDimensions ?? [];
    if (inference.unbookableOwnIban) {
      // Own money to an own account that cannot be booked: never left to expense
      // classification or an auto-booking rule.
      partition.ownTransfers.push({
        ...base,
        target_dimension_id: null,
        confidence: inference.confidence,
        reasons: inference.reasons,
        next_action: `give the own bank account ${inference.unbookableOwnIban} an accounting dimension in e-arveldaja, then reconcile_bank_transactions mode="inter_account_dry_run"`,
      });
      continue;
    }
    if (inference.confidence >= 50 || candidates.length > 0) {
      const target = inference.confidence >= 50 ? inference.targetDimension ?? null : null;
      partition.ownTransfers.push({
        ...base,
        target_dimension_id: target,
        ...(candidates.length > 0 ? { candidate_dimension_ids: [...candidates].sort((left, right) => left - right) } : {}),
        confidence: inference.confidence,
        reasons: inference.reasons,
        next_action: target !== null
          ? `reconcile_bank_transactions mode="inter_account_dry_run" (target dimension ${target})`
          : `reconcile_bank_transactions mode="inter_account_dry_run" with target_accounts_dimensions_id chosen by the operator${candidates.length > 0 ? ` from ${candidates.join(", ")}` : ""}`,
      });
      continue;
    }
    partition.remaining.push(transaction);
  }
  return partition;
}

/**
 * A6: grouping strips legal forms ("Näide OÜ" and "Näide AS" share a group) and
 * the suggestion is resolved from the group, so a history hint must hold for
 * every member. Members with a different (or no) history get their own group.
 */
function splitGroupByHistory(
  group: TransactionGroup,
  historyOf: (transaction: Transaction) => CounterpartyHistorySuggestion | undefined,
): Array<{ group: TransactionGroup; history?: CounterpartyHistorySuggestion }> {
  const parts = new Map<string, { rows: Transaction[]; history?: CounterpartyHistorySuggestion }>();
  for (const transaction of group.transactions) {
    const history = historyOf(transaction);
    const key = history ? JSON.stringify([history.account_id, history.dimension_id, history.streak, history.history_total, history.identity ?? "", history.consistent, history.clients_id ?? null]) : "";
    const part = parts.get(key) ?? { rows: [], history };
    part.rows.push(transaction);
    parts.set(key, part);
  }
  if (parts.size === 1) return [{ group, history: [...parts.values()][0]!.history }];
  return [...parts.values()].map(part => ({ group: groupTransactionsByCounterparty(part.rows)[0]!, history: part.history }));
}

/**
 * B4: split a history part by the payroll guidance of its rows, so rows that may pay salary are reviewed on their own
 * and the part's other rows keep their history suggestion.
 */
function splitGroupByPayrollGuidance(
  part: { group: TransactionGroup; history?: CounterpartyHistorySuggestion },
  payrollOf: (transaction: Transaction, history: CounterpartyHistorySuggestion | undefined) => ClassificationPayrollGuidance | undefined,
): Array<{ group: TransactionGroup; history?: CounterpartyHistorySuggestion; payroll?: ClassificationPayrollGuidance }> {
  // Explicit salary evidence is checked with or without a counterparty history (astra r2).
  const history = part.history;
  const parts = new Map<string, { rows: Transaction[]; payroll?: ClassificationPayrollGuidance }>();
  for (const transaction of part.group.transactions) {
    const payroll = payrollOf(transaction, history);
    const key = payroll ? JSON.stringify([payroll.basis, payroll.account_number, payroll.open_balance_eur ?? null]) : "";
    const entry = parts.get(key) ?? { rows: [], ...(payroll ? { payroll } : {}) };
    entry.rows.push(transaction);
    parts.set(key, entry);
  }
  if (parts.size === 1) {
    const only = [...parts.values()][0]!;
    return [{ ...part, ...(only.payroll ? { payroll: only.payroll } : {}) }];
  }
  return [...parts.values()].map(entry => ({
    group: groupTransactionsByCounterparty(entry.rows)[0]!, ...(history ? { history } : {}), ...(entry.payroll ? { payroll: entry.payroll } : {}),
  }));
}

/** The conditional advice when only the booking history names the payroll liability. */
function payrollHistoryGuidance(accountNumber: string): { owner_sentence_et: string; next_action: string } {
  return {
    owner_sentence_et: `Varasemad maksed sellele saajale on kirjendatud kontole ${accountNumber} (palgavõlg), kuid selle makse tekst ei ütle, et see on palk. ` +
      "Kontrolli saajat ja palgaarvestust. Kui see on palgamakse, jäta pangarida alles ja seo see e-arveldajas palgaarvestusega " +
      `(Personal → Väljamaksete arvestus); ära kirjenda seda otse kontole ${accountNumber}. Kui see on muu makse, vali konto makse sisu järgi.`,
    next_action: `Earlier bank rows of this counterparty were booked to the payroll liability ${accountNumber}, but nothing in this row says it is salary: ` +
      "the history is evidence only. Ask the owner what this payment is. If it is salary, keep the draft and ask the owner to link it to the payroll " +
      `calculation in e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus); do not confirm it to ${accountNumber}, do not book a journal for it and do not delete the row. ` +
      "Otherwise choose the account from the payment's substance. This is a hint only: nothing is held or written.",
  };
}

/**
 * B4: a row that is not incoming and whose booking history names the chart's payroll liability is never confirmed there
 * from history and gets no journal or deletion recipe; a salary payment is linked to the payroll calculation in
 * e-arveldaja. The row's payroll guidance (`payrollRemainderRoutes`) or its explicit salary evidence (the owner's Wise
 * "salary" answer, payroll wording in its text or reference) gives the definite route; the history alone gives
 * conditional advice. Explicit salary evidence gives the route whatever account (or none) the history names
 * (astra r2: earlier cash bookings do not establish purpose). An amount-only route without payroll history offers
 * nothing here. Checked before chart bindability, at classification and again on apply (every bookable row).
 */
function historyPayrollGuidance(
  accountId: number | undefined, transaction: Transaction, accounts: readonly Account[], routes: ReadonlyMap<number, PayrollRemainderRoute>,
): ClassificationPayrollGuidance | undefined {
  if (bankTransactionDirection(transaction) === "incoming") return undefined;
  const resolution = resolvePayrollLiability(accounts);
  const route = transaction.id !== undefined ? routes.get(transaction.id) : undefined;
  const explicit = route?.basis === "payroll_text" || salaryPaymentEvidence(transaction).explicitSalary;
  const payrollHistory = accountId !== undefined && isPayrollLiabilityAccount(resolution, String(accountId));
  if (!explicit && !payrollHistory) return undefined;
  if (route) return { ...route };
  const account = payrollHistory ? String(accountId)
    : String(payrollLiabilityCandidates(resolution)[0] ?? STANDARD_PAYROLL_LIABILITY_ACCOUNT);
  const code = PAYROLL_REMAINDER_ROUTE_CODE;
  return explicit
    ? { code, account_number: account, basis: "payroll_text", ...payrollPaymentGuidance(account) }
    : { code, account_number: account, basis: "payroll_liability_history", ...payrollHistoryGuidance(account) };
}

/** The apply note for a row held for payroll review. */
function payrollSkipNote(id: number, payroll: ClassificationPayrollGuidance): string {
  return payroll.basis !== "payroll_text"
    ? `Transaction ${id} skipped — its counterparty's history books it to the payroll liability ${payroll.account_number}. ${payroll.next_action}`
    : `Transaction ${id} skipped — it carries salary evidence (the owner's answer or payroll wording). ${payroll.next_action}`;
}

/** The apply refusal for a history row that may pay salary. */
function payrollReview(payroll: ClassificationPayrollGuidance): ClassificationPayrollReview {
  return {
    code: payroll.code, account_number: payroll.account_number, basis: payroll.basis,
    owner_sentence_et: payroll.owner_sentence_et, next_action: payroll.next_action,
  };
}

/** The history lookup for a row the ledger partition left over (no own-transfer target was found). */
function historyLookup(history: CounterpartyBookingHistory, transaction: Transaction) {
  return lookupCounterpartyHistory(history, {
    name: transaction.bank_account_name,
    iban: counterpartyIbanOf(transaction) || undefined,
    iban_omitted: isCamtCounterpartyIbanOmitted(transaction),
    accounts_dimensions_id: transaction.accounts_dimensions_id,
    clients_id: transaction.clients_id,
    direction: trustedDirection(transaction) ?? "unknown",
    allow_own_bank_contra: true,
  });
}

/**
 * A history the plan-bound apply may book: every earlier confirmed row of this
 * counterparty (two or more, identified by client, IBAN or legal form — never by
 * name alone) went straight to one account that is not another own bank account.
 * The row itself must be EUR (the distribution carries the row's own amount) and
 * have a client to book under (its own, or the history's single client) that
 * exists in the freshly read client list and is live (not deleted or deactivated).
 */
/** matched_by plus its reasons, e.g. "same_supplier_open_invoice: close_amount, payment_reference_differs". */
function describeOpenInvoiceMatch(match: { matched_by: string; match_reasons?: readonly string[] }): string {
  return match.match_reasons?.length ? `${match.matched_by}: ${match.match_reasons.join(", ")}` : match.matched_by;
}

function historyApplicable(history: CounterpartyHistorySuggestion, transaction: Transaction, clients: readonly Client[]): boolean {
  const clientsId = transaction.clients_id ?? history.clients_id;
  return history.consistent &&
    history.own_bank_account !== true &&
    history.identity !== "name_only" &&
    (transaction.cl_currencies_id ?? "EUR").trim().toUpperCase() === "EUR" &&
    clientsId != null &&
    clients.some(client => client.id === clientsId && isLiveClient(client));
}

/**
 * The same account checks as every other purchase create: an item without an account takes its
 * article's account and dimension (purchase_accounts_id is readOnly upstream, so RIK would derive
 * them and the exact read-back would fail), then the chart and its dimensions are checked (a unique
 * dimension is filled in). Mutates the item; returns the refusals.
 */
function purchaseItemAccountErrors(
  item: PurchaseInvoiceItem,
  purchaseArticles: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>,
  accounts: Account[],
  accountDimensions: AccountDimension[],
): string[] {
  const articleError = fillArticleAccount(purchaseArticles, item, 0);
  return articleError ? [articleError] : validateItemDimensions([item], accounts, accountDimensions);
}

/**
 * A purchase row resolved from supplier history on an equity account (share capital, retained
 * earnings/result, any Omakapital account) is never created automatically (Astra rr1 A7): the invoice
 * would debit equity past the equity guards, which see only the bank row's purchase-invoice link.
 */
function purchaseItemEquityRefusal(accountId: number | null | undefined, accounts: readonly Account[]): string | undefined {
  if (accountId == null) return undefined;
  const equity = accounts.find(candidate => candidate.id === accountId)?.account_type_est === "Omakapital" ||
    retainedEarningsAccounts(accounts).has(accountId) ||
    shareCapitalAccountsTouched([{ accounts_id: accountId, type: "D", amount: 0 }], accounts).length > 0;
  return equity
    ? `The suggested purchase account ${accountId} is an equity account; a purchase invoice is never created on it automatically. ` +
      "Check the supplier's earlier invoice and choose the expense account by the document."
    : undefined;
}

/**
 * A booking VAT rate (above 0, not reverse charge) from supplier history or a
 * rule that is not in force on the transaction date (a 22% history row on a
 * 2025-09 payment): the reason, else undefined. The receipt path checks the
 * same through resolveReceiptVatRateDropdown. Only that the rate exists on the
 * date is checked, not that it applies to this kind of supply: a 9% history
 * row of a supply that moved to 13% (accommodation) still passes, because 9%
 * is still in force for other supplies.
 */
function vatRateNotInForceRefusal(
  vatConfig: Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id">,
  date: string | undefined,
): string | undefined {
  if (vatConfig.reversed_vat_id !== undefined && vatConfig.reversed_vat_id !== null) return undefined;
  const dropdown = String(vatConfig.vat_rate_dropdown ?? "").trim();
  const rate = Number(dropdown.replace(",", ".").replace("%", ""));
  if (dropdown === "" || dropdown === "-" || !Number.isFinite(rate) || rate <= 0) return undefined;
  const inForce = vatRatesInForceOn(date);
  if (inForce.includes(rate)) return undefined;
  return `The suggested VAT rate ${rate}% (copied from the supplier's earlier invoice or a saved rule) is not in force on ${date ?? "the transaction date"}` +
    `${inForce.length > 0 ? ` (rates in force: ${inForce.map(value => `${value}%`).join(", ")})` : ""}; a purchase invoice is never created with it automatically. ` +
    "Book the document with the rate it shows.";
}

/** Direct journal history does not prove that the chart allows bank-row binding. */
function historyAccountBindingRefusal(accountId: number, transaction: Transaction, accounts: readonly Account[]): string | undefined {
  // Share capital and retained earnings/result are never booked automatically from history (equity guards).
  if (retainedEarningsAccounts(accounts).has(accountId) || shareCapitalAccountsTouched([{ accounts_id: accountId, type: "C", amount: 0 }], accounts).length > 0) {
    return `Account ${accountId} is a protected equity account (share capital or retained earnings); a bank row is never booked there automatically. ` +
      `Confirm it with confirm_transaction, which applies the equity guards and needs the owner's confirmation.${textForProfile(` ${NEEDS_STANDARD_PROFILE}`)}`;
  }
  const account = accounts.find(candidate => candidate.id === accountId);
  const direction = trustedDirection(transaction);
  if (isPayrollLiabilityAccount(resolvePayrollLiability(accounts), String(accountId))) {
    // Payroll movements are settled in e-arveldaja's payroll calculation: never a journal-and-delete recipe (B4).
    return `Account ${accountId} is the payroll liability; a bank row is never booked there from history, and no journal or deletion is proposed for it. ` +
      "Payroll movements are settled in e-arveldaja's payroll calculation (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus): check the payment with the owner.";
  }
  const bindable = direction === "incoming"
    ? account?.transaction_in_bindable === true || (account?.transaction_in_user_bindable === true && account.transaction_in_user_bindable_set === true)
    : direction === "outgoing"
      ? account?.transaction_out_bindable === true || (account?.transaction_out_user_bindable === true && account.transaction_out_user_bindable_set === true)
      : false;
  if (account?.is_valid === true && account.is_disabled !== true && bindable) return undefined;
  return `Account ${accountId} cannot be used on an ${direction ?? "unknown-direction"} bank row in e-arveldaja. ` +
    "Book a journal on the row's date instead (bank line on the row's bank dimension, document_number \"BANK:<the row's bank reference>\" so a statement re-import recognises it), " +
    "then delete the bank row after verifying that journal and with the owner's approval. A purchase invoice fits only an outgoing expense, never a refund or other incoming row. " +
    "If your chart allows it, you can instead enable the account for bank rows in the chart settings.";
}

/** The distribution a plan-bound apply confirms the row with, re-derived from fresh history. */
interface HistoryDistribution {
  account_id: number;
  dimension_id: number | null;
  amount: number;
  /** The client the row is confirmed under; set on the row first when it has none. */
  clients_id: number;
  set_clients_id: boolean;
  history_count: number;
  last_journal_ids: number[];
}

function historyDistributionFor(
  history: CounterpartyBookingHistory, transaction: Transaction, clients: readonly Client[],
): HistoryDistribution | undefined {
  const suggestion = historyLookup(history, transaction).suggestion;
  if (!suggestion || !historyApplicable(suggestion, transaction, clients)) return undefined;
  const clientsId = (transaction.clients_id ?? suggestion.clients_id)!;
  return {
    account_id: suggestion.account_id,
    dimension_id: suggestion.dimension_id,
    amount: transaction.amount,
    clients_id: clientsId,
    set_clients_id: transaction.clients_id == null,
    history_count: suggestion.history_total,
    last_journal_ids: suggestion.last_journal_ids,
  };
}

function historyBookingSuggestion(
  history: CounterpartyHistorySuggestion,
  accounts: Array<{ id?: number; name_est?: string }>,
  applicable = false,
): ClassifiedTransactionSuggestion {
  const account = accounts.find(candidate => candidate.id === history.account_id);
  const dimension = history.dimension_id !== null ? ` dimension ${history.dimension_id}` : "";
  const nameOnly = history.identity === "name_only"
    ? " The counterparty is matched by its name only (no IBAN or legal form on these rows), so check it is the same party."
    : "";
  const ownBank = history.own_bank_account
    ? " That is another own bank account: book it this way only if that account has no imported row of the same payment; if it has one, reconcile the two as an inter-account transfer instead."
    : "";
  return {
    purchase_account_id: history.account_id,
    purchase_account_name: account ? `${history.account_id} ${account.name_est}` : undefined,
    ...(history.dimension_id !== null ? { purchase_account_dimensions_id: history.dimension_id } : {}),
    source: "transaction_history",
    reason: applicable
      ? `All ${history.history_total} confirmed bank rows of this counterparty in this direction were booked to account ${history.account_id}${dimension} with no invoice (journals ${history.last_journal_ids.join(", ")}). dry_run_apply previews confirming each row to that account with its own amount; execute_apply books it only with the reviewed plan_handle.`
      : `The last ${history.streak} confirmed bank rows of this counterparty in this direction (of ${history.history_total}) were booked to account ${history.account_id}${dimension}.${nameOnly}${ownBank}${history.consistent ? "" : ` Earlier rows were booked differently (${history.breakdown.map(entry => `${entry.count}× ${entry.account_id}${entry.dimension_id !== null ? `/${entry.dimension_id}` : ""}`).join(", ")}).`} Review-only: confirm the substance before booking. suggested_distribution carries no amount: book each transaction separately, adding amount = that transaction's own amount.`,
    transaction_history: history,
    suggested_distribution: {
      related_table: "accounts",
      related_id: history.account_id,
      ...(history.dimension_id !== null ? { related_sub_id: history.dimension_id } : {}),
    },
  };
}

/**
 * The shared unresolved bank history of a group, when every member has earlier
 * direct bookings that establish no history suggestion (mixed, or too short).
 * undefined when any member lacks such evidence or the members' evidence differs.
 */
function unresolvedGroupHistory(results: ReadonlyArray<CounterpartyHistoryResult | undefined>): CounterpartyHistoryResult | undefined {
  const first = results[0];
  if (!first || first.suggestion || first.breakdown.length === 0) return undefined;
  const key = JSON.stringify(first);
  return results.every(result => result !== undefined && JSON.stringify(result) === key) ? first : undefined;
}

/**
 * An accountless review suggestion over unresolved bank history: a weaker guess
 * (one supplier invoice, a keyword) is withheld because the counterparty's own
 * bank bookings point elsewhere or nowhere. The breakdown lists at most three
 * treatments, so the text never calls it exhaustive.
 */
function historyReviewSuggestion(
  history: CounterpartyHistoryResult,
  ruleHints: Pick<ClassifiedTransactionSuggestion, "vat_rate_dropdown" | "reversed_vat_id" | "liability_account_id"> | undefined,
): ClassifiedTransactionSuggestion {
  const split = history.breakdown
    .map(entry => `${entry.count}× ${entry.account_id}${entry.dimension_id !== null ? `/${entry.dimension_id}` : ""}`)
    .join(", ");
  const rows = `${history.history_total} earlier confirmed bank row${history.history_total === 1 ? "" : "s"} of this counterparty in this direction`;
  const evidence = history.breakdown.length === 1 && history.breakdown[0]!.count < 2
    ? `${rows} ${history.history_total === 1 ? "is" : "are"} not enough to establish a booking; the direct booking was ${split}.`
    : `${rows} do not establish a stable booking; direct bookings (up to 3 treatments shown): ${split}.`;
  return {
    source: "fallback",
    reason: `${evidence} No account is suggested: choose it by the transaction's substance and source document.`,
    ...ruleHints,
    counterparty_history: history,
  };
}

class ClassificationOperationsImpl implements ClassificationOperations {
  constructor(
    private readonly api: ApiContext,
    private readonly runtimeSafetyContext: RuntimeSafetyContext,
    private readonly wrapUntrustedText: WrapUntrustedText,
  ) {}

  /**
   * P0-2 drift fingerprint. Re-derives — READ-ONLY (execute=false, no supplier
   * creation, no invoice write) — the exact canonical effect that execute_apply
   * would produce from the SAME caller-supplied groups + the current live state,
   * and returns it as a stable canonical record. Bound into the plan at
   * dry_run_apply and recomputed fresh at execute_apply; any material difference
   * (added/removed transaction, changed category/apply_mode, a transaction whose
   * status/amount/currency/date/dimension/client moved, a re-resolved supplier or
   * booking article/account/dimension/VAT/total) makes canonicalPlanJson differ
   * and is rejected as plan_drift before the first API write. The caller JSON is
   * a SELECTION only — it can match the reviewed plan or drift, never re-authorize
   * a different effect. Both passes call resolveSupplierFromTransaction /
   * resolveClassificationSuggestion with execute=false so the read-only supplier
   * identity and server-resolved booking agree across preview and execute.
   */
  private async computeApplyFingerprint(
    groups: ClassifiedTransactionGroupResult[],
    context: { clients: Client[]; purchaseInvoices: unknown[]; openPurchases: PurchaseInvoice[]; purchaseArticlesWithVat: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>; accounts: unknown[]; accountDimensions: AccountDimension[]; isVatRegistered: boolean },
    cache: Map<number, GatherOutcome>,
    bookings: Map<string, PlanRecord>,
  ): Promise<PlanRecord> {
    const api = this.api;
    const groupFingerprints: PlanData[] = [];
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index]!;
      const bookable = group.apply_mode === "purchase_invoice"
        && shouldProcessExpenseAsPurchaseInvoice(group.category)
        && group.suggested_booking?.purchase_article_id !== undefined;
      const txFingerprints: PlanData[] = [];
      for (const stub of group.transactions) {
        if (stub.id === undefined) {
          txFingerprints.push({ id: null, present: false });
          continue;
        }
        // Fetch each transaction exactly ONCE here (the read-only pass); the
        // mutation loop below reuses this cache instead of re-fetching, so
        // execute's api.transactions.get count stays the same as before the plan
        // gate (this pass + the post-create freshness re-read).
        let transaction: Transaction | undefined;
        try {
          transaction = await api.transactions.get(stub.id);
        } catch (error) {
          // A confirmed 404 → the transaction is genuinely gone (bind absence so
          // it drifts from a plan that reviewed it as present). A transient
          // 503/timeout is NOT swallowed as "gone": it is captured and re-thrown
          // in the mutation loop so the affected GROUP fails (never a benign
          // skip), while the fingerprint marks it as an unresolved read so preview
          // and execute agree deterministically.
          if (isNotFoundHttpError(error)) {
            cache.set(stub.id, { kind: "gone" });
            txFingerprints.push({ id: stub.id, present: false });
            continue;
          }
          cache.set(stub.id, { kind: "error", error });
          txFingerprints.push({ id: stub.id, present: false, read_error: true });
          continue;
        }
        if (!transaction || transaction.is_deleted) {
          cache.set(stub.id, { kind: "deleted" });
          txFingerprints.push({ id: stub.id, present: false, deleted: transaction?.is_deleted === true });
          continue;
        }
        // Fresh live-state binding — a change to any of these between preview and
        // execute drifts the whole command (invariant: the reviewed aggregate
        // effect cannot silently change).
        const liveState: PlanData = {
          material: stripUndefinedDeep(snapshotBankTransaction(transaction)) as unknown as PlanData,
          id: transaction.id ?? stub.id,
          status: transaction.status ?? null,
          amount: transaction.amount ?? null,
          base_amount: transaction.base_amount ?? null,
          currency: (transaction.cl_currencies_id ?? "EUR").toUpperCase(),
          currency_rate: transaction.currency_rate ?? null,
          date: transaction.date ?? null,
          accounts_dimensions_id: transaction.accounts_dimensions_id ?? null,
          clients_id: transaction.clients_id ?? null,
          // An open invoice appearing after the preview must drift the plan.
          matches_open_invoice: existingInvoiceMatch(transaction, [], context.openPurchases, context.clients),
        };
        if (transaction.status === "CONFIRMED") {
          cache.set(stub.id, { kind: "confirmed" });
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null });
          continue;
        }
        if (transaction.status !== "PROJECT") {
          cache.set(stub.id, { kind: "non_project", status: transaction.status ?? undefined });
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null });
          continue;
        }
        cache.set(stub.id, { kind: "ok", transaction });
        if (!bookable) {
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null });
          continue;
        }
        // Server-resolved supplier IDENTITY (read-only — no creation) and booking
        // projection, mirroring the mutation loop's resolution exactly.
        const supplierResolution = await resolveSupplierFromTransaction(api, context.clients, transaction, false, group.category);
        const supplier = supplierResolution.client;
        const grossAmount = roundMoney(Math.abs(transaction.amount));
        const transactionGroup: TransactionGroup = {
          normalized_counterparty: canonicalBusinessText(group.normalized_counterparty),
          display_counterparty: canonicalBusinessText(group.display_counterparty),
          transactions: [transaction],
        };
        const resolved = await resolveClassificationSuggestion(api, {
          purchaseInvoices: context.purchaseInvoices,
          purchaseArticlesWithVat: context.purchaseArticlesWithVat,
          accounts: context.accounts,
        } as never, context.clients, transactionGroup, {
          category: group.category,
          apply_mode: group.apply_mode,
          recurring: group.recurring,
          similar_amounts: group.similar_amounts,
          reasons: group.reasons,
        });
        if (resolved.applyMode !== "purchase_invoice") {
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null, apply_mode_resolved: resolved.applyMode });
          continue;
        }
        const vatConfig = getAutoBookedVatConfig(context.isVatRegistered, {
          item: {
            vat_rate_dropdown: resolved.suggestion.vat_rate_dropdown,
            reversed_vat_id: resolved.suggestion.reversed_vat_id,
          } as PurchaseInvoiceItem,
        });
        const netAmount = deriveAutoBookedNetAmount(grossAmount, vatConfig);
        const purchaseItem = applyPurchaseVatDefaults(
          context.purchaseArticlesWithVat,
          {
            cl_purchase_articles_id: resolved.suggestion.purchase_article_id,
            purchase_accounts_id: resolved.suggestion.purchase_account_id,
            purchase_accounts_dimensions_id: resolved.suggestion.purchase_account_dimensions_id,
            custom_title: transaction.description ?? `Auto-booked ${group.category}`,
            unit_net_price: netAmount,
            total_net_price: netAmount,
            amount: 1,
            ...vatConfig,
          },
          context.isVatRegistered,
        );
        const accountErrors = purchaseItemAccountErrors(purchaseItem, context.purchaseArticlesWithVat, context.accounts as Account[], context.accountDimensions);
        if (context.isVatRegistered && vatRateNotInForceRefusal(vatConfig, transaction.date) !== undefined) {
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null, vat_rate_not_in_force: vatConfig.vat_rate_dropdown ?? null });
          continue;
        }
        if (purchaseItemEquityRefusal(purchaseItem.purchase_accounts_id, context.accounts as Account[]) !== undefined) {
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null, equity_account_refused: purchaseItem.purchase_accounts_id ?? null });
          continue;
        }
        if (accountErrors.length > 0) {
          txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking: null, account_validation_failed: accountErrors });
          continue;
        }
        const booking = classificationBooking(supplier, resolved.suggestion, purchaseItem, transaction,
          netAmount, grossAmount, deriveAutoBookedVatPrice(grossAmount, vatConfig));
        bookings.set(`${index}:${stub.id}`, booking);
        txFingerprints.push({ ...(liveState as Record<string, PlanData>), booking });
      }
      groupFingerprints.push({
        category: group.category,
        apply_mode: group.apply_mode,
        bookable,
        transactions: txFingerprints,
      });
    }
    return stripUndefinedDeep({
      schema: "bank_classification_apply_v1",
      stop_policy: "stop_group_on_drift",
      commands: ["purchase_invoice_create", "purchase_invoice_confirm", "transaction_confirm_link"],
      groups: groupFingerprints,
    }) as PlanRecord;
  }

  /**
   * Book an account_distribution group: confirm each row straight to the account
   * (and dimension) its counterparty's consistent history names, with the row's
   * own amount, under its client (set first when the row has none). Every guard
   * of the purchase-invoice path applies: trusted direction, ledger coverage,
   * open-invoice match, and a fresh material re-read right before the confirm.
   * Failures never retry; an ambiguous write is reported for a fresh read.
   */
  private async applyHistoryDistributions(input: {
    group: ClassifiedTransactionGroupResult;
    transactionIds: number[];
    freshTransactions: Transaction[];
    notes: string[];
    dryRun: boolean;
    ledgerCheck: Record<string, string> | "unavailable" | null;
    ledgerBlocks: Map<number, { code: string; next_action: string }>;
    historyUnavailable: boolean;
    historyDistributions: Map<number, HistoryDistribution>;
    payrollReviews: ReadonlyMap<number, ClassificationPayrollGuidance>;
    ruleDecided: ReadonlySet<number>;
    accounts: readonly Account[];
  }): Promise<ApplyClassificationGroupResult> {
    const api = this.api;
    const { group, transactionIds, freshTransactions, notes, dryRun, ledgerBlocks, historyDistributions } = input;
    const linkedTransactionIds: number[] = [];
    const reviewReasons: NonNullable<ApplyClassificationGroupResult["review_reasons"]> = [];
    const failures: NonNullable<ApplyClassificationGroupResult["direct_partials"]> = [];
    let previewCount = 0;
    let stopped = false;
    for (const [position, transaction] of freshTransactions.entries()) {
      if (!dryRun && stopBeforeNextItem(freshTransactions.length - position, "payments of the current group")) {
        stopped = true;
        notes.push(STOPPED_NOTE);
        break;
      }
      const id = transaction.id!;
      const approvedSnapshot = snapshotBankTransaction(transaction);
      const direction = approvedSnapshot.trusted_direction;
      if (direction !== "outgoing" && direction !== "incoming") {
        notes.push(`Transaction ${id} has no proven direction; skipped.`);
        continue;
      }
      if (input.ledgerCheck === "unavailable" || input.historyUnavailable) {
        notes.push(`Transaction ${id} skipped — journals or invoices could not be read, so its booking history and existing bookings cannot be checked. Retry later.`);
        continue;
      }
      const ledgerBlock = ledgerBlocks.get(id);
      if (ledgerBlock) {
        notes.push(`Transaction ${id} is already booked or needs ledger review (${ledgerBlock.code}); skipped — ${ledgerBlock.next_action}.`);
        continue;
      }
      const payroll = input.payrollReviews.get(id);
      if (payroll) {
        // B4: never confirmed to the payroll liability from history, never replaced by a journal or deleted.
        notes.push(payrollSkipNote(id, payroll));
        reviewReasons.push({ ...payrollReview(payroll), transaction_id: id });
        continue;
      }
      if (input.ruleDecided.has(id)) {
        notes.push(`Transaction ${id} skipped — a saved booking rule or the statutory category treatment decides this counterparty, not its booking history; re-classify.`);
        continue;
      }
      const distribution = historyDistributions.get(id);
      if (!distribution) {
        notes.push(`Transaction ${id} skipped — it may pay an open invoice, or its counterparty's confirmed history no longer books every row to one account; re-classify.`);
        continue;
      }
      const bindingRefusal = historyAccountBindingRefusal(distribution.account_id, transaction, input.accounts);
      if (bindingRefusal) {
        notes.push(`Transaction ${id} skipped — ${bindingRefusal}`);
        continue;
      }
      const target = `account ${distribution.account_id}${distribution.dimension_id !== null ? ` dimension ${distribution.dimension_id}` : ""}`;
      const evidence = `${distribution.history_count} earlier row(s), journals ${distribution.last_journal_ids.join(", ")}`;
      const clientStep = distribution.set_clients_id ? `set client ${distribution.clients_id}, then ` : "";
      if (dryRun) {
        previewCount += 1;
        notes.push(`Dry run: would ${clientStep}confirm transaction ${id} to ${target} with amount ${distribution.amount} (history: ${evidence}).`);
        continue;
      }
      let clientWritten = false;
      let step: "read" | "update" | "confirm" = "read";
      try {
        if (distribution.set_clients_id) {
          // The client comes from history, so it is set only on the approved
          // material: a row changed elsewhere since the gather is never overwritten.
          api.transactions.invalidateListCache();
          const beforeUpdate = await api.transactions.get(id);
          const check = compareBankTransactionMaterial(approvedSnapshot, beforeUpdate);
          if (!check.ok || !isProjectTransaction(beforeUpdate)) {
            throw new TransactionMaterialDriftError(id, check.ok ? ["status"] : check.changedFields);
          }
          step = "update";
          await api.transactions.update(id, { clients_id: distribution.clients_id });
          clientWritten = true;
          step = "read";
        }
        api.transactions.invalidateListCache();
        const fresh = await api.transactions.get(id);
        const comparison = compareBankTransactionMaterial(
          approvedSnapshot, fresh, clientWritten ? { client: { from: null, to: distribution.clients_id } } : {},
        );
        if (!comparison.ok || !isProjectTransaction(fresh)) {
          throw new TransactionMaterialDriftError(id, comparison.ok ? ["status"] : comparison.changedFields);
        }
        step = "confirm";
        await api.transactions.confirm(id, [{
          related_table: "accounts",
          related_id: distribution.account_id,
          ...(distribution.dimension_id !== null ? { related_sub_id: distribution.dimension_id } : {}),
          amount: distribution.amount,
        }], { expectedTransaction: comparison.snapshot, expectedLinkedInvoices: {} });
        logAudit({
          tool: "apply_transaction_classifications", action: "CONFIRMED", entity_type: "transaction",
          entity_id: id,
          summary: `Confirmed transaction ${id} to ${target} from its counterparty's booking history`,
          details: {
            amount: distribution.amount, account_id: distribution.account_id, dimension_id: distribution.dimension_id,
            clients_id: distribution.clients_id, ...(clientWritten ? { client_set: true } : {}),
            history_count: distribution.history_count, history_journal_ids: distribution.last_journal_ids,
          },
        });
        linkedTransactionIds.push(id);
      } catch (error) {
        const refusal = accountBindingRefusal(error);
        if (refusal) reviewReasons.push({ ...refusal, transaction_id: id });
        if (error instanceof SalaryPaymentRefusedError) {
          reviewReasons.push({
            code: PAYROLL_REMAINDER_ROUTE_CODE, account_number: String(error.refusal.account_number ?? ""),
            owner_sentence_et: String(error.refusal.owner_sentence_et ?? ""), next_action: String(error.refusal.next_action ?? ""), transaction_id: id,
          });
        }
        const ambiguous = step !== "read" && isAmbiguousPostCreateFailure(error);
        const uncertainClient = ambiguous && step === "update";
        failures.push({
          transaction_id: id,
          confirmation: step === "confirm" ? (ambiguous ? "unknown" : "failed") : "not_attempted",
          ...(clientWritten || uncertainClient ? { client_update: {
            to: distribution.clients_id, outcome: clientWritten ? "updated" : "unknown",
          } } : {}),
          automatic_retry_forbidden: true,
        });
        const clientNote = clientWritten ? ` Its client was set to ${distribution.clients_id} before the failure.`
          : uncertainClient ? ` The update to client ${distribution.clients_id} is uncertain.` : "";
        const outcome = step !== "confirm" ? "confirmation was not attempted"
          : ambiguous ? "confirmation is uncertain" : "confirmation failed";
        const message = error instanceof Error ? error.message : String(error);
        notes.push(`Transaction ${id} ${outcome}.${clientNote} Check the transaction, client and journal before any further action. Never retry automatically.`);
        notes.push(this.wrapUntrustedText(message) ?? message);
      }
    }
    const status: ApplyClassificationGroupResult["status"] = dryRun
      ? (previewCount > 0 ? "dry_run_preview" : "skipped")
      : stopped || failures.length > 0 ? "failed" : linkedTransactionIds.length > 0 ? "applied" : "skipped";
    // A definitive refusal can precede a success in the same group. Keep
    // every affected ID once we know the group cannot safely be replayed.
    const directPartials = linkedTransactionIds.length || failures.some(row => row.client_update || row.confirmation === "unknown")
      ? failures : [];
    if (status === "failed" && linkedTransactionIds.length > 0) {
      notes.push(`Group reported as failed; the following transactions were already booked successfully and were left in place: ${linkedTransactionIds.join(", ")}.`);
    }
    return {
      category: group.category,
      counterparty: group.display_counterparty,
      status,
      notes,
      transactions: transactionIds,
      direct_confirmation: true,
      ...(directPartials.length ? { direct_partials: directPartials } : {}),
      ...(reviewReasons.length ? { review_reasons: reviewReasons } : {}),
      ...(dryRun ? {} : { linked_transaction_ids: linkedTransactionIds }),
    };
  }

  async analyzeUnmatched(input: UnmatchedAnalysisInput): Promise<OperationOutcome<UnmatchedAnalysisResult>> {
    const api = this.api;
    const { accountsDimensionsId, dateFrom, dateTo } = input;
    const [transactions, saleInvoices, purchaseInvoices, clients, purchaseArticlesWithVat, accounts, ledger] = await Promise.all([
      api.transactions.listAll(),
      api.saleInvoices.listAll(),
      api.purchaseInvoices.listAll(),
      api.clients.listAll(),
      getPurchaseArticlesWithVat(api),
      api.readonly.getAccounts(),
      loadLedgerContext(api),
    ]);

    const openSales = saleInvoices.filter(invoice =>
      invoice.status === "CONFIRMED" && invoice.payment_status !== "PAID",
    );
    const openPurchases = purchaseInvoices.filter(invoice =>
      invoice.status === "CONFIRMED" && invoice.payment_status !== "PAID",
    );
    const ownerCounterparties = buildOwnerCounterpartySet(clients);

    const unconfirmed = transactions.filter(transaction =>
      transaction.accounts_dimensions_id === accountsDimensionsId &&
      isProjectTransaction(transaction) &&
      (!dateFrom || transaction.date >= dateFrom) &&
      (!dateTo || transaction.date <= dateTo),
    );

    const invoiceMatched: InvoiceMatchedRow[] = [];
    const unmatched = unconfirmed.filter(transaction => {
      const match = findExistingInvoiceMatch(transaction, openSales, openPurchases, clients);
      if (!match) return true;
      if (transaction.id === undefined) return false;
      const invoice = `${match.invoice_type === "sale_invoice" ? "sale" : "purchase"} invoice ${match.invoice_id ?? "(no id)"}`;
      invoiceMatched.push({
        transaction_id: transaction.id!,
        date: transaction.date,
        amount: transaction.amount,
        ...(transaction.bank_account_name ? { counterparty: transaction.bank_account_name } : {}),
        ...match,
        next_action: match.matched_by === "partial_payment_residual"
          ? `This may pay the rest of partly paid ${invoice}; never book it as a new expense. ${PARTLY_SETTLED_NEXT_ACTION}`
          : `reconcile_bank_transactions mode="suggest" and confirm the row against open ${invoice} if it pays it; never book it as a new expense`
          // The near-amount veto is tolerant, so its exit names the genuinely separate purchase.
          + (match.matched_by === OPEN_INVOICE_NEAR_AMOUNT
            ? `. If comparing them shows a genuinely separate purchase, book its receipt on its own through single-document intake (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface), then reconcile the row against that invoice`
            : ""),
      });
      return false;
    });
    const partition = ledger
      ? partitionByLedgerContext(api, unmatched, transactions, ledger, accountsDimensionsId)
      : "The journals or bank accounts could not be read, so already-booked rows, own transfers and booking history were not checked.";
    const ledgerContextUnavailable = typeof partition === "string" ? partition : undefined;
    const classifiable = typeof partition === "string" ? unmatched : partition.remaining;
    // Only rows the ledger partition left over reach classification: the
    // inter-account matcher found no own-transfer target for them. The history
    // reuses the journals, transactions and invoices already read (no extra API call).
    const history = typeof partition === "string" || !ledger
      ? undefined
      : buildCounterpartyBookingHistory({
          transactions,
          journals: ledger.journals,
          ownBankDimensionIds: buildBankAccountLookups(ledger.bankAccounts, ledger.accountDimensions).ownDimensionIds,
          invoiceLedgerAccountIds: invoiceLedgerAccountIds(purchaseInvoices, saleInvoices),
        });
    const historyResultOf = (transaction: Transaction) => history
      ? historyLookup(history, transaction)
      : undefined;
    const historyOf = (transaction: Transaction) => historyResultOf(transaction)?.suggestion;
    // B4: payroll is checked before any history recommendation (reuses the journals already read).
    const payrollRoutes = ledger
      ? payrollRemainderRoutes({ transactions: classifiable, journals: ledger.journals, accounts })
      : new Map<number, PayrollRemainderRoute>();
    const groups = groupTransactionsByCounterparty(classifiable)
      .flatMap(group => splitGroupByHistory(group, historyOf))
      .flatMap(part => splitGroupByPayrollGuidance(part, (transaction, rowHistory) =>
        historyPayrollGuidance(rowHistory?.account_id, transaction, accounts, payrollRoutes)));
    const context = {
      purchaseInvoices,
      purchaseArticlesWithVat,
      accounts,
    };
    const classifiedGroups: ClassifiedTransactionGroupResult[] = [];

    for (const { group, history, payroll } of groups) {
      const classification = categorizeTransactionGroup({
        normalized_counterparty: group.normalized_counterparty,
        display_counterparty: group.display_counterparty,
        transactions: group.transactions,
        owner_counterparties: ownerCounterparties,
      });
      let resolved: Awaited<ReturnType<typeof resolveClassificationSuggestion>>;
      try {
        resolved = await resolveClassificationSuggestion(api, context, clients, group, classification);
      } catch (error) {
        if (!(error instanceof AccountingRulesInvalidError)) throw error;
        // An unreadable rule file could decide this group: hold it for review
        // (never fall back to history or a weaker rule); other groups go on.
        // Apply re-resolves and refuses it before any change.
        classifiedGroups.push({
          category: classification.category,
          apply_mode: "review_only",
          normalized_counterparty: group.normalized_counterparty,
          display_counterparty: group.display_counterparty,
          recurring: classification.recurring,
          similar_amounts: classification.similar_amounts,
          total_amount: roundMoney(group.transactions.reduce((sum, transaction) => sum + transaction.amount, 0)),
          suggested_booking: { source: "fallback", reason: error.message },
          reasons: classification.reasons,
          rules_error: error.message,
          transactions: group.transactions.map(transaction => ({
            id: transaction.id,
            type: transaction.type,
            amount: transaction.amount,
            date: transaction.date,
            description: transaction.description ?? undefined,
            bank_account_name: transaction.bank_account_name ?? undefined,
            bank_subtype: transaction.bank_subtype,
            accounts_dimensions_id: transaction.accounts_dimensions_id,
            clients_id: transaction.clients_id,
          })),
        });
        continue;
      }
      let applyMode = resolved.applyMode;
      let suggestion = resolved.suggestion;
      // Precedence: statutory category > saved rule > transaction history >
      // supplier-invoice history > keyword. History is review-only, never a rule.
      const fixedBySource = suggestion.source === "category_default" || suggestion.source === "local_rules";
      // Explicit salary evidence outranks a saved rule (astra final B3); history guidance and a statutory category stay as before.
      const payrollGuidance = !fixedBySource || (suggestion.source === "local_rules" && payroll?.basis === "payroll_text") ? payroll : undefined;
      const unresolvedHistory = history ? undefined : unresolvedGroupHistory(group.transactions.map(historyResultOf));
      const bindingRefusal = history
        ? group.transactions.map(transaction => historyAccountBindingRefusal(history.account_id, transaction, accounts)).find(reason => reason !== undefined)
        : undefined;
      if (!fixedBySource && history) {
        // A consistent history is offered for the plan-bound apply; anything
        // weaker (a recent run over a mixed past, a name-only or own-bank match)
        // stays a review-only hint.
        const applicable = !payrollGuidance && !bindingRefusal && group.transactions.every(transaction => historyApplicable(history, transaction, clients));
        suggestion = historyBookingSuggestion(history, accounts, applicable);
        if (payrollGuidance) {
          // B4: history is evidence only; checked before chart bindability.
          delete suggestion.suggested_distribution;
          suggestion.reason = isPayrollLiabilityAccount(resolvePayrollLiability(accounts), String(history.account_id))
            ? `Earlier bank rows of this counterparty were booked to the payroll liability ${payrollGuidance.account_number}; ` +
              `this payment is not confirmed there from history. ${payrollGuidance.next_action}`
            : `This payment carries salary evidence, so it is not confirmed from the counterparty's history. ${payrollGuidance.next_action}`;
        } else if (bindingRefusal) {
          delete suggestion.suggested_distribution;
          suggestion.reason = bindingRefusal;
        }
        applyMode = applicable ? "account_distribution" : "review_only";
      } else if (payrollGuidance) {
        // Explicit salary evidence without a counterparty history (astra r2): review only, no invoice or expense.
        delete suggestion.suggested_distribution;
        suggestion = { ...suggestion, reason: `This payment carries salary evidence. ${payrollGuidance.next_action}` };
        applyMode = "review_only";
      } else if (
        !fixedBySource &&
        applyMode === "review_only" &&
        (suggestion.source === "supplier_history" || suggestion.source === "keyword_match" || suggestion.source === "fallback") &&
        unresolvedHistory !== undefined
      ) {
        // Earlier direct bank bookings exist but settle on no treatment: a weaker
        // guess (e.g. one old reimbursement invoice's expense account) must not
        // stand in for them. Review-only either way; nothing here books.
        suggestion = historyReviewSuggestion(unresolvedHistory, resolved.ruleHints);
      } else if (
        !fixedBySource &&
        (suggestion.source === "keyword_match" || suggestion.source === "fallback") &&
        (classification.category === "revenue_without_invoice" || classification.category === "unknown")
      ) {
        // A keyword purchase-article guess (e.g. a sales-transport or fixed-asset
        // account) for an incoming or unknown row is noise, not a suggestion. So is
        // the purchase-invoice payable (2310): a bank fee or a receipt read it as
        // the account to book to.
        suggestion = {
          source: "fallback",
          reason: "No booking history or saved rule names a contra account for this counterparty; choose it from the transaction's substance.",
        };
      }
      const historyHint = suggestion.source === "transaction_history" ? history : undefined;
      const guidance = applyMode !== "purchase_invoice"
        ? buildClassificationReviewGuidance({
            category: classification.category,
            displayCounterparty: group.display_counterparty,
            ...(historyHint
              ? { history: { accountId: historyHint.account_id, dimensionId: historyHint.dimension_id, streak: historyHint.streak, historyTotal: historyHint.history_total } }
              : {}),
            ...(suggestion.counterparty_history || payrollGuidance || (suggestion.source === "transaction_history" && bindingRefusal)
              ? { historyReviewReason: suggestion.reason } : {}),
          })
        : undefined;
      // A name-only history match says so in the guidance too (A4).
      const reviewGuidance = guidance && historyHint?.identity === "name_only"
        ? { ...guidance, recommendation: `${guidance.recommendation} NB: osapool on tuvastatud ainult nime järgi (IBAN ja õiguslik vorm puuduvad), kontrolli, et see on sama osapool.` }
        : guidance;
      // Build the RAW classified group (no wrapping). The presenter reproduces
      // the double-wrap of transaction description/bank_account_name and the
      // single-wrap of counterparty fields. Key order matches the former
      // toClassifiedResult output so the wrapped envelope stays byte-identical.
      classifiedGroups.push({
        category: classification.category,
        apply_mode: applyMode,
        normalized_counterparty: group.normalized_counterparty,
        display_counterparty: group.display_counterparty,
        recurring: classification.recurring,
        similar_amounts: classification.similar_amounts,
        total_amount: roundMoney(group.transactions.reduce((sum, transaction) => sum + transaction.amount, 0)),
        suggested_booking: suggestion,
        reasons: classification.reasons,
        review_guidance: reviewGuidance,
        ...(payrollGuidance ? { payroll_guidance: payrollGuidance } : {}),
        transactions: group.transactions.map(transaction => ({
          id: transaction.id,
          type: transaction.type,
          amount: transaction.amount,
          date: transaction.date,
          description: transaction.description ?? undefined,
          bank_account_name: transaction.bank_account_name ?? undefined,
          bank_subtype: transaction.bank_subtype,
          accounts_dimensions_id: transaction.accounts_dimensions_id,
          clients_id: transaction.clients_id,
        })),
      });
    }

    const categoryCounts = classifiedGroups.reduce<Record<string, number>>((counts, group) => {
      counts[group.category] = (counts[group.category] ?? 0) + group.transactions.length;
      return counts;
    }, {});

    return ok({
      accountsDimensionsId,
      ...(dateFrom !== undefined ? { dateFrom } : {}),
      ...(dateTo !== undefined ? { dateTo } : {}),
      totalUnconfirmed: unconfirmed.length,
      totalUnmatched: classifiable.length,
      categoryCounts,
      groups: classifiedGroups,
      invoiceMatched,
      alreadyBooked: typeof partition === "string" ? [] : partition.alreadyBooked,
      ownTransfers: typeof partition === "string" ? [] : partition.ownTransfers,
      possibleDuplicates: typeof partition === "string" ? [] : partition.possibleDuplicates,
      totalPartitionedOut: unconfirmed.length - classifiable.length,
      ...(ledgerContextUnavailable !== undefined ? { ledgerContextUnavailable } : {}),
    });
  }

  async applyClassifications(input: ApplyClassificationsInput): Promise<OperationOutcome<ApplyClassificationsResult>> {
    const api = this.api;
    const wrapUntrustedText = this.wrapUntrustedText;
    const dryRun = input.execute !== true;
    const parsed = typeof input.classificationsJson === "string"
      ? safeJsonParse(input.classificationsJson, "classifications_json")
      : input.classificationsJson;
    const groups = extractClassificationGroups(parsed);

    if (!dryRun) {
      // execute_apply gates writes on these reads (transaction still PROJECT,
      // existing supplier, duplicate invoice): bypass the 120 s cache so state
      // changed elsewhere since dry_run_apply is seen. Also drops cached
      // transaction gets, so the fingerprint pass below reads each one live.
      api.clients.invalidateListCache();
      api.purchaseInvoices.invalidateListCache();
      api.saleInvoices.invalidateListCache();
      api.transactions.invalidateListCache();
    }
    const [clients, purchaseArticlesWithVat, purchaseInvoices, accounts, accountDimensions] = await Promise.all([
      api.clients.listAll(),
      getPurchaseArticlesWithVat(api),
      api.purchaseInvoices.listAll(),
      api.readonly.getAccounts({ fresh: !dryRun }),
      api.readonly.getAccountDimensions(),
    ]);
    const isVatRegistered = await isCompanyVatRegistered(api, { freshVatInfo: !dryRun });
    const openPurchases = purchaseInvoices.filter(invoice =>
      invoice.status === "CONFIRMED" && invoice.payment_status !== "PAID",
    );
    const fingerprintContext = { clients, purchaseInvoices, openPurchases, purchaseArticlesWithVat, accounts, accountDimensions, isVatRegistered };

    // Single read-only pass: fetch every transaction ONCE, build the canonical
    // fingerprint, and cache each fetch so the mutation loop reuses it (no
    // re-fetch). Both dry_run_apply (mint the plan from this) and execute_apply
    // (drift-check against the reviewed plan) share this exact computation.
    const gatherCache = new Map<number, GatherOutcome>();
    const approvedBookings = new Map<string, PlanRecord>();
    const liveFingerprint = await this.computeApplyFingerprint(groups, fingerprintContext, gatherCache, approvedBookings);

    // Re-run classification's ledger partition for every row this apply could
    // book: a journal, own transfer or duplicate that appeared after the preview
    // drifts the plan, and a blocked row is skipped. Unreadable ledger fails closed.
    const ledgerBlocks = new Map<number, { code: string; next_action: string }>();
    let ledgerCheck: Record<string, string> | "unavailable" | null = null;
    const rowsOf = (selected: ClassifiedTransactionGroupResult[]) => selected
      .flatMap(group => group.transactions.map(stub => stub.id === undefined ? undefined : gatherCache.get(stub.id)))
      .flatMap(outcome => outcome?.kind === "ok" ? [outcome.transaction] : []);
    // account_distribution rows are booked from the counterparty's history,
    // re-derived here from the fresh ledger; the caller's suggestion is ignored.
    const distributionRows = rowsOf(groups.filter(group => group.apply_mode === "account_distribution"));
    const historyDistributions = new Map<number, HistoryDistribution>();
    // B4: rows that may pay salary, re-derived from the fresh ledger (never from the caller's groups), for every
    // bookable row in either apply mode before the branch is chosen (astra r2: a review-only salary must not become
    // a purchase through the other mode). Purchase rows' decisions are bound in the plan as `payroll_check`.
    const payrollReviews = new Map<number, ClassificationPayrollGuidance>();
    const ruleDecided = new Set<number>();
    const savedRuleDecided = new Set<number>();
    let historyCheck: Record<string, PlanData> | "unavailable" | null = null;
    let payrollCheck: Record<string, PlanData> | "unavailable" | null = null;
    const purchaseRows = rowsOf(groups.filter(group => group.apply_mode === "purchase_invoice" && shouldProcessExpenseAsPurchaseInvoice(group.category)));
    const bookableRows = [...purchaseRows, ...distributionRows];
    if (bookableRows.length > 0) {
      if (!dryRun) api.journals.invalidateListCache();
      const ledger = await loadLedgerContext(api);
      const ledgerTransactions = ledger ? await api.transactions.listAll().catch(() => undefined) : undefined;
      // An incoming row may pay an open sale invoice, and every sale invoice's
      // receivable account is settlement, not direct-booking history: read them
      // for the counterparty history every bookable row's payroll check uses.
      const saleInvoices = await api.saleInvoices.listAll().catch(() => undefined);
      if (!ledger || !ledgerTransactions) {
        ledgerCheck = "unavailable";
        if (distributionRows.length > 0) historyCheck = "unavailable";
        if (purchaseRows.length > 0) payrollCheck = "unavailable";
      } else {
        // A sale invoice's receivable account cannot be the payroll liability: an unreadable sale-invoice list
        // only widens the purchase rows' history, so the payroll check still runs (a purchase-only apply books).
        if (purchaseRows.length > 0) {
          payrollCheck = {};
          const history = buildCounterpartyBookingHistory({
            transactions: ledgerTransactions,
            journals: ledger.journals,
            ownBankDimensionIds: buildBankAccountLookups(ledger.bankAccounts, ledger.accountDimensions).ownDimensionIds,
            invoiceLedgerAccountIds: invoiceLedgerAccountIds(purchaseInvoices, saleInvoices ?? []),
          });
          const ownerCounterparties = buildOwnerCounterpartySet(clients);
          const purchaseRuleDecided = new Set<number>();
          const purchaseSavedRule = new Set<number>();
          for (const freshGroup of groupTransactionsByCounterparty(purchaseRows)) {
            const classification = categorizeTransactionGroup({ ...freshGroup, owner_counterparties: ownerCounterparties });
            const { suggestion } = await resolveClassificationSuggestion(
              api, { purchaseInvoices, purchaseArticlesWithVat, accounts }, clients, freshGroup, classification,
            );
            if (suggestion.source === "category_default" || suggestion.source === "local_rules") {
              for (const transaction of freshGroup.transactions) purchaseRuleDecided.add(transaction.id!);
              if (suggestion.source === "local_rules") for (const transaction of freshGroup.transactions) purchaseSavedRule.add(transaction.id!);
            }
          }
          const routes = payrollRemainderRoutes({ transactions: purchaseRows, journals: ledger.journals, accounts });
          for (const transaction of purchaseRows) {
            // A saved rule outranks history, never explicit salary evidence (astra final B3).
            const payroll = purchaseRuleDecided.has(transaction.id!)
              ? purchaseSavedRule.has(transaction.id!) ? historyPayrollGuidance(undefined, transaction, accounts, routes) : undefined
              : historyPayrollGuidance(historyLookup(history, transaction)?.suggestion?.account_id, transaction, accounts, routes);
            if (payroll) payrollReviews.set(transaction.id!, payroll);
            payrollCheck[String(transaction.id)] = payroll ? { payroll_review: payroll.basis, account_number: payroll.account_number } : null;
          }
        }
        if (distributionRows.length > 0) {
          if (!saleInvoices) {
            historyCheck = "unavailable";
          } else {
            historyCheck = {};
            const openSales = saleInvoices.filter(invoice => invoice.status === "CONFIRMED" && invoice.payment_status !== "PAID");
            const history = buildCounterpartyBookingHistory({
              transactions: ledgerTransactions,
              journals: ledger.journals,
              ownBankDimensionIds: buildBankAccountLookups(ledger.bankAccounts, ledger.accountDimensions).ownDimensionIds,
              invoiceLedgerAccountIds: invoiceLedgerAccountIds(purchaseInvoices, saleInvoices),
            });
            // A saved rule or a statutory category default outranks history
            // (as in classify): re-derived from the fresh rows themselves, so an
            // edited apply_mode, category or counterparty cannot bypass it.
            const ownerCounterparties = buildOwnerCounterpartySet(clients);
            for (const freshGroup of groupTransactionsByCounterparty(distributionRows)) {
              const classification = categorizeTransactionGroup({ ...freshGroup, owner_counterparties: ownerCounterparties });
              const { suggestion } = await resolveClassificationSuggestion(
                api, { purchaseInvoices, purchaseArticlesWithVat, accounts }, clients, freshGroup, classification,
              );
              if (suggestion.source === "category_default" || suggestion.source === "local_rules") {
                for (const transaction of freshGroup.transactions) ruleDecided.add(transaction.id!);
                if (suggestion.source === "local_rules") for (const transaction of freshGroup.transactions) savedRuleDecided.add(transaction.id!);
              }
            }
            const payrollRoutes = payrollRemainderRoutes({ transactions: distributionRows, journals: ledger.journals, accounts });
            for (const transaction of distributionRows) {
              const derived = existingInvoiceMatch(transaction, openSales, openPurchases, clients) || ruleDecided.has(transaction.id!)
                ? undefined
                : historyDistributionFor(history, transaction, clients);
              // Explicit salary evidence holds the row even without a derived history distribution (astra r2).
              const payroll = ruleDecided.has(transaction.id!)
                ? savedRuleDecided.has(transaction.id!) ? historyPayrollGuidance(undefined, transaction, accounts, payrollRoutes) : undefined
                : historyPayrollGuidance(derived?.account_id, transaction, accounts, payrollRoutes);
              const distribution = payroll ? undefined : derived;
              if (payroll) payrollReviews.set(transaction.id!, payroll);
              if (distribution) historyDistributions.set(transaction.id!, distribution);
              historyCheck[String(transaction.id)] = payroll
                ? { payroll_review: payroll.basis, account_number: payroll.account_number }
                : distribution
                  ? { ...distribution, bank_row_bindable: historyAccountBindingRefusal(distribution.account_id, transaction, accounts) === undefined }
                  : null;
            }
          }
        }
        ledgerCheck = {};
        const fresh = new Map(bookableRows.map(transaction => [transaction.id!, transaction]));
        for (const dimensionId of [...new Set(bookableRows.map(transaction => transaction.accounts_dimensions_id))]) {
          const targets = bookableRows.filter(transaction => transaction.accounts_dimensions_id === dimensionId);
          const rows = [
            ...ledgerTransactions.filter(transaction => transaction.accounts_dimensions_id === dimensionId &&
              isProjectTransaction(transaction) && !fresh.has(transaction.id!)),
            ...targets,
          ];
          const partition = typeof dimensionId === "number"
            ? partitionByLedgerContext(api, rows, ledgerTransactions, ledger, dimensionId)
            : "The transaction has no bank dimension.";
          const blocked = typeof partition === "string"
            ? targets.map(transaction => ({ transaction_id: transaction.id!, code: "ledger_unavailable", next_action: partition }))
            : [
              ...partition.alreadyBooked.map(row => ({ ...row, code: `already_booked:${row.journal_ids.join(",")}` })),
              ...partition.ownTransfers.map(row => ({ ...row, code: "own_transfer" })),
              ...partition.possibleDuplicates.map(row => ({ ...row, code: `possible_duplicate:${row.code}:${row.journal_ids.join(",")}` })),
            ];
          for (const row of blocked) {
            if (!fresh.has(row.transaction_id)) continue;
            ledgerCheck[String(row.transaction_id)] = row.code;
            ledgerBlocks.set(row.transaction_id, { code: row.code, next_action: row.next_action });
          }
        }
      }
    }
    const fingerprint: PlanRecord = {
      ...liveFingerprint,
      ledger_check: ledgerCheck,
      ...(historyCheck !== null ? { history_distributions: historyCheck } : {}),
      ...(payrollCheck !== null ? { payroll_check: payrollCheck } : {}),
    };

    // P0-2 execute gate: consume the reviewed plan (consume-once, scope-bound)
    // and compare the FRESH canonical effect. Any material difference vs the
    // reviewed plan — including a caller who edited classifications_json, or live
    // state that moved since the preview — is rejected as plan_drift with ZERO
    // API writes, BEFORE the first mutation. The caller's classifications_json is
    // never the executable authority; it can only match the plan or drift.
    if (!dryRun) {
      if (input.planHandle === undefined) {
        return fail("plan_handle_required", "execute_apply requires the plan_handle returned by dry_run_apply.");
      }
      let storedPlan;
      try {
        storedPlan = this.runtimeSafetyContext.planStore.consume(input.planHandle, BANK_CLASSIFICATION_PLAN_DOMAIN);
      } catch (error) {
        const code = (error as { code?: string }).code ?? "plan_handle_invalid";
        return fail(code, "The reviewed classification plan could not be consumed.");
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(fingerprint)) {
        return fail("plan_drift", "The classifications no longer match the reviewed dry_run_apply plan (transactions, category, apply_mode, supplier, booking, or live transaction state changed). Re-run dry_run_apply and review again.");
      }
    }

    const results: ApplyClassificationGroupResult[] = [];
    // One whole journal read for this run, then the days around each payment again.
    const runJournals: RunJournalReads = { whole: {} };
    const ownConfirmed = new Set<number>();

    for (let index = 0; index < groups.length; index++) {
      const group = groups[index]!;
      await reportProgress(index, groups.length);
      if (!dryRun && stopBeforeNextItem(groups.length - index, "groups")) {
        for (const rest of groups.slice(index)) {
          results.push({
            category: rest.category,
            counterparty: rest.display_counterparty,
            status: "failed",
            notes: [STOPPED_NOTE],
            transactions: rest.transactions.map(transaction => transaction.id).filter((id): id is number => id !== undefined),
          });
        }
        break;
      }
      const notes: string[] = [];
      const transactionIds = group.transactions.map(transaction => transaction.id).filter((id): id is number => id !== undefined);
      const createdInvoiceIds: number[] = [];
      const linkedPairs: NonNullable<ApplyClassificationGroupResult["linked_pairs"]> = [];
      let attemptedTransactionId: number | undefined;
      const linkedTransactionIds: number[] = [];
      const partialMutations: PartialClassificationMutation[] = [];
      let wouldCreateCount = 0;
      let attemptedCreateCount = 0;
      const purchaseReviewReasons: NonNullable<ApplyClassificationGroupResult["review_reasons"]> = [];

      try {
        const freshTransactions: Transaction[] = [];
        for (const transactionStub of group.transactions) {
          if (!transactionStub.id) {
            notes.push("Skipped a transaction without ID.");
            continue;
          }
          // Reuse the fingerprint pass's single fetch (no re-fetch here). The
          // outcome reproduces the exact skip notes; a captured non-404 read error
          // is re-thrown so the affected GROUP fails (never a benign skip).
          const outcome = gatherCache.get(transactionStub.id);
          if (outcome === undefined || outcome.kind === "gone") {
            notes.push(`Transaction ${transactionStub.id} no longer exists.`);
            continue;
          }
          if (outcome.kind === "deleted") {
            notes.push(`Transaction ${transactionStub.id} was deleted since classification; skipped.`);
            continue;
          }
          if (outcome.kind === "confirmed") {
            notes.push(`Transaction ${transactionStub.id} was confirmed since classification; skipped.`);
            continue;
          }
          if (outcome.kind === "non_project") {
            notes.push(`Transaction ${transactionStub.id} is no longer bookable (status ${outcome.status ?? "UNKNOWN"}); skipped.`);
            continue;
          }
          if (outcome.kind === "error") {
            throw outcome.error;
          }
          freshTransactions.push(outcome.transaction);
        }

        if (freshTransactions.length === 0) {
          notes.push("No unconfirmed transactions remain in this classification group.");
          results.push({
            category: group.category,
            counterparty: group.display_counterparty,
            status: "skipped",
            notes,
            transactions: transactionIds,
          });
          continue;
        }

        if (group.apply_mode === "account_distribution") {
          results.push(await this.applyHistoryDistributions({
            group, transactionIds, freshTransactions, notes, dryRun, ledgerCheck, ledgerBlocks,
            historyUnavailable: historyCheck === "unavailable", historyDistributions, payrollReviews, ruleDecided, accounts,
          }));
          continue;
        }

        if (group.apply_mode !== "purchase_invoice" || !shouldProcessExpenseAsPurchaseInvoice(group.category)) {
          notes.push(`Category ${group.category} is review-only and is not auto-booked as a purchase invoice.`);
          results.push({
            category: group.category,
            counterparty: group.display_counterparty,
            status: "skipped",
            notes,
            transactions: transactionIds,
          });
          continue;
        }

        if (!group.suggested_booking.purchase_article_id) {
          notes.push("Missing suggested purchase article ID. Re-run classification after maintaining purchase articles.");
          results.push({
            category: group.category,
            counterparty: group.display_counterparty,
            status: "skipped",
            notes,
            transactions: transactionIds,
          });
          continue;
        }

        let stopped = false;
        for (const [position, transaction] of freshTransactions.entries()) {
          if (!dryRun && stopBeforeNextItem(freshTransactions.length - position, "payments of the current group")) {
            stopped = true;
            notes.push(STOPPED_NOTE);
            break;
          }
          // A classification group may still carry an incoming row (refund,
          // chargeback) — never book it as a purchase invoice and confirm it.
          // Only a checksum-verified marker proves the direction (a flipped dir=).
          const approvedSnapshot = snapshotBankTransaction(transaction);
          const direction = approvedSnapshot.trusted_direction;
          if (direction !== "outgoing") {
            notes.push(`Transaction ${transaction.id} is not an outgoing payment (direction: ${direction}); skipped — only outgoing payments are booked as purchase invoices.`);
            continue;
          }
          if (ledgerCheck === "unavailable") {
            notes.push(`Transaction ${transaction.id} skipped — journals could not be read, so it cannot be checked for an existing booking. Retry later.`);
            continue;
          }
          const ledgerBlock = ledgerBlocks.get(transaction.id!);
          if (ledgerBlock) {
            notes.push(`Transaction ${transaction.id} is already booked or needs ledger review (${ledgerBlock.code}); skipped — ${ledgerBlock.next_action}.`);
            continue;
          }
          // B4 (astra r2): checked before any supplier resolution, invoice creation or link.
          if (payrollCheck === "unavailable") {
            notes.push(`Transaction ${transaction.id} skipped — the payroll check could not read the ledger, so it cannot be ruled out as a salary payment. Retry later.`);
            continue;
          }
          const payroll = payrollReviews.get(transaction.id!);
          if (payroll) {
            notes.push(payrollSkipNote(transaction.id!, payroll));
            purchaseReviewReasons.push({ ...payrollReview(payroll), transaction_id: transaction.id! });
            continue;
          }
          // The payment settles an existing open purchase invoice — booking a
          // new expense invoice for it would double the expense/payable.
          const openMatch = findExistingInvoiceMatch(transaction, [], openPurchases, clients);
          if (openMatch) {
            notes.push(`Transaction ${transaction.id} matches open purchase invoice ${openMatch.invoice_id ?? "(no id)"} (${describeOpenInvoiceMatch(openMatch)}); skipped — reconcile instead.`);
            continue;
          }
          // Resolve historical VAT before supplier resolution can create a client.
          await isCompanyVatRegistered(api, { purchaseDate: transaction.date });
          const supplierResolution = await resolveSupplierFromTransaction(api, clients, transaction, false, group.category);
          let supplier = supplierResolution.client;
          const grossAmount = roundMoney(Math.abs(transaction.amount));
          const transactionCurrency = (transaction.cl_currencies_id ?? "EUR").toUpperCase();
          const transactionCurrencyRate = transaction.currency_rate;
          // M10: the caller echoes classify output back in classifications_json,
          // where counterparty fields were sandbox-wrapped for display. Strip
          // the markers to the canonical business value BEFORE it drives rule
          // matching (findAutoBookingRule), booking suggestions, or is written
          // into the audit summary below — nothing persisted/matched may carry
          // a sandbox marker. The response still re-wraps counterparty text.
          const transactionGroup: TransactionGroup = {
            normalized_counterparty: canonicalBusinessText(group.normalized_counterparty),
            display_counterparty: canonicalBusinessText(group.display_counterparty),
            transactions: [transaction],
          };
          const resolved = await resolveClassificationSuggestion(api, {
            purchaseInvoices,
            purchaseArticlesWithVat,
            accounts,
          }, clients, transactionGroup, {
            category: group.category,
            apply_mode: group.apply_mode,
            recurring: group.recurring,
            similar_amounts: group.similar_amounts,
            reasons: group.reasons,
          });
          if (!supplier?.id && dryRun) {
            // display_counterparty is remitter-controlled bank-statement text
            // (bank_account_name, falling back to description) and this is the
            // only note that puts it into prose. The full apply envelope emitted
            // the sentence verbatim. Uses the injected wrapper — the same
            // mechanism the invalidation note below relies on — so this module
            // still never imports wrapUntrustedOcr, and the surrounding
            // server-authored text stays free of sandbox markers.
            notes.push(`Dry run: transaction ${transaction.id} would require creating a supplier for ${wrapUntrustedText(group.display_counterparty) ?? group.display_counterparty}.`);
          }
          if (resolved.applyMode !== "purchase_invoice") {
            notes.push(`Transaction ${transaction.id} requires manual review before booking. ${resolved.suggestion.reason}`);
            continue;
          }

          if (
            transactionCurrency !== "EUR" &&
            (!Number.isFinite(transactionCurrencyRate) || (transactionCurrencyRate ?? 0) <= 0)
          ) {
            notes.push(
              `Non-EUR transaction ${transaction.id} uses ${transactionCurrency} but has no currency_rate. Review manually or retry after the transaction exposes a valid EUR conversion rate.`
            );
            continue;
          }

          const vatConfig = getAutoBookedVatConfig(isVatRegistered, {
            item: {
              vat_rate_dropdown: resolved.suggestion.vat_rate_dropdown,
              reversed_vat_id: resolved.suggestion.reversed_vat_id,
            } as PurchaseInvoiceItem,
          });
          if (!isVatRegistered && resolved.suggestion.reversed_vat_id !== undefined && resolved.suggestion.reversed_vat_id !== null) {
            notes.push(`Transaction ${transaction.id}: reverse charge from supplier history was not applied — the company is not fully VAT-registered (no input-VAT deduction).`);
          }
          if (isVatRegistered && resolved.suggestion.source === "supplier_history" && resolved.suggestion.reversed_vat_id != null) {
            notes.push(`Transaction ${transaction.id}: ${resolved.suggestion.reason}`);
          }
          const netAmount = deriveAutoBookedNetAmount(grossAmount, vatConfig);
          const purchaseItem = applyPurchaseVatDefaults(
            purchaseArticlesWithVat,
            {
              cl_purchase_articles_id: resolved.suggestion.purchase_article_id,
              purchase_accounts_id: resolved.suggestion.purchase_account_id,
              purchase_accounts_dimensions_id: resolved.suggestion.purchase_account_dimensions_id,
              custom_title: transaction.description ?? `Auto-booked ${group.category}`,
              unit_net_price: netAmount,
              total_net_price: netAmount,
              amount: 1,
              ...vatConfig,
            },
            isVatRegistered,
          );
          const accountErrors = purchaseItemAccountErrors(purchaseItem, purchaseArticlesWithVat, accounts, accountDimensions);
          const vatRateRefusal = isVatRegistered ? vatRateNotInForceRefusal(vatConfig, transaction.date) : undefined;
          if (vatRateRefusal !== undefined) {
            notes.push(`Transaction ${transaction.id} requires manual review before booking. ${vatRateRefusal}`);
            continue;
          }
          const equityRefusal = purchaseItemEquityRefusal(purchaseItem.purchase_accounts_id, accounts);
          if (equityRefusal !== undefined) {
            notes.push(`Transaction ${transaction.id} requires manual review before booking. ${equityRefusal}`);
            continue;
          }
          if (accountErrors.length > 0) {
            notes.push(`Transaction ${transaction.id} requires manual review before booking. ${accountErrors.join(" ")}`);
            continue;
          }

          if (dryRun) {
            wouldCreateCount += 1;
            notes.push(`Dry run: would create purchase invoice for transaction ${transaction.id}.`);
            continue;
          }

          const booking = classificationBooking(supplier, resolved.suggestion, purchaseItem, transaction,
            netAmount, grossAmount, deriveAutoBookedVatPrice(grossAmount, vatConfig));
          const approvedBooking = approvedBookings.get(`${index}:${transaction.id}`);
          if (approvedBooking === undefined || canonicalPlanJson(booking) !== canonicalPlanJson(approvedBooking)) {
            throw new Error(`plan_drift: transaction ${transaction.id} supplier, booking rows, VAT or totals differ from the reviewed plan. Nothing was written for this transaction. Re-run dry_run_apply.`);
          }
          // Supplier materialization is allowed only after the read-only booking
          // still matches. A planned new supplier legitimately receives an ID here.
          if (!supplier?.id) {
            supplier = (await resolveSupplierFromTransaction(api, clients, transaction, true, group.category)).client;
          }
          const supplierId = supplier?.id;
          if (!supplier || !supplierId) {
            notes.push(`Transaction ${transaction.id} could not resolve a supplier client.`);
            continue;
          }

          const invoiceModel: CreatePurchaseInvoiceData = {
            clients_id: supplierId, client_name: supplier.name, number: `AUTO-TX-${transaction.id}`,
            create_date: transaction.date, journal_date: transaction.date, term_days: 0,
            cl_currencies_id: transactionCurrency,
            ...(transactionCurrency !== "EUR" ? { currency_rate: transactionCurrencyRate } : {}),
            liability_accounts_id: resolved.suggestion.liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
            notes: tagNotes(`Auto-created from classified bank transaction ${transaction.id}`), items: [purchaseItem],
          };
          attemptedTransactionId = transaction.id;
          const invoice = await withPurchaseInvoiceLock(api, async () => {
            const duplicates = await scanPurchaseIntakeDuplicates(api, { supplierClientId: supplierId,
              invoiceNumber: `AUTO-TX-${transaction.id}`, grossPrice: grossAmount, invoiceDate: transaction.date, currency: transactionCurrency });
            if (duplicates.invoiceIds.length) {
              notes.push(`Transaction ${transaction.id} held: existing purchase invoice(s) ${duplicates.invoiceIds.join(", ")}; reuse the existing invoice.`);
              return undefined;
            }
            // The open-invoice veto again on the purchase list read inside the lock (Astra EV4 B1):
            // an invoice that appeared after the plan was built, also of the resolved supplier.
            const freshOpenPurchases = (await api.purchaseInvoices.listAll()).filter(invoice =>
              invoice.status === "CONFIRMED" && invoice.payment_status !== "PAID",
            );
            const lockClients = clients.some(client => client.id === supplierId) ? clients : [...clients, supplier];
            const freshMatch = findExistingInvoiceMatch(transaction, [], freshOpenPurchases, lockClients)
              ?? findExistingInvoiceMatch({ ...transaction, clients_id: supplierId }, [], freshOpenPurchases, lockClients);
            if (freshMatch) {
              notes.push(`Transaction ${transaction.id} held: it may pay open purchase invoice ${freshMatch.invoice_id ?? "(no id)"} (${describeOpenInvoiceMatch(freshMatch)}); reconcile instead.`);
              return undefined;
            }
            api.journals.invalidateListCache();
            api.transactions.invalidateListCache();
            const ledger = await loadLedgerContext(api, () =>
              recheckRunJournals(api.journals, runJournals, [transaction.date], ownConfirmed));
            if (runJournals.disagree) {
              notes.push(`Transaction ${transaction.id} held (ledger_reads_disagree): two journal reads of this run show the same journal in different states (registered or deleted), so the duplicate check is not reliable. Run a fresh dry run.`);
              return undefined;
            }
            const ledgerRows = ledger ? await api.transactions.listAll() : undefined;
            if (!ledger || !ledgerRows || typeof transaction.accounts_dimensions_id !== "number") {
              notes.push(`Transaction ${transaction.id} held: fresh ledger scan unavailable after waiting.`);
              return undefined;
            }
            const partition = partitionByLedgerContext(api, [transaction], ledgerRows, ledger, transaction.accounts_dimensions_id);
            if (typeof partition === "string" || partition.alreadyBooked.length || partition.ownTransfers.length || partition.possibleDuplicates.length) {
              notes.push(`Transaction ${transaction.id} held by fresh ledger coverage scan after waiting.`);
              return undefined;
            }
            return createWithFollowUpAudit(api.purchaseInvoices, "apply_transaction_classifications",
              invoiceModel,
              deriveAutoBookedVatPrice(grossAmount, vatConfig),
              grossAmount,
              isVatRegistered,
            );
          });
          if (!invoice) continue;
          const invoiceId = invoice.id;
          if (!invoiceId) {
            throw new Error("createAndSetTotals resolved without a purchase invoice ID");
          }
          attemptedCreateCount += 1;
          createdInvoiceIds.push(invoiceId);
          let observedInvoiceStatus = invoiceClassificationStatus(invoice.status);
          const intendedInvoiceFingerprint = draftFingerprint(invoice);
          const registeredMaterial = registeredMaterialFingerprint(invoice);
          const approvedClientTransition = approvedSnapshot.clients_id !== supplierId ? { from: approvedSnapshot.clients_id, to: supplierId } : undefined;
          logAudit({
            tool: "apply_transaction_classifications", action: "CREATED", entity_type: "purchase_invoice",
            entity_id: invoiceId,
            summary: `Auto-booked purchase invoice from transaction ${transaction.id} (${transactionGroup.display_counterparty})`,
            details: { supplier_name: supplier.name, invoice_number: `AUTO-TX-${transaction.id}`, date: transaction.date, total_gross: grossAmount },
          });

          const recordPostCreateFailure = (
            error: unknown,
            failedStage: PartialClassificationMutation["failed_stage"],
            createdInvoiceStatus: PartialClassificationStatus,
            transactionStatus: PartialClassificationStatus,
          ): void => {
            const ambiguous = isAmbiguousPostCreateFailure(error);
            const nextAction = failedStage === "transaction_reread"
              ? `Use existing purchase invoice ${invoiceId}. Freshly read transaction ${transaction.id}, then continue only after explicit approval.`
              : failedStage === "invoice_confirmation"
                ? `Use existing purchase invoice ${invoiceId}. Freshly read that invoice and transaction ${transaction.id}, then continue only after explicit approval.`
                : `Use existing ${createdInvoiceStatus === "CONFIRMED" ? "confirmed " : ""}purchase invoice ${invoiceId} (status ${createdInvoiceStatus}). Freshly read transaction ${transaction.id}, then continue only after explicit approval.`;
            const bank = bankConfirmationPartial(error, transaction.id!);
            partialMutations.push({
              ...(bank ? { changed_fields: bank.changed_fields, bank_partial: bank } : {}),
              category: ambiguous ? "mutation_indeterminate" : "mutation_failed",
              mutation_may_have_occurred: true,
              failed_stage: failedStage,
              created_invoice_id: invoiceId,
              created_invoice_status: createdInvoiceStatus,
              attempted_transaction_id: transaction.id!,
              transaction_status: bank?.registration === "rejected" || bank?.observed_status
                ? bank.observed_status ?? "UNKNOWN" : transactionStatus,
              next_action: nextAction,
            });
            notes.push(nextAction);
          };

          let freshTransaction: Transaction;
          try {
            // Uncached: the fingerprint pass fetched this transaction moments
            // ago; the post-create re-read must see a confirm made since.
            api.transactions.invalidateListCache();
            freshTransaction = await api.transactions.get(transaction.id!);
          } catch (error) {
            recordPostCreateFailure(error, "transaction_reread", observedInvoiceStatus, "UNKNOWN");
            continue;
          }

          const comparison = compareBankTransactionMaterial(approvedSnapshot, freshTransaction);
          if (!comparison.ok || !isProjectTransaction(freshTransaction) || comparison.snapshot.trusted_direction !== "outgoing") {
            recordPostCreateFailure(new TransactionMaterialDriftError(transaction.id!, comparison.ok ? ["trusted_direction", "status"] : comparison.changedFields),
              "transaction_drift", observedInvoiceStatus, transactionClassificationStatus(freshTransaction));
            continue;
          }

          try {
            const freshDraft = await api.purchaseInvoices.get(invoiceId);
            observedInvoiceStatus = invoiceClassificationStatus(freshDraft.status);
            const mismatches = draftReadbackMismatches(freshDraft, invoiceModel, { vatPrice: deriveAutoBookedVatPrice(grossAmount, vatConfig), grossPrice: grossAmount }, isVatRegistered, accounts);
            if (freshDraft.status !== "PROJECT" || draftFingerprint(freshDraft) !== intendedInvoiceFingerprint || mismatches.length) {
              throw new TransactionMaterialDriftError(transaction.id!, ["purchase_invoice_material", ...mismatches]);
            }
            api.transactions.invalidateListCache();
            const beforeInvoiceConfirm = await api.transactions.get(transaction.id!);
            const beforeComparison = compareBankTransactionMaterial(approvedSnapshot, beforeInvoiceConfirm);
            if (!beforeComparison.ok || !isProjectTransaction(beforeInvoiceConfirm) || beforeComparison.snapshot.trusted_direction !== "outgoing") {
              throw new TransactionMaterialDriftError(transaction.id!, beforeComparison.ok ? ["trusted_direction", "status"] : beforeComparison.changedFields);
            }
            await api.purchaseInvoices.confirmWithTotals(invoiceId, isVatRegistered, {
              expectedDraftFingerprint: intendedInvoiceFingerprint,
              accounts,
            });
            observedInvoiceStatus = "CONFIRMED";
            logAudit({
              tool: "apply_transaction_classifications", action: "CONFIRMED", entity_type: "purchase_invoice",
              entity_id: invoiceId,
              summary: `Auto-confirmed purchase invoice ${invoiceId} for transaction ${transaction.id}`,
              details: { invoice_id: invoiceId, transaction_id: transaction.id },
            });
          } catch (error) {
            recordPostCreateFailure(
              error,
              error instanceof TransactionMaterialDriftError ? "transaction_drift" : "invoice_confirmation",
              isAmbiguousPostCreateFailure(error) ? "UNKNOWN" : observedInvoiceStatus,
              "PROJECT",
            );
            continue;
          }

          // The invoice was just created for the rule-resolved supplier, while the
          // transaction's client came from CAMT counterparty resolution. The
          // supplier owns the payable sub-ledger, so this plan-approved flow
          // moves the transaction to it rather than refusing the confirm.
          const clientReassignedToInvoice =
            freshTransaction.clients_id != null && freshTransaction.clients_id !== supplierId;
          try {
            api.transactions.invalidateListCache();
            freshTransaction = await api.transactions.get(transaction.id!);
            const finalComparison = compareBankTransactionMaterial(approvedSnapshot, freshTransaction);
            if (!finalComparison.ok || !isProjectTransaction(freshTransaction) || finalComparison.snapshot.trusted_direction !== "outgoing") {
              throw new TransactionMaterialDriftError(transaction.id!, finalComparison.ok ? ["trusted_direction", "status"] : finalComparison.changedFields);
            }
            const freshInvoice = await api.purchaseInvoices.get(invoiceId);
            observedInvoiceStatus = invoiceClassificationStatus(freshInvoice.status);
            if (freshInvoice.status !== "CONFIRMED" || registeredMaterialFingerprint(freshInvoice) !== registeredMaterial) {
              throw new TransactionMaterialDriftError(transaction.id!, ["purchase_invoice_material"]);
            }
            ownConfirmed.add(transaction.id!);
            await api.transactions.confirm(transaction.id!, [{
              related_table: "purchase_invoices",
              related_id: invoiceId,
              amount: transaction.amount,
            }], { reassignClientToInvoice: approvedClientTransition !== undefined, approvedClientTransition,
              expectedTransaction: approvedSnapshot,
              expectedLinkedInvoices: { [`purchase_invoices:${invoiceId}`]: snapshotLinkedInvoice("purchase_invoices", freshInvoice) } });
            logAudit({
              tool: "apply_transaction_classifications", action: "CONFIRMED", entity_type: "transaction",
              entity_id: transaction.id!,
              summary: `Auto-confirmed transaction ${transaction.id} against invoice ${invoiceId}`,
              details: {
                amount: transaction.amount,
                invoice_id: invoiceId,
                ...(clientReassignedToInvoice ? { client_reassigned_to_invoice: true } : {}),
              },
            });
          } catch (error) {
            recordPostCreateFailure(
              error,
              error instanceof TransactionMaterialDriftError ? "transaction_drift" : "transaction_confirmation",
              observedInvoiceStatus,
              isAmbiguousPostCreateFailure(error) || error instanceof TransactionMaterialDriftError ? "UNKNOWN" : "PROJECT",
            );
            continue;
          }

          if (clientReassignedToInvoice) {
            notes.push(
              `Transaction ${transaction.id}: payer client ${freshTransaction.clients_id} replaced by supplier client ${supplierId} `
              + `so the payable is booked under the invoice's supplier (bank payer name kept).`
            );
          }
          linkedTransactionIds.push(transaction.id!);
          linkedPairs.push({ transaction_id: transaction.id!, invoice_id: invoiceId });
        }

        const status = dryRun
          ? (wouldCreateCount > 0 ? "dry_run_preview" : "skipped")
          : stopped || partialMutations.length > 0
            ? "failed"
            : attemptedCreateCount > 0 && linkedTransactionIds.length === attemptedCreateCount
              ? "applied"
              : attemptedCreateCount > 0
                ? "failed"
                : "skipped";

        if (status === "failed" && linkedTransactionIds.length > 0) {
          notes.push(
            `Group reported as failed; the following transactions were already booked successfully and were left in place: ${linkedTransactionIds.join(", ")}.`
          );
        }

        results.push({
          category: group.category,
          counterparty: group.display_counterparty,
          status,
          notes,
          transactions: transactionIds,
          ...(status === "failed" && linkedPairs.length ? { linked_pairs: linkedPairs } : {}),
          ...(dryRun && wouldCreateCount > 0 ? { would_create_invoices: wouldCreateCount } : {}),
          created_invoice_ids: dryRun ? undefined : createdInvoiceIds,
          linked_transaction_ids: dryRun ? undefined : linkedTransactionIds,
          partial_mutations: partialMutations.length > 0 ? partialMutations : undefined,
          ...(purchaseReviewReasons.length ? { review_reasons: purchaseReviewReasons } : {}),
        });
      } catch (error) {
        // Upstream error bodies are untrusted: this loop calls create/resolve
        // with values derived from display_counterparty, so a backend validation
        // error can echo remitter-controlled text back. Same treatment as the
        // invalidation note above.
        const message = error instanceof Error ? error.message : String(error);
        notes.push(wrapUntrustedText(message) ?? message);
        const unknownCreation = error instanceof MutationIndeterminateError &&
          error.entity === "purchase_invoice" && error.operation === "create";
        if (unknownCreation) {
          logAudit({ tool: "apply_transaction_classifications", action: "MUTATION_INDETERMINATE",
            entity_type: "purchase_invoice", entity_id: error.entityId,
            summary: "Invoice creation outcome unknown. Reconcile before any retry.",
            details: { transaction_ids: transactionIds, attempted_transaction_id: attemptedTransactionId, automatic_retry_forbidden: true } });
        }
        results.push({
          category: group.category,
          counterparty: group.display_counterparty,
          status: "failed",
          ...(linkedPairs.length ? { linked_pairs: linkedPairs } : {}),
          ...(error instanceof InvoiceCreationError ? {
            creation_partial: { attempted_transaction_id: attemptedTransactionId, created_invoice_id: error.invoiceId, cleanup: error.cleanup, automatic_retry_forbidden: true as const },
          } : unknownCreation ? {
            creation_partial: { attempted_transaction_id: attemptedTransactionId, created_invoice_id: error.entityId, cleanup: "not_attempted" as const, automatic_retry_forbidden: true as const },
          } : {}),
          notes,
          transactions: transactionIds,
          created_invoice_ids: dryRun ? undefined : createdInvoiceIds,
          linked_transaction_ids: dryRun ? undefined : linkedTransactionIds,
          partial_mutations: partialMutations.length > 0 ? partialMutations : undefined,
        });
      }
    }

    const summary = {
      applied: results.filter(result => result.status === "applied").length,
      skipped: results.filter(result => result.status === "skipped").length,
      dry_run_preview: results.filter(result => result.status === "dry_run_preview").length,
      failed: results.filter(result => result.status === "failed").length,
    };
    const mode = dryRun ? "DRY_RUN" : "EXECUTED";

    // P0-2 dry_run_apply: mint the consume-once handle bound to the FRESH
    // canonical effect. execute_apply must present it and recompute an identical
    // fingerprint. The preview `results` above are the operator's review surface;
    // the plan fingerprint is the machine-checked binding of that same effect.
    let planHandle: string | undefined;
    if (dryRun) {
      const planInput: ExecutionPlanInput = {
        normalizedArgs: fingerprint,
        sourceIdentities: [],
        liveSnapshot: {
          groups: groups.length,
          bookable_groups: (fingerprint.groups as PlanData[] | undefined)?.filter(
            group => typeof group === "object" && group !== null && !Array.isArray(group) && (group as Record<string, PlanData>).bookable === true,
          ).length ?? 0,
        },
        // Reviewable commands per group, each carrying at most
        // CLASSIFICATION_REVIEW_CHUNK_SIZE transactions' effects from the fresh
        // fingerprint, so get_execution_plan_page can page what approval covers
        // (one command fits one sandboxed review string). Review-only data:
        // execute still re-derives and compares the whole fingerprint.
        commands: groups.flatMap((group, index) =>
          classificationGroupReview(group, index + 1, (fingerprint.groups as PlanData[])[index], ledgerCheck, historyCheck).map(projection => ({
            id: `bank-classification-group-${projection.group}-part-${projection.part}`,
            category: "bank_classification_apply",
            reviewProjection: projection as unknown as PlanData,
          }))),
        counts: { groups: groups.length },
        totals: {},
        exclusions: [],
        reviews: [],
        privatePayload: { schema: "bank_classification_apply_v1" },
      };
      planHandle = this.runtimeSafetyContext.planStore.issue(BANK_CLASSIFICATION_PLAN_DOMAIN, planInput);
    }

    return ok({ mode, dryRun, summary, results, ...(planHandle !== undefined ? { planHandle } : {}) });
  }
}

/** Transactions per public review command: one command stays well under the 20,000-character review string. */
export const CLASSIFICATION_REVIEW_CHUNK_SIZE = 10;

/** One transaction in a classification review command: its fresh state and booking effect. */
export interface ClassificationReviewTransaction {
  /** null for a transaction without an id, which is skipped (`present: false`). */
  readonly id: number | null;
  readonly status?: string | null;
  readonly amount?: number | null;
  readonly base_amount?: number | null;
  readonly currency?: string;
  readonly currency_rate?: number | null;
  readonly date?: string | null;
  readonly accounts_dimensions_id?: number | null;
  readonly clients_id?: number | null;
  /** Purchase-invoice effect (supplier, invoice number, accounts/VAT, amounts); null when nothing is booked. */
  readonly booking?: PlanData;
  /** History-distribution effect (account, dimension, amount, client and whether it is set first).
   * bank_row_bindable=false means the chart disallows that direction: the row is skipped. */
  readonly history_distribution?: PlanData;
  readonly ledger_check?: string;
  readonly [key: string]: PlanData | undefined;
}

/**
 * The public review projection of one `bank_classification_apply` command
 * (`bank-classification-group-{group}-part-{part}`): the group's header and up
 * to CLASSIFICATION_REVIEW_CHUNK_SIZE of its transactions, in order.
 */
export interface ClassificationGroupReviewProjection {
  /** 1-based group number. */
  readonly group: number;
  /** 1-based part of the group; `parts` parts together list all `group_transactions` transactions. */
  readonly part: number;
  readonly parts: number;
  readonly group_transactions: number;
  readonly category: string;
  readonly apply_mode: string;
  readonly counterparty: string;
  readonly bookable: PlanData;
  readonly ledger_check?: "unavailable";
  readonly history_distributions?: "unavailable";
  readonly transactions: readonly ClassificationReviewTransaction[];
}

/** Public review projection of one apply group, in bounded parts: each
 * transaction's fresh state and its booking effect (purchase invoice or history
 * distribution, including a client set first), without the material snapshot
 * the fingerprint binds. */
function classificationGroupReview(
  group: ClassifiedTransactionGroupResult,
  groupNumber: number,
  fingerprintGroup: PlanData | undefined,
  ledgerCheck: Record<string, string> | "unavailable" | null,
  historyCheck: Record<string, PlanData> | "unavailable" | null,
): ClassificationGroupReviewProjection[] {
  const fp = (fingerprintGroup ?? {}) as Record<string, PlanData>;
  const fingerprintTransactions = Array.isArray(fp.transactions) ? fp.transactions as PlanData[] : [];
  const transactions = fingerprintTransactions.map(entry => {
    const { material: _material, ...state } = entry as Record<string, PlanData>;
    const key = String(state.id);
    return stripUndefinedDeep({
      ...state,
      ...(ledgerCheck !== null && ledgerCheck !== "unavailable" && ledgerCheck[key] !== undefined ? { ledger_check: ledgerCheck[key] } : {}),
      ...(historyCheck !== null && historyCheck !== "unavailable" && key in historyCheck ? { history_distribution: historyCheck[key] ?? null } : {}),
    }) as unknown as ClassificationReviewTransaction;
  });
  const parts = Math.max(1, Math.ceil(transactions.length / CLASSIFICATION_REVIEW_CHUNK_SIZE));
  return Array.from({ length: parts }, (_, index) => ({
    group: groupNumber,
    part: index + 1,
    parts,
    group_transactions: transactions.length,
    category: group.category,
    apply_mode: group.apply_mode,
    counterparty: group.display_counterparty,
    bookable: fp.bookable ?? null,
    ...(ledgerCheck === "unavailable" ? { ledger_check: "unavailable" as const } : {}),
    ...(historyCheck === "unavailable" && group.apply_mode === "account_distribution" ? { history_distributions: "unavailable" as const } : {}),
    transactions: transactions.slice(index * CLASSIFICATION_REVIEW_CHUNK_SIZE, (index + 1) * CLASSIFICATION_REVIEW_CHUNK_SIZE),
  }));
}

export function createClassificationOperations(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  wrapUntrustedText: WrapUntrustedText,
): ClassificationOperations {
  return new ClassificationOperationsImpl(api, runtimeSafetyContext, wrapUntrustedText);
}
