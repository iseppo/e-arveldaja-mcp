import { describe, expect, it } from "vitest";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { parseAccountStatement } from "./csv.js";
import { usdShortfalls } from "./exchange-fees.js";

const at = (time: string, day = "10") => `2026-06-${day}T${time}Z`;
const buy = (time: string, price = 100, day?: string) => twinOrder(at(time, day), "Buy", "AMD", 1, price, 1);
const fund = (time: string, side: "Buy" | "Sell", units: number) => twinOrder(at(time), side, "ICSUSSDP", units, 1);
const exchange = (time: string, usd: number) => twinConversion(at(time), "EUR", usd * 0.8 + 0.3, usd, 0.3);
/** Cents that the cash was short by, for each purchase. */
const short = (start: { usd_cents: number; usd_cash_cents?: number }, ...twins: Twin[]) =>
  [...usdShortfalls(parseAccountStatement(lightyearStatementCsv(twinRows(twins))), start).values()];
const empty = { usd_cents: 0 }, cash = { usd_cents: 20000, usd_cash_cents: 20000 };

describe("the USD cash before a purchase", () => {
  it("is short exactly when no movement brought the dollars", () => {
    expect(short(empty, buy("10:00:00"))).toEqual([10100]);
    expect(short(empty, exchange("10:00:00", 101), buy("10:00:00"))).toEqual([]);
    expect(short(cash, buy("10:00:00"))).toEqual([]);
    expect(short(cash, exchange("09:00:00", 1), buy("10:00:00", 200))).toEqual([]);
    expect(short(cash, buy("10:00:00", 199.01))).toEqual([1]);
  });

  it("does not count dollars in the cash fund until they are sold", () => {
    expect(short(cash, fund("09:00:00", "Buy", 200), buy("10:00:00"))).toEqual([10100]);
    expect(short(cash, fund("09:00:00", "Buy", 200), fund("10:00:00", "Sell", 101), buy("10:00:00"))).toEqual([]);
    expect(short({ usd_cents: 20000, usd_cash_cents: 5000 }, buy("10:00:00"))).toEqual([5100]);
  });

  it("loses the whole amount, fee included, when dollars are exchanged back", () => {
    const back = twinConversion(at("09:00:00"), "USD", 99, 78.9, 0.35);
    expect(short(cash, back, buy("10:00:00"))).toEqual([]);
    expect(short(cash, back, buy("10:00:00", 100.01))).toEqual([1]);
  });

  it("is not known without a proven opening, until nothing is left at all", () => {
    const unknown = { usd_cents: 20000 };
    expect(short(unknown, fund("09:00:00", "Buy", 200), buy("10:00:00"))).toEqual([]);
    expect(short(unknown, twinConversion(at("09:00:00"), "USD", 200, 160), buy("10:00:00"))).toEqual([10100]);
  });

  it("is not known after a shortage either, so one missing exchange does not hold later purchases", () => {
    expect(short(empty, buy("10:00:00"), buy("11:00:00", 50))).toEqual([10100]);
  });

  it("counts income of the same day, but not of a later one", () => {
    const interest = (day: string) => twinIncome(at("09:00:00", day), "Interest", "USD", 2);
    expect(short({ usd_cents: 9900, usd_cash_cents: 9900 }, buy("08:00:00"), interest("10"))).toEqual([]);
    expect(short({ usd_cents: 9900, usd_cash_cents: 9900 }, buy("10:00:00"), interest("11"))).toEqual([200]);
  });

  it("counts a fund sale that is recorded a second after the order, and no later one", () => {
    expect(short(empty, buy("10:00:00"), fund("10:00:01", "Sell", 101))).toEqual([]);
    expect(short(empty, buy("10:00:00"), fund("10:00:02", "Sell", 101))).toEqual([10100]);
  });

  it("is not known when a movement has no valid day", () => {
    const rows = parseAccountStatement(lightyearStatementCsv(twinRows([buy("10:00:00"), buy("11:00:00")])));
    const undated = [rows[0]!, { ...rows[1]!, date: "10/13/2026 11:00:00" }];
    for (const start of [empty, cash]) expect(usdShortfalls(undated, start)).toEqual(new Map());
  });

  it("ignores movements in other currencies", () => {
    expect(short(empty, twinDeposit(at("09:00:00"), 500), buy("10:00:00"))).toEqual([10100]);
    expect(short(empty, twinDeposit(at("09:00:00"), 101, "USD"), buy("10:00:00"))).toEqual([]);
  });
});
