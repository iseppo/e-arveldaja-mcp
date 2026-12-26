import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, deposit, times, files, forgetBooks, held, input, journals, keyOf, OLD_BOOKS, oldBooks, onAccount, open, openings, start, tool, TODAY, withLaterSale, type Part } from "../__fixtures__/lightyear-books.js";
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
const MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31" };
const text = (value: unknown) => JSON.stringify(value);
/** An entry made by hand: the broker account against the investment account. */
const entry = (id: number, effective_date: string, eur: number, more: Partial<Journal> = {}): Journal => ({ id, document_number: "KD-7", title: "Ost", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: [{ accounts_id: 1120, type: eur < 0 ? "C" : "D", amount: Math.abs(eur) }, { accounts_id: 1550, type: eur < 0 ? "D" : "C", amount: Math.abs(eur) }], ...more } as Journal);

describe("the starting balance", () => {
  const deposits = [deposit("2026-03-05T08:00:00Z")], call = { mode: "opening", as_of: "2026-03-31" };
  it.each([["100 USD held before the file", 100, "review"], ["the balance that the file shows", 0, "ready"]] as const)("an opening never leaves out the balance that the owner gave: %s", async (_, usd, outcome) => {
    const env = tool("revaluation", start("fifo", null)), given = { ...call, ...input(MARCH, [], deposits), expected_usd_holding: usd }, { payload } = await env.run({ ...given, dry_run: true });
    if (outcome === "ready") { expect(payload, text(payload)).toMatchObject({ usd_amount: 0 }); expect(payload.plan_handle).toBeDefined(); return; }
    expect(payload.plan_handle, text(payload)).toBeUndefined();
    expect(text(payload)).toMatch(/usd_pool_quantity_mismatch.*not to the 100\.00 USD given/);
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
    expect(rows.map(row => times(after, row))).toEqual(rows.map(() => 0));
    expect(after.text).toMatch(/own_entries: \[\{ journal_id: 8960/);
  });
  it.each([["an entry of more than two months later", entry(8960, "2026-05-12", -151)],
    ["a deleted entry", entry(8960, "2026-03-10", -151, { is_deleted: true })]])("%s holds nothing", async (_, journal) => {
    const after = await book(purchase, part, BOTH, start("fifo", 100000, [journal]));
    expect(journals(after), after.text).toHaveLength(1);
  });
  it("asks about the same investment debit against another account before booking", async () => {
    const journal = entry(8960, "2026-03-10", -151, { postings: [{ accounts_id: 1020, type: "C", amount: 151 }, { accounts_id: 1550, type: "D", amount: 151 }] } as Partial<Journal>);
    const held = await book(purchase, part, BOTH, start("fifo", 100000, [journal]));
    expect(journals(held), held.text).toHaveLength(0);
    expect(held.text).toMatch(/own_entries: \[\{ journal_id: 8960/);
    const after = await book(purchase, { ...part, own: new Map([[8960, []]]) }, BOTH, held);
    expect(journals(after), after.text).toHaveLength(1);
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
    expect(rows.map(row => times(after, row))).toEqual(rows.map(() => 0));
  });
});

it("a USD interest entry does not stand for a EUR payment of the same value", async () => {
  const rows = rowsOf([{ at: "2026-03-31T10:00:00Z", kind: "income", usd: 1000, interest: true }, { at: "2026-03-31T11:00:00Z", kind: "eurincome", usd: 800 }]);
  const first = await book(rows, MARCH, ["distributions"], start("fifo", 100000)), euro = journals(first).find(journal => journal.document_number?.startsWith(`LY:${keyOf(rows[1]!)} #`))!;
  expect(journals(first)).toHaveLength(2);
  first.env!.ledger.set(euro.id!, { ...euro, is_deleted: true });
  const { dry } = await tool("distributions", first).book(input({ ...MARCH, source: "mcp", readFrom: "2026-02-15" }, rows));
  const results = dry.payload.results as unknown as Array<{ currency: string; status: string }>;
  expect(results.filter(row => row.currency.includes("EUR")), text(dry.payload)).toEqual([expect.objectContaining({ status: "would_create" })]);
  expect(dry.payload).toMatchObject({ new_entries: 1, duplicates_skipped: 1, review_required: 0 });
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

  it("reading the same file again names nothing that the old entries already hold", async () => {
    const after = await book(rowsOf(OLD_BOOKS.pairs!.specs), { ...MARCH, withoutLots: true }, BOTH, oldBooks("pairs"));
    expect(journals(after)).toHaveLength(2);
    expect(after.text).not.toMatch(/cannot book|book (?:it|them) by hand/);
  });
});

it("a conversion on its own is one new entry", async () => {
  const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 10000, fee: 28 }]);
  const { dry } = await tool("trades", start("fifo", 100000)).book({ ...input({ ...MARCH, from: "2026-02-15" }, rows), reporting_method: "efs_fair_value" });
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
  expect(rows.map(row => times(wait, row))).toEqual([0, 1, 0]);
  const later = await book(rows, MARCH, BOTH, wait), direct = await book(rows, MARCH, BOTH, start("fifo", 100000));
  expect(held(later)).toEqual(held(direct));
  for (const id of [1120, 8320, 8500]) expect(onAccount(later, id)).toBe(onAccount(direct, id));
  expect(conserved(later, rows, { usd: 100000, eur: 90000 })).toEqual([]);
});
