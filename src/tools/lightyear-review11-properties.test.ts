import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, input, journals, rateOf, settled, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { valued } from "../__fixtures__/lightyear-ledger-model.js";
import { movement, random } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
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

const march = { source: "mcp", from: "2026-03-01", through: "2026-03-31" } as const;
const basis = { method: "fifo", as_of: "2026-02-28", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB", lots: [] };
const trade = { reporting_method: "efs_fair_value", cost_basis: basis };

it("orders simultaneous purchases by ticker and detects a cent transferred between them", async () => {
  const buy = (id: number, usd: number) => movement({ id, kind: "buy", at: "2026-03-10T09:00:00Z", usd });
  const rows = [buy(2, 2000), buy(1, 2000)], before = { usd: 4000, eur: 3609 };
  const books = await book(rows, march, ["trades"], { ...start("fifo", 4000), opening: poolOpening(4000, 3609, "1.11", basis.as_of) });
  expect(conserved(books, rows, before)).toEqual([]);
  const [left, right] = journals(books);
  for (const id of [1120, 8500]) {
    const a = left!.postings!.find(line => line.accounts_id === id)!, b = right!.postings!.find(line => line.accounts_id === id)!;
    [a.amount, b.amount] = [b.amount, a.amount];
  }
  expect(conserved(books, rows, before)).toEqual(expect.arrayContaining(["2 broker by movement", "2 exchange result by movement"]));
  expect(valued([buy(2, 1955), buy(1, 2001)], { usd: 4500, eur: 4050 }, rateOf).eur).toBe(490);
});

it.each([
  { usd: 10000, fee: 0, cost: 30, broker: 80, gain: 50 },
  { usd: 14900, fee: 100, cost: 99, broker: 119.20, gain: 21 },
])("a1 and b minor: FIFO sale of AMD net $usd cents fits the journal title limit", async ({ usd, fee, cost, broker, gain }) => {
  const sale = movement({ id: 1, kind: "sell", at: "2026-03-10T09:00:00Z", usd, fee });
  const lots = [{ isin: "US0079031078", reference: "LOT-AMD", acquired_on: "2026-01-05", quantity: "1", carrying_cents: cost * 100 }];
  const env = tool("trades", start("fifo", 0));
  const { exec } = await env.book({ ...input(march, [sale]), ...trade, cost_basis: { ...basis, lots } });
  expect(env.created, JSON.stringify(exec.payload)).toHaveLength(1);
  expect(env.created[0]!.title!.length).toBeLessThanOrEqual(100);
  expect(env.created[0]!.postings).toEqual(expect.arrayContaining([
    { accounts_id: 1120, type: "D", amount: broker },
    { accounts_id: 1550, type: "C", amount: cost },
    { accounts_id: 8330, type: "C", amount: gain },
    ...fee ? [{ accounts_id: 8335, type: "D", amount: 0.80 }] : [],
  ]));
  expect(env.created[0]!.postings).toHaveLength(fee ? 4 : 3);
});

// Each check compares the actual ledger and replay to an independent balance sheet in integer cents.
// The generator names the journals it expects. Comparing the complete list also catches duplicates.
function ledger(usd: number, eur: number, existing: Journal[] = []) {
  let books: Books = { ...start("fifo", usd, existing), opening: poolOpening(usd, eur, "1.25", basis.as_of) };
  const live = () => [...books.env!.ledger.values()].filter(row => row.id !== 8999 && !row.is_deleted);
  const check = async (names: string[], cash: number, dollars: number, carrying: number, lots: number[], reported = lots) => {
    const posted = live().flatMap(row => row.postings!);
    const cents = (account: number) => posted.reduce((sum, line) => line.accounts_id === account ? sum + (line.type === "D" ? 1 : -1) * Math.round(line.amount * 100) : sum, 0);
    const actual = await settled(books.env!, []);
    expect(live().map(j => j.document_number!.split(" #")[0]).sort()).toEqual([...names].sort());
    expect(cents(1120) + eur).toBe(cash + carrying);
    expect(actual.held).toEqual({ usd: dollars, eur: carrying });
    expect(cents(1550)).toBe(lots.reduce((a, b) => a + b, 0));
    expect((actual.positions ?? []).map(lot => lot.carrying_cents).sort()).toEqual([...reported].sort());
  };
  return {
    live, check, add: (journal: Journal) => books.env!.ledger.set(journal.id!, journal),
    async call(name: "distributions" | "trades" | "revaluation", args: Record<string, unknown>, preview = false) {
      const env = tool(name, books);
      const dry = (await env.run({ ...args, dry_run: true })).payload;
      if (preview || !dry.plan_handle) return dry;
      const exec = (await env.run({ ...args, dry_run: false, plan_handle: dry.plan_handle })).payload;
      expect(exec.error, JSON.stringify(dry)).toBeUndefined();
      books = { ...books, env };
      return exec;
    },
  };
}

const time = (day: number) => `2026-03-${day}T09:00:00Z`;
const sell = (day: number, symbol: string) => `LY:OR-202603${day}T090000-SELL-${symbol === "SAP" ? "EUR" : "USD"}-${symbol}-1`;
const eur = (usd: number) => Math.round(usd * 4 / 5);
const generate = (seed: number) => {
  const next = random(seed);
  return (minimum: number, span: number) => minimum + Math.floor(next() * span);
};

// When both shares are SAP the owner capitalized the fees. Otherwise the same entry covers
// two securities, both currencies and a EUR deposit. A sale falls between the buys.
it.each([true, false])(`R1: hand entries are whole in short and long windows over ${seeds.length} histories (sale before month end %s)`, async manual => {
  for (const seed of seeds) {
    const pick = generate(seed), mixed = seed % 2 === 0;
    const a = pick(20, 50), b = pick(70, 50), deposit = mixed ? pick(21000, 5000) : 0;
    const ticker = mixed ? "AMD" : "SAP";
    const x = pick(8000, 1000), y = pick(12000, 2000);
    const end = manual ? march.through : "2026-04-30", date = manual ? "2026-03-25" : "2026-04-25";
    const read = (from: string, through: string, correction = 0) => input({ ...march, from, through }, [], [
      twinOrder(time(10), "Buy", "SAP", 1, a, mixed ? 0 : a / 10),
      ...mixed ? [twinDeposit(time(12), deposit / 100)] : [],
      twinOrder(time(15), "Sell", "SAP", 1, x / 100),
      twinOrder(time(20), "Buy", ticker, 1, b + correction, mixed ? 0 : b / 10),
      twinOrder(date + "T09:00:00Z", "Sell", ticker, 1, y / 100),
    ]);
    const costA = a * (mixed ? 100 : 110), costB = b * (mixed ? 80 : 110), total = costA + costB;
    const cash = deposit - costA - (mixed ? 0 : costB);
    const hand: Journal = {
      id: 8950, document_number: "HAND", effective_date: march.through, registered: true, is_deleted: false, operation_type: "ENTRY",
      postings: [{ accounts_id: 1120, type: mixed ? "D" : "C", amount: Math.abs(total - deposit) / 100 }, { accounts_id: 1550, type: "D", amount: total / 100 },
        ...mixed ? [{ accounts_id: 1020, type: "C" as const, amount: deposit / 100 }] : []],
    };
    const run = async (split: boolean) => {
      const company = ledger(mixed ? b * 100 : 0, mixed ? costB : 0, [hand]), whole = read(march.from, end);
      const ask = await company.call("trades", { ...whole, ...trade }, true);
      const books = ["OR-20260310T090000-BUY-EUR-SAP-1", `OR-20260320T090000-BUY-${mixed ? "USD-AMD" : "EUR-SAP"}-1`];
      if (mixed) books.push("DT-20260312T090000-DEPOSIT-EUR");
      const own_entries = [{ journal_id: 8950, question_id: ask.needs_decision![0]!.question_id, books }];
      const save = await company.call("trades", { ...trade, ...read(march.from, "2026-03-10"), own_entries });
      expect(save.created, JSON.stringify(save)).toBe(0);
      await company.check(["HAND"], cash, 0, 0, [costA, costB], []);
      const held = await company.call("trades", { ...trade, ...read(march.from, end, 1) }, true);
      expect(held.needs_decision).toContainEqual(expect.objectContaining({ journal_id: 8950 }));
      expect(held.new_entries).toBe(0);
      await company.check(["HAND"], cash, 0, 0, [costA, costB], []);
      const initial = split ? read(march.from, "2026-03-15") : whole;
      const waiting = await company.call("trades", { ...trade, ...initial }, true);
      expect(waiting.new_entries, JSON.stringify(waiting)).toBe(0);
      expect(JSON.stringify(waiting)).toMatch(/8950.*confirm.*lots.*2026-03-10/i);
      const first = { isin: "DE0007164600", acquired_on: "2026-03-10", quantity: "1", reference: "A", carrying_cents: costA };
      await company.call("trades", { ...trade, ...initial, cost_basis: { ...basis, as_of: first.acquired_on, lots: [first] } });
      await company.check(["HAND", sell(15, "SAP")], cash + x, 0, 0, [costB], []);
      const args = { reporting_method: trade.reporting_method, ...read(split ? "2026-03-16" : march.from, end) };
      const second = await company.call("trades", args, true);
      expect(second.new_entries, JSON.stringify(second)).toBe(0);
      expect(JSON.stringify(second)).toMatch(/8950.*confirm.*lots/i);
      const name = sell(25, ticker).replace("20260325", date.replaceAll("-", ""));
      if (manual) {
        // The second sale precedes the journal. No reconciliation day exists before the sale.
        const proceeds = mixed ? eur(y) : y;
        company.add({ ...hand, id: 8951, effective_date: date, document_number: "MANUAL", postings: [
          { accounts_id: 1120, type: "D", amount: proceeds / 100 }, { accounts_id: 1550, type: "C", amount: costB / 100 },
          ...proceeds > costB ? [{ accounts_id: 8330, type: "C" as const, amount: (proceeds - costB) / 100 }] :
            proceeds < costB ? [{ accounts_id: 8335, type: "D" as const, amount: (costB - proceeds) / 100 }] : [],
        ] });
        const question = (await company.call("trades", args, true)).needs_decision!.find(q => q.journal_id === 8951)!;
        const answer = { journal_id: 8951, question_id: question.question_id, books: [name.slice(3)] };
        await company.call("trades", { ...args, own_entries: [answer], cost_basis: { ...basis, as_of: march.through } });
      } else {
        const remaining = { ...first, reference: "B", acquired_on: "2026-03-20", isin: mixed ? "US0079031078" : first.isin, carrying_cents: costB };
        await company.call("trades", { ...args, cost_basis: { ...basis, as_of: march.through, lots: [remaining] } });
      }
      const names = ["HAND", sell(15, "SAP"), manual ? "MANUAL" : name];
      for (let pass = 0; pass < 2; pass++) {
        await company.call("trades", args);
        await company.check(names, cash + x + (mixed ? 0 : y), mixed ? y : 0, mixed ? eur(y) : 0, []);
      }
      return company.live().map(j => [j.document_number, j.postings]);
    };
    expect(await run(true), `seed ${seed}`).toEqual(await run(false));
  }
}, 600_000);

it(`R2: older exports cannot replace a settled amount over ${seeds.length} histories`, async () => {
  for (const seed of seeds) {
    const pick = generate(seed), net = pick(3000, 12000), fee = pick(1, 200), interest = pick(500, 3000);
    const income = movement({ id: 2, kind: "eurincome", at: time(10), usd: interest });
    const buy = (fee: number) => movement({ id: 1, kind: "buy", at: time(29), usd: net + fee, fee });
    const dollars = net + fee, cost = eur(dollars) - eur(fee), opening = Math.round(dollars * 0.9);
    const company = ledger(dollars, opening), names = ["LY:IN-20260310T090000-INTEREST-EUR"];
    const current = input(march, [income, buy(fee)]);
    await company.call("distributions", current);
    await company.check(names, interest, dollars, opening, []);
    const older = input({ ...march, source: "csv", from: "2026-02-15", readTo: "2026-04-03" }, [income, buy(0)]);
    await company.call("trades", { ...older, ...trade });
    names.push("LY:OR-20260329T090000-BUY-USD-AMD-1");
    await company.check(names, interest, 0, 0, [cost]);
    await company.call("trades", { ...current, ...trade });
    await company.check(names, interest, 0, 0, [cost]);
  }
}, 600_000);

it(`R3: dropping a deleted valuation reopens a later checkpoint over ${seeds.length} histories`, async () => {
  for (const seed of seeds) {
    const pick = generate(seed), usd = pick(1000, 30000), target = eur(usd), old = target + (seed % 2 ? 1 : -1) * pick(1, 500);
    const company = ledger(usd, old), april = "2026-04-30";
    const value = (as_of: string) => company.call("revaluation", { ...input({ ...march, through: as_of }, []), mode: "revalue", as_of, expected_usd_holding: usd / 100 });
    const booked = (date: string) => company.check([`LY-FX:TESTACCT1:USD:${date}`], 0, usd, target, []);
    await value(march.through);
    await booked(march.through);
    expect((await value(april)).status).toBe("checkpoint_recorded");
    await booked(march.through);
    company.live()[0]!.is_deleted = true;
    expect((await company.call("revaluation", { mode: "drop", as_of: march.through })).status).toBe("dropped");
    await company.check([], 0, usd, old, []);
    expect((await value(april)).status).toBe("created");
    await booked(april);
    expect((await value(april)).status).toBe("already_booked");
    await booked(april);
  }
}, 600_000);
