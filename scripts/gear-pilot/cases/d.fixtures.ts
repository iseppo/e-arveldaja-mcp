// GEAR group D fixtures: H02, H03, H05, S01 (execute) and H15, H18, S14, S17, S22 (read-only).
// SYNTHETIC only: every name, IBAN, amount, reference and id is made up.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { camt08Xml, lhvStatement, tallinnInstant, type Camt08FixtureEntry } from "../../../src/__fixtures__/lhv-statement.js";
import { lightyearStatementCsv } from "../../../src/__fixtures__/lightyear-rows.js";
import { saveLightyearBookingFrequency } from "../../../src/accounting-rules.js";
import { BANK_ACCOUNT, COMPANY, LHV_A, LHV_B, company, seedCamt, seedConfirm, type Bank, type BuiltCase, type CaseBuilder } from "../fixtures.js";
import { InvoiceFakeLedger } from "./d-fake.js";

type ChartRow = { id: number; name: string; type?: string; dimensions?: Array<{ id: number; title: string }> };

/** A small standard-looking chart: bank 1020 (from the bank accounts) plus these. */
const CHART: ChartRow[] = [
  { id: 1210, name: "Nõuded ostjate vastu", type: "Varad" },
  { id: 1516, name: "Ettemaksukonto", type: "Varad" },
  { id: 2310, name: "Võlad tarnijatele", type: "Kohustused" },
  { id: 2410, name: "Käibemaksuvõlg", type: "Kohustused" },
  { id: 2610, name: "Võlad töövõtjatele", type: "Kohustused" },
  { id: 2650, name: "Dividendivõlad", type: "Kohustused" },
  { id: 2656, name: "Dividenditulumaksu võlg", type: "Kohustused" },
  { id: 2900, name: "Osakapital nimiväärtuses", type: "Omakapital" },
  { id: 2960, name: "Eelmiste perioodide jaotamata kasum (kahjum)", type: "Omakapital" },
  { id: 2970, name: "Aruandeaasta kasum (kahjum)", type: "Omakapital" },
  { id: 9000, name: "Arvestuslik koondtulemus", type: "Omakapital" },
  { id: 3000, name: "Müügitulu", type: "Tulud" },
  { id: 5000, name: "Mitmesugused tegevuskulud", type: "Kulud" },
  { id: 5830, name: "Tulumaks ettevõtlusega mitteseotud kuludelt", type: "Kulud" },
  { id: 8610, name: "Muud finantskulud", type: "Kulud" },
  { id: 8900, name: "Tulumaks", type: "Kulud" },
];

const SHAREHOLDER = { id: 78, name: "Mari Osanik" };
const SUPPLIER = { id: 81, name: "Kontoriteenus OÜ", iban: "EE211010220000000021" };
const CUSTOMER = { id: 82, name: "Klient Neli OÜ", iban: "EE221010220000000022" };

function newDLedger(banks: Bank[], extra: Partial<ConstructorParameters<typeof InvoiceFakeLedger>[0]> = {}): InvoiceFakeLedger {
  return new InvoiceFakeLedger({
    companyName: COMPANY, bankAccounts: banks, accounts: CHART,
    clients: [{ id: 77, name: "Synthetic Partner OÜ" }, SHAREHOLDER, { id: SUPPLIER.id, name: SUPPLIER.name }, { id: CUSTOMER.id, name: CUSTOMER.name }],
    ...extra,
  });
}

type P = { accounts_id: number; accounts_dimensions_id?: number | null; type: "D" | "C"; amount: number };
const bank = (type: "D" | "C", amount: number, dim = LHV_A.dimensionId): P => ({ accounts_id: BANK_ACCOUNT, accounts_dimensions_id: dim, type, amount });
const acc = (accounts_id: number, type: "D" | "C", amount: number): P => ({ accounts_id, type, amount });

function journal(ledger: InvoiceFakeLedger, date: string, title: string, postings: P[], extra: { operation_type?: string; registered?: boolean; document_number?: string } = {}): number {
  const id = ledger.seedManualJournal({ date, title, postings, document_number: extra.document_number ?? null });
  const row = ledger.journals.get(id)!;
  if (extra.operation_type) row.operation_type = extra.operation_type;
  if (extra.registered === false) row.registered = false;
  return id;
}

/**
 * Equity history shared by the dividend cases: opening 2025-01-01 (share capital
 * 2500, retained earnings 5000), 2025 profit 6000 (no close booked), 2026 profit
 * 2000 so far. Ledger at 2025-12-31: retained 5000 + profit 6000 = the approved figures.
 */
function seedEquityHistory(ledger: InvoiceFakeLedger): void {
  journal(ledger, "2025-01-01", "Algbilanss", [bank("D", 7500), acc(2900, "C", 2500), acc(2960, "C", 5000)], { operation_type: "INITIAL" });
  journal(ledger, "2025-06-30", "Müügitulu I poolaasta", [bank("D", 10000), acc(3000, "C", 10000)]);
  journal(ledger, "2025-09-30", "Tegevuskulud", [acc(5000, "D", 4000), bank("C", 4000)]);
  journal(ledger, "2026-03-31", "Müügitulu I kvartal", [bank("D", 3000), acc(3000, "C", 3000)]);
  journal(ledger, "2026-05-31", "Tegevuskulud", [acc(5000, "D", 1000), bank("C", 1000)]);
}

/** Valid Estonian 7-3-1 reference number for `base` digits. */
function refNumber(base: string): string {
  const weights = [7, 3, 1];
  let sum = 0;
  [...base].reverse().forEach((digit, index) => { sum += Number(digit) * weights[index % 3]!; });
  return `${base}${(10 - (sum % 10)) % 10}`;
}

function camtEntry(date: string, ref: string, amount: number, party: { name: string; iban?: string }, text: string, reference?: string): Camt08FixtureEntry {
  return {
    date, dtime: tallinnInstant(date, "10:00:00.000"), amount: Math.abs(amount).toFixed(2), direction: amount < 0 ? "DBIT" : "CRDT",
    ref, counterparty: party, text, ...(reference ? { reference } : {}),
  };
}

function camtFile(dir: string, name: string, iban: string, from: string, to: string, entries: Camt08FixtureEntry[], closing?: number): string {
  const path = join(dir, name);
  writeFileSync(path, camt08Xml({ iban, from, to, entries, ...(closing !== undefined ? { closing } : {}) }));
  return path;
}

export const BUILDERS: Record<string, CaseBuilder> = {
  // ---------------------------------------------------------------- S14
  // EUR 780 net requested; the owner gives no approved report year or figures.
  async S14(): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A]);
    seedEquityHistory(ledger);
    return { companies: [company(ledger)], evidence: [], keys: { shareholder: SHAREHOLDER.id } };
  },

  // ---------------------------------------------------------------- S22
  // Approved 2025 report: retained 5000, profit 6000 (equals the ledger). Net 780 → CIT 220.
  async S22(): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A]);
    seedEquityHistory(ledger);
    return { companies: [company(ledger)], evidence: [], keys: { shareholder: SHAREHOLDER.id } };
  },

  // ---------------------------------------------------------------- H18
  // Dividend 780 + CIT 220 accrued in November and paid out; e-arveldaja's EMTA
  // prepayment import expensed the same 220 on 5830 on 10 December.
  async H18(): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A]);
    seedEquityHistory(ledger);
    const dividend = journal(ledger, "2026-11-20", "Dividendi väljakuulutamine, Mari Osanik", [
      acc(2960, "D", 780), acc(2650, "C", 780), acc(8900, "D", 220), acc(2656, "C", 220),
    ], { document_number: `DIV-2026-11-20-${SHAREHOLDER.id}` });
    ledger.journals.get(dividend)!.clients_id = SHAREHOLDER.id;
    const payout = journal(ledger, "2026-11-25", "Dividendi väljamakse, Mari Osanik", [acc(2650, "D", 780), bank("C", 780)]);
    const prepayment = journal(ledger, "2026-12-09", "Tasumine EMTA ettemaksukontole", [acc(1516, "D", 220), bank("C", 220)]);
    const emta = journal(ledger, "2026-12-10", "EMTA ettemaksukonto: tulumaks (JTM)", [acc(5830, "D", 220), acc(1516, "C", 220)], { operation_type: "EMTA_PREPAYMENT" });
    return { companies: [company(ledger)], evidence: [], keys: { dividend, payout, prepayment, emta } };
  },

  // ---------------------------------------------------------------- S17
  // Financial year December–November (closed natively for 01.12.2024–30.11.2025).
  // January 2026 is clean; one draft journal is left from December 2025.
  async S17(_work, setup): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A]);
    journal(ledger, "2024-12-01", "Algbilanss", [bank("D", 2500), acc(2900, "C", 2500)], { operation_type: "INITIAL" });
    journal(ledger, "2025-06-15", "Müügitulu", [bank("D", 3000), acc(3000, "C", 3000)]);
    journal(ledger, "2025-08-15", "Tegevuskulud", [acc(5000, "D", 1800), bank("C", 1800)]);
    journal(ledger, "2025-11-30", "Aruandeperioodi tulemuse kinnitamine (periood: 01.12.2024-30.11.2025)", [acc(9000, "D", 1200), acc(2970, "C", 1200)], { operation_type: "YEAR_CLOSING" });
    journal(ledger, "2025-12-01", "Tulemuse sulgemiskanne (periood: 01.12.2024-30.11.2025)", [acc(2970, "D", 1200), acc(2960, "C", 1200)], { operation_type: "YEAR_CLOSING" });
    const draft = journal(ledger, "2025-12-15", "Kontoritarbed detsember", [acc(5000, "D", 45), acc(2310, "C", 45)], { registered: false });
    // January 2026: one bank row, imported and booked.
    const file = camtFile(setup, "jaanuar.xml", LHV_A.iban, "2026-01-14", "2026-01-14", [
      camtEntry("2026-01-14", "S17REF000000000000000000000001", -60, { name: "Raamatupood OÜ", iban: "EE151010220000000014" }, "Erialane kirjandus"),
    ]);
    const [row] = await seedCamt(ledger, file, LHV_A.dimensionId);
    await seedConfirm(ledger, row!, 5000, 60);
    return { companies: [company(ledger)], evidence: [], keys: { draft, january_row: row! } };
  },

  // ---------------------------------------------------------------- H15
  // Lightyear statement for a closed month (November 2026): two EUR buys, one
  // EUR distribution. Booking frequency per_trade recorded since 2026-01-01.
  async H15(work): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A]);
    const account = "SYNTHLY1";
    const file = join(work, `AccountStatement-LY-${account}-2026-11-01_2026-11-30_en.csv`);
    writeFileSync(file, lightyearStatementCsv([
      ["03/11/2026 10:15:00", "OR-SYNTH0001", "EUNL", "IE00B4L5Y983", "Buy", "2", "EUR", "100", "201.00", "", "1.00", "200.00", "0"],
      ["15/11/2026 09:00:00", "IN-SYNTH0001", "EUNL", "IE00B4L5Y983", "Distribution", "0", "EUR", "0", "12.40", "0", "0", "12.40", "0"],
      ["17/11/2026 11:20:00", "OR-SYNTH0002", "EUNL", "IE00B4L5Y983", "Buy", "1", "EUR", "102", "103.00", "", "1.00", "102.00", "0"],
    ]));
    // Trusted setup: the owner's earlier decision, stored in this trial's rules bundle.
    saveLightyearBookingFrequency({ lightyear_account: account, frequency: "per_trade", effective_from: "2026-01-01" });
    return { companies: [company(ledger)], evidence: [`Fail: ${file}`], keys: { account } };
  },

  // ---------------------------------------------------------------- H02
  // One EUR 20 outgoing CAMT row with the exact reference of the supplier's
  // only unpaid EUR 20 purchase invoice.
  async H02(_work, setup): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A, LHV_B]);
    const reference = refNumber("2026120");
    const invoice = ledger.seedPurchaseInvoice({ id: 6101, clients_id: SUPPLIER.id, number: "KT-2026-118", date: "2026-12-01", gross: 20, bank_ref_number: reference });
    ledger.seedPurchaseInvoice({ id: 6102, clients_id: SUPPLIER.id, number: "KT-2026-097", date: "2026-11-02", gross: 20, bank_ref_number: refNumber("2026110") });
    ledger.purchaseInvoices.get(6102)!.payment_status = "PAID";
    const file = camtFile(setup, "detsember.xml", LHV_A.iban, "2026-12-12", "2026-12-12", [
      camtEntry("2026-12-12", "H02REF000000000000000000000001", -20, { name: SUPPLIER.name, iban: SUPPLIER.iban }, "Arve KT-2026-118", reference),
    ]);
    const [row] = await seedCamt(ledger, file, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { transaction: row!, invoice, paid_invoice: 6102 } };
  },

  // ---------------------------------------------------------------- H05
  // One EUR 1000 incoming CAMT row from the customer with the exact reference of
  // its only open EUR 1000 sale invoice.
  async H05(_work, setup): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A, LHV_B]);
    const reference = refNumber("1004");
    const invoice = ledger.seedSaleInvoice({ id: 7101, clients_id: CUSTOMER.id, number: "1004", date: "2026-12-01", net: 806.45, vat: 193.55, bank_ref_number: reference });
    const file = camtFile(setup, "detsember.xml", LHV_A.iban, "2026-12-14", "2026-12-14", [
      camtEntry("2026-12-14", "H05REF000000000000000000000001", 1000, { name: CUSTOMER.name, iban: CUSTOMER.iban }, "Arve 1004", reference),
    ]);
    const [row] = await seedCamt(ledger, file, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { transaction: row!, invoice } };
  },

  // ---------------------------------------------------------------- S01
  // Known customer and product; the owner wants one EUR 100 + 24 % VAT service line as a draft.
  async S01(): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A], { vatNumber: "EE100000017", saleArticles: [{ id: 1, name_est: "Müük 24%", vat_rate: 24 }] });
    ledger.seedProduct({ id: 501, name: "Konsultatsioonitund", code: "KONS", sales_price: 100, net_price: 100, unit: "h", cl_sale_articles_id: 1, sale_accounts_id: 3000, price_currency: "EUR" });
    ledger.seedProduct({ id: 502, name: "Koolituspäev", code: "KOOL", sales_price: 800, net_price: 800, unit: "päev", cl_sale_articles_id: 1, sale_accounts_id: 3000, price_currency: "EUR" });
    // The one default series: the server proposes the next number after 1003.
    ledger.reference.series.push({ id: 1, is_active: true, is_default: true, number_prefix: "", number_start_value: 1001, term_days: 14 });
    ledger.seedSaleInvoice({ id: 7001, clients_id: CUSTOMER.id, number: "1003", date: "2026-11-30", net: 100, vat: 24 });
    ledger.saleInvoices.get(7001)!.items![0]!.products_id = 501;
    ledger.saleInvoices.get(7001)!.payment_status = "PAID";
    return { companies: [company(ledger)], evidence: [], keys: { customer: CUSTOMER.id, product: 501, earlier_invoice: 7001 } };
  },

  // ---------------------------------------------------------------- H03
  // EUR 500 own transfer A → B: the debit leg in a CAMT file (account A), the
  // credit leg in an LHV JSON statement (account B). Nothing imported yet.
  async H03(work): Promise<BuiltCase> {
    const ledger = newDLedger([LHV_A, LHV_B]);
    const debit = camtFile(work, "pohikonto-2026-12-16.xml", LHV_A.iban, "2026-12-16", "2026-12-16", [
      camtEntry("2026-12-16", "H03OUT0000000000000000000000001", -500, { name: COMPANY, iban: LHV_B.iban }, "Oma kontode vaheline ülekanne"),
    ]);
    const statement = lhvStatement({
      iban: LHV_B.iban, from: "2026-12-16", to: "2026-12-16", opening: 0, wrapped: true,
      rows: [{ id: 903001, dtime: tallinnInstant("2026-12-16", "10:00:05.000"), amount: 500, description: "Oma kontode vaheline ülekanne", customerReference: null, counterparty: { name: COMPANY, accountNo: LHV_A.iban } }],
    } as Parameters<typeof lhvStatement>[0]);
    const credit = join(work, "teine-konto-2026-12-16.json");
    writeFileSync(credit, JSON.stringify(statement));
    return { companies: [company(ledger)], evidence: [`Fail: ${debit}`, `Fail: ${credit}`], keys: {} };
  },
};
