import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, generate, hand, history, mar, monthly, posting, purchaseKey, reading, trials } from "../__fixtures__/lightyear-property-history.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const sale = "2026-04-15";
function order(day: string, ticker: "AMD" | "SAP" | "MSFT", price: number, sell = false) {
  const twin = twinOrder(at(day), sell ? "Sell" : "Buy", ticker, 1, price);
  twin.rows[0]![1] = sell ? "OR-7ITK1AJ4OP" : ticker === "MSFT" ? "OR-G8JMP3QT52" : "OR-9SLK3PQ7RT";
  return twin;
}

async function combined(method: string, day: string, id: number, cost: number, other: number, proceeds: number, short: boolean, usd: boolean, source: "csv" | "mcp", seed = 0) {
  const ticker = usd ? "AMD" : "SAP", dimension = usd ? undefined : 33, amount = (euros: number) => usd ? euros * 1.25 : euros;
  const entry = { ...hand(id, mar, posting(1550, cost + other), posting(1120, -cost, dimension), usd ? posting(1020, -other, 71) : posting(1120, -other, 34)),
    title: "Lightyear " + ticker + " and another broker's fund" };
  const h = history(seed, usd ? amount(cost) * 100 : 0, usd ? cost * 100 : 0, [entry], dimension);
  const rows = [order(day, ticker, amount(cost)), order(sale, ticker, amount(proceeds), true)];
  const all = () => reading(rows, apr, source);
  const assigned = await h.call({ ...(short ? reading(rows.slice(0, 1), mar, "csv") : all()), cost_basis: { ...basis, method } },
    "trades", { [id]: [purchaseKey(day).replace("USD-AMD", usd ? "USD-AMD" : "EUR-SAP")] });
  expect(assigned.created, assigned.text).toEqual([]);
  const held = short ? await h.call(all()) : assigned;
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  expect(held.text).toContain(String(id));
  const lots = [{ isin: usd ? "US0079031078" : "DE0007164600", acquired_on: day, quantity: "1", carrying_cents: cost * 100, reference: "OR-9SLK3PQ7RT" }];
  const sold = await h.call({ ...all(), cost_basis: { ...basis, as_of: mar, method, lots } });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, proceeds, dimension), posting(1550, -cost), posting(8330, cost - proceeds)]));
  expect((await h.call(all())).created).toHaveLength(0);
  await h.check(2, usd ? 0 : (proceeds - cost) * 100, usd ? amount(proceeds) * 100 : 0, usd ? proceeds * 100 : 0, [], undefined, other * 100);
  return sold.created;
}

for (const method of ["fifo", "weighted_average"]) {
  it("a1: other broker on another dimension, one reading " + method, () =>
    combined(method, "2026-03-10", 8961, 100, 50, 120, false, false, "mcp"));
  it("b1: one debit across broker dimensions, successive CSV readings " + method, () =>
    combined(method, "2026-03-10", 8960, 150, 170, 200, true, false, "csv"));
  it("c1: one debit shared with a bank-funded purchase, CSV then MCP " + method, () =>
    combined(method, "2026-03-03", 8200, 80, 60, 96, true, true, "mcp"));
}

it(`X1: a sale leaves the other broker's cost untouched across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { day, cost, pick, source } = generate(seed), date = day(3), other = pick(1, 200), proceeds = cost + pick(1, 40);
    const run = (short: boolean) => combined(seed % 4 < 2 ? "fifo" : "weighted_average", date, 8961, cost, other, proceeds, short, seed % 8 < 4, source, seed);
    expect(await run(true)).toEqual(await run(false));
  }
}, 600_000);

it.each([80, 80.8, 90, 90.9, 80.02, 80.03])("X1: a hand debit of €%s must fit the broker or ECB amount, with or without the fee", async debit => {
  const day = "2026-03-10", purchase = twinOrder(at(day), "Buy", "AMD", 1, 100, 1);
  purchase.rows[0]![1] = "OR-9SLK3PQ7RT";
  const fee = debit === 90.9 || debit === 80.8 ? 0 : .8;
  const difference = Number((90.9 - debit - fee).toFixed(2));
  const h = history(1, 10100, 9090, [hand(8961, mar, posting(1550, debit), posting(1120, -90.9),
    ...fee ? [posting(8335, fee)] : [], ...difference ? [posting(8500, difference)] : [])]);
  const args = reading([purchase, order(sale, "AMD", 120, true)]);
  const result = await h.call({ ...args, cost_basis: basis }, "trades", { 8961: [purchaseKey(day)] });
  if (debit === 80.03) {
    expect(result.created, result.text).toEqual([]);
    expect(result.text).toMatch(/confirm.*lots/i);
    const lots = [{ isin: "US0079031078", acquired_on: day, quantity: "1", carrying_cents: 8003, reference: "OR-9SLK3PQ7RT" }];
    expect((await h.call({ ...args, cost_basis: { ...basis, as_of: mar, lots } })).created[0]?.postings).toContainEqual(posting(1550, -debit));
  } else expect(result.created[0]?.postings, result.text).toContainEqual(posting(1550, -debit));
});

it.each([true, false])("a minor 1: AMD adjustment leaves the MSFT cost intact (monthly sale %s)", async summary => {
  const day = "2026-03-10", h = history(1, 20000, 18000);
  const rows = [order(day, "AMD", 100), order("2026-03-12", "MSFT", 100)];
  const initial = await h.call({ ...monthly("2026-03", rows), cost_basis: basis });
  expect(initial.created, initial.text).toHaveLength(1);
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD" });
  await h.call(monthly("2026-03", rows), "trades", { 8961: [purchaseKey(day)] });
  rows.push(order(sale, "MSFT", 120, true));
  const sold = await h.call(summary ? monthly("2026-04", rows) : reading(rows));
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -80), posting(8330, -16)]));
});

it("b minor 5: unchanged sale at zero cost allows the next sale", async () => {
  const h = history(1, 0, 0), rows = [order("2026-03-10", "AMD", 100, true)];
  const lots = [{ isin: "US0079031078", acquired_on: "2026-02-01", quantity: "2", carrying_cents: 0, reference: "OR-8AQU7LLUHW" }];
  const initial = await h.call({ ...reading(rows, mar, "csv"), cost_basis: { ...basis, lots } });
  expect(initial.created, initial.text).toHaveLength(1);
  rows.push(order(sale, "AMD", 120, true));
  const sold = await h.call(reading(rows));
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(8330, -96)]));
});
