import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { factsOf } from "../lightyear/account-facts.js";
import { ExecutionPlanStore } from "../plan-store.js";
import { assertMcpPayloadWithinHardBudget, RESPONSE_BUDGETS } from "../response-budget.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

function opening(count = 1) {
  const rows = [
    twinDeposit("2025-12-01T10:00:00Z", 500),
    twinIncome("2025-12-05T10:00:00Z", "Interest", "EUR", 3),
    twinOrder("2026-03-01T10:00:00Z", "Buy", "SAP", 1, 45),
    ...Array.from({ length: count }, (_, i) =>
      twinIncome(new Date(Date.UTC(2026, 2, 2, 10, i)).toISOString(), "Dividend", "EUR", 5, 1)),
  ];
  return { ...input({ source: "csv", from: "2025-12-01", through: "2026-03-31" }, [], rows), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 0 };
}

it("suggests the unique manual trade on its page without changing coverage or clearing a difference", async () => {
  const entry = { ...hand(9001, "2026-03-01", posting(1120, -45), posting(1550, 45)),
    title: "aktsiad SAP +1 @45", document_number: undefined };
  const env = tool("revaluation", start("fifo", null, [entry]));
  const args = opening();
  const { payload } = await env.run({ ...args, not_booked_kind: "trades" });
  expect(payload).toMatchObject({
    status: "review", not_booked_count: 3, not_booked_view: { count: 1 },
    trade_journal_hints: [{ journal_id: 9001, reference: expect.stringContaining("BUY-EUR-SAP-1") }],
  });
  expect(payload.plan_handle).toBeUndefined();
  const income = await env.run({ ...args, not_booked_kind: "income" });
  expect(income.payload.trade_journal_hints).toBeUndefined();
  expect(factsOf("start")).toEqual([]);
});

it("keeps a proven carrying difference in review even when the page hides all unresolved movements", async () => {
  const env = tool("revaluation", start("fifo", null));
  const args = { ...opening(), not_booked_year: "2024", not_booked_kind: "income" };
  const { payload } = await env.run(args);
  expect(payload).toMatchObject({
    status: "review", not_booked_count: 3, not_booked_view: { count: 0 },
    carrying_value_difference: -462, books_carrying_value: -462,
    latest_not_booked: [expect.stringContaining("2026-03-02"), expect.stringContaining("2026-03-01"), expect.stringContaining("2025-12-05")],
  });
  expect(payload.plan_handle).toBeUndefined();
  const override = await env.run({ ...args, carrying_eur: -461.99 });
  expect(override.payload).toMatchObject({ status: "review", carrying_value_difference: -0.01 });
  expect(override.payload.plan_handle).toBeUndefined();
  const many = await env.run(opening(21));
  expect(many.payload.latest_not_booked).toHaveLength(10);
  expect(many.payload.latest_not_booked).toMatchObject(Array.from({ length: 10 }, (_, n) => expect.stringContaining(`T10${20 - n}00`)));
  expect(factsOf("start")).toEqual([]);
  expect(env.created).toEqual([]);
});

// A legacy aggregate matches the EUR cash, without identifying individual movements.
function reconciledOpening(count: number) {
  const cash = 500 + 3 - 45 + count * 4;
  return tool("revaluation", start("fifo", null, [hand(9001, "2026-03-31", posting(1120, cash), posting(1020, -cash, 71))]));
}

it("filters the complete list before paging and keeps overall totals and approval intact", async () => {
  const env = reconciledOpening(21), args = opening(21);
  const { payload: all } = await env.run(args);
  expect(all.not_booked_count).toBe(23);
  expect(all.not_booked).toBeUndefined();
  const { payload: unfilteredPage } = await env.run({ ...args, not_booked_page: 1 });
  expect(unfilteredPage.not_booked_view).toMatchObject({ page_size: 100, count: 23, pages: 1 });
  expect(unfilteredPage.not_booked).toHaveLength(23);
  const filtered = { ...args, not_booked_year: "2026", not_booked_kind: "income", income_tax_account: 8335, income_fee_account: 8610 };
  const { payload: first, result } = await env.run(filtered);
  assertMcpPayloadWithinHardBudget(first, "detail");
  expect(Buffer.byteLength(result.content[0]!.text)).toBeLessThanOrEqual(RESPONSE_BUDGETS.detail.hard);
  expect(first).toMatchObject({
    not_booked_count: 23, not_booked_by_year: all.not_booked_by_year,
    income_deduction_summary: { checked: 21, matched_eur: 0, consistent_usd: 0, review: 21 },
    not_booked_view: { year: "2026", kind: "income", count: 21, page: 1, page_size: 20, pages: 2 },
  });
  expect(first.not_booked).toHaveLength(20);
  expect(first.not_booked_income).toHaveLength(20);
  expect(first.income_deduction_summary).not.toHaveProperty("covered_review_count");
  const { payload: last } = await env.run({ ...filtered, not_booked_page: 2 });
  expect(last).toMatchObject({
    not_booked_view: { count: 21, page: 2, pages: 2 },
    not_booked: [expect.stringContaining("2026-03-02 Dividend")],
    not_booked_income: [{ gross_amount: 5, net_amount: 4, tax_amount: 1, fee: 0, currency: "EUR" }],
  });
  const keys = JSON.stringify([first.not_booked, last.not_booked]).match(/IN-20260302T\d{6}-DIVIDEND/g);
  expect(new Set(keys).size).toBe(21);
  expect(last.note).toMatch(/all 23/i);
  expect(last.plan_handle).toBeDefined();
  const execute = { ...args, plan_handle: last.plan_handle, dry_run: false };
  expect((await env.run({ ...execute, income_tax_account: 8335 })).result.isError).toBe(true);
  expect((await env.run({ ...execute, not_booked_kind: "income" })).result.isError).toBe(true);
  const { payload: stored } = await env.run(execute);
  expect(stored).toMatchObject({ status: "opening_stored", not_booked_count: 23 });
  for (const field of ["not_booked_view", "not_booked", "not_booked_income", "income_deduction_summary"]) expect(stored[field]).toBeUndefined();
  expect(env.created).toEqual([]);
});

it("keeps movements outside the selected kind in the approval evidence", async () => {
  const env = reconciledOpening(1);
  const { payload } = await env.run({ ...opening(1), not_booked_kind: "trades" });
  expect(payload.plan_handle).toBeDefined();
  expect(payload.not_booked).toHaveLength(1);
  expect(factsOf("start")).toEqual([]);
  const stale = await env.run({ ...opening(2), dry_run: false, plan_handle: payload.plan_handle });
  expect(stale.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
  expect(factsOf("start")).toEqual([]);
});

it("supports either filter on its own and distinguishes empty results from a page past the end", async () => {
  const env = tool("revaluation", start("fifo", null)), args = opening();
  const { payload: byYear } = await env.run({ ...args, not_booked_year: 2025 });
  expect(byYear).toMatchObject({ not_booked_view: { year: "2025", count: 1 }, not_booked: [expect.stringContaining("2025-12-05 Interest")] });
  expect(byYear.not_booked_income).toBeUndefined();
  const { payload: trades } = await env.run({ ...args, not_booked_kind: "trades" });
  expect(trades).toMatchObject({ not_booked_view: { kind: "trades", count: 1 }, not_booked: [expect.stringContaining("Buy SAP")] });
  const { payload: none } = await env.run({ ...args, not_booked_kind: "other" });
  expect(none).toMatchObject({ not_booked_count: 3, not_booked_view: { count: 0, pages: 0 }, not_booked: [] });
  expect((await env.run({ ...args, not_booked_kind: "trades", not_booked_page: 2 })).result.isError).toBe(true);
  for (const mode of ["drop", "revalue"]) {
    const invalid = await env.run({ ...args, mode, not_booked_year: 2026 });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.payload.error).toMatch(/not_booked_year/);
  }
});

it.each([false, true])("shows a conversion once with both cash legs and the included fee (reversed %s)", async reversed => {
  const env = tool("revaluation", start("fifo", null));
  const conversion = twinConversion("2026-03-02T10:00:00Z", "EUR", 100, 108, 0.35);
  if (reversed) conversion.rows.reverse();
  const rows = [twinDeposit("2026-03-01T10:00:00Z", 100), conversion];
  const { payload } = await env.run({ ...input(march, [], rows),
    mode: "opening", as_of: march.through, expected_usd_holding: 108, not_booked_kind: "conversions" });
  const label = expect.stringMatching(/Conversion -100\.00 EUR \/ \+108\.00 USD.*fee 0\.35 EUR included/);
  expect(payload).toMatchObject({
    not_booked_view: { count: 1, pages: 1 }, not_booked: [label], latest_not_booked: [label],
    not_booked_by_year: [{ year: "2026", kind: "conversions", count: 1, total: { EUR: 99.65, USD: 108 } }],
  });
});

it("orders keys newest first before paging without splitting a conversion at the boundary", async () => {
  const env = tool("revaluation", start("fifo", null));
  const trade = (minute: number) => twinOrder(new Date(Date.UTC(2026, 2, 2, 10, minute)).toISOString(), "Buy", "SAP", 1, 1);
  const rows = [twinDeposit("2026-03-01T10:00:00Z", 500),
    ...Array.from({ length: 105 }, (_, i) => trade(i)),
    twinConversion("2026-03-02T10:10:30Z", "EUR", 100, 108, 0.35),
    ...[109, 105, 108, 106, 107].map(trade)];
  const args = { ...input(march, [], rows), mode: "opening", as_of: march.through, expected_usd_holding: 108 };
  const first = await env.run({ ...args, not_booked_page: 1 });
  const second = await env.run({ ...args, not_booked_page: 2 });
  expect(first.payload.not_booked).toHaveLength(100);
  expect(second.payload.not_booked).toHaveLength(11);
  const keys = JSON.stringify([first.payload.not_booked, second.payload.not_booked]).match(/(?:OR|CN)-20260302T\d{6}/g);
  expect(keys?.[99]).toBe("CN-20260302T101030");
  expect(new Set(keys).size).toBe(111);
  expect(keys).toEqual([...keys!].sort((a, b) => b.slice(3).localeCompare(a.slice(3))));
  expect(JSON.stringify(first.payload.not_booked)).toContain("-100.00 EUR / +108.00 USD");
});

it("blocks a first opening with unverified movements and an unavailable comparison regardless of filters", async () => {
  const env = tool("revaluation", start("fifo", null, [
    hand(9001, "2026-02-28", posting(1120, 100), posting(1020, -100, 71)),
    hand(9002, "2026-03-02", posting(1120, -100), posting(1020, 100, 71)),
  ]));
  const rows = [
    twinOrder("2026-03-02T10:00:00Z", "Sell", "SAP", 1, 100),
    twinDeposit("2026-03-02T11:00:00Z", -100),
    twinIncome("2026-03-03T10:00:00Z", "Dividend", "USD", 1),
  ];
  const args = { ...input(march, [], rows), mode: "opening", as_of: march.through, expected_usd_holding: 1 };
  for (const filter of [{}, { not_booked_kind: "income" }, { not_booked_year: 2025, carrying_eur: 0 }]) {
    const { payload } = await env.run({ ...args, ...filter });
    expect(payload).toMatchObject({
      status: "review", carrying_value_unavailable: { reason: "eur_replay_unproven" }, not_booked_count: 2,
      latest_not_booked: [expect.stringContaining("1.00 USD"), expect.stringContaining("Sell SAP 100.00 EUR")],
    });
    expect(payload.plan_handle).toBeUndefined();
  }
  expect(factsOf("start")).toEqual([]);
  expect(env.created).toEqual([]);
});

it.each(["2026-02-28", "2026-03-01"])("an unavailable comparison checks movements strictly after the existing start (%s)", async day => {
  const deposit = hand(8901, "2026-01-03", posting(1120, 500), posting(1020, -500, 71));
  const env = tool("revaluation", start("fifo", 10000, [deposit]));
  const rows = [twinIncome(day + "T10:00:00Z", "Interest", "EUR", 5)];
  const args = { ...input({ ...march, from: "2026-02-15" }, [], rows), mode: "opening", as_of: march.through,
    expected_usd_holding: 100, carrying_eur: 90 };
  const { payload } = await env.run(args);
  expect(payload, JSON.stringify(payload)).toMatchObject({
    carrying_value_unavailable: { reason: "eur_replay_unproven" }, not_booked_count: day > "2026-02-28" ? 1 : 0,
  });
  if (day > "2026-02-28") {
    expect(payload.status).toBe("review");
    expect(payload.plan_handle).toBeUndefined();
    expect(payload.latest_not_booked).toHaveLength(1);
  } else expect(payload.plan_handle).toBeDefined();
  expect(factsOf("start")).toMatchObject([{ as_of: "2026-02-28" }]);
  expect(env.created).toEqual([]);
});

it("orders a date-only movement with its own day in the latest list", async () => {
  const env = tool("revaluation", start("fifo", null));
  const later = twinIncome("2026-03-03T10:00:00Z", "Interest", "USD", 3);
  later.rows[0]![0] = "03/03/2026";
  const rows = [twinDeposit("2026-03-01T10:00:00Z", 200), twinOrder("2026-03-02T10:00:00Z", "Buy", "SAP", 1, 45), later];
  const { payload } = await env.run({ ...input(march, [], rows), mode: "opening", as_of: march.through, expected_usd_holding: 0 });
  expect(payload.latest_not_booked, JSON.stringify(payload)).toEqual([expect.stringContaining("2026-03-03"), expect.stringContaining("2026-03-02")]);
});

it("shows the purchase cash outflow including the fee while the opening is held", async () => {
  const env = tool("revaluation", start("fifo", null));
  const rows = [twinDeposit("2026-03-01T10:00:00Z", 200), twinOrder("2026-03-02T10:00:00Z", "Buy", "SAP", 1, 156.36, .16)];
  const { payload } = await env.run({ ...input(march, [], rows), mode: "opening", as_of: march.through, expected_usd_holding: 0 });
  expect(payload).toMatchObject({
    status: "review", latest_not_booked: [expect.stringContaining("-156.52 EUR")],
    not_booked: [expect.stringContaining("-156.52 EUR")],
    not_booked_by_year: [{ total: { EUR: 156.36 } }],
    note: expect.stringContaining("absolute net amounts"),
  });
});

const interest = (id: number, usd: number) => movement({ id, at: "2026-03-12T10:00:00Z", kind: "income", interest: true, usd });
const march = { source: "csv", from: "2026-03-01", through: "2026-03-31" } as const;

async function setIncomeType(env: ReturnType<typeof tool>) {
  const chart: { id: number; account_type_est?: string; is_valid: boolean }[] = await env.api.readonly.getAccounts();
  chart.find(account => account.id === 8320)!.account_type_est = "Tulud";
  return chart;
}

it("shows a same-reference journal for review without treating its net-only entry as a booked dividend", async () => {
  const dividend = twinIncome("2026-03-12T10:00:00Z", "Dividend", "EUR", 12, 2);
  dividend.rows[0]![1] = "DD-0KZJLK1WM4";
  const netOnly = { ...hand(9001, "2026-03-12", posting(1120, 10), posting(8320, -10)), document_number: "LY:DD-0KZJLK1WM4" };
  const env = tool("revaluation", start("fifo", null, [netOnly]));
  await setIncomeType(env);
  const args = { ...input(march, [], [dividend]), mode: "opening", as_of: march.through, expected_usd_holding: 0 };
  const { payload } = await env.run({ ...args, not_booked_kind: "income", income_tax_account: 8335 });
  expect(payload).toMatchObject({
    status: "would_store_opening", not_booked_count: 1,
    not_booked_income: [{ gross_amount: 12, net_amount: 10, tax_amount: 2,
      same_reference_journal_ids: [9001], same_reference_journal_count: 1,
      deduction_check: { status: "review", reason: "net_only" } }],
    note: expect.stringMatching(/reference alone does not prove/i),
  });
  expect((await env.run(args)).payload.not_booked_income).toBeUndefined();
  expect(factsOf("start")).toEqual([]);
  expect(env.created).toEqual([]);
});

it("checks a referenced tax gross-up outside the broker ledger without booking or changing coverage", async () => {
  const date = "2026-03-12", document_number = "DD-0KZJLK1WM4";
  const dividend = twinIncome(date + "T10:00:00Z", "Dividend", "EUR", 12, 2);
  dividend.rows[0]![1] = document_number;
  const net = { ...hand(9001, date, posting(1120, 10), posting(8320, -10)), document_number };
  const tax = { ...hand(9002, date, posting(8335, 2), posting(8320, -2)), document_number };
  const env = tool("revaluation", start("fifo", null, [net, tax]));
  const chart = await setIncomeType(env);
  chart.find(account => account.id === 8610)!.is_valid = false;
  const args = { ...input(march, [], [dividend]), mode: "opening", as_of: march.through, expected_usd_holding: 0, not_booked_kind: "income" };
  const { payload } = await env.run({ ...args, income_tax_account: 8335 });
  expect(payload).toMatchObject({
    not_booked_count: 1, not_booked_income: [{ same_reference_journal_ids: [9001],
      deduction_check: { status: "matched_eur", tax: { account: 8335, journal_id: 9002 } } }],
  });
  expect((await env.run(args)).payload.not_booked_income).toMatchObject([{ deduction_check: { status: "review" } }]);
  expect(factsOf("start")).toEqual([]);
  expect(env.created).toEqual([]);
});

it("requires chart accounts other than broker cash and confines deduction account arguments to income previews", async () => {
  const env = tool("revaluation", start("fifo", null)), args = opening();
  for (const invalid of [
    { income_tax_account: 8335 }, { income_fee_account: 8610, not_booked_kind: "trades" },
    { income_fee_account: 1120, not_booked_kind: "income" }, { income_tax_account: 1120, not_booked_kind: "income" },
    { income_tax_account: 9999, not_booked_kind: "income" },
    { income_fee_account: 9999, not_booked_kind: "income" },
  ]) {
    const { payload, result } = await env.run({ ...args, ...invalid });
    expect(result.isError).toBe(true);
    expect(payload.plan_handle).toBeUndefined();
  }
  expect(factsOf("start")).toEqual([]);
});

it("includes covered platform fees in the selected year's checks without adding them to the unverified list", async () => {
  const date = "2026-03-12", document_number = "IN-0KZJLK1WM4";
  const fund = twinIncome(date + "T10:00:00Z", "Distribution", "EUR", 12);
  fund.rows[0]![1] = document_number;
  fund.rows[0]![10] = "2.00";
  fund.rows[0]![11] = "10.00";
  const receipt = { ...hand(9001, date, posting(1120, 10), posting(8610, 2), posting(8320, -12)), document_number };
  const env = tool("revaluation", start("fifo", null, [receipt]));
  const chart = await setIncomeType(env);
  const args = { ...input(march, [], [fund]), mode: "opening", as_of: march.through, expected_usd_holding: 0 };
  const { payload: unfiltered } = await env.run(args);
  expect(unfiltered.not_booked_count).toBe(0);
  expect(unfiltered.income_deduction_summary).toBeUndefined();
  const filter = { ...args, not_booked_kind: "income" };
  expect((await env.run(filter)).payload).toMatchObject({
    not_booked_count: 0, not_booked_income: [],
    income_deduction_summary: { checked: 1, matched_eur: 1, consistent_usd: 0, review: 0 },
  });
  expect((await env.run({ ...filter, income_fee_account: 8335 })).payload.income_deduction_summary).toMatchObject({
    review: 1, covered_review_count: 1, covered_review_sample: [{ date, reason: expect.any(String), broker_reference: expect.stringContaining(document_number) }],
  });
  expect((await env.run({ ...filter, not_booked_year: "2025" })).payload.income_deduction_summary).toMatchObject({ checked: 0 });
  chart.find(account => account.id === 8610)!.is_valid = false;
  expect((await env.run(filter)).payload.income_deduction_summary).toMatchObject({ review: 1, matched_eur: 0 });
});

it("keeps every income payment and broker reference for one paged movement key", async () => {
  const env = tool("revaluation", start("fifo", null)), pair = [interest(1, 10000), interest(2, 12000)];
  const args = { ...input(march, pair), mode: "opening", as_of: march.through, expected_usd_holding: 220 };
  const { payload } = await env.run({ ...args, not_booked_kind: "income" });
  expect(payload).toMatchObject({
    not_booked_count: 1, not_booked_by_year: [{ count: 1, total: { USD: 220 } }],
    not_booked_view: { count: 1, pages: 1, page_income_rows: 2 },
    not_booked: [expect.stringContaining("2 income rows")],
    latest_not_booked: [expect.stringContaining("2 income rows sharing one movement key")],
    not_booked_income: [
      { broker_reference: expect.stringContaining(pair[0]!.ref), gross_amount: 100, net_amount: 100 },
      { broker_reference: expect.stringContaining(pair[1]!.ref), gross_amount: 120, net_amount: 120 },
    ],
  });
  const all = await env.run(args);
  expect(all.payload.not_booked).toEqual([expect.stringContaining("2 income rows")]);
  expect(all.payload.not_booked_income).toBeUndefined();
});

it("refuses an oversized income page instead of returning part of a group", async () => {
  const env = tool("revaluation", start("fifo", null));
  const many = Array.from({ length: 201 }, (_, i) => interest(i + 1, 100));
  const { payload } = await env.run({ ...input(march, many), mode: "opening", as_of: march.through, expected_usd_holding: 201, not_booked_kind: "income" });
  expect(payload).toMatchObject({ category: "invalid_arguments", error: expect.stringContaining("200 income rows") });
  expect(payload.plan_handle).toBeUndefined();
  expect(payload.not_booked_income).toBeUndefined();
});

it("refuses a grouped income page over the byte limit before issuing a handle", async () => {
  // The legacy aggregate posted 119.50 EUR for 150 USD. The reporting-day rate gives 120 EUR.
  const receipt = hand(9001, "2026-03-12", posting(1120, 119.50), posting(8320, -119.50));
  const env = tool("revaluation", start("fifo", null, [receipt]));
  const many = Array.from({ length: 150 }, (_, i) => interest(i + 1, 100));
  const args = { ...input(march, many), mode: "opening", as_of: march.through, expected_usd_holding: 150 };
  const issue = vi.spyOn(ExecutionPlanStore.prototype, "issue");
  try {
    const { payload, result } = await env.run({ ...args, not_booked_kind: "income" });
    expect(issue).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ category: "response_budget_exceeded", error: expect.stringMatching(/source statement/i) });
    expect(payload.plan_handle).toBeUndefined();
    expect(payload.not_booked_income).toBeUndefined();
    expect(payload.not_booked).toBeUndefined();
    expect((await env.run(args)).payload.plan_handle).toBeUndefined();
    const reconciled = await env.run({ ...args, carrying_eur: 119.50 });
    expect(reconciled.payload).toMatchObject({ carrying_value_difference: 0, not_booked_count: 1 });
    expect(reconciled.payload.plan_handle).toBeDefined();
    expect(issue).toHaveBeenCalledTimes(1);
  } finally { issue.mockRestore(); }
});
