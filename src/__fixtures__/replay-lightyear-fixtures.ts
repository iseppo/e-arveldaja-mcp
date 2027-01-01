import { baseNumber, withDigest } from "../lightyear/numbers.js";
import { addUtcDays } from "../date-utils.js";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { lightyearStatementCsv } from "./lightyear-rows.js";
import { POOL_KEY, poolJournal, poolOpening, rateFetch, setupPoolTool as setupTool } from "./lightyear-pool-harness.js";
import { decodeAnswer, type RouteFixture } from "./replay-route-fixtures.js";
import { resetAccountingRulesCache, saveLightyearBookingFrequency } from "../accounting-rules.js";
import type { Journal } from "../types/api.js";

// SYNTHETIC Lightyear base fixtures for the replay routes: real dry-run answers
// of book_lightyear_trades / book_lightyear_distributions (in-memory journals,
// pool store and offline ECB rates from the existing Lightyear harness). The
// statements are written to a temporary folder; every reference, ticker
// amount and id is made up.

const TRADE_ACCOUNTS = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 };
const DISTRIBUTION_ACCOUNTS = { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610 };

function statementFile(folder: string, period: string, rows: readonly string[][]): string {
  period = addUtcDays(period.slice(0, 10), -14) + period.slice(10);
  const path = join(folder, `AccountStatement-LY-TESTACCT1-${period}_en.csv`);
  writeFileSync(path, lightyearStatementCsv(rows));
  return path;
}

const row = (date: string, ref: string, ticker: string, isin: string, type: string, qty: string, ccy: string, price: string, gross: string, fx: string, fee: string, net: string, tax: string) =>
  [date, ref, ticker, isin, type, qty, ccy, price, gross, fx, fee, net, tax];

// Lightyear MCP activity items (the shapes listActivity returns).
const money = (value: number, currency = "EUR") => ({ amount: value, currency });
const EUR_ASSET = { type: "COMMON_STOCK", currency: "EUR", symbol: "SAP", isin: "DE0007164600" };
const USD_ASSET = { type: "COMMON_STOCK", currency: "USD", symbol: "AMD", isin: "US0079031078" };
function mcpOrder(time: string, side: "BUY" | "SELL", value: number, fee: number, currency = "EUR", instrumentId = "eur") {
  const cash = side === "BUY" ? -(value + fee) : value - fee;
  return {
    type: "ORDER", state: "COMPLETE", time, bookedTime: time, instrumentId, amount: money(cash, currency),
    details: { side, filledQuantity: 1, fillTime: time, averagePrice: money(value, currency), valueExcludingFees: money(value, currency),
      totalCostOrProceeds: money(Math.abs(cash), currency), fees: fee ? { EXECUTION_FEE: money(fee, currency) } : {}, conversions: [] },
  };
}
const mcpDeposit = (time: string, value: number) => ({ type: "DEPOSIT", state: "COMPLETE", time, bookedTime: time, amount: money(value), details: { amount: money(value) } });
function mcpActivity(items: Array<{ bookedTime: string }>, window: Record<string, string> = { from: "2026-03-01", through: "2026-03-19" }) {
  const sorted = [...items].sort((a, b) => b.bookedTime.localeCompare(a.bookedTime));
  return { account_id: "acct-example", booked_through: "2026-03-20", read_from: "2020-01-01", reconciled: true, ...window,
    pages: [{ page: 0, response: { hasMore: false, items: sorted, instruments: { eur: EUR_ASSET, usd: USD_ASSET } } }] };
}

function setupPoolTool<T>(tool: string, defaults: Record<string, unknown>, options: NonNullable<Parameters<typeof setupTool>[2]>) {
  const period = /(\d{4}-\d{2}-\d{2})_/.exec(String(defaults.file_path))?.[1];
  const day = period ? addUtcDays(period, 13) : "2026-02-28";
  const opening = poolOpening(0, 0, "1", day, { ...POOL_KEY, broker_dimension_id: Number(defaults.broker_dimension_id) || null });
  return setupTool<T>(tool, { ...(period ? { statement_exported_on: new Date().toISOString().slice(0, 10) } : {}), ...defaults }, { bareList: true, ...options, pool: options.pool?.length ? options.pool : [opening] });
}

type PoolEnv = ReturnType<typeof setupPoolTool<unknown>>;

/** The broker account 1120 with one dimension (77), so postings and pool keys carry a dimension. */
function withBrokerDimension(env: PoolEnv): PoolEnv {
  env.api.readonly.getAccountDimensions.mockResolvedValue([{ id: 77, accounts_id: 1120, title_est: "Lightyear", is_deleted: false }]);
  return env;
}

/** A fresh accounting-rules bundle: each scenario starts with no trade history or booking-frequency setting. */
function freshRules(): void {
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "replay-ly-rules-")), "accounting-rules");
  resetAccountingRulesCache();
}

async function dryRun(tool: string, defaults: Record<string, unknown>, options: Parameters<typeof setupPoolTool>[2], args: Record<string, unknown> = {},
  prepare: (env: PoolEnv) => PoolEnv = env => env): Promise<unknown> {
  freshRules();
  const env = prepare(setupPoolTool<unknown>(tool, { ...defaults, broker_dimension_id: args.broker_dimension_id ?? defaults.broker_dimension_id }, options));
  if (args.own_entries) args = { ...args, own_entries: await answers(env, {}, args.own_entries as { journal_id: number; books: string[] }[]) };
  return decodeAnswer((await env.run({ ...args, dry_run: true })).result);
}

async function answers(env: PoolEnv, args: Record<string, unknown>, requested: { journal_id: number; books: string[] }[]) {
  const { needs_decision } = (await env.run({ ...args, dry_run: true })).payload as { needs_decision: { journal_id: number; question_id: string }[] };
  return requested.map(answer => ({ ...answer, question_id: needs_decision.find(row => row.journal_id === answer.journal_id)!.question_id }));
}

/** A dry run while the ECB does not answer: USD income stays without a value. */
async function runWithoutRates(env: PoolEnv, args: Record<string, unknown>): Promise<unknown> {
  const answer = env.fetch.getMockImplementation()!;
  env.ecbCache.clear();
  env.fetch.mockRejectedValue(new Error("network down"));
  try {
    return decodeAnswer((await env.run({ ...args, dry_run: true })).result);
  } finally {
    env.fetch.mockImplementation(answer);
  }
}

/** Runs `body` with a fresh accounting-rules bundle (booking frequency, trade history) and restores the environment. */
async function withRulesBundle<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.EARVELDAJA_RULES_DIR;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.EARVELDAJA_RULES_DIR;
    else process.env.EARVELDAJA_RULES_DIR = previous;
    resetAccountingRulesCache();
  }
}

export async function lightyearFixtures(): Promise<RouteFixture[]> {
  return withRulesBundle(async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "replay-ly-")));
    const out: RouteFixture[] = [];
    const trades = (name: string, payload: unknown) => out.push({ route: "book_lightyear_trades", name, payload });
    const distributions = (name: string, payload: unknown) => out.push({ route: "book_lightyear_distributions", name, payload });

    // A mixed month under the micro-entity cost model from a pool opening, on a broker dimension: EUR buys, a
    // sale from reconciled lots, a GBP buy with its 1:1 conversion, USD bought and spent, and a cash-fund sweep kept apart.
    const mixedFile = statementFile(folder, "2026-02-01_2026-02-28", [
      row("10/02/2026 11:15:16", "OR-FIRST", "AMD", "US0079031078", "Buy", "1", "EUR", "10", "10.50", "", "0.50", "10", "0"),
      row("11/02/2026 10:00:00", "OR-CASH", "BRICEKSP", "IE000GWTNRJ7", "Buy", "1", "EUR", "1", "1", "", "0", "1", "0"),
      row("12/02/2026 15:00:00", "CN-USD1", "", "", "Conversion", "0", "EUR", "0", "-50.80", "1.188119", "0.30", "-50.50", "0"),
      row("12/02/2026 15:00:00", "CN-USD1", "", "", "Conversion", "0", "USD", "0", "60", "0.841667", "0", "60", "0"),
      row("12/02/2026 15:00:01", "OR-USD", "NVDA", "US67066G1040", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
      row("13/02/2026 15:00:00", "CN-GBP1", "", "", "Conversion", "0", "EUR", "0", "-58.50", "0.859107", "0.30", "-58.20", "0"),
      row("13/02/2026 15:00:00", "CN-GBP1", "", "", "Conversion", "0", "GBP", "0", "50", "1.164", "0", "50", "0"),
      row("13/02/2026 15:00:01", "OR-GBP", "SHEL", "GB00BP6MXD84", "Buy", "1", "GBP", "49.50", "50", "", "0.50", "49.50", "0"),
      row("18/02/2026 12:15:16", "OR-USDPOOL", "AMD", "US0079031078", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
      row("20/02/2026 12:00:00", "OR-SALE", "SAP", "DE0007164600", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0"),
    ]);
    const signoff = { reconciliation_id: "LY-202601", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    trades("mixed month, micro cost model", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", reporting_method: "efs_micro_abridged_cost", file_path: mixedFile, broker_dimension_id: 77 },
      { pool: [poolOpening(12000, 10000, "1.2", "2026-01-31", { ...POOL_KEY, broker_dimension_id: 77 })], fetch: rateFetch("1.2") },
      { monthly_mixed: { month: "2026-02", ...signoff }, cost_basis: { method: "fifo", ...signoff, as_of: "2026-01-31",
        lots: [{ isin: "DE0007164600", reference: "OR-OPEN", acquired_on: "2026-01-12", quantity: "1", carrying_cents: 3000 }] } },
      withBrokerDimension));

    // A free order whose only fee is that of its own exchange.
    const poundsFile = statementFile(folder, "2026-02-01_2026-02-28", [
      row("13/02/2026 15:00:00", "CN-GBP2", "", "", "Conversion", "0", "EUR", "0", "-58.50", "0.859107", "0.30", "-58.20", "0"),
      row("13/02/2026 15:00:00", "CN-GBP2", "", "", "Conversion", "0", "GBP", "0", "50", "1.164", "0", "50", "0"),
      row("13/02/2026 15:00:01", "OR-GBP2", "SHEL", "GB00BP6MXD84", "Buy", "1", "GBP", "50", "50", "", "0", "50", "0"),
    ]);
    trades("free order with the fee of its own exchange", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_micro_abridged_cost", file_path: poundsFile }, { pool: [poolOpening(0, 0, "1.2", "2026-01-31")] }));

    // More dollars than the purchase took: one part of the fee is its cost, the rest an expense.
    const dollarsFile = statementFile(folder, "2026-02-01_2026-02-28", [
      row("13/02/2026 15:00:00", "CN-USD2", "", "", "Conversion", "0", "EUR", "0", "-75.30", "1.2", "0.30", "-75", "0"),
      row("13/02/2026 15:00:00", "CN-USD2", "", "", "Conversion", "0", "USD", "0", "90", "0.833333", "0", "90", "0"),
      row("13/02/2026 15:00:01", "OR-USD2", "NVDA", "US67066G1040", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
    ]);
    trades("dollars exchanged for one purchase", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_micro_abridged_cost", file_path: dollarsFile }, { pool: [poolOpening(0, 0, "1.2", "2026-01-31")], fetch: rateFetch("1.2") }));

    // A USD→EUR conversion with no fee and no FX needs no entry.
    const journalFreeFile = statementFile(folder, "2026-01-01_2026-01-31", [
      row("13/01/2026 10:00:00", "CN-TESTQ4C5", "", "", "Conversion", "0", "USD", "0", "-0.37", String(0.31 / 0.37), "0", "-0.37", "0"),
      row("13/01/2026 10:00:00", "CN-TESTQ4C5", "", "", "Conversion", "0", "EUR", "0", "0.31", String(0.37 / 0.31), "0", "0.31", "0"),
    ]);
    trades("journal-free USD conversion", await dryRun("book_lightyear_trades", { ...TRADE_ACCOUNTS, file_path: journalFreeFile },
      { pool: [poolOpening(37, 31, "1.1935", "2025-12-31")] }));

    // One monthly journal of EUR buys, after a mid-year switch from per-trade journals (broker dimension).
    const monthlyFile = statementFile(folder, "2024-07-01_2024-07-31", [
      row("10/07/2024 11:15:16", "OR-JULY", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"),
      row("31/07/2024 23:59:59", "OR-JULY2", "NVDA", "US67066G1040", "Buy", "2", "EUR", "20", "40.10", "", "0.10", "40", "0"),
    ]);
    const june: Journal = { id: 8, document_number: "LY:OR-JUNE", registered: true, effective_date: "2024-06-05", is_deleted: false,
      postings: [{ accounts_id: 1550, type: "D", amount: 10 }, { accounts_id: 1120, accounts_dimensions_id: 77, type: "C", amount: 10 }] };
    trades("monthly EUR buys after a transition", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: monthlyFile, broker_dimension_id: 77 }, { journals: [june] },
      { monthly_mixed: { month: "2024-07", ...signoff }, reporting_method: "efs_micro_abridged_cost" }, env => {
        saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "monthly", effective_from: "2024-07-01" });
        return withBrokerDimension(env);
      }));

    // A statement over two months with an ambiguous purchase and other flows.
    const registerFile = statementFile(folder, "2026-02-01_2026-03-31", [
      row("10/02/2026 11:15:16", "OR-ETF", "VWCE", "IE00BK5BQT80", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"),
      row("10/02/2026 11:15:16", "OR-ETF", "VWCE", "IE00BK5BQT80", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"),
      row("18/03/2026 12:15:16", "OR-USD", "AMD", "US0079031078", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
      row("01/02/2026 09:00:00", "DT-1", "", "", "Deposit", "", "EUR", "", "1000", "", "", "1000", ""),
      row("03/02/2026 09:00:00", "WT-1", "", "", "Withdrawal", "", "EUR", "", "-100", "", "", "-100", ""),
      row("11/02/2026 09:00:00", "DD-1", "AMD", "US0079031078", "Dividend", "", "EUR", "", "3", "", "", "3", ""),
      row("11/02/2026 10:00:00", "OR-CASH", "BRICEKSP", "", "Buy", "1", "EUR", "1", "1", "", "", "1", ""),
      row("12/02/2026 15:00:00", "CN-REG1", "", "", "Conversion", "0", "EUR", "0", "-50.50", "1.188119", "0", "-50.50", "0"),
      row("12/02/2026 15:00:00", "CN-REG1", "", "", "Conversion", "0", "USD", "0", "60", "0.841667", "0", "60", "0"),
      row("13/02/2026 09:00:00", "OR-ODD", "AMD", "US0079031078", "Split", "1", "EUR", "", "0", "", "", "0", ""),
      row("14/02/2026 09:00:00", "OR-SKIP", "TSLA", "US88160R1014", "Buy", "1", "EUR", "5", "5", "", "0", "5", "0"),
    ]);
    trades("two months of trades", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: registerFile, broker_dimension_id: 77 }, { pool: [], fetch: rateFetch("1.2") },
      { reporting_method: "efs_fair_value", skip_tickers: "BRICEKSP,TSLA" }, withBrokerDimension));

    // A pool-funded USD buy (realised FX on the pool part) beside booked distributions.
    const distributionRows = [
      row("01/10/2026 10:00:00", "IN-TESTFUND01", "ICSUSSDP", "IE00B44QSF52", "Distribution", "0", "USD", "0", "8.06", "0", "0.31", "7.75", "0"),
      row("02/10/2026 10:00:00", "DD-TESTNVDA01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"),
    ];
    const fundedRows = [
      ...distributionRows,
      row("19/10/2026 14:43:15", "OR-TESTSWEEP1", "ICSUSSDP", "IE00B44QSF52", "Sell", "9.05", "USD", "1", "9.05", "0", "0", "9.05", "0"),
      row("19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "EUR", "0", "-349.91", "1.121196", "1.22", "-348.69", "0"),
      row("19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "USD", "0", "390.95", "0.891904", "0", "390.95", "0"),
      row("19/10/2026 14:43:49", "OR-TESTBUY001", "NVDA", "US67066G1040", "Buy", "2", "USD", "199.80", "400.00", "0", "0.40", "399.60", "0"),
    ];
    const fundedFile = statementFile(folder, "2026-09-01_2026-10-30", fundedRows);
    const workedPool = [poolOpening(0, 0, "1.1225", "2026-09-30")];
    const verified = (journal: Journal): Journal => ({ ...journal, document_number: withDigest(baseNumber(journal.document_number!), journal.effective_date, journal.postings!, () => true) });
    const workedJournals = [
      verified({ ...poolJournal(501, "IN-20261001T100000-DISTRIBUTION-USD-ICSUSSDP", 686), effective_date: "2026-10-01" }),
      verified({ ...poolJournal(502, "IN-20261002T100000-DIVIDEND-USD-NVDA", 116), effective_date: "2026-10-02" }),
    ];
    trades("pool-funded USD buy", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_fair_value", file_path: fundedFile }, { pool: workedPool, journals: workedJournals }));
    trades("a purchase after a change of the treatment of purchase fees", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_micro_abridged_cost", file_path: fundedFile }, { pool: workedPool, journals: workedJournals },
      { reporting_method_change: { from: "efs_fair_value", first_day: "2026-10-01", reason: "The abridged report requires cost", owner_confirmed: true } }));
    trades("USD rows on another broker dimension", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_fair_value", file_path: fundedFile, broker_dimension_id: 77 }, { pool: [], journals: workedJournals }, {}, withBrokerDimension));
    // The owner answers that the purchase was booked by hand, and a later conversion follows.
    const handBooked: Journal = { id: 503, document_number: "KD-503", effective_date: "2026-10-19", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1550, type: "D", amount: 356.35 }, { accounts_id: 1120, type: "C", amount: 356.35 }] };
    trades("a purchase booked by hand, with the owner's answer", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, reporting_method: "efs_fair_value", file_path: statementFile(folder, "2026-09-01_2026-10-30", [...fundedRows,
        row("20/10/2026 10:00:00", "CN-TESTLATER1", "", "", "Conversion", "0", "EUR", "0", "-89.19", "1.121201", "0", "-89.19", "0"),
        row("20/10/2026 10:00:00", "CN-TESTLATER1", "", "", "Conversion", "0", "USD", "0", "100.00", "0.8919", "0", "100.00", "0")]) },
      { pool: workedPool, journals: [...workedJournals, handBooked] }, { own_entries: [{ journal_id: 503, books: ["OR-20261019T144349-BUY-USD-NVDA-2"] }] }));
    // Entries by hand on the broker account whose amounts are those of a purchase and of a dividend: one question each.
    const byHand = (id: number, date: string, title: string, amount: number, account: number): Journal => ({ id, title, effective_date: date, registered: true, is_deleted: false,
      postings: [{ accounts_id: account, type: amount < 0 ? "D" : "C", amount: Math.abs(amount) }, { accounts_id: 1120, type: amount < 0 ? "C" : "D", amount: Math.abs(amount) }] });
    trades("an entry by hand near a purchase", await dryRun("book_lightyear_trades", { ...TRADE_ACCOUNTS, file_path: statementFile(folder, "2026-10-01_2026-10-31", [
      row("10/10/2026 10:00:00", "OR-TESTHAND1", "SAP", "DE0007164600", "Buy", "1", "EUR", "25", "25.00", "", "0", "25", "0"), distributionRows[1]!.map((cell, index) => index === 0 ? "11/10/2026 10:00:00" : cell)]) },
    { journals: [{ ...byHand(504, "2026-10-12", "Aktsiad", -25, 1550), document_number: "KD-7" }] }));
    const nearIncome = [
      row("10/10/2026 10:00:00", "DD-TESTHAND1", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "5", "0"),
      distributionRows[1]!.map((cell, index) => index === 0 ? "11/10/2026 10:00:00" : cell),
      row("12/10/2026 12:00:00", "CN-TESTHAND3", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("12/10/2026 12:00:00", "CN-TESTHAND3", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("12/10/2026 09:00:00", "DD-TESTHAND3", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      row("13/10/2026 10:00:00", "DD-TESTHAND4", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "3", "0", "0", "3", "0"),
      row("20/10/2026 10:00:00", "DD-TESTHAND2", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "6", "", "0", "6", "0"),
    ];
    for (const [name, rows] of [["an entry by hand near a dividend", nearIncome], ["an entry by hand near every dividend", nearIncome.slice(0, -1)]] as const) {
      const dividend = poolJournal(506, "IN-20261011T100000-DIVIDEND-USD-NVDA", 116, 8330);
      const earlier = verified({ ...dividend, title: "Lightyear dividend NVDA", registered: false, effective_date: "2026-10-11",
        postings: dividend.postings!.map(p => ({ ...p, cl_currencies_id: "EUR", base_amount: p.amount, ...(p.accounts_id === 8330 ? { accounts_dimensions_id: 91 } : {}) })) });
      if (rows === nearIncome) distributions("a verified draft beside a new dividend", await dryRun("book_lightyear_distributions",
        { ...DISTRIBUTION_ACCOUNTS, file_path: statementFile(folder, "2026-10-01_2026-10-31", [...rows]) }, { journals: [earlier] }));
      distributions(name, await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: statementFile(folder, "2026-10-01_2026-10-31", [...rows]) },
        { journals: [earlier, { ...byHand(505, "2026-10-12", "Dividend", 5, 8330), document_number: "reward" }] }));
    }
    // Rerun after booking the funded buy: the earlier draft is listed as pending, or held when its current
    // detail differs (postings, no postings, registered since listing).
    const dimensionKey = { ...POOL_KEY, broker_dimension_id: 77 };
    const onDimension = (journal: Journal): Journal => ({ ...journal,
      postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: 77 } : p) });
    const heldVariants: Array<[string, (journal: Journal) => Journal]> = [
      ["pending", journal => journal],
      ["held: postings changed", journal => ({ ...journal, postings: journal.postings!.map(p => ({ ...p, amount: p.amount + 1, base_amount: p.amount + 1 })) })],
      ["held: no postings", journal => ({ ...journal, postings: [] })],
      ["held: registered since listing", journal => ({ ...journal, registered: true })],
    ];
    for (const [variant, detail] of heldVariants) {
      freshRules();
      const funded = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, reporting_method: "efs_fair_value", file_path: fundedFile, broker_dimension_id: 77 },
        { pool: workedPool.map(record => ({ ...record, ...dimensionKey })), journals: workedJournals.map(onDimension).map(verified) }));
      await funded.book();
      const listedDetail = funded.api.journals.get.getMockImplementation()!;
      funded.api.journals.get.mockImplementation(async (id: number) => {
        const journal = await listedDetail(id);
        return id > 9000 ? detail({ ...journal, postings: journal.postings!.map(p => ({ ...p, cl_currencies_id: "EUR", base_amount: p.amount })) }) : journal;
      });
      trades(`rerun after booking: ${variant}`, decodeAnswer((await funded.run({ dry_run: true })).result));
    }

    // A repeated month lists each purchase that the monthly journal books.
    freshRules();
    const inspectedFile = statementFile(folder, "2024-02-01_2024-02-29", [
      row("10/02/2024 11:15:16", "OR-ONE", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"),
      row("29/02/2024 23:59:59", "OR-TWO", "NVDA", "US67066G1040", "Buy", "2", "EUR", "20", "40.10", "", "0.10", "40", "0"),
    ]);
    const inspectedArgs = { monthly_mixed: { month: "2024-02", ...signoff }, reporting_method: "efs_micro_abridged_cost" };
    const inspected = setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: inspectedFile }, {});
    await inspected.book(inspectedArgs);
    trades("repeated monthly purchases", decodeAnswer((await inspected.run({ ...inspectedArgs, dry_run: true })).result));
    // Another repeated month, with fees expensed and the monthly frequency saved.
    freshRules();
    saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "monthly", effective_from: "2024-01-01" });
    const fairValueArgs = { monthly_mixed: { month: "2024-02", ...signoff }, reporting_method: "efs_fair_value", broker_dimension_id: 77 };
    const fairValue = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: inspectedFile, broker_dimension_id: 77 }, {}));
    await fairValue.book(fairValueArgs);
    trades("repeated monthly purchases, fair value", decodeAnswer((await fairValue.run({ ...fairValueArgs, dry_run: true })).result));

    // A USD sale kept in the pool, matched to its capital-gains row (Lightyear's own gain beside the ECB-valued one).
    const gainsFile = join(folder, "CapitalGainsStatement-TESTACCT1-2026,FIFO.csv");
    writeFileSync(gainsFile, ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
      ["17/04/2026 14:10:12", "AMD", "AMD", "US0079031078", "United States", "equity", "0", "1", "61.65", "85.00", "23.35"].map(value => `"${value}"`).join(",")].join("\n") + "\n");
    const poolSellFile = statementFile(folder, "2026-04-01_2026-04-30", [
      row("17/04/2026 14:10:12", "OR-TESTQ3S4", "AMD", "US0079031078", "Sell", "1", "USD", "100.00", "100.00", "0", "0.10", "99.90", "0"),
      row("17/04/2026 14:10:21", "OR-TESTQ3B4", "NVDA", "US67066G1040", "Buy", "1", "USD", "99.80", "99.90", "0", "0.10", "99.80", "0"),
    ]);
    trades("USD sale kept in the pool, with its capital-gains row", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: poolSellFile }, { pool: [poolOpening(0, 0, "1.1797", "2026-03-31")], fetch: rateFetch("1.1797") },
      { capital_gains_file: gainsFile, reporting_method: "efs_fair_value" }));

    // A confirmed change from FIFO to weighted average at a financial-year start, alone and with a second Lightyear account.
    const newYearFile = statementFile(folder, "2026-01-01_2026-01-31", [
      row("12/01/2026 10:00:00", "OR-NEWYEAR", "SAP", "DE0007164600", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0")]);
    const otherSale: Journal = { id: 71, document_number: "LY:OR-OTHER", effective_date: "2025-10-10", title: "Lightyear Sell: 1.000000 SAP",
      registered: true, is_deleted: false, postings: [{ accounts_id: 1120, type: "D", amount: 30 }, { accounts_id: 1550, type: "C", amount: 30 }] };
    for (const other of [false, true]) {
      trades(`change of cost method${other ? ", second Lightyear account" : ""}`, await dryRun("book_lightyear_trades",
        { ...TRADE_ACCOUNTS, file_path: newYearFile, reporting_method: "efs_fair_value" },
        other ? { journals: [otherSale], pool: [poolOpening(0, 0, "1"), poolOpening(0, 0, "1", "2025-12-31", { ...POOL_KEY, lightyear_account: "OTHERACC" })] } : {},
        { cost_basis: { ...signoff, method: "weighted_average", as_of: "2025-12-31",
          method_change: { from: "fifo", reason: "Average cost presents frequent trades more fairly", comparatives_considered: true },
          lots: [{ isin: "DE0007164600", reference: "OR-OPEN", acquired_on: "2025-09-12", quantity: "2", carrying_cents: 6000 }] } }));
    }

    trades("restore a lost change before the confirmed start", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: newYearFile, reporting_method: "efs_fair_value" },
      { journals: [otherSale], pool: [poolOpening(0, 0, "1", "2026-01-05")] },
      { cost_basis: { ...signoff, method: "weighted_average", as_of: "2026-01-05",
        method_change: { from: "fifo", restore_from: "2026-01-01", reason: "Average cost presents frequent trades more fairly", comparatives_considered: true },
        lots: [{ isin: "DE0007164600", reference: "OR-OPEN", acquired_on: "2025-09-12", quantity: "2", carrying_cents: 6000 }] } }));

    // Lightyear MCP activity: an EUR buy, a USD buy without its conversion (held), a sale with reconciled cost basis.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-20T12:00:00Z"));
    try {
      const mcpDefaults = { ...TRADE_ACCOUNTS, file_path: undefined, lightyear_account: "TESTACCT1", reporting_method: "efs_fair_value" };
      trades("MCP activity with a held USD buy", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-10T10:00:00Z", "BUY", 100, 1), mcpOrder("2026-03-16T15:00:01Z", "BUY", 100, 1, "USD", "usd")]),
      }));
      // The opening computed from the whole history, before the owner confirms it (again after another figure was confirmed).
      const openingArgs = {
        mcp_activity: { ...mcpActivity([mcpOrder("2026-02-10T10:00:00Z", "BUY", 100, 1), mcpDeposit("2026-02-09T10:00:00Z", 500)]), read_from: "2020-01-01" },
        reporting_method: "efs_micro_abridged_cost",
        cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", complete_statement_confirmed: true, opening_from_history: {
          splits: [{ isin: EUR_ASSET.isin, first_day: "2026-02-20", new_shares: 2, old_shares: 1 }], no_split_isins: [USD_ASSET.isin], confirmed_opening: "0".repeat(64) } } };
      for (const dimensions of [{}, { investment_dimension_id: 31, broker_dimension_id: 32 }])
        trades("MCP opening question", await dryRun("book_lightyear_trades", mcpDefaults, {}, { ...openingArgs, ...dimensions }));
      // The book expensed the fee while the historical cost calculation capitalizes it.
      trades("MCP opening cost difference", await dryRun("book_lightyear_trades", mcpDefaults, { journals: [{
        id: 8801, effective_date: "2026-02-10", registered: true, operation_type: "ENTRY", title: "Lightyear Buy: 1.000000 SAP",
        postings: [{ accounts_id: 1550, type: "D", amount: 100 }, { accounts_id: 8335, type: "D", amount: 1 },
          { accounts_id: 1120, type: "C", amount: 101 }],
      }] }, openingArgs));
      const estimate = setupTool<unknown>("book_lightyear_trades", mcpDefaults, {});
      trades("MCP opening before start", decodeAnswer((await estimate.run({ ...openingArgs, dry_run: true })).result));
      trades("MCP sale against reconciled lots", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-11T10:00:00Z", "SELL", 120, 1)]),
        reporting_method: "efs_fair_value",
        cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", balances_and_fees_reconciled: true,
          complete_statement_confirmed: true, lots: [{ isin: EUR_ASSET.isin, reference: "OR-OPEN", acquired_on: "2026-02-02", quantity: "1", carrying_cents: 9000 }] },
      }));
      freshRules();
      const byOwner: Journal = { id: 82, document_number: "KD-9", effective_date: "2026-03-10", registered: true, is_deleted: false,
        postings: [{ accounts_id: 1120, type: "C", amount: 101 }, { accounts_id: 1550, type: "D", amount: 101 }] };
      const answered = setupPoolTool<unknown>("book_lightyear_trades", mcpDefaults, { journals: [byOwner] });
      const ownFile = statementFile(folder, "2026-03-01_2026-03-19", [
        row("10/03/2026 10:00:00", "OR-CSVSAME", "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", "100", "101", "0", "1", "100", "0")]);
      // A recorded per-trade frequency, and an MCP order near another entry (listed).
      const nearMatch: Journal = { id: 81, document_number: "LY:OR-NEAR", effective_date: "2026-03-10", title: "Lightyear Buy: 2.000000 SAP",
        registered: true, is_deleted: false, postings: [{ accounts_id: 1120, type: "C", amount: 99.99 }, { accounts_id: 1550, type: "D", amount: 99.99 }] };
      trades("MCP order near a journal, frequency recorded", await dryRun("book_lightyear_trades", mcpDefaults, { journals: [nearMatch] }, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-10T10:00:00Z", "BUY", 100, 1), mcpOrder("2026-03-17T10:00:00Z", "BUY", 30, 1)]),
      }, env => {
        saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "per_trade", effective_from: "2026-03-01" });
        return env;
      }));
      trades("register: a purchase booked by hand", decodeAnswer((await answered.run({
        file_path: ownFile, own_entries: await answers(answered, { file_path: ownFile }, [{ journal_id: 82, books: ["OR-20260310T100000-BUY-EUR-SAP-1"] }]), reporting_method: "efs_fair_value", dry_run: true })).result));
      // A later reading of a month with a journal shows a sale at the broker’s cost.
      freshRules();
      const monthFile = statementFile(folder, "2026-02-01_2026-02-28", [
        row("10/02/2026 10:00:00", "OR-CSVMONTH", "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", "100", "101", "0", "1", "100", "0")]);
      const booked = setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: monthFile }, {});
      const monthly = await booked.book({ monthly_mixed: { month: "2026-02", ...signoff }, reporting_method: "efs_fair_value" });
      if (booked.created.length !== 1) throw new Error("the monthly journal was not created " + JSON.stringify(monthly.dry.payload));
      const saleFile = statementFile(folder, "2026-02-01_2026-02-27", [
        row("11/02/2026 10:00:00", "OR-CSVSALE", "MSFT", "US5949181045", "Sell", "1", "EUR", "120", "120", "0", "1", "119", "0")]);
      const gainsFile = join(folder, "CapitalGainsStatement-TESTACCT1-2026,FIFO.csv");
      writeFileSync(gainsFile, "Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n"
        + ["11/02/2026 10:00:00", "MSFT", "MSFT", "US5949181045", "United States", "equity", "1", "1", "90", "120", "29.99"].map(value => `"${value}"`).join(",") + "\n");
      trades("CSV sale with its capital gains in a month with a monthly journal", decodeAnswer((await booked.run({ file_path: saleFile, capital_gains_file: gainsFile, dry_run: true })).result));
      trades("MCP mixed month", await dryRun("book_lightyear_trades", mcpDefaults, { pool: [poolOpening(0, 0, "1", "2026-01-31")] }, {
        mcp_activity: mcpActivity([mcpOrder("2026-02-10T10:00:00Z", "BUY", 100, 1)], { month: "2026-02" }), reporting_method: "efs_micro_abridged_cost",
        monthly_mixed: { ...signoff, month: "2026-02" }, cost_basis: { ...signoff, method: "fifo", as_of: "2026-01-31", lots: [] } }));
    } finally {
      vi.useRealTimers();
    }

    // Distributions: retained USD income into the pool (broker dimension), EUR income, and the reruns
    // after booking: earlier drafts listed as pending, or held when their detail changed.
    const incomeRows = [...distributionRows,
      row("03/10/2026 10:00:00", "DD-TESTEUR01", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "5", "0")];
    const incomeFile = statementFile(folder, "2026-09-01_2026-10-30", incomeRows);
    const incomeArgs = { broker_dimension_id: 77 };
    freshRules();
    const income = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: incomeFile },
      { pool: [poolOpening(0, 0, "1.1225", "2026-09-30", { ...POOL_KEY, broker_dimension_id: 77 })] }));
    distributions("retained USD and EUR income", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    await income.book(incomeArgs);
    if (income.created.length !== 3) throw new Error("Expected three unconfirmed income journals");
    const listed = income.api.journals.get.getMockImplementation()!;
    income.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await listed(id);
      return id === 9002 ? { ...journal, postings: journal.postings!.map(p => ({ ...p, cl_currencies_id: "EUR", base_amount: p.amount })) } : journal;
    });
    distributions("rerun: earlier drafts pending", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    // Keep every booked row visible. The additional inconsistent dividend gives a review without a plan.
    const extraReview = statementFile(folder, "2026-09-01_2026-10-30", [...incomeRows,
      row("04/10/2026 10:00:00", "DD-TESTCHECK", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "4", "0.5")]);
    distributions("earlier drafts pending beside a new review", decodeAnswer((await income.run({ ...incomeArgs, file_path: extraReview, dry_run: true })).result));
    const unvaluedArgs = { broker_dimension_id: 77, file_path: statementFile(folder, "2026-09-01_2026-10-30", distributionRows) };
    distributions("rerun unvalued: earlier drafts pending", await runWithoutRates(income, unvaluedArgs));
    income.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await listed(id);
      if (id === 9001) return { ...journal, postings: [] };
      return { ...journal, postings: journal.postings!.map(p => ({ ...p, amount: p.amount + 1, cl_currencies_id: "EUR", base_amount: p.amount + 1 })) };
    });
    distributions("rerun: earlier drafts held", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    // The same held drafts when the USD rows are not valued (no ECB rate, the EUR row left out): nothing bookable, so the
    // zero-bookable answer lists them, blocked with their history guidance and recorded journal (likewise pending above and
    // registered since listing below).
    distributions("rerun unvalued: earlier drafts held", await runWithoutRates(income, unvaluedArgs));
    income.api.journals.get.mockImplementation(async (id: number) => ({ ...await listed(id), registered: true }));
    distributions("rerun: drafts registered since listing", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    distributions("rerun unvalued: drafts registered since listing", await runWithoutRates(income, unvaluedArgs));
    // Journals that claim the statement references but do not agree: every row to review, with warnings.
    const conflictFile = statementFile(folder, "2026-09-01_2026-10-30", incomeRows);
    distributions("conflicting earlier journals", await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: conflictFile },
      { pool: [poolOpening(0, 0, "1.1225", "2026-09-30")], journals: [
        { ...poolJournal(501, "IN-TESTFUND01", 686, 8330), registered: false },
        { id: 601, document_number: "LY:DD-TESTEUR01", effective_date: "2026-10-03", registered: false, is_deleted: false, postings: [] },
        { id: 602, document_number: "LY:DD-TESTEUR01", effective_date: "2026-10-03", registered: false, is_deleted: false, postings: [] },
      ] }));
    // A GBP dividend converted 1:1 on the statement (statement rate) beside a USD one valued by the ECB.
    const convertedFile = statementFile(folder, "2026-10-01_2026-10-31", [
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("02/10/2026 09:00:00", "DD-TESTCONV01", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      distributionRows[1]!,
    ]);
    distributions("statement-converted and ECB-valued dividends", await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: convertedFile },
      { pool: [poolOpening(0, 0, "1.1225", "2026-09-30")] }));
    // No bookable row (USD income without an ECB rate), each reference already claimed by an earlier
    // draft listed without postings: the zero-bookable answer (no plan) listing them, one registered since listing (its
    // detail read), the other still without postings.
    const unconvertedFile = statementFile(folder, "2026-10-01_2026-10-31", distributionRows);
    const draft = (id: number, ref: string, date: string, postings: Journal["postings"]): Journal =>
      ({ id, document_number: `LY:${ref}`, effective_date: date, registered: false, is_deleted: false, postings });
    freshRules();
    const claimed = setupPoolTool<unknown>("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: unconvertedFile }, { journals: [
      draft(701, "DD-TESTNVDA01", "2026-10-02", []),
      draft(702, "IN-TESTFUND01", "2026-10-01", []),
    ] });
    const claimedDetail = claimed.api.journals.get.getMockImplementation()!;
    claimed.api.journals.get.mockImplementation(async (id: number) => ({ ...await claimedDetail(id), ...id === 701 ? { registered: true } : {} }));
    distributions("no bookable row, earlier drafts listed", await runWithoutRates(claimed, {}));
    // Review rows of both valuations: a statement-converted GBP dividend and an ECB-valued USD one, each claimed by earlier
    // drafts of its reference dated on another day (reference_journal_date_mismatch), so nothing is bookable. The drafts
    // are listed blocked (their date is not the statement's): one with its title and postings, one registered since
    // listing, one without postings.
    const reviewFile = statementFile(folder, "2026-10-01_2026-10-31", [
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("02/10/2026 09:00:00", "DD-TESTCONV01", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      distributionRows[1]!,
    ]);
    const lateDrafts: Journal[] = [
      { ...draft(711, "DD-TESTCONV01", "2026-10-05", [{ accounts_id: 1120, accounts_dimensions_id: 77, type: "D", amount: 76.5, cl_currencies_id: "EUR", base_amount: 76.5 },
        { accounts_id: 8330, type: "C", amount: 76.5, cl_currencies_id: "EUR", base_amount: 76.5 }]), title: "Lightyear dividend GBCO" },
      draft(712, "DD-TESTNVDA01", "2026-10-06", []),
      draft(713, "DD-TESTNVDA01", "2026-10-07", []),
    ];
    freshRules();
    const late = setupPoolTool<unknown>("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: reviewFile }, { journals: lateDrafts });
    const lateDetail = late.api.journals.get.getMockImplementation()!;
    late.api.journals.get.mockImplementation(async (id: number) => ({ ...await lateDetail(id), ...id === 712 ? { registered: true } : {} }));
    distributions("review rows of both valuations, late drafts blocked", decodeAnswer((await late.run({ dry_run: true })).result));
    distributions("both valuations held by an unreadable draft", await dryRun("book_lightyear_distributions",
      { ...DISTRIBUTION_ACCOUNTS, file_path: reviewFile }, { journals: [lateDrafts[1]!] }));
    // The same review rows beside a bookable EUR dividend: the plan-issuing answer with a statement-converted review row.
    const reviewWithBookable = statementFile(folder, "2026-10-01_2026-10-31", [
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("02/10/2026 09:00:00", "DD-TESTCONV01", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      row("03/10/2026 10:00:00", "DD-TESTEUR02", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "5", "0"),
    ]);
    distributions("statement-converted review row beside a bookable dividend", await dryRun("book_lightyear_distributions",
      { ...DISTRIBUTION_ACCOUNTS, file_path: reviewWithBookable }, { journals: [lateDrafts[0]!] }));
    // Nothing bookable with review rows: an unvalued USD dividend claimed by a journal of another day (its candidate) and
    // an EUR dividend whose net and tax do not add up to its gross.
    const unbookableFile = statementFile(folder, "2026-10-01_2026-10-31", [
      distributionRows[1]!,
      row("04/10/2026 10:00:00", "DD-TESTZERO1", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "4", "0.5"),
    ]);
    distributions("no bookable row, review rows with a candidate journal", await dryRun("book_lightyear_distributions",
      { ...DISTRIBUTION_ACCOUNTS, file_path: unbookableFile }, { fetch: vi.fn().mockRejectedValue(new Error("network down")), journals: [{ id: 731, document_number: "LY:DD-TESTNVDA01", effective_date: "2026-10-03",
        registered: true, is_deleted: false, postings: [{ accounts_id: 1120, type: "D", amount: 1.16 }, { accounts_id: 8330, type: "C", amount: 1.16 }] }] }));
    const eurIncomeFile = statementFile(folder, "2024-02-01_2024-02-29", [
      row("15/02/2024 10:00:00", "DD-ONE", "AMD", "US0079031078", "Dividend", "0", "EUR", "0", "10", "", "0", "10", "0"),
    ]);
    distributions("EUR dividend", await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: eurIncomeFile }, {}));
    return out;
  });
}
