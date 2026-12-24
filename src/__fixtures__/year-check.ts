import type { YearLedger } from "../reporting/year-check/types.js";
import { makeAccount, makeJournal, makePosting } from "./accounting.js";
import type { Journal, SaleInvoice } from "../types/api.js";

export function account(id: number, name: string, type: string, balance = ["Varad", "Kulud"].includes(type) ? "D" : "C") {
  return makeAccount(id, balance, type, name);
}

export function ledger(overrides: Partial<YearLedger> = {}): YearLedger {
  const year = overrides.year ?? 2032;
  const period = overrides.period ?? { from: year + "-01-01", to: year + "-12-31", source: "calendar" };
  const asOf = overrides.asOf ?? (year + 1) + "-06-30";
  return {
    year, period, asOf, end: asOf < period.to ? asOf : period.to,
    legalForm: "OU", accounts: [], journals: [], dimensions: [], sales: [], purchases: [],
    clients: [], transactions: [], ...overrides,
  };
}

export function capitalLedger(variant: "clean" | "planted" | "look-alike") {
  const opening = makeJournal("2032-01-01", [
    makePosting(81001, "D", 637), makePosting(81002, "C", 637),
  ], { id: 71001, operation_type: "INITIAL" });
  const loss = makeJournal("2032-03-19", [
    makePosting(81004, "D", 318.51), makePosting(81001, "C", 318.51),
  ], { id: 71002 });
  const reversal = makeJournal(loss.effective_date, [
    makePosting(81004, "C", 318.51), makePosting(81001, "D", 318.51),
  ], { id: 71003, parent_id: loss.id });
  return ledger({
    accounts: [
      account(81001, "Pank", "Varad"), account(81002, "Osakapital", "Omakapital"),
      account(81003, "Sissemaksmata osakapital", "Omakapital", "D"), account(81004, "Muud kulud", "Kulud"),
    ],
    journals: variant === "clean" ? [opening] : variant === "planted" ? [opening, loss] : [opening, loss, reversal],
  });
}

/** One complete chart shared by the checks. The look-alike contains
 * the same apparent problems, then supplies the correcting evidence. */
export function yearScenario(variant: "clean" | "planted" | "look-alike"): YearLedger {
  const data = capitalLedger("clean");
  data.vatHistory = [{ from: data.period.from, to: data.period.to, status: "full" }];
  data.accounts.push(
    account(81005, "Nõuded ostjate vastu", "Varad"), account(81006, "Müügitulu", "Tulud"),
    account(81007, "Arvestuslik koondtulemus", "Kulud"), account(81008, "Aruandeaasta kasum", "Omakapital"),
    account(81009, "Jaotamata kasum", "Omakapital"), account(81010, "Dividendivõlad", "Kohustused"),
  );
  const date = variant === "clean" ? "2032-12-19" : "2032-02-13";
  const invoice: SaleInvoice = {
    id: 73380, clients_id: 71081, sale_invoice_type: "INVOICE", cl_templates_id: 41, cl_countries_id: "EST",
    number_suffix: "M441", create_date: date, journal_date: date, term_days: 14, show_client_balance: false,
    status: "CONFIRMED", payment_status: "NOT_PAID", gross_price: 163.52, cl_currencies_id: "EUR", receivable_accounts_id: 81005,
  };
  const post = (date: string, dr: number, cr: number, amount: number, extra: Partial<Journal> = {}) =>
    data.journals.push(makeJournal(date, [makePosting(dr, "D", amount), makePosting(cr, "C", amount)],
      { id: 71100 + data.journals.length, ...extra }));
  const source = { clients_id: invoice.clients_id, operation_type: "SALE_INVOICE" };
  data.sales = [invoice];
  post(date, 81005, 81006, 163.52, { ...source, operations_id: invoice.id });
  if (variant !== "clean") {
    if (variant === "planted") data.journals[0]!.postings[0]!.accounts_id = 81003;
    post("2032-03-08", 81009, 81010, 87.62);
  }
  if (variant === "look-alike") {
    post("2032-03-12", 81010, 81009, 87.62);
    invoice.payment_status = "PAID";
    data.sales.push({ ...invoice, id: 73381, create_date: "2032-04-09", journal_date: "2032-04-09",
      sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: invoice.id, gross_price: -163.52 });
    post("2032-04-09", 81006, 81005, 163.52, { ...source, operations_id: 73381 });
  } else {
    if (variant === "clean") {
      data.clients = [{ id: 71082, name: "Näidistarnija", is_client: false, is_supplier: true, is_member: false,
        cl_code_country: "EST", send_invoice_to_email: false, send_invoice_to_accounting_email: false }];
      data.accounts.push(account(81011, "Võlad tarnijatele", "Kohustused"), account(81012, "Materjal", "Varad"));
      data.purchases = [{
        id: 73382, clients_id: 71082, client_name: "Näidistarnija", number: "M442",
        create_date: date, journal_date: date, term_days: 7, status: "CONFIRMED", payment_status: "PAID",
        gross_price: 27.18, cl_currencies_id: "EUR", liability_accounts_id: 81011,
      }];
      data.transactions = [{ id: 73383, date, clients_id: 71082, status: "CONFIRMED", type: "C",
        accounts_id: 81001, accounts_dimensions_id: 81222, cl_currencies_id: "EUR", amount: 27.18 }];
      post(date, 81012, 81011, 27.18, { clients_id: 71082, operation_type: "PURCHASE_INVOICE", operations_id: 73382 });
      post(date, 81011, 81001, 27.18, { clients_id: 71082, operation_type: "TRANSACTION", operations_id: 73383 });
    }
    post(data.end, 81007, 81008, variant === "clean" ? 163.52 : 163.51);
    if (variant === "clean") post("2033-01-01", 81008, 81009, 163.52);
  }
  for (const j of data.journals) {
    if (j.postings.some(p => p.accounts_id === 81007)) j.operation_type = "YEAR_CLOSING";
    for (const p of j.postings) if (p.accounts_id === 81001) p.accounts_dimensions_id = 81222;
  }
  data.dimensions = [{ id: 81222, accounts_id: 81001, title_est: "Arvelduskonto" }];
  data.statements = [{ dimensionId: 81222, date: data.end, closingBalance: variant === "clean" ? 609.82 : 637,
    currency: "EUR", recordedAt: "2033-01-03T11:00:00Z", source: "camt" }];
  return data;
}
