import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { at, basis, generate, hand, history, mar, posting, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";
import { twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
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

const day = "2026-03-10", ref = "IN-20260310T090000-DIVIDEND-USD-AMD";
const purchase = () => twinOrder(at("2026-03-20"), "Buy", "MSFT", .1, 400);

async function split(seed: number, source: "mcp" | "csv", taxFirst: boolean, gross = 100, tax = 15) {
  const principal = { ...hand(8960, day, posting(1120, gross * .8), posting(8320, -gross * .8)), title: "Lightyear AMD gross" };
  const withholding = { ...hand(8961, day, posting(8610, tax * .8), posting(1120, -tax * .8)), title: "Lightyear AMD tax" };
  const first = taxFirst ? withholding : principal, second = taxFirst ? principal : withholding;
  const h = history(seed, 0, 0, [first]);
  const rows = [twinIncome(at(day), "Dividend", "USD", gross, tax), purchase()];
  rows[0]!.rows[0]![1] = "IN-3LFD2KS7TR";
  rows[1]!.rows[0]![1] = "OR-9SLK3PQ7RT";
  const args = reading(rows, mar, source);
  const partial = await h.call(args, "distributions", { [first.id!]: [ref] });
  const blocked = await h.call({ ...args, cost_basis: basis });
  expect(blocked.created, blocked.text).toEqual([]);
  expect(partial.created, partial.text).toEqual([]);
  expect(partial.dry.duplicates_skipped).toBe(0);
  expect(partial.text).toMatch(taxFirst ? /gross receipt/i : /withholding/i);
  h.ledger().set(second.id!, second);
  const next = await h.call(args, "distributions");
  const own = Object.fromEntries(next.dry.needs_decision!.map(q => [q.journal_id!, [ref]]));
  const settled = await h.call(args, "distributions", own);
  expect(settled.created, settled.text).toEqual([]);
  expect(settled.dry.duplicates_skipped, settled.text).toBe(1);
  const result = await h.call({ ...args, cost_basis: basis });
  expect(result.created, result.text).toHaveLength(1);
  expect(result.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 32), posting(1120, -32)]));
  expect(result.created[0]!.postings).toHaveLength(2);
  expect((await h.call(args, "distributions")).created).toHaveLength(0);
  const remaining = gross - tax - 40;
  await h.check(3, 0, remaining * 100, remaining * 80, [3200]);
}

it.each(["csv", "mcp"] as const)("b3: withholding alone holds the next USD purchase until the gross receipt is named (%s)", source => split(1, source, true));
it("b3: gross alone holds the next USD purchase until the withholding is named", () => split(1, "csv", false));

it.each([
  ["EUR", 85.02, true], ["EUR", 84.97, false], ["USD", 71.4, true], ["USD", 71.41, false],
] as const)("X4: %s hand dividend recognised at EUR %s only inside the net tolerance", async (currency, paid, complete) => {
  const entry = { ...hand(8960, day, posting(1120, paid), posting(8320, -paid)), title: "Lightyear net dividend" };
  const h = history(1, 0, 0, [entry]), income = twinIncome(at(day), "Dividend", currency, 100, 15);
  income.rows[0]![1] = "IN-A4CS7R2LX9";
  const key = currency === "USD" ? ref : ref.replace("USD-AMD", "EUR-SAP");
  const result = await h.call(reading([income], mar, "csv"), "distributions", { 8960: [key] });
  expect(result.created, result.text).toEqual([]);
  expect(result.dry.duplicates_skipped, result.text).toBe(complete ? 1 : 0);
  if (!complete) expect(result.text).toMatch(/gross receipt|withholding/i);
  else if (currency === "USD") await h.check(1, 0, 8500, Math.round(paid * 100), []);
});

it(`X4: a split dividend must settle once before spending the net amount in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { source, pick } = generate(seed);
    await split(seed, source, seed % 4 < 2, pick(7, 24) * 10, pick(1, 20));
  }
}, 600_000);

it("c minor: a dividend paid directly to the bank accounts for both receipt and withdrawal", async () => {
  const direct = { ...hand(8210, mar, posting(1020, 80, 71), posting(8320, -80)), title: "Lightyear direct dividend" };
  const h = history(1, 0, 0, [direct]);
  const rows = [twinIncome(at(day), "Dividend", "USD", 100), twinDeposit(at("2026-03-11"), -100, "USD"),
    twinIncome(at("2026-04-07"), "Dividend", "USD", 110), twinOrder(at("2026-04-11"), "Buy", "AMD", 1, 100)];
  const refs = ["IN-ABC25689SW", "WL-1A2534J6K9", "IN-EG63L9KJ04", "OR-7RTK89LFX2"];
  rows.forEach((row, i) => { row.rows[0]![1] = refs[i]!; });
  const args = reading(rows);
  const paid = await h.call(args, "distributions", { 8210: [ref, "WL-20260311T090000-WITHDRAWAL-USD"] });
  expect(paid.created, paid.text).toHaveLength(1);
  const bought = await h.call({ ...args, cost_basis: basis });
  expect(bought.created, bought.text).toHaveLength(1);
  await h.check(3, 0, 1000, 800, [8333]);
  const result = await h.call({ ...args, ...value("2026-04-30", 10) }, "revaluation");
  expect(result.dry.usd_amount, result.text).toBe(10);
});
