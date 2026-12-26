import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, generate, hand, history, mar, monthly, order, posting, purchaseKey, reading, trials } from "../__fixtures__/lightyear-property-history.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinIncome } from "../__fixtures__/lightyear-twin.js";
import { factsOf } from "../lightyear/account-facts.js";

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

const day = "2026-03-10", key = purchaseKey(day), sale = "2026-04-15";
const lot = (acquired_on: string, cost: number) => ({ isin: "US0079031078", acquired_on, quantity: "1", carrying_cents: Math.round(cost * 100), reference: acquired_on });
const lots = (method: string, as_of: string, ...positions: ReturnType<typeof lot>[]) => ({ ...basis, method, as_of, reconciliation_id: as_of, lots: positions });
type Result = Awaited<ReturnType<ReturnType<typeof history>["call"]>>;
function sold(result: Result, proceeds: number, cost: number) {
  expect(result.created, result.text).toHaveLength(1);
  expect(result.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, proceeds), posting(1550, -cost), posting(8330, cost - proceeds)]));
}

it.each(["fifo", "weighted_average"])("a1: shared correction to a monthly journal needs reconciled %s lots", async method => {
  const second = "2026-03-11", h = history(1, 22000, 19800), rows = [order(day, "AMD", 100), order(second, "AMD", 120)];
  const saved = await h.call({ ...monthly("2026-03", rows), cost_basis: { ...basis, method } });
  expect(saved.created, saved.text).toHaveLength(1);
  expect(saved.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 180), posting(8500, 18), posting(1120, -198)]));
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(1550, 8), posting(8500, -18)), title: "Lightyear AMD 10.03 +10 and 11.03 +8" });
  rows.push(order(sale, "AMD", 140, "Sell"));
  const args = monthly("2026-04", rows);
  const held = await h.call(args, "trades", { 8961: [key, purchaseKey(second)] });
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const cost_basis = { ...lots(method, mar, lot(day, 90), lot(second, 108)), reconciliation_id: args.monthly_mixed.reconciliation_id };
  const fixed = await h.call({ ...args, cost_basis });
  const cost = method === "fifo" ? 90 : 99;
  sold(fixed, 112, cost);
  await h.check(3, 0, 14000, 11200, [(198 - cost) * 100]);
});

it.each(["fifo", "weighted_average"])("b1: %s March lots cannot settle an April correction", async method => {
  const h = history(1, 10000, 9000, [hand(8960, day, posting(1550, 90), posting(1120, -90))]);
  const rows = [order(day, "AMD", 100)], first = reading(rows, mar, "csv"), march = lots(method, mar, lot(day, 90));
  await h.call({ ...first, cost_basis: { ...basis, method } }, "trades", { 8960: [key] });
  await h.call({ ...first, cost_basis: march });
  expect(factsOf("lots")[0]?.as_of).toBe(mar);
  const date = "2026-04-04";
  h.ledger().set(8961, { ...hand(8961, date, posting(8500, 10), posting(1550, -10)), title: "Lightyear AMD 10.03" });
  rows.push(order(sale, "AMD", 120, "Sell"));
  const args = reading(rows), held = await h.call(args);
  expect(held.created, held.text).toEqual([]);
  const early = await h.call({ ...args, cost_basis: march }, "trades", { 8961: [key] });
  expect(early.created, early.text).toEqual([]);
  expect(early.text).toContain(date);
  expect(early.text).toMatch(/confirm.*lots/i);
  const fixed = await h.call({ ...args, cost_basis: lots(method, date, lot(day, 80)) });
  sold(fixed, 96, 80);
  await h.check(3, 0, 12000, 9600, []);
});

it.each([false, true])("W2: the sale gives one reconciliation date for both corrections (assigned %s)", async assigned => {
  const h = history(1, 10000, 9000, [hand(8960, day, posting(1550, 90), posting(1120, -90))]);
  const rows = [order(day, "AMD", 100)];
  await h.call({ ...reading(rows, mar), cost_basis: basis }, "trades", { 8960: [key] });
  for (const [id, date] of [[8961, "2026-03-16"], [8962, mar]] as const)
    h.ledger().set(id, { ...hand(id, date, posting(8500, 5), posting(1550, -5)), title: "Lightyear AMD" });
  const args = reading([...rows, order(sale, "AMD", 120, "Sell")]);
  const held = await h.call(args, "trades", assigned ? { 8961: [key], 8962: [key] } : undefined);
  expect(held.created, held.text).toEqual([]);
  expect(held.text, held.text).toMatch(/8961.*8962.*as_of 2026-03-31.*1550.*80\.00 EUR/);
  sold(await h.call({ ...args, cost_basis: lots("fifo", mar, lot(day, 80)) }), 96, 80);
});

it("c1 b rare3: a future purchase cannot change the cost of an intervening sale", async () => {
  const second = "2026-03-26", method = "weighted_average";
  const h = history(1, 10000, 9000, [{ ...hand(8100, mar, posting(1550, 90), posting(1550, 80), posting(1120, -170)), title: "Lightyear AMD buys D90 Mar10 D80 Mar26" }]);
  const rows = [order(day, "AMD", 100), order("2026-03-20", "AMD", 125, "Sell"), order(second, "AMD", 100)];
  const args = reading(rows, mar, "csv");
  const held = await h.call({ ...args, cost_basis: { ...basis, method } }, "trades", { 8100: [key, purchaseKey(second)] });
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const first = await h.call({ ...args, cost_basis: lots(method, day, lot(day, 90)) });
  sold(first, 100, 90);
  rows.push(order(sale, "AMD", 120, "Sell"));
  const later = await h.call(reading(rows));
  expect(later.created, later.text).toEqual([]);
  expect(later.text).toMatch(/confirm.*lots/i);
  sold(await h.call({ ...reading(rows), cost_basis: lots(method, mar, lot(second, 80)) }), 96, 80);
  await h.check(3, 0, 14500, 11600, []);
});

it("a minor 4: a nearby interest receipt does not prevent settling a correction with lots alone", async () => {
  const h = history(1, 10000, 9000, [hand(8960, day, posting(1550, 90), posting(1120, -90))]);
  const rows = [order(day, "AMD", 100), twinIncome(at("2026-03-20"), "Interest", "EUR", 5)];
  await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis }, "trades", { 8960: [key] });
  h.ledger().set(8961, { ...hand(8961, mar, posting(8500, 10), posting(1550, -10)), title: "Lightyear AMD 10.03" });
  rows.push(order("2026-04-02", "AMD", 120, "Sell"));
  const held = await h.call(reading(rows));
  expect(held.created, held.text).toEqual([]);
  expect(held.text, held.text).toMatch(/8961.*as_of 2026-03-31.*1550.*80\.00 EUR/);
  const result = await h.call({ ...reading(rows), cost_basis: lots("fifo", mar, lot(day, 80)) });
  sold(result, 96, 80);
  expect(result.dry.needs_decision ?? []).toEqual([]);
  await h.check(3, 0, 12000, 9600, []);
});

it(`W1: each combined, split or shared entry needs one reconciliation over ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed), price = cost * 2, method = seed % 2 ? "fifo" : "weighted_average";
    const second = "2026-03-23", keys = [key, purchaseKey(second)];
    const base = cost * 8 / 10, extra = pick(1, 5), kind = seed % 3;
    const [first, last] = kind === 0 ? [base + extra, base + 3 * extra] : kind === 1 ? [base + extra, base - extra] : [base, base];
    const principal = (id: number, date: string, value: number) => hand(id, date, posting(1550, value), posting(1120, -value));
    const entries = kind === 1 ? [principal(8960, mar, first + last)] : [
      principal(8960, day, kind === 0 ? base : base - extra), principal(8961, second, base),
      kind === 0 ? { ...hand(8962, mar, posting(1550, 4 * extra), posting(8500, -4 * extra)), title: "Lightyear AMD" }
        : principal(8962, day, extra),
    ];
    const assignments: Record<number, string[]> = kind === 1 ? { 8960: keys } :
      { 8960: [key], 8961: [purchaseKey(second)], 8962: kind === 0 ? keys : [key] };
    const run = async (short: boolean) => {
      const h = history(seed, cost * 200, base * 200, entries);
      const rows = [order(day, "AMD", cost), order(second, "AMD", cost)];
      const all = reading([...rows, order(sale, "AMD", price, "Sell")], apr, source);
      const initial = await h.call({ ...(short ? reading(rows, mar, source) : all), cost_basis: { ...basis, method } }, "trades", assignments);
      expect(initial.created, initial.text).toEqual([]);
      const held = short ? await h.call(all) : initial;
      expect(held.created, held.text).toEqual([]);
      expect(held.text).toMatch(/confirm.*lots/i);
      expect(held.text).toContain("8960");
      const confirmed = await h.call({ ...all, cost_basis: lots(method, mar, lot(day, first), lot(second, last)) });
      const debit = method === "fifo" ? first : (first + last) / 2;
      sold(confirmed, price * 8 / 10, debit);
      await h.check(entries.length + 1, 0, price * 100, price * 80, [(first + last - debit) * 100]);
      return confirmed.created;
    };
    expect(await run(true)).toEqual(await run(false));
  }
}, 600_000);

it(`W2: a later adjustment cannot be settled with earlier lots over ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed), method = seed % 4 < 2 ? "weighted_average" : "fifo";
    const base = cost * 8 / 10, delta = pick(1, 6), corrected = base + delta, price = cost * 2;
    const entry = hand(8960, day, posting(1550, base), posting(1120, -base));
    const h = history(seed, cost * 100, base * 100, [entry]), date = "2026-04-0" + pick(1, 8);
    const rows = [order(day, "AMD", cost)];
    const first = reading(rows, mar, source), march = lots(method, mar, lot(day, base));
    await h.call({ ...first, cost_basis: { ...basis, method } }, "trades", { 8960: [key] });
    await h.call({ ...first, cost_basis: march });
    expect(factsOf("lots")[0]?.as_of).toBe(mar);
    await h.check(1, 0, 0, 0, [base * 100]);
    h.ledger().set(8961, { ...hand(8961, date, posting(1550, delta), posting(8500, -delta)), title: "Lightyear AMD" });
    const all = reading([...rows, order(sale, "AMD", price, "Sell")], apr, source);
    const early = await h.call({ ...all, cost_basis: march }, "trades", { 8961: [key] });
    expect(early.created, early.text).toEqual([]);
    expect(early.text).toMatch(/confirm.*lots/i);
    for (const detail of ["8961", "US0079031078", date, "1550", corrected.toFixed(2)]) expect(early.text).toContain(detail);
    const fixed = await h.call({ ...all, cost_basis: lots(method, date, lot(day, corrected)) });
    sold(fixed, price * 8 / 10, corrected);
    await h.check(3, 0, price * 100, price * 80, []);
    h.ledger().set(8961, { ...h.ledger().get(8961)!, is_deleted: true });
    const stale = await h.call(all);
    expect(stale.created, stale.text).toEqual([]);
    expect(stale.text).toMatch(/confirm.*lots|restore/i);
    expect(h.live()).toHaveLength(2);
  }
}, 600_000);
