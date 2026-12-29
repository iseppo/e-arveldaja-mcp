import { expect, it } from "vitest";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinIncome, twinPages } from "../__fixtures__/lightyear-twin.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import type { Journal } from "../types/api.js";
import { parseAccountStatement } from "./csv.js";
import { parseActivity } from "./mcp-activity.js";
import { openingIncomeDetails, openingIncomeReview } from "./opening-income.js";
import { rowName } from "./start.js";

it("shows the two references and each income component in the statement currency", () => {
  const rows = parseAccountStatement(lightyearStatementCsv([
    ["01/02/2026 08:15:00", "DD-A1", "ABC", "", "Dividend", "0", "USD", "0", "12", "1.21", "0.5", "10.30", "1.2"],
    ["02/02/2026 08:15:00", "IN-B2", "", "", "Interest", "0", "EUR", "0", "0.04", "0", "0", "0.04", "0"],
  ]));
  const details = openingIncomeDetails(rows);
  expect(details).toMatchObject([
    { date: "2026-02-01", type: "Dividend", currency: "USD", gross_amount: 12, net_amount: 10.3, tax_amount: 1.2, fee: 0.5 },
    { date: "2026-02-02", type: "Interest", currency: "EUR", gross_amount: 0.04, net_amount: 0.04, tax_amount: 0, fee: 0 },
  ]);
  expect(unwrapUntrustedOcr(details[0]!.reference)).toBe("IN-20260201T081500-DIVIDEND-USD-ABC");
  expect(unwrapUntrustedOcr(details[0]!.broker_reference!)).toBe("DD-A1");
  expect(unwrapUntrustedOcr(details[0]!.ticker!)).toBe("ABC");
  expect(details[1]).not.toHaveProperty("ticker");
  expect(rowName(rows[0]!)).toContain("(2026-02-01 Dividend ABC 10.30 USD)");
});

it("keeps conflicting amounts visible and wraps external display text", () => {
  const rows = parseAccountStatement(lightyearStatementCsv([
    ["03/02/2026 09:00:00", "ref label", "ticker label", "", "Distribution", "0", "currency label", "0", "-2.47", "0", "-0.10", "0", "0"],
  ]));
  const [detail] = openingIncomeDetails(rows);
  expect(detail).toMatchObject({ gross_amount: -2.47, fee: -0.1, net_amount: 0, tax_amount: 0 });
  expect(detail).not.toHaveProperty("broker_reference");
  for (const [field, raw] of [[detail!.reference, "ref label"], [detail!.ticker!, "ticker label"], [detail!.currency, "currency label"]] as const) {
    expect(field).toMatch(/^<<UNTRUSTED_OCR_START:/);
    expect(unwrapUntrustedOcr(field)).toBe(raw);
  }
  const label = rowName(rows[0]!);
  for (const raw of ["ref label", "ticker label", "currency label"]) {
    expect(label).toMatch(new RegExp(`<<UNTRUSTED_OCR_START:([a-f0-9]+)>>\\n${raw}\\n<<UNTRUSTED_OCR_END:\\1>>`));
  }
});

const ref = "DD-0KZJLK1WM4", date = "2026-02-01";
const scope = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: 71 };
const payment = () => parseAccountStatement(lightyearStatementCsv([
  ["01/02/2026 08:15:00", ref, "ABC", "", "Dividend", "0", "EUR", "0", "12", "0", "0", "10", "2"],
]))[0]!;
const journal = (id: number, number = ref) => ({
  ...hand(id, date, posting(1120, 10, 71), posting(8320, -10)), document_number: number,
});

it("shows only registered, scoped journals with an exact income reference and matching day", () => {
  const row = payment();
  const journals: Journal[] = [
    journal(91, "LY:" + ref), journal(81), journal(81),
    { ...journal(1), registered: false }, { ...journal(2), is_deleted: true },
    { ...journal(3), effective_date: "2026-02-02" },
    { ...journal(4), postings: [{ accounts_id: 1120, accounts_dimensions_id: 72, type: "D", amount: 10 }] },
    { ...journal(5), postings: [{ accounts_id: 1100, accounts_dimensions_id: 71, type: "D", amount: 10 }] },
    { ...journal(6), postings: [{ accounts_id: 1120, accounts_dimensions_id: 71, type: "D", amount: 10, is_deleted: true }] },
    { ...journal(7, "K-7"), title: ref }, journal(8, "LY:" + row.reference), journal(9),
    journal(10, ref + "X"), journal(11, "LY:OR-0KZJLK1WM4"),
  ];
  const evidence = { scope, journals, journalStates: new Map([[9, "excluded" as const]]) };
  const [detail] = openingIncomeDetails([row], evidence);
  expect(detail).toMatchObject({
    same_reference_journal_ids: [81, 91], same_reference_journal_count: 2, same_reference_ambiguous: true,
  });
  for (const broker_reference of [undefined, row.reference, "OR-0KZJLK1WM4", ref.toLowerCase()]) {
    const [other] = openingIncomeDetails([{ ...row, broker_reference }], evidence);
    expect(other).not.toHaveProperty("same_reference_journal_ids");
  }
});

it("counts deduction evidence across pages and includes the covered off-day receipt", () => {
  const rows = [0, 1, 2, 3, 4].map(i => ({ ...payment(), broker_reference: ref.slice(0, -1) + i }));
  const journals = [
    journal(1, rows[1]!.broker_reference),
    { ...journal(2, rows[2]!.broker_reference), effective_date: "2026-01-31" },
    journal(3, rows[3]!.broker_reference),
    { ...hand(4, date, posting(1510, 2), posting(8320, -2)), document_number: rows[3]!.broker_reference },
    { ...hand(5, date, posting(1120, 10, 71), posting(1510, 2), posting(8320, -12)), document_number: rows[4]!.broker_reference },
  ];
  const review = openingIncomeReview(rows, rows.slice(0, 1), { scope, journals, journalStates: new Map() },
    { journals, incomeAccounts: new Set([8320]), tax_account: 1510 }, new Set(rows.filter((_, i) => i !== 2)));
  expect(review.income_deduction_summary).toMatchObject({
    checked: 5, review: 3, matched_eur: 2, linked_separate: 1, net_only: 1, no_linked_entry: 1, date_mismatch: 1,
    covered_review_sample: [{ date, reason: "date_mismatch", receipt_journal_date: "2026-01-31", receipt_journal_id: 2 }],
  });
  expect(review.not_booked_income).toHaveLength(1);
});

it("bounds duplicate journal hints without selecting one as a match", () => {
  const journals = [7, 2, 1, 3, 5, 6, 4].map(id => journal(id));
  const [detail] = openingIncomeDetails([payment()], { scope, journals, journalStates: new Map() });
  expect(detail).toMatchObject({
    same_reference_journal_ids: [1, 2, 3, 4, 5], same_reference_journal_count: 7,
    same_reference_ambiguous: true, same_reference_truncated: true,
  });
});

it("keeps USD amount uncertainty separate from EUR net-only and linked deduction counts", () => {
  const usd = { ...payment(), ccy: "USD", gross_amount: 10, net_amount: 8 };
  const debit = { ...hand(1, date, posting(1120, 7.2, 71), posting(8320, -7.2)), document_number: ref };
  const tax = { ...hand(2, date, posting(1510, 1.8), posting(8320, -1.8)), document_number: ref };
  const review = (journals: Journal[]) => openingIncomeReview([usd], [usd], { scope, journals, journalStates: new Map() },
    { journals, incomeAccounts: new Set([8320]), tax_account: 1510 }, new Set([usd])).income_deduction_summary;
  expect(review([debit])).toMatchObject({ review: 1, fx_amount_unverified: 1, net_only: 0 });
  expect(review([debit, tax])).toMatchObject({ review: 0, consistent_usd: 1, linked_separate: 1 });
});

it("keeps journal hints separate for two payments with one movement key", () => {
  const first = payment(), other = { ...first, broker_reference: "DD-9SLK3PQ7RT" };
  const journals = [journal(91), journal(81, other.broker_reference)];
  const details = openingIncomeDetails([first, other], { scope, journals, journalStates: new Map() });
  expect(details).toMatchObject([{ same_reference_journal_ids: [91] }, { same_reference_journal_ids: [81] }]);
});

it.each(["Dividend", "Distribution"] as const)("distinguishes local %s activity IDs from CSV references", kind => {
  const twin = twinIncome("2026-02-01T08:15:00Z", kind, "EUR", 12, 2);
  const document = kind === "Dividend" ? ref : "IN-0KZJLK1WM4";
  twin.rows[0]![1] = document;
  const csv = parseAccountStatement(lightyearStatementCsv(twin.rows));
  const activity = parseActivity({ account_id: "example", month: "2026-02", read_from: date, booked_through: "2026-02-28", pages: twinPages([twin]) })!.rows;
  expect(activity[0]!.reference).toBe(csv[0]!.reference);
  const review = (rows: typeof activity, journals: Journal[], covered = false) => openingIncomeReview(rows, covered ? [] : rows,
    { scope, journals, journalStates: new Map() }, {
      journals, incomeAccounts: new Set([8320]), tax_account: 1510,
      statementState: () => covered ? { state: "booked", by: "tool", ids: [3] } : { state: "open" },
    }, new Set(covered ? [] : rows));
  const same = journal(1, document), off = { ...same, effective_date: "2026-01-31" };
  const other = { ...hand(2, date, posting(1120, 10, 72), posting(8320, -10)), document_number: document };
  expect(review(csv, []).income_deduction_summary).toMatchObject({ no_linked_entry: 1, original_reference_unavailable: 0 });
  for (const candidate of [same, off]) {
    const result = review(activity, [candidate, other]);
    expect(result.income_deduction_summary).toMatchObject({ review: 1, no_linked_entry: 0, original_reference_unavailable: 1 });
    expect(result.not_booked_income[0]).not.toHaveProperty("broker_reference");
    expect(result.not_booked_income[0]!.deduction_check).toMatchObject({
      status: "review", reason: "original_reference_unavailable",
      receipt_hint: { journal_id: 1, date: candidate.effective_date, basis: "nearby_eur_net" },
    });
  }
  for (const candidates of [[], [same, journal(2, document)], [{ ...same, registered: false }], [{ ...same, effective_date: "2026-01-30" }]]) {
    expect(review(activity, candidates).not_booked_income[0]!.deduction_check).not.toHaveProperty("receipt_hint");
  }
  const gross = { ...hand(3, date, posting(1120, 10, 71), posting(1510, 2), posting(8320, -12)), document_number: document };
  expect(review(csv, [gross]).income_deduction_summary).toMatchObject({ matched_eur: 1 });
  expect(review(activity, [gross], true).income_deduction_summary).toMatchObject({
    matched_eur: 0, covered_review_sample: [{ reason: "original_reference_unavailable", receipt_hint: { journal_id: 3, date, basis: "coverage" } }],
  });
});
