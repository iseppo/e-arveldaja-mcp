import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAccountingRulesConnectionScope, initAccountingRulesConnection } from "../accounting-rules.js";
import { readFileCapped } from "../bounded-read.js";
import { HttpError } from "../http-client.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { BANK_JOURNAL, POOL_KEY, poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { compareCostMethods } from "../lightyear/cost-comparison.js";
import { costMethodPeriods, savePeriods, storedPeriods, validateCostMethodPeriods, type CostMethodPeriod } from "../lightyear/cost-method-periods.js";
import { accountFacts, factsOf, removeFacts } from "../lightyear/account-facts.js";
import { movementStore, saveMovements } from "../lightyear/movement-list.js";
import { completeThroughOf } from "../lightyear/settlement.js";
import { earlierPoolStore, earlierTradeStore, isEarlierTrade, type EarlierTrade } from "../lightyear/earlier-records.js";
import { earlierPeriods, methodEvidence, planCostMethod } from "../lightyear/cost-method.js";
import type { Journal } from "../types/api.js";
import { registerAccountingDataTransferTool, type AccountingDataImportPreviewPayload } from "./accounting-data-transfer.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", async () => ({ ...await vi.importActual<typeof import("../file-validation.js")>("../file-validation.js"), resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const isin = "US0079031078";
const signoff = { complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const change = { from: "fifo", reason: "Average cost shows the result of frequent trading more fairly", comparatives_considered: true };
const reopened = { reconciliation_id: "NEW-YEAR" };
type Payload = LightyearTradesPayload & { error?: string; message?: string };
type Env = ReturnType<typeof env>;

/** Buy 1 at 100 + fee 1, or sell 1 at 100 - fee 1. */
function trade(day: string, type: "Buy" | "Sell", ref = "OR-" + day): string[] {
  return [day.split("-").reverse().join("/") + " 10:00:00", ref, "AMD", isin, type, "1", "EUR", "100", type === "Buy" ? "101" : "100", "0", "1", type === "Buy" ? "100" : "99", "0"];
}
const lot = (quantity: string, carrying_cents: number, acquired_on = "2025-11-30") => ({ isin, reference: "OPEN-A", acquired_on, quantity, carrying_cents });
const file = (from: string, to: string, account = "TESTACCT1") => `/tmp/AccountStatement-LY-${account}-${from}_${to}_en.csv`;
const gains = (day: string) => ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
  `${day.split("-").reverse().join("/")} 10:00:00,AMD,AMD,${isin},United States,equity,1,1,50.00,100.00,50.00`].join("\n");
function load(rows: string[][], gainsCsv = "") {
  vi.mocked(readFileCapped).mockImplementation(async input => Buffer.from(/gains/i.test(JSON.stringify(input)) ? gainsCsv : lightyearStatementCsv(rows)));
}
// Method tests revisit individual dates in an already read account.
const scope = { broker_account: 1120, broker_dimension_id: null, lightyear_account: "TESTACCT1" };
function readAccount(start: string, lightyear_account = scope.lightyear_account, last_journal_id = 0) {
  const opening = poolOpening(12000, 10800, "1.1111", start, { ...scope, lightyear_account });
  accountFacts.upsert([{ ...opening, last_journal_id }]);
  saveMovements(opening, new Map(), start, completeThroughOf(new Date().toISOString().slice(0, 10)));
}
/** A new start with no change in USD, after the last registered trade. */
function newStart(tool: Env, start: string, lightyear_account = scope.lightyear_account) {
  readAccount(start, lightyear_account, Math.max(...tool.ledger.keys()));
}
const missing = () => ({ not_booked: factsOf("unfinished").map(row => row.number) });
const keyOn = (day: string, currency = "EUR") => `OR-${day.replaceAll("-", "")}T100000-SELL-${currency}-AMD-1`;
function env(journals: Journal[] = [], start = "2023-12-31") {
  const tool = setupPoolTool<Payload>("book_lightyear_trades", {
    investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500,
    reporting_method: "efs_fair_value", statement_exported_on: new Date().toISOString().slice(0, 10),
  }, { pool: [poolOpening(12000, 10800, "1.1111", start)], fetch: rateFetch("1.2500"), journals });
  readAccount(start);
  return tool;
}
const basis = (method: string, as_of: string, lots: unknown[], extra: object = {}) => ({ method, as_of, reconciliation_id: "R-" + as_of, lots, ...signoff, ...extra });
/** Only the older records remain, as v0.64.0 left them. */
const withoutPeriods = () => costMethodPeriods.remove(storedPeriods().map(period => period.from ?? ""));
const since = (from: string, method = "weighted_average", { reason, comparatives_considered } = change) => ({ method, from, reason, comparatives_considered });
const fifo = { method: "fifo", from: null };
/** Everything in the ledger but the unrelated bank journal. */
const entries = (tool: Env) => [...tool.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id);
const register = (tool: Env) => { for (const j of tool.ledger.values()) j.registered = true; };
const text = (r: { payload: unknown }) => JSON.stringify(r.payload);
const ok = async (run: Promise<{ dry: { payload: Payload }; exec: { payload: Payload } }>, created = 1) => {
  const { dry, exec } = await run;
  expect(exec.payload.created, text(dry) + text(exec)).toBe(created);
  return exec.payload;
};
function refusedNamingBoth(r: { payload: Payload }) {
  expect(r.payload.plan_handle).toBeUndefined();
  expect(text(r)).toMatch(/FIFO/);
  expect(text(r)).toMatch(/weighted average/);
  expect(text(r)).toMatch(/financial year/);
}
function heldForEarlierOrder(r: { payload: Payload }, day: string) {
  expect(r.payload, text(r)).toMatchObject({ new_entries: 0, results: [{ status: "skipped", skip_reason: expect.stringContaining(day) }] });
  expect(text(r)).toContain("cost of later sales");
}

async function savedFifo(tool: Env, day: string, from: string, to: string, as_of: string) {
  load([trade(day, "Sell")]);
  const paid = await ok(tool.book({ file_path: file(from, to), cost_basis: basis("fifo", as_of, [lot("4", 20000, "2024-11-30")]) }));
  register(tool);
  return paid.cost_basis!.closing_lots;
}
async function brokerFifo(tool: Env, day: string, from: string, to: string, extra: object = {}) {
  load([trade(day, "Sell")], gains(day));
  await ok(tool.book({ file_path: file(from, to), capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv", ...extra }));
  register(tool);
}
afterEach(() => { vi.useRealTimers(); });
beforeEach(() => { vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input })); });

describe("one cost method within a financial year", () => {
  it("refuses a switch from a saved method mid-year, also with a confirmation", async () => {
    const tool = env();
    const lots = await savedFifo(tool, "2026-03-10", "2026-01-01", "2026-03-31", "2025-12-31");
    load([trade("2026-04-10", "Sell")]);
    const args = (extra: object) => ({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", lots, extra) });
    for (const extra of [{}, { ...reopened }, { ...reopened, method_change: change }]) refusedNamingBoth(await tool.run(args(extra)));
    expect(text(await tool.run(args({ ...reopened, method_change: change })))).toContain("2026-01-01 to 2026-12-31");
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it.each(["per trade", "monthly mixed"])("counts broker FIFO sales as FIFO before a %s plan", async kind => {
    const tool = env();
    await brokerFifo(tool, "2026-03-10", "2026-03-01", "2026-03-31", kind === "monthly mixed"
      ? { lightyear_account: "TESTACCT1", monthly_mixed: { month: "2026-03", reconciliation_id: "M-3", ...signoff } } : {});
    load([trade("2026-04-10", "Sell")]);
    const cost_basis = basis("weighted_average", "2026-03-31", [lot("2", 10000)]);
    const args = { file_path: file("2026-04-01", "2026-04-30"), cost_basis, ...(kind === "monthly mixed"
      ? { lightyear_account: "TESTACCT1", monthly_mixed: { month: "2026-04", reconciliation_id: cost_basis.reconciliation_id, ...signoff } } : {}) };
    expect(text(await tool.run(args))).toMatch(/gains report.*new start/);
    newStart(tool, "2026-03-31");
    refusedNamingBoth(await tool.run(args));
    refusedNamingBoth(await tool.run({ ...args, cost_basis: { ...cost_basis, method_change: change } }));
    expect((await tool.run({ ...args, cost_basis: { ...cost_basis, method: "fifo" } })).payload.plan_handle).toBeDefined();
  });

  it("refuses broker FIFO sales after weighted average, and weighted average after a FIFO sale shown only by its journal", async () => {
    const tool = env();
    load([trade("2026-03-10", "Sell")]);
    await ok(tool.book({ file_path: file("2026-01-01", "2026-03-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("4", 20000)]) }));
    register(tool);
    load([trade("2026-04-10", "Sell")], gains("2026-04-10"));
    newStart(tool, "2026-03-31", "OTHERACC");
    refusedNamingBoth(await tool.run({ file_path: file("2026-04-01", "2026-04-30", "OTHERACC"), capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" }));

    withoutPeriods();
    const legacy = env([{ id: 5, document_number: "LY:OR-OLD", title: "Lightyear Sell: 1.000000 AMD kasum/kahjum +50 EUR", effective_date: "2026-03-10", registered: true,
      postings: [{ type: "D", accounts_id: 1120, amount: 100 }, { type: "C", accounts_id: 1550, amount: 100 }] } as Journal]);
    refusedNamingBoth(await legacy.run({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", [lot("2", 10000)]) }));
  });

  it("repeats the check before the write", async () => {
    const tool = env();
    load([trade("2026-04-10", "Sell")]);
    const args = { file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", [lot("2", 10000)]) };
    const dry = await tool.run(args);
    expect(dry.payload.plan_handle, text(dry)).toBeDefined();
    tool.ledger.set(77, saleJournal("2026-03-10", { id: 77 }));
    refusedNamingBoth(await tool.run({ ...args, dry_run: false, plan_handle: dry.payload.plan_handle }));
    const plan = planCostMethod([{ date: "2026-04-10", cost_basis: { method: "weighted_average" } }], methodEvidence(entries(tool)));
    expect(plan).toMatchObject({ hold: expect.stringMatching(/weighted average.*FIFO/) });
    expect(tool.create).not.toHaveBeenCalled();
  });
});

/** A registered broker sale of 100 with a cost of 100, known only from its journal. */
const saleJournal = (day: string, extra: object = {}) => ({ id: 5, document_number: "LY:OR-OLD", title: "Lightyear Sell: 1.000000 AMD kasum/kahjum +0 EUR", effective_date: day,
  registered: true, is_deleted: false, postings: [{ type: "D", accounts_id: 1120, amount: 100 }, { type: "C", accounts_id: 1550, amount: 100 }], ...extra }) as Journal;

describe("contradicting or incomplete evidence of the method", () => {
  it.each(["2026-01-12", "2026-03-10"])("holds a switch after a broker sale of %s contradicts the last checkpoint, and continues the checkpoint's method", async day => {
    const tool = env();
    load([trade("2026-01-12", "Sell")]);
    const january = await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("4", 20000)]) }));
    register(tool);
    const [booked] = entries(tool);
    load([trade("2026-04-10", "Sell")]);
    const april = (method: string, extra: object, lots = january.cost_basis!.closing_lots) => tool.run({ file_path: file("2026-04-01", "2026-04-30"),
      cost_basis: basis(method, "2026-03-31", method === "fifo" ? [lot("3", 15000)] : lots, extra) });
    for (const journals of [[booked!, saleJournal(day)], [saleJournal(day), booked!]]) {
      tool.ledger.clear();
      for (const j of journals) tool.ledger.set(j.id!, j);
      refusedNamingBoth(await april("fifo", reopened));
      expect(text(await april("weighted_average", {}))).toContain("differs from the investment postings");
      const unexplained = await april("weighted_average", {}, [lot("1", 5000)]);
      expect(unexplained.payload.plan_handle).toBeUndefined();
      expect(text(unexplained)).toMatch(new RegExp(`${day}.*FIFO.*new start`));
    }
    newStart(tool, "2026-03-31");
    const paid = await ok(tool.book({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", january.cost_basis!.closing_lots, reopened) }));
    register(tool);
    load([trade("2026-05-11", "Sell")]);
    const may = await tool.run({ file_path: file("2026-05-01", "2026-05-31"), cost_basis: basis("weighted_average", "2026-04-30", paid.cost_basis!.closing_lots) });
    expect(may.payload.plan_handle, text(may)).toBeDefined();
  });

  it("lets a company switched mid-year by an earlier version continue with weighted average", async () => {
    const tool = env();
    load([trade("2026-04-10", "Sell")]);
    const april = await ok(tool.book({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", [lot("4", 20000)]) }));
    register(tool);
    const old = saleJournal("2026-03-10");
    tool.ledger.set(5, old);

    load([trade("2026-05-11", "Sell")]);
    const may = (method: string) => tool.run({ file_path: file("2026-05-01", "2026-05-31"), cost_basis: basis(method, "2026-04-30", method === "fifo" ? [lot("3", 15000)] : april.cost_basis!.closing_lots) });
    const next = await may("weighted_average");
    expect(next.payload.plan_handle, text(next)).toBeDefined();
    refusedNamingBoth(await may("fifo"));
  });

  it("does not count a cash fund sold at par as FIFO, but does count one sold with the broker's cost", async () => {
    const fund = trade("2026-03-10", "Sell").map((v, i) => i === 2 ? "BRICEKSP" : i === 3 ? "IE00BCRY6557" : v);
    // The broker's cost 99 and fee 1 have the same debit and credit amounts as a sale at par.
    const brokerCost = gains("2026-03-10").replace(",AMD,AMD," + isin, ",BRICEKSP,BRICEKSP,IE00BCRY6557").replace("50.00,100.00,50.00", "99.00,100.00,1.00");
    for (const report of [undefined, brokerCost]) {
      const tool = env();

      load([fund], report);
      await ok(tool.book({ file_path: file("2026-03-01", "2026-03-31"), skip_tickers: "none", ...(report ? { capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" } : {}) }));
      register(tool);
      if (report) newStart(tool, "2026-03-31");
      load([trade("2026-04-10", "Buy")]);
      const first = await tool.run({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", []) });
      if (report) refusedNamingBoth(first);
      else expect(first.payload.plan_handle, text(first)).toBeDefined();
    }
  });

  it.each([
    ["another reference", saleJournal("2026-03-10", { document_number: "LY:SALE-1" }), false],
    ["an unrelated bracketed ending", saleJournal("2026-03-10", { title: "Lightyear Sell: 1.000000 AMD kasum/kahjum +0 EUR [kontrollitud]" }), false],
    ["only its USD pool record", saleJournal("2026-03-10", { document_number: "LY:SALE-1", title: "Müük" }), true],
  ])("recognises a broker FIFO sale by %s", async (_name, journal, pooled) => {
    const tool = env([journal]);
    if (pooled) {
      const event = { record: "event" as const, pool_key: POOL_KEY, ref: "SALE-1", ts: Date.parse("2026-03-10T10:00:00Z") / 1000, kind: "sell_in" as const, usd_cents: 12500, eur_cents: 10000,
        document_number: "LY:SALE-1", journal_id: 5, journal_broker_net_cents: 10000, effective_date: "2026-03-10", source_digest: "d", recorded_at: "t",
        postings: [{ accounts_id: 1120, accounts_dimensions_id: null, type: "D" as const, amount_cents: 10000 }, { accounts_id: 1550, accounts_dimensions_id: null, type: "C" as const, amount_cents: 10000 }] };
      earlierPoolStore.upsert([{ ...event, state: "committed" }]);
      savePeriods(earlierPeriods(entries(tool)), "t");
    }
    load([trade("2026-04-10", "Sell")]);
    const plan = (method: string) => tool.run({ file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis(method, "2026-03-31", [lot("2", 10000)]) });
    refusedNamingBoth(await plan("weighted_average"));
    const same = await plan("fifo");
    expect(same.payload.plan_handle, text(same)).toBeDefined();
  });
});

describe("change of cost method at the start of a financial year", () => {
  it("needs the confirmation, saves it, continues without it and changes back only under the same rules", async () => {
    vi.useFakeTimers({ now: Date.parse("2027-12-31"), toFake: ["Date"] });
    const tool = env();
    const old = await savedFifo(tool, "2025-03-10", "2025-01-01", "2025-12-31", "2024-12-31");
    load([trade("2026-01-12", "Sell"), trade("2026-01-20", "Sell")]);
    const january = (extra: object) => ({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", old, extra) });
    refusedNamingBoth(await tool.run(january(reopened)));
    expect((await tool.run(january({ ...reopened, method_change: { ...change, comparatives_considered: false } }))).result.isError).toBe(true);
    expect((await tool.run(january({ ...reopened, method_change: { ...change, reason: "" } }))).result.isError).toBe(true);
    expect(text(await tool.run(january({ ...reopened, method_change: { ...change, from: "weighted_average" } })))).toContain("both the old and the new method");
    // E6 keeps the lots and changes only the company's cost method.
    expect((await tool.run(january({ method_change: change }))).payload.plan_handle).toBeDefined();

    const dry = await tool.run(january({ ...reopened, method_change: change }));
    expect(dry.payload.method_change, text(dry)).toMatchObject({ ...change, to: "weighted_average", as_of: "2025-12-31",
      financial_year: { from: "2026-01-01", to: "2026-12-31" } });
    expect(dry.payload.method_change!.owner_note).toMatch(/tell the owner.*comparative figures.*opening retained earnings.*accountant/);
    const altered = await tool.run({ ...january({ ...reopened, method_change: { ...change, reason: "Another reason" } }), dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(text(altered)).toContain("plan_drift");
    expect(tool.create).toHaveBeenCalledOnce();

    const booked = await ok(tool.book(january({ ...reopened, method_change: change })), 2);
    register(tool);
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    expect(earlierTradeStore.read()).toEqual([]);

    load([trade("2026-02-10", "Sell")]);
    const february = (method: string, extra: object = {}) => ({ file_path: file("2026-02-01", "2026-02-28"),
      cost_basis: basis(method, "2026-01-31", method === "fifo" ? [lot("1", 5000)] : booked.cost_basis!.closing_lots, extra) });
    const back = { from: "weighted_average", reason: "The owner reconsidered", comparatives_considered: true };
    refusedNamingBoth(await tool.run(february("fifo", { reconciliation_id: "BACK" })));
    refusedNamingBoth(await tool.run(february("fifo", { reconciliation_id: "BACK", method_change: back })));
    expect(text(await tool.run(february("weighted_average", { method_change: change })))).toContain("Continue without method_change");
    const next = await ok(tool.book(february("weighted_average")));
    expect(next.method_change).toBeUndefined();
    register(tool);

    load([trade("2027-01-11", "Buy")]);
    const newYear = (extra: object) => ({ file_path: file("2027-01-01", "2027-01-31"), cost_basis: basis("fifo", "2026-12-31", [], extra) });
    refusedNamingBoth(await tool.run(newYear(reopened)));
    const returned = await tool.run(newYear({ reconciliation_id: "BACK", method_change: back }));
    expect(returned.payload.plan_handle, text(returned)).toBeDefined();
  });

  it("uses the company's own financial year", async () => {
    const closing = { id: 1, operation_type: "YEAR_CLOSING", title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.07.2024-30.06.2025)",
      effective_date: "2025-06-30", registered: true, postings: [] } as unknown as Journal;
    for (const [as_of, from, to, day, allowed] of [
      ["2025-12-31", "2026-01-01", "2026-01-31", "2026-01-12", false], ["2026-06-30", "2026-07-01", "2026-07-31", "2026-07-13", true],
    ] as const) {
      const tool = env([closing]);

      await brokerFifo(tool, "2025-09-10", "2025-09-01", "2025-09-30");
      newStart(tool, "2025-09-30");
      load([trade(day, "Sell")]);
      const { dry, exec } = await tool.book({ file_path: file(from, to), cost_basis: basis("weighted_average", as_of, [lot("2", 10000)], { method_change: change }) });
      if (allowed) {
        expect(dry.payload.method_change?.financial_year, text(dry)).toEqual({ from: "2026-07-01", to: "2027-06-30", source: "native_pattern" });
        expect(exec.payload.method_change?.status, text(exec)).toBe("recorded");
      } else refusedNamingBoth(dry);
    }
  });

  const januaryChange = (extra: object = {}) => ({ file_path: file("2026-01-01", "2026-01-31"),
    cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)], { method_change: change, ...extra }) });
  const juneClose = (period: string) => ({ id: 1, operation_type: "YEAR_CLOSING", title: `Aruandeperioodi tulemuse kinnitamine (periood: ${period})`,
    effective_date: "2025-06-30", registered: true, postings: [] }) as unknown as Journal;

  it.each(["01.07.2024\u201330.06.2025", "01.07.2024 kuni 30.06.2025"])("refuses the change, not ordinary booking, after a closing entry for %s", async period => {
    const tool = env([juneClose(period)]);
    load([trade("2026-01-12", "Sell")]);
    const dry = await tool.run(januaryChange());
    refusedNamingBoth(dry);
    expect(text(dry)).toContain("cannot be read");
    const ordinary = await tool.run(januaryChange({ method: "fifo", method_change: undefined }));
    expect(ordinary.payload.plan_handle, text(ordinary)).toBeDefined();
  });

  const closePostings = (credit: number) => [{ type: "D", accounts_id: 9000, amount: 10 }, { type: "C", accounts_id: credit, amount: 10 }];
  const handClose = (credit: number) => ({ ...juneClose("01.07.2024-30.06.2025"), operation_type: "ENTRY", postings: closePostings(credit) }) as Journal;
  it.each([
    ["a closing entry appears", 1, undefined, juneClose("01.07.2024-30.06.2025")],
    ["an entry becomes a closing entry by its postings", 1, handClose(1120), handClose(2970)],
    ["a closing entry appears after the first journal", 2, undefined, juneClose("01.07.2024-30.06.2025")],
  ] as const)("stops when %s", async (_name, review, before, after) => {
    const tool = env(before ? [before] : []);
    const accounts = await tool.api.readonly.getAccounts();
    accounts.push(...[["9000", "Tulemus"], ["2970", "Aruandeaasta kasum (kahjum)"]].map(([id, name]) => ({ ...accounts[0], id: Number(id), code: id, title_est: name, name_est: name })));
    load([trade("2026-01-12", "Sell"), trade("2026-01-20", "Sell")]);
    const dry = await tool.run(januaryChange());
    expect(dry.payload.plan_handle, text(dry)).toBeDefined();
    if (review === 1) tool.api.journals.listAllWithPostings.mockImplementationOnce(async () => {
      const reviewed = entries(tool);
      tool.ledger.set(1, after);
      return reviewed;
    });
    else {
      const create = tool.create.getMockImplementation()!;
      tool.create.mockImplementationOnce(async payload => { const made = await create(payload); tool.ledger.set(1, after); return made; });
    }
    const exec = await tool.run({ ...januaryChange(), dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(text(exec)).toContain("lightyear_books_changed");
    expect(tool.create).toHaveBeenCalledTimes(review - 1);
  });

  it("needs no adjustment when the last position was empty", async () => {
    const tool = env();
    load([trade("2025-03-10", "Sell")]);
    await ok(tool.book({ file_path: file("2025-01-01", "2025-12-31"), cost_basis: basis("fifo", "2024-12-31", [lot("1", 5000, "2024-11-30")]) }));
    register(tool);
    load([trade("2026-01-12", "Buy")]);
    expect((await tool.run(januaryChange({ lots: [] }))).payload.plan_handle).toBeDefined();
    const dry = await tool.run(januaryChange({ lots: [], ...reopened }));
    expect(dry.payload.plan_handle, text(dry)).toBeDefined();
  });

  it.each([
    [1, new HttpError("rejected", 400, "POST", "/journals")], [1, new Error("socket closed")], [2, new HttpError("rejected", 400, "POST", "/journals")],
  ] as const)("keeps the change when journal %d fails", async (failing, failure) => {
    const tool = env();
    load([trade("2026-01-12", "Sell"), trade("2026-01-20", "Sell")]);
    const create = tool.create.getMockImplementation()!;
    let call = 0;
    tool.create.mockImplementation(async payload => { if (++call === failing) throw failure; return create(payload); });
    const { dry, exec } = await tool.book(januaryChange());
    expect(dry.payload.method_change, text(dry)).not.toHaveProperty("status");
    expect(exec.payload.method_change?.status, text(exec)).toBe("recorded");
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    if (failure instanceof HttpError && failing === 1) expect(text(await tool.run(januaryChange()))).toMatch(/already uses weighted average since 2026-01-01.*Continue without method_change/);
  });

  it("creates nothing when the change cannot be saved", async () => {
    const tool = env();
    load([trade("2026-01-12", "Sell")]);
    const { plan_handle } = (await tool.run(januaryChange())).payload;
    const save = vi.spyOn(costMethodPeriods, "replace").mockImplementation(() => { throw new Error("disk full"); });
    const exec = await tool.run({ ...januaryChange(), dry_run: false, plan_handle });
    save.mockRestore();
    expect(exec.payload.method_change?.status, text(exec)).toBe("not_recorded");
    expect(tool.create).not.toHaveBeenCalled();
    expect(storedPeriods()).toEqual([]);
  });

  it("reads the same periods from what v0.64.0 saved with the first trade", async () => {
    const tool = env();
    const old = await savedFifo(tool, "2025-03-10", "2025-01-01", "2025-12-31", "2024-12-31");
    load([trade("2026-01-12", "Sell")]);
    const january = await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", old, { ...reopened, method_change: change }) }));
    register(tool);
    const journal = entries(tool).find(j => j.effective_date === "2026-01-12")!;
    earlierTradeStore.upsert([{ reference: "OR-2026-01-12", date: "2026-01-12", kind: "Sell", journal_id: journal.id!,
      cost_basis: { method: "weighted_average", as_of: "2025-12-31" }, method_change: { ...change, from: "fifo", comparatives_considered: true } }]);
    withoutPeriods();
    savePeriods(earlierPeriods(entries(tool)), "t");
    load([trade("2026-02-10", "Sell")]);
    const february = (method: string, lots: unknown[]) => ({ file_path: file("2026-02-01", "2026-02-28"), cost_basis: basis(method, "2026-01-31", lots) });
    refusedNamingBoth(await tool.run(february("fifo", [lot("3", 15000)])));
    expect(text(await tool.run({ file_path: file("2025-12-01", "2025-12-31"), cost_basis: basis("weighted_average", "2025-11-30", old) }))).not.toContain("plan_handle");
    await ok(tool.book(february("weighted_average", january.cost_basis!.closing_lots)));
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
  });

  it("refuses when the books cannot show the year start", async () => {
    // Income from October with nothing older may be a long first financial year.
    const tool = env([{ id: 1, document_number: "ARVE-1", title: "Tulu", effective_date: "2025-10-05", registered: true,
      postings: [{ type: "D", accounts_id: 1120, amount: 10 }, { type: "C", accounts_id: 8400, amount: 10 }] } as Journal]);
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((a: { id: number }) => a.id === 8400).account_type_est = "Tulud";
    load([trade("2026-01-12", "Sell")]);
    const dry = await tool.run({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)], { method_change: change }) });
    refusedNamingBoth(dry);
    expect(text(dry)).toContain("annual report");
  });

  it("does not leave another Lightyear account on the old method", async () => {
    const tool = env();
    await brokerFifo(tool, "2025-09-10", "2025-09-01", "2025-09-30");
    newStart(tool, "2025-09-30", "OTHERACC");
    load([trade("2025-10-10", "Sell")], gains("2025-10-10"));
    await ok(tool.book({ file_path: file("2025-10-01", "2025-10-31", "OTHERACC"), capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" }));
    register(tool);
    newStart(tool, "2025-12-31");
    newStart(tool, "2025-12-31", "OTHERACC");
    load([trade("2026-01-12", "Sell")]);
    const booked = await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)], { method_change: change }) }));
    expect(booked.method_change).toMatchObject({ other_lightyear_accounts: ["OTHERACC"] });
    register(tool);
    load([trade("2026-02-10", "Sell")], gains("2026-02-10"));
    const other = { file_path: file("2026-02-01", "2026-02-28", "OTHERACC") };
    // These two accounts share a broker account. Reconcile January before testing February's method.
    expect(text(await tool.run({ ...other, capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" }))).toContain("Check investment entry");
    newStart(tool, "2026-01-31", "OTHERACC");
    refusedNamingBoth(await tool.run({ ...other, capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" }));
    refusedNamingBoth(await tool.run({ ...other, cost_basis: basis("fifo", "2026-01-31", [lot("2", 10000)]) }));
    const follows = await tool.run({ ...other, cost_basis: basis("weighted_average", "2026-01-31", [lot("2", 10000)]) });
    expect(follows.payload.plan_handle, text(follows)).toBeDefined();
  });

  it("loads older rows unchanged and rejects a malformed change", () => {
    const old = { reference: "OR-1", date: "2025-03-10", journal_id: 5, kind: "Sell", ticker: "AMD", isin,
      postings: [{ accounts_id: 1550, accounts_dimensions_id: null, type: "C", amount_cents: 5000 }] } as EarlierTrade;
    expect(isEarlierTrade(old)).toBe(true);
    expect(isEarlierTrade({ ...old, method_change: change as never })).toBe(false);
  });
});

describe("cost method of Lightyear's gains report", () => {
  const FIFO = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  const AVERAGE = "/tmp/LightyearCapitalGainsStatement-LY-TESTACCT1-2026-01-01,2026-12-31,et,AVERAGE_COST.csv";
  const sell = (day: string, capital_gains_file: string, extra: object = {}, from = day.slice(0, 8) + "01") => {
    load([trade(day, "Sell")], gains(day));
    return { file_path: file(from, day), capital_gains_file, ...extra };
  };
  const average = basis("weighted_average", "2026-03-31", [lot("2", 10000)]);
  const april = { file_path: file("2026-04-01", "2026-04-30"), cost_basis: average };
  const byAverage = { earlier_gains_method: { method: "weighted_average", owner_confirmed: true } };

  it("reads it from the name, asks when the name does not show it and refuses a contradiction", async () => {
    const tool = env();
    const run = (path: string, extra: object = {}) => tool.run(sell("2026-03-10", path, extra));
    expect((await run(FIFO)).payload.plan_handle).toBeDefined();
    expect((await run(AVERAGE.replace(".csv", " (1).csv"))).payload.plan_handle).toBeDefined();
    for (const name of ["/tmp/renamed-gains.csv", "/tmp/CapitalGainsStatement-gains,WAC.csv"]) {
      expect(text(await run(name))).toMatch(/Ask the user which method.*capital_gains_method/);
      expect((await run(name, { capital_gains_method: "weighted_average" })).payload.plan_handle).toBeDefined();
    }
    expect((await run(FIFO, { capital_gains_method: "fifo" })).payload.plan_handle).toBeDefined();
    expect(text(await run(FIFO, { capital_gains_method: "weighted_average" }))).toMatch(/name says FIFO/);
    expect(text(await run(AVERAGE, { capital_gains_method: "fifo" }))).toMatch(/name says weighted average/);
    load([trade("2026-03-10", "Buy")]);
    expect(text(await tool.run({ file_path: file("2026-03-01", "2026-03-31"), capital_gains_method: "fifo" }))).toMatch(/need a gains file/);
  });

  it("shows the method when only reading the report", async () => {
    const parser = setupPoolTool<{ method: string | null; note: string }>("parse_lightyear_capital_gains", {}, {});
    load([], gains("2026-03-10"));
    for (const [file_path, method, note] of [[FIFO, "fifo", /with FIFO/], [AVERAGE, "weighted_average", /with weighted average/], ["/tmp/renamed-gains.csv", null, /Ask the user/]] as const) {
      const { payload } = await parser.run({ file_path });
      expect(payload.method).toBe(method);
      expect(payload.note).toMatch(note);
    }
  });

  it("binds the method in the plan", async () => {
    const tool = env();
    const args = sell("2026-03-10", "/tmp/renamed-gains.csv", { capital_gains_method: "fifo" });
    const { plan_handle } = (await tool.run(args)).payload;
    expect(text(await tool.run({ ...args, capital_gains_method: "weighted_average", dry_run: false, plan_handle }))).toContain("plan_drift");
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("saves and names it, continues with a calculated weighted average and refuses FIFO", async () => {
    const tool = env();
    await ok(tool.book(sell("2026-03-10", AVERAGE)));
    expect(factsOf("sale_cost")).toMatchObject([{ kind: "sale_cost", key: keyOn("2026-03-10"), method: "weighted_average", cost_cents: 5000 }]);
    register(tool);
    expect(entries(tool)[0]!.title).toBe("Lightyear Sell: 1.000000 AMD kasum/kahjum +50 EUR (kaalutud keskmine)");
    newStart(tool, "2026-03-31");
    for (const journalOnly of [false, true]) {
      if (journalOnly) { removeFacts(factsOf("sale_cost")); withoutPeriods(); }
      load([trade("2026-04-10", "Sell")]);
      expect((await tool.run(april)).payload.plan_handle, String(journalOnly)).toBeDefined();
      refusedNamingBoth(await tool.run({ ...april, cost_basis: { ...average, method: "fifo" } }));
      refusedNamingBoth(await tool.run(sell("2026-04-10", FIFO)));
      expect((await tool.run(sell("2026-04-10", AVERAGE))).payload.plan_handle).toBeDefined();
    }
  });

  it("saves it with a mixed month, also when the month carries the year-start change", async () => {
    const tool = env();
    await ok(tool.book(sell("2025-11-10", FIFO)));
    register(tool);
    const month = (m: string) => ({ lightyear_account: "TESTACCT1", monthly_mixed: { month: m, reconciliation_id: "M-" + m, ...signoff } });
    const january = { ...sell("2026-01-12", AVERAGE, month("2026-01")), file_path: file("2026-01-01", "2026-01-31") };
    refusedNamingBoth(await tool.run(january));
    await ok(tool.book({ ...january, capital_gains_method_change: change }));
    expect(factsOf("sale_cost").find(row => row.day === "2026-01-12")).toMatchObject({ method: "weighted_average", cost_cents: 5000 });
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    register(tool);
    const february = { ...sell("2026-02-10", FIFO, month("2026-02")), file_path: file("2026-02-01", "2026-02-28") };
    refusedNamingBoth(await tool.run(february));
    expect((await tool.run({ ...february, capital_gains_file: AVERAGE })).payload.plan_handle).toBeDefined();
  });

  it("keeps the title of FIFO report sales and refuses the average cost report after them", async () => {
    const tool = env();
    await ok(tool.book(sell("2026-03-10", FIFO)));
    register(tool);
    expect(entries(tool)[0]!.title).toBe("Lightyear Sell: 1.000000 AMD kasum/kahjum +50 EUR");
    refusedNamingBoth(await tool.run(sell("2026-04-10", AVERAGE)));
  });

  it("changes from one report to the other only at the start of a financial year", async () => {
    const tool = env();
    await ok(tool.book(sell("2025-11-10", FIFO)));
    register(tool);
    const capital_gains_method_change = change;
    refusedNamingBoth(await tool.run(sell("2026-01-12", AVERAGE)));
    expect(text(await tool.run(sell("2026-02-10", AVERAGE, { capital_gains_method_change })))).toContain("2026-01-01 to 2026-12-31");
    const booked = await ok(tool.book(sell("2026-01-12", AVERAGE, { capital_gains_method_change })));
    expect(booked.method_change).toMatchObject({ from: "fifo", to: "weighted_average", as_of: "2025-12-31", status: "recorded" });
    expect(factsOf("sale_cost").find(row => row.day === "2026-01-12")).toMatchObject({ method: "weighted_average", cost_cents: 5000 });
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    register(tool);
    refusedNamingBoth(await tool.run(sell("2026-02-10", FIFO)));
    newStart(tool, "2026-03-31");
    load([trade("2026-04-10", "Sell")]);
    expect((await tool.run(april)).payload.plan_handle).toBeDefined();
  });

  it("takes the owner's statement about older sales once, saves it and changes nothing silently", async () => {
    const old = saleJournal("2026-03-10");
    const tool = env([old]);
    load([trade("2026-04-10", "Sell")]);
    expect(text(await tool.run(april))).toMatch(/count as FIFO \(latest 2026-03-10\).*earlier_gains_method/);
    for (const bad of [{ ...byAverage.earlier_gains_method, owner_confirmed: false }, { method: "weighted_average", through: "2026-02-28", owner_confirmed: true }]) {
      expect(text(await tool.run({ ...april, earlier_gains_method: bad }))).toMatch(/owner's confirmation/);
    }
    const payload = await ok(tool.book({ ...april, ...byAverage }));
    expect(payload.warnings!.join(" ")).toContain("owner's statement is saved");
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
    expect(tool.ledger.get(5)).toEqual(old);
    register(tool);
    load([trade("2026-05-10", "Sell")]);
    const may = { file_path: file("2026-05-01", "2026-05-31"), cost_basis: basis("weighted_average", "2026-04-30", payload.cost_basis!.closing_lots) };
    expect((await tool.run(may)).payload.plan_handle).toBeDefined();
    refusedNamingBoth(await tool.run(sell("2026-05-10", FIFO)));
  });

  it("saves the statement also when the statement file has nothing to book", async () => {
    const tool = env([saleJournal("2026-03-10")]);
    load([]);
    const { exec } = await tool.book({ file_path: file("2026-04-01", "2026-04-30"), ...byAverage });
    expect(exec.payload.mode, text(exec)).toBe("EXECUTED");
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("does not let the statement override a method that was recorded", async () => {
    const tool = env();
    await ok(tool.book(sell("2026-03-10", FIFO)));
    register(tool);
    load([trade("2026-04-10", "Sell")]);
    newStart(tool, "2026-03-31");
    for (const older of [false, true]) {
      if (older) withoutPeriods();
      expect(text(await tool.run({ ...april, ...byAverage }))).toMatch(/OR-20260310T100000-SELL.*is recorded with FIFO/s);
    }
  });

  it("stops an average cost report while older records contradict themselves, until the owner says which method was used", async () => {
    const tool = env();
    await ok(tool.book(sell("2026-03-10", AVERAGE)));
    register(tool);
    withoutPeriods();
    tool.ledger.set(5, saleJournal("2026-04-05"));
    expect(text(await tool.run(sell("2026-05-10", AVERAGE)))).toContain("Check investment entry 5");
    newStart(tool, "2026-04-30");
    const args = sell("2026-05-10", AVERAGE);
    expect(text(await tool.run(args))).toMatch(/contradict themselves.*2026-04-05.*earlier_gains_method/);
    await ok(tool.book({ ...args, ...byAverage }), 1);
    register(tool);
    expect((await tool.run(sell("2026-06-10", AVERAGE))).payload.plan_handle).toBeDefined();
  });

  it("rejects invalid saved methods", () => {
    const row = { reference: "OR-A", date: "2026-03-10", journal_id: 1, kind: "Sell", ticker: "AMD", isin,
      postings: [{ accounts_id: 1550, accounts_dimensions_id: null, type: "C", amount_cents: 5000 }] } as EarlierTrade;
    expect(isEarlierTrade({ ...row, gains_method: "weighted_average" })).toBe(true);
    for (const bad of [{ gains_method: "lifo" }, { gains_method: "fifo", kind: "Buy" }]) {
      expect(isEarlierTrade({ ...row, ...bad } as EarlierTrade)).toBe(false);
    }
    const later = since("2026-01-01");
    expect(validateCostMethodPeriods([later, fifo] as CostMethodPeriod[])).toHaveLength(2);
    for (const bad of [[later], [fifo, fifo], [fifo, since("2026-01-01", "fifo")], [fifo, { ...later, reason: undefined }], [fifo, { ...later, from: "2026-02-30" }], [{ method: "lifo", from: null }]]) {
      expect(() => validateCostMethodPeriods(bad as CostMethodPeriod[]), JSON.stringify(bad)).toThrow("Invalid");
    }
  });
});

describe("cost method per sale day, over all evidence", () => {
  const FIFO = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  const AVERAGE = "/tmp/CapitalGainsStatement-gains,AVERAGE_COST.csv";
  const run = (day: string, capital_gains_file: string, extra: object = {}, from = day.slice(0, 8) + "01", row = trade(day, "Sell")) => {
    load([row], gains(day));
    return { file_path: file(from, day), capital_gains_file, ...extra };
  };
  const january = { capital_gains_method_change: change };
  const usdSale = (day: string) => [day.split("-").reverse().join("/") + " 10:00:00", "OR-" + day, "AMD", isin, "Sell", "1", "USD", "125", "125", "0", "0", "125", "0"];
  const april = { file_path: file("2026-04-01", "2026-04-30"), cost_basis: basis("weighted_average", "2026-03-31", [lot("2", 10000)]) };
  const stated = (method = "weighted_average") => ({ earlier_gains_method: { method, owner_confirmed: true } });
  const createsWithoutAnswer = (tool: Env) => tool.create.mockRejectedValueOnce(new HttpError("timeout", "network", "POST", "/journals"));

  it("refuses a change from a day after which the old method was already used, in any account", async () => {
    const tool = env();
    await ok(tool.book({ ...run("2026-03-10", FIFO), file_path: file("2026-03-01", "2026-03-31") }));
    register(tool);
    readAccount("2025-12-31", "OTHERACC");
    const args = { ...run("2026-04-10", AVERAGE, january), file_path: file("2026-01-01", "2026-04-30", "OTHERACC") };
    refusedNamingBoth(await tool.run(args));
    // The same with a calculated new method.
    load([trade("2026-04-10", "Sell")]);
    refusedNamingBoth(await tool.run({ file_path: file("2026-01-01", "2026-04-30", "OTHERACC"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)], { ...reopened, method_change: change }) }));
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("repeats that check before the write", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    const args = run("2026-04-10", AVERAGE, january, "2026-01-01");
    // The FIFO sale appears at each possible reading of the journals during the execution, the last one included.
    const list = tool.api.journals.listAll as unknown as { mockImplementation: (read: () => Promise<Journal[]>) => void };
    let appearsAt = Infinity;
    let reads = 0;
    list.mockImplementation(async () => [...tool.ledger.values(), ...(++reads >= appearsAt ? [saleJournal("2026-03-10", { id: 77 })] : [])]);
    const create = tool.create.getMockImplementation()!;
    let readsBeforeWrite = 0;
    tool.create.mockImplementation(async payload => { readsBeforeWrite = reads; return create(payload); });
    let at = 0;
    while (!readsBeforeWrite) {
      appearsAt = Infinity;
      const { plan_handle } = (await tool.run(args)).payload;
      expect(plan_handle).toBeDefined();
      [reads, appearsAt] = [0, ++at];
      await tool.run({ ...args, dry_run: false, plan_handle });
      if (!readsBeforeWrite) costMethodPeriods.remove(["2026-01-01"]);
      expect(at).toBeLessThan(12);
    }
    // Only a sale that appears after the last reading can be missed.
    expect(at).toBe(readsBeforeWrite + 1);
    expect(at).toBeGreaterThan(2);
  });

  it("values a late sale with the method of its own year", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    await ok(tool.book(run("2026-01-12", AVERAGE, january)));
    register(tool);
    const late = await tool.run(run("2025-12-10", AVERAGE));
    expect(late.payload.plan_handle).toBeUndefined();
    expect(text(late)).toMatch(/recorded with FIFO.*changed to weighted average only on 2026-01-01/);
    expect((await tool.run(run("2025-12-10", FIFO))).payload.plan_handle).toBeDefined();
    refusedNamingBoth(await tool.run(run("2026-02-10", FIFO)));
    expect((await tool.run(run("2026-02-10", AVERAGE))).payload.plan_handle).toBeDefined();
  });

  it.each([["FIFO", FIFO, "fifo"], ["weighted average", AVERAGE, "weighted_average"]])("saves the method of a USD sale kept in USD (%s)", async (_name, report, method) => {
    const tool = env([], "2025-12-31");
    await ok(tool.book(run("2026-03-10", report, {}, "2026-01-01", usdSale("2026-03-10"))));
    register(tool);
    expect(tool.store.read()).toContainEqual(expect.objectContaining({ kind: "sale_cost", key: keyOn("2026-03-10", "USD"), method, cost_cents: 5000 }));
    refusedNamingBoth(await tool.run(run("2026-04-10", method === "fifo" ? AVERAGE : FIFO)));
    if (method !== "fifo") return;
    newStart(tool, "2026-03-31");
    load([trade("2026-04-10", "Sell")]);
    expect(text(await tool.run({ ...april, ...stated() }))).toMatch(/is recorded with FIFO/);
  });

  /** The journal is created and registered, but the readback fails. */
  const interruptPool = async (tool: Env, args: object) => {
    const { plan_handle } = (await tool.run(args as Record<string, unknown>)).payload;
    tool.api.journals.get.mockRejectedValueOnce(new Error("unavailable"));
    const exec = await tool.run({ ...args, dry_run: false, plan_handle });
    register(tool);
    return exec;
  };

  it("counts an interrupted USD sale against the owner's statement", async () => {
    const tool = env([], "2025-12-31");
    await interruptPool(tool, run("2026-03-10", FIFO, {}, "2026-01-01", usdSale("2026-03-10")));
    expect(tool.store.read()).toContainEqual(expect.objectContaining({ kind: "unfinished", number: entries(tool)[0]!.document_number }));
    for (const older of [false, true]) {
      if (older) withoutPeriods();
      const april = await tool.run(run("2026-04-10", AVERAGE, stated()));
      expect(april.payload.plan_handle).toBeUndefined();
      expect(text(april)).toMatch(/OR-20260310T100000-SELL.*is recorded with FIFO/s);
    }
  });

  it("requires another preview when the list of sales grows, even if the method still fits", async () => {
    const tool = env([saleJournal("2026-03-10")]);
    const args = run("2026-04-10", AVERAGE, stated());
    const { plan_handle } = (await tool.run(args)).payload;
    tool.ledger.set(6, saleJournal("2026-02-01", { id: 6, document_number: "LY:OR-OTHER" }));
    const exec = await tool.run({ ...args, dry_run: false, plan_handle });
    expect(exec.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(tool.create).not.toHaveBeenCalled();
    expect(storedPeriods()).toEqual([]);
    expect(text(await tool.run(args))).toContain("Check investment entry 5");
    newStart(tool, "2026-03-31");
    await ok(tool.book(args));
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
    expect(JSON.stringify(factsOf("sale_cost"))).not.toContain("OR-OTHER");
    // A sale that names another method stops the approved plan.
    const other = env([saleJournal("2026-03-10")]);
    withoutPeriods();

    const second = (await other.run(args)).payload.plan_handle;
    const late = saleJournal("2026-02-01", { id: 7, document_number: "LY:" + keyOn("2026-02-01", "USD") });
    accountFacts.upsert([{ ...scope, kind: "sale_cost", key: keyOn("2026-02-01", "USD"), method: "fifo", day: "2026-02-01", cost_cents: 10000 }]);
    other.ledger.set(7, late);
    await other.run({ ...args, dry_run: false, plan_handle: second });
    expect(other.create).not.toHaveBeenCalled();
    expect(storedPeriods()).toEqual([]);
  });

  it("keeps the owner's statement when the draft booked with it is deleted", async () => {
    const tool = env([saleJournal("2026-03-10")], "2026-03-31");
    load([trade("2026-04-10", "Buy")]);
    const purchase = { file_path: file("2026-04-01", "2026-04-30") };
    await ok(tool.book({ ...purchase, ...stated() }));
    refusedNamingBoth(await tool.run(run("2026-05-10", FIFO)));
    [...tool.ledger.values()].find(j => j.effective_date === "2026-04-10")!.is_deleted = true;
    load([trade("2026-04-10", "Buy")]);
    expect((await tool.run(purchase)).payload.plan_handle).toBeDefined();
    heldForEarlierOrder(await tool.run(run("2026-05-10", FIFO)), "2026-04-10");
    load([trade("2026-04-10", "Buy")]);
    await ok(tool.book(purchase));
    refusedNamingBoth(await tool.run(run("2026-05-10", FIFO)));
  });

  it("lets the owner correct the method of a first sale that was never created", async () => {
    const tool = env();
    createsWithoutAnswer(tool);
    await tool.book(run("2026-01-12", AVERAGE));
    expect(entries(tool)).toHaveLength(0);
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
    const february = () => run("2026-02-10", FIFO);
    const refused = await tool.run(february());
    expect(text(refused)).toMatch(/lightyear_write_unfinished/);
    heldForEarlierOrder(await tool.run({ ...february(), ...missing() }), "2026-01-12");
    refusedNamingBoth(await tool.run(run("2026-01-12", FIFO, missing())));
    // A real late arrival has the exact date, number and amounts sent.
    const sent = tool.create.mock.calls[0]![0];
    tool.ledger.set(88, { ...sent, id: 88, registered: true } as Journal);
    expect(text(await tool.run({ ...february(), ...stated("fifo") }))).toMatch(/OR-20260112T100000-SELL.*is recorded with weighted average/s);
    tool.ledger.clear();
    const corrected = await ok(tool.book(run("2026-01-12", FIFO, { ...stated("fifo"), ...missing() })));
    expect(corrected.warnings!.join(" ")).toMatch(/statement is saved/s);
    expect(factsOf("unfinished")).toEqual([]);
    expect(storedPeriods()).toEqual([fifo]);
    await ok(tool.book(february()));
    refusedNamingBoth(await tool.run(run("2026-03-10", AVERAGE)));
  });

  it("uses the calculated cost after the report sale was rejected", async () => {
    const tool = env();
    tool.create.mockRejectedValueOnce(new HttpError("rejected", 400, "POST", "/journals"));
    await tool.book(run("2026-01-12", FIFO));
    expect(entries(tool)).toHaveLength(0);
    load([trade("2026-01-12", "Sell")]);
    const first = await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("fifo", "2025-12-31", [lot("2", 12000)]) }));
    expect(first.results[0]?.cost_basis).toBe(60);
    register(tool);
    load([trade("2026-02-10", "Sell")]);
    const next = await ok(tool.book({ file_path: file("2026-02-01", "2026-02-28") }));
    expect(next.results[0]?.cost_basis).toBe(60);
  });

  it("does not bind a replacement journal to an interrupted sale", async () => {
    const tool = env();
    await interruptPool(tool, run("2026-03-10", AVERAGE));
    const draft = entries(tool)[0]!;
    expect(factsOf("unfinished")).toMatchObject([{ number: draft.document_number }]);
    draft.is_deleted = true;
    tool.ledger.set(55, { ...draft, id: 55, is_deleted: false });
    expect((await tool.run(run("2026-04-10", AVERAGE))).payload.plan_handle).toBeDefined();
    expect((await tool.book(run("2026-03-10", AVERAGE))).exec.payload).toMatchObject({ created: 0, duplicates_skipped: 1 });
    expect(factsOf("unfinished")).toEqual([]);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("keeps a change made with an interrupted USD sale, reports it as saved and does not hold later sales", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    const exec = await interruptPool(tool, run("2026-01-12", AVERAGE, january, undefined, usdSale("2026-01-12")));
    expect(text(exec)).toContain("lightyear_entry_unverified");
    expect(exec.payload.method_change!.status).toBe("recorded");
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    expect((await tool.run(run("2026-02-10", AVERAGE))).payload.plan_handle).toBeDefined();
    refusedNamingBoth(await tool.run(run("2026-02-10", FIFO)));
    load([usdSale("2026-01-12")], gains("2026-01-12"));
    await tool.book({ file_path: file("2026-01-01", "2026-01-12"), capital_gains_file: AVERAGE });
    expect(factsOf("unfinished")).toEqual([]);
    expect(factsOf("sale_cost")).toContainEqual(expect.objectContaining({ key: keyOn("2026-01-12", "USD"), method: "weighted_average" }));
  });

  it("keeps the change and holds later sales until an interrupted mixed month is resolved", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    createsWithoutAnswer(tool);
    const month = { lightyear_account: "TESTACCT1", monthly_mixed: { month: "2026-01", reconciliation_id: "M-1", ...signoff } };
    await tool.book({ ...run("2026-01-12", AVERAGE, { ...january, ...month }, undefined, usdSale("2026-01-12")), file_path: file("2026-01-01", "2026-01-31") });
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    for (const file of [FIFO, AVERAGE]) expect(text(await tool.run(run("2026-02-10", file)))).toContain("lightyear_write_unfinished");
    heldForEarlierOrder(await tool.run(run("2026-02-10", AVERAGE, missing())), "2026-01-12");
    await ok(tool.book({ ...run("2026-01-12", AVERAGE, { ...missing(), ...month }, undefined, usdSale("2026-01-12")), file_path: file("2026-01-01", "2026-01-31") }));
    refusedNamingBoth(await tool.run(run("2026-02-10", FIFO)));
    expect((await tool.run(run("2026-02-10", AVERAGE))).payload.plan_handle).toBeDefined();
  });

  it("keeps a change when its first draft is deleted and only a USD sale follows", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    await ok(tool.book(run("2026-01-12", AVERAGE, january)));
    await ok(tool.book(run("2026-04-10", AVERAGE, {}, "2026-04-01", usdSale("2026-04-10"))));
    [...tool.ledger.values()].find(j => j.effective_date === "2026-01-12")!.is_deleted = true;
    await ok(tool.book(run("2026-01-12", AVERAGE)));
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    refusedNamingBoth(await tool.run(run("2026-05-10", FIFO)));
  });

  it("lets the owner take back a change that no booked trade uses", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    await ok(tool.book(run("2026-01-12", AVERAGE, january)));
    expect(text(await tool.run(run("2026-02-10", FIFO, stated("fifo"))))).toMatch(/OR-20260112T100000-SELL.*is recorded with weighted average/s);
    [...tool.ledger.values()].find(j => j.effective_date === "2026-01-12")!.is_deleted = true;
    await ok(tool.book(run("2026-01-12", FIFO, stated("fifo"))));
    expect(storedPeriods()).toEqual([fifo]);
  });

  it("does not repeat an interrupted sale whose journal is unknown", async () => {
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    createsWithoutAnswer(tool);
    const { exec } = await tool.book(run("2026-01-12", AVERAGE, january));
    expect(exec.payload.method_change!.status).toBe("recorded");
    expect(text(await tool.run(run("2026-02-10", AVERAGE)))).toContain("lightyear_write_unfinished");
    expect((await tool.run(run("2026-01-12", AVERAGE))).payload.plan_handle).toBeUndefined();
  });

  it("gives a cash fund sold at par no method and no change to carry", async () => {
    const fund = trade("2026-01-12", "Sell").map((v, i) => i === 2 ? "BRICEKSP" : i === 3 ? "IE000GWTNRJ7" : v);
    const tool = env();
    await ok(tool.book(run("2025-11-10", FIFO)));
    register(tool);
    load([fund], gains("2026-01-20"));
    const args = { file_path: file("2026-01-01", "2026-01-31"), capital_gains_file: AVERAGE, skip_tickers: "none" };
    await ok(tool.book(args));
    expect(entries(tool).find(row => row.effective_date === "2026-01-12")?.title).toContain("Lightyear Cash-Equivalent Sell:");
    expect(factsOf("sale_cost").find(row => row.day === "2026-01-12")).toBeUndefined();
    expect((await tool.run(run("2026-02-10", FIFO))).payload.plan_handle).toBeDefined();
  });

  it("warns about an already booked sale when the report uses another method", async () => {
    const tool = env();
    await ok(tool.book(run("2026-03-10", FIFO)));
    register(tool);
    const again = await tool.run(run("2026-03-10", AVERAGE));
    expect(again.payload).toMatchObject({ duplicates_skipped: 1 });
    expect(again.payload.warnings!.join(" ")).toMatch(/already booked with FIFO, but the gains file uses weighted average.*OR-20260310T100000-SELL/s);
    expect((await tool.run(run("2026-03-10", FIFO))).payload.warnings?.join(" ") ?? "").not.toMatch(/already booked with/);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("does not take an already booked purchase for a sale", async () => {
    const tool = env();
    load([trade("2026-03-10", "Buy")]);
    await ok(tool.book({ file_path: file("2026-03-01", "2026-03-31"), cost_basis: basis("fifo", "2026-02-28", []) }));
    register(tool);
    const again = await tool.run(run("2026-03-10", AVERAGE, {}, undefined, trade("2026-03-10", "Buy")));
    expect(again.payload, text(again)).toMatchObject({ duplicates_skipped: 1 });
    expect(again.payload.warnings?.join(" ") ?? "").not.toMatch(/already booked with/);
  });
});

describe("the saved method against the books, checked again before every write", () => {
  const FIFO = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  const AVERAGE = "/tmp/CapitalGainsStatement-gains,AVERAGE_COST.csv";
  const sale = (day: string, capital_gains_file = FIFO, extra: object = {}) => {
    load([trade(day, "Sell")], gains(day));
    return { file_path: file(day.slice(0, 8) + "01", day), capital_gains_file, ...extra };
  };
  const january = { capital_gains_method_change: change };
  const stated = (method = "fifo") => ({ earlier_gains_method: { method, owner_confirmed: true } });
  const empty = (month: string, extra: object) => { load([]); return { file_path: file(month + "-01", month + "-28"), ...extra }; };
  const close = { id: 1, operation_type: "YEAR_CLOSING", title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.07.2024-30.06.2025)",
    effective_date: "2025-06-30", registered: true, postings: [] } as unknown as Journal;
  const bookNovember = async (tool: Env) => { await ok(tool.book(sale("2025-11-10"))); register(tool); };
  /** The answer to the creation is lost. Returns the journal, which shows up later. */
  const lostSale = async (tool: Env, args: Record<string, unknown>) => {
    let sent: unknown;
    tool.create.mockImplementationOnce(async payload => { sent = payload; throw new HttpError("timeout", "network", "POST", "/journals"); });
    await tool.book(args);
    return { ...sent as Journal, id: 19, is_deleted: false, registered: true } as Journal;
  };
  /** Adds a journal to the books just before the given reading of the list. */
  const appearsAt = (tool: Env, journal: Journal, reading: number) => {
    let reads = 0;
    tool.api.journals.listAll.mockImplementation(async () => { if (++reads === reading) tool.ledger.set(journal.id!, journal); return [...tool.ledger.values()]; });
    return () => reads;
  };

  it.each([["with a sale", false], ["with nothing to book", true]])("checks the financial year again before the change is saved, %s", async (_name, nothing) => {
    const tool = env();
    await bookNovember(tool);
    const args = sale("2026-01-12", AVERAGE, january);
    if (nothing) load([]);
    const { plan_handle } = (await tool.run(args)).payload;
    expect(plan_handle).toBeDefined();
    // The closing entry shows up right after the first reading of the financial year.
    let readings = 0;
    tool.api.journals.listAllWithPostings.mockImplementation(async () => { const now = [...tool.ledger.values()]; if (++readings === 1) tool.ledger.set(1, close); return now; });
    const exec = await tool.run({ ...args, dry_run: false, plan_handle });
    expect(text(exec)).not.toContain('"status":"recorded"');
    expect(storedPeriods()).toEqual([fifo]);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("holds bookings when the books later show another financial year, and lets the owner correct the change", async () => {
    const tool = env();
    await bookNovember(tool);
    await tool.book(empty("2026-01", { ...january, capital_gains_file: AVERAGE }));
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
    tool.ledger.set(1, close);
    const held = await tool.run(sale("2026-02-12", AVERAGE));
    expect(held.payload.plan_handle).toBeUndefined();
    expect(text(held)).toMatch(/2026-01-01.*2025-07-01.*2026-06-30.*earlier_gains_method/s);
    await ok(tool.book(sale("2026-02-12", FIFO, stated())));
    expect(storedPeriods()).toEqual([fifo]);
  });

  it("holds when a booked trade shows another method than the saved one, until it is settled", async () => {
    const tool = env();
    const late = await lostSale(tool, sale("2026-01-12", AVERAGE));
    await tool.book(empty("2026-02", { ...stated(), ...missing() }));
    expect(storedPeriods()).toEqual([fifo]);
    tool.ledger.set(19, late);
    const february = await tool.run(sale("2026-02-10"));
    expect(february.payload.plan_handle).toBeUndefined();
    expect(text(february)).toMatch(/OR-20260112T100000-SELL.*2026-01-12.*weighted average.*FIFO/s);
    // No trade is booked with FIFO, so the owner can take the correction back.
    await tool.book(empty("2026-02", stated("weighted_average")));
    await ok(tool.book(sale("2026-02-10", AVERAGE)));
  });

  it("stops before the write when such a trade shows up during the execution", async () => {
    const tool = env();
    const late = await lostSale(tool, sale("2026-01-12", AVERAGE));
    await tool.book(empty("2026-02", { ...stated(), ...missing() }));
    const args = sale("2026-02-10");
    const { plan_handle } = (await tool.run(args)).payload;
    const reads = appearsAt(tool, late, 3);
    await tool.run({ ...args, dry_run: false, plan_handle });
    expect(reads()).toBeGreaterThanOrEqual(3);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("goes on for a company whose older version booked two methods in one year", async () => {
    const tool = env();
    await bookNovember(tool);
    withoutPeriods();
    tool.ledger.set(50, saleJournal("2026-03-10", { id: 50, title: "Lightyear Sell: AMD (kaalutud keskmine)" }));
    expect(text(await tool.run(sale("2026-04-10", AVERAGE)))).toContain("Check investment entry 50");
    newStart(tool, "2026-03-31");
    for (const day of ["2026-04-10", "2026-05-10"]) { await ok(tool.book(sale(day, AVERAGE))); register(tool); }
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null, mixed_until: "2025-11-10" }]);
  });

  it("does not let an older approval undo a newer change", async () => {
    const tool = env();
    await bookNovember(tool);
    load([trade("2025-12-10", "Buy")]);
    const december = { file_path: file("2025-12-01", "2025-12-31"), ...stated() };
    const { plan_handle } = (await tool.run(december)).payload;
    expect(plan_handle).toBeDefined();
    load([trade("2026-01-12", "Buy")], gains("2026-01-20"));
    await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), capital_gains_file: AVERAGE, ...january }));
    load([trade("2025-12-10", "Buy")]);
    expect(text(await tool.run({ ...december, dry_run: false, plan_handle }))).toContain("plan_drift");
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
  });

  it("does not let an older statement undo a newer one", async () => {
    const tool = env([saleJournal("2026-03-10")]);
    const args = empty("2026-04", stated());
    const { plan_handle } = (await tool.run(args)).payload;
    await tool.book({ ...args, ...stated("weighted_average") });
    expect(text(await tool.run({ ...args, dry_run: false, plan_handle }))).toContain("plan_drift");
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
  });

  it("refreshes the second FIFO preview after posting the first sale", async () => {
    const tool = env();
    const first = "2026-01-12", second = "2026-02-10";
    const a = (await tool.run(sale(first))).payload.plan_handle;
    const b = (await tool.run(sale(second))).payload.plan_handle;
    expect((await tool.run({ ...sale(first), dry_run: false, plan_handle: a })).payload.created).toBe(1);
    expect((await tool.run({ ...sale(second), dry_run: false, plan_handle: b })).payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(tool.create).toHaveBeenCalledOnce();
    await ok(tool.book(sale(second)));
    expect(tool.create).toHaveBeenCalledTimes(2);
  });

  it.each(["marked", "not found", "unreadable"])("does not count a sale whose journal is proven deleted (%s)", async how => {
    const tool = env();
    load([trade("2026-01-12", "Sell")]);
    const args = { file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)]) };
    await ok(tool.book(args));
    if (how === "marked") for (const journal of tool.ledger.values()) journal.is_deleted = true;
    else {
      tool.ledger.clear();
      tool.api.journals.get.mockRejectedValue(new HttpError("no", how === "unreadable" ? 500 : 404, "GET", "/journals/9001"));
    }
    const statement = await tool.run(empty("2026-02", stated()));
    expect(statement.payload.plan_handle, text(statement)).toBeDefined();
    // The complete journal list has no such entry. The old ID is no longer saved or requested.
    load([trade("2026-01-12", "Sell")]);
    expect((await tool.run({ ...args, cost_basis: { ...args.cost_basis, method: "fifo" }, ...stated() })).payload.plan_handle).toBeDefined();
    expect(tool.api.journals.get).toHaveBeenCalledTimes(1);
  });

  it("replaces the saved periods in one write, checked first", async () => {
    const tool = env();
    await ok(tool.book(sale("2024-11-10")));
    register(tool);
    await tool.book(empty("2026-01", { ...january, capital_gains_file: AVERAGE }));
    const saved = [fifo, since("2026-01-01")];
    expect(storedPeriods()).toEqual(saved);
    expect(() => savePeriods([fifo, since("2025-02-30")] as CostMethodPeriod[], "t")).toThrow("Invalid");
    expect(storedPeriods()).toEqual(saved);
    const upsert = vi.spyOn(costMethodPeriods, "upsert").mockImplementation(() => { throw new Error("disk full"); });
    await tool.book(sale("2025-01-12", AVERAGE, { ...january, ...stated() }));
    upsert.mockRestore();
    expect(storedPeriods()).toHaveLength(2);
  });

  it("says that the statement is saved only after it was", async () => {
    const tool = env();
    const late = await lostSale(tool, sale("2026-01-12", AVERAGE));
    const args = empty("2026-02", { ...stated(), ...missing() });
    const dry = await tool.run(args);
    expect(dry.payload.warnings!.join(" ")).toMatch(/will be saved/);
    expect(dry.payload.warnings!.join(" ")).not.toMatch(/is saved/);
    appearsAt(tool, late, 2);
    expect(text(await tool.run({ ...args, dry_run: false, plan_handle: dry.payload.plan_handle }))).toContain("plan_drift");
    expect(storedPeriods()).toEqual([{ method: "weighted_average", from: null }]);
  });

  it("says that the statement was not saved when the disk is full", async () => {
    const tool = env();
    load([trade("2026-02-10", "Buy")]);
    const args = { file_path: file("2026-02-01", "2026-02-28"), ...stated("weighted_average") };
    const save = vi.spyOn(costMethodPeriods, "replace").mockImplementation(() => { throw new Error("disk full"); });
    const { exec } = await tool.book(args);
    save.mockRestore();
    expect(exec.payload.warnings!.join(" ")).toMatch(/was not saved/);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("holds after an import whose trades used another method than the saved one", async () => {
    const tool = env();
    await ok(tool.book(sale("2026-03-10", AVERAGE)));
    register(tool);
    withoutPeriods();
    savePeriods([fifo] as CostMethodPeriod[], "t");
    const april = await tool.run(sale("2026-04-10"));
    expect(april.payload.plan_handle).toBeUndefined();
    expect(text(april)).toMatch(/OR-20260310T100000-SELL.*weighted average.*FIFO/s);
  });

  it("asks for the method of a renamed report only when a sale or a change uses it", async () => {
    const tool = env();
    await bookNovember(tool);
    load([trade("2026-02-10", "Buy")], gains("2025-11-10"));
    const purchase = { file_path: file("2026-01-01", "2026-02-28"), capital_gains_file: "/tmp/annual-gains.csv" };
    const bought = await tool.run(purchase);
    expect(bought.payload.plan_handle, text(bought)).toBeDefined();
    expect(text(await tool.run({ ...purchase, ...january }))).toMatch(/Ask the user which method/);
    expect(text(await tool.run(sale("2026-02-10", "/tmp/annual-gains.csv")))).toMatch(/Ask the user which method/);
  });

  const closing = (period: string, extra: object = {}) => ({ ...close, title: `Aruandeperioodi tulemuse kinnitamine (periood: ${period})`, ...extra }) as Journal;
  const saveJanuary = async (tool: Env) => {
    await tool.book(empty("2026-01", { ...january, capital_gains_file: AVERAGE }));
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
  };

  it.each([
    ["the broker's cost", false], ["a calculated cost", true],
  ])("counts the registered replacement of a deleted draft with %s", async (_name, calculated) => {
    const tool = env([], "2025-12-31");
    load([trade("2026-01-12", "Sell")]);
    await ok(tool.book(calculated ? { file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)]) } : sale("2026-01-12", AVERAGE)));
    const draft = entries(tool)[0]!, id = draft.id!;
    tool.ledger.delete(id);
    tool.ledger.set(19, { ...draft, id: 19, registered: true });
    tool.api.journals.get.mockImplementation(async asked => asked === id ? { ...draft, is_deleted: true } : tool.ledger.get(asked)!);
    expect(text(await tool.run(empty("2026-02", stated())))).toMatch(/OR-20260112T100000-SELL.*is recorded with weighted average/s);
    // The method named in the message goes on.
    if (!calculated) await ok(tool.book(sale("2026-03-10", AVERAGE)));
  });

  it.each([["paid out in EUR", false], ["kept in USD", true]])("counts the registered replacement of a deleted FIFO draft, %s", async (_name, usd) => {
    const tool = env([], "2025-12-31");
    const args = sale("2026-01-12", FIFO);
    if (usd) load([["12/01/2026 10:00:00", "OR-2026-01-12", "AMD", isin, "Sell", "1", "USD", "125", "125", "0", "0", "125", "0"]], gains("2026-01-12"));
    await ok(tool.book(args));
    const draft = entries(tool)[0]!, id = draft.id!;
    tool.ledger.delete(id);
    tool.ledger.set(19, { ...draft, id: 19, registered: true });
    tool.api.journals.get.mockImplementation(async asked => asked === id ? { ...draft, is_deleted: true } : tool.ledger.get(asked)!);
    expect(text(await tool.run(empty("2026-02", stated("weighted_average"))))).toMatch(/OR-20260112T100000-SELL.*is recorded with FIFO/s);
    // Corrected by hand to weighted average, with a note after the method.
    tool.ledger.set(19, { ...draft, id: 19, registered: true, title: draft.title!.replace(/ \(FIFO\)$/, "") + " (kaalutud keskmine) – parandus" });
    expect((await tool.run(empty("2026-02", stated("weighted_average")))).payload.error).toBeUndefined();
    expect(text(await tool.run(empty("2026-02", stated("fifo"))))).toMatch(/OR-20260112T100000-SELL.*is booked with weighted average/s);
  });

  it("holds a saved change against the proven financial year, also beside an unreadable closing entry", async () => {
    const tool = env();
    await bookNovember(tool);
    await saveJanuary(tool);
    // An unreadable closing entry alone proves no other year.
    tool.ledger.set(2, closing("01.07.2024-30.06.25", { id: 2 }));
    expect((await tool.run(sale("2026-02-10", AVERAGE))).payload.plan_handle).toBeDefined();
    tool.ledger.set(1, closing("01.07.2023-30.06.2024", { effective_date: "2024-06-30" }));
    for (const extra of [{}, { ...january, ...stated() }]) {
      const args = sale("2026-02-10", AVERAGE, extra);
      const held = await tool.run({ ...args, file_path: file("2026-01-01", "2026-02-10") });
      expect(held.payload.plan_handle).toBeUndefined();
      expect(text(held)).toMatch(/financial year 2025-07-01 to 2026-06-30/);
    }
    // The way out for trades booked with the old method since the proven start.
    await tool.book(empty("2026-07", { ...january, capital_gains_file: AVERAGE }));
    expect(storedPeriods()).toEqual([fifo, since("2026-07-01")]);
    await ok(tool.book(sale("2026-02-10")));
    register(tool);
    await ok(tool.book(sale("2026-07-10", AVERAGE)));
  });

  it("moves a wrong first day of a change to the proven start of the financial year", async () => {
    const tool = env();
    await ok(tool.book(sale("2025-05-09")));
    register(tool);
    newStart(tool, "2025-06-30");
    load([trade("2026-01-12", "Sell")]);
    const booked = await ok(tool.book({ file_path: file("2026-01-01", "2026-01-31"), cost_basis: basis("weighted_average", "2025-12-31", [lot("2", 10000)], { method_change: change }) }));
    register(tool);
    // As v0.64.0 left it.
    const journal = entries(tool).find(j => j.effective_date === "2026-01-12")!;
    earlierTradeStore.upsert([{ reference: "OR-2026-01-12", date: "2026-01-12", kind: "Sell", journal_id: journal.id!,
      cost_basis: { method: "weighted_average", as_of: "2025-12-31" }, method_change: { ...change, from: "fifo", comparatives_considered: true } }]);
    withoutPeriods();
    savePeriods(earlierPeriods(entries(tool)), "t");
    tool.ledger.set(1, closing("01.07.2025-30.06.2026", { effective_date: "2026-06-30" }));
    load([trade("2026-07-10", "Sell")]);
    const july = { file_path: file("2026-07-01", "2026-07-31"), cost_basis: basis("weighted_average", "2026-06-30", booked.cost_basis!.closing_lots) };
    expect(text(await tool.run(july))).toMatch(/from 2025-07-01: .*statement that starts on 2025-07-01.*capital_gains_method_change/s);
    load([]);
    const moved = await tool.book({ file_path: file("2025-07-01", "2025-07-01"), capital_gains_file: AVERAGE, ...january });
    expect(moved.exec.payload.method_change?.status, text(moved.dry) + text(moved.exec)).toBe("recorded");
    expect(storedPeriods()).toEqual([fifo, since("2025-07-01")]);
    load([trade("2026-07-10", "Sell")]);
    await ok(tool.book(july));
  });

  it("moves a change only when every trade and unfinished attempt agrees, and not by an older approval", async () => {
    const tool = env();
    await bookNovember(tool);
    await saveJanuary(tool);
    tool.ledger.set(1, close);
    const restate = (from: string) => { load([]); return { file_path: file(from, from), capital_gains_file: AVERAGE, ...january }; };
    expect(text(await tool.run(restate("2025-07-01")))).toMatch(/already recorded with FIFO/);
    // Later, the new year starts in July 2026 and nobody used the new method before it.
    const args = restate("2026-07-01");
    const { plan_handle } = (await tool.run(args)).payload;
    expect(plan_handle).toBeDefined();
    await tool.book(empty("2026-01", stated()));
    expect(text(await tool.run({ ...args, ...restate("2026-07-01"), dry_run: false, plan_handle }))).toContain("plan_drift");
    expect(storedPeriods()).toEqual([fifo]);
    tool.ledger.delete(1);
    await saveJanuary(tool);
    await lostSale(tool, sale("2026-02-10", AVERAGE));
    tool.ledger.set(1, close);
    expect(text(await tool.run(restate("2026-07-01")))).toMatch(/OR-20260210T100000-SELL.*not_booked/s);
    await tool.book(empty("2026-03", { ...stated(), ...missing() }));
    await tool.book(restate("2026-07-01"));
    expect(storedPeriods()).toEqual([fifo, since("2026-07-01")]);
  });

  it.each([["moves the change", true], ["takes it back", false]])("corrects trades that fit no financial year, then %s", async (_name, later) => {
    const tool = env();
    await bookNovember(tool);
    await ok(tool.book(sale("2026-01-12", AVERAGE, january)));
    tool.ledger.set(1, close);
    expect(text(await tool.run(sale("2026-02-10", AVERAGE)))).toMatch(/If neither fits, first correct the trades booked with weighted average since 2026-01-01.*earlier_gains_method \(FIFO\)/s);
    const settle = () => empty(later ? "2026-07" : "2026-02", later ? { ...january, capital_gains_file: AVERAGE } : stated());
    expect(text(await tool.run(settle()))).toMatch(later ? /correct the trades booked with weighted average before 2026-07-01/ : /OR-20260112T100000-SELL.*is recorded with weighted average/s);
    for (const journal of tool.ledger.values()) if (journal.effective_date === "2026-01-12") journal.is_deleted = true;
    await tool.book(settle());
    expect(storedPeriods()).toEqual(later ? [fifo, since("2026-07-01")] : [fifo]);
    heldForEarlierOrder(await tool.run(sale("2026-02-10")), "2026-01-12");
    await ok(tool.book(sale("2026-01-12")));
    await ok(tool.book(sale("2026-02-10")));
  });

  it("continues with the method named when a statement or a repeated change is refused", async () => {
    const tool = env();
    await bookNovember(tool);
    expect(text(await tool.run(empty("2025-12", stated("weighted_average"))))).toMatch(/Continue with FIFO/);
    await ok(tool.book(sale("2025-12-10")));
    register(tool);
    await ok(tool.book(sale("2026-01-12", AVERAGE, january)));
    register(tool);
    expect(text(await tool.run({ ...sale("2026-02-10", AVERAGE, january), file_path: file("2026-01-01", "2026-02-10") }))).toMatch(/Continue without method_change/);
    await ok(tool.book(sale("2026-02-10", AVERAGE)));
  });

  it("settles a contradicting trade by deleting its draft or by giving the change again", async () => {
    for (const route of ["delete", "change"]) {
      const tool = env();
      withoutPeriods();

      await bookNovember(tool);
      const late = await lostSale(tool, sale("2026-01-12", AVERAGE, january));
      await tool.book(empty("2026-02", { ...stated(), ...missing() }));
      expect(storedPeriods()).toEqual([fifo]);
      tool.ledger.set(19, late);
      const held = await tool.run(sale("2026-02-10"));
      expect(text(held)).toMatch(/OR-20260112T100000-SELL.*Delete a mistaken draft.*give the change again/s);
      if (route === "delete") {
        late.is_deleted = true;
        heldForEarlierOrder(await tool.run(sale("2026-02-10")), "2026-01-12");
        await ok(tool.book(sale("2026-01-12")));
        await ok(tool.book(sale("2026-02-10")));
      } else {
        const again = await tool.book(sale("2026-01-12", AVERAGE, january));
        expect(again.exec.payload.duplicates_skipped).toBe(1);
        expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
        await ok(tool.book(sale("2026-02-10", AVERAGE)));
      }
    }
  });

  it.each([
    ["the closing entry is missing", { id: 1, document_number: "ARVE-1", title: "Tulu", effective_date: "2025-10-05", registered: true, postings: [{ type: "D", accounts_id: 1120, amount: 10 }, { type: "C", accounts_id: 8400, amount: 10 }] } as Journal, /annual report first/],
    ["its period cannot be read", closing("01.01.2025-31.12.25", { effective_date: "2025-12-31" }), /DD\.MM\.YYYY/],
  ])("accepts the change after the owner settles that %s", async (_name, first, message) => {
    const tool = env([first]);
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((account: { id: number }) => account.id === 8400).account_type_est = "Tulud";
    const args = { ...empty("2026-01", { ...january, capital_gains_file: AVERAGE }) };
    expect(text(await tool.run(args))).toMatch(message);
    tool.ledger.set(message.source.startsWith("annual") ? 2 : 1, closing("01.01.2025-31.12.2025", { id: 2, effective_date: "2025-12-31" }));
    await tool.book(args);
    expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
  });

  describe("import of another computer's records", () => {
    const names = ["lightyear-account.json", "lightyear-cost-method-periods.json"] as const;
    let root = "";
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ly-import-")); vi.stubEnv("EARVELDAJA_ALLOWED_PATHS", root); });
    afterEach(() => {
      vi.unstubAllEnvs();
      initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" }));
      rmSync(root, { recursive: true, force: true });
    });
    const computer = (name: string) => {
      vi.stubEnv("EARVELDAJA_CONFIG_DIR", join(root, name));
      initAccountingRulesConnection(() => ({ name: "acme", stableIdentity: name, connectionCount: 1 }));
      for (const store of [costMethodPeriods, accountFacts, movementStore, earlierTradeStore, earlierPoolStore]) store.reset();
    };
    const transfer = async (args: Record<string, unknown>) => {
      const registered = { registerTool: vi.fn() };
      registerAccountingDataTransferTool(registered as never, {
        readonly: { getInvoiceInfo: async () => ({ invoice_company_name: "Acme OÜ" }), getVatInfo: async () => ({ vat_number: "EE100000001", tax_refnumber: "12345678" }) },
        clients: { listAll: async () => [] }, journals: { apiBaseUrl: "https://rmp-api.rik.ee/v1", connectionFingerprint: "unused" },
      } as never, context);
      const result = await (registered.registerTool.mock.calls[0]![2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>)({ file_path: join(root, "export.json"), ...args });
      return parseToolPayload<AccountingDataImportPreviewPayload>(result.content[0]!.text);
    };
    const context = createTestRuntimeSafetyContext();
    const importAll = async (extra: object = {}) => {
      const { plan_handle } = await transfer({ mode: "import", ...extra });
      await transfer({ mode: "import", ...extra, execute: true, plan_handle });
    };
    /** FIFO in 2025 and weighted average from 2026 on one computer, only a statement of weighted average on the other. */
    const twoComputers = async (exported = true) => {
      const tool = env();
      computer("here");
      readAccount("2023-12-31");
      await tool.book(empty("2025-01", stated("weighted_average")));
      computer("there");
      readAccount("2023-12-31");
      await bookNovember(tool);
      await ok(tool.book({ ...sale("2026-03-10", AVERAGE, january), file_path: file("2026-01-01", "2026-03-10") }));
      register(tool);
      if (!exported) withoutPeriods();
      await transfer({ mode: "export" });
      computer("here");
      return tool;
    };

    it("holds trades that contradict the saved method, and takes the export's method when asked", async () => {
      const tool = await twoComputers();
      const held = await transfer({ mode: "import" });
      expect(held.will_write.state_stores).toEqual([]);
      expect(held.held).toContainEqual({ path: names[0], code: "state_store_exists" });
      expect(held.notes.join(" ")).toMatch(/belong together.*replace_state_stores/s);
      await importAll({ replace_state_stores: [names[1]] });
      expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
      expect(factsOf("sale_cost")).toHaveLength(2);
      await ok(tool.book(sale("2026-04-10", AVERAGE)));
    });

    // This computer has not yet read the orders booked on the other one.
    const readOtherSales = async (tool: Env) => {
      load([trade("2025-11-10", "Sell"), trade("2026-03-10", "Sell")]);
      const run = await ok(tool.book({ file_path: file("2025-11-01", "2026-03-31") }), 0);
      expect(run.duplicates_skipped).toBe(2);
    };

    it("imports an export without a saved method after the owner saves the same one here", async () => {
      const tool = await twoComputers(false);
      expect((await transfer({ mode: "import" })).notes.join(" ")).toMatch(/belong together.*replace_state_stores/);
      await tool.book(empty("2026-01", { ...stated(), ...january, capital_gains_file: AVERAGE }));
      expect(storedPeriods()).toEqual([fifo, since("2026-01-01")]);
      await importAll();
      await readOtherSales(tool);
      await ok(tool.book(sale("2026-04-10", AVERAGE)));
    });

    it("imports a new export once the other computer has saved its method", async () => {
      const tool = await twoComputers(false);
      expect((await transfer({ mode: "import" })).notes.join(" ")).toMatch(/belong together.*replace_state_stores/s);
      computer("there");
      await ok(tool.book(sale("2026-04-10", AVERAGE)));
      register(tool);
      rmSync(join(root, "export.json"));
      await transfer({ mode: "export" });
      computer("here");
      await importAll({ replace_state_stores: [names[1]] });
      await ok(tool.book(sale("2026-05-10", AVERAGE)));
    });

    it("holds bookings when the imported periods contradict this computer’s booked trades", async () => {
      const tool = await twoComputers();
      await readOtherSales(tool);
      await ok(tool.book(sale("2025-06-10", AVERAGE)));
      const refused = await transfer({ mode: "import", replace_state_stores: [names[1]] });
      expect(refused.held).toEqual([]);
      expect(refused.will_write.state_stores).toContain(names[1]);
      await importAll({ replace_state_stores: [names[1]] });
      const args = sale("2026-05-10", AVERAGE);
      load(["2025-06-10", "2025-11-10", "2026-03-10", "2026-05-10"].map(day => trade(day, "Sell")), gains("2026-05-10"));
      const stopped = await tool.run({ ...args, file_path: file("2025-06-01", "2026-05-10") });
      expect(stopped.payload.plan_handle).toBeUndefined();
      expect(text(stopped)).toMatch(/OR-20250610T100000-SELL.*weighted average.*FIFO/s);
    });
  });
});

describe("read-only comparison of the cost methods", () => {
  const order = (day: string, type: "Buy" | "Sell", quantity: number, price: number, ccy = "EUR") => {
    const net = quantity * price;
    return [day.split("-").reverse().join("/") + " 10:00:00", "OR-" + day, "AMD", isin, type, String(quantity), ccy, String(price),
      String(type === "Buy" ? net + 1 : net), "0", "1", String(type === "Buy" ? net : net - 1), "0"];
  };
  const history = [order("2025-02-10", "Buy", 2, 100), order("2025-03-10", "Buy", 2, 200), order("2025-06-10", "Sell", 1, 300), order("2026-02-10", "Sell", 1, 300)];
  const options = { to: "weighted_average", through: "2026-12-31", reporting_method: "efs_micro_abridged_cost",
    complete_history_confirmed: true, no_valuation_adjustments_confirmed: true, no_split_isins: [isin] };
  const run = async (rows: string[][], extra: object = {}, name = file("2025-01-01", "2026-12-31"), fetch = rateFetch("1.25")) => {
    load(rows);
    const tool = setupPoolTool<Awaited<ReturnType<typeof compareCostMethods>>>("lightyear_portfolio_summary", {}, { fetch });
    const result = await tool.run({ file_path: name, compare_cost_methods: { ...options, ...extra } });
    expect(tool.create).not.toHaveBeenCalled();
    expect(accountFacts.readOnly()).toEqual([]);
    return result;
  };
  const cash = (when: string, ref: string, type: string, usd: string, security = false) =>
    [when, ref, security ? "AMD" : "", security ? isin : "", type, "", "USD", "", usd, "0", "0", usd, "0"];
  const conversion = (when: string, ref: string, eur: string, usd: string, rate = "1.25", inverse = "0.8") => [
    [when, ref, "", "", "Conversion", "", "EUR", "", eur, rate, "0", eur, "0"], [when, ref, "", "", "Conversion", "", "USD", "", usd, inverse, "0", usd, "0"]];
  const usdPurchase = (when: string, ref = "OR-USD") => [when, ref, "AMD", isin, "Buy", "1", "USD", "100", "101", "0", "1", "100", "0"];

  it("never reads or migrates the company's trade history", async () => {
    const read = vi.spyOn(earlierTradeStore, "read");
    const reset = vi.spyOn(earlierTradeStore, "reset");
    const { payload } = await run([order("2025-02-10", "Buy", 1, 100), order("2025-03-10", "Sell", 1, 250, "USD")]);
    expect(payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 249 });
    expect(read).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("leaves the company's files as they are", async () => {
    const root = mkdtempSync(join(tmpdir(), "ly-compare-"));
    try {
      vi.stubEnv("EARVELDAJA_CONFIG_DIR", root);
      vi.stubEnv("EARVELDAJA_RULES_DIR", "");
      vi.stubEnv("EARVELDAJA_RULES_FILE", "");
      initAccountingRulesConnection(() => ({ name: "test", stableIdentity: "synthetic", company: { key: "a".repeat(64), fingerprints: ["synthetic"] } }));
      const legacy = join(root, buildAccountingRulesConnectionScope("test", "synthetic"));
      mkdirSync(legacy);
      writeFileSync(join(legacy, "accounting-rules.md"), "## Annual Report\nCurrent year profit account: 2970\n");
      expect((await run([order("2025-02-10", "Buy", 1, 100)])).payload.total_carrying_amount).toBeDefined();
      expect(readdirSync(root, { recursive: true })).toHaveLength(2);
    } finally {
      initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" }));
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses the rate of an earlier day for a day on which the ECB publishes one", async () => {
    const rows = [order("2025-02-10", "Buy", 1, 100), order("2025-03-12", "Sell", 1, 125, "USD")];
    const without = (day: string) => {
      const all = rateFetch("1.25");
      return vi.fn(async (...request: Parameters<typeof all>) => {
        const response = await all(...request) as { text: () => Promise<string> };
        const body = await response.text();
        return { ...response, text: async () => body.split("\n").filter(line => !line.includes(`,${day},`)).join("\n") };
      }) as typeof all;
    };
    expect(JSON.stringify((await run(rows, {}, undefined, without("2025-03-12"))).payload)).toMatch(/ECB rate for 2025-03-12 is not available/);
    expect((await run(rows, {}, undefined, without("2025-03-15"))).payload.total_carrying_amount).toBeDefined();
  });

  it("refuses a split that is listed twice, not yet in effect or not on a calendar day", async () => {
    const split = { isin, first_day: "2025-05-05", new_shares: 3, old_shares: 2 };
    const rows = [order("2025-02-10", "Buy", 2, 100), order("2025-06-10", "Sell", 1, 60)];
    expect((await run(rows, { splits: [split] })).payload.splits_applied).toEqual([split]);
    expect(JSON.stringify((await run(rows, { splits: [split, split] })).payload)).toMatch(/listed twice/);
    expect(JSON.stringify((await run(rows, { splits: [{ ...split, first_day: "2027-01-01" }] })).payload)).toMatch(/after 2026-12-31/);
    expect(JSON.stringify((await run(rows, { splits: [{ ...split, first_day: "2025-02-30" }] })).payload)).toMatch(/not a calendar date/);
  });

  it.each([["1.05", "1.89", true], ["1.89", "1.05", true], ["1.05", "1.88", false]])("compares prices exactly: %s then %s", async (first, second, refused) => {
    const at = (day: string, type: "Buy" | "Sell", price: string) => order(day, type, 100, Number(price)).map((v, i) => i === 7 ? price : [8, 11].includes(i) ? Number(v).toFixed(2) : v);
    const { payload } = await run([at("2025-02-10", "Buy", first), at("2025-06-10", "Sell", second)], { no_split_isins: undefined });
    expect(/does not show share splits/.test(JSON.stringify(payload))).toBe(refused);
  });

  it("pays the purchases of one second from the conversion of that second and the USD held before", async () => {
    const usd = [...conversion("09/02/2025 09:00:00", "CN-0", "-80", "100")];
    const second = conversion("10/02/2025 10:00:00", "CN-1", "-180", "200", "1.11111", "0.9");
    // 300 USD at 260 EUR, of which 150 pay the purchase.
    const purchase = ["10/02/2025 10:00:00", "OR-1", "AMD", isin, "Buy", "1", "USD", "150", "150", "0", "0", "150", "0"];
    expect((await run([...usd, ...second, purchase])).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 150, closing_carrying_eur: 130 });
  });

  it("pays a purchase at the average of the USD held at its time", async () => {
    const purchase = ["10/02/2025 10:00:00", "OR-1", "AMD", isin, "Buy", "1", "USD", "50", "50", "0", "0", "50", "0"];
    const later = conversion("10/02/2025 15:00:00", "CN-1", "-45", "50", "1.11111", "0.9");
    const before = conversion("09/02/2025 09:00:00", "CN-0", "-80", "100");
    expect((await run([...before, purchase, ...later])).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 100, closing_carrying_eur: 85 });
    const earlier = conversion("10/02/2025 09:59:00", "CN-1", "-45", "50", "1.11111", "0.9");
    expect((await run([...before, ...earlier, purchase])).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 100, closing_carrying_eur: 83.33 });
  });

  it("takes only a complete conversion with a matching rate into the USD balance", async () => {
    const buyShares = order("2025-03-10", "Buy", 1, 100);
    const withdrawal = conversion("10/02/2025 10:00:00", "CN-1", "-80", "100").map((row, i) => i ? row : row.map(v => v === "Conversion" ? "Withdrawal" : v));
    const apart = conversion("10/02/2025 10:00:00", "CN-1", "-80", "100").map((row, i) => i ? row : ["10/02/2025 11:00:00", ...row.slice(1)]);
    for (const rows of [withdrawal, apart, conversion("10/02/2025 10:00:00", "CN-1", "-80", "100", "2", "2")]) {
      const { payload } = await run([...rows, buyShares]);
      expect(payload.total_carrying_amount).toBeUndefined();
      expect(JSON.stringify(payload)).toMatch(/2025-02-10/);
    }
  });

  it("leaves the cent by which a conversion exceeds its purchase in the kept USD", async () => {
    const purchase = ["10/02/2025 10:00:30", "OR-1", "AMD", isin, "Buy", "1", "USD", "100", "100", "0", "0", "100", "0"];
    const rows = [...conversion("09/02/2025 09:00:00", "CN-0", "-80", "100"), ...conversion("10/02/2025 10:00:00", "CN-1", "-80.01", "100.01"), purchase];
    const { payload } = await run(rows);
    expect(payload.usd_kept_at_lightyear, JSON.stringify(payload)).toMatchObject({ closing_usd: 100.01, closing_carrying_eur: 80.01, exchange_result_eur: 0 });
  });

  it("takes the cent a conversion lacks from the kept USD, with its EUR value", async () => {
    const purchase = (when: string, ref: string, usd: string) => [when, ref, "AMD", isin, "Buy", "1", "USD", usd, usd, "0", "0", usd, "0"];
    const { payload } = await run([...conversion("01/02/2025 09:00:00", "CN-0", "-80", "100"), ...conversion("02/02/2025 09:00:00", "CN-1", "-79.99", "99.99"),
      purchase("02/02/2025 10:00:00", "OR-1", "100"), purchase("03/02/2025 10:00:00", "OR-2", "99.99")]);
    expect(payload.usd_kept_at_lightyear, JSON.stringify(payload)).toMatchObject({ closing_usd: 0, closing_carrying_eur: 0, exchange_result_eur: 0 });
  });

  it("takes a conversion into EUR from the average of the USD held at its time", async () => {
    const rows = (hour: string) => [order("2025-01-10", "Buy", 1, 100), ...conversion("01/02/2025 09:00:00", "CN-0", "-85", "100", "1.1764706", "0.85"),
      ...conversion("03/02/2025 09:00:00", "CN-1", "81", "-100", "1.2345679", "0.81"), cash(`03/02/2025 ${hour}:00:00`, "DD-1", "Dividend", "100", true)];
    // The conversion took the 100 USD bought for 85.00; the later income stays at its ECB value.
    expect((await run(rows("15"))).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 100, closing_carrying_eur: 80, exchange_result_eur: -4 });
    // Income that came first is part of the average: 200 USD at 165.00.
    expect((await run(rows("08"))).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 100, closing_carrying_eur: 82.5, exchange_result_eur: -1.5 });
  });

  it("refuses a conversion into EUR whose printed rate does not match its amounts", async () => {
    const rows = (rate: string, inverse: string) => [order("2025-01-10", "Buy", 1, 100), ...conversion("01/02/2025 09:00:00", "CN-0", "-80", "100"),
      ...conversion("03/02/2025 09:00:00", "CN-1", "90", "-100", rate, inverse)];
    expect(JSON.stringify((await run(rows("2", "2"))).payload)).toMatch(/2025-02-03.*cannot be valued/);
    expect((await run(rows("1.11111", "0.9"))).payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 0, closing_carrying_eur: 0, exchange_result_eur: 10 });
  });

  it("values kept USD as booking does, once for both methods", async () => {
    // Pool: income 12.50 + 1.25 USD at 1.25 = 11.00 EUR, bought 100 USD for 80.00. The purchase takes 101 USD:
    // ECB value at 1.01 = 100.00, average carrying amount 101/113.75 of 91.00 = 80.80, exchange gain 19.20.
    // The sale brings 249 USD (gross 200.00 EUR). The last purchase uses a 40 EUR conversion and 51 USD at 0.80.
    const rows = [cash("10/01/2025 09:00:00", "DD-1", "Dividend", "12.50", true), cash("11/01/2025 09:00:00", "IN-1", "Interest", "1.25"),
      ...conversion("15/01/2025 09:00:00", "CN-1", "-80", "100"), usdPurchase("10/02/2025 10:00:00"),
      order("2025-03-10", "Buy", 1, 200), order("2025-04-10", "Sell", 1, 250, "USD"),
      ...conversion("12/05/2025 10:00:00", "CN-2", "-40", "50"), usdPurchase("12/05/2025 10:00:00", "OR-PART")];
    const fetch = rateFetch("1.25", { "2025-02-10": "1.01" });
    const { payload } = await run(rows, {}, undefined, fetch);
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toEqual({ fifo_eur: 281.8, weighted_average_eur: 231.3, difference_eur: -50.5 });
    expect(payload.realised_gain_by_financial_year).toEqual([{ from: "2025-01-01", to: "2025-12-31", fifo_eur: 100, weighted_average_eur: 49.5, difference_eur: -50.5 }]);
    expect(payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 210.75, closing_carrying_eur: 168.6, exchange_result_eur: 19.2 });
    expect(payload.usd_kept_at_lightyear!.note).toMatch(/ECB rates.*average carrying amount.*differ from the books/);
    expect(fetch).toHaveBeenCalledTimes(1);
    // Fees expensed: 99.01 + 200.00 bought before the sale, 80.00 after it.
    const fair = (await run(rows, { reporting_method: "efs_fair_value" }, undefined, rateFetch("1.25", { "2025-02-10": "1.01" }))).payload;
    expect(fair.total_carrying_amount).toEqual({ fifo_eur: 280, weighted_average_eur: 229.5, difference_eur: -50.5 });
    expect(fair.realised_gain_by_financial_year[0]).toMatchObject({ fifo_eur: 100.99, weighted_average_eur: 50.49 });
    expect(fair.usd_kept_at_lightyear).toEqual(payload.usd_kept_at_lightyear);
  });

  it("buys with the dollars of an earlier sale", async () => {
    const { payload } = await run([order("2025-02-10", "Buy", 1, 100), order("2025-03-10", "Sell", 1, 250, "USD"), usdPurchase("10/04/2025 10:00:00")]);
    // 101 USD at 1.25 = 80.80 EUR, and 148 of the 249 USD stay.
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toEqual({ fifo_eur: 80.8, weighted_average_eur: 80.8, difference_eur: 0 });
    expect(payload.usd_kept_at_lightyear).toMatchObject({ closing_usd: 148, closing_carrying_eur: 118.4, exchange_result_eur: 0 });
  });

  it("names the day whose ECB rate is missing and says it can be tried again", async () => {
    const rows = [order("2025-02-10", "Buy", 1, 100), order("2025-03-10", "Sell", 1, 250, "USD")];
    const down = rateFetch();
    down.mockRejectedValue(new Error("offline"));
    const { result, payload } = await run(rows, {}, undefined, down);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(payload)).toMatch(/ECB rate for 2025-03-10.*[Tt]ry again later/);
    expect(down).toHaveBeenCalledTimes(1);
  });

  it("takes USD arriving in a second before what leaves in it", async () => {
    const sameSecond = [...conversion("10/02/2025 10:00:00", "CN-1", "-100", "125"), usdPurchase("10/02/2025 10:00:00")];
    const certain = (await run(sameSecond)).payload;
    expect(certain.usd_kept_at_lightyear, JSON.stringify(certain)).toMatchObject({ closing_usd: 24, closing_carrying_eur: 19.2 });
    // 325 USD at 260 EUR, of which 101 leave.
    const { payload } = await run([...conversion("09/02/2025 10:00:00", "CN-0", "-160", "200"), ...sameSecond]);
    expect(payload.usd_kept_at_lightyear, JSON.stringify(payload)).toMatchObject({ closing_usd: 224, closing_carrying_eur: 179.2 });
  });

  it("accepts a printed conversion rate only within its own rounding", async () => {
    const paid = (inverse: string) => run([...conversion("10/02/2025 09:59:00", "CN-1", "-2850.63", "3109.03", "1.09065", inverse),
      ["10/02/2025 10:00:00", "OR-USD", "AMD", isin, "Buy", "1", "USD", "3108.03", "3109.03", "0", "1", "3108.03", "0"]]);
    const { payload } = await paid("0.91688");
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toMatchObject({ fifo_eur: 2487.22 });
    expect(payload.conversions_with_rounded_rate).toBe(1);
    expect(JSON.stringify((await paid("0.91700")).payload)).toMatch(/2025-02-10.*rates contradict/);
  });

  it("restates orders before a split the owner lists", async () => {
    const { payload } = await run([order("2025-02-10", "Buy", 1.5, 100), order("2025-06-10", "Sell", 5, 12)],
      { no_split_isins: undefined, splits: [{ isin, first_day: "2025-06-10", new_shares: 10, old_shares: 1 }] });
    // 151.00 EUR for 15 shares, 5 sold.
    expect(payload.closing_lots?.fifo, JSON.stringify(payload)).toEqual([{ isin, reference: "OR-20250210T100000-BUY-EUR-AMD-1.5", acquired_on: "2025-02-10", quantity: "10", carrying_cents: 10067 }]);
    expect(payload.closing_lots.weighted_average).toMatchObject([{ quantity: "10", carrying_cents: 10067 }]);
    expect(payload.splits_applied).toHaveLength(1);
    const reverse = (await run([order("2025-02-10", "Buy", 20, 10), order("2025-06-10", "Sell", 1, 100)],
      { no_split_isins: undefined, splits: [{ isin, first_day: "2025-06-10", new_shares: 1, old_shares: 10 }] })).payload;
    expect(reverse.closing_lots?.fifo, JSON.stringify(reverse)).toMatchObject([{ quantity: "1", carrying_cents: 10050 }]);
  });

  it.each([
    ["more was sold than held", [order("2025-02-10", "Buy", 1, 100), order("2025-06-10", "Sell", 5, 90)]],
    ["the price fell while shares were held", [order("2025-02-10", "Buy", 4, 100), order("2025-06-10", "Sell", 1, 50)]],
    ["the price rose while shares were held", [order("2025-02-10", "Buy", 4, 50), order("2025-06-10", "Buy", 1, 100)]],
  ])("asks about a split when %s", async (_name, rows) => {
    const { result, payload } = await run(rows, { no_split_isins: undefined });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(payload)).toMatch(/AMD \(US0079031078\).*2025-02-10.*2025-06-10.*splits/);
  });

  it("accepts a real price change the owner confirms, or one while nothing was held", async () => {
    const rows = [order("2025-02-10", "Buy", 4, 100), order("2025-06-10", "Sell", 4, 50), order("2025-07-10", "Buy", 1, 200)];
    const { payload } = await run(rows);
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toMatchObject({ fifo_eur: 201 });
    expect(payload.no_split_isins).toEqual([isin]);
    expect((await run([rows[0]!, order("2025-06-10", "Sell", 4, 90), rows[2]!], { no_split_isins: undefined })).payload.total_carrying_amount).toMatchObject({ fifo_eur: 201 });
  });

  it("matches figures calculated by hand", async () => {
    // Fees included: 201 + 401 = 602 for 4 shares, average 150.50. FIFO sells 100.50 twice and keeps 401.
    const { payload } = await run(history);
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toEqual({ fifo_eur: 401, weighted_average_eur: 301, difference_eur: -100 });
    expect(payload.carrying_amounts).toEqual([{ isin, fifo_eur: 401, weighted_average_eur: 301, difference_eur: -100 }]);
    expect(payload.realised_gain_by_financial_year).toEqual([
      { from: "2025-01-01", to: "2025-12-31", fifo_eur: 199.5, weighted_average_eur: 149.5, difference_eur: -50 },
      { from: "2026-01-01", to: "2026-12-31", fifo_eur: 199.5, weighted_average_eur: 149.5, difference_eur: -50 },
    ]);
    expect(payload.closing_lots).toEqual({
      fifo: [{ isin, reference: "OR-20250310T100000-BUY-EUR-AMD-2", acquired_on: "2025-03-10", quantity: "2", carrying_cents: 40100 }],
      weighted_average: [{ isin, reference: "AVG-" + isin, acquired_on: "2025-02-10", quantity: "2", carrying_cents: 30100 }],
    });
    expect(payload.suggested_adjusting_entry).toMatchObject({ information_only: true, lines: [{ side: "C", amount_eur: 100 }, { side: "D", amount_eur: 100 }],
      of_which_comparative_year_result_eur: -50, of_which_earlier_years_eur: -50 });
  });

  it("refuses a foreign purchase that the USD held after the fee does not cover", async () => {
    const usd = (fee: number) => [
      ["10/02/2025 09:59:00", "CN-1", "", "", "Conversion", "", "EUR", "", "-79.20", fee ? "1.25" : "1.262626", "0", "-79.20", "0"],
      ["10/02/2025 09:59:00", "CN-1", "", "", "Conversion", "", "USD", "", "100", fee ? "0.8" : "0.792", String(fee), String(100 - fee), "0"],
      ["10/02/2025 10:00:00", "OR-USD", "AMD", isin, "Buy", "1", "USD", "100", "100", "0", "0", "100", "0"],
      order("2025-03-10", "Buy", 1, 120), order("2025-06-10", "Sell", 1, 150)];
    const covered = await run(usd(0));
    expect(covered.payload.total_carrying_amount, JSON.stringify(covered.payload)).toBeDefined();
    const partly = await run(usd(1));
    expect(partly.result.isError, JSON.stringify(partly.payload)).toBe(true);
    expect(JSON.stringify(partly.payload)).toMatch(/takes out more USD than it shows arriving/);
  });

  it("does not take an unrelated deposit for the conversion that paid a purchase", async () => {
    const { result, payload } = await run([
      ["09/02/2025 09:00:00", "", "", "", "Deposit", "", "USD", "", "100", "0", "0", "100", "0"],
      ["10/02/2025 09:59:00", "", "", "", "Conversion", "", "EUR", "", "-79.20", "1.25", "0", "-79.20", "0"],
      ["10/02/2025 09:59:00", "", "", "", "Conversion", "", "USD", "", "100", "0.8", "1", "99", "0"],
      ["10/02/2025 10:00:00", "OR-USD", "AMD", isin, "Buy", "1", "USD", "100", "100", "0", "0", "100", "0"],
      order("2025-03-10", "Buy", 1, 120), order("2025-06-10", "Sell", 1, 150)]);
    expect(result.isError, JSON.stringify(payload)).toBe(true);
    expect(JSON.stringify(payload)).toMatch(/USD movement on 2025-02-09 \(Deposit\)/);
  });

  it("does not divide results into years past a closing entry it cannot read", async () => {
    load(history);
    const native = (id: number, day: string, period: string) => ({ id, operation_type: "YEAR_CLOSING", title: `Aruandeperioodi tulemuse kinnitamine (periood: ${period})`,
      effective_date: day, registered: true, postings: [] }) as unknown as Journal;
    for (const journals of [[native(1, "2025-12-31", "01.07.2024 kuni 31.12.2025")],
      [native(1, "2025-12-31", "01.07.2024 kuni 31.12.2025"), native(2, "2024-06-30", "01.07.2023-30.06.2024")]]) {
      const tool = setupPoolTool<Record<string, unknown>>("lightyear_portfolio_summary", {}, { journals });
      const { result, payload } = await tool.run({ file_path: file("2025-01-01", "2026-12-31"), compare_cost_methods: options });
      expect(result.isError, JSON.stringify(payload)).toBe(true);
      expect(JSON.stringify(payload)).toContain("do not show which financial year");
    }
  });

  it("tells an unknown financial year from a day inside one, and names an assumed calendar year", async () => {
    const bought = [history[0]!];
    const known = (await run(bought)).payload;
    expect(known.financial_year).toEqual({ from: "2026-01-01", to: "2026-12-31", source: "calendar" });
    expect(known.note).toContain("calendar year is assumed");
    load(bought);
    const tool = setupPoolTool<Awaited<ReturnType<typeof compareCostMethods>>>("lightyear_portfolio_summary", {}, { journals: [{ id: 1, document_number: "ARVE-1", title: "Tulu",
      effective_date: "2025-10-05", registered: true, postings: [{ type: "D", accounts_id: 1120, amount: 10 }, { type: "C", accounts_id: 8400, amount: 10 }] } as Journal] });
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((a: { id: number }) => a.id === 8400).account_type_est = "Tulud";
    const { payload } = await tool.run({ file_path: file("2025-01-01", "2026-12-31"), compare_cost_methods: options });
    expect(payload.financial_year, JSON.stringify(payload)).toBeNull();
    expect(payload.note).toContain("do not show which financial year");
    expect(payload.note).not.toContain("is not the last day");
  });

  it("suggests no entry at fair value or inside a year, and reverses the sign for the other direction", async () => {
    const fair = (await run(history, { reporting_method: "efs_fair_value" })).payload;
    expect(fair.total_carrying_amount).toEqual({ fifo_eur: 400, weighted_average_eur: 300, difference_eur: -100 });
    expect(fair.suggested_adjusting_entry).toBeUndefined();
    expect(fair.note).toContain("at fair value the total carrying amount at year end does not depend on the method");
    const inside = (await run(history, { through: "2025-06-30", to: "fifo" })).payload;
    expect(inside.total_carrying_amount).toEqual({ fifo_eur: 501.5, weighted_average_eur: 451.5, difference_eur: 50 });
    expect(inside.suggested_adjusting_entry).toBeUndefined();
  });

  it.each([
    ["starts with a sale", [history[2]!], {}, undefined, /starts with a sale/],
    ["sells more than it bought", [history[0]!, order("2025-06-10", "Sell", 3, 150)], {}, undefined, /Insufficient/],
    ["has a split", [history[0]!, [...history[1]!.slice(0, 4), "Split", ...history[1]!.slice(5)]], {}, undefined, /unrecognised/],
    ["was paid from kept dollars", [order("2025-02-10", "Buy", 1, 100, "USD")], {}, undefined, /does not start with an empty USD balance/],
    ["ends too early", history, { through: "2027-01-31" }, undefined, /covers/],
    ["has no period in its name", history, {}, "/tmp/statement.csv", /file name/],
    ["is not confirmed complete", history, { complete_history_confirmed: false }, undefined, /first purchase/],
    ["has revaluations", history, { no_valuation_adjustments_confirmed: false }, undefined, /revaluation/],
  ] as Array<[string, string[][], object, string | undefined, RegExp]>)("refuses a statement that %s", async (_name, rows, extra, name, reason) => {
    const { result, payload } = await run(rows, extra, name);
    expect(result.isError, JSON.stringify(payload)).toBe(true);
    expect(JSON.stringify(payload)).toMatch(reason);
    expect(payload.closing_lots).toBeUndefined();
  });
});
