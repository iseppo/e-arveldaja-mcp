import { verifiedPostingEurAmount } from "../../account-postings.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { exactCents } from "../../money-cents.js";
import type { Journal, PurchaseInvoiceItem } from "../../types/api.js";
import { periodEntries, type PeriodEntry } from "./period-entries.js";
import type { YearLedger } from "./types.js";

export interface PurchaseLine {
  entry: PeriodEntry;
  supplier?: number;
  account: number;
  title: string;
  unit?: number;
  missingDetail?: boolean;
}

export function expenseIds(data: YearLedger) {
  return new Set(data.accounts.filter(a => a.account_type_est === "Kulud").map(a => a.id));
}

function lineCents(item: PurchaseInvoiceItem, eur: boolean) {
  const amount = item.base_total_net_price ?? (eur ? item.total_net_price : undefined);
  try { return amount == null ? undefined : exactCents(amount); } catch { return; }
}

// Use the journal for accounts and total booked cost. An invoice's gross
// amount is neither a unit price nor evidence of which account was debited.
export function purchaseLines(data: YearLedger, gaps: Set<string>) {
  const expenses = expenseIds(data);
  const lines: PurchaseLine[] = [];
  for (const entry of periodEntries(data, gaps)) {
    const { journal: j, invoice: inv, transaction: tx } = entry;
    if (j.effective_date > data.end || (inv && "sale_invoice_type" in inv)) continue;
    const supplier = inv?.clients_id ?? tx?.clients_id ?? j.clients_id ?? undefined;
    const accounts = new Set(j.postings.filter(p => !p.is_deleted && p.type === "D" && expenses.has(p.accounts_id))
      .map(p => p.accounts_id));
    const items = inv?.items ?? [];
    // Keep every booked account visible even if the purchase detail budget
    // ran out. Neither a header nor a split journal identifies a unit price.
    if (inv && (!items.length || (accounts.size > 1 &&
      [...accounts].some(account => !items.some(i => i.purchase_accounts_id === account))))) {
      for (const account of accounts) lines.push({ entry, supplier, account, title: "", missingDetail: true });
      continue;
    }
    const fallback = inv?.notes?.trim() || tx?.description?.trim() || j.title?.trim() || "";
    if (items.length <= 1 && accounts.size === 1) {
      const [account] = accounts;
      const quantity = items[0]?.amount ?? 1;
      lines.push({ entry, supplier, account, title: items[0]?.custom_title?.trim() || fallback,
        unit: quantity > 0 ? Math.round(entry.cents / quantity) : undefined });
      continue;
    }
    // A mixed bill needs enough information to tie each line to the journal.
    // Never allocate a partial credit to a particular item by guessing.
    const totals = items.map(i => lineCents(i, inv?.cl_currencies_id === "EUR"));
    const known = totals.every(c => c != null && c > 0) &&
      totals.reduce<number>((sum, c) => sum + (c ?? 0), 0) === entry.cents;
    for (const [i, item] of items.entries()) {
      const account = item.purchase_accounts_id ?? (accounts.size === 1 ? [...accounts][0] : undefined);
      if (!account || !accounts.has(account)) continue;
      const quantity = item.amount ?? 1;
      lines.push({ entry, supplier, account, title: item.custom_title?.trim() || "",
        unit: known && quantity > 0 ? Math.round(totals[i]! / quantity) : undefined });
    }
  }
  applyTransfers(data, expenses, lines, gaps);
  return lines;
}

// Net-zero expense reclassifications are invisible in periodEntries. Follow
// subsequent linked transfers once, only when they identify a single charge.
function applyTransfers(data: YearLedger, expenses: Set<number>, lines: PurchaseLine[], gaps: Set<string>) {
  const source = new Map<number, PeriodEntry>();
  const transfers = data.journals.filter(j => j.registered && !j.is_deleted && (!j.operation_type || j.operation_type === "ENTRY") &&
    j.effective_date >= data.period.from && j.effective_date <= data.asOf &&
    j.postings.some(p => !p.is_deleted && p.type === "C" && expenses.has(p.accounts_id)) &&
    j.postings.some(p => !p.is_deleted && p.type === "D" && expenses.has(p.accounts_id)))
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || a.id! - b.id!);
  function linked(j: Journal, line: PurchaseLine) {
    if (j.parent_id) return j.parent_id === line.entry.journal.id || source.get(j.parent_id) === line.entry;
    if (j.clients_id && line.supplier !== j.clients_id) return false;
    const ref = line.entry.invoice?.number || line.entry.journal.document_number;
    return !!ref && (journalReferenceKey(j.document_number) === journalReferenceKey(ref) ||
      textCarriesStrongReference(j.title, ref));
  }
  for (const j of transfers) {
    const parts = j.postings.filter(p => !p.is_deleted);
    const debit = parts.find(p => p.type === "D")!;
    const credit = parts.find(p => p.type === "C")!;
    const matches = lines.filter(l => l.account === credit.accounts_id &&
      l.entry.journal.effective_date <= j.effective_date && linked(j, l));
    if (!matches.length) continue;
    try {
      if (data.invalidEur?.has(j.id!) || parts.length !== 2) throw new Error();
      const amount = exactCents(verifiedPostingEurAmount(credit, j));
      const entries = new Set(matches.map(l => l.entry));
      if (entries.size !== 1 || matches[0].entry.cents !== amount ||
        amount !== exactCents(verifiedPostingEurAmount(debit, j))) throw new Error();
      for (const l of matches) l.account = debit.accounts_id;
      if (j.id) source.set(j.id, matches[0].entry);
    } catch {
      gaps.add("Kande " + j.id + " ümberliigitust ei saanud ostuga üheselt siduda.");
      for (const l of matches) l.unit = undefined;
    }
  }
}
