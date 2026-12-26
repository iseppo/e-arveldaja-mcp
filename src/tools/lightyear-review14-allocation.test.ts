import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { factsOf } from "../lightyear/account-facts.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinOrder, twinConversion, twinDeposit } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, generate, hand, history, mar, posting, purchaseKey, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";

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

const d1 = "2026-03-10", d2 = "2026-03-23", sold = "2026-04-15";
const purchases = (price: number) => [twinOrder(at(d1), "Buy", "AMD", 1, price), twinOrder(at(d2), "Buy", "AMD", 2, price)];
const sale = (price: number) => twinOrder(at(sold), "Sell", "AMD", 1, price);
const assignment = { 8960: [purchaseKey(d1), purchaseKey(d2).replace(/-1$/, "-2")] };
const journal = (...amounts: number[]) => hand(8960, mar, ...amounts.map(n => posting(1550, n)), ...amounts.map(n => posting(1120, -n)));

it.each([90, 91])("c2: FIFO respects individual debits, first cost €%i", async first => {
  const second = 250 - first;
  const h = history(1, 30000, 25000, [{ ...journal(first, second), title: `AMD 10.03 1 x EUR ${first}, 23.03 2 x EUR ${second / 2}` }]);
  const rows = purchases(100);
  const saved = await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis }, "trades", assignment);
  expect(saved.created, saved.text).toEqual([]);
  rows.push(sale(125));
  // Even an exact second debit cannot prove the price of the first purchase.
  const held = await h.call(reading(rows));
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const lots = [first, second].map((n, i) => ({ reference: "K-" + i, isin: "US0079031078", acquired_on: i ? d2 : d1, quantity: String(i + 1), carrying_cents: n * 100 }));
  const confirmed = await h.call({ ...reading(rows, mar), cost_basis: { ...basis, as_of: mar, lots } });
  expect(confirmed.result.cost_basis?.closing_lots, confirmed.text).toMatchObject(lots.map(({ carrying_cents }) => ({ carrying_cents })));
  const booked = await h.call(reading(rows));
  expect(booked.created, booked.text).toHaveLength(1);
  expect(booked.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 100), posting(1550, -first), posting(8330, first - 100)]));
  await h.check(2, 0, 12500, 10000, [second * 100]);
});

it.each(["fifo", "weighted_average"])("c2: %s needs confirmed costs for a total line or a pooled holding", async method => {
  const h = history(1, 30000, 25000, [method === "fifo" ? journal(250) : journal(91, 159)]);
  const args = { ...reading([...purchases(100), sale(125)]), cost_basis: { ...basis, method } };
  const held = await h.call(args, "trades", assignment);
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const lots = (method === "fifo" ? [8333, 16667] : [9100, 15900]).map((carrying_cents, i) =>
    ({ reference: "K-" + i, isin: "US0079031078", acquired_on: i ? d2 : d1, quantity: String(i + 1), carrying_cents }));
  const result = await h.call({ ...args, cost_basis: { ...basis, method, as_of: mar, lots } });
  expect(result.created, result.text).toHaveLength(1);
  expect(result.created[0]!.postings).toContainEqual(posting(1550, -83.33));
  await h.check(2, 0, 12500, 10000, [16667]);
});

it.each([true, false])(`U4: separate debits survive short and long windows in ${trials} histories (within two cents %s)`, async matches => {
  for (const seed of seeds) {
    const { cost, source } = generate(seed);
    const first = matches ? cost * 80 + 2 : cost * 90, second = matches ? cost * 160 - 2 : cost * 160;
    const run = async (short: boolean) => {
      const amounts = [first / 100, second / 100];
      const h = history(seed, cost * 300, first + second, [journal(...(seed % 3 ? amounts.reverse() : amounts))]);
      // Only the requested window changes. MCP still reports the later sale.
      const rows = [...purchases(cost), sale(cost * 1.25)], all = reading(rows, apr, source);
      const saved = await h.call({ ...(short ? reading(rows, mar, source) : all), cost_basis: basis }, "trades", assignment);
      expect(saved.created, saved.text).toEqual([]);
      const held = short ? await h.call(all) : saved;
      expect(held.created, held.text).toEqual([]);
      expect(held.text).toMatch(/confirm.*lots/i);
      const lots = [first, second].map((carrying_cents, i) => ({ reference: "K-" + i, isin: "US0079031078", acquired_on: i ? d2 : d1, quantity: String(i + 1), carrying_cents }));
      await h.call({ ...reading(rows, mar, source), cost_basis: { ...basis, as_of: mar, lots } });
      await h.check(1, 0, 0, 0, [first, second]);
      const result = await h.call(all);
      expect(result.created, result.text).toHaveLength(1);
      expect(result.created[0]!.postings).toContainEqual(posting(1550, -first / 100));
      await h.check(2, 0, cost * 125, cost * 100, [second]);
      return result.created;
    };
    expect(await run(true)).toEqual(await run(false));
  }
}, 600_000);

it("b minor 1: valuation posts to the sole active dimension on each account", async () => {
  const bank = { ...hand(8960, "2026-02-19", posting(1120, 90, 33), posting(1020, -90, 71)), operation_type: "TRANSACTION" };
  const env = tool("revaluation", start("fifo", null, [bank]));
  const accounts = await env.api.readonly.getAccounts(), dimensions = await env.api.readonly.getAccountDimensions();
  for (const [accounts_id, id] of [[1120, 33], [8500, 34]] as const) {
    accounts.find((account: { id: number }) => account.id === accounts_id).allows_dimensions = true;
    dimensions.push({ accounts_id, id, title_est: "Lightyear", is_deleted: false });
  }
  const data = reading([twinDeposit(at("2026-02-19"), 90), twinConversion(at("2026-02-20"), "EUR", 90, 100)], mar, "csv");
  const saved = await env.book({ ...data, ...value(basis.as_of, 100), mode: "opening", carrying_eur: 90 });
  expect(saved.exec.payload.pool).toMatchObject({ broker_dimension_id: 33 });
  const result = await env.book({ ...data, ...value(mar, 100) });
  expect(result.exec.payload.status).toBe("created");
  const lines = [posting(8500, 10, 34), posting(1120, -10, 33)];
  expect(result.dry.payload.postings).toEqual(lines);
  expect(env.created[0]!.postings).toEqual(lines);
});

it("a minor 6: an unfinished purchase must be resolved before saving a frequency", async () => {
  const env = tool("trades", start("fifo", 0));
  const args = { ...reading([twinOrder(at("2026-03-06"), "Buy", "SAP", 1, 100)], mar, "csv"), reporting_method: "efs_fair_value", cost_basis: basis };
  env.create.mockRejectedValueOnce(new Error("network timeout"));
  await env.book(args);
  const pending = factsOf("unfinished").map(f => f.number);
  expect(pending).toHaveLength(1);
  const change = (effective_from: string) => setupPoolTool("save_lightyear_booking_frequency", {}, { store: env.store, journals: [...env.ledger.values()] })
    .run({ lightyear_account: "TESTACCT1", broker_account: 1120, effective_from, frequency: "monthly" });
  expect((await change("2026-03-01")).payload).toMatchObject({ error_code: "lightyear_write_unfinished", error: expect.stringContaining("not_booked") });
  await env.book({ ...args, not_booked: pending });
  expect(factsOf("unfinished")).toEqual([]);
  expect(env.created).toHaveLength(1);
  expect((await change("2026-03-01")).payload).toMatchObject({ error_code: "lightyear_booking_frequency_partial_month" });
  expect((await change("2026-04-01")).payload).toMatchObject({ saved: true, frequency: "monthly" });
});
