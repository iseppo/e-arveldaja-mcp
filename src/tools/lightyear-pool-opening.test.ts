import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, deposit, events, files, forgetBooks, held, journals, OLD_BOOKS, oldBooks, open, openings, records, revalue, start, TODAY, type Books, type Part } from "../__fixtures__/lightyear-books.js";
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
    const plan = { kind: "transition" as const, as_of: "2026-03-11", recorded: null, statement_usd_cents: 0 };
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
  it.each(["csv", "mcp"] as const)("opens at zero without a question when the reading holds the whole history (%s)", async source => {
    const part: Part = { source, from: "2026-04-01", through: "2026-04-30", readFrom: "2020-01-01" };
    // Without the opening lots of other tests: the first purchase is in the reading.
    const after = await book(APRIL, part, BOTH, { ...start("fifo", null), lots: [] }, { first: [deposit("2026-04-02T08:00:00Z")] });
    expect(openings(after).map(({ as_of, usd_cents, eur_cents }) => [as_of, usd_cents, eur_cents]), after.text).toEqual([["2026-04-09", 0, 0]]);
    expect(after.confirmed).toBeUndefined();
    expect(events(after)).toHaveLength(4);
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
