import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { at, basis, generate, hand, history, mar, monthly, order, posting, purchaseKey, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";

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

const day = "2026-03-10", key = purchaseKey(day);
const lots = (method: string, cost: number) => ({ ...basis, method, as_of: mar,
  lots: [{ isin: "US0079031078", acquired_on: day, quantity: "1", carrying_cents: cost * 100, reference: "P" }] });

async function payable(seed: number, cost: number, source: "csv" | "mcp", paid = 0) {
  const recognition = { ...hand(8960, day, posting(1550, cost * .8), posting(2130, paid - cost * .8),
    ...paid ? [posting(1120, -paid)] : []), title: "Lightyear AMD accrual" };
  const h = history(seed, cost * 200, cost * 180, [recognition]);
  const rows = [order(day, "AMD", cost), twinOrder(at("2026-03-20"), "Buy", "MSFT", .125, 400)];
  const args = { ...reading(rows, mar, source), cost_basis: basis };
  const held = await h.call(args, "trades", { 8960: [key] });
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/payment/i);
  expect(held.dry.duplicates_skipped).toBe(0);
  h.ledger().set(8961, { ...hand(8961, "2026-03-11", posting(2130, cost * .8 - paid),
    posting(8500, cost * .1), posting(1120, paid - cost * .9)), title: "Lightyear AMD payment" });
  const next = await h.call(args);
  const own = Object.fromEntries(next.dry.needs_decision!.map(q => [q.journal_id!, [key]]));
  const settled = await h.call(args, "trades", own);
  expect(settled.created, settled.text).toHaveLength(1);
  expect(settled.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 40), posting(8500, 5), posting(1120, -45)]));
  expect((await h.call(args)).created).toHaveLength(0);
  expect(h.live()).toHaveLength(3);
  const total = (id: number) => h.live().flatMap(j => j.postings!).filter(p => p.accounts_id === id)
    .reduce((n, p) => n + (p.type === "D" ? 1 : -1) * Math.round(p.amount! * 100), 0);
  expect(total(1120)).toBe(-cost * 90 - 4500);
  expect(total(1550)).toBe(cost * 80 + 4000);
}

it("b2: a purchase accrued to a payable needs the payment before the next USD purchase", () => payable(1, 100, "csv"));

it("W3: a correction to a monthly journal cannot pay for an additional hand purchase", async () => {
  const h = history(1, 25000, 22500), rows = [order(day, "AMD", 100)];
  const first = await h.call({ ...monthly("2026-03", rows), cost_basis: basis });
  expect(first.created, first.text).toHaveLength(1);
  const second = "2026-04-04";
  rows.push(order(second, "AMD", 100), twinOrder(at("2026-04-20"), "Buy", "MSFT", .125, 400));
  const data = reading(rows), keys = [key, purchaseKey(second)];
  h.ledger().set(8960, { ...hand(8960, second, posting(1550, 90), posting(8500, -10), posting(2130, -80)), title: "Lightyear AMD" });
  const held = await h.call(data, "trades", { 8960: keys });
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/payment/i);
  h.ledger().set(8961, { ...hand(8961, second, posting(2130, 80), posting(8500, 10), posting(1120, -90)), title: "Lightyear payment" });
  const paid = await h.call(data, "trades", { 8961: [purchaseKey(second)] });
  expect(paid.created, paid.text).toHaveLength(1);
  expect(paid.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 40), posting(8500, 5), posting(1120, -45)]));
});

it("b rare 2: deleting the displayed purchase expires the correction question", async () => {
  const h = history(1, 20000, 18000), march = reading([order(day, "AMD", 100)], mar, "csv");
  await h.call({ ...march, cost_basis: basis });
  const principal = h.live()[0]!;
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD" });
  const q = (await h.call(march)).dry.needs_decision!.find(row => row.journal_id === 8961)!;
  expect(q.question_id).toBeDefined();
  h.ledger().delete(principal.id!);
  const stale = await h.call({ ...march, own_entries: [{ journal_id: 8961, question_id: q.question_id, books: [key] }] });
  expect(stale.created, stale.text).toEqual([]);
  const fresh = stale.dry.needs_decision!.find(row => row.journal_id === 8961)!;
  expect(fresh.question_id).not.toBe(q.question_id);
  h.ledger().set(principal.id!, principal);
  const restored = await h.call(march, "trades", { 8961: [key] });
  expect(restored.created).toEqual([]);
  expect(restored.dry.duplicates_skipped).toBe(1);
});

it(`W3: complete and partial payments must settle the purchase in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, source, pick } = generate(seed);
    await payable(seed, cost + 50, source, seed % 3 === 0 ? pick(1, 20) : 0);
  }
}, 600_000);

it.each(["trade", "monthly", "valuation"])("a b c rare 2: the remembered correction cannot replace a deleted principal (%s)", async mode => {
  const h = history(1, 20000, 18000), rows = [order(day, "AMD", 100)];
  const march = reading(rows, mar, "csv");
  const bought = await h.call({ ...march, cost_basis: basis });
  expect(bought.created).toHaveLength(1);
  const principal = h.live()[0]!;
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD" });
  const identified = await h.call(march, "trades", { 8961: [key] });
  expect(identified.created).toHaveLength(0);
  h.ledger().set(principal.id!, { ...principal, is_deleted: true });
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  if (mode !== "valuation") rows.push(order("2026-04-20", "AMD", 100));
  const args = mode === "monthly" ? monthly("2026-04", rows) : reading(rows);
  const held = await h.call(args);
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/restore/i);
  expect(held.text).toContain(String(principal.id));
  h.ledger().set(principal.id!, principal);
  const sold = await h.call({ ...args, cost_basis: lots("fifo", 90) });
  expect(sold.created, sold.text).toHaveLength(mode === "trade" ? 2 : 1);
  const postings = sold.created.flatMap(j => j.postings!);
  expect(postings).toContainEqual(posting(8330, -6));
  if (mode !== "monthly") expect(postings).toContainEqual(posting(1550, -90));
  if (mode === "trade") expect(postings).toContainEqual(posting(1120, -84.55));
  if (mode === "valuation") {
    for (const j of h.live()) j.registered = true;
    const valued = await h.call({ ...args, ...value("2026-04-30", 220) }, "revaluation");
    expect(valued.created[0]?.postings, valued.text).toEqual(expect.arrayContaining([posting(8500, 10), posting(1120, -10)]));
  }
});
