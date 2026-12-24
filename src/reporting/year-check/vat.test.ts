import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../../__fixtures__/accounting.js";
import { assertConstantBoundary, type ConstantProbe } from "../../__fixtures__/boundary-mutation.js";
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
  const check = result.checks.find(c => c.id === 6);
  if (!check) throw new Error("Missing VAT check");
  return { ...check, issues: result.findings.filter(f => f.check_id === 6) };
}
describe("dated VAT evidence", () => {
  it("groups untaxed foreign services and goods for full VAT even when unrelated output tax is booked", () => {
    const d = books("full");
    d.clients = [{ ...client, cl_code_country: "IRL", invoice_vat_no: "IE0000001A" },
      { ...client, id: 128, cl_code_country: "DEU", invoice_vat_no: "DE000000002" }];
    const cloud = purchase(d, 80, day, true);
    Object.assign(cloud.invoice.items![0], { custom_title: "Cloud subscription", vat_rate_dropdown: "-" });
    const software = purchase(d, 37, day, true);
    software.invoice.clients_id = software.j.clients_id = 128;
    Object.assign(software.invoice.items![0], { custom_title: "SaaS software", vat_rate_dropdown: "0" });
    const goods = purchase(d, 51);
    goods.invoice.clients_id = goods.j.clients_id = 128;
    d.journals.push(row(980, 402, 404, 39));
    expect(inspect(d)).toMatchObject({ status: "found", issues: [{
      code: "reverse_vat_review", level: "question", count: 3, purchase_ids: [710, 711, 712],
      journal_ids: [810, 811, 812], amounts: { amount: 168 },
    }] });
    const credit = purchase(d, -80, "2033-02-02", true);
    credit.invoice.notes = cloud.invoice.number;
    d.journals.push({ ...row(981, 406, 405, 51, "2033-02-03"), parent_id: goods.j.id });
    expect(inspect(d).issues).toMatchObject([{ purchase_ids: [711], amounts: { amount: 37 } }]);
    d.journals.push({ ...row(982, 403, 404, 8.88, "2033-02-04"), parent_id: software.j.id });
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it("gaps an unidentified foreign or EX purchase and excludes domestic and supplier-taxed purchases", () => {
    const d = books("full");
    const { invoice } = purchase(d, 60);
    invoice.items![0].custom_title = "Lepingu lisa";
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    invoice.items![0].custom_title = "Pilveteenus";
    expect(inspect({ ...d, clients: [{ ...client, cl_code_country: "EST" }] })).toMatchObject({ status: "clean", issues: [] });
    // The exemption behind an EX number may be valid in another country only.
    expect(inspect({ ...d, clients: [{ ...client, invoice_vat_no: "FI102EX" }] })).toMatchObject({ status: "could_not_check", issues: [] });
    invoice.vat_price = 12;
    invoice.gross_price = 72;
    expect(inspect(d)).toMatchObject({ status: "clean", issues: [] });
    invoice.vat_price = 0;
    invoice.gross_price = 60;
    invoice.items = undefined;
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it("allows an EX purchase to explain only its own VAT in the monthly comparison", () => {
    const difference = (booked: number) => {
      const d = books("limited");
      purchase(d, 100, day, true);
      const { invoice } = purchase(d, 1, day, true);
      const ex = { ...client, id: 9001, invoice_vat_no: "FI102EX" };
      invoice.clients_id = ex.id;
      d.clients = [client, ex];
      if (booked) d.journals.push({ ...row(900, 410, 404, booked, "2032-03-31"), document_number: "PKM-2032-03" });
      const result = inspect(d);
      expect(JSON.stringify(result.gaps)).toContain("EX");
      return result.issues.map(issue => issue.amounts?.difference);
    };
    expect(difference(0)).toEqual([-24]);
    expect(difference(24)).toEqual([]);
    expect(difference(24.24)).toEqual([]);
    expect(difference(240)).toEqual([216]);
  });
  it("does not let an EX supplier's credit note or taxed invoice hide other VAT", () => {
    const d = books("limited");
    const ex = { ...client, id: 9001, invoice_vat_no: "FI102EX" };
    d.clients = [client, ex];
    purchase(d, 100, day, true);
    for (const value of [200, -150]) purchase(d, value, day, true).invoice.clients_id = ex.id;
    expect(inspect(d).issues).toMatchObject([{ amounts: { difference: -24 } }]);
    const taxed = purchase(d, 10, day, true).invoice;
    Object.assign(taxed, { clients_id: ex.id, vat_price: 2.4, gross_price: 12.4 });
    d.journals.push({ ...row(900, 410, 404, 240, "2032-03-31"), document_number: "PKM-2032-03" });
    expect(inspect(d).issues).toMatchObject([{ amounts: { difference: 216 } }]);
  });
  it("does not clear an untaxed purchase from a name alone or conflicting supplier countries", () => {
    const d = books("full");
    const { invoice } = purchase(d, 90, day, true);
    const supplier = { ...client, name: "Synthetic Bank", cl_code_country: "DEU", invoice_vat_no: "DE000000003" };
    d.clients = [supplier];
    expect(inspect(d).issues).toMatchObject([{ code: "reverse_vat_review" }]);
    invoice.items![0].custom_title = "Lepingu lisa";
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    for (const country of ["", "EST"]) {
      d.clients = [{ ...supplier, name: "Näidis", cl_code_country: country }];
      expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    }
    d.clients = [{ ...client, cl_code_country: "IRL", cl_invoice_country: "EST", invoice_vat_no: "IE0000004M" }];
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
    for (const clients of [null, []])
      expect(inspect({ ...d, clients })).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it("gaps an unknown reverse option even if the posting matches the standard rate", () => {
    const d = books("full");
    const { invoice, j } = purchase(d, 150);
    invoice.items![0].reversed_vat_id = 3;
    j.postings.push(makePosting(403, "D", 36), makePosting(404, "C", 36));
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it.each([1, 2, 7, 8])("uses reverse option %i on an ordinary zero-rate row", option => {
    const d = books("full");
    d.accounts = [...accounts, account(413, "Pöördmaksustamisel arvestatud käibemaks", "Varad"),
      account(414, "Käibemaks EL (vähendatud määr)", "Kohustused")];
    const { invoice, j } = purchase(d, 100);
    const reduced = option === 2 || option === 8;
    const due = reduced ? 9 : 24;
    Object.assign(invoice.items![0], { custom_title: reduced ? "Raamatud" : "Pilveteenus",
      reversed_vat_id: option, vat_rate_dropdown: "0" });
    j.postings.push(makePosting(413, "D", due), makePosting(reduced ? 414 : 404, "C", due));
    expect(inspect(d).status).toBe("clean");
    for (const p of j.postings.slice(-2)) p.amount = 20;
    expect(inspect(d).issues).toMatchObject([{ code: "reverse_vat_review", amounts: { expected: due, difference: 20 - due } }]);
  });
  it("sums mixed reverse rates per line and gaps unknown options even if the standard rate fits", () => {
    const d = books("full");
    const { invoice, j } = purchase(d, 100);
    invoice.items = [{ ...invoice.items![0], total_net_price: 40, reversed_vat_id: 7 },
      { ...invoice.items![0], total_net_price: 60, reversed_vat_id: 2 }];
    j.postings.push(makePosting(403, "D", 15), makePosting(404, "C", 15));
    expect(inspect(d).status).toBe("clean");
    invoice.items[1].reversed_vat_id = 3;
    for (const p of j.postings.slice(-2)) p.amount = 24;
    expect(inspect(d)).toMatchObject({ status: "could_not_check", issues: [] });
  });
  it("probes the EU acquisition threshold at the cent for one or several invoices", async () => {
    const probes: ConstantProbe<typeof import("./vat.js")>[] = [];
    for (const group of ["single", "multi"] as const) {
      for (const offset of [10000, 10000.01]) probes.push({
        id: group + " " + offset, group, offset, expected: offset > 10000,
        run({ checkVat }) {
          const d = books();
          if (group === "multi") purchase(d, 3200);
          purchase(d, group === "multi" ? offset - 3200 : offset);
          return checkVat(d).findings.some(f => f.code === "vat_acquisition_threshold");
        },
      });
    }
    await assertConstantBoundary("vat_eu_acquisition", probes);
  });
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
    credit.invoice.clients_id = credit.j.clients_id = client.id!;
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
    // Full registration rules out a registration question, but these untaxed goods lack reverse-charge evidence.
    expect(inspect({ ...d, vatHistory: [history("full")] }).issues).toMatchObject([{ code: "reverse_vat_review" }]);
    purchase(d, -4, "2032-04-04");
    expect(inspect(d).status).toBe("clean");
    purchase(d, 2, day, true);
    expect(inspect(d).issues).toMatchObject([{ code: "foreign_service_review" }]);
    d.clients![0] = { ...client, invoice_vat_no: "ZZ99EX" };
    expect(inspect(d).issues).toEqual([]);
  });
});
