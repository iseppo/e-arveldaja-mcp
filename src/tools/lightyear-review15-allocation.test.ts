import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, generate, hand, history, mar, posting, purchaseKey, reading, trials } from "../__fixtures__/lightyear-property-history.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const first = "2026-03-10", sold = "2026-04-15";
const amd = "US0079031078", msft = "US5949181045", sap = "DE0007164600";
const lot = (isin: string, acquired_on: string, carrying_cents: number, quantity = "1") =>
  ({ isin, acquired_on, carrying_cents, quantity, reference: isin + acquired_on });

async function mixed(seed: number, method: string, short: boolean, source: "mcp" | "csv", cents: number, difference: number) {
  // At 1.25 and 1.20 the two statements both give the same cost.
  const second = "2026-03-11", third = "2026-03-12", price = cents / 100;
  const rows = [twinOrder(at(first), "Buy", "AMD", 1, price * 1.25), twinOrder(at(second), "Buy", "AMD", 1, price * 1.20),
    twinOrder(at(third), "Buy", "SAP", 1, 50), twinOrder(at(sold), "Sell", "AMD", 1, (price + 30) * 1.25)];
  const costs = [cents + difference, cents - difference, 5000];
  const journal = hand(8960, mar, ...costs.map(n => posting(1550, n / 100)), posting(1120, -(2 * price + 50)));
  const h = history(seed, price * 245, cents * 2, [{ ...journal, title: "Lightyear March" }]);
  const all = reading(rows, apr, source);
  const own = { 8960: [purchaseKey(first), purchaseKey(second), "OR-20260312T090000-BUY-EUR-SAP-1"] };
  const initial = await h.call({ ...(short ? reading(rows.slice(0, 3), mar, source) : all), cost_basis: { ...basis, method } }, "trades", own);
  expect(initial.created, initial.text).toEqual([]);
  const held = short ? await h.call(all) : initial;
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const lots = [lot(amd, first, cents + difference), lot(amd, second, cents - difference), lot(sap, third, 5000)];
  const sale = await h.call({ ...all, cost_basis: { ...basis, method, as_of: mar, lots } });
  const basisTaken = method === "fifo" ? cents + difference : cents;
  expect(sale.created, sale.text).toHaveLength(1);
  expect(sale.created[0]!.postings).toEqual(expect.arrayContaining([
    posting(1120, price + 30), posting(1550, -basisTaken / 100), posting(8330, (basisTaken - cents - 3000) / 100)]));
  await h.check(2, -5000, (price + 30) * 125, cents + 3000, [cents * 2 - basisTaken, 5000]);
  return sale.created;
}

it("c2: adding SAP cannot hide ambiguous AMD purchase lines", async () => {
  await mixed(1, "fifo", false, "csv", 10000, 204);
});

it("V4: both debits within tolerance of either order still need confirmed lots", async () => {
  await mixed(1, "fifo", true, "mcp", 10000, 1);
});

it.each([
  ["a rare 3", "fifo", 101, 81, 80, false], ["b rare 1", "fifo", 112.5, 90, 101.25, false],
  ["a rare 4", "fifo", 200, 90, 150, true], ["a rare 4", "weighted_average", 200, 90, 150, true],
] as const)("%s: %s waits for both costs even if the total agrees", async (_, method, dollars, price1, price2, two) => {
  const second = "2026-03-23";
  const journal = hand(8960, mar, posting(1550, price1), posting(1550, price2), posting(1120, -price1), posting(1120, -price2));
  const h = history(1, 10000 + dollars * 100, (price1 + price2) * 100, [{ ...journal, title: "Lightyear March" }]);
  const rows = [twinOrder(at(first), "Buy", "AMD", 1, 100), twinOrder(at(second), "Buy", two ? "MSFT" : "AMD", two ? 2 : 1, two ? dollars / 2 : dollars)];
  const own = { 8960: [purchaseKey(first), two ? "OR-20260323T090000-BUY-USD-MSFT-2" : purchaseKey(second)] };
  const saved = await h.call({ ...reading(rows, mar, "csv"), cost_basis: { ...basis, method } }, "trades", own);
  expect(saved.created, saved.text).toEqual([]);
  const all = reading([...rows, twinOrder(at(sold), "Sell", "AMD", 1, 125)]);
  const held = await h.call(all);
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const lots = [lot(amd, first, price1 * 100), lot(two ? msft : amd, second, price2 * 100, two ? "2" : "1")];
  const sale = await h.call({ ...all, cost_basis: { ...basis, method, as_of: mar, lots } });
  expect(sale.created, sale.text).toHaveLength(1);
  expect(sale.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 100), posting(1550, -price1), posting(8330, price1 - 100)]));
  await h.check(2, 0, 12500, 10000, [price2 * 100]);
});

it(`V4: mixed journal holds until reconciliation in short and long windows over ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, source, pick } = generate(seed);
    const method = seed % 3 ? "fifo" : "weighted_average", delta = pick(3, 300);
    const run = (short: boolean) => mixed(seed, method, short, source, cost * 100, delta);
    expect(await run(true)).toEqual(await run(false));
  }
}, 600_000);
