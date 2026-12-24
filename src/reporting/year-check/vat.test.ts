import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../../__fixtures__/accounting.js";
import { account, ledger, yearScenario } from "../../__fixtures__/year-check.js";
import type { Client, PurchaseInvoice } from "../../types/api.js";
import { runYearCheck } from "./report.js";
import type { YearLedger } from "./types.js";

const accounts = [
  account(401, "Müügitulu", "Tulud"), account(402, "Pank", "Varad"),
  account(403, "Sisendkäibemaks", "Varad"), account(404, "Käibemaks müügil", "Kohustused"),
  account(405, "Kaubad müügiks", "Varad"), account(406, "Võlad tarnijatele", "Kohustused"),
  account(407, "Saadud dividendid", "Tulud"), account(408, "Investeeringute müügitulu", "Tulud"),
  account(409, "Üüritulu", "Tulud"), account(410, "Pilveteenused", "Kulud"),
  account(411, "Põhivara müügitulu", "Tulud"), account(412, "Pank", "Varad"),
];
const client: Client = { id: 126, name: "Näidis", cl_code_country: "FIN", is_client: false, is_supplier: true,
  is_member: false, send_invoice_to_email: false, send_invoice_to_accounting_email: false };
const day = "2032-03-16";
const history = (status: "none" | "limited" | "full", from = "2031-01-01") => ({ from, status, to: "2033-01-01" });
const books = (status: "none" | "limited" | "full" = "none") =>
  ledger({ accounts, clients: [client], vatHistory: [history(status)] });
const row = (id: number, dr: number, cr: number, amount: number, date = day) =>
  makeJournal(date, [makePosting(dr, "D", amount), makePosting(cr, "C", amount)], { id });
function purchase(d: YearLedger, value: number, date = day, service = false) {
  const id = 710 + d.purchases!.length;
  const acc = service ? 410 : 405;
  const invoice: PurchaseInvoice = { id, clients_id: client.id!, client_name: client.name, number: "T-" + id,
    status: "CONFIRMED", create_date: date, journal_date: date, term_days: 11, gross_price: value,
    net_price: value, vat_price: 0, cl_currencies_id: "EUR", liability_accounts_id: 406,
    items: [{ custom_title: service ? "Pilveteenus" : "Kaup müügiks", purchase_accounts_id: acc, total_net_price: value }] };
  d.purchases!.push(invoice);
  const j = { ...row(id + 100, acc, 406, value, date), operation_type: "PURCHASE_INVOICE", operations_id: id, clients_id: client.id };
  d.journals.push(j);
  return { j, invoice };
}
function inspect(d: YearLedger) {
  const result = runYearCheck(d);
  return { ...result.checks.find(c => c.id === 6), issues: result.findings.filter(f => f.check_id === 6) };
}
describe("dated VAT evidence", () => {
  it("uses the service month across the year boundary and never compares a partial base with a whole PKM", () => {
    const d = books("limited");
    const early = purchase(d,100,"2032-01-03",true);
    const tx = makeTransaction({ id: 501, status: "CONFIRMED", amount: 100, date: "2031-12-29",
      items: [{ accounts_id: 406, relation_table: "purchase_invoices", relation_id: early.invoice.id, amount: 100 }] });
    d.transactions = [tx];
    expect(inspect(d).issues).toEqual([]);
    purchase(d,100,"2032-12-10",true);
    const late = purchase(d,100,"2033-01-05",true);
    tx.date = "2032-12-17";
    tx.items![0].relation_id = late.invoice.id;
    d.journals.push({ ...row(831,410,404,48,"2032-12-31"), document_number: "PKM-2032-12" },
      { ...row(832,410,404,24,"2032-01-31"), document_number: "PKM-2032-01" });
    expect(inspect(d).status).toBe("clean");
    late.invoice.clients_id = 909;
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    late.invoice.clients_id = client.id!;
    tx.amount = tx.items![0].amount = 50;
    d.journals.find(j => j.id === 831)!.postings.forEach(p => { p.amount = 36; });
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    expect(inspect(d).gaps?.join()).toContain("PKM-2032-12");
  });
  it("recognises reverse VAT by its account name and gaps a missing purchase record", () => {
    const d = books("full");
    d.accounts = [...accounts,account(413,"Pöördkäibemaks","Kohustused")];
    const { invoice, j } = purchase(d,100);
    invoice.items![0].reversed_vat_id = 1;
    j.postings.push(makePosting(403,"D",24),makePosting(413,"C",24));
    expect(inspect(d).status).toBe("clean");
    d.purchases = [];
    expect(inspect(d).status).toBe("could_not_check");
  });
  it("does not claim a calendar threshold when some dates have no status", () => {
    const d = books();
    d.vatHistory = [history("none", "2032-03-01")];
    d.journals.push(row(801,401,402,2000,"2032-02-13"), row(802,402,401,40900));
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it("nets a referenced input VAT credit and preserves unrelated deductions", () => {
    const d = books("none");
    d.clients = [{ ...client, cl_code_country: "EST" }];
    const original = purchase(d,100);
    original.j.postings.push(makePosting(403,"D",24),makePosting(406,"C",24));
    const credit = purchase(d,-100, "2033-01-15");
    credit.invoice.notes = original.invoice.number;
    credit.j.postings.push(makePosting(403,"C",24),makePosting(406,"D",24));
    expect(inspect(d).status).toBe("clean");
    credit.invoice.notes = "XYZ";
    expect(inspect(d).issues).toMatchObject([{ code: "input_vat_review" }]);
  });
  it("distinguishes a payable settlement from a real reversal, even with the invoice reference", () => {
    const d = books();
    const { invoice, j } = purchase(d, 10400);
    d.journals.push({ ...row(672, 406, 402, 10400), clients_id: client.id, document_number: invoice.number });
    expect(inspect(d).issues).toMatchObject([{ code: "vat_acquisition_threshold" }]);
    d.journals.push({ ...row(673, 406, 405, 10400), parent_id: j.id });
    expect(inspect(d).status).toBe("clean");
  });
  it("never nets an unrelated supplier's credit against foreign services", () => {
    const d = books();
    const original = purchase(d, 230, day, true);
    const credit = purchase(d, -230, day, true);
    d.clients!.push({ ...client, id: 127 });
    credit.invoice.clients_id = credit.j.clients_id = 127;
    expect(inspect(d).issues).toMatchObject([{ code: "foreign_service_review" }]);
    credit.invoice.clients_id = credit.j.clients_id = client.id;
    credit.invoice.notes = original.invoice.number;
    expect(inspect(d).status).toBe("clean");
  });
  it("uses distribution links in both directions and reports incomplete prepayment evidence", () => {
    const d = books("full");
    const { invoice, j } = purchase(d, 100, day, true);
    invoice.items![0].reversed_vat_id = 1;
    j.postings.push(makePosting(403,"D",24),makePosting(404,"C",24));
    const t = makeTransaction({ id: 321, amount: 30, date: "2032-03-01", status: "CONFIRMED",
      items: [{ accounts_id: 406, relation_table: "purchase_invoices", relation_id: invoice.id, amount: 30 }] });
    d.transactions = [t];
    expect(inspect(d).status).toBe("could_not_check");
    t.amount = t.items![0].amount = 100;
    expect(inspect(d).status).toBe("clean");
    invoice.transactions = [321];
    d.transactions = [];
    expect(inspect(d).status).toBe("could_not_check");
    d.transactions = null;
    expect(inspect(d).status).toBe("could_not_check");
  });
  it("reports missing sale evidence and unknown revenue roles", () => {
    const d = yearScenario("clean");
    d.vatHistory = [history("none")];
    d.purchases = [];
    d.journals = d.journals.filter(j => j.operation_type === "SALE_INVOICE");
    d.accounts = d.accounts.map(a => a.id === 81006 ? account(a.id,"Tundmatu","Tulud") : a);
    expect(inspect(d).status).toBe("could_not_check");
    d.journals = [];
    expect(inspect(d).status).toBe("could_not_check");
  });
  it("gaps an invalid EUR base instead of throwing", () => {
    const d = books();
    purchase(d, 120).invoice.items![0].base_total_net_price = 12.345;
    expect(inspect(d).status).toBe("could_not_check");
  });
  it("compares limited service VAT with the entire monthly PKM correction family", () => {
    const d = books("limited");
    purchase(d, 100, day, true);
    d.journals.push({ ...row(704,410,404,21), document_number: "PKM-2032-03" });
    expect(inspect(d).issues).toMatchObject([{ code: "reverse_vat_review", amounts: { difference: -3 } }]);
    d.journals.push({ ...row(705,410,404,3), document_number: "PKM-2032-03-P1" });
    expect(inspect(d).status).toBe("clean");
  });
  it("distinguishes no activity from unknown, partial, or overlapping history", () => {
    const d = books();
    expect(inspect(d).status).toBe("not_applicable");
    d.journals.push(row(71, 403, 406, 18));
    for (const vatHistory of [undefined, [history("full", "2032-06-01")], [history("none"), history("full")]]) {
      expect(inspect({ ...d, vatHistory })).toMatchObject({ status: "could_not_check", issues: [] });
    }
  });
  it.each(["limited", "none"] as const)("checks input VAT when %s, groups by treatment and nets later corrections only once", status => {
    const d = books(status);
    d.vatHistory = [{ ...history(status), to: "2032-05-31" }, history("full", "2032-06-01")];
    d.journals.push(row(710, 403, 406, 16), row(711, 403, 406, 16), row(712, 403, 406, 50, "2032-06-01"),
      { ...row(713, 410, 403, 16, "2033-01-01"), parent_id: 710 });
    expect(inspect(d)).toMatchObject({ status: "found", issues: [{ code: "input_vat_review", journal_ids: [711], amounts: { amount: 16 } }] });
    d.journals.push({ ...row(714, 410, 403, 16, "2033-01-01"), parent_id: 711 });
    expect(inspect(d).status).toBe("clean");
  });
  it("uses only reversed lines, tolerates rounding, and investigates a later tax correction", () => {
    const d = books("full");
    const { invoice, j } = purchase(d, 90);
    invoice.items = [{ ...invoice.items![0], total_net_price: 50, reversed_vat_id: 1 },
      { ...invoice.items![0], total_net_price: 40 }];
    j.postings.push(makePosting(403, "D", 11), makePosting(404, "C", 11));
    expect(inspect(d).issues).toMatchObject([{ code: "reverse_vat_review", level: "question", amounts: { difference: -1 } }]);
    d.journals.push({ ...row(195, 403, 404, 1, "2033-01-02"), parent_id: j.id });
    expect(inspect(d).status).toBe("clean");
    d.journals.pop();
    for (const p of j.postings.slice(-2)) p.amount = 12.01;
    expect(inspect(d).status).toBe("clean");
    invoice.items = undefined;
    expect(inspect(d).status).toBe("could_not_check");
  });
  it("uses the historical rate and does not invent an input leg for limited VAT", () => {
    const d = books("limited");
    d.year = 2025;
    d.period = { from: "2025-01-01", to: "2025-12-31", source: "calendar" };
    d.end = d.period.to;
    d.vatHistory = [history("limited", d.period.from)];
    for (const [date, tax] of [["2025-06-28", 22], ["2025-07-02", 24]] as const) {
      const { invoice, j } = purchase(d, 100, date, true);
      invoice.items![0].reversed_vat_id = 1;
      j.postings.push(makePosting(410, "D", tax), makePosting(404, "C", tax));
    }
    expect(inspect(d).status).toBe("clean");
    d.journals[0].postings.splice(2);
    expect(inspect(d).issues).toMatchObject([{ code: "reverse_vat_review", amounts: { difference: -22 } }]);
  });
  it("starts on 1 January even when the financial period starts in July and includes mixed rental income", () => {
    const d = books();
    d.period = { from: "2031-07-01", to: "2032-06-30", source: "period_end" };
    d.end = d.period.to;
    d.journals.push(row(62, 402, 401, 37100, "2031-05-11"), row(63, 402, 409, 2900, "2031-11-29"),
      row(64, 402, 401, 32000), ...[407, 408, 411, 412].map(id => row(id, 402, id, 80000)));
    expect(inspect(d).status).toBe("clean");
    d.journals.push(row(65, 402, 401, 0.01, "2031-12-02"));
    expect(inspect(d).issues).toMatchObject([{ code: "vat_threshold", date: "2031-12-02", amounts: { amount: 40000.01 } }]);
    d.journals.push({ ...row(66, 401, 402, 0.01, "2031-12-03"), parent_id: 65 });
    expect(inspect(d).status).toBe("clean");
  });
  it("separates purchases of EU goods from services, non-EU suppliers, credit notes and full registration", () => {
    const d = books();
    purchase(d, 9999);
    purchase(d, 1);
    expect(inspect(d).status).toBe("clean");
    purchase(d, 4);
    expect(inspect(d).issues).toMatchObject([{ code: "vat_acquisition_threshold", amounts: { amount: 10004 } }]);
    expect(inspect({ ...d, clients: [{ ...client, cl_code_country: "USA" }] }).issues).toEqual([]);
    expect(inspect({ ...d, vatHistory: [history("full")] }).issues).toEqual([]);
    purchase(d, -4, "2032-04-04");
    expect(inspect(d).status).toBe("clean");
    purchase(d, 2, day, true);
    expect(inspect(d).issues).toMatchObject([{ code: "foreign_service_review" }]);
    d.clients![0] = { ...client, invoice_vat_no: "ZZ99EX" };
    expect(inspect(d).issues).toEqual([]);
  });
});
