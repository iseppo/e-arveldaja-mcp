import { z } from "zod";
import { dayBefore } from "../financial-period.js";
import { isStrictDate } from "../strict-date.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { CostBasisError, CostBasisLedger, COST_METHOD_NAMES, costBasisSchema, type CostBasisSummary, type CostMethod } from "./cost-basis.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency } from "./fx.js";
import { extractTrades, lightyearFundingTickers } from "./trade-extraction.js";
import { computeTradesProjection } from "./trade-projection.js";

export const costComparisonSchema = z.object({
  to: costBasisSchema.shape.method.describe("The method considered instead of the current one."),
  through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Compare holdings at the end of this day, normally the last day of a financial year."),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).describe("The company's purchase fee treatment, as in book_lightyear_trades."),
  complete_history_confirmed: z.literal(true).describe("The statement starts before the account's first purchase and nothing is missing."),
  no_valuation_adjustments_confirmed: z.literal(true).describe("No split, transfer of securities, impairment, revaluation or other carrying amount change is booked outside this statement."),
}).strict();
type Options = z.infer<typeof costComparisonSchema>;
type Year = { from: string; to: string };
type FinancialYear = Year & { source: string };

/** Integer cents per method, and new minus current. */
function compared(cents: Record<CostMethod, number>, to: CostMethod) {
  const difference = to === "fifo" ? cents.fifo - cents.weighted_average : cents.weighted_average - cents.fifo;
  return { fifo_eur: cents.fifo / 100, weighted_average_eur: cents.weighted_average / 100, difference_eur: difference / 100 };
}

/** Run the booking engine over the whole statement with both methods. Anything it would hold refuses the comparison. */
export async function compareCostMethods(
  rows: AccountStatementRow[], period: Year | null, options: Options,
  financialYear: (date: string) => Promise<FinancialYear | undefined>,
) {
  const { to, through, reporting_method } = options;
  if (!period) throw new CostBasisError("Use the original account statement with its dates in the file name.");
  if (!isStrictDate(through) || through < period.from || through > period.to) {
    throw new CostBasisError(`The statement covers ${period.from} to ${period.to}. Choose a day within it.`);
  }
  // A row without a readable date stays in, so the ledger refuses it.
  const selected = rows.filter(row => !(isStrictDate(parseLightyearDate(row.date)) && parseLightyearDate(row.date) > through));
  const skip = KNOWN_CASH_EQUIVALENT_TICKERS;
  const fundingTickers = lightyearFundingTickers(skip);
  const as_of = dayBefore(period.from);
  const run = (method: CostMethod) => {
    const trades = extractTrades(selected, { fundingTickers }).trades.filter(t => !skip.has(t.ticker));
    if (!trades.length) throw new CostBasisError("The statement has no securities trades through this day.");
    const ledger = new CostBasisLedger({ method, as_of, reconciliation_id: "COMPARISON", lots: [],
      complete_statement_confirmed: true, balances_and_fees_reconciled: true }, { from: period.from, to: through }, selected, skip);
    const first = [...trades].sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime))[0]!;
    if (first.type === "Sell") throw new CostBasisError(`The history starts with a sale (${first.date}), so earlier purchases are missing. Use a statement from the first purchase.`);
    const held = trades.find(t => t.pool || t.fx_review_reason);
    if (held) {
      throw new CostBasisError(`The statement alone does not give the EUR amount of the ${held.type === "Buy" ? "purchase" : "sale"} on ${held.date}. ` +
        (held.pool ? "It was settled with foreign currency kept at Lightyear. The comparison is not available for such trades. Ask the accountant about the effect of a change." : held.fx_review_reason!.message));
    }
    // The extractor pairs a purchase with the conversion's gross amount. Here every cent must have come from it.
    const uncovered = trades.find(t => t.type === "Buy" && normalizedCurrency(t.ccy) !== "EUR" && !selected.some(row => t.conversion_row_indexes.includes(row.row_index) &&
      normalizedCurrency(row.ccy) === normalizedCurrency(t.ccy) && moneyToSafeCents(row.net_amount) === moneyToSafeCents(t.gross_amount_ccy)));
    if (uncovered) {
      throw new CostBasisError(`The statement alone does not give the EUR amount of the purchase on ${uncovered.date}. Its currency conversion after the fee does not equal the amount paid, ` +
        "so foreign currency kept at Lightyear was also used or left over. The comparison is not available for such trades. Ask the accountant about the effect of a change.");
    }
    return computeTradesProjection({
      trades, ledger, reporting_method, gainsMap: new Map(), existingRefs: new Set(), seedWarnings: [], gainsRows: null,
      // Postings are discarded. Only carrying amounts and results are read.
      investment_account: 1, broker_account: 2, gainAccount: 3, lossAccount: 4, feeAccount: 5,
    });
  };
  const result = { fifo: run("fifo"), weighted_average: run("weighted_average") };
  const methods = ["fifo", "weighted_average"] as const;

  const carrying = new Map<string, Record<CostMethod, number>>();
  const total = { fifo: 0, weighted_average: 0 };
  const lots = {} as Record<CostMethod, CostBasisSummary["closing_lots"]>;
  const years: Array<FinancialYear & { gains: Record<CostMethod, number> }> = [];
  for (const method of methods) {
    lots[method] = result[method].cost_basis!.closing_lots;
    for (const lot of lots[method]) {
      const row = carrying.get(lot.isin) ?? { fifo: 0, weighted_average: 0 };
      row[method] += lot.carrying_cents;
      total[method] += lot.carrying_cents;
      carrying.set(lot.isin, row);
    }
    for (const command of result[method].commands) {
      if (command.tradeType !== "Sell") continue;
      let year = years.find(y => y.from <= command.date && command.date <= y.to);
      if (!year) {
        const found = await financialYear(command.date);
        if (!found) throw new CostBasisError(`The books do not show which financial year ${command.date} belongs to. Close that year with e-arveldaja's annual report first.`);
        years.push(year = { ...found, gains: { fifo: 0, weighted_average: 0 } });
      }
      year.gains[method] += Math.round(command.resultRow.gain_loss! * 100);
    }
  }
  years.sort((a, b) => a.from.localeCompare(b.from));

  const from: CostMethod = to === "fifo" ? "weighted_average" : "fifo";
  const difference = total[to] - total[from];
  const last = await financialYear(through);
  const atYearEnd = last?.to === through;
  const lastYear = years.find(y => y.to === through)?.gains;
  const comparatives = lastYear ? lastYear[to] - lastYear[from] : 0;
  const fairValue = reporting_method === "efs_fair_value";
  return {
    from, to, through, reporting_method,
    difference_direction: `${COST_METHOD_NAMES[to]} minus ${COST_METHOD_NAMES[from]}`,
    carrying_amounts: [...carrying].sort(([a], [b]) => a.localeCompare(b)).map(([isin, cents]) => ({ isin, ...compared(cents, to) })),
    total_carrying_amount: compared(total, to),
    realised_gain_by_financial_year: years.map(({ from, to: end, gains }) => ({ from, to: end, ...compared(gains, to) })),
    closing_lots: lots,
    /** The financial year containing `through`, null when the books do not show it. */
    financial_year: last ?? null,
    ...(atYearEnd && !fairValue && difference ? { suggested_adjusting_entry: {
      information_only: true as const,
      lines: [
        { side: difference > 0 ? "D" as const : "C" as const, account: "investment account", amount_eur: Math.abs(difference) / 100 },
        { side: difference > 0 ? "C" as const : "D" as const, account: "retained earnings (opening balance of the new financial year)", amount_eur: Math.abs(difference) / 100 },
      ],
      of_which_comparative_year_result_eur: comparatives / 100,
      of_which_earlier_years_eur: (difference - comparatives) / 100,
    } } : {}),
    note: "Read-only comparison. Nothing was created and booked sales stay as they are. For equities measured at fair value the total carrying amount at year end does not depend on the method: only the split between realised gains and value changes differs. " +
      (!last ? `The books do not show which financial year ${through} belongs to, so no adjusting entry is suggested. Close the previous financial year with e-arveldaja's annual report first. `
        : atYearEnd ? "" : `${through} is not the last day of a financial year in the books, so no adjusting entry is suggested. The method can change only at the start of a financial year. `) +
      ([last, ...years].some(y => y?.source === "calendar") ? "The books name no other financial year, so the calendar year is assumed. Confirm it with the owner. " : "") +
      "Any correction, the comparative figures and the notes are for the owner and the accountant to decide (RTJ 1 p 69-73).",
  };
}
