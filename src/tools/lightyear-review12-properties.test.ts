import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, input, journals, rateOf, settled, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { valued } from "../__fixtures__/lightyear-ledger-model.js";
import { movement, random } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinDeposit, twinOrder, twinConversion, twinIncome, type Twin } from "../__fixtures__/lightyear-twin.js";
import { BANK_JOURNAL, poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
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


const mar = "2026-03-31", apr = "2026-04-30", may = "2026-05-31", jun = "2026-06-30";
const basis = { method: "fifo", as_of: "2026-02-28", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB", lots: [] };
const at = (day: string) => day + "T09:00:00Z";
const reading = (rows: Twin[], through = apr, source: "mcp" | "csv" = "mcp") => input({ from: source === "csv" ? "2026-02-15" : "2026-03-01", through, source }, [], rows);
const order = (day: string, symbol: "SAP" | "AMD", price: number, side: "Buy" | "Sell" = "Buy") => twinOrder(at(day), side, symbol, 1, price);
const buy = (day: string, dollars: number) => order(day, "AMD", dollars);
const value = (as_of: string, dollars: number) => ({ mode: "revalue", as_of, expected_usd_holding: dollars });
const monthly = (month: string, rows: Twin[]) => ({ ...input({ source: "mcp", from: "2026-03-01", through: may, month }, [], rows),
  monthly_mixed: { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: basis.reconciliation_id, month } });
const posting = (accounts_id: number, amount: number, dimension?: number) => ({
  accounts_id, amount: Math.abs(amount), type: amount < 0 ? "C" : "D", ...(dimension ? { accounts_dimensions_id: dimension } : {}),
});
const hand = (id: number, effective_date: string, ...postings: ReturnType<typeof posting>[]) => ({
  id, effective_date, postings, document_number: "K-" + id, registered: true, is_deleted: false, operation_type: "ENTRY",
} as unknown as Journal);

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

// Integer cents and independently specified journal counts. Only observed balances come from replay.
function history(seed: number, openingUsd: number, openingEur: number, entries: Journal[] = []) {
  let books: Books = { ...start("fifo", openingUsd, entries), opening: poolOpening(openingUsd, openingEur, "1.25", basis.as_of) };
  const ledger = () => books.env!.ledger;
  const live = () => [...ledger().values()].filter(j => !j.is_deleted && j.id !== BANK_JOURNAL.id);
  let context = "";
  return {
    ledger, live,
    async call(args: Record<string, unknown>, name: "trades" | "distributions" | "revaluation" = "trades", assign?: Record<number, string[]>) {
      const env = tool(name, books);
      for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
      if (args.investment_dimension_id) {
        (await env.api.readonly.getAccounts()).find((a: { id: number }) => a.id === 1550)!.allows_dimensions = true;
        env.api.readonly.getAccountDimensions.mockResolvedValue([...(await env.api.readonly.getAccountDimensions()),
          ...[33, 34].map(id => ({ accounts_id: 1550, id, is_deleted: false, title_est: "Investment " + id }))]);
      }
      const data = { ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}), ...args };
      let dry = (await env.run({ ...data, dry_run: true })).payload;
      if (assign) {
        const own_entries = dry.needs_decision?.filter(q => q.journal_id && assign[q.journal_id]).map(q => ({
          journal_id: q.journal_id, question_id: q.question_id, books: assign[q.journal_id!],
        }));
        expect(own_entries, JSON.stringify(dry)).toHaveLength(Object.keys(assign).length);
        Object.assign(data, { own_entries });
        dry = (await env.run({ ...data, dry_run: true })).payload;
      }
      const result = dry.plan_handle ? (await env.run({ ...data, dry_run: false, plan_handle: dry.plan_handle })).payload : dry;
      books = { ...books, env };
      context = JSON.stringify({ seed, dry, result });
      return { result, dry, text: context, created: env.created };
    },
    async check(count: number, cash: number, usd: number, eur: number, lots: number[], dimension?: number) {
      const lines = live().flatMap(j => j.postings!);
      const total = (account: number) => lines.reduce((s, p) => p.accounts_id === account && (account !== 1550 || !dimension || p.accounts_dimensions_id === dimension)
        ? s + Math.round(p.amount! * 100) * (p.type === "D" ? 1 : -1) : s, 0);
      expect(live(), context).toHaveLength(count);
      expect(new Set(live().map(j => j.document_number)).size, context).toBe(count);
      expect(total(1120) + openingEur, context).toBe(cash + eur);
      expect(total(1550), context).toBe(lots.reduce((a, b) => a + b, 0));
      const actual = await settled(books.env!, []);
      expect(actual.held, context).toEqual({ usd, eur });
      if (!dimension) expect((actual.positions ?? []).map(l => l.carrying_cents), context).toEqual(lots);
    },
  };
}

const generate = (seed: number) => {
  const rng = random(seed), pick = (min: number, span: number) => min + Math.floor(rng() * span);
  const day = (month: number) => "2026-0" + month + "-" + pick(12, 16);
  return { pick, day, cost: 10 * pick(2, 20), source: seed % 2 ? "csv" as const : "mcp" as const };
};
const purchaseKey = (day: string) => "OR-" + day.replaceAll("-", "") + "T090000-BUY-USD-AMD-1";
const trials = seeds.length;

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
      const h = history(seed, cost * 200, cost * 180, [hand(8960, date, posting(1550, cost), posting(1120, -cost))]);
      await h.call({ ...reading([first], mar, source), cost_basis: basis }, "trades", { 8960: [purchaseKey(date)] });
      await h.check(1, 0, cost * 100, cost * 80, [cost * 100]);
      const checkpoint = { ...reading([first], mar, source), ...value(mar, cost) };
      expect((await h.call(checkpoint, "revaluation")).result.status).toBe("checkpoint_recorded");
      await h.check(1, 0, cost * 100, cost * 80, [cost * 100]);
      h.ledger().get(8960)!.is_deleted = true;
      const all = reading(rows, may, source);
      const replaced = await h.call(split ? reading([first], mar, source) : all);
      expect(replaced.created, replaced.text).toHaveLength(1);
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
    expect(saved.result.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: cost * 100 }]);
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
