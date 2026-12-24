import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import { dayAfter } from "../../financial-period.js";
import { exactCents } from "../../money-cents.js";
import type { Journal } from "../../types/api.js";
import { projectYearCheck } from "./grouping.js";
import { runYearCheck } from "./report.js";
import type { VatPeriod, YearLedger } from "./types.js";

type Variant = "clean" | "planted" | "look-alike";
interface Profile {
  name: string;
  check: number;
  code: string;
  status?: VatPeriod["status"];
  nonprofit?: boolean;
  cash?: boolean;
  period?: YearLedger["period"];
  populate: (books: ReturnType<typeof company>, variant: Variant) => void;
}

function company({ period, status = "none", nonprofit, cash }: Profile) {
  const d = ledger({ ...(period && { period }),
    legalForm: nonprofit ? "nonprofit" : "OU",
    vatHistory: [{ from: "2031-01-01", to: "2033-06-30", status }],
    clients: [{ id: 511, name: "Näidispartner", is_client: true, is_supplier: true, is_member: false,
      cl_code_country: "EST", send_invoice_to_email: false, send_invoice_to_accounting_email: false }],
    accounts: [
      account(101, "Arvelduskonto", "Varad"), account(201, "Võlad tarnijatele", "Kohustused"),
      account(301, nonprofit ? "Põhikapital" : "Osakapital", "Omakapital"),
      account(302, "Arvestuslik koondtulemus", "Kulud"), account(303, "Aruandeaasta kasum", "Omakapital"),
      account(304, "Jaotamata kasum", "Omakapital"), account(401, "Müügitulu", "Tulud"),
      account(501, "Ostetud teenused", "Kulud"),
    ] });
  if (!nonprofit) d.accounts.push(account(305, "Sissemaksmata osakapital", "Omakapital", "D"));
  const post = (date: string, dr: number, cr: number, amount: number, extra: Partial<Journal> = {}) => {
    const id = 61100 + d.journals.length;
    const j = makeJournal(date, [makePosting(dr, "D", amount), makePosting(cr, "C", amount)], { id, ...extra });
    d.journals.push(j);
    return j;
  };
  const opening = post(d.period.from, 101, 301, 9170, { operation_type: "INITIAL" });
  function purchase(day: string, number: string, title: string, amount: number, expense = 501, payable = 201) {
    const id = 62100 + d.purchases!.length;
    d.purchases!.push({ id, clients_id: 511, client_name: "Näidispartner", number, status: "CONFIRMED",
      journal_date: day, create_date: day, cl_currencies_id: "EUR", term_days: 30, payment_status: "NOT_PAID",
      net_price: amount, vat_price: 0, gross_price: amount, liability_accounts_id: payable, base_document_files_id: id + 300,
      items: [{ custom_title: title, purchase_accounts_id: expense, total_net_price: amount }] });
    return post(day, expense, payable, amount, { clients_id: 511, operation_type: "PURCHASE_INVOICE", operations_id: id });
  }
  // Give each company a balanced closing and matching statement unless a
  // scenario deliberately changes the source evidence.
  function finish() {
    const nominal = new Set(d.accounts.filter(a => ["Tulud", "Kulud"].includes(a.account_type_est)).map(a => a.id));
    let result = 0, balance = 0;
    d.dimensions = [{ id: 63100, accounts_id: 101, title_est: "Põhikonto" }];
    if (cash) d.dimensions.push({ id: 63101, accounts_id: 102, title_est: "Kassa" });
    for (const j of d.journals) for (const p of j.postings) {
      if (p.accounts_id === 101) p.accounts_dimensions_id = 63100;
      if (cash && p.accounts_id === 102) p.accounts_dimensions_id = 63101;
      if (j.effective_date > d.end) continue;
      const cents = (p.type === "D" ? 1 : -1) * exactCents(p.base_amount ?? p.amount);
      if (p.accounts_id === 101) balance += cents;
      if (nominal.has(p.accounts_id)) result -= cents;
    }
    if (result) {
      post(d.end, result > 0 ? 302 : 303, result > 0 ? 303 : 302, Math.abs(result) / 100, { operation_type: "YEAR_CLOSING" });
      post(dayAfter(d.end), result > 0 ? 303 : 304, result > 0 ? 304 : 303, Math.abs(result) / 100);
    }
    d.statements ??= [{ dimensionId: 63100, date: d.end, closingBalance: balance / 100,
      currency: "EUR", source: "camt", recordedAt: "2033-01-09T08:13:00Z" }];
    d.journals.sort((a, b) => a.effective_date.localeCompare(b.effective_date));
    return d;
  }
  return { d, post, opening, purchase, finish };
}

const profiles: Profile[] = [
  ...["consulting", "custom chart"].map((name): Profile => ({
    name, check: 2, code: "duplicate_invoice",
    populate({ d, purchase }, variant) {
      const custom = name === "custom chart";
      if (custom) d.accounts.push(account(79021, "Digilahendused", "Kulud"), account(79022, "Tarnijatele tasumata", "Kohustused"));
      const fee = (date: string, number: string) => purchase(date, number, "Tarkvara kuutasu", 43,
        custom ? 79021 : 501, custom ? 79022 : 201);
      fee("2032-11-18", "SW-187");
      if (variant !== "clean") fee("2032-12-18", variant === "planted" ? "SW-187" : "SW-188");
    },
  })),
  { name: "non-VAT domestic sales", status: "none", check: 6, code: "vat_threshold",
    populate({ post }, variant) {
      post("2032-10-12", 101, 401, 39730);
      if (variant !== "clean") post("2032-11-02", 101, 401, variant === "planted" ? 270.01 : 270);
    } },
  { name: "non-VAT digital services", status: "none", check: 6, code: "foreign_service_review",
    populate({ d, purchase }, variant) {
      if (variant !== "clean") d.clients![0].cl_code_country = "DEU";
      if (variant === "look-alike") d.clients![0].invoice_vat_no = "EE000000017";
      purchase("2032-12-14", "CL-329", "Pilveteenus", 17);
    } },
  { name: "limited VAT", status: "limited", check: 6, code: "reverse_vat_review",
    populate({ d, post, purchase }, variant) {
      d.clients![0].cl_code_country = "IRL";
      d.accounts.push(account(202, "Käibemaks müügil", "Kohustused"));
      purchase("2032-12-04", "CL-405", "Pilveteenus", 125);
      const parts = variant === "clean" ? [30] : variant === "planted" ? [13] : [13, 17];
      parts.forEach((value, i) => post(d.end, 501, 202, value, {
        document_number: "PKM-2032-12" + (i ? "-P2" : ""), base_document_files_id: 65200 + i,
      }));
      post("2033-01-18", 202, 101, parts.reduce((a, b) => a + b));
    } },
  { name: "shop with cash and stock", cash: true, check: 14, code: "stock_review",
    populate({ d, post }, variant) {
      d.accounts.push(account(102, "Kassa", "Varad"), account(103, "Müügiks ostetud kaubad", "Varad"),
        account(502, "Müüdud kaubad", "Kulud"));
      post("2032-04-04", 103, 101, 530);
      // The online order leaves stock briefly negative until the next receipt.
      post("2032-05-04", variant === "look-alike" ? 101 : 102, 401, 746);
      post("2032-05-04", 502, 103, variant === "clean" ? 530 : 580);
      if (variant === "look-alike") post("2032-05-05", 103, 101, 50);
      else post("2032-05-07", 101, 102, 746);
    } },
  { name: "construction milestone", check: 4, code: "period_mismatch",
    populate({ d, post }, variant) {
      d.accounts.push(account(203, "Saadud ettemaksed", "Kohustused"));
      const future = variant !== "clean";
      post("2032-12-23", 101, variant === "look-alike" ? 203 : 401, 2370,
        { title: future ? "Ehitusteenus 2033-01" : "Ehitusteenus 2032-12" });
      if (variant === "look-alike") post("2033-01-29", 203, 401, 2370);
    } },
  { name: "transport fuel card", check: 15, code: "purchase_classification",
    populate({ d, purchase }, variant) {
      d.accounts.push(account(503, "Kütusekulu", "Kulud"));
      purchase("2032-12-03", "TR-641", "Diislikütus", 92, 503);
      purchase("2032-12-13", "TR-646", variant === "look-alike" ? "Veoki pesu" : "Diislikütus", 94,
        variant === "clean" ? 503 : 501);
    } },
  { name: "property rental and training", check: 6, code: "vat_threshold",
    populate({ d, post }, variant) {
      d.accounts.push(account(402, "Üüritulu", "Tulud"), account(204, "Üürnike tagatisrahad", "Kohustused"));
      post("2032-08-03", 101, 402, 37500);
      post("2032-10-17", 101, 401, 1810, { title: "Koolitus" });
      if (variant !== "clean") post("2032-11-21", 101, variant === "planted" ? 402 : 204, 720);
    } },
  { name: "employer", check: 13, code: "payroll_review",
    populate({ d, post }, variant) {
      d.accounts.push(account(504, "Palgakulu", "Kulud"), account(505, "Sotsiaalmaksukulu", "Kulud"),
        account(205, "Võlad töövõtjatele", "Kohustused"), account(206, "Sotsiaalmaks", "Kohustused"),
        account(207, "Puhkusereserv", "Kohustused"));
      post("2032-12-22", 504, 205, 900);
      post("2032-12-22", 505, 206, 297);
      post(d.end, 504, 207, 48);
      post("2033-01-10", 206, 101, 297);
      if (variant !== "planted") post(variant === "clean" ? d.end : "2033-01-06", 205, 101, 900);
    } },
  { name: "holding", check: 10, code: "loan_review",
    populate({ d, post }, variant) {
      d.accounts.push(account(104, "Laenunõuded", "Varad"), account(403, "Intressitulu", "Tulud"),
        account(404, "Saadud dividendid", "Tulud"));
      post("2032-02-02", 104, 101, 2047, { clients_id: 511 });
      post("2032-09-10", 101, 404, 153, { clients_id: 511 });
      if (variant === "clean") post(d.end, 101, 403, 55, { clients_id: 511 });
      if (variant === "look-alike") post("2032-09-16", 101, 104, 2047, { clients_id: 511 });
    } },
  { name: "dormant", check: 1, code: "bank_balance",
    populate({ d, opening }, variant) {
      if (variant === "look-alike") opening.effective_date = "2030-01-01";
      d.statements = [{ dimensionId: 63100, date: d.end, closingBalance: variant === "planted" ? 9169 : 9170,
        currency: "EUR", source: "camt", recordedAt: "2033-01-06T09:00:00Z" }];
    } },
  { name: "short first year", period: { from: "2032-10-15", to: "2032-12-31", source: "period_start" },
    check: 11, code: "unpaid_capital",
    populate({ d, opening, post }, variant) {
      opening.operation_type = "ENTRY";
      if (variant !== "clean") {
        opening.postings[0].amount -= 310;
        opening.postings.push(makePosting(305, "D", 310));
      }
      if (variant === "look-alike") post("2032-12-02", 101, 305, 310);
      post(d.end, 101, 401, 138);
    } },
  { name: "November year-end", period: { from: "2031-12-01", to: "2032-11-30", source: "period_end" },
    check: 4, code: "period_mismatch",
    populate({ d, post }, variant) {
      post("2031-12-10", 101, 401, 23100);
      post("2032-02-14", 101, 401, 22800);
      post(variant === "look-alike" ? d.end : "2032-12-03", 501, 101, 113, {
        title: variant === "clean" ? "Teenus 2032-12" : "Teenus 2032-11", base_document_files_id: 64111,
      });
    } },
  { name: "migrated machinery", check: 12, code: "depreciation_missing",
    populate({ d, opening, post }, variant) {
      d.accounts.push(account(105, "Masinad ja seadmed", "Varad"), account(106, "Masinate kulum", "Varad", "C"),
        account(506, "Kulum", "Kulud"));
      opening.postings.push(makePosting(105, "D", 1760), makePosting(106, "C", variant === "look-alike" ? 1760 : 650));
      if (variant !== "look-alike") opening.postings[0].amount -= 1110;
      if (variant === "clean") post(d.end, 506, 106, 291);
    } },
  { name: "MTÜ", nonprofit: true, check: 10, code: "loan_review",
    populate({ d, post }, variant) {
      d.accounts.push(account(107, "Aruandva isiku ettemakse", "Varad"), account(405, "Liikmemaksud", "Tulud"));
      post("2032-04-16", 101, 405, 224);
      post("2032-12-14", 107, 101, 126, { clients_id: 511 });
      if (variant !== "planted") post(variant === "clean" ? d.end : "2033-01-04", 101, 107, 126, { clients_id: 511 });
    } },
  { name: "KÜ", nonprofit: true, check: 7, code: "suspense_balance",
    populate({ d, post }, variant) {
      d.accounts.push(account(208, "Remondifond", "Kohustused"), account(209, "Kommunaalmaksete vahekonto", "Kohustused"));
      post("2032-11-04", 101, 208, 853);
      post("2032-12-17", 101, 209, 364);
      if (variant !== "planted") post(variant === "clean" ? d.end : "2033-01-03", 209, 101, 364);
    } },
  { name: "SA", nonprofit: true, check: 8, code: "expense_document_review",
    populate({ d, post }, variant) {
      d.accounts.push(account(210, "Sihtfinantseerimine", "Kohustused"), account(108, "Väärtpaberid", "Varad"));
      post("2032-05-27", 101, 210, 1705);
      post("2032-09-10", 108, 101, 415);
      const grant = post("2032-12-29", 501, 101, 175, { title: "Projekti koolitus" });
      if (variant === "clean") grant.base_document_files_id = 65077;
      if (variant === "look-alike") post(d.end, 101, 501, 175, { parent_id: grant.id });
    } },
  { name: "foreign currency", check: 7, code: "journal_imbalance",
    populate({ d, post }, variant) {
      d.accounts.push(account(109, "Valuutahoius", "Varad"));
      const j = post("2032-09-10", 109, 101, 827);
      j.postings[0] = makePosting(109, "D", variant === "clean" ? 827 : 901, variant === "planted" ? 826.99 : 827,
        { cl_currencies_id: "USD" });
    } },
];

describe.each(profiles)("year check company — $name", profile => {
  it.each(["clean", "planted", "look-alike"] as const)("%s", variant => {
    const books = company(profile);
    profile.populate(books, variant);
    const report = runYearCheck(books.finish());
    const check = (id: number) => report.checks.find(c => c.id === id);
    if (profile.nonprofit) {
      expect(check(9)?.status).toBe("not_applicable");
      expect(check(11)?.status).toBe("not_applicable");
    }
    if (profile.name === "foreign currency") expect(report.outside_scope.join()).toContain("Välisvaluuta");
    if (variant === "planted") {
      expect(check(profile.check)?.status).toBe("found");
      expect(report.findings).toContainEqual(expect.objectContaining({ check_id: profile.check, code: profile.code }));
    } else {
      // Only physical cash lacks a bank statement, even with a zero balance.
      const countCash = profile.cash && variant === "clean";
      expect(report.findings).toMatchObject(countCash ? [{
        code: "bank_balance", level: "question", balances: [{ account_id: 102, balance: 0 }],
      }] : []);
      expect(report.checks.filter(c => c.status === "could_not_check")).toEqual([]);
      expect(projectYearCheck(report, "compact", 0).questions.map(q => q.code)).toEqual(countCash ? ["bank_balance"] : []);
    }
  });
});
