import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import type { AccountStatementRow } from "./csv.js";
import { coveredThrough, fileThrough, movementStore, neededFrom, savedMovements, saveMovements, validateMovementMonths, withReading, type MovementList } from "./movement-list.js";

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
  it("adds previously unread history beside a later payment without treating it as a correction", () => {
    const later = row("2026-03-11", 19);
    const first = withReading(new Map(), { rows: [later], from: "2026-03-11", through: "2026-03-31", observedOn: "2026-05-01" }, SINCE, SINCE);
    const older = withReading(first.list, { rows: [MARCH], from: "2026-02-15", through: "2026-03-10", observedOn: "2026-04-01" }, SINCE, first.covered);
    expect(older.outdated).toEqual([]);
    expect([...older.list.values()].map(entry => [entry.rows[0]!.net_amount, entry.changed])).toEqual([[19, undefined], [8, undefined]]);
  });
  it("persists and checks both bounds of the first undated observation", () => {
    const reading = { from: "2026-02-15", through: "2026-03-24", observedFrom: "2026-03-31", undatedUntil: "2026-04-15", rows: [MARCH] };
    const { list, covered } = withReading(new Map(), reading, SINCE, SINCE);
    saveMovements(SCOPE, list, SINCE, covered);
    expect(savedMovements(SCOPE).get(KEY)).toMatchObject({ observedOn: "2026-03-31", observedBy: "2026-04-15" });
    const month = movementStore.read()![0]!;
    expect(() => validateMovementMonths([{ ...month, movements: { [KEY]: { ...month.movements[KEY]!, observedBy: "2026-04-31" } } }])).toThrow();
  });
  it("keeps the latest possible export day through storage, overlapping dates and another undated CSV", () => {
    const period = { from: "2026-02-15", through: "2026-03-24" };
    const first = withReading(new Map(), { ...period, rows: [MARCH], observedOn: "2026-04-02" }, SINCE, SINCE);
    saveMovements(SCOPE, first.list, SINCE, first.covered);
    const legacy = movementStore.read()![0]!;
    expect(legacy.movements[KEY]).not.toHaveProperty("undatedUntil");
    expect(savedMovements(SCOPE).get(KEY)?.changed).toBeUndefined();
    const disputed = withReading(savedMovements(SCOPE), { ...period, rows: [], observedFrom: "2026-03-31", undatedUntil: "2026-06-15" }, SINCE, first.covered);
    saveMovements(SCOPE, disputed.list, SINCE, disputed.covered);
    const month = movementStore.read()![0]!;
    expect(month.movements[KEY]).toMatchObject({ changed: "gone", undatedUntil: "2026-06-15" });
    expect(() => validateMovementMonths([{ ...month, movements: { [KEY]: { ...month.movements[KEY]!, undatedUntil: "2026-02-31" } } }])).toThrow();
    const exportOf = (observedOn: string) => ({ ...period, rows: [MARCH], observedOn });
    let list = savedMovements(SCOPE);
    for (const reading of [exportOf("2026-05-01"), { ...period, rows: [], observedFrom: "2026-03-31", undatedUntil: "2026-06-01" }, exportOf("2026-06-15")]) {
      list = withReading(list, reading, SINCE, first.covered).list;
      expect(list.get(KEY)?.changed).toBeTruthy();
      expect(list.get(KEY)?.undatedUntil).toBe("2026-06-15");
    }
    const fresh = withReading(list, { ...period, rows: [MARCH], observedFrom: "2026-06-16", undatedUntil: "2026-06-18" }, SINCE, first.covered);
    expect(fresh.list.get(KEY)?.changed).toBeUndefined();
    expect(fresh.list.get(KEY)?.undatedUntil).toBeUndefined();
  });
  it("only grows, and names what appears late, is gone or has changed", () => {
    const first = read(new Map(), [MARCH], "2026-02-15", "2026-03-20"), late = row("2026-03-12", 5);
    const second = read(first.list, [MARCH, late], "2026-03-01", "2026-03-20", first.covered);
    expect(second.added).toEqual([late.reference]);
    const third = read(second.list, [late], "2026-03-01", "2026-03-31", second.covered);
    expect(third.list.get(KEY)).toMatchObject({ rows: [{ net_amount: 8 }], changed: "gone" });
    const day = { from: "2026-03-10", through: "2026-03-10" };
    const fourth = withReading(third.list, { ...day, observedOn: "2026-04-03", rows: [{ ...MARCH, net_amount: 9 }] }, SINCE, second.covered);
    expect(fourth.list.get(KEY)).toMatchObject({ rows: [{ net_amount: 8 }], changed: [{ net_amount: 9 }] });
    expect(fourth.list.get(late.reference)).not.toHaveProperty("changed");
    // Shown again as at first, with another rate and price.
    const restored = { ...day, rows: [{ ...MARCH, fx_rate: 1.2, price_per_share: 3 }] };
    expect(withReading(fourth.list, restored, SINCE, fourth.covered).list.get(KEY)?.changed).toBeTruthy();
    expect(withReading(fourth.list, { ...restored, observedOn: "2026-04-04" }, SINCE, fourth.covered).list.get(KEY)?.changed).toBeUndefined();
  });
  it.each([true, false])("retains the observation date after an undated reading (present: %s)", present => {
    const updated = row("2026-03-10", 11);
    let list: MovementList = new Map();
    const observe = (rows: AccountStatementRow[], observedOn?: string) => {
      list = withReading(list, { from: "2026-02-15", through: "2026-03-31", rows, observedOn }, SINCE, SINCE).list;
    };
    observe([MARCH], "2026-04-10");
    observe([updated], "2026-04-20");
    observe(present ? [updated] : []);
    observe([updated], "2026-04-11");
    observe([MARCH], "2026-04-12");
    expect(list.get(KEY)).toMatchObject({ observedOn: "2026-04-20", changed: present ? [{ net_amount: 11 }] : "gone" });
  });
  it("holds a same-day reappearance for review until a later reading confirms it", () => {
    const period = { from: "2026-02-15", through: "2026-03-31", observedOn: "2026-04-20" };
    const original = { ...period, rows: [MARCH] };
    const first = withReading(new Map(), original, SINCE, SINCE);
    const missing = withReading(first.list, { ...period, rows: [] }, SINCE, first.covered);
    saveMovements(SCOPE, missing.list, SINCE, missing.covered);
    const older = withReading(savedMovements(SCOPE), { ...original, observedOn: "2026-04-19" }, SINCE, missing.covered);
    expect(older.list.get(KEY)?.changed).toBe("gone");
    const repeated = withReading(older.list, original, SINCE, missing.covered);
    expect(repeated.list.get(KEY)?.changed).toMatchObject([{ net_amount: 8 }]);
    const confirmed = withReading(repeated.list, { ...original, observedOn: "2026-04-21" }, SINCE, missing.covered);
    expect(confirmed.list.get(KEY)?.changed).toBeUndefined();
  });
  it("preserves a corrected USD cash fund price across saves", () => {
    const sale = row("2026-03-10", 8, { reference: "OR-20260310T090000-SELL-USD-ICSUSSDP-8", broker_reference: "OR-TESTPRSW",
      isin: "IE00B44QSF52", ticker: "ICSUSSDP", type: "Sell", ccy: "USD", quantity: 8 });
    for (const price_per_share of [1, 1.0001]) {
      const { list, covered } = read(savedMovements(SCOPE), [{ ...sale, price_per_share }], "2026-02-15", "2026-03-31");
      saveMovements(SCOPE, list, SINCE, covered);
    }
    const saved = savedMovements(SCOPE).get(sale.reference)!;
    expect(Array.isArray(saved.changed) ? saved.changed : saved.rows).toMatchObject([{ price_per_share: 1.0001 }]);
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
