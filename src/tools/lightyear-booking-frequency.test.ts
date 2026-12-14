import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import {
  effectiveLightyearBookingFrequency, getLightyearBookingFrequencyHistory, isTransferableRuleFile, resetAccountingRulesCache,
  saveLightyearBookingFrequency,
} from "../accounting-rules.js";
import { activityFailure, parseActivity } from "../lightyear/mcp-activity.js";
import type { Journal } from "../types/api.js";
import type { LightyearDistributionsPayload, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Lightyear dates are UTC. "Today" is 2026-03-20, so a window may end on 2026-03-19.
const TODAY = "2026-03-20";
const ACCOUNT = "TESTACCT1";
const amount = (value: number, currency = "EUR") => ({ amount: value, currency });
const EUR_ASSET = { type: "COMMON_STOCK", currency: "EUR", symbol: "SAP", isin: "DE0007164600" };
const USD_ASSET = { type: "COMMON_STOCK", currency: "USD", symbol: "AMD", isin: "US0079031078" };

function order(time: string, side: "BUY" | "SELL", value: number, fee: number, currency = "EUR", instrumentId = "eur") {
  const cash = side === "BUY" ? -(value + fee) : value - fee;
  return {
    type: "ORDER", state: "COMPLETE", time, bookedTime: time, instrumentId, amount: amount(cash, currency),
    details: { side, filledQuantity: 1, fillTime: time, averagePrice: amount(value, currency), valueExcludingFees: amount(value, currency),
      totalCostOrProceeds: amount(Math.abs(cash), currency), fees: fee ? { EXECUTION_FEE: amount(fee, currency) } : {}, conversions: [] },
  };
}
function conversion(time: string, eur: number, usd: number) {
  return { type: "CONVERSION", state: "COMPLETE", time, bookedTime: time, amount: amount(usd, "USD"),
    details: { fromAmount: amount(eur), toAmount: amount(usd, "USD"), rate: usd / eur, fee: amount(0) } };
}
function dividend(time: string, gross: number, tax: number, currency = "EUR") {
  return { type: "DIVIDEND", state: "COMPLETE", time, bookedTime: time, instrumentId: currency === "EUR" ? "eur" : "usd",
    amount: amount(gross - tax, currency),
    details: { grossAmount: amount(gross, currency), netAmount: amount(gross - tax, currency), taxAmount: amount(tax, currency),
      originalCurrency: currency, payoutCurrency: currency } };
}
/** Items newest first by bookedTime, as listActivity returns them. */
function activity(items: Array<{ bookedTime: string }>, window: Record<string, string> = { from: "2026-03-01", through: "2026-03-19" }) {
  const sorted = [...items].sort((a, b) => b.bookedTime.localeCompare(a.bookedTime));
  return { account_id: "acct-example", booked_through: TODAY, reconciled: true, ...window,
    pages: [{ page: 0, response: { hasMore: false, items: sorted, instruments: { eur: EUR_ASSET, usd: USD_ASSET } } }] };
}

const tradeArgs = {
  file_path: undefined, investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335,
  fx_account: 8500, lightyear_account: ACCOUNT,
};
const distributionArgs = { file_path: undefined, broker_account: 1120, income_account: 8330, tax_account: 8610, lightyear_account: ACCOUNT };
const trades = (journals: Journal[] = []) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", tradeArgs, { journals });
const distributions = (journals: Journal[] = []) => setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions", distributionArgs, { journals });
type Payload = Record<string, unknown> & { category?: string; error?: string; error_code?: string };

const brokerJournal = (id: number, documentNumber: string, date: string, title: string, brokerCents: number): Journal => ({
  id, document_number: documentNumber, effective_date: date, title, registered: true, is_deleted: false,
  postings: [
    { accounts_id: 1120, type: brokerCents < 0 ? "C" : "D", amount: Math.abs(brokerCents) / 100 },
    { accounts_id: 1550, type: brokerCents < 0 ? "D" : "C", amount: Math.abs(brokerCents) / 100 },
  ],
});

let statementRows: string[][] = [];
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-frequency-")), "accounting-rules");
  resetAccountingRulesCache();
  statementRows = [];
  vi.mocked(resolveFileInput).mockImplementation(async (input: string) => ({ path: input }));
  vi.mocked(readFileCapped).mockImplementation(async () => Buffer.from(lightyearStatementCsv(statementRows), "utf8"));
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

describe("Lightyear booking-frequency setting", () => {
  it("keeps a per-account history in the rules bundle and resolves the month in force", () => {
    expect(getLightyearBookingFrequencyHistory(ACCOUNT)).toEqual([]);
    const first = saveLightyearBookingFrequency({ lightyear_account: "testacct1", frequency: "per_trade", effective_from: "2026-01-01" });
    expect(first.action).toBe("inserted");
    expect(saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "per_trade", effective_from: "2026-01-01" }).action).toBe("unchanged");
    expect(saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-07-01" }).action).toBe("inserted");
    saveLightyearBookingFrequency({ lightyear_account: "OTHERACCT", frequency: "monthly", effective_from: "2026-02-01" });
    const history = getLightyearBookingFrequencyHistory(ACCOUNT);
    expect(history.map(entry => [entry.frequency, entry.effective_from])).toEqual([["per_trade", "2026-01-01"], ["monthly", "2026-07-01"]]);
    expect(effectiveLightyearBookingFrequency(history, "2025-12")).toBeUndefined();
    expect(effectiveLightyearBookingFrequency(history, "2026-06")?.frequency).toBe("per_trade");
    expect(effectiveLightyearBookingFrequency(history, "2026-07")?.frequency).toBe("monthly");
    // A correction of the newest entry replaces it; an earlier start is refused.
    const corrected = saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "per_trade", effective_from: "2026-07-01" });
    expect(corrected).toMatchObject({ action: "updated", previous: { frequency: "monthly" } });
    expect(() => saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" })).toThrow(/on or after/);
    expect(() => saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-08-15" })).toThrow(/first day/);
    const file = readFileSync(first.path, "utf8");
    expect(file).toContain("| TESTACCT1 | per_trade | 2026-01-01 |");
    expect(isTransferableRuleFile("lightyear/booking-frequency.md")).toBe(true);
  });

  it("saves through the tool and refuses a month that already has the other frequency", async () => {
    const perTrade = brokerJournal(50, "LY:OR-ABC", "2026-03-05", "Lightyear Buy: 1.000000 SAP", -1000);
    const tool = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: ACCOUNT }, { journals: [perTrade] });
    const refused = await tool.run({ frequency: "monthly", effective_from: "2026-03-01" });
    expect(refused.result.isError).toBe(true);
    expect(refused.payload.error_code).toBe("lightyear_booking_frequency_partial_month");
    expect(String(refused.payload.error)).toContain("50");
    const saved = await tool.run({ frequency: "monthly", effective_from: "2026-04-01" });
    expect(saved.payload).toMatchObject({ saved: true, frequency: "monthly", history: [{ frequency: "monthly", effective_from: "2026-04-01" }] });

    const monthly = brokerJournal(60, `LY:MONTH:${ACCOUNT}:2026-02`, "2026-02-28", "Lightyear monthly", -1000);
    const other = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "OTHERACCT" }, { journals: [monthly] });
    expect((await other.run({ frequency: "per_trade", effective_from: "2026-02-01" })).payload.saved).toBe(true);
    const thirdMonthly = brokerJournal(61, "LY:MONTH:THIRDACCT:2026-02", "2026-02-28", "Lightyear monthly", -1000);
    const back = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "THIRDACCT" }, { journals: [thirdMonthly] });
    saveLightyearBookingFrequency({ lightyear_account: "THIRDACCT", frequency: "monthly", effective_from: "2026-01-01" });
    expect((await back.run({ frequency: "per_trade", effective_from: "2026-02-01" })).payload.error_code).toBe("lightyear_booking_frequency_partial_month");
  });
});

describe("per-trade booking from Lightyear MCP activity", () => {
  it("replaces month_not_closed with a window ending yesterday UTC, read through today", () => {
    const buy = order("2026-03-10T10:00:00Z", "BUY", 100, 1);
    expect(parseActivity(activity([buy]))?.evidence).toMatchObject({ from: "2026-03-01", through: "2026-03-19", current_coverage: true });
    expect(activityFailure(activity([buy], { from: "2026-03-01", through: TODAY }))?.code).toBe("window_not_closed");
    expect(activityFailure({ ...activity([buy]), booked_through: "2026-03-19" })?.code).toBe("window_settlements_incomplete");
    expect(activityFailure(activity([buy], { from: "2026-03-01" }))?.code).toBe("activity_window_invalid");
    // A fill after the window is ignored and counted, never booked.
    expect(parseActivity(activity([buy, order("2026-03-20T08:00:00Z", "BUY", 50, 0)]))?.evidence).toMatchObject({ outside_window: 1, trade_count: 1 });
  });

  it("books a mid-month EUR buy once and reports an unset setting without enforcing it", async () => {
    const tool = trades();
    const mcp_activity = activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]);
    const { dry, exec } = await tool.book({ mcp_activity });
    expect(dry.payload.booking_frequency).toMatchObject({ decided: false, months: [{ month: "2026-03", frequency: null }] });
    expect(exec.payload.created).toBe(1);
    expect(tool.created[0]!.document_number).toMatch(/^LY:OR-MCP-[0-9A-F]{32}$/);
    const again = await tool.run({ mcp_activity });
    expect(again.payload.duplicates_skipped).toBe(1);
    expect(again.payload.new_entries).toBe(0);
    expect(tool.created).toHaveLength(1);
  });

  it("books a sale only with reconciled cost_basis and explains the hold otherwise", async () => {
    const sell = order("2026-03-11T10:00:00Z", "SELL", 120, 1);
    const held = await trades().run({ mcp_activity: activity([sell]) });
    expect(held.payload.results[0]).toMatchObject({ status: "skipped", type: "Sell" });
    expect(held.payload.warnings?.join(" ")).toContain("opening holdings");

    const tool = trades();
    const cost_basis = { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", balances_and_fees_reconciled: true,
      complete_statement_confirmed: true, lots: [{ isin: EUR_ASSET.isin, reference: "OR-OPEN", acquired_on: "2026-02-02", quantity: "1", carrying_cents: 9000 }] };
    const { exec } = await tool.book({ mcp_activity: activity([sell]), cost_basis, reporting_method: "efs_fair_value" });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(tool.created[0]!.postings).toEqual(expect.arrayContaining([
      expect.objectContaining({ accounts_id: 1120, type: "D", amount: 119 }),
      expect.objectContaining({ accounts_id: 1550, type: "C", amount: 90 }),
    ]));
  });

  it("books a USD trade with its 1:1 conversion and holds one without it", async () => {
    const usdBuy = order("2026-03-12T15:00:01Z", "BUY", 100, 1, "USD", "usd");
    const linked = await trades().book({ mcp_activity: activity([usdBuy, conversion("2026-03-12T15:00:00Z", 80.8, 101)]) });
    expect(linked.exec.payload.created, JSON.stringify(linked.dry.payload)).toBe(1);
    expect(linked.dry.payload.mcp_held).toBeUndefined();

    const eurBuy = order("2026-03-10T10:00:00Z", "BUY", 100, 1);
    const tool = trades();
    const unlinked = await tool.book({ mcp_activity: activity([eurBuy, usdBuy]) });
    expect(unlinked.dry.payload.mcp_held).toEqual([expect.objectContaining({ type: "Buy", ccy: "USD" })]);
    expect(String(unlinked.dry.payload.mcp_held![0]!.reason)).toContain("one exact conversion");
    expect(tool.created).toHaveLength(1);
    expect(tool.created[0]!.postings).toEqual(expect.arrayContaining([expect.objectContaining({ accounts_id: 1120, amount: 101 })]));

    const cost_basis = { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", balances_and_fees_reconciled: true,
      complete_statement_confirmed: true, lots: [] };
    const refused = await trades().run({ mcp_activity: activity([eurBuy, usdBuy]), cost_basis, reporting_method: "efs_fair_value" });
    expect((refused.payload as Payload).category).toBe("lightyear_cost_basis_review");
  });

  it("enforces the recorded frequency in both directions", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" });
    const tool = trades();
    const refused = await tool.run({ mcp_activity: activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]) });
    expect((refused.payload as Payload).category).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("monthly from 2026-03-01");
    // February is before the setting: no decision, per-trade still works there.
    const february = await tool.run({ mcp_activity: activity([order("2026-02-10T10:00:00Z", "BUY", 100, 1)], { from: "2026-02-01", through: "2026-02-28" }) });
    expect(february.payload.plan_handle).toBeDefined();

    saveLightyearBookingFrequency({ lightyear_account: "OTHERACCT", frequency: "per_trade", effective_from: "2026-02-01" });
    const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB-OPEN" };
    const monthly = await setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", { ...tradeArgs, lightyear_account: "OTHERACCT" }).run({
      mcp_activity: { ...activity([order("2026-02-10T10:00:00Z", "BUY", 100, 1)], { month: "2026-02" }) },
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-02" },
      cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] },
    });
    expect((monthly.payload as Payload).category).toBe("lightyear_booking_frequency_mismatch");
    expect(String((monthly.payload as Payload).error)).toContain("per_trade from 2026-02-01");
  });

  it("finishes a partly booked month with its old frequency", async () => {
    const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB-OPEN" };
    const earlier = brokerJournal(70, "LY:OR-EARLIER", "2026-02-03", "Lightyear Buy: 1.000000 SAP", -1000);
    const monthly = await trades([earlier]).run({
      mcp_activity: activity([order("2026-02-10T10:00:00Z", "BUY", 100, 1)], { month: "2026-02" }),
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-02" },
      cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] },
    });
    expect((monthly.payload as Payload).category).toBe("lightyear_booking_frequency_mismatch");
    expect(String((monthly.payload as Payload).error)).toContain("70");

    // A month booked as one monthly journal: a later per-trade run of that
    // month is never booked on top of it.
    const tool = trades();
    const member = order("2026-02-10T10:00:00Z", "BUY", 100, 1);
    const booked = await tool.book({ mcp_activity: activity([member], { month: "2026-02" }), reporting_method: "efs_micro_abridged_cost",
      monthly_mixed: { ...sign, month: "2026-02" }, cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] } });
    expect(booked.exec.payload.mixed_summary?.journal_id, JSON.stringify(booked.dry.payload)).toBe(9001);
    const perTrade = await tool.run({ mcp_activity: activity([member, order("2026-02-12T10:00:00Z", "BUY", 50, 0)], { from: "2026-02-01", through: "2026-02-28" }) });
    expect(perTrade.payload.plan_handle).toBeUndefined();
    expect(tool.created).toHaveLength(1);
  });
});

describe("CSV and MCP booking the same trade", () => {
  it("skips an MCP trade already booked from the CSV, and holds a near match", async () => {
    const csvJournal = brokerJournal(80, "LY:OR-CSV1", "2026-03-10", "Lightyear Buy: 1.000000 SAP", -10100);
    const tool = trades([csvJournal]);
    const mcp_activity = activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]);
    const dry = await tool.run({ mcp_activity });
    expect(dry.payload.results[0]).toMatchObject({ status: "duplicate", journal_id: 80 });
    expect(dry.payload.duplicates_skipped).toBe(1);
    const exec = await tool.run({ mcp_activity, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).not.toBe(true);
    expect(tool.created).toHaveLength(0);

    const different = trades([brokerJournal(81, "LY:OR-CSV2", "2026-03-10", "Lightyear Buy: 1.000000 SAP", -9999)]);
    const held = await different.run({ mcp_activity });
    expect(held.payload.results[0]).toMatchObject({ status: "skipped", candidate_journal_ids: [81] });
    const nextDay = trades([brokerJournal(82, "LY:OR-CSV3", "2026-03-11", "Lightyear Buy: 1.000000 SAP", -10100)]);
    expect((await nextDay.run({ mcp_activity })).payload.results[0]).toMatchObject({ status: "skipped", candidate_journal_ids: [82] });
  });

  it("skips a CSV trade already booked from MCP activity", async () => {
    const tool = trades();
    await tool.book({ mcp_activity: activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]) });
    expect(tool.created).toHaveLength(1);
    statementRows = [["10/03/2026 10:00:00", "OR-CSVSAME", "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", "100", "101", "0", "1", "100", "0"]];
    const csv = await tool.run({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-19_en.csv" });
    expect(csv.payload.results[0], JSON.stringify(csv.payload)).toMatchObject({ status: "duplicate", journal_id: 9001 });
    expect(csv.payload.created).toBe(0);
  });
});

describe("income from Lightyear MCP activity", () => {
  it("books EUR income like the CSV, holds non-EUR income and a CSV-booked twin", async () => {
    const tool = distributions();
    const mcp_activity = activity([dividend("2026-03-09T08:00:00Z", 10, 1.5)]);
    const { dry, exec } = await tool.book({ mcp_activity });
    expect(dry.payload.plan_handle).toBeDefined();
    expect(exec.payload.new_entries).toBe(1);
    expect(tool.created[0]!.document_number).toMatch(/^LY:IN-MCP-/);
    expect(tool.created[0]!.postings).toEqual(expect.arrayContaining([
      expect.objectContaining({ accounts_id: 1120, type: "D", amount: 8.5 }),
      expect.objectContaining({ accounts_id: 8610, type: "D", amount: 1.5 }),
      expect.objectContaining({ accounts_id: 8330, type: "C", amount: 10 }),
    ]));
    expect((await tool.run({ mcp_activity })).payload.duplicates_skipped).toBe(1);

    const usd = await distributions().run({ mcp_activity: activity([dividend("2026-03-09T08:00:00Z", 10, 1.5, "USD")]) });
    expect(JSON.stringify(usd.payload)).toContain("lightyear_mcp_unsupported");
    expect(usd.payload.new_entries).toBe(0);
    expect(((await distributions().run({ mcp_activity, fx_source: "ecb" })).payload as Payload).category).toBe("lightyear_activity_review");

    const csvIncome: Journal = { id: 90, document_number: "LY:IN-CSV1", effective_date: "2026-03-09", title: "Lightyear Dividend", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 8.5 }, { accounts_id: 8610, type: "D", amount: 1.5 }, { accounts_id: 8330, type: "C", amount: 10 }] };
    const twin = await distributions([csvIncome]).run({ mcp_activity });
    expect(JSON.stringify(twin.payload)).toContain("lightyear_other_source_journal");
    expect(twin.payload.new_entries).toBe(0);
  });
});

describe("parse_lightyear_statement with a window", () => {
  it("shows what is bookable under the recorded frequency", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" });
    const parser = setupPoolTool<Payload & { bookable?: Record<string, unknown> }>("parse_lightyear_statement", { file_path: undefined });
    const result = await parser.run({ mcp_activity: activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)], { from: "2026-02-20", through: "2026-03-19" }), lightyear_account: ACCOUNT });
    expect(result.payload.bookable).toMatchObject({
      decided: true,
      months: [{ month: "2026-02", frequency: null }, { month: "2026-03", frequency: "monthly" }],
      per_trade: { from: "2026-02-20", through: "2026-03-19" },
      monthly: { month: null },
    });
  });
});

describe("review fixes: windows, month edges and identities", () => {
  const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB-OPEN" };
  const late = (fill: string, booked: string, value = 100) => ({ ...order(fill, "BUY", value, 1), bookedTime: booked });

  it("M3: books a fill dated before the window that settled after the previous read, once", async () => {
    const tool = trades();
    const mcp_activity = activity([late("2026-03-10T10:00:00Z", "2026-03-12T09:00:00Z")], { from: "2026-03-11", through: "2026-03-19" });
    const { dry, exec } = await tool.book({ mcp_activity });
    expect(parseActivity(mcp_activity)?.evidence).toMatchObject({ before_window: 1, outside_window: 0 });
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    expect((tool.created[0] as { effective_date?: string }).effective_date).toBe("2026-03-10");
    // An overlapping next window sees it again: skipped by its reference.
    const again = await tool.run({ mcp_activity: activity([late("2026-03-10T10:00:00Z", "2026-03-12T09:00:00Z")], { from: "2026-03-05", through: "2026-03-19" }) });
    expect(again.payload.duplicates_skipped).toBe(1);
    expect(tool.created).toHaveLength(1);
  });

  it("M3: with cost_basis, an already booked fill dated before the window is left out, not refused", async () => {
    const tool = trades();
    const lagged = late("2026-03-10T10:00:00Z", "2026-03-11T09:00:00Z");
    const basis = { ...sign, reconciliation_id: "MAR-OPEN", method: "fifo" };
    const first = await tool.book({ mcp_activity: activity([lagged], { from: "2026-03-01", through: "2026-03-10" }), reporting_method: "efs_fair_value",
      cost_basis: { ...basis, as_of: "2026-02-28", lots: [] } });
    expect(first.exec.payload.created, JSON.stringify(first.dry.payload)).toBe(1);
    tool.ledger.get(9001)!.registered = true;
    const second = await tool.book({ mcp_activity: activity([lagged, order("2026-03-15T10:00:00Z", "BUY", 50, 0)], { from: "2026-03-11", through: "2026-03-19" }),
      reporting_method: "efs_fair_value", cost_basis: { ...basis, reconciliation_id: "MAR-11", as_of: "2026-03-10", lots: first.exec.payload.cost_basis!.closing_lots } });
    expect(second.exec.payload.created, JSON.stringify(second.dry.payload)).toBe(1);
    expect(tool.created).toHaveLength(2);
  });

  it("M3: holds such a fill when its month is recorded as monthly, and books the rest", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-02-01" });
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "per_trade", effective_from: "2026-03-01" });
    const tool = trades();
    const { dry, exec } = await tool.book({ mcp_activity: activity([
      late("2026-02-28T10:00:00Z", "2026-03-02T09:00:00Z", 50), order("2026-03-10T10:00:00Z", "BUY", 100, 1),
    ]) });
    expect(dry.payload.results.find(row => row.date === "2026-02-28"), JSON.stringify(dry.payload)).toMatchObject({ status: "skipped" });
    expect(dry.payload.new_entries).toBe(1);
    expect(exec.payload.created).toBe(1);
    expect((tool.created[0] as { effective_date?: string }).effective_date).toBe("2026-03-10");
  });

  it("M2: a per-trade MCP window never books a UTC month-end fill that settled after its month was booked as one journal", async () => {
    const tool = trades();
    const booked = await tool.book({ mcp_activity: activity([order("2026-02-10T10:00:00Z", "BUY", 100, 1)], { month: "2026-02" }),
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-02" }, cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] } });
    const monthlyId = booked.exec.payload.mixed_summary?.journal_id;
    expect(monthlyId, JSON.stringify(booked.dry.payload)).toBe(9001);
    // Positions continue from February's closing lots, which cannot cover a fill dated before the window: refused, never booked.
    const result = await tool.run({ mcp_activity: activity([late("2026-02-28T22:30:00Z", "2026-03-01T08:00:00Z")]), reporting_method: "efs_micro_abridged_cost",
      cost_basis: { ...sign, reconciliation_id: "MAR-OPEN", method: "fifo", as_of: "2026-02-28", lots: booked.exec.payload.cost_basis!.closing_lots } });
    expect((result.payload as Payload).category, JSON.stringify(result.payload)).toBe("lightyear_cost_basis_review");
    expect(String((result.payload as Payload).error)).toContain("2026-02-28 Buy SAP");
    expect(tool.created).toHaveLength(1);
  });

  it("M2: a monthly draft refuses a month-edge trade already booked per trade by the other source next day", async () => {
    const csvPerTrade = brokerJournal(101, "LY:OR-CSVEDGE", "2026-03-01", "Lightyear Buy: 1.000000 SAP [efs_micro_abridged_cost]", -10100);
    const refused = await trades([csvPerTrade]).run({
      mcp_activity: activity([order("2026-02-28T22:30:00Z", "BUY", 100, 1)], { month: "2026-02" }),
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-02" },
      cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] },
    });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("journal 101");
  });

  it("M2: a monthly MCP draft refuses an order filled the month before and settled in it that nothing books", async () => {
    const items = [order("2026-02-10T10:00:00Z", "BUY", 100, 1), late("2026-01-31T22:30:00Z", "2026-02-01T08:00:00Z", 50)];
    const february = { mcp_activity: activity(items, { month: "2026-02" }), reporting_method: "efs_micro_abridged_cost",
      monthly_mixed: { ...sign, month: "2026-02" }, cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] } };
    const refused = await trades().run(february);
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("2026-01-31");
    // Once January is booked as one journal (it includes the late fill), February can be drafted.
    const tool = trades();
    const sign1 = { ...sign, reconciliation_id: "JAN-OPEN" };
    const january = await tool.book({ mcp_activity: activity(items, { month: "2026-01" }), reporting_method: "efs_micro_abridged_cost",
      monthly_mixed: { ...sign1, month: "2026-01" }, cost_basis: { ...sign1, method: "fifo", as_of: "2025-12-31", lots: [] } });
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    const ok = await tool.run(february);
    expect((ok.payload as Payload).category, JSON.stringify(ok.payload)).not.toBe("lightyear_booking_frequency_mismatch");
  });

  it("m5: the identity ignores timestamp notation, and two identical fills at one instant fail with a named reason", () => {
    const plain = parseActivity(activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]))!;
    const millis = parseActivity(activity([{ ...order("2026-03-10T10:00:00.000Z", "BUY", 100, 1), bookedTime: "2026-03-10T10:00:00Z" }]))!;
    expect(millis.rows[0]!.reference).toBe(plain.rows[0]!.reference);
    const twin = order("2026-03-10T10:00:00Z", "BUY", 100, 1);
    expect(activityFailure(activity([twin, { ...twin }]))?.code).toBe("activity_identical_items");
  });

  it("m7: saving monthly is refused by a per-trade numbered journal even without a broker posting", async () => {
    const mcpJournal: Journal = { id: 103, document_number: "LY:OR-MCP-ABCDEF", effective_date: "2026-04-03", title: "renamed", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1550, type: "D", amount: 10 }, { accounts_id: 1010, type: "C", amount: 10 }] };
    const tool = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: ACCOUNT }, { journals: [mcpJournal] });
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"));
    const refused = await tool.run({ frequency: "monthly", effective_from: "2026-04-01" });
    expect(refused.payload.error_code).toBe("lightyear_booking_frequency_partial_month");
    expect(String(refused.payload.error)).toContain("103");
  });
});

