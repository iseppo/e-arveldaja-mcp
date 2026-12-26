import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import type { BookedGroup, State } from "./coverage.js";
import type { AccountStatementRow } from "./csv.js";
import { replayPositions, type Opening } from "./positions.js";
import type { InvestmentTrade } from "./trade-extraction.js";

const ISIN = "US0079031078", OTHER = "US5949181045";
const order = (reference: string, type: "Buy" | "Sell", day: string, quantity: number, cents = 0, isin = ISIN) => {
  const [year, month, date] = day.split("-"), datetime = `${date}/${month}/${year} 10:00:00`, gross = quantity * 100;
  return { cents, row: { row_index: 0, reference: `OR-${reference}`, date: datetime, type, isin, ticker: "AMD", quantity, price_per_share: 100, gross_amount: gross, net_amount: gross, fee: 0, tax_amount: 0, ccy: "EUR", fx_rate: 0 } as AccountStatementRow,
    trade: { reference: `OR-${reference}`, date: day, datetime, type, isin } as InvestmentTrade };
};
const lots = [{ isin: ISIN, reference: "L1", acquired_on: "2026-01-01", quantity: "10", carrying_cents: 100000 }, { isin: ISIN, reference: "L2", acquired_on: "2026-01-02", quantity: "10", carrying_cents: 120000 }];
const opening: Opening = { as_of: "2026-02-28", method: "fifo", reconciliation_id: "OPEN", lots };
const entry = (id: number, keys: string[], cents: number, by: "tool" | "owner" = "tool"): BookedGroup => ({ ids: [id], keys, by, broker_cents: -cents, journals: [{ id, effective_date: "2026-03-01", postings: [{ accounts_id: 1550, type: cents < 0 ? "C" : "D", amount: Math.abs(cents) / 100 }] } as unknown as Journal] });
const run = (orders: ReturnType<typeof order>[], { groups = [] as BookedGroup[], method = "fifo" as Opening["method"], planned = orders.map(({ trade }) => trade.reference), held = {}, through = "2026-12-31" } = {}) => replayPositions({
  opening: { ...opening, method }, orders, groups, coverage: { groups, of: (key: string): State => groups.some(group => group.keys.includes(key)) ? { state: "booked", by: "tool", ids: [1] } : { state: "open" } },
  debitOf: (trade: InvestmentTrade) => orders.find(row => row.trade === trade)!.cents, planned: new Set(planned), held: new Map(Object.entries(held)), investment_account: 1550, through,
} as Parameters<typeof replayPositions>[0]);

describe("positions", () => {
  it.each([true, false])("holds a later sale when a purchase after the start is unresolved, calculated lots %s", calculated => {
    const orders = [order("EARLY", "Buy", "2026-02-24", 1, 20000), order("SALE", "Sell", "2026-03-06", 1)];
    const result = replayPositions({
      ...(calculated ? { opening } : {}), since: "2026-01-31", orders, coverage: { groups: [], of: () => ({ state: "open" }) },
      debitOf: () => 20000, planned: new Set(["OR-SALE"]), held: new Map(), investment_account: 1550, through: "2026-03-31",
    });
    expect(result.of("OR-SALE")).toMatchObject({ ok: false, message: expect.stringContaining("OR-EARLY") });
  });
  it("FIFO takes the oldest lot first, weighted average one price for all", () => {
    const orders = [order("S1", "Sell", "2026-03-01", 15)];
    expect(run(orders).of("OR-S1")).toMatchObject({ ok: true, basis: { carrying_cents: 160000, allocations: [{ reference: "L1", carrying_cents: 100000 }, { reference: "L2", quantity: "5", carrying_cents: 60000 }] } });
    expect(run(orders, { method: "weighted_average" })).toMatchObject({ lots: [{ reference: `AVG-${ISIN}`, quantity: "5", carrying_cents: 55000 }] });
  });
  it("a booked order keeps the amount of its journal, and the difference stays in the next lot", () => {
    const orders = [order("S1", "Sell", "2026-03-01", 10), order("B1", "Buy", "2026-03-02", 1, 10000)], groups = [entry(1, ["OR-S1"], -100001), entry(2, ["OR-B1"], 9999)];
    const after = run(orders, { groups });
    expect(after.lots.map(lot => lot.carrying_cents)).toEqual([119999, 9999]);
    expect(after.notes.join()).toContain("entry 1");
  });
  it("a monthly journal must agree with the calculated orders to the cent", () => {
    const orders = [order("B1", "Buy", "2026-03-01", 1, 10000), order("B2", "Buy", "2026-03-02", 1, 20000)];
    const monthly = { ...entry(1, ["OR-B1", "OR-B2"], 30001), monthly: true as const };
    expect(run(orders, { groups: [monthly] }).open).toMatch(/confirm.*lots/i);
    orders[1]!.cents = 20001;
    expect(run(orders, { groups: [monthly] }).lots.slice(2).map(lot => lot.carrying_cents)).toEqual([10000, 20001]);
  });
  it.each([["held", { held: { "OR-B1": "why" } }], ["not booked", { planned: ["OR-S1", "OR-S2"] }]])("an order that is %s holds later sales of its security only", (_, more) => {
    const after = run([order("B1", "Buy", "2026-03-01", 1, 10000), order("S1", "Sell", "2026-03-02", 1), order("S2", "Sell", "2026-03-02", 1, 0, OTHER)], more);
    expect(after.of("OR-S1")).toMatchObject({ ok: false, message: expect.stringContaining("OR-B1") });
    expect(after.of("OR-S2")).toMatchObject({ ok: false, message: expect.stringContaining("Insufficient reconciled") });
    expect(after.open).toContain("OR-B1");
  });
  it("two orders of one security in one second are held", () => {
    const after = run([order("B1", "Buy", "2026-03-01", 1, 10000), order("B2", "Buy", "2026-03-01", 1, 10000)]);
    expect([after.of("OR-B1"), after.of("OR-B2")]).toMatchObject([{ ok: false }, { ok: false }]);
  });
  it("looks only at orders after the opening and up to the last day", () => {
    const after = run([order("B0", "Buy", "2026-02-28", 1, 10000), order("B1", "Buy", "2026-04-01", 1, 10000)], { through: "2026-03-31" });
    expect([after.lots.length, after.of("OR-B0")]).toEqual([2, undefined]);
  });
});
