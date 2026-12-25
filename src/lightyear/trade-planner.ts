import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { ValidateUsdPoolParams } from "./usd-pool.js";
import type { MonthlySummary } from "./monthly-buys.js";
import { CostBasisLedger, CostBasisError, type CostBasisInput, type CostMethod } from "./cost-basis.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { conflictsWithLoggedEvent, eventJournalGuidance, poolKeyId, statementReferences, usdCentsToEurCents, USD_POOL_REVIEW_MESSAGES, type PoolKey, type UsdPoolStore } from "./usd-pool.js";
import { parseLightyearDate, type AccountStatementRow, type CapitalGainsRow } from "./csv.js";
import { fxOutcomeKey, replayFrozenFx, resolveFrozenFxOutcomes, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import {
  computeTradesProjection,
  tradeContent,
  IDENTITY_PROCEEDS_RELATIVE_BOUND,
  withinProceedsTolerance,
  matchSellsToCapitalGains,
  poolCommandReadiness,
  type TradeResultRow,
  type TradesProjection,
} from "./trade-projection.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefs, fxReviewWarning, type InvestmentTrade } from "./trade-extraction.js";
import { BookingGuard } from "../booking-guard.js";
import { extractPoolConversions, valuePoolTrades, type PoolConversion } from "./trade-valuation.js";
import { checkExistingReferences, findOwnRefDateMismatches, indexJournalsByDay, resolveExistingRefs } from "./journal-matching.js";
import { fxReason, KNOWN_CASH_EQUIVALENT_TICKERS, normalizedCurrency, type FxReviewCode, type FxReviewReason } from "./fx.js";
import { statementPool, toPoolStatementRows, withPoolSource } from "./statement-events.js";
import { extractDistributions } from "./distribution-extraction.js";
import { statementDay } from "./conversion-reservations.js";
import { poolHoldsForOrdinaryRows } from "./pool-records.js";
import { coveredDays, coveredMovements } from "./covered-movements.js";
import { OwnerStop } from "./own-entries.js";
import type { Books, RowOutcomes } from "./books.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { Journal } from "../types/api.js";

/** Inputs of one trades run after its files are read (shared by book_lightyear_trades and the Q5 rebuild). */
export interface LightyearTradesPlanInput {
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
  cost_basis?: CostBasisInput;
  reporting_method?: MonthlySummary["reporting_method"];
  api: ApiContext;
  store: UsdPoolStore;
  rows: AccountStatementRow[];
  /** Parsed capital-gains rows; null without a gains file. */
  gainsRows: CapitalGainsRow[] | null;
  gains_method?: CostMethod;
  skipSet: ReadonlySet<string>;
  poolKey: PoolKey | null;
  period: { from: string; to: string } | null;
  /** Execute: the plan's frozen ECB outcomes (never refetched). */
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  /** Everything that was read, when it is more than the rows to book. */
  reading?: { rows: readonly AccountStatementRow[]; period: { from: string; to: string } | null };
  /** What became of every row that was read (row-outcomes.ts). What this source may not book is listed, never booked. */
  days?: (journals: readonly Journal[]) => Books;
  /** One journal is made of the whole month, so its caller refuses a month with a day that this source may not book. */
  wholeMonth?: boolean;
  accounts: {
    investment_account: number; investment_dimension_id?: number; broker_account: number; broker_dimension_id?: number;
    gainAccount: number; lossAccount: number; feeAccount: number; fxAccount: number;
  };
}

/** Rows that this source may not book, in order of date: those the other source booked as duplicates, the rest with the way out. */
function listedRows(rows: ReadonlyArray<InvestmentTrade | PoolConversion>, outcomes: RowOutcomes): TradeResultRow[] {
  const other = (id: number | null, by: string) => by === "owner" ? `Entry ${id}, made by hand, books it (the owner's answer).` : `Journal ${id} books it.`;
  return rows.flatMap((row): TradeResultRow[] => {
    const outcome = outcomes.of(row.reference);
    const base = { reference: row.reference, ticker: "ticker" in row ? row.ticker : "", type: "ticker" in row ? row.type : "Conversion", date: row.date, eur_amount: 0 };
    return outcome.state === "broken" && outcome.message ? [{ ...base, status: "skipped", skip_reason: outcome.message, candidate_journal_ids: [outcome.id] }] : outcome.state === "held" ? [{ ...base, status: "skipped", skip_reason: outcome.message, candidate_journal_ids: outcome.ids }]
      : outcome.state === "booked" && ["month", "earlier", "owner"].includes(outcome.by) ? [{ ...base, status: "duplicate", ...(outcome.id === null ? {} : { journal_id: outcome.id }), skip_reason: other(outcome.id, outcome.by) }] : [];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

type TradesPlan = { projection: TradesProjection; fxOutcomes: FrozenFxOutcomes; guard: BookingGuard };

/** Existing-journal checks, FIFO match, USD-pool valuation, journals. */
export async function planLightyearTrades(input: LightyearTradesPlanInput): Promise<TradesPlan> {
  const { api, rows, skipSet, gainsRows, frozen } = input;
  if (input.cost_basis !== undefined && (!input.reporting_method || gainsRows !== null)) {
    throw new CostBasisError("Select the reporting method and supply reconciled opening lots without a broker gains file.");
  }
  const ledger = input.cost_basis === undefined ? undefined : new CostBasisLedger(input.cost_basis, input.period, rows, skipSet);
  const extraction = extractTrades(rows);
  // A USD cash fund is part of the kept USD, whatever skip_tickers says.
  const skipped = (t: InvestmentTrade) => skipSet.has(t.ticker) || (t.cash_equivalent && normalizedCurrency(t.ccy) === "USD");
  let trades = extraction.trades.filter(t => !skipped(t));
  const gainsWarnings: string[] = [];
  const guard = await BookingGuard.load(api);
  const days = input.days?.(guard.journals);
  const outcomes: RowOutcomes = await days?.outcomes() ?? { of: () => ({ state: "open" }), questions: [], answered: new Set(), answers: [], notes: [] };
  if (outcomes.issue) throw new OwnerStop("lightyear_own_entries", outcomes.issue);
  const isTogether = (reference: string) => { const outcome = outcomes.of(reference); return outcome.state === "booked" && outcome.by === "month"; };
  let statementConversions = extractPoolConversions(rows).filter(conversion => !isTogether(conversion.reference));
  const existing = resolveExistingRefs(guard.journals, [
    ...trades.map(t => ({ reference: t.reference, date: t.date })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date })),
  ]);
  const existingRefs = existing.refs;
  const funds = extraction.trades.filter(trade => skipSet.has(trade.ticker) && !KNOWN_CASH_EQUIVALENT_TICKERS.has(trade.ticker));
  if (funds.length) gainsWarnings.push(`${funds.length} trade(s) are left out because of skip_tickers and are not booked: ${funds.slice(0, 10).map(trade => `${wrapUntrustedOcr(trade.reference)} (${trade.date} ${trade.type} ${wrapUntrustedOcr(trade.ticker)})`).join(", ")}${funds.length > 10 ? `, and ${funds.length - 10} more` : ""}.`);
  if (input.wholeMonth) {
    for (const { reference } of [...trades, ...statementConversions]) {
      const outcome = outcomes.of(reference), why = outcome.state === "held" && outcome.own ? outcome.message : outcome.state === "booked" && outcome.by === "owner" ? `Entry ${outcome.id}, made by hand, books it.` : undefined;
      if (why) throw new CostBasisError(`${wrapUntrustedOcr(reference)}: ${why} One journal cannot be made of a month that is partly booked by hand. Book the rest of such a month with one journal per trade.`);
    }
  }
  const listed = input.wholeMonth ? [] : listedRows([...trades, ...statementConversions], outcomes), isListed = new Set(listed.map(row => row.reference));
  // An order of the owner's own changes the positions. A conversion does not.
  const orders = listed.filter(row => row.status !== "duplicate" || row.type !== "Conversion");
  if (ledger && orders.length) {
    const last = orders.at(-1)!;
    throw new CostBasisError(`${last.skip_reason} Positions cannot be carried past an order that is not booked here. Start the period after ${last.date}, with opening lots as of that day.`);
  }
  trades = trades.filter(trade => !isListed.has(trade.reference));
  statementConversions = statementConversions.filter(conversion => !isListed.has(conversion.reference));
  if (ledger && trades.some(t => existingRefs.has(t.reference))) {
    throw new CostBasisError("The statement contains earlier bookings. Reconcile them and restart with the following period's opening positions.");
  }
  const micro = input.reporting_method === "efs_micro_abridged_cost";
  // Pool events have their own journal evidence. Ordinary statement cash
  // can be checked even when an old sale's FIFO report is unavailable.
  const distinct = new Map(trades.filter(t => existingRefs.has(t.reference))
    .map(t => [JSON.stringify([t.reference, tradeContent(t)]), t]));
  const issues = await checkExistingReferences(api, guard.journals, existing, [
    ...[...distinct.values()].map(t => ({ reference: t.reference, date: t.date, cash: tradeCashEur(t) })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date, cash: null })),
  ], input.accounts);
  for (const [ref, issue] of issues) {
    gainsWarnings.push(fxReviewWarning(ref, fxReason("reference_journal_conflict",
      `${issue} Candidate journal id(s): ${existing.idsByRef.get(ref)!.join(", ")}.`)));
  }
  if (micro && guard.journals.some(j => !j.is_deleted && /^(?:LY:)?OR-/i.test(j.document_number?.trim() ?? "") &&
      !j.title?.endsWith("[efs_micro_abridged_cost]"))) {
    gainsWarnings.push("Earlier Lightyear orders do not show the micro cost method. Reconcile their purchase fees and carrying values before approving these entries. Earlier journals are not adjusted automatically.");
  }
  const gainsMap = micro || gainsRows === null ? new Map<string, CapitalGainsRow>() : matchSellsToCapitalGains(trades.filter(t => t.type === "Sell"), gainsRows, gainsWarnings, existingRefs);
  const journalsByDay = indexJournalsByDay(guard.journals);
  const ownRefCandidates = findOwnRefDateMismatches(
    journalsByDay, trades, t => t.reference, t => !existingRefs.has(t.reference), existing.journalIds, LIGHTYEAR_SETTLEMENT_WINDOW_DAYS,
  );
  const conversions = statementConversions.filter(c => !existingRefs.has(c.reference));
  const conversionDateMismatches = findOwnRefDateMismatches(
    journalsByDay, conversions, c => c.reference, () => true, existing.journalIds, LIGHTYEAR_SETTLEMENT_WINDOW_DAYS,
  );
  for (const [reference, ids] of conversionDateMismatches) ownRefCandidates.set(reference, ids);
  const heldConversions = new Map<string, FxReviewCode>([...conversionDateMismatches.keys()].map(reference => [reference, "reference_journal_date_mismatch"]));
  // FX warnings matter only for rows this run can still book: drop the
  // ones for skipped tickers and already-booked references, and count them.
  const suppressedWarnings = { already_booked: 0, skipped_ticker: 0 };
  // Value the USD-pool trades still to book (ECB rates frozen at the dry run, pool projection).
  // Pool valuation needs settlement amounts only. For a ledger-backed sale
  // the entire plan fails if its investment carrying amount cannot be proved.
  const readiness = poolCommandReadiness(trades, existingRefs, ownRefCandidates, gainsMap, ledger !== undefined);
  const poolTrades = readiness.pool;
  // A held USD sale must never fund a later purchase in the simulated pool.
  if (micro) for (const trade of poolTrades) {
    if (readiness.held.get(trade.reference) === "pool_sell_gains_unmatched") {
      readiness.held.set(trade.reference, "micro_sale_carrying_value");
    }
  }
  // The USD of entries made by hand, up to the end of the period: also what lies before it.
  const readRows = input.reading?.rows ?? rows, rowDays = rows.map(row => parseLightyearDate(row.date)).sort(), from = input.period?.from ?? rowDays[0] ?? "", through = input.period?.to ?? rowDays.at(-1) ?? "";
  const ownDays = outcomes.answers.length ? coveredDays(readRows, outcomes, through) : [];
  const fxOutcomes = frozen ?? (poolTrades.length + ownDays.length > 0
    ? await resolveFrozenFxOutcomes(new Set([...poolTrades.map(t => t.date), ...ownDays].map(day => fxOutcomeKey("USD", day))), input.ecb)
    : {});
  // The timestamp identifies a candidate, but only the frozen ECB valuation
  // lets us corroborate its EUR proceeds. A rejected inflow cannot fund a buy.
  for (const trade of poolTrades) {
    if (trade.pool?.kind !== "sell_in" || readiness.held.has(trade.reference) || ledger) continue;
    const outcome = replayFrozenFx(fxOutcomes, "USD", trade.date);
    if (!outcome.ok) continue; // valuation will report the specific rate error
    const gross = usdCentsToEurCents(trade.pool.gross_usd_cents, outcome.rate.rate);
    const gain = gainsMap.get(trade.reference);
    if (!gain || gross === null || gain.proceeds_eur <= 0 ||
        !withinProceedsTolerance(gross / 100, gain.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)) {
      readiness.held.set(trade.reference, "pool_sell_proceeds_conflict");
    }
  }
  // USD rows this run does not book. They hold every later one, because its average cost depends on them.
  const leftOut = new Map<string, FxReviewReason>([
    ...(input.reading?.rows ?? rows).flatMap(({ reference }) => { const outcome = outcomes.of(reference); return outcome.state === "held" ? [[reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: outcome.message }] as const] : []; }),
    ...extraction.trades.filter(t => t.pool && skipSet.has(t.ticker)).map(t => [t.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: `skip_tickers leaves out ${wrapUntrustedOcr(t.ticker)}, which was traded for USD. Book it as well: take it out of skip_tickers.` }] as const),
  ]);
  const value = (more: { trades: InvestmentTrade[]; conversions: PoolConversion[]; leftOut: ReadonlyMap<string, FxReviewReason> }) => valuePoolTrades({
    verifyMixedHistory: input.verifyMixedHistory,
    api, store: input.store, key: input.poolKey, rows: readRows, pool: [...poolTrades, ...more.trades], fxOutcomes, held: readiness.held,
    period: input.reading?.period ?? input.period, covered: input.reading !== undefined, conversions: [...conversions, ...more.conversions], heldConversions, leftOut: new Map([...leftOut, ...more.leftOut]),
  });
  const own = () => coveredMovements({ reading: readRows, outcomes, records: input.store.read() ?? [], from, through, fxOutcomes });
  let covered = outcomes.answers.length ? own() : undefined;
  if (covered && covered.trades.length + covered.conversions.length > 0) {
    if (input.wholeMonth) throw new CostBasisError(`Entries made by hand book USD movements that the USD pool does not hold yet (${[...covered.trades, ...covered.conversions].slice(0, 3).map(row => wrapUntrustedOcr(row.reference)).join(", ")}). Run book_lightyear_trades for those days with one journal per trade first.`);
    // First with all of them, to compare them with their entries. The rows of this run are valued again below.
    const kept = [...poolTrades, ...conversions].map(row => ({ row, before: structuredClone(row) }));
    await value(covered);
    const wrong = covered.differences();
    if (wrong.size) {
      for (const { row, before } of kept) { for (const name of Object.keys(row)) delete (row as unknown as Record<string, unknown>)[name]; Object.assign(row, before); }
      const again = own(), stays = (row: { reference: string }) => !wrong.has(row.reference);
      again.trades.splice(0, again.trades.length, ...again.trades.filter(stays));
      again.conversions.splice(0, again.conversions.length, ...again.conversions.filter(stays));
      covered = { ...again, leftOut: new Map([...again.leftOut, ...wrong]) };
      await value(covered);
    }
  } else await value({ trades: [], conversions: [], leftOut: covered?.leftOut ?? new Map() });
  if (covered) gainsWarnings.push(...new Set([...covered.notes, ...[...covered.leftOut.values()].map(reason => reason.message)]));
  const poolRefs = new Set(poolTrades.map(t => t.reference));
  const ordinaryHolds = poolHoldsForOrdinaryRows(input.store, new Set(trades
    .filter(t => !existingRefs.has(t.reference) && !poolRefs.has(t.reference) && t.fx_review_reason === null)
    .map(t => t.reference)));
  for (const trade of trades) {
    const hold = ordinaryHolds.get(trade.reference);
    if (!hold) continue;
    trade.fx_review_reason = hold;
    gainsWarnings.push(fxReviewWarning(trade.reference, hold));
  }
  const relevantFxWarnings = extraction.warnings.filter(warning => {
    if (skipSet.has(warning.ticker)) { suppressedWarnings.skipped_ticker += 1; return false; }
    if (existingRefs.has(warning.reference)) { suppressedWarnings.already_booked += 1; return false; }
    if (listed.some(row => row.reference === warning.reference)) return false;
    return !poolRefs.has(warning.reference);
  });
  for (const trade of poolTrades) {
    // A held conflict / date-mismatch row gets its warning from the projection itself.
    const heldCode = readiness.held.get(trade.reference);
    if (trade.fx_review_reason !== null && heldCode !== "reference_conflict" && heldCode !== "reference_journal_date_mismatch") relevantFxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
  }
  // Prefixed duplicates bypass valuation, and bare-reference date conflicts
  // override its warning. Keep the original journal visible in either case.
  const loggedIds = new Map<string, number>();
  const key = input.poolKey;
  if (ownRefCandidates.size || existingRefs.size) {
    const journals = new Map(guard.journals.map(j => [j.id, j]));
    const records = input.store.read();
    if (records === null) gainsWarnings.push(USD_POOL_REVIEW_MESSAGES.usd_pool_unavailable);
    for (const event of statementReferences(records ?? []).values()) {
      if (event.journal_id === null) continue;
      if (ownRefCandidates.has(event.ref)) loggedIds.set(event.ref, event.journal_id);
      if (!existingRefs.has(event.ref)) continue;
      const current = journals.get(event.journal_id);
      if (!key || poolKeyId(key) !== poolKeyId(event.pool_key) || !current || conflictsWithLoggedEvent(event, current, "list")) {
        gainsWarnings.push(eventJournalGuidance(event.journal_id));
      }
    }
  }
  // What is neither a trade, income nor a conversion between EUR and USD.
  const converted = new Set([...statementConversions.map(c => c.reference), ...extraction.consumedConversionRefs,
    ...extractDistributions(rows, tradeReservedConversionRefs(rows, extraction)).consumedConversionRefs]);
  const unsupported = new Set(statementPool(rows).events.filter(event => event.role === "unsupported").map(event => event.ref));
  const other = [...new Map(rows.filter(row => unsupported.has(row.reference) || (row.type === "Conversion" && !converted.has(row.reference))).map(row => [row.reference, row])).values()];
  const otherBooked = resolveExistingRefs(guard.journals, other.map(row => ({ reference: row.reference, date: statementDay(row.date) ?? "" }))).refs;
  const unbookable = other.filter(row => !otherBooked.has(row.reference) && !["booked", "broken", "none"].includes(outcomes.of(row.reference).state) && !isListed.has(row.reference));
  if (unbookable.length) gainsWarnings.push(`${unbookable.length} movement(s) that these tools cannot book: ${unbookable.slice(0, 10).map(row => `${wrapUntrustedOcr(row.reference)} (${row.type}, ${row.date.slice(0, 10)})`).join(", ")}. Check them with the owner and book them by hand (create_journal, document_number LY: followed by the reference).`);
  const coveredRows = covered && input.poolKey ? covered.rows(input.poolKey) : [];
  const projection = computeTradesProjection({
    trades, gainsMap, existingRefs, ownRefCandidates, loggedIds, reporting_method: input.reporting_method, gains_method: input.gains_method, ledger,
    seedWarnings: [...relevantFxWarnings.map(warning => warning.text), ...gainsWarnings],
    gainsRows,
    ...input.accounts, poolKey: input.poolKey, conversions, ...(coveredRows.length ? { covered: coveredRows } : {}),
  });
  projection.suppressedWarnings = suppressedWarnings;
  const enters = new Set(coveredRows.flatMap(({ row }) => row.kind === "command" ? [row.command.reference] : []));
  if (listed.length) {
    const date = (entry: TradesProjection["planned"][number]) => entry.kind === "command" ? entry.command.date : entry.row.date;
    projection.planned = [...listed.filter(row => !enters.has(row.reference)).map(row => ({ kind: "result" as const, row })), ...projection.planned].sort((a, b) => date(a).localeCompare(date(b)));
    projection.totalTrades += listed.filter(row => row.type !== "Conversion").length;
    const open = listed.filter(row => row.status !== "duplicate");
    const own = (row: TradeResultRow) => { const outcome = outcomes.of(row.reference); return outcome.state === "held" ? outcome.own : undefined; };
    const asked = open.filter(row => own(row) === "asked"), unread = open.filter(row => own(row) === "unread"), closed = open.filter(row => !own(row));
    if (asked.length) projection.warnings.push(`${asked.length} movement(s) wait for the owner's answer about entries made by hand. See needs_decision.`);
    if (unread.length) projection.warnings.push(`${unread.length} movement(s) are held: ${[...new Set(unread.map(row => row.skip_reason))].slice(0, 5).join(" ")}`);
    if (closed.length) projection.warnings.push(`${closed.length} movement(s) cannot be booked again yet: ${[...new Set(closed.map(row => row.skip_reason))].slice(0, 5).join(" ")}`);
  }
  if (outcomes.questions.length) projection.ownEntries = outcomes.questions;
  const answers = await days?.answers();
  if (answers?.length) projection.ownAnswers = answers;
  const poolRows = toPoolStatementRows(readRows);
  for (const command of projection.commands) if (command.poolEvent) command.poolEvent = withPoolSource(command.poolEvent, poolRows);
  return { projection, fxOutcomes, guard };
}
