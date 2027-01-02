import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import { BANK_JOURNAL, poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, type Twin } from "../__fixtures__/lightyear-twin.js";
import { accountFacts, factsOf, type StartFact } from "../lightyear/account-facts.js";
import { bindClosedLots, closedActivityDigest } from "../lightyear/closed-period.js";
import { lotsDigest } from "../lightyear/cost-basis.js";
import { savePeriods } from "../lightyear/cost-method-periods.js";
import { reviewedLedgerDigest } from "../lightyear/coverage.js";
import { parseActivity, type ActivityInput } from "../lightyear/mcp-activity.js";
import { monthReference } from "../lightyear/movement-key.js";
import { baseNumber, withDigest } from "../lightyear/numbers.js";
import { positionsDigest } from "../lightyear/positions.js";
import type { Journal } from "../types/api.js";
import type { LightyearMonthSimulationPayload, LightyearTradesPayload } from "./lightyear-investments.js";

const today = "2026-10-31", through = "2026-10-20", account_id = "acct-example", isin = "DE0007164600";
const accounts = {
  broker_account: 1120, investment_account: 1550, income_account: 8320, interest_account: 8400, fund_distribution_account: 8320,
  reward_account: 8330, tax_account: 8610, trade_fee_account: 8335, distribution_fee_account: 8610, gain_account: 8330, loss_account: 8335, fx_account: 8500,
};
const history = [
  twinDeposit("2026-03-01T10:00:00Z", 500),
  twinConversion("2026-03-02T10:00:00Z", "EUR", 100, 125),
  twinOrder("2026-03-03T10:00:00Z", "Buy", "SAP", 1, 10),
  twinOrder("2026-03-04T10:00:00Z", "Buy", "SAP", 1, 30),
  twinOrder("2026-03-05T10:00:00Z", "Buy", "BRICEKSP", 50, 1),
  twinOrder("2026-03-06T10:00:00Z", "Buy", "ICSUSSDP", 25, 1),
];
const sale = twinOrder("2026-10-06T10:00:00Z", "Sell", "SAP", 1, 60, 1);
const income = twinIncome("2026-10-07T10:00:00Z", "Dividend", "USD", 12.5, 2.5);
const activity = (period: Twin[] = [sale, income], prior: Twin[] = history) => ({
  account_id, from: "2026-10-01", through, read_from: "2020-01-01", booked_through: today,
  pages: twinPages([...prior, ...period]).map(({ page, response }) => ({ page, response: {
    ...response, instruments: { ...response.instruments, BRICEKSP: { ...response.instruments.BRICEKSP, type: "MUTUAL_FUND" },
      ICSUSSDP: { ...response.instruments.ICSUSSDP, type: "MUTUAL_FUND" } },
  } })),
});
const cash = (eur: number, usd: number) => [{ currency: "EUR", amount: eur }, { currency: "USD", amount: usd }];
const closing = {
  date: through, account_id, cash: cash(369, 110), holdings: [{ isin, quantity: "1.000000000" }],
  savings: [{ currency: "EUR", amount: 50, instrumentId: "BRICEKSP" }, { currency: "USD", amount: 25, instrumentId: "ICSUSSDP" }],
};
const args = {
  lightyear_account: "TESTACCT1", as_of: "2026-09-30", method: "fifo", reporting_method: "efs_fair_value", accounts,
  usd_cents: 12500, usd_carrying_eur_cents: 10000, closing,
  lots: [1000, 3000].map((carrying_cents, i) => ({ isin, reference: "A" + i, acquired_on: "2026-03-0" + (3 + i), quantity: "1", carrying_cents })),
};
// A reviewed cutoff requires zero USD in both cash and savings.
const reviewedHistory = [...history, twinOrder("2026-03-07T10:00:00Z", "Sell", "ICSUSSDP", 25, 1),
  twinConversion("2026-03-08T10:00:00Z", "USD", 125, 100)];
const reviewedActivity = (period?: Twin[]) => activity(period, reviewedHistory);
const reviewedArgs = { ...args, usd_cents: 0, usd_carrying_eur_cents: 0,
  closing: { ...closing, cash: cash(469, 10), savings: closing.savings.slice(0, 1) } };
const posted = (journal: Journal, reference: string) => ({
  ...journal, document_number: withDigest("LY:" + reference, journal.effective_date, journal.postings, () => true),
});
const saleKey = "OR-20261006T100000-SELL-EUR-SAP-1";
const firstSale = (cost = 10, date = "2026-10-06") => posted(hand(2, date, posting(1120, 59), posting(8335, 1), posting(1550, -cost), posting(8330, cost - 60)), saleKey);
const opening = hand(1, "2026-03-31", posting(1120, 460), posting(1550, 40), posting(1020, -500));
const receipt = posted(hand(3, "2026-10-07", posting(1120, 8), posting(8610, 2), posting(8320, -10)), "IN-20261007T100000-DIVIDEND-USD-AMD");
const outside = { ...hand(4, "2026-03-10", posting(1550, 40), posting(1020, -40, 71)), operation_type: "TRANSACTION" };
const disposal = { ...hand(5, "2026-10-12", posting(1550, -40), posting(1020, 44, 71), posting(8330, -4)), operation_type: "TRANSACTION" };
const secondSale = twinOrder("2026-10-09T10:00:00Z", "Sell", "SAP", 1, 60, 1);
const saleGroup = posted({ ...hand(2, "2026-10-31", posting(1120, 118), posting(8335, 2), posting(1550, -40), posting(8330, -80)),
  title: "Lightyear 2026-10 trades (2) efs_fair_value 798c56f3b03b8959046c7548 (FIFO)" },
  monthReference("TESTACCT1", "2026-10", [saleKey, "OR-20261009T100000-SELL-EUR-SAP-1"]));

async function reviewedOpening({ ledger, api }: Pick<PoolToolEnv<unknown>, "ledger" | "api">, input: ActivityInput = reviewedActivity(), asOf = args.as_of) {
  const roles = { chart: await api.readonly.getAccounts(), dimensions: await api.readonly.getAccountDimensions(), banks: new Set(["1020/71"]) };
  const start = poolOpening(0, 0, "1.25", asOf), parsed = parseActivity(input)!;
  start.supporting = [1];
  start.last_journal_id = 4;
  const review: NonNullable<StartFact["historical_review"]> = {
    account_digest: parsed.evidence.account_digest, review_id: "a".repeat(64), as_of: asOf, reporting_method: "efs_fair_value", links: [],
    ledger_sha256: "", positions_sha256: positionsDigest(args.lots, "fifo"), investment_account: 1550, investment_dimension_id: null,
    closed_period: { activity_sha256: closedActivityDigest(parsed, input, asOf), allocation_sha256: "c".repeat(64),
      opening_lots_sha256: lotsDigest(args.lots), unrelated_cents: ledger.has(4) ? 4000 : 0, unrelated_journal_ids: ledger.has(4) ? [4] : [] },
  };
  review.ledger_sha256 = reviewedLedgerDigest([...ledger.values()], start, asOf, review);
  start.historical_review = review;
  accountFacts.upsert([start, bindClosedLots(start, { kind: "lots", lightyear_account: start.lightyear_account,
    broker_account: start.broker_account, broker_dimension_id: null, as_of: asOf, method: "fifo", reconciliation_id: "OCT", lots: args.lots },
    [...ledger.values()], review.closed_period!.activity_sha256, roles)]);
  savePeriods([{ method: "fifo", from: null }], new Date().toISOString());
  return roles;
}

function summary(journals: Journal[] = [opening, firstSale(), receipt], defaults = { simulate_month: args, mcp_activity: activity() }) {
  const tool = setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary",
    { file_path: undefined, ...defaults }, { journals, fetch: rateFetch("1.25") });
  return { ...tool, async run(overrides: Record<string, unknown> = {}) {
    const before = tool.store.read();
    const { payload } = await tool.run(overrides);
    expect(tool.create).not.toHaveBeenCalled();
    expect(tool.store.read()).toEqual(before);
    expect(payload).not.toHaveProperty("plan_handle");
    return payload;
  } };
}
const reviewedSummary = (journals: Journal[]) => summary(journals, { simulate_month: reviewedArgs, mcp_activity: reviewedActivity() });
beforeEach(() => {
  freshBooks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(today + "T12:00:00Z"));
});
afterEach(forgetBooks);

describe("Lightyear annual reconciliation", () => {
  const as_of = "2025-12-31", date = "2026-12-31";
  const prior = [twinDeposit("2025-12-01T10:00:00Z", 500),
    twinConversion("2025-12-02T10:00:00Z", "EUR", 100, 125),
    twinOrder("2025-12-03T10:00:00Z", "Buy", "SAP", 1, 10),
    twinOrder("2025-12-04T10:00:00Z", "Buy", "SAP", 1, 30)];
  const simulate_year = { ...args, as_of, lots: args.lots.map(lot => ({ ...lot, acquired_on: "2025-12-0" + (lot.reference === "A0" ? 3 : 4) })),
    closing: { account_id, date, cash: cash(478, 135), holdings: [], savings: [] } };
  const mcp_activity = { ...activity([sale, secondSale, income], prior), from: "2026-01-01", through: date, booked_through: "2027-01-12" };
  const withChart = (j: Journal) => ({ ...j,
    document_number: withDigest(baseNumber(j.document_number!), j.effective_date, j.postings, id => id < 2000) });
  const annual = async () => {
    vi.setSystemTime(new Date(mcp_activity.booked_through + "T12:00:00Z"));
    const tool = setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary",
      { file_path: undefined, simulate_year, mcp_activity }, { fetch: rateFetch("1.25"), journals: [
        { ...opening, effective_date: as_of }, withChart(saleGroup), withChart(receipt),
      ] });
    for (const account of await tool.api.readonly.getAccounts()) {
      if (!account.account_type_est) account.account_type_est = account.id < 2000 ? "Varad"
        : [8335, 8610].includes(account.id) ? "Kulud" : "Tulud";
    }
    return tool;
  };
  it("reconciles an October group, gross income and shared expense roles once across the year", async () => {
    const tool = await annual(), before = tool.store.read();
    const { payload } = await tool.run();
    expect(payload).toMatchObject({ financial_year: { source: "calendar" }, reconciliation: {
      status: "matches", entries: { matches: 3 }, investment_balance: { registered_cents: 0 }, broker_balance: { registered_cents: 58600 },
      financial_result: { status: "matches", expected_net_cents: 8600, registered_net_cents: 8600, difference_cents: 0,
        accounts: expect.arrayContaining([expect.objectContaining({ accounts_id: 8320, registered: { credit_cents: 1000, debit_cents: 0 } })]) },
    } });
    expect(tool.create).not.toHaveBeenCalled();
    expect(tool.store.read()).toEqual(before);
    expect(payload).not.toHaveProperty("plan_handle");
    tool.ledger.set(3, { ...withChart(receipt), registered: false });
    expect((await tool.run()).payload.reconciliation).toMatchObject({ status: "needs_review",
      financial_result: { status: "needs_review", registered_net_cents: 7800, difference_cents: -800 } });
  });
  it("keeps a tax receivable out of net income and refuses to net an asset used as income", async () => {
    const tool = await annual(), tax_account = 1390;
    tool.ledger.set(3, withChart(posted(hand(3, "2026-10-07", posting(1120, 8), posting(tax_account, 2), posting(8320, -10)),
      "IN-20261007T100000-DIVIDEND-USD-AMD")));
    const options = { ...simulate_year, accounts: { ...accounts, tax_account } };
    const { payload } = await tool.run({ simulate_year: options });
    expect(payload.reconciliation.financial_result).toMatchObject({
      status: "matches", expected_net_cents: 8800, registered_net_cents: 8800, difference_cents: 0,
      accounts: expect.arrayContaining([expect.objectContaining({ accounts_id: tax_account, profit_and_loss: false,
        registered: { credit_cents: 0, debit_cents: 200 } })]),
    });
    for (const account of await tool.api.readonly.getAccounts()) if (account.id === 8320) account.account_type_est = "Varad";
    const changed = (await tool.run({ simulate_year: options })).payload;
    expect(changed.reconciliation.financial_result).toMatchObject({ status: "unverified", check_accounts: [8320] });
    expect(changed.reconciliation.financial_result).not.toHaveProperty("registered_net_cents");
  });
  it("retains offsetting result turnover and excludes an independent journal on the same income account", async () => {
    const tool = await annual();
    tool.ledger.set(7, hand(7, "2026-06-15", posting(1550, 0.01), posting(8330, -0.01)));
    tool.ledger.set(8, hand(8, "2026-11-15", posting(1550, -0.01), posting(8330, 0.01)));
    tool.ledger.set(9, hand(9, "2026-11-15", posting(1020, 250), posting(8330, -250)));
    expect((await tool.run()).payload.reconciliation).toMatchObject({ status: "needs_review", financial_result: {
      status: "needs_review", difference_cents: 0, accounts: expect.arrayContaining([expect.objectContaining({
        accounts_id: 8330, matches: false, registered: { debit_cents: 1, credit_cents: 8001 },
      })]),
    } });
  });
  it("rejects partial, conflicting and mixed-method simulations", async () => {
    const tool = await annual();
    const refused = { category: "lightyear_simulation_refused" };
    expect((await tool.run({ mcp_activity: { ...mcp_activity, through: "2026-11-30" },
      simulate_year: { ...simulate_year, closing: undefined } })).payload).toMatchObject(refused);
    expect((await tool.run({ simulate_month: args })).payload).toMatchObject(refused);
    savePeriods([{ method: "weighted_average", from: null }], new Date().toISOString());
    expect((await tool.run()).payload).toMatchObject(refused);
  });
  it("keeps last year's late EUR settlement in the opening, including on cached replay", async () => {
    const tool = await annual();
    const late = twinOrder("2025-12-03T10:00:00Z", "Buy", "SAP", 1, 10, 0, "2026-01-02T10:00:00Z");
    const pages = activity([sale, secondSale, income], [prior[0]!, prior[1]!, late, prior[3]!]).pages;
    const { payload } = await tool.run({ mcp_activity: { ...mcp_activity, pages } });
    expect(payload).toMatchObject({ opening_settlements: { count: 1 }, movement_count: 3, reconciliation: { status: "matches" } });
    const again = (await tool.run({ mcp_activity: { activity_ref: payload.activity_ref } })).payload;
    expect(again.comparison_id).toBe(payload.comparison_id);
  });
  it("accepts a confirmed long first year only with its full activity and opening", async () => {
    const tool = await annual(), from = "2025-10-01";
    tool.ledger.set(7, hand(7, "2025-11-20", posting(8335, 1), posting(1020, -1)));
    const options = { ...simulate_year, period_start: from, as_of: "2025-09-30", lots: [], usd_cents: 0, usd_carrying_eur_cents: 0 };
    expect((await tool.run()).payload).toMatchObject({ category: "lightyear_simulation_refused" });
    expect((await tool.run({ simulate_year: options })).payload).toMatchObject({ category: "lightyear_simulation_refused" });
    const { payload } = await tool.run({ mcp_activity: { ...mcp_activity, from }, simulate_year: options });
    expect(payload).toMatchObject({ financial_year: { source: "period_start", from, to: date } });
  });
  it("checks all 51 independent transactions on an annual shared balance and returns only a sample", async () => {
    const tool = await annual(), to = "2027-09-30", booked_through = "2027-10-12";
    vi.setSystemTime(new Date(booked_through + "T12:00:00Z"));
    const input = { ...reviewedActivity([sale, secondSale, income]), through: to, booked_through };
    tool.ledger.set(1, opening);
    tool.ledger.set(7, { ...hand(7, to, posting(9000, 86), posting(2970, -86)),
      operation_type: "YEAR_CLOSING", title: "Tulemus (periood: 01.10.2026-30.09.2027)" });
    await reviewedOpening(tool, input);
    const ids = Array.from({ length: 51 }, (_, i) => 100 + i);
    for (const id of ids) tool.ledger.set(id, { ...outside, id, effective_date: "2027-04-04" });
    const options = { ...reviewedArgs, unrelated_journal_ids: ids, closing: undefined };
    const { payload } = await tool.run({ mcp_activity: input, simulate_year: options });
    expect(payload).toMatchObject({ reconciliation: { investment_balance: { status: "matches",
      later_unrelated_journal_count: 51, later_unrelated_journal_ids: ids.slice(0, 5), later_unrelated_cents: 204000 } } });
    tool.ledger.set(ids[50]!, { ...outside, id: ids[50]!, effective_date: "2027-04-04", registered: false });
    expect((await tool.run({ mcp_activity: input, simulate_year: options })).payload)
      .toMatchObject({ category: "lightyear_simulation_refused" });
  });
  it("accepts a mid-month first-year group only when full history proves the opening empty", async () => {
    const tool = await annual(), from = "2025-12-12";
    tool.ledger.delete(3);
    tool.ledger.set(1, { ...hand(1, "2025-12-15", posting(1120, 50), posting(1020, -50, 71)), operation_type: "TRANSACTION" });
    tool.ledger.set(2, withChart(posted({ ...hand(2, "2025-12-31", posting(1550, 10), posting(1120, -10)),
      title: "Lightyear 2025-12 trades (1) efs_fair_value 7e9ad010b5a63056f749f106 (FIFO)" },
      monthReference("TESTACCT1", "2025-12", ["OR-20251217T100000-BUY-EUR-SAP-1"]))));
    const run = async (before: Twin[]) => (await tool.run({
      mcp_activity: { ...mcp_activity, from, pages: activity([twinDeposit("2025-12-15T10:00:00Z", 50),
        twinOrder("2025-12-17T10:00:00Z", "Buy", "SAP", 1, 10)], before).pages },
      simulate_year: { ...simulate_year, period_start: from, as_of: "2025-12-11", lots: [], usd_cents: 0, usd_carrying_eur_cents: 0,
        closing: { account_id, date, cash: cash(40, 0), holdings: [{ isin, quantity: "1" }], savings: [] } },
    })).payload;
    const valid = await run([]);
    expect(valid, JSON.stringify(valid.movements)).toMatchObject({ reconciliation: { status: "matches",
      entries: { matches: 2 }, financial_result: { status: "matches" } } });
    expect((await run([twinDeposit("2025-12-10T10:00:00Z", 5)])).reconciliation.entries.grouped).toBe(1);
  });
  it("uses a native non-calendar close instead of a calendar approximation", async () => {
    const tool = await annual(), from = "2026-02-01", to = "2027-01-31", booked_through = "2027-02-12";
    vi.setSystemTime(new Date(booked_through + "T12:00:00Z"));
    tool.ledger.set(7, { ...hand(7, to, posting(9000, 86), posting(2970, -86)),
      operation_type: "YEAR_CLOSING", title: "Tulemus (periood: 01.02.2026-31.01.2027)" });
    const { payload } = await tool.run({ mcp_activity: { ...mcp_activity, from, through: to, booked_through },
      simulate_year: { ...simulate_year, as_of: "2026-01-31", closing: { ...simulate_year.closing, date: to } } });
    expect(payload).toMatchObject({ financial_year: { from, to, source: "native_close" },
      reconciliation: { status: "matches", financial_result: { registered_net_cents: 8600 } } });
  });
});

describe("Lightyear registered close comparison", () => {
  it("checks EUR and USD cash and savings, exact quantities and FIFO costs against independent postings", async () => {
    const tool = summary(), result = await tool.run();
    expect(result.reconciliation).toMatchObject({
      status: "matches", entries: { matches: 2 }, holdings: { difference_count: 0 },
      cash: { eur: { matches: true, cash_cents: 36900, savings_cents: 5000 }, usd: { matches: true, cash_cents: 11000, savings_cents: 2500, pool_matches: true } },
      broker_balance: { registered_cents: 52700, expected_cents: 52700, difference_cents: 0 },
      investment_balance: { registered_cents: 3000, expected_cents: 3000, difference_cents: 0 },
    });
    for (const movement of result.movements) {
      expect(movement.entry_check).toBe("matches");
      expect(movement.simulated_postings?.reduce((sum, p) => sum + (p.type === "D" ? 1 : -1) * p.amount_cents, 0)).toBe(0);
    }
    const again = await tool.run({ mcp_activity: { activity_ref: result.activity_ref } });
    expect(again.comparison_id).toBe(result.comparison_id);
    expect(again.reconciliation.status).toBe("matches");
  });

  it("checks both automatic dimensions before applying the simulated USD receipt", async () => {
    const dim = (account: number) => account === 1120 ? 11 : account === 1550 ? 12 : undefined;
    const journals = [opening, firstSale(), receipt].map(j => {
      const postings = j.postings.map(p => ({ ...p, accounts_dimensions_id: dim(p.accounts_id) }));
      return j === opening ? { ...j, postings } : posted({ ...j, postings }, j.document_number!.split(" #")[0]!.slice(3));
    });
    const tool = summary(journals);
    for (const account of await tool.api.readonly.getAccounts()) account.allows_dimensions = !!dim(account.id);
    tool.api.readonly.getAccountDimensions.mockResolvedValue([...(await tool.api.readonly.getAccountDimensions()),
      { accounts_id: 1120, id: 11 }, { accounts_id: 1550, id: 12 }]);
    const result = await tool.run();
    expect(result).toMatchObject({ reconciliation: { status: "matches", broker_balance: { accounts_id: 1120, accounts_dimensions_id: 11 },
      investment_balance: { accounts_id: 1550, accounts_dimensions_id: 12 } }, simulated_close: { usd_cents: 13500, usd_carrying_eur_cents: 10800 } });
    expect(result.movements.find(m => m.kind === "income")?.simulated_postings).toContainEqual(
      { accounts_id: 1120, accounts_dimensions_id: 11, type: "D", amount_cents: 800 });
    tool.ledger.set(7, hand(7, "2026-03-01", posting(1550, 1), posting(8330, -1)));
    expect((await tool.run()).reconciliation).toMatchObject({ status: "needs_review", entries: { invalid_journal_ids: [7] } });
  });

  it("checks the amount of each sale even when opposite FIFO errors cancel at the close", async () => {
    const second = twinOrder("2026-10-09T10:00:00Z", "Sell", "SAP", 1, 60, 1);
    const other = posted(hand(4, "2026-10-09", posting(1120, 59), posting(8335, 1), posting(1550, -29.99), posting(8330, -30.01)), "OR-20261009T100000-SELL-EUR-SAP-1");
    const tool = summary([opening, firstSale(10.01), other, receipt]);
    const result = await tool.run({ mcp_activity: activity([sale, income, second]),
      simulate_month: { ...args, closing: { ...closing, cash: cash(428, 110), holdings: [] } } });
    expect(result.reconciliation).toMatchObject({ status: "needs_review", entries: { different: 2 },
      investment_balance: { status: "matches" }, broker_balance: { status: "matches" }, holdings: { status: "matches" } });
  });

  it("distinguishes open, draft, registered and changed entries without treating a draft as posted", async () => {
    const tool = summary([opening, firstSale()]);
    expect((await tool.run()).reconciliation.entries.open).toBe(1);
    tool.ledger.set(3, { ...receipt, registered: false });
    const draft = await tool.run();
    expect(draft.reconciliation).toMatchObject({ status: "needs_review", entries: { draft: 1, draft_journal_ids: [3] }, broker_balance: { difference_cents: -800 } });
    tool.ledger.set(3, receipt);
    const registered = await tool.run();
    expect(registered.reconciliation.status).toBe("matches");
    expect(registered.comparison_id).not.toBe(draft.comparison_id);
    tool.ledger.set(2, firstSale(10, "2026-10-08"));
    expect((await tool.run()).reconciliation.entries.different).toBe(1);
    tool.ledger.set(2, { ...firstSale(), parent_id: 1 });
    expect((await tool.run()).reconciliation.status).toBe("needs_review");
    tool.ledger.set(4, { ...firstSale(), id: 4 });
    expect((await tool.run()).reconciliation.entries.disputed).toBeGreaterThan(0);
  });

  it("detects one-cent differences and extra investment postings outside broker coverage", async () => {
    const tool = summary(), previous = await tool.run();
    tool.ledger.set(10, hand(10, "2026-10-19", posting(1550, 0.01), posting(8330, -0.01)));
    const adjusted = await tool.run({ mcp_activity: { activity_ref: previous.activity_ref } });
    expect(adjusted.comparison_id).not.toBe(previous.comparison_id);
    expect(adjusted.reconciliation).toMatchObject({ status: "needs_review", entries: { extra_journal_ids: [10] },
      investment_balance: { difference_cents: 1 } });
    tool.ledger.set(11, hand(11, "2026-10-20", posting(1550, -0.01), posting(8330, 0.01)));
    expect((await tool.run()).reconciliation).toMatchObject({ status: "needs_review", entries: { extra_count: 2 }, investment_balance: { difference_cents: 0 } });
  });

  it("keeps the raw shared target visible and removes only explicit independent transactions after the reviewed opening", async () => {
    const tool = reviewedSummary([opening, firstSale(), receipt, outside, disposal]);
    const simulate_month = { ...reviewedArgs, unrelated_journal_ids: [5] };
    expect(await tool.run({ simulate_month })).toMatchObject({ category: "lightyear_simulation_refused" });
    await reviewedOpening(tool);
    const before = await tool.run();
    expect(before.reconciliation).toMatchObject({ status: "needs_review", entries: { extra_journal_ids: [5] },
      investment_balance: { raw_registered_cents: 3000, opening_unrelated_cents: 4000, registered_cents: -1000, difference_cents: -4000 } });
    const verified = await tool.run({ simulate_month, mcp_activity: { activity_ref: before.activity_ref } });
    expect(verified.reconciliation).toMatchObject({ status: "matches", entries: { extra_count: 0 },
      investment_balance: { raw_registered_cents: 3000, opening_unrelated_journal_ids: [4], later_unrelated_cents: -4000,
        later_unrelated_journal_ids: [5], remaining_unrelated_cents: 0, adjustment_applied: true, registered_cents: 3000, difference_cents: 0 } });
    expect(verified.comparison_id).not.toBe(before.comparison_id);
    tool.ledger.get(5)!.title = "Revised sale";
    expect((await tool.run({ simulate_month })).comparison_id).not.toBe(verified.comparison_id);
    for (const unrelated_journal_ids of [[4], [5, 5], [2], [909]]) {
      expect(await tool.run({ simulate_month: { ...simulate_month, unrelated_journal_ids } })).toMatchObject({ category: "lightyear_simulation_refused" });
    }
    for (const change of [{ registered: false }, { operation_type: "ENTRY" }, { effective_date: "2026-10-22" },
      { postings: hand(5, disposal.effective_date, posting(1550, -40.01), posting(1020, 40, 71)).postings }]) {
      tool.ledger.set(5, { ...disposal, ...change });
      expect(await tool.run({ simulate_month })).toMatchObject({ category: "lightyear_simulation_refused" });
    }
  });

  it("reports a one-cent over-disposal and never offsets it with a later purchase", async () => {
    const sold = { ...hand(5, "2026-10-11", posting(1550, -40.01), posting(1020, 40.01, 71)), operation_type: "TRANSACTION" };
    const bought = { ...hand(6, "2026-10-12", posting(1550, 0.01), posting(1020, -0.01, 71)), operation_type: "TRANSACTION" };
    const tool = reviewedSummary([opening, firstSale(), receipt, outside, sold]);
    await reviewedOpening(tool);
    const check = (ids: number[]) => tool.run({ simulate_month: { ...reviewedArgs, unrelated_journal_ids: ids } });
    const overdrawn = { status: "needs_review", adjustment_applied: false, first_negative_as_of: "2026-10-11", first_negative_unrelated_cents: -1 };
    expect((await check([5])).reconciliation).toMatchObject({ status: "needs_review", cash: { status: "matches" },
      investment_balance: { ...overdrawn, opening_unrelated_cents: 4000, opening_unrelated_journal_ids: [4],
        later_unrelated_cents: -4001, later_unrelated_journal_ids: [5], remaining_unrelated_cents: -1,
        raw_registered_cents: 2999, registered_cents: 2999, expected_cents: 3000, difference_cents: -1 } });
    // Both the ledger and the request list the later purchase first.
    tool.ledger.delete(5);
    tool.ledger.set(6, bought);
    tool.ledger.set(5, sold);
    expect((await check([6, 5])).reconciliation).toMatchObject({ status: "needs_review",
      investment_balance: { ...overdrawn, later_unrelated_cents: -4000, remaining_unrelated_cents: 0, difference_cents: 0 } });
    tool.ledger.set(6, { ...bought, effective_date: sold.effective_date });
    expect((await check([5, 6])).reconciliation).toMatchObject({ status: "matches",
      investment_balance: { remaining_unrelated_cents: 0, adjustment_applied: true } });
  });

  it("refuses a stale reviewed cutoff, a new target or swapped opening costs with the same total", async () => {
    const tool = reviewedSummary([opening, firstSale(), receipt, outside]);
    await reviewedOpening(tool);
    expect((await tool.run()).reconciliation.status).toBe("matches");
    const swapped = args.lots.map((lot, i) => ({ ...lot, carrying_cents: args.lots[1 - i]!.carrying_cents }));
    for (const change of [{ lots: swapped }, { usd_cents: 12501 }, { reporting_method: "efs_micro_abridged_cost" }, { method: "weighted_average" },
      { lightyear_account: "OTHER" }, { accounts: { ...accounts, investment_account: 1390 } }]) {
      expect(await tool.run({ simulate_month: { ...reviewedArgs, ...change } })).toMatchObject({ category: "lightyear_simulation_refused" });
    }
    const stale = activity([sale, income], [...reviewedHistory, twinDeposit("2026-04-04T10:00:00Z", 5)]);
    expect(await tool.run({ mcp_activity: stale })).toMatchObject({ category: "lightyear_simulation_refused" });
    tool.api.readonly.getBankAccounts.mockRejectedValueOnce(new Error("not available"));
    expect(await tool.run()).toMatchObject({ category: "lightyear_simulation_refused" });
    tool.ledger.get(4)!.title = "Changed";
    expect(await tool.run()).toMatchObject({ category: "lightyear_simulation_refused" });
  });

  it("uses the cost method approved from the day after the reviewed FIFO close", async () => {
    const tool = reviewedSummary([opening, firstSale(20), receipt, outside]), average = { ...reviewedArgs, method: "weighted_average" };
    await reviewedOpening(tool);
    savePeriods([{ method: "fifo", from: null }, { method: "weighted_average", from: "2026-10-01", reason: "New accounting policy", comparatives_considered: true }], new Date().toISOString());
    const payload = await tool.run({ simulate_month: average });
    expect(payload, JSON.stringify(payload)).toMatchObject({ method: "weighted_average", reconciliation: { status: "matches" } });
    const swapped = args.lots.map((lot, i) => ({ ...lot, carrying_cents: args.lots[1 - i]!.carrying_cents }));
    for (const change of [{ method: "fifo" }, { lots: swapped }, { lots: [{ ...args.lots[0]!, quantity: "2", carrying_cents: 4000 }] }])
      expect(await tool.run({ simulate_month: { ...average, ...change } })).toMatchObject({ category: "lightyear_simulation_refused" });
  });

  it("rechecks bank and chart roles before applying the reviewed allocation in a simulation", async () => {
    const tool = reviewedSummary([opening, firstSale(), receipt, outside]), api = tool.api.readonly;
    const { chart, dimensions } = await reviewedOpening(tool);
    api.getAccountDimensions.mockClear();
    expect((await tool.run()).reconciliation.status).toBe("matches");
    expect(api.getAccountDimensions.mock.calls).toEqual([[{ fresh: true }]]);
    api.getAccountDimensions.mockResolvedValue([...dimensions, { id: 72, accounts_id: 1550 }]);
    api.getBankAccounts.mockResolvedValueOnce([{ id: 1, accounts_dimensions_id: 71 }, { id: 2, accounts_dimensions_id: 72 }]);
    expect(await tool.run()).toMatchObject({ category: "lightyear_simulation_refused" });
    api.getAccounts.mockResolvedValue(chart.map((a: { id: number }) => a.id === 1020 ? { ...a, account_type_est: "Tulud" } : a));
    expect(await tool.run()).toMatchObject({ category: "lightyear_simulation_refused" });
  });

  it.each([true, false])("verifies saved lots, activity and the ledger at the successor date (shared balance %s)", async shared => {
    const tool = reviewedSummary([opening, firstSale(), receipt, ...(shared ? [outside] : [])]);
    const roles = await reviewedOpening(tool);
    const simulate_month = { ...reviewedArgs, as_of: "2026-10-07", lots: args.lots.slice(1), usd_cents: 1000, usd_carrying_eur_cents: 800 };
    const input = { ...reviewedActivity(), from: "2026-10-08" };
    const run = (mcp_activity = input) => tool.run({ mcp_activity, simulate_month });
    expect((await run()).reconciliation.investment_balance).toMatchObject({ status: "unverified", adjustment_applied: false,
      raw_registered_cents: shared ? 7000 : 3000 });
    const start = factsOf("start")[0]!, initial = factsOf("lots", start)[0]!;
    accountFacts.upsert([{ ...initial, lots: initial.lots.map(lot => ({ ...lot, reference: "OLD" + lot.reference })) }]);
    expect(await run()).toMatchObject({ category: "lightyear_simulation_refused" });
    const next = { ...initial, as_of: simulate_month.as_of, lots: simulate_month.lots };
    const bound = bindClosedLots(start, next, [...tool.ledger.values()], closedActivityDigest(parseActivity(input)!, input, next.as_of), roles);
    accountFacts.upsert([bound]);
    expect((await run()).reconciliation).toMatchObject({ status: "matches", investment_balance: { adjustment_applied: true, registered_cents: 3000 } });
    const altered = twinOrder("2026-10-06T10:00:00Z", "Sell", "SAP", 1, 61, 2);
    expect(await run({ ...reviewedActivity([altered, income]), from: input.from })).toMatchObject({ category: "lightyear_simulation_refused" });
    accountFacts.upsert([{ ...bound, lots: bound.lots.map(lot => ({ ...lot, reference: "OLD" + lot.reference })) }]);
    expect(await run()).toMatchObject({ category: "lightyear_simulation_refused" });
    accountFacts.upsert([bound, { ...start, last_journal_id: 99 }]);
    expect(await run()).toMatchObject({ category: "lightyear_simulation_refused" });
    accountFacts.upsert([start]);
    tool.api.readonly.getBankAccounts.mockRejectedValueOnce(new Error("not available"));
    expect(await run()).toMatchObject({ category: "lightyear_simulation_refused" });
    expect((await run()).reconciliation.status).toBe("matches");
    tool.ledger.get(3)!.title = "Changed";
    expect(await run()).toMatchObject({ category: "lightyear_simulation_refused" });
  });

  it("binds the comparison to investment-only evidence even when totals and movement statuses stay unchanged", async () => {
    const tool = summary();
    tool.ledger.set(10, hand(10, "2026-04-04", posting(1550, 1), posting(8330, -1)));
    tool.ledger.set(11, hand(11, "2026-04-09", posting(1550, -1), posting(8330, 1)));
    const previous = await tool.run();
    tool.ledger.get(10)!.title = "Corrected";
    const next = await tool.run({ mcp_activity: { activity_ref: previous.activity_ref } });
    expect(next.reconciliation).toEqual(previous.reconciliation);
    expect(next.comparison_id).not.toBe(previous.comparison_id);
  });

  it("separates in-period valuation entries from cash differences", async () => {
    const tool = summary();
    const journal = hand(9, through, posting(1120, -0.01), posting(8500, 0.01));
    journal.document_number = withDigest("LY-FX:TESTACCT1:USD:" + through, through, journal.postings, () => true);
    tool.ledger.set(9, journal);
    expect((await tool.run()).reconciliation).toMatchObject({ status: "needs_review", cash: { status: "matches" },
      entries: { extra_journal_ids: [9] }, broker_balance: { difference_cents: -1 } });
  });

  it("never rounds an unbalanced, foreign or sub-cent broker entry into agreement", async () => {
    for (const bad of [
      hand(1, "2026-03-31", posting(1120, 460), posting(1550, 40), posting(1020, -499.99)),
      hand(1, "2026-03-31", posting(1120, 460.001), posting(1550, 40), posting(1020, -500.001)),
      { ...opening, cl_currencies_id: "USD" },
    ]) {
      const result = await summary([bad, firstSale(), receipt]).run();
      expect(result.reconciliation).toMatchObject({ status: "needs_review", entries: { invalid_journal_ids: [1] }, broker_balance: { status: "unverified" } });
    }
  });

  it("distinguishes a monthly aggregate from independent postings", async () => {
    const grouped = posted(firstSale(), monthReference("TESTACCT1", "2026-10", [saleKey]));
    expect((await summary([opening, grouped, receipt]).run()).reconciliation).toMatchObject({ status: "needs_review", entries: { grouped: 1 } });
  });

  it("verifies the monthly members, their individual FIFO costs, policy and both posting sides", async () => {
    vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
    const date = "2026-10-31", second = secondSale;
    const reference = monthReference("TESTACCT1", "2026-10", [saleKey, "OR-20261009T100000-SELL-EUR-SAP-1"]);
    // Recorded by book_lightyear_trades for FIFO 10 + 30 and 10.01 + 29.99. All four totals agree.
    const group = saleGroup, title = group.title!;
    const tool = summary([opening, group, receipt]);
    const run = () => tool.run({ mcp_activity: { ...activity([sale, income, second]), through: date, booked_through: "2026-11-08" },
      simulate_month: { ...args, closing: { ...closing, date, cash: cash(428, 110), holdings: [] } } });
    const correct = await run();
    expect(correct.reconciliation).toMatchObject({ status: "matches", entries: { matches: 3 } });
    expect(correct.movements.filter(m => m.kind === "trade")).toMatchObject([1, 2].map(() => ({
      entry_check: "matches", monthly_check: { status: "matches", journal_id: 2, member_count: 2 },
    })));
    tool.ledger.set(2, { ...group, title: title.replace("798c56f3b03b8959046c7548", "78b369fdd6a681425b300f0e") });
    const offset = await run();
    expect(offset.reconciliation).toMatchObject({ status: "needs_review", entries: { different: 2 },
      investment_balance: { status: "matches" }, broker_balance: { status: "matches" } });
    expect(offset.movements.find(m => m.kind === "trade")).toMatchObject({ monthly_check: { reason: expect.stringContaining("detail") } });
    tool.ledger.set(2, posted({ ...hand(2, date, posting(1120, 118), posting(8335, 2.01), posting(1550, -40), posting(8330, -80.01)), title }, reference));
    expect((await run()).reconciliation.entries.different).toBe(2);
    tool.ledger.set(2, { ...group, title: title.replace("efs_fair_value", "efs_micro_abridged_cost") });
    expect((await run()).reconciliation.status).toBe("needs_review");
    tool.ledger.set(2, { ...group, title: undefined });
    expect((await run()).reconciliation.entries.grouped).toBe(2);
    tool.ledger.set(2, { ...group, registered: false });
    expect((await run()).reconciliation.entries).toMatchObject({ draft: 2, draft_journal_ids: [2] });
  });

  it("recognises a reviewed mid-month opening only if all earlier orders are neutral savings sweeps", async () => {
    vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
    const date = "2026-10-31", as_of = "2026-10-04", earlier = "2026-10-02T10:00:00Z";
    const tool = summary([opening, outside, saleGroup, receipt]);
    const check = async (prefix: Twin[]) => {
      const input = { ...reviewedActivity([...prefix, sale, income, secondSale]), from: "2026-10-05", through: date, booked_through: "2026-11-08" };
      await reviewedOpening(tool, input, as_of);
      return (await tool.run({ mcp_activity: input, simulate_month: { ...reviewedArgs, as_of, closing: undefined } })).reconciliation.entries;
    };
    expect(await check([])).toMatchObject({ matches: 3 });
    expect(await check([twinOrder(earlier, "Buy", "BRICEKSP", 10, 1)])).toMatchObject({ matches: 3 });
    for (const prior of [twinOrder(earlier, "Buy", "SAP", 1, 10), twinConversion(earlier, "EUR", 10, 12.5),
      twinOrder(earlier, "Buy", "BRICEKSP", 10, 1, 1)]) expect(await check([prior])).toMatchObject({ grouped: 2 });
  });

  it("allows a complete monthly draft after the reviewed cutoff, never a partial or second claim", async () => {
    vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
    const as_of = "2026-10-04", earlier = "2026-10-02T10:00:00Z";
    const confirmed = { reconciliation_id: "OCT", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    const tool = setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
      file_path: undefined, broker_account: 1120, investment_account: 1550, lightyear_account: args.lightyear_account, reporting_method: args.reporting_method,
      monthly_mixed: { month: "2026-10", ...confirmed },
    }, { journals: [opening, outside], fetch: rateFetch("1.25") });
    const check = async (prefix: Twin[], cutoff = as_of, trades = [sale, secondSale]) => {
      const input = { ...reviewedActivity([...prefix, ...trades]), from: undefined, through: undefined, month: "2026-10",
        booked_through: "2026-11-08", reconciled: true as const };
      await reviewedOpening(tool, input, cutoff);
      return (await tool.run({ mcp_activity: input, cost_basis: { as_of: cutoff, method: args.method, lots: args.lots, ...confirmed } })).payload;
    };
    expect(await check([])).toMatchObject({ created: 1, month: { sells: 2 } });
    expect(await check([twinOrder(earlier, "Buy", "BRICEKSP", 10, 1)])).toMatchObject({ created: 1, month: { sells: 2 } });
    const late = twinOrder("2026-10-25T10:00:00Z", "Sell", "SAP", 1, 60, 1);
    expect(await check([], "2026-10-23", [late])).toMatchObject({ created: 1 });
    for (const prior of [twinOrder(earlier, "Buy", "SAP", 1, 10), twinConversion(earlier, "EUR", 10, 12.5)]) {
      expect(await check([prior], "2026-10-23", [late])).toMatchObject({ category: "lightyear_monthly_review", mutation_occurred: false });
    }
    tool.ledger.set(2, posted({ ...saleGroup, registered: false }, monthReference("TESTACCT1", "2026-10", ["OR-OTHER"])));
    expect(await check([])).not.toHaveProperty("plan_handle");
    // A changed statement code and one-second corrections to the fills cannot hide a prior full-month draft.
    const changed = [saleKey, "OR-20261009T100000-SELL-EUR-SAP-1"].map(key => key.replace("100000-", "100001-"));
    tool.ledger.set(2, posted({ ...saleGroup, registered: false }, monthReference("OTHER", "2026-10", changed)));
    const duplicate = await check([], args.as_of);
    expect(duplicate).not.toHaveProperty("plan_handle");
    expect(duplicate).toMatchObject({ category: "lightyear_monthly_review", mutation_occurred: false });
    tool.ledger.delete(2);
    expect(await check([], args.as_of)).toMatchObject({ created: 1, month: { sells: 2 } });
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("checks a monthly claim against fetched journal details when the list omits the broker posting", async () => {
    vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
    const confirmed = { reconciliation_id: "OCT", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    const prior = posted({ ...saleGroup, registered: false }, monthReference("OTHER", "2026-10", ["OR-OLD"]));
    const tool = setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
      file_path: undefined, broker_account: 1120, investment_account: 1550, lightyear_account: args.lightyear_account,
      reporting_method: args.reporting_method, monthly_mixed: { month: "2026-10", ...confirmed },
      mcp_activity: { ...reviewedActivity([twinOrder("2026-10-06T10:00:00Z", "Buy", "SAP", 1, 60)]),
        from: undefined, through: undefined, month: "2026-10", booked_through: "2026-11-08", reconciled: true },
    }, { bareList: true, journals: [prior], pool: [poolOpening(0, 0, "1", args.as_of)], fetch: rateFetch("1.25") });
    const duplicate = (await tool.run()).payload;
    expect(duplicate).not.toHaveProperty("plan_handle");
    expect(duplicate).toMatchObject({ category: "lightyear_monthly_review", mutation_occurred: false });
    // A genuinely different broker and account can have its own draft for the same month.
    tool.ledger.set(2, { ...prior, postings: prior.postings.map(p => p.accounts_id === 1120
      ? { ...p, accounts_id: 1020, accounts_dimensions_id: 71 } : p) });
    expect((await tool.run()).payload).toMatchObject({ created: 1, month: { buys: 1 } });
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("keeps corrections to the income or fee side in the comparison, including drafts and descendants", async () => {
    const tool = summary(), before = await tool.run();
    const correction = { ...hand(4, "2026-10-13", posting(8610, 2), posting(8320, -2)), parent_id: 3 };
    tool.ledger.set(4, correction);
    tool.ledger.set(5, { ...hand(5, "2026-10-15", posting(8610, -2), posting(8320, 2)), parent_id: 4, registered: false });
    const after = await tool.run({ mcp_activity: { activity_ref: before.activity_ref } });
    expect(after.reconciliation).toMatchObject({ status: "needs_review",
      entries: { different: 1, extra_journal_ids: [4, 5], draft_journal_ids: [5] } });
    tool.ledger.get(5)!.title = "Amended";
    expect((await tool.run({ mcp_activity: { activity_ref: before.activity_ref } })).comparison_id).not.toBe(after.comparison_id);
    tool.ledger.set(4, { ...correction, is_deleted: true });
    tool.ledger.delete(5);
    expect((await tool.run()).reconciliation.status).toBe("matches");
  });

  it("leaves tax and fee attribution unverified when both share one account", async () => {
    const payment = twinIncome("2026-10-07T10:00:00Z", "Dividend", "USD", 12.5, 2.5);
    payment.item.details = { ...payment.item.details as object, fee: { amount: 1, currency: "USD" }, taxAmount: { amount: 1.5, currency: "USD" } };
    const combined = posted(hand(3, "2026-10-07", posting(1120, 8), posting(8610, .8), posting(8610, 1.2), posting(8320, -10)),
      "IN-20261007T100000-DIVIDEND-USD-AMD");
    const result = await summary([opening, firstSale(), combined]).run({ mcp_activity: activity([sale, payment]) });
    expect(result.reconciliation).toMatchObject({ status: "needs_review", entries: { unverified: 1 } });
    expect(result.movements.find(m => m.kind === "income")).toMatchObject({
      coverage: "booked", entry_check: "unverified", entry_reason: expect.stringContaining("tax"),
    });
  });

  it("matches the bank dimension on the same ledger account as the broker", async () => {
    const journals = [opening, firstSale(), receipt].map(j => {
      const postings = j.postings.map(p => p.accounts_id === 1120 ? { ...p, accounts_id: 1020, accounts_dimensions_id: 70 }
        : p.accounts_id === 1020 ? { ...p, accounts_dimensions_id: 71 } : p);
      return j === opening ? { ...j, postings } : posted({ ...j, postings }, j.document_number!.split(" #")[0]!.slice(3));
    });
    const transfer = { ...hand(4, "2026-10-09", posting(1020, 10, 70), posting(1020, -10, 71)), operation_type: "TRANSACTION" };
    // The harness also supplies an older bank payment on 1020. Give it its actual bank dimension.
    const bank = { ...BANK_JOURNAL, postings: BANK_JOURNAL.postings.map(p => p.accounts_id === 1020 ? { ...p, accounts_dimensions_id: 71 } : p) };
    const tool = summary([...journals, transfer, bank]);
    for (const account of await tool.api.readonly.getAccounts()) account.allows_dimensions = account.id === 1020;
    tool.api.readonly.getAccountDimensions.mockResolvedValue([70, 71].map(id => ({ accounts_id: 1020, id, is_deleted: false })));
    const run = () => tool.run({ mcp_activity: activity([sale, income, twinDeposit("2026-10-09T10:00:00Z", 10)]),
      simulate_month: { ...args, accounts: { ...accounts, broker_account: 1020, broker_dimension_id: 70 },
        closing: { ...closing, cash: cash(379, 110) } } });
    const result = await run();
    expect(result.reconciliation).toMatchObject({ status: "matches", entries: { matches: 3 } });
    expect(result.movements.find(m => m.kind === "Deposit")?.transfer_check).toMatchObject({ status: "matches", journal_id: 4 });
    tool.ledger.set(4, { ...transfer, postings: hand(4, transfer.effective_date, posting(1020, 10, 70), posting(1020, -10, 70)).postings });
    expect((await run()).reconciliation).toMatchObject({ status: "needs_review", entries: { transfer: 1 } });
  });

  it.each([10, -10])("checks a unique registered bank transfer in its original direction (%i EUR)", async amount => {
    const transfer = { ...hand(4, "2026-10-09", posting(1120, amount), posting(1020, -amount, 71)), operation_type: "TRANSACTION" };
    const tool = summary([opening, firstSale(), receipt, transfer]);
    const payment = twinDeposit("2026-10-09T10:00:00Z", amount);
    const run = (extra: Twin[] = []) => tool.run({ mcp_activity: activity([sale, income, payment, ...extra]),
      simulate_month: { ...args, closing: { ...closing, cash: cash(369 + amount * (1 + extra.length), 110) } } });
    const result = await run();
    expect(result.reconciliation).toMatchObject({ status: "matches", entries: { extra_count: 0, matches: 3 } });
    expect(result.movements.find(m => m.kind === (amount > 0 ? "Deposit" : "Withdrawal"))).toMatchObject({
      coverage: "none", entry_check: "matches", transfer_check: { status: "matches", candidate_journal_ids: [4], signed_eur_cents: amount * 100 },
    });
    expect((await run([twinDeposit("2026-10-09T11:00:00Z", amount)])).reconciliation.entries.transfer).toBe(2);
    tool.ledger.set(5, { ...transfer, id: 5, registered: false });
    const ambiguous = await run();
    expect(ambiguous.reconciliation.entries).toMatchObject({ transfer: 1, draft_journal_ids: [5] });
    expect(ambiguous.movements.find(m => m.entry_check === "transfer")).toMatchObject({
      transfer_check: { status: "unverified", candidate_journal_ids: [4, 5], reason: expect.any(String) },
    });
    tool.ledger.delete(5);
    for (const change of [{ registered: false }, { parent_id: 9999 }, { effective_date: "2026-10-08" }, { operation_type: "ENTRY" },
      { document_number: amount > 0 ? "WL-20261009110000" : "DT-20261009110000" },
      { document_number: "OR-20261009110000" },
      { postings: hand(4, transfer.effective_date, posting(1120, amount), posting(1020, -amount, 72)).postings },
      { postings: hand(4, transfer.effective_date, posting(1120, amount), posting(1020, -amount / 2, 71), posting(8335, -amount / 2)).postings }]) {
      tool.ledger.set(4, { ...transfer, ...change });
      expect((await run()).reconciliation).toMatchObject({ status: "needs_review", entries: { transfer: 1 } });
    }
    tool.ledger.set(4, transfer);
    const dimensions = await tool.api.readonly.getAccountDimensions();
    tool.api.readonly.getAccountDimensions.mockResolvedValue([{ id: 71, accounts_id: 1030 }, ...dimensions]);
    const duplicate = await run();
    expect(duplicate.reconciliation.entries.transfer).toBe(1);
    expect(duplicate.reconciliation.status).not.toBe("matches");
    tool.api.readonly.getAccountDimensions.mockResolvedValue(dimensions);
    tool.api.readonly.getBankAccounts.mockRejectedValue(new Error("bank accounts unavailable"));
    expect((await run()).reconciliation.entries.transfer).toBe(1);
  });

  it.each([
    { cash: cash(369.01, 109.99) },
    { cash: cash(369.01, 110), savings: [{ ...closing.savings[0], amount: 49.99 }, closing.savings[1]] },
    { holdings: [{ isin, quantity: "1.000000001" }] },
    { holdings: [] },
    { holdings: [...closing.holdings, { isin: "US0079031078", quantity: "1" }] },
  ])("detects separate cash, savings and ISIN differences %#", async change => {
    const result = await summary().run({ simulate_month: { ...args, closing: { ...closing, ...change } } });
    expect(result.reconciliation.status).toBe("needs_review");
    expect(("holdings" in change ? result.reconciliation.holdings : result.reconciliation.cash).status).toBe("needs_review");
  });

  it("never attests a provisional window, an absent broker close or incomplete prior activity", async () => {
    const tool = summary();
    expect((await tool.run({ simulate_month: { ...args, closing: undefined } })).reconciliation).toMatchObject({
      status: "unverified", cash: { status: "unverified" }, entries: { status: "matches" }, investment_balance: { status: "matches" },
    });
    expect((await tool.run({ mcp_activity: { ...activity([sale, income], []), read_from: "2026-10-01" } })).reconciliation.cash.status).toBe("unverified");
    const date = "2026-10-30";
    const recent = await tool.run({ mcp_activity: { ...activity(), through: date }, simulate_month: { ...args, closing: { ...closing, date } } });
    expect(recent.reconciliation.status).toBe("unverified");
    const transfer = await tool.run({ mcp_activity: activity([sale, income, twinDeposit("2026-10-09T10:00:00Z", 10)]) });
    expect(transfer.reconciliation).toMatchObject({ status: "needs_review", entries: { transfer: 1 } });
  });

  it("keeps a third currency held before the replay period out of the EUR and USD comparison", async () => {
    const prior = twinIncome("2026-04-30T10:00:00Z", "Interest", "EUR", 1.25);
    const amount = { amount: 1.25, currency: "GBP" };
    prior.item.amount = amount;
    prior.item.details = { grossAmount: amount, netAmount: amount, originalCurrency: "GBP", payoutCurrency: "GBP" };
    const result = await summary().run({ mcp_activity: activity([sale, income], [...history, prior]) });
    expect(result.reconciliation).toMatchObject({ status: "unverified", cash: { status: "unverified", reason: expect.stringContaining("outside EUR and USD") } });
  });

  it("requires a real tax account and keeps fees off the income account", async () => {
    const withoutTax = Object.fromEntries(Object.entries(accounts).filter(([name]) => name !== "tax_account"));
    const missing = await summary().run({ simulate_month: { ...args, accounts: withoutTax } });
    expect(missing).toMatchObject({ category: "lightyear_simulation_refused", error: expect.stringContaining("tax_account") });
    const payment = twinIncome("2026-10-07T10:00:00Z", "Dividend", "USD", 12.5, 2.5);
    payment.item.details = { ...payment.item.details as object, fee: { amount: 1, currency: "USD" }, taxAmount: { amount: 1.5, currency: "USD" } };
    const overlap = await summary().run({ mcp_activity: activity([sale, payment]),
      simulate_month: { ...args, accounts: { ...accounts, distribution_fee_account: accounts.income_account } } });
    expect(overlap).toMatchObject({ category: "lightyear_simulation_refused", error: expect.stringContaining("deductions") });
  });

  it.each([
    { closing: { ...closing, account_id: "other" } },
    { closing: { ...closing, date: "2026-10-19" } },
    { closing: { ...closing, holdings: [...closing.holdings, ...closing.holdings] } },
    { closing: { ...closing, holdings: [{ isin, quantity: "0" }] } },
    { accounts: { ...accounts, broker_dimension_id: 20 } },
    { accounts: { ...accounts, investment_dimension_id: 22 } },
    { accounts: { ...accounts, tax_account: accounts.income_account } },
  ])("refuses ambiguous or unbalanced requests %#", async change => {
    const result = await summary().run({ simulate_month: { ...args, ...change } });
    expect(result).toMatchObject({ category: "lightyear_simulation_refused" });
    expect(result).not.toHaveProperty("simulated_close");
  });

  it("refuses activity from another account under the reviewed broker scope", async () => {
    const tool = summary();
    accountFacts.upsert([{ ...poolOpening(12500, 10000, "1.25", args.as_of), historical_review: {
      account_digest: "a".repeat(64), review_id: "b".repeat(64), as_of: args.as_of, reporting_method: "efs_fair_value", links: [],
      ledger_sha256: "c".repeat(64), positions_sha256: "d".repeat(64), investment_account: 1550, investment_dimension_id: null,
    } }]);
    expect(await tool.run()).toMatchObject({ category: "lightyear_simulation_refused", error: expect.stringContaining("reviewed opening") });
    expect(tool.api.journals.listAllWithPostings).not.toHaveBeenCalled();
  });
});
