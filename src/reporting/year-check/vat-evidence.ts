import { linkedPaymentAmount, partialPrepayment, serviceReceivedDate } from "../../limited-vat.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { exactCents } from "../../money-cents.js";
import { isStrictDate } from "../../strict-date.js";
import type { Journal, PurchaseInvoice } from "../../types/api.js";
import type { YearLedger } from "./types.js";
import { debit } from "./holders.js";

export function purchaseTiming(data: YearLedger, incompleteMonths: Set<string>) {
  const payments = new Map(data.transactions?.filter(t => !t.is_deleted && t.status === "CONFIRMED" &&
    t.date <= data.asOf).map(t => [t.id, t]));
  const allocations = new Map<number, Set<number>>();
  for (const t of payments.values()) for (const item of t.items ?? []) {
    if (item.relation_table !== "purchase_invoices" || !item.relation_id || !t.id) continue;
    if (!allocations.has(item.relation_id)) allocations.set(item.relation_id, new Set());
    allocations.get(item.relation_id)!.add(t.id);
  }
  return (invoice: PurchaseInvoice) => {
    if (!data.transactions) return;
    const ids = new Set([...(invoice.transactions ?? []), ...(allocations.get(invoice.id!) ?? [])]);
    const linked = [];
    let incomplete = false;
    for (const id of ids) {
      const t = payments.get(id);
      if (!t || !isStrictDate(t.date)) { incomplete = true; continue; }
      linked.push({ date: t.date, amount: linkedPaymentAmount(t, invoice) });
    }
    if (invoice.paid_in_cash && invoice.cash_payment_date)
      linked.push({ date: invoice.cash_payment_date, amount: invoice.gross_price ?? null });
    if (incomplete || partialPrepayment(invoice, linked)) {
      // Partial payments may affect more than one PKM month. Keep every
      // affected month even when the invoice belongs to the following year.
      for (const { date } of linked) {
        if (date < invoice.create_date && date >= data.period.from && date <= data.end)
          incompleteMonths.add(date.slice(0,7));
      }
      return;
    }
    return { date: serviceReceivedDate(invoice.create_date, linked.map(t => t.date)), payments: linked };
  };
}

export function asCents(amount?: number) {
  if (amount == null) return;
  try { return exactCents(amount); } catch { return; }
}

// A settled payable is not a reversed purchase. Require all original
// legs, by account and dimension, to be undone, including purchase costs.
export function reversedPurchase(rows: Journal[]) {
  if (rows.length === 1) return false;
  const balances = new Map<string, number>();
  try {
    for (const j of rows) for (const p of j.postings) {
      if (p.is_deleted) continue;
      const key = p.accounts_id + "/" + (p.accounts_dimensions_id ?? "");
      balances.set(key, (balances.get(key) ?? 0) + debit(p, j));
    }
  } catch { return; }
  return balances.size > 0 && [...balances.values()].every(n => n === 0);
}

export function creditRefersTo(credit: PurchaseInvoice, purchase: PurchaseInvoice) {
  if (credit.clients_id !== purchase.clients_id || credit.create_date < purchase.create_date) return false;
  const key = journalReferenceKey(purchase.number);
  return !!key && (key === journalReferenceKey(credit.number) || key === journalReferenceKey(credit.notes) ||
    textCarriesStrongReference(credit.notes, purchase.number));
}
