import type { AccountFact } from "./account-facts.js";
import type { EntryQuestion } from "./coverage.js";
import { shareFeeTitle } from "./exchange-fees.js";
import { isCashEquivalentTicker, lightyearTimestampSeconds, parseLightyearDate, type CapitalGainsRow } from "./csv.js";
import {
  classifyTradeIntrinsicReadiness,
  fxReviewWarning,
  sellConsiderationEur,
  type InvestmentTrade,
  type TradeIntrinsicReadiness,
} from "./trade-extraction.js";
import { roundMoney } from "../money.js";
import { compareExact, exactAbsDifference, exactAbsDifferenceAtMost, exactDecimal, exactEuroAmount, multiplyExact } from "../money-cents.js";
import { compareOrder, eventOrder, type PoolOrder } from "./pool-order.js";
import type { DollarFee } from "./exchange-fees.js";
import { feeMethodOn, type FeeMethodPlan, type FeePolicy } from "./fee-method.js";
import { FX_REVIEW_MESSAGES, fxReason, moneyToSafeCents, normalizedCurrency } from "./fx.js";
import type { LightyearSuppressedWarnings, LyPosting } from "./projection-types.js";
import type { PlanRecord } from "../plan-store.js";
import type { PoolConversion } from "./trade-valuation.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";
import { statementDay } from "./conversion-reservations.js";
import { AVERAGE_COST_TITLE, methodTitle, type CostMethod, type CostMethodChangeReview, type CostBasisSummary, type OrderCostBasis, type ReportingMethod } from "./cost-basis.js";

/**
 * Match sell trades to capital gains entries by date + ticker + quantity + proceeds.
 *
 * Disambiguation rules:
 * - Exactly one eligible match (raw exact or within the bounded proceeds
 *   tolerance) → pair. Tolerant matches retain the existing review warning.
 * - Multiple eligible matches or competing owners → SKIP with an ambiguity warning.
 * - Shaped matches outside the proceeds tolerance → SKIP with an actionable
 *   manual-review warning.
 */
/** Largest proceeds gap accepted when the gains row matches the sell's exact statement identity. */
export const IDENTITY_PROCEEDS_RELATIVE_BOUND = 0.01;

export function withinProceedsTolerance(
  actual: number,
  expected: number,
  absolute = 0.02,
  relative = 0.001,
): boolean {
  if (
    !Number.isFinite(actual) ||
    !Number.isFinite(expected) ||
    !Number.isFinite(absolute) ||
    !Number.isFinite(relative) ||
    absolute < 0 ||
    relative < 0
  ) {
    return false;
  }

  // Decided exactly (Astra EV3 P5/P6): a float subtraction put exact endpoints such as
  // 1.02 − 1.00 or the 1 % fallback's 0.81 just outside the inclusive bound.
  const a = exactEuroAmount(actual);
  const e = exactEuroAmount(expected);
  const abs = exactDecimal(absolute);
  const rel = exactDecimal(relative);
  if (!a || !e || !abs || !rel) return false;
  const magnitude = e.units < 0n ? { units: -e.units, scale: e.scale } : e;
  const relativeBound = multiplyExact(magnitude, rel);
  const bound = compareExact(abs, relativeBound) >= 0 ? abs : relativeBound;
  return exactAbsDifferenceAtMost(a, e, bound);
}

/** |actual − expected| < EUR 0.02, decided exactly; false when either is not finite. */
export function withinStrictTwoCents(actual: number, expected: number): boolean {
  const a = exactEuroAmount(actual);
  const e = exactEuroAmount(expected);
  return a !== undefined && e !== undefined && compareExact(exactAbsDifference(a, e), { units: 2n, scale: 2 }) < 0;
}

/**
 * A gains row outside the proceeds tolerance still names a non-EUR sell when the
 * sell's exact statement identity (date and time to the second, ticker, quantity)
 * belongs to that one gains row (no conflicting ISIN), every competing sell
 * has its own row, and the proceeds are within IDENTITY_PROCEEDS_RELATIVE_BOUND.
 * Lightyear values gains-file proceeds at its own reference rate, while the booked
 * consideration is the EUR actually received through the paired conversion (dealt
 * rate, conversion fee) — on larger sells that spread is 0.2–0.4 %. The bound keeps
 * a gains file from another account out. EUR sells have no rate between the two
 * figures and keep the H18 tolerance.
 */
function sameSellIdentity(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  // Two date-only strings agree on the day, never on a specific execution time.
  return gain.date.trim() === sell.datetime.trim() && lightyearTimestampSeconds(gain.date) !== null && gain.ticker === sell.ticker &&
    Math.abs(gain.quantity - sell.quantity) < 0.000001 && !conflictingIsin(gain, sell);
}

function conflictingIsin(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  const a = gain.isin.trim().toUpperCase();
  const b = sell.isin.trim().toUpperCase();
  return a !== "" && b !== "" && a !== b;
}

/** Any sell the proceeds pass could also have weighed against this gains row (same day, ticker, quantity). */
function sameDayCandidate(gain: CapitalGainsRow, sell: InvestmentTrade): boolean {
  return parseLightyearDate(gain.date) === sell.date && gain.ticker === sell.ticker &&
    Math.abs(gain.quantity - sell.quantity) < 0.000001;
}

export function matchSellsToCapitalGains(
  rows: InvestmentTrade[],
  gains: CapitalGainsRow[],
  warnings: string[] = [],
  booked: ReadonlySet<string> = new Set(),
): Map<string, CapitalGainsRow> {
  // Use the same sale identity as the booking projection. A repeated copy
  // must not compete for its own basis; distinct references still compete.
  const sells = [...new Map(rows.map(sell => [JSON.stringify([sell.reference, tradeContent(sell)]), sell])).values()];
  const warn = (sell: InvestmentTrade, text: string) => {
    if (!booked.has(sell.reference)) warnings.push(text);
  };
  const result = new Map<string, CapitalGainsRow>();
  const consumedGains = new Set<number>();
  const outsideTolerance: Array<{ sell: InvestmentTrade; consideration: number }> = [];

  // Resolve ownership before consuming any row. Already booked sells participate too.
  const timedRows = new Map(sells.map(sell => [sell, [] as number[]]));
  const ownersByGain = gains.map((gain, i) => {
    const date = parseLightyearDate(gain.date);
    const possible = sells.filter(sell => sell.date === date && gain.ticker === sell.ticker &&
      Math.abs(gain.quantity - sell.quantity) < 0.000001 && !conflictingIsin(gain, sell));
    const timed = possible.filter(sell => sameSellIdentity(gain, sell));
    for (const sell of timed) timedRows.get(sell)!.push(i);
    const eligible = (timed.length > 0 ? timed : possible).filter(sell =>
      sell.pool?.kind === "sell_in" || withinProceedsTolerance(sellConsiderationEur(sell), gain.proceeds_eur));
    return { date, timed: timed.length, count: eligible.length };
  });
  // Another sale on the same day is harmless when each sale has a distinct execution time and row.
  const contested = (gain: CapitalGainsRow) => sells.some(sell => {
    const matches = timedRows.get(sell)!;
    return sameDayCandidate(gain, sell) && (matches.length !== 1 || ownersByGain[matches[0]!]!.timed !== 1);
  });

  // A sell kept in USD is valued at ECB, not Lightyear's rate (plan D3): it
  // matches its gains row by identity — the exact statement date and time,
  // ticker, quantity and no conflicting ISIN. The planner checks proceeds
  // against the ECB rate before admitting the sale into the pool. Each timestamp
  // must identify exactly one sale and one gains row.
  for (const sell of sells) {
    if (sell.pool?.kind !== "sell_in") continue;
    const identity = timedRows.get(sell)!;
    if (identity.length === 1 && !contested(gains[identity[0]!]!)) {
      result.set(sell.reference, gains[identity[0]!]!);
      consumedGains.add(identity[0]!);
    } else if (identity.length) {
      warn(sell,
        `Ambiguous gains report match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}): ` +
        (identity.length > 1
          ? `${identity.length} gains rows match date and time+ticker+qty. `
          : `another sell of that day, ticker and quantity lacks its own unique gains row. `) +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
    } else if (gains.some(gain => gain.date.trim() === sell.datetime.trim() && gain.ticker === sell.ticker &&
      Math.abs(gain.quantity - sell.quantity) < 0.000001 && conflictingIsin(gain, sell))) {
      warn(sell,
        `Gains report candidate for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}) names another ISIN. ` +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
    }
  }

  for (const sell of sells) {
    if (sell.pool?.kind === "sell_in") continue;
    const consideration = sellConsiderationEur(sell);
    const exactMatches: number[] = [];
    const tolerantMatches: number[] = [];
    const outsideMatches: number[] = [];
    let isinConflict = false;
    let timeConflict = false;
    const hasTimedRow = timedRows.get(sell)!.length > 0;

    for (let i = 0; i < gains.length; i++) {
      if (consumedGains.has(i)) continue;
      const gain = gains[i]!;
      const owner = ownersByGain[i]!;

      if (owner.date !== sell.date) continue;
      if (gain.ticker !== sell.ticker) continue;
      if (Math.abs(gain.quantity - sell.quantity) >= 0.000001) continue;
      if (conflictingIsin(gain, sell)) {
        isinConflict = true;
        continue;
      }
      // An execution time matters even when no other sale claims it.
      // A date-only row cannot replace contradictory timed evidence.
      if (!sameSellIdentity(gain, sell) && (owner.timed || hasTimedRow ||
          (lightyearTimestampSeconds(gain.date) !== null && lightyearTimestampSeconds(sell.datetime) !== null))) {
        timeConflict = true;
        continue;
      }

      // The consideration can carry a converted fee finer than a cent: the strict EUR 0.02 bound is
      // decided exactly on the unrounded values (Astra EV3 P5).
      if (withinStrictTwoCents(gain.proceeds_eur, consideration)) {
        exactMatches.push(i);
      } else if (withinProceedsTolerance(consideration, gain.proceeds_eur)) {
        tolerantMatches.push(i);
      } else {
        outsideMatches.push(i);
      }
    }

    const eligibleMatches = [...exactMatches, ...tolerantMatches];

    if (eligibleMatches.length === 1 && ownersByGain[eligibleMatches[0]!]!.count !== 1) {
      warn(sell, `Ambiguous gains report match for sell ${sell.reference}: another sale could claim the same cost basis. Review manually.`);
    } else if (eligibleMatches.length === 1) {
      const idx = eligibleMatches[0]!;
      const gain = gains[idx]!;
      if (tolerantMatches.length === 1) {
        warn(sell,
          `Inexact gains report match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}): ` +
          `proceeds differ (sell ${roundMoney(consideration)} EUR vs gains ${gain.proceeds_eur} EUR, likely FX rounding). ` +
          `Using date+ticker+qty match; verify cost basis.`
        );
      }
      result.set(sell.reference, gains[idx]!);
      consumedGains.add(idx);
    } else if (eligibleMatches.length > 1) {
      warn(sell,
        `Ambiguous gains report match for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}): ` +
        `${eligibleMatches.length} gains rows match date+ticker+qty within proceeds tolerance. ` +
        `Skipping — verify cost basis manually and book the journal by hand.`
      );
      // Don't book — ambiguous cost basis is worse than missing it.
    } else if (outsideMatches.length > 0) {
      // Decided after every stronger match has claimed its row (see below).
      outsideTolerance.push({ sell, consideration });
    } else if (timeConflict) {
      warn(sell, `Gains report execution time differs for sell ${sell.reference} at ${sell.datetime}. Check the statement and capital gains file.`);
    } else if (isinConflict) {
      warn(sell, `Gains report candidate for sell ${sell.reference} names another ISIN. Review the security and cost basis manually.`);
    }
  }

  // Exact-identity fallback, run last so it never takes a row a proceeds or
  // sell_in match owns, and never depends on statement order.
  for (const { sell, consideration } of outsideTolerance) {
    const identity = timedRows.get(sell)!;
    const idx = normalizedCurrency(sell.ccy) !== "EUR" && identity.length === 1 ? identity[0] : undefined;
    if (idx !== undefined && !contested(gains[idx]!) && !consumedGains.has(idx) && withinProceedsTolerance(consideration, gains[idx]!.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)) {
      const gain = gains[idx]!;
      warn(sell,
        `Gains report match by exact identity for sell ${sell.reference} (${sell.ticker} x${sell.quantity} at ${sell.datetime}): ` +
        `proceeds differ beyond rounding (sell ${roundMoney(consideration)} EUR vs gains ${roundMoney(gain.proceeds_eur)} EUR — ` +
        `Lightyear's gains rate vs the conversion's dealt rate). Cost basis taken from that row; the gain uses the EUR received.`
      );
      result.set(sell.reference, gain);
      consumedGains.add(idx);
      continue;
    }
    warn(sell,
      `Gains report candidates for sell ${sell.reference} (${sell.ticker} x${sell.quantity} on ${sell.date}, ` +
      `sell proceeds ${roundMoney(consideration)} EUR) are outside proceeds tolerance. ` +
      `Skipping — manual review is required before booking.`
    );
  }

  return result;
}

// ---- Trades projection ------------------------------------------------------

export interface TradeResultRow {
  reference: string;
  ticker: string;
  type: string;
  date: string;
  eur_amount: number;
  /** would_create / created, …; an exchange without a fee or a difference needs no entry: no_entry_needed. */
  status: string;
  journal_id?: number;
  cost_basis?: number;
  gain_loss?: number;
  lightyear_capital_gains_eur?: number;
  skip_reason?: string;
  candidate_journal_ids?: number[];
  /** A row settled through the USD pool (plan Q3/Q4). */
  pool?: TradeResultPool;
  /** Realised FX of the pool part (relief − ECB or dealt value). */
  fx_result?: { account: number; amount: number; kind: "gain" | "loss" };
  purchase_fees?: PurchaseFees;
  conversion_fee?: ConversionFee;
}

/** Where the fee of an exchange into dollars goes, and the purchase that it was made for. */
export interface ConversionFee { share_cost_eur?: number; expenses_eur?: number; purchase_reference?: string }

/** The two fees of a purchase and where each goes. The exchange counts only when it was made for this purchase. */
export interface PurchaseFees { order_fee_eur?: number; order_fee_to?: "share_cost" | "expenses"; exchange_fee_eur?: number; exchange_fee_to?: "share_cost" | "expenses" }
export function purchaseFees(order: number, orderInCost: boolean, exchange = 0, exchangeInCost = false): { purchase_fees?: PurchaseFees } {
  return order > 0 || exchange > 0 ? { purchase_fees: {
    ...(order > 0 ? { order_fee_eur: order, order_fee_to: orderInCost ? "share_cost" : "expenses" } : {}),
    ...(exchange > 0 ? { exchange_fee_eur: exchange, exchange_fee_to: exchangeInCost ? "share_cost" : "expenses" } : {}),
  } } : {};
}

/** USD-pool evidence of a trades-run row (references wrapped at output). */
export interface TradeResultPool {
  kind: "sell_in" | "buy_relief" | "conversion_out" | "conversion_in";
  /** The conversion itself. Null for a trade. */
  conversion_reference: string | null;
  /** USD entering (> 0) or leaving (< 0) the pool. */
  pool_usd: number;
  /** EUR entering the pool (a sale at ECB, a conversion at its EUR amount without the fee) or relieved from it. */
  pool_eur: number;
  /** Buys: the purchase at the ECB rate. */
  pool_ecb_eur?: number;
  /** Buys and conversions: the carrying value relieved. */
  relief_eur?: number;
  /** Sells and buys: the frozen ECB outcome; conversions use their dealt EUR leg. */
  ecb?: { rate: string; rate_date: string; requested_date: string };
  fx_rate_text?: string;
}

export interface TradeCommand {
  conversion_reference?: string;
  gains_method?: CostMethod;
  at_par?: true;
  /** The keys of the movements that a monthly entry books. */
  members?: string[];
  cost_basis?: OrderCostBasis;
  reporting_method?: ReportingMethod;
  isin?: string;
  reference: string;
  date: string;
  ticker: string;
  tradeType: "Buy" | "Sell" | "Conversion" | "Mixed";
  title: string;
  postings: LyPosting[];
  resultRow: TradeResultRow;
  auditSummary: string;
  auditDetails: Record<string, unknown>;
  /** Review fields without postings; see reviewProjectionWithPostings. */
  reviewProjection: PlanRecord;
  /** What it does to the kept USD, for the fingerprint. */
  pool?: PlanRecord;
}

export type PlannedTradeRow =
  | { kind: "command"; command: TradeCommand }
  | { kind: "result"; row: TradeResultRow };

export interface TradesProjection {
  cost_basis?: CostBasisSummary;
  /** Owner-confirmed change of the company's cost method at a financial-year start. */
  methodChange?: CostMethodChangeReview;
  /** The company's cost method after this plan, saved before its first journal. */
  costMethod?: import("./cost-method.js").CostMethodPlan;
  /** Where purchase fees go in this plan. Saved with it unless it is saved already. */
  feeMethod?: FeeMethodPlan;
  /** The owner's statement of the method used until now. */
  methodStatement?: string;
  /** A sale takes its cost from a gains report whose method nobody has named. */
  gainsMethodMissing?: true;
  planned: PlannedTradeRow[];
  commands: TradeCommand[];
  duplicates: Array<{ reference: string; ticker: string; date: string }>;
  warnings: string[];
  accounts: { investment: number; broker: number; gain: number; loss: number; fee: number };
  totalTrades: number;
  newEntries: number;
  /** FX warnings dropped because the row is already booked or its ticker skipped. */
  suppressedWarnings?: LightyearSuppressedWarnings;
  /** Questions about entries made by hand. */
  ownEntries?: EntryQuestion[];
  /** What this plan saves about the account before its first journal. */
  facts?: AccountFact[];
  /** The movements of a monthly entry. */
  month?: { month: string; details_sha256: string; rows: import("./monthly-mixed.js").MonthRow[] } & Record<string, unknown>;
  /** The recorded booking frequency of the touched months (tool payload only). */
  bookingFrequency?: Record<string, unknown>;
  /** Lightyear MCP rows held from per-trade booking (tool payload only). */
  mcpHeld?: Array<{ reference: string; type: string; date: string; ticker: string; ccy: string; amount: number; reason: string }>;
}

interface TradesProjectionParams {
  /** Cost method of the broker gains report the sales use. */
  gains_method?: CostMethod;
  /** The cost of the orders, when it is calculated from the positions. */
  costs?: ReadonlyMap<string, OrderCostBasis>;
  reporting_method?: FeePolicy;
  /** Purchases whose entry holds the fee of their own exchange in expenses (exchangeFees). Only a calculation of booked ones has them. */
  expensed?: ReadonlySet<string>;
  /** The fees of exchanges into dollars that were made for one purchase, by purchase. */
  dollarFees?: ReadonlyMap<string, DollarFee>;
  trades: InvestmentTrade[];
  gainsMap: ReadonlyMap<string, CapitalGainsRow>;

  seedWarnings: string[];
  gainsRows: readonly CapitalGainsRow[] | null;
  investment_account: number;
  investment_dimension_id?: number;
  broker_account: number;
  broker_dimension_id?: number;
  gainAccount: number;
  lossAccount: number;
  feeAccount: number;
  /** Realised FX (8500). */
  fxAccount: number;
  /** Conversions between EUR and USD to book, valued or held. */
  conversions?: PoolConversion[];
}

/** Statement content of a trade row: same-reference rows collapse only when it is identical. */
export function tradeContent(t: InvestmentTrade): string {
  return JSON.stringify([
    t.broker_reference ?? "", t.datetime, t.ticker, t.isin, t.type, t.quantity, t.ccy, t.price_per_share, t.gross_amount_ccy, t.fee_eur,
  ]);
}

/** A planned row with its place in the pool's order. */
interface PlacedRow { order: PoolOrder; row: PlannedTradeRow }

const usdOf = ({ type, pool }: InvestmentTrade) => pool === undefined ? 0 : type === "Buy" ? -pool.pool_usd_cents : pool.pool_usd_cents;

/**
 * Planned rows of the run's conversions between EUR and USD: D fee, ±FX, one
 * broker line (EUR cash and pool value together). Without a fee and FX there is
 * nothing to put in a journal.
 */
function conversionPlannedRows(
  params: TradesProjectionParams,
  warnings: string[],
): PlacedRow[] {
  const rows: PlacedRow[] = [];
  const brokerDim = params.broker_dimension_id ? { accounts_dimensions_id: params.broker_dimension_id } : {};
  const investmentDim = params.investment_dimension_id ? { accounts_dimensions_id: params.investment_dimension_id } : {};
  const feeOf = new Map([...params.dollarFees?.values() ?? []].map(fee => [fee.conversion.reference, fee]));
  const cents = (value: number) => value / 100;
  for (const conversion of params.conversions ?? []) {
    const base = { reference: conversion.reference, ticker: "", type: "Conversion", date: conversion.date };
    const push = (row: PlannedTradeRow) => rows.push({ order: eventOrder(conversion.reference, conversion.ts, conversion.usd_cents), row });
    const valuation = conversion.valuation;
    if (!valuation || conversion.review_reason !== null || conversion.legs === null) {
      const reason = conversion.review_reason ?? fxReason("usd_pool_unavailable");
      warnings.push(fxReviewWarning(conversion.reference, reason));
      push({ kind: "result", row: { ...base, eur_amount: 0, status: "skipped", skip_reason: reason.message } });
      continue;
    }
    const into = conversion.usd_cents > 0, kind = into ? "conversion_in" as const : "conversion_out" as const;
    const postings: LyPosting[] = [];
    const link = feeOf.get(conversion.reference), inCost = link?.in_cost ?? 0, spent = conversion.fee_eur_cents - inCost;
    // The share would not have been bought without this exchange, so at cost its fee belongs to the share (RTJ 3). The dollars stay unpaired.
    if (inCost > 0) postings.push({ accounts_id: params.investment_account, ...investmentDim, type: "D", amount: cents(inCost) });
    if (spent > 0) postings.push({ accounts_id: params.feeAccount, type: "D", amount: cents(spent) });
    if (valuation.fx_eur_cents > 0) postings.push({ accounts_id: params.fxAccount, type: "D", amount: cents(valuation.fx_eur_cents) });
    if (valuation.fx_eur_cents < 0) postings.push({ accounts_id: params.fxAccount, type: "C", amount: cents(-valuation.fx_eur_cents) });
    if (valuation.broker_net_cents > 0) postings.push({ accounts_id: params.broker_account, ...brokerDim, type: "D", amount: cents(valuation.broker_net_cents) });
    if (valuation.broker_net_cents < 0) postings.push({ accounts_id: params.broker_account, ...brokerDim, type: "C", amount: cents(-valuation.broker_net_cents) });
    const journalFree = postings.length === 0;
    const fxResult = valuation.fx_eur_cents === 0
      ? undefined
      : { account: params.fxAccount, amount: cents(Math.abs(valuation.fx_eur_cents)), kind: valuation.fx_eur_cents > 0 ? "loss" as const : "gain" as const };
    const resultRow: TradeResultRow = {
      ...base, eur_amount: cents(Math.abs(conversion.eur_cents)), status: journalFree ? "no_entry_needed" : "would_create",
      pool: {
        kind, conversion_reference: conversion.reference,
        pool_usd: cents(conversion.usd_cents), pool_eur: cents(valuation.pool_eur_cents), ...(into ? {} : { relief_eur: cents(-valuation.pool_eur_cents) }),
      },
      ...(fxResult ? { fx_result: fxResult } : {}),
      ...(into && conversion.fee_eur_cents > 0 ? { conversion_fee: { ...(inCost > 0 ? { share_cost_eur: cents(inCost) } : {}), ...(spent > 0 ? { expenses_eur: cents(spent) } : {}), ...(link ? { purchase_reference: link.purchase.reference } : {}) } } : {}),
    };
    const poolRecord = stripUndefinedDeep({
      kind, usd_cents: conversion.usd_cents, eur_cents: conversion.eur_cents,
      fee_eur_cents: conversion.fee_eur_cents, pool_eur_cents: valuation.pool_eur_cents, fx_eur_cents: valuation.fx_eur_cents,
      broker_net_cents: valuation.broker_net_cents,
    }) as PlanRecord;
    if (journalFree) { push({ kind: "result", row: resultRow }); continue; }
    const usdText = `${cents(Math.abs(conversion.usd_cents)).toFixed(2)} USD`, eurText = `${cents(Math.abs(conversion.eur_cents)).toFixed(2)} EUR`;
    const command: TradeCommand = {
      reference: conversion.reference, date: conversion.date, ticker: "", tradeType: "Conversion",
      title: into ? `Lightyear Conversion: ${eurText} → ${usdText} (USD-sse)${inCost > 0 ? shareFeeTitle(link!.purchase.reference) : ""}`
        : `Lightyear Conversion: ${usdText} → ${eurText} (USD-st, kursivahe ${cents(-valuation.fx_eur_cents)} EUR)`,
      postings, resultRow,
      auditSummary: into ? `Lightyear EUR→USD conversion: ${usdText} kept at ${cents(valuation.pool_eur_cents)} EUR`
        : `Lightyear USD→EUR conversion: ${usdText} relieved at ${cents(-valuation.pool_eur_cents)} EUR, FX ${cents(-valuation.fx_eur_cents)} EUR`,
      auditDetails: { effective_date: conversion.date, type: "Conversion", pool: poolRecord, postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })) },
      reviewProjection: stripUndefinedDeep({ ...base, eur_amount: resultRow.eur_amount, pool: poolRecord, conversion_fee: resultRow.conversion_fee }) as PlanRecord,
      pool: poolRecord,
    };
    push({ kind: "command", command });
  }
  return rows;
}

export function computeTradesProjection(params: TradesProjectionParams): TradesProjection {
  const {
    trades, gainsMap, investment_account, investment_dimension_id,
    broker_account, broker_dimension_id, gainAccount, lossAccount, feeAccount,
  } = params;

  const warnings: string[] = [...params.seedWarnings];
  // A date that is not a real calendar day (31/02/2026, a non-DD/MM/YYYY token)
  // would otherwise flow verbatim into the journal's effective_date, so such a
  // trade is routed to review (it still owns its paired conversion).
  const bookingReadiness = (t: InvestmentTrade): TradeIntrinsicReadiness =>
    statementDay(t.datetime) === null
      ? { kind: "review_required", reason: fxReason("invalid_date") }
      : t.pool?.valuation && t.fx_review_reason === null
        ? { kind: "ready", converted_trade_fee_eur: t.pool.valuation.fee_eur_cents / 100 }
        : classifyTradeIntrinsicReadiness(t);
  const newTrades = [...trades];
  // Within one second, commands follow the order the USD pool projection values in, so execution and
  // the conversion merge below use that same order (review 2026-11-01 #5).
  newTrades.sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime) ||
    compareOrder(eventOrder(a.reference, 0, usdOf(a)), eventOrder(b.reference, 0, usdOf(b))));

  const planned: PlannedTradeRow[] = [];
  const commands: TradeCommand[] = [];

  const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
  const investmentDim = investment_dimension_id ? { accounts_dimensions_id: investment_dimension_id } : {};

  for (const trade of newTrades) {
    const capitalize = !trade.cash_equivalent && feeMethodOn(params.reporting_method, trade.date) === "efs_micro_abridged_cost";
    if (capitalize && trade.type === "Sell" && !params.costs && !(trade.cash_equivalent && trade.ccy === "EUR")) {
      const reason = fxReason("micro_sale_carrying_value");
      if (trade.fx_review_reason?.code !== reason.code) warnings.push(fxReviewWarning(trade.reference, reason));
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: 0, status: "skipped", skip_reason: reason.message,
      } });
      continue;
    }
    const readiness = bookingReadiness(trade);
    if (readiness.kind === "review_required") {
      if (trade.fx_review_reason === null) {
        warnings.push(fxReviewWarning(trade.reference, readiness.reason, trade.conversion_ref ?? undefined));
      }
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: 0, status: "skipped", skip_reason: readiness.reason.message,
      } });
      continue;
    }

    const tradeFeeEur = readiness.converted_trade_fee_eur;
    const postings: LyPosting[] = [];
    const disposal = trade.type === "Sell" ? params.costs?.get(trade.reference) : undefined;

    const valuation = trade.pool?.valuation;
    if (trade.pool && valuation) {
      const pool = trade.pool;
      const cents = (value: number) => value / 100;
      const ecb = { rate: valuation.ecb.rate, rate_date: valuation.ecb.rate_date, requested_date: valuation.ecb.requested_date };
      const fxRateText = `${ecb.rate} USD/EUR ECB ${ecb.rate_date}`;
      const poolUsd = cents(pool.pool_usd_cents);
      if (valuation.kind === "sell_in") {
        // Sell kept in USD (plan Q3): D broker net at ECB, D fee at ECB, C investment
        // at the reconciled carrying value or broker basis. Gain/loss balances the journal.
        const gainEntry = gainsMap.get(trade.reference);
        const costCents = disposal?.carrying_cents ?? (gainEntry ? moneyToSafeCents(gainEntry.cost_basis_eur) : null);
        const gainCents = costCents === null ? null : valuation.consideration_eur_cents - costCents;
        if (costCents === null || gainCents === null) {
          planned.push({ kind: "result", row: {
            reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
            eur_amount: 0, status: "skipped", skip_reason: FX_REVIEW_MESSAGES.trade_amount_conflict,
          } });
          continue;
        }
        postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: cents(valuation.net_eur_cents) });
        if (valuation.fee_eur_cents > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: cents(valuation.fee_eur_cents) });
        if (gainCents < 0) postings.push({ accounts_id: lossAccount, type: "D", amount: cents(-gainCents) });
        if (costCents > 0) postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: cents(costCents) });
        if (gainCents > 0) postings.push({ accounts_id: gainAccount, type: "C", amount: cents(gainCents) });
        const gainLoss = cents(gainCents);
        const lightyearGainLoss = gainEntry ? roundMoney(gainEntry.capital_gains_eur) : gainLoss;
        const resultRow: TradeResultRow = {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: cents(valuation.consideration_eur_cents), status: "would_create", cost_basis: cents(costCents), gain_loss: gainLoss,
          ...(lightyearGainLoss !== gainLoss ? { lightyear_capital_gains_eur: lightyearGainLoss } : {}),
          pool: { kind: "sell_in", conversion_reference: null, pool_usd: poolUsd, pool_eur: cents(valuation.net_eur_cents), ecb, fx_rate_text: fxRateText },
        };
        const poolRecord = {
          kind: "sell_in", usd_cents: pool.pool_usd_cents, eur_fixed_cents: valuation.net_eur_cents, fx_eur_cents: 0,
          ecb: { ...ecb, series: valuation.ecb.series },
          ...(gainEntry ? { gains_match: { date: gainEntry.date, quantity: gainEntry.quantity, cost_basis_cents: costCents } } : { disposal }),
        } as unknown as PlanRecord;
        commands.push({
          reference: trade.reference, date: trade.date, ticker: trade.ticker, isin: trade.isin, tradeType: "Sell",
          title: `Lightyear Sell: ${trade.quantity.toFixed(6)} ${trade.ticker} (${poolUsd.toFixed(2)} ${trade.ccy} jääb USD-sse, ECB ${ecb.rate}) kasum/kahjum ${gainLoss >= 0 ? "+" : ""}${gainLoss} EUR`,
          postings, resultRow,
          auditSummary: `Lightyear Sell kept in USD: ${trade.ticker} ${trade.quantity} @ ${cents(valuation.consideration_eur_cents)} EUR (ECB), gain/loss ${gainLoss} EUR`,
          auditDetails: {
            effective_date: trade.date, ticker: trade.ticker, type: "Sell", amount: cents(valuation.consideration_eur_cents),
            cost_basis: cents(costCents), gain_loss: gainLoss, pool: poolRecord,
            postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
          },
          reviewProjection: stripUndefinedDeep({
            reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
            eur_amount: cents(valuation.consideration_eur_cents), cost_basis: cents(costCents), gain_loss: gainLoss, pool: poolRecord,
          }) as PlanRecord,
          pool: poolRecord,
        });
        planned.push({ kind: "command", command: commands[commands.length - 1]! });
        continue;
      }
      const exchange = params.dollarFees?.get(trade.reference);
      // The broker leg reverses sign if the confirmed carrying value is negative.
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "D", amount: cents(capitalize ? valuation.total_eur_cents : valuation.investment_eur_cents) });
      if (!capitalize && valuation.fee_eur_cents > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: cents(valuation.fee_eur_cents) });
      if (valuation.fx_eur_cents > 0) postings.push({ accounts_id: params.fxAccount, type: "D", amount: cents(valuation.fx_eur_cents) });
      if (valuation.fx_eur_cents < 0) postings.push({ accounts_id: params.fxAccount, type: "C", amount: cents(-valuation.fx_eur_cents) });
      postings.push({ accounts_id: broker_account, ...brokerDim, type: valuation.relief_eur_cents < 0 ? "D" : "C", amount: cents(Math.abs(valuation.relief_eur_cents)) });
      const title = `Lightyear Buy: ${trade.quantity.toFixed(6)} ${trade.ticker} (${poolUsd.toFixed(2)} ${trade.ccy} USD-st, ECB ${ecb.rate})`;
      const fxResult = valuation.fx_eur_cents === 0
        ? undefined
        : { account: params.fxAccount, amount: cents(Math.abs(valuation.fx_eur_cents)), kind: valuation.fx_eur_cents > 0 ? "loss" as const : "gain" as const };
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: cents(valuation.total_eur_cents), status: "would_create",
        pool: {
          kind: "buy_relief",
          conversion_reference: null,
          pool_usd: -poolUsd,
          pool_eur: -cents(valuation.relief_eur_cents),
          pool_ecb_eur: cents(valuation.total_eur_cents),
          relief_eur: cents(valuation.relief_eur_cents),
          ecb,
          fx_rate_text: fxRateText,
        },
        ...(fxResult ? { fx_result: fxResult } : {}),
        ...purchaseFees(cents(valuation.fee_eur_cents), capitalize, cents(exchange?.in_cost || exchange?.cents || 0), !!exchange?.in_cost),
      };
      const poolRecord = {
        kind: "buy_relief",
        usd_cents: -pool.pool_usd_cents,
        relief_eur_cents: valuation.relief_eur_cents,
        fx_eur_cents: valuation.fx_eur_cents,
        ecb: { ...ecb, series: valuation.ecb.series },
      } as unknown as PlanRecord;
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, isin: trade.isin, tradeType: "Buy",
        title, postings, resultRow,
        auditSummary: `Lightyear Buy: ${trade.ticker} ${trade.quantity} @ ${cents(valuation.total_eur_cents)} EUR (${poolUsd} USD from the USD pool)`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Buy", amount: cents(valuation.total_eur_cents),
          pool: poolRecord, ...(fxResult ? { fx_result: fxResult } : {}),
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Buy", date: trade.date,
          eur_amount: cents(valuation.total_eur_cents), pool: poolRecord, fx_result: fxResult,
        }) as PlanRecord,
        pool: poolRecord,
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    if (trade.type === "Buy") {
      // EUR gross and the paired FX leg’s EUR net both include the order fee, but not the fee of the exchange. That exchange was made
      // for this purchase only, so at cost its fee belongs to the share as well (RTJ 3: it would not have arisen without the purchase).
      const totalCashOutEur = roundMoney(trade.eur_amount + trade.fx_fee_eur), exchangeFeeInCost = capitalize && !params.expensed?.has(trade.reference);
      const investmentCostEur = !capitalize ? roundMoney(trade.eur_amount - tradeFeeEur) : exchangeFeeInCost ? totalCashOutEur : trade.eur_amount;
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "D", amount: investmentCostEur });
      if (trade.fx_fee_eur > 0 && !exchangeFeeInCost) postings.push({ accounts_id: feeAccount, type: "D", amount: trade.fx_fee_eur });
      if (!capitalize && tradeFeeEur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: tradeFeeEur });
      postings.push({ accounts_id: broker_account, ...brokerDim, type: "C", amount: totalCashOutEur });
      const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
      const title = `Lightyear Buy: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo}`;
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: trade.eur_amount, status: "would_create", ...purchaseFees(tradeFeeEur, capitalize, trade.fx_fee_eur, exchangeFeeInCost),
      };
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, isin: trade.isin, tradeType: "Buy",
        title, postings, resultRow,
        auditSummary: `Lightyear Buy: ${trade.ticker} ${trade.quantity} @ ${trade.eur_amount} EUR`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Buy", amount: trade.eur_amount,
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Buy", date: trade.date,
          eur_amount: trade.eur_amount,
        }) as PlanRecord,
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    // Sell
    const gainEntry = gainsMap.get(trade.reference);
    if (!gainEntry && trade.cash_equivalent) {
      if (trade.ccy !== "EUR") {
        planned.push({ kind: "result", row: {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: trade.eur_amount, status: "skipped",
          skip_reason: "Non-EUR cash-equivalent sell needs a cost-basis source to avoid FX drift. Provide a capital_gains_file entry for this trade's reference, or remove its ticker from skip_tickers only when cost basis is known. (See the wrapped reference/ticker fields on this row.)",
        } });
        continue;
      }
      // An unmatched sale may have contradictory or ambiguous evidence. Only
      // assume par when the report has no same-day evidence for this fund.
      const isin = trade.isin.trim().toUpperCase();
      if (params.gainsRows?.some(gain => parseLightyearDate(gain.date) === trade.date &&
        (gain.ticker.trim().toUpperCase() === trade.ticker.trim().toUpperCase() ||
          (isin !== "" && gain.isin.trim().toUpperCase() === isin)))) {
        planned.push({ kind: "result", row: {
          reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
          eur_amount: trade.eur_amount, status: "skipped",
          skip_reason: "Conflicting or ambiguous gains report evidence for this cash-equivalent sale. Review the capital gains file before booking.",
        } });
        continue;
      }
      const proceeds = roundMoney(trade.eur_amount);
      postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: proceeds });
      postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: proceeds });
      const sellTradeFees = tradeFeeEur;
      if (sellTradeFees > 0) {
        postings.push({ accounts_id: feeAccount, type: "D", amount: sellTradeFees });
        postings.push({ accounts_id: broker_account, ...brokerDim, type: "C", amount: sellTradeFees });
      }
      const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
      const title = `Lightyear Cash-Equivalent Sell: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo}`;
      const resultRow: TradeResultRow = {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: proceeds, status: "would_create", cost_basis: proceeds, gain_loss: 0,
      };
      commands.push({
        reference: trade.reference, date: trade.date, ticker: trade.ticker, isin: trade.isin, tradeType: "Sell",
        at_par: true, title, postings, resultRow,
        auditSummary: `Lightyear cash-equivalent sell: ${trade.ticker} ${trade.quantity} @ ${proceeds} EUR`,
        auditDetails: {
          effective_date: trade.date, ticker: trade.ticker, type: "Sell", amount: proceeds, gain_loss: 0,
          postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
        },
        reviewProjection: stripUndefinedDeep({
          reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
          eur_amount: proceeds, cost_basis: proceeds, gain_loss: 0,
        }) as PlanRecord,
      });
      planned.push({ kind: "command", command: commands[commands.length - 1]! });
      continue;
    }

    if (!disposal && (!gainEntry || moneyToSafeCents(gainEntry.cost_basis_eur) === null)) {
      planned.push({ kind: "result", row: {
        reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
        eur_amount: trade.eur_amount, status: "skipped",
        skip_reason: gainEntry ? "Unsafe broker cost basis. Review the capital gains file before booking."
          : "Sale needs a cost basis. Supply reconciled opening holdings in cost_basis for calculated FIFO or weighted_average, or capital_gains_file for the broker's cost.",
      } });
      continue;
    }

    // The broker account receives the cash the statement shows: a EUR sell's
    // net (gross − trade fee), an FX sell's EUR conversion leg (already net of
    // both fees). The fees are expensed, the investment account is relieved at
    // its reconciled carrying value or broker basis, and the realised gain/loss is the balancing
    // figure — so any FX-rate gap to Lightyear's own `Capital Gains (EUR)` lands
    // in the gain rather than overstating or shorting the broker balance.
    const costBasis = disposal ? disposal.carrying_cents / 100 : roundMoney(gainEntry!.cost_basis_eur);
    const cashEur = roundMoney(normalizedCurrency(trade.ccy) === "EUR" ? trade.eur_amount - tradeFeeEur : trade.eur_amount);
    const proceeds = roundMoney(cashEur + tradeFeeEur + trade.fx_fee_eur);
    const gainLoss = roundMoney(proceeds - costBasis);
    postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: cashEur });
    if (costBasis > 0) postings.push({ accounts_id: investment_account, ...investmentDim, type: "C", amount: costBasis });
    if (gainLoss > 0) postings.push({ accounts_id: gainAccount, type: "C", amount: gainLoss });
    else if (gainLoss < 0) postings.push({ accounts_id: lossAccount, type: "D", amount: Math.abs(gainLoss) });
    if (trade.fx_fee_eur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: trade.fx_fee_eur });
    if (tradeFeeEur > 0) postings.push({ accounts_id: feeAccount, type: "D", amount: tradeFeeEur });
    const lightyearGainLoss = gainEntry ? roundMoney(gainEntry.capital_gains_eur) : gainLoss;
    const fxInfo = trade.fx_rate ? ` (${trade.ccy} FX ${trade.fx_rate})` : "";
    const title = `Lightyear Sell: ${trade.quantity.toFixed(6)} ${trade.ticker}${fxInfo} kasum/kahjum ${gainLoss >= 0 ? "+" : ""}${gainLoss} EUR`;
    const resultRow: TradeResultRow = {
      reference: trade.reference, ticker: trade.ticker, type: trade.type, date: trade.date,
      eur_amount: proceeds, status: "would_create", cost_basis: costBasis, gain_loss: gainLoss,
      ...(lightyearGainLoss !== gainLoss ? { lightyear_capital_gains_eur: lightyearGainLoss } : {}),
    };
    commands.push({
      reference: trade.reference, date: trade.date, ticker: trade.ticker, isin: trade.isin, tradeType: "Sell",
      title, postings, resultRow,
      auditSummary: `Lightyear Sell: ${trade.ticker} ${trade.quantity} @ ${proceeds} EUR, gain/loss ${gainLoss} EUR`,
      auditDetails: {
        effective_date: trade.date, ticker: trade.ticker, type: "Sell",
        amount: proceeds, cost_basis: costBasis, gain_loss: gainLoss,
        postings: postings.map(p => ({ accounts_id: p.accounts_id, type: p.type, amount: p.amount })),
      },
      reviewProjection: stripUndefinedDeep({
        reference: trade.reference, ticker: trade.ticker, type: "Sell", date: trade.date,
        eur_amount: proceeds, cost_basis: costBasis, gain_loss: gainLoss,
      }) as PlanRecord,
    });
    planned.push({ kind: "command", command: commands[commands.length - 1]! });
  }

  const conversionRows = conversionPlannedRows(params, warnings);
  if (conversionRows.length) {
    if (planned.length !== newTrades.length) throw new Error("trades projection: one planned row per trade expected");
    let lastTs = Number.NEGATIVE_INFINITY;
    const placed = planned.map((row, index): PlacedRow => {
      const trade = newTrades[index]!;
      lastTs = lightyearTimestampSeconds(trade.datetime) ?? lastTs;
      return { order: eventOrder(trade.reference, lastTs, usdOf(trade)), row };
    });
    planned.splice(0, planned.length, ...[...placed, ...conversionRows]
      .sort((a, b) => compareOrder(a.order, b.order)).map(entry => entry.row));
  }
  commands.splice(0, commands.length, ...planned.flatMap(row => row.kind === "command" ? [row.command] : []));

  const linked = new Map(newTrades.map(t => [t.reference, t.conversion_ref]));
  for (const command of commands) {
    const conversion = linked.get(command.reference);
    if (command.tradeType !== "Conversion" && conversion) {
      command.conversion_reference = conversion;
      command.reviewProjection = { ...command.reviewProjection, conversion_reference: conversion };
    }
  }

  for (const command of commands) {
    const reporting_method = feeMethodOn(params.reporting_method, command.date);
    // A cash fund is money, so the treatment of shares says nothing about it.
    if (!reporting_method || command.tradeType === "Conversion" || isCashEquivalentTicker(command.ticker)) continue;
    command.reporting_method = reporting_method;
    const basis = params.costs?.get(command.reference);
    if (basis) {
      command.cost_basis = basis;
      command.title += methodTitle(basis.method);
      command.reviewProjection = { ...command.reviewProjection, cost_basis_detail: basis, isin: command.isin! };
      command.auditDetails.cost_basis_detail = basis;
    }
    if (command.tradeType === "Buy" || command.cost_basis) command.title += " [" + reporting_method + "]";
    command.reviewProjection = { ...command.reviewProjection, reporting_method };
    command.auditDetails.reporting_method = reporting_method;
  }
  if (params.gains_method) for (const command of commands) {
    // A cash fund sold at par has no row in the report and uses no cost from it.
    if (command.tradeType !== "Sell" || !gainsMap.has(command.reference)) continue;
    command.gains_method = params.gains_method;
    command.auditDetails.gains_method = params.gains_method;
    command.reviewProjection = { ...command.reviewProjection, gains_method: params.gains_method };
    if (params.gains_method === "weighted_average" && command.title.startsWith("Lightyear Sell: ")) command.title += AVERAGE_COST_TITLE;
  }
  const gainsMethodMissing = !params.gains_method && commands.some(command => command.tradeType === "Sell" && gainsMap.has(command.reference));
  const skippedSells = planned.filter(p => p.kind === "result" && p.row.status === "skipped" && p.row.type === "Sell" &&
    feeMethodOn(params.reporting_method, p.row.date) !== "efs_micro_abridged_cost");
  if (skippedSells.length > 0 && params.gainsRows === null) {
    warnings.push(
      `${skippedSells.length} sell trade(s) skipped — use reconciled cost_basis for calculated FIFO or weighted_average. For the broker's cost, provide capital_gains_file for the same account and period.`,
    );
  }

  return {
    planned, commands, duplicates: [], warnings,
    accounts: { investment: investment_account, broker: broker_account, gain: gainAccount, loss: lossAccount, fee: feeAccount },
    totalTrades: trades.length,
    newEntries: commands.length,
    ...(gainsMethodMissing ? { gainsMethodMissing } : {}),
  };
}
