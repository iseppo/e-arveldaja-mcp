import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetBooks, input, TODAY } from "../__fixtures__/lightyear-books.js";
import { at, basis, hand, history, mar, monthly, order, posting, reading } from "../__fixtures__/lightyear-property-history.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import { factsOf } from "../lightyear/account-facts.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
});
afterEach(forgetBooks);

const lot = { isin: "DE0007164600", acquired_on: "2026-02-20", quantity: "2", carrying_cents: 20000, reference: "LOT-SAP" };
const finalSale = order("2026-04-15", "SAP", 180, "Sell");

it("keeps a partial sale on its investment account and dimension even when the owner resupplies lots", async () => {
  const h = history(1, 0, 0, [hand(8801, lot.acquired_on, posting(1550, 200, 33), posting(1120, -200))]);
  const rows = [order("2026-03-20", "SAP", 130, "Sell")];
  const cost_basis = { ...basis, lots: [lot] };
  const first = await h.call({ ...reading(rows, mar), investment_dimension_id: 33, cost_basis });
  expect(first.created, first.text).toHaveLength(1);
  expect(first.created[0]!.postings).toContainEqual(posting(1550, -100, 33));
  const next = { ...reading([...rows, finalSale]), cost_basis };
  for (const target of [{ investment_dimension_id: 34 }, { investment_account: 1390 }]) {
    const held = await h.call({ ...next, ...target });
    expect(held.created, held.text).toEqual([]);
    expect(held.text).toMatch(/investment account or dimension differs/i);
  }
  const second = await h.call({ ...next, investment_dimension_id: 33 });
  expect(second.created, second.text).toHaveLength(1);
  expect(second.created[0]!.postings).toContainEqual(posting(1550, -100, 33));
});

it("allows an unchanged zero-cost sale with no investment credit", async () => {
  const h = history(1, 0, 0);
  const rows = [order("2026-03-20", "SAP", 130, "Sell")];
  const args = { investment_dimension_id: 33, cost_basis: { ...basis, lots: [{ ...lot, carrying_cents: 0 }] } };
  const first = await h.call({ ...reading(rows, mar), ...args });
  expect(first.created[0]?.postings, first.text).toEqual([posting(1120, 130), posting(8330, -130)]);
  const second = await h.call({ ...reading([...rows, finalSale]), ...args });
  expect(second.created[0]?.postings, second.text).toEqual([posting(1120, 180), posting(8330, -180)]);
});

it("holds openings that split one monthly journal and accepts reconciled month-end lots", async () => {
  const h = history(1, 0, 0);
  const rows = [twinOrder(at("2026-03-05"), "Buy", "SAP", 2, 100), order("2026-03-20", "SAP", 130, "Sell")];
  const first = await h.call({ ...monthly("2026-03", rows), cost_basis: basis });
  expect(first.created, first.text).toHaveLength(1);
  expect(first.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 200), posting(1550, -100)]));
  const next = monthly("2026-04", [...rows, finalSale]);
  const purchase = { ...lot, acquired_on: "2026-03-05" };
  for (const carrying_cents of [20000, 24000]) {
    const cost_basis = { ...basis, as_of: "2026-03-10", lots: [{ ...purchase, carrying_cents }] };
    const held = await h.call({ ...next, cost_basis });
    expect(held.created, held.text).toEqual([]);
    expect(held.text).toMatch(/split monthly entry.*2026-03-31/);
    expect(factsOf("lots")[0]?.as_of).toBe(basis.as_of);
  }
  const cost_basis = { ...basis, as_of: mar, lots: [{ ...purchase, quantity: "1", carrying_cents: 10000 }] };
  const repaired = await h.call({ ...next, cost_basis });
  expect(repaired.created, repaired.text).toHaveLength(1);
  expect(repaired.created[0]!.postings).toContainEqual(posting(1550, -100));
  expect(factsOf("lots")[0]?.as_of).toBe(mar);
});

it.each([true, false])("reviews individual gains once when earlier purchases settle late (%s) and their costs offset", async late => {
  const h = history(1, 0, 0);
  const eur = (day: string, ticker: string, price: number, sell = false, settlement = day) => {
    const row = twinOrder(at(day), sell ? "Sell" : "Buy", "SAP", 1, price, 0, at(settlement));
    row.item.instrumentId = ticker;
    return row;
  };
  const rows = [
    eur("2026-03-26", "SAP", 90), eur("2026-03-26", "SIE", 110),
    eur("2026-03-27", "SAP", 100, true), eur("2026-03-27", "SIE", 130, true),
    eur("2026-03-25", "SAP", 110, false, "2026-04-09"), eur("2026-03-25", "SIE", 90, false, "2026-04-09"),
  ];
  const args = (source: Record<string, unknown>) => {
    const activity = source.mcp_activity as { pages: { response: { instruments: object } }[] };
    for (const { response } of activity.pages) response.instruments = { ...response.instruments,
      SIE: { symbol: "SIE", isin: "DE0007236101", currency: "EUR", type: "COMMON_STOCK" } };
    return { ...source, cost_basis: basis };
  };
  const readTo = late ? "2026-04-08" : "2026-04-12";
  vi.setSystemTime(new Date(readTo + "T12:00:00Z"));
  const first = await h.call(args({ ...monthly("2026-03", rows),
    ...input({ source: "mcp", from: "2026-03-01", through: mar, month: "2026-03", readTo }, [], rows) }));
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  expect(first.created[0]?.postings, first.text).toContainEqual(posting(1550, -200));
  const results = first.created[0]!.postings!.filter(p => p.accounts_id >= 8000);
  expect(results).toEqual(late ? [posting(8330, -30)] : [posting(8335, 10), posting(8330, -40)]);
  const next = await h.call(args(reading([...rows, finalSale])));
  expect(next.created, next.text).toHaveLength(late ? 3 : 1);
  expect(next.created.at(-1)!.postings).toContainEqual(posting(1550, -90));
  const warnings = next.dry.warnings ?? [];
  expect(Array.isArray(warnings)).toBe(true);
  if (Array.isArray(warnings)) expect(warnings.filter(w => typeof w === "string" && w.includes("gains and losses on individual sales"))).toHaveLength(late ? 1 : 0);
});
