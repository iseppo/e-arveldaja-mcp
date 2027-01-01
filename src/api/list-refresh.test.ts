import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { executeExactConfirm, prepareExactConfirm } from "../banking/reconciliation/executor.js";
import { clearConnectionCaches, clearRuntimeCaches } from "../cache-control.js";
import { HttpError } from "../http-client.js";
import { registerTransactionTools } from "../tools/crud/transactions.js";
import { computeTrialBalanceReport } from "../tools/financial-statements.js";
import { log } from "../logger.js";
import type { PaginatedResponse } from "../types/api.js";
import { cache } from "./resource-cache.js";

vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

const BANK = 100;
const OTHER_BANK = 101;
const EXPENSE = 4000;
const MINUTE = 60_000;
/**
 * GETs of a report's full walk of `/journals` (4 pages) and `/transactions` (3): it reads
 * page 1 again at the end, to prove that no row moved meanwhile.
 */
const WALK = 4 + 1;
const ROWS_WALK = 3 + 1;
type Params = { page?: number; modified_since?: string };
type Get = (path: string, params?: Params) => Promise<unknown>;
type Rows = PaginatedResponse<{ id: number }>;

const journal = (title: string, amount = 5) => ({
  title, effective_date: "2026-11-02", cl_currencies_id: "EUR",
  postings: [
    { accounts_id: EXPENSE, type: "D" as const, amount },
    { accounts_id: 1020, accounts_dimensions_id: BANK, type: "C" as const, amount },
  ],
});
const bankRow = (amount = 7) => ({
  accounts_dimensions_id: BANK, type: "C" as const, amount, cl_currencies_id: "EUR", date: "2026-12-01", description: "Makse",
});

/** `rows` bank rows with their registration journals, plus `manual` more journals; every list read is recorded. */
function world(options: { rows?: number; manual?: number; now?: number } = {}) {
  const ledger = new FakeRikLedger({
    bankAccounts: [
      { dimensionId: BANK, accountsId: 1020, iban: "EE000000000000000001", name: "Pank" },
      { dimensionId: OTHER_BANK, accountsId: 1020, iban: "EE000000000000000002", name: "Teine pank" },
    ],
    accounts: [{ id: EXPENSE, name: "Kulud" }],
  });
  if (options.now !== undefined) ledger.now = options.now;
  vi.setSystemTime(ledger.now);
  for (let index = 0; index < (options.rows ?? 250); index++) {
    ledger.seedManualBankRow({ dimensionId: BANK, counterDimensionId: OTHER_BANK, date: "2026-11-01", amount: -(index + 1) });
  }
  for (let index = 0; index < (options.manual ?? 130); index++) {
    const { title, effective_date, postings } = journal(`Kanne ${index}`);
    ledger.seedManualJournal({ title, date: effective_date, postings });
  }
  const gets: Array<{ path: string } & Params> = [];
  const client = ledger.client as unknown as { get: Get; cacheNamespace: string };
  const server = client.get;
  client.get = async (path, params) => {
    gets.push({ path, ...params });
    return server(path, params);
  };
  /** Both clocks move on. */
  const later = (minutes: number) => {
    ledger.now += minutes * MINUTE;
    vi.setSystemTime(Date.now() + minutes * MINUTE);
  };
  const listGets = (path: string) => gets.filter(get => get.path === path).length;
  /** The list as the server has it now, read past everything under test. */
  const truth = async (path: string) => {
    const all: unknown[] = [];
    for (let page = 1; ; page++) {
      const { items } = await server(path, { page }) as Rows;
      all.push(...items);
      if (items.length < 100) return all;
    }
  };
  /** A report read of `/journals` or `/transactions`: must equal the server's list; returns its GETs of that list. */
  const report = async (path: "/journals" | "/transactions" = "/journals") => {
    const before = listGets(path);
    const rows = path === "/journals"
      ? await ledger.api.journals.listAll({ reportOnly: true }) : await ledger.api.transactions.listAll({ reportOnly: true });
    const count = listGets(path) - before;
    expect(rows).toEqual(await truth(path));
    return count;
  };
  // The seeds are first seen now; a day later they are no longer among the recently changed rows.
  const settle = async () => {
    await truth("/journals");
    await truth("/transactions");
    later(24 * 60);
  };
  return { ledger, client, server, gets, later, listGets, truth, report, settle, elsewhere: ledger.client };
}

/** A world whose lists were walked in full 3 minutes ago: the 120 s caches have lapsed. */
async function walked(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  await w.settle();
  await w.report("/journals");
  await w.report("/transactions");
  w.later(3);
  w.gets.length = 0;
  return w;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  cache.invalidate();
});
afterEach(() => {
  cache.invalidate();
  vi.useRealTimers();
});

describe("incremental refresh of /journals and /transactions for reports", () => {
  it("reads the modified rows and the last page instead of every page", async () => {
    const { gets, report } = await walked();
    expect(await report("/journals")).toBe(2);
    expect(await report("/transactions")).toBe(2);
    expect(gets).toEqual([
      { path: "/journals", modified_since: "2026-12-21T10:00:00", page: 1 }, { path: "/journals", page: 4 },
      { path: "/transactions", modified_since: "2026-12-21T10:00:00", page: 1 }, { path: "/transactions", page: 3 },
    ]);
  });

  it("still refreshes after an own transfer was confirmed: the confirm's own check reads live days and keeps the saved lists", async () => {
    const { ledger, gets, report } = await walked();
    const row = (await ledger.client.post<{ created_object_id: number }>("/transactions", { ...bankRow(), clients_id: ledger.companyClientId, date: "2026-12-20" })).created_object_id;
    const server = createMockToolServer();
    registerTransactionTools(server, ledger.api, createTestRuntimeSafetyContext());
    await getRegisteredToolHandler(server, "confirm_transaction")({
      id: row, distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: OTHER_BANK, amount: 7 }],
    });
    expect(ledger.transactions.get(row)!.status).toBe("CONFIRMED");
    expect(gets.filter(get => get.path === "/journals" || get.path === "/transactions").every(get => "start_date" in get)).toBe(true);
    expect([await report("/journals"), await report("/transactions")]).toEqual([2, 2]);
  });

  it("shows every change made elsewhere; a deletion costs a full walk", async () => {
    const { ledger, elsewhere, later, report } = await walked();
    const post = async (path: string, body: unknown) => (await elsewhere.post<{ created_object_id: number }>(path, body)).created_object_id;
    /** GETs of [/journals, /transactions] after the change; 2 = refreshed. */
    const after = async (change: () => Promise<unknown>) => {
      await change();
      const counts = [await report("/journals"), await report("/transactions")];
      later(2.5); // past the 120 s caches; all steps fit in the 30 minutes of one base
      return counts;
    };
    let id = 0;
    let row = 0;
    expect(await after(async () => { id = await post("/journals", journal("Uus")); })).toEqual([2, 2]);
    expect(await after(() => elsewhere.patch(`/journals/${id}`, { title: "Muudetud" }))).toEqual([2, 2]);
    expect(await after(() => elsewhere.patch(`/journals/${id}/register`, {}))).toEqual([2, 2]);
    expect(await after(() => elsewhere.patch(`/journals/${id}/invalidate`, {}))).toEqual([2, 2]);
    // It came after the full walk, so the refresh never knew it.
    expect(await after(() => elsewhere.delete(`/journals/${id}`))).toEqual([2, 2]);
    const known = ledger.seeded.journals.at(-1)!;
    await elsewhere.patch(`/journals/${known}/invalidate`, {});
    // 1 modified page, the last page, then the walk.
    expect(await after(() => elsewhere.delete(`/journals/${known}`))).toEqual([2 + WALK, 2]);
    expect(await after(async () => { row = await post("/transactions", { ...bankRow(), clients_id: ledger.companyClientId }); })).toEqual([2, 2]);
    expect(await after(() => elsewhere.patch(`/transactions/${row}`, { description: "Muudetud" }))).toEqual([2, 2]);
    const booking = [{ related_table: "accounts", related_id: EXPENSE, amount: 7 }];
    expect(await after(() => elsewhere.patch(`/transactions/${row}/register`, booking))).toEqual([2, 2]);
    // Invalidating a bank row deletes its journal.
    const [booked] = ledger.seeded.rows;
    expect(await after(() => elsewhere.patch(`/transactions/${booked}/invalidate`, {}))).toEqual([2 + WALK, 2]);
    expect(await after(() => elsewhere.delete(`/transactions/${booked}`))).toEqual([2, 2 + ROWS_WALK]);
  });

  it("notices a deletion that a creation makes up for in the row count", async () => {
    const { ledger, elsewhere, report } = await walked();
    const [oldest] = ledger.seeded.journals.slice(-130);
    await elsewhere.patch(`/journals/${oldest}/invalidate`, {});
    await elsewhere.delete(`/journals/${oldest}`);
    await elsewhere.post("/journals", journal("Asemel"));
    expect(await report()).toBe(2 + WALK);
  });

  it.each([
    ["unchanged at 400", 150, 0, 0, 3],
    ["399 to 400", 149, 1, 0, 3],
    ["400 to 401", 150, 1, 0, 2],
    ["400 to 399", 150, 0, 1, 2 + WALK],
    // The full walk of exactly 400 rows reads page 1 again after the empty page 5, and once more at the end.
    ["401 to 400", 151, 0, 1, 3 + 5 + 2],
  ])("counts rows at a multiple of 100: %s", async (_name, manual, created, deleted, expected) => {
    const { ledger, elsewhere, report } = await walked({ manual });
    for (let index = 0; index < created; index++) await elsewhere.post("/journals", journal("Uus"));
    for (const id of ledger.seeded.journals.slice(-deleted || Infinity)) {
      await elsewhere.patch(`/journals/${id}/invalidate`, {});
      await elsewhere.delete(`/journals/${id}`);
    }
    expect(await report()).toBe(expected);
  });

  it("walks a list of fewer than 3 pages, and one that mostly changed, in full", async () => {
    const small = await walked({ rows: 120, manual: 0 });
    expect(await small.report("/transactions")).toBe(2);
    expect(small.gets.every(get => get.modified_since === undefined)).toBe(true);
    const changed = await walked();
    for (const row of changed.ledger.journals.values()) row.title = "Kõik muudetud";
    // One modified_since page announces 4, then the walk.
    expect(await changed.report()).toBe(1 + WALK);
  });

  it("does not pass off a list that changed during the refresh, nor cache one over an own write", async () => {
    const w = await walked();
    w.client.get = async (path, params) => {
      const answer = await w.server(path, params);
      if (params?.modified_since) await w.elsewhere.post("/journals", journal("Vahepeal"));
      return answer;
    };
    const rows = await w.ledger.api.journals.listAll({ reportOnly: true });
    expect(rows).toEqual(await w.truth("/journals"));

    const own = await walked();
    own.client.get = async (path, params) => {
      const answer = await own.server(path, params);
      if (path === "/journals" && params?.page === 4) {
        own.client.get = own.server;
        await own.ledger.api.journals.create(journal("Oma kanne"));
      }
      return answer;
    };
    expect(await own.ledger.api.journals.listAll({ reportOnly: true })).toHaveLength(380);
    expect(await own.ledger.api.journals.listAll({ reportOnly: true })).toHaveLength(381);
  });

  it("keeps connections apart", async () => {
    const first = world();
    const second = world({ manual: 140 });
    await first.truth("/journals");
    await second.settle();
    first.ledger.now = second.ledger.now;
    expect(await first.report()).toBe(WALK);
    // Nothing of the first one's walk serves the second.
    expect(await second.report()).toBe(WALK);
    first.later(3);
    second.ledger.now = first.ledger.now;
    expect(await first.report()).toBe(2);
    expect(await second.report()).toBe(2);
  });

  it("stops using a base 30 minutes after its full walk, however often it was refreshed", async () => {
    const { later, report } = await walked();
    for (let minutes = 3; minutes <= 27; minutes += 8) {
      expect(await report()).toBe(2);
      later(8);
    }
    expect(await report()).toBe(WALK);
    later(3);
    expect(await report()).toBe(2);
  });

  it("drops the base on clear_cache and on a connection switch", async () => {
    const { ledger, client, report } = await walked();
    clearRuntimeCaches();
    expect(await report()).toBe(WALK);
    client.cacheNamespace = "connection:3";
    await report();
    clearConnectionCaches(3);
    expect(await report()).toBe(WALK);
    expect(ledger.writeCount()).toBe(0);
  });

  describe("clocks", () => {
    it("ignores this computer's clock: set wrong, set back or set forward", async () => {
      for (const hours of [-30, -5, 5, 30]) {
        const { ledger, elsewhere, report, later } = world();
        await report();
        later(24 * 60);
        vi.setSystemTime(Date.now() + hours * 60 * MINUTE);
        cache.invalidate();
        await report();
        await elsewhere.post("/journals", journal("Kohe pärast"));
        later(3);
        expect(await report(), `${hours} h off`).toBe(2);
        // Stepped after the walk: back keeps the cache entries alive, the server's clock still ends the base.
        vi.setSystemTime(Date.now() - 60 * MINUTE);
        ledger.now += 40 * MINUTE;
        cache.invalidate(`${ledger.client.cacheNamespace}:/journals`);
        expect(await report(), `${hours} h off, set back`).toBe(1 + WALK);
      }
    });

    it.each([
      // Summer time ends 2026-10-25 at 01:00 UTC: 03:00-04:00 comes twice.
      ["walk in the first pass, change in the second", "2026-10-25T00:50:00Z", 15, "2026-10-25T01:50:00"],
      ["walk and change in the second pass", "2026-10-25T01:20:00Z", 5, "2026-10-25T02:20:00"],
      ["walk after the hour", "2026-10-25T02:30:00Z", 5, "2026-10-25T03:30:00"],
      // Summer time begins 2027-03-28 at 01:00 UTC.
      ["walk before summer time begins", "2027-03-28T00:55:00Z", 10, "2027-03-28T00:55:00"],
    ])("finds a change around a clock change: %s", async (_name, walkedAt, minutes, since) => {
      const { ledger, elsewhere, gets, later, report, settle } = world({ now: Date.parse(walkedAt) - 24 * 60 * MINUTE });
      await settle();
      expect(await report()).toBe(WALK);
      later(minutes);
      ledger.journals.get(ledger.seeded.journals[0]!)!.title = "Muudetud";
      await elsewhere.post("/journals", journal("Uus"));
      expect(await report()).toBe(2);
      expect(gets.find(get => get.modified_since)?.modified_since).toBe(since);
    });
  });

  it("falls back to a full walk on any answer that does not add up", async () => {
    const refused = () => { throw new HttpError("HTTP 409", 409, "GET", "/journals"); };
    const cases: Array<[string, "modified" | "last", (answer: Rows) => unknown]> = [
      ["refused modified_since", "modified", refused],
      ["no server time", "modified", answer => ({ ...answer })],
      ["items not a list", "modified", answer => Object.assign(answer, { items: null })],
      ["another page", "modified", answer => Object.assign(answer, { current_page: 2 })],
      ["no page count", "modified", answer => Object.assign(answer, { total_pages: undefined })],
      ["a row without an id", "modified", answer => Object.assign(answer, { items: [{ title: "?" }] })],
      ["a repeated row", "modified", answer => Object.assign(answer, { items: [{ id: 1 }, { id: 1 }] })],
      ["refused last page", "last", refused],
      ["last page out of range", "last", answer => Object.assign(answer, { items: [], total_pages: 1 })],
      ["more pages", "last", answer => Object.assign(answer, { total_pages: 5 })],
      ["one row fewer", "last", answer => Object.assign(answer, { items: answer.items.slice(1) })],
      ["another row", "last", answer => Object.assign(answer, { items: [{ id: 9 }, ...answer.items.slice(1)] })],
      ["rows in another order", "last", answer => Object.assign(answer, { items: [...answer.items].reverse() })],
      ["a row with other content", "last", answer => { Object.assign(answer.items[0]!, { title: "Teine" }); return answer; }],
    ];
    for (const [name, target, tamper] of cases) {
      const w = await walked();
      let tampered = 0;
      const recorded = w.client.get;
      w.client.get = async (path, params) => {
        const answer = await recorded(path, params) as Rows;
        const hit = !tampered && (target === "modified" ? params?.modified_since !== undefined : !params?.modified_since && params?.page === 4);
        if (!hit) return answer;
        tampered++;
        return tamper(answer);
      };
      expect(await w.report(), name).toBeGreaterThanOrEqual(1 + WALK);
      expect(tampered, name).toBe(1);
      expect(vi.mocked(log).mock.calls.filter(([, line]) => line.includes("not only the changes")), name).toHaveLength(1);
      vi.mocked(log).mockClear();
    }
  });

  describe("a full walk becomes a base only when no row moved during it", () => {
    it.each([
      // [journals beyond the 250 of the bank rows, the read of the walk after which it happens, what happens]
      ["a row of page 1 is deleted after page 2 was read", 140, 3, [5], 0],
      ["a row of page 1 is deleted right after page 1 was read", 140, 1, [5], 0],
      ["a row of page 1 is deleted after the first read of the last page", 140, 2, [5], 0],
      ["a row of page 2 is deleted after page 3 was read", 140, 4, [105], 0],
      ["a row of page 1 is deleted and another created", 140, 3, [5], 1],
      ["a row of page 1 is deleted and another created right after page 1 was read", 140, 1, [5], 1],
      ["a row of the last page is deleted", 140, 3, [380], 0],
      ["a row of the last page is deleted and another created", 140, 3, [380], 1],
      ["the last row is deleted after everything was read", 140, 5, [389], 0],
      ["400 rows: one of page 1 is deleted and another created", 150, 3, [5], 1],
      ["400 rows: one of page 1 is deleted and another created right after page 1 was read", 150, 1, [5], 1],
      ["401 rows: one of page 1 is deleted", 151, 3, [5], 0],
    ])("%s", async (_name, manual, afterRead, deleted, created) => {
      const w = world({ manual });
      await w.settle();
      const ids = (await w.truth("/journals") as Array<{ id: number }>).map(row => row.id);
      const recorded = w.client.get;
      let reads = 0;
      w.client.get = async (path, params) => {
        const answer = await recorded(path, params);
        if (++reads === afterRead) {
          for (const index of deleted) w.ledger.journals.get(ids[index]!)!.is_deleted = true;
          for (let index = 0; index < created; index++) await w.elsewhere.post("/journals", journal("Uus"));
        }
        return answer;
      };
      const walk = new Set((await w.ledger.api.journals.listAll({ reportOnly: true })).map(row => row.id));
      w.client.get = recorded;
      // The interrupted walk itself misses no row that was there all along.
      expect(ids.filter((id, index) => !deleted.includes(index) && !walk.has(id))).toEqual([]);
      w.later(3);
      // `report` compares with the server's list.
      await w.report();
    });
  });

  it("compares the last full page when the row count is a multiple of 100", async () => {
    const w = await walked({ manual: 150 });
    const recorded = w.client.get;
    w.client.get = async (path, params) => {
      const answer = await recorded(path, params) as Rows;
      // As if the change were missing from the modified rows.
      if (params?.modified_since) answer.items = [];
      return answer;
    };
    w.ledger.journals.get(w.ledger.seeded.journals.at(-1)!)!.title = "Muudetud";
    expect(await w.report()).toBeGreaterThan(3);
  });

  it("keeps no base of a walk that an own write or an invalidation overtook", async () => {
    for (const overtake of [
      (w: ReturnType<typeof world>) => w.ledger.api.journals.uploadDocument(w.ledger.seeded.journals.at(-1)!, "a.pdf", "YWJj"),
      async (w: ReturnType<typeof world>) => w.ledger.api.journals.invalidateListCache(),
    ]) {
      const w = world();
      await w.settle();
      const recorded = w.client.get;
      let overtaken = false;
      w.client.get = async (path, params) => {
        const answer = await recorded(path, params);
        if (!overtaken && path === "/journals" && params?.page === 2) {
          overtaken = true;
          await overtake(w);
        }
        return answer;
      };
      await w.ledger.api.journals.listAll({ reportOnly: true });
      expect(overtaken).toBe(true);
      w.later(3);
      expect(await w.report()).toBe(WALK);
    }
  });

  it("hands out copies: a caller's edit does not reach a later report", async () => {
    const first = world();
    await first.settle();
    const walkedRows = await first.ledger.api.journals.listAll({ reportOnly: true });
    walkedRows[0]!.title = "Muudetud mälus";
    first.later(3);
    expect(await first.report()).toBe(2);

    const { ledger, later, report } = await walked();
    const rows = await ledger.api.journals.listAll({ reportOnly: true });
    rows[0]!.title = "Muudetud mälus";
    later(3);
    expect(await report()).toBe(2);
  });
});

describe("reads that a write relies on walk every page", () => {
  it("also right after a refreshed report, and invalidateListCache makes the next report walk too", async () => {
    const { ledger, later, listGets, report } = await walked();
    const { journals, transactions } = ledger.api;
    const pages = async (path: string, read: () => Promise<unknown>) => {
      const before = listGets(path);
      await read();
      return listGets(path) - before;
    };
    expect(await pages("/journals", () => journals.listAllWithPostings(undefined, { reportOnly: true }))).toBe(2);
    expect(await pages("/journals", () => journals.listAllWithPostings())).toBe(4);
    later(3);
    expect(await report("/transactions")).toBe(2);
    expect(await pages("/transactions", () => transactions.listAll())).toBe(3);
    later(3);
    expect(await report()).toBe(2);
    expect(await pages("/journals", () => journals.listAll())).toBe(4);
    later(3);
    expect(await pages("/journals", () => journals.listAllWithPostings(undefined, { fresh: true, reportOnly: true }))).toBe(4);
    journals.invalidateListCache();
    expect(await report()).toBe(WALK);
    journals.invalidateListCache({ forPreview: true });
    expect(await report()).toBe(2);
    journals.invalidateListCache({ forPreview: true });
    expect(await pages("/journals", () => journals.listAll())).toBe(4);
    later(3);
    // A date range is read as before.
    expect(await pages("/journals", () => journals.listAll({ start_date: "2026-11-02", end_date: "2026-11-02" }))).toBe(2);
  });

  it("an own write keeps a base only when its effect on that list is known", async () => {
    const { ledger, later, report } = await walked();
    const { clients, journals, transactions, purchaseInvoices } = ledger.api;
    /** GETs of [/journals, /transactions] by the reports after an own write. */
    const after = async (write: () => Promise<unknown>) => {
      await write();
      const counts = [await report("/journals"), await report("/transactions")];
      later(3);
      return counts;
    };
    let id = 0;
    let row = 0;
    expect(await after(async () => { id = (await journals.create(journal("Uus"))).created_object_id!; })).toEqual([2, 2]);
    expect(await after(() => journals.confirm(id))).toEqual([2, 2]);
    expect(await after(() => journals.invalidate(id))).toEqual([2, 2]);
    expect(await after(() => journals.update(id, { title: "Teine" }))).toEqual([WALK, ROWS_WALK]);
    expect(await after(() => journals.uploadDocument(id, "a.pdf", "YWJj"))).toEqual([WALK, ROWS_WALK]);
    expect(await after(() => journals.delete(id))).toEqual([WALK, 2]);
    expect(await after(async () => {
      row = (await transactions.create({ ...bankRow(), clients_id: ledger.companyClientId } as never)).created_object_id!;
    })).toEqual([2, 2]);
    expect(await after(() => transactions.confirm(row, [{ related_table: "accounts", related_id: EXPENSE, amount: 7 }]))).toEqual([2, 2]);
    expect(await after(() => transactions.invalidate(row))).toEqual([WALK, 2]);
    expect(await after(() => transactions.delete(row))).toEqual([2, ROWS_WALK]);
    expect(await after(() => clients.create({ name: "Uus klient", is_physical_entity: true, cl_code_country: "EST" } as never))).toEqual([2, 2]);
    expect(await after(() => clients.update(ledger.companyClientId, { name: "Uus nimi" }))).toEqual([WALK, ROWS_WALK]);
    // A lost answer: the write may still arrive.
    ledger.faults.push({ method: "POST", path: "/journals", status: "timeout" });
    expect(await after(() => journals.create(journal("Kadunud")).catch(() => undefined))).toEqual([WALK, ROWS_WALK]);
    ledger.faults.push({ method: "PATCH", path: "/purchase_invoices/1/register", status: "timeout" });
    expect(await after(() => purchaseInvoices.invalidate(1).catch(() => undefined))).toEqual([2, 2]); // refused with 409: nothing was written
  });
});

describe("GET counts", () => {
  it("trial balance and reconcile dry run refresh; reconcile execute walks", async () => {
    const w = world();
    await w.settle();
    const { api } = w.ledger;
    const context = createTestRuntimeSafetyContext();
    const count = async (run: () => Promise<unknown>) => {
      w.gets.length = 0;
      await run();
      return { journals: w.listGets("/journals"), transactions: w.listGets("/transactions") };
    };
    expect(await count(() => computeTrialBalanceReport(api))).toEqual({ journals: WALK, transactions: 0 });
    w.later(3);
    expect(await count(() => computeTrialBalanceReport(api))).toEqual({ journals: 2, transactions: 0 });
    const input = { minConfidence: 90, blockOnDuplicate: false, transactionIds: undefined };
    expect(await count(() => prepareExactConfirm(api, context, input))).toMatchObject({ transactions: ROWS_WALK });
    let planHandle = "";
    expect(await count(async () => { ({ planHandle } = await prepareExactConfirm(api, context, input)); })).toMatchObject({ transactions: 2 });
    expect(await count(() => executeExactConfirm(api, context, { ...input, planHandle }))).toMatchObject({ transactions: 3 });
  });
});
