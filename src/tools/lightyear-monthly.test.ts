import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, poolJournal, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { factsOf, beginWrite } from "../lightyear/account-facts.js";
import { refOf, savedRun } from "../__fixtures__/lightyear-pool-view.js";
import { baseNumber, isUnchanged } from "../lightyear/numbers.js";
import { monthReference } from "../lightyear/movement-key.js";
import { HttpError } from "../http-client.js";
import type { Journal } from "../types/api.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const path = "/tmp/AccountStatement-LY-TESTACCT1-2024-01-18_2024-02-29_en.csv";
const monthly = { month: "2024-02", reconciliation_id: "FEB", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const group = { monthly_mixed: monthly, reporting_method: "efs_micro_abridged_cost" };
const perTrade = { reporting_method: "efs_fair_value" };
const pool = [poolOpening(0, 0, "1", "2024-01-31")];
const defaults = { statement_exported_on: "2024-04-30", file_path: path, investment_account: 1550, broker_account: 1120, lightyear_account: "TESTACCT1", fee_account: 8335, gain_loss_account: 8330, loss_account: 8335 };
const tool = () => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", defaults, { pool });
const first = ["10/02/2024 11:15:16", "OR-ONE", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"];
const second = ["29/02/2024 23:59:59", "OR-TWO", "NVDA", "US67066G1040", "Buy", "2", "EUR", "20", "40.10", "", "0.10", "40", "0"];
const keys = [first, second].map(row => refOf([row], row[1]!));
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  load(first, second);
});

describe("Lightyear monthly EUR buys", () => {
  it("holds a new dividend that shares the broker reference of a vanished order", async () => {
    const dist = setupPoolTool<{ plan_handle?: string; category?: string }>("book_lightyear_distributions",
      { file_path: path, broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, statement_exported_on: "2024-04-30" }, { pool });
    const dividend = ["15/02/2024 10:00:00", "OR-ONE", "AMD", "US0079031078", "Dividend", "0", "EUR", "0", "10", "", "0", "10", "0"];
    load(dividend);
    const stale = (await dist.run({ dry_run: true })).payload;
    expect(stale.plan_handle).toBeDefined();
    load(first, second);
    const env = tool();
    await env.book(group);
    expect(env.create).toHaveBeenCalledOnce();
    dist.ledger.set(9001, env.ledger.get(9001)!);
    load(dividend);
    const current = (await dist.run({ dry_run: true })).payload;
    expect(current).toMatchObject({ new_entries: 0 });
    expect(JSON.stringify(current)).toContain("same broker reference");
    expect((await dist.run({ dry_run: false, plan_handle: stale.plan_handle })).payload.category).toBe("plan_drift");
    expect(dist.create).not.toHaveBeenCalled();
    dividend[1] = "DD-OTHER";
    load(dividend);
    const fresh = (await dist.run({ dry_run: true })).payload;
    expect(fresh.plan_handle).toBeDefined();
    await dist.run({ dry_run: false, plan_handle: fresh.plan_handle });
    expect(dist.create).toHaveBeenCalledOnce();
    expect((await dist.run({ dry_run: true })).payload).toMatchObject({ duplicates_skipped: 1, new_entries: 0 });
    dividend[1] = "OR-ONE";
    load(dividend);
    const conflicting = (await dist.run({ dry_run: true })).payload;
    expect(conflicting).toMatchObject({ new_entries: 0 });
    expect(JSON.stringify(conflicting)).toContain("same broker reference");
  });

  it.each([true, false])("creates one reviewed month-end draft with full evidence (micro %s)", async micro => {
    const env = tool();
    const args = micro ? group : { ...group, reporting_method: "efs_fair_value" };
    const dry = (await env.run(args)).payload;
    expect(dry.created).toBe(1);
    expect(env.create).not.toHaveBeenCalled();
    expect(dry.month).toMatchObject({ buys: 2, rows: [{ reference: expect.stringContaining(keys[0]!), quantity: 1, eur_amount: 25.5 }, { date: "2024-02-29", quantity: 2, eur_amount: 40.1 }] });
    expect(dry.month?.details_sha256).toMatch(/^[a-f0-9]{64}$/);
    const execute = { ...args, dry_run: false, plan_handle: dry.plan_handle };
    const result = await env.run(execute);
    expect(result.payload.unconfirmed_journal_ids).toEqual([9001]);
    expect(result.payload.note).toMatch(/Keep the list/);
    expect(result.payload.month?.journal_id).toBe(9001);
    expect(result.payload.fee_policy.trade_fee).toBe(micro ? "capitalized" : "expensed");
    const stored = env.ledger.get(9001)!;
    expect(isUnchanged(stored, () => true)).toBe(true);
    expect(baseNumber(stored.document_number!)).toBe("LY:" + monthReference("TESTACCT1", "2024-02", keys));
    expect((await savedRun(env)).coverage.groups).toMatchObject([{ ids: [9001], keys }]);
    expect(env.created).toEqual([expect.objectContaining({ effective_date: "2024-02-29",
      postings: [{ accounts_id: 1550, type: "D", amount: micro ? 65.6 : 65 }, ...(micro ? [] : [{ accounts_id: 8335, type: "D", amount: 0.6 }]), { accounts_id: 1120, type: "C", amount: 65.6 }] })]);
    expect((await env.run(execute)).result.isError).toBe(true);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each([group, perTrade])("blocks overlap both ways, including after rename and restart (%j)", async args => {
    const env = tool();
    await env.book(args);
    expect(env.created.length).toBeGreaterThan(0);
    const fresh = tool();
    for (const [id, journal] of env.ledger) fresh.ledger.set(id, { ...journal, document_number: "renamed" });
    const other = await fresh.run("monthly_mixed" in args ? perTrade : group);
    expect(other.result.isError || other.payload.created === 0).toBe(true);
    expect((await fresh.run(group)).result.isError).toBe(true);
  });

  it.each([
    { file_path: "/tmp/statement.csv" }, { lightyear_account: undefined }, { lightyear_account: "OTHER" },
    { file_path: path.replace("02-29", "02-28") },
    { skip_tickers: "AMD" }, { capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" },
    { monthly_mixed: { ...monthly, month: "2024" } },
    { monthly_mixed: { ...monthly, month: "2099-02" }, file_path: path.replaceAll("2024", "2099").replace("02-29", "02-28") },
    { monthly_mixed: { ...monthly, balances_and_fees_reconciled: false } },
    { monthly_mixed: { ...monthly, complete_statement_confirmed: undefined } },
    { reporting_method: "other" },
  ])("rejects unsupported arguments before issuing a handle (%j)", async options => {
    if ("capital_gains_file" in options) {
      vi.mocked(readFileCapped).mockImplementation(async p => Buffer.from(p === path ? lightyearStatementCsv([first, second]) :
        "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n01/03/2024 10:00:00,AMD,AMD,US0079031078,US,0.5,1,25,25.5,0.5\n"));
    }
    const result = await tool().run({ ...group, ...options });
    if (("lightyear_account" in options && options.lightyear_account === undefined) || "capital_gains_file" in options) {
      expect(result.payload.month?.buys, JSON.stringify(result.payload)).toBe(2);
      return;
    }
    expect(result.result.isError, JSON.stringify(result.payload)).toBe(true);
    expect(result.payload.plan_handle).toBeUndefined();
  });

  it.each([[1, "OR-ONE"], [2, "BRICEKSP"], [3, ""], [4, "Sell"], [4, "Interest"],
    [6, "USD"], [7, "30"], [8, "40.11"], [9, "1.1"], [10, "0.101"], [12, "0.01"]] as const)(
    "vetoes the whole month for a conflicting row at column %i (%s)", async (column, bad) => {
      const row = [...second];
      row[column] = bad;
      load(first, row);
      const dry = await tool().run(group);
      if (bad === "Interest" || bad === "BRICEKSP") expect(dry.payload.month?.rows).toHaveLength(1);
      else expect(dry.result.isError).toBe(true);
    });

  it("binds the method, full source bytes and dates to the handle", async () => {
    const env = tool();
    const dry = (await env.run(group)).payload;
    const ask = { dry_run: false, plan_handle: dry.plan_handle };
    expect((await env.run({ ...group, ...ask, reporting_method: "efs_fair_value" })).result.isError).toBe(true);
    ask.plan_handle = (await env.run(group)).payload.plan_handle;
    load(second, first);
    expect((await env.run({ ...group, ...ask })).result.isError).toBe(true);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("holds a fresh installation with monthly journals but no local history", async () => {
    const env = tool();
    env.ledger.set(7, { ...poolJournal(7, "OLD", 100), document_number: "LY:MONTH:TESTACCT1:2024-02", effective_date: "2024-02-29", is_deleted: false, registered: false });
    expect((await env.run(group)).result.isError).toBe(true);
    expect((await env.run()).payload).toMatchObject({ created: 0, skipped: 2, needs_decision: [{ journal_id: 7 }] });
  });

  it("holds prior live or renamed pool sales when a backdated monthly import would change their basis", async () => {
    const env = tool();
    const args = { ...group, reporting_method: "efs_fair_value" };
    env.ledger.set(7, { ...poolJournal(7, "OR-SALE", 4800), effective_date: "2024-03-01", is_deleted: false, registered: true });
    expect((await env.run(args)).result.isError).toBe(true);
    env.ledger.get(7)!.document_number = "renamed";
    expect((await env.run(args)).result.isError).toBe(true);
  });

  it("holds subsequent ordinary buys, policy changes and fee-exclusive FIFO sells after a micro group", async () => {
    const env = tool();
    await env.book(group);
    env.ledger.get(9001)!.registered = true;
    const marchPath = path.replace("02-29", "03-31");
    const march = ["01/03/2024 10:00:00", "OR-MARCH", ...first.slice(2)];
    load(first, second, march);
    expect((await env.run({ ...perTrade, file_path: marchPath })).result.isError).toBe(true);
    // Without a method the saved one applies.
    expect((await env.run({ file_path: marchPath })).payload).toMatchObject({ created: 1, reporting_method: group.reporting_method });
    expect((await env.run({ file_path: marchPath, monthly_mixed: { ...monthly, month: "2024-03" }, reporting_method: "efs_fair_value" })).result.isError).toBe(true);
    expect((await env.run({ ...group, file_path: marchPath, monthly_mixed: { ...monthly, month: "2024-03" } })).payload.created).toBe(1);
    march[4] = "Sell";
    march[7] = march[8]!;
    vi.mocked(readFileCapped).mockImplementation(async p => Buffer.from(p === marchPath ? lightyearStatementCsv([first, second, march]) :
      "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n01/03/2024 10:00:00,AMD,AMD,US0079031078,US,0.5,1,25,25.5,0.5\n"));
    const sale = await env.run({ file_path: marchPath, capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" });
    expect(sale.result.isError || sale.payload.created === 0).toBe(true);
    expect(sale.result.content[0]!.text).toContain("carrying value");
  });

  it.each(["   ", "US0079031078"])("does not lose the sell identity (%j) on a ticker change or a skipped copy", async isin => {
    const env = tool();
    await env.book(group);
    const sale = ["01/03/2024 10:00:00", "OR-MARCH", "NEW", isin, "Sell", "1", "EUR", first[8]!, ...first.slice(8)];
    const skipped = [...sale];
    skipped[2] = "SKIP";
    skipped[3] = "US9999999999";
    const marchPath = path.replace("02-29", "03-31");
    vi.mocked(readFileCapped).mockImplementation(async p => Buffer.from(p === marchPath
      ? lightyearStatementCsv(isin.trim() ? [first, second, sale, skipped] : [first, second, sale])
      : "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n01/03/2024 10:00:00,NEW,AMD,US0079031078,US,0.5,1,25,25.5,0.5\n"));
    const response = await env.run({ file_path: marchPath, skip_tickers: "SKIP", capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" });
    expect(response.result.content[0]!.text).toContain(isin.trim() ? "two movements that cannot be told apart" : "carrying value");
  });

  it.each(["pending", "monthly", "order"])("rechecks a late %s claim inside the journal lock", async kind => {
    const env = tool();
    const dry = (await env.run(group)).payload;
    let reads = 0;
    env.api.journals.listAll.mockImplementation(async () => {
      if (++reads !== 4) return [];
      if (kind === "pending") {
        beginWrite(pool[0]!, "LY:" + keys[0], "2024-02-10");
        return [];
      }
      return [{ ...poolJournal(5, "OR-ONE", 100), document_number: kind === "monthly" ? "LY:MONTH:TESTACCT1:2024-02" : "LY:OR-ONE", effective_date: "2024-02-10", registered: false }];
    });
    const execution = await env.run({ ...group, dry_run: false, plan_handle: dry.plan_handle });
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(env.create).not.toHaveBeenCalled();
    expect(execution.payload.month?.journal_id).toBeUndefined();
    expect(execution.payload.note ?? "").not.toContain("Archive");
    expect(execution.payload.execution_report?.stop_reason?.code).toBe("lightyear_books_changed");
  });

  it("keeps all source orders on ambiguous create, but releases them on a definitive rejection", async () => {
    const env = tool();
    env.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    await env.book(group);
    expect(factsOf("unfinished")).toEqual([]);
    env.create.mockRejectedValueOnce(new Error("timeout"));
    await env.book(group);
    expect(factsOf("unfinished").map(row => baseNumber(row.number))).toEqual(["LY:" + monthReference("TESTACCT1", "2024-02", keys)]);
    expect((await env.run()).result.isError).toBe(true);
  });

  it.each(["ambiguous detail", "ambiguous list", "created detail", "created list", "inspection detail", "inspection list"])(
    "rejects a conflicting monthly statement digest despite equal EUR postings (%s)", async mode => {
      const env = tool();
      const conflict = (j: Journal): Journal => ({ ...j, document_number: j.document_number?.replace(/[a-f0-9]{12}$/, "000000000000") ?? null });
      if (mode.startsWith("ambiguous")) {
        env.create.mockImplementationOnce(async payload => {
          env.ledger.set(9001, { ...payload, id: 9001, registered: false, is_deleted: false } as Journal);
          throw new Error("ambiguous create");
        });
      }
      if (mode.startsWith("inspection")) expect((await env.book(group)).exec.payload.unconfirmed_journal_ids).toEqual([9001]);
      if (mode.endsWith("list")) {
        env.api.journals.listAll.mockImplementation(async () => [...env.ledger.values()].map(conflict));
      } else {
        env.api.journals.get.mockImplementation(async id => conflict(env.ledger.get(id)!));
      }
      if (!mode.startsWith("inspection")) {
        const { exec } = await env.book(group);
        if (mode.endsWith("detail")) {
          expect(exec.payload.blocked_journal_ids).toEqual([9001]);
          expect(exec.payload.month?.journal_id).toBeUndefined();
          expect(exec.payload.next_actions).toBeUndefined();
        } else if (mode === "ambiguous list") {
          expect(exec.payload.created).toBe(0);
          expect(exec.payload.next_actions).toBeUndefined();
        } else {
          expect(exec.payload.month?.journal_id, JSON.stringify(exec.payload)).toBe(9001);
        }
      }
      if (mode.endsWith("detail")) {
        // A sparse list makes the detail authoritative also for coverage.
        env.api.journals.listAll.mockImplementation(async () => [...env.ledger.values()].map(row => ({ ...row, postings: [] })));
      }
      const next = await env.run(group);
      expect(next.result.isError, JSON.stringify(next.payload)).toBe(true);
      expect(env.create).toHaveBeenCalledOnce();
    });

  it("withholds confirmation on a monthly readback mismatch", async () => {
    const env = tool();
    env.api.journals.get.mockImplementation(async id => ({ ...env.ledger.get(id)!, postings: [] }));
    const { exec } = await env.book(group);
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    expect(exec.payload.month?.journal_id).toBeUndefined();
    expect(exec.payload.note).not.toContain("Archive");
    expect(exec.payload.next_actions).toBeUndefined();
    const other = await env.run();
    expect(other.result.isError || other.payload.created === 0).toBe(true);
    expect(factsOf("unfinished")[0]?.number).toBe(env.ledger.get(9001)!.document_number);
    const original = env.ledger.get(9001)!;
    env.api.journals.get.mockImplementation(async id => env.ledger.get(id)!);
    env.ledger.delete(9001);
    env.ledger.set(9002, { ...original, id: 9002 });
    expect((await env.run(group)).payload.pending_duplicate_journal_ids).toEqual([9002]);
    expect(factsOf("unfinished")).toHaveLength(1);
    env.ledger.delete(9002);
    env.ledger.set(9001, original);
    const inspection = await env.run(group);
    expect(inspection.result.isError).toBeFalsy();
    expect(inspection.payload.created).toBe(0);
    expect(inspection.payload.pending_duplicate_journal_ids).toEqual([9001]);
    expect(inspection.payload.duplicates_skipped).toBe(2);
    expect(inspection.payload.next_actions).toBeUndefined();
    // The preview changes nothing: another execution forgets the attempt.
    expect(factsOf("unfinished")).toHaveLength(1);
    expect(env.create).toHaveBeenCalledOnce();
  });
});

describe("Lightyear per-trade journal deleted in e-arveldaja", () => {
  const failRead = (env: ReturnType<typeof tool>, error: unknown) =>
    env.api.journals.get.mockImplementation(async (id: number) => {
      if (id === 9001) throw error;
      return env.ledger.get(id)!;
    });

  it("keeps the claim on a read error and names it, then frees it once RIK answers No such object", async () => {
    const env = tool();
    await env.book(perTrade);
    expect(env.created.map(j => baseNumber(j.document_number!))).toEqual(keys.map(key => "LY:" + key));
    env.ledger.set(9001, { ...env.ledger.get(9001)!, postings: [] });
    failRead(env, new HttpError("timeout", "network", "GET", "/journals/9001"));
    const held = (await env.run({ dry_run: true })).payload as unknown as { created: number; results: unknown };
    expect(held.created).toBe(0);
    expect(held.results).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(keys[0]!), candidate_journal_ids: [9001] }));
    expect(factsOf("unfinished")).toEqual([]);

    env.ledger.delete(9001);
    failRead(env, new HttpError("conflict", 409, "GET", "/journals/9001", { upstream_not_found: true }));
    const dry = (await env.run({ dry_run: true })).payload;
    expect(dry.plan_handle).toBeDefined();
    expect(dry.results).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(keys[0]!), status: "would_create" }));
    // Only the execution frees it.
    expect(factsOf("unfinished")).toEqual([]);
    await env.run({ dry_run: false, plan_handle: dry.plan_handle });
    expect(env.created.map(j => baseNumber(j.document_number!))).toEqual([...keys, keys[0]].map(key => "LY:" + key));
  });

  it("frees the claim when the journal reads back is_deleted, but not while it exists", async () => {
    const env = tool();
    await env.book(perTrade);
    const before = (await env.run({ dry_run: true })).payload;
    expect(before.created).toBe(0);
    expect(before.duplicates_skipped).toBe(2);
    env.ledger.set(9001, { ...env.ledger.get(9001)!, is_deleted: true });
    const dry = (await env.run({ dry_run: true })).payload;
    expect(dry.created).toBe(1);
    expect(dry.duplicates_skipped).toBe(1);
    await env.run({ dry_run: false, plan_handle: dry.plan_handle });
    expect((await savedRun(env)).coverage.of(keys[0]!)).toMatchObject({ state: "booked", ids: [9003] });
  });
});
