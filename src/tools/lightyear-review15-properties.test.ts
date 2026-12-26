import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, book, conserved, journals, same, start, TODAY } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, generate, hand, history, jun, mar, order, posting, purchaseKey, reading, trials } from "../__fixtures__/lightyear-property-history.js";
import { twinIncome } from "../__fixtures__/lightyear-twin.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import * as runs from "../lightyear/run.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

type Books = ReturnType<typeof history>;
const balance = (h: Books, account: number, dimension?: number) => h.live().flatMap(j => j.postings!)
  .filter(p => !p.is_deleted && p.accounts_id === account && (p.accounts_dimensions_id ?? undefined) === dimension)
  .reduce((n, p) => n + (p.type === "D" ? 1 : -1) * Math.round(100 * p.amount!), 0);

// Compare the actual selector output to the decisions used by every preview and execution.
function observe() {
  const opened = vi.spyOn(runs, "openRun");
  return async () => {
    const calls = opened.mock.results.slice();
    opened.mockClear();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const run: Awaited<ReturnType<typeof runs.openRun>> = await call.value;
      if ("code" in run) throw new Error(run.message);
      const { journalStates, questions, notes } = run.coverage;
      expect([...journalStates.keys()].sort()).toEqual(run.evidence!.journals.map(j => j.id!).sort());
      for (const [id, state] of journalStates) {
        expect(["assigned", "excluded", "confirmed", "unresolved"]).toContain(state);
        if (state === "unresolved") expect(questions.some(q => q.journal_id === id) || notes.some(note => note.includes(String(id)))).toBe(true);
      }
    }
    const last: Awaited<ReturnType<typeof runs.openRun>> = await calls.at(-1)!.value;
    if ("code" in last) throw new Error(last.message);
    return last.coverage.journalStates;
  };
}
afterEach(() => { vi.restoreAllMocks(); });

it(`V1: one state per selected entry through assignments, exclusions and edits in ${trials} histories`, async () => {
  const states = observe();
  for (const seed of seeds) {
    const { day, cost, source, pick } = generate(seed), date = day(3), change = pick(1, 5);
    const h = history(seed, cost * 100, cost * 90, [hand(8960, date, posting(1550, (cost * 9 / 10)), posting(1120, -(cost * 9 / 10)))]);
    const args = { ...reading([order(date, "AMD", cost)], mar, source), cost_basis: basis };
    const first = await h.call(args);
    expect(first.created, first.text).toEqual([]);
    expect((await states()).get(8960)).toBe("unresolved");
    const bought = await h.call(args, "trades", { 8960: [purchaseKey(date)] });
    expect((await states()).get(8960)).toBe("assigned");
    expect(bought.result.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: cost * 90 }]);
    expect(balance(h, 1550)).toBe(cost * 90);
    expect(balance(h, 1120)).toBe(-cost * 90);
    const entry = { ...hand(8961, mar, posting(1550, change, 34), posting(8335, -change)), title: "Lightyear AMD" };
    h.ledger().set(8961, entry);
    const excluded = await h.call(args, "trades", { 8961: [] });
    expect(excluded.created, excluded.text).toEqual([]);
    expect((await states()).get(8961)).toBe("excluded");
    expect(balance(h, 1550, 34)).toBe(change * 100);
    h.ledger().set(8961, { ...entry, document_number: "AMENDED-" + seed });
    const edited = await h.call(args);
    expect(edited.created, edited.text).toEqual([]);
    expect((await states()).get(8961)).toBe("unresolved");
    expect(balance(h, 1550)).toBe(cost * 90);
  }
}, 600_000);

it(`V2: corrected purchases clear the investment balance after sale in short and long windows over ${trials} histories`, async () => {
  const states = observe();
  for (const seed of seeds) {
    const { day, cost, source, pick } = generate(seed), date = day(3), sale = day(5);
    const amount = (cost * 9 / 10), adjustment = pick(1, 8), price = cost * 2, method = seed % 4 < 2 ? "fifo" : "weighted_average";
    const run = async (short: boolean) => {
      const h = history(seed, cost * 100, cost * 90, [hand(8960, date, posting(1550, amount), posting(1120, -amount))]);
      const rows = [order(date, "AMD", cost)];
      const saved = await h.call({ ...reading(rows, mar, source), cost_basis: { ...basis, method } }, "trades", { 8960: [purchaseKey(date)] });
      await states();
      expect(saved.result.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: cost * 90 }]);
      expect(balance(h, 1550)).toBe(cost * 90);
      expect(balance(h, 1120)).toBe(-cost * 90);
      h.ledger().set(8961, { ...hand(8961, mar, posting(1550, adjustment), posting(8500, -adjustment)), title: "Lightyear AMD" });
      rows.push(order(sale, "AMD", price, "Sell"));
      const all = reading(rows, jun, source === "csv" ? "mcp" : "csv");
      const next = short ? reading(rows.slice(0, 1), apr, source) : all;
      const held = await h.call(next);
      expect(held.created, held.text).toEqual([]);
      expect((await states()).get(8961)).toBe("unresolved");
      const assigned = await h.call(next, "trades", { 8961: [purchaseKey(date)] });
      expect((await states()).get(8961)).toBe("assigned");
      expect(assigned.created, assigned.text).toEqual([]);
      if (!short) expect(assigned.text).toMatch(/confirm.*lots/i);
      const lot = { acquired_on: date, isin: "US0079031078", carrying_cents: (amount + adjustment) * 100, quantity: "1", reference: "AMD" };
      const fixed = await h.call({ ...next, cost_basis: { ...basis, method, as_of: mar, lots: [lot] } });
      await states();
      if (short) {
        expect(fixed.result.cost_basis?.closing_lots, fixed.text).toMatchObject([{ carrying_cents: (amount + adjustment) * 100 }]);
        expect(balance(h, 1550)).toBe((amount + adjustment) * 100);
      }
      const sold = short ? await h.call(all) : fixed;
      if (short) await states();
      expect(sold.created, sold.text).toHaveLength(1);
      expect(sold.result.cost_basis?.closing_lots).toEqual([]);
      expect(balance(h, 1550)).toBe(0);
      expect(balance(h, 1120) + cost * 90).toBe(price * 80);
      expect(balance(h, 8330)).toBe((amount + adjustment) * 100 - price * 80);
      const replay = await h.call(all);
      await states();
      expect(replay.created, replay.text).toEqual([]);
      expect(h.live()).toHaveLength(3);
      return sold.created;
    };
    expect(await run(true)).toEqual(await run(false));
  }
}, 600_000);

it(`V3: accrual plus collection credits interest once in ${trials} histories`, async () => {
  const states = observe();
  for (const seed of seeds) {
    const { cost, source, pick } = generate(seed);
    const paid = "2026-03-" + String(pick(1, 27)).padStart(2, "0");
    const key = "IN-" + paid.replaceAll("-", "") + "T090000-INTEREST-EUR";
    const h = history(seed, 0, 0, [{ ...hand(8960, basis.as_of, posting(1390, cost), posting(8400, -cost)), title: "Lightyear interest" }]);
    const rows = [twinIncome(at(paid), "Interest", "EUR", cost)];
    const args = reading(rows, mar, source);
    const held = await h.call(args, "distributions");
    expect(held.created, held.text).toEqual([]);
    expect((await states()).get(8960)).toBe("unresolved");
    expect(balance(h, 8400)).toBe(-cost * 100);
    expect(balance(h, 1120)).toBe(0);
    h.ledger().set(8961, { ...hand(8961, paid, posting(1120, cost), posting(1390, -cost)), title: "Lightyear receipt" });
    const done = await h.call(args, "distributions", { 8960: [key], 8961: [key] });
    expect(done.result.duplicates_skipped, done.text).toBe(1);
    expect([...(await states()).values()]).toEqual(["assigned", "assigned"]);
    expect(balance(h, 8400)).toBe(-cost * 100);
    expect(balance(h, 1390)).toBe(0);
    expect(balance(h, 1120)).toBe(cost * 100);
    const replay = await h.call(reading(rows, jun, source === "csv" ? "mcp" : "csv"), "distributions");
    await states();
    expect(replay.result.duplicates_skipped, replay.text).toBe(1);
    expect(h.live()).toHaveLength(2);
    expect(balance(h, 8400)).toBe(-cost * 100);
  }
}, 600_000);

const part = { source: "mcp", from: "2026-03-01", through: mar } as const;

it("b minor 6: swapped FIFO lots of one day fail conservation and comparison", async () => {
  const rows = ["09", "10"].map((hour, i) => movement({ id: 1 + i * 2, kind: "eurbuy", at: "2026-03-10T" + hour + ":00:00Z", usd: 10000 + i * 2000 }));
  const load = () => book(rows, part, ["trades"], start("fifo", 0));
  const first = await load(), second = await load();
  expect(conserved(second, rows)).toEqual([]);
  expect(same(first, second)).toBe(true);
  second.lots.splice(-2, 2, ...second.lots.slice(-2).reverse());
  expect(same(first, second)).toBe(false);
  expect(conserved(second, rows)).toContain("2 lot detail");
});

it("b minor 6: moving the broker posting to another dimension fails conservation", async () => {
  const rows = [movement({ id: 1, kind: "income", at: at("2026-03-10"), usd: 5000, tax: 500 })];
  const b = await book(rows, part, ["distributions"], start("fifo", 0));
  expect(conserved(b, rows)).toEqual([]);
  journals(b)[0]!.postings!.find(p => p.accounts_id === 1120)!.accounts_dimensions_id = 34;
  expect(conserved(b, rows)).toContain("2 broker dimension");
});

it.each([1120, 8610])("b16: conservation catches a deleted payment or a tax dimension change on %i", async id => {
  const rows = [movement({ id: 1, kind: "income", at: at("2026-03-10"), usd: 5000, tax: 500 })];
  const load = () => book(rows, part, ["distributions"], start("fifo", 0));
  const a = await load(), b = await load();
  expect(conserved(b, rows)).toEqual([]);
  expect(same(a, b)).toBe(true);
  const line = journals(b)[0]!.postings!.find(p => p.accounts_id === id)!;
  if (id === 1120) line.is_deleted = true;
  else line.accounts_dimensions_id = 34;
  expect(conserved(b, rows)).toContain(id === 1120 ? "2 broker account" : "2 tax dimension");
  expect(same(a, b)).toBe(false);
});
