import { z } from "zod";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { readCurrentYearProfitAccountRule } from "../accounting-rules.js";
import { FinancialPeriodError, resolveFinancialPeriod, unreadableCloses, type FinancialPeriod } from "../financial-period.js";
import { resolveCloseAccounts } from "../year-end-closing-journal.js";
import { addUtcDays } from "../date-utils.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { evidenceDigest, factsOf, openWrites, type StartFact } from "../lightyear/account-facts.js";
import { closedActivityDigest, closedAllocationIssue, closedLotsIssue, closedScopeIssue, closedTargetIssue, unrelatedInvestments } from "../lightyear/closed-period.js";
import { closingSchema, compareClosing } from "../lightyear/closing-comparison.js";
import { costBasisSchema, CostBasisError, holdingsFromLots, lotsDigest, units, validateOpeningLots } from "../lightyear/cost-basis.js";
import { periodAt, storedPeriods } from "../lightyear/cost-method-periods.js";
import { brokerSnapshot, reviewedLedgerDigest } from "../lightyear/coverage.js";
import { parseLightyearDate } from "../lightyear/csv.js";
import { feeMethodAt, savedFeeMethods, type FeePolicy } from "../lightyear/fee-method.js";
import { HISTORY_FROM, wholeHistory, wholeReading, type ActivityInput, type LightyearActivity } from "../lightyear/mcp-activity.js";
import { neutralTradePrefix } from "../lightyear/monthly-mixed.js";
import { movements } from "../lightyear/movements.js";
import { coveredAccounts } from "../lightyear/numbers.js";
import { simulateLightyearBookings } from "../lightyear/rebuild.js";
import { openingCoverage } from "../lightyear/run.js";
import { completeFrom, completeThroughOf } from "../lightyear/settlement.js";
import type { Journal, Posting } from "../types/api.js";
import { LIGHTYEAR_ACCOUNT_RE, type LightyearToolContext } from "./lightyear-support.js";

const id = z.number().int().positive();
const cents = z.number().int().min(0).max(1_000_000_000_000_000);
const signedCents = z.number().int().min(-1_000_000_000_000_000).max(1_000_000_000_000_000);
export const simulateMonthSchema = costBasisSchema.pick({ as_of: true, method: true, lots: true }).extend({
  lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE),
  usd_cents: cents,
  usd_carrying_eur_cents: signedCents.describe("EUR carrying cost of the opening USD, including savings. Both balances are in cents."),
  usd_residual_eur_cents: signedCents.optional().describe("Part of usd_carrying_eur_cents left when USD last reached zero and still awaiting valuation, signed. At zero USD give the whole amount."),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).describe("efs_micro_abridged_cost: purchase fee into the share's cost. efs_fair_value: purchase fee into expenses. Use the choice saved by book_lightyear_trades, or ask the owner."),
  accounts: z.object({
    broker_account: id, broker_dimension_id: id.optional(), investment_account: id, investment_dimension_id: id.optional(),
    income_account: id, interest_account: id, fund_distribution_account: id, reward_account: id,
    tax_account: id.optional(), trade_fee_account: id, distribution_fee_account: id, gain_account: id, loss_account: id, fx_account: id,
  }).strict(),
  unrelated_journal_ids: z.array(id).max(50).optional().describe("Independent bank transactions for other holdings on the same investment dimension after the reviewed opening, through this close. Give each journal ID once."),
  closing: closingSchema.optional(),
  page: id.optional(),
}).strict();

export const simulateYearSchema = simulateMonthSchema.extend({
  period_start: z.string().optional().describe("Owner-confirmed financial year start (YYYY-MM-DD) for a long first year. Must agree with native closing entries."),
  unrelated_journal_ids: z.array(id).max(500).optional().describe(simulateMonthSchema.shape.unrelated_journal_ids.description!),
});

const PAGE = 8;
type Reading = { activity: LightyearActivity; input: ActivityInput; activity_ref: string };
export type LightyearMonthSimulationPayload = Awaited<ReturnType<typeof simulateMonth>>;

/** Recheck the reviewed allocation and any later independent bank entries against the same ledger as this comparison. */
function checkedAllocation(start: StartFact | undefined, { activity, input }: Reading, options: z.infer<typeof simulateMonthSchema>,
  ledger: Journal[], { banks, chart, dimensions, coverage, scanAvailable }: Awaited<ReturnType<typeof openingCoverage>>) {
  const { as_of, accounts, lots, method, reporting_method, unrelated_journal_ids: ids = [] } = options;
  const review = start?.historical_review, closed = review?.closed_period, fees = start ? savedFeeMethods(start, start) : [];
  if (!start || !review || !closed) {
    if (ids.length) throw new CostBasisError("Use unrelated_journal_ids only with a reviewed shared investment balance.");
    return;
  }
  if (!scanAvailable) throw new CostBasisError("Bank accounts are unavailable. Recheck them before comparing a reviewed opening.");
  if (as_of < review.as_of || reporting_method !== feeMethodAt(fees, activity.period.to) || accounts.investment_account !== review.investment_account ||
      (accounts.investment_dimension_id ?? null) !== review.investment_dimension_id)
    throw new CostBasisError("Use the investment account, dimension and reporting method saved for the reviewed opening, from that cutoff onwards.");
  if (closedActivityDigest(activity, input, review.as_of, { readOnly: true }) !== closed.activity_sha256 ||
      reviewedLedgerDigest(ledger, start, review.as_of, review) !== review.ledger_sha256)
    throw new CostBasisError("Activity or journals through the reviewed opening changed. Repeat the historical review.");
  const issue = closedAllocationIssue(start, ledger, banks);
  if (issue) throw new CostBasisError(issue);
  const opening = as_of === review.as_of;
  const saved = factsOf("lots", start)[0], periods = storedPeriods();
  const lotsIssue = closedLotsIssue(start, saved, ledger, { chart, banks, dimensions }, day => closedActivityDigest(activity, input, day, { readOnly: true }));
  if (lotsIssue) throw new CostBasisError(lotsIssue);
  if (periodAt(periods, review.as_of)?.method !== "fifo" ||
      opening && (periodAt(periods, activity.period.from)?.method !== method || lotsDigest(lots) !== closed.opening_lots_sha256 ||
      options.usd_cents !== start.usd_cents || options.usd_carrying_eur_cents !== start.eur_cents))
    throw new CostBasisError("Use the exact reviewed FIFO lots, USD and EUR carrying amount at the opening, and the cost method saved for the day after it.");
  const later = unrelatedInvestments({ ...review, scope: start, as_of: activity.period.to }, ledger, banks, ids, closed.unrelated_cents);
  if (!later.ok) throw new CostBasisError(later.message);
  const remaining = closed.unrelated_cents + later.cents;
  if (!Number.isSafeInteger(remaining) ||
      ledger.some(j => !j.is_deleted && ids.includes(j.id!) && j.effective_date.slice(0, 10) <= review.as_of) ||
      coverage.groups.some(group => group.ids.some(id => ids.includes(id))))
    throw new CostBasisError("Check the unrelated balance. Give only independent transactions after the reviewed opening.");
  const unverified = !opening && (!saved || saved.as_of !== as_of ||
    saved.method !== method || periodAt(periods, activity.period.from)?.method !== method || lotsDigest(lots) !== lotsDigest(saved.lots));
  const first = activity.period.from.slice(0, 7) + "-01";
  const verifiedPrefix = opening && as_of >= first && coverage.groups.some(group => group.monthly) &&
    neutralTradePrefix(wholeReading(activity, input, first), as_of, activity.savingsInstruments(as_of));
  return {
    digest: review.ledger_sha256, successor: saved?.reviewed_lots_sha256, verifiedPrefix,
    share: { opening_as_of: review.as_of, opening_unrelated_cents: closed.unrelated_cents, opening_unrelated_journal_ids: closed.unrelated_journal_ids,
      later_unrelated_cents: later.cents, later_unrelated_journal_ids: ids, remaining_unrelated_cents: remaining,
      ...(later.firstNegative && { first_negative_as_of: later.firstNegative.as_of, first_negative_unrelated_cents: later.firstNegative.cents }) },
    issue: unverified ? "No verified successor lots at this date. Check the saved lots and ledger." : undefined,
  };
}

/** Project the entire statement once. Actual ledger coverage is a separate column,
 * never a second set of inputs to the simulated USD pool or positions. */
export async function simulateMonth({ api, deps }: LightyearToolContext, reading: Reading, options: z.infer<typeof simulateYearSchema>, annual = false) {
  const { rows: sourceRows, evidence, period: { from, to } } = reading.activity;
  const { as_of, lightyear_account, usd_cents, usd_carrying_eur_cents, method, lots, reporting_method, accounts } = options;
  if (!evidence.current_coverage || (!annual && from.slice(0, 7) !== to.slice(0, 7)) || as_of !== addUtcDays(from, -1))
    throw new CostBasisError("Pass fresh activity pages through today UTC for the requested period ending before today. Set as_of to the preceding day.");
  const prior = sourceRows.filter(row => parseLightyearDate(row.date) < from);
  if (!annual && prior.length)
    throw new CostBasisError("A late settlement predates the opening. Check the opening and include that movement in its own period.");
  // The booking window leaves out earlier USD movements and conversions. The opening has to include them all the same.
  // A later movement that cannot be read does not stop the comparison of this period.
  let whole = prior;
  try { whole = wholeReading(reading.activity, reading.input, from); } catch (error) { if (!(error instanceof CostBasisError)) throw error; }
  const settled = whole === prior ? prior : whole.filter(row => parseLightyearDate(row.date) < from &&
    row.booked_on !== undefined && row.booked_on >= from && row.booked_on <= to && !(row.type === "Conversion" && row.gross_amount > 0));
  // Keep the original MCP pages for opening and closing evidence. Only replay
  // movements dated in this year, even when last year's orders settled in it.
  const rows = prior.length ? sourceRows.filter(row => parseLightyearDate(row.date) >= from)
    .map((row, row_index) => ({ ...row, row_index })) : sourceRows;
  validateOpeningLots(options);
  const residual = options.usd_residual_eur_cents ?? 0;
  if ((usd_cents ? usd_carrying_eur_cents < residual : residual !== usd_carrying_eur_cents) || !Number.isSafeInteger(lots.reduce((sum, lot) => sum + lot.carrying_cents, 0)))
    throw new CostBasisError("Check the opening cost totals, the EUR carrying amount of USD and usd_residual_eur_cents. At zero USD all of the carrying amount is residual.");
  if (options.closing) {
    const { account_id, date, holdings } = options.closing;
    if (account_id !== reading.input.account_id || date !== to)
      throw new CostBasisError("Use the closing day and account of this activity.");
    if (new Set(holdings.map(h => h.isin)).size !== holdings.length) throw new CostBasisError("Supply each closing ISIN once.");
    for (const holding of holdings) units(holding.quantity);
  }

  const [chart, dimensions] = await Promise.all([api.readonly.getAccounts({ fresh: true }), api.readonly.getAccountDimensions({ fresh: true })]);
  const targets: Posting[] = [
    { accounts_id: accounts.broker_account, accounts_dimensions_id: accounts.broker_dimension_id, amount: 0, type: "D" },
    { accounts_id: accounts.investment_account, accounts_dimensions_id: accounts.investment_dimension_id, amount: 0, type: "C" },
  ];
  const selected = Object.entries(accounts).filter(([key]) => key.endsWith("_account"));
  if (validateAccounts(chart, selected.map(([label, id]) => ({ id, label, rejectEquity: true }))).length ||
      validatePostingDimensions(targets, chart, dimensions).length ||
      targets.some(target => {
        const account = chart.find(a => a.id === target.accounts_id);
        return selected.filter(([, id]) => target.accounts_id === id).length !== 1 ||
          (target.accounts_dimensions_id != null && !account?.allows_dimensions) ||
          (account?.account_type_est && account.account_type_est !== "Varad");
      }))
    throw new CostBasisError("Check account IDs and dimensions. Reserve distinct accounts for investments and broker cash.");

  const scope = { lightyear_account, broker_account: accounts.broker_account, broker_dimension_id: targets[0]!.accounts_dimensions_id ?? null };
  const resolved = { ...accounts, broker_dimension_id: scope.broker_dimension_id ?? undefined, investment_dimension_id: targets[1]!.accounts_dimensions_id ?? undefined };
  const scopeIssue = closedScopeIssue(scope, evidence.account_digest);
  if (scopeIssue) throw new CostBasisError(scopeIssue);
  const start = factsOf("start", scope)[0], review = start?.historical_review;
  const targetIssue = start && closedTargetIssue(start, chart, dimensions);
  if (targetIssue) throw new CostBasisError(targetIssue);
  if (review && review.account_digest !== evidence.account_digest)
    throw new CostBasisError("Use the same Lightyear account as the reviewed opening.");
  // A recorded change inside the period applies from its own day, as in the bookings.
  const fees = savedFeeMethods(scope, start), agrees = !fees.length || reporting_method === feeMethodAt(fees, to);
  const policy: FeePolicy = agrees && fees.some(p => p.changed_from && p.from > from && p.from <= to) ? day => feeMethodAt(fees, day) : reporting_method;
  const ledger = await api.journals.listAllWithPostings(undefined, { fresh: true });
  let financialYear: FinancialPeriod | undefined;
  if (annual) {
    // Infer the year from the same ledger as the comparison. A partial window
    // must not become a financial year simply by passing its dates as overrides.
    const ids = resolveCloseAccounts(chart, undefined, readCurrentYearProfitAccountRule());
    if (unreadableCloses(ledger, ids).length) throw new CostBasisError("Check unreadable closing entries before annual reconciliation.");
    try {
      financialYear = resolveFinancialPeriod({ year: Number(to.slice(0, 4)), periodStart: options.period_start, journals: ledger, accounts: ids });
    } catch (error) {
      if (error instanceof FinancialPeriodError) throw new CostBasisError(error.error_code === "financial_period_start_required"
        ? "Ask the owner for the first financial year's start and pass simulate_year.period_start with the full activity window."
        : "Check the financial year and any period_start against the closing entries before replaying Lightyear.");
      throw error;
    }
    if (from !== financialYear.from || to !== financialYear.to)
      throw new CostBasisError(`Use the entire resolved financial year ${financialYear.from} through ${financialYear.to}.`);
    const periods = storedPeriods();
    if (periods.some(p => (p.mixed_until && p.mixed_until >= from) || (p.from && p.from > from && p.from <= to)) ||
        (periods.length && periodAt(periods, from)?.method !== method))
      throw new CostBasisError("A single cost method must agree with the saved method throughout the year. Review the method periods.");
  }
  const comparison = await openingCoverage({ api, scope, rows, journals: ledger, reading: { rows, from, through: to },
    chart, dimensions, fresh: true, ecb: deps.ecb, investment_account: resolved.investment_account });
  if (comparison.evidence.unread.length || comparison.coverage.issue || comparison.coverage.accountConflict || openWrites(ledger, coveredAccounts(chart)).open.length)
    throw new CostBasisError("Ledger comparison incomplete. Resolve unreadable journals, unfinished writes and coverage issues first.");
  const allocation = checkedAllocation(start, reading, { ...options, accounts: resolved }, ledger, comparison);

  const result = await simulateLightyearBookings({
    rows, period: { from, to }, accounts: resolved, lightyearAccount: lightyear_account, gainsRows: null,
    // The pool starts from exact carrying cents. The simulator never converts the opening at a market rate.
    opening: { as_of, usd_cents, eur_cents: usd_carrying_eur_cents, ...(residual && { residual_cents: residual }), rate: "1" },
    opening_lots: { method, as_of, lots, reconciliation_id: "SIMULATION" },
    reporting_method: policy, chart: { accounts: chart, dimensions }, ecb: deps.ecb,
    // Entries keep the exchange fee where they have it.
    booked: { entries: comparison.coverage.groups, isInvestment: account => account === resolved.investment_account },
  });
  return {
    ...simulationPage({ ...reading, activity: { ...reading.activity, rows } }, { ...options, accounts: resolved },
      { ...comparison, ledger, allocation, fees, agrees, policy }, result, api.journals.connectionFingerprint, financialYear),
    ...(settled.length && { opening_settlements: {
      count: settled.length, sample: settled.slice(0, 5).map(row => ({ date: parseLightyearDate(row.date), reference: sandboxExternalText(row.reference) })),
      note: "Settled in this year but dated earlier. Excluded from replay. Check that the supplied opening includes them.",
    } }),
  };
}

function simulationPage({ activity, input, activity_ref }: Reading, options: z.infer<typeof simulateMonthSchema>,
  comparison: Awaited<ReturnType<typeof openingCoverage>> & { ledger: Journal[]; allocation: ReturnType<typeof checkedAllocation>;
    fees: ReturnType<typeof savedFeeMethods>; agrees: boolean; policy: FeePolicy }, result: Awaited<ReturnType<typeof simulateLightyearBookings>>,
  connection: string, financialYear?: FinancialPeriod) {
  const { page = 1, as_of, method, reporting_method } = options;
  const { rows, evidence, period: { from, to } } = activity;
  const { coverage, ledger, allocation, fees, agrees, policy } = comparison;
  const projected = new Map(result.journals.map(j => [j.document_number, j]));
  const drafts = new Set(comparison.evidence.journals.filter(j => !j.registered).map(j => j.id));
  const held = new Set(activity.perTradeHeld.map(m => m.reference));
  const reviews = new Map(result.reviews.map(r => [r.reference, r]));
  const cutoff = completeThroughOf(evidence.booked_through);
  const balance = result.replay.at(to);
  const residual = balance.usd_cents ? balance.residual_cents : balance.eur_cents;
  const closing = result.trades.cost_basis?.closing_lots;
  const complete = !!closing && !result.reviews.length && !balance.open;
  const holdings = complete ? holdingsFromLots(closing) : [];
  const list = movements(rows, comparison.rates);
  const emptyPrefix = !!financialYear && !allocation && !from.endsWith("-01") && !options.lots.length &&
    !options.usd_cents && !options.usd_carrying_eur_cents && activity.readFrom === HISTORY_FROM &&
    coverage.groups.some(group => group.monthly) && wholeHistory(activity, input, as_of).rows.length === 0;
  const { checks, reconciliation, corrections } = compareClosing({ activity, input, ledger, coverage, projected, movements: list, allocation,
    annual: financialYear && { journals: result.journals, chart: comparison.chart },
    banks: comparison.scanAvailable ? comparison.banks : new Set<string>(), monthly: { account: options.lightyear_account, reporting_method: policy, commands: result.trades.commands,
      verifiedPrefix: allocation?.verifiedPrefix || emptyPrefix, complete: complete && to <= cutoff },
    accounts: options.accounts, provisional: to > cutoff, closing: options.closing, simulated: complete ? { holdings, pool: balance } : undefined });
  const items = list.map(({ reference, date, kind, transfer, is_cash_fund, part_of }, index) => {
    const state = coverage.of(part_of ?? reference);
    const ids = "ids" in state ? state.ids : [];
    const pending = ids.filter(id => drafts.has(id));
    const journal = projected.get("LY:" + reference), review = reviews.get(reference);
    return {
      date, reference: sandboxExternalText(reference), kind: transfer ?? (is_cash_fund ? "savings" : kind),
      settlement: held.has(reference) ? "held" : transfer || is_cash_fund ? "excluded" : "settled",
      ...(held.has(reference) && { complete_from: completeFrom(date) }),
      coverage: state.state, ...checks[index]!, ...(ids.length && { journal_ids: ids.slice(0, 10), journal_count: ids.length }),
      ...(pending.length && { draft_journal_ids: pending.slice(0, 10), draft_count: pending.length }),
      ...(part_of && { part_of: sandboxExternalText(part_of) }),
      ...(journal && { simulated_postings: journal.postings, journal_free: journal.journal_free }),
      ...(review && { review: sandboxExternalText((review.reason ?? review.status).slice(0, 240)) }),
    };
  });
  const pages = Math.max(1, Math.ceil(Math.max(items.length, holdings.length) / PAGE));
  if (page > pages) throw new CostBasisError(`The simulation has ${pages} page(s).`);
  const slice = <T>(list: T[]) => list.slice((page - 1) * PAGE, page * PAGE);
  return {
    status: "simulation_only" as const, from, to, as_of, method, reporting_method, activity_ref, reused_activity: !!activity.cached,
    reconciliation, ...(financialYear && { financial_year: financialYear }),
    comparison_id: evidenceDigest([connection, activity_ref, evidence.activity_sha256, cutoff, { ...options, page: undefined, financialYear, ...(fees.length && { fees }) },
      reviewedLedgerDigest(ledger, comparison.start, to, options.accounts), allocation, reconciliation, checks, corrections,
      [...brokerSnapshot(comparison.evidence)], result.journals, result.trades.cost_basis?.closing_sha256, balance.usd_cents, balance.eur_cents, ...(balance.residual_cents ? [balance.residual_cents] : []),
      items.map(item => [item.coverage, item.journal_ids, item.journal_count]), result.reviews.map(r => [r.reference, r.status])]),
    note: "Replay includes booked and held rows. Booked includes drafts. Open means no verified link. Agreement assumes the supplied opening, method and fee policy before revaluation. Bank matches compare signed EUR amounts and dates only. Check unresolved transfers and grouped entries separately. Compare only pages with the same comparison_id. No booking or approval." +
      (agrees ? "" : ` The saved choice for purchase fees is ${feeMethodAt(fees, to)}, not ${reporting_method}, so the fees can differ from the books.`),
    complete_through: cutoff, provisional: to > cutoff, page, pages, movement_count: items.length, movements: slice(items),
    review_count: result.reviews.length, warning_count: result.warnings.length,
    warnings: result.warnings.slice(0, 3).map(text => sandboxExternalText(text.slice(0, 240))),
    ...(balance.open && { close_issue: { reference: sandboxExternalText(balance.open.key),
      code: balance.open.reason.code, message: sandboxExternalText(balance.open.reason.message.slice(0, 240)) } }),
    ...(complete ? { simulated_close: { usd_cents: balance.usd_cents, usd_carrying_eur_cents: balance.eur_cents,
      ...(residual && { usd_residual_eur_cents: residual }),
      lot_count: closing.length, holding_count: holdings.length, holdings: slice(holdings) } } : { close_unavailable: true }),
  };
}
