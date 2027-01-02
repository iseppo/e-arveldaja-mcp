import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, twinRows } from "../__fixtures__/lightyear-twin.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";
import { costMethodPeriods } from "../lightyear/cost-method-periods.js";
import { withDigest } from "../lightyear/numbers.js";
import type { LightyearFxRevaluationPayload } from "./lightyear-fx-revaluation.js";
import type { LightyearMonthSimulationPayload } from "./lightyear-month-simulation.js";
import { MAX_JSON_INPUT_SIZE } from "./crud/shared.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
});
afterEach(forgetBooks);

const as_of = "2026-03-31", isin = "DE0007164600", readFrom = "2020-01-01";
const activity = [
  twinDeposit("2026-03-01T10:00:00Z", 1000),
  twinOrder("2026-03-03T10:00:00Z", "Buy", "SAP", 2, 100),
  twinOrder("2026-03-04T10:00:00Z", "Buy", "SAP", 1, 120),
  twinOrder("2026-03-05T10:00:00Z", "Sell", "SAP", 1, 130),
  twinOrder("2026-03-06T10:00:00Z", "Sell", "SAP", 1, 70),
];
const reference = (index: number) => activity[index]!.rows[0]![1]!;
const csv = (rows = activity) => "base64:csv:" + Buffer.from(lightyearStatementCsv(twinRows(rows))).toString("base64");
type Env = ReturnType<typeof tool>;
const journals = [
  { ...hand(9011, "2026-03-01", posting(1120, 1000), posting(1020, -1000, 71)), operation_type: "TRANSACTION" },
  { ...hand(9012, "2026-03-03", posting(1120, -200), posting(1550, 200)), title: "aktsiad SAP +2", document_number: reference(1) },
  { ...hand(9013, "2026-03-04", posting(1120, -120), posting(1550, 120)), title: "aktsiad SAP +1", document_number: reference(2) },
  // Reused document number and a sale entered with the wrong sign.
  { ...hand(9014, "2026-03-05", posting(1550, 130), posting(1120, -130)), title: "aktsiad SAP +1", document_number: reference(1) },
  { ...hand(9015, "2026-03-06", posting(1120, 70), posting(1550, -100), posting(8335, 30)), title: "aktsiad SAP -1", document_number: reference(4) },
  { ...hand(9016, "2026-03-20", posting(1120, 230), posting(1550, -230)), title: "Historical cost adjustment" },
  { ...hand(9017, "2026-03-20", posting(1120, 30), posting(8330, -30)), title: "Historical result adjustment" },
  { ...hand(9018, "2026-03-22", posting(1550, 40), posting(1020, -40, 71)), operation_type: "TRANSACTION" },
];
async function setup(brokerType = "Varad") {
  const env = tool("revaluation", start("fifo", null, journals));
  const chart: { id: number; account_type_est?: string }[] = await env.api.readonly.getAccounts();
  for (const account of chart) {
    if (account.id === 1120) account.account_type_est = brokerType;
    if (account.id === 1550) account.account_type_est = "Varad";
    if ([8320, 8330, 8400].includes(account.id)) account.account_type_est = "Tulud";
    if ([8335, 8610].includes(account.id)) account.account_type_est = "Kulud";
  }
  return env;
}

function repost(env: Env, id: number, ...lines: ReturnType<typeof posting>[]) {
  const journal = env.ledger.get(id)!;
  journal.postings = hand(id, journal.effective_date, ...lines).postings;
}

const lot = { isin, reference: reference(2), acquired_on: "2026-03-04", quantity: "1", carrying_cents: 12000 };
const reporting_method = "efs_fair_value";
const positions = { investment_account: 1550, reporting_method, holdings: [{ isin, quantity: "1" }], no_split_isins: [isin],
  cost_basis: { method: "fifo", as_of, balances_and_fees_reconciled: true, complete_statement_confirmed: true, reconciliation_id: "MARCH", lots: [lot] } };
const delta = { reference: reference(3), investment_cents: -23000, broker_cents: 26000 };
const group = { evidence_id: "REVIEW-1", journal_ids: [9016, 9017], sales: [delta], cash: [] };
const proposal = (rows = activity) => ({ statement_path: csv(rows), positions, unrelated_journal_ids: [9018],
  links: [{ reference: reference(1), journal_id: 9012 }, { reference: reference(3), journal_id: 9014 }],
  missing_sales: [], offsets: [group] });
const base = (rows = activity, amount = 880) => ({ ...input({ from: readFrom, readFrom, through: as_of, source: "mcp" }, [], rows), mode: "opening", as_of,
  historical_close: { account_id: "acct-example", date: as_of, cash: [{ currency: "EUR", amount }], savings: [] } });
const next = () => ({ ...input({ from: "2026-04-01", readFrom, through: "2026-04-30", source: "mcp" }, [],
  [...activity, twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 130)]), reporting_method });

async function approve(env: Env, request = { ...base(), closed_period: proposal() },
  counts = { linked_receipts: 0, sale_differences: 1 }) {
  const initial: LightyearFxRevaluationPayload = (await env.run(request)).payload as LightyearFxRevaluationPayload;
  expect(initial, JSON.stringify(initial)).toMatchObject({ status: "review", closed_period: {
    review_id: expect.stringMatching(/^[a-f0-9]{64}$/), carrying_cents: 12000, unrelated_cents: 4000, registered_cents: 16000, ...counts,
  } });
  expect(initial.plan_handle).toBeUndefined();
  const closed_period = { ...request.closed_period, approval: { review_id: initial.closed_period!.review_id, owner_confirmed: true } };
  const preview = (await env.run({ ...request, closed_period })).payload;
  expect(preview, JSON.stringify(preview)).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String) });
  expect(factsOf("start")).toHaveLength(0);
  return { ...request, closed_period, dry_run: false, plan_handle: preview.plan_handle };
}

async function expectHeld(env: Env, closed_period: unknown = proposal(), request = base()) {
  const { payload } = await env.run({ ...request, closed_period });
  expect(payload).not.toHaveProperty("closed_period.review_id");
  expect(payload.plan_handle).toBeUndefined();
  expect(factsOf("start")).toHaveLength(0);
  expect(env.create).not.toHaveBeenCalled();
}

function netDistribution(env: Env, currency: "EUR" | "USD", fee = 10, tax = 0, cash = currency === "USD" ? 8 : 10) {
  const extra = twinIncome("2026-03-10T12:00:00Z", "Distribution", currency, (1000 + fee + tax) / 100, (fee + tax) / 100);
  const row = extra.rows[0]!;
  row[10] = (fee / 100).toFixed(2);
  row[12] = (tax / 100).toFixed(2);
  Object.assign(extra.item.details as object, { fee: { amount: fee / 100, currency }, taxAmount: { amount: tax / 100, currency } });
  const rows = [...activity, extra];
  if (currency === "USD") rows.push(twinConversion("2026-03-10T13:00:00Z", "USD", 10, cash));
  const original = proposal(rows), link = { journal_id: 9019, reference: row[1]! };
  env.ledger.set(9019, { ...hand(9019, "2026-03-10", posting(1120, cash), posting(8320, -cash)),
    title: row[2] + " " + currency, document_number: link.reference });
  const linked = (net_fee_evidence?: { evidence_id: string; fee_cents: number }) => ({
    ...original, links: [...original.links, { ...link, net_fee_evidence }],
  });
  return { request: base(rows, (88000 + Math.round(cash * 100)) / 100), linked, rows };
}

describe("review of a closed Lightyear period", () => {
  it("allows inspection before any owner attestations and requires each one to save the same evidence", async () => {
    const env = await setup(), { mcp_activity } = input({ from: readFrom, readFrom, through: as_of, source: "mcp" }, [], activity);
    const { reconciled: _reconciled, ...fresh } = mcp_activity as Record<string, unknown>;
    const { balances_and_fees_reconciled: _fees, complete_statement_confirmed: _full, ...cost_basis } = positions.cost_basis;
    const closed_period = { ...proposal(), positions: { ...positions, cost_basis } };
    const initial = (await env.run({ ...base(), mcp_activity: fresh, closed_period })).payload as LightyearFxRevaluationPayload;
    expect(initial, JSON.stringify(initial)).toMatchObject({ status: "review", closed_period: { review_id: expect.any(String) } });
    expect(initial.plan_handle).toBeUndefined();
    const approval = { review_id: initial.closed_period!.review_id, owner_confirmed: true };
    for (const flags of [{}, { balances_and_fees_reconciled: true }, { complete_statement_confirmed: true }]) {
      const partial = { ...closed_period, approval, positions: { ...positions, cost_basis: { ...cost_basis, ...flags } } };
      expect((await env.run({ ...base(), closed_period: partial })).payload.plan_handle).toBeUndefined();
    }
    const request = { ...base(), closed_period: { ...proposal(), approval } };
    expect((await env.run({ ...request, mcp_activity: fresh })).payload.plan_handle).toBeUndefined();
    expect((await env.run(request)).payload).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String) });
    expect(factsOf("start")).toHaveLength(0);
  });

  it("keeps historical deficits on other holdings explicit even if the ending balance recovers", async () => {
    const env = await setup();
    env.ledger.set(9019, { ...hand(9019, "2026-03-08", posting(1550, 10), posting(1020, -10, 71)), operation_type: "TRANSACTION" });
    env.ledger.set(9020, { ...hand(9020, "2026-03-09", posting(1550, -10.01), posting(1020, 10.01, 71)), operation_type: "TRANSACTION" });
    repost(env, 9018, posting(1550, 40.01), posting(1020, -40.01, 71));
    const closed_period = { ...proposal(), unrelated_journal_ids: [9020, 9018, 9019] };
    const initial = (await env.run({ ...base(), closed_period })).payload as LightyearFxRevaluationPayload;
    const deficit = { as_of: "2026-03-09", cents: -1 };
    expect(initial, JSON.stringify(initial)).toMatchObject({ status: "review", closed_period: {
      unrelated_first_negative: deficit, unrelated_cents: 4000, carrying_cents: 12000 } });
    const request = (unrelated_first_negative?: typeof deficit) => ({ ...base(), closed_period: { ...closed_period,
      approval: { review_id: initial.closed_period!.review_id, owner_confirmed: true, unrelated_first_negative } } });
    for (const wrong of [undefined, { ...deficit, cents: -2 }, { ...deficit, as_of: "2026-03-10" }])
      expect((await env.run(request(wrong))).payload.plan_handle).toBeUndefined();
    const preview = (await env.run(request(deficit))).payload;
    expect(preview).toMatchObject({ status: "would_store_opening", plan_handle: expect.any(String) });
    expect((await env.run({ ...request(deficit), dry_run: false, plan_handle: preview.plan_handle })).payload.status).toBe("opening_stored");
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    sales.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    expect((await sales.run(next())).payload).toMatchObject({ new_entries: 1, results: [{ cost_basis: 120 }] });
  });

  it("requires a matching EUR purchase schedule for USD orders even if the total is unchanged", async () => {
    const env = await setup();
    const rows = [activity[0]!, twinConversion("2026-03-02T10:00:00Z", "EUR", 200, 250),
      twinOrder("2026-03-02T11:00:00Z", "Buy", "AMD", 1, 100), twinOrder("2026-03-02T12:00:00Z", "Buy", "MSFT", 1, 150)];
    for (const id of [9014, 9015, 9016, 9017, 9018]) env.ledger.delete(id);
    const lots = rows.slice(2).map((order, i) => {
      const [, reference, ticker, isin] = order.rows[0]!, cost = i ? 120 : 80;
      env.ledger.set(9012 + i, { ...hand(9012 + i, "2026-03-02", posting(1550, cost), posting(1120, -cost)),
        document_number: reference, title: "aktsiad " + ticker + " +1" });
      return { reference, isin, quantity: "1", acquired_on: "2026-03-02", carrying_cents: cost * 100 };
    });
    const links = lots.map(({ reference, isin, quantity, carrying_cents }, i) => ({ journal_id: 9012 + i, reference,
      order_evidence: { evidence_id: "USD-PURCHASES", isin, quantity, investment_cents: carrying_cents } }));
    const closed_period = { ...proposal(rows), links, unrelated_journal_ids: [], offsets: [],
      positions: { investment_account: 1550, reporting_method, holdings: lots.map(({ isin, quantity }) => ({ isin, quantity })),
        cost_basis: { ...positions.cost_basis, lots } } };
    const request = base(rows, 800);
    await expectHeld(env, { ...closed_period, links: [] }, request);
    const preview = (await env.run({ ...request, closed_period })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ closed_period: { review_id: expect.any(String), carrying_cents: 20000 } });
    repost(env, 9012, posting(1550, 1), posting(1120, -1));
    repost(env, 9013, posting(1550, 199), posting(1120, -199));
    await expectHeld(env, { ...closed_period, positions: { ...closed_period.positions, cost_basis: { ...positions.cost_basis,
      lots: lots.map((lot, index) => ({ ...lot, carrying_cents: index ? 19900 : 100 })) } } }, request);
  });

  it.each([[0.3, 8030], [0, 8000]])("adds the exchange fee of %d EUR that its own entry holds to the cost of the dollar purchase", async (held, carrying_cents) => {
    const env = await setup();
    const rows = [activity[0]!, twinConversion("2026-03-02T10:00:00Z", "EUR", 80.3, 100, 0.3), twinOrder("2026-03-02T10:00:01Z", "Buy", "AMD", 1, 100)];
    for (const id of [9013, 9014, 9015, 9016, 9017, 9018]) env.ledger.delete(id);
    const [, reference, , isin] = rows[2]!.rows[0]!, numbered = (journal: ReturnType<typeof hand>, number: string) => ({ ...journal, document_number: withDigest("LY:" + number, journal.effective_date, journal.postings, id => id !== 8335) });
    const fee = (amount: number) => numbered(hand(9013, "2026-03-02", posting(held ? 1550 : 8335, amount), posting(1120, -amount)), "CN-20260302T100000-CONVERSION-EUR-USD");
    env.ledger.set(9012, { ...hand(9012, "2026-03-02", posting(1550, 80), posting(1120, -80)), document_number: reference!, title: "aktsiad AMD +1" });
    env.ledger.set(9013, fee(0.3));
    const lot = { reference: reference!, isin: isin!, quantity: "1", acquired_on: "2026-03-02", carrying_cents };
    const closed_period = { ...proposal(rows), unrelated_journal_ids: [], offsets: [],
      links: [{ journal_id: 9012, reference, order_evidence: { evidence_id: "USD-PURCHASES", isin, quantity: "1", investment_cents: 8000 } }],
      positions: { investment_account: 1550, reporting_method: "efs_micro_abridged_cost", holdings: [{ isin, quantity: "1" }], cost_basis: { ...positions.cost_basis, lots: [lot] } } };
    const request = base(rows, 919.7), preview = (await env.run({ ...request, closed_period })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ closed_period: { review_id: expect.any(String), carrying_cents } });
    await expectHeld(env, { ...closed_period, positions: { ...closed_period.positions, cost_basis: { ...positions.cost_basis, lots: [{ ...lot, carrying_cents: 8015 }] } } }, request);
    // Another amount is not the fee of this exchange.
    env.ledger.set(9013, fee(0.31));
    await expectHeld(env, closed_period, request);
  });

  it("explains the reversal, replays recorded FIFO and carries only the surviving purchase into a later sale", async () => {
    const env = await setup();
    expect((await env.run(base())).payload.plan_handle).toBeUndefined();
    const saved = (await env.run(await approve(env))).payload;
    expect(saved, JSON.stringify(saved)).toMatchObject({ status: "opening_stored" });
    expect(factsOf("lots")).toMatchObject([{ lots: [lot] }]);
    expect(factsOf("start")).toMatchObject([{ historical_review: { closed_period: { unrelated_journal_ids: [9018], unrelated_cents: 4000 } } }]);
    expect(factsOf("answer")).toHaveLength(0);
    expect(env.create).not.toHaveBeenCalled();
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    sales.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    const preview = (await sales.run(next())).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ plan_handle: expect.any(String), new_entries: 1, results: [{ status: "would_create", cost_basis: 120 }] });
    const executed = (await sales.run({ ...next(), dry_run: false, plan_handle: preview.plan_handle })).payload;
    expect(executed, JSON.stringify(executed)).toMatchObject({ created: 1 });
    sales.ledger.get(Math.max(...sales.ledger.keys()))!.registered = true;
    expect((await sales.run(next())).payload).toMatchObject({ new_entries: 0, duplicates_skipped: 1 });
    expect(sales.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["what is left of the reviewed purchase", [twinOrder("2027-01-12T10:00:00Z", "Sell", "SAP", 0.5, 130)], { ...lot, quantity: "0.5", carrying_cents: 6000 }],
    ["a later purchase after the position was sold", [twinOrder("2027-01-12T10:00:00Z", "Sell", "SAP", 1, 130), twinOrder("2027-01-13T10:00:00Z", "Buy", "SAP", 1, 90)],
      { isin, reference: "OR-20270113T100000-BUY-EUR-SAP-1", acquired_on: "2027-01-13", quantity: "1", carrying_cents: 9000 }],
  ])("returns from weighted average to FIFO with the number of a single purchase: %s", async (_, orders, kept) => {
    const env = await setup(), stored = await env.run(await approve(env));
    expect(stored.payload.status).toBe("opening_stored");
    vi.setSystemTime(new Date("2028-02-20T12:00:00Z"));
    const trades = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    trades.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    const january = (year: number, rows: typeof activity, method: string, from: string, lots: object[]) => ({
      ...input({ from: year + "-01-01", readFrom, through: year + "-01-31", source: "mcp" }, [], [...activity, ...rows]), reporting_method,
      cost_basis: { ...positions.cost_basis, method, as_of: year - 1 + "-12-31", reconciliation_id: "YEAR-" + year, lots,
        method_change: { from, reason: "The owner changed the accounting policy", comparatives_considered: true } },
    });
    const first = (await trades.book(january(2027, orders, "weighted_average", "fifo", [lot]))).exec.payload;
    expect(first, JSON.stringify(first)).toMatchObject({ created: orders.length });
    for (const journal of trades.ledger.values()) journal.registered = true;
    const sale = twinOrder("2028-01-12T10:00:00Z", "Sell", "SAP", 0.5, 130), back = (lots: object[]) => trades.run(january(2028, [...orders, sale], "fifo", "weighted_average", lots));
    const payload = (await back([kept])).payload;
    expect(payload, JSON.stringify(payload)).toMatchObject({ plan_handle: expect.any(String), new_entries: 1 });
    for (const wrong of [{ reference: "OR-OTHERORDER" }, { acquired_on: "2027-01-02" }, { carrying_cents: kept.carrying_cents + 1 }])
      expect((await back([{ ...kept, ...wrong }])).payload).not.toHaveProperty("plan_handle");
  });

  it("carries a reviewed FIFO purchase and an equal later one to the next opening under their own numbers", async () => {
    const env = await setup();
    expect((await env.run(await approve(env))).payload.status).toBe("opening_stored");
    vi.setSystemTime(new Date("2027-03-20T12:00:00Z"));
    const trades = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    trades.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    const bought = twinOrder("2027-01-12T10:00:00Z", "Buy", "SAP", 1, 90), sale = twinOrder("2027-02-12T10:00:00Z", "Sell", "SAP", 1, 130);
    const month = (from: string, through: string, rows: typeof activity) => ({ ...input({ from, readFrom, through, source: "mcp" }, [], [...activity, ...rows]), reporting_method });
    const first = (await trades.book(month("2027-01-01", "2027-01-31", [bought]))).exec.payload;
    expect(first, JSON.stringify(first)).toMatchObject({ created: 1 });
    for (const journal of trades.ledger.values()) journal.registered = true;
    const later = { isin, reference: "OR-20270112T100000-BUY-EUR-SAP-1", acquired_on: "2027-01-12", quantity: "1", carrying_cents: 9000 };
    const next = async (lots: object[]) => (await trades.run({ ...month("2027-02-01", "2027-02-28", [bought, sale]),
      cost_basis: { ...positions.cost_basis, as_of: "2027-01-31", reconciliation_id: "JANUARY", lots } })).payload;
    const payload = await next([lot, later]);
    expect(payload, JSON.stringify(payload)).toMatchObject({ plan_handle: expect.any(String), results: [{ cost_basis: lot.carrying_cents / 100 }] });
    for (const wrong of [[later, lot], [{ ...lot, reference: later.reference }, later]]) expect(await next(wrong)).not.toHaveProperty("plan_handle");
  });

  it("shows the treatment of purchase fees, saves it with the opening and lets the owner change it later", async () => {
    const env = await setup(), approved = await approve(env);
    const preview = (await env.run({ ...approved, dry_run: true, plan_handle: undefined })).payload;
    expect(preview.purchase_fee_method).toMatchObject({ status: "saved_on_execution", periods: [{ reporting_method, applies_from: "2026-04-01" }] });
    expect(preview.note).toContain("purchase fee into expenses");
    expect(preview.note).toContain("carrying amounts of the opening lots are taken as given");
    expect(factsOf("fee_method")).toEqual([]);
    const stored = (await env.run({ ...approved, plan_handle: preview.plan_handle })).payload;
    expect(stored, JSON.stringify(stored)).toMatchObject({ status: "opening_stored", purchase_fee_method: { status: "saved" } });
    expect(factsOf("fee_method")).toMatchObject([{ periods: [{ method: reporting_method, from: "2026-04-01" }] }]);

    const trades = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    trades.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    const args = { ...next(), reporting_method: undefined }, micro = "efs_micro_abridged_cost";
    expect((await trades.run(args)).payload).toMatchObject({ reporting_method, results: [{ cost_basis: 120 }] });
    expect((await trades.run({ ...args, reporting_method: micro })).payload).toMatchObject({ category: "lightyear_reporting_method" });
    // The change can begin before the opening. The lots keep what the books hold.
    const reporting_method_change = { from: reporting_method, first_day: "2026-01-01", reason: "The abridged report requires cost", owner_confirmed: true };
    const { exec } = await trades.book({ ...args, reporting_method: micro, reporting_method_change });
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 1, reporting_method: micro, results: [{ cost_basis: 120 }] });
    expect(factsOf("fee_method")).toMatchObject([{ periods: [{ method: micro, from: "2026-01-01", changed_from: reporting_method }] }]);
    expect(factsOf("lots")).toMatchObject([{ lots: [lot] }]);
  });

  it("refuses an opening whose treatment of purchase fees differs from the saved one", async () => {
    const env = await setup(), scope = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null };
    accountFacts.upsert([{ ...scope, kind: "fee_method", periods: [{ method: "efs_micro_abridged_cost", from: "2026-01-01" }] }]);
    const refused = (await env.run({ ...base(), closed_period: proposal() })).payload;
    expect(refused.plan_handle).toBeUndefined();
    expect(JSON.stringify(refused)).toMatch(/efs_fair_value.*efs_micro_abridged_cost.*2026-01-01/);
  });

  it("withholds the review for missing, conflicting, stale or purely net evidence", async () => {
    const env = await setup(), original = proposal();
    for (const change of [
      { links: [] }, { links: original.links.slice(1) }, { links: [...original.links, original.links[0]] },
      { offsets: [] }, { offsets: [{ ...group, journal_ids: [9016] }] },
      { offsets: [{ ...group, sales: [{ ...delta, broker_cents: 25999 }] }] },
      { offsets: [{ ...group, sales: [{ ...delta, investment_cents: -23001 }] }] },
      { offsets: [{ ...group, journal_ids: [9016, 9017, 9018] }] },
      { unrelated_journal_ids: [] }, { unrelated_journal_ids: [9018, 9018] }, { unrelated_journal_ids: [9016] },
      { missing_sales: [reference(4)] }, { statement_path: csv(activity.slice(0, -1)) },
      { positions: { ...positions, cost_basis: { ...positions.cost_basis, lots: [{ ...lot, reference: reference(1) }] } } },
      { positions: { ...positions, holdings: [{ isin, quantity: "2" }] } }, { positions: { ...positions, no_split_isins: [] } },
    ]) {
      const result = (await env.run({ ...base(), closed_period: { ...original, ...change } })).payload;
      expect(result, JSON.stringify(change)).not.toHaveProperty("closed_period.review_id");
      expect(result.plan_handle).toBeUndefined();
    }
    expect(factsOf("start")).toHaveLength(0);
  });

  it("cannot turn a blocked trade into an offset by changing its title and declaring the sale missing", async () => {
    const env = await setup(), original = proposal();
    env.ledger.get(9014)!.title = "Share posting SAP +1";
    await expectHeld(env, { ...original, links: original.links.slice(0, 1), missing_sales: [reference(3)],
      offsets: [{ ...group, journal_ids: [9014, 9016, 9017], sales: [{ ...delta, investment_cents: -10000, broker_cents: 13000 }] }] });
  });

  it("checks a printed transfer number with or without an explicit link, and accepts independent bank numbers", async () => {
    const env = await setup();
    const withdrawal = twinDeposit("2026-03-10T12:00:00Z", -10);
    const rows = [...activity, withdrawal], request = base(rows, 870), original = proposal(rows);
    const referenceId = withdrawal.rows[0]![1]!;
    const linked = { ...original, links: [...original.links, { reference: referenceId, journal_id: 9019 }] };
    const setNumber = (document_number: string) => env.ledger.set(9019, {
      ...hand(9019, "2026-03-10", posting(1120, -10), posting(1020, 10, 71)), operation_type: "TRANSACTION", document_number,
    });
    for (const number of [referenceId, "BANK-42"]) {
      setNumber(number);
      for (const closed_period of [linked, original]) {
        const preview = (await env.run({ ...request, closed_period })).payload;
        expect(preview, JSON.stringify(preview)).toMatchObject({ closed_period: { review_id: expect.any(String), transfer_count: 2 } });
      }
    }
    for (const number of [reference(0), "WL-20260201000000", reference(2)]) {
      setNumber(number);
      await expectHeld(env, linked, request);
      await expectHeld(env, original, request);
    }
    setNumber(referenceId);
    env.ledger.get(9011)!.document_number = referenceId;
    await expectHeld(env, linked, request);
  });

  it("retains a fully withheld dividend for review without inventing a cash movement", async () => {
    const env = await setup(), rows = [...activity, twinIncome("2026-03-12T12:00:00Z", "Dividend", "EUR", 12, 12)];
    const preview = (await env.run({ ...base(rows), closed_period: proposal(rows) })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ status: "review", closed_period: {
      review_id: expect.any(String), cash_differences: 0, linked_receipts: 0,
    } });
    expect(preview.plan_handle).toBeUndefined();
  });

  it("measures closed-period evidence before offering an opening plan even without older warnings", async () => {
    const env = await setup(), rows = [activity[0]!, activity[2]!];
    for (const id of [9012, 9014, 9015, 9016, 9017, 9018]) env.ledger.delete(id);
    const ids: number[] = [];
    const preview = async () => (await env.run({ ...base(rows),
      closed_period: { ...proposal(rows), links: [], offsets: [], unrelated_journal_ids: ids } })).payload;
    const small = await preview();
    expect(small, JSON.stringify(small)).toMatchObject({ status: "review", closed_period: { review_id: expect.any(String) } });
    expect(small).not.toHaveProperty("opening_anomalies");
    // A valid list of IDs alone exceeds the 32 KiB response limit.
    for (let i = 0; i < 2000; i++) {
      const id = 1_000_000_000_000_000 + i;
      ids.push(id);
      env.ledger.set(id, { ...hand(id, "2026-03-22", posting(1550, 1), posting(1020, -1, 71)), operation_type: "TRANSACTION" });
    }
    const issue = vi.spyOn(env.context.planStore, "issue");
    const large = await preview();
    expect(large).toMatchObject({ category: "response_budget_exceeded", error: expect.stringMatching(/Do not remove links or offsets/), mutation_occurred: false });
    expect(large.plan_handle).toBeUndefined();
    expect(issue).not.toHaveBeenCalled();
  });

  it("binds the whole opening to fixed-size plan evidence without copying its history into a string", async () => {
    const env = await setup(), issue = vi.spyOn(env.context.planStore, "issue");
    await approve(env);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue.mock.calls[0]![1].privatePayload).toMatchObject({ fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("allocates a missing sale once using separately identified cash fund aggregates", async () => {
    const env = await setup();
    env.ledger.delete(9014);
    const rows = [...activity,
      twinConversion("2026-03-10T10:00:00Z", "EUR", 100, 125),
      twinOrder("2026-03-10T11:00:00Z", "Buy", "BRICEKSP", 30, 1),
      twinOrder("2026-03-10T12:00:00Z", "Buy", "ICSUSSDP", 125, 1),
      twinOrder("2026-03-10T13:00:00Z", "Sell", "BRICEKSP", 30, 1),
      twinOrder("2026-03-10T14:00:00Z", "Sell", "ICSUSSDP", 125, 1),
      twinConversion("2026-03-10T15:00:00Z", "USD", 125, 100)];
    const request = { ...base(rows), mcp_activity: { read_from: readFrom, from: readFrom, through: as_of,
      account_id: "acct-example", booked_through: TODAY, pages: twinPages(rows).map(({ page, response }) => ({ page,
        response: { ...response, instruments: { ...response.instruments,
          BRICEKSP: { ...response.instruments.BRICEKSP, type: "MUTUAL_FUND" },
          ICSUSSDP: { ...response.instruments.ICSUSSDP, type: "MUTUAL_FUND" } } } })) } };
    env.ledger.set(9019, { ...hand(9019, as_of, posting(1550, 30), posting(1120, -30)),
      title: "aktsiad BRICEKSP ja ICSUSSDP", document_number: reference(1) });
    env.ledger.set(9016, { ...hand(9016, as_of, posting(1120, 130), posting(1550, -130)),
      title: "aktsiad BRICEKSP ja ICSUSSDP müük", document_number: reference(4) });
    const links = [{ reference: reference(1), journal_id: 9012 }, { reference: reference(4), journal_id: 9015 }];
    const sales = [{ reference: reference(3), investment_cents: -10000, broker_cents: 13000 }];
    const closed_period = { ...proposal(rows), links, missing_sales: [reference(3)],
      offsets: [{ ...group, journal_ids: [9016, 9017, 9019], sales }] };
    await expectHeld(env, { ...closed_period, statement_path: csv() });
    const preview = (await env.run({ ...request, closed_period })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ status: "review", closed_period: {
      review_id: expect.any(String), sale_differences: 1, cash_differences: 0, carrying_cents: 12000 } });
    await expectHeld(env, { ...closed_period, missing_sales: [] }, request);
    await expectHeld(env, { ...closed_period, missing_sales: [reference(3), reference(3)] }, request);
    env.ledger.get(9019)!.title = "aktsiad SAP ja BRICEKSP";
    await expectHeld(env, closed_period, request);
  });

  it("requires independent receipt identity, date and both daily cash differences for a late entry", async () => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", "EUR", 10);
    const rows = [...activity, extra], original = proposal(rows), request = base(rows, 890);
    const link = { reference: extra.rows[0]![1]!, journal_id: 9019 };
    env.ledger.set(9019, { ...hand(9019, "2026-03-11", posting(1120, 10), posting(8320, -10)),
      title: "SAP dividend EUR", document_number: link.reference });
    const timing = { evidence_id: "PAYMENT-SCHEDULE", journal_date: "2026-03-11" };
    const cash = [{ through: "2026-03-10", difference_cents: 1000 }, { through: "2026-03-11", difference_cents: -1000 }];
    const closed_period = { ...original, links: [...original.links, { ...link, timing }],
      offsets: [group, { evidence_id: "PAYMENT-SCHEDULE", journal_ids: [], sales: [], cash }] };
    const preview = (await env.run({ ...request, closed_period })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ closed_period: { review_id: expect.any(String), cash_differences: 2,
      timing_journal_ids: [9019], linked_receipts: 1 } });
    await expectHeld(env, { ...closed_period, offsets: [group] }, request);
    await expectHeld(env, { ...closed_period, links: [...original.links, link] }, request);
    env.ledger.get(9019)!.title = "MSFT dividend EUR";
    await expectHeld(env, closed_period, request);
  });

  it("requires the whole linked gross credit to be income even when the cash and title match", async () => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", "EUR", 10);
    const rows = [...activity, extra], original = proposal(rows), request = base(rows, 890);
    const link = { reference: extra.rows[0]![1]!, journal_id: 9019 };
    const closed_period = { ...original, links: [...original.links, link] };
    env.ledger.set(9019, { ...hand(9019, "2026-03-10", posting(1120, 10), posting(8320, -8), posting(8330, -2)),
      title: "SAP dividend EUR", document_number: link.reference });
    await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    for (const other of [
      [posting(8330, -0.01), posting(8320, 10.01), posting(8610, -20)],
      [posting(8330, -0.01), posting(8610, -9.99)],
      [posting(8330, -11), posting(8610, 1)],
    ]) {
      repost(env, 9019, posting(1120, 10), ...other);
      await expectHeld(env, closed_period, request);
    }
  });

  it.each(["BRK.B", "BRK", "B", "BRK-B"])("compares the complete ticker %s in linked dividend titles", async symbol => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", "EUR", 10);
    extra.rows[0]![2] = symbol;
    extra.item.instrumentId = "EXAMPLE";
    const rows = [...activity, extra], original = proposal(rows), reference = extra.rows[0]![1]!;
    const closed_period = { ...original, links: [...original.links, { journal_id: 9019, reference }] };
    const request = { ...base(rows, 890), mcp_activity: { read_from: readFrom, from: readFrom, through: as_of,
      account_id: "acct-example", booked_through: TODAY, reconciled: true, pages: twinPages(rows).map(({ page, response }) => ({ page,
        response: { ...response, instruments: { ...response.instruments, EXAMPLE: { ...response.instruments.SAP, symbol } } } })) } };
    env.ledger.set(9019, { ...hand(9019, "2026-03-10", posting(1120, 10), posting(8320, -10)),
      title: "BRK.B dividend EUR", document_number: reference });
    if (symbol === "BRK.B") await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    else await expectHeld(env, closed_period, request);
  });

  it.each(["EUR", "USD"] as const)("checks each linked %s deduction and its direction, including separate FX rounding", async currency => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", currency, 12.54, 2.52);
    // Tax 2.02 and fee 0.50. At 1.25, the converted parts total 10.04 while direct gross rounds to 10.03.
    const row = extra.rows[0]!;
    row[10] = "0.50";
    row[12] = "2.02";
    Object.assign(extra.item.details as object, { fee: { amount: 0.5, currency }, taxAmount: { amount: 2.02, currency } });
    const rows = [...activity, extra];
    if (currency === "USD") rows.push(twinConversion("2026-03-10T13:00:00Z", "USD", 10.02, 8.02));
    const [net, tax, fee, gross] = currency === "USD" ? [802, 162, 40, 1004] as const : [1002, 202, 50, 1254] as const;
    const original = proposal(rows), request = base(rows, (88000 + net) / 100);
    const closed_period = { ...original, links: [...original.links, { journal_id: 9019, reference: row[1]! }] };
    const cash = posting(1120, net / 100), income = posting(8320, -gross / 100);
    env.ledger.set(9019, { ...hand(9019, "2026-03-10", cash, posting(8610, fee / 100), posting(8610, tax / 100), income),
      title: (currency === "USD" ? "AMD" : "SAP") + " dividend " + currency, document_number: row[1]! });
    await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    // The original statement must agree with the live split, even at the same gross and net.
    row[10] = "0.51";
    row[12] = "2.01";
    await expectHeld(env, { ...closed_period, statement_path: csv(rows) }, request);
    for (const other of [
      [posting(8320, -net / 100)],
      [posting(8610, (tax + fee) / 100), income],
      [posting(8610, (tax - 1) / 100), posting(8610, (fee + 1) / 100), income],
      [posting(8330, tax / 100), posting(8610, fee / 100), income],
    ]) {
      repost(env, 9019, cash, ...other);
      await expectHeld(env, closed_period, request);
    }
  });

  it("holds an additional fee on a fee-only EUR receipt even when coverage would only warn", async () => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", "EUR", 10.10, 0.10);
    const row = extra.rows[0]!;
    row[10] = "0.10";
    row[12] = "0.00";
    Object.assign(extra.item.details as object, { fee: { amount: 0.1, currency: "EUR" }, taxAmount: undefined });
    const rows = [...activity, extra], original = proposal(rows), request = base(rows, 890);
    const closed_period = { ...original, links: [...original.links, { journal_id: 9019, reference: row[1]! }] };
    env.ledger.set(9019, { ...hand(9019, "2026-03-10", posting(1120, 10), posting(8610, 0.1), posting(8320, -10.1)),
      title: "SAP dividend EUR", document_number: row[1]! });
    await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    repost(env, 9019, posting(1120, 10), posting(8610, 0.11), posting(8320, -10.11));
    await expectHeld(env, closed_period, request);
  });

  it.each(["USD", "EUR"] as const)("links only the net %s distribution cash with explicit evidence and leaves the fee unresolved", async currency => {
    const env = await setup(), { request, linked } = netDistribution(env, currency);
    const missing = (await env.run({ ...request, closed_period: linked() })).payload;
    expect(missing).toMatchObject({ status: "review", review_reason: { detail: expect.stringMatching(/net_fee_evidence.*evidence_id.*fee_cents/) } });
    expect(missing).not.toHaveProperty("closed_period.review_id");
    expect(missing.plan_handle).toBeUndefined();
    const closed_period = linked({ evidence_id: "FEE-SCHEDULE", fee_cents: 10 });
    const initial = (await env.run({ ...request, closed_period, not_booked_kind: "income" })).payload as LightyearFxRevaluationPayload;
    const unresolved = expect.arrayContaining([expect.stringMatching(/net_only_fees.*unresolved/)]);
    expect(initial.warnings).toEqual(unresolved);
    expect(initial, JSON.stringify(initial)).toMatchObject({
      status: "review", opening_anomalies: { blocking_count: 2 },
      closed_period: { review_id: expect.any(String), linked_receipts: 1 },
      not_booked_income: [{ currency, type: "Distribution", fee: 0.1, deduction_check: { status: "review" } }],
      income_deduction_summary: { checked: 1, review: 1 },
    });
    expect(initial.closed_period!.net_only_fees).toEqual([{ journal_id: 9019, currency, fee_cents: 10 }]);
    expect(JSON.stringify(initial)).not.toContain("FEE-SCHEDULE");
    const approved = await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    const stale = (await env.run({ ...request, closed_period: {
      ...linked({ evidence_id: "OTHER-SCHEDULE", fee_cents: 10 }), approval: approved.closed_period.approval,
    } })).payload as LightyearFxRevaluationPayload;
    expect(stale.closed_period?.review_id).toEqual(expect.any(String));
    expect(stale.closed_period!.review_id).not.toBe(approved.closed_period.approval.review_id);
    expect(stale.warnings).toEqual(unresolved);
    expect(stale.plan_handle).toBeUndefined();
    const saved = (await env.run(approved)).payload as LightyearFxRevaluationPayload;
    expect(saved.status).toBe("opening_stored");
    expect(saved.warnings).toEqual(unresolved);
    expect(saved.closed_period?.net_only_fees).toEqual(initial.closed_period!.net_only_fees);
    expect(factsOf("answer")).toHaveLength(0);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("holds net fee evidence when only a previous ECB publication day is available", async () => {
    const env = await setup(), { request, linked } = netDistribution(env, "USD");
    const all = rateFetch("1.25");
    env.fetch.mockImplementation(async (...args: Parameters<typeof all>) => {
      const response = await all(...args) as { text(): Promise<string> };
      const body = await response.text();
      return { ...response, text: async () => body.split("\n").filter(line => !line.includes(",2026-03-10,")).join("\n") };
    });
    const closed_period = linked({ evidence_id: "FEE-SCHEDULE", fee_cents: 10 });
    const preview = (await env.run({ ...request, closed_period })).payload;
    expect(preview).toMatchObject({ status: "review", review_reason: { detail: expect.stringMatching(/receipt.*9019/) } });
    expect(preview).not.toHaveProperty("closed_period.review_id");
    expect(preview.plan_handle).toBeUndefined();
  });

  it("rejects net fee evidence for inconsistent documents, extra postings or an inapplicable receipt", async () => {
    const env = await setup(), evidence = { evidence_id: "FEE-SCHEDULE", fee_cents: 10 };
    const { request, linked, rows } = netDistribution(env, "USD");
    const closed_period = linked(evidence);
    for (const fee_cents of [8, 0, -10, 0.1, Number.MAX_SAFE_INTEGER + 1])
      await expectHeld(env, linked({ ...evidence, fee_cents }), request);
    await expectHeld(env, linked({ ...evidence, evidence_id: "" }), request);
    const extraField = { ...evidence, tax_cents: 1 };
    await expectHeld(env, linked(extraField), request);
    rows[activity.length]!.rows[0]![10] = "0.11";
    await expectHeld(env, { ...closed_period, statement_path: csv(rows) }, request);
    for (const other of [
      [posting(8610, -8)],
      [posting(8320, -4), posting(8330, -4)],
      [posting(8610, 0.04), posting(8320, -8.04)],
      [posting(8610, 0.08), posting(8320, -8.08)],
    ]) {
      repost(env, 9019, posting(1120, 8), ...other);
      await expectHeld(env, closed_period, request);
    }
    const full = (await env.run({ ...request, closed_period: linked() })).payload;
    expect(full).toHaveProperty("closed_period.review_id");
    expect(full).not.toHaveProperty("closed_period.net_only_fees");
    for (const [fee, tax, cash] of [[0, 0, 8], [0, 10, 8], [10, 1, 8], [10, 0, 8.01]] as const) {
      const sample = netDistribution(env, "USD", fee, tax, cash);
      await expectHeld(env, sample.linked(evidence), sample.request);
    }
  });

  it("refuses net fee evidence on a security order or bank transaction", async () => {
    const env = await setup(), original = proposal(), net_fee_evidence = { evidence_id: "FEE-SCHEDULE", fee_cents: 10 };
    await expectHeld(env, { ...original, links: [{ ...original.links[0]!, net_fee_evidence }, original.links[1]!] });
    await expectHeld(env, { ...original, links: [...original.links, { reference: reference(0), journal_id: 9011, net_fee_evidence }] });
  });

  it("checks a supplemental schedule for an ambiguous historical purchase and holds any contradiction on a remaining lot", async () => {
    const env = await setup(), original = proposal();
    env.ledger.get(9012)!.title = "aktsiad SAP +1";
    const evidence = { evidence_id: "PURCHASES", isin, quantity: "2", investment_cents: 20000 };
    const linked = (order_evidence: typeof evidence) => ({ ...original,
      links: [{ ...original.links[0]!, order_evidence }, original.links[1]!] });
    await expectHeld(env);
    for (const change of [{ quantity: "1" }, { isin: "US0079031078" }, { investment_cents: 19999 }])
      await expectHeld(env, linked({ ...evidence, ...change }));
    await approve(env, { ...base(), closed_period: linked(evidence) });
    env.ledger.get(9013)!.title = "aktsiad SAP +2";
    const { links } = linked(evidence);
    await expectHeld(env, { ...original, links: [...links, { reference: reference(2), journal_id: 9013,
      order_evidence: { ...evidence, quantity: "1", investment_cents: 12000 } }] });
  });

  it.each([
    [9012, "aktsiad AMZN +2"], [9012, "aktsiad SAP -2"],
    [9014, "aktsiad AMZN +1"], [9014, "aktsiad SAP +4"],
    [9017, "Customer prepayment"],
  ] as const)("rejects contradictory evidence on journal %i titled %s", async (id, title) => {
    const env = await setup();
    env.ledger.get(id)!.title = title;
    await expectHeld(env);
  });

  it("requires the original purchase document even after the whole lot has been sold", async () => {
    const env = await setup();
    env.ledger.get(9012)!.document_number = "OR-FAKE99";
    env.ledger.get(9014)!.document_number = reference(3);
    await expectHeld(env);
  });

  it.each(["linked", "linked originals", "swapped", "swapped originals", "missing", "partial", "cash offsets"])(
    "distinguishes a same-day SAP dividend and interest with equal EUR net amounts (%s)", async kind => {
      const env = await setup();
      const dividend = twinIncome("2026-03-10T12:00:00Z", "Dividend", "EUR", 10);
      const interest = twinIncome("2026-03-10T13:00:00Z", "Interest", "EUR", 10);
      const rows = [...activity, dividend, interest], original = proposal(rows), request = base(rows, 900);
      const d = dividend.rows[0]![1]!, i = interest.rows[0]![1]!;
      const receipt = (id: number, title: string, document_number: string) => env.ledger.set(id, {
        ...hand(id, "2026-03-10", posting(1120, 10), posting(8320, -10)), title, document_number,
      });
      receipt(9019, "SAP dividend EUR", d);
      receipt(9020, "Interest EUR", kind.endsWith("originals") ? i : d);
      const swapped = kind.startsWith("swapped");
      const links = [...original.links, { journal_id: 9019, reference: swapped ? i : d }, { journal_id: 9020, reference: swapped ? d : i }];
      if (kind.startsWith("linked")) {
        await approve(env, { ...request, closed_period: { ...original, links } }, { linked_receipts: 2, sale_differences: 1 });
      } else if (kind === "cash offsets") {
        await expectHeld(env, { ...original, offsets: [group, { evidence_id: "RECEIPTS", journal_ids: [9019, 9020],
          sales: [], cash: [{ through: "2026-03-10", difference_cents: 2000 }] }] }, request);
      } else {
        await expectHeld(env, { ...original, links: kind === "missing" ? original.links : kind === "partial" ? links.slice(0, -1) : links }, request);
      }
    });

  it.each(["known", "lookup failed", "dimension missing"])("cannot offset a transfer to another bank (%s)", async kind => {
    const env = await setup();
    // Keep the outcome independent of the bank lookup for the unrelated holding.
    env.ledger.delete(9018);
    repost(env, 9017, posting(1120, 30), posting(1020, -30, kind === "dimension missing" ? undefined : 71));
    if (kind === "lookup failed") env.api.readonly.getBankAccounts.mockRejectedValue(new Error("Missing bank list"));
    await expectHeld(env, { ...proposal(), unrelated_journal_ids: [] });
  });

  it("does not accept an unallocated correction, a bank transfer or a customer payment as an ordinary cash gap", async () => {
    const env = await setup();
    const closed_period = { ...proposal(), offsets: [{ ...group, journal_ids: [9016],
      cash: [{ through: "2026-03-20", difference_cents: -3000 }] }] };
    await expectHeld(env, closed_period);
    env.ledger.get(9017)!.title = "Customer prepayment";
    await expectHeld(env, closed_period);
    repost(env, 9017, posting(1120, 30), posting(1020, -30, 71));
    await expectHeld(env, closed_period);
    env.ledger.get(9017)!.operation_type = "TRANSACTION";
    await expectHeld(env, closed_period);
  });

  it("checks original bank transfers independently of offset amounts and requires explicit timing", async () => {
    const env = await setup(), original = proposal();
    env.ledger.get(9011)!.effective_date = "2026-03-02";
    const timing = { evidence_id: "BANK-DATE", journal_date: "2026-03-02" };
    const transfer = { reference: reference(0), journal_id: 9011, timing };
    const offsets = [group, { evidence_id: "BANK-DATE", journal_ids: [], sales: [], cash: [
      { through: "2026-03-01", difference_cents: 100000 }, { through: "2026-03-02", difference_cents: -100000 },
    ] }];
    await expectHeld(env, { ...original, offsets });
    const closed_period = { ...original, offsets, links: [...original.links, transfer] };
    const preview = (await env.run({ ...base(), closed_period })).payload;
    expect(preview, JSON.stringify(preview)).toMatchObject({ closed_period: {
      review_id: expect.any(String), linked_receipts: 0, transfer_count: 1, timing_journal_ids: [9011] } });
    repost(env, 9011, posting(1120, 1000), posting(1020, -1000));
    await expectHeld(env, closed_period);
  });

  it("requires an asset account for broker cash", async () => {
    await expectHeld(await setup("Kulud"));
  });

  it("requires both sale differences when the extra cents cancel within an offset group", async () => {
    const env = await setup(), previous = await approve(env);
    repost(env, 9014, posting(1550, 130.01), posting(1120, -130), posting(8330, -0.01));
    repost(env, 9015, posting(1120, 70), posting(8335, 30.01), posting(1550, -100.01));
    await expectHeld(env);
    const sales = [{ ...delta, investment_cents: -23001 }, { reference: reference(4), investment_cents: 1, broker_cents: 0 }];
    const closed_period = { ...proposal(), offsets: [{ ...group, sales }] };
    const stale = (await env.run({ ...base(), closed_period: { ...closed_period, approval: previous.closed_period.approval } })).payload;
    expect(stale.plan_handle).toBeUndefined();
    const fresh = await approve(env, { ...base(), closed_period }, { linked_receipts: 0, sale_differences: 2 });
    expect(stale).toMatchObject({ status: "review", closed_period: { review_id: fresh.closed_period.approval.review_id } });
    expect(fresh.closed_period.approval.review_id).not.toBe(previous.closed_period.approval.review_id);
  });

  it.each([50, 90])("asks about a split before a sale at %s EUR of a purchase that kept its printed number", async price => {
    const env = await setup(), rows = [activity[0]!, twinOrder("2026-03-25T10:00:00Z", "Buy", "SAP", 2, 100)];
    for (const id of [9013, 9014, 9015, 9016, 9017, 9018]) env.ledger.delete(id);
    const bought = { isin, reference: rows[1]!.rows[0]![1]!, acquired_on: "2026-03-25", quantity: "2", carrying_cents: 20000 };
    Object.assign(env.ledger.get(9012)!, { effective_date: bought.acquired_on, document_number: bought.reference });
    const request = { ...base(rows, 800), closed_period: { ...proposal(rows), links: [], offsets: [], unrelated_journal_ids: [],
      positions: { ...positions, holdings: [{ isin, quantity: "2" }], cost_basis: { ...positions.cost_basis, lots: [bought] } } } };
    const { review_id } = ((await env.run(request)).payload as LightyearFxRevaluationPayload).closed_period!;
    const saved = await env.book({ ...request, closed_period: { ...request.closed_period, approval: { review_id, owner_confirmed: true } } });
    expect(saved.exec.payload.status, JSON.stringify(saved.dry.payload)).toBe("opening_stored");
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    sales.api.readonly.getAccounts.mockResolvedValue(await env.api.readonly.getAccounts());
    const { payload } = await sales.run({ ...input({ from: "2026-04-01", readFrom, through: "2026-04-30", source: "mcp" }, [],
      [...rows, twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, price)]), reporting_method });
    if (price === 50) expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", error: expect.stringMatching(/100 EUR.*50 EUR.*split/) });
    else expect(payload, JSON.stringify(payload)).toMatchObject({ new_entries: 1, results: [{ cost_basis: 100 }] });
  });

  it("renews the review over a surviving purchase that these tools booked", async () => {
    const env = await setup(), date = "2026-04-30", chart = await env.api.readonly.getAccounts();
    expect((await env.run(await approve(env))).payload.status).toBe("opening_stored");
    const buy = twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 125), rows = [...activity, buy], books = { method: "fifo" as const, lots: [], usd: null, text: "" };
    const trades = tool("trades", { ...books, env });
    trades.api.readonly.getAccounts.mockResolvedValue(chart);
    await trades.book({ ...input({ from: "2026-04-01", readFrom, through: date, source: "mcp" }, [], rows), reporting_method });
    const booked = [...trades.ledger.values()].find(j => j.effective_date === "2026-04-10")!, printed = buy.rows[0]![1]!;
    expect(booked.document_number).toMatch(/^LY:OR-20260410T100000-BUY-EUR-SAP-1 #/);
    Object.assign(booked, { operation_type: "ENTRY", registered: true });
    const renew = async (change = (_journal: typeof booked) => {}) => {
      const next = tool("revaluation", { ...books, env: trades });
      next.api.readonly.getAccounts.mockResolvedValue(chart);
      change(next.ledger.get(booked.id!)!);
      return (await next.run({ ...base(rows), ...input({ from: readFrom, readFrom, through: date, source: "mcp" }, [], rows), as_of: date,
        historical_close: { ...base(rows, 755).historical_close, date },
        closed_period: { ...proposal(rows), links: [...proposal().links, { reference: printed, journal_id: booked.id, order_evidence: { evidence_id: "APRIL", isin, quantity: "1", investment_cents: 12500 } }],
          positions: { ...positions, holdings: [{ isin, quantity: "2" }], cost_basis: { ...positions.cost_basis, as_of: date,
            lots: [lot, { isin, reference: printed, acquired_on: "2026-04-10", quantity: "1", carrying_cents: 12500 }] } } } })).payload;
    };
    const renewed = await renew();
    expect(renewed, JSON.stringify((renewed as { review_reason?: unknown }).review_reason)).toMatchObject({ status: "review", closed_period: { review_id: expect.any(String), carrying_cents: 24500 } });
    // A number whose digest does not fit the entry proves nothing.
    expect(await renew(journal => { journal.document_number = booked.document_number!.replace(/.$/, last => last === "0" ? "1" : "0"); })).not.toHaveProperty("closed_period.review_id");
  });

  it.each(["EUR", "USD"] as const)("accepts withheld %s tax as a receivable only with the exact amount of its receipt", async currency => {
    const env = await setup(), extra = twinIncome("2026-03-10T12:00:00Z", "Dividend", currency, 10, 2), row = extra.rows[0]!;
    const chart: { id: number; account_type_est?: string }[] = await env.api.readonly.getAccounts();
    for (const [id, account_type_est] of [[1390, "Varad"], [2510, "Kohustused"]] as const) {
      const account = chart.find(a => a.id === id);
      if (account) account.account_type_est = account_type_est;
      else chart.push({ ...chart.find(a => a.id === 1550)!, id, account_type_est });
    }
    env.api.readonly.getAccounts.mockResolvedValue(chart as never);
    const rows = [...activity, extra];
    if (currency === "USD") rows.push(twinConversion("2026-03-10T13:00:00Z", "USD", 8, 6.4));
    const [net, tax] = currency === "USD" ? [6.4, 1.6] as const : [8, 2] as const, ticker = currency === "USD" ? "AMD" : "SAP";
    const original = proposal(rows), request = base(rows, 880 + net);
    const closed_period = { ...original, links: [...original.links, { journal_id: 9019, reference: row[1]! }] };
    const cash = posting(1120, net), gross = posting(8320, -net - tax);
    env.ledger.set(9019, { ...hand(9019, "2026-03-10", cash, posting(1390, tax), gross), title: `${ticker} dividend ${currency}`, document_number: row[1]! });
    await approve(env, { ...request, closed_period }, { linked_receipts: 1, sale_differences: 1 });
    // Without the link nothing shows what the receivable is.
    await expectHeld(env, original, request);
    for (const other of [[posting(1390, tax - 0.01), posting(8610, 0.01), gross], [posting(2510, tax), gross], [posting(1020, tax, 71), gross], [posting(1390, tax), posting(1390, 1), posting(8320, -net - tax - 1)]]) {
      repost(env, 9019, cash, ...other);
      await expectHeld(env, closed_period, request);
    }
    // The unchanged entry of these tools names its receipt and holds the receivable itself.
    const own = hand(9019, "2026-03-10", cash, posting(1390, tax), gross), number = `LY:IN-20260310T120000-DIVIDEND-${currency}-${ticker}`;
    const numbered = { ...own, title: `Lightyear tulu: ${ticker} (${row[3]})`, document_number: withDigest(number, own.effective_date, own.postings, id => id < 8000) };
    env.ledger.set(9019, numbered);
    await approve(env, { ...request, closed_period: original });
    repost(env, 9019, cash, posting(1390, tax + 1), posting(8320, -net - tax - 1));
    await expectHeld(env, original, request);
  });

  it("verifies the approved activity again before moving the opening to a later day", async () => {
    const env = await setup();
    expect((await env.run(await approve(env))).payload.status).toBe("opening_stored");
    const date = "2026-04-30";
    const advance = async (rows: typeof activity) => {
      const current = base(rows);
      return (await env.run({ ...current, ...input({ from: readFrom, readFrom, through: date, source: "mcp" }, [], rows),
        as_of: date, historical_close: { ...current.historical_close, date },
        closed_period: { ...proposal(rows), positions: { ...positions, cost_basis: { ...positions.cost_basis, as_of: date } } },
      })).payload;
    };
    const valid = await advance(activity);
    expect(valid, JSON.stringify(valid)).toMatchObject({ status: "review", closed_period: { review_id: expect.any(String) } });
    const moved = await advance([twinDeposit("2026-03-01T10:01:00Z", 1000), ...activity.slice(1)]);
    expect(moved).not.toHaveProperty("closed_period.review_id");
    expect(moved.plan_handle).toBeUndefined();
    expect(factsOf("start")[0]!.as_of).toBe(as_of);
  });

  it("carries an actual mid-month opening through one monthly draft, registration, re-read and comparison", async () => {
    const env = await setup(), date = "2026-04-02", end = "2026-04-30";
    const common = { ...base(), ...input({ from: readFrom, readFrom, through: date, source: "mcp" }, [], activity),
      as_of: date, historical_close: { ...base().historical_close, date } };
    const cost_basis = { ...positions.cost_basis, as_of: date };
    const approved = await approve(env, { ...common, closed_period: { ...proposal(), positions: { ...positions, cost_basis } } });
    expect((await env.run(approved)).payload.status).toBe("opening_stored");
    const sales = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    const chart = await env.api.readonly.getAccounts();
    sales.api.readonly.getAccounts.mockResolvedValue(chart);
    const rows = [...activity, twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 130)];
    const whole = input({ from: "2026-04-01", readFrom, through: end, month: "2026-04", source: "mcp" }, [], rows);
    const monthly_mixed = { month: "2026-04", reconciliation_id: cost_basis.reconciliation_id,
      balances_and_fees_reconciled: true, complete_statement_confirmed: true };
    const request = { ...whole, monthly_mixed, cost_basis, reporting_method };
    const { dry, exec } = await sales.book(request);
    expect(dry.payload, JSON.stringify(dry.payload)).toMatchObject({ plan_handle: expect.any(String), month: { sells: 1 } });
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 1 });
    const draft = sales.ledger.get(Math.max(...sales.ledger.keys()))!;
    expect(draft.effective_date).toBe(end);
    expect(draft.document_number).toContain("LY:MONTH:");
    // Registration adds the RIK operation type, which is absent from the draft request.
    draft.registered = true;
    draft.operation_type = "ENTRY";
    const repeated = await sales.run(request);
    expect(repeated.payload, JSON.stringify(repeated.payload)).toMatchObject({ new_entries: 0, duplicates_skipped: 1 });
    expect(sales.create).toHaveBeenCalledTimes(1);
    const summary = setupPoolTool<LightyearMonthSimulationPayload>("lightyear_portfolio_summary", { file_path: undefined },
      { store: sales.store, journals: [...sales.ledger.values()] });
    summary.api.readonly.getAccounts.mockResolvedValue(chart);
    const accounts = { broker_account: 1120, investment_account: 1550, income_account: 8320, interest_account: 8400,
      fund_distribution_account: 8320, reward_account: 8330, tax_account: 8610, trade_fee_account: 8335,
      distribution_fee_account: 8610, gain_account: 8330, loss_account: 8335, fx_account: 8500 };
    const comparison = await summary.run({ ...input({ from: "2026-04-03", readFrom, through: end, source: "mcp" }, [], rows),
      simulate_month: { lightyear_account: "TESTACCT1", method: "fifo", as_of: date, lots: [lot], reporting_method, accounts,
        usd_cents: 0, usd_carrying_eur_cents: 0,
        closing: { account_id: "acct-example", date: end, cash: [{ currency: "EUR", amount: 1010 }], savings: [], holdings: [] } } });
    expect(comparison.payload, JSON.stringify(comparison.payload)).toMatchObject({ reconciliation: {
      status: "matches", entries: { matches: 1 }, investment_balance: { remaining_unrelated_cents: 4000, difference_cents: 0 },
      broker_balance: { difference_cents: 0 }, holdings: { difference_count: 0 } } });
    expect(summary.create).not.toHaveBeenCalled();
  });

  it("binds the proposal and fresh journals separately to owner review and plan execution", async () => {
    const env = await setup(), args = await approve(env);
    const changed = { ...args.closed_period, offsets: [{ ...group, evidence_id: "NEW" }] };
    expect((await env.run({ ...base(), closed_period: changed })).payload.plan_handle).toBeUndefined();
    env.ledger.get(9017)!.title = "Changed";
    expect((await env.run({ ...base(), closed_period: args.closed_period })).payload.plan_handle).toBeUndefined();
    expect((await env.run(args)).payload.status).not.toBe("opening_stored");
    expect(factsOf("lots")).toHaveLength(0);
    expect(env.create).not.toHaveBeenCalled();
  });
});

describe("opening storage capacity", () => {
  const files = ["lightyear-account.json", "lightyear-movement-list.json", "lightyear-cost-method-periods.json"];
  const path = (name: string) => join(process.env.EARVELDAJA_RULES_DIR!, name);
  const snapshot = () => files.map(file => existsSync(path(file)) ? readFileSync(path(file)).toString("base64") : null);

  it("checks packed movements after the cutoff before issuing an opening plan", async () => {
    const env = await setup();
    expect((await env.run(await approve(env))).payload.status).toBe("opening_stored");
    const initial = (await env.run({ ...base(), closed_period: proposal() })).payload as LightyearFxRevaluationPayload;
    const later = Array.from({ length: 3500 }, (_, i) =>
      twinDeposit(new Date(Date.UTC(2026, 3, 5, 0, i)).toISOString().slice(0, 19) + "Z", i + 1));
    const closed_period = { ...proposal(), approval: { review_id: initial.closed_period!.review_id, owner_confirmed: true } };
    const before = snapshot();
    const { payload } = await env.run({ ...base([...activity, ...later]), closed_period });
    expect(payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("lightyear-movement-list.json") } });
    expect(payload.plan_handle).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it.each(files)("preflights the exact merged bytes of %s again under lock", async file => {
    const request = { ...base([...activity, twinDeposit("2026-04-04T10:00:00Z", 5)]), closed_period: proposal() };
    const sample = await setup();
    expect((await sample.run(await approve(sample, request))).payload.status).toBe("opening_stored");
    const own: unknown[] = JSON.parse(readFileSync(path(file), "utf8"));
    // Include the complete reading marker and a foreign record with multibyte text.
    const foreign = { connectionIdentity: "another-company", text: "Õ" };
    const room = MAX_JSON_INPUT_SIZE - Buffer.byteLength(JSON.stringify([foreign, ...own], null, 2));
    const env = await setup(), args = await approve(env, request);
    mkdirSync(process.env.EARVELDAJA_RULES_DIR!, { recursive: true });
    const fill = (bytes: number) => writeFileSync(path(file), JSON.stringify([{ ...foreign, text: foreign.text + "x".repeat(bytes) }]));
    fill(room + 1);
    const before = snapshot(), preview = { ...request, closed_period: args.closed_period };
    for (const call of [preview, args]) {
      const { payload } = await env.run(call);
      expect(payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining(file) } });
      expect(payload.plan_handle).toBeUndefined();
      expect(snapshot()).toEqual(before);
    }
    fill(room);
    const { exec } = await env.book(preview);
    expect(exec.payload.status).toBe("opening_stored");
    const saved = readFileSync(path(file));
    expect(saved.byteLength).toBe(MAX_JSON_INPUT_SIZE);
    expect(JSON.parse(saved.toString())[0].connectionIdentity).toBe(foreign.connectionIdentity);
  });

  it("writes the cost method first so a failure leaves movements and opening facts intact", async () => {
    const env = await setup(), args = await approve(env), before = snapshot();
    const write = vi.spyOn(costMethodPeriods, "replace").mockImplementationOnce(() => { throw new Error("period write failed"); });
    try {
      await expect(env.run(args)).rejects.toThrow("period write failed");
      expect(snapshot()).toEqual(before);
    } finally { write.mockRestore(); }
  });
});
