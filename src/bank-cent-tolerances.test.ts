import { describe, expect, it } from "vitest";
import { loadMutant } from "./__fixtures__/boundary-mutation.js";
import { extractTrades } from "./lightyear/trade-extraction.js";
import type { AccountStatementRow } from "./lightyear/csv.js";
import type { PurchaseInvoice, Transaction } from "./types/api.js";

type EurProof = typeof import("./banking/eur-amount-proof.js");
type TransferProof = typeof import("./banking/reconciliation/confirmed-transfer-proof.js");
type InboxMatching = typeof import("./tools/receipt-inbox-matching.js");
type CurrencyCheck = typeof import("./currency-equivalent-check.js");
type TradeProjection = typeof import("./lightyear/trade-projection.js");

// Owner decision 2026-12-16 (EV3 float-edge sweep, class (a)): bank, receipt-inbox and Lightyear amount
// comparisons with a literal cent bound. Whole-cent comparisons are decided in integer cents
// (readAmountsWithinCents); a bound over a value finer than a cent (an FX conversion, a converted fee) is
// decided exactly on the unrounded decimals (Astra EV3 P3/P5). Each site is swept over whole-cent amounts EUR 0.03–1,000.00
// (99,998) at the bound (inside) and one cent past it (outside), and a copy with the site's old float
// comparison put back must misjudge a swept amount.

const eur = (cents: number) => cents / 100;
const AMOUNTS = Array.from({ length: 99_998 }, (_, i) => i + 3);

interface Site<M> {
  readonly module: string;
  readonly site: string;
  readonly float: string;
  readonly inside: readonly number[];
  readonly outside: readonly number[];
  readonly amounts?: readonly number[];
  readonly decide: (module: M, cents: number, offset: number) => boolean;
}

async function sweep<M>(name: string, site: Site<M>) {
  const misjudged = (module: M, limit = Infinity) => {
    const wrong: string[] = [];
    for (const cents of site.amounts ?? AMOUNTS) {
      for (const d of site.inside) if (!site.decide(module, cents, d)) wrong.push(`${cents} in ${d}`);
      for (const d of site.outside) if (site.decide(module, cents, d)) wrong.push(`${cents} out ${d}`);
      if (wrong.length >= limit) break;
    }
    return wrong.slice(0, 10);
  };
  const real = await import(`./${site.module.replace(/\.ts$/, ".js")}`) as M;
  expect(misjudged(real), `${name}: real module`).toEqual([]);
  const reverted = await loadMutant<M>(site.module, site.site, site.float);
  expect(misjudged(reverted, 1).length, `${name}: the float comparison put back`).toBeGreaterThan(0);
}

describe("bank and inbox amount tolerances in integer cents", () => {
  it("positiveEurAmount: a EUR row's nominal and base one cent apart agree, two cents apart conflict", async () => {
    await sweep<EurProof>("eur_nominal_base", {
      module: "banking/eur-amount-proof.ts", inside: [1, -1], outside: [2, -2],
      site: "!readAmountsWithinCents(nominal,base,1)", float: "Math.abs(nominal-base)>.01",
      decide: (m, cents, d) => m.positiveEurAmount({ amount: eur(cents + 100), base_amount: eur(cents + 100 + d), cl_currencies_id: "EUR" }).ok,
    });
  });

  it("positiveEurAmount: nominal / rate one cent from the base agrees, two cents conflict (exact cross-multiplication)", async () => {
    // USD at rate 2: nominal = 2 × (base ± d), so nominal / rate is exactly d cents from the base.
    await sweep<EurProof>("nominal_rate_base", {
      module: "banking/eur-amount-proof.ts", inside: [1, -1], outside: [2, -2],
      site: "!nominalRateAgreesWithBase(nominal,rate,value)", float: "Math.abs(nominal/rate-value)>.01",
      decide: (m, cents, d) => m.positiveEurAmount({ amount: eur(2 * (cents + 100 + d)), currency_rate: 2, base_amount: eur(cents + 100), cl_currencies_id: "USD" }).ok,
    });
  });

  it("confirmedDistributionEvidence: a confirmed row one cent from the reviewed amount agrees, two cents conflict", async () => {
    await sweep<TransferProof>("confirmed_transfer_amount", {
      module: "banking/reconciliation/confirmed-transfer-proof.ts", inside: [1, -1], outside: [2, -2],
      site: "!readAmountsWithinCents(row.amount_eur, approved.amount_eur, 1)", float: "Math.abs(row.amount_eur - approved.amount_eur) > .01",
      decide: (m, cents, d) => m.confirmedDistributionEvidence(
        { id: 1, cl_currencies_id: "EUR", items: [{ relation_table: "accounts", accounts_id: 1360, amount: eur(cents + 100 + d) }] } as unknown as Transaction,
        [{ related_table: "accounts", related_id: 1360, amount: eur(cents + 100) }]).ok,
    });
  });

  it("findDuplicateInvoices: a same-day unnumbered invoice of the same gross to the cent is a duplicate, a cent off is not", async () => {
    await sweep<InboxMatching>("inbox_same_day_gross", {
      module: "tools/receipt-inbox-matching.ts", inside: [0], outside: [1, -1],
      site: "readAmountsWithinCents(invoice.gross_price ?? 0, grossPrice, 0) &&", float: "Math.abs((invoice.gross_price ?? 0) - grossPrice) < 0.01 &&",
      decide: (m, cents, d) => m.findDuplicateInvoices([{ id: 9, clients_id: 7, number: "", create_date: "2026-10-07", gross_price: eur(cents + d), cl_currencies_id: "EUR" } as PurchaseInvoice],
        7, "A-1", "2026-10-07", eur(cents)).some(match => match.reason === "supplier_amount_date"),
    });
  });

  // Astra high A5: with no payment equal to the cent, one within EUR 0.02 still supports the figure.
  it("paymentCurrencySignal: a payment within two cents of the document's EUR figure supports EUR, three cents off does not", async () => {
    await sweep<CurrencyCheck>("currency_equivalent_figure", {
      module: "currency-equivalent-check.ts", inside: [0, 1, -1, 2, -2], outside: [3, -3],
      site: "readAmountsWithinCents(Math.abs(amount), figure, toleranceCents)", float: "Math.abs(Math.abs(amount) - figure) <= toleranceCents / 100",
      decide: (m, cents, d) => m.paymentCurrencySignal(
        [{ id: 5, amount: eur(cents + d), cl_currencies_id: "EUR", clients_id: 7, date: "2026-10-07" } as Transaction],
        { foreign_currency: "USD" } as never, { eur: eur(cents) }, { clientId: 7, invoiceDate: "2026-10-07" } as never)?.suggested_currency === "EUR",
    });
  });

  it("matchSellsToCapitalGains: EUR proceeds one cent off the consideration are an exact match, two cents off an inexact one (warned)", async () => {
    // A EUR sell of one share; the gains row's proceeds are `d` cents off. Amounts from EUR 30.00, where the
    // 0.1 % proceeds tolerance still covers two cents, so both sides match and only the warning differs.
    const statement = (cents: number): AccountStatementRow[] => [{
      row_index: 0, date: "13/07/2026 13:41:07", reference: "OR-EURSELL01", ticker: "TICK", isin: "EE0000000001", type: "Sell",
      quantity: 1, ccy: "EUR", price_per_share: eur(cents), gross_amount: eur(cents), fx_rate: 0, fee: 0, net_amount: eur(cents), tax_amount: 0,
    }];
    const trades = new Map<number, ReturnType<typeof extractTrades>["trades"]>();
    await sweep<TradeProjection>("lightyear_exact_proceeds", {
      module: "lightyear/trade-projection.ts", inside: [1, -1], outside: [2, -2],
      amounts: Array.from({ length: 20_000 }, (_, i) => 3_000 + Math.floor(i * 97_000 / 19_999)),
      site: "withinStrictTwoCents(gain.proceeds_eur, consideration)", float: "Math.abs(gain.proceeds_eur - consideration) < 0.02",
      decide: (m, cents, d) => {
        if (!trades.has(cents)) trades.set(cents, extractTrades(statement(cents)).trades);
        const warnings: string[] = [];
        const matched = m.matchSellsToCapitalGains(trades.get(cents)!, [{
          date: "13/07/2026 13:41:07", ticker: "TICK", name: "Tick", isin: "EE0000000001", country: "Estonia",
          fees_eur: 0, quantity: 1, cost_basis_eur: 1, proceeds_eur: eur(cents + d), capital_gains_eur: eur(cents + d) - 1,
        }], warnings);
        if (!matched.has("OR-EURSELL01")) throw new Error(`no match at ${cents} ${d}`);
        return !warnings.some(warning => warning.startsWith("Inexact gains report match"));
      },
    });
  });
});
