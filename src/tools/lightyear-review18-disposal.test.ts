import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, generate, hand, history, mar, monthly, posting, order, reading, trials } from "../__fixtures__/lightyear-property-history.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";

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

const day = "2026-03-10", sale = "2026-04-15";
async function disposal(seed: number, method: string, cost: number, other: number, first: number, source: "csv" | "mcp", short = true) {
  const id = source === "csv" ? 8960 : 8961;
  const h = history(seed, 0, 0, [
    { ...hand(8809, "2026-01-30", posting(1120, cost * 2, 33), posting(1120, other, 34), posting(1020, -cost * 2 - other, 71)), operation_type: "TRANSACTION" },
    { ...hand(8810, "2026-02-20", posting(1550, cost * 2), posting(1120, -cost * 2, 33)), title: "Lightyear SAP 2" },
    { ...hand(8811, "2026-02-19", posting(1550, other), posting(1120, -other, 34)), title: "Other MSFT" },
    { ...hand(id, mar, posting(1550, -cost - other), posting(1120, first, 33), posting(1120, 70, 34), posting(8330, cost + other - first - 70)),
      title: "Lightyear SAP and another broker's MSFT" },
  ], 33);
  const rows = [order(day, "SAP", first, "Sell"), order(sale, "SAP", cost + 30, "Sell")];
  rows[0]!.rows[0]![1] = "OR-9SLK3PQ7RT";
  rows[1]!.rows[0]![1] = "OR-A647HKFW84";
  const lot = { isin: "DE0007164600", acquired_on: "2026-02-20", quantity: "2", carrying_cents: cost * 200, reference: "OR-ABCDEF1234" };
  const full = reading(rows, apr, source);
  const before = await h.call({ ...(short ? reading(rows.slice(0, 1), mar, "csv") : full), cost_basis: { ...basis, method, lots: [lot] } },
    "trades", { [id]: ["OR-20260310T090000-SELL-EUR-SAP-1"] });
  expect(before.created, before.text).toEqual([]);
  const held = short ? await h.call(full) : before;
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const sold = await h.call({ ...full, cost_basis: { ...basis, method, as_of: mar, lots: [{ ...lot, quantity: "1", carrying_cents: cost * 100 }] } });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, cost + 30, 33), posting(1550, -cost), posting(8330, -30)]));
  expect((await h.call(full)).created).toHaveLength(0);
  await h.check(5, (first + cost + 30) * 100, 0, 0, []);
  return sold.created;
}

for (const method of ["fifo", "weighted_average"]) {
  it("a1: a second broker's disposal leaves the SAP cost unknown " + method, () => disposal(1, method, 100, 60, 120, "mcp"));
  it("b3: combined disposal across dimensions needs reconciled lots " + method, () => disposal(1, method, 100, 50, 130, "csv"));
}

async function convert(seed: number, source: "csv" | "mcp", cost: number, short = false) {
  const c = twinConversion(at(day), "USD", 100, 89.69, .35);
  for (const row of c.rows) row[1] = "CN-9SLK3PQ7RT";
  const buy = twinOrder(at("2026-03-20"), "Buy", "MSFT", .1, 400);
  buy.rows[0]![1] = "OR-9SLK3PQ7RT";
  const key = "CN-20260310T090000-CONVERSION-USD-EUR";
  const fee = { ...hand(8961, day, posting(8335, .32), posting(1120, -.32)), title: "Lightyear USD conversion fee" };
  const gain = Number((90.01 - cost).toFixed(2));
  const h = history(seed, 20000, cost * 200, [fee]);
  const full = { ...reading([c, buy], mar, source), cost_basis: basis };
  const first = await h.call(short ? { ...reading([c], day, source), cost_basis: basis } : full, "trades", { 8961: [key] });
  expect(first.created, first.text).toEqual([]);
  const held = short ? await h.call(full) : first;
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/conversion.*exchange result/i);
  h.ledger().set(8962, { ...hand(8962, day, posting(1120, gain), posting(8500, -gain)), title: "Lightyear conversion gain" });
  const result = await h.call(full, "trades", { 8962: [key] });
  expect(result.created, result.text).toHaveLength(1);
  expect(result.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 32), posting(1120, -cost * .4)]));
  expect((await h.call(full)).created).toHaveLength(0);
  await h.check(3, 8969, 6000, cost * 60, [3200]);
  return result.created;
}

it.each(["csv", "mcp"] as const)("b4: fee alone cannot prove USD to EUR conversion %s", async source => { await convert(1, source, 80); });

it(`Y3: a partial sale never uses another disposal across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed), other = pick(1, 60), first = cost + pick(1, 50);
    const run = (short: boolean) => disposal(seed, seed % 4 < 2 ? "fifo" : "weighted_average", cost, other, first, source, short);
    expect(await run(true)).toEqual(await run(false));
  }
}, 300_000);

it(`Y4: the USD relief follows the whole exchange across ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { source, pick } = generate(seed), cost = pick(13, 9) * 5;
    expect(await convert(seed, source, cost, true)).toEqual(await convert(seed, source, cost));
  }
}, 300_000);

it("a minor 1: a corrected monthly purchase and sale do not hold another security", async () => {
  const h = history(1, 30000, 27000);
  const rows = [twinOrder(at(day), "Buy", "AMD", 2, 100), twinOrder(at("2026-03-12"), "Buy", "MSFT", 1, 100),
    order("2026-03-16", "AMD", 120, "Sell"), twinOrder(at(sale), "Sell", "MSFT", 1, 120)];
  rows.forEach((row, i) => row.rows[0]![1] = "OR-9SLK3PQ7R" + i);
  const first = await h.call({ ...monthly("2026-03", rows), cost_basis: basis });
  expect(first.created).toHaveLength(1);
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD 10.03" });
  await h.call(monthly("2026-03", rows), "trades", { 8961: ["OR-20260310T090000-BUY-USD-AMD-2"] });
  const sold = await h.call(reading(rows));
  expect(sold.created[0]?.postings, sold.text).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -80), posting(8330, -16)]));
});

it.each([81, 80])("a minor 4: a replaced withholding entry still proves the net receipt at gross EUR %i", async gross => {
  const key = "IN-20260310T090000-DIVIDEND-USD-AMD";
  const principal = { ...hand(8960, day, posting(1120, gross), posting(8320, -gross)), title: "Lightyear AMD gross" };
  const tax = { ...hand(8961, day, posting(8610, gross * .15), posting(1120, -gross * .15)), title: "Lightyear AMD withholding" };
  const h = history(1, 0, 0, [principal, tax]);
  const rows = [twinIncome(at(day), "Dividend", "USD", 100, 15)];
  rows[0]!.rows[0]![1] = "IN-3LFD2KS7TR";
  const args = reading(rows, mar, "csv");
  expect((await h.call(args, "distributions", { 8960: [key], 8961: [key] })).dry.duplicates_skipped).toBe(1);
  h.ledger().delete(8961);
  expect((await h.call(args, "distributions")).dry.duplicates_skipped).toBe(0);
  h.ledger().set(8962, { ...tax, id: 8962, document_number: "K-8962" });
  const fixed = await h.call(args, "distributions", { 8960: [key], 8962: [key] });
  expect(fixed.dry.duplicates_skipped, fixed.text).toBe(1);
  const buy = order(sale, "AMD", 40);
  buy.rows[0]![1] = "OR-9SLK3PQ7RT";
  const done = await h.call({ ...reading([...rows, buy]), cost_basis: basis });
  expect(done.created[0]?.postings, done.text).toContainEqual(posting(1120, -gross * 40 / 100));
  await h.check(3, 0, 4500, gross * 45, [3200]);
});

it.each(["csv", "mcp"] as const)("Y4: a partial USD withdrawal needs the full relief %s", async source => {
  const j = { ...hand(8960, day, posting(1020, 40, 71), posting(1120, -40)), title: "Lightyear USD withdrawal, first part" };
  const h = history(1, 20000, 16000, [j]);
  const w = twinDeposit(at(day), -100, "USD"), buy = order(sale, "AMD", 40);
  w.rows[0]![1] = "WL-9SLK3PQ7RT";
  buy.rows[0]![1] = "OR-9SLK3PQ7RT";
  const args = { ...reading([w, buy], apr, source), cost_basis: basis }, key = "WL-20260310T090000-WITHDRAWAL-USD";
  const first = await h.call(args, "trades", { 8960: [key] });
  expect(first.created, first.text).toEqual([]);
  h.ledger().set(8962, { ...j, id: 8962, document_number: "K-8962", title: "Lightyear USD withdrawal, second part" });
  const result = await h.call(args, "trades", { 8962: [key] });
  expect(result.created[0]?.postings, result.text).toEqual([posting(1550, 32), posting(1120, -32)]);
  await h.check(3, 0, 6000, 4800, [3200]);
});

for (const changed of [false, true]) it.each(["csv", "mcp"] as const)("Y4: a direct deposit needs a bank credit %s, corrected " + changed, async source => {
  const j = { ...hand(8960, day, posting(1120, 1), posting(8500, -1)), title: "Lightyear USD transfer" };
  const h = history(1, 0, 0, [j]);
  const deposit = twinDeposit(at(day), 100, "USD"), buy = order(sale, "AMD", 40);
  deposit.rows[0]![1] = "DT-9SLK3PQ7RT";
  buy.rows[0]![1] = "OR-9SLK3PQ7RT";
  const args = { ...reading([deposit, buy], apr, source), cost_basis: basis }, own = { 8960: ["DT-20260310T090000-DEPOSIT-USD"] };
  if (changed) {
    const old = twinDeposit(at(day), 90, "USD");
    old.rows[0]![1] = deposit.rows[0]![1]!;
    await h.call(reading([old], mar, source));
  }
  const first = await h.call(args, "trades", own);
  expect(first.created, first.text).toEqual([]);
  expect(first.text).toMatch(/bank/i);
  h.ledger().set(8960, { ...j, postings: hand(8960, day, posting(1120, 90), posting(1020, -90, 71)).postings });
  const result = await h.call(args, "trades", own);
  expect(result.created[0]?.postings, result.text).toEqual(expect.arrayContaining([posting(1550, 32), posting(8500, 4), posting(1120, -36)]));
  await h.check(2, 0, 6000, 5400, [3200]);
});

it.each(["csv", "mcp"] as const)("Y4: buying USD needs the correct fee %s", async source => {
  const j = { ...hand(8960, day, posting(8335, .16), posting(1120, -.16)), title: "Lightyear conversion fee" };
  const h = history(1, 0, 0, [j]), c = twinConversion(at(day), "EUR", 90.32, 100, .32), buy = order(sale, "AMD", 40);
  for (const row of c.rows) row[1] = "CN-9SLK3PQ7RT";
  buy.rows[0]![1] = "OR-9SLK3PQ7RT";
  const args = { ...reading([c, buy], apr, source), cost_basis: basis }, own = { 8960: ["CN-20260310T090000-CONVERSION-EUR-USD"] };
  const first = await h.call(args, "trades", own);
  expect(first.created, first.text).toEqual([]);
  expect(first.text).toMatch(/conversion fee/i);
  h.ledger().set(8960, { ...j, postings: hand(8960, day, posting(8335, .32), posting(1120, -.32)).postings });
  const result = await h.call(args, "trades", own);
  expect(result.created[0]?.postings, result.text).toEqual(expect.arrayContaining([posting(1550, 32), posting(8500, 4), posting(1120, -36)]));
  await h.check(2, -9032, 6000, 5400, [3200]);
});
