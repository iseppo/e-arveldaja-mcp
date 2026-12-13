import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { HttpError } from "../http-client.js";
import { tradeHistory, validateTradeHistory } from "../lightyear/trade-history.js";
import { mixedEventsMatch } from "../lightyear/mixed-event-integrity.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import type { LightyearTradesPayload, LightyearFxRevaluationPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const signoff = { reconciliation_id: "LY-202601", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const monthly_mixed = { month: "2026-02", ...signoff };
const basis = (method: string) => ({ method, ...signoff, as_of: "2026-01-31", lots: [] });
const defaults = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330,
  loss_account: 8335, fx_account: 8500, lightyear_account: "TESTACCT1", reporting_method: "efs_micro_abridged_cost",
  file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-02-01_2026-02-28_en.csv" };
const env = () => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", defaults,
  { pool: [poolOpening(12000, 10000, "1.2", "2026-01-31")], fetch: rateFetch("1.2") });
const first = ["10/02/2026 11:15:16", "OR-FIRST", "AMD", "US0079031078", "Buy", "1", "EUR", "10", "10.50", "", "0.50", "10", "0"];
const next = ["12/02/2026 11:15:16", "OR-NEXT", "AMD", "US0079031078", "Buy", "1", "EUR", "30", "30.50", "", "0.50", "30", "0"];
const sale = ["20/02/2026 12:00:00", "OR-SALE", "AMD", "US0079031078", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0"];
const dollar = ["18/02/2026 12:15:16", "OR-USD", "NVDA", "US67066G1040", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"];
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  load(sale, next, first);
});

describe("reconciled Lightyear sale methods and mixed month execution", () => {
  it("rejects a cash account used as the security asset before any draft", async () => {
    load(first);
    const tool = env();
    for (const extra of [{}, { monthly_mixed }]) {
      const { payload } = await tool.run({ ...extra, investment_account: 1120, cost_basis: basis("fifo") });
      expect(payload.plan_handle).toBeUndefined();
    }
    expect(tool.create).not.toHaveBeenCalled();
  });
  it.each([[7, "1000"], [11, "9.99"], [12, "9"]] as const)("checks statement amounts without cost_basis at column %s", async (index, value) => {
    const invalid = [...first];
    invalid[index] = value;
    load(invalid, next);
    const tool = env();
    expect((await tool.run({ monthly_mixed })).payload.plan_handle).toBeUndefined();
    expect(tool.create).not.toHaveBeenCalled();
  });

  it.each(["draft", "missing", "edited", "duplicate", "control"])("rechecks a mixed month before reopening past a permanent barrier (%s)", async mode => {
    load(dollar, first);
    const tool = env();
    await tool.book({ monthly_mixed });
    const journal = tool.ledger.get(9001)!;
    journal.registered = mode !== "draft";
    if (mode === "edited") journal.title = "Replaced";
    const convert = (date: string, ref: string) => [
      [date, ref, "", "", "Conversion", "0", "EUR", "0", "-100", "1.2", "0", "-100", "0"],
      [date, ref, "", "", "Conversion", "0", "USD", "0", "120", "0.833333", "0", "120", "0"],
    ];
    load(...convert("10/01/2026 10:00:00", "CN-START"), first, dollar, ...convert("01/03/2026 10:00:00", "CN-BARRIER"));
    const fx = setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", {
      file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-01-01_2026-03-31_en.csv", broker_account: 1120,
    }, { journals: mode === "missing" ? [] : mode === "duplicate" ? [journal, { ...journal, id: 9002 }] : [journal],
      store: tool.store, fetch: rateFetch("1.2") });
    const { payload } = await fx.run({ dry_run: true, mode: "opening", as_of: "2026-03-01" });
    if (mode === "control") {
      expect(payload.status, JSON.stringify(payload)).toBe("would_store_opening");
      fx.api.journals.get.mockResolvedValueOnce({ ...journal, registered: false });
      const before = structuredClone(tool.store.records);
      const result = await fx.run({ dry_run: false, mode: "opening", as_of: "2026-03-01", plan_handle: payload.plan_handle });
      expect(JSON.stringify(result.payload)).toContain("plan_drift");
      expect(tool.store.records).toEqual(before);
    } else {
      expect(payload.plan_handle).toBeUndefined();
      expect(payload.review_reason?.code).toBe("usd_pool_chain_broken");
    }
  });

  it.each(["duplicate", "stale-list", "missing", "same-account", "duplicate-after-review"])(
    "holds revaluation before writing for inconsistent journal evidence or accounts (%s)", async mode => {
      load(dollar, first);
      const tool = env();
      await tool.book({ monthly_mixed });
      const journal = { ...tool.ledger.get(9001)!, registered: true };
      const fx = setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", {
        file_path: defaults.file_path, broker_account: 1120, fx_account: mode === "same-account" ? 1120 : 8500,
        expected_usd_holding: 60, as_of: "2026-02-28",
      }, { journals: [journal], store: tool.store, fetch: rateFetch("1.0") });
      const duplicate = { ...journal, id: 9010 };
      if (mode === "duplicate") fx.ledger.set(9010, duplicate);
      if (mode === "stale-list") fx.api.journals.listAll.mockResolvedValue([{ ...journal, registered: false }]);
      if (mode === "missing") fx.api.journals.listAll.mockResolvedValue([]);
      const { payload } = await fx.run({ dry_run: true });
      if (mode === "duplicate-after-review") {
        expect(payload.plan_handle).toBeDefined();
        fx.ledger.set(9010, duplicate);
        const exec = await fx.run({ dry_run: false, plan_handle: payload.plan_handle });
        expect(exec.result.isError).toBe(true);
      } else {
        expect(payload.plan_handle).toBeUndefined();
        if (mode === "same-account") expect(JSON.stringify(payload)).toContain("Account validation failed");
        else expect(payload.status).toBe("review");
      }
      expect(fx.create).not.toHaveBeenCalled();
    });

  it.each(["earlier", "corrupt", "control"])("revalues mixed USD journals only against matching, effective months (%s)", async mode => {
    load(dollar, first);
    const tool = env();
    await tool.book({ monthly_mixed });
    tool.ledger.get(9001)!.registered = true;
    const event = tool.store.records.find(r => r.record === "event")!;
    const history = tradeHistory.read()!;
    expect(mixedEventsMatch([event], history)).toBe(true);
    expect(mixedEventsMatch([], history)).toBe(false);
    expect(mixedEventsMatch([event], [])).toBe(false);
    expect(mixedEventsMatch([{ ...event, ts: event.ts + 1 }], history)).toBe(false);
    expect(mixedEventsMatch([{ ...event, eur_cents: -1000 }], history)).toBe(false);
    if (mode === "corrupt") tool.store.upsert([{ ...event, eur_cents: -1000 }]);
    const fx = setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", {
      file_path: defaults.file_path, broker_account: 1120, fx_account: 8500, expected_usd_holding: 60,
      as_of: mode === "earlier" ? "2026-02-19" : "2026-02-28",
    }, { journals: [...tool.ledger.values()], store: tool.store, fetch: rateFetch("1.0") });
    const dry = await fx.run({ dry_run: true });
    if (mode === "control") expect(dry.payload.plan_handle).toBeDefined();
    else {
      expect(dry.payload.plan_handle).toBeUndefined();
      expect(JSON.stringify(dry.payload)).toContain(mode === "earlier" ? "usd_pool_month_not_effective" : "usd_pool_chain_broken");
    }
  });
  it.each([["fifo", 10.50, 3050], ["weighted_average", 20.50, 2050]] as const)(
    "groups trades with %s basis and blocks a second booking", async (method, cost, remaining) => {
      const tool = env();
      const args = { monthly_mixed, cost_basis: basis(method) };
      const { dry, exec } = await tool.book(args);
      expect(dry.payload.mixed_summary?.rows, JSON.stringify(dry.payload)).toHaveLength(3);
      expect(dry.payload.cost_basis?.closing_lots).toEqual([expect.objectContaining({ carrying_cents: remaining })]);
      expect(exec.payload.mixed_summary?.journal_id, JSON.stringify(exec.payload)).toBe(9001);
      expect(tool.created).toHaveLength(1);
      expect(tool.created[0]?.postings).toContainEqual({ accounts_id: 1550, type: "C", amount: cost });
      expect(tool.created[0]?.postings).toContainEqual({ accounts_id: 8330, type: "C", amount: 40 - cost });
      expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
      expect((await tool.run({ cost_basis: basis(method) })).payload.plan_handle).toBeUndefined();
      expect(tool.created).toHaveLength(1);
    });

  it("uses a single verified journal for multiple USD events and EUR trades", async () => {
    load(sale, [ "19/02/2026 12:00:00", "OR-USD2", ...dollar.slice(2) ], dollar, next, first);
    const tool = env();
    const { exec } = await tool.book({ monthly_mixed, cost_basis: basis("weighted_average") });
    expect(exec.payload.mixed_summary?.journal_id, JSON.stringify(exec.payload)).toBe(9001);
    expect(tool.created).toHaveLength(1);
    expect(tool.store.records.filter(r => r.record === "event")).toMatchObject([{ journal_id: 9001 }, { journal_id: 9001 }]);
  });

  it.each(["fifo", "weighted_average"])("carries a registered month forward with %s and detects later backdating", async method => {
    const tool = env();
    const { exec } = await tool.book({ monthly_mixed, cost_basis: basis(method) });
    const prior = tool.ledger.get(9001)!;
    prior.registered = true;
    load(["01/03/2026 10:00:00", "OR-MARCH", ...sale.slice(2)]);
    const args = {
      file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-31_en.csv",
      monthly_mixed: { ...monthly_mixed, month: "2026-03", reconciliation_id: "LY-202602" },
      cost_basis: { ...basis(method), lots: exec.payload.cost_basis!.closing_lots,
        as_of: "2026-02-28", reconciliation_id: "LY-202602" },
    };
    const dry = await tool.run(args);
    expect(dry.payload.plan_handle, JSON.stringify(dry.payload)).toBeDefined();
    expect(dry.payload.cost_basis?.closing_lots).toEqual([]);
    tool.ledger.set(9010, { ...prior, id: 9010, title: "Lightyear Buy", document_number: "LY:OR-BACKDATED" });
    const stale = await tool.run({ ...args, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(stale.result.isError).toBe(true);
    expect(tool.created).toHaveLength(1);
    tool.ledger.delete(9010);
    const final = await tool.book(args);
    expect(final.exec.payload.mixed_summary?.journal_id).toBe(9002);
    expect(tool.created).toHaveLength(2);
  });

  it("binds the USD opening even when it yields exactly the same relief and EUR postings", async () => {
    load(first, dollar);
    const tool = env();
    const args = { monthly_mixed, cost_basis: basis("fifo") };
    const dry = await tool.run(args);
    expect(dry.payload.plan_handle).toBeDefined();
    tool.store.upsert([poolOpening(24000, 20000, "1.2", "2026-01-31")]);
    const exec = await tool.run({ ...args, plan_handle: dry.payload.plan_handle, dry_run: false });
    expect(exec.result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("releases the entire month on a definitive rejection and validates membership on transfer", async () => {
    load(first, dollar);
    const tool = env();
    const args = { monthly_mixed, cost_basis: basis("fifo") };
    tool.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    await tool.book(args);
    expect(tool.store.records).toHaveLength(1);
    expect(tradeHistory.read()).toHaveLength(0);
    expect((await tool.book(args)).exec.payload.mixed_summary?.journal_id).toBe(9001);
    const saved = structuredClone(tradeHistory.read()!);
    expect(validateTradeHistory(saved)).toHaveLength(1);
    saved[0]!.mixed_summary!.rows[0]!.postings[0]![3]++;
    expect(() => validateTradeHistory(saved)).toThrow();
  });

  it("keeps all intents on failed month readback and does not offer a confirmation", async () => {
    load(first, dollar, ["20/02/2026 10:00:00", "OR-USD3", ...dollar.slice(2)]);
    const tool = env();
    const args = { monthly_mixed, cost_basis: basis("fifo") };
    tool.api.journals.get.mockImplementation(async id => ({ ...tool.ledger.get(id)!, title: "different" }));
    const { exec } = await tool.book(args);
    expect(exec.payload.mixed_summary?.journal_id).toBeUndefined();
    expect(exec.payload.cost_basis).toBeUndefined();
    expect(tool.store.records.filter(r => r.record === "event")).toMatchObject([
      { journal_id: 9001, state: "intent" }, { journal_id: 9001, state: "intent" },
    ]);
    expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
    expect(tool.created).toHaveLength(1);
  });

  it("binds the chosen method to approval even when postings would be identical", async () => {
    load(first);
    const tool = env();
    const dry = await tool.run({ cost_basis: basis("fifo") });
    expect(dry.payload.plan_handle).toBeDefined();
    const exec = await tool.run({ cost_basis: basis("weighted_average"), plan_handle: dry.payload.plan_handle, dry_run: false });
    expect(exec.result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("refuses an unproven sale, incomplete months, conflicting files and policy switches", async () => {
    const tool = env();
    const args = { cost_basis: basis("fifo"), monthly_mixed };
    for (const extra of [{ capital_gains_file: "/tmp/fifo.csv" }, { monthly_register: true }, { skip_tickers: "AMD" },
      { monthly_mixed: { ...monthly_mixed, reconciliation_id: "OTHER" } },
      { file_path: defaults.file_path.replace("02-28", "02-23") }]) {
      expect((await tool.run({ ...args, ...extra })).payload.plan_handle).toBeUndefined();
    }
    load(sale);
    expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
    expect(tool.create).not.toHaveBeenCalled();
  });
});
