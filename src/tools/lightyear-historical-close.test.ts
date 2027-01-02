import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { rateFetch } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, twinRows } from "../__fixtures__/lightyear-twin.js";
import { factsOf } from "../lightyear/account-facts.js";
import { savePeriods, storedPeriods } from "../lightyear/cost-method-periods.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { checkHistoricalPositions } from "../lightyear/historical-positions.js";
import { withDigest } from "../lightyear/numbers.js";
import type { LightyearFxRevaluationPayload } from "./lightyear-fx-revaluation.js";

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
  it.each([[1550, 0], [1560, 1]])("lists an old purchase whose shares are not on a recognised investment account (%i)", async (account, count) => {
    const day = "2026-03-06", env = tool("revaluation", start("fifo", null, [{ ...hand(9001, "2026-03-01", posting(1120, 200), posting(1020, -200, 71)), operation_type: "TRANSACTION" as const },
      { ...hand(9002, day, posting(1120, -100), posting(account, 100)), title: "Lightyear Buy: 1.000000 SAP", document_number: "OR-ABCDEFGHI1" }]));
    const { payload } = await env.run({ ...opening(), ...activity([twinDeposit("2026-03-01T10:00:00Z", 200), twinOrder(day + "T10:00:00Z", "Buy", "SAP", 1, 100)]), expected_usd_holding: 0, historical_close: undefined });
    expect(payload, JSON.stringify(payload)).toMatchObject({ status: "would_store_opening", not_booked_count: count });
    expect(String(payload.note).includes("not recognised as investments")).toBe(count > 0);
  });

  it.each([99, 100])("checks repeated orders and FIFO with an initial deposit of €%i", async deposit => {
    const env = setup(deposit + 10), isin = "DE0007164600";
    const trades = [2.01, 2.05].map((price, i) => {
      const id = 9002 + i, day = "2026-03-0" + (6 + i);
      env.ledger.set(id, { ...hand(id, day, posting(1120, -price), posting(1550, price)), title: "aktsiad SAP+1", document_number: "OR-ABCDEFGHI1" });
      return twinOrder(day + "T10:00:00Z", "Buy", "SAP", 1, price);
    });
    const args = { ...opening(), ...activity([twinDeposit("2026-03-01T10:00:00Z", deposit), ...rows.slice(1), ...trades]),
      historical_close: { ...close, cash: [{ currency: "EUR", amount: deposit === 99 ? 0.94 : 1.94 }, close.cash[1]] } };
    const incorrect = (await env.run({ ...args, historical_close: close })).payload;
    expect(incorrect.historical_review_id).toBeUndefined();
    expect(incorrect.plan_handle).toBeUndefined();
    expect((await env.run({ ...args, historical_close: undefined })).payload.plan_handle).toBeUndefined();
    const first = (await env.run(args)).payload;
    expect(first, JSON.stringify(first)).toMatchObject({ status: "review", historical_review_id: expect.any(String) });
    if (deposit === 100) expect(first.historical_close).not.toHaveProperty("replay_failure");
    const lots = [201, 205].map((carrying_cents, i) => ({ carrying_cents, acquired_on: "2026-03-0" + (6 + i), quantity: "1", isin, reference: "LOT" + i }));
    const links = [{ journal_id: 9002, reference: "OR-20260306T100000-BUY-EUR-SAP-1" }, { journal_id: 9003, reference: "OR-20260307T100000-BUY-EUR-SAP-1" }];
    const positions = { investment_account: 1550, reporting_method: "efs_fair_value", holdings: [{ isin, quantity: "2" }],
      cost_basis: { method: "fifo", as_of, balances_and_fees_reconciled: true, complete_statement_confirmed: true, reconciliation_id: "CHECKED", lots } };
    const historical_review = { review_id: first.historical_review_id, owner_confirmed: true, links, positions };
    const before = env.ledger.get(9002)!;
    env.ledger.set(9002, { ...before, title: "aktsiad SAP +1" });
    expect((await env.run({ ...args, historical_review })).payload.plan_handle).toBeUndefined();
    env.ledger.set(9002, { ...before, parent_id: 9999 });
    const fresh = (await env.run(args)).payload.historical_review_id;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(first.historical_review_id);
    const correction = (await env.run({ ...args, historical_review: { ...historical_review, review_id: fresh } })).payload;
    expect(correction.status).toBe("review");
    expect(correction.plan_handle).toBeUndefined();
    env.ledger.set(9002, before);
    const dry = (await env.run({ ...args, historical_review })).payload;
    expect(dry, JSON.stringify(dry)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String),
      historical_review: { holdings: 1, carrying_cents: 406 } });
    const mismatch = { ...historical_review, positions: { ...positions, holdings: [{ isin, quantity: "1" }] } };
    const refused = (await env.run({ ...args, historical_review: mismatch })).payload;
    expect(refused.plan_handle).toBeUndefined();
    expect(refused.note).not.toContain("dry_run=false");
    const result = await env.run({ ...args, historical_review, dry_run: false, plan_handle: dry.plan_handle });
    expect(result.payload.status).toBe("opening_stored");
    expect(factsOf("lots")).toMatchObject([{ method: "fifo", as_of, lots, reconciliation_id: "CHECKED" }]);
    expect(storedPeriods()).toEqual([{ method: "fifo", from: null }]);
    expect(env.create).not.toHaveBeenCalled();

    // The trade tool must carry these approved lots without asking for them again.
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    const sale = twinOrder("2026-04-08T10:00:00Z", "Sell", "SAP", 1, 3.07);
    const period = { from: "2026-04-01", through: "2026-04-30", source: "mcp" } as const;
    const next = { ...input(period, [], [sale]), reporting_method: positions.reporting_method };
    const confirmed = { ...positions.cost_basis, as_of: period.from };
    const preview = (await sales.run(next)).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ plan_handle: expect.any(String),
      cost_basis: { method: "fifo", closing_lots: [lots[1]] }, results: [{ cost_basis: 2.01 }] });
    expect((await sales.run({ ...next, cost_basis: confirmed })).payload.plan_handle).toBeDefined();
    const firstLot = lots[0]!, lastLot = lots[1]!;
    for (const changes of [{ method: "weighted_average" }, { lots: [] },
      { lots: [{ ...firstLot, quantity: "1.000000001" }, lastLot] },
      { lots: [{ ...firstLot, carrying_cents: 202 }, { ...lastLot, carrying_cents: 204 }] }]) {
      const { payload } = await sales.run({ ...next, cost_basis: { ...confirmed, ...changes } });
      expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
      expect(payload.plan_handle).toBeUndefined();
    }
    const changed = await sales.run({ ...next, earlier_gains_method: { method: "weighted_average", owner_confirmed: true } });
    expect(changed.payload.plan_handle).toBeUndefined();
    expect(sales.create).not.toHaveBeenCalled();
    const booked = await sales.run({ ...next, dry_run: false, plan_handle: preview.plan_handle });
    expect(booked.payload, JSON.stringify(booked.payload)).toMatchObject({ created: 1 });
    const id = Math.max(...sales.ledger.keys());
    sales.ledger.get(id)!.registered = true;
    const after = { ...confirmed, as_of: "2026-04-08", lots: [lastLot] };
    expect((await sales.run({ ...next, cost_basis: after })).payload.plan_handle).toBeDefined();
    expect((await sales.run({ ...next, cost_basis: { ...after, lots: [{ ...lastLot, quantity: "2" }] } })).payload.plan_handle).toBeUndefined();
  });

  it.each([["cost", 1550, 8110], ["expenses", 8335, 8080]] as const)("follows the exchange fee of a dollar purchase where its own entry holds it: %s", async (_, account, carrying_cents) => {
    const day = "2026-03-06", isin = "US0079031078", numbered = (entry: ReturnType<typeof hand>, number: string) => ({ ...entry, operation_type: "ENTRY" as const, document_number: withDigest("LY:" + number, day, entry.postings, () => true) });
    const journals = [numbered(hand(9002, day, posting(account, 0.3), posting(1120, -0.3)), "CN-20260306T100000-CONVERSION-EUR-USD"), numbered(hand(9003, day, posting(1550, 80.8), posting(1120, -80.8)), "OR-20260306T100001-BUY-USD-AMD-1")];
    const statement = parseAccountStatement(lightyearStatementCsv(twinRows([twinDeposit("2026-03-01T10:00:00Z", 100), twinConversion(day + "T10:00:00Z", "EUR", 81.1, 101, 0.3), twinOrder(day + "T10:00:01Z", "Buy", "AMD", 1, 100, 1)])));
    const check = (cents: number) => checkHistoricalPositions({ investment_account: 1550, reporting_method: "efs_micro_abridged_cost", holdings: [{ isin, quantity: "1" }],
      cost_basis: { method: "fifo", as_of, balances_and_fees_reconciled: true, complete_statement_confirmed: true, reconciliation_id: "CHECKED", lots: [{ isin, reference: "LOT", acquired_on: day, quantity: "1", carrying_cents: cents }] } },
    { rows: statement, journals, scope: { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null }, as_of, investments: new Set([1550]), ecb: { fetch: rateFetch("1.25"), today: () => TODAY, now: () => new Date(TODAY + "T12:00:00Z"), cache: new Map() } });
    const good = await check(carrying_cents);
    expect(good, JSON.stringify(good)).toMatchObject({ ok: true, evidence: { carrying_cents } });
    expect(await check(carrying_cents === 8110 ? 8080 : 8110)).toMatchObject({ ok: false });
  });

  it("renews a ten-share review for a confirmed split and books fifteen shares on the first trading day", async () => {
    const env = setup(200), isin = "DE0007164600", first_day = "2026-04-01";
    const splits = [{ isin, first_day, new_shares: 2, old_shares: 1 }];
    const lots = ["2026-03-06", "2026-03-07"].map((acquired_on, i) =>
      ({ isin, acquired_on, reference: "LOT" + i, quantity: "5", carrying_cents: 5000 }));
    const purchases = lots.map(({ acquired_on }, i) => {
      const id = 9002 + i;
      env.ledger.set(id, { ...hand(id, acquired_on, posting(1120, -50), posting(1550, 50)), title: "aktsiad SAP+5", document_number: "OR-ABCDEFGHI1" });
      return twinOrder(acquired_on + "T10:00:00Z", "Buy", "SAP", 5, 10);
    });
    const prior = [twinDeposit("2026-03-01T10:00:00Z", 200), ...purchases];
    const args = { ...input({ ...period, source: "mcp", readFrom: period.from }, [], prior), mode: "opening", as_of,
      expected_usd_holding: 0, historical_close: { account_id: close.account_id, date: as_of, cash: [{ currency: "EUR", amount: 100 }], savings: [] } };
    const links = [{ journal_id: 9002, reference: "OR-20260306T100000-BUY-EUR-SAP-5" }, { journal_id: 9003, reference: "OR-20260307T100000-BUY-EUR-SAP-5" }];
    const positions = { investment_account: 1550, reporting_method: "efs_fair_value", holdings: [{ isin, quantity: "10" }],
      cost_basis: { method: "fifo", as_of, balances_and_fees_reconciled: true, complete_statement_confirmed: true, reconciliation_id: "CHECKED", lots } };
    const review = async (ratios?: typeof splits) => {
      const first = (await env.run(args)).payload;
      expect(first, JSON.stringify(first)).toMatchObject({ status: "review", historical_review_id: expect.any(String) });
      return { ...args, historical_review: { review_id: first.historical_review_id, owner_confirmed: true, links,
        positions: { ...positions, splits: ratios } } };
    };
    const initial = await review(), before = (await env.run(initial)).payload;
    expect(before, JSON.stringify(before)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String) });
    expect((await env.run({ ...initial, dry_run: false, plan_handle: before.plan_handle })).payload.status).toBe("opening_stored");
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    const sale = twinOrder(first_day + "T10:00:00Z", "Sell", "SAP", 15, 5.5);
    const april = { source: "mcp", from: first_day, through: "2026-04-30" } as const;
    const next = { ...input(april, [], [sale]), reporting_method: positions.reporting_method };
    const adjusted = lots.map(lot => ({ ...lot, quantity: "10" }));
    const held = (await sales.run(next)).payload;
    expect(held, JSON.stringify(held)).toMatchObject({ results: [{ status: "skipped" }] });
    expect(held.warnings).toContainEqual(expect.stringContaining("historical_review.positions.splits"));
    const override = (await sales.run({ ...next, cost_basis: { ...positions.cost_basis, lots: adjusted } })).payload;
    expect(override.error).toContain("historical_review.positions.splits");
    const renewed = await review(splits), dry = (await env.run(renewed)).payload;
    expect(dry, JSON.stringify(dry)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String),
      historical_review: { splits, next_opening: [{ isin, first_day, closing_quantity: "10", opening_quantity: "20", carrying_cents: 10000 }] } });
    const changed = await review([{ ...splits[0]!, new_shares: 3 }]);
    expect((await env.run({ ...changed, dry_run: false, plan_handle: dry.plan_handle })).payload.mutation_occurred).toBe(false);
    expect(factsOf("lots")[0]?.lots).toEqual(lots);
    const approved = (await env.run(renewed)).payload;
    expect((await env.run({ ...renewed, dry_run: false, plan_handle: approved.plan_handle })).payload.status).toBe("opening_stored");
    expect(factsOf("lots")[0]?.lots).toEqual(adjusted);
    expect(factsOf("start")[0]?.historical_review?.split_decisions_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(env.create).not.toHaveBeenCalled();

    const expected = { plan_handle: expect.any(String), results: [{ cost_basis: 75 }],
      cost_basis: { method: "fifo", closing_lots: [{ quantity: "5", carrying_cents: 2500 }] } };
    const preview = (await sales.run(next)).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject(expected);
    const doubled = { ...positions.cost_basis, lots: adjusted.map(lot => ({ ...lot, quantity: "20" })) };
    expect((await sales.run({ ...next, cost_basis: doubled })).payload.plan_handle).toBeUndefined();
    const history = (confirmed_opening?: unknown) => sales.run({ ...next, ...input({ ...april, readFrom: period.from }, [], [...prior, sale]),
      cost_basis: { method: "fifo", as_of, complete_statement_confirmed: true, reconciliation_id: "CHECKED", opening_from_history: { splits, confirmed_opening } } });
    const calculated = (await history()).payload;
    expect(calculated, JSON.stringify(calculated)).toMatchObject({ opening_confirmation: expect.any(String), holdings: [{ isin, quantity: "20" }] });
    expect((await history(calculated.opening_confirmation)).payload).toMatchObject(expected);
    const booked = await sales.run({ ...next, dry_run: false, plan_handle: preview.plan_handle });
    expect(booked.payload, JSON.stringify(booked.payload)).toMatchObject({ created: 1 });
    const saleId = Math.max(...sales.ledger.keys()), sold = sales.ledger.get(saleId)!;
    env.ledger.set(saleId, { ...sold, registered: true, operation_type: "ENTRY" });
    const after = { ...args, ...input({ ...april, from: period.from, readFrom: period.from }, [], [...prior, sale]), as_of: april.through,
      historical_close: { ...args.historical_close, date: april.through, cash: [{ currency: "EUR", amount: 182.5 }] } };
    const checked = (await env.run(after)).payload;
    expect(checked, JSON.stringify(checked)).toMatchObject({ status: "review", historical_review_id: expect.any(String) });
    const remaining = { ...positions, holdings: [{ isin, quantity: "5" }], cost_basis: { ...positions.cost_basis,
      as_of: april.through, lots: [{ ...lots[1]!, carrying_cents: 2500 }] } };
    const later = { review_id: checked.historical_review_id, owner_confirmed: true, links, positions: remaining };
    expect((await env.run({ ...after, historical_review: later })).payload.plan_handle).toBeUndefined();
    const valid = (await env.run({ ...after, historical_review: { ...later, positions: { ...remaining, splits } } })).payload;
    expect(valid, JSON.stringify(valid)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String),
      historical_review: { carrying_cents: 2500, splits } });
    expect(valid.historical_review).not.toHaveProperty("next_opening");
  });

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
    expect(payload.historical_review_id).toBeUndefined();
    expect(payload.plan_handle).toBeUndefined();
  });

  it("reviews distinct receipts, binds the whole approval and requires fresh evidence after a document edit", async () => {
    const env = setup(103);
    for (const account of await env.api.readonly.getAccounts()) if (account.id === 8400) account.account_type_est = "Tulud";
    const args = { ...opening(), ...activity([...rows, twinIncome("2026-03-06T10:00:00Z", "Interest", "EUR", 2)]),
      historical_close: { ...close, cash: [{ currency: "EUR", amount: 7 }, close.cash[1]] } };
    for (const [id, day, amount] of [[9002, "2026-03-03", 6], [9003, "2026-03-06", 2]] as const) {
      env.ledger.set(id, { ...hand(id, day, posting(1120, amount), posting(8400, -amount)), title: "Interest", document_number: "IN-ABCDEFGHI1" });
    }
    const preview = async () => (await env.run(args)).payload as Partial<LightyearFxRevaluationPayload>;
    const first = await preview();
    expect(first, JSON.stringify(first)).toMatchObject({ status: "review", historical_review_id: expect.any(String),
      opening_anomalies: { reused_references: [{ document_number: "IN-ABCDEFGHI1", journal_ids: [9002, 9003] }] } });
    expect(first.plan_handle).toBeUndefined();
    const links = [{ journal_id: 9002, reference: "IN-20260303T100000-INTEREST-EUR" }, { journal_id: 9003, reference: "IN-20260306T100000-INTEREST-EUR" }];
    const positions = { investment_account: 1550, reporting_method: "efs_fair_value", holdings: [],
      cost_basis: { method: "fifo", as_of, balances_and_fees_reconciled: true, complete_statement_confirmed: true, reconciliation_id: "CHECKED", lots: [] } };
    const historical_review = { review_id: first.historical_review_id, owner_confirmed: true, links, positions };
    const reviewed = { ...args, historical_review };
    for (const changes of [{ links: links.slice(1) }, { review_id: "0".repeat(64) }, { owner_confirmed: false },
      { positions: { ...positions, investment_account: 1120 } }, { positions: { ...positions, investment_dimension_id: 71 } },
      { links: links.map(l => ({ ...l, reference: links[0]!.reference })) }]) {
      expect((await env.run({ ...args, historical_review: { ...historical_review, ...changes } })).payload.plan_handle).toBeUndefined();
    }
    const { payload } = await env.run(reviewed);
    expect(payload, JSON.stringify(payload)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String),
      historical_review: { resolved_count: 1, journal_ids: [9002, 9003], holdings: 0, carrying_cents: 0 } });
    expect(factsOf("start")).toEqual([]);
    savePeriods([{ method: "weighted_average", from: null }], TODAY);
    const incompatible = await preview();
    expect(incompatible.historical_review_id).toBeUndefined();
    expect(incompatible.plan_handle).toBeUndefined();
    expect(incompatible.review_reason?.detail).toContain("weighted-average");
    savePeriods([], TODAY);
    const original = env.ledger.get(9003)!;
    env.ledger.set(9003, { ...original, title: "Intress" });
    const stale = await env.run({ ...reviewed, dry_run: false, plan_handle: payload.plan_handle });
    expect(stale.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(factsOf("start")).toEqual([]);
    env.ledger.set(9003, original);
    const handle = (await env.run(reviewed)).payload.plan_handle;
    expect((await env.run({ ...reviewed, dry_run: false, plan_handle: handle })).payload.status).toBe("opening_stored");
    expect(factsOf("start")[0]?.historical_review?.review_id).toBe(first.historical_review_id);
    expect(factsOf("start")[0]?.historical_review?.links).toEqual(links);
    expect(factsOf("start")[0]?.historical_review?.account_digest).toMatch(/^[a-f0-9]{64}$/);
    const wrongAccount = { ...args, mcp_activity: { ...args.mcp_activity, account_id: "other-account" },
      historical_close: { ...args.historical_close, account_id: "other-account" } };
    expect((await env.run(wrongAccount)).payload.historical_review_id).toBeUndefined();
    const later = { ...args, as_of: "2026-04-01", mcp_activity: { ...args.mcp_activity, through: "2026-04-01" } };
    expect((await env.run({ ...later, historical_close: undefined })).payload.plan_handle).toBeUndefined();
    expect((await env.run({ ...later, historical_close: { ...args.historical_close, date: later.as_of } })).payload.historical_review_id).toBeDefined();
    env.ledger.set(9003, { ...original, document_number: "IN-ABCDEFGHI2" });
    expect((await env.run(wrongAccount)).payload.historical_review_id).toBeUndefined();
    const blocked = await env.run({ ...args, historical_close: undefined });
    expect(blocked.payload.status).toBe("review");
    expect(blocked.payload.plan_handle).toBeUndefined();
    const fresh = await preview();
    expect(fresh.plan_handle).toBeUndefined();
    expect(fresh.historical_review_id).not.toBe(first.historical_review_id);
    const replacement = { ...args, historical_review: { ...historical_review, review_id: fresh.historical_review_id, links: [] } };
    const again = (await env.run(replacement)).payload;
    expect(again, JSON.stringify(again)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String) });
    expect((await env.run({ ...replacement, dry_run: false, plan_handle: again.plan_handle })).payload.status).toBe("opening_stored");
    expect(env.create).not.toHaveBeenCalled();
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
      opening_anomalies: { blocking_count: 1, counts: { reused_reference: 1 }, blocking_journal_ids: [9002, 9003] },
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
