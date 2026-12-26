import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, input, journals, same, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinDeposit, twinIncome } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, generate, hand, history, jun, mar, order, posting, reading, trials, value } from "../__fixtures__/lightyear-property-history.js";
import * as runs from "../lightyear/run.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";
import { savedMovements } from "../lightyear/movement-list.js";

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

const part = { source: "mcp", from: "2026-03-01", through: mar } as const;
// Observe the actual coverage returned to the handlers, including their execute-time reread.
it(`U1: every tool sees the same evidence in every source and window in ${trials} histories`, async () => {
  const opened = vi.spyOn(runs, "openRun");
  try {
    for (const seed of seeds) {
      const { cost, day } = generate(seed), date = day(3);
      const rows = [twinIncome(at(date), "Interest", "EUR", cost), twinDeposit(at(mar), -cost),
        order("2026-03-26", "AMD", cost + 31), order("2026-04-01", "SAP", cost + 10)];
      const tickets = [
        { ...hand(8910, mar, posting(1020, cost, 71), posting(8400, -cost)), title: "Lightyear" },
        { ...hand(8911, mar, posting(1550, 1, 34), posting(8335, -1)), title: "SAP correction" },
        hand(8912, mar, posting(1550, cost + 10, 34), posting(1020, -cost - 10, 71)),
        { ...hand(8913, mar, posting(1550, 3), posting(8335, -3)), title: "Test Security Name correction" },
      ];
      const unrelated = [
        { ...hand(8920, mar, posting(5000, cost), posting(1020, -cost, 71)), title: "SAP software", document_number: "A-2026-31" },
        { ...hand(8921, mar, posting(5000, 2), posting(1020, -2, 71)), title: "Lightyear bank fee" },
        hand(8922, mar, posting(1550, cost + 10), posting(1121, -cost - 10)),
        hand(8923, mar, posting(1550, cost + 10), posting(1120, -cost - 10, 35)),
      ];
      const base = start("fifo", 0);
      const prior = tool("trades", base);
      // The April order is known even when the new reading ends in March.
      const first = structuredClone(reading(rows, apr, "mcp"));
      const activity = first.mcp_activity as { pages: { response: { instruments: { SAP: { name: string } } } }[] };
      activity.pages[0]!.response.instruments.SAP.name = "Test Security Name";
      const initial = await prior.book({ ...first, reporting_method: "efs_fair_value", skip_tickers: "AMD,SAP" });
      expect(prior.created, JSON.stringify(initial)).toHaveLength(0);
      expect(initial.exec.payload.error, JSON.stringify(initial)).toBeUndefined();
      const saved = savedMovements(factsOf("start")[0]!);
      expect(saved.get("OR-20260401T090000-BUY-EUR-SAP-1")?.rows[0]?.security_name, JSON.stringify(initial)).toBe("Test Security Name");
      accountFacts.upsert([{ ...factsOf("start")[0]!, lightyear_account: "OTHER", broker_account: 1121 }]);
      for (const entry of [...tickets, ...unrelated]) prior.ledger.set(entry.id!, entry);
      for (const source of ["mcp", "csv"] as const) for (const through of [mar, apr]) {
        const args = reading(rows, through, source), month = through.slice(0, 7);
        const trades = { reporting_method: "efs_fair_value" };
        const monthly = { ...input({ ...part, source, month, through, from: "2026-02-15" }, [], rows), ...trades,
          monthly_mixed: { month, complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "MONTH" } };
        const opening = { ...args, ...value(through, 0), mode: "opening", carrying_eur: 0 };
        for (const [name, data] of [["parse", args], ["trades", { ...args, ...trades }], ["trades", monthly],
          ["distributions", args], ["revaluation", { ...args, ...value(through, 0) }], ["revaluation", opening]] as const) {
          const env = tool(name, { ...base, env: prior, ...(seed % 2 ? { bareList: true } : {}) });
          const run = async (plan_handle?: string) => {
            opened.mockClear();
            const { payload } = await env.run({ ...data, dry_run: !plan_handle, plan_handle });
            const message = JSON.stringify({ seed, name, source, through, payload });
            expect(opened.mock.results.length, message).toBeGreaterThan(0);
            for (const r of opened.mock.results) {
              const run: Awaited<ReturnType<typeof runs.openRun>> = await r.value;
              if (!run || "code" in run) throw new Error(message);
              expect(run.coverage.journals.map(j => j.id), message).toEqual(tickets.map(j => j.id));
              const asked = run.coverage.questions.map(q => q.journal_id);
              expect(asked, message).toContain(8910);
              expect(asked.some(id => id >= 8920), message).toBe(false);
            }
            return payload;
          };
          const preview = await run();
          if (preview.plan_handle && data !== opening) await run(preview.plan_handle);
          expect(env.created, JSON.stringify(preview)).toHaveLength(0);
        }
      }
    }
  } finally { opened.mockRestore(); }
}, 600_000);

it("b minor 4: a dividend moved to interest fails conservation", async () => {
  const rows = [movement({ id: 1, kind: "income", at: at("2026-03-10"), usd: 5000, tax: 500 })];
  const b = await book(rows, part, ["distributions"], start("fifo", 0));
  expect(conserved(b, rows)).toEqual([]);
  journals(b)[0]!.postings!.find(p => p.accounts_id === 8320)!.accounts_id = 8400;
  expect(conserved(b, rows)).toContain("2 income or tax by movement");
});

it("b minor 4: changing the investment dimension fails comparison and conservation", async () => {
  const rows = [movement({ id: 1, kind: "buy", at: at("2026-03-10"), usd: 10000 })];
  const load = () => book(rows, part, ["trades"], start("fifo", 10000));
  const first = await load(), second = await load(), before = { usd: 10000, eur: 9000 };
  expect(same(first, second)).toBe(true);
  expect(conserved(second, rows, before)).toEqual([]);
  journals(first)[0]!.postings!.find(p => p.accounts_id === 1550)!.accounts_dimensions_id = 33;
  journals(second)[0]!.postings!.find(p => p.accounts_id === 1550)!.accounts_dimensions_id = 34;
  expect(same(first, second)).toBe(false);
  expect(conserved(first, rows, before, undefined, { investmentDimension: 33 })).toEqual([]);
  expect(conserved(second, rows, before, undefined, { investmentDimension: 33 })).toContain("2 investment dimension");
});

for (const rule of ["U1b", "U1c"]) it(`${rule}: income paid to the bank is booked exactly once in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, source, day } = generate(seed), date = day(3), interest = rule === "U1b";
    const title = interest ? "Interest Lightyear" : seed % 2 ? "SAP dividend" : "DE0007164600 dividend";
    const account = interest ? 8400 : 8320, tax = interest ? 0 : 1;
    const journal = { ...hand(8910, mar, posting(1020, cost - tax, 71), ...(tax ? [posting(8610, tax)] : []), posting(account, -cost)), title };
    const rows = [twinIncome(at(date), interest ? "Interest" : "Dividend", "EUR", cost, tax), twinDeposit(at(mar), tax - cost)];
    const h = history(seed, 0, 0, [journal]);
    const first = await h.call(reading(rows, mar, source), "distributions");
    expect(first.created, first.text).toHaveLength(0);
    const keys = ["IN-" + date.replaceAll("-", "") + "T090000-" + (interest ? "INTEREST-EUR" : "DIVIDEND-EUR-SAP"), "WL-20260331T090000-WITHDRAWAL-EUR"];
    const question = first.dry.needs_decision?.find(q => q.journal_id === 8910);
    for (const key of keys) expect(question?.rows, first.text).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
    const saved = await h.call(reading(rows, mar, source), "distributions", { 8910: keys });
    expect(saved.result.duplicates_skipped, saved.text).toBe(1);
    await h.check(1, 0, 0, 0, []);
    const repeated = await h.call(reading(rows, jun, source === "csv" ? "mcp" : "csv"), "distributions");
    expect(repeated.result.duplicates_skipped, repeated.text).toBe(1);
    expect(h.live()).toEqual([journal]);
    await h.check(1, 0, 0, 0, []);
  }
}, 600_000);

it(`U2: separate acquisition corrections before the start reopen lots in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { day, cost, source, pick } = generate(seed), date = day(3), difference = pick(1, 9);
    const h = history(seed, 0, 0, [{ ...hand(8910, date, posting(1550, cost), posting(1020, -cost, 71)), title: "Lightyear" }]);
    const rows = [twinDeposit(at("2026-03-02"), cost), order(date, "SAP", cost)];
    const first = await h.call({ ...reading(rows, mar, source), mode: "opening", as_of: mar, carrying_eur: 0, expected_usd_holding: 0 }, "revaluation");
    expect(first.result.status, first.text).toBe("opening_stored");
    const lots = (price: number) => ({ ...basis, as_of: mar, lots: [{ isin: "DE0007164600", acquired_on: date, quantity: "1", carrying_cents: price * 100, reference: "OPEN" }] });
    const saved = await h.call({ ...reading(rows, mar, source), cost_basis: lots(cost) });
    expect(saved.result.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: cost * 100 }]);
    await h.check(1, 0, 0, 0, [cost * 100]);
    h.ledger().set(8911, { ...hand(8911, mar, posting(1550, -difference), posting(8335, difference)), title: "Lightyear" });
    const args = reading([...rows, order(day(5), "SAP", cost + 10, "Sell")], jun, source);
    const held = await h.call(args);
    expect(held.created, held.text).toHaveLength(0);
    expect(held.text).toMatch(/confirm.*lots|reconcile.*positions/i);
    const sold = await h.call({ ...args, cost_basis: lots(cost - difference) });
    expect(sold.created, sold.text).toMatchObject([{ postings: expect.arrayContaining([posting(1120, cost + 10), posting(1550, difference - cost), posting(8330, -10 - difference)]) }]);
    await h.check(3, (cost + 10) * 100, 0, 0, []);
  }
}, 600_000);
