import { describe, expect, it, vi } from "vitest";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { salaryDeleteCheck } from "../banking/salary-payment-guard.js";
import { clearConnectionCaches, clearRuntimeCaches } from "../cache-control.js";
import type { Journal } from "../types/api.js";
import { cachedJournalWithPostings, rememberJournalWithPostings } from "./journal-postings-cache.js";
import { cache } from "./resource-cache.js";
import { loadJournalsWithOpeningBalance } from "../opening-balance-journal.js";

vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

const BANK = 100;
const EXPENSE = 4000;
const SEEDED_JOURNALS = 40;

/** Exercise the compact journal list variant with GET requests counted by path kind. */
function ledgerWithJournals() {
  const ledger = new FakeRikLedger({
    omitJournalPostings: true,
    bankAccounts: [{ dimensionId: BANK, accountsId: 1020, iban: "EE000000000000000001", name: "Pank" }],
    accounts: [{ id: EXPENSE, name: "Kulud" }],
  });
  for (let index = 0; index < SEEDED_JOURNALS; index++) {
    ledger.seedManualJournal({
      date: "2026-11-02", title: `Kanne ${index}`,
      postings: [
        { accounts_id: EXPENSE, type: "D", amount: index + 1 },
        { accounts_id: 1020, accounts_dimensions_id: BANK, type: "C", amount: index + 1 },
      ],
    });
  }
  const gets = { journalById: 0, total: 0 };
  const client = ledger.client as unknown as { get: (path: string, params?: unknown) => Promise<unknown> };
  const original = client.get;
  client.get = async (path, params) => {
    gets.total++;
    if (/^\/journals\/\d+$/.test(path)) gets.journalById++;
    return original(path, params);
  };
  return { ledger, gets };
}

async function createRows(ledger: FakeRikLedger, count: number): Promise<number[]> {
  const ids: number[] = [];
  for (let index = 0; index < count; index++) {
    const response = await ledger.api.transactions.create({
      accounts_dimensions_id: BANK, type: "C", amount: 10 + index, cl_currencies_id: "EUR", date: "2026-12-01",
      description: `Makse ${index}`, clients_id: ledger.companyClientId,
    } as never);
    ids.push(response.created_object_id!);
  }
  return ids;
}

describe("journal postings cache (item 8)", () => {
  it("stops a bounded report before partial detail reads without changing the ordinary reader", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const api = ledger.api.journals;
    await expect(api.listAllWithPostings(undefined, { reportOnly: true, maxDetailReads: 12 }))
      .rejects.toThrow(/12/);
    expect(gets.journalById).toBe(0);
    expect(await api.listAllWithPostings()).toHaveLength(SEEDED_JOURNALS);
    expect(gets.journalById).toBe(SEEDED_JOURNALS);
  });
  it("a confirm, invalidate and guarded delete sequence re-reads the journal list after each write but each journal's postings once per change", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const ids = await createRows(ledger, 10);
    const api = ledger.api;
    // Ten confirms, each followed by the journal read a later guard makes.
    for (const [index, id] of ids.entries()) {
      await api.transactions.confirm(id, [{ related_table: "accounts", related_id: EXPENSE, amount: 10 + index }]);
      await api.journals.listAllWithPostings();
    }
    // Ten invalidations, each followed by the guarded delete (the salary check reads every journal's postings).
    for (const id of ids) {
      await api.transactions.invalidate(id);
      const row = await api.transactions.get(id);
      expect((await salaryDeleteCheck(api, row)).refusal).toBeUndefined();
      await api.transactions.delete(id);
    }
    // Without the cache every read after a write fetched every journal again: 955 journal GETs.
    // With it: each seeded journal and each registration journal once (a deleted one leaves the list).
    expect(gets.journalById).toBe(SEEDED_JOURNALS + 10);
    const journals = await api.journals.listAllWithPostings();
    expect(journals).toHaveLength(SEEDED_JOURNALS);
    expect(journals.every(journal => journal.postings.length === 2)).toBe(true);
  });

  it("refetches a journal whose list row changed, and one this process wrote", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const api = ledger.api;
    const [first, second] = ledger.seeded.journals;
    const draft = ledger.journals.get(second!)!;
    draft.registered = false;
    await api.journals.listAllWithPostings();
    expect(gets.journalById).toBe(SEEDED_JOURNALS);
    // An edit made elsewhere that changes the list row (here: the title) and the postings.
    const changed = ledger.journals.get(first!)!;
    changed.title = "Muudetud";
    changed.postings[0]!.amount = 99;
    // An edit that changes only the postings, made through this process: its write drops the entry.
    for (const posting of draft.postings) posting.amount = posting.base_amount = 77;
    await api.journals.create({ effective_date: "2026-12-02", title: "Uus", postings: [
      { accounts_id: EXPENSE, amount: 1, type: "D" },
      { accounts_id: 1020, accounts_dimensions_id: BANK, amount: 1, type: "C" },
    ] });
    api.journals.invalidateListCache();
    const before = gets.journalById;
    const journals = await api.journals.listAllWithPostings();
    expect(journals.find(journal => journal.id === first)!.postings[0]!.amount).toBe(99);
    // The second journal's row is unchanged and this process did not write it: its postings are reused.
    expect(journals.find(journal => journal.id === second)!.postings[0]!.amount).toBe(2);
    // The changed journal and the new one.
    expect(gets.journalById - before).toBe(2);
    await api.journals.confirm(second!);
    const after = await api.journals.listAllWithPostings();
    expect(after.find(journal => journal.id === second)!.postings[0]!.amount).toBe(77);
  });

  it("a transaction invalidate or registration drops its registration journal; an invoice write drops every entry", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const api = ledger.api;
    const [id, other] = await createRows(ledger, 2);
    await api.transactions.confirm(id!, [{ related_table: "accounts", related_id: EXPENSE, amount: 10 }]);
    await api.journals.listAllWithPostings();
    const registration = [...ledger.journals.values()].find(journal => journal.operations_id === id)!;
    // Same list row after the round trip (a re-registration that reuses the journal), new postings.
    registration.postings[1]!.amount = 11;
    await api.transactions.delete(other!);
    let journals = await api.journals.listAllWithPostings();
    // Deleting a draft bank row keeps the cache.
    expect(journals.find(journal => journal.id === registration.id)!.postings[1]!.amount).toBe(10);
    await api.transactions.invalidate(id!);
    registration.is_deleted = false;
    journals = await api.journals.listAllWithPostings();
    expect(journals.find(journal => journal.id === registration.id)!.postings[1]!.amount).toBe(11);
    const seeded = ledger.journals.get(ledger.seeded.journals[0]!)!;
    seeded.postings[0]!.amount = 55;
    const before = gets.journalById;
    // An unanswered invoice invalidation may re-post any journal. A missing id alone is a definitive 409.
    ledger.faults.push({ method: "PATCH", path: "/purchase_invoices/1/invalidate", status: "timeout" });
    await expect(api.purchaseInvoices.invalidate(1)).rejects.toThrow();
    journals = await api.journals.listAllWithPostings();
    expect(journals.find(journal => journal.id === seeded.id)!.postings[0]!.amount).toBe(55);
    expect(gets.journalById - before).toBe(SEEDED_JOURNALS + 1);
  });

  it("a fresh read bypasses the postings store: a draft edited elsewhere with an unchanged list row (review 0.54.0 MINOR-1)", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const api = ledger.api;
    await api.journals.listAllWithPostings();
    const draft = ledger.journals.get(ledger.seeded.journals[0]!)!;
    draft.postings[0]!.amount = 42;
    api.journals.invalidateListCache();
    // A cached read keeps the stored postings (the list row did not change) ...
    expect((await api.journals.listAllWithPostings()).find(journal => journal.id === draft.id)!.postings[0]!.amount).toBe(1);
    // ... a fresh read GETs every journal again and sees the edit, also through the opening-balance loader.
    const before = gets.journalById;
    expect((await api.journals.listAllWithPostings(undefined, { fresh: true })).find(journal => journal.id === draft.id)!.postings[0]!.amount).toBe(42);
    expect(gets.journalById - before).toBe(SEEDED_JOURNALS);
    draft.postings[0]!.amount = 43;
    const { journals } = await loadJournalsWithOpeningBalance(api as never, { fresh: true });
    expect(journals.find(journal => journal.id === draft.id)!.postings[0]!.amount).toBe(43);
  });

  it("clear_cache and a connection switch drop the postings", async () => {
    const { ledger, gets } = ledgerWithJournals();
    const api = ledger.api;
    await api.journals.listAllWithPostings();
    clearRuntimeCaches();
    await api.journals.listAllWithPostings();
    expect(gets.journalById).toBe(2 * SEEDED_JOURNALS);
    // switch_connection clears the previous and the target connection's namespace.
    const journal = { id: 9, effective_date: "2026-12-01", registered: true, postings: [] } satisfies Journal;
    rememberJournalWithPostings("connection:3", journal, journal, cache.generation);
    rememberJournalWithPostings("connection:4", journal, journal, cache.generation);
    expect(cachedJournalWithPostings("connection:3", journal)).toEqual(journal);
    clearConnectionCaches(3);
    expect(cachedJournalWithPostings("connection:3", journal)).toBeUndefined();
    expect(cachedJournalWithPostings("connection:4", journal)).toEqual(journal);
  });
});
