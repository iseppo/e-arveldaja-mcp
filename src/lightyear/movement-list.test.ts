import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import type { AccountStatementRow } from "./csv.js";
import { coveredThrough, fileThrough, neededFrom, savedMovements, saveMovements, withReading, type MovementList } from "./movement-list.js";

const SCOPE = { lightyear_account: "ACC1", broker_account: 1120, broker_dimension_id: 5 }, SINCE = "2026-02-28";
const row = (day: string, net: number, more: Partial<AccountStatementRow> = {}): AccountStatementRow => ({ row_index: 0, date: `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)} 09:00:00`, reference: `IN-${day.replaceAll("-", "")}T090000-INTEREST-EUR`, broker_reference: `IN-${net}`,
  ticker: "", isin: "", type: "Interest", quantity: 0, ccy: "EUR", price_per_share: 0, gross_amount: net, fx_rate: 0, fee: 0, net_amount: net, tax_amount: 0, ...more });
const read = (list: MovementList, rows: AccountStatementRow[], from: string, through: string, covered = SINCE) => withReading(list, { rows, from, through }, SINCE, covered);
const MARCH = row("2026-03-10", 8), KEY = MARCH.reference;
beforeEach(freshBooks);
afterEach(forgetBooks);

describe("the list of movements", () => {
  it("knows its days up to the end of a reading that starts two weeks before what was known", () => {
    expect(neededFrom(SINCE)).toBe("2026-02-15");
    expect(read(new Map(), [], "2026-02-15", "2026-03-20").covered).toBe("2026-03-20");
    expect(read(new Map(), [], "2026-02-16", "2026-03-20").covered).toBe(SINCE);
    expect(read(new Map(), [], "2026-01-01", "2026-03-20", "2026-04-01").covered).toBe("2026-04-01");
  });
  it("takes a file as complete a week before its last day, or by the day on which the owner exported it", () => {
    expect(fileThrough("2026-03-31")).toBe("2026-03-24");
    expect(fileThrough("2026-03-31", "2026-04-02")).toBe("2026-03-26");
    expect(fileThrough("2026-03-31", "2026-05-02")).toBe("2026-03-31");
  });
  it("retains unsettled clues outside replay and leaves out what lies long before the start", () => {
    const { list } = read(new Map(), [row("2026-02-14", 1), row("2026-02-20", 2), MARCH, row("2026-03-21", 3)], "2026-01-01", "2026-03-20");
    expect([...list.values()].filter(entry => !entry.pending).map(entry => entry.rows[0]!.net_amount)).toEqual([2, 8]);
    expect([...list.values()].filter(entry => entry.pending).map(entry => entry.rows[0]!.net_amount)).toEqual([3]);
    const settled = read(list, [MARCH], "2026-03-01", "2026-03-31");
    expect([...settled.list.values()].map(entry => entry.rows[0]!.net_amount)).toEqual([2, 8]);
  });
  it("only grows, and names what appears late, is gone or has changed", () => {
    const first = read(new Map(), [MARCH], "2026-02-15", "2026-03-20"), late = row("2026-03-12", 5);
    const second = read(first.list, [MARCH, late], "2026-03-01", "2026-03-20", first.covered);
    expect(second.added).toEqual([late.reference]);
    const third = read(second.list, [late], "2026-03-01", "2026-03-31", second.covered);
    expect(third.list.get(KEY)).toMatchObject({ rows: [{ net_amount: 8 }], changed: "gone" });
    const fourth = read(third.list, [{ ...MARCH, net_amount: 9 }], "2026-03-10", "2026-03-10", second.covered);
    expect(fourth.list.get(KEY)).toMatchObject({ rows: [{ net_amount: 8 }], changed: [{ net_amount: 9 }] });
    expect(fourth.list.get(late.reference)).not.toHaveProperty("changed");
    // Shown again as at first, with another rate and price.
    expect(read(fourth.list, [{ ...MARCH, fx_rate: 1.2, price_per_share: 3 }], "2026-03-10", "2026-03-10").list.get(KEY)).not.toHaveProperty("changed");
  });
  it("keeps both versions when a complete day shows fewer movements sharing a key", () => {
    const twin = { ...MARCH, broker_reference: "IN-other" }, first = read(new Map(), [MARCH], "2026-02-15", "2026-03-20"), second = read(first.list, [MARCH, twin], "2026-02-15", "2026-03-20");
    expect(second.list.get(KEY)).toMatchObject({ count: 2 });
    const reduced = read(second.list, [MARCH], "2026-02-15", "2026-03-20").list.get(KEY);
    expect(reduced).toMatchObject({ count: 1, rows: [{ broker_reference: "IN-8" }, { broker_reference: "IN-other" }], changed: [{ broker_reference: "IN-8" }] });
  });
  it("is saved with everything that an entry needs, for each account by itself", () => {
    const buy = row("2026-03-11", -10.5, { type: "Buy", reference: "OR-20260311T090000-BUY-EUR-SAP-0.1", ticker: "SAP", isin: "DE0007164600", quantity: 0.1, quantity_text: "0.100000000", price_per_share: 100, gross_amount: 10, fee: 0.5, rate_from_amounts: true });
    const { list, covered } = read(new Map(), [MARCH, buy], "2026-02-15", "2026-04-20"), other = { ...SCOPE, lightyear_account: "ACC2" };
    saveMovements(other, list, SINCE, "2026-03-31");
    saveMovements(SCOPE, new Map([...list, [KEY, { ...list.get(KEY)!, changed: "gone" as const }]]), SINCE, covered);
    expect(savedMovements(SCOPE)).toEqual(new Map([[KEY, { ...list.get(KEY)!, changed: "gone" }], [buy.reference, list.get(buy.reference)!]]));
    expect(savedMovements(other)).toEqual(list);
    expect([coveredThrough(SCOPE, SINCE), coveredThrough(other, SINCE), coveredThrough(other, "2026-05-31")]).toEqual(["2026-04-20", "2026-03-31", "2026-05-31"]);
    saveMovements(SCOPE, list, "2026-04-30", "2026-04-30");
    expect(savedMovements(SCOPE)).toEqual(new Map());
  });
});
