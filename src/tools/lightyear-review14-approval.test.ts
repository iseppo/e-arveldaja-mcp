import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, start, TODAY, tool, type Method, type Source } from "../__fixtures__/lightyear-books.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinConversion, twinDeposit, twinIncome } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, buy, generate, hand, history, mar, order, posting, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";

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

async function correction(method: Method, source: Source, day: string, cost: number, renumber = false) {
  const rows = [twinDeposit(at("2026-03-02"), cost), twinConversion(at("2026-03-03"), "EUR", cost, 100), buy(day, 100)];
  const deposit = hand(8901, "2026-03-02", posting(1120, cost), posting(1020, -cost, 71));
  const purchase = hand(8902, day, posting(1550, cost), posting(1120, -cost));
  const books = start(method, null, [deposit, purchase]), opening = tool("revaluation", books);
  const opened = await opening.book({ ...reading(rows, mar, source), mode: "opening", as_of: mar, expected_usd_holding: 0, carrying_eur: 0 });
  expect(opened.exec.payload.status, JSON.stringify(opened.exec.payload)).toBe("opening_stored");
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const env = tool("trades", { ...books, env: opening });
  for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
  const args = (amount: number) => ({ ...reading(rows, apr, source), reporting_method: "efs_fair_value", cost_basis: { ...basis, method, as_of: mar,
    lots: [{ isin: "US0079031078", reference: "OPEN", acquired_on: day, quantity: "1", carrying_cents: amount * 100 }] } });
  const dry = (await env.run({ ...args(cost), dry_run: true })).payload;
  expect(dry.plan_handle, JSON.stringify(dry)).toBeTruthy();
  if (renumber) env.ledger.get(8902)!.document_number = "K-NEW";
  else env.ledger.set(8902, hand(8902, day, posting(1550, 80), posting(8500, cost - 80), posting(1120, -cost)));
  const refused = await env.run({ ...args(cost), dry_run: false, plan_handle: dry.plan_handle });
  expect(env.created).toHaveLength(0);
  expect(refused.payload).toMatchObject({ category: "plan_drift", error: expect.stringMatching(/preview/i) });
  expect(factsOf("lots")).toEqual([]);
  const amount = renumber ? cost : 80, fixed = await env.book(args(amount));
  expect(env.created, JSON.stringify(fixed.exec.payload)).toHaveLength(1);
  expect(env.created[0]!.postings).toHaveLength(3);
  expect(env.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -amount), posting(8330, amount - 96)]));
  expect(fixed.exec.payload.cost_basis?.closing_lots).toEqual([]);
}

it.each(["fifo", "weighted_average"] as const)("b2: editing the evidence between approval and first %s lot confirmation rejects the sale", async method => {
  await correction(method, "csv", "2026-03-10", 90);
});

it(`U3: editing or renumbering a journal after approval stops the sale in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { day, pick, source } = generate(seed);
    await correction(seed % 4 < 2 ? "fifo" : "weighted_average", source, day(3), pick(81, 15), seed % 3 === 1);
  }
}, 600_000);

it.each(["distributions", "opening", "revalue", "drop"])("U3: %s requires fresh approval if confirmed lots change", async mode => {
  const env = tool(mode === "distributions" ? "distributions" : "revaluation", start("fifo", 0));
  const income = reading([twinIncome(at("2026-03-04"), "Dividend", "EUR", 20)], mar);
  const source = reading([twinDeposit(at("2026-03-04"), 100)], mar);
  if (mode === "drop") expect((await env.book({ ...source, ...value(mar, 0) })).exec.payload.status).toBe("checkpoint_recorded");
  const args = mode === "distributions" ? income : mode === "drop" ? { mode, as_of: mar } :
    { ...source, mode, as_of: mar, expected_usd_holding: 0 };
  const dry = (await env.run({ ...args, dry_run: true })).payload;
  expect(dry.plan_handle, JSON.stringify(dry)).toBeTruthy();
  accountFacts.upsert([{ lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null,
    kind: "lots", as_of: basis.as_of, method: "fifo", reconciliation_id: "NEW", lots: [] }]);
  const stale = await env.run({ ...args, dry_run: false, plan_handle: dry.plan_handle });
  expect(stale.payload).toMatchObject({ category: "plan_drift", error: expect.stringMatching(/preview/i) });
  expect(env.created).toHaveLength(0);
  const fresh = await env.book(args);
  if (mode === "distributions") expect(env.created).toMatchObject([{ postings: expect.arrayContaining([posting(1120, 20), posting(8320, -20)]) }]);
  else expect(fresh.exec.payload.status).toBe(mode === "drop" ? "dropped" : mode === "opening" ? "opening_stored" : "checkpoint_recorded");
});

it("a rare 8: correcting a deposit cannot undo a posted valuation of the residual", async () => {
  const entry = (amount: number) => hand(8901, "2026-03-04", posting(1120, amount), posting(1020, -amount, 71));
  const h = history(1, 0, -1000, [entry(80)]), rows = [twinDeposit(at("2026-03-04"), 100, "USD")];
  const own = { 8901: ["DT-20260304T090000-DEPOSIT-USD"] };
  const valued = await h.call({ ...reading(rows, mar), ...value(mar, 100) }, "revaluation", own);
  expect(valued.created, valued.text).toHaveLength(1);
  expect(valued.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 10), posting(8500, -10)]));
  h.ledger().set(8901, entry(81));
  rows.push(buy("2026-04-15", 100));
  const spent = await h.call({ ...reading(rows), cost_basis: basis }, "trades", own);
  expect(spent.created, spent.text).toHaveLength(1);
  expect(spent.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, -81), posting(1550, 80), posting(8500, 1)]));
  await h.check(3, 0, 0, 0, [8000]);
});
