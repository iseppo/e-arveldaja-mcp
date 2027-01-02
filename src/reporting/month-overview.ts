import { EurValuationError, listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { positiveEurAmount } from "../banking/eur-amount-proof.js";
import { fxLineLimitCents } from "../banking/reconciliation/fx-settlement.js";
import { englishName } from "../account-names.js";
import { resolveFxAccount } from "../account-resolution.js";
import { payrollLiabilityCandidates, resolvePayrollLiability, salaryPaymentEvidence } from "../banking/salary-payment.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { addUtcDays, getMonthLastDay } from "../date-utils.js";
import { shiftMonths } from "../financial-period.js";
import { todayInTallinn } from "../local-date.js";
import { fromCents, toCents, type Cents } from "../money-cents.js";
import { normalizeCompanyName } from "../company-name.js";
import { eurGross, roundTo, signedByInvoiceType } from "../money.js";
import { hasWrongSaleInvoiceType } from "../sales/credit-note.js";
import { isOpeningBalanceJournal, loadJournalsWithOpeningBalance } from "../opening-balance-journal.js";
import {
  buildMonthEndDueList, closingJournalTest, computeAllBalances, computeProfitAndLossReport, loadMonthEndScan, sumCategory,
} from "../tools/financial-statements.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { isNonVoidTransaction } from "../transaction-status.js";
import type { Account, BankAccount, Journal, PurchaseInvoice, SaleInvoice } from "../types/api.js";
import { isCashFlowCashAccount } from "./annual-cash-flow.js";
import { collectDocumentRows, type DocumentRow } from "./document-review-evidence.js";
import { endsReport, type BalanceProgress } from "./invoice-cutoff.js";
import { claimOf } from "../lightyear/numbers.js";
import { STATEMENT_BALANCE_TOLERANCE_EUR } from "../statement-balance-check.js";
import { bookingOrder, withoutReversals } from "./reversals.js";
import type { ProfitAndLossResult } from "./types.js";
import { payrollAccountIds } from "./year-check/payroll.js";

// One month for the owner. Every figure is the one the underlying report gives
// for the same period, calculated from a single read. A figure that cannot be
// calculated is null with a reason, never 0. Names are UNWRAPPED here: the
// façade wraps them.

/** When a cost account is listed. Checked on invented books only, so live data may move these. */
export const UNUSUAL_COST = {
  monthsBack: 12, minMonths: 3, abovePct: 25, minEur: 100, minPctOfCosts: 3, shown: 5, entries: 2,
} as const;
const LARGEST_OVERDUE = 5;
const NAMED_PARTNERS = 3;
/** Missing documents below this total are listed, but leave the figures settled. */
const MISSING_DOCUMENTS_MIN_EUR = 100;
/** The cash register has no bank statement. */
const CASH_REGISTER = 1010;

type Status = "ok" | "provisional" | "partial" | "pending" | "not_available" | "not_checked";
type Area = "profit" | "cash" | "overdue" | "unusual_costs" | "comparisons";
const AREA_ET: Record<Area, string> = { profit: "kasum", cash: "raha liikumine", overdue: "tähtaja ületanud arved",
  unusual_costs: "tavapärasest suuremad kulud", comparisons: "võrdlus varasemate kuudega" };
type Scan = Awaited<ReturnType<typeof loadMonthEndScan>>;
type ProfitReport = Omit<ProfitAndLossResult, "report">;
type Known<T> = T & { reason?: undefined };
type Unknown = { reason: string };
interface Books { accounts: Account[]; journals: Journal[] }

export interface OpenQuestion {
  code: string;
  /** null: not checked. */
  count: number | null;
  gross?: number | null;
  amount?: number | null;
  in?: number | null;
  out?: number | null;
  unknown?: number | null;
  face_value?: number | null;
  invoices?: number;
  oldest_date?: string;
  accounts?: { accounts_dimensions_id?: number; account_id?: number; account?: string; account_eng?: string; name?: string; name_eng?: string; months?: string[]; balance?: number }[];
  partners?: { side: "customer" | "supplier"; clients_id?: number; who?: string; invoices: number }[];
  affects: Area[];
  effect: string;
}

const monthOf = (date: string) => date.slice(0, 7);
const before = (month: string, months: number) => monthOf(shiftMonths(month + "-01", -months));
const bounds = (month: string) => ({ from: month + "-01", to: `${month}-${String(getMonthLastDay(month)).padStart(2, "0")}` });
const euros = (cents: number) => fromCents(cents as Cents);
const live = (j: Journal) => j.registered === true && !j.is_deleted;
const difference = (a: number, b: number) => euros(toCents(a) - toCents(b));
/** Sum in EUR, or null when one of the values is unknown. */
function total(values: readonly (number | null | undefined)[]): number | null {
  let cents = 0;
  for (const value of values) {
    if (value == null) return null;
    cents += toCents(value);
  }
  return euros(cents);
}
function unvalued(error: unknown): Unknown {
  if (!(error instanceof EurValuationError)) throw error;
  const [, journal, account] = /Journal (\w+), account (\w+)/.exec(error.detail) ?? [];
  return { reason: `Kandel ${journal} puudub kontol ${account} kinnitatud summa eurodes.` };
}

/** The account ranges of the annual report: its operating lines, and 8000–8999 for financial items and income tax.
 * It leaves the rest, such as the clearing account 3000 for asset sales, out of the operating result. */
const isOperating = (id: number, account: Account | undefined) =>
  account?.account_type_est === "Tulud" ? id >= 3100 && id <= 3999 : id >= 4000 && id <= 7999;
const isFinancial = (id: number) => id >= 8000 && id <= 8999;

/** Signed cents of report lines: a contra account reduces its own side. */
function lineCents(items: ProfitReport["expenses"]["items"], accounts: Map<number, Account>, normal: "D" | "C") {
  return items.map(({ id, name, amount }) => ({ id, name, cents: (accounts.get(id)?.balance_type === normal ? 1 : -1) * toCents(amount) }));
}

export function operatingFigures(report: ProfitReport, accounts: Map<number, Account>) {
  const income = lineCents(report.revenue.items, accounts, "C"), costs = lineCents(report.expenses.items, accounts, "D");
  const sum = (lines: typeof income) => lines.reduce((cents, line) => cents + (isOperating(line.id, accounts.get(line.id)) ? line.cents : 0), 0);
  const revenue = sum(income);
  const result = revenue - sum(costs);
  // Signed by their effect on the net result.
  const unclassified = [...income, ...costs.map(line => ({ ...line, cents: -line.cents }))]
    .filter(line => line.cents && !isFinancial(line.id) && !isOperating(line.id, accounts.get(line.id)));
  return {
    operating_result: euros(result),
    operating_margin_pct: revenue > 0 ? roundTo(100 * result / revenue, 1) || 0 : null,
    ...(revenue <= 0 && { operating_margin_reason: "Äritulu ei ole positiivne, seega ei saa protsenti arvutada." }),
    ...(unclassified.length > 0 && { unclassified: {
      amount: euros(unclassified.reduce((cents, line) => cents + line.cents, 0)),
      accounts: unclassified.map(line => ({ account_id: line.id, account: line.name, ...englishName(accounts.get(line.id), "account_eng"), amount: euros(line.cents) })),
      note: "Need kontod on puhaskasumis, aga mitte äritulemuses. Vahekonto saldo tuleb üle vaadata.",
    } }),
  };
}

interface CashFlow { opening: number; closing: number; accounts: number[]; note?: string;
  flow: Known<{ money_in: number; money_out: number; own_transfers: number; revaluation: number }> | Unknown;
  /** Entries that can be read both as an own transfer and as separate money in and out. */
  mixed?: { count: number; amount: number } }

/** Own transfers of one entry, in cents. At least what its other accounts cannot explain, at most what
 * can move between different cash accounts. Equal in an ordinary transfer, also with a fee. A small
 * exchange difference alone on its side explains nothing: it is no money from or to anybody. */
function ownTransfer(j: Journal, cashRows: readonly { place: string; debit: boolean; cents: number }[], cash: ReadonlySet<number>, fxAccount: number) {
  const places = new Map<string, number>();
  const side = { D: 0, C: 0 }, other = { D: 0, C: 0 };
  for (const row of cashRows) {
    side[row.debit ? "D" : "C"] += Math.abs(row.cents);
    places.set(row.place, (places.get(row.place) ?? 0) + Math.abs(row.cents));
  }
  const both = Math.min(side.D, side.C);
  if (!both) return { own: 0, unsure: 0 };
  const outside = { D: false, C: false };
  for (const p of j.postings) {
    if (p.is_deleted || cash.has(p.accounts_id) || (p.type !== "D" && p.type !== "C")) continue;
    other[p.type] += toCents(verifiedPostingEurAmount(p, j));
    if (p.accounts_id !== fxAccount) outside[p.type] = true;
  }
  const limit = fxLineLimitCents(euros(both));
  const explained = (type: "D" | "C") => outside[type] || other[type] > limit ? other[type] : 0;
  const own = Math.min(both, Math.max(0, side.D - explained("C"), side.C - explained("D")));
  return { own, unsure: Math.max(0, Math.min(both, side.D + side.C - Math.max(...places.values())) - own) };
}

/** Cash accounts of one month. The two balances are the balance sheet's own. */
export async function monthCash(api: ApiContext, books: Books, month: string): Promise<Known<CashFlow> | Unknown> {
  const { from, to } = bounds(month);
  const cash = new Set(books.accounts.filter(isCashFlowCashAccount).map(a => a.id));
  if (!cash.size) return { reason: "Kontoplaanis ei ole raha kontot (10xx)." };
  if (!books.journals.some(j => live(j) && j.effective_date <= to)) return { reason: "Kuu lõpuks ei olnud ühtegi registreeritud kannet." };
  const loaded = { preloadedAccounts: books.accounts, preloadedJournals: books.journals };
  const rows = async (dateFrom: string | undefined, dateTo: string) =>
    (await computeAllBalances(api, dateFrom, dateTo, loaded)).filter(b => cash.has(b.account_id));
  try {
    const [start, end, turnover] = [await rows(undefined, addUtcDays(from, -1)), await rows(undefined, to), await rows(from, to)];
    let opening = toCents(sumCategory(start, "D"));
    const closing = toCents(sumCategory(end, "D"));
    const sums = { in: 0, out: 0, own: 0, revaluation: 0 };
    const dated = books.journals.filter(j => live(j) && j.effective_date >= from && j.effective_date <= to).sort(bookingOrder);
    const all = dated.flatMap(j => (j.postings ?? []).filter(p => !p.is_deleted && (p.type === "D" || p.type === "C") && cash.has(p.accounts_id))
      .map(p => ({ j, account: p.accounts_id, place: p.accounts_id + "/" + (p.accounts_dimensions_id ?? ""), debit: p.type === "D", nominal: p.amount, cents: (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, j)) })))
      .filter(p => p.cents);
    const sideOf = (rows: typeof all, debit: boolean) => rows.reduce((sum, p) => sum + (p.debit === debit ? Math.abs(p.cents) : 0), 0);
    // An entry reversed in the same month moved no money.
    const moved = withoutReversals(all);
    const mixed = { count: 0, amount: 0 };
    const fxAccount = resolveFxAccount(books.accounts);
    const openingEntry = dated.some(isOpeningBalanceJournal), entries = dated.filter(j => !isOpeningBalanceJournal(j)).length;
    for (const j of new Set(moved.map(p => p.j))) {
      const postings = moved.filter(p => p.j === j);
      const debit = sideOf(postings, true), credit = sideOf(postings, false);
      if (isOpeningBalanceJournal(j)) {
        // A starting position is no receipt.
        opening = (opening + debit - credit) as Cents;
        continue;
      }
      // A Lightyear valuation has a nominal amount, but only its number says that no money moved.
      if (postings.every(p => p.nominal === 0) || claimOf(j.document_number ?? "")?.kind === "valuation") {
        sums.revaluation += debit - credit;
        continue;
      }
      const { own, unsure } = ownTransfer(j, postings, cash, fxAccount);
      if (unsure) {
        mixed.count++;
        mixed.amount += unsure;
      }
      sums.own += own;
      sums.in += debit - own;
      sums.out += credit - own;
    }
    const side = (key: "debit_total" | "credit_total") => turnover.reduce((sum, b) => sum + toCents(b[key]), 0);
    const agrees = opening + sums.in - sums.out + sums.revaluation === closing &&
      sideOf(all, true) === side("debit_total") && sideOf(all, false) === side("credit_total");
    const earlier = start.length > 0;
    return {
      opening: euros(opening), closing: euros(closing), accounts: end.map(b => b.account_id),
      ...(mixed.count > 0 && { mixed: { count: mixed.count, amount: euros(mixed.amount) } }),
      ...(openingEntry ? { note: "Algsaldo sisaldab selle kuu algbilansi kannet." }
        : !earlier && { note: "Enne seda kuud raha kontodel kandeid ei ole. Algsaldo 0 kehtib ainult siis, kui raha varem ei olnud." }),
      flow: !entries ? { reason: `Kuus ${month} ei ole ühtegi registreeritud kannet.` }
        : !agrees ? { reason: "Liikumised ei klapi alg- ja lõppsaldoga, seega neid ei näidata." }
        : { money_in: euros(sums.in), money_out: euros(sums.out), own_transfers: euros(sums.own), revaluation: euros(sums.revaluation) },
    };
  } catch (error) { return unvalued(error); }
}

/** Cost accounts above every compared month. Whole cents, so the limits are exact. */
export function unusualCosts(report: ProfitReport, history: readonly { month: string; report: ProfitReport }[], accounts: Map<number, Account>) {
  const costs = (r: ProfitReport) => new Map(lineCents(r.expenses.items, accounts, "D").map(line => [line.id, line]));
  const past = history.map(h => ({ month: h.month, costs: costs(h.report) }));
  const all = history.reduce((sum, h) => sum + toCents(h.report.expenses.total), 0);
  const limit = Math.max(UNUSUAL_COST.minEur * 100, Math.ceil(UNUSUAL_COST.minPctOfCosts * all / (100 * history.length)));
  const items = [];
  for (const { id, name, cents } of costs(report).values()) {
    // Credit notes can make a month negative. Nothing is compared below zero.
    let highest = 0, month: string | null = null;
    for (const p of past) {
      const earlier = p.costs.get(id)?.cents ?? 0;
      if (earlier > highest) [highest, month] = [earlier, p.month];
    }
    const above = cents - highest;
    if (above < limit || 100 * above <= UNUSUAL_COST.abovePct * highest) continue;
    items.push({
      account_id: id, account: name, ...englishName(accounts.get(id), "account_eng"), amount: euros(cents), highest_before: euros(highest), highest_month: month, above: euros(above),
      reason: `Konto „${name}” kulu oli ${euros(cents).toFixed(2)} EUR. ` + (month
        ? `Võrreldud kuudest suurim oli ${month}, ${euros(highest).toFixed(2)} EUR.` : "Võrreldud kuudes sellel kontol kulu ei olnud."),
    });
  }
  items.sort((a, b) => b.above - a.above || a.account_id - b.account_id);
  return {
    rule: `Konto kulu on üle ${UNUSUAL_COST.abovePct}% ja vähemalt ${euros(limit).toFixed(2)} EUR suurem kui üheski võrreldud kuus.`,
    items,
  };
}

function profitLoader(api: ApiContext, books: Books) {
  const entries = books.journals.filter(live);
  const months = new Set(entries.filter(j => !isOpeningBalanceJournal(j)).map(j => monthOf(j.effective_date)));
  const first = [...months].sort()[0];
  const lossOrGain = new Set(books.accounts.filter(a => a.account_type_est === "Tulud" || a.account_type_est === "Kulud").map(a => a.id));
  async function read(month: string): Promise<Known<{ report: ProfitReport }> | Unknown> {
    if (!months.has(month)) {
      return { reason: first && month < first ? `Kirjendid algavad e-arveldajas kuust ${first}.` : `Kuus ${month} ei ole ühtegi registreeritud kannet.` };
    }
    if (entries.some(j => isOpeningBalanceJournal(j) && monthOf(j.effective_date) === month &&
      j.postings.some(p => !p.is_deleted && lossOrGain.has(p.accounts_id) && (p.base_amount ?? p.amount)))) {
      return { reason: `Kuu ${month} algbilansi kandes on tulusid või kulusid varasematest kuudest.` };
    }
    const { from, to } = bounds(month);
    try { return { report: await computeProfitAndLossReport(api, from, to, books) }; }
    catch (error) { return unvalued(error); }
  }
  return { read, first };
}

/** One person under any spelling of case, accents and word order. */
const nameKey = (name: string | null | undefined) => normalizeCompanyName(name).split(" ").sort().join(" ");

/** What marks a payment or a client as payroll. Such names are never returned. */
function payrollMarks(books: Books, source: Scan["source"] | undefined) {
  const roles = payrollAccountIds(books);
  const costs = new Set(books.accounts.filter(a => a.account_type_est === "Kulud" && roles.has(a.id)).map(a => a.id));
  const benefits = new Set(books.accounts
    .filter(a => /puhkus|päevaraha|töötaja|töövõtja|isikliku auto|kompensatsioon|hüvitis|lähetus|erisoodustus/i.test(a.name_est)).map(a => a.id));
  const debts = new Set(payrollLiabilityCandidates(resolvePayrollLiability(books.accounts)));
  const clients = new Set<number | null | undefined>();
  const salaryRows = new Set<number | null | undefined>();
  for (const j of books.journals) {
    if (!live(j)) continue;
    const on = (accounts: ReadonlySet<number>) => j.postings.some(p => !p.is_deleted && accounts.has(p.accounts_id));
    const salary = on(debts) || on(costs);
    // A hotel or a fuel station sends an invoice. An employee is paid without one.
    if (salary || (j.operation_type !== "PURCHASE_INVOICE" && on(benefits))) clients.add(j.clients_id);
    if (salary && j.operation_type === "TRANSACTION") salaryRows.add(j.operations_id);
  }
  // A bank row often has no client, so its payee is known by name too.
  const names = new Set<string>();
  for (const tx of source?.transactions ?? []) {
    const explicit = salaryPaymentEvidence(tx).explicitSalary;
    if (explicit) clients.add(tx.clients_id);
    if (explicit || salaryRows.has(tx.id)) names.add(nameKey(tx.bank_account_name));
  }
  clients.delete(null);
  clients.delete(undefined);
  names.delete("");
  return { costs: new Set([...costs, ...benefits]), debts,
    isPayee: (client: number | null | undefined, name: string | null | undefined) => clients.has(client) || names.has(nameKey(name)) };
}

type IsPayee = ReturnType<typeof payrollMarks>["isPayee"];

/** Euro cents per dimension of one account, or for the whole account when some postings carry no dimension. */
function dimensionBalances(books: Books, accountId: number, dateTo: string): Map<number | null, number> {
  const sums = new Map<number | null, number>();
  for (const row of listAccountDimensionPostings(books.journals, accountId, { dateTo })) {
    sums.set(row.accounts_dimensions_id, (sums.get(row.accounts_dimensions_id) ?? 0) + (row.type === "D" ? 1 : -1) * toCents(row.amount));
  }
  // As in the statement balance check: an amount without a dimension may belong to any of them.
  return sums.get(null) ? new Map([[null, [...sums.values()].reduce((a, b) => a + b, 0)]]) : sums;
}

/** Cash accounts below zero. Differences of a few cents, known from Wise, do not count. */
function negativeCash(books: Books, dateTo: string) {
  try {
    return books.accounts.filter(isCashFlowCashAccount).flatMap(a => [...dimensionBalances(books, a.id, dateTo)]
      .filter(([, cents]) => cents < -toCents(STATEMENT_BALANCE_TOLERANCE_EUR))
      .map(([id, cents]) => ({ account_id: a.id, account: a.name_est, ...englishName(a, "account_eng"), ...(id !== null && { accounts_dimensions_id: id }), balance: euros(cents) })));
  } catch (error) { unvalued(error); return []; } // The cash block names that entry.
}

/** The largest entries behind a cost, with a name only when it cannot be a payroll recipient. */
function costEntries(books: Books, source: Scan["source"] | undefined, payrollOf: ReturnType<typeof payrollMarks>, documents: readonly DocumentRow[], month: string) {
  const { from, to } = bounds(month);
  const isClosing = closingJournalTest(books.accounts);
  const journals = new Map(books.journals.filter(j => live(j) && j.effective_date >= from && j.effective_date <= to && !isClosing(j))
    .sort(bookingOrder).map(j => [j.id!, j]));
  const purchases = new Map(source?.purchases.map(p => [p.id, p]));
  const byJournal = new Map(source?.purchases.filter(p => !p.is_deleted).flatMap(p => (p.journals ?? []).map(id => [id, p] as const)));
  const transactions = new Map(source?.transactions.map(t => [t.id, t]));
  const missing = new Set(documents.map(row => row.kind + "/" + row.id));
  return (accountId: number) => {
    const sums = new Map<number, number>();
    const rows = listAccountDimensionPostings([...journals.values()], accountId)
      .map(row => ({ j: journals.get(row.journal_id)!, account: accountId, cents: (row.type === "D" ? 1 : -1) * toCents(row.amount) }));
    for (const { j, cents } of withoutReversals(rows)) sums.set(j.id!, (sums.get(j.id!) ?? 0) + cents);
    return [...sums].filter(([, cents]) => cents > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, UNUSUAL_COST.entries).map(([id, cents]) => {
      const j = journals.get(id)!;
      const invoice = j.operation_type !== "PURCHASE_INVOICE" ? undefined
        : j.operations_id != null ? purchases.get(j.operations_id) : byJournal.get(id);
      const payment = j.operation_type === "TRANSACTION" ? transactions.get(j.operations_id) : undefined;
      const name = invoice?.client_name || payment?.bank_account_name || undefined;
      const payroll = payrollOf.costs.has(accountId) || payrollOf.isPayee(j.clients_id, name) || j.postings.some(p => !p.is_deleted && payrollOf.debts.has(p.accounts_id)) ||
        (payment && salaryPaymentEvidence(payment).explicitSalary);
      const who = payroll ? undefined : name;
      const document = invoice ? "purchase_invoice/" + invoice.id : payment ? "transaction/" + payment.id : "journal/" + id;
      return {
        journal_id: id, date: j.effective_date, amount: euros(cents),
        ...(invoice && { purchase_invoice_id: invoice.id! }), ...(payment && { transaction_id: payment.id! }),
        ...(who && { who }), ...(missing.has(document) && { document: "missing" as const }),
      };
    });
  };
}

const SETTLED_BY: Record<string, "payment" | "credit_note" | "offset" | "write_off"> = { payments: "payment", credits: "credit_note", settlements: "offset", write_offs: "write_off" };
/** How an invoice open at month-end was settled since, from its later entries. Only a payment brought money.
 * "unknown": e-arveldaja calls it paid, but no later entry could be linked to it. */
function settledLater(row: { closing: number; subsequent: { kind: string; amount: number }[] } | undefined, status: string | null | undefined) {
  if (!row?.subsequent.length || row.subsequent.reduce((cents, m) => cents + toCents(m.amount), toCents(row.closing) as number) > 0) {
    return status === "PAID" ? { settled_later: "unknown" as const } : {};
  }
  const kinds = new Set(row.subsequent.filter(m => m.amount < 0).map(m => m.kind));
  return { settled_later: kinds.size === 1 ? SETTLED_BY[[...kinds][0]!] ?? "other" as const : "several" as const };
}

function overdueSide(loaded: Scan | undefined, sales: boolean, enableSales: boolean, isPayee: IsPayee) {
  const none = { total: null, count: null };
  if (sales && !enableSales) return { status: "not_checked" as Status, ...none, reason: "Müügi tööriistad on välja lülitatud." };
  if (!loaded) return { status: "not_available" as Status, ...none, reason: "Tehingute või arvete nimekirja ei saanud lugeda. Proovi uuesti." };
  const { scan, extras, source } = loaded;
  const side = sales ? source.receivables : source.payables;
  const progress = extras.balance_progress;
  if (!side && !scan.monthOpen) {
    if (progress?.status === "pending") return { status: "pending" as Status, ...none, reason: "Makseid alles kontrollitakse. Jätka sama aruannet balance_handle abil." };
    return { status: "not_available" as Status, ...none, reason: progress ? "Saldode kontroll katkes. Alusta uuesti ilma balance_handle väärtuseta."
      : scan.balanceCheckUnavailable ? "Kontoplaani, algbilanssi või kandeid ei saanud kontrollida, seega ei ole kuu lõpu saldosid."
      : "Kuu lõpuks ei olnud ühtegi registreeritud kannet ega kinnitatud arvet." };
  }
  if (side?.summary.control_account_gap) {
    return { status: "not_available" as Status, ...none, reason: sales ? "Ostjate nõuete kontot ei leitud." : "Tarnijate võlgade kontot ei leitud." };
  }
  const list = buildMonthEndDueList(sales ? scan.overdueReceivables : scan.overduePayables, scan, true);
  const current = new Map((sales ? source.sales : source.purchases).map((inv: SaleInvoice | PurchaseInvoice) => [inv.id, inv]));
  const noEuro = list.items.filter(row => row.excluded_from_eur_totals).length;
  const partners = side?.summary.unresolved_partners ?? 0;
  const partial = partners > 0 || noEuro > 0;
  // Without the month-end check the amounts are whole invoices, also partly paid ones.
  const wholeInvoices = !side && "Kuu ei ole lõppenud. Kasutatud on " + scan.overdueAsOf + " makseseisu ja osaliselt tasutud arved on täissummas.";
  const reasons = [
    partners > 0 && `Arvete ja maksete seos on lahtine ${partners} partneril. face_value on nende kõigi arvete kogusumma, ka tasutud arved.`,
    noEuro > 0 && `${noEuro} välisvaluutas arvel puudub summa eurodes.`,
    wholeInvoices,
  ].filter(Boolean);
  const rowOf = new Map(side?.partners.flatMap(p => p.rows.map(row => [row.invoice_id, row] as const)));
  return {
    status: (partial ? "partial" : scan.monthOpen ? "provisional" : "ok") as Status,
    total: partial ? null : list.total,
    ...(partial && (side ? { known_part: list.total } : { face_value: list.total })),
    count: list.count - noEuro,
    ...(partners > 0 && { unresolved: { partners, invoices: side!.unverified.count, face_value: side!.unverified.face_value_eur } }),
    ...(noEuro > 0 && { without_eur_value: noEuro }),
    ...(reasons.length > 0 && { reason: reasons.join(" ") }),
    largest: list.items.filter(row => !row.excluded_from_eur_totals).sort((a, b) => b.gross - a.gross || a.id - b.id).slice(0, LARGEST_OVERDUE).map(row => ({
      invoice_id: row.id, ...(row.client && !isPayee(current.get(row.id)?.clients_id, row.client) && { who: row.client }), ...(!side && row.payment_status === "PARTIALLY_PAID" ? { face_value: row.gross } : { open: row.gross }), due_date: row.due_date, days_overdue: row.days_overdue!,
      ...settledLater(rowOf.get(row.id), current.get(row.id)?.payment_status),
    })),
  };
}

/** The unresolved partners with the largest invoices, so the owner knows where to start. */
function unresolvedPartners(source: Scan["source"], isPayee: IsPayee) {
  return ([["supplier", source.payables, source.purchases], ["customer", source.receivables, source.sales]] as const).flatMap(([side, cutoff, list]) =>
    (cutoff?.partners ?? []).filter(p => !p.verified).map(p => {
      const rows = cutoff!.unverified.rows.filter(row => row.clients_id === p.clients_id);
      const name = (list as readonly (SaleInvoice | PurchaseInvoice)[]).find(inv => p.clients_id && inv.clients_id === p.clients_id && inv.client_name)?.client_name;
      const who = isPayee(p.clients_id, name) ? undefined : name;
      return { face: rows.reduce((sum, row) => sum + Math.abs(row.face_value_eur ?? 0), 0),
        partner: { side, ...(p.clients_id && { clients_id: p.clients_id }), ...(who && { who }), invoices: rows.length } };
    })).sort((a, b) => b.face - a.face || (a.partner.clients_id ?? 0) - (b.partner.clients_id ?? 0)).slice(0, NAMED_PARTNERS).map(row => row.partner);
}

/** Everything known that could still change a figure. */
function openQuestions(loaded: Scan, month: string, enableSales: boolean, isPayee: IsPayee, missing: readonly DocumentRow[], silentBanks: (NonNullable<OpenQuestion["accounts"]>[number] & { months: string[] })[]) {
  const { scan, extras } = loaded;
  const list: OpenQuestion[] = [];
  const ask = (code: string, count: number | null, affects: Area[], effect: string, more: Partial<OpenQuestion> = {}) => {
    if (count !== 0) list.push({ code, count, ...more, affects, effect });
  };
  const gross = (rows: readonly (SaleInvoice | PurchaseInvoice)[]) => total(rows.map(inv => {
    if (inv.gross_price == null && inv.base_gross_price == null) return null;
    const eur = eurGross(inv);
    return eur === undefined ? null : "sale_invoice_type" in inv && !hasWrongSaleInvoiceType(inv) ? signedByInvoiceType(eur, inv) : eur;
  }));
  const purchaseGross = gross(scan.unconfirmedPurchases), saleGross = gross(scan.unconfirmedSales);
  // Credit notes work the other way, and so may an unknown sum.
  const adds = (sum: number | null) => sum !== null && sum >= 0;
  // Confirming a cash-paid invoice posts to the cash account itself.
  const inCash = (rows: readonly (SaleInvoice | PurchaseInvoice)[]) => rows.some(inv => inv.paid_in_cash) ? ["cash"] as const : [];
  ask("purchase_drafts", scan.unconfirmedPurchases.length, ["profit", ...inCash(scan.unconfirmedPurchases), "overdue", "unusual_costs"],
    "Kinnitamata ostuarved ei ole kuludes ega võlgades. " + (adds(purchaseGross) ? "Kulud võivad suureneda ja kasum väheneda." : "Kulud ja kasum võivad muutuda."),
    { gross: purchaseGross });
  ask("sale_drafts", scan.unconfirmedSales.length, ["profit", ...inCash(scan.unconfirmedSales), "overdue"],
    `Kinnitamata müügiarved ei ole tuludes ega nõuetes. Tulud ja kasum võivad ${adds(saleGross) ? "suureneda" : "muutuda"}.`, { gross: saleGross });
  const moved = (direction: ReturnType<typeof bankTransactionDirection>) => total(scan.unconfirmedTransactions
    .filter(tx => bankTransactionDirection(tx) === direction).map(tx => {
      const eur = positiveEurAmount(tx);
      return eur.ok ? eur.value : null;
    }));
  ask("bank_drafts", scan.unconfirmedTransactions.length, ["profit", "cash", "overdue", "unusual_costs"],
    "Kinnitamata pangaread ei ole rahavoos ega kuludes. Mõni arve võib olla juba tasutud.",
    { in: moved("incoming"), out: moved("outgoing"), unknown: moved("unknown") });
  ask("journal_drafts", scan.unconfirmedJournals.length, ["profit", "cash", "unusual_costs"], "Registreerimata kanded ei ole üheski summas.");
  const older = extras.drafts_before_last_close;
  // Drafts from before the last close are listed, but the closed books no longer depend on them.
  const earlier = earlierDrafts(scan);
  const compared = [before(month, 1), before(month, UNUSUAL_COST.monthsBack)];
  const dates = [...earlier.map(d => d.date), ...(older ? [older.oldest_date] : [])].sort();
  const affects: Area[] = [
    ...(earlier.some(d => d.kind !== "sale_invoice" && monthOf(d.date) >= compared[1]!) ? ["unusual_costs"] as const : []),
    ...(earlier.some(d => compared.includes(monthOf(d.date))) ? ["comparisons"] as const : []),
    ...(earlier.some(movesCash) ? ["cash"] as const : []),
    ...(earlier.some(d => d.kind !== "journal") ? ["overdue"] as const : []),
  ];
  ask("earlier_drafts", earlier.length + (older?.count ?? 0), affects,
    affects.length ? `Varasemate kuude mustandid võivad veel muuta neid osi: ${affects.map(area => AREA_ET[area]).join(", ")}.` : "Mustandid on viimase aastalõpu eelsest ajast ega muuda selle kuu summasid.",
    { oldest_date: dates[0] });
  const docs = extras.document_review;
  if (!docs || (!docs.complete && !missing.length)) {
    ask("missing_documents", null, ["profit", "unusual_costs"], docs ? "Alusdokumentide kontroll ei olnud täielik." : "Alusdokumente ei ole veel kontrollitud.");
  } else {
    // A receipt of a few euros does not make the month's result uncertain.
    const sum = total(missing.map(row => row.eur == null ? null : Math.abs(row.eur)));
    const small = docs.complete && sum !== null && sum < MISSING_DOCUMENTS_MIN_EUR;
    ask("missing_documents", missing.length, small ? [] : ["profit", "unusual_costs"], "Kulud on kirjendatud, aga alusdokument puudub. " +
      (small ? "Summa on väike, seega ülevaate järeldusi see ei muuda." : "Kulu suurus ja sisu vajavad kinnitust.") + (docs.complete ? "" : " Kontroll ei olnud täielik."),
      { amount: total(missing.map(row => row.eur)) });
  }
  // Salaries, bank fees and taxes are usually here. They change no figure.
  ask("uncertain_documents", docs?.counts.uncertain ?? 0, [], "Kirje ja alusdokumendi seos vajab ülevaatamist. Summasid see ei muuda.");
  const sides = [loaded.source.payables, ...(enableSales ? [loaded.source.receivables] : [])];
  const unresolved = sides.reduce((sum, side) => sum + (side?.summary.unresolved_partners ?? 0), 0);
  ask("unresolved_partners", unresolved, ["overdue"], "Nende partnerite arvete ja maksete seos on lahtine. Arvete kogusumma sisaldab ka tasutud arveid.", {
    invoices: sides.reduce((sum, side) => sum + (side?.unverified.count ?? 0), 0),
    face_value: total(sides.map(side => side ? side.unverified.face_value_eur : 0)),
    partners: unresolvedPartners(loaded.source, isPayee),
  });
  const silentMonths = silentBanks.flatMap(a => a.months);
  ask("bank_rows_missing", silentBanks.length, [...(silentMonths.includes(month) ? ["profit"] as const : []),
    ...(silentMonths.some(m => compared.includes(m)) ? ["comparisons"] as const : []), "cash", "overdue", "unusual_costs"],
    "Pangakontol oli varem ridu, aga loetletud kuudel ei ole. Väljavõte võib olla importimata.", { accounts: silentBanks });
  const taxMonths = (extras.emta_cit_double_expense ?? []).map(f => monthOf(f.emta_date));
  ask("dividend_tax", taxMonths.length, [...(taxMonths.includes(month) ? ["profit"] as const : []),
    ...(taxMonths.some(m => compared.includes(m)) ? ["comparisons"] as const : [])],
    "Dividendi tulumaks võib olla kuludes kaks korda.");
  ask("invalid_records", extras.invalid_records?.count ?? 0, ["profit", "cash", "overdue", "unusual_costs", "comparisons"],
    "Vigase kuupäeva, oleku või ID-ga kirjed võivad summadest puududa.");
  return list;
}

/** Drafts of earlier months in the open books. */
const movesCash = (draft: { kind: string; paid_in_cash?: true }) => draft.kind === "journal" || draft.kind === "transaction" || draft.paid_in_cash === true;
const earlierDrafts = (scan: Scan["scan"]) => [...scan.earlierDrafts,
  ...scan.earlierUnconfirmedJournalsInYear.map(j => ({ kind: "journal" as const, date: j.effective_date, id: j.id }))];

/**
 * Bank accounts whose rows stopped after three months in a row with some. The gap
 * counts while it lasts, for up to 12 months after it began. Once rows are back,
 * it counts only for the next month. An account left empty was probably closed.
 */
function silentBanks(loaded: Scan, books: Books, month: string, monthOpen: boolean) {
  const seen = new Map<number, Set<string>>();
  for (const tx of loaded.source.transactions) {
    if (!isNonVoidTransaction(tx) || !tx.accounts_dimensions_id) continue;
    if (!seen.has(tx.accounts_dimensions_id)) seen.set(tx.accounts_dimensions_id, new Set());
    seen.get(tx.accounts_dimensions_id)!.add(monthOf(tx.date));
  }
  const banks = new Set(books.accounts.filter(a => isCashFlowCashAccount(a) && a.id !== CASH_REGISTER).map(a => a.id));
  const accountOf = new Map(books.journals.flatMap(j => (j.postings ?? []).filter(p => !p.is_deleted && p.accounts_dimensions_id)
    .map(p => [p.accounts_dimensions_id!, p.accounts_id] as const)));
  return [...seen].map(([id, active]) => {
    const account = accountOf.get(id), months: string[] = [];
    const end = [...(monthOpen ? [] : [month]), before(month, 1)].find(m => !active.has(m));
    if (account === undefined || !banks.has(account) || !end) return { accounts_dimensions_id: id, months };
    for (let m = end; !active.has(m) && m >= before(month, 12); m = before(m, 1)) months.unshift(m);
    if (![1, 2, 3].every(n => active.has(before(months[0]!, n)))) return { accounts_dimensions_id: id, months: [] };
    const empty = (m: string) => {
      try { return Math.abs(dimensionBalances(books, account, bounds(m).to).get(id) ?? NaN) <= toCents(STATEMENT_BALANCE_TOLERANCE_EUR); }
      catch (error) { unvalued(error); return false; }
    };
    return { accounts_dimensions_id: id, months: months.filter(m => !empty(m)) };
  }).filter(a => a.months.length).sort((a, b) => a.accounts_dimensions_id - b.accounts_dimensions_id);
}

export type MonthOverviewResult = Awaited<ReturnType<typeof loadMonthOverview>>;

export async function loadMonthOverview(api: ApiContext, month: string, enableSales: boolean, read: { handle?: string; interim?: boolean } = {}) {
  const { from, to } = bounds(month);
  const month_open = todayInTallinn() <= to;
  const head = { report: "month_overview" as const, period: { month, from, to, month_open } };
  let loaded: Scan | undefined;
  try { loaded = await loadMonthEndScan(api, month, enableSales, "guided", read.handle, {}, read.interim); }
  catch (error) {
    // A continuation keeps its handle for a later try.
    if (read.handle !== undefined || endsReport(error)) throw error;
    process.stderr.write(`month_overview: month-end lists not read: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  const balance_progress: BalanceProgress | undefined = loaded?.extras.balance_progress;
  if (read.handle !== undefined && balance_progress?.status === "pending") return { ...head, balance_progress, warnings: loaded!.warnings };

  const books: Books = loaded?.source.books ??
    { accounts: await api.readonly.getAccounts(), journals: (await loadJournalsWithOpeningBalance(api, { reportOnly: true })).journals };
  const chart = new Map(books.accounts.map(a => [a.id, a]));
  const previous = before(month, 1), lastYear = before(month, 12);
  const drafts = loaded ? earlierDrafts(loaded.scan)
    : books.journals.filter(j => !j.registered && !j.is_deleted).map(j => ({ kind: "journal" as const, date: j.effective_date }));
  const silent = loaded ? silentBanks(loaded, books, month, month_open) : [];
  // An invoice of another month may be listed because it was paid in this one.
  const missing = loaded?.source.documents ? collectDocumentRows(loaded.source.documents).rows
    .filter(row => row.status === "missing" && monthOf(row.date) === month) : [];
  const negative = negativeCash(books, to);
  const payroll = payrollMarks(books, loaded?.source);
  let bankAccounts: BankAccount[] = [];
  if (silent.length || negative.some(a => a.accounts_dimensions_id)) {
    try { bankAccounts = await api.readonly.getBankAccounts(); }
    catch (error) { if (endsReport(error)) throw error; }
  }
  const named = <T extends { accounts_dimensions_id?: number }>(a: T) => {
    const bank = a.accounts_dimensions_id ? bankAccounts.find(b => b.accounts_dimensions_id === a.accounts_dimensions_id) : undefined;
    return { ...a, ...(bank?.account_name_est && { name: bank.account_name_est,
      ...englishName({ name_est: bank.account_name_est, name_eng: bank.account_name_eng }) }) };
  };
  const questions: OpenQuestion[] = loaded ? openQuestions(loaded, month, enableSales, payroll.isPayee, missing, silent.map(named)) : [{ code: "lists_unread", count: null, affects: ["profit", "cash", "overdue", "unusual_costs", "comparisons"],
    effect: "Tehingute või arvete nimekirja ei saanud lugeda. Mustandeid, alusdokumente ja arveid ei kontrollitud." }];
  if (negative.length) questions.push({ code: "negative_cash", count: negative.length, accounts: negative.map(named), affects: ["cash"],
    effect: "Kontol on raamatupidamises miinus. Mõni laekumine võib olla veel kirjendamata. Kui kontol on arvelduskrediit, siis võib miinus olla õige." });
  const cashNow = await monthCash(api, books, month);
  if (cashNow.reason === undefined && cashNow.mixed) questions.push({ code: "mixed_cash_entries", ...cashNow.mixed, affects: ["cash"],
    effect: "Kandes on raha nii deebetis kui kreeditis ja ka teised kontod. Summa võib olla ülekanne oma kontode vahel. Siis on nii laekumised kui väljamaksed selle võrra väiksemad." });
  const affecting = (area: Area) => questions.filter(q => q.affects.includes(area)).map(q => q.code);
  const settled = (area: Area): Status => month_open || affecting(area).length ? "provisional" : "ok";
  /** Questions that no single month carries still apply to the comparison months. */
  const allMonths = questions.some(q => q.code === "invalid_records" || q.code === "lists_unread");
  const taxMonths = new Set(loaded?.extras.emta_cit_double_expense?.map(f => monthOf(f.emta_date)));
  const openNote = month_open && { reason: "Kuu ei ole lõppenud, summad võivad muutuda." };

  const ledger = profitLoader(api, books);
  const known = (r: ProfitReport) => ({ revenue: r.revenue.total, expenses: r.expenses.total, net_result: r.net_profit });
  function compared<T extends Record<string, number>>(m: string, value: T | Unknown, current: T | undefined, drafts: number, open = false) {
    if ("reason" in value) return { month: m, status: "not_available" as Status, reason: value.reason as string };
    const figures = value as T;
    const silentMonth = silent.some(a => a.months.includes(m));
    return {
      month: m, status: (drafts || allMonths || open || silentMonth ? "provisional" : "ok") as Status, ...figures, ...(drafts && { drafts }), ...(silentMonth && { bank_rows_missing: true as const }),
      ...(m === ledger.first && { note: "Kirjendid algavad sellest kuust, seega võib see olla poolik." }),
      ...(current && !month_open && { change: Object.fromEntries(Object.keys(figures).map(key => [key, difference(current[key]!, figures[key]!)])) }),
    };
  }

  const target = await ledger.read(month);
  const figures = target.reason === undefined ? known(target.report) : undefined;
  const compareProfit = async (m: string) => {
    const value = await ledger.read(m);
    return compared(m, value.reason === undefined ? known(value.report) : value, figures, drafts.filter(d => monthOf(d.date) === m).length, taxMonths.has(m));
  };
  const profit = {
    ...(target.reason === undefined
      ? { status: settled("profit"), ...figures!, ...operatingFigures(target.report, chart), ...openNote }
      : { status: "not_available" as Status, revenue: null, expenses: null, net_result: null, operating_result: null, operating_margin_pct: null, reason: target.reason }),
    compare: { previous_month: await compareProfit(previous), same_month_last_year: await compareProfit(lastYear) },
    open_questions: affecting("profit"),
  };

  const flowNow = cashNow.reason === undefined && cashNow.flow.reason === undefined ? { money_in: cashNow.flow.money_in, money_out: cashNow.flow.money_out } : undefined;
  const compareCash = async (m: string) => {
    const value = await monthCash(api, books, m);
    const flow = value.reason === undefined ? value.flow : value;
    return compared(m, flow.reason === undefined ? { money_in: flow.money_in, money_out: flow.money_out } : flow, flowNow,
      drafts.filter(d => monthOf(d.date) === m && movesCash(d)).length, value.reason === undefined && value.mixed !== undefined);
  };
  const noFlow = { money_in: null, money_out: null, revaluation: null, own_transfers: null };
  const cash = {
    ...(cashNow.reason !== undefined ? { status: "not_available" as Status, opening: null, ...noFlow, closing: null, reason: cashNow.reason } : {
      status: cashNow.flow.reason === undefined ? settled("cash") : "partial" as Status,
      opening: cashNow.opening, ...(cashNow.flow.reason === undefined ? { ...cashNow.flow, ...openNote } : { ...noFlow, reason: cashNow.flow.reason }),
      closing: cashNow.closing, accounts: cashNow.accounts, ...(cashNow.note && { note: cashNow.note }),
    }),
    compare: { previous_month: await compareCash(previous), same_month_last_year: await compareCash(lastYear) },
    open_questions: affecting("cash"),
  };

  const overdueCodes = affecting("overdue");
  const side = (sales: boolean) => {
    const value = overdueSide(loaded, sales, enableSales, payroll.isPayee);
    // Drafts and partners of the other side say nothing about this one.
    const kinds = ["transaction", sales ? "sale_invoice" : "purchase_invoice"];
    const own = overdueCodes.filter(code => code !== "unresolved_partners" && code !== (sales ? "purchase_drafts" : "sale_drafts") &&
      (code !== "earlier_drafts" || drafts.some(d => kinds.includes(d.kind))));
    return value.status === "ok" && own.length ? { ...value, status: "provisional" as Status } : value;
  };
  const overdue = { as_of: loaded?.scan.overdueAsOf ?? (month_open ? todayInTallinn() : to), receivables: side(true), payables: side(false), open_questions: overdueCodes };

  const history: { month: string; report: ProfitReport }[] = [];
  for (let n: number = UNUSUAL_COST.monthsBack; n > 0; n--) {
    const value = await ledger.read(before(month, n));
    if (value.reason === undefined) history.push({ month: before(month, n), report: value.report });
  }
  const noCosts = { count: null, items: null };
  const unusual_costs = target.reason !== undefined ? { status: "not_available" as Status, ...noCosts, reason: target.reason }
    : history.length < UNUSUAL_COST.minMonths ? { status: "not_available" as Status, ...noCosts,
      reason: `Võrdluseks sobivaid kuid on ${history.length}, vaja on vähemalt ${UNUSUAL_COST.minMonths}.` }
    : (() => {
      const { rule, items } = unusualCosts(target.report, history, chart);
      const entries = costEntries(books, loaded?.source, payroll, missing, month);
      return {
        status: settled("unusual_costs"), ...openNote, rule,
        compared_months: { from: history[0]!.month, to: history.at(-1)!.month, count: history.length },
        count: items.length, items: items.slice(0, UNUSUAL_COST.shown).map(item => ({ ...item, entries: entries(item.account_id) })),
        open_questions: affecting("unusual_costs"),
      };
    })();

  return {
    ...head, currency: "EUR" as const, profit, cash, overdue, unusual_costs, open_questions: questions,
    not_covered: [
      "Panga tegelikku saldot ei võrreldud. Lõppsaldo tuleb pearaamatust.",
      "Rahavoos on ainult kontod 10xx. Muul kontol, näiteks 1120, hoitav investeerimiskonto raha seal ei ole.",
      "Kui varasema kuu makse kanne tühistati selles kuus, siis paistab see siin laekumisena, kuigi pangas raha ei liikunud.",
      "Kirjendamata arveid ja tehinguid ülevaade ei näe.",
      "Tähtaja ületanud arveid ei võrrelda varasema kuuga.",
      "Kui valuutakontode kuulõpu ümberhindlus on tegemata, siis ülevaade seda ei märka.",
      ...(enableSales ? [] : ["Müügiarveid, ka kinnitamata müügiarveid, ei loetud, sest müügi tööriistad on välja lülitatud."]),
    ],
    sources: {
      profit: `run_accounting_report report=profit_and_loss date_from=${from} date_to=${to} detail=full`,
      cash: `run_accounting_report report=trial_balance date_from=${from} date_to=${to} detail=full; balance_sheet date_to=${addUtcDays(from, -1)} and ${to}. ` +
        "Turnover there can be higher: own_transfers are in it, and so are entries reversed in the same month, which money_in and money_out leave out",
      overdue: `run_accounting_report report=month_end month=${month} detail=full`,
      unusual_costs: "profit_and_loss of each compared month, line of the account",
    },
    ...(balance_progress && { balance_progress }),
    warnings: loaded?.warnings ?? [],
  };
}
