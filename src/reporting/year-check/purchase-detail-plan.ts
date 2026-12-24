import { isForeignSupplier } from "../../limited-vat.js";
import { purchaseLines } from "./purchase-lines.js";
import type { YearLedger } from "./types.js";
import { hasForeignVatNumber, vatRole } from "./vat.js";

/** Reuse the checks' EUR expense amounts and corrected accounts. A small
 * invoice can matter for VAT or classification regardless of asset policy. */
export function purchaseDetailPlan(data: YearLedger, limit: number) {
  const start = data.period.from.slice(0, 4) + "-01-01";
  const headers = (data.purchases ?? []).filter(i => !i.is_deleted && i.status === "CONFIRMED" &&
    !i.items?.length && i.journal_date >= start && i.journal_date <= data.end);
  const expenses = new Map<number, number>();
  const bySupplier = new Map<number, Set<number>>();
  for (const line of purchaseLines(data, new Set())) {
    if (line.supplier) {
      const accounts = bySupplier.get(line.supplier) ?? new Set<number>();
      accounts.add(line.account);
      bySupplier.set(line.supplier, accounts);
    }
    const id = line.entry.invoice?.id;
    if (id) expenses.set(id, line.entry.cents / 100);
  }
  const vatAccounts = new Set(data.accounts.filter(a => a.account_type_est !== "Tulud" && vatRole(a)).map(a => a.id));
  const withVat = new Set(data.journals.filter(j => j.registered && !j.is_deleted && j.operation_type === "PURCHASE_INVOICE" &&
    j.postings.some(p => !p.is_deleted && vatAccounts.has(p.accounts_id))).map(j => j.operations_id));
  const foreign = new Set(data.clients?.filter(c => !c.is_deleted && (isForeignSupplier(c) || hasForeignVatNumber(c))).map(c => c.id));
  const targeted = headers.filter(i =>
    (expenses.has(i.id!) && (bySupplier.get(i.clients_id)?.size ?? 0) > 1) ||
    ((foreign.has(i.clients_id) || withVat.has(i.id)) &&
      data.vatHistory?.filter(h => h.from <= i.journal_date && i.journal_date <= h.to).length === 1));
  const eligible = headers.filter(i => expenses.has(i.id!) && expenses.get(i.id!)! >= (data.assetThreshold ?? 0))
    .sort((a,b) => expenses.get(b.id!)! - expenses.get(a.id!)! || a.id! - b.id!);
  const assets = data.assetThreshold == null ? eligible.slice(0, 20) : eligible;
  return [...new Set([...targeted, ...assets])].slice(0, limit);
}
