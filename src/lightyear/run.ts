import type { ApiContext } from "../tools/crud-tools.js";
import type { Account, AccountDimension, Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { ecbSeries, fxOutcomeKey, replayApplicableFx, replayFrozenFx, resolveFrozenFxRange, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isRateDayFor } from "../fx/target-days.js";
import { decimalFraction } from "../money.js";
import { isStrictDate } from "../strict-date.js";
import { changed, accountFacts, factsOf, openWrites, openWritesText, removeFacts, type AccountFact, type AccountScope, type LotsFact, type RateFact, type StartFact } from "./account-facts.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { replayPositions } from "./positions.js";
import { CostBasisError } from "./cost-basis.js";
import { periodAt, storedPeriods } from "./cost-method-periods.js";
import { bindClosedLots, closedAllocationIssue, closedLotsIssue, closedScopeIssue, closedTargetIssue } from "./closed-period.js";
import { bankEvidence, investmentAccounts } from "./closed-accounts.js";
export { investmentAccounts } from "./closed-accounts.js";
import { DEFAULT_VAT_ACCOUNT } from "../accounting-defaults.js";
import { dollarExchanges } from "./exchange-fees.js";
import { exchangeFees, investmentDebit } from "./trade-planner.js";
import { journalWords, isNear, possibleAmount, type Hints, brokerSnapshot, brokerJournals, coverageOf, startDigest, VALUATION, type Coverage, type GivenAnswer } from "./coverage.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { feeMethodAt, savedFeeMethods } from "./fee-method.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import { brokerReferences, coveredThrough, dayOf, latestRows, neededFrom, saveMovements, savedMovements, showsTheSame, startsTooLate, withReading, type MovementList, type Reading } from "./movement-list.js";
import { incomeOf } from "./distribution-planner.js";
import { movements } from "./movements.js";
import { coveredAccounts, legacyIncome, type IsCovered } from "./numbers.js";
import { endOfDaySeconds, statementDayOf } from "./pool-order.js";
import { checkSweeps, statementOrder } from "./pool-statement.js";
import { replayUsd, type Replay, type UsdStep } from "./replay.js";
import { lastEntryDay, startMissing, startOf, type AnyScope } from "./start.js";
import { statementPool } from "./statement-events.js";
import { extractPoolConversions } from "./trade-valuation.js";
import { usdCentsToEurCents } from "./usd-pool.js";

/**
 * What every Lightyear tool works with: the confirmed start, all movements since then (the saved ones and those of this reading),
 * what the journals book of them, and the EUR value of the USD. The period of a call only chooses what is booked. Nothing is
 * saved before `save`, so a preview changes nothing.
 */
export interface Run {
  scope: AccountScope;
  /** Plain EUR transfers deliberately fall out of coverage.movements. Keep
   * the full list, including repeats, to check a successor reconciliation. */
  closedSettlement?: { banks: ReadonlySet<string>; rows: ReturnType<typeof movements> };
  chart: Account[];
  start: StartFact;
  startIssue?: string;
  since: string;
  /** Everything up to this day is known, and nothing can appear any more. */
  covered: string;
  /** Movements from two weeks before the start up to `covered`: those of this reading in its order, then the others. */
  rows: AccountStatementRow[];
  /** Rows of this reading without a name or a day. They cannot be kept, so they are only shown. */
  odd: AccountStatementRow[];
  /** Rows of this reading after `covered`. */
  later: AccountStatementRow[];
  /** Movements that appeared on a day that was known already. */
  added: string[];
  /** Rows of an older reading that were left out, because a newer one shows the movement at another time. */
  outdated: AccountStatementRow[];
  coverage: Coverage;
  /** Every journal of the company. */
  journals: readonly Journal[];
  hints: Hints;
  evidence?: Awaited<ReturnType<typeof brokerJournals>>;
  snapshot: ReadonlyMap<number, string>;
  resolvedWrites: ReadonlySet<string>;
  isCovered: IsCovered;
  rates: FrozenFxOutcomes;
  /** Bind a proposed reconciliation before the plan is shown to the owner. */
  bindLots?: (fact: LotsFact) => LotsFact;
  /** The EUR value of the USD, when the `planned` movements are booked too. `held`: why others cannot be. */
  replay(planned: ReadonlySet<string>, held?: ReadonlyMap<string, FxReviewReason>, valuation?: string): Replay;
  /** Saves what was read, the rates, the answers and `facts`. Throws, and then nothing may be booked. */
  save(facts?: readonly AccountFact[]): void;
}
export interface RunFailure { code: string; message: string }
export const HISTORICAL_REVIEW_CHANGED = "lightyear_historical_review_changed";
const ACTIVITY_REVIEW = "lightyear_activity_review";

export const incomeAccounts = (chart: Account[]) => new Set(chart.filter(a => a.account_type_est === "Tulud" && a.id !== 8500).map(a => a.id));

// USD has its own replay. A first opening needs historical rates only for possible legacy receipts.
export async function incomeRates(rows: AccountStatementRow[], frozen?: FrozenFxOutcomes, ecb?: EcbRateDeps, legacy?: Set<string>) {
  const days = new Map<string, string[]>(), rates: FrozenFxOutcomes = {};
  for (const row of rows) {
    if (row.ccy === "EUR" || !["Dividend", "Distribution", "Reward", "Interest"].includes(row.type)) continue;
    const date = parseLightyearDate(row.date);
    if (legacy ? !legacy.has(date) : row.ccy === "USD") continue;
    if (!days.has(row.ccy)) days.set(row.ccy, []);
    days.get(row.ccy)!.push(date);
  }
  for (const [currency, dates] of days) {
    if (!frozen) Object.assign(rates, await resolveFrozenFxRange(currency, dates, ecb));
    else for (const date of dates) {
      const key = fxOutcomeKey(currency, date);
      if (frozen[key]) rates[key] = frozen[key];
    }
  }
  return rates;
}

// A name or an amount can prompt a question. Only coverage can assign the entry.
type ReadEvidence = Omit<Parameters<typeof coverageOf>[0], keyof Parameters<Hints>[1]> & { rates: FrozenFxOutcomes };
function handHints(source: ReadEvidence, rows: AccountStatementRow[], chart: Account[], reading?: Reading, frozen?: FrozenFxOutcomes, ecb?: EcbRateDeps): Hints {
  const { scope, start, rates, list } = source;
  const investments = source.investments ?? investmentAccounts(chart), results = new Set([8320, 8330, 8335, 8400, 8500, 8600, 8610]);
  const brokers = new Set(factsOf("start").map(f => f.broker_account)), fees = savedFeeMethods(scope, start);
  brokers.add(scope.broker_account);
  for (const a of chart) {
    if (/broker|maakler/i.test(a.name_est + " " + a.name_eng)) brokers.add(a.id);
    if (/aktsiatelt|fondiosakute|finantstulud|finantskulud|intressitulu|valuutakursi/i.test(a.name_est)) results.add(a.id);
  }
  const normal = (s: string) => " " + s.toUpperCase().replace(/[^\p{L}\d]+/gu, " ").trim() + " ";
  const securities = new Set<string>(), names = new Set<string>(), references = new Set<string>();
  const extra = start.as_of === "1970-01-01" ? reading?.rows.filter(r => !list.has(r.reference)) ?? [] : [];
  const types = new Map(chart.map(a => [a.id, a.account_type_est]));
  const receivables = new Set(chart.filter(a => a.account_type_est === "Varad" && /nõu(?:e|d)|receivable/i.test(a.name_est + " " + a.name_eng)).map(a => a.id));
  const banks = new Set([...source.banks].map(key => Number(key.split("/")[0])));
  const all = extra.length || [...list.values()].some(entry => entry.pending || dayOf(entry) > source.covered)
    ? [...list.values()].flatMap(latestRows).concat(extra).map((row, row_index) => ({ ...row, row_index })) : rows;
  for (const entry of list.values()) {
    for (const ref of brokerReferences(entry)) references.add(ref.toUpperCase());
    for (const row of entry.rows) if (row.security_name) names.add(normal(row.security_name));
  }
  for (const row of all) {
    if (row.broker_reference) references.add(row.broker_reference.toUpperCase());
    if (row.type === "Conversion") continue;
    if (row.ticker) securities.add(row.ticker.toUpperCase());
    if (row.isin) securities.add(row.isin.toUpperCase());
    if (row.security_name) names.add(normal(row.security_name));
  }
  const candidates = (all === rows ? source.known : movements(all)).filter(m => !m.part_of && !m.is_cash_fund && m.kind !== "none");
  const orders = candidates.flatMap(m => m.trade ? [{ trade: m.trade, row: all[m.trade.row_index]! }] : []);
  const opening = factsOf("lots", scope)[0], sales = new Map(factsOf("sale_cost", scope).map(f => [f.key, f.cost_cents]));
  const buys = orders.filter(({ trade }) => trade.type === "Buy");
  let priced = false;
  let assigned: Coverage | undefined, cash: Replay | undefined, exchanged: ReturnType<typeof exchangeFees> | undefined;
  const costs = new Map<string, ReturnType<typeof replayPositions>>();
  let income: ReturnType<typeof incomeOf> | undefined;
  return async (journal, direct) => {
    const postings = journal.postings!.filter(p => !p.is_deleted), investment = postings.some(p => investments.has(p.accounts_id));
    const text = ((journal.document_number ?? "") + " " + (journal.title ?? "")).toUpperCase();
    const words = [...text.split(/[^A-Z0-9]+/), ...text.split(/[^A-Z0-9._+:/-]+/), ...journalWords(journal)];
    const relevant = investment || postings.some(p => results.has(p.accounts_id));
    if (words.includes("LIGHTYEAR") || /\bLY:/.test(text) || words.some(w => references.has(w)))
      return relevant || postings.some(({ accounts_id: id }) => id !== DEFAULT_VAT_ACCOUNT && !banks.has(id) && ["Varad", "Tulud"].includes(types.get(id) ?? ""));
    if (!relevant) return false;
    if (postings.some(p => brokers.has(p.accounts_id))) return false;
    // A prior receivable is not collected by confirming the broker balance.
    // Require both an income accrual and the security of an upcoming payment.
    if (journal.effective_date <= start.as_of && postings.some(p => p.type === "D" && receivables.has(p.accounts_id)) &&
        postings.some(p => p.type === "C" && source.income?.has(p.accounts_id)) && all.some(row =>
          (row.type === "Dividend" || row.type === "Distribution" || row.type === "Interest") &&
          ((row.ticker && words.includes(row.ticker.toUpperCase())) || (row.isin && words.includes(row.isin.toUpperCase()))) &&
          parseLightyearDate(row.date) > start.as_of && isNear({ date: journal.effective_date }, { date: parseLightyearDate(row.date) }))) return true;
    const title = normal(text);
    // A ticker first seen today cannot make old unrelated journals part of the confirmed opening.
    if ((journal.effective_date > start.as_of || !journal.registered || journal.id! > start.last_journal_id || start.supporting?.includes(journal.id!)) && (words.some(w => securities.has(w)) || [...names].some(name => title.includes(name)))) return true;
    if (!priced) {
      const days = candidates.flatMap(m => m.usd !== undefined && (m.trade || m.kind === "income") && !rates[fxOutcomeKey("USD", m.date)] ? [m.date] : []);
      if (days.length) Object.assign(rates, await ratesOf(scope, days, frozen, ecb));
      priced = true;
    }
    let lines: ReturnType<typeof canonicalPoolPostings>;
    try { lines = canonicalPoolPostings(postings, journal); } catch { return false; }
    const date = journal.effective_date.slice(0, 10), confirmed = () => assigned ??= coverageOf({ ...source, ...direct });
    for (const line of lines) if (investments.has(line.accounts_id)) {
      if (line.type === "D" && buys.some(({ trade }) => isNear(trade, { date }) && [investmentDebit(trade, rates), investmentDebit(trade, rates, true), investmentDebit(trade, rates, true, true)].some(v => v !== undefined && possibleAmount(line.amount_cents, v)))) return true;
      if (line.type === "C") for (const { trade } of orders) {
        if (trade.type !== "Sell" || !isNear(trade, { date })) continue;
        let amount = sales.get(trade.reference);
        if (opening && amount === undefined) {
          const key = line.accounts_id + "/" + line.accounts_dimensions_id;
          const policy = (day: string) => feeMethodAt(fees, day);
          exchanged ??= exchangeFees({ entries: confirmed().groups, isInvestment: account => investments.has(account) }, orders.map(o => o.trade), dollarExchanges(orders.map(o => o.trade), extractPoolConversions(all)), rates, policy);
          if (!costs.has(key)) costs.set(key, replayPositions({ investment_account: line.accounts_id, investment_dimension_id: line.accounts_dimensions_id ?? undefined,
            opening, orders, since: start.as_of, through: "9999-12-31", coverage: confirmed(), planned: new Set(orders.map(o => o.trade.reference)),
            held: new Map(), debitOf: exchanged.debitOf, exchangeFeeOf: exchanged.exchangeFeeOf }));
          const cost = costs.get(key)!.of(trade.reference);
          if (cost?.ok) amount = cost.basis.carrying_cents;
        }
        if (amount !== undefined && possibleAmount(line.amount_cents, amount)) return true;
      }
    }
    const debit = lines.find(p => p.type === "D"), credit = lines.find(p => p.type === "C");
    if (lines.length !== 2 || !debit || !credit || !debit.amount_cents || debit.amount_cents !== credit.amount_cents) return false;
    if (debit.accounts_id === 8610 && [8320, 8330, 8400, 8600].includes(credit.accounts_id)) {
      income ??= incomeOf({ rows: all, since: "", odd: [], rates }, { from: "", to: "9999-12-31" }, undefined, rates);
      return (await income).distributions.some(row => isNear(row, { date }) && row.net_eur === 0 && row.tax_eur && Math.round(row.tax_eur * 100) === debit.amount_cents);
    }
    if (debit.accounts_id === 8335 && credit.accounts_id === 8500) for (const m of candidates) {
      if (m.kind !== "conversion" || m.fee !== debit.amount_cents || !isNear(m, { date })) continue;
      cash ??= (await valuedRun({ start, rows, list, odd: [], coverage: confirmed(), ratesOf: async () => rates })).replay(new Set(candidates.map(m => m.reference)));
      const value = cash.of(m.reference);
      if (!value?.ok || value.eur === -(m.eur ?? 0)) return true;
    }
    return false;
  };
}

/** `scope.lightyear_account` is undefined when the file does not name it: then the broker account has to have one start only. */
export async function openRun(input: {
  reconciliation?: Parameters<typeof coverageOf>[0]["reconciliation"];
  api: ApiContext;
  scope: AnyScope;
  /** What was read. Without it the saved movements are used as they are. */
  reading?: Reading;
  monthly?: boolean;
  isFile?: boolean;
  given?: readonly GivenAnswer[];
  /** Journals of an unclear write that the owner did not find. */
  not_booked?: readonly string[];
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  /** The day of a new valuation, whose rate is needed as well. */
  valuation?: string;
  /** Another start, to look at the books before it is confirmed. */
  start?: StartFact;
}): Promise<Run | RunFailure> {
  const { api, reading } = input;
  api.journals.invalidateListCache?.();
  const pending = new Set(factsOf("unfinished").map(write => write.number));
  const start = input.start ?? startOf(input.scope), review = start?.historical_review;
  const chart = await api.readonly.getAccounts({ fresh: !!review?.closed_period }), isCovered = coveredAccounts(chart);
  // Taking back a local valuation has no statement. A CSV must never pass
  // for the original MCP account, even when it names the right statement code.
  const conflict = closedScopeIssue(input.scope, reading ? reading.accountDigest : review?.account_digest);
  if (conflict) return { code: ACTIVITY_REVIEW, message: conflict };
  if (review && reading?.accountDigest !== undefined && reading.accountDigest !== review.account_digest) {
    return { code: ACTIVITY_REVIEW, message: "The activity belongs to a different Lightyear account from the reviewed opening. Check listAccounts and read the matching account again." };
  }
  if (review?.closed_period && reading) {
    if (!reading.closedActivityDigest) return { code: ACTIVITY_REVIEW, message: "Pass fresh complete MCP activity for the reviewed opening." };
    try {
      if (reading.closedActivityDigest(review.as_of) !== review.closed_period.activity_sha256) {
        return { code: HISTORICAL_REVIEW_CHANGED, message: "Lightyear movements through the reviewed opening changed. Check the original pages and repeat the historical review." };
      }
    } catch (error) {
      if (!(error instanceof CostBasisError)) throw error;
      return { code: ACTIVITY_REVIEW, message: error.message };
    }
  }
  const journals = review ? await api.journals.listAllWithPostings(undefined, { fresh: true }) : await Promise.all((await api.journals.listAll()).map(async journal => {
    if (journal.postings?.length || journal.is_deleted || !pending.has(journal.document_number?.trim() ?? "")) return journal;
    const detail = await api.journals.get(journal.id!).catch(() => undefined);
    return detail?.id === journal.id ? detail ?? journal : journal;
  }));
  const { open, done } = openWrites(journals, isCovered, input.not_booked);
  if (open.length) return { code: "lightyear_write_unfinished", message: openWritesText(open) };
  if (!start) return { code: "lightyear_start_missing", message: startMissing(reading?.rows ?? [], lastEntryDay(await api.journals.listAllWithPostings(), input.scope), reading?.through ?? "", input.monthly) };
  const since = start.as_of, scope: AccountScope = { lightyear_account: start.lightyear_account, broker_account: start.broker_account, broker_dimension_id: start.broker_dimension_id }, saved = savedMovements(scope), before = coveredThrough(scope, since, saved);
  if (reading && reading.from > neededFrom(before) && reading.through > before) return { code: "lightyear_reading_start", message: startsTooLate(reading.from, before, input.isFile === true) + (before === since ? " If the movements cannot be recovered, confirm a new start." : "") };

  const { list, covered, added, outdated } = reading ? withReading(saved, reading, since, before) : { list: saved, covered: before, added: [], outdated: [] };
  const listed = rowsOfList(list, reading, covered);
  const foreign = await incomeRates(listed, input.frozen, input.ecb);
  const knownRows = movements(listed, foreign);
  // A row without a day or a name cannot be kept: it is only in this reading.
  const odd = (reading?.rows ?? []).filter(row => row.reference.trim() === "" || !isStrictDate(parseLightyearDate(row.date)));
  const valuations = factsOf("valuation", scope).filter(fact => fact.day > since);
  const days = knownRows.flatMap(m => m.date > since && m.usd !== undefined && (m.kind === "trade" || m.kind === "income") ? [m.date] : []);
  const rates = { ...foreign, ...await ratesOf(scope, [...days, ...valuations.map(f => f.day)], input.frozen, input.ecb) };
  const bank = await bankEvidence(api, !!review?.closed_period), accounts = { chart, ...bank };
  const source = { scope, start, covered, list, income: incomeAccounts(chart), lots: factsOf("lots", scope)[0], known: knownRows, isCovered, valuations, given: input.given, rates, banks: bank.banks };
  if (review?.closed_period) {
    if (!bank.scanAvailable) return { code: HISTORICAL_REVIEW_CHANGED, message: "Bank accounts could not be verified. Reload the bank accounts and dimensions before continuing." };
    try {
      const message = closedTargetIssue(start, chart, bank.dimensions) ?? closedAllocationIssue(start, journals, source.banks) ??
        closedLotsIssue(start, source.lots, journals, accounts, reading?.closedActivityDigest);
      if (message) return { code: HISTORICAL_REVIEW_CHANGED, message };
    } catch (error) {
      if (!(error instanceof CostBasisError)) throw error;
      return { code: ACTIVITY_REVIEW, message: error.message };
    }
    const periods = storedPeriods(), lots = source.lots!;
    if (periodAt(periods, review.as_of)?.method !== "fifo" || ![lots.as_of, addUtcDays(lots.as_of, 1)].some(day => periodAt(periods, day)?.method === lots.method)) {
      return { code: HISTORICAL_REVIEW_CHANGED, message: "The saved cost method differs from the reviewed opening or reconciled lots. Check the company's cost method history." };
    }
  }
  let lookup: Hints | undefined;
  const hints: Hints = (...args) => (lookup ??= handHints(source, listed, chart, reading, input.frozen, input.ecb))(...args);
  const evidence = await brokerJournals(api, journals, scope, start, hints, accounts);
  if (review && evidence.reviewChanged) {
    return { code: HISTORICAL_REVIEW_CHANGED, message: `The reviewed broker or investment journals through ${review.as_of} changed or could not be verified. Repeat the historical opening review at ${start.as_of} with fresh evidence.` };
  }
  const coverage = coverageOf({ ...source, ...evidence, ledger: journals, reconciliation: input.reconciliation });
  if (coverage.accountConflict) return { code: ACTIVITY_REVIEW, message: coverage.accountConflict };

  const rows = coverage.superseded.size ? listed.filter(row => !coverage.superseded.has(row.reference)).map((row, row_index) => ({ ...row, row_index })) : listed;
  const startIssue = start.versions && start.before.some(key => !list.has(key))
    ? `The saved movements through ${since} are incomplete. Restore the movement list or confirm the start again with mode "opening" and the reconciled carrying_eur.`
    : start.ledger_sha256 && changed(start, startDigest(evidence.journals, scope, since, coverage))
    ? `Broker postings up to ${since} changed. Check those entries and confirm the start again with mode "opening" and the reconciled carrying_eur, or identify any entry for a later movement with own_entries.` : undefined;
  const parts = await valuedRun({ start, rows, list, odd, coverage, startIssue, ...(input.valuation === undefined ? {} : { valuation: input.valuation }), ratesOf: async days => {
    const missing = days.filter(day => !rates[fxOutcomeKey("USD", day)]);
    return missing.length ? { ...rates, ...await ratesOf(scope, missing, input.frozen, input.ecb) } : rates;
  } });
  const digest = reading?.closedActivityDigest;
  return {
    // Keep repeated transfers, but match the replay's owner-confirmed
    // replacements. A linked conversion follows its superseded parent.
    closedSettlement: review?.closed_period ? { banks: bank.banks, rows: knownRows.filter(m =>
      !coverage.superseded.has(m.reference) && !(m.part_of && coverage.superseded.has(m.part_of))) } : undefined,
    ...parts, hints, evidence, scope, chart, start, startIssue, since, covered, rows, odd, later: (reading?.rows ?? []).filter(row => { const day = parseLightyearDate(row.date); return isStrictDate(day) && day > covered; }), added, outdated, coverage, journals, snapshot: brokerSnapshot(evidence), resolvedWrites: new Set(done.map(write => write.number)), isCovered,
    bindLots: review?.closed_period && digest ? fact => bindClosedLots(start, fact, journals, digest(fact.as_of), accounts) : undefined,
    save: (facts = []) => {
      if (review?.closed_period) for (const fact of facts) if (fact.kind === "lots") {
        const message = closedLotsIssue(start, fact, journals, accounts, reading?.closedActivityDigest);
        if (message) throw new CostBasisError(message);
      }
      saveMovements(scope, list, since, covered);
      const used = Object.values(parts.rates).flatMap((outcome): RateFact[] => {
        if (!outcome.ok || outcome.rate.currency !== "USD") return [];
        const { requested_date: day, rate, rate_date } = outcome.rate;
        return isRateDayFor(rate_date, day) ? [{ ...scope, kind: "rate", day, rate, rate_date }] : [];
      });
      // Replacing an answer about one member must not erase a valuation in the same journal.
      const manual = coverage.answers.flatMap(answer => answer.books.filter(key => key.startsWith(VALUATION))
        .map(key => ({ ...scope, kind: "valuation" as const, day: key.slice(3), has_journal: true })));
      accountFacts.upsert([...used, ...manual, ...coverage.answers, ...facts]);
      // Rejected or deleted report sales can be booked again at a calculated cost.
      const stale = facts.some(row => row.kind === "lots") ? factsOf("sale_cost", scope).filter(row => coverage.of(row.key).state === "open") : [];
      removeFacts([...done, ...stale], journals);
    },
  };
}

/**
 * The same for a history that is only looked at, over journals that need not exist: nothing is read from the company's books or its
 * saved records, and nothing is saved.
 */
export async function runOver(input: { start: StartFact; rows: readonly AccountStatementRow[]; through: string; journals: readonly Journal[]; frozen?: FrozenFxOutcomes; ecb?: EcbRateDeps }): Promise<Run> {
  const { start, journals } = input, since = start.as_of, scope: AccountScope = { lightyear_account: start.lightyear_account, broker_account: start.broker_account, broker_dimension_id: start.broker_dimension_id };
  const projectedReading: Reading = { rows: input.rows, from: neededFrom(since), through: input.through }, { list } = withReading(new Map(), projectedReading, since, since);
  const rows = rowsOfList(list, projectedReading, input.through), odd = input.rows.filter(row => row.reference.trim() === "" || !isStrictDate(parseLightyearDate(row.date))), isCovered = () => true;
  const coverage = coverageOf({ scope, start, covered: input.through, list, known: movements(rows), isCovered, valuations: [], saved: [], journals: [...journals], unread: [], banks: new Set() });
  const parts = await valuedRun({ start, rows, list, odd, coverage, ratesOf: days => input.frozen ? Promise.resolve(input.frozen) : resolveFrozenFxRange("USD", days, input.ecb) });
  return { ...parts, hints: () => false, scope, chart: [], start, since, covered: input.through, rows, odd, later: [], added: [], outdated: [], coverage, journals, snapshot: brokerSnapshot({ journals, unread: [] }), resolvedWrites: new Set(), isCovered, save: () => { throw new Error("A history that is only looked at is not saved."); } };
}

/** What the USD is worth in EUR at every step after the start. */
export async function valuedRun({ start, rows, list, odd, coverage, startIssue, valuation: newDay, ratesOf: load }: {
  list: MovementList;
  start: StartFact; rows: AccountStatementRow[]; odd: AccountStatementRow[]; coverage: Coverage; startIssue?: string; valuation?: string;
  ratesOf(days: string[]): Promise<FrozenFxOutcomes>;
}): Promise<Pick<Run, "rates" | "replay">> {
  const since = start.as_of, pool = statementPool([...rows, ...odd.map((row, index) => ({ ...row, row_index: rows.length + index }))]);
  const after = pool.events.filter(event => {
    if (event.ts !== null) return statementDayOf(event.ts) > since || coverage.movements.has(event.ref);
    // A confirmed end-of-day opening includes the reviewed sweep even when
    // its place within that day is unknown. Every other undated row still waits.
    const row = rows[event.row_index];
    if (!row || row.ccy.trim().toUpperCase() !== "USD" || (row.type !== "Buy" && row.type !== "Sell") || !isCashEquivalentTicker(row.ticker)) return true;
    const day = parseLightyearDate(row.date), entry = list.get(event.ref);
    if (!isStrictDate(day) || day > since || !entry || dayOf(entry) !== day) return true;
    const index = start.before.indexOf(event.ref), confirmed = index >= 0 && start.versions?.[index];
    return !confirmed || confirmed !== coverage.version(event.ref);
  });
  const days = after.flatMap(event => event.ts !== null && ["distribution_in", "sell_in", "buy_relief"].includes(event.role) ? [statementDayOf(event.ts)] : []);
  const valued = [...coverage.movements.values()].filter(row => row.kind === "valuation");
  const rates = await load([...days, ...valued.map(row => row.date), ...(newDay === undefined ? [] : [newDay])]);
  const conversions = new Map(extractPoolConversions(rows).map(conversion => [conversion.reference, conversion]));
  // A past journal or checkpoint can depend on a rate accepted by an earlier version.
  // An open movement on the very same day still needs the applicable publication.
  const rateOn = (key: string, day: string) => {
    const replay = coverage.of(key).state === "booked" ? replayFrozenFx : replayApplicableFx;
    const outcome = replay(rates, "USD", day);
    return outcome.ok ? outcome.rate.rate : undefined;
  };
  const valuationStep = (day: string): UsdStep => ({ key: VALUATION + day, date: day, order: { ts: endOfDaySeconds(day), rank: 2, ref: day }, usd: 0, cash: 0, value: { rate: rateOn(VALUATION + day, day) } });

  const steps: UsdStep[] = [];
  const imprecise = new Set(rows.filter(row => row.ccy === "USD" && [row.gross_amount, row.net_amount, row.fee, row.tax_amount].some(amount => Math.round(amount * 100) / 100 !== amount)).map(row => row.reference));
  for (const event of after) {
    if (event.role === "sweep") {
      const bad = checkSweeps([event], pool.rows, { after: { ts: -Infinity, rank: 0, ref: "" }, until: { ts: Infinity, rank: 2, ref: "" } });
      // Sweeps have no journal state. A price of one cannot settle a dispute by itself.
      const disputed = list.get(event.ref)?.changed !== undefined || coverage.of(event.ref).state === "disputed";
      if (disputed || !bad.ok) steps.push({ key: event.ref, date: statementDayOf(event.ts!), order: statementOrder(event)!, usd: 0,
        held: disputed ? { ...fxReason("usd_pool_fund_price_not_stable"), message: "The USD cash sweep changed or disappeared. Reconcile it and confirm a new opening balance before spending USD." }
          : fxReason("usd_pool_fund_price_not_stable") });
      continue;
    }
    // Nobody knows where it belongs, so everything after the start waits for it.
    if (event.ts === null) { steps.push({ key: event.ref, date: "", order: { ts: endOfDaySeconds(since), rank: 2, ref: event.ref }, usd: 0, held: fxReason("usd_pool_row_unplaceable") }); continue; }
    const day = statementDayOf(event.ts), base = { key: event.ref, date: day, order: statementOrder(event)!, usd: event.usd ?? 0 };
    if (imprecise.has(event.ref)) { steps.push({ ...base, held: fxReason("usd_pool_source_unbound") }); continue; }
    // A hand withdrawal can settle an income payment directly to the bank.
    if (event.usd !== null && (event.role === "buy_relief" || event.usd < 0 && rows[event.row_index]?.type === "Withdrawal")) {
      steps.push({ ...base, cash: 0, value: "average" }); continue;
    }
    if (event.usd === null || event.role === "unsupported") { steps.push(event.usd === null ? base : { ...base, cash: 0 }); continue; }
    const conversion = conversions.get(event.ref);
    if (conversion) {
      if (conversion.review_reason) { steps.push({ ...base, held: conversion.review_reason }); continue; }
      const isIn = conversion.usd_cents > 0;
      steps.push({ ...base, usd: conversion.usd_cents, cash: conversion.eur_cents, fee: conversion.fee_eur_cents, value: isIn ? { cents: -conversion.eur_cents - conversion.fee_eur_cents } : "average" });
      continue;
    }
    const rate = rateOn(event.ref, day), cents = rate === undefined ? null : usdCentsToEurCents(event.usd, rate);
    const gross = event.role === "distribution_in" ? coverage.movements.get(event.ref)?.gross : undefined;
    steps.push({ ...base, cash: 0, ...(cents === null ? {} : { value: { cents } }),
      gross: rate && gross !== undefined && gross !== event.usd ? usdCentsToEurCents(gross, rate) ?? undefined : undefined });
  }
  for (const row of valued) steps.push(valuationStep(row.date));

  return {
    rates,
    replay: (planned, held = new Map(), valuation) => replayUsd({
      start, coverage, startIssue, planned: valuation === undefined ? planned : new Set([...planned, VALUATION + valuation]),
      steps: [...steps, ...(valuation === undefined || steps.some(step => step.key === VALUATION + valuation) ? [] : [valuationStep(valuation)])].map(step => held.has(step.key) ? { ...step, held: held.get(step.key)! } : step),
    }),
  };
}

/** The opening preview uses the same evidence, including the owner's answers. */
export async function openingCoverage(input: {
  api: ApiContext;
  scope: AccountScope;
  rows: AccountStatementRow[];
  journals: readonly Journal[];
  reading: Reading;
  chart: Account[];
  dimensions?: AccountDimension[];
  fresh: boolean;
  previous?: { start: StartFact; list: MovementList };
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  given?: readonly GivenAnswer[];
  /** The account that the owner named for the shares. Its own name does not have to say so. */
  investment_account?: number;
}) {
  const { api, scope, rows, journals, reading, chart, previous, frozen, ecb, given, investment_account: named } = input;
  const beginning = "1970-01-01";
  const start: StartFact = previous?.start ?? { ...scope, kind: "start", as_of: beginning, usd_cents: 0, eur_cents: 0, basis: "owner", rate: "1", rate_date: beginning, last_journal_id: 0, seen_from: beginning, before: [] };
  const covered = rows.map(row => parseLightyearDate(row.date)).sort().at(-1) ?? start.as_of;
  // Rebuilding from the latest rows would lose the versions that the owner answered about.
  const list = previous?.list ?? withReading(new Map(), { rows, from: beginning, through: covered }, start.as_of, start.as_of).list;
  const legacy = new Set(journals.filter(j => !j.is_deleted && legacyIncome(String(j.document_number ?? "").trim())).map(j => j.effective_date.slice(0, 10)));
  const rates = !previous && legacy.size ? await incomeRates(rows, frozen, ecb, legacy) : {};
  const bank = await bankEvidence(api, input.fresh, input.dimensions);
  const investments = investmentAccounts(chart);
  if (named !== undefined && named !== scope.broker_account && chart.some(a => a.id === named && (!a.account_type_est || a.account_type_est === "Varad"))) investments.add(named);
  const source = { scope, start, covered, list, given, investments, income: incomeAccounts(chart),
    expenses: new Set(chart.filter(a => a.account_type_est === "Kulud").map(a => a.id)),
    known: movements(rows, rates), valuations: factsOf("valuation", scope),
    isCovered: coveredAccounts(chart), banks: bank.banks, rates, ...(!previous ? { earlier: rows } : {}) };
  const hints = handHints(source, rows, chart, reading, frozen, ecb);
  const evidence = await brokerJournals(api, journals, scope, start, hints, { chart, ...bank });
  return { start, evidence, rates: source.rates, chart, ...bank, coverage: coverageOf({ ...source, ...evidence }) };
}

/** Opening also needs the history before the saved list begins, but not the `outdated` rows that the list has at another time. */
export function rowsForOpening(list: MovementList, reading: Reading, through: string, outdated: readonly AccountStatementRow[]): AccountStatementRow[] {
  const left = new Set(outdated.map(row => row.reference)), earlier = reading.rows.filter(row => !list.has(row.reference) && !left.has(row.reference) && parseLightyearDate(row.date) <= through);
  return [...earlier, ...rowsOfList(list, reading, through)].map((row, row_index) => ({ ...row, row_index }));
}

/** The listed movements as statement rows. A row of this reading keeps its own text where it shows the same. */
function rowsOfList(list: MovementList, reading: Reading | undefined, covered: string): AccountStatementRow[] {
  const taken = new Map<string, AccountStatementRow[]>(), order: string[] = [];
  for (const row of reading?.rows ?? []) {
    if (!list.has(row.reference)) continue;
    if (!taken.has(row.reference)) { taken.set(row.reference, []); order.push(row.reference); }
    taken.get(row.reference)!.push(row);
  }
  for (const key of list.keys()) if (!taken.has(key)) order.push(key);
  return order.flatMap((key): Array<Omit<AccountStatementRow, "row_index">> => {
    const entry = list.get(key)!, own = taken.get(key), rows = latestRows(entry);
    return entry.pending || dayOf(entry) > covered ? [] : own && showsTheSame(rows, own) ? own : rows;
  }).map((row, row_index) => ({ ...row, row_index, ...("row_index" in row ? { file_row: row.file_row ?? (row as AccountStatementRow).row_index } : {}) }));
}

/** A saved applicable rate stays, even through ECB corrections. Retry legacy fallbacks until the applicable rate is available. */
async function ratesOf(scope: AccountScope, days: readonly string[], frozen: FrozenFxOutcomes | undefined, ecb: EcbRateDeps | undefined): Promise<FrozenFxOutcomes> {
  const saved = new Map(factsOf("rate", scope).map(fact => [fact.day, fact])), needed = new Set(days);
  const isOwn = (outcome: FrozenFxOutcomes[string] | undefined, day: string) => !!outcome?.ok && isRateDayFor(outcome.rate.rate_date, day);
  if (frozen && Object.keys(frozen).length) {
    // Only replay and save the days requested here. A later valuation can ask
    // for another day, which must pass the same check before it is used.
    const replay: FrozenFxOutcomes = {};
    for (const day of needed) {
      const key = fxOutcomeKey("USD", day), outcome = frozen[key], prior = saved.get(day);
      if (!outcome) continue;
      if (outcome.ok && prior && isRateDayFor(prior.rate_date, day)) {
        const [a, b] = decimalFraction(prior.rate), [c, d] = decimalFraction(outcome.rate.rate);
        if (!isOwn(outcome, day) || a * d !== b * c) throw new CostBasisError(`The saved ECB rate of ${day} differs from the rate in the reviewed plan.`);
      }
      replay[key] = outcome;
    }
    return replay;
  }
  const known: FrozenFxOutcomes = Object.fromEntries([...saved.values()].filter(fact => needed.has(fact.day)).map(({ day, rate, rate_date }) => [fxOutcomeKey("USD", day),
    { ok: true, rate: { source: "ecb", series: ecbSeries("USD"), currency: "USD", rate, orientation: "foreign_per_eur", rate_date, requested_date: day, fetched_at: "", url: "" } }]));
  if (frozen) return known;
  const read = await resolveFrozenFxRange("USD", [...needed].filter(day => !isOwn(known[fxOutcomeKey("USD", day)], day)), ecb);
  return { ...read, ...known, ...Object.fromEntries(Object.entries(read).filter(([key, outcome]) => isOwn(outcome, key.slice(4)))) };
}
