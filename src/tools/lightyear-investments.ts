import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { createHash } from "node:crypto";
import { canonicalPoolPostings, checkJournalDetail, isEurJournal, listedJournalConflicts, type JournalExpectation } from "../lightyear/journal-evidence.js";
import { checkJournalReservations, journalReservations, pendingJournals } from "../lightyear/journal-reservations.js";
import {
  LIGHTYEAR_MAX_CSV_SIZE,
  parseAccountStatement,
  unknownLightyearTypes,
  parseCapitalGains,
  parseLightyearDate,
  type AccountStatementRow,
  type CapitalGainsRow,
} from "../lightyear/csv.js";
import {
  assertFileInputSnapshotIdentity,
  captureFileInputSnapshot,
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  planBoundFileReference,
  storedSourceBindings,
  type FileInputSnapshot,
  type FileInputSource,
} from "../file-input-snapshot.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import {
  FX_REVIEW_MESSAGES,
  fxReason,
  KNOWN_CASH_EQUIVALENT_TICKERS,
  MAX_UNAMBIGUOUS_MONEY_CENTS,
  moneyToSafeCents,
  normalizedCurrency,
  type FxReviewCode,
  type FxReviewReason,
} from "../lightyear/fx.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import {
  classifyTradeIntrinsicReadiness,
  extractTrades,
  fxReviewWarning,
  quantityToSafeMicrounits,
  tradeFeeInEur,
  tradeReservedConversionRefs,
  type InvestmentTrade,
} from "../lightyear/trade-extraction.js";
import type { ApiContext } from "./crud-tools.js";
import type { Account, Journal } from "../types/api.js";
import {
  findDistributionOwnRefMismatches,
  findExistingJournalsByRef,
  indexJournalsByDay,
  matchJournalsByRef,
  resolveExistingRefs,
  checkExistingReferences,
  type LightyearRefLookup,
} from "../lightyear/journal-matching.js";
import {
  checkMixedMonthsBeforeReopening,
  conflictsWithLoggedEvent,
  deletedCheckpointFailure,
  defaultUsdPoolStore,
  eventExpectation,
  eventJournalGuidance,
  insertPoolEvent,
  lightyearAccountFromFileName,
  gainsAccountConflict,
  gainsMethodFromFileName,
  poolCandidateGuidance,
  poolConnectionIdentity,
  poolKeyId,
  poolRecordsFor,
  poolStateAtEnd,
  replayUsdOpening,
  statementPeriodFromFileName,
  USD_POOL_REVIEW_MESSAGES,
  usdCentsToEurCents,
  usdPoolRecordKey,
  validateUsdPool,
  withUsdPoolLock,
  withUsdHistoryLock,
  type OpeningReplaySummary,
  type PoolKey,
  type UsdPoolCheckpoint, type UsdPoolRecord,
  type UsdPoolEvent,
  type UsdPoolStore,
} from "../lightyear/usd-pool.js";
import { LockBusyError } from "../file-lock.js";
import { toolError } from "../tool-error.js";
import type { LightyearSuppressedWarnings, LyPosting, PendingPoolEvent } from "../lightyear/projection-types.js";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { HttpError } from "../http-client.js";
import { InvocationStoppedError } from "../invocation-stop.js";
import { CompanySwitchConfirmationRequiredError } from "../connection-safety.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { PlanStoreError, type PlanData, type PlanRecord } from "../plan-store.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { BookingGuard, formatDocNumber, type DocKey } from "../booking-guard.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import {
  buildLightyearExecutionPlanInput,
  executeLightyearCommands,
  LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
  LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN,
  LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY,
  LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN,
  LIGHTYEAR_TRADE_CREATE_CATEGORY,
  LIGHTYEAR_TRADES_PLAN_DOMAIN,
  lightyearDistributionCommandId,
  lightyearFxRevaluationCommandId,
  lightyearTradeCommandId,
  type LightyearExecutionCommand,
} from "./lightyear-plan.js";
import { logAudit } from "../audit-log.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import type { TradeCommand, TradeResultPool, TradeResultRow, TradesProjection } from "../lightyear/trade-projection.js";
import {
  bookedStatementRefs,
  capitalGainsCoverage,
  firstPoolBarrier,
  type PoolBarrier,
} from "../lightyear/pool-barrier.js";
import { unbookedNote, unbookedUpTo, openingInstruction, openingLines, openingRecords, openingWaits, planPoolOpening, type LightyearBalance, type PoolOpeningPlan, type UsdPoolOpeningDecision, isWholeHistory } from "../lightyear/pool-opening.js";
import {
  distributionManualResult,
  distributionSourceFields,
  findConflictedDistributionReferences,
  routeDistributionReviews,
  distributionContentKey,
  type DistributionCommand,
  type DistributionsProjection,
} from "../lightyear/distribution-projection.js";
import {
  extractDistributions,
  extractLightyearDistributions,
  isBookableDistribution,
  sumBookableDistributionGrossEur,
  type LightyearDistribution,
  type LightyearFxSource,
} from "../lightyear/distribution-extraction.js";
import {
  fxOutcomeKey,
  readFrozenFxOutcomes,
  replayFrozenFx,
  resolveFrozenFxOutcomes,
  type EcbRateDeps,
  type FrozenFxOutcomes,
} from "../fx/ecb-rates.js";
import { checkpointOrder, compareOrder, endOfDaySeconds, eventOrder } from "../lightyear/pool-order.js";
import { openingReplayRows, reconcileHandledStatementCash } from "../lightyear/statement-cash.js";
import { findUnregisteredDrafts } from "./account-balance.js";
import { isOpeningBalanceJournal } from "../opening-balance-journal.js";
import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTool } from "../mcp-compat.js";
import { z } from "zod";
import { batch, mutate, readOnly } from "../annotations.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT, DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT } from "../accounting-defaults.js";
import { roundMoney } from "../money.js";
import {
  resolveAccountByName,
  resolveFxAccount,
  resolveOtherFinancialIncomeAccount,
  resolveSecuritiesExpenseAccount,
  resolveSecuritiesIncomeAccount,
} from "../account-resolution.js";
import { planLightyearTrades } from "../lightyear/trade-planner.js";
import { buildMonthlyRegister, registerDigest, renderMonthlyRegister, type MonthlyRegister } from "../lightyear/monthly-register.js";
import { monthlyMixedSchema, groupMonthlyMixed, type MixedMonth } from "../lightyear/monthly-mixed.js";
import { costBasisArgument, costBasisSchema, CostBasisError, COST_METHOD_NAMES, earlierGainsMethodSchema, methodChangeSchema, type CostMethod, type CostBasisInput, type CostMethodChangeReview, type MethodChange } from "../lightyear/cost-basis.js";
import { compareCostMethods, costComparisonSchema, openingFromHistory } from "../lightyear/cost-comparison.js";
import { dayAfter } from "../financial-period.js";
import { resolveFinancialYearContaining } from "./annual-report.js";
import { dayRule, frequencyJournals, holdTradeCommands, type DayRule } from "../lightyear/cross-source.js";
import type { RowOutcomes } from "../lightyear/row-outcomes.js";
import { isOrdinaryEntry, ownEntryAnswers, OwnerStop, type GivenAnswer, type OwnEntryAnswer, type OwnEntryQuestion } from "../lightyear/own-entries.js";
import { lightyearBookings, type LightyearSource } from "../lightyear/day-source.js";
import { resolveBankDimensionsSafe } from "../bank-posting-duplicate-guard.js";
import {
  describeAccountingRuleScope, effectiveLightyearBookingFrequency, getLightyearBookingFrequencyHistory, saveLightyearBookingFrequency,
  type LightyearBookingFrequency, type LightyearBookingFrequencyEntry, type SaveLightyearBookingFrequencyResult,
} from "../accounting-rules.js";
import { activityHelp, activitySchema, HISTORY_FROM, openActivity, wholeHistory, type LightyearActivity } from "../lightyear/mcp-activity.js";
import { addUtcDays } from "../date-utils.js";
import { checkMcpAccountBinding, reboundThrough, type McpAccountBindingIssue } from "../lightyear/mcp-account-binding.js";
import { verifyMixedHistory } from "../lightyear/verify-mixed-history.js";
import { dayBefore } from "../financial-period.js";
import { groupMonthlyBuys, monthEnd, monthlyBuysSchema, monthlySummary, type MonthlySummary } from "../lightyear/monthly-buys.js";
import { inspectMonthlyDuplicate, monthlyTitlesMatch, readMonthlyJournal } from "../lightyear/monthly-inspection.js";
import { reserveMonthlyEvents } from "../lightyear/monthly-mixed-events.js";
import { savePeriods } from "../lightyear/cost-method-periods.js";
import { releaseDeletedMonths } from "../lightyear/deleted-months.js";
import { bindPriorHistory, duplicateMethodWarnings, planCostMethod, POOL_HISTORY_UNAVAILABLE, orderRefs, priorOrdersDigest, releaseDeletedTradeClaims, reserveTrade, tradeHistory, tradeHistoryHold, transitionEvidence, withDeletedJournals, type CostMethodPlan, type MethodDecision, type TradeClaim, type TradeHistoryRow } from "../lightyear/trade-history.js";
import { tradesFingerprint, tradesReviewCommands } from "../lightyear/trade-review.js";
import { planLightyearDistributions } from "../lightyear/distribution-planner.js";
import { distributionsFingerprint, distributionsReviewCommands } from "../lightyear/distribution-review.js";
import { isStrictDate } from "../strict-date.js";
import { loadPoolRecords, poolHoldsForOrdinaryRows, recoverPoolRecords, statementEventHold } from "../lightyear/pool-records.js";
import { statementPool, toPoolStatementRows, withLoggedReferences } from "../lightyear/statement-events.js";
import { statementCoversPoolSince, usdRates, withEcbValues } from "../lightyear/trade-valuation.js";

const MAX_CSV_SIZE = LIGHTYEAR_MAX_CSV_SIZE;

// Standard-chart fallbacks for Lightyear Interest ("Intressitulu hoiustelt") and
// fund Distribution ("Tulu fondiosakute ümberhindlusest") rows; name-resolved first.
const DEFAULT_INTEREST_INCOME_ACCOUNT = 8400;
const DEFAULT_FUND_DISTRIBUTION_ACCOUNT = 8320;

async function readCsvFile(
  source: FileInputSource,
  operation: string,
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<string> {
  return (await captureFileInputSnapshot(source, {
    runtimeSafetyContext,
    operation,
    allowedExtensions: [".csv"],
    maxSize: MAX_CSV_SIZE,
  })).text();
}

function fileInputSource(filePath: string | undefined, fileRef: string | undefined): FileInputSource {
  return {
    ...(filePath !== undefined ? { file_path: filePath } : {}),
    ...(fileRef !== undefined ? { file_ref: fileRef } : {}),
  };
}

type PortfolioTradeBaseDto = {
  reference: string;
  ticker: string;
  isin: string;
  type: "Buy" | "Sell";
  date: string;
  quantity: number;
  currency: string;
  gross_amount: number;
};

type BookedBasisTradeDto = PortfolioTradeBaseDto & {
  status: "intrinsically_ready";
  eur_amount: number;
  trade_fee_eur: number;
};

type SkippedTradeDto = PortfolioTradeBaseDto & {
  status: "skipped";
  skip_reason: {
    code: "default_cash_equivalent";
    message: string;
  };
};

type ReviewRequiredTradeDto = PortfolioTradeBaseDto & {
  status: "review_required";
  review_reason: FxReviewReason;
};

const SAFE_PORTFOLIO_TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9._+:/-]{0,31}$/;
const SAFE_PORTFOLIO_ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const SAFE_PORTFOLIO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_PORTFOLIO_CURRENCY_RE = /^[A-Z]{3}$/;

function renderPortfolioTicker(value: string): string {
  return SAFE_PORTFOLIO_TICKER_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioIsin(value: string): string {
  return value === "" || SAFE_PORTFOLIO_ISIN_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioDate(value: string): string {
  const match = SAFE_PORTFOLIO_DATE_RE.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month >= 1 && month <= 12 && day >= 1 && day <= monthDays[month - 1]!) return value;
  }
  return value === "" ? value : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioCurrency(value: string): string {
  return value === "" || SAFE_PORTFOLIO_CURRENCY_RE.test(value)
    ? value
    : (wrapUntrustedOcr(value) ?? "");
}

function renderPortfolioQuantity(value: number): number {
  const units = quantityToSafeMicrounits(value);
  return units === null ? value : units / 1_000_000;
}

function portfolioTradeBaseDto(trade: InvestmentTrade): PortfolioTradeBaseDto {
  return {
    reference: wrapUntrustedOcr(trade.reference) ?? "",
    ticker: renderPortfolioTicker(trade.ticker),
    isin: renderPortfolioIsin(trade.isin),
    type: trade.type,
    date: renderPortfolioDate(trade.date),
    quantity: renderPortfolioQuantity(trade.quantity),
    currency: renderPortfolioCurrency(trade.ccy),
    gross_amount: trade.gross_amount_ccy,
  };
}

function bookedBasisTradeDto(trade: InvestmentTrade, convertedTradeFee: number): BookedBasisTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "intrinsically_ready",
    eur_amount: trade.eur_amount,
    trade_fee_eur: convertedTradeFee,
  };
}

function skippedTradeDto(trade: InvestmentTrade): SkippedTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "skipped",
    skip_reason: {
      code: "default_cash_equivalent",
      message: "Default cash-equivalent instruments are excluded from the analytical WAC basis.",
    },
  };
}

function reviewRequiredTradeDto(trade: InvestmentTrade, reason: FxReviewReason): ReviewRequiredTradeDto {
  return {
    ...portfolioTradeBaseDto(trade),
    status: "review_required",
    review_reason: reason,
  };
}

/** Max journal detail GETs spent on loading earlier drafts' postings. */
export const PENDING_DUPLICATE_DETAIL_LIMIT = 50;

/**
 * An earlier, still-unregistered journal that claims a statement reference
 * this run skipped as a duplicate. This run did not create or review it, so it
 * is reported with its own date and postings for comparison with the
 * statement row — never merged into the confirm list.
 */
export interface LightyearPendingDuplicateJournal {
  journal_id: number;
  /** Statement reference the journal claims (sandboxed CSV text). */
  reference: string;
  effective_date: string;
  /** Sandboxed: may carry CSV-origin text. */
  document_number: string | null;
  /** Sandboxed: may carry CSV-origin text. */
  title: string | null;
  postings: Array<{
    accounts_id: number;
    accounts_dimensions_id: number | null;
    type: "D" | "C" | null;
    amount: number;
    base_amount: number | null;
    cl_currencies_id: string | null;
  }> | null;
  /** Postings could not be loaded (detail budget or read failure); read the journal with get_journal. */
  postings_unavailable?: true;
  /**
   * The journal's current detail no longer matches the list entry that made it
   * a pending draft for `reference` (it was registered, deleted, or its
   * document number no longer claims the reference). The entry shows the
   * current detail and `postings: null`; it is held — never offered for
   * approval as a matching draft.
   */
  snapshot_mismatch?: LightyearPendingDuplicateMismatch;
  /** Held for manual review and excluded from every approval list. */
  confirmation_blocked?: true;
  /** Original journal to reconcile when a draft disagrees with pool history. */
  recorded_journal_id?: number;
  history_guidance?: string;
}

export type LightyearPendingDuplicateMismatch = "registered_since_listing" | "deleted_since_listing" | "reference_changed" | "journal_id_changed";

/**
 * Earlier unregistered drafts for the skipped duplicate refs, with their
 * postings (fetched per journal when the list omitted them, bounded by
 * PENDING_DUPLICATE_DETAIL_LIMIT). A failed or over-budget read leaves
 * `postings: null` with `postings_unavailable` rather than failing the run.
 */
export async function loadPendingDuplicateJournals(
  api: ApiContext,
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
  store: UsdPoolStore = defaultUsdPoolStore,
  preview?: { key: PoolKey | null; includeAll?: boolean; executed?: boolean },
): Promise<LightyearPendingDuplicateJournal[]> {
  const seen = new Set<number>();
  const matches: Array<{ reference: string; journal: Journal }> = [];
  const counts = new Map<string, number>();
  const dates = new Map<string, Set<string>>();
  for (const lookup of lookups) {
    const days = dates.get(lookup.reference) ?? new Set<string>();
    days.add(lookup.date);
    dates.set(lookup.reference, days);
  }
  const listed = new Map<string, Journal>();
  for (const match of matchJournalsByRef(allJournals, lookups)) {
    counts.set(match.reference, (counts.get(match.reference) ?? 0) + 1);
    const id = match.journal.id;
    if (typeof id === "number" && match.journal.document_number === `LY:${match.reference}`) listed.set(match.journal.document_number, match.journal);
    if (match.journal.registered || typeof id !== "number" || seen.has(id)) continue;
    seen.add(id);
    matches.push(match);
  }
  if (!matches.length && !(preview?.key && listed.size)) return [];
  // A retry can have no new pool commands. Check persisted intents even
  // then, including those from another pool on this same connection.
  const unresolved = new Set<string>();
  const pendingByRef = new Map<string, UsdPoolEvent>();
  const loggedByRef = new Map<string, UsdPoolEvent>();
  const loggedById = new Map<number, UsdPoolEvent>();
  const retryCandidates = new Map<string, Journal>();
  let unreadable = false;
  try {
    store.reset();
    // Only preview can recover intents. Execute may already hold this lock.
    const key = preview?.executed ? null : preview?.key;
    if (key && listed.size) {
      for (const intent of poolRecordsFor(store.read() ?? [], key).intents) {
        const candidate = listed.get(intent.document_number);
        if (candidate && counts.get(intent.ref) === 1 && Number.isSafeInteger(candidate.id) && candidate.id! > 0) {
          retryCandidates.set(intent.document_number, candidate);
        }
      }
      if (retryCandidates.size) {
        const recovered = await withUsdPoolLock(key, store, () => recoverPoolRecords(api, store, key, retryCandidates));
        if (!recovered.ok) for (const number of retryCandidates.keys()) unresolved.add(number);
      }
    }
    const records = store.read();
    if (records === null) unreadable = true;
    for (const record of records ?? []) {
      if (record.record !== "event") continue;
      if (record.state === "intent") {
        unresolved.add(record.document_number);
        pendingByRef.set(record.ref, record);
      } else {
        loggedByRef.set(record.ref, record);
        if (record.journal_id !== null) loggedById.set(record.journal_id, record);
      }
    }
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    unreadable = true;
  }
  let budget = PENDING_DUPLICATE_DETAIL_LIMIT;
  const out: LightyearPendingDuplicateJournal[] = [];
  for (const { reference, journal } of matches) {
    const logged = loggedByRef.get(reference) ?? loggedById.get(journal.id as number);
    const ambiguous = counts.get(reference) !== 1 || dates.get(reference)?.size !== 1;
    if (preview && !preview.includeAll && !logged && !unreadable && !ambiguous && !retryCandidates.has(String(journal.document_number)) &&
        !unresolved.has(`LY:${reference}`) && !unresolved.has(String(journal.document_number))) continue;
    // Every field of an entry comes from ONE snapshot: the list entry when it
    // already carries postings, otherwise the journal's current detail. A
    // detail that no longer is an unregistered draft claiming `reference` is
    // held rather than shown with the list entry's identity.
    let snapshot: Journal = journal;
    let detailed: Journal | undefined = !logged && !retryCandidates.has(String(journal.document_number)) && journal.postings?.length ? journal : undefined;
    let mismatch: LightyearPendingDuplicateMismatch | undefined;
    if (detailed === undefined && budget > 0) {
      budget--;
      try {
        detailed = await api.journals.get(journal.id as number);
      } catch {
        detailed = undefined;
      }
      if (detailed !== undefined) {
        if (detailed.id === journal.id) snapshot = detailed;
        if (detailed.id !== journal.id) mismatch = "journal_id_changed";
        else if (detailed.is_deleted) mismatch = "deleted_since_listing";
        else if (detailed.registered) mismatch = "registered_since_listing";
        else if (!matchJournalsByRef([detailed], lookups).some(m => m.reference === reference)) mismatch = "reference_changed";
      }
    }
    const historyMismatch = logged && (!detailed || mismatch || logged.ref !== reference ||
      (!preview?.key || poolKeyId(preview.key) !== poolKeyId(logged.pool_key)) ||
      conflictsWithLoggedEvent(logged, journal, "list") || conflictsWithLoggedEvent(logged, detailed, "detail"));
    const intent = pendingByRef.get(reference);
    out.push({
      ...draftSnapshot(journal.id as number, reference, snapshot, mismatch === undefined ? detailed : undefined, mismatch),
      ...(historyMismatch ? { confirmation_blocked: true as const, recorded_journal_id: logged.journal_id ?? undefined } : {}),
      ...(intent ? { history_guidance: statementEventHold(intent).message } : {}),
      ...(unreadable || ambiguous || (!mismatch && (!dates.get(reference)?.has(snapshot.effective_date?.slice(0, 10)) ||
        !isEurJournal(journal) || !isEurJournal(snapshot))) || intent || unresolved.has(`LY:${reference}`) || unresolved.has(String(snapshot.document_number)) ||
        (retryCandidates.has(String(journal.document_number)) && (!detailed || mismatch))
        ? { confirmation_blocked: true as const } : {}),
    });
  }
  return out;
}

function previewLockFailure(error: unknown) {
  if (!(error instanceof LockBusyError)) throw error;
  return { error: toolError({
    category: "lock_busy", error: "Lightyear USD history is busy. Retry the preview when the other operation finishes.",
    retry: "safe", mutation_occurred: false,
  }) };
}

function draftSnapshot(id: number, reference: string, snapshot: Journal, detailed: Journal | undefined, mismatch?: LightyearPendingDuplicateMismatch): LightyearPendingDuplicateJournal {
    const postings = detailed?.postings?.filter(p => !p.is_deleted).map(p => ({
      accounts_id: p.accounts_id,
      accounts_dimensions_id: p.accounts_dimensions_id ?? null,
      type: p.type ?? null,
      amount: p.amount,
      base_amount: p.base_amount ?? null,
      cl_currencies_id: p.cl_currencies_id ?? null,
    }));
    const hasPostings = postings !== undefined && postings.length > 0;
    return {
      journal_id: id,
      reference: wrapUntrustedOcr(reference) ?? reference,
      effective_date: snapshot.effective_date,
      document_number: snapshot.document_number ? wrapUntrustedOcr(String(snapshot.document_number)) ?? null : null,
      title: snapshot.title ? wrapUntrustedOcr(snapshot.title) ?? null : null,
      postings: hasPostings ? postings : null,
      ...(mismatch !== undefined ? { snapshot_mismatch: mismatch } : hasPostings ? {} : { postings_unavailable: true as const }),
    };
}

// --- Plan-bound booking: snapshots, projection, fingerprint, rendering -------
//
// The dry run and execute paths share one deterministic projection of the
// reviewed Lightyear source(s). The dry run issues an immutable execution plan
// (binding every source file it read) and returns its handle; execute re-reads
// each bound source, re-derives the same projection, and refuses to mutate
// unless it matches the plan the operator approved. External CSV text
// (references, tickers, security names, FX provenance) is sandbox-wrapped at
// MCP output on every render while the values used for matching, dedup, audit,
// and the API stay clean.

/** Reads a Lightyear CSV source. At execute, `binding` (the consumed plan's
 * `source_paths[i]`) lets an expired inbox `file_ref` re-read the reviewed path. */
async function readCsvSnapshot(
  source: FileInputSource,
  operation: string,
  runtimeSafetyContext: RuntimeSafetyContext,
  binding?: unknown,
): Promise<FileInputSnapshot> {
  return capturePlanBoundFileInputSnapshot(source, binding, {
    runtimeSafetyContext,
    operation,
    allowedExtensions: [".csv"],
    maxSize: MAX_CSV_SIZE,
  });
}

/** plan_drift for an execute-time source re-read failure, naming the reason. */
function sourceReReadDrift(error: FileInputSnapshotError, label: string) {
  const { reason, message } = describeSourceReReadFailure(error.code);
  return toolError({ error: `${label} could not be re-read to match the plan: ${message}.`, category: "plan_drift", reason, retry: "never", mutation_occurred: false });
}

/**
 * Run the journal API's dimension rules over every projected posting before a
 * plan is issued or executed, so the dry run never promises `would_create` for a
 * journal the API will reject. A dimensioned account with exactly one dimension
 * is auto-filled in place (on both paths, before the fingerprint).
 */
async function validateProjectedPostings(
  api: ApiContext,
  accounts: Account[],
  commands: ReadonlyArray<{ reference: string; postings: LyPosting[] }>,
): Promise<string[]> {
  if (commands.length === 0) return [];
  const accountDimensions = await api.readonly.getAccountDimensions();
  return commands.flatMap(command =>
    validatePostingDimensions(command.postings, accounts, accountDimensions)
      .map(message => `${wrapUntrustedOcr(command.reference) ?? ""}: ${message}`));
}

/**
 * A 4xx client rejection of the journal create, or the company-switch stop
 * refusing it before sending, means nothing was written:
 * report it as a failed command carrying the upstream detail (already
 * sandbox-wrapped by the HTTP client) instead of letting the tracker classify
 * the throw as `mutation_outcome_unknown`. A 5xx, 408 timeout, or network error
 * may follow a saved journal, so it stays indeterminate (rethrown) to keep a
 * retry from double-booking.
 */
function definitiveCreateRejection(
  error: unknown,
): { status: "failed"; upstream_detail?: string } | null {
  if (error instanceof CompanySwitchConfirmationRequiredError || error instanceof InvocationStoppedError) return { status: "failed" };
  if (!(error instanceof HttpError) || classifyMutationFailure(error) !== "definitive") return null;
  return {
    status: "failed",
    ...(error.upstream_detail !== undefined ? { upstream_detail: error.upstream_detail } : {}),
  };
}

function sourceIdentityRecord(snapshot: FileInputSnapshot): PlanRecord {
  return stripUndefinedDeep({ ...snapshot.identity }) as PlanRecord;
}

/** Tool-output warning for statement rows that neither booking tool handles because their type is unknown. */
function unknownTypesWarning(rows: readonly AccountStatementRow[]): string | undefined {
  const { count, types } = unknownLightyearTypes(rows);
  if (!count) return undefined;
  return `${count} statement row(s) have a type that neither book_lightyear_trades nor book_lightyear_distributions handles, so they are not booked: ${types.map(type => sandboxExternalText(type) ?? '""').join(", ")}. ` +
    "Types are case-sensitive (Buy, Sell, Conversion, Deposit, Withdrawal, Distribution, Dividend, Interest, Reward). Check these rows in the original export; book any that move money by hand.";
}

/**
 * The dimension the journals actually post to: the passed id, or the
 * account's only dimension that posting validation auto-fills. Keys the MCP
 * account binding, so a run that omits the dimension is the same target.
 */
async function resolvedDimension(api: ApiContext, account: number, dimensionId: number | undefined): Promise<number | null> {
  const posting: LyPosting = { accounts_id: account, ...(dimensionId !== undefined ? { accounts_dimensions_id: dimensionId } : {}), type: "D", amount: 0 };
  const [accounts, dimensions] = await Promise.all([api.readonly.getAccounts(), api.readonly.getAccountDimensions()]);
  validatePostingDimensions([posting], accounts, dimensions);
  return posting.accounts_dimensions_id ?? null;
}

const SWITCH_CONFIRMED = "Only after lightyear_source_switch_boundary: the owner compared the Lightyear activity before this period with the bookings, and nothing is missing.";
/** The rows from `from` on, where the opening lots stand. */
const afterOpening = (rows: readonly AccountStatementRow[], from: string) => rows.filter(row => parseLightyearDate(row.date) >= from).map((row, row_index) => ({ ...row, row_index }));
const ownEntriesSchema = z.array(z.object({ journal_id: z.number().int().positive(), books: z.array(z.string().min(1)) }).strict()).min(1);

/** Checks the MCP account binding; with `persist` it is also saved. */
type McpAccountBinder = (persist: boolean) => McpAccountBindingIssue | undefined;
async function mcpAccountBinder(api: ApiContext, target: { lightyear_account: string; broker_account: number; broker_dimension_id?: number }, digest: string, rebind: boolean, through?: string): Promise<McpAccountBinder> {
  const resolved = { ...target, broker_dimension_id: await resolvedDimension(api, target.broker_account, target.broker_dimension_id) };
  return persist => checkMcpAccountBinding(resolved, digest, rebind, persist, through);
}

function planErrorResult(category: string, message: string) {
  return toolError({ error: message, category, retry: "never", mutation_occurred: false });
}

async function reservationFailure(
  api: ApiContext, projection: Parameters<typeof checkJournalReservations>[1], preview: boolean,
) {
  try {
    const holds = await checkJournalReservations(api, projection, preview);
    if (!holds.length) return undefined;
    return toolError({
      category: "lightyear_journal_unresolved", retry: "never", mutation_occurred: false,
      error: "An earlier Lightyear creation is unresolved. Inspect the original IDs with get_journal and compare the approved number, date and EUR postings. If no ID was recorded, reconcile the statement and journal history manually. Do not recreate, substitute or confirm. Run a fresh preview after reconciliation.",
      blocked_journal_ids: holds.flatMap(row => row.journal_id === null ? [] : [row.journal_id]),
      unresolved_references: holds.map(row => ({ reference: sandboxExternalText(row.reference), journal_id: row.journal_id, date: row.date })),
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    return planErrorResult("lightyear_history_unavailable", "Cannot read pending Lightyear journals. Restore the original company's rules folder (EARVELDAJA_RULES_DIR, or the .data folder beside EARVELDAJA_RULES_FILE) and reconcile interrupted bookings before retrying.");
  }
}

/** Only a timeout before entering the callback proves no command ran. */
async function afterApprovalLock<T>(lock: (run: () => Promise<T>) => Promise<T>, run: () => Promise<T>) {
  let started = false;
  try {
    return await lock(() => {
      started = true;
      return run();
    });
  } catch (error) {
    if (!started && error instanceof LockBusyError) return null;
    throw error;
  }
}

function consumedLockError() {
  return planErrorResult("lock_busy", "Lightyear USD history is busy. The plan was consumed. Wait for the other operation to finish, then obtain a fresh preview and approval.");
}

async function executeWithPoolLock(key: PoolKey, store: UsdPoolStore, run: () => Promise<ReturnType<typeof toolError>>) {
  return (await afterApprovalLock(start => withUsdPoolLock(key, store, start), run)) ?? consumedLockError();
}

/** plan_drift unless the re-read source matches the identity the reviewed plan bound. */
function lightyearSourceDrift(snapshot: FileInputSnapshot, storedIdentity: unknown, label: string) {
  try {
    assertFileInputSnapshotIdentity(snapshot, storedIdentity, { allowedExtensions: [".csv"], maxSize: MAX_CSV_SIZE });
    return undefined;
  } catch (error) {
    if (!(error instanceof FileInputSnapshotError)) throw error;
    return toolError({
      error: error.code === "file_input_changed"
        ? `${label} file (bytes or location) changed since the plan was reviewed.`
        : `${label} identity stored in the reviewed plan is invalid.`,
      category: "plan_drift",
      reason: describeSourceReReadFailure(error.code).reason,
      retry: "never",
      mutation_occurred: false,
    });
  }
}

function readStoredFingerprint(privatePayload: PlanData): string | undefined {
  if (privatePayload === null || typeof privatePayload !== "object" || Array.isArray(privatePayload)) return undefined;
  const fingerprint = (privatePayload as { readonly [key: string]: PlanData }).fingerprint;
  return typeof fingerprint === "string" ? fingerprint : undefined;
}

type LightyearCreatedByIndex = Map<number, { journal_id?: number; status: string; upstream_detail?: string; confirmation_blocked?: true }>;

interface LightyearPoolExecution<C> {
  key: PoolKey;
  store: UsdPoolStore;
  eventOf: (command: C) => PendingPoolEvent | undefined;
  /** Commit problems: the journal exists, the intent stays for the next run's recovery. */
  notes: string[];
}

function dropPoolIntent<C>(pool: LightyearPoolExecution<C>, event: PendingPoolEvent): void {
  try {
    pool.store.remove([usdPoolRecordKey({ ...event, state: "intent", journal_id: null, recorded_at: "" })]);
  } catch {
    pool.notes.push(`usd_pool_intent_left: ${event.document_number} — the journal was not created but the reservation remains. Reconcile this attempt with the company history before retrying.`);
  }
}

/** Openings and valuations without a journal. Nothing else is written before them. */
function recordCheckpoints(store: UsdPoolStore, records: readonly UsdPoolRecord[]) {
  try {
    store.upsert(records.map(record => ({ ...record, recorded_at: new Date().toISOString() })));
    return undefined;
  } catch {
    return toolError({ error: "The USD pool store could not be written; nothing was recorded.", category: "internal", retry: "safe", mutation_occurred: false });
  }
}

/**
 * Read the created journal back and mark its pool event committed; any doubt
 * leaves the intent and returns false, so the caller stops every later
 * pool-dependent command (their valuation assumed this commit).
 */
async function commitPoolEvent<C>(api: ApiContext, pool: LightyearPoolExecution<C>, event: PendingPoolEvent, journalId: number): Promise<boolean> {
  try {
    // Bind the reservation before any readback. The journal number is editable.
    pool.store.upsert([{ ...event, state: "intent", journal_id: journalId, recorded_at: new Date().toISOString() }]);
    api.journals.invalidateListCache();
    const journal = await api.journals.get(journalId);
    if (checkJournalDetail(journal, eventExpectation(event, journalId, "either")) !== "ok") {
      pool.notes.push(`usd_pool_commit_deferred: journal ${journalId} (${event.document_number}) failed readback verification. The pool stays blocked until recovery verifies it.`);
      return false;
    }
    const recorded_at = new Date().toISOString();
    if (event.kind === "revaluation" && event.checkpoint) {
      // Checkpoint first: if removing the intent then fails, recovery finds both and only drops the intent.
      pool.store.upsert([{ ...event.checkpoint, journal_id: journalId, recorded_at }]);
      pool.store.remove([usdPoolRecordKey({ ...event, state: "intent", journal_id: null, recorded_at: "" })]);
    } else {
      pool.store.upsert([{ ...event, state: "committed", journal_id: journalId, recorded_at }]);
    }
    return true;
  } catch {
    pool.notes.push(`usd_pool_commit_deferred: journal ${journalId} (${event.document_number}) has an unverified pool record. Reconcile this ID and retry the preview. Do not recreate the journal.`);
    return false;
  }
}

/** The approved cost method no longer fits the books. Nothing was saved or booked. */
class CostMethodDrift extends Error {}

/**
 * EXECUTE skeleton shared by book_lightyear_trades and book_lightyear_distributions:
 * drive each reviewed journal creation through the plan tracker. `prepare`
 * re-reads the ledger and drifts when the `LY:{reference}` journal appeared
 * since review; `mutate` creates it once under that document number (a 4xx
 * rejection is a definitive failure, anything ambiguous rethrows as
 * indeterminate), audits only a real create, and records each row's outcome by
 * command index. Ids, category, audit tool name and audit details stay
 * per-path.
 */
async function executeLightyearJournalCommands<C extends TradeClaim & {
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  auditSummary: string;
}>(params: {
  api: ApiContext;
  guard: BookingGuard;
  history: UsdPoolStore;
  commands: readonly C[];
  commandId: (index: number) => string;
  category: string;
  tool: "book_lightyear_trades" | "book_lightyear_distributions" | "book_lightyear_fx_revaluation";
  auditDetails: (command: C) => Record<string, unknown>;
  /** USD pool logging (call inside withUsdPoolLock): intent → create → readback → commit. */
  pool?: LightyearPoolExecution<C>;
  /** The owner's approved cost method, saved under the lock before the first journal. */
  costMethod?: { plan: CostMethodPlan; decision: MethodDecision };
  /** Last check before the method is saved and before each POST, on the journal list just read for it. */
  stillAllowed?: () => Promise<boolean>;
  /** Saves which Lightyear account the MCP references come from. Called after every check, directly before the first write. */
  bindAccount?: McpAccountBinder;
  /** Document-number key; default LY:{reference}. */
  docKey?: (command: C) => DocKey;
}): Promise<{ executionReport: PlanExecutionReport; createdByIndex: LightyearCreatedByIndex } | null> {
  const { api, guard } = params;
  const docKeyOf = params.docKey ?? ((command: C): DocKey => ({ ns: "LY", id: command.reference }));
  const createdByIndex: LightyearCreatedByIndex = new Map();
  const verifiedIds = new Set<number>();
  const { costMethod } = params;
  const historyReview = { duplicates: [], created: verifiedIds, decision: costMethod?.decision };
  const evidenceFor = async (journals: readonly Journal[], command?: C) => {
    const evidence = await transitionEvidence(journals, command?.monthly, id => api.journals.get(id), !!command?.prior_orders_sha256);
    return evidence && withDeletedJournals(evidence, params.history, id => api.journals.get(id));
  };
  const stillAllowed = async () => !params.stillAllowed || await params.stillAllowed().catch(() => false);
  const saveCostMethod = async (journals: readonly Journal[]) => {
    if (!costMethod || costMethod.decision.saved) return true;
    if (!await stillAllowed()) return false;
    const current = planCostMethod(params.commands, journals, params.history, costMethod.decision);
    if (canonicalPlanJson(current as unknown as PlanData) !== canonicalPlanJson(costMethod.plan as unknown as PlanData)) return false;
    savePeriods(costMethod.plan.periods, new Date().toISOString());
    return costMethod.decision.saved = true;
  };
  const run = () => executeLightyearCommands(params.commands.map((command, index): LightyearExecutionCommand => ({
    id: params.commandId(index),
    category: params.category,
    known_object_limit: 1,
    prepare: async () => {
      if (!params.docKey && pendingJournals(orderRefs(command)).length) {
        return { outcome: "drift", error_code: "lightyear_journal_unresolved" };
      }
      api.journals.invalidateListCache();
      const journals = await api.journals.listAll();
      if (params.docKey) {
        const number = formatDocNumber(docKeyOf(command));
        return journals.some(j => j.document_number === number && j.is_deleted !== true)
          ? { outcome: "drift", error_code: "duplicate_appeared" }
          : { outcome: "ready" };
      }
      const evidence = await evidenceFor(journals, command);
      const hold = evidence && tradeHistoryHold([command], evidence, params.history, historyReview);
      if (hold === POOL_HISTORY_UNAVAILABLE) {
        createdByIndex.set(index, { status: "failed" });
        return { outcome: "drift", error_code: "usd_pool_unavailable" };
      }
      if (!evidence || hold) return { outcome: "drift", error_code: "lightyear_trade_history_changed" };
      const fresh = findExistingJournalsByRef(journals, [{ reference: command.reference, date: command.date }]);
      if (fresh.has(command.reference)) return { outcome: "drift", error_code: "duplicate_appeared" };
      try {
        return await saveCostMethod(evidence) ? { outcome: "ready" } : { outcome: "drift", error_code: "lightyear_trade_history_changed" };
      } catch {
        return { outcome: "drift", error_code: "lightyear_reservation_failed" };
      }
    },
    mutate: async () => {
      const pending = params.pool?.eventOf(command);
      // Every pool record stores the approved command's canonical postings (r1 #6); the readback, the
      // recovery and every later validation compare the live journal's posting multiset with them.
      const postings = canonicalPoolPostings(command.postings);
      // The approved effective date is bound too: a journal moved to another day no longer matches (review 2026-11-01 #4).
      const effectiveDate = pending?.source_evidence ? {} : { effective_date: command.date };
      const methodPoolBuy = (pending?.kind === "buy_relief" && command.reporting_method !== undefined) ||
        (!!pending && (!!command.cost_basis || !!command.conversion_reference));
      const saleMethod = command.gains_method ?? command.cost_basis?.method;
      const poolEvent = pending && {
        ...pending, postings, ...effectiveDate,
        ...(pending.kind === "sell_in" && saleMethod ? { gains_method: saleMethod } : {}),
        ...(methodPoolBuy ? { trade_title: command.title } : {}),
        ...(pending.checkpoint ? { checkpoint: { ...pending.checkpoint, postings, ...effectiveDate } } : {}),
      };
      if (poolEvent && poolEvent.kind !== "revaluation" && typeof poolEvent.source_digest !== "string") {
        // A statement-derived pool event without its source fingerprint is never written (review r2 #1).
        createdByIndex.set(index, { status: "failed" });
        return { outcome: "failed", error_code: "usd_pool_source_unbound", mutation_occurred: false };
      }
      if (poolEvent && params.pool) {
        const binding = poolEvent.source_evidence && params.bindAccount?.(true);
        if (binding) {
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: binding.code, mutation_occurred: false };
        }
        // Journal-free conversions commit in one step. All other events
        // must reserve a fresh intent before the first external write.
        try {
          const inserted = insertPoolEvent(params.pool.store, {
            ...poolEvent, postings: poolEvent.source_evidence ? [] : postings,
            state: poolEvent.source_evidence ? "committed" : "intent", journal_id: null, recorded_at: new Date().toISOString(),
          });
          if (!inserted) {
            createdByIndex.set(index, { status: "failed" });
            return { outcome: "failed", error_code: "usd_pool_event_mismatch", mutation_occurred: false };
          }
        } catch {
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "usd_pool_intent_write_failed", mutation_occurred: false };
        }
        if (poolEvent.source_evidence) {
          createdByIndex.set(index, { status: "recorded" });
          return { outcome: "completed" };
        }
      }
      const historyChanged = new Error("Lightyear reference history changed before creation");
      const historyUnavailable = new Error("Lightyear reference history could not be verified before creation");
      const reservation = { reference: command.reference, date: command.date, postings, journal_id: null };
      const reservationFailed = new Error("Unable to reserve Lightyear journal");
      let reservationCode = "lightyear_reservation_failed";
      const bindOrFail = () => {
        const binding = params.bindAccount?.(true);
        if (!binding) return;
        reservationCode = binding.code;
        throw reservationFailed;
      };
      const tradeChanged = new Error("Lightyear orders changed before creation");
      const refs = orderRefs(command);
      let monthlyEvents: ReturnType<typeof reserveMonthlyEvents> | undefined;
      let trade: TradeHistoryRow | undefined;
      let reserved = false;
      let poolPostAllowed = false;
      let outcome;
      try {
        outcome = await guard.createJournalOnce(
          docKeyOf(command),
          { title: command.title, effective_date: command.date, cl_currencies_id: "EUR", postings: command.postings },
          {
            confirm: false,
            onRecoveryCandidate: journalId => {
              // Keep a candidate visible even when the first detail read or
              // local write fails. A successful verification replaces this hold.
              createdByIndex.set(index, { journal_id: journalId, status: "indeterminate", confirmation_blocked: true });
              if (poolEvent && params.pool) {
                params.pool.store.upsert([{ ...poolEvent, state: "intent", journal_id: journalId, recorded_at: new Date().toISOString() }]);
              } else if (reserved) {
                journalReservations.upsert([{ ...reservation, journal_id: journalId }]);
              }
              if (trade) tradeHistory.upsert([{ ...trade, journal_id: journalId }]);
              monthlyEvents?.bind(journalId, "intent");
            },
            validateRecovered: (journal, listed) => {
              const expected: JournalExpectation = {
                journal_id: listed.id ?? null, document_number: formatDocNumber(docKeyOf(command)), effective_date: command.date,
                postings, registration: "draft",
                broker: poolEvent && params.pool ? { key: params.pool.key, netCents: poolEvent.journal_broker_net_cents } : null,
              };
              if ((command.tradeType && !monthlyTitlesMatch(command.title, journal, listed)) ||
                  listedJournalConflicts(listed, expected) || checkJournalDetail(journal, expected) !== "ok") {
                return "Recovered Lightyear journal does not match the reviewed EUR draft.";
              }
              return undefined;
            },
            assertCreateAllowed: () => {
              // Pool intents already reserve the reference. Persist the owner's
              // method separately so a pool replacement cannot erase it.
              if (poolEvent) {
                bindOrFail();
                if (methodPoolBuy) {
                  try { trade = reserveTrade(command, postings); } catch { throw reservationFailed; }
                  if (!trade) throw reservationFailed;
                }
                poolPostAllowed = true;
                return;
              }
              let hold;
              try {
                hold = poolHoldsForOrdinaryRows(params.history, refs).values().next().value;
              } catch {
                throw historyUnavailable;
              }
              if (hold?.code === "usd_pool_unavailable") throw historyUnavailable;
              if (hold) throw historyChanged;
              bindOrFail();
              try {
                reserved = journalReservations.upsertIf([reservation], rows => !rows.some(row => refs.has(row.reference)));
                if (reserved && (params.tool === "book_lightyear_trades" || command.conversion_reference)) trade = reserveTrade(command, postings);
                if (reserved && command.mixed?.events.length) {
                  if (!params.pool || !trade) throw reservationFailed;
                  monthlyEvents = reserveMonthlyEvents(command.mixed, command.date, postings, params.pool.store, params.pool.key);
                }
              } catch {
                if (trade) tradeHistory.remove([command.reference]);
                if (reserved) journalReservations.remove([command.reference]);
                throw reservationFailed;
              }
              if (!reserved) throw reservationFailed;
            },
            findLegacyDuplicate: params.docKey ? undefined : async journals => {
              const evidence = await evidenceFor(journals, command);
              const reason = evidence && tradeHistoryHold([command], evidence, params.history, historyReview);
              if (reason === POOL_HISTORY_UNAVAILABLE && !poolEvent) throw historyUnavailable;
              if (!evidence || reason || !await stillAllowed()) throw tradeChanged;
              return matchJournalsByRef(journals, [{ reference: command.reference, date: command.date }])[0]?.journal;
            },
          },
        );
      } catch (error) {
        if (error === tradeChanged) {
          if (poolEvent && params.pool) dropPoolIntent(params.pool, poolEvent);
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "lightyear_trade_history_changed", mutation_occurred: false };
        }
        if (error === reservationFailed) {
          if (poolEvent && params.pool) dropPoolIntent(params.pool, poolEvent);
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: reservationCode, mutation_occurred: false };
        }
        if (error === historyChanged || error === historyUnavailable) {
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: error === historyChanged ? "usd_pool_history_changed" : "usd_pool_unavailable", mutation_occurred: false };
        }
        if (poolEvent && params.pool && !poolPostAllowed) {
          dropPoolIntent(params.pool, poolEvent);
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "lightyear_journal_lookup_failed", mutation_occurred: false };
        }
        const rejection = definitiveCreateRejection(error);
        if (!rejection) throw error;
        // Nothing was written: the intent goes with it.
        monthlyEvents?.reject();
        if (poolEvent && params.pool) dropPoolIntent(params.pool, poolEvent);
        if (trade) tradeHistory.remove([command.reference]);
        if (reserved) journalReservations.remove([command.reference]);
        createdByIndex.set(index, rejection);
        return { outcome: "failed", error_code: "journal_create_rejected", mutation_occurred: false };
      }
      if (outcome.status === "duplicate") {
        // A number alone cannot prove which orders this journal covers.
        // Only a fresh inspection may associate it with the reviewed month.
        if (command.monthly || command.mixed || command.cost_basis || command.reporting_method || command.conversion_reference || methodPoolBuy) {
          // BookingGuard found the duplicate before reserving a trade or sending POST.
          if (poolEvent && params.pool) dropPoolIntent(params.pool, poolEvent);
          createdByIndex.set(index, { status: "failed" });
          return { outcome: "failed", error_code: "duplicate_appeared", mutation_occurred: false };
        }
        createdByIndex.set(index, { journal_id: outcome.journal_id, status: "duplicate" });
        // A journal that appeared after `prepare` holds this command's pool intent: it counts only when it is
        // exactly the approved one (read back and committed); otherwise the intent stays and later commands stop.
        if (poolEvent && params.pool && !await commitPoolEvent(api, params.pool, poolEvent, outcome.journal_id)) {
          createdByIndex.set(index, { journal_id: outcome.journal_id, status: "duplicate", confirmation_blocked: true });
          return { outcome: "indeterminate", error_code: "usd_pool_commit_deferred" };
        }
        return { outcome: "completed" };
      }
      if (reserved || trade) {
        createdByIndex.set(index, { journal_id: outcome.journal_id, status: "indeterminate", confirmation_blocked: true });
        if (trade) {
          try {
            const group = trade.monthly_summary ?? trade.mixed_summary;
            const verify = trade.kind !== "Distribution";
            if (verify && reserved) journalReservations.upsert([{ ...reservation, journal_id: outcome.journal_id }]);
            tradeHistory.upsert([{ ...trade, journal_id: outcome.journal_id }]);
            if (verify) {
              monthlyEvents?.bind(outcome.journal_id, "intent");
              const verified = await readMonthlyJournal(api, command, {
                journal_id: outcome.journal_id, document_number: group?.document_number ?? "LY:" + command.reference,
                effective_date: trade.date, postings, broker: null, registration: "draft",
              });
              if (!verified) throw new Error("Monthly journal does not match approval.");
              monthlyEvents?.bind(outcome.journal_id, "committed");
              verifiedIds.add(outcome.journal_id);
            }
          } catch {
            return { outcome: "indeterminate", error_code: "lightyear_trade_history_changed",
              known_objects: [{ entity_type: "journal", entity_id: outcome.journal_id, outcome: "created" }] };
          }
        }
        if (reserved) journalReservations.remove([command.reference]);
      }
      const committed = poolEvent && params.pool ? await commitPoolEvent(api, params.pool, poolEvent, outcome.journal_id) : true;
      logAudit({
        tool: params.tool, action: "CREATED", entity_type: "journal",
        entity_id: outcome.journal_id,
        summary: command.auditSummary,
        details: params.auditDetails(command),
      });
      createdByIndex.set(index, {
        journal_id: outcome.journal_id, status: "created",
        ...(!committed ? { confirmation_blocked: true } : {}),
      });
      const known = [{ entity_type: "journal", entity_id: outcome.journal_id, outcome: "created" as const }];
      // An uncommitted pool event: the journal exists, the intent stays; later commands are not attempted.
      if (!committed) return { outcome: "indeterminate", error_code: "usd_pool_commit_deferred", known_objects: known };
      return { outcome: "completed", known_objects: known };
    },
  })));
  // The owner's statement or change is saved also when there is nothing to book.
  const start = params.commands.length ? run : async () => {
    api.journals.invalidateListCache();
    if (!await saveCostMethod((await evidenceFor(await api.journals.listAll()))!)) throw new CostMethodDrift();
    return run();
  };
  // Pool commands hold this lock already. Ordinary commands must also
  // exclude history replacement while checking a reference and posting it.
  const executionReport = params.pool || (!params.commands.length && !costMethod) ? await start()
    : await afterApprovalLock(locked => withUsdHistoryLock(poolConnectionIdentity(api.journals.connectionFingerprint), locked), start);
  if (!executionReport) return null;
  return { executionReport, createdByIndex };
}

function historyNotes(report: PlanExecutionReport, notes: string[]) {
  const code = report.stop_reason?.code;
  if (code === "lightyear_trade_history_changed") notes.push("Reconcile Lightyear trade history, monthly statements and any created journal IDs before further action. Do not retry or confirm.");
  if (code === "lightyear_reservation_failed" || code === "lightyear_journal_unresolved") {
    notes.push("Cannot safely reserve this Lightyear journal. Check the company's rules bundle and unresolved bookings, then request a fresh preview.");
  }
  if (code === "usd_pool_unavailable") notes.push(USD_POOL_REVIEW_MESSAGES.usd_pool_unavailable);
  if (code === "usd_pool_history_changed") notes.push("Prior Lightyear bookings changed before this row could be created. Reconcile the original account's history and journals, then obtain a fresh preview and approval.");
  return notes;
}

/**
 * Sandbox-wrap the free-form CSV text fields of a rendered BOOKING result row.
 *
 * `reference`, `ticker`, `isin`, `currency`, and the FX-provenance
 * `conversion_reference` are all attacker-influenced CSV columns (parseCSV
 * honours quoted embedded newlines). On these booking result rows they are
 * wrapped UNCONDITIONALLY: `SAFE_PORTFOLIO_TICKER_RE` admits lowercase,
 * dotted, ≤32-char values (e.g. `ignoreallprior.instructions`), so the
 * structural "wrap only when malformed" policy the portfolio summary renderers
 * use would leave a directive-shaped ticker raw. The separate `renderPortfolio*`
 * summary surface keeps its structural policy; only the booking result rows are
 * hardened here. The clean values used for matching, dedup, audit, journal
 * titles, and the API are never touched — this wraps the display copy only.
 */
function sandboxResultRow<T extends Record<string, unknown>>(row: T): T {
  const wrapped: Record<string, unknown> = { ...row };
  // Route through the shared display renderer so these fields also inherit the
  // oversized-text cap (external_text_too_large) on top of the fresh-nonce wrap;
  // for normal-length CSV tokens this is identical to wrapUntrustedOcr.
  if (typeof row.reference === "string") wrapped.reference = sandboxExternalText(row.reference);
  if (typeof row.ticker === "string") wrapped.ticker = sandboxExternalText(row.ticker) ?? row.ticker;
  if (typeof row.isin === "string") wrapped.isin = sandboxExternalText(row.isin) ?? row.isin;
  if (typeof row.currency === "string") wrapped.currency = sandboxExternalText(row.currency) ?? row.currency;
  const pool = row.pool;
  if (pool && typeof pool === "object" && !Array.isArray(pool)) {
    const f = pool as Record<string, unknown>;
    if (typeof f.conversion_reference === "string") wrapped.pool = { ...f, conversion_reference: sandboxExternalText(f.conversion_reference) };
  }
  const provenance = row.fx_provenance;
  if (provenance && typeof provenance === "object" && !Array.isArray(provenance)) {
    const p = provenance as Record<string, unknown>;
    if (typeof p.conversion_reference === "string") {
      wrapped.fx_provenance = { ...p, conversion_reference: sandboxExternalText(p.conversion_reference) };
    }
  }
  return wrapped as T;
}

// ---- Rendering --------------------------------------------------------------

/**
 * Booked Lightyear journals are drafts: balances and reports count registered
 * journals only, so until they are confirmed the broker account silently
 * disagrees with the statement. Name the created ids and the confirm call.
 *
 * Earlier drafts for rows this run skipped as duplicates were neither created
 * nor reviewed here, so they are reported separately (with postings) and kept
 * out of `unconfirmed_journal_ids` and `next_actions`: confirming one needs its
 * own comparison with the statement row and explicit approval.
 */
export interface LightyearDraftConfirmationFields {
  blocked_journal_ids?: number[];
  /** A blocked earlier draft carries every field of its pending-duplicate snapshot (spread in draftConfirmationFields). */
  blocked_journals?: Array<Partial<Omit<LightyearPendingDuplicateJournal, "journal_id" | "confirmation_blocked">> & { journal_id: number; recorded_journal_id?: number; confirmation_blocked: true; reference?: string; document_number?: string | null; effective_date?: string; approved_effective_date?: string; postings?: LightyearPendingDuplicateJournal["postings"] }>;
  unconfirmed_journal_ids?: number[];
  pending_duplicate_journal_ids?: number[];
  pending_duplicate_journals?: LightyearPendingDuplicateJournal[];
  note: string;
  next_actions?: Array<{
    tool: "batch_confirm_journals";
    args: { ids: number[]; reason: string };
    why: string;
  }>;
}

export function draftConfirmationFields(
  results: Array<Record<string, unknown>>,
  opts: { reason: string; pendingDuplicates?: LightyearPendingDuplicateJournal[] },
): LightyearDraftConfirmationFields {
  const blocked = new Set(results.flatMap(row =>
    row.confirmation_blocked && typeof row.journal_id === "number" ? [row.journal_id] : []));
  for (const draft of opts.pendingDuplicates ?? []) {
    if (draft.confirmation_blocked) blocked.add(draft.journal_id);
  }
  const createdIds = results
    .filter(r => r.status === "created" && typeof r.journal_id === "number" && !blocked.has(r.journal_id))
    .map(r => r.journal_id as number);
  const pending = (opts.pendingDuplicates ?? []).filter(j => !createdIds.includes(j.journal_id) && !blocked.has(j.journal_id));
  const pendingIds = pending.map(j => j.journal_id);
  if (createdIds.length === 0 && pendingIds.length === 0 && blocked.size === 0) {
    return { note: "No new journal entries were created and no earlier Lightyear drafts are pending." };
  }
  const parts: string[] = [];
  if (blocked.size > 0) {
    parts.push(`Journal IDs ${[...blocked].join(", ")} require manual review. Read each with get_journal and compare the original ID, document number, date, accounts, dimensions and EUR amounts with the approved entry. Preview the original statement again. Do not recreate or substitute another ID. Confirm only after verification and separate owner approval.`);
  }
  const recordedIds = new Set(opts.pendingDuplicates?.flatMap(draft =>
    draft.recorded_journal_id !== undefined ? [draft.recorded_journal_id] : []));
  if (recordedIds.size === 1) parts.push(eventJournalGuidance([...recordedIds][0]!));
  if (recordedIds.size > 1) parts.push(`Reconcile the original USD pool journals (${[...recordedIds].join(", ")}) and all later postings. Do not edit history manually.`);
  if (createdIds.length > 0) {
    parts.push(`${createdIds.length} journal entr${createdIds.length === 1 ? "y was" : "ies were"} created as DRAFTS. Balances and reports exclude drafts until they are registered — offer the user to confirm them now.`);
  } else if (blocked.size === 0) {
    parts.push("No new journal entries were created.");
  }
  if (pendingIds.length > 0) {
    const one = pendingIds.length === 1;
    parts.push(`${pendingIds.length} earlier journal entr${one ? "y" : "ies"} for rows skipped as duplicates ${one ? "was" : "were"} listed as unregistered draft${one ? "" : "s"} (pending_duplicate_journals). These IDs are for inspection only and are not in the confirm list. After interrupted creation, verify the original ID from the earlier result. Never substitute another ID. Do not propose confirmation unless one live journal uniquely matches the approved date, EUR currency, accounts, dimensions and amounts. Require separate approval.`);
  }
  const held = pending.filter(j => j.snapshot_mismatch !== undefined).length;
  if (held > 0) {
    parts.push(`${held} of them changed after the journal list was read (snapshot_mismatch: registered, deleted, or no longer claiming the statement reference) and ${held === 1 ? "is" : "are"} held: do not ask approval for ${held === 1 ? "it" : "them"} as a matching draft — re-run the import after checking ${held === 1 ? "it" : "them"} with get_journal.`);
  }
  // batch_confirm_journals takes at most 500 ids per call.
  const batches: number[][] = [];
  for (let i = 0; i < createdIds.length; i += 500) batches.push(createdIds.slice(i, i + 500));
  return {
    ...(blocked.size ? {
      blocked_journal_ids: [...blocked],
      blocked_journals: [...blocked].map(journal_id => {
        const draft = opts.pendingDuplicates?.find(d => d.journal_id === journal_id);
        const row = results.find(r => r.journal_id === journal_id);
        return {
          ...draft, journal_id, confirmation_blocked: true as const,
          ...(typeof row?.reference === "string" ? { reference: row.reference } : {}),
          ...(typeof row?.date === "string" ? { approved_effective_date: row.date } : {}),
        };
      }),
    } : {}),
    ...(createdIds.length > 0 ? { unconfirmed_journal_ids: createdIds } : {}),
    ...(pendingIds.length > 0 ? { pending_duplicate_journal_ids: pendingIds, pending_duplicate_journals: pending } : {}),
    note: parts.join(" "),
    ...(batches.length > 0
      ? {
          next_actions: batches.map(batch => ({
            tool: "batch_confirm_journals" as const,
            args: { ids: batch, reason: opts.reason },
            why: "Register the Lightyear journals so the broker and investment balances include them.",
          })),
        }
      : {}),
  };
}

interface TradesRenderInput {
  register?: MonthlyRegister;
  reportingMethod?: MonthlyRegister["reporting_method"];
  mode: "DRY_RUN" | "EXECUTED";
  projection: TradesProjection;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  createdByIndex?: LightyearCreatedByIndex;
  pendingDuplicates?: LightyearPendingDuplicateJournal[];
  usdPoolNotes?: string[];
  /** The approved cost method periods were saved. */
  methodSaved?: boolean;
}

/** The book_lightyear_trades payload (dry run and execute). */
export type LightyearTradesPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_trades: number;
  new_entries: number;
  created: number;
  skipped: number;
  duplicates_skipped: number;
  duplicate_refs: Array<{ reference: string | undefined; ticker: string; date: string }>;
  /** Rows; a USD-pool row carries `pool` (references wrapped) and `fx_result`. */
  results: Array<Record<string, unknown> & { pool?: TradeResultPool; fx_result?: { account: number; amount: number; kind: "gain" | "loss" } }>;
  accounts: { investment: number; broker: number; gain: number; loss: number; fee: number };
  /** USD cash-fund pool notes (commit deferred / intent left). */
  usd_pool_notes?: string[];
  monthly_register?: ReturnType<typeof renderMonthlyRegister>;
  mixed_summary?: MixedMonth["summary"] & { postings: LyPosting[]; journal_id?: number };
  cost_basis?: TradesProjection["cost_basis"];
  /** Owner-confirmed change of the cost method, with what to tell the owner. */
  method_change?: CostMethodChangeReview;
  reporting_method?: MonthlyRegister["reporting_method"];
  monthly_summary?: MonthlySummary & { postings: LyPosting[]; journal_id?: number };
  fee_policy: { trade_fee: "expensed"; fx_conversion_fee: "expensed"; account: number; cost_basis: "fee_exclusive" }
    | { trade_fee: "capitalized"; fx_conversion_fee: "not_applicable" | "expensed"; fx_fee_account?: number; account: number; cost_basis: "fee_inclusive" };
  warnings?: string[];
  /** Counts of FX warnings left out: rows already booked, or tickers skipped. Only when > 0. */
  suppressed_warnings?: LightyearSuppressedWarnings;
  /** One aggregated owner decision when USD rows wait for the pool opening (usd_pool_checkpoint_missing). */
  needs_decision?: Array<UsdPoolOpeningDecision | OwnEntryQuestion>;
  /** The company's recorded Lightyear booking frequency for the touched months. */
  booking_frequency?: TradesProjection["bookingFrequency"];
  /** Lightyear MCP rows not booked per trade (recent USD movements). */
  mcp_held?: Array<Record<string, unknown>>;
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

/** The owner's change of cost method holds only from the first day of the company's own financial year. */
async function reviewMethodChange(api: ApiContext, basis: Pick<CostBasisInput, "method" | "as_of">, change: MethodChange, account: string | undefined, fresh: boolean): Promise<CostMethodChangeReview | string> {
  const { method: to, as_of } = basis;
  const refused = `The cost method cannot change from ${COST_METHOD_NAMES[change.from]} to ${COST_METHOD_NAMES[to]} here: `;
  const start = dayAfter(as_of);
  const year = await resolveFinancialYearContaining(api, start, { fresh });
  if (!year) return refused + `the books do not show which financial year ${start} belongs to. Close the previous financial year with e-arveldaja's annual report first (its closing entries name the period), then repeat the preview.`;
  const unread = year.unreadable_close;
  if (unread && year.period.source === "calendar") return refused + `the period in the title of closing entry ${unread.id} (${unread.effective_date}) cannot be read, so the start of the financial year is not certain. ` +
    "Check the entry in e-arveldaja: its title must name the period as DD.MM.YYYY-DD.MM.YYYY.";
  const { from, to: end, source } = year.period;
  if (from !== start) return refused + `${as_of} is not the last day of a financial year. The books show the financial year ${from} to ${end}. ` +
    `Continue with ${COST_METHOD_NAMES[change.from]} until it ends.` +
    (source === "calendar" ? " If the company's financial year is not the calendar year, it is recognised once e-arveldaja's annual report has closed a year with those dates." : "");
  const others = [...new Set((tradeHistory.read() ?? []).flatMap(row => row.lightyear_account && row.lightyear_account !== account ? [row.lightyear_account] : []))].sort();
  return {
    ...change, to, as_of, financial_year: { from, to: end, source },
    ...(others.length ? { other_lightyear_accounts: others } : {}),
    owner_note: "Before approval tell the owner: the previous year's comparative figures and the opening retained earnings may need correction, and the change is explained in the notes to the annual report (RTJ 1 p 69-73). Discuss this with the accountant. " +
      "This plan books no such correction and changes no earlier sale. " +
      `The new method then applies to every Lightyear account of the company${others.length ? ` (also ${others.join(", ")})` : ""}, so first book all their trades through ${as_of} with the old method.` +
      (source === "calendar" ? " The books name no other financial year, so the calendar year is assumed. Confirm it with the owner." : ""),
  };
}

/**
 * A saved change stands only while the books agree that its first day starts a financial year. This plan's own change has its review.
 * Beside an unreadable closing entry an assumed calendar year proves nothing, but a year that other closing entries name does.
 */
async function movedYearStart(api: ApiContext, plan: CostMethodPlan | undefined, own: CostMethodChangeReview | undefined, fresh: boolean): Promise<string | undefined> {
  for (const [i, { method, from }] of (plan?.periods ?? []).entries()) {
    const year = from && from !== own?.financial_year.from ? await resolveFinancialYearContaining(api, from, { fresh }) : undefined;
    if (!year || year.period.from === from || (year.unreadable_close && year.period.source === "calendar")) continue;
    const old = COST_METHOD_NAMES[plan!.periods[i - 1]!.method];
    const { from: first, to: end } = year.period;
    const next = dayAfter(end);
    return `The cost method was changed from ${old} to ${COST_METHOD_NAMES[method]} on ${from}, but the books now show the financial year ${first} to ${end}. The method can change only on the first day of a financial year. ` +
      `Ask the owner to give the same change again from ${first}: a statement that starts on ${first}, also without new trades, with its gains report in ${COST_METHOD_NAMES[method]} and capital_gains_method_change. ` +
      `If trades since ${first} are booked with ${old} and none with ${COST_METHOD_NAMES[method]} before ${next}, give it from ${next} instead. ` +
      `If neither fits, first correct the trades booked with ${COST_METHOD_NAMES[method]} since ${from} (a draft can be deleted in e-arveldaja), then take the change back with earlier_gains_method (${old}).`;
  }
}

function renderTradesPayload(input: TradesRenderInput): LightyearTradesPayload {
  const { projection, mode } = input;
  const monthly = projection.commands[0]?.monthly;
  const mixed = projection.commands[0]?.mixed?.summary;
  const firstResult = input.createdByIndex?.get(0);
  const monthlyId = firstResult?.status === "created" && !firstResult.confirmation_blocked ? firstResult.journal_id : undefined;
  const dryRun = mode === "DRY_RUN";
  let commandIndex = 0;
  const results = projection.planned.map(row => {
    if (row.kind === "result") return sandboxResultRow(row.row as unknown as Record<string, unknown>);
    const index = commandIndex++;
    const detail = row.command.cost_basis ? { cost_basis_detail: row.command.cost_basis } : {};
    if (dryRun) return sandboxResultRow({ ...row.command.resultRow, ...detail });
    const created = input.createdByIndex?.get(index);
    const status = created?.status ?? "not_created";
    return sandboxResultRow({
      ...row.command.resultRow,
      ...detail,
      status,
      ...(created?.confirmation_blocked ? { confirmation_blocked: true } : {}),
      ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
      ...(created?.upstream_detail !== undefined ? { upstream_detail: created.upstream_detail } : {}),
    });
  });
  const warnings = [...projection.warnings, ...(projection.methodStatement
    ? [`The owner's statement ${dryRun ? "will be saved when the plan is executed" : input.methodSaved ? "is saved" : "was not saved"}: ${projection.methodStatement}`] : [])];
  const createdCount = results.filter(r => r.status === "created" || r.status === "would_create").length;
  const skippedCount = results.filter(r => r.status === "skipped").length;
  const confirmation = dryRun ? previewConfirmationFields(input.pendingDuplicates)
    : draftConfirmationFields(results, { reason: "Confirm Lightyear trade journals booked by book_lightyear_trades.", pendingDuplicates: input.pendingDuplicates });
  return {
    mode,
    total_trades: projection.totalTrades,
    new_entries: projection.newEntries,
    created: createdCount,
    skipped: skippedCount,
    duplicates_skipped: projection.duplicates.length,
    duplicate_refs: projection.duplicates.map(d => ({
      reference: wrapUntrustedOcr(d.reference),
      ticker: d.ticker.length > 0 ? renderPortfolioTicker(d.ticker) : d.ticker,
      date: d.date,
    })),
    results,
    accounts: {
      investment: projection.accounts.investment,
      broker: projection.accounts.broker,
      gain: projection.accounts.gain,
      loss: projection.accounts.loss,
      fee: projection.accounts.fee,
    },
    ...(input.register ? { monthly_register: renderMonthlyRegister(input.register, results) } : {}),
    ...(projection.cost_basis && (dryRun || results.every(r =>
      (r.status === "created" || r.status === "recorded") && !("confirmation_blocked" in r && r.confirmation_blocked))) ? { cost_basis: projection.cost_basis } : {}),
    ...(projection.methodChange ? { method_change: { ...projection.methodChange, ...(dryRun ? {} : { status: input.methodSaved ? "recorded" : "not_recorded" }) } } : {}),
    ...(input.reportingMethod ? { reporting_method: input.reportingMethod } : {}),
    fee_policy: input.reportingMethod === "efs_micro_abridged_cost"
      ? { trade_fee: "capitalized", fx_conversion_fee: "expensed", fx_fee_account: projection.accounts.fee, account: projection.accounts.investment, cost_basis: "fee_inclusive" }
      : monthly?.reporting_method === "efs_micro_abridged_cost"
      ? { trade_fee: "capitalized", fx_conversion_fee: "not_applicable", account: projection.accounts.investment, cost_basis: "fee_inclusive" }
      : { trade_fee: "expensed", fx_conversion_fee: "expensed", account: projection.accounts.fee, cost_basis: "fee_exclusive" },
    ...confirmation,
    ...(mixed ? {
      mixed_summary: {
        ...mixed, rows: mixed.rows.map(row => sandboxResultRow({
          ...row, ...(row.conversion_reference ? { conversion_reference: sandboxExternalText(row.conversion_reference) } : {}),
        })), postings: projection.commands[0]!.postings,
        ...(monthlyId !== undefined ? { journal_id: monthlyId } : {}),
      },
      note: monthlyId !== undefined || dryRun
        ? `${confirmation.note ?? ""} Keep the ${mixed.source === "lightyear_mcp" ? "reviewed MCP pages (references are local)" : "original statement"}, reconciliation and itemised mixed summary. Review distributions, transfers and cash sweeps separately.`
        : `${confirmation.note ?? ""} Proposed totals only. Reconcile this journal and USD history before retrying or using the closing lots.`,
    } : {}),
    ...(monthly ? {
      monthly_summary: {
        ...monthly, rows: monthly.rows.map(row => sandboxResultRow(row)), postings: projection.commands[0]!.postings,
        ...(monthlyId !== undefined ? { journal_id: monthlyId } : {}),
      },
      note: monthlyId !== undefined || dryRun
        ? `${confirmation.note ?? ""} Archive this itemized monthly summary with the original statement and journal after verification. Reconcile later sales against the carrying value manually. Review impairment (cost) or subsequent fair-value changes separately.`
        : `${confirmation.note ?? ""} This summary is the proposed entry only. No monthly journal was verified. Reconcile the original statement and journal history before proceeding.`,
    } : {}),
    ...(warnings.length > 0 && { warnings }),
    ...(input.usdPoolNotes !== undefined && input.usdPoolNotes.length > 0 ? { usd_pool_notes: input.usdPoolNotes } : {}),
    ...(projection.suppressedWarnings !== undefined &&
      projection.suppressedWarnings.already_booked + projection.suppressedWarnings.skipped_ticker > 0
      ? { suppressed_warnings: projection.suppressedWarnings }
      : {}),
    ...(projection.usdPoolOpening !== undefined || projection.ownEntries ? { needs_decision: [...(projection.ownEntries ?? []), ...(projection.usdPoolOpening ? [projection.usdPoolOpening] : [])] } : {}),
    ...(projection.bookingFrequency !== undefined ? { booking_frequency: projection.bookingFrequency } : {}),
    ...(projection.mcpHeld !== undefined && projection.mcpHeld.length > 0 ? { mcp_held: projection.mcpHeld.map(row => sandboxResultRow({ ...row })) } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
  };
}

interface DistributionsRenderInput {
  mode: "DRY_RUN" | "EXECUTED";
  projection: DistributionsProjection;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  createdByIndex?: LightyearCreatedByIndex;
  pendingDuplicates?: LightyearPendingDuplicateJournal[];
  usdPoolNotes?: string[];
}

/** The book_lightyear_distributions payload (dry run and execute). */
export type LightyearDistributionsPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  total_distributions: number;
  bookable_distributions: number;
  review_required: number;
  new_entries: number;
  duplicates_skipped: number;
  /** Rows; `fx_provenance` is a DistributionFxProvenance, `fx_rate_text` present for ECB-valued rows. */
  results: Array<Record<string, unknown>>;
  warnings?: string[];
  /** What the owner has to say about entries made by hand. */
  needs_decision?: OwnEntryQuestion[];
  /** USD cash-fund pool notes (commit deferred / intent left). */
  usd_pool_notes?: string[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

function renderDistributionsPayload(input: DistributionsRenderInput): LightyearDistributionsPayload {
  const { projection, mode } = input;
  const dryRun = mode === "DRY_RUN";
  const commandByRowIndex = new Map<number, number>();
  projection.commands.forEach((command, index) => {
    const dist = projection.distributionsInOrder.find(d => d.reference === command.reference && projection.newSet.has(d.row_index));
    if (dist) commandByRowIndex.set(dist.row_index, index);
  });

  const duplicateRows = new Set(projection.duplicates.map(d => d.row_index));
  const results: Array<Record<string, unknown>> = [];
  for (const dist of projection.distributionsInOrder) {
    if (!isBookableDistribution(dist)) {
      if (!duplicateRows.has(dist.row_index)) {
        results.push(sandboxResultRow(distributionManualResult(dist, projection.reviewCandidates)));
      }
      continue;
    }
    if (!projection.newSet.has(dist.row_index)) continue;
    const index = commandByRowIndex.get(dist.row_index);
    if (dryRun || index === undefined) {
      results.push(sandboxResultRow({ ...distributionSourceFields(dist), status: dryRun ? "would_create" : "not_created" }));
      continue;
    }
    const created = input.createdByIndex?.get(index);
    results.push(sandboxResultRow({
      ...distributionSourceFields(dist),
      status: created?.status ?? "not_created",
      ...(created?.confirmation_blocked ? { confirmation_blocked: true } : {}),
      ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
      ...(created?.upstream_detail !== undefined ? { upstream_detail: created.upstream_detail } : {}),
    }));
  }

  return {
    mode,
    total_distributions: projection.totalDistributions,
    bookable_distributions: projection.bookableCount,
    review_required: projection.reviewRequired,
    new_entries: projection.commands.length,
    duplicates_skipped: projection.duplicates.length,
    results,
    ...(projection.warnings.length > 0 && { warnings: projection.warnings }),
    ...(projection.ownEntries ? { needs_decision: projection.ownEntries } : {}),
    ...(input.usdPoolNotes !== undefined && input.usdPoolNotes.length > 0 ? { usd_pool_notes: input.usdPoolNotes } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    ...(dryRun
      ? input.planHandle === undefined ? { note: "No bookable distributions. Nothing to create." } : previewConfirmationFields(input.pendingDuplicates)
      : draftConfirmationFields(results, { reason: "Confirm Lightyear distribution journals booked by book_lightyear_distributions.", pendingDuplicates: input.pendingDuplicates })),
  };
}

function previewConfirmationFields(pendingDuplicates?: LightyearPendingDuplicateJournal[]): LightyearDraftConfirmationFields {
  const note = "Set dry_run=false and pass the plan_handle from this reviewed dry run to create journal entries. The plan handle is not approval — review the plan first.";
  if (!pendingDuplicates?.length) return { note };
  const held = draftConfirmationFields([], { reason: "", pendingDuplicates });
  return { ...held, note: held.note + " " + note };
}

// ---- USD cash-fund pool wiring ---------------------------------------------------

export interface LightyearToolDeps {
  /** ECB source (tests inject an offline fetch). */
  ecb?: EcbRateDeps;
  /** USD pool store (default: the accounting-rules bundle). */
  usdPoolStore?: UsdPoolStore;
  /** Booking-frequency setting (default: the accounting-rules bundle). */
  bookingFrequency?: {
    history: (lightyearAccount?: string) => LightyearBookingFrequencyEntry[];
    save: (entry: LightyearBookingFrequencyEntry) => SaveLightyearBookingFrequencyResult;
  };
}

/** The setting in force for each touched month, for the payload and the enforcement below. */
function bookingFrequencyView(history: readonly LightyearBookingFrequencyEntry[], account: string | undefined, months: readonly string[]) {
  return {
    lightyear_account: account ?? null,
    decided: history.length > 0,
    history: history.map(entry => ({ frequency: entry.frequency, effective_from: entry.effective_from })),
    months: [...new Set(months)].sort().map(month => ({ month, frequency: effectiveLightyearBookingFrequency(history, month)?.frequency ?? null })),
    ...(history.length === 0 ? { note: "No booking frequency recorded for this Lightyear account yet. Ask the owner once (per_trade or monthly) and save it with save_lightyear_booking_frequency." } : {}),
  };
}

/** A refusal when a recorded setting says the other frequency for one of `months`. */
function bookingFrequencyMismatch(history: readonly LightyearBookingFrequencyEntry[], account: string, months: readonly string[],
  mode: LightyearBookingFrequency): string | undefined {
  for (const month of [...new Set(months)].sort()) {
    const entry = effectiveLightyearBookingFrequency(history, month);
    if (entry && entry.frequency !== mode) {
      return `The company's Lightyear booking frequency for account ${account} is ${entry.frequency} from ${entry.effective_from}, so ${month} is booked ${entry.frequency === "monthly" ? "as one monthly journal (monthly_mixed)" : "with one journal per trade"}. ` +
        `This ${mode === "monthly" ? "monthly" : "per-trade"} booking is refused. To change the setting use save_lightyear_booking_frequency from the first day of a full month that has no journals of the other frequency.`;
    }
  }
  return undefined;
}

const LIGHTYEAR_ACCOUNT_RE = /^[A-Z0-9]{3,32}$/;

type PoolKeyResolution = { ok: true; key: PoolKey | null } | { ok: false; error: string };

/** PoolKey from the statement file name (AccountStatement-LY-<ACCOUNT>-…), else `lightyear_account`. */
function resolveLightyearPoolKey(
  api: ApiContext,
  snapshot: FileInputSnapshot | undefined,
  filePath: string | undefined,
  lightyearAccount: string | undefined,
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): PoolKeyResolution {
  const path = snapshot?.canonicalPath() ?? (filePath !== undefined && !filePath.toLowerCase().startsWith("base64:") ? filePath : undefined);
  const fromName = lightyearAccountFromFileName(path);
  const param = lightyearAccount?.trim().toUpperCase();
  if (fromName !== null && param !== undefined && param !== fromName) {
    return { ok: false, error: `lightyear_account ${param} does not match the statement file name's account ${fromName}.` };
  }
  const account = fromName ?? param;
  if (account === undefined) return { ok: true, key: null };
  return {
    ok: true,
    key: {
      connection_fingerprint: poolConnectionIdentity(api.journals.connectionFingerprint),
      lightyear_account: account,
      broker_account: brokerAccount,
      broker_dimension_id: brokerDimensionId ?? null,
      currency: "USD",
    },
  };
}

function readStoredPoolKey(privatePayload: PlanData): PoolKey | null {
  if (privatePayload === null || typeof privatePayload !== "object" || Array.isArray(privatePayload)) return null;
  const pool = (privatePayload as { readonly [key: string]: PlanData }).usd_pool;
  if (pool === null || typeof pool !== "object" || Array.isArray(pool)) return null;
  const key = (pool as { readonly [key: string]: PlanData }).pool_key;
  if (key === null || typeof key !== "object" || Array.isArray(key)) return null;
  return key as unknown as PoolKey;
}

/** The books' USD carrying value next to an opening valuation, or why it cannot be read. */
export type OpeningCarryingValue =
  | { books_carrying_value: number; carrying_value_difference: number; carrying_value_basis: { broker_balance_eur: number; lightyear_eur_cash: number } }
  | { carrying_value_unavailable: { reason: "journals_unreadable" | "unregistered_drafts" | "opening_balance_unattributed" | "eur_replay_unproven" | "other_currency_cash" | "posting_eur_amount_unverified"; message: string } };

/**
 * Books' USD carrying value at as_of = registered broker account/dimension balance at as_of minus the EUR
 * position Lightyear shows (EUR cash + BRICEKSP units at 1.00, replayed from the statement like the USD).
 * Difference = carrying value − target_eur. Shown, never booked or bound in the plan.
 */
async function openingCarryingValue(
  api: ApiContext,
  rows: readonly AccountStatementRow[],
  asOf: string,
  broker: { account: number; dimensionId?: number },
  targetEurCents: number,
): Promise<OpeningCarryingValue> {
  const unavailable = (reason: Extract<OpeningCarryingValue, { carrying_value_unavailable: unknown }>["carrying_value_unavailable"]["reason"], message: string): OpeningCarryingValue =>
    ({ carrying_value_unavailable: { reason, message } });
  const asOfTs = endOfDaySeconds(asOf);
  const replayRows = openingReplayRows(rows);
  const eur = replayUsdOpening(replayRows, asOfTs, KNOWN_CASH_EQUIVALENT_TICKERS, "EUR");
  if (!eur.ok) return unavailable("eur_replay_unproven", "The statement's EUR cash and BRICEKSP units cannot be replayed from an empty start (a negative balance, a fund row not priced at 1.00 or an amount finer than a cent).");
  const otherCash = new Map<string, number>();
  for (const row of replayRows) {
    const ccy = row.ccy.trim().toUpperCase();
    if (row.ts === null || row.ts > asOfTs || ccy === "EUR" || ccy === "USD" || row.cash_delta === null) continue;
    otherCash.set(ccy, (otherCash.get(ccy) ?? 0) + row.cash_delta);
  }
  const other = [...otherCash].filter(([, amount]) => Math.abs(amount) >= 0.005).map(([ccy]) => ccy);
  if (other.length > 0) return unavailable("other_currency_cash", `Lightyear holds ${other.join(", ")} cash at as_of, which the broker balance carries at an unknown EUR value.`);
  let journals: Journal[];
  try {
    journals = await api.journals.listAllWithPostings();
  } catch {
    return unavailable("journals_unreadable", "The journals could not be read; compare the broker balance by hand (compute_account_balance).");
  }
  let brokerCents = 0;
  try {
    const drafts = findUnregisteredDrafts(journals, broker.account, { dateTo: asOf, dimensionId: broker.dimensionId });
    if (drafts.journal_count > 0) return unavailable("unregistered_drafts", `${drafts.journal_count} unconfirmed journal(s) post to the broker account up to as_of (ids ${drafts.journal_ids.slice(0, 20).join(", ")}); confirm or delete them first.`);
    if (broker.dimensionId !== undefined && journals.some(j => isOpeningBalanceJournal(j) && j.registered && !j.is_deleted && j.effective_date <= asOf
      && (j.postings ?? []).some(p => !p.is_deleted && p.accounts_id === broker.account && p.accounts_dimensions_id == null && verifiedPostingEurAmount(p, j) !== 0))) {
      return unavailable("opening_balance_unattributed", "The API INITIAL opening balance posts to the broker account without a dimension, so the dimension's balance is incomplete.");
    }
    for (const posting of listAccountDimensionPostings(journals, broker.account, { dateTo: asOf, dimensionId: broker.dimensionId })) {
      if (broker.dimensionId !== undefined && posting.accounts_dimensions_id !== broker.dimensionId) continue;
      brokerCents += Math.round(posting.amount * 100) * (posting.type === "D" ? 1 : -1);
    }
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("posting_eur_amount_unverified:"))) throw error;
    return unavailable("posting_eur_amount_unverified", "Verify the EUR value of broker postings before comparing the opening balance.");
  }
  const eurCents = eur.value.cash_cents + eur.value.fund_units_cents;
  const carrying = brokerCents - eurCents;
  return {
    books_carrying_value: carrying / 100,
    carrying_value_difference: (carrying - targetEurCents) / 100,
    carrying_value_basis: { broker_balance_eur: brokerCents / 100, lightyear_eur_cash: eurCents / 100 },
  };
}

function revaluationDocKey(lightyearAccount: string, asOf: string): DocKey {
  return { ns: "LY-FX", id: `${lightyearAccount}:USD:${asOf}` };
}

interface FxRevaluationCommand {
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  auditSummary: string;
}

type FxRevaluationEvaluation =
  | { kind: "review"; code: FxReviewCode; detail?: string; deletedCheckpointId?: number; externalDetail?: boolean }
  | { kind: "already_booked"; checkpoint: UsdPoolCheckpoint; draft?: LightyearPendingDuplicateJournal }
  | { kind: "opening"; checkpoint: UsdPoolCheckpoint; replay: OpeningReplaySummary | null; supersedes: string | null; barrier: PoolBarrier | null; recorded?: PoolOpeningPlan["recorded"];
      /** Movements up to `as_of` that nothing shows as booked. */
      unbooked?: { refs: string[]; names: string[] } }
  | { kind: "checkpoint_only"; opening?: UsdPoolRecord[]; opening_line?: string; checkpoint: UsdPoolCheckpoint; carrying_eur_cents: number; snapshot_digest: string }
  | { kind: "journal"; opening?: UsdPoolRecord[]; opening_line?: string; checkpoint: UsdPoolCheckpoint; carrying_eur_cents: number; snapshot_digest: string; command: FxRevaluationCommand; event: PendingPoolEvent };

export type LightyearFxRevaluationStatus =
  | "would_store_opening" | "opening_stored"
  | "would_create" | "created" | "not_created"
  | "would_record_checkpoint" | "checkpoint_recorded"
  | "already_booked" | "review";

export type LightyearFxRevaluationPayload = Partial<LightyearDraftConfirmationFields> & {
  mode: "DRY_RUN" | "EXECUTED";
  operation: "opening" | "revalue";
  status: LightyearFxRevaluationStatus;
  as_of: string;
  pool: { lightyear_account: string; broker_account: number; broker_dimension_id: number | null } | null;
  usd_amount?: number;
  carrying_eur?: number;
  target_eur?: number;
  fx_amount?: number;
  ecb?: { rate: string; rate_date: string; requested_date: string; fx_rate_text: string };
  document_number?: string;
  journal_id?: number;
  postings?: LyPosting[];
  replay?: OpeningReplaySummary;
  /** Opening: what the pool records of an earlier version hold at as_of. */
  earlier_records?: { usd: number; eur: number };
  /** Opening dry run: the books' USD carrying value and its difference to target_eur (shown, not booked). */
  books_carrying_value?: number;
  carrying_value_difference?: number;
  carrying_value_basis?: { broker_balance_eur: number; lightyear_eur_cash: number };
  carrying_value_unavailable?: { reason: string; message: string };
  review_reason?: { code: FxReviewCode; message: string; detail?: string };
  usd_pool_notes?: string[];
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

const sha256 = (value: unknown) => createHash("sha256").update(canonicalPlanJson(value as PlanData)).digest("hex");

/** Fingerprint view of an evaluation: everything but write times. */
function evaluationFingerprintView(evaluation: FxRevaluationEvaluation): unknown {
  const checkpoint = "checkpoint" in evaluation ? { ...evaluation.checkpoint, recorded_at: "" } : null;
  return {
    kind: evaluation.kind,
    checkpoint,
    ...(evaluation.kind === "review" ? { code: evaluation.code, detail: evaluation.detail ?? null } : {}),
    ...(evaluation.kind === "journal" ? { postings: evaluation.command.postings, title: evaluation.command.title } : {}),
    ...(evaluation.kind === "opening" ? { replay: evaluation.replay, supersedes: evaluation.supersedes, barrier: evaluation.barrier, recorded: evaluation.recorded ?? null, unbooked: evaluation.unbooked?.refs ?? [] } : {}),
    ...("snapshot_digest" in evaluation ? { snapshot_digest: evaluation.snapshot_digest, ...(evaluation.opening ? { opening: evaluation.opening } : {}) } : {}),
  };
}

export function registerLightyearTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  deps: LightyearToolDeps = {},
): void {
  const usdPoolStore = deps.usdPoolStore ?? defaultUsdPoolStore;
  const frequencyStore = deps.bookingFrequency ?? { history: getLightyearBookingFrequencyHistory, save: saveLightyearBookingFrequency };
  const bundleRequirement = " Keeps its records with the company rules (with EARVELDAJA_RULES_FILE in a .data folder beside that file).";
  assertRuntimeSafetyContext(runtimeSafetyContext);

  /** mcp_activity as given: pages, page files or an activity_ref of this company. */
  const readMcp = (raw: unknown) => openActivity(raw, String(api.journals?.connectionFingerprint), async path => (await captureFileInputSnapshot({ file_path: path },
    { runtimeSafetyContext, operation: FILE_REFERENCE_OPERATIONS.lightyearStatement, allowedExtensions: [".json"], maxSize: MAX_CSV_SIZE })).text());

  type BrokerTarget = { broker_account: number | undefined; broker_dimension_id?: number;
    /** The owner's answers about entries made by hand, and the accounts that this run books on. */
    own_entries?: readonly GivenAnswer[]; accounts?: ReadonlyArray<number | undefined>;
    /** The MCP account id that is about to replace the bound one. */
    rebind?: string };
  /** Everything an MCP reading holds, also what was filled before its period. */
  const allRows = (activity: LightyearActivity) => [...activity.comparedRows, ...activity.earlyRows, ...activity.rows];
  /** A late settlement of a day before the pages start: the rest of that day is missing, so only its own reference shows that the books hold it. */
  const uncoveredEarly = async (activity: LightyearActivity, account: string, target: BrokerTarget, wanted: (row: { type: string; ticker: string }) => boolean) => {
    const early = [...activity.earlyOrders.map(order => ({ ...order, type: order.side })), ...activity.earlyIncome, ...allRows(activity).map(row => ({ ...row, date: parseLightyearDate(row.date) }))]
      .filter(row => row.date < activity.readFrom && wanted(row));
    if (!early.length) return undefined;
    const outcomes = await daysOf(account, target, "mcp", await api.journals.listAll(), activity).outcomes();
    const day = early.filter(row => !["booked", "none"].includes(outcomes.of(row.reference).state)).map(row => row.date).sort()[0];
    return day && planErrorResult("lightyear_activity_review", `activity_read_earlier: a movement of ${day} settled later, but the pages start on ${activity.readFrom} and do not show everything else of ${day}. So nothing shows whether it is booked already. ` +
      `Nothing is booked. Read all pages again: listActivity with from ${day}, to ${activity.evidence.booked_through}, size 50, and pass read_from ${day} with the same period.`);
  };
  const reboundDay = (account: string, { broker_account, broker_dimension_id, rebind }: BrokerTarget, journals: readonly Journal[], history: readonly TradeHistoryRow[]) => broker_account === undefined ? undefined
    : reboundThrough({ lightyear_account: account, broker_account, broker_dimension_id }, rebind, () => lightyearBookings(journals, history, usdPoolStore.read() ?? [], { lightyear_account: account, broker_account, broker_dimension_id })
      .flatMap(booking => booking.source === "mcp" ? [booking.to] : []).sort().at(-1));
  const savedHistory = (): TradeHistoryRow[] => { try { tradeHistory.reset(); return tradeHistory.read() ?? []; } catch { return []; } };
  /** Which days `current` may book, by these journals and the saved records as they are now (day-source.ts). */
  const daysOf = (account: string | undefined, target: BrokerTarget, current: LightyearSource, journals: readonly Journal[], source: LightyearActivity | readonly AccountStatementRow[]): DayRule => {
    const history = savedHistory();
    let banks: Promise<ReadonlySet<number>> | undefined;
    const { own_entries, accounts, rebind, ...broker } = target;
    ownEntryAnswers.reset();
    const reading = "earlyRows" in source ? { reading: allRows(source), readFrom: source.readFrom } : { reading: source };
    return dayRule({ api, journals, ...reading, history, records: usdPoolStore.read() ?? [], current, scope: { lightyear_account: account, ...broker },
      given: own_entries ?? [], saved: ownEntryAnswers.read() ?? [], rebound: current === "mcp" && account ? reboundDay(account, target, journals, history) : undefined,
      isOrdinary: async journal => isOrdinaryEntry(journal, target.broker_account, await (banks ??= resolveBankDimensionsSafe(api).then(({ dimensions }) => new Set(dimensions.map(({ accountId }) => accountId)))),
        new Map((await api.readonly.getAccounts()).map(row => [row.id, row])), new Set((accounts ?? []).filter(id => id !== undefined))) });
  };
  const wholeReading = (activity: LightyearActivity, account: string | undefined) => ({
    rows: asBooked(allRows(activity).filter(row => parseLightyearDate(row.date) >= activity.readFrom).map((row, row_index) => ({ ...row, row_index })), account), period: { from: activity.readFrom, to: activity.period.to } });
  /** Where the USD pool starts, from what is logged, what is booked and what the reading shows. */
  const poolStart = (source: { key: PoolKey; rows: readonly AccountStatementRow[]; activity: LightyearActivity | undefined; period: { from: string; to: string } | null; readFrom?: string; balance?: LightyearBalance | "owner"; readTo?: string; target?: Partial<BrokerTarget> }) =>
    async (journals: readonly Journal[]): Promise<PoolOpeningPlan | undefined> => {
      const { key, rows, activity, period } = source, target = { ...source.target, broker_account: key.broker_account, ...(key.broker_dimension_id === null ? {} : { broker_dimension_id: key.broker_dimension_id }) };
      const reading = activity ? wholeReading(activity, key.lightyear_account).rows : rows;
      return planPoolOpening({ api, store: usdPoolStore, key, records: usdPoolStore.read() ?? [], journals, rows, reading, period, verifyMixedHistory,
        days: daysOf(key.lightyear_account, target, activity ? "mcp" : "csv", journals, activity ?? reading),
        readFrom: activity?.readFrom ?? source.readFrom ?? period?.from ?? null, mayStartAccount: !activity || activity.readFrom <= HISTORY_FROM,
        balance: source.balance, readTo: source.readTo ?? activity?.evidence.booked_through ?? period?.to ?? null, later: activity?.laterUsd });
    };
  /**
   * After bookings from the other source this one must also show what that source could not see yet: from MCP a movement that
   * settled only after the reading, in the CSV one that came after the download. The refusal names the day to start on. The
   * answer names what is not booked between the two.
   */
  const sourceSwitch = async (kind: "trade" | "income", days: DayRule, confirmed: boolean | undefined, source: LightyearActivity | { rows: readonly AccountStatementRow[]; period: { from: string; to: string } | null }): Promise<string[]> => {
    const isMcp = "earlyRows" in source, dates = isMcp ? [] : source.rows.map(row => parseLightyearDate(row.date)).sort();
    const from = isMcp ? source.readFrom : source.period?.from ?? dates[0], to = source.period?.to ?? dates.at(-1);
    const last = from === undefined || to === undefined ? undefined : await days.switchedAfter(kind);
    if (last === undefined || to! <= last) return [];
    const start = isMcp ? last : addUtcDays(last, -LIGHTYEAR_SETTLEMENT_WINDOW_DAYS);
    if (from! > start && confirmed !== true) {
      throw new OwnerStop("lightyear_source_switch_boundary", isMcp
        ? `The last Lightyear booking of this account (${last}) came from the Account Statement CSV. If that file was downloaded before ${last} ended (UTC), it lacks the later movements of that day, and these pages start on ${from}. Nothing is booked. Read all pages again: listActivity with from ${start}, and pass read_from ${start} with the same period. ` +
          `What is not booked is then named. Or compare the Lightyear activity from ${start} with the bookings, and if everything before ${from} is booked, repeat with source_switch_boundary_confirmed=true.`
        : `The last Lightyear booking of this account (${last}) came from Lightyear MCP activity. A movement can settle up to ${LIGHTYEAR_SETTLEMENT_WINDOW_DAYS} days later, so that reading may not have shown those from ${start} on, and this file starts on ${from}. Nothing is booked. Export the Account Statement from ${start} (or earlier) and repeat. ` +
          `What is not booked is then named. Or compare the Lightyear activity from ${start} with the bookings, and if everything before ${from} is booked, repeat with source_switch_boundary_confirmed=true.`);
    }
    if (!isMcp) return [];
    const outcomes = await days.outcomes(), rows = source.comparedRows.map(row => ({ ...row, day: parseLightyearDate(row.date) }))
      .filter(row => row.day >= last && ["Buy", "Sell", "Conversion"].includes(row.type) === (kind === "trade") && !KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker));
    const missing = [...new Map(rows.filter(row => ["open", "held"].includes(outcomes.of(row.reference).state)).map(row => [row.reference, `${row.reference} (${row.day} ${row.type})`])).values()];
    return missing.length ? [`${missing.length} movement(s) from ${last} on, before this period, are not booked: ${missing.slice(0, 10).join("; ")}${missing.length > 10 ? `; and ${missing.length - 10} more` : ""}. ` +
      `Those of ${last} belong to the Account Statement CSV: book a missing one by hand (create_journal, document_number LY: followed by its reference). For later ones start the period on their day.`] : [];
  };
  /** What the other source logged in the USD pool keeps that reference. */
  const asBooked = (rows: AccountStatementRow[], account: string | undefined) => withLoggedReferences(rows, usdPoolStore.read() ?? [], account);
  const isAsked = (outcomes: RowOutcomes, reference: string) => { const outcome = outcomes.of(reference); return outcome.state === "held" && outcome.own !== undefined; };
  /** The answers as the owner reviewed them: a changed entry is plan drift. */
  const reviewedAnswers = ({ ownAnswers }: { ownAnswers?: OwnEntryAnswer[] }): PlanRecord => ownAnswers?.length ? { own_answers: ownAnswers.map(({ journal_id, digest, books }) => ({ journal_id, digest, books: books.map(book => book.reference) })) } : {};
  const saveAnswers = (answers: OwnEntryAnswer[] | undefined) => {
    try { if (answers?.length) ownEntryAnswers.upsert(answers); }
    catch (error) { return planErrorResult("lightyear_own_entries_unavailable", `The owner's answers about entries made by hand could not be saved (${error instanceof Error ? error.message : String(error)}). Nothing is booked.`); }
    return undefined;
  };
  /** Rows that this source may not book and that are not recognised as booked, for a warning. */
  const listHeld = (rows: ReadonlyArray<{ reference: string; name: string }>, outcomes: RowOutcomes) => {
    const reasons = new Map<string, string[]>();
    for (const { reference, name } of rows) {
      const outcome = outcomes.of(reference), reason = outcome.state === "held" ? outcome.message : outcome.state === "broken" ? `The USD pool holds it, but its entry was deleted. ${eventJournalGuidance(outcome.id)}` : undefined;
      if (reason) reasons.set(reason, [...new Set([...(reasons.get(reason) ?? []), name])]);
    }
    return [...reasons].map(([reason, names]) => `${names.join("; ")}: ${reason}`);
  };
  /** Movements in another currency dated before the period that settled inside it and that nothing books yet. Those that this source may not book go to `notes`. */
  const unbookedEarly = async (activity: LightyearActivity, account: string | undefined, wanted: (row: AccountStatementRow) => boolean,
    target: BrokerTarget, notes: string[]): Promise<string | undefined> => {
    if (!activity.earlyForeign.some(wanted)) return undefined;
    const outcomes = await daysOf(account, target, "mcp", await api.journals.listAll(), activity).outcomes();
    const rows = activity.earlyForeign.filter(row => wanted(row) && !(row.type === "Conversion" && normalizedCurrency(row.ccy) === "EUR")).map(row => ({ ...row, date: parseLightyearDate(row.date),
      name: `${row.reference} (${[parseLightyearDate(row.date), row.type, row.type === "Conversion" ? "" : row.ticker, row.net_amount.toFixed(2), row.ccy].filter(Boolean).join(" ")})` }));
    notes.push(...listHeld(rows, outcomes));
    const left = rows.filter(row => outcomes.of(row.reference).state === "open");
    if (!left.length) return undefined;
    return `${[...new Map(left.map(row => [row.reference, row.name])).values()].join("; ")}: dated before ${activity.period.from}, settled inside this period and not booked yet. ` +
      `Nothing is booked. Use a from/through period that starts on or before ${left.map(row => row.date).sort()[0]}.`;
  };

  registerTool(server, "parse_lightyear_statement",
    "Review Lightyear MCP activity supplied by the host (a closed month or a from/through window) or an original statement CSV. Set include_rows=true for details.",
    {
      mcp_activity: activitySchema.optional().describe("Alternative to files and date filters. Use original listActivity pages, never invented transactions."),
      file_path: z.string().optional().describe("CSV only. Provide file_path or file_ref. Omit both with mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      date_from: z.string().optional().describe("Only include entries from this date (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Only include entries up to this date (YYYY-MM-DD)"),
      include_rows: z.boolean().optional().describe("Include individual trade/distribution rows (default false — summary only)"),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Short Lightyear account code (e.g. EXAMPLE). Shows the company's booking frequency (bookable); with mcp_activity also what is bookable. A CSV with its original file name carries it."),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Account Statement" },
    async ({ file_path, file_ref, mcp_activity, date_from, date_to, include_rows, lightyear_account }) => {
      const { activity, activity_ref, failure } = await readMcp(mcp_activity);
      if (mcp_activity !== undefined && (!activity || [file_path,file_ref,date_from,date_to].some(x => x !== undefined))) {
        return toolError({ error: failure ? `${failure.reason} ${activityHelp}` : activityHelp, ...(failure ? { code: failure.code } : {}), hint: "Omit all files and date filters with mcp_activity." });
      }
      let rows = activity?.rows ?? parseAccountStatement(await readCsvFile(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext));

      // Apply date filters
      if (date_from || date_to) {
        rows = rows.filter(r => {
          const d = parseLightyearDate(r.date);
          if (date_from && d < date_from) return false;
          if (date_to && d > date_to) return false;
          return true;
        });
      }
      const fxOutcomes = await usdRates(rows, deps.ecb);
      const extractedTrades = withEcbValues(extractTrades(rows), fxOutcomes);
      const trades = extractedTrades.trades;
      const fxWarnings = extractedTrades.warnings.map(warning => warning.text);
      const distributionExtraction = extractDistributions(rows, tradeReservedConversionRefs(rows, extractedTrades), { fxOutcomes });
      const distributions = distributionExtraction.distributions;
      const bookableTrades = trades.filter(t => !t.cash_equivalent);
      const cashEquivalentTrades = trades.filter(t => t.cash_equivalent);

      // Summarize deposits/withdrawals
      const deposits = rows.filter(r => r.type === "Deposit");
      const withdrawals = rows.filter(r => r.type === "Withdrawal");

      const exchanged = new Set(statementPool(rows).events.filter(event => event.role === "conversion_in" || event.role === "conversion_out").map(event => event.ref));
      // Find rows not handled by any extraction
      const handledRowIndexes = new Set<number>([
        ...bookableTrades.map(t => t.row_index),
        ...bookableTrades.flatMap(t => t.conversion_row_indexes),
        ...distributions.map(d => d.row_index),
        // Between EUR and USD: booked by book_lightyear_trades as movements of their own.
        ...rows.filter(row => exchanged.has(row.reference)).map(row => row.row_index),
        ...rows.filter(row => row.type === "Conversion" && distributionExtraction.consumedConversionRefs.has(row.reference)).map(row => row.row_index),
        ...deposits.map(r => r.row_index),
        ...withdrawals.map(r => r.row_index),
      ]);

      const ignoredRowIndexes = new Set<number>([
        ...cashEquivalentTrades.map(t => t.row_index),
        ...cashEquivalentTrades.flatMap(t => t.conversion_row_indexes),
      ]);

      // When cash-equivalent trades are intentionally excluded from booking, their
      // internal sweep activity should not trigger a false reconciliation error.
      const cashReconciliation = reconcileHandledStatementCash(rows, handledRowIndexes, ignoredRowIndexes);
      const unhandled = rows.filter(r => !handledRowIndexes.has(r.row_index) && !ignoredRowIndexes.has(r.row_index));
      const unhandledSuggestions = unhandled.map(r => {
        let suggestion = "Review manually";
        if (r.type === "Conversion") suggestion = "Conversion that no row of this statement explains, or without both of its legs. Compare it with Lightyear before booking so broker cash stays reconciled.";
        else if (r.type === "Reward") suggestion = `Platform reward — book via book_lightyear_distributions (defaults to ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT} Muud finantstulud).`;
        else if (r.type === "Interest") suggestion = "Interest income — book via book_lightyear_distributions.";
        else if (r.type === "Dividend" || r.type === "Distribution") suggestion = "Distribution — book via book_lightyear_distributions.";
        else if (r.type === "Buy" || r.type === "Sell") suggestion = `${r.type} of ${r.ticker} — missing conversion or unsupported trade flow. Check if intentional.`;
        return {
          date: parseLightyearDate(r.date),
          // Security: `reference` is the free-form CSV column an attacker can
          // control (parseCSV honours quoted embedded newlines), so it is
          // sandbox-wrapped before it reaches MCP output — same treatment as the
          // sibling parse_lightyear_capital_gains `name`. ticker/ccy are
          // structurally bounded tokens and are left raw.
          reference: wrapUntrustedOcr(r.reference),
          type: r.type,
          ticker: r.ticker || undefined,
          ccy: r.ccy,
          gross_amount: r.gross_amount,
          fee: r.fee,
          suggestion,
        };
      });

      // Check for unmatched FX trades
      const unmatchedFx = bookableTrades.filter(t => t.ccy !== "EUR" && t.eur_amount === 0);

      // Group trades by ticker
      const byTicker = new Map<string, InvestmentTrade[]>();
      for (const t of bookableTrades) {
        const list = byTicker.get(t.ticker) ?? [];
        list.push(t);
        byTicker.set(t.ticker, list);
      }
      const skippedCashEquivalentByTicker = new Map<string, InvestmentTrade[]>();
      for (const t of cashEquivalentTrades) {
        const list = skippedCashEquivalentByTicker.get(t.ticker) ?? [];
        list.push(t);
        skippedCashEquivalentByTicker.set(t.ticker, list);
      }

      const tradeFeesInEur = new Map<InvestmentTrade, number | null>();
      const unresolvedTradeFeeWarnings: string[] = [];
      for (const trade of bookableTrades) {
        const convertedFee = tradeFeeInEur(trade);
        tradeFeesInEur.set(trade, convertedFee);
        if (convertedFee === null && trade.fx_review_reason === null) {
          unresolvedTradeFeeWarnings.push(fxReviewWarning(
            trade.reference,
            fxReason("trade_fee_unresolved"),
            trade.conversion_ref ?? undefined,
          ));
        }
      }

      const summary: Record<string, { buys: number; sells: number; total_invested_eur: number; total_sold_eur: number }> = {};
      for (const [ticker, tickerTrades] of byTicker) {
        const buys = tickerTrades.filter(t => t.type === "Buy");
        const sells = tickerTrades.filter(t => t.type === "Sell");
        summary[ticker] = {
          buys: buys.length,
          sells: sells.length,
          // Analytical consideration only. Monthly cost-method journals can also capitalise fees.
          // the share consideration, with the trade fee taken back out of
          // `eur_amount` rather than added to it. An unresolved fee leaves the
          // figure fee-inclusive, which is the conservative direction and is
          // already flagged by `trade_fee_unresolved`.
          total_invested_eur: roundMoney(buys.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            return s + t.eur_amount - (convertedFee === null || convertedFee === undefined ? 0 : convertedFee);
          }, 0)),
          // Sells are stated on the same fee-exclusive consideration basis as the
          // buys above and as `lightyear_portfolio_summary`. `eur_amount` is not
          // one quantity across currencies: for a EUR sell it is the gross, which
          // IS the consideration, but for an FX sell it is the euros that arrived,
          // already net of both the trade fee and the FX fee — so both are added
          // back. Summing raw `eur_amount` here left this field on the old basis
          // while its three siblings moved, making the two tools disagree.
          total_sold_eur: roundMoney(sells.reduce((s, t) => {
            const convertedFee = tradeFeesInEur.get(t);
            const tradeFee = convertedFee === null || convertedFee === undefined ? 0 : convertedFee;
            return s + (normalizedCurrency(t.ccy) === "EUR"
              ? t.eur_amount
              : t.eur_amount + t.fx_fee_eur + tradeFee);
          }, 0)),
        };
      }
      const skippedCashEquivalentSummary: Record<string, { buys: number; sells: number }> = {};
      for (const [ticker, tickerTrades] of skippedCashEquivalentByTicker) {
        skippedCashEquivalentSummary[ticker] = {
          buys: tickerTrades.filter(t => t.type === "Buy").length,
          sells: tickerTrades.filter(t => t.type === "Sell").length,
        };
      }

      const warnings: string[] = [...fxWarnings, ...unresolvedTradeFeeWarnings, ...distributionExtraction.warnings];
      if (unmatchedFx.length > 0) {
        warnings.push(
          `${unmatchedFx.length} foreign currency trade(s) could not be matched to FX conversion entries: ` +
          unmatchedFx.map(t => `${wrapUntrustedOcr(t.reference) ?? ""} (${t.ticker} ${t.ccy})`).join(", ")
        );
      }
      const cashOverflowEntries = Object.entries(cashReconciliation.overflow_by_currency ?? {});
      if (cashOverflowEntries.length > 0) {
        warnings.push(
          `Statement cash reconciliation overflowed while accumulating: ` +
          cashOverflowEntries
            .map(([currency, states]) => `${currency} (${states.join(", ")})`)
            .join("; ") +
          `. Reconciliation is not balanced; review the statement manually.`
        );
      } else if (!cashReconciliation.is_balanced) {
        warnings.push(
          `Statement cash reconciliation is not balanced. Unhandled cash impact remains in: ` +
          Object.entries(cashReconciliation.gap_by_currency)
            .map(([currency, amount]) => `${currency} ${amount}`)
            .join(", ")
        );
      }

      let bookable: Record<string, unknown> | undefined;
      // Movements before the period that settled in it are not among its rows, so they are easy to miss.
      const late = activity ? [...new Map([...activity.earlyOrders.map(order => ({ reference: order.reference, date: order.date, type: order.side as string, ticker: order.ticker })),
        ...activity.earlyIncome.map(item => ({ reference: item.reference, date: item.date, type: item.type, ticker: item.ticker })),
        ...activity.earlyForeign.map(row => ({ reference: row.reference, date: parseLightyearDate(row.date), type: row.type as string, ticker: row.type === "Conversion" ? "" : row.ticker }))].map(row => [row.reference, row])).values()] : [];
      if (activity && late.length) {
        // Without the broker account only the reference, the saved history and the USD pool can show a booking.
        const known = await (async () => {
          try { return await daysOf(lightyear_account?.toUpperCase(), { broker_account: undefined }, "mcp", await api.journals.listAll(), { ...activity, readFrom: "9999-12-31" }).outcomes(); } catch { return undefined; }
        })();
        const isBooked = (reference: string) => ["booked", "none"].includes(known?.of(reference).state ?? "");
        const missing = late.filter(row => !isBooked(row.reference));
        if (missing.length) warnings.push(`${missing.length} movement(s) dated before ${activity.period.from} settled later and are not in these rows: ${missing.map(row => `${row.reference} (${[row.date, row.type, row.ticker].filter(Boolean).join(" ")})`).join("; ")}. ` +
          (known ? "No entry carries their reference. " : "The books could not be read. ") + "The booking tools compare them with the entries of their own days, also in a month without trades. Do not skip that step.");
      }
      if (activity) {
        let history: LightyearBookingFrequencyEntry[] = [];
        try { history = lightyear_account ? frequencyStore.history(lightyear_account) : []; }
        catch (error) { return toolError({ error: error instanceof Error ? error.message : String(error), code: "lightyear_booking_frequency_unreadable" }); }
        const { from, to } = activity.period;
        const months: string[] = [];
        for (let month = from.slice(0, 7); month <= to.slice(0, 7);
          month = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7)) months.push(month);
        const view = bookingFrequencyView(history, lightyear_account?.toUpperCase(), months);
        const monthlyMonths = view.months.filter(m => m.frequency === "monthly").map(m => m.month);
        bookable = {
          ...view,
          per_trade: activity.evidence.current_coverage
            ? {
              from,
              // Every month recorded as monthly: nothing here is bookable per trade, so no held_rows.
              ...(monthlyMonths.length === view.months.length ? { through: null } : { through: to, held_rows: activity.perTradeHeld.map(row => sandboxResultRow({ ...row })) }),
              ...(monthlyMonths.length ? { refused_months: monthlyMonths, reason: `The recorded frequency for ${monthlyMonths.join(", ")} is monthly: book_lightyear_trades refuses per-trade booking of trades in ${monthlyMonths.length > 1 ? "those months" : "that month"} (lightyear_booking_frequency_mismatch). Book ${monthlyMonths.length > 1 ? "them" : "it"} with monthly_mixed, or change the setting with save_lightyear_booking_frequency.` } : {}),
            }
            : { from, through: null, reason: "Read all pages through today UTC (booked_through = today) before booking." },
          monthly: activity.evidence.eligible_for_mixed_draft && "month" in activity.evidence
            ? { month: activity.evidence.month }
            : { month: null, reason: activity.window ? "A monthly journal needs a closed calendar month (month form), not a window." : "Not eligible for one monthly journal; see mcp_activity.note." },
          note: "Each month is bookable only with the frequency recorded for it (months[].frequency); null = not decided yet. Income is booked separately in both modes.",
        };
      } else {
        // CSV route: the recorded frequency when the account is known (argument or original file name).
        const account = lightyear_account?.toUpperCase() ?? lightyearAccountFromFileName(file_path) ?? undefined;
        if (account) {
          let history: LightyearBookingFrequencyEntry[];
          try { history = frequencyStore.history(account); }
          catch (error) { return toolError({ error: error instanceof Error ? error.message : String(error), code: "lightyear_booking_frequency_unreadable" }); }
          bookable = {
            ...bookingFrequencyView(history, account, bookableTrades.map(t => t.date.slice(0, 7))),
            note: "Each month is bookable only with the frequency recorded for it (months[].frequency); null = not decided yet. Income is booked separately in both modes.",
          };
        }
      }
      const summaryJson = {
        ...(activity ? { mcp_activity: activity.evidence, activity_ref } : {}),
        ...(bookable ? { bookable } : {}),
        total_rows: rows.length,
        ...(date_from && { date_from }),
        ...(date_to && { date_to }),
        trades: { count: bookableTrades.length, by_ticker: summary },
        ...(cashEquivalentTrades.length > 0 && {
          cash_equivalent_skipped: {
            count: cashEquivalentTrades.length,
            by_ticker: skippedCashEquivalentSummary,
            note: "Cash-equivalent buy/sell rows are intentionally excluded from booking and cash reconciliation by default.",
          },
        }),
        distributions: {
          count: distributions.length,
          bookable_count: distributions.filter(isBookableDistribution).length,
          review_count: distributions.filter(distribution => !isBookableDistribution(distribution)).length,
          total_eur: sumBookableDistributionGrossEur(distributions),
        },
        deposits: {
          count: deposits.length,
          total_eur: roundMoney(deposits.reduce((s, r) => s + r.gross_amount, 0)),
        },
        withdrawals: {
          count: withdrawals.length,
          total_eur: roundMoney(withdrawals.reduce((s, r) => s + Math.abs(r.gross_amount), 0)),
        },
        cash_reconciliation: cashReconciliation,
        ...(unhandledSuggestions.length > 0 && {
          unhandled: {
            count: unhandledSuggestions.length,
            rows: unhandledSuggestions,
          },
        }),
        ...((
          !cashReconciliation.is_balanced ||
          unhandledSuggestions.length > 0 ||
          trades.some(trade => trade.fx_review_reason !== null) ||
          unresolvedTradeFeeWarnings.length > 0 ||
          distributions.some(distribution => distribution.fx_review_reason !== null)
        ) && {
          needs_review: true,
        }),
        ...(warnings.length > 0 && { warnings }),
      };

      if (!include_rows) {
        return {
          content: [{
            type: "text",
            text: toMcpJson({
              ...summaryJson,
              note: "Summary only. Use include_rows=true for individual trade details, or date_from/date_to to narrow the range.",
            }),
          }],
        };
      }

      // Compact markdown tables for LLM-friendly output
      const tradesTable = bookableTrades.length > 0
        ? `## Trades (${bookableTrades.length})\n\n| Date | Ref | Ticker | Type | Qty | CCY | EUR | Fee |\n|------|-----|--------|------|-----|-----|-----|-----|\n${bookableTrades.map(t => `| ${t.date} | ${wrapUntrustedOcr(t.reference) ?? ""} | ${t.ticker} | ${t.type} | ${t.quantity} | ${t.ccy} | ${t.eur_amount.toFixed(2)} | ${t.fee_eur.toFixed(2)} |`).join("\n")}`
        : "";

      const eurCell = (value: number | null): string => value === null ? "—" : value.toFixed(2);
      const distRows = distributions.map(d => {
        const status = isBookableDistribution(d) ? "bookable" : `manual_review:${d.fx_review_reason!.code}`;
        const fx = d.currency === "EUR"
          ? "source_eur"
          : d.fx_provenance?.source === "statement_conversion"
            ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} via ${wrapUntrustedOcr(d.fx_provenance.conversion_reference) ?? ""}`
            : d.fx_provenance?.source === "ecb"
              ? `${d.fx_provenance.rate} ${d.fx_provenance.orientation} ECB ${d.fx_provenance.rate_date}`
              : "—";
        return `| ${d.date} | ${wrapUntrustedOcr(d.reference) ?? ""} | ${d.ticker || "—"} | ${d.currency} | ${d.gross_amount.toFixed(2)} | ${d.tax_amount.toFixed(2)} | ${d.fee.toFixed(2)} | ${d.net_amount.toFixed(2)} | ${eurCell(d.gross_eur)} | ${eurCell(d.tax_eur)} | ${eurCell(d.fee_eur)} | ${eurCell(d.net_eur)} | ${status} | ${fx} |`;
      });
      const distTable = distributions.length > 0
        ? `## Distributions (${distributions.length})\n\n| Date | Ref | Ticker | CCY | Gross CCY | Tax CCY | Fee CCY | Net CCY | Gross EUR | Tax EUR | Fee EUR | Net EUR | Status | FX |\n|------|-----|--------|-----|-----------|---------|---------|---------|-----------|---------|---------|---------|--------|----|\n${distRows.join("\n")}`
        : "";

      const parts = [
        "```json\n" + JSON.stringify(summaryJson, null, 2) + "\n```",
        tradesTable,
        distTable,
      ].filter(Boolean);

      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
      };
    }
  );

  registerTool(server, "save_lightyear_booking_frequency",
    "Record the owner's choice how Lightyear trades of one account are booked: per_trade (one journal per trade) or monthly (one journal per closed month, monthly_mixed). " +
    "Starts on the first day of a full month (effective_from YYYY-MM-01) and is kept as history; earlier entries stay. Refused when a month from effective_from on already has journals of the other frequency for this broker account (finish that month first). " +
    "Income stays separate journals either way. Read the current setting from parse_lightyear_statement (bookable.history) or the accounting knowledge resource." + bundleRequirement,
    {
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).describe("Short Lightyear account code (e.g. EXAMPLE), the same as lightyear_account in the booking tools."),
      frequency: z.enum(["per_trade", "monthly"]).describe("per_trade = one journal per trade; monthly = one journal per closed calendar month."),
      effective_from: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])-01$/).describe("First day of the first full month with this frequency (YYYY-MM-01)."),
      broker_account: z.number().describe("Broker cash account of this Lightyear account (e.g. 1120), used to find existing journals."),
      broker_dimension_id: z.number().optional().describe("Broker account dimension when several Lightyear accounts share the account."),
    },
    { ...mutate, title: "Save Lightyear Booking Frequency" },
    async ({ lightyear_account, frequency, effective_from, broker_account, broker_dimension_id }) => {
      const account = lightyear_account.toUpperCase();
      const refuse = (code: string, message: string) => toolError({ error: message, error_code: code, note: "Nothing was written." });
      let history: LightyearBookingFrequencyEntry[];
      try { history = frequencyStore.history(account); }
      catch (error) { return refuse("lightyear_booking_frequency_unreadable", error instanceof Error ? error.message : String(error)); }
      const newest = history[history.length - 1];
      if (newest && effective_from < newest.effective_from) {
        return refuse("lightyear_booking_frequency_backdated", `Account ${account} already has ${newest.frequency} from ${newest.effective_from}. A change can start on or after that date; earlier entries stay as recorded.`);
      }
      const fromMonth = effective_from.slice(0, 7);
      // Every month from effective_from on, also journals dated after today's UTC month.
      const found = await frequencyJournals({ api, journals: await api.journals.listAll(), lightyearAccount: account,
        target: { broker_account, ...(broker_dimension_id !== undefined ? { broker_dimension_id } : {}) },
        fromMonth, throughMonth: "9999-12", byNumber: true });
      const other = frequency === "monthly" ? found.per_trade : found.monthly;
      const conflicts = [...other.entries()].sort(([a], [b]) => a.localeCompare(b));
      if (conflicts.length || (frequency === "monthly" && found.unverified.length)) {
        const first = conflicts[0];
        return refuse("lightyear_booking_frequency_partial_month",
          (first ? `${first[0]} already has ${frequency === "monthly" ? "individual trade" : "monthly"} journals for this account (${first[1].join(", ")}). ` : "") +
          (found.unverified.length && frequency === "monthly" ? `Journals ${found.unverified.join(", ")} could not be read. ` : "") +
          `A partly booked month is finished with its old frequency. Start ${frequency} from the first day of the next full month without such journals. Earlier entries are not rebooked.`);
      }
      let result: SaveLightyearBookingFrequencyResult;
      try { result = frequencyStore.save({ lightyear_account: account, frequency, effective_from }); }
      catch (error) { return refuse("lightyear_booking_frequency_not_saved", error instanceof Error ? error.message : String(error)); }
      return { content: [{ type: "text", text: toMcpJson({
        saved: result.action !== "unchanged", action: result.action, path: result.path, lightyear_account: account,
        frequency, effective_from, ...(result.previous ? { previous: result.previous } : {}),
        history: result.history.map(entry => ({ frequency: entry.frequency, effective_from: entry.effective_from })),
        ...describeAccountingRuleScope(),
        note: result.action === "unchanged"
          ? "This setting was already recorded; nothing was written."
          : `From ${effective_from} Lightyear trades of ${account} are booked ${frequency === "monthly" ? "as one journal per closed month" : "one journal per trade"}. Earlier entries stay as they are. Income stays separate journals.`,
      }) }] };
    },
  );

  registerTool(server, "parse_lightyear_capital_gains",
    "Parse a Lightyear Capital Gains Statement CSV, exported with FIFO or average cost. " +
    "Shows cost basis, proceeds, and realized capital gains per sale.",
    {
      file_path: z.string().optional().describe("CapitalGainsStatement path/base64 input. Provide exactly one of file_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference."),
    },
    { ...readOnly, openWorldHint: true, title: "Parse Lightyear Capital Gains" },
    async ({ file_path, file_ref }) => {
      const snapshot = await readCsvSnapshot(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext);
      const gains = parseCapitalGains(snapshot.text());
      const method = gainsMethodFromFileName(snapshot.canonicalPath() ?? file_path);

      const totalGains = gains.reduce((s, g) => s + g.capital_gains_eur, 0);
      const totalProceeds = gains.reduce((s, g) => s + g.proceeds_eur, 0);
      const totalCostBasis = gains.reduce((s, g) => s + g.cost_basis_eur, 0);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            sales: gains.map(g => ({
              date: parseLightyearDate(g.date),
              ticker: g.ticker,
              // Security `name` is the main free-text CSV field; ticker/isin/
              // country are structurally bounded tokens and do not meaningfully
              // expand prompt-injection surface.
              name: sandboxExternalText(g.name),
              isin: g.isin,
              country: g.country,
              quantity: g.quantity,
              cost_basis_eur: roundMoney(g.cost_basis_eur),
              proceeds_eur: roundMoney(g.proceeds_eur),
              capital_gains_eur: roundMoney(g.capital_gains_eur),
              fees_eur: g.fees_eur,
            })),
            totals: {
              cost_basis_eur: roundMoney(totalCostBasis),
              proceeds_eur: roundMoney(totalProceeds),
              capital_gains_eur: roundMoney(totalGains),
              fees_eur: roundMoney(gains.reduce((s, g) => s + g.fees_eur, 0)),
            },
            method,
            note: method ? `Capital gains calculated by Lightyear with ${COST_METHOD_NAMES[method]}.`
              : "The file name does not show the cost method (FIFO or AVERAGE_COST), and neither does the content. Ask the user which one was chosen when exporting. Book with capital_gains_method.",
          }),
        }],
      };
    }
  );

  registerTool(server, "book_lightyear_trades",
    "Book Lightyear stock Buy/Sell trades. DRY RUN by default (dry_run=true). Choose reporting_method for purchase fees and cost_basis for reconciled FIFO or moving weighted average. Without reconciled lots, use capital_gains_file for the cost basis of sales with expensed fees. monthly_register reviews individual drafts. monthly_mixed groups one closed month of trades and conversions. monthly_eur_buys covers direct EUR listed equity purchases only. USD is kept as one pool at its average EUR cost: each conversion, purchase and sale moves it on its own, trades at the ECB rate. A starting balance that the reading does not prove is set once with book_lightyear_fx_revaluation." + bundleRequirement,
    {
      file_path: z.string().optional().describe("CSV only. Provide file_path or file_ref. Omit both with mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Fileless Lightyear MCP activity. Per trade: a closed month or a from/through window ending yesterday UTC, without monthly_mixed. Monthly: a monthly_mixed draft with explicit cost_basis and verified account mapping. Pass the same activity on both calls. No CSV or gains file."),
      capital_gains_file: z.string().optional().describe("Lightyear gains CSV for sales, exported with the company's cost method (FIFO or average cost). Omit when using reconciled cost_basis."),
      capital_gains_file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference; exclusive with capital_gains_file."),
      capital_gains_method: z.enum(["fifo", "weighted_average"]).optional().describe("Only when the gains file's name does not end with FIFO or AVERAGE_COST: the method the user confirms choosing at export."),
      capital_gains_method_change: methodChangeSchema.optional().describe("As cost_basis.method_change, for sales from a gains file. The statement starts on the first day of the financial year."),
      earlier_gains_method: earlierGainsMethodSchema.optional().describe("Only when a refusal asks for it: the method the company has used until now, stated by the owner."),
      investment_account: z.number().describe("Investment/securities account (e.g. 1550 Finantsinvesteeringud)"),
      investment_dimension_id: z.number().optional().describe("Dimension ID for investment account (accounts_dimensions_id)"),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      gain_loss_account: z.number().optional().describe("Realized gain account, credited on a sell gain (default: auto-detect 'Tulu aktsiatelt ja osadelt', standard 8330)"),
      loss_account: z.number().optional().describe("Realized loss account, debited on a sell loss (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335)"),
      fee_account: z.number().optional().describe("Expensed trade and FX-conversion fees (default 8335). Micro abridged cost includes purchase platform fees in the investment."),
      reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).optional().describe("Confirmed policy. Micro abridged cost capitalizes purchase platform fees and needs cost_basis for sales. Fair value expenses fees. For monthly_eur_buys use its nested method only."),
      cost_basis: costBasisArgument.optional().describe("Reconciled opening holdings (lots, or opening_from_history with MCP) and FIFO or moving weighted average. Requires explicit reporting_method and complete statement or eligible MCP activity. No gains file or custom filters."),
      monthly_mixed: monthlyMixedSchema.optional().describe("One month-end draft for trades and related conversions. Requires a complete closed month, lightyear_account and reporting_method. Distributions and transfers remain separate."),
      monthly_register: z.literal(true).optional().describe("Review original mixed month or year-to-date statements by month, account and dimension. Requires reporting_method. Keeps separate event drafts and the USD pool. Exclusive with monthly_eur_buys."),
      skip_tickers: z.string().optional().describe("Comma-separated tickers to skip (default: BRICEKSP, ICSUSSDP). Pass \"none\" to disable; the empty string is treated as the default."),
      monthly_eur_buys: monthlyBuysSchema.optional().describe("Opt in to one month-end draft. Require explicit lightyear_account and a complete original export for one closed month containing only direct EUR purchases of listed equities. Confirm the applicable EFS method with the owner. Micro abridged cost capitalizes fees. Fair value expenses fees. No filters, sales, FX or annual aggregation."),
      fx_account: z.number().optional().describe("Realised FX gain/loss account for USD paid out of the USD pool (default: auto-detect 'Kasum/kahjum valuutakursi muutustest', standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) required for monthly_eur_buys even when present in the file name. Also used for the USD pool when the statement's file name does not carry it."),
      usd_balance: z.object({ usd: z.number().nonnegative(), as_of: z.string().refine(isStrictDate, "YYYY-MM-DD") }).strict().optional()
        .describe("Only when needs_decision asks for it, to start the USD pool: USD cash plus USD savings that Lightyear shows, without unpaid interest, at the end of the day it names. MCP: from getBalances right after the last page. File: the owner states it for as_of. Passed as given, this server cannot check it."),
      own_entries: ownEntriesSchema.optional().describe("Only when needs_decision asks about entries made by hand: the owner's complete answer for each entry. Saved with the plan and not asked again."),
      source_switch_boundary_confirmed: z.boolean().optional().describe(SWITCH_CONFIRMED),
      rebind_mcp_account_id: z.literal(true).optional().describe("MCP only, owner-approved. Lightyear changed the listAccounts id: replace the id bound to lightyear_account and broker account (else mcp_account_id_mismatch). Start the period after the last MCP booking."),
      dry_run: z.boolean().optional().describe("Preview without creating entries (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Trades" },
    async ({ file_path, file_ref, capital_gains_file, capital_gains_file_ref, capital_gains_method, capital_gains_method_change, earlier_gains_method, investment_account, investment_dimension_id, broker_account, broker_dimension_id, gain_loss_account, loss_account, fee_account, skip_tickers, fx_account, lightyear_account, monthly_eur_buys, reporting_method, monthly_register, cost_basis: cost_basis_argument, monthly_mixed, mcp_activity, usd_balance, own_entries, source_switch_boundary_confirmed, rebind_mcp_account_id, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const skipInput = skip_tickers?.trim() || [...KNOWN_CASH_EQUIVALENT_TICKERS].join(",");
      const skipSet = skipInput.toLowerCase() === "none"
        ? new Set<string>()
        : new Set(skipInput.split(",").map(t => t.trim()).filter(Boolean));

      const statementSource = fileInputSource(file_path, file_ref);
      const hasGainsFile = Boolean(capital_gains_file || capital_gains_file_ref);
      const { activity, input: activityInput, failure } = await readMcp(mcp_activity);
      const mcpPerTrade = mcp_activity !== undefined && monthly_mixed === undefined;
      const broker: BrokerTarget & { broker_account: number } = { broker_account, ...(broker_dimension_id !== undefined ? { broker_dimension_id } : {}), ...(own_entries ? { own_entries } : {}),
        accounts: [investment_account, gain_loss_account, loss_account, fee_account, fx_account], ...(rebind_mcp_account_id && activity ? { rebind: activity.evidence.account_digest } : {}) };
      /** Month form: an order filled before the month but settled in it is not in this month's rows. It must be booked in its own month: a text refuses, a list only names. */
      const lateOrders = async (reading: LightyearActivity, days: DayRule, journals: readonly Journal[]): Promise<string | string[]> => {
        const orders = reading.window ? [] : reading.earlyOrders.filter(order => !skipSet.has(order.ticker));
        if (!orders.length) return [];
        const month = reading.period.from.slice(0, 7), monthRef = (date: string) => `LY:MONTH:${lightyear_account!.toUpperCase()}:${date.slice(0, 7)}`;
        const outcomes = await days.outcomes(), left = orders.filter(order => !["booked", "none"].includes(outcomes.of(order.reference).state))
          .map(order => ({ ...order, name: `${order.reference} ${order.side} ${order.ticker} filled ${order.date} (UTC)` }));
        // On a day that this source may not book it is only named, unless opening lots must carry it.
        const missing = left.filter(order => cost_basis_argument || outcomes.of(order.reference).state === "open"), named = listHeld(left, outcomes);
        if (!missing.length) return named;
        return `${missing.map(order => order.name).join("; ")}: filled before ${month} but settled in it, and no entry of its own month clearly books it. ` +
          (named.length ? `${named.join(" ")} If that month is one journal, book the fill by hand with document_number LY: followed by its reference. Then book ${month}.`
            : missing.some(order => journals.some(journal => !journal.is_deleted && String(journal.document_number ?? "").trim() === monthRef(order.date)))
            ? `Its month was booked as one journal from Lightyear MCP activity read before this fill settled, so that journal does not include it, and this ${monthly_mixed ? "MCP draft" : "booking"} leaves out fills before ${month}. Reconcile the fill with the owner and book it by hand, then book ${month}.`
            : `Book it first (per trade from a window that includes its fill day), then book ${month}.`);
      };
      if (mcp_activity !== undefined && (!activity || !activity.reconciled || !lightyear_account ||
          [file_path,file_ref,capital_gains_file,capital_gains_file_ref].some(x => x !== undefined) || (mcpPerTrade
            ? !activity.evidence.current_coverage || monthly_eur_buys !== undefined || monthly_register !== undefined
            : !activity.evidence.eligible_for_mixed_draft || (!cost_basis_argument && activity.evidence.trade_count > 0) || !("month" in activity.evidence) || monthly_mixed!.month !== activity.evidence.month))) {
        // A month without trades of its own can still show a fill of an earlier month that nobody has booked.
        const notes: string[] = [];
        if (activity?.reconciled && activity.evidence.current_coverage && lightyear_account && monthly_mixed) {
          const account = lightyear_account.toUpperCase(), journals = await api.journals.listAll();
          const late = await lateOrders(activity, daysOf(account, broker, "mcp", journals, activity), journals);
          if (typeof late === "string") return planErrorResult("lightyear_booking_frequency_mismatch", late);
          const early = await unbookedEarly(activity, account, row => ["Buy", "Sell", "Conversion"].includes(row.type) && !skipSet.has(row.ticker), broker, notes);
          if (early) return planErrorResult("lightyear_activity_review", early);
          notes.push(...late);
        }
        return planErrorResult("lightyear_activity_review", notes.map(note => `${note} `).join("") + (failure ? `${failure.code}: ${failure.reason} ` : "") + (mcpPerTrade
          ? "For per-trade entries from MCP pass reconciled pages read through today UTC (booked_through = today), a closed month or a from/through window ending yesterday at the latest, and lightyear_account. Omit files, monthly_eur_buys and monthly_register. "
          : "For a fileless trade draft verify the full month, account, opening lots and FX matches. Omit files. ") + (activity && !mcpPerTrade ? activity.evidence.note + " " : "") + activityHelp);
      }
      if (mcpPerTrade && cost_basis_argument && activity!.perTradeHeld.length) {
        const first = activity!.perTradeHeld.map(row => parseLightyearDate(row.date)).sort()[0]!;
        return planErrorResult("lightyear_cost_basis_review", `A held movement in this period would change the closing positions or the kept USD. End the period on ${dayBefore(first)}, or try again later. Held: ` +
          activity!.perTradeHeld.map(row => `${row.date} ${row.type} ${row.ticker} ${row.ccy}: ${row.reason}`).join("; "));
      }
      let cost_basis: CostBasisInput | undefined;
      const { opening_from_history, ...typedOpening }: Partial<z.infer<typeof costBasisArgument>> = cost_basis_argument ?? {};
      if (opening_from_history) {
        if (!activity || !activityInput || !reporting_method || typedOpening.lots) {
          return planErrorResult("lightyear_cost_basis_review", "opening_from_history needs mcp_activity read from the beginning, an explicit reporting_method and no lots.");
        }
        try {
          const { method, as_of, reconciliation_id } = typedOpening as CostBasisInput;
          if (as_of !== dayBefore(activity.period.from)) throw new CostBasisError(`as_of must be ${dayBefore(activity.period.from)}, the day before the period.`);
          const { confirmed_opening, ...splits } = opening_from_history;
          const opening = await openingFromHistory(wholeHistory(activity, activityInput, as_of), activity.rows, { ...splits, method, reporting_method }, deps.ecb);
          // The owner confirmed these holdings for this company, account, day and method, and for these accounts in the books.
          const inBooks = {
            investment_account, investment_dimension_id: await resolvedDimension(api, investment_account, investment_dimension_id),
            broker_account, broker_dimension_id: await resolvedDimension(api, broker_account, broker_dimension_id),
          };
          const named = (account: number, dimension: number | null) => account + (dimension === null ? "" : ` (dimension ${dimension})`);
          const opening_confirmation = sha256(stripUndefinedDeep([String(api.journals.connectionFingerprint), lightyear_account!.toUpperCase(), activity.period.account_digest,
            as_of, method, reporting_method, reconciliation_id, splits, opening.opening_sha256, inBooks]));
          if (confirmed_opening !== opening_confirmation) {
            return { content: [{ type: "text", text: toMcpJson({
              status: "opening_confirmation_required", mutation_occurred: false, method, as_of, reconciliation_id,
              opening_confirmation, holdings: opening.holdings.map(holding => ({ ...holding, ticker: wrapUntrustedOcr(holding.ticker) ?? "" })), total_carrying_eur: opening.total_carrying_eur,
              ...splits, ...inBooks,
              ...(confirmed_opening ? { warning: "The holdings, or what they are used for, are not what was confirmed before." } : {}),
              next_action: `Show the owner these holdings at the end of ${as_of}. Compare the quantities with Lightyear and the total with investment account ${named(investment_account, inBooks.investment_dimension_id)} in the books (compute_account_balance, date_to ${as_of}). ` +
                `Purchases and sales will go through broker account ${named(broker_account, inBooks.broker_dimension_id)}. ` +
                "They can differ if earlier trades were booked in another way (other fee treatment, other exchange rates, a revaluation): then use the books' values as lots. " +
                "When the owner confirms, repeat this call with opening_from_history.confirmed_opening = opening_confirmation. Nothing is booked yet.",
            }) }] };
          }
          cost_basis = { ...typedOpening, lots: opening.lots, balances_and_fees_reconciled: true } as CostBasisInput;
        } catch (error) {
          if (error instanceof CostBasisError) return planErrorResult("lightyear_cost_basis_review", error.message);
          throw error;
        }
      } else if (cost_basis_argument) cost_basis = cost_basis_argument as CostBasisInput;
      const gainsSource = hasGainsFile ? fileInputSource(capital_gains_file, capital_gains_file_ref) : null;
      if (cost_basis !== undefined && (!reporting_method || hasGainsFile || skip_tickers !== undefined || !costBasisSchema.safeParse(cost_basis).success)) {
        return planErrorResult("lightyear_cost_basis_review", "Use reconciled opening lots, a complete statement and an explicit reporting method. Omit the broker gains file and ticker filters.");
      }
      if ((!hasGainsFile && (capital_gains_method !== undefined || capital_gains_method_change !== undefined)) ||
          (capital_gains_method !== undefined && capital_gains_method !== "fifo" && capital_gains_method !== "weighted_average") ||
          (capital_gains_method_change !== undefined && !methodChangeSchema.safeParse(capital_gains_method_change).success) ||
          (earlier_gains_method !== undefined && !earlierGainsMethodSchema.safeParse(earlier_gains_method).success)) {
        return planErrorResult("lightyear_cost_method_review", "capital_gains_method and capital_gains_method_change need a gains file. earlier_gains_method needs the method and the owner's confirmation.");
      }
      if (monthly_mixed !== undefined && (!reporting_method || monthly_register !== undefined || skip_tickers !== undefined ||
          !monthlyMixedSchema.safeParse(monthly_mixed).success || (cost_basis && cost_basis.reconciliation_id !== monthly_mixed.reconciliation_id))) {
        return planErrorResult("lightyear_monthly_review", "Use a complete mixed month with one reconciliation ID and reporting method. Omit monthly_register and ticker filters.");
      }
      if ((monthly_register !== undefined && (monthly_register !== true || !reporting_method)) ||
          (reporting_method !== undefined && !["efs_micro_abridged_cost", "efs_fair_value"].includes(reporting_method)) ||
          (monthly_eur_buys !== undefined && reporting_method !== undefined)) {
        return planErrorResult("lightyear_monthly_review", "For monthly_register, supply an explicit reporting_method. Use monthly_eur_buys separately with its own method.");
      }
      if (monthly_eur_buys !== undefined && (skip_tickers !== undefined || hasGainsFile)) {
        return planErrorResult("lightyear_monthly_review", "Monthly purchases require an unfiltered statement without skip_tickers or a gains file.");
      }
      const normalizedArgs = stripUndefinedDeep({
        ...(activity ? { mcp_activity: activity.evidence } : {}),
        monthly_eur_buys,
        monthly_mixed,
        cost_basis,
        monthly_register,
        reporting_method,
        investment_account,
        investment_dimension_id,
        broker_account,
        broker_dimension_id,
        gain_loss_account,
        loss_account,
        fee_account,
        skip_tickers: [...skipSet].sort().join(","),
        has_capital_gains_file: hasGainsFile,
        capital_gains_method,
        capital_gains_method_change,
        earlier_gains_method,
        fx_account,
        lightyear_account: lightyear_account?.toUpperCase(),
        usd_balance,
        own_entries,
        source_switch_boundary_confirmed,
        rebind_mcp_account_id,
      }) as PlanRecord;
      if (rebind_mcp_account_id !== undefined && !activity) {
        return planErrorResult("lightyear_activity_review", "rebind_mcp_account_id applies only with mcp_activity.");
      }
      /** MCP references derive from account_id: bind it to the Lightyear account and broker target. Saved only with the first write. */
      const bindAccount = activity && await mcpAccountBinder(api, { lightyear_account: lightyear_account!.toUpperCase(), broker_account, broker_dimension_id }, activity.evidence.account_digest, rebind_mcp_account_id === true,
        reboundDay(lightyear_account!.toUpperCase(), broker, rebind_mcp_account_id ? await api.journals.listAll() : [], savedHistory()));
      const accountBindingIssue = () => {
        const issue = bindAccount?.(false);
        return issue && planErrorResult(issue.code, issue.message);
      };
      // Resolve and validate accounts up front — the same gate on both paths.
      const accounts = await api.readonly.getAccounts();
      const gainAccount = resolveSecuritiesIncomeAccount(accounts, gain_loss_account);
      const lossAccount = resolveSecuritiesExpenseAccount(accounts, loss_account);
      const feeAccount = resolveSecuritiesExpenseAccount(accounts, fee_account);
      const fxAccount = resolveFxAccount(accounts, fx_account);
      const accountErrors = validateAccounts(accounts, [
        { id: investment_account, label: "Investment account", rejectEquity: true },
        { id: broker_account, label: "Broker account", rejectEquity: true },
        { id: feeAccount, label: "Fee account", rejectEquity: true },
        { id: gainAccount, label: "Gain account", rejectEquity: true },
        { id: lossAccount, label: "Loss account", rejectEquity: true },
      ]);
      if (investment_account === broker_account ||
          [feeAccount, gainAccount, lossAccount, fxAccount].some(id => id === investment_account || id === broker_account)) {
        accountErrors.push("Choose separate investment and broker cash accounts. Neither may be used for income, loss or fees.");
      }
      if (accountErrors.length > 0) {
        return toolError({
          error: "Account validation failed",
          details: accountErrors,
          hint: "Use list_accounts to find correct account numbers.",
        });
      }

      const monthlyMode = monthly_mixed !== undefined || monthly_eur_buys !== undefined;
      /** The recorded booking frequency, and one frequency in a month. */
      const frequencyCheck = async (projection: TradesProjection, guard: BookingGuard, key: PoolKey | null, days: DayRule) => {
        const frequencyAccount = key?.lightyear_account ?? lightyear_account?.toUpperCase();
        const target = { broker_account, ...(broker_dimension_id !== undefined ? { broker_dimension_id } : {}) };
        let history: LightyearBookingFrequencyEntry[] = [];
        if (frequencyAccount) {
          try { history = frequencyStore.history(frequencyAccount); }
          catch (error) { return planErrorResult("lightyear_booking_frequency_unreadable", error instanceof Error ? error.message : String(error)); }
        }
        if (!monthlyMode) {
          const holds = new Map<string, { message: string; ids: number[] }>();
          for (const command of projection.commands) {
            const month = command.date.slice(0, 7), ids = await days.monthly(command.date);
            if (ids.length) holds.set(command.reference, { ids, message:
              `The month ${month} already has a monthly Lightyear journal for this account (${ids.join(", ")}). Finish a month with one frequency; do not add individual entries to it.` });
            // A fill dated before the window settled after the previous window
            // was read. In a month recorded as monthly it is held, not refused.
            else if (activity?.window && (command.tradeType === "Buy" || command.tradeType === "Sell") && command.date < activity.period.from &&
                effectiveLightyearBookingFrequency(history, month)?.frequency === "monthly") {
              holds.set(command.reference, { ids: [], message:
                `Filled on ${command.date} (UTC), before this window, and settled after the previous read. ${month} is booked as one monthly journal: check that this trade is in it. Not booked individually.` });
            }
          }
          holdTradeCommands(projection, holds);
        }
        const months = projection.commands.map(command => command.date.slice(0, 7));
        if (!frequencyAccount && months.length) {
          // Without the account (a renamed CSV, no lightyear_account) the recorded
          // frequency cannot be checked: refuse when any account has one for these months.
          let recorded: LightyearBookingFrequencyEntry[];
          try { recorded = frequencyStore.history(); }
          catch (error) { return planErrorResult("lightyear_booking_frequency_unreadable", error instanceof Error ? error.message : String(error)); }
          const accounts = [...new Set(recorded.map(entry => entry.lightyear_account))].filter(account =>
            months.some(month => effectiveLightyearBookingFrequency(recorded.filter(entry => entry.lightyear_account === account), month)));
          if (accounts.length) return planErrorResult("lightyear_booking_frequency_mismatch",
            `A Lightyear booking frequency is recorded for ${accounts.join(", ")} in ${[...new Set(months)].sort().join(", ")}, but this statement does not name its Lightyear account. Pass lightyear_account (or use the original AccountStatement-LY-<ACCOUNT>-… file name) so the recorded frequency can be checked. Nothing is booked.`);
        }
        if (frequencyAccount) {
          const mismatch = bookingFrequencyMismatch(history, frequencyAccount, months, monthlyMode ? "monthly" : "per_trade");
          if (mismatch) return planErrorResult("lightyear_booking_frequency_mismatch", mismatch);
          projection.bookingFrequency = bookingFrequencyView(history, frequencyAccount, months);
        }
        if (monthlyMode && months.length) {
          const month = monthly_mixed?.month ?? months[0]!;
          if (frequencyAccount) {
            // Finish a partially booked month with its old frequency: never add
            // a monthly journal on top of individual entries of the same month.
            const found = await frequencyJournals({ api, journals: guard.journals, lightyearAccount: frequencyAccount,
              target, fromMonth: month, throughMonth: month });
            const ids = [...(found.per_trade.get(month) ?? []), ...found.unverified];
            if (ids.length) return planErrorResult("lightyear_booking_frequency_mismatch",
              `${month} already has individual Lightyear entries for this broker account (${ids.join(", ")}${found.unverified.length ? "; some could not be read" : ""}). Finish this month with one journal per trade; a monthly journal can start from the next full month.`);
          }
        }
        return undefined;
      };

      const buildTradesProjection = async (bindings: readonly unknown[] = [], frozen?: FrozenFxOutcomes, inLock = false): Promise<{
        register?: MonthlyRegister;
        inspection?: LightyearTradesPayload;
        guard: BookingGuard;
        projection: TradesProjection;
        decision?: MethodDecision;
        sourceIdentities: PlanRecord[];
        sourceSnapshots: FileInputSnapshot[];
        sourcePaths: PlanData[];
        fxOutcomes: FrozenFxOutcomes;
        poolKey: PoolKey | null;
      } | { error: ReturnType<typeof toolError> }> => {
        const statementSnapshot = activity ? undefined : await readCsvSnapshot(statementSource, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, bindings[0]);
        const sourcePaths: PlanData[] = statementSnapshot ? [planBoundFileReference(statementSource, statementSnapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement)] : [];
        // With cost_basis, rows filled before the window (settled after the
        // previous read) are outside the opening lots' period: a trade not
        // booked yet refuses the plan. Once every earlier trade is booked (per
        // trade, from the CSV or inside a live monthly journal), every row
        // dated before the window is left out: income, cash-fund sweeps and the
        // conversions of those trades (a conversion pairs only on its trade's
        // day). Journals are read here, after execute dropped the list cache.
        const notes: string[] = [];
        const uncovered = activity && await uncoveredEarly(activity, lightyear_account!.toUpperCase(), broker, row => (row.type === "Buy" || row.type === "Sell") && !skipSet.has(row.ticker));
        if (uncovered) return { error: uncovered };
        if (activity?.earlyOrders.length) {
          const journals = await api.journals.listAll();
          const late = await lateOrders(activity, daysOf(lightyear_account!.toUpperCase(), broker, "mcp", journals, activity), journals);
          if (typeof late === "string") return { error: planErrorResult("lightyear_booking_frequency_mismatch", late) };
          notes.push(...late);
        }
        let perTradeRows = activity?.perTradeRows;
        if (mcpPerTrade && cost_basis && perTradeRows!.some(row => parseLightyearDate(row.date) < activity!.period.from)) {
          const from = activity!.period.from;
          const outcomes = await daysOf(lightyear_account!.toUpperCase(), broker, "mcp", await api.journals.listAll(), activity!).outcomes();
          const early = perTradeRows!.filter(row => parseLightyearDate(row.date) < from && (row.type === "Buy" || row.type === "Sell") && !skipSet.has(row.ticker) && !["booked", "none"].includes(outcomes.of(row.reference).state))
            .map(row => ({ ...row, name: `${row.reference} (${parseLightyearDate(row.date)} ${row.type} ${row.ticker})` }));
          if (early.length) {
            return { error: planErrorResult("lightyear_cost_basis_review", `${early.length} trade(s) filled before ${from} settled inside this window (${
              early.map(row => row.name).join("; ")}) and are not booked yet. Opening lots as of the day before the window do not cover them, so nothing is booked. ${listHeld(early, outcomes).join(" ") || "Book them with a window and opening lots that include their fill day."}`) };
          }
          perTradeRows = afterOpening(perTradeRows!, from);
        }
        const path = statementSnapshot?.canonicalPath();
        const account = lightyearAccountFromFileName(path ?? file_path) ?? lightyear_account?.toUpperCase();
        const source = activity ? (mcpPerTrade ? perTradeRows! : activity.rows) : parseAccountStatement(statementSnapshot!.text());
        const whole = asBooked(source, account);
        const keyResolution = resolveLightyearPoolKey(api, statementSnapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) {
          return { error: toolError({ error: keyResolution.error, category: "invalid_arguments", retry: "never", mutation_occurred: false }) };
        }
        const period = activity?.period ?? statementPeriodFromFileName(path ?? file_path);
        let rows = whole;
        if (!activity && cost_basis && !monthlyMode && whole.some(row => parseLightyearDate(row.date) <= cost_basis!.as_of)) {
          // A file that starts before the opening lots, for example after a change of source. What it shows before them must be booked.
          const outcomes = await daysOf(account, broker, "csv", await api.journals.listAll(), whole).outcomes();
          const early = whole.filter(row => parseLightyearDate(row.date) <= cost_basis!.as_of && (row.type === "Buy" || row.type === "Sell") && !skipSet.has(row.ticker) && !["booked", "none"].includes(outcomes.of(row.reference).state))
            .map(row => ({ ...row, name: `${wrapUntrustedOcr(row.reference)} (${parseLightyearDate(row.date)} ${row.type} ${wrapUntrustedOcr(row.ticker)})` }));
          if (early.length) {
            return { error: planErrorResult("lightyear_cost_basis_review", `${early.length} trade(s) of this file are dated up to ${cost_basis.as_of}, the day of the opening lots, and are not booked: ${early.slice(0, 10).map(row => row.name).join("; ")}. The lots do not cover them, so nothing is booked. ${listHeld(early, outcomes).join(" ") || "Book them first, with opening lots from before them."} Once they are in the books, the opening lots must include them (cost_basis.adjustment_id).`) };
          }
          rows = afterOpening(whole, dayAfter(cost_basis.as_of));
        }
        const deleted = await releaseDeletedMonths({ lightyear_account: account, period: period && { from: period.from, to: period.to }, references: new Set(rows.map(row => row.reference)), reconciled: cost_basis?.adjustment_id !== undefined },
          usdPoolStore, () => api.journals.listAll(), id => api.journals.get(id));
        if (deleted.hold) return { error: planErrorResult("lightyear_trade_history_review", deleted.hold) };
        notes.push(...deleted.notes);
        const start = keyResolution.key ? poolStart({ key: keyResolution.key, rows: whole, activity, period, target: broker, ...(usd_balance ? { balance: { usd_cents: Math.round(usd_balance.usd * 100), as_of: usd_balance.as_of } } : {}) }) : undefined;
        if (activity) {
          // A pool that is about to start would take the USD of such an income into its starting balance, and then it could only be booked by hand.
          const isStarting = keyResolution.key !== null && !poolRecordsFor(usdPoolStore.read() ?? [], keyResolution.key).opening;
          const early = await unbookedEarly(activity, account, row => (["Buy", "Sell", "Conversion"].includes(row.type) || (isStarting && normalizedCurrency(row.ccy) !== "EUR")) && !skipSet.has(row.ticker), broker, notes);
          if (early) return { error: planErrorResult("lightyear_activity_review", early) };
        }
        const digest = activity?.evidence.activity_sha256 ?? statementSnapshot!.identity.digest_sha256;
        const monthly = monthly_eur_buys === undefined ? undefined : monthlySummary(
          monthly_eur_buys, lightyear_account, path, digest, rows,
        );
        if (typeof monthly === "string") return { error: planErrorResult("lightyear_monthly_review", monthly) };
        const sourceSnapshots: FileInputSnapshot[] = statementSnapshot ? [statementSnapshot] : [];
        let gainsRows: CapitalGainsRow[] | null = null;
        let gainsMethod: CostMethod | undefined;
        let methodQuestion: (() => ReturnType<typeof planErrorResult>) | undefined;
        if (gainsSource) {
          const gainsSnapshot = await readCsvSnapshot(gainsSource, FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext, bindings[1]);
          if (gainsAccountConflict(gainsSnapshot.canonicalPath() ?? capital_gains_file, keyResolution.key?.lightyear_account)) {
            return { error: toolError({ error: "The capital gains file names another Lightyear account. Select the matching export.", category: "invalid_arguments", retry: "never", mutation_occurred: false }) };
          }
          const named = gainsMethodFromFileName(gainsSnapshot.canonicalPath() ?? capital_gains_file);
          gainsMethod = capital_gains_method ?? named ?? undefined;
          methodQuestion = () => planErrorResult("lightyear_cost_method_review", "The gains file's name does not show its cost method (Lightyear ends it with FIFO or AVERAGE_COST), and neither does its content. " +
              "Ask the user which method was chosen when exporting it, and pass the answer in capital_gains_method. Never guess it.");
          if (!gainsMethod && capital_gains_method_change) return { error: methodQuestion() };
          if (named && named !== gainsMethod) {
            return { error: planErrorResult("lightyear_cost_method_review", `The gains file's name says ${COST_METHOD_NAMES[named]}, but capital_gains_method says ${COST_METHOD_NAMES[gainsMethod!]}. Check which report it is.`) };
          }
          sourcePaths.push(planBoundFileReference(gainsSource, gainsSnapshot, FILE_REFERENCE_OPERATIONS.lightyearGains));
          gainsRows = parseCapitalGains(gainsSnapshot.text());
          sourceSnapshots.push(gainsSnapshot);
        }
        const unknownTypes = activity ? undefined : unknownTypesWarning(rows);
        const { projection, fxOutcomes, guard } = await planLightyearTrades({
          api, store: usdPoolStore, verifyMixedHistory, rows, gainsRows, gains_method: gainsMethod, reporting_method, cost_basis, skipSet, poolKey: keyResolution.key,
          period: rows !== whole && period ? { ...period, from: dayAfter(cost_basis!.as_of) } : period, frozen, ecb: deps.ecb, inLock,
          ...(activity ? { reading: wholeReading(activity, account) } : rows !== whole ? { reading: { rows: whole, period } } : {}),
          ...(start ? { poolOpening: start } : {}),
          days: journals => daysOf(account, broker, activity ? "mcp" : "csv", journals, activity ?? whole),
          begin: async days => { notes.push(...await sourceSwitch("trade", days, source_switch_boundary_confirmed, activity ?? { rows: whole, period })); },
          // A monthly journal is refused as a whole below.
          wholeMonth: monthlyMode,
          accounts: { investment_account, investment_dimension_id, broker_account, broker_dimension_id, gainAccount, lossAccount, feeAccount, fxAccount },
        });
        if (projection.gainsMethodMissing) return { error: methodQuestion!() };
        const days = daysOf(account, broker, activity ? "mcp" : "csv", guard.journals, activity ?? whole);
        projection.warnings.push(...notes);
        if (unknownTypes) projection.warnings.push(unknownTypes);
        if (monthlyMode) {
          // One journal covers the whole month, so no day of it may belong to the other source.
          const month = monthly_mixed?.month ?? monthly_eur_buys?.month;
          for (let day = `${month}-01`; day <= monthEnd(month!); day = dayAfter(day)) {
            const issue = await days.closed(day);
            if (issue) return { error: planErrorResult("lightyear_booking_frequency_mismatch", `${month} cannot be booked as one journal from this source. ${issue.message} Book the days of ${month} that this source may book with one journal per trade.`) };
          }
          const issue = await frequencyCheck(projection, guard, keyResolution.key, days);
          if (issue) return { error: issue };
        }
        const error = await reservationFailure(api, projection, isDryRun);
        if (error) return { error };
        const verified = await transitionEvidence(guard.journals, monthly, id => api.journals.get(id), !!(monthly_mixed || cost_basis || monthly));
        const evidence = verified && await withDeletedJournals(verified, usdPoolStore, id => api.journals.get(id));
        if (!evidence) return { error: planErrorResult("lightyear_monthly_review", "Could not verify earlier orders. Check the original journals before switching.") };
        if (monthly) {
          if (monthly.transition) monthly.prior_orders_sha256 = priorOrdersDigest(evidence, monthly.transition.through);
          const issue = groupMonthlyBuys(projection, monthly);
          if (issue) return { error: planErrorResult("lightyear_monthly_review", issue) };
          if (isDryRun && guard.journals.some(j => !j.is_deleted && j.document_number === monthly.document_number)) {
            const postingErrors = await validateProjectedPostings(api, accounts, projection.commands);
            if (postingErrors.length) return { error: toolError({ error: "Account validation failed", details: postingErrors }) };
            const inspected = await inspectMonthlyDuplicate(api, projection.commands[0]!);
            if (!inspected) return { error: planErrorResult("lightyear_monthly_review",
              "The existing monthly journal or history does not prove the same ID, statement and EUR postings. Reconcile manually. Do not retry or confirm.") };
            const inspection = renderTradesPayload({ mode: "DRY_RUN", projection });
            inspection.created = inspection.new_entries = 0;
            inspection.duplicates_skipped = 1;
            inspection.results = [{ ...inspection.results[0]!, status: "duplicate", journal_id: inspected.id }];
            inspection.monthly_summary!.journal_id = inspected.id;
            if (!inspected.registered) inspection.pending_duplicate_journal_ids = [inspected.id];
            inspection.note = "Inspection only. The original monthly journal matches the statement and approved postings. Archive the summary. Any confirmation requires separate owner approval.";
            return { inspection, projection, guard, sourceIdentities: sourceSnapshots.map(sourceIdentityRecord), sourceSnapshots, sourcePaths, fxOutcomes, poolKey: keyResolution.key };
          }
          const held = await reservationFailure(api, projection, isDryRun);
          if (held) return { error: held };
        }
        if (monthly_mixed) {
          const errors = [...fxAccountErrors(projection), ...await validateProjectedPostings(api, accounts, projection.commands)];
          if (errors.length) return { error: toolError({ error: "Account validation failed", details: errors }) };
          const issue = groupMonthlyMixed(projection, monthly_mixed, lightyear_account, path, digest, rows, reporting_method!, activity?.period);
          if (issue) return { error: planErrorResult("lightyear_monthly_review", issue) };
          const held = await reservationFailure(api, projection, isDryRun);
          if (held) return { error: held };
        }
        const postingErrors = [...fxAccountErrors(projection), ...await validateProjectedPostings(api, accounts, projection.commands)];
        if (postingErrors.length > 0) return { error: toolError({ error: "Account validation failed", details: postingErrors }) };
        // Dimension validation can autofill a unique dimension. Bind the actual
        // posting target, not just the optional argument supplied by the host.
        const investment = projection.commands.flatMap(command => command.postings)
          .find(posting => posting.accounts_id === investment_account);
        bindPriorHistory(projection.commands, evidence, projection.cost_basis, keyResolution.key?.lightyear_account,
          investment_account, investment?.accounts_dimensions_id ?? investment_dimension_id);
        // A duplicate-only preview skips pool valuation. Resolve a pending trade
        // before the method check would reject its as-yet unbound journal.
        const key = keyResolution.key;
        if (isDryRun && key && projection.duplicates.length) {
          const candidates = new Map<string, Journal>();
          try {
            tradeHistory.reset();
            const history = tradeHistory.read() ?? [];
            const pending = new Set(history.filter(row => row.journal_id === null).map(row => row.reference));
            // Trade readback may have saved an ID before the pool commit.
            usdPoolStore.reset();
            const intents = poolRecordsFor(usdPoolStore.read() ?? [], key).intents;
            const bound = new Set(history.map(row => row.reference));
            for (const event of intents) if (bound.has(event.ref) && !event.mixed_title) pending.add(event.ref);
            for (const { reference, date } of projection.duplicates) {
              if (!pending.has(reference)) continue;
              const number = "LY:" + reference;
              const matches = matchJournalsByRef(evidence, [{ reference, date }]);
              if (matches.length > 1) return { error: planErrorResult("lightyear_trade_history_review",
                poolCandidateGuidance(matches.map(match => match.journal.id))) };
              const candidate = matches[0]?.journal;
              if (candidate?.document_number?.trim() === number) candidates.set(number, candidate);
            }
            if (candidates.size) {
              const recovered = await withUsdPoolLock(key, usdPoolStore, () =>
                recoverPoolRecords(api, usdPoolStore, key, candidates, toPoolStatementRows(rows)));
              if (!recovered.ok) return { error: planErrorResult("lightyear_trade_history_review", recovered.detail ?? USD_POOL_REVIEW_MESSAGES[recovered.code]) };
            }
          } catch (error) {
            if (error instanceof LockBusyError) return previewLockFailure(error);
            return { error: planErrorResult("lightyear_trade_history_review", USD_POOL_REVIEW_MESSAGES.usd_pool_unavailable) };
          }
        }
        // A per-trade journal deleted in e-arveldaja must not block its order forever.
        projection.warnings.push(...await releaseDeletedTradeClaims(projection.commands, usdPoolStore, id => api.journals.get(id)));
        const change = cost_basis?.method_change ?? capital_gains_method_change;
        const basis = cost_basis ?? (gainsMethod && period ? { method: gainsMethod, as_of: dayBefore(period.from) } : undefined);
        if (change && !basis) return { error: planErrorResult("lightyear_cost_method_review", "Use the original account statement with its dates in the file name, starting on the first day of the financial year.") };
        const decision: MethodDecision = {
          ...(earlier_gains_method ? { stated: earlier_gains_method.method } : {}),
          ...(change && basis ? { change: { method: basis.method, from: dayAfter(basis.as_of), confirmed: change } } : {}),
        };
        const hold = tradeHistoryHold(projection.commands, evidence, usdPoolStore, { duplicates: projection.duplicates, reporting_method, decision });
        if (hold) return { error: planErrorResult("lightyear_trade_history_review", hold) };
        const method = planCostMethod(projection.commands, evidence, usdPoolStore, decision);
        if ("hold" in method) return { error: planErrorResult("lightyear_trade_history_review", method.hold) };
        if (method.periods.length) projection.costMethod = method;
        if (earlier_gains_method) projection.methodStatement = `the company has used ${COST_METHOD_NAMES[earlier_gains_method.method]} until now. No journal changes.` +
          (method.unfinished ? ` The books have no journal for the unfinished ${method.unfinished.map(ref => sandboxExternalText("LY:" + ref)).join(", ")}, so it counts as never created. Check that before approval.` : "");
        if (gainsMethod) {
          try { projection.warnings.push(...duplicateMethodWarnings(projection.duplicates, evidence, usdPoolStore, gainsMethod)); }
          catch { projection.warnings.push("The cost method of the already booked sales could not be compared with this gains file."); }
        }
        if (change && basis) {
          const review = await reviewMethodChange(api, basis, change, keyResolution.key?.lightyear_account ?? lightyear_account?.toUpperCase(), !isDryRun);
          if (typeof review === "string") return { error: planErrorResult("lightyear_cost_method_review", review) };
          projection.methodChange = review;
        }
        const moved = await movedYearStart(api, projection.costMethod, projection.methodChange, !isDryRun);
        if (moved) return { error: planErrorResult("lightyear_cost_method_review", moved) };
        if (!monthlyMode) {
          for (const { row } of projection.planned.flatMap(entry => entry.kind === "result" && entry.row.status === "duplicate" ? [entry] : [])) projection.duplicates.push({ reference: row.reference, ticker: row.ticker, date: row.date });
          const issue = await frequencyCheck(projection, guard, keyResolution.key, days);
          if (issue) return { error: issue };
        }
        if (mcpPerTrade) {
          projection.mcpHeld = activity!.perTradeHeld;
          if (projection.planned.some(row => row.kind === "result" && row.row.type === "Sell" && row.row.status === "skipped") && !cost_basis) {
            projection.warnings.push("Lightyear MCP activity has no capital gains report. To book sales from MCP, reconcile the opening holdings once (cost_basis as of the day before the window) or use the Account Statement CSV route with its capital gains file.");
          }
        }
        const register = monthly_register && reporting_method ? buildMonthlyRegister(
          projection, rows, skipSet, digest, reporting_method, period,
        ) : undefined;
        if (typeof register === "string") return { error: planErrorResult("lightyear_monthly_review", register) };
        return { register, projection, decision, guard, sourceIdentities: sourceSnapshots.map(sourceIdentityRecord), sourceSnapshots, sourcePaths, fxOutcomes, poolKey: keyResolution.key };
      };

      const fingerprint = (projection: TradesProjection, register?: MonthlyRegister) => tradesFingerprint(
        projection, { ...normalizedArgs, ...(register ? { register_sha256: registerDigest(register) } : {}), ...reviewedAnswers(projection) },
      );
      const fxAccountErrors = (projection: TradesProjection): string[] =>
        projection.commands.some(command => command.pool !== undefined)
          ? validateAccounts(accounts, [{ id: fxAccount, label: "FX account", rejectEquity: true }])
          : [];

      if (isDryRun) {
        const bindingIssue = accountBindingIssue();
        if (bindingIssue) return bindingIssue;
        const built = await buildTradesProjection().catch(error => error instanceof CostBasisError
          ? { error: planErrorResult(error instanceof OwnerStop ? error.code : "lightyear_cost_basis_review", error.message) } : previewLockFailure(error));
        if ("error" in built) return built.error;
        if (built.inspection) return { content: [{ type: "text", text: toMcpJson(built.inspection) }] };
        const { register, projection, sourceIdentities, sourcePaths } = built;
        const logsPool = projection.commands.some(command => command.poolEvent !== undefined || command.mixed?.events.length);
        const pendingDuplicates = await loadPendingDuplicateJournals(api, built.guard.journals, projection.duplicates, usdPoolStore, { key: built.poolKey }).catch(previewLockFailure);
        if ("error" in pendingDuplicates) return pendingDuplicates.error;
        const input = buildLightyearExecutionPlanInput({
          normalizedArgs,
          sourceIdentities,
          privateExtras: {
            source_paths: sourcePaths,
            ...(Object.keys(built.fxOutcomes).length > 0 ? { fx_outcomes: built.fxOutcomes as unknown as PlanData } : {}),
            ...(logsPool && built.poolKey !== null ? { usd_pool: { pool_key: built.poolKey as unknown as PlanData } } : {}),
          },
          liveSnapshot: { accounts: projection.accounts },
          reviewCommands: tradesReviewCommands(projection),
          fingerprint: fingerprint(projection, register),
          counts: {
            total_trades: projection.totalTrades,
            new_entries: projection.newEntries,
            would_create: projection.commands.length,
            duplicates_skipped: projection.duplicates.length,
          },
          totals: { command_count: projection.commands.length, ...(register ? { monthly_register: stripUndefinedDeep(register) } : {}) },
          exclusions: projection.duplicates.map(d => stripUndefinedDeep({ reference: d.reference, ticker: d.ticker, date: d.date })),
          reviews: projection.planned
            .filter((row): row is { kind: "result"; row: TradeResultRow } => row.kind === "result")
            .map(row => stripUndefinedDeep({ reference: row.row.reference, ticker: row.row.ticker, status: row.row.status, skip_reason: row.row.skip_reason })),
        });
        let planHandleIssued: string;
        try {
          planHandleIssued = runtimeSafetyContext.planStore.issue(LIGHTYEAR_TRADES_PLAN_DOMAIN, input);
        } catch (error) {
          if (!(error instanceof PlanStoreError)) throw error;
          if (error.code === "plan_data_invalid") {
            return planErrorResult(error.code, "The complete plan cannot be reviewed safely. Check the source and use a shorter period (mcp_activity from/through, or shorter original exports) that preserves the USD pool history.");
          }
          return planErrorResult(error.code, error.message);
        }
        return {
          content: [{ type: "text", text: toMcpJson(renderTradesPayload({ mode: "DRY_RUN", projection, register, reportingMethod: reporting_method, planHandle: planHandleIssued,
            pendingDuplicates,
          })) }],
        };
      }

      // EXECUTE: consume the reviewed plan, re-read every bound source immutably,
      // re-validate against the stored plan, then drive creation through the
      // shared plan tracker. A plan handle is NOT approval; gates stay in force.
      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        return planErrorResult(
          "plan_handle_required",
          "A reviewed execution-plan handle from the Lightyear trades dry run is required to create journal entries.",
        );
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_TRADES_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }

      const storedPoolKey = readStoredPoolKey(storedPlan.privatePayload);
      const executeTrades = async (inLock: boolean) => {
      api.journals.invalidateListCache();
      let projection: TradesProjection;
      let register: MonthlyRegister | undefined;
      let currentKey: PoolKey | null;
      let sourceSnapshots: FileInputSnapshot[];
      let decision: MethodDecision;
      try {
        const built = await buildTradesProjection(storedSourceBindings(storedPlan.privatePayload), readFrozenFxOutcomes(storedPlan.privatePayload), inLock);
        if ("error" in built) return built.error;
        ({ projection, register, sourceSnapshots, decision = {} } = built);
        currentKey = built.poolKey;
      } catch (error) {
        if (error instanceof CostBasisError) return planErrorResult("plan_drift", error.message);
        if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "A reviewed Lightyear source");
        throw error;
      }

      if (sourceSnapshots.length !== storedPlan.sourceIdentities.length) {
        return planErrorResult("plan_drift", "The set of Lightyear source files changed since the plan was reviewed.");
      }
      for (let i = 0; i < sourceSnapshots.length; i++) {
        const drift = lightyearSourceDrift(sourceSnapshots[i]!, storedPlan.sourceIdentities[i], "A reviewed Lightyear source");
        if (drift) return drift;
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The booking arguments changed since the plan was reviewed.");
      }
      const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
      if (typeof storedFingerprint !== "string" || storedFingerprint !== fingerprint(projection, register)) {
        return planErrorResult("plan_drift", "The reviewed Lightyear trade plan no longer matches the current ledger, source and USD pool.");
      }
      const bindingIssue = accountBindingIssue();
      if (bindingIssue) return bindingIssue;

      const unsaved = saveAnswers(projection.ownAnswers);
      if (unsaved) return unsaved;
      const guard = await BookingGuard.load(api);
      const poolNotes: string[] = [];
      if (projection.poolOpening) {
        const failed = recordCheckpoints(usdPoolStore, projection.poolOpening);
        if (failed) return failed;
      }
      const methodChange = cost_basis?.method_change ?? capital_gains_method_change;
      const execution = await executeLightyearJournalCommands<TradeCommand>({
        api, guard, history: usdPoolStore, commands: projection.commands,
        commandId: lightyearTradeCommandId,
        category: LIGHTYEAR_TRADE_CREATE_CATEGORY,
        tool: "book_lightyear_trades",
        auditDetails: command => command.auditDetails,
        ...(bindAccount ? { bindAccount } : {}),
        ...(projection.costMethod ? { costMethod: { plan: projection.costMethod, decision } } : {}),
        ...(projection.costMethod?.periods.some(period => period.from) ? { stillAllowed: async () => {
          if (await movedYearStart(api, projection.costMethod, projection.methodChange, false)) return false;
          if (!methodChange) return true;
          const { to: method, as_of } = projection.methodChange!;
          const review = await reviewMethodChange(api, { method, as_of }, methodChange, undefined, false);
          return typeof review !== "string" && canonicalPlanJson(review.financial_year) === canonicalPlanJson(projection.methodChange?.financial_year);
        } } : {}),
        ...(storedPoolKey !== null ? { pool: { key: storedPoolKey, store: usdPoolStore, eventOf: command => command.poolEvent, notes: poolNotes } } : {}),
      }).catch(error => {
        if (error instanceof CostMethodDrift) return { drift: true as const };
        throw error;
      });

      if (!execution) return consumedLockError();
      if ("drift" in execution) return planErrorResult("plan_drift", "The company's trades or financial year changed since the plan was reviewed, so the cost method was not saved. Nothing was booked. Run a fresh preview.");
      if ((projection.commands[0]?.monthly || projection.commands[0]?.mixed) && execution.executionReport.stop_reason?.code === "duplicate_appeared") {
        return planErrorResult("plan_drift", "A journal appeared under the monthly document number. No entry was created. Run a fresh preview to verify the original ID, statement and EUR postings.");
      }
      return {
        content: [{ type: "text" as const, text: toMcpJson(renderTradesPayload({
          mode: "EXECUTED", projection, register, reportingMethod: reporting_method, methodSaved: decision.saved, ...execution, usdPoolNotes: historyNotes(execution.executionReport, poolNotes),
          pendingDuplicates: await loadPendingDuplicateJournals(api, guard.journals, projection.duplicates, usdPoolStore,
            { key: currentKey, includeAll: true, executed: true }),
        })) }],
      };
      };
      // All pool-funded commands run inside one pool lock section (Codex r2 #4).
      return storedPoolKey !== null ? executeWithPoolLock(storedPoolKey, usdPoolStore, () => executeTrades(true)) : executeTrades(false);
    }
  );

  registerTool(server, "book_lightyear_distributions",
    "Create journal entries for Lightyear dividend, interest, and reward distributions, including withheld tax. DRY RUN by default. USD income is valued at the ECB reference rate of its statement day and logged in the USD pool. The rate (or the failed lookup) is bound into the reviewed plan and execute never refetches. With fx_source=\"ecb\" the same rate values other foreign income that has no conversion on the statement." + bundleRequirement,
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path, file_ref or mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Fileless income from reconciled listActivity pages read through today UTC (closed month or from/through window ending yesterday). Requires lightyear_account. USD income uses the ECB rate, as with the CSV."),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      income_account: z.number().describe("Income account for Dividend rows (dividends from directly-held shares → 8330 'Tulu aktsiatelt ja osadelt'). Fund Distribution rows use fund_distribution_account and Interest rows use interest_account."),
      interest_account: z.number().optional().describe("Account for Interest rows (default: auto-detect 'Intressitulu hoiustelt', standard 8400)."),
      fund_distribution_account: z.number().optional().describe("Account for fund Distribution rows — both Lightyear cash funds (BRICEKSP, ICSUSSDP) alike (default: auto-detect 'Tulu fondiosakute ümberhindlusest', standard 8320)."),
      reward_account: z.number().optional().describe(`Account for platform rewards/bonuses (default: auto-detect 'Muud finantstulud', standard ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT}). Rewards are broker fee/campaign income, not securities income.`),
      tax_account: z.number().optional().describe("Withheld tax receivable/expense account (for tax_amount from CSV)"),
      fee_account: z.number().optional().describe(`Platform fee expense account (default ${DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT} Muud finantskulud)`),
      fx_source: z.enum(["statement", "ecb"]).optional().describe("Rate source for income in a currency other than EUR and USD: \"statement\" (default) needs its Lightyear conversion; \"ecb\" values income without a conversion at the ECB rate of its statement day, as USD always is (weekend/holiday: last earlier published rate). Today's rate is never final."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) for the USD pool when the statement's file name does not carry it."),
      own_entries: ownEntriesSchema.optional().describe("Only when needs_decision asks about entries made by hand: the owner's complete answer for each entry. Saved with the plan and not asked again."),
      source_switch_boundary_confirmed: z.boolean().optional().describe(SWITCH_CONFIRMED),
      rebind_mcp_account_id: z.literal(true).optional().describe("MCP only, owner-approved. Lightyear changed the listAccounts id: replace the id bound to lightyear_account and broker account (else mcp_account_id_mismatch). Start the period after the last MCP booking."),
      dry_run: z.boolean().optional().describe("Preview without creating entries (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Distributions" },
    async ({ file_path, file_ref, mcp_activity, broker_account, broker_dimension_id, income_account, interest_account: interest_account_param, fund_distribution_account: fund_distribution_account_param, reward_account: reward_account_param, tax_account, fee_account: fee_account_param, fx_source, lightyear_account, own_entries, source_switch_boundary_confirmed, rebind_mcp_account_id, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const fee_account = fee_account_param ?? DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT;
      const { activity, failure } = await readMcp(mcp_activity);
      const broker: BrokerTarget & { broker_account: number } = { broker_account, ...(broker_dimension_id !== undefined ? { broker_dimension_id } : {}), ...(own_entries ? { own_entries } : {}),
        accounts: [income_account, interest_account_param, fund_distribution_account_param, reward_account_param, tax_account, fee_account], ...(rebind_mcp_account_id && activity ? { rebind: activity.evidence.account_digest } : {}) };
      if (mcp_activity !== undefined && (!activity || !activity.reconciled || !activity.evidence.current_coverage || !lightyear_account ||
          file_path !== undefined || file_ref !== undefined)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") +
          "For income from MCP pass reconciled pages read through today UTC (booked_through = today), a closed month or a from/through window ending yesterday at the latest, and lightyear_account. Omit files. " + activityHelp);
      }
      // Month form: income dated before the month that settled in it is not in
      // this month's rows. Unless it is already booked from MCP, refuse rather
      // than leave it out; a from/through window that includes its day keeps it
      // in scope with the usual duplicate and other-source checks.
      // Income of a day that belongs to the other source is only listed, like the trades' early orders.
      const earlyIncomeNotes: string[] = [];
      const uncovered = activity && await uncoveredEarly(activity, lightyear_account!.toUpperCase(), broker, row => /^(?:interest|dividend|distribution|reward)$/i.test(row.type));
      if (uncovered) return uncovered;
      if (activity?.earlyIncome.length) {
        const outcomes = await daysOf(lightyear_account!.toUpperCase(), broker, "mcp", await api.journals.listAll(), activity).outcomes();
        earlyIncomeNotes.push(...listHeld(activity.earlyIncome.map(item => ({ reference: item.reference, name: `${item.reference} ${item.type} ${item.ccy} ${(item.cents / 100).toFixed(2)} dated ${item.date} (UTC), before this month` })), outcomes));
        const open = activity.earlyIncome.filter(item => outcomes.of(item.reference).state === "open");
        if (open.length) {
          return planErrorResult("lightyear_activity_review", `${open.map(item => `${item.reference} ${item.type} ${item.ccy} ${(item.cents / 100).toFixed(2)} dated ${item.date} (UTC)`).join("; ")}: ` +
            `income dated before ${activity.period.from} that settled in this month, so it is not in this month's rows and no journal books it yet. Nothing is booked. ` +
            `Book this income with a from/through window that starts on or before ${open.map(item => item.date).sort()[0]} (it keeps such rows in scope and skips what is already booked).`);
        }
      }
      const statementSource = activity ? undefined : fileInputSource(file_path, file_ref);
      const fxSource: LightyearFxSource = fx_source ?? "statement";

      const normalizedArgs = stripUndefinedDeep({
        ...(activity ? { mcp_activity: activity.evidence } : {}),
        broker_account,
        broker_dimension_id,
        income_account,
        interest_account: interest_account_param,
        fund_distribution_account: fund_distribution_account_param,
        reward_account: reward_account_param,
        tax_account,
        fee_account,
        own_entries,
        source_switch_boundary_confirmed,
        fx_source: fxSource,
        lightyear_account: lightyear_account?.toUpperCase(),
        rebind_mcp_account_id,
      }) as PlanRecord;
      if (rebind_mcp_account_id !== undefined && !activity) {
        return planErrorResult("lightyear_activity_review", "rebind_mcp_account_id applies only with mcp_activity.");
      }
      /** MCP references derive from account_id: bind it to the Lightyear account and broker target. Saved only with the first write. */
      const bindAccount = activity && await mcpAccountBinder(api, { lightyear_account: lightyear_account!.toUpperCase(), broker_account, broker_dimension_id }, activity.evidence.account_digest, rebind_mcp_account_id === true,
        reboundDay(lightyear_account!.toUpperCase(), broker, rebind_mcp_account_id ? await api.journals.listAll() : [], savedHistory()));
      const accountBindingIssue = () => {
        const issue = bindAccount?.(false);
        return issue && planErrorResult(issue.code, issue.message);
      };
      {
        const bindingIssue = accountBindingIssue();
        if (bindingIssue) return bindingIssue;
        const early = activity && await unbookedEarly(activity, lightyear_account!.toUpperCase(), row => !["Buy", "Sell", "Conversion"].includes(row.type), broker, earlyIncomeNotes);
        if (early) return planErrorResult("lightyear_activity_review", early);
      }

      /** Income of days that this source may not book: left out when the other source clearly booked it, else a review row with the way out. */
      const withoutClosedDays = async (distributions: LightyearDistribution[], { account, rows, snapshot }: { account: string | undefined; rows: readonly AccountStatementRow[]; snapshot: FileInputSnapshot | undefined }, journals: readonly Journal[]) => {
        const existing = resolveExistingRefs(journals, distributions.map(d => ({ reference: d.reference, date: d.date }))).refs;
        const days = daysOf(account, broker, activity ? "mcp" : "csv", journals, activity ?? rows);
        const missing = await sourceSwitch("income", days, source_switch_boundary_confirmed, activity ?? { rows, period: statementPeriodFromFileName(snapshot?.canonicalPath() ?? file_path) });
        const outcomes = await days.outcomes(), answers = await days.answers();
        if (outcomes.issue) throw new OwnerStop("lightyear_own_entries", outcomes.issue);
        const elsewhere = new Map(distributions.flatMap(d => { const outcome = outcomes.of(d.reference); return !existing.has(d.reference) && outcome.state === "booked" && (outcome.by === "other_source" || outcome.by === "owner") ? [[d.reference, outcome.id] as const] : []; }));
        const left = new Set(distributions.filter(d => elsewhere.has(d.reference)));
        const listed = listHeld(distributions.filter(d => !existing.has(d.reference) && outcomes.of(d.reference).state === "held" && !isAsked(outcomes, d.reference)).map(d => ({ reference: d.reference, name: `${wrapUntrustedOcr(d.reference)} ${d.type} ${d.currency}` })), outcomes);
        const byOwner = [...left].filter(d => { const outcome = outcomes.of(d.reference); return outcome.state === "booked" && outcome.by === "owner"; }), bySource = [...left].filter(d => !byOwner.includes(d));
        return {
          outcomes, answers, read: days.read(),
          warnings: [...(byOwner.length ? [`${byOwner.length} income row(s) are left out: entry ${[...new Set(byOwner.map(d => elsewhere.get(d.reference)))].join(", ")}, made by hand, books them (the owner's answer).`] : []),
            ...(bySource.length ? [`${bySource.length} income row(s) are left out: journal(s) ${bySource.map(d => elsewhere.get(d.reference)).join(", ")}, booked under another Lightyear reference, hold the same income of the same day.`] : []), ...listed, ...missing],
          distributions: distributions.filter(d => !left.has(d)).map(d => {
            const issue = outcomes.of(d.reference);
            return issue.state === "held" && !existing.has(d.reference) ? { ...d, fx_review_reason: fxReason(issue.own === "asked" ? "lightyear_own_entry" : issue.own ? "legacy_check_incomplete" : "lightyear_other_source_day", issue.message), candidate_journal_ids: issue.ids } : d;
          }),
        };
      };

      // Load the statement once per run to derive the deterministic distribution
      // set and its source identity; execute re-reads and re-validates it. With
      // fx_source=ecb the dry run resolves the ECB rates (pass 1 collects the
      // keys, pass 2 values the rows); execute passes the frozen outcomes and
      // never fetches.
      const readDistributions = async (binding?: unknown, frozen?: FrozenFxOutcomes): Promise<{
        snapshot: FileInputSnapshot | undefined;
        rows: AccountStatementRow[];
        distributions: LightyearDistribution[];
        warnings: string[];
        fxOutcomes: FrozenFxOutcomes;
        /** The journal list this reading was compared with, read at most once. */
        journals: () => Promise<Journal[]>;
        account: string | undefined;
      }> => {
        let listed: Promise<Journal[]> | undefined;
        const journals = () => listed ??= api.journals.listAll();
        if (activity) {
          const rows = asBooked(activity.perTradeRows, lightyear_account!.toUpperCase());
          const extracted = await extractLightyearDistributions(rows, fxSource, deps.ecb, frozen);
          // Income of the last days is shown, never booked.
          const heldRefs = new Set(activity.perTradeHeld.map(row => row.reference));
          const held = extractDistributions(activity.rows, new Set()).distributions.filter(d => heldRefs.has(d.reference))
            .map(d => ({ ...d, gross_eur: null, net_eur: null, tax_eur: null, fee_eur: null, fx_provenance: null, fx_review_reason: fxReason("lightyear_mcp_unsupported") }));
          return { snapshot: undefined, rows, journals, account: lightyear_account!.toUpperCase(), fxOutcomes: extracted.fxOutcomes, distributions: [...extracted.distributions, ...held],
            warnings: [...extracted.warnings, ...earlyIncomeNotes, ...(held.length ? [`${held.length} recent USD income row(s) are held (lightyear_mcp_unsupported): an earlier movement may still appear. Book them later.`] : [])] };
        }
        const snapshot = await readCsvSnapshot(statementSource!, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, binding);
        const account = lightyearAccountFromFileName(snapshot.canonicalPath() ?? file_path) ?? lightyear_account?.toUpperCase();
        const rows = asBooked(parseAccountStatement(snapshot.text()), account);
        const extracted = await extractLightyearDistributions(rows, fxSource, deps.ecb, frozen);
        const unknownTypes = unknownTypesWarning(rows);
        return { snapshot, rows, journals, account, ...extracted, warnings: unknownTypes ? [...extracted.warnings, unknownTypes] : extracted.warnings };
      };

      // For zero-bookable statements there is nothing to create on either path,
      // so no plan is issued and no account gate runs — mirrors the historical
      // manual-review-only response, and needs no handle to "execute". Rows
      // whose reference is already booked are reported as duplicates, not as
      // missing bookings awaiting review.
      const zeroBookableResponse = async (
        mode: "DRY_RUN" | "EXECUTED",
        read: Awaited<ReturnType<typeof readDistributions>>,
      ) => {
        const { snapshot } = read, journals = await read.journals();
        const own = await withoutClosedDays(read.distributions, read, journals);
        const { distributions } = own, warnings = [...read.warnings, ...own.warnings];
        const lookups = distributions.map(d => ({ reference: d.reference, date: d.date }));
        const outWarnings = [...warnings];
        const existing = resolveExistingRefs(journals, lookups);
        const distinct = new Map(distributions.map(d => [JSON.stringify([d.reference, distributionContentKey(d)]), d]));
        existing.issues = await checkExistingReferences(api, journals, existing,
          [...distinct.values()].map(d => ({ reference: d.reference, date: d.date, cash: null })), { broker_account, broker_dimension_id });
        const conflictedRefs = findConflictedDistributionReferences(distributions);
        const ownRefCandidates = findDistributionOwnRefMismatches(indexJournalsByDay(journals), distributions, existing, conflictedRefs);
        const routed = routeDistributionReviews({
          rows: distributions, existing, conflictedRefs, ownRefCandidates,
          legacyCandidates: new Map(), incompleteRows: new Set(), warnings: outWarnings,
        });
        const rows = routed.distributions;
        const booked = rows.filter(routed.alreadyBooked);
        const issue = await reservationFailure(api, { commands: [], duplicates: booked }, false);
        if (issue) return issue;
        const reviewed = rows.filter(d => !routed.alreadyBooked(d));
        // Earlier drafts for already-booked rows still count for nothing in
        // balances; name them as the plan-bound execute path does.
        const resolution = resolveLightyearPoolKey(api, snapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!resolution.ok) return toolError({ error: resolution.error });
        const pending = await loadPendingDuplicateJournals(api, journals, booked.map(d => ({ reference: d.reference, date: d.date })),
          usdPoolStore, { key: resolution.key, includeAll: true, executed: mode === "EXECUTED" }).catch(previewLockFailure);
        if ("error" in pending) return pending.error;
        const unsaved = mode === "EXECUTED" ? saveAnswers(own.answers) : undefined;
        if (unsaved) return unsaved;
        const results = reviewed.map(d => sandboxResultRow(distributionManualResult(d, routed.reviewCandidates)));
        return {
          content: [{ type: "text" as const, text: toMcpJson({
            mode,
            total_distributions: distributions.length,
            bookable_distributions: 0,
            review_required: reviewed.length,
            new_entries: 0,
            duplicates_skipped: booked.length,
            results,
            ...(outWarnings.length > 0 && { warnings: outWarnings }),
            ...(own.outcomes.questions.length ? { needs_decision: own.outcomes.questions } : {}),
            ...(pending.length > 0
              ? draftConfirmationFields(results, { reason: "Confirm Lightyear distribution journals booked by book_lightyear_distributions.", pendingDuplicates: pending })
              : {
                  note: mode === "DRY_RUN"
                    ? `No bookable distributions. Nothing to create.${own.answers.length ? " Repeat with dry_run=false to save the owner's answer." : ""}`
                    : "No bookable distributions. Nothing created.",
                }),
          } satisfies LightyearDistributionsPayload) }],
        };
      };

      const resolveAndValidateAccounts = (distributions: LightyearDistribution[], accounts: Awaited<ReturnType<typeof api.readonly.getAccounts>>) => {
        const bookable = distributions.filter(isBookableDistribution);
        const hasReward = bookable.some(distribution => distribution.type === "Reward");
        const hasInterest = bookable.some(distribution => distribution.type === "Interest");
        const hasFundDistribution = bookable.some(distribution => distribution.type === "Distribution");
        const needsTax = bookable.some(distribution => (distribution.tax_eur ?? 0) > 0);
        const needsFee = bookable.some(distribution => (distribution.fee_eur ?? 0) > 0);
        const reward_account = resolveOtherFinancialIncomeAccount(accounts, reward_account_param);
        const interest_account = resolveAccountByName(accounts, /^intressitulu hoiustelt$/i, DEFAULT_INTEREST_INCOME_ACCOUNT, interest_account_param);
        const fund_distribution_account = resolveAccountByName(accounts, /^tulu fondiosakute ümberhindlusest$/i, DEFAULT_FUND_DISTRIBUTION_ACCOUNT, fund_distribution_account_param);
        const errors = validateAccounts(accounts, [
          { id: broker_account, label: "Broker account", rejectEquity: true },
          { id: income_account, label: "Income account", rejectEquity: true },
          ...((hasInterest || interest_account_param !== undefined) ? [{ id: interest_account, label: "Interest account", rejectEquity: true }] : []),
          ...((hasFundDistribution || fund_distribution_account_param !== undefined) ? [{ id: fund_distribution_account, label: "Fund distribution account", rejectEquity: true }] : []),
          ...((hasReward || reward_account_param !== undefined) ? [{ id: reward_account, label: "Reward account", rejectEquity: true }] : []),
          ...(tax_account !== undefined ? [{ id: tax_account, label: "Tax account", rejectEquity: true }] : []),
          ...((needsFee || fee_account_param !== undefined) ? [{ id: fee_account, label: "Fee account", rejectEquity: true }] : []),
        ]);
        const incomeAccounts = [
          income_account,
          ...(hasInterest ? [interest_account] : []),
          ...(hasFundDistribution ? [fund_distribution_account] : []),
          ...(hasReward ? [reward_account] : []),
        ];
        const deductions = [...(needsTax && tax_account !== undefined ? [tax_account] : []), ...(needsFee ? [fee_account] : [])];
        if (incomeAccounts.includes(broker_account) || deductions.includes(broker_account) ||
            deductions.some(id => incomeAccounts.includes(id))) {
          errors.push("Choose separate accounts for broker cash, distribution income and tax or fees.");
        }
        return { reward_account, interest_account, fund_distribution_account, needsTax, errors };
      };

      /** Both paths: accounts, ledger checks, USD pool routing and the projection. */
      const planDistributions = async (
        read: Awaited<ReturnType<typeof readDistributions>>,
        inLock: boolean,
      ) => {
        const { snapshot, rows, warnings } = read;
        const keyResolution = resolveLightyearPoolKey(api, snapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) return { error: toolError({ error: keyResolution.error, category: "invalid_arguments", retry: "never", mutation_occurred: false }) } as const;
        const accounts = await api.readonly.getAccounts();
        const { reward_account, interest_account, fund_distribution_account, needsTax, errors } = resolveAndValidateAccounts(read.distributions, accounts);
        if (errors.length > 0) return { error: toolError({ error: "Account validation failed", details: errors }) } as const;
        if (!tax_account && needsTax) {
          return { error: toolError({
            error: "tax_account is required when distributions include withheld tax",
            hint: "Provide tax_account so tax_amount can be booked separately for Lightyear distributions.",
          }) } as const;
        }
        const { projection, guard } = await planLightyearDistributions({
          api, store: usdPoolStore, poolKey: keyResolution.key, rows, distributions: read.distributions, warnings, inLock,
          ...(keyResolution.key ? { poolOpening: poolStart({ key: keyResolution.key, rows, activity, period: activity?.period ?? statementPeriodFromFileName(snapshot?.canonicalPath() ?? file_path), balance: "owner" }) } : {}),
          withoutClosedDays: (distributions, journals) => withoutClosedDays(distributions, read, journals), chart: accounts,
          accounts: { broker_account, broker_dimension_id, income_account, interest_account, fund_distribution_account, reward_account, tax_account, fee_account },
        });
        const error = await reservationFailure(api, projection, isDryRun);
        if (error) return { error } as const;
        // A corrected statement can change an order's type. Monthly member
        // references remain claimed even when no individual LY: journal exists.
        const hold = tradeHistoryHold(projection.commands, guard.journals, usdPoolStore);
        if (hold) return { error: planErrorResult("lightyear_trade_history_review", hold) } as const;
        const postingErrors = await validateProjectedPostings(api, accounts, projection.commands);
        if (postingErrors.length > 0) return { error: toolError({ error: "Account validation failed", details: postingErrors }) } as const;
        return {
          projection, guard, poolKey: keyResolution.key,
          liveSnapshot: { income_account, interest_account, fund_distribution_account, reward_account, ...(tax_account !== undefined ? { tax_account } : {}) },
        } as const;
      };

      const answerFailure = (error: unknown) => {
        if (error instanceof OwnerStop) return planErrorResult(error.code, error.message);
        throw error;
      };
      if (isDryRun) {
        const read = await readDistributions();
        if (read.distributions.filter(isBookableDistribution).length === 0) {
          return zeroBookableResponse("DRY_RUN", read).catch(answerFailure);
        }
        const planned = await planDistributions(read, false).catch(error => error instanceof OwnerStop ? { error: answerFailure(error) } : previewLockFailure(error));
        if (planned.error) return planned.error;
        const { projection, poolKey } = planned;
        const pendingDuplicates = await loadPendingDuplicateJournals(api, planned.guard.journals, projection.duplicates, usdPoolStore, { key: poolKey }).catch(previewLockFailure);
        if ("error" in pendingDuplicates) return pendingDuplicates.error;
        const logsPool = projection.commands.some(command => command.poolEvent !== undefined);
        // Only income of days that the other source booked: nothing to approve.
        const nothing = !projection.commands.length && !projection.ownAnswers && projection.manualResults.some(row => (row.review_reason as { code?: string } | null)?.code?.match(/^lightyear_(?:other_source_day|own_entry)$/));
        const planHandleIssued = nothing ? undefined : runtimeSafetyContext.planStore.issue(
          LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN,
          buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities: read.snapshot ? [sourceIdentityRecord(read.snapshot)] : [],
            privateExtras: {
              source_paths: read.snapshot ? [planBoundFileReference(statementSource!, read.snapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement)] : [],
              ...(Object.keys(read.fxOutcomes).length ? { fx_outcomes: read.fxOutcomes as unknown as PlanData } : {}),
              ...(logsPool && poolKey !== null ? { usd_pool: { pool_key: poolKey as unknown as PlanData } } : {}),
            },
            liveSnapshot: planned.liveSnapshot,
            reviewCommands: distributionsReviewCommands(projection),
            fingerprint: distributionsFingerprint(projection, { ...normalizedArgs, ...reviewedAnswers(projection) }),
            counts: {
              total_distributions: projection.totalDistributions,
              bookable_distributions: projection.bookableCount,
              review_required: projection.reviewRequired,
              new_entries: projection.commands.length,
              duplicates_skipped: projection.duplicates.length,
            },
            totals: { command_count: projection.commands.length },
            exclusions: projection.duplicates.map(d => stripUndefinedDeep({ reference: d.reference, ticker: d.ticker, date: d.date })),
            reviews: projection.manualResults.map(row => stripUndefinedDeep({
              reference: row.reference as PlanData,
              review_reason: ((row.review_reason as { code?: string } | null)?.code ?? null) as PlanData,
            })),
          }),
        );
        return {
          content: [{ type: "text", text: toMcpJson(renderDistributionsPayload({ mode: "DRY_RUN", projection, planHandle: planHandleIssued,
            pendingDuplicates,
          })) }],
        };
      }

      // EXECUTE
      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        // Nothing to book (zero bookable) requires no handle; otherwise a handle is mandatory.
        let peek;
        try {
          peek = await readDistributions(undefined, {});
        } catch (error) {
          if (error instanceof FileInputSnapshotError) {
            return planErrorResult("plan_handle_required", "A reviewed execution-plan handle from the Lightyear distributions dry run is required to create journal entries.");
          }
          throw error;
        }
        // Execute never reads the ECB, so income that needs a rate goes through the dry run.
        if (fxSource !== "ecb" && !peek.distributions.some(d => isBookableDistribution(d) || d.fx_review_reason?.code === "fx_rate_unbound")) {
          return zeroBookableResponse("EXECUTED", peek).catch(answerFailure);
        }
        return planErrorResult(
          "plan_handle_required",
          "A reviewed execution-plan handle from the Lightyear distributions dry run is required to create journal entries.",
        );
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }

      let read: Awaited<ReturnType<typeof readDistributions>>;
      try {
        read = await readDistributions(storedSourceBindings(storedPlan.privatePayload)[0], readFrozenFxOutcomes(storedPlan.privatePayload));
      } catch (error) {
        if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "The reviewed Lightyear statement");
        throw error;
      }
      if ((read.snapshot === undefined) !== (storedPlan.sourceIdentities.length === 0)) {
        return planErrorResult("plan_drift", "The Lightyear source changed since the plan was reviewed.");
      }
      const drift = read.snapshot ? lightyearSourceDrift(read.snapshot, storedPlan.sourceIdentities[0], "The Lightyear statement") : undefined;
      if (drift) return drift;
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The booking arguments changed since the plan was reviewed.");
      }
      if (read.distributions.some(d => d.fx_review_reason?.code === "fx_rate_unbound")) {
        return planErrorResult("plan_drift", "The reviewed plan did not resolve an ECB rate this statement needs (fx_rate_unbound); re-run the dry run.");
      }

      const storedPoolKey = readStoredPoolKey(storedPlan.privatePayload);
      const executeLocked = async (inLock: boolean) => {
        api.journals.invalidateListCache();
        const planned = await planDistributions(read, inLock).catch(error => { if (error instanceof OwnerStop) return { error: planErrorResult("plan_drift", error.message) }; throw error; });
        if (planned.error) return planned.error;
        const { projection, guard } = planned;
        const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
        if (typeof storedFingerprint !== "string" || storedFingerprint !== distributionsFingerprint(projection, { ...normalizedArgs, ...reviewedAnswers(projection) })) {
          return planErrorResult("plan_drift", "The reviewed Lightyear distribution plan no longer matches the current ledger, source and USD pool.");
        }
        if (storedPoolKey !== null && (planned.poolKey === null || poolKeyId(planned.poolKey) !== poolKeyId(storedPoolKey))) {
          return planErrorResult("plan_drift", "The USD pool this plan logs into changed since it was reviewed.");
        }
        const bindingIssue = accountBindingIssue();
        if (bindingIssue) return bindingIssue;
        const unsaved = saveAnswers(projection.ownAnswers);
        if (unsaved) return unsaved;
        const poolNotes: string[] = [];
        const execution = await executeLightyearJournalCommands<DistributionCommand>({
          api, guard, history: usdPoolStore, commands: projection.commands,
          commandId: lightyearDistributionCommandId,
          category: LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
          tool: "book_lightyear_distributions",
          auditDetails: command => ({ effective_date: command.date, ...command.sourceFields, postings: command.postings.map(posting => ({ ...posting })) }),
          ...(storedPoolKey !== null ? { pool: { key: storedPoolKey, store: usdPoolStore, eventOf: command => command.poolEvent, notes: poolNotes } } : {}),
          ...(bindAccount ? { bindAccount } : {}),
        });
        if (!execution) return consumedLockError();
        return {
          content: [{ type: "text" as const, text: toMcpJson(renderDistributionsPayload({
            mode: "EXECUTED", projection, ...execution, usdPoolNotes: historyNotes(execution.executionReport, poolNotes),
            pendingDuplicates: await loadPendingDuplicateJournals(api, guard.journals, projection.duplicates, usdPoolStore,
              { key: planned.poolKey, includeAll: true, executed: true }),
          })) }],
        };
      };
      return storedPoolKey !== null ? executeWithPoolLock(storedPoolKey, usdPoolStore, () => executeLocked(true)) : executeLocked(false);
    }
  );

  registerTool(server, "book_lightyear_fx_revaluation",
    "Lightyear USD cash-fund pool at the ECB rate. mode \"opening\" replays the statement to as_of (USD cash + ICSUSSDP units at 1.00, from an empty start) and stores the ECB-valued opening checkpoint after approval; a later opening, dated after every record the pool holds, supersedes the earlier one (the way past a statement row the pool cannot book, or after an upgrade from 0.64). The opening books nothing: its dry run returns the books' USD carrying value (books_carrying_value = registered broker account/dimension balance at as_of minus the EUR cash + BRICEKSP replayed from the statement) and carrying_value_difference (minus target_eur), or carrying_value_unavailable with the reason; show them to the owner before approval. That one-off difference is shown, not booked, and later revaluations measure from target_eur, so any correction is the owner's separate manual journal. mode \"revalue\" (default) revalues the pool's USD at the ECB rate of as_of: the replayed USD must equal expected_usd_holding, and the difference to the carrying value is booked on fx_account (default 8500) as journal LY-FX:<account>:USD:<as_of>; zero difference records a journal-free checkpoint. DRY RUN by default; anything unproven is a review, never a plug." + bundleRequirement,
    {
      mode: z.enum(["opening", "revalue"]).optional().describe("\"opening\" sets (or, after every pool record, re-sets) the pool's opening checkpoint; \"revalue\" (default) revalues at the reporting date."),
      file_path: z.string().optional().describe("AccountStatement path/base64 input covering the interval since the last checkpoint (from the account's start for mode=opening). Provide exactly one of file_path, file_ref or mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Instead of the file. revalue: a period from the last checkpoint through as_of or later. opening: read from 2020-01-01. Requires lightyear_account."),
      capital_gains_file: z.string().optional().describe("opening only: CapitalGainsStatement CSV path, to prove that a USD sale kept in USD has no matching capital-gains row (a re-opening past it)."),
      capital_gains_file_ref: z.string().optional().describe("opening only: opaque capital-gains file reference; exclusive with capital_gains_file."),
      as_of: z.string().describe("Opening date or reporting date (YYYY-MM-DD, end of day)."),
      expected_usd_holding: z.number().optional().describe("USD cash + ICSUSSDP value Lightyear shows for as_of. Required for revalue. For opening when the statement does not show it. If it does, both must agree."),
      broker_account: z.number().describe("Broker cash account holding the pool (e.g. 1020 / 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      fx_account: z.number().optional().describe("FX gain/loss account (default: auto-detect 'Kasum/kahjum valuutakursi muutustest', standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) when the statement's file name does not carry it."),
      dry_run: z.boolean().optional().describe("Preview without writing (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Revalue Lightyear USD Pool" },
    async ({ mode, file_path, file_ref, mcp_activity, capital_gains_file, capital_gains_file_ref, as_of, expected_usd_holding, broker_account, broker_dimension_id, fx_account, lightyear_account, dry_run, plan_handle }) => {
      const isDryRun = dry_run !== false;
      const operation = mode ?? "revalue";
      const invalid = (error: string) => toolError({ error, category: "invalid_arguments", retry: "never", mutation_occurred: false });
      if (!isStrictDate(as_of)) return invalid("as_of must be a calendar date YYYY-MM-DD.");
      const expectedCents = expected_usd_holding === undefined ? null : moneyToSafeCents(expected_usd_holding);
      if (operation === "revalue" && (expectedCents === null || expectedCents < 0)) {
        return invalid("expected_usd_holding (USD cash + ICSUSSDP value Lightyear shows for as_of) is required for mode \"revalue\".");
      }
      const { activity, input: activityInput, failure } = await readMcp(mcp_activity);
      if (mcp_activity !== undefined && (!activity || !activity.evidence.current_coverage || !lightyear_account || file_path !== undefined || file_ref !== undefined)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") +
          "Pass activity read through today UTC (booked_through = today) and lightyear_account. Omit files. " + activityHelp);
      }
      const recent = activity?.perTradeHeld.find(row => parseLightyearDate(row.date) <= as_of);
      if (recent) return planErrorResult("lightyear_activity_review", `${recent.date} ${recent.type}: ${recent.reason}`);
      const statementSource = activity ? undefined : fileInputSource(file_path, file_ref);
      const hasGainsFile = Boolean(capital_gains_file || capital_gains_file_ref);
      if (hasGainsFile && operation !== "opening") return invalid("capital_gains_file is used only with mode \"opening\".");
      const gainsSource = hasGainsFile ? fileInputSource(capital_gains_file, capital_gains_file_ref) : null;
      const normalizedArgs = stripUndefinedDeep({
        ...(activity ? { mcp_activity: activity.evidence } : {}),
        mode: operation, as_of, has_capital_gains_file: hasGainsFile || undefined,
        expected_usd_holding_cents: expectedCents ?? undefined,
        broker_account, broker_dimension_id, fx_account,
        lightyear_account: lightyear_account?.toUpperCase(),
      }) as PlanRecord;

      const accounts = await api.readonly.getAccounts();
      const fxAccount = resolveFxAccount(accounts, fx_account);
      const accountErrors = validateAccounts(accounts, [
        { id: broker_account, label: "Broker account", rejectEquity: true },
        ...(operation === "revalue" ? [{ id: fxAccount, label: "FX account", rejectEquity: true }] : []),
      ]);
      if (operation === "revalue" && fxAccount === broker_account) {
        accountErrors.push("Choose separate broker cash and FX gain or loss accounts.");
      }
      if (accountErrors.length > 0) return toolError({ error: "Account validation failed", details: accountErrors });

      const bindAccount = activity && await mcpAccountBinder(api, { lightyear_account: lightyear_account!.toUpperCase(), broker_account, broker_dimension_id }, activity.evidence.account_digest, false);
      const evaluate = async (bindings: readonly unknown[], frozen: FrozenFxOutcomes | undefined, inLock: boolean) => {
        const snapshot = statementSource && await readCsvSnapshot(statementSource, FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext, bindings[0]);
        let rows: AccountStatementRow[];
        let period: { from: string; to: string } | null;
        let unread: string | undefined;
        if (activity) {
          const binding = bindAccount!(false);
          if (binding) return { error: planErrorResult(binding.code, binding.message) } as const;
          try {
            ({ rows, period } = operation === "opening" ? wholeHistory(activity, activityInput!, as_of) : wholeReading(activity, undefined));
          } catch (error) {
            if (!(error instanceof CostBasisError)) throw error;
            // A shorter reading can still show the balance after an earlier checkpoint.
            unread = error.message;
            ({ rows, period } = wholeReading(activity, undefined));
          }
        } else {
          rows = parseAccountStatement(snapshot!.text());
          period = statementPeriodFromFileName(snapshot!.canonicalPath() ?? file_path);
        }
        let gainsSnapshot: FileInputSnapshot | null = null;
        if (gainsSource) {
          try {
            gainsSnapshot = await readCsvSnapshot(gainsSource, FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext, bindings[snapshot ? 1 : 0]);
          } catch (error) {
            if (bindings.length > (snapshot ? 1 : 0) && error instanceof FileInputSnapshotError) return { error: sourceReReadDrift(error, "The reviewed Lightyear capital-gains statement") } as const;
            throw error;
          }
        }
        const gainsRows = gainsSnapshot ? parseCapitalGains(gainsSnapshot.text()) : null;
        const keyResolution = resolveLightyearPoolKey(api, snapshot, file_path, lightyear_account, broker_account, broker_dimension_id);
        if (!keyResolution.ok) return { error: invalid(keyResolution.error) } as const;
        if (keyResolution.key === null) return { error: invalid(USD_POOL_REVIEW_MESSAGES.usd_pool_account_unknown) } as const;
        const key = keyResolution.key;
        rows = asBooked(rows, key.lightyear_account);
        if (gainsAccountConflict(gainsSnapshot?.canonicalPath() ?? capital_gains_file, key.lightyear_account)) {
          return { error: invalid("The capital gains file names another Lightyear account. Select the matching export.") } as const;
        }
        const fxOutcomes = frozen ?? await resolveFrozenFxOutcomes([fxOutcomeKey("USD", as_of)], deps.ecb);
        const outcome = replayFrozenFx(fxOutcomes, "USD", as_of);
        const done = (evaluation: FxRevaluationEvaluation) => ({ snapshot, rows, gainsSnapshot, key, fxOutcomes, evaluation, history_sha256: activity && operation === "opening" ? sha256(rows) : undefined }) as const;
        const review = (code: FxReviewCode, detail?: string, deletedCheckpointId?: number) =>
          done({ kind: "review", code, detail, deletedCheckpointId });
        const loaded = await loadPoolRecords(api, usdPoolStore, key, inLock);
        if (!loaded.ok) return review(loaded.code, loaded.detail, loaded.deletedCheckpointId);
        const view = poolRecordsFor(loaded.records, key);
        const asOfTs = endOfDaySeconds(as_of);

        if (operation === "opening") {
          if (!verifyMixedHistory(loaded.records)) return review("usd_pool_unavailable");
          // A re-opening (M2) supersedes the earlier opening only when it orders after every record the
          // pool holds, so no logged event or checkpoint is ever replayed from the new opening.
          // Income logged after it stays in the pool: it depends on nothing before it.
          const reopening = checkpointOrder("opening", as_of);
          const tooEarly = [...view.checkpoints, ...view.events, ...view.intents].some(record => compareOrder(
            record.record === "checkpoint" ? checkpointOrder(record.kind, record.as_of) : eventOrder(record.ref, record.ts, record.usd_cents), reopening) >= 0 &&
              !(record.record === "event" && record.state === "committed" && record.kind === "distribution_in"));
          let start: PoolOpeningPlan | undefined;
          try {
            api.journals.invalidateListCache();
            start = await poolStart({ key, rows: activity ? asBooked(activity.rows, key.lightyear_account) : rows, activity, period: { from: dayAfter(as_of), to: dayAfter(as_of) }, readFrom: period?.from, balance: "owner" })(await api.journals.listAll());
          } catch (error) {
            if (!(error instanceof HttpError)) throw error;
            return review("usd_pool_validation_unavailable");
          }
          // The day that fits is named first, whatever is wrong with this one.
          if (start?.kind === "transition" && start.as_of !== as_of) return review("usd_pool_opening_day", openingInstruction(start));
          if (view.events.some(e => e.mixed_title && e.effective_date && e.effective_date > as_of)) return review("usd_pool_checkpoint_after_date");
          if (tooEarly) return review("usd_pool_opening_exists", "record_after");
          const target = { broker_account, ...(key.broker_dimension_id === null ? {} : { broker_dimension_id: key.broker_dimension_id }) };
          const unbooked = await unbookedUpTo(as_of, rows, loaded.records, daysOf(key.lightyear_account, target, activity ? "mcp" : "csv", await api.journals.listAll(), activity ?? rows));
          /** The owner's balance against what the reading shows. */
          const conflict = (shown: number) => expectedCents !== null && shown !== expectedCents
            ? review("usd_pool_quantity_mismatch", `the reading leads to ${(shown / 100).toFixed(2)} USD at the end of ${as_of}, not to the ${(expectedCents / 100).toFixed(2)} USD given. USD held before its first row is not in it: use a statement from the account's first day (from Lightyear MCP read_from ${HISTORY_FROM}). If it already starts there, compare the balance of that day with Lightyear again`)
            : undefined;
          if (start && (start.kind === "transition" || (start.as_of === as_of && expectedCents !== null))) {
            const shown = start.statement_usd_cents, differs = shown !== null && conflict(shown);
            if (differs) return differs;
            const usd = shown ?? expectedCents;
            if (usd === null) return review("usd_pool_statement_gap", openingInstruction(start));
            let checkpoint = start.checkpoint;
            if (!checkpoint) {
              if (!outcome.ok) return review(outcome.code);
              const eur = usdCentsToEurCents(usd, outcome.rate.rate);
              if (eur === null) return review("ecb_response_invalid");
              checkpoint = {
                record: "checkpoint", pool_key: key, kind: "opening", as_of, ts: asOfTs, usd_cents: usd, eur_cents: eur, fx_cents: 0, journal_id: null, document_number: null,
                rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, approved: true, postings: [], recorded_at: "",
              };
            }
            return done({ kind: "opening", checkpoint, replay: null, supersedes: view.opening?.as_of ?? null, barrier: null, recorded: start.recorded, unbooked });
          }
          if (unread !== undefined) return { error: invalid(unread) } as const;
          // Owner decision 2026-11-07: an opening is replaced only while a permanent barrier blocks the pool
          // between the current opening and the end of the new opening's day.
          let barrier: PoolBarrier | null = null;
          if (view.opening) {
            let liveJournals: Journal[];
            try {
              api.journals.invalidateListCache();
              liveJournals = await api.journals.listAll();
            } catch {
              return review("usd_pool_validation_unavailable");
            }
            const byHand = bookedStatementRefs(rows, liveJournals);
            const gains = gainsRows === null ? null : { rows: gainsRows, coverage: capitalGainsCoverage(gainsRows, gainsSnapshot?.canonicalPath() ?? capital_gains_file) };
            const found = firstPoolBarrier(rows, gains, new Set(view.events.map(event => event.ref)), byHand, checkpointOrder("opening", view.opening.as_of), reopening);
            barrier = found.barrier;
            if (barrier === null) return review("usd_pool_opening_exists", found.unproven === null ? "not_blocked" : `not_blocked (${found.unproven})`);
            const failure = await checkMixedMonthsBeforeReopening(api, view, liveJournals);
            if (failure) return review(failure.code, failure.detail);
          }
          if (period !== null && period.to < as_of) return review("usd_pool_statement_gap");
          const replay = replayUsdOpening(openingReplayRows(rows), asOfTs, KNOWN_CASH_EQUIVALENT_TICKERS);
          // A reading that does not start with the account does not show the balance. The owner's figure then stands for it.
          const given = expectedCents !== null && (!replay.ok || !isWholeHistory(rows) || (activity !== undefined && activity.readFrom > HISTORY_FROM)) ? expectedCents : null;
          if (given === null) {
            if (!replay.ok) return review(replay.code, replay.detail);
            const differs = conflict(replay.value.usd_cents);
            if (differs) return differs;
          }
          if (!outcome.ok) return review(outcome.code);
          const usd = given ?? (replay.ok ? replay.value.usd_cents : 0), eur = usdCentsToEurCents(usd, outcome.rate.rate);
          if (eur === null) return review("ecb_response_invalid");
          return done({
            kind: "opening", replay: given === null && replay.ok ? replay.value : null, supersedes: view.opening?.as_of ?? null, barrier, unbooked,
            checkpoint: {
              record: "checkpoint", pool_key: key, kind: "opening", as_of, ts: asOfTs,
              usd_cents: usd, eur_cents: eur, fx_cents: 0, journal_id: null, document_number: null,
              rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, approved: true, postings: [], recorded_at: "",
            },
          });
        }

        // 1. Keep same-date duplicate protection, but verify current prerequisites before success.
        const docKey = revaluationDocKey(key.lightyear_account, as_of);
        const documentNumber = formatDocNumber(docKey);
        let journals: Journal[];
        try {
          api.journals.invalidateListCache();
          journals = await api.journals.listAll();
        } catch {
          return review("usd_pool_validation_unavailable");
        }
        const sameNumber = journals.filter(j => j.document_number === documentNumber && j.is_deleted !== true);
        const sameDate = view.checkpoints.find(c => c.kind === "revaluation" && c.as_of === as_of);
        let draft: LightyearPendingDuplicateJournal | undefined;
        if (sameDate) {
          let matches = sameDate.journal_id === null && sameNumber.length === 0;
          // A booked revaluation is done only while its one journal still carries the approved date, postings and broker net.
          if (sameDate.journal_id !== null) {
            let stored: Journal;
            try {
              stored = await api.journals.get(sameDate.journal_id);
            } catch {
              return review("usd_pool_validation_unavailable");
            }
            if (stored?.id === sameDate.journal_id && stored.is_deleted && stored.document_number === documentNumber) {
              const deleted = deletedCheckpointFailure(sameDate.journal_id);
              return review(deleted.code, deleted.detail, deleted.deletedCheckpointId);
            }
            const expected: JournalExpectation = {
              journal_id: sameDate.journal_id, document_number: documentNumber, effective_date: sameDate.effective_date,
              postings: sameDate.postings, broker: { key, netCents: sameDate.fx_cents },
              registration: stored?.registered === false ? "draft" : "registered",
            };
            matches = sameNumber.length === 1 && !listedJournalConflicts(sameNumber[0]!, expected) &&
              !!stored && checkJournalDetail(stored, expected) === "ok";
            if (matches && stored.registered === false) {
              draft = draftSnapshot(sameDate.journal_id, documentNumber, stored, stored);
            }
          }
          if (!matches) return review("fx_revaluation_conflict", documentNumber);
        }
        if (!sameDate && sameNumber.length > 0) return review("fx_revaluation_conflict", documentNumber);
        // 2. Never back-dated.
        if (!sameDate && view.checkpoints.some(c => compareOrder(checkpointOrder(c.kind, c.as_of), checkpointOrder("revaluation", as_of)) >= 0)) return review("usd_pool_checkpoint_after_date");
        const until = sameDate ? undefined : await poolStart({ key, rows: rows.filter(row => parseLightyearDate(row.date) <= as_of), activity, period, balance: { usd_cents: expectedCents!, as_of }, readTo: as_of })(journals);
        if (until?.kind === "transition" && until.as_of > as_of) {
          return review("usd_pool_opening_day", `Movements up to ${until.as_of} were booked by an earlier version, so the USD can be valued from that day on.`);
        }
        const start = until && until.as_of <= as_of ? until : undefined;
        if (openingWaits(start)) return review("usd_pool_checkpoint_missing", openingInstruction(start));
        const opening = start && openingRecords(start).length ? { opening: openingRecords(start), opening_line: openingLines(start).join(" ") } : undefined;
        // 3. Whole chain, registered journals, completeness.
        const order = checkpointOrder("revaluation", as_of);
        const validated = await validateUsdPool({
          api, store: opening ? { ...usdPoolStore, read: () => [...loaded.records, ...opening.opening] } : usdPoolStore, key, until: order, newRecords: sameDate ? [] : [order],
          statement: { ...statementPool(rows), period },
          requireRegistered: true, verifyMixedHistory,
        });
        if (!validated.ok) {
          return done({
            kind: "review", code: validated.code, detail: validated.detail, deletedCheckpointId: validated.deletedCheckpointId,
            externalDetail: !validated.eventJournalIssue && validated.deletedCheckpointId === undefined,
          });
        }
        const snapshotState = validated.value;
        const base = snapshotState.base;
        if (!statementCoversPoolSince(period, rows, base, as_of)) return review("usd_pool_statement_gap");
        // 4. Quantity proof against the Lightyear holding.
        const state = poolStateAtEnd(snapshotState);
        if (state.usd_cents !== expectedCents) return review("usd_pool_quantity_mismatch", `replayed ${(state.usd_cents / 100).toFixed(2)} USD`);
        if (sameDate) {
          // Replay stops just before this checkpoint. Check the remaining
          // step against its approved rate before offering any existing draft.
          if (sameDate.usd_cents !== state.usd_cents || sameDate.eur_cents !== state.eur_cents + sameDate.fx_cents ||
              usdCentsToEurCents(state.usd_cents, sameDate.rate) !== sameDate.eur_cents ||
              (sameDate.fx_cents === 0) !== (sameDate.journal_id === null)) {
            return review("usd_pool_chain_broken", documentNumber);
          }
          return done({ kind: "already_booked", checkpoint: sameDate, ...(draft ? { draft } : {}) });
        }
        // 5. ECB target.
        if (!outcome.ok) return review(outcome.code);
        const target = usdCentsToEurCents(state.usd_cents, outcome.rate.rate);
        if (target === null) return review("ecb_response_invalid");
        const fx = target - state.eur_cents;
        const checkpoint: UsdPoolCheckpoint = {
          record: "checkpoint", pool_key: key, kind: "revaluation", as_of, ts: asOfTs,
          usd_cents: state.usd_cents, eur_cents: target, fx_cents: fx, journal_id: null,
          document_number: fx === 0 ? null : documentNumber,
          // A journal-free checkpoint has no postings; a journal's are stamped from its command at execute.
          rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, postings: [], recorded_at: "",
        };
        if (fx === 0) return done({ kind: "checkpoint_only", ...opening, checkpoint, carrying_eur_cents: state.eur_cents, snapshot_digest: snapshotState.snapshot_digest });
        const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
        const amount = Math.abs(fx) / 100;
        const postings: LyPosting[] = fx > 0
          ? [{ accounts_id: broker_account, ...brokerDim, type: "D", amount }, { accounts_id: fxAccount, type: "C", amount }]
          : [{ accounts_id: fxAccount, type: "D", amount }, { accounts_id: broker_account, ...brokerDim, type: "C", amount }];
        const usdText = (state.usd_cents / 100).toFixed(2);
        return done({
          kind: "journal", ...opening, checkpoint, carrying_eur_cents: state.eur_cents, snapshot_digest: snapshotState.snapshot_digest,
          command: {
            reference: docKey.id, date: as_of, postings,
            title: `Lightyear USD ümberhindlus ${as_of} (${usdText} USD @ ${outcome.rate.rate} ECB)`,
            auditSummary: `Lightyear USD revaluation ${as_of}: ${usdText} USD, FX ${fx > 0 ? "+" : "-"}${amount.toFixed(2)} EUR`,
          },
          event: {
            record: "event", pool_key: key, ref: docKey.id, ts: asOfTs, kind: "revaluation",
            usd_cents: 0, eur_cents: fx, document_number: documentNumber, journal_broker_net_cents: fx, checkpoint,
          },
        });
      };

      /** An MCP opening replays movements before the period, which mcp_activity.activity_sha256 does not cover. */
      const fingerprintOf = ({ evaluation, key, history_sha256 }: { evaluation: FxRevaluationEvaluation; key: PoolKey; history_sha256?: string }) =>
        canonicalPlanJson({ normalized_args: normalizedArgs, pool: poolKeyId(key), evaluation: evaluationFingerprintView(evaluation), ...(history_sha256 ? { history_sha256 } : {}) } as unknown as PlanData);

      /** The ECB outcomes this run uses (resolved at the dry run, frozen at execute). */
      let storedOrResolved: FrozenFxOutcomes = {};
      const render = (
        result: { key: PoolKey; evaluation: FxRevaluationEvaluation },
        status: LightyearFxRevaluationStatus,
        extra: Partial<LightyearFxRevaluationPayload> = {},
      ): LightyearFxRevaluationPayload => {
        const { evaluation, key: poolKey } = result;
        const checkpoint = "checkpoint" in evaluation ? evaluation.checkpoint : null;
        const ecbRecord = replayFrozenFx(storedOrResolved, "USD", as_of);
        return {
          mode: isDryRun ? "DRY_RUN" : "EXECUTED",
          operation, status, as_of,
          pool: { lightyear_account: poolKey.lightyear_account, broker_account: poolKey.broker_account, broker_dimension_id: poolKey.broker_dimension_id },
          ...(checkpoint ? { usd_amount: checkpoint.usd_cents / 100 } : {}),
          ...("carrying_eur_cents" in evaluation ? { carrying_eur: evaluation.carrying_eur_cents / 100, target_eur: evaluation.checkpoint.eur_cents / 100, fx_amount: evaluation.checkpoint.fx_cents / 100 } : {}),
          ...(evaluation.kind === "opening" ? {
            target_eur: evaluation.checkpoint.eur_cents / 100, ...(evaluation.replay ? { replay: evaluation.replay } : {}),
            ...(evaluation.recorded ? { earlier_records: { usd: evaluation.recorded.usd_cents / 100, eur: evaluation.recorded.eur_cents / 100 } } : {}),
          } : {}),
          ...(ecbRecord.ok ? { ecb: { rate: ecbRecord.rate.rate, rate_date: ecbRecord.rate.rate_date, requested_date: ecbRecord.rate.requested_date, fx_rate_text: `${ecbRecord.rate.rate} USD/EUR ECB ${ecbRecord.rate.rate_date}` } } : {}),
          ...(checkpoint?.document_number ? { document_number: checkpoint.document_number } : {}),
          ...(checkpoint?.journal_id ? { journal_id: checkpoint.journal_id } : {}),
          ...(evaluation.kind === "journal" ? { postings: evaluation.command.postings } : {}),
          ...(evaluation.kind === "review" ? { review_reason: {
            code: evaluation.code, message: FX_REVIEW_MESSAGES[evaluation.code],
            ...(evaluation.detail !== undefined ? { detail: evaluation.externalDetail ? sandboxExternalText(evaluation.detail) : evaluation.detail } : {}),
          } } : {}),
          ...extra,
        };
      };
      if (isDryRun) {
        const result = await evaluate([], undefined, false).catch(previewLockFailure);
        if ("error" in result) return result.error;
        storedOrResolved = result.fxOutcomes;
        const { evaluation } = result;
        if (evaluation.kind === "review" || evaluation.kind === "already_booked") {
          let held: LightyearDraftConfirmationFields | undefined;
          if (evaluation.kind === "review" && operation === "revalue" &&
              ["usd_pool_uncertain_outcome", "fx_revaluation_conflict", "usd_pool_chain_broken"].includes(evaluation.code)) {
            const number = formatDocNumber(revaluationDocKey(result.key.lightyear_account, as_of));
            const ids = new Set<number>();
            const checkpoint = poolRecordsFor(usdPoolStore.read() ?? [], result.key).checkpoints
              .find(cp => cp.kind === "revaluation" && cp.as_of === as_of);
            if (checkpoint?.journal_id) ids.add(checkpoint.journal_id);
            try {
              api.journals.invalidateListCache();
              for (const j of await api.journals.listAll()) {
                if (j.id == null) continue;
                // A contradictory list status must not hide a checkpoint draft from the blocked IDs.
                if (j.is_deleted || (j.registered && j.id !== checkpoint?.journal_id)) ids.delete(j.id);
                else if (j.document_number === number) ids.add(j.id);
              }
            } catch {
              // Preserve any known checkpoint id and the original review.
            }
            if (evaluation.deletedCheckpointId !== undefined) ids.delete(evaluation.deletedCheckpointId);
            const drafts: LightyearPendingDuplicateJournal[] = [];
            for (const id of [...ids].slice(0, PENDING_DUPLICATE_DETAIL_LIMIT)) {
              const current = await api.journals.get(id).catch(() => undefined);
              if (current?.id !== id) continue;
              if (current.registered === true || current.is_deleted) ids.delete(id);
              else if (current.registered === false) drafts.push(draftSnapshot(id, number, current, current));
            }
            if (ids.size) held = draftConfirmationFields([...ids].map(journal_id => ({
              journal_id, reference: number, date: as_of, confirmation_blocked: true,
            })), { reason: "", pendingDuplicates: drafts });
          }
          return { content: [{ type: "text", text: toMcpJson(render(result, evaluation.kind === "review" ? "review" : "already_booked", {
            ...held,
            ...(evaluation.kind === "already_booked" && evaluation.draft
              ? {
                  pending_duplicate_journal_ids: [evaluation.draft.journal_id],
                  pending_duplicate_journals: [evaluation.draft],
                  note: "The revaluation is recorded in the pool but its journal is a draft. Compare it with the approved revaluation, obtain separate approval and recheck with get_journal immediately before confirmation. Do not recreate it.",
                }
              : { note: evaluation.kind === "review" ? ["Resolve the review and re-run the dry run before booking.", held?.note].filter(Boolean).join(" ") : "This date is already revalued for this pool; nothing to do." }),
          })) }] };
        }
        const status: LightyearFxRevaluationStatus = evaluation.kind === "opening" ? "would_store_opening" : evaluation.kind === "journal" ? "would_create" : "would_record_checkpoint";
        const planHandleIssued = runtimeSafetyContext.planStore.issue(
          LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN,
          buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities: [...(result.snapshot ? [sourceIdentityRecord(result.snapshot)] : []), ...(result.gainsSnapshot ? [sourceIdentityRecord(result.gainsSnapshot)] : [])],
            privateExtras: {
              source_paths: [
                ...(statementSource && result.snapshot ? [planBoundFileReference(statementSource, result.snapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement)] : []),
                ...(gainsSource && result.gainsSnapshot ? [planBoundFileReference(gainsSource, result.gainsSnapshot, FILE_REFERENCE_OPERATIONS.lightyearGains)] : []),
              ],
              fx_outcomes: result.fxOutcomes as unknown as PlanData,
              usd_pool: { pool_key: result.key as unknown as PlanData },
            },
            liveSnapshot: { fx_account: fxAccount, broker_account },
            reviewCommands: evaluation.kind === "journal"
              ? [{ id: lightyearFxRevaluationCommandId(0), category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, reviewProjection: stripUndefinedDeep({ document_number: evaluation.event.document_number, date: as_of, title: evaluation.command.title, postings: evaluation.command.postings }) as PlanData }]
              : [],
            fingerprint: fingerprintOf(result),
            counts: { new_entries: evaluation.kind === "journal" ? 1 : 0 },
            totals: { command_count: evaluation.kind === "journal" ? 1 : 0 },
            exclusions: [],
            reviews: [],
          }),
        );
        const carrying = evaluation.kind === "opening"
          ? await openingCarryingValue(api, result.rows, as_of, { account: broker_account, dimensionId: broker_dimension_id }, evaluation.checkpoint.eur_cents)
          : {};
        return { content: [{ type: "text", text: toMcpJson(render(result, status, {
          ...carrying,
          plan_handle: planHandleIssued,
          note: (evaluation.kind === "opening" && evaluation.unbooked?.names.length ? `${unbookedNote({ as_of, unbooked: evaluation.unbooked.names }).trim()} ` : "") + (evaluation.kind === "opening" && !evaluation.replay
            ? `The USD pool starts again at the end of ${as_of}: movements up to then were booked by an earlier version and stay as they are. ` + (evaluation.checkpoint.basis === "carried" || (evaluation.recorded?.usd_cents === evaluation.checkpoint.usd_cents && evaluation.recorded.eur_cents === evaluation.checkpoint.eur_cents)
              ? "The earlier records and the statement agree on the USD, so it keeps its EUR value (target_eur)."
              : "target_eur is the ECB value of the USD at as_of, and earlier_records is what the earlier records hold. Show the owner both.") +
              " No journal is booked. Set dry_run=false with the plan_handle only after the owner approves."
            : evaluation.kind === "opening"
            ? "target_eur is the ECB valuation of the replayed USD at as_of (the replay assumes the statement starts from an empty USD position). books_carrying_value is what the books carry for that USD (registered broker balance at as_of minus Lightyear's EUR cash + BRICEKSP replayed from the statement) and carrying_value_difference = books_carrying_value − target_eur; when carrying_value_unavailable is set, say why instead of showing a figure. The difference is shown, not booked. Approving stores target_eur as the pool's opening checkpoint; set dry_run=false with the plan_handle only after the owner approves."
              + (evaluation.supersedes !== null && evaluation.barrier
                ? ` It replaces the opening of ${evaluation.supersedes}, past the blocking row ${wrapUntrustedOcr(evaluation.barrier.ref)} (${evaluation.barrier.code}): USD pool rows dated on or before as_of that are not booked yet are no longer booked by these tools (book them by hand first), and the carrying value restarts at target_eur.`
                : "")
            : (evaluation.opening_line ? `${evaluation.opening_line} ` : "") + "Set dry_run=false and pass the plan_handle from this reviewed dry run. The plan handle is not approval — review the plan first."),
        })) }] };
      }

      if (typeof plan_handle !== "string" || plan_handle.length === 0) {
        return planErrorResult("plan_handle_required", "A reviewed execution-plan handle from the Lightyear FX revaluation dry run is required.");
      }
      let storedPlan;
      try {
        storedPlan = runtimeSafetyContext.planStore.consume(plan_handle, LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN);
      } catch (error) {
        if (error instanceof PlanStoreError) return planErrorResult(error.code, error.message);
        throw error;
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(normalizedArgs)) {
        return planErrorResult("plan_drift", "The arguments changed since the plan was reviewed.");
      }
      const storedKey = readStoredPoolKey(storedPlan.privatePayload);
      if (storedKey === null) return planErrorResult("plan_drift", "The reviewed plan carries no USD pool.");
      storedOrResolved = readFrozenFxOutcomes(storedPlan.privatePayload);

      return executeWithPoolLock(storedKey, usdPoolStore, async () => {
        let result;
        try {
          result = await evaluate(storedSourceBindings(storedPlan.privatePayload), storedOrResolved, true);
        } catch (error) {
          if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error, "The reviewed Lightyear statement");
          throw error;
        }
        if ("error" in result) return result.error;
        const drift = (result.snapshot ? lightyearSourceDrift(result.snapshot, storedPlan.sourceIdentities[0], "The Lightyear statement") : null)
          ?? (result.gainsSnapshot ? lightyearSourceDrift(result.gainsSnapshot, storedPlan.sourceIdentities[result.snapshot ? 1 : 0], "The Lightyear capital-gains statement") : null);
        if (drift) return drift;
        const storedFingerprint = readStoredFingerprint(storedPlan.privatePayload);
        if (poolKeyId(result.key) !== poolKeyId(storedKey) || storedFingerprint !== fingerprintOf(result)) {
          return planErrorResult("plan_drift", "The USD pool or the statement changed since the revaluation was reviewed.");
        }
        const { evaluation } = result;
        if (evaluation.kind === "opening" || evaluation.kind === "checkpoint_only") {
          const binding = bindAccount?.(true);
          if (binding) return planErrorResult(binding.code, binding.message);
          const failed = recordCheckpoints(usdPoolStore, [...(evaluation.kind === "checkpoint_only" && evaluation.opening ? evaluation.opening : []), evaluation.checkpoint]);
          if (failed) return failed;
          return { content: [{ type: "text", text: toMcpJson(render(result, evaluation.kind === "opening" ? "opening_stored" : "checkpoint_recorded")) }] };
        }
        if (evaluation.kind !== "journal") return planErrorResult("plan_drift", "The reviewed revaluation no longer applies.");
        if (evaluation.opening) {
          const failed = recordCheckpoints(usdPoolStore, evaluation.opening);
          if (failed) return failed;
        }
        const guard = await BookingGuard.load(api);
        const notes: string[] = [];
        const docKey = revaluationDocKey(result.key.lightyear_account, as_of);
        const execution = await executeLightyearJournalCommands<FxRevaluationCommand>({
          api, guard, history: usdPoolStore, commands: [evaluation.command],
          commandId: lightyearFxRevaluationCommandId,
          category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY,
          tool: "book_lightyear_fx_revaluation",
          auditDetails: command => ({ effective_date: command.date, document_number: evaluation.event.document_number, postings: command.postings.map(p => ({ ...p })) }),
          pool: { key: storedKey, store: usdPoolStore, eventOf: () => evaluation.event, notes },
          docKey: () => docKey,
          ...(bindAccount ? { bindAccount } : {}),
        });
        if (!execution) return consumedLockError();
        const { executionReport, createdByIndex } = execution;
        const created = createdByIndex.get(0);
        const status: LightyearFxRevaluationStatus = created?.status === "created" ? "created" : "not_created";
        const resultRows = [{ ...created, status, reference: evaluation.event.document_number, date: as_of }];
        return { content: [{ type: "text", text: toMcpJson(render(result, status, {
          ...(created?.journal_id !== undefined ? { journal_id: created.journal_id } : {}),
          execution_report: executionReport,
          ...(notes.length > 0 ? { usd_pool_notes: notes } : {}),
          ...draftConfirmationFields(resultRows, { reason: "Confirm the Lightyear USD revaluation journal booked by book_lightyear_fx_revaluation." }),
        })) }] };
      });
    }
  );

  registerTool(server, "lightyear_portfolio_summary",
    "Analytical weighted-average-cost (WAC) estimate of current Lightyear holdings from an account statement. This estimate cannot verify booked values. For sales use book_lightyear_trades with reconciled fifo or weighted_average holdings, or the broker's gains CSV if applicable. compare_cost_methods instead calculates exact holdings and results under both FIFO and weighted average.",
    {
      file_path: z.string().optional().describe("AccountStatement path/base64 input. Provide exactly one of file_path, file_ref or mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Instead of the file: the whole history, read from 2020-01-01."),
      compare_cost_methods: costComparisonSchema.optional().describe("Before a change of method: compare FIFO and weighted average over a complete history from the first purchase. Needs mcp_activity or the original file with the dates in its name, not base64. Kept USD is valued with ECB rates. Returns only this comparison and refuses incomplete history."),
    },
    { ...readOnly, openWorldHint: true, title: "Lightyear Portfolio Summary" },
    async ({ file_path, file_ref, mcp_activity, compare_cost_methods }) => {
      const { activity, input: activityInput, failure } = await readMcp(mcp_activity);
      if (mcp_activity !== undefined && (!activity || file_path !== undefined || file_ref !== undefined)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") + "Omit files. " + activityHelp);
      }
      if (compare_cost_methods !== undefined) {
        if (!costComparisonSchema.safeParse(compare_cost_methods).success) {
          return planErrorResult("lightyear_cost_comparison_refused", "Confirm that the statement starts before the first purchase and that no split, transfer, impairment or revaluation is booked outside it. " +
            "Otherwise the figures would be wrong. For equities measured at fair value the total carrying amount at year end does not depend on the method.");
        }
        const snapshot = activity ? undefined : await readCsvSnapshot(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext);
        try {
          const source = snapshot ? { rows: parseAccountStatement(snapshot.text()), period: statementPeriodFromFileName(snapshot.canonicalPath() ?? file_path) }
            : wholeHistory(activity!, activityInput!, compare_cost_methods.through);
          const comparison = await compareCostMethods(source.rows, source.period, compare_cost_methods, async date => {
              const year = await resolveFinancialYearContaining(api, date);
              return year?.unreadable_close ? undefined : year?.period;
            }, deps.ecb);
          return { content: [{ type: "text", text: toMcpJson(comparison) }] };
        } catch (error) {
          if (error instanceof CostBasisError) return planErrorResult("lightyear_cost_comparison_refused", error.message);
          throw error;
        }
      }
      let rows: AccountStatementRow[];
      try {
        rows = activity ? wholeHistory(activity, activityInput!, activity.period.to).rows
          : parseAccountStatement(await readCsvFile(fileInputSource(file_path, file_ref), FILE_REFERENCE_OPERATIONS.lightyearStatement, runtimeSafetyContext));
      } catch (error) {
        if (error instanceof CostBasisError) return planErrorResult("lightyear_activity_review", error.message);
        throw error;
      }
      const { trades, warnings: fxWarnings } = withEcbValues(extractTrades(rows), await usdRates(rows, deps.ecb));

      const portfolioWarnings: string[] = fxWarnings.map(warning => warning.text);

      const skippedTrades: InvestmentTrade[] = [];
      const reviewedTrades: Array<{ trade: InvestmentTrade; reason: FxReviewReason; ordinal: number }> = [];
      const candidateTrades: Array<{ trade: InvestmentTrade; convertedTradeFee: number }> = [];
      for (let ordinal = 0; ordinal < trades.length; ordinal++) {
        const trade = trades[ordinal]!;
        if (trade.cash_equivalent) {
          skippedTrades.push(trade);
          continue;
        }
        const readiness = classifyTradeIntrinsicReadiness(trade);
        if (readiness.kind === "review_required") {
          reviewedTrades.push({ trade, reason: readiness.reason, ordinal });
          if (trade.fx_review_reason === null) {
            portfolioWarnings.push(fxReviewWarning(
              trade.reference,
              readiness.reason,
              trade.conversion_ref ?? undefined,
            ));
          }
          continue;
        }
        candidateTrades.push({ trade, convertedTradeFee: readiness.converted_trade_fee_eur });
      }

      // Compute holdings using weighted average cost (WAC)
      const holdings = new Map<string, {
        key: string;
        ticker: string;
        isin: string;
        quantity: number;
        total_cost_eur: number;  // remaining cost basis (reduced on sells)
        total_proceeds_eur: number;
        realized_gain_loss_eur: number;
        buy_count: number;
        sell_count: number;
      }>();
      const acceptedReadyTrades: typeof candidateTrades = [];
      const tradeOrdinals = new Map(trades.map((trade, ordinal) => [trade, ordinal]));
      const holdingRemainingCostCents = new Map<string, number>();
      const holdingRealizedCents = new Map<string, number>();
      let portfolioRemainingCostCents = 0;
      let portfolioRealizedCents = 0;
      const replaceBoundedCents = (total: number, previous: number, next: number): number | null => {
        const withoutPrevious = total - previous;
        if (!Number.isSafeInteger(withoutPrevious)) return null;
        const replaced = withoutPrevious + next;
        return Number.isSafeInteger(replaced) && Math.abs(replaced) <= MAX_UNAMBIGUOUS_MONEY_CENTS
          ? replaced
          : null;
      };

      for (const { trade, convertedTradeFee } of candidateTrades) {
        const key = trade.isin.trim() ? "isin:" + trade.isin.trim().toUpperCase() : "ticker:" + trade.ticker;
        const previous = holdings.get(key);
        if (trade.type === "Sell" && (!previous || trade.quantity - previous.quantity > 1e-10)) {
          const reason = fxReason("portfolio_missing_position");
          reviewedTrades.push({ trade, reason, ordinal: tradeOrdinals.get(trade)! });
          portfolioWarnings.push(fxReviewWarning(trade.reference, reason));
          continue;
        }
        const proposed = previous ? { ...previous } : {
          key,
          ticker: trade.ticker,
          isin: trade.isin,
          quantity: 0,
          total_cost_eur: 0,
          total_proceeds_eur: 0,
          realized_gain_loss_eur: 0,
          buy_count: 0,
          sell_count: 0,
        };
        let soldCost: number | null = null;
        let averageCost: number | null = null;

        if (trade.type === "Buy") {
          // Same basis as the ledger's investment debit: the share consideration
          // alone. `eur_amount` carries the trade fee inside it, and both fees are
          // expensed rather than capitalised — see the buy posting builder.
          proposed.total_cost_eur += trade.eur_amount - convertedTradeFee;
          proposed.quantity += trade.quantity;
          proposed.buy_count++;
        } else {
          // Sell: remove proportional cost basis using weighted average cost.
          //
          // Proceeds are stated on the same fee-exclusive consideration basis as
          // the cost above (and as Lightyear's own `Proceeds (EUR)`), which is not
          // one expression for both currencies, because `eur_amount` is not the
          // same quantity in the two cases. For a EUR sell it is the gross, which
          // IS the consideration. For an FX sell it is the euros that arrived —
          // already net of the trade fee, since the conversion is anchored on the
          // sell's net, and already net of the FX fee — so both are added back.
          // Subtracting the trade fee here, as this line used to do in both cases,
          // counted it twice for every FX sell.
          const proceeds = normalizedCurrency(trade.ccy) === "EUR"
            ? trade.eur_amount
            : trade.eur_amount + trade.fx_fee_eur + convertedTradeFee;
          proposed.total_proceeds_eur += proceeds;
          proposed.sell_count++;

          if (proposed.quantity > 0.000001) {
            averageCost = proposed.total_cost_eur / proposed.quantity;
            soldCost = averageCost * trade.quantity;
            proposed.realized_gain_loss_eur += proceeds - soldCost;
            proposed.total_cost_eur -= soldCost;
          }
          proposed.quantity -= trade.quantity;
        }

        if (averageCost === null && proposed.quantity > 0.000001) {
          averageCost = proposed.total_cost_eur / proposed.quantity;
        }
        const quantityUnits = quantityToSafeMicrounits(proposed.quantity);
        const remainingCostCents = moneyToSafeCents(proposed.total_cost_eur);
        const proceedsCents = moneyToSafeCents(proposed.total_proceeds_eur);
        const realizedCents = moneyToSafeCents(proposed.realized_gain_loss_eur);
        const soldCostCents = soldCost === null ? 0 : moneyToSafeCents(soldCost);
        const averageCostCents = averageCost === null ? 0 : moneyToSafeCents(averageCost);
        const previousRemainingCents = holdingRemainingCostCents.get(key) ?? 0;
        const previousRealizedCents = holdingRealizedCents.get(key) ?? 0;
        const previousActiveRemainingCents = previous && Math.abs(previous.quantity) >= 0.000001
          ? previousRemainingCents
          : 0;
        const proposedActiveRemainingCents = quantityUnits !== null && Math.abs(proposed.quantity) >= 0.000001
          ? remainingCostCents
          : 0;
        const nextPortfolioRemainingCents = remainingCostCents === null || proposedActiveRemainingCents === null
          ? null
          : replaceBoundedCents(portfolioRemainingCostCents, previousActiveRemainingCents, proposedActiveRemainingCents);
        const nextPortfolioRealizedCents = realizedCents === null
          ? null
          : replaceBoundedCents(portfolioRealizedCents, previousRealizedCents, realizedCents);

        if (
          quantityUnits === null || remainingCostCents === null || proceedsCents === null ||
          realizedCents === null || soldCostCents === null || averageCostCents === null ||
          nextPortfolioRemainingCents === null || nextPortfolioRealizedCents === null
        ) {
          const reason = fxReason("portfolio_arithmetic_overflow");
          reviewedTrades.push({ trade, reason, ordinal: tradeOrdinals.get(trade)! });
          portfolioWarnings.push(fxReviewWarning(trade.reference, reason));
          continue;
        }

        holdings.set(key, proposed);
        holdingRemainingCostCents.set(key, remainingCostCents);
        holdingRealizedCents.set(key, realizedCents);
        portfolioRemainingCostCents = nextPortfolioRemainingCents;
        portfolioRealizedCents = nextPortfolioRealizedCents;
        acceptedReadyTrades.push({ trade, convertedTradeFee });
      }

      const positions = Array.from(holdings.values()).map(h => {
        const qtyHeld = quantityToSafeMicrounits(h.quantity)! / 1_000_000;
        const remainingCostCents = holdingRemainingCostCents.get(h.key)!;
        const realizedCents = holdingRealizedCents.get(h.key)!;
        return {
          ticker: renderPortfolioTicker(h.ticker),
          isin: renderPortfolioIsin(h.isin),
          quantity_held: qtyHeld,
          remaining_cost_eur: remainingCostCents / 100,
          avg_cost_per_unit: qtyHeld > 0.000001
            ? moneyToSafeCents(h.total_cost_eur / h.quantity)! / 100
            : null,
          total_proceeds_eur: moneyToSafeCents(h.total_proceeds_eur)! / 100,
          realized_gain_loss_eur: realizedCents / 100,
          buys: h.buy_count,
          sells: h.sell_count,
          fully_sold: Math.abs(h.quantity) < 0.000001,
        };
      });

      const previewed = positions.map(position => ({
        ...position,
        state: position.fully_sold ? "closed" as const : "active" as const,
      }));
      const legacyPositions = previewed.map(({ state: _state, ...position }) => position);
      const active = legacyPositions.filter((_position, index) => previewed[index]!.state === "active");
      const closed = legacyPositions.filter((_position, index) => previewed[index]!.state === "closed");
      reviewedTrades.sort((left, right) => left.ordinal - right.ordinal);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            booked_basis: acceptedReadyTrades.map(({ trade, convertedTradeFee }) =>
              bookedBasisTradeDto(trade, convertedTradeFee)),
            previewed,
            skipped: skippedTrades.map(skippedTradeDto),
            review_required: reviewedTrades.map(({ trade, reason }) =>
              reviewRequiredTradeDto(trade, reason)),
            active_holdings: active,
            closed_positions: closed,
            totals: {
              active_positions: active.length,
              total_remaining_cost_eur: portfolioRemainingCostCents / 100,
              total_realized_gain_loss_eur: portfolioRealizedCents / 100,
              closed_positions: closed.length,
            },
            ...(portfolioWarnings.length > 0 && { warnings: portfolioWarnings }),
            note: "This analytical WAC preview uses the intrinsic readiness classifier and default cash-equivalent policy. " +
              "It does not prove journals, gains, accounts, or duplicates are ready. " +
              "Purchase costs here exclude separately identified trade fees. For monthly cost-method purchases use the archived monthly summary and ledger instead. " +
              "Run book_lightyear_trades as a dry run for authoritative booking readiness. " +
              "For sales, book_lightyear_trades can calculate FIFO or moving weighted average from reconciled holdings. " +
              "Only sales at the broker's cost require the separate Capital Gains CSV, exported with the company's method (FIFO or average cost).",
          }),
        }],
      };
    }
  );
}
