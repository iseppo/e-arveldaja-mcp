import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { parseAccountStatement } from "./csv.js";
import { openingAnomalies } from "./opening-anomalies.js";

const day = "2026-03-10", scope = { broker_account: 1120, broker_dimension_id: 71, lightyear_account: "EXAMPLE" };
const investments = new Set([1550]);
const rows = parseAccountStatement(lightyearStatementCsv([
  ...twinOrder(day + "T10:00:00Z", "Buy", "SAP", 1, 15.07).rows,
  ...twinOrder(day + "T11:00:00Z", "Sell", "SAP", 1, 15).rows,
  ...twinIncome(day + "T12:00:00Z", "Interest", "EUR", 5).rows,
]));
const entry = (id: number, cash: number, document_number = "OR-ABCDEF0123", title = "aktsiad SAP+1") => ({
  ...hand(id, day, posting(1120, cash, 71), posting(1550, -cash)), document_number, title,
});
describe("opening anomaly evidence", () => {
  it("keeps a date mismatch advisory for income posted together with a separately balanced accrual", () => {
    const mixed = {
      ...hand(1, "2026-03-31", posting(1120, 5, 71), posting(8320, -5), posting(1390, 12), posting(8400, -12)),
      document_number: rows[2]!.broker_reference!,
    };
    expect(openingAnomalies(rows, [mixed], scope, investments)).toMatchObject({
      blocking_count: 0, review_count: 1, samples: [{ kind: "date_mismatch", blocking: false }],
    });
    const wrongAmount = { ...hand(3, "2026-03-31", posting(1120, 50, 71), posting(8320, -50), posting(1390, 12), posting(8400, -12)),
      document_number: mixed.document_number };
    expect(openingAnomalies(rows, [wrongAmount], scope, investments)?.blocking_count).toBe(1);
    expect(openingAnomalies([{ ...rows[2]!, ccy: "USD" }], [mixed], scope, investments)?.blocking_count).toBe(1);
    const withheld = { ...hand(2, "2026-03-31", posting(1120, 5, 71), posting(8335, 1), posting(8320, -6)),
      document_number: mixed.document_number };
    expect(openingAnomalies(rows, [withheld], scope, investments)?.blocking_count).toBe(1);
  });
  it("uses the original order to distinguish a misleading savings title from a real sweep", () => {
    const sweep = parseAccountStatement(lightyearStatementCsv(twinOrder(day + "T13:00:00Z", "Buy", "BRICEKSP", 15.07, 1).rows))[0]!;
    const history = [...rows, sweep];
    const wrongTitle = entry(1, 15.07, rows[0]!.broker_reference!, "aktsiad BRICEKSP+15.07");
    const realSweep = entry(2, 15.07, sweep.broker_reference!, "aktsiad SAP+1");
    expect(openingAnomalies(history, [wrongTitle, realSweep], scope, investments)).toMatchObject({
      blocking_count: 1, samples: [{ kind: "reversed_trade", journal_id: 1 }],
    });
  });
  it.each(["", "Lightyear Buy: 0.250000 SAP"])("detects an inverted exact order with title '%s'", title => {
    const history = parseAccountStatement(lightyearStatementCsv(twinOrder(day + "T10:00:00Z", "Buy", "SAP", 0.250000009, 100).rows));
    const ref = "LY:" + history[0]!.broker_reference;
    expect(openingAnomalies(history, [entry(1, 25, ref, title)], scope, investments)?.counts.reversed_trade).toBe(1);
    expect(openingAnomalies(history, [entry(1, -25, ref, title)], scope, investments)).toBeUndefined();
  });
  it.each(["efs_fair_value", "efs_micro_abridged_cost"])("recognizes the generated %s suffix without an original number", method => {
    const trade = entry(1, -15, "", "Lightyear Sell: 1.000000 SAP kasum/kahjum +1 EUR (FIFO) [" + method + "]");
    expect(openingAnomalies(rows, [trade], scope, investments)?.counts.reversed_trade).toBe(1);
  });
  it("finds the opposite cash direction despite a correct buy and a reused unrelated document", () => {
    const report = openingAnomalies(rows, [entry(1, -15.07), entry(2, -15, "LY:OR-ABCDEF0123")], scope, investments);
    expect(report).toMatchObject({ blocking_count: 2, review_count: 0, counts: { reversed_trade: 1, reused_reference: 1 } });
    expect(report?.blocking_journal_ids).toEqual([1, 2]);
    expect(report?.samples).toContainEqual(expect.objectContaining({ kind: "reversed_trade", journal_id: 2, broker_eur: -15 }));
    expect(openingAnomalies([...rows, { ...rows[1]!, type: "Buy" }], [entry(2, -15)], scope, investments)).toBeUndefined();
  });
  it("does not hold summaries, cancellations, funds, transfers, drafts, deletions or a different dimension", () => {
    const journals = [
      entry(1, 15), entry(2, -15, "LY:OR-ABCDEF0123", "Storno"),
      entry(3, -15.07, "LY:MONTH"), entry(4, -15.07, "LY:MONTH"),
      entry(5, -12, "OR-ABCDEF0123", "aktsiad BRICEKSP+12"), entry(6, -15.07),
      { ...entry(7, -15), operation_type: "TRANSACTION" }, { ...entry(8, -15), registered: false },
      { ...entry(9, -15), is_deleted: true }, { ...entry(10, -15), ...hand(10, day, posting(1120, -15), posting(1550, 15)) },
      entry(11, 10, "DD-ABCDEF0123", "Dividend"), entry(12, -2, "DD-ABCDEF0123", "Withholding tax"),
    ];
    expect(openingAnomalies(rows, journals, scope, investments)).toBeUndefined();
  });
  it("allows settlement of a different buy unless the original reference identifies the sale", () => {
    const buy = { ...rows[1]!, type: "Buy" as const, date: "09/03/2026 10:00:00", booked_on: day, broker_reference: "OR-OTHER" };
    const history = [...rows, buy];
    expect(openingAnomalies(history, [entry(1, -15, "", "aktsiad SAP ost")], scope, investments)).toBeUndefined();
    const linked = entry(1, -15, rows[1]!.broker_reference!, "Lightyear Sell: 1.000000 SAP kasum/kahjum +1 EUR (FIFO)");
    expect(openingAnomalies(history, [linked], scope, investments)?.counts.reversed_trade).toBe(1);
  });
  it("separates exact reference date conflicts from possible timing differences and bare adjustments", () => {
    const effective_date = "2026-03-11";
    const events = [
      { ...entry(1, 5, rows[2]!.broker_reference!, "Interest"), effective_date },
      { ...entry(2, 5, "IN-UNKNOWN123", "Interest"), effective_date },
      entry(3, 10, "", "Korrigeerimine"),
    ];
    const report = openingAnomalies(rows, events, scope, investments);
    expect(report).toMatchObject({ blocking_count: 1, review_count: 2, counts: { date_mismatch: 2, unexplained_adjustment: 1 } });
    expect(openingAnomalies(rows.map(row => ({ ...row, booked_on: effective_date })), events.slice(0, 2), scope, investments)).toBeUndefined();
  });
  it("shows a unique EUR trade on another day for review without treating it as proof", () => {
    const events = ["aktsiad SAP müük", "aktsiad SAP -1 @15"].map((title, index) =>
      ({ ...entry(index + 1, 15, "", title), effective_date: "2026-02-10" }));
    expect(openingAnomalies(rows, events, scope, investments)).toMatchObject({
      blocking_count: 0, review_count: 2, counts: { date_mismatch: 2 },
    });
    expect(openingAnomalies([...rows, rows[1]!], events, scope, investments)).toBeUndefined();
  });
  it("lists both sides of every conflict beyond the samples, excluding advisory journals", () => {
    const groups = ["DD-EXAMPLE1", "DD-EXAMPLE2", "DD-EXAMPLE3"].flatMap((doc, i) =>
      [entry(i + 10, 5, doc, "Dividend"), entry(i + 1, 7, doc, "Dividend")]);
    const report = openingAnomalies(rows, [...groups, entry(4, 10, "", "Adjustment")], scope, investments);
    expect(report?.blocking_count).toBe(3);
    expect(report?.blocking_journal_ids).toEqual([1, 2, 3, 10, 11, 12]);
    expect(report?.blocking_journal_ids_omitted).toBeUndefined();
  });
  it("withholds every repeated document group if even one blocking journal is omitted", async () => {
    await assertConstantBoundary("lightyear_blocking_journals", edgeProbes<typeof import("./opening-anomalies.js")>("distinct journals", [
      [49, 1, "inside", { shown: 49, omitted: 0, groups: [2, 47] }],
      [50, 1, "inside", { shown: 50, omitted: 0, groups: [2, 48] }],
      [51, 1, "outside", { shown: 50, omitted: 1, groups: [] }],
    ], (module, count) => {
      const repeats = Array.from({ length: count }, (_, i) => entry(i + 1, 5, i < 2 ? "DD-EXAMPLE1" : "DD-EXAMPLE2", "Dividend"));
      const report = module.openingAnomalies(rows, repeats, scope, investments);
      return { shown: report?.blocking_journal_ids?.length, omitted: report?.blocking_journal_ids_omitted ?? 0,
        groups: report?.reused_references?.map(group => group.journal_ids.length) ?? [] };
    }, "multi"));
  });
  it("bounds each category even for many repeats", () => {
    const repeats = Array.from({ length: 60 }, (_, i) => entry(i + 1, 5, "DD-ABCDEF0123", "Dividend"));
    const report = openingAnomalies(rows, [...repeats, entry(61, 10, "", "Adjustment")], scope, investments);
    expect(report?.counts.reused_reference).toBe(59);
    expect(report?.blocking_journal_ids).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(report?.blocking_journal_ids_omitted).toBe(10);
    expect(report?.samples).toHaveLength(3);
    expect(report?.samples.at(-1)?.kind).toBe("unexplained_adjustment");
  });
});
