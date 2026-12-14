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
const TITLE = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): (\d+\.\d{6}) (\S+)/;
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
  holds: Map<string, { message: string; ids: number[] }>;
}

/**
 * Content check of per-trade commands against the other source's journals and
 * against a monthly journal of the same account and month.
 */
export async function crossSourceTradeCheck(params: {
  api: ApiContext;
  journals: readonly Journal[];
  commands: readonly TradeCommand[];
  target: { broker_account: number; broker_dimension_id?: number };
  lightyearAccount?: string;
}): Promise<CrossSourceOutcome> {
  const outcome: CrossSourceOutcome = { duplicates: new Map(), holds: new Map() };
  const live = params.journals.filter(j => !j.is_deleted && typeof j.id === "number");
  const monthly = new Map<string, number[]>();
  if (params.lightyearAccount) {
    const prefix = `LY:MONTH:${params.lightyearAccount.toUpperCase()}:`;
    for (const j of live) {
      const number = String(j.document_number ?? "").trim();
      if (number.startsWith(prefix)) monthly.set(number.slice(prefix.length), [...(monthly.get(number.slice(prefix.length)) ?? []), j.id!]);
    }
  }
  const groups = new Map<string, { date: string; source: "mcp" | "csv"; key: string; commands: TradeCommand[] }>();
  for (const command of params.commands) {
    if (command.tradeType !== "Buy" && command.tradeType !== "Sell") continue;
    const monthIds = monthly.get(command.date.slice(0, 7));
    if (monthIds) {
      outcome.holds.set(command.reference, { ids: monthIds, message:
        `The month ${command.date.slice(0, 7)} already has a monthly Lightyear journal for this account (${monthIds.join(", ")}). Finish a month with one frequency; do not add individual entries to it.` });
      continue;
    }
    const key = titleKey(command.title);
    if (!key) continue;
    const source = isMcpReference(command.reference) ? "mcp" as const : "csv" as const;
    const id = `${command.date}|${source}|${key}`;
    const group = groups.get(id) ?? { date: command.date, source, key, commands: [] };
    group.commands.push(command);
    groups.set(id, group);
  }
  let budget = FETCH_BUDGET;
  const readDetail = async (journal: Journal): Promise<Journal | undefined> => {
    if (journal.postings?.length) return journal;
    if (budget-- <= 0) return undefined;
    try {
      const detail = await params.api.journals.get(journal.id!);
      return detail?.id === journal.id && !detail.is_deleted && detail.postings?.length ? detail : undefined;
    } catch (error) {
      if (error instanceof HttpError) return undefined;
      throw error;
    }
  };
  for (const { date, source, key, commands } of groups.values()) {
    const other = source === "mcp" ? CSV_ORDER_REF : MCP_ORDER_REF;
    const dayOf = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`) / 86_400_000;
    const otherSource = live.filter(j => !!j.effective_date && other.test(String(j.document_number ?? "").trim()) &&
      Math.abs(dayOf(j.effective_date) - dayOf(date)) <= 1);
    const sameDay = otherSource.filter(j => j.effective_date.slice(0, 10) === date);
    // The two sources could date a trade near midnight differently: a match
    // one day off is never proof, only a reason to hold.
    const adjacent = otherSource.filter(j => j.effective_date.slice(0, 10) !== date && titleKey(j.title) === key).map(j => j.id!);
    if (!sameDay.length && !adjacent.length) continue;
    const titled = sameDay.filter(j => titleKey(j.title) === key);
    const untitled = sameDay.filter(j => titleKey(j.title) === undefined);
    const expected = commands.map(c => ({ ref: c.reference, cents: brokerCents(c.postings, {}, params.target) }));
    const holdGroup = (ids: number[], message: string) => { for (const c of commands) outcome.holds.set(c.reference, { ids, message }); };
    const otherName = source === "mcp" ? "the Account Statement CSV" : "Lightyear MCP activity";
    // A renamed journal of the other source with the same broker cash is a suspect.
    const renamed: number[] = [];
    for (const j of untitled) {
      const detail = await readDetail(j);
      if (!detail) { renamed.push(j.id!); continue; }
      try {
        const cents = brokerCents(detail.postings, detail, params.target);
        if (expected.some(e => e.cents === cents)) renamed.push(j.id!);
      } catch { renamed.push(j.id!); }
    }
    if (!titled.length && !renamed.length && !adjacent.length) continue;
    const ids = [...titled.map(j => j.id!), ...renamed, ...adjacent].sort((a, b) => a - b);
    if (renamed.length || adjacent.length || titled.length !== commands.length) {
      holdGroup(ids, `Possibly already booked from ${otherName}: journal(s) ${ids.join(", ")} on or next to ${date} show the same trade but not one-to-one. Compare them with this row; do not book it again.`);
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
    throw new CostBasisError(`${detail} Positions or the USD pool cannot be carried past it. Start the period after the trades already booked, or reconcile them first.`);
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
  projection.newEntries -= outcome.duplicates.size;
  if (outcome.holds.size) projection.warnings.push(`${outcome.holds.size} trade(s) held: possibly already booked (other Lightyear source or a monthly journal). See skip_reason and candidate_journal_ids.`);
}

/**
 * Journals that show which frequency a month of one Lightyear account was
 * booked with: monthly = `LY:MONTH:<account>:<YYYY-MM>`; per trade = order or
 * conversion journals (`LY:OR-…`, `OR-…`, `LY:CN-…`) dated in the month that
 * post to the broker account (and dimension when given). A journal whose
 * postings cannot be read is reported as unverified, never assumed absent.
 */
export async function frequencyJournals(params: {
  api: ApiContext;
  journals: readonly Journal[];
  lightyearAccount: string;
  target: { broker_account: number; broker_dimension_id?: number };
  /** Inclusive month range (YYYY-MM). */
  fromMonth: string;
  throughMonth: string;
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
    if (!detail) { unverified.push(journal.id); continue; }
    const touches = detail.postings.some(posting => posting.is_deleted !== true && posting.accounts_id === params.target.broker_account &&
      (params.target.broker_dimension_id === undefined || posting.accounts_dimensions_id === params.target.broker_dimension_id));
    if (touches) add(perTrade, month, journal.id);
  }
  return { monthly, per_trade: perTrade, unverified };
}

const NON_INCOME_REF = /^LY:(?:OR|CN|DT|WL|MONTH)[-:]/;

/**
 * Income rows that the other Lightyear source may already have booked: a live
 * `LY:` income journal of the other source (CSV `LY:IN-…` vs MCP
 * `LY:IN-MCP-…`) within a day that debits the broker account with the row's
 * net EUR amount, or whose postings cannot be read. Always a hold, never an
 * automatic skip: income titles carry no quantity to prove the match.
 */
export async function crossSourceDistributionHolds(params: {
  api: ApiContext;
  journals: readonly Journal[];
  rows: ReadonlyArray<{ row_index: number; reference: string; date: string; net_eur: number | null; bookable: boolean }>;
  target: { broker_account: number; broker_dimension_id?: number };
}): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>();
  const day = (date: string) => Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000;
  let budget = FETCH_BUDGET;
  const cache = new Map<number, Journal | null>();
  for (const row of params.rows) {
    if (!row.bookable || row.net_eur === null) continue;
    const mcp = isMcpReference(row.reference);
    const near = params.journals.filter(j => {
      if (j.is_deleted || typeof j.id !== "number" || !j.effective_date) return false;
      const number = String(j.document_number ?? "").trim();
      if (!number.startsWith("LY:") || NON_INCOME_REF.test(number) || isMcpReference(number) === mcp) return false;
      return Math.abs(day(j.effective_date) - day(row.date)) <= 1;
    });
    const ids: number[] = [];
    for (const journal of near) {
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
