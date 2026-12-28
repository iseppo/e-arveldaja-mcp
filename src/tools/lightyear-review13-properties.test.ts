import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, journals, held, start, TODAY } from "../__fixtures__/lightyear-books.js";
import { later, movement } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinOrder, twinConversion, twinDeposit, twinIncome } from "../__fixtures__/lightyear-twin.js";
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

const part = { source: "mcp", from: "2026-03-01", through: mar } as const;
it("b minor 3: swapping tax and gross dividends between two journals fails conservation", async () => {
  const rows = [500, 1000].map((tax, i) => movement({ id: i + 1, kind: "income", at: at(i ? "2026-03-12" : "2026-03-10"), usd: 5000, tax }));
  const books = await book(rows, part, ["distributions"], start("fifo", 0));
  expect(conserved(books, rows)).toEqual([]);
  const [a, b] = journals(books);
  for (const id of [8320, 8610]) {
    const left = a!.postings!.find(line => line.accounts_id === id)!, right = b!.postings!.find(line => line.accounts_id === id)!;
    expect(left.amount).not.toEqual(right.amount);
    [left.amount, right.amount] = [right.amount, left.amount];
  }
  expect(conserved(books, rows)).toContain("2 income or tax by movement");
});

it("b minor 4: a late sale and purchase leave an independently calculated residual when USD runs out", async () => {
  const rows = [movement({ id: 1, kind: "sell", at: at("2026-03-04"), usd: 10000 }),
    movement({ id: 2, kind: "buy", at: at("2026-03-05"), usd: 20000 }),
    movement({ id: 3, kind: "buy", at: at("2026-03-10"), usd: 10000 })];
  const initial = start("fifo", 20000);
  const prior = await book([rows[2]!], part, ["trades"], initial);
  const books = await book(rows, part, ["trades"], { ...prior, lots: initial.lots });
  expect(held(books)).toEqual({ usd: 0, eur: -333 });
  const check = () => conserved(books, rows, { usd: 20000, eur: 18000 }, undefined, { seen: r => r.id === 3 });
  expect(check()).toEqual([]);
  held(books).eur++;
  expect(check()).toContain("2 EUR value of the USD");
});

it(`T1: brokerless entries are identified before booking in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), kind = Math.ceil(seed / 2) % 4;
    const conversion = kind === 0, dividend = kind === 1, sale = kind === 2;
    const entry = conversion ? hand(8960, mar, posting(8335, .32), posting(8500, -.32))
      : dividend ? hand(8960, mar, posting(1550, cost), posting(8320, -cost))
      : sale ? hand(8960, apr, posting(1550, cost * .8 + 8), posting(1550, -cost * .8), posting(8330, -8))
      : hand(8960, mar, posting(8610, cost), posting(8320, -cost));
    const h = history(seed, conversion ? 10000 : sale ? cost * 100 : 0, conversion ? 9000 : sale ? cost * 80 : 0, sale ? [] : [entry]);
    const rows = conversion ? [twinConversion(at(date), "USD", 100, 90, .35)] : sale ? [buy(date, cost)] :
      [twinIncome(at(date), "Dividend", "EUR", cost, dividend ? 0 : cost)];
    if (sale) {
      await h.call({ ...reading(rows, mar, source), cost_basis: basis });
      await h.check(1, 0, 0, 0, [cost * 80]);
      h.ledger().set(8960, entry);
      rows.push(order("2026-04-14", "AMD", cost + 10, "Sell"), twinOrder(at("2026-04-15"), "Buy", "MSFT", 1, cost + 10));
    }
    if (dividend) rows.push(order("2026-03-29", "SAP", cost));
    const args = reading(rows, jun, source);
    const tool = sale || conversion ? "trades" : "distributions";
    const run = await h.call(args, tool);
    expect(run.created, run.text).toHaveLength(0);
    const q = run.dry.needs_decision?.find(q => q.journal_id === 8960);
    const second = date.replaceAll("-", "") + "T090000";
    const owners = { 8960: sale ? ["OR-20260414T090000-SELL-USD-AMD-1", "OR-20260415T090000-BUY-USD-MSFT-1"] :
      conversion ? ["CN-" + second + "-CONVERSION-USD-EUR"] : ["IN-" + second + "-DIVIDEND-EUR-SAP", ...(dividend ? ["OR-20260329T090000-BUY-EUR-SAP-1"] : [])] };
    for (const key of owners[8960]) expect(q?.rows, run.text).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
    const saved = await h.call(args, tool, owners);
    expect(saved.created, saved.text).toHaveLength(0);
    expect(saved.result.duplicates_skipped, saved.text).toBe(sale ? 3 : 1);
    if (sale) {
      expect(saved.text).toMatch(/confirm.*lots/i);
      const lots = [{ isin: "US5949181045", acquired_on: "2026-04-15", reference: "MSFT", quantity: "1", carrying_cents: cost * 80 + 800 }];
      await h.call({ ...args, cost_basis: { ...basis, as_of: apr, lots } });
    }
    if (dividend) {
      expect(h.live()).toMatchObject([{ postings: [posting(1550, cost), posting(8320, -cost)] }]);
      const trades = await h.call({ ...args, cost_basis: basis });
      expect(trades.created, trades.text).toHaveLength(0);
      expect(trades.result.duplicates_skipped, trades.text).toBe(1);
    }
    await h.check(sale ? 2 : 1, conversion ? 9000 : 0, 0, 0, sale ? [cost * 80 + 800] : dividend ? [cost * 100] : []);
  }
}, 600_000);

it(`T2: investment-only edits before the start invalidate lots in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), date = day(3), row = buy(date, cost);
    const deposit = twinDeposit(at("2026-03-02"), cost, "USD");
    const transfer = { ...hand(8959, "2026-03-02", posting(1120, cost * .9), posting(1020, -cost * .9)), operation_type: "TRANSACTION" };
    const h = history(seed, 0, 0, [transfer, hand(8960, date, posting(1550, cost * .9), posting(1120, -cost * .9))]);
    const args = reading([deposit, row], mar, source), lot = (cents: number) => ({ ...basis, as_of: mar,
      lots: [{ isin: "US0079031078", acquired_on: date, quantity: "1", reference: "AMD", carrying_cents: cents }] });
    const opened = await h.call({ ...args, ...value(mar, 0), mode: "opening", carrying_eur: 0 }, "revaluation");
    expect(opened.dry, opened.text).toMatchObject({ carrying_value_difference: 0 });
    expect(opened.result.status).toBe("opening_stored");
    expect(h.live()).toMatchObject([transfer, { postings: [posting(1550, cost * .9), posting(1120, -cost * .9)] }]);
    await h.call({ ...args, cost_basis: lot(cost * 90) });
    await h.check(2, 0, 0, 0, [cost * 90]);
    h.ledger().set(8960, hand(8960, date, posting(1550, cost * .8), posting(8500, cost * .1), posting(1120, -cost * .9)));
    const full = reading([deposit, row, order(day(5), "AMD", cost + 10, "Sell")], jun, source);
    const held = await h.call(full);
    expect(held.created, held.text).toHaveLength(0);
    expect(held.text).toMatch(/confirm.*lots|reconcile.*positions/i);
    const sold = await h.call({ ...full, cost_basis: lot(cost * 80) });
    expect(sold.created, sold.text).toMatchObject([{ postings: expect.arrayContaining([posting(1120, cost * .8 + 8), posting(1550, -cost * .8), posting(8330, -8)]) }]);
    await h.check(3, 0, (cost + 10) * 100, (cost + 10) * 80, []);
  }
}, 600_000);

it(`T3: a second broker dimension cannot increase the cost of a purchase in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source, pick } = generate(seed), date = day(3), other = pick(10, 300);
    const h = history(seed, 0, 0, [hand(8960, mar, posting(1550, cost), posting(1550, other), posting(1120, -cost, 33), posting(1120, -other, 34))], 33);
    const row = order(date, "SAP", cost);
    const run = await h.call({ ...reading([row], mar, source), cost_basis: basis }, "trades",
      { 8960: [purchaseKey(date).replace("USD-AMD", "EUR-SAP")] });
    expect(run.created, run.text).toHaveLength(0);
    expect(run.text).toMatch(/confirm.*lots|reconcile.*positions/i);
    const args = reading([row, order(day(5), "SAP", cost + 10, "Sell")], jun, source);
    const held = await h.call(args);
    expect(held.created, held.text).toHaveLength(0);
    expect(held.text).toMatch(/confirm.*lots|reconcile.*positions/i);
    const sold = await h.call({ ...args, cost_basis: { ...basis, as_of: mar, lots: [
      { isin: "DE0007164600", acquired_on: date, quantity: "1", carrying_cents: cost * 100, reference: "SAP" }] } });
    expect(sold.created, sold.text).toHaveLength(1);
    expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, cost + 10, 33), posting(1550, -cost), posting(8330, -10)]));
    expect(sold.result.cost_basis?.closing_lots).toEqual([]);
    await h.check(2, 1000, 0, 0, [], undefined, other * 100);
  }
}, 600_000);

it(`T4: changing the shared fee cannot silently remove one purchase's expense in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), d1 = "2026-03-05", d2 = "2026-03-06";
    const rows = [twinOrder(at(d1), "Buy", "AMD", 1, cost, 1), twinOrder(at(d2), "Buy", "MSFT", 1, cost, 1)];
    const shared = hand(8962, mar, posting(8335, 1.6), posting(1120, -1.6));
    const h = history(seed, (3 * cost + 2) * 100, (3 * cost + 2) * 80,
      [hand(8960, d1, posting(1550, cost * .8), posting(1120, -cost * .8)),
        hand(8961, d2, posting(1550, cost * .8), posting(1120, -cost * .8)), shared]);
    const one = purchaseKey(d1), two = purchaseKey(d2).replace("AMD", "MSFT");
    const initial = await h.call({ ...reading(rows, mar, source), cost_basis: basis }, "trades", { 8960: [one], 8961: [two], 8962: [one, two] });
    const lots = ["US0079031078", "US5949181045"].map((isin, i) => ({ isin, acquired_on: i ? d2 : d1, reference: isin, quantity: "1", carrying_cents: cost * 80 }));
    expect(initial.text).toMatch(/confirm.*lots/i);
    expect(h.live().flatMap(j => j.postings!).filter(p => p.accounts_id === 1550).map(p => Math.round(p.amount! * 100))).toEqual([cost * 80, cost * 80]);
    h.ledger().set(8962, hand(8962, mar, posting(8335, .8), posting(1120, -.8)));
    const full = reading([...rows, buy(day(5), cost)], jun, source);
    const held = await h.call(full, "trades", { 8962: [one] });
    expect(held.created, held.text).toHaveLength(0);
    expect(held.text).toMatch(/restore|missing|confirm.*start/i);
    const again = await h.call(full);
    expect(again.created, again.text).toHaveLength(0);
    expect(again.dry.needs_decision, again.text).toContainEqual(expect.objectContaining({ journal_id: 8961 }));
    h.ledger().set(8962, shared);
    const restored = await h.call(full, "trades", { 8961: [two], 8962: [one, two] });
    expect(restored.created, restored.text).toHaveLength(1);
    expect(restored.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, -cost * .8), posting(1550, cost * .8)]));
    await h.call({ ...full, cost_basis: { ...basis, as_of: mar, lots } });
    await h.check(4, 0, 0, 0, [cost * 80, cost * 80, cost * 80]);
  }
}, 600_000);

it(`T5: a shared capitalised fee preserves individual principals over short and long windows in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source } = generate(seed), d1 = "2026-03-05", d2 = "2026-03-06";
    const rows = [d1, d2].map(date => twinOrder(at(date), "Buy", "AMD", 1, cost, 1));
    const one = purchaseKey(d1), two = purchaseKey(d2), sale = order(day(5), "AMD", cost + 10, "Sell");
    const run = async (short: boolean) => {
      const h = history(seed, (2 * cost + 2) * 100, (2 * cost + 2) * 80,
        [hand(8960, d1, posting(1550, cost * .9), posting(1120, -cost * .9)),
          hand(8961, d2, posting(1550, cost * .7), posting(1120, -cost * .7)),
          hand(8962, mar, posting(1550, 1.6), posting(1120, -1.6))]);
      const args = { ...reading([...rows, sale], jun, source), reporting_method: "efs_micro_abridged_cost" };
      // The MCP reading covers today even when only March is requested for booking.
      const march = reading([...rows, sale], mar, source);
      const first = await h.call({ ...args, ...(short ? march : {}), cost_basis: basis },
        "trades", { 8960: [one], 8961: [two], 8962: [one, two] });
      const held = short ? await h.call(args) : first;
      expect(held.created, held.text).toEqual([]);
      expect(held.text).toMatch(/confirm.*lots/i);
      const lots = [d1, d2].map((date, i) => ({ acquired_on: date, quantity: "1", reference: date, isin: "US0079031078", carrying_cents: cost * (i ? 70 : 90) + 80 }));
      const confirmed = { ...basis, as_of: mar, lots };
      if (short) {
        await h.call({ ...args, ...march, cost_basis: confirmed });
        await h.check(3, 0, 0, 0, [cost * 90 + 80, cost * 70 + 80]);
      }
      const sold = await h.call(short ? args : { ...args, cost_basis: confirmed });
      expect(sold.created, sold.text).toHaveLength(1);
      expect(sold.created[0]!.postings).toContainEqual(posting(1550, -(cost * 90 + 80) / 100));
      await h.check(4, 0, (cost + 10) * 100, (cost + 10) * 80, [cost * 70 + 80]);
      return sold.created;
    };
    expect(await run(true), "seed " + seed).toEqual(await run(false));
  }
}, 600_000);

it(`T6: a replacement timestamp never creates another order or dividend in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, day, source, pick } = generate(seed), time = at(day(3)), income = seed % 4 < 2;
    const row = (when: string) => income ? twinIncome(when, "Dividend", "EUR", cost, 1) : twinOrder(when, "Buy", "SAP", 1, cost);
    const h = history(seed, 0, 0), tool = income ? "distributions" : "trades";
    const args = reading([row(time)], mar, source);
    await h.call({ ...args, ...(income ? {} : { cost_basis: basis }) }, tool);
    const check = () => h.check(1, income ? (cost - 1) * 100 : -cost * 100, 0, 0, income ? [] : [cost * 100]);
    await check();
    const moved = later(time, seed % 3 ? pick(1, 86400) : 86400);
    const corrected = reading([row(moved)], jun, seed % 8 < 4 ? "mcp" : "csv");
    const held = await h.call(corrected, tool);
    expect(held.created, held.text).toHaveLength(0);
    expect(held.text).toMatch(/correct|changed|different|earlier|broker reference|replaced/i);
    expect(held.dry.needs_decision, held.text).toContainEqual(expect.objectContaining({ journal_id: 9001 }));
    expect(h.live()).toHaveLength(1);
    const stamp = moved.replace(/[-:Z]/g, "");
    const key = income ? "IN-" + stamp + "-DIVIDEND-EUR-SAP" : "OR-" + stamp + "-BUY-EUR-SAP-1";
    const fixed = await h.call(corrected, tool, { 9001: [key] });
    expect(fixed.result.duplicates_skipped, fixed.text).toBe(1);
    await check();
  }
}, 600_000);

it(`T7: a separate withdrawal ends the USD balance between monthly purchases in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick } = generate(seed), next = pick(1, 25) * 5, rest = pick(1, 30) * 10;
    const h = history(seed, (cost + rest) * 100, (cost + rest) * 90,
      [hand(8960, "2026-04-10", posting(1020, rest * .9, 71), posting(1120, -rest * .9))]);
    const rows = [buy("2026-04-02", cost), twinDeposit(at("2026-04-10"), -rest, "USD"),
      twinConversion(at("2026-04-20"), "EUR", next * 1.6 + .06, next * 2, .06), buy("2026-04-23", next), buy("2026-05-14", next)];
    await h.call({ ...monthly("2026-04", rows), cost_basis: basis }, "trades", { 8960: ["WL-20260410T090000-WITHDRAWAL-USD"] });
    const cash = -160 * next - 6, lots = [cost * 80, next * 80];
    await h.check(2, cash, next * 100, next * 80, lots);
    await h.call({ ...reading(rows, mar), ...value(mar, cost + rest) }, "revaluation");
    const held = await h.call(monthly("2026-05", rows));
    expect(held.created, held.text).toEqual([]);
    expect(held.text).toMatch(/8960.*difference/);
    // The first purchase stays posted. The withdrawal takes the entire revised balance.
    const relief = (rest * 80 - cost * 10) / 100;
    h.ledger().set(8960, hand(8960, "2026-04-10", posting(1020, rest * .9, 71), ...(relief ? [posting(1120, -relief)] : []), posting(8500, -(cost + rest) / 10)));
    await h.call(monthly("2026-04", rows), "trades", { 8960: ["WL-20260410T090000-WITHDRAWAL-USD"] });
    await h.check(3, cash, next * 100, next * 80, lots);
    const spent = await h.call(monthly("2026-05", rows));
    expect(spent.created, spent.text).toMatchObject([{ postings: expect.arrayContaining([posting(1120, -next * .8)]) }]);
    await h.check(4, cash, 0, 0, [...lots, next * 80]);
    await h.call({ ...reading(rows, may), ...value(may, 0) }, "revaluation");
    await h.check(4, cash, 0, 0, [...lots, next * 80]);
  }
}, 600_000);
