import { describe, it, expect } from "vitest";
import {
  standardVatRateOn,
  vatRatesInForceOn,
  detectVatDeductionNotes,
  classifyExpenseForVat,
  buildTaxRulesReference,
  computeRepresentationCostLimit,
  computeDonationLimit,
  getCitRateForDate,
  currentCitRate,
  currentRepresentationMonthlyLimit,
  STANDARD_VAT_RATE_TIMELINE,
  REDUCED_VAT_RATES,
  CIT_RATE_TIMELINE,
  VAT_REGISTRATION_THRESHOLD_EUR,
  TAX_RULES_VERIFIED_AT,
  ESTONIAN_VAT_METADATA,
  VAT_RULES_VERIFIED_AT,
  renderVatMetadataTokens,
  vatSourceById,
} from "./estonian-tax-rules.js";

const VAT_TEMPLATE_ERROR_RE = /Invalid canonical VAT template token/;

describe("vatRatesInForceOn", () => {
  it("lists the standard rate plus the reduced rates in force on the date", () => {
    expect(vatRatesInForceOn("2024-06-30").sort((a, b) => a - b)).toEqual([0, 5, 9, 22]);
    expect(vatRatesInForceOn("2025-01-01").sort((a, b) => a - b)).toEqual([0, 9, 13, 22]);
    expect(vatRatesInForceOn("2025-07-01").sort((a, b) => a - b)).toEqual([0, 9, 13, 24]);
  });

  // Q6: ended reduced rates stay valid for documents dated inside their period.
  it("keeps the historical reduced rates for older documents", () => {
    // Accommodation 9% until 2024-12-31, 13% from 2025-01-01.
    expect(vatRatesInForceOn("2024-12-31")).toContain(9);
    expect(vatRatesInForceOn("2024-12-31")).not.toContain(13);
    expect(vatRatesInForceOn("2025-01-01")).toContain(13);
    // Press 5% from 2022-08-01 to 2024-12-31 only.
    expect(vatRatesInForceOn("2022-07-31").sort((a, b) => a - b)).toEqual([0, 9, 20]);
    expect(vatRatesInForceOn("2022-08-01").sort((a, b) => a - b)).toEqual([0, 5, 9, 20]);
    expect(vatRatesInForceOn("2024-12-31").sort((a, b) => a - b)).toEqual([0, 5, 9, 22]);
    expect(vatRatesInForceOn("2025-01-01")).not.toContain(5);
    // 9% applied from 2009-01-01; the standard timeline starts 2009-07-01.
    expect(vatRatesInForceOn("2009-07-01").sort((a, b) => a - b)).toEqual([0, 9, 20]);
    expect(vatRatesInForceOn("2009-06-30")).toEqual([]);
  });

  it("returns no rate for an invalid date", () => {
    expect(vatRatesInForceOn(undefined)).toEqual([]);
    expect(vatRatesInForceOn("2025-02-30")).toEqual([]);
  });
});

describe("standardVatRateOn", () => {
  it("returns the rate in force on the given date", () => {
    expect(standardVatRateOn("2023-11-15")).toBe(20);
    expect(standardVatRateOn("2024-06-01")).toBe(22);
    expect(standardVatRateOn("2025-08-01")).toBe(24);
  });

  it("respects the exact change-over boundaries (inclusive)", () => {
    expect(standardVatRateOn("2023-12-31")).toBe(20);
    expect(standardVatRateOn("2024-01-01")).toBe(22);
    expect(standardVatRateOn("2025-06-30")).toBe(22);
    expect(standardVatRateOn("2025-07-01")).toBe(24);
  });

  it("tolerates full ISO timestamps and returns null on bad input", () => {
    expect(standardVatRateOn("2025-07-01T10:30:00Z")).toBe(24);
    expect(standardVatRateOn("not-a-date")).toBeNull();
    expect(standardVatRateOn(undefined)).toBeNull();
    expect(standardVatRateOn(null)).toBeNull();
  });

  it("rejects well-formatted but impossible calendar dates", () => {
    expect(standardVatRateOn("2025-13-99")).toBeNull();
    expect(standardVatRateOn("2025-02-31")).toBeNull();
    expect(standardVatRateOn("2025-00-10")).toBeNull();
  });

  it("keeps the timeline contiguous with no gaps or open middle periods", () => {
    for (let i = 1; i < STANDARD_VAT_RATE_TIMELINE.length; i++) {
      const prev = STANDARD_VAT_RATE_TIMELINE[i - 1];
      const cur = STANDARD_VAT_RATE_TIMELINE[i];
      expect(prev.to).not.toBeNull();
      // current period starts the day after the previous one ends
      expect(cur.from > (prev.to as string)).toBe(true);
    }
    // only the last period may be open-ended
    expect(STANDARD_VAT_RATE_TIMELINE[STANDARD_VAT_RATE_TIMELINE.length - 1].to).toBeNull();
  });

  it("exposes the current reduced rates", () => {
    const accommodation = REDUCED_VAT_RATES.find(r => /majutus/.test(r.applies));
    expect(accommodation?.rate).toBe(13);
    const zero = REDUCED_VAT_RATES.find(r => r.rate === 0);
    expect(zero).toBeDefined();
  });
});

describe("detectVatDeductionNotes", () => {
  it("flags entertainment / representation costs (KMS § 30)", () => {
    const notes = detectVatDeductionNotes({ supplierName: "Restoran Tabac OÜ" });
    expect(notes).toHaveLength(1);
    expect(notes[0].code).toBe("KMS § 30");
    expect(notes[0].severity).toBe("warning");
    expect(notes[0].basis).toContain("KMS § 30");
    expect(notes[0].basis).toContain("TuMS § 49 lg 4");
    expect(notes[0]).toMatchObject({
      rules_version: ESTONIAN_VAT_METADATA.rules_version,
      verified_at: ESTONIAN_VAT_METADATA.verified_at,
      source_url: vatSourceById("input-vat-restrictions").url,
    });
  });

  it("flags passenger-car costs with the 50% restriction (KMS § 30 lg 3)", () => {
    const notes = detectVatDeductionNotes({ descriptions: ["Sõiduauto kütus, tankla"] });
    expect(notes).toHaveLength(1);
    expect(notes[0].code).toBe("KMS § 30 lg 3");
    expect(notes[0].detail).toContain("50%");
    expect(notes[0].detail).toContain("2027");
    expect(notes[0].detail).toContain("2026");
    expect(notes[0].detail).toMatch(/Kuni 31\.12\.2026[^.]*ainult ettevõtluses[^.]*100%[^.]*teavita/iu);
  });

  it("uses the invoice date for the car notification change and retains KMD reporting", () => {
    const note = (invoiceDate: string) => detectVatDeductionNotes({ descriptions: ["Kütus"], invoiceDate })[0];
    expect(note("2026-12-31").detail).toContain("EMTA teavitus");
    const after = note("2027-01-01");
    expect(after.detail).not.toContain("koos EMTA teavitusega");
    expect(after.detail).toMatch(/teavitama ei pea|ei pea .*teavitama/i);
    expect(after.detail).toMatch(/KMD.*5\.3.*5\.4/);
    expect(after.basis).toMatch(/lg 3.*lg 4/);
    expect(note("2027-02-29").detail).toContain("2026");
    expect(buildTaxRulesReference().deduction_and_limit_rules.find(r => r.code === after.code)?.summary)
      .toMatch(/2026.*2027/);
  });

  it("can raise both notes when both signals are present", () => {
    const notes = detectVatDeductionNotes({
      supplierName: "Catering & Auto OÜ",
      descriptions: ["esinduskulu lõuna", "leasing"],
    });
    const codes = notes.map(n => n.code).sort();
    expect(codes).toEqual(["KMS § 30", "KMS § 30 lg 3"]);
  });

  it("flags accommodation but states the business-trip exception in the note", () => {
    const notes = detectVatDeductionNotes({ supplierName: "Hotell Viru", descriptions: ["majutus"] });
    expect(notes).toHaveLength(1);
    expect(notes[0].code).toBe("KMS § 30");
    expect(notes[0].detail).toContain("töölähetuse majutuse sisendkäibemaks on mahaarvatav");
    expect(notes[0].detail).toMatch(/töötajate .*sisendkäibemaksu .*maha ei arvata/i);
    expect(notes[0].basis).toContain("lg 1");
    expect(notes[0].basis).toContain("lg 2");
  });

  it("flags a hotel/hostel/motel supplier even without the word 'majutus'", () => {
    for (const supplierName of ["Hotel Palace", "Hostel Tallinn", "Motell 12"]) {
      const notes = detectVatDeductionNotes({ supplierName });
      expect(notes.map(n => n.code)).toContain("KMS § 30");
    }
  });

  it("returns nothing for ordinary, unrestricted purchases", () => {
    expect(detectVatDeductionNotes({ supplierName: "Microsoft Ireland", descriptions: ["Cloud subscription"] })).toEqual([]);
    expect(detectVatDeductionNotes({})).toEqual([]);
    expect(detectVatDeductionNotes({ descriptions: [null, undefined, ""] })).toEqual([]);
  });
});

describe("classifyExpenseForVat (shared single-source detector)", () => {
  it("classifies passenger-car expenses", () => {
    expect(classifyExpenseForVat("Sõiduauto liising")).toEqual({ isPassengerCar: true, isEntertainmentOrHospitality: false });
    expect(classifyExpenseForVat("Fuel and parking for company car")).toMatchObject({ isPassengerCar: true });
  });

  it("classifies entertainment / hospitality expenses, including the keywords inherited from the guidance detector", () => {
    for (const t of ["restoran", "esindus", "majutus", "accommodation", "food", "catering", "meelelahutus"]) {
      expect(classifyExpenseForVat(t).isEntertainmentOrHospitality).toBe(true);
    }
  });

  it("does not flag ordinary expenses or coincidental substrings", () => {
    expect(classifyExpenseForVat("Office supplies")).toEqual({ isPassengerCar: false, isEntertainmentOrHospitality: false });
    // \\bauto\\b must not fire on "automaatika"; \\bpub\\b must not fire on "publication"
    expect(classifyExpenseForVat("Automaatika ja publication teenus")).toEqual({ isPassengerCar: false, isEntertainmentOrHospitality: false });
    expect(classifyExpenseForVat(undefined)).toEqual({ isPassengerCar: false, isEntertainmentOrHospitality: false });
  });
});

describe("buildTaxRulesReference", () => {
  it("renders identical dated VAT facts from one metadata object", () => {
    const ref = buildTaxRulesReference();

    expect(ref.vat_metadata).toMatchObject({
      registration: {
        threshold: { amount: 40_000, currency: "EUR" },
        scope_effective_from: "2025-01-01",
      },
      rates: {
        current: [24, 13, 9, 0],
        standard: { rate: 24, effective_from: "2025-07-01" },
      },
      verified_at: "2026-12-24",
    });
    expect(ref.vat_metadata.sources.map(source => source.url)).toEqual([
      "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/registration-vat-payer/threshold-calculation-1-january-2025",
      "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/vat-rates-and-supply-exempt-tax/value-added-tax-rates",
      "https://www.emta.ee/en/business-client/taxes-and-payment/value-added-tax/calculation-and-refund-vat/restrictions-deduction-input-vat",
    ]);
    const sourceIds = ref.vat_metadata.sources.map(source => source.id);
    expect(new Set(sourceIds).size).toBe(3);
    expect(ref.vat_metadata.sources.every(source => source.url.startsWith("https://www.emta.ee/"))).toBe(true);
    for (const linkedId of [
      ...ref.vat_metadata.registration.source_ids,
      ...ref.vat_metadata.registration.threshold.source_ids,
      ...ref.vat_metadata.rates.source_ids,
      ...ref.vat_metadata.rates.standard.source_ids,
      ...ref.vat_metadata.input_vat_restrictions.source_ids,
    ]) {
      expect(sourceIds).toContain(linkedId);
    }
  });

  it("derives legacy projections and current rates from deeply immutable metadata", () => {
    expect(STANDARD_VAT_RATE_TIMELINE).toBe(ESTONIAN_VAT_METADATA.rates.standard.timeline);
    expect(REDUCED_VAT_RATES).toBe(ESTONIAN_VAT_METADATA.rates.reduced);
    expect(VAT_REGISTRATION_THRESHOLD_EUR).toBe(ESTONIAN_VAT_METADATA.registration.threshold.amount);
    expect(VAT_RULES_VERIFIED_AT).toBe(ESTONIAN_VAT_METADATA.verified_at);
    expect(ESTONIAN_VAT_METADATA.rates.current).toEqual([
      STANDARD_VAT_RATE_TIMELINE.at(-1)?.rate,
      ...REDUCED_VAT_RATES.map(rate => rate.rate),
    ]);

    expect(Object.isFrozen(ESTONIAN_VAT_METADATA)).toBe(true);
    expect(Object.isFrozen(ESTONIAN_VAT_METADATA.registration.threshold)).toBe(true);
    expect(Object.isFrozen(ESTONIAN_VAT_METADATA.rates.standard.timeline)).toBe(true);
    const thresholdSource = vatSourceById("registration-threshold");
    expect(Object.isFrozen(thresholdSource)).toBe(true);
    expect(() => {
      (thresholdSource as unknown as { url: string }).url = "https://example.test";
    }).toThrow(TypeError);
  });

  it("renders trusted canonical VAT tokens and rejects namespace residue", () => {
    const template = [
      "{{E_ARVELDAJA_VAT:THRESHOLD_DISPLAY}}",
      "{{E_ARVELDAJA_VAT:THRESHOLD_RAW}}",
      "{{E_ARVELDAJA_VAT:SCOPE_EFFECTIVE_DATE}}",
      "{{E_ARVELDAJA_VAT:CURRENT_RATES}}",
      "{{E_ARVELDAJA_VAT:STANDARD_RATE}}",
      "{{E_ARVELDAJA_VAT:STANDARD_RATE_RAW}}",
      "{{E_ARVELDAJA_VAT:STANDARD_RATE_EFFECTIVE_DATE}}",
      "{{E_ARVELDAJA_VAT:VERIFIED_DATE}}",
      "{{E_ARVELDAJA_VAT:THRESHOLD_SOURCE_URL}}",
      "{{E_ARVELDAJA_VAT:RATES_SOURCE_URL}}",
      "{{E_ARVELDAJA_VAT:INPUT_VAT_RESTRICTIONS_SOURCE_URL}}",
    ].join("\n");
    const rendered = renderVatMetadataTokens(template);

    expect(rendered).toContain("40 000 EUR\n40000\n2025-01-01\n24%, 13%, 9%, 0%");
    expect(rendered).toContain("24%\n24\n2025-07-01\n2026-12-24");
    for (const source of ESTONIAN_VAT_METADATA.sources) expect(rendered).toContain(source.url);
    expect(rendered).not.toContain("E_ARVELDAJA_VAT");

    for (const invalid of [
      "{{E_ARVELDAJA_VAT:THRESHOD_RAW}}",
      "{{E_ARVELDAJA_VAT:threshold_raw}}",
      "{{E_ARVELDAJA_VAT:THRESHOLD_RAW}",
      "{E_ARVELDAJA_VAT:THRESHOLD_RAW}}",
      "E_ARVELDAJA_VAT:THRESHOLD_RAW",
    ]) {
      expect(() => renderVatMetadataTokens(`secret template ${invalid}`)).toThrow(VAT_TEMPLATE_ERROR_RE);
      try {
        renderVatMetadataTokens(`secret template ${invalid}`);
      } catch (error) {
        expect(String(error)).not.toContain("secret template");
      }
    }
  });

  it("bundles the VAT timeline, reduced rates, and the limit rules", () => {
    const ref = buildTaxRulesReference();
    expect(ref.standard_vat_rate_timeline).toBe(STANDARD_VAT_RATE_TIMELINE);
    expect(ref.reduced_vat_rates).toBe(REDUCED_VAT_RATES);

    const codes = ref.deduction_and_limit_rules.map(r => r.code);
    expect(codes).toEqual(
      expect.arrayContaining(["KMS § 30", "KMS § 30 lg 3", "TuMS § 49 lg 4", "TuMS § 49 lg 2"]),
    );
  });

  it("states the verified representation and donation figures", () => {
    const ref = buildTaxRulesReference();
    const representation = ref.deduction_and_limit_rules.find(r => r.code === "TuMS § 49 lg 4");
    expect(representation?.summary).toContain("50 €");
    expect(representation?.summary).toContain("2%");

    const donations = ref.deduction_and_limit_rules.find(r => r.code === "TuMS § 49 lg 2");
    expect(donations?.summary).toContain("3%");
    expect(donations?.summary).toContain("10%");
    expect(donations?.summary).not.toContain("31.12.2027");
  });

  it("bundles the CIT timeline, VAT threshold, profit-distribution and RPS process rules", () => {
    const ref = buildTaxRulesReference();
    expect(ref.cit_rate_timeline).toBe(CIT_RATE_TIMELINE);
    expect(ref.vat_registration_threshold_eur).toBe(VAT_REGISTRATION_THRESHOLD_EUR);
    expect(ref.verified_at).toBe(TAX_RULES_VERIFIED_AT);
    expect(ref.verified_at).toBe("2026-12-24");
    expect(ref.note).toContain("no separate VD report");
    expect(ref.note).toContain("2026-06");

    const distributionCodes = ref.profit_distribution_rules.map(r => r.code);
    expect(distributionCodes).toEqual(
      expect.arrayContaining(["ÄS § 157 lg 1", "ÄS § 157 lg 3", "ÄS § 157 lg 3¹", "ÄS § 520¹ lg 3", "TuMS § 50"]),
    );
    const rule = (code: string) => ref.profit_distribution_rules.find(r => r.code === code)?.summary;
    expect(rule("ÄS § 157 lg 3")).toMatch(/kinnitatud.*netovara.*ettevaatus/i);
    expect(rule("ÄS § 157 lg 3¹")).toMatch(/arenguväljaminek|arenduskulu/i);
    expect(rule("ÄS § 520¹ lg 3")).toMatch(/sissemaks.*töötasu/i);
    // The core answer the agent must be able to give: the whole retained-
    // earnings balance is distributable as NET dividend; the tax comes on top.
    const lg1 = ref.profit_distribution_rules.find(r => r.code === "ÄS § 157 lg 1");
    expect(lg1?.summary).toContain("kogu jaotamata kasumi");
    expect(lg1?.summary).toContain("netodividendina");
    expect(lg1?.summary).toContain("KINNITATUD");
    const tums50 = ref.profit_distribution_rules.find(r => r.code === "TuMS § 50");
    expect(tums50?.summary).toContain("TSD lisal 7");

    const processCodes = ref.accounting_process_rules.map(r => r.code);
    expect(processCodes).toEqual(
      expect.arrayContaining(["RPS § 10", "RPS § 12", "RPS § 15"]),
    );
    // Fringe benefits are at least referenced in the deduction catalogue.
    expect(ref.deduction_and_limit_rules.map(r => r.code)).toContain("TuMS § 48");
    // How an Estonian company gets its own EX number, with its limits and duties.
    const abroad = ref.small_business_abroad_rules.map(r => r.summary).join("\n");
    for (const fact of ["100 000 €", "(VKE)", "35 tööpäeva", "kvartalile järgneva kuu lõpuks", "15 tööpäeva", "kui riik lisati hiljem"]) expect(abroad).toContain(fact);
  });
});

describe("getCitRateForDate", () => {
  it("is 20/80 through 2024 and 22/78 from 2025-01-01 (inclusive boundary)", () => {
    expect(getCitRateForDate("2024-12-31")).toEqual({ num: 20, den: 80, formatted: "20/80" });
    expect(getCitRateForDate("2025-01-01")).toEqual({ num: 22, den: 78, formatted: "22/78" });
    expect(getCitRateForDate("2026-06-15").formatted).toBe("22/78");
  });

  it("rejects non-ISO and impossible dates (a DD.MM.YYYY value would compare lexically wrong)", () => {
    expect(() => getCitRateForDate("31.12.2025")).toThrow(/YYYY-MM-DD/);
    expect(() => getCitRateForDate("2025-02-31")).toThrow(/YYYY-MM-DD/);
  });

  it("keeps the timeline contiguous and exposes the current rates for tool descriptions", () => {
    for (let i = 1; i < CIT_RATE_TIMELINE.length; i++) {
      const prevTo = CIT_RATE_TIMELINE[i - 1].to;
      expect(prevTo).not.toBeNull();
      const next = new Date(`${prevTo}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      expect(next.toISOString().slice(0, 10)).toBe(CIT_RATE_TIMELINE[i].from);
    }
    expect(CIT_RATE_TIMELINE[CIT_RATE_TIMELINE.length - 1].to).toBeNull();
    expect(currentCitRate().formatted).toBe("22/78");
    expect(currentRepresentationMonthlyLimit()).toBe(50);
  });
});

describe("computeRepresentationCostLimit", () => {
  it("is 50 € per month plus 2% of YTD payroll from 2025", () => {
    const r = computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 10000, monthsElapsed: 6, ytdRepresentationCosts: 500, asOfDate: "2025-06-01" });
    expect(r.limit).toBe(500); // 50*6 + 0.02*10000 = 300 + 200
    expect(r.remaining).toBe(0);
    expect(r.excess).toBe(0);
    expect(r.basis).toBe("TuMS § 49 lg 4");
    expect(r.formula).toContain("50 €");
  });

  it("uses the pre-2025 32 €/month allowance for 2024 dates", () => {
    const r = computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 10000, monthsElapsed: 6, ytdRepresentationCosts: 500, asOfDate: "2024-06-01" });
    expect(r.limit).toBe(392); // 32*6 + 0.02*10000 = 192 + 200
    expect(r.excess).toBe(108); // 500 − 392
    expect(r.formula).toContain("32 €");
  });

  it("rejects an invalid asOfDate", () => {
    expect(() => computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 0, monthsElapsed: 1, ytdRepresentationCosts: 0, asOfDate: "2025-13-99" })).toThrow(/asOfDate/);
  });

  it("reports the taxable excess when costs exceed the limit", () => {
    const r = computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 10000, monthsElapsed: 6, ytdRepresentationCosts: 700, asOfDate: "2025-06-01" });
    expect(r.limit).toBe(500);
    expect(r.excess).toBe(200);
    expect(r.remaining).toBe(0);
  });

  it("clamps months to 0..12 and floors negative payroll at 0", () => {
    expect(computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 0, monthsElapsed: 13, ytdRepresentationCosts: 0, asOfDate: "2025-06-01" }).limit).toBe(600);
    expect(computeRepresentationCostLimit({ ytdSocialTaxedPayroll: -5000, monthsElapsed: 1, ytdRepresentationCosts: 0, asOfDate: "2025-01-01" }).limit).toBe(50);
  });

  it("floors a negative used amount so it cannot inflate remaining headroom", () => {
    const r = computeRepresentationCostLimit({ ytdSocialTaxedPayroll: 10000, monthsElapsed: 6, ytdRepresentationCosts: -100, asOfDate: "2025-06-01" });
    expect(r.used).toBe(0);
    expect(r.remaining).toBe(500);
    expect(r.excess).toBe(0);
  });
});

describe("computeDonationLimit", () => {
  it("defaults to the more favourable of 3% payroll vs 10% prior-year profit", () => {
    const r = computeDonationLimit({ ytdSocialTaxedPayroll: 10000, priorYearProfit: 50000, ytdDonations: 1000 });
    expect(r.limit).toBe(5000); // max(300, 5000)
    expect(r.remaining).toBe(4000);
    expect(r.excess).toBe(0);
  });

  it("honours an explicit basis choice", () => {
    const byPayroll = computeDonationLimit({ ytdSocialTaxedPayroll: 10000, priorYearProfit: 50000, ytdDonations: 1000, basisChoice: "payroll" });
    expect(byPayroll.limit).toBe(300);
    expect(byPayroll.excess).toBe(700);

    const byProfit = computeDonationLimit({ ytdSocialTaxedPayroll: 10000, priorYearProfit: 50000, ytdDonations: 1000, basisChoice: "profit" });
    expect(byProfit.limit).toBe(5000);
  });

  it("treats a prior-year loss as zero profit headroom", () => {
    const r = computeDonationLimit({ ytdSocialTaxedPayroll: 0, priorYearProfit: -20000, ytdDonations: 100, basisChoice: "profit" });
    expect(r.limit).toBe(0);
    expect(r.excess).toBe(100);
  });

  it("floors a negative donations amount", () => {
    const r = computeDonationLimit({ ytdSocialTaxedPayroll: 10000, priorYearProfit: 50000, ytdDonations: -200 });
    expect(r.used).toBe(0);
    expect(r.excess).toBe(0);
  });
});
