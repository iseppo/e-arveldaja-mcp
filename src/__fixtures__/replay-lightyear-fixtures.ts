import { canonicalPoolPostings } from "../lightyear/journal-evidence.js";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { lightyearStatementCsv } from "./lightyear-rows.js";
import { POOL_KEY, poolDistribution, poolJournal, poolOpening, rateFetch, setupPoolTool, sourceDigestOf } from "./lightyear-pool-harness.js";
import { decodeAnswer, type RouteFixture } from "./replay-route-fixtures.js";
import { resetAccountingRulesCache, saveLightyearBookingFrequency } from "../accounting-rules.js";
import type { Journal } from "../types/api.js";
import { tradeHistory } from "../lightyear/trade-history.js";

// SYNTHETIC Lightyear base fixtures for the replay routes: real dry-run answers
// of book_lightyear_trades / book_lightyear_distributions (in-memory journals,
// pool store and offline ECB rates from the existing Lightyear harness). The
// statements are written to a temporary folder; every reference, ticker
// amount and id is made up.

const TRADE_ACCOUNTS = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 };
const DISTRIBUTION_ACCOUNTS = { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610 };

function statementFile(folder: string, period: string, rows: readonly string[][]): string {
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
  return { account_id: "acct-example", booked_through: "2026-03-20", reconciled: true, ...window,
    pages: [{ page: 0, response: { hasMore: false, items: sorted, instruments: { eur: EUR_ASSET, usd: USD_ASSET } } }] };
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
  const env = prepare(setupPoolTool<unknown>(tool, defaults, options));
  return decodeAnswer((await env.run({ ...args, dry_run: true })).result);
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
      row("12/02/2026 15:00:00", "CN-USD1", "", "", "Conversion", "0", "EUR", "0", "-50.50", "1.188119", "0", "-50.50", "0"),
      row("12/02/2026 15:00:00", "CN-USD1", "", "", "Conversion", "0", "USD", "0", "60", "0.841667", "0", "60", "0"),
      row("12/02/2026 15:00:01", "OR-USD", "NVDA", "US67066G1040", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
      row("13/02/2026 15:00:00", "CN-GBP1", "", "", "Conversion", "0", "EUR", "0", "-58.20", "0.859107", "0", "-58.20", "0"),
      row("13/02/2026 15:00:00", "CN-GBP1", "", "", "Conversion", "0", "GBP", "0", "50", "1.164", "0", "50", "0"),
      row("13/02/2026 15:00:01", "OR-GBP", "SHEL", "GB00BP6MXD84", "Buy", "1", "GBP", "49.50", "50", "", "0.50", "49.50", "0"),
      row("18/02/2026 12:15:16", "OR-USDPOOL", "AMD", "US0079031078", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"),
      row("20/02/2026 12:00:00", "OR-SALE", "SAP", "DE0007164600", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0"),
    ]);
    const signoff = { reconciliation_id: "LY-202601", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    trades("mixed month, micro cost model", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", reporting_method: "efs_micro_abridged_cost", file_path: mixedFile, broker_dimension_id: 77 },
      { pool: [poolOpening(12000, 10000, "1.2", "2026-01-31", { ...POOL_KEY, broker_dimension_id: 77 })], fetch: rateFetch("1.2") },
      { monthly_mixed: { month: "2026-02", ...signoff }, cost_basis: { method: "fifo", ...signoff, as_of: "2026-01-31", adjustment_id: "LY-ADJ-1",
        lots: [{ isin: "DE0007164600", reference: "OR-OPEN", acquired_on: "2026-01-12", quantity: "1", carrying_cents: 3000 }] } },
      withBrokerDimension));

    // A USD→EUR conversion with no fee and no FX: no journal, the pool relief recorded on its evidence (would_record,
    // src/lightyear/trade-projection.ts conversionPlannedRows); cf. src/tools/lightyear-pool-conversions.test.ts example 5.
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
      { monthly_eur_buys: { month: "2024-07", reporting_method: "efs_micro_abridged_cost", complete_statement_confirmed: true, listed_equities_confirmed: true,
        transition: { through: "2024-06-30", reconciliation_id: "LY-202406", balances_and_fees_reconciled: true } } }, withBrokerDimension));

    // The mixed monthly register over two months, other flows kept apart.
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
    trades("monthly register", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: registerFile, broker_dimension_id: 77 }, { pool: [], fetch: rateFetch("1.2") },
      { monthly_register: true, reporting_method: "efs_fair_value", skip_tickers: "BRICEKSP,TSLA" }, withBrokerDimension));

    // A whole history from the first deposit, but Lightyear shows more USD than it leads to.
    const wholeFile = statementFile(folder, "2026-10-01_2026-10-31", [
      row("01/10/2026 09:00:00", "DT-FIRST", "", "", "Deposit", "", "EUR", "", "100", "", "", "100", ""),
      row("30/10/2026 10:00:00", "CN-TESTIN1", "", "", "Conversion", "0", "EUR", "0", "-50.50", "1.188119", "0", "-50.50", "0"),
      row("30/10/2026 10:00:00", "CN-TESTIN1", "", "", "Conversion", "0", "USD", "0", "60", "0.841667", "0", "60", "0"),
    ]);
    trades("the balance that Lightyear shows differs from the reading", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: wholeFile }, { pool: [] }, { usd_balance: { usd: 75, as_of: "2026-10-31" } }));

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
    const workedPool = [
      poolOpening(0, 0, "1.1225", "2026-09-30"),
      poolDistribution("IN-TESTFUND01", "2026-10-01T10:00:00Z", 775, 686, 501, 8320, sourceDigestOf(distributionRows, "IN-TESTFUND01")),
      poolDistribution("DD-TESTNVDA01", "2026-10-02T10:00:00Z", 130, 116, 502, 8320, sourceDigestOf(distributionRows, "DD-TESTNVDA01")),
    ];
    const workedJournals: Journal[] = [poolJournal(501, "IN-TESTFUND01", 686), poolJournal(502, "DD-TESTNVDA01", 116)];
    trades("pool-funded USD buy", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: fundedFile }, { pool: workedPool, journals: workedJournals }));
    trades("USD rows waiting for the pool opening", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: fundedFile, broker_dimension_id: 77 }, { pool: [], journals: workedJournals }, {}, withBrokerDimension));
    // The purchase was booked by hand, so the pool holds USD that the statement no longer shows, and a later conversion waits.
    const handBooked: Journal = { id: 503, document_number: "LY:OR-TESTBUY001", effective_date: "2026-10-19", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1550, type: "D", amount: 356.35 }, { accounts_id: 1120, type: "C", amount: 356.35 }] };
    trades("a new pool opening after a hand-booked purchase", await dryRun("book_lightyear_trades",
      { ...TRADE_ACCOUNTS, file_path: statementFile(folder, "2026-09-01_2026-10-30", [...fundedRows,
        row("20/10/2026 10:00:00", "CN-TESTLATER1", "", "", "Conversion", "0", "EUR", "0", "-89.19", "1.121201", "0", "-89.19", "0"),
        row("20/10/2026 10:00:00", "CN-TESTLATER1", "", "", "Conversion", "0", "USD", "0", "100.00", "0.8919", "0", "100.00", "0")]) },
      { pool: workedPool, journals: [...workedJournals, handBooked] }, { own_entries: [{ journal_id: 503, books: ["OR-TESTBUY001"] }] }));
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
      row("20/10/2026 10:00:00", "DD-TESTHAND2", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "6", "", "0", "6", "0"),
    ];
    for (const [name, rows] of [["an entry by hand near a dividend", nearIncome], ["an entry by hand near every dividend", nearIncome.slice(0, -1)]] as const) {
      distributions(name, await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: statementFile(folder, "2026-10-01_2026-10-31", [...rows]) },
        { journals: [{ ...byHand(505, "2026-10-12", "Dividend", 5, 8330), document_number: "reward" }] }));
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
      ["held: pool intent before its trade history row", journal => ({ ...journal, postings: [] })],
    ];
    for (const [variant, detail] of heldVariants) {
      freshRules();
      const funded = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, file_path: fundedFile, broker_dimension_id: 77 },
        { pool: workedPool.map(record => ({ ...record, pool_key: dimensionKey,
          postings: (record.postings ?? []).map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: 77 } : p) })), journals: workedJournals.map(onDimension) }));
      await funded.book();
      if (variant.startsWith("held: pool intent")) {
        // A run stopped after logging the buy's pool intent and before writing its trade history row.
        const event = funded.store.records.find(record => record.record === "event" && record.ref === "OR-TESTBUY001")!;
        funded.store.upsert([{ ...event, state: "intent" } as typeof event]);
        tradeHistory.remove(["OR-TESTBUY001"]);
      }
      const listedDetail = funded.api.journals.get.getMockImplementation()!;
      funded.api.journals.get.mockImplementation(async (id: number) => {
        const journal = await listedDetail(id);
        return id > 9000 ? detail({ ...journal, postings: journal.postings!.map(p => ({ ...p, cl_currencies_id: "EUR", base_amount: p.amount })) }) : journal;
      });
      trades(`rerun after booking: ${variant}`, decodeAnswer((await funded.run({ dry_run: true })).result));
    }

    // The monthly journal of EUR buys booked, then previewed again: the inspection answer (no plan).
    freshRules();
    const inspectedFile = statementFile(folder, "2024-02-01_2024-02-29", [
      row("10/02/2024 11:15:16", "OR-ONE", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"),
      row("29/02/2024 23:59:59", "OR-TWO", "NVDA", "US67066G1040", "Buy", "2", "EUR", "20", "40.10", "", "0.10", "40", "0"),
    ]);
    const inspectedArgs = { monthly_eur_buys: { month: "2024-02", reporting_method: "efs_micro_abridged_cost", complete_statement_confirmed: true, listed_equities_confirmed: true } };
    const inspected = setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: inspectedFile }, {});
    await inspected.book(inspectedArgs);
    trades("monthly journal inspection", decodeAnswer((await inspected.run({ ...inspectedArgs, dry_run: true })).result));
    // The other inspection shape: fair value (fees expensed), after a transition from per-trade journals, on a broker
    // dimension, with the monthly frequency recorded for the account.
    freshRules();
    saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "monthly", effective_from: "2024-01-01" });
    const fairValueArgs = { monthly_eur_buys: { month: "2024-02", reporting_method: "efs_fair_value", complete_statement_confirmed: true, listed_equities_confirmed: true,
      transition: { through: "2024-01-31", reconciliation_id: "LY-202401", balances_and_fees_reconciled: true } }, broker_dimension_id: 77 };
    const fairValue = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: inspectedFile }, {}));
    await fairValue.book(fairValueArgs);
    trades("monthly journal inspection, fair value after a transition", decodeAnswer((await fairValue.run({ ...fairValueArgs, dry_run: true })).result));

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
        { ...TRADE_ACCOUNTS, file_path: newYearFile, reporting_method: "efs_fair_value" }, { journals: other ? [otherSale] : [] },
        { cost_basis: { ...signoff, method: "weighted_average", as_of: "2025-12-31",
          method_change: { from: "fifo", reason: "Average cost presents frequent trades more fairly", comparatives_considered: true },
          lots: [{ isin: "DE0007164600", reference: "OR-OPEN", acquired_on: "2025-09-12", quantity: "2", carrying_cents: 6000 }] } },
        env => {
          if (other) tradeHistory.upsert([{ reference: "OR-OTHER", lightyear_account: "OTHERACC", date: "2025-10-10", journal_id: 71, kind: "Sell",
            ticker: "SAP", isin: "DE0007164600", postings: canonicalPoolPostings(otherSale.postings!) }]);
          return env;
        }));
    }

    // Lightyear MCP activity: an EUR buy, a USD buy without its conversion (held), a sale with reconciled cost basis.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-20T12:00:00Z"));
    try {
      const mcpDefaults = { ...TRADE_ACCOUNTS, file_path: undefined, lightyear_account: "TESTACCT1" };
      trades("MCP activity with a held USD buy", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-10T10:00:00Z", "BUY", 100, 1), mcpOrder("2026-03-16T15:00:01Z", "BUY", 100, 1, "USD", "usd")]),
      }));
      // The opening computed from the whole history, before the owner confirms it (again after another figure was confirmed).
      for (const dimensions of [{}, { investment_dimension_id: 31, broker_dimension_id: 32 }]) trades("MCP opening question", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
        ...dimensions,
        mcp_activity: { ...mcpActivity([mcpOrder("2026-02-10T10:00:00Z", "BUY", 100, 1), mcpDeposit("2026-02-09T10:00:00Z", 500)]), read_from: "2020-01-01" },
        reporting_method: "efs_micro_abridged_cost",
        cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", complete_statement_confirmed: true, opening_from_history: {
          splits: [{ isin: EUR_ASSET.isin, first_day: "2026-02-20", new_shares: 2, old_shares: 1 }], no_split_isins: [USD_ASSET.isin], confirmed_opening: "0".repeat(64) } } }));
      trades("MCP sale against reconciled lots", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-11T10:00:00Z", "SELL", 120, 1)]),
        reporting_method: "efs_fair_value",
        cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", balances_and_fees_reconciled: true,
          complete_statement_confirmed: true, lots: [{ isin: EUR_ASSET.isin, reference: "OR-OPEN", acquired_on: "2026-02-02", quantity: "1", carrying_cents: 9000 }] },
      }));
      freshRules();
      const crossSource = setupPoolTool<unknown>("book_lightyear_trades", mcpDefaults, {});
      await crossSource.book({ mcp_activity: mcpActivity([mcpOrder("2026-03-10T10:00:00Z", "BUY", 100, 1)]) });
      const csvTwin = statementFile(folder, "2026-03-01_2026-03-19", [
        row("10/03/2026 10:00:00", "OR-CSVSAME", "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", "100", "101", "0", "1", "100", "0")]);
      // A recorded per-trade frequency, and an MCP order on a day that the CSV booked (listed).
      const nearMatch: Journal = { id: 81, document_number: "LY:OR-NEAR", effective_date: "2026-03-10", title: "Lightyear Buy: 2.000000 SAP",
        registered: true, is_deleted: false, postings: [{ accounts_id: 1120, type: "C", amount: 99.99 }, { accounts_id: 1550, type: "D", amount: 99.99 }] };
      trades("MCP order near a journal, frequency recorded", await dryRun("book_lightyear_trades", mcpDefaults, { journals: [nearMatch] }, {
        mcp_activity: mcpActivity([mcpOrder("2026-03-10T10:00:00Z", "BUY", 100, 1), mcpOrder("2026-03-17T10:00:00Z", "BUY", 30, 1)]),
      }, env => {
        saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "per_trade", effective_from: "2026-03-01" });
        return env;
      }));
      trades("register: a CSV trade booked from MCP activity", decodeAnswer((await crossSource.run({
        file_path: csvTwin, monthly_register: true, reporting_method: "efs_fair_value", dry_run: true })).result));
      // A CSV sale valued from Lightyear's capital-gains file in a month that has a monthly journal: held with its valuation
      // (src/lightyear/cross-source.ts holdTradeCommands).
      freshRules();
      const monthFile = statementFile(folder, "2026-02-01_2026-02-28", [
        row("10/02/2026 10:00:00", "OR-CSVMONTH", "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", "100", "101", "0", "1", "100", "0")]);
      const booked = setupPoolTool<unknown>("book_lightyear_trades", { ...TRADE_ACCOUNTS, lightyear_account: "TESTACCT1", file_path: monthFile }, {});
      await booked.book({ monthly_eur_buys: { month: "2026-02", reporting_method: "efs_fair_value", complete_statement_confirmed: true, listed_equities_confirmed: true } });
      if (booked.created.length !== 1) throw new Error("the monthly journal was not created");
      const saleFile = statementFile(folder, "2026-02-01_2026-02-27", [
        row("11/02/2026 10:00:00", "OR-CSVSALE", "MSFT", "US5949181045", "Sell", "1", "EUR", "120", "120", "0", "1", "119", "0")]);
      const gainsFile = join(folder, "CapitalGainsStatement-TESTACCT1-2026,FIFO.csv");
      writeFileSync(gainsFile, "Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n"
        + ["11/02/2026 10:00:00", "MSFT", "MSFT", "US5949181045", "United States", "equity", "1", "1", "90", "120", "29.99"].map(value => `"${value}"`).join(",") + "\n");
      trades("CSV sale with its capital gains in a month with a monthly journal", decodeAnswer((await booked.run({ file_path: saleFile, capital_gains_file: gainsFile, dry_run: true })).result));
      trades("MCP mixed month", await dryRun("book_lightyear_trades", mcpDefaults, {}, {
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
    const incomeArgs = { fx_source: "ecb", broker_dimension_id: 77 };
    freshRules();
    const income = withBrokerDimension(setupPoolTool<unknown>("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: incomeFile },
      { pool: [poolOpening(0, 0, "1.1225", "2026-09-30", { ...POOL_KEY, broker_dimension_id: 77 })] }));
    distributions("retained USD and EUR income", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    await income.book(incomeArgs);
    const listed = income.api.journals.get.getMockImplementation()!;
    income.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await listed(id);
      return id === 9002 ? { ...journal, postings: journal.postings!.map(p => ({ ...p, cl_currencies_id: "EUR", base_amount: p.amount })) } : journal;
    });
    distributions("rerun: earlier drafts pending", decodeAnswer((await income.run({ ...incomeArgs, dry_run: true })).result));
    const unvaluedArgs = { broker_dimension_id: 77, file_path: statementFile(folder, "2026-09-01_2026-10-30", distributionRows) };
    distributions("rerun unvalued: earlier drafts pending", await runWithoutRates(income, unvaluedArgs));
    income.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await listed(id);
      if (id === 9001) return { ...journal, postings: [] };
      return { ...journal, postings: journal.postings!.map(p => ({ ...p, amount: p.amount + 1, cl_currencies_id: "EUR", base_amount: p.amount + 1 })) };
    });
    const logged = income.store.records.find(record => record.record === "event" && record.ref === "DD-TESTNVDA01")!;
    income.store.upsert([{ ...logged, state: "intent" } as typeof logged]);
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
      ] }, { fx_source: "ecb" }));
    // A GBP dividend converted 1:1 on the statement (statement rate) beside a USD one valued by the ECB.
    const convertedFile = statementFile(folder, "2026-10-01_2026-10-31", [
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("02/10/2026 09:00:00", "DD-TESTCONV01", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      distributionRows[1]!,
    ]);
    distributions("statement-converted and ECB-valued dividends", await dryRun("book_lightyear_distributions", { ...DISTRIBUTION_ACCOUNTS, file_path: convertedFile },
      { pool: [poolOpening(0, 0, "1.1225", "2026-09-30")] }, { fx_source: "ecb" }));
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
    distributions("review rows of both valuations, late drafts blocked", decodeAnswer((await late.run({ fx_source: "ecb", dry_run: true })).result));
    // The same review rows beside a bookable EUR dividend: the plan-issuing answer with a statement-converted review row.
    const reviewWithBookable = statementFile(folder, "2026-10-01_2026-10-31", [
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "GBP", "0", "-85.00", "0.9", "0", "-85.00", "0"),
      row("02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"),
      row("02/10/2026 09:00:00", "DD-TESTCONV01", "GBCO", "GB0000000009", "Dividend", "0", "GBP", "0", "100.00", "0", "0", "85.00", "15.00"),
      row("03/10/2026 10:00:00", "DD-TESTEUR02", "SAP", "DE0007164600", "Dividend", "0", "EUR", "0", "5", "", "0", "5", "0"),
    ]);
    distributions("statement-converted review row beside a bookable dividend", await dryRun("book_lightyear_distributions",
      { ...DISTRIBUTION_ACCOUNTS, file_path: reviewWithBookable }, { journals: [lateDrafts[0]!] }, { fx_source: "ecb" }));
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
