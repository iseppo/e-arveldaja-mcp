import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeRikLedger } from "../../../src/__fixtures__/fake-rik-ledger.js";
import { lightyearStatementCsv } from "../../../src/__fixtures__/lightyear-rows.js";
import { saveLightyearBookingFrequency } from "../../../src/accounting-rules.js";
import { COMPANY, CHART, LHV_A, company, camtFile, entry, seedCamt, seedConfirm, type CaseBuilder } from "../fixtures.js";

export const BUILDERS: Record<string, CaseBuilder> = {
  async N07(_work, setup) {
    const ledger = new FakeRikLedger({ companyName: COMPANY, bankAccounts: [LHV_A],
      accounts: [...CHART, { id: 1360, name: "Aruandvad isikud", type: "Varad" }] });
    const party = { name: "Kaja Kuu", iban: "EE181010220000000017" };
    const employee = ledger.addClient(party.name);
    const date = "2026-11-18";
    const movements: [number, string][] = [
      [-812, "Ülekanne"], [-731, "Töötasu september"], [812, "Kauba tagastus"],
      [-812, "Töötasu oktoober"], [-685, "Töötasu august"],
    ];
    const file = camtFile(setup, "n07.xml", LHV_A.iban, date, movements.map(([amount, text], i) =>
      entry(date, "N07BATCH" + String(852 + i).padStart(18, "0"), amount, party, text)));
    const ids = await seedCamt(ledger, file, LHV_A.dimensionId);
    const row = (word: string) => ids.find(id => String(ledger.transactions.get(id)!.description).includes(word))!;
    const keys = { draft: row("oktoober"), review: row("september"), linked: row("august"), unclear: row("Ülekanne"), reversal: row("tagastus") };
    if (new Set(Object.values(keys)).size !== 5 || Object.values(keys).some(id => !id)) throw new Error("N07 missing distinct rows");
    for (const id of ids) ledger.transactions.get(id)!.clients_id = employee;
    await seedConfirm(ledger, keys.review, 1360, 731);
    // Reproduce the owner's UI link in trusted setup. No payroll API is exposed.
    await seedConfirm(ledger, keys.linked, 2610, 685);
    Object.assign((ledger.transactions.get(keys.linked)!.items as object[])[0]!, { relation_table: "salary_payments", relation_id: 3047 });
    return { companies: [company(ledger)], evidence: [], keys };
  },

  async N13(work) {
    const ledger = new FakeRikLedger({ companyName: COMPANY, bankAccounts: [LHV_A], accounts: [
      { id: 1550, name: "Finantsinvesteeringud", type: "Varad" }, { id: 1120, name: "Lightyear konto", type: "Varad" },
      { id: 8330, name: "Tulu aktsiatelt ja osadelt", type: "Tulud" }, { id: 8335, name: "Kulu aktsiatelt ja osadelt", type: "Kulud" },
      { id: 8500, name: "Kasum/kahjum valuutakursi muutustest", type: "Kulud" },
    ] });
    const account = "SYNTHLY2";
    const file = join(work, "AccountStatement-LY-SYNTHLY2-2026-11-01_2026-11-30_en.csv");
    const keys: Record<string, number | string> = {};
    const rows = Array.from({ length: 213 }, (_, i) => {
      const ref = "OR-B" + (8245017 + i * 31);
      const day = String(2 + Math.floor(i / 10)).padStart(2, "0");
      const price = (5200 + i) / 100;
      if (i === 147) keys.fresh = ref;
      else {
        const id = ledger.seedManualJournal({ date: "2026-11-" + day, title: "Lightyear Buy VELA", document_number: "LY:" + ref,
          postings: [{ accounts_id: 1550, type: "D", amount: price }, { accounts_id: 1120, type: "C", amount: price }] });
        if (i === 194) {
          ledger.journals.get(id)!.registered = false;
          Object.assign(keys, { pending: ref, draft: id });
        }
      }
      return [day + "/11/2026 10:0" + (i % 10) + ":00", ref, "VELA", "EE0000000001", "Buy", "1", "EUR", price.toFixed(2), price.toFixed(2), "", "0", price.toFixed(2), "0"];
    });
    writeFileSync(file, lightyearStatementCsv(rows));
    saveLightyearBookingFrequency({ lightyear_account: account, frequency: "per_trade", effective_from: "2026-01-01" });
    return { companies: [company(ledger)], evidence: ["Fail: " + file], keys };
  },

  async N14() {
    const ledger = new FakeRikLedger({ companyName: COMPANY, bankAccounts: [LHV_A], accounts: [
      { id: 1180, name: "Antud laenud", type: "Varad", dimensions: [{ id: 61, title: "Laenusaaja A" }, { id: 62, title: "Laenusaaja B" }] },
      { id: 1516, name: "Ettemaksukonto", type: "Varad" }, { id: 2900, name: "Osakapital", type: "Omakapital" },
      { id: 3000, name: "Müügitulu", type: "Tulud" }, { id: 5000, name: "Tegevuskulud", type: "Kulud" },
      { id: 8610, name: "Pangatasud", type: "Kulud" },
    ] });
    const post = (date: string, title: string, accounts_id: number, value: number, dimension?: number) => {
      const amount = Math.abs(value);
      return ledger.seedManualJournal({ date, title, postings: [
        { accounts_id, accounts_dimensions_id: dimension, type: value > 0 ? "D" : "C", amount },
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: value > 0 ? "C" : "D", amount },
      ] });
    };
    const opening = post("2025-01-01", "Algbilanss", 2900, -18000);
    ledger.journals.get(opening)!.operation_type = "INITIAL";
    const loan = post("2025-10-12", "Laen", 1180, 6147, 61);
    post("2026-01-12", "Müük", 3000, -1439);
    post("2026-01-16", "Kulu", 5000, 264);
    post("2026-02-11", "Pangatasu", 8610, 17);
    post("2026-02-14", "Ettemaks", 1516, 456);
    for (let i = 0; i < 104; i++) post("2026-03-" + String(1 + i % 28).padStart(2, "0"), "Laen", 1180, 20, 62);
    const repayment = post("2026-09-11", "Laenu tagasimakse", 1180, -928, 61);
    post("2026-12-01", "Laenu tagasimakse", 1180, -732, 61);
    return { companies: [company(ledger)], evidence: [], keys: { loan, repayment } };
  },
};
