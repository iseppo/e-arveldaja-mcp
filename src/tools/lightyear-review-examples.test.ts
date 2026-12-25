import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, content, files, forgetBooks, freshBooks, held, input, journals, MARCH_FIRST, MARCH_LAST, named, start, sums, times, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import type { Journal } from "../types/api.js";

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

/**
 * The examples of the reviews: movements whose amounts and times left open which conversion belonged to which purchase, sale or
 * income. USD in cents. No answer to that question is needed any more, so each of them is simply booked, once.
 */
const on = (time: string, kind: Spec["kind"], usd: number, more: Partial<Spec> = {}): Omit<Spec, "id"> => ({ at: `2026-03-10T${time}Z`, kind, usd, ...more });
const EXAMPLES: Record<string, Array<Omit<Spec, "id">>> = {
  "two purchases, each with a conversion of its own second": [on("14:29:35", "in", 11496, { fee: 35 }), on("14:29:35", "buy", 11496, { fee: 11 }), on("15:37:20", "in", 11496, { fee: 35 }), on("15:37:20", "buy", 11496, { fee: 11 })],
  "two conversions within a minute of two purchases": [on("10:00:10", "in", 10000), on("10:00:20", "in", 10000), on("10:00:25", "buy", 10000), on("10:00:30", "buy", 10000)],
  "a conversion between two purchases, another in the afternoon": [on("10:00:00", "buy", 10000), on("10:00:20", "in", 10000), on("10:00:30", "buy", 10000), on("17:00:00", "in", 10000)],
  "amounts a cent apart that fit both ways": [on("10:00:10", "in", 11506), on("10:00:20", "in", 11505), on("10:00:50", "buy", 11506), on("10:00:55", "buy", 11505), on("17:00:20", "in", 11505), on("17:00:40", "buy", 11505)],
  "one conversion for two purchases of its second": [on("16:21:12", "in", 11506), on("16:21:12", "buy", 11506), on("16:21:12", "buy", 11506, { sold: true }), on("16:29:09", "in", 11505), on("16:29:09", "buy", 11505)],
  "one earlier conversion and two purchases": [on("09:55:00", "in", 5000), on("10:00:00", "buy", 5000), on("10:00:05", "buy", 5000)],
  "a conversion hours before its purchase": [on("07:00:00", "in", 7000), on("09:00:00", "buy", 7000)],
  "one conversion more than purchases": [on("08:00:00", "in", 7000), on("10:00:00", "in", 7000), on("10:00:00", "buy", 7000), on("11:00:00", "in", 7000), on("11:00:00", "buy", 7000)],
  "two equal sales, one conversion between them": [on("13:40:58", "sell", 9990, { fee: 10 }), on("13:41:27", "out", 9990), on("16:39:20", "sell", 9990, { fee: 10 })],
  "a cash fund sale just before a conversion": [on("20:34:12", "fund", 20018, { sold: true }), on("20:35:07", "out", 20018, { fee: 70 })],
  "a dividend, a conversion a cent off, a later sale": [on("09:00:00", "income", 3399, { tax: 600 }), on("09:00:15", "out", 3399), on("15:00:00", "sell", 3400, { fee: 100 })],
  "a dividend, a conversion and two sales": [on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400), on("09:00:30", "sell", 3400, { fee: 100 }), on("10:00:00", "sell", 3400, { fee: 100 })],
  "a conversion of a part of the interest": [on("09:00:00", "income", 4000), on("09:00:15", "out", 3400), on("15:00:00", "sell", 3400, { fee: 100 })],
  "income that was kept and changed in the afternoon": [on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400), on("10:00:00", "income", 3400), on("16:00:00", "out", 3400)],
  "interest before a conversion that another income used": [on("08:30:00", "income", 3400), on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400)],
  "a conversion a cent off, before the income": [on("08:00:00", "out", 3399), on("09:00:00", "income", 3400, { tax: 600 })],
  "a sale and two conversions of its amount": [on("09:00:00", "sell", 3400, { fee: 100 }), on("09:00:15", "out", 3400), on("16:00:00", "out", 3400)],
  "a purchase after a sale's conversion": [on("09:00:00", "sell", 3400, { fee: 100 }), on("09:00:15", "out", 3400), on("09:00:20", "buy", 3400, { fee: 100 })],
  "a conversion before midnight and its purchase after it": [on("23:59:50", "in", 3400, { fee: 10 }), { at: "2026-03-11T00:00:05Z", kind: "buy", usd: 3400, fee: 100 }],
  "a purchase paid from three sources": [on("09:00:00", "income", 1000), on("09:30:00", "in", 1000), on("09:30:20", "in", 1000), on("09:30:30", "buy", 5000)],
};
const FORWARD = ["distributions", "trades"] as const, BACK = ["trades", "distributions"] as const, WHOLE = { from: MARCH_FIRST, through: MARCH_LAST };

it.each(Object.entries(EXAMPLES))("books every movement once, from both sources and in any order: %s", async (_name, specs) => {
  const rows = specs.map((spec, index) => movement({ ...spec, id: index + 1 })), before = { usd: 100000, eur: 90000 };
  const csv = await book(rows, { source: "csv", ...WHOLE }, FORWARD, start("fifo", 100000));
  expect(conserved(csv, rows, before)).toEqual([]);
  expect(rows.filter(row => row.kind !== "fund" && times(csv, row) !== 1), csv.text).toEqual([]);
  expect(csv.confirmed).toBeUndefined();
  for (const [source, order] of [["csv", BACK], ["mcp", FORWARD], ["mcp", BACK]] as const) {
    const other = await book(rows, { source, ...WHOLE }, order, start("fifo", 100000));
    expect(content(other), other.text).toEqual(content(csv));
  }
  const monthly = await book(rows, { source: "csv", ...WHOLE, monthly: true }, FORWARD, start("fifo", 100000));
  expect([sums(monthly), held(monthly)], monthly.text).toEqual([sums(csv), held(csv)]);
});


const before = { usd: 100000, eur: 90000 }, SOURCES = ["csv", "mcp"] as const, MARCH = (source: Part["source"], more: Partial<Part> = {}): Part => ({ source, ...WHOLE, withoutLots: true, ...more });
const rowsOf = (specs: ReadonlyArray<Omit<Spec, "id">>, first = 1): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + first }));
const made = (books: Books) => journals(books).filter(journal => !journal.is_deleted && journal.id! >= 9000);
const entry = (effective_date: string, amount: number): Journal => ({ id: 8960, title: "valuutakahjum", document_number: "KD-15", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: [{ accounts_id: 8500, type: "D", amount }, { accounts_id: 1120, type: "C", amount }] }) as unknown as Journal;

/** A booked day: a movement of 34 USD with a conversion. */
const FIRST: Record<string, Array<Omit<Spec, "id">>> = {
  income: [on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400)],
  buy: [on("09:00:15", "in", 3400, { fee: 10 }), on("09:00:16", "buy", 3400, { fee: 100 })],
  conversion: [on("09:00:15", "out", 3400)],
};
/** Another movement of 34 USD on that day. */
const SECOND: Record<string, Omit<Spec, "id">> = { income: on("08:30:00", "income", 3400), buy: on("09:00:20", "buy", 3400, { fee: 100 }), sale: on("15:00:00", "sell", 3400, { fee: 100 }) };
const PAIRS = SOURCES.flatMap(first => Object.keys(FIRST).flatMap(one => Object.keys(SECOND).map(other => [first, one, other] as const)));

it.each(PAIRS)("a day booked from one source is known in the other, and one more movement of that day is not lost (first %s: %s, then %s)", async (first, one, other) => {
  const second = first === "csv" ? "mcp" : "csv", rows = rowsOf(FIRST[one]!), more = [...rows, ...rowsOf([SECOND[other]!], 11)];
  const booked = await book(rows, MARCH(first), FORWARD, start("fifo", 100000));
  expect(conserved(booked, rows, before, undefined, { lots: false })).toEqual([]);
  const again = await book(rows, MARCH(second), FORWARD, booked);
  expect(content(again), again.text).toEqual(content(booked));
  const after = await book(more, MARCH(second), FORWARD, booked);
  expect(rows.map(row => times(after, row)), after.text).toEqual(rows.map(() => 1));
  expect(times(after, more.at(-1)!) === 1 || named(after, more.at(-1)!), after.text).toBe(true);
  expect(conserved(after, more, before, undefined, { lots: false, seen: row => rows.includes(row) })).toEqual([]);
});

it.each(["buy", "conversion"])("another run that books the same movements in between stops this one (%s)", async name => {
  const rows = rowsOf(FIRST[name]!), args = { ...input(MARCH("mcp"), rows), reporting_method: "efs_fair_value" };
  let refused = 0;
  for (let moment = 0; moment < 8; moment++) {
    freshBooks();
    const books = start("fifo", 100000), other = tool("trades", books), env = tool("trades", books);
    await other.book(args);
    const { payload } = await env.run(args);
    expect(payload.plan_handle, JSON.stringify(payload)).toBeDefined();
    let reads = 0, late = false;
    const list = env.api.journals.listAll;
    env.api.journals.listAll = vi.fn(async (...given: Parameters<typeof list>) => {
      if (reads++ === moment && !(late = env.created.length > 0)) { for (const [id, journal] of other.ledger) env.ledger.set(id, journal); env.store.upsert(other.store.read()!); }
      return list(...given);
    }) as typeof list;
    const exec = await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle });
    // From its first write on, this run holds the lock of the pool.
    if (reads <= moment || late) break;
    refused++;
    expect(env.created, JSON.stringify([moment, exec.payload])).toHaveLength(0);
  }
  expect(refused).toBeGreaterThan(0);
});

it.each(SOURCES)("two equal conversions of one second cannot be told apart: neither is booked, and both are named (%s)", async source => {
  const rows = rowsOf([on("09:00:15", "out", 3400), on("09:00:15", "out", 3400)]);
  const books = await book(rows, MARCH(source), FORWARD, start("fifo", 100000));
  expect(made(books), books.text).toEqual([]);
  expect(held(books)).toEqual(before);
  expect(named(books, rows[0]!), books.text).toBe(true);
});

it.each(["trades", "distributions"] as const)("round 5: the same broker account under another Lightyear code books nothing again (%s)", async name => {
  const rows = rowsOf([name === "trades" ? on("09:00:00", "eurbuy", 10000) : on("09:00:00", "eurincome", 300)]);
  const booked = await book(rows, MARCH("csv"), FORWARD, start("fifo", 100000));
  expect(made(booked), booked.text).toHaveLength(1);
  const { env, text } = await book(rows, MARCH("mcp", { more: { lightyear_account: "TESTACT1" } }), FORWARD, booked);
  expect(env!.created, text).toHaveLength(0);
});

it.each(SOURCES)("round 5: a journal made by hand near a conversion stops the monthly journal until the owner has answered (%s)", async source => {
  const rows = rowsOf([on("09:00:15", "out", 3400)]), month: Part = { source, ...WHOLE, monthly: true, ...(source === "mcp" ? { month: "2026-03" } : {}) };
  for (const day of ["2026-03-03", "2026-03-10", "2026-03-17", "2026-05-11"]) for (const amount of [3.4, 3.5]) {
    const books = await book(rows, month, FORWARD, start("fifo", 100000, [entry(day, amount)]));
    expect(made(books), books.text).toEqual([]);
    expect(held(books)).toEqual(before);
    expect(books.text).toContain('"journal_id":8960');
  }
  // Too early or too late to hold a movement of the month.
  for (const day of ["2026-03-02", "2026-05-12"]) expect(made(await book(rows, month, FORWARD, start("fifo", 100000, [entry(day, 3.4)]))), day).toHaveLength(1);
});

describe("a movement that settles later than a reading waits for", () => {
  const LATE = { settled: "2026-04-09T09:00:00Z", days: 9 };
  it.each<[string, Array<Omit<Spec, "id">>, Omit<Spec, "id">]>([
    ["a second purchase of the same amount", [on("09:00:00", "eurbuy", 10000)], on("14:00:00", "eurbuy", 10000)],
    ["a second purchase of another amount", [on("09:00:00", "eurbuy", 10000)], on("14:00:00", "eurbuy", 10400)],
    ["interest of another amount", [on("09:00:00", "eurincome", 300)], on("14:00:00", "eurincome", 1000)],
    ["a conversion after its purchase was paid from the pool", [on("09:00:15", "buy", 3400)], on("09:00:00", "in", 3400)],
    ["a conversion after its income was kept in USD", [on("09:00:00", "income", 3400)], on("09:00:15", "out", 3400)],
  ])("is booked or named, also after a change of source: %s", async (_name, first, last) => {
    const moved = (spec: Omit<Spec, "id">, days = 0) => ({ ...spec, at: spec.at.replace("03-10", "03-31"), days });
    const rows = rowsOf([...first.map(spec => moved(spec)), moved(last, LATE.days)]), late = rows.at(-1)!;
    vi.setSystemTime(new Date("2026-04-08T12:00:00Z"));
    const march = await book(rows, MARCH("csv"), FORWARD, start("fifo", 100000));
    expect([times(march, rows[0]!), times(march, late)], march.text).toEqual([1, 0]);
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    for (const source of SOURCES) {
      const april = await book(rows, MARCH(source, { from: "2026-04-01", through: "2026-04-30" }), FORWARD, march);
      expect(times(april, rows[0]!)).toBe(1);
      expect(times(april, late) === 1 || named(april, late), april.text).toBe(true);
    }
  });
});
