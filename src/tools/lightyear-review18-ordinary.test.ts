import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, freshBooks, input, journals, same, signed, start, type Payload, type Source } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { BANK_JOURNAL, rateFetch, setupPoolTool, type FactStore } from "../__fixtures__/lightyear-pool-harness.js";
import { at, generate, hand, mar, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

it.each(["duplicate dividend", "fee dimension", "exchange dimension"])("b minor 5: both ledger checks detect %s", async change => {
  const dividend = change === "duplicate dividend", usd = dividend ? 0 : 10000;
  const rows = [movement({ id: 1, at: at("2026-03-10"), ...(dividend ? { kind: "income", usd: 5000, tax: 500 } : { kind: "buy", usd: 10000, fee: 100 }) })];
  const load = () => book(rows, { source: "mcp", from: "2026-03-01", through: mar }, [dividend ? "distributions" : "trades"], start("fifo", usd));
  const a = await load(), b = await load(), entry = journals(b)[0]!;
  const check = () => conserved(b, rows, { usd, eur: usd * .9 });
  expect(check()).toEqual([]);
  expect(same(a, b)).toBe(true);
  if (dividend) b.env!.ledger.set(8960, { ...structuredClone(entry), id: 8960, document_number: "K-8960" });
  else entry.postings!.find(p => p.accounts_id === (change === "fee dimension" ? 8335 : 8500))!.accounts_dimensions_id = 34;
  expect(check()).toContain(dividend ? "2 income" : "2 result dimension");
  expect(same(a, b)).toBe(false);
});

const confirmation = { reconciliation_id: "LEDGER", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const accounts = {
  distributions: { income_account: 8320, interest_account: 8400, fund_distribution_account: 8320, tax_account: 8610 },
  trades: { investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 },
  fx_revaluation: { fx_account: 8500 },
};
const date = (month: number, day: number) => new Date(Date.UTC(2025, month, day)).toISOString().slice(0, 10);
const round = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d));
const isin = { AMD: "US0079031078", SAP: "DE0007164600" };
type Symbol = keyof typeof isin;
type Lot = { isin: string; acquired_on: string; reference: string; carrying_cents: number; quantity: string };
const detail = (lots: Lot[]) => lots.map(lot => [lot.isin, Number(lot.quantity), lot.carrying_cents]).sort();

// Two months per calendar start. Switch source at the restart and reread the same month from the other source.
it.each(Array.from({ length: 12 }, (_, i) => i + 1))("ordinary history from month end %i", async seed => {
  freshBooks();
  const { pick } = generate(seed), monthly = !!(seed & 2), micro = !!(seed & 4), method = seed % 2 ? "fifo" : "weighted_average";
  const rates: Record<string, string> = {}, rows: Twin[] = [], ledger: Journal[] = [];
  const lots: Record<Symbol, { q: number; cost: number; day: string; id: string }[]> = { AMD: [], SAP: [] };
  let usd = 0, carrying = 0, eur = 0, tax = 0, earnings = 0, opening: Lot[] = [], store: FactStore | undefined;
  const total = (id: number) => ledger.reduce((sum, j) => sum + signed(j.postings!.filter(p => p.accounts_id === id)), 0);
  const add = (t: Twin) => {
    const id = "9" + String(rows.length).padStart(9, "X");
    for (const row of t.rows) row[1] = row[1]!.slice(0, 3) + id;
    rows.push(t);
    return t.rows[0]![1]!;
  };
  async function call(name: keyof typeof accounts, args: Record<string, unknown>, count: number) {
    const env = setupPoolTool<Payload>("book_lightyear_" + name, { file_path: undefined, lightyear_account: "TESTACCT1", broker_account: 1120, ...accounts[name] }, { store, journals: ledger, fetch: rateFetch("1.25", rates) });
    const dry = (await env.run({ ...args, dry_run: true })).payload;
    if (!dry.plan_handle) {
      expect([name, count], JSON.stringify(dry)).toEqual(["fx_revaluation", 0]);
      expect(dry.status, JSON.stringify(dry)).toBe("already_booked");
    }
    const result = dry.plan_handle ? (await env.run({ ...args, dry_run: false, plan_handle: dry.plan_handle })).payload : dry;
    for (const p of [dry, result]) {
      expect(p.error, JSON.stringify(p)).toBeUndefined();
      expect(p.needs_decision ?? []).toEqual([]);
      expect(p.not_booked_count ?? 0).toBe(0);
      expect(p.carrying_value_difference ?? 0).toBe(0);
      for (const w of (p.warnings ?? []) as string[]) {
        // The overlap and the still-unbooked orders are real. No hold or payment warning is expected.
        if (w.includes("up to the start line")) expect(w).toMatch(/^\d+ movement\(s\) up to the start line \([\d-]+\) are left alone\.$/);
        else {
          expect([name, count]).toEqual(["distributions", 3]);
          expect(w).toMatch(/^[67] other movement\(s\) of this account are not booked yet/);
          expect(w).not.toMatch(/held|waits for an answer/);
        }
      }
    }
    expect(env.created, JSON.stringify(result)).toHaveLength(count);
    store = env.store;
    ledger.splice(0, ledger.length, ...[...env.ledger.values()].filter(j => j.id !== BANK_JOURNAL.id).map(j => ({ ...j, registered: true })));
    for (const j of ledger) expect(signed(j.postings)).toBe(0);
    return dry;
  }
  for (const month of [seed, seed + 1]) {
    const day = (n: number) => date(month, n), first = day(1), end = date(month + 1, 0), period = first.slice(0, 7);
    let beforeTrades = eur + carrying;
    vi.setSystemTime(new Date(at(date(month + 1, 9))));
    const rate = (d: string) => Math.round(Number(rates[d] ??= String(pick(10500, 2000) / 10000)) * 10000);
    const value = (d: string, c: number) => round(c * 10000, rate(d));
    const drain = (c: number) => { carrying -= round(c * carrying, usd); usd -= c; expect(usd).toBeGreaterThanOrEqual(0); };
    const transfer = (n: number, cents: number) => {
      add(twinDeposit(at(day(n)), cents / 100));
      eur += cents;
      beforeTrades += cents;
      ledger.push({ ...hand(3100 + rows.length, day(n), posting(1120, cents / 100), posting(1020, -cents / 100, 71)), operation_type: "TRANSACTION", document_number: null });
    };
    transfer(10, pick(100000, 40000));
    const paid = pick(50000, 12000), received = round((paid - 175) * pick(10700, 1200), 10000);
    add(twinConversion(at(day(11)), "EUR", paid / 100, received / 100, 1.75));
    eur -= paid;
    usd += received;
    carrying += paid - 175;
    // Work in billionths of shares. Keep the rounding residual on the remaining units of the lot.
    function trade(n: number, symbol: Symbol, buy: boolean, qty: number) {
      const dollar = symbol === "AMD", price = pick(dollar ? 7300 : 11500, 1650), fee = pick(10, 90);
      const cash = round(price * qty, 1e9) + (buy ? fee : -fee), amount = dollar ? value(day(n), cash) : cash;
      const id = add(twinOrder(at(day(n)), buy ? "Buy" : "Sell", symbol, qty / 1e9, price / 100, fee / 100, at(day(n + pick(1, 6)))));
      if (!dollar) eur += buy ? -cash : cash;
      else if (buy) drain(cash);
      else { usd += cash; carrying += amount; }
      const queue = lots[symbol];
      if (buy) {
        const cost = amount - (micro ? 0 : round(amount * fee, cash));
        if (method === "weighted_average" && queue.length) { queue[0]!.q += qty; queue[0]!.cost += cost; }
        else queue.push({ q: qty, cost, day: day(n), id });
      } else while (qty) {
        const lot = queue[0]!, take = Math.min(qty, lot.q);
        lot.cost -= round(lot.cost * take, lot.q);
        lot.q -= take;
        qty -= take;
        if (!lot.q) queue.shift();
      }
    }
    const fractional = seed % 3 !== 0;
    trade(12, "AMD", true, fractional ? pick(200000000, 400000000) : 2e9);
    trade(13, "SAP", true, fractional ? 675395017 : 2e9);
    function income(n: number, kind: "Dividend" | "Interest" | "Distribution", currency: "USD" | "EUR", gross: number, withheld = 0) {
      add(twinIncome(at(day(n)), kind, currency, gross / 100, withheld / 100));
      const net = currency === "USD" ? value(day(n), gross - withheld) : gross - withheld;
      const duty = currency === "USD" ? value(day(n), withheld) : withheld;
      if (currency === "USD") { usd += gross - withheld; carrying += net; }
      else eur += net;
      tax += duty;
      earnings += net + duty;
      beforeTrades += net;
    }
    income(14, "Dividend", "USD", pick(100, 800), 31);
    income(15, "Interest", month % 2 ? "USD" : "EUR", pick(10, 70));
    const fund = month % 2 ? "ICSUSSDP" : "BRICEKSP";
    add(twinOrder(at(day(16)), "Buy", fund, 10, 1));
    income(17, "Distribution", month % 2 ? "USD" : "EUR", pick(2, 10));
    add(twinOrder(at(day(18)), "Sell", fund, 10, 1));
    trade(20, "AMD", true, fractional ? pick(400000000, 236575) : 1e9);
    trade(25, "AMD", false, fractional ? pick(300000000, 290000000) : 1e9);
    trade(26, "SAP", false, fractional ? pick(300000000, 100000000) : 1e9);
    if (month % 2 === 0) {
      const euros = round((usd - 100) * 10000, 11235);
      add(twinConversion(at(day(27)), "USD", usd / 100, euros / 100, 1));
      drain(usd);
      eur += euros;
    } else transfer(27, -10000);
    const source = (kind: Source) => input({ source: kind, from: kind === "csv" ? day(-13) : first, through: end, readFrom: day(-13), ...(monthly ? { month: period } : {}) }, [], rows);
    const now = source(month % 2 ? "csv" : "mcp"), other = source(month % 2 ? "mcp" : "csv");
    if (month === seed) await call("fx_revaluation", { ...now, mode: "opening", as_of: day(0), expected_usd_holding: 0, carrying_eur: 0 }, 0);
    const args = { reporting_method: micro ? "efs_micro_abridged_cost" : "efs_fair_value", ...(monthly ? { monthly_mixed: { month: period, ...confirmation } } : {}) };
    await call("distributions", now, 3);
    expect(total(1120)).toBe(beforeTrades);
    expect(total(1550)).toBe(opening.reduce((s, l) => s + l.carrying_cents, 0));
    expect(total(8320) + total(8400)).toBe(-earnings);
    const trades = await call("trades", { ...now, ...args, cost_basis: { as_of: day(0), method, lots: opening, ...confirmation } }, monthly ? 1 : month % 2 ? 6 : 7);
    opening = (["AMD", "SAP"] as const).flatMap(symbol => lots[symbol].map(l => ({ isin: isin[symbol], quantity: (l.q / 1e9).toFixed(9), carrying_cents: l.cost, acquired_on: l.day, reference: l.id })));
    expect(detail(trades.cost_basis?.closing_lots as Lot[])).toEqual(detail(opening));
    expect(total(1550)).toBe(opening.reduce((s, l) => s + l.carrying_cents, 0));
    expect(total(8610)).toBe(tax);
    expect(total(1120)).toBe(eur + carrying);
    const target = value(end, usd);
    const valuation = await call("fx_revaluation", { ...now, mode: "revalue", as_of: end, expected_usd_holding: usd / 100 }, target === carrying ? 0 : 1);
    expect([valuation.usd_amount, valuation.carrying_eur, valuation.target_eur]).toEqual([usd / 100, carrying / 100, target / 100]);
    carrying = target;
    expect(total(1120)).toBe(eur + carrying);
    await call("distributions", other, 0);
    await call("trades", { ...other, ...args }, 0);
    await call("fx_revaluation", { ...other, mode: "revalue", as_of: end, expected_usd_holding: usd / 100 }, 0);
    expect(total(1120)).toBe(eur + carrying);
    expect(total(8320) + total(8400)).toBe(-earnings);
    if (month === seed) await call("fx_revaluation", { ...now, mode: "opening", as_of: end, expected_usd_holding: usd / 100, carrying_eur: carrying / 100 }, 0);
  }
}, 60_000);
