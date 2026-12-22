import { describe, expect, it, vi } from "vitest";
import { immutableGrid } from "./__fixtures__/amount-grid.js";
import { loadMutant } from "./__fixtures__/boundary-mutation.js";
import type { Transaction } from "./types/api.js";

type Adjudication = typeof import("./receipts/amount-adjudication.js");
type Extraction = typeof import("./tools/receipt-extraction.js");
type Validation = typeof import("./documents/invoice-validation.js");
type Modules = Adjudication & Extraction & Validation;

// Owner decision 2026-12-16 (EV3 sweep, class (a) beyond the pinned trio sites): the receipt and invoice
// amount comparisons with a literal cent tolerance are decided in integer cents (readAmountsWithinCents),
// so a difference exactly at the tolerance is judged the same for every amount. Each site is swept over
// whole-cent amounts at the tolerance (inside) and one cent past it (outside), and a copy with the
// site's float comparison put back must misjudge some swept amount.

const eur = (cents: number) => cents / 100;
const text = (cents: number) => eur(cents).toFixed(2).replace(".", ",");
const DATE = "2026-10-07";
/**
 * `count` net amounts (cents) spread over `from`..`to` (default EUR 5.00–800.00, grosses up to EUR 992.00), each
 * with its 24 % VAT (rounded) and gross. From EUR 5.00 the VAT is at least EUR 1.20, so no offset makes a figure
 * zero or two figures equal (below that the triple and VAT readings are ambiguous for other reasons).
 */
const nets = immutableGrid((count, from, to) => Array.from({ length: count }, (_, i) => {
  const net = from + Math.floor(i * (to - from) / Math.max(1, count - 1));
  const vat = Math.round(net * 24 / 100);
  return { net, vat, gross: net + vat };
}));
type Trio = ReturnType<typeof nets>[number];

const candidates = (fallback: number, net?: number, vat?: number, componentAmounts: number[] = []): Parameters<Adjudication["adjudicateTextAmounts"]>[0] => ({
  totalNet: net, totalVat: vat, netMetadata: undefined, vatMetadata: undefined, netFromExplicitLine: net !== undefined, vatFromExplicitLine: vat !== undefined,
  vatFromNextLineOnly: false, explicitGrossCandidates: [], bestExplicitGrossCandidate: undefined,
  fallbackCandidates: [{ amount: fallback, lineIndex: 3, blocked_as_reference: false, has_currency_keyword: true, has_total_like_label: false, likely_year_amount: false, cardholder_currency_mismatch: false }],
  componentAmounts, netLabelAmounts: [], hasExplicitVatLine: vat !== undefined, zeroTotalStated: false, labelledAmountOverMax: false,
});
const cell = (amount: number) => ({ amount, item: { text: "", x: 0, y: 0, width: 1, height: 1, pageNum: 1 }, row: {}, columnIndex: 0, centerX: 0 });
const amounts = (fields: Record<string, number | boolean>) => ({ ...fields, provenance: [], extraction_notes: [] }) as never;

interface Site {
  readonly module: "receipts/amount-adjudication.ts" | "tools/receipt-extraction.ts" | "documents/invoice-validation.ts";
  /** The comparison as it is now (once in the module) and as it was (floats). */
  readonly site: string;
  readonly float: string;
  /** Offsets in cents at the tolerance (inside) and one cent past it (outside). */
  readonly inside: readonly number[];
  readonly outside: readonly number[];
  readonly count: number;
  readonly decide: (module: Modules, trio: Trio, offset: number) => boolean;
}

const SITES: Record<string, Site> = {
  adjudication_trio_rederives_net: {
    module: "receipts/amount-adjudication.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(roundMoney(totalNet + totalVat), totalGross, 2)",
    float: "Math.abs(roundMoney(totalNet + totalVat) - totalGross) > 0.02",
    decide: (m, { net, vat, gross }, d) => m.adjudicateTextAmounts(candidates(eur(gross + d), eur(net), eur(vat)), false).total_net === eur(net),
  },
  adjudication_component_sum: {
    module: "receipts/amount-adjudication.ts", count: 99_998, inside: [1, -1], outside: [2, -2],
    site: "readAmountsWithinCents(componentSum, totalGross, 1)", float: "Math.abs(componentSum - totalGross) < 0.02",
    decide: (m, { net, vat, gross }, d) => m.adjudicateTextAmounts(candidates(eur(gross + d), undefined, undefined, [eur(net), eur(vat)]), false).total_vat === 0,
  },
  extraction_unique_triple: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [1, -1], outside: [2, -2],
    site: "readAmountsWithinCents(roundMoney(a + b), sum, 1)", float: "Math.abs(roundMoney(a + b) - sum) <= 0.01",
    decide: (m, { net, vat, gross }, d) => m.uniqueAmountTriple([eur(net), eur(vat), eur(gross + d)]) !== undefined,
  },
  extraction_triple_vat_second: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [1, -1], outside: [2, -2],
    site: "readAmountsWithinCents(roundMoney(a * rates[0]! / 100), b, 1)", float: "Math.abs(roundMoney(a * rates[0]! / 100) - b) <= 0.01",
    decide: (m, { net, vat }, d) => m.vatOfAmountTriple([eur(net), eur(vat + d), eur(net + vat + d)], "KM 24%") === eur(vat + d),
  },
  extraction_triple_vat_first: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [1, -1], outside: [2, -2],
    site: "readAmountsWithinCents(roundMoney(b * rates[0]! / 100), a, 1)", float: "Math.abs(roundMoney(b * rates[0]! / 100) - a) <= 0.01",
    decide: (m, { net, vat }, d) => m.vatOfAmountTriple([eur(vat + d), eur(net), eur(net + vat + d)], "KM 24%") === eur(vat + d),
  },
  extraction_layout_rederives_net: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(roundMoney(totalNet + totalVat), totalGross, 2)\n",
    float: "Math.abs(roundMoney(totalNet + totalVat) - totalGross) > 0.02\n",
    decide: (m, { net, vat, gross }, d) => m.reconcileLayoutAmounts(new Map([["total_gross", cell(eur(gross + d))], ["total_net", cell(eur(net))], ["total_vat", cell(eur(vat))]]) as never, false)?.total_net === eur(net),
  },
  extraction_merge_gross: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(layoutAmounts.total_gross, textAmounts.total_gross, 2)", float: "Math.abs(layoutAmounts.total_gross - textAmounts.total_gross) > 0.02",
    decide: (m, { gross }, d) => m.mergeLayoutAmounts(amounts({ total_gross: eur(gross) }), amounts({ total_gross: eur(gross + d) })).total_gross === eur(gross),
  },
  extraction_merge_vat: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(totalVat, textAmounts.total_vat, 2)", float: "Math.abs(totalVat - textAmounts.total_vat) > 0.02",
    decide: (m, { net, vat, gross }, d) => m.mergeLayoutAmounts(amounts({ total_gross: eur(gross), total_net: eur(net), total_vat: eur(vat) }),
      amounts({ total_vat: eur(vat + d), vat_explicit: true })).total_vat === eur(vat),
  },
  extraction_merge_trio: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "readAmountsWithinCents(roundMoney(totalNet + totalVat), totalGross, 2);", float: "Math.abs(roundMoney(totalNet + totalVat) - totalGross) <= 0.02;",
    decide: (m, { net, vat, gross }, d) => m.mergeLayoutAmounts(amounts({ total_gross: eur(gross + d), total_net: eur(net), total_vat: eur(vat) }), amounts({})).total_net === eur(net),
  },
  extraction_total_row_triple: {
    module: "tools/receipt-extraction.ts", count: 20_000, inside: [1, -1], outside: [2, -2],
    site: "!readAmountsWithinCents(totalRow.sum, gross, 1)", float: "Math.abs(totalRow.sum - gross) > 0.01",
    decide: (m, { net, vat, gross }, d) => m.withTotalRowTripleNetVat(amounts({ total_gross: eur(gross + d) }),
      `Näidis OÜ\nKokku ${text(net)} ${text(vat)} ${text(gross)}`, DATE, "EE100000007").total_net === eur(net),
  },
  extraction_score_exact: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [0], outside: [1, -1],
    site: "canCompareNominalAmounts && readAmountsWithinCents(txAmount, invoiceAmount, 0)", float: "canCompareNominalAmounts && Math.abs(txAmount - invoiceAmount) < 0.01",
    decide: (m, { gross }, d) => m.scoreTransactionToInvoice({ amount: eur(gross + d), cl_currencies_id: "EUR" } as Transaction, { gross_price: eur(gross), cl_currencies_id: "EUR" }).reasons.includes("exact_amount"),
  },
  extraction_score_exact_base: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [0], outside: [1, -1],
    site: "readAmountsWithinCents(txBaseAmount, invoiceBaseAmount, 0)", float: "Math.abs(txBaseAmount - invoiceBaseAmount) < 0.01",
    decide: (m, { gross }, d) => m.scoreTransactionToInvoice({ amount: 1, base_amount: eur(gross + d), cl_currencies_id: "USD" } as Transaction,
      { gross_price: 2, base_gross_price: eur(gross), cl_currencies_id: "EUR" }).reasons.includes("exact_base_amount"),
  },
  extraction_score_close: {
    module: "tools/receipt-extraction.ts", count: 99_998, inside: [100, -100], outside: [101, -101],
    site: "readAmountsWithinCents(txAmount, invoiceAmount, 100)", float: "Math.abs(txAmount - invoiceAmount) <= 1",
    decide: (m, { gross }, d) => m.scoreTransactionToInvoice({ amount: eur(gross + 200 + d), cl_currencies_id: "EUR" } as Transaction, { gross_price: eur(gross + 200), cl_currencies_id: "EUR" }).reasons.includes("close_amount"),
  },
  validation_trio: {
    module: "documents/invoice-validation.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(computedGross, total_gross, 2)", float: "diff > 0.02",
    decide: (m, { net, vat, gross }, d) => !m.validateInvoiceData({ total_net: eur(net), total_vat: eur(vat), total_gross: eur(gross + d), items: "[]" }).errors.some(error => error.startsWith("net (")),
  },
  validation_item_net: {
    module: "documents/invoice-validation.ts", count: 99_998, inside: [2, -2], outside: [3, -3],
    site: "!readAmountsWithinCents(itemNetSum, total_net, 2)", float: "netDiff > 0.02",
    decide: (m, { net, vat, gross }, d) => !m.validateInvoiceData({ total_net: eur(net + d), total_vat: eur(vat), total_gross: eur(gross + d),
      items: JSON.stringify([{ total_net_price: eur(net) }]) }).errors.some(error => error.startsWith("Item net sum")),
  },
  validation_item_vat: {
    module: "documents/invoice-validation.ts", count: 99_998, inside: [5, -5], outside: [6, -6],
    site: "!readAmountsWithinCents(computedItemVat, total_vat, 5)", float: "itemVatDiff > 0.05",
    decide: (m, { net, vat, gross }, d) => !m.validateInvoiceData({ total_net: eur(net), total_vat: eur(vat + d), total_gross: eur(gross + d),
      items: JSON.stringify([{ total_net_price: eur(net), vat_rate_dropdown: "24" }]) }).warnings.some(warning => warning.startsWith("Summed per-item VAT")),
  },
};

const load = async (module: Site["module"]) => await import(`./${module.replace(/\.ts$/, ".js")}`) as Modules;
const misjudged = (module: Modules, site: Site, limit = Infinity) => {
  const wrong: string[] = [];
  for (const trio of nets(site.count, 500, 80_000)) {
    for (const d of site.inside) if (!site.decide(module, trio, d)) wrong.push(`${trio.net} in ${d}`);
    for (const d of site.outside) if (site.decide(module, trio, d)) wrong.push(`${trio.net} out ${d}`);
    if (wrong.length >= limit) break;
  }
  return wrong.slice(0, 10);
};

// Up to 100,000 amounts per test: under a loaded machine the default 30 s is not enough.
vi.setConfig({ testTimeout: 120_000 });

describe("receipt and invoice amount tolerances in integer cents", () => {
  for (const [name, site] of Object.entries(SITES)) {
    it(`${name}: at the tolerance inside, one cent past it outside, for ${site.count} amounts`, async () => {
      expect(misjudged(await load(site.module), site)).toEqual([]);
    });

    it(`${name}: the sweep kills the float comparison it replaced`, async () => {
      const reverted = await loadMutant<Modules>(site.module, site.site, site.float);
      expect(misjudged(reverted, site, 1).length).toBeGreaterThan(0);
    });
  }

  it("snapVatRate: max(EUR 0.02, net × 0.0005) is decided exactly, for every net and VAT within four cents of 24 %", async () => {
    const real = await import("./tools/receipt-extraction.js");
    const reverted = await loadMutant<Extraction>("tools/receipt-extraction.ts",
      "  if (!readAmountsWithinCents(netAmount, netAmount, 0)",
      "  return rates.find(rate => Math.abs(netAmount * rate / 100 - vatAmount) <= Math.max(0.02, netAmount * 0.0005));\n  if (!readAmountsWithinCents(netAmount, netAmount, 0)");
    // The rule in exact integers: 20 × |net¢ × 24 − 100 × VAT¢| ≤ max(4000, net¢).
    const oracle = (net: number, vat: number) => 20 * Math.abs(net * 24 - 100 * vat) <= Math.max(4000, net);
    const wrong: string[] = [];
    let floatWrong = 0;
    for (let net = 1; net <= 100_000; net++) {
      const centre = Math.round(net * 24 / 100);
      for (let vat = centre - 4; vat <= centre + 4; vat++) {
        const expected = oracle(net, vat);
        if ((real.snapVatRate(eur(net), eur(vat), [24]) === 24) !== expected && wrong.length < 10) wrong.push(`${net} ${vat}`);
        if ((reverted.snapVatRate(eur(net), eur(vat), [24]) === 24) !== expected) floatWrong++;
      }
    }
    expect(wrong).toEqual([]);
    expect(floatWrong).toBeGreaterThan(0);
  });
});
