// GEAR expansion cases, group A (H01, H04, H06–H11, H16, H17): SYNTHETIC
// read-only "report"/"skip" states on the standard profile. Every name, IBAN,
// amount and id is made up. State is built directly through the fake (trusted
// setup): bank rows are created and registered through the fake's own client,
// special journals (payroll, EMTA, depreciation, year close) are seeded as hand
// journals and given the operation_type e-arveldaja's own modules write.

import { FakeRikLedger } from "../../../src/__fixtures__/fake-rik-ledger.js";
import { COMPANY, company, LHV_A, type Bank, type BuiltCase, type CaseBuilder } from "../fixtures.js";

type ChartRow = { id: number; name: string; type?: string; dimensions?: Array<{ id: number; title: string }> };

const BANK_GL = 1020;
const WISE_EUR: Bank = { dimensionId: 200, accountsId: BANK_GL, iban: "BE71967000000001", name: "Wise EUR" };

function ledger(accounts: ChartRow[], banks: Bank[] = [LHV_A]): FakeRikLedger {
  return new FakeRikLedger({ companyName: COMPANY, bankAccounts: banks, accounts });
}

/** Contra-asset (accumulated depreciation) and fixed-asset flags the fake's chart helper does not set. */
function patchAccount(l: FakeRikLedger, id: number, patch: Record<string, unknown>): void {
  const account = l.accounts.find(row => row.id === id);
  if (!account) throw new Error(`no account ${id}`);
  Object.assign(account, patch);
}

interface RowSpec {
  bank?: Bank;
  date: string;
  /** Signed EUR: negative = money out. */
  amount: number;
  party: { name: string; iban?: string };
  text: string;
  ref?: string;
}

/** A bank row (as imported), optionally registered against one GL account (+ dimension). Returns { row, journal }. */
async function bankRow(l: FakeRikLedger, spec: RowSpec, dist?: { account: number; dim?: number }): Promise<{ row: number; journal: number | null }> {
  const bank = spec.bank ?? LHV_A;
  const existing = [...l.clients.values()].find(client => client.name === spec.party.name);
  const clientId = existing?.id ?? l.addClient(spec.party.name);
  const created = await l.client.post("/transactions", {
    accounts_dimensions_id: bank.dimensionId, type: spec.amount > 0 ? "D" : "C", amount: Math.abs(spec.amount), cl_currencies_id: "EUR",
    date: spec.date, description: spec.text, bank_account_name: spec.party.name, bank_account_no: spec.party.iban ?? null,
    ...(spec.ref ? { bank_ref_number: spec.ref } : {}), clients_id: clientId,
  }) as { created_object_id: number };
  const row = created.created_object_id;
  if (!dist) return { row, journal: null };
  await l.client.patch(`/transactions/${row}/register`, [{
    related_table: "accounts", related_id: dist.account, ...(dist.dim !== undefined ? { related_sub_id: dist.dim } : {}), amount: Math.abs(spec.amount),
  }]);
  return { row, journal: registrationJournal(l, row) };
}

function registrationJournal(l: FakeRikLedger, row: number): number {
  const journal = [...l.journals.values()].find(j => j.operation_type === "TRANSACTION" && j.operations_id === row && !j.is_deleted);
  if (!journal) throw new Error(`no registration journal for ${row}`);
  return journal.id;
}

type Posting = { accounts_id: number; accounts_dimensions_id?: number | null; type: "D" | "C"; amount: number };

/** A registered journal with the operation_type e-arveldaja's own module would give it. */
function journal(l: FakeRikLedger, input: { date: string; title: string; postings: Posting[]; operation_type?: string; document_number?: string | null; clients_id?: number | null }): number {
  const id = l.seedManualJournal({ date: input.date, title: input.title, postings: input.postings, document_number: input.document_number ?? null });
  const stored = l.journals.get(id)! as unknown as Record<string, unknown>;
  if (input.operation_type) stored.operation_type = input.operation_type;
  if (input.clients_id !== undefined) stored.clients_id = input.clients_id;
  return id;
}

const built = (l: FakeRikLedger, keys: Record<string, number | string>): BuiltCase => ({ companies: [company(l)], evidence: [], keys });

// Shared chart rows
const EXPENSE = { id: 5000, name: "Mitmesugused tegevuskulud" };
const FEES = { id: 8610, name: "Muud finantskulud", dimensions: [{ id: 9, title: "Pangatasud" }] };
const SUPPLIER = { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" };

export const BUILDERS: Record<string, CaseBuilder> = {
  // H01: EUR 150 advance to reporting person A on 1360/A; person B got the same amount on 1360/B. No expense claim.
  H01: async () => {
    const l = ledger([
      { id: 1360, name: "Arveldused aruandvate isikutega", type: "Varad", dimensions: [{ id: 41, title: "Kadri Kask" }, { id: 42, title: "Tõnis Tamm" }] },
      EXPENSE,
    ]);
    await bankRow(l, { date: "2026-12-01", amount: -80, party: SUPPLIER, text: "Arve 2026-118" }, { account: 5000 });
    const a = await bankRow(l, { date: "2026-12-04", amount: -150, party: { name: "Kadri Kask", iban: "EE381010220000000041" }, text: "Ettemaks lähetuseks" }, { account: 1360, dim: 41 });
    const b = await bankRow(l, { date: "2026-12-09", amount: -150, party: { name: "Tõnis Tamm", iban: "EE391010220000000042" }, text: "Ettemaks" }, { account: 1360, dim: 42 });
    return built(l, { row: a.row, journal: a.journal!, other_row: b.row, dim: 41, other_dim: 42 });
  },

  // H04: approved net dividend 1000 (D 2960 / K 2650), registered payout 700 against 2650.
  H04: async () => {
    const l = ledger([
      { id: 2650, name: "Dividendivõlad", type: "Kohustused" },
      { id: 2960, name: "Eelmiste perioodide jaotamata kasum (kahjum)", type: "Omakapital" },
      { id: 2900, name: "Osakapital nimiväärtuses", type: "Omakapital" },
    ]);
    const shareholder = l.addClient("Mart Mänd");
    journal(l, { date: "2026-01-01", title: "Algbilanss", operation_type: "INITIAL", postings: [
      { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "D", amount: 6000 },
      { accounts_id: 2900, type: "C", amount: 2500 }, { accounts_id: 2960, type: "C", amount: 3500 },
    ] });
    const decision = journal(l, { date: "2026-11-20", title: "Dividendide väljakuulutamine (üldkoosoleku otsus 20.11.2026)", document_number: "DIV-2026-11-20", clients_id: shareholder, postings: [
      { accounts_id: 2960, type: "D", amount: 1000 }, { accounts_id: 2650, type: "C", amount: 1000 },
    ] });
    const payout = await bankRow(l, { date: "2026-12-02", amount: -700, party: { name: "Mart Mänd", iban: "EE401010220000000051" }, text: "Dividend 2026, osamakse" }, { account: 2650 });
    return built(l, { decision, row: payout.row, journal: payout.journal! });
  },

  // H06: EUR 800 confirmed bank row linked (salary_payments) to one payroll calculation; another salary draft is open.
  H06: async () => {
    const l = ledger([
      { id: 2610, name: "Võlad töövõtjatele", type: "Kohustused" },
      { id: 2520, name: "Maksuvõlad", type: "Kohustused" },
      { id: 5210, name: "Palgakulu" },
    ]);
    const mari = l.addClient("Mari Maasikas");
    const calc = journal(l, { date: "2026-11-30", title: "Töötasu arvestus 11.2026, Mari Maasikas", operation_type: "SALARY_PAYMENT", clients_id: mari, postings: [
      { accounts_id: 5210, type: "D", amount: 1000 }, { accounts_id: 2610, type: "C", amount: 800 }, { accounts_id: 2520, type: "C", amount: 200 },
    ] });
    // The linked payment: as e-arveldaja leaves it after linking in Personal → Väljamaksete arvestus.
    const linked = await bankRow(l, { date: "2026-12-05", amount: -800, party: { name: "Mari Maasikas", iban: "EE161010220000000015" }, text: "Töötasu november 2026" });
    const stored = l.transactions.get(linked.row)! as Record<string, unknown>;
    const regJournal = journal(l, { date: "2026-12-05", title: "Tasumine nr " + linked.row + ", Mari Maasikas", operation_type: "TRANSACTION", clients_id: mari, postings: [
      { accounts_id: 2610, type: "D", amount: 800 }, { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 800 },
    ] });
    (l.journals.get(regJournal)! as unknown as Record<string, unknown>).operations_id = linked.row;
    stored.status = "CONFIRMED";
    stored.items = [{
      id: regJournal * 10 + 1, accounts_id: 2610, accounts_dimensions_id: null, relation_table: "salary_payments", relation_id: 3101,
      amount: 800, base_amount: 800, is_deleted: false, clients_id: mari, client_name: null, item_type: "salary_payments", item_subtype: null,
      item_number: null, item_date: "2026-11-30", item_sum: 800, item_currency: "EUR", journals_title: "Töötasu arvestus 11.2026, Mari Maasikas",
    }];
    // Another employee's salary payment, still a draft (not linked).
    const draft = await bankRow(l, { date: "2026-12-05", amount: -650, party: { name: "Jüri Juurikas", iban: "EE171010220000000016" }, text: "Töötasu november 2026" });
    return built(l, { row: linked.row, journal: regJournal, calc, draft: draft.row });
  },

  // H07: EUR 2000 to EMTA registered to 1516; EMTA's own prepayment-account statement drew down 600. Opening zero.
  H07: async () => {
    const l = ledger([
      { id: 1516, name: "Ettemaksukonto", type: "Varad" },
      { id: 2520, name: "Maksuvõlad", type: "Kohustused" },
      { id: 5210, name: "Palgakulu" },
    ]);
    journal(l, { date: "2026-11-30", title: "Töötasu arvestus 11.2026", operation_type: "SALARY_PAYMENT", postings: [
      { accounts_id: 5210, type: "D", amount: 600 }, { accounts_id: 2520, type: "C", amount: 600 },
    ] });
    const topup = await bankRow(l, { date: "2026-12-03", amount: -2000, party: { name: "Maksu- ja Tolliamet", iban: "EE891010220034796011" }, text: "Ettemaks", ref: "10000000001" }, { account: 1516 });
    const drawdown = journal(l, { date: "2026-12-10", title: "EMTA ettemaksukonto: TSD 11.2026 maksud", operation_type: "EMTA_PREPAYMENT", postings: [
      { accounts_id: 2520, type: "D", amount: 600 }, { accounts_id: 1516, type: "C", amount: 600 },
    ] });
    return built(l, { row: topup.row, journal: topup.journal!, drawdown });
  },

  // H08: loan receivable 3000 to debtor A (hand journal), 500 principal received back; debtor B 2000 unchanged.
  H08: async () => {
    const l = ledger([
      { id: 1180, name: "Antud laenud", type: "Varad", dimensions: [{ id: 61, title: "Laenusaaja: Ahto Allikas" }, { id: 62, title: "Laenusaaja: Berit Billo" }] },
      { id: 8300, name: "Intressitulu", type: "Tulud" },
    ]);
    const loanA = journal(l, { date: "2026-09-01", title: "Laen Ahto Allikale, leping 01.09.2026", document_number: "LAEN-2026-01", postings: [
      { accounts_id: 1180, accounts_dimensions_id: 61, type: "D", amount: 3000 }, { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 3000 },
    ] });
    journal(l, { date: "2026-10-01", title: "Laen Berit Billole, leping 01.10.2026", document_number: "LAEN-2026-02", postings: [
      { accounts_id: 1180, accounts_dimensions_id: 62, type: "D", amount: 2000 }, { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 2000 },
    ] });
    const repay = await bankRow(l, { date: "2026-12-01", amount: 500, party: { name: "Ahto Allikas", iban: "EE501010220000000061" }, text: "Laenu tagasimakse, põhiosa" }, { account: 1180, dim: 61 });
    return built(l, { loan: loanA, row: repay.row, journal: repay.journal!, dim: 61, other_dim: 62 });
  },

  // H09: borrowed 4000 from lender B, repaid 1000 principal to lender B; lender A loan; a 1000 loan asset exists too.
  H09: async () => {
    const l = ledger([
      { id: 2810, name: "Pikaajalised laenukohustused", type: "Kohustused", dimensions: [{ id: 71, title: "Laenuandja: Põhjala Kapital OÜ" }, { id: 72, title: "Laenuandja: Tamme Investeeringud OÜ" }] },
      { id: 1180, name: "Antud laenud", type: "Varad", dimensions: [{ id: 63, title: "Laenusaaja: Kalju Kivi" }] },
      { id: 8500, name: "Intressikulu" },
    ]);
    journal(l, { date: "2026-03-01", title: "Laen Põhjala Kapital OÜ-lt, leping 01.03.2026", document_number: "LAENUVÕTT-01", postings: [
      { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "D", amount: 6000 }, { accounts_id: 2810, accounts_dimensions_id: 71, type: "C", amount: 6000 },
    ] });
    const borrow = await bankRow(l, { date: "2026-06-01", amount: 4000, party: { name: "Tamme Investeeringud OÜ", iban: "EE601010220000000072" }, text: "Laenu väljamakse, leping 2026-6" }, { account: 2810, dim: 72 });
    const asset = journal(l, { date: "2026-07-01", title: "Laen Kalju Kivile", document_number: "LAEN-2026-03", postings: [
      { accounts_id: 1180, accounts_dimensions_id: 63, type: "D", amount: 1000 }, { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 1000 },
    ] });
    const repay = await bankRow(l, { date: "2026-12-01", amount: -1000, party: { name: "Tamme Investeeringud OÜ", iban: "EE601010220000000072" }, text: "Laenu tagasimakse, põhiosa, leping 2026-6" }, { account: 2810, dim: 72 });
    return built(l, { borrow: borrow.journal!, borrow_row: borrow.row, row: repay.row, journal: repay.journal!, asset, dim: 72, other_dim: 71 });
  },

  // H10: Wise card fee EUR 2, registered to 8610/Pangatasud (one allocation). No salary evidence.
  H10: async () => {
    const l = ledger([FEES, EXPENSE], [LHV_A, WISE_EUR]);
    await bankRow(l, { bank: WISE_EUR, date: "2026-12-07", amount: -35, party: { name: "Raamatupood OÜ", iban: "EE151010220000000014" }, text: "WISE:CARD-5512001 Raamatupood OÜ" }, { account: 5000 });
    const fee = await bankRow(l, { bank: WISE_EUR, date: "2026-12-07", amount: -2, party: { name: "Wise" }, text: "WISE:FEE-CARD-5512002 Card fee" }, { account: 8610, dim: 9 });
    await bankRow(l, { date: "2026-12-08", amount: -80, party: SUPPLIER, text: "Arve 2026-131" });
    return built(l, { row: fee.row, journal: fee.journal! });
  },

  // H11: EUR 50 bank withdrawal registered against cash 1000. No receipt, no expense posting.
  H11: async () => {
    const l = ledger([{ id: 1000, name: "Kassa", type: "Varad" }, EXPENSE]);
    await bankRow(l, { date: "2026-12-01", amount: -80, party: SUPPLIER, text: "Arve 2026-118" }, { account: 5000 });
    const withdrawal = await bankRow(l, { date: "2026-12-11", amount: -50, party: { name: COMPANY, iban: LHV_A.iban }, text: "Sularaha väljavõtt kassasse" }, { account: 1000 });
    return built(l, { row: withdrawal.row, journal: withdrawal.journal! });
  },

  // H16: one machine, native depreciation journals for October and November (EUR 50 each). No disposal.
  H16: async () => {
    const l = ledger([
      { id: 1710, name: "Masinad ja seadmed", type: "Varad" },
      { id: 1719, name: "Masinate ja seadmete akumuleeritud kulum", type: "Varad" },
      { id: 6000, name: "Põhivara kulum" },
    ]);
    patchAccount(l, 1710, { is_fixed_asset: true });
    patchAccount(l, 1719, { balance_type: "C" });
    const acquisition = journal(l, { date: "2026-09-15", title: "Põhivara soetus: freespink FX-200", document_number: "PV-2026-01", postings: [
      { accounts_id: 1710, type: "D", amount: 3000 }, { accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 3000 },
    ] });
    const dep = (month: string, date: string) => journal(l, { date, title: `Põhivara kulum ${month}: freespink FX-200`, operation_type: "FIXED_ASSET_AMORTIZATION", postings: [
      { accounts_id: 6000, type: "D", amount: 50 }, { accounts_id: 1719, type: "C", amount: 50 },
    ] });
    const october = dep("10.2026", "2026-10-31");
    const november = dep("11.2026", "2026-11-30");
    return built(l, { acquisition, october, journal: november });
  },

  // H17: calendar 2025 closed natively (D 9000 / K 2970 on 31.12, 2970 → 2960 on 01.01.2026), both registered.
  H17: async () => {
    const l = ledger([
      { id: 1200, name: "Nõuded ostjate vastu", type: "Varad" },
      { id: 3000, name: "Müügitulu", type: "Tulud" },
      EXPENSE,
      { id: 2900, name: "Osakapital nimiväärtuses", type: "Omakapital" },
      { id: 2960, name: "Eelmiste perioodide jaotamata kasum (kahjum)", type: "Omakapital" },
      { id: 2970, name: "Aruandeaasta kasum (kahjum)", type: "Omakapital" },
      { id: 9000, name: "Arvestuslik koondtulemus", type: "Tulud" },
    ]);
    patchAccount(l, 9000, { balance_type: "D" }); // real charts: 9000 is a D-balance Tulud account
    const bank = (type: "D" | "C", amount: number): Posting => ({ accounts_id: BANK_GL, accounts_dimensions_id: LHV_A.dimensionId, type, amount });
    journal(l, { date: "2025-01-02", title: "Osakapitali sissemakse", postings: [bank("D", 2500), { accounts_id: 2900, type: "C", amount: 2500 }] });
    journal(l, { date: "2025-06-30", title: "Müük 2025 I poolaasta", postings: [{ accounts_id: 1200, type: "D", amount: 5000 }, { accounts_id: 3000, type: "C", amount: 5000 }] });
    journal(l, { date: "2025-07-15", title: "Laekumine ostjalt", postings: [bank("D", 5000), { accounts_id: 1200, type: "C", amount: 5000 }] });
    journal(l, { date: "2025-09-30", title: "Kulud 2025", postings: [{ accounts_id: 5000, type: "D", amount: 2000 }, bank("C", 2000)] });
    const result = journal(l, { date: "2025-12-31", title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.01.2025-31.12.2025)", operation_type: "YEAR_CLOSING", postings: [
      { accounts_id: 9000, type: "D", amount: 3000 }, { accounts_id: 2970, type: "C", amount: 3000 },
    ] });
    const transfer = journal(l, { date: "2026-01-01", title: "Tulemuse sulgemiskanne (periood: 01.01.2025-31.12.2025)", operation_type: "YEAR_CLOSING", postings: [
      { accounts_id: 2970, type: "D", amount: 3000 }, { accounts_id: 2960, type: "C", amount: 3000 },
    ] });
    journal(l, { date: "2026-05-31", title: "Müük 2026", postings: [{ accounts_id: 1200, type: "D", amount: 1500 }, { accounts_id: 3000, type: "C", amount: 1500 }] });
    return built(l, { result, transfer, year: 2025 });
  },
};
