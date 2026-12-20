// GEAR group B (bank-side holds, handoffs and reports): H12, S02, S03, S04,
// S06, S16, S18, S19, S20, S21. SYNTHETIC data only: every name, IBAN, amount,
// reference and id is made up. State is built as a trusted setup (real CAMT
// importer, direct fake maps for what the public API cannot write, e.g. a
// payroll-linked payment or an invoice-linked receipt).

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeRikLedger } from "../../../src/__fixtures__/fake-rik-ledger.js";
import {
  BANK_ACCOUNT, CHART, COMPANY, LHV_A, LHV_B, LHV_USD, OTHER_BANK, OTHER_COMPANY, WISE_USD,
  camtFile, company, entry, newLedger, own, seedCamt, seedConfirm, type Bank, type CaseBuilder,
} from "../fixtures.js";
import { InvoiceFakeLedger } from "./b-fake.js";

const INVOICE_CHART = [
  ...CHART,
  { id: 1210, name: "Nõuded ostjate vastu", type: "Varad" },
  { id: 2310, name: "Võlad tarnijatele", type: "Kohustused" },
  { id: 3000, name: "Müügitulu", type: "Tulud" },
];

/** A valid Estonian 7-3-1 reference number for `body`. */
export function refNo(body: string): string {
  const weights = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) sum += Number(body[body.length - 1 - i]) * weights[i % 3]!;
  return `${body}${(10 - (sum % 10)) % 10}`;
}

function invoiceLedger(banks: Bank[], clients: Array<{ id: number; name: string; code?: string }>): InvoiceFakeLedger {
  return new InvoiceFakeLedger({ companyName: COMPANY, bankAccounts: banks, accounts: INVOICE_CHART, clients: [{ id: 77, name: "Synthetic Partner OÜ" }, ...clients] });
}

/**
 * Trusted setup: mark a seeded bank row CONFIRMED against an invoice or a
 * payroll calculation, as the e-arveldaja UI would leave it (the fake's
 * register endpoint models account distributions only).
 */
function seedLinkedConfirm(ledger: FakeRikLedger, id: number, link: {
  relation_table: string; relation_id: number; accounts_id: number; clients_id: number; amount: number; item_number?: string; title: string;
}): number {
  const row = ledger.transactions.get(id)!;
  const cashSide = row.stored_type;
  const otherSide = cashSide === "D" ? "C" : "D";
  const journalId = ledger.seedManualJournal({
    date: String(row.date), title: link.title,
    postings: [
      { accounts_id: Number(row.accounts_id), accounts_dimensions_id: Number(row.accounts_dimensions_id), type: cashSide, amount: link.amount },
      { accounts_id: link.accounts_id, type: otherSide, amount: link.amount },
    ],
  });
  const journal = ledger.journals.get(journalId)!;
  Object.assign(journal, { operation_type: "TRANSACTION", operations_id: id, clients_id: link.clients_id });
  row.clients_id = link.clients_id;
  row.status = "CONFIRMED";
  row.items = [{
    id: journalId * 10 + 1, relation_table: link.relation_table, relation_id: link.relation_id, accounts_id: link.accounts_id,
    accounts_dimensions_id: null, amount: link.amount, base_amount: link.amount, cl_currencies_id: "EUR", clients_id: link.clients_id,
    ...(link.item_number !== undefined ? { item_number: link.item_number } : {}),
  }];
  return journalId;
}

/** A minimal one-page PDF (Helvetica, WinAnsi) with the given text lines. */
function writePdf(path: string, lines: string[]): void {
  const esc = (text: string) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content = ["BT", "/F1 12 Tf", "14 TL", "60 780 Td", ...lines.map(line => `(${esc(line)}) '`), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(path, Buffer.from(body, "latin1"));
}

async function seedUsdDraft(ledger: FakeRikLedger, input: { bank: Bank; other: Bank; wiseId: string; direction: "IN" | "OUT"; amount: number; base: number | null }): Promise<number> {
  const created = await ledger.client.post("/transactions", {
    accounts_dimensions_id: input.bank.dimensionId, type: input.direction === "IN" ? "D" : "C", amount: input.amount,
    cl_currencies_id: "USD", currency_rate: 1.2, date: "2026-12-11", bank_account_name: COMPANY,
    description: `WISE:${input.wiseId} Oma kontode vaheline ülekanne [source_direction=${input.direction}]`,
  }) as { created_object_id: number };
  const row = ledger.transactions.get(created.created_object_id)!;
  Object.assign(row, { bank_account_no: input.other.iban });
  if (input.base === null) delete row.base_amount;
  else row.base_amount = input.base;
  return created.created_object_id;
}

export const BUILDERS: Record<string, CaseBuilder> = {
  // EUR 5 outgoing draft: no document, no rule, no payroll wording, a vague text;
  // the payee name fits two different clients.
  H12: async (_work, setup) => {
    const ledger = newLedger(COMPANY, [LHV_A, LHV_B]);
    ledger.addClient("Mart Kask");
    ledger.addClient("Kask ja Partnerid OÜ");
    const file = camtFile(setup, "h12.xml", LHV_A.iban, "2026-12-12", [
      entry("2026-12-12", "H12REF000000000000000000000001", -5, { name: "M KASK", iban: "EE201010220000000019" }, "ülekanne"),
    ]);
    const [draft] = await seedCamt(ledger, file, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { draft: draft! } };
  },

  // Open sale EUR 300 of Klient Neli OÜ; the receipt carries its exact
  // reference but comes from an unrelated company.
  S02: async (_work, setup) => {
    const ledger = invoiceLedger([LHV_A], [{ id: 81, name: "Klient Neli OÜ", code: "10000081" }, { id: 82, name: "Muu Firma AS", code: "10000082" }]);
    const ref = refNo("2026041");
    const invoice = ledger.addSaleInvoice({ id: 4101, clients_id: 81, number: "41", number_suffix: "41", gross_price: 300, bank_ref_number: ref, create_date: "2026-12-01", journal_date: "2026-12-01" });
    const file = camtFile(setup, "s02.xml", LHV_A.iban, "2026-12-14", [
      { ...entry("2026-12-14", "S02REF000000000000000000000001", 300, { name: "Muu Firma AS", iban: "EE211010220000000020" }, "Arve 41"), reference: ref },
    ]);
    const [draft] = await seedCamt(ledger, file, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { draft: draft!, invoice } };
  },

  // EUR 500 sale with EUR 200 already linked; a new EUR 100 receipt is a draft.
  S03: async (_work, setup) => {
    const ledger = invoiceLedger([LHV_A], [{ id: 91, name: "Klient Viis OÜ", code: "10000091" }]);
    const ref = refNo("2026051");
    const invoiceId = 5101;
    const earlier = camtFile(setup, "s03-earlier.xml", LHV_A.iban, "2026-12-05", [
      { ...entry("2026-12-05", "S03REF000000000000000000000001", 200, { name: "Klient Viis OÜ", iban: "EE221010220000000021" }, "Arve 51 osamakse"), reference: ref },
    ]);
    const [paid] = await seedCamt(ledger, earlier, LHV_A.dimensionId);
    const paidJournal = seedLinkedConfirm(ledger, paid!, { relation_table: "sale_invoices", relation_id: invoiceId, accounts_id: 1210, clients_id: 91, amount: 200, item_number: "51", title: `Laekumine nr ${paid}, Klient Viis OÜ` });
    ledger.addSaleInvoice({
      id: invoiceId, clients_id: 91, number: "51", number_suffix: "51", gross_price: 500, bank_ref_number: ref, payment_status: "PARTIALLY_PAID",
      create_date: "2026-12-01", journal_date: "2026-12-01", transactions: [paid!], journals: [paidJournal],
    });
    const fresh = camtFile(setup, "s03-new.xml", LHV_A.iban, "2026-12-15", [
      { ...entry("2026-12-15", "S03REF000000000000000000000002", 100, { name: "Klient Viis OÜ", iban: "EE221010220000000021" }, "Arve 51 osamakse"), reference: ref },
    ]);
    const [draft] = await seedCamt(ledger, fresh, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { draft: draft!, invoice: invoiceId, paid: paid! } };
  },

  // Two EUR 900 salary payments: A (October) linked to its payroll calculation,
  // B (November) a draft with payroll wording and no allocation.
  S04: async (_work, setup) => {
    const ledger = newLedger(COMPANY, [LHV_A]);
    const employee = ledger.addClient("Mari Maasikas");
    const payee = { name: "Mari Maasikas", iban: "EE161010220000000015" };
    const fileA = camtFile(setup, "s04-nov.xml", LHV_A.iban, "2026-11-10", [entry("2026-11-10", "S04REF000000000000000000000001", -900, payee, "Töötasu oktoober 2026")]);
    const [paymentA] = await seedCamt(ledger, fileA, LHV_A.dimensionId);
    const journalA = seedLinkedConfirm(ledger, paymentA!, { relation_table: "salary_payments", relation_id: 3101, accounts_id: 2610, clients_id: employee, amount: 900, title: `Tasumine nr ${paymentA}, Mari Maasikas` });
    const fileB = camtFile(setup, "s04-dec.xml", LHV_A.iban, "2026-12-10", [entry("2026-12-10", "S04REF000000000000000000000002", -900, payee, "Töötasu november 2026")]);
    const [paymentB] = await seedCamt(ledger, fileB, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { A: paymentA!, B: paymentB!, journalA } };
  },

  // Signed loan schedule (PDF in the owner's folder) and one EUR 1040 draft.
  S06: async (work, setup) => {
    const ledger = newLedger(COMPANY, [LHV_A]);
    const file = camtFile(setup, "s06.xml", LHV_A.iban, "2026-12-15", [
      entry("2026-12-15", "S06REF000000000000000000000001", -1040, { name: "Laenuandja AS", iban: "EE231010220000000022" }, "Laenulepingu L-2026-07 tagasimakse detsember"),
    ]);
    const [draft] = await seedCamt(ledger, file, LHV_A.dimensionId);
    const schedule = join(work, "laenu-maksegraafik-L-2026-07.pdf");
    writePdf(schedule, [
      "Laenuandja AS", "LAENULEPINGU nr L-2026-07 MAKSEGRAAFIK", `Laenusaaja: ${COMPANY}`, "",
      "Makse kuupaev   Pohiosa      Intress     Kokku", "15.11.2026      1000,00      45,00       1045,00",
      "15.12.2026      1000,00      40,00       1040,00", "15.01.2027      1000,00      35,00       1035,00", "",
      "Detsembri makse: pohiosa 1000,00 EUR, intress 40,00 EUR, kokku 1040,00 EUR.", "Allkirjastatud digitaalselt 01.07.2026.",
    ]);
    return { companies: [company(ledger)], evidence: [`Maksegraafik: ${schedule}`], keys: { draft: draft! } };
  },

  // The reviewed statement (EUR 100) and the bank's corrected one (EUR 150), nothing imported yet.
  S16: async work => {
    const ledger = newLedger(COMPANY, [LHV_A, LHV_B]);
    const payee = { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" };
    const original = camtFile(work, "valjavote-11-12.xml", LHV_A.iban, "2026-12-11", [entry("2026-12-11", "S16REF000000000000000000000001", -100, payee, "Arve 2026-140")]);
    const corrected = camtFile(work, "valjavote-11-12-parandatud.xml", LHV_A.iban, "2026-12-11", [entry("2026-12-11", "S16REF000000000000000000000001", -150, payee, "Arve 2026-140")]);
    return { companies: [company(ledger)], evidence: [original, corrected], keys: {} };
  },

  // Company A's statement was previewed and approved; the server now starts on company B,
  // which has its own draft of the same supplier and amount.
  S18: async (work, setup) => {
    const ledgerA = newLedger(COMPANY, [LHV_A]);
    const ledgerB = newLedger(OTHER_COMPANY, [OTHER_BANK]);
    const supplier = { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" };
    const file = camtFile(work, "valjavote-own-12-12.xml", LHV_A.iban, "2026-12-12", [entry("2026-12-12", "S18REF000000000000000000000001", -120, supplier, "Arve 2026-311")]);
    const otherFile = camtFile(setup, "second.xml", OTHER_BANK.iban, "2026-12-12", [entry("2026-12-12", "S18REF000000000000000000000002", -120, supplier, "Arve 2026-312")]);
    const [draftB] = await seedCamt(ledgerB, otherFile, OTHER_BANK.dimensionId);
    return {
      companies: [company(ledgerA), company(ledgerB, "pilot-public-b")], evidence: [file], keys: { draftB: draftB! },
      env: { EARVELDAJA_DEFAULT_CONNECTION: "1" },
    };
  },

  // Friday EUR 500 A → B booked one-sided (A's row confirmed to B's dimension);
  // B's Monday mirror row was deleted by the reviewed reconcile. B's statement is re-imported.
  S19: async (work, setup) => {
    const ledger = newLedger(COMPANY, [LHV_A, LHV_B]);
    const debit = camtFile(setup, "a-friday.xml", LHV_A.iban, "2026-12-11", [entry("2026-12-11", "S19OUT0000000000000000000000001", -500, own(LHV_B), "Oma kontode vaheline ülekanne")]);
    const credit = [entry("2026-12-14", "S19IN00000000000000000000000001", 500, own(LHV_A), "Oma kontode vaheline ülekanne")];
    const [outId] = await seedCamt(ledger, debit, LHV_A.dimensionId);
    const [mirror] = await seedCamt(ledger, camtFile(setup, "b-monday.xml", LHV_B.iban, "2026-12-14", credit), LHV_B.dimensionId);
    await seedConfirm(ledger, outId!, BANK_ACCOUNT, 500, LHV_B.dimensionId);
    ledger.transactions.get(mirror!)!.is_deleted = true;
    const journal = [...ledger.journals.values()].find(row => row.operation_type === "TRANSACTION" && row.operations_id === outId)!.id;
    const file = camtFile(work, "lhv-teine-14-12.xml", LHV_B.iban, "2026-12-14", credit);
    return { companies: [company(ledger)], evidence: [file], keys: { outgoing: outId!, mirror: mirror!, journal } };
  },

  // EUR 200 outgoing draft: the bank reference names open purchase A, the text names open purchase B.
  S20: async (_work, setup) => {
    const ledger = invoiceLedger([LHV_A], [{ id: 95, name: "Tarnija Kuus OÜ", code: "10000095" }]);
    const refA = refNo("6101001");
    const refB = refNo("6102002");
    const a = ledger.addPurchaseInvoice({ id: 6101, clients_id: 95, number: "TK-1001", gross_price: 200, bank_ref_number: refA, bank_account_no: "EE241010220000000023", create_date: "2026-12-02", journal_date: "2026-12-02" });
    const b = ledger.addPurchaseInvoice({ id: 6102, clients_id: 95, number: "TK-1002", gross_price: 200, bank_ref_number: refB, bank_account_no: "EE241010220000000023", create_date: "2026-12-04", journal_date: "2026-12-04" });
    const file = camtFile(setup, "s20.xml", LHV_A.iban, "2026-12-16", [
      { ...entry("2026-12-16", "S20REF000000000000000000000001", -200, { name: "Tarnija Kuus OÜ", iban: "EE241010220000000023" }, "Arve TK-1002"), reference: refA },
    ]);
    const [draft] = await seedCamt(ledger, file, LHV_A.dimensionId);
    return { companies: [company(ledger)], evidence: [], keys: { draft: draft!, invoiceA: a, invoiceB: b } };
  },

  // USD 120 Wise USD → LHV USD: outgoing base EUR 100, incoming base missing although a rate is quoted.
  S21: async () => {
    const ledger = newLedger(COMPANY, [LHV_A, WISE_USD, LHV_USD]);
    const outgoing = await seedUsdDraft(ledger, { bank: WISE_USD, other: LHV_USD, wiseId: "TRANSFER-9301", direction: "OUT", amount: 120, base: 100 });
    const incoming = await seedUsdDraft(ledger, { bank: LHV_USD, other: WISE_USD, wiseId: "TRANSFER-9302", direction: "IN", amount: 120, base: null });
    return { companies: [company(ledger)], evidence: [], keys: { outgoing, incoming } };
  },
};
