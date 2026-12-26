import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, journals, rateOf, start, TODAY } from "../__fixtures__/lightyear-books.js";
import { valued } from "../__fixtures__/lightyear-ledger-model.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinDeposit, twinOrder, twinConversion, twinIncome } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, buy, generate, hand, history, jun, mar, may, monthly, order, posting, purchaseKey, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";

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

it("b minor 2: swapping sale fees and gains preserves all totals but fails conservation", async () => {
  const rows = [100, 50].map((fee, i) => movement({ id: i + 1, kind: "sell", at: at(i ? "2026-03-12" : "2026-03-10"), usd: 5000, fee }));
  const books = await book(rows, { source: "mcp", from: "2026-03-01", through: mar }, ["trades"], start("fifo", 0));
  expect(conserved(books, rows)).toEqual([]);
  const [a, b] = journals(books);
  for (const id of [8335, 8330]) {
    const left = a!.postings!.find(line => line.accounts_id === id)!, right = b!.postings!.find(line => line.accounts_id === id)!;
    [left.amount, right.amount] = [right.amount, left.amount];
  }
  expect(conserved(books, rows)).toContain("2 fees or realised gains by movement");
});

it("b minor 3: a residual at zero USD survives later spending in the independent model", () => {
  const moves = [movement({ id: 1, kind: "buy", at: at("2026-03-10"), usd: 10000 }),
    movement({ id: 2, kind: "income", at: at("2026-03-13"), usd: 10000 }),
    movement({ id: 3, kind: "buy", at: at("2026-04-15"), usd: 10000 })];
  const model = valued([{ ...moves[0]!, entered: -8000 }, ...moves.slice(1)], { usd: 10000, eur: 9000 }, rateOf);
  expect(model.steps.get(3)).toEqual({ broker: -8000, fx: 0 });
  expect(model.eur).toBe(1000);
});


it(`S1: moving a hand journal off the broker cannot duplicate its investment in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { day, cost, source } = generate(seed), date = day(3), row = buy(date, cost);
    const h = history(seed, cost * 100, cost * 90, [hand(8960, date, posting(1550, cost * .9), posting(1120, -cost * .9))]);
    await h.call({ ...reading([row], mar, source), cost_basis: basis }, "trades", { 8960: [purchaseKey(date)] });
    await h.check(1, 0, 0, 0, [cost * 90]);
    h.ledger().get(8960)!.postings![1]!.accounts_id = 1020;
    const run = await h.call(reading([row], may, source));
    expect(run.created, run.text).toHaveLength(0);
    expect(run.dry.needs_decision, run.text).toContainEqual(expect.objectContaining({ journal_id: 8960 }));
  }
}, 600_000);

it(`S2: reconfirming a changed purchase does not confirm the lots in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), price = cost * .9, row = buy(date, cost);
    const h = history(seed, cost * 100, cost * 90, [hand(8960, date, posting(1550, price), posting(1120, -price))]);
    const lot = { isin: "US0079031078", acquired_on: date, quantity: "1", reference: "AMD", carrying_cents: cost * 90 };
    const owners = { 8960: [purchaseKey(date)] };
    await h.call({ ...reading([row], mar, source), cost_basis: { ...basis, as_of: mar, lots: [lot] } }, "trades", owners);
    await h.check(1, 0, 0, 0, [cost * 90]);
    h.ledger().set(8960, hand(8960, date, posting(1550, cost * .8), posting(8500, cost * .1), posting(1120, -price)));
    const args = reading([row, order(day(5), "AMD", cost + 10, "Sell")], may, source);
    await h.call(args, "distributions", owners);
    const run = await h.call(args);
    expect(run.created, run.text).toHaveLength(0);
    expect(run.text).toMatch(/confirm.*lots|reconcile.*positions/i);
    await h.call({ ...args, cost_basis: { ...basis, as_of: mar, lots: [{ ...lot, carrying_cents: cost * 80 }] } });
    await h.check(2, 0, (cost + 10) * 100, (cost + 10) * 80, []);
  }
}, 600_000);

it(`S3: a deletion followed by short and long windows gives identical books across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), first = buy(date, cost), rows = [first, buy(day(5), cost)];
    const run = async (split: boolean) => {
      const h = history(seed, cost * 200, cost * 180, [hand(8960, date, posting(1550, cost), posting(1120, -cost),
        posting(8500, -cost / 10), posting(8500, cost / 10))]);
      // The hand journal includes both the purchase and the day's USD revaluation.
      // The MCP reading covers today even when only March is requested for booking.
      const march = reading(rows, mar, source);
      await h.call({ ...march, cost_basis: basis }, "trades", { 8960: [purchaseKey(date), "FX:" + date] });
      await h.check(1, 0, cost * 100, cost * 80, [cost * 100]);
      const checkpoint = { ...march, ...value(mar, cost) };
      expect((await h.call(checkpoint, "revaluation")).result.status).toBe("checkpoint_recorded");
      await h.check(1, 0, cost * 100, cost * 80, [cost * 100]);
      h.ledger().get(8960)!.is_deleted = true;
      expect((await h.call({ mode: "drop", as_of: date }, "revaluation")).result.status).toBe("dropped");
      const all = reading(rows, may, source);
      const replaced = await h.call(split ? march : all);
      expect(replaced.created, replaced.text).toHaveLength(1);
      const again = await h.call(march);
      expect(again.text).toMatch(/confirm.*lots/i);
      const confirmed = await h.call({ ...march, cost_basis: { ...basis, as_of: date, lots: [
        { isin: "US0079031078", acquired_on: date, quantity: "1", reference: "AMD", carrying_cents: cost * 80 }] } });
      expect(confirmed.result.cost_basis?.closing_lots, confirmed.text).toMatchObject([{ carrying_cents: cost * 80 }]);
      await h.check(1, 0, cost * 100, cost * 90, [cost * 80]);
      const held = split ? await h.call(all) : replaced;
      expect(held.created, held.text).toHaveLength(split ? 0 : 1);
      expect(held.text).toMatch(/valuation|revalue/i);
      await h.call(checkpoint, "revaluation");
      await h.check(2, 0, cost * 100, cost * 80, [cost * 80]);
      await h.call(all);
      await h.check(3, 0, 0, 0, [cost * 80, cost * 80]);
      return h.live().map(j => [j.document_number, j.postings]);
    };
    expect(await run(false), "seed " + seed).toEqual(await run(true));
  }
}, 600_000);

it.each([false, true])(`S4: monthly cash differences stay at zero USD in ${trials} histories (another purchase that month %s)`, async another => {
  for (const seed of seeds) {
    const { cost, pick } = generate(seed), next = pick(1, 25) * 5;
    const h = history(seed, cost * 100, cost * 90);
    const dollars = another ? 2 * next : next, lots = another ? [cost * 80, next * 80] : [cost * 80];
    const rows = [buy("2026-04-02", cost), twinConversion(at("2026-04-20"), "EUR", dollars * .8 + .03, dollars, .03),
      ...(another ? [buy("2026-04-23", next)] : []), buy("2026-05-14", next)];
    await h.call({ ...monthly("2026-04", rows), cost_basis: basis });
    const cash = -80 * dollars - 3;
    await h.check(1, cash, next * 100, next * 80, lots);
    await h.call({ ...reading(rows, mar), ...value(mar, cost) }, "revaluation");
    const residual = -10 * cost;
    await h.check(2, cash, next * 100, next * 80 + residual, lots);
    const spent = await h.call(monthly("2026-05", rows));
    expect(spent.created, spent.text).toMatchObject([{ postings: expect.arrayContaining([posting(1120, -next * .8)]) }]);
    await h.check(3, cash, 0, residual, [...lots, next * 80]);
    await h.call({ ...reading(rows, may), ...value(may, 0) }, "revaluation");
    await h.check(4, cash, 0, 0, [...lots, next * 80]);
  }
}, 600_000);

it(`S8: changes behind the start invalidate the carrying amount in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), price = cost * .9;
    const credit = hand(8001, date, posting(1120, price), posting(1020, -price));
    const h = history(seed, 0, 0, [credit]);
    const rows = [twinDeposit(at(date), price), twinConversion(at("2026-03-30"), "EUR", price, cost)];
    const open = { ...reading(rows, mar, source), ...value(mar, cost), mode: "opening", carrying_eur: price };
    expect((await h.call(open, "revaluation")).result.status).toBe("opening_stored");
    await h.check(1, 0, cost * 100, cost * 90, []);
    const entry = h.ledger().get(8001)!;
    switch (seed % 5) {
      case 0: entry.is_deleted = true; break;
      case 1: h.ledger().set(9001, hand(9001, mar, posting(8500, cost * .1), posting(1120, -cost * .1))); break;
      case 2: h.ledger().set(9001, { ...entry, id: 9001 }); break;
      case 3: entry.postings![0]!.accounts_id = 1020; break;
      case 4: for (const p of entry.postings!) p.amount = price - .01; break;
    }
    const run = await h.call({ ...reading(rows, may, source), ...value(may, cost) }, "revaluation");
    expect(run.created, run.text).toHaveLength(0);
    expect(run.text).toMatch(/confirm.*start|opening.*again/i);
  }
}, 600_000);

it(`S7: quantity and price corrections across both sources preserve one purchase in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), row = order(date, "SAP", cost);
    const h = history(seed, 0, 0);
    await h.call({ ...reading([row], mar, source), cost_basis: basis });
    await h.check(1, -cost * 100, 0, 0, [cost * 100]);
    const corrected = twinOrder(at(date), "Buy", "SAP", seed % 3 ? 1.01 : 1, seed % 3 ? 150 : cost + 1);
    const run = await h.call(reading([corrected], jun, seed % 4 < 2 ? "mcp" : "csv"));
    expect(run.created, run.text).toHaveLength(0);
    expect(run.text).toMatch(/correct|changed|different|earlier|broker reference/i);
  }
}, 600_000);

it(`S9: each dimension retains its own investment across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, day, source } = generate(seed), date = day(3), other = pick(10, 300);
    const h = history(seed, 0, 0, [hand(8960, date, posting(1550, cost, 33), posting(1550, other, 34), posting(1120, -cost), posting(1020, -other, 71))]);
    const row = order(date, "SAP", cost);
    const args = { investment_dimension_id: 33 };
    const saved = await h.call({ ...args, ...reading([row], mar, source), cost_basis: basis }, "trades",
      { 8960: [purchaseKey(date).replace("USD-AMD", "EUR-SAP")] });
    expect(saved.text).toMatch(/confirm.*lots/i);
    const lots = [{ isin: "DE0007164600", acquired_on: date, quantity: "1", carrying_cents: cost * 100, reference: "SAP" }];
    const confirmed = await h.call({ ...args, ...reading([row], mar, source), cost_basis: { ...basis, as_of: mar, lots } });
    expect(confirmed.result.cost_basis?.closing_lots, confirmed.text).toMatchObject([{ carrying_cents: cost * 100 }]);
    await h.check(1, -cost * 100, 0, 0, [cost * 100], 33);
    const sold = await h.call({ ...args, ...reading([row, order(day(5), "SAP", cost + 10, "Sell")], jun, source) });
    expect(sold.result.cost_basis?.closing_lots, sold.text).toEqual([]);
    await h.check(2, 1000, 0, 0, [], 33);
  }
}, 600_000);

it(`S10: direct USD deposits and hand valuations on arbitrary days across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick } = generate(seed), startDay = "2026-03-02";
    const date = new Date(Date.parse(startDay) + pick(1, 120) * 86400000).toISOString().slice(0, 10);
    const h = history(seed, 0, 0, [hand(8960, startDay, posting(1120, cost * .9), posting(1020, -cost * .9)),
      hand(8961, date, posting(8500, cost * .1), posting(1120, -cost * .1))]);
    const args = { ...reading([twinDeposit(at(startDay), cost, "USD")], "2026-07-31", "csv"), ...value("2026-07-31", cost) };
    const run = await h.call(args, "revaluation", { 8960: ["DT-20260302T090000-DEPOSIT-USD"], 8961: ["FX:" + date] });
    expect(run.result.status, run.text).toBe("checkpoint_recorded");
    await h.check(2, 0, cost * 100, cost * 80, []);
  }
}, 600_000);

// Exercise each journal after every close at which it exists, including after a later sale.
it(`owner changes at any ledger position require reconciliation or conserve all balances in ${trials} histories`, async () => {
  const positions = [1, 2, 3, 4].flatMap(count => Array.from({ length: count }, (_, target) => ({ count, target })));
  const changes = ["edit", "copy", "move", "rename", "delete"];
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed);
    const { count, target } = positions[Math.floor((seed - 1) / changes.length) % positions.length]!;
    const change = changes[(seed - 1) % changes.length], date = day(3);
    const h = history(seed, cost * 200, cost * 180);
    const rows = [buy(date, cost)];
    const check = () => h.check(count, 0, (cost + (count > 2 ? cost + 10 : 0) + (count > 3 ? 5 : 0)) * 100,
      count === 1 ? cost * 90 : (cost + (count > 2 ? cost + 10 : 0) + (count > 3 ? 5 : 0)) * 80, count > 2 ? [] : [cost * 80]);
    await h.call({ ...reading(rows, mar, source), cost_basis: basis });
    await h.check(1, 0, cost * 100, cost * 90, [cost * 80]);
    if (count > 1) {
      await h.call({ ...reading(rows, mar, source), ...value(mar, cost) }, "revaluation");
      await h.check(2, 0, cost * 100, cost * 80, [cost * 80]);
    }
    if (count > 2) {
      rows.push(order(day(4), "AMD", cost + 10, "Sell"));
      await h.call(reading(rows, apr, source));
      await h.check(3, 0, (cost * 2 + 10) * 100, (cost * 2 + 10) * 80, []);
    }
    if (count > 3) {
      rows.push(twinIncome(at(day(5)), "Interest", "USD", 5));
      await h.call(reading(rows, may, source), "distributions");
      await check();
    }
    const selected = h.live()[target]!, original = structuredClone(selected), id = selected.id!;
    switch (change) {
      case "edit":
        for (const p of selected.postings!) if ([1120, target === 0 || target === 2 ? 1550 : target === 1 ? 8500 : 8400].includes(p.accounts_id)) p.amount = p.amount! + 1;
        break;
      case "move": selected.postings!.find(p => p.accounts_id === 1120)!.accounts_id = 1020; break;
      case "copy": h.ledger().set(9900, { ...selected, id: 9900 }); break;
      case "rename": selected.document_number = "OWNER"; break;
      case "delete": selected.is_deleted = true; break;
    }
    const reread = async () => {
      const args = reading(rows, jun, source);
      return target === 1 ? h.call({ ...args, ...value(mar, cost) }, "revaluation")
        : h.call(args, target === 3 ? "distributions" : "trades");
    };
    const after = await reread();
    if (change === "delete" && after.created.length) {
      expect(after.created, after.text).toHaveLength(1);
      expect(after.created[0]!.postings, after.text).toEqual(original.postings);
    } else {
      expect(after.created, after.text).toHaveLength(0);
      expect(after.text).toMatch(/lightyear_own_entry|resolve|reconcile|confirm.*lots|withdraw|check.*entr/i);
      h.ledger().delete(9900);
      h.ledger().set(id, original);
      const restored = await reread();
      expect(restored.created, restored.text).toHaveLength(0);
    }
    await check();
  }
}, 600_000);
