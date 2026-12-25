import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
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
const trades = (journals: Journal[] = []) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", tradeArgs, { journals, pool: [poolOpening(0, 0, "1", "2026-02-28")] });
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

  it("books a USD trade paid by a conversion and holds a recent one", async () => {
    const usdBuy = order("2026-03-12T15:00:01Z", "BUY", 100, 1, "USD", "usd");
    const linked = await trades().book({ mcp_activity: activity([usdBuy, conversion("2026-03-12T15:00:00Z", 80.8, 101)]) });
    expect(linked.exec.payload.created, JSON.stringify(linked.dry.payload)).toBe(1);
    expect(linked.dry.payload.mcp_held).toBeUndefined();

    const eurBuy = order("2026-03-10T10:00:00Z", "BUY", 100, 1);
    const recentBuy = order("2026-03-16T15:00:01Z", "BUY", 100, 1, "USD", "usd");
    const tool = trades();
    const unlinked = await tool.book({ mcp_activity: activity([eurBuy, recentBuy]) });
    expect(unlinked.dry.payload.mcp_held).toEqual([expect.objectContaining({ type: "Buy", ccy: "USD" })]);
    expect(String(unlinked.dry.payload.mcp_held![0]!.reason)).toContain("can take up to 7 days to appear");
    expect(tool.created).toHaveLength(1);
    expect(tool.created[0]!.postings).toEqual(expect.arrayContaining([expect.objectContaining({ accounts_id: 1120, amount: 101 })]));

    const cost_basis = { method: "fifo", as_of: "2026-02-28", reconciliation_id: "LY-2026-02", balances_and_fees_reconciled: true,
      complete_statement_confirmed: true, lots: [] };
    const refused = await trades().run({ mcp_activity: activity([eurBuy, recentBuy]), cost_basis, reporting_method: "efs_fair_value" });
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
  it("skips an MCP trade already booked from the CSV, and lists others up to the last day the CSV booked", async () => {
    const csvJournal = brokerJournal(80, "LY:OR-CSV1", "2026-03-10", "Lightyear Buy: 1.000000 SAP", -10100);
    const tool = trades([csvJournal]);
    const mcp_activity = activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]);
    const dry = await tool.run({ mcp_activity });
    expect(dry.payload.results[0]).toMatchObject({ status: "duplicate", journal_id: 80 });
    expect(dry.payload.duplicates_skipped).toBe(1);
    const exec = await tool.run({ mcp_activity, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).not.toBe(true);
    expect(tool.created).toHaveLength(0);

    const different = trades([brokerJournal(81, "LY:OR-CSV2", "2026-03-10", "Lightyear Buy: 2.000000 SAP", -10100)]);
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
  it("books EUR income like the CSV, USD income at the ECB rate, and lists income of a day the CSV booked", async () => {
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
    expect(usd.payload).toMatchObject({ new_entries: 1, results: [{ net_eur: 7.57, fx_provenance: { source: "ecb" } }] });
    const recent = await distributions().run({ mcp_activity: activity([dividend("2026-03-16T08:00:00Z", 10, 1.5, "USD")]) });
    expect(JSON.stringify(recent.payload)).toContain("lightyear_mcp_unsupported");
    expect(recent.payload.new_entries).toBe(0);

    const csvIncome: Journal = { id: 90, document_number: "LY:IN-CSV1", effective_date: "2026-03-09", title: "Lightyear Dividend", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 8.5 }, { accounts_id: 8610, type: "D", amount: 1.5 }, { accounts_id: 8330, type: "C", amount: 10 }] };
    const twin = await distributions([csvIncome]).run({ mcp_activity });
    expect(JSON.stringify(twin.payload)).toContain("lightyear_other_source_day");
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
      per_trade: { from: "2026-02-20", through: "2026-03-19", refused_months: ["2026-03"], reason: expect.stringContaining("refuses per-trade booking") },
      monthly: { month: null },
    });
  });

  it("F4: says per-trade booking is refused, without empty held_rows, when every month is recorded as monthly", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" });
    const parser = setupPoolTool<Payload & { bookable?: { per_trade?: Record<string, unknown> } }>("parse_lightyear_statement", { file_path: undefined });
    const result = await parser.run({ mcp_activity: activity([order("2026-03-10T10:00:00Z", "BUY", 100, 1)]), lightyear_account: ACCOUNT });
    expect(result.payload.bookable?.per_trade).toEqual({
      from: "2026-03-01", through: null, refused_months: ["2026-03"],
      reason: expect.stringMatching(/2026-03 is monthly: book_lightyear_trades refuses per-trade booking.*lightyear_booking_frequency_mismatch/),
    });
  });
});

describe("review fixes: windows, month edges and identities", () => {
  const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB-OPEN" };
  const late = (fill: string, booked: string, value = 100) => ({ ...order(fill, "BUY", value, 1), bookedTime: booked });

  it("M3: books a fill dated before the window that settled after the previous read, once", async () => {
    const tool = trades();
    const mcp_activity = activity([late("2026-03-10T10:00:00Z", "2026-03-12T09:00:00Z")], { from: "2026-03-11", read_from: "2026-03-10", through: "2026-03-19" });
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
    ], { from: "2026-03-01", read_from: "2026-02-28", through: "2026-03-19" }) });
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
    const result = await tool.run({ mcp_activity: activity([late("2026-02-28T22:30:00Z", "2026-03-01T08:00:00Z")], { from: "2026-03-01", read_from: "2026-02-28", through: "2026-03-19" }), reporting_method: "efs_micro_abridged_cost",
      cost_basis: { ...sign, reconciliation_id: "MAR-OPEN", method: "fifo", as_of: "2026-02-28", lots: booked.exec.payload.cost_basis!.closing_lots } });
    expect((result.payload as Payload).category, JSON.stringify(result.payload)).toBe("lightyear_cost_basis_review");
    expect(String((result.payload as Payload).error)).toContain("2026-02-28 Buy SAP");
    expect(tool.created).toHaveLength(1);
  });

  it("M2: a monthly draft refuses a month that the other source has gone past", async () => {
    const csvPerTrade = brokerJournal(101, "LY:OR-CSVEDGE", "2026-03-01", "Lightyear Buy: 1.000000 SAP [efs_micro_abridged_cost]", -10100);
    const refused = await trades([csvPerTrade]).run({
      mcp_activity: activity([order("2026-02-28T22:30:00Z", "BUY", 100, 1)], { month: "2026-02" }),
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-02" },
      cost_basis: { ...sign, method: "fifo", as_of: "2026-01-31", lots: [] },
    });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toMatch(/2026-02-01 belongs to the Account Statement CSV: journal\(s\) 101 .*Book this day from the Account Statement CSV.*one journal per trade/s);
  });

  it("M2: a monthly MCP draft refuses an order filled the month before and settled in it that nothing books", async () => {
    const items = [order("2026-02-10T10:00:00Z", "BUY", 100, 1), late("2026-01-31T22:30:00Z", "2026-02-01T08:00:00Z", 50)];
    const february = { mcp_activity: activity(items, { month: "2026-02", read_from: "2026-01-31" }), reporting_method: "efs_micro_abridged_cost",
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


describe("round 2: CSV and MCP switches at a month boundary", () => {
  const sign = (reconciliation_id: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id });
  const late = (fill: string, booked: string, value = 100) => ({ ...order(fill, "BUY", value, 1), bookedTime: booked });
  const csvRow = (date: string, reference: string, value = 100) =>
    [date, reference, "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", String(value), String(value + 1), "0", "1", String(value), "0"];
  const csvFile = (month: string) => `/tmp/AccountStatement-LY-${ACCOUNT}-${month}-01_${month === "2026-01" ? "2026-01-31" : "2026-02-28"}_en.csv`;
  const monthArgs = (month: string, as_of: string, lots: unknown[] = []) => ({ reporting_method: "efs_micro_abridged_cost",
    monthly_mixed: { ...sign(`${month}-OPEN`), month }, cost_basis: { ...sign(`${month}-OPEN`), method: "fifo", as_of, lots } });
  const mcpMonth = (items: Array<{ bookedTime: string }>, month: string, as_of: string, lots: unknown[] = [], read_from = month + "-01") =>
    ({ mcp_activity: activity(items, { month, read_from }), ...monthArgs(month, as_of, lots) });
  const csvMonth = (month: string, as_of: string, lots: unknown[] = []) => ({ file_path: csvFile(month), ...monthArgs(month, as_of, lots) });

  it("MAJOR-1: after an MCP-monthly January the CSV books February, and nothing of January", async () => {
    const tool = trades();
    const january = await tool.book(mcpMonth([order("2026-01-31T22:30:00Z", "BUY", 100, 1)], "2026-01", "2025-12-31"));
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    statementRows = [csvRow("01/02/2026 00:30:00", "OR-CSVBAND"), csvRow("10/02/2026 10:00:00", "OR-CSVMID", 50)];
    tool.ledger.get(9001)!.registered = true;
    // The file of one month cannot show what January settled late, so the owner compares it.
    const month = csvMonth("2026-02", "2026-01-31", january.exec.payload.cost_basis!.closing_lots), refused = (await tool.run(month)).payload as Payload;
    expect([refused.category, refused.error]).toEqual(["lightyear_source_switch_boundary", expect.stringContaining("Export the Account Statement from 2026-01-24")]);
    const february = await tool.book({ ...month, source_switch_boundary_confirmed: true });
    expect(february.exec.payload.mixed_summary?.journal_id, JSON.stringify(february.dry.payload)).toBe(9002);
    statementRows = [csvRow("20/01/2026 10:00:00", "OR-CSVJAN")];
    const again = await tool.run({ file_path: csvFile("2026-01") });
    expect(again.payload.new_entries, JSON.stringify(again.payload)).toBe(0);
    expect(again.payload.results[0]).toMatchObject({ status: "skipped", candidate_journal_ids: [9001] });
  });

  it("single source: pure CSV monthly books a 1 Feb 00:30 row after a CSV January", async () => {
    const tool = trades();
    statementRows = [csvRow("31/01/2026 10:00:00", "OR-CSVJAN")];
    const january = await tool.book(csvMonth("2026-01", "2025-12-31"));
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    tool.ledger.get(9001)!.registered = true;
    statementRows = [csvRow("01/02/2026 00:30:00", "OR-CSVBAND")];
    const february = await tool.book(csvMonth("2026-02", "2026-01-31", january.exec.payload.cost_basis!.closing_lots));
    expect(february.exec.payload.mixed_summary?.journal_id, JSON.stringify(february.dry.payload)).toBe(9002);
  });

  it("single source: pure MCP monthly books a month with a late-settled band fill from the month before and a last-day band fill", async () => {
    const tool = trades();
    const lateJan = late("2026-01-31T23:00:00Z", "2026-02-01T08:00:00Z", 50);
    const january = await tool.book(mcpMonth([order("2026-01-10T10:00:00Z", "BUY", 100, 1), lateJan], "2026-01", "2025-12-31"));
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    tool.ledger.get(9001)!.registered = true;
    const february = await tool.book(mcpMonth([lateJan, order("2026-02-28T22:30:00Z", "BUY", 100, 1)], "2026-02", "2026-01-31",
      january.exec.payload.cost_basis!.closing_lots));
    expect(february.exec.payload.mixed_summary?.journal_id, JSON.stringify(february.dry.payload)).toBe(9002);
  });

  it("single source: pure MCP per trade books across a month boundary without a hold or a confirmation", async () => {
    const tool = trades();
    const january = await tool.book({ mcp_activity: activity([order("2026-01-31T22:30:00Z", "BUY", 100, 1)], { from: "2026-01-20", through: "2026-01-31" }) });
    expect(january.exec.payload.created, JSON.stringify(january.dry.payload)).toBe(1);
    const february = await tool.book({ mcp_activity: activity([order("2026-02-01T00:30:00Z", "BUY", 100, 1)], { from: "2026-02-01", through: "2026-03-19" }) });
    expect(february.exec.payload.created, JSON.stringify(february.dry.payload)).toBe(1);
    expect(february.dry.payload.results.every(row => row.status !== "skipped")).toBe(true);
  });

  it("MAJOR-2a: after a CSV-monthly January, a last-day fill settled in February refuses the MCP February unless booked by content", async () => {
    const tool = trades();
    statementRows = [csvRow("30/01/2026 10:00:00", "OR-CSVJAN")];
    const january = await tool.book(csvMonth("2026-01", "2025-12-31"));
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    tool.ledger.get(9001)!.registered = true;
    const items = [order("2026-02-10T10:00:00Z", "BUY", 100, 1), late("2026-01-31T22:30:00Z", "2026-02-01T08:00:00Z", 50)];
    const february = { ...mcpMonth(items, "2026-02", "2026-01-31", january.exec.payload.cost_basis!.closing_lots, "2026-01-31"), source_switch_boundary_confirmed: true };
    const refused = await tool.run(february);
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("filled 2026-01-31 (UTC)");
    expect(String((refused.payload as Payload).error)).toContain("Account Statement CSV");
    // Booked separately (same day, security, quantity and cash): no longer refused by this check.
    tool.ledger.set(95, brokerJournal(95, "LY:OR-CSVLATE", "2026-01-31", "Lightyear Buy: 1.000000 SAP [efs_micro_abridged_cost]", -5100));
    const allowed = await tool.run(february);
    expect((allowed.payload as Payload).category, JSON.stringify(allowed.payload)).not.toBe("lightyear_booking_frequency_mismatch");
  });

  it("MAJOR-2b: the first MCP month after a CSV month needs a bound confirmation about the boundary band", async () => {
    const tool = trades();
    statementRows = [csvRow("30/01/2026 10:00:00", "OR-CSVJAN")];
    const january = await tool.book(csvMonth("2026-01", "2025-12-31"));
    tool.ledger.get(9001)!.registered = true;
    const february = mcpMonth([order("2026-02-10T10:00:00Z", "BUY", 100, 1)], "2026-02", "2026-01-31", january.exec.payload.cost_basis!.closing_lots);
    const refused = await tool.run(february);
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_source_switch_boundary");
    expect(String((refused.payload as Payload).error)).toContain("downloaded before 2026-01-31 ended (UTC)");
    expect(String((refused.payload as Payload).error)).not.toContain("Tallinn");
    const dry = await tool.run({ ...february, source_switch_boundary_confirmed: true });
    expect(dry.payload.plan_handle, JSON.stringify(dry.payload)).toBeDefined();
    // Bound into the plan: executing without the confirmation does not run the plan.
    const unbound = await tool.run({ ...february, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(unbound.result.isError).toBe(true);
    expect(tool.created).toHaveLength(1);
    const { exec } = await tool.book({ ...february, source_switch_boundary_confirmed: true });
    expect(exec.payload.mixed_summary?.journal_id, JSON.stringify(exec.payload)).toBe(9002);
  });

  it("a CSV downloaded during its last day lacks a later fill of that day: the switch asks, and an overlapping window names it", async () => {
    const tool = trades();
    // The file ends on 31 January but was saved before the 18:00 fill, which also settled that day.
    statementRows = [csvRow("31/01/2026 10:00:00", "OR-CSVJAN")];
    await tool.book({ file_path: csvFile("2026-01") });
    const later = order("2026-01-31T18:00:00Z", "BUY", 50, 1);
    Object.assign(later.details, { filledQuantity: 2, averagePrice: amount(25) });
    const items = [order("2026-01-31T10:00:00Z", "BUY", 100, 1), later, order("2026-02-10T10:00:00Z", "BUY", 70, 1)];
    // Lightyear lists activity by the day it settled, so a read from 1 February does not return the 18:00 fill.
    const next = await tool.run({ mcp_activity: activity(items.slice(2), { from: "2026-02-01", through: "2026-03-19" }) });
    expect((next.payload as Payload).category, JSON.stringify(next.payload)).toBe("lightyear_source_switch_boundary");
    const overlap = await tool.book({ mcp_activity: activity(items, { from: "2026-01-31", through: "2026-03-19" }) });
    expect(overlap.exec.payload.created, JSON.stringify(overlap.dry.payload)).toBe(1);
    expect(overlap.dry.payload.results).toEqual([
      expect.objectContaining({ date: "2026-01-31", status: "duplicate", journal_id: 9001 }),
      expect.objectContaining({ date: "2026-01-31", status: "skipped", skip_reason: expect.stringContaining("Book this day from the Account Statement CSV") }),
      expect.objectContaining({ date: "2026-02-10", status: "would_create" })]);
  });

  it("MAJOR-2b: the first MCP window after CSV per-trade entries needs the confirmation unless it overlaps the CSV", async () => {
    const tool = trades();
    statementRows = [csvRow("31/01/2026 10:00:00", "OR-CSVJAN")];
    const csv = await tool.book({ file_path: csvFile("2026-01") });
    expect(csv.exec.payload.created, JSON.stringify(csv.dry.payload)).toBe(1);
    const buy = order("2026-02-10T10:00:00Z", "BUY", 100, 1);
    const refused = await tool.run({ mcp_activity: activity([buy], { from: "2026-02-01", through: "2026-03-19" }) });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_source_switch_boundary");
    expect(String((refused.payload as Payload).error)).toContain("pass read_from 2026-01-31 with the same period");
    const overlap = await tool.book({ mcp_activity: activity([buy], { from: "2026-01-31", through: "2026-03-19" }) });
    expect(overlap.exec.payload.created, JSON.stringify(overlap.dry.payload)).toBe(1);
  });

  it("MINOR-5: a cash-fund sweep filled before the month is tracked but not held, as sweeps are not booked", async () => {
    const sweep = { ...order("2026-01-31T23:00:00Z", "BUY", 20, 0, "EUR", "fund"), type: "SAVINGS_DEPOSIT", bookedTime: "2026-02-01T08:00:00Z" };
    const feb = mcpMonth([order("2026-02-10T10:00:00Z", "BUY", 100, 1), sweep], "2026-02", "2026-01-31");
    const pages = feb.mcp_activity.pages.map(page => ({ ...page, response: { ...page.response,
      instruments: { ...page.response.instruments, fund: { type: "ETF", currency: "EUR", symbol: "BRICEKSP", isin: "IE00BK5BCD43" } } } }));
    const mcp_activity = { ...feb.mcp_activity, pages };
    expect(parseActivity(mcp_activity)?.earlyOrders).toEqual([expect.objectContaining({ ticker: "BRICEKSP", side: "Buy", date: "2026-01-31" })]);
    const dry = await trades().run({ ...feb, mcp_activity });
    expect(dry.payload.plan_handle, JSON.stringify(dry.payload)).toBeDefined();
  });

  it("MINOR-3: an early fill booked from the CSV (LY:OR-…) counts as booked in a cost_basis window", async () => {
    const tool = trades();
    statementRows = [csvRow("10/03/2026 10:00:00", "OR-CSVX")];
    const csv = await tool.book({ file_path: `/tmp/AccountStatement-LY-${ACCOUNT}-2026-03-01_2026-03-10_en.csv`, reporting_method: "efs_fair_value",
      cost_basis: { ...sign("MAR-OPEN"), method: "fifo", as_of: "2026-02-28", lots: [] } });
    expect(csv.exec.payload.created, JSON.stringify(csv.dry.payload)).toBe(1);
    tool.ledger.get(9001)!.registered = true;
    const second = await tool.book({ mcp_activity: activity([late("2026-03-10T10:00:00Z", "2026-03-12T09:00:00Z"), order("2026-03-15T10:00:00Z", "BUY", 50, 0)],
      { from: "2026-03-11", read_from: "2026-03-10", through: "2026-03-19" }), reporting_method: "efs_fair_value", source_switch_boundary_confirmed: true,
    cost_basis: { ...sign("MAR-11"), method: "fifo", as_of: "2026-03-10", lots: csv.exec.payload.cost_basis!.closing_lots } });
    expect(second.exec.payload.created, JSON.stringify(second.dry.payload)).toBe(1);
    expect((tool.created[1] as { effective_date?: string }).effective_date).toBe("2026-03-15");
  });
});
