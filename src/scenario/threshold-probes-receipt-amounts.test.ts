import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";

type Adjudication = typeof import("../receipts/amount-adjudication.js");

// Astra EV3 (owner 2026-12-16): the receipt amount thresholds of the threshold inventory (the EUR 0.02
// trio tolerance and the EUR 50,000 fallback cap), registered in CONSTANT_BOUNDARIES and checked by
// assertConstantBoundary at adjacent cents. The trio probes use EUR 8.01 = 6.46 + 1.55: amounts whose
// two- and three-cent float differences come out on the stated side (see the reported defect below).

const pairs = (reach: { pairs: ReadonlyArray<{ side: string; group: string }> }) => reach.pairs.map(pair => `${pair.side} ${pair.group}`);
type Row = readonly [number, -1 | 1, "inside" | "outside", unknown];
/** Probes at ±2 cents (inside) and ±3 cents (outside) of the trio. */
const TRIO = (inside: unknown, outside: unknown): Row[] => [[-3, -1, "outside", outside], [-2, -1, "inside", inside], [2, 1, "inside", inside], [3, 1, "outside", outside]];
const gross = (cents: number) => (801 + cents) / 100;

describe("EV3 receipt amount adjudication: EUR 0.02 trio tolerance", () => {
  it("receipt_explicit_trio_mismatch: labelled 6.46 + 1.55 against a labelled gross two cents off agrees, three cents off conflicts", async () => {
    const codes = (module: Adjudication, cents: number) => {
      const explicit = { net: 6.46, vat: 1.55, gross: gross(cents) };
      return { trio_mismatch: module.explicitAmountConflictsOf(explicit, explicit, false).codes.includes("explicit_trio_mismatch") };
    };
    const reach = await assertConstantBoundary("receipt_explicit_trio_mismatch", edgeProbes<Adjudication>("labelled gross cents", TRIO({ trio_mismatch: false }, { trio_mismatch: true }), codes));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("receipt_explicit_overridden: a labelled gross two cents from the final gross stands, three cents off is overridden", async () => {
    const codes = (module: Adjudication, cents: number) =>
      ({ overridden: module.explicitAmountConflictsOf({ gross: gross(cents) }, { net: 6.46, vat: 1.55, gross: 8.01 }, false).codes.includes("explicit_gross_overridden") });
    const reach = await assertConstantBoundary("receipt_explicit_overridden", edgeProbes<Adjudication>("labelled gross cents", TRIO({ overridden: false }, { overridden: true }), codes));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("receipt_ocr_shift_final_trio: an OCR decimal shift is repaired only when the final trio agrees within two cents", async () => {
    // VAT 1,55 read as 155; the final gross (and the labelled gross with it) is `cents` off net + VAT.
    const repaired = (module: Adjudication, cents: number) =>
      ({ repaired: module.explicitAmountConflictsOf({ net: 6.46, vat: 155, gross: gross(cents) }, { net: 6.46, vat: 1.55, gross: gross(cents) }, true).notes.length > 0 });
    const reach = await assertConstantBoundary("receipt_ocr_shift_final_trio", edgeProbes<Adjudication>("final gross cents", TRIO({ repaired: true }, { repaired: false }), repaired));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("receipt_ocr_shift_confirming_amount: the two other labelled amounts confirm the shift only within two cents of their final values", async () => {
    const repaired = (module: Adjudication, cents: number) =>
      ({ repaired: module.explicitAmountConflictsOf({ net: 6.46, vat: 155, gross: gross(cents) }, { net: 6.46, vat: 1.55, gross: 8.01 }, true).notes.length > 0 });
    const reach = await assertConstantBoundary("receipt_ocr_shift_confirming_amount", edgeProbes<Adjudication>("labelled gross cents", TRIO({ repaired: true }, { repaired: false }), repaired));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  // An adjudication input with no labelled gross: the gross falls back to the one unlabelled candidate.
  const candidates = (fallback: number, net?: number, vat?: number): Parameters<Adjudication["adjudicateTextAmounts"]>[0] => ({
    totalNet: net, totalVat: vat, netMetadata: undefined, vatMetadata: undefined, netFromExplicitLine: net !== undefined, vatFromExplicitLine: vat !== undefined,
    vatFromNextLineOnly: false, explicitGrossCandidates: [], bestExplicitGrossCandidate: undefined,
    fallbackCandidates: [{ amount: fallback, lineIndex: 3, blocked_as_reference: false, has_currency_keyword: true, has_total_like_label: false, likely_year_amount: false, cardholder_currency_mismatch: false }],
    componentAmounts: [], netLabelAmounts: [], hasExplicitVatLine: vat !== undefined, zeroTotalStated: false, labelledAmountOverMax: false,
  });

  it("receipt_fallback_gross_labelled: an unlabelled gross two cents from labelled net + VAT counts as evidenced, three cents off is unlabelled", async () => {
    const unlabelled = (module: Adjudication, cents: number) =>
      ({ gross_unlabelled: (module.adjudicateTextAmounts(candidates(gross(cents), 6.46, 1.55), false) as { gross_unlabelled?: boolean }).gross_unlabelled === true });
    const reach = await assertConstantBoundary("receipt_fallback_gross_labelled", edgeProbes<Adjudication>("fallback gross cents", TRIO({ gross_unlabelled: false }, { gross_unlabelled: true }), unlabelled));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("receipt_fallback_cap: an unlabelled EUR 50,000.00 can be the fallback gross, EUR 50,000.01 cannot", async () => {
    const picked = (module: Adjudication, cents: number) => ({ total_gross: module.adjudicateTextAmounts(candidates(cents / 100), false).total_gross ?? null });
    const reach = await assertConstantBoundary("receipt_fallback_cap", edgeProbes<Adjudication>("fallback cents", [
      [5_000_000, 1, "inside", { total_gross: 50_000 }], [5_000_001, 1, "outside", { total_gross: null }],
    ], picked));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});

type Extraction = typeof import("../tools/receipt-extraction.js");
const layoutItem = (text: string, x: number, y: number, width: number) => ({ text, x, y, width, height: 12, pageNum: 1 });
const DATE = "2026-10-07";

describe("EV3 receipt extraction: EUR 0.02 trio tolerance", () => {
  // Non-taxed and 24 % lines; each probe moves one figure `cents` from agreement (amounts chosen float-clean).
  const proven = (text: string, fields: { total_net: number; total_vat: number; total_gross: number }) => (module: Extraction) =>
    ({ proven: module.detectMixedVatRates(text, { ...fields, invoice_date: DATE })?.proven ?? null });
  it("mixed_vat_subtotal / _net / _rated_vat: each breakdown sum within two cents proves it, three cents off does not", async () => {
    // 1.81 + 5.00 + VAT 1.20 = gross 8.01 (moved); the net follows the gross.
    const subtotal = await assertConstantBoundary("mixed_vat_subtotal", edgeProbes<Extraction>("gross cents", TRIO({ proven: true }, { proven: false }),
      (module, cents) => proven("Käibemaksuta 1,81\nKäibemaksuga 24% 5,00", { total_net: (681 + cents) / 100, total_vat: 1.2, total_gross: gross(cents) })(module)));
    // 3.01 + 5.00 = net 8.01 (moved), VAT 1.20, gross 9.21.
    const net = await assertConstantBoundary("mixed_vat_net", edgeProbes<Extraction>("net cents", TRIO({ proven: true }, { proven: false }),
      (module, cents) => proven("Käibemaksuta 3,01\nKäibemaksuga 24% 5,00", { total_net: (801 + cents) / 100, total_vat: 1.2, total_gross: 9.21 })(module)));
    // 24 % of 33.38 = 8.01 = VAT (moved); 1.00 non-taxed; the gross follows the VAT.
    const rated = await assertConstantBoundary("mixed_vat_rated_vat", edgeProbes<Extraction>("VAT cents", TRIO({ proven: true }, { proven: false }),
      (module, cents) => proven("Käibemaksuta 1,00\nKäibemaksuga 24% 33,38", { total_net: 34.38, total_vat: (801 + cents) / 100, total_gross: (3438 + 801 + cents) / 100 })(module)));
    for (const reach of [subtotal, net, rated]) expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  it("receipt_trio_consistency: final 6.46 + 1.55 against a gross two cents off is consistent, three cents off is trio_mismatch", async () => {
    const issues = (module: Extraction, cents: number) =>
      ({ trio_mismatch: module.amountConsistencyIssues({ total_net: 6.46, total_vat: 1.55, total_gross: gross(cents), invoice_date: DATE }).includes("trio_mismatch") });
    const reach = await assertConstantBoundary("receipt_trio_consistency", edgeProbes<Extraction>("gross cents", TRIO({ trio_mismatch: false }, { trio_mismatch: true }), issues));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });
});

describe("EV3 receipt extraction: a proven breakdown explains labelled nets within EUR 0.02", () => {
  // The receipt-mixed-vat-rates.test.ts layout with float-clean amounts: non-taxed 8.01 + 24 % 5.00 (VAT 1.20) = 14.21,
  // and a labelled net `cents` off the non-taxed subtotal.
  const issues = (module: Extraction, cents: number) => {
    const extracted = module.extractReceiptFieldsFromText([
      "Näidise tn 1 korteriühistu", "Reg. kood 80000000", "Arve nr M000000001", "Arve kuupäev 07.10.2026", "Maksetähtaeg 31.10.2026",
      `Netosumma ${gross(cents).toFixed(2).replace(".", ",")}`,
      "Arve koostas: Näidis Isik naidis@example.invalid                 Käibemaksuta          € 8,01",
      "Haldur: Teine Isik 6100000                                      Käibemaksuga 24%      € 5,00",
      "                                                               Käibemaks             € 1,20",
      "                                                               Arve summa            € 14,21",
    ].join("\n"), "arve.pdf");
    return { proven: extracted.mixed_vat_rates?.proven ?? null, issues: extracted.amount_consistency_issues ?? [] };
  };
  it("mixed_vat_explains_nets: Netosumma two cents from the 8.01 subtotal is explained, three cents off keeps the conflicts", async () => {
    const held = { proven: true, issues: ["explicit_trio_mismatch", "explicit_net_overridden", "vat_rate_implausible"] };
    const reach = await assertConstantBoundary("mixed_vat_explains_nets", edgeProbes<Extraction>("labelled net cents", TRIO({ proven: true, issues: [] }, held), issues));
    expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });
});

describe("EV3 receipt extraction: EUR 50,000 fallback cap", () => {
  const OVER = [[5_000_000, 1, "inside", { over_max: false }], [5_000_001, 1, "outside", { over_max: true }]] as const;
  const money = (cents: number) => `${Math.floor(cents / 100).toLocaleString("en").replace(/,/g, " ")},${String(cents % 100).padStart(2, "0")}`;
  it("receipt_text_labelled_over_max: Kokku 50 000,00 is a plain total, 50 000,01 holds as over the maximum", async () => {
    const flagged = (module: Extraction, cents: number) =>
      ({ over_max: module.extractReceiptFieldsFromText(["Näidis OÜ", `Kokku ${money(cents)} EUR`].join("\n"), "arve.pdf").labelled_amount_over_max === true });
    const reach = await assertConstantBoundary("receipt_text_labelled_over_max", edgeProbes<Extraction>("total cents", OVER, flagged));
    expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("receipt_layout_over_max_cell / _label_row_over_max: a layout Kokku cell of 50 000,00 is an amount, 50 000,01 holds", async () => {
    const flagged = (module: Extraction, cents: number) => ({ over_max: module.extractReceiptFieldsFromText(`Näidis OÜ\nKokku\n${money(cents)}`, "arve.pdf",
      { textItems: [layoutItem("Näidis OÜ", 52, 40, 60), layoutItem("Kokku", 52, 200, 40), layoutItem(money(cents), 300, 200, 50)] }).labelled_amount_over_max === true });
    const cell = await assertConstantBoundary("receipt_layout_over_max_cell", edgeProbes<Extraction>("cell cents", OVER, flagged));
    const row = await assertConstantBoundary("receipt_layout_label_row_over_max", edgeProbes<Extraction>("cell cents", OVER, flagged));
    for (const reach of [cell, row]) expect(pairs(reach)).toEqual(["positive single"]);
  });

  it("receipt_merge_text_gross_plausible: a disagreeing text gross of 50,000.00 replaces the layout gross, 50,000.01 does not", async () => {
    const merged = (module: Extraction, cents: number) => ({ total_gross: module.mergeLayoutAmounts({ total_gross: 10, provenance: [], extraction_notes: [] }, { total_gross: cents / 100, provenance: [], extraction_notes: [] }).total_gross });
    const reach = await assertConstantBoundary("receipt_merge_text_gross_plausible", edgeProbes<Extraction>("text gross cents", [
      [5_000_000, 1, "inside", { total_gross: 50_000 }], [5_000_001, 1, "outside", { total_gross: 10 }],
    ], merged));
    expect(pairs(reach)).toEqual(["positive single"]);
  });
});

// Production defect the EV3 probes revealed. Reported, not fixed: the test pins today's behaviour.
describe("EV3 reported defect (float comparison at the EUR 0.02 trio tolerance)", () => {
  it("DEFECT EV3-AMOUNT-TRIO-CENT: labelled amounts two cents apart conflict for many amounts, although the tolerance is EUR 0.02", async () => {
    const real = await import("../receipts/amount-adjudication.js");
    const mismatch = (net: number, vat: number, gross: number) =>
      real.explicitAmountConflictsOf({ net, vat, gross }, { net, vat, gross }, false).codes.includes("explicit_trio_mismatch");
    // |125.13 − 125.15| evaluates to 0.020000000000010232 > 0.02, so a two-cent difference conflicts; at EUR 8.01 it
    // does not. Over the amounts EUR 0.01–1,000.00, about 29 % of two-cent differences are judged above EUR 0.02.
    expect(mismatch(100, 25.13, 125.15)).toBe(true);
    expect(mismatch(6.46, 1.55, 8.03)).toBe(false);
  });
});
