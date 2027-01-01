import { stopBeforeNextItem } from "../invocation-stop.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "./crud-tools.js";
import { mutate } from "../annotations.js";
import { logAudit } from "../audit-log.js";
import { proportionalAmount, quotedEuroAmount, roundMoney, roundTo } from "../money.js";
import { foreignBaseAgrees, purchaseDraftTotalsAgree } from "../purchase-invoice-policy.js";
import { invoiceDeletionClear } from "../purchase-invoice-status.js";
import { numericPurchaseDraft, verifiedPurchaseNets } from "../purchase-invoice-readback-numbers.js";
import {
  DEFAULT_FX_GAIN_ACCOUNT,
  DEFAULT_FX_LOSS_ACCOUNT,
} from "../accounting-defaults.js";
import { resolveFxAccount } from "../account-resolution.js";
import { validateAccounts } from "../account-validation.js";
import type { PurchaseInvoice, PurchaseInvoiceItem, Transaction, TransactionItem } from "../types/api.js";
import { applyPurchaseItemStructuralDefaults } from "./purchase-vat-defaults.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import { BookingGuard } from "../booking-guard.js";
import { postingSignature } from "../limited-vat.js";
import { isStrictDate } from "../strict-date.js";
import { signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { loadProvenBankDirection } from "../bank-transaction-journal-direction.js";
import { toolError } from "../tool-error.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { ExecutionPlanInput, PlanData, PlanRecord } from "../plan-store.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";

export const CURRENCY_ROUNDING_PLAN_DOMAIN = "currency_rounding";

const SMALL_ROUNDING_THRESHOLD = 0.10; // below 10 cents → FX journal by default; in-place rate fix only on owner opt-in
const FX_DIFFERENCE_LIMIT = 1.00;      // up to 1 EUR → FX journal posting

export interface ReconcileCandidate {
  invoice_id: number;
  invoice_number: string;
  supplier_name: string;
  payment_status: string;
  cl_currencies_id: string;
  net_price?: number;
  vat_price?: number;
  gross_price?: number;
  base_gross_price?: number;
  invoice_date?: string;
  /** Latest linked-payment date; the FX journal is posted here (settlement period). */
  settlement_date?: string;
  paid_eur: number | null;
  diff_eur: number | null;
  category: "small_rounding" | "fx_difference" | "review";
  proposed_action: string;
  proposed_currency_rate?: number;
  proposed_base_gross_price?: number;
  proposed_base_net_price?: number;
  proposed_base_vat_price?: number;
  linked_transaction_ids: number[];
  contributing_transaction_ids: number[];
  liability_account_id: number | null;
  liability_account_dimension_id: number | null;
  provenance_error?: SettlementProvenanceError;
  // True only when the existing registered FX journal matches this adjustment.
  // The paid-vs-booked diff persists after the
  // FX journal is posted (the journal touches the liability/P&L accounts, not
  // the invoice's linked payments), so without this guard a second execute run
  // would create a duplicate FX journal for the same residual.
  already_reconciled?: boolean;
  /** Existing draft or conflicting journal retained for review and duplicate protection. */
  existing_fx_journal_id?: number;
  /**
   * Foreign residual below 0.10 EUR: both treatments, for the owner to choose.
   * The FX journal is the default; the in-place rate fix runs only for IDs in
   * adjust_invoice_rate_invoice_ids.
   */
  small_residual_options?: {
    fx_journal: string;
    adjust_invoice_rate: string;
  };
}

export interface ReconcileCurrencyRoundingPayload {
  mode: "DRY_RUN" | "EXECUTED";
  summary: {
    total_partially_paid_scanned: number;
    candidates_with_diff: number;
    small_rounding: number;
    fx_difference: number;
    fx_already_reconciled: number;
    review: number;
    applied_success?: number;
    applied_errors?: number;
  };
  candidates: ReconcileCandidate[];
  applied?: Array<{ invoice_id: number; category: string; action: string; result: "success" | "error"; error?: string }>;
  /** Dry run only: pass it with execute=true to apply exactly this reviewed candidate set. */
  plan_handle?: string;
  note: string;
}

export interface CurrencyRoundingBatchStopped {
  error_code: "plan_drift";
  error: string;
  stopped_invoice_id: number;
  applied: NonNullable<ReconcileCurrencyRoundingPayload["applied"]>;
}

export type SettlementProvenanceErrorCode =
  | "invoice_not_eligible"
  | "settlement_date_invalid"
  | "booked_base_missing_or_invalid"
  | "invoice_liability_account_missing_or_invalid"
  | "invoice_liability_dimension_invalid"
  | "liability_account_assertion_conflict"
  | "linked_transactions_missing"
  | "linked_transaction_id_invalid"
  | "linked_transaction_load_failed"
  | "linked_transaction_identity_conflict"
  | "linked_transaction_not_confirmed"
  | "linked_transaction_direction_conflict"
  | "invoice_distribution_missing"
  | "allocation_amount_invalid"
  | "allocation_currency_missing"
  | "allocation_currency_conflict"
  | "allocation_rate_invalid"
  | "allocation_base_invalid"
  | "allocation_eur_evidence_missing"
  | "allocation_base_conflict"
  | "nominal_settlement_unproven"
  | "no_active_settlement_allocation";

export interface SettlementProvenanceError {
  code: SettlementProvenanceErrorCode;
  message: string;
  transaction_id?: number;
}

export const SETTLEMENT_PROVENANCE_MESSAGES: Record<SettlementProvenanceErrorCode, string> = {
  invoice_not_eligible: "The invoice detail must match the requested ID and still be confirmed, not deleted and partially paid.",
  settlement_date_invalid: "Every contributing payment must have a valid date to establish the settlement period.",
  booked_base_missing_or_invalid: "The invoice has no finite positive booked EUR gross amount.",
  invoice_liability_account_missing_or_invalid: "The invoice liability account is missing or invalid.",
  invoice_liability_dimension_invalid: "The invoice liability dimension is invalid.",
  liability_account_assertion_conflict: "The deprecated liability account assertion conflicts with the invoice liability account.",
  linked_transactions_missing: "The partially paid invoice has no linked transactions.",
  linked_transaction_id_invalid: "A linked transaction ID is invalid.",
  linked_transaction_load_failed: "A linked transaction could not be loaded.",
  linked_transaction_identity_conflict: "A loaded transaction identity conflicts with the requested linked transaction ID.",
  linked_transaction_not_confirmed: "An active linked transaction is not confirmed.",
  linked_transaction_direction_conflict: "An active linked transaction is not an outgoing supplier payment.",
  invoice_distribution_missing: "An active linked transaction has no canonical allocation to this purchase invoice.",
  allocation_amount_invalid: "An invoice allocation amount is missing, non-finite, non-positive, or exceeds its transaction.",
  allocation_currency_missing: "An invoice allocation has no explicit source currency.",
  allocation_currency_conflict: "Invoice allocation and transaction currencies conflict.",
  allocation_rate_invalid: "An invoice allocation exchange rate is non-finite or non-positive.",
  allocation_base_invalid: "An allocation or transaction base amount is non-finite or non-positive.",
  allocation_eur_evidence_missing: "An invoice allocation has no authoritative EUR amount evidence.",
  allocation_base_conflict: "Available EUR allocation evidence conflicts by more than one cent or exceeds its transaction base.",
  nominal_settlement_unproven: "The allocations do not prove full settlement in the invoice currency. Check partial payments and overpayments. For EUR-only payments, re-preview with verified_settlement_invoice_ids only after the owner verifies full settlement.",
  no_active_settlement_allocation: "No active linked transaction provides a valid allocation to this purchase invoice.",
};

export type InvoiceSettlementProvenance =
  | {
      ok: true;
      liabilityAccountId: number;
      liabilityDimensionId?: number;
      paidEur: number;
      allocations: SettlementAllocation[];
      settlementDate: string;
      contributingTransactionIds: number[];
    }
  | {
      ok: false;
      error: SettlementProvenanceError;
      contributingTransactionIds: number[];
    };

const PROVENANCE_ERROR_PRECEDENCE: SettlementProvenanceErrorCode[] = [
  "invoice_not_eligible",
  "booked_base_missing_or_invalid",
  "invoice_liability_account_missing_or_invalid",
  "invoice_liability_dimension_invalid",
  "liability_account_assertion_conflict",
  "linked_transactions_missing",
  "linked_transaction_id_invalid",
  "linked_transaction_load_failed",
  "linked_transaction_identity_conflict",
  "linked_transaction_not_confirmed",
  "linked_transaction_direction_conflict",
  "invoice_distribution_missing",
  "allocation_amount_invalid",
  "allocation_currency_missing",
  "allocation_currency_conflict",
  "allocation_rate_invalid",
  "allocation_base_invalid",
  "allocation_eur_evidence_missing",
  "allocation_base_conflict",
  "nominal_settlement_unproven",
  "settlement_date_invalid",
  "no_active_settlement_allocation",
];

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeCurrency(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toUpperCase();
  return normalized.length > 0 ? normalized : undefined;
}

function provenanceError(code: SettlementProvenanceErrorCode, transactionId?: number): SettlementProvenanceError {
  return {
    code,
    message: SETTLEMENT_PROVENANCE_MESSAGES[code],
    ...(transactionId === undefined ? {} : { transaction_id: transactionId }),
  };
}

function selectProvenanceError(errors: SettlementProvenanceError[]): SettlementProvenanceError | undefined {
  return [...errors].sort((a, b) => {
    const classOrder = PROVENANCE_ERROR_PRECEDENCE.indexOf(a.code) - PROVENANCE_ERROR_PRECEDENCE.indexOf(b.code);
    if (classOrder !== 0) return classOrder;
    if (a.transaction_id === undefined) return b.transaction_id === undefined ? 0 : -1;
    if (b.transaction_id === undefined) return 1;
    return a.transaction_id - b.transaction_id;
  })[0];
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function conflictsByMoreThanCent(values: number[]): boolean {
  if (values.length < 2) return false;
  const authoritativeCents = Math.round(values[0]! * 100);
  return values.slice(1).some(value => Math.abs(Math.round(value * 100) - authoritativeCents) > 1);
}

// Convert once per invoice. A cent left over between invoices needs explicit
// allocations. It cannot safely be awarded to whichever invoice runs first.
function allocatedEuros(tx: Transaction, items: TransactionItem[], currency: string, invoiceId: number | undefined) {
  const groups = new Map<number | undefined, TransactionItem[]>();
  const explicit = items.every(item => item.base_amount != null);
  if (!explicit && items.some(item => item.base_amount != null)) return undefined;
  for (const item of items) {
    const key = item.relation_table === "purchase_invoices" ? item.relation_id ?? undefined : undefined;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const commonRate = tx.currency_rate ?? items[0]?.currency_rate;
  const rate = tx.currency_rate ?? (items.every(item => item.currency_rate === commonRate) ? commonRate : undefined);
  const quoted = rate == null ? undefined : quotedEuroAmount(tx.amount, rate);
  const bank = currency === "EUR" ? tx.amount : tx.base_amount ?? quoted;
  if (rate != null && (quoted == null || (bank != null && conflictsByMoreThanCent([bank, quoted])))) return undefined;
  if (currency === "EUR" && tx.base_amount != null && roundMoney(tx.base_amount) !== roundMoney(tx.amount)) return undefined;
  if (bank == null && !explicit) return undefined;
  let allocated = 0;
  let selected: number | undefined;
  for (const [id, group] of groups) {
    const nominal = roundMoney(group.reduce((sum, item) => sum + item.amount!, 0));
    const euros = explicit ? roundMoney(group.reduce((sum, item) => sum + item.base_amount!, 0))
      : currency === "EUR" ? nominal
      : tx.base_amount != null ? proportionalAmount(nominal, tx.base_amount, tx.amount)
      : quotedEuroAmount(nominal, rate!);
    if (euros == null) return undefined;
    if (id === invoiceId) selected = euros;
    allocated += euros;
  }
  const total = roundMoney(items.reduce((sum, item) => sum + item.amount!, 0));
  if (bank != null && (roundMoney(allocated) > roundMoney(bank) ||
      (total === roundMoney(tx.amount) && roundMoney(allocated) !== roundMoney(bank)))) return undefined;
  return selected;
}

function isValidSettlementDate(value: unknown): value is string {
  return typeof value === "string" && isStrictDate(value);
}

function eligibleDetail(invoice: PurchaseInvoice, id: number): boolean {
  return isPositiveInteger(id) && invoice?.id === id && invoice.status === "CONFIRMED" &&
    invoiceDeletionClear(invoice) && invoice.payment_status === "PARTIALLY_PAID";
}

interface SettlementAllocation {
  transactionId: number;
  currency: string;
  nominal: number;
  paidEur: number;
  settlementDate: string;
}

export async function resolveInvoiceSettlementProvenance(
  invoice: PurchaseInvoice,
  loadTransaction: (id: number) => Promise<Transaction>,
  liabilityAccountAssertion?: number,
  proveDirection: (tx: Transaction) => Promise<"incoming" | "outgoing" | undefined> =
    async tx => signedBankTransactionDirection(tx),
): Promise<InvoiceSettlementProvenance> {
  const errors: SettlementProvenanceError[] = [];
  const liabilityAccountId = invoice.liability_accounts_id;
  const dimension = invoice.liability_accounts_dimensions_id;

  if (!isPositiveInteger(liabilityAccountId)) {
    errors.push(provenanceError("invoice_liability_account_missing_or_invalid"));
  }
  if (dimension !== undefined && dimension !== null && !isPositiveInteger(dimension)) {
    errors.push(provenanceError("invoice_liability_dimension_invalid"));
  }
  if (liabilityAccountAssertion !== undefined &&
      isPositiveInteger(liabilityAccountId) &&
      liabilityAccountAssertion !== liabilityAccountId) {
    errors.push(provenanceError("liability_account_assertion_conflict"));
  }

  const rawLinks = invoice.transactions;
  if (!Array.isArray(rawLinks) || rawLinks.length === 0) {
    errors.push(provenanceError("linked_transactions_missing"));
  }
  const linkedTransactions = Array.isArray(rawLinks) ? rawLinks : [];
  const validIds: number[] = [];
  for (const rawId of linkedTransactions) {
    if (!isPositiveInteger(rawId)) {
      errors.push(provenanceError("linked_transaction_id_invalid"));
    } else if (!validIds.includes(rawId)) {
      validIds.push(rawId);
    }
  }

  const loaded = await Promise.all(validIds.map(async (requestedId) => {
    try {
      return { requestedId, transaction: await loadTransaction(requestedId) };
    } catch {
      return { requestedId, transaction: undefined };
    }
  }));

  const contributions: SettlementAllocation[] = [];
  for (const { requestedId, transaction: tx } of loaded) {
    if (tx === undefined || tx === null || typeof tx !== "object" || Array.isArray(tx)) {
      errors.push(provenanceError("linked_transaction_load_failed", requestedId));
      continue;
    }
    if (tx.id !== undefined && tx.id !== requestedId) {
      errors.push(provenanceError("linked_transaction_identity_conflict", requestedId));
      continue;
    }
    if (tx.is_deleted === true || tx.status === "VOID") continue;
    if (tx.status !== "CONFIRMED") errors.push(provenanceError("linked_transaction_not_confirmed", requestedId));
    // Outgoing proof comes from the signed importer marker or, for a CONFIRMED
    // row, its registration journal crediting the bank (`proveDirection`): a
    // stored "C" may be wrong on old rows, so incoming, unproven and a
    // marker/journal conflict all fail closed.
    let provenOutgoing = false;
    try {
      provenOutgoing = await proveDirection(tx) === "outgoing";
    } catch {
      provenOutgoing = false;
    }
    if (!provenOutgoing) errors.push(provenanceError("linked_transaction_direction_conflict", requestedId));

    const rawItems: unknown[] = Array.isArray(tx.items) ? tx.items : [];
    const hasMalformedItems = !Array.isArray(tx.items) || rawItems.some(item =>
      item === null || typeof item !== "object" || Array.isArray(item)
    );
    const items = rawItems.filter((item): item is TransactionItem =>
      item !== null && typeof item === "object" && !Array.isArray(item)
    );
    const matchingItems = items.filter(item =>
      item.relation_table === "purchase_invoices" && item.relation_id === invoice.id
    );
    if (hasMalformedItems || matchingItems.length === 0) {
      errors.push(provenanceError("invoice_distribution_missing", requestedId));
    }

    let transactionValid = tx.status === "CONFIRMED" && provenOutgoing &&
      !hasMalformedItems && matchingItems.length > 0;
    if (!isFinitePositive(tx.amount)) {
      errors.push(provenanceError("allocation_amount_invalid", requestedId));
      transactionValid = false;
    }
    const txCurrency = normalizeCurrency(tx.cl_currencies_id);
    if (txCurrency === undefined) {
      errors.push(provenanceError("allocation_currency_missing", requestedId));
      transactionValid = false;
    }
    if (isPresent(tx.currency_rate) && !isFinitePositive(tx.currency_rate)) {
      errors.push(provenanceError("allocation_rate_invalid", requestedId));
      transactionValid = false;
    }
    if (isPresent(tx.base_amount) && !isFinitePositive(tx.base_amount)) {
      errors.push(provenanceError("allocation_base_invalid", requestedId));
      transactionValid = false;
    }

    let nominalSum = 0;
    let allocatedNominal = 0;
    for (const item of items) {
      let itemValid = true;
      if (!isFinitePositive(item.amount)) {
        errors.push(provenanceError("allocation_amount_invalid", requestedId));
        itemValid = false;
      } else {
        allocatedNominal += item.amount;
        if (item.relation_table === "purchase_invoices" && item.relation_id === invoice.id) nominalSum += item.amount;
      }
      const itemCurrency = normalizeCurrency(item.cl_currencies_id);
      if (itemCurrency !== undefined && txCurrency !== undefined && itemCurrency !== txCurrency) {
        errors.push(provenanceError("allocation_currency_conflict", requestedId));
        itemValid = false;
      }
      if (isPresent(item.currency_rate) && !isFinitePositive(item.currency_rate)) {
        errors.push(provenanceError("allocation_rate_invalid", requestedId));
        itemValid = false;
      }
      if (isPresent(item.base_amount) && !isFinitePositive(item.base_amount)) {
        errors.push(provenanceError("allocation_base_invalid", requestedId));
        itemValid = false;
      }

      const evidences: number[] = [];
      let evidenceIsInvalid = false;
      const addEvidence = (value: number | undefined) => {
        if (value === undefined || !Number.isFinite(value) || value < 0) evidenceIsInvalid = true;
        else evidences.push(roundMoney(value));
      };
      if (isFinitePositive(item.base_amount)) addEvidence(item.base_amount);
      if (isFinitePositive(item.amount)) {
        if (txCurrency === "EUR") addEvidence(item.amount);
        for (const rate of [item.currency_rate, tx.currency_rate]) {
          // A positive nominal payment can round to zero EUR.
          if (isFinitePositive(rate)) addEvidence(quotedEuroAmount(item.amount, rate));
        }
        if (isFinitePositive(tx.base_amount) && isFinitePositive(tx.amount)) {
          addEvidence(proportionalAmount(item.amount, tx.base_amount, tx.amount));
        }
      }
      if (evidenceIsInvalid) {
        errors.push(provenanceError("allocation_base_invalid", requestedId));
        itemValid = false;
        evidences.length = 0;
      }
      if (evidences.length === 0) {
        if (!evidenceIsInvalid) errors.push(provenanceError("allocation_eur_evidence_missing", requestedId));
        itemValid = false;
      } else if (conflictsByMoreThanCent(evidences)) {
        errors.push(provenanceError("allocation_base_conflict", requestedId));
        itemValid = false;
      }
      if (!itemValid) transactionValid = false;
    }

    if (!Number.isFinite(allocatedNominal) || (isFinitePositive(tx.amount) && roundMoney(allocatedNominal) > roundMoney(tx.amount))) {
      errors.push(provenanceError("allocation_amount_invalid", requestedId));
      transactionValid = false;
    }
    if (transactionValid && txCurrency !== undefined) {
      const eurSum = allocatedEuros(tx, items, txCurrency, invoice.id);
      if (eurSum == null) {
        errors.push(provenanceError("allocation_base_conflict", requestedId));
        continue;
      }
      if (!isValidSettlementDate(tx.date)) {
        errors.push(provenanceError("settlement_date_invalid", requestedId));
        continue;
      }
      contributions.push({
        transactionId: requestedId,
        currency: txCurrency,
        nominal: roundMoney(nominalSum),
        paidEur: roundMoney(eurSum),
        settlementDate: tx.date,
      });
    }
  }

  if (contributions.length === 0 && errors.length === 0) {
    errors.push(provenanceError("no_active_settlement_allocation"));
  }

  const contributingTransactionIds = contributions.map(value => value.transactionId).sort((a, b) => a - b);
  const totalPaidEur = contributions.reduce((sum, value) => sum + value.paidEur, 0);
  if (!Number.isFinite(totalPaidEur)) errors.push(provenanceError("allocation_base_invalid"));
  const selectedError = selectProvenanceError(errors);
  if (selectedError !== undefined || !isPositiveInteger(liabilityAccountId)) {
    return {
      ok: false,
      error: selectedError ?? provenanceError("invoice_liability_account_missing_or_invalid"),
      contributingTransactionIds,
    };
  }

  const settlementDate = contributions.map(value => value.settlementDate).sort().at(-1)!;
  return {
    ok: true,
    liabilityAccountId,
    ...(isPositiveInteger(dimension) ? { liabilityDimensionId: dimension } : {}),
    paidEur: roundMoney(totalPaidEur),
    allocations: contributions.sort((a, b) => a.transactionId - b.transactionId),
    settlementDate,
    contributingTransactionIds,
  };
}

function effectiveBaseGross(inv: PurchaseInvoice): number | undefined {
  if (inv.base_gross_price !== undefined && inv.base_gross_price !== null) return inv.base_gross_price;
  if ((inv.cl_currencies_id ?? "EUR").toUpperCase() === "EUR") return inv.gross_price ?? undefined;
  return undefined;
}

function categorizeDiff(diff: number): "small_rounding" | "fx_difference" | "review" {
  const abs = Math.abs(diff);
  if (abs < SMALL_ROUNDING_THRESHOLD) return "small_rounding";
  if (abs <= FX_DIFFERENCE_LIMIT) return "fx_difference";
  return "review";
}

function signedMoney(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

function refuse(errorCode: string, message: string): CallToolResult {
  return toolError({ error: message, error_code: errorCode, note: "Nothing was written." });
}

/**
 * What execute would write, per candidate: the invoice PATCH (proposed base/rate
 * values and the lines it re-sends) or the FX journal (amount, direction via
 * diff sign, accounts, date, title). Dry run binds it; execute refuses when the
 * fresh scan differs.
 */
function candidateSetFingerprint(
  candidates: readonly ReconcileCandidate[],
  settlements: ReadonlyMap<number, SettlementAllocation[]>,
  patchItemsByInvoice: ReadonlyMap<number, PurchaseInvoiceItem[]>,
  fxAccounts: { gain: number; loss: number },
): string {
  return canonicalPlanJson({
    fx_accounts: fxAccounts,
    candidates: candidates.map(c => ({
      invoice_id: c.invoice_id,
      invoice_number: c.invoice_number,
      gross_price: c.gross_price,
      allocations: settlements.get(c.invoice_id),
      currency: c.cl_currencies_id,
      category: c.category,
      already_reconciled: c.already_reconciled ?? false,
      existing_fx_journal_id: c.existing_fx_journal_id,
      paid_eur: c.paid_eur,
      diff_eur: c.diff_eur,
      booked_eur: c.base_gross_price ?? null,
      proposed_currency_rate: c.proposed_currency_rate,
      proposed_base_gross_price: c.proposed_base_gross_price,
      proposed_base_net_price: c.proposed_base_net_price,
      proposed_base_vat_price: c.proposed_base_vat_price,
      liability_account_id: c.liability_account_id,
      liability_account_dimension_id: c.liability_account_dimension_id,
      settlement_date: c.settlement_date,
      invoice_date: c.invoice_date,
      small_residual_options: c.small_residual_options,
      items: c.category === "small_rounding" ? patchItemsByInvoice.get(c.invoice_id) ?? null : undefined,
    })),
  });
}

export function registerCurrencyRoundingTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): void {
  registerTool(server, "reconcile_currency_rounding",
    "Reconcile small PARTIALLY_PAID purchase-invoice currency residuals. DRY RUN by default and returns a plan_handle. execute=true + that plan_handle books FX journals for residuals up to 1.00 EUR (the invoice rate and amounts stay unchanged) only when a fresh scan still matches the reviewed candidates. For a residual below 0.10 EUR the dry run also shows the old in-place rate fix; it runs only for invoices the owner lists in adjust_invoice_rate_invoice_ids. If the data changes, the batch stops. Check applied for earlier writes. Existing FX drafts or journals that do not match the expected registered booking stay in review with their journal ID. No duplicate is created.",
    {
      execute: z.boolean().optional().describe("Apply the proposed fixes (default false = dry run)"),
      plan_handle: z.string().optional().describe("execute=true: the plan_handle from the reviewed dry run (required)"),
      max_candidates: z.number().int().positive().optional().describe("Limit to first N PARTIALLY_PAID invoices"),
      verified_settlement_invoice_ids: z.array(z.number().int().positive()).optional().describe("Only foreign invoices the owner independently verified as fully settled by EUR payments. Repeat the same IDs on execute. Cannot override a foreign amount mismatch."),
      liability_accounts_id: z.number().int().positive().optional().describe("Deprecated compatibility assertion. When supplied, it must match the invoice liability account; it never overrides or supplies that account."),
      fx_gain_account_id: z.number().int().positive().optional().describe(`Account for FX gains (diff > 0, paid less than booked) — default: auto-detect combined "Kasum/kahjum valuutakursi muutustest" / Profit (loss) from exchange rate differences (standard ${DEFAULT_FX_GAIN_ACCOUNT})`),
      fx_loss_account_id: z.number().int().positive().optional().describe(`Account for FX losses (diff < 0, paid more than booked) — default: same combined FX account as gains (standard ${DEFAULT_FX_LOSS_ACCOUNT})`),
      adjust_invoice_rate_invoice_ids: z.array(z.number().int().positive()).max(100).optional().describe("Owner opt-in only: foreign invoices with a residual below 0.10 EUR whose currency_rate and EUR base amounts are changed in place to the EUR paid, instead of an FX journal. This moves the expense/VAT base by the residual. Use only IDs the owner approved after the dry run. Repeat the same IDs on execute."),
    },
    { ...mutate, openWorldHint: true, title: "Reconcile Currency Rounding" },
    async ({
      execute,
      plan_handle,
      max_candidates,
      verified_settlement_invoice_ids,
      liability_accounts_id,
      fx_gain_account_id,
      fx_loss_account_id,
      adjust_invoice_rate_invoice_ids,
    }) => {
      const dryRun = execute !== true;
      const verifiedSettlements = new Set(verified_settlement_invoice_ids);
      const adjustRateIds = new Set(adjust_invoice_rate_invoice_ids);
      const normalizedArgs: PlanRecord = {
        verified_settlement_invoice_ids: [...verifiedSettlements].sort((a, b) => a - b),
        adjust_invoice_rate_invoice_ids: [...adjustRateIds].sort((a, b) => a - b),
        max_candidates: max_candidates ?? null,
        liability_accounts_id: liability_accounts_id ?? null,
        fx_gain_account_id: fx_gain_account_id ?? null,
        fx_loss_account_id: fx_loss_account_id ?? null,
      };
      let boundPlan: { normalizedArgs: PlanRecord; privatePayload: PlanData } | undefined;
      if (!dryRun) {
        if (!plan_handle) return refuse("plan_handle_required", "execute=true needs the plan_handle from the reviewed dry run.");
        try {
          boundPlan = runtimeSafetyContext.planStore.consume(plan_handle, CURRENCY_ROUNDING_PLAN_DOMAIN);
        } catch (error) {
          return refuse((error as { code?: string }).code ?? "plan_handle_invalid", "The reviewed currency-rounding plan could not be consumed. Run the dry run again.");
        }
        if (canonicalPlanJson(boundPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
          return refuse("plan_drift", "Settlement confirmations, in-place rate opt-ins, candidate limits or account arguments differ from the reviewed dry run.");
        }
      }
      // Resolve the FX account by name against the company's actual chart. Both
      // the gain and the loss default to the SAME combined account "Kasum/kahjum
      // valuutakursi muutustest" (standard 8500) — the standard chart has one
      // combined FX result account, not a separate gain/loss pair. A caller
      // override still lets the two diverge. (The old DEFAULT_FX_LOSS_ACCOUNT=8600
      // pointed at "Muud finantstulud", a financial INCOME account, so an FX loss
      // would have posted to income with the wrong sign.)
      const fxAccounts = await api.readonly.getAccounts();
      const fxGainAccount = resolveFxAccount(fxAccounts, fx_gain_account_id);
      const fxLossAccount = resolveFxAccount(fxAccounts, fx_loss_account_id);
      if (!dryRun) {
        // Execute patches invoices / books FX journals from these reads (payment
        // status, residual, linked payments, existing FX journal): bypass the
        // 120 s cache so a payment or FX journal made elsewhere is seen. This
        // also drops cached invoice/transaction gets used per candidate below.
        api.purchaseInvoices.invalidateListCache();
        api.transactions.invalidateListCache();
        api.journals.invalidateListCache();
      }
      const allInvoices = await api.purchaseInvoices.listAll();
      let partiallyPaid = allInvoices.filter(inv =>
        inv.payment_status === "PARTIALLY_PAID" && inv.id !== undefined
      );
      if (max_candidates !== undefined) partiallyPaid = partiallyPaid.slice(0, max_candidates);

      // An FX journal is stamped with document_number "FX:{invoice_id}". The
      // BookingGuard snapshots the ledger once and exposes idempotent lookup
      // (`find`) + guarded create (`createJournalOnce`) so we never post a
      // second FX journal for the same residual (the diff does not clear when
      // the journal is booked, so execute is otherwise not idempotent). Its
      // default `not_deleted` liveness means a deleted/invalidated FX journal
      // does NOT block re-booking — the residual is still open, so the operator
      // invalidated it precisely to re-post it.
      let guard = await BookingGuard.load(api);

      const candidates: ReconcileCandidate[] = [];
      // Invoices whose small residual the in-place rate fix may take (proven,
      // not already reconciled, positive settlement).
      const inPlaceEligibleIds = new Set<number>();
      // Invoice lines re-sent with a small_rounding PATCH: the API refuses an
      // invoice PATCH without items ("Products/services are missing").
      const patchItemsByInvoice = new Map<number, PurchaseInvoiceItem[]>();
      const settlements = new Map<number, SettlementAllocation[]>();
      const pendingInvoices = new Map<number, string>();
      const readSettlement = (invoice: PurchaseInvoice) => resolveInvoiceSettlementProvenance(
        invoice, id => api.transactions.get(id), liability_accounts_id, tx => loadProvenBankDirection(api, tx),
      );
      // The first pass protects the entire batch. Each subsequent write can
      // change the evidence for the next invoice, so repeat for that invoice.
      async function revalidate(ids: number[]): Promise<boolean> {
        try {
          api.purchaseInvoices.invalidateListCache();
          api.transactions.invalidateListCache();
          api.journals.invalidateListCache();
          for (const id of ids) {
            const latest = await api.purchaseInvoices.get(id);
            if (!eligibleDetail(latest, id) || canonicalPlanJson(latest) !== pendingInvoices.get(id)) return false;
            const current = await readSettlement(latest);
            if (!current.ok || canonicalPlanJson(current.allocations) !== canonicalPlanJson(settlements.get(id))) return false;
          }
          // Direction checks may themselves cache the ledger. Refresh it last,
          // immediately before the PATCH or journal write.
          api.journals.invalidateListCache();
          guard = await BookingGuard.load(api);
          return ids.every(id => !guard.find({ ns: "FX", id: String(id) }));
        } catch {
          return false;
        }
      }

      for (const inv of partiallyPaid) {
        const detail = await api.purchaseInvoices.get(inv.id!);
        const eligible = eligibleDetail(detail, inv.id!) && invoiceDeletionClear(inv) &&
          (inv.status === undefined || inv.status === "CONFIRMED");
        // Never attribute another invoice's data to the requested ID.
        const full = eligible ? detail : inv;
        const existing = guard.find({ ns: "FX", id: String(inv.id!) });
        const txIds = Array.isArray(full.transactions) ? full.transactions : [];
        const bookedEur = effectiveBaseGross(full);
        const currency = (full.cl_currencies_id ?? "EUR").toUpperCase();
        const provenLiabilityAccount = isPositiveInteger(full.liability_accounts_id)
          ? full.liability_accounts_id
          : null;
        const provenLiabilityDimension = full.liability_accounts_dimensions_id === undefined ||
          full.liability_accounts_dimensions_id === null
          ? null
          : isPositiveInteger(full.liability_accounts_dimensions_id)
            ? full.liability_accounts_dimensions_id
            : null;
        const pushProvenanceReview = (
          error: SettlementProvenanceError,
          contributingTransactionIds: number[],
        ): void => {
          candidates.push({
            invoice_id: full.id!,
            invoice_number: full.number,
            supplier_name: full.client_name ?? "",
            payment_status: full.payment_status ?? "",
            cl_currencies_id: currency,
            net_price: full.net_price,
            vat_price: full.vat_price,
            gross_price: full.gross_price,
            base_gross_price: full.base_gross_price,
            invoice_date: full.create_date,
            paid_eur: null,
            diff_eur: null,
            category: "review",
            proposed_action: `Flag for review — ${error.message}`,
            linked_transaction_ids: txIds,
            contributing_transaction_ids: contributingTransactionIds,
            liability_account_id: provenLiabilityAccount,
            liability_account_dimension_id: provenLiabilityDimension,
            provenance_error: error,
            ...(existing ? { existing_fx_journal_id: existing.journal_id } : {}),
          });
        };
        if (!eligible) {
          pushProvenanceReview(provenanceError("invoice_not_eligible"), []);
          continue;
        }
        if (!isFinitePositive(bookedEur)) {
          pushProvenanceReview(provenanceError("booked_base_missing_or_invalid"), []);
          continue;
        }

        const provenance = await readSettlement(full);
        if (!provenance.ok) {
          pushProvenanceReview(provenance.error, provenance.contributingTransactionIds);
          continue;
        }

        const paidEur = provenance.paidEur;
        settlements.set(full.id!, provenance.allocations);
        const diff = roundMoney(bookedEur - paidEur);
        // EUR alone cannot distinguish a short payment from an FX difference.
        // Never allow an owner assertion to override contradictory foreign legs.
        const foreignLeg = provenance.allocations.some(a => a.currency !== "EUR");
        const nominal = provenance.allocations.reduce((sum, a) => sum + a.nominal, 0);
        const unproven = foreignLeg
          ? provenance.allocations.some(a => a.currency !== currency) || !isFinitePositive(full.gross_price) ||
            roundMoney(nominal) !== roundMoney(full.gross_price)
          : currency !== "EUR" && (!verifiedSettlements.has(full.id!) || !isFinitePositive(full.gross_price));
        if (diff === 0 && !unproven && !existing) continue;

        const isForeignCurrency = currency !== "EUR";
        const smallResidual = categorizeDiff(diff) === "small_rounding";
        // Owner decision 2026-12-14: a residual below 0.10 EUR is booked as an
        // FX journal like a larger one; the invoice keeps its rate. The old
        // in-place rate fix runs only for invoices the owner opted in.
        const inPlaceOptIn = smallResidual && adjustRateIds.has(full.id!);
        let category = smallResidual && !inPlaceOptIn ? "fx_difference" : categorizeDiff(diff);
        // An EUR invoice paid in EUR has no exchange-rate difference: any
        // residual is a partial payment, an overpayment or a real rounding
        // difference the owner must decide. Never rewrite its gross (that would
        // write off a real debt and break gross = net + VAT) nor book an FX journal.
        if (!isForeignCurrency || unproven || (existing && category !== "fx_difference")) category = "review";
        const invoiceItems = Array.isArray(full.items) ? full.items : [];

        let proposedAction: string;
        let proposedCurrencyRate: number | undefined;
        let proposedBaseGrossPrice: number | undefined;
        let proposedBaseNetPrice: number | undefined;
        let proposedBaseVatPrice: number | undefined;
        let alreadyReconciled = false;
        const existingFxJournalId = existing?.journal_id;

        // A settlement that rounds to 0.00 EUR yields no rate (gross / 0) and
        // no FX basis: review it instead of proposing a correction.
        if (isForeignCurrency && !(paidEur > 0)) category = "review";
        const foreignGross = full.gross_price ?? 0;
        // The in-place fix needs a positive foreign gross for the rate and the
        // invoice lines for the PATCH; without them, review. It is evaluated
        // for every eligible small residual so the dry run can show it.
        const inPlaceEligible = smallResidual && isForeignCurrency && !unproven && !existing && paidEur > 0;
        let smallRoundingBlocker = !inPlaceEligible
          ? undefined
          : !(foreignGross > 0)
            ? "the invoice has no positive foreign-currency gross, so no settlement rate can be derived"
            : invoiceItems.length === 0
              ? "the invoice read back no invoice lines, and the API refuses an invoice update without them"
              : undefined;
        const settlementRate = inPlaceEligible && !smallRoundingBlocker
          ? roundTo(foreignGross / paidEur, 6) : undefined;
        const component = full.net_price ?? full.vat_price;
        if (settlementRate != null) {
          // The six-decimal rate is for storage only. Split the actual payment
          // by the original nominal ratio, rounding a single component.
          const converted = component == null ? undefined : proportionalAmount(component, paidEur, foreignGross);
          if (!isFinitePositive(settlementRate) || converted == null) {
            smallRoundingBlocker = "the settlement rate or EUR split cannot be represented precisely";
          } else {
            const residual = roundMoney(paidEur - converted);
            const net = full.net_price ?? roundMoney(foreignGross - full.vat_price!);
            const baseNet = full.net_price != null ? converted : residual;
            const baseVat = full.net_price != null ? residual : converted;
            const proposed = { currency_rate: settlementRate, base_gross_price: paidEur,
              base_net_price: baseNet, base_vat_price: baseVat };
            const rows = numericPurchaseDraft(full).items!;
            const priced = rows.some(row => row.total_net_price != null || row.unit_net_price != null || row.base_total_net_price != null);
            // PATCH resends these lines. A rounded display unit cannot override
            // a conflicting extended price, even when no line EUR bases exist.
            const prices = priced ? verifiedPurchaseNets(rows, net) : undefined;
            const additive = full.vat_price == null || (Number.isFinite(full.vat_price) && roundMoney(net + full.vat_price) === foreignGross);
            const folded = !additive && full.vat_price === 0 && rows.every(row => row.vat_rate_dropdown === "-") &&
              purchaseDraftTotalsAgree({ ...full, ...proposed }, false);
            if ((priced && !prices) || (!additive && !folded) ||
                !foreignBaseAgrees(proposed, rows, prices?.nets ?? [], net, foreignGross)) {
              smallRoundingBlocker = "the invoice lines or VAT do not agree with the settlement";
            } else {
              proposedBaseNetPrice = baseNet;
              proposedBaseVatPrice = baseVat;
            }
          }
        }
        if (category === "small_rounding" && smallRoundingBlocker !== undefined) category = "review";
        // A blocked one stays eligible: its dry run shows why the fix is not available and the row goes to review.
        if (inPlaceEligible) inPlaceEligibleIds.add(full.id!);

        // Effect of each treatment for a small residual, shown in the dry run.
        let smallResidualOptions: ReconcileCandidate["small_residual_options"];
        if (inPlaceEligible) {
          const inPlace = smallRoundingBlocker !== undefined
            ? `Not available: ${smallRoundingBlocker}.`
            : `Change currency_rate ${full.currency_rate ?? "(unset)"} → ${settlementRate} and base_gross_price ${bookedEur.toFixed(2)} → ${paidEur.toFixed(2)} EUR` +
              `${full.base_net_price != null && proposedBaseNetPrice !== undefined ? `, base_net_price ${signedMoney(roundMoney(proposedBaseNetPrice - full.base_net_price))}` : ""}` +
              `${full.base_vat_price != null && proposedBaseVatPrice !== undefined ? `, base_vat_price ${signedMoney(roundMoney(proposedBaseVatPrice - full.base_vat_price))}` : ""}` +
              `. This moves the invoice's EUR expense/VAT base by ${signedMoney(-diff)} EUR and leaves the ECB rate; no FX journal. Only with owner opt-in (adjust_invoice_rate_invoice_ids).`;
          smallResidualOptions = {
            fx_journal: `Book ${Math.abs(diff).toFixed(2)} EUR as exchange ${diff > 0 ? "gain" : "loss"} (FX journal on the settlement date). The invoice's rate, amounts, expense and VAT base stay unchanged.${inPlaceOptIn ? "" : " Default."}`,
            adjust_invoice_rate: inPlace,
          };
        }

        if (category === "small_rounding") {
          patchItemsByInvoice.set(full.id!, invoiceItems);
          proposedBaseGrossPrice = paidEur;
          proposedCurrencyRate = settlementRate;
          proposedAction = `Owner opt-in: update base_gross_price ${bookedEur.toFixed(2)} → ${paidEur.toFixed(2)} EUR and currency_rate to ${proposedCurrencyRate}; the expense/VAT base moves by ${signedMoney(-diff)} EUR and no FX journal is booked.`;
        } else if (category === "fx_difference") {
          // diff = bookedEur - paidEur. diff > 0 means we booked the supplier
          // liability higher than what actually settled in EUR → liability is
          // overstated, reduce it (D liability) and book the offset as FX gain
          // (C 8500). diff < 0 is the mirror: liability understated, debit FX
          // loss (D 8500, the same combined FX account) and credit liability.
          const isOverstated = diff > 0;
          const fxAccount = isOverstated ? fxGainAccount : fxLossAccount;
          if (existing) {
            if (existing.registered) {
              try {
                const journal = await api.journals.get(existing.journal_id);
                const expectedPostings = [
                  { accounts_id: provenance.liabilityAccountId, accounts_dimensions_id: provenance.liabilityDimensionId, type: isOverstated ? "D" : "C", amount: Math.abs(diff) },
                  { accounts_id: fxAccount, type: isOverstated ? "C" : "D", amount: Math.abs(diff) },
                ];
                alreadyReconciled = journal.id === existing.journal_id && journal.registered === true &&
                  journal.is_deleted !== true && journal.document_number === `FX:${full.id}` &&
                  journal.cl_currencies_id === "EUR" &&
                  journal.effective_date === provenance.settlementDate &&
                  canonicalPlanJson(postingSignature(journal.postings ?? [])) === canonicalPlanJson(postingSignature(expectedPostings));
              } catch {
                // An unavailable readback cannot prove completion; retain the
                // artifact as duplicate protection and expose it for review.
              }
            }
            if (alreadyReconciled) {
              proposedAction = `Already reconciled — registered FX journal (FX:${full.id}, id ${existing.journal_id}) matches this adjustment; skipping to avoid a duplicate.`;
            } else {
              category = "review";
              proposedAction = `Flag for review — existing FX journal (FX:${full.id}, id ${existing.journal_id}) is unregistered or its expected booking could not be verified. Check its registration, date and postings; no duplicate will be created.`;
            }
          } else {
            proposedAction = `Book ${Math.abs(diff).toFixed(2)} EUR FX adjustment journal: ${isOverstated ? `D ${provenance.liabilityAccountId} / C ${fxAccount} (FX gain — booked liability higher than Wise settlement)` : `D ${fxAccount} / C ${provenance.liabilityAccountId} (FX loss — booked liability lower than Wise settlement)`}.`;
          }
        } else {
          proposedAction = existing
            ? `Flag for review — existing FX journal (FX:${full.id}, id ${existing.journal_id}) conflicts with the current settlement. Check the journal before adjusting the invoice.`
            : unproven
            ? SETTLEMENT_PROVENANCE_MESSAGES.nominal_settlement_unproven
            : smallRoundingBlocker !== undefined
            ? `Flag for review — residual ${diff.toFixed(2)} EUR, but ${smallRoundingBlocker}; check it manually.`
            : isForeignCurrency && !(paidEur > 0)
            ? `Flag for review — the confirmed payments settle to ${paidEur.toFixed(2)} EUR, so no settlement rate can be derived; check the payment allocation manually.`
            : !isForeignCurrency
            ? `Flag for review — EUR invoice residual ${diff.toFixed(2)} EUR (booked ${bookedEur.toFixed(2)}, paid ${paidEur.toFixed(2)}): a partial payment, an overpayment or a real rounding difference. The owner decides; nothing is changed automatically.`
            : `Flag for review — diff ${diff.toFixed(2)} EUR exceeds ${FX_DIFFERENCE_LIMIT.toFixed(2)} EUR FX threshold.`;
        }

        if (!dryRun && category !== "review" && !alreadyReconciled) {
          if (pendingInvoices.has(full.id!)) return refuse("plan_drift", "Duplicate invoice in the candidate list.");
          pendingInvoices.set(full.id!, canonicalPlanJson(full));
        }
        candidates.push({
          invoice_id: full.id!,
          invoice_number: full.number,
          supplier_name: full.client_name ?? "",
          payment_status: full.payment_status ?? "",
          cl_currencies_id: currency,
          net_price: full.net_price,
          vat_price: full.vat_price,
          gross_price: full.gross_price,
          base_gross_price: full.base_gross_price,
          invoice_date: full.create_date,
          settlement_date: provenance.settlementDate,
          paid_eur: paidEur,
          diff_eur: diff,
          category,
          proposed_action: proposedAction,
          proposed_currency_rate: proposedCurrencyRate,
          proposed_base_gross_price: proposedBaseGrossPrice,
          proposed_base_net_price: category === "small_rounding" ? proposedBaseNetPrice : undefined,
          proposed_base_vat_price: category === "small_rounding" ? proposedBaseVatPrice : undefined,
          ...(smallResidualOptions === undefined ? {} : { small_residual_options: smallResidualOptions }),
          linked_transaction_ids: txIds,
          contributing_transaction_ids: provenance.contributingTransactionIds,
          ...(unproven ? { provenance_error: provenanceError("nominal_settlement_unproven") } : {}),
          liability_account_id: provenance.liabilityAccountId,
          liability_account_dimension_id: provenance.liabilityDimensionId ?? null,
          already_reconciled: alreadyReconciled,
          ...(existingFxJournalId === undefined ? {} : { existing_fx_journal_id: existingFxJournalId }),
        });
      }

      // An opt-in must name a scanned foreign invoice with a residual below
      // 0.10 EUR that the in-place fix may take (proven settlement, no FX
      // journal yet); anything else is refused instead of being silently
      // turned into a review row.
      const notEligibleOptIns = [...adjustRateIds].filter(id => !inPlaceEligibleIds.has(id) || !candidates.some(c =>
        c.invoice_id === id && c.cl_currencies_id !== "EUR" && c.diff_eur !== null && c.diff_eur !== 0 &&
        Math.abs(c.diff_eur) < SMALL_ROUNDING_THRESHOLD));
      if (notEligibleOptIns.length > 0) {
        // On execute the reviewed scan had them eligible: the data changed.
        return refuse(dryRun ? "adjust_invoice_rate_not_eligible" : "plan_drift",
          `adjust_invoice_rate_invoice_ids ${notEligibleOptIns.join(", ")}: not a scanned foreign-currency PARTIALLY_PAID invoice with a proven residual below ${SMALL_ROUNDING_THRESHOLD.toFixed(2)} EUR that its rate can absorb (none already reconciled by an FX journal). Remove them and run the dry run again.`);
      }

      // Validate an FX account only when a proposed FX journal posts to it (Astra rr1 A6): an
      // in-place small_rounding correction books no journal and needs no FX account.
      const fxJournals = candidates.filter(c => c.category === "fx_difference" && !c.already_reconciled);
      const fxAccountErrors = validateAccounts(fxAccounts, [
        ...(fxJournals.some(c => (c.diff_eur ?? 0) > 0) ? [{ id: fxGainAccount, label: "FX gain account", rejectEquity: true }] : []),
        ...(fxJournals.some(c => (c.diff_eur ?? 0) < 0) ? [{ id: fxLossAccount, label: "FX loss account", rejectEquity: true }] : []),
      ]);
      if (fxAccountErrors.length > 0) return toolError({ error: "Account validation failed", details: fxAccountErrors });

      const fingerprint = candidateSetFingerprint(candidates, settlements, patchItemsByInvoice, { gain: fxGainAccount, loss: fxLossAccount });
      let planHandle: string | undefined;
      if (dryRun) {
        const planInput: ExecutionPlanInput = {
          normalizedArgs,
          sourceIdentities: [],
          liveSnapshot: { destructive: false },
          commands: [{ id: "currency-rounding", category: "reconcile_currency_rounding" }],
          counts: { candidates: candidates.length },
          totals: {},
          exclusions: [],
          reviews: [],
          privatePayload: { fingerprint },
        };
        planHandle = runtimeSafetyContext.planStore.issue(CURRENCY_ROUNDING_PLAN_DOMAIN, planInput);
      } else {
        const bound = boundPlan?.privatePayload as { fingerprint?: unknown } | null | undefined;
        if (bound?.fingerprint !== fingerprint) {
          return refuse("plan_drift", "The candidates changed after the dry run (payments, invoices, FX journals or accounts). Run the dry run again and review it.");
        }
        // A batch scan can take many reads. Check the write set again before
        // the first mutation so a late change can still refuse the whole batch.
        if (pendingInvoices.size && !await revalidate([...pendingInvoices.keys()].reverse())) {
          return refuse("plan_drift", "An invoice, payment or FX journal changed or could not be verified. Review a new dry run.");
        }
      }

      const applied: Array<{
        invoice_id: number;
        category: string;
        action: string;
        result: "success" | "error";
        error?: string;
      }> = [];

      let stopped = false;
      if (!dryRun) {
        for (const [index, c] of candidates.entries()) {
          if (stopBeforeNextItem(candidates.length - index, "invoices")) { stopped = true; break; }
          if (c.category === "review") continue;
          if (c.diff_eur === null || c.paid_eur === null || c.liability_account_id === null) continue;
          // Idempotency guard: an FX journal already exists for this invoice.
          // The paid-vs-booked residual does not clear when the journal is
          // posted, so re-running execute would otherwise double-book it.
          if (c.already_reconciled) continue;
          if (applied.length > 0 && !await revalidate([c.invoice_id])) {
            return toolError({
              error_code: "plan_drift",
              error: "The next invoice, payment or FX journal changed or could not be verified. The batch stopped. Check earlier results in applied before a new dry run.",
              stopped_invoice_id: c.invoice_id,
              applied,
            } satisfies CurrencyRoundingBatchStopped);
          }
          try {
            if (c.category === "small_rounding") {
              const items = patchItemsByInvoice.get(c.invoice_id);
              if (c.cl_currencies_id === "EUR" || items === undefined || items.length === 0 ||
                c.proposed_base_gross_price === undefined || c.proposed_currency_rate === undefined) continue;
              // Re-send the existing lines (canonicalized, structural defaults),
              // as update_purchase_invoice does: the PATCH must carry items.
              const patch: Partial<PurchaseInvoice> = {
                items: desandboxAllStrings(items.map(item => ({ ...item }))).map(applyPurchaseItemStructuralDefaults),
              };
              patch.base_gross_price = c.proposed_base_gross_price;
              patch.currency_rate = c.proposed_currency_rate;
              // Only adjust base_net/base_vat when the candidate carries a
              // proposal computed from the foreign-currency components,
              // preserving any existing VAT/net split for multi-line and
              // mixed-rate invoices.
              if (c.proposed_base_net_price !== undefined) patch.base_net_price = c.proposed_base_net_price;
              if (c.proposed_base_vat_price !== undefined) patch.base_vat_price = c.proposed_base_vat_price;
              await api.purchaseInvoices.update(c.invoice_id, patch);
              logAudit({
                tool: "reconcile_currency_rounding", action: "UPDATED", entity_type: "purchase_invoice",
                entity_id: c.invoice_id,
                summary: `Adjusted FX rounding for invoice ${c.invoice_number}: diff ${c.diff_eur.toFixed(2)} EUR`,
                details: {
                  // Lines are re-sent unchanged; log only the changed fields.
                  patch: { ...patch, items: undefined },
                  paid_eur: c.paid_eur,
                  booked_eur: c.base_gross_price ?? c.gross_price,
                  diff_eur: c.diff_eur,
                  liability_account_id: c.liability_account_id,
                  liability_account_dimension_id: c.liability_account_dimension_id,
                  linked_transaction_ids: c.linked_transaction_ids,
                  contributing_transaction_ids: c.contributing_transaction_ids,
                },
              });
              applied.push({ invoice_id: c.invoice_id, category: c.category, action: c.proposed_action, result: "success" });
            } else if (c.category === "fx_difference") {
              const absDiff = Math.abs(c.diff_eur);
              // diff > 0 ⇒ booked liability higher than paid ⇒ overstated;
              // reduce liability (D) and post the windfall as FX gain (C 8500).
              const isOverstated = c.diff_eur > 0;
              const fxAccount = isOverstated ? fxGainAccount : fxLossAccount;
              // Post the FX difference in the SETTLEMENT period (latest payment
              // date). Never substitute the invoice date or today's date.
              const journalDate = c.settlement_date;
              if (!isValidSettlementDate(journalDate)) throw new Error("Missing verified settlement date.");
              // Guarded write: find-then-create against the run snapshot. The
              // guard stamps document_number "FX:{invoice_id}", best-effort
              // confirms, and records the journal so a duplicate can never be
              // posted for the same residual (within or across runs).
              const outcome = await guard.createJournalOnce(
                { ns: "FX", id: String(c.invoice_id) },
                {
                  effective_date: journalDate,
                  title: `FX kursivahe ostuarvele ${c.invoice_number}`,
                  cl_currencies_id: "EUR",
                  postings: isOverstated
                    ? [
                        {
                          accounts_id: c.liability_account_id,
                          ...(c.liability_account_dimension_id === null ? {} : { accounts_dimensions_id: c.liability_account_dimension_id }),
                          type: "D",
                          amount: absDiff,
                        }, // reduce payable
                        { accounts_id: fxAccount, type: "C", amount: absDiff },          // FX gain
                      ]
                    : [
                        { accounts_id: fxAccount, type: "D", amount: absDiff },          // FX loss
                        {
                          accounts_id: c.liability_account_id,
                          ...(c.liability_account_dimension_id === null ? {} : { accounts_dimensions_id: c.liability_account_dimension_id }),
                          type: "C",
                          amount: absDiff,
                        }, // increase payable
                      ],
                },
              );
              if (outcome.status === "duplicate") {
                // The guard protects against another draft as well as a booked
                // journal. Its existence alone does not prove reconciliation.
                applied.push({
                  invoice_id: c.invoice_id,
                  category: c.category,
                  action: `Review existing FX journal (FX:${c.invoice_id}, id ${outcome.journal_id}); skipped to avoid a duplicate.`,
                  result: "error",
                  error: "The existing journal was not verified by this plan. Run a fresh dry run to review its registration and booking.",
                });
                continue;
              }
              logAudit({
                tool: "reconcile_currency_rounding", action: "CREATED", entity_type: "journal",
                entity_id: outcome.journal_id,
                summary: `FX kursivahe journal for invoice ${c.invoice_number}: ${absDiff.toFixed(2)} EUR ${isOverstated ? "gain" : "loss"}`,
                details: {
                  invoice_id: c.invoice_id,
                  diff_eur: c.diff_eur,
                  fx_account: fxAccount,
                  liability_account_id: c.liability_account_id,
                  liability_account_dimension_id: c.liability_account_dimension_id,
                  linked_transaction_ids: c.linked_transaction_ids,
                  contributing_transaction_ids: c.contributing_transaction_ids,
                  paid_eur: c.paid_eur,
                },
              });
              applied.push({ invoice_id: c.invoice_id, category: c.category, action: c.proposed_action, result: "success" });
            }
          } catch (err) {
            applied.push({
              invoice_id: c.invoice_id,
              category: c.category,
              action: c.proposed_action,
              result: "error",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      const summary = {
        total_partially_paid_scanned: partiallyPaid.length,
        candidates_with_diff: candidates.length,
        small_rounding: candidates.filter(c => c.category === "small_rounding").length,
        fx_difference: candidates.filter(c => c.category === "fx_difference" && !c.already_reconciled).length,
        fx_already_reconciled: candidates.filter(c => c.already_reconciled).length,
        review: candidates.filter(c => c.category === "review").length,
        ...(dryRun ? {} : {
          applied_success: applied.filter(a => a.result === "success").length,
          applied_errors: applied.filter(a => a.result === "error").length,
        }),
      };

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            mode: dryRun ? "DRY_RUN" : "EXECUTED",
            summary,
            // Invoice number and supplier name can come from receipt OCR:
            // sandboxed at output only (journal titles and audit keep the raw values).
            candidates: candidates.map(c => ({
              ...c,
              invoice_number: wrapUntrustedOcr(c.invoice_number) ?? "",
              supplier_name: wrapUntrustedOcr(c.supplier_name) ?? "",
            })),
            ...(dryRun ? {} : { applied }),
            ...(planHandle !== undefined ? { plan_handle: planHandle } : {}),
            note: dryRun
              ? "Dry run. After the owner approves, re-run with execute=true and this plan_handle (same arguments) to book the fx_difference journals (and, only for invoices in adjust_invoice_rate_invoice_ids, the in-place small_rounding rate fix). For a residual below 0.10 EUR, small_residual_options shows both treatments. Drift before the batch prevents all writes. Later drift stops further writes and reports earlier results in applied. Review items are never auto-applied."
              : stopped ? "Stopped before every invoice was handled. applied lists what was done; make a new dry run for the rest." : "Applied.",
          }),
        }],
      };
    }
  );
}
