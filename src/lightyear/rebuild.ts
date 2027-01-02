/**
 * What the Lightyear tools would book for a period from one statement and one capital-gains file, from an asserted start, and a
 * comparison with the books. The planners are those of the booking tools, over journals that exist only in memory. Nothing is
 * written: no journal, no saved record, no plan.
 */
import { HttpClient } from "../http-client.js";
import type { Config } from "../config.js";
import type { Account, AccountDimension, Journal, Posting } from "../types/api.js";
import { validatePostingDimensions } from "../account-validation.js";
import { addUtcDays } from "../date-utils.js";
import { fxOutcomeKey, replayApplicableFx, resolveFrozenFxOutcomes, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import type { StartFact } from "./account-facts.js";
import { CostBasisError, type ReportingMethod } from "./cost-basis.js";
import type { FeePolicy } from "./fee-method.js";
import { lightyearTimestampSeconds, parseAccountStatement, parseCapitalGains, type AccountStatementRow, type CapitalGainsRow } from "./csv.js";
import { incomeOf, planLightyearDistributions } from "./distribution-planner.js";
import { isBookableDistribution } from "./distribution-extraction.js";
import { incomeAccount } from "./distribution-projection.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS } from "./fx.js";
import { balancedEuroPostings, canonicalPoolPostings, isEurJournal, isPosting, type PoolPosting } from "./journal-evidence.js";
import { baseNumber, withDigest } from "./numbers.js";
import { statementDayOf } from "./pool-order.js";
import type { Opening } from "./positions.js";
import type { LyPosting } from "./projection-types.js";
import type { Replay } from "./replay.js";
import { runOver } from "./run.js";
import { extractTrades } from "./trade-extraction.js";
import { dollarExchanges } from "./exchange-fees.js";
import { entriesOfPurchases, onAccount, planLightyearTrades, type BookedEntries } from "./trade-planner.js";
import type { TradesProjection } from "./trade-projection.js";
import { extractPoolConversions, usdRates } from "./trade-valuation.js";
import { usdCentsToEurCents } from "./usd-pool.js";

/** HTTP client that refuses every non-GET request before it is sent. */
export class GetOnlyHttpClient extends HttpClient {
  constructor(config: Config, cacheNamespace = "rebuild:0") {
    super(config, cacheNamespace);
  }

  override async request<T = unknown>(path: string, options: Parameters<HttpClient["request"]>[1] = {}): Promise<T> {
    const method = options.method ?? "GET";
    if (method !== "GET") throw new Error(`Read-only rebuild: ${method} ${path} refused before sending.`);
    return super.request<T>(path, options);
  }
}

export interface RebuildAccounts {
  broker_account: number;
  broker_dimension_id?: number;
  investment_account: number;
  investment_dimension_id?: number;
  income_account: number;
  interest_account: number;
  fund_distribution_account: number;
  reward_account: number;
  tax_account?: number;
  /** Buy/sell and conversion fees (book_lightyear_trades `fee_account`, default 8335). */
  trade_fee_account: number;
  /** Distribution fees (book_lightyear_distributions `fee_account`, default 8610). */
  distribution_fee_account: number;
  gain_account: number;
  loss_account: number;
  fx_account: number;
}

export interface RebuildOpening {
  as_of: string;
  usd_cents: number;
  eur_cents: number;
  /** EUR left when the USD last reached zero. It waits for a valuation and is no cost of new USD. */
  residual_cents?: number;
  rate: string;
}

export interface ProposedJournal {
  document_number: string;
  date: string;
  source: "distribution" | "trade";
  /** An exchange without a fee or a difference: it needs no journal. */
  journal_free: boolean;
  postings: PoolPosting[];
}

export interface RebuildReview {
  reference: string;
  source: "distribution" | "trade";
  status: string;
  reason?: string;
}

export interface RebuildMonthEnd {
  month: string;
  as_of: string;
  usd_cents: number;
  eur_cents: number;
  ecb_rate: string | null;
  ecb_value_cents: number | null;
  unrealised_cents: number | null;
}

export interface SimulationResult {
  journals: ProposedJournal[];
  monthEnds: RebuildMonthEnd[];
  reviews: RebuildReview[];
  warnings: string[];
  /** EUR deposits/withdrawals on the statement per month (net cents, deposit positive). */
  statementTransfers: Array<{ month: string; cents: number }>;
}

export interface SimulateParams {
  statementCsv: string;
  gainsCsv: string | null;
  from: string;
  to: string;
  lightyearAccount: string;
  opening: RebuildOpening;
  accounts: RebuildAccounts;
  ecb: EcbRateDeps;
  /**
   * The live chart, when known. The booking tools auto-fill an account's only
   * dimension before creating a journal; with the chart the simulation does the
   * same, so the comparison sees the dimensions the tools would book.
   */
  chart?: { accounts: Account[]; dimensions: AccountDimension[] };
  /**
   * The statement export's own coverage (the file name's `-YYYY-MM-DD_YYYY-MM-DD`). Without it the rows
   * prove coverage only from the opening when one is dated at or before it, and never its end: no
   * month-end holding is reported without it.
   */
  statementPeriod?: { from: string; to: string } | null;
  /** The live journals, when known. They show how the exchange fees of booked purchases were treated. */
  books?: readonly Journal[];
  /** Where purchase fees go. Needed when a purchase has a fee or a sale uses the gains report. */
  reportingMethod?: ReportingMethod;
}

function rowDay(row: AccountStatementRow): string | null {
  const ts = lightyearTimestampSeconds(row.date);
  return ts === null ? null : statementDayOf(ts);
}

function cents(amount: number): number {
  return Math.round(amount * 100);
}

export interface SimulateBookingsParams {
  rows: AccountStatementRow[];
  gainsRows: CapitalGainsRow[] | null;
  lightyearAccount: string;
  opening: RebuildOpening;
  accounts: RebuildAccounts;
  period: { from: string; to: string };
  ecb?: EcbRateDeps;
  /** Rates already resolved for every day the pool needs: nothing is fetched. */
  frozen?: FrozenFxOutcomes;
  chart?: SimulateParams["chart"];
  /** Confirmed positions instead of the broker's gains, as in book_lightyear_trades. */
  opening_lots?: Opening;
  reporting_method?: FeePolicy;
  /** What the books hold of these purchases and exchanges. It decides only how an exchange fee was booked. */
  booked?: BookedEntries;
}

/** The booking planners over `rows` from an asserted start. Income first, as the owner books it, then trades and conversions beside it. */
export async function simulateLightyearBookings(params: SimulateBookingsParams): Promise<{ journals: ProposedJournal[]; reviews: RebuildReview[]; warnings: string[]; replay: Replay; trades: TradesProjection }> {
  const { accounts, opening, rows } = params, ledger: Journal[] = [], journals: ProposedJournal[] = [], reviews: RebuildReview[] = [], warnings: string[] = [];
  const start: StartFact = {
    kind: "start", lightyear_account: params.lightyearAccount.toUpperCase(), broker_account: accounts.broker_account, broker_dimension_id: accounts.broker_dimension_id ?? null,
    as_of: opening.as_of, usd_cents: opening.usd_cents, eur_cents: opening.eur_cents, ...(opening.residual_cents ? { residual_cents: opening.residual_cents } : {}), basis: "ecb", rate: opening.rate, rate_date: opening.as_of, last_journal_id: 0, seen_from: addUtcDays(opening.as_of, 1), before: [],
  };
  const look = () => runOver({ start, rows, through: params.period.to, journals: ledger, ...(params.frozen ? { frozen: params.frozen } : {}), ...(params.ecb ? { ecb: params.ecb } : {}) });
  type Command = { reference: string; date: string; title: string; postings: LyPosting[] };
  // As the booking tools: every posting is checked against the chart first (an account's only dimension is filled in). Any error refuses them all.
  const book = (source: ProposedJournal["source"], commands: readonly Command[]) => {
    if (commands.some(command => !balancedEuroPostings(command.postings)))
      throw new CostBasisError("The simulated postings do not balance in exact EUR cents. Check the source amounts and accounts.");
    const { chart } = params, failures = !chart ? [] : commands.flatMap(command => { const errors = validatePostingDimensions(command.postings as Posting[], chart.accounts, chart.dimensions); return errors.length ? [{ command, errors }] : []; });
    for (const { command, errors } of failures) reviews.push({ reference: command.reference, source, status: "account_validation_failed", reason: errors.join("; ") });
    if (failures.length) { warnings.push(`${source}: account validation failed for ${failures.length} of ${commands.length} command(s); the booking tool refuses the whole run, so none is applied.`); return; }
    for (const { reference, date, title, postings } of commands) {
      ledger.push({ id: ledger.length + 1, title, document_number: withDigest(`LY:${reference}`, date, postings, () => true), effective_date: date, registered: true, is_deleted: false, postings: postings.map(posting => ({ ...posting })) } as Journal);
      journals.push({ document_number: `LY:${reference}`, date, source, journal_free: false, postings: canonicalPoolPostings(postings) });
    }
  };

  const first = await look(), period = { from: addUtcDays(opening.as_of, 1), to: params.period.to };
  const { distributions, warnings: valued } = await incomeOf(first, period, params.ecb, params.frozen);
  const payable = distributions.filter(isBookableDistribution);
  const incomeAccounts = new Set([accounts.income_account, ...payable.map(row => incomeAccount(row.type, accounts))]);
  const tax = payable.some(row => (row.tax_eur ?? 0) > 0), fees = payable.some(row => (row.fee_eur ?? 0) > 0);
  if (tax && !accounts.tax_account) throw new CostBasisError("Supply tax_account for the withheld tax.");
  if ((tax && incomeAccounts.has(accounts.tax_account!)) || (fees && incomeAccounts.has(accounts.distribution_fee_account)))
    throw new CostBasisError("Use separate accounts for income and deductions.");
  const income = planLightyearDistributions({
    run: first, distributions, warnings: valued,
    accounts: {
      broker_account: accounts.broker_account, ...(accounts.broker_dimension_id === undefined ? {} : { broker_dimension_id: accounts.broker_dimension_id }), income_account: accounts.income_account,
      interest_account: accounts.interest_account, fund_distribution_account: accounts.fund_distribution_account,
      reward_account: accounts.reward_account, ...(accounts.tax_account === undefined ? {} : { tax_account: accounts.tax_account }), fee_account: accounts.distribution_fee_account,
    },
  });
  book("distribution", income.commands);
  for (const row of income.manualResults) reviews.push({ reference: String(row.reference ?? ""), source: "distribution", status: String(row.status ?? "review"), ...(row.review_reason !== undefined ? { reason: JSON.stringify(row.review_reason) } : {}) });
  warnings.push(...income.warnings);

  const trades = planLightyearTrades({
    run: await look(), period, gainsRows: params.gainsRows, ...(params.opening_lots ? { opening: params.opening_lots } : {}), ...(params.reporting_method ? { reporting_method: params.reporting_method } : {}), ...(params.booked ? { booked: params.booked } : {}), skipSet: KNOWN_CASH_EQUIVALENT_TICKERS,
    accounts: {
      investment_account: accounts.investment_account, ...(accounts.investment_dimension_id === undefined ? {} : { investment_dimension_id: accounts.investment_dimension_id }),
      broker_account: accounts.broker_account, ...(accounts.broker_dimension_id === undefined ? {} : { broker_dimension_id: accounts.broker_dimension_id }),
      gainAccount: accounts.gain_account, lossAccount: accounts.loss_account, feeAccount: accounts.trade_fee_account, fxAccount: accounts.fx_account,
    },
  });
  // A later starting export cannot say how much USD was available to spend.
  const gap = params.period.from > period.from;
  if (!gap) book("trade", trades.commands);
  const missing = (reference: string) => {
    warnings.push(`${reference}: FX review [usd_pool_statement_gap] — the export starts after ${period.from}.`);
    reviews.push({ reference, source: "trade", status: "skipped", reason: "usd_pool_statement_gap" });
  };
  for (const entry of trades.planned) {
    if (entry.kind === "command") { if (gap) missing(entry.command.reference); continue; }
    const { reference, date, status, skip_reason } = entry.row;
    if (gap && status === "no_entry_needed") missing(reference);
    else if (status === "no_entry_needed") journals.push({ document_number: `LY:${reference}`, date, source: "trade", journal_free: true, postings: [] });
    else reviews.push({ reference, source: "trade", status, ...(skip_reason !== undefined ? { reason: skip_reason } : {}) });
  }
  warnings.push(...trades.warnings);
  return { journals, reviews, warnings, replay: (await look()).replay(new Set()), trades };
}

/** Simulate one period of Lightyear bookings; see the module comment. */
export async function simulateLightyearYear(params: SimulateParams): Promise<SimulationResult> {
  const { accounts, opening } = params;
  // Every movement after the opening is replayed, also those between the opening and --from (astra review
  // 2026-11-04 #6); only the output is limited to --from..--to.
  const rows = parseAccountStatement(params.statementCsv).filter(row => {
    const day = rowDay(row);
    // Rows without a valid timestamp stay in: the production checks refuse them (unplaceable).
    return day === null || (day > opening.as_of && day <= params.to);
  });
  const gainsRows = params.gainsCsv === null ? null : parseCapitalGains(params.gainsCsv), { trades } = extractTrades(rows), exchanges = dollarExchanges(trades, extractPoolConversions(rows));
  if (!params.reportingMethod && (exchanges.linked.length || trades.some(trade => !trade.cash_equivalent && (trade.type === "Buy" ? trade.fee_eur > 0 || trade.fx_fee_eur > 0 : gainsRows !== null))))
    throw new CostBasisError("Pass --reporting-method: efs_micro_abridged_cost (purchase fee into the share's cost) or efs_fair_value (into expenses).");
  const replayFrom = addUtcDays(opening.as_of, 1);
  // The export's own coverage, never the replay/report bounds (rr-lightyear #1): the declared period, else
  // what its rows prove — a row at or before the opening (as book_lightyear_trades without a file-name
  // period), otherwise coverage starts at its first row. The production gap check reads this period.
  const allDays = parseAccountStatement(params.statementCsv).map(rowDay).filter((day): day is string => day !== null).sort();
  const coverageFrom = params.statementPeriod
    ? params.statementPeriod.from
    : allDays.length > 0 && allDays[0]! <= opening.as_of ? replayFrom : allDays.find(day => day > opening.as_of) ?? "9999-12-31";
  const coverageTo = params.statementPeriod && params.statementPeriod.to < params.to ? params.statementPeriod.to : params.to;
  const period = { from: coverageFrom, to: coverageTo };
  // Rows never prove where the export ends: without a declared period the end is unknown, so a gap.
  const coversReplay = Boolean(params.statementPeriod) && coverageFrom <= replayFrom && coverageTo >= params.to;

  const onInvestment = onAccount(accounts.investment_account, accounts.investment_dimension_id);
  const booked = params.books && { isInvestment: onInvestment,
    entries: entriesOfPurchases({ journals: params.books, isInvestment: onInvestment, isBroker: onAccount(accounts.broker_account, accounts.broker_dimension_id), lightyear_account: params.lightyearAccount }, trades, exchanges, await usdRates(rows, params.ecb)) };
  const { journals, reviews, warnings, replay } = await simulateLightyearBookings({
    rows, gainsRows, lightyearAccount: params.lightyearAccount, opening, accounts, period, ecb: params.ecb, chart: params.chart,
    ...(params.reportingMethod ? { reporting_method: params.reportingMethod } : {}), ...(booked ? { booked } : {}),
  });

  // 3. Month ends: the replayed pool and its ECB value.
  const monthEndDays: string[] = [];
  for (let month = params.from.slice(0, 7); month <= params.to.slice(0, 7);) {
    const [year, mon] = month.split("-").map(Number) as [number, number];
    const last = new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);
    monthEndDays.push(last < params.to ? last : params.to);
    month = new Date(Date.UTC(year, mon, 1)).toISOString().slice(0, 7);
  }
  const rates = await resolveFrozenFxOutcomes(monthEndDays.map(day => fxOutcomeKey("USD", day)), params.ecb);
  if (!coversReplay) {
    warnings.push(`USD pool [usd_pool_statement_gap]: the statement covers ${params.statementPeriod ? `${coverageFrom}..${coverageTo}` : `${coverageFrom}.. with no declared end`}, not every day from ${replayFrom} through ${params.to}; no month-end USD holding is reported.`);
  }
  const monthEnds = !coversReplay ? [] : monthEndDays.map((day): RebuildMonthEnd => {
    const state = replay.at(day);
    const outcome = replayApplicableFx(rates, "USD", day);
    const value = outcome.ok ? usdCentsToEurCents(state.usd_cents, outcome.rate.rate) : null;
    return {
      month: day.slice(0, 7), as_of: day, usd_cents: state.usd_cents, eur_cents: state.eur_cents,
      ecb_rate: outcome.ok ? outcome.rate.rate : null, ecb_value_cents: value, unrealised_cents: value === null ? null : value - state.eur_cents,
    };
  });

  // 4. Statement EUR deposits / withdrawals per month (bank-booked, compared with the books' transfers).
  const transfers = new Map<string, number>();
  for (const row of rows) {
    if ((row.type !== "Deposit" && row.type !== "Withdrawal") || row.ccy.trim().toUpperCase() !== "EUR") continue;
    const day = rowDay(row);
    if (day === null || day < params.from) continue;
    transfers.set(day.slice(0, 7), (transfers.get(day.slice(0, 7)) ?? 0) + cents(row.net_amount));
  }
  const statementTransfers = [...transfers].sort(([a], [b]) => a.localeCompare(b)).map(([month, value]) => ({ month, cents: value }));
  return { journals: journals.filter(journal => journal.date >= params.from), monthEnds, reviews, warnings, statementTransfers };
}

// ---- comparison with the books ---------------------------------------------------

export interface CompareScope {
  /** Inclusive YYYY-MM-DD bounds, the same as the simulation's --from..--to (proposals, books and transfers alike). */
  from: string;
  to: string;
  /** Accounts compared (the broker and investment accounts are limited to their dimensions when given). */
  accounts: number[];
  broker_account: number;
  broker_dimension_id?: number;
  investment_account: number;
  investment_dimension_id?: number;
}

export interface AccountMonthDiff {
  account: number;
  dimension?: number;
  month: string;
  /** Every non-deleted journal, drafts included. */
  books_cents: number;
  proposed_cents: number;
  diff_cents: number;
  /** The draft (unregistered) part of books_cents. */
  books_draft_cents: number;
}

export interface CompareResult {
  byAccountMonth: AccountMonthDiff[];
  byRef: {
    matched_equal: string[];
    matched_different: string[];
    proposed_only: string[];
    /** In-scope journals no proposal claims (hand bookings show here), by id. */
    books_only: Array<{ id: number | null; document_number: string | null; date: string }>;
  };
  transfers: Array<{ month: string; books_broker_transaction_cents: number; statement_eur_deposit_withdrawal_cents: number }>;
}

type ScopedPosting = { accounts_id: number; accounts_dimensions_id: number | null; type: "D" | "C"; amount_cents: number };

function inScope(posting: { accounts_id: number; accounts_dimensions_id?: number | null }, scope: CompareScope): boolean {
  if (!scope.accounts.includes(posting.accounts_id)) return false;
  if (posting.accounts_id === scope.broker_account) return isPosting(posting, scope.broker_account, scope.broker_dimension_id);
  if (posting.accounts_id === scope.investment_account) return isPosting(posting, scope.investment_account, scope.investment_dimension_id);
  return isPosting(posting, posting.accounts_id);
}

function signed(posting: ScopedPosting): number {
  return posting.type === "D" ? posting.amount_cents : -posting.amount_cents;
}

/** Compare the proposed journals with the live books over one inclusive date range (pure). */
export function compareWithBooks(
  proposed: readonly ProposedJournal[],
  liveJournals: readonly Journal[],
  scope: CompareScope,
  statementTransfers: ReadonlyArray<{ month: string; cents: number }> = [],
): CompareResult {
  // This simulation has individual journal numbers and fee-exclusive purchases.
  // Check whole months even for a comparison ending before the month-end entry.
  for (const journal of liveJournals) {
    const number = journal.document_number?.trim();
    if (journal.is_deleted || !number?.startsWith("LY:MONTH:")) continue;
    const month = /^LY:MONTH:[^:]*:(\d{4}-\d{2})/.exec(number)?.[1];
    if (month === undefined || (month >= scope.from.slice(0, 7) && month <= scope.to.slice(0, 7))) {
      throw new Error("Per-trade comparison cannot reconcile monthly Lightyear journals. Compare the archived monthly summary with the statement and ledger before drawing conclusions about missing trades.");
    }
  }
  const cells = new Map<string, AccountMonthDiff>();
  const cell = (posting: ScopedPosting, month: string) => {
    const id = `${posting.accounts_id}|${posting.accounts_dimensions_id ?? ""}|${month}`;
    let entry = cells.get(id);
    if (!entry) {
      entry = { account: posting.accounts_id, ...(posting.accounts_dimensions_id !== null ? { dimension: posting.accounts_dimensions_id } : {}), month, books_cents: 0, proposed_cents: 0, diff_cents: 0, books_draft_cents: 0 };
      cells.set(id, entry);
    }
    return entry;
  };
  const transfers = new Map<string, number>();
  const inRange = (day: string) => day.slice(0, 10) >= scope.from && day.slice(0, 10) <= scope.to;
  const books = liveJournals.filter(journal => journal.is_deleted !== true && inRange(journal.effective_date));
  const booksByNumber = new Map<string, Journal[]>();
  const claimed = new Set<Journal>();
  for (const journal of books) {
    const postings = canonicalPoolPostings((journal.postings ?? []).filter(posting => inScope(posting, scope)), journal);
    if (postings.length === 0) continue;
    const month = journal.effective_date.slice(0, 7);
    if (journal.operation_type === "TRANSACTION") {
      const broker = postings.filter(posting => isPosting(posting, scope.broker_account, scope.broker_dimension_id)).reduce((sum, posting) => sum + signed(posting), 0);
      if (broker !== 0) transfers.set(month, (transfers.get(month) ?? 0) + broker);
      continue;
    }
    for (const posting of postings) {
      const entry = cell(posting, month);
      entry.books_cents += signed(posting);
      if (journal.registered !== true) entry.books_draft_cents += signed(posting);
    }
    const number = journal.document_number && baseNumber(journal.document_number);
    if (number) booksByNumber.set(number, [...(booksByNumber.get(number) ?? []), journal]);
  }
  const byRef: CompareResult["byRef"] = { matched_equal: [], matched_different: [], proposed_only: [], books_only: [] };
  for (const journal of proposed.filter(entry => inRange(entry.date))) {
    for (const posting of journal.postings.filter(p => inScope(p, scope))) cell(posting, journal.date.slice(0, 7)).proposed_cents += signed(posting);
    if (journal.journal_free) continue;
    const matches = booksByNumber.get(journal.document_number) ?? [];
    if (matches.length === 0) { byRef.proposed_only.push(journal.document_number); continue; }
    for (const match of matches) claimed.add(match);
    const live = canonicalPoolPostings(matches[0]!.postings ?? [], matches[0]!);
    // Equal means the same journal: one match, the same effective date and the same posting multiset.
    const same = matches.length === 1 && isEurJournal(matches[0]!) &&
      matches[0]!.effective_date === journal.date && JSON.stringify(live) === JSON.stringify(journal.postings);
    (same ? byRef.matched_equal : byRef.matched_different).push(journal.document_number);
  }
  for (const journals of booksByNumber.values()) {
    for (const journal of journals) if (!claimed.has(journal)) byRef.books_only.push({ id: journal.id ?? null, document_number: journal.document_number ?? null, date: journal.effective_date });
  }
  for (const journal of books) {
    if (journal.document_number || journal.operation_type === "TRANSACTION") continue;
    if ((journal.postings ?? []).some(posting => !posting.is_deleted && inScope(posting, scope))) byRef.books_only.push({ id: journal.id ?? null, document_number: null, date: journal.effective_date });
  }
  for (const entry of cells.values()) entry.diff_cents = entry.proposed_cents - entry.books_cents;
  const months = new Set([...transfers.keys(), ...statementTransfers.filter(row => row.month >= scope.from.slice(0, 7) && row.month <= scope.to.slice(0, 7)).map(row => row.month)]);
  return {
    byAccountMonth: [...cells.values()].sort((a, b) => a.month.localeCompare(b.month) || a.account - b.account || (a.dimension ?? 0) - (b.dimension ?? 0)),
    byRef,
    transfers: [...months].sort().map(month => ({
      month,
      books_broker_transaction_cents: transfers.get(month) ?? 0,
      statement_eur_deposit_withdrawal_cents: statementTransfers.find(row => row.month === month)?.cents ?? 0,
    })),
  };
}

// ---- script arguments and report ---------------------------------------------------

export interface RebuildArgs {
  statement: string;
  gains: string | null;
  from: string;
  to: string;
  openingAsOf: string;
  /** USD held at the opening (asserted by the owner; the rebuild only, flagged in the report). */
  startUsdHolding: number;
  lightyearAccount: string | null;
  brokerDimension?: number;
  investmentDimension?: number;
  out: string | null;
  connection?: number;
  /** Skip the books comparison: no credentials, no API call (statement-only run). */
  noBooks: boolean;
  reportingMethod?: ReportingMethod;
}

export const REBUILD_USAGE = "Usage: npm run lightyear:rebuild-compare -- --statement <csv> [--gains <csv>] --from YYYY-MM-DD --to YYYY-MM-DD "
  + "--opening-as-of YYYY-MM-DD --start-usd-holding <usd> [--lightyear-account <id>] [--broker-dimension <id>] [--investment-dimension <id>] "
  + "[--reporting-method efs_micro_abridged_cost|efs_fair_value] "
  + "[--out <file.md>] [--connection <index>] [--no-books]";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Parse the script arguments; throws (before any file or API access) on anything malformed. */
export function parseRebuildArgs(argv: readonly string[]): RebuildArgs {
  const values = new Map<string, string>();
  let noBooks = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--no-books") { noBooks = true; continue; }
    const known = ["--statement", "--gains", "--from", "--to", "--opening-as-of", "--start-usd-holding", "--lightyear-account", "--broker-dimension", "--investment-dimension", "--reporting-method", "--out", "--connection"];
    if (!known.includes(arg)) throw new Error(`Unknown argument ${arg}. ${REBUILD_USAGE}`);
    const value = argv[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value. ${REBUILD_USAGE}`);
    values.set(arg, value);
  }
  const required = (name: string) => {
    const value = values.get(name);
    if (value === undefined) throw new Error(`${name} is required. ${REBUILD_USAGE}`);
    return value;
  };
  const day = (name: string) => {
    const value = required(name);
    if (!ISO_DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new Error(`${name} must be YYYY-MM-DD.`);
    return value;
  };
  const integer = (name: string) => {
    const value = values.get(name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative integer.`);
    return Number(value);
  };
  const from = day("--from");
  const to = day("--to");
  const openingAsOf = day("--opening-as-of");
  if (to < from) throw new Error("--to is before --from.");
  if (openingAsOf >= from) throw new Error("--opening-as-of must be before --from.");
  const holding = required("--start-usd-holding");
  if (!/^\d+(\.\d{1,2})?$/.test(holding)) throw new Error("--start-usd-holding must be a USD amount with at most 2 decimals.");
  const brokerDimension = integer("--broker-dimension");
  const investmentDimension = integer("--investment-dimension");
  const connection = integer("--connection");
  const reportingMethod = values.get("--reporting-method");
  if (reportingMethod !== undefined && reportingMethod !== "efs_micro_abridged_cost" && reportingMethod !== "efs_fair_value") throw new Error("--reporting-method must be efs_micro_abridged_cost or efs_fair_value.");
  return {
    statement: required("--statement"), gains: values.get("--gains") ?? null, from, to, openingAsOf,
    startUsdHolding: Number(holding), lightyearAccount: values.get("--lightyear-account") ?? null,
    ...(brokerDimension !== undefined ? { brokerDimension } : {}), ...(investmentDimension !== undefined ? { investmentDimension } : {}), ...(reportingMethod ? { reportingMethod } : {}),
    out: values.get("--out") ?? null, ...(connection !== undefined ? { connection } : {}), noBooks,
  };
}

const SAFE_REF = /^[A-Z]{2}-(?:[A-Z0-9]{6,16}|\d{8}T\d{6}-[A-Z0-9._+/-]{1,90})$/;

/** A document number for the report: `LY:<ref>` with an unsafe ref (CSV-controlled text) becomes `LY:<unsafe>`. */
export function safeDocumentNumber(documentNumber: string | null): string {
  if (documentNumber === null) return "(none)";
  if (documentNumber.startsWith("LY-FX:")) return /^LY-FX:[A-Z0-9]{1,32}:USD:\d{4}-\d{2}-\d{2}$/.test(documentNumber) ? documentNumber : "LY-FX:<unsafe>";
  if (documentNumber.startsWith("LY:")) return SAFE_REF.test(documentNumber.slice(3)) ? documentNumber : "LY:<unsafe>";
  return /^[A-Za-z0-9 _.:/-]{1,40}$/.test(documentNumber) ? documentNumber : "<unsafe>";
}

const money = (value: number | null) => value === null ? "n/a" : (value / 100).toFixed(2);

/** Markdown and JSON report of a rebuild run (references sanitised). */
export function renderRebuildReport(meta: { args: RebuildArgs; opening: RebuildOpening }, sim: SimulationResult, compare: CompareResult | null): { markdown: string; json: unknown } {
  const fxByMonth = new Map<string, number>();
  for (const journal of sim.journals) {
    for (const posting of journal.postings) {
      if (!isPosting(posting, 8500)) continue;
      const month = journal.date.slice(0, 7);
      fxByMonth.set(month, (fxByMonth.get(month) ?? 0) + (posting.type === "D" ? posting.amount_cents : -posting.amount_cents));
    }
  }
  const fxYear = [...fxByMonth.values()].reduce((sum, value) => sum + value, 0);
  const counts = new Map<string, number>();
  for (const journal of sim.journals) {
    const kind = journal.journal_free ? "conversion_without_entry" : journal.source;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const reviews = sim.reviews.map(review => ({ ...review, reference: SAFE_REF.test(review.reference) ? review.reference : "<unsafe>", reason: review.reason === undefined ? undefined : "(see tool dry run)" }));
  const lines = [
    `# Lightyear rebuild ${meta.args.from} … ${meta.args.to} (read-only)`,
    "",
    `Opening ${meta.opening.as_of}: ${money(meta.opening.usd_cents)} USD → €${money(meta.opening.eur_cents)} @ ${meta.opening.rate} — **start USD holding asserted by the owner (rebuild only)**.`,
    "",
    "## Proposed journals",
    ...[...counts].sort().map(([kind, count]) => `- ${kind}: ${count}`),
    "",
    "## Pool at month end",
    "| month | USD | EUR carrying | ECB rate | ECB value | unrealised |",
    "|---|---|---|---|---|---|",
    ...sim.monthEnds.map(month => `| ${month.month} | ${money(month.usd_cents)} | ${money(month.eur_cents)} | ${month.ecb_rate ?? "n/a"} | ${money(month.ecb_value_cents)} | ${money(month.unrealised_cents)} |`),
    "",
    "## Realised FX (8500, D positive)",
    ...[...fxByMonth].sort().map(([month, value]) => `- ${month}: ${money(value)}`),
    `- **year: ${money(fxYear)}**`,
    "",
    `## Reviews (${reviews.length}) — where the year stops being computable`,
    ...reviews.map(review => `- ${review.source} ${review.reference}: ${review.status}`),
    ...(sim.warnings.length > 0 ? ["", `Warnings: ${sim.warnings.length} (codes: ${[...new Set(sim.warnings.map(warning => /\[([a-z_]+)\]/.exec(warning)?.[1]).filter(Boolean))].join(", ") || "none"})`] : []),
  ];
  if (compare) {
    lines.push("", "## Books comparison",
      `- matched equal: ${compare.byRef.matched_equal.length}, matched different: ${compare.byRef.matched_different.length}, proposed only: ${compare.byRef.proposed_only.length}, books only: ${compare.byRef.books_only.length}`,
      "", "| account | dim | month | books | drafts | proposed | diff |", "|---|---|---|---|---|---|---|",
      ...compare.byAccountMonth.filter(cell => cell.diff_cents !== 0).map(cell => `| ${cell.account} | ${cell.dimension ?? ""} | ${cell.month} | ${money(cell.books_cents)} | ${money(cell.books_draft_cents)} | ${money(cell.proposed_cents)} | ${money(cell.diff_cents)} |`),
      "", "| month | books broker TRANSACTION | statement EUR deposits/withdrawals |", "|---|---|---|",
      ...compare.transfers.map(row => `| ${row.month} | ${money(row.books_broker_transaction_cents)} | ${money(row.statement_eur_deposit_withdrawal_cents)} |`));
  }
  const json = {
    opening: meta.opening, start_usd_holding_asserted: true,
    journals: sim.journals.map(journal => ({ ...journal, document_number: safeDocumentNumber(journal.document_number) })),
    month_ends: sim.monthEnds, fx_by_month_cents: Object.fromEntries([...fxByMonth].sort()), fx_year_cents: fxYear, reviews,
    ...(compare ? {
      compare: {
        byAccountMonth: compare.byAccountMonth,
        byRef: {
          matched_equal: compare.byRef.matched_equal.map(safeDocumentNumber), matched_different: compare.byRef.matched_different.map(safeDocumentNumber),
          proposed_only: compare.byRef.proposed_only.map(safeDocumentNumber),
          books_only: compare.byRef.books_only.map(row => ({ ...row, document_number: safeDocumentNumber(row.document_number) })),
        },
        transfers: compare.transfers,
      },
    } : {}),
  };
  return { markdown: lines.join("\n") + "\n", json };
}
