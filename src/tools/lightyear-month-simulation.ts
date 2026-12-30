import { z } from "zod";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { addUtcDays } from "../date-utils.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { evidenceDigest, factsOf, openWrites } from "../lightyear/account-facts.js";
import { closingSchema, compareClosing } from "../lightyear/closing-comparison.js";
import { costBasisSchema, CostBasisError, holdingsFromLots, units, validateOpeningLots } from "../lightyear/cost-basis.js";
import { brokerSnapshot, reviewedLedgerDigest } from "../lightyear/coverage.js";
import { parseLightyearDate } from "../lightyear/csv.js";
import type { ActivityInput, LightyearActivity } from "../lightyear/mcp-activity.js";
import { movements } from "../lightyear/movements.js";
import { coveredAccounts } from "../lightyear/numbers.js";
import { simulateLightyearBookings } from "../lightyear/rebuild.js";
import { openingCoverage } from "../lightyear/run.js";
import { completeFrom, completeThroughOf } from "../lightyear/settlement.js";
import type { Journal, Posting } from "../types/api.js";
import { LIGHTYEAR_ACCOUNT_RE, type LightyearToolContext } from "./lightyear-support.js";

const id = z.number().int().positive();
const cents = z.number().int().min(0).max(1_000_000_000_000_000);
export const simulateMonthSchema = costBasisSchema.pick({ as_of: true, method: true, lots: true }).extend({
  lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE),
  usd_cents: cents,
  usd_carrying_eur_cents: cents.describe("EUR carrying cost of the opening USD, including savings. Both balances are in cents."),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]),
  accounts: z.object({
    broker_account: id, broker_dimension_id: id.optional(), investment_account: id, investment_dimension_id: id.optional(),
    income_account: id, interest_account: id, fund_distribution_account: id, reward_account: id,
    tax_account: id.optional(), trade_fee_account: id, distribution_fee_account: id, gain_account: id, loss_account: id, fx_account: id,
  }).strict(),
  closing: closingSchema.optional(),
  page: id.optional(),
}).strict();

const PAGE = 8;
type Reading = { activity: LightyearActivity; input: ActivityInput; activity_ref: string };
export type LightyearMonthSimulationPayload = Awaited<ReturnType<typeof simulateMonth>>;

/** Project the entire statement once. Actual ledger coverage is a separate column,
 * never a second set of inputs to the simulated USD pool or positions. */
export async function simulateMonth({ api, deps }: LightyearToolContext, reading: Reading, options: z.infer<typeof simulateMonthSchema>) {
  const { rows, evidence, period: { from, to } } = reading.activity;
  const { as_of, lightyear_account, usd_cents, usd_carrying_eur_cents, method, lots, reporting_method, accounts } = options;
  if (!evidence.current_coverage || from.slice(0, 7) !== to.slice(0, 7) || as_of !== addUtcDays(from, -1))
    throw new CostBasisError("Pass fresh activity pages through today UTC for a single month or part of it ending before today. Set as_of to the preceding day.");
  if (rows.some(row => parseLightyearDate(row.date) < from))
    throw new CostBasisError("A late settlement predates the opening. Check the opening and include that movement in its own period.");
  validateOpeningLots(options);
  if ((!usd_cents && usd_carrying_eur_cents) || !Number.isSafeInteger(lots.reduce((sum, lot) => sum + lot.carrying_cents, 0)))
    throw new CostBasisError("Check the opening cost totals and the EUR carrying amount of USD.");
  if (options.closing) {
    const { account_id, date, holdings } = options.closing;
    if (account_id !== reading.input.account_id || date !== to)
      throw new CostBasisError("Use the closing day and account of this activity.");
    if (new Set(holdings.map(h => h.isin)).size !== holdings.length) throw new CostBasisError("Supply each closing ISIN once.");
    for (const holding of holdings) units(holding.quantity);
  }

  const [chart, dimensions] = await Promise.all([api.readonly.getAccounts(), api.readonly.getAccountDimensions()]);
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
  const review = factsOf("start", scope)[0]?.historical_review;
  if (review && review.account_digest !== evidence.account_digest)
    throw new CostBasisError("Use the same Lightyear account as the reviewed opening.");
  const ledger = await api.journals.listAllWithPostings(undefined, { fresh: true });
  const comparison = await openingCoverage(api, scope, rows, ledger, new Map(), { rows, from, through: to }, undefined, undefined, deps.ecb);
  if (comparison.evidence.unread.length || comparison.coverage.issue || openWrites(ledger, coveredAccounts(chart)).open.length)
    throw new CostBasisError("Ledger comparison incomplete. Resolve unreadable journals, unfinished writes and coverage issues first.");

  const result = await simulateLightyearBookings({
    rows, period: { from, to }, accounts: resolved, lightyearAccount: lightyear_account, gainsRows: null,
    // The pool starts from exact carrying cents. The simulator never converts the opening at a market rate.
    opening: { as_of, usd_cents, eur_cents: usd_carrying_eur_cents, rate: "1" },
    opening_lots: { method, as_of, lots, reconciliation_id: "SIMULATION" },
    reporting_method, chart: { accounts: chart, dimensions }, ecb: deps.ecb,
  });
  return simulationPage(reading, { ...options, accounts: resolved }, { ...comparison, ledger }, result, api.journals.connectionFingerprint);
}

function simulationPage({ activity, input, activity_ref }: Reading, options: z.infer<typeof simulateMonthSchema>,
  comparison: Awaited<ReturnType<typeof openingCoverage>> & { ledger: Journal[] }, result: Awaited<ReturnType<typeof simulateLightyearBookings>>,
  connection: string) {
  const { page = 1, as_of, method, reporting_method } = options;
  const { rows, evidence, period: { from, to } } = activity;
  const { coverage, ledger } = comparison;
  const projected = new Map(result.journals.map(j => [j.document_number, j]));
  const drafts = new Set(comparison.evidence.journals.filter(j => !j.registered).map(j => j.id));
  const held = new Set(activity.perTradeHeld.map(m => m.reference));
  const reviews = new Map(result.reviews.map(r => [r.reference, r]));
  const cutoff = completeThroughOf(evidence.booked_through);
  const balance = result.replay.at(to);
  const closing = result.trades.cost_basis?.closing_lots;
  const complete = !!closing && !result.reviews.length && !balance.open;
  const holdings = complete ? holdingsFromLots(closing) : [];
  const list = movements(rows, comparison.rates);
  const { checks, reconciliation } = compareClosing({ activity, input, ledger, coverage, projected, movements: list,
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
      coverage: state.state, entry_check: checks[index], ...(ids.length && { journal_ids: ids.slice(0, 10), journal_count: ids.length }),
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
    reconciliation,
    comparison_id: evidenceDigest([connection, activity_ref, evidence.activity_sha256, cutoff, { ...options, page: undefined },
      reviewedLedgerDigest(ledger, comparison.start, to, options.accounts), reconciliation, checks,
      [...brokerSnapshot(comparison.evidence)], result.journals, result.trades.cost_basis?.closing_sha256, balance.usd_cents, balance.eur_cents,
      items.map(item => [item.coverage, item.journal_ids, item.journal_count]), result.reviews.map(r => [r.reference, r.status])]),
    note: "Replay includes booked and held rows. Booked includes drafts. Open means no verified link. Agreement assumes the supplied opening, method and fee policy before revaluation. Check transfers and grouped entries separately. Compare only pages with the same comparison_id. No booking or approval.",
    complete_through: cutoff, provisional: to > cutoff, page, pages, movement_count: items.length, movements: slice(items),
    review_count: result.reviews.length, warning_count: result.warnings.length,
    warnings: result.warnings.slice(0, 3).map(text => sandboxExternalText(text.slice(0, 240))),
    ...(balance.open && { close_issue: { reference: sandboxExternalText(balance.open.key),
      code: balance.open.reason.code, message: sandboxExternalText(balance.open.reason.message.slice(0, 240)) } }),
    ...(complete ? { simulated_close: { usd_cents: balance.usd_cents, usd_carrying_eur_cents: balance.eur_cents,
      lot_count: closing.length, holding_count: holdings.length, holdings: slice(holdings) } } : { close_unavailable: true }),
  };
}
