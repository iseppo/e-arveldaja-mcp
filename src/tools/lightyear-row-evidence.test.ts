import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, deposit, events, files, forgetBooks, held, input, journals, OLD_BOOKS, oldBooks, onAccount, open, openings, start, tool, TODAY, withLaterSale, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import type { Journal } from "../types/api.js";

/** Examples for what shows that a movement is booked, and by what (row-outcomes.ts). The random histories are in lightyear-evidence.property.test.ts. */
vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
const now = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  now(TODAY);
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const BOTH = ["distributions", "trades"] as const;
const rowsOf = (specs: ReadonlyArray<Omit<Spec, "id">>, first = 1): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + first }));
const MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31" }, APRIL: Part = { source: "csv", from: "2026-04-01", through: "2026-04-30" };
const text = (value: unknown) => JSON.stringify(value);
/** An entry made by hand: the broker account against the investment account. */
const entry = (id: number, effective_date: string, eur: number, more: Partial<Journal> = {}): Journal => ({ id, document_number: "KD-7", title: "Ost", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: [{ accounts_id: 1120, type: eur < 0 ? "C" : "D", amount: Math.abs(eur) }, { accounts_id: 1550, type: eur < 0 ? "D" : "C", amount: Math.abs(eur) }], ...more } as Journal);

describe("the starting balance", () => {
  const rows = rowsOf([{ at: "2026-04-02T09:00:00Z", kind: "in", usd: 10000, fee: 28 }, { at: "2026-04-02T10:00:00Z", kind: "buy", usd: 10000, fee: 100 }]);
  const first = [deposit("2026-04-01T08:00:00Z")];

  it("a file that starts with a deposit does not open the pool at zero, and the balance of Lightyear shows the USD from before", async () => {
    const run = (more: object) => tool("trades", start("fifo", null)).book({ ...input(APRIL, rows, first), reporting_method: "efs_fair_value", ...more });
    const asked = await run({});
    expect(asked.dry.payload.created, text(asked.dry.payload)).toBe(0);
    expect(asked.dry.payload.needs_decision).toEqual([expect.objectContaining({ next_action: { tool: "book_lightyear_trades", args: { usd_balance: { as_of: "2026-04-30" } } } })]);
    const differs = await run({ usd_balance: { usd: 100, as_of: "2026-04-30" } });
    expect(differs.dry.payload.created).toBe(0);
    expect(differs.dry.payload.needs_decision![0]!.next_action.tool).toBe("book_lightyear_fx_revaluation");
  });

  const deposits = [deposit("2026-03-05T08:00:00Z")], call = { mode: "opening", as_of: "2026-03-31" };
  it.each([["100 USD held before the file", 100, "review"], ["the balance that the file shows", 0, "ready"]] as const)("an opening never leaves out the balance that the owner gave: %s", async (_, usd, outcome) => {
    const env = tool("revaluation", start("fifo", null)), given = { ...call, ...input(MARCH, [], deposits), expected_usd_holding: usd }, { payload } = await env.run({ ...given, dry_run: true });
    if (outcome === "ready") { expect(payload, text(payload)).toMatchObject({ usd_amount: 0 }); expect(payload.plan_handle).toBeDefined(); return; }
    expect(payload.plan_handle, text(payload)).toBeUndefined();
    expect(text(payload)).toMatch(/usd_pool_quantity_mismatch.*use a statement from the account's first day/);
    expect(env.store.read() ?? []).toEqual([]);
  });
  it("a file that shows no beginning takes the balance of the owner", async () => {
    const env = tool("revaluation", start("fifo", null)), { payload } = await env.run({ ...call, ...input(MARCH, [], []), expected_usd_holding: 100, dry_run: true });
    expect(payload, text(payload)).toMatchObject({ usd_amount: 100, target_eur: 80 });
    expect(payload.plan_handle).toBeDefined();
  });
});

describe("a journal made by hand holds the row of a CSV that it may book", () => {
  const purchase = rowsOf([{ at: "2026-03-10T10:00:00Z", kind: "eurbuy", usd: 15100 }]), conversion = rowsOf([{ at: "2026-03-10T10:00:00Z", kind: "in", usd: 10000, fee: 28 }]);
  const part: Part = { ...MARCH, withoutLots: true };
  it.each([
    ["a purchase on its day", purchase, entry(8960, "2026-03-10", -151)],
    ["a purchase on the settlement day", purchase, entry(8960, "2026-03-12", -151)],
    ["a purchase under the bare reference, on the settlement day", purchase, entry(8960, "2026-03-12", -151, { document_number: purchase[0]!.ref })],
    ["the fee of a conversion", conversion, entry(8960, "2026-03-10", -0.28)],
    ["another amount", purchase, entry(8960, "2026-03-10", -151.01)],
    ["the other direction", purchase, entry(8960, "2026-03-10", 151)],
  ])("%s", async (_, rows, journal) => {
    const after = await book(rows, part, BOTH, start("fifo", 100000, [journal]));
    expect(journals(after), after.text).toHaveLength(0);
    expect(events(after)).toEqual([]);
    expect(after.text).toMatch(/own_entries: \[\{ journal_id: 8960|bare Lightyear reference.*set its document_number to LY: followed by this row's reference/);
  });
  it.each([["another month", entry(8960, "2026-04-10", -151)],
    ["another account", entry(8960, "2026-03-10", -151, { postings: [{ accounts_id: 1020, type: "C", amount: 151 }, { accounts_id: 1550, type: "D", amount: 151 }] } as Partial<Journal>)],
    ["a deleted entry", entry(8960, "2026-03-10", -151, { is_deleted: true })]])("%s holds nothing", async (_, journal) => {
    const after = await book(purchase, part, BOTH, start("fifo", 100000, [journal]));
    expect(journals(after), after.text).toHaveLength(1);
  });
  it("the way out: the entry gets the reference, or the row is booked by hand", async () => {
    const after = await book(purchase, part, BOTH, start("fifo", 100000, [entry(8960, "2026-03-12", -151, { document_number: `LY:${purchase[0]!.ref}` })]));
    expect(journals(after), after.text).toHaveLength(0);
    expect(after.text).not.toMatch(/moves the same amount/);
  });
  it("between two equal purchases nothing shows which one is booked, so both are held", async () => {
    const rows = rowsOf([{ at: "2026-03-10T10:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-03-10T11:00:00Z", kind: "eurbuy", usd: 15100 }]);
    const after = await book(rows, part, BOTH, start("fifo", 100000, [entry(8960, "2026-03-10", -151)]));
    expect(journals(after), after.text).toHaveLength(0);
  });
  it("USD rows behind a held one are held too", async () => {
    const rows = [...conversion, ...rowsOf([{ at: "2026-03-12T10:00:00Z", kind: "buy", usd: 5000 }], 2)];
    const after = await book(rows, part, BOTH, start("fifo", 100000, [entry(8960, "2026-03-10", -0.28)]));
    expect(journals(after), after.text).toHaveLength(0);
    expect(after.log).toMatch(/usd_pool_prerequisite_failed/);
  });
});

describe("a purchase of the last day of a month that settles in the next one", () => {
  const rows = rowsOf([{ at: "2026-03-20T10:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-03-31T10:00:00Z", kind: "eurbuy", usd: 17100, days: 2 }]);
  it("is named when the next month has no trades", async () => {
    const march: Part = { ...MARCH, source: "mcp", month: "2026-03", monthly: true, readTo: "2026-04-01" };
    now("2026-04-01");
    const first = await book(rows, march, ["trades"], start("fifo", 100000));
    expect(journals(first), first.text).toHaveLength(1);
    now("2026-05-04");
    const april: Part = { source: "mcp", from: "2026-04-01", through: "2026-04-30", month: "2026-04", readFrom: "2026-03-18", readTo: "2026-05-04" };
    const second = await book(rows, { ...april, monthly: true }, ["trades"], first);
    expect(second.text).toMatch(/Buy SAP filled 2026-03-31 \(UTC\).*filled before 2026-04 but settled in it/);
    expect(second.text).not.toMatch(/20 .{0,40}filled 2026-03-20/);
    const { payload } = await tool("parse", first).run(input(april, rows));
    expect(text(payload)).toMatch(/1 movement\(s\) dated before 2026-04-01 settled later.*2026-03-31/);
  });
});

it("two conversions that cancel each other out in USD stay visible, and the EUR value is not carried over", async () => {
  const early = rowsOf([{ at: "2026-03-30T10:00:00Z", kind: "eurbuy", usd: 15100 }]);
  const late = rowsOf([{ at: "2026-03-30T11:00:00Z", kind: "in", usd: 10000, fee: 28, days: 2 }, { at: "2026-03-30T12:00:00Z", kind: "out", usd: 10000, fee: 35, days: 2 }], 2);
  const rows = [...early, ...late, ...rowsOf([{ at: "2026-04-09T10:00:00Z", kind: "buy", usd: 10000, fee: 100 }], 5)];
  const march = await book(early, { ...MARCH, withoutLots: true }, BOTH, start("fifo", 100000));
  const { dry } = await tool("trades", march).book({ ...input({ source: "mcp", from: "2026-04-01", through: "2026-04-30", readFrom: "2026-03-01" }, rows), source_switch_boundary_confirmed: true, reporting_method: "efs_fair_value" });
  const said = text(dry.payload);
  expect(dry.payload.created, said).toBe(0);
  expect(said).toMatch(/2026-03-30 Conversion 100\.00 USD/);
  expect(said).toMatch(/2026-03-30 Conversion -99\.65 USD/);
});

it("a USD interest entry does not stand for a EUR payment of the same value", async () => {
  const rows = rowsOf([{ at: "2026-03-31T10:00:00Z", kind: "income", usd: 1000, interest: true }, { at: "2026-03-31T11:00:00Z", kind: "eurincome", usd: 800 }]);
  const first = await book(rows, MARCH, ["distributions"], start("fifo", 100000)), euro = journals(first).find(journal => journal.document_number === `LY:${rows[1]!.ref}`)!;
  expect(journals(first)).toHaveLength(2);
  first.env!.ledger.set(euro.id!, { ...euro, is_deleted: true });
  const { dry } = await tool("distributions", first).book(input({ ...MARCH, source: "mcp", readFrom: "2026-02-15" }, rows));
  const results = dry.payload.results as unknown as Array<{ currency: string; status: string }>;
  expect(results.filter(row => row.currency.includes("EUR")), text(dry.payload)).toEqual([expect.objectContaining({ status: "manual_review" })]);
  expect(dry.payload).toMatchObject({ new_entries: 0, duplicates_skipped: 1, review_required: 1 });
});

describe("books made by 0.64.0", () => {
  it("the new start of the pool moves past a later booked sale, and the opening tool accepts the day that is asked for", async () => {
    const { books, sale } = withLaterSale(oldBooks("cents")), rows = [...rowsOf(OLD_BOOKS.cents!.specs), sale];
    const closing = { ...input(MARCH, rows), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 1100.02 };
    const { payload } = await tool("revaluation", books).run({ ...closing, dry_run: true });
    const asked = /mode \\+"opening\\+" and as_of (\d{4}-\d\d-\d\d)/.exec(text(payload))?.[1];
    expect(asked, text(payload)).toBe("2026-03-12");
    const opened = await open(rows, MARCH, books, asked!);
    expect(opened.unopened, opened.text).toBeUndefined();
    expect(openings(opened).at(-1)).toMatchObject({ as_of: "2026-03-12", usd_cents: 110002 });
  });

  it("two unbooked conversions that cancel each other out in USD keep the old EUR value from being carried over by itself", async () => {
    const old = rowsOf(OLD_BOOKS.half!.specs), april = rowsOf([{ at: "2026-04-09T10:00:00Z", kind: "buy", usd: 10000, fee: 100 }], 50);
    const hidden = rowsOf([{ at: "2026-03-10T17:00:00Z", kind: "in", usd: 10000 }, { at: "2026-03-10T18:00:00Z", kind: "out", usd: 10000 }], 60);
    const run = (rows: Row[]) => book(rows, { source: "mcp", from: "2026-04-01", through: "2026-04-30", readFrom: "2026-03-01" }, BOTH, oldBooks("half"));
    const plain = await run([...old, ...april]), stopped = await run([...old, ...hidden, ...april]);
    expect([plain.confirmed ?? 0, openings(plain).at(-1)?.basis], plain.text).toEqual([0, "carried"]);
    expect([stopped.confirmed ?? 0, openings(stopped).at(-1)?.basis], stopped.text).toEqual([1, undefined]);
    expect(stopped.log).toMatch(/Nothing shows that these movements are booked: .*2026-03-10 conversion.*2026-03-10 conversion/i);
  });

  it("reading the same file again names nothing that the old entries already hold", async () => {
    const after = await book(rowsOf(OLD_BOOKS.pairs!.specs), { ...MARCH, withoutLots: true }, BOTH, oldBooks("pairs"));
    expect(journals(after)).toHaveLength(2);
    expect(after.text).not.toMatch(/cannot book|book (?:it|them) by hand/);
  });
});

it("a conversion on its own is one new entry", async () => {
  const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 10000, fee: 28 }]);
  const { dry } = await tool("trades", start("fifo", 100000)).book({ ...input(MARCH, rows), reporting_method: "efs_fair_value" });
  expect(dry.payload, text(dry.payload)).toMatchObject({ new_entries: 1, created: 1 });
});

it("the report splits a USD purchase and its fee as the journal does", async () => {
  // 31.00 USD at 1.20 is 25.83 EUR. The fee of 0.27 USD alone is 0.225 EUR, but its share of 25.83 EUR is 0.22.
  const rows = rowsOf([{ at: "2026-03-11T09:00:00Z", kind: "buy", usd: 3100, fee: 27 }]), part: Part = { ...MARCH, withoutLots: true };
  const after = await book(rows, part, ["trades"], start("fifo", 100000)), { payload } = await tool("parse", after).run(input(part, rows));
  const [trade] = Object.values((payload as unknown as { trades: { by_ticker: Record<string, { total_invested_eur: number }> } }).trades.by_ticker);
  expect(Math.round(trade!.total_invested_eur * 100), text(payload)).toBe(onAccount(after, 1550));
});

it("an income behind a held sale changes nothing in the books, whichever is booked first", async () => {
  const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "sell", usd: 10100 }, { at: "2026-03-11T09:00:00Z", kind: "income", usd: 1000 }, { at: "2026-03-12T09:00:00Z", kind: "buy", usd: 5000 }]);
  const wait = await book(rows, { ...MARCH, withoutLots: true }, BOTH, start("fifo", 100000));
  expect(events(wait).map(event => event.kind)).toEqual(["distribution_in"]);
  const later = await book(rows, MARCH, BOTH, wait), direct = await book(rows, MARCH, BOTH, start("fifo", 100000));
  expect(held(later)).toEqual(held(direct));
  for (const id of [1120, 8320, 8500]) expect(onAccount(later, id)).toBe(onAccount(direct, id));
  expect(conserved(later, rows, { usd: 100000, eur: 90000 })).toEqual([]);
});
