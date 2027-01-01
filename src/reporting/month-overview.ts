import { EurValuationError, listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { positiveEurAmount } from "../banking/eur-amount-proof.js";
import { payrollLiabilityCandidates, resolvePayrollLiability, salaryPaymentEvidence } from "../banking/salary-payment.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { addUtcDays, getMonthLastDay } from "../date-utils.js";
import { shiftMonths } from "../financial-period.js";
import { todayInTallinn } from "../local-date.js";
import { fromCents, toCents, type Cents } from "../money-cents.js";
import { eurGross, roundTo, signedByInvoiceType } from "../money.js";
import { isOpeningBalanceJournal, loadJournalsWithOpeningBalance } from "../opening-balance-journal.js";
import {
  buildMonthEndDueList, closingJournalTest, computeAllBalances, computeProfitAndLossReport, loadMonthEndScan, sumCategory,
} from "../tools/financial-statements.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { isNonVoidTransaction, isProjectTransaction } from "../transaction-status.js";
import type { Account, BankAccount, Journal, PurchaseInvoice, SaleInvoice } from "../types/api.js";
import { isCashFlowCashAccount } from "./annual-cash-flow.js";
import { endsReport, type BalanceProgress } from "./invoice-cutoff.js";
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

type Status = "ok" | "provisional" | "partial" | "pending" | "not_available" | "not_checked";
type Area = "profit" | "cash" | "overdue" | "unusual_costs" | "comparisons";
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
  accounts?: { accounts_dimensions_id: number; name?: string }[];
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

/** Accounts 8000–8999: financial items and income tax, as in the annual report. */
const outsideBusiness = (id: number) => id >= 8000 && id <= 8999;

/** Signed cents of report lines: a contra account reduces its own side. */
function lineCents(items: ProfitReport["expenses"]["items"], accounts: Map<number, Account>, normal: "D" | "C") {
  return items.map(({ id, name, amount }) => ({ id, name, cents: (accounts.get(id)?.balance_type === normal ? 1 : -1) * toCents(amount) }));
}

export function operatingFigures(report: ProfitReport, accounts: Map<number, Account>) {
  const sum = (items: ProfitReport["expenses"]["items"], normal: "D" | "C") =>
    lineCents(items, accounts, normal).reduce((cents, line) => cents + (outsideBusiness(line.id) ? 0 : line.cents), 0);
  const revenue = sum(report.revenue.items, "C");
  const result = revenue - sum(report.expenses.items, "D");
  return {
    operating_result: euros(result),
    operating_margin_pct: revenue > 0 ? roundTo(100 * result / revenue, 1) || 0 : null,
    ...(revenue <= 0 && { operating_margin_reason: "Äritulu ei ole, seega ei saa protsenti arvutada." }),
  };
}

interface CashFlow { opening: number; closing: number; accounts: number[]; note?: string;
  flow: Known<{ money_in: number; money_out: number; own_transfers: number; revaluation: number }> | Unknown }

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
    const sums = { in: 0, out: 0, own: 0, revaluation: 0, debit: 0, credit: 0 };
    let entries = 0, openingEntry = false;
    for (const j of books.journals) {
      if (!live(j) || j.effective_date < from || j.effective_date > to) continue;
      const postings = (j.postings ?? []).filter(p => !p.is_deleted && (p.type === "D" || p.type === "C") && cash.has(p.accounts_id))
        .map(p => ({ debit: p.type === "D", nominal: p.amount, cents: toCents(verifiedPostingEurAmount(p, j)) })).filter(p => p.cents);
      const debit = postings.reduce((sum, p) => sum + (p.debit ? p.cents : 0), 0);
      const credit = postings.reduce((sum, p) => sum + (p.debit ? 0 : p.cents), 0);
      sums.debit += debit;
      sums.credit += credit;
      if (isOpeningBalanceJournal(j)) {
        // A starting position is no receipt.
        opening = (opening + debit - credit) as Cents;
        openingEntry = true;
        continue;
      }
      entries++;
      if (postings.length && postings.every(p => p.nominal === 0)) {
        sums.revaluation += debit - credit;
        continue;
      }
      const own = Math.min(debit, credit);
      sums.own += own;
      sums.in += debit - own;
      sums.out += credit - own;
    }
    const side = (key: "debit_total" | "credit_total") => turnover.reduce((sum, b) => sum + toCents(b[key]), 0);
    const agrees = opening + sums.in - sums.out + sums.revaluation === closing &&
      sums.debit === side("debit_total") && sums.credit === side("credit_total");
    const earlier = start.length > 0;
    return {
      opening: euros(opening), closing: euros(closing), accounts: end.map(b => b.account_id),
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
      account_id: id, account: name, amount: euros(cents), highest_before: euros(highest), highest_month: month, above: euros(above),
      reason: `Konto „${name}” kulu oli ${euros(cents).toFixed(2)} EUR. ` + (month
        ? `Seni suurim kuu oli ${month}, ${euros(highest).toFixed(2)} EUR.` : "Võrreldud kuudes sellel kontol kulu ei olnud."),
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

/** The largest entries behind a cost, with a name only when it cannot be a payroll recipient. */
function costEntries(books: Books, source: Scan["source"] | undefined, documents: Scan["extras"]["document_review"], month: string) {
  const { from, to } = bounds(month);
  const isClosing = closingJournalTest(books.accounts);
  const journals = new Map(books.journals.filter(j => live(j) && j.effective_date >= from && j.effective_date <= to && !isClosing(j)).map(j => [j.id!, j]));
  const payrollCosts = payrollAccountIds(books);
  for (const a of books.accounts) if (/puhkus|päevaraha|töötaja|töövõtja/i.test(a.name_est)) payrollCosts.add(a.id);
  const payrollDebts = payrollLiabilityCandidates(resolvePayrollLiability(books.accounts));
  const purchases = new Map(source?.purchases.map(p => [p.id, p]));
  const byJournal = new Map(source?.purchases.filter(p => !p.is_deleted).flatMap(p => (p.journals ?? []).map(id => [id, p] as const)));
  const transactions = new Map(source?.transactions.map(t => [t.id, t]));
  const missing = new Set(documents?.items.filter(row => row.status === "missing").map(row => row.kind + "/" + row.id));
  return (accountId: number) => {
    const sums = new Map<number, number>();
    for (const row of listAccountDimensionPostings([...journals.values()], accountId)) {
      sums.set(row.journal_id, (sums.get(row.journal_id) ?? 0) + (row.type === "D" ? 1 : -1) * toCents(row.amount));
    }
    return [...sums].filter(([, cents]) => cents > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, UNUSUAL_COST.entries).map(([id, cents]) => {
      const j = journals.get(id)!;
      const invoice = j.operation_type !== "PURCHASE_INVOICE" ? undefined
        : j.operations_id != null ? purchases.get(j.operations_id) : byJournal.get(id);
      const payment = j.operation_type === "TRANSACTION" ? transactions.get(j.operations_id) : undefined;
      const payroll = payrollCosts.has(accountId) || j.postings.some(p => !p.is_deleted && payrollDebts.includes(p.accounts_id)) ||
        (payment && salaryPaymentEvidence(payment).explicitSalary);
      const who = payroll ? undefined : invoice?.client_name || payment?.bank_account_name || undefined;
      const document = invoice ? "purchase_invoice/" + invoice.id : payment ? "transaction/" + payment.id : "journal/" + id;
      return {
        journal_id: id, date: j.effective_date, amount: euros(cents),
        ...(invoice && { purchase_invoice_id: invoice.id! }), ...(payment && { transaction_id: payment.id! }),
        ...(who && { who }), ...(missing.has(document) && { document: "missing" as const }),
      };
    });
  };
}

function overdueSide(loaded: Scan | undefined, sales: boolean, enableSales: boolean) {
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
  return {
    status: (partial ? "partial" : scan.monthOpen ? "provisional" : "ok") as Status,
    total: partial ? null : list.total,
    ...(partial && { known_part: list.total }),
    count: list.count - noEuro,
    ...(partners > 0 && { unresolved: { partners, invoices: side!.unverified.count, face_value: side!.unverified.face_value_eur } }),
    ...(noEuro > 0 && { without_eur_value: noEuro }),
    ...(partners > 0 ? { reason: `Arvete ja maksete seos on lahtine ${partners} partneril. face_value on nende kõigi arvete kogusumma, ka tasutud arved.` }
      : noEuro > 0 ? { reason: `${noEuro} välisvaluutas arvel puudub summa eurodes.` }
      : scan.monthOpen && { reason: `Kuu ei ole lõppenud. Kasutatud on ${scan.overdueAsOf} makseseisu ja osaliselt tasutud arved on täissummas.` }),
    largest: list.items.filter(row => !row.excluded_from_eur_totals).sort((a, b) => b.gross - a.gross || a.id - b.id).slice(0, LARGEST_OVERDUE).map(row => ({
      invoice_id: row.id, ...(row.client && { who: row.client }), open: row.gross, due_date: row.due_date, days_overdue: row.days_overdue!,
      ...(side && current.get(row.id)?.payment_status === "PAID" && { paid_later: true as const }),
    })),
  };
}

/** Everything known that could still change a figure. */
function openQuestions(loaded: Scan, month: string, enableSales: boolean, drafts: (month: string) => number, silentBanks: OpenQuestion["accounts"]) {
  const { scan, extras } = loaded;
  const list: OpenQuestion[] = [];
  const ask = (code: string, count: number | null, affects: Area[], effect: string, more: Partial<OpenQuestion> = {}) => {
    if (count !== 0) list.push({ code, count, ...more, affects, effect });
  };
  const gross = (rows: readonly (SaleInvoice | PurchaseInvoice)[]) => total(rows.map(inv => {
    if (inv.gross_price == null && inv.base_gross_price == null) return null;
    const eur = eurGross(inv);
    return eur === undefined ? null : "sale_invoice_type" in inv ? signedByInvoiceType(eur, inv) : eur;
  }));
  ask("purchase_drafts", scan.unconfirmedPurchases.length, ["profit", "overdue", "unusual_costs"],
    "Kinnitamata ostuarved ei ole kuludes ega võlgades. Kulud võivad suureneda ja kasum väheneda.", { gross: gross(scan.unconfirmedPurchases) });
  ask("sale_drafts", scan.unconfirmedSales.length, ["profit", "overdue"],
    "Kinnitamata müügiarved ei ole tuludes ega nõuetes. Tulud ja kasum võivad suureneda.", { gross: gross(scan.unconfirmedSales) });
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
  const inWindow = Array.from({ length: UNUSUAL_COST.monthsBack }, (_, i) => drafts(before(month, i + 1))).some(Boolean);
  const dates = [older?.oldest_date, scan.earlierUnconfirmedJournalsInYear[0]?.effective_date, scan.earlierDrafts[0]?.date].filter(d => d !== undefined).sort();
  ask("earlier_drafts", scan.earlierUnconfirmedJournalsInYear.length + scan.earlierDrafts.length + (older?.count ?? 0),
    [...(inWindow ? ["comparisons", "unusual_costs"] as const : []), "cash", "overdue"],
    "Varasemate kuude mustandid võivad muuta võrdluskuid, raha algsaldot ja tähtaja ületanud arveid.", { oldest_date: dates[0] });
  const docs = extras.document_review;
  const missing = docs?.items.filter(row => row.status === "missing") ?? [];
  if (!docs || (!docs.complete && !docs.counts.missing)) {
    ask("missing_documents", null, ["profit", "unusual_costs"], docs ? "Alusdokumentide kontroll ei olnud täielik." : "Alusdokumente ei ole veel kontrollitud.");
  } else {
    ask("missing_documents", docs.counts.missing, ["profit", "unusual_costs"],
      "Kulud on kirjendatud, aga alusdokument puudub. Kulu suurus ja sisu vajavad kinnitust." + (docs.complete ? "" : " Kontroll ei olnud täielik."),
      { amount: missing.length === docs.counts.missing ? total(missing.map(row => row.eur)) : null });
  }
  ask("uncertain_documents", docs?.counts.uncertain ?? 0, ["profit"], "Kirje ja alusdokumendi seos vajab ülevaatamist.");
  const sides = [loaded.source.payables, ...(enableSales ? [loaded.source.receivables] : [])];
  const unresolved = sides.reduce((sum, side) => sum + (side?.summary.unresolved_partners ?? 0), 0);
  ask("unresolved_partners", unresolved, ["overdue"], "Nende partnerite arvete ja maksete seos on lahtine. Arvete kogusumma sisaldab ka tasutud arveid.", {
    invoices: sides.reduce((sum, side) => sum + (side?.unverified.count ?? 0), 0),
    face_value: total(sides.map(side => side ? side.unverified.face_value_eur : 0)),
  });
  ask("bank_rows_missing", silentBanks?.length ?? 0, ["profit", "cash", "overdue", "unusual_costs"],
    "Kahel eelmisel kuul oli sellel pangakontol ridu, sel kuul ei ole. Väljavõte võib olla importimata.", { accounts: silentBanks });
  const tax = extras.emta_cit_double_expense ?? [];
  ask("dividend_tax", tax.length, [tax.some(f => monthOf(f.emta_date) === month) ? "profit" : "comparisons"],
    "Dividendi tulumaks võib olla kuludes kaks korda.");
  ask("invalid_records", extras.invalid_records?.count ?? 0, ["profit", "cash", "overdue", "unusual_costs", "comparisons"],
    "Vigase kuupäeva, oleku või ID-ga kirjed võivad summadest puududa.");
  return list;
}

/** Bank accounts with rows in both previous months and none in this one. */
function silentDimensions(loaded: Scan, month: string): number[] {
  const seen = new Map<number, Set<string>>();
  for (const tx of loaded.source.transactions) {
    if (!isNonVoidTransaction(tx) || !tx.accounts_dimensions_id) continue;
    if (!seen.has(tx.accounts_dimensions_id)) seen.set(tx.accounts_dimensions_id, new Set());
    seen.get(tx.accounts_dimensions_id)!.add(monthOf(tx.date));
  }
  return [...seen].filter(([, months]) => !months.has(month) && months.has(before(month, 1)) && months.has(before(month, 2)))
    .map(([id]) => id).sort((a, b) => a - b);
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
  const draftDates = {
    journals: books.journals.filter(j => !j.registered && !j.is_deleted).map(j => j.effective_date),
    bank: loaded?.source.transactions.filter(isProjectTransaction).map(tx => tx.date) ?? [],
    invoices: [...loaded?.source.sales ?? [], ...loaded?.source.purchases ?? []].filter(i => i.status === "PROJECT" && !i.is_deleted).map(i => i.journal_date),
  };
  const draftsIn = (m: string, invoices = true) =>
    [...draftDates.journals, ...draftDates.bank, ...(invoices ? draftDates.invoices : [])].filter(date => date?.startsWith(m)).length;

  const silent = loaded && !month_open ? silentDimensions(loaded, month) : [];
  let bankAccounts: BankAccount[] = [];
  if (silent.length) {
    try { bankAccounts = await api.readonly.getBankAccounts(); }
    catch (error) { if (endsReport(error)) throw error; }
  }
  const questions = loaded ? openQuestions(loaded, month, enableSales, draftsIn, silent.map(id => {
    const name = bankAccounts.find(b => b.accounts_dimensions_id === id)?.account_name_est;
    return { accounts_dimensions_id: id, ...(name && { name }) };
  })) : [{ code: "lists_unread", count: null, affects: ["profit", "cash", "overdue", "unusual_costs", "comparisons"],
    effect: "Tehingute või arvete nimekirja ei saanud lugeda. Mustandeid, alusdokumente ja arveid ei kontrollitud." } satisfies OpenQuestion];
  const affecting = (area: Area) => questions.filter(q => q.affects.includes(area)).map(q => q.code);
  const settled = (area: Area): Status => month_open || affecting(area).length ? "provisional" : "ok";
  /** Questions that no single month carries still apply to the comparison months. */
  const allMonths = questions.some(q => q.code === "invalid_records" || q.code === "lists_unread");
  const openNote = month_open && { reason: "Kuu ei ole lõppenud, summad võivad muutuda." };

  const ledger = profitLoader(api, books);
  const known = (r: ProfitReport) => ({ revenue: r.revenue.total, expenses: r.expenses.total, net_result: r.net_profit });
  function compared<T extends Record<string, number>>(m: string, value: T | Unknown, current: T | undefined, drafts: number) {
    if ("reason" in value) return { month: m, status: "not_available" as Status, reason: value.reason as string };
    const figures = value as T;
    return {
      month: m, status: (drafts || allMonths ? "provisional" : "ok") as Status, ...figures, ...(drafts && { drafts }),
      ...(m === ledger.first && { note: "Kirjendid algavad sellest kuust, seega võib see olla poolik." }),
      ...(current && !month_open && { change: Object.fromEntries(Object.keys(figures).map(key => [key, difference(current[key]!, figures[key]!)])) }),
    };
  }

  const target = await ledger.read(month);
  const figures = target.reason === undefined ? known(target.report) : undefined;
  const compareProfit = async (m: string) => {
    const value = await ledger.read(m);
    return compared(m, value.reason === undefined ? known(value.report) : value, figures, draftsIn(m));
  };
  const profit = {
    ...(target.reason === undefined
      ? { status: settled("profit"), ...figures!, ...operatingFigures(target.report, chart), ...openNote }
      : { status: "not_available" as Status, revenue: null, expenses: null, net_result: null, operating_result: null, operating_margin_pct: null, reason: target.reason }),
    compare: { previous_month: await compareProfit(previous), same_month_last_year: await compareProfit(lastYear) },
    open_questions: affecting("profit"),
  };

  const cashNow = await monthCash(api, books, month);
  const flowNow = cashNow.reason === undefined && cashNow.flow.reason === undefined ? { money_in: cashNow.flow.money_in, money_out: cashNow.flow.money_out } : undefined;
  const compareCash = async (m: string) => {
    const value = await monthCash(api, books, m);
    const flow = value.reason === undefined ? value.flow : value;
    return compared(m, flow.reason === undefined ? { money_in: flow.money_in, money_out: flow.money_out } : flow, flowNow, draftsIn(m, false));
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
    const value = overdueSide(loaded, sales, enableSales);
    // Drafts and partners of the other side say nothing about this one.
    const own = overdueCodes.filter(code => code !== "unresolved_partners" && code !== (sales ? "purchase_drafts" : "sale_drafts"));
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
      const entries = costEntries(books, loaded?.source, loaded?.extras.document_review, month);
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
      "Investeerimiskontode raha ei ole rahavoos.",
      "Kirjendamata arveid ja tehinguid ülevaade ei näe.",
      "Tähtaja ületanud arveid ei võrrelda varasema kuuga.",
      ...(enableSales ? [] : ["Müügiarveid, ka kinnitamata müügiarveid, ei loetud, sest müügi tööriistad on välja lülitatud."]),
    ],
    sources: {
      profit: `run_accounting_report report=profit_and_loss date_from=${from} date_to=${to} detail=full`,
      cash: `run_accounting_report report=trial_balance date_from=${from} date_to=${to} detail=full; balance_sheet date_to=${addUtcDays(from, -1)} and ${to}`,
      overdue: `run_accounting_report report=month_end month=${month} detail=full`,
      unusual_costs: "profit_and_loss of each compared month, line of the account",
    },
    ...(balance_progress && { balance_progress }),
    warnings: loaded?.warnings ?? [],
  };
}
