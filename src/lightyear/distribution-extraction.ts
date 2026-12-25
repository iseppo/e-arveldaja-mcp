import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import {
  agreesToCent,
  boundedIeeeNoise,
  convertForeignToEur,
  fxReason,
  hasExactRoundedMoneyBalance,
  isFiniteNonNegative,
  isFinitePositive,
  KNOWN_CASH_EQUIVALENT_TICKERS,
  MAX_UNAMBIGUOUS_MONEY_CENTS,
  moneyToSafeCents,
  normalizedCurrency,
  resolveFxPair,
  validateConversionAmounts,
  type DistributionFxProvenance,
  type FxReviewReason,
} from "./fx.js";
import {
  fxOutcomeKey,
  replayFrozenFx,
  resolveFrozenFxOutcomes,
  type EcbRateDeps,
  type FrozenFxOutcomes,
} from "../fx/ecb-rates.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { roundMoney } from "../money.js";
import {
  buildConversionCandidateIndex,
  buildDistributionCandidateIndex,
  conversionInOrder,
  conversionRowsByReference,
  conversionTime,
  countCappedDistributionOwners,
  probeCappedReferences,
  statementDay,
  type CappedReferenceMatch,
} from "./conversion-reservations.js";
import { bookedConversionUsers } from "./conversion-facts.js";
import { usdCentsToEurCents } from "./usd-pool.js";
import { tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";

export interface LightyearDistribution {
  row_index: number;
  date: string;
  reference: string;
  type: AccountStatementRow["type"];
  ticker: string;
  isin: string;
  currency: string;
  gross_amount: number;
  fee: number;
  net_amount: number;
  tax_amount: number;
  gross_eur: number | null;
  fee_eur: number | null;
  net_eur: number | null;
  tax_eur: number | null;
  fx_provenance: DistributionFxProvenance | null;
  fx_review_reason: FxReviewReason | null;
  /** Journals that the review reason is about. */
  candidate_journal_ids?: number[];
}

export interface DistributionExtractionResult {
  distributions: LightyearDistribution[];
  warnings: string[];
  consumedConversionRefs: Set<string>;
  /** `"<CCY>:<day>"` keys of rows valued (or to be valued) at the ECB rate. */
  ecbKeys: Set<string>;
  /** row_index of foreign rows with no conversion candidate on the statement (retained in that currency). */
  unconvertedRowIndexes: Set<number>;
}

export type LightyearFxSource = "statement" | "ecb";

export interface DistributionExtractionOptions {
  fxSource?: LightyearFxSource;
  /** ECB outcomes to value with; absent on the first (key-collecting) pass. */
  fxOutcomes?: FrozenFxOutcomes;
}

export function distributionWarning(
  reference: string,
  reason: FxReviewReason,
  candidateReference?: string,
): string {
  const candidate = candidateReference === undefined
    ? ""
    : ` Conversion ${wrapUntrustedOcr(candidateReference) ?? ""}.`;
  return `${wrapUntrustedOcr(reference) ?? ""}: distribution review [${reason.code}] ${reason.message}${candidate}`;
}

function hasRawDistributionArithmetic(row: AccountStatementRow): boolean {
  const componentTotal = row.net_amount + row.tax_amount + row.fee;
  if (!Number.isFinite(componentTotal)) return false;
  const residual = Math.abs(row.gross_amount - componentTotal);
  return Number.isFinite(residual) &&
    residual <= 0.01 + boundedIeeeNoise(
      row.gross_amount,
      componentTotal,
      row.net_amount,
      row.tax_amount,
      row.fee,
    );
}

function nominalDistributionFailure(row: AccountStatementRow, currency: string): FxReviewReason | null {
  if (currency === "") return fxReason("distribution_currency_missing");
  if (
    !isFinitePositive(row.gross_amount) ||
    !isFiniteNonNegative(row.net_amount) ||
    !isFiniteNonNegative(row.tax_amount) ||
    !isFiniteNonNegative(row.fee) ||
    !hasRawDistributionArithmetic(row) ||
    !agreesToCent(row.gross_amount, row.net_amount + row.tax_amount + row.fee) ||
    (currency !== "EUR" && !isFinitePositive(row.net_amount))
  ) return fxReason("distribution_amount_conflict");
  return null;
}

export function isBookableDistribution(distribution: LightyearDistribution): boolean {
  const { gross_eur, net_eur, tax_eur, fee_eur } = distribution;
  if (
    distribution.fx_review_reason !== null ||
    gross_eur === null || net_eur === null || tax_eur === null || fee_eur === null ||
    !isFinitePositive(gross_eur) ||
    !isFiniteNonNegative(net_eur) ||
    !isFiniteNonNegative(tax_eur) ||
    !isFiniteNonNegative(fee_eur) ||
    !hasExactRoundedMoneyBalance(gross_eur, net_eur, tax_eur, fee_eur)
  ) return false;
  return distribution.currency === "EUR"
    ? distribution.fx_provenance === null
    : distribution.fx_provenance !== null;
}

export function sumBookableDistributionGrossEur(distributions: readonly LightyearDistribution[]): number {
  let totalCents = 0;
  for (const distribution of distributions) {
    if (!isBookableDistribution(distribution) || distribution.gross_eur === null) continue;
    const grossCents = moneyToSafeCents(distribution.gross_eur);
    if (grossCents === null) return 0;
    const nextTotal = totalCents + grossCents;
    if (!Number.isSafeInteger(nextTotal) || nextTotal > MAX_UNAMBIGUOUS_MONEY_CENTS) return 0;
    totalCents = nextTotal;
  }
  return roundMoney(totalCents / 100);
}

export function extractDistributions(
  rows: AccountStatementRow[],
  tradeReservedConversionRefs: ReadonlySet<string>,
  options: DistributionExtractionOptions = {},
): DistributionExtractionResult {
  const ecbKeys = new Set<string>();
  const unconvertedRowIndexes = new Set<number>();
  const sourceRows = rows.filter(r => r.type === "Distribution" || r.type === "Dividend" || r.type === "Interest" || r.type === "Reward");
  const sourceRowsByIndex = new Map(sourceRows.map(row => [row.row_index, row]));
  const conversions = conversionRowsByReference(rows);
  const conversionTimes = new Map([...conversions].map(([reference, legs]) => [reference, conversionTime(legs)]));
  const distributions: LightyearDistribution[] = sourceRows.map(row => ({
    row_index: row.row_index,
    date: statementDay(row.date) ?? parseLightyearDate(row.date),
    reference: row.reference,
    type: row.type,
    ticker: row.ticker,
    isin: row.isin,
    currency: normalizedCurrency(row.ccy),
    gross_amount: row.gross_amount,
    fee: row.fee,
    net_amount: row.net_amount,
    tax_amount: row.tax_amount,
    gross_eur: null,
    fee_eur: null,
    net_eur: null,
    tax_eur: null,
    fx_provenance: null,
    fx_review_reason: null,
  }));

  const rawCandidateIndex = buildConversionCandidateIndex(rows);
  const availableCandidateIndex = buildConversionCandidateIndex(rows, tradeReservedConversionRefs);
  /** Conversions that booked income used, by the books. They are not in the candidate indexes. */
  const users = bookedConversionUsers(rows);
  const income = new Set(sourceRows.map(row => row.reference));
  const claims = new Map([...users].flatMap(([conversion, user]) => income.has(user) ? [[user, conversion] as const] : []));
  const rawCandidates = new Map<LightyearDistribution, CappedReferenceMatch>();
  const availableCandidates = new Map<LightyearDistribution, CappedReferenceMatch>();
  for (const distribution of distributions) {
    const source = sourceRowsByIndex.get(distribution.row_index)!;
    const day = statementDay(source.date);
    const nominalFailure = day === null
      ? fxReason("invalid_date")
      : nominalDistributionFailure(source, distribution.currency);
    const canProbe = !source.kept_usd && day !== null && distribution.currency !== "" && distribution.currency !== "EUR" && isFinitePositive(distribution.net_amount);
    const received = lightyearTimestampSeconds(source.date);
    /** A conversion before the income cannot have converted it. */
    const possible = (reference: string): boolean => conversionInOrder(source.type, received, conversionTimes.get(reference) ?? null);
    const claimed = claims.get(source.reference);
    const raw = claimed !== undefined ? { count: 1 as const, uniqueReference: claimed } : canProbe
      ? probeCappedReferences(rawCandidateIndex, day, distribution.currency, distribution.net_amount, possible)
      : { count: 0 as const, uniqueReference: null };
    const available = claimed !== undefined ? raw : canProbe
      ? probeCappedReferences(availableCandidateIndex, day, distribution.currency, distribution.net_amount, possible)
      : { count: 0 as const, uniqueReference: null };
    rawCandidates.set(distribution, raw);
    availableCandidates.set(distribution, available);
    if (nominalFailure) {
      distribution.fx_review_reason = nominalFailure;
      continue;
    }
    if (source.held_by !== undefined) {
      rawCandidates.set(distribution, { count: 2, uniqueReference: null });
      distribution.fx_review_reason = fxReason("lightyear_conversion_claimed", source.held_by);
      continue;
    }
    if (distribution.currency === "EUR") {
      try {
        const grossEur = roundMoney(distribution.gross_amount);
        const netEur = roundMoney(distribution.net_amount);
        const taxEur = roundMoney(distribution.tax_amount);
        const feeEur = roundMoney(distribution.fee);
        if (
          !isFinitePositive(grossEur) ||
          !isFiniteNonNegative(netEur) ||
          !isFiniteNonNegative(taxEur) ||
          !isFiniteNonNegative(feeEur) ||
          !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur)
        ) {
          distribution.fx_review_reason = fxReason("distribution_amount_conflict");
          continue;
        }
        distribution.gross_eur = grossEur;
        distribution.net_eur = netEur;
        distribution.tax_eur = taxEur;
        distribution.fee_eur = feeEur;
      } catch {
        distribution.fx_review_reason = fxReason("distribution_amount_conflict");
        distribution.gross_eur = distribution.net_eur = distribution.tax_eur = distribution.fee_eur = null;
      }
      continue;
    }
  }

  const distributionCandidateIndex = buildDistributionCandidateIndex(distributions, sourceRowsByIndex);
  const ownerCounts = new Map<string, 0 | 1 | 2>();

  const consumedConversionRefs = new Set<string>(claims.values());
  const settled = new Set([...claims.keys(), ...sourceRows.flatMap(row => row.kept_usd || row.held_by !== undefined ? [row.reference] : [])]);
  for (const distribution of distributions) {
    const rawProbe = rawCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
    if (distribution.currency !== "EUR" && distribution.currency !== "" && rawProbe.count === 0) {
      unconvertedRowIndexes.add(distribution.row_index);
    }
    if (distribution.fx_review_reason || distribution.currency === "EUR") continue;
    const available = availableCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
    // A retained foreign distribution (no conversion candidate at all, not
    // even a reserved one) is valued at the ECB rate of its statement day.
    if (options.fxSource === "ecb" && rawProbe.count === 0 && available.count === 0) {
      valueAtEcbRate(distribution, sourceRowsByIndex.get(distribution.row_index)!, options.fxOutcomes, ecbKeys);
      continue;
    }
    if (available.count !== 1 || available.uniqueReference === null) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const reference = available.uniqueReference;
    const candidateRows = conversions.get(reference) ?? [];
    let ownerCount = ownerCounts.get(reference);
    if (ownerCount === undefined) {
      ownerCount = users.has(reference) ? 1 : countCappedDistributionOwners(candidateRows, distributionCandidateIndex, sourceRowsByIndex, settled);
      ownerCounts.set(reference, ownerCount);
    }
    if (ownerCount !== 1) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const eurRows = candidateRows.filter(row => normalizedCurrency(row.ccy) === "EUR");
    const foreignRows = candidateRows.filter(row => normalizedCurrency(row.ccy) === distribution.currency);
    const day = statementDay(sourceRowsByIndex.get(distribution.row_index)!.date);
    if (
      candidateRows.length !== 2 || eurRows.length !== 1 || foreignRows.length !== 1 ||
      day === null ||
      candidateRows.some(row => statementDay(row.date) !== day)
    ) {
      distribution.fx_review_reason = fxReason("invalid_conversion_pair");
      continue;
    }
    const eur = eurRows[0]!;
    const foreign = foreignRows[0]!;
    if (!isFinitePositive(Math.abs(eur.net_amount)) || !isFinitePositive(Math.abs(foreign.net_amount))) {
      distribution.fx_review_reason = fxReason("invalid_net_amount");
      continue;
    }
    const amountFailure = validateConversionAmounts(eur, foreign);
    if (amountFailure && amountFailure.code !== "conversion_fee_conflict") {
      distribution.fx_review_reason = amountFailure;
      continue;
    }
    if (eur.net_amount <= 0 || foreign.net_amount >= 0) {
      distribution.fx_review_reason = fxReason("conversion_amount_conflict");
      continue;
    }
    if (eur.fee !== 0 || foreign.fee !== 0) {
      distribution.fx_review_reason = fxReason("conversion_fee_conflict");
      continue;
    }
    const resolution = resolveFxPair(Math.abs(eur.net_amount), Math.abs(foreign.net_amount), [eur.fx_rate, foreign.fx_rate]);
    if (!resolution.ok) {
      distribution.fx_review_reason = resolution.reason;
      continue;
    }
    try {
      const netEur = roundMoney(Math.abs(eur.net_amount));
      const taxEur = roundMoney(convertForeignToEur(distribution.tax_amount, resolution.rate, resolution.orientation));
      const feeEur = roundMoney(convertForeignToEur(distribution.fee, resolution.rate, resolution.orientation));
      const grossEur = roundMoney(netEur + taxEur + feeEur);
      const directGross = convertForeignToEur(distribution.gross_amount, resolution.rate, resolution.orientation);
      const roundedDirectGross = roundMoney(directGross);
      if (
        !isFinitePositive(grossEur) ||
        !isFiniteNonNegative(netEur) ||
        !isFiniteNonNegative(taxEur) ||
        !isFiniteNonNegative(feeEur) ||
        !isFiniteNonNegative(roundedDirectGross) ||
        moneyToSafeCents(roundedDirectGross) === null ||
        !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur) ||
        !agreesToCent(grossEur, roundedDirectGross)
      ) {
        distribution.fx_review_reason = fxReason("distribution_amount_conflict");
        continue;
      }
      distribution.net_eur = netEur;
      distribution.tax_eur = taxEur;
      distribution.fee_eur = feeEur;
      distribution.gross_eur = grossEur;
      distribution.fx_provenance = {
        source: "statement_conversion",
        rate: resolution.rate,
        orientation: resolution.orientation,
        conversion_reference: reference,
        conversion_row_indexes: [eur.row_index, foreign.row_index],
      };
      consumedConversionRefs.add(reference);
    } catch {
      distribution.fx_review_reason = fxReason("distribution_amount_conflict");
      distribution.gross_eur = distribution.net_eur = distribution.tax_eur = distribution.fee_eur = null;
      distribution.fx_provenance = null;
    }
  }

  const aggregateContributors = distributions.filter(isBookableDistribution);
  const aggregateGrossCents = aggregateContributors.map(distribution =>
    distribution.gross_eur === null ? null : moneyToSafeCents(distribution.gross_eur)
  );
  let aggregateTotalCents = 0;
  let aggregateIsSafe = true;
  for (const grossCents of aggregateGrossCents) {
    if (
      grossCents === null ||
      grossCents < 0 ||
      aggregateTotalCents > MAX_UNAMBIGUOUS_MONEY_CENTS - grossCents
    ) {
      aggregateIsSafe = false;
      break;
    }
    aggregateTotalCents += grossCents;
  }

  if (!aggregateIsSafe) {
    for (const distribution of aggregateContributors) {
      if (distribution.fx_provenance !== null && distribution.fx_provenance.source === "statement_conversion") {
        consumedConversionRefs.delete(distribution.fx_provenance.conversion_reference);
      }
      distribution.gross_eur = null;
      distribution.net_eur = null;
      distribution.tax_eur = null;
      distribution.fee_eur = null;
      distribution.fx_provenance = null;
      distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    }
  }

  const warnings = distributions
    .filter(distribution => distribution.fx_review_reason !== null)
    .map(distribution => {
      const raw = rawCandidates.get(distribution) ?? { count: 0, uniqueReference: null };
      return distributionWarning(
        distribution.reference,
        distribution.fx_review_reason!,
        raw.count === 1 ? raw.uniqueReference ?? undefined : undefined,
      );
    });
  return { distributions, warnings, consumedConversionRefs, ecbKeys, unconvertedRowIndexes };
}

/**
 * Value one retained foreign distribution at the ECB rate of its statement day
 * (each leg converted and rounded, gross = net + tax + fee in cents, which must
 * agree with the directly converted gross to the cent). Without an outcome map
 * (first pass) only the key is collected.
 */
function valueAtEcbRate(
  distribution: LightyearDistribution,
  source: AccountStatementRow,
  outcomes: FrozenFxOutcomes | undefined,
  keys: Set<string>,
): void {
  const day = statementDay(source.date);
  if (day === null) {
    distribution.fx_review_reason = fxReason("invalid_date");
    return;
  }
  keys.add(fxOutcomeKey(distribution.currency, day));
  if (outcomes === undefined) {
    distribution.fx_review_reason = fxReason("fx_rate_unbound");
    return;
  }
  const outcome = replayFrozenFx(outcomes, distribution.currency, day);
  if (!outcome.ok) {
    distribution.fx_review_reason = fxReason(outcome.code);
    return;
  }
  // Exact decimal arithmetic on the published rate string (half-up cents), never a float division.
  const toEur = (amount: number) => {
    const cents = moneyToSafeCents(amount);
    const eurCents = cents === null ? null : usdCentsToEurCents(cents, outcome.rate.rate);
    return eurCents === null ? Number.NaN : eurCents / 100;
  };
  const netEur = toEur(distribution.net_amount);
  const taxEur = toEur(distribution.tax_amount);
  const feeEur = toEur(distribution.fee);
  const netCents = moneyToSafeCents(netEur);
  const taxCents = moneyToSafeCents(taxEur);
  const feeCents = moneyToSafeCents(feeEur);
  const directGross = toEur(distribution.gross_amount);
  if (netCents === null || taxCents === null || feeCents === null || moneyToSafeCents(directGross) === null) {
    distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    return;
  }
  const grossEur = roundMoney((netCents + taxCents + feeCents) / 100);
  if (
    !isFinitePositive(grossEur) ||
    !hasExactRoundedMoneyBalance(grossEur, netEur, taxEur, feeEur) ||
    !agreesToCent(grossEur, directGross)
  ) {
    distribution.fx_review_reason = fxReason("distribution_amount_conflict");
    return;
  }
  distribution.net_eur = netEur;
  distribution.tax_eur = taxEur;
  distribution.fee_eur = feeEur;
  distribution.gross_eur = grossEur;
  distribution.fx_provenance = { ...outcome.rate };
}

/**
 * The statement's distributions; with fx_source=ecb pass 1 collects the rate keys, pass 2 values the rows
 * (execute passes the plan's frozen outcomes and never fetches).
 */
export async function extractLightyearDistributions(
  rows: AccountStatementRow[], fxSource: LightyearFxSource, ecb: EcbRateDeps | undefined, frozen?: FrozenFxOutcomes,
): Promise<{ distributions: LightyearDistribution[]; warnings: string[]; fxOutcomes: FrozenFxOutcomes }> {
  const reserved = tradeReservedConversionRefsWithFunding(rows, KNOWN_CASH_EQUIVALENT_TICKERS);
  let fxOutcomes: FrozenFxOutcomes = {};
  if (fxSource === "ecb") {
    fxOutcomes = frozen ?? await resolveFrozenFxOutcomes(extractDistributions(rows, reserved, { fxSource }).ecbKeys, ecb);
  }
  const extraction = extractDistributions(rows, reserved, fxSource === "ecb" ? { fxSource, fxOutcomes } : {});
  return { distributions: extraction.distributions, warnings: extraction.warnings, fxOutcomes };
}
