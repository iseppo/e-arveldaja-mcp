import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, events, files, forgetBooks, input, journals, OLD_BOOKS, oldBooks, openings, start, times, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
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
