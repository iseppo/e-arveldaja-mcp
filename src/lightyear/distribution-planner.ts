import type { ApiContext } from "../tools/crud-tools.js";
import { checkDistributionCheckpoints, eventJournalGuidance, poolFrontier, poolKeyId, poolRecordsFor, statementReferences, type PoolKey, type UsdPoolStore } from "./usd-pool.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { isBookableDistribution, type LightyearDistribution } from "./distribution-extraction.js";
import type { PendingPoolEvent } from "./projection-types.js";
import { fxReason, moneyToSafeCents, type FxReviewReason } from "./fx.js";
import { loadPoolRecords, poolHoldsForOrdinaryRows, statementEventHold } from "./pool-records.js";
import { checkpointOrder, compareOrder, eventOrder } from "./pool-order.js";
import { toPoolStatementRows } from "./statement-events.js";
import { poolSourceDigest } from "./pool-statement.js";
import type { OwnEntryAnswer } from "./own-entries.js";
import type { RowOutcomes } from "./row-outcomes.js";
import type { PoolOpeningPlan } from "./pool-opening.js";
import type { Account, Journal, Posting } from "../types/api.js";
import { validatePostingDimensions } from "../account-validation.js";
import { HttpError } from "../http-client.js";
import {
  computeDistributionsProjection,
  distributionContentKey,
  distributionPostings,
  findConflictedDistributionReferences,
  type DistributionsProjection,
} from "./distribution-projection.js";
import { BookingGuard } from "../booking-guard.js";
import {
  findDistributionOwnRefMismatches,
  checkExistingReferences,
  findLegacyDistributionCandidates,
  indexJournalsByDay,
  resolveExistingRefs,
} from "./journal-matching.js";

/**
 * Pool routing for retained USD distributions valued at the ECB rate (C3).
 * A row dated after the opening is logged as `distribution_in` unless a later
 * state-dependent record (buy relief, checkpoint) is already committed — then
 * it is a review (`usd_pool_backdated_event`); a row on or before an approved
 * opening is a review too (`usd_pool_before_opening`): the opening already
 * holds its USD, and a new journal for it would leave books and pool apart.
 * The frontier check runs first; there is no exemption. Without a pool key
 * (`usd_pool_account_unknown`) or store (`usd_pool_unavailable`) the rows are
 * reviews: a retained USD distribution is never booked without its pool log.
 */
async function routeDistributionPool(params: {
  api: ApiContext;
  journals: readonly Journal[];
  store: UsdPoolStore;
  key: PoolKey | null;
  rows: readonly AccountStatementRow[];
  distributions: LightyearDistribution[];
  inLock: boolean;
  poolOpening?: LightyearDistributionsPlanInput["poolOpening"];
}): Promise<{ distributions: LightyearDistribution[]; poolEvents: Map<number, PendingPoolEvent> }> {
  const poolEvents = new Map<number, PendingPoolEvent>();
  const candidates = params.distributions.filter(d =>
    d.currency === "USD" && d.fx_provenance?.source === "ecb" && isBookableDistribution(d));
  if (candidates.length === 0) return { distributions: params.distributions, poolEvents };
  const review = new Map<number, FxReviewReason>();
  const key = params.key;
  const loaded = key === null ? { ok: false as const, code: "usd_pool_account_unknown" as const } : await loadPoolRecords(params.api, params.store, key, params.inLock);
  if (!loaded.ok || key === null) {
    const guidance = "eventJournalIssue" in loaded || "deletedCheckpointId" in loaded ? loaded.detail : undefined;
    for (const d of candidates) review.set(d.row_index, fxReason(loaded.ok ? "usd_pool_account_unknown" : loaded.code, guidance));
  } else {
    const view = poolRecordsFor(loaded.records, key);
    const frontier = poolFrontier(loaded.records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key)));
    const openingOrder = view.opening ? checkpointOrder("opening", view.opening.as_of) : null;
    const rowsByIndex = new Map(params.rows.map(row => [row.row_index, row]));
    const poolRows = toPoolStatementRows(params.rows);
    const failure = await checkDistributionCheckpoints(params.api, key, view, params.journals);
    const logged = statementReferences(loaded.records);
    // Up to this day an earlier version booked the USD. The new start of the pool will hold it.
    const plan = await params.poolOpening?.(params.journals), earlier = plan?.kind === "transition" ? plan.as_of : "";
    for (const d of candidates) {
      const ts = lightyearTimestampSeconds(rowsByIndex.get(d.row_index)?.date ?? "");
      if (ts === null) { review.set(d.row_index, fxReason("invalid_date")); continue; }
      const order = eventOrder(d.reference, ts, moneyToSafeCents(d.net_amount) ?? 1);
      if (!logged.has(d.reference) && d.date <= earlier) { review.set(d.row_index, fxReason("usd_pool_before_opening")); continue; }
      if (frontier !== null && compareOrder(order, frontier.order) <= 0) {
        const beforeOpening = openingOrder !== null && compareOrder(order, openingOrder) <= 0;
        const id = logged.get(d.reference)?.journal_id;
        review.set(d.row_index, fxReason(beforeOpening ? "usd_pool_before_opening" : "usd_pool_backdated_event",
          !beforeOpening && id != null ? eventJournalGuidance(id) : undefined));
        continue;
      }
      // A distribution inflow is already recorded even when no later
      // relief or checkpoint exists and its journal dropped out of the list.
      const prior = logged.get(d.reference);
      if (prior) {
        review.set(d.row_index, statementEventHold(prior));
        continue;
      }
      if (failure) {
        review.set(d.row_index, fxReason(failure.code, failure.deletedCheckpointId !== undefined ? failure.detail : undefined));
        continue;
      }
      const usdCents = moneyToSafeCents(d.net_amount);
      const eurCents = moneyToSafeCents(d.net_eur ?? Number.NaN);
      if (usdCents === null || eurCents === null) { review.set(d.row_index, fxReason("distribution_amount_conflict")); continue; }
      const sourceDigest = poolSourceDigest(poolRows, d.reference);
      if (sourceDigest === null) { review.set(d.row_index, fxReason("usd_pool_source_unbound")); continue; }
      poolEvents.set(d.row_index, {
        record: "event", pool_key: key, ref: d.reference, ts, kind: "distribution_in",
        usd_cents: usdCents, eur_cents: eurCents, document_number: `LY:${d.reference}`, journal_broker_net_cents: eurCents,
        source_digest: sourceDigest,
      });
    }
  }
  return {
    distributions: params.distributions.map(d => review.has(d.row_index) ? { ...d, fx_review_reason: review.get(d.row_index)! } : d),
    poolEvents,
  };
}

/** Inputs of one distributions run after the statement is read (shared by book_lightyear_distributions and the Q5 rebuild). */
export interface LightyearDistributionsPlanInput {
  api: ApiContext;
  store: UsdPoolStore;
  poolKey: PoolKey | null;
  rows: AccountStatementRow[];
  distributions: LightyearDistribution[];
  warnings: string[];
  inLock: boolean;
  /** Where the USD pool starts, when it has to start anew. */
  poolOpening?: (journals: readonly Journal[]) => Promise<PoolOpeningPlan | undefined>;
  /** The chart, for the legacy-booking check. */
  chart: Account[];
  /** Turns income of days this source may not book into review rows, and leaves out what the other source booked (day-source.ts). */
  withoutClosedDays?: (distributions: LightyearDistribution[], journals: readonly Journal[]) => Promise<{ distributions: LightyearDistribution[]; warnings: string[]; outcomes?: RowOutcomes; answers?: OwnEntryAnswer[]; read?: readonly Journal[] }>;
  accounts: {
    broker_account: number; broker_dimension_id?: number; income_account: number; interest_account: number;
    fund_distribution_account: number; reward_account: number; tax_account?: number; fee_account: number;
  };
}

/** The distributions projection of one run: existing-journal checks, USD-pool routing, legacy candidates, journals. */
export async function planLightyearDistributions(input: LightyearDistributionsPlanInput): Promise<{ projection: DistributionsProjection; guard: BookingGuard }> {
  const { api, rows, accounts } = input;
  const guard = await BookingGuard.load(api);
  const checked = await input.withoutClosedDays?.(input.distributions, guard.journals), { distributions: own, warnings } = checked ?? { distributions: input.distributions, warnings: [] };
  const existing = resolveExistingRefs(guard.journals, own.map(d => ({ reference: d.reference, date: d.date })));
  const distinct = new Map(own.filter(d => existing.refs.has(d.reference))
    .map(d => [JSON.stringify([d.reference, distributionContentKey(d)]), d]));
  // The booking fills an account's only dimension (validateProjectedPostings), so
  // the expected postings get the same fill before they are compared. Without the
  // chart the comparison stays as strict as before (unfilled postings only).
  const dimensions = distinct.size > 0 && input.chart.length > 0
    ? await api.readonly.getAccountDimensions().catch((error: unknown) => { if (error instanceof HttpError) return []; throw error; })
    : [];
  existing.issues = await checkExistingReferences(api, guard.journals, existing, [...distinct.values()].map(d => {
    if (!isBookableDistribution(d)) return { reference: d.reference, date: d.date, cash: d.net_eur };
    const filled = distributionPostings(d, accounts);
    // Called only for its sole-dimension fill of `filled`; its errors are deliberately
    // ignored here: validateProjectedPostings reports them when the journal is booked.
    validatePostingDimensions(filled as Posting[], input.chart, dimensions);
    return { reference: d.reference, date: d.date, cash: d.net_eur, postings: distributionPostings(d, accounts), filled_postings: filled };
  }), accounts);
  // Even conflicting earlier bookings reserve the reference and never route into the pool.
  const unbooked = own.filter(d => !existing.refs.has(d.reference));
  const pool = await routeDistributionPool({ api, journals: guard.journals, store: input.store, key: input.poolKey, rows, distributions: unbooked, inLock: input.inLock, poolOpening: input.poolOpening });
  const ordinaryHolds = poolHoldsForOrdinaryRows(input.store, new Set(pool.distributions
    .filter(d => !pool.poolEvents.has(d.row_index) && isBookableDistribution(d))
    .map(d => d.reference)));
  const routedByIndex = new Map(pool.distributions.map(d => {
    const hold = ordinaryHolds.get(d.reference);
    return [d.row_index, hold ? { ...d, fx_review_reason: hold } : d];
  }));
  const distributions = own.map(d => routedByIndex.get(d.row_index) ?? d);
  const conflictedRefs = findConflictedDistributionReferences(distributions);
  const dayIndex = indexJournalsByDay(guard.journals);
  const ownRefCandidates = findDistributionOwnRefMismatches(dayIndex, distributions, existing, conflictedRefs);
  // The owner has said what these entries book.
  const unexplained = checked?.outcomes && checked.read ? indexJournalsByDay(checked.read.filter(journal => !checked.outcomes!.answered.has(journal.id!))) : dayIndex;
  const legacy = await findLegacyDistributionCandidates(
    api, unexplained, distributions, existing, conflictedRefs, ownRefCandidates, input.chart, accounts.broker_account, accounts.broker_dimension_id,
  );
  const projection = computeDistributionsProjection({
    distributions, existing, conflictedRefs,
    legacyCandidates: legacy.candidates, ownRefCandidates, legacyCheckIncomplete: legacy.incomplete, seedWarnings: [...input.warnings, ...warnings],
    ...accounts, poolEvents: pool.poolEvents,
  });
  if (checked?.outcomes?.questions.length) projection.ownEntries = checked.outcomes.questions;
  if (checked?.answers?.length) projection.ownAnswers = checked.answers;
  return { projection, guard };
}
