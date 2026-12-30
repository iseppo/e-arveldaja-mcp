import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { twinOrder, twinPages } from "../__fixtures__/lightyear-twin.js";
import { checkHistoricalClose, historicalCloseSchema } from "./historical-close.js";
import { parseActivity } from "./mcp-activity.js";
import { replayUsdOpening, type OpeningReplayRow } from "./usd-pool.js";

const account_id = "test-account";
const date = "2026-03-01";
const fund = { instrumentId: "eur-fund", type: "MUTUAL_FUND", productName: "Fund", currency: "EUR", amount: 10 };
const close = { account_id, date, cash: [], savings: [fund], portfolios: [], totals: { savings: 10 } };
function row(ts: number, cash_delta: number, fields: Partial<OpeningReplayRow> = {}): OpeningReplayRow {
  return { ts, row_index: ts, cash_delta, ccy: "EUR", type: "Deposit", price_per_share: 0, quantity: 0, ticker: "", ...fields };
}
const buy = row(2, -10, { ticker: "BRICEKSP", type: "Buy", quantity: 10, price_per_share: 1 });
const rows = [row(1, 9), buy, row(5, 1, { type: "Distribution" })];
const context = {
  rows, as_of: date, usd_cents: 0, account_digest: createHash("sha256").update(account_id).digest("hex"),
  savingsInstruments: new Map([["eur-fund", "BRICEKSP"], ["usd-fund", "ICSUSSDP"]]),
};

describe("historical close", () => {
  it("keeps normal replay strict and accepts a separately matched close after a covered shortfall", () => {
    expect(replayUsdOpening(rows, Infinity, new Set(["BRICEKSP"]), "EUR")).toMatchObject({
      ok: false, failure: { ts: 2, cash_cents: -100, fund_units_cents: 1000, reason: "negative_cash" },
    });
    expect(checkHistoricalClose(close, context)).toEqual({ ok: true, cash_cents: 0, fund_units_cents: 1000 });
    expect(checkHistoricalClose(close, { ...context, rows: [row(1, 10), buy] }).ok).toBe(false);
  });

  it("allows empty arrays when both components return to zero", () => {
    const sell = row(6, 10, { type: "Sell", ticker: "BRICEKSP", quantity: 10, price_per_share: 1 });
    expect(checkHistoricalClose({ ...close, savings: [] }, {
      ...context, rows: [...rows, sell, row(7, -10, { type: "Withdrawal" })],
    })).toEqual({ ok: true, cash_cents: 0, fund_units_cents: 0 });
  });

  it.each([
    { date: "2026-02-29" }, { cash: undefined }, { savings: undefined },
    { savings: [fund, fund] }, { cash: [fund, fund] }, { savings: [{ ...fund, type: "ETF" }] },
    { cash: [{ currency: "GBP", amount: 0 }] }, { cash: [{ currency: "EUR", amount: -1 }] },
    { savings: [{ ...fund, amount: 1.001 }] }, { savings: [{ ...fund, instrumentId: "" }] },
  ])("rejects malformed or duplicate evidence %#", change => {
    expect(historicalCloseSchema.safeParse({ ...close, ...change }).success).toBe(false);
  });

  it("checks account, day, instrument and currency independently", () => {
    for (const change of [{ account_id: "other" }, { date: "2026-03-02" },
      { savings: [{ ...fund, instrumentId: "usd-fund" }] }, { savings: [{ ...fund, instrumentId: "absent" }] },
      { savings: [], cash: [{ currency: "EUR", amount: 10 }] }]) {
      expect(checkHistoricalClose({ ...close, ...change }, context).ok).toBe(false);
    }
  });

  it("binds the savings ID to trades booked by the closing day and rejects two IDs for a held ticker", () => {
    function instruments(secondDay: string) {
      const orders = ["2026-03-01", secondDay].map((day, index) => {
        const order = twinOrder(day + (index ? "T12:00:00Z" : "T09:00:00Z"), "Buy", "BRICEKSP", 10, 1);
        order.item.instrumentId = index ? "other" : "eur-fund";
        return order;
      });
      const pages = twinPages(orders).map(({ page, response }) => {
        const security = { ...response.instruments.BRICEKSP, type: "MUTUAL_FUND" };
        return { page, response: { ...response, instruments: { "eur-fund": security, other: security } } };
      });
      return parseActivity({ account_id, month: "2026-03", booked_through: "2026-03-31", pages })!.savingsInstruments(date);
    }
    const later = { ...context, savingsInstruments: instruments("2026-03-02") };
    expect(checkHistoricalClose(close, later).ok).toBe(true);
    expect(checkHistoricalClose({ ...close, savings: [{ ...fund, instrumentId: "other" }] }, later).ok).toBe(false);
    expect(checkHistoricalClose(close, { ...context, savingsInstruments: instruments(date) }).ok).toBe(false);
  });

  it("matches held USD and its split and never allows an interim USD deficit", () => {
    const usd = row(3, 5, { ccy: "USD" });
    const both = { ...close, cash: [{ currency: "USD", amount: 5 }] };
    const ctx = { ...context, rows: [...rows, usd], usd_cents: 500 };
    expect(checkHistoricalClose(both, ctx).ok).toBe(true);
    expect(checkHistoricalClose(both, { ...ctx, usd_cents: 501 }).ok).toBe(false);
    expect(checkHistoricalClose({ ...close, savings: [fund, {
      ...fund, currency: "USD", instrumentId: "usd-fund", amount: 5,
    }] }, ctx).ok).toBe(false);
    expect(checkHistoricalClose(both, { ...ctx, rows: [...ctx.rows, row(1, -1, { ccy: "USD" }), row(2, 1, { ccy: "USD" })] }).ok).toBe(false);
  });

  it("rejects later negative combined holdings, oversold units and malformed movements even if the close matches", () => {
    const oversell = { ...buy, type: "Sell", ts: 3, cash_delta: 11, quantity: 11 };
    for (const changes of [
      [row(3, -10), row(4, 10)],
      [oversell, { ...buy, ts: 4, cash_delta: -11, quantity: 11 }],
      [row(3, 0.001), row(4, -0.001)], [row(3, 0, { cash_delta: null })],
      [{ ...buy, ts: 3, price_per_share: 0.99 }, { ...buy, ts: 4, type: "Sell", cash_delta: 10 }],
      [{ ...buy, ts: 3, cash_delta: -9 }, { ...buy, ts: 4, type: "Sell", cash_delta: 9 }],
    ]) expect(checkHistoricalClose(close, { ...context, rows: [...rows, ...changes] }).ok).toBe(false);
  });
});
