import { describe, expect, it } from "vitest";
import { lightyearTimestampSeconds, parseAccountStatement, parseCapitalGains } from "./csv.js";

const statement = "Date,Reference,Ticker,ISIN,Type,Quantity,CCY,Price/share,Gross Amount,FX Rate,Fee,Net Amt.,Tax Amt.";
const gains = "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)";

describe("Lightyear CSV row identity and dates", () => {
  it("preserves duplicate rows, quoted newlines and grouped amounts", () => {
    const row = '01/02/2026 10:11:12,"OR-1\ncont",TEST,,Sell,1,EUR,1234,"1,234.00",1,0,1234,0';
    const parsed = parseAccountStatement([statement, row, row].join("\r\n"));
    expect(parsed.map(({ row_index, broker_reference, gross_amount }) => [row_index, broker_reference, gross_amount]))
      .toEqual([[0, "OR-1\ncont", 1234], [1, "OR-1\ncont", 1234]]);
    expect(parsed.map(row => row.reference)).toEqual(Array(2).fill("OR-20260201T101112-SELL-EUR-TEST-1"));
    expect(() => parseAccountStatement(statement + "\n" + row.replace("1,234.00", "12,34"))).toThrow(/numeric/);
  });

  it("normalizes single-digit FIFO dates but keeps the statement timestamp strict", () => {
    const row = '1/2/2026,TEST,"Test,\nInc",,US,0,1,100,110,10';
    expect(parseCapitalGains([gains, row, row].join("\n")).map(({ date, name }) => [date, name]))
      .toEqual([["01/02/2026", "Test,\nInc"], ["01/02/2026", "Test,\nInc"]]);
    expect(lightyearTimestampSeconds("1/2/2026 10:11:12")).toBeNull();
    expect(lightyearTimestampSeconds("01/02/2026 10:11:12")).toBe(Date.UTC(2026, 1, 1, 10, 11, 12) / 1000);
  });

  it.each(["", "29/02/2026", "01/02/2026 24:00:00"])("rejects malformed FIFO date %j", date => {
    expect(() => parseCapitalGains(gains + "\n" + date + ",TEST,Test,,US,0,1,100,110,10")).toThrow(/date/);
    expect(lightyearTimestampSeconds(date)).toBeNull();
  });
});
