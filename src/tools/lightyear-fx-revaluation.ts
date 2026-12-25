import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiContext } from "./crud-tools.js";
import type { Journal } from "../types/api.js";
import { resolveFxAccount } from "../account-resolution.js";
import { listAccountDimensionPostings, verifiedPostingEurAmount } from "../account-postings.js";
import { validateAccounts } from "../account-validation.js";
import { batch } from "../annotations.js";
import { addUtcDays } from "../date-utils.js";
import { storedSourceBindings } from "../file-input-snapshot.js";
import { fxOutcomeKey, readFrozenFxOutcomes, replayFrozenFx, resolveFrozenFxOutcomes, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson } from "../mcp-json.js";
import { isOpeningBalanceJournal } from "../opening-balance-journal.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { PlanData, PlanRecord } from "../plan-store.js";
import { isStrictDate } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { accountFacts, factKey, factsOf, openWrites, openWritesText, removeFacts, type AccountScope, type StartFact } from "../lightyear/account-facts.js";
import { CostBasisError, COST_METHOD_NAMES } from "../lightyear/cost-basis.js";
import { earlierPeriods } from "../lightyear/cost-method.js";
import { savePeriods, type CostMethodPeriod } from "../lightyear/cost-method-periods.js";
import { brokerJournals, VALUATION, type EntryQuestion } from "../lightyear/coverage.js";
import { parseLightyearDate, type AccountStatementRow } from "../lightyear/csv.js";
import { earlierHeld, earlierPool, earlierTrades } from "../lightyear/earlier-records.js";
import { FX_REVIEW_MESSAGES, KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency, type FxReviewCode, type FxReviewReason } from "../lightyear/fx.js";
import { matchJournalsByRef } from "../lightyear/journal-matching.js";
import { activityHelp, activitySchema } from "../lightyear/mcp-activity.js";
import { memberHash } from "../lightyear/movement-key.js";
import { coveredThrough, dayOf, neededFrom, savedMovements, withReading, type Reading } from "../lightyear/movement-list.js";
import { movements } from "../lightyear/movements.js";
import { baseNumber, claimOf, coveredAccounts } from "../lightyear/numbers.js";
import { endOfDaySeconds } from "../lightyear/pool-order.js";
import type { LyPosting } from "../lightyear/projection-types.js";
import { openRun, type Run } from "../lightyear/run.js";
import { completeFrom } from "../lightyear/settlement.js";
import { isWholeHistory, lastEntryDay, rowName, startOf } from "../lightyear/start.js";
import { statementPool } from "../lightyear/statement-events.js";
import { openingReplayRows } from "../lightyear/statement-cash.js";
import { replayUsdOpening, usdCentsToEurCents, USD_POOL_REVIEW_MESSAGES, type OpeningReplaySummary } from "../lightyear/usd-pool.js";
import { findUnregisteredDrafts } from "./account-balance.js";
import { executeLightyearJournals, executionNotes } from "./lightyear-executor.js";
import { draftConfirmationFields, pendingDrafts, type LightyearDraftConfirmationFields } from "./lightyear-payloads.js";
import { buildLightyearExecutionPlanInput, LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, LIGHTYEAR_FX_REVALUATION_PLAN_DOMAIN, lightyearFxRevaluationCommandId } from "./lightyear-plan.js";
import {
  answerShape, approvedAnswers, consumePlan, executeLocked, fileInputSource, invalidArguments, LIGHTYEAR_ACCOUNT_RE, planDrift, planErrorResult, readActivity, readingNotes, readSource,
  runOf, scopeOf, sourceIdentityRecord, stillOpen, type LightyearToolContext, type Source,
} from "./lightyear-support.js";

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
  scope: AccountScope,
  listed: readonly Journal[],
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
    const read = await brokerJournals(api, listed, { ...scope, broker_dimension_id: null }, { as_of: asOf, last_journal_id: 0 });
    if (read.unread.length) throw new Error("unread");
    journals = read.journals;
  } catch {
    return unavailable("journals_unreadable", "The journals could not be read; compare the broker balance by hand (compute_account_balance).");
  }
  const broker = { account: scope.broker_account, ...(scope.broker_dimension_id === null ? {} : { dimensionId: scope.broker_dimension_id }) };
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


export type LightyearFxRevaluationStatus =
  | "would_store_opening" | "opening_stored"
  | "would_create" | "created" | "not_created"
  | "would_record_checkpoint" | "checkpoint_recorded"
  | "would_drop" | "dropped"
  | "already_booked" | "review";

/** Movements up to the start that no known entry books, of one kind and year. `total`: their amounts without a sign. */
interface NotBookedGroup { kind: string; year: string; count: number; total: Record<string, number> }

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
  /** Opening: what the records of an earlier version hold at as_of. */
  earlier_records?: { usd: number; eur: number };
  not_booked_count?: number;
  not_booked_by_year?: NotBookedGroup[];
  not_booked?: string[];
  /** Opening: the company's cost method so far, as earlier versions show it. It is saved with the start. */
  cost_method?: Array<{ method: string; from: string | null }>;
  /** Opening dry run: the books' USD carrying value and its difference to target_eur (shown, not booked). */
  books_carrying_value?: number;
  carrying_value_difference?: number;
  carrying_value_basis?: { broker_balance_eur: number; lightyear_eur_cash: number };
  carrying_value_unavailable?: { reason: string; message: string };
  review_reason?: { code: FxReviewCode; message: string; detail?: string };
  plan_handle?: string;
  execution_report?: PlanExecutionReport;
  note?: string;
};

const usd = (cents: number) => (cents / 100).toFixed(2), PAGE = 100;

/** What a journal, a record of an earlier version or an answer of the owner names up to the start. */
function bookedUpTo(rows: readonly AccountStatementRow[], journals: readonly Journal[], scope: AccountScope): (key: string) => boolean {
  const live = journals.filter(journal => !journal.is_deleted), ids = new Set(live.map(journal => journal.id)), isLive = (id: number | null | undefined) => id == null || ids.has(id);
  const named = new Set([
    ...matchJournalsByRef(live.map(journal => ({ ...journal, document_number: baseNumber(String(journal.document_number ?? "")) })), rows.map(row => ({ reference: row.reference, date: parseLightyearDate(row.date) }))).map(match => match.reference),
    ...earlierTrades().filter(trade => trade.journal_id !== null && ids.has(trade.journal_id)).flatMap(trade => [trade.reference, ...(trade.mixed_summary?.rows ?? []).map(row => row.reference)]),
    ...earlierPool(scope).filter(row => row.state === "committed" && row.ref !== undefined && isLive(row.journal_id)).map(row => row.ref!),
    ...factsOf("answer", scope).filter(answer => ids.has(answer.journal_id)).flatMap(answer => answer.books),
  ]);
  const members = new Set(live.flatMap(journal => { const claim = claimOf(String(journal.document_number ?? "")); return claim?.kind === "month" ? claim.members : []; }));
  // A conversion that a trade or income takes with it is in that entry.
  const partOf = new Map(movements(rows).flatMap(row => row.part_of === undefined ? [] : [[row.reference, row.part_of] as const])), has = (key: string) => named.has(key) || members.has(memberHash(key));
  return key => has(key) || (partOf.has(key) && has(partOf.get(key)!));
}

const kindOf = ({ type }: AccountStatementRow) => type === "Buy" || type === "Sell" ? "trades" : type === "Conversion" ? "conversions" : ["Distribution", "Dividend", "Interest", "Reward"].includes(type) ? "income" : "other";
function groupsOf(rows: readonly AccountStatementRow[]): NotBookedGroup[] {
  const groups = new Map<string, NotBookedGroup>(), counted = new Set<string>();
  for (const row of rows) {
    const kind = kindOf(row), year = parseLightyearDate(row.date).slice(0, 4), group = groups.get(kind + year) ?? { kind, year, count: 0, total: {} }, currency = normalizedCurrency(row.ccy);
    if (!counted.has(row.reference)) group.count++;
    counted.add(row.reference);
    group.total[currency] = Math.round(((group.total[currency] ?? 0) + Math.abs(row.net_amount)) * 100) / 100;
    groups.set(kind + year, group);
  }
  return [...groups.values()].sort((a, b) => a.year.localeCompare(b.year) || a.kind.localeCompare(b.kind));
}

export function registerLightyearFxRevaluation(server: McpServer, { api, runtimeSafetyContext, deps, bundleRequirement }: LightyearToolContext): void {
  registerTool(server, "book_lightyear_fx_revaluation",
    "Start and USD valuation of a Lightyear account. mode \"opening\" stores the start, once per account and again whenever a later start is needed: the end of a day (as_of) with the USD held then (cash + ICSUSSDP) and its EUR value. The booking tools never book a movement up to it. The dry run counts the movements up to that day that no known entry books (not_booked_by_year) and compares the books (books_carrying_value, carrying_value_difference); show both to the owner, who confirms. It books no journal. mode \"revalue\" (default) values the USD at the ECB rate of as_of: the USD worked out must equal expected_usd_holding, and the difference to the carrying value is booked on fx_account (default 8500) as journal LY-FX:<account>:USD:<as_of>; without a difference only the valuation is recorded. mode \"drop\" takes back a valuation whose journal was deleted. DRY RUN by default; anything unproven is a review, never a plug." + bundleRequirement,
    {
      mode: z.enum(["opening", "revalue", "drop"]).optional().describe("\"opening\" stores the start; \"revalue\" (default) values the USD at the reporting date; \"drop\" takes back a valuation of as_of whose journal was deleted (no file)."),
      file_path: z.string().optional().describe("AccountStatement path/base64 input. For opening best from the account's first day. Provide exactly one of file_path, file_ref or mcp_activity."),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Instead of the file. revalue: a period through as_of or later. opening: read from 2020-01-01. Requires lightyear_account."),
      as_of: z.string().describe("Opening date or reporting date (YYYY-MM-DD, end of day)."),
      expected_usd_holding: z.number().optional().describe("USD cash + ICSUSSDP value Lightyear shows for as_of. Required for revalue. For opening only when the reading does not show it. If it does, both must agree."),
      carrying_eur: z.number().nonnegative().optional().describe("opening only: the owner's EUR value of that USD in the books, when the preview suggests another one."),
      not_booked_page: z.number().int().min(1).optional().describe(`opening only: list the not booked movements, ${PAGE} on a page.`),
      broker_account: z.number().describe("Broker cash account holding the USD (e.g. 1020 / 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      fx_account: z.number().optional().describe("FX gain/loss account (default: auto-detect 'Kasum/kahjum valuutakursi muutustest', standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) when the statement's file name does not carry it."),
      ...answerShape,
      dry_run: z.boolean().optional().describe("Preview without writing (default true)"),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for dry_run=false."),
    },
    { ...batch, openWorldHint: true, title: "Revalue Lightyear USD" },
    async ({ file_path, file_ref, mcp_activity, not_booked_page, dry_run, plan_handle, ...args }) => {
      const operation = args.mode ?? "revalue", { as_of, broker_account, broker_dimension_id, lightyear_account } = args;
      if (!isStrictDate(as_of)) return invalidArguments("as_of must be a calendar date YYYY-MM-DD.");
      const expected = args.expected_usd_holding === undefined ? null : moneyToSafeCents(args.expected_usd_holding), ownValue = args.carrying_eur === undefined ? null : moneyToSafeCents(args.carrying_eur);
      if (operation === "revalue" && (expected === null || expected < 0)) return invalidArguments("expected_usd_holding (USD cash + ICSUSSDP value Lightyear shows for as_of) is required for mode \"revalue\".");
      if (args.carrying_eur !== undefined && (operation !== "opening" || ownValue === null)) return invalidArguments("carrying_eur is an amount in EUR and is used only with mode \"opening\".");
      const { activity, input, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity), hasFile = file_path !== undefined || file_ref !== undefined;
      if (operation === "drop" && (mcp_activity !== undefined || hasFile)) return invalidArguments("mode \"drop\" needs no file and no activity.");
      if (mcp_activity !== undefined && (!activity || !activity.evidence.current_coverage || !lightyear_account || hasFile)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") + "Pass activity read through today UTC (booked_through = today) and lightyear_account. Omit files. " + activityHelp);
      }
      const normalizedArgs = stripUndefinedDeep({ ...args, ...(activity ? { mcp_activity: activity.evidence } : {}), mode: operation, lightyear_account: lightyear_account?.toUpperCase() }) as PlanRecord;

      const chart = await api.readonly.getAccounts(), fxAccount = resolveFxAccount(chart, args.fx_account);
      const accountErrors = validateAccounts(chart, [
        { id: broker_account, label: "Broker account", rejectEquity: true },
        ...(operation === "revalue" ? [{ id: fxAccount, label: "FX account", rejectEquity: true }] : []),
      ]);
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
        const outcome = replayFrozenFx(outcomes, "USD", as_of);
        return outcome.ok ? { ecb: { rate: outcome.rate.rate, rate_date: outcome.rate.rate_date, requested_date: outcome.rate.requested_date, fx_rate_text: `${outcome.rate.rate} USD/EUR ECB ${outcome.rate.rate_date}` } } : {};
      };
      const notSettled = (through: string) => `Everything up to ${through} is known in this reading, but not ${as_of}. Everything dated up to ${as_of} has settled on ${completeFrom(as_of)}. Repeat this with a reading made on that day or later` +
        (activity ? "." : ", with a file that goes on for at least 7 days after it, or with statement_exported_on when the owner knows the day of the export.");

      // ---- The start ----------------------------------------------------------
      const opening = async (source: Source, scope: AccountScope, frozen: FrozenFxOutcomes | undefined): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        const journals = await api.journals.listAll(), { open, done } = openWrites(journals, coveredAccounts(chart), args.not_booked);
        if (open.length) return { error: planErrorResult("lightyear_write_unfinished", openWritesText(open)) };
        const previous = startOf(scope);
        let reading: Reading, unread: string | undefined;
        // Something before the start that cannot be read is history as well. The owner's figures then stand alone.
        try { reading = source.reading(undefined); }
        catch (error) { if (!(error instanceof CostBasisError)) throw error; unread = error.message; reading = { rows: [], from: as_of, through: activity ? source.reading(as_of).through : as_of }; }
        if (as_of > reading.through) return review(scope, "usd_pool_opening_day", `${notSettled(reading.through)} The start can now be ${reading.through} or an earlier day.`);
        const earlier = lastEntryDay(journals, scope, "earlier");
        if (earlier && as_of < earlier) return review(scope, "usd_pool_opening_day", `Earlier versions booked entries dated up to ${earlier}. Choose that day or a later one${earlier > reading.through ? `, from ${completeFrom(earlier)} on` : ""}.`);
        if (previous && as_of < previous.as_of) return review(scope, "usd_pool_opening_exists", previous.as_of);
        const month = journals.find(journal => { const claim = journal.is_deleted ? undefined : claimOf(String(journal.document_number ?? "")); return claim?.kind === "month" && claim.account.toUpperCase() === scope.lightyear_account && claim.month === as_of.slice(0, 7); });
        if (month && as_of < month.effective_date.slice(0, 10)) return review(scope, "usd_pool_opening_day", `Journal ${month.id} books the whole month of ${as_of}. Choose the last day of that month or a day before it.`);

        // The USD held: all movements of an account from its first day, or those since the start before this one.
        const upTo = reading.rows.filter(row => parseLightyearDate(row.date) <= as_of), whole = isWholeHistory(upTo) ? replayUsdOpening(openingReplayRows(upTo), endOfDaySeconds(as_of), KNOWN_CASH_EQUIVALENT_TICKERS) : undefined;
        const known = previous && previous.as_of < as_of ? unread ? { list: savedMovements(scope), covered: coveredThrough(scope, previous.as_of) } : withReading(savedMovements(scope), reading, previous.as_of, coveredThrough(scope, previous.as_of)) : undefined;
        const later = previous && known && known.covered >= as_of ? [...known.list].filter(([key, entry]) => { const day = dayOf(entry); return day <= as_of && (day > previous.as_of || (day >= previous.seen_from && !previous.before.includes(key))); }).flatMap(([, entry]) => entry.rows).map((row, row_index) => ({ ...row, row_index })) : undefined;
        const events = later && statementPool(later).events, since = events?.every(event => event.usd !== null) ? events.reduce((sum, event) => sum + event.usd!, previous!.usd_cents) : null;
        const shownUsd = whole?.ok ? whole.value.usd_cents : since;
        if (shownUsd !== null && expected !== null && shownUsd !== expected) return review(scope, "usd_pool_quantity_mismatch", `the reading leads to ${usd(shownUsd)} USD at the end of ${as_of}, not to the ${usd(expected)} USD given. Compare that day with Lightyear again`);
        const held = shownUsd ?? expected;
        if (held === null || held < 0) return review(scope, "usd_pool_opening_day", `This reading does not start with the account, so it does not show the USD held. Repeat this with expected_usd_holding: the USD cash and USD savings that Lightyear shows at the end of ${as_of} (0 when there is none).`);
        if (held === 0 && ownValue) return { error: invalidArguments("Without USD there is no EUR value: omit carrying_eur.") };

        const isBooked = bookedUpTo(upTo, journals, scope), isAsked = (row: AccountStatementRow) => !previous || parseLightyearDate(row.date) > previous.as_of || (parseLightyearDate(row.date) >= previous.seen_from && !previous.before.includes(row.reference));
        const unbooked = upTo.filter(row => isAsked(row) && row.type !== "Deposit" && row.type !== "Withdrawal" && !((row.type === "Buy" || row.type === "Sell") && KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker)) && !isBooked(row.reference)), named = [...new Map(unbooked.map(row => [row.reference, row])).values()];
        // Conversions last: an earlier version put most of them into the entry of their trade.
        const list = [...named.filter(row => row.type !== "Conversion"), ...named.filter(row => row.type === "Conversion")], recorded = earlierHeld(scope, as_of);
        // The books keep the EUR value of USD that nothing unknown has touched: first by these tools, else by the records of an earlier version.
        const opened = previous && held > 0 && ownValue === null && !unread ? await openRun({ api, scope, reading: source.reading(previous.as_of), isFile: source.snapshot !== undefined, valuation: as_of, ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) }) : undefined;
        const run = opened && !("code" in opened) ? opened : undefined, fxOutcomes = run?.rates ?? frozen ?? await resolveFrozenFxOutcomes([fxOutcomeKey("USD", as_of)], deps.ecb), outcome = replayFrozenFx(fxOutcomes, "USD", as_of);
        let kept: number | undefined;
        if (run && run.covered >= as_of) {
          const at = run.replay(new Set()).at(as_of);
          if (!at.open && at.usd_cents === held) kept = at.eur_cents;
        } else if (!previous && recorded?.usd_cents === held && !unbooked.some(row => row.type === "Conversion" || normalizedCurrency(row.ccy) === "USD")) kept = recorded.eur_cents;
        const value = held === 0 ? 0 : ownValue ?? kept ?? null;
        if (value === null && !outcome.ok) return review(scope, outcome.code);
        const eur = value ?? (outcome.ok ? usdCentsToEurCents(held, outcome.rate.rate) : null);
        if (eur === null) return review(scope, "ecb_response_invalid");
        const seen_from = unread ? addUtcDays(as_of, 1) : [reading.from, neededFrom(as_of)].sort().at(-1)!, periods: CostMethodPeriod[] = earlierPeriods(journals);
        const start: StartFact = {
          ...scope, kind: "start", as_of, usd_cents: held, eur_cents: eur, basis: ownValue !== null && held > 0 ? "owner" : kept !== undefined && held > 0 ? "carried" : "ecb",
          ...(outcome.ok && held !== 0 ? { rate: outcome.rate.rate, rate_date: outcome.rate.rate_date } : { rate: "1", rate_date: as_of }),
          last_journal_id: journals.reduce((max, journal) => Math.max(max, journal.id ?? 0), 0), seen_from,
          before: [...new Set(upTo.filter(row => parseLightyearDate(row.date) >= seen_from && row.reference.trim() !== "").map(row => row.reference))].sort(),
        };
        const first = reading.rows.map(row => parseLightyearDate(row.date)).sort()[0], page = not_booked_page ?? (list.length <= 20 ? 1 : undefined);
        const carrying = await openingCarryingValue(api, reading.rows, as_of, scope, journals, eur);
        const shown: Shown = {
          status: "would_store_opening", usd_amount: held / 100, target_eur: eur / 100, ...(whole?.ok ? { replay: whole.value } : {}), ...ecbOf(fxOutcomes),
          ...(recorded ? { earlier_records: { usd: recorded.usd_cents / 100, eur: recorded.eur_cents / 100 } } : {}), ...carrying,
          not_booked_count: list.length, ...(list.length ? { not_booked_by_year: groupsOf(unbooked) } : {}), ...(page === undefined ? {} : { not_booked: list.slice((page - 1) * PAGE, page * PAGE).map(rowName) }),
          ...(periods.length ? { cost_method: periods.map(({ method, from }) => ({ method, from })) } : {}),
          note: [
            `This is the start of the bookings: these tools will never book a movement dated up to ${as_of}. Show the owner the USD held (usd_amount), its EUR value (target_eur) and what is not booked, and ask for confirmation.`,
            list.length ? `No entry known to these tools books ${list.length} movement(s) up to that day${page === undefined ? " (not_booked_page lists them)" : ""}. If the books do not hold a trade or income either, book it by hand.${list.some(row => row.type === "Conversion") ? " Versions up to 0.64 put a conversion and its fee into the entry of their trade. Do not book a conversion or its fee separately." : ""}` : "Every movement up to that day that this reading shows is booked.",
            unread ? `But not all of the reading could be used: ${unread}` : first !== undefined && !whole?.ok ? `Movements before ${first} were not compared.` : "",
            held === 0 ? "" : `target_eur is ${start.basis === "carried" ? "what the earlier records hold for this USD" : start.basis === "owner" ? "the owner's value" : "the ECB value of that day"}. books_carrying_value is what the broker account holds beyond Lightyear's EUR. If the owner wants another value, pass carrying_eur.`,
            periods.length ? `The earlier entries show the cost method ${periods.map(({ method, from }) => COST_METHOD_NAMES[method] + (from ? ` from ${from}` : "")).join(", then ")}. It is saved as the company's method.` : "",
            previous ? `It replaces the start of ${previous.as_of}.` : "",
            "No journal is booked. Set dry_run=false with the plan_handle only after the owner confirms.",
          ].filter(Boolean).join(" "),
        };
        return {
          scope, source, fxOutcomes, shown, bound: { start, not_booked: list.map(row => row.reference), periods, previous: previous ?? null },
          execute: async () => {
            if (periods.length) savePeriods(periods, new Date().toISOString());
            accountFacts.upsert([start]);
            removeFacts(done);
            const { note: _, not_booked: __, not_booked_by_year: ___, ...stored } = shown;
            return { ...stored, status: "opening_stored" };
          },
        };
      };

      // ---- A valuation --------------------------------------------------------
      const revalue = async (source: Source, run: Run): Promise<Result> => {
        const { scope } = run, key = VALUATION + as_of, document_number = `LY-FX:${scope.lightyear_account}:USD:${as_of}`, state = run.coverage.of(key), isKnown = run.coverage.movements.has(key);
        const replay = run.replay(new Set(), undefined, as_of), valued = replay.of(key), at = replay.at(as_of);
        const warnings = [...readingNotes(run, source, source.rows), ...run.coverage.notes, ...replay.notes, ...stillOpen(run, new Set([key]))];
        const more: Partial<Shown> = { ...ecbOf(run.rates), ...(warnings.length ? { warnings } : {}), ...(run.coverage.questions.length ? { needs_decision: run.coverage.questions } : {}) };
        const stop = (reason: FxReviewCode | FxReviewReason, detail?: string, fields: Partial<Shown> = {}) => ({ ...review(scope, reason, detail, { ...more, ...fields }), source, fxOutcomes: run.rates });
        if (as_of <= run.since) return stop("usd_pool_checkpoint_after_date");
        if (as_of > run.covered) return stop("usd_pool_statement_gap", notSettled(run.covered));
        if (state.state === "disputed") return stop({ code: state.asked ? "lightyear_own_entry" : "fx_revaluation_conflict", message: state.message }, document_number);
        if (state.state === "booked") {
          if (at.open) return stop(at.open.reason);
          if (at.usd_cents !== expected) return stop("usd_pool_quantity_mismatch", `replayed ${usd(at.usd_cents)} USD`);
          const drafts = pendingDrafts(run.coverage, new Set([key]));
          return { scope, source, shown: { ...more, status: "already_booked", usd_amount: at.usd_cents / 100, ...(state.ids.length ? { document_number, journal_id: state.ids[0]! } : {}),
            ...(drafts.length ? { pending_duplicate_journal_ids: drafts.map(draft => draft.journal_id), pending_duplicate_journals: drafts,
              note: "The valuation is booked, but its journal is a draft. Compare it with the approved valuation, obtain separate approval and recheck with get_journal immediately before confirmation. Do not recreate it." } : { note: "The USD is already valued for this date; nothing to do." }) } };
        }
        const later = [...run.coverage.movements.values()].find(row => row.kind === "valuation" && row.date > as_of && run.coverage.of(row.reference).state === "booked");
        if (!isKnown && later) return stop("usd_pool_checkpoint_after_date", later.date);
        const { journals } = await brokerJournals(api, run.journals, scope, run.start), drafts = journals.filter(journal => journal.registered !== true && journal.effective_date.slice(0, 10) > run.since && journal.effective_date.slice(0, 10) <= as_of).map(journal => journal.id!);
        if (drafts.length) return stop("usd_pool_event_unregistered", `journal(s) ${drafts.slice(0, 20).join(", ")}${drafts.length > 20 ? ` and ${drafts.length - 20} more` : ""}`);
        const outcome = replayFrozenFx(run.rates, "USD", as_of);
        if (!valued?.ok) return stop(!outcome.ok && valued?.first === undefined ? outcome.code : valued?.reason ?? "usd_pool_validation_unavailable");
        const { before, eur: fx } = valued;
        if (before.usd_cents !== expected) return stop("usd_pool_quantity_mismatch", `replayed ${usd(before.usd_cents)} USD`);
        if (!outcome.ok) return stop(outcome.code);
        const shown: Shown = { ...more, status: fx === 0 ? "would_record_checkpoint" : "would_create", usd_amount: before.usd_cents / 100, carrying_eur: before.eur_cents / 100, target_eur: (before.eur_cents + fx) / 100, fx_amount: fx / 100,
          note: "Set dry_run=false and pass the plan_handle from this reviewed dry run. The plan handle is not approval — review the plan first." };
        const bound = { ...approvedAnswers(run), before, fx }, fact = (has_journal: boolean) => ({ ...scope, kind: "valuation" as const, day: as_of, has_journal });
        const book = (commands: Array<{ reference: string; date: string; title: string; postings: LyPosting[]; auditSummary: string }>, facts: Array<ReturnType<typeof fact>>) => executeLightyearJournals({
          api, run, commands, facts, commandId: lightyearFxRevaluationCommandId, category: LIGHTYEAR_FX_REVALUATION_CREATE_CATEGORY, tool: "book_lightyear_fx_revaluation", numberOf: () => document_number,
          auditDetails: command => ({ effective_date: command.date, document_number, postings: command.postings.map(posting => ({ ...posting })) }),
        });
        const { note: _, ...stored } = shown;
        if (fx === 0) return { scope, source, fxOutcomes: run.rates, shown, bound, execute: async () => { await book([], [fact(false)]); return { ...stored, status: "checkpoint_recorded" }; } };
        const amount = Math.abs(fx) / 100, dimension = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
        const postings: LyPosting[] = fx > 0
          ? [{ accounts_id: broker_account, ...dimension, type: "D", amount }, { accounts_id: fxAccount, type: "C", amount }]
          : [{ accounts_id: fxAccount, type: "D", amount }, { accounts_id: broker_account, ...dimension, type: "C", amount }];
        const title = `Lightyear USD ümberhindlus ${as_of} (${usd(before.usd_cents)} USD @ ${outcome.rate.rate} ECB)`;
        return {
          scope, source, fxOutcomes: run.rates, bound, shown: { ...shown, document_number, postings }, command: { title, postings, document_number },
          execute: async () => {
            const { executionReport, createdByIndex } = await book([{ reference: document_number, date: as_of, title, postings, auditSummary: `Lightyear USD revaluation ${as_of}: ${usd(before.usd_cents)} USD, FX ${fx > 0 ? "+" : "-"}${amount.toFixed(2)} EUR` }], []);
            const created = createdByIndex.get(0), notes = executionNotes(executionReport), isDone = created?.status === "created" && !created.confirmation_blocked;
            // Only so that a journal deleted later is noticed: the journal itself says what it books.
            if (isDone) try { accountFacts.upsert([fact(true)]); } catch { notes.push("The approved valuation could not be saved. If its journal is deleted later, that will not be noticed."); }
            const status = created?.status === "created" ? "created" : "not_created";
            return { ...stored, document_number, postings, status, ...(created?.journal_id === undefined ? {} : { journal_id: created.journal_id }), execution_report: executionReport, ...(warnings.length + notes.length ? { warnings: [...warnings, ...notes] } : {}),
              ...draftConfirmationFields([{ ...created, status, reference: document_number, date: as_of }], { reason: "Confirm the Lightyear USD revaluation journal booked by book_lightyear_fx_revaluation." }) };
          },
        };
      };

      // ---- Taking back a valuation --------------------------------------------
      const drop = async (): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        const start = startOf(await scopeOf(api, lightyear_account?.toUpperCase(), broker_account, broker_dimension_id)), journals = await api.journals.listAll();
        const { open, done } = openWrites(journals, coveredAccounts(chart), args.not_booked);
        if (open.length) return { error: planErrorResult("lightyear_write_unfinished", openWritesText(open)) };
        const fact = start && factsOf("valuation", start).find(row => row.day === as_of && row.has_journal);
        if (!fact) return { error: invalidArguments(`No valuation with a journal is saved for ${as_of}, so there is nothing to take back.`) };
        const scope: AccountScope = { lightyear_account: fact.lightyear_account, broker_account, broker_dimension_id: fact.broker_dimension_id }, number = `LY-FX:${fact.lightyear_account}:USD:${as_of}`;
        const live = journals.find(journal => !journal.is_deleted && baseNumber(String(journal.document_number ?? "")) === number);
        if (live) return review(scope, "fx_revaluation_conflict", `Journal ${live.id} still books this valuation. Delete it first if the owner does not want it.`);
        return {
          scope, bound: { fact }, shown: { status: "would_drop", document_number: number, note: `The journal of this valuation is gone. After approval the USD counts as not valued on ${as_of}, and its EUR value is worked out without it.` },
          execute: () => { accountFacts.remove([factKey(fact)]); removeFacts(done); return Promise.resolve({ status: "dropped", document_number: number }); },
        };
      };

      const evaluate = async (binding?: unknown, frozen?: FrozenFxOutcomes): Promise<Result | { error: ReturnType<typeof toolError> }> => {
        if (operation === "drop") return drop();
        const source = await readSource({ runtimeSafetyContext, ...(activity && input ? { activity, input } : {}), file: activity ? {} : fileInputSource(file_path, file_ref), ...(file_path === undefined ? {} : { file_path }), binding, ...(lightyear_account === undefined ? {} : { lightyear_account }), ...(args.statement_exported_on === undefined ? {} : { exported_on: args.statement_exported_on }) });
        if ("error" in source) return source;
        const scope = await scopeOf(api, source.account, broker_account, broker_dimension_id);
        if (operation === "opening") return scope.lightyear_account === undefined ? { error: invalidArguments(USD_POOL_REVIEW_MESSAGES.usd_pool_account_unknown) } : opening(source, scope as AccountScope, frozen);
        const run = await runOf({ api, source, scope, answers: args, valuation: as_of, ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) });
        return "error" in run ? run : revalue(source, run);
      };
      const fingerprintOf = ({ scope, bound }: Result) => canonicalPlanJson({ normalized_args: normalizedArgs, scope, bound } as unknown as PlanData);
      const answer = (mode: "DRY_RUN" | "EXECUTED", scope: AccountScope | null, shown: Shown) => ({ content: [{ type: "text" as const, text: toMcpJson({
        mode, operation, as_of, pool: scope && { lightyear_account: scope.lightyear_account, broker_account: scope.broker_account, broker_dimension_id: scope.broker_dimension_id }, ...shown,
      } satisfies LightyearFxRevaluationPayload) }] });

      if (dry_run !== false) {
        const result = await evaluate().catch(error => { if (error instanceof CostBasisError) return { error: planErrorResult("lightyear_activity_review", error.message) }; throw error; });
        if ("error" in result) return result.error;
        const { scope, shown, source, command, execute, fxOutcomes } = result;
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
