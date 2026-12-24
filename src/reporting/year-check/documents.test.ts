import { describe, expect, it } from "vitest";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal, PurchaseInvoice, Transaction } from "../../types/api.js";
import { checkDocuments, documentAccountIds } from "./documents.js";
import { periodEntries } from "./period-entries.js";

const accounts = [
  account(5822, "Sidekulud", "Kulud"), account(2622, "Võlad tarnijatele", "Kohustused"),
  account(1622, "Ettemaksed", "Varad"), account(1624, "Arvelduskonto", "Varad"),
];
const date = "2038-07-14";
function purchase(id: number, patch: Partial<PurchaseInvoice> = {}): PurchaseInvoice {
  return { id, number: "V-" + id, clients_id: 741, client_name: "Näidispartner", create_date: date, journal_date: date,
    status: "CONFIRMED", gross_price: 46.32, term_days: 23, cl_currencies_id: "EUR", liability_accounts_id: 2622, ...patch };
}
function data(purchases: PurchaseInvoice[] = []) {
  const journals: Journal[] = purchases.map(p => ({
    id: p.id! + 4000, registered: true, clients_id: p.clients_id, operation_type: "PURCHASE_INVOICE",
    effective_date: p.journal_date, operations_id: p.id, postings: [
      { type: "D", accounts_id: 5822, amount: p.gross_price! }, { type: "C", accounts_id: 2622, amount: p.gross_price! },
    ],
  }));
  return ledger({ year: 2038, accounts: [...accounts], purchases, journals });
}
const tx: Transaction = { id: 7219, clients_id: 741, status: "CONFIRMED", date, amount: 46.32, accounts_dimensions_id: 735,
  cl_currencies_id: "EUR", type: "C" };
const direct: Journal = { id: 8019, clients_id: 741, operation_type: "TRANSACTION", operations_id: tx.id, registered: true,
  effective_date: date, postings: [{ type: "D", accounts_id: 5822, amount: tx.amount }, { type: "C", accounts_id: 1624, amount: tx.amount }] };

describe("year check – expense documents", () => {
  it("recognises dividend tax on its own, in a combined decision, against tax prepayments or paid directly to the tax authority", () => {
    const d = data([purchase(718)]);
    d.accounts.push(account(2960, "Eelmiste perioodide jaotamata kasum (kahjum)", "Omakapital"),
      account(2650, "Dividendivõlad", "Kohustused"), account(2656, "Dividenditulumaksu võlg", "Kohustused"),
      account(8900, "Dividendi tulumaks", "Kulud"), account(1516, "EMTA ettemaksukonto", "Varad"));
    const expense = { ...direct.postings[0], accounts_id: 8900 };
    const liability = { ...direct.postings[1], accounts_id: 2656 };
    const decision: Journal = { ...direct, id: 8431, operation_type: "ENTRY", operations_id: undefined, title: "Dividendid",
      postings: [{ ...expense, amount: 164.23, accounts_id: 2960 }, expense,
        { ...liability, amount: 164.23, accounts_id: 2650 }, liability] };
    d.journals.push(decision, { ...decision, id: 8432, title: "Maks", postings: [expense, liability] },
      { ...decision, id: 8433, title: "Tulumaks", postings: [expense, { ...liability, accounts_id: 1516 }] },
      { ...direct, postings: [expense, direct.postings[1]] });
    d.transactions = [{ ...tx, accounts_id: 1624, description: "Maksude ettemaks", bank_account_name: "Maksu- ja Tolliamet" }];
    // Supplier invoices, merchant payments, and a decision with an unrelated expense must stay visible.
    d.journals[0].postings[0].accounts_id = 8900;
    d.transactions.push({ ...d.transactions[0], id: 7298, bank_account_name: "Näidistarnija" });
    d.journals.push({ ...direct, id: 8434, operations_id: 7298, postings: [expense, direct.postings[1]] },
      { ...decision, id: 8435, postings: [...decision.postings, direct.postings[0], liability] });
    expect(checkDocuments(d).findings).toMatchObject([{ count: 3, journal_ids: [4718, 8434, 8435] }]);
  });

  it("recognises holiday accruals, goods released from stock and loan-interest accruals by account role", () => {
    const d = data();
    d.accounts.push(account(5811, "Palgakulu", "Kulud"), account(5812, "Sotsiaalmaks", "Kulud"),
      account(2618, "Puhkusereserv", "Kohustused"), account(4810, "Kaubad, toore, materjal", "Kulud"),
      account(1683, "Müügiks ostetud kaubad", "Varad"), account(8491, "Intressikulu", "Kulud"),
      account(2881, "Pikaajalised laenud", "Kohustused"));
    const entry = (id: number, dr: number, cr: number): Journal => ({
      ...direct, id, operation_type: "ENTRY", operations_id: undefined,
      postings: [{ ...direct.postings[0], accounts_id: dr }, { ...direct.postings[1], accounts_id: cr }],
    });
    const holiday = entry(8481, 5811, 2618);
    d.journals.push(holiday, { ...holiday, id: 8482, postings: [...holiday.postings, ...entry(8482, 5812, 2618).postings] },
      entry(8483, 4810, 1683), entry(8484, 8491, 2881));
    expect(checkDocuments(d).findings).toEqual([]);
    d.journals.push(entry(8485, 4810, 2622), entry(8486, 5822, 2618), entry(8487, 5822, 2881));
    expect(checkDocuments(d).findings).toMatchObject([{ count: 3, journal_ids: [8485, 8486, 8487] }]);
  });

  it("recognises manual interest accruals without a client by both accounts, regardless of title", () => {
    const d = data();
    d.accounts.push(account(8492, "Intressikulud", "Kulud"), account(2882, "Intressivõlg", "Kohustused"));
    const accrual: Journal = { id: 8493, registered: true, operation_type: "ENTRY", effective_date: date, clients_id: null,
      postings: [{ type: "D", accounts_id: 8492, amount: 500 }, { type: "C", accounts_id: 2882, amount: 500 }] };
    const named = { ...accrual, id: 8494, title: "Intressiarvestus" };
    d.journals.push(accrual, named);
    expect(checkDocuments(d).findings).toEqual([]);
    d.journals.push({ ...named, id: 8495, postings: [{ ...named.postings[0], accounts_id: 5822 }, named.postings[1]] },
      { ...named, id: 8496, postings: [named.postings[0], { ...named.postings[1], accounts_id: 2622 }] });
    expect(checkDocuments(d).findings).toMatchObject([{ count: 2, journal_ids: [8495, 8496] }]);
  });

  it("keeps manual payroll, tax accruals and depreciation out of purchase rows without hiding mixed expenses", () => {
    const d = data([purchase(711, { base_document_files_id: null })]);
    d.accounts.push(account(5837, "Palgakulu", "Kulud"), account(5838, "Sotsiaalmaksukulu", "Kulud"),
      account(5839, "Masinate amortisatsioon", "Kulud"), account(2637, "Võlad töövõtjatele", "Kohustused"),
      account(2638, "Sotsiaalmaks", "Kohustused"), account(1639, "Masinate kulum", "Varad", "C"));
    const entry = (id: number, title: string, expense: number, liability: number): Journal => ({
      ...direct, id, operation_type: "ENTRY", operations_id: undefined, clients_id: null, title,
      postings: [{ ...direct.postings[0], accounts_id: expense }, { ...direct.postings[1], accounts_id: liability }],
    });
    for (let month = 1; month <= 12; month++) {
      const day = "2038-" + String(month).padStart(2, "0") + "-26";
      const wages = entry(9100 + month, "Palgaarvestus", 5837, 2637);
      wages.postings[1].amount = 32;
      wages.postings.push({ accounts_id: 2638, type: "C", amount: 14.32 });
      d.journals.push({ ...wages, effective_date: day },
        { ...entry(9200 + month, "Kulum", 5839, 1639), effective_date: day });
    }
    d.journals.push(entry(9311, "Maksuarvestus", 5838, 2638), entry(9312, "Palgaarvestus", 5822, 2637),
      entry(9313, "Kulum", 5839, 2622));
    const mixed = entry(9314, "Palgaarvestus", 5837, 2637);
    mixed.postings.push(...direct.postings);
    d.journals.push(mixed);
    const ids = [4711, 9312, 9313, 9314];
    expect(periodEntries(d, new Set()).map(e => e.journal.id)).toEqual(ids);
    expect(checkDocuments(d).findings).toMatchObject([{ count: 4, journal_ids: ids }]);
  });

  it("excludes interest within loan repayments while keeping an unrelated expense and a supplier invoice", () => {
    const d = data([purchase(712, { notes: "Laenumakse" })]);
    d.accounts.push(account(5841, "Intressikulu laenudelt", "Kulud"), account(2641, "Pikaajalised laenud", "Kohustused"));
    d.journals[0].postings[0].accounts_id = 5841;
    const instalment = { ...direct, postings: [{ ...direct.postings[0], accounts_id: 5841, amount: 6.32 },
      { ...direct.postings[0], accounts_id: 2641, amount: 40 }, direct.postings[1]] };
    d.journals.push(instalment, { ...instalment, id: 8021, operations_id: 7221, postings: [...instalment.postings, ...direct.postings] },
      { ...direct, id: 8022, operations_id: 7222, postings: [{ ...direct.postings[0], accounts_id: 5841 }, direct.postings[1]] });
    d.transactions = [{ ...tx, accounts_id: 1624, description: "Laenumakse" },
      { ...tx, id: 7221, accounts_id: 1624, description: "Laenumakse", amount: 92.64 },
      { ...tx, id: 7222, accounts_id: 1624, description: "Laenu intress" }];
    expect(checkDocuments(d).findings).toMatchObject([{ count: 2, journal_ids: [4712, 8021] }]);
  });

  it("recognises a bank's own monthly fees even on office costs, but not merchant subscriptions or card purchases", () => {
    const d = data();
    d.accounts.push(account(5842, "Kontorikulud", "Kulud"));
    for (const [i, description] of ["Kuutasu", "Kaardi kuutasu", "Konto haldustasu", "Kuutasu", "Kaardimakse", "Kuutasu"].entries()) {
      d.transactions!.push({ ...tx, id: 7400 + i, description, accounts_id: 1624,
        bank_account_name: i === 3 ? "Näidistarkvara OÜ" : i === 5 ? null : "Näidis Pank AS" });
      d.journals.push({ ...direct, operations_id: 7400 + i, id: 8200 + i,
        postings: [{ ...direct.postings[0], accounts_id: 5842 }, direct.postings[1]] });
    }
    expect(checkDocuments(d).findings).toMatchObject([{ count: 3, journal_ids: [8203, 8204, 8205] }]);
  });

  it("counts a file on the invoice, its journal or the linked transaction", () => {
    const d = data([purchase(681, { base_document_files_id: 7611 }), purchase(682), purchase(683), purchase(684, { transactions: [7220] })]);
    d.journals[1].base_document_files_id = 7612;
    d.transactions = [{ ...tx, uploaded_files_id: 7613, items: [{ accounts_id: 2622, relation_table: "purchase_invoices", relation_id: 683, amount: tx.amount }] },
      { ...tx, id: 7220, transactions_files_id: 7614 }];
    expect(checkDocuments(d)).toEqual({ findings: [] });
    expect(documentAccountIds(d)).toEqual(new Set([5822, 2622]));
  });

  it("collects directly expensed purchases, manual journals and payments once, regardless of record order", () => {
    const d = data([purchase(685, { gross_price: 17.39 })]);
    d.transactions = [tx];
    d.journals.push(direct, { ...direct, id: 8020, operation_type: "ENTRY", operations_id: undefined });
    const result = checkDocuments(d);
    expect(result.gaps).toBeUndefined();
    expect(result.findings).toMatchObject([{ level: "question", code: "expense_document_review", count: 3,
      purchase_ids: [685], transaction_ids: [7219], journal_ids: [4685, 8019, 8020], cause_ids: [],
      amounts: { amount: 110.03, missing_count: 3, provisional_count: 0 } }]);
    expect(checkDocuments({ ...d, journals: [...d.journals].reverse() })).toEqual(result);
    expect(checkDocuments({ ...d, journals: [direct], purchases: [], transactions: [{ ...tx, uploaded_files_id: 7618 }] }))
      .toEqual({ findings: [] });
  });

  it("asks about an expensed proforma even with an attachment and excludes an explicitly linked later final", () => {
    const first = purchase(686, { notes: "Pro forma invoice V-686", base_document_files_id: 7615 });
    const final = purchase(687, { create_date: "2039-01-16", journal_date: "2039-01-16",
      notes: "Lõpparve ettemaksuarve V-686 alusel", base_document_files_id: 7616 });
    const result = checkDocuments(data([first]));
    expect(result.findings).toMatchObject([{ count: 1, amounts: { missing_count: 0, provisional_count: 1 } }]);
    expect(result.findings[0].cause_ids).toContain("purchase:686");
    expect(JSON.stringify(result)).not.toContain("V-686");
    expect(checkDocuments(data([first, final])).findings).toEqual([]);
    for (const patch of [{ clients_id: 742 }, { status: "PROJECT" }, { notes: "Muu arve" }]) {
      expect(checkDocuments(data([first, { ...final, ...patch }])).findings).toHaveLength(1);
    }
  });

  it("reports an advance expense with no file once and ignores a final invoice that mentions an advance", () => {
    const result = checkDocuments(data([purchase(689, { notes: "Ettemaksuarve nr V-689" }),
      purchase(690, { notes: "Lõpparve, millest on ettemaksuarve maha arvatud", base_document_files_id: 7617 })]));
    expect(result.findings).toMatchObject([{ count: 1, purchase_ids: [689], amounts: { missing_count: 1, provisional_count: 1 } }]);
  });

  it("does not mistake advances, payroll, reversals or deleted entries for undocumented purchases", () => {
    const d = data([purchase(691, { notes: "Ettemaksuarve" }), purchase(692)]);
    d.journals[0].postings[0].accounts_id = 1622;
    d.journals.push({ ...direct, id: 8320, operation_type: "SALARY_PAYMENT" }, { ...direct, is_deleted: true },
      { ...direct, id: 8321, operation_type: "ENTRY", parent_id: 4692, effective_date: "2038-08-03",
        postings: [{ type: "C", accounts_id: 5822, amount: tx.amount }, { type: "D", accounts_id: 2622, amount: tx.amount }] });
    expect(checkDocuments(d).findings).toEqual([]);
    expect(checkDocuments(data()).notApplicable).toBeTruthy();
  });

  it("identifies missing evidence by journal without losing a separate expense", () => {
    const d = data([purchase(691), purchase(692)]);
    const result = checkDocuments({ ...d, transactions: null, invalidEur: new Set([4692]) });
    expect(result.gaps?.join()).toContain("4692");
    expect(result.gaps?.join()).toMatch(/tehing/i);
    expect(result.findings).toMatchObject([{ purchase_ids: [691] }]);
    expect(checkDocuments({ ...d, purchases: null }).gaps?.length).toBeGreaterThan(0);
  });

  it("requires a registered payment for the same supplier and payable for list-only file links", () => {
    const d = data([purchase(693, { payment_status: "PAID" })]);
    const payment = { ...tx, uploaded_files_id: 7698, description: "Arve V-693", accounts_id: 1624 };
    const registration = { ...direct, postings: [{ ...direct.postings[0], accounts_id: 2622 }, direct.postings[1]] };
    d.transactions = [payment];
    d.journals.push(registration);
    expect(checkDocuments(d)).toEqual({ findings: [] });
    for (const change of [{ ...registration, clients_id: 768 }, { ...registration, registered: false },
      { ...registration, postings: [{ ...registration.postings[0], accounts_id: 1622 }, registration.postings[1]] }]) {
      expect(checkDocuments({ ...d, journals: [d.journals[0], change] }).findings).toHaveLength(1);
    }
    expect(checkDocuments({ ...d, transactions: [{ ...payment, description: "Arve V-694" }] }).findings).toHaveLength(1);
    const ambiguous = data([purchase(693, { payment_status: "PAID" }), purchase(694, { payment_status: "PAID" })]);
    ambiguous.transactions = [{ ...payment, description: undefined }];
    ambiguous.journals.push(registration);
    expect(checkDocuments(ambiguous).findings).toMatchObject([{ count: 2 }]);
  });

  it("keeps a later unvalued journal local to its year unless it corrects this expense", () => {
    const d = data([purchase(695, { base_document_files_id: 7891 })]);
    const later = { ...direct, id: 8752, operation_type: "ENTRY", effective_date: "2039-02-19" };
    d.invalidEur = new Set([8752]);
    d.journals.push(later);
    expect(checkDocuments(d)).toEqual({ findings: [] });
    d.journals[1].parent_id = 4695;
    expect(checkDocuments(d).gaps?.join()).toContain("8752");
  });

  it("distinguishes statement-derived fees, investment results and tax accruals from undocumented purchases", () => {
    const d = data([purchase(696, { notes: "Panga teenustasu" })]);
    d.accounts.push(account(5833, "Pangateenuste kulud", "Kulud"), account(5834, "Finantskulud", "Kulud"),
      account(5835, "Tulumaksukulu", "Kulud"), account(2689, "Tulumaksu kohustus", "Kohustused"));
    d.transactions = [{ ...tx, description: "Panga teenustasu" }, { ...tx, id: 7220, description: "Kaardimakse" },
      { ...tx, id: 7221, description: "WISE:ACCRUAL_CHARGE-5718227 Fee" }];
    const legs = (expense: number, contra: number) => [{ ...direct.postings[0], accounts_id: expense },
      { ...direct.postings[1], accounts_id: contra }];
    d.journals.push({ ...direct, postings: legs(5833, 1624) },
      { ...direct, id: 8621, operations_id: 7220, postings: legs(5833, 1624) },
      { ...direct, id: 8624, operations_id: 7221, postings: legs(5834, 1624) },
      { ...direct, id: 8622, operation_type: "ENTRY", operations_id: undefined, document_number: "LY:OR-DEMO-8299",
        title: "Lightyear Sell: 2.000000 DEMO", clients_id: null, postings: legs(5834, 1624) },
      { ...direct, id: 8623, operation_type: "ENTRY", operations_id: undefined, title: "Tulumaksu arvestus", postings: legs(5835, 2689) });
    expect(checkDocuments(d).findings).toMatchObject([{ count: 2, journal_ids: [4696, 8621] }]);
  });

  it("reports an unavailable posting on a confirmed purchase, even when the file is attached", () => {
    const d = data([purchase(697, { base_document_files_id: 9118 })]);
    d.journals = [];
    expect(checkDocuments(d).gaps?.join()).toContain("697");
  });
});
