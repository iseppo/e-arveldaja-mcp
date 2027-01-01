import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, freshBooks, input, MARCH_FIRST, MARCH_LAST, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { POOL_CONNECTION, poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { accountFacts, factsOf, ledgerDigest, type LotsFact, type StartFact } from "../lightyear/account-facts.js";
import { bindClosedLots, closedActivityDigest, closedLotsIssue, closedPredecessorIssue, closedScopeIssue } from "../lightyear/closed-period.js";
import { lotsDigest } from "../lightyear/cost-basis.js";
import { savePeriods } from "../lightyear/cost-method-periods.js";
import { reviewedLedgerDigest } from "../lightyear/coverage.js";
import { HISTORY_FROM, openActivity } from "../lightyear/mcp-activity.js";
import { positionsDigest } from "../lightyear/positions.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));

const account = "acct-example", cutoff = "2026-02-28";
const account_digest = createHash("sha256").update(account).digest("hex");
const deposit = twinDeposit("2025-02-01T10:00:00Z", 50);
const purchase = twinOrder("2025-02-02T10:00:00Z", "Buy", "SAP", 1, 10);
const late = twinIncome("2026-02-27T11:00:00Z", "Interest", "EUR", 1, 0, "2026-03-01T11:00:00Z");
const original = [deposit, purchase, late];
const receipt = twinIncome("2026-03-10T12:00:00Z", "Interest", "EUR", 5);
const activity = (history: Twin[] = original, readFrom = HISTORY_FROM) =>
  input({ source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, readFrom, account }, [], [...history, receipt]);
const lots = [{ isin: "DE0007164600", reference: "OR-20250202T100000-BUY-EUR-SAP-1", acquired_on: "2025-02-02", quantity: "1", carrying_cents: 1000 }];
const journals = [
  hand(8001, "2025-02-01", posting(1120, 50), posting(1020, -50, 71)),
  hand(8002, "2025-02-02", posting(1550, 10), posting(1120, -10)),
  hand(8003, "2026-02-27", posting(1120, 1), posting(8320, -1)),
];
const accountRoles = async (env: ReturnType<typeof tool>) => ({ chart: await env.api.readonly.getAccounts(),
  dimensions: await env.api.readonly.getAccountDimensions(), banks: new Set(["1020/71"]) });
async function setup(name: "distributions" | "trades" | "revaluation" = "distributions") {
  const source = await openActivity(activity().mcp_activity, POOL_CONNECTION, vi.fn());
  if (!source.activity) throw new Error(source.failure?.reason);
  const activity_sha256 = closedActivityDigest(source.activity, source.input, cutoff);
  const opening = poolOpening(0, 0, "1", cutoff);
  const review = {
    investment_account: 1550, investment_dimension_id: null, as_of: cutoff, review_id: "a".repeat(64),
    links: [{ journal_id: 8002, reference: lots[0]!.reference }], split_decisions_sha256: "b".repeat(64),
    reporting_method: "efs_fair_value", account_digest, ledger_sha256: "", positions_sha256: positionsDigest(lots, "fifo"),
    closed_period: { activity_sha256, allocation_sha256: "e".repeat(64), opening_lots_sha256: lotsDigest(lots),
      unrelated_cents: 0, unrelated_journal_ids: [] },
  } satisfies StartFact["historical_review"];
  review.ledger_sha256 = reviewedLedgerDigest(journals, opening, cutoff, review);
  opening.historical_review = review;
  const env = tool(name, { opening, method: "fifo", lots, usd: 0, text: "", journals });
  const lot: LotsFact = { kind: "lots", lightyear_account: opening.lightyear_account, broker_account: opening.broker_account,
    broker_dimension_id: null, as_of: cutoff, method: "fifo", reconciliation_id: "OPEN", lots,
    ledger_sha256: ledgerDigest(journals, 1550, null, []) };
  accountFacts.upsert([bindClosedLots(factsOf("start")[0]!, lot, journals, activity_sha256, await accountRoles(env))]);
  savePeriods([{ method: "fifo", from: null }], new Date().toISOString());
  return env;
}

beforeEach(() => {
  freshBooks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
});
afterEach(forgetBooks);

describe("closed-period history during later runs", () => {
  it.each(["trades", "distributions", "revaluation"] as const)("holds %s on a changed old row even beyond the overlap", async name => {
    const env = await setup(name), before = env.store.read();
    const moved = [twinDeposit("2025-02-01T10:00:00Z", 50.01), purchase, twinIncome("2026-02-27T11:00:00Z", "Interest", "EUR", 0.99)];
    const { payload } = await env.run({ ...activity(moved), ...(name === "revaluation" ? { as_of: MARCH_LAST, expected_usd_holding: 0 } : {}),
      ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}) });
    expect(payload).toMatchObject({ category: "lightyear_historical_review_changed", mutation_occurred: false });
    expect(payload.plan_handle).toBeUndefined();
    expect(env.store.read()).toEqual(before);
    expect(env.create).not.toHaveBeenCalled();
  });
  it("requires complete fresh original pages on later drafts", async () => {
    const env = await setup();
    const { activity_ref } = await openActivity(activity().mcp_activity, env.api.journals.connectionFingerprint, vi.fn());
    for (const source of [activity(original, "2026-02-15"), { mcp_activity: { activity_ref, reconciled: true } }]) {
      const { payload } = await env.run(source);
      expect(payload).toMatchObject({ category: "lightyear_activity_review", mutation_occurred: false });
      expect(payload.plan_handle).toBeUndefined();
    }
    expect(env.create).not.toHaveBeenCalled();
  });
  it.each([{ lightyear_account: "OTHER" }, { broker_account: 1020, broker_dimension_id: 71 },
    { lightyear_account: "OTHER", broker_account: 1020, broker_dimension_id: 71 }])("refuses a moved reviewed account %j", async changes => {
    const env = await setup();
    const { payload } = await env.run({ ...activity(), ...changes });
    expect(payload).toMatchObject({ category: "lightyear_activity_review", mutation_occurred: false });
    expect(payload.plan_handle).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain(account);
    expect(env.api.journals.listAllWithPostings).not.toHaveBeenCalled();
    expect(factsOf("start")).toHaveLength(1);
    expect(env.create).not.toHaveBeenCalled();
  });
  it("allows unchanged activity, but checks late settlements again before a draft is created", async () => {
    const env = await setup();
    const { payload } = await env.run(activity());
    expect(payload.plan_handle, payload.error).toBeTruthy();
    const result = await env.run({ ...activity([deposit, purchase]), dry_run: false, plan_handle: payload.plan_handle });
    expect(result.payload).toMatchObject({ mutation_occurred: false });
    expect(env.create).not.toHaveBeenCalled();
  });
  it.each(["missing", "deleted", "ambiguous", "unassigned"])("refuses a second bank with a %s dimension even when the first resolves", async change => {
    const env = await setup(), { getBankAccounts, getAccountDimensions } = env.api.readonly;
    getBankAccounts.mockResolvedValue([{ id: 1, accounts_dimensions_id: 71 }, { id: 2, accounts_dimensions_id: change === "unassigned" ? undefined : 72 }]);
    const second = { id: 72, accounts_id: 1020, title_est: "Pank" };
    if (change === "deleted") getAccountDimensions.mockResolvedValue([...(await getAccountDimensions()), { ...second, is_deleted: true }]);
    if (change === "ambiguous") getAccountDimensions.mockResolvedValue([...(await getAccountDimensions()), second, { ...second, accounts_id: 1030 }]);
    const { payload } = await env.run(activity());
    expect(payload).toMatchObject({ category: "lightyear_historical_review_changed", mutation_occurred: false });
    expect(payload.plan_handle).toBeUndefined();
    expect(getBankAccounts).toHaveBeenCalledTimes(1);
  });
  it.each(["bank added", "bank removed", "income", "investment"])("rechecks the scoped account classifications on a sale (%s)", async change => {
    const env = await setup("trades"), api = env.api.readonly;
    const args = { ...activity([...original, twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13)]), reporting_method: "efs_fair_value" };
    const [chart, dimensions, banks] = await Promise.all([api.getAccounts(), api.getAccountDimensions(), api.getBankAccounts()]);
    // A bank outside the entries under review has no bearing on the approval.
    api.getBankAccounts.mockResolvedValue([...banks, { id: 2, accounts_dimensions_id: 72 }]);
    api.getAccountDimensions.mockResolvedValue([...dimensions, { id: 72, accounts_id: 1030 }]);
    const intact = (await env.run(args)).payload;
    expect(intact.plan_handle, JSON.stringify(intact)).toBeTruthy();
    if (change === "bank added") api.getAccountDimensions.mockResolvedValue([...dimensions, { id: 72, accounts_id: 8320 }]);
    if (change === "bank removed") api.getBankAccounts.mockResolvedValue([]);
    if (change === "income" || change === "investment") api.getAccounts.mockResolvedValue(chart.map((a: { id: number }) =>
      a.id !== 8320 ? a : change === "income" ? { ...a, account_type_est: "Tulud" } : { ...a, name_est: "Finantsinvesteeringud" }));
    const { payload } = await env.run(args);
    expect(payload).toMatchObject({ category: "lightyear_historical_review_changed", mutation_occurred: false });
    expect(payload.plan_handle).toBeUndefined();
    expect(api.getAccounts).toHaveBeenCalledWith({ fresh: true });
    expect(api.getAccountDimensions).toHaveBeenCalledWith({ fresh: true });
    expect(api.getBankAccounts).toHaveBeenCalledWith({ fresh: true });
    expect(env.create).not.toHaveBeenCalled();
  });
  it.each(["missing lots", "erased link", "reconciliation", "deposit time", "banks"])("checks the predecessor before advancing the date (%s)", async change => {
    const env = await setup(), accounts = await accountRoles(env);
    const start = factsOf("start")[0]!, lot = factsOf("lots")[0]!;
    const digest = start.historical_review!.closed_period!.activity_sha256;
    expect(closedPredecessorIssue(start, MARCH_LAST, journals, accounts, () => digest)).toBeUndefined();
    if (change === "missing lots") accountFacts.replace([start]);
    if (change === "erased link") start.historical_review!.links = [];
    if (change === "reconciliation") accountFacts.upsert([{ ...lot, reconciliation_id: "DIFFERENT" }]);
    if (change === "banks") accounts.banks.clear();
    const rows = change === "deposit time" ? [twinDeposit("2025-02-01T10:01:00Z", 50), purchase, late] : original;
    const source = await openActivity(activity(rows).mcp_activity, POOL_CONNECTION, vi.fn());
    if (!source.activity) throw new Error(source.failure?.reason);
    const read = (day: string) => closedActivityDigest(source.activity, source.input, day);
    expect(closedPredecessorIssue(start, MARCH_LAST, journals, accounts, read)).toBeTruthy();
    expect(closedPredecessorIssue(start, cutoff, journals, accounts, read)).toBeUndefined();
  });
  it.each(["opening", "lots", "investment journal", "bank role"])("stops a batch when the %s changes after the first draft", async change => {
    const env = await setup(), start = factsOf("start")[0]!, lot = factsOf("lots")[0]!;
    const args = activity([...original, twinIncome("2026-03-15T12:00:00Z", "Interest", "EUR", 7)]);
    const source = await openActivity(args.mcp_activity, POOL_CONNECTION, vi.fn());
    if (!source.activity) throw new Error(source.failure?.reason);
    const successor = bindClosedLots(start, { ...lot, as_of: MARCH_FIRST }, journals,
      closedActivityDigest(source.activity, source.input, MARCH_FIRST), await accountRoles(env));
    accountFacts.upsert([successor]);
    const create = env.create.getMockImplementation()!;
    env.create.mockImplementationOnce(async command => {
      const result = await create(command);
      if (change === "opening") accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, links: [] } }]);
      if (change === "lots") accountFacts.upsert([{ ...successor, reconciliation_id: "DIFFERENT" }]);
      if (change === "investment journal") env.ledger.set(9010, hand(9010, MARCH_FIRST, posting(1550, 1), posting(8330, -1)));
      if (change === "bank role") {
        const cached = await env.api.readonly.getBankAccounts();
        env.api.readonly.getBankAccounts.mockImplementation(async (options?: { fresh?: boolean }) => options?.fresh ? [] : cached);
      }
      return result;
    });
    const { exec } = await env.book(args);
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ execution_report: {
      status: "partial_execution", stop_reason: { command_id: "ly-dist-1", code: "lightyear_books_changed" },
    } });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(factsOf("unfinished")).toEqual([]);
  });
  it.each(["removed", "renamed", "changed cost", "advanced without review", "changed policy", "disabled target", "new correction",
    "erased links", "different review", "changed split", "changed reconciliation", "changed support", "unavailable bank list"])("holds a %s in the saved opening", async change => {
    const env = await setup();
    const lot = factsOf("lots")[0]!, start = factsOf("start")[0]!;
    if (change === "removed") accountFacts.replace([start]);
    if (change === "renamed") accountFacts.upsert([{ ...lot, lots: [{ ...lots[0]!, reference: "substitute" }] }]);
    if (change === "changed cost") accountFacts.upsert([{ ...lot, lots: [{ ...lots[0]!, carrying_cents: 999 }] }]);
    if (change === "advanced without review") accountFacts.upsert([{ ...lot, as_of: MARCH_FIRST }]);
    if (change === "changed policy") accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, reporting_method: "efs_micro_abridged_cost" } }]);
    if (change === "erased links") accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, links: [] } }]);
    if (change === "different review") accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, review_id: "f".repeat(64) } }]);
    if (change === "changed split") accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, split_decisions_sha256: "d".repeat(64) } }]);
    if (change === "changed reconciliation") accountFacts.upsert([{ ...lot, reconciliation_id: "DIFFERENT" }]);
    if (change === "changed support") accountFacts.upsert([{ ...start, supporting: [8001] }]);
    if (change === "unavailable bank list") env.api.readonly.getBankAccounts.mockRejectedValue(new Error("not available"));
    if (change === "disabled target") env.api.readonly.getAccounts.mockResolvedValue((await env.api.readonly.getAccounts()).filter((a: { id: number }) => a.id !== 1550));
    if (change === "new correction") env.ledger.set(8010, { ...hand(8010, MARCH_FIRST, posting(8330, -1), posting(8335, 1)), parent_id: 8002 });
    const { payload } = await env.run(activity());
    expect(payload).toMatchObject({ category: "lightyear_historical_review_changed", mutation_occurred: false });
    expect(payload.plan_handle).toBeUndefined();
    expect(env.create).not.toHaveBeenCalled();
  });
  it.each(["review", "closed period", "nonzero USD and EUR"])("refuses a sale when the saved start loses its %s invariant", async change => {
    const env = await setup("trades"), start = factsOf("start")[0]!;
    const args = { ...activity([...original, twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13)]), reporting_method: "efs_fair_value" };
    const first = (await env.run(args)).payload;
    expect(first.plan_handle, JSON.stringify(first)).toBeTruthy();
    if (change === "review") delete start.historical_review;
    if (change === "closed period") delete start.historical_review!.closed_period;
    if (change === "nonzero USD and EUR") Object.assign(start, { usd_cents: 500, eur_cents: 400 });
    accountFacts.upsert([start]);
    const { payload } = await env.run(args);
    expect(payload.plan_handle).toBeUndefined();
    expect(payload.mutation_occurred).toBe(false);
    expect(env.create).not.toHaveBeenCalled();
  });
  it("binds the plan to activity after the start but before the displayed sale window", async () => {
    const income = await setup("distributions");
    const booked = await income.book(activity());
    expect(income.create, JSON.stringify(booked.exec.payload)).toHaveBeenCalledTimes(1);
    const env = tool("trades", { env: income, method: "fifo", lots: [], usd: null, text: "" }), before = env.store.read();
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const next = (amount: number) => ({
      ...input({ source: "mcp", from: "2026-03-15", through: MARCH_LAST, readFrom: HISTORY_FROM, account },
        [], [...original, twinIncome("2026-03-10T12:00:00Z", "Interest", "EUR", amount), sale]),
      reporting_method: "efs_fair_value", cost_basis: { as_of: "2026-03-14", method: "fifo", reconciliation_id: "NEXT",
        complete_statement_confirmed: true, balances_and_fees_reconciled: true, lots },
    });
    const initial = (await env.run(next(5))).payload;
    expect(initial.plan_handle, JSON.stringify(initial)).toBeTruthy();
    const changed = (await env.run({ ...next(5.01), dry_run: false, plan_handle: initial.plan_handle })).payload;
    expect(changed.mutation_occurred, JSON.stringify(changed)).toBe(false);
    expect(env.create).not.toHaveBeenCalled();
    expect(env.store.read()).toEqual(before);
  });
  it("binds the successor's exact remaining references and fees outside the next statement window", async () => {
    const env = await setup("trades");
    const buy = (fee = 1) => twinOrder("2026-03-04T10:00:00Z", "Buy", "SAP", 1, 10, fee);
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const reporting_method = "efs_fair_value";
    const bought = await env.book({ ...activity([...original, buy()]), reporting_method });
    expect(bought.exec.payload.created, JSON.stringify(bought.exec.payload)).toBe(1);
    const next = (fee = 1) => ({ ...input({ source: "mcp", from: "2026-03-15", through: MARCH_LAST, readFrom: HISTORY_FROM, account },
      [], [...original, buy(fee), receipt, sale]), reporting_method });
    const remaining = bought.exec.payload.cost_basis!.closing_lots!;
    expect(remaining).toHaveLength(2);
    const cost_basis = { as_of: "2026-03-14", method: "fifo", reconciliation_id: "NEXT", complete_statement_confirmed: true,
      balances_and_fees_reconciled: true, lots: remaining };
    const before = env.store.read();
    const pending = (await env.run({ ...next(), cost_basis })).payload;
    expect(pending).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
    expect(JSON.stringify(pending)).toContain("draft journal");
    expect(env.store.read()).toEqual(before);
    const distributions = tool("distributions", { env, method: "fifo", lots: [], usd: null, text: "" });
    const known = tool("trades", { env, method: "fifo", lots: [], usd: null, text: "" });
    const withoutIncome = (await known.run({ ...next(), cost_basis })).payload;
    expect(JSON.stringify(withoutIncome)).toContain("outstanding income");
    expect(withoutIncome.plan_handle).toBeUndefined();
    const paid = await distributions.book(activity([...original, buy()]));
    expect(distributions.create, JSON.stringify(paid.exec.payload)).toHaveBeenCalledTimes(1);
    const sales = tool("trades", { env: distributions, method: "fifo", lots: [], usd: null, text: "" });
    for (const index of [0, 1]) {
      const renamed = remaining.map((lot, i) => i === index ? { ...lot, reference: "OR-SUBSTITUTE" } : lot);
      const held = await sales.run({ ...next(), cost_basis: { ...cost_basis, lots: renamed } });
      expect(held.payload).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
      expect(held.payload.plan_handle).toBeUndefined();
    }
    const sold = await sales.book({ ...next(), cost_basis });
    expect(sold.exec.payload.created, JSON.stringify(sold.exec.payload)).toBe(1);
    expect(factsOf("lots")[0]).toMatchObject({ as_of: cost_basis.as_of, reconciliation_id: cost_basis.reconciliation_id,
      reviewed_activity_sha256: expect.stringMatching(/^[a-f0-9]{64}$/), reviewed_lots_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const intact = (await sales.run(next())).payload;
    expect(intact.category, JSON.stringify(intact)).toBeUndefined();
    const renamed = remaining.map((lot, i) => i === 1 ? { ...lot, reference: "OR-SUBSTITUTE" } : lot);
    expect((await sales.run({ ...next(), cost_basis: { ...cost_basis, lots: renamed } })).payload)
      .toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
    const drift = (await sales.run(next(1.01))).payload;
    expect(drift).toMatchObject({ category: "lightyear_historical_review_changed", mutation_occurred: false });
    expect(drift.plan_handle).toBeUndefined();
    expect(sales.create).toHaveBeenCalledTimes(1);
  });
  it.each(["distributions", "trades"] as const)("advances lots after the owner identifies a corrected timestamp in %s", async name => {
    const reporting_method = "efs_fair_value";
    const read = (seconds: string, extra: Twin[] = []) => {
      const time = "2026-03-10T09:00:" + seconds + "Z";
      const row = name === "distributions" ? twinIncome(time, "Interest", "EUR", 5) : twinConversion(time, "EUR", 11, 12.5, 1);
      return input({ source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, readFrom: HISTORY_FROM, account },
        [], [...original, row, ...extra]);
    };
    const options = name === "trades" ? { reporting_method } : {};
    vi.setSystemTime(new Date("2026-10-30T12:00:00Z"));
    const first = await setup(name);
    await first.book({ ...read("02"), ...options });
    expect(first.create).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
    const registered = tool(name, { env: first, method: "fifo", lots: [], usd: null, text: "" });
    const corrected = { ...read("03"), ...options };
    const asked = (await registered.run(corrected)).payload;
    const question = asked.needs_decision?.find(q => q.journal_id === 9001);
    expect(question?.question_id, JSON.stringify(asked)).toBeTruthy();
    const replacement = name === "distributions" ? "IN-20260310T090003-INTEREST-EUR" : "CN-20260310T090003-CONVERSION-EUR-USD";
    const answered = await registered.book({ ...corrected, own_entries: [{ journal_id: 9001, question_id: question!.question_id, books: [replacement] }] });
    expect(answered.exec.payload.duplicates_skipped, JSON.stringify(answered.exec.payload)).toBe(1);
    expect(registered.create).not.toHaveBeenCalled();
    const trades = tool("trades", { env: registered, method: "fifo", lots: [], usd: null, text: "" });
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const result = await trades.book({ ...read("03", [sale]), reporting_method, cost_basis: { as_of: "2026-03-14",
      method: "fifo", reconciliation_id: "NEXT", complete_statement_confirmed: true, balances_and_fees_reconciled: true, lots } });
    expect(result.exec.payload.created, JSON.stringify(result.dry.payload)).toBe(1);
    expect(factsOf("lots")[0]?.as_of).toBe("2026-03-14");
  });
  it.each([MARCH_FIRST, "2026-03-15"])("holds a conversion requiring a journal before successor lots with the window starting %s", async from => {
    const env = await setup("trades"), before = env.store.read();
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const conversion = twinConversion("2026-03-05T10:00:00Z", "EUR", 11, 12.5, 1);
    const held = (await env.run({ ...input({ source: "mcp", from, through: MARCH_LAST, readFrom: HISTORY_FROM, account },
      [], [...original, conversion, sale]), reporting_method: "efs_fair_value", cost_basis: { as_of: "2026-03-14",
      method: "fifo", reconciliation_id: "NEXT", complete_statement_confirmed: true, balances_and_fees_reconciled: true, lots } })).payload;
    expect(held).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
    expect(JSON.stringify(held)).toContain("conversions");
    expect(held.plan_handle).toBeUndefined();
    expect(env.store.read()).toEqual(before);
    expect(env.create).not.toHaveBeenCalled();
  });
  it.each([10, 11])("accepts journal-free conversion and protects a successor against retroactive revaluation (cost %i)", async cost => {
    const env = await setup("trades");
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const conversion = twinConversion("2026-03-05T10:00:00Z", "EUR", cost, 12.5);
    const source = input({ source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, readFrom: HISTORY_FROM, account },
      [], [...original, conversion, sale]);
    const as_of = "2026-03-14";
    const sold = await env.book({ ...source, reporting_method: "efs_fair_value", cost_basis: { as_of,
      method: "fifo", reconciliation_id: "NEXT", complete_statement_confirmed: true, balances_and_fees_reconciled: true, lots } });
    expect(sold.exec.payload.created, JSON.stringify(sold.exec.payload)).toBe(1);
    expect(factsOf("lots")[0]?.as_of).toBe(as_of);
    const valuation = tool("revaluation", { env, method: "fifo", lots: [], usd: null, text: "" });
    const args = { ...source, as_of, expected_usd_holding: 12.5 };
    const result = (await valuation.run(args)).payload;
    if (cost === 10) expect(result).toMatchObject({ status: "would_record_checkpoint" });
    else {
      expect(result).toMatchObject({ status: "review", review_reason: { code: "usd_pool_checkpoint_after_date" } });
      expect(result.plan_handle).toBeUndefined();
      expect((await valuation.run({ ...args, as_of: MARCH_LAST })).payload).toMatchObject({ status: "would_create" });
    }
    expect(valuation.create).not.toHaveBeenCalled();
  });
  it("requires a registered bank transfer before binding later lots", async () => {
    const env = await setup("trades");
    const transfer = twinDeposit("2026-03-04T10:00:00Z", 35);
    const sale = twinOrder("2026-03-20T14:00:00Z", "Sell", "SAP", 1, 13);
    const args = { ...input({ source: "mcp", from: "2026-03-15", through: MARCH_LAST, readFrom: HISTORY_FROM, account },
      [], [...original, transfer, sale]), reporting_method: "efs_fair_value", cost_basis: { as_of: "2026-03-14",
      method: "fifo", reconciliation_id: "NEXT", complete_statement_confirmed: true, balances_and_fees_reconciled: true, lots } };
    const pending = (await env.run(args)).payload;
    expect(JSON.stringify(pending)).toContain("bank transfers");
    expect(pending.plan_handle).toBeUndefined();
    env.ledger.set(8005, { ...hand(8005, "2026-03-04", posting(1120, 35), posting(1020, -35, 71)), operation_type: "TRANSACTION" });
    const ready = (await env.run(args)).payload;
    expect(ready.plan_handle, JSON.stringify(ready)).toBeTruthy();
    const second = twinDeposit("2026-03-04T10:03:00Z", 35);
    const two = { ...args, ...input({ source: "mcp", from: "2026-03-15", through: MARCH_LAST, readFrom: HISTORY_FROM, account },
      [], [...original, transfer, second, sale]) };
    expect((await env.run(two)).payload.plan_handle).toBeUndefined();
    env.ledger.set(8006, { ...env.ledger.get(8005)!, id: 8006 });
    expect((await env.run(two)).payload.plan_handle).toBeTruthy();
    env.ledger.get(8006)!.effective_date = "2026-03-06";
    const differentDay = (await env.run(two)).payload;
    expect(differentDay.plan_handle).toBeUndefined();
    expect(JSON.stringify(differentDay)).toContain("timing evidence");
    expect(env.create).not.toHaveBeenCalled();
  });
  it("requires the same account identity and permits an independent one", async () => {
    const env = await setup();
    const start = factsOf("start")[0]!;
    const file_path = "base64:csv:" + Buffer.from(lightyearStatementCsv(twinRows([...original, receipt]))).toString("base64");
    const { payload } = await env.run({ file_path, lightyear_account: undefined, statement_exported_on: TODAY });
    expect(payload).toMatchObject({ category: "lightyear_activity_review", mutation_occurred: false });
    expect(closedScopeIssue(start, undefined)).toBeTruthy();
    expect(closedScopeIssue({ ...start, lightyear_account: undefined }, undefined)).toBeTruthy();
    expect(closedScopeIssue({ ...start, lightyear_account: "OTHER", broker_dimension_id: 3 }, "e".repeat(64))).toBeUndefined();
  });
  it("binds a later reconciliation to the opening, its lot identities and the supporting journals", async () => {
    const accounts = await accountRoles(await setup());
    const start = factsOf("start")[0]!, lot = factsOf("lots")[0]!;
    const successor = { ...lot, as_of: MARCH_FIRST, reconciliation_id: "NEXT" };
    const later = hand(8005, MARCH_FIRST, posting(1550, 5), posting(1120, -5));
    const ledger = [...journals, later];
    const saved = bindClosedLots(start, successor, ledger, "d".repeat(64), accounts);
    expect(closedLotsIssue(start, saved, ledger, accounts, () => "d".repeat(64))).toBeUndefined();
    expect(closedLotsIssue(start, saved, ledger, accounts, () => "b".repeat(64))).toBeTruthy();
    expect(closedLotsIssue(start, { ...saved, lots: [{ ...lots[0]!, reference: "substitute" }] }, ledger, accounts)).toBeTruthy();
    expect(closedLotsIssue(start, saved, journals, accounts)).toBeTruthy();
    expect(closedLotsIssue(start, saved, [...ledger, { ...later, id: 8006, parent_id: 8005, effective_date: MARCH_LAST }], accounts)).toBeTruthy();
  });
});
