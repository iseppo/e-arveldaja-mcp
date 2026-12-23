import { describe, expect, it } from "vitest";
import { computeExactMatchProjection, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, THIRD_PARTY_PAYER_NEXT_ACTION } from "./duplicate-policy.js";
import { exactMatchFingerprint } from "./projection.js";
import { matchScore } from "./match-score.js";
import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { withSignedCamtMarker } from "../../__fixtures__/camt-marker.js";
import { buildCamtDescriptionWithMetadata, isTrustedCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";

// The EIS case, verified live: Rahandusministeerium (2309260) paid an invoice
// that belongs to EIS (2327264). journal.clients_id is copied from the
// TRANSACTION, so auto-confirming files the receivable under the payer and
// leaves the invoice open in the invoice client's sub-ledger. Such a match must
// leave the confirm set entirely — while still consuming the invoice key, so no
// other transaction can claim the same invoice in the same run.

const PAYER = 2309260;
const INVOICE_CLIENT = 2327264;
// exact_amount (40) + ref_number (40) = 80. A differing payer earns no
// client_id points, so 80 is the threshold at which such a row can reach the
// exact-confirm set at all; an equal client adds 15 for 95.
const THRESHOLD = 80;

function tx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: 1210,
    status: "PROJECT",
    is_deleted: false,
    type: "D",
    amount: 1488.0,
    base_amount: 1488.0,
    ref_number: "REF-1488",
    clients_id: PAYER,
    date: "2026-09-10",
    accounts_dimensions_id: 9,
    cl_currencies_id: "EUR",
    ...overrides,
  } as Transaction;
}

function sale(overrides: Partial<SaleInvoice> = {}): SaleInvoice {
  return {
    id: 501,
    number: "ARV-501",
    clients_id: INVOICE_CLIENT,
    gross_price: 1488.0,
    base_gross_price: 1488.0,
    bank_ref_number: "REF-1488",
    payment_status: "NOT_PAID",
    status: "CONFIRMED",
    client_name: "EIS",
    cl_currencies_id: "EUR",
    ...overrides,
  } as SaleInvoice;
}

const NO_PURCHASES: PurchaseInvoice[] = [];

describe("computeExactMatchProjection third-party-payer partition", () => {
  it("routes a differing payer to review, confirms nothing, and still consumes the invoice", () => {
    const projection = computeExactMatchProjection([tx()], [sale()], NO_PURCHASES, THRESHOLD);

    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([{
      transaction_id: 1210,
      date: "2026-09-10",
      amount: 1488.0,
      currency: "EUR",
      invoice_type: "sale_invoice",
      invoice_id: 501,
      invoice_number: "ARV-501",
      transaction_clients_id: PAYER,
      invoice_clients_id: INVOICE_CLIENT,
      confidence: 80,
      reason: "third_party_payer",
      next_action: THIRD_PARTY_PAYER_NEXT_ACTION,
    }]);
  });

  it("does not let a second transaction claim the invoice a reviewed row consumed", () => {
    const projection = computeExactMatchProjection(
      [tx(), tx({ id: 1211, clients_id: INVOICE_CLIENT, date: "2026-09-11" })],
      [sale()],
      NO_PURCHASES,
      THRESHOLD,
    );

    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toHaveLength(1);
    expect(projection.thirdPartyPayerReviews[0]!.transaction_id).toBe(1210);
  });

  it("reviews a match whose invoice carries no client at all", () => {
    const projection = computeExactMatchProjection([tx()], [sale({ clients_id: undefined })], NO_PURCHASES, THRESHOLD);

    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toHaveLength(1);
    expect(projection.thirdPartyPayerReviews[0]!.reason).toBe("invoice_client_missing");
    expect(projection.thirdPartyPayerReviews[0]!.invoice_clients_id).toBeNull();
  });

  it("confirms an equal client unchanged, with no client update", () => {
    const projection = computeExactMatchProjection(
      [tx({ clients_id: INVOICE_CLIENT })],
      [sale()],
      NO_PURCHASES,
      THRESHOLD,
    );

    expect(projection.thirdPartyPayerReviews).toEqual([]);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]!.clientResolution).toBe("unchanged");
    expect(projection.confirms[0]!.needsClientUpdate).toBe(false);
  });

  it("keeps the set_missing path for a transaction with no client of its own", () => {
    // No client to vouch for the counterparty, so the direction must be proven.
    const signed = withSignedCamtMarker(tx({ type: "C", clients_id: undefined, cl_currencies_id: "EUR" } as Partial<Transaction>), "CRDT");
    const projection = computeExactMatchProjection([signed], [sale()], NO_PURCHASES, THRESHOLD);

    expect(projection.thirdPartyPayerReviews).toEqual([]);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]!.clientResolution).toBe("set_missing");
    expect(projection.confirms[0]!.needsClientUpdate).toBe(true);
    expect(projection.confirms[0]!.invoiceClientsId).toBe(INVOICE_CLIENT);
  });

  it("holds a signed incoming row stored as C instead of planning its confirm", () => {
    const signed = withSignedCamtMarker(tx({ clients_id: INVOICE_CLIENT, cl_currencies_id: "EUR" } as Partial<Transaction>), "CRDT");
    const projection = computeExactMatchProjection([{ ...signed, type: "C" }], [sale()], NO_PURCHASES, THRESHOLD);

    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: signed.id, reason: expect.stringMatching(/^direction_type_conflict: .*booked the wrong way round/) }]);
    expect(computeExactMatchProjection([signed], [sale()], NO_PURCHASES, THRESHOLD).confirms).toHaveLength(1);
  });

  it("leaves an ambiguous multi-candidate match untouched by the payer partition", () => {
    const projection = computeExactMatchProjection(
      [tx()],
      [sale(), sale({ id: 502, number: "ARV-502" })],
      NO_PURCHASES,
      THRESHOLD,
    );

    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
    // Reported for review instead of silently dropped.
    expect(projection.skipped).toEqual([{
      transaction_id: 1210,
      reason: "ambiguous_invoice_candidates: sale_invoice #501, sale_invoice #502 match this payment; review the references before confirming.",
    }]);
  });
});

describe("exactMatchFingerprint review coverage", () => {
  it("changes when the third-party-payer review set changes", () => {
    const projection = computeExactMatchProjection([tx()], [sale()], NO_PURCHASES, THRESHOLD);
    const withReview = exactMatchFingerprint(projection, THRESHOLD);
    const withoutReview = exactMatchFingerprint({ ...projection, thirdPartyPayerReviews: [] }, THRESHOLD);

    expect(projection.thirdPartyPayerReviews).toHaveLength(1);
    expect(withReview).not.toBe(withoutReview);
  });

  it("changes when a reviewed row's reason changes", () => {
    const projection = computeExactMatchProjection([tx()], [sale()], NO_PURCHASES, THRESHOLD);
    const reasonChanged = {
      ...projection,
      thirdPartyPayerReviews: [{ ...projection.thirdPartyPayerReviews[0]!, reason: "invoice_client_missing" as const }],
    };

    expect(exactMatchFingerprint(projection, THRESHOLD)).not.toBe(exactMatchFingerprint(reasonChanged, THRESHOLD));
  });

  it("changes when a possible-duplicate suspect appears on a confirm", () => {
    const projection = computeExactMatchProjection([tx({ clients_id: INVOICE_CLIENT })], [sale()], NO_PURCHASES, THRESHOLD);
    expect(projection.confirms).toHaveLength(1);
    const clean = exactMatchFingerprint(projection, THRESHOLD);
    const suspect = {
      journal_id: 77, journal_title: "t", document_number: null, operation_type: null,
      date: "2026-09-10", amount: 1488, type: "D" as const, dimension_id: 9, day_distance: 0,
    };
    const withSuspect = { ...projection, confirms: [{ ...projection.confirms[0]!, possibleDuplicatePostings: [suspect] }] };
    expect(exactMatchFingerprint(withSuspect, THRESHOLD)).not.toBe(clean);
  });
});

describe("computeExactMatchProjection signed-outgoing invoice eligibility", () => {
  // A statement-proven debit (CAMT DBIT / Wise OUT) is cash leaving the account.
  // Confirming it against a sale invoice would settle a receivable with money
  // that went out. Only a legacy unsigned `C` keeps the sale-invoice fallback.
  const camtDebit = "Payment\n[e-arveldaja-mcp:camt d=DBIT s=abc123abc123abcd]";

  it("never matches a signed CAMT DBIT row to a sale invoice", () => {
    const projection = computeExactMatchProjection(
      [tx({ type: "C", clients_id: INVOICE_CLIENT, description: camtDebit })],
      [sale()], NO_PURCHASES, THRESHOLD,
    );
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
  });

  it("never matches a signed Wise OUT row to a sale invoice", () => {
    const projection = computeExactMatchProjection(
      [tx({ type: "C", clients_id: INVOICE_CLIENT, description: "WISE:TRANSFER-1 Customer [source_direction=OUT]" })],
      [sale()], NO_PURCHASES, THRESHOLD,
    );
    expect(projection.confirms).toEqual([]);
  });

  it("still matches a signed DBIT row to a purchase invoice", () => {
    const purchase = { ...sale(), id: 601, number: "P-601", client_name: "Vendor" } as unknown as PurchaseInvoice;
    const projection = computeExactMatchProjection(
      [tx({ type: "C", clients_id: INVOICE_CLIENT, description: camtDebit })],
      [], [purchase], THRESHOLD,
    );
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceTable, c.invoiceId])).toEqual([[1210, "purchase_invoices", 601]]);
  });

  // Full review RC1: registration books the bank side from the stored type, so this row would be booked backwards.
  it("holds a legacy unsigned C row that matches a sale invoice, and confirms the same row stored as D", () => {
    const row = (type: string) => tx({ type, clients_id: INVOICE_CLIENT, description: "legacy row" } as Partial<Transaction>);
    const held = computeExactMatchProjection([row("C")], [sale()], NO_PURCHASES, THRESHOLD);
    expect(held.confirms).toEqual([]);
    expect(held.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringMatching(/^invoice_direction_conflict: it matches sale_invoice #501/) }]);
    const right = computeExactMatchProjection([row("D")], [sale()], NO_PURCHASES, THRESHOLD);
    expect(right.confirms.map(c => [c.transactionId, c.invoiceTable])).toEqual([[1210, "sale_invoices"]]);
  });
});

describe("computeExactMatchProjection exact_invoice_base_amount (F5)", () => {
  const eurRow = tx({
    id: 901, type: "C", amount: 290.03, base_amount: undefined, cl_currencies_id: "EUR",
    clients_id: 77, ref_number: "RF-5487", description: "Acme Cloud",
  } as Partial<Transaction>);
  const usdInvoice = {
    id: 5487, number: "INV-5487", clients_id: 77, client_name: "Acme Cloud LLC",
    cl_currencies_id: "USD", gross_price: 334.46, currency_rate: 1.1532, base_gross_price: 290.03,
    bank_ref_number: "RF-5487", payment_status: "NOT_PAID", status: "CONFIRMED",
  } as unknown as PurchaseInvoice;

  it("confirms the unique match at the EUR row amount when min_confidence <= 85", () => {
    const projection = computeExactMatchProjection([eurRow], [], [usdInvoice], 85);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceTable, c.invoiceId, c.amount, c.confidence]))
      .toEqual([[901, "purchase_invoices", 5487, 290.03, 85]]);
    expect(projection.skipped).toEqual([]);
  });

  it("does not confirm at the default threshold of 90", () => {
    const projection = computeExactMatchProjection([eurRow], [], [usdInvoice], 90);
    expect(projection.confirms).toEqual([]);
  });

  // The live API reports an unpaid invoice as "" or null, never "NOT_PAID".
  it.each([[""], [null]])("treats payment_status %j as unpaid (live API shape)", (status) => {
    const live = { ...usdInvoice, payment_status: status } as unknown as PurchaseInvoice;
    const projection = computeExactMatchProjection([eurRow], [], [live], 85);
    expect(projection.confirms.map(c => [c.invoiceId, c.amount, c.confidence])).toEqual([[5487, 290.03, 85]]);
  });

  it.each([["PAID"], ["PARTIALLY_PAID"], ["SOMETHING_NEW"], [undefined]])("never matches a %s invoice at its base amount", (status) => {
    const invoice = { ...usdInvoice, payment_status: status } as unknown as PurchaseInvoice;
    expect(matchScore(eurRow, invoice, 290.03).reasons).not.toContain("exact_invoice_base_amount");
  });

  it("skips two Tier A candidates as ambiguous_foreign_invoice_base", () => {
    const second = { ...usdInvoice, id: 5488, number: "INV-5488", gross_price: 330 } as PurchaseInvoice;
    const projection = computeExactMatchProjection([eurRow], [], [usdInvoice, second], 40);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 901, reason: expect.stringContaining("ambiguous_foreign_invoice_base") }]);
  });

  const eur100 = tx({ id: 902, type: "C", amount: 100, base_amount: undefined, cl_currencies_id: "EUR", clients_id: 77, ref_number: undefined } as Partial<Transaction>);
  const eurInvoice = { ...usdInvoice, id: 6001, cl_currencies_id: "EUR", gross_price: 100, currency_rate: 1, base_gross_price: 100, bank_ref_number: undefined } as unknown as PurchaseInvoice;
  const usd200 = { ...usdInvoice, id: 6002, gross_price: 200, currency_rate: 2, base_gross_price: 100, bank_ref_number: undefined } as unknown as PurchaseInvoice;
  it.each([
    ["EUR invoice first", [eurInvoice, usd200]],
    ["USD invoice first", [usd200, eurInvoice]],
  ])("skips a mixed exact_amount / Tier A tie as ambiguous (%s)", (_label, purchases) => {
    const projection = computeExactMatchProjection([eur100], [], purchases, 40);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 902, reason: expect.stringContaining("ambiguous_foreign_invoice_base") }]);
  });

  it("still skips a foreign-row exact_base_amount match as cross-currency", () => {
    const usdRow = tx({ id: 903, type: "C", amount: 330, base_amount: 290.03, cl_currencies_id: "USD", clients_id: 77, ref_number: "RF-5487" } as Partial<Transaction>);
    const projection = computeExactMatchProjection([usdRow], [], [usdInvoice], 40);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 903, reason: expect.stringContaining("Cross-currency match") }]);
  });
});

describe("computeExactMatchProjection Tier A when the foreign gross equals its base", () => {
  const row = tx({ id: 950, type: "C", amount: 100, base_amount: undefined, cl_currencies_id: "EUR", clients_id: 77, ref_number: "RF-7001" } as Partial<Transaction>);
  const usdEqual = {
    id: 7001, number: "INV-7001", clients_id: 77, client_name: "Acme Cloud LLC", cl_currencies_id: "USD",
    gross_price: 100, currency_rate: 1, base_gross_price: 100, bank_ref_number: "RF-7001",
    payment_status: "NOT_PAID", status: "CONFIRMED",
  } as unknown as PurchaseInvoice;
  const eurInvoice = { ...usdEqual, id: 7002, cl_currencies_id: "EUR" } as unknown as PurchaseInvoice;

  it("does not confirm at the default threshold of 90 (capped at 85)", () => {
    const projection = computeExactMatchProjection([row], [], [usdEqual], 90);
    expect(projection.confirms).toEqual([]);
  });

  it.each([
    ["EUR invoice first", [eurInvoice, usdEqual]],
    ["USD invoice first", [usdEqual, eurInvoice]],
  ])("skips the EUR 100 / USD 100 (base 100) tie as ambiguous (%s)", (_label, purchases) => {
    // No reference: both score 55 (amount 40 + client 15), a true top-score tie.
    const refless = { ...row, ref_number: undefined } as Transaction;
    const unref = purchases.map(p => ({ ...p, bank_ref_number: undefined }) as unknown as PurchaseInvoice);
    const projection = computeExactMatchProjection([refless], [], unref, 40);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 950, reason: expect.stringContaining("ambiguous_foreign_invoice_base") }]);
  });
});


describe("computeExactMatchProjection ref_number_exact rule (live-shaped)", () => {
  // A stored "C" alone proves nothing; its direction comes only from the
  // signed marker; an unpaid confirmed invoice reads back payment_status "".
  // exact_amount (40) + ref_number (40) = 80 < the default 90.
  const DEFAULT = EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  const wiseOut = "WISE:TRANSFER-77 Vendor [source_direction=OUT]";
  const unsignedTx = (overrides: Partial<Transaction> = {}) => tx({
    type: "C", cl_currencies_id: "EUR", clients_id: undefined, description: "Payment ARV-501", ...overrides,
  } as Partial<Transaction>);
  // A genuine, checksum-valid CAMT marker built from the row's own fields.
  const liveTx = (overrides: Partial<Transaction> = {}, direction: "CRDT" | "DBIT" = "CRDT") =>
    withSignedCamtMarker(unsignedTx(overrides), direction);
  const liveSale = (overrides: Partial<SaleInvoice> = {}) => sale({ cl_currencies_id: "EUR", payment_status: "", ...overrides } as Partial<SaleInvoice>);
  const livePurchase = (overrides: Partial<PurchaseInvoice> = {}) => ({
    id: 601, number: "P-601", clients_id: INVOICE_CLIENT, client_name: "Vendor", cl_currencies_id: "EUR",
    gross_price: 1488.0, base_gross_price: 1488.0, bank_ref_number: "REF-1488",
    payment_status: "", status: "CONFIRMED", ...overrides,
  }) as unknown as PurchaseInvoice;

  it("auto-confirms an incoming CRDT payment of a sale invoice at the default threshold, setting the client from the invoice", () => {
    const projection = computeExactMatchProjection([liveTx()], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]).toMatchObject({
      transactionId: 1210, invoiceTable: "sale_invoices", invoiceId: 501, amount: 1488.0, confidence: 80,
      autoConfirmRule: "ref_number_exact", clientResolution: "set_missing", needsClientUpdate: true,
      invoiceClientsId: INVOICE_CLIENT, direction: "D",
    });
  });

  it("auto-confirms an outgoing signed DBIT payment of a purchase invoice (null payment_status)", () => {
    const projection = computeExactMatchProjection(
      [liveTx({}, "DBIT")], [], [livePurchase({ payment_status: null } as never)], DEFAULT,
    );
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]).toMatchObject({
      invoiceTable: "purchase_invoices", invoiceId: 601, autoConfirmRule: "ref_number_exact",
      clientResolution: "set_missing", direction: "C",
    });
  });

  it("leaves a score-qualified match unflagged", () => {
    const projection = computeExactMatchProjection([liveTx({ clients_id: INVOICE_CLIENT })], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toHaveLength(1);
    expect(projection.confirms[0]!.confidence).toBe(95);
    expect(projection.confirms[0]!.autoConfirmRule).toBeUndefined();
  });

  it("binds the rule flag into the plan fingerprint", () => {
    const projection = computeExactMatchProjection([liveTx()], [liveSale()], NO_PURCHASES, DEFAULT);
    const unflagged = { ...projection, confirms: [{ ...projection.confirms[0]!, autoConfirmRule: undefined }] };
    expect(exactMatchFingerprint(projection, DEFAULT)).not.toBe(exactMatchFingerprint(unflagged, DEFAULT));
  });

  it("never applies to an unsigned row (type C without a marker)", () => {
    const projection = computeExactMatchProjection([unsignedTx()], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
  });

  it("never applies to a tampered CAMT marker whose dir no longer matches its sig", () => {
    // A genuine outgoing marker flipped to dir=CRDT keeps its shape (so
    // bankTransactionDirection reads "incoming") but fails its checksum.
    const signed = liveTx({}, "DBIT");
    const tampered = { ...signed, description: signed.description!.replace("dir=DBIT", "dir=CRDT") };
    expect(tampered.description).toContain("dir=CRDT");
    expect(isTrustedCamtDescriptionMetadata(tampered)).toBe(false);
    const projection = computeExactMatchProjection([tampered], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
  });

  it("never applies to a Wise [source_direction] marker, which carries no checksum", () => {
    const projection = computeExactMatchProjection(
      [unsignedTx({ description: wiseOut })], [], [livePurchase({ payment_status: null } as never)], DEFAULT,
    );
    expect(projection.confirms).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["blank", "  "],
  ])("never applies to a row whose currency is %s (not proven EUR)", (_label, currency) => {
    // Sign the marker over the same blank currency the row reads back with, so
    // the checksum verifies and only the explicit-EUR requirement can refuse it.
    const row = unsignedTx({ cl_currencies_id: currency } as Partial<Transaction>);
    const text = "Payment ARV-501";
    const description = buildCamtDescriptionWithMetadata(text, {
      date: row.date!, amount: row.amount, currency: currency ?? "", direction: "CRDT",
      reference_number: row.ref_number ?? undefined, bank_reference: "BR-CCY", description: text,
    });
    const signed = { ...row, description } as Transaction;
    expect(isTrustedCamtDescriptionMetadata(signed)).toBe(true);
    const projection = computeExactMatchProjection([signed], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
  });

  it("never applies when the signed direction does not match the invoice kind", () => {
    expect(computeExactMatchProjection([liveTx({}, "CRDT")], [], [livePurchase()], DEFAULT).confirms).toEqual([]);
    expect(computeExactMatchProjection([liveTx({}, "DBIT")], [liveSale()], NO_PURCHASES, DEFAULT).confirms).toEqual([]);
  });

  it("never applies when the reference is shared by another open invoice of either kind", () => {
    const otherSale = computeExactMatchProjection(
      [liveTx()], [liveSale(), liveSale({ id: 502, number: "ARV-502", gross_price: 10, base_gross_price: 10 })], NO_PURCHASES, DEFAULT,
    );
    expect(otherSale.confirms).toEqual([]);
    const otherPurchase = computeExactMatchProjection(
      [liveTx()], [liveSale()], [livePurchase({ gross_price: 10, base_gross_price: 10 })], DEFAULT,
    );
    expect(otherPurchase.confirms).toEqual([]);
  });

  it.each([
    ["partially paid", { payment_status: "PARTIALLY_PAID" }],
    ["paid", { payment_status: "PAID" }],
    ["unknown payment status", { payment_status: "SOMETHING_NEW" }],
    ["not confirmed", { status: "PROJECT" }],
    ["missing status", { status: undefined }],
  ])("never applies to a %s invoice", (_label, overrides) => {
    const projection = computeExactMatchProjection([liveTx()], [liveSale(overrides as Partial<SaleInvoice>)], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
  });

  it("routes a differing payer to third-party-payer review, never auto", () => {
    const projection = computeExactMatchProjection([liveTx({ clients_id: PAYER })], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews.map(r => [r.transaction_id, r.reason])).toEqual([[1210, "third_party_payer"]]);
  });

  it("never applies to a Tier A (foreign invoice base amount) match", () => {
    const usd = liveSale({ cl_currencies_id: "USD", gross_price: 1700, currency_rate: 0.8753, base_gross_price: 1488.0 } as Partial<SaleInvoice>);
    const projection = computeExactMatchProjection([liveTx({ clients_id: INVOICE_CLIENT })], [usd], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
  });

  it("never applies to a non-EUR row or a row with a differing base amount", () => {
    expect(computeExactMatchProjection([liveTx({ base_amount: 1400 })], [liveSale()], NO_PURCHASES, DEFAULT).confirms).toEqual([]);
    // Nominal AND base both match (exact_amount), but the row's EUR base differs from its amount.
    expect(computeExactMatchProjection(
      [liveTx({ base_amount: 1400 })], [liveSale({ base_gross_price: 1400 })], NO_PURCHASES, DEFAULT,
    ).confirms).toEqual([]);
    // Nominal-only matches across currencies (no base fields): exact_amount, but not EUR on both sides.
    const noBase = { base_gross_price: undefined, currency_rate: undefined } as Partial<SaleInvoice>;
    expect(computeExactMatchProjection(
      [liveTx({ cl_currencies_id: "USD", base_amount: undefined } as Partial<Transaction>)], [liveSale(noBase)], NO_PURCHASES, DEFAULT,
    ).confirms).toEqual([]);
    expect(computeExactMatchProjection(
      [liveTx({ base_amount: undefined })], [liveSale({ ...noBase, cl_currencies_id: "USD" } as Partial<SaleInvoice>)], NO_PURCHASES, DEFAULT,
    ).confirms).toEqual([]);
    expect(computeExactMatchProjection(
      [liveTx({ base_amount: undefined })], [liveSale({ ...noBase, cl_currencies_id: undefined } as Partial<SaleInvoice>)], NO_PURCHASES, DEFAULT,
    ).confirms).toEqual([]);
  });

  it("lets an explicit min_confidence above the default opt out", () => {
    const projection = computeExactMatchProjection([liveTx()], [liveSale()], NO_PURCHASES, 96);
    expect(projection.confirms).toEqual([]);
  });

  it("lets the first row claim the invoice; a second same-reference row gets nothing", () => {
    const projection = computeExactMatchProjection(
      [liveTx(), liveTx({ id: 1211, date: "2026-09-11" })], [liveSale()], NO_PURCHASES, DEFAULT,
    );
    expect(projection.confirms.map(c => c.transactionId)).toEqual([1210]);
  });
});

describe("computeExactMatchProjection direction proof for score-qualified matches", () => {
  // exact_amount (40) + ref_number (40) + client_name_partial (10) = 90, the
  // default. A stored "C" proves nothing: without a verified marker the money
  // may have gone either way, so a substring name match must not settle the
  // invoice — only the invoice's own counterparty (equal client or equal name).
  const DEFAULT = EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  const vendorSale = () => sale({ cl_currencies_id: "EUR", payment_status: "", client_name: "Vendor" } as Partial<SaleInvoice>);
  const row = (overrides: Partial<Transaction> = {}) => tx({
    type: "C", cl_currencies_id: "EUR", clients_id: undefined, bank_account_name: "Vendor Logistics",
    description: "Payment ARV-501", ...overrides,
  } as Partial<Transaction>);

  it("does not auto-confirm an unsigned row on a partial payee name; skips it as direction_unproven", () => {
    const bill = { ...vendorSale(), id: 601, number: "P-601" } as unknown as PurchaseInvoice;
    const projection = computeExactMatchProjection([row()], [], [bill], DEFAULT);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringContaining("direction_unproven") }]);
  });

  it("takes a stored D without any marker as proof for a sale invoice", () => {
    const projection = computeExactMatchProjection([row({ type: "D" })], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceType, c.invoiceId, c.direction])).toEqual([[1210, "sale_invoice", 501, "D"]]);
  });

  it("never lets a stored D prove a direction next to a marker that does not verify", () => {
    const signed = withSignedCamtMarker(row({ type: "D" }), "CRDT");
    const failing = { ...signed, description: signed.description!.replace(/sig=[0-9a-f]+/, "sig=0000000000000000") };
    const poisoned = { ...signed, description: signed.description!.replace(/\]$/, " br=OTHER]") };
    const legacyFailing = { ...signed, description: signed.description!.replace(/ dir=CRDT/, "") };
    const wise = row({ type: "D", description: "WISE:TRANSFER-9 Vendor Logistics [source_direction=IN]" });
    for (const candidate of [failing, poisoned, legacyFailing, wise]) {
      expect(candidate.description).not.toBe(signed.description);
      const projection = computeExactMatchProjection([candidate], [vendorSale()], NO_PURCHASES, DEFAULT);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringContaining("direction_unproven") }]);
    }
  });

  it("never offers a stored D to a purchase invoice, whatever else matches", () => {
    const bill = { ...sale({ payment_status: "" }), id: 601, number: "P-601", client_name: "Vendor Logistics" } as unknown as PurchaseInvoice;
    const matching = { clients_id: INVOICE_CLIENT } as Partial<Transaction>;
    expect(computeExactMatchProjection([row({ ...matching, type: "D" })], [], [bill], DEFAULT).confirms).toEqual([]);
    expect(computeExactMatchProjection([row({ ...matching, type: "C" })], [], [bill], DEFAULT).confirms).toHaveLength(1);
  });

  it("does not auto-confirm on a partial name when the marker is a Wise or tampered CAMT one", () => {
    const wise = row({ description: "WISE:TRANSFER-9 Vendor Logistics [source_direction=IN]" });
    const signedOut = withSignedCamtMarker(row(), "DBIT");
    const tampered = { ...signedOut, description: signedOut.description!.replace("dir=DBIT", "dir=CRDT") };
    for (const candidate of [wise, tampered]) {
      expect(computeExactMatchProjection([candidate], [vendorSale()], NO_PURCHASES, DEFAULT).confirms).toEqual([]);
    }
  });

  // Full review RC1: the same client or name does not make a stored "C" book the bank side of a sale invoice right.
  it.each([
    ["clients_id equals the invoice's", { clients_id: INVOICE_CLIENT }, 95],
    ["payer name equals the invoice client", { bank_account_name: "VENDOR" }, 90],
  ] as Array<[string, Partial<Transaction>, number]>)("holds an unsigned C row whose %s, and confirms it when stored as D", (_label, overrides, confidence) => {
    const held = computeExactMatchProjection([row(overrides)], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(held.confirms).toEqual([]);
    expect(held.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringMatching(/^invoice_direction_conflict: /) }]);
    const projection = computeExactMatchProjection([row({ ...overrides, type: "D" })], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceId, c.confidence])).toEqual([[1210, 501, confidence]]);
  });

  it("auto-confirms a partial-name match whose verified CAMT direction matches the invoice kind", () => {
    const projection = computeExactMatchProjection([withSignedCamtMarker(row(), "CRDT")], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceId, c.confidence, c.autoConfirmRule])).toEqual([[1210, 501, 90, undefined]]);
  });
});

describe("computeExactMatchProjection currency evidence", () => {
  // exact_amount (40) + ref_number (40) + client_name_partial (10) = 90, the
  // default, on an unsigned live-shaped row whose payer name equals the
  // invoice client. The scorer compares bare numbers, so currency must be
  // proven separately before anything is confirmed automatically.
  const DEFAULT = EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  const vendorRow = (overrides: Partial<Transaction> = {}) => tx({
    id: 2001, type: "D", amount: 100, base_amount: undefined, ref_number: "202618", clients_id: undefined,
    bank_account_name: "Vendor", cl_currencies_id: "EUR", description: "Arve 202618", ...overrides,
  } as Partial<Transaction>);
  const vendorSale = (overrides: Partial<SaleInvoice> = {}) => sale({
    id: 701, number: "ARV-701", client_name: "Vendor", gross_price: 100, base_gross_price: 100,
    bank_ref_number: "202618", payment_status: "", cl_currencies_id: "EUR", ...overrides,
  } as Partial<SaleInvoice>);

  it("still auto-confirms an explicit EUR row against a EUR invoice", () => {
    const projection = computeExactMatchProjection([vendorRow()], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceId, c.currency, c.confidence])).toEqual([[2001, 701, "EUR", 90]]);
    expect(projection.skipped).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["blank", "  "],
  ])("skips a row with %s currency as currency_unproven at score 90", (_label, currency) => {
    const projection = computeExactMatchProjection(
      [vendorRow({ cl_currencies_id: currency as never })], [vendorSale()], NO_PURCHASES, DEFAULT,
    );
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 2001,
      reason: expect.stringMatching(/^currency_unproven: sale_invoice #701 .*no explicit currency/),
    }]);
  });

  it("skips an invoice without an explicit currency", () => {
    const projection = computeExactMatchProjection(
      [vendorRow()], [vendorSale({ cl_currencies_id: undefined } as never)], NO_PURCHASES, DEFAULT,
    );
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]!.reason).toMatch(/^currency_unproven: .*invoice carries no explicit currency/);
  });

  it("never auto-confirms a USD row without a base amount against a EUR invoice", () => {
    const projection = computeExactMatchProjection(
      [vendorRow({ cl_currencies_id: "USD" })], [vendorSale()], NO_PURCHASES, DEFAULT,
    );
    expect(projection.confirms).toEqual([]);
    // Equal numbers across currencies now score cross_currency_conflict, so the
    // cross-currency skip fires before the currency-evidence gap.
    expect(projection.skipped).toEqual([{ transaction_id: 2001, reason: expect.stringContaining("Cross-currency match") }]);
  });

  it("auto-confirms a USD row whose finite EUR base amount equals the EUR invoice", () => {
    const projection = computeExactMatchProjection(
      [vendorRow({ cl_currencies_id: "USD", base_amount: 100 })], [vendorSale()], NO_PURCHASES, DEFAULT,
    );
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceId])).toEqual([[2001, 701]]);
  });

  it("still confirms the Tier A foreign-invoice base path (EUR row vs USD invoice base)", () => {
    const usdInvoice = {
      id: 5487, number: "INV-5487", clients_id: 77, client_name: "Acme Cloud LLC",
      cl_currencies_id: "USD", gross_price: 334.46, currency_rate: 1.1532, base_gross_price: 290.03,
      bank_ref_number: "RF-5487", payment_status: "", status: "CONFIRMED",
    } as unknown as PurchaseInvoice;
    const eurRow = tx({ id: 901, type: "C", amount: 290.03, base_amount: undefined, clients_id: 77, ref_number: "RF-5487" } as Partial<Transaction>);
    const projection = computeExactMatchProjection([eurRow], [], [usdInvoice], 85);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceId, c.amount])).toEqual([[901, 5487, 290.03]]);
    expect(projection.skipped).toEqual([]);
  });

  it("binds a currency_unproven skip into the plan fingerprint", () => {
    const confirmed = computeExactMatchProjection([vendorRow()], [vendorSale()], NO_PURCHASES, DEFAULT);
    const skipped = computeExactMatchProjection([vendorRow({ cl_currencies_id: undefined })], [vendorSale()], NO_PURCHASES, DEFAULT);
    expect(exactMatchFingerprint(skipped, DEFAULT)).not.toBe(exactMatchFingerprint(confirmed, DEFAULT));
  });
});

describe("computeExactMatchProjection explains an unverifiable CAMT marker", () => {
  const DEFAULT = EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE;
  const row = (overrides: Partial<Transaction> = {}) => tx({
    type: "C", cl_currencies_id: "EUR", clients_id: undefined, description: "Payment ARV-501", ...overrides,
  } as Partial<Transaction>);
  const liveSale = () => sale({ payment_status: "", client_name: "Vendor" } as Partial<SaleInvoice>);
  const tamper = (signed: Transaction) => ({ ...signed, description: signed.description!.replace("Payment", "Paymant") });

  it("skips a ref_number_exact match whose marker fails its checksum with that reason", () => {
    const tampered = tamper(withSignedCamtMarker(row(), "CRDT"));
    expect(isTrustedCamtDescriptionMetadata(tampered)).toBe(false);
    const projection = computeExactMatchProjection([tampered], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 1210,
      reason: expect.stringMatching(/^direction_unproven: CAMT marker checksum does not verify; sale_invoice #501/),
    }]);
  });

  it("names the failed checksum on a score-qualified direction_unproven skip", () => {
    const tampered = tamper(withSignedCamtMarker(row({ bank_account_name: "Vendor Logistics" }), "CRDT"));
    const projection = computeExactMatchProjection([tampered], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(projection.skipped).toEqual([{
      transaction_id: 1210,
      reason: expect.stringMatching(/^direction_unproven: CAMT marker checksum does not verify; sale_invoice #501 matches/),
    }]);
  });

  it("keeps the plain direction_unproven reason for an unsigned row", () => {
    const bill = { ...liveSale(), id: 601, number: "P-601" } as unknown as PurchaseInvoice;
    const projection = computeExactMatchProjection([row({ bank_account_name: "Vendor Logistics" })], [], [bill], DEFAULT);
    expect(projection.skipped[0]!.reason).toMatch(/^direction_unproven: purchase_invoice #601/);
  });

  it("names the exit that works when the unverifiable row is stored as C and matches a sale invoice", () => {
    const signed = withSignedCamtMarker(row({ bank_account_name: undefined }), "DBIT");
    const legacy = { ...signed, description: signed.description!.replace(/ dir=DBIT/, "").replace("Payment", "Paymant") };
    const { confirms, skipped } = computeExactMatchProjection([legacy], [liveSale()], NO_PURCHASES, DEFAULT);
    expect(confirms).toEqual([]);
    expect(skipped[0]!.reason).toMatch(/^direction_unproven: CAMT marker checksum does not verify; sale_invoice #501/);
    expect(skipped[0]!.reason).toMatch(/type "D"/);
    expect(skipped[0]!.reason).not.toContain("confirm manually");
  });
});

describe("computeExactMatchProjection document_reference_exact rule (Lux, live-shaped)", () => {
  // Live shape (2026-10): two EUR 25.20 Lux Express card payments, each naming
  // its order number; each purchase invoice carries that number on a canonical
  // notes line. No structured payment reference, no transaction client.
  // exact_amount (40) + client_name_partial (10) = 50 for BOTH invoices on
  // BOTH rows, so the score alone can neither admit (90) nor choose (50).
  const LUX_CLIENT = 4100;
  const luxTx = (id: number, text: string, overrides: Partial<Transaction> = {}, direction: "CRDT" | "DBIT" = "DBIT") =>
    withSignedCamtMarker(tx({
      id, type: "C", amount: 25.2, base_amount: 25.2, ref_number: undefined, clients_id: undefined,
      bank_account_name: "Lux Express", date: "2026-10-18", description: text, ...overrides,
    } as Partial<Transaction>), direction);
  const luxInvoice = (id: number, orderNumber: string, overrides: Partial<PurchaseInvoice> = {}) => ({
    id, number: `PI-${id % 100}`, clients_id: LUX_CLIENT, client_name: "Lux Express", cl_currencies_id: "EUR",
    gross_price: 25.2, base_gross_price: 25.2, bank_ref_number: null, payment_status: "", status: "CONFIRMED",
    notes: `Bussipilet Tallinn-Tartu\nOstukorvi/tellimuse nr: ${orderNumber}`, ...overrides,
  }) as unknown as PurchaseInvoice;
  const firstTx = (overrides: Partial<Transaction> = {}, direction: "CRDT" | "DBIT" = "DBIT") =>
    luxTx(14377009, "Lux Express 261018825247", overrides, direction);
  const secondTx = () => luxTx(14377017, "Lux Express 261018825312");
  const invoiceA = (overrides: Partial<PurchaseInvoice> = {}) => luxInvoice(5577728, "261018825247", overrides);
  const invoiceB = (overrides: Partial<PurchaseInvoice> = {}) => luxInvoice(5582125, "261018825312", overrides);
  const confirmRows = (projection: ReturnType<typeof computeExactMatchProjection>) =>
    projection.confirms.map(c => [c.transactionId, c.invoiceId, c.amount, c.direction, c.confidence, c.autoConfirmRule]);

  it.each([[50], [EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE]])("maps each payment to the invoice its order number names at threshold %i", (threshold) => {
    const projection = computeExactMatchProjection([firstTx(), secondTx()], [], [invoiceB(), invoiceA()], threshold);
    expect(confirmRows(projection)).toEqual([
      [14377009, 5577728, 25.2, "C", 50, "document_reference_exact"],
      [14377017, 5582125, 25.2, "C", 50, "document_reference_exact"],
    ]);
    expect(projection.confirms.map(c => [c.matchedDocumentReference, c.clientResolution, c.invoiceClientsId])).toEqual([
      ["261018825247", "set_missing", LUX_CLIENT],
      ["261018825312", "set_missing", LUX_CLIENT],
    ]);
    expect(projection.skipped).toEqual([]);
  });

  it("keeps the numeric score: 40 without a payer name, 55 with the invoice's own client", () => {
    const nameless = computeExactMatchProjection([firstTx({ bank_account_name: undefined } as Partial<Transaction>)], [], [invoiceA()], 90);
    expect(confirmRows(nameless)).toEqual([[14377009, 5577728, 25.2, "C", 40, "document_reference_exact"]]);
    const sameClient = computeExactMatchProjection([firstTx({ clients_id: LUX_CLIENT })], [], [invoiceA()], 90);
    expect(confirmRows(sameClient)).toEqual([[14377009, 5577728, 25.2, "C", 55, "document_reference_exact"]]);
  });

  it("reports two same-amount candidates without document evidence instead of dropping them silently", () => {
    const projection = computeExactMatchProjection([luxTx(14377009, "Lux Express pilet")], [], [invoiceB(), invoiceA()], 50);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 14377009,
      reason: "ambiguous_invoice_candidates: purchase_invoice #5577728, purchase_invoice #5582125 match this payment; review the references before confirming.",
    }]);
  });

  it("reports two document hits as ambiguous even when one would be filtered by its status", () => {
    const both = luxTx(14377009, "Lux Express 261018825247 261018825312");
    const projection = computeExactMatchProjection([both], [], [invoiceA(), invoiceB({ payment_status: "PARTIALLY_PAID" })], 90);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 14377009,
      reason: "ambiguous_invoice_candidates: purchase_invoice #5577728, purchase_invoice #5582125 match this payment; review the references before confirming.",
    }]);
  });

  it("never redirects a second payment of the same order to another same-amount invoice", () => {
    const again = luxTx(14377018, "Lux Express 261018825247", { date: "2026-10-19" } as Partial<Transaction>);
    const projection = computeExactMatchProjection([firstTx(), again], [], [invoiceA(), invoiceB()], 50);
    expect(confirmRows(projection)).toEqual([[14377009, 5577728, 25.2, "C", 50, "document_reference_exact"]]);
    expect(projection.skipped).toEqual([{
      transaction_id: 14377018,
      reason: "document_reference_review: purchase_invoice #5577728 is named in the payment text but it is already matched to another payment in this plan; no other invoice is matched in its place. Review it before confirming.",
    }]);
  });

  it.each([
    ["partially paid", { payment_status: "PARTIALLY_PAID" }, "its payment status is PARTIALLY_PAID"],
    ["paid", { payment_status: "PAID" }, "its payment status is PAID"],
    ["malformed status", { payment_status: "SOMETHING_NEW" }, "its payment status is SOMETHING_NEW"],
    ["draft", { status: "PROJECT" }, "the invoice is not confirmed"],
    ["amount mismatch", { gross_price: 30, base_gross_price: 30 }, "the payment amount is not the invoice total to the cent"],
    ["one cent off", { gross_price: 25.21, base_gross_price: 25.21 }, "the payment amount is not the invoice total to the cent"],
    ["foreign currency", { cl_currencies_id: "USD", base_gross_price: 21, currency_rate: 1.2 }, "the payment and the invoice are not both explicitly EUR"],
    ["missing currency", { cl_currencies_id: undefined }, "the payment and the invoice are not both explicitly EUR"],
  ])("withholds the row when the referenced invoice is %s, with an eligible same-amount invoice beside it", (_label, overrides, why) => {
    const projection = computeExactMatchProjection([firstTx()], [], [invoiceA(overrides as Partial<PurchaseInvoice>), invoiceB()], 50);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 14377009,
      reason: `document_reference_review: purchase_invoice #5577728 is named in the payment text but ${why}; no other invoice is matched in its place. Review it before confirming.`,
    }]);
  });

  it("withholds a row with a differing base amount or no explicit currency", () => {
    for (const row of [{ ...firstTx(), base_amount: 24.9 }, { ...firstTx(), cl_currencies_id: undefined } as unknown as Transaction]) {
      const projection = computeExactMatchProjection([row], [], [invoiceA(), invoiceB()], 50);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped).toEqual([{ transaction_id: 14377009, reason: expect.stringMatching(/^document_reference_review: purchase_invoice #5577728 /) }]);
    }
  });

  it("does not admit an unsigned, Wise-marked or tampered row", () => {
    const unsigned = { ...firstTx(), description: "Lux Express 261018825247" } as Transaction;
    const wise = { ...firstTx(), description: "WISE:CARD_TRANSACTION-9 Lux Express 261018825247 [source_direction=OUT]" } as Transaction;
    const tampered = { ...firstTx(), description: firstTx().description!.replace("Lux Express", "Lux Exprest") } as Transaction;
    expect(isTrustedCamtDescriptionMetadata(tampered)).toBe(false);
    for (const row of [unsigned, wise, tampered]) {
      expect(computeExactMatchProjection([row], [], [invoiceA()], 90).confirms).toEqual([]);
      const beside = computeExactMatchProjection([row], [], [invoiceA(), invoiceB()], 50);
      expect(beside.confirms).toEqual([]);
      expect(beside.skipped).toEqual([{
        transaction_id: 14377009,
        reason: "document_reference_review: purchase_invoice #5577728 is named in the payment text but the payment has no checksum-verified outgoing CAMT direction; no other invoice is matched in its place. Review it before confirming.",
      }]);
    }
  });

  it("does not match a reference carried only in the CAMT marker (br=), and assigns no client", () => {
    const row = withSignedCamtMarker(tx({
      id: 14377009, type: "C", amount: 25.2, base_amount: 25.2, ref_number: undefined, clients_id: undefined,
      bank_account_name: "Lux Express", date: "2026-10-18", description: "subscription",
    } as Partial<Transaction>), "DBIT", "261018825247");
    expect(row.description).toContain("br=261018825247");
    const invoice = invoiceA({ number: "261018825247", notes: null } as Partial<PurchaseInvoice>);
    const projection = computeExactMatchProjection([row], [], [invoice], 90);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([]);
  });

  it("does not match a reference carried only in the CAMT marker (instr=)", () => {
    const base = {
      id: 14377009, status: "PROJECT", is_deleted: false, type: "C", amount: 25.2, base_amount: 25.2,
      clients_id: undefined, bank_account_name: "Lux Express", date: "2026-10-18", accounts_dimensions_id: 9,
      cl_currencies_id: "EUR",
    } as unknown as Transaction;
    const description = buildCamtDescriptionWithMetadata("subscription", {
      date: "2026-10-18", amount: 25.2, currency: "EUR", direction: "DBIT", counterparty_name: "Lux Express",
      bank_reference: "BR-14377009", instruction_id: "4812345", description: "subscription",
    });
    const row = { ...base, description } as Transaction;
    expect(description).toContain("instr=4812345");
    expect(isTrustedCamtDescriptionMetadata(row)).toBe(true);
    const projection = computeExactMatchProjection([row], [], [invoiceA({ number: "4812345", notes: null } as Partial<PurchaseInvoice>)], 90);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([]);
  });

  it("matches an invoice number in the visible payment text", () => {
    const row = luxTx(14377009, "Arve 261018825247");
    const projection = computeExactMatchProjection([row], [], [invoiceA({ number: "261018825247", notes: null } as Partial<PurchaseInvoice>)], 90);
    expect(confirmRows(projection)).toEqual([[14377009, 5577728, 25.2, "C", 50, "document_reference_exact"]]);
  });

  it.each([
    ["a longer token containing the reference", "Lux Express 2610188252470", undefined],
    ["a noncanonical notes line", "Lux Express 261018825247", "Tellimus 261018825247"],
  ])("does not match %s", (_label, text, notes) => {
    const invoice = notes === undefined ? invoiceA() : invoiceA({ notes } as Partial<PurchaseInvoice>);
    expect(computeExactMatchProjection([luxTx(14377009, text)], [], [invoice], 90).confirms).toEqual([]);
  });

  it("reports a structured payment reference naming a different invoice as ambiguous", () => {
    const row = firstTx({ ref_number: "RF-B" } as Partial<Transaction>);
    const projection = computeExactMatchProjection([row], [], [invoiceA(), invoiceB({ bank_ref_number: "RF-B" } as Partial<PurchaseInvoice>)], 90);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{
      transaction_id: 14377009,
      reason: "ambiguous_invoice_candidates: purchase_invoice #5577728, purchase_invoice #5582125 match this payment; review the references before confirming.",
    }]);
  });

  it("keeps a named invoice from being replaced above the default threshold (via the structured-reference conflict)", () => {
    expect(computeExactMatchProjection([firstTx()], [], [invoiceA()], 91).confirms).toEqual([]);
    // B meets the higher score only through its ref_number; A is named in the payment text, so the
    // structured-reference conflict holds the row.
    const row = firstTx({ clients_id: LUX_CLIENT, ref_number: "RF-B" } as Partial<Transaction>);
    const projection = computeExactMatchProjection(
      [row], [], [invoiceA({ payment_status: "PARTIALLY_PAID" }), invoiceB({ bank_ref_number: "RF-B" } as Partial<PurchaseInvoice>)], 95,
    );
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]?.reason).toContain("ambiguous_invoice_candidates");
  });

  it("leaves an incoming payment's sale-invoice match untouched by a purchase reference in its text", () => {
    const incoming = firstTx({ ref_number: "REF-1488", clients_id: INVOICE_CLIENT } as Partial<Transaction>, "CRDT");
    const saleInvoice = sale({ gross_price: 25.2, base_gross_price: 25.2, payment_status: "" } as Partial<SaleInvoice>);
    const projection = computeExactMatchProjection([incoming], [saleInvoice], [invoiceA({ payment_status: "PARTIALLY_PAID" })], 90);
    expect(projection.confirms.map(c => [c.transactionId, c.invoiceType, c.invoiceId, c.confidence, c.autoConfirmRule])).toEqual([
      [14377009, "sale_invoice", 501, 95, undefined],
    ]);
  });

  it("routes a differing payer or a missing invoice client to review, never reassigning", () => {
    const payer = computeExactMatchProjection([firstTx({ clients_id: PAYER })], [], [invoiceA()], 90);
    expect(payer.confirms).toEqual([]);
    expect(payer.thirdPartyPayerReviews.map(r => [r.transaction_id, r.invoice_id, r.reason])).toEqual([[14377009, 5577728, "third_party_payer"]]);
    const noClient = computeExactMatchProjection([firstTx()], [], [invoiceA({ clients_id: undefined } as Partial<PurchaseInvoice>)], 90);
    expect(noClient.confirms).toEqual([]);
    expect(noClient.thirdPartyPayerReviews.map(r => [r.transaction_id, r.invoice_id, r.reason])).toEqual([[14377009, 5577728, "invoice_client_missing"]]);
  });

  it("binds the matched reference into the plan fingerprint", () => {
    const projection = computeExactMatchProjection([firstTx()], [], [invoiceA()], 90);
    const withoutReference = {
      ...projection,
      confirms: projection.confirms.map(c => ({ ...c, matchedDocumentReference: undefined })),
    };
    expect(exactMatchFingerprint(projection, 90)).toContain('"matched_document_reference":"261018825247"');
    expect(exactMatchFingerprint(withoutReference, 90)).not.toEqual(exactMatchFingerprint(projection, 90));
  });
});

describe("computeExactMatchProjection Wise card with a client resolved from history", () => {
  // EUR 90 Anthropic card row as the Wise import now creates it: client
  // 2010417 from earlier confirmed card payments, unsigned Wise OUT marker.
  const wiseCard = (overrides: Partial<Transaction> = {}) => tx({
    id: 14400001, type: "C", amount: 90, base_amount: 90, ref_number: undefined, clients_id: 2010417,
    bank_account_name: "Anthropic Claude Subscription", date: "2026-09-17",
    description: "WISE:CARD_TRANSACTION-3001 Anthropic Claude Subscription [source_direction=OUT]", ...overrides,
  } as Partial<Transaction>);
  const anthropicInvoice = {
    id: 5600001, number: "INV-ANT-9", clients_id: 2010417, client_name: "Anthropic", cl_currencies_id: "EUR",
    gross_price: 90, base_gross_price: 90, bank_ref_number: null, payment_status: "", status: "CONFIRMED",
  } as unknown as PurchaseInvoice;

  it("confirms at threshold 50 with confidence 55 (amount 40 + client 15) and not at 90", () => {
    const at50 = computeExactMatchProjection([wiseCard()], [], [anthropicInvoice], 50);
    expect(at50.confirms.map(c => [c.transactionId, c.invoiceId, c.confidence, c.autoConfirmRule])).toEqual([[14400001, 5600001, 55, undefined]]);
    expect(computeExactMatchProjection([wiseCard()], [], [anthropicInvoice], 90).confirms).toEqual([]);
  });

  it("keeps the direction refusal at threshold 50 without the client", () => {
    const projection = computeExactMatchProjection([wiseCard({ clients_id: undefined })], [], [anthropicInvoice], 50);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 14400001, reason: expect.stringMatching(/^direction_unproven: purchase_invoice #5600001/) }]);
  });
});

describe("computeExactMatchProjection payment text naming another invoice", () => {
  // Live 2026-11-28 (Meening): "Arve nr 128" paid with invoice 127's reference scored 127 at 90+.
  const purchase = (id: number, number: string, ref: string): PurchaseInvoice => ({
    id, number, clients_id: 77, client_name: "Meening OÜ", gross_price: 240, base_gross_price: 240,
    bank_ref_number: ref, payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR",
  } as PurchaseInvoice);
  const payment = (description: string): Transaction => withSignedCamtMarker({
    id: 14379256, status: "PROJECT", is_deleted: false, type: "C", amount: 240, base_amount: 240,
    ref_number: "58118229", clients_id: 77, date: "2026-10-26", accounts_dimensions_id: 9, accounts_id: 1020,
    cl_currencies_id: "EUR", description, bank_account_name: "Meening OÜ",
  } as Transaction, "DBIT");
  const purchases = [purchase(127, "127", "58118229"), purchase(128, "128", "58707481")];

  it("sends the row to review instead of confirming the reference's invoice", () => {
    const projection = computeExactMatchProjection([payment("Arve nr 128")], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 14379256, reason: expect.stringContaining("payment_text_names_other_invoice") }]);
    expect(projection.skipped[0]!.reason).toContain("purchase_invoice #128");
  });

  it("holds a payment naming 1127 when only invoice 127 carries its reference (Astra rr1 D1)", () => {
    const projection = computeExactMatchProjection([payment("Arve nr 1127")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 14379256, reason: expect.stringContaining("payment_text_names_other_invoice") }]);
  });

  describe("a right invoice number and payee settle the payment despite a stale reference (owner 2026-11-29)", () => {
    const paid127 = { ...purchases[0]!, payment_status: "PAID" } as PurchaseInvoice;
    const run = (rows: Transaction[], open: PurchaseInvoice[], reference: PurchaseInvoice[] = [paid127, ...open]) =>
      computeExactMatchProjection(rows, [], open, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, reference);

    it("confirms 128 when the reference names paid invoice 127", () => {
      const projection = run([payment("Arve nr 128")], [purchases[1]!]);
      expect(projection.skipped).toEqual([]);
      expect(projection.confirms).toEqual([expect.objectContaining({
        transactionId: 14379256, invoiceId: 128, autoConfirmRule: "payment_text_invoice_number", matchedDocumentReference: "128" })]);
    });
    it("matches the payee by name when the payment carries no client", () => {
      const row = withSignedCamtMarker({ ...payment("Arve nr 128"), clients_id: null } as Transaction, "DBIT");
      expect(run([row], [purchases[1]!]).confirms).toEqual([expect.objectContaining({ invoiceId: 128, clientResolution: "set_missing" })]);
    });
    it("keeps it in review when the reference still names another unpaid invoice", () => {
      const open127 = { ...purchases[0]!, gross_price: 120, base_gross_price: 120 } as PurchaseInvoice;
      const projection = run([payment("Arve nr 128")], [open127, purchases[1]!], [open127, purchases[1]!]);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]!.reason).toContain("bank reference identifies purchase_invoice #127 (nr 127), not paid yet");
    });
    it("keeps it in review when the reference names a draft invoice", () => {
      const draft130 = { ...purchases[0]!, id: 130, number: "130", status: "PROJECT", payment_status: "NOT_PAID" } as PurchaseInvoice;
      const projection = run([payment("Arve nr 128")], [purchases[1]!], [paid127, draft130, purchases[1]!]);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped[0]!.reason).toContain("purchase_invoice #130 (nr 130), not paid yet");
    });
    it.each([
      ["another supplier's payment", { clients_id: 99, bank_account_name: "Muu OÜ" }, "Arve nr 128"],
      ["a different amount", { amount: 200, base_amount: 200 }, "Arve nr 128"],
      ["a second number named", {}, "Arve nr 128, 130"],
      ["a non-EUR payment", { cl_currencies_id: "USD" }, "Arve nr 128"],
    ])("does not confirm %s", (_name, changes, description) => {
      const row = withSignedCamtMarker({ ...payment(description), ...changes } as Transaction, "DBIT");
      expect(run([row], [purchases[1]!]).confirms).toEqual([]);
    });
    it("does not confirm without a verified outgoing direction", () => {
      const row = { ...payment("Arve nr 128"), description: "Arve nr 128" } as Transaction;
      expect(run([row], [purchases[1]!]).confirms).toEqual([]);
    });
    it("does not confirm a partially paid invoice", () => {
      const partial = { ...purchases[1]!, payment_status: "PARTIALLY_PAID" } as PurchaseInvoice;
      expect(run([payment("Arve nr 128")], [partial]).confirms).toEqual([]);
    });
    it("settles one invoice only once in a run", () => {
      const second = withSignedCamtMarker({ ...payment("Arve nr 128"), id: 14379257 } as Transaction, "DBIT");
      expect(run([payment("Arve nr 128"), second], [purchases[1]!]).confirms.map(c => c.transactionId)).toEqual([14379256]);
    });
    it("is off above the default threshold", () => {
      expect(computeExactMatchProjection([payment("Arve nr 128")], [], [purchases[1]!], 95, [paid127, purchases[1]!]).confirms).toEqual([]);
    });
  });

  it("does not confirm an order-reference match contradicted by a short invoice number", () => {
    const purchaseWithOrder = { ...purchases[0]!, notes: "Ostukorvi/tellimuse nr: ORDER-2026-117" };
    const invoices = [purchaseWithOrder, purchases[1]!];
    const row = withSignedCamtMarker({ ...payment("Order ORDER-2026-117"), ref_number: null }, "DBIT");
    expect(computeExactMatchProjection([row], [], invoices, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE).confirms)
      .toEqual([expect.objectContaining({ invoiceId: 127, autoConfirmRule: "document_reference_exact" })]);

    const contradicted = withSignedCamtMarker({ ...row, description: "Order ORDER-2026-117; Arve nr 128" }, "DBIT");
    const projection = computeExactMatchProjection([contradicted], [], invoices, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: row.id, reason: expect.stringContaining("payment_text_names_other_invoice") }]);
  });

  it.each(["Arve nr 127, arve nr 128", "Arve nr 127, 128", "Arve nr 127 ja 128"])("holds a multi-invoice payment: %s", description => {
    const projection = computeExactMatchProjection([payment(description)], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 14379256, reason: expect.stringContaining("payment_text_names_other_invoice") }]);
  });

  it.each(["Arve nr 127, 128", "Arve nr 128, 129"])("holds %s with only invoice 127 in the ledger", description => {
    const projection = computeExactMatchProjection([payment(description)], [], [purchases[0]!], 90);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]?.reason).toContain("payment_text_names_other_invoice");
  });

  it("considers a paid sale invoice with a printed prefix and suffix", () => {
    const openSale = sale();
    const paidSale = sale({ id: 502, number: undefined, number_prefix: "A-", number_suffix: "27", payment_status: "PAID" });
    const incoming = withSignedCamtMarker(tx({ clients_id: INVOICE_CLIENT, description: "Arve nr A-27" }), "CRDT");
    const projection = computeExactMatchProjection([incoming], [openSale], [], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [], [openSale, paidSale]);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: incoming.id, reason: expect.stringContaining("sale_invoice #502") }]);
  });

  it("never names another supplier's invoice of the same number, and holds the unknown number (Astra D1)", () => {
    const otherSupplier = { ...purchase(990, "128", "11111111"), clients_id: 99, payment_status: "PAID" } as PurchaseInvoice;
    const projection = computeExactMatchProjection([payment("Arve nr 128")], [], [purchases[0]!, otherSupplier], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]?.reason).toContain("no such invoice of this client");
    expect(projection.skipped[0]?.reason).not.toContain("#990");
  });

  it("holds a payment naming one invoice number not in the books (Astra D1)", () => {
    const projection = computeExactMatchProjection([payment("Arve nr 128")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]?.reason).toContain("payment_text_names_other_invoice");
    expect(projection.skipped[0]?.reason).toContain("128 → no such invoice of this client");
    expect(projection.skipped[0]?.reason).toContain("If invoice 128 is not entered yet, enter it first");
  });

  it("confirms when the text names the matched invoice itself, or no invoice", () => {
    for (const description of ["Arve nr 127", "Meening oktoober"]) {
      const projection = computeExactMatchProjection([payment(description)], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
      expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    }
  });
  it.each(["Arve nr 127, 26.10.2026", "Arve nr 127; 2026-10-26", "Arve nr 127, 240.00 EUR", "Arve nr 127, 240,00"])(
    "confirms when only payment detail follows the number: %s", description => {
      const projection = computeExactMatchProjection([payment(description)], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
      expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    });

  it("tells the owner what each number refers to and which invoices to choose from", () => {
    const projection = computeExactMatchProjection([payment("Arve nr 128")], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    const reason = projection.skipped[0]!.reason;
    expect(reason).toContain("the bank reference and amount point to purchase_invoice #127 (nr 127), 240.00");
    expect(reason).toContain("128 → purchase_invoice #128, open, 240.00 EUR");
    expect(reason).toContain("Ask which invoice this payment settles: purchase_invoice #127 (nr 127, bank reference and amount) or purchase_invoice #128 (nr 128, named in the text)");
  });

  it("shows a number that is no invoice as such, so a misread detail is easy to dismiss", () => {
    const projection = computeExactMatchProjection([payment("Arve nr 127, 2026-11")], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]!.reason).toContain("127 → purchase_invoice #127, open, 240.00 EUR; 2026-11 → no such invoice of this client");
  });

  it("proposes the split when no single invoice matches but the named invoices add up to the payment", () => {
    const small = { ...purchase(129, "129", "58707482"), gross_price: 100, base_gross_price: 100 } as PurchaseInvoice;
    const invoices = [purchases[0]!, small];
    const row = withSignedCamtMarker({ ...payment("Arve nr 127, 129"), amount: 340, base_amount: 340, ref_number: null }, "DBIT");
    const projection = computeExactMatchProjection([row], [], invoices, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: row.id, reason: expect.stringMatching(/^payment_text_names_other_invoice: no single invoice matches/) }]);
    expect(projection.skipped[0]!.reason).toContain(JSON.stringify([
      { related_table: "purchase_invoices", related_id: 127, amount: 240 },
      { related_table: "purchase_invoices", related_id: 129, amount: 100 },
    ]));
    // A cent off, a paid invoice, or another client's numbers: no proposal, the row stays unmatched as before.
    for (const [amount, list, clientsId] of [[340.01, invoices, 77], [340, [purchases[0]!, { ...small, payment_status: "PAID" }], 77], [340, invoices, 99]] as const) {
      const other = withSignedCamtMarker({ ...row, amount, base_amount: amount, clients_id: clientsId, bank_account_name: "Muu OÜ" }, "DBIT");
      expect(computeExactMatchProjection([other], [], [...list], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE).skipped).toEqual([]);
    }
  });

  it("confirms despite a voided invoice named in the text, and says so", () => {
    const voided = { ...purchase(126, "128", "00000000"), status: "VOID" } as PurchaseInvoice;
    const projection = computeExactMatchProjection(
      [payment("Arve nr 128")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [purchases[0]!, voided]);
    expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    expect(projection.paymentTextNotes).toEqual([{ transaction_id: 14379256,
      message: "The payment text names 128, which is voided; the payment is matched to purchase_invoice #127 (nr 127) by its bank reference and amount." }]);
  });

  it("still holds a voided number beside an unknown one, and a period-shaped number that is in the ledger", () => {
    const voided = { ...purchase(126, "128", "00000000"), status: "VOID" } as PurchaseInvoice;
    const held = computeExactMatchProjection(
      [payment("Arve nr 128, 999")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [purchases[0]!, voided]);
    expect(held.confirms).toEqual([]);
    expect(held.skipped[0]!.reason).toContain("128 → purchase_invoice #126, voided; 999 → no such invoice");
    const slash = [purchase(127, "2026/01", "58118229"), purchase(128, "2026/02", "58707481")];
    const both = computeExactMatchProjection([payment("Arve nr 2026/01, 2026/02")], [], slash, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(both.confirms).toEqual([]);
    expect(both.skipped[0]!.reason).toContain("2026/02 → purchase_invoice #128, open");
  });

  it("asks which invoice only for one named number, and names only what matched", () => {
    const several = computeExactMatchProjection([payment("Arve nr 128, 129")], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(several.skipped[0]!.reason).toContain("Ask how the payment is allocated");
    expect(several.skipped[0]!.reason).not.toContain("Ask which invoice");
    expect(several.skipped[0]!.reason).toContain("the bank reference and amount point to purchase_invoice #127 (nr 127)");
  });

  it("lets a voided long invoice number pass and proposes a split of long numbers", () => {
    const long = (id: number, number: string, ref: string, gross: number, extra: Partial<PurchaseInvoice> = {}) =>
      ({ ...purchase(id, number, ref), gross_price: gross, base_gross_price: gross, ...extra }) as PurchaseInvoice;
    const open1 = long(1, "INV-2026-01", "58118229", 240);
    const void2 = long(2, "INV-2026-02", "58707481", 240, { status: "VOID" });
    const voidedNamed = computeExactMatchProjection([payment("Arve nr INV-2026-02")], [], [open1], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [open1, void2]);
    expect(voidedNamed.confirms.map(confirm => confirm.invoiceId)).toEqual([1]);
    const a = long(3, "INV-2026-03", "11111116", 140);
    const b = long(4, "INV-2026-04", "22222222", 100);
    const row = withSignedCamtMarker({ ...payment("Arve nr INV-2026-03, INV-2026-04"), ref_number: null }, "DBIT");
    const split = computeExactMatchProjection([row], [], [a, b], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
    expect(split.confirms).toEqual([]);
    expect(split.skipped[0]!.reason).toMatch(/^payment_text_names_other_invoice: no single invoice matches/);
  });

  it("does not count a voided invoice toward a multi-invoice payment", () => {
    const voided = { ...purchase(126, "128", "00000000"), status: "VOID" } as PurchaseInvoice;
    const projection = computeExactMatchProjection(
      [payment("Arve nr 127, 128")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [purchases[0]!, voided]);
    expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    expect(projection.paymentTextNotes?.[0]?.message).toContain("128, which is voided");
  });

  it("ignores a voided or deleted invoice the text names under another number", () => {
    const dead = [
      { ...purchase(126, "128", "00000000"), status: "VOID" },
      { ...purchase(126, "128", "00000000"), is_deleted: true },
    ] as PurchaseInvoice[];
    for (const extra of dead) {
      const projection = computeExactMatchProjection(
        [payment("Arve nr 128")], [], [purchases[0]!], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [purchases[0]!, extra]);
      expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    }
  });

  it("confirms despite a voided invoice or a supplier repeat carrying the same number", () => {
    const voided = { ...purchase(126, "127", "00000000"), status: "VOID", payment_status: "NOT_PAID" } as PurchaseInvoice;
    const lastYear = { ...purchase(90, "127", "58118229"), payment_status: "PAID" } as PurchaseInvoice;
    for (const extra of [voided, lastYear]) {
      const projection = computeExactMatchProjection(
        [payment("Arve nr 127")], [], purchases, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE, [...purchases, extra]);
      expect(projection.confirms.map(confirm => confirm.invoiceId)).toEqual([127]);
    }
  });
});

// Astra r2 (M3): explicit salary evidence never settles an invoice automatically; an amount-only coincidence still does.
describe("computeExactMatchProjection: explicit salary evidence", () => {
  const purchase = (overrides: Partial<PurchaseInvoice> = {}): PurchaseInvoice => ({
    id: 501, number: "XYZ-9", clients_id: 8, gross_price: 300, base_gross_price: 300, bank_ref_number: "12345678901234567894",
    payment_status: "NOT_PAID", status: "CONFIRMED", client_name: "Mari Test", cl_currencies_id: "EUR", ...overrides,
  } as PurchaseInvoice);
  const salaryRow = (description: string) => tx({
    id: 5, type: "C", amount: 300, base_amount: 300, clients_id: 8, ref_number: "12345678901234567894", description,
  });

  it("skips the owner's salary answer before any invoice key is consumed, even at the reference score", () => {
    const projection = computeExactMatchProjection(
      [salaryRow("WISE:TRANSFER-123 [wise_reviewed] palk Mari Test [source_direction=OUT]")], [], [purchase()], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE,
    );
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([expect.objectContaining({ transaction_id: 5, reason: expect.stringMatching(/^salary_payment: /) })]);
    // Both documented routes are named (item 5): the linked payroll payment, and 1360 + "Märgi makstuks".
    expect(projection.skipped[0]!.reason).toContain("Väljamaksete arvestus");
    expect(projection.skipped[0]!.reason).toMatch(/confirmed to 1360 .*„Märgi makstuks”/);
    // At the lowest permitted threshold too.
    expect(computeExactMatchProjection([salaryRow("Palk märts [source_direction=OUT]")], [], [purchase()], 50).confirms).toEqual([]);
  });

  it("still confirms the same payment when nothing says it is salary", () => {
    const projection = computeExactMatchProjection(
      [salaryRow("WISE:TRANSFER-123 Mari Test [source_direction=OUT]")], [], [purchase()], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE,
    );
    expect(projection.confirms.map(confirm => [confirm.transactionId, confirm.invoiceId])).toEqual([[5, 501]]);
  });
});

// A credit note entered with CREDIT_INVOICE keeps a positive gross, so an incoming payment of the same amount and
// reference would post D1020/C1210 and mark it PAID. e-arveldaja's own credit notes read back as "CREDIT-INVOICE".
describe("a sale credit note is never settled automatically", () => {
  it.each([
    ["C", /money out.*1210, with the customer as its client/],
    ["D", /money in, so it is not a refund.*invoice the customer paid/],
  ])("advises a type %s row by its direction, never to confirm it against the credit note", (type, advice) => {
    const row = tx({ type, clients_id: INVOICE_CLIENT } as Partial<Transaction>);
    const { skipped } = computeExactMatchProjection([row], [sale({ sale_invoice_type: "CREDIT-INVOICE" } as Partial<SaleInvoice>)], NO_PURCHASES, THRESHOLD);
    expect(skipped[0]!.reason).toMatch(advice);
    expect(skipped[0]!.reason).not.toContain("against the credit note");
  });

  const plain = (overrides: Partial<Transaction> = {}) => tx({ clients_id: undefined, ...overrides } as Partial<Transaction>);
  const signed = (overrides: Partial<Transaction> = {}) => withSignedCamtMarker(plain(overrides), "CRDT");
  const usd = { cl_currencies_id: "USD", currency_rate: 1.1, gross_price: 1636.8, base_gross_price: 1488 } as Partial<SaleInvoice>;
  const rows: Array<[string, Transaction, Partial<SaleInvoice>, number]> = [
    ["reference, unsigned D", plain(), { client_name: undefined }, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE],
    ["reference, signed CRDT", signed(), { client_name: undefined }, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE],
    ["score, same client", tx({ clients_id: INVOICE_CLIENT }), {}, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE],
    ["score, same payer name", plain({ bank_account_name: "EIS" } as Partial<Transaction>), {}, THRESHOLD],
    ["payment text", tx({ clients_id: INVOICE_CLIENT, ref_number: undefined, description: "Arve nr 128" } as Partial<Transaction>),
      { number: "128", bank_ref_number: undefined }, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE],
    ["foreign invoice, same currency", tx({ clients_id: INVOICE_CLIENT, amount: 1636.8, cl_currencies_id: "USD", currency_rate: 1.1 } as Partial<Transaction>), usd, THRESHOLD],
  ];
  const creditNotes: Array<[string, Partial<SaleInvoice>]> = [
    ["CREDIT_INVOICE", { sale_invoice_type: "CREDIT_INVOICE" }],
    ["CREDIT-INVOICE", { sale_invoice_type: "CREDIT-INVOICE" }],
    ["credit_sale_invoices_id", { sale_invoice_type: "INVOICE", credit_sale_invoices_id: 400 }],
    ["credit_sale_invoices_id without a type", { credit_sale_invoices_id: 400 }],
  ];

  describe.each(rows)("%s", (_name, row, invoice, threshold) => {
    it.each(creditNotes)("holds %s with a readable reason", (_kind, credit) => {
      const projection = computeExactMatchProjection([row], [sale({ ...invoice, ...credit })], NO_PURCHASES, threshold);
      expect(projection.confirms).toEqual([]);
      expect(projection.thirdPartyPayerReviews).toEqual([]);
      expect(projection.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringMatching(/^sale_credit_note: sale_invoice #501 is a credit note/) }]);
    });

    it.each([["INVOICE"], [undefined], [null], [""]])("still confirms an ordinary invoice (type %s)", type => {
      const projection = computeExactMatchProjection([row],
        [sale({ ...invoice, sale_invoice_type: type, credit_sale_invoices_id: null } as Partial<SaleInvoice>)], NO_PURCHASES, threshold);
      expect(projection.confirms.map(c => c.invoiceId)).toEqual([501]);
    });
  });

  it("does not settle a credit note by the payment's reviewed foreign amount", () => {
    const wise = tx({ clients_id: INVOICE_CLIENT, amount: 1500, base_amount: 1500,
      description: "WISE:TRANSFER-1 [wise_reviewed] fx=USD:1636.80 EIS [source_direction=IN]" } as Partial<Transaction>);
    const projection = computeExactMatchProjection([wise], [sale({ ...usd, sale_invoice_type: "CREDIT_INVOICE" })],
      NO_PURCHASES, 50);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([{ transaction_id: 1210, reason: expect.stringMatching(/^sale_credit_note: sale_invoice #501/) }]);
  });

  it("does not pick the ordinary invoice when a credit note matches the payment equally", () => {
    const projection = computeExactMatchProjection([tx({ clients_id: INVOICE_CLIENT })],
      [sale(), sale({ id: 502, number: "KR-502", sale_invoice_type: "CREDIT_INVOICE" })], NO_PURCHASES, THRESHOLD);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped[0]!.reason).toMatch(/^ambiguous_invoice_candidates: /);
  });
});
