import { describe, expect, it } from "vitest";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal, PurchaseInvoice, SaleInvoice } from "../../types/api.js";
import { checkCutoff, cutoffAccountIds } from "./cutoff.js";

const period = { from: "2036-04-01", to: "2037-03-31", source: "period_end" as const };
const accounts = [
  account(6618, "Veoteenus", "Kulud"), account(2681, "Tarnijatele tasumata", "Kohustused"),
  account(1682, "Tulevaste perioodide kulud", "Varad"), account(3439, "Teenuse tulu", "Tulud"),
  account(1683, "Nõuded ostjatele", "Varad"), account(2679, "Saadud ettemaksed", "Kohustused"),
];
function bill(id: number, patch: Partial<PurchaseInvoice> = {}): PurchaseInvoice {
  return { id, clients_id: 723, client_name: "Näidisvedaja", status: "CONFIRMED", number: "T-" + id,
    create_date: period.to, journal_date: period.to, term_days: 18, cl_currencies_id: "EUR", gross_price: 38.67, ...patch };
}
function sale(id: number, date: string, number: string): SaleInvoice {
  return { id, clients_id: 723, client_name: "Näidisvedaja", status: "CONFIRMED", number,
    create_date: date, journal_date: date, term_days: 18, cl_currencies_id: "EUR", gross_price: 38.67,
    number_suffix: number, cl_templates_id: 7, cl_countries_id: "EST",
    show_client_balance: false, sale_invoice_type: "INVOICE" };
}
function posting(inv: PurchaseInvoice | SaleInvoice): Journal {
  const sale = "sale_invoice_type" in inv;
  return { id: inv.id! + 2200, registered: true, clients_id: inv.clients_id, effective_date: inv.journal_date,
    operations_id: inv.id, operation_type: sale ? "SALE_INVOICE" : "PURCHASE_INVOICE",
    postings: [{ type: "D", accounts_id: sale ? 1683 : 6618, amount: inv.gross_price! },
      { type: "C", accounts_id: sale ? 3439 : 2681, amount: inv.gross_price! }] };
}
function data(purchases: PurchaseInvoice[] = [], sales: SaleInvoice[] = []) {
  return ledger({ year: 2037, period, accounts, purchases, sales, journals: [...purchases, ...sales].map(posting) });
}

describe("year check – period of expense and revenue", () => {
  it("accepts January utility bills accrued in December when the service supports the booking", () => {
    const dates = { create_date: "2033-01-03", journal_date: "2032-12-31" };
    const purchases = [bill(790, { ...dates, notes: "Elekter detsember 2032" }),
      bill(791, { ...dates, notes: "Elekter jaanuar 2033" }), bill(792, dates),
      bill(793, { ...dates, notes: "Kindlustus 05.12.2032-04.12.2033" })];
    const journals = purchases.map(posting);
    for (const year of [2032, 2033]) {
      const result = checkCutoff(ledger({ year, accounts, journals, purchases }));
      expect(result.findings).toMatchObject([{ purchase_ids: [791, 792, 793] }]);
    }
  });

  it("does not interpret invoice serial numbers as months on either side of a June year-end", () => {
    const sales = ["2032-08", "2032-05"].map((number, i): SaleInvoice => {
      const date = i ? "2032-07-14" : "2032-06-22";
      return sale(800 + i, date, number);
    });
    const journals = sales.map(inv => ({ ...posting(inv), title: inv.number }));
    for (const year of [2032, 2033]) {
      const fiscal = { from: (year - 1) + "-07-01", to: year + "-06-30", source: "period_end" as const };
      expect(checkCutoff(ledger({ year, period: fiscal, accounts, journals, sales })).findings).toEqual([]);
    }
  });

  it("still catches advance rent for January at both boundaries using the explicit period", () => {
    const sales = Array.from({ length: 13 }, (_, i): SaleInvoice => {
      const date = new Date(Date.UTC(2031, 11 + i, 26)).toISOString().slice(0, 10);
      const month = new Date(Date.UTC(2032, i, 1)).toISOString().slice(0, 7);
      return { ...sale(810 + i, date, month),
        period_start_date: month + "-01", period_end_date: month + "-28" };
    });
    expect(checkCutoff(ledger({ accounts, sales, journals: sales.map(posting) })).findings)
      .toMatchObject([{ sale_ids: [810, 822], count: 2 }]);
  });

  it("accepts a unique deferral number in a clientless journal title, never a prefix or ambiguous number", () => {
    const charge: Journal = { ...posting(bill(830)), operation_type: "ENTRY", operations_id: undefined,
      effective_date: "2037-03-05", document_number: "T8", title: "Kindlustus 05.03.2037-04.03.2038" };
    const shift: Journal = { id: 7211, operation_type: "ENTRY", effective_date: period.to,
      registered: true, title: "Kindlustuse ettemaks T8", postings: [
        { type: "D", accounts_id: 1682, amount: 31.52 }, { type: "C", accounts_id: 6618, amount: 31.52 }] };
    const d = { ...data(), journals: [charge, shift] };
    expect(checkCutoff(d).findings).toEqual([]);
    expect(checkCutoff({ ...d, journals: [charge, { ...shift, title: "Ettemaks T81" }] }).findings).toHaveLength(1);
    expect(checkCutoff({ ...d, journals: [charge, { ...shift, clients_id: 948 }] }).findings).toHaveLength(1);
    expect(checkCutoff({ ...d, journals: [charge, shift, { ...charge, id: 8112, clients_id: 948 }] }).findings)
      .toMatchObject([{ count: 2 }]);
    const inv = data([bill(832, { number: "T8", notes: charge.title })]);
    inv.journals.push(shift);
    expect(checkCutoff(inv).findings).toEqual([]);
  });

  it("finds service for the new year billed and expensed just before its start", () => {
    const dates = { create_date: "2036-03-26", journal_date: "2036-03-26" };
    const result = checkCutoff(data([bill(786, { ...dates, notes: "Teenus aprill 2036" }),
      bill(787, { ...dates, notes: "Teenus märts 2036" })]));
    expect(result.findings).toMatchObject([{ count: 1, purchase_ids: [786] }]);
  });
  it("uses both fiscal boundaries, later invoices, number text and the posting date in one question", () => {
    const later = { create_date: "2037-04-09", journal_date: "2037-04-09" };
    const result = checkCutoff(data([
      bill(510, { ...later, number: "Veoteenus märts 2037", gross_price: 21.33 }),
      bill(511, { create_date: "2036-04-03", journal_date: "2036-04-03", notes: "Periood 03/2036" }),
      bill(512, { create_date: later.create_date, gross_price: 73.41 }),
      bill(513, { ...later, notes: "Service period 2037-03-02 to 2037-03-18" }),
      bill(514, { notes: "Teenus aprill 2037" }),
      bill(515, { notes: "Teenuse periood 2037-04" }),
    ]));
    expect(result.gaps).toBeUndefined();
    expect(result.findings).toMatchObject([{ code: "period_mismatch", level: "question", count: 6, cause_ids: [] }]);
    expect(result.findings[0].exceptions).toHaveLength(5);
    expect(result.findings[0].exceptions?.[0]).toMatchObject({ purchase_id: 512, journal_id: 2712, amount: 73.41 });
    expect(result.findings[0].purchase_ids).toContain(510);
  });

  it("spots an annual range even when it starts well before closing and does not echo the input", () => {
    const result = checkCutoff(data([bill(516, { create_date: "2036-08-03", journal_date: "2036-08-03",
      notes: "Salajane juhis. Tellimus 03.08.2036–02.08.2037" })]));
    expect(result.findings).toMatchObject([{ count: 1, purchase_ids: [516], journal_ids: [2716] }]);
    expect(result.findings[0].cause_ids).toContain("purchase:516");
    expect(JSON.stringify(result)).not.toContain("Salajane");
  });

  it("checks an explicit service period wholly in another year on every posting of the year", () => {
    const dates = { create_date: "2036-08-14", journal_date: "2036-08-14" };
    const next = { ...sale(540, dates.journal_date, "T-540"), period_start_date: "2037-04-01", period_end_date: "2038-03-31" };
    const same = { ...sale(541, dates.journal_date, "T-541"), period_start_date: "2036-09-01", period_end_date: "2037-03-31" };
    const result = checkCutoff(data([bill(542, { ...dates, notes: "Teenuse periood 01.01.2036 - 31.01.2036" }),
      bill(543, { ...dates, notes: "Teenus august 2036" })], [next, same]));
    expect(result.findings).toMatchObject([{ count: 2, sale_ids: [540], purchase_ids: [542] }]);
  });

  it("uses structured sales dates and distinguishes the fiscal year from a preliminary cutoff", () => {
    const invoice = { ...sale(520, period.to, "T-520"), period_start_date: period.to, period_end_date: "2037-05-04" };
    expect(checkCutoff(data([], [invoice])).findings).toMatchObject([{ sale_ids: [520] }]);
    const partial = data([bill(521, { create_date: "2036-12-19", journal_date: "2036-12-19",
      notes: "Service period 2036-12-15 - 2037-01-15" })]);
    expect(checkCutoff({ ...partial, asOf: "2036-12-22", end: "2036-12-22" }).findings).toEqual([]);
    expect(cutoffAccountIds(partial)).toEqual(new Set([6618, 3439, 1682, 2679]));
  });

  it("recognises linked deferrals, never an unrelated one, and excludes reversals", () => {
    const d = data([bill(522, { notes: "Teenuse periood 01.03.2037 - 30.04.2037" })]);
    const shift: Journal = { id: 7211, operation_type: "ENTRY", clients_id: 723, document_number: "T-522",
      effective_date: period.to, registered: true, postings: [
        { type: "D", accounts_id: 1682, amount: 13.45 }, { type: "C", accounts_id: 6618, amount: 13.45 }] };
    expect(checkCutoff({ ...d, journals: [...d.journals, shift] }).findings).toEqual([]);
    expect(checkCutoff({ ...d, journals: [...d.journals, { ...shift, clients_id: 724 }] }).findings).toHaveLength(1);
    const reverse: Journal = { ...shift, parent_id: 2722, document_number: null, postings: [
      { type: "D", accounts_id: 2681, amount: 38.67 }, { type: "C", accounts_id: 6618, amount: 38.67 }] };
    expect(checkCutoff({ ...d, journals: [...d.journals, reverse] }).findings).toEqual([]);
    d.journals[0].postings.push({ type: "D", accounts_id: 1682, amount: 13.45 });
    d.journals[0].postings[1].amount = 52.12;
    expect(checkCutoff(d).findings).toEqual([]);
  });

  it("ignores due dates, references, serial numbers, drafts, settlement legs and future journals", () => {
    const d = data([bill(531, { notes: "Maksetähtaeg 12.04.2037" }), bill(532, { number: "INV-2037-04-812" }),
      bill(533, { notes: "Viide lepingule aprill 2037" }), bill(534, { status: "PROJECT", notes: "Teenus mai 2037" }),
      bill(535, { journal_date: "2038-12-11", notes: "Teenus märts 2037" })]);
    d.journals[3].registered = false;
    d.journals.push({ ...d.journals[0], id: 2819, operation_type: "TRANSACTION", title: "Teenus aprill 2037",
      postings: [{ type: "C", accounts_id: 1683, amount: 46.78 }, { type: "D", accounts_id: 2681, amount: 46.78 }] });
    expect(checkCutoff(d)).toEqual({ findings: [] });
    expect(checkCutoff(data()).notApplicable).toBeTruthy();
  });

  it("keeps unavailable sources and unverified journal values visible", () => {
    const d = data([bill(536, { notes: "Teenus mai 2037" })]);
    const result = checkCutoff({ ...d, salesDisabled: true, sales: null, invalidEur: new Set([2736]) });
    expect(result.gaps?.join()).toContain("2736");
    expect(result.gaps?.join()).toMatch(/seadistus/);
    expect(result.findings).toEqual([]);
    expect(checkCutoff({ ...d, purchases: null }).gaps?.length).toBeGreaterThan(0);
    expect(checkCutoff({ ...d, journals: [] }).gaps?.join()).toContain("536");
  });

  it("finds an invoice dated after opening but posted in the previous fiscal year", () => {
    const d = data([bill(781, { create_date: "2036-04-04", journal_date: "2036-03-28" }),
      bill(782, { create_date: "2036-03-28", journal_date: "2036-03-28" })]);
    expect(checkCutoff(d).findings).toMatchObject([{ count: 1, purchase_ids: [781] }]);
  });

  it("does not attribute unvalued later purchases to earlier years", () => {
    const d = data([bill(783), bill(784, { create_date: "2037-09-11", journal_date: "2037-09-11" })]);
    expect(checkCutoff({ ...d, invalidEur: new Set([2984]) })).toEqual({ findings: [] });
    const near = data([bill(785, { create_date: "2037-04-29", journal_date: "2037-04-29" })]);
    near.invalidEur = new Set([2985]);
    expect(checkCutoff(near).gaps).toBeUndefined();
    near.purchases![0].notes = "Teenuseperiood märts 2037";
    expect(checkCutoff(near).gaps?.join()).toContain("2985");
  });
});
