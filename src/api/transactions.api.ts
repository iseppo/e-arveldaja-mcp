import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { exactCents } from "../money-cents.js";
import { settlementRateAgrees } from "../money.js";
import { isUnpaidPaymentStatus } from "../banking/reconciliation/match-score.js";
import { fxLineLimitCents } from "../banking/reconciliation/fx-settlement.js";
import { storedTypeReversesInvoice } from "../banking/reconciliation/document-reference.js";
import type { HttpClient } from "../http-client.js";
import { HttpError, type HttpMethod } from "../http-client.js";
import type { Transaction, TransactionDistribution, PurchaseInvoice, SaleInvoice, ApiResponse } from "../types/api.js";
import type { CreateBankTransactionPayload, UpdateBankTransactionRequest } from "../types/mutations.js";
import { classifyMutationFailure, isMutationIndeterminate, MutationIndeterminateError } from "../mutation-outcome.js";
import { bankTransactionDirection, storedTypeContradictsMarker } from "../bank-transaction-direction.js";
import { BaseResource, cache } from "./base-resource.js";
import { JournalsApi } from "./journals.api.js";
import { afterRegistration } from "../banking/confirmation-outcome.js";
import { differentSourceReference, duplicateScanRange, findDuplicatePostingsInJournals, journalSourceReferenceIdentity, transactionSourceReferenceIdentity } from "../bank-posting-duplicate-guard.js";
import { storedBankReferenceSource } from "../camt/duplicate-identity.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import { accountBindingRefusal, AccountNotBankBindableError } from "../banking/account-binding-refusal.js";
import { resolvePayrollLiability, type PayrollLiabilityResolution } from "../banking/salary-payment.js";
import {
  compareBankTransactionMaterial, snapshotBankTransaction, snapshotLinkedInvoice, changedLinkedInvoiceFields, DIRECTION_TYPE_CONFLICT, INVOICE_DIRECTION_CONFLICT, invoiceAllocationBar, partlyPaidBar, duplicatePaymentBar, duplicatePostingBar, unreadableBar, openAmountFromLinksWarning, TransactionMaterialDriftError,
  type BankTransactionMaterialSnapshot, type ExpectedLinkedInvoices, type InvoiceTable, type LinkedInvoiceMaterialSnapshot,
} from "../banking/transaction-material-snapshot.js";
export { TransactionMaterialDriftError } from "../banking/transaction-material-snapshot.js";
import type { AccountDistributionGuard, EquityBankApproval, EquityBankTransaction } from "../equity-journal-policy.js";

/** A foreign bank row can be allocated in its own currency or the verified
 * EUR base. Its distribution has no per-line unit and cannot mix the two.
 * Only the reconciliation executor's reviewed exchange-difference confirm
 * (`fxDifferenceAccountsId`) may carry a negative row; see fxGainAllocationFits. */
function bankAllocationFits(bank: BankTransactionMaterialSnapshot, invoiceSnapshots: Iterable<LinkedInvoiceMaterialSnapshot>, rows: TransactionDistribution[], fxDifferenceAccountsId?: number): boolean {
  const invoices = Array.from(invoiceSnapshots);
  const units = new Set(invoices.map(inv => inv.cl_currencies_id));
  if (!units.size) return true;
  if (bank.amount == null || !bank.cl_currencies_id) return false;
  try {
    let remaining: number = exactCents(bank.amount);
    const usesBase = bank.cl_currencies_id !== "EUR" && units.has("EUR");
    const credits = rows.filter(row => exactCents(row.amount) < 0);
    if (bank.cl_currencies_id === "EUR") {
      if (bank.currency_rate != null && bank.currency_rate !== 1) return false;
      if (bank.base_amount != null && remaining !== exactCents(bank.base_amount)) return false;
      if (credits.length > 0) {
        if (!fxGainAllocationFits(bank, invoices, rows, fxDifferenceAccountsId)) return false;
        remaining -= exactCents(credits[0]!.amount);
        rows = rows.filter(row => row !== credits[0]);
      }
    } else {
      if (bank.base_amount != null && !settlementRateAgrees(bank.amount, bank.base_amount, bank.currency_rate)) return false;
      if (usesBase) {
        if (units.size !== 1 || bank.base_amount == null ||
            rows.some(row => row.related_table !== "purchase_invoices" && row.related_table !== "sale_invoices")) return false;
        remaining = exactCents(bank.base_amount);
      }
    }
    for (const row of rows) {
      const cents = exactCents(row.amount);
      if (cents <= 0 || cents > remaining) return false;
      remaining -= cents;
    }
    return !usesBase || remaining === 0;
  } catch {
    return false;
  }
}

/**
 * The exchange-gain shape, and only it: an explicit-EUR bank row paying exactly
 * one foreign-currency purchase invoice its whole EUR base (agreeing with its
 * rate), plus one negative row crediting the FX account the caller opted in
 * with, no larger than the automatic FX-line limit, all rows adding up to the
 * bank amount. Anything else with a negative row is refused, so a negative
 * row can never overpay an invoice or credit an arbitrary account.
 */
function fxGainAllocationFits(
  bank: BankTransactionMaterialSnapshot, invoices: readonly LinkedInvoiceMaterialSnapshot[], rows: TransactionDistribution[], fxDifferenceAccountsId: number | undefined,
): boolean {
  if (fxDifferenceAccountsId === undefined || bank.cl_currencies_id !== "EUR" || bank.amount == null || rows.length !== 2 || invoices.length !== 1) return false;
  const invoice = invoices[0]!;
  const credit = rows.find(row => exactCents(row.amount) < 0);
  const invoiceRow = rows.find(row => row !== credit);
  if (!credit || !invoiceRow || credit.related_table !== "accounts" || credit.related_id !== fxDifferenceAccountsId) return false;
  if (invoiceRow.related_table !== "purchase_invoices" || invoice.table !== "purchase_invoices" || invoiceRow.related_id !== invoice.id) return false;
  const base = invoice.base_gross_price;
  if (!invoice.cl_currencies_id || invoice.cl_currencies_id === "EUR" || base == null || base <= 0 || invoice.gross_price == null ||
      !settlementRateAgrees(invoice.gross_price, base, invoice.currency_rate)) return false;
  if (exactCents(invoiceRow.amount) !== exactCents(base) || -exactCents(credit.amount) > fxLineLimitCents(base)) return false;
  return exactCents(invoiceRow.amount) + exactCents(credit.amount) === exactCents(bank.amount);
}

/**
 * EUR cents one linked bank row has already paid on this purchase invoice, or
 * null when the row does not prove it: a confirmed EUR row whose complete
 * distribution names the invoice. Live items carry no currency of their own
 * (`amount` is in the row's currency); `item_currency` and `item_sum` are the
 * linked invoice's. A stored "D" or a signed incoming marker is money in, so it
 * refuses. A stored "C" alone proves nothing, as older rows all read "C", but a
 * supplier refund counted here only lowers the open amount.
 */
function provenPaymentCents(payment: Transaction, paymentId: number, invoice: LinkedInvoiceMaterialSnapshot): number | null {
  const euros = (row: { amount?: number | null; base_amount?: number | null; currency_rate?: number | null }): number => {
    const cents = exactCents(row.amount ?? NaN);
    if ((row.currency_rate != null && row.currency_rate !== 1) || (row.base_amount != null && exactCents(row.base_amount) !== cents) || cents <= 0) {
      throw new Error("not a positive EUR amount");
    }
    return cents;
  };
  try {
    if (payment.id !== paymentId || payment.is_deleted || payment.status !== "CONFIRMED" || payment.cl_currencies_id !== "EUR" ||
        payment.type !== "C" || snapshotBankTransaction(payment).trusted_direction === "incoming" || !Array.isArray(payment.items)) return null;
    let total = 0;
    let paid = 0;
    for (const item of payment.items) {
      if (item.is_deleted || (item.cl_currencies_id ?? "EUR") !== "EUR") return null;
      const cents = euros(item);
      total += cents;
      if (item.relation_table !== invoice.table || item.relation_id !== invoice.id) continue;
      if ((item.item_currency ?? "EUR") !== "EUR" ||
          (item.item_sum != null && exactCents(item.item_sum) !== exactCents(invoice.gross_price ?? NaN))) return null;
      paid += cents;
    }
    return paid > 0 && total === euros(payment) ? paid : null;
  } catch {
    return null;
  }
}

/** Both rows carry the same bank reference (raw, or hashed in the import marker) or Wise transfer id. */
function sameSourceReference(left: Transaction, right: Transaction): boolean {
  const a = transactionSourceReferenceIdentity(left);
  const b = transactionSourceReferenceIdentity(right);
  return (a?.camt !== undefined && a.camt === b?.camt) || (a?.wise !== undefined && a.wise.id === b?.wise?.id && a.wise.leg === b.wise.leg);
}

/** References that prove two payments: both from one source, and different. LHV and CAMT number one payment differently. */
function provenDifferentPayments(left: Transaction, right: Transaction): boolean {
  const a = transactionSourceReferenceIdentity(left);
  const b = transactionSourceReferenceIdentity(right);
  const source = storedBankReferenceSource(left);
  return differentSourceReference(a, b) &&
    (a?.camt === undefined || b?.camt === undefined || (source !== undefined && source === storedBankReferenceSource(right)));
}

/** One account and amount within the bank duplicate scan's window, unless the references prove two payments. */
function nearbyEqualPayment(left: Transaction, right: Transaction): boolean {
  const { start_date, end_date } = duplicateScanRange(left.date);
  return left.accounts_dimensions_id === right.accounts_dimensions_id && left.amount === right.amount &&
    right.date >= start_date && right.date <= end_date &&
    !provenDifferentPayments(left, right);
}

/** The bank row being confirmed, and the EUR cents its proven invoices have been paid earlier. */
interface ProvenPayments {
  readonly row: Transaction;
  readonly cents: Map<`${InvoiceTable}:${number}`, number>;
  readonly journalApproval: TransactionConfirmOptions["duplicateJournalApproval"];
}

/** Repeated allocations to one invoice consume the same balance. Compare
 * like currencies, using only the actual EUR base for a cross-currency link. */
function allocationFits(invoice: LinkedInvoiceMaterialSnapshot, rows: TransactionDistribution[], bank: BankTransactionMaterialSnapshot, paidCents = 0): boolean {
  const nominal = invoice.cl_currencies_id;
  const currency = bank.cl_currencies_id;
  if (!nominal || !currency) return false;
  if (nominal === "EUR") {
    if (invoice.currency_rate != null && invoice.currency_rate !== 1) return false;
  } else if (invoice.base_gross_price != null && (invoice.gross_price == null ||
      !settlementRateAgrees(invoice.gross_price, invoice.base_gross_price, invoice.currency_rate))) return false;
  const gross = nominal === "EUR" ? invoice.gross_price ?? invoice.base_gross_price :
    nominal === currency ? invoice.gross_price : currency === "EUR" ? invoice.base_gross_price : null;
  if (gross == null || gross <= 0) return false;
  try {
    let remaining: number = exactCents(gross);
    if (nominal === "EUR" && invoice.base_gross_price != null && remaining !== exactCents(invoice.base_gross_price)) return false;
    remaining -= paidCents;
    for (const row of rows) {
      if (row.related_table !== invoice.table || row.related_id !== invoice.id) continue;
      const cents = exactCents(row.amount);
      if (cents <= 0 || cents > remaining) return false;
      remaining -= cents;
    }
    return true;
  } catch {
    return false;
  }
}

export interface TransactionConfirmOptions {
  /** Manual confirmation only, after checking the original statement. */
  camtReviewDigest?: string;
  /**
   * Reviewed exchange-difference confirm only (reconciliation executor; never
   * confirm_transaction): the FX account a single negative exchange-gain row
   * may credit. Without it no negative row is accepted next to an invoice.
   */
  fxDifferenceAccountsId?: number;
  /** Bank row used for the manual inter-account duplicate scan under this lock. */
  camtScanSnapshot?: BankTransactionMaterialSnapshot;
  /** A removed bank link must not turn a reviewed transfer into an ordinary GL row. */
  camtBankMap?: readonly { dimensionId: number; accountId: number; bankId?: number; accountNo: string; iban: string }[];
  /** Similar-amount transfer journals shown to the owner with the CAMT refusal; the digest covers exactly these. */
  camtReviewedJournalIds?: readonly number[];
  autoFixClientsId?: boolean;
  reassignClientToInvoice?: boolean;
  expectedTransaction?: BankTransactionMaterialSnapshot;
  expectedLinkedInvoices?: ExpectedLinkedInvoices;
  approvedClientTransition?: { readonly from: number | null; readonly to: number };
  /** Manual invoice link. Validate the selected client and row before changing either. */
  requestedInvoiceClient?: { readonly baseline: BankTransactionMaterialSnapshot; readonly id: number };
  /** Owner approval for equity `accounts` rows (confirm_transaction only); see setAccountDistributionGuard. */
  equityApproval?: EquityBankApproval;
  /** Journals the owner says book another payment (confirm_transaction only); onAccepted gets those that would have refused. */
  duplicateJournalApproval?: { readonly ids: readonly number[]; readonly onAccepted: (ids: readonly number[]) => void };
  /**
   * The client the caller approved and wrote (confirm_transaction replace_client): re-read right
   * before register; any other client throws TransactionClientChangedError and nothing is registered.
   */
  expectedClientsId?: number;
  /** Material immediately before an explicit client write by confirm_transaction. */
  clientWriteBaseline?: BankTransactionMaterialSnapshot;
}

/** The transaction's client changed after the caller wrote the approved one; nothing was registered. */
export class TransactionClientChangedError extends Error {
  readonly transactionId: number;
  readonly expectedClientsId: number;
  readonly actualClientsId: number | null;
  constructor(transactionId: number, expectedClientsId: number, actualClientsId: number | null) {
    super(
      `Transaction ${transactionId} clients_id is ${String(actualClientsId)} right before registration, not the approved ` +
      `${expectedClientsId}; nothing was confirmed.`,
    );
    this.name = "TransactionClientChangedError";
    this.transactionId = transactionId;
    this.expectedClientsId = expectedClientsId;
    this.actualClientsId = actualClientsId;
  }
}

function isHttpMethod(value: unknown): value is HttpMethod {
  return value === "GET" || value === "POST" || value === "PUT" ||
    value === "PATCH" || value === "DELETE";
}

/**
 * Rebuild the HttpError behind a MutationIndeterminateError's serialized cause
 * when that cause is itself an indeterminate HTTP outcome (network drop,
 * timeout, 5xx, 408 — see classifyMutationFailure).
 */
function getNormalizedNetworkCause(error: unknown): HttpError | undefined {
  try {
    if (!isMutationIndeterminate(error)) return undefined;
    if (typeof error.cause !== "object" || error.cause === null) return undefined;
    const cause = error.cause as unknown as Record<string, unknown>;
    const status = cause.status;
    if (
      cause.name !== "HttpError" ||
      !(status === "network" || (
        typeof status === "number" &&
        Number.isFinite(status) &&
        classifyMutationFailure(new HttpError("", status, "GET", "/")) === "indeterminate"
      )) ||
      typeof cause.message !== "string" ||
      typeof cause.path !== "string" ||
      cause.path.trim() === "" ||
      !isHttpMethod(cause.method)
    ) {
      return undefined;
    }
    return new HttpError(cause.message, status as number | "network", cause.method, cause.path);
  } catch {
    return undefined;
  }
}

/** A genuine writer ambiguity survives even when no HTTP response could be
 * decoded. Structural errors still need a validated transport cause. */
export function uncertainClientRollback(id: number, error: unknown): MutationIndeterminateError | undefined {
  const cause = getNormalizedNetworkCause(error) ??
    (error instanceof MutationIndeterminateError ||
     (error instanceof HttpError && classifyMutationFailure(error) === "indeterminate") ? error : undefined);
  if (!cause) return undefined;
  return new MutationIndeterminateError({
    operation: "rollback", entity: "transaction", entityId: id,
    businessKey: "transaction:" + id, affectedCaches: ["/transactions"], cause,
    nextAction: "Freshly read transaction " + id + "; clients_id cleanup may or may not have committed.",
  });
}

const LINKED_INVOICE_CLIENT_MISMATCH_NEXT_ACTION =
  "After the owner approves, re-run confirm_transaction with reassign_client_to_invoice: true to book the receipt under the invoice's " +
  "client, or fix the linked invoice; the journal client comes from the transaction's client and would land " +
  "the 1210/2310 entry in the wrong sub-ledger.";

/**
 * The payer on the bank transaction is not the client on the linked invoice.
 *
 * `journal.clients_id` is copied from `transaction.clients_id`, and postings
 * carry no client of their own, so registering this distribution would book the
 * receivable/payable leg into the payer's sub-ledger while the invoice stays
 * open in the invoice client's. Thrown before the register call — nothing is
 * mutated.
 */
export class LinkedInvoiceClientMismatchError extends Error {
  readonly category = "linked_invoice_client_mismatch";
  readonly transaction_id: number;
  readonly transaction_clients_id: number;
  readonly invoice_table: string;
  readonly invoice_id: number;
  readonly invoice_clients_id: number;
  readonly next_action = LINKED_INVOICE_CLIENT_MISMATCH_NEXT_ACTION;

  constructor(details: {
    transactionId: number;
    transactionClientsId: number;
    invoiceTable: string;
    invoiceId: number;
    invoiceClientsId: number;
  }) {
    super(
      `Transaction ${details.transactionId} is booked to client ${details.transactionClientsId}, but the linked ` +
      `${details.invoiceTable} ${details.invoiceId} belongs to client ${details.invoiceClientsId}. Confirming ` +
      `would post the receipt into the payer's client sub-ledger instead of the invoice client's.`,
    );
    this.name = "LinkedInvoiceClientMismatchError";
    this.transaction_id = details.transactionId;
    this.transaction_clients_id = details.transactionClientsId;
    this.invoice_table = details.invoiceTable;
    this.invoice_id = details.invoiceId;
    this.invoice_clients_id = details.invoiceClientsId;
  }
}

/**
 * The linked invoices belong to different clients. One journal has one client
 * (copied from the transaction), so whichever client the transaction carries —
 * auto-filled or already set — the other invoices' receipts would land in the
 * wrong sub-ledger. Thrown before any mutation; the payment must be split into
 * one transaction per client.
 */
export class LinkedInvoiceClientsAmbiguousError extends Error {
  readonly category = "linked_invoice_clients_ambiguous";
  readonly transaction_id: number;
  readonly invoice_clients_ids: number[];
  readonly next_action =
    "Split the payment into one bank transaction per client (one journal carries one client), then confirm " +
    "each against its own client's invoices; setting clients_id cannot make a mixed-client distribution valid.";

  constructor(details: { transactionId: number; invoiceClientsIds: number[]; transactionClientsId?: number | null }) {
    super(
      `Transaction ${details.transactionId} ` +
      (typeof details.transactionClientsId === "number" ? `is booked to client ${details.transactionClientsId}` : "has no client") +
      ` and its linked invoices belong to different clients (${details.invoiceClientsIds.join(", ")}); ` +
      `one journal has one client, so refusing to confirm.`,
    );
    this.name = "LinkedInvoiceClientsAmbiguousError";
    this.transaction_id = details.transactionId;
    this.invoice_clients_ids = details.invoiceClientsIds;
  }
}

interface LinkedInvoiceClient {
  table: string;
  id: number;
  clientsId: number;
}

/** Snapshot before touching clients_id. VOID is the explicit invalidate/repair
 * cycle and must stay VOID until registration, just as PROJECT must stay PROJECT. */
export function clientWriteBaseline(id: number, tx: Transaction): BankTransactionMaterialSnapshot {
  if (storedTypeContradictsMarker(tx)) throw new TransactionMaterialDriftError(id, [DIRECTION_TYPE_CONFLICT]);
  const baseline = snapshotBankTransaction(tx);
  if (baseline.invalid.some(issue => issue.reason === "unverified_camt_marker")) throw new CamtReviewRequired(id);
  if (baseline.id !== id || baseline.is_deleted || baseline.invalid.length ||
      (baseline.status !== "PROJECT" && baseline.status !== "VOID")) {
    throw new TransactionMaterialDriftError(id, ["client_write_baseline"]);
  }
  return baseline;
}

export class CamtReviewRequired extends Error {
  readonly category = "camt_marker_unverified";
  readonly mutation_occurred = false;
  readonly automatic_retry_forbidden = true;
  readonly next_action: string;
  constructor(readonly transaction_id: number, readonly camt_review_digest?: string) {
    super(`Transaction ${transaction_id} has an unverifiable CAMT marker. Nothing was registered.`);
    this.next_action = camt_review_digest
      ? "Check date, amount, direction, counterparty and duplicates against the original statement. After owner approval pass camt_review_digest with the same distributions, without any client changes."
      : "Check the statement and resolve this row manually in e-arveldaja. Do not change the client or trust the marker.";
  }
}

/** Both the API and confirm_transaction must prove that only their client
 * write is visible before using it or undoing it. */
export function matchesClientWrite(baseline: BankTransactionMaterialSnapshot, client: number, fresh: Transaction | undefined): boolean {
  return !!fresh && compareBankTransactionMaterial(baseline, fresh, {
    client: { from: baseline.clients_id, to: client },
  }).ok;
}

// Per-transaction confirm gate (same promise-chain pattern as the Wise execution
// lock): two in-process confirms of one transaction must not interleave their
// client auto-fix/reassign update with the other's register call.
const confirmLocks = new Map<string, Promise<void>>();
/** The equity guard's lock release and the payroll liability of the chart it read (unset without a guard: the standard 2610). */
interface GuardState { release?: () => void; payrollLiability?: PayrollLiabilityResolution }
// Confirm locks the current async call chain holds, so confirm() inside withConfirmLock() does not wait on itself.
const heldConfirmLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * RIK's 409 for a payment registered without a buyer or supplier ("Incoming/outgoing payment cannot
 * be confirmed, the buyer or supplier is missing."; live 2026-12-19, a Wise ACCRUAL_CHARGE row),
 * said plainly instead of as a raw conflict. Nothing was registered.
 */
function clientMissingRejection(error: unknown, id: number): HttpError | undefined {
  if (!(error instanceof HttpError) || error.status !== 409 || !error.upstream_detail
    || !/buyer or supplier is missing/i.test(unwrapUntrustedOcr(error.upstream_detail))) return undefined;
  return new HttpError(
    `Transaction ${id} has no client (buyer or supplier), and e-arveldaja confirms a payment only with one. Nothing was confirmed.`,
    error.status, error.method, error.path, {
      upstream_detail: error.upstream_detail,
      code: "transaction_client_missing",
      recovery_hint: "Set the counterparty's client on the transaction and confirm again (confirm_transaction with clients_id). "
        + "For a Wise fee, interest or charge row use the Wise client (named \"Wise\" or \"TransferWise\").",
      next_actions: [
        { tool: "list_clients", why: "Find the counterparty's client id (for a Wise fee, interest or charge row: the Wise client)." },
        { tool: "confirm_transaction", args: { id, clients_id: "<client id>" }, why: "Confirm with the same distributions and the client set." },
      ],
    },
  );
}

export class TransactionsApi extends BaseResource<Transaction> {
  constructor(client: HttpClient) {
    super(client, "/transactions");
    this.journals = new JournalsApi(client);
  }

  /** Read only, for a payment that a journal already books. */
  private readonly journals: JournalsApi;

  private accountDistributionGuard?: AccountDistributionGuard;

  /**
   * Equity guard for `accounts` rows (share capital, retained-earnings floor),
   * run before anything is written by confirm. Every caller is covered; only
   * `options.equityApproval` can pass an exception, so callers without it fail closed.
   */
  public setAccountDistributionGuard(guard: AccountDistributionGuard): void {
    this.accountDistributionGuard = guard;
  }

  private async guardAccountDistributions(
    id: number,
    transaction: EquityBankTransaction,
    body: TransactionDistribution[],
    options: TransactionConfirmOptions | undefined,
    equityLock: GuardState,
  ): Promise<void> {
    if (!this.accountDistributionGuard || !body.some(dist => dist.related_table === "accounts")) return;
    const { release, accounts } = await this.accountDistributionGuard({ transactionId: id, transaction, distributions: body, approval: options?.equityApproval });
    equityLock.release = release;
    equityLock.payrollLiability = resolvePayrollLiability(accounts);
  }

  public invalidateTransactionsAfterAmbiguousCleanup(): void {
    this.invalidateListCache();
  }

  // Narrow the create/update boundary from the inherited `Partial<Transaction>`
  // to operation-specific request types. `create` accepts the derived-`type`
  // payload (only `createBankTransaction` calls it, at the single write
  // boundary); `update` is metadata-scoped + `clients_id` (incl. null-clear).
  // Both delegate to the shared write layer unchanged.
  override async create(data: CreateBankTransactionPayload): Promise<ApiResponse> {
    return super.create(data);
  }

  override async update(id: number, data: UpdateBankTransactionRequest): Promise<ApiResponse> {
    return super.update(id, data);
  }

  /**
   * What earlier bank rows have paid on a partly paid purchase invoice, in EUR
   * cents, read fresh from every linked transaction. Null unless all of it is
   * proven. Sale invoices stay out, whatever the rows' direction: a hopeless-debt
   * write-off is not in the links, so the open amount could come out too high.
   */
  private async readPaidCents(
    id: number, invoice: LinkedInvoiceMaterialSnapshot, { row, journalApproval }: ProvenPayments, written?: { from: number | null; to: number },
  ): Promise<number | null> {
    const key = `${invoice.table}:${invoice.id}` as const;
    const unavailable = (what: string) =>
      new TransactionMaterialDriftError(id, ["material_read_unavailable"], key, written, undefined, unreadableBar(what));
    const duplicate = (paymentId: number) =>
      new TransactionMaterialDriftError(id, ["possible_duplicate_payment"], key, written, undefined, duplicatePaymentBar(paymentId));
    const range = duplicateScanRange(row.date);
    const expected: number[] = [];
    let paid = 0;
    for (const paymentId of invoice.transactions ?? []) {
      const payment = await this.client.get<Transaction>(`/transactions/${paymentId}`).catch(() => undefined);
      if (!payment) throw unavailable(`transaction ${paymentId}, an earlier payment of this invoice,`);
      const cents = provenPaymentCents(payment, paymentId, invoice);
      if (cents === null) return null;
      if (sameSourceReference(row, payment) || nearbyEqualPayment(row, payment)) throw duplicate(paymentId);
      if (payment.date >= range.start_date && payment.date <= range.end_date) expected.push(paymentId);
      paid += cents;
    }
    // The same payment may be booked elsewhere: straight to the payables account, or to another invoice.
    const otherRows = "the complete list of confirmed bank rows around this date";
    this.invalidateListCache();
    const nearby = await this.listAll({ status: "CONFIRMED", ...range }).catch(() => { throw unavailable(otherRows); });
    // A list without the payments just read is not the whole list.
    if (expected.some(paymentId => !nearby.some(other => other.id === paymentId))) throw unavailable(otherRows);
    for (const other of nearby) {
      if (other.id === undefined || other.id === id || invoice.transactions?.includes(other.id) || other.is_deleted || other.status !== "CONFIRMED" ||
          bankTransactionDirection(other) === "incoming") continue;
      // A bank fee can carry its payment's reference, so the amount must agree here.
      if (other.amount === row.amount && (sameSourceReference(row, other) || nearbyEqualPayment(row, other))) throw duplicate(other.id);
    }
    // Or by a journal that no bank row made. Journals of bank rows were covered by the rows above.
    // Read the list live: an entry made in the web interface a moment ago counts too.
    this.journals.invalidateListCache({ forPreview: true });
    const journals = await this.journals.listAllWithPostings(range).catch(() => { throw unavailable("the list of journals around this date"); });
    const dimensionId = row.accounts_dimensions_id;
    const accountIds = new Set(journals.flatMap(journal => journal.postings ?? []).filter(posting => posting.accounts_dimensions_id === dimensionId).map(posting => posting.accounts_id));
    const identity = transactionSourceReferenceIdentity(row);
    const booked = [...new Set([...accountIds].flatMap(accountId =>
      findDuplicatePostingsInJournals(journals, { accountId, dimensionId, amount: row.amount, direction: "C", date: row.date }, { amountTolerance: 0 }))
      .filter(suspect => suspect.operation_type !== "TRANSACTION" &&
        !differentSourceReference(identity, journalSourceReferenceIdentity(suspect.document_number, suspect.dimension_id)))
      .map(suspect => suspect.journal_id))].sort((a, b) => a - b);
    if (booked.length > 0) {
      if (!booked.every(journalId => journalApproval?.ids.includes(journalId))) {
        throw new TransactionMaterialDriftError(id, ["possible_duplicate_posting"], key, written, undefined, duplicatePostingBar(booked));
      }
      journalApproval?.onAccepted(booked);
    }
    return paid;
  }

  /** Shared identity/material check for inferred and plan-bound invoice links. */
  private async readLinkedInvoice(
    id: number, table: InvoiceTable, invoiceId: number, body: TransactionDistribution[], bank: BankTransactionMaterialSnapshot,
    expected?: LinkedInvoiceMaterialSnapshot,
    written?: { from: number | null; to: number },
    proven?: ProvenPayments,
  ): Promise<LinkedInvoiceMaterialSnapshot> {
    const key = `${table}:${invoiceId}` as const;
    const invoice = await this.client.get<PurchaseInvoice | SaleInvoice>(`/${table}/${invoiceId}`).catch(error => {
      if (!written) throw error;
      throw new TransactionMaterialDriftError(id, ["material_read_unavailable"], key, written);
    });
    if (!invoice) throw new TransactionMaterialDriftError(id, ["invoice_missing"], key, written);
    const snapshot = snapshotLinkedInvoice(table, invoice);
    const changed = expected ? changedLinkedInvoiceFields(expected, invoice) : snapshot.invalid.map(field => field.field);
    if (snapshot.id !== invoiceId && !changed.includes("id")) changed.push("id");
    if (changed.length) throw new TransactionMaterialDriftError(id, changed, key, written);
    if (storedTypeReversesInvoice(bank, table === "sale_invoices" ? "sale_invoice" : "purchase_invoice", snapshot)) {
      throw new TransactionMaterialDriftError(id, [INVOICE_DIRECTION_CONFLICT], key, written);
    }
    // RIK returns linked IDs but no outstanding amount. The face amount
    // cannot justify another allocation after a payment or settlement, unless
    // a direct confirm proves every earlier payment of a purchase invoice.
    const open = snapshot.status === "CONFIRMED" && !snapshot.paid_in_cash;
    const unpaid = isUnpaidPaymentStatus(invoice.payment_status) && !snapshot.transactions?.length && !snapshot.settlements?.length;
    const provable = proven !== undefined && table === "purchase_invoices" && open && bank.cl_currencies_id === "EUR" &&
      snapshot.payment_status === "PARTIALLY_PAID" && snapshot.cl_currencies_id === "EUR" && !!snapshot.transactions?.length &&
      !snapshot.transactions.includes(id) && snapshot.settlements?.length === 0 && !(invoice as SaleInvoice).credit_invoices?.length;
    let paidCents = unpaid ? 0 : provable ? proven.cents.get(key) ?? null : null;
    if (provable && paidCents === null) {
      paidCents = await this.readPaidCents(id, snapshot, proven, written);
      if (paidCents !== null) proven.cents.set(key, paidCents);
    }
    if (!open || paidCents === null || !allocationFits(snapshot, body, bank, paidCents)) {
      const bar = invoiceAllocationBar(snapshot, bank.type);
      throw new TransactionMaterialDriftError(id, ["open_balance_unproven"], key, written, undefined,
        bar && proven && table === "purchase_invoices" && (snapshot.gross_price ?? 0) > 0 ? partlyPaidBar(snapshot, paidCents, body) : bar);
    }
    return snapshot;
  }

  /** Retain client-less invoices in the final check even though they cannot pin a client. */
  private async resolveLinkedInvoiceClients(
    id: number, body: TransactionDistribution[], bank: BankTransactionMaterialSnapshot,
    snapshots: Map<`${InvoiceTable}:${number}`, LinkedInvoiceMaterialSnapshot>,
    written?: { from: number | null; to: number },
    fxDifferenceAccountsId?: number,
    proven?: ProvenPayments,
  ): Promise<LinkedInvoiceClient[]> {
    const resolved: LinkedInvoiceClient[] = [];
    for (const dist of body) {
      if (dist.related_table !== "purchase_invoices" && dist.related_table !== "sale_invoices") continue;
      if (!dist.related_id || !Number.isSafeInteger(dist.related_id) || dist.related_id < 1) throw new TransactionMaterialDriftError(id, ["invoice_link"], null, written);
      const key = `${dist.related_table}:${dist.related_id}` as const;
      if (snapshots.has(key)) continue;
      const invoice = await this.readLinkedInvoice(id, dist.related_table, dist.related_id, body, bank, undefined, written, proven);
      snapshots.set(key, invoice);
      const clientsId = invoice.clients_id;
      if (typeof clientsId !== "number") continue;
      resolved.push({ table: dist.related_table, id: dist.related_id, clientsId });
    }
    if (!bankAllocationFits(bank, snapshots.values(), body, fxDifferenceAccountsId)) {
      throw new TransactionMaterialDriftError(id, ["open_balance_unproven"], null, written);
    }
    return resolved;
  }

  /**
   * Confirm a transaction with distribution rows.
   * If the transaction has no clients_id (common for card payments), automatically
   * sets it from the linked invoice before confirming. Without this, the API
   * rejects confirmation with "buyer or supplier is missing".
   * Roll back clients_id only on a definitive rejection. An ambiguous
   * registration leaves the client in place for manual reconciliation.
   *
   * Pass `{ autoFixClientsId: false }` to disable the implicit linked-invoice
   * client fix. A missing required client then blocks registration. The plan-bound reconciliation executor uses this so the client
   * update is booked as its own reviewed, enumerated command instead of a hidden
   * side effect of confirmation.
   *
   * When the transaction ALREADY has a client and it differs from the linked
   * invoice's, this throws `LinkedInvoiceClientMismatchError` before registering
   * (see that class for why). Pass `{ reassignClientToInvoice: true }` — the
   * caller's explicit approval — to move the transaction to the invoice's client
   * first instead; the same rollback rule applies.
   */
  async confirm(
    id: number,
    distributions?: TransactionDistribution[],
    options?: TransactionConfirmOptions,
  ): Promise<ApiResponse> {
    // A negative row next to an invoice is only ever the reviewed exchange-difference
    // settlement (bank reconciliation opts in with fxDifferenceAccountsId): say so
    // up front instead of the generic open-balance refusal. Nothing is read or written.
    if (options?.fxDifferenceAccountsId === undefined && distributions?.some(row => row.amount < 0)
      && distributions.some(row => row.related_table === "purchase_invoices" || row.related_table === "sale_invoices")) {
      throw new TransactionMaterialDriftError(id, ["negative_distribution_row"]);
    }
    const invoiceKeys = [...new Set((distributions ?? []).flatMap(row =>
      row.related_table === "purchase_invoices" || row.related_table === "sale_invoices" ? [`${row.related_table}:${row.related_id}` as const] : []))].sort();
    // Two bank rows paying one invoice take turns, each through its registration, so the second sees the
    // first payment. Sorted after the row's own lock, so two confirms cannot wait on each other.
    const lockInvoices = <T>(run: () => Promise<T>): Promise<T> =>
      invoiceKeys.reduceRight<() => Promise<T>>((next, key) => () => this.withConfirmLock(key, next), run)();
    const confirmRow = () => this.withConfirmLock(id, () => lockInvoices(async () => {
      // The equity guard's lock, held through registration and cache invalidation (Astra rr1 A1).
      const equityLock: GuardState = {};
      try {
        return await this.confirmUnlocked(id, distributions, options, equityLock);
      } finally {
        equityLock.release?.();
      }
    }));
    // A direct confirm may pay the rest of a partly paid invoice, which looks for the same payment booked elsewhere.
    return !options?.expectedTransaction && invoiceKeys.some(key => key.startsWith("purchase_invoices:"))
      ? this.withConfirmLock("own_transfer", confirmRow) : confirmRow();
  }

  /**
   * Run `run` under this transaction's confirm lock (re-entrant: confirm() inside it does not
   * wait again). confirm_transaction's replace_client holds it from the client write through
   * registration and rollback (Astra full2 C1). `"own_transfer"` is the one lock of every confirm
   * that may book an own transfer, and of every direct confirm to a purchase invoice: always taken
   * before the row's own and the invoices', so two rows confirmed at once cannot both pass the
   * check for the other's journal, and nothing can deadlock.
   */
  async withConfirmLock<T>(id: number | "own_transfer" | `${InvoiceTable}:${number | null | undefined}`, run: () => Promise<T>): Promise<T> {
    const lockKey = this.cacheKey(`${this.basePath}:${id}`);
    const held = heldConfirmLocks.getStore();
    if (held?.has(lockKey)) return run();
    const previous = confirmLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    confirmLocks.set(lockKey, tail);
    await previous;
    try {
      return await heldConfirmLocks.run(new Set([...(held ?? []), lockKey]), run);
    } finally {
      release();
      if (confirmLocks.get(lockKey) === tail) confirmLocks.delete(lockKey);
    }
  }

  private async confirmUnlocked(
    id: number,
    distributions: TransactionDistribution[] | undefined,
    options: TransactionConfirmOptions | undefined,
    equityLock: GuardState,
  ): Promise<ApiResponse> {
    const body = distributions ?? [];
    const autoFixClientsId = options?.autoFixClientsId !== false;
    const hasInvoiceDistribution = body.some(dist =>
      dist.related_table === "purchase_invoices" || dist.related_table === "sale_invoices");

    // Value to restore if the register call fails after we touched clients_id
    // (`undefined` = we did not touch it, so there is nothing to roll back).
    let baseline = options?.expectedTransaction;
    let clientWrite: { from: number | null; to: number } | undefined;
    const explicitWrite = options?.clientWriteBaseline && options.expectedClientsId !== undefined &&
      options.clientWriteBaseline.clients_id !== options.expectedClientsId
      ? { from: options.clientWriteBaseline.clients_id, to: options.expectedClientsId } : undefined;
    if (options?.expectedTransaction) {
      await this.guardAccountDistributions(id, {
        ...options.expectedTransaction, target_client_id: options.approvedClientTransition?.to,
      }, body, options, equityLock);
      clientWrite = await this.prepareReviewedConfirm(id, body, options);
    } else if (options?.expectedLinkedInvoices || options?.approvedClientTransition) {
      throw new TransactionMaterialDriftError(id, ["expectedTransaction"]);
    }
    // The client guard below gates registration on tx.clients_id: read it live,
    // not from the 120s per-id cache (RIK copies the live client into the journal).
    // It also gates registering at all: a confirm queued behind one that just
    // registered this row must see the live CONFIRMED status, not a cached PROJECT.
    // Only CONFIRMED is refused: the invalidate -> confirm repair cycle registers
    // the row again from its post-invalidate status (VOID or PROJECT).
    cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
    // The reviewed branch's final GET must be the last await before register;
    // its status/material checks already ran inside prepareReviewedConfirm.
    const tx = options?.expectedTransaction ? undefined : await this.get(id).catch(error => {
      if (!explicitWrite) throw error;
      throw new TransactionMaterialDriftError(id, ["material_read_unavailable"], null, explicitWrite);
    });
    if (!tx && !options?.expectedTransaction) throw new TransactionMaterialDriftError(id, ["transaction_missing"], null, explicitWrite);
    if (options?.clientWriteBaseline && options.expectedClientsId !== undefined) {
      if (tx?.clients_id !== options.expectedClientsId) {
        throw new TransactionClientChangedError(id, options.expectedClientsId, tx?.clients_id ?? null);
      }
      if (!matchesClientWrite(options.clientWriteBaseline, options.expectedClientsId, tx)) {
        throw new TransactionMaterialDriftError(id, ["client_write_readback"], null,
          options.clientWriteBaseline.clients_id === options.expectedClientsId ? undefined
            : { from: options.clientWriteBaseline.clients_id, to: options.expectedClientsId });
      }
    }
    if (tx?.status === "CONFIRMED") {
      throw new Error(
        `Transaction ${id} is ${tx.status}, not PROJECT; refusing to register it again. ` +
        "Freshly read the transaction (and its journal) before retrying.",
      );
    }
    const provenCents: ProvenPayments["cents"] = new Map();
    if (tx) {
      if (storedTypeContradictsMarker(tx)) throw new TransactionMaterialDriftError(id, [DIRECTION_TYPE_CONFLICT], null, explicitWrite);
      const snapshots = new Map<`${InvoiceTable}:${number}`, LinkedInvoiceMaterialSnapshot>();
      // Earlier payments are read once, before any client write. The invoice reads below repeat after them and
      // must show the same links and status. Another process can still pay between the last read and register.
      const proven: ProvenPayments = { row: tx, cents: provenCents, journalApproval: options?.duplicateJournalApproval };
      const request = options?.requestedInvoiceClient;
      if (request && (!hasInvoiceDistribution || !compareBankTransactionMaterial(request.baseline, tx).ok)) {
        throw new TransactionMaterialDriftError(id, ["before_client_write"]);
      }
      // Only a manually approved, unchanged row may proceed without a valid
      // marker. Keep it invalid for all automatic and client-write paths.
      const current = snapshotBankTransaction(tx);
      if (options?.camtScanSnapshot && canonicalPlanJson(current) !== canonicalPlanJson(options.camtScanSnapshot)) {
        throw new TransactionMaterialDriftError(id, ["camt_duplicate_scan"]);
      }
      const manualCamt = current.invalid.some(issue => issue.reason === "unverified_camt_marker");
      if (manualCamt) {
        if (current.id !== id || current.is_deleted || current.status !== "PROJECT" || current.direction_proof.poisoned ||
            current.invalid.length !== 1 || !body.length || options?.expectedClientsId !== undefined ||
            options?.reassignClientToInvoice) throw new CamtReviewRequired(id);
        baseline = current;
      } else if (options?.camtReviewDigest) {
        throw new TransactionMaterialDriftError(id, ["direction_proof"]);
      } else if (hasInvoiceDistribution || options?.expectedClientsId !== undefined ||
          (this.accountDistributionGuard && body.some(row => row.related_table === "accounts"))) {
        baseline = clientWriteBaseline(id, tx);
      }
      // Resolve the intended client before asking for an equity exception.
      // The guard must see both identities before even the first client PATCH.
      const invoices = hasInvoiceDistribution ? await this.resolveLinkedInvoiceClients(id, body, current, snapshots, explicitWrite, options?.fxDifferenceAccountsId, proven) : [];
      const invoiceClientsIds = [...new Set(invoices.map(r => r.clientsId))];
      if (invoiceClientsIds.length > 1) {
        throw new LinkedInvoiceClientsAmbiguousError({
          transactionId: id, transactionClientsId: tx.clients_id, invoiceClientsIds,
        });
      }
      const invoice = invoices[0];
      if (request && (!invoice || invoices.length !== snapshots.size)) throw new TransactionMaterialDriftError(id, ["clients_id"]);
      if (request && invoice && invoice.clientsId !== request.id) {
        throw new LinkedInvoiceClientMismatchError({
          transactionId: id, transactionClientsId: request.id,
          invoiceTable: invoice.table, invoiceId: invoice.id, invoiceClientsId: invoice.clientsId,
        });
      }
      if (manualCamt) {
        if (invoices.length !== snapshots.size || (invoice && invoice.clientsId !== tx.clients_id)) throw new CamtReviewRequired(id);
        const digest = createHash("sha256").update(canonicalPlanJson([
          this.connectionFingerprint, current, body, [...snapshots.values()], options?.camtBankMap ?? null,
          ...(options?.camtReviewedJournalIds?.length ? [options.camtReviewedJournalIds] : []),
        ])).digest("hex");
        if (digest !== options?.camtReviewDigest) throw new CamtReviewRequired(id, digest);
      }
      if (invoice && !tx.clients_id && !autoFixClientsId) {
        throw new TransactionMaterialDriftError(id, ["clients_id"], null, explicitWrite);
      }
      if (invoice && tx.clients_id && invoice.clientsId !== tx.clients_id &&
          (options?.reassignClientToInvoice !== true || options.expectedClientsId !== undefined)) {
        throw new LinkedInvoiceClientMismatchError({
          transactionId: id, transactionClientsId: tx.clients_id,
          invoiceTable: invoice.table, invoiceId: invoice.id, invoiceClientsId: invoice.clientsId,
        });
      }
      await this.guardAccountDistributions(id, {
        ...tx, ...(manualCamt ? { description: null, unverified_description: tx.description ?? null } : {}), target_client_id: invoice?.clientsId,
      }, body, options, equityLock);
      if (baseline && invoice && invoice.clientsId !== tx.clients_id) {
        // The invoice and equity reads can overlap an edit by another writer.
        for (const approved of snapshots.values()) {
          await this.readLinkedInvoice(id, approved.table, approved.id, body, current, approved, undefined, proven);
        }
        cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
        const before = await this.get(id);
        if (!before || !compareBankTransactionMaterial(baseline, before).ok) {
          throw new TransactionMaterialDriftError(id, ["before_client_write"]);
        }
        await this.update(id, { clients_id: invoice.clientsId });
        clientWrite = { from: baseline.clients_id, to: invoice.clientsId };
      }
      // Same ordering as a reviewed confirmation: recheck every linked invoice,
      // then the complete bank row as the last awaited read before registration.
      if (baseline) {
        const written = clientWrite ?? explicitWrite;
        try {
          for (const approved of snapshots.values()) {
            await this.readLinkedInvoice(id, approved.table, approved.id, body, current, approved, written, proven);
          }
          cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
          const live = await this.get(id);
          if (options?.expectedClientsId !== undefined && live?.clients_id !== options.expectedClientsId) {
            throw new TransactionClientChangedError(id, options.expectedClientsId, live?.clients_id ?? null);
          }
          const comparison = live && (manualCamt
            ? { ok: canonicalPlanJson(baseline) === canonicalPlanJson(snapshotBankTransaction(live)), changedFields: ["camt_review"] }
            : compareBankTransactionMaterial(baseline, live, { client: clientWrite }));
          if (!comparison?.ok) throw new TransactionMaterialDriftError(id, comparison?.changedFields ?? ["transaction_missing"], null, written, live);
        } catch (error) {
          if (!written || error instanceof TransactionMaterialDriftError || error instanceof TransactionClientChangedError) throw error;
          throw new TransactionMaterialDriftError(id, ["material_read_unavailable"], null, written);
        }
      }
    }
    // At register both explicit and inferred client writes have passed the same
    // final guard. The API owns rollback from this point for both paths.
    if (explicitWrite) {
      clientWrite = explicitWrite;
      baseline = options?.clientWriteBaseline;
    }
    const registration = await this.writer.registerTransaction(id, body);
    if (registration.status === "success") {
      return provenCents.size === 0 ? registration.response : { ...registration.response, warnings: [openAmountFromLinksWarning()] };
    }
    const { error } = registration;
    if (registration.status === "indeterminate") {
      // A status read cannot attribute another writer's CONFIRMED journal
      // to this request or rule out an in-flight commit after PROJECT.
      // Use it for guidance only. Never roll back the client or report success.
      let observation = "Readback did not establish the registration status.";
      let observed: Transaction | undefined;
      try {
        // A reader can refill this key while the write result unwinds.
        this.invalidateItemCache(id);
        const fresh = await this.get(id);
        observed = fresh;
        if (fresh?.id === id && !fresh.is_deleted &&
            (fresh.status === "PROJECT" || fresh.status === "CONFIRMED" || fresh.status === "VOID")) {
          observation = `Readback showed ${fresh.status}.`;
        }
      } catch {
        // The lost registration stays the cause: a failed readback says nothing about it.
        observation = "Readback failed, so the registration status is unknown.";
      } finally {
        this.invalidateConfirmCaches();
      }
      throw afterRegistration(new MutationIndeterminateError({
        operation: "confirm",
        entity: "transaction",
        entityId: id,
        businessKey: "transaction:" + id,
        affectedCaches: [...this.writer.transactionCaches],
        cause: error,
        nextAction: `${observation} Do not retry automatically. Freshly read transaction ${id} and verify its client, journal and distributions against the approved booking before any correction or retry.`,
      }), id, clientWrite, "unknown", "not_attempted", observed);
    }

    const refusal = body.some(row => row.related_table === "accounts")
      ? accountBindingRefusal(error, tx ?? options?.expectedTransaction, equityLock.payrollLiability, body) : undefined;
    const rejection = refusal && error instanceof HttpError ? new AccountNotBankBindableError(error, refusal)
      : clientMissingRejection(error, id) ?? error;
    if (clientWrite && baseline) {
      cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
      const fresh = await this.get(id).catch(() => undefined);
      if (!matchesClientWrite(baseline, clientWrite.to, fresh)) {
        const comparison = fresh && compareBankTransactionMaterial(baseline, fresh, { client: clientWrite });
        throw afterRegistration(new Error(`Transaction ${id} registration was rejected. Its material changed or could not be verified. Client rollback skipped, manual review required.`),
          id, clientWrite, "rejected", "skipped", fresh, comparison && !comparison.ok ? comparison.changedFields : ["material_read_unavailable"]);
      }
      try {
        await this.update(id, { clients_id: clientWrite.from });
      } catch (rollbackErr) {
        if (rollbackErr instanceof TransactionMaterialDriftError) throw rollbackErr;
        const ambiguity = uncertainClientRollback(id, rollbackErr);
        if (ambiguity) {
          this.invalidateTransactionsAfterAmbiguousCleanup();
          throw afterRegistration(ambiguity, id, clientWrite, "rejected", "unknown", fresh);
        }
        const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        process.stderr.write(
          `WARNING: Failed to roll back clients_id on transaction ${id}: ${rollbackMsg}\n`
        );
        throw afterRegistration(new Error(
          `Transaction ${id} confirmation failed: ${error instanceof Error ? error.message : String(error)}. ` +
          `Rollback of clients_id also failed: ${rollbackMsg}. ` +
          `Transaction may have incorrect clients_id — manual review required.`
        ), id, clientWrite, "rejected", "failed", fresh);
      }
      if (rejection instanceof Error) afterRegistration(rejection, id, clientWrite, "rejected", "restored", fresh);
    } else if (rejection instanceof Error) {
      afterRegistration(rejection, id, undefined, "rejected", "not_attempted");
    }
    throw rejection;
  }

  /** Final locked guard for an already reviewed event. No inferred client target. */
  private async prepareReviewedConfirm(
    id: number, body: TransactionDistribution[], options: TransactionConfirmOptions,
  ): Promise<{ from: number | null; to: number } | undefined> {
    const expected = options.expectedTransaction!;
    let written: { from: number | null; to: number } | undefined;
    const drift = (fields: readonly string[], key: `${InvoiceTable}:${number}` | null = null): never => {
      throw new TransactionMaterialDriftError(id, fields, key, written);
    };
    const readTx = async (): Promise<Transaction> => {
      cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
      const fresh = await this.get(id);
      if (!fresh) return drift(["transaction_missing"]);
      const comparison = compareBankTransactionMaterial(expected, fresh, written ? { client: written } : {});
      if (!comparison.ok) throw new TransactionMaterialDriftError(id, comparison.changedFields, null, written, fresh);
      if (fresh.status !== "PROJECT" || fresh.is_deleted) return drift(["status"]);
      if (storedTypeContradictsMarker(fresh)) return drift([DIRECTION_TYPE_CONFLICT]);
      return fresh;
    };
    const links = new Map<`${InvoiceTable}:${number}`, { table: InvoiceTable; id: number }>();
    for (const row of body) {
      if (row.related_table !== "sale_invoices" && row.related_table !== "purchase_invoices") continue;
      if (!row.related_id || !Number.isSafeInteger(row.related_id) || row.related_id < 1) return drift(["invoice_link"]);
      links.set(`${row.related_table}:${row.related_id}`, { table: row.related_table, id: row.related_id });
    }
    const approvedInvoices = options.expectedLinkedInvoices;
    if (!approvedInvoices || Object.keys(approvedInvoices).length !== links.size) return drift(["expectedLinkedInvoices"]);
    const readInvoices = async (): Promise<number[]> => {
      const clients = new Set<number>();
      const invoices: LinkedInvoiceMaterialSnapshot[] = [];
      for (const [key, link] of links) {
        const approved = approvedInvoices[key];
        if (!approved || approved.table !== link.table || approved.id !== link.id) return drift(["expectedLinkedInvoices"], key);
        const fresh = await this.readLinkedInvoice(id, link.table, link.id, body, expected, approved, written);
        invoices.push(fresh);
        if (typeof fresh.clients_id !== "number") return drift(["clients_id"], key);
        clients.add(fresh.clients_id);
      }
      if (!bankAllocationFits(expected, invoices, body, options.fxDifferenceAccountsId)) return drift(["open_balance_unproven"]);
      if (clients.size > 1) return drift(["invoice_clients_ambiguous"]);
      return [...clients];
    };
    try {
      const initial = await readTx();
      const [invoiceClient] = await readInvoices();
      if (invoiceClient !== undefined && (initial.clients_id ?? null) !== invoiceClient) {
        const approved = options.approvedClientTransition;
        if (!approved || approved.from !== (initial.clients_id ?? null) || approved.to !== invoiceClient
          || (approved.from === null ? options.autoFixClientsId === false : options.reassignClientToInvoice !== true)) {
          return drift(["approvedClientTransition"]);
        }
        await readTx(); // Invoice reads may have awaited an external correction.
        await this.update(id, { clients_id: approved.to });
        written = { from: approved.from, to: approved.to };
        await readTx(); // The entire row, not just the client written above.
      }
      await readInvoices();
      await readTx(); // Last awaited read immediately before register in caller.
      return written;
    } catch (error) {
      if (error instanceof TransactionMaterialDriftError || error instanceof MutationIndeterminateError) throw error;
      // A known own write must remain visible even when a later read fails.
      if (written) return drift(["material_read_unavailable"]);
      throw error;
    }
  }

  private invalidateConfirmCaches(): void {
    for (const pattern of this.writer.transactionCaches) this.invalidateCache(pattern);
  }

  async invalidate(id: number): Promise<ApiResponse> {
    // Invalidating a confirmed transaction reverses its journal and reopens the
    // linked invoices' payment status — same cross-namespace flush as confirm().
    return this.writer.write({
      action: "invalidate", id,
      nextAction: "Freshly read transaction " + id +
        " before any retry; invalidation may or may not have committed.",
    });
  }

}
