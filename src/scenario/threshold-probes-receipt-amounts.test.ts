import { describe, expect, it } from "vitest";
import { immutableGrid } from "../__fixtures__/amount-grid.js";
import { sweepChunks } from "../__fixtures__/sweep-chunks.js";
import { assertConstantBoundary, edgeProbes, loadMutant } from "../__fixtures__/boundary-mutation.js";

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

// An adjudication input with no labelled gross: the gross falls back to the one unlabelled candidate.
const candidates = (fallback: number, net?: number, vat?: number): Parameters<Adjudication["adjudicateTextAmounts"]>[0] => ({
  totalNet: net, totalVat: vat, netMetadata: undefined, vatMetadata: undefined, netFromExplicitLine: net !== undefined, vatFromExplicitLine: vat !== undefined,
  vatFromNextLineOnly: false, explicitGrossCandidates: [], bestExplicitGrossCandidate: undefined,
  fallbackCandidates: [{ amount: fallback, lineIndex: 3, blocked_as_reference: false, has_currency_keyword: true, has_total_like_label: false, likely_year_amount: false, cardholder_currency_mismatch: false }],
  componentAmounts: [], netLabelAmounts: [], hasExplicitVatLine: vat !== undefined, zeroTotalStated: false, labelledAmountOverMax: false,
});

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

  // EUR 100.00 before VAT: 27 % is 27.00, plus 2 cents of slack.
  const vatOn100 = (module: Adjudication, cents: number) => ({ above: module.vatAboveAnyRateShare(cents / 100, (10_000 + cents) / 100) });
  const vatShareEdge = edgeProbes<Adjudication>("VAT cents on 100.00 net", [
    [2_702, 1, "inside", { above: false }], [2_703, 1, "outside", { above: true }],
  ], vatOn100);

  it("receipt_vat_rate_share_cap: with EUR 100.00 before VAT, a VAT of 27.02 (27 % + slack) is plausible, 27.03 is not", async () => {
    expect(pairs(await assertConstantBoundary("receipt_vat_rate_share_cap", vatShareEdge))).toEqual(["positive single"]);
  });

  it("receipt_vat_rate_share_slack: the same edge moves by one cent with the slack", async () => {
    expect(pairs(await assertConstantBoundary("receipt_vat_rate_share_slack", vatShareEdge))).toEqual(["positive single"]);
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

// Defect the EV3 probes revealed, fixed on the owner's decision (2026-12-16): every AMOUNT_TRIO_TOLERANCE
// comparison is decided in integer cents, so a two-cent difference is inside for every amount.
const TRIO_SITES = {
  receipt_explicit_trio_mismatch: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) {\n    codes.push",
  receipt_explicit_overridden: "!readAmountsWithinCents(finalValue, explicitValue, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  receipt_ocr_shift_final_trio: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))) return { explicit }",
  receipt_ocr_shift_confirming_amount: "readAmountsWithinCents(explicit[field]!, final[field]!, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  receipt_fallback_gross_labelled: "readAmountsWithinCents(roundMoney(explicitAmounts.net + explicitAmounts.vat), fallbackCandidate.amount, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  mixed_vat_subtotal: "readAmountsWithinCents(roundMoney(subtotal + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  mixed_vat_net: "readAmountsWithinCents(roundMoney(gross - vat), net, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  mixed_vat_rated_vat: "readAmountsWithinCents(roundMoney(onlyRated.net * onlyRated.rate / 100), vat, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  receipt_trio_consistency: "!readAmountsWithinCents(roundMoney(net + vat), gross, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
  mixed_vat_explains_nets: "readAmountsWithinCents(explained, candidate, Math.round(AMOUNT_TRIO_TOLERANCE * 100))",
} as const;
/** The comparison each site made before the fix (the float form), for the mutation checks. */
const FLOAT_FORMS: Record<keyof typeof TRIO_SITES, string> = {
  receipt_explicit_trio_mismatch: "Math.abs(roundMoney(net + vat) - gross) > AMOUNT_TRIO_TOLERANCE) {\n    codes.push",
  receipt_explicit_overridden: "Math.abs(finalValue - explicitValue) > AMOUNT_TRIO_TOLERANCE",
  receipt_ocr_shift_final_trio: "Math.abs(roundMoney(net + vat) - gross) > AMOUNT_TRIO_TOLERANCE) return { explicit }",
  receipt_ocr_shift_confirming_amount: "Math.abs(explicit[field]! - final[field]!) <= AMOUNT_TRIO_TOLERANCE",
  receipt_fallback_gross_labelled: "Math.abs(roundMoney(explicitAmounts.net + explicitAmounts.vat) - fallbackCandidate.amount) <= AMOUNT_TRIO_TOLERANCE",
  mixed_vat_subtotal: "Math.abs(roundMoney(subtotal + vat) - gross) <= AMOUNT_TRIO_TOLERANCE",
  mixed_vat_net: "Math.abs(roundMoney(gross - vat) - net) <= AMOUNT_TRIO_TOLERANCE",
  mixed_vat_rated_vat: "Math.abs(roundMoney(onlyRated.net * onlyRated.rate / 100) - vat) <= AMOUNT_TRIO_TOLERANCE",
  receipt_trio_consistency: "Math.abs(roundMoney(net + vat) - gross) > AMOUNT_TRIO_TOLERANCE",
  mixed_vat_explains_nets: "Math.abs(explained - candidate) <= AMOUNT_TRIO_TOLERANCE",
};
const SITE_MODULE = (site: keyof typeof TRIO_SITES) => site.startsWith("mixed_vat") || site === "receipt_trio_consistency" ? "tools/receipt-extraction.ts" : "receipts/amount-adjudication.ts";

const eur = (cents: number) => cents / 100;
const text = (cents: number) => eur(cents).toFixed(2).replace(".", ",");
/** Whole-cent grosses `from`..`to` cents, each split into net = 80 % (floored) and VAT = the rest. */
const trios = immutableGrid((count, from, to) => Array.from({ length: count }, (_, i) => {
  const gross = from + Math.floor(i * (to - from) / Math.max(1, count - 1));
  const net = Math.floor(gross * 0.8);
  return { gross, net, vat: gross - net };
}));
type Trio = ReturnType<typeof trios>[number];
type AnyModule = Adjudication & Extraction;
/** Per site: is the figure `offset` cents away still inside the EUR 0.02 tolerance? */
const INSIDE: Record<keyof typeof TRIO_SITES, (module: AnyModule, trio: Trio, offset: number) => boolean> = {
  receipt_explicit_trio_mismatch: (m, { net, vat, gross }, d) => {
    const explicit = { net: eur(net), vat: eur(vat), gross: eur(gross + d) };
    return !m.explicitAmountConflictsOf(explicit, explicit, false).codes.includes("explicit_trio_mismatch");
  },
  receipt_explicit_overridden: (m, { net, vat, gross }, d) =>
    !m.explicitAmountConflictsOf({ gross: eur(gross + d) }, { net: eur(net), vat: eur(vat), gross: eur(gross) }, false).codes.includes("explicit_gross_overridden"),
  receipt_ocr_shift_final_trio: (m, { net, vat, gross }, d) =>
    m.explicitAmountConflictsOf({ net: eur(net), vat: vat, gross: eur(gross + d) }, { net: eur(net), vat: eur(vat), gross: eur(gross + d) }, true).notes.length > 0,
  receipt_ocr_shift_confirming_amount: (m, { net, vat, gross }, d) =>
    m.explicitAmountConflictsOf({ net: eur(net), vat: vat, gross: eur(gross + d) }, { net: eur(net), vat: eur(vat), gross: eur(gross) }, true).notes.length > 0,
  receipt_fallback_gross_labelled: (m, { net, vat, gross }, d) =>
    (m.adjudicateTextAmounts(candidates(eur(gross + d), eur(net), eur(vat)), false) as { gross_unlabelled?: boolean }).gross_unlabelled !== true,
  // Mixed VAT: non-taxed `vat` cents (any amount) + 24 % of `net` (its VAT rounded); one figure moved `d` cents.
  mixed_vat_subtotal: (m, { net, vat: zero }, d) => {
    const rated = Math.round(net * 0.24);
    return m.detectMixedVatRates(`Käibemaksuta ${text(zero)}\nKäibemaksuga 24% ${text(net)}`,
      { total_net: eur(zero + net + d), total_vat: eur(rated), total_gross: eur(zero + net + rated + d), invoice_date: DATE })?.proven === true;
  },
  mixed_vat_net: (m, { net, vat: zero }, d) => {
    const rated = Math.round(net * 0.24);
    return m.detectMixedVatRates(`Käibemaksuta ${text(zero)}\nKäibemaksuga 24% ${text(net)}`,
      { total_net: eur(zero + net + d), total_vat: eur(rated), total_gross: eur(zero + net + rated), invoice_date: DATE })?.proven === true;
  },
  mixed_vat_rated_vat: (m, { net, vat: zero }, d) => {
    const rated = Math.round(net * 0.24);
    return m.detectMixedVatRates(`Käibemaksuta ${text(zero)}\nKäibemaksuga 24% ${text(net)}`,
      { total_net: eur(zero + net), total_vat: eur(rated + d), total_gross: eur(zero + net + rated + d), invoice_date: DATE })?.proven === true;
  },
  receipt_trio_consistency: (m, { net, vat, gross }, d) =>
    !m.amountConsistencyIssues({ total_net: eur(net), total_vat: eur(vat), total_gross: eur(gross + d), invoice_date: DATE }).includes("trio_mismatch"),
  // The proven 24 % 5,00 + VAT 1,20 layout with a non-taxed subtotal of `gross` cents (EUR 10.00 or more, so no
  // Netosumma near it is near the 5,00 line) and a Netosumma `d` cents off it.
  mixed_vat_explains_nets: (m, { gross: zero }, d) => {
    const extracted = m.extractReceiptFieldsFromText([
      "Näidise tn 1 korteriühistu", "Reg. kood 80000000", "Arve nr M000000001", "Arve kuupäev 07.10.2026", "Maksetähtaeg 31.10.2026",
      `Netosumma ${text(zero + d)}`,
      `Arve koostas: Näidis Isik naidis@example.invalid                 Käibemaksuta          € ${text(zero)}`,
      "Haldur: Teine Isik 6100000                                      Käibemaksuga 24%      € 5,00",
      "                                                               Käibemaks             € 1,20",
      `                                                               Arve summa            € ${text(zero + 620)}`,
    ].join("\n"), "arve.pdf");
    return extracted.mixed_vat_rates?.proven === true && (extracted.amount_consistency_issues ?? []).length === 0;
  },
};
/** Sweep size per site: ~100k for the pure adjudication functions, fewer where each case parses a document. */
const SWEEP: Record<keyof typeof TRIO_SITES, number> = {
  receipt_explicit_trio_mismatch: 99_998, receipt_explicit_overridden: 99_998, receipt_ocr_shift_final_trio: 99_998,
  receipt_ocr_shift_confirming_amount: 99_998, receipt_fallback_gross_labelled: 99_998, receipt_trio_consistency: 99_998,
  mixed_vat_subtotal: 20_000, mixed_vat_net: 20_000, mixed_vat_rated_vat: 20_000, mixed_vat_explains_nets: 2_000,
};
const SITE_NAMES = Object.keys(TRIO_SITES) as Array<keyof typeof TRIO_SITES>;
const sweepCases = (site: keyof typeof TRIO_SITES) =>
  site === "mixed_vat_explains_nets" ? trios(SWEEP[site], 1_000, 99_000) : trios(SWEEP[site], 3, 100_000);
const misjudged = (module: AnyModule, site: keyof typeof TRIO_SITES, cases: readonly Trio[], limit = Infinity) => {
  const wrong: string[] = [];
  for (const trio of cases) {
    for (const d of [2, -2]) if (!INSIDE[site](module, trio, d)) wrong.push(`${trio.gross} ${d}`);
    for (const d of [3, -3]) if (INSIDE[site](module, trio, d)) wrong.push(`${trio.gross} ${d}`);
    if (wrong.length >= limit) break;
  }
  return wrong;
};
const moduleFor = async (site: keyof typeof TRIO_SITES) => await import(SITE_MODULE(site) === "tools/receipt-extraction.ts" ? "../tools/receipt-extraction.js" : "../receipts/amount-adjudication.js") as AnyModule;

describe("EV3-AMOUNT-TRIO-CENT fixed: the EUR 0.02 trio tolerance in integer cents", () => {
  it("two cents apart agree and three cents apart conflict at EUR 125.13 / 125.15 as at EUR 8.01", async () => {
    const real = await import("../receipts/amount-adjudication.js");
    const mismatch = (net: number, vat: number, gross: number) =>
      real.explicitAmountConflictsOf({ net, vat, gross }, { net, vat, gross }, false).codes.includes("explicit_trio_mismatch");
    expect([mismatch(100, 25.13, 125.15), mismatch(100, 25.13, 125.11), mismatch(6.46, 1.55, 8.03)]).toEqual([false, false, false]);
    expect([mismatch(100, 25.13, 125.16), mismatch(100, 25.13, 125.1), mismatch(6.46, 1.55, 8.04)]).toEqual([true, true, true]);
  });

  it("receipt_explicit_trio_mismatch / receipt_trio_consistency: probed at EUR 125.13 (100.00 + 25.13), an amount that conflicted at two cents before", async () => {
    const at = (cents: number) => (12513 + cents) / 100;
    const explicit = await assertConstantBoundary("receipt_explicit_trio_mismatch", edgeProbes<Adjudication>("labelled gross cents off 125.13", TRIO({ trio_mismatch: false }, { trio_mismatch: true }),
      (module, cents) => ({ trio_mismatch: module.explicitAmountConflictsOf({ net: 100, vat: 25.13, gross: at(cents) }, { net: 100, vat: 25.13, gross: at(cents) }, false).codes.includes("explicit_trio_mismatch") })));
    const final = await assertConstantBoundary("receipt_trio_consistency", edgeProbes<Extraction>("gross cents off 125.13", TRIO({ trio_mismatch: false }, { trio_mismatch: true }),
      (module, cents) => ({ trio_mismatch: module.amountConsistencyIssues({ total_net: 100, total_vat: 25.13, total_gross: at(cents), invoice_date: DATE }).includes("trio_mismatch") })));
    for (const reach of [explicit, final]) expect(pairs(reach)).toEqual(["negative single", "positive single"]);
  });

  for (const site of SITE_NAMES) {
    const cases = sweepCases(site);
    const size = site === "mixed_vat_explains_nets" ? 250 : SWEEP[site];
    it.each(sweepChunks(cases, size))(`${site}: two cents inside, three cents outside [$start, $end)`, async ({ values }) => {
      expect(misjudged(await moduleFor(site), site, values)).toEqual([]);
    });

    it(`${site}: the sweep kills the float comparison it replaced`, async () => {
      const reverted = await loadMutant<AnyModule>(SITE_MODULE(site), TRIO_SITES[site], FLOAT_FORMS[site]);
      expect(misjudged(reverted, site, cases, 1).length).toBeGreaterThan(0);
    });
  }
});
