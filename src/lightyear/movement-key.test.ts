import { describe, expect, it } from "vitest";
import { useMovementKeys } from "../__fixtures__/lightyear-names.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { twinPages, twinRows } from "../__fixtures__/lightyear-twin.js";
import { parseAccountStatement } from "./csv.js";
import { parseActivity } from "./mcp-activity.js";
import { isMovementKey, keyDay, memberHash } from "./movement-key.js";

useMovementKeys();
const csv = (rows: string[][]) => parseAccountStatement(lightyearStatementCsv(rows));
const KINDS = ["eurbuy", "eurincome", "income", "in", "out", "buy", "sell", "fund"] as const;

describe("the key of a movement", () => {
  it.each(KINDS)("is the same from the CSV and from Lightyear MCP, whatever the account id: %s", kind => {
    const { twin, ref } = movement({ id: 3, at: "2026-03-10T14:30:05Z", kind, usd: 15_000 });
    const [row] = csv(twinRows([twin])), read = (account_id: string) => parseActivity({ account_id, booked_through: "2026-03-31", reconciled: true, month: "2026-03", read_from: "2026-03-01", pages: twinPages([twin]) })!.rows[0]!.reference;
    expect(isMovementKey(row!.reference)).toBe(true);
    expect(keyDay(row!.reference)).toBe("2026-03-10");
    expect(row!.broker_reference).toBe(ref);
    expect([read("acct-example"), read("acct-other")]).toEqual([row!.reference, row!.reference]);
  });
  it("tells the second, the security and the quantity apart, and holds no amount", () => {
    const at = "10/03/2026 14:30:05", order = (time: string, ref: string, ticker: string, quantity: string, amount: string) => [time, ref, ticker, "US0378331005", "Buy", quantity, "USD", "10", amount, "", "0", amount, ""];
    const [one, amount, second, ticker, quantity] = csv([order(at, "OR-A", "AAPL", "1.500", "15"), order(at, "OR-B", "AAPL", "1.5", "16"), order("10/03/2026 14:30:06", "OR-C", "AAPL", "1.5", "15"), order(at, "OR-D", "AMD", "1.5", "15"), order(at, "OR-E", "AAPL", "2", "15")]).map(row => row.reference);
    expect(one).toBe("OR-20260310T143005-BUY-USD-AAPL-1.5");
    expect(amount).toBe(one);
    expect(new Set([one, second, ticker, quantity]).size).toBe(4);
  });
  it("leaves a row that is not well formed with the broker's own reference", () => {
    const [row] = csv([["10/03/2026", "OR-A", "AAPL", "US0378331005", "Buy", "1", "USD", "10", "10", "", "0", "10", ""]]);
    expect(row!.reference).toBe("OR-A");
    expect(isMovementKey("OR-A")).toBe(false);
  });
  it("has a short hash for a journal of a whole month", () => expect(memberHash("OR-20260310T143005-BUY-USD-AAPL-1.5")).toMatch(/^[0-9a-f]{12}$/));
});
