import { isPosting } from "../lightyear/journal-evidence.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiContext } from "./crud-tools.js";
import { effectiveLightyearBookingFrequency, getLightyearBookingFrequencyHistory, type LightyearBookingFrequency, type LightyearBookingFrequencyEntry } from "../accounting-rules.js";
import { resolveFxAccount, resolveSecuritiesExpenseAccount, resolveSecuritiesIncomeAccount } from "../account-resolution.js";
import { validateAccounts } from "../account-validation.js";
import { batch } from "../annotations.js";
import { storedSourceBindings, planBoundFileReference, type FileInputSnapshot } from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { dayAfter, dayBefore } from "../financial-period.js";
import { readFrozenFxOutcomes, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { PlanStoreError, type PlanData, type PlanRecord } from "../plan-store.js";
import { toolError } from "../tool-error.js";
import type { Journal } from "../types/api.js";
import { ordersEvidence, reviewedDocuments } from "../lightyear/coverage.js";
import { transferChecks } from "../lightyear/closing-entries.js";
import { changed, factsOf } from "../lightyear/account-facts.js";
import {
  costBasisArgument, CostBasisError, COST_METHOD_NAMES, earlierGainsMethodSchema, lotsDigest, methodChangeSchema, openingLots,
  type CostBasisInput, type CostMethod, type CostMethodChangeReview, type MethodChange,
  units,
} from "../lightyear/cost-basis.js";
import { openingFromHistory, savedSaleSplitReview } from "../lightyear/cost-comparison.js";
import { openingCostReview } from "../lightyear/opening-cost-review.js";
import { duplicateMethodWarnings, methodEvidence, planCostMethod, type CostMethodPlan, type MethodDecision } from "../lightyear/cost-method.js";
import { periodAt, storedPeriods } from "../lightyear/cost-method-periods.js";
import { isCashFundTitle, lightyearTimestampSeconds, parseCapitalGains, parseLightyearDate, type AccountStatementRow, type CapitalGainsRow } from "../lightyear/csv.js";
import { feeMethodAt, feeMethodQuestion, planFeeMethod, reportingMethodChangeSchema, savedFeeMethods, type FeePolicy } from "../lightyear/fee-method.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS } from "../lightyear/fx.js";
import { activityHelp, activitySchema, wholeHistory } from "../lightyear/mcp-activity.js";
import { groupMonth, monthEnd, monthlyMixedSchema } from "../lightyear/monthly-mixed.js";
import { claimOf } from "../lightyear/numbers.js";
import { positionsDigest, samePositions, type Opening } from "../lightyear/positions.js";
import type { Run } from "../lightyear/run.js";
import { rowName, startOf } from "../lightyear/start.js";
import { onAccount, planLightyearTrades, type LightyearTradesPlanInput } from "../lightyear/trade-planner.js";
import type { TradeResultRow } from "../lightyear/trade-projection.js";
import { tradesFingerprint, tradesReviewCommands } from "../lightyear/trade-review.js";
import { gainsAccountConflict, gainsMethodFromFileName } from "../lightyear/file-names.js";
import { financialYearContaining, resolveFinancialYearContaining } from "./annual-report.js";
import { executeLightyearJournals, executionNotes } from "./lightyear-executor.js";
import { pendingDrafts, renderTradesPayload } from "./lightyear-payloads.js";
import { buildLightyearExecutionPlanInput, LIGHTYEAR_TRADE_CREATE_CATEGORY, LIGHTYEAR_TRADES_PLAN_DOMAIN, lightyearTradeCommandId } from "./lightyear-plan.js";
import {
  answerShape, approvedEvidence, consumePlan, executeLocked, fileInputSource, invalidArguments, LIGHTYEAR_ACCOUNT_RE, planDrift, planErrorResult, readActivity, readCsvSnapshot, readingNotes,
  readSource, resolvedDimension, runOf, scopeOf, sourceIdentityRecord, stillOpen, unknownTypesWarning, validateProjectedPostings, type LightyearToolContext,
} from "./lightyear-support.js";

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
  const others = [...new Set(factsOf("start").flatMap(row => row.lightyear_account === account ? [] : [row.lightyear_account]))].sort();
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

/** The setting in force for each touched month, for the payload and the enforcement below. */
export function bookingFrequencyView(history: readonly LightyearBookingFrequencyEntry[], account: string | undefined, months: readonly string[]) {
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

const reviewedSplitRemedy = "For a confirmed split, review the preceding close with historical_review.positions.splits.";

/** A successor binds all reviewed documents, including their registration
 * status. Keep the prior opening usable until ordinary follow-up is complete. */
function requireSettledSuccessor(run: Run, day: string) {
  const review = run.start.historical_review;
  if (!review?.closed_period || day <= review.as_of) return;
  const documents = reviewedDocuments(run.journals, run.scope, day, review);
  const remedy = "Omit cost_basis to continue using the saved opening. Reconcile all entries before advancing it.";
  for (const j of documents) if (j.registered !== true)
    throw new CostBasisError(`Review and register or resolve draft journal ${j.id} before saving lots at ${day}. ${remedy}`);
  if (!run.closedSettlement) throw new CostBasisError(`The settlement evidence is missing. ${remedy}`);
  const rows = run.closedSettlement.rows.filter(m => m.date > review.as_of && m.date <= day);
  if (rows.some(m => m.kind === "income" && run.coverage.of(m.reference).state !== "booked"))
    throw new CostBasisError(`Book and register outstanding income through ${day} first. ${remedy}`);
  // With no planned writes the replay only values an open conversion when
  // both its fee and its exchange result are zero. A linked conversion is
  // settled with its parent instead of being booked independently.
  const replay = run.replay(new Set());
  for (const m of rows) {
    if (m.transfer || (m.kind !== "conversion" && m.kind !== "other")) continue;
    const key = m.part_of ?? m.reference;
    if (replay.state(key).state === "booked" || (!m.part_of && m.kind === "conversion" && replay.of(key)?.ok)) continue;
    throw new CostBasisError(`Resolve conversions and other unbooked movements through ${day} first. ${remedy}`);
  }
  const transfers = rows.filter(m => m.transfer && replay.state(m.reference).state !== "booked");
  if (!transfers.length) return;
  const corrected = new Set([...documents].flatMap(j => j.parent_id ? [j.parent_id] : []));
  const check = transferChecks(transfers, documents, { broker_account: run.scope.broker_account,
    broker_dimension_id: run.scope.broker_dimension_id ?? undefined, investment_account: review.investment_account },
    run.closedSettlement.banks, run.coverage, corrected, "multiset");
  if (transfers.some(m => check(m).status !== "matches"))
    throw new CostBasisError(`Reconcile bank transfers through ${day} against both statements. A changed timestamp can leave two references for one deposit. Never book a second transfer just to clear this hold. For different dates, use a closed_period review covering both dates with the printed transfer reference and timing evidence in links. ${remedy}`);
}

/** An average position of one purchase keeps the number and day of that purchase, so a return to FIFO can name it. */
function singlePurchase(position: Opening["lots"][number], starts: readonly Pick<Opening, "as_of" | "lots">[], rows: readonly AccountStatementRow[], as_of: string) {
  for (const { as_of: since, lots } of starts) {
    let purchases = lots.filter(lot => lot.isin === position.isin).map(({ reference, acquired_on, quantity }) => ({ reference, acquired_on, quantity }));
    let held = purchases.reduce((sum, lot) => sum + units(lot.quantity), 0n);
    const later = rows.filter(row => row.isin === position.isin && (row.type === "Buy" || row.type === "Sell") && parseLightyearDate(row.date) > since && parseLightyearDate(row.date) <= as_of)
      .sort((a, b) => lightyearTimestampSeconds(a.date)! - lightyearTimestampSeconds(b.date)!);
    for (const row of later) {
      const quantity = row.quantity_text ?? String(row.quantity);
      if (row.type === "Buy") purchases.push({ reference: row.reference, acquired_on: parseLightyearDate(row.date), quantity });
      held += row.type === "Buy" ? units(quantity) : -units(quantity);
      if (!held) purchases = [];
    }
    const [only] = purchases;
    if (purchases.length === 1 && !only!.reference.startsWith("AVG-") && held === units(position.quantity)) return { ...position, reference: only!.reference, acquired_on: only!.acquired_on };
  }
  return position;
}

/** The confirmed positions that a plan is calculated from: the saved ones, unless the owner gives the first ones or changes the method. */
function openingOf(run: Run, given: CostBasisInput | undefined,
  target: { account: number; dimension: number | null; gainAccount: number; fxAccount: number },
  replayThrough: (opening: Opening, day: string) => Opening["lots"] | undefined): Opening | undefined {
  const review = run.start.historical_review;
  const fact = factsOf("lots", run.scope).find(row => row.as_of >= run.since);
  const orders = [...run.coverage.movements.values()].filter(row => row.kind === "trade" && !row.is_cash_fund && row.date > run.since);
  const evidence = (day: string) => ordersEvidence(run.coverage, orders, run.since, day, target);
  const old = fact && evidence(fact.as_of);
  const stale = fact && (changed(fact, old?.ledger_sha256) ||
    (review?.as_of === fact.as_of && positionsDigest(fact.lots, "fifo") !== review.positions_sha256));
  if (stale && !given) throw new CostBasisError(`The orders or investment entries up to ${fact.as_of} changed. Confirm the reconciled lots again with cost_basis, after checking the corrected entries, or give lots from before the affected orders.`);
  const saved = fact && !stale ? { as_of: fact.as_of, method: fact.method, reconciliation_id: fact.reconciliation_id, lots: fact.lots, supporting: fact.supporting, ledger_sha256: fact.ledger_sha256 } : undefined;
  if (!given && !saved) {
    if (review) throw new CostBasisError(`Restore the reviewed FIFO lots of ${review.as_of} with cost_basis before booking trades.`);
    return undefined;
  }
  // Only a whole monthly journal can be checked against its investment postings.
  const cutoff = given?.as_of ?? saved!.as_of;
  const months = new Set(orders.filter(row => row.date <= cutoff).map(row => run.coverage.monthlyOf(row.reference)?.id));
  for (const row of orders) {
    if (row.date <= cutoff) continue;
    const journal = run.coverage.monthlyOf(row.reference);
    if (journal && months.has(journal.id)) throw new CostBasisError(`The opening lots of ${cutoff} split monthly entry ${journal.id}. Confirm reconciled lots at month-end (${journal.effective_date.slice(0, 10)}) or later.`);
  }
  const report = new Set(factsOf("sale_cost", run.scope).filter(row => row.day > run.since).map(row => row.key));
  const trades = new Map(orders.map(row => [row.reference, row.trade?.type]));
  const untypedResults = new Set([target.gainAccount, target.fxAccount].filter(id => !run.chart.find(a => a.id === id)?.account_type_est));
  for (const group of run.coverage.groups) {
    if (group.keys.some(key => report.has(key))) throw new CostBasisError("A sale since the start uses the cost from a gains report. Confirm a new start on or after that sale with reconciled lots before calculating costs.");
    if (group.by !== "tool") continue;
    const buys = group.keys.some(key => trades.get(key) === "Buy");
    const sells = group.keys.some(key => trades.get(key) === "Sell");
    const postings = group.journals.flatMap(j => j.postings ?? []);
    // A zero-cost sale has no investment credit. A credit on another dimension is not zero.
    const wrongCredit = sells && postings.some(p => !p.is_deleted && p.type === "C" && run.isCovered(p.accounts_id) &&
      !untypedResults.has(p.accounts_id) && !isPosting(p, run.scope.broker_account, run.scope.broker_dimension_id) && !isPosting(p, target.account, target.dimension));
    if (wrongCredit || (fact && buys && !postings.some(p => isPosting(p, target.account, target.dimension)))) {
      throw new CostBasisError(`The investment account or dimension differs from entry ${group.ids.join(", ")}. For an account transfer, confirm a new start with reconciled lots after the transfer.`);
    }
  }
  if (!given) return saved;
  const { as_of, method, reconciliation_id, lots } = openingLots(given);
  const { ledger_sha256, supporting, changeFrom } = evidence(as_of);
  const opening = { as_of, method, reconciliation_id, lots, ledger_sha256, supporting };
  if (as_of < run.since) throw new CostBasisError(`The opening lots must be those of the start line (${run.since}) or of a later day.`);
  if (as_of > run.covered) throw new CostBasisError(`The opening lots cannot be later than ${run.covered}, the last complete day of the reading.`);
  if (!saved || as_of > saved.as_of) requireSettledSuccessor(run, as_of);
  if (!saved || as_of > saved.as_of || given.method_change || method !== saved.method) {
    const early = orders.filter(row => row.date <= as_of && !["booked", "none"].includes(run.coverage.of(row.reference).state)), rows = new Map(run.rows.map(row => [row.reference, row]));
    if (early.length) throw new CostBasisError(`${early.length} trade(s) dated up to ${as_of}, the day of the opening lots, are not booked: ${early.slice(0, 10).map(row => rowName(rows.get(row.reference)!)).join("; ")}. The lots do not cover them, so nothing is booked. ` +
      "Book them first, with opening lots from before them. Once they are in the books, the opening lots must include them.");
  }
  // A later date alone cannot replace a reviewed position. The total investment
  // balance would miss swapped FIFO costs and changes in the number of shares.
  if (review) {
    const baseline = as_of === review.as_of ? "fifo" : saved?.method;
    // A documented change starts the following day. Another account may
    // have confirmed the change already, but the original lots still stand.
    const closingMethod = given.method_change && !given.method_change.restore_from ? given.method_change.from : method;
    if (closingMethod !== baseline && (given.method_change || periodAt(storedPeriods(), dayAfter(as_of))?.method !== method))
      throw new CostBasisError("Use the method of the reviewed opening until an approved change at the start of a financial year.");
    let expected = as_of === review.as_of ? review.positions_sha256 : undefined;
    let expectedLots = as_of === review.as_of ? review.closed_period?.opening_lots_sha256 : undefined;
    if (!expected && saved) {
      const positions = as_of === saved.as_of ? saved.lots : replayThrough(saved, as_of);
      if (positions) {
        expected = positionsDigest(positions, saved.method);
        if (review.closed_period) expectedLots = lotsDigest(method === "fifo" && saved.method === "weighted_average" ? positions.map(lot => singlePurchase(lot, [saved, { as_of: run.since, lots: [] }], run.rows, as_of)) : positions);
      }
    }
    if (review.closed_period && lotsDigest(lots) !== expectedLots)
      throw new CostBasisError("Keep the original purchase references and order of all remaining lots from the reviewed close and booked trades. Omit cost_basis to carry them forward.");
    if (!baseline || positionsDigest(lots, baseline) !== expected)
      throw new CostBasisError(`The lots of ${as_of} must follow from the reviewed opening and booked orders. Omit cost_basis to carry them forward, or repeat the historical review after corrections. ${reviewedSplitRemedy}`);
  }
  if (!saved || given.method_change || method !== saved.method) return opening;
  if (as_of > saved.as_of) {
    // A new reconciliation replaces individual costs, but the investment balance must still agree.
    const total = (rows: typeof lots) => rows.reduce((sum, lot) => sum + lot.carrying_cents, 0);
    const change = changeFrom(old!);
    if (change !== undefined && total(lots) - total(saved.lots) !== change)
      throw new CostBasisError(`The change in holdings through ${as_of} differs from the investment postings. Preview without cost_basis to check for other brokers and exclude unrelated entries with own_entries. Then confirm reconciled lots or confirm a new start after the corrections.`);
    return opening;
  }
  // The same positions given again, or those of a later day as an earlier answer returned them.
  const wayOut = `The positions of ${saved.as_of} are saved and carried on from there, so cost_basis can be left out. If the saved ones are wrong, confirm a new start (book_lightyear_fx_revaluation, mode "opening") and give the positions of that day.`;
  if (as_of < saved.as_of) throw new CostBasisError(`These opening lots are from ${as_of}. ${wayOut}`);
  if (!samePositions(saved.lots, lots, method)) throw new CostBasisError(`These opening lots of ${as_of} are not what the books give for that day. ${wayOut}`);
  return saved;
}

export function registerLightyearTrades(server: McpServer, { api, runtimeSafetyContext, deps, bundleRequirement }: LightyearToolContext): void {
  const frequencyHistory = deps.bookingFrequency?.history ?? getLightyearBookingFrequencyHistory;
  registerTool(server, "book_lightyear_trades",
    "Book Lightyear stock Buy/Sell trades and conversions. DRY RUN by default (dry_run=true). The owner decides once where purchase fees go (reporting_method), and the choice is saved. Use cost_basis for reconciled FIFO or weighted average. Without reconciled lots, use capital_gains_file for the cost basis of sales with expensed fees. monthly_mixed makes one entry of a closed month. USD is kept at its average EUR cost. Check both the fee and exchange result of hand conversions. A combined purchase or sale can require reconciled lots before the next sale. Needs the start that the owner confirms once with book_lightyear_fx_revaluation. Movements of the last 7 days wait." + bundleRequirement,
    {
      file_path: z.string().optional().describe(`CSV only. ${INLINE_INPUT_LIMIT_NOTE} Provide file_path or file_ref. Omit both with mcp_activity.`),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Use the same MCP pages for preview and execution. A from/through window includes only the selected dates and earlier fills the parser includes for late settlement. Use a closed month for monthly_mixed. No CSV or gains file."),
      capital_gains_file: z.string().optional().describe("Lightyear gains CSV for sales, exported with the company's cost method (FIFO or average cost). Omit when using reconciled cost_basis."),
      capital_gains_file_ref: z.string().optional().describe("Opaque Lightyear capital-gains file reference; exclusive with capital_gains_file."),
      capital_gains_method: z.enum(["fifo", "weighted_average"]).optional().describe("Only when the gains file's name does not end with FIFO or AVERAGE_COST: the method the user confirms choosing at export."),
      capital_gains_method_change: methodChangeSchema.optional().describe("As cost_basis.method_change, for sales from a gains file. Start the statement on the first day of the financial year unless using restore_from. If overlap is needed, first save the longer reading with book_lightyear_distributions after approval."),
      earlier_gains_method: earlierGainsMethodSchema.optional().describe("Only when a refusal asks for it: the method the company has used until now, stated by the owner."),
      investment_account: z.number().describe("Investment/securities account (e.g. 1550 Finantsinvesteeringud)"),
      investment_dimension_id: z.number().optional().describe("Dimension ID for investment account (accounts_dimensions_id)"),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      gain_loss_account: z.number().optional().describe("Realized gain account, credited on a sell gain (default: auto-detect 'Tulu aktsiatelt ja osadelt', standard 8330)"),
      loss_account: z.number().optional().describe("Realized loss account, debited on a sell loss (default: auto-detect 'Kulu aktsiatelt ja osadelt', standard 8335)"),
      fee_account: z.number().optional().describe("Expensed trade and currency exchange fees (default 8335). At cost, the fee of an exchange made for one purchase goes into the share instead."),
      reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).optional().describe("Where purchase fees go, by the annual report the company files. efs_micro_abridged_cost: into the share's cost (micro-enterprise abridged report, sales need cost_basis). efs_fair_value: into expenses (small-enterprise abridged or full report with listed shares). No default. Omit once saved."),
      reporting_method_change: reportingMethodChangeSchema.optional().describe("Only when the owner changes the treatment of purchase fees from a day on. Give the new one in reporting_method."),
      cost_basis: costBasisArgument.optional().describe("Reconciled holdings and FIFO or weighted average. Use lots or opening_from_history with MCP. For combined or split hand purchases, including a debit shared by brokers, shared fees and corrections, confirm lots after the relevant entries and before the sale under either method. For tied FIFO purchases give lots in acquisition order after the tie and before selling. No gains file or custom filters."),
      monthly_mixed: monthlyMixedSchema.optional().describe("One month-end entry for all trades and conversions of a closed month. Income and transfers remain separate."),
      monthly_page: z.number().int().min(1).optional().describe("With monthly_mixed: the page of the month's list to show."),
      skip_tickers: z.string().optional().describe("Comma-separated tickers to skip (default: BRICEKSP, ICSUSSDP). Pass \"none\" to disable; the empty string is treated as the default."),
      fx_account: z.number().optional().describe("Realised FX gain/loss account for USD paid out (default: auto-detect 'Kasum/kahjum valuutakursi muutustest' / Profit (loss) from exchange rate differences, standard 8500)."),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) when the statement's file name does not carry it."),
      ...answerShape,
      dry_run: z.boolean().optional().describe("Preview without creating entries (default true)"),
      plan_handle: z.string().optional().describe("Required for dry_run=false. Preview again if supporting journals or confirmed records changed."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Trades" },
    async ({ file_path, file_ref, capital_gains_file, capital_gains_file_ref, mcp_activity, monthly_page, cost_basis: cost_basis_argument, dry_run, plan_handle, ...args }) => {
      const { capital_gains_method, capital_gains_method_change, earlier_gains_method, investment_account, investment_dimension_id, broker_account, broker_dimension_id, monthly_mixed, reporting_method, reporting_method_change, lightyear_account } = args;
      const skipInput = args.skip_tickers?.trim() || [...KNOWN_CASH_EQUIVALENT_TICKERS].join(",");
      const skipSet = skipInput.toLowerCase() === "none" ? new Set<string>() : new Set(skipInput.split(",").map(ticker => ticker.trim()).filter(Boolean));
      const hasGainsFile = Boolean(capital_gains_file || capital_gains_file_ref), { activity, input, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity);
      if (reporting_method !== undefined && !["efs_micro_abridged_cost", "efs_fair_value"].includes(reporting_method)) return planErrorResult("lightyear_reporting_method", "Choose efs_micro_abridged_cost or efs_fair_value.");
      if (reporting_method_change && !reportingMethodChangeSchema.safeParse(reporting_method_change).success) return planErrorResult("lightyear_reporting_method", "Confirm the earlier treatment of purchase fees, the first day of the new one and the owner's reason.");
      if (mcp_activity !== undefined && (!activity || !input || !activity.reconciled || !lightyear_account || [file_path, file_ref, capital_gains_file, capital_gains_file_ref].some(value => value !== undefined) || (monthly_mixed === undefined
        ? !activity.evidence.current_coverage : !activity.evidence.eligible_for_mixed_draft || !("month" in activity.evidence) || monthly_mixed.month !== activity.evidence.month))) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") + (monthly_mixed === undefined
          ? "For per-trade entries from MCP pass reconciled pages read through today UTC (booked_through = today), a closed month or a from/through window ending yesterday at the latest, and lightyear_account. Omit files. "
          : "For one entry of a month from MCP pass the reconciled pages of that closed month and lightyear_account. Omit files. ") + (activity && monthly_mixed ? activity.evidence.note + " " : "") + activityHelp);
      }
      let cost_basis: CostBasisInput | undefined;
      let checkOpening: ((run: Awaited<ReturnType<typeof runOf>>) => ReturnType<typeof toolError> | undefined) | undefined;
      const { opening_from_history, ...typedOpening }: Partial<z.infer<typeof costBasisArgument>> = cost_basis_argument ?? {};
      if (opening_from_history) {
        if (!activity || !input || typedOpening.lots) return planErrorResult("lightyear_cost_basis_review", "opening_from_history needs mcp_activity read from the beginning and no lots.");
        try {
          const { method, as_of, reconciliation_id } = typedOpening as CostBasisInput;
          if (as_of !== dayBefore(activity.period.from)) throw new CostBasisError(`as_of must be ${dayBefore(activity.period.from)}, the day before the period.`);
          const { confirmed_opening, ...splits } = opening_from_history;
          const start = startOf({ lightyear_account: lightyear_account!.toUpperCase(), broker_account, broker_dimension_id: await resolvedDimension(api, broker_account, broker_dimension_id) });
          const fees = planFeeMethod(start ? savedFeeMethods(start, start) : [], start?.as_of ?? as_of, activity.period.to, reporting_method, reporting_method_change);
          if ("refused" in fees) return planErrorResult("lightyear_reporting_method", fees.refused);
          if (!fees.periods.length) return planErrorResult("lightyear_reporting_method", feeMethodQuestion("The cost of the holdings depends on the purchase fees."));
          const history = wholeHistory(activity, input, as_of);
          const opening = await openingFromHistory(history, activity.rows, { ...splits, method, reporting_method: day => feeMethodAt(fees.periods, day) }, deps.ecb, undefined,
            async () => ({ journals: await api.journals.listAllWithPostings(), isInvestment: onAccount(investment_account, await resolvedDimension(api, investment_account, investment_dimension_id)), isBroker: onAccount(broker_account, start?.broker_dimension_id), ...(start ? { lightyear_account: start.lightyear_account } : {}) }));
          const historyDigest = createHash("sha256").update(canonicalPlanJson([history.rows, opening.orderCosts])).digest("hex");
          const splitNote = splits.splits?.some(s => s.first_day === dayAfter(as_of))
            ? "Compare the post-split quantities before the first day's trades. The EUR cost is unchanged from the prior close. " : "";
          const inBooks = {
            investment_account, investment_dimension_id: await resolvedDimension(api, investment_account, investment_dimension_id),
            broker_account, broker_dimension_id: await resolvedDimension(api, broker_account, broker_dimension_id),
          };
          const named = (account: number, dimension: number | null) => account + (dimension === null ? "" : ` (dimension ${dimension})`);
          // Use the journals of the very same run that will cost the sale. Before the start we can only show an estimate.
          checkOpening = run => {
            if ("error" in run && run.code !== "lightyear_start_missing") return;
            const review = "error" in run ? undefined : openingCostReview(history.rows, opening.orderCosts,
              run.evidence ?? { journals: [], unread: [] }, { ...inBooks, gainAccount, lossAccount, feeAccount });
            const opening_confirmation = "error" in run || review?.differences ? undefined : createHash("sha256").update(canonicalPlanJson(stripUndefinedDeep([String(api.journals.connectionFingerprint), lightyear_account!.toUpperCase(), activity.period.account_digest,
              as_of, method, fees.periods, reconciliation_id, splits, opening.opening_sha256, historyDigest, review, inBooks, approvedEvidence(run)]) as PlanData)).digest("hex");
            if (opening_confirmation && confirmed_opening === opening_confirmation) return;
            return { content: [{ type: "text", text: toMcpJson({
              status: review?.differences ? "opening_cost_review_required" : "opening_confirmation_required", mutation_occurred: false, method, as_of, reconciliation_id,
              opening_cost_review: review,
              opening_confirmation, holdings: opening.holdings.map(holding => ({ ...holding, ticker: wrapUntrustedOcr(holding.ticker) ?? "" })), total_carrying_eur: opening.total_carrying_eur, lots: opening.lots,
              ...splits, ...inBooks,
              ...(confirmed_opening ? { warning: "The holdings, their supporting journals or what they are used for changed. Reconcile them again." } : {}),
              next_action: splitNote + (opening.unclear && opening.unclear + " ") + (review?.differences ? "Individual investment postings differ from the calculated costs even if the closing total agrees. Check the entries and fee treatment. Correct the differences or supply explicit reconciled cost_basis.lots without opening_from_history." :
                !opening_confirmation ? 'First confirm the start with book_lightyear_fx_revaluation in mode "opening". Then repeat this preview.' :
                (review?.unchecked ? "Review unchecked trades separately, including foreign, combined, missing or ambiguous entries. Tentative differences are only possible matches. " : "") +
                `Show the owner these holdings at the end of ${as_of}, with their lots. Compare the quantities with Lightyear and the total with investment account ${named(investment_account, inBooks.investment_dimension_id)} in the books (compute_account_balance, date_to ${as_of}). ` +
                `Purchases and sales will go through broker account ${named(broker_account, inBooks.broker_dimension_id)}. ` +
                "They can differ if earlier trades were booked in another way (other fee treatment, other exchange rates, a revaluation): then use the books' values as lots. " +
                "When the owner confirms, repeat this call with opening_from_history.confirmed_opening = opening_confirmation. Nothing is booked yet."),
            }) }] };
          };
          cost_basis = { ...typedOpening, lots: opening.lots, balances_and_fees_reconciled: true } as CostBasisInput;
        } catch (error) {
          if (error instanceof CostBasisError) return planErrorResult("lightyear_cost_basis_review", error.message);
          throw error;
        }
      } else if (cost_basis_argument) cost_basis = cost_basis_argument as CostBasisInput;
      if (cost_basis !== undefined && (hasGainsFile || args.skip_tickers !== undefined)) {
        return planErrorResult("lightyear_cost_basis_review", "Use reconciled opening lots and a complete statement. Omit the broker gains file and ticker filters.");
      }
      if (earlier_gains_method && !earlierGainsMethodSchema.safeParse(earlier_gains_method).success) return planErrorResult("lightyear_cost_method_review", "earlier_gains_method requires the owner's confirmation of the earlier method.");
      if (capital_gains_method_change && !methodChangeSchema.safeParse(capital_gains_method_change).success) return planErrorResult("lightyear_cost_method_review", "Confirm the change of method, its reason and consideration of the comparative figures.");
      if (!hasGainsFile && (capital_gains_method !== undefined || capital_gains_method_change !== undefined)) return planErrorResult("lightyear_cost_method_review", "capital_gains_method and capital_gains_method_change need a gains file.");
      if (monthly_mixed !== undefined && (args.skip_tickers !== undefined || (cost_basis && cost_basis.reconciliation_id !== monthly_mixed.reconciliation_id))) {
        return planErrorResult("lightyear_monthly_review", "Use a complete month with one reconciliation ID. Omit ticker filters.");
      }
      const normalizedArgs = stripUndefinedDeep({
        ...args, ...(activity ? { mcp_activity: activity.evidence } : {}), cost_basis, skip_tickers: [...skipSet].sort().join(","), has_capital_gains_file: hasGainsFile, lightyear_account: lightyear_account?.toUpperCase(),
      }) as PlanRecord;

      const chart = await api.readonly.getAccounts();
      const gainAccount = resolveSecuritiesIncomeAccount(chart, args.gain_loss_account), lossAccount = resolveSecuritiesExpenseAccount(chart, args.loss_account), feeAccount = resolveSecuritiesExpenseAccount(chart, args.fee_account), fxAccount = resolveFxAccount(chart, args.fx_account);
      const accountErrors = validateAccounts(chart, [
        { id: investment_account, label: "Investment account", rejectEquity: true },
        { id: broker_account, label: "Broker account", rejectEquity: true },
        { id: feeAccount, label: "Fee account", rejectEquity: true },
        { id: gainAccount, label: "Gain account", rejectEquity: true },
        { id: lossAccount, label: "Loss account", rejectEquity: true },
      ]);
      if (investment_account === broker_account || [feeAccount, gainAccount, lossAccount, fxAccount].some(id => id === investment_account || id === broker_account)) {
        accountErrors.push("Choose separate investment and broker cash accounts. Neither may be used for income, loss or fees.");
      }
      if (accountErrors.length > 0) return toolError({ error: "Account validation failed", details: accountErrors, hint: "Use list_accounts to find correct account numbers." });
      const dimension = await resolvedDimension(api, investment_account, investment_dimension_id);
      const accounts = { investment_account, ...(dimension === null ? {} : { investment_dimension_id: dimension }), broker_account, ...(broker_dimension_id === undefined ? {} : { broker_dimension_id }), gainAccount, lossAccount, feeAccount, fxAccount };

      /** The same for the preview and the execute, which passes the approved sources and rates. */
      const build = async (bindings: readonly unknown[] = [], frozen?: FrozenFxOutcomes) => {
        const source = await readSource({ runtimeSafetyContext, ...(activity && input ? { activity, input } : {}), file: activity ? {} : fileInputSource(file_path, file_ref), ...(file_path === undefined ? {} : { file_path }), binding: bindings[0], ...(lightyear_account === undefined ? {} : { lightyear_account }), ...(args.statement_exported_on === undefined ? {} : { exported_on: args.statement_exported_on }) });
        if ("error" in source) return source;
        const snapshots: FileInputSnapshot[] = source.snapshot ? [source.snapshot] : [], sourcePaths: PlanData[] = source.bound ? [source.bound] : [];

        // Lightyear's gains report, for sales at the broker's cost.
        let gainsPath: string | undefined, gainsRows: CapitalGainsRow[] | null = null, gainsMethod: CostMethod | undefined;
        const askMethod = () => ({ error: planErrorResult("lightyear_cost_method_review", "The gains file's name does not show its cost method (Lightyear ends it with FIFO or AVERAGE_COST), and neither does its content. " +
          "Ask the user which method was chosen when exporting it, and pass the answer in capital_gains_method. Never guess it.") });
        if (hasGainsFile) {
          const gainsSource = fileInputSource(capital_gains_file, capital_gains_file_ref), snapshot = await readCsvSnapshot(gainsSource, FILE_REFERENCE_OPERATIONS.lightyearGains, runtimeSafetyContext, bindings[1]), path = snapshot.canonicalPath() ?? capital_gains_file;
          gainsPath = path;
          const named = gainsMethodFromFileName(path);
          gainsMethod = capital_gains_method ?? named ?? undefined;
          if (!gainsMethod && capital_gains_method_change) return askMethod();
          if (named && named !== gainsMethod) return { error: planErrorResult("lightyear_cost_method_review", `The gains file's name says ${COST_METHOD_NAMES[named]}, but capital_gains_method says ${COST_METHOD_NAMES[gainsMethod!]}. Check which report it is.`) };
          sourcePaths.push(planBoundFileReference(gainsSource, snapshot, FILE_REFERENCE_OPERATIONS.lightyearGains));
          gainsRows = parseCapitalGains(snapshot.text());
          snapshots.push(snapshot);
        }

        const run = await runOf({ api, source, scope: await scopeOf(api, source.account, broker_account, broker_dimension_id), answers: args, monthly: !!monthly_mixed,
          reconciliation: cost_basis ? { as_of: cost_basis.as_of, account: investment_account, dimension } : undefined,
          ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) });
        const question = checkOpening?.(run);
        if (question) return { error: question };
        if ("error" in run) return run;
        const { lightyear_account: account } = run.scope;
        if (hasGainsFile && gainsAccountConflict(gainsPath, account)) return { error: invalidArguments("The capital gains file names another Lightyear account. Select the matching export.") };

        // One frequency in a month.
        let history: LightyearBookingFrequencyEntry[];
        try { history = frequencyHistory(account); } catch (error) { return { error: planErrorResult("lightyear_booking_frequency_unreadable", error instanceof Error ? error.message : String(error)) }; }
        const hold: LightyearTradesPlanInput["hold"] = monthly_mixed ? undefined : (date, isTrade) => {
          const month = date.slice(0, 7);
          // A fill dated before the window settled after the previous window was read.
          return isTrade && activity?.window && date < activity.period.from && effectiveLightyearBookingFrequency(history, month)?.frequency === "monthly"
            ? { ids: [], message: `Filled on ${date} (UTC), before this window, and settled after the previous read. ${month} is booked as one monthly journal: check that this trade is in it. Not booked individually.` } : undefined;
        };

        const month = monthly_mixed?.month, period = month ? { from: `${month}-01`, to: monthEnd(month) } : { ...source.period, to: source.period.to < run.covered ? source.period.to : run.covered };
        const fees = planFeeMethod(savedFeeMethods(run.scope, run.start), run.since, period.to, reporting_method, reporting_method_change);
        if ("refused" in fees) return { error: planErrorResult("lightyear_reporting_method", fees.refused) };
        const policy: FeePolicy | undefined = fees.periods.length ? day => feeMethodAt(fees.periods, day) : undefined, calculate = !hasGainsFile && policy;
        const askFees = (why: string) => ({ error: planErrorResult("lightyear_reporting_method", feeMethodQuestion(why)) });
        if (!policy && (cost_basis || month)) return askFees(month ? "The monthly entry names the treatment of purchase fees, which is not decided yet." : "The cost of the holdings depends on the purchase fees.");
        const changed = month && fees.periods.find(p => p.changed_from && p.from > period.from && p.from > dayAfter(run.since) && p.from <= period.to);
        if (changed) return { error: planErrorResult("lightyear_monthly_review", `The treatment of purchase fees changes on ${changed.from}, inside ${month}. One monthly entry can have only one treatment. Book this month with one entry per trade.`) };
        const planWith = (opening: Opening | undefined, days: LightyearTradesPlanInput["period"]) => planLightyearTrades({
          run, period: days, needs_exchanges: true, ...(opening ? { opening } : {}), ...(policy ? { reporting_method: policy } : {}), gainsRows, ...(gainsMethod ? { gains_method: gainsMethod } : {}), skipSet, accounts, ...(hold ? { hold } : {}),
        });
        let opening: Opening | undefined;
        try {
          const review = run.start.historical_review;
          if (review && (review.investment_account !== investment_account || review.investment_dimension_id !== dimension))
            throw new CostBasisError("Use the investment account and dimension of the reviewed historical opening.");
          if (review && !calculate)
            throw new CostBasisError("Use the reviewed positions. Omit the gains file and ticker filters.");
          if (calculate) opening = openingOf(run, cost_basis, { account: investment_account, dimension, gainAccount, fxAccount },
            (saved, to) => planWith(saved, { from: dayAfter(run.since), to }).cost_basis?.closing_lots);
        } catch (error) {
          if (!(error instanceof CostBasisError)) throw error;
          return { error: toolError({ error: error.message, category: "lightyear_cost_basis_review", retry: "never", mutation_occurred: false, needs_decision: run.coverage.questions }) };
        }
        const projection = planWith(opening, period), feeOf = new Map(run.rows.map(row => [row.reference, row.fee]));
        const settlesFee = ({ resultRow: { conversion_fee } }: typeof projection.commands[number]) => !!conversion_fee?.purchase_reference && run.coverage.of(conversion_fee.purchase_reference).state !== "booked";
        if (!policy) {
          const buys = projection.commands.filter(command => command.tradeType === "Buy" && !KNOWN_CASH_EQUIVALENT_TICKERS.has(command.ticker) && (feeOf.get(command.reference) !== 0 || command.resultRow.purchase_fees)).length;
          const sales = projection.commands.some(command => command.tradeType === "Sell" && !command.at_par) || (!hasGainsFile && args.skip_tickers === undefined && factsOf("lots", run.scope).length > 0 &&
            projection.planned.some(entry => entry.kind === "result" && entry.row.type === "Sell" && entry.row.status === "skipped" && run.coverage.of(entry.row.reference).state === "open"));
          // The purchase of an exchange can be held while the exchange itself can be booked. That would settle its fee.
          const exchanges = projection.commands.filter(settlesFee).length;
          if (!buys && exchanges) return askFees(`${exchanges} exchange(s) into dollars in this plan were made for one purchase and have a fee.`);
          if (buys || sales) return askFees(buys ? `${buys} purchase(s) in this plan have a fee.` : "The cost of a sale in this plan depends on how the purchase fees were treated.");
        }
        if (run.start.historical_review?.closed_period && opening) {
          if (projection.commands.some(command => command.date <= opening.as_of))
            return { error: planErrorResult("lightyear_cost_basis_review", "A proposed entry would change the reviewed lots. Resolve it before advancing cost_basis or repeat the historical review.") };
          if (cost_basis && opening.as_of > (factsOf("lots", run.scope)[0]?.as_of ?? run.since)) {
            const balance = run.replay(new Set()).at(opening.as_of);
            if (balance.usd_cents || balance.eur_cents || balance.residual_cents)
              projection.warnings.push(`Complete and register any required USD revaluation through ${opening.as_of} before approving these lots. Afterwards, a new journal through that date requires a fresh historical review.`);
          }
        }
        // The plan must cover activity outside the displayed window through the
        // proposed reconciliation date, before its handle can be issued.
        const { bindLots } = run;
        if (bindLots && projection.facts) projection.facts = projection.facts.map(fact => fact.kind === "lots" ? bindLots(fact) : fact);
        if (run.start.historical_review && projection.planned.some(p => p.kind === "result" && p.row.type === "Sell" && p.row.status === "skipped"))
          projection.warnings.push(reviewedSplitRemedy);
        if (opening && !cost_basis?.complete_statement_confirmed) {
          const issue = savedSaleSplitReview(run.rows, opening, projection.commands, !!run.start.historical_review?.closed_period);
          if (issue) {
            const remedy = run.start.historical_review ? reviewedSplitRemedy : "If so, reconcile the adjusted lots in cost_basis before the sale.";
            return { error: planErrorResult("lightyear_cost_basis_review", issue + " " + remedy + " Otherwise supply cost_basis again after confirming no corporate action in this interval.") };
          }
        }
        if (projection.gainsMethodMissing) return askMethod();
        // Fee treatment changes the carrying value, including on future sales. Renaming a journal does not change it.
        const isFeeFree = ({ document_number }: Journal) => { const claim = claimOf(String(document_number ?? "")); return claim?.kind === "movement" && feeOf.get(claim.key) === 0; };
        const conflict = policy && run.journals.find(journal => {
          if (journal.is_deleted || !journal.effective_date || journal.effective_date.slice(0, 10) <= run.since) return false;
          const title = journal.title ?? "";
          if (isCashFundTitle(title)) return false;
          const prior = /^Lightyear (?:Buy: .* \[|\d{4}-\d{2} trades \(\d+\) )(efs_micro_abridged_cost|efs_fair_value)\b/.exec(title)?.[1] ??
            // Without a fee the title names no treatment, and either one gives the same entry.
            (title.startsWith("Lightyear Buy: ") && !isFeeFree(journal) ? "efs_fair_value" : undefined);
          return prior && prior !== feeMethodAt(fees.periods, journal.effective_date.slice(0, 10));
        });
        if (conflict && (reporting_method_change || projection.planned.some(entry => entry.kind === "command" ? entry.command.tradeType === "Buy" || entry.command.tradeType === "Sell"
          : hasGainsFile && entry.row.type === "Sell" && run.coverage.of(entry.row.reference).state === "open"))) {
          return { error: planErrorResult("lightyear_cost_basis_review", `The proposed fee treatment conflicts with earlier trades (entry ${conflict.id} of ${conflict.effective_date.slice(0, 10)}). Reconcile the company's reporting method and prior carrying values before continuing. A gains file alone does not establish their carrying value. ` +
            `If the owner has decided to change the treatment after that entry, give reporting_method_change with a later first_day. Earlier entries then stay as they are.`) };
        }
        if (projection.commands.some(command => command.gains_method && fees.periods.some(p => p.changed_from && p.from <= command.date)))
          return { error: planErrorResult("lightyear_cost_basis_review", "The treatment of purchase fees has changed, so the gains report does not show what the books hold for each lot. Give the reconciled lots in cost_basis and omit the gains file.") };
        if (conflict && fees.source === "given") projection.warnings.push(`The choice for purchase fees is not saved, because entry ${conflict.id} was booked with the other one. Settle that with the owner before booking purchases.`);
        // A plan that the choice does not touch saves none: the owner may have been asked about something else.
        else if (fees.periods.length && (fees.source !== "given" || projection.commands.some(command => settlesFee(command) || (command.reporting_method && !command.at_par)))) {
          projection.feeMethod = fees;
          if (fees.source !== "saved") projection.facts = [...projection.facts ?? [], { ...run.scope, kind: "fee_method", periods: fees.periods }];
        }
        if (reporting_method_change) {
          const { first_day } = reporting_method_change, year = financialYearContaining(chart, [...run.journals], first_day, true)?.period;
          if (year && year.from !== first_day) projection.warnings.push(`The treatment of purchase fees would change on ${first_day}, inside the financial year ${year.from} to ${year.to}${year.source === "calendar" ? " (the calendar year is assumed)" : ""}. ` +
            "One annual report uses one method for the whole year, so a change of method starts on the first day of a financial year. A later day is right only when it corrects how small fees were booked and the owner has agreed.");
        }
        const shown = new Set(projection.planned.flatMap(entry => entry.kind === "command" ? [entry.command.reference, entry.command.conversion_reference ?? ""] : [entry.row.reference]));
        projection.warnings.push(...month ? source.notes : readingNotes(run, source, source.rows), ...unknownTypesWarning(source.rows), ...stillOpen(run, projection.replay, shown));
        const pendingDuplicates = pendingDrafts(run.coverage, new Set(projection.duplicates.map(row => row.reference)));

        // The company's cost method.
        const change = cost_basis?.method_change ?? capital_gains_method_change, first = source.named && (source.named.from > run.since ? source.named.from : dayAfter(run.since));
        const basis = change?.restore_from ? { method: cost_basis?.method ?? gainsMethod!, as_of: dayBefore(change.restore_from) }
          : cost_basis ?? (gainsMethod && first ? { method: gainsMethod, as_of: dayBefore(first) } : undefined);
        if (change && !basis) return { error: planErrorResult("lightyear_cost_method_review", "Use the original account statement with its dates in the file name, starting on the first day of the financial year.") };
        const decision: MethodDecision = {
          since: run.since,
          ...(earlier_gains_method ? { stated: earlier_gains_method.method } : {}),
          ...(change && basis ? { change: { method: basis.method, from: dayAfter(basis.as_of), confirmed: change } } : {}),
        };
        const evidence = methodEvidence(run.journals), trades = projection.commands.filter(command => !command.at_par && (command.cost_basis || command.gains_method)).map(({ date, cost_basis, gains_method }) => ({ date, ...(cost_basis ? { cost_basis: { method: cost_basis.method } } : {}), ...(gains_method ? { gains_method } : {}) }));
        const method = planCostMethod(trades, evidence, decision);
        if ("hold" in method) return { error: planErrorResult("lightyear_trade_history_review", method.hold) };
        if (method.periods.length) projection.costMethod = method;
        // After a switch, the journal alone must still show which report was used.
        if (method.periods.some(period => period.from !== null)) for (const command of projection.commands) {
          if (command.gains_method === "fifo") command.title += " (FIFO)";
        }
        if (earlier_gains_method) projection.methodStatement = `the company has used ${COST_METHOD_NAMES[earlier_gains_method.method]} until now. No journal changes.`;
        if (gainsMethod) projection.warnings.push(...duplicateMethodWarnings(projection.duplicates, evidence, gainsMethod));
        if (change && basis) {
          const review = await reviewMethodChange(api, basis, change, account, frozen !== undefined);
          if (typeof review === "string") return { error: planErrorResult("lightyear_cost_method_review", review) };
          projection.methodChange = review;
        }
        const moved = await movedYearStart(api, projection.costMethod, projection.methodChange, frozen !== undefined);
        if (moved) return { error: planErrorResult("lightyear_cost_method_review", moved) };

        const months = projection.commands.map(command => command.date.slice(0, 7)), mismatch = bookingFrequencyMismatch(history, account, months, month ? "monthly" : "per_trade");
        if (mismatch) return { error: planErrorResult("lightyear_booking_frequency_mismatch", mismatch) };
        projection.bookingFrequency = bookingFrequencyView(history, account, months);
        const wrong = [...(projection.commands.some(command => command.pool !== undefined) ? validateAccounts(chart, [{ id: fxAccount, label: "FX account", rejectEquity: true }]) : []), ...await validateProjectedPostings(api, chart, projection.commands)];
        if (wrong.length) return { error: toolError({ error: "Account validation failed", details: wrong }) };
        if (month) {
          const issue = groupMonth(projection, monthly_mixed, run, feeMethodAt(fees.periods, period.to), activity);
          if (issue) return { error: toolError({ error: issue, category: "lightyear_monthly_review", retry: "never", mutation_occurred: false, ...(projection.ownEntries ? { needs_decision: projection.ownEntries } : {}) }) };
        }
        if (activity && !month) {
          projection.mcpHeld = activity.perTradeHeld;
          if (!opening && projection.planned.some(entry => entry.kind === "result" && entry.row.type === "Sell" && entry.row.status === "skipped")) {
            projection.warnings.push("Lightyear MCP activity has no capital gains report. To book sales from MCP, reconcile the opening holdings once (cost_basis as of the day before the window) or use the Account Statement CSV route with its capital gains file.");
          }
        }
        return { run, projection, reportingMethod: feeMethodAt(fees.periods, period.to), decision, trades, snapshots, sourcePaths, pendingDuplicates, fxOutcomes: run.rates, fingerprint: tradesFingerprint(projection, { ...normalizedArgs, ...approvedEvidence(run, projection.facts) }) };
      };
      const view = { ...(monthly_page === undefined ? {} : { page: monthly_page }) };

      if (dry_run !== false) {
        const built = await build().catch(error => { if (error instanceof CostBasisError) return { error: planErrorResult("lightyear_cost_basis_review", error.message) }; throw error; });
        if ("error" in built) return built.error;
        const { projection, reportingMethod, snapshots, sourcePaths, fxOutcomes, fingerprint, pendingDuplicates } = built;
        let planHandle: string;
        try {
          planHandle = runtimeSafetyContext.planStore.issue(LIGHTYEAR_TRADES_PLAN_DOMAIN, buildLightyearExecutionPlanInput({
            normalizedArgs,
            sourceIdentities: snapshots.map(sourceIdentityRecord),
            privateExtras: { source_paths: sourcePaths, fx_outcomes: fxOutcomes as unknown as PlanData },
            liveSnapshot: { accounts: projection.accounts },
            reviewCommands: tradesReviewCommands(projection),
            fingerprint,
            counts: { total_trades: projection.totalTrades, new_entries: projection.newEntries, would_create: projection.commands.length, duplicates_skipped: projection.duplicates.length },
            totals: { command_count: projection.commands.length },
            exclusions: projection.duplicates.map(row => stripUndefinedDeep({ reference: row.reference, ticker: row.ticker, date: row.date })),
            reviews: projection.planned.filter((entry): entry is { kind: "result"; row: TradeResultRow } => entry.kind === "result")
              .map(({ row }) => stripUndefinedDeep({ reference: row.reference, ticker: row.ticker, status: row.status, skip_reason: row.skip_reason })),
          }));
        } catch (error) {
          if (!(error instanceof PlanStoreError)) throw error;
          return planErrorResult(error.code, error.code === "plan_data_invalid" ? "The complete plan cannot be reviewed safely. Check the source and use a shorter period (mcp_activity from/through, or shorter original exports)." : error.message);
        }
        return { content: [{ type: "text", text: toMcpJson(renderTradesPayload({ mode: "DRY_RUN", projection, reportingMethod, ...view, planHandle, pendingDuplicates })) }] };
      }

      const { plan, error } = consumePlan(runtimeSafetyContext, LIGHTYEAR_TRADES_PLAN_DOMAIN, plan_handle, normalizedArgs);
      if (error) return error;
      return executeLocked(api, async () => {
        const built = await build(storedSourceBindings(plan.privatePayload), readFrozenFxOutcomes(plan.privatePayload));
        if ("error" in built) return built.error;
        const { run, projection, reportingMethod, decision, trades, snapshots, fingerprint, pendingDuplicates } = built, drift = planDrift(plan, snapshots, fingerprint), change = cost_basis?.method_change ?? capital_gains_method_change;
        if (drift) return drift;
        const execution = await executeLightyearJournals({
          api, run, commands: projection.commands, commandId: lightyearTradeCommandId, category: LIGHTYEAR_TRADE_CREATE_CATEGORY, tool: "book_lightyear_trades",
          auditDetails: command => command.auditDetails, facts: projection.facts ?? [],
          ...(projection.costMethod ? { costMethod: { plan: projection.costMethod, decision, trades } } : {}),
          ...(projection.costMethod?.periods.some(period => period.from) ? { stillAllowed: async () => {
            if (await movedYearStart(api, projection.costMethod, projection.methodChange, false)) return false;
            if (!change) return true;
            const { to: method, as_of } = projection.methodChange!, review = await reviewMethodChange(api, { method, as_of }, change, undefined, false);
            return typeof review !== "string" && canonicalPlanJson(review.financial_year) === canonicalPlanJson(projection.methodChange?.financial_year);
          } } : {}),
        });
        return { content: [{ type: "text" as const, text: toMcpJson(renderTradesPayload({
          mode: "EXECUTED", projection, reportingMethod, feeMethodSaved: isDeepStrictEqual(savedFeeMethods(run.scope, undefined), projection.feeMethod?.periods), ...view, methodSaved: decision.saved === true, ...execution, notes: executionNotes(execution.executionReport), pendingDuplicates,
        })) }] };
      });
    });
}
