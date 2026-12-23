// Performance review 2026-12-23 P1 (owner-approved trade-off, as CAMT O-S4):
// every write of a Wise execute re-read the whole ledger, about 3 x (journal +
// transaction pages) per own transfer. Invariant: each write is still preceded
// by fresh reads, but only of the statement dates ± 35 days, merged into the
// run's one whole read; records on any other date stay visible to the checks,
// and two reads that disagree stop the run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANY, createWorld, FEE_ACCOUNT, FEE_DIMENSION, LHV_A, renderWiseCsv, WISE, type Leg, type World } from "../__fixtures__/bank-scenario-world.js";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { WiseActivityPayload } from "./activity-handler.js";
import type { WiseImportFullPayload } from "./presenter.js";
import { createWiseLedgerRecheck, WiseLedgerReadsDisagreeError } from "./recheck-window.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const DAY = "2026-01-26";
const OLD_DAY = "2025-03-10";

type Client = {
  get: (path: string, params?: Record<string, unknown>) => Promise<unknown>;
  post: (path: string, body: unknown) => Promise<unknown>;
  patch: (path: string, body: unknown) => Promise<unknown>;
};
const clientOf = (ledger: FakeRikLedger) => ledger.client as unknown as Client;

/** Counts the list GETs (pages), split by whole-list and date-range reads. */
function countGets(ledger: FakeRikLedger) {
  const client = clientOf(ledger);
  const get = client.get;
  const counts = { total: 0, whole: 0, window: 0 };
  client.get = async (path, params) => {
    counts.total++;
    if (path === "/transactions" || path === "/journals") counts[params?.start_date === undefined ? "whole" : "window"]++;
    return get(path, params);
  };
  return { counts, reset: () => Object.assign(counts, { total: 0, whole: 0, window: 0 }) };
}

/** `run` right after the `nth` transaction is created. */
function afterCreate(world: World, nth: number, run: () => void) {
  const client = clientOf(world.ledger);
  const post = client.post;
  let seen = 0;
  client.post = async (path, body) => {
    const response = await post(path, body);
    if (path === "/transactions" && ++seen === nth) run();
    return response;
  };
}

function newWorld(): World {
  const world = createWorld([LHV_A, WISE]);
  // The file-less path needs an account proven to be EUR.
  for (const dimension of world.ledger.dimensions) dimension.cl_currencies_id = "EUR";
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return world;
}

/** Unrelated old bookings: `pages` pages of journals and of transactions, far outside the window. */
function seedHistory(world: World, pages: number) {
  for (let i = 0; i < pages * 100; i++) {
    world.ledger.seedManualJournal({ date: OLD_DAY, title: `Old ${i}`, postings: [
      { accounts_id: 5000, type: "D", amount: 3 }, { accounts_id: 2500, type: "C", amount: 3 },
    ] });
    world.ledger.transactions.set(500_000 + i, {
      id: 500_000 + i, accounts_dimensions_id: LHV_A.dimensionId, stored_type: "C", amount: 3, base_amount: 3, cl_currencies_id: "EUR",
      date: OLD_DAY, description: `Old row ${i}`, status: "PROJECT", is_deleted: false,
    } as never);
  }
}

const transfer = (id: number, amount = 100 + id): Leg =>
  ({ id, bank: WISE, date: DAY, amount: -amount, fee: 0.5, wisePrefix: "TRANSFER", counterparty: { name: COMPANY }, text: "Payment" });
const card = (id: number, amount = 10 + id): Leg =>
  ({ id, bank: WISE, date: DAY, amount: -amount, fee: 0, wisePrefix: "CARD_TRANSACTION", counterparty: { name: "Shop" }, text: "Payment" });

const csvArgs = (world: World, legs: Leg[]) => ({
  file_path: world.writeFile("wise.csv", renderWiseCsv(legs)), accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: FEE_DIMENSION,
});

function mcpArgs(cards: Leg[]) {
  return {
    accounts_dimensions_id: WISE.dimensionId,
    wise_activity: {
      profileId: 1, balanceId: 2, companyName: COMPANY, date_from: "2026-01-01", date_to: "2026-01-31",
      incomingIds: [], outgoingIds: cards.map(leg => `act${leg.id}=`),
      activities: cards.map(leg => ({
        id: `act${leg.id}=`, type: "CARD_PAYMENT", resource: { type: "CARD_TRANSACTION", id: String(leg.id) }, title: "<strong>Shop</strong>",
        status: "COMPLETED", primaryAmount: `${-leg.amount} EUR`, visibleOn: `${leg.date}T00:00:00Z`,
        verified: {
          wise_id: `CARD_TRANSACTION-${leg.id}`, direction: "OUT", amount_eur: (-leg.amount).toFixed(2), booking_date: leg.date,
          counterparty: "Shop", fee_free_third_party_settled_on_balance: true,
        },
      })),
    },
  };
}

type Payload = WiseImportFullPayload & WiseActivityPayload;
async function call(world: World, args: Record<string, unknown>): Promise<Payload> {
  const response = await world.wise(args);
  expect(response.isError, response.content[0]!.text.slice(0, 600)).toBeFalsy();
  return parseToolPayload<Payload>(response.content[0]!.text);
}
const approved = (args: Record<string, unknown>, plan: Payload) => ({
  ...args, execute: true, approved_command_digest: plan.approved_command_digest, plan_handle: plan.plan_handle,
  ...("wise_activity" in args
    ? { approved_wise_ids: (args as ReturnType<typeof mcpArgs>).wise_activity.activities.map(activity => activity.verified.wise_id) }
    : {}),
});

const creates = (world: World) => world.ledger.mutations.filter(m => m.method === "POST" && m.path === "/transactions");
const registers = (world: World) => world.ledger.mutations.filter(m => m.path.endsWith("/register"));

const ROUTES = {
  "own transfer with a fee, CSV": { row: transfer, args: csvArgs, writes: 2, registrations: 2 },
  "card payment, CSV": { row: card, args: csvArgs, writes: 1, registrations: 0 },
  "card payment, file-less": { row: card, args: (_: World, legs: Leg[]) => mcpArgs(legs), writes: 1, registrations: 0 },
} as const;
const routes = Object.keys(ROUTES) as Array<keyof typeof ROUTES>;

describe("P1: GETs of a Wise execute do not grow with the ledger per row", () => {
  async function gets(route: keyof typeof ROUTES, rows: number, pages: number) {
    const { row, args: argsOf, writes, registrations } = ROUTES[route];
    const world = newWorld();
    seedHistory(world, pages);
    const args = argsOf(world, Array.from({ length: rows }, (_, i) => row(i + 1)));
    const plan = await call(world, args);
    const counter = countGets(world.ledger);
    await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(rows * writes);
    expect(registers(world)).toHaveLength(rows * registrations);
    return counter.counts;
  }

  it.each(routes)("%s", async route => {
    const [one, three, bigger] = [await gets(route, 1, 4), await gets(route, 3, 4), await gets(route, 3, 8)];
    // One whole read of each list per run, whatever the number of rows.
    expect(three.whole).toBe(one.whole);
    // The rechecks are real reads, and their number does not depend on old history.
    expect(three.window).toBeGreaterThan(one.window);
    expect(bigger.window).toBe(three.window);
    const perRow = (three.total - one.total) / 2;
    expect(bigger.total - three.total).toBe(bigger.whole - three.whole);
    expect(perRow).toBeLessThanOrEqual({ "own transfer with a fee, CSV": 17, "card payment, CSV": 1, "card payment, file-less": 8 }[route]);
  });
});

describe("P1: only the rows this run writes set the window", () => {
  const old = { ...card(9), date: OLD_DAY };
  async function run(legs: Leg[], range: Record<string, string>, during?: (world: World) => void, before?: (world: World) => void) {
    const world = newWorld();
    seedHistory(world, 4);
    before?.(world);
    const args = { ...csvArgs(world, legs), ...range };
    const plan = await call(world, args);
    if (during) afterCreate(world, 1, () => during(world));
    const { counts } = countGets(world.ledger);
    return { result: await call(world, approved(args, plan)), counts, world };
  }

  it("a row that date_from filters out does not widen it", async () => {
    const legs = [transfer(1), transfer(2)];
    const without = await run(legs, { date_from: "2026-01-01" });
    const withOld = await run([...legs, old], { date_from: "2026-01-01" });
    expect(creates(withOld.world)).toHaveLength(4);
    expect(registers(withOld.world)).toHaveLength(4);
    expect(withOld.counts).toEqual(without.counts);
  });

  it("an old row that is already imported does not widen it", async () => {
    const legs = [transfer(1), transfer(2)];
    const imported = (world: World) => world.ledger.transactions.set(900_006, {
      id: 900_006, accounts_dimensions_id: WISE.dimensionId, stored_type: "C", amount: 19, base_amount: 19, cl_currencies_id: "EUR",
      date: OLD_DAY, description: "WISE:CARD_TRANSACTION-9 Shop [source_direction=OUT]", bank_account_name: "Shop", status: "PROJECT", is_deleted: false,
    } as never);
    const without = await run(legs, {}, undefined, imported);
    const withOld = await run([...legs, old], {}, undefined, imported);
    expect(creates(withOld.world)).toHaveLength(4);
    expect(withOld.counts).toEqual(without.counts);
  });

  it("an old row the run does write is still covered: its own booking made elsewhere is caught", async () => {
    // The old row is written second; the date filter is absent.
    const { world, result } = await run([card(1), old], {}, ({ ledger }) => {
      ledger.transactions.set(900_005, {
        id: 900_005, accounts_dimensions_id: WISE.dimensionId, stored_type: "C", amount: 19, base_amount: 19, cl_currencies_id: "EUR",
        date: OLD_DAY, description: "WISE:CARD_TRANSACTION-9 Shop [source_direction=OUT]", status: "PROJECT", is_deleted: false,
      } as never);
    });
    expect(creates(world)).toHaveLength(1);
    expect(JSON.stringify(result)).toMatch(/transaction 900005/);
  });
});

describe("P1: a write made elsewhere inside the window is caught before each kind of write", () => {
  const storedRow = (world: World, id: number, description: string, amount: number, date = DAY) => {
    world.ledger.transactions.set(id, {
      id, accounts_dimensions_id: WISE.dimensionId, stored_type: "C", amount, base_amount: amount, cl_currencies_id: "EUR",
      date, description, status: "PROJECT", is_deleted: false,
    } as never);
  };

  it.each(["CSV", "file-less"])("before a row is created (%s)", async route => {
    const world = newWorld();
    const args = route === "CSV" ? csvArgs(world, [card(1), card(2)]) : mcpArgs([card(1), card(2)]);
    const plan = await call(world, args);
    // 34 days before the statement date: only the Wise ID identifies it.
    afterCreate(world, 1, () => storedRow(world, 900_001, "WISE:CARD_TRANSACTION-2 Shop [source_direction=OUT]", 12, "2025-12-23"));
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(1);
    expect(JSON.stringify(run)).toMatch(route === "CSV" ? /transaction 900001/ : /ledger or account changed before draft creation/);
  });

  it("before a file-less row is created: a journal", async () => {
    const world = newWorld();
    const args = mcpArgs([card(1), card(2)]);
    const plan = await call(world, args);
    afterCreate(world, 1, () => world.ledger.seedManualJournal({ date: "2025-12-23", postings: [
      { accounts_id: 5000, type: "D", amount: 4 }, { accounts_id: 2500, type: "C", amount: 4 },
    ] }));
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(1);
    expect(JSON.stringify(run)).toContain("journals changed before draft creation");
  });

  it.each([["the fee is created", 1, 1, 0], ["the fee is confirmed", 2, 2, 0]] as const)("before %s", async (_, nth, created, registered) => {
    const world = newWorld();
    const args = csvArgs(world, [transfer(1)]);
    const plan = await call(world, args);
    afterCreate(world, nth, () => world.ledger.seedManualJournal({ date: "2026-01-23", title: "Wise tasu", postings: [
      { accounts_id: FEE_ACCOUNT, accounts_dimensions_id: FEE_DIMENSION, type: "D", amount: 0.5 },
      { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "C", amount: 0.5 },
    ] }));
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(created);
    expect(registers(world)).toHaveLength(registered);
    expect(JSON.stringify(run)).toMatch(/Stale Wise-side precondition: journal \d+/);
  });

  it.each([true, false])("before the inter-account confirm (labelled only with the Wise ID: %s)", async labelled => {
    const world = newWorld();
    const args = csvArgs(world, [{ ...transfer(1), fee: 0 }]);
    const plan = await call(world, args);
    afterCreate(world, 1, () => world.ledger.seedManualJournal(labelled
      ? { date: "2026-02-28", document_number: "WISE:TRANSFER-1", postings: [
        { accounts_id: 5000, type: "D", amount: 7 }, { accounts_id: 2500, type: "C", amount: 7 },
      ] }
      : { date: DAY, postings: [
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "D", amount: 101 },
        { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "C", amount: 101 },
      ] }));
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(1);
    expect(registers(world)).toHaveLength(0);
    expect(JSON.stringify(run)).toContain("Stale inter-account precondition");
  });
});

describe("P1: reads that disagree stop the rest of the run", () => {
  it("a row someone else confirmed during the run: nothing more is written, a fresh dry run books the rest", async () => {
    const world = newWorld();
    const other = world.ledger.addClient("Other AS");
    world.ledger.transactions.set(900_004, {
      id: 900_004, accounts_dimensions_id: LHV_A.dimensionId, stored_type: "C", amount: 77, base_amount: 77, cl_currencies_id: "EUR",
      clients_id: other, date: DAY, description: "Unrelated", status: "PROJECT", is_deleted: false,
    } as never);
    const args = csvArgs(world, [card(1), card(2), card(3)]);
    const plan = await call(world, args);
    afterCreate(world, 1, () => { world.ledger.transactions.get(900_004)!.status = "CONFIRMED"; });
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(1);
    expect(run.execution.errors.map(error => error.wise_id)).toEqual(["CARD_TRANSACTION-2", "CARD_TRANSACTION-3"]);
    const errors = JSON.stringify(run.execution.errors);
    expect(errors).toContain("ledger_reads_disagree");
    // The owner needs the record to look at, and to know what the run left behind.
    expect(errors).toContain("transaction 900004");
    expect(errors).toMatch(/already created may remain an unconfirmed draft/);
    await call(world, approved(args, await call(world, args)));
    expect(creates(world)).toHaveLength(3);
  });
});

describe("P1: older rows stay visible", () => {
  it.each(["CSV", "file-less"])("a stored row with the same Wise ID far outside the window is not booked again (%s)", async route => {
    const world = newWorld();
    world.ledger.transactions.set(900_002, {
      id: 900_002, accounts_dimensions_id: WISE.dimensionId, stored_type: "C", amount: 11, base_amount: 11, cl_currencies_id: "EUR",
      date: OLD_DAY, description: "WISE:CARD_TRANSACTION-1 Shop [source_direction=OUT]", bank_account_name: "Shop", status: "PROJECT", is_deleted: false,
    } as never);
    const args = route === "CSV" ? csvArgs(world, [card(1), card(2)]) : mcpArgs([card(1), card(2)]);
    const response = await world.wise(args);
    // The file-less path refuses the whole selection, naming the row; the CSV path skips it as imported.
    expect(response.isError === true).toBe(route === "file-less");
    if (route === "file-less") expect(response.content[0]!.text).toContain("conflicting or similar ledger transaction");
    const plan = parseToolPayload<Payload>(response.content[0]!.text);
    if (plan.plan_handle) await call(world, approved(args, plan));
    expect(creates(world).map(m => (m.body as { description: string }).description.split(" ")[0]))
      .toEqual(route === "CSV" ? ["WISE:CARD_TRANSACTION-2"] : []);
  });

  it("the client of a payment months ago is still proven before the create", async () => {
    const world = newWorld();
    const client = world.ledger.addClient("Supplier AS");
    world.ledger.transactions.set(900_003, {
      id: 900_003, accounts_dimensions_id: WISE.dimensionId, stored_type: "C", amount: 9, base_amount: 9, cl_currencies_id: "EUR", clients_id: client,
      date: OLD_DAY, description: "WISE:CARD_TRANSACTION-900 Shop [source_direction=OUT]", bank_account_name: "Shop", status: "CONFIRMED", is_deleted: false,
    } as never);
    const args = csvArgs(world, [card(1)]);
    await call(world, approved(args, await call(world, args)));
    expect(creates(world).map(m => (m.body as { clients_id?: number }).clients_id)).toEqual([client]);
  });
});

describe("P1: a lost create response still stops the run", () => {
  it.each(["CSV", "file-less"])("%s", async route => {
    const world = newWorld();
    const legs = [card(1), card(2), card(3)];
    const args = route === "CSV" ? csvArgs(world, legs) : mcpArgs(legs);
    const plan = await call(world, args);
    const client = clientOf(world.ledger);
    const post = client.post;
    client.post = async (path, body) => {
      const response = await post(path, body);
      if (path === "/transactions" && creates(world).length === 2) throw new Error("response dropped");
      return response;
    };
    const run = await call(world, approved(args, plan));
    expect(creates(world)).toHaveLength(2);
    expect(JSON.stringify(run)).toMatch(/Outcome unknown[\s\S]*Not attempted: import stopped|outcome_unknown/i);
  });
});

describe("P1: the import keeps other connections' caches", () => {
  it("does not make another company's list be read again", async () => {
    const other = new FakeRikLedger({ bankAccounts: [{ dimensionId: 1, accountsId: 1020, iban: LHV_A.iban, name: "Other" }] });
    await other.api.journals.listAll();
    await other.api.readonly.getAccountDimensions();
    const { counts } = countGets(other);
    const world = newWorld();
    const args = csvArgs(world, [transfer(1)]);
    await call(world, approved(args, await call(world, args)));
    expect(registers(world)).toHaveLength(2);
    await other.api.journals.listAll();
    await other.api.readonly.getAccountDimensions();
    expect(counts.total).toBe(0);
  });
});

describe("createWiseLedgerRecheck", () => {
  const window = { start_date: "2025-12-22", end_date: "2026-03-02" };
  async function setup() {
    const ledger = new FakeRikLedger({ bankAccounts: [{ dimensionId: 200, accountsId: 1020, iban: WISE.iban, name: "Wise" }] });
    const add = (id: number, date: string) => ledger.transactions.set(id, {
      id, accounts_dimensions_id: 200, stored_type: "C", amount: 1, date, description: `row ${id}`, status: "PROJECT", is_deleted: false,
    } as never);
    add(1, OLD_DAY);
    add(2, DAY);
    const own = new Set<number>();
    const whole = { transactions: await ledger.api.transactions.listAll(), journals: await ledger.api.journals.listAllWithPostings() };
    const recheck = createWiseLedgerRecheck(ledger.api, window, whole, () => own);
    const { counts } = countGets(ledger);
    return { ledger, add, own, recheck, counts, ids: async () => (await recheck.readTransactions()).map(row => row.id) };
  }

  it("reads only the window, every time, and keeps old rows and rows an earlier recheck found", async () => {
    const { add, counts, ids, ledger } = await setup();
    expect(await ids()).toEqual([1, 2]);
    add(3, DAY);
    expect(await ids()).toEqual([1, 2, 3]);
    ledger.transactions.get(2)!.amount = 5;
    expect(await ids()).toEqual([1, 2, 3]);
    expect(counts).toMatchObject({ whole: 0, window: 3 });
  });

  it("this run's own row may change its status; anyone else's change stops the run for good", async () => {
    const { add, own, recheck, counts, ledger, ids } = await setup();
    add(3, DAY);
    own.add(3);
    await ids();
    ledger.transactions.get(3)!.status = "CONFIRMED";
    expect((await recheck.readTransactions()).find(row => row.id === 3)?.status).toBe("CONFIRMED");
    ledger.transactions.get(2)!.status = "CONFIRMED";
    await expect(recheck.readTransactions()).rejects.toThrow(WiseLedgerReadsDisagreeError);
    const before = counts.total;
    await expect(recheck.readTransactions()).rejects.toThrow(/^Stale .*ledger_reads_disagree/);
    await expect(recheck.readJournals()).rejects.toThrow(WiseLedgerReadsDisagreeError);
    expect(counts.total).toBe(before);
  });

  it("a row that left the window is looked up in the whole list: gone, or moved to another date", async () => {
    const { add, counts, ids, ledger, recheck } = await setup();
    add(3, DAY);
    await ids();
    ledger.transactions.delete(2);
    expect(await ids()).toEqual([1, 3]);
    ledger.transactions.get(3)!.date = "2025-06-01";
    expect((await recheck.readTransactions()).map(row => [row.id, row.date])).toEqual([[1, OLD_DAY], [3, "2025-06-01"]]);
    expect(counts.whole).toBe(2);
  });

  it("a date-range list that omits a row the whole list has does not hide it", async () => {
    const { ids, ledger } = await setup();
    const client = clientOf(ledger);
    const get = client.get;
    client.get = async (path, params) => {
      const page = await get(path, params) as { items: Array<{ id: number }> };
      if (params?.start_date !== undefined) page.items = page.items.filter(item => item.id !== 2);
      return page;
    };
    expect(await ids()).toEqual([1, 2]);
  });

  it("a whole list that omits a row the window read has just listed stops the run", async () => {
    const { add, ids, ledger } = await setup();
    add(3, DAY);
    ledger.transactions.delete(2);
    const client = clientOf(ledger);
    const get = client.get;
    client.get = async (path, params) => {
      const page = await get(path, params) as { items: Array<{ id: number }> };
      if (params?.start_date === undefined) page.items = page.items.filter(item => item.id !== 3);
      return page;
    };
    await expect(ids()).rejects.toThrow(/ledger_reads_disagree.*lists transaction 3, another does not/);
  });
});
