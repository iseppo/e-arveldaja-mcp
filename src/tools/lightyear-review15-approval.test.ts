import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Method } from "../__fixtures__/lightyear-books.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinConversion, twinDeposit } from "../__fixtures__/lightyear-twin.js";
import { apr, at, buy, generate, hand, mar, order, posting, reading, trials } from "../__fixtures__/lightyear-property-history.js";
import { factsOf } from "../lightyear/account-facts.js";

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

async function reconcile(method: Method, day: string, cost: number) {
  const rows = [twinDeposit(at("2026-03-02"), cost), twinConversion(at("2026-03-03"), "EUR", cost, 100), buy(day, 100)];
  const deposit = { ...hand(8901, "2026-03-02", posting(1120, cost), posting(1020, -cost, 71)), operation_type: "TRANSACTION" };
  const purchase = { ...hand(8902, day, posting(1550, 80), posting(8500, cost - 80), posting(1120, -cost)), title: "Lightyear AMD" };
  const books = start(method, null, [deposit, purchase]), opening = tool("revaluation", books);
  const opened = await opening.book({ ...reading(rows, mar, "csv"), mode: "opening", as_of: mar, expected_usd_holding: 0, carrying_eur: 0 });
  expect(opened.exec.payload.status, JSON.stringify(opened.exec.payload)).toBe("opening_stored");
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const env = tool("trades", { ...books, env: opening });
  for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
  const source = input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: "2020-01-01" }, [], rows);
  const args = (basis: object) => ({ ...source, reporting_method: "efs_fair_value", cost_basis: { method, as_of: mar, complete_statement_confirmed: true, reconciliation_id: "MAR", ...basis } });
  const asked = (await env.run(args({ opening_from_history: {} }))).payload;
  expect(asked, JSON.stringify(asked)).toMatchObject({ status: "opening_confirmation_required", total_carrying_eur: 80 });
  env.ledger.get(8902)!.postings = hand(8902, day, posting(1550, cost), posting(1120, -cost)).postings;
  const stale = await env.book(args({ opening_from_history: { confirmed_opening: asked.opening_confirmation } }));
  expect(env.created).toEqual([]);
  expect(stale.dry.payload).toMatchObject({ status: "opening_confirmation_required", mutation_occurred: false });
  expect(stale.dry.payload.opening_confirmation).not.toBe(asked.opening_confirmation);
  expect(stale.dry.payload.plan_handle).toBeUndefined();
  expect(factsOf("lots")).toEqual([]);
  const fixed = await env.book(args({ balances_and_fees_reconciled: true,
    lots: [{ isin: "US0079031078", reference: "OPEN", acquired_on: day, quantity: "1", carrying_cents: cost * 100 }] }));
  expect(env.created, JSON.stringify(fixed.exec.payload)).toHaveLength(1);
  expect(env.created[0]!.postings).toHaveLength(3);
  expect(env.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -cost), posting(8330, cost - 96)]));
  expect(fixed.exec.payload.cost_basis?.closing_lots).toEqual([]);
}

it.each(["fifo", "weighted_average"] as const)("b3: initial MCP %s holdings approval expires on a changed investment", async method => {
  await reconcile(method, "2026-03-10", 90);
});

it(`V5: edits before the first MCP sale require a new holdings confirmation in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { day, pick } = generate(seed);
    await reconcile(seed % 2 ? "fifo" : "weighted_average", day(3), pick(81, 15));
  }
}, 600_000);
