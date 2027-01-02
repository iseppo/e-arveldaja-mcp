import { dirname } from "node:path";
import { isPosting } from "../lightyear/journal-evidence.js";
import { addUtcDays } from "../date-utils.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Journal } from "../types/api.js";
import { resolveFxAccount } from "../account-resolution.js";
import { dayAfter } from "../financial-period.js";
import { resolveBundleStorePath, withBundleLock } from "../accounting-rules.js";
import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT } from "../accounting-defaults.js";
import { batch } from "../annotations.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { storedSourceBindings } from "../file-input-snapshot.js";
import { fxOutcomeKey, readFrozenFxOutcomes, replayApplicableFx, resolveFrozenFxOutcomes, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";
import { isOpeningBalanceJournal } from "../opening-balance-journal.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { PlanData, PlanRecord } from "../plan-store.js";
import { isStrictDate } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { accountFacts, balanceDigest, brokerlessFact, evidenceDigest, factKey, factsOf, isOfAccount, openWrites, openWritesText, removeFacts, type AccountFact, type AccountScope, type LotsFact, type StartFact, type ValuationFact } from "../lightyear/account-facts.js";
import { CostBasisError, COST_METHOD_NAMES } from "../lightyear/cost-basis.js";
import { earlierPeriods } from "../lightyear/cost-method.js";
import { COST_METHOD_PERIODS_FILE, costMethodPeriods, periodAt, periodRecords, storedPeriods, type CostMethodPeriod } from "../lightyear/cost-method-periods.js";
import { brokerSnapshot, ordersEvidence, reviewedDocumentDigest, reviewedLedgerDigest, startDigest, VALUATION, type EntryQuestion } from "../lightyear/coverage.js";
import { isCashEquivalentTicker, lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "../lightyear/csv.js";
import { earlierHeld, lostValuations } from "../lightyear/earlier-records.js";
import { openingIncomeReview } from "../lightyear/opening-income.js";
import { openingTradeHints } from "../lightyear/opening-trade-hints.js";
import { openingAnomalies, type OpeningAnomalies } from "../lightyear/opening-anomalies.js";
import { historicalReviewSchema, referenceConflict } from "../lightyear/opening-conflicts.js";
import { bindClosedLots, closedAccountIssue, closedActivityDigest, closedPredecessorIssue, closedScopeIssue } from "../lightyear/closed-period.js";
import { closedAccountsDigest } from "../lightyear/closed-accounts.js";
import { closedPeriodSchema, reconcileClosedPeriod, type ClosedPeriodPreview } from "../lightyear/closed-reconciliation.js";
import { checkHistoricalPositions, type HistoricalPositionsPreview } from "../lightyear/historical-positions.js";
import { residualNotes } from "../lightyear/replay.js";
import { positionsDigest } from "../lightyear/positions.js";
import { describeFeeMethod, FEE_TREATMENTS, feeMethodAt, planFeeMethod, savedFeeMethods, type FeeMethodPlan, type FeeMethodView } from "../lightyear/fee-method.js";
import { FX_REVIEW_MESSAGES, KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency, type FxReviewCode, type FxReviewReason } from "../lightyear/fx.js";
import { activityHelp, activitySchema, HISTORY_FROM, historyGap } from "../lightyear/mcp-activity.js";
import { historicalCloseSchema, checkHistoricalClose } from "../lightyear/historical-close.js";
import { coveredThrough, inOverlap, latestRows, movementRecords, movementStore, neededFrom, savedMovements, withReading, type Reading } from "../lightyear/movement-list.js";
import { claimOf, coveredAccounts } from "../lightyear/numbers.js";
import { endOfDaySeconds } from "../lightyear/pool-order.js";
import type { LyPosting } from "../lightyear/projection-types.js";
import { HISTORICAL_REVIEW_CHANGED, incomeAccounts, incomeRates, investmentAccounts, openingCoverage, openRun, rowsForOpening, valuedRun, type Run } from "../lightyear/run.js";
import { completeFrom } from "../lightyear/settlement.js";
import { isWholeHistory, lastEntryDay, rowName, startOf } from "../lightyear/start.js";
import { statementPool } from "../lightyear/statement-events.js";
import { checkSweeps } from "../lightyear/pool-statement.js";
import { getStatementRowCashDelta, openingReplayRows } from "../lightyear/statement-cash.js";
import { replayUsdOpening, usdCentsToEurCents, USD_POOL_REVIEW_MESSAGES, type OpeningReplayFailure, type OpeningReplaySummary } from "../lightyear/usd-pool.js";
import { executeLightyearJournals, executionNotes } from "./lightyear-executor.js";
import { draftConfirmationFields, pendingDrafts, type LightyearDraftConfirmationFields } from "./lightyear-payloads.js";
import { buildLightyearExecutionPlanInput, LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN, lightyearFxRevaluationCommandId } from "./lightyear-plan.js";
import {
  answerShape, approvedEvidence, consumePlan, executeLocked, fileInputSource, invalidArguments, LIGHTYEAR_ACCOUNT_RE, planDrift, planErrorResult, readActivity, readingNotes, readSource,
  needsBooking, outdatedNotes, runOf, scopeOf, sourceIdentityRecord, stillOpen, validateProjectedPostings, type LightyearToolContext, type Source,
} from "./lightyear-support.js";

import { openingDecision, type HistoricalCloseEvidence, type OpeningCarryingValue } from "./lightyear-opening-decision.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";
export type { OpeningCarryingValue } from "./lightyear-opening-decision.js";

/** A first visible deposit is not proof of a first deposit. Check both the books and the dates actually read. */
function openingHistory(reading: Reading, through: string, previous: StartFact | undefined, asOf: string, scope: AccountScope, journals: Journal[]) {
  if ((!previous || through < asOf) && reading.from > addUtcDays(through, 1)) return;
  // An INITIAL entry sums up what came before its day, so on the first day read it stands for earlier movements as well.
  // It can lack the dimension, and then nobody knows whose balance it is.
  const earlier = previous?.first_movement && previous.first_movement < reading.from || journals.some(j => {
    const day = j.effective_date.slice(0, 10), initial = isOpeningBalanceJournal(j);
    return j.registered && !j.is_deleted && (day < reading.from || initial && day === reading.from) &&
      j.postings?.some(p => isPosting(p, scope.broker_account, scope.broker_dimension_id) || initial && !!p.amount && isPosting(p, scope.broker_account));
  });
  if (!earlier && (!previous || reading.from <= previous.as_of || previous.usd_cents === 0 && !previous.first_movement)) return "full";
  if (previous) return "since";
}

/**
 * Books' USD carrying value at as_of = registered broker account/dimension balance at as_of minus the EUR
 * position Lightyear shows (EUR cash + BRICEKSP units at 1.00, replayed from the statement like the USD).
 * Difference = carrying value − target_eur. Shown for comparison, never booked.
 */
function openingCarryingValue(
  unread: boolean,
  rows: readonly AccountStatementRow[] | undefined,
  asOf: string,
  scope: AccountScope,
  journals: Journal[],
  start: StartFact,
  initial?: StartFact["eur_position"],
  close?: { input: z.infer<typeof historicalCloseSchema>; account_digest: string; savingsInstruments: ReadonlyMap<string, string>; allowSuccessfulReplay: boolean },
): OpeningCarryingValue {
  const unavailable = (reason: Extract<OpeningCarryingValue, { carrying_value_unavailable: unknown }>["carrying_value_unavailable"]["reason"], message: string): OpeningCarryingValue =>
    ({ carrying_value_unavailable: { reason, message } });
  if (!rows) return unavailable("eur_replay_unproven", "The reading does not establish a continuous history. Read from the first deposit through the opening date to compare the carrying value.");
  const asOfTs = endOfDaySeconds(asOf);
  const replayRows = openingReplayRows(rows);
  const eur = replayUsdOpening(replayRows, asOfTs, KNOWN_CASH_EQUIVALENT_TICKERS, "EUR", initial);
  let position: NonNullable<StartFact["eur_position"]>;
  let historical: HistoricalCloseEvidence | undefined;
  if (eur.ok && !close?.allowSuccessfulReplay) {
    if (close) return unavailable("eur_replay_unproven", "EUR replay succeeded. Omit historical_close and use the ordinary opening preview.");
    position = eur.value;
  } else {
    const failure = eur.ok ? undefined : eur.failure;
    const checked = close && (!failure || failure.reason === "negative_cash") ? checkHistoricalClose(close.input, {
      as_of: asOf, account_digest: close.account_digest, savingsInstruments: close.savingsInstruments, rows: replayRows, usd_cents: start.usd_cents,
      allowSuccessfulReplay: close.allowSuccessfulReplay,
    }) : undefined;
    if (!checked?.ok) {
      if (!failure) return unavailable("eur_replay_unproven", checked?.message ?? "Check the closing cash and savings balances.");
      const at = failure.ts === null ? `row index ${failure.row_index}` : new Date(failure.ts * 1000).toISOString();
      return { carrying_value_unavailable: {
        reason: "eur_replay_unproven", replay_failure: failure,
        message: `EUR replay stopped at ${at} (${failure.reason}). ${checked?.message ?? "Check the statement's cash and BRICEKSP movements at that point."}`,
      } };
    }
    position = checked;
    historical = { source: "getBalanceHistory", date: asOf, eur_cash: checked.cash_cents / 100,
      eur_savings: checked.fund_units_cents / 100, usd_holding: start.usd_cents / 100, ...(failure && { replay_failure: failure }) };
  }
  const otherCash = new Map<string, number>();
  for (const row of replayRows) {
    const ccy = row.ccy.trim().toUpperCase();
    if (row.ts === null || row.ts > asOfTs || ccy === "EUR" || ccy === "USD" || row.cash_delta === null) continue;
    otherCash.set(ccy, (otherCash.get(ccy) ?? 0) + row.cash_delta);
  }
  const other = [...otherCash].filter(([, amount]) => Math.abs(amount) >= 0.005).map(([ccy]) => ccy);
  if (other.length > 0) return unavailable("other_currency_cash", `Lightyear holds ${other.join(", ")} cash at as_of, which the broker balance carries at an unknown EUR value.`);
  if (unread) return unavailable("journals_unreadable", "The journals could not be read; compare the broker balance by hand (compute_account_balance).");
  const broker = { account: scope.broker_account, ...(scope.broker_dimension_id === null ? {} : { dimensionId: scope.broker_dimension_id }) };
  let brokerCents = 0;
  let hasBrokerPosting = false;
  try {
    if (broker.dimensionId !== undefined && journals.some(j => isOpeningBalanceJournal(j) && j.registered && !j.is_deleted && j.effective_date <= asOf
      && (j.postings ?? []).some(p => isPosting(p, broker.account) && verifiedPostingEurAmount(p, j) !== 0))) {
      return unavailable("opening_balance_unattributed", "The API INITIAL opening balance posts to the broker account without a dimension, so the dimension's balance is incomplete.");
    }
    for (const posting of listAccountDimensionPostings(journals, broker.account, { dateTo: asOf, dimensionId: broker.dimensionId })) {
      if ((posting.accounts_dimensions_id ?? null) !== scope.broker_dimension_id) continue;
      if (posting.amount !== 0) hasBrokerPosting = true;
      brokerCents += Math.round(posting.amount * 100) * (posting.type === "D" ? 1 : -1);
      if (close && !Number.isSafeInteger(brokerCents)) return unavailable("posting_eur_amount_unverified", "The broker balance cannot be compared in whole cents.");
    }
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("posting_eur_amount_unverified:"))) throw error;
    return unavailable("posting_eur_amount_unverified", "Verify the EUR value of broker postings before comparing the opening balance.");
  }
  if (close && !hasBrokerPosting) return unavailable("broker_ledger_missing", "No registered postings were found on this broker account and dimension. A zero balance alone cannot verify the opening.");
  const eurCents = position.cash_cents + position.fund_units_cents;
  start.eur_position = { cash_cents: position.cash_cents, fund_units_cents: position.fund_units_cents };
  const carrying = brokerCents - eurCents;
  return {
    books_carrying_value: carrying / 100,
    carrying_value_difference: (carrying - start.eur_cents) / 100,
    carrying_value_basis: { broker_balance_eur: brokerCents / 100, lightyear_eur_cash: eurCents / 100 },
    ...(historical ? { historical_close: historical } : {}),
  };
}


export type LightyearFxRevaluationStatus =
  | "would_store_opening" | "opening_stored"
  | "would_create" | "created" | "not_created" | "indeterminate"
  | "would_record_checkpoint" | "checkpoint_recorded"
  | "would_drop" | "dropped"
  | "already_booked" | "review";

/** Movements up to the start that no known entry books, of one kind and year. `total`: their amounts without a sign. */
const notBookedKinds = ["trades", "income", "conversions", "other"] as const;
type NotBookedKind = typeof notBookedKinds[number];
interface NotBookedGroup { kind: NotBookedKind; year: string; count: number; total: Record<string, number> }

export type LightyearFxRevaluationPayload = Partial<LightyearDraftConfirmationFields> & {
  /** Movements after the start that nothing books yet, and what the owner should know. */
  warnings?: string[];
  needs_decision?: EntryQuestion[];
  mode: "DRY_RUN" | "EXECUTED";
  operation: "opening" | "revalue" | "drop";
  status: LightyearFxRevaluationStatus;
  as_of: string;
  pool: AccountScope | null;
  usd_amount?: number;
  carrying_eur?: number;
  target_eur?: number;
  fx_amount?: number;
  ecb?: { rate: string; rate_date: string; requested_date: string; fx_rate_text: string };
  document_number?: string;
  journal_id?: number;
  postings?: LyPosting[];
  replay?: OpeningReplaySummary;
  historical_close?: HistoricalCloseEvidence & { proximity_only_count?: number; proximity_examples?: string[] };
  opening_anomalies?: OpeningAnomalies;
  historical_review_id?: string;
  historical_review?: HistoricalPositionsPreview & { resolved_count: number; journal_ids: number[] };
  closed_period?: ClosedPeriodPreview & { review_id: string };
  /** Opening: what the records of an earlier version hold at as_of. */
  earlier_records?: { usd: number; eur: number };
  not_booked_count?: number;
  not_booked_by_year?: NotBookedGroup[];
  /** Opening preview only. Counts and pages use movement keys. One income key can have several statement rows. */
  not_booked_view?: { year?: string; kind?: NotBookedKind; count: number; page: number; page_size: number; pages: number; page_income_rows?: number };
  not_booked_income?: ReturnType<typeof openingIncomeReview>["not_booked_income"];
  /** Review only. A journal suggestion never changes booking coverage. */
  trade_journal_hints?: Array<{ reference: string; journal_id: number }>;
  income_deduction_summary?: ReturnType<typeof openingIncomeReview>["income_deduction_summary"];
  not_booked?: string[];
  /** Latest ten unverified movement keys across the entire opening, newest first. */
  latest_not_booked?: string[];
  /** Opening: the company's cost method so far, as earlier versions show it. It is saved with the start. */
  cost_method?: Array<{ method: string; from: string | null }>;
  /** Opening: the owner's choice for purchase fees, in plain words. It is saved with the start. */
  purchase_fee_method?: FeeMethodView;
  /** Opening dry run: the books' USD carrying value and its difference to target_eur (shown, not booked). */
  books_carrying_value?: number;
  carrying_value_difference?: number;
  carrying_value_basis?: { broker_balance_eur: number; lightyear_eur_cash: number };
  carrying_value_unavailable?: { reason: string; message: string; replay_failure?: OpeningReplayFailure };
  review_reason?: { code: FxReviewCode; message: string; detail?: string };
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

const usd = (cents: number) => (cents / 100).toFixed(2), PAGE = 100, INCOME_PAGE = 20, MAX_INCOME_ROWS = 200;

const yearOf = (row: AccountStatementRow) => parseLightyearDate(row.date).slice(0, 4);
const kindOf = ({ type }: AccountStatementRow): NotBookedKind => type === "Buy" || type === "Sell" ? "trades" : type === "Conversion" ? "conversions" : ["Distribution", "Dividend", "Interest", "Reward"].includes(type) ? "income" : "other";
const openingAmountsNote = "Individual rows show signed statement cash. not_booked_by_year sums absolute net amounts by currency.";

function cashName(row: AccountStatementRow): string {
  const delta = getStatementRowCashDelta(row);
  if (!delta) return `${sandboxExternalText(row.reference)} (cash amount unavailable)`;
  return rowName(delta.amount === row.net_amount ? row : { ...row, net_amount: delta.amount });
}

interface OpeningMovement { row: AccountStatementRow; members: AccountStatementRow[]; ts: number }

/** Page whole movement keys, including both conversion legs and repeated income. */
function openingMovements(rows: readonly AccountStatementRow[]): OpeningMovement[] {
  const groups = new Map<string, OpeningMovement>();
  for (const row of rows) {
    const group = groups.get(row.reference);
    if (group) { group.members.push(row); continue; }
    const day = parseLightyearDate(row.date);
    const ts = lightyearTimestampSeconds(row.date) ?? (isStrictDate(day) ? Date.parse(day) / 1000 : -Infinity);
    groups.set(row.reference, { row, members: [row], ts });
  }
  return [...groups.values()].sort((a, b) => b.ts - a.ts || a.row.reference.localeCompare(b.row.reference));
}

function movementName({ row, members }: OpeningMovement): string {
  if (members.length === 1) return cashName(row);
  const key = sandboxExternalText(row.reference);
  if (members.length === 2 && members.every(leg => leg.type === "Conversion")) {
    const day = parseLightyearDate(row.date);
    const amounts: string[] = [], fees: string[] = [];
    for (const leg of [...members].sort((a, b) => a.net_amount - b.net_amount)) {
      const cash = getStatementRowCashDelta(leg);
      if (!cash) { amounts.push("cash amount unavailable"); continue; }
      const currency = /^[A-Z]{3}$/.test(cash.currency) ? cash.currency : sandboxExternalText(cash.currency);
      amounts.push(`${cash.amount > 0 ? "+" : ""}${cash.amount.toFixed(2)} ${currency}`);
      if (leg.fee) fees.push(` (fee ${leg.fee.toFixed(2)} ${currency} included)`);
    }
    return `${key} (${isStrictDate(day) ? day : sandboxExternalText(day)} Conversion ${amounts.join(" / ")}${fees.join("")})`;
  }
  const label = kindOf(row) === "income" ? "income rows" : "rows";
  return `${key} (${members.length} ${label} sharing one movement key)`;
}

function groupsOf(rows: readonly AccountStatementRow[]): NotBookedGroup[] {
  const groups = new Map<string, NotBookedGroup>(), counted = new Set<string>();
  for (const row of rows) {
    const kind = kindOf(row), year = yearOf(row), group = groups.get(kind + year) ?? { kind, year, count: 0, total: {} }, currency = normalizedCurrency(row.ccy);
    if (!counted.has(row.reference)) group.count++;
    counted.add(row.reference);
    group.total[currency] = Math.round(((group.total[currency] ?? 0) + Math.abs(row.net_amount)) * 100) / 100;
    groups.set(kind + year, group);
  }
  return [...groups.values()].sort((a, b) => a.year.localeCompare(b.year) || a.kind.localeCompare(b.kind));
}

export function registerLightyearFxRevaluation(server: McpServer, { api, runtimeSafetyContext, deps, bundleRequirement }: LightyearToolContext): void {
  registerTool(server, "book_lightyear_fx_revaluation",
    "Preview by default. Opening records the owner's confirmed end-of-day USD balance (cash plus ICSUSSDP) and its EUR value. No journal is created. Show not_booked_by_year and the carrying value comparison before approval. If unavailable, read from the first deposit or check the balance by hand. Only movements after the start can be booked. Revalue checks expected_usd_holding against the replay and posts the difference from the ECB value on fx_account (default 8500) under LY-FX:<account>:USD:<as_of>. At zero USD the target is zero EUR. With no difference the approval is saved without a journal. A changed balance requires a fresh review. Drop withdraws a valuation without a live journal." + bundleRequirement,
    {
      mode: z.enum(["opening", "revalue", "drop"]).optional().describe("opening confirms the start. Repeat it on the same day if older broker postings changed. revalue (default) values the USD, including a zero balance with EUR left. drop withdraws a valuation without a live journal. Use no file for drop."),
      file_path: z.string().optional().describe(`AccountStatement path/base64 input. ${INLINE_INPUT_LIMIT_NOTE} For opening best from the account's first day. Provide exactly one of file_path, file_ref or mcp_activity.`),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Instead of the file. revalue: a period through as_of or later. opening: read from 2020-01-01. Requires lightyear_account."),
      as_of: z.string().describe("Opening date or reporting date (YYYY-MM-DD, end of day)."),
      expected_usd_holding: z.number().optional().describe("USD cash + ICSUSSDP value Lightyear shows for as_of. Required for revalue. For opening only when the reading does not show it. If it does, both must agree."),
      historical_close: historicalCloseSchema.optional().describe("First opening after temporary negative EUR cash or repeated references, or replacing a reviewed opening. Pass the selected listAccounts account_id and the as_of day's date, cash and savings from getBalanceHistory with full MCP activity from 2020-01-01. No carrying or residual override."),
      historical_review: historicalReviewSchema.optional().describe("Only after the owner checked historical_review_id. Pass it as review_id with each repeated document's journal IDs linked to distinct movement keys, and independent closing positions. Never confirms a journal or marks a movement booked."),
      closed_period: closedPeriodSchema.optional().describe("Opening only. With historical_close, fresh full MCP activity and zero ending USD, reconcile original Account Statement CSV (statement_path or statement_ref), registered purchase FIFO and documented offsets. Preview without approval first. No historical journals change."),
      residual_eur: z.number().optional().describe("Opening only. Part of carrying_eur left when USD last reached zero, still awaiting valuation. Give the signed EUR amount so it stays separate from the cost of new USD."),
      carrying_eur: z.number().optional().describe("Opening only. The signed EUR carrying value in the books, including any balance left at zero USD until valuation."),
      not_booked_page: z.number().int().min(1).optional().describe(`Opening preview. Each page lists ${INCOME_PAGE} movement keys for not_booked_kind="income" or ${PAGE} otherwise. Filters default to page 1.`),
      not_booked_year: z.union([z.string().regex(/^[1-9]\d{3}$/), z.number().int().min(1000).max(9999)]).optional().describe("Opening preview only. List one calendar year (YYYY) from not_booked_by_year. Approval covers all years and kinds."),
      not_booked_kind: z.enum(notBookedKinds).optional().describe("Opening preview only. List one kind from not_booked_by_year. Income includes gross, net, tax and fees in not_booked_income. Omit filters when executing."),
      income_tax_account: z.number().int().positive().optional().describe("Opening income preview only. Account for comparing withheld tax. No default. Omit when executing."),
      income_fee_account: z.number().int().positive().optional().describe(`Opening income preview only. Account for comparing fees (default ${DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT}). Omit when executing.`),
      broker_account: z.number().describe("Broker cash account holding the USD (e.g. 1020 / 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      fx_account: z.number().optional().describe("FX gain/loss account (default: auto-detect 'Kasum/kahjum valuutakursi muutustest' / Profit (loss) from exchange rate differences, standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) when the statement's file name does not carry it."),
      ...answerShape,
      dry_run: z.boolean().optional().describe("Preview without writing (default true)"),
      plan_handle: z.string().optional().describe("Required for dry_run=false. Preview again if supporting journals or confirmed records changed."),
    },
    { ...batch, openWorldHint: true, title: "Revalue Lightyear USD" },
    async ({ file_path, file_ref, mcp_activity, not_booked_page, not_booked_year, not_booked_kind: kind, income_tax_account, income_fee_account, dry_run, plan_handle, ...args }) => {
      const operation = args.mode ?? "revalue", { as_of, broker_account, broker_dimension_id, lightyear_account, historical_close, historical_review, closed_period } = args;
      // These only select rows for display. Keep the plan and its fingerprint independent of the view.
      const year = not_booked_year?.toString(), filtered = year !== undefined || kind !== undefined;
      if (filtered && (operation !== "opening" || dry_run === false)) return invalidArguments("Use not_booked_year and not_booked_kind only in an opening preview. Omit them when executing the complete opening.");
      if (kind !== "income" && (income_tax_account !== undefined || income_fee_account !== undefined)) return invalidArguments("Use income_tax_account and income_fee_account only in an opening preview with not_booked_kind set to income. Omit both when executing.");
      const feeAccount = income_fee_account ?? DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT;
      if (!isStrictDate(as_of)) return invalidArguments("as_of must be a calendar date YYYY-MM-DD.");
      const expected = args.expected_usd_holding === undefined ? null : moneyToSafeCents(args.expected_usd_holding), ownValue = args.carrying_eur === undefined ? null : moneyToSafeCents(args.carrying_eur);
      const remainder = args.residual_eur === undefined ? undefined : moneyToSafeCents(args.residual_eur);
      if (historical_review !== undefined && (!historical_close || !historicalReviewSchema.safeParse(historical_review).success)) {
        return invalidArguments("Use historical_review only with historical_close, the owner's confirmed links and end-of-day positions.");
      }
      if (closed_period !== undefined && (!historical_close || historical_review || args.own_entries || args.not_booked ||
          !closedPeriodSchema.safeParse(closed_period).success || !!closed_period.statement_path === !!closed_period.statement_ref)) {
        return invalidArguments("Use closed_period with historical_close and exactly one original statement_path or statement_ref. Omit historical_review, own_entries and not_booked.");
      }
      if (historical_close && (operation !== "opening" || !mcp_activity || args.carrying_eur !== undefined || remainder !== undefined)) {
        return invalidArguments("Use historical_close only for an opening with mcp_activity. Omit carrying_eur and residual_eur.");
      }
      if (historical_close && args.expected_usd_holding !== undefined && (expected === null || expected < 0)) return invalidArguments("Give expected_usd_holding as a nonnegative amount in USD with cents.");
      if (remainder === null || (remainder !== undefined && (operation !== "opening" || ownValue === null || !Number.isSafeInteger(ownValue - remainder)))) return invalidArguments("Use residual_eur only with the total carrying_eur in an opening. Give both amounts in EUR with cents.");
      if (operation === "revalue" && (expected === null || expected < 0)) return invalidArguments("expected_usd_holding (USD cash + ICSUSSDP value Lightyear shows for as_of) is required for mode \"revalue\".");
      if (args.carrying_eur !== undefined && (operation !== "opening" || ownValue === null)) return invalidArguments("carrying_eur is an amount in EUR and is used only with mode \"opening\".");
      const { activity, input, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity), hasFile = file_path !== undefined || file_ref !== undefined;
      if (operation === "drop" && (mcp_activity !== undefined || hasFile)) return invalidArguments("mode \"drop\" needs no file and no activity.");
      if (mcp_activity !== undefined && (!activity || !activity.evidence.current_coverage || !lightyear_account || hasFile)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") + "Pass activity read through today UTC (booked_through = today) and lightyear_account. Omit files. " + activityHelp);
      }
      const normalizedArgs = stripUndefinedDeep({ ...args, ...(activity ? { mcp_activity: activity.evidence } : {}),
        ...(historical_close ? { historical_close: evidenceDigest(stripUndefinedDeep(historical_close)) } : {}),
        ...(historical_review ? { historical_review: evidenceDigest(stripUndefinedDeep(historical_review)) } : {}),
        ...(closed_period ? { closed_period: evidenceDigest(stripUndefinedDeep(closed_period)) } : {}),
        mode: operation, lightyear_account: lightyear_account?.toUpperCase() }) as PlanRecord;

      const initialChart = await api.readonly.getAccounts(), fxAccount = resolveFxAccount(initialChart, args.fx_account);
      const accountErrors = validateAccounts(initialChart, [
        { id: broker_account, label: "Broker account", rejectEquity: true },
        ...(income_tax_account !== undefined ? [{ id: income_tax_account, label: "Income tax account", rejectEquity: true }] : []),
        ...(income_fee_account !== undefined ? [{ id: income_fee_account, label: "Income fee account", rejectEquity: true }] : []),
        ...(operation === "revalue" ? [{ id: fxAccount, label: "FX account", rejectEquity: true }] : []),
      ]);
      if (kind === "income" && (broker_account === feeAccount || broker_account === income_tax_account)) {
        accountErrors.push("Choose another account than broker cash for withheld tax and fees.");
      }
      if (operation === "revalue" && fxAccount === broker_account) accountErrors.push("Choose separate broker cash and FX gain or loss accounts.");
      if (accountErrors.length > 0) return toolError({ error: "Account validation failed", details: accountErrors });

      type Shown = Omit<LightyearFxRevaluationPayload, "mode" | "operation" | "as_of" | "pool">;
      /** `execute`: what the approved plan does. Without it there is nothing to approve. */
      interface Result { shown: Shown; scope: AccountScope | null; source?: Source; fxOutcomes?: FrozenFxOutcomes; command?: { title: string; postings: LyPosting[]; document_number: string }; bound?: unknown; execute?: () => Promise<Shown> }
      const review = (scope: AccountScope | null, reason: FxReviewCode | FxReviewReason, detail?: string, more: Partial<Shown> = {}): Result => {
        const { code, message } = typeof reason === "string" ? { code: reason, message: FX_REVIEW_MESSAGES[reason] } : reason;
        return { scope, shown: { ...more, status: "review", review_reason: { code, message, ...(detail === undefined ? {} : { detail }) }, note: ["Resolve the review and re-run the dry run before booking.", more.note].filter(Boolean).join(" ") } };
      };
      const ecbOf = (outcomes: FrozenFxOutcomes) => {
        const outcome = replayApplicableFx(outcomes, "USD", as_of);
        return outcome.ok ? { ecb: { rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, requested_date: outcome.rate.requested_date, fx_rate_text: `${outcome.rate.rate} USD/EUR ECB ${outcome.rate.rate_date}` } } : {};
      };
      const notSettled = (through: string) => `Everything up to ${through} is known in this reading, but not ${as_of}. Everything dated up to ${as_of} has settled on ${completeFrom(as_of)}. Repeat this with a reading made on that day or later` +
        (activity ? "." : ", with a file that goes on for at least 7 days after it, or with statement_exported_on when the owner knows the day of the export.");

      // ---- The start ----------------------------------------------------------
      const openingReview = review;
      const opening = async (source: Source, scope: AccountScope, frozen: FrozenFxOutcomes | undefined, statement?: Source): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        let anomalies: OpeningAnomalies | undefined;
        const review: typeof openingReview = (account, reason, detail, more) => openingReview(account, reason, detail,
          { ...(anomalies && { opening_anomalies: anomalies }), ...more });
        // A narrow window may parse even when the history it would exclude does not.
        let reading: Reading;
        try { reading = source.reading(undefined); }
        catch (error) {
          if (!(error instanceof CostBasisError)) throw error;
          return review(scope, "usd_pool_opening_day", `Cannot verify movements in the full activity history. ${error.message}`);
        }
        if (as_of > reading.through) return review(scope, "usd_pool_opening_day", `${notSettled(reading.through)} The start can now be ${reading.through} or an earlier day.`);
        const saved = startOf(scope), reviewed = saved?.historical_review;
        const scopeIssue = closedScopeIssue(scope, activity?.evidence.account_digest, !!closed_period);
        if (scopeIssue) return review(scope, "usd_pool_opening_day", scopeIssue);
        if (reviewed?.closed_period && !closed_period)
          return review(scope, "usd_pool_opening_day", "Repeat the full closed_period review to replace this opening.");
        if (reviewed && activity && activity.evidence.account_digest !== reviewed.account_digest)
          return review(scope, "usd_pool_opening_day", "Use the original Lightyear account of the reviewed opening.");
        // On execution read the chart used for the proof under the same lock as the ledger.
        const chart = closed_period ? await api.readonly.getAccounts({ fresh: true }) : initialChart;
        const journals = await api.journals.listAllWithPostings(undefined, { fresh: true }), { open, done } = openWrites(journals, coveredAccounts(chart), args.not_booked);
        if (open.length) return { error: planErrorResult("lightyear_write_unfinished", openWritesText(open)) };
        const changedReview = reviewed && reviewedLedgerDigest(journals, scope, reviewed.as_of, reviewed) !== reviewed.ledger_sha256;
        if (saved && as_of < saved.as_of) return review(scope, "usd_pool_opening_exists", saved.as_of);
        if (changedReview && (!historical_close || as_of !== saved!.as_of)) {
          return review(scope, "usd_pool_opening_day", "The reviewed ledger changed. Repeat historical_close and the full review at " + saved!.as_of + ".");
        }
        // Replacing a start discards its lots. Only a new full review can replace a reviewed set.
        if (reviewed && !historical_close) {
          return review(scope, "usd_pool_opening_day", "Keep the reviewed opening for ordinary bookings. To replace it, repeat historical_close and the FIFO review with fresh full activity for the original Lightyear account.");
        }
        const previous = reviewed ? undefined : saved;
        if (historical_close && (previous || !activity || reading.from !== HISTORY_FROM)) {
          return review(scope, "usd_pool_opening_day", `Use historical_close only for a first opening or a renewed historical review with all Lightyear activity from ${HISTORY_FROM}.`);
        }
        const earlier = lastEntryDay(journals, scope, "earlier");
        if (earlier && as_of < earlier) return review(scope, "usd_pool_opening_day", `Earlier versions booked entries dated up to ${earlier}. Choose that day or a later one${earlier > reading.through ? `, from ${completeFrom(earlier)} on` : ""}.`);
        const month = journals.find(journal => { const claim = journal.is_deleted ? undefined : claimOf(String(journal.document_number ?? "")); return claim?.kind === "month" && claim.account.toUpperCase() === scope.lightyear_account && claim.month === as_of.slice(0, 7); });
        if (month && as_of < month.effective_date.slice(0, 10)) return review(scope, "usd_pool_opening_day", `Journal ${month.id} books the whole month of ${as_of}. Choose the last day of that month or a day before it.`);

        // The USD held: all movements of an account from its first day, or those since the start before this one.
        const sinceDay = previous?.as_of ?? as_of, through = coveredThrough(scope, sinceDay);
        const known = withReading(savedMovements(scope), reading, sinceDay, through);
        const all = rowsForOpening(known.list, reading, as_of, known.outdated);
        const given = args.own_entries;
        const opened = previous ? await openRun({ api, scope, reading, given, valuation: as_of, ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) }) : undefined;
        if (opened && "code" in opened && opened.code === HISTORICAL_REVIEW_CHANGED) return review(scope, "usd_pool_opening_day", opened.message);
        const run = opened && !("code" in opened) ? opened : undefined;
        const { coverage, start: from, evidence, rates, banks, scanAvailable, dimensions: scannedDimensions } = run?.evidence
          ? { ...run, banks: undefined, scanAvailable: false, dimensions: undefined, evidence: run.evidence }
          : await openingCoverage({ api, scope, rows: all, journals, reading, chart, fresh: !!closed_period,
            previous: previous && { start: previous, list: known.list }, frozen, ecb: deps.ecb, given });
        if (coverage.accountConflict) return review(scope, "usd_pool_opening_day", coverage.accountConflict);
        if (coverage.issue) return { error: planErrorResult("lightyear_own_entries", coverage.issue + " Remove the invalid answer and preview again.") };
        if (historical_close && given?.some(answer => !coverage.answers.some(saved => saved.journal_id === answer.journal_id))) {
          return { error: planErrorResult("lightyear_own_entries", "A supplied answer no longer matches the journal and movements. Remove the stale answer and preview again.") };
        }
        const beforeStart = (j: Journal) => j.effective_date.slice(0, 10) <= as_of;
        const throughDay = evidence.journals.filter(beforeStart), drafts = evidence.drafts.filter(j => beforeStart(j) && coverage.journalStates.get(j.id!) !== "excluded");
        if (!previous) anomalies = openingAnomalies(all, throughDay, scope, investmentAccounts(chart));
        if (drafts.length) return review(scope, "usd_pool_event_unregistered", `Journal(s) ${drafts.map(row => row.id).slice(0, 20).join(", ")}`, {
          needs_decision: coverage.questions.filter(q => drafts.some(j => j.id === q.journal_id)),
          carrying_value_unavailable: { reason: "unregistered_drafts", message: USD_POOL_REVIEW_MESSAGES.usd_pool_event_unregistered },
        });
        // A vanished movement only survives if the owner says an entry books it.
        const upTo = all.filter(({ reference }) => {
          const state = coverage.of(reference);
          return known.list.get(reference)?.changed !== "gone" || (state.state === "booked" && state.by === "owner");
        });
        const first = upTo.map(row => parseLightyearDate(row.date)).sort()[0];
        let history = openingHistory(reading, through, previous, as_of, scope, journals);
        // Full-history replay would otherwise treat the last file received as
        // the latest export, even when the movement is still disputed.
        if (all.some(row => normalizedCurrency(row.ccy) === "USD" && known.list.get(row.reference)?.undatedUntil &&
          coverage.of(row.reference).state === "disputed")) history = undefined;
        // A missing movement that supported the previous opening makes both
        // replaying from zero and carrying that opening forward unreliable.
        if (previous?.before.some(key => !known.list.has(key))) history = undefined;
        // A later first deposit cannot explain an existing USD balance.
        // The earliest previously observed row alone cannot prove inception.
        if (previous && history === "full" && previous.usd_cents !== 0) {
          const prefix = upTo.filter(row => parseLightyearDate(row.date) <= sinceDay);
          const opening = isWholeHistory(prefix) && replayUsdOpening(openingReplayRows(prefix), endOfDaySeconds(sinceDay), KNOWN_CASH_EQUIVALENT_TICKERS);
          if (!opening || !opening.ok || opening.value.usd_cents !== previous.usd_cents) {
            // A conflicting USD prefix of uncertain completeness cannot prove
            // either quantity. Leave the choice to the owner.
            history = prefix.some(row => normalizedCurrency(row.ccy) === "USD") ? undefined : "since";
          }
        }
        // Check before filtering vanished rows. A sweep is neutral only at par and without a dispute.
        const pool = statementPool(all);
        const unsafeSweep = pool.rows.some(row => normalizedCurrency(row.ccy) === "USD" && (row.type === "Buy" || row.type === "Sell") &&
          isCashEquivalentTicker(row.ticker) && (row.ts === null || known.list.get(row.reference)?.changed !== undefined)) ||
          !checkSweeps(pool.events, pool.rows, { after: { ts: -Infinity, rank: 0, ref: "" }, until: { ts: Infinity, rank: 2, ref: "" } }).ok;
        const sweepNote = "The USD cash fund has a disputed movement, an invalid or missing time, or a trade that does not exchange cash and units one for one. Verify cash plus fund units independently and supply expected_usd_holding.";
        if (unsafeSweep && (historical_close || expected === null)) return review(scope, "usd_pool_opening_day", sweepNote);
        const complete = !unsafeSweep && history === "full" && isWholeHistory(upTo);
        // A split may make security quantities unverifiable. The cash proof still
        // needs a first deposit, no gaps and exact closing cash and savings.
        if (historical_close && !complete) {
          const gap = historyGap(upTo);
          if (history !== "full" || gap || !upTo.some(row => row.type === "Deposit" && parseLightyearDate(row.date) === first)) {
            return review(scope, "usd_pool_opening_day", gap ?? "The activity cannot establish a full history beginning with a deposit.");
          }
        }
        const whole = complete || historical_close ? replayUsdOpening(openingReplayRows(upTo), endOfDaySeconds(as_of), KNOWN_CASH_EQUIVALENT_TICKERS) : undefined;
        const later = previous && history && ![...coverage.movements.values()].some(row => row.date <= sinceDay)
          ? upTo.filter(row => parseLightyearDate(row.date) > sinceDay) : undefined;
        // A disputed amount might already be in the opening. Only the owner can settle the new quantity.
        const events = later && statementPool(later).events;
        const since = !unsafeSweep && events?.every(event => event.ts !== null && event.usd !== null && coverage.of(event.ref).state !== "disputed")
          ? events.reduce((sum, event) => sum + event.usd!, previous!.usd_cents) : null;
        const shownUsd = whole?.ok ? whole.value.usd_cents : since;
        if (shownUsd !== null && expected !== null && shownUsd !== expected) return review(scope, "usd_pool_quantity_mismatch", `the reading leads to ${usd(shownUsd)} USD at the end of ${as_of}, not to the ${usd(expected)} USD given. Compare that day with Lightyear again`);
        const held = shownUsd ?? expected;
        if (held === null || held < 0) return review(scope, "usd_pool_opening_day", `This reading cannot establish the USD balance. Check for missing history or share splits. Verify the total of USD cash and USD savings independently in Lightyear at the end of ${as_of}, then supply that amount as expected_usd_holding (0 when there is none).`);

        // Even the first opening can identify conversions that need no journal, without historical ECB rates.
        const replay = (run ?? await valuedRun({ start: from, coverage, list: known.list, rows: upTo, odd: [], ratesOf: async () => ({}) })).replay(new Set());
        // Those rates are not known here, so the replay cannot check the payment of an entry that names its movement.
        const unbooked = upTo.filter(row => row.type !== "Deposit" && row.type !== "Withdrawal" &&
          !(!run && coverage.of(row.reference).state === "booked") && needsBooking(coverage, replay, row.reference));
        const list = openingMovements(unbooked), recorded = earlierHeld(scope, as_of);
        // The books keep the EUR value of USD that nothing unknown has touched: first by these tools, else by the records of an earlier version.
        const fxOutcomes = run?.rates ?? frozen ?? { ...rates, ...await resolveFrozenFxOutcomes([fxOutcomeKey("USD", as_of)], deps.ecb) }, outcome = replayApplicableFx(fxOutcomes, "USD", as_of);
        let kept: number | undefined, residual: number | undefined, recordedZero = false;
        if (!unsafeSweep && run && run.covered >= as_of) {
          const at = replay.at(as_of);
          if (!at.open && at.usd_cents === held) {
            kept = at.eur_cents;
            residual = at.residual_cents;
          }
        } else if (!previous && whole?.ok && recorded?.usd_cents === held && !unbooked.some(row => row.type === "Conversion" || normalizedCurrency(row.ccy) === "USD")) {
          // On partial readings the old carrying value is only shown for comparison.
          recordedZero = held === 0 && recorded.eur_cents === 0;
          const lost = recordedZero ? [] : lostValuations(scope, as_of, journals);
          if (!lost.length && !recordedZero) kept = recorded.eur_cents;
          else if (lost.length && ownValue === null) return review(scope, "usd_pool_opening_day", `An earlier version valued the USD on ${lost.slice(0, 5).join(", ")}, but the journal of that valuation is gone, not registered or changed. The recorded value of ${usd(recorded.eur_cents)} EUR may not be in the books. Restore the journal${historical_close ? "" : ", or compare the broker account with Lightyear and pass the reconciled value as carrying_eur"}.`);
        }
        const value = ownValue ?? kept ?? (held === 0 ? 0 : null);
        if (value === null && !outcome.ok) return review(scope, outcome.code);
        const eur = value ?? (outcome.ok ? usdCentsToEurCents(held, outcome.rate.rate) : null);
        if (eur === null) return review(scope, "ecb_response_invalid");
        if (remainder !== undefined) {
          if (!held && remainder !== eur) return { error: invalidArguments("At zero USD all of carrying_eur is residual.") };
          residual = remainder;
        } else if (eur !== kept) residual = undefined;
        const seen_from = neededFrom(as_of), periods: CostMethodPeriod[] = earlierPeriods(journals);
        const before = [...known.list].filter(([, entry]) => latestRows(entry).some(row => parseLightyearDate(row.date) <= as_of && inOverlap(row, seen_from, as_of))).map(([key]) => key).sort();
        // A later purchase is paid from cash, never from the fund.
        const cashBefore = previous && (previous.usd_cents === 0 ? 0 : previous.usd_cash_cents), position = whole ?? (later && since !== null && cashBefore !== undefined
          ? replayUsdOpening(openingReplayRows(later), endOfDaySeconds(as_of), KNOWN_CASH_EQUIVALENT_TICKERS, "USD", { cash_cents: cashBefore, fund_units_cents: previous!.usd_cents - cashBefore }) : undefined);
        const start: StartFact = {
          ...scope, kind: "start", as_of, usd_cents: held, ...(held && position?.ok && position.value.usd_cents === held ? { usd_cash_cents: position.value.cash_cents } : {}), eur_cents: eur, basis: ownValue !== null ? "owner" : kept !== undefined ? "carried" : "ecb",
          ledger_sha256: startDigest(throughDay, scope, as_of, coverage), ...(residual ? { residual_cents: residual } : {}),
          ...(outcome.ok && held !== 0 ? { rate: outcome.rate.rate, rate_date: outcome.rate.rate_date } : { rate: "1", rate_date: as_of }),
          supporting: throughDay.flatMap(j => evidence.possible.has(j.id!) ? [j.id!] : []),
          first_movement: whole?.ok ? [first, previous?.first_movement].sort()[0] : previous?.first_movement,
          last_journal_id: journals.reduce((max, journal) => Math.max(max, journal.id ?? 0), 0), seen_from,
          before, versions: before.map(coverage.version),
        };
        const view = filtered ? list.filter(({ row }) => (!year || yearOf(row) === year) && (!kind || kindOf(row) === kind)) : list;
        const pageSize = kind === "income" ? INCOME_PAGE : PAGE;
        const page = not_booked_page ?? (filtered || list.length <= 20 ? 1 : undefined), pages = Math.ceil(view.length / pageSize);
        if (filtered && page !== undefined && page > Math.max(1, pages)) return { error: invalidArguments(`not_booked_page ${page} exceeds the filtered result (${view.length} movements, ${pages} pages). Start with page 1.`) };
        const rows = page === undefined ? [] : view.slice((page - 1) * pageSize, page * pageSize);
        const selectedIncome = kind === "income" ? upTo.filter(row => kindOf(row) === "income" && (!year || yearOf(row) === year)) : undefined;
        // A missing chart default leaves affected fees in review without hiding unrelated tax checks.
        const missingDefault = selectedIncome && income_fee_account === undefined &&
          validateAccounts(chart, [{ id: feeAccount, label: "Income fee account", rejectEquity: true }]).length > 0;
        const incomeRows = selectedIncome && dry_run !== false ? rows.flatMap(group => group.members) : [];
        // Establish uniqueness over the entire opening, never just the visible page.
        const hints = kind === "trades" && dry_run !== false && !previous
          ? openingTradeHints(upTo, throughDay, scope, investmentAccounts(chart)) : undefined;
        const tradeHints = hints ? rows.flatMap(({ row }) => {
          const id = hints.get(row.reference);
          return id && coverage.journalStates.get(id) === "unresolved"
            ? [{ reference: sandboxExternalText(row.reference), journal_id: id }] : [];
        }) : [];
        if (incomeRows.length > MAX_INCOME_ROWS) return { error: invalidArguments(`This page exceeds ${MAX_INCOME_ROWS} income rows. Filter by year or review the source statement for grouped payments. No partial details are shown.`) };
        const initial = history === "since" ? previous?.eur_position : undefined;
        const blocked = anomalies?.blocking_count ?? 0;
        // Full cash history can start a review even when a split is missing.
        // The owner-confirmed replay must prove all quantities before approval.
        const currentHistory = (complete || !!historical_close) && !activity?.cached &&
          !known.outdated.length && !all.some(row => known.list.get(row.reference)?.changed) &&
          !anomalies?.blocking_journal_ids_omitted;
        const canReviewReferences = !!(blocked || reviewed) && !closed_period && currentHistory && blocked === (anomalies?.counts.reused_reference ?? 0);
        const carrying = openingCarryingValue(!!evidence.unread.length, history === "full" ? upTo : initial ? later : undefined, as_of, scope, journals, start, initial,
          historical_close && activity ? { input: historical_close, account_digest: activity.evidence.account_digest,
            savingsInstruments: activity.savingsInstruments(as_of), allowSuccessfulReplay: canReviewReferences || !!closed_period } : undefined);
        // A full conversion can leave both recorded balances at zero even if a
        // deleted valuation left EUR in the books. A reconciled zero still stands.
        if (recordedZero && ownValue === null) {
          if ("carrying_value_difference" in carrying && carrying.carrying_value_difference === 0) start.basis = "carried";
          else if (lostValuations(scope, as_of, journals).length) {
            const comparison = "carrying_value_unavailable" in carrying
              ? carrying.carrying_value_unavailable.message
              : `The books show ${carrying.books_carrying_value} EUR at zero USD.`;
            return review(scope, "usd_pool_opening_day",
              `The earlier USD valuation journal is missing or changed. ${comparison} Restore the journal${historical_close ? "" : " or pass the reconciled amount as carrying_eur (0 if none)"}.`, carrying);
          }
        }
        const decision = openingDecision({
          historical: !!historical_close, carrying, coverage, references: all.map(row => row.reference),
          unverified: list.map(({ row }) => row.reference), previousDay: previous?.as_of,
          // A confirmed USD total can settle a disputed USD movement at the
          // same start. It cannot settle another currency or advance the start.
          newlyUnverified: unbooked.some(row => previous?.as_of !== as_of || expected === null || normalizedCurrency(row.ccy) !== "USD"),
          startIssue: ownValue === null ? run?.startIssue : undefined,
          showQuestion: !filtered && !not_booked_page,
        });
        const comparison = "historical_close" in carrying && carrying.historical_close && carrying.carrying_value_difference === 0 ? { ...carrying, historical_close: {
          ...carrying.historical_close, proximity_only_count: decision.proximity.size,
          proximity_examples: list.filter(({ row }) => decision.proximity.has(row.reference)).slice(0, 3).map(movementName),
        } } : carrying;
        const warnings = [...residualNotes(start), ...outdatedNotes(known.outdated), ...unsafeSweep ? [sweepNote] : []];
        if (anomalies) warnings.push("Check opening_anomalies against the original broker documents. Counts are findings, with up to two examples per kind. Review possible date differences and unsupported adjustments with the owner.");
        if (decision.proximity.size) warnings.push(`For ${decision.proximity.size} of the unverified movements, nearby journals are only possible matches. Review the full history with the owner before approving. No booking was verified by proximity.`);
        if (historical_close && !complete && !historical_review && !closed_period) warnings.push("Security quantities could not be verified. Check splits and holdings separately before booking sales.");
        if ("historical_close" in carrying) warnings.push("The supplied Lightyear close agrees with the reconstructed end balances. Check any earlier EUR shortfall and every unverified movement before approval.");
        if ("carrying_value_difference" in carrying && carrying.carrying_value_difference === 0) start.balanced = true;
        const shown: Shown = {
          status: "would_store_opening", usd_amount: held / 100, target_eur: eur / 100, ...(whole?.ok ? { replay: whole.value } : {}), ...ecbOf(fxOutcomes),
          ...(anomalies && { opening_anomalies: anomalies }),
          ...(warnings.length ? { warnings } : {}),
          ...(recorded ? { earlier_records: { usd: recorded.usd_cents / 100, eur: recorded.eur_cents / 100 } } : {}), ...comparison,
          not_booked_count: list.length, ...(list.length ? { not_booked_by_year: groupsOf(unbooked) } : {}),
          ...(page === undefined || dry_run === false ? {} : {
            not_booked_view: { ...(year && { year }), ...(kind && { kind }), count: view.length, page, page_size: pageSize, pages,
              ...(kind === "income" ? { page_income_rows: incomeRows.length } : {}) },
            not_booked: rows.map(movementName),
            ...(tradeHints.length ? { trade_journal_hints: tradeHints } : {}),
            ...(selectedIncome ? openingIncomeReview(
              selectedIncome, incomeRows, { scope, journals: throughDay, journalStates: coverage.journalStates },
              // A separate tax or fee journal can have no posting to the broker.
              { journals: journals.filter(j => j.effective_date && beforeStart(j)), allRows: upTo,
                statementState: coverage.of, incomeAccounts: incomeAccounts(chart),
                tax_account: income_tax_account, fee_account: missingDefault ? undefined : feeAccount },
              new Set(unbooked),
            ) : {}),
          }),
          ...(periods.length ? { cost_method: periods.map(({ method, from }) => ({ method, from })) } : {}),
          note: [
            `This is the start of the bookings: these tools will never book a movement dated up to ${as_of}. Show the owner the USD held (usd_amount), its EUR value (target_eur) and what is not booked, and ask for confirmation.`,
            filtered ? `Filters only change the rows shown. Review all ${list.length} unverified movements before approval. Approval covers every year and kind, including those omitted here. Omit the filters when executing.` : "",
            kind === "income" ? "Use same_reference_journal_ids to inspect registered entries for that day and broker account. A reference alone does not prove a booking. Check gross income, withholding, fees and net payment before deciding." : "",
            kind === "income" ? "income_deduction_summary counts all income payments with tax or fees through the opening in the selected years, including covered payments. consistent_usd checks rounding at a common rate only. Missing evidence does not prove a deduction is absent. Omit deduction accounts when executing." : "",
            list.length ? `Could not verify the booking of ${list.length} movement(s) up to that day${page === undefined ? " (not_booked_page lists them)" : ""}. Check existing entries for corrections and duplicates before booking anything by hand.${list.some(({ row }) => row.type === "Buy" || row.type === "Sell") ? " A trade whose entry has the shares on an account that is not recognised as investments is listed too." : ""}${list.some(({ row }) => row.type === "Conversion") ? " Versions up to 0.64 put a conversion and its fee into the entry of their trade. Do not book a conversion or its fee separately." : ""}` : "",
            list.length ? openingAmountsNote : "",
            !start.balanced ? "Verify the opening balance and movements against the books before confirming." : "",
            history === "since" && "carrying_value_difference" in carrying ? `The cash comparison starts from the confirmed balance on ${sinceDay}.` : "",
            held === 0 && !eur ? "" : `target_eur is ${start.basis === "carried" ? "what the earlier records hold for this USD" : start.basis === "owner" ? "the owner's value" : "the ECB value of that day"}. books_carrying_value is what the broker account holds beyond Lightyear's EUR.${historical_close ? "" : " If the owner wants another value, pass carrying_eur."}`,
            !historical_close && held && kept === undefined ? "If part of carrying_eur was left at zero USD and has not been revalued, include that amount in residual_eur." : "",
            periods.length ? `The earlier entries show the cost method ${periods.map(({ method, from }) => COST_METHOD_NAMES[method] + (from ? ` from ${from}` : "")).join(", then ")}. It is saved as the company's method.` : "",
            saved ? `It replaces the start of ${saved.as_of}.` : "",
            "No journal is booked. Set dry_run=false with the plan_handle only after the owner confirms.",
          ].filter(Boolean).join(" "),
        };
        // A simple link review and a documented closed period both require
        // independent cash evidence and the ordinary movement checks.
        const investments = investmentAccounts(chart);
        const companyMethod = canReviewReferences || closed_period ? periodAt(periods.length ? periods : storedPeriods(), as_of)?.method : undefined;
        const incompatibleMethod = companyMethod === "weighted_average";
        const reviewable = canReviewReferences && !incompatibleMethod && !decision.reason && historical_close &&
          "historical_close" in carrying && carrying.historical_close && carrying.carrying_value_difference === 0;
        if (reviewable) {
          const documents = journals.filter(j => beforeStart(j) && !j.is_deleted && j.postings?.some(p =>
            !p.is_deleted && (p.accounts_id === broker_account || investments.has(p.accounts_id))));
          shown.historical_review_id = evidenceDigest([api.journals.connectionFingerprint, scope, as_of, historical_close,
            upTo, documents.map(reviewedDocumentDigest).sort(), anomalies?.reused_references, coverage.answers]);
        }
        let reviewedPositions;
        let reviewedLots: LotsFact | undefined, fees: FeeMethodPlan | undefined;
        const positions = closed_period?.positions ?? historical_review?.positions;
        if (positions) {
          const refuse = (message: string) => review(scope, "usd_pool_opening_day", message,
            { ...shown, note: "No opening was saved. Check the original documents and preview the full history again." });
          if (!activity || !input || !historical_close || !currentHistory || incompatibleMethod || decision.reason ||
              !("historical_close" in carrying && carrying.historical_close && carrying.carrying_value_difference === 0)) {
            return refuse(decision.reason ?? "Check the complete fresh activity, FIFO policy, closing balances and conflicting entries.");
          }
          const planned = planFeeMethod(savedFeeMethods(scope, undefined), as_of, as_of, positions.reporting_method);
          if ("refused" in planned) return refuse(`${planned.refused} A change is given to book_lightyear_trades, not to the opening.`);
          fees = planned;
          const ids = anomalies?.blocking_journal_ids ?? [];
          const { investment_account, investment_dimension_id } = positions;
          if (reviewed && (investment_account !== reviewed.investment_account || (investment_dimension_id ?? null) !== reviewed.investment_dimension_id))
            return refuse("Recheck the original investment account and dimension.");
          const target: LyPosting = { accounts_id: investment_account, accounts_dimensions_id: investment_dimension_id, amount: 0, type: "D" };
          const dimensions = scannedDimensions ?? await api.readonly.getAccountDimensions();
          if (closed_period) {
            const issue = closedAccountIssue(scope, positions, chart, dimensions);
            if (issue) return refuse(issue);
            if (!banks || !scanAvailable) return refuse("Read the bank accounts and their dimensions before reviewing a closed period.");
          } else if (validateAccounts(chart, [{ id: investment_account, label: "Investment account", rejectEquity: true }]).length ||
              (investment_dimension_id !== undefined && !chart.find(a => a.id === investment_account)?.allows_dimensions) ||
              validatePostingDimensions([target], chart, dimensions).length || target.accounts_dimensions_id !== investment_dimension_id)
            return refuse("Specify an active investment account with its exact dimension.");
          const context = { rows: upTo, journals, scope, as_of, investments, coverage, income: incomeAccounts(chart) };
          let checked, review_id, links, closed;
          if (closed_period) {
            if (!statement?.snapshot || !banks || held || eur)
              return refuse("Use an independent Account Statement and settled MCP history ending with zero combined USD and zero USD carrying value.");
            try {
              const prior = closedPredecessorIssue(saved, as_of, journals, { chart, banks, dimensions }, reading.closedActivityDigest);
              if (prior) return refuse(prior);
              const receipts = new Set(closed_period.links.map(l => l.reference).filter(r => !r.startsWith("OR-")));
              const dates = new Set(statement.rows.filter(row => row.ccy === "USD" && receipts.has(row.broker_reference ?? ""))
                .map(row => parseLightyearDate(row.date)));
              const receiptRates = await incomeRates(upTo, frozen, deps.ecb, dates);
              Object.assign(fxOutcomes, receiptRates);
              const profitLoss = new Set(chart.filter(a => a.account_type_est === "Tulud" || a.account_type_est === "Kulud").map(a => a.id));
              checked = reconcileClosedPeriod(closed_period, { ...context, banks, profitLoss, receiptRates, assets: new Set(chart.filter(a => a.account_type_est === "Varad").map(a => a.id)), blocking: ids,
                account_digest: activity.evidence.account_digest, activity_sha256: closedActivityDigest(activity, input, as_of),
                statement: statement.rows, statement_sha256: statement.snapshot.identity.digest_sha256 });
            } catch (error) {
              if (!(error instanceof CostBasisError)) throw error;
              return refuse(error.message);
            }
            const { ledger_sha256, ...preview } = checked.evidence;
            const roles = closedAccountsDigest(scope, positions, as_of, journals, { chart, banks, dimensions });
            review_id = evidenceDigest([api.journals.connectionFingerprint, ledger_sha256, historical_close, coverage.answers, ids, companyMethod, roles]);
            shown.closed_period = { ...preview, review_id };
            if (preview.net_only_fees?.length)
              shown.warnings = [...warnings, "Only the cash matched for net_only_fees. The fee postings remain unresolved. Check each amount in the original currency against the supporting records."];
            const deficit = preview.unrelated_first_negative, acknowledged = closed_period.approval?.unrelated_first_negative;
            if (deficit?.as_of !== acknowledged?.as_of || deficit?.cents !== acknowledged?.cents)
              return refuse("Check the first negative day on the other holdings. After independent owner review of those bank transactions, include the exact unrelated_first_negative from this preview in closed_period.approval with review_id and owner_confirmed=true. This opening leaves the separate discrepancy unresolved.");
            if (!activity.reconciled || closed_period.approval?.review_id !== review_id ||
                !positions.cost_basis.balances_and_fees_reconciled || !positions.cost_basis.complete_statement_confirmed) {
              return refuse("Check closed_period, all original documents and each offset with the owner. After owner approval set mcp_activity.reconciled, positions.cost_basis.balances_and_fees_reconciled and complete_statement_confirmed to true. Repeat with closed_period.approval containing this review_id and owner_confirmed=true. Historical bookings remain unverified.");
            }
            links = checked.links;
            closed = checked.closed_period;
            shown.note += " This approval sets the opening only. Historical discrepancies stay visible. Keep the allocation records. Later bookings require fresh MCP history from 2020-01-01.";
          } else {
            if (!historical_review || !shown.historical_review_id || historical_review.review_id !== shown.historical_review_id)
              return refuse("Historical review is unavailable or stale. Omit historical_review and check a new preview.");
            const issue = referenceConflict(historical_review, ids, { ...context, journals: throughDay });
            if (issue) return refuse(issue);
            checked = await checkHistoricalPositions(historical_review.positions, { ...context, ecb: deps.ecb, frozen, fees: day => feeMethodAt(planned.periods, day) });
            if (!checked.ok) return refuse(checked.message);
            Object.assign(fxOutcomes, checked.fxOutcomes);
            ({ links, review_id } = historical_review);
          }
          reviewedPositions = checked.evidence;
          const { method, reconciliation_id } = positions.cost_basis, { lots } = checked;
          const { ledger_sha256 } = ordersEvidence(coverage, [], as_of, as_of, { account: investment_account, dimension: investment_dimension_id ?? null });
          reviewedLots = { ...scope, kind: "lots", as_of, method, lots, reconciliation_id, ledger_sha256 };
          if (!companyMethod) {
            periods.push({ method, from: null });
            shown.cost_method = periods;
          }
          shown.note += ` Approval saves the FIFO lots and confirms FIFO for the company at this date. For later trades use investment account ${investment_account}${investment_dimension_id ? " dimension " + investment_dimension_id : ""} and reporting_method ${positions.reporting_method}. Omit the gains file and ticker filters.`;
          shown.purchase_fee_method = describeFeeMethod(fees, fees.source === "saved" ? "already_saved" : "saved_on_execution");
          shown.note += ` Purchases after ${as_of}: ${FEE_TREATMENTS[feeMethodAt(fees.periods, dayAfter(as_of))!]}. Ask the owner to confirm this choice. The carrying amounts of the opening lots are taken as given: fees already booked as expenses are not added to them.` +
            (closed ? "" : " The reviewed entries use this treatment too. If the owner wants the other one for later purchases, give reporting_method_change in book_lightyear_trades before booking them.");
          const { ledger_sha256: reviewedLedger, ...preview } = reviewedPositions;
          if (preview.next_opening) shown.note += " Check next_opening before approval. Only next-day quantities change. FIFO costs and the verified close stay unchanged.";
          start.historical_review = { as_of, investment_account, investment_dimension_id: investment_dimension_id ?? null,
            account_digest: activity.evidence.account_digest, reporting_method: positions.reporting_method,
            ...(preview.splits || preview.no_split_isins ? { split_decisions_sha256: evidenceDigest([preview.splits, preview.no_split_isins]) } : {}),
            links, positions_sha256: positionsDigest(lots, method), review_id, ledger_sha256: reviewedLedger,
            ...(closed && { closed_period: closed }) };
          if (closed) reviewedLots = bindClosedLots(start, reviewedLots, journals, closed.activity_sha256, { chart, banks: banks!, dimensions });
          else shown.historical_review = { resolved_count: blocked, journal_ids: ids, ...preview };
          if (anomalies && !closed) {
            anomalies.blocking_count = 0;
            anomalies.review_count += blocked;
            anomalies.samples = anomalies.samples.map(finding => ({ ...finding, blocking: false }));
            delete anomalies.blocking_journal_ids;
          }
        } else if (decision.reason || blocked || reviewed) {
          const reason = [
            decision.reason,
            anomalies?.blocking_count && "Check opening_anomalies.blocking_journal_ids against the original documents. A shared reference alone does not prove a duplicate posting.",
            changedReview && "The earlier historical review has expired.",
            incompatibleMethod && "The recorded weighted-average method precludes a FIFO historical review.",
            canReviewReferences && !incompatibleMethod && !historical_close && "Check historical_close with full fresh MCP activity to review repeated references.",
            shown.historical_review_id && "After owner review, supply historical_review with this historical_review_id as review_id, one distinct simple EUR movement key per journal in reused_references and verified FIFO positions. Use empty links if no references remain.",
            anomalies?.blocking_journal_ids_omitted && `${anomalies.blocking_journal_ids_omitted} more journal IDs omitted. Review the full broker ledger.`,
          ].filter(Boolean).join(" ");
          return review(scope, "usd_pool_opening_day",
            `${reason} Reconcile the broker account and check the movements before setting the start. Never use carrying_eur to offset missing entries.`,
            { ...shown, latest_not_booked: list.slice(0, 10).map(movementName),
              ...(decision.question ? { needs_decision: [decision.question] } : {}),
              note: [
                "No opening was saved. Review all years and kinds. latest_not_booked shows up to ten unverified movements, newest first. These amounts do not establish which entries are missing. Use not_booked_page for the full list.",
                openingAmountsNote,
                "An earlier version may have included conversions and fees in a trade. Check existing entries before booking anything by hand.",
                kind === "income" ? "A reference alone does not prove a booking. Check gross income, withholding, fees and net payment. The deduction summary includes covered payments. A consistent USD rate only checks rounding. Missing evidence does not prove a deduction is absent." : "",
              ].filter(Boolean).join(" ") });
        }
        const proposed: AccountFact[] = reviewedLots ? [start, reviewedLots] : [start];
        if (fees && fees.source !== "saved") proposed.push({ ...scope, kind: "fee_method", periods: fees.periods });
        const openingFiles = (mode: "preview" | "save") => {
          const methods = periods.length ? periodRecords(periods, new Date().toISOString(), costMethodPeriods.readOnly() ?? []) : undefined;
          const { records, reading } = movementRecords(scope, known.list, as_of, known.covered, movementStore.readOnly() ?? []);
          const finished = new Set(done.map(factKey));
          const brokerless = done.flatMap(fact => brokerlessFact(fact, journals.find(j => !j.is_deleted && String(j.document_number).trim() === fact.number)) ?? []);
          // The saved periods retain the method. Earlier sale amounts are no longer replayed.
          const keep = (accountFacts.readOnly() ?? []).filter(row => {
            if (row.kind === "unfinished") return !finished.has(factKey(row));
            if (!isOfAccount(row, scope)) return true;
            if (row.kind === "start" || row.kind === "lots" || row.kind === "reading") return false;
            if (row.kind === "rate" || row.kind === "valuation" || row.kind === "sale_cost" || row.kind === "brokerless") return row.day > as_of;
            if (row.kind === "answer") return !coverage.answers.some(a => a.journal_id === row.journal_id) && (!row.books.length || row.date >= neededFrom(as_of) || row.books.some(key => key.startsWith("OR-")));
            return true;
          });
          const facts = [...keep, ...proposed, ...coverage.answers, reading, ...brokerless];
          const issue = movementStore.replacementIssue(records) ?? accountFacts.replacementIssue(facts) ??
            (methods && costMethodPeriods.replacementIssue(methods));
          if (issue) return review(scope, "usd_pool_opening_day", issue + " No opening records were changed.");
          if (mode === "save") {
            if (methods) costMethodPeriods.replace(methods);
            movementStore.replace(records);
            accountFacts.replace(facts);
          }
        };
        if (dry_run !== false) {
          const refusal = openingFiles("preview");
          if (refusal) return refusal;
        }
        return {
          scope, source, fxOutcomes, shown, bound: { ...approvedEvidence({ scope, coverage, snapshot: brokerSnapshot(evidence) }, proposed), not_booked: list.map(({ row }) => row.reference), totals: groupsOf(unbooked), carrying, periods,
            ...(reviewedPositions && { reviewedPositions }),
            ...(anomalies && { opening_anomalies: anomalies }),
            ...(historical_close ? { opening_rows_sha256: evidenceDigest(upTo), proximity_only: [...decision.proximity].sort() } : {}) },
          execute: async () => {
            // Other companies can share these files. Keep the final capacity check and writes under one bundle lock.
            const directory = dirname(resolveBundleStorePath(COST_METHOD_PERIODS_FILE, "normal", true)!);
            const refusal = withBundleLock(directory, () => openingFiles("save"));
            if (refusal) return refusal.shown;
            const { note: _, not_booked: __, not_booked_by_year: ___, ...stored } = shown;
            return { ...stored, ...(fees?.source === "given" ? { purchase_fee_method: describeFeeMethod(fees, "saved") } : {}), status: "opening_stored" };
          },
        };
      };

      // ---- A valuation --------------------------------------------------------
      const revalue = async (source: Source, run: Run): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        const { scope } = run, key = VALUATION + as_of, document_number = `LY-FX:${scope.lightyear_account}:USD:${as_of}`, isKnown = run.coverage.movements.has(key);
        const replay = run.replay(new Set(), undefined, as_of), state = replay.state(key), valued = replay.of(key), at = replay.at(as_of);
        const beforeValuation = valued?.ok ? residualNotes(valued.before) : [];
        const warnings = [...new Set([...readingNotes(run, source, source.rows), ...run.coverage.notes, ...replay.notes, ...beforeValuation, ...stillOpen(run, replay, new Set([key]))])];
        const more: Partial<Shown> = { ...ecbOf(run.rates), ...(warnings.length ? { warnings } : {}), ...(run.coverage.questions.length ? { needs_decision: run.coverage.questions } : {}) };
        const stop = (reason: FxReviewCode | FxReviewReason, detail?: string, fields: Partial<Shown> = {}) => ({ ...review(scope, reason, detail, { ...more, ...fields }), source, fxOutcomes: run.rates });
        if (as_of <= run.since) return stop("usd_pool_checkpoint_after_date");
        if (as_of > run.covered) return stop("usd_pool_statement_gap", notSettled(run.covered));
        if (state.state === "disputed") return stop({ code: state.asked ? "lightyear_own_entry" : "fx_revaluation_conflict", message: state.message }, document_number);
        const book = (commands: Array<{ reference: string; date: string; title: string; postings: LyPosting[]; auditSummary: string }>, facts: ValuationFact[]) => executeLightyearJournals({
          api, run, commands, facts, commandId: lightyearFxRevaluationCommandId, category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, tool: "book_lightyear_fx_revaluation", numberOf: () => document_number,
          auditDetails: command => ({ effective_date: command.date, document_number, postings: command.postings.map(posting => ({ ...posting })) }),
        });
        if (state.state === "booked") {
          if (at.open) return stop(at.open.reason);
          if (at.usd_cents !== expected) return stop("usd_pool_quantity_mismatch", `replayed ${usd(at.usd_cents)} USD`);
          const drafts = pendingDrafts(run.coverage, new Set([key]));
          const number = state.by === "owner" ? wrapUntrustedOcr(run.journals.find(j => j.id === state.ids[0])?.document_number ?? "") : document_number;
          const shown: Shown = { ...more, status: "already_booked", usd_amount: at.usd_cents / 100, ...(state.ids.length ? { ...(number ? { document_number: number } : {}), journal_id: state.ids[0]! } : {}),
            ...(drafts.length ? { pending_duplicate_journal_ids: drafts.map(draft => draft.journal_id), pending_duplicate_journals: drafts,
              note: "The valuation is booked, but its journal is a draft. Compare it with the approved valuation, obtain separate approval and recheck with get_journal immediately before confirmation. Do not recreate it." } : { note: run.coverage.answers.length ? "Review and execute the plan to save the answer. No journal will be created." : replay.misvalued.has(key) ? "An entry made by hand values the USD for this date, but at another value than the ECB rate gives. See warnings." : "The USD is already valued for this date." }) };
          return run.coverage.answers.length ? { scope, source, shown, fxOutcomes: run.rates, bound: approvedEvidence(run),
            execute: async () => { await book([], []); return shown; } } : { scope, source, shown };
        }
        // A proposed earlier valuation cannot invalidate a later approval to make room for itself.
        const later = [...run.coverage.movements.values()].find(row => row.kind === "valuation" && row.date > as_of && run.coverage.of(row.reference).state === "booked");
        if (!isKnown && later) return stop("usd_pool_checkpoint_after_date", later.date);
        const { journals } = run.coverage, drafts = journals.filter(journal => !journal.registered && journal.effective_date.slice(0, 10) <= as_of).map(journal => journal.id!);
        if (drafts.length) return stop("usd_pool_event_unregistered", `journal(s) ${drafts.slice(0, 20).join(", ")}${drafts.length > 20 ? ` and ${drafts.length - 20} more` : ""}`);
        // A monthly entry can book a movement before its own effective day.
        const future = run.coverage.groups.find(group => group.journals.some(journal => journal.effective_date.slice(0, 10) > as_of) &&
          group.keys.some(key => { const row = run.coverage.movements.get(key); return row?.usd !== undefined && row.date <= as_of; }));
        if (future) return stop("usd_pool_prerequisite_unbooked", `Journal(s) ${future.ids.join(", ")} take effect after ${as_of}. Value the USD at the end of the month instead.`);
        if (!valued?.ok && valued?.first && at.open) return stop(at.open.reason, valued.reason.message);
        const outcome = replayApplicableFx(run.rates, "USD", as_of);
        if (!valued?.ok) return stop(!outcome.ok && valued?.first === undefined ? outcome.code : valued?.reason ?? "usd_pool_validation_unavailable");
        const { before, eur: fx } = valued;
        if (before.usd_cents !== expected) return stop("usd_pool_quantity_mismatch", `replayed ${usd(before.usd_cents)} USD`);
        if (!outcome.ok && before.usd_cents !== 0) return stop(outcome.code);
        if (fx !== 0 && run.start.historical_review?.closed_period) {
          const cutoff = factsOf("lots", scope)[0]?.as_of;
          if (!cutoff || as_of <= cutoff)
            return stop({ code: "usd_pool_checkpoint_after_date",
              message: `A new valuation journal would change the reconciled lots through ${cutoff ?? as_of}. Repeat the historical review at the original opening before correcting that period.` });
        }
        const shown: Shown = { ...more, status: fx === 0 ? "would_record_checkpoint" : "would_create", usd_amount: before.usd_cents / 100, carrying_eur: before.eur_cents / 100, target_eur: (before.eur_cents + fx) / 100, fx_amount: fx / 100,
          note: "Set dry_run=false and pass the plan_handle from this reviewed dry run. The plan handle is not approval — review the plan first." };
        const bound = { ...approvedEvidence(run), before, fx }, fact = (has_journal: boolean) => ({ ...scope, kind: "valuation" as const, day: as_of, has_journal, ...(!has_journal ? { usd_cents: before.usd_cents, eur_cents: before.eur_cents, ledger_sha256: balanceDigest(before) } : {}) });
        const { note: _, ...stored } = shown;
        if (fx === 0) return { scope, source, fxOutcomes: run.rates, shown, bound, execute: async () => { await book([], [fact(false)]); return { ...stored, status: "checkpoint_recorded" }; } };
        const amount = Math.abs(fx) / 100, dimension = scope.broker_dimension_id ? { accounts_dimensions_id: scope.broker_dimension_id } : {};
        const postings: LyPosting[] = fx > 0
          ? [{ accounts_id: broker_account, ...dimension, type: "D", amount }, { accounts_id: fxAccount, type: "C", amount }]
          : [{ accounts_id: fxAccount, type: "D", amount }, { accounts_id: broker_account, ...dimension, type: "C", amount }];
        const wrong = await validateProjectedPostings(api, initialChart, [{ reference: document_number, postings }]);
        if (wrong.length) return { error: toolError({ error: "Account validation failed", details: wrong }) };
        const title = `Lightyear USD ümberhindlus ${as_of} (${usd(before.usd_cents)} USD${outcome.ok ? ` @ ${outcome.rate.rate} ECB` : ""})`;
        return {
          scope, source, fxOutcomes: run.rates, bound, shown: { ...shown, document_number, postings }, command: { title, postings, document_number },
          execute: async () => {
            const { executionReport, createdByIndex } = await book([{ reference: document_number, date: as_of, title, postings, auditSummary: `Lightyear USD revaluation ${as_of}: ${usd(before.usd_cents)} USD, FX ${fx > 0 ? "+" : "-"}${amount.toFixed(2)} EUR` }], [fact(true)]);
            const created = createdByIndex.get(0), notes = executionNotes(executionReport);
            const status = created?.status === "created" || created?.status === "indeterminate" ? created.status : "not_created";
            return { ...stored, document_number, postings, status, ...(created?.journal_id === undefined ? {} : { journal_id: created.journal_id }), execution_report: executionReport, ...(warnings.length + notes.length ? { warnings: [...warnings, ...notes] } : {}),
              ...draftConfirmationFields([{ ...created, status, reference: document_number, date: as_of }], { reason: "Confirm the Lightyear USD revaluation journal booked by book_lightyear_fx_revaluation." }) };
          },
        };
      };

      // ---- Taking back a valuation --------------------------------------------
      const drop = async (): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        const run = await openRun({ api, scope: await scopeOf(api, lightyear_account?.toUpperCase(), broker_account, broker_dimension_id), not_booked: args.not_booked, frozen: {} });
        if ("code" in run) return { error: invalidArguments(run.message) };
        const { scope } = run, key = VALUATION + as_of, state = run.coverage.of(key), number = `LY-FX:${scope.lightyear_account}:USD:${as_of}`;
        const facts = factsOf("valuation", scope).filter(row => row.day === as_of);
        if (!facts.length) return { error: invalidArguments(`No valuation is saved for ${as_of}, so there is nothing to take back.`) };
        if (state.state === "disputed") return review(scope, "fx_revaluation_conflict", state.message, { needs_decision: run.coverage.questions });
        if (state.state === "booked" && state.ids.length) return review(scope, "fx_revaluation_conflict", `Journal ${state.ids.join(", ")} still books this valuation. Delete it first if the owner does not want it.`);
        return {
          scope, bound: { ...approvedEvidence(run), facts }, shown: { status: "would_drop", document_number: number, note: `After approval the USD counts as not valued on ${as_of}. No journal is deleted.` },
          execute: () => {
            const answers = factsOf("answer", scope).filter(a => a.books.includes(key) || a.former?.includes(key))
              .map(a => ({ ...a, books: a.books.filter(k => k !== key), former: (a.former ?? []).filter(k => k !== key) }));
            accountFacts.upsert(answers.filter(a => a.books.length || a.former.length));
            removeFacts([...facts, ...answers.filter(a => !a.books.length && !a.former.length), ...factsOf("unfinished").filter(row => run.resolvedWrites.has(row.number))], run.journals);
            return Promise.resolve({ status: "dropped", document_number: number });
          },
        };
      };

      const evaluate = async (binding?: unknown, frozen?: FrozenFxOutcomes): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        if (operation === "drop") return drop();
        const source = await readSource({ runtimeSafetyContext, ...(activity && input ? { activity, input } : {}), file: activity ? {} : fileInputSource(file_path, file_ref), ...(file_path === undefined ? {} : { file_path }), binding, ...(lightyear_account === undefined ? {} : { lightyear_account }), ...(args.statement_exported_on === undefined ? {} : { exported_on: args.statement_exported_on }) });
        if ("error" in source) return source;
        const scope = await scopeOf(api, source.account, broker_account, broker_dimension_id);
        if (operation === "opening") {
          if (scope.lightyear_account === undefined) return { error: invalidArguments(USD_POOL_REVIEW_MESSAGES.usd_pool_account_unknown) };
          if (!closed_period) return opening(source, scope as AccountScope, frozen);
          const { statement_path, statement_ref } = closed_period;
          const statement = await readSource({ runtimeSafetyContext, file: fileInputSource(statement_path, statement_ref),
            file_path: statement_path, binding, lightyear_account: scope.lightyear_account });
          if ("error" in statement) return statement;
          // Keep the fresh MCP reading as the only activity source. Recheck
          // the separate statement snapshot using the normal plan binding.
          return opening({ ...source, snapshot: statement.snapshot, bound: statement.bound }, scope as AccountScope, frozen, statement);
        }
        const run = await runOf({ api, source, scope, answers: args, valuation: as_of, ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) });
        return "error" in run ? run : revalue(source, run);
      };
      // Bind the entire history without storing another unbounded copy in the plan.
      const fingerprintOf = ({ scope, bound, command }: Result) =>
        evidenceDigest(stripUndefinedDeep({ normalized_args: normalizedArgs, scope, bound, command }));
      const answer = (mode: "DRY_RUN" | "EXECUTED", scope: AccountScope | null, shown: Shown) => ({ content: [{ type: "text" as const, text: toMcpJson({
        mode, operation, as_of, pool: scope && { lightyear_account: scope.lightyear_account, broker_account: scope.broker_account, broker_dimension_id: scope.broker_dimension_id }, ...shown,
      } satisfies LightyearFxRevaluationPayload) }] });

      if (dry_run !== false) {
        const result = await evaluate().catch(error => { if (error instanceof CostBasisError) return { error: planErrorResult("lightyear_activity_review", error.message) }; throw error; });
        if ("error" in result) return result.error;
        const { scope, shown, source, command, execute, fxOutcomes } = result;
        if (operation === "opening") {
          // Measure the whole preview before issuing a plan. Allow room for the
          // 43-character base64url handle and any quoting by the encoder.
          const preview = answer("DRY_RUN", scope, execute ? { ...shown, plan_handle: "x".repeat(64) } : shown);
          if (Buffer.byteLength(preview.content[0]!.text) > RESPONSE_BUDGETS.detail.hard) {
            const advice = shown.closed_period ? "Keep the complete evidence and check the source statement manually. Do not remove links or offsets to fit." :
              "Filter by year or check the source statement manually.";
            return planErrorResult("response_budget_exceeded", `This opening page is too large to show in full. ${advice} No partial details or approval handle were returned.`);
          }
        }
        if (!execute) return answer("DRY_RUN", scope, shown);
        const handle = runtimeSafetyContext.planStore.issue(LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN, buildLightyearExecutionPlanInput({
          normalizedArgs,
          sourceIdentities: source?.snapshot ? [sourceIdentityRecord(source.snapshot)] : [],
          privateExtras: { source_paths: source?.bound ? [source.bound] : [], fx_outcomes: (fxOutcomes ?? {}) as unknown as PlanData },
          liveSnapshot: { fx_account: fxAccount, broker_account },
          reviewCommands: command ? [{ id: lightyearFxRevaluationCommandId(0), category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, reviewProjection: stripUndefinedDeep({ document_number: command.document_number, date: as_of, title: command.title, postings: command.postings }) as PlanData }] : [],
          fingerprint: fingerprintOf(result),
          counts: { new_entries: command ? 1 : 0 },
          totals: { command_count: command ? 1 : 0 },
          exclusions: [],
          reviews: [],
        }));
        return answer("DRY_RUN", scope, { ...shown, plan_handle: handle });
      }
      const { plan, error } = consumePlan(runtimeSafetyContext, LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN, plan_handle, normalizedArgs);
      if (error) return error;
      return executeLocked(api, async () => {
        const result = await evaluate(storedSourceBindings(plan.privatePayload)[0], readFrozenFxOutcomes(plan.privatePayload));
        if ("error" in result) return result.error;
        const drift = planDrift(plan, result.source?.snapshot ? [result.source.snapshot] : [], fingerprintOf(result));
        if (drift) return drift;
        return result.execute ? answer("EXECUTED", result.scope, await result.execute()) : planErrorResult("plan_drift", "The reviewed valuation no longer applies.");
      });
    });
}
