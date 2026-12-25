import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { resetAccountingRulesCache, saveLightyearBookingFrequency } from "../accounting-rules.js";
import { parseActivity } from "../lightyear/mcp-activity.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import type { Journal } from "../types/api.js";
import type { LightyearDistributionsPayload, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Regression tests for the 2026-12-14 Lightyear review: fills and income that
// settle after the period they are dated in was read.
// Lightyear dates are UTC. "Today" is 2026-03-20, so a window may end on 2026-03-19.
const TODAY = "2026-03-20";
const ACCOUNT = "TESTACCT1";
const amount = (value: number, currency = "EUR") => ({ amount: value, currency });
const EUR_ASSET = { type: "COMMON_STOCK", currency: "EUR", symbol: "SAP", isin: "DE0007164600" };
const FUND_ASSET = { type: "ETF", currency: "EUR", symbol: "BRICEKSP", isin: "IE00BK5BCD43" };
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
    pages: [{ page: 0, response: { hasMore: false, items: sorted, instruments: { eur: EUR_ASSET, usd: USD_ASSET, fund: FUND_ASSET } } }] };
}

const tradeArgs = {
  file_path: undefined, investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335,
  fx_account: 8500, lightyear_account: ACCOUNT,
};
const distributionArgs = { file_path: undefined, broker_account: 1120, income_account: 8330, tax_account: 8610, lightyear_account: ACCOUNT };
const trades = (journals: Journal[] = [], pool = [poolOpening(0, 0, "1.1", "2026-02-28")]) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", tradeArgs, { journals, pool });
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
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-late-")), "accounting-rules");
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

const sign = (reconciliation_id: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id });
const late = (fill: string, booked: string, value = 100) => ({ ...order(fill, "BUY", value, 1), bookedTime: booked });
const monthArgs = (month: string, as_of: string, lots: unknown[] = []) => ({ reporting_method: "efs_micro_abridged_cost",
  monthly_mixed: { ...sign(`${month}-OPEN`), month }, cost_basis: { ...sign(`${month}-OPEN`), method: "fifo", as_of, lots } });
const mcpMonth = (items: Array<{ bookedTime: string }>, month: string, as_of: string, lots: unknown[] = [], read_from = month + "-01") =>
  ({ mcp_activity: activity(items, { month, read_from }), ...monthArgs(month, as_of, lots) });
const fifo = (id: string, as_of: string, lots: unknown[] = []) => ({ reporting_method: "efs_fair_value", cost_basis: { ...sign(id), method: "fifo", as_of, lots } });

describe("a fill that settled after its month was read", () => {
  it("BLOCKER-1: an MCP monthly journal read before a last-day fill settled does not cover it in the next MCP month", async () => {
    const tool = trades();
    const lateJan = late("2026-01-31T20:00:00Z", "2026-02-01T08:00:00Z", 50);
    // January was read before lateJan settled: it is not in January's pages.
    const january = await tool.book(mcpMonth([order("2026-01-10T10:00:00Z", "BUY", 100, 1)], "2026-01", "2025-12-31"));
    expect(january.exec.payload.mixed_summary?.journal_id, JSON.stringify(january.dry.payload)).toBe(9001);
    tool.ledger.get(9001)!.registered = true;
    const february = await tool.run(mcpMonth([lateJan, order("2026-02-10T10:00:00Z", "BUY", 100, 1)], "2026-02", "2026-01-31",
      january.exec.payload.cost_basis!.closing_lots, "2026-01-31"));
    expect((february.payload as Payload).category, JSON.stringify(february.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((february.payload as Payload).error)).toContain("filled 2026-01-31 (UTC)");
    expect(String((february.payload as Payload).error)).toContain("read before this fill settled");
    expect(tool.created).toHaveLength(1);
  });

  it("MAJOR-1: per trade in month form refuses a fill of the month before that nothing books, and books once it is booked", async () => {
    const tool = trades();
    const january = await tool.book({ mcp_activity: activity([order("2026-01-10T10:00:00Z", "BUY", 100, 1)], { from: "2026-01-01", through: "2026-01-31" }) });
    expect(january.exec.payload.created, JSON.stringify(january.dry.payload)).toBe(1);
    const lateJan = late("2026-01-31T20:00:00Z", "2026-02-01T08:00:00Z", 50);
    const items = [lateJan, order("2026-02-10T10:00:00Z", "BUY", 100, 1)];
    const refused = await tool.run({ mcp_activity: activity(items, { month: "2026-02", read_from: "2026-01-31" }) });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("filled 2026-01-31 (UTC)");
    expect(tool.created).toHaveLength(1);
    // A window that includes its fill day books it; then February's month form books the rest.
    const window = await tool.book({ mcp_activity: activity([lateJan], { from: "2026-01-31", through: "2026-01-31" }) });
    expect(window.exec.payload.created, JSON.stringify(window.dry.payload)).toBe(1);
    const february = await tool.book({ mcp_activity: activity(items, { month: "2026-02", read_from: "2026-01-31" }) });
    expect(february.exec.payload.created, JSON.stringify(february.dry.payload)).toBe(1);
    expect(tool.created).toHaveLength(3);
  });
});

describe("cost_basis windows and fills dated before the window", () => {
  it("BLOCKER-2: a preview keeps the claim of a cost_basis trade whose journal was deleted, so the next window cannot pass continuity", async () => {
    const tool = trades();
    const items = [order("2026-03-02T10:00:00Z", "BUY", 100, 1), order("2026-03-03T10:00:00Z", "BUY", 50, 0)];
    const w1 = await tool.book({ mcp_activity: activity(items, { from: "2026-03-01", through: "2026-03-05" }), ...fifo("W1", "2026-02-28") });
    expect(w1.exec.payload.created, JSON.stringify(w1.dry.payload)).toBe(2);
    for (const journal of tool.ledger.values()) journal.registered = true;
    tradeHistory.reset();
    const first = tradeHistory.read()!.find(row => row.kind === "Buy" && row.cost_basis && !row.position_checkpoint)!;
    expect(first, "a non-final cost_basis row").toBeDefined();
    tool.ledger.get(first.journal_id!)!.is_deleted = true;
    const again = await tool.run({ mcp_activity: activity(items, { from: "2026-03-01", through: "2026-03-05" }) });
    expect((again.payload as Payload).category, JSON.stringify(again.payload)).toBe("lightyear_trade_history_review");
    tradeHistory.reset();
    expect(tradeHistory.read()!.map(row => row.reference)).toContain(first.reference);
    const w2 = await tool.run({ mcp_activity: activity([order("2026-03-10T10:00:00Z", "BUY", 30, 0)], { from: "2026-03-06", through: "2026-03-12" }),
      ...fifo("W2", "2026-03-05", w1.exec.payload.cost_basis!.closing_lots) });
    expect((w2.payload as Payload).category, JSON.stringify(w2.payload)).toBe("lightyear_trade_history_review");
    expect(tool.created).toHaveLength(2);
  });

  it("MAJOR-2.1: a cash-fund sweep filled the day before is not a trade waiting to be booked", async () => {
    const tool = trades();
    const base = order("2026-03-10T23:00:00Z", "BUY", 20, 0, "EUR", "fund");
    const sweep = { ...base, type: "SAVINGS_DEPOSIT", bookedTime: "2026-03-11T06:00:00Z",
      details: { ...base.details, filledQuantity: 20, averagePrice: amount(1) } };
    const result = await tool.book({ mcp_activity: activity([sweep, order("2026-03-15T10:00:00Z", "BUY", 50, 0)], { from: "2026-03-11", through: "2026-03-19" }),
      ...fifo("MAR-11", "2026-03-10") });
    expect(result.exec.payload.created, JSON.stringify(result.dry.payload)).toBe(1);
    expect((tool.created[0] as { effective_date?: string }).effective_date).toBe("2026-03-15");
  });

  it("MAJOR-2.2: a booked USD trade's conversion and income dated before the window do not stop the cost_basis ledger", async () => {
    const tool = trades();
    const usdBuy = { ...order("2026-03-10T14:33:32Z", "BUY", 100, 1, "USD", "usd"), bookedTime: "2026-03-11T06:05:00Z" };
    const conv = { ...conversion("2026-03-10T14:33:31Z", 92, 101), bookedTime: "2026-03-12T03:00:00Z" };
    const income = { ...dividend("2026-03-10T08:00:00Z", 10, 1.5), bookedTime: "2026-03-11T08:00:00Z" };
    const w1 = await tool.book({ mcp_activity: activity([usdBuy, conv], { from: "2026-03-01", through: "2026-03-10" }), ...fifo("W1", "2026-02-28") });
    expect(w1.exec.payload.created, JSON.stringify(w1.dry.payload)).toBe(tool.created.length);
    for (const journal of tool.ledger.values()) journal.registered = true;
    const w2 = await tool.book({ mcp_activity: activity([usdBuy, conv, income, order("2026-03-15T10:00:00Z", "BUY", 50, 0)], { from: "2026-03-11", through: "2026-03-19" }),
      ...fifo("W2", "2026-03-10", w1.exec.payload.cost_basis!.closing_lots) });
    expect(w2.exec.payload.created, JSON.stringify(w2.dry.payload)).toBe(1);
    expect((tool.created.at(-1) as { effective_date?: string }).effective_date).toBe("2026-03-15");
  });

  it("MAJOR-2.3: a fill booked inside the previous month's MCP monthly journal counts as booked in a per-trade cost_basis window", async () => {
    const tool = trades();
    const lateFeb = late("2026-02-28T15:00:00Z", "2026-03-02T08:00:00Z", 50);
    const february = await tool.book(mcpMonth([order("2026-02-10T10:00:00Z", "BUY", 100, 1), lateFeb], "2026-02", "2026-01-31"));
    expect(february.exec.payload.mixed_summary?.journal_id, JSON.stringify(february.dry.payload)).toBe(9001);
    tool.ledger.get(9001)!.registered = true;
    const march = await tool.book({ mcp_activity: activity([lateFeb, order("2026-03-10T10:00:00Z", "BUY", 30, 0)], { from: "2026-03-01", through: "2026-03-19" }),
      reporting_method: "efs_micro_abridged_cost", cost_basis: { ...sign("MAR-OPEN"), method: "fifo", as_of: "2026-02-28", lots: february.exec.payload.cost_basis!.closing_lots } });
    expect(march.exec.payload.created, JSON.stringify(march.dry.payload)).toBe(1);
    expect((tool.created[1] as { effective_date?: string }).effective_date).toBe("2026-03-10");
  });
});

describe("the frequency check without and around the account", () => {
  const csvRow = (date: string, reference: string, value = 100) =>
    [date, reference, "SAP", EUR_ASSET.isin, "Buy", "1", "EUR", String(value), String(value + 1), "0", "1", String(value), "0"];

  it("MINOR-4: a renamed CSV without lightyear_account is refused when a frequency is recorded for its month", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" });
    statementRows = [csvRow("10/03/2026 10:00:00", "OR-CSVREN")];
    const tool = setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", { ...tradeArgs, lightyear_account: undefined });
    const refused = await tool.run({ file_path: "/tmp/march.csv" });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String((refused.payload as Payload).error)).toContain("Pass lightyear_account");
    expect(tool.created).toHaveLength(0);
  });

  it("MINOR-1: saving a frequency also checks journals dated after today's UTC month", async () => {
    const april = brokerJournal(104, "LY:OR-CSVAPR", "2026-04-01", "Lightyear Buy: 1.000000 SAP", -10100);
    const tool = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: ACCOUNT }, { journals: [april] });
    // Still 31 March in UTC, but a journal is already dated 1 April (e.g. entered by hand in Tallinn time).
    vi.setSystemTime(new Date("2026-03-31T21:30:00Z"));
    const refused = await tool.run({ frequency: "monthly", effective_from: "2026-03-01" });
    expect(refused.payload.error_code, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_partial_month");
    expect(String(refused.payload.error)).toContain("104");
  });

  it("MINOR-3: parse_lightyear_statement shows the recorded frequency on the CSV route", async () => {
    saveLightyearBookingFrequency({ lightyear_account: ACCOUNT, frequency: "monthly", effective_from: "2026-03-01" });
    statementRows = [csvRow("10/03/2026 10:00:00", "OR-CSVP")];
    const parser = setupPoolTool<Payload & { bookable?: Record<string, unknown> }>("parse_lightyear_statement", { file_path: undefined });
    const named = await parser.run({ file_path: `/tmp/AccountStatement-LY-${ACCOUNT}-2026-03-01_2026-03-31_en.csv` });
    expect(named.payload.bookable).toMatchObject({ lightyear_account: ACCOUNT, decided: true,
      history: [{ frequency: "monthly", effective_from: "2026-03-01" }], months: [{ month: "2026-03", frequency: "monthly" }] });
    const renamed = await parser.run({ file_path: "/tmp/march.csv", lightyear_account: ACCOUNT });
    expect(renamed.payload.bookable).toMatchObject({ lightyear_account: ACCOUNT, decided: true });
    expect((await parser.run({ file_path: "/tmp/march.csv" })).payload.bookable).toBeUndefined();
  });

  it("NIT-2: a legacy bare OR- journal from the CSV counts for the source-switch boundary; another broker's MCP journal does not hide it", async () => {
    const buy = order("2026-02-10T10:00:00Z", "BUY", 100, 1);
    const bare = brokerJournal(101, "OR-CSVJAN", "2026-01-31", "Lightyear Buy: 1.000000 SAP", -10100);
    const refused = await trades([bare]).run({ mcp_activity: activity([buy], { from: "2026-02-01", through: "2026-03-19" }) });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_source_switch_boundary");

    const csv = brokerJournal(101, "LY:OR-CSVJAN", "2026-01-31", "Lightyear Buy: 1.000000 SAP", -10100);
    const otherAccount: Journal = { ...brokerJournal(102, "LY:OR-MCP-0123456789ABCDEF0123456789ABCDEF", "2026-02-05", "Lightyear Buy", -5000),
      postings: [{ accounts_id: 1130, type: "C", amount: 50 }, { accounts_id: 1550, type: "D", amount: 50 }] };
    const stillRefused = await trades([csv, otherAccount]).run({ mcp_activity: activity([buy], { from: "2026-02-01", through: "2026-03-19" }) });
    expect((stillRefused.payload as Payload).category, JSON.stringify(stillRefused.payload)).toBe("lightyear_source_switch_boundary");
  });
});

describe("income from Lightyear MCP across a month boundary", () => {
  it("MINOR-6: month form refuses income dated in the month before that no journal books, and a window books it", async () => {
    const tool = distributions();
    const lateIncome = { ...dividend("2026-01-31T22:30:00Z", 10, 1.5), bookedTime: "2026-02-01T08:00:00Z" };
    const items = [lateIncome, dividend("2026-02-10T08:00:00Z", 4, 0)];
    expect(parseActivity(activity(items, { month: "2026-02", read_from: "2026-01-31" }))?.earlyIncome).toEqual([expect.objectContaining({ type: "DIVIDEND", date: "2026-01-31" })]);
    const refused = await tool.run({ mcp_activity: activity(items, { month: "2026-02", read_from: "2026-01-31" }) });
    expect((refused.payload as Payload).category, JSON.stringify(refused.payload)).toBe("lightyear_activity_review");
    expect(String((refused.payload as Payload).error)).toContain("dated 2026-01-31 (UTC)");
    expect(tool.created).toHaveLength(0);
    const window = await tool.book({ mcp_activity: activity(items, { from: "2026-01-31", through: "2026-02-28" }) });
    expect(window.exec.payload.new_entries, JSON.stringify(window.dry.payload)).toBe(2);
    // Booked by its MCP reference: the month form no longer refuses it.
    const again = await tool.run({ mcp_activity: activity(items, { month: "2026-02", read_from: "2026-01-31" }) });
    expect((again.payload as Payload).category, JSON.stringify(again.payload)).not.toBe("lightyear_activity_review");
    expect(again.payload.duplicates_skipped).toBe(1);
  });

  it("MINOR-6: month form refuses early USD income too, but only lists early EUR income of a day that the CSV booked", async () => {
    const usdIncome = { ...dividend("2026-01-31T22:30:00Z", 10, 1.5, "USD"), bookedTime: "2026-02-01T08:00:00Z" };
    const usd = await distributions().run({ mcp_activity: activity([usdIncome, dividend("2026-02-10T08:00:00Z", 4, 0)], { month: "2026-02", read_from: "2026-01-31" }) });
    expect(parseActivity(activity([usdIncome], { month: "2026-02", read_from: "2026-01-31" }))?.earlyIncome).toEqual([expect.objectContaining({ type: "DIVIDEND", ccy: "USD" })]);
    expect((usd.payload as Payload).category, JSON.stringify(usd.payload)).toBe("lightyear_activity_review");

    const eurIncome = { ...dividend("2026-01-31T22:30:00Z", 10, 1.5), bookedTime: "2026-02-01T08:00:00Z" };
    const csvIncome: Journal = { id: 91, document_number: "LY:IN-CSVFEB1", effective_date: "2026-02-01", title: "Lightyear Dividend", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 8.5 }, { accounts_id: 8610, type: "D", amount: 1.5 }, { accounts_id: 8330, type: "C", amount: 10 }] };
    const switched = await distributions([csvIncome]).run({ mcp_activity: activity([eurIncome, dividend("2026-02-10T08:00:00Z", 4, 0)], { month: "2026-02", read_from: "2026-01-31" }) });
    expect((switched.payload as Payload).category, JSON.stringify(switched.payload)).not.toBe("lightyear_activity_review");
    expect(switched.payload.new_entries).toBe(1);
    expect(JSON.stringify(switched.payload.warnings)).toMatch(/dated 2026-01-31.*belongs to the Account Statement CSV: journal\(s\) 91 /);
  });

  it("MINOR-2: income of a day that belongs to the other source names its journal in candidate_journal_ids", async () => {
    const csvIncome: Journal = { id: 90, document_number: "LY:IN-CSV1", effective_date: "2026-03-09", title: "Lightyear Dividend", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 8.5 }, { accounts_id: 8610, type: "D", amount: 1.5 }, { accounts_id: 8330, type: "C", amount: 10 }] };
    const tool = distributions([csvIncome]);
    const result = await tool.run({ mcp_activity: activity([dividend("2026-03-09T08:00:00Z", 10, 1.5), dividend("2026-03-12T08:00:00Z", 4, 0)]) });
    const held = result.payload.results.find(row => (row as { review_reason?: { code?: string } }).review_reason?.code === "lightyear_other_source_day");
    expect(held, JSON.stringify(result.payload)).toMatchObject({ candidate_journal_ids: [90] });
    expect(JSON.stringify(result.payload.warnings)).toContain("journal(s) 90 ");
  });
});
