import type { ApiContext } from "../tools/crud-tools.js";
import type { Account, Journal } from "../types/api.js";
import { resolveBankDimensionsSafe } from "../bank-posting-duplicate-guard.js";
import { ecbSeries, fxOutcomeKey, replayFrozenFx, resolveFrozenFxRange, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isStrictDate } from "../strict-date.js";
import { changed, accountFacts, factsOf, openWrites, openWritesText, removeFacts, type AccountFact, type AccountScope, type RateFact, type StartFact } from "./account-facts.js";
import { brokerSnapshot, brokerJournals, coverageOf, startDigest, VALUATION, type Coverage, type GivenAnswer } from "./coverage.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import { coveredThrough, dayOf, latestRows, neededFrom, saveMovements, savedMovements, showsTheSame, startsTooLate, withReading, type MovementList, type Reading } from "./movement-list.js";
import { movements } from "./movements.js";
import { coveredAccounts, type IsCovered } from "./numbers.js";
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
  chart: Account[];
  start: StartFact;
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
  coverage: Coverage;
  /** Every journal of the company. */
  journals: readonly Journal[];
  snapshot: ReadonlyMap<number, string>;
  resolvedWrites: ReadonlySet<string>;
  isCovered: IsCovered;
  rates: FrozenFxOutcomes;
  /** The EUR value of the USD, when the `planned` movements are booked too. `held`: why others cannot be. */
  replay(planned: ReadonlySet<string>, held?: ReadonlyMap<string, FxReviewReason>, valuation?: string): Replay;
  /** Saves what was read, the rates, the answers and `facts`. Throws, and then nothing may be booked. */
  save(facts?: readonly AccountFact[]): void;
}
export interface RunFailure { code: string; message: string }

/** `scope.lightyear_account` is undefined when the file does not name it: then the broker account has to have one start only. */
export async function openRun(input: {
  api: ApiContext;
  scope: AnyScope;
  /** What was read. Without it the saved movements are used as they are. */
  reading?: Reading;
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
  const { api, reading } = input, chart = await api.readonly.getAccounts(), isCovered = coveredAccounts(chart);
  api.journals.invalidateListCache?.();
  const pending = new Set(factsOf("unfinished").map(write => write.number));
  const journals = await Promise.all((await api.journals.listAll()).map(async journal => {
    if (journal.postings?.length || journal.is_deleted || !pending.has(journal.document_number?.trim() ?? "")) return journal;
    const detail = await api.journals.get(journal.id!).catch(() => undefined);
    return detail?.id === journal.id ? detail ?? journal : journal;
  }));
  const { open, done } = openWrites(journals, isCovered, input.not_booked);
  if (open.length) return { code: "lightyear_write_unfinished", message: openWritesText(open) };
  const start = input.start ?? startOf(input.scope);
  if (!start) return { code: "lightyear_start_missing", message: startMissing(reading?.rows ?? [], lastEntryDay(journals, input.scope), reading?.through ?? "") };
  const since = start.as_of, scope: AccountScope = { lightyear_account: start.lightyear_account, broker_account: start.broker_account, broker_dimension_id: start.broker_dimension_id }, saved = savedMovements(scope), before = coveredThrough(scope, since, saved);
  if (reading && reading.from > neededFrom(before) && reading.through > before) return { code: "lightyear_reading_start", message: startsTooLate(reading.from, before, input.isFile === true) + (before === since ? " If the movements cannot be recovered, confirm a new start." : "") };

  const { list, covered, added } = reading ? withReading(saved, reading, since, before) : { list: saved, covered: before, added: [] };
  const listed = rowsOfList(list, reading, covered), knownRows = movements(listed);
  // A row without a day or a name cannot be kept: it is only in this reading.
  const odd = (reading?.rows ?? []).filter(row => row.reference.trim() === "" || !isStrictDate(parseLightyearDate(row.date)));
  const valuations = factsOf("valuation", scope).filter(fact => fact.day > since);
  const evidence = await brokerJournals(api, journals, scope, start);
  const coverage = coverageOf({
    scope, start, covered, list, known: knownRows, isCovered, valuations, ...(input.given ? { given: input.given } : {}),
    ...evidence, banks: new Set((await resolveBankDimensionsSafe(api)).dimensions.map(({ accountId }) => accountId)),
  });

  const rows = coverage.superseded.size ? listed.filter(row => !coverage.superseded.has(row.reference)).map((row, row_index) => ({ ...row, row_index })) : listed;
  const startIssue = start.ledger_sha256 && changed(start, startDigest(evidence.journals, scope, since, coverage))
    ? `Broker postings up to ${since} changed. Check those entries and confirm the start again with mode "opening" and the reconciled carrying_eur, or identify any entry for a later movement with own_entries.` : undefined;
  const parts = await valuedRun({ start, rows, odd, coverage, startIssue, ...(input.valuation === undefined ? {} : { valuation: input.valuation }), ratesOf: days => ratesOf(scope, days, input.frozen, input.ecb) });
  return {
    ...parts, scope, chart, start, since, covered, rows, odd, later: (reading?.rows ?? []).filter(row => { const day = parseLightyearDate(row.date); return isStrictDate(day) && day > covered; }), added, coverage, journals, snapshot: brokerSnapshot(evidence), resolvedWrites: new Set(done.map(write => write.number)), isCovered,
    save: (facts = []) => {
      saveMovements(scope, list, since, covered);
      const used = Object.values(parts.rates).flatMap((outcome): RateFact[] => outcome.ok && outcome.rate.currency === "USD" ? [{ ...scope, kind: "rate", day: outcome.rate.requested_date, rate: outcome.rate.rate, rate_date: outcome.rate.rate_date }] : []);
      // Replacing an answer about one member must not erase a valuation in the same journal.
      const manual = coverage.answers.flatMap(answer => answer.books.filter(key => key.startsWith(VALUATION))
        .map(key => ({ ...scope, kind: "valuation" as const, day: key.slice(3), has_journal: true })));
      accountFacts.upsert([...used, ...manual, ...coverage.answers, ...facts]);
      // Rejected or deleted report sales can be booked again at a calculated cost.
      const stale = facts.some(row => row.kind === "lots") ? factsOf("sale_cost", scope).filter(row => coverage.of(row.key).state === "open") : [];
      removeFacts([...coverage.replaced, ...done, ...stale], journals);
    },
  };
}

/**
 * The same for a history that is only looked at, over journals that need not exist: nothing is read from the company's books or its
 * saved records, and nothing is saved.
 */
export async function runOver(input: { start: StartFact; rows: readonly AccountStatementRow[]; through: string; journals: readonly Journal[]; frozen?: FrozenFxOutcomes; ecb?: EcbRateDeps }): Promise<Run> {
  const { start, journals } = input, since = start.as_of, scope: AccountScope = { lightyear_account: start.lightyear_account, broker_account: start.broker_account, broker_dimension_id: start.broker_dimension_id };
  const reading: Reading = { rows: input.rows, from: neededFrom(since), through: input.through }, { list } = withReading(new Map(), reading, since, since);
  const rows = rowsOfList(list, reading, input.through), odd = input.rows.filter(row => row.reference.trim() === "" || !isStrictDate(parseLightyearDate(row.date))), isCovered = () => true;
  const coverage = coverageOf({ scope, start, covered: input.through, list, known: movements(rows), isCovered, valuations: [], saved: [], journals: [...journals], unread: [], banks: new Set() });
  const parts = await valuedRun({ start, rows, odd, coverage, ratesOf: days => input.frozen ? Promise.resolve(input.frozen) : resolveFrozenFxRange("USD", days, input.ecb) });
  return { ...parts, scope, chart: [], start, since, covered: input.through, rows, odd, later: [], added: [], coverage, journals, snapshot: brokerSnapshot({ journals, unread: [] }), resolvedWrites: new Set(), isCovered, save: () => { throw new Error("A history that is only looked at is not saved."); } };
}

/** What the USD is worth in EUR at every step after the start. */
export async function valuedRun({ start, rows, odd, coverage, startIssue, valuation: newDay, ratesOf: load }: {
  start: StartFact; rows: AccountStatementRow[]; odd: AccountStatementRow[]; coverage: Coverage; startIssue?: string; valuation?: string;
  ratesOf(days: string[]): Promise<FrozenFxOutcomes>;
}): Promise<Pick<Run, "rates" | "replay">> {
  const since = start.as_of, pool = statementPool([...rows, ...odd.map((row, index) => ({ ...row, row_index: rows.length + index }))]), after = pool.events.filter(event => event.ts === null || statementDayOf(event.ts) > since || coverage.movements.has(event.ref));
  const days = after.flatMap(event => event.ts !== null && ["distribution_in", "sell_in", "buy_relief"].includes(event.role) ? [statementDayOf(event.ts)] : []);
  const valued = [...coverage.movements.values()].filter(row => row.kind === "valuation");
  const rates = await load([...days, ...valued.map(row => row.date), ...(newDay === undefined ? [] : [newDay])]);
  const conversions = new Map(extractPoolConversions(rows).map(conversion => [conversion.reference, conversion]));
  const rateOn = (day: string) => { const outcome = replayFrozenFx(rates, "USD", day); return outcome.ok ? outcome.rate.rate : undefined; };
  const valuationStep = (day: string): UsdStep => ({ key: VALUATION + day, date: day, order: { ts: endOfDaySeconds(day), rank: 2, ref: day }, usd: 0, cash: 0, value: { rate: rateOn(day) } });

  const steps: UsdStep[] = [];
  const imprecise = new Set(rows.filter(row => row.ccy === "USD" && [row.gross_amount, row.net_amount, row.fee, row.tax_amount].some(amount => Math.round(amount * 100) / 100 !== amount)).map(row => row.reference));
  for (const event of after) {
    if (event.role === "sweep") {
      const bad = checkSweeps([event], pool.rows, { after: { ts: -Infinity, rank: 0, ref: "" }, until: { ts: Infinity, rank: 2, ref: "" } });
      if (!bad.ok) steps.push({ key: event.ref, date: statementDayOf(event.ts!), order: statementOrder(event)!, usd: 0, held: fxReason("usd_pool_fund_price_not_stable") });
      continue;
    }
    // Nobody knows where it belongs, so everything after the start waits for it.
    if (event.ts === null) { steps.push({ key: event.ref, date: "", order: { ts: endOfDaySeconds(since), rank: 2, ref: event.ref }, usd: 0, held: fxReason("usd_pool_row_unplaceable") }); continue; }
    const day = statementDayOf(event.ts), base = { key: event.ref, date: day, order: statementOrder(event)!, usd: event.usd ?? 0 };
    if (imprecise.has(event.ref)) { steps.push({ ...base, held: fxReason("usd_pool_source_unbound") }); continue; }
    const conversion = conversions.get(event.ref);
    if (event.usd === null || event.role === "unsupported") { steps.push(event.usd === null ? base : { ...base, cash: 0 }); continue; }
    if (conversion) {
      if (conversion.review_reason) { steps.push({ ...base, held: conversion.review_reason }); continue; }
      const isIn = conversion.usd_cents > 0;
      steps.push({ ...base, usd: conversion.usd_cents, cash: conversion.eur_cents, fee: conversion.fee_eur_cents, value: isIn ? { cents: -conversion.eur_cents - conversion.fee_eur_cents } : "average" });
      continue;
    }
    if (event.role === "buy_relief") { steps.push({ ...base, cash: 0, value: "average" }); continue; }
    const rate = rateOn(day), cents = rate === undefined ? null : usdCentsToEurCents(event.usd, rate);
    steps.push({ ...base, cash: 0, ...(cents === null ? {} : { value: { cents } }) });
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

/** Opening also needs the history before the saved list begins. */
export function rowsForOpening(list: MovementList, reading: Reading, through: string): AccountStatementRow[] {
  const earlier = reading.rows.filter(row => !list.has(row.reference) && parseLightyearDate(row.date) <= through);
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
    return dayOf(entry) > covered ? [] : own && showsTheSame(rows, own) ? own : rows;
  }).map((row, row_index) => ({ ...row, row_index, ...("row_index" in row ? { file_row: row.file_row ?? (row as AccountStatementRow).row_index } : {}) }));
}

/** The rate of each day, once: a saved one stays, whatever the ECB corrects later. */
async function ratesOf(scope: AccountScope, days: readonly string[], frozen: FrozenFxOutcomes | undefined, ecb: EcbRateDeps | undefined): Promise<FrozenFxOutcomes> {
  if (frozen) return frozen;
  const saved = new Map(factsOf("rate", scope).map(fact => [fact.day, fact])), needed = new Set(days);
  const known: FrozenFxOutcomes = Object.fromEntries([...saved.values()].filter(fact => needed.has(fact.day)).map(({ day, rate, rate_date }) => [fxOutcomeKey("USD", day),
    { ok: true, rate: { source: "ecb", series: ecbSeries("USD"), currency: "USD", rate, orientation: "foreign_per_eur", rate_date, requested_date: day, fetched_at: "", url: "" } }]));
  return { ...known, ...await resolveFrozenFxRange("USD", [...needed].filter(day => !saved.has(day)), ecb) };
}
