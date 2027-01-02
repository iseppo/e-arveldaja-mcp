import { expect, it } from "vitest";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { openingFromHistory } from "./cost-comparison.js";
import { parseAccountStatement } from "./csv.js";

const period = { from: "2025-12-01", to: "2025-12-31" };
const first = twinOrder("2025-12-10T10:00:00Z", "Buy", "SAP", 1, 12, 0.07);
const exit = twinOrder("2025-12-11T10:00:00Z", "Sell", "SAP", 1, 13);
const forward = { isin: "DE0007164600", first_day: "2025-12-12", new_shares: 3, old_shares: 1 };
const reverse = { ...forward, first_day: "2025-12-30", new_shares: 1, old_shares: 3 };
function opening(orders: Twin[], splits: (typeof forward)[]) {
  const rows = parseAccountStatement(lightyearStatementCsv(orders.flatMap(t => t.rows)));
  return openingFromHistory({ rows, period }, [], { method: "fifo", reporting_method: "efs_micro_abridged_cost", splits });
}

it("applies split ratios in effective-day order even when the owner lists them newest first", async () => {
  const options = [reverse, forward];
  const calculated = await opening([first], options);
  expect(options).toEqual([reverse, forward]);
  expect(calculated).toEqual(await opening([first], [forward, reverse]));
  expect(calculated.lots).toMatchObject([{ quantity: "1", carrying_cents: 1207 }]);
});

it("does not split a completed round trip when a new holding is open", async () => {
  const next = twinOrder("2025-12-20T13:00:00Z", "Buy", "SAP", 6, 10, 0.05);
  const sale = twinOrder("2025-12-30T00:00:00Z", "Sell", "SAP", 1, 30);
  expect((await opening([exit, first], [reverse])).lots).toEqual([]);
  const result = await opening([sale, next, exit, first], [reverse]);
  expect(result.lots).toMatchObject([{ acquired_on: "2025-12-20", quantity: "1", carrying_cents: 3002 }]);
});

it("still refuses an unrepresentable split of an open position", async () => {
  await expect(opening([first], [reverse])).rejects.toThrow(/fraction of a share/);
});

it("divides what is left after earlier sales, not each earlier order", async () => {
  const [bought, sold, later] = ["Buy", "Sell", "Sell"].map((side, i) => twinOrder(`2025-12-${11 + i}T10:00:00Z`, side as "Buy" | "Sell", "SAP", [4, 1, 1][i]!, 12));
  expect((await opening([bought!, sold!], [reverse])).lots).toMatchObject([{ acquired_on: "2025-12-11", quantity: "1", carrying_cents: 3600 }]);
  // Two shares are two thirds of a new one.
  await expect(opening([bought!, sold!, later!], [reverse])).rejects.toThrow(/fraction of a share/);
  const all = twinOrder("2025-12-31T10:00:00Z", "Sell", "SAP", 1, 36);
  expect((await opening([bought!, sold!, all], [reverse])).lots).toEqual([]);
});
