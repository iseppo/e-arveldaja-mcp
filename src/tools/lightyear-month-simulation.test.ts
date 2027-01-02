import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, type Twin } from "../__fixtures__/lightyear-twin.js";
import { accountFacts } from "../lightyear/account-facts.js";
import { baseNumber, withDigest } from "../lightyear/numbers.js";
import type { LightyearMonthSimulationPayload } from "./lightyear-investments.js";

const today = "2026-10-31";
const args = {
  lightyear_account: "TESTACCT1", as_of: "2026-09-30", method: "fifo", reporting_method: "efs_fair_value",
  lots: [{ reference: "A", acquired_on: "2026-09-01", quantity: "3", isin: "DE0007164600", carrying_cents: 15000 }],
  usd_cents: 10000, usd_carrying_eur_cents: 8000, accounts: {
    broker_account: 1120, investment_account: 1550, income_account: 8330, interest_account: 8400, fund_distribution_account: 8320,
    reward_account: 8330, tax_account: 8610, trade_fee_account: 8335, distribution_fee_account: 8610, gain_account: 8330, loss_account: 8335, fx_account: 8500,
  },
};
const sale = twinOrder("2026-10-08T10:00:00Z", "Sell", "SAP", 2, 70);
const income = twinIncome("2026-10-29T11:00:00Z", "Dividend", "USD", 10, 2);
const input = (twins: Twin[] = [sale, income]) => ({
  account_id: "acct-example", booked_through: today, from: "2026-10-01", through: "2026-10-30", pages: twinPages(twins),
});
const summary = () => setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary",
  { file_path: undefined, simulate_month: args, mcp_activity: input() }, { fetch: rateFetch("1.25") });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(today + "T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("Lightyear month simulation", () => {
  it("replays FIFO and held USD income without reconciliation, start, plan, writes or saved facts", async () => {
    const tool = summary(), before = tool.store.read();
    const { payload } = await tool.run();
    expect(payload).toMatchObject({
      status: "simulation_only", provisional: true, complete_through: "2026-10-24", review_count: 0,
      simulated_close: { usd_cents: 10800, usd_carrying_eur_cents: 8640, lot_count: 1,
        holdings: [{ isin: "DE0007164600", quantity: "1", carrying_cents: 5000 }] },
    });
    expect(payload.movements).toEqual(expect.arrayContaining([
      expect.objectContaining({ coverage: "open", settlement: "settled", simulated_postings: expect.arrayContaining([
        { accounts_id: 8330, type: "C", amount_cents: 4000, accounts_dimensions_id: null },
      ]) }),
      expect.objectContaining({ coverage: "open", settlement: "held", complete_from: "2026-11-05" }),
    ]));
    expect(payload).not.toHaveProperty("plan_handle");
    expect(tool.create).not.toHaveBeenCalled();
    expect(tool.store.read()).toEqual(before);
  });

  it("follows a recorded change of the treatment of purchase fees, and says when it is another one than given", async () => {
    const tool = setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary", { file_path: undefined,
      simulate_month: { ...args, lots: [] }, mcp_activity: input(["06", "12"].map(day => twinOrder(`2026-10-${day}T10:00:00Z`, "Buy", "SAP", 1, 70, 1))) },
    { fetch: rateFetch("1.25") });
    accountFacts.replace([poolOpening(10000, 8000, "1.25", args.as_of), { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null, kind: "fee_method", periods: [
      { method: "efs_fair_value", from: "2026-10-01" }, { method: "efs_micro_abridged_cost", from: "2026-10-10", changed_from: "efs_fair_value", reason: "Abridged report" }] }]);
    const carrying = (payload: LightyearMonthSimulationPayload) => ("simulated_close" in payload ? payload.simulated_close?.holdings[0]?.carrying_cents : undefined);
    const micro = (await tool.run({ simulate_month: { ...args, lots: [], reporting_method: "efs_micro_abridged_cost" } })).payload;
    expect([carrying(micro), micro.note], JSON.stringify(micro)).toEqual([14100, expect.not.stringContaining("The saved choice")]);
    const fair = (await tool.run()).payload;
    accountFacts.replace([]);
    expect([carrying(fair), fair.note]).toEqual([14000, expect.stringContaining("The saved choice for purchase fees is efs_micro_abridged_cost")]);
  });

  it.each([["nothing", undefined, 8110, {}], ["the cost", 1550, 8110, { matches: 2 }], ["expenses", 8335, 8080, { matches: 2 }]] as const)("keeps the exchange fee of a dollar purchase where the books have it: %s", async (_, account, carrying_cents, entries) => {
    const day = "2026-10-08", reporting_method = "efs_micro_abridged_cost", twins = [twinConversion(day + "T10:00:00Z", "EUR", 81.1, 101, 0.3), twinOrder(day + "T10:00:01.5Z", "Buy", "AMD", 1, 100, 1)];
    const book = setupPoolTool("book_lightyear_trades", { file_path: undefined, lightyear_account: args.lightyear_account, investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500, reporting_method },
      { pool: [poolOpening(0, 0, "1.25", args.as_of)], fetch: rateFetch("1.25") });
    await book.book({ mcp_activity: { ...input(twins), read_from: "2026-09-15", reconciled: true } });
    expect(book.created.map(j => j.postings!.map(p => [p.accounts_id, p.type, p.amount]))).toEqual([[[1550, "D", 0.3], [1120, "C", 0.3]], [[1550, "D", 80.8], [1120, "C", 80.8]]]);
    const tool = summary();
    if (account) for (const journal of book.ledger.values()) {
      const postings = journal.postings!.map(p => p.amount === 0.3 && p.type === "D" ? { ...p, accounts_id: account } : p);
      tool.ledger.set(journal.id!, { ...journal, postings, registered: true, operation_type: journal.operation_type ?? "ENTRY", document_number: journal.document_number && withDigest(baseNumber(journal.document_number), journal.effective_date, postings, () => true) });
    }
    const closing = { date: "2026-10-20", account_id: "acct-example", cash: [{ currency: "EUR", amount: 18.9 }, { currency: "USD", amount: 0 }], holdings: [{ isin: "US0079031078", quantity: "1" }], savings: [] };
    const { payload } = await tool.run({ mcp_activity: { ...input(twins), through: "2026-10-20", read_from: "2026-09-15" }, simulate_month: { ...args, lots: [], usd_cents: 0, usd_carrying_eur_cents: 0, reporting_method, ...(account ? { closing } : {}) } });
    if (account) expect(payload.reconciliation, JSON.stringify(payload.reconciliation)).toMatchObject({ investment_balance: { status: "matches" } });
    expect(payload, JSON.stringify(payload)).toMatchObject({ review_count: 0, simulated_close: { usd_cents: 0, holdings: [{ isin: "US0079031078", quantity: "1", carrying_cents }] }, reconciliation: { entries } });
  });

  it.each([["the given account", 1390, 1390, "booked"], ["a usual account", 1390, 1550, "booked"], ["another asset account", 1550, 1390, "disputed"], ["expenses", 1390, 8335, "disputed"]] as const)(
    "takes an exact old purchase for booked with its shares on an investment account, and otherwise asks: %s", async (_, investment_account, account, state) => {
      const tool = summary(), buy = twinOrder("2026-10-08T10:00:00Z", "Buy", "SAP", 1, 100);
      tool.ledger.set(5, { ...hand(5, "2026-10-08", posting(1120, -100), posting(account, 100)), title: "Lightyear Buy: 1.000000 SAP", document_number: "OR-ABCDEFGHI1" });
      const { payload } = await tool.run({ mcp_activity: input([buy]), simulate_month: { ...args, accounts: { ...args.accounts, investment_account } } });
      expect(payload.movements?.find(m => m.kind === "trade"), JSON.stringify(payload)).toMatchObject({ coverage: state, journal_ids: [5] });
    });

  it("refreshes ledger coverage without double-counting existing journals in the simulation", async () => {
    const tool = summary(), first = await tool.run();
    tool.ledger.set(5, hand(5, "2026-10-08", posting(1120, 140), posting(1550, -100), posting(8330, -40)));
    const { payload } = await tool.run();
    expect(payload.movements.find(m => m.kind === "trade")).toMatchObject({ coverage: "disputed", journal_ids: [5] });
    expect(payload.comparison_id).not.toBe(first.payload.comparison_id);
    if (!("simulated_close" in first.payload)) throw new Error("Initial simulation failed");
    expect(payload).toMatchObject({ simulated_close: first.payload.simulated_close });
    expect(tool.api.journals.listAllWithPostings).toHaveBeenLastCalledWith(undefined, { fresh: true });
  });

  it("keeps EUR left at zero USD apart from the cost of new USD, as the bookings do", async () => {
    // EUR 90 is held for 100 USD, EUR 10 of it from an earlier position. A purchase of 100 USD costs EUR 80.
    const day = "2026-10-08", opening = { ...args, lots: [], usd_cents: 10000, usd_carrying_eur_cents: 9000, usd_residual_eur_cents: 1000 };
    const run = async (simulate_month: object, twins: Twin[]) => (await summary().run({ simulate_month, mcp_activity: input(twins) })).payload;
    const buy = twinOrder(day + "T10:00:00Z", "Buy", "AMD", 1, 100), bought = await run(opening, [buy]);
    const lines = (payload: LightyearMonthSimulationPayload) => payload.movements[0]?.simulated_postings?.map(p => [p.accounts_id, p.type, p.amount_cents]);
    expect(lines(bought), JSON.stringify(bought)).toEqual([[1120, "C", 8000], [1550, "D", 8000]]);
    expect(bought).toMatchObject({ simulated_close: { usd_cents: 0, usd_carrying_eur_cents: 1000, usd_residual_eur_cents: 1000 } });
    // That closing balance opens the next simulation, and new USD keeps a cost of its own.
    const income = twinIncome(day + "T09:00:00Z", "Dividend", "USD", 100);
    const next = await run({ ...opening, usd_cents: 0, usd_carrying_eur_cents: 1000 }, [income]);
    expect(next, JSON.stringify(next)).toMatchObject({ simulated_close: { usd_cents: 10000, usd_carrying_eur_cents: 9000, usd_residual_eur_cents: 1000 } });
    const loss = await run({ ...opening, usd_cents: 0, usd_carrying_eur_cents: -100, usd_residual_eur_cents: -100 }, [income]);
    expect(loss, JSON.stringify(loss)).toMatchObject({ simulated_close: { usd_carrying_eur_cents: 7900, usd_residual_eur_cents: -100 } });
    for (const wrong of [{ usd_residual_eur_cents: 9001 }, { usd_cents: 0, usd_residual_eur_cents: 1000 }])
      expect(await run({ ...opening, ...wrong }, [buy])).toMatchObject({ category: "lightyear_simulation_refused" });
  });

  it("names USD movements and conversions of the period before that settle in this one", async () => {
    const late = (twin: Twin) => { twin.item.bookedTime = "2026-10-02T10:00:00Z"; return twin; };
    const { payload } = await summary().run({ mcp_activity: input([sale, late(twinOrder("2026-09-30T10:00:00Z", "Buy", "AMD", 1, 100)),
      late(twinIncome("2026-09-30T11:00:00Z", "Dividend", "USD", 30)), late(twinConversion("2026-09-30T12:00:00Z", "EUR", 80, 100))]) });
    expect(payload, JSON.stringify(payload)).toMatchObject({ movement_count: 1, opening_settlements: { count: 3 } });
  });

  it("identifies a previously booked receipt, including an unregistered draft", async () => {
    const receipt = twinIncome("2026-10-05T10:00:00Z", "Dividend", "EUR", 10);
    const activity = { ...input([receipt]), read_from: "2026-09-15" };
    const book = setupPoolTool("book_lightyear_distributions", { file_path: undefined, lightyear_account: args.lightyear_account,
      broker_account: 1120, income_account: 8330 }, { pool: [poolOpening(0, 0, "1", args.as_of)] });
    await book.book({ mcp_activity: { ...activity, reconciled: true } });
    expect(book.created).toHaveLength(1);
    const tool = summary();
    tool.ledger.set(9001, book.ledger.get(9001)!);
    const { payload } = await tool.run({ mcp_activity: activity });
    expect(payload.movements).toMatchObject([{ coverage: "booked", journal_ids: [9001], draft_journal_ids: [9001] }]);
    tool.ledger.get(9001)!.registered = true;
    const registered = await tool.run({ mcp_activity: activity });
    expect(registered.payload.comparison_id).not.toBe(payload.comparison_id);
    expect(registered.payload.movements[0]).not.toHaveProperty("draft_journal_ids");
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("counts a conversion once, excludes recent savings and transfers and retains untouched lots", async () => {
    const { payload } = await summary().run({ mcp_activity: input([
      twinOrder("2026-10-28T10:00:00Z", "Buy", "BRICEKSP", 100, 1),
      twinConversion("2026-10-26T10:00:00Z", "EUR", 100, 125),
      twinDeposit("2026-10-25T10:00:00Z", 200),
    ]) });
    expect(payload.movements).toHaveLength(3);
    expect(payload.movements).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "savings", settlement: "excluded" }),
      expect.objectContaining({ kind: "Deposit", settlement: "excluded" }),
      expect.objectContaining({ kind: "conversion", settlement: "held", complete_from: "2026-11-02" }),
    ]));
    expect(payload).toMatchObject({ simulated_close: { usd_cents: 22500, holdings: [{ quantity: "3", carrying_cents: 15000 }] } });
  });

  it("paginates consistently and excludes bank transfers from simulated postings", async () => {
    const tool = summary(), mcp_activity = input(Array.from({ length: 10 }, (_, n) => twinDeposit(`2026-10-1${n}T10:00:00Z`, 5)));
    const first = await tool.run({ mcp_activity });
    expect(first.payload.activity_ref).toMatch(/^LYA-/);
    const second = await tool.run({ mcp_activity: { activity_ref: first.payload.activity_ref }, simulate_month: { ...args, page: 2 } });
    expect(second.payload.reused_activity).toBe(true);
    expect(second.payload).toMatchObject({ comparison_id: first.payload.comparison_id, page: 2, pages: 2, movement_count: 10 });
    expect(second.payload.movements).toHaveLength(2);
    for (const m of second.payload.movements) expect(m).not.toHaveProperty("simulated_postings");
  });

  it("explains a USD transfer whose carrying amount is unknown", async () => {
    const { payload } = await summary().run({ mcp_activity: input([twinDeposit("2026-10-12T10:00:00Z", 5, "USD")]) });
    expect(payload).toMatchObject({ close_unavailable: true, close_issue: { code: expect.any(String), message: expect.any(String) } });
    expect(payload).not.toHaveProperty("simulated_close");
  });

  it("withholds the closing positions on insufficient holdings", async () => {
    const { payload } = await summary().run({ simulate_month: { ...args, lots: [] } });
    expect(payload.review_count).toBeGreaterThan(0);
    expect(payload).not.toHaveProperty("simulated_close");
  });

  it("never treats indistinguishable sales as a single successful sale", async () => {
    const { payload } = await summary().run({ mcp_activity: input([sale, sale]) });
    expect(payload).not.toHaveProperty("simulated_close");
    expect(payload.review_count).toBeGreaterThan(0);
  });

  it("fully settles a closed month and aggregates fractional opening lots exactly", async () => {
    const lots = ["0.000000001", "0.999999999"].map((quantity, i) => ({ ...args.lots[0], reference: "A" + i, quantity }));
    const { payload } = await summary().run({
      mcp_activity: { account_id: "acct-example", booked_through: today, month: "2026-09", pages: twinPages([]) },
      simulate_month: { ...args, as_of: "2026-08-31", lots: lots.map(lot => ({ ...lot, acquired_on: "2026-08-01" })) },
    });
    expect(payload).toMatchObject({ provisional: false, simulated_close: { lot_count: 2, holdings: [{ quantity: "1", carrying_cents: 30000 }] } });
  });

  it.each([
    { simulate_month: { ...args, as_of: "2026-09-29" } },
    { simulate_month: { ...args, lots: [...args.lots, ...args.lots] } },
    { simulate_month: { ...args, usd_cents: 0 } },
    { simulate_month: { ...args, accounts: { ...args.accounts, investment_account: 1120 } } },
    { mcp_activity: { ...input(), from: "2026-09-30" } },
    { mcp_activity: { account_id: "acct-example", month: "2026-09", booked_through: "2026-10-10", pages: twinPages([]) },
      simulate_month: { ...args, as_of: "2026-08-31", lots: [] } },
    { compare_cost_methods: {} },
    { mcp_activity: undefined },
  ])("refuses ambiguous or inconsistent inputs before accessing journals %#", async overrides => {
    const tool = summary();
    expect((await tool.run(overrides)).payload).toMatchObject({ category: "lightyear_simulation_refused" });
    expect(tool.api.journals.listAllWithPostings).not.toHaveBeenCalled();
  });
});
