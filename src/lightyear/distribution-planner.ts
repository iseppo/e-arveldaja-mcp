import { resolveFrozenFxOutcomes, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { extractDistributions, isBookableDistribution, type LightyearDistribution } from "./distribution-extraction.js";
import { computeDistributionsProjection, type DistributionsProjection } from "./distribution-projection.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import type { Replay } from "./replay.js";
import type { Run } from "./run.js";
import { selected, type BookingPeriod } from "./settlement.js";
import { tradeReservedConversionRefs } from "./trade-extraction.js";
import { wrapUntrustedOcr } from "../mcp-json.js";

/**
 * The income of some days, in EUR. Income converted on its own has the EUR of that conversion, the rest the ECB rate of its day.
 * The rates of the run come first. An execute passes the approved `frozen` ones and never fetches.
 */
export async function incomeOf(run: Pick<Run, "rows" | "odd" | "since" | "rates">, period: BookingPeriod, ecb: EcbRateDeps | undefined, frozen?: FrozenFxOutcomes): Promise<{ distributions: LightyearDistribution[]; warnings: string[]; fxOutcomes: FrozenFxOutcomes }> {
  const rows = [...run.rows, ...run.odd.map((row, index) => ({ ...row, row_index: run.rows.length + index }))], reserved = tradeReservedConversionRefs(rows), odd = new Set(run.odd.map((_, index) => run.rows.length + index));
  const isMeant = (row: LightyearDistribution) => odd.has(row.row_index) || selected(period, run.since, row);
  const first = extractDistributions(rows, reserved), needed = new Set(first.distributions.filter(isMeant).map(row => `${row.currency}:${row.date}`));
  const fxOutcomes = frozen ?? { ...run.rates, ...await resolveFrozenFxOutcomes([...first.ecbKeys].filter(key => needed.has(key) && !(key in run.rates)), ecb) };
  const { distributions, warnings } = extractDistributions(rows, reserved, { fxOutcomes }), reviewed = distributions.filter(row => row.fx_review_reason !== null);
  return {
    // Without a name nothing can recognise it next time.
    distributions: distributions.filter(isMeant).map(row => row.reference.trim() === "" ? { ...row, fx_review_reason: fxReason("reference_missing") } : row),
    warnings: warnings.filter((_, index) => isMeant(reviewed[index]!)), fxOutcomes,
  };
}

/** Inputs of one income run after the statement is read (shared by book_lightyear_distributions and the rebuild). */
export interface LightyearDistributionsPlanInput {
  run: Run;
  /** The income of the days to book, valued. */
  distributions: LightyearDistribution[];
  warnings: string[];
  accounts: {
    broker_account: number; broker_dimension_id?: number; income_account: number; interest_account: number;
    fund_distribution_account: number; reward_account: number; tax_account?: number; fee_account: number;
  };
}

/** Income to book. What comes in has a value of its own, so it never waits for what is before it. */
export function planLightyearDistributions({ run, distributions, warnings, accounts }: LightyearDistributionsPlanInput): DistributionsProjection & { replay: Replay } {
  const { coverage } = run, booked = new Map<string, number[]>(), notes: string[] = [];
  const replay = run.replay(new Set(distributions.filter(row => coverage.of(row.reference).state === "open" && isBookableDistribution(row)).map(row => row.reference)));
  const rows = distributions.map((row): LightyearDistribution => {
    const state = row.reference.trim() === "" ? undefined : replay.state(row.reference);
    if (state?.state === "booked") { booked.set(row.reference, state.ids); return row; }
    if (state?.state !== "disputed") return row;
    const reason: FxReviewReason = { ...fxReason(state.asked ? "lightyear_own_entry" : "reference_journal_conflict"), message: state.message };
    return { ...row, fx_review_reason: reason, ...(state.ids.length ? { candidate_journal_ids: state.ids } : {}) };
  });
  const checked = rows.map((row): LightyearDistribution => {
    const valued = booked.has(row.reference) || !isBookableDistribution(row) ? undefined : replay.of(row.reference);
    return valued?.ok === false ? { ...row, fx_review_reason: valued.reason } : row;
  });
  const disputed = checked.filter(row => row.fx_review_reason && ["lightyear_own_entry", "reference_journal_conflict"].includes(row.fx_review_reason.code));
  if (disputed.length) notes.push(`${disputed.length} row(s) are held: ${[...new Set(disputed.map(row => `${wrapUntrustedOcr(row.reference)}: ${row.fx_review_reason!.message}`))].slice(0, 5).join(" ")}`);
  const projection = computeDistributionsProjection({ distributions: checked, booked, seedWarnings: [...warnings, ...notes, ...coverage.notes, ...replay.notes], ...accounts });
  if (coverage.questions.length) projection.ownEntries = coverage.questions;
  return { ...projection, replay };
}
