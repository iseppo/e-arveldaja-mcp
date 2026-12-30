import type { PoolStatementRow } from "./pool-statement.js";

/** The arithmetic of the USD at Lightyear: cash and the USD cash fund at 1.00 together, at their average EUR cost. All amounts are cents. */

export type UsdPoolReviewCode =
  | "usd_pool_source_unbound"
  | "usd_pool_unavailable"
  | "usd_pool_account_unknown"
  | "usd_pool_event_unregistered"
  | "usd_pool_prerequisite_unbooked"
  | "usd_pool_unsupported_event"
  | "usd_pool_insufficient"
  | "usd_pool_prerequisite_failed"
  | "usd_pool_validation_unavailable"
  | "usd_pool_checkpoint_after_date"
  | "usd_pool_statement_gap"
  | "usd_pool_quantity_mismatch"
  | "usd_pool_fund_price_not_stable"
  | "usd_pool_opening_replay_unproven"
  | "usd_pool_opening_exists"
  | "usd_pool_opening_day"
  | "usd_pool_row_unplaceable";

export const USD_POOL_REVIEW_MESSAGES: Record<UsdPoolReviewCode, string> = {
  usd_pool_source_unbound: "USD amounts and both legs of a USD conversion must be in whole cents. Check the original statement before booking.",
  usd_pool_unavailable: "Cannot check prior Lightyear bookings. Restore the company's rules folder (EARVELDAJA_RULES_DIR, or the .data folder beside EARVELDAJA_RULES_FILE) including its USD history, then preview again. Reconcile existing bookings before proceeding. Never reset history to clear a hold.",
  usd_pool_account_unknown: "The Lightyear account could not be read from the statement file name (AccountStatement-LY-<ACCOUNT>-…); pass lightyear_account.",
  usd_pool_event_unregistered: "Check the draft before valuing the USD. If unrelated, answer its question with books: []. Otherwise check and register the entry first.",
  usd_pool_prerequisite_unbooked: "An earlier USD movement is not booked yet, and the value of this one depends on it. Book that one with these tools first. If the owner has booked it by hand, answer own_entries. If neither fits, confirm a new start (book_lightyear_fx_revaluation, mode \"opening\") with as_of on or after its day and the USD that Lightyear showed then. These tools book nothing up to that day.",
  usd_pool_unsupported_event: "The reading shows a USD movement without a value in EUR (a deposit, withdrawal or fee, or a conversion that is not between EUR and USD), and later USD that leaves depends on it. Book it by hand if the books do not have it, then confirm a new start (book_lightyear_fx_revaluation, mode \"opening\") with as_of on or after its day and the USD that Lightyear showed then. These tools book nothing up to that day.",
  usd_pool_insufficient: "More USD leaves here than there is, so the start or a movement before it is not right.",
  usd_pool_prerequisite_failed: "An earlier USD movement is held, and the value of this one depends on it.",
  usd_pool_validation_unavailable: "The value of the USD could not be calculated, so nothing is booked.",
  usd_pool_checkpoint_after_date: "The USD is already valued or confirmed on a later day. A valuation is never made for an earlier day.",
  usd_pool_statement_gap: "The movements up to this day have not all been read.",
  usd_pool_quantity_mismatch: "The USD worked out from the movements differs from the USD that Lightyear shows for this day. Nothing is booked.",
  usd_pool_fund_price_not_stable: "A trade in the USD cash fund is not priced at exactly 1.00, so its units cannot be counted as USD cash.",
  usd_pool_opening_replay_unproven: "The reading would leave less than zero USD, so it does not start with the account.",
  usd_pool_opening_exists: "A later start is already confirmed. Choose that day or a later one.",
  usd_pool_opening_day: "The start cannot be confirmed like this.",
  usd_pool_row_unplaceable: "A USD row has no valid date and time, so its place among the other movements is unknown.",
};

export type UsdPoolResult<T> = { ok: true; value: T } | { ok: false; code: UsdPoolReviewCode; detail?: string };

/** Round-half-up (away from zero) of numerator / denominator, exact in BigInt. */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("division by zero");
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

/** EUR cents of `usdCents` at an ECB rate string (foreign per EUR), half-up — exact decimal arithmetic. */
export function usdCentsToEurCents(usdCents: number, rate: string): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(rate);
  if (!match || !Number.isSafeInteger(usdCents)) return null;
  const fraction = match[2] ?? "";
  const scaled = BigInt(`${match[1]}${fraction}`);
  if (scaled === 0n) return null;
  const scale = 10n ** BigInt(fraction.length);
  const result = divideRoundHalfUp(BigInt(usdCents) * scale, scaled);
  const asNumber = Number(result);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

/**
 * Relief at average carrying value: carrying × spend / held (half-up cents);
 * EUR left at zero USD belongs to the next valuation, not to later purchases.
 */
export function relieveCents(state: { usd_cents: number; eur_cents: number; residual_cents?: number }, spendUsdCents: number): UsdPoolResult<number> {
  if (!Number.isSafeInteger(spendUsdCents) || spendUsdCents <= 0) return { ok: false, code: "usd_pool_insufficient" };
  if (spendUsdCents > state.usd_cents) return { ok: false, code: "usd_pool_insufficient" };
  const carrying = state.eur_cents - (state.residual_cents ?? 0);
  if (spendUsdCents === state.usd_cents) return { ok: true, value: carrying };
  const relief = Number(divideRoundHalfUp(BigInt(spendUsdCents) * BigInt(carrying), BigInt(state.usd_cents)));
  return Number.isSafeInteger(relief) ? { ok: true, value: relief } : { ok: false, code: "usd_pool_insufficient" };
}

/** A statement leg of a conversion, as normalized (amounts signed as on the statement). */
export interface ConversionLegEvidence {
  ccy: string;
  gross_cents: number;
  fee_cents: number;
  net_cents: number;
  fx_rate: string;
}

/** Statement legs of one conversion reference, sorted by currency; null when not a clean 2-leg EUR/USD pair. */
export function conversionLegsFromRows(
  rows: ReadonlyArray<Pick<PoolStatementRow, "type" | "reference" | "ccy" | "gross_amount" | "fee" | "net_amount" | "fx_rate">>,
  ref: string,
): ConversionLegEvidence[] | null {
  const group = rows.filter(row => row.type === "Conversion" && row.reference === ref);
  const legs: ConversionLegEvidence[] = [];
  for (const row of group) {
    const gross = Math.round(row.gross_amount * 100);
    const fee = Math.round(row.fee * 100);
    const net = Math.round(row.net_amount * 100);
    if (![gross, fee, net].every(Number.isSafeInteger)) return null;
    legs.push({ ccy: row.ccy.trim().toUpperCase(), gross_cents: gross, fee_cents: fee, net_cents: net, fx_rate: String(row.fx_rate) });
  }
  legs.sort((a, b) => (a.ccy < b.ccy ? -1 : a.ccy > b.ccy ? 1 : 0));
  return legs.length === 2 && legs[0]!.ccy === "EUR" && legs[1]!.ccy === "USD" ? legs : null;
}

export interface OpeningReplayRow {
  ts: number | null;
  row_index: number;
  type: string;
  ticker: string;
  ccy: string;
  quantity: number;
  price_per_share: number;
  /** Cash delta of the row in its own currency (Lightyear Net = Gross − Fee convention). */
  cash_delta: number | null;
}

export interface OpeningReplayFailure {
  currency: string;
  reason: "invalid_timestamp" | "fund_price_not_one" | "invalid_fund_quantity" | "invalid_cash_delta" | "negative_cash" | "negative_fund_units";
  ts: number | null;
  row_index?: number;
  value?: number;
  cash_cents?: number;
  fund_units_cents?: number;
}

export interface OpeningReplaySummary {
  usd_cents: number;
  cash_cents: number;
  fund_units_cents: number;
  rows_replayed: number;
  first_row_ts: number | null;
  last_row_ts: number | null;
}

function exactCents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && Math.abs(cents - value * 100) < 1e-6 ? cents : null;
}

/**
 * Opening USD position at `untilTs` (owner Q13): USD cash from every USD row
 * plus cash-fund units valued at exactly 1.00, replayed from the statement's
 * first row on the assumption that it starts from an empty USD position. USD
 * cash or units going negative at any timestamp disproves that assumption.
 */
export function replayUsdOpening(
  rows: readonly OpeningReplayRow[],
  untilTs: number,
  fundTickers: ReadonlySet<string>,
  /** The same replay for another currency's cash + fund units (the opening's EUR position). */
  currency = "USD",
  initial?: Pick<OpeningReplaySummary, "cash_cents" | "fund_units_cents">,
) {
  return replayOpening(rows, untilTs, fundTickers, currency, initial, false);
}

/** Only for comparison against a separately supplied historical cash AND fund
 * close. A cash shortfall may be covered by existing fund units temporarily. */
export function replayEurForHistoricalClose(
  rows: readonly OpeningReplayRow[],
  untilTs: number,
  fundTickers: ReadonlySet<string>,
) {
  return replayOpening(rows, untilTs, fundTickers, "EUR", undefined, true);
}

function replayOpening(
  rows: readonly OpeningReplayRow[],
  untilTs: number,
  fundTickers: ReadonlySet<string>,
  currency: string,
  initial: Pick<OpeningReplaySummary, "cash_cents" | "fund_units_cents"> | undefined,
  historicalClose: boolean,
): { ok: true; value: OpeningReplaySummary } | { ok: false; code: UsdPoolReviewCode; detail: string; failure: OpeningReplayFailure } {
  function failed(reason: OpeningReplayFailure["reason"], row: OpeningReplayRow, value?: number) {
    return {
      ok: false,
      code: reason === "fund_price_not_one" ? "usd_pool_fund_price_not_stable" : "usd_pool_opening_replay_unproven",
      detail: reason === "invalid_timestamp" ? reason : String(row.row_index),
      failure: { currency, reason, ts: row.ts, row_index: row.row_index, ...(Number.isFinite(value) ? { value } : {}) },
    } as const;
  }
  const relevant = rows.filter(row => row.ccy.trim().toUpperCase() === currency);
  const undated = relevant.find(row => row.ts === null);
  if (undated) return failed("invalid_timestamp", undated);
  const ordered = relevant.filter(row => row.ts! <= untilTs).sort((a, b) => a.ts! - b.ts! || a.row_index - b.row_index);
  let cash = initial?.cash_cents ?? 0;
  let units = initial?.fund_units_cents ?? 0;
  for (let index = 0; index < ordered.length;) {
    const ts = ordered[index]!.ts!;
    // Rows sharing one timestamp settle together; only the end of the second is checked.
    for (; index < ordered.length && ordered[index]!.ts === ts; index++) {
      const row = ordered[index]!;
      if (fundTickers.has(row.ticker) && (row.type === "Buy" || row.type === "Sell")) {
        if (row.price_per_share !== 1) return failed("fund_price_not_one", row, row.price_per_share);
        const qty = exactCents(Math.abs(row.quantity));
        if (qty === null) return failed("invalid_fund_quantity", row, row.quantity);
        units += row.type === "Buy" ? qty : -qty;
      }
      if (row.cash_delta !== null) {
        const delta = exactCents(row.cash_delta);
        if (delta === null) return failed("invalid_cash_delta", row, row.cash_delta);
        cash += delta;
      }
    }
    const covered = historicalClose && index < ordered.length && cash + units >= 0;
    if ((cash < 0 && !covered) || units < 0) return {
      ok: false, code: "usd_pool_opening_replay_unproven", detail: String(ts),
      failure: { currency, reason: cash < 0 ? "negative_cash" : "negative_fund_units", ts, cash_cents: cash, fund_units_cents: units },
    };
  }
  return {
    ok: true,
    value: {
      usd_cents: cash + units,
      cash_cents: cash,
      fund_units_cents: units,
      rows_replayed: ordered.length,
      first_row_ts: ordered[0]?.ts ?? null,
      last_row_ts: ordered[ordered.length - 1]?.ts ?? null,
    },
  };
}
