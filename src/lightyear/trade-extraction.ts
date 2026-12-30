import {
  agreesToCent,
  conversionMatchesTradeDirection,
  convertForeignToEur,
  fxFeeToEur,
  fxReason,
  isCashEquivalentTicker,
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
import { wrapUntrustedOcr } from "../mcp-json.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { collectTradeReservedConversionRefs, statementDay } from "./conversion-reservations.js";
import { validOrderAmounts } from "./cost-basis.js";

export interface InvestmentTrade {
  row_index: number;
  date: string;           // YYYY-MM-DD
  datetime: string;       // original DD/MM/YYYY HH:MM:SS for matching
  reference: string;
  broker_reference?: string;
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
  /** Every USD trade goes through the USD pool: a sale adds its net USD, a purchase takes its gross USD. */
  pool?: TradePool;
}

/** Statement evidence of a USD trade (integer cents). */
export interface TradePool {
  kind: "sell_in" | "buy_relief";
  ts: number;
  /** USD entering (sale net) or leaving (purchase gross) the pool. */
  pool_usd_cents: number;
  gross_usd_cents: number;
  fee_usd_cents: number;
  /** Set by book_lightyear_trades once the ECB rate and the pool state are known. */
  valuation?: PoolTradeValuation;
}

export type PoolTradeValuation =
  | {
    kind: "buy_relief";
    ecb: EcbRateRecord;
    relief_eur_cents: number;
    /** The purchase at the ECB rate, its fee included. */
    total_eur_cents: number;
    fee_eur_cents: number;
    investment_eur_cents: number;
    /** relief − ECB value: > 0 realised loss, < 0 realised gain. */
    fx_eur_cents: number;
  }
  | {
    kind: "sell_in";
    ecb: EcbRateRecord;
    /** USD net at ECB: the EUR carrying value entering the pool (broker debit). */
    net_eur_cents: number;
    fee_eur_cents: number;
    /** net + fee at ECB (agrees with the gross at ECB within 1 cent). */
    consideration_eur_cents: number;
  };

/** The fee part of a USD purchase, as its journal splits the purchase at the ECB rate. */
export function buyFeeCents(pool: Pick<TradePool, "fee_usd_cents" | "gross_usd_cents">, total: number): number {
  const numerator = BigInt(pool.fee_usd_cents) * BigInt(total), denominator = BigInt(pool.gross_usd_cents);
  return Number((2n * numerator + denominator) / (2n * denominator));
}

export function tradeFeeInEur(trade: {
  type?: "Buy" | "Sell";
  eur_amount?: number;
  pool?: TradePool;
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
  if (trade.type === "Buy" && trade.pool && trade.eur_amount) return buyFeeCents(trade.pool, Math.round(trade.eur_amount * 100)) / 100;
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
  /** Conversions of other currencies that a trade uses, or that equal trades compete for. */
  conversionState: ReadonlyMap<string, "paired" | "ambiguous">;
}

const PAIRING_WINDOW_SECONDS = 60;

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
 * 1:1 trade↔conversion assignment for currencies other than USD, which have no
 * pool here, over the whole statement (plan Q2, Codex r1
 * #1), computed before anything is consumed and independent of row order.
 * Candidate edges: same statement day, the trade's currency, the trade's
 * direction, conversion foreign gross = the trade's conversion amount (to the
 * cent). A connected component with one trade and one conversion pairs;
 * otherwise only edges within ±60 s count, and they pair when every node has at
 * most one and they cover the smaller side; unmatched conversions block
 * (ambiguous). Otherwise the
 * component pairs only when its same-second edges are exact to the cent and
 * give every trade and conversion exactly one; any other component is
 * ambiguous: its trades are invalid_conversion_pair, its conversions block.
 */
function assignOneToOne(
  candidates: ReadonlyMap<number, ReadonlyArray<{ ref: string; ts: number | null; exact?: boolean }>>,
  tradeTs: ReadonlyMap<number, number | null>,
): { pairs: Map<number, string>; conversionState: Map<string, "paired" | "ambiguous"> } {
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
  const conversionState = new Map<string, "paired" | "ambiguous">();
  for (const component of components.values()) {
    if (component.trades.length === 1 && component.conversions.length === 1) {
      pairs.set(component.trades[0]!, component.conversions[0]!);
      conversionState.set(component.conversions[0]!, "paired");
      continue;
    }
    const near: Array<[number, string]> = [];
    for (const index of component.trades) {
      const ts = tradeTs.get(index) ?? null;
      for (const candidate of candidates.get(index)!) {
        const convTs = conversionTs.get(candidate.ref) ?? null;
        if (ts !== null && convTs !== null && Math.abs(ts - convTs) <= PAIRING_WINDOW_SECONDS) near.push([index, candidate.ref]);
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
        conversionState.set(ref, "paired");
      }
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
        conversionState.set(edge.ref, "paired");
      }
      continue;
    }
    for (const ref of component.conversions) conversionState.set(ref, "ambiguous");
  }
  return { pairs, conversionState };
}

/**
 * Trades of the statement. A USD trade goes through the USD pool, whatever conversions stand near it.
 * A trade in another foreign currency needs its own conversion.
 */
export function extractTrades(rows: AccountStatementRow[]): TradeExtractionResult {
  // Index conversion rows by reference for quick lookup
  const conversionsByRef = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (row.type === "Conversion") {
      const existing = conversionsByRef.get(row.reference) ?? [];
      existing.push(row);
      conversionsByRef.set(row.reference, existing);
    }
  }
  const consumedConversions = new Set<string>();
  const fxWarnings: TradeExtractionWarning[] = [];
  const trades: InvestmentTrade[] = [];
  /** Trades still to pair, by position in `trades`. */
  const foreign: Array<{ trade: InvestmentTrade; row: AccountStatementRow }> = [];
  const candidates = new Map<number, Array<{ ref: string; ts: number | null; exact: boolean }>>();
  const tradeTs = new Map<number, number | null>();

  for (const row of rows) {
    if (row.type !== "Buy" && row.type !== "Sell") continue;

    const trade: InvestmentTrade = {
      row_index: row.row_index,
      date: statementDay(row.date) ?? parseLightyearDate(row.date),
      datetime: row.date,
      reference: row.reference,
      ...(row.broker_reference === undefined ? {} : { broker_reference: row.broker_reference }),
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
    if (normalizedCurrency(row.ccy) === "USD") {
      const ts = lightyearTimestampSeconds(row.date), gross = moneyToSafeCents(Math.abs(row.gross_amount)), fee = moneyToSafeCents(row.fee), net = moneyToSafeCents(Math.abs(row.net_amount));
      if (ts === null || gross === null || fee === null || net === null) { trade.fx_review_reason = fxReason(ts === null ? "invalid_date" : "trade_amount_conflict"); continue; }
      const buy = row.type === "Buy";
      // Units of a USD cash fund are USD too: buying and selling them changes nothing in the pool.
      if (!trade.cash_equivalent) trade.pool = { kind: buy ? "buy_relief" : "sell_in", ts, pool_usd_cents: buy ? gross : net, gross_usd_cents: gross, fee_usd_cents: fee };
      // Until the ECB rate and the pool state are known.
      trade.fx_review_reason = fxReason("usd_pool_funded");
      continue;
    }
    const index = foreign.length;
    foreign.push({ trade, row });
    tradeTs.set(index, lightyearTimestampSeconds(row.date));
    const tradeCurrency = normalizedCurrency(row.ccy);
    const orderDatePrefix = row.date.split(/[\sT]/)[0];
    const list: Array<{ ref: string; ts: number | null; exact: boolean }> = [];
    for (const [ref, conversionRows] of conversionsByRef) {
      const matching = conversionRows.find(conversionRow =>
        normalizedCurrency(conversionRow.ccy) === tradeCurrency &&
        conversionRow.date.split(/[\sT]/)[0] === orderDatePrefix &&
        conversionMatchesTradeDirection(row, conversionRow) &&
        agreesToCent(Math.abs(conversionRow.gross_amount), tradeConversionAmountCcy(row))
      );
      if (matching) {
        const exact = moneyToSafeCents(Math.abs(matching.gross_amount)) === moneyToSafeCents(tradeConversionAmountCcy(row));
        list.push({ ref, ts: lightyearTimestampSeconds(matching.date), exact });
      }
    }
    candidates.set(index, list);
  }

  const assignment = assignOneToOne(candidates, tradeTs);
  const failures = new Map<InvestmentTrade, { reason: FxReviewReason; conversionRef?: string }>();
  for (let index = 0; index < foreign.length; index++) {
    const { trade, row } = foreign[index]!;
    const ref = assignment.pairs.get(index);
    if (ref === undefined) {
      failures.set(trade, { reason: fxReason("invalid_conversion_pair") });
      continue;
    }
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
    if (eurConv.date.trim() !== foreignConv.date.trim()) {
      failures.set(trade, { reason: fxReason("invalid_conversion_pair"), conversionRef: ref });
      continue;
    }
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

  // Warnings in statement row order, as before.
  for (const trade of trades) {
    if (trade.cash_equivalent && normalizedCurrency(trade.ccy) === "USD") continue;
    if (trade.fx_review_reason !== null) {
      fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
      continue;
    }
    const failure = failures.get(trade);
    if (!failure) continue;
    trade.fx_review_reason = failure.reason;
    fxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, failure.reason, failure.conversionRef) });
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
  return { trades, warnings: fxWarnings, consumedConversionRefs: consumedConversions, conversionState: assignment.conversionState };
}

/** Conversions of other currencies that income must not take: a trade uses them, may use them, or equal trades compete for them. */
export function tradeReservedConversionRefs(rows: AccountStatementRow[], extraction = extractTrades(rows)): ReadonlySet<string> {
  return new Set([...collectTradeReservedConversionRefs(rows), ...extraction.conversionState.keys()]);
}
