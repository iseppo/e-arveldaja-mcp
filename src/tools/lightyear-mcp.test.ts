import { describe, expect, it, vi } from "vitest";
import { poolJournal, poolOpening, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { activityFailure, parseActivity } from "../lightyear/mcp-activity.js";
import type { LightyearDistributionsPayload, LightyearStatementScope, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const amount = (amount: number, currency = "EUR") => ({ amount, currency });
const time = "2026-02-28T17:00:00.123Z";
const fill = (currency = "EUR") => ({
  type: "ORDER", state: "COMPLETE", time, bookedTime: "2026-03-02T07:00:00Z", instrumentId: "asset",
  amount: amount(-101,currency),
  details: { side:"BUY", filledQuantity:1, fillTime:time, averagePrice:amount(100,currency),
    totalCostOrProceeds:amount(101,currency), valueExcludingFees:amount(100,currency),
    fees:{ EXECUTION_FEE: amount(1,currency) }, conversions:[] },
});
const conversion = {
  type:"CONVERSION", state:"COMPLETE", time:"2026-02-28T16:59:59Z", bookedTime:"2026-03-01T10:00:00Z",
  amount:amount(101,"USD"),details:{ fromAmount:amount(81),toAmount:amount(101,"USD"),rate:1.25,fee:amount(.20) },
};
function activity(items: unknown[] = [fill()], currency = "EUR") {
  return { account_id:"acct-example", month:"2026-02", read_from:"2026-01-18", booked_through:new Date().toISOString().slice(0, 10), reconciled:true,
    pages:[{ page:0, response:{ hasMore:false, items, instruments:{ asset:{ type:"COMMON_STOCK", currency, symbol:"AMD", isin:"US0079031078" } } } }] };
}
const sign = { complete_statement_confirmed:true, balances_and_fees_reconciled:true, reconciliation_id:"FEB-OPEN" };
const args = {
  file_path:undefined, investment_account:1550, broker_account:1120, fee_account:8335, gain_loss_account:8330, loss_account:8335, fx_account:8500,
  lightyear_account:"TESTACCT1", reporting_method:"efs_micro_abridged_cost",
  monthly_mixed:{ ...sign, month:"2026-02" }, cost_basis:{ ...sign, method:"fifo", as_of:"2026-01-31", lots:[] },
};
const trades = (pool = [poolOpening(0, 0, "1.25", "2026-01-31")]) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", args, { pool });
describe("host supplied Lightyear activity", () => {
  it("keeps a balanced, already posted receipt separate from ledger eligibility without a start", async () => {
    const mcp_activity = activity([{
      type: "DIVIDEND", state: "COMPLETE", time, bookedTime: time, instrumentId: "asset", amount: amount(10),
      details: { grossAmount: amount(10), netAmount: amount(10), originalCurrency: "EUR", payoutCurrency: "EUR" },
    }]);
    const source = { file_path: undefined, lightyear_account: args.lightyear_account, mcp_activity };
    const books = { journals: [{ ...poolJournal(301, "DD-TEST001", 1000, 8330), effective_date: "2026-02-28" }] };
    const parser = setupPoolTool<LightyearStatementScope>("parse_lightyear_statement", source, books);
    expect((await parser.run()).payload).toMatchObject({
      summary_scope: "statement_only", ledger_eligibility: "requires_booking_preview",
      distributions: { bookable_count: 1, review_count: 0 }, cash_reconciliation: { is_balanced: true },
    });
    const booking = setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions", {
      ...source, broker_account: 1120, income_account: 8330,
    }, books);
    const { payload } = await booking.run({ dry_run: true });
    expect(payload).toMatchObject({ category: "lightyear_start_missing" });
    expect(payload.plan_handle).toBeUndefined();
    expect(booking.create).not.toHaveBeenCalled();
  });

  it("holds unexplained order or conversion tax and pending prior orders", () => {
    const taxed = { ...conversion, details: { ...conversion.details, taxAmount: amount(1) } };
    expect(parseActivity(activity([fill("USD"), taxed], "USD"))).toBeUndefined();
    expect(parseActivity(activity([{ ...fill(), details: { ...fill().details, taxAmount: amount(1) } }]))).toBeUndefined();
    const pending = { ...fill(), state:"PENDING", time:"2026-01-30T00:00:00Z", details:{} };
    expect(parseActivity(activity([pending, fill()]))).toBeUndefined();
  });

  it("accepts an order on exactly half a cent, but no larger difference", () => {
    const order = (value: number) => ({ ...fill(), amount: amount(-value), details: { ...fill().details, filledQuantity: 737,
      averagePrice: amount(3.775), valueExcludingFees: amount(value), totalCostOrProceeds: amount(value), fees: {} } });
    expect(parseActivity(activity([order(2782.18)]))).toBeDefined(); // 2782.175
    expect(parseActivity(activity([order(2782.17)]))).toBeDefined();
    expect(parseActivity(activity([order(2782.19)]))).toBeUndefined();
  });

  it.each(["CANCELLED", "REJECTED", "EXPIRED"])("ignores only unfilled %s orders", state => {
    const canceled = (details: unknown) => ({ ...fill(), state, amount: undefined, details });
    for (const details of [{}, { filledQuantity: 0, fees: { commission: amount(0) }, conversions: [] }]) {
      expect(parseActivity(activity([fill(), canceled(details)]))?.evidence.ignored_unfilled).toBe(1);
    }
    for (const details of [{ filledQuantity: "1" }, { filledQuantity: -1 }, { fillTime: time },
        { fees: { commission: amount(0.01) } }, { conversions: [{}] }, { totalCostOrProceeds: amount(5) }]) {
      expect(parseActivity(activity([fill(), canceled(details)]))).toBeUndefined();
    }
    expect(parseActivity(activity([fill(), { ...canceled({ filledQuantity: 1 }), time: "2026-01-30T12:00:00Z" }]))).toBeUndefined();
  });

  it.each(["INVESTMENT_PLAN_ORDER", "ORDER_DRAFT"])("checks %s children before ignoring cancellations and requires exact parent cents", type => {
    const plan = { ...fill(), type, details: { orders: [fill()] } };
    expect(parseActivity(activity([plan]))?.rows).toHaveLength(1);
    const withChild = (value?: ReturnType<typeof amount>) =>
      parseActivity(activity([{ ...plan, details: { orders: [{ ...fill(), amount: value }] } }]));
    expect(withChild()?.rows).toHaveLength(1);
    for (const value of [amount(-102), amount(101), amount(0), amount(-101, "USD"), amount(-101.004)]) {
      expect(withChild(value)).toBeUndefined();
    }
    for (const value of [-101.004, -101.005, -101.01]) {
      expect(parseActivity(activity([{ ...plan, amount: amount(value) }]))).toBeUndefined();
    }
    for (const state of ["CANCELLED", "REJECTED", "EXPIRED"]) {
      const cancelled = { ...plan, state, amount: undefined };
      expect(parseActivity(activity([fill(), cancelled]))).toBeUndefined();
      const mixed = (value?: number) => parseActivity(activity([{ ...plan, details: {
        orders: [fill(), { state, instrumentId: "asset", amount: value === undefined ? undefined : amount(value), details: { filledQuantity: 0 } }],
      } }]));
      expect(mixed()?.evidence.ignored_unfilled).toBe(1);
      expect(mixed(0)?.evidence.ignored_unfilled).toBe(1);
      expect(mixed(-1)).toBeUndefined();
      expect(mixed(1)).toBeUndefined();
      const unfilled = (fee: number) => ({ ...cancelled, details: {
        orders: [{ state, details: { filledQuantity: 0, fees: { commission: amount(fee) } } }],
      } });
      expect(parseActivity(activity([fill(), unfilled(0)]))?.evidence.ignored_unfilled).toBe(1);
      expect(parseActivity(activity([fill(), unfilled(0.01)]))).toBeUndefined();
    }
  });

  it.each(["SAVINGS_DEPOSIT", "SAVINGS_WITHDRAWAL"])("recognises unfilled cancelled %s sweeps", type => {
    const sweep = { ...fill(), type, state: "CANCELLED", amount: undefined,
      details: { filledQuantity: 0, fees: {}, conversions: [] } };
    expect(parseActivity(activity([sweep, fill()]))?.evidence.ignored_unfilled).toBe(1);
    expect(parseActivity(activity([{ ...sweep, details: { filledQuantity: 1 } }, fill()]))).toBeUndefined();
  });

  it.each(["SAVINGS_DEPOSIT", "SAVINGS_WITHDRAWAL"])("uses %s execution month and rechecks it on execute", async type => {
    const buy = type === "SAVINGS_DEPOSIT";
    const usd = (n: number) => amount(n, "USD");
    const input = (fillTime: string) => {
      const sweep = { ...fill(), instrumentId: "sweep", type, time: "2026-01-30T12:00:00Z",
        amount: usd(buy ? -80 : 80), details: { side: buy ? "BUY" : "SELL", filledQuantity: 80,
          averagePrice: usd(1), totalCostOrProceeds: usd(80), valueExcludingFees: usd(80), fees: {}, conversions: [], fillTime } };
      const data = activity([sweep, fill()]);
      Object.assign(data.pages[0]!.response.instruments, {
        sweep: { type: "FUND", currency: "USD", symbol: "ICSUSSDP", isin: "IE00B44QSF52" },
      });
      return data;
    };
    const tool = trades();
    const prev = await tool.run({ mcp_activity: input("2026-01-31T12:00:00Z") });
    expect(prev.payload.plan_handle).toBeDefined();
    const mcp_activity = input(time);
    expect(parseActivity(mcp_activity)?.evidence).toMatchObject({ outside_month: 0, eligible_for_mixed_draft: true });
    expect(parseActivity(input("2026-03-03T11:00:00Z"))).toBeUndefined();
    expect((await tool.run({ mcp_activity, dry_run: false, plan_handle: prev.payload.plan_handle })).result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it.each(["2026-02-28T02:00:00Z", "2026-02-28T14:00:00Z"])("books a purchase with the conversion of its day before it, at %s", async when => {
    const mcp_activity = activity([fill("USD"), { ...conversion, time: when }], "USD");
    expect(parseActivity(mcp_activity)?.evidence.eligible_for_mixed_draft).toBe(true);
    expect((await trades().run({ mcp_activity })).payload.plan_handle).toBeDefined();
  });

  it("checks order chronology before excluding rows outside the execution month", async () => {
    const tool = trades();
    for (const fillTime of ["2026-01-31T12:00:00Z", "2026-03-03T12:00:00Z"]) {
      const bad = { ...fill(), details: { ...fill().details, fillTime } };
      expect((await tool.run({ mcp_activity: activity([fill(), bad]) })).payload.plan_handle).toBeUndefined();
    }
    const valid = { ...fill(), time: "2026-01-31T12:00:00Z" };
    expect(parseActivity(activity([valid]))?.evidence.trade_count).toBe(1);
  });

  it.each(["EUR","USD"])("books only the reconciled %s month once, including a late settlement",async ccy => {
    const tool = trades();
    const mcp_activity = activity(ccy === "EUR" ? [fill()] : [fill("USD"),conversion],ccy);
    const {dry, exec} = await tool.book({mcp_activity});
    expect(dry.payload.plan_handle, JSON.stringify(dry.payload)).toBeDefined();
    expect(exec.payload.month,JSON.stringify(exec.payload)).toMatchObject({month:"2026-02",journal_id:9001});
    expect(exec.payload.cost_basis?.closing_lots[0]?.carrying_cents).toBe(ccy === "EUR" ? 10100 : 8998 + 20); // The exchange of the same second cost 0.20 EUR.
    const again = await tool.book({mcp_activity});
    expect(again.dry.payload.new_entries).toBe(0);
    expect(again.exec.payload.created).toBe(0);
    expect(tool.created).toHaveLength(1);
  });

  it("names booked_through after today UTC as the failing check", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const late = { ...activity(), booked_through: tomorrow };
    expect(parseActivity(late)).toBeUndefined();
    expect(activityFailure(late)).toEqual({
      code: "booked_through_after_today_utc",
      reason: `booked_through ${tomorrow} is after today's UTC date ${today}; Lightyear dates are UTC.`,
    });
    expect(activityFailure(activity())).toBeUndefined();
    const parser = setupPoolTool<Record<string, unknown>>("parse_lightyear_statement", { file_path: undefined });
    const result = await parser.run({ mcp_activity: late });
    expect(result.payload).toMatchObject({ code: "booked_through_after_today_utc" });
    expect(String(result.payload.error)).toContain(`booked_through ${tomorrow} is after today's UTC date ${today}`);
  });

  it("names a booked_through before the month end as month_not_closed, readable from month end and bookable after settlement (F1, F5)", async () => {
    const open = { ...activity(), booked_through: "2026-02-27" };
    expect(parseActivity(open)).toBeUndefined();
    expect(activityFailure(open)).toEqual({
      code: "month_not_closed",
      reason: "booked_through 2026-02-27 is before the month end 2026-02-28. A month can be read only once it has ended: readable from 2026-02-28, bookable from 2026-03-07 UTC (allow for late settlements). For a part of a month use from/through instead of month.",
    });
    const parser = setupPoolTool<Record<string, unknown>>("parse_lightyear_statement", { file_path: undefined });
    const result = await parser.run({ mcp_activity: open });
    expect(result.payload).toMatchObject({ code: "month_not_closed" });
    expect(String(result.payload.error)).toContain("readable from 2026-02-28, bookable from 2026-03-07");
  });

  it("rejects missing pages, inconsistent money, unsupported movements, repeats and file mixing", async () => {
    const tool = trades();
    const broken = activity();
    broken.pages[0]!.response.hasMore = true;
    for (const candidate of [broken,activity([fill(),fill()]),activity([{...fill(), amount:amount(-99)}]),
        activity([{...fill(),type:"STOCK_TRANSFER"}]),activity([{...fill(),state:"PENDING"}]),
        {...activity(),booked_through:"2026-02-28"},{...activity(),reconciled:undefined}]) {
      expect((await tool.run({mcp_activity:candidate})).payload.plan_handle).toBeUndefined();
    }
    expect((await tool.run({mcp_activity:activity(),file_path:"/tmp/anything.csv"})).payload.plan_handle).toBeUndefined();
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("does not issue a plan from an apparently complete month without later settlement coverage", async () => {
    const mcp_activity = { ...activity([{ ...fill(), bookedTime: time }]), booked_through: "2026-02-28" };
    expect(parseActivity(mcp_activity)?.evidence.eligible_for_mixed_draft).toBe(false);
    expect((await trades().run({mcp_activity})).payload.plan_handle).toBeUndefined();
  });

  it("binds the source account and all economic inputs to approval",async () => {
    const tool = trades();
    const dry = await tool.run({mcp_activity:activity()});
    expect(dry.payload.plan_handle).toBeDefined();
    const result = await tool.run({dry_run:false, plan_handle:dry.payload.plan_handle, mcp_activity:{...activity(),account_id:"other"}});
    expect(result.result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });
});
