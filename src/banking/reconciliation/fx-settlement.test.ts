import { describe, expect, it } from "vitest";
import type { Account, PurchaseInvoice, Transaction } from "../../types/api.js";
import { readFileSync } from "node:fs";
import { fxAccountProblem, fxInvoiceDateProblem, fxLineDistributionAmount, fxLineLimitCents, planFxSettlement } from "./fx-settlement.js";
import { computeExactMatchProjection } from "./duplicate-policy.js";
import { exactMatchFingerprint } from "./projection.js";
import { EXACT_FOREIGN_AMOUNT, matchScore } from "./match-score.js";
import { exactMatchReviewCommands, renderExactMatchCompact, renderExactMatchPayload } from "./presenter.js";

// Owner example: Wise card payment of 20 USD debited 18.64 EUR; the invoice is
// 20 USD booked at the ECB rate on the tax point = 18.52 EUR base.
const FX_ACCOUNT = 8500;
const wiseRow = (overrides: Partial<Transaction> = {}): Transaction => ({
  id: 4001, status: "PROJECT", is_deleted: false, type: "C",
  amount: 18.64, cl_currencies_id: "EUR", clients_id: 77, date: "2026-12-03", accounts_dimensions_id: 9,
  bank_account_name: "Acme Cloud LLC",
  description: "WISE:CARD_TRANSACTION-123456 [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]",
  ...overrides,
} as Transaction);
const usdInvoice = (overrides: Partial<PurchaseInvoice> = {}): PurchaseInvoice => ({
  id: 7001, number: "INV-7001", clients_id: 77, client_name: "Acme Cloud LLC", cl_currencies_id: "USD",
  gross_price: 20, currency_rate: 1.0799, base_gross_price: 18.52, payment_status: "", status: "CONFIRMED", create_date: "2026-12-01",
  ...overrides,
} as unknown as PurchaseInvoice);
const FX_OK = { accountsId: FX_ACCOUNT };
const DEFAULT = 90;

describe("planFxSettlement", () => {
  it("books the invoice at its EUR base and the overpaid 0.12 EUR as an exchange loss", () => {
    const plan = planFxSettlement(wiseRow(), usdInvoice());
    expect(plan).toEqual({ kind: "line", invoiceAmount: 18.52, difference: 0.12, direction: "loss", foreignCurrency: "USD", foreignAmount: 20 });
    expect(fxLineDistributionAmount(plan as { difference: number; direction: "loss" })).toBe(0.12);
  });

  it("books an underpaid 0.12 EUR as an exchange gain (negative FX row)", () => {
    const plan = planFxSettlement(wiseRow({ amount: 18.40 }), usdInvoice());
    expect(plan).toMatchObject({ kind: "line", invoiceAmount: 18.52, difference: 0.12, direction: "gain" });
    expect(fxLineDistributionAmount(plan as { difference: number; direction: "gain" })).toBe(-0.12);
  });

  it("needs no line when the bank paid exactly the EUR base", () => {
    expect(planFxSettlement(wiseRow({ amount: 18.52 }), usdInvoice())).toEqual({ kind: "exact", invoiceAmount: 18.52 });
  });

  it("does not apply to a partial payment (foreign amount below the invoice gross)", () => {
    expect(planFxSettlement(wiseRow({ amount: 9.32, description: "WISE:CARD_TRANSACTION-123456 [wise_reviewed] fx=USD:10.00 Wise fee not separated (included) Acme [source_direction=OUT]" }), usdInvoice())).toBeUndefined();
  });

  it("does not apply to a EUR invoice, another currency, or a row without reviewed foreign evidence", () => {
    expect(planFxSettlement(wiseRow(), usdInvoice({ cl_currencies_id: "EUR", gross_price: 20, base_gross_price: 20, currency_rate: 1 }))).toBeUndefined();
    expect(planFxSettlement(wiseRow(), usdInvoice({ cl_currencies_id: "GBP" }))).toBeUndefined();
    expect(planFxSettlement(wiseRow({ description: "Acme Cloud LLC 20.00 USD" }), usdInvoice())).toBeUndefined();
    expect(planFxSettlement(wiseRow({ cl_currencies_id: "USD" }), usdInvoice())).toBeUndefined();
    expect(planFxSettlement(wiseRow({ base_amount: 18.5 }), usdInvoice())).toBeUndefined();
  });

  it("holds a difference above max(1.00 EUR, 3 % of the base)", () => {
    expect(fxLineLimitCents(18.52)).toBe(100);
    expect(fxLineLimitCents(100)).toBe(300);
    const plan = planFxSettlement(wiseRow({ amount: 19.53 }), usdInvoice());
    expect(plan).toMatchObject({ kind: "hold", reason: expect.stringContaining("1.01 EUR, more than the 1.00 EUR limit") });
    expect(planFxSettlement(wiseRow({ amount: 19.52 }), usdInvoice())).toMatchObject({ kind: "line", difference: 1, direction: "loss" });
    const big = usdInvoice({ gross_price: 108, currency_rate: 1.08, base_gross_price: 100 });
    const bigRow = (amount: number) => wiseRow({ amount, description: "WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=USD:108.00 Wise fee not separated (included) Acme [source_direction=OUT]" });
    expect(planFxSettlement(bigRow(97), big)).toMatchObject({ kind: "line", difference: 3, direction: "gain" });
    expect(planFxSettlement(bigRow(96.99), big)).toMatchObject({ kind: "hold" });
  });

  it("holds an invoice that is not unpaid or whose base disagrees with its rate", () => {
    expect(planFxSettlement(wiseRow(), usdInvoice({ payment_status: "PARTIALLY_PAID" }))).toMatchObject({ kind: "hold" });
    expect(planFxSettlement(wiseRow(), usdInvoice({ base_gross_price: 18.9 }))).toMatchObject({ kind: "hold", reason: expect.stringContaining("rate") });
  });
});

describe("fxAccountProblem", () => {
  const account = (overrides: Partial<Account> = {}): Account => ({
    id: FX_ACCOUNT, name_est: "Kasum/kahjum valuutakursi muutustest", account_type_est: "Tulud", is_valid: true,
    allows_dimensions: false, transaction_out_bindable: true, ...overrides,
  } as Account);
  it("accepts an active, bindable, dimensionless non-equity account", () => {
    expect(fxAccountProblem([account()], FX_ACCOUNT)).toBeUndefined();
    expect(fxAccountProblem([account({ transaction_out_bindable: false, transaction_out_user_bindable: true, transaction_out_user_bindable_set: true })], FX_ACCOUNT)).toBeUndefined();
  });
  it.each([
    ["missing", [] as Account[], "not in the chart"],
    ["inactive", [account({ is_valid: false })], "inactive"],
    ["equity", [account({ account_type_est: "Omakapital" })], "equity"],
    ["dimensions", [account({ allows_dimensions: true })], "dimensions"],
    ["not bindable", [account({ transaction_out_bindable: false })], "outgoing bank row"],
  ])("refuses a %s account", (_label, accounts, text) => {
    expect(fxAccountProblem(accounts, FX_ACCOUNT)).toContain(text);
  });
});

describe("computeExactMatchProjection foreign_amount_exact", () => {
  it("scores the reviewed foreign amount but stays below the default threshold on its own", () => {
    const { confidence, reasons } = matchScore(wiseRow(), usdInvoice(), 18.64);
    expect(reasons).toEqual([EXACT_FOREIGN_AMOUNT, "client_id"]);
    expect(confidence).toBe(55);
  });

  it("confirms 18.52 to the invoice plus a 0.12 EUR loss row to the FX account", () => {
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.skipped).toEqual([]);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]).toMatchObject({
      transactionId: 4001, invoiceId: 7001, amount: 18.64, autoConfirmRule: "foreign_amount_exact",
      fxDifference: { invoiceAmount: 18.52, accountsId: FX_ACCOUNT, amount: 0.12, direction: "loss", distributionAmount: 0.12, foreignCurrency: "USD", foreignAmount: 20 },
    });
  });

  it("confirms a 18.40 EUR payment with a 0.12 EUR gain row", () => {
    const projection = computeExactMatchProjection([wiseRow({ amount: 18.40 })], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms[0]?.fxDifference).toMatchObject({ invoiceAmount: 18.52, amount: 0.12, direction: "gain", distributionAmount: -0.12 });
  });

  it("leaves a partial payment out (no FX line, nothing confirmed)", () => {
    const partial = wiseRow({ amount: 9.32, description: "WISE:CARD_TRANSACTION-123456 [wise_reviewed] fx=USD:10.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]" });
    const projection = computeExactMatchProjection([partial], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toEqual([]);
  });

  it("holds a difference over the limit for review", () => {
    const projection = computeExactMatchProjection([wiseRow({ amount: 20 })], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringMatching(/^fx_difference_review: purchase_invoice #7001 .*1\.48 EUR, more than the 1\.00 EUR limit/) }]);
  });

  it("holds the row when the FX account is unavailable or unusable", () => {
    for (const fx of [undefined, { accountsId: FX_ACCOUNT, problem: "FX account 8500 is inactive." }]) {
      const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, undefined, undefined, fx);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]?.reason).toMatch(/^fx_difference_review: .*0\.12 EUR exchange-loss line/);
    }
  });

  it("skips two open invoices of the payee with the same foreign amount as ambiguous", () => {
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice(), usdInvoice({ id: 7002, number: "INV-7002" })], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringContaining("ambiguous_invoice_candidates: purchase_invoice #7001, purchase_invoice #7002") }]);
  });

  it("does not admit another supplier's invoice of the same foreign amount", () => {
    const other = usdInvoice({ clients_id: 88, client_name: "Other Corp" });
    expect(computeExactMatchProjection([wiseRow()], [], [other], DEFAULT, undefined, undefined, FX_OK).confirms).toEqual([]);
  });

  it("confirms a payment of exactly the EUR base without an FX line", () => {
    const projection = computeExactMatchProjection([wiseRow({ amount: 18.52 })], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]).toMatchObject({ amount: 18.52, autoConfirmRule: "foreign_amount_exact" });
    expect(projection.confirms[0]?.fxDifference).toBeUndefined();
  });

  it("leaves a EUR invoice confirm unchanged (no FX line, same fingerprint shape)", () => {
    const eurRow = wiseRow({ amount: 20, description: "Acme Cloud LLC", ref_number: "RF-1" } as Partial<Transaction>);
    const eurInvoice = usdInvoice({ cl_currencies_id: "EUR", currency_rate: 1, base_gross_price: 20, bank_ref_number: "RF-1" } as Partial<PurchaseInvoice>);
    const projection = computeExactMatchProjection([eurRow], [], [eurInvoice], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]?.fxDifference).toBeUndefined();
    expect(exactMatchFingerprint(projection, DEFAULT)).not.toContain("fx_line");
  });

  it("binds the FX line into the plan fingerprint", () => {
    const loss = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    const otherAccount = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, undefined, undefined, { accountsId: 8510 });
    expect(exactMatchFingerprint(loss, DEFAULT)).toContain("\"fx_line\"");
    expect(exactMatchFingerprint(loss, DEFAULT)).not.toBe(exactMatchFingerprint(otherAccount, DEFAULT));
  });

  it("shows the FX line in the dry-run preview, plan commands and compact warnings", () => {
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    const fxView = { invoice_amount: 18.52, fx_accounts_id: FX_ACCOUNT, fx_amount: 0.12, kind: "exchange_loss", fx_distribution_amount: 0.12, foreign_amount: 20, foreign_currency: "USD", note: "exchange difference incl. Wise fee" };
    const payload = renderExactMatchPayload({ mode: "DRY_RUN", projection, planHandle: "plan-1" });
    expect(payload.results[0]).toMatchObject({ status: "would_confirm", fx_difference: fxView, match: { auto_confirm_rule: "foreign_amount_exact" } });
    expect(exactMatchReviewCommands(projection).at(-1)?.reviewProjection).toMatchObject({ fx_difference: fxView });
    const { summary } = renderExactMatchCompact({ mode: "DRY_RUN", projection, planHandle: "plan-1" });
    expect(summary.counts).toMatchObject({ foreign_amount_exact: 1, fx_difference_lines: 1 });
    expect(summary.warnings).toEqual(expect.arrayContaining([expect.objectContaining({
      code: "fx_difference_line",
      message: expect.stringContaining("invoice row 18.52 EUR (the invoice's own EUR base; its rate is not changed) plus an exchange loss of 0.12 EUR (exchange difference incl. Wise fee) on account 8500"),
    })]));
  });

  it("counts a draft invoice of the payee with the same foreign amount as a competitor", () => {
    const draft = usdInvoice({ id: 7002, number: "INV-7002", status: "PROJECT" });
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice()], DEFAULT, [usdInvoice(), draft], [], FX_OK);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringContaining("ambiguous_invoice_candidates: purchase_invoice #7001, purchase_invoice #7002") }]);
  });

  it("does not let a PARTIALLY_PAID invoice of the same foreign amount block the rule", () => {
    const residual = usdInvoice({ id: 6999, number: "INV-6999", payment_status: "PARTIALLY_PAID" });
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice(), residual], DEFAULT, [residual, usdInvoice()], [], FX_OK);
    expect(projection.confirms.map(c => [c.invoiceId, c.fxDifference?.amount])).toEqual([[7001, 0.12]]);
  });

  it.each([["first row first", false], ["second row first", true]])("holds both pending rows paying the same foreign amount to one invoice (%s)", (_label, reversed) => {
    const rows = [wiseRow(), wiseRow({ id: 4002, amount: 18.60, description: "WISE:CARD_TRANSACTION-123457 [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]" })];
    const projection = computeExactMatchProjection(reversed ? rows.reverse() : rows, [], [usdInvoice()], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped.map(row => row.transaction_id).sort()).toEqual([4001, 4002]);
    for (const row of projection.skipped) expect(row.reason).toMatch(/^fx_difference_review: purchase_invoice #7001 .*transactions 4001, 4002 carry the same foreign amount/);
  });

  it.each([
    ["a stale unpaid invoice outside the 62-day window", "2026-09-01", "93 days before the payment"],
    ["an invoice dated after the prepayment window", "2026-12-09", "6 days after the payment"],
    ["an invoice without a date", undefined, "date is missing"],
  ])("holds %s for review", (_label, create_date, text) => {
    const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice({ create_date } as Partial<PurchaseInvoice>)], DEFAULT, undefined, undefined, FX_OK);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringContaining(text) }]);
    expect(projection.skipped[0]?.reason).toMatch(/^fx_difference_review:/);
  });

  it("accepts the window edges (62 days before, 5 days after)", () => {
    expect(fxInvoiceDateProblem("2026-10-02", "2026-12-03")).toBeUndefined();
    expect(fxInvoiceDateProblem("2026-10-01", "2026-12-03")).toContain("63 days before");
    expect(fxInvoiceDateProblem("2026-12-08", "2026-12-03")).toBeUndefined();
  });

  describe("score admission never bypasses the foreign_amount_exact guards (Neon #1)", () => {
    const stale = { create_date: "2026-08-01" } as Partial<PurchaseInvoice>;
    const secondRow = (overrides: Partial<Transaction> = {}) => wiseRow({ id: 4002, amount: 18.60, description: "WISE:CARD_TRANSACTION-123457 [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]", ...overrides });

    it.each([90, 95])("holds a stale invoice reached by ref_number + foreign amount + client (score 95, min_confidence %i)", (threshold) => {
      const projection = computeExactMatchProjection([wiseRow({ ref_number: "1234561" })], [], [usdInvoice({ ...stale, bank_ref_number: "1234561" } as Partial<PurchaseInvoice>)], threshold, undefined, undefined, FX_OK);
      expect(projection.confirms).toEqual([]);
      if (threshold === 90) expect(projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringMatching(/^fx_difference_review: .*days before the payment/) }]);
    });

    it.each([["first row first", false], ["second row first", true]])("holds rival rows sharing a ref_number regardless of order (%s)", (_label, reversed) => {
      const rows = [wiseRow({ ref_number: "1234561" }), secondRow({ ref_number: "1234561" })];
      const projection = computeExactMatchProjection(reversed ? rows.reverse() : rows, [], [usdInvoice({ bank_ref_number: "1234561" } as Partial<PurchaseInvoice>)], DEFAULT, undefined, undefined, FX_OK);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped.map(row => row.transaction_id).sort()).toEqual([4001, 4002]);
    });

    it("counts a draft competitor when the open invoice scores by ref_number", () => {
      const open = usdInvoice({ bank_ref_number: "1234561" } as Partial<PurchaseInvoice>);
      const draft = usdInvoice({ id: 7002, number: "INV-7002", status: "PROJECT" });
      const projection = computeExactMatchProjection([wiseRow({ ref_number: "1234561" })], [], [open], DEFAULT, [open, draft], [], FX_OK);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]?.reason).toContain("purchase_invoice #7002");
    });

    it("holds a stale invoice at min_confidence 55 (foreign amount + client alone reach the threshold)", () => {
      const projection = computeExactMatchProjection([wiseRow()], [], [usdInvoice(stale)], 55, undefined, undefined, FX_OK);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]?.reason).toMatch(/^fx_difference_review:/);
    });

    it("still confirms through the guarded rule when the score reaches the threshold", () => {
      for (const [row, threshold] of [[wiseRow(), 55], [wiseRow({ ref_number: "1234561" }), DEFAULT]] as const) {
        const projection = computeExactMatchProjection([row], [], [usdInvoice({ bank_ref_number: "1234561" } as Partial<PurchaseInvoice>)], threshold, undefined, undefined, FX_OK);
        expect(projection.confirms).toHaveLength(1);
        expect(projection.confirms[0]).toMatchObject({ invoiceId: 7001, autoConfirmRule: "foreign_amount_exact" });
      }
    });

    it("keeps the min_confidence opt-out above 90", () => {
      const projection = computeExactMatchProjection([wiseRow({ ref_number: "1234561" })], [], [usdInvoice({ bank_ref_number: "1234561" } as Partial<PurchaseInvoice>)], 95, undefined, undefined, FX_OK);
      expect(projection.confirms).toEqual([]);
    });
  });

  describe("near-parity foreign settlement (Neon #4)", () => {
    const chfRow = wiseRow({ amount: 20, description: "WISE:CARD_TRANSACTION-1 [wise_reviewed] fx=CHF:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]" });
    const chfInvoice = usdInvoice({ cl_currencies_id: "CHF", gross_price: 20, currency_rate: 1.0204, base_gross_price: 19.60 });

    it("scores a 20 EUR payment of a 20 CHF invoice as a foreign amount, not a cross-currency conflict", () => {
      expect(matchScore(chfRow, chfInvoice, 20).reasons).toEqual([EXACT_FOREIGN_AMOUNT, "client_id"]);
    });

    it("confirms 19.60 to the invoice plus a 0.40 EUR loss row", () => {
      const projection = computeExactMatchProjection([chfRow], [], [chfInvoice], DEFAULT, undefined, undefined, FX_OK);
      expect(projection.skipped).toEqual([]);
      expect(projection.confirms[0]).toMatchObject({ autoConfirmRule: "foreign_amount_exact", fxDifference: { invoiceAmount: 19.6, amount: 0.4, direction: "loss" } });
    });

    it("still holds a stale near-parity invoice reached by ref_number (cannot reopen #1)", () => {
      const projection = computeExactMatchProjection([{ ...chfRow, ref_number: "1234561" } as Transaction], [], [usdInvoice({ cl_currencies_id: "CHF", gross_price: 20, currency_rate: 1.0204, base_gross_price: 19.60, create_date: "2026-08-01", bank_ref_number: "1234561" } as Partial<PurchaseInvoice>)], DEFAULT, undefined, undefined, FX_OK);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]?.reason).toMatch(/^fx_difference_review:/);
    });
  });

  it("never lets confirm_transaction opt in to a negative FX row", () => {
    const source = readFileSync(new URL("../../tools/crud/transactions.ts", import.meta.url), "utf8");
    expect(source).not.toContain("fxDifferenceAccountsId");
  });
});
