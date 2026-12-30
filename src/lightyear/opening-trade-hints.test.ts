import { describe, expect, it } from "vitest";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { parseLightyearRowsForTest } from "../__fixtures__/lightyear-rows.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";
import type { AccountStatementRow } from "./csv.js";
import { openingTradeHints } from "./opening-trade-hints.js";

const scope = { broker_account: 1020, broker_dimension_id: 71, lightyear_account: "TEST" };
const investments = new Set([1550]);
const day = "2026-03-10", at = day + "T10:00:00Z";
const buy = { ...parseLightyearRowsForTest(twinOrder(at, "Buy", "SAP", 1.25, 100, 1).rows)[0]!, quantity_text: "1.250000000" };
const sale = parseLightyearRowsForTest(twinOrder(day + "T11:00:00Z", "Sell", "SAP", 3, 80, 1).rows)[0]!;
const purchase = { ...hand(9010, day, posting(1020, -126, 71), posting(1550, 125), posting(8335, 1)),
  title: "aktsiad SAP +1.25 @100.00", document_number: null };
const disposal = { ...hand(9011, day, posting(1020, 239, 71), posting(1550, -220), posting(8330, -19)),
  title: "Aktsiad SAP -3 @80", document_number: "" };
const hints = (rows: AccountStatementRow[], journals: Journal[]) => openingTradeHints(rows, journals, scope, investments);

describe("manual trade suggestions in the opening review", () => {
  it("uses the signed cash including fees and tolerates trailing quantity zeros", () => {
    expect(hints([buy, sale], [disposal, purchase])).toEqual(new Map([[buy.reference, 9010], [sale.reference, 9011]]));
  });

  it("suppresses duplicate matching rows, journals and conflicting identities", () => {
    expect(hints([buy, { ...buy, reference: "another" }], [purchase]).size).toBe(0);
    expect(hints([buy], [purchase, { ...purchase, id: 9012 }]).size).toBe(0);
    expect(hints([buy, { ...sale, reference: buy.reference }], [purchase]).size).toBe(0);
    expect(hints([buy], [purchase, { ...disposal, id: purchase.id }]).size).toBe(0);
  });

  it("requires a manual registered EUR entry with the matching day, ticker, side and quantity", () => {
    const changes: Partial<Journal>[] = [
      { registered: false }, { is_deleted: true }, { operation_type: "TRANSACTION" }, { document_number: "EXTERNAL" },
      { effective_date: "2026-03-11" }, { cl_currencies_id: "USD" }, { title: "aktsiad SAPX +1.25 @100" },
      { title: "aktsiad SAP -1.25 @100" }, { title: "aktsiad SAP +1.250000001 @100" }, { title: "SAP +1.25" },
    ];
    for (const change of changes) expect(hints([buy], [{ ...purchase, ...change }]).size, JSON.stringify(change)).toBe(0);
    for (const change of [{ ccy: "USD" }, { gross_amount: 125.99 }, { quantity_text: "1.25000000000000001" }]) {
      expect(hints([{ ...buy, ...change }], [purchase]).size).toBe(0);
    }
    expect(hints([{ ...buy, ticker: "BRICEKSP" }], [{ ...purchase, title: "aktsiad BRICEKSP +1.25 @100" }]).size).toBe(0);
  });

  it("requires a single exact broker leg and a live opposite investment leg", () => {
    for (const postings of [
      [posting(1020, -126, 72), posting(1550, 126)],
      [posting(1020, -126, 71), posting(1020, 126, 72)],
      [posting(1020, -126, 71), posting(1020, 1, 72), posting(1550, 125)],
      [posting(1020, -126, 71), posting(1550, 100), posting(1550, 26)],
      [posting(1020, -126, 71), posting(8330, 126)],
      [posting(1020, -126, 71), posting(1550, -1), posting(8335, 127)],
      [posting(1020, 126, 71), posting(1550, -126)],
      [posting(1020, -126, 71), posting(1550, 125)],
      [posting(1020, -126, 71), { ...posting(1550, 126), is_deleted: true }],
      [posting(1020, -126, 71), { ...posting(1550, 126), cl_currencies_id: "USD" }],
      [posting(1020, -125, 71), posting(1020, -1, 71), posting(1550, 126)],
    ]) {
      const journal = { ...hand(9010, day, ...postings), title: purchase.title, document_number: null };
      expect(hints([buy], [journal]).size, JSON.stringify(postings)).toBe(0);
    }
  });
});
