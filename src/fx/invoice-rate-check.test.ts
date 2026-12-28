import { describe, expect, it, vi } from "vitest";
import { wiseEcbDeps, wiseEcbFetch } from "../__fixtures__/wise-ecb.js";
import { checkInvoiceEcbRate, ecbRateCheckFields, ecbRateHoldNote, ECB_RATE_RELATIVE_TOLERANCE } from "./invoice-rate-check.js";

const usdInvoice = (rate: number, date = "2026-11-04") => ({
  currency: "USD", currency_rate: rate, date, gross_price: 122, net_price: 100, vat_price: 22,
});

describe("ECB rate check of a foreign-currency purchase invoice", () => {
  it("reports currency_rate 1 on a USD invoice with the EUR effect and a correction that is not applied", async () => {
    const check = await checkInvoiceEcbRate(usdInvoice(1), wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" })));
    expect(check?.status).toBe("deviates");
    if (check?.status !== "deviates") return;
    expect(check.finding).toMatchObject({
      code: "invoice_rate_differs_from_ecb", currency: "USD", invoice_date: "2026-11-04",
      current_rate: 1, ecb_rate: 1.16, ecb_rate_date: "2026-11-04",
      current_base_gross_price: 122, ecb_base_gross_price: 105.17, base_gross_effect_eur: -16.83,
      current_base_vat_price: 22, ecb_base_vat_price: 18.96,
      proposed_correction: { currency_rate: 1.16, base_net_price: 86.21, base_vat_price: 18.96, base_gross_price: 105.17 },
      applied: false,
    });
    // Net + VAT add up to the gross to the cent, so update_purchase_invoice accepts the correction (Neon #3).
    const { base_net_price, base_vat_price, base_gross_price } = check.finding.proposed_correction;
    expect(Math.round((base_net_price! + base_vat_price!) * 100)).toBe(Math.round(base_gross_price * 100));
    expect(check.finding.message).toMatch(/rate 1 USD per EUR differs from the ECB rate 1\.1600 .*not applied.*tax point is another date/s);
  });

  it("reports a Wise-like rate 2 % off ECB, using the stored EUR base as the current value", async () => {
    const check = await checkInvoiceEcbRate({ ...usdInvoice(1.1368), base_gross_price: 107.32 }, wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" })));
    expect(check?.status).toBe("deviates");
    if (check?.status !== "deviates") return;
    expect(check.finding.relative_difference).toBe(0.02);
    expect(check.finding.current_base_gross_price).toBe(107.32);
    expect(check.finding.base_gross_effect_eur).toBe(-2.15);
    expect(ecbRateCheckFields(check)).toEqual({ ecb_rate_check: check.finding });
  });

  it("accepts a rate within the 0.5 % tolerance", async () => {
    expect(ECB_RATE_RELATIVE_TOLERANCE).toBe(0.005);
    const check = await checkInvoiceEcbRate(usdInvoice(1.1650), wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" })));
    expect(check).toEqual({ status: "matches", ecb_rate: 1.16, ecb_rate_date: "2026-11-04" });
    expect(ecbRateCheckFields(check)).toEqual({});
  });

  it("uses the last rate published before a weekend invoice date", async () => {
    // 2026-11-07 is a Saturday: the Friday 2026-11-06 rate applies.
    const check = await checkInvoiceEcbRate(usdInvoice(1, "2026-11-07"), wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" }, "1.25", { skipWeekends: true })));
    expect(check?.status === "deviates" && check.finding.ecb_rate_date).toBe("2026-11-06");
    if (check?.status === "deviates") expect(check.finding.message).toContain("2026-11-06, the last rate published on or before 2026-11-07");
  });

  it.each(["2026-03-13", "2026-03-15"])("skips both a false match and a false correction when Friday's rate is missing for %s", async date => {
    const deps = wiseEcbDeps(async () => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => "KEY,TIME_PERIOD,OBS_VALUE\nEXR.D.USD.EUR.SP00.A,2026-03-12,1.10\n",
    }));
    for (const rate of [1.10, 1.25]) {
      const check = await checkInvoiceEcbRate(usdInvoice(rate, date), deps);
      expect(check).toMatchObject({ status: "unavailable", note: expect.stringContaining(date) });
      expect(ecbRateCheckFields(check)).toEqual({ ecb_rate_note: expect.stringContaining("ECB rate check skipped") });
    }
    const retry = await checkInvoiceEcbRate(usdInvoice(1.25, date), wiseEcbDeps(wiseEcbFetch({ USD: "1.25" }, "1.25", { skipWeekends: true })));
    expect(retry).toEqual({ status: "matches", ecb_rate: 1.25, ecb_rate_date: "2026-03-13" });
  });

  it("skips with a note (no finding) when the ECB is unavailable", async () => {
    const check = await checkInvoiceEcbRate(usdInvoice(1), wiseEcbDeps(wiseEcbFetch({ USD: null })));
    expect(check?.status).toBe("unavailable");
    expect(ecbRateCheckFields(check)).toEqual({ ecb_rate_note: expect.stringMatching(/ECB rate check skipped.*could not be fetched.*currency_rate 1 for a USD invoice/s) });
    const noFinal = await checkInvoiceEcbRate(usdInvoice(1.16, "2099-01-01"), wiseEcbDeps());
    expect(noFinal).toEqual({ status: "unavailable", note: expect.stringContaining("no final ECB rate exists yet for 2099-01-01") });
  });

  it("asks an unreachable ECB once per currency and date within one call (failedLookups)", async () => {
    const fetch = vi.fn(wiseEcbFetch({ USD: null }));
    const deps = { ...wiseEcbDeps(fetch), failedLookups: new Map() };
    const first = await checkInvoiceEcbRate(usdInvoice(1.1), deps);
    const calls = fetch.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    const second = await checkInvoiceEcbRate({ ...usdInvoice(1.2), gross_price: 50 }, deps);
    expect(fetch.mock.calls.length).toBe(calls);
    expect(first?.status).toBe("unavailable");
    expect(second?.status).toBe("unavailable");
  });

  it("does not apply to EUR invoices or invoices without a rate", async () => {
    const fetch = wiseEcbFetch();
    expect(await checkInvoiceEcbRate({ ...usdInvoice(1), currency: "EUR" }, wiseEcbDeps(fetch))).toBeUndefined();
    expect(await checkInvoiceEcbRate({ ...usdInvoice(1), currency_rate: null }, wiseEcbDeps(fetch))).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("phrases the reconciliation hold note for each outcome", async () => {
    expect(await ecbRateHoldNote(usdInvoice(1.1368), wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" }))))
      .toMatch(/rate 1\.1368 differs from the ECB rate 1\.16 of 2026-11-04 by 2\.00 %.*105\.17 EUR.*check the invoice's rate first/);
    expect(await ecbRateHoldNote(usdInvoice(1.16), wiseEcbDeps(wiseEcbFetch({ USD: "1.1600" }))))
      .toMatch(/agrees with the ECB rate 1\.16 .*wrong match/);
    expect(await ecbRateHoldNote(usdInvoice(1.16), wiseEcbDeps(wiseEcbFetch({ USD: null })))).toMatch(/^ECB rate check skipped/);
  });
});
