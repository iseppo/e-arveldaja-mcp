import { describe, expect, it } from "vitest";
import { rateFetch } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinDeposit, twinIncome, twinOrder, twinRows } from "../__fixtures__/lightyear-twin.js";
import { parseAccountStatement } from "./csv.js";
import { checkHistoricalPositions, historicalPositionsSchema } from "./historical-positions.js";

const day = "2026-03-10", as_of = "2026-03-31", isin = "DE0007164600";
const rows = parseAccountStatement(lightyearStatementCsv(twinRows([
  twinDeposit(day + "T08:00:00Z", 50),
  twinOrder(day + "T09:00:00Z", "Buy", "SAP", 2, 15),
  twinOrder(day + "T10:00:00Z", "Sell", "SAP", 1, 16),
])));
const entry = (cost = 30) => hand(1, day, posting(1120, -cost, 71), posting(1550, cost, 72));
const sale = hand(2, day, posting(1120, 16, 71), posting(1550, -15, 72), posting(8330, -1));
const context = { as_of, rows, scope: { broker_account: 1120, broker_dimension_id: 71, lightyear_account: "EXAMPLE" },
  journals: [entry(), sale], investments: new Set([1550]) };
const lot = { isin, reference: "PURCHASE", quantity: "1", acquired_on: day, carrying_cents: 1500 };
const split = { isin, first_day: "2026-04-01", new_shares: 2, old_shares: 1 };
const positions = historicalPositionsSchema.parse({
  investment_account: 1550, investment_dimension_id: 72, reporting_method: "efs_fair_value",
  holdings: [{ isin, quantity: "1.000000000" }],
  cost_basis: { method: "fifo", as_of, reconciliation_id: "MARCH", lots: [lot],
    balances_and_fees_reconciled: true, complete_statement_confirmed: true },
});

describe("positions for a reviewed historical opening", () => {
  it("verifies the remaining lot, broker quantity and signed investment postings", async () => {
    const result = await checkHistoricalPositions(positions, context);
    expect(result).toMatchObject({ ok: true, evidence: { carrying_cents: 1500, holdings: 1 } });
    const later = { ...entry(), id: 3, effective_date: "2026-04-01" };
    expect(await checkHistoricalPositions(positions, { ...context, journals: [later, sale, entry()] })).toEqual(result);
    expect(await checkHistoricalPositions(positions, { ...context, journals: [{ ...entry(), title: "Changed" }, sale] })).not.toEqual(result);
  });

  it("rejects quantities one billionth apart, duplicate positions and false acquisition dates", async () => {
    for (const holdings of [[{ isin, quantity: "1.000000001" }], [...positions.holdings, ...positions.holdings], []])
      expect((await checkHistoricalPositions({ ...positions, holdings }, context)).ok).toBe(false);
    const cost_basis = { ...positions.cost_basis, lots: [{ ...lot, acquired_on: "2026-03-09" }] };
    expect((await checkHistoricalPositions({ ...positions, cost_basis }, context)).ok).toBe(false);
  });

  it.each([{ parent_id: 9999 }, { title: " Storno SAP" }, { title: "TÜHISTAMINE" }, { title: "Reversal" }])(
    "refuses a correction as an individual FIFO trade even with matching costs and cash: %j", async marker => {
      const journals = [{ ...entry(), ...marker }, sale];
      expect((await checkHistoricalPositions(positions, { ...context, journals })).ok).toBe(false);
    });

  it("refuses offsetting cost errors and investment balances that cannot be isolated", async () => {
    const changedSale = hand(2, day, posting(1120, 16, 71), posting(1550, -16, 72));
    const other = hand(3, day, posting(1020, -1), posting(1550, 1, 72));
    const initial = { ...hand(4, day, posting(1550, 3), posting(2920, -3)), operation_type: "INITIAL" };
    for (const journals of [
      [entry(31), changedSale], [{ ...entry(), registered: false }, sale], [{ ...entry(), cl_currencies_id: "USD" }, sale],
      [entry(), sale, initial], [entry(), sale, other], [entry(), sale, { ...other, postings: [] }],
      [entry(), sale, { ...other, id: 2 }], [entry(), sale, hand(5, day, posting(1120, -1, 71), posting(1550, 1, 73))],
    ]) expect((await checkHistoricalPositions(positions, { ...context, journals })).ok).toBe(false);
  });

  it("accepts an otherwise unexplained price jump only with the owner's no-split decision and matching books", async () => {
    const orders = parseAccountStatement(lightyearStatementCsv(twinRows([
      twinDeposit(day + "T08:00:00Z", 50),
      twinOrder(day + "T09:00:00Z", "Buy", "SAP", 2, 15),
      twinOrder(day + "T10:00:00Z", "Sell", "SAP", 1, 3),
    ])));
    const books = { ...context, rows: orders, journals: [entry(), hand(2, day, posting(1120, 3, 71), posting(1550, -15, 72), posting(8335, 12))] };
    expect(await checkHistoricalPositions(positions, books))
      .toMatchObject({ ok: false, message: expect.stringContaining("splits") });
    const input = { ...positions, no_split_isins: [isin] };
    expect(await checkHistoricalPositions(input, books)).toMatchObject({ ok: true, lots: [lot], evidence: { no_split_isins: [isin] } });
    expect((await checkHistoricalPositions(input, { ...books, journals: context.journals })).ok).toBe(false);
  });

  it("verifies the real close before changing surviving units for the next trading day", async () => {
    const next = { ...positions, splits: [split] };
    const adjusted = { ...lot, quantity: "2" };
    const result = await checkHistoricalPositions(next, context);
    expect(result).toMatchObject({ ok: true, lots: [adjusted], evidence: { splits: [split], carrying_cents: 1500,
      next_opening: [{ isin, first_day: split.first_day, closing_quantity: "1", opening_quantity: "2", carrying_cents: 1500 }] } });
    expect(next.cost_basis.lots).toEqual([lot]);
    const preAdjusted = { ...next, holdings: [{ isin, quantity: "2" }], cost_basis: { ...next.cost_basis, lots: [adjusted] } };
    expect((await checkHistoricalPositions(preAdjusted, context)).ok).toBe(false);
    const closed = { ...preAdjusted, splits: [{ ...split, first_day: as_of }] };
    const actual = await checkHistoricalPositions(closed, context);
    expect(actual).toMatchObject({ ok: true, lots: [adjusted] });
    if (actual.ok) expect(actual.evidence.next_opening).toBeUndefined();
    expect((await checkHistoricalPositions({ ...positions, splits: closed.splits }, context)).ok).toBe(false);
  });

  it("rejects unverified dates, securities, contradictory or inexact split ratios", async () => {
    const other = "US5949181045";
    for (const changes of [{ splits: [split, split] }, { splits: [split], no_split_isins: [isin] },
      { no_split_isins: [other] }, { no_split_isins: [isin, isin] },
      ...[{ isin: other }, { old_shares: 2 }, { old_shares: 3 }, { first_day: "2026-04-02" },
        { first_day: "2026-02-30" }, { first_day: day }].map(change => ({ splits: [{ ...split, ...change }] }))])
      expect((await checkHistoricalPositions({ ...positions, ...changes }, context)).ok).toBe(false);
  });

  it("requires a real split before a sale above raw holdings, with the exact FIFO cost in the journal", async () => {
    const sold = "2026-03-11", orders = parseAccountStatement(lightyearStatementCsv(twinRows([
      twinDeposit(day + "T08:00:00Z", 50),
      twinOrder(day + "T09:00:00Z", "Buy", "SAP", 2, 15),
      twinOrder(sold + "T10:00:00Z", "Sell", "SAP", 3, 8),
    ])));
    const books = { ...context, rows: orders, journals: [entry(), hand(2, sold, posting(1120, 24, 71), posting(1550, -22.5, 72), posting(8330, -1.5))] };
    const input = { ...positions, cost_basis: { ...positions.cost_basis, lots: [{ ...lot, carrying_cents: 750 }] } };
    const proven = { ...input, splits: [{ ...split, first_day: sold }] };
    expect(await checkHistoricalPositions(proven, books)).toMatchObject({ ok: true, lots: input.cost_basis.lots });
    expect((await checkHistoricalPositions({ ...input, no_split_isins: [isin] }, books)).ok).toBe(false);
    expect((await checkHistoricalPositions({ ...input, splits: [split] }, books)).ok).toBe(false);
    const wrongCost = hand(2, sold, posting(1120, 24, 71), posting(1550, -23.5, 72), posting(8330, -0.5));
    expect((await checkHistoricalPositions(proven, { ...books, journals: [entry(31), wrongCost] })).ok).toBe(false);
  });

  it("binds same-day FIFO costs to their individual sale proceeds and rejects equal-cash ambiguity", async () => {
    const orders = (last: number) => parseAccountStatement(lightyearStatementCsv(twinRows([
      twinDeposit(day + "T08:00:00Z", 50),
      twinOrder(day + "T09:00:00Z", "Buy", "SAP", 1, 15),
      twinOrder(day + "T10:00:00Z", "Buy", "SAP", 1, 16),
      twinOrder(day + "T11:00:00Z", "Sell", "SAP", 1, 18),
      twinOrder(day + "T12:00:00Z", "Sell", "SAP", 1, last),
    ])));
    const closed = { ...positions, holdings: [], cost_basis: { ...positions.cost_basis, lots: [] } };
    const sell = (id: number, cash: number, cost: number) =>
      hand(id, day, posting(1120, cash, 71), posting(1550, -cost, 72), posting(8330, cost - cash));
    const check = (first: number, second: number, last = 19) => checkHistoricalPositions(closed, {
      ...context, rows: orders(last), journals: [entry(15), { ...entry(16), id: 2 }, sell(3, 18, first), sell(4, last, second)],
    });
    expect((await check(15, 16)).ok).toBe(true);
    const empty = await checkHistoricalPositions({ ...closed, splits: [split] }, {
      ...context, rows: orders(19), journals: [entry(15), { ...entry(16), id: 2 }, sell(3, 18, 15), sell(4, 19, 16)],
    });
    expect(empty).toMatchObject({ ok: false, message: expect.stringContaining("verified holding") });
    expect((await check(16, 15)).ok).toBe(false);
    expect((await check(15, 16, 18)).ok).toBe(false);
  });

  it("replays only the historical rates seen during preview", async () => {
    const income = parseAccountStatement(lightyearStatementCsv(twinIncome(day + "T11:00:00Z", "Dividend", "USD", 5).rows));
    const fetch = rateFetch(), ecb = { fetch, today: () => "2026-10-31", cache: new Map() };
    const input = { ...context, rows: [...rows, ...income].map((r, row_index) => ({ ...r, row_index })), ecb };
    const preview = await checkHistoricalPositions(positions, input);
    if (!preview.ok) throw new Error(preview.message);
    expect(preview.fxOutcomes["USD:" + day]?.ok).toBe(true);
    ecb.cache.clear();
    fetch.mockClear();
    expect(await checkHistoricalPositions(positions, { ...input, frozen: preview.fxOutcomes })).toEqual(preview);
    expect((await checkHistoricalPositions(positions, { ...input, frozen: {} })).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
