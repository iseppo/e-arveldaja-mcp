import { LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS, LIGHTYEAR_INCOME_MONTH_PAD_DAYS } from "../ledger-evidence/windows.js";
import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { CostBasisError } from "./cost-basis.js";
import type { TradeCommand, TradeResultRow, TradesProjection } from "./trade-projection.js";
import type { LyPosting } from "./projection-types.js";

/**
 * Lightyear MCP activity carries no broker reference, so a trade booked from
 * the Account Statement CSV (`LY:OR-…`) and the same trade read from the MCP
 * (`LY:OR-MCP-…`) never share a document number. Before either source books a
 * per-trade journal, compare it by content with the other source's journals:
 * same effective date, side, ticker, quantity (6 dp, from the title this tool
 * writes) and broker cash in cents. Equal counts with equal amounts = already
 * booked. Anything partial, ambiguous or unreadable = held for review.
 */

const MCP_REF = /^(?:LY:)?[A-Z]{2}-MCP-/;
const CSV_ORDER_REF = /^(?:LY:)?OR-(?!MCP-)/;
const MCP_ORDER_REF = /^LY:OR-MCP-/;
const CONVERSION_REF = /^LY:CN-/;
const plainReference = (journal: Journal) => String(journal.document_number ?? "").trim().replace(/^LY:/, "");
const TITLE = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): (\d+\.\d{6}) (\S+)/;
const SIDE_INSTRUMENT = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): \S+ (\S+)/;
const MONTH_REF = /^LY:MONTH:([A-Za-z0-9]+):(\d{4}-\d{2})$/;
const FETCH_BUDGET = 200;

export function isMcpReference(reference: string): boolean {
  return MCP_REF.test(reference);
}

function titleKey(title: string | undefined): string | undefined {
  const match = TITLE.exec(title ?? "");
  if (!match) return undefined;
  return [match[1] === "Buy" ? "Buy" : "Sell", match[2], match[3]].join("|");
}

function brokerCents(postings: ReadonlyArray<LyPosting | Journal["postings"][number]>, journal: Pick<Journal, "id" | "cl_currencies_id">,
  target: { broker_account: number; broker_dimension_id?: number }): number {
  let net = 0;
  for (const posting of canonicalPoolPostings(postings as Journal["postings"], journal)) {
    if (posting.accounts_id !== target.broker_account) continue;
    if (target.broker_dimension_id !== undefined && posting.accounts_dimensions_id !== target.broker_dimension_id) continue;
    net += posting.type === "D" ? posting.amount_cents : -posting.amount_cents;
  }
  return net;
}

export interface CrossSourceOutcome {
  /** command reference → the other source's journal that already books it. */
  duplicates: Map<string, number>;
  /** command reference → review text and candidate journal ids. */
  holds: Map<string, { message: string; ids: number[]; otherName?: string }>;
}

/** Side and instrument from a title this tool writes; the ticker without an exchange suffix (SAP.DE = SAP). */
function sideInstrument(title: string | undefined): string | undefined {
  const match = SIDE_INSTRUMENT.exec(title ?? "");
  if (!match) return undefined;
  return (match[1] === "Buy" ? "Buy" : "Sell") + "|" + match[2]!.toUpperCase().split(/[.:]/)[0];
}

function shiftDay(date: string, days: number): string {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Content check of per-trade commands against the other source's journals and
 * against a monthly journal of the same account and month. `contentOnly`
 * skips the monthly-journal holds; `neighbourOnly` keeps only the month-edge
 * hold next to another month's monthly journal (used for a monthly draft).
 */
export async function crossSourceTradeCheck(params: {
  api: ApiContext;
  journals: readonly Journal[];
  commands: readonly TradeCommand[];
  target: { broker_account: number; broker_dimension_id?: number };
  lightyearAccount?: string;
  contentOnly?: boolean;
  neighbourOnly?: boolean;
  /** Source of recorded monthly journals by reference (`MONTH:<account>:<month>`); missing = unknown. */
  monthlySources?: ReadonlyMap<string, "mcp" | "csv">;
  /** References of this source's own rows. Their journals book those rows, not another one. */
  ownReferences?: ReadonlySet<string>;
}): Promise<CrossSourceOutcome> {
  const outcome: CrossSourceOutcome = { duplicates: new Map(), holds: new Map() };
  const live = params.journals.filter(j => !j.is_deleted && typeof j.id === "number" && !params.ownReferences?.has(plainReference(j)));
  let budget = FETCH_BUDGET;
  const cache = new Map<number, Journal | undefined>();
  const readDetail = async (journal: Journal): Promise<Journal | undefined> => {
    if (journal.postings?.length) return journal;
    if (cache.has(journal.id!)) return cache.get(journal.id!);
    if (budget-- <= 0) return undefined;
    let detail: Journal | undefined;
    try {
      const fetched = await params.api.journals.get(journal.id!);
      detail = fetched?.id === journal.id && !fetched.is_deleted && fetched.postings?.length ? fetched : undefined;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
    cache.set(journal.id!, detail);
    return detail;
  };
  const monthly = new Map<string, number[]>();
  const monthlySource = new Map<number, "mcp" | "csv" | undefined>();
  if (!params.contentOnly) {
    const account = params.lightyearAccount?.toUpperCase();
    for (const j of live) {
      const match = MONTH_REF.exec(String(j.document_number ?? "").trim());
      if (!match) continue;
      if (account !== undefined) {
        if (match[1]!.toUpperCase() !== account) continue;
      } else {
        // No account code: any monthly Lightyear journal on this broker
        // account (or one that cannot be read) counts.
        const detail = await readDetail(j);
        if (detail && !detail.postings.some(p => p.is_deleted !== true && p.accounts_id === params.target.broker_account &&
          (params.target.broker_dimension_id === undefined || p.accounts_dimensions_id === params.target.broker_dimension_id))) continue;
      }
      monthly.set(match[2]!, [...(monthly.get(match[2]!) ?? []), j.id!]);
      monthlySource.set(j.id!, params.monthlySources?.get(String(j.document_number).trim().slice(3)));
    }
  }
  const groups = new Map<string, { date: string; source: "mcp" | "csv"; key: string; commands: TradeCommand[] }>();
  for (const command of params.commands) {
    if (command.tradeType !== "Buy" && command.tradeType !== "Sell" && command.tradeType !== "Conversion") continue;
    const source = isMcpReference(command.reference) ? "mcp" as const : "csv" as const;
    const month = command.date.slice(0, 7);
    const monthIds = params.neighbourOnly ? undefined : monthly.get(month);
    if (monthIds) {
      outcome.holds.set(command.reference, { ids: monthIds, message:
        `The month ${month} already has a monthly Lightyear journal for this account (${monthIds.join(", ")}). Finish a month with one frequency; do not add individual entries to it.` });
      continue;
    }
    // Both sources date trades in UTC. As a safety margin at the month edge, a
    // CSV row on day 01 is still held against the previous month's MCP journal
    // and an MCP row on the last day against the next month's CSV journal,
    // when that journal came from the other (or an unknown) source: this
    // check does not read which trades a monthly journal holds.
    const neighbour = source === "csv"
      ? (command.date.slice(8) === "01" ? shiftDay(command.date, -LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS).slice(0, 7) : undefined)
      : shiftDay(command.date, LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS).slice(0, 7) !== month
        ? shiftDay(command.date, LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS).slice(0, 7) : undefined;
    const neighbourIds = neighbour === undefined ? undefined : monthly.get(neighbour)?.filter(id => monthlySource.get(id) !== source);
    if (neighbourIds?.length) {
      outcome.holds.set(command.reference, { ids: neighbourIds, message:
        `${command.date} is next to ${neighbour}, which is booked as one monthly Lightyear journal (${neighbourIds.join(", ")}). It came from the other (or an unknown) Lightyear source, and the two sources share no trade number, so this trade may already be in that journal. Check it before booking this row.` });
      continue;
    }
    if (command.tradeType === "Conversion") {
      // Conversions carry no quantity to compare, and their EUR effect depends on the USD pool.
      const ids = live.filter(j => !!j.effective_date && CONVERSION_REF.test(String(j.document_number ?? "").trim()) &&
        isMcpReference(plainReference(j)) !== (source === "mcp") && Math.abs(Date.parse(j.effective_date.slice(0, 10)) - Date.parse(command.date)) <= LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS * 86_400_000).map(j => j.id!);
      if (ids.length) outcome.holds.set(command.reference, { ids, message:
        `The currency conversion of ${command.date} may already be booked from ${source === "mcp" ? "the Account Statement CSV" : "Lightyear MCP activity"}: journal(s) ${ids.join(", ")} book a conversion on or next to that day. Compare them; do not book it again.` });
      continue;
    }
    const key = titleKey(command.title);
    if (!key) continue;
    const id = `${command.date}|${source}|${key}`;
    const group = groups.get(id) ?? { date: command.date, source, key, commands: [] };
    group.commands.push(command);
    groups.set(id, group);
  }
  const groupKeys = new Set([...groups.values()].map(g => `${g.date}|${g.source}|${g.key}`));
  for (const { date, source, key, commands } of groups.values()) {
    const other = source === "mcp" ? CSV_ORDER_REF : MCP_ORDER_REF;
    const dayOf = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`) / 86_400_000;
    // Both sources date trades in UTC; the adjacent days are kept as a safety
    // margin, so same and adjacent days are both candidates.
    const near = live.filter(j => !!j.effective_date && other.test(String(j.document_number ?? "").trim()) &&
      Math.abs(dayOf(j.effective_date) - dayOf(date)) <= LIGHTYEAR_CROSS_SOURCE_WINDOW_DAYS);
    if (!near.length) continue;
    const titled = near.filter(j => j.effective_date.slice(0, 10) === date && titleKey(j.title) === key);
    const expected = commands.map(c => ({ ref: c.reference, cents: brokerCents(c.postings, {}, params.target) }));
    const instrument = sideInstrument(commands[0]!.title);
    const otherName = source === "mcp" ? "the Account Statement CSV" : "Lightyear MCP activity";
    const holdGroup = (ids: number[], message: string) => { for (const c of commands) outcome.holds.set(c.reference, { ids, message, otherName }); };
    // Any other near journal of the other source is a suspect when it names
    // the same side and instrument (ticker form or quantity may differ), or
    // moves the same broker cash, or cannot be read and names no trade.
    // Same-day journals that exactly name another trade of this run belong to
    // that trade's own check.
    const suspects: number[] = [];
    for (const j of near) {
      if (titled.includes(j)) continue;
      const jKey = titleKey(j.title);
      const jDate = j.effective_date.slice(0, 10);
      if (jDate === date && jKey !== undefined && groupKeys.has(`${jDate}|${source}|${jKey}`)) continue;
      const jInstrument = sideInstrument(j.title);
      if (jInstrument !== undefined && jInstrument === instrument) { suspects.push(j.id!); continue; }
      const detail = await readDetail(j);
      if (!detail) { if (jInstrument === undefined) suspects.push(j.id!); continue; }
      try {
        const cents = brokerCents(detail.postings, detail, params.target);
        if (expected.some(e => e.cents === cents)) suspects.push(j.id!);
      } catch { suspects.push(j.id!); }
    }
    if (!titled.length && !suspects.length) continue;
    const ids = [...titled.map(j => j.id!), ...suspects].sort((a, b) => a - b);
    if (suspects.length || titled.length !== commands.length) {
      holdGroup(ids, `Possibly already booked from ${otherName}: journal(s) ${ids.join(", ")} on or next to ${date} show the same trade, security or broker cash but not one-to-one. Compare them with this row; do not book it again.`);
      continue;
    }
    const actual: Array<{ id: number; cents: number }> = [];
    let unreadable = false;
    for (const j of titled) {
      const detail = await readDetail(j);
      if (!detail) { unreadable = true; break; }
      try { actual.push({ id: j.id!, cents: brokerCents(detail.postings, detail, params.target) }); } catch { unreadable = true; break; }
    }
    const left = [...expected].sort((a, b) => a.cents - b.cents);
    const right = [...actual].sort((a, b) => a.cents - b.cents);
    if (unreadable || left.some((e, i) => e.cents !== right[i]?.cents)) {
      holdGroup(ids, `Possibly already booked from ${otherName}: journal(s) ${ids.join(", ")} on ${date} name the same trade but ${unreadable ? "could not be read" : "show different broker cash"}. Compare them; do not book this row again.`);
      continue;
    }
    left.forEach((e, i) => outcome.duplicates.set(e.ref, right[i]!.id));
  }
  return outcome;
}

/**
 * References of trades that the other source has clearly booked as a per-trade
 * journal (same day, side, ticker, quantity and broker cash). Used for fills
 * that are outside the current draft. `brokerCents` undefined (a non-EUR
 * fill) is never proven booked.
 */
export async function contentBookedReferences(params: {
  api: ApiContext;
  journals: readonly Journal[];
  target: { broker_account: number; broker_dimension_id?: number };
  trades: ReadonlyArray<{ reference: string; date: string; side: "Buy" | "Sell"; quantity: number; ticker: string; brokerCents?: number }>;
  ownReferences?: ReadonlySet<string>;
}): Promise<Set<string>> {
  const commands = params.trades.filter(t => t.brokerCents !== undefined).map(t => ({
    reference: t.reference, date: t.date, ticker: t.ticker, tradeType: t.side,
    title: `Lightyear ${t.side}: ${t.quantity.toFixed(6)} ${t.ticker}`,
    postings: [{ accounts_id: params.target.broker_account, ...(params.target.broker_dimension_id !== undefined ? { accounts_dimensions_id: params.target.broker_dimension_id } : {}),
      type: t.brokerCents! < 0 ? "C" as const : "D" as const, amount: Math.abs(t.brokerCents!) / 100 }],
  }) as unknown as TradeCommand);
  if (!commands.length) return new Set();
  const outcome = await crossSourceTradeCheck({ api: params.api, journals: params.journals, commands, target: params.target, contentOnly: true, ownReferences: params.ownReferences });
  return new Set(outcome.duplicates.keys());
}

/**
 * Turn checked commands into result rows: duplicates skip with the existing
 * journal id, holds stay for review. A cost_basis plan or a USD-pool command
 * cannot drop one order without changing later positions, so those refuse.
 */
export function applyCrossSourceOutcome(projection: TradesProjection, outcome: CrossSourceOutcome): void {
  if (!outcome.duplicates.size && !outcome.holds.size) return;
  const touched = projection.commands.filter(c => outcome.duplicates.has(c.reference) || outcome.holds.has(c.reference));
  if (projection.cost_basis || touched.some(c => c.poolEvent || c.pool)) {
    const first = touched.find(() => true)!;
    const detail = outcome.holds.get(first.reference)?.message ??
      `${first.reference} on ${first.date} is already booked from the other source as journal ${outcome.duplicates.get(first.reference)}.`;
    const otherName = outcome.holds.get(first.reference)?.otherName;
    const last = touched.filter(c => outcome.holds.has(c.reference)).map(c => c.date).sort().at(-1);
    throw new CostBasisError(`${detail} Positions or the USD pool cannot be carried past it. ` + (otherName && last
      ? `If a named journal books this trade, start the period after it. If not, book the trades through ${last} from ${otherName} as before, then continue from ${
        isMcpReference(first.reference) ? "Lightyear MCP activity" : "the Account Statement CSV"} with a period that starts on ${shiftDay(last, 1)}.`
      : "Start the period after the trades already booked, or reconcile them first."));
  }
  projection.planned = projection.planned.map(entry => {
    if (entry.kind !== "command") return entry;
    const { reference } = entry.command;
    const duplicate = outcome.duplicates.get(reference);
    const hold = outcome.holds.get(reference);
    if (duplicate === undefined && !hold) return entry;
    const row: TradeResultRow = duplicate !== undefined
      ? { ...entry.command.resultRow, status: "duplicate", journal_id: duplicate,
        skip_reason: `Already booked from the other Lightyear source as journal ${duplicate} (same day, security, side, quantity and broker cash).` }
      : { ...entry.command.resultRow, status: "skipped", skip_reason: hold!.message, candidate_journal_ids: hold!.ids };
    if (duplicate !== undefined) projection.duplicates.push({ reference, ticker: entry.command.ticker, date: entry.command.date });
    return { kind: "result" as const, row };
  });
  projection.commands = projection.commands.filter(c => !outcome.duplicates.has(c.reference) && !outcome.holds.has(c.reference));
  projection.newEntries -= outcome.duplicates.size + outcome.holds.size;
  if (outcome.holds.size) projection.warnings.push(`${outcome.holds.size} trade(s) held: possibly already booked (other Lightyear source or a monthly journal). See skip_reason and candidate_journal_ids.`);
}

/**
 * Journals that show which frequency a month of one Lightyear account was
 * booked with: monthly = `LY:MONTH:<account>:<YYYY-MM>`; per trade = order or
 * conversion journals (`LY:OR-…`, `OR-…`, `LY:CN-…`) dated in the month that
 * post to the broker account (and dimension when given). A journal whose
 * postings cannot be read is reported as unverified, never assumed absent.
 * `byNumber` counts every such numbered journal as per trade (also unreadable
 * ones and ones without a broker posting) unless it posts to the broker
 * account under another dimension, i.e. clearly another Lightyear account.
 */
export async function frequencyJournals(params: {
  api: ApiContext;
  journals: readonly Journal[];
  lightyearAccount: string;
  target: { broker_account: number; broker_dimension_id?: number };
  /** Inclusive month range (YYYY-MM). */
  fromMonth: string;
  throughMonth: string;
  byNumber?: boolean;
}): Promise<{ monthly: Map<string, number[]>; per_trade: Map<string, number[]>; unverified: number[] }> {
  const monthly = new Map<string, number[]>();
  const perTrade = new Map<string, number[]>();
  const unverified: number[] = [];
  const add = (map: Map<string, number[]>, month: string, id: number) => map.set(month, [...(map.get(month) ?? []), id]);
  const prefix = `LY:MONTH:${params.lightyearAccount.toUpperCase()}:`;
  let budget = FETCH_BUDGET;
  for (const journal of params.journals) {
    if (journal.is_deleted || typeof journal.id !== "number") continue;
    const number = String(journal.document_number ?? "").trim();
    if (number.startsWith(prefix)) {
      const month = number.slice(prefix.length);
      if (month >= params.fromMonth && month <= params.throughMonth) add(monthly, month, journal.id);
      continue;
    }
    const month = journal.effective_date?.slice(0, 7) ?? "";
    if (!/^(?:LY:)?(?:OR|CN)-/.test(number) || month < params.fromMonth || month > params.throughMonth) continue;
    let detail: Journal | undefined = journal.postings?.length ? journal : undefined;
    if (!detail && budget-- > 0) {
      try {
        const fetched = await params.api.journals.get(journal.id);
        if (fetched?.id === journal.id && fetched.postings?.length) detail = fetched;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
      }
    }
    if (!detail) {
      if (params.byNumber) add(perTrade, month, journal.id);
      else unverified.push(journal.id);
      continue;
    }
    const onBroker = detail.postings.filter(posting => posting.is_deleted !== true && posting.accounts_id === params.target.broker_account);
    const touches = onBroker.some(posting => params.target.broker_dimension_id === undefined || posting.accounts_dimensions_id === params.target.broker_dimension_id);
    if (touches || (params.byNumber && onBroker.length === 0)) add(perTrade, month, journal.id);
  }
  return { monthly, per_trade: perTrade, unverified };
}

const NON_INCOME_REF = /^LY:(?:OR|CN|DT|WL|MONTH)[-:]/;

type IncomeNames = { type?: string; ticker?: string; isin?: string };
/** Whether an income journal of this tool names the row's instrument. */
function namesIncome(title: string, row: IncomeNames): boolean {
  const ticker = (value: string) => value.trim().toUpperCase().split(/[.:\s]/)[0];
  const named = /^Lightyear tulu: (.*)$/.exec(title.trim())?.[1];
  if (named === undefined) return false;
  if (row.isin && named.includes(`(${row.isin})`)) return true;
  if (row.ticker) return ticker(named) === ticker(row.ticker);
  return named === (row.type === "Reward" ? "boonus" : "intress");
}

/** Broker cash the journal moves; undefined when it cannot be read. */
export async function journalBrokerCents(api: ApiContext, journal: Journal, target: { broker_account: number; broker_dimension_id?: number }): Promise<number | undefined> {
  try {
    const detail = journal.postings?.length ? journal : await api.journals.get(journal.id!);
    return detail.postings?.length ? brokerCents(detail.postings, detail, target) : undefined;
  } catch (error) {
    if (!(error instanceof HttpError || error instanceof CostBasisError)) throw error;
    return undefined;
  }
}

/** Live journals of the other source for income of this day and instrument, with the broker cash each moves (absent when unreadable). */
export async function otherSourceIncome(params: {
  api: ApiContext;
  journals: readonly Journal[];
  row: { reference: string; date: string } & IncomeNames;
  target: { broker_account: number; broker_dimension_id?: number };
}): Promise<Array<{ id: number; reference: string; cents?: number }>> {
  const found: Array<{ id: number; reference: string; cents?: number }> = [];
  for (const journal of params.journals) {
    const number = String(journal.document_number ?? "").trim(), title = String(journal.title ?? "");
    if (journal.is_deleted || typeof journal.id !== "number" || journal.effective_date?.slice(0, 10) !== params.row.date || !number.startsWith("LY:") ||
        NON_INCOME_REF.test(number) || isMcpReference(number) === isMcpReference(params.row.reference)) continue;
    // A title changed by hand does not say which income it is.
    if (title.startsWith("Lightyear tulu: ") && !namesIncome(title, params.row)) continue;
    const cents = await journalBrokerCents(params.api, journal, params.target);
    found.push({ id: journal.id, reference: plainReference(journal), ...(cents === undefined ? {} : { cents }) });
  }
  return found;
}

/**
 * Income rows that the other Lightyear source may already have booked: a live
 * `LY:` income journal of the other source (CSV `LY:IN-…` vs MCP
 * `LY:IN-MCP-…`) in the row's calendar month (one day either side as
 * a safety margin) that names the same instrument, moves the same net EUR
 * cash on the broker account, or cannot be read. Always a hold, never an
 * automatic skip: income titles carry no quantity to prove the match.
 */
export async function crossSourceDistributionHolds(params: {
  api: ApiContext;
  journals: readonly Journal[];
  rows: ReadonlyArray<{ row_index: number; reference: string; date: string; net_eur: number | null; bookable: boolean;
    type?: string; ticker?: string; isin?: string }>;
  target: { broker_account: number; broker_dimension_id?: number };
  /** References of this source's own rows. Their journals book those rows, not another one. */
  ownReferences?: ReadonlySet<string>;
}): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>();
  let budget = FETCH_BUDGET;
  const cache = new Map<number, Journal | null>();
  for (const row of params.rows) {
    if (!row.bookable || row.net_eur === null) continue;
    const mcp = isMcpReference(row.reference);
    const month = row.date.slice(0, 7);
    const from = shiftDay(`${month}-01`, -LIGHTYEAR_INCOME_MONTH_PAD_DAYS);
    const nextMonth = shiftDay(`${month}-01`, 32).slice(0, 7) + "-01"; // 32: past any month end, not a window
    const through = shiftDay(nextMonth, LIGHTYEAR_INCOME_MONTH_PAD_DAYS - 1); // the month end plus the pad
    const near = params.journals.filter(j => {
      if (j.is_deleted || typeof j.id !== "number" || !j.effective_date) return false;
      const number = String(j.document_number ?? "").trim();
      if (!number.startsWith("LY:") || NON_INCOME_REF.test(number) || isMcpReference(number) === mcp || params.ownReferences?.has(plainReference(j))) return false;
      const day = j.effective_date.slice(0, 10);
      return day >= from && day <= through;
    });
    const ids: number[] = [];
    for (const journal of near) {
      if (namesIncome(String(journal.title ?? ""), row)) { ids.push(journal.id!); continue; }
      let detail = cache.get(journal.id!);
      if (detail === undefined) {
        detail = journal.postings?.length ? journal : null;
        if (!detail && budget-- > 0) {
          try { const fetched = await params.api.journals.get(journal.id!); detail = fetched?.postings?.length ? fetched : null; }
          catch (error) { if (!(error instanceof HttpError)) throw error; }
        }
        cache.set(journal.id!, detail);
      }
      if (!detail) { ids.push(journal.id!); continue; }
      try {
        if (brokerCents(detail.postings, detail, params.target) === Math.round(row.net_eur * 100)) ids.push(journal.id!);
      } catch { ids.push(journal.id!); }
    }
    if (ids.length) result.set(row.row_index, ids.sort((a, b) => a - b));
  }
  return result;
}
