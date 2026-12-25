import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { LockBusyError } from "../file-lock.js";
import { readFileCapped } from "../bounded-read.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import {
  poolDistribution,
  poolJournal,
  poolOpening,
  rateFetch,
  setupPoolTool,
  sourceDigestOf,
  type CreatedJournal,
} from "../__fixtures__/lightyear-pool-harness.js";
import { memoryUsdPoolStore } from "../__fixtures__/usd-pool-store.js";
import { initAccountingRulesConnection } from "../accounting-rules.js";
import type { PlanData } from "../plan-store.js";
import type { Journal } from "../types/api.js";
import type { EcbFetch } from "../fx/ecb-rates.js";
import { ecbResponse } from "../__fixtures__/lightyear-pool-harness.js";
import { createUsdPoolStore, insertPoolEvent, type UsdPoolEvent, type UsdPoolRecord } from "../lightyear/usd-pool.js";
import { loadPendingDuplicateJournals, type LightyearDistributionsPayload, type LightyearTradesPayload } from "./lightyear-investments.js";
import { parseCapitalGains } from "../lightyear/csv.js";
import { BookingGuard } from "../booking-guard.js";
import { pendingJournals, journalReservations } from "../lightyear/journal-reservations.js";
import { HttpError } from "../http-client.js";
import { CompanySwitchConfirmationRequiredError } from "../connection-safety.js";
import { assertConstantBoundary, type ConstantProbe } from "../__fixtures__/boundary-mutation.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import * as poolLocks from "../lightyear/usd-pool.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
// Astra EV2 D: the planner the tool calls can be a copy with its proceeds bound moved (assertConstantBoundary);
// unset, it is the real one.
type TradePlanner = typeof import("../lightyear/trade-planner.js");
const planner = vi.hoisted(() => ({ module: undefined as TradePlanner | undefined }));
vi.mock("../lightyear/trade-planner.js", async importOriginal => {
  const actual = await importOriginal<TradePlanner>();
  const planLightyearTrades: TradePlanner["planLightyearTrades"] = input =>
    (planner.module && planner.module.planLightyearTrades !== planLightyearTrades ? planner.module : actual).planLightyearTrades(input);
  return { ...actual, planLightyearTrades };
});
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const mockedReadFileCapped = vi.mocked(readFileCapped);
const mockedResolveFileInput = vi.mocked(resolveFileInput);

const GAINS_PATH = "/tmp/CapitalGainsStatement-TESTACCT1-2026,FIFO.csv";
const GAINS_HEADER = "Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)";
/** Synthetic accounts: 1120 broker (plan 1020), 1550 investment (plan 1100). */
const ACCOUNTS = { investment_account: 1550, broker_account: 1120, gain_loss_account: 8330, loss_account: 8335, fee_account: 8335, fx_account: 8500 };

let statementRows: string[][] = [];
let gainsRows: string[][] = [];

function load(rows: string[][], gains: string[][] = []): void {
  statementRows = rows;
  gainsRows = gains;
}

function tradesTool(options: Parameters<typeof setupPoolTool>[2] = {}) {
  return setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", ACCOUNTS, options);
}

function storeView(store: ReturnType<typeof createUsdPoolStore>) {
  return {
    ...memoryUsdPoolStore(),
    get records(): UsdPoolRecord[] { return store.read() ?? []; },
    read: () => store.read(),
    upsert: (records: UsdPoolRecord[]) => store.upsert(records),
    remove: (keys: string[]) => store.remove(keys),
    reset: () => store.reset(),
  };
}

const withGains = { capital_gains_file: GAINS_PATH };

const buy = (ts: string, ref: string, gross: string, fee = "0"): string[] =>
  [ts, ref, "NVDA", "US67066G1040", "Buy", "1", "USD", (Number(gross) - Number(fee)).toFixed(2), gross, "0", fee, (Number(gross) - Number(fee)).toFixed(2), "0"];
const sell = (ts: string, ref: string, gross: string, fee: string): string[] =>
  [ts, ref, "AMD", "US0079031078", "Sell", "1", "USD", gross, gross, "0", fee, (Number(gross) - Number(fee)).toFixed(2), "0"];
/** The capital-gains row a pool sell matches by identity (exact statement time, ticker, quantity). */
const gain = (ts: string, cost: string, proceeds: string): string[] =>
  [ts, "AMD", "AMD", "US0079031078", "United States", "equity", "0", "1", cost, proceeds, (Number(proceeds) - Number(cost)).toFixed(2)];
/** EUR→USD conversion: EUR leg −eurGross (fee on the EUR leg), USD leg +usd. */
const convIn = (ts: string, ref: string, usd: string, eurGross: string, eurFee = "0"): string[][] => {
  const eurNet = (Number(eurGross) - Number(eurFee)).toFixed(2);
  return [
    [ts, ref, "", "", "Conversion", "0", "EUR", "0", `-${eurGross}`, String(Number(usd) / Number(eurNet)), eurFee, `-${eurNet}`, "0"],
    [ts, ref, "", "", "Conversion", "0", "USD", "0", usd, String(Number(eurNet) / Number(usd)), "0", usd, "0"],
  ];
};

function journal(env: { created: CreatedJournal[] }, ref: string): Array<{ accounts_id: number; type: string; amount: number }> | undefined {
  return env.created.find(entry => entry.document_number === `LY:${ref}`)?.postings?.map(({ accounts_id, type, amount }) => ({ accounts_id, type, amount }));
}

function resultFor(payload: LightyearTradesPayload, reference: string) {
  return payload.results.find(row => String(row.reference).includes(reference));
}

function reviewCode(payload: LightyearTradesPayload, reference: string): string | undefined {
  const text = (payload.warnings ?? []).find(warning => warning.includes(reference));
  return text ? /FX review \[([a-z_]+)\]/.exec(text)?.[1] : undefined;
}

function poolEvents(env: { store: { records: unknown[] } }): UsdPoolEvent[] {
  return env.store.records.filter((record): record is UsdPoolEvent => (record as { record: string }).record === "event");
}

function poolTotals(env: { store: { records: unknown[] } }, openingUsd = 0, openingEur = 0): { usd: number; eur: number } {
  return poolEvents(env).reduce((sum, event) => ({ usd: sum.usd + event.usd_cents, eur: sum.eur + event.eur_cents }), { usd: openingUsd, eur: openingEur });
}

describe("book_lightyear_trades — USD sells kept in USD and pool-paid buys", () => {
  const method = { reporting_method: "efs_fair_value" };
  function methodBuy() {
    load([buy("16/03/2026 14:16:27", "OR-TESTLATE", "60")]);
    return tradesTool({ pool: [poolOpening(12000, 10000, "1.2")] });
  }

  it("releases the USD method buy intent for a duplicate found before POST", async () => {
    const env = methodBuy();
    env.api.journals.listAll.mockImplementation(async () => {
      if (poolEvents(env).length) env.ledger.set(777, { id: 777, document_number: "OR-TESTLATE", effective_date: "2026-03-16", registered: true, postings: [] });
      return [...env.ledger.values()];
    });
    const { exec } = await env.book(method);
    expect(exec.payload.execution_report?.stop_reason?.code).toBe("duplicate_appeared");
    expect(env.create).not.toHaveBeenCalled();
    expect(poolEvents(env)).toEqual([]);
    expect(tradeHistory.read()).toEqual([]);
    const retry = await env.run({ ...method, dry_run: true });
    expect(JSON.stringify(retry.payload)).not.toContain("usd_pool_uncertain_outcome");
  });

  it("releases the USD method buy intent when the locked duplicate lookup fails before POST", async () => {
    const env = methodBuy();
    env.api.journals.listAll.mockImplementation(async () => {
      if (poolEvents(env).length) throw new Error("offline");
      return [];
    });
    const { exec } = await env.book(method);
    expect(env.create).not.toHaveBeenCalled();
    expect(poolEvents(env)).toEqual([]);
    expect(exec.payload.execution_report?.mutation_may_have_occurred).toBe(false);
  });

  it.each(["verified", "pool already committed", "commit interrupted", "wrong method", "wrong date", "changed postings", "other ID", "missing"])(
    "recovers a USD method buy after an ambiguous POST only with matching evidence (%s)", async mode => {
      const env = methodBuy();
      env.create.mockImplementationOnce(async payload => {
        if (mode !== "missing") env.ledger.set(9001, structuredClone({ ...payload, id: 9001, registered: false, is_deleted: false }) as Journal);
        env.api.journals.listAll.mockRejectedValueOnce(new Error("offline"));
        throw new Error("ambiguous create");
      });
      await env.book(method);
      expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: null }]);
      expect(tradeHistory.read()).toMatchObject([{ journal_id: null }]);
      if (mode === "wrong method") env.ledger.get(9001)!.title = "Lightyear Buy: 1 NVDA [efs_micro_abridged_cost]";
      if (mode === "wrong date") env.ledger.get(9001)!.effective_date = "2026-03-17";
      if (mode === "changed postings") env.ledger.get(9001)!.postings![0]!.amount = 999;
      if (mode === "other ID") env.store.upsert([{ ...poolEvents(env)[0]!, journal_id: 777 }]);
      if (mode === "pool already committed") {
        const { trade_title: _legacy, ...event } = poolEvents(env)[0]!;
        env.store.upsert([{ ...event, state: "committed", journal_id: 9001 }]);
      }
      if (mode === "commit interrupted") {
        const save = env.store.upsert;
        env.store.upsert = rows => {
          if (rows.some(row => row.record === "event" && row.state === "committed")) throw new Error("disk full");
          save(rows);
        };
        const interrupted = await env.book(method);
        expect(interrupted.exec.payload.error).toBeDefined();
        expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
        expect(tradeHistory.read()).toMatchObject([{ journal_id: 9001 }]);
        env.store.upsert = save;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        // Only an executed run saves what it recovers.
        const { dry: retry } = await env.book(method);
        if (mode === "verified" || mode === "pool already committed" || mode === "commit interrupted") {
          expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 9001 }]);
          expect(tradeHistory.read()).toMatchObject([{ journal_id: 9001 }]);
          expect(retry.payload.duplicates_skipped).toBe(1);
        } else {
          expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
          if (mode === "other ID") expect(poolEvents(env)[0]!.journal_id).toBe(777);
          expect(tradeHistory.read()).toMatchObject([{ journal_id: null }]);
          expect(retry.payload.next_actions).toBeUndefined();
        }
      }
      expect(env.create).toHaveBeenCalledOnce();
    });

  async function interruptedBuy() {
    const env = methodBuy();
    env.create.mockImplementationOnce(async payload => {
      env.ledger.set(9001, structuredClone({ ...payload, id: 9001, registered: false, is_deleted: false }) as Journal);
      env.api.journals.listAll.mockRejectedValueOnce(new Error("offline"));
      throw new Error("ambiguous create");
    });
    await env.book(method);
    return env;
  }

  it.each(["initial", "locked"])("holds a same-day raw and canonical duplicate in the %s snapshot", async snapshot => {
    const env = await interruptedBuy();
    const raw = { ...env.ledger.get(9001)!, id: 9002, document_number: "OR-TESTLATE", title: "untrusted-title" };
    const canonical = [...env.ledger.values()];
    env.api.journals.listAll.mockResolvedValueOnce(snapshot === "initial" ? [...canonical, raw] : canonical)
      .mockResolvedValue(snapshot === "locked" ? [...canonical, raw] : canonical);
    const retry = await env.run({ ...method, dry_run: true });
    expect(JSON.stringify(retry.payload)).toMatch(/9001.*9002/);
    expect(JSON.stringify(retry.payload)).not.toContain("untrusted-title");
    expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
    expect(tradeHistory.read()).toMatchObject([{ journal_id: null }]);
  });

  it.each(["valid", "wrong title", "changed statement", "duplicate statement row", "bound valid", "bound wrong title"])(
    "verifies legacy quantity without cost basis against the original statement (%s)", async mode => {
      const env = await interruptedBuy();
      const { trade_title: _title, ...legacy } = poolEvents(env)[0]!;
      env.store.upsert([legacy]);
      expect(tradeHistory.read()![0]!.cost_basis).toBeUndefined();
      const bound = mode.startsWith("bound ");
      const valid = mode === "valid" || mode === "bound valid";
      if (bound) tradeHistory.upsert([{ ...tradeHistory.read()![0]!, journal_id: 9001 }]);
      if (mode.endsWith("wrong title") || mode === "changed statement") {
        const journal = env.ledger.get(9001)!;
        journal.title = journal.title!.replace("1.000000 NVDA", "2.000000 NVDA");
      }
      if (mode === "changed statement") statementRows[0]![5] = "2";
      if (mode === "duplicate statement row") statementRows.push([...statementRows[0]!]);
      const before = structuredClone(env.store.records);
      const { payload } = await env.run({ ...method, dry_run: true });
      expect(env.store.records).toEqual(before);
      await env.run({ ...method, dry_run: false, plan_handle: payload.plan_handle });
      expect(tradeHistory.read()).toMatchObject([{ journal_id: valid || bound ? 9001 : null }]);
      expect(poolEvents(env)).toMatchObject([{ state: valid ? "committed" : "intent" }]);
    });

  it.each(["ticker", "quantity"])("checks legacy trade %s in its actual title field", async field => {
    const env = await interruptedBuy();
    const { trade_title: _title, ...legacy } = poolEvents(env)[0]!;
    env.store.upsert([legacy]);
    const row = tradeHistory.read()![0]!;
    tradeHistory.upsert([field === "ticker" ? { ...row, ticker: "USD" } : { ...row, cost_basis: {
      quantity: "2", method: "fifo", as_of: "2026-03-15", reconciliation_id: "TEST", carrying_cents: 5000, allocations: [],
    } }]);
    await env.run({ ...method, dry_run: true });
    expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
    expect(tradeHistory.read()).toMatchObject([{ journal_id: null }]);
  });

  it("preserves the original trade ID when a replacement claims its number before pool recovery", async () => {
    const env = methodBuy();
    env.api.journals.get.mockRejectedValueOnce(new Error("offline"));
    await env.book(method);
    expect(tradeHistory.read()).toMatchObject([{ journal_id: 9001 }]);
    const original = env.ledger.get(9001)!;
    env.ledger.clear();
    env.ledger.set(9002, { ...original, id: 9002, title: undefined });
    const retry = await env.run({ ...method, dry_run: true });
    expect(JSON.stringify(retry.payload)).toMatch(/9001.*9002/);
    expect(poolEvents(env)[0]!.journal_id).not.toBe(9002);
    env.ledger.clear();
    env.ledger.set(9001, original);
    await env.book(method);
    expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 9001 }]);
  });

  it("checks the approved trade title on final pool readback", async () => {
    const env = methodBuy();
    let reads = 0;
    env.api.journals.get.mockImplementation(async id => ++reads === 1 ? env.ledger.get(id)! : { ...env.ledger.get(id)!, title: "changed" });
    await env.book(method);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
  });

  const usdSale = (options: Parameters<typeof tradesTool>[0] = {}) => {
    const ts = "16/03/2026 14:16:27";
    load([sell(ts, "OR-TESTQ3S1", "636.70", "0.64")], [gain(ts, "610.30", "555.00")]);
    return tradesTool({ pool: [poolOpening(0, 0, "1.1478", "2026-02-28")], fetch: rateFetch("1.1478"), ...options });
  };

  it.each(["changed", "unreadable"])("rechecks an ordinary trade when history becomes %s during the locked journal lookup", async mode => {
    load([["16/03/2026 14:16:27","OR-TESTLATE","AMD","US0079031078","Buy","1","EUR","51","51.00","1","0","51.00","0"]]);
    const env = tradesTool();
    const dry = await env.run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTLATE")).toMatchObject({ status: "would_create" });
    let reads = 0;
    env.api.journals.listAll.mockImplementation(async () => {
      // Reprojection, command preparation, then BookingGuard under the key lock.
      if (++reads === 3) {
        if (mode === "changed") env.store.upsert([poolDistribution("OR-TESTLATE", "2026-03-16T14:16:27Z", 5100, 4800, 777)]);
        else env.store.read = () => { throw new Error("corrupt history"); };
      }
      return [];
    });
    const { payload } = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(env.create).not.toHaveBeenCalled();
    expect(payload.execution_report).toMatchObject({
      mutation_may_have_occurred: false,
      stop_reason: { code: mode === "changed" ? "usd_pool_history_changed" : "usd_pool_unavailable" },
    });
    expect(resultFor(payload, "OR-TESTLATE")).toMatchObject({ status: "failed" });
    expect(payload.usd_pool_notes?.join(" ")).toMatch(/preview/i);
  });

  it("rechecks an ordinary booking after a concurrent import replaces the history", async () => {
    load([["16/03/2026 14:16:27","OR-TESTLATE","AMD","US0079031078","Buy","1","EUR","51","51.00","1","0","51.00","0"]]);
    const env = tradesTool();
    const dry = await env.run({ dry_run: true });
    const acquire = poolLocks.withUsdHistoryLock;
    let queued!: () => void;
    const waiting = new Promise<void>(resolve => { queued = resolve; });
    const spy = vi.spyOn(poolLocks, "withUsdHistoryLock").mockImplementation((identity, run) => {
      queued();
      return acquire(identity, run);
    });
    try {
      const importing = acquire(env.api.journals.connectionFingerprint, async () => {
        await waiting;
        expect(env.create).not.toHaveBeenCalled();
        env.store.upsert([poolDistribution("OR-TESTLATE", "2026-03-16T14:16:27Z", 5100, 4800, 777)]);
      });
      const [{ payload }] = await Promise.all([env.run({ dry_run: false, plan_handle: dry.payload.plan_handle }), importing]);
      expect(payload.execution_report?.stop_reason?.code).toBe("usd_pool_history_changed");
      expect(env.create).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("requires a fresh preview if the import lock is busy after consuming the handle", async () => {
    load([["16/03/2026 14:16:27","OR-TESTLATE","AMD","US0079031078","Buy","1","EUR","51","51.00","1","0","51.00","0"]]);
    const env = tradesTool();
    const dry = await env.run({ dry_run: true });
    const lock = vi.spyOn(poolLocks, "withUsdHistoryLock").mockRejectedValueOnce(new LockBusyError("test", 0));
    try {
      const { payload } = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
      expect(payload).toMatchObject({ category: "lock_busy", retry: "never", mutation_occurred: false, error: expect.stringMatching(/fresh preview/) });
      expect(lock).toHaveBeenCalledWith(env.api.journals.connectionFingerprint, expect.any(Function));
      expect(env.create).not.toHaveBeenCalled();
    } finally { lock.mockRestore(); }
  });

  it("names the account that owns an unresolved reference", async () => {
    const env = usdSale();
    const other = poolDistribution("OR-TESTQ3S1", "2026-03-16T14:16:27Z", 5100, 4800, 777);
    env.store.upsert([{ ...other, state: "intent", pool_key: { ...other.pool_key, lightyear_account: "OTHER123" } }]);
    const { payload } = await env.run({ ...withGains, dry_run: true });
    expect(reviewCode(payload, other.ref)).toBe("usd_pool_uncertain_outcome");
    expect(payload.warnings?.join(" ")).toContain("OTHER123");
  });

  it.each(["other account", "unavailable history"])("does not offer an earlier draft for confirmation under %s", async mode => {
    const env = usdSale();
    await env.book(withGains);
    if (mode === "unavailable history") env.store.read = () => null;
    const { dry, exec } = await env.book(mode === "other account"
      ? { capital_gains_file: GAINS_PATH.replace("TESTACCT1", "TESTACCT2"), file_path: "/tmp/AccountStatement-LY-TESTACCT2-2026-01-01_2026-10-30_en.csv" } : withGains);
    for (const { payload } of [dry, exec]) {
      expect(payload.blocked_journal_ids).toEqual([9001]);
      expect(payload.next_actions).toBeUndefined();
    }
  });

  it.each(["other account", "unavailable history"])("holds a renamed sale across routing changes (%s)", async mode => {
    const env = usdSale();
    await env.book(withGains);
    const original = env.ledger.get(9001)!;
    original.registered = true;
    original.document_number = "renamed";
    let args: Record<string, unknown> = {};
    if (mode === "other account") {
      const opening = poolOpening(0, 0, "1.1478", "2026-02-28");
      opening.pool_key = { ...opening.pool_key, lightyear_account: "TESTACCT2" };
      env.store.upsert([opening]);
      args = { capital_gains_file: GAINS_PATH.replace("TESTACCT1", "TESTACCT2"), file_path: "/tmp/AccountStatement-LY-TESTACCT2-2026-01-01_2026-10-30_en.csv" };
    } else {
      env.store.read = () => null;
      load([["16/03/2026 14:16:27","OR-TESTQ3S1","AMD","US0079031078","Buy","1","EUR","51","51.00","1","0","51.00","0"]]);
    }
    const { exec } = await env.book(args);
    expect(env.create).toHaveBeenCalledOnce();
    expect(exec.payload.next_actions).toBeUndefined();
  });

  it.each(["renamed", "unlisted", "deleted"])("retains a logged USD sale even when the journal is %s", async mode => {
    const env = usdSale();
    await env.book(withGains);
    const original = env.ledger.get(9001)!;
    original.registered = true;
    if (mode === "renamed") original.document_number = "other";
    if (mode === "unlisted") env.api.journals.listAll.mockResolvedValue([]);
    if (mode === "deleted") original.is_deleted = true;
    const { dry, exec } = await env.book(withGains);
    expect(env.create).toHaveBeenCalledOnce();
    expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 9001 }]);
    expect(dry.payload.warnings?.join(" ")).toContain("Journal 9001");
    expect(exec.payload.next_actions).toBeUndefined();
  });

  it("uses an insert-only precondition under the bundle lock before journal creation", async () => {
    const store = memoryUsdPoolStore([poolOpening(0, 0, "1.1478", "2026-02-28")]);
    const upsertIf = vi.fn((_records: UsdPoolRecord[], check: (own: readonly UsdPoolRecord[]) => boolean) => {
      // Another writer's committed row is visible only to the locked bundle read.
      const event = _records[0] as UsdPoolEvent;
      const previous: UsdPoolEvent = { ...event, state: "committed", journal_id: 7001 };
      store.upsert([previous]);
      return check(store.records);
    });
    const env = usdSale({ store: Object.assign(store, { upsertIf }) });
    const { exec } = await env.book(withGains);
    expect(upsertIf).toHaveBeenCalledOnce();
    expect(env.create).not.toHaveBeenCalled();
    expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 7001 }]);
    expect(exec.payload.next_actions).toBeUndefined();
  });

  it("a corrected statement cannot bypass pool history by changing a USD sale into a EUR trade", async () => {
    const env = usdSale();
    await env.book(withGains);
    env.ledger.get(9001)!.document_number = "other";
    load([["16/03/2026 14:16:27", "OR-TESTQ3S1", "AMD", "US0079031078", "Buy", "1", "EUR", "51", "51.00", "1", "0", "51.00", "0"]]);
    const { dry } = await env.book();
    expect(env.create).toHaveBeenCalledOnce();
    expect(dry.payload.warnings?.join(" ")).toContain("Journal 9001");
  });

  it.each(["USD", "EUR"])("does not replace a logged USD dividend when its journal was renamed (retry in %s)", async ccy => {
    load([["02/10/2026 10:00:00", "DD-TESTNVDA01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"]]);
    const env = setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, fx_source: "ecb" });
    await env.book();
    Object.assign(env.ledger.get(9001)!, { registered: true, document_number: "other", effective_date: "2026-10-12" });
    statementRows[0]![6] = ccy;
    const { exec } = await env.book();
    expect(env.create).toHaveBeenCalledOnce();
    expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 9001 }]);
    expect(exec.payload.next_actions).toBeUndefined();
    expect(JSON.stringify(exec.payload)).toContain("Journal 9001");
  });

  it.each(["date", "postings", "unavailable", "replacement", "stale", "conflict"])("blocks an unverifiable logged draft (%s)", async mode => {
    const env = usdSale();
    await env.book(withGains);
    const original = env.ledger.get(9001)!;
    if (mode === "date") original.effective_date = "2026-03-19";
    if (mode === "stale") env.api.journals.listAll.mockResolvedValue([structuredClone(original)]);
    if (mode === "postings") env.api.journals.listAll.mockResolvedValue([{ ...original, postings: [] }]);
    if (mode === "conflict") env.api.journals.listAll.mockResolvedValue([{ ...original, effective_date: "2026-03-19" }]);
    if (mode === "postings" || mode === "stale") original.postings![0]!.amount = 456;
    if (mode === "unavailable") env.api.journals.get.mockRejectedValue(new Error("unavailable"));
    if (mode === "replacement") {
      env.ledger.delete(9001);
      env.ledger.set(9002, { ...original, id: 9002 });
    }
    const { dry, exec } = await env.book(withGains);
    for (const payload of [dry.payload, exec.payload]) {
      expect(payload.pending_duplicate_journal_ids).toBeUndefined();
      expect(payload.blocked_journal_ids).toEqual([mode === "replacement" ? 9002 : 9001]);
      expect(payload.note).toContain("9001");
      expect(payload.next_actions).toBeUndefined();
    }
    expect(env.create).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    mockedResolveFileInput.mockReset();
    mockedResolveFileInput.mockImplementation(async (input: string) => ({ path: input }));
    mockedReadFileCapped.mockReset();
    mockedReadFileCapped.mockImplementation(async (path: string) => Buffer.from(
      path.includes("CapitalGainsStatement-") ? `${GAINS_HEADER}\n${gainsRows.map(row => row.map(value => `"${value}"`).join(",")).join("\n")}\n` : lightyearStatementCsv(statementRows),
      "utf8",
    ));
  });

  it("examples 1–3: a sell at a loss, two conversions and two buys draining the pool, to the cent", async () => {
    load([
      sell("16/03/2026 14:16:27", "OR-TESTQ3S1", "636.70", "0.64"),
      ...convIn("16/03/2026 14:48:24", "CN-TESTQ3C2", "1438.90", "1257.52", "4.39"),
      buy("16/03/2026 14:48:24", "OR-TESTQ3B2", "1975.20", "1.00"),
      ...convIn("16/03/2026 14:49:24", "CN-TESTQ3C3", "400.24", "349.84", "1.22"),
      buy("16/03/2026 14:49:25", "OR-TESTQ3B3", "500.00", "0.50"),
    ], [gain("16/03/2026 14:16:27", "610.30", "555.00")]);
    const env = tradesTool({ pool: [poolOpening(0, 0, "1.1478", "2026-02-28")], fetch: rateFetch("1.1478") });
    const { dry, exec } = await env.book(withGains);
    expect(resultFor(dry.payload, "OR-TESTQ3S1")).toMatchObject({
      status: "would_create", eur_amount: 554.72, cost_basis: 610.3, gain_loss: -55.58,
      pool: { kind: "sell_in", pool_usd: 636.06, pool_eur: 554.16, ecb: { rate: "1.1478" } },
    });
    expect(resultFor(dry.payload, "OR-TESTQ3B2")).toMatchObject({
      status: "would_create", pool: { kind: "buy_relief", pool_usd: -1975.2, pool_ecb_eur: 1720.86, relief_eur: 1720.4 },
      fx_result: { account: 8500, amount: 0.46, kind: "gain" },
    });
    expect(exec.result.isError).toBeFalsy();
    expect(journal(env, "OR-TESTQ3S1")).toEqual([
      { accounts_id: 1120, type: "D", amount: 554.16 },
      { accounts_id: 8335, type: "D", amount: 0.56 },
      { accounts_id: 8335, type: "D", amount: 55.58 },
      { accounts_id: 1550, type: "C", amount: 610.3 },
    ]);
    // 1975.20 of 636.06 + 1438.90 USD, at 554.16 + 1253.13: the conversions keep their fees.
    expect(journal(env, "CN-TESTQ3C2")).toEqual([{ accounts_id: 8335, type: "D", amount: 4.39 }, { accounts_id: 1120, type: "C", amount: 4.39 }]);
    expect(journal(env, "OR-TESTQ3B2")).toEqual([
      { accounts_id: 1550, type: "D", amount: 1719.99 },
      { accounts_id: 8335, type: "D", amount: 0.87 },
      { accounts_id: 8500, type: "C", amount: 0.46 },
      { accounts_id: 1120, type: "C", amount: 1720.4 },
    ]);
    expect(journal(env, "CN-TESTQ3C3")).toEqual([{ accounts_id: 8335, type: "D", amount: 1.22 }, { accounts_id: 1120, type: "C", amount: 1.22 }]);
    expect(poolEvents(env).map(event => [event.ref, event.kind, event.usd_cents, event.eur_cents, event.state])).toEqual([
      ["OR-TESTQ3S1", "sell_in", 63606, 55416, "committed"],
      ["CN-TESTQ3C2", "conversion_in", 143890, 125313, "committed"],
      ["OR-TESTQ3B2", "buy_relief", -197520, -172040, "committed"],
      ["CN-TESTQ3C3", "conversion_in", 40024, 34862, "committed"],
      ["OR-TESTQ3B3", "buy_relief", -50000, -43551, "committed"],
    ]);
    expect(poolTotals(env)).toEqual({ usd: 0, eur: 0 });
  });

  it("example 4: a sell at a gain and a 100 % pool buy nine seconds later", async () => {
    load([
      sell("17/04/2026 14:10:12", "OR-TESTQ3S4", "100.00", "0.10"),
      buy("17/04/2026 14:10:21", "OR-TESTQ3B4", "99.90", "0.10"),
    ], [gain("17/04/2026 14:10:12", "61.65", "85.00")]);
    const env = tradesTool({ pool: [poolOpening(0, 0, "1.1797", "2026-03-31")], fetch: rateFetch("1.1797") });
    const { dry } = await env.book(withGains);
    // Lightyear says +23.34 (its own rate); the ECB-valued gain is the booked one.
    expect(resultFor(dry.payload, "OR-TESTQ3S4")).toMatchObject({ gain_loss: 23.11, lightyear_capital_gains_eur: 23.35 });
    expect(journal(env, "OR-TESTQ3S4")).toEqual([
      { accounts_id: 1120, type: "D", amount: 84.68 },
      { accounts_id: 8335, type: "D", amount: 0.08 },
      { accounts_id: 1550, type: "C", amount: 61.65 },
      { accounts_id: 8330, type: "C", amount: 23.11 },
    ]);
    expect(journal(env, "OR-TESTQ3B4")).toEqual([
      { accounts_id: 1550, type: "D", amount: 84.6 },
      { accounts_id: 8335, type: "D", amount: 0.08 },
      { accounts_id: 1120, type: "C", amount: 84.68 },
    ]);
    expect(poolTotals(env)).toEqual({ usd: 0, eur: 0 });
  });

  it("example 5: a 100 % buy relieved at average carrying value books the realised FX gain on 8500", async () => {
    load([
      sell("21/04/2026 10:00:00", "OR-TESTQ3S5A", "100.00", "0.10"),
      sell("22/04/2026 10:00:00", "OR-TESTQ3S5B", "100.00", "0.10"),
      sell("24/04/2026 10:00:00", "OR-TESTQ3S5C", "100.00", "0.10"),
      buy("24/04/2026 18:56:00", "OR-TESTQ3B5", "99.90", "0.10"),
    ], [
      gain("21/04/2026 10:00:00", "80.00", "85.00"),
      gain("22/04/2026 10:00:00", "80.00", "85.20"),
      gain("24/04/2026 10:00:00", "80.00", "85.40"),
    ]);
    const env = tradesTool({
      pool: [poolOpening(0, 0, "1.1797", "2026-03-31")],
      fetch: rateFetch("1.1712", { "2026-04-21": "1.1767", "2026-04-22": "1.1733" }),
    });
    const { dry } = await env.book(withGains);
    expect(dry.payload.results.filter(row => row.pool?.kind === "sell_in").map(row => row.pool!.pool_eur)).toEqual([84.9, 85.14, 85.3]);
    expect(resultFor(dry.payload, "OR-TESTQ3B5")).toMatchObject({ pool: { pool_ecb_eur: 85.3, relief_eur: 85.11 }, fx_result: { account: 8500, amount: 0.19, kind: "gain" } });
    expect(journal(env, "OR-TESTQ3B5")).toEqual([
      { accounts_id: 1550, type: "D", amount: 85.21 },
      { accounts_id: 8335, type: "D", amount: 0.09 },
      { accounts_id: 8500, type: "C", amount: 0.19 },
      { accounts_id: 1120, type: "C", amount: 85.11 },
    ]);
    expect(poolTotals(env)).toEqual({ usd: 19980, eur: 17023 });
  });

  it("example 6: a buy paid from a conversion and retained dividend cash", async () => {
    load([
      ["12/06/2026 10:00:00", "DD-TESTQ3D6", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "0.70", "0", "0", "0.60", "0.10"],
      ...convIn("12/06/2026 13:49:05", "CN-TESTQ3C6", "98.84", "85.74", "0.30"),
      buy("12/06/2026 13:49:05", "OR-TESTQ3B6", "99.44", "0.10"),
    ]);
    const env = tradesTool({
      pool: [poolOpening(0, 0, "1.1567", "2026-05-31"), poolDistribution("DD-TESTQ3D6", "2026-06-12T10:00:00Z", 60, 52, 601, 8330, sourceDigestOf(statementRows, "DD-TESTQ3D6"))],
      journals: [poolJournal(601, "DD-TESTQ3D6", 52, 8330)],
      fetch: rateFetch("1.1567"),
    });
    await env.book();
    expect(journal(env, "OR-TESTQ3B6")).toEqual([
      { accounts_id: 1550, type: "D", amount: 85.88 },
      { accounts_id: 8335, type: "D", amount: 0.09 },
      { accounts_id: 8500, type: "C", amount: 0.01 },
      { accounts_id: 1120, type: "C", amount: 85.96 },
    ]);
    expect(poolTotals(env)).toEqual({ usd: 0, eur: 0 });
  });

  // ---- refusals and failure classes (plan Q3; T-FC1–T-FC8) -------------------------------------------
  // Opening 100 USD / €90 (2026-03-31). S: a sell kept in USD, net 100.00 at ECB 1.25 → €80.00 (pool 200 / €170).
  // B: a 150 USD buy paid 100 % from the pool → relief 150 × 170 / 200 = €127.50 (without S it is usd_pool_insufficient).
  const OPENING = poolOpening(10000, 9000, "1.1111111111", "2026-03-31");
  const S = sell("10/04/2026 10:00:00", "OR-TESTFCS", "100.10", "0.10");
  const S_GAIN = gain("10/04/2026 10:00:00", "70.00", "80.08");
  const B = buy("20/04/2026 10:00:00", "OR-TESTFCB", "150.00");
  const fcTool = (options: Parameters<typeof setupPoolTool>[2] = {}) => tradesTool({ pool: [OPENING], fetch: rateFetch("1.25"), ...options });

  it("holds contradictory retained sale proceeds before valuing a dependent buy", async () => {
    load([S, B], [gain("10/04/2026 10:00:00", "5000.00", "9000.00")]);
    const tool = fcTool();
    const dry = await tool.run(withGains);
    expect(dry.payload.created).toBe(0);
    expect(reviewCode(dry.payload, S[1]!)).toBe("pool_sell_proceeds_conflict");
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("lightyear_pool_sell_proceeds: a sale kept in USD is held unless its ECB proceeds lie within 1 % of its gains row (Astra EV2 D)", async () => {
    // A $2,500.10 sale valued at ECB 1.25: EUR 2,000.08. The gains row's proceeds at the adjacent cents where
    // the 1 % bound decides: EUR 1,980.27 / 1,980.28 below and EUR 2,020.28 / 2,020.29 above.
    const decision = async (module: TradePlanner, cents: number) => {
      load([sell("10/04/2026 10:00:00", "OR-TESTFCS", "2500.10", "0.10")], [gain("10/04/2026 10:00:00", "1500.00", (cents / 100).toFixed(2))]);
      planner.module = module;
      try {
        const dry = await fcTool().run(withGains);
        return { held: reviewCode(dry.payload, "OR-TESTFCS") === "pool_sell_proceeds_conflict" };
      } finally { planner.module = undefined; }
    };
    const probes: Array<ConstantProbe<TradePlanner>> = ([[198027, -1, "outside", true], [198028, -1, "inside", false], [202028, 1, "inside", false], [202029, 1, "outside", true]] as const)
      .map(([cents, sign, edge, held]) => ({
        id: `gains proceeds EUR ${(cents / 100).toFixed(2)}`, offset: sign * 0.01, group: "single", edge, cents, expected: { held },
        run: (module: TradePlanner) => decision(module, cents),
      }));
    const reach = await assertConstantBoundary("lightyear_pool_sell_proceeds", probes);
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative single", "positive single"]);
  });

  // Astra EV4 B4 P6: 100,000 AMD at $148.50 (gross $14,850,000, fee $0.10) at ECB 1.25 is EUR 11,880,000. The gains
  // proceeds are compared as spelled: 12000000.000001 is 120000.000001 away, beyond the 1 % bound 120000.00000001.
  it.each([
    ["12000000.000001", true],
    ["12000000.000002", true],
    ["12000000", false],
  ])("a pool sale against gains proceeds %s is held: %s (Astra EV4 B4 P6)", async (proceeds, held) => {
    const ts = "10/04/2026 10:00:00";
    load([[ts, "OR-TESTEV4P6", "AMD", "US0079031078", "Sell", "100000", "USD", "148.50", "14850000", "0", "0.10", "14849999.90", "0"]],
      [[ts, "AMD", "AMD", "US0079031078", "United States", "equity", "0", "100000", "10000000", proceeds, (Number(proceeds) - 10_000_000).toFixed(2)]]);
    const tool = fcTool();
    const { dry, exec } = await tool.book(withGains);
    expect(reviewCode(dry.payload, "OR-TESTEV4P6") === "pool_sell_proceeds_conflict").toBe(held);
    expect(tool.create).toHaveBeenCalledTimes(held ? 0 : 1);
    if (held) expect(exec.payload.created ?? 0).toBe(0);
  });

  it("holds a conversion charging its fee in the wrong direction", async () => {
    const ts = "10/04/2026 10:00:00";
    const pair = convIn(ts, "CN-REVERSE", "101.00", "81.10", "0.30");
    pair[0]![8] = "-80.50";
    load([buy(ts, "OR-REVERSE", "101.00", "1.00"), ...pair]);
    const tool = fcTool();
    const dry = await tool.run();
    expect(dry.payload.created).toBe(0);
    expect(reviewCode(dry.payload, "OR-REVERSE")).toBe("usd_pool_prerequisite_failed");
    expect(resultFor(dry.payload, "OR-REVERSE")!.skip_reason).toMatch(/first held row is[^]*LY:CN-REVERSE/);
  });

  it.each(["valid", "nonreciprocal", "missing", "different_day", "contradiction", "fee", "fractional", "tax", "different_time"])(
    "a conversion of one cent moves the pool by its amounts, whatever its rounded rate says (%s)", async mode => {
      const ts = "20/04/2026 10:00:00";
      const legs = convIn(ts, "CN-TINY", "0.01", "0.01");
      legs[0]![9] = "1.12070";
      legs[1]![9] = "0.89229";
      if (mode === "nonreciprocal") legs[1]![9] = "0.95";
      if (mode === "missing") legs[1]![9] = "0";
      if (mode === "fractional") legs[1]![8] = legs[1]![11] = "0.011";
      if (mode === "tax") legs[1]![12] = "0.01";
      if (mode === "fee") { legs[0]![8] = "-0.02"; legs[0]![10] = "0.01"; }
      if (mode === "contradiction") { legs[0]![9] = "1.6"; legs[1]![9] = "0.625"; }
      if (mode === "different_time") legs[0]![0] = "20/04/2026 09:59:59";
      if (mode === "different_day") legs[0]![0] = legs[1]![0] = "19/04/2026 23:59:59";
      load([buy(mode === "different_day" ? "20/04/2026 00:00:01" : ts, "OR-TINY", "100.01", "0.10"), ...legs]);
      const env = fcTool(), { dry } = await env.book();
      if (["fractional", "tax", "different_time"].includes(mode)) {
        expect(dry.payload.created).toBe(0);
        expect(env.create).not.toHaveBeenCalled();
      } else {
        expect(poolTotals(env, 10000, 9000)).toEqual({ usd: 0, eur: 0 });
        expect(journal(env, "OR-TINY")).toContainEqual({ accounts_id: 1120, type: "C", amount: 90.01 });
        expect(journal(env, "CN-TINY")).toEqual(mode === "fee" ? [{ accounts_id: 8335, type: "D", amount: 0.01 }, { accounts_id: 1120, type: "C", amount: 0.01 }] : undefined);
      }
    });

  it("the S/B fixture books: sell €80 in, buy relieves €127.50", async () => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const { exec } = await env.book(withGains);
    expect(exec.result.isError).toBeFalsy();
    expect(resultFor(exec.payload, "OR-TESTFCB")).toMatchObject({ pool: { relief_eur: 127.5 } });
    expect(poolTotals(env, 10000, 9000)).toEqual({ usd: 5000, eur: 4250 });
  });

  it("a pool sell without a timestamp-matched gains row is skipped and every later pool command is usd_pool_prerequisite_failed", async () => {
    load([S, B], [gain("10/04/2026 10:00:01", "70.00", "80.08")]);
    const env = fcTool();
    const { dry, exec } = await env.book(withGains);
    expect(resultFor(dry.payload, "OR-TESTFCS")).toMatchObject({ status: "skipped" });
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("pool_sell_gains_unmatched");
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
    expect(exec.payload.created).toBe(0);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("two gains rows for the sell's timestamp are ambiguous: skipped, never guessed", async () => {
    load([S, B], [S_GAIN, gain("10/04/2026 10:00:00", "60.00", "80.08")]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    expect((dry.payload.warnings ?? []).some(warning => warning.includes("Ambiguous gains report match") && warning.includes("OR-TESTFCS"))).toBe(true);
    expect(resultFor(dry.payload, "OR-TESTFCS")).toMatchObject({ status: "skipped" });
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
  });

  it("a pool sell's gains row naming another ISIN is never its cost basis", async () => {
    const otherIsin = [...S_GAIN];
    otherIsin[3] = "US0000000001";
    load([S, B], [otherIsin]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTFCS")).toMatchObject({ status: "skipped" });
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("pool_sell_gains_unmatched");
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
  });

  it("two same-second pool sells competing for one gains row: neither takes it, in any statement order", async () => {
    const S2 = sell("10/04/2026 10:00:00", "OR-TESTFCS2", "100.10", "0.10");
    for (const rows of [[S, S2, B], [S2, S, B]]) {
      load(rows, [S_GAIN]);
      const env = fcTool();
      const dry = await env.run({ ...withGains, dry_run: true });
      expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("pool_sell_gains_unmatched");
      expect(reviewCode(dry.payload, "OR-TESTFCS2")).toBe("pool_sell_gains_unmatched");
      expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
    }
  });

  it("a logged pool event whose USD amount a later statement changes stops later pool commands (usd_pool_source_changed)", async () => {
    // Opening 100 USD / €90; DIV logged as +100 USD / €80 (ECB 1.25). A later export shows DIV as 200 USD:
    // the 150 USD buy must not relieve €127.50 from the logged state as if nothing changed.
    const div = (net: string): string[] => ["01/04/2026 10:00:00", "DD-TESTSRC1", "AMD", "US0079031078", "Dividend", "0", "USD", "0", net, "0", "0", net, "0"];
    load([div("100.00"), B]);
    const dist = setupPoolTool<{ created?: number }>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, fx_source: "ecb" },
      { pool: [OPENING], fetch: rateFetch("1.25") });
    await dist.book();
    expect(poolTotals(dist, 10000, 9000)).toEqual({ usd: 20000, eur: 17000 });
    const journals = [...dist.ledger.values()].map(j => ({ ...j, registered: true }));

    const same = fcTool({ store: memoryUsdPoolStore(structuredClone(dist.store.records) as UsdPoolRecord[]), journals });
    const unchanged = await same.run({ dry_run: true });
    expect(resultFor(unchanged.payload, "OR-TESTFCB")).toMatchObject({ status: "would_create", pool: { relief_eur: 127.5 } });

    load([div("200.00"), B]);
    const changed = fcTool({ store: memoryUsdPoolStore(structuredClone(dist.store.records) as UsdPoolRecord[]), journals });
    const dry = await changed.run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTFCB")).toMatchObject({ status: "skipped" });
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_source_changed");
  });

  it("a pool row whose statement amounts cannot be fingerprinted is a review, never logged without its source (review r2 #1)", async () => {
    // Gross USD 100.001, net 100, tax 0.001 at ECB 1.25 would log +100 USD / €80 with no source digest; a later
    // export showing USD 200 / €160 would then pass, and the 150 USD buy would relieve €127.50 instead of €125.
    const div = ["01/04/2026 10:00:00", "DD-TESTSRCU", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "100.001", "0", "0", "100.00", "0.001"];
    load([div, B]);
    const dist = setupPoolTool<{ created?: number; results: Array<{ status?: string; review_reason?: { code: string } }> }>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, fx_source: "ecb" },
      { pool: [OPENING], fetch: rateFetch("1.25") });
    const { dry } = await dist.book();
    expect(dry.payload.results[0]).toMatchObject({ review_reason: { code: "usd_pool_source_unbound" } });
    expect(dist.create).not.toHaveBeenCalled();
    expect(dist.store.records).toEqual([OPENING]);
    const trades = await fcTool({ store: memoryUsdPoolStore(structuredClone(dist.store.records) as UsdPoolRecord[]) }).run({ dry_run: true });
    expect(resultFor(trades.payload, "OR-TESTFCB")).toMatchObject({ status: "skipped" });
    expect(resultFor(trades.payload, "OR-TESTFCB")!.skip_reason).toMatch(/first held row is[^]*LY:DD-TESTSRCU/);
  });

  it("a pool buy whose statement amounts cannot be fingerprinted is a review and stops later pool commands (review r2 #1)", async () => {
    load([buy("15/04/2026 10:00:00", "OR-TESTSRCB", "10.001"), B]);
    const dry = await fcTool().run({ dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTSRCB")).toBe("usd_pool_source_unbound");
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
  });

  it("holds a distribution read back under a different id on execution and retry", async () => {
    load([["01/04/2026 10:00:00", "DD-TESTDATE1", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"]]);
    const dist = setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, fx_source: "ecb" },
      { pool: [OPENING], fetch: rateFetch("1.25") });
    const get = dist.api.journals.get.getMockImplementation()!;
    dist.api.journals.get.mockImplementation(async id => ({ ...await get(id), id: 9999 }));
    const { exec } = await dist.book();
    const retry = await dist.book();
    for (const { payload } of [exec, retry.dry, retry.exec]) {
      expect(payload.blocked_journal_ids).toEqual([9001]);
      expect(payload.pending_duplicate_journal_ids).toBeUndefined();
      expect(payload.next_actions).toBeUndefined();
    }
    expect(dist.create).toHaveBeenCalledOnce();
    dist.api.journals.get.mockImplementation(get);
    const recovered = await dist.run({ dry_run: true });
    expect(recovered.payload.pending_duplicate_journal_ids).toEqual([9001]);
    await dist.run({ dry_run: false, plan_handle: recovered.payload.plan_handle });
    expect(dist.store.records.find(row => row.record === "event")).toMatchObject({ state: "committed", journal_id: 9001 });
    expect(dist.create).toHaveBeenCalledOnce();
  });

  it("a logged pool journal moved to another effective date breaks the pool for later commands", async () => {
    // Opening 100 USD / €90 (Mar 31); the Apr 1 distribution logs +100 USD / €80. Its journal moved to Jun 1
    // must not still fund an Apr 20 purchase as if it were dated Apr 1.
    const div = ["01/04/2026 10:00:00", "DD-TESTDATE1", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"];
    load([div, B]);
    const dist = setupPoolTool<{ created?: number }>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, fx_source: "ecb" },
      { pool: [OPENING], fetch: rateFetch("1.25") });
    await dist.book();
    expect(dist.created[0]).toMatchObject({ effective_date: "2026-04-01" });
    const records = () => memoryUsdPoolStore(structuredClone(dist.store.records) as UsdPoolRecord[]);
    const journals = (date: string) => [...dist.ledger.values()].map(j => ({ ...j, registered: true, effective_date: date }));

    const kept = await fcTool({ store: records(), journals: journals("2026-04-01") }).run({ dry_run: true });
    expect(resultFor(kept.payload, "OR-TESTFCB")).toMatchObject({ status: "would_create", pool: { relief_eur: 127.5 } });
    const moved = await fcTool({ store: records(), journals: journals("2026-06-01") }).run({ dry_run: true });
    expect(resultFor(moved.payload, "OR-TESTFCB")).toMatchObject({ status: "skipped" });
    expect(reviewCode(moved.payload, "OR-TESTFCB")).toBe("usd_pool_event_mismatch");
  });

  it("a pool journal that appears between prepare and create counts only when it is the approved one", async () => {
    // S logs +100 USD / €80 and B relieves €127.50 assuming it. A same-reference S journal created by someone else
    // after S's prepare must be read back: carrying €60 it leaves S's intent open and B is never created.
    load([S, B], [S_GAIN]);
    const reference = fcTool();
    await reference.book(withGains);
    const approved = { ...reference.created[0]!, id: 777, registered: false, is_deleted: false } as unknown as Journal;
    for (const [variant, intervening] of [
      ["other", { ...approved, postings: approved.postings!.map(p => p.accounts_id === 1120 ? { ...p, amount: 60 } : p) }],
      ["approved", approved],
    ] as const) {
      const env = fcTool();
      const dry = await env.run({ ...withGains, dry_run: true });
      let injected = false;
      env.api.journals.listAll.mockImplementation(async () => {
        if (!injected && env.store.records.some(r => r.record === "event" && r.ref === "OR-TESTFCS" && r.state === "intent")) {
          env.ledger.set(777, intervening as Journal);
          injected = true;
        }
        return [...env.ledger.values()];
      });
      await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
      expect(injected).toBe(true);
      const sEvent = poolEvents(env).find(event => event.ref === "OR-TESTFCS");
      if (variant === "other") {
        expect(sEvent).toMatchObject({ state: "intent" });
        expect(env.create).not.toHaveBeenCalled();
      } else {
        expect(sEvent).toMatchObject({ state: "committed", journal_id: 777 });
        expect(journal(env, "OR-TESTFCB")).toBeDefined();
      }
    }
  });

  it("same-second pool buys execute in the order they are valued (timestamp, then reference), not CSV order", async () => {
    // Opening 3 USD / €1: valued A then B, A relieves €0.33 and B €0.34 — so A must also be created first,
    // or a stop after B would leave B's relief computed on a state that never existed.
    load([buy("15/04/2026 10:00:00", "OR-TESTORDB", "1.00"), buy("15/04/2026 10:00:00", "OR-TESTORDA", "1.00")]);
    const env = tradesTool({ pool: [poolOpening(300, 100, "3", "2026-03-31")], fetch: rateFetch("1.25") });
    const { dry, exec } = await env.book();
    expect(exec.result.isError).toBeFalsy();
    expect(resultFor(dry.payload, "OR-TESTORDA")).toMatchObject({ pool: { relief_eur: 0.33 } });
    expect(resultFor(dry.payload, "OR-TESTORDB")).toMatchObject({ pool: { relief_eur: 0.34 } });
    expect(env.created.map(entry => entry.document_number)).toEqual(["LY:OR-TESTORDA", "LY:OR-TESTORDB"]);
  });

  it("T-FC3: a file name without account and period belongs to the only start line, but proves no period, so a pool sell is a review", async () => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const { dry, exec } = await env.book({ ...withGains, file_path: "/tmp/statement.csv" });
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("usd_pool_statement_gap");
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_statement_gap");
    expect(exec.payload.created ?? 0).toBe(0);
    expect(env.create).not.toHaveBeenCalled();
    expect(env.store.records).toEqual([OPENING]);
  });

  it("a sell dated on or before the start line is left alone", async () => {
    load([S, B], [S_GAIN]);
    const dry = await fcTool({ pool: [poolOpening(10000, 9000, "1.1111111111", "2026-04-10")] }).run({ ...withGains, dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBeUndefined();
    expect(JSON.stringify(dry.payload.warnings)).toContain("1 movement(s) up to the start line (2026-04-10) are left alone.");
    // Its USD is in the opening of that day, so it keeps nothing waiting: 100 USD are too few for 150.
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_insufficient");
  });

  const committedRelief = (ref: string, iso: string, usd: number, eur: number, journalId: number): { event: UsdPoolEvent; journal: Journal } => ({
    event: {
      record: "event", pool_key: OPENING.pool_key, ref, ts: Date.parse(iso) / 1000, kind: "buy_relief", usd_cents: -usd, eur_cents: -eur,
      document_number: `LY:${ref}`, journal_id: journalId, journal_broker_net_cents: -eur, state: "committed", source_digest: "fixture-source-digest", effective_date: iso.slice(0, 10), recorded_at: "t",
      postings: [{ accounts_id: 1120, accounts_dimensions_id: null, type: "C", amount_cents: eur }, { accounts_id: 1550, accounts_dimensions_id: null, type: "D", amount_cents: eur }],
    },
    journal: {
      id: journalId, title: "Lightyear Buy: 1.000000 AMD", document_number: `LY:${ref}`, effective_date: iso.slice(0, 10), registered: true, is_deleted: false,
      postings: [{ accounts_id: 1550, type: "D", amount: eur / 100 }, { accounts_id: 1120, type: "C", amount: eur / 100 }],
    },
  });

  it("T-FC4: a sell dated before a committed relief is usd_pool_backdated_event", async () => {
    const relief = committedRelief("OR-TESTFCR", "2026-04-15T10:00:00Z", 5000, 4500, 701);
    load([S], [S_GAIN]);
    const env = fcTool({ pool: [OPENING, relief.event], journals: [relief.journal] });
    const { dry } = await env.book(withGains);
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("usd_pool_backdated_event");
    expect(env.create).not.toHaveBeenCalled();
  });

  it("T-FC5: a sell held by a reference conflict stops the later 100 % buy (not usd_pool_insufficient)", async () => {
    load([S, ["10/04/2026 11:00:00", "OR-TESTFCS", "VWCE", "IE00BK5BQT80", "Buy", "1", "EUR", "51", "51.00", "1", "0", "51.00", "0"], B], [S_GAIN]);
    const env = fcTool();
    const { dry } = await env.book(withGains);
    expect(dry.payload.results.filter(row => String(row.reference).includes("OR-TESTFCS")).every(row => row.status === "skipped")).toBe(true);
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
    expect(env.create).not.toHaveBeenCalled();
  });

  it("an ECB failure for the sell day reviews the sell and stops later pool commands", async () => {
    const good = rateFetch("1.25");
    const fetch = vi.fn(async (url: string, init: { signal: AbortSignal }) => {
      const params = new URL(url).searchParams;
      return params.get("startPeriod")! <= "2026-04-10" && params.get("endPeriod")! >= "2026-04-10" ? ecbResponse("", 503) : good(url, init);
    }) as ReturnType<typeof vi.fn> & EcbFetch;
    load([S, buy("20/05/2026 10:00:00", "OR-TESTFCB", "150.00")], [S_GAIN]);
    const dry = await fcTool({ fetch }).run({ ...withGains, dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTFCS")).toBe("ecb_rate_unavailable");
    expect(reviewCode(dry.payload, "OR-TESTFCB")).toBe("usd_pool_prerequisite_failed");
  });

  it("T-FC8: execute books from the frozen plan while the ECB source throws", async () => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    env.fetch.mockImplementation(async () => { throw new Error("network must not be used at execute"); });
    env.ecbCache.clear();
    const fetches = env.fetch.mock.calls.length;
    const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).toBeFalsy();
    expect(env.create).toHaveBeenCalledTimes(2);
    expect(env.fetch.mock.calls.length).toBe(fetches);
  });

  const eurSale = (ref: string, time = "10/07/2026 10:00:00") =>
    [time, ref, "AMD", "US0079031078", "Sell", "1", "EUR", "1000", "1000", "0", "0", "1000", "0"];

  it.each(["950,00", "95O", "", "9500", "-950"])("rejects malformed or contradictory FIFO cost %s", cost => {
    const row = gain("10/07/2026 10:00:00", "950", "1000");
    row[8] = cost;
    expect(() => parseCapitalGains([GAINS_HEADER, row.map(v => `"${v}"`).join(",")].join("\n"))).toThrow();
  });

  it.each(["", "31/02/2026", "10/07/2026 25:00:00"])("rejects unprovable gains date %s", date => {
    expect(() => parseCapitalGains([GAINS_HEADER, gain(date, "950", "1000").join(",")].join("\n"))).toThrow(/date/i);
  });

  it("counts two identical sale copies as a single owner of the FIFO row", async () => {
    load([eurSale("OR-COPY"), eurSale("OR-COPY")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    const { dry } = await env.book(withGains);
    expect(env.create).toHaveBeenCalledOnce();
    expect(dry.payload.warnings?.join(" ") ?? "").not.toMatch(/Ambiguous gains report/);
  });

  it("omits ambiguous FIFO warnings for already booked sales", async () => {
    load([eurSale("OR-A"), eurSale("OR-B")], [gain("10/07/2026 10:01:00", "950", "1000")]);
    const env = tradesTool({ journals: ["OR-A", "OR-B"].map((ref, i) => ({
      id: i + 1, document_number: `LY:${ref}`, effective_date: "2026-07-10", registered: true, postings: [],
    })) });
    const dry = await env.run({ ...withGains, dry_run: true });
    expect(dry.payload.warnings?.join(" ") ?? "").not.toMatch(/Ambiguous gains report/);
  });

  it.each(["wrong ISIN", "two candidates", "wrong proceeds", "different quantity", "unrelated", "matched", "unpadded"])(
    "EUR cash-equivalent fallback requires genuinely absent FIFO evidence (%s)", async scenario => {
      const ts = "10/07/2026 10:00:00";
      const sale = [ts, "OR-FUND", "BRICEKSP", "IE000GWTNRJ7", "Sell", "1000", "EUR", "1", "1000", "0", "0", "1000", "0"];
      const row = [ts, "BRICEKSP", "Fund", "IE000GWTNRJ7", "IE", "fund", "0", "1000", "950", "1000", "50"];
      if (scenario === "wrong ISIN") row[3] = "US0378331005";
      if (scenario === "different quantity") row[7] = "500";
      if (scenario === "wrong proceeds") row.splice(9, 2, "990", "40");
      if (scenario === "unrelated") row[0] = "11/07/2026 10:00:00";
      if (scenario === "unpadded") row[0] = "10/7/2026 10:00:00";
      load([sale], scenario === "two candidates" ? [row, row] : [row]);
      const env = tradesTool();
      const { dry } = await env.book({ ...withGains, skip_tickers: "none" });
      if (scenario === "unrelated" || scenario === "matched" || scenario === "unpadded") {
        expect(env.create).toHaveBeenCalledOnce();
        expect(resultFor(dry.payload, "OR-FUND")?.cost_basis).toBe(scenario === "unrelated" ? 1000 : 950);
      } else {
        expect(env.create).not.toHaveBeenCalled();
        expect(resultFor(dry.payload, "OR-FUND")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/gains report/) });
      }
    },
  );

  it("does not use a sale of another ISIN even with identical proceeds", async () => {
    const row = gain("10/07/2026 10:00:00", "950", "1000");
    row[3] = "US0378331005";
    load([eurSale("OR-EU")], [row]);
    const env = tradesTool();
    const { dry } = await env.book(withGains);
    expect(env.create).not.toHaveBeenCalled();
    expect(dry.payload.warnings?.join(" ")).toMatch(/ISIN/);
  });

  it.each([true, false])("preserves the booked sale's FIFO row regardless of order (%s)", async reverse => {
    const rows = [eurSale("OR-A", "10/07/2026 09:59:00"), eurSale("OR-B")];
    load(reverse ? rows.reverse() : rows, [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool({ journals: [{ id: 7, document_number: "LY:OR-B", effective_date: "2026-07-10", registered: true } as Journal] });
    const { dry } = await env.book(withGains);
    expect(resultFor(dry.payload, "OR-A")?.status).toBe("skipped");
    expect(env.create).not.toHaveBeenCalled();
  });

  it.each([true, false])("date-only matches cannot reserve a FIFO row shared with a booked sale (reverse=%s)", async reverse => {
    const rows = [eurSale("OR-A", "10/07/2026"), eurSale("OR-B", "10/07/2026 11:00:00")];
    load(reverse ? rows.reverse() : rows, [gain("10/7/2026", "950", "1000")]);
    const env = tradesTool({ journals: [{ id: 7, title: "Lightyear Sell: 1.000000 AMD", document_number: "LY:OR-B", effective_date: "2026-07-10", registered: true } as Journal] });
    const { dry } = await env.book(withGains);
    expect(resultFor(dry.payload, "OR-A")?.status).toBe("skipped");
    expect(dry.payload.warnings?.join(" ")).toMatch(/Ambiguous gains report/);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("holds a FIFO row with two eligible owners and no exact timestamp", async () => {
    load([eurSale("OR-A", "10/07/2026 09:59:00"), eurSale("OR-B")], [gain("10/07/2026 10:01:00", "950", "1000")]);
    const env = tradesTool();
    await env.book(withGains);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("refuses a legacy journal added after preview even when the preview list remains cached", async () => {
    load([eurSale("OR-LEGACY")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    let cached: Journal[] | undefined;
    env.api.journals.listAll.mockImplementation(async () => cached ??= [...env.ledger.values()]);
    env.api.journals.invalidateListCache.mockImplementation(() => { cached = undefined; });
    const dry = await env.run({ ...withGains, dry_run: true });
    expect(dry.payload.created).toBe(1);
    env.ledger.set(7, { id: 7, document_number: "OR-LEGACY", effective_date: "2026-07-10", registered: true } as Journal);
    await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.create).not.toHaveBeenCalled();
  });

  it.each(["date", "currency", "list currency", "list date", "list postings", "postings", "two candidates", "wrong detail id", "valid"])("only suggests a uniquely proven recovery of an ambiguous EUR booking (%s)", async mode => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    env.create.mockImplementationOnce(async payload => {
      const row = structuredClone({ ...payload, id: 700, registered: false, is_deleted: false }) as Journal;
      if (mode === "date") row.effective_date = "2026-07-11";
      if (mode === "currency") row.cl_currencies_id = "USD";
      if (mode === "list date" || mode === "list postings") {
        env.api.journals.get.mockResolvedValueOnce(structuredClone(row));
        if (mode === "list date") row.effective_date = "2026-07-11";
        else row.postings![0]!.amount += 1;
      }
      if (mode === "list currency") {
        env.api.journals.get.mockResolvedValueOnce({ ...row, cl_currencies_id: undefined });
        row.cl_currencies_id = "USD";
      }
      if (mode === "postings") row.postings![0]!.amount += 1;
      if (mode === "two candidates") env.ledger.set(701, { ...row, id: 701 });
      if (mode === "wrong detail id") env.api.journals.get.mockResolvedValueOnce({ ...row, id: 701 });
      env.ledger.set(700, row);
      throw new Error("ambiguous create");
    });
    const { exec } = await env.book(withGains);
    expect(env.create).toHaveBeenCalledOnce();
    if (mode === "valid") expect(exec.payload.unconfirmed_journal_ids).toEqual([700]);
    else {
      expect(exec.payload.next_actions).toBeUndefined();
      expect(exec.payload.unconfirmed_journal_ids).toBeUndefined();
      expect(exec.payload.execution_report?.command_partitions.indeterminate).toHaveLength(1);
      if (mode !== "two candidates") expect(exec.payload.blocked_journal_ids).toEqual([700]);
      if (mode === "wrong detail id") {
        const original = env.ledger.get(700)!;
        env.ledger.set(702, { ...original, id: 702 });
        original.document_number = "renamed";
        const retry = await env.run({ ...withGains, dry_run: true });
        expect(retry.payload.next_actions).toBeUndefined();
        expect(retry.payload.unconfirmed_journal_ids).toBeUndefined();
        expect(retry.payload.blocked_journal_ids).toEqual([700]);
        expect(retry.payload.plan_handle).toBeUndefined();
        expect(env.create).toHaveBeenCalledOnce();
      }
    }
  });

  it.each(["renamed", "no ID", "unchanged"])("reserves ordinary EUR before create and checks the same ID across restarts (%s)", async mode => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    const stale = await env.run({ ...withGains, dry_run: true });
    const readReservation = () => pendingJournals(new Set(["OR-LAST"])).map(row => row.journal_id);
    let beforePost: Array<number | null> = [];
    let beforeGet: Array<number | null> = [];
    env.create.mockImplementationOnce(async payload => {
      beforePost = readReservation();
      if (mode !== "no ID") {
        env.ledger.set(700, structuredClone({ ...payload, id: 700, registered: false, is_deleted: false }) as Journal);
        env.api.journals.get.mockImplementationOnce(async () => {
          beforeGet = readReservation();
          throw new Error("offline");
        });
      }
      throw new Error("ambiguous create");
    });
    const { exec } = await env.book(withGains);
    expect(beforePost).toEqual([null]);
    if (mode !== "no ID") expect(beforeGet).toEqual([700]);
    if (mode === "renamed") env.ledger.get(700)!.document_number = "renamed";
    const restarted = tradesTool({ journals: [...env.ledger.values()] });
    const preview = await restarted.run({ ...withGains, dry_run: true });
    if (mode === "unchanged") {
      expect(preview.payload.plan_handle).toBeDefined();
      expect(preview.payload.duplicates_skipped).toBe(1);
      expect(readReservation()).toEqual([700]);
      await restarted.run({ ...withGains, dry_run: false, plan_handle: preview.payload.plan_handle });
      expect(readReservation()).toEqual([]);
    } else {
      if (mode === "renamed") expect(preview.payload).toMatchObject({ new_entries: 0, results: [{ status: "duplicate", journal_id: 700 }] });
      else expect(preview.payload).toMatchObject({ category: "lightyear_journal_unresolved" });
      await env.run({ ...withGains, dry_run: false, plan_handle: stale.payload.plan_handle });
      expect(env.create).toHaveBeenCalledOnce();
    }
    if (mode !== "no ID") expect(exec.payload.note).not.toMatch(/USD pool|lightyear_account/);
  });

  it("fails closed when pending EUR journals cannot be reserved and frees only a definitive rejection", async () => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    const broken = vi.spyOn(journalReservations, "upsertIf").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      const { exec } = await env.book(withGains);
      expect(exec.payload.execution_report?.stop_reason?.code).toBe("lightyear_reservation_failed");
      expect(env.create).not.toHaveBeenCalled();
    } finally { broken.mockRestore(); }
    env.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    await env.book(withGains);
    expect(pendingJournals(new Set(["OR-LAST"]))).toEqual([]);
    await env.book(withGains);
    expect(env.create).toHaveBeenCalledTimes(2);
    expect(pendingJournals(new Set(["OR-LAST"]))).toEqual([]);
  });

  // Astra switch review #2: the company-switch stop refuses the journal POST before sending
  // (an HTTP-level backstop; the server stops an unconfirmed execute before it spends the plan).
  it.each(["EUR distribution", "USD trade"] as const)("a company-switch stop at the POST leaves no claim, and an approved retry books (%s)", async kind => {
    const env = kind === "EUR distribution"
      ? (load([["01/04/2026 10:00:00", "DD-TESTEURSW", "AMD", "US0079031078", "Dividend", "0", "EUR", "0", "10.00", "0", "0", "10.00", "0"]]),
        setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions", { broker_account: 1120, income_account: 8330, tax_account: 8610 }))
      : methodBuy();
    const args = kind === "USD trade" ? method : {};
    const reference = kind === "USD trade" ? "OR-TESTLATE" : "DD-TESTEURSW";
    const stores = () => ({
      reservations: pendingJournals(new Set([reference])),
      trades: tradeHistory.read(),
      pool: poolEvents(env),
    });
    const before = stores();

    env.create.mockRejectedValueOnce(new CompanySwitchConfirmationRequiredError());
    const { exec } = await env.book(args);
    expect(exec.payload.execution_report).toMatchObject({ status: "mutation_failed", mutation_may_have_occurred: false });
    expect(exec.payload.execution_report?.command_partitions.failed).toEqual([
      expect.objectContaining({ code: "journal_create_rejected", mutation_occurred: false }),
    ]);
    expect(stores()).toEqual(before);

    // Re-prepare is clean and the approved execute books.
    const retry = await env.book(args);
    expect(retry.dry.payload.plan_handle).toBeDefined();
    expect(retry.exec.result.isError).toBeFalsy();
    expect(env.create).toHaveBeenCalledTimes(2);
    expect(pendingJournals(new Set([reference]))).toEqual([]);
  });

  it("keeps the reservation when the journal POST times out (outcome unknown)", async () => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    env.create.mockRejectedValueOnce(new HttpError("timeout", "network", "POST", "/journals"));
    const { exec } = await env.book(withGains);
    expect(exec.payload.execution_report?.mutation_may_have_occurred).toBe(true);
    expect(pendingJournals(new Set(["OR-LAST"])).map(row => row.journal_id)).toEqual([null]);
  });

  it("explains ordinary booking recovery when the kept records cannot be read", async () => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const rules = join(mkdtempSync(join(tmpdir(), "ly-damaged-")), "rules.md");
    mkdirSync(`${rules}.data`);
    writeFileSync(join(`${rules}.data`, "lightyear-pending-journals.json"), "{not json");
    vi.stubEnv("EARVELDAJA_RULES_FILE", rules);
    try {
      const env = tradesTool();
      const dry = await env.run({ ...withGains, dry_run: true });
      expect(dry.payload).toMatchObject({ category: "lightyear_history_unavailable", error: expect.stringMatching(/EARVELDAJA_RULES_FILE/) });
      expect(dry.payload.plan_handle).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it("checks legacy references again inside the final locked journal creation", async () => {
    load([eurSale("OR-LAST")], [gain("10/07/2026 10:00:00", "950", "1000")]);
    const env = tradesTool();
    const original = BookingGuard.prototype.createJournalOnce;
    const guard = vi.spyOn(BookingGuard.prototype, "createJournalOnce").mockImplementationOnce(function (this: BookingGuard, ...args) {
      env.ledger.set(7, { id: 7, document_number: "OR-LAST", effective_date: "2026-07-10", registered: true } as Journal);
      return original.apply(this, args);
    });
    try {
      await env.book(withGains);
      expect(guard).toHaveBeenCalledOnce();
      expect(env.create).not.toHaveBeenCalled();
    } finally {
      guard.mockRestore();
    }
  });

  it.each(["journal", "counterposting", "valued"])("checks USD valuation on every read-back posting (%s)", async mode => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const get = env.api.journals.get.getMockImplementation()!;
    env.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await get(id);
      if (id !== 9001) return journal;
      if (mode === "journal") return { ...journal, cl_currencies_id: "USD" };
      return { ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? p :
        { ...p, cl_currencies_id: "USD", base_amount: mode === "valued" ? p.amount : undefined }) };
    });
    const { exec } = await env.book(withGains);
    expect(env.create).toHaveBeenCalledOnce();
    expect(exec.payload.execution_report).toMatchObject({ stop_reason: { code: "usd_pool_commit_deferred" } });
    expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
    const retry = await env.run({ ...withGains, dry_run: true });
    expect(retry.payload.pending_duplicate_journal_ids ?? []).not.toContain(9001);
    expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
  });

  it("T-FC6: a sell read back with a different broker amount is partial_execution and the buy is not created", async () => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    const get = env.api.journals.get.getMockImplementation()!;
    env.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await get(id);
      return id !== 9001 ? journal : { ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, amount: 79 } : p) };
    });
    const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(exec.payload.execution_report).toMatchObject({ status: "partial_execution", stop_reason: { code: "usd_pool_commit_deferred" } });
    expect(exec.payload.next_actions).toBeUndefined();
    expect(exec.payload.unconfirmed_journal_ids).toBeUndefined();
    expect(exec.payload.note).toMatch(/9001.*review/i);
    const retry = await env.book(withGains);
    expect(retry.exec.payload.pending_duplicate_journal_ids ?? []).not.toContain(9001);
    expect(retry.exec.payload.blocked_journals).toMatchObject([{ journal_id: 9001, confirmation_blocked: true }]);
    expect(retry.dry.payload.blocked_journal_ids).toEqual([9001]);
    expect(retry.exec.payload.note).toMatch(/9001.*review/i);
    expect(poolEvents(env)).toMatchObject([{ ref: "OR-TESTFCS", state: "intent" }]);
  });

  it.each(["read error", "wrong posting"])("pins an ambiguous sell candidate before its first detail read (%s)", async mode => {
    load([S], [S_GAIN]);
    const dir = mkdtempSync(join(tmpdir(), "usd-pool-candidate-"));
    vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
    vi.stubEnv("EARVELDAJA_LOCK_DIR", join(dir, "locks"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });
    initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" }));
    const store = createUsdPoolStore();
    store.upsert([OPENING]);
    const env = fcTool({ store: storeView(store) });
    let seenAtRead: number | null | undefined;
    env.create.mockImplementationOnce(async payload => {
      const row = structuredClone({ ...payload, id: 9001, registered: false, is_deleted: false }) as Journal;
      env.ledger.set(9001, row);
      env.api.journals.get.mockImplementationOnce(async () => {
        seenAtRead = poolEvents({ store: storeView(createUsdPoolStore()) })[0]?.journal_id;
        if (mode === "read error") throw new Error("offline");
        return { ...row, postings: [] };
      });
      throw new Error("lost response");
    });
    const { exec } = await env.book(withGains);
    expect(seenAtRead).toBe(9001);
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    expect(exec.payload.next_actions).toBeUndefined();
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
    const original = env.ledger.get(9001)!;
    env.ledger.set(9002, { ...original, id: 9002 });
    original.document_number = "renamed";
    const retry = await env.run({ ...withGains, dry_run: true });
    expect(retry.payload.blocked_journal_ids).toEqual([9002]);
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("retains the created ID if readback fails and a renamed journal no longer matches the reference", async () => {
    load([S], [S_GAIN]);
    const env = fcTool();
    env.api.journals.get.mockRejectedValueOnce(new Error("momentary read failure"));
    await env.book(withGains);
    env.ledger.get(9001)!.document_number = "renamed";
    const retry = await env.book(withGains);
    expect(env.create).toHaveBeenCalledOnce();
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
    expect(retry.dry.payload.needs_decision).toMatchObject([{ journal_id: 9001 }]);
  });

  it.each(["empty", "currency conflict", "read error"])("pins the first listed candidate when recovery lists disagree (%s)", async mode => {
    load([S], [S_GAIN]);
    const env = fcTool();
    env.api.journals.get.mockRejectedValueOnce(new Error("momentary read failure"));
    await env.book(withGains);
    poolEvents(env)[0]!.journal_id = null;
    const original = env.ledger.get(9001)!;
    let listed = original;
    if (mode === "currency conflict") {
      delete original.cl_currencies_id;
      listed = { ...original, cl_currencies_id: "USD" } as Journal;
      env.api.journals.listAll.mockResolvedValueOnce([original]);
    } else if (mode === "read error") env.api.journals.listAll.mockRejectedValueOnce(new Error("list failed"));
    else env.api.journals.listAll.mockResolvedValueOnce([]);
    // What an execution does before it books anything.
    await loadPendingDuplicateJournals(env.api, [listed], [{ reference: "OR-TESTFCS", date: "2026-04-10" }], env.store, { key: OPENING.pool_key });
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
    env.ledger.set(9002, { ...original, id: 9002 });
    original.document_number = "renamed";
    const retry = await env.run({ ...withGains, dry_run: true });
    expect(retry.payload.blocked_journal_ids).toContain(9002);
    expect(poolEvents(env)).toMatchObject([{ state: "intent", journal_id: 9001 }]);
  });

  it("recovers a last trade's deferred booking even with no new pool commands", async () => {
    load([S], [S_GAIN]);
    const env = fcTool();
    env.api.journals.get.mockRejectedValueOnce(new Error("momentary read failure"));
    const { exec } = await env.book(withGains);
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    vi.spyOn(env.store, "reset").mockImplementationOnce(() => { throw new LockBusyError("test", 0); });
    const busy = await env.run({ ...withGains, dry_run: true });
    expect(busy.payload).toMatchObject({ category: "lock_busy", retry: "safe", mutation_occurred: false });
    expect(poolEvents(env)).toMatchObject([{ state: "intent" }]);
    const retry = await env.run({ ...withGains, dry_run: true });
    expect(retry.payload.pending_duplicate_journal_ids).toEqual([9001]);
    expect(retry.payload.next_actions).toBeUndefined();
    await env.run({ ...withGains, dry_run: false, plan_handle: retry.payload.plan_handle });
    expect(poolEvents(env)).toMatchObject([{ state: "committed", journal_id: 9001 }]);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each(["FIFO", "AVERAGE_COST"].flatMap(report => [undefined, "efs_fair_value"].map(policy => [report, policy] as const)))("T-FC2: a commit failure after the sell's journal is recovered on the next run without a second journal (%s report, %s)", async (report, reporting_method) => {
    const withGains = { capital_gains_file: GAINS_PATH.replace("FIFO", report), ...(reporting_method ? { reporting_method } : {}) };
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    const upsert = env.store.upsert.bind(env.store);
    let calls = 0;
    env.store.upsert = records => { calls += 1; if (calls === 2) throw new Error("disk full"); upsert(records); };
    const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.usd_pool_notes?.join(" ")).toContain("usd_pool_commit_deferred");
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(poolEvents(env)).toMatchObject([{ ref: "OR-TESTFCS", state: "intent" }]);
    // The next run (S is now booked) recovers S's intent before valuing B from the committed state.
    const { dry: retry, exec: retryExec } = await env.book(withGains);
    expect(resultFor(retry.payload, "OR-TESTFCB")).toMatchObject({ status: "would_create", pool: { relief_eur: 127.5 } });
    expect(retryExec.result.isError).toBeFalsy();
    expect(poolEvents(env)).toMatchObject([
      { ref: "OR-TESTFCS", state: "committed", journal_id: 9001 },
      { ref: "OR-TESTFCB", state: "committed", journal_id: 9002 },
    ]);
    expect(env.created.map(journal => journal.document_number)).toEqual(["LY:OR-TESTFCS", "LY:OR-TESTFCB"]);
    expect(env.ledger.get(9001)!.title!.endsWith(" (kaalutud keskmine)")).toBe(report === "AVERAGE_COST");
  });

  it("persists the returned ID on the unresolved intent across bundle reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "usd-pool-known-id-"));
    vi.stubEnv("EARVELDAJA_RULES_DIR", dir);
    try {
      const event = poolDistribution("DD-TEST001", "2026-03-16T14:16:27Z", 5100, 4800, 9001);
      createUsdPoolStore().upsert([{ ...event, state: "intent" }]);
      expect(createUsdPoolStore().read()).toMatchObject([{ state: "intent", journal_id: 9001 }]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("T-FC1: a stale-cache process cannot book a sell before another process's committed relief", async () => {
    const dir = mkdtempSync(join(tmpdir(), "usd-pool-q3-two-process-"));
    process.env.EARVELDAJA_RULES_DIR = dir;
    process.env.EARVELDAJA_LOCK_DIR = join(dir, "locks");
    try {
      initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" }));
      const processA = createUsdPoolStore();
      const processB = createUsdPoolStore();
      processA.upsert([OPENING]);
      expect(processB.read()).toHaveLength(1);
      const relief = committedRelief("OR-TESTFCA", "2026-04-15T10:00:00Z", 5000, 4500, 701);
      const viewB = storeView(processB);
      load([S], [S_GAIN]);
      const env = fcTool({ store: viewB, journals: [relief.journal] });
      const dry = await env.run({ ...withGains, dry_run: true });
      expect(resultFor(dry.payload, "OR-TESTFCS")).toMatchObject({ status: "would_create" });
      processA.upsert([relief.event]);
      expect(processB.read()).toHaveLength(1); // still stale outside the lock
      expect(insertPoolEvent(processB, { ...relief.event, pool_key: { ...relief.event.pool_key, lightyear_account: "OTHER" } })).toBe(false);
      const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
      expect(exec.result.content[0]!.text).toContain("plan_drift");
      expect(env.create).not.toHaveBeenCalled();
      const again = await env.run({ ...withGains, dry_run: true });
      expect(reviewCode(again.payload, "OR-TESTFCS")).toBe("usd_pool_backdated_event");
      expect(processA.read()!.filter(record => record.record === "event").map(record => (record as UsdPoolEvent).ref)).toEqual(["OR-TESTFCA"]);
    } finally {
      delete process.env.EARVELDAJA_RULES_DIR;
      delete process.env.EARVELDAJA_LOCK_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["the frozen rate string with equal cents (1.25 → 1.250001)", (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => {
      for (const outcome of Object.values(outcomes)) if (outcome.rate) outcome.rate.rate = "1.250001";
    }],
    ["the frozen rate date", (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => {
      for (const outcome of Object.values(outcomes)) if (outcome.rate) outcome.rate.rate_date = "2026-04-09";
    }],
  ])("drift: altering %s in the plan is plan_drift and books nothing", async (_label, tamper) => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    const consume = env.context.planStore.consume.bind(env.context.planStore);
    vi.spyOn(env.context.planStore, "consume").mockImplementation((handle, domain) => {
      const plan = consume(handle, domain);
      const privatePayload = structuredClone(plan.privatePayload) as unknown as { fx_outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }> };
      tamper(privatePayload.fx_outcomes);
      return { ...plan, privatePayload: privatePayload as unknown as PlanData };
    });
    const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(env.create).not.toHaveBeenCalled();
  });

  it.each([
    ["the gains row's cost basis", () => load([S, B], [gain("10/04/2026 10:00:00", "71.00", "80.08")])],
    ["the pairing (a conversion now funds the buy)", () => load([S, ...convIn("20/04/2026 09:59:30", "CN-TESTFCD", "50.00", "40.00"), B], [S_GAIN])],
  ])("drift: a change to %s between dry run and execute books nothing", async (_label, change) => {
    load([S, B], [S_GAIN]);
    const env = fcTool();
    const dry = await env.run({ ...withGains, dry_run: true });
    change();
    const exec = await env.run({ ...withGains, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).toBe(true);
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(env.create).not.toHaveBeenCalled();
    expect(poolEvents(env)).toEqual([]);
  });

  it("a sale and a purchase of the same second: the sale comes first", async () => {
    const mixedSell = sell("10/04/2026 10:00:00", "OR-TESTMXS", "100.00", "0");
    const mixedGain = gain("10/04/2026 10:00:00", "70.00", "80.00");
    // The same as with a purchase one second later: 50 of 200 USD at 170.
    for (const time of ["10:00:00", "10:00:01"]) {
      load([buy(`10/04/2026 ${time}`, "OR-TESTMXB1", "50.00"), mixedSell], [mixedGain]);
      const env = fcTool(), { dry } = await env.book(withGains);
      expect(resultFor(dry.payload, "OR-TESTMXB1")).toMatchObject({ pool: { relief_eur: 42.5 } });
      expect(poolTotals(env, 10000, 9000)).toEqual({ usd: 15000, eur: 12750 });
    }
  });

  it("T-FC7: 200 random sell/buy sequences book balanced cents, never take the pool negative, and close it at zero", async () => {
    let seed = 20261101;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const money = (cents: number) => (cents / 100).toFixed(2);
    for (let sequence = 0; sequence < 200; sequence++) {
      const rows: string[][] = [];
      const gains: string[][] = [];
      const rates: Record<string, string> = {};
      let usd = 0;
      const steps = 2 + Math.floor(random() * 4);
      for (let step = 0; step < steps; step++) {
        const day = String(1 + step * 5).padStart(2, "0");
        const ts = `${day}/04/2026 10:00:00`;
        rates[`2026-04-${day}`] = (1.05 + random() * 0.2).toFixed(4);
        const last = step === steps - 1;
        if (!last && (usd === 0 || random() < 0.5)) {
          const net = 100 + Math.floor(random() * 50000);
          const fee = Math.floor(random() * 50);
          rows.push(sell(ts, `OR-TESTR${sequence}S${step}`, money(net + fee), money(fee)));
          gains.push(gain(ts, money(Math.floor(net * 0.8)), money(Math.round((net + fee) / Number(rates[`2026-04-${day}`])))));
          usd += net;
        } else {
          // The last step spends whatever is left, so the pool must close at exactly 0 / €0.
          const gross = last ? usd : 1 + Math.floor(random() * usd);
          if (gross === 0) continue;
          const fee = Math.min(gross - 1, Math.floor(random() * 30));
          rows.push(buy(ts, `OR-TESTR${sequence}B${step}`, money(gross), money(fee)));
          usd -= gross;
        }
      }
      load(rows, gains);
      const env = tradesTool({ pool: [poolOpening(0, 0, "1.1", "2026-03-31")], fetch: rateFetch("1.1", rates) });
      const { exec } = await env.book(withGains);
      expect(exec.result.isError, `sequence ${sequence}`).toBeFalsy();
      expect(env.created).toHaveLength(rows.length);
      for (const created of env.created) {
        const signed = created.postings!.reduce((sum, p) => sum + Math.round(p.amount * 100) * (p.type === "D" ? 1 : -1), 0);
        expect(signed, `sequence ${sequence} ${created.document_number}`).toBe(0);
        expect(created.postings!.every(p => p.amount > 0 && Math.abs(p.amount * 100 - Math.round(p.amount * 100)) < 1e-6)).toBe(true);
      }
      let running = { usd: 0, eur: 0 };
      for (const event of poolEvents(env)) {
        running = { usd: running.usd + event.usd_cents, eur: running.eur + event.eur_cents };
        expect(running.usd).toBeGreaterThanOrEqual(0);
        expect(running.eur).toBeGreaterThanOrEqual(0);
        if (running.usd === 0) expect(running.eur, `sequence ${sequence}`).toBe(0);
      }
      expect(running).toEqual({ usd: 0, eur: 0 });
    }
  }, 120_000);
});
