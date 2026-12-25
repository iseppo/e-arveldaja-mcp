import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, content, events, files, forgetBooks, held, input, journals, mcpRef, OLD_BOOKS, oldBooks, openings, start, times, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinConversion } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";

/** Entries that the owner made by hand, late settlements at a change of source or account id, and drafts that were deleted. */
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
const MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31", withoutLots: true };
/** Signed EUR amounts by account. */
const hand = (effective_date: string, amounts: Record<number, number>, more: Partial<Journal> = {}): Journal => ({ id: 8960, document_number: "KD-7", title: "Käsitsi", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([id, amount]) => ({ accounts_id: Number(id), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })), ...more } as unknown as Journal);
const made = (books: Books) => journals(books).filter(journal => journal.id! < 8900 || journal.id! >= 9000);

describe("findings of round 8", () => {
  const paid = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 10000, fee: 28 }, { at: "2026-03-10T09:00:05Z", kind: "buy", usd: 10000, fee: 100 }]);
  it.each(["csv", "mcp"] as const)("1: a purchase and its conversion in one entry are not booked again from %s", async source => {
    const after = await book(paid, { ...MARCH, source }, BOTH, start("fifo", 0, [hand("2026-03-10", { 1550: 79.2, 8335: 1.08, 1120: -80.28 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain("8960");
  });
  it.each(["csv", "mcp"] as const)("2: income booked on its settlement day is not booked again from %s", async source => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurincome", usd: 800, days: 2 }]);
    const after = await book(rows, { ...MARCH, source }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 8, 8400: -8 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain("8960");
  });
  it("3: a conversion that only fits by its amount is not taken for part of a purchase", async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "buy", usd: 10000, fee: 100 }, { at: "2026-03-10T15:00:00Z", kind: "in", usd: 10000, fee: 28 }, { at: "2026-03-12T09:00:00Z", kind: "buy", usd: 10000 }]);
    const after = await book(rows, MARCH, BOTH, start("fifo", 10000, [hand("2026-03-10", { 1550: 79.2, 8335: 0.8, 8500: 0.28, 1120: -80.28 }, { document_number: `LY:${rows[0]!.ref}` })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain(rows[1]!.ref);
  });
  it("4: movements that nobody booked are named also when no USD is left", async () => {
    const rows = [...rowsOf(OLD_BOOKS.pairs!.specs), ...rowsOf([{ at: "2026-03-10T14:00:00Z", kind: "in", usd: 10000 }, { at: "2026-03-10T14:00:05Z", kind: "buy", usd: 10000, fee: 100 }], 50)];
    const { payload } = await tool("revaluation", oldBooks("pairs")).run({ ...input(MARCH, rows), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 0, dry_run: true });
    expect(JSON.stringify(payload)).toContain(rows.at(-1)!.ref);
    const trades = await book(rows, { source: "csv", from: "2026-03-11", through: "2026-03-31", withoutLots: true }, BOTH, oldBooks("pairs"));
    expect(openings(trades)).toEqual([]);
  });
  it("5: a late settlement booked under the bare reference is not booked again from MCP", async () => {
    const rows = [...rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 15100, days: 2 }]), ...rowsOf([{ at: "2026-03-11T09:00:00Z", kind: "eurincome", usd: 800 }], 2)];
    const first = await book(rows, { source: "mcp", from: "2026-03-11", through: "2026-03-11", withoutLots: true }, ["distributions"], start("fifo", 0));
    expect(journals(first)).toHaveLength(1);
    first.env!.ledger.set(8960, hand("2026-03-12", { 1550: 151, 1120: -151 }, { document_number: rows[0]!.ref }));
    const after = await book(rows, { source: "mcp", from: "2026-03-10", through: "2026-03-12", withoutLots: true }, BOTH, first);
    expect(times(after, rows[0]!), after.text).toBe(0);
    expect(made(after)).toHaveLength(1);
    expect(after.text).toContain("8960");
  });
  const march: Part = { source: "mcp", from: "2026-03-01", through: "2026-03-31", month: "2026-03", monthly: true };
  const APRIL: Part = { source: "csv", from: "2026-04-01", through: "2026-04-30", withoutLots: true };
  it("6: a CSV after MCP bookings reaches back to what settled late", async () => {
    const rows = [...rowsOf([{ at: "2026-03-20T10:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-03-31T10:00:00Z", kind: "eurbuy", usd: 17100, days: 2 }]), ...rowsOf([{ at: "2026-04-14T09:00:00Z", kind: "eurbuy", usd: 5000 }], 5)];
    now("2026-04-01");
    const first = await book(rows, { ...march, readTo: "2026-04-01" }, ["trades"], start("fifo", 0));
    expect(journals(first), first.text).toHaveLength(1);
    now("2026-05-04");
    // The fixture exports the file again from the day that the refusal names.
    const april = { ...APRIL, withoutLots: false }, held = await book(rows, april, ["trades"], first);
    expect(held.log).toMatch(/Export the Account Statement from 2026-03-24/);
    expect(journals(held), held.text).toHaveLength(1);
    expect(held.text).toContain(rows[1]!.ref);
    // The owner books the late one by hand, and April can go on.
    held.env!.ledger.set(8960, hand("2026-03-31", { 1550: 171, 1120: -171 }, { document_number: `LY:${rows[1]!.ref}` }));
    const after = await book(rows, april, ["trades"], held);
    expect(times(after, rows[2]!), after.text).toBe(1);
  });
  it("7: a new account id does not hide what was booked under the old one", async () => {
    const rows = [...rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 15100, days: 2 }]), ...rowsOf([{ at: "2026-03-12T10:00:00Z", kind: "eurbuy", usd: 17100 }], 3)];
    const first = await book(rows, { source: "mcp", from: "2026-03-01", through: "2026-03-10", withoutLots: true }, BOTH, start("fifo", 0));
    expect(journals(first)).toHaveLength(1);
    const after = await book(rows, { source: "mcp", from: "2026-03-10", through: "2026-03-31", withoutLots: true, account: "acct-other", more: { rebind_mcp_account_id: true } }, ["trades"], first);
    expect(journals(after), after.log).toHaveLength(2);
  });
  it.each([["deleted", 1], ["still there", 0]] as const)("8: a monthly draft that is %s", async (_, count) => {
    const rows = rowsOf([{ at: "2026-03-20T10:00:00Z", kind: "eurbuy", usd: 15100 }]), begin = start("fifo", 0), one = await book(rows, march, ["trades"], begin), draft = journals(one)[0]!;
    if (count) one.env!.ledger.set(draft.id!, { ...draft, is_deleted: true });
    const again = await book(rows, march, ["trades"], { ...one, lots: begin.lots });
    expect(journals(again).filter(journal => !journal.is_deleted), again.text).toHaveLength(1);
    expect(journals(again)).toHaveLength(1 + count);
  });
  it.each([["every month", 3], ["only the last month", 1]] as const)("9: more than 700 journals, and a valuation of %s", async (_, valuations) => {
    const months = [["04", 30], ["05", 31], ["06", 30]] as const;
    const rows = Array.from({ length: 720 }, (_, index) => movement({ id: index + 1, at: `2026-${months[Math.floor(index / 240)]![0]}-${String(1 + Math.floor(index % 240 / 10)).padStart(2, "0")}T${10 + index % 10}:00:00Z`, kind: "income", usd: 100 }));
    let books = start("fifo", 0);
    for (const [index, [month, last]] of months.entries()) {
      const part: Part = { source: "csv", from: `2026-${month}-01`, through: `2026-${month}-${last}` };
      books = await book(rows, part, ["distributions"], books);
      if (index < 3 - valuations) continue;
      const env = tool("revaluation", books), { dry, exec } = await env.book({ ...input({ ...part, from: "2026-03-01" }, rows), mode: "revalue", as_of: part.through, expected_usd_holding: 240 * (index + 1) });
      expect(dry.payload.plan_handle, JSON.stringify(dry.payload).slice(0, 1500)).toBeDefined();
      expect(exec.payload.error).toBeUndefined();
      if (valuations === 3 && index === 2) expect(new Set(env.api.journals.get.mock.calls.map(([id]) => id)).size).toBeLessThanOrEqual(500);
      books = { ...books, env };
    }
    expect(events(books)).toHaveLength(720);
  }, 120_000);
});

describe("what the owner says about an entry made by hand", () => {
  const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-03-11T09:00:00Z", kind: "eurincome", usd: 800 }, { at: "2026-03-12T09:00:00Z", kind: "eurbuy", usd: 17100 }]);
  const asks = (books: Books) => /"code":"lightyear_own_entry"/.test(books.text), entry = hand("2026-03-12", { 1550: 151, 8400: -8, 1120: -143 });
  it.each([["its rows", [rows[0]!, rows[1]!], 1], ["none", [], 3]] as const)("is saved and not asked again while the entry stays the same: %s", async (_, books, count) => {
    const open = await book(rows, MARCH, BOTH, start("fifo", 0, [entry]));
    expect([asks(open), made(open).length]).toEqual([true, 0]);
    const answered = await book(rows, { ...MARCH, own: new Map([[8960, books]]) }, BOTH, open);
    expect(made(answered), answered.text).toHaveLength(count);
    const again = await book(rows, { ...MARCH, source: "mcp" }, BOTH, answered);
    expect([asks(again), made(again).length], again.text).toEqual([false, count]);
    again.env!.ledger.set(8960, { ...entry, postings: [...entry.postings!, { accounts_id: 8335, type: "D", amount: 1 }] } as unknown as Journal);
    const more = [...rows, ...rowsOf([{ at: "2026-03-13T09:00:00Z", kind: "eurincome", usd: 900 }], 9)];
    expect(asks(await book(more, MARCH, BOTH, again))).toBe(true);
  });
  it("is saved also when nothing is left to book", async () => {
    const all = await book(rows, { ...MARCH, own: new Map([[8960, rows]]) }, BOTH, start("fifo", 0, [entry])), again = await book(rows, MARCH, BOTH, all);
    expect([made(again), asks(again)]).toEqual([[], false]);
  });
  it.each([
    ["a reference that is not in the reading", [{ journal_id: 8960, books: ["OR-NONE"] }], /entry 8960 names a reference that this reading does not show/],
    ["an entry of the tools", [{ journal_id: 9001, books: [] }], /entry 9001 is not an entry made by hand/],
    ["one row for two entries", [{ journal_id: 8960, books: [rows[0]!.ref] }, { journal_id: 8961, books: [rows[0]!.ref] }], /is named for two entries/],
  ])("is refused for %s", async (_, own_entries, message) => {
    const books = start("fifo", 0, [entry, hand("2026-03-11", { 1550: 151, 1120: -151 }, { id: 8961 }), hand("2026-03-10", { 1550: 1, 1120: -1 }, { id: 9001, document_number: "LY:OR-OTHER", title: "Lightyear Buy: 1.000000 SAP" })]);
    for (const [name, more] of [["trades", { reporting_method: "efs_fair_value" }], ["distributions", {}]] as const) {
      const { payload } = await tool(name, books).run({ ...input(MARCH, rows), ...more, own_entries, dry_run: true });
      expect([payload.category, payload.error], name).toEqual(["lightyear_own_entries", expect.stringMatching(message)]);
    }
  });
  it("is not needed for deposits, withdrawals, exchange valuations and entries outside the days", async () => {
    const other = [hand("2026-03-10", { 1120: 151, 1020: -151 }), hand("2026-03-10", { 1120: -151, 1020: 151 }, { id: 8961, document_number: null }), hand("2026-03-31", { 1120: -3, 8500: 3 }, { id: 8962, document_number: "LY-FX:TESTACCT1:USD:2026-03-31" }),
      hand("2026-03-08", { 1550: 151, 1120: -151 }, { id: 8963 }), hand("2026-03-20", { 1550: 151, 1120: -151 }, { id: 8964 }), hand("2026-03-10", { 1550: 151, 1020: -151 }, { id: 8965 }), hand("2026-03-10", { 1550: 151, 1120: -151 }, { id: 8966, is_deleted: true })];
    const books = await book(rows, MARCH, BOTH, start("fifo", 0, other));
    expect([asks(books), made(books).length], books.text).toEqual([false, 3]);
  });
});

describe("a deleted monthly draft", () => {
  const rows = rowsOf([{ at: "2026-03-20T10:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-04-15T10:00:00Z", kind: "eurbuy", usd: 17500 }, { at: "2026-05-15T10:00:00Z", kind: "eurbuy", usd: 5000 }]);
  const month = (number: string, last: number): Part => ({ source: "csv", from: `2026-${number}-01`, through: `2026-${number}-${last}`, monthly: true }), [march, april, may] = [month("03", 31), month("04", 30), month("05", 31)];
  const live = (books: Books) => journals(books).filter(journal => !journal.is_deleted), remove = (books: Books, id: number) => books.env!.ledger.set(id, { ...books.env!.ledger.get(id)!, is_deleted: true });
  const booked = async (...parts: Part[]) => {
    const begin = start("fifo", 0), lots = [begin.lots];
    let books = begin;
    for (const part of parts) { books = await book(rows, part, ["trades"], { ...books, lots: lots.at(-1)! }); lots.push(books.lots); }
    expect(live(books), books.log).toHaveLength(parts.length);
    return { books, lots };
  };
  it("comes before the next month, which waits for it", async () => {
    const { books, lots } = await booked(march);
    remove(books, live(books)[0]!.id!);
    const next = await book(rows, april, ["trades"], { ...books, lots: lots[1]! });
    expect(live(next)).toEqual([]);
    expect(next.text).toContain("Book 2026-03 again first");
    const again = await book(rows, march, ["trades"], { ...next, lots: lots[0]! }), after = await book(rows, april, ["trades"], again);
    expect(live(after), after.text).toHaveLength(2);
  });
  it("stays while a later month that was calculated from it stands, and both can be made again", async () => {
    const { books, lots } = await booked(march, april), [first, second] = live(books).map(journal => journal.id!);
    remove(books, first!);
    const held = await book(rows, march, ["trades"], { ...books, lots: lots[0]! });
    expect(live(held)).toHaveLength(1);
    expect(held.text).toContain(`later entries were calculated from it: journal ${second}`);
    remove(held, second!);
    const one = await book(rows, march, ["trades"], { ...held, lots: lots[0]! }), two = await book(rows, april, ["trades"], one), three = await book(rows, may, ["trades"], two);
    expect(live(three), three.text).toHaveLength(3);
  });
  it.each([["the same", 0, 1], ["another amount", 1, 0]] as const)("entered again by hand with %s", async (_, more, count) => {
    const { books, lots } = await booked(march), draft = live(books)[0]!;
    remove(books, draft.id!);
    books.env!.ledger.set(9500, { ...draft, id: 9500, is_deleted: false, postings: draft.postings!.map(posting => ({ ...posting, amount: posting.amount! + more })) });
    const next = await book(rows, april, ["trades"], { ...books, lots: lots[1]! });
    expect(live(next), next.text).toHaveLength(1 + count);
    if (more) expect(next.text).toContain("journal 9500 carries its number but is not the same entry");
  });
});

describe("a change of source", () => {
  const rows = rowsOf([{ at: "2026-03-20T10:00:00Z", kind: "eurincome", usd: 800 }, { at: "2026-03-20T12:00:00Z", kind: "eurincome", usd: 900 }, { at: "2026-04-14T09:00:00Z", kind: "eurincome", usd: 500 }]), APRIL: Part = { source: "mcp", from: "2026-04-01", through: "2026-04-30" };
  it.each([["mcp", { mcp: "2026-03-20" }], ["csv", { csv: "2026-03-13" }]] as const)("is checked for income too: to %s", async (source, day) => {
    const first = await book(rows.slice(0, 1), { ...MARCH, source: source === "mcp" ? "csv" : "mcp" }, ["distributions"], start("fifo", 0)), part = { ...APRIL, source, readFrom: "2026-03-25" };
    const { payload } = await tool("distributions", first).run({ ...input(part, rows), dry_run: true });
    expect([payload.category, payload.error]).toEqual(["lightyear_source_switch_boundary", expect.stringContaining(Object.values(day)[0]!)]);
    const compared = await tool("distributions", first).run({ ...input(part, rows), source_switch_boundary_confirmed: true, dry_run: true });
    expect(compared.payload.plan_handle, JSON.stringify(compared.payload)).toBeDefined();
    // The reading from that day names what was left out, and April is booked.
    const after = await book(rows, part, ["distributions"], first);
    expect(times(after, rows[2]!)).toBe(1);
    expect(after.log).toContain(source === "csv" ? rows[1]!.ref : mcpRef(rows[1]!));
  });
});

describe("USD income in an entry made by hand", () => {
  const rows = rowsOf([{ at: "2026-03-12T10:00:00Z", kind: "income", usd: 3000 }, { at: "2026-03-12T11:00:00Z", kind: "eurincome", usd: 2400 }, { at: "2026-03-20T11:00:00Z", kind: "buy", usd: 2000 }]);
  const entry = (amount: number): Journal => ({ id: 8960, document_number: `LY:${rows[0]!.ref}`, title: "Tulud", effective_date: "2026-03-12", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount }, { accounts_id: 8400, type: "C", amount }] });
  it("enters the USD pool at the amount of the entry only when the entry books nothing else", async () => {
    const both = await book(rows, { ...MARCH, own: new Map([[8960, rows.slice(0, 2)]]) }, BOTH, start("fifo", 100000, [entry(48)]));
    expect(events(both).filter(event => event.eur_cents === 4800)).toEqual([]);
    expect(both.log).toContain("also books other movements");
    // A purchase after it: the pool starts again behind the entry, with the USD that Lightyear shows.
    expect(openings(both).at(-1)).toMatchObject({ as_of: "2026-03-12", usd_cents: 103000 });
    const alone = await book(rows, { ...MARCH, own: new Map([[8960, rows.slice(0, 1)]]) }, BOTH, start("fifo", 100000, [entry(24)]));
    expect(events(alone)).toMatchObject([{ ref: rows[0]!.ref, usd_cents: 3000, eur_cents: 2400 }, { kind: "buy_relief" }]);
  });
});

it("movements with entries of their own that the pool log lacks are named, even when their USD cancel out", async () => {
  const rows = rowsOf([{ at: "2026-03-10T10:00:00Z", kind: "in", usd: 5000 }, { at: "2026-03-11T10:00:00Z", kind: "buy", usd: 5000 }, { at: "2026-03-20T11:00:00Z", kind: "buy", usd: 2000 }]);
  const entry = (id: number, row: Row, title: string, amount: number): Journal => ({ id, document_number: `LY:${row.ref}`, title, effective_date: row.at.slice(0, 10), registered: true, is_deleted: false,
    postings: [{ accounts_id: 1550, type: "D", amount }, { accounts_id: 1120, type: "C", amount }] });
  const dry = await tool("trades", start("fifo", 100000, [entry(8961, rows[0]!, "Lightyear Conversion: 40.00 EUR", 0.35), entry(8962, rows[1]!, "Lightyear Buy: 1.000000 MSFT", 40)]))
    .run({ ...input(MARCH, rows), reporting_method: "efs_fair_value", dry_run: true });
  const [decision] = dry.payload.needs_decision as unknown as Array<{ as_of: string; statement_usd: number; recorded_usd: number; meaning: string }>;
  // The log says 1000 USD at 900 EUR, and so many USD are there. But what the two entries did to their EUR value is not in it.
  expect(decision).toMatchObject({ as_of: "2026-03-11", statement_usd: 1000, recorded_usd: 1000 });
  for (const row of rows.slice(0, 2)) expect(decision!.meaning).toContain(row.ref);
});

describe("smaller findings of round 8", () => {
  it("asks about the earliest twenty entries first and says how many are left", async () => {
    const days = Array.from({ length: 25 }, (_, index) => `2026-03-${String(index + 1).padStart(2, "0")}`), rows = rowsOf(days.map(day => ({ at: `${day}T09:00:00Z`, kind: "eurbuy" as const, usd: 10000 })));
    const journals = days.map((day, index): Journal => ({ id: 700 + index, title: "Ost", effective_date: day, registered: true, is_deleted: false, cl_currencies_id: "EUR",
      postings: [{ accounts_id: 1550, type: "D", amount: 1 }, { accounts_id: 1120, type: "C", amount: 1 }] })).reverse();
    const { payload } = await tool("trades", { ...start("fifo", 0), journals }).run({ ...input(MARCH, rows), reporting_method: "efs_fair_value", dry_run: true });
    const asked = payload.needs_decision as unknown as Array<{ journal_id: number; ask: string }>;
    expect(asked.map(question => question.journal_id)).toEqual(Array.from({ length: 20 }, (_, index) => 700 + index));
    expect(asked[0]!.ask).toContain("5 more wait for an answer");
    expect(JSON.stringify(payload)).not.toContain("would_create");
  });
  it("a conversion without a fee whose rate is rounded can be valued from both sources", async () => {
    const at = "2026-03-10T09:00:00Z", plain = movement({ id: 1, at, kind: "in", usd: 572675 }), twin = twinConversion(at, "EUR", 5000, 5726.75, 0, at, 1.14535);
    const row: Row = { ...plain, eur: -500000, twin: { ...twin, rows: twin.rows.map(cells => cells.map((cell, index) => index === 1 ? plain.ref : cell)) } };
    const books = await book([row], MARCH, BOTH, start("fifo", 0));
    expect(events(books)).toMatchObject([{ kind: "conversion_in", usd_cents: 572675, eur_cents: 500000 }]);
    for (const source of ["csv", "mcp"] as const) {
      const { payload } = await tool("revaluation", books).run({ ...input({ ...MARCH, source }, [row]), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 5726.75, dry_run: true });
      expect(payload.plan_handle, JSON.stringify(payload)).toBeDefined();
    }
  });
  it("purchases of one second are booked in one order from both sources", async () => {
    const at = "2026-03-10T09:00:00Z", rows = rowsOf([{ at, kind: "buy", usd: 2001 }, { at, kind: "buy", usd: 4015 }]);
    const [csv, mcp] = [await book(rows, MARCH, BOTH, start("fifo", 10000)), await book(rows, { ...MARCH, source: "mcp" }, BOTH, start("fifo", 10000))];
    expect(content(csv)).toEqual(content(mcp));
    expect(held(csv)).toEqual(held(mcp));
  });
  it("a trade that skip_tickers leaves out is named", async () => {
    const [row] = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 10000 }]);
    const { payload } = await tool("trades", start("fifo", 0)).run({ ...input(MARCH, [row!]), reporting_method: "efs_fair_value", skip_tickers: "SAP", dry_run: true });
    expect(JSON.stringify(payload)).toContain(row!.ref);
  });
  it("a late cash fund movement needs no entry, so the reading does not ask for one", async () => {
    const [fund, order] = rowsOf([{ at: "2026-03-31T09:00:00Z", kind: "fund", usd: 5000, days: 2 }, { at: "2026-03-31T10:00:00Z", kind: "eurbuy", usd: 5000, days: 2 }]);
    const parse = (rows: Row[]) => tool("parse", start("fifo", 0)).text(input({ source: "mcp", from: "2026-04-01", through: "2026-04-30", month: "2026-04" }, rows));
    expect(await parse([fund!])).not.toContain("settled later and are not in these rows");
    expect(await parse([fund!, order!])).toContain("1 movement(s) dated before 2026-04-01 settled later");
  });
});
