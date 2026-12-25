import { wrapUntrustedOcr } from "../mcp-json.js";
import { replayFrozenFx, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import type { RowOutcomes } from "./books.js";
import { movements } from "./movements.js";
import type { AccountStatementRow } from "./csv.js";
import { fxReason, type FxReviewReason } from "./fx.js";
import type { Movement } from "./own-entries.js";
import { eventOrder, statementDayOf } from "./pool-order.js";
import { statementPool } from "./statement-events.js";
import { extractTrades, type InvestmentTrade } from "./trade-extraction.js";
import type { PlacedRow } from "./trade-projection.js";
import { extractPoolConversions, type PoolConversion } from "./trade-valuation.js";
import { usdCentsToEurCents, type PoolKey, type UsdPoolEventKind, type UsdPoolRecord } from "./usd-pool.js";

/**
 * Movements that entries made by hand book, as the owner said. The entry has no key, so the USD pool learns of its USD only from
 * these events without a journal. They take their place in time and the EUR value of our own rules. Entries and movements that
 * answers connect form one group: only when the entries move exactly the EUR of their movements is the group taken over.
 */
interface Group { entries: Map<number, number | undefined>; keys: Set<string> }

function groupsOf(outcomes: RowOutcomes): Group[] {
  const groups: Group[] = [];
  for (const { entry, answer } of outcomes.answers) {
    if (!answer.books.length) continue;
    const mine: Group = { entries: new Map([[entry.id, entry.eur]]), keys: new Set(answer.books.map(book => book.key)) };
    for (const other of groups.filter(group => [...mine.keys].some(key => group.keys.has(key)))) {
      for (const [id, eur] of other.entries) mine.entries.set(id, eur);
      for (const key of other.keys) mine.keys.add(key);
      groups.splice(groups.indexOf(other), 1);
    }
    groups.push(mine);
  }
  return groups;
}

export interface CoveredMovements {
  trades: InvestmentTrade[];
  /** Conversions, and USD income as USD that came in at the ECB rate of its day. */
  conversions: PoolConversion[];
  /** USD movements that cannot be taken over, by reference. They hold what the pool pays or values later. */
  leftOut: Map<string, FxReviewReason>;
  /** After the valuation: groups whose entries move another amount. */
  differences(): Map<string, FxReviewReason>;
  notes: string[];
  rows(key: PoolKey): PlacedRow[];
}

const euros = (cents: number) => (cents / 100).toFixed(2);
const exit = "Correct the entry with the owner and preview again, or store a new start line after these movements (book_lightyear_fx_revaluation mode opening).";

export function coveredMovements(params: {
  reading: readonly AccountStatementRow[];
  outcomes: RowOutcomes;
  records: readonly UsdPoolRecord[];
  /** The period to book. */
  from: string;
  through: string;
  /** The days whose ECB rates are not there yet are collected first. */
  fxOutcomes: FrozenFxOutcomes;
}): CoveredMovements {
  const { outcomes } = params, rows = params.reading.map((row, row_index) => ({ ...row, row_index }));
  const logged = new Map(params.records.flatMap(record => record.record === "event" && record.kind !== "revaluation" && record.state === "committed" ? [[record.ref, record] as const] : []));
  const shown = new Map<string, Movement>(movements(rows).map(row => [row.reference, row]));
  const events = new Map(statementPool(rows).events.map(event => [event.ref, event]));
  const trades = new Map(extractTrades(rows).trades.map(trade => [trade.reference, trade])), conversions = new Map(extractPoolConversions(rows).map(conversion => [conversion.reference, conversion]));
  const taken: CoveredMovements = { trades: [], conversions: [], leftOut: new Map(), notes: [], differences: () => new Map(), rows: () => [] };
  const checked: Array<{ group: Group; usd: Movement[] }> = [], income = new Map<string, number>(), entriesOf = new Map<string, number[]>();

  for (const group of groupsOf(outcomes)) {
    const found = [...group.keys].flatMap(key => shown.get(key) ?? []), usd = found.filter(row => row.usd !== undefined && row.usd !== 0 && !logged.has(row.reference));
    for (const row of usd) entriesOf.set(row.reference, [...group.entries.keys()].sort((a, b) => a - b));
    const open = usd.filter(row => row.date <= params.through);
    if (!open.length) {
      const ours = found.map(row => row.usd === undefined || row.usd === 0 ? row.eur : logged.get(row.reference)?.journal_broker_net_cents), theirs = [...group.entries.values()];
      if (ours.includes(undefined) || theirs.includes(undefined) || !found.some(row => row.date >= params.from && row.date <= params.through) || found.length < group.keys.size) continue;
      const [a, b] = [ours, theirs].map(values => values.reduce<number>((sum, value) => sum + value!, 0)) as [number, number];
      if (a !== b) taken.notes.push(`Entry ${[...group.entries.keys()].join(" and ")} moves ${euros(b)} EUR on the Lightyear account, but its movements come to ${euros(a)} EUR. Show the owner the difference.`);
      continue;
    }
    const names = `entry ${[...group.entries.keys()].join(", ")}`;
    const hold = (text: string) => { for (const row of usd) taken.leftOut.set(row.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: text }); };
    const later = [...group.keys].filter(key => !shown.has(key) || shown.get(key)!.date > params.through), unknown = found.find(row => row.kind === "other");
    if (later.length) { hold(`The movements of ${names} do not all lie in the days of this run (${later.slice(0, 3).map(key => wrapUntrustedOcr(key)).join(", ")}). Read and book a period that holds them all.`); continue; }
    if (unknown) { hold(`${wrapUntrustedOcr(unknown.reference)}, which ${names} books, has no EUR value that these tools can calculate. ${exit}`); continue; }
    for (const row of open) {
      const event = events.get(row.reference), trade = trades.get(row.reference), conversion = conversions.get(row.reference);
      if (trade?.pool) taken.trades.push(trade);
      else if (conversion) taken.conversions.push(conversion);
      else if (event?.ts != null) {
        const rate = replayFrozenFx(params.fxOutcomes, "USD", row.date), eur = rate.ok ? usdCentsToEurCents(row.usd!, rate.rate.rate) : null;
        if (eur !== null) income.set(row.reference, eur);
        taken.conversions.push({ reference: row.reference, date: row.date, datetime: "", ts: event.ts, usd_cents: row.usd!, eur_cents: -(eur ?? 0), fee_eur_cents: 0, legs: null, review_reason: eur === null ? fxReason(rate.ok ? "trade_amount_conflict" : rate.code) : null });
      }
    }
    checked.push({ group, usd: found });
  }

  /** What these tools would move on the broker account for it. Undefined when that is not known. */
  const valueOf = (row: Movement): number | undefined => {
    const known = logged.get(row.reference);
    if (known) return known.journal_broker_net_cents;
    const value = trades.get(row.reference)?.pool?.valuation, conversion = conversions.get(row.reference);
    if (value) return value.kind === "sell_in" ? value.net_eur_cents : -value.relief_eur_cents;
    if (conversion) return conversion.valuation?.broker_net_cents;
    return income.get(row.reference) ?? (row.usd ? undefined : row.eur);
  };
  taken.differences = () => {
    const wrong = new Map<string, FxReviewReason>();
    for (const { group, usd } of checked) {
      const values = usd.map(valueOf), entries = [...group.entries.values()];
      // Something earlier holds it, which is named there.
      if (values.includes(undefined)) continue;
      const ours = values.reduce<number>((sum, value) => sum + value!, 0), theirs = entries.includes(undefined) ? undefined : entries.reduce<number>((sum, value) => sum + value!, 0);
      if (ours === theirs) continue;
      const message = `Entry ${[...group.entries.keys()].join(" and ")} moves ${theirs === undefined ? "an amount that is not in EUR" : `${euros(theirs)} EUR`} on the Lightyear account, but its movements come to ${euros(ours)} EUR${theirs === undefined ? "" : ` (difference ${euros(theirs - ours)} EUR)`}. ` +
        `So the EUR value of the kept USD is not known after it. ${exit}`;
      for (const row of usd) if (row.usd && !logged.has(row.reference)) wrong.set(row.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message });
    }
    return wrong;
  };
  taken.rows = pool_key => [...taken.trades, ...taken.conversions].flatMap((row): PlacedRow[] => {
    const event = events.get(row.reference)!, eur = "ticker" in row ? row.pool!.valuation?.kind === "sell_in" ? row.pool!.valuation.net_eur_cents : row.pool!.valuation && -row.pool!.valuation.relief_eur_cents : row.valuation?.pool_eur_cents;
    const net = valueOf(shown.get(row.reference)!);
    if (eur === undefined || net === undefined || event.ts === null) return [];
    const usd = event.usd!, ids = entriesOf.get(row.reference)!, base = { reference: row.reference, ticker: "ticker" in row ? row.ticker : "", type: "ticker" in row ? row.type : income.has(row.reference) ? "Income" : "Conversion", date: row.date };
    const pool = { usd_cents: usd, eur_cents: eur, entries: ids };
    return [{ order: eventOrder(row.reference, event.ts, usd), row: { kind: "command", command: {
      reference: row.reference, date: statementDayOf(event.ts), ticker: "", tradeType: "Conversion", postings: [],
      title: `Lightyear: ${euros(usd)} USD of entry ${ids.join(", ")}`,
      resultRow: { ...base, eur_amount: Math.abs(eur) / 100, status: "would_record", skip_reason: `Entry ${ids.join(" and ")}, made by hand, books it. Only the USD pool takes it over, without a new entry.` },
      auditSummary: `Lightyear: ${euros(usd)} USD of entry ${ids.join(", ")} taken over at ${euros(eur)} EUR`,
      auditDetails: { effective_date: row.date, type: base.type, pool }, reviewProjection: { ...base, journal_free: true, pool }, pool,
      poolEvent: { record: "event", pool_key, ref: row.reference, ts: event.ts, kind: event.role as UsdPoolEventKind, usd_cents: usd, eur_cents: eur, document_number: `LY:${row.reference}`, journal_broker_net_cents: net, covered_by: ids },
    } } }];
  });
  return taken;
}

/** The days whose ECB rate the covered movements need. */
export const coveredDays = (reading: readonly AccountStatementRow[], outcomes: RowOutcomes, through: string): string[] =>
  movements(reading).flatMap(row => { const outcome = outcomes.of(row.reference); return row.usd && row.date <= through && row.kind !== "conversion" && outcome.state === "booked" && outcome.by === "owner" ? [row.date] : []; });
