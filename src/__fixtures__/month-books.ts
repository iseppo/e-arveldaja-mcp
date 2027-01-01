import type { Account, BankAccount, Journal, Posting, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import { makeAccount, makeJournal, makePosting } from "./accounting.js";

/** Invented books for the month overview: every booking adds the same records e-arveldaja would. */
export const LAST = "2022-11";
export const MONTHS = Array.from({ length: 14 }, (_, i) => `${i < 3 ? 2021 : 2022}-${String((i + 9) % 12 + 1).padStart(2, "0")}`);
const cents = (n: number) => Math.round(n * 100) / 100;

export function monthBooks() {
  const accounts: Account[] = [
    makeAccount(1020, "D", "Varad", "Pank"), makeAccount(1025, "D", "Varad", "Teine pank"), makeAccount(1030, "D", "Varad", "Dollarikonto"),
    makeAccount(1120, "D", "Varad", "Investeerimiskonto"), makeAccount(1210, "D", "Varad", "Nõuded ostjate vastu"),
    makeAccount(1510, "D", "Varad", "Sisendkäibemaks"), makeAccount(2110, "C", "Kohustused", "Võlad tarnijatele"),
    makeAccount(2510, "C", "Kohustused", "Käibemaks"), makeAccount(2520, "C", "Kohustused", "Maksuvõlad"), makeAccount(2610, "C", "Kohustused", "Võlad töövõtjatele"),
    makeAccount(2900, "C", "Omakapital", "Osakapital"), makeAccount(2960, "C", "Omakapital", "Jaotamata kasum"), makeAccount(2970, "C", "Omakapital", "Aruandeaasta kasum"),
    makeAccount(3100, "C", "Tulud", "Müügitulu"), makeAccount(3190, "D", "Tulud", "Antud hinnaalandused"),
    makeAccount(4000, "D", "Kulud", "Kaubakulu"), makeAccount(4090, "C", "Kulud", "Saadud hinnaalandused"),
    makeAccount(5200, "D", "Kulud", "Kontorikulud"), makeAccount(5230, "D", "Kulud", "Reklaamikulud"), makeAccount(5300, "D", "Kulud", "Palgakulu"), makeAccount(5310, "D", "Kulud", "Sotsiaalmaks"),
    makeAccount(5540, "D", "Kulud", "Isikliku auto kasutamise kompensatsioon"), makeAccount(5830, "D", "Kulud", "Tulumaks"), makeAccount(5900, "D", "Kulud", "Panga teenustasud"),
    makeAccount(8500, "C", "Tulud", "Valuutakursi kasum"), makeAccount(8600, "D", "Kulud", "Intressikulu"),
    makeAccount(9000, "D", "Kulud", "Arvestuslik koondtulemus"),
  ];
  const journals: Journal[] = [], transactions: Transaction[] = [], sales: SaleInvoice[] = [], purchases: PurchaseInvoice[] = [];
  const bankAccounts: BankAccount[] = [{ account_name_est: "Põhikonto", account_no: "1", accounts_dimensions_id: 1 },
    { account_name_est: "Teine konto", account_no: "2", accounts_dimensions_id: 2 }];
  let id = 1000, posting = 1;
  const own = (account: number) => account === 1020 ? { accounts_dimensions_id: 1 } : {};
  const d = (account: number, amount: number, base?: number) => makePosting(account, "D", amount, base, own(account));
  const c = (account: number, amount: number, base?: number) => makePosting(account, "C", amount, base, own(account));
  function entry(date: string, postings: Posting[], more: Partial<Journal> = {}) {
    const j = makeJournal(date, postings.map(p => ({ ...p, id: posting++ })), { id: ++id, operation_type: "ENTRY", base_document_files_id: more.operation_type ? null : 1, ...more });
    journals.push(j);
    return j;
  }
  function sale(date: string, net: number, client = 11, more: Partial<SaleInvoice> = {}) {
    const inv = { id: ++id, sale_invoice_type: "INVOICE", clients_id: client, client_name: "Klient " + client, number: "M" + id, number_suffix: String(id),
      create_date: date, journal_date: date, term_days: 10, status: "CONFIRMED", payment_status: "NOT_PAID", gross_price: cents(net * 1.2), net_price: net,
      cl_currencies_id: "EUR", cl_templates_id: 1, cl_countries_id: "EST", receivable_accounts_id: 1210, ...more } as SaleInvoice;
    sales.push(inv);
    if (inv.status === "CONFIRMED") entry(date, [d(1210, inv.gross_price!), c(3100, net), c(2510, cents(inv.gross_price! - net))],
      { operation_type: "SALE_INVOICE", operations_id: inv.id, clients_id: client });
    return inv;
  }
  function purchase(date: string, account: number, net: number, client = 21, more: Partial<PurchaseInvoice> = {}) {
    const inv = { id: ++id, clients_id: client, client_name: "Tarnija " + client, number: "O" + id, create_date: date, journal_date: date, term_days: 10,
      status: "CONFIRMED", payment_status: "NOT_PAID", gross_price: cents(net * 1.2), net_price: net, cl_currencies_id: "EUR", liability_accounts_id: 2110,
      base_document_files_id: 1, ...more } as PurchaseInvoice;
    purchases.push(inv);
    if (inv.status === "CONFIRMED") entry(date, [d(account, net), d(1510, cents(inv.gross_price! - net)), c(2110, inv.gross_price!)],
      { operation_type: "PURCHASE_INVOICE", operations_id: inv.id, clients_id: client });
    return inv;
  }
  function row(date: string, direction: "D" | "C", amount: number, other: Posting[] | undefined, more: Partial<Transaction> = {}) {
    const wise = ++id;
    const tx = { id: wise, date, amount, type: direction, status: other ? "CONFIRMED" : "PROJECT", cl_currencies_id: "EUR", accounts_dimensions_id: 1, clients_id: null,
      description: `WISE:${wise} [source_direction=${direction === "D" ? "IN" : "OUT"}]`, uploaded_files_id: 1, ...more } as Transaction;
    transactions.push(tx);
    if (other) entry(date, [{ ...(direction === "D" ? d : c)(1020, amount), accounts_dimensions_id: tx.accounts_dimensions_id }, ...other],
      { operation_type: "TRANSACTION", operations_id: tx.id, clients_id: tx.clients_id });
    return tx;
  }
  /** Pays an invoice in full. The link is only in the detail of the bank row, as in e-arveldaja. */
  function pay(date: string, inv: SaleInvoice | PurchaseInvoice) {
    const isSale = "sale_invoice_type" in inv, amount = inv.gross_price!;
    inv.payment_status = "PAID";
    const account = isSale ? 1210 : 2110;
    const tx = row(date, isSale ? "D" : "C", amount, [isSale ? c(account, amount) : d(account, amount)], { clients_id: inv.clients_id, bank_account_name: inv.client_name, uploaded_files_id: null,
      items: [{ amount, accounts_id: account, relation_table: isSale ? "sale_invoices" : "purchase_invoices", relation_id: inv.id }] as Transaction["items"] });
    inv.transactions = [tx.id!];
    return tx;
  }
  entry("2021-10-01", [d(1020, 12_000), c(2900, 12_000)], { operation_type: "INITIAL" });
  return { accounts, journals, transactions, sales, purchases, bankAccounts, d, c, entry, sale, purchase, row, pay };
}
export type MonthBooks = ReturnType<typeof monthBooks>;

/** What every company has each month without an attached file: salary, its taxes and the bank fee. */
function ordinaryMonth(b: MonthBooks, m: string) {
  const plain = { uploaded_files_id: null };
  b.entry(m + "-28", [b.d(5300, 1200), b.d(5310, 396), b.c(2610, 900), b.c(2520, 696)], { title: "Palk Mari Maasikas", base_document_files_id: null });
  b.row(m + "-10", "C", 696, [b.d(2520, 696)], { ...plain, bank_account_name: "Maksu- ja Tolliamet" });
  b.row(m + "-26", "C", 900, [b.d(2610, 900)], { ...plain, bank_account_name: "Mari Maasikas", description: "WISE:S" + m + " palk [source_direction=OUT]" });
  b.row(m + "-27", "C", 7.5, [b.d(5900, 7.5)], { ...plain, bank_account_name: "Näidis Pank", description: "kuutasu" });
}
/** Steady service company. One customer paid late, one advertising cost stands out in the last month. */
export function serviceCompany() {
  const b = monthBooks();
  MONTHS.forEach((m, i) => {
    const inv = b.sale(m + "-03", 5000 + 137.35 * i);
    if (m !== LAST) b.pay(m + "-20", inv);
    b.pay(m + "-17", b.purchase(m + "-05", 5200, 800.1 + i));
    b.pay(m + "-25", b.purchase(m + "-06", 5230, m === LAST ? 1900 : 300.55 + i, 22));
    b.row(m + "-26", "C", 41.15, [b.d(5200, 41.15)], { bank_account_name: "Kontoripood" });
    ordinaryMonth(b, m);
  });
  b.pay("2022-12-03", b.sales.at(-1)!);
  return b;
}
/** Staff and stock: payroll entries, discounts on contra accounts and an own transfer with a fee. */
export function stockCompany() {
  const b = monthBooks();
  MONTHS.forEach((m, i) => {
    const inv = b.sale(m + "-04", 9000 + 211.11 * i, 12);
    b.entry(m + "-04", [b.d(3190, 120.5), b.c(1020, 120.5)]);
    b.pay(m + "-21", inv);
    const goods = b.purchase(m + "-07", 4000, 3100.4 + i, 23);
    if (m !== "2022-09") b.pay(m + "-22", goods);
    b.entry(m + "-08", [b.d(1020, 55.25), b.c(4090, 55.25)]);
    b.entry(m + "-28", [b.d(5300, m === LAST ? 4400 : 2600), b.c(2610, m === LAST ? 4400 : 2600)], { title: "Palk Mari Maasikas" });
    b.row(m + "-26", "C", 2600, [b.d(2610, 2600)], { bank_account_name: "Mari Maasikas", description: "WISE:S" + m + " palk [source_direction=OUT]" });
    b.entry(m + "-15", [b.d(1025, 97), b.d(5200, 3), b.c(1020, 100)]);
  });
  return b;
}
/** Invests through a broker and holds dollars that are revalued at month-end. */
export function investingCompany() {
  const b = monthBooks();
  MONTHS.forEach((m, i) => {
    b.pay(m + "-19", b.sale(m + "-02", 2500 + 10 * i, 13));
    b.entry(m + "-10", [b.d(1030, 110, 100), b.c(1020, 100)], { cl_currencies_id: "USD" });
    b.journals.at(-1)!.postings[1]!.cl_currencies_id = "EUR";
    b.entry(m + "-11", [b.d(1120, 400), b.c(1020, 400)]);
    b.entry(m + "-27", [b.d(8600, 12.3), b.c(1020, 12.3)]);
    const up = 1.37 + i;
    b.entry(m + "-28", [{ ...b.d(1030, 0, up), cl_currencies_id: "USD" }, b.c(8500, up)]);
  });
  return b;
}
