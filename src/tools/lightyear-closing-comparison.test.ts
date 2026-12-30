import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, type Twin } from "../__fixtures__/lightyear-twin.js";
import { accountFacts } from "../lightyear/account-facts.js";
import { monthReference } from "../lightyear/movement-key.js";
import { withDigest } from "../lightyear/numbers.js";
import type { Journal } from "../types/api.js";
import type { LightyearMonthSimulationPayload } from "./lightyear-investments.js";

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
const posted = (journal: Journal, reference: string) => ({
  ...journal, document_number: withDigest("LY:" + reference, journal.effective_date, journal.postings, () => true),
});
const saleKey = "OR-20261006T100000-SELL-EUR-SAP-1";
const firstSale = (cost = 10, date = "2026-10-06") => posted(hand(2, date, posting(1120, 59), posting(8335, 1), posting(1550, -cost), posting(8330, cost - 60)), saleKey);
const opening = hand(1, "2026-03-31", posting(1120, 460), posting(1550, 40), posting(1020, -500));
const receipt = posted(hand(3, "2026-10-07", posting(1120, 8), posting(8610, 2), posting(8320, -10)), "IN-20261007T100000-DIVIDEND-USD-AMD");

function summary(journals: Journal[] = [opening, firstSale(), receipt]) {
  const tool = setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary",
    { file_path: undefined, simulate_month: args, mcp_activity: activity() }, { journals, fetch: rateFetch("1.25") });
  return { ...tool, async run(overrides: Record<string, unknown> = {}) {
    const before = tool.store.read();
    const { payload } = await tool.run(overrides);
    expect(tool.create).not.toHaveBeenCalled();
    expect(tool.store.read()).toEqual(before);
    expect(payload).not.toHaveProperty("plan_handle");
    return payload;
  } };
}
beforeEach(() => {
  freshBooks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(today + "T12:00:00Z"));
});
afterEach(forgetBooks);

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
