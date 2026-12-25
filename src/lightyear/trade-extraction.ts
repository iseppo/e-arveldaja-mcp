import {
  agreesToCent,
  conversionMatchesTradeDirection,
  convertForeignToEur,
  fxFeeToEur,
  fxReason,
  isCashEquivalentTicker,
  KNOWN_CASH_EQUIVALENT_TICKERS,
  MIN_FX_RATE,
  moneyToPostingSafeCents,
  moneyToSafeCents,
  normalizedCurrency,
  resolveFxPair,
  tradeConversionAmountCcy,
  validateConversionAmounts,
  validateTradeAmounts,
  type FxRateOrientation,
  type FxReviewReason,
} from "./fx.js";
import type { EcbRateRecord } from "../fx/ecb-rates.js";
import { roundMoney } from "../money.js";
import { exactAmountToNumber, exactEuroAmount, sumExactAmounts } from "../money-cents.js";
import type { PoolPairing } from "./pool-statement.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { collectTradeReservedConversionRefs, conversionInOrder, conversionTime, rawStatementDatePrefix, statementDay } from "./conversion-reservations.js";
import { bookedConversionUsers } from "./conversion-facts.js";
import { validOrderAmounts } from "./cost-basis.js";

export interface InvestmentTrade {
  row_index: number;
  date: string;           // YYYY-MM-DD
  datetime: string;       // original DD/MM/YYYY HH:MM:SS for matching
  reference: string;
  ticker: string;
  isin: string;
  type: "Buy" | "Sell";
  quantity: number;
  ccy: string;
  price_per_share: number;
  gross_amount_ccy: number;
  eur_amount: number;     // amount in EUR (after FX if applicable)
  fee_eur: number;
  fx_rate: number | null;
  fx_orientation: FxRateOrientation | null;
  fx_review_reason: FxReviewReason | null;
  fx_fee_eur: number;     // FX conversion fee
  conversion_ref: string | null;
  conversion_row_indexes: number[];
  cash_equivalent: boolean;
  /** A USD trade settled through the USD pool: a sell kept in USD, a buy paid N:1 or 100 % from it (plan Q3). */
  pool?: TradePool;
}

/** Statement evidence of a USD trade settled through the USD pool (integer cents). */
export interface TradePool {
  kind: "sell_in" | "buy_relief";
  ts: number;
  /** The N:1 conversion of a buy; null for a 100 % pool buy and for a sell. */
  conversion_ref: string | null;
  /** USD entering (sell net) or leaving (buy gross − conversion USD gross) the pool. */
  pool_usd_cents: number;
  /** EUR leg net of the N:1 conversion (dealt rate); 0 otherwise. */
  conv_eur_cents: number;
  gross_usd_cents: number;
  fee_usd_cents: number;
  /** Set by book_lightyear_trades once the ECB rate and the pool state are known. */
  valuation?: PoolTradeValuation;
}

export type PoolTradeValuation =
  | {
    kind: "buy_relief";
    ecb: EcbRateRecord;
    pool_ecb_eur_cents: number;
    relief_eur_cents: number;
    total_eur_cents: number;
    fee_eur_cents: number;
    fx_fee_eur_cents: number;
    investment_eur_cents: number;
    /** relief − ECB value: > 0 realised loss, < 0 realised gain. */
    fx_eur_cents: number;
    broker_credit_cents: number;
    snapshot_digest: string;
  }
  | {
    kind: "sell_in";
    ecb: EcbRateRecord;
    /** USD net at ECB: the EUR carrying value entering the pool (broker debit). */
    net_eur_cents: number;
    fee_eur_cents: number;
    /** net + fee at ECB (agrees with the gross at ECB within 1 cent). */
    consideration_eur_cents: number;
    snapshot_digest: string;
  };

export function tradeFeeInEur(trade: {
  ccy: string;
  fee_eur: number;
  fx_rate: number | null;
  fx_orientation: FxRateOrientation | null;
}): number | null {
  if (!Number.isFinite(trade.fee_eur) || trade.fee_eur < 0) return null;
  if (trade.fee_eur === 0) return 0;
  if (normalizedCurrency(trade.ccy) === "EUR") return roundMoney(trade.fee_eur);
  const rate = trade.fx_rate;
  const orientation = trade.fx_orientation;
  if (
    rate === null ||
    !Number.isFinite(rate) ||
    rate < MIN_FX_RATE ||
    (orientation !== "eur_per_foreign" && orientation !== "foreign_per_eur")
  ) return null;
  const convertedFee = convertForeignToEur(trade.fee_eur, rate, orientation);
  return Number.isFinite(convertedFee) ? roundMoney(convertedFee) : null;
}

/**
 * A sell's EUR consideration — the basis of Lightyear's `Proceeds (EUR)`. For a
 * EUR sell `eur_amount` is the gross, which IS the consideration; for an FX sell
 * it is the euros that arrived, already net of the trade fee and the FX fee, so
 * both are added back (an unresolved trade fee counts as zero here and is
 * flagged separately by `trade_fee_unresolved`). The three are added exactly as spelled
 * (Astra EV4): EUR 10 + 0.001 + 0.02 is 10.021, never the float 10.020999999999999 that a
 * proceeds bound would then decide on. NaN when one is not finite or beyond the cent range.
 */
export function sellConsiderationEur(trade: InvestmentTrade): number {
  if (normalizedCurrency(trade.ccy) === "EUR") return trade.eur_amount;
  const sum = sumExactAmounts([trade.eur_amount, trade.fx_fee_eur, tradeFeeInEur(trade) ?? 0].map(exactEuroAmount));
  return sum ? exactAmountToNumber(sum) : Number.NaN;
}

export type TradeIntrinsicReadiness =
  | { kind: "ready"; converted_trade_fee_eur: number }
  | { kind: "review_required"; reason: FxReviewReason };

export function quantityToSafeMicrounits(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const units = Math.round(value * 1_000_000);
  return Number.isSafeInteger(units) ? units : null;
}

/** EUR the trade moves on the broker account, with its sign. Null when the statement alone does not show it. */
export function tradeCashEur(trade: InvestmentTrade): number | null {
  const readiness = classifyTradeIntrinsicReadiness(trade);
  if (trade.pool || readiness.kind !== "ready") return null;
  return trade.type === "Buy" ? -(trade.eur_amount + trade.fx_fee_eur)
    : trade.eur_amount - (normalizedCurrency(trade.ccy) === "EUR" ? readiness.converted_trade_fee_eur : 0);
}

export function classifyTradeIntrinsicReadiness(
  trade: Pick<InvestmentTrade, "type" | "quantity" | "ccy" | "eur_amount" | "fee_eur" | "fx_rate" | "fx_orientation" | "fx_review_reason" | "fx_fee_eur">,
): TradeIntrinsicReadiness {
  if (trade.fx_review_reason !== null) {
    return { kind: "review_required", reason: trade.fx_review_reason };
  }
  if (
    normalizedCurrency(trade.ccy) !== "EUR" &&
    (trade.eur_amount === 0 || trade.fx_rate === null || trade.fx_orientation === null)
  ) {
    return { kind: "review_required", reason: fxReason("trade_fee_unresolved") };
  }
  const convertedTradeFee = tradeFeeInEur(trade);
  if (convertedTradeFee === null) {
    return { kind: "review_required", reason: fxReason("trade_fee_unresolved") };
  }
  const quantityUnits = quantityToSafeMicrounits(trade.quantity);
  const eurAmountCents = moneyToPostingSafeCents(trade.eur_amount);
  const tradeFeeCents = moneyToPostingSafeCents(convertedTradeFee);
  const fxFeeCents = moneyToPostingSafeCents(trade.fx_fee_eur);
  const checkedCentArithmetic = (...values: number[]): number | null => {
    let total = 0;
    for (const value of values) {
      total += value;
      if (!Number.isSafeInteger(total)) return null;
    }
    return total;
  };
  const hasSafeQuantity = Number.isFinite(trade.quantity) && trade.quantity > 0 &&
    quantityUnits !== null;
  const hasSafeMoney = eurAmountCents !== null && eurAmountCents > 0 &&
    tradeFeeCents !== null && tradeFeeCents >= 0 &&
    fxFeeCents !== null && fxFeeCents >= 0;
  const hasSafePostingArithmetic = hasSafeMoney && (
    trade.type === "Buy"
      // A buy posts `eur_amount - trade_fee` to the investment account and
      // `eur_amount + fx_fee` out of the broker account. Only the first sum is
      // shared with the sell branch below, which pairs it with `trade_fee +
      // fx_fee` — a sum a buy never computes, since its two fees are posted as
      // separate debits rather than combined.
      ? checkedCentArithmetic(eurAmountCents!, -tradeFeeCents!) !== null &&
        checkedCentArithmetic(eurAmountCents!, fxFeeCents!) !== null
      : checkedCentArithmetic(eurAmountCents!, -tradeFeeCents!) !== null &&
        checkedCentArithmetic(tradeFeeCents!, fxFeeCents!) !== null
  );
  if (!hasSafeQuantity || !hasSafePostingArithmetic) {
    return { kind: "review_required", reason: fxReason("trade_amount_conflict") };
  }
  return { kind: "ready", converted_trade_fee_eur: convertedTradeFee };
}

/**
 * Extract investment and cash-equivalent trades from the account statement.
 * Pairs Buy/Sell orders with their FX Conversion entries (for USD trades).
 * Consumed conversions are tracked to prevent double-matching.
 */
/** A trade-extraction FX warning, kept with its row so callers can drop the
 * ones that no longer matter (already booked, skipped ticker). */
interface TradeExtractionWarning {
  reference: string;
  ticker: string;
  text: string;
}

export interface TradeExtractionResult {
  trades: InvestmentTrade[];
  warnings: TradeExtractionWarning[];
  consumedConversionRefs: Set<string>;
  /** Conversions claimed by the funded pass (reserved from distributions too). */
  fundedConversionRefs: Set<string>;
  /** Order-independent 1:1 pairing and pool-funded conversions (USD pool roles, pool-statement.ts). */
  poolPairing: PoolPairing;
}

export interface TradeExtractionOptions {
  /** Skipped cash-fund tickers: non-empty turns the USD pool stages on (their rows are sweeps). */
  fundingTickers?: ReadonlySet<string>;
}

/** Funding tickers for a run: known cash funds that the run skips. */
export function lightyearFundingTickers(skipSet: ReadonlySet<string>): Set<string> {
  return new Set([...KNOWN_CASH_EQUIVALENT_TICKERS].filter(ticker => skipSet.has(ticker)));
}

export const FUNDING_WINDOW_SECONDS = 60;
export function withinFundingWindow(ts: number, convTs: number): boolean {
  return Math.abs(ts - convTs) <= FUNDING_WINDOW_SECONDS;
}

export function fxReviewWarning(
  tradeReference: string,
  reason: FxReviewReason,
  conversionReference?: string,
): string {
  const orderContext = wrapUntrustedOcr(tradeReference) ?? "";
  const conversionContext = conversionReference === undefined
    ? ""
    : ` Conversion ${wrapUntrustedOcr(conversionReference) ?? ""}.`;
  return `${orderContext}: FX review [${reason.code}] ${reason.message}${conversionContext}`;
}

/**
 * 1:1 trade↔conversion assignment over the whole statement (plan Q2, Codex r1
 * #1), computed before anything is consumed and independent of row order.
 * Candidate edges: same statement day, the trade's currency, the trade's
 * direction, conversion foreign gross = the trade's conversion amount (to the
 * cent). A connected component with one trade and one conversion pairs;
 * otherwise only edges within ±60 s count, and they pair when every node has at
 * most one and they cover the smaller side; unmatched trades fall through to
 * the pool stages, unmatched conversions block (ambiguous). Otherwise the
 * component pairs only when its same-second edges are exact to the cent and
 * give every trade and conversion exactly one; any other component is
 * ambiguous: its trades are invalid_conversion_pair, its conversions block.
 */
function assignOneToOne(
  candidates: ReadonlyMap<number, ReadonlyArray<{ ref: string; ts: number | null; exact?: boolean }>>,
  tradeTs: ReadonlyMap<number, number | null>,
): { pairs: Map<number, string>; tradeState: Map<number, "paired" | "ambiguous" | "unmatched">; conversionState: Map<string, "paired" | "ambiguous"> } {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    let root = node;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(node, root);
    return root;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };
  const tradeNode = (index: number) => `t\u0000${index}`;
  const convNode = (ref: string) => `c\u0000${ref}`;
  const conversionTs = new Map<string, number | null>();
  for (const [index, list] of candidates) {
    for (const candidate of list) {
      union(tradeNode(index), convNode(candidate.ref));
      conversionTs.set(candidate.ref, candidate.ts);
    }
  }
  const components = new Map<string, { trades: number[]; conversions: string[] }>();
  for (const [index, list] of candidates) {
    if (list.length === 0) continue;
    const root = find(tradeNode(index));
    const component = components.get(root) ?? { trades: [], conversions: [] };
    component.trades.push(index);
    components.set(root, component);
  }
  for (const ref of conversionTs.keys()) components.get(find(convNode(ref)))!.conversions.push(ref);

  const pairs = new Map<number, string>();
  const tradeState = new Map<number, "paired" | "ambiguous" | "unmatched">();
  const conversionState = new Map<string, "paired" | "ambiguous">();
  for (const component of components.values()) {
    if (component.trades.length === 1 && component.conversions.length === 1) {
      pairs.set(component.trades[0]!, component.conversions[0]!);
      tradeState.set(component.trades[0]!, "paired");
      conversionState.set(component.conversions[0]!, "paired");
      continue;
    }
    const near: Array<[number, string]> = [];
    for (const index of component.trades) {
      const ts = tradeTs.get(index) ?? null;
      for (const candidate of candidates.get(index)!) {
        const convTs = conversionTs.get(candidate.ref) ?? null;
        if (ts !== null && convTs !== null && withinFundingWindow(ts, convTs)) near.push([index, candidate.ref]);
      }
    }
    const tradeDegree = new Map<number, number>();
    const convDegree = new Map<string, number>();
    for (const [index, ref] of near) {
      tradeDegree.set(index, (tradeDegree.get(index) ?? 0) + 1);
      convDegree.set(ref, (convDegree.get(ref) ?? 0) + 1);
    }
    const unique = [...tradeDegree.values(), ...convDegree.values()].every(degree => degree <= 1);
    const covers = near.length === Math.min(component.trades.length, component.conversions.length);
    if (unique && covers) {
      for (const [index, ref] of near) {
        pairs.set(index, ref);
        tradeState.set(index, "paired");
        conversionState.set(ref, "paired");
      }
      for (const index of component.trades) if (!pairs.has(index)) tradeState.set(index, "unmatched");
      for (const ref of component.conversions) if (!conversionState.has(ref)) conversionState.set(ref, "ambiguous");
      continue;
    }
    // A cent of tolerance can join neighbouring amounts (115.05 / 115.06). The group still resolves when
    // its same-second edges alone are a perfect matching of every member and each is exact to the cent:
    // every trade and every conversion has exactly one same-second edge (so the matching is the only one
    // on those edges). Otherwise it stays ambiguous: a component is never split, so a 70 s pair cannot
    // borrow the one-trade-one-conversion distance exemption (Codex review of Q4, #3).
    const sameSecond: Array<{ index: number; ref: string; exact: boolean }> = [];
    for (const index of component.trades) {
      const ts = tradeTs.get(index) ?? null;
      for (const candidate of candidates.get(index)!) {
        if (ts !== null && conversionTs.get(candidate.ref) === ts) sameSecond.push({ index, ref: candidate.ref, exact: candidate.exact === true });
      }
    }
    const tradeHits = new Map<number, number>();
    const conversionHits = new Map<string, number>();
    for (const edge of sameSecond) {
      tradeHits.set(edge.index, (tradeHits.get(edge.index) ?? 0) + 1);
      conversionHits.set(edge.ref, (conversionHits.get(edge.ref) ?? 0) + 1);
    }
    if (sameSecond.every(edge => edge.exact)
      && component.trades.every(index => tradeHits.get(index) === 1)
      && component.conversions.every(ref => conversionHits.get(ref) === 1)) {
      for (const edge of sameSecond) {
        pairs.set(edge.index, edge.ref);
        tradeState.set(edge.index, "paired");
        conversionState.set(edge.ref, "paired");
      }
      continue;
    }
    for (const index of component.trades) tradeState.set(index, "ambiguous");
    for (const ref of component.conversions) conversionState.set(ref, "ambiguous");
  }
  return { pairs, tradeState, conversionState };
}

export function extractTrades(rows: AccountStatementRow[], options: TradeExtractionOptions = {}): TradeExtractionResult {
  // Index conversion rows by reference for quick lookup
  const conversionsByRef = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (row.type === "Conversion") {
      const existing = conversionsByRef.get(row.reference) ?? [];
      existing.push(row);
      conversionsByRef.set(row.reference, existing);
    }
  }
  const fundingTickers = options.fundingTickers ?? new Set<string>();
  /** The one rule for booked conversions: only the movement that used it can have it, and that movement has no other. */
  const users = bookedConversionUsers(rows);
  const settled = new Set(users.values());
  /** Rows the books hold, and movements whose USD stayed at Lightyear: no conversion for them and none from them. */
  const heldBy = new Map(rows.flatMap(row => row.held_by !== undefined ? [[row.reference, row.held_by] as const] : []));
  const without = new Set([...heldBy.keys(), ...rows.flatMap(row => row.kept_usd ? [row.reference] : [])]);
  const usable: UsableConversion = (conversion, trade) => !without.has(conversion) && !without.has(trade) && (users.has(conversion) ? users.get(conversion) === trade : !settled.has(trade));

  const consumedConversions = new Set<string>();
  const fxWarnings: TradeExtractionWarning[] = [];
  const trades: InvestmentTrade[] = [];
  /** Foreign trades still to pair, by position in `trades`. */
  const foreign: Array<{ trade: InvestmentTrade; row: AccountStatementRow }> = [];
  const candidates = new Map<number, Array<{ ref: string; ts: number | null }>>();
  const tradeTs = new Map<number, number | null>();
  /** Non-fund USD trade rows and their pairing (pool roles). */
  const poolTradeState = new Map<number, "paired" | "ambiguous" | "unmatched">();

  for (const row of rows) {
    if (row.type !== "Buy" && row.type !== "Sell") continue;

    const trade: InvestmentTrade = {
      row_index: row.row_index,
      date: statementDay(row.date) ?? parseLightyearDate(row.date),
      datetime: row.date,
      reference: row.reference,
      ticker: row.ticker,
      isin: row.isin,
      type: row.type,
      quantity: row.quantity,
      ccy: row.ccy,
      price_per_share: row.price_per_share,
      gross_amount_ccy: Math.abs(row.gross_amount),
      eur_amount: 0,
      fee_eur: row.fee,
      fx_rate: null,
      fx_orientation: null,
      fx_review_reason: null,
      fx_fee_eur: 0,
      conversion_ref: null,
      conversion_row_indexes: [],
      cash_equivalent: isCashEquivalentTicker(row.ticker),
    };
    trades.push(trade);
    const isPoolTrade = normalizedCurrency(row.ccy) === "USD" && !fundingTickers.has(row.ticker);
    if (isPoolTrade) poolTradeState.set(row.row_index, "unmatched");

    // Without a reference there is no LY: document number: no duplicate key, no create.
    if (row.reference.trim() === "") {
      trade.fx_review_reason = fxReason("reference_missing");
      continue;
    }
    const tradeAmountFailure = validateTradeAmounts(row);
    if (tradeAmountFailure) {
      trade.fx_review_reason = tradeAmountFailure;
      continue;
    }
    if (normalizedCurrency(row.ccy) === "EUR") {
      trade.eur_amount = Math.abs(row.gross_amount);
      continue;
    }
    const index = foreign.length;
    foreign.push({ trade, row });
    tradeTs.set(index, lightyearTimestampSeconds(row.date));
    // Skipped cash-fund tickers are never 1:1 members (plan D2): their rows are sweeps.
    if (fundingTickers.has(row.ticker)) { candidates.set(index, []); continue; }
    const tradeCurrency = normalizedCurrency(row.ccy);
    const orderDatePrefix = row.date.split(/[\sT]/)[0];
    const list: Array<{ ref: string; ts: number | null; exact: boolean }> = [];
    for (const [ref, conversionRows] of conversionsByRef) {
      if (!usable(ref, row.reference)) continue;
      const matching = conversionRows.find(conversionRow =>
        normalizedCurrency(conversionRow.ccy) === tradeCurrency &&
        conversionRow.date.split(/[\sT]/)[0] === orderDatePrefix &&
        conversionMatchesTradeDirection(row, conversionRow) &&
        agreesToCent(Math.abs(conversionRow.gross_amount), tradeConversionAmountCcy(row))
      );
      // A booked pair stays as booked. Anything new pairs only in the order in which money can move.
      if (matching && (users.get(ref) === row.reference || conversionInOrder(row.type, tradeTs.get(index) ?? null, conversionTime(conversionRows)))) {
        const exact = moneyToSafeCents(Math.abs(matching.gross_amount)) === moneyToSafeCents(tradeConversionAmountCcy(row));
        list.push({ ref, ts: lightyearTimestampSeconds(matching.date), exact });
      }
    }
    candidates.set(index, list);
  }

  const assignment = assignOneToOne(candidates, tradeTs);
  const conversionPairing = assignment.conversionState;
  /** USD trades left for the pool stages (no 1:1 assignment, not ambiguous). */
  const unpairedBuys: Array<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number }> = [];
  const failures = new Map<InvestmentTrade, { reason: FxReviewReason; conversionRef?: string }>();
  for (let index = 0; index < foreign.length; index++) {
    const { trade, row } = foreign[index]!;
    const state = assignment.tradeState.get(index);
    if (state === "ambiguous") poolTradeState.set(row.row_index, "ambiguous");
    const ref = assignment.pairs.get(index);
    if (ref === undefined) {
      failures.set(trade, { reason: heldBy.has(trade.reference) ? fxReason("lightyear_conversion_claimed", heldBy.get(trade.reference)) : fxReason("invalid_conversion_pair") });
      continue;
    }
    poolTradeState.set(row.row_index, "paired");
    const tradeCurrency = normalizedCurrency(row.ccy);
    const conversionRows = conversionsByRef.get(ref)!;
    const eurRows = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR");
    const foreignRows = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === tradeCurrency);
    if (conversionRows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1) {
      failures.set(trade, { reason: fxReason("invalid_conversion_pair"), conversionRef: ref });
      continue;
    }
    const eurConv = eurRows[0]!;
    const foreignConv = foreignRows[0]!;
    const conversionFailure = validateConversionAmounts(eurConv, foreignConv);
    if (conversionFailure) { failures.set(trade, { reason: conversionFailure, conversionRef: ref }); continue; }
    const resolution = resolveFxPair(Math.abs(eurConv.net_amount), Math.abs(foreignConv.net_amount), [eurConv.fx_rate, foreignConv.fx_rate]);
    if (!resolution.ok) { failures.set(trade, { reason: resolution.reason, conversionRef: ref }); continue; }
    const convertedFxFee = fxFeeToEur(eurConv, foreignConv, resolution);
    if (convertedFxFee === null) { failures.set(trade, { reason: fxReason("conversion_fee_conflict"), conversionRef: ref }); continue; }
    trade.eur_amount = Math.abs(eurConv.net_amount);
    trade.fx_rate = resolution.rate;
    trade.fx_orientation = resolution.orientation;
    trade.fx_fee_eur = convertedFxFee;
    trade.conversion_ref = ref;
    trade.conversion_row_indexes = [eurConv.row_index, foreignConv.row_index];
    consumedConversions.add(ref);
  }

  // A conversion missing a leg (not exactly one EUR + one foreign row) proves nothing about how its
  // day's trades were paid: an unpaired USD trade that day is held with it, never left to the pool.
  const orphanByDay = new Map<string, string>();
  for (const [ref, conversionRows] of conversionsByRef) {
    const eurLegs = conversionRows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR").length;
    if (conversionRows.length === 2 && eurLegs === 1) continue;
    for (const conversionRow of conversionRows) {
      const day = rawStatementDatePrefix(conversionRow.date);
      const known = orphanByDay.get(day);
      if (known === undefined || ref < known) orphanByDay.set(day, ref);
    }
  }

  // Warnings in statement row order, as before.
  const foreignIndex = new Map(foreign.map((entry, index) => [entry.trade, index]));
  for (const trade of trades) {
    if (trade.fx_review_reason !== null) {
      fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
      continue;
    }
    const failure = failures.get(trade);
    if (!failure) continue;
    trade.fx_review_reason = failure.reason;
    const index = foreignIndex.get(trade)!;
    const { row } = foreign[index]!;
    if (failure.conversionRef === undefined && assignment.tradeState.get(index) !== "ambiguous" && normalizedCurrency(row.ccy) === "USD" && !fundingTickers.has(row.ticker)) {
      const orphan = orphanByDay.get(rawStatementDatePrefix(row.date));
      if (orphan !== undefined) failure.conversionRef = orphan;
      else unpairedBuys.push({ trade, row, warningIndex: fxWarnings.length });
    }
    fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, failure.reason, failure.conversionRef) });
  }

  // The pool stages never take a conversion the 1:1 stage claimed or blocked.
  const claimed = new Set<string>([...consumedConversions, ...conversionPairing.keys()]);
  const fundedConversionRefs = new Set<string>();
  if (fundingTickers.size > 0 && unpairedBuys.length > 0) {
    poolTradePass(conversionsByRef, claimed, usable, unpairedBuys, fxWarnings, fundedConversionRefs, conversionPairing, poolTradeState);
    for (const ref of fundedConversionRefs) consumedConversions.add(ref);
  }
  // Booked with a trade that does not pair with it any more, or with a movement that these rows lack: held, never a movement of its own.
  const traded = new Set(trades.map(trade => trade.reference));
  const present = new Set(rows.map(row => row.reference));
  for (const [ref, user] of users) if ((traded.has(user) || !present.has(user)) && !conversionPairing.has(ref) && !fundedConversionRefs.has(ref)) conversionPairing.set(ref, "ambiguous");

  for (const row of rows) if (row.type === "Conversion" && row.held_by !== undefined && normalizedCurrency(row.ccy) !== "EUR") {
    fxWarnings.push({ reference: row.reference, ticker: "", text: fxReviewWarning(row.reference, fxReason("lightyear_conversion_claimed", row.held_by)) });
  }

  // Keep the original reservation even when the price or tax is wrong.
  // Releasing a paired conversion here could fund another order. A held
  // pool order also has to block the later movements that depend on it.
  const invalidOrders = new Set(rows.filter(row => (row.type === "Buy" || row.type === "Sell") &&
    !validOrderAmounts(row)).map(row => row.reference));
  for (const trade of trades) {
    if (!invalidOrders.has(trade.reference) || (trade.fx_review_reason && !trade.pool)) continue;
    trade.fx_review_reason = fxReason("trade_amount_conflict");
    fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
  }
  // Sort by date ascending
  trades.sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime));
  return {
    trades, warnings: fxWarnings, consumedConversionRefs: consumedConversions, fundedConversionRefs,
    poolPairing: { trades: poolTradeState, conversions: conversionPairing, fundedConversions: fundedConversionRefs },
  };
}

function orientationImmaterial(eur: AccountStatementRow, usd: AccountStatementRow): boolean {
  // Only for a uniquely paired top-up of a pool-funded purchase. The
  // statement supplies both amounts. No fee or other value may depend on
  // choosing a quote direction. Check both five-decimal reciprocal quotes.
  const e = -eur.net_amount, u = usd.net_amount;
  const ec = moneyToSafeCents(e), uc = moneyToSafeCents(u);
  if (eur.fee !== 0 || usd.fee !== 0 || eur.tax_amount !== 0 || usd.tax_amount !== 0 ||
      eur.gross_amount !== -e || usd.gross_amount !== u || e <= 0 || u <= 0 ||
      ec === null || uc === null || ec / 100 !== e || uc / 100 !== u) return false;
  const a = eur.fx_rate, b = usd.fx_rate;
  if (!(a > 0 && b > 0) || a === b || (a - 1) * (b - 1) >= 0 ||
      Math.abs(a * b - 1) > (a + b) * 0.00001) return false;
  return [a, b].every(r => moneyToSafeCents(u * r) === ec && moneyToSafeCents(u / r) === ec &&
    moneyToSafeCents(e * r) === uc && moneyToSafeCents(e / r) === uc);
}

type UsableConversion = (conversion: string, trade: string) => boolean;

/**
 * Pool stages (plan Q3, §2 "Pairing" 2–3) over the USD trades the 1:1 stage
 * left: a sell keeps its net in the pool (sell_in); a buy links to a remaining
 * EUR→USD conversion whose USD leg is in [buy − 60 s, buy] with a smaller
 * gross. A buy with exactly one such conversion that has no other buy pairs N:1
 * (pool part = gross − conversion USD); a buy with none is paid 100 % from the
 * pool; any other buy or conversion with a link is ambiguous. A pool trade is a
 * usd_pool_funded review until book_lightyear_trades values it.
 */
function poolTradePass(
  conversionsByRef: ReadonlyMap<string, AccountStatementRow[]>,
  claimed: ReadonlySet<string>,
  usable: UsableConversion,
  unpaired: ReadonlyArray<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number }>,
  fxWarnings: TradeExtractionWarning[],
  fundedConversionRefs: Set<string>,
  conversionPairing: Map<string, "paired" | "ambiguous">,
  poolTradeState: Map<number, "paired" | "ambiguous" | "unmatched">,
): void {
  const incoming: Array<{ ref: string; ts: number; grossCents: number; rows: AccountStatementRow[] }> = [];
  for (const [ref, conversionRows] of conversionsByRef) {
    if (claimed.has(ref)) continue;
    const usdLeg = conversionRows.find(row => normalizedCurrency(row.ccy) === "USD" && row.gross_amount > 0);
    const ts = usdLeg ? lightyearTimestampSeconds(usdLeg.date) : null;
    const grossCents = usdLeg ? moneyToSafeCents(Math.abs(usdLeg.gross_amount)) : null;
    if (usdLeg && ts !== null && grossCents !== null) incoming.push({ ref, ts, grossCents, rows: conversionRows });
  }
  const edges = new Map<InvestmentTrade, typeof incoming>();
  const conversionDegree = new Map<string, number>();
  const prepared: Array<{ trade: InvestmentTrade; row: AccountStatementRow; warningIndex: number; ts: number; grossCents: number; feeCents: number; netCents: number }> = [];
  for (const entry of unpaired) {
    const ts = lightyearTimestampSeconds(entry.row.date);
    const grossCents = moneyToSafeCents(Math.abs(entry.row.gross_amount));
    const feeCents = moneyToSafeCents(entry.row.fee);
    const netCents = moneyToSafeCents(Math.abs(entry.row.net_amount));
    if (ts === null || grossCents === null || feeCents === null || netCents === null) continue;
    prepared.push({ ...entry, ts, grossCents, feeCents, netCents });
    if (entry.row.type !== "Buy") continue;
    const linked = incoming.filter(conversion => usable(conversion.ref, entry.row.reference) && conversion.ts >= ts - FUNDING_WINDOW_SECONDS && conversion.ts <= ts && conversion.grossCents < grossCents);
    edges.set(entry.trade, linked);
    for (const conversion of linked) conversionDegree.set(conversion.ref, (conversionDegree.get(conversion.ref) ?? 0) + 1);
  }
  const markPool = (entry: typeof prepared[number], pool: TradePool, valued: FxReviewReason = fxReason("usd_pool_funded")) => {
    const reason = entry.trade.fx_review_reason?.code === "lightyear_conversion_claimed" ? entry.trade.fx_review_reason : valued;
    entry.trade.pool = pool;
    entry.trade.fx_review_reason = reason;
    fxWarnings[entry.warningIndex] = { reference: entry.trade.reference, ticker: entry.trade.ticker, text: fxReviewWarning(entry.trade.reference, reason, pool.conversion_ref ?? undefined) };
  };
  for (const entry of prepared) {
    const base = { ts: entry.ts, gross_usd_cents: entry.grossCents, fee_usd_cents: entry.feeCents };
    if (entry.row.type === "Sell") {
      markPool(entry, { ...base, kind: "sell_in", conversion_ref: null, pool_usd_cents: entry.netCents, conv_eur_cents: 0 });
      continue;
    }
    const linked = edges.get(entry.trade) ?? [];
    if (linked.length === 0) {
      entry.trade.fx_fee_eur = 0;
      markPool(entry, { ...base, kind: "buy_relief", conversion_ref: null, pool_usd_cents: entry.grossCents, conv_eur_cents: 0 });
      continue;
    }
    if (linked.length > 1 || linked.some(conversion => conversionDegree.get(conversion.ref) !== 1)) {
      poolTradeState.set(entry.row.row_index, "ambiguous");
      for (const conversion of linked) conversionPairing.set(conversion.ref, "ambiguous");
      continue;
    }
    const candidate = linked[0]!;
    fundedConversionRefs.add(candidate.ref);
    const funded: TradePool = { ...base, kind: "buy_relief", conversion_ref: candidate.ref, pool_usd_cents: entry.grossCents - candidate.grossCents, conv_eur_cents: 0 };
    const eurRows = candidate.rows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "EUR");
    const foreignRows = candidate.rows.filter(conversionRow => normalizedCurrency(conversionRow.ccy) === "USD");
    if (candidate.rows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1) { markPool(entry, funded, fxReason("invalid_conversion_pair")); continue; }
    const eurConv = eurRows[0]!;
    const foreignConv = foreignRows[0]!;
    const conversionFailure = validateConversionAmounts(eurConv, foreignConv);
    if (conversionFailure) { markPool(entry, funded, conversionFailure); continue; }
    if (lightyearTimestampSeconds(eurConv.date) !== candidate.ts || statementDay(foreignConv.date) !== entry.trade.date) {
      markPool(entry, funded, fxReason("invalid_conversion_pair"));
      continue;
    }
    // A fee on the receiving USD leg leaves only the USD net to pay the buy, while the pool part and the
    // EUR fee are figured from the gross: held, never funded (astra review 2026-11-04 #1).
    if (foreignConv.fee !== 0) { markPool(entry, funded, fxReason("conversion_fee_conflict")); continue; }
    const resolution = resolveFxPair(Math.abs(eurConv.net_amount), Math.abs(foreignConv.net_amount), [eurConv.fx_rate, foreignConv.fx_rate]);
    if (!resolution.ok && !(resolution.reason.code === "ambiguous_orientation" && orientationImmaterial(eurConv, foreignConv))) {
      markPool(entry, funded, resolution.reason);
      continue;
    }
    const fxFee = resolution.ok ? fxFeeToEur(eurConv, foreignConv, resolution) : 0;
    const convEurCents = moneyToSafeCents(Math.abs(eurConv.net_amount));
    if (fxFee === null || convEurCents === null) { markPool(entry, funded, fxReason("conversion_fee_conflict")); continue; }
    entry.trade.eur_amount = Math.abs(eurConv.net_amount);
    entry.trade.fx_rate = resolution.ok ? resolution.rate : null;
    entry.trade.fx_orientation = resolution.ok ? resolution.orientation : null;
    entry.trade.fx_fee_eur = fxFee;
    entry.trade.conversion_ref = candidate.ref;
    entry.trade.conversion_row_indexes = [eurConv.row_index, foreignConv.row_index];
    markPool(entry, { ...funded, conv_eur_cents: convEurCents });
  }
}

/** Conversions a distribution must never claim: trade-reserved by amount plus the funded pass's (C4 1b). */
export function tradeReservedConversionRefsWithFunding(rows: AccountStatementRow[], fundingTickers: ReadonlySet<string>, extraction = extractTrades(rows, { fundingTickers })): ReadonlySet<string> {
  const reserved = new Set(collectTradeReservedConversionRefs(rows));
  // Conversions the 1:1 stage paired or blocked as ambiguous are never a distribution's (plan Q2), nor is a booked one.
  for (const ref of [...extraction.fundedConversionRefs, ...extraction.poolPairing.conversions.keys(), ...bookedConversionUsers(rows).keys()]) reserved.add(ref);
  return reserved;
}
