import { verifiedPostingEurAmount } from "../../account-postings.js";
import { RETAINED_EARNINGS_NAME } from "../../account-resolution.js";
import { payrollLiabilityCandidates, resolvePayrollLiability } from "../../banking/salary-payment.js";
import { addUtcDays } from "../../date-utils.js";
import { exactCents } from "../../money-cents.js";
import { normalizeInvoiceNumberForComparison } from "../../purchase-invoice-status.js";
import type { Account, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { loanRole } from "./loans.js";
import { isStockAccount } from "./stock.js";
import type { Finding, YearLedger } from "./types.js";

export interface PeriodEntry {
  journal: Journal;
  transaction?: Transaction;
  invoice?: PurchaseInvoice | SaleInvoice;
  revenue: boolean;
  cents: number;
  deferred: boolean;
}

const wages = /palga|töötasu|puhkusetasu|tööjõukulu|salar(?:y|ies)|wages|payroll/iu;
const taxes = /tulumaks|sotsiaalmaks|töötuskindlustus|kogumispension|maksuvõl|maksukohust|\btax(?:es)?\b/iu;
const wear = /amortisatsioon|kulum|depreciation|amorti[sz]ation/iu;
const goodsCost = /kauba|kaubad|toore|materjal|müüdud tood|cost of (?:goods|sales)|materials|merchandise/iu;
const taxPrepayment = /(?:maksu(?:de)?|e?mta|tolliamet)[ -]?ettemaks|ettemaksukonto|tax prepayment|prepaid tax|etcb.*prepayment/iu;
const taxAuthority = /^(?:maksu[\s-]*(?:ja\s*)?tolliamet|e?mta|(?:estonian )?tax and customs board)$/iu;

/** Require both sides of the accrual. An ordinary purchase or a mixed
 * journal still needs a source even if the title mentions payroll. */
function internalExpense(j: Journal, chart: Map<number, Account>, payroll: readonly number[], tx?: Transaction) {
  const active = j.postings.filter(p => !p.is_deleted);
  const debits = active.filter(p => p.type === "D").map(p => chart.get(p.accounts_id));
  const credits = active.filter(p => p.type === "C").map(p => chart.get(p.accounts_id));
  const expenses = debits.filter((a): a is Account => a?.account_type_est === "Kulud");
  if (!expenses.length || !credits.length) return false;
  const name = (a: Account) => a.name_est + " " + a.name_eng;
  const taxOnly = expenses.every(a => taxes.test(name(a)));
  const interestOnly = expenses.every(a => loanRole(a) === "expense");
  if (tx) {
    if (!credits.every(a => a && a.id === tx.accounts_id)) return false;
    if (taxOnly && tx.type === "C" && taxAuthority.test(tx.bank_account_name?.trim() ?? "")) return true;
    const principal = (a?: Account) => a && loanRole(a) === "borrowed";
    return interestOnly && debits.every(a => a?.account_type_est === "Kulud" || principal(a)) &&
      (debits.some(principal) || /laenu\s*intress|loan interest/iu.test(tx.description ?? ""));
  }
  // A combined distribution also debits retained earnings and credits
  // dividends payable. Require a tax counterpart for the expense itself.
  if (taxOnly && credits.some(a => a?.account_type_est === "Kohustused" && taxes.test(name(a))) &&
    debits.every(a => a?.account_type_est === "Kulud" ||
      (a?.account_type_est === "Omakapital" && RETAINED_EARNINGS_NAME.test(a.name_est))) &&
    credits.every(a => a?.account_type_est === "Kohustused" && (taxes.test(name(a)) || /dividend/iu.test(name(a))))) return true;
  if (debits.length !== expenses.length) return false;
  if (taxOnly && credits.every(a => a?.account_type_est === "Varad" && taxPrepayment.test(name(a)))) return true;
  if (interestOnly && credits.every(a => a?.account_type_est === "Kohustused" &&
    (loanRole(a) === "borrowed" || loanRole(a) === "expense"))) return true;
  if (expenses.every(a => goodsCost.test(name(a))) && credits.every(a => a && isStockAccount(a))) return true;
  if (expenses.every(a => wear.test(name(a)))) {
    return credits.every(a => a?.account_type_est === "Varad" && wear.test(name(a)));
  }
  return expenses.every(a => wages.test(name(a)) || taxes.test(name(a))) &&
    credits.every(a => a?.account_type_est === "Kohustused" &&
      (payroll.includes(a.id) || wages.test(name(a)) || taxes.test(name(a)) || /puhkus|holiday|vacation|annual leave/iu.test(name(a))));
}

/** Source entries only. Settlement legs, payroll, opening and closing entries
 * do not establish the period or source document of a purchase or sale. */
export function periodEntries(data: YearLedger, gaps: Set<string>, deferrals?: Set<number>,
  relevantOutside?: (row: PeriodEntry) => boolean): PeriodEntry[] {
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const payroll = payrollLiabilityCandidates(resolvePayrollLiability(data.accounts));
  const purchases = new Map((data.purchases ?? []).filter(i => !i.is_deleted && i.status === "CONFIRMED").map(i => [i.id, i]));
  const sales = new Map((deferrals && !data.salesDisabled ? data.sales ?? [] : [])
    .filter(i => !i.is_deleted && i.status === "CONFIRMED").map(i => [i.id, i]));
  const transactions = new Map((data.transactions ?? []).filter(t => !t.is_deleted && t.status === "CONFIRMED" &&
    t.date <= data.asOf).map(t => [t.id, t]));
  if (!data.purchases) gaps.add("Ostuarveid ei saanud lugeda.");
  if (!data.transactions) gaps.add("Pangatehinguid ei saanud lugeda.");
  if (deferrals && data.salesDisabled) gaps.add("Selle seadistusega ei kontrollitud müügiarveid.");
  else if (deferrals && !data.sales) gaps.add("Müügiarveid ei saanud lugeda.");

  const entries: PeriodEntry[] = [];
  const adjustments = new Map<string, PeriodEntry[]>();
  const unlinkedDeferrals: PeriodEntry[] = [];
  const first = deferrals ? addUtcDays(data.period.from, -45) : data.period.from;
  const last = deferrals ? addUtcDays(data.period.to, 45) : data.end;
  const posted = new Set<PurchaseInvoice | SaleInvoice>();
  const laterGaps = new Map<string, string>();
  const keys = (e: PeriodEntry, correction: boolean) => {
    const j = e.journal;
    const ids: string[] = [];
    const parent = correction ? j.parent_id : j.id;
    if (parent) ids.push("journal:" + parent);
    const inv = e.invoice;
    const sale = inv && "sale_invoice_type" in inv && (correction ? inv.credit_sale_invoices_id : inv.id);
    if (sale) ids.push("sale:" + sale);
    const party = inv?.clients_id ?? j.clients_id;
    const ref = normalizeInvoiceNumberForComparison(inv?.number || j.document_number);
    if (party && ref) ids.push([e.revenue, party, ref].join("/"));
    // A standalone deferral may name the invoice only in its title. Require
    // one whole reference, unique across parties, and no competing linkage.
    if (deferrals && ref && !correction) ids.push("deferral/" + e.revenue + "/" + ref);
    return ids;
  };
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date < first || j.effective_date > data.asOf) continue;
    const op = j.operation_type || "ENTRY";
    if (!["ENTRY", "PURCHASE_INVOICE", "TRANSACTION", "SALE_INVOICE"].includes(op)) continue;
    if (op === "SALE_INVOICE" && (!deferrals || data.salesDisabled)) continue;
    const invoice = op === "PURCHASE_INVOICE" ? purchases.get(j.operations_id)
      : op === "SALE_INVOICE" ? sales.get(j.operations_id) : undefined;
    const transaction = op === "TRANSACTION" ? transactions.get(j.operations_id) : undefined;
    if ((op === "ENTRY" || transaction) && internalExpense(j, chart, payroll, transaction)) continue;
    if (invoice) posted.add(invoice);
    const issuedInYear = deferrals && invoice && invoice.create_date >= data.period.from && invoice.create_date <= data.end;
    const unknown = { journal: j, invoice, transaction, revenue: op === "SALE_INVOICE", cents: 0, deferred: false };
    if (j.effective_date < data.period.from && !issuedInYear && !relevantOutside?.(unknown)) continue;
    const gap = (reason: string) => {
      if (j.effective_date <= data.end || issuedInYear || (j.effective_date <= last && relevantOutside?.(unknown))) gaps.add(reason);
      else {
        for (const key of keys(unknown, true)) laterGaps.set(key, reason);
      }
    };
    let expense = 0, income = 0, deferred = false;
    try {
      for (const p of j.postings) {
        if (p.is_deleted) continue;
        const role = chart.get(p.accounts_id)?.account_type_est;
        const deferral = deferrals?.has(p.accounts_id);
        if (role !== "Kulud" && !(deferrals && role === "Tulud") && !deferral) continue;
        if (data.invalidEur?.has(j.id!)) throw new Error();
        const amount = exactCents(verifiedPostingEurAmount(p, j)) * (p.type === "D" ? 1 : -1);
        if (role === "Kulud") expense += amount;
        else if (role === "Tulud") income -= amount;
        else if (amount) deferred = true;
      }
    } catch {
      gap(`Kande ${j.id} eurosummat ei saanud sendi täpsusega kontrollida.`);
      continue;
    }
    if (!expense && !income) continue;
    if (((op === "PURCHASE_INVOICE" || op === "SALE_INVOICE") && !invoice) || (op === "TRANSACTION" && !transaction)) {
      gap(`Kande ${j.id} lähtearvet või pangatehingut ei saanud kontrollida.`);
      continue;
    }
    const revenue = op === "SALE_INVOICE" || (!expense && !!income);
    const row = { journal: j, invoice, transaction, revenue, cents: revenue ? income : expense, deferred };
    if (row.cents > 0) entries.push(row);
    if (row.cents < 0 && deferred && op === "ENTRY" && !j.clients_id && !j.parent_id && !j.document_number?.trim()) {
      unlinkedDeferrals.push(row);
    }
    if (row.cents < 0) for (const key of keys(row, true)) {
      if (!adjustments.has(key)) adjustments.set(key, []);
      adjustments.get(key)!.push(row);
    }
  }

  for (const inv of [...purchases.values(), ...sales.values()]) {
    if (posted.has(inv) || inv.journal_date < data.period.from || inv.journal_date > data.end ||
      (inv.base_gross_price ?? inv.gross_price) === 0) continue;
    const type = "sale_invoice_type" in inv ? "Müügiarve" : "Ostuarve";
    gaps.add(`${type} ${inv.id} kinnitatud kannet ei leidnud.`);
  }

  // An equal amount alone cannot identify a reversal. Never consume a
  // reference-based correction against multiple purchases sharing a number.
  const uses = new Map<string, number>();
  for (const row of entries) for (const key of keys(row, false)) uses.set(key, (uses.get(key) ?? 0) + 1);
  for (const change of unlinkedDeferrals) {
    const tokens = change.journal.title?.match(/[\p{L}\d]+(?:[./_-][\p{L}\d]+)*/gu) ?? [];
    const matches = new Set(tokens.filter(t => t.length > 1 && /\d/.test(t))
      .map(t => "deferral/" + change.revenue + "/" + normalizeInvoiceNumberForComparison(t))
      .filter(k => uses.has(k)));
    if (matches.size !== 1) continue;
    const [key] = matches;
    if (!adjustments.has(key)) adjustments.set(key, []);
    adjustments.get(key)!.push(change);
  }
  return entries.filter(row => {
    if (row.journal.effective_date <= last) for (const key of keys(row, false)) {
      const laterReason = laterGaps.get(key);
      if (laterReason) gaps.add(laterReason);
    }
    const related = new Set(keys(row, false).filter(k => uses.get(k) === 1).flatMap(k => adjustments.get(k) ?? []));
    for (const change of related) {
      if (change.revenue !== row.revenue || change.journal.effective_date < row.journal.effective_date) continue;
      row.cents += change.cents;
      row.deferred ||= change.deferred;
    }
    return row.cents > 0;
  });
}

export type Exception = PeriodEntry & { reason: string };

export function exceptionEvidence(rows: Exception[]): Partial<Finding> {
  const unique = (ids: (number | undefined)[]) => [...new Set(ids.filter((id): id is number => !!id))].sort((a, b) => a - b);
  const journal_ids = unique(rows.map(r => r.journal.id));
  const transaction_ids = unique(rows.map(r => r.transaction?.id));
  const sale_ids = unique(rows.map(r => r.revenue ? r.invoice?.id : undefined));
  const purchase_ids = unique(rows.map(r => !r.revenue ? r.invoice?.id : undefined));
  const exceptions = [...rows].sort((a, b) => b.cents - a.cents || a.journal.id! - b.journal.id!).slice(0, 5)
    .map(r => ({
      journal_id: r.journal.id, date: r.journal.effective_date, amount: r.cents / 100, reason: r.reason,
      ...(r.invoice ? r.revenue ? { sale_id: r.invoice.id } : { purchase_id: r.invoice.id } : {}),
    }));
  const cause_ids = rows.length > 1 ? [] : [...journal_ids.map(id => "journal:" + id),
    ...sale_ids.map(id => "sale:" + id), ...purchase_ids.map(id => "purchase:" + id),
    ...transaction_ids.map(id => "transaction:" + id)];
  return { count: rows.length, exceptions, journal_ids, transaction_ids, sale_ids, purchase_ids, cause_ids };
}
