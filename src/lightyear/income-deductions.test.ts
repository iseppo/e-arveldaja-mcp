import { expect, it } from "vitest";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import type { Journal } from "../types/api.js";
import { parseAccountStatement } from "./csv.js";
import { incomeDeductionChecks, type Evidence } from "./income-deductions.js";

const ref = "DD-0KZJLK1WM4", date = "2026-02-01";
const row = parseAccountStatement(lightyearStatementCsv([
  ["01/02/2026 08:15:00", ref, "ABC", "", "Dividend", "0", "EUR", "0", "12", "0", "0.5", "10", "1.5"],
]))[0]!;
const journal = (id: number, ...lines: ReturnType<typeof posting>[]) => ({ ...hand(id, date, ...lines), document_number: ref });
const receipt = (net = 10) => journal(1, posting(1120, net, 71), posting(8320, -net));
const tax = journal(2, posting(1510, 1.5), posting(8320, -1.5));
const fee = { ...journal(3, posting(8610, 0.5), posting(8320, -0.5)), document_number: "LY:" + ref };
const inline = journal(4, posting(1120, 10, 71), posting(1510, 1.5), posting(8610, 0.5), posting(8320, -12));
function check(journals: Journal[], source = row, extra: Partial<Evidence> = {}) {
  return incomeDeductionChecks([source], {
    scope: { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: 71 },
    journals, journalStates: new Map(), incomeAccounts: new Set([8320]), tax_account: 1510, fee_account: 8610, ...extra,
  })[0];
}

it("traces each tax and fee to an inline debit or a separately linked gross-up", () => {
  expect(check([inline])).toMatchObject({ status: "matched_eur", receipt_journal_id: 4,
    tax: { account: 1510, journal_id: 4, amount_eur: 1.5 }, fee: { account: 8610, journal_id: 4, amount_eur: 0.5 } });
  expect(check([fee, receipt(), tax])).toMatchObject({ status: "matched_eur", receipt_journal_id: 1,
    tax: { journal_id: 2 }, fee: { journal_id: 3 } });
  expect(check([receipt(12), journal(5, posting(1510, 1.5), posting(8610, 0.5), posting(1120, -2, 71))]))
    .toMatchObject({ status: "matched_eur", fee: { journal_id: 5 }, tax: { journal_id: 5 } });
});

it("requires the exact day and original reference, and never guesses a tax account", () => {
  expect(check([receipt()])).toMatchObject({ status: "review", reason: "net_only" });
  expect(check([inline], row, { tax_account: undefined })).toMatchObject({ status: "review", reason: "tax_account_required" });
  expect(check([inline], row, { fee_account: undefined })).toMatchObject({ status: "review", reason: "fee_account_required" });
  expect(check([inline], row, { tax_account: 8610 })).toMatchObject({ status: "review" });
  expect(check([inline], row, { allRows: [row, row] })).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, broker_reference: row.reference })).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, broker_reference: undefined })).toMatchObject({ status: "review" });
  expect(check([receipt(), tax, fee], row, { journalStates: new Map([[2, "excluded"]]) })).toMatchObject({ status: "review" });
  for (const change of [{ document_number: "K-7", title: ref }, { effective_date: "2026-02-02" }, { registered: false }, { is_deleted: true }]) {
    expect(check([receipt(), { ...tax, ...change }, fee])).toMatchObject({ status: "review" });
  }
});

it("refuses duplicate, malformed and misallocated entries, even if the net is unchanged", () => {
  for (const other of [receipt(), { ...fee, id: 8 }, journal(9, posting(1120, 10, 72), posting(8320, -10))]) {
    expect(check([inline, other])).toMatchObject({ status: "review" });
  }
  for (const other of [
    journal(2, posting(1510, 1.5), posting(8400, -1.5)), journal(2, posting(1510, 1.5), posting(8320, -1.49)),
    journal(2, posting(1510, 1.501), posting(8320, -1.501)), journal(2, posting(1510, 1.4), posting(8320, -1.4)),
    journal(2, posting(1510, -1.5), posting(8320, 1.5)), { ...tax, cl_currencies_id: "USD" },
  ]) expect(check([receipt(), other, fee])).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, tax_amount: 0.5, fee: 1.5 })).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, gross_amount: 12.01 })).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, tax_amount: 1.501 })).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, fee: 0, tax_amount: 0 })).toBeUndefined();
});

it("qualifies USD comparisons as common-rate consistency and never assumes parity for other currencies", () => {
  const usd = { ...row, ccy: "USD" };
  const converted = journal(6, posting(1120, 8, 71), posting(1510, 1.2), posting(8610, 0.4), posting(8320, -9.6));
  expect(check([converted], usd)).toMatchObject({ status: "consistent_usd", tax: { amount_eur: 1.2 }, fee: { amount_eur: 0.4 } });
  expect(check([receipt(8), tax, fee], usd)).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, ccy: "GBP" })).toMatchObject({ status: "review" });
});

it("does not call an unverified EUR debit a net USD match, even at a plausible rate", () => {
  const usd = { ...row, ccy: "USD", gross_amount: 10, net_amount: 8, tax_amount: 2, fee: 0 };
  const linked = journal(2, posting(1510, 1.8), posting(8320, -1.8));
  for (const amount of [250, 7.2]) {
    expect(check([receipt(amount), { ...linked, document_number: "batch" }], usd))
      .toMatchObject({ status: "review", reason: "fx_amount_unverified", receipt_journal_id: 1 });
  }
  expect(check([receipt(7.2), linked], usd)).toMatchObject({ status: "consistent_usd", tax: { journal_id: 2 } });
  expect(check([receipt(250), linked], usd)).toMatchObject({ status: "review", reason: "amount_mismatch" });
});

it("reserves a receipt covered by a movement outside the selected year", () => {
  const earlier = { ...row, date: "31/12/2025 08:15:00", reference: "IN-20251231T081500-DIVIDEND-EUR-ABC" };
  const next = { ...row, date: "01/01/2026 08:15:00", reference: "IN-20260101T081500-DIVIDEND-EUR-ABC",
    broker_reference: "IN-" + "a".repeat(32) + "-0" };
  const candidate = { ...receipt(), effective_date: "2025-12-31" };
  const evidence: Partial<Evidence> = {
    journalStates: new Map([[1, "unresolved"]]),
    statementState: key => key === earlier.reference ? { state: "booked", by: "tool", ids: [1] } : { state: "open" },
  };
  expect(check([candidate], next, evidence)?.receipt_hint).toMatchObject({ journal_id: 1 });
  expect(check([candidate], next, { ...evidence, allRows: [earlier, next] })).not.toHaveProperty("receipt_hint");
});

it("never guesses a USD activity link from nominal parity or a locally generated document number", () => {
  const activity = { ...row, ccy: "USD", broker_reference: "IN-" + "a".repeat(32) + "-0" };
  for (const candidate of [receipt(), { ...inline, document_number: activity.broker_reference }]) {
    const result = check([candidate], activity);
    expect(result).toMatchObject({ status: "review", reason: "original_reference_unavailable" });
    expect(result).not.toHaveProperty("receipt_hint");
    expect(result).not.toHaveProperty("receipt_journal_id");
  }
});

it("preserves partial evidence and distinguishes a missing date from a missing account", () => {
  expect(check([receipt(), fee])).toMatchObject({ status: "review", reason: "incomplete_deductions",
    receipt_journal_id: 1, fee: { journal_id: 3, amount_eur: 0.5 }, tax: { account: 1510 } });
  expect(check([{ ...inline, effective_date: "2026-02-02" }])).toMatchObject({ status: "review", reason: "date_mismatch" });
  expect(check([receipt(), tax, journal(3, posting(8610, 0.5), posting(8320, -0.5, 1))])).toMatchObject({ status: "review" });
  expect(check([{ ...inline, postings: inline.postings.map(p => ({ ...p, base_amount: p.amount + 1 })) }])).toMatchObject({ status: "review" });
});

it("hints at a single scoped off-day receipt without treating it as reconciled", () => {
  const off = { ...receipt(), effective_date: "2026-02-02" };
  for (const candidate of [off, { ...inline, effective_date: off.effective_date }]) {
    expect(check([candidate])).toMatchObject({ status: "review", reason: "date_mismatch",
      receipt_journal_id: candidate.id, receipt_journal_date: off.effective_date });
  }
  for (const candidates of [
    [off, tax], [off, off], [{ ...off, registered: false }], [{ ...off, effective_date: "2026-02-30" }],
    [{ ...journal(1, posting(1120, 10, 72), posting(8320, -10)), effective_date: off.effective_date }],
    [{ ...journal(1, posting(1120, 10, 71), posting(1120, -10, 72)), effective_date: off.effective_date }],
    [{ ...tax, effective_date: off.effective_date }],
  ]) {
    const result = check(candidates);
    expect(result).toMatchObject({ status: "review", reason: "date_mismatch" });
    expect(result).not.toHaveProperty("receipt_journal_id");
    expect(result).not.toHaveProperty("receipt_journal_date");
  }
  expect(check([off], row, { journalStates: new Map([[1, "assigned"]]) })).not.toHaveProperty("receipt_journal_id");
});

it("never endorses an owner assignment to a different movement", () => {
  const journalStates = new Map([[4, "assigned" as const]]);
  expect(check([inline], row, { journalStates })).toMatchObject({ status: "review" });
  expect(check([inline], row, { journalStates, statementState: () => ({ state: "booked", by: "owner", ids: [8] }) })).toMatchObject({ status: "review" });
  expect(check([inline], row, { journalStates, statementState: () => ({ state: "booked", by: "owner", ids: [4] }) })).toMatchObject({ status: "matched_eur" });
});

it("compares a disputed hand entry without settling the dispute", () => {
  const extra: Partial<Evidence> = {
    journalStates: new Map([[1, "unresolved"]]),
    statementState: () => ({ state: "disputed", ids: [1], asked: true, message: "Verify hand entry" }),
  };
  expect(check([receipt()], row, extra)).toMatchObject({ status: "review", reason: "net_only" });
  expect(check([receipt(), tax, fee], row, extra)).toMatchObject({ status: "matched_eur" });
  expect(check([receipt(), tax, fee], row, { ...extra, journalStates: new Map([[1, "assigned"]]) })).toMatchObject({ status: "review" });
});

it("requires a chart-confirmed income credit even when the deduction debit and net match", () => {
  const wrong = journal(1, posting(1120, 10, 71), posting(8610, 2), posting(1010, -12));
  const feeOnly = { ...row, tax_amount: 0, fee: 2 };
  expect(check([wrong], feeOnly)).toMatchObject({ status: "review", reason: "income_account_unverified" });
  expect(check([wrong], { ...feeOnly, ccy: "USD" })).toMatchObject({ status: "review", reason: "income_account_unverified" });
  expect(check([receipt(), tax, fee], row, { incomeAccounts: new Set() })).toMatchObject({ status: "review", reason: "income_account_unverified" });
  expect(check([receipt()], row, { incomeAccounts: new Set() })).toMatchObject({ status: "review", reason: "net_only" });
});

it("rejects a cash loop masquerading as a receipt with a separate gross-up", () => {
  const loop = journal(1, posting(1120, 12, 71), posting(1120, -12, 71));
  expect(check([loop, tax, fee])).toMatchObject({ status: "review" });
  const mixed = journal(1, posting(1120, 10, 71), posting(1510, 1.5), posting(1120, -11.5, 71));
  expect(check([mixed, fee])).toMatchObject({ status: "review" });
  expect(check([inline], { ...row, tax_amount: -1.5, gross_amount: 9 })).toMatchObject({ status: "review" });
});
