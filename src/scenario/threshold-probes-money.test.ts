import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import { wiseEcbDeps, wiseEcbFetch } from "../__fixtures__/wise-ecb.js";
import { BASE_LINES, buildCase } from "../__fixtures__/document-reading/invoice.js";
import type { PurchaseInvoice, Transaction } from "../types/api.js";

type InvoiceRateCheck = typeof import("../fx/invoice-rate-check.js");
type FxSettlement = typeof import("../banking/reconciliation/fx-settlement.js");
type AmountResolution = typeof import("../banking/reconciliation/amount-resolution.js");

// Astra EV3 (owner 2026-12-16): the money tolerances of the threshold inventory,
// registered in CONSTANT_BOUNDARIES and checked by assertConstantBoundary. Each
// probe runs the production function that makes the decision (the real module,
// or a copy with the registered site one unit wider or narrower); a pair of
// probes one input step apart straddles the value on every registered side.

const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);

// ------------------------------------------------------------ ECB invoice rate (0.5 %)
// A USD invoice at `rate` USD per EUR; the ECB fixture answers 1.25 for USD.
const ecbDecision = async (module: InvoiceRateCheck, rate: number) => {
  const check = await module.checkInvoiceEcbRate({ currency: "USD", currency_rate: rate, date: "2026-11-04", gross_price: 100, net_price: 100 }, wiseEcbDeps(wiseEcbFetch({ USD: "1.2500" })));
  return { status: check?.status ?? null };
};

// ------------------------------------------------------------ FX line (EUR 1.00 floor)
// 20 USD invoice booked at EUR 18.52 (3 % = EUR 0.56, so the EUR 1.00 floor is the limit), paid `amount` EUR.
const wiseRow = (amount: number): Transaction => ({
  id: 4001, status: "PROJECT", is_deleted: false, type: "C", amount, cl_currencies_id: "EUR", clients_id: 77, date: "2026-12-03", accounts_dimensions_id: 9,
  bank_account_name: "Acme Cloud LLC",
  description: "WISE:CARD_TRANSACTION-123456 [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]",
} as Transaction);
const usdInvoice = { id: 7001, number: "INV-7001", clients_id: 77, client_name: "Acme Cloud LLC", cl_currencies_id: "USD",
  gross_price: 20, currency_rate: 1.0799, base_gross_price: 18.52, payment_status: "", status: "CONFIRMED", create_date: "2026-12-01" } as unknown as PurchaseInvoice;
const fxDecision = (module: FxSettlement, amount: number) => ({ kind: module.planFxSettlement(wiseRow(amount), usdInvoice)?.kind ?? null });

// ------------------------------------------------------------ FX invoice age (62 days)
const PAYMENT = Date.parse("2026-12-03T00:00:00Z");
const daysBefore = (days: number) => new Date(PAYMENT - days * 86_400_000).toISOString().slice(0, 10);
const ageDecision = (module: FxSettlement, days: number) => ({ problem: module.fxInvoiceDateProblem(daysBefore(days), "2026-12-03") !== undefined });

// ------------------------------------------------------------ one-sided EUR conflict (one cent)
const oneSided = (overrides: Partial<Transaction>) => ({ id: 1, type: "D", status: "PROJECT", date: "2026-12-01", ...overrides } as Transaction);
const oneSidedDecision = (module: AmountResolution, tx: Transaction) => {
  const resolved = module.resolveOneSidedTransferAmount(tx);
  return { ok: resolved.ok, code: resolved.ok ? null : resolved.code };
};
const OK = { ok: true, code: null };
const CONFLICT = { ok: false, code: "one_sided_eur_amount_conflict" };

describe("EV3 money tolerances", () => {
  it("ecb_invoice_rate_match: a rate within 0.5 % of ECB 1.25 matches, a 0.0001 step past it deviates", async () => {
    const reach = await assertConstantBoundary("ecb_invoice_rate_match", edgeProbes<InvoiceRateCheck>("USD rate", [
      [1.2437, -1, "outside", { status: "deviates" }], [1.2438, -1, "inside", { status: "matches" }],
      [1.2562, 1, "inside", { status: "matches" }], [1.2563, 1, "outside", { status: "deviates" }],
    ], ecbDecision));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("fx_line_min_limit: a difference up to EUR 1.00 is an FX line, a cent more is held", async () => {
    const reach = await assertConstantBoundary("fx_line_min_limit", edgeProbes<FxSettlement>("paid EUR", [
      [17.51, -1, "outside", { kind: "hold" }], [17.52, -1, "inside", { kind: "line" }],
      [19.52, 1, "inside", { kind: "line" }], [19.53, 1, "outside", { kind: "hold" }],
    ], fxDecision));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("fx_invoice_max_days: an invoice 62 days before the payment fits, 63 days is a date problem", async () => {
    const reach = await assertConstantBoundary("fx_invoice_max_days", edgeProbes<FxSettlement>("invoice days before payment", [
      [62, 1, "inside", { problem: false }], [63, 1, "outside", { problem: true }],
    ], ageDecision));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("one_sided_eur_conflict: a EUR row and its base one cent apart agree, two cents apart conflict", async () => {
    // EUR row EUR 100.00 with base_amount `cents` away.
    const eur = (module: AmountResolution, cents: number) => oneSidedDecision(module, oneSided({ amount: 100, cl_currencies_id: "EUR", base_amount: (10000 + cents) / 100 }));
    const reach = await assertConstantBoundary("one_sided_eur_conflict", edgeProbes<AmountResolution>("EUR base offset cents", [
      [-2, -1, "outside", CONFLICT], [-1, -1, "inside", OK], [1, 1, "inside", OK], [2, 1, "outside", CONFLICT],
    ], eur));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
    // The foreign path: USD 125.00 at 1.25 = EUR 100.00 against a base `cents` away.
    const usd = (module: AmountResolution, cents: number) => oneSidedDecision(module, oneSided({ amount: 125, cl_currencies_id: "USD", currency_rate: 1.25, base_amount: (10000 + cents) / 100 }));
    const foreign = await assertConstantBoundary("one_sided_eur_conflict", edgeProbes<AmountResolution>("USD base offset cents", [
      [-2, -1, "outside", CONFLICT], [-1, -1, "inside", OK], [1, 1, "inside", OK], [2, 1, "outside", CONFLICT],
    ], usd));
    expect(pairs(foreign)).toEqual(["negative single", "positive single"]);
  });
});

type LightyearFx = typeof import("../lightyear/fx.js");
type ConversionReservations = typeof import("../lightyear/conversion-reservations.js");
type TradeExtraction = typeof import("../lightyear/trade-extraction.js");

// A Lightyear statement row (scenario/constant-boundary-probes.test.ts shape).
const statementRow = (row_index: number, field: string[]) => ({
  row_index, date: field[0]!, reference: field[1]!, ticker: field[2]!, isin: field[3]!, type: field[4]! as "Buy",
  quantity: Number(field[5] || 0), ccy: field[6]!, price_per_share: Number(field[7] || 0), gross_amount: Number(field[8] || 0),
  fx_rate: Number(field[9] || 0), fee: Number(field[10] || 0), net_amount: Number(field[11] || 0), tax_amount: Number(field[12] || 0),
});

describe("EV3 Lightyear cent and rate bounds", () => {
  it("lightyear_legacy_cent_match: a rate fits EUR 80.00 at 0.8 × USD 100 within a cent, two cents off it is contradictory", async () => {
    const decision = (module: LightyearFx, cents: number) => ({ ok: module.resolveFxPair((8000 + cents) / 100, 100, [0.8]).ok });
    const reach = await assertConstantBoundary("lightyear_legacy_cent_match", edgeProbes<LightyearFx>("EUR net offset cents", [
      [-2, -1, "outside", { ok: false }], [-1, -1, "inside", { ok: true }], [1, 1, "inside", { ok: true }], [2, 1, "outside", { ok: false }],
    ], decision));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("lightyear_legacy_reservation_prefilter: a USD 100.00 buy on a raw (not strict) statement date reserves a conversion a cent off, not two cents off", async () => {
    // 31/02/2026 is no strict day, so the strict (exact) pass skips the trade and the legacy pass decides.
    const decision = (module: ConversionReservations, cents: number) => ({ reserved: [...module.collectTradeReservedConversionRefs([
      statementRow(0, ["31/02/2026", "CN-LEGACY", "", "", "Conversion", "", "USD", "", ((10000 + cents) / 100).toFixed(2), "", "0", ((10000 + cents) / 100).toFixed(2), ""]),
      statementRow(1, ["31/02/2026", "OR-LEGACY", "AMD", "US0079031078", "Buy", "1", "USD", "100", "-100.00", "", "0", "-100.00", ""]),
    ])] });
    const reach = await assertConstantBoundary("lightyear_legacy_reservation_prefilter", edgeProbes<ConversionReservations>("conversion offset cents", [
      [-2, -1, "outside", { reserved: [] }], [-1, -1, "inside", { reserved: ["CN-LEGACY"] }], [1, 1, "inside", { reserved: ["CN-LEGACY"] }], [2, 1, "outside", { reserved: [] }],
    ], decision));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("lightyear_min_fx_rate_pair / _fee: a rate of 0.0001 is used, 0.000099 is invalid", async () => {
    const pair = await assertConstantBoundary("lightyear_min_fx_rate_pair", edgeProbes<LightyearFx>("rate", [
      [0.000099, 1, "outside", { reason: "invalid_rate" }], [0.0001, 1, "inside", { reason: null }],
    ], (module, rate) => {
      const resolved = module.resolveFxPair(Math.round(1_000_000 * rate * 100) / 100, 1_000_000, [rate]);
      return { reason: resolved.ok ? null : resolved.reason.code };
    }));
    expect(pairs(pair)).toEqual(["positive single"]);
    const fee = await assertConstantBoundary("lightyear_min_fx_rate_fee", edgeProbes<TradeExtraction>("rate", [
      [0.000099, 1, "outside", { fee_eur: null }], [0.0001, 1, "inside", { fee_eur: 0 }],
    ], (module, rate) => ({ fee_eur: module.tradeFeeInEur({ ccy: "USD", fee_eur: 1, fx_rate: rate, fx_orientation: "eur_per_foreign" }) })));
    expect(pairs(fee)).toEqual(["positive single"]);
  });
});

type LimitedVat = typeof import("../limited-vat.js");
type SaleInvoices = typeof import("../tools/crud/sale-invoices.js");
type ReadingCheck = typeof import("../document-reading-check.js");

describe("EV3 VAT and reading EUR 0.005 tolerances", () => {
  const CENTS: ReadonlyArray<readonly [number, -1 | 1, "inside" | "outside", unknown]> = [
    [-1, -1, "outside", { charged: true }], [0, -1, "inside", { charged: false }], [0, 1, "inside", { charged: false }], [1, 1, "outside", { charged: true }],
  ];
  // A foreign supplier's EUR 100.00 invoice with one row; `edit` moves one figure `cents` away from no VAT.
  const charged = (edit: (cents: number) => Partial<PurchaseInvoice> & { item_vat?: number }) => (module: LimitedVat, cents: number) => {
    const { item_vat, ...fields } = edit(cents);
    return { charged: module.supplierChargedVat({ id: 1, net_price: 100, gross_price: 100, vat_price: 0,
      items: [{ total_net_price: 100, vat_amount: item_vat ?? 0 }], ...fields } as unknown as PurchaseInvoice) };
  };
  it("limited_vat_charged_*: VAT of EUR 0.00 is not charged, EUR ±0.01 is (total, gross − net, row)", async () => {
    const total = await assertConstantBoundary("limited_vat_charged_vat_total", edgeProbes<LimitedVat>("VAT total cents", CENTS, charged(cents => ({ vat_price: cents / 100 }))));
    const grossNet = await assertConstantBoundary("limited_vat_charged_gross_net", edgeProbes<LimitedVat>("gross − net cents", CENTS, charged(cents => ({ gross_price: (10000 + cents) / 100 }))));
    const item = await assertConstantBoundary("limited_vat_charged_item_vat", edgeProbes<LimitedVat>("row VAT cents", CENTS, charged(cents => ({ item_vat: cents / 100 }))));
    for (const reach of [total, grossNet, item]) expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  // A sale invoice read back with `cents` of VAT, for a regular VAT payer (the EMTA lookup is faked as full) or a company without a VAT number.
  const apiOf = (vat_number: string | null) => ({ readonly: { getVatInfo: async () => ({ vat_number }) } }) as unknown as Parameters<SaleInvoices["saleInvoiceVatCheck"]>[0];
  const findings = async (module: SaleInvoices, readback: Record<string, unknown>, requested?: Array<Record<string, unknown>>) =>
    ({ findings: (await module.saleInvoiceVatCheck(apiOf(requested ? "EE100000007" : null), { invoice: { id: 9, cl_currencies_id: "EUR", ...readback } as never }, requested)).vat_check.findings });
  const FLAGGED = (finding: string): ReadonlyArray<readonly [number, -1 | 1, "inside" | "outside", unknown]> =>
    [[0, 1, "inside", { findings: [] }], [1, 1, "outside", { findings: [finding] }]];
  it("sale_invoice_*: VAT of EUR 0.00 passes, EUR 0.01 is flagged (line, total, non-VAT payer)", async () => {
    const line = await assertConstantBoundary("sale_invoice_line_vat_replaced", edgeProbes<SaleInvoices>("line VAT cents", FLAGGED("vat_replaced"),
      (module, cents) => findings(module, { net_price: 100, gross_price: 100, items: [{ vat_rate: 0, vat_amount: cents / 100 }] }, [{ vat_rate: 0 }])));
    const total = await assertConstantBoundary("sale_invoice_total_vat_replaced", edgeProbes<SaleInvoices>("invoice VAT cents", FLAGGED("vat_replaced"),
      (module, cents) => findings(module, { net_price: 100, gross_price: (10000 + cents) / 100, items: [{ vat_rate: 0, vat_amount: 0 }] }, [{ vat_rate: 0 }])));
    const status = await assertConstantBoundary("sale_invoice_vat_on_non_vat_payer", edgeProbes<SaleInvoices>("invoice VAT cents", FLAGGED("vat_on_non_vat_payer"),
      (module, cents) => findings(module, { net_price: 100, gross_price: (10000 + cents) / 100, items: [] }, undefined)));
    for (const reach of [line, total, status]) expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("reading_money_near: an answered gross within EUR 0.005 of the document's 124,00 is accepted, a cent off is held", async () => {
    const verdict = (module: ReadingCheck, cents: number) => {
      const { packet, reading, proof, ctx } = buildCase({ values: { gross: (12400 + cents) / 100 } });
      return { holds: module.checkReading(packet, reading, proof, ctx).holds.map(hold => hold.code) };
    };
    // A cent off, the quote does not carry the value, the read trio is not the document's, and below it 124,00 is an omitted larger value.
    const off = ["value_not_complete_token", "competing_consistent_total", "trio_not_read"];
    const reach = await assertConstantBoundary("reading_money_near", edgeProbes<ReadingCheck>("answered gross cents", [
      [-1, -1, "outside", { holds: [off[0], "competitor_omitted", ...off.slice(1)] }], [0, -1, "inside", { holds: [] }], [0, 1, "inside", { holds: [] }], [1, 1, "outside", { holds: off }],
    ], verdict));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("reading_a1_larger_value: another 124,00 on the document is no competitor, 124,01 must be cited", async () => {
    const omitted = (module: ReadingCheck, cents: number) => {
      const { packet, reading, proof, ctx } = buildCase({ lines: [...BASE_LINES, `Ettemaks ${((12400 + cents) / 100).toFixed(2).replace(".", ",")}`] });
      return { competitor_omitted: module.checkReading(packet, reading, proof, ctx).holds.some(hold => hold.code === "competitor_omitted") };
    };
    const reach = await assertConstantBoundary("reading_a1_larger_value", edgeProbes<ReadingCheck>("other value cents", [
      [0, 1, "inside", { competitor_omitted: false }], [1, 1, "outside", { competitor_omitted: true }],
    ], omitted));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});
