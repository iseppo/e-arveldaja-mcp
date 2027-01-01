import { PURCHASE_PREPAYMENT_DAYS } from "../../ledger-evidence/windows.js";
import type { Account, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { settlementRateAgrees } from "../../money.js";
import { accountLabel } from "../../account-names.js";
import { toCents } from "../../money-cents.js";
import { foreignSettlementOf, isUnpaidPaymentStatus } from "./match-score.js";

// ---------------------------------------------------------------------------
// Exchange-difference line for a EUR payment that settles a foreign-currency
// purchase invoice in full. PURE: no MCP/HTTP/fs/audit/env.
//
// The invoice keeps its ECB-rate EUR base (expense and VAT base); its row in
// the confirmation is exactly that base, so the invoice ends fully paid. The
// difference between the EUR that left the bank and that base is booked on a
// separate `accounts` row to the FX account: a positive row (debit) when the
// bank paid more (loss), a negative row (credit) when it paid less (gain).
// The invoice's currency_rate and amounts are never changed.
// ---------------------------------------------------------------------------

/** An FX line is added automatically only up to max(1.00 EUR, 3 % of the
 * invoice's EUR base), inclusive. A larger difference is more likely a wrong
 * match or a wrong rate on the invoice and is held for review. */
export const FX_LINE_MIN_LIMIT_EUR = 1.00;
export const FX_LINE_RELATIVE_LIMIT = 0.03;

/** Live 2026-11-28 (NYT): the card is charged 1-4 days before the subscription invoice's date. */
export { PURCHASE_PREPAYMENT_DAYS };
/** An FX line is added only for an invoice dated at most this many days before the payment. */
export const FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT = 62;

/**
 * Why the invoice date does not fit a full settlement by this payment, or
 * `undefined` when it lies within [payment − 62 days, payment + 5 days]. A
 * stale unpaid invoice of the same foreign amount is more likely an older
 * charge than the one this payment settles.
 */
export function fxInvoiceDateProblem(invoiceDate: string | null | undefined, paymentDate: string | null | undefined): string | undefined {
  const parse = (value: string | null | undefined) => (value && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(`${value.slice(0, 10)}T00:00:00Z`) : NaN);
  const invoice = parse(invoiceDate);
  const payment = parse(paymentDate);
  if (Number.isNaN(invoice) || Number.isNaN(payment)) return "the invoice or payment date is missing, so the payment cannot be tied to this invoice";
  const days = Math.round((payment - invoice) / 86_400_000);
  if (days > FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT) return `the invoice is dated ${days} days before the payment (more than ${FX_INVOICE_MAX_DAYS_BEFORE_PAYMENT}); check that this payment settles it`;
  if (days < -PURCHASE_PREPAYMENT_DAYS) return `the invoice is dated ${-days} days after the payment (more than ${PURCHASE_PREPAYMENT_DAYS}); check that this payment settles it`;
  return undefined;
}

export type FxSettlementPlan =
  /** The bank paid exactly the invoice's EUR base: no FX line is needed. */
  | { kind: "exact"; invoiceAmount: number }
  | {
      kind: "line";
      /** The invoice row: the invoice's EUR base (its whole open balance). */
      invoiceAmount: number;
      /** |bank EUR − invoice EUR base|, > 0. */
      difference: number;
      /** loss: the bank paid more than the base; gain: it paid less. */
      direction: "loss" | "gain";
      foreignCurrency: string;
      foreignAmount: number;
    }
  | { kind: "hold"; reason: string };

type FxInvoice = Pick<PurchaseInvoice | SaleInvoice, "id" | "status" | "payment_status" | "cl_currencies_id" | "gross_price" | "base_gross_price" | "currency_rate">;

/** The automatic-line limit for an invoice EUR base, in cents. */
export function fxLineLimitCents(invoiceBase: number): number {
  return Math.max(toCents(FX_LINE_MIN_LIMIT_EUR), Math.round(toCents(invoiceBase) * FX_LINE_RELATIVE_LIMIT));
}

/**
 * How a EUR bank row settles one foreign-currency invoice it pays in full, or
 * `undefined` when the row carries no reviewed foreign amount for this invoice
 * (the caller keeps its existing behaviour). Full settlement is proven only by
 * the row's own foreign amount and currency equalling the unpaid invoice's
 * gross; a partial payment never gets here.
 */
export function planFxSettlement(tx: Pick<Transaction, "amount" | "base_amount" | "cl_currencies_id" | "description">, invoice: FxInvoice): FxSettlementPlan | undefined {
  const settled = foreignSettlementOf(tx);
  if (!settled || invoice.cl_currencies_id !== settled.currency || invoice.gross_price == null ||
      !Number.isFinite(invoice.gross_price) || toCents(invoice.gross_price) !== toCents(settled.amount)) return undefined;
  const label = `invoice #${invoice.id}`;
  if (invoice.status !== "CONFIRMED" || !isUnpaidPaymentStatus(invoice.payment_status)) {
    return { kind: "hold", reason: `${label} is not a confirmed unpaid invoice, so this payment cannot be proven to settle it in full.` };
  }
  const base = invoice.base_gross_price;
  if (base == null || !Number.isFinite(base) || base <= 0 || !settlementRateAgrees(invoice.gross_price, base, invoice.currency_rate)) {
    return { kind: "hold", reason: `${label} has no EUR base amount that agrees with its currency rate; check the invoice's rate before confirming.` };
  }
  if (!Number.isFinite(tx.amount) || tx.amount <= 0) return undefined;
  const diffCents = toCents(tx.amount) - toCents(base);
  if (diffCents === 0) return { kind: "exact", invoiceAmount: base };
  const limitCents = fxLineLimitCents(base);
  const difference = Math.abs(diffCents) / 100;
  if (Math.abs(diffCents) > limitCents) {
    return {
      kind: "hold",
      reason: `the payment of ${tx.amount.toFixed(2)} EUR differs from ${label}'s EUR base ${base.toFixed(2)} EUR `
        + `(${settled.amount.toFixed(2)} ${settled.currency} at the invoice's rate) by ${difference.toFixed(2)} EUR, more than the `
        + `${(limitCents / 100).toFixed(2)} EUR limit for an automatic exchange-difference line (the larger of 1.00 EUR and 3 % of the base). `
        + "It is more likely a wrong match or a wrong rate on the invoice: check both before confirming.",
    };
  }
  return {
    kind: "line",
    invoiceAmount: base,
    difference,
    direction: diffCents > 0 ? "loss" : "gain",
    foreignCurrency: settled.currency,
    foreignAmount: settled.amount,
  };
}

/** The signed `accounts` distribution amount: + debits the FX account (loss), − credits it (gain). */
export function fxLineDistributionAmount(plan: { difference: number; direction: "loss" | "gain" }): number {
  return plan.direction === "loss" ? plan.difference : -plan.difference;
}

/**
 * Why the FX account cannot take a line on an outgoing bank row, or
 * `undefined` when it can. Same chart checks as other automatic bank-row
 * account lines: present, active, not equity, no dimensions (no sub-account is
 * chosen automatically), and bindable to outgoing bank rows.
 */
export function fxAccountProblem(accounts: readonly Account[], accountId: number): string | undefined {
  const account = accounts.find(candidate => candidate.id === accountId);
  if (!account) return `FX account ${accountId} is not in the chart of accounts. Activate "Profit (loss) from exchange rate differences" („Kasum/kahjum valuutakursi muutustest”, 8500) in e-arveldaja: Settings → Setting up the chart of accounts (Estonian: Seadistused → Kontoplaani seadistamine).`;
  if (account.is_valid === false || account.is_disabled === true) return `FX account ${accountId} (${accountLabel(account)}) is inactive. Activate it in e-arveldaja: Settings → Setting up the chart of accounts (Estonian: Seadistused → Kontoplaani seadistamine).`;
  if (account.account_type_est === "Omakapital") return `FX account ${accountId} (${accountLabel(account)}) is an equity account; an exchange difference is never booked there.`;
  if (account.allows_dimensions === true) return `FX account ${accountId} (${accountLabel(account)}) has dimensions (sub-accounts); none is chosen automatically.`;
  const bindable = account.transaction_out_bindable === true ||
    (account.transaction_out_user_bindable === true && account.transaction_out_user_bindable_set === true);
  if (!bindable) return `FX account ${accountId} (${accountLabel(account)}) cannot be used on an outgoing bank row in e-arveldaja. Enable it for bank rows in the chart settings.`;
  return undefined;
}
