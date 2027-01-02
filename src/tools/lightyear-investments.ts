import { resolveFrozenFxOutcomes } from "../fx/ecb-rates.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiContext } from "./crud-tools.js";
import { DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT } from "../accounting-defaults.js";
import {
  describeAccountingRuleScope, getLightyearBookingFrequencyHistory, saveLightyearBookingFrequency, type LightyearBookingFrequencyEntry, type SaveLightyearBookingFrequencyResult,
} from "../accounting-rules.js";
import { mutate, readOnly } from "../annotations.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { roundMoney } from "../money.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { toolError } from "../tool-error.js";
import { factsOf, openWritesText } from "../lightyear/account-facts.js";
import { CostBasisError, COST_METHOD_NAMES } from "../lightyear/cost-basis.js";
import { compareCostMethods, costComparisonSchema } from "../lightyear/cost-comparison.js";
import { parseAccountStatement, parseCapitalGains, parseLightyearDate, type AccountStatementRow } from "../lightyear/csv.js";
import { extractDistributions, isBookableDistribution, sumBookableDistributionGrossEur } from "../lightyear/distribution-extraction.js";
import { fxReason, MAX_UNAMBIGUOUS_MONEY_CENTS, moneyToSafeCents, normalizedCurrency, type FxReviewReason } from "../lightyear/fx.js";
import { isPosting } from "../lightyear/journal-evidence.js";
import { activityHelp, activitySchema, wholeHistory } from "../lightyear/mcp-activity.js";
import { claimOf, coveredAccounts, isUnchanged, legacyNumber } from "../lightyear/numbers.js";
import { rowName } from "../lightyear/start.js";
import { reconcileHandledStatementCash } from "../lightyear/statement-cash.js";
import { statementPool } from "../lightyear/statement-events.js";
import { classifyTradeIntrinsicReadiness, extractTrades, fxReviewWarning, quantityToSafeMicrounits, tradeFeeInEur, tradeReservedConversionRefs, type InvestmentTrade } from "../lightyear/trade-extraction.js";
import { usdRates, withEcbValues } from "../lightyear/trade-valuation.js";
import { gainsMethodFromFileName, lightyearAccountFromFileName, statementPeriodFromFileName } from "../lightyear/file-names.js";
import { resolveFinancialYearContaining } from "./annual-report.js";
import { registerLightyearDistributions } from "./lightyear-distributions.js";
import { registerLightyearFxRevaluation } from "./lightyear-fx-revaluation.js";
import { simulateMonth, simulateMonthSchema, simulateYearSchema } from "./lightyear-month-simulation.js";
import { onAccount } from "../lightyear/trade-planner.js";
import { mcpPayloadBytes, RESPONSE_BUDGETS } from "../response-budget.js";
import { renderPortfolioTicker, sandboxResultRow } from "./lightyear-payloads.js";
import { fileInputSource, LIGHTYEAR_ACCOUNT_RE, onceByName, outstanding, planErrorResult, readActivity, readCsvSnapshot, readSource, resolvedDimension, runOf, type LightyearToolDeps } from "./lightyear-support.js";
import { bookingFrequencyView, registerLightyearTrades } from "./lightyear-trades.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";

export type { LightyearToolDeps } from "./lightyear-support.js";
export type { LightyearDistributionsPayload, LightyearTradesPayload } from "./lightyear-payloads.js";
export type { LightyearFxRevaluationPayload } from "./lightyear-fx-revaluation.js";
export type { LightyearMonthSimulationPayload } from "./lightyear-month-simulation.js";

const statementScope = {
  summary_scope: "statement_only",
  ledger_eligibility: "requires_booking_preview",
  scope_note: "bookable_count counts rows with complete source amounts and EUR values. Cash reconciliation checks statement arithmetic. Run a booking preview to check the opening, existing entries and other holds.",
} as const;
export type LightyearStatementScope = typeof statementScope;

type PortfolioTradeBaseDto = {
  reference: string;
  ticker: string;
  isin: string;
  type: "Buy" | "Sell";
  date: string;
  quantity: number;
  currency: string;
  gross_amount: number;
};

type BookedBasisTradeDto = PortfolioTradeBaseDto & {
  status: "intrinsically_ready";
  eur_amount: number;
  trade_fee_eur: number;
};

type SkippedTradeDto = PortfolioTradeBaseDto & {
  status: "skipped";
  skip_reason: {
    code: "default_cash_equivalent";
    message: string;
  };
};

type ReviewRequiredTradeDto = PortfolioTradeBaseDto & {
  status: "review_required";
  review_reason: FxReviewReason;
};

const SAFE_PORTFOLIO_ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const SAFE_PORTFOLIO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_PORTFOLIO_CURRENCY_RE = /^[A-Z]{3}$/;

function renderPortfolioIsin(value: string): string {
  return value === "" || SAFE_PORTFOLIO_ISIN_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioDate(value: string): string {
  const match = SAFE_PORTFOLIO_DATE_RE.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month >= 1 && month <= 12 && day >= 1 && day <= monthDays[month - 1]!) return value;
  }
  return value === "" ? value : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioCurrency(value: string): string {
  return value === "" || SAFE_PORTFOLIO_CURRENCY_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioQuantity(value: number): number {
  const units = quantityToSafeMicrounits(value);
  return units === null ? value : units / 1_000_000;
}

function portfolioTradeBaseDto(trade: InvestmentTrade): PortfolioTradeBaseDto {
  return {
    reference: wrapUntrustedOcr(trade.reference) ?? "",
    ticker: renderPortfolioTicker(trade.ticker),
    isin: renderPortfolioIsin(trade.isin),
    type: trade.type,
    date: renderPortfolioDate(trade.date),
    quantity: renderPortfolioQuantity(trade.quantity),
    currency: renderPortfolioCurrency(trade.ccy),
    gross_amount: trade.gross_amount_ccy,
  };
}

function bookedBasisTradeDto(trade: InvestmentTrade, convertedTradeFee: number): BookedBasisTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "intrinsically_ready",
    eur_amount: trade.eur_amount,
    trade_fee_eur: convertedTradeFee,
  };
}

function skippedTradeDto(trade: InvestmentTrade): SkippedTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "skipped",
    skip_reason: {
      code: "default_cash_equivalent",
      message: "Default cash-equivalent instruments are excluded from the analytical WAC basis.",
    },
  };
}

function reviewRequiredTradeDto(trade: InvestmentTrade, reason: FxReviewReason): ReviewRequiredTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "review_required",
    review_reason: reason,
  };
}

async function frequencyJournals(api: ApiContext, account: string, broker: number, dimension: number | undefined, fromMonth: string, monthly: boolean) {
  const found = new Map<string, number[]>(), prefix = `LY:MONTH:${account}:`;
  const target = await resolvedDimension(api, broker, dimension), covered = coveredAccounts(await api.readonly.getAccounts());
  for (const row of await api.journals.listAll()) {
    if (row.is_deleted || typeof row.id !== "number") continue;
    const number = String(row.document_number ?? "").trim();
    if (monthly ? !/^(?:LY:)?(?:OR|CN)-/.test(number) || !(claimOf(number) || legacyNumber(number)) : !number.startsWith(prefix)) continue;
    const month = monthly ? row.effective_date?.slice(0, 7) ?? "" : number.slice(prefix.length, prefix.length + 7);
    if (month < fromMonth) continue;
    // A legacy or edited number alone cannot prove that the posting was always on another account.
    if (monthly) {
      const journal = row.postings?.length ? row : await api.journals.get(row.id);
      const assets = (journal.postings ?? []).filter(p => !p.is_deleted && covered(p.accounts_id));
      if (!number.startsWith("LY:") && !assets.some(p => p.accounts_id === broker)) continue;
      if (assets.length && !assets.some(p => isPosting(p, broker, target)) &&
        (assets.some(p => p.accounts_id === broker) || isUnchanged(journal, covered))) continue;
    }
    found.set(month, [...(found.get(month) ?? []), row.id]);
  }
  return found;
}

export function registerLightyearTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  deps: LightyearToolDeps = {},
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const frequencyStore = deps.bookingFrequency ?? { history: getLightyearBookingFrequencyHistory, save: saveLightyearBookingFrequency };
  const bundleRequirement = " Keeps its records with the company rules (with EARVELDAJA_RULES_FILE in a .data folder beside that file).";
  const context = { api, runtimeSafetyContext, deps, bundleRequirement };

  registerTool(server, "parse_lightyear_statement",
    "Review Lightyear MCP activity supplied by the host (a closed month or a from/through window) or an original statement CSV. A window includes individual late settlements. Set include_rows=true for details.",
    {
      mcp_activity: activitySchema.optional().describe("Alternative to files and date filters. Use original listActivity pages, never invented transactions."),
      file_path: z.string().optional().describe(`CSV only. ${INLINE_INPUT_LIMIT_NOTE} Provide file_path or file_ref. Omit both with mcp_activity.`),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      date_from: z.string().optional().describe("Only include entries from this date (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Only include entries up to this date (YYYY-MM-DD)"),
      include_rows: z.boolean().optional().describe("Include individual trade/distribution rows (default false — summary only)"),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Short Lightyear account code (e.g. EXAMPLE). Shows the company's booking frequency (bookable) and, with mcp_activity, period coverage. A CSV with its original file name carries it."),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Account Statement" },
    async ({ file_path, file_ref, mcp_activity, date_from, date_to, include_rows, lightyear_account }) => {
      const { activity, input: activityInput, activity_ref, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity);
      if (mcp_activity !== undefined && (!activity || [file_path,file_ref,date_from,date_to].some(x => x !== undefined))) {
        return toolError({ error: failure ? `${failure.reason} ${activityHelp}` : activityHelp, ...(failure ? { code: failure.code } : {}), hint: "Omit all files and date filters with mcp_activity." });
      }
      const source = await readSource({ runtimeSafetyContext, file: fileInputSource(file_path, file_ref), file_path, activity, input: activityInput, lightyear_account });
      if ("error" in source) return source.error;
      let rows = activity?.rows ?? source.rows;

      // Apply date filters
      if (date_from || date_to) {
        rows = rows.filter(r => {
          const d = parseLightyearDate(r.date);
          if (date_from && d < date_from) return false;
          if (date_to && d > date_to) return false;
          return true;
        });
      }
      const starts = source.account ? factsOf("start").filter(fact => fact.lightyear_account === source.account) : [];
      const target = starts.length === 1 ? starts[0] : undefined;
      const comparison = target && await runOf({ api, source, scope: target, answers: {}, ecb: deps.ecb }).catch(() => undefined);
      const run = comparison && !("error" in comparison) ? comparison : undefined;
      const fxOutcomes = { ...await usdRates(rows, deps.ecb), ...run?.rates };
      const extractedTrades = withEcbValues(extractTrades(rows), fxOutcomes);
      const trades = extractedTrades.trades;
      const fxWarnings = extractedTrades.warnings.map(warning => warning.text);
      const reserved = tradeReservedConversionRefs(rows, extractedTrades);
      const { ecbKeys } = extractDistributions(rows, reserved);
      const missing = [...ecbKeys].filter(key => !(key in fxOutcomes));
      const distributionExtraction = extractDistributions(rows, reserved, { fxOutcomes: { ...fxOutcomes, ...await resolveFrozenFxOutcomes(missing, deps.ecb) } });
      const distributions = distributionExtraction.distributions;
      const bookableTrades = trades.filter(t => !t.cash_equivalent);
      const cashEquivalentTrades = trades.filter(t => t.cash_equivalent);

      // Summarize deposits/withdrawals
      const deposits = rows.filter(r => r.type === "Deposit");
      const withdrawals = rows.filter(r => r.type === "Withdrawal");

      const exchanged = new Set(statementPool(rows).events.filter(event => event.role === "conversion_in" || event.role === "conversion_out").map(event => event.ref));
      // Find rows not handled by any extraction
      const handledRowIndexes = new Set<number>([
        ...bookableTrades.map(t => t.row_index),
        ...bookableTrades.flatMap(t => t.conversion_row_indexes),
        ...distributions.map(d => d.row_index),
        // Between EUR and USD: booked by book_lightyear_trades as movements of their own.
        ...rows.filter(row => exchanged.has(row.reference)).map(row => row.row_index),
        ...rows.filter(row => row.type === "Conversion" && distributionExtraction.consumedConversionRefs.has(row.reference)).map(row => row.row_index),
        ...deposits.map(r => r.row_index),
        ...withdrawals.map(r => r.row_index),
      ]);

      const ignoredRowIndexes = new Set<number>([
        ...cashEquivalentTrades.map(t => t.row_index),
        ...cashEquivalentTrades.flatMap(t => t.conversion_row_indexes),
      ]);

      // When cash-equivalent trades are intentionally excluded from booking, their
      // internal sweep activity should not trigger a false reconciliation error.
      const cashReconciliation = reconcileHandledStatementCash(rows, handledRowIndexes, ignoredRowIndexes);
      const unhandled = rows.filter(r => !handledRowIndexes.has(r.row_index) && !ignoredRowIndexes.has(r.row_index));
      const unhandledSuggestions = unhandled.map(r => {
        let suggestion = "Review manually";
        if (r.type === "Conversion") suggestion = "Conversion that no row of this statement explains, or without both of its legs. Compare it with Lightyear before booking so broker cash stays reconciled.";
        else if (r.type === "Reward") suggestion = `Platform reward — book via book_lightyear_distributions (defaults to ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT} Muud finantstulud).`;
        else if (r.type === "Interest") suggestion = "Interest income — book via book_lightyear_distributions.";
        else if (r.type === "Dividend" || r.type === "Distribution") suggestion = "Distribution — book via book_lightyear_distributions.";
        else if (r.type === "Buy" || r.type === "Sell") suggestion = `${r.type} of ${r.ticker} — missing conversion or unsupported trade flow. Check if intentional.`;
        return {
          date: parseLightyearDate(r.date),
          // Security: `reference` is the free-form CSV column an attacker can
          // control (parseCSV honours quoted embedded newlines), so it is
          // sandbox-wrapped before it reaches MCP output — same treatment as the
          // sibling parse_lightyear_capital_gains `name`. ticker/ccy are
          // structurally bounded tokens and are left raw.
          reference: wrapUntrustedOcr(r.reference),
          type: r.type,
          ticker: r.ticker || undefined,
          ccy: r.ccy,
          gross_amount: r.gross_amount,
          fee: r.fee,
          suggestion,
        };
      });

      // Check for unmatched FX trades
      const unmatchedFx = bookableTrades.filter(t => t.ccy !== "EUR" && t.eur_amount === 0);

      // Group trades by ticker
      const byTicker = new Map<string, InvestmentTrade[]>();
      for (const t of bookableTrades) {
        const list = byTicker.get(t.ticker) ?? [];
        list.push(t);
        byTicker.set(t.ticker, list);
      }
      const skippedCashEquivalentByTicker = new Map<string, InvestmentTrade[]>();
      for (const t of cashEquivalentTrades) {
        const list = skippedCashEquivalentByTicker.get(t.ticker) ?? [];
        list.push(t);
        skippedCashEquivalentByTicker.set(t.ticker, list);
      }

      const tradeFeesInEur = new Map<InvestmentTrade, number | null>();
      const unresolvedTradeFeeWarnings: string[] = [];
      for (const trade of bookableTrades) {
        const convertedFee = tradeFeeInEur(trade);
        tradeFeesInEur.set(trade, convertedFee);
        if (convertedFee === null && trade.fx_review_reason === null) {
          unresolvedTradeFeeWarnings.push(fxReviewWarning(
            trade.reference,
            fxReason("trade_fee_unresolved"),
            trade.conversion_ref ?? undefined,
          ));
        }
      }

      const summary: Record<string, { buys: number; sells: number; total_invested_eur: number; total_sold_eur: number }> = {};
      for (const [ticker, tickerTrades] of byTicker) {
        const buys = tickerTrades.filter(t => t.type === "Buy");
        const sells = tickerTrades.filter(t => t.type === "Sell");
        summary[ticker] = {
          buys: buys.length,
          sells: sells.length,
          // Analytical consideration only. Monthly cost-method journals can also capitalise fees.
          // the share consideration, with the trade fee taken back out of
          // `eur_amount` rather than added to it. An unresolved fee leaves the
          // figure fee-inclusive, which is the conservative direction and is
          // already flagged by `trade_fee_unresolved`.
          total_invested_eur: roundMoney(buys.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            return s + t.eur_amount - (convertedFee === null || convertedFee === undefined ? 0 : convertedFee);
          }, 0)),
          // Sells are stated on the same fee-exclusive consideration basis as the
          // buys above and as `lightyear_portfolio_summary`. `eur_amount` is not
          // one quantity across currencies: for a EUR sell it is the gross, which
          // IS the consideration, but for an FX sell it is the euros that arrived,
          // already net of both the trade fee and the FX fee — so both are added
          // back. Summing raw `eur_amount` here left this field on the old basis
          // while its three siblings moved, making the two tools disagree.
          total_sold_eur: roundMoney(sells.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            const tradeFee = convertedFee === null || convertedFee === undefined ? 0 : convertedFee;
            return s + (normalizedCurrency(t.ccy) === "EUR"
              ? t.eur_amount
              : t.eur_amount + t.fx_fee_eur + tradeFee);
          }, 0)),
        };
      }
      const skippedCashEquivalentSummary: Record<string, { buys: number; sells: number }> = {};
      for (const [ticker, tickerTrades] of skippedCashEquivalentByTicker) {
        skippedCashEquivalentSummary[ticker] = {
          buys: tickerTrades.filter(t => t.type === "Buy").length,
          sells: tickerTrades.filter(t => t.type === "Sell").length,
        };
      }

      const warnings: string[] = [...fxWarnings, ...unresolvedTradeFeeWarnings, ...distributionExtraction.warnings];
      if (unmatchedFx.length > 0) {
        warnings.push(
          `${unmatchedFx.length} foreign currency trade(s) could not be matched to FX conversion entries: ` +
          unmatchedFx.map(t => `${wrapUntrustedOcr(t.reference) ?? ""} (${t.ticker} ${t.ccy})`).join(", ")
        );
      }
      const cashOverflowEntries = Object.entries(cashReconciliation.overflow_by_currency ?? {});
      if (cashOverflowEntries.length > 0) {
        warnings.push(
          `Statement cash reconciliation overflowed while accumulating: ` +
          cashOverflowEntries
            .map(([currency, states]) => `${currency} (${states.join(", ")})`)
            .join("; ") +
          `. Reconciliation is not balanced; review the statement manually.`
        );
      } else if (!cashReconciliation.is_balanced) {
        warnings.push(
          `Statement cash reconciliation is not balanced. Unhandled cash impact remains in: ` +
          Object.entries(cashReconciliation.gap_by_currency)
            .map(([currency, amount]) => `${currency} ${amount}`)
            .join(", ")
        );
      }

      let bookable: Record<string, unknown> | undefined;
      // Movements before the period are not among its rows, so they are easy to miss.
      if (target) {
        const from = date_from ?? activity?.period.from ?? source.period.from;
        if (!run) warnings.push(`The books could not be compared with what is dated before ${from}. The booking tools do it again.`);
        else {
          const replay = run.replay(new Set()), earlier = new Set(outstanding(run, replay).filter(row => row.date < from).map(row => row.reference));
          const missing = onceByName(run.rows).filter(row => earlier.has(row.reference));
          if (missing.length) warnings.push(`${missing.length} movement(s) dated before ${from} are not booked: ${missing.slice(0, 20).map(rowName).join("; ")}. Book them with a period that includes them.`);
          warnings.push(...run.coverage.notes, ...replay.notes);
        }
      }
      if (activity) {
        let history: LightyearBookingFrequencyEntry[] = [];
        try { history = lightyear_account ? frequencyStore.history(lightyear_account) : []; }
        catch (error) { return toolError({ error: error instanceof Error ? error.message : String(error), code: "lightyear_booking_frequency_unreadable" }); }
        const { from, to } = activity.period;
        const months: string[] = [];
        for (let month = from.slice(0, 7); month <= to.slice(0, 7);
          month = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7)) months.push(month);
        const view = bookingFrequencyView(history, lightyear_account?.toUpperCase(), months);
        const monthlyMonths = view.months.filter(m => m.frequency === "monthly").map(m => m.month);
        bookable = {
          ...view,
          per_trade: activity.evidence.current_coverage
            ? {
              from,
              // Every month recorded as monthly: nothing here is bookable per trade, so no held_rows.
              ...(monthlyMonths.length === view.months.length ? { through: null } : { through: to, held_rows: activity.perTradeHeld.map(row => sandboxResultRow({ ...row })) }),
              ...(monthlyMonths.length ? { refused_months: monthlyMonths, reason: `The recorded frequency for ${monthlyMonths.join(", ")} is monthly: book_lightyear_trades refuses per-trade booking of trades in ${monthlyMonths.length > 1 ? "those months" : "that month"} (lightyear_booking_frequency_mismatch). Book ${monthlyMonths.length > 1 ? "them" : "it"} with monthly_mixed, or change the setting with save_lightyear_booking_frequency.` } : {}),
            }
            : { from, through: null, reason: "Read all pages through today UTC (booked_through = today) before booking." },
          monthly: activity.evidence.eligible_for_mixed_draft && "month" in activity.evidence
            ? { month: activity.evidence.month }
            : { month: null, reason: activity.window ? "A monthly journal needs a closed calendar month (month form), not a window." : "Not eligible for one monthly journal; see mcp_activity.note." },
          note: "Each month is bookable only with the frequency recorded for it (months[].frequency); null = not decided yet. Income is booked separately in both modes.",
        };
      } else {
        // CSV route: the recorded frequency when the account is known (argument or original file name).
        const account = lightyear_account?.toUpperCase() ?? lightyearAccountFromFileName(file_path) ?? undefined;
        if (account) {
          let history: LightyearBookingFrequencyEntry[];
          try { history = frequencyStore.history(account); }
          catch (error) { return toolError({ error: error instanceof Error ? error.message : String(error), code: "lightyear_booking_frequency_unreadable" }); }
          bookable = {
            ...bookingFrequencyView(history, account, bookableTrades.map(t => t.date.slice(0, 7))),
            note: "Each month is bookable only with the frequency recorded for it (months[].frequency); null = not decided yet. Income is booked separately in both modes.",
          };
        }
      }
      const summaryJson = {
        ...statementScope,
        ...(activity ? { mcp_activity: activity.evidence, activity_ref } : {}),
        ...(bookable ? { bookable } : {}),
        total_rows: rows.length,
        ...(date_from && { date_from }),
        ...(date_to && { date_to }),
        trades: { count: bookableTrades.length, by_ticker: summary },
        ...(cashEquivalentTrades.length > 0 && {
          cash_equivalent_skipped: {
            count: cashEquivalentTrades.length,
            by_ticker: skippedCashEquivalentSummary,
            note: "Cash-equivalent buy/sell rows are intentionally excluded from booking and cash reconciliation by default.",
          },
        }),
        distributions: {
          count: distributions.length,
          bookable_count: distributions.filter(isBookableDistribution).length,
          review_count: distributions.filter(distribution => !isBookableDistribution(distribution)).length,
          total_eur: sumBookableDistributionGrossEur(distributions),
        },
        deposits: {
          count: deposits.length,
          total_eur: roundMoney(deposits.reduce((s, r) => s + r.gross_amount, 0)),
        },
        withdrawals: {
          count: withdrawals.length,
          total_eur: roundMoney(withdrawals.reduce((s, r) => s + Math.abs(r.gross_amount), 0)),
        },
        cash_reconciliation: cashReconciliation,
        ...(unhandledSuggestions.length > 0 && {
          unhandled: {
            count: unhandledSuggestions.length,
            rows: unhandledSuggestions,
          },
        }),
        ...((
          !cashReconciliation.is_balanced ||
          unhandledSuggestions.length > 0 ||
          trades.some(trade => trade.fx_review_reason !== null) ||
          unresolvedTradeFeeWarnings.length > 0 ||
          distributions.some(distribution => distribution.fx_review_reason !== null)
        ) && {
          needs_review: true,
        }),
        ...(warnings.length > 0 && { warnings }),
      };

      if (!include_rows) {
        return {
          content: [{
            type: "text",
            text: toMcpJson({
              ...summaryJson,
              note: "Summary only. Use include_rows=true for individual trade details, or date_from/date_to to narrow the range.",
            }),
          }],
        };
      }

      // Compact markdown tables for LLM-friendly output
      const tradesTable = bookableTrades.length > 0
        ? `## Trades (${bookableTrades.length})\n\n| Date | Ref | Ticker | Type | Qty | CCY | EUR | Fee |\n|------|-----|--------|------|-----|-----|-----|-----|\n${bookableTrades.map(t => `| ${t.date} | ${wrapUntrustedOcr(t.reference) ?? ""} | ${t.ticker} | ${t.type} | ${t.quantity} | ${t.ccy} | ${t.eur_amount.toFixed(2)} | ${t.fee_eur.toFixed(2)} |`).join("\n")}`
        : "";

      const eurCell = (value: number | null): string => value === null ? "—" : value.toFixed(2);
      const distRows = distributions.map(d => {
        const status = isBookableDistribution(d) ? "statement_ready" : `manual_review:${d.fx_review_reason!.code}`;
        const fx = d.currency === "EUR"
          ? "source_eur"
          : d.fx_provenance?.source === "statement_conversion"
            ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} via ${wrapUntrustedOcr(d.fx_provenance.conversion_reference) ?? ""}`
            : d.fx_provenance?.source === "ecb"
              ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} ECB ${d.fx_provenance.rate_date}`
              : "—";
        return `| ${d.date} | ${wrapUntrustedOcr(d.reference) ?? ""} | ${d.ticker || "—"} | ${d.currency} | ${d.gross_amount.toFixed(2)} | ${d.tax_amount.toFixed(2)} | ${d.fee.toFixed(2)} | ${d.net_amount.toFixed(2)} | ${eurCell(d.gross_eur)} | ${eurCell(d.tax_eur)} | ${eurCell(d.fee_eur)} | ${eurCell(d.net_eur)} | ${status} | ${fx} |`;
      });
      const distTable = distributions.length > 0
        ? `## Distributions (${distributions.length})\n\n| Date | Ref | Ticker | CCY | Gross CCY | Tax CCY | Fee CCY | Net CCY | Gross EUR | Tax EUR | Fee EUR | Net EUR | Status | FX |\n|------|-----|--------|-----|-----------|---------|---------|---------|-----------|---------|---------|---------|--------|----|\n${distRows.join("\n")}`
        : "";

      const parts = [
        "```json\n" + JSON.stringify(summaryJson, null, 2) + "\n```",
        tradesTable,
        distTable,
      ].filter(Boolean);

      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
      };
    }
  );

  registerTool(server, "save_lightyear_booking_frequency",
    "Record the owner's choice how Lightyear trades of one account are booked: per_trade (one journal per trade) or monthly (one journal per closed month, monthly_mixed). " +
    "Starts on the first day of a full month (effective_from YYYY-MM-01) and is kept as history; earlier entries stay. Refused when a month from effective_from on already has journals of the other frequency for this broker account (finish that month first). " +
    "Resolve any unfinished Lightyear entries first. Income stays separate journals either way. Read the current setting from parse_lightyear_statement (bookable.history) or the accounting knowledge resource." + bundleRequirement,
    {
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).describe("Short Lightyear account code (e.g. EXAMPLE), the same as lightyear_account in the booking tools."),
      frequency: z.enum(["per_trade", "monthly"]).describe("per_trade = one journal per trade; monthly = one journal per closed calendar month."),
      effective_from: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-01$/).describe("First day of the first full month with this frequency (YYYY-MM-01)."),
      broker_account: z.number().describe("Broker cash account of this Lightyear account (e.g. 1120), used to find existing journals."),
      broker_dimension_id: z.number().optional().describe("Broker account dimension when several Lightyear accounts share the account."),
    },
    { ...mutate, title: "Save Lightyear Booking Frequency" },
    async ({ lightyear_account, frequency, effective_from, broker_account, broker_dimension_id }) => {
      const account = lightyear_account.toUpperCase();
      const refuse = (code: string, message: string) => toolError({ error: message, error_code: code, note: "Nothing was written." });
      const pending = factsOf("unfinished");
      if (pending.length) return refuse("lightyear_write_unfinished", "Repeat the original booking preview and execute its reviewed plan first. If valuation says already_booked, preview book_lightyear_distributions for the same account and period and execute the reviewed plan even if empty. " + openWritesText(pending));
      let history: LightyearBookingFrequencyEntry[];
      try { history = frequencyStore.history(account); }
      catch (error) { return refuse("lightyear_booking_frequency_unreadable", error instanceof Error ? error.message : String(error)); }
      const newest = history[history.length - 1];
      if (newest && effective_from < newest.effective_from) {
        return refuse("lightyear_booking_frequency_backdated", `Account ${account} already has ${newest.frequency} from ${newest.effective_from}. A change can start on or after that date; earlier entries stay as recorded.`);
      }
      const found = await frequencyJournals(api, account, broker_account, broker_dimension_id, effective_from.slice(0, 7), frequency === "monthly");
      const [first] = [...found].sort(([a], [b]) => a.localeCompare(b));
      if (first) {
        return refuse("lightyear_booking_frequency_partial_month", `${first[0]} already has ${frequency === "monthly" ? "individual trade" : "monthly"} journals for this account (${first[1].join(", ")}). ` +
          `A partly booked month is finished with its old frequency. Start ${frequency} from the first day of the next full month without such journals. Earlier entries are not rebooked.`);
      }
      let result: SaveLightyearBookingFrequencyResult;
      try { result = frequencyStore.save({ lightyear_account: account, frequency, effective_from }); }
      catch (error) { return refuse("lightyear_booking_frequency_not_saved", error instanceof Error ? error.message : String(error)); }
      return { content: [{ type: "text", text: toMcpJson({
        saved: result.action !== "unchanged", action: result.action, path: result.path, lightyear_account: account,
        frequency, effective_from, ...(result.previous ? { previous: result.previous } : {}),
        history: result.history.map(entry => ({ frequency: entry.frequency, effective_from: entry.effective_from })),
        ...describeAccountingRuleScope(),
        note: result.action === "unchanged"
          ? "This setting was already recorded; nothing was written."
          : `From ${effective_from} Lightyear trades of ${account} are booked ${frequency === "monthly" ? "as one journal per closed month" : "one journal per trade"}. Earlier entries stay as they are. Income stays separate journals.`,
      }) }] };
    },
  );

  registerTool(server, "parse_lightyear_capital_gains",
    "Parse a Lightyear Capital Gains Statement CSV, exported with FIFO or average cost. " +
    "Shows cost basis, proceeds, and realized capital gains per sale.",
    {
      file_path: z.string().optional().describe(`CapitalGainsStatement path/base64 input. ${INLINE_INPUT_LIMIT_NOTE} Provide exactly one of file_path or file_ref.`),
      file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference."),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Capital Gains" },
    async ({ file_path, file_ref }) => {
      const snapshot = await readCsvSnapshot(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext);
      const gains = parseCapitalGains(snapshot.text());
      const method = gainsMethodFromFileName(snapshot.canonicalPath() ?? file_path);

      const totalGains = gains.reduce((s, g) => s + g.capital_gains_eur, 0);
      const totalProceeds = gains.reduce((s, g) => s + g.proceeds_eur, 0);
      const totalCostBasis = gains.reduce((s, g) => s + g.cost_basis_eur, 0);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            sales: gains.map(g => ({
              date: parseLightyearDate(g.date),
              ticker: g.ticker,
              // Security `name` is the main free-text CSV field; ticker/isin/
              // country are structurally bounded tokens and do not meaningfully
              // expand prompt-injection surface.
              name: sandboxExternalText(g.name),
              isin: g.isin,
              country: g.country,
              quantity: g.quantity,
              cost_basis_eur: roundMoney(g.cost_basis_eur),
              proceeds_eur: roundMoney(g.proceeds_eur),
              capital_gains_eur: roundMoney(g.capital_gains_eur),
              fees_eur: g.fees_eur,
            })),
            totals: {
              cost_basis_eur: roundMoney(totalCostBasis),
              proceeds_eur: roundMoney(totalProceeds),
              capital_gains_eur: roundMoney(totalGains),
              fees_eur: roundMoney(gains.reduce((s, g) => s + g.fees_eur, 0)),
            },
            method,
            note: method ? `Capital gains calculated by Lightyear with ${COST_METHOD_NAMES[method]}.`
              : "The file name does not show the cost method (FIFO or AVERAGE_COST), and neither does the content. Ask the user which one was chosen when exporting. Book with capital_gains_method.",
          }),
        }],
      };
    }
  );

  registerLightyearTrades(server, context);
  registerLightyearDistributions(server, context);
  registerLightyearFxRevaluation(server, context);

  registerTool(server, "lightyear_portfolio_summary",
    "Estimate Lightyear holdings at weighted average cost (WAC). This estimate cannot verify booked values. Use simulate_month or simulate_year for a read-only comparison with registered entries and optional closing balances. Use compare_cost_methods for exact FIFO and weighted average holdings and results. For sales use book_lightyear_trades with reconciled fifo or weighted_average lots, or the broker's gains CSV if applicable.",
    {
      file_path: z.string().optional().describe(`AccountStatement path/base64 input. ${INLINE_INPUT_LIMIT_NOTE} Provide exactly one of file_path, file_ref or mcp_activity.`),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Instead of the file: the whole history from 2020-01-01, or the simulation period with simulate_month or simulate_year."),
      simulate_year: simulateYearSchema.optional().describe("Read-only annual comparison of entries, financial results and investment cost before revaluation. Set mcp_activity.from and through to the full financial year, booked_through to today UTC. Supply the preceding day's opening lots and USD balances. Add closing with full history for cash and quantities. Omit simulate_month and compare_cost_methods."),
      simulate_month: simulateMonthSchema.optional().describe("Read-only simulation from fresh MCP pages for one month or a from/through window within it. Supply the preceding day's opening lots and USD balances. Compares registered postings and investment cost. Add closing with full history for cash and quantities. No confirmation or booking. Omit compare_cost_methods."),
      compare_cost_methods: costComparisonSchema.optional().describe("Before a change of method: compare FIFO and weighted average over a complete history from the first purchase. Needs mcp_activity or the original file with the dates in its name, not base64. Kept USD is valued with ECB rates. Returns only this comparison and refuses incomplete history."),
    },
    { ...readOnly, openWorldHint: true, title: "Lightyear Portfolio Summary" },
    async ({ file_path, file_ref, mcp_activity, compare_cost_methods, simulate_month, simulate_year }) => {
      const { activity, input: activityInput, activity_ref, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity);
      if (mcp_activity !== undefined && (!activity || file_path !== undefined || file_ref !== undefined)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") + "Omit files. " + activityHelp);
      }
      if (simulate_month !== undefined || simulate_year !== undefined) {
        const options = simulate_year !== undefined ? simulateYearSchema.safeParse(simulate_year) : simulateMonthSchema.safeParse(simulate_month);
        const refused = (reason: string) => planErrorResult("lightyear_simulation_refused", reason);
        if (simulate_month !== undefined && simulate_year !== undefined) return refused("Choose only one simulation period.");
        if (!activity || !activityInput || !activity_ref || !options.success || compare_cost_methods !== undefined)
          return refused("Supply mcp_activity and simulate_month or simulate_year with opening lots, USD balances and accounts. Omit files and compare_cost_methods.");
        try {
          const result = await simulateMonth(context, { activity, input: activityInput, activity_ref }, options.data, simulate_year !== undefined);
          if (mcpPayloadBytes(result) > RESPONSE_BUDGETS.normal.hard) return refused(simulate_year !== undefined
            ? "Annual comparison exceeds the response limit. Use simulate_month with exact openings for separate monthly checks."
            : "Simulation too large. Use a shorter window and its exact opening.");
          return { content: [{ type: "text", text: toMcpJson(result) }] };
        } catch (error) {
          if (error instanceof CostBasisError) return refused(error.message);
          throw error;
        }
      }
      if (compare_cost_methods !== undefined) {
        if (!costComparisonSchema.safeParse(compare_cost_methods).success) {
          return planErrorResult("lightyear_cost_comparison_refused", "Confirm that the statement starts before the first purchase and that no split, transfer, impairment or revaluation is booked outside it. " +
            "Otherwise the figures would be wrong. For equities measured at fair value the total carrying amount at year end does not depend on the method.");
        }
        const snapshot = activity ? undefined : await readCsvSnapshot(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext);
        try {
          const source = snapshot ? { rows: parseAccountStatement(snapshot.text()), period: statementPeriodFromFileName(snapshot.canonicalPath() ?? file_path) }
            : wholeHistory(activity!, activityInput!, compare_cost_methods.through);
          const comparison = await compareCostMethods(source.rows, source.period, compare_cost_methods, async date => {
              const year = await resolveFinancialYearContaining(api, date);
              return year?.unreadable_close ? undefined : year?.period;
            }, deps.ecb, async () => {
              const [journals, chart] = await Promise.all([api.journals.listAllWithPostings(), api.readonly.getAccounts()]);
              // This tool is not told the accounts. The saved starts name those of Lightyear, and without one any asset account can be it.
              const starts = factsOf("start"), isAsset = coveredAccounts(chart), isStart = (account: number) => starts.some(start => start.broker_account === account);
              return { journals, isInvestment: account => isAsset(account) && !isStart(account), isBroker: (account, dimension) => starts.length ? starts.some(start => onAccount(start.broker_account, start.broker_dimension_id)(account, dimension)) : isAsset(account) };
            });
          return { content: [{ type: "text", text: toMcpJson(comparison) }] };
        } catch (error) {
          if (error instanceof CostBasisError) return planErrorResult("lightyear_cost_comparison_refused", error.message);
          throw error;
        }
      }
      let rows: AccountStatementRow[];
      try {
        rows = activity ? wholeHistory(activity, activityInput!, activity.period.to).rows
          : parseAccountStatement((await readCsvSnapshot(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext)).text());
      } catch (error) {
        if (error instanceof CostBasisError) return planErrorResult("lightyear_activity_review", error.message);
        throw error;
      }
      const { trades, warnings: fxWarnings } = withEcbValues(extractTrades(rows), await usdRates(rows, deps.ecb));

      const portfolioWarnings: string[] = fxWarnings.map(warning => warning.text);

      const skippedTrades: InvestmentTrade[] = [];
      const reviewedTrades: Array<{ trade: InvestmentTrade; reason: FxReviewReason; ordinal: number }> = [];
      const candidateTrades: Array<{ trade: InvestmentTrade; convertedTradeFee: number }> = [];
      for (let ordinal = 0; ordinal < trades.length; ordinal++) {
        const trade = trades[ordinal]!;
        if (trade.cash_equivalent) {
          skippedTrades.push(trade);
          continue;
        }
        const readiness = classifyTradeIntrinsicReadiness(trade);
        if (readiness.kind === "review_required") {
          reviewedTrades.push({ trade, reason: readiness.reason, ordinal });
          if (trade.fx_review_reason === null) {
            portfolioWarnings.push(fxReviewWarning(
              trade.reference,
              readiness.reason,
              trade.conversion_ref ?? undefined,
            ));
          }
          continue;
        }
        candidateTrades.push({ trade, convertedTradeFee: readiness.converted_trade_fee_eur });
      }

      // Compute holdings using weighted average cost (WAC)
      const holdings = new Map<string, {
        key: string;
        ticker: string;
        isin: string;
        quantity: number;
        total_cost_eur: number;  // remaining cost basis (reduced on sells)
        total_proceeds_eur: number;
        realized_gain_loss_eur: number;
        buy_count: number;
        sell_count: number;
      }>();
      const acceptedReadyTrades: typeof candidateTrades = [];
      const tradeOrdinals = new Map(trades.map((trade, ordinal) => [trade, ordinal]));
      const holdingRemainingCostCents = new Map<string, number>();
      const holdingRealizedCents = new Map<string, number>();
      let portfolioRemainingCostCents = 0;
      let portfolioRealizedCents = 0;
      const replaceBoundedCents = (total: number, previous: number, next: number): number | null => {
        const withoutPrevious = total - previous;
        if (!Number.isSafeInteger(withoutPrevious)) return null;
        const replaced = withoutPrevious + next;
        return Number.isSafeInteger(replaced) && Math.abs(replaced) <= MAX_UNAMBIGUOUS_MONEY_CENTS
          ? replaced
          : null;
      };

      for (const { trade, convertedTradeFee } of candidateTrades) {
        const key = trade.isin.trim() ? "isin:" + trade.isin.trim().toUpperCase() : "ticker:" + trade.ticker;
        const previous = holdings.get(key);
        if (trade.type === "Sell" && (!previous || trade.quantity - previous.quantity > 1e-10)) {
          const reason = fxReason("portfolio_missing_position");
          reviewedTrades.push({ trade, reason, ordinal: tradeOrdinals.get(trade)! });
          portfolioWarnings.push(fxReviewWarning(trade.reference, reason));
          continue;
        }
        const proposed = previous ? { ...previous } : {
          key,
          ticker: trade.ticker,
          isin: trade.isin,
          quantity: 0,
          total_cost_eur: 0,
          total_proceeds_eur: 0,
          realized_gain_loss_eur: 0,
          buy_count: 0,
          sell_count: 0,
        };
        let soldCost: number | null = null;
        let averageCost: number | null = null;

        if (trade.type === "Buy") {
          // Same basis as the ledger's investment debit: the share consideration
          // alone. `eur_amount` carries the trade fee inside it, and both fees are
          // expensed rather than capitalised — see the buy posting builder.
          proposed.total_cost_eur += trade.eur_amount - convertedTradeFee;
          proposed.quantity += trade.quantity;
          proposed.buy_count++;
        } else {
          // Sell: remove proportional cost basis using weighted average cost.
          //
          // Proceeds are stated on the same fee-exclusive consideration basis as
          // the cost above (and as Lightyear's own `Proceeds (EUR)`), which is not
          // one expression for both currencies, because `eur_amount` is not the
          // same quantity in the two cases. For a EUR sell it is the gross, which
          // IS the consideration. For an FX sell it is the euros that arrived —
          // already net of the trade fee, since the conversion is anchored on the
          // sell's net, and already net of the FX fee — so both are added back.
          // Subtracting the trade fee here, as this line used to do in both cases,
          // counted it twice for every FX sell.
          const proceeds = normalizedCurrency(trade.ccy) === "EUR"
            ? trade.eur_amount
            : trade.eur_amount + trade.fx_fee_eur + convertedTradeFee;
          proposed.total_proceeds_eur += proceeds;
          proposed.sell_count++;

          if (proposed.quantity > 0.000001) {
            averageCost = proposed.total_cost_eur / proposed.quantity;
            soldCost = averageCost * trade.quantity;
            proposed.realized_gain_loss_eur += proceeds - soldCost;
            proposed.total_cost_eur -= soldCost;
          }
          proposed.quantity -= trade.quantity;
        }

        if (averageCost === null && proposed.quantity > 0.000001) {
          averageCost = proposed.total_cost_eur / proposed.quantity;
        }
        const quantityUnits = quantityToSafeMicrounits(proposed.quantity);
        const remainingCostCents = moneyToSafeCents(proposed.total_cost_eur);
        const proceedsCents = moneyToSafeCents(proposed.total_proceeds_eur);
        const realizedCents = moneyToSafeCents(proposed.realized_gain_loss_eur);
        const soldCostCents = soldCost === null ? 0 : moneyToSafeCents(soldCost);
        const averageCostCents = averageCost === null ? 0 : moneyToSafeCents(averageCost);
        const previousRemainingCents = holdingRemainingCostCents.get(key) ?? 0;
        const previousRealizedCents = holdingRealizedCents.get(key) ?? 0;
        const previousActiveRemainingCents = previous && Math.abs(previous.quantity) >= 0.000001
          ? previousRemainingCents
          : 0;
        const proposedActiveRemainingCents = quantityUnits !== null && Math.abs(proposed.quantity) >= 0.000001
          ? remainingCostCents
          : 0;
        const nextPortfolioRemainingCents = remainingCostCents === null || proposedActiveRemainingCents === null
          ? null
          : replaceBoundedCents(portfolioRemainingCostCents, previousActiveRemainingCents, proposedActiveRemainingCents);
        const nextPortfolioRealizedCents = realizedCents === null
          ? null
          : replaceBoundedCents(portfolioRealizedCents, previousRealizedCents, realizedCents);

        if (
          quantityUnits === null || remainingCostCents === null || proceedsCents === null ||
          realizedCents === null || soldCostCents === null || averageCostCents === null ||
          nextPortfolioRemainingCents === null || nextPortfolioRealizedCents === null
        ) {
          const reason = fxReason("portfolio_arithmetic_overflow");
          reviewedTrades.push({ trade, reason, ordinal: tradeOrdinals.get(trade)! });
          portfolioWarnings.push(fxReviewWarning(trade.reference, reason));
          continue;
        }

        holdings.set(key, proposed);
        holdingRemainingCostCents.set(key, remainingCostCents);
        holdingRealizedCents.set(key, realizedCents);
        portfolioRemainingCostCents = nextPortfolioRemainingCents;
        portfolioRealizedCents = nextPortfolioRealizedCents;
        acceptedReadyTrades.push({ trade, convertedTradeFee });
      }

      const positions = Array.from(holdings.values()).map(h => {
        const qtyHeld = quantityToSafeMicrounits(h.quantity)! / 1_000_000;
        const remainingCostCents = holdingRemainingCostCents.get(h.key)!;
        const realizedCents = holdingRealizedCents.get(h.key)!;
        return {
          ticker: renderPortfolioTicker(h.ticker),
          isin: renderPortfolioIsin(h.isin),
          quantity_held: qtyHeld,
          remaining_cost_eur: remainingCostCents / 100,
          avg_cost_per_unit: qtyHeld > 0.000001
            ? moneyToSafeCents(h.total_cost_eur / h.quantity)! / 100
            : null,
          total_proceeds_eur: moneyToSafeCents(h.total_proceeds_eur)! / 100,
          realized_gain_loss_eur: realizedCents / 100,
          buys: h.buy_count,
          sells: h.sell_count,
          fully_sold: Math.abs(h.quantity) < 0.000001,
        };
      });

      const previewed = positions.map(position => ({
        ...position,
        state: position.fully_sold ? "closed" as const : "active" as const,
      }));
      const legacyPositions = previewed.map(({ state: _state, ...position }) => position);
      const active = legacyPositions.filter((_position, index) => previewed[index]!.state === "active");
      const closed = legacyPositions.filter((_position, index) => previewed[index]!.state === "closed");
      reviewedTrades.sort((left, right) => left.ordinal - right.ordinal);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            booked_basis: acceptedReadyTrades.map(({ trade, convertedTradeFee }) =>
              bookedBasisTradeDto(trade, convertedTradeFee)),
            previewed,
            skipped: skippedTrades.map(skippedTradeDto),
            review_required: reviewedTrades.map(({ trade, reason }) =>
              reviewRequiredTradeDto(trade, reason)),
            active_holdings: active,
            closed_positions: closed,
            totals: {
              active_positions: active.length,
              total_remaining_cost_eur: portfolioRemainingCostCents / 100,
              total_realized_gain_loss_eur: portfolioRealizedCents / 100,
              closed_positions: closed.length,
            },
            ...(portfolioWarnings.length > 0 && { warnings: portfolioWarnings }),
            note: "This analytical WAC preview uses the intrinsic readiness classifier and default cash-equivalent policy. " +
              "It does not prove journals, gains, accounts, or duplicates are ready. " +
              "Purchase costs here exclude separately identified trade fees. For monthly cost-method purchases use the archived monthly summary and ledger instead. " +
              "Run book_lightyear_trades as a dry run for authoritative booking readiness. " +
              "For sales, book_lightyear_trades can calculate FIFO or moving weighted average from reconciled holdings. " +
              "Only sales at the broker's cost require the separate Capital Gains CSV, exported with the company's method (FIFO or average cost).",
          }),
        }],
      };
    }
  );
}
