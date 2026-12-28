import { describe, expect, it } from "vitest";
import {
  buildLimitedVatPostings,
  classifySupplier,
  computeLimitedVatMonth, storedSupplierClassifications,
  fxKeysFor,
  isMonthCandidate,
  kmdFigures,
  limitedVatPointOfUseNote,
  paymentDeadline,
  postingSignature,
  resolveLimitedVatMonthState,
  linkedPaymentAmount,
  serviceReceivedDate,
  type LimitedVatInvoiceInput,
  type LimitedVatPayment,
} from "./limited-vat.js";
import type { FrozenFxOutcomes } from "./fx/ecb-rates.js";
import type { LimitedVatStoreRecord } from "./company-vat-status.js";
import type { Client, Journal, PurchaseInvoice, PurchaseInvoiceItem, Transaction } from "./types/api.js";

const LIABILITY = 2410;

function client(id: number, name: string, country: string, vatNo: string | null = null): Client {
  return { id, name, cl_code_country: country, invoice_vat_no: vatNo, is_client: false, is_supplier: true, is_member: false, send_invoice_to_email: false, send_invoice_to_accounting_email: false };
}

function item(net: number, account = 5000, dimension: number | null = null, extra: Partial<PurchaseInvoiceItem> = {}): PurchaseInvoiceItem {
  return { custom_title: "Service", total_net_price: net, purchase_accounts_id: account, purchase_accounts_dimensions_id: dimension, ...extra };
}

function invoice(id: number, clientsId: number, date: string, items: PurchaseInvoiceItem[], extra: Partial<PurchaseInvoice> = {}): PurchaseInvoice {
  const net = items.reduce((sum, row) => sum + (row.total_net_price ?? 0), 0);
  return {
    id, clients_id: clientsId, client_name: `Supplier ${clientsId}`, number: `INV-${id}`, create_date: date, journal_date: date,
    term_days: 0, cl_currencies_id: "EUR", status: "CONFIRMED", net_price: net, vat_price: 0, gross_price: net, items, ...extra,
  };
}

const usdRate = (date: string, rate: string, rateDate = date): FrozenFxOutcomes => ({
  [`USD:${date}`]: {
    ok: true,
    rate: { source: "ecb", series: "EXR.D.USD.EUR.SP00.A", currency: "USD", rate, orientation: "foreign_per_eur", rate_date: rateDate, requested_date: date, fetched_at: "2026-04-01T00:00:00.000Z", url: "https://data-api.ecb.europa.eu/x" },
  },
});

const aws = client(10, "Amazon Web Services EMEA SARL", "LUX");
const openai = client(11, "OpenAI, LLC", "USA");
const telia = client(12, "Telia Eesti AS", "EST");

function input(inv: PurchaseInvoice, c: Client, payments: LimitedVatPayment[] = []): LimitedVatInvoiceInput {
  return { invoice: inv, client: c, payments };
}

const counts = (...ids: number[]) => new Map(ids.map(id => [id, "counts" as const]));

describe("limited VAT month computation", () => {
  it.each([null, "false"])("holds a malformed deletion flag %s for review", flag => {
    const row = invoice(2, aws.id!, "2026-03-05", [item(50)]);
    Object.assign(row, { is_deleted: flag });
    expect(computeLimitedVatMonth("2026-03", [input(row, aws)], counts(aws.id!), {}))
      .toMatchObject({ included: [], reviews: [{ code: "limited_vat_coverage_incomplete", invoice_id: 2 }] });
  });

  it("does not fetch FX or calculate VAT for a deleted invoice", () => {
    const deleted = invoice(2, aws.id!, "2026-03-05", [item(50)], { is_deleted: true, cl_currencies_id: "USD" });
    const rows = [input(deleted, aws)];
    expect(fxKeysFor(rows, "2026-03")).toEqual([]);
    expect(computeLimitedVatMonth("2026-03", rows, counts(aws.id!), usdRate("2026-03-05", "1.1")))
      .toMatchObject({ included: [], excluded: [], reviews: [] });
  });

  it.each(["vat_price", "gross_price", "net_price", "vat_amount", "project_no_vat_gross_price"] as const)(
    "holds an unreadable %s rather than treating it as zero", field => {
      const row = item(0, 5000, null, { total_net_price: undefined, amount: 2, unit_net_price: 50 });
      const inv = invoice(2, aws.id!, "2026-03-05", [row], { net_price: 100, gross_price: 100 });
      Object.assign(field === "vat_amount" || field === "project_no_vat_gross_price" ? row : inv, { [field]: "24,00" });
      const result = computeLimitedVatMonth("2026-03", [input(inv, aws)], counts(aws.id!), {});
      expect(result.included).toEqual([]);
      expect(result.reviews).toMatchObject([{ code: "limited_vat_amount_unreadable" }]);
    },
  );
  it("accepts well-formed decimal strings from the API", () => {
    const inv = invoice(2, aws.id!, "2026-03-05", [item(100, 5000)]);
    Object.assign(inv, { net_price: "100.00", gross_price: "100.00", vat_price: "0.00" });
    expect(computeLimitedVatMonth("2026-03", [input(inv, aws)], counts(aws.id!), {}).included[0]?.vat).toBe(24);
  });
  it("holds contradictory unit and line prices even when the header matches the line total", () => {
    const inv = invoice(2, aws.id!, "2026-03-05", [item(201, 5000, null, { amount: 200, unit_net_price: 1 })]);
    const result = computeLimitedVatMonth("2026-03", [input(inv, aws)], counts(aws.id!), {});
    expect(result.included).toEqual([]);
    expect(result.reviews).toMatchObject([{ code: "limited_vat_item_net_unproven" }]);
  });
  it.each([undefined, 100])("derives the taxable net from the unit price when the gross override is %s", gross => {
    const row = item(0, 5000, null, { total_net_price: undefined, amount: 2, unit_net_price: 50, project_no_vat_gross_price: gross });
    const inv = invoice(2, aws.id!, "2026-03-05", [row], { net_price: 100, gross_price: 100 });
    const result = computeLimitedVatMonth("2026-03", [input(inv, aws)], counts(aws.id!), {});
    expect(result.reviews).toEqual([]);
    expect(result.included[0]).toMatchObject({ base_eur: 100, vat: 24 });
  });

  it.each([undefined, 50])("holds a missing or inconsistent row net (%s) instead of undercounting VAT", net => {
    const inv = invoice(2, aws.id!, "2026-03-05", [item(0, 5000, null, { total_net_price: net })], { net_price: 100, gross_price: 100 });
    const result = computeLimitedVatMonth("2026-03", [input(inv, aws)], counts(aws.id!), {});
    expect(result.included).toEqual([]);
    expect(result.reviews).toMatchObject([{ code: "limited_vat_item_net_unproven" }]);
  });

  it("converts a USD invoice at the ECB rate and computes VAT per line (100.00 USD @ 1.0800 → 92.59, VAT 22.22)", () => {
    const usd = invoice(1, openai.id!, "2026-03-10", [item(100)], { cl_currencies_id: "USD" });
    const result = computeLimitedVatMonth("2026-03", [input(usd, openai)], counts(openai.id!), usdRate("2026-03-10", "1.0800"));
    expect(result.reviews).toEqual([]);
    expect(result.included).toHaveLength(1);
    expect(result.included[0]).toMatchObject({ base_eur: 92.59, vat: 22.22, vat_rate: 24, supplier_area: "non_eu", ecb: { rate: "1.0800" } });
  });

  it("computes base and VAT from the decimal operands (4.77 USD @ 1.2000 → 3.98, VAT 0.96; floats gave 3.97 / 0.95)", () => {
    const usd = invoice(1, openai.id!, "2026-03-10", [item(4.77)], { cl_currencies_id: "USD" });
    const result = computeLimitedVatMonth("2026-03", [input(usd, openai)], counts(openai.id!), usdRate("2026-03-10", "1.2000"));
    expect(result.included[0]).toMatchObject({ base_eur: 3.98, vat: 0.96 });
    expect(buildLimitedVatPostings(result.included, LIABILITY)).toEqual([
      { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 0.96 },
      { accounts_id: LIABILITY, accounts_dimensions_id: null, type: "C", amount: 0.96 },
    ]);
  });

  it("holds an invoice row on an equity account for review (A8): no 240.00 VAT", () => {
    const equity = new Set([2960]);
    const onEquity = invoice(30, aws.id!, "2026-03-05", [item(1000, 2960)]);
    const held = computeLimitedVatMonth("2026-03", [input(onEquity, aws)], counts(aws.id!), {}, equity);
    expect(held.included).toEqual([]);
    expect(held.reviews.map(review => review.code)).toEqual(["limited_vat_item_account_is_equity"]);
    const onCost = invoice(31, aws.id!, "2026-03-05", [item(1000, 5000)]);
    expect(computeLimitedVatMonth("2026-03", [input(onCost, aws)], counts(aws.id!), {}, equity).included[0]).toMatchObject({ base_eur: 1000, vat: 240 });
  });

  it("takes a EUR invoice at its net (50.00 → 12.00)", () => {
    const eur = invoice(2, aws.id!, "2026-03-05", [item(50)]);
    const result = computeLimitedVatMonth("2026-03", [input(eur, aws)], counts(aws.id!), {});
    expect(result.included[0]).toMatchObject({ base_eur: 50, vat: 12, supplier_area: "eu" });
  });

  it("books two cost accounts/dimensions as two debit lines against one VAT liability credit", () => {
    const eur = invoice(2, aws.id!, "2026-03-05", [item(50, 5000)]);
    const usd = invoice(1, openai.id!, "2026-03-10", [item(100, 5100, 7)], { cl_currencies_id: "USD" });
    const result = computeLimitedVatMonth("2026-03", [input(eur, aws), input(usd, openai)], counts(aws.id!, openai.id!), usdRate("2026-03-10", "1.0800"));
    expect(buildLimitedVatPostings(result.included, LIABILITY)).toEqual([
      { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 12 },
      { accounts_id: 5100, accounts_dimensions_id: 7, type: "D", amount: 22.22 },
      { accounts_id: LIABILITY, accounts_dimensions_id: null, type: "C", amount: 34.22 },
    ]);
  });

  it("asks about an EX supplier, because its exemption may not apply in Estonia, and follows the owner", () => {
    const ex = client(20, "Small Studio", "DEU", "DE123456789EX");
    const run = (classification?: "counts" | "excluded") => computeLimitedVatMonth("2026-03",
      [input(invoice(3, 20, "2026-03-02", [item(40)]), ex)], new Map(classification ? [[20, classification]] : []), {});
    expect(run()).toMatchObject({ included: [], excluded: [], reviews: [{ code: "limited_vat_supplier_ex_number" }] });
    expect(JSON.stringify(run().reviews)).toContain("https://ec.europa.eu/taxation_customs/sme-verification");
    // "excluded" drops every invoice of the month, so a mid-month start must not be answered with it.
    expect(JSON.stringify(run().reviews)).toMatch(/every invoice of this supplier in the month.*give no classification/);
    expect(run("counts").included).toEqual([expect.objectContaining({ base_eur: 40, vat: 9.6 })]);
    expect(run("excluded").excluded).toEqual([expect.objectContaining({ invoice_id: 3, reason: "owner" })]);
  });

  it("asks about an EX number even when the supplier's name looks like a bank", () => {
    const ex = client(20, "Data Bank Oy", "FIN", "FI123EX");
    expect(computeLimitedVatMonth("2026-03", [input(invoice(3, 20, "2026-03-02", [item(40)]), ex)], new Map(), {}))
      .toMatchObject({ excluded: [], reviews: [{ code: "limited_vat_supplier_ex_number" }] });
  });

  it("uses a saved decision on an EX supplier only for the same number and month", () => {
    const record = (ex?: { ex_number: string; month: string }) => ({ kind: "supplier" as const, key: "supplier:20", clients_id: 20, classification: "counts" as const, set_at: "2026-01-01", ...ex });
    const applies = (saved: { ex_number: string; month: string } | undefined, now: string, month?: string) =>
      storedSupplierClassifications([record(saved)], [client(20, "Small Studio", "DEU", now)], month).size === 1;
    const march = { ex_number: "DE123456789EX", month: "2026-03" };
    expect(applies(undefined, "DE123456789", "2026-03")).toBe(true);
    expect(applies(undefined, "DE123456789EX", "2026-03")).toBe(false);
    expect(applies(march, "de 123456789 ex", "2026-03")).toBe(true);
    // The supplier may have extended the exemption to Estonia since.
    expect(applies(march, "DE123456789EX", "2026-04")).toBe(false);
    expect(applies(march, "DE123456789EX")).toBe(false);
    expect(applies(march, "DE999EX", "2026-03")).toBe(false);
    expect(applies(march, "DE123456789", "2026-03")).toBe(false);
  });

  it("excludes financial-service suppliers by default; the owner can override", () => {
    const wise = client(21, "Wise Europe SA", "BEL");
    const row = input(invoice(4, 21, "2026-03-02", [item(3)]), wise);
    expect(computeLimitedVatMonth("2026-03", [row], new Map(), {}).excluded).toEqual([expect.objectContaining({ reason: "financial_service" })]);
    expect(computeLimitedVatMonth("2026-03", [row], counts(21), {}).included).toHaveLength(1);
  });

  it("makes an unclassified foreign supplier a review item, never part of the journal", () => {
    const result = computeLimitedVatMonth("2026-03", [input(invoice(5, aws.id!, "2026-03-02", [item(10)]), aws)], new Map(), {});
    expect(result.included).toEqual([]);
    expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_supplier_unclassified", invoice_id: 5 })]);
  });

  it("makes an invoice where the supplier charged VAT a review item (OSS caveat)", () => {
    const charged = invoice(6, aws.id!, "2026-03-02", [item(10, 5000, null, { project_no_vat_gross_price: 12.4 })], { gross_price: 12.4 });
    const result = computeLimitedVatMonth("2026-03", [input(charged, aws)], counts(aws.id!), {});
    expect(result.included).toEqual([]);
    expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_supplier_charged_vat" })]);
  });

  it("makes an invoice that already carries e-arveldaja's reverse charge a review item, never part of the PKM journal", () => {
    const reversed = invoice(16, aws.id!, "2026-03-02", [item(10, 5000, null, { reversed_vat_id: 1, vat_amount: 2.4 })]);
    const result = computeLimitedVatMonth("2026-03", [input(reversed, aws)], counts(aws.id!), {});
    expect(result.included).toEqual([]);
    expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_native_reverse_charge", invoice_id: 16 })]);
  });

  it("uses the 22 % rate for a 2025-06 service (50.00 → 11.00)", () => {
    const result = computeLimitedVatMonth("2025-06", [input(invoice(7, aws.id!, "2025-06-15", [item(50)]), aws)], counts(aws.id!), {});
    expect(result.included[0]).toMatchObject({ vat_rate: 22, vat: 11 });
  });

  it("dates the service by the earliest of invoice and payment date (§ 11 lg 1)", () => {
    expect(serviceReceivedDate("2026-04-03", ["2026-03-28"])).toBe("2026-03-28");
    const prepaid = input(invoice(8, aws.id!, "2026-04-03", [item(20)]), aws, [{ date: "2026-03-28", amount: 20 }]);
    expect(computeLimitedVatMonth("2026-03", [prepaid], counts(aws.id!), {}).included).toHaveLength(1);
    expect(computeLimitedVatMonth("2026-04", [prepaid], counts(aws.id!), {}).included).toHaveLength(0);
  });

  describe("partial prepayment (KMS § 11: only the prepaid part arises on the payment day)", () => {
    const run = (month: string, row: LimitedVatInvoiceInput) => computeLimitedVatMonth(month, [row], counts(aws.id!), {});
    const prepaidWith = (payments: LimitedVatPayment[]) => input(invoice(30, aws.id!, "2026-04-03", [item(100)]), aws, payments);

    it("books a full prepayment before the invoice date in the prepayment month (unchanged)", () => {
      const row = prepaidWith([{ date: "2026-03-28", amount: 100 }]);
      const march = run("2026-03", row);
      expect(march.included).toEqual([expect.objectContaining({ invoice_id: 30, service_date: "2026-03-28", vat: 24 })]);
      expect(march.reviews).toEqual([]);
      expect(run("2026-04", row).included).toEqual([]);
      expect(run("2026-04", row).reviews).toEqual([]);
    });

    it("makes a partial prepayment a review in both the prepayment and the invoice month, never booked or in the KMD", () => {
      const row = prepaidWith([{ date: "2026-03-28", amount: 40 }]);
      for (const month of ["2026-03", "2026-04"]) {
        const result = run(month, row);
        expect(result.included).toEqual([]);
        expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_partial_prepayment", invoice_id: 30, service_date: "2026-03-28" })]);
        expect(result.reviews[0]!.message).toContain("raamatupidajalt");
        expect(buildLimitedVatPostings(result.included, LIABILITY)).toEqual([]);
        expect(kmdFigures(month, result.included)).toMatchObject({ row_1_taxable_value: 0, row_4_vat: 0 });
      }
    });

    it("is a review when the early payments fall one cent short (tolerance 0)", () => {
      expect(run("2026-03", prepaidWith([{ date: "2026-03-28", amount: 99.99 }])).reviews.map(review => review.code)).toEqual(["limited_vat_partial_prepayment"]);
    });

    it("books two payments on the earliest date that together cover the gross", () => {
      const row = prepaidWith([{ date: "2026-03-20", amount: 60 }, { date: "2026-03-20", amount: 40 }]);
      expect(run("2026-03", row).included).toEqual([expect.objectContaining({ invoice_id: 30, service_date: "2026-03-20" })]);
      expect(run("2026-04", row).reviews).toEqual([]);
    });

    it("T1: holds instalments on different dates even within one month", () => {
      const row = prepaidWith([{ date: "2026-03-28", amount: 40 }, { date: "2026-03-20", amount: 60 }]);
      for (const month of ["2026-03", "2026-04"]) {
        expect(run(month, row).included).toEqual([]);
        expect(run(month, row).reviews.map(review => review.code)).toEqual(["limited_vat_partial_prepayment"]);
      }
    });

    it("keeps a payment on or after the invoice date unchanged (invoice month, no review)", () => {
      for (const date of ["2026-04-03", "2026-04-20"]) {
        const row = prepaidWith([{ date, amount: 40 }]);
        expect(run("2026-04", row).included).toEqual([expect.objectContaining({ invoice_id: 30, service_date: "2026-04-03" })]);
        expect(run("2026-04", row).reviews).toEqual([]);
        expect(run("2026-03", row).reviews).toEqual([]);
      }
    });

    it("makes an early payment of unknown amount a review in both months (fail closed)", () => {
      const row = prepaidWith([{ date: "2026-03-28", amount: null }]);
      for (const month of ["2026-03", "2026-04"]) {
        const result = run(month, row);
        expect(result.included).toEqual([]);
        expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_partial_prepayment", invoice_id: 30 })]);
      }
    });

    it("reviews every month holding an early payment plus the invoice month; a month between without payment gets nothing", () => {
      const row = input(invoice(31, aws.id!, "2026-05-03", [item(100)]), aws, [{ date: "2026-02-10", amount: 20 }, { date: "2026-04-10", amount: 20 }]);
      for (const month of ["2026-02", "2026-04", "2026-05"]) {
        const result = run(month, row);
        expect(result.included).toEqual([]);
        expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_partial_prepayment", invoice_id: 31, service_date: "2026-02-10" })]);
      }
      for (const month of ["2026-01", "2026-03", "2026-06"]) expect(run(month, row)).toMatchObject({ included: [], reviews: [], excluded: [] });
    });

    it("reviews both payment months of the reported case (100.00 invoice 04-03, 20.00 on 02-10 and 03-10)", () => {
      const row = input(invoice(32, aws.id!, "2026-04-03", [item(100)]), aws, [{ date: "2026-02-10", amount: 20 }, { date: "2026-03-10", amount: 20 }]);
      for (const month of ["2026-02", "2026-03", "2026-04"]) {
        expect(run(month, row).reviews.map(review => review.code)).toEqual(["limited_vat_partial_prepayment"]);
        expect(run(month, row).included).toEqual([]);
      }
    });

    it("never nets signs: an early reversal on an invoice, or mixed signs on a credit note, is a review", () => {
      const credit = (payments: LimitedVatPayment[]) => input(invoice(33, aws.id!, "2026-04-03", [item(-100)]), aws, payments);
      const codes = (row: LimitedVatInvoiceInput) => run("2026-03", row).reviews.map(review => review.code);
      expect(codes(prepaidWith([{ date: "2026-03-28", amount: -100 }]))).toEqual(["limited_vat_partial_prepayment"]);
      expect(codes(prepaidWith([{ date: "2026-03-20", amount: 160 }, { date: "2026-03-28", amount: -60 }]))).toEqual(["limited_vat_partial_prepayment"]);
      expect(codes(credit([{ date: "2026-03-20", amount: -60 }, { date: "2026-03-28", amount: 40 }]))).toEqual(["limited_vat_partial_prepayment"]);
      for (const signed of [[-60, -40], [60, 40]]) {
        const row = credit(signed.map(amount => ({ date: "2026-03-20", amount })));
        expect(run("2026-03", row).reviews).toEqual([]);
        expect(run("2026-03", row).included).toEqual([expect.objectContaining({ invoice_id: 33, vat: -24 })]);
      }
    });

    it("reads a linked payment's amount in the invoice currency only from its distribution to this invoice", () => {
      const inv = invoice(30, aws.id!, "2026-04-03", [item(100)]);
      const tx = (extra: Partial<Transaction>): Transaction => ({ id: 70, accounts_dimensions_id: 1, type: "C", amount: 100, cl_currencies_id: "EUR", date: "2026-03-28", ...extra });
      expect(linkedPaymentAmount(tx({ items: [{ accounts_id: 2310, relation_table: "purchase_invoices", relation_id: 30, amount: 40 }, { accounts_id: 2310, relation_table: "purchase_invoices", relation_id: 31, amount: 60 }] }), inv)).toBe(40);
      expect(linkedPaymentAmount(tx({ items: [] }), inv)).toBeNull();
      expect(linkedPaymentAmount(tx({ cl_currencies_id: "USD", items: [{ accounts_id: 2310, relation_table: "purchase_invoices", relation_id: 30, amount: 40 }] }), inv)).toBeNull();
    });
  });

  it.each(["2026-03-13", "2026-03-15"])("waits for Friday's missing rate for a full prepayment on %s", date => {
    const prepaid = input(invoice(9, openai.id!, "2026-03-18", [item(110)], { cl_currencies_id: "USD" }), openai, [{ date, amount: 110 }]);
    const other = input(invoice(10, aws.id!, date, [item(50)]), aws);
    const run = (fx: FrozenFxOutcomes) => computeLimitedVatMonth("2026-03", [prepaid, other], counts(openai.id!, aws.id!), fx);
    const missing = run(usdRate(date, "1.10", "2026-03-12"));
    expect(missing.included.map(row => row.invoice_id)).toEqual([10]);
    expect(missing.reviews).toMatchObject([{ invoice_id: 9, service_date: date, code: "limited_vat_fx_unavailable", message: expect.stringContaining("ecb_rate_day_missing") }]);
    const retry = run(usdRate(date, "1.25", "2026-03-13"));
    expect(retry.reviews).toEqual([]);
    expect(retry.included).toMatchObject([
      { invoice_id: 9, service_date: date, ecb: { rate_date: "2026-03-13" }, base_eur: 88, vat: 21.12 },
      { invoice_id: 10, vat: 12 },
    ]);
  });

  it("makes an ECB failure a review item, never a guessed rate", () => {
    const usd = input(invoice(9, openai.id!, "2026-03-10", [item(100)], { cl_currencies_id: "USD" }), openai);
    expect(fxKeysFor([usd], "2026-03")).toEqual(["USD:2026-03-10"]);
    const result = computeLimitedVatMonth("2026-03", [usd], counts(openai.id!), { "USD:2026-03-10": { ok: false, code: "ecb_rate_unavailable" } });
    expect(result.included).toEqual([]);
    expect(result.reviews).toEqual([expect.objectContaining({ code: "limited_vat_fx_unavailable" })]);
    expect(computeLimitedVatMonth("2026-03", [usd], counts(openai.id!), {}).reviews[0]!.code).toBe("limited_vat_fx_unavailable");
  });

  it("ignores Estonian suppliers", () => {
    expect(classifySupplier(telia, "counts")).toEqual({ decision: "not_foreign" });
  });

  it("gives KMD figures split by EU / non-EU supplier and the 20th-of-next-month deadline", () => {
    const eur = invoice(2, aws.id!, "2026-03-05", [item(50)]);
    const usd = invoice(1, openai.id!, "2026-03-10", [item(100)], { cl_currencies_id: "USD" });
    const result = computeLimitedVatMonth("2026-03", [input(eur, aws), input(usd, openai)], counts(aws.id!, openai.id!), usdRate("2026-03-10", "1.0800"));
    expect(kmdFigures("2026-03", result.included)).toMatchObject({ row_1_taxable_value: 142.59, row_4_vat: 34.22, row_6_eu_services_value: 50, row_7_non_eu_services_value: 92.59 });
    expect(paymentDeadline("2026-03")).toBe("2026-04-20");
    expect(paymentDeadline("2026-12")).toBe("2027-01-20");
  });

  describe("kmd_steps (row-by-row e-arveldaja KMD fill-in)", () => {
    const common = (row1: number, vat: number) => [
      { step: 1, action: "delete_row", row: "sh pöördmaksustamisega seotud käive", text: "Kustuta rida \"sh pöördmaksustamisega seotud käive\" (RIK-i juhis piiratud maksukohustuslasele)." },
      { step: 2, action: "delete_row", row: "5", text: "Kustuta rida 5: piiratud maksukohustuslane sisendkäibemaksu maha ei arva." },
      { step: 3, action: "enter_amount", row: "1", amount: row1, text: `Rida 1 (maksustatav väärtus): ${row1.toFixed(2)} EUR.` },
      { step: 4, action: "enter_amount", row: "4", amount: vat, text: `Rida 4 (käibemaks): ${vat.toFixed(2)} EUR.` },
    ];
    const tail = (step: number, vat: number) => [
      { step, action: "enter_amount", row: "12", amount: vat, text: `Rida 12 (tasumisele kuuluv käibemaks), kui e-arveldaja seda salvestamisel küsib, täida käsitsi: ${vat.toFixed(2)} EUR (= rida 4, sest sisendkäibemaksu maha ei arvata).` },
      { step: step + 1, action: "reminder", row: null, text: "Esita KMD ja tasu käibemaks hiljemalt 2026-04-20. See server KMD-d ei esita." },
    ];

    it("lists row 6 and omits row 7 for an EU-only month", () => {
      const result = computeLimitedVatMonth("2026-03", [input(invoice(2, aws.id!, "2026-03-05", [item(50)]), aws)], counts(aws.id!), {});
      expect(kmdFigures("2026-03", result.included).kmd_steps).toEqual([
        ...common(50, 12),
        { step: 5, action: "enter_amount", row: "6", amount: 50, text: "Rida 6 (ELi tarnijate teenuste väärtus): 50.00 EUR. Kui mõni neist tarnijatest ei ole teise liikmesriigi maksukohustuslane, vähenda rida 6 ja suurenda rida 7 tema summa võrra." },
        ...tail(6, 12),
      ]);
    });

    it("lists row 7 and omits row 6 for a non-EU-only month", () => {
      const usd = invoice(1, openai.id!, "2026-03-10", [item(100)], { cl_currencies_id: "USD" });
      const result = computeLimitedVatMonth("2026-03", [input(usd, openai)], counts(openai.id!), usdRate("2026-03-10", "1.0800"));
      const steps = kmdFigures("2026-03", result.included).kmd_steps;
      expect(steps).toEqual([
        ...common(92.59, 22.22),
        { step: 5, action: "enter_amount", row: "7", amount: 92.59, text: "Rida 7 (muude tarnijate teenuste väärtus): 92.59 EUR." },
        ...tail(6, 22.22),
      ]);
      expect(steps.some(step => step.row === "6")).toBe(false);
    });

    it("lists rows 6 and 7 in order for a mixed month; row 12 equals row 4", () => {
      const eur = invoice(2, aws.id!, "2026-03-05", [item(50)]);
      const usd = invoice(1, openai.id!, "2026-03-10", [item(100)], { cl_currencies_id: "USD" });
      const result = computeLimitedVatMonth("2026-03", [input(eur, aws), input(usd, openai)], counts(aws.id!, openai.id!), usdRate("2026-03-10", "1.0800"));
      const figures = kmdFigures("2026-03", result.included);
      expect(figures.kmd_steps).toEqual([
        ...common(142.59, 34.22),
        { step: 5, action: "enter_amount", row: "6", amount: 50, text: "Rida 6 (ELi tarnijate teenuste väärtus): 50.00 EUR. Kui mõni neist tarnijatest ei ole teise liikmesriigi maksukohustuslane, vähenda rida 6 ja suurenda rida 7 tema summa võrra." },
        { step: 6, action: "enter_amount", row: "7", amount: 92.59, text: "Rida 7 (muude tarnijate teenuste väärtus): 92.59 EUR, millele liida realt 6 ümber tõstetud summad." },
        ...tail(7, 34.22),
      ]);
      expect(figures.kmd_steps.find(step => step.row === "12")!.amount).toBe(figures.row_4_vat);
    });

    it("says no KMD is filed for a month with no included invoice", () => {
      expect(kmdFigures("2026-03", []).kmd_steps).toEqual([
        { step: 1, action: "no_return", row: null, text: "2026-03: piiratud maksukohustuslase käibemaksuga teenuseid ei ole, seega selle kuu kohta KMD-d ei esitata (KMS § 27 lg 2 p 2)." },
        { step: 2, action: "reminder", row: null, text: "See server KMD-d ei esita." },
      ]);
    });

    it("keeps the KMD decision open (not no_return) when a month has review items but no included invoice", () => {
      const steps = kmdFigures("2026-03", [], 1).kmd_steps;
      expect(steps.map(step => step.action)).toEqual(["decision_open", "reminder"]);
      expect(steps[0]!.text).toContain("jääb lahtiseks");
      expect(steps[0]!.text).toContain("2026-04-20");
      expect(steps.some(step => step.action === "no_return")).toBe(false);
    });
  });
});

describe("limited VAT month idempotency", () => {
  const month = "2026-03";
  const eur = input(invoice(2, aws.id!, "2026-03-05", [item(50)]), aws);
  const late = input(invoice(3, aws.id!, "2026-03-20", [item(10)]), aws);
  const computeWith = (...rows: LimitedVatInvoiceInput[]) => computeLimitedVatMonth(month, rows, counts(aws.id!), {});
  const journal = (id: number, documentNumber: string, postings: Array<[number, "D" | "C", number]>): Journal => ({
    id, effective_date: "2026-03-31", document_number: documentNumber, registered: true,
    postings: postings.map(([account, type, amount]) => ({ accounts_id: account, type, amount, accounts_dimensions_id: null })),
  });
  const record = (journalId: number, documentNumber: string, invoiceIds: number[], postings: string[]): LimitedVatStoreRecord => ({
    kind: "booking", key: `booking:${documentNumber}`, month, document_number: documentNumber, journal_id: journalId, invoice_ids: invoiceIds, postings, booked_at: "x",
  });
  const mainPostings: Array<[number, "D" | "C", number]> = [[5000, "D", 12], [LIABILITY, "C", 12]];
  const mainSignature = postingSignature(mainPostings.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount })));

  it("reconciles a confirmed line with a one-cent display residue and keeps later deltas available", () => {
    const row = input(invoice(2, aws.id!, "2026-03-05", [item(50, 5000, null, { amount: 3, unit_net_price: 16.67 })]), aws);
    const computation = computeWith(row, late);
    expect(computation.reviews).toEqual([]);
    expect(resolveLimitedVatMonthState(month, computation, [journal(900, "PKM-2026-03", mainPostings)],
      [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY)).toMatchObject({ kind: "delta", invoices: [{ invoice_id: 3 }] });
  });

  it("distinguishes previously booked invoices on hold from deleted invoices", () => {
    const row = input(invoice(2, aws.id!, "2026-03-05", [item(200.99, 5000, null, { amount: 200, unit_net_price: 1 })]), aws);
    expect(resolveLimitedVatMonthState(month, computeWith(row), [journal(900, "PKM-2026-03", mainPostings)],
      [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY))
      .toMatchObject({ kind: "conflict", reason: expect.stringContaining("limited_vat_item_net_unproven") });
  });

  it("is new without a live PKM journal", () => {
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [], [], LIABILITY)).toMatchObject({ kind: "new", document_number: "PKM-2026-03" });
  });

  it("is already_booked on a re-run whose journal matches its record", () => {
    const state = resolveLimitedVatMonthState(month, computeWith(eur), [journal(900, "PKM-2026-03", mainPostings)], [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY);
    expect(state).toEqual({ kind: "already_booked", journal_ids: [900] });
  });

  it("adopts an unrecorded main journal only when its postings equal the month", () => {
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal(900, "PKM-2026-03", mainPostings)], [], LIABILITY).kind).toBe("already_booked");
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal(900, "PKM-2026-03", [[5000, "D", 13], [LIABILITY, "C", 13]])], [], LIABILITY).kind).toBe("conflict");
  });

  it("is a conflict when the booked journal's postings were changed", () => {
    const state = resolveLimitedVatMonthState(month, computeWith(eur), [journal(900, "PKM-2026-03", [[5000, "D", 15], [LIABILITY, "C", 15]])], [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY);
    expect(state.kind).toBe("conflict");
  });

  it("is a conflict when a booked invoice now computes a different amount", () => {
    const changed = input(invoice(2, aws.id!, "2026-03-05", [item(60)]), aws);
    expect(resolveLimitedVatMonthState(month, computeWith(changed), [journal(900, "PKM-2026-03", mainPostings)], [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY).kind).toBe("conflict");
  });

  it("still matches a month booked at the old float rounding (4.77 USD @ 1.2000 → VAT 0.95), and only that cent", () => {
    const usd = input(invoice(4, openai.id!, "2026-03-10", [item(4.77)], { cl_currencies_id: "USD" }), openai);
    const computed = computeLimitedVatMonth(month, [usd], counts(openai.id!), usdRate("2026-03-10", "1.2000"));
    expect(computed.included[0]!.vat).toBe(0.96);
    const oldPostings: Array<[number, "D" | "C", number]> = [[5000, "D", 0.95], [LIABILITY, "C", 0.95]];
    const oldSignature = postingSignature(oldPostings.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount })));
    const oldJournal = journal(901, "PKM-2026-03", oldPostings);
    expect(resolveLimitedVatMonthState(month, computed, [oldJournal], [record(901, "PKM-2026-03", [4], oldSignature)], LIABILITY))
      .toEqual({ kind: "already_booked", journal_ids: [901] });
    // An unrecorded old journal is adopted too.
    expect(resolveLimitedVatMonthState(month, computed, [oldJournal], [], LIABILITY)).toMatchObject({ kind: "already_booked", adopt: { postings: oldSignature } });
    // A late invoice becomes a -P1 delta, not a conflict.
    const lateState = resolveLimitedVatMonthState(month, computeLimitedVatMonth(month, [usd, late], counts(openai.id!, aws.id!), usdRate("2026-03-10", "1.2000")),
      [oldJournal], [record(901, "PKM-2026-03", [4], oldSignature)], LIABILITY);
    expect(lateState).toMatchObject({ kind: "delta", document_number: "PKM-2026-03-P1" });
    // Neither rounding gives 0.94: still a conflict.
    const off: Array<[number, "D" | "C", number]> = [[5000, "D", 0.94], [LIABILITY, "C", 0.94]];
    const offSignature = postingSignature(off.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount })));
    expect(resolveLimitedVatMonthState(month, computed, [journal(901, "PKM-2026-03", off)], [record(901, "PKM-2026-03", [4], offSignature)], LIABILITY).kind).toBe("conflict");
  });

  it("proposes a correction delta for an invoice added after booking, never a second full journal", () => {
    const state = resolveLimitedVatMonthState(month, computeWith(eur, late), [journal(900, "PKM-2026-03", mainPostings)], [record(900, "PKM-2026-03", [2], mainSignature)], LIABILITY);
    expect(state.kind).toBe("delta");
    if (state.kind !== "delta") return;
    expect(state.document_number).toBe("PKM-2026-03-P1");
    expect(state.invoices.map(row => row.invoice_id)).toEqual([3]);
    expect(buildLimitedVatPostings(state.invoices, LIABILITY)).toEqual([
      { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 2.4 },
      { accounts_id: LIABILITY, accounts_dimensions_id: null, type: "C", amount: 2.4 },
    ]);
  });
});

describe("limited VAT point-of-use note", () => {
  it("adds a registration note for status none and a monthly-run note for limited, nothing for full or Estonian suppliers", () => {
    expect(limitedVatPointOfUseNote("none", aws)).toContain("KMS § 21 lg 1");
    expect(limitedVatPointOfUseNote("limited", aws)).toContain("limited_vat mode \"month\"");
    expect(limitedVatPointOfUseNote("full", aws)).toBeUndefined();
    expect(limitedVatPointOfUseNote("none", telia)).toBeUndefined();
    expect(limitedVatPointOfUseNote("none", client(30, "PayPal Europe", "LUX"))).toBeUndefined();
  });
});

describe("limited VAT review fixes (fail closed)", () => {
  const month = "2026-03";
  const eur = input(invoice(2, aws.id!, "2026-03-05", [item(50)]), aws);
  const computeWith = (...rows: LimitedVatInvoiceInput[]) => computeLimitedVatMonth(month, rows, counts(aws.id!), {});
  const postings: Array<[number, "D" | "C", number]> = [[5000, "D", 12], [LIABILITY, "C", 12]];
  const signature = postingSignature(postings.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount })));
  const journal = (extra: Partial<Journal>): Journal => ({
    id: 900, effective_date: "2026-03-31", document_number: "PKM-2026-03", registered: true,
    postings: postings.map(([account, type, amount]) => ({ accounts_id: account, type, amount, accounts_dimensions_id: null })),
    ...extra,
  });
  const record: LimitedVatStoreRecord = {
    kind: "booking", key: "booking:PKM-2026-03", month, document_number: "PKM-2026-03", journal_id: 900, invoice_ids: [2], postings: signature, booked_at: "x",
  };

  it("F4: a draft PKM journal is never already_booked (recorded or adopted)", () => {
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal({ registered: false })], [record], LIABILITY).kind).toBe("conflict");
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal({ registered: false })], [], LIABILITY).kind).toBe("conflict");
  });

  it("F4: a PKM journal dated outside the month end is never already_booked (recorded or adopted)", () => {
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal({ effective_date: "2025-03-31" })], [record], LIABILITY).kind).toBe("conflict");
    expect(resolveLimitedVatMonthState(month, computeWith(eur), [journal({ effective_date: "2025-03-31" })], [], LIABILITY).kind).toBe("conflict");
  });

  it("F5: an invoice dated more than 92 days after the month is still a candidate (prepayment)", () => {
    expect(isMonthCandidate(invoice(5, aws.id!, "2026-07-15", [item(10)]), aws, month)).toBe(true);
    expect(isMonthCandidate(invoice(6, aws.id!, "2026-02-28", [item(10)]), aws, month)).toBe(false);
  });

  it("F6: a credit note on which the supplier charged VAT is held for the OSS review, never a negative self-assessment", () => {
    const credit = invoice(7, aws.id!, "2026-03-05", [item(-100, 5000, null, { vat_amount: -24 })], { net_price: -100, vat_price: -24, gross_price: -124 });
    const result = computeLimitedVatMonth(month, [input(credit, aws)], counts(aws.id!), {});
    expect(result.included).toEqual([]);
    expect(result.reviews.map(review => review.code)).toEqual(["limited_vat_supplier_charged_vat"]);
    const itemOnly = invoice(8, aws.id!, "2026-03-05", [item(-100, 5000, null, { vat_amount: -24 })]);
    expect(computeLimitedVatMonth(month, [input(itemOnly, aws)], counts(aws.id!), {}).reviews.map(review => review.code)).toEqual(["limited_vat_supplier_charged_vat"]);
  });

  it("F7: a foreign supplier with an Estonian VAT number or Estonian invoice country is a review item even when classified counts", () => {
    const eeVat = client(20, "Example GmbH", "DEU", "EE101234567");
    const eeInvoiceCountry = { ...client(21, "Example Ltd", "GBR"), cl_invoice_country: "EST" };
    for (const supplier of [eeVat, eeInvoiceCountry]) {
      const row = invoice(9, supplier.id!, "2026-03-05", [item(100)]);
      const result = computeLimitedVatMonth(month, [input(row, supplier)], counts(supplier.id!), {});
      expect(result.included).toEqual([]);
      expect(result.reviews.map(review => review.code)).toEqual(["limited_vat_supplier_estonian_registration"]);
    }
  });
});
