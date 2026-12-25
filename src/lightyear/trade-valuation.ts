import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import {
  conversionLegsFromRows,
  eventJournalGuidance,
  poolFrontier,
  poolKeyId,
  poolRecordsFor,
  statementReferences,
  projectPool,
  usdCentsToEurCents,
  validateUsdPool,
  type ConversionLegEvidence,
  type PoolCommand,
  type PoolKey,
  type UsdPoolCheckpoint,
  type UsdPoolSnapshot,
  type UsdPoolStore,
  type ValidateUsdPoolParams,
} from "./usd-pool.js";
import {
  fxReason,
  moneyToSafeCents,
  normalizedCurrency,
  validateConversionAmounts,
  type FxReviewCode,
  type FxReviewReason,
} from "./fx.js";
import {
  quantityToSafeMicrounits,
  tradeReservedConversionRefsWithFunding,
  type InvestmentTrade,
  type TradeExtractionResult,
} from "./trade-extraction.js";
import { extractDistributions } from "./distribution-extraction.js";
import { statementPoolEvents } from "./statement-events.js";
import { statementDay } from "./conversion-reservations.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { replayFrozenFx, type EcbRateRecord, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { loadPoolRecords, statementEventHold } from "./pool-records.js";
import { checkpointOrder, compareOrder, eventOrder } from "./pool-order.js";
import { checkMixedSeconds, poolSourceDigest } from "./pool-statement.js";

/**
 * Statement coverage since a pool checkpoint (C4/C5): the file-name period runs
 * contiguously from the day after the checkpoint through `throughDay`; without
 * a period, the statement holds a row at or before the checkpoint.
 */
export function statementCoversPoolSince(
  period: { from: string; to: string } | null,
  rows: readonly AccountStatementRow[],
  base: UsdPoolCheckpoint,
  throughDay: string,
): boolean {
  return period !== null
    ? period.from <= nextDay(base.as_of) && period.to >= throughDay
    : rows.some(row => { const ts = lightyearTimestampSeconds(row.date); return ts !== null && ts <= base.ts; });
}

/** Half-up integer division for non-negative cents (BigInt, exact). */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/**
 * A USD→EUR conversion no trade or distribution claims (statement role
 * conversion_out, plan Q4): the USD leaving the pool relieves it at average
 * carrying value; the dealt EUR value is the EUR net plus the fee in EUR.
 */
export interface PoolConversion {
  reference: string;
  date: string;
  datetime: string;
  ts: number;
  /** USD leaving the pool: |USD leg gross| (fee included). */
  usd_gross_cents: number;
  eur_net_cents: number;
  /** USD-leg fee → half-up(fee × EUR net / USD net); EUR-leg fee → that fee. */
  fee_eur_cents: number;
  /** Normalized statement legs (journal-free evidence); null when the rows are not one EUR + one USD leg. */
  legs: ConversionLegEvidence[] | null;
  review_reason: FxReviewReason | null;
  /** A journal-free conversion_out already committed to the pool log: done, like a booked journal. */
  recorded?: true;
  valuation?: {
    relief_eur_cents: number;
    /** relief − (EUR net + fee): > 0 loss (D fx_account), < 0 gain (C fx_account). */
    fx_eur_cents: number;
    /** EUR net − relief: the one broker line (D if > 0, C if < 0). */
    broker_net_cents: number;
    state_before: { usd_cents: number; eur_cents: number };
    snapshot_digest: string;
  };
}

/** The statement's conversion_out conversions (pool roles on only when cash-fund tickers are skipped), and the EUR→USD ones that no purchase uses. */
export function extractPoolConversions(rows: AccountStatementRow[], extraction: TradeExtractionResult, fundingTickers: ReadonlySet<string>): { conversions: PoolConversion[]; unsupported: Array<{ reference: string; date: string }> } {
  if (fundingTickers.size === 0) return { conversions: [], unsupported: [] };
  const distributions = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers));
  const { events } = statementPoolEvents(rows, extraction, distributions, fundingTickers);
  const refs = [...new Set(events.filter(event => event.role === "conversion_out").map(event => event.ref))];
  const unsupported = new Map(events.flatMap(({ role, row_index }) => {
    const row = role === "unsupported" ? rows.find(candidate => candidate.row_index === row_index && candidate.type === "Conversion") : undefined;
    return row ? [[row.reference, { reference: row.reference, date: statementDay(row.date) ?? "" }] as const] : [];
  }));
  const conversions = refs.map((ref): PoolConversion => {
    const group = rows.filter(row => row.reference === ref);
    const conversionRows = group.filter(row => row.type === "Conversion");
    const usdRows = conversionRows.filter(row => normalizedCurrency(row.ccy) === "USD");
    const eurRows = conversionRows.filter(row => normalizedCurrency(row.ccy) === "EUR");
    const anchor = usdRows[0] ?? conversionRows[0]!;
    const conversion: PoolConversion = {
      reference: ref, date: statementDay(anchor.date) ?? parseLightyearDate(anchor.date), datetime: anchor.date,
      ts: lightyearTimestampSeconds(anchor.date) ?? 0,
      usd_gross_cents: 0, eur_net_cents: 0, fee_eur_cents: 0, legs: conversionLegsFromRows(conversionRows, ref), review_reason: null,
    };
    if (anchor.held_by !== undefined) { conversion.review_reason = fxReason("lightyear_conversion_claimed", anchor.held_by); return conversion; }
    // A same-reference row that is not one of the two legs (another trade, a third leg) holds it (T-FC9).
    if (group.length !== conversionRows.length) { conversion.review_reason = fxReason("reference_conflict"); return conversion; }
    if (conversionRows.length !== 2 || usdRows.length !== 1 || eurRows.length !== 1 || conversion.legs === null) {
      conversion.review_reason = fxReason("invalid_conversion_pair");
      return conversion;
    }
    const usd = usdRows[0]!;
    const eur = eurRows[0]!;
    const amountFailure = validateConversionAmounts(eur, usd);
    if (amountFailure) { conversion.review_reason = amountFailure; return conversion; }
    const usdGross = moneyToSafeCents(Math.abs(usd.gross_amount));
    const usdNet = moneyToSafeCents(Math.abs(usd.net_amount));
    const usdFee = moneyToSafeCents(usd.fee);
    const eurNet = moneyToSafeCents(Math.abs(eur.net_amount));
    const eurFee = moneyToSafeCents(eur.fee);
    if (usdGross === null || usdNet === null || usdFee === null || eurNet === null || eurFee === null || usdNet === 0 || !(usd.gross_amount < 0) || !(eur.net_amount > 0)) {
      conversion.review_reason = fxReason("conversion_amount_conflict");
      return conversion;
    }
    if (usdFee > 0 && eurFee > 0) { conversion.review_reason = fxReason("conversion_fee_conflict"); return conversion; }
    conversion.usd_gross_cents = usdGross;
    conversion.eur_net_cents = eurNet;
    conversion.fee_eur_cents = usdFee > 0 ? divideHalfUp(BigInt(usdFee) * BigInt(eurNet), BigInt(usdNet)) : eurFee;
    return conversion;
  });
  return { conversions, unsupported: [...unsupported.values()] };
}

/** A pool buy's EUR amounts from its converted part and the ECB value of its pool part; not ok when the investment rounds to ≤ 0. */
function buyInvestmentCents(trade: InvestmentTrade, ecbCents: number):
  | { ok: true; fxFee: number; total: number; fee: number; investment: number }
  | { ok: false } {
  const tradePool = trade.pool!;
  const fxFee = moneyToSafeCents(trade.fx_fee_eur);
  const total = tradePool.conv_eur_cents + ecbCents;
  const fee = divideHalfUp(BigInt(tradePool.fee_usd_cents) * BigInt(total), BigInt(tradePool.gross_usd_cents));
  const investment = total - fee;
  return fxFee === null || investment <= 0 ? { ok: false } : { ok: true, fxFee, total, fee, investment };
}

/**
 * Value the USD-pool trades of a trades run (plan Q3, generalised C4):
 * - sell kept in USD: net and fee at the frozen ECB rate of the trade day
 *   (consideration = net + fee, agreeing with the gross at ECB within 1 cent);
 *   the pool gains net USD at net EUR;
 * - buy paid N:1 or 100 % from the pool: the converted part at the dealt
 *   rate, the pool part at ECB, the pool relieved at average carrying value;
 *   realised FX = relief − ECB value.
 * Readiness (held rows, ambiguous seconds, frontier) is decided first; the
 * pool is projected in (ts, ref) order from one fresh validation; a command
 * that cannot be valued keeps a review reason and stops every later one.
 */
export async function valuePoolTrades(params: {
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey | null;
  rows: AccountStatementRow[];
  extraction: TradeExtractionResult;
  pool: InvestmentTrade[];
  fundingTickers: ReadonlySet<string>;
  fxOutcomes: FrozenFxOutcomes;
  inLock: boolean;
  /** Pool trades the projection routes away (conflict / date mismatch / no gains row): never valued, they block later commands. */
  held: ReadonlyMap<string, FxReviewCode>;
  /** Statement period from the file name, when it carries one. */
  period: { from: string; to: string } | null;
  /** Unbooked conversion_out conversions (plan Q4); held ones carry their code in `heldConversions`. */
  conversions: PoolConversion[];
  heldConversions: ReadonlyMap<string, FxReviewCode>;
  conversionsIn?: ReadonlySet<string>;
}): Promise<void> {
  const { pool } = params;
  let conversions = params.conversions;
  if (pool.length === 0 && conversions.length === 0) return;
  /** Held because of another booking: that reason stays, whatever else the pool finds. */
  const claimed = (reason: FxReviewReason | null) => reason?.code === "lightyear_conversion_claimed";
  const reviewAll = (code: FxReviewCode, guidance?: string) => {
    for (const trade of pool) if (!claimed(trade.fx_review_reason)) trade.fx_review_reason = fxReason(code, guidance);
    for (const conversion of conversions) if (!claimed(conversion.review_reason)) conversion.review_reason = fxReason(code, guidance);
  };
  // No pool key or store: a pool-affecting trade is a review, never booked unlogged (FC3).
  if (params.key === null) return reviewAll("usd_pool_account_unknown");
  const key = params.key;
  const distributions = extractDistributions(params.rows, tradeReservedConversionRefsWithFunding(params.rows, params.fundingTickers));
  const statement = statementPoolEvents(params.rows, params.extraction, distributions, params.fundingTickers, params.conversionsIn);
  const loaded = await loadPoolRecords(params.api, params.store, key, params.inLock, statement.rows);
  if (!loaded.ok) return reviewAll(loaded.code, loaded.eventJournalIssue || loaded.deletedCheckpointId !== undefined ? loaded.detail : undefined);
  const view = poolRecordsFor(loaded.records, key);
  // A journal-free conversion has no LY: journal to mark it booked: its committed pool event does.
  const recordedFree = new Set(view.events.filter(event => event.state === "committed" && event.journal_id === null && event.kind === "conversion_out").map(event => event.ref));
  for (const conversion of conversions) if (recordedFree.has(conversion.reference)) conversion.recorded = true;
  conversions = conversions.filter(conversion => conversion.recorded !== true);
  if (pool.length === 0 && conversions.length === 0) return;
  if (!view.opening || view.opening.approved !== true) return reviewAll("usd_pool_checkpoint_missing");
  const openingOrder = checkpointOrder("opening", view.opening.as_of);
  const frontier = poolFrontier(loaded.records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
  // Per-command pre-checks, frontier first (FC4), then a second holding pool inflow and outflow (Codex r1 #2).
  const mixed = checkMixedSeconds(statement.events, openingOrder);
  // Every pool command of the run: trades and conversions, by reference.
  const subjects = [
    ...pool.map(trade => ({ ref: trade.reference, ts: trade.pool!.ts, date: trade.date })),
    ...conversions.map(conversion => ({ ref: conversion.reference, ts: conversion.ts, date: conversion.date })),
  ];
  const preBlocked = new Map<string, FxReviewCode>();
  // The frontier protects carrying values. Inflows do not advance it, and
  // replay stops before the last command, so check identity independently.
  const logged = statementReferences(loaded.records);
  for (const subject of subjects) {
    const order = eventOrder(subject.ref, subject.ts);
    if (frontier !== null && compareOrder(order, frontier.order) <= 0) {
      preBlocked.set(subject.ref, compareOrder(order, openingOrder) <= 0 ? "usd_pool_before_opening" : "usd_pool_backdated_event");
    } else if (logged.has(subject.ref)) {
      preBlocked.set(subject.ref, logged.get(subject.ref)?.state === "intent" ? "usd_pool_uncertain_outcome" : "usd_pool_event_mismatch");
    } else if (mixed !== null && subject.ts >= mixed) {
      preBlocked.set(subject.ref, "usd_pool_ambiguous_order");
    } else if (poolSourceDigest(statement.rows, subject.ref) === null) {
      // No exact source fingerprint, no pool event: a later statement could not be checked against it (review r2 #1).
      preBlocked.set(subject.ref, "usd_pool_source_unbound");
    }
  }
  const open = subjects.filter(subject => !preBlocked.has(subject.ref));
  let snapshot: UsdPoolSnapshot | null = null;
  if (open.length > 0) {
    const orders = open.map(subject => eventOrder(subject.ref, subject.ts));
    const until = orders.reduce((latest, order) => compareOrder(order, latest) > 0 ? order : latest);
    const validated = await validateUsdPool({
      verifyMixedHistory: params.verifyMixedHistory,
      api: params.api, store: params.store, key, until, newRecords: orders, statement: { ...statement, period: params.period },
      plannedRefs: new Set(subjects.map(subject => subject.ref)),
      requireRegistered: false,
    });
    if (!validated.ok) return reviewAll(validated.code, validated.eventJournalIssue || validated.deletedCheckpointId !== undefined ? validated.detail : undefined);
    snapshot = validated.value;
    // The statement must cover the whole interval from the last checkpoint through the last pool command.
    const lastDay = open.reduce((latest, subject) => subject.date > latest ? subject.date : latest, open[0]!.date);
    if (!statementCoversPoolSince(params.period, params.rows, snapshot.base, lastDay)) return reviewAll("usd_pool_statement_gap");
  }

  type Prepared = { trade: InvestmentTrade; ecb: EcbRateRecord | null; ecbCents: number | null; feeCents: number | null };
  const prepared = new Map<string, Prepared>();
  const tradeCommands: PoolCommand[] = pool.map(trade => {
    const tradePool = trade.pool!;
    const outcome = replayFrozenFx(params.fxOutcomes, "USD", trade.date);
    const rate = outcome.ok ? outcome.rate.rate : null;
    const ecbCents = rate === null ? null : usdCentsToEurCents(tradePool.pool_usd_cents, rate);
    let feeCents: number | null = null;
    let valueConflict = ecbCents === null && outcome.ok;
    if (tradePool.kind === "sell_in" && rate !== null && ecbCents !== null) {
      feeCents = usdCentsToEurCents(tradePool.fee_usd_cents, rate);
      const grossCents = usdCentsToEurCents(tradePool.gross_usd_cents, rate);
      valueConflict = feeCents === null || grossCents === null || Math.abs(ecbCents + feeCents - grossCents) > 1;
    }
    // Every bookability check that does not need the pool state runs before the projection, so a
    // trade that would be skipped never consumes provisional pool state (Codex review of Q4, #4).
    if (tradePool.kind === "buy_relief" && ecbCents !== null && !buyInvestmentCents(trade, ecbCents).ok) valueConflict = true;
    // The same positive, safe quantity classifyTradeIntrinsicReadiness requires of a 1:1 trade (astra review 2026-11-04 #2).
    if (!(trade.quantity > 0) || quantityToSafeMicrounits(trade.quantity) === null) valueConflict = true;
    prepared.set(trade.reference, { trade, ecb: outcome.ok ? outcome.rate : null, ecbCents, feeCents });
    // Only a usd_pool_funded trade may be valued: an intrinsic pairing/conversion error
    // (invalid_conversion_pair, conversion_*_conflict, …) is a barrier, never a zero consideration.
    const intrinsic = trade.fx_review_reason !== null && trade.fx_review_reason.code !== "usd_pool_funded" ? trade.fx_review_reason.code : undefined;
    const blocked = preBlocked.get(trade.reference) ?? params.held.get(trade.reference) ?? intrinsic
      ?? (!outcome.ok ? outcome.code : valueConflict ? "trade_amount_conflict" : undefined);
    const base = { ref: trade.reference, ts: tradePool.ts, ...(blocked !== undefined ? { blocked } : {}) };
    return tradePool.kind === "sell_in"
      ? { ...base, usd_delta_cents: tradePool.pool_usd_cents, eur: { fixed: ecbCents ?? 0 } }
      : { ...base, usd_delta_cents: -tradePool.pool_usd_cents, eur: "relief" as const };
  });
  const conversionByRef = new Map(conversions.map(conversion => [conversion.reference, conversion]));
  const conversionCommands: PoolCommand[] = conversions.map(conversion => {
    const blocked = preBlocked.get(conversion.reference) ?? params.heldConversions.get(conversion.reference) ?? conversion.review_reason?.code;
    return { ref: conversion.reference, ts: conversion.ts, usd_delta_cents: -conversion.usd_gross_cents, eur: "relief" as const, ...(blocked !== undefined ? { blocked } : {}) };
  });
  const emptySnapshot = (): UsdPoolSnapshot => ({ pool_key: key, opening: view.opening!, base: view.opening!, events: [], snapshot_digest: "" });
  // A retry of the logged relief itself is held before replay. Identify only
  // its own journal, without inferring deletion from a missing duplicate.
  const projectedReason = (ref: string, code: FxReviewCode) => {
    const prior = logged.get(ref);
    if (prior && code === "usd_pool_uncertain_outcome") return statementEventHold(prior);
    const id = prior?.journal_id;
    return fxReason(code, (code === "usd_pool_backdated_event" || code === "usd_pool_event_mismatch") && id != null ? eventJournalGuidance(id) : undefined);
  };
  for (const projected of projectPool(snapshot ?? emptySnapshot(), [...tradeCommands, ...conversionCommands])) {
    const conversion = conversionByRef.get(projected.ref);
    if (conversion) {
      if (!projected.ok) { if (!claimed(conversion.review_reason)) conversion.review_reason = projectedReason(projected.ref, projected.code as FxReviewCode); continue; }
      const relief = projected.relief_eur_cents!;
      conversion.valuation = {
        relief_eur_cents: relief,
        fx_eur_cents: relief - (conversion.eur_net_cents + conversion.fee_eur_cents),
        broker_net_cents: conversion.eur_net_cents - relief,
        state_before: projected.state_before,
        snapshot_digest: snapshot!.snapshot_digest,
      };
      conversion.review_reason = null;
      continue;
    }
    const entry = prepared.get(projected.ref)!;
    const trade = entry.trade;
    if (!projected.ok) { if (!claimed(trade.fx_review_reason)) trade.fx_review_reason = projectedReason(projected.ref, projected.code as FxReviewCode); continue; }
    const tradePool = trade.pool!;
    const ecb = entry.ecb!;
    const ecbCents = entry.ecbCents!;
    const digest = snapshot!.snapshot_digest;
    if (tradePool.kind === "sell_in") {
      tradePool.valuation = {
        kind: "sell_in", ecb, net_eur_cents: ecbCents, fee_eur_cents: entry.feeCents!,
        consideration_eur_cents: ecbCents + entry.feeCents!, snapshot_digest: digest,
      };
      trade.fx_review_reason = null;
      continue;
    }
    const relief = projected.relief_eur_cents!;
    const amounts = buyInvestmentCents(trade, ecbCents);
    if (!amounts.ok) { trade.fx_review_reason = fxReason("trade_amount_conflict"); continue; }
    const { fxFee, total, fee, investment } = amounts;
    tradePool.valuation = {
      kind: "buy_relief", ecb,
      pool_ecb_eur_cents: ecbCents,
      relief_eur_cents: relief,
      total_eur_cents: total,
      fee_eur_cents: fee,
      fx_fee_eur_cents: fxFee,
      investment_eur_cents: investment,
      fx_eur_cents: relief - ecbCents,
      broker_credit_cents: tradePool.conv_eur_cents + fxFee + relief,
      snapshot_digest: digest,
    };
    trade.fx_review_reason = null;
  }
}

function nextDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
