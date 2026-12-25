import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, deposit, events, files, forgetBooks, held, input, journals, OLD_BOOKS, oldBooks, open, openings, records, revalue, start, tool, TODAY, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import type { Journal } from "../types/api.js";
import { openingInstruction } from "../lightyear/pool-opening.js";
import { usdAfter } from "../__fixtures__/lightyear-ledger-model.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";

/** Where the USD pool starts: for a company that never had one, and in books that 0.64.0 made. */
vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const BOTH = ["distributions", "trades"] as const;
const rowsOf = (specs: ReadonlyArray<Omit<Spec, "id">>, first = 1): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + first }));
const old = (name: string) => rowsOf(OLD_BOOKS[name]!.specs);
/** April: a purchase with its own conversion, an income, and a conversion of a part of the USD. */
const APRIL = rowsOf([
  { at: "2026-04-10T09:00:00Z", kind: "in", usd: 20001, fee: 35 }, { at: "2026-04-10T09:00:01Z", kind: "buy", usd: 20000, fee: 100 },
  { at: "2026-04-11T09:00:00Z", kind: "income", usd: 5000 }, { at: "2026-04-11T14:00:00Z", kind: "out", usd: 3000 },
], 21);
/** The month-end valuation, with a new start of the pool before it when the tool asks for one. */
async function closeMarch(rows: Row[], before: Books, opening: number): Promise<Books> {
  const part: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31" }, { usd } = usdAfter(rows, opening);
  const first = await revalue(rows, part, before, usd), asOf = /mode \\+"opening\\+" and as_of (\d{4}-\d\d-\d\d)/.exec(first.text)?.[1];
  return asOf ? revalue(rows, part, await open(rows, part, first, asOf), usd) : first;
}
const size = (books: Books) => [records(books).length, journals(books).length];
const april = (source: Part["source"], more: Partial<Part> = {}): Part => ({ source, from: "2026-04-01", through: "2026-04-30", readFrom: "2026-02-15", ...more });

describe("books made by 0.64.0", () => {
  it.each(["csv", "mcp"] as const)("a purchase whose conversion was before midnight was held, and is booked now (%s)", async source => {
    const before = oldBooks("midnightHeld");
    expect(before.journals).toEqual([]);
    const after = await book(old("midnightHeld"), { source, from: "2026-03-01", through: "2026-03-31" }, BOTH, before);
    expect(events(after).map(event => [event.kind, event.usd_cents]), after.text).toEqual([["conversion_in", 50000], ["buy_relief", -50000], ["buy_relief", -20000]]);
    expect(openings(after)).toHaveLength(1);
    expect(after.confirmed).toBeUndefined();
  });
  it.each(Object.keys(OLD_BOOKS).filter(name => name !== "midnightHeld"))("%s: reading the same month again adds nothing", async name => {
    const before = oldBooks(name), part: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31", withoutLots: true };
    const after = await book(old(name), part, BOTH, before);
    expect(size(after), after.text).toEqual([before.pool!.length, before.journals!.length]);
    expect(after.confirmed).toBeUndefined();
  });

  /** Openings after April: day, USD, EUR, and whether the earlier records agreed. One confirmation where they did not, or where nothing shows the USD. */
  const OPENINGS: Record<string, { csv: unknown[]; mcp: unknown[]; asked: boolean }> = {
    pairs: { asked: true, csv: [["2026-04-09", 0, 0]], mcp: [["2026-03-31", 0, 0]] },
    income: { asked: true, csv: [["2026-04-09", 0, 0]], mcp: [["2026-03-31", 0, 0]] },
    // Income that an earlier version logged without an opening enters the pool at its booked EUR.
    incomeKept: { asked: true, csv: [["2026-03-09", 0, 0]], mcp: [["2026-03-09", 0, 0]] },
    // 0.64.0 left two cents out of the log. The owner sees 1000.02 USD at ECB beside 1000.00 USD at 900.00 EUR.
    cents: { asked: true, csv: [["2026-03-11", 100002, 83335]], mcp: [["2026-03-31", 100002, 80002]] },
    half: { asked: false, csv: [["2026-03-11", 60000, 54000, "carried"]], mcp: [["2026-03-31", 60000, 54000, "carried"]] },
    monthly: { asked: false, csv: [["2026-03-31", 80000, 72000, "carried"]], mcp: [["2026-03-31", 80000, 72000, "carried"]] },
    // Everything is in the log: nothing changes.
    kept: { asked: false, csv: [], mcp: [] },
    midnight: { asked: false, csv: [], mcp: [] },
  };
  it.each(Object.keys(OPENINGS).flatMap(name => (["csv", "mcp"] as const).map(source => [name, source] as const)))("%s: April goes on from %s with at most one confirmation", async (name, source) => {
    const rows = [...old(name), ...APRIL], before = oldBooks(name), opening = OLD_BOOKS[name]!.opening ?? 0;
    // A file of April alone does not show March, so March is closed first, as at any month end.
    let base = before;
    if (source === "csv" && before.pool!.length) base = await closeMarch(old(name), before, opening);
    const after = await book(rows, april(source), BOTH, base, { changed: true });
    const added = events(after).filter(event => event.ts >= Date.parse("2026-04-01") / 1000);
    expect(added.map(event => [event.kind, event.usd_cents]).sort(), after.text).toEqual([["buy_relief", -20000], ["conversion_in", 20001], ["conversion_out", -3000], ["distribution_in", 5000]]);
    expect(held(after).usd).toBe(usdAfter(rows, opening).usd);
    expect(openings(after).filter(o => o.as_of !== "2026-02-28").map(o => [o.as_of, o.usd_cents, o.eur_cents, ...(o.basis ? [o.basis] : [])])).toEqual(OPENINGS[name]![source]);
    expect(after.confirmed ?? 0).toBe(OPENINGS[name]!.asked ? 1 : 0);
    // Nothing that 0.64.0 made is changed or made again.
    for (const journal of before.journals!) expect(after.env!.ledger.get(journal.id!)).toEqual(journal);
    expect(journals(after).filter(journal => journal.effective_date! < "2026-04-01" && !/^LY-FX:/.test(journal.document_number ?? ""))).toHaveLength(before.journals!.length);
  });

  it("after a start in the middle of a month, the month goes on as it began", () => {
    const plan = { kind: "transition" as const, as_of: "2026-03-11", recorded: null, statement_usd_cents: 0, adopted: [], not_adopted: [], unexplained: [], unbooked: [] };
    expect(openingInstruction(plan)).toMatch(/Finish 2026-03 with one journal per trade\.$/);
    expect(openingInstruction({ ...plan, as_of: "2026-03-31" })).not.toMatch(/Finish/);
  });

  it("a conversion that 0.64.0 booked with its purchase is not named as missing when it settles in the new period", async () => {
    const rows = [...rowsOf(OLD_BOOKS.half!.specs.map((spec, index) => index === 0 ? { ...spec, days: 22 } : spec)), ...APRIL];
    const after = await book(rows, april("mcp"), BOTH, oldBooks("half"), { changed: true });
    expect(events(after).filter(event => event.ts >= Date.parse("2026-04-01") / 1000)).toHaveLength(4);
    expect(after.log).toMatch(/The USD pool starts at the end of 2026-03-31/);
    expect(after.log).not.toMatch(/2026-03-10 Conversion/);
  });

  it.each(["csv", "mcp"] as const)("in the middle of a month the rest of it is booked one by one, and what is missing up to that day is named (%s)", async source => {
    const missing = rowsOf([{ at: "2026-03-11T15:00:00Z", kind: "income", usd: 700 }], 11)[0]!;
    const rest = rowsOf([{ at: "2026-03-12T09:00:00Z", kind: "in", usd: 9000 }, { at: "2026-03-12T09:00:01Z", kind: "buy", usd: 9001 }], 12), rows = [...old("middle"), missing, ...rest];
    // A file from 12 March does not show the days before, so the pool starts from the file of the whole month.
    const march: Part = { source, from: "2026-03-01", through: "2026-03-31" }, before = oldBooks("middle");
    const after = await book(rows, { source, from: "2026-03-12", through: "2026-03-31" }, BOTH, source === "csv" ? await open(rows, march, before, "2026-03-11") : before, { changed: true });
    expect(events(after).filter(event => event.ts >= Date.parse("2026-03-12") / 1000).map(event => [event.kind, event.usd_cents]).sort(), after.text).toEqual([["buy_relief", -9001], ["conversion_in", 9000]]);
    // The balance of the statement holds the income of 11 March, so the pool starts with it, at ECB.
    expect(openings(after).at(-1)).toMatchObject({ as_of: "2026-03-11", usd_cents: 80700, eur_cents: 67250 });
    expect(after.confirmed).toBe(1);
    // The income itself is named, with the way out.
    const all = await book(rows, { ...march, withoutLots: true }, ["distributions"], after, { changed: true });
    expect(events(all)).toHaveLength(events(after).length);
    expect(all.text).toMatch(source === "csv" ? /usd_pool_before_opening.{0,300}book it by hand/ : /lightyear_other_source_day.{0,300}Account Statement CSV/);
  });
});

describe("a company without a USD pool", () => {
  const WHOLE = { from: "2026-04-01", through: "2026-04-30", readFrom: "2020-01-01" }, FIRST = [deposit("2026-04-02T08:00:00Z")];
  const empty = () => ({ ...start("fifo", null), lots: [] });
  it.each([["csv", "2026-04-30"], ["mcp", TODAY]] as const)("opens at zero when the reading holds the whole history and ends at the USD that Lightyear shows (%s)", async (source, as_of) => {
    // Without the opening lots of other tests: the first purchase is in the reading.
    const after = await book(APRIL, { source, ...WHOLE }, BOTH, empty(), { first: FIRST });
    expect(openings(after).map(({ as_of, usd_cents, eur_cents }) => [as_of, usd_cents, eur_cents]), after.text).toEqual([["2026-04-09", 0, 0]]);
    expect(after.confirmed).toBeUndefined();
    expect(after.balance).toEqual({ usd: 20.01, as_of });
    expect(events(after)).toHaveLength(4);
    // The owner sees the figure, and that nothing here checks it.
    expect(after.log).toContain(`From an empty account the reading leads to 20.01 USD on ${as_of}, the balance given for Lightyear (not checked by this server).`);
  });
  const preview = async (rows: Row[], part: Part, more: Record<string, unknown>, first = FIRST) =>
    (await tool("trades", empty()).book({ ...input(part, rows, first), reporting_method: "efs_fair_value", ...more })).dry.payload;
  it("asks for the balance first, and books no USD without it", async () => {
    const said = await preview(APRIL, { source: "mcp", ...WHOLE }, {});
    expect(said.needs_decision).toEqual([expect.objectContaining({ as_of: "2026-04-09", statement_usd: 0, next_action: { tool: "book_lightyear_trades", args: { usd_balance: { as_of: TODAY } } } })]);
    expect(said.created).toBe(0);
  });
  it.each(["csv", "mcp"] as const)("USD that never moved is not zero: the start is refused and the owner confirms (%s)", async source => {
    const as_of = source === "csv" ? "2026-04-30" : TODAY, said = await preview(APRIL, { source, ...WHOLE }, { usd_balance: { usd: 120.01, as_of } });
    expect(said.needs_decision).toEqual([expect.objectContaining({ lightyear_usd: 120.01, statement_usd: 0, meaning: expect.stringMatching(/shows 120\.01 USD for .*leads to 20\.01 USD/) as string, next_action: expect.objectContaining({ tool: "book_lightyear_fx_revaluation" }) as unknown })]);
    expect(said.created).toBe(0);
  });
  it("names the movements of the last week when the balance differs, also those after the period", async () => {
    const recent = rowsOf([{ at: "2026-10-26T15:00:00Z", kind: "income", usd: 700 }, { at: "2026-10-31T09:00:00Z", kind: "income", usd: 300 }], 31), rows = [...APRIL, ...recent];
    const part: Part = { source: "mcp", ...WHOLE };
    // Both are in the balance: the reading and the balance agree.
    expect((await preview(rows, part, { usd_balance: { usd: 30.01, as_of: TODAY } })).needs_decision).toBeUndefined();
    const said = await preview(rows, part, { usd_balance: { usd: 27.01, as_of: TODAY } });
    expect(said.needs_decision![0]!.in_doubt).toEqual(["2026-10-26 dividend 7.00 USD", "2026-10-31 dividend 3.00 USD"]);
    expect(said.needs_decision![0]!.meaning).toContain("Read everything again from 2026-11-07 on");
  });
  it("one cent is a difference", async () => {
    const said = await preview(APRIL, { source: "csv", ...WHOLE }, { usd_balance: { usd: 20.02, as_of: "2026-04-30" } });
    expect(said.needs_decision![0]).toMatchObject({ lightyear_usd: 20.02 });
    expect(said.created).toBe(0);
  });
  // Before the first movement every account holds 0 USD, so an earlier day proves nothing.
  it.each([["after the file ends", TODAY, 20.01], ["before the first movement", "2026-04-01", 0]])("a balance of a day %s is not compared", async (_, as_of, usd) => {
    const said = await preview(APRIL, { source: "csv", ...WHOLE }, { usd_balance: { usd, as_of } });
    expect(said.needs_decision![0]!.meaning).toMatch(/as_of 2026-04-30\. A balance of another day cannot be compared/);
    expect(said.created).toBe(0);
  });
  it.each(["csv", "mcp"] as const)("takes the owner's balance when the reading contradicts itself: a cash fund sale without the units (%s)", async source => {
    const rows = [...rowsOf([{ at: "2026-04-08T12:00:00Z", kind: "fund", usd: 5000, sold: true }], 51), ...APRIL];
    const after = await book(rows, { source, from: "2026-04-01", through: "2026-04-30", readFrom: "2020-01-01" }, BOTH, start("fifo", null), { first: [deposit("2026-04-02T08:00:00Z")] });
    expect(after.confirmed, after.text).toBe(1);
    expect(events(after)).toHaveLength(4);
  });
  it("never assumes zero: without a first deposit the owner confirms the balance once", async () => {
    const after = await book(APRIL, april("csv"), BOTH, start("fifo", null));
    expect(after.confirmed, after.text).toBe(1);
    expect(events(after)).toHaveLength(4);
  });
});

describe("income that has an entry but is missing from the USD pool", () => {
  const INCOME = rowsOf([{ at: "2026-04-08T09:00:00Z", kind: "income", usd: 8000 }], 61)[0]!, rows = [INCOME, ...APRIL];
  const entry = (more: Partial<Journal> = {}, eur = 64.5): Journal => ({ id: 700, document_number: `LY:${INCOME.ref}`, title: "Lightyear tulu: Dividend AMD", operation_type: "ENTRY", effective_date: "2026-04-08", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount: eur }, { accounts_id: 8320, type: "C", amount: eur }], ...more } as Journal);
  const PART: Part = { source: "csv", from: "2026-04-01", through: "2026-04-30" }, FIRST = [deposit("2026-04-02T08:00:00Z")];

  it("enters a new pool once, at the EUR of its entry", async () => {
    const after = await book(rows, PART, BOTH, { ...start("fifo", null, [entry()]), lots: [] }, { first: FIRST });
    expect(openings(after).map(({ as_of, usd_cents }) => [as_of, usd_cents]), after.text).toEqual([["2026-04-07", 0]]);
    expect(after.confirmed).toBeUndefined();
    expect(events(after).filter(event => event.ref === INCOME.ref)).toEqual([expect.objectContaining({ kind: "distribution_in", usd_cents: 8000, eur_cents: 6450, journal_id: 700 })]);
    expect(events(after)).toHaveLength(5);
    expect(after.log).toContain("2026-04-08 80.00 USD at 64.50 EUR (entry 700)");
    expect(conserved(after, [{ ...INCOME, entered: 6450 }, ...APRIL], undefined, undefined, { lots: false })).toEqual([]);
    expect(journals(after).filter(journal => journal.document_number === `LY:${INCOME.ref}`)).toHaveLength(1);
  });
  it("enters a pool that has its opening already", async () => {
    const after = await book(rows, { ...PART, from: "2026-03-01" }, BOTH, { ...start("fifo", 100000, [entry()]) });
    expect(openings(after)).toHaveLength(1);
    expect(events(after).filter(event => event.ref === INCOME.ref), after.text).toEqual([expect.objectContaining({ usd_cents: 8000, eur_cents: 6450 })]);
    expect(after.confirmed).toBeUndefined();
  });
  it.each([["a new pool", null], ["a pool that has its opening", 0]] as const)("a month with nothing but income: the month-end valuation takes it over (%s)", async (_, opening) => {
    const part: Part = { ...PART, from: "2026-03-01" };
    const after = await revalue([INCOME], part, { ...start("fifo", opening, [entry()]), lots: [] }, 8000, FIRST);
    expect(events(after), after.text).toEqual([expect.objectContaining({ ref: INCOME.ref, usd_cents: 8000, eur_cents: 6450, journal_id: 700 })]);
    expect(records(after).filter(record => record.record === "checkpoint" && record.kind === "revaluation")).toEqual([expect.objectContaining({ as_of: "2026-04-30", usd_cents: 8000, eur_cents: 6400 })]);
  });
  it.each<[string, Journal[], RegExp]>([
    ["two entries", [entry(), entry({ id: 701 })], /entries 700, 701\): more than one entry has its number/],
    ["a draft", [entry({ registered: false })], /entry 700\): the entry is a draft/],
    ["no EUR on the broker account", [entry({ postings: [{ accounts_id: 1550, type: "D", amount: 64.5 }, { accounts_id: 8320, type: "C", amount: 64.5 }] } as Partial<Journal>)], /entry 700\): the entry does not show the EUR/],
  ])("%s: it is named, and no USD is booked until that is settled", async (_, booked, reason) => {
    const env = tool("trades", { ...start("fifo", null, booked), lots: [] });
    const { dry } = await env.book({ ...input(PART, rows, FIRST), reporting_method: "efs_fair_value", usd_balance: { usd: 100.01, as_of: "2026-04-30" } });
    expect(dry.payload.needs_decision![0]!.meaning).toMatch(reason);
    expect(dry.payload.created).toBe(0);
  });
  it("is not taken over beside an equal conversion that 0.64 may have booked with it", async () => {
    const out = rowsOf([{ at: "2026-04-08T09:00:15Z", kind: "out", usd: 8000 }], 62)[0]!;
    const after = await book([INCOME, out, ...APRIL], PART, BOTH, { ...start("fifo", null, [entry()]), lots: [] }, { first: FIRST });
    expect(openings(after).map(({ as_of, usd_cents }) => [as_of, usd_cents]), after.text).toEqual([["2026-04-08", 0]]);
    expect(events(after).map(event => event.ref)).not.toContain(out.ref);
    expect(events(after)).toHaveLength(4);
  });
});
