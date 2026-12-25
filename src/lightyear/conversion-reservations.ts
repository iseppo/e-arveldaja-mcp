import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { isStrictDate } from "../strict-date.js";
import {
  agreesToCent,
  isFiniteNonNegative,
  isFinitePositive,
  LEGACY_CENT_MATCH_TOLERANCE,
  normalizedCurrency,
  strictCandidateResidualTolerance,
  tradeConversionAmountCcy,
  validateTradeAmounts,
} from "./fx.js";
import { roundMoney } from "../money.js";
import type { LightyearDistribution } from "./distribution-extraction.js";

export function rawStatementDatePrefix(value: string): string {
  return value.split(/[\sT]/)[0]!;
}

export function statementDay(value: string): string | null {
  const day = parseLightyearDate(value).split(/[T ]/)[0]!;
  return isStrictDate(day) ? day : null;
}

export function conversionRowsByReference(rows: AccountStatementRow[]): Map<string, AccountStatementRow[]> {
  const result = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (row.type !== "Conversion") continue;
    const group = result.get(row.reference) ?? [];
    group.push(row);
    result.set(row.reference, group);
  }
  return result;
}

export interface CappedReferenceMatch {
  count: 0 | 1 | 2;
  uniqueReference: string | null;
}

interface TradeReservationEntry {
  amount: number;
  reference: string;
  row: AccountStatementRow;
}

interface TradeReservationGroup {
  entries: TradeReservationEntry[];
  nextActive: number[];
}

interface MutableTradeReservationIndex {
  groups: Map<string, TradeReservationGroup>;
  positionsByReference: Map<string, Array<{ group: TradeReservationGroup; index: number }>>;
}

interface ConversionCandidateIndex {
  buckets: Map<string, Set<string>>;
  evidenceByReference: Map<string, AccountStatementRow[]>;
}

/** The cent by which a conversion and the income it exchanged may differ. */
export function hasExactCandidateResidual(left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  const residual = Math.abs(Math.abs(left) - Math.abs(right));
  return Number.isFinite(residual) && residual <= strictCandidateResidualTolerance(left, right);
}

function candidateAmountBucket(amount: number): { kind: "cents"; value: number } | { kind: "exact"; value: string } | null {
  if (!isFiniteNonNegative(amount)) return null;
  const rounded = roundMoney(amount);
  const scaled = rounded * 100;
  if (Number.isFinite(scaled)) {
    const cents = Math.round(scaled);
    if (Number.isSafeInteger(cents) && roundMoney(cents / 100) === rounded) {
      return { kind: "cents", value: cents };
    }
  }
  return { kind: "exact", value: rounded.toString() };
}

function candidateBucketKey(day: string, currency: string, bucket: { kind: "cents"; value: number } | { kind: "exact"; value: string }): string {
  return `${day}\u0000${currency}\u0000${bucket.kind}:${bucket.value}`;
}

function candidateProbeKeys(day: string, currency: string, amount: number): string[] {
  const bucket = candidateAmountBucket(amount);
  if (bucket === null) return [];
  if (bucket.kind === "exact") return [candidateBucketKey(day, currency, bucket)];
  // Each raw amount can round by up to half a cent, while the authoritative
  // raw residual allows one cent plus bounded IEEE noise. Therefore two
  // rounded-cent buckets in either direction are the complete candidate
  // window; a third bucket is necessarily outside the final raw predicate.
  return [-2, -1, 0, 1, 2]
    .map(offset => bucket.value + offset)
    .filter(Number.isSafeInteger)
    .map(value => candidateBucketKey(day, currency, { kind: "cents", value }));
}

function emptyTradeReservationIndex(): MutableTradeReservationIndex {
  return { groups: new Map(), positionsByReference: new Map() };
}

function addTradeReservationEntry(
  index: MutableTradeReservationIndex,
  key: string,
  amount: number,
  row: AccountStatementRow,
): void {
  const group = index.groups.get(key) ?? { entries: [], nextActive: [] };
  group.entries.push({ amount, reference: row.reference, row });
  index.groups.set(key, group);
}

function finalizeTradeReservationIndex(index: MutableTradeReservationIndex): void {
  for (const group of index.groups.values()) {
    group.entries.sort((left, right) => left.amount - right.amount);
    group.nextActive = Array.from({ length: group.entries.length + 1 }, (_value, position) => position);
    for (let position = 0; position < group.entries.length; position++) {
      const reference = group.entries[position]!.reference;
      const positions = index.positionsByReference.get(reference) ?? [];
      positions.push({ group, index: position });
      index.positionsByReference.set(reference, positions);
    }
  }
}

function findNextActive(group: TradeReservationGroup, position: number): number {
  let root = position;
  while (group.nextActive[root] !== root) root = group.nextActive[root]!;
  let cursor = position;
  while (group.nextActive[cursor] !== cursor) {
    const next = group.nextActive[cursor]!;
    group.nextActive[cursor] = root;
    cursor = next;
  }
  return root;
}

function deactivateTradeReservationReference(index: MutableTradeReservationIndex, reference: string): void {
  for (const position of index.positionsByReference.get(reference) ?? []) {
    position.group.nextActive[position.index] = findNextActive(position.group, position.index + 1);
  }
  index.positionsByReference.delete(reference);
}

function lowerBoundTradeReservation(entries: readonly TradeReservationEntry[], target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (entries[middle]!.amount < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBoundTradeReservation(entries: readonly TradeReservationEntry[], target: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (entries[middle]!.amount <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

const NEXT_FLOAT_BUFFER = new ArrayBuffer(8);
const NEXT_FLOAT_VIEW = new DataView(NEXT_FLOAT_BUFFER);

function nextUp(value: number): number {
  if (Number.isNaN(value) || value === Number.POSITIVE_INFINITY) return value;
  if (value === Number.NEGATIVE_INFINITY) return -Number.MAX_VALUE;
  if (value === 0) return Number.MIN_VALUE;
  NEXT_FLOAT_VIEW.setFloat64(0, value, false);
  const bits = NEXT_FLOAT_VIEW.getBigUint64(0, false);
  NEXT_FLOAT_VIEW.setBigUint64(0, bits + (value > 0 ? 1n : -1n), false);
  return NEXT_FLOAT_VIEW.getFloat64(0, false);
}

function nextDown(value: number): number {
  return -nextUp(-value);
}

interface TradeReservationBounds {
  lower: number;
  upper: number;
}

export interface TradeReservationDiagnostics {
  strict_candidate_visits?: number;
  legacy_candidate_visits?: number;
  strict_queries?: number;
  legacy_queries?: number;
  strict_cache_hits?: number;
  legacy_cache_hits?: number;
}

function incrementTradeReservationDiagnostic(
  diagnostics: TradeReservationDiagnostics | undefined,
  key: keyof TradeReservationDiagnostics,
): void {
  if (diagnostics) diagnostics[key] = (diagnostics[key] ?? 0) + 1;
}

function finiteNumberIdentity(value: number): string {
  NEXT_FLOAT_VIEW.setFloat64(0, value, false);
  return NEXT_FLOAT_VIEW.getBigUint64(0, false).toString(16).padStart(16, "0");
}

function strictTradeProbeIdentity(day: string, currency: string, wildcardCurrency: boolean, gross: number): string {
  return JSON.stringify([
    "strict",
    "raw-residual",
    day,
    wildcardCurrency ? "wildcard" : "exact",
    wildcardCurrency ? "*" : currency,
    finiteNumberIdentity(gross),
  ]);
}

function legacyTradeProbeIdentity(datePrefix: string, currency: string, gross: number): string {
  return JSON.stringify([
    "legacy",
    "rounded-cent",
    datePrefix,
    "exact",
    currency,
    finiteNumberIdentity(gross),
  ]);
}

function strictReservationBoundGuard(target: number, tolerance: number, bound: number): number {
  const scale = Math.max(1, Math.abs(target), Math.abs(tolerance), Math.abs(bound));
  const scaledMagnitude = (
    Math.abs(target) / scale +
    Math.abs(tolerance) / scale +
    Math.abs(bound) / scale
  );
  return Number.MIN_VALUE + Number.EPSILON * scale * scaledMagnitude * 8;
}

function strictTradeReservationBounds(target: number): TradeReservationBounds {
  const lowerTolerance = strictCandidateResidualTolerance(target, target);
  const rawLower = target - lowerTolerance;
  const lowerGuard = strictReservationBoundGuard(target, lowerTolerance, rawLower);

  let rawUpper = target + 0.01;
  for (let iteration = 0; iteration < 8; iteration++) {
    const expanded = target + strictCandidateResidualTolerance(target, rawUpper);
    if (expanded <= rawUpper) break;
    rawUpper = expanded;
  }
  const upperTolerance = strictCandidateResidualTolerance(target, rawUpper);
  const upperGuard = strictReservationBoundGuard(target, upperTolerance, rawUpper);

  return {
    lower: nextDown(rawLower - lowerGuard),
    upper: nextUp(rawUpper + upperGuard),
  };
}

function queryTradeReservationIndex(
  index: MutableTradeReservationIndex,
  key: string,
  target: number,
  tolerance: number,
  matches: (row: AccountStatementRow) => boolean,
  reserve: (reference: string) => void,
  bounds?: TradeReservationBounds,
  onCandidateVisit?: () => void,
): void {
  const group = index.groups.get(key);
  if (!group) return;
  const lower = lowerBoundTradeReservation(group.entries, bounds?.lower ?? target - tolerance);
  const upper = upperBoundTradeReservation(group.entries, bounds?.upper ?? target + tolerance);
  for (
    let position = findNextActive(group, lower);
    position < upper;
    position = findNextActive(group, position + 1)
  ) {
    const entry = group.entries[position]!;
    onCandidateVisit?.();
    if (matches(entry.row)) reserve(entry.reference);
  }
}

function strictTradeReservationKey(day: string, currency: string, wildcard: boolean): string {
  return `${wildcard ? "*" : "="}\u0000${day}\u0000${currency}`;
}

function legacyTradeReservationKey(datePrefix: string, currency: string): string {
  return `${datePrefix}\u0000${currency}`;
}

function buildTradeReservationIndexes(rows: AccountStatementRow[]): {
  strictH17: MutableTradeReservationIndex;
  legacyH16: MutableTradeReservationIndex;
} {
  const strictH17 = emptyTradeReservationIndex();
  const legacyH16 = emptyTradeReservationIndex();
  for (const row of rows) {
    if (row.type !== "Conversion") continue;
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);

    const day = statementDay(row.date);
    if (day !== null && currency !== "" && currency !== "EUR" && isFinitePositive(amount)) {
      addTradeReservationEntry(strictH17, strictTradeReservationKey(day, currency, false), amount, row);
      addTradeReservationEntry(strictH17, strictTradeReservationKey(day, "*", true), amount, row);
    }

    if (currency !== "EUR" && Number.isFinite(amount)) {
      addTradeReservationEntry(legacyH16, legacyTradeReservationKey(rawStatementDatePrefix(row.date), currency), roundMoney(amount), row);
    }
  }
  finalizeTradeReservationIndex(strictH17);
  finalizeTradeReservationIndex(legacyH16);
  return { strictH17, legacyH16 };
}

function reserveAndPruneTradeReference(
  reference: string,
  reserved: Set<string>,
  strict: MutableTradeReservationIndex,
  legacy: MutableTradeReservationIndex,
): void {
  if (reserved.has(reference)) return;
  reserved.add(reference);
  deactivateTradeReservationReference(strict, reference);
  deactivateTradeReservationReference(legacy, reference);
}

function addReferenceToBucket(
  index: ConversionCandidateIndex,
  reference: string,
  key: string,
): void {
  const references = index.buckets.get(key) ?? new Set<string>();
  references.add(reference);
  index.buckets.set(key, references);
}

/** Conversions that can still be used. One the books gave to a movement (`used_by`) or that is held (`held_by`) is never a candidate. */
export function buildConversionCandidateIndex(
  rows: AccountStatementRow[],
  excludedReferences: ReadonlySet<string> = new Set(),
): ConversionCandidateIndex {
  const index: ConversionCandidateIndex = {
    buckets: new Map(),
    evidenceByReference: new Map(),
  };
  for (const row of rows) {
    if (row.type !== "Conversion" || row.used_by !== undefined || row.held_by !== undefined || excludedReferences.has(row.reference)) continue;
    const day = statementDay(row.date);
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);
    const bucket = candidateAmountBucket(amount);
    if (day === null || currency === "" || currency === "EUR" || bucket === null) continue;
    const evidence = index.evidenceByReference.get(row.reference) ?? [];
    evidence.push(row);
    index.evidenceByReference.set(row.reference, evidence);
    addReferenceToBucket(index, row.reference, candidateBucketKey(day, currency, bucket));
  }
  return index;
}

function referenceHasExactCandidateEvidence(
  index: ConversionCandidateIndex,
  reference: string,
  day: string,
  currency: string,
  amount: number,
): boolean {
  return (index.evidenceByReference.get(reference) ?? []).some(row => {
    const rowCurrency = normalizedCurrency(row.ccy);
    return statementDay(row.date) === day &&
      rowCurrency !== "" &&
      rowCurrency !== "EUR" &&
      rowCurrency === currency &&
      hasExactCandidateResidual(row.gross_amount, amount);
  });
}

/** When the last leg of a conversion was made. Null when a leg has no readable time: that proves nothing. */
export function conversionTime(conversion: readonly AccountStatementRow[]): number | null {
  const times = conversion.map(row => lightyearTimestampSeconds(row.date));
  return times.length && times.every(time => time !== null) ? Math.max(...times) : null;
}

/**
 * One order for every check: money is exchanged at or before the purchase it pays for, and a sale or income arrives
 * at or before the conversion of its proceeds. A time that cannot be read proves nothing.
 */
export function conversionInOrder(type: AccountStatementRow["type"], at: number | null, exchanged: number | null): boolean {
  return at === null || exchanged === null || (type === "Buy" ? exchanged <= at : exchanged >= at);
}

export function probeCappedReferences(
  index: ConversionCandidateIndex,
  day: string,
  currency: string,
  amount: number,
  possible: (reference: string) => boolean = () => true,
): CappedReferenceMatch {
  let first: string | null = null;
  for (const key of candidateProbeKeys(day, currency, amount)) {
    for (const reference of index.buckets.get(key) ?? []) {
      if (!referenceHasExactCandidateEvidence(index, reference, day, currency, amount)) continue;
      if (reference === first || !possible(reference)) continue;
      if (first === null) {
        first = reference;
        continue;
      }
      return { count: 2, uniqueReference: null };
    }
  }
  return first === null
    ? { count: 0, uniqueReference: null }
    : { count: 1, uniqueReference: first };
}

type DistributionCandidateIndex = Map<string, Set<LightyearDistribution>>;

export function buildDistributionCandidateIndex(
  distributions: readonly LightyearDistribution[],
  sourceRowsByIndex: ReadonlyMap<number, AccountStatementRow>,
): DistributionCandidateIndex {
  const index: DistributionCandidateIndex = new Map();
  for (const distribution of distributions) {
    const source = sourceRowsByIndex.get(distribution.row_index);
    if (!source || distribution.currency === "" || distribution.currency === "EUR" || !isFinitePositive(distribution.net_amount)) continue;
    const day = statementDay(source.date);
    const bucket = candidateAmountBucket(distribution.net_amount);
    if (day === null || bucket === null) continue;
    const key = candidateBucketKey(day, distribution.currency, bucket);
    const owners = index.get(key) ?? new Set<LightyearDistribution>();
    owners.add(distribution);
    index.set(key, owners);
  }
  return index;
}

export function countCappedDistributionOwners(
  candidateRows: readonly AccountStatementRow[],
  distributionIndex: DistributionCandidateIndex,
  sourceRowsByIndex: ReadonlyMap<number, AccountStatementRow>,
  /** Income that is booked with another conversion or without one, or held. */
  settled: ReadonlySet<string> = new Set(),
): 0 | 1 | 2 {
  let first: LightyearDistribution | null = null;
  const converted = conversionTime(candidateRows);
  for (const row of candidateRows) {
    const day = statementDay(row.date);
    const currency = normalizedCurrency(row.ccy);
    const amount = Math.abs(row.gross_amount);
    if (day === null || currency === "" || currency === "EUR" || !isFinitePositive(amount)) continue;
    for (const key of candidateProbeKeys(day, currency, amount)) {
      for (const distribution of distributionIndex.get(key) ?? []) {
        const source = sourceRowsByIndex.get(distribution.row_index);
        if (
          !source ||
          statementDay(source.date) !== day ||
          distribution.currency !== currency ||
          !hasExactCandidateResidual(distribution.net_amount, amount)
        ) continue;
        if (distribution === first) continue;
        if (settled.has(source.reference)) continue;
        if (!conversionInOrder(source.type, lightyearTimestampSeconds(source.date), converted)) continue;
        if (first === null) {
          first = distribution;
          continue;
        }
        return 2;
      }
    }
  }
  return first === null ? 0 : 1;
}

export function collectTradeReservedConversionRefs(
  rows: AccountStatementRow[],
  diagnostics?: TradeReservationDiagnostics,
): ReadonlySet<string> {
  const indexes = buildTradeReservationIndexes(rows);
  const reserved = new Set<string>();
  const processedStrictProbes = new Set<string>();
  const processedLegacyProbes = new Set<string>();
  // Equal amounts of one day share a probe, so the earliest sale and the latest purchase decide which conversions are in order.
  const times = new Map<string, { Sell: number; Buy: number }>();
  const amountKey = (trade: AccountStatementRow) => `${rawStatementDatePrefix(trade.date)}|${normalizedCurrency(trade.ccy)}|${tradeConversionAmountCcy(trade)}`;
  for (const trade of rows) {
    if ((trade.type !== "Buy" && trade.type !== "Sell") || trade.kept_usd) continue;
    const key = amountKey(trade), known = times.get(key) ?? { Sell: Infinity, Buy: -Infinity }, at = lightyearTimestampSeconds(trade.date);
    if (trade.type === "Sell") known.Sell = Math.min(known.Sell, at ?? -Infinity);
    else known.Buy = Math.max(known.Buy, at ?? Infinity);
    times.set(key, known);
  }
  for (const trade of rows) {
    if ((trade.type !== "Buy" && trade.type !== "Sell") || trade.kept_usd) continue;
    const day = statementDay(trade.date);
    // The conversion is built around the cash that moves in the trade currency:
    // the gross for a buy and the net for a sell, since the fee sits inside the
    // gross. Reserving a sell against its gross looked for a conversion the
    // statement never contains.
    const conversionAmount = tradeConversionAmountCcy(trade);
    const currency = normalizedCurrency(trade.ccy);
    const time = times.get(amountKey(trade))!;
    const inOrder = (row: AccountStatementRow) => { const at = lightyearTimestampSeconds(row.date); return at === null || time.Sell <= at || time.Buy >= at; };

    if (day !== null && isFinitePositive(conversionAmount) && currency !== "EUR") {
      const wildcardCurrency = currency === "";
      const probeIdentity = strictTradeProbeIdentity(day, currency, wildcardCurrency, conversionAmount);
      if (processedStrictProbes.has(probeIdentity)) {
        incrementTradeReservationDiagnostic(diagnostics, "strict_cache_hits");
      } else {
        incrementTradeReservationDiagnostic(diagnostics, "strict_queries");
        queryTradeReservationIndex(
          indexes.strictH17,
          strictTradeReservationKey(day, wildcardCurrency ? "*" : currency, wildcardCurrency),
          conversionAmount,
          strictCandidateResidualTolerance(conversionAmount, conversionAmount),
          row => {
            const rowCurrency = normalizedCurrency(row.ccy);
            return statementDay(row.date) === day &&
              rowCurrency !== "" &&
              rowCurrency !== "EUR" &&
              (wildcardCurrency || rowCurrency === currency) &&
              hasExactCandidateResidual(row.gross_amount, conversionAmount) && inOrder(row);
          },
          reference => reserveAndPruneTradeReference(reference, reserved, indexes.strictH17, indexes.legacyH16),
          strictTradeReservationBounds(conversionAmount),
          () => incrementTradeReservationDiagnostic(diagnostics, "strict_candidate_visits"),
        );
        processedStrictProbes.add(probeIdentity);
      }
    }

    if (validateTradeAmounts(trade) === null && currency !== "EUR") {
      const datePrefix = rawStatementDatePrefix(trade.date);
      const roundedConversionAmount = roundMoney(conversionAmount);
      const probeIdentity = legacyTradeProbeIdentity(datePrefix, currency, conversionAmount);
      if (processedLegacyProbes.has(probeIdentity)) {
        incrementTradeReservationDiagnostic(diagnostics, "legacy_cache_hits");
      } else {
        incrementTradeReservationDiagnostic(diagnostics, "legacy_queries");
        queryTradeReservationIndex(
          indexes.legacyH16,
          legacyTradeReservationKey(datePrefix, currency),
          roundedConversionAmount,
          LEGACY_CENT_MATCH_TOLERANCE,
          row => rawStatementDatePrefix(row.date) === datePrefix &&
            normalizedCurrency(row.ccy) === currency &&
            agreesToCent(Math.abs(row.gross_amount), conversionAmount) && inOrder(row),
          reference => reserveAndPruneTradeReference(reference, reserved, indexes.strictH17, indexes.legacyH16),
          undefined,
          () => incrementTradeReservationDiagnostic(diagnostics, "legacy_candidate_visits"),
        );
        processedLegacyProbes.add(probeIdentity);
      }
    }
  }
  return reserved;
}
