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
  normalizedCurrency,
  resolveFxPair,
  validateConversionAmounts,
  type FxReviewCode,
  type FxReviewReason,
} from "./fx.js";
import {
  fxReviewWarning,
  quantityToSafeMicrounits,
  type InvestmentTrade,
  type TradeExtractionResult,
} from "./trade-extraction.js";
import { statementPool } from "./statement-events.js";
import { withDealtRates } from "./dealt-rates.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { statementDay } from "./conversion-reservations.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { replayFrozenFx, resolveFrozenFxRange, type EcbRateDeps, type EcbRateRecord, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { loadPoolRecords, statementEventHold } from "./pool-records.js";
import { addUtcDays } from "../date-utils.js";
import { checkpointOrder, compareOrder, eventOrder, statementDayOf } from "./pool-order.js";
import { poolSourceDigest, statementOrder } from "./pool-statement.js";
import { openingInstruction, openingRecords, openingWaits, type PoolOpeningPlan } from "./pool-opening.js";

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
    ? period.from <= addUtcDays(base.as_of, 1) && period.to >= throughDay
    : rows.some(row => { const ts = lightyearTimestampSeconds(row.date); return ts !== null && ts <= base.ts; });
}

/** Half-up integer division for non-negative cents (BigInt, exact). */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/** A conversion between EUR and USD (statement role conversion_in or conversion_out). */
export interface PoolConversion {
  reference: string;
  date: string;
  datetime: string;
  ts: number;
  /** USD entering (> 0) or leaving (< 0) the pool: what leaves is the gross, what arrives is the net. */
  usd_cents: number;
  /** EUR arriving (> 0, net) or leaving (< 0, gross) as cash. */
  eur_cents: number;
  /** Fee on the EUR leg, or the fee on the USD leg at the rate of the conversion. */
  fee_eur_cents: number;
  /** Normalized statement legs (journal-free evidence); null when the rows are not one EUR + one USD leg. */
  legs: ConversionLegEvidence[] | null;
  review_reason: FxReviewReason | null;
  /** A journal-free conversion already committed to the pool log: done, like a booked journal. */
  recorded?: true;
  valuation?: {
    /** EUR entering (> 0: the EUR paid without the fee) or leaving (< 0: average carrying value) the pool. */
    pool_eur_cents: number;
    /** > 0 loss (D fx_account), < 0 gain (C fx_account). A conversion into the pool has none. */
    fx_eur_cents: number;
    /** EUR cash and pool together: the one broker line (D if > 0, C if < 0). */
    broker_net_cents: number;
    state_before: { usd_cents: number; eur_cents: number };
    snapshot_digest: string;
  };
}

/** The statement's conversions between EUR and USD, in both directions. */
export function extractPoolConversions(rows: AccountStatementRow[]): PoolConversion[] {
  const refs = new Set(statementPool(rows).events.filter(event => event.role === "conversion_out" || event.role === "conversion_in").map(event => event.ref));
  return [...refs].map((ref): PoolConversion => {
    const group = rows.filter(row => row.reference === ref);
    const legRows = group.filter(row => row.type === "Conversion");
    const usd = legRows.find(row => normalizedCurrency(row.ccy) === "USD")!, eur = legRows.find(row => normalizedCurrency(row.ccy) === "EUR")!;
    const conversion: PoolConversion = {
      reference: ref, date: statementDay(usd.date) ?? parseLightyearDate(usd.date), datetime: usd.date, ts: lightyearTimestampSeconds(usd.date) ?? 0,
      usd_cents: 0, eur_cents: 0, fee_eur_cents: 0, legs: conversionLegsFromRows(legRows, ref), review_reason: null,
    };
    const held = (reason: FxReviewReason) => ({ ...conversion, review_reason: reason });
    // A same-reference row that is not one of the two legs holds it (T-FC9).
    if (group.length !== legRows.length) return held(fxReason("reference_conflict"));
    if (conversion.legs === null || lightyearTimestampSeconds(eur.date) !== conversion.ts) return held(fxReason("invalid_conversion_pair"));
    const amountFailure = validateConversionAmounts(eur, usd);
    if (amountFailure) return held(amountFailure);
    // The amounts are booked. A printed rate that they contradict, before and after the fee, means that the row is not what Lightyear wrote.
    const beforeFee = legRows.map(row => row.net_amount < 0 ? row : { ...row, net_amount: row.gross_amount, fee: 0 });
    const contradictions = [legRows, beforeFee].map(legs => {
      const rate = resolveFxPair(...[eur, usd].map(leg => Math.abs(legs[legRows.indexOf(leg)]!.net_amount)) as [number, number], withDealtRates(legs).rows.map(row => row.fx_rate).filter(value => value > 0));
      return !rate.ok && rate.reason.code === "contradictory_rate" ? rate.reason : null;
    });
    if (contradictions.every(reason => reason)) return held(contradictions[0]!);
    const [eurLeg, usdLeg] = conversion.legs as [ConversionLegEvidence, ConversionLegEvidence];
    if (usdLeg.net_cents === 0 || Math.sign(usdLeg.net_cents) === Math.sign(eurLeg.net_cents)) return held(fxReason("conversion_amount_conflict"));
    if (usdLeg.fee_cents > 0 && eurLeg.fee_cents > 0) return held(fxReason("conversion_fee_conflict"));
    const moved = (leg: ConversionLegEvidence) => leg.net_cents < 0 ? leg.gross_cents : leg.net_cents;
    // The amounts exchanged: the net of what leaves, the gross of what arrives.
    const dealt = (leg: ConversionLegEvidence) => Math.abs(leg.net_cents < 0 ? leg.net_cents : leg.gross_cents);
    conversion.usd_cents = moved(usdLeg);
    conversion.eur_cents = moved(eurLeg);
    conversion.fee_eur_cents = usdLeg.fee_cents > 0 ? divideHalfUp(BigInt(usdLeg.fee_cents) * BigInt(dealt(eurLeg)), BigInt(dealt(usdLeg))) : eurLeg.fee_cents;
    return conversion;
  });
}

/** For reports: the ECB rates of the days with USD trades and income. */
export function usdRates(rows: readonly AccountStatementRow[], ecb: EcbRateDeps | undefined): Promise<FrozenFxOutcomes> {
  const { events } = statementPool(rows);
  return resolveFrozenFxRange("USD", events.flatMap(event => event.ts !== null && ["distribution_in", "sell_in", "buy_relief"].includes(event.role) ? [statementDayOf(event.ts)] : []), ecb);
}

/** For reports: USD trades at the ECB rate of their day, as they are booked. Only the exchange result needs the USD pool. */
export function withEcbValues(extraction: TradeExtractionResult, rates: FrozenFxOutcomes): TradeExtractionResult {
  const reasons = new Map<string, FxReviewReason | null>();
  const trades = extraction.trades.map(trade => {
    if (trade.fx_review_reason?.code !== "usd_pool_funded" || !trade.pool) return trade;
    const outcome = replayFrozenFx(rates, "USD", trade.date), cents = outcome.ok ? usdCentsToEurCents(trade.pool.pool_usd_cents, outcome.rate.rate) : null;
    const reason = !outcome.ok ? fxReason(outcome.code) : cents === null ? fxReason("trade_amount_conflict") : null;
    reasons.set(trade.reference, reason);
    return { ...trade, fx_review_reason: reason, ...(outcome.ok && cents !== null ? { eur_amount: cents / 100, fx_rate: Number(outcome.rate.rate), fx_orientation: "foreign_per_eur" as const } : {}) };
  });
  const warnings = extraction.warnings.flatMap(warning => {
    const reason = reasons.get(warning.reference);
    return reason === undefined ? [warning] : reason === null ? [] : [{ ...warning, text: fxReviewWarning(warning.reference, reason) }];
  });
  return { ...extraction, trades, warnings };
}

/** The parts of a purchase valued at ECB; null when the investment rounds to ≤ 0. */
function buyInvestmentCents(trade: InvestmentTrade, total: number): { fee: number; investment: number } | null {
  const fee = divideHalfUp(BigInt(trade.pool!.fee_usd_cents) * BigInt(total), BigInt(trade.pool!.gross_usd_cents));
  return total - fee <= 0 ? null : { fee, investment: total - fee };
}

/**
 * Value the USD trades and conversions of a run:
 * - sale: net and fee at the frozen ECB rate of its day (consideration = net + fee,
 *   agreeing with the gross at ECB within 1 cent); the pool gains the net USD at the net EUR;
 * - purchase: its gross at ECB; the pool relieved at average carrying value; realised FX = relief − ECB value;
 * - conversion: into the pool at the EUR paid without the fee, out of it at average carrying value.
 * All USD rows of the statement after the opening stand in one line in the pool's order. A row that is held,
 * is not booked yet or cannot be booked stops every later one, because their average cost depends on it.
 */
export async function valuePoolTrades(params: {
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
  api: ApiContext;
  store: UsdPoolStore;
  key: PoolKey | null;
  /** Every row that was read, and the days that they cover. */
  rows: readonly AccountStatementRow[];
  pool: InvestmentTrade[];
  fxOutcomes: FrozenFxOutcomes;
  inLock: boolean;
  /** Pool trades the projection routes away (conflict / date mismatch / no gains row): never valued, they block later commands. */
  held: ReadonlyMap<string, FxReviewCode>;
  period: { from: string; to: string } | null;
  /** Unbooked conversions; held ones carry their code in `heldConversions`. */
  conversions: PoolConversion[];
  heldConversions: ReadonlyMap<string, FxReviewCode>;
  /** The new start of the pool: stored before the first booking of this plan, or waiting for the owner. */
  opening?: PoolOpeningPlan;
  /** Why the plan leaves out other rows of the statement, by reference. */
  leftOut: ReadonlyMap<string, FxReviewReason>;
}): Promise<void> {
  const { pool } = params;
  let conversions = params.conversions;
  if (pool.length === 0 && conversions.length === 0) return;
  const reviewAll = (code: FxReviewCode, guidance?: string) => {
    for (const trade of pool) trade.fx_review_reason = fxReason(code, guidance);
    for (const conversion of conversions) conversion.review_reason = fxReason(code, guidance);
  };
  // No pool key or store: a pool-affecting trade is a review, never booked unlogged (FC3).
  if (params.key === null) return reviewAll("usd_pool_account_unknown");
  const key = params.key;
  const statement = statementPool(params.rows);
  const loaded = await loadPoolRecords(params.api, params.store, key, params.inLock, statement.rows);
  if (!loaded.ok) return reviewAll(loaded.code, loaded.eventJournalIssue || loaded.deletedCheckpointId !== undefined ? loaded.detail : undefined);
  const start = openingRecords(params.opening), records = [...loaded.records, ...start];
  const view = poolRecordsFor(records, key);
  // A journal-free conversion has no LY: journal to mark it booked: its committed pool event does.
  const recordedFree = new Set(view.events.filter(event => event.journal_id === null && event.source_evidence).map(event => event.ref));
  for (const conversion of conversions) if (recordedFree.has(conversion.reference)) conversion.recorded = true;
  conversions = conversions.filter(conversion => conversion.recorded !== true);
  if (pool.length === 0 && conversions.length === 0) return;
  if (openingWaits(params.opening)) {
    const { as_of } = params.opening, wait = fxReason("usd_pool_checkpoint_missing", openingInstruction(params.opening));
    for (const trade of pool) trade.fx_review_reason = trade.date <= as_of ? fxReason("usd_pool_before_opening") : wait;
    for (const conversion of conversions) conversion.review_reason = conversion.date <= as_of ? fxReason("usd_pool_before_opening") : wait;
    return;
  }
  if (!view.opening || view.opening.approved !== true) return reviewAll("usd_pool_checkpoint_missing");
  const openingOrder = checkpointOrder("opening", view.opening.as_of);
  const frontier = poolFrontier(records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
  // Every pool command of the run: trades and conversions, by reference.
  const subjects = new Map([
    ...pool.map(trade => ({ ref: trade.reference, date: trade.date, order: eventOrder(trade.reference, trade.pool!.ts, trade.pool!.kind === "sell_in" ? 1 : -1) })),
    ...conversions.map(({ reference, date, ts, usd_cents }) => ({ ref: reference, date, order: eventOrder(reference, ts, usd_cents) })),
  ].map(subject => [subject.ref, subject]));
  const preBlocked = new Map<string, FxReviewCode>();
  // The frontier protects carrying values. Inflows do not advance it, and
  // replay stops before the last command, so check identity independently.
  const logged = statementReferences(records);
  for (const { ref, order } of subjects.values()) {
    if (frontier !== null && compareOrder(order, frontier.order) <= 0) {
      preBlocked.set(ref, compareOrder(order, openingOrder) <= 0 ? "usd_pool_before_opening" : "usd_pool_backdated_event");
    } else if (logged.has(ref)) {
      preBlocked.set(ref, logged.get(ref)?.state === "intent" ? "usd_pool_uncertain_outcome" : "usd_pool_event_mismatch");
    } else if (poolSourceDigest(statement.rows, ref) === null) {
      // No exact source fingerprint, no pool event: a later statement could not be checked against it (review r2 #1).
      preBlocked.set(ref, "usd_pool_source_unbound");
    }
  }
  // Every other USD row after the opening that the pool log does not hold.
  const committed = new Set(view.events.map(event => event.ref));
  const others = new Map(statement.events.flatMap(event => {
    const order = statementOrder(event);
    return event.role === "sweep" || subjects.has(event.ref) || committed.has(event.ref) || order === null || compareOrder(order, openingOrder) <= 0 ? []
      : [[event.ref, { event, reason: params.leftOut.get(event.ref) ?? fxReason(event.role === "unsupported" ? "usd_pool_unsupported_event" : "usd_pool_prerequisite_unbooked") }] as const];
  }));
  const open = [...subjects.values()].filter(subject => !preBlocked.has(subject.ref));
  let snapshot: UsdPoolSnapshot | null = null;
  if (open.length > 0) {
    const orders = open.map(subject => subject.order);
    const until = orders.reduce((latest, order) => compareOrder(order, latest) > 0 ? order : latest);
    const validated = await validateUsdPool({
      verifyMixedHistory: params.verifyMixedHistory,
      api: params.api, store: start.length ? { ...params.store, read: () => records } : params.store, key, until, newRecords: orders, statement: { ...statement, period: params.period },
      plannedRefs: new Set([...subjects.keys(), ...others.keys()]),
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
    if (tradePool.kind === "buy_relief" && ecbCents !== null && !buyInvestmentCents(trade, ecbCents)) valueConflict = true;
    // The same positive, safe quantity classifyTradeIntrinsicReadiness requires (astra review 2026-11-04 #2).
    if (!(trade.quantity > 0) || quantityToSafeMicrounits(trade.quantity) === null) valueConflict = true;
    prepared.set(trade.reference, { trade, ecb: outcome.ok ? outcome.rate : null, ecbCents, feeCents });
    // Only a usd_pool_funded trade may be valued: an error of the row itself is a barrier, never a zero consideration.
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
    return { ref: conversion.reference, ts: conversion.ts, usd_delta_cents: conversion.usd_cents, ...(blocked !== undefined ? { blocked } : {}),
      eur: conversion.usd_cents > 0 ? { fixed: -conversion.eur_cents - conversion.fee_eur_cents } : "relief" as const };
  });
  const otherCommands = [...others.values()].map(({ event, reason }): PoolCommand => ({ ref: event.ref, ts: event.ts!, usd_delta_cents: event.usd ?? 0, eur: { fixed: 0 }, blocked: reason.code }));
  const emptySnapshot = (): UsdPoolSnapshot => ({ pool_key: key, opening: view.opening!, base: view.opening!, events: [], snapshot_digest: "" });
  const reasons = new Map<string, FxReviewReason>([...others].map(([ref, { reason }]) => [ref, reason]));
  const dayOf = (ref: string) => subjects.get(ref)?.date ?? statementDayOf(others.get(ref)!.event.ts!);
  // A retry of the logged relief itself is held before replay. Identify only
  // its own journal, without inferring deletion from a missing duplicate.
  const projectedReason = ({ ref, code, first }: { ref: string; code: string; first?: string }) => {
    const prior = logged.get(ref);
    if (prior && code === "usd_pool_uncertain_outcome") return statementEventHold(prior);
    if (first !== undefined) return fxReason(code as FxReviewCode, `The first held row is ${wrapUntrustedOcr("LY:" + first)} of ${dayOf(first)}: ${reasons.get(first)!.message}`);
    const own = pool.find(trade => trade.reference === ref)?.fx_review_reason ?? conversionByRef.get(ref)?.review_reason;
    if (own?.code === code) return own;
    const id = prior?.journal_id;
    return fxReason(code as FxReviewCode, (code === "usd_pool_backdated_event" || code === "usd_pool_event_mismatch") && id != null ? eventJournalGuidance(id) : undefined);
  };
  // The opening holds the USD of what was before it, so such a row keeps nothing waiting.
  const before = (command: PoolCommand) => command.blocked === "usd_pool_before_opening";
  const commands = [...tradeCommands, ...conversionCommands, ...otherCommands];
  const projection = [...commands.filter(before).map(({ ref, blocked }) => ({ ref, ok: false as const, code: blocked! })),
    ...projectPool(snapshot ?? emptySnapshot(), commands.filter(command => !before(command)))];
  for (const projected of projection) {
    if (others.has(projected.ref)) continue;
    const conversion = conversionByRef.get(projected.ref), entry = prepared.get(projected.ref);
    if (!projected.ok) {
      const reason = projectedReason(projected);
      reasons.set(projected.ref, reason);
      if (conversion) conversion.review_reason = reason; else entry!.trade.fx_review_reason = reason;
      continue;
    }
    const snapshot_digest = snapshot!.snapshot_digest;
    if (conversion) {
      const pool_eur_cents = projected.eur_delta_cents, broker_net_cents = conversion.eur_cents + pool_eur_cents;
      conversion.valuation = { pool_eur_cents, fx_eur_cents: -broker_net_cents - conversion.fee_eur_cents, broker_net_cents, state_before: projected.state_before, snapshot_digest };
      conversion.review_reason = null;
      continue;
    }
    const { trade, ecb, ecbCents, feeCents } = entry!;
    if (trade.pool!.kind === "sell_in") {
      trade.pool!.valuation = { kind: "sell_in", ecb: ecb!, net_eur_cents: ecbCents!, fee_eur_cents: feeCents!, consideration_eur_cents: ecbCents! + feeCents!, snapshot_digest };
    } else {
      const relief = projected.relief_eur_cents!, { fee, investment } = buyInvestmentCents(trade, ecbCents!)!;
      trade.pool!.valuation = { kind: "buy_relief", ecb: ecb!, relief_eur_cents: relief, total_eur_cents: ecbCents!, fee_eur_cents: fee, investment_eur_cents: investment, fx_eur_cents: relief - ecbCents!, snapshot_digest };
    }
    trade.fx_review_reason = null;
  }
}
