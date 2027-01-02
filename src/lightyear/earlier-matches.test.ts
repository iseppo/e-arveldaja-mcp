import { describe, expect, it, vi } from "vitest";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";
import { parseAccountStatement } from "./csv.js";
import { earlierMatches } from "./earlier-matches.js";
import { earlierTrades } from "./earlier-records.js";
import { movements } from "./movements.js";

vi.mock("./earlier-records.js", async () => ({
  ...await vi.importActual<typeof import("./earlier-records.js")>("./earlier-records.js"),
  earlierPool: () => [], earlierTrades: vi.fn(() => []),
}));

const day = "2026-03-10", ref = "OR-TESTABCDE1";
const scope = { broker_account: 1120, broker_dimension_id: 71, lightyear_account: "EXAMPLE" };
const journal = {
  ...hand(1, day, posting(1120, -25, 71), posting(1550, 25)),
  title: "Lightyear Buy: 0.250000 SAP", document_number: "LY:" + ref,
};
function order(quantity = 0.250000009, reference = "OR-MCP-LOCAL", type: "Buy" | "Sell" = "Buy", time = "10:00:00") {
  const [row] = twinOrder(day + "T" + time + "Z", type, "SAP", quantity, 100).rows;
  row![1] = reference;
  return row!;
}
function match(journals: Journal[], rows = [order()], unread: Journal[] = []) {
  const earlier = parseAccountStatement(lightyearStatementCsv(rows));
  return [...earlierMatches({ scope, earlier, known: movements(earlier), journals, unread, investments: new Set([1550]),
    expenses: new Set([8335]), income: new Set([8330]) },
    new Map(journals.map(j => [j.id!, j]))).values()];
}

describe("legacy six-place trade titles", () => {
  it.each(["efs_micro_abridged_cost", "efs_fair_value"])("checks a nonzero fee against the stated %s method", method => {
    const rows = twinOrder(day + "T10:00:00Z", "Buy", "SAP", 0.250000009, 100, 1).rows;
    rows[0]![1] = ref;
    const title = journal.title + " [" + method + "]";
    const capitalized = hand(1, day, posting(1120, -26, 71), posting(1550, 26));
    const expensed = hand(1, day, posting(1120, -26, 71), posting(1550, 25), posting(8335, 1));
    for (const entry of [capitalized, expensed]) {
      const valid = method === "efs_micro_abridged_cost" ? entry === capitalized : entry === expensed;
      expect(match([{ ...journal, title, postings: entry.postings }], rows)).toEqual(valid ? [[1]] : []);
    }
  });

  it("uses the printed precision with either the CSV reference or an unambiguous local activity name", () => {
    expect(match([journal])).toEqual([[1]]);
    expect(match([journal], [order(0.249999546, ref)])).toEqual([[1]]);
    const sale = { ...hand(2, day, posting(1120, 25, 71), posting(1550, -26), posting(8335, 1)),
      document_number: ref, title: "Lightyear Sell: 0.250000 SAP kasum/kahjum -1 EUR" };
    expect(match([sale], [order(0.249999546, ref, "Sell")])).toEqual([[2]]);
    const bank = hand(2, day, posting(1120, 25, 71), posting(1550, -26), posting(1020, 1));
    expect(match([{ ...sale, postings: bank.postings }], [order(0.249999546, ref, "Sell")])).toEqual([]);
    for (const suffix of ["+1 EUR", "-1 USD", "-1 EUR NVDA", "-1.0x EUR"]) {
      expect(match([{ ...sale, title: sale.title.replace("-1 EUR", suffix) }], [order(0.249999546, ref, "Sell")])).toEqual([]);
    }
  });

  it("does not choose between rounded candidates, even when one happens to be exact", () => {
    for (const q of [0.25, 0.249999546]) {
      expect(match([journal], [order(), order(q, "OR-MCP-OTHER", "Buy", "11:00:00")])).toEqual([]);
    }
    expect(match([journal], [order(0.250000501)])).toEqual([]);
  });

  it("rejects fractional cents and unknown result sides before canonicalizing postings", () => {
    const fractional = hand(1, day, posting(1120, -25.001, 71), posting(1550, 25.001));
    expect(match([{ ...journal, postings: fractional.postings }])).toEqual([]);
    const gain = { ...hand(2, day, posting(1120, 25, 71), posting(1550, -24), posting(8330, -1)),
      document_number: ref, title: "Lightyear Sell: 0.250000 SAP kasum/kahjum +1 EUR" };
    const rows = [order(0.249999546, ref, "Sell")];
    expect(match([gain], rows)).toEqual([[2]]);
    Object.assign(gain.postings![2]!, { type: "?" });
    expect(match([gain], rows)).toEqual([]);
  });

  it.each(["Buy", "Sell"] as const)("accepts an exact quantity only with the shares on an investment account: %s", type => {
    const side = type === "Buy" ? 1 : -1, title = `Lightyear ${type}: 0.250000 SAP`;
    for (const account of [1550, 8335]) {
      const entry = { ...hand(1, day, posting(1120, -25 * side, 71), posting(account, 25 * side)), title, document_number: ref };
      for (const quantity of [0.25, 0.250000009]) {
        const sale = type === "Sell" && quantity !== 0.25; // A rounded sale also needs its printed result.
        expect(match([entry], [order(quantity, ref, type)]), `${account} ${quantity}`).toEqual(account === 1550 && !sale ? [[1]] : []);
      }
    }
    const reversed = { ...hand(1, day, posting(1120, -25 * side, 71), posting(1550, -25 * side), posting(8335, 50 * side)), title, document_number: ref };
    expect(match([reversed], [order(0.25, ref, type)])).toEqual([]);
  });

  it("accepts an exact quantity only with the whole cost on the investment account, apart from the fee", () => {
    const title = "Lightyear Buy: 0.250000 SAP", rows = (fee: number) => {
      const [row] = twinOrder(day + "T10:00:00Z", "Buy", "SAP", 0.25, 100, fee).rows;
      row![1] = ref;
      return [row!];
    };
    const booked = (fee: number, ...lines: ReturnType<typeof posting>[]) => match([{ ...hand(1, day, posting(1120, -25 - fee, 71), ...lines), title, document_number: ref }], rows(fee));
    expect(booked(0, posting(1550, 25))).toEqual([[1]]);
    expect(booked(1, posting(1550, 26))).toEqual([[1]]);
    expect(booked(1, posting(1550, 25), posting(8335, 1))).toEqual([[1]]);
    expect(booked(0, posting(1550, 1), posting(8335, 24))).toEqual([]);
    expect(booked(0, posting(1550, 1), posting(8335, 24), posting(1020, 25), posting(2110, -25))).toEqual([]);
    expect(booked(1, posting(1550, 24), posting(8335, 2))).toEqual([]);
    expect(booked(0, posting(1020, 25))).toEqual([]);
  });

  it("requires a unique original order reference with no contradictory saved order", () => {
    const duplicate = { ...journal, id: 2, document_number: ref };
    expect(match([journal, duplicate])).toEqual([]);
    expect(match([journal], undefined, [duplicate])).toEqual([]);
    expect(match([journal], [order(0.25000001, "OR-OTHERSALE1")])).toEqual([]);
    expect(match([journal, { ...duplicate, document_number: "LY:OR-OTHERSALE1" }])).toEqual([]);
    vi.mocked(earlierTrades).mockReturnValueOnce([{ journal_id: 1, date: day, kind: "Buy", reference: "OR-OTHERSALE1" }]);
    expect(match([journal])).toEqual([]);
  });

  it("requires the same day, side, ticker, signed cash, dimension and investment counterpart", () => {
    for (const change of [
      { registered: false }, { is_deleted: true }, { effective_date: "2026-03-11" },
      { document_number: "LY:OR-MCP-LOCAL" }, { document_number: "" }, { title: "aktsiad SAP +0.250000 @100" },
      { title: journal.title.replace("Buy", "Sell") }, { title: journal.title.replace("SAP", "AMD") },
      { title: journal.title.replace("250000", "25000") },
      { title: journal.title + " NVDA" },
      hand(1, day, posting(1120, -25, 71), posting(1550, 25), posting(8335, 1), posting(8330, -1)),
      hand(1, day, posting(1120, -25, 72), posting(1550, 25)),
      hand(1, day, posting(1120, -25, 71), posting(8335, 25)),
      hand(1, day, posting(1120, 25, 71), posting(1550, -25)),
      hand(1, day, posting(1120, -25.01, 71), posting(1550, 25.01)),
    ]) {
      const changed = "postings" in change ? { ...journal, postings: change.postings } : { ...journal, ...change };
      expect(match([changed]), JSON.stringify(change)).toEqual([]);
    }
  });
});
