import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { openingCostReview } from "../lightyear/opening-cost-review.js";
import { apr, at, hand, mar, order, posting, reading } from "../__fixtures__/lightyear-property-history.js";
import type { Journal } from "../types/api.js";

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

it.each(["clean", "offset", "missing-pair", "manual", "unrelated"] as const)("opening compares individual historical sale costs (%s)", async scenario => {
  const manual = scenario === "manual" || scenario === "unrelated";
  const skew = scenario === "offset" || manual ? 10 : 0;
  const rows = [twinDeposit(at("2026-02-16"), 100)];
  const journals: Journal[] = [{ ...hand(8901, "2026-02-16", posting(1120, 100), posting(1020, -100, 71)), operation_type: "TRANSACTION" }];
  for (const [i, day] of ["2026-02-17", "2026-02-18", "2026-03-10", "2026-03-20", "2026-03-23"].entries()) {
    const sale = i % 2 === 1;
    const cost = 100 + (i === 1 ? -skew : skew);
    const omitPair = scenario === "missing-pair" && i < 2;
    const row = order(day, "SAP", sale && !omitPair ? 120 : 100, sale ? "Sell" : "Buy");
    rows.push(row);
    if (omitPair) continue;
    const entry = sale ? hand(8902+i, day, posting(1120, 120), posting(1550, -cost), posting(8330, cost - 120))
      : hand(8902+i, day, posting(1550, 100), posting(1120, -100));
    journals.push({ ...entry, document_number: manual ? null : "LY:" + row.rows[0]![1],
      title: !sale ? "Lightyear Buy: 1.000000 SAP [efs_fair_value]" : manual ? "aktsiad " + (scenario === "manual" ? "sa" : "abc") + " müük"
        : "Lightyear Sell: 1.000000 SAP kasum/kahjum +" + (120-cost) + " EUR" });
  }
  const books = start("fifo", null, journals), opening = tool("revaluation", books);
  const opened = await opening.book({ ...reading(rows, mar, "csv"), mode: "opening", as_of: mar, expected_usd_holding: 0, carrying_eur: 0 });
  expect(opened.exec.payload.status, JSON.stringify(opened.dry.payload)).toBe("opening_stored");
  if (scenario === "offset") expect(opened.dry.payload.not_booked_count).toBe(0);
  rows.push(order("2026-04-15", "SAP", 120, "Sell"));
  const env = tool("trades", { ...books, env: opening, bareList: true });
  for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
  const source = input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: "2020-01-01" }, [], rows);
  const args = (opening_from_history: object) => ({ ...source, reporting_method: "efs_fair_value", cost_basis: { method:"fifo", as_of: mar, complete_statement_confirmed: true, reconciliation_id: "MAR", opening_from_history } });
  const asked = (await env.run(args({}))).payload;
  expect(asked, JSON.stringify(asked)).toMatchObject({ total_carrying_eur: 100, mutation_occurred: false });
  if (scenario === "offset") {
    expect(asked).toMatchObject({ status: "opening_cost_review_required", opening_cost_review: { checked: 5, unchecked: 0, differences: 2,
      samples: [{ journal_id: 8905, calculated_eur: 100, booked_eur: 110 }, { journal_id: 8903, calculated_eur: 100, booked_eur: 90 }] } });
    expect(asked.opening_confirmation).toBeUndefined();
    expect(asked.next_action).toContain("cost_basis.lots");
    const retry = await env.run(args({ confirmed_opening: "0".repeat(64) }));
    expect(retry.payload.status).toBe("opening_cost_review_required");
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(env.created).toEqual([]);
    return;
  }
  const unchecked = scenario === "clean" ? 0 : 2;
  expect(asked).toMatchObject({ status: "opening_confirmation_required", opening_cost_review:
    { checked: 5 - unchecked, unchecked, differences: 0, possible_differences: scenario === "manual" ? 2 : 0 } });
  expect(asked.opening_confirmation).toBeTypeOf("string");
  expect(env.created).toEqual([]);
  if (scenario === "missing-pair") {
    // Both versions of this closed round trip leave the same lot, balances and unchecked count.
    const changed = [...rows];
    changed.splice(1, 2, order("2026-02-17", "SAP", 95), order("2026-02-18", "SAP", 95, "Sell"));
    const stale = await env.run({ ...args({ confirmed_opening: asked.opening_confirmation }),
      ...input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: "2020-01-01" }, [], changed) });
    expect(stale.payload).toMatchObject({ status: "opening_confirmation_required", total_carrying_eur: 100,
      opening_cost_review: { checked: 3, unchecked: 2 } });
    expect(stale.payload.opening_confirmation).not.toBe(asked.opening_confirmation);
    expect(stale.payload.plan_handle).toBeUndefined();
  }
  const booked = await env.book(args({ confirmed_opening: asked.opening_confirmation }));
  expect(booked.dry.payload.plan_handle).toBeTypeOf("string");
  expect(booked.exec.payload.cost_basis?.closing_lots).toEqual([]);
  expect(asked.lots).toMatchObject([{ acquired_on: "2026-03-23", quantity: "1", carrying_cents: 10000 }]);
  expect(env.created, JSON.stringify(booked.exec.payload)).toHaveLength(1);
  expect(env.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120,120),posting(1550,-100),posting(8330,-20)]));
});

const day = "2026-03-10", time = day + "T10:00:00Z";
const accounts = { broker_account: 1120, broker_dimension_id: 71, investment_account: 1550, investment_dimension_id: 72,
  gainAccount: 8330, lossAccount: 8335, feeAccount: 8335 };
const sale = parseAccountStatement(lightyearStatementCsv(twinOrder(time, "Sell", "SAP", 1, 120).rows))[0]!;
const saleCost = { reference: sale.reference, cents: 10000 };
const journal = { ...hand(1, day, posting(1120, 120, 71), posting(1550, -90, 72), posting(8330, -30)), title: "aktsiad SAP -1" };

it("compares the investment debit when a fee was capitalised in the books", () => {
  const purchase = parseAccountStatement(lightyearStatementCsv(twinOrder(time, "Buy", "SAP", 1, 100, 1).rows))[0]!;
  const entry = { ...hand(2, day, posting(1120, -101, 71), posting(1550, 101, 72)), title: "aktsiad SAP +1" };
  expect(openingCostReview([purchase], [{ reference: purchase.reference, cents: 10000 }], { journals: [entry], unread: [] }, accounts))
    .toMatchObject({ checked: 1, differences: 1, samples: [{ type: "Buy", booked_eur: 101, calculated_eur: 100 }] });
});

it("requires a unique scoped individual EUR match and valid balancing legs", () => {
  const review = (journals = [journal], rows = [sale]) => openingCostReview(rows, [saleCost], { journals, unread: [] }, accounts);
  expect(review()).toMatchObject({ checked: 1, differences: 1 });
  expect(review([journal, { ...journal, id: 2 }])).toMatchObject({ checked: 0, unchecked: 1 });
  expect(review([journal], [sale, { ...sale, reference: "other" }])).toMatchObject({ checked: 0, unchecked: 2 });
  expect(review([journal], [{ ...sale, ccy: "USD" }])).toMatchObject({ checked: 0, unchecked: 1 });
  const bad = (...lines: ReturnType<typeof posting>[]) => ({ ...journal, ...hand(1, day, ...lines) });
  for (const other of [
    { ...journal, title: "aktsiad SAP +1" }, { ...journal, title: "aktsiad SAP -2" }, { ...journal, title: "aktsiad SIE -1" },
    { ...journal, registered: false }, { ...journal, effective_date: "2026-03-11" }, { ...journal, document_number: "LY:MONTH:EXAMPLE:2026-03" },
    bad(posting(1120, 120, 70), posting(1550, -90, 72), posting(8330, -30)),
    bad(posting(1120, 120, 71), posting(1550, -90, 73), posting(8330, -30)),
    bad(posting(1120, 120, 71), posting(1550, -90, 72), posting(1020, -30)),
    bad(posting(1120, 120, 71), posting(1550, -90, 72), posting(8330, -31)),
    bad(posting(1120, 120, 71), posting(1550, -90.001, 72), posting(8330, -29.999)),
    bad(posting(1120, 120, 71), posting(1550, -90, 72), posting(1550, -30, 72)),
  ]) expect(review([other])).toEqual({ checked: 0, unchecked: 1, differences: 0, possible_differences: 0, samples: [] });
});
