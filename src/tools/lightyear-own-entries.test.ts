import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, content, files, forgetBooks, held, input, journals, keyOf, start, times, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinConversion } from "../__fixtures__/lightyear-twin.js";
import { withDigest } from "../lightyear/numbers.js";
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
  postings: Object.entries(amounts).map(([id, amount]) => ({ accounts_id: Number(id), ...(Number(id) === 1020 ? { accounts_dimensions_id: 71 } : {}), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })), ...more } as unknown as Journal);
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
    expect(after.text).toContain(keyOf(rows[1]!));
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
  it("7: a new account id does not hide what was booked under the old one", async () => {
    const rows = [...rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 15100, days: 2 }]), ...rowsOf([{ at: "2026-03-12T10:00:00Z", kind: "eurbuy", usd: 17100 }], 3)];
    const first = await book(rows, { source: "mcp", from: "2026-03-01", through: "2026-03-10", withoutLots: true }, BOTH, start("fifo", 0));
    expect(journals(first)).toHaveLength(1);
    const after = await book(rows, { source: "mcp", from: "2026-03-10", through: "2026-03-31", withoutLots: true, account: "acct-other" }, ["trades"], first);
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
    expect(journals(books).filter(journal => journal.document_number?.startsWith("LY:IN-"))).toHaveLength(720);
    expect(held(books).usd).toBe(72000);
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
  it("asks about an entry near a purchase even when that purchase is booked", async () => {
    const purchase = rows.slice(0, 1);
    const first = await book(purchase, MARCH, ["trades"], start("fifo", 0));
    const draft = made(first)[0]!;
    first.env!.ledger.set(8960, hand("2026-03-11", { 1120: -151, 1550: 151 }));
    const again = await book(purchase, MARCH, ["trades"], first);
    expect(asks(again), again.text).toBe(true);
    expect(again.text).toContain(`"entries":[${draft.id}]`);
    expect(made(again)).toHaveLength(1);
    const done = await book(purchase, { ...MARCH, own: new Map([[8960, []]]) }, ["trades"], again);
    expect(asks(done)).toBe(false);
    expect(made(done)).toHaveLength(1);
  });
  it("is saved also when nothing is left to book", async () => {
    const all = await book(rows, { ...MARCH, own: new Map([[8960, rows]]) }, BOTH, start("fifo", 0, [entry])), again = await book(rows, MARCH, BOTH, all);
    expect([made(again), asks(again)]).toEqual([[], false]);
  });
  it.each([
    ["a reference that is not in the reading", [{ journal_id: 8960, books: ["OR-NONE"] }], /entry 8960 names a reference that Lightyear does not show/],
    ["an entry of the tools", [{ journal_id: 9001, books: [] }], /entry 9001 is not an entry made by hand/],
  ])("is refused for %s", async (_, own_entries, message) => {
    const books = start("fifo", 0, [entry, hand("2026-03-10", { 1550: 151, 1120: -151 }, { id: 9001, document_number: withDigest(`LY:${keyOf(rows[0]!)}`, "2026-03-10", hand("2026-03-10", { 1550: 151, 1120: -151 }).postings!, () => true), title: "Lightyear Buy: 1.000000 SAP" })]);
    for (const [name, more] of [["trades", { reporting_method: "efs_fair_value" }], ["distributions", {}]] as const) {
      const env = tool(name, books), args = { ...input({ ...MARCH, from: "2026-02-15" }, rows), ...more, dry_run: true };
      const question_id = (await env.run(args)).payload.needs_decision?.find(question => question.journal_id === 8960)?.question_id;
      expect(question_id).toBeDefined();
      const { payload } = await env.run({ ...args, own_entries: own_entries.map(answer => ({ ...answer, question_id })) });
      expect([payload.category, payload.error], name).toEqual(["lightyear_own_entries", expect.stringMatching(message)]);
    }
  });
  it("offers only the matching purchase and asks about unexplained investment entries outside the days", async () => {
    const other = [hand("2026-03-10", { 1120: 151, 1020: -151 }, { operation_type: "TRANSACTION" }), hand("2026-03-10", { 1120: -151, 1020: 151 }, { id: 8961, document_number: null, operation_type: "TRANSACTION" }), hand("2026-03-31", { 1120: -3, 8500: 3 }, { id: 8962, document_number: withDigest("LY-FX:TESTACCT1:USD:2026-03-31", "2026-03-31", hand("2026-03-31", { 1120: -3, 8500: 3 }).postings!, () => true) }),
      hand("2026-03-02", { 1550: 151, 1120: -151 }, { id: 8963 }), hand("2026-05-20", { 1550: 151, 1120: -151 }, { id: 8964 }), hand("2026-03-10", { 1550: 151, 1020: -151 }, { id: 8965 }), hand("2026-03-10", { 1550: 151, 1120: -151 }, { id: 8966, is_deleted: true })];
    const books = await book(rows, MARCH, BOTH, start("fifo", 0, other));
    expect([asks(books), made(books).length], books.text).toEqual([true, 0]);
    for (const id of [8963, 8964]) expect(books.text).toMatch(new RegExp(`"journal_id":${id},[^}]*"rows":\\[\\]`));
    const answered = await book(rows, { ...MARCH, own: new Map([[8963, []], [8964, []], [8965, []]]) }, BOTH, books);
    expect([asks(answered), made(answered).length], answered.text).toEqual([false, 3]);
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
    expect(next.text).toMatch(/2026-03-20 Buy SAP 151\.00 EUR.*Book them first/s);
    const again = await book(rows, march, ["trades"], { ...next, lots: lots[0]! }), after = await book(rows, april, ["trades"], again);
    expect(live(after), after.text).toHaveLength(2);
  });
  it("is open while the next month stands, and both can be made again", async () => {
    const { books, lots } = await booked(march, april), [first, second] = live(books).map(journal => journal.id!);
    remove(books, first!);
    const held = await book(rows, march, ["trades"], { ...books, lots: lots[0]! });
    expect(live(held)).toHaveLength(2);
    expect(live(held).map(journal => journal.id)).toContain(second);
    expect(live(held).filter(journal => journal.effective_date === "2026-03-31")).toHaveLength(1);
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
    if (more) expect(next.text).toMatch(/"journal_id":9500.*changed or copied/);
  });
});

describe("corrections to a row in an entry made by hand", () => {
  const income = (usd: number) => movement({ id: 1, at: "2026-03-12T10:00:00Z", kind: "income", interest: true, usd });
  const buy = movement({ id: 2, at: "2026-03-20T11:00:00Z", kind: "buy", usd: 5000 });
  const own = new Map([[8960, [income(12000)]]]);
  const seed = () => book([income(10000)], { ...MARCH, own }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 96, 8400: -96 })]));

  it("expires the answer for two incomes with the same key when their total changes and keeps the corrected group", async () => {
    const pair = (usd: number) => [income(10000), movement({ id: 2, at: "2026-03-12T10:00:00Z", kind: "income", interest: true, usd })];
    const first = await book(pair(10000), { ...MARCH, own }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 160, 8400: -160 })]));
    expect(held(first)).toEqual({ usd: 20000, eur: 16000 });
    const waiting = await book(pair(12000), MARCH, BOTH, first);
    expect(waiting.text).toContain("lightyear_own_entry");
    expect(waiting.text).toMatch(/2 movements.*gross 100.*now Interest USD gross 100.*gross 120/);
    expect(waiting.text).toContain('"usd":220');
    waiting.env!.ledger.set(8960, hand("2026-03-12", { 1120: 176, 8400: -176 }));
    const corrected = await book(pair(12000), { ...MARCH, own }, BOTH, waiting);
    expect(held(corrected)).toEqual({ usd: 22000, eur: 17600 });
    // An older export cannot replace the pair. A complete day showing one copy needs a new answer.
    const partial = await book([income(10000)], { ...MARCH, through: "2026-03-16", readTo: "2026-03-16" }, BOTH, corrected);
    expect(held(partial)).toEqual(held(corrected));
    const reduced = await book([income(10000)], MARCH, BOTH, partial);
    expect(reduced.text).toContain("lightyear_own_entry");
    expect(reduced.text).toContain('"usd":100');
    const restored = await book(pair(12000), { ...MARCH, own }, BOTH, reduced);
    expect(held(restored)).toEqual(held(corrected));
    const opening = await tool("revaluation", restored).run({ ...input({ ...MARCH, from: "2026-02-15" }, pair(12000)), mode: "opening", as_of: MARCH.through, expected_usd_holding: 220 });
    expect(opening.payload).toMatchObject({ status: "would_store_opening", not_booked_count: 0, usd_amount: 220, target_eur: 176 });
    const later = movement({ id: 3, at: "2026-04-04T11:00:00Z", kind: "buy", usd: 5000 });
    const next = await book([later], { ...MARCH, from: "2026-03-18", through: "2026-04-30" }, BOTH, restored);
    expect(made(next)).toHaveLength(1);
    expect(held(next)).toEqual({ usd: 17000, eur: 13600 });
  });

  it.each(["csv", "mcp"] as const)("uses the latest %s amount after confirmation and asks again on another change", async source => {
    const first = await seed(), rows = [income(12000), buy], part = { ...MARCH, source };
    expect(first.text).toMatch(/96\.00 EUR instead of the net 80\.00 EUR/);
    expect(held(first)).toEqual({ usd: 0, eur: 0 });
    const waiting = await book(rows, part, BOTH, first);
    expect(made(waiting)).toEqual([]);
    expect(waiting.text).toContain("latest reading");
    expect(waiting.text).toMatch(/gross 100.*now Interest USD gross 120/);
    const answered = await book(rows, { ...part, own }, BOTH, waiting);
    expect(made(answered), answered.text).toHaveLength(1);
    expect(made(answered)[0]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1120, type: "C", amount: 40 }));
    expect(held(answered)).toEqual({ usd: 7000, eur: 5600 });
    const repeated = await book(rows, part, BOTH, answered);
    expect(repeated.text).not.toContain("lightyear_own_entry");
    expect(held(repeated)).toEqual(held(answered));
    const opening = await tool("revaluation", repeated).run({ ...input({ ...part, from: "2026-02-15" }, rows), mode: "opening", as_of: MARCH.through });
    expect(opening.payload).toMatchObject({ status: "would_store_opening", not_booked_count: 0, usd_amount: 70, target_eur: 56 });
    const next = await book([income(14000), buy], part, BOTH, repeated);
    expect(next.text).toContain("lightyear_own_entry");
    expect(next.text).toContain("now Interest USD gross 140");
    expect(made(next)).toHaveLength(1);
  });

  it("uses the last known USD amount when a corrected row disappears and the owner confirms it again", async () => {
    const first = await seed(), corrected = await book([income(12000)], { ...MARCH, own }, BOTH, first);
    expect(held(corrected)).toEqual({ usd: 12000, eur: 9600 });
    const waiting = await book([buy], MARCH, BOTH, corrected);
    expect(waiting.text).toMatch(/gross 120.*no longer shown/);
    expect(waiting.text).toContain("last known amounts");
    expect(made(waiting)).toEqual([]);
    const answered = await book([buy], { ...MARCH, own }, BOTH, waiting);
    expect(made(answered)).toHaveLength(1);
    expect(held(answered)).toEqual({ usd: 7000, eur: 5600 });
    const opening = await tool("revaluation", answered).run({ ...input({ ...MARCH, from: "2026-02-15" }, [buy]), mode: "opening", as_of: MARCH.through });
    expect(opening.payload).toMatchObject({ status: "would_store_opening", not_booked_count: 0, usd_amount: 70, target_eur: 56 });
  });

  it("requires confirmed lots after a price correction in an entry for two purchases", async () => {
    const purchases = (usd: number) => rowsOf([{ at: "2026-03-12T09:00:00Z", kind: "eurbuy", usd }, { at: "2026-03-12T10:00:00Z", kind: "eurbuy", usd: 4000 }]);
    const original = purchases(10000), current = purchases(12000), own = new Map([[8960, current]]);
    // The correction removes excess precision without changing the nine-place movement key.
    original[0]!.twin.rows[0]![5] = "1.0000000001";
    expect(keyOf(original[0]!)).toBe(keyOf(current[0]!));
    const first = await book(original, { ...MARCH, own }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: -160, 1550: 160 })]));
    const waiting = await book(current, MARCH, BOTH, first);
    expect(waiting.text).toContain("lightyear_own_entry");
    expect(waiting.text).toContain('"eur":-120');
    expect(waiting.text).toMatch(/Buy 1\.0000000001 SAP EUR gross 100.*now Buy 1 SAP EUR gross 120/);
    const assigned = await book(current, { ...MARCH, withoutLots: false, own }, BOTH, { ...waiting, lots: [] });
    expect(assigned.text).toMatch(/confirm.*lots/i);
    const lots = [12000, 4000].map((carrying_cents, i) => ({ carrying_cents, reference: "ORDER" + i, acquired_on: "2026-03-12", quantity: "1", isin: "DE0007164600" }));
    const confirmed = await book(current, { ...MARCH, from: "2026-03-13", withoutLots: false }, BOTH, { ...assigned, lots });
    expect(confirmed.text, confirmed.text).toContain('"closing_lots"');
    expect(made(confirmed)).toEqual([]);
    expect(confirmed.lots, confirmed.text).toMatchObject([
      { quantity: "1", carrying_cents: 12000 }, { quantity: "1", carrying_cents: 4000 },
    ]);
  });

  it.each([10000, 12000])("uses the corrected sale quantity to relieve a hand-booked lot (original USD cents %i)", async amount => {
    const sale = (usd: number) => movement({ id: 1, at: "2026-03-12T10:00:00Z", kind: "sell", usd });
    const original = sale(amount), current = sale(12000), own = new Map([[8960, [current]]]);
    original.twin.rows[0]![5] = "1.0000000001";
    expect(keyOf(original)).toBe(keyOf(current));
    const first = await book([original], { ...MARCH, own }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 96, 1550: -30, 8330: -66 })]));
    const waiting = await book([current], MARCH, BOTH, first);
    expect(waiting.text).toMatch(/Sell 1\.0000000001 AMD USD.*now Sell 1 AMD USD/);
    const confirmed = await book([current], { ...MARCH, withoutLots: false, own }, BOTH, waiting);
    expect(made(confirmed)).toEqual([]);
    expect(confirmed.lots, confirmed.text).toContainEqual(expect.objectContaining({ isin: "US0079031078", quantity: "99", carrying_cents: 297000 }));
    expect(held(confirmed)).toEqual({ usd: 12000, eur: 9600 });
  });
});

describe("USD income in an entry made by hand", () => {
  it.each(["csv", "mcp"] as const)("reopens an answer when another identical income appears and uses both after the answer (%s)", async source => {
    const income = { at: "2026-03-12T10:00:00Z", kind: "income", interest: true, usd: 10000 } as const;
    const rows = rowsOf([income, income, { at: "2026-03-20T11:00:00Z", kind: "buy", usd: 5000 }]);
    const part = { ...MARCH, source }, own = new Map([[8960, rows.slice(0, 1)]]);
    const first = await book(rows.slice(0, 1), { ...part, own }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 160, 8400: -160 })]));
    expect(first.text).toMatch(/160\.00 EUR instead of the net 80\.00 EUR/);
    expect(held(first)).toEqual({ usd: 0, eur: 0 });
    const again = await book(rows, part, BOTH, first);
    expect(again.text).toContain("lightyear_own_entry");
    expect(again.text).toContain("2 movements");
    expect(made(again)).toHaveLength(0);
    const answered = await book(rows, { ...part, own }, BOTH, again);
    expect(made(answered), answered.text).toHaveLength(1);
    expect(made(answered)[0]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1120, type: "C", amount: 40 }));
    expect(held(answered)).toEqual({ usd: 15000, eur: 12000 });
  });

  const rows = rowsOf([{ at: "2026-03-12T10:00:00Z", kind: "income", usd: 3000 }, { at: "2026-03-12T11:00:00Z", kind: "eurincome", usd: 2400 }, { at: "2026-03-20T11:00:00Z", kind: "buy", usd: 2000 }]);
  const entry = (amount: number): Journal => ({ id: 8960, document_number: `LY:${rows[0]!.ref}`, title: "Tulud", effective_date: "2026-03-12", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount }, { accounts_id: 8400, type: "C", amount }] });
  it("enters the USD pool at the value of the tools, also when the entry books EUR income beside it", async () => {
    for (const [amount, booked] of [[48, rows.slice(0, 2)], [24, rows.slice(0, 1)]] as const) {
      const books = await book(rows, { ...MARCH, own: new Map([[8960, booked]]) }, BOTH, start("fifo", 100000, [entry(amount)]));
      expect(times(books, rows[0]!), books.log).toBe(1);
      expect(times(books, rows[2]!)).toBe(1);
      expect(held(books)).toEqual({ usd: 101000, eur: 92400 - Math.round(92400 * 2000 / 103000) });
    }
  });
});

describe("smaller findings of round 8", () => {
  it("asks about the earliest twenty entries first and says how many are left", async () => {
    const days = Array.from({ length: 25 }, (_, index) => `2026-03-${String(index + 1).padStart(2, "0")}`), rows = rowsOf(days.map(day => ({ at: `${day}T09:00:00Z`, kind: "eurbuy" as const, usd: 10000 })));
    const journals = days.map((day, index): Journal => ({ id: 700 + index, title: "Ost", effective_date: day, registered: true, is_deleted: false, cl_currencies_id: "EUR",
      postings: [{ accounts_id: 1550, type: "D", amount: 1 }, { accounts_id: 1120, type: "C", amount: 1 }] })).reverse();
    const { payload } = await tool("trades", { ...start("fifo", 0), journals }).run({ ...input({ ...MARCH, from: "2026-02-15" }, rows), reporting_method: "efs_fair_value", dry_run: true });
    const asked = payload.needs_decision as unknown as Array<{ journal_id: number; ask: string }>;
    expect(asked.map(question => question.journal_id)).toEqual(Array.from({ length: 20 }, (_, index) => 700 + index));
    expect(asked[0]!.ask).toContain("5 more wait for an answer");
    expect(JSON.stringify(payload)).not.toContain("would_create");
  });
  it("a conversion without a fee whose rate is rounded can be valued from both sources", async () => {
    const at = "2026-03-10T09:00:00Z", plain = movement({ id: 1, at, kind: "in", usd: 572675 }), twin = twinConversion(at, "EUR", 5000, 5726.75, 0, at, 1.14535);
    const row: Row = { ...plain, eur: -500000, twin: { ...twin, rows: twin.rows.map(cells => cells.map((cell, index) => index === 1 ? plain.ref : cell)) } };
    const books = await book([row], MARCH, BOTH, start("fifo", 0));
    expect(held(books)).toEqual({ usd: 572675, eur: 500000 });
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
    const { payload } = await tool("trades", start("fifo", 0)).run({ ...input({ ...MARCH, from: "2026-02-15" }, [row!]), reporting_method: "efs_fair_value", skip_tickers: "SAP", dry_run: true });
    expect(JSON.stringify(payload)).toContain(keyOf(row!));
  });
  it("a late cash fund movement needs no entry, so it is not named", async () => {
    const [fund, order] = rowsOf([{ at: "2026-03-31T09:00:00Z", kind: "fund", usd: 5000, days: 2 }, { at: "2026-03-31T10:00:00Z", kind: "eurbuy", usd: 5000, days: 2 }]);
    const parse = (rows: Row[]) => tool("parse", start("fifo", 0)).text(input({ source: "mcp", from: "2026-04-01", through: "2026-04-30", month: "2026-04" }, rows));
    expect(await parse([fund!])).not.toContain("are not booked");
    expect(await parse([fund!, order!])).toContain("1 movement(s) dated before 2026-04-01 are not booked");
  });
});
