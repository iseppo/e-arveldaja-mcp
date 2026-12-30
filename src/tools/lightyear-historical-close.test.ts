import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinDeposit, twinIncome, twinOrder, twinPages } from "../__fixtures__/lightyear-twin.js";
import { factsOf } from "../lightyear/account-facts.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
});
afterEach(forgetBooks);

const as_of = "2026-03-31";
const period = { source: "csv", from: "2020-01-01", through: as_of } as const;
// Savings sweep before the interest arrives. The first replay stops at −€1.
const rows = [
  twinDeposit("2026-03-01T10:00:00Z", 99),
  twinOrder("2026-03-02T10:00:00Z", "Buy", "BRICEKSP", 100, 1),
  twinIncome("2026-03-03T10:00:00Z", "Interest", "EUR", 6),
  twinIncome("2026-03-04T10:00:00Z", "Dividend", "USD", 5),
  twinOrder("2026-03-05T10:00:00Z", "Buy", "ICSUSSDP", 3, 1),
];
const close = {
  account_id: "acct-example", date: as_of,
  cash: [{ currency: "EUR", amount: 5 }, { currency: "USD", amount: 2 }],
  savings: [
    { currency: "EUR", amount: 100, instrumentId: "BRICEKSP", type: "MUTUAL_FUND" },
    { currency: "USD", amount: 3, instrumentId: "ICSUSSDP", type: "MUTUAL_FUND" },
  ],
};
function activity(twins = rows, from: string = period.from) {
  const pages = twinPages(twins).map(({ page, response }) => {
    const { instruments } = response;
    return { page, response: { ...response, instruments: {
      ...instruments,
      BRICEKSP: { ...instruments.BRICEKSP, type: "MUTUAL_FUND" },
      ICSUSSDP: { ...instruments.ICSUSSDP, type: "MUTUAL_FUND" },
    } } };
  });
  return { mcp_activity: { account_id: close.account_id, from, read_from: from, through: as_of, booked_through: TODAY, reconciled: true, pages } };
}
const opening = () => ({ ...activity(), mode: "opening", as_of, expected_usd_holding: 5, historical_close: close });
// €105 plus $5 at 1.25 USD/EUR. An equal bank transfer cannot prove the two income entries.
const journal = (amount: number) => ({
  ...hand(9001, as_of, posting(1120, amount), posting(1020, -amount, 71)), operation_type: "TRANSACTION" as const,
});
const setup = (balance = 109) => tool("revaluation", start("fifo", null, [journal(balance)]));

describe("Lightyear historical close for the first opening", () => {
  it("checks a second savings ID by fill date even when settled after the close", async () => {
    const env = setup();
    const read = (id: string, day: string) => {
      const later = twinOrder(day + "T10:00:00Z", "Buy", "BRICEKSP", 99, 1, 0, "2026-04-01T10:00:00Z");
      later.item.instrumentId = id;
      const sale = twinOrder("2026-03-04T11:00:00Z", "Sell", "BRICEKSP", 99, 1);
      const data = activity(day <= as_of ? [...rows, sale, later] : [...rows, later]);
      for (const { response } of data.mcp_activity.pages) Object.assign(response.instruments, { other: response.instruments.BRICEKSP });
      return env.run({ ...opening(), ...data, dry_run: true });
    };
    expect((await read("BRICEKSP", as_of)).payload.status).toBe("would_store_opening");
    expect((await read("other", "2026-04-01")).payload.status).toBe("would_store_opening");
    const { payload } = await read("other", as_of);
    expect(payload.status).toBe("review");
    expect(payload.plan_handle).toBeUndefined();
  });

  it("holds an inverted sale even if an offsetting transfer restores the exact close", async () => {
    const env = setup(115), day = "2026-03-08";
    const trades = [twinOrder(day + "T11:00:00Z", "Buy", "SAP", 1, 3.07), twinOrder(day + "T12:00:00Z", "Sell", "SAP", 1, 3)];
    for (const [id, price] of [[9002, 3.07], [9003, 3]] as const) {
      env.ledger.set(id, { ...hand(id, day, posting(1120, -price), posting(1550, price)), title: "aktsiad SAP+1", document_number: "" });
    }
    const { payload } = await env.run({ ...opening(), ...activity([...rows, ...trades]), not_booked_kind: "income",
      historical_close: { ...close, cash: [{ currency: "EUR", amount: 4.93 }, close.cash[1]] } });
    expect(payload, JSON.stringify(payload)).toMatchObject({ status: "review", carrying_value_difference: 0,
      opening_anomalies: { blocking_count: 1, samples: [{ kind: "reversed_trade", journal_id: 9003 }] } });
    expect(payload.plan_handle).toBeUndefined();
  });

  it("holds reused documents across all pages and rechecks them before saving an approved opening", async () => {
    const env = setup(98), args = opening();
    const income = (id: number, amount: number, document_number: string) => ({
      ...hand(id, as_of, posting(1120, amount), posting(8330, -amount)), document_number,
    });
    env.ledger.set(9002, income(9002, 5, "IN-ABCDEFGHI1"));
    env.ledger.set(9003, income(9003, 6, "IN-ABCDEFGHI2"));
    const { payload } = await env.run(args);
    expect(payload.plan_handle, JSON.stringify(payload)).toBeDefined();
    env.ledger.set(9003, income(9003, 6, "LY:IN-ABCDEFGHI1"));
    const blocked = await env.run({ ...args, not_booked_kind: "income" });
    expect(blocked.payload).toMatchObject({ status: "review", carrying_value_difference: 0,
      opening_anomalies: { blocking_count: 1, counts: { reused_reference: 1 } },
      not_booked_view: { kind: "income", page: 1 } });
    expect(blocked.payload.plan_handle).toBeUndefined();
    const result = await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle });
    expect(result.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(factsOf("start")).toEqual([]);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("keeps the replay failure visible and saves the reconciled cash and units only after approval", async () => {
    const env = setup(), args = opening();
    const failure = { currency: "EUR", reason: "negative_cash", cash_cents: -100 };
    const held = await env.run({ ...args, historical_close: undefined });
    expect(held.payload).toMatchObject({ status: "review", carrying_value_unavailable: { replay_failure: failure } });
    expect(held.payload.plan_handle).toBeUndefined();
    const { payload } = await env.run(args);
    expect(payload, JSON.stringify(payload)).toMatchObject({
      status: "would_store_opening", books_carrying_value: 4, carrying_value_difference: 0,
      usd_amount: 5, not_booked_count: 2, plan_handle: expect.any(String),
      historical_close: { source: "getBalanceHistory", date: as_of, eur_cash: 5, eur_savings: 100, usd_holding: 5, replay_failure: failure },
    });
    expect(payload.note).not.toMatch(/pass carrying_eur|in residual_eur/);
    expect(factsOf("start")).toEqual([]);
    const result = await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle });
    expect(result.payload.status).toBe("opening_stored");
    expect(factsOf("start")).toMatchObject([{ as_of, usd_cents: 500, eur_cents: 400, eur_position: { cash_cents: 500, fund_units_cents: 10000 } }]);
    expect(env.create).not.toHaveBeenCalled();
    const repeat = await env.run(args);
    expect(repeat.payload.status).toBe("review");
    expect(repeat.payload.plan_handle).toBeUndefined();
  });

  it("keeps proximity-only income unverified without counting internal sweeps", async () => {
    const env = setup();
    env.ledger.set(9001, { ...journal(109), operation_type: "ENTRY" });
    const { payload } = await env.run(opening());
    expect(payload).toMatchObject({ status: "would_store_opening", not_booked_count: 2,
      historical_close: { proximity_only_count: 2, proximity_examples: [
        expect.stringContaining("Dividend AMD 5.00 USD"), expect.stringContaining("Interest 6.00 EUR"),
      ] } });
    expect(payload.needs_decision).toBeUndefined();
    expect(payload.plan_handle).toBeDefined();
    const stale = await env.run({ ...opening(), own_entries: [{ journal_id: 9001, question_id: "stale", books: [] }] });
    expect(stale.payload.category).toBe("lightyear_own_entries");
    expect(stale.payload.plan_handle).toBeUndefined();
    expect(factsOf("start")).toEqual([]);
  });

  it("requires a real broker ledger even if the closing cash is zero", async () => {
    const twins = [...rows.slice(0, 3), twinOrder("2026-03-08T10:00:00Z", "Sell", "BRICEKSP", 100, 1),
      twinDeposit("2026-03-09T10:00:00Z", -105)];
    const env = setup();
    env.ledger.delete(9001);
    const { payload } = await env.run({ ...opening(), ...activity(twins), expected_usd_holding: 0,
      historical_close: { ...close, cash: [], savings: [] } });
    expect(payload).toMatchObject({ status: "review", carrying_value_unavailable: { reason: "broker_ledger_missing" } });
    expect(payload.plan_handle).toBeUndefined();
  });

  it("holds a conflicting named entry despite matching closing totals", async () => {
    const env = setup();
    env.ledger.set(9001, { ...journal(109), operation_type: "ENTRY", document_number: "LY:IN-20260303T100000-INTEREST-EUR" });
    const { payload } = await env.run(opening());
    expect(payload).toMatchObject({ status: "review", carrying_value_difference: 0,
      needs_decision: [{ journal_id: 9001, question_id: expect.any(String) }] });
    expect(payload.plan_handle).toBeUndefined();
    const filtered = await env.run({ ...opening(), not_booked_kind: "trades" });
    expect(filtered.payload.needs_decision).toBeUndefined();
    expect(filtered.payload.review_reason).toMatchObject({ detail: expect.stringContaining("without not_booked filters") });
    expect(filtered.payload.review_reason).toMatchObject({ detail: expect.not.stringContaining("own_entries") });
  });

  it("checks a zero USD close and an empty income view against the full ledger", async () => {
    const args = { ...opening(), ...activity(rows.slice(0, 3)), expected_usd_holding: 0,
      historical_close: { ...close, cash: close.cash.slice(0, 1), savings: close.savings.slice(0, 1) },
      not_booked_year: "2025" };
    const { payload } = await setup(105).run(args);
    expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 0, not_booked_count: 1, not_booked_view: { count: 0 } });
    expect(payload.plan_handle).toBeDefined();
    const mismatch = await setup(104.99).run(args);
    expect(mismatch.payload).toMatchObject({ status: "review", carrying_value_difference: -0.01 });
    expect(mismatch.payload.plan_handle).toBeUndefined();
  });

  it("holds a one-cent ledger difference even when the preview hides both receipts", async () => {
    const env = setup(108.99);
    const { payload } = await env.run({ ...opening(), not_booked_kind: "trades" });
    expect(payload).toMatchObject({ status: "review", carrying_value_difference: -0.01 });
    expect(payload.plan_handle).toBeUndefined();
    expect(factsOf("start")).toEqual([]);
  });

  it.each([
    ["another account", { account_id: "acct-other" }],
    ["another day", { date: "2026-03-30" }],
    ["wrong cash and savings split", { cash: [{ currency: "EUR", amount: 6 }, close.cash[1]], savings: [{ ...close.savings[0], amount: 99 }, close.savings[1]] }],
    ["missing USD cash", { cash: [close.cash[0]] }],
    ["unrecognized fund", { savings: [{ ...close.savings[0], instrumentId: "unknown" }, close.savings[1]] }],
  ] as const)("refuses %s", async (_, changes) => {
    const env = setup();
    const { payload } = await env.run({ ...opening(), historical_close: { ...close, ...changes } });
    expect(payload.status).toBe("review");
    expect(payload.plan_handle).toBeUndefined();
    expect(factsOf("start")).toEqual([]);
  });

  it("requires full MCP history and a first opening without a carrying override", async () => {
    const env = setup();
    for (const changes of [
      { ...input(period, [], rows), mcp_activity: undefined }, { carrying_eur: 4 }, { mode: "revalue" },
    ]) {
      const { payload } = await env.run({ ...opening(), ...changes });
      expect(payload.category).toBe("invalid_arguments");
      expect(payload.plan_handle).toBeUndefined();
    }
    const { payload } = await env.run({ ...opening(), ...activity(rows, "2026-03-01") });
    expect(payload.plan_handle).toBeUndefined();
    expect(factsOf("start")).toEqual([]);
  });

  it.each(["removed close", "changed books", "changed activity with unchanged totals"])("invalidates approval after %s", async change => {
    const env = setup(), args = opening();
    const { payload } = await env.run(args);
    expect(payload.plan_handle).toBeDefined();
    if (change === "changed books") env.ledger.set(9001, journal(109.01));
    const changes = change === "removed close" ? { historical_close: undefined } :
      change === "changed books" ? {} : activity([...rows, twinDeposit("2026-03-10T10:00:00Z", 1), twinDeposit("2026-03-11T10:00:00Z", -1)]);
    const result = await env.run({ ...args, ...changes, dry_run: false, plan_handle: payload.plan_handle });
    expect(result.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(factsOf("start")).toEqual([]);
    expect(env.create).not.toHaveBeenCalled();
  });
});
