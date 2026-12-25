import type { Journal } from "../types/api.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { conversionUsers } from "./booked-conversions.js";
import { statementConversions } from "./conversion-facts.js";
import { statementDay } from "./conversion-reservations.js";
import type { AccountStatementRow } from "./csv.js";
import type { DayRule } from "./cross-source.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS } from "./fx.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

/** Items in one warning. */
const CHUNK = 50;
/** How many conversions of movements that the other tool books are written out. */
const OTHER_TOOL_SHOWN = 10;

export interface ConversionCheck {
  tool: "trades" | "income";
  /** The whole reading as the books know it (booked-conversions.ts). */
  reading: readonly AccountStatementRow[];
  /** Whether this run answers for the conversion. The others belong to another period. */
  inScope: (reference: string) => boolean;
  /** References that the answer names: movements and conversions, planned, held, listed or already booked. */
  reported: ReadonlySet<string>;
  /** Warnings of the answer: a conversion that one of them names is listed. */
  warnings: readonly string[];
  /** The run left the USD pool out, because skip_tickers does not name the cash funds. */
  withoutPool: boolean;
  /** First day of the period, when it is known. */
  from?: string;
  /** The opening of the USD pool already holds what was exchanged up to this day. */
  opening?: string;
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  records: readonly UsdPoolRecord[];
  days: DayRule;
  /** Signed EUR cents a journal moves on the broker account. Undefined when unreadable. */
  cents: (journal: Journal) => Promise<number | undefined>;
}

/**
 * The last check of a run: every conversion that was read is booked, held or listed. It compares the reading with the books
 * and the answer, whatever tickers were skipped and whatever role the planners gave a conversion. A conversion counts by its
 * own reference, its facts or a saved claim. Pairing alone proves nothing about a movement that was booked before: its entry
 * must show this conversion, by the EUR it moved or the USD it took from the pool beside it. What is left over comes back as
 * warnings with the reference, day, amounts and what to do. It never books anything.
 */
export async function unlistedConversions(check: ConversionCheck): Promise<string[]> {
  const conversions = new Map<string, AccountStatementRow[]>();
  for (const row of check.reading) if (row.type === "Conversion" && check.inScope(row.reference)) conversions.set(row.reference, [...(conversions.get(row.reference) ?? []), row]);
  if (!conversions.size) return [];
  const live = new Set(check.journals.flatMap(journal => journal.is_deleted ? [] : [journal.id]));
  const isLive = (id: number | null) => id === null || live.has(id);
  /** What the books hold, with the journals of it. Most bank journals have no document number: a blank one names nothing. */
  const booked = new Map<string, Set<number>>();
  const book = (reference: string | null | undefined, id: number | null | undefined) => {
    const name = String(reference ?? "").trim().replace(/^LY:/, "");
    if (name) booked.set(name, new Set([...(booked.get(name) ?? []), ...(typeof id === "number" ? [id] : [])]));
  };
  for (const journal of check.journals) if (!journal.is_deleted) book(journal.document_number, journal.id);
  const facts = new Set<string>();
  for (const row of check.history) if (isLive(row.journal_id)) {
    for (const member of [row, ...(row.mixed_summary?.rows ?? []), ...(row.monthly_summary?.rows ?? [])]) {
      book(member.reference, row.journal_id);
      if ("conversion_reference" in member) book(member.conversion_reference, row.journal_id);
    }
    for (const value of Object.values(row.conversion_facts ?? {})) facts.add(value);
  }
  const events = check.records.flatMap(record => record.record === "event" && isLive(record.journal_id) ? [record] : []);
  for (const event of events) book(event.ref, event.journal_id);

  const read = new Map(statementConversions(check.reading).map(conversion => [conversion.reference, conversion]));
  const gross = new Map(check.reading.map(row => [row.reference, Math.round(Math.abs(row.gross_amount) * 100)]));
  const users = conversionUsers(check.reading, KNOWN_CASH_EQUIVALENT_TICKERS);
  const open = [...conversions].filter(([reference, legs]) => {
    const user = users.get(reference);
    return !check.reported.has(reference) && !booked.has(reference) && !check.warnings.some(warning => warning.includes(reference)) && !facts.has(read.get(reference)?.facts ?? "") &&
      !legs.some(leg => leg.used_by !== undefined) && !(user && check.reported.has(user) && !booked.has(user));
  });
  const elsewhere = open.length ? await check.days.booked() : new Map<string, number>();
  const journals = new Map(check.journals.map(journal => [journal.id, journal]));
  /** Whether an entry of the movement shows that it used this conversion. */
  const shown = async (reference: string, ids: ReadonlySet<number>, user: string) => {
    const conversion = read.get(reference);
    if (!conversion) return false;
    const rest = gross.get(user)! - Math.round(Math.abs(conversion.foreign) * 100);
    if (events.some(event => event.kind === "buy_relief" && rest > 0 && event.usd_cents === -rest && (event.ref === user || (event.journal_id !== null && ids.has(event.journal_id))))) return true;
    for (const id of ids) if (journals.has(id) && await check.cents(journals.get(id)!) === conversion.eur) return true;
    return false;
  };

  const groups = new Map<string, string[]>(), others: string[] = [];
  for (const [reference, legs] of open) {
    const leg = legs[0]!, day = statementDay(leg.date) ?? "", user = users.get(reference), intoEur = legs.some(({ ccy, gross_amount }) => ccy !== "EUR" && gross_amount < 0);
    const entry = user ? booked.get(user) ?? (elsewhere.has(user) ? new Set([elsewhere.get(user)!]) : undefined) : undefined;
    if ((user && entry && await shown(reference, entry, user)) || (!user && check.opening !== undefined && day <= check.opening)) continue;
    const item = `${reference} ${day} ${leg.date.slice(-8)} UTC: ${legs.map(({ gross_amount, ccy }) => `${gross_amount.toFixed(2)} ${ccy}`).join(", ")}`;
    const heldBy = legs.find(({ held_by }) => held_by !== undefined)?.held_by, closed = heldBy === undefined && read.has(reference) ? await check.days.closed(day) : undefined;
    const reason = heldBy ?? (read.has(reference) ? closed?.message : "Its time, currencies or amounts cannot be read as one conversion between EUR and another currency. Check the statement.");
    if (reason === undefined && user && !entry) { others.push(item); continue; }
    const byHand = "To book it by hand, use create_journal and document_number LY: followed by its reference.";
    const advice = reason
      ?? (entry ? `The movement with this amount is already booked${entry.size ? ` (journal ${[...entry].sort((a, b) => a - b).join(", ")})` : ""}, but its entry does not show this conversion. Compare that entry with the trades and income of that day. ${byHand}`        : check.from !== undefined && day < check.from ? `It is dated before this period. Use a period that starts on or before ${day}.`
        : !intoEur ? `It belongs to no purchase in this reading. Read it together with what it paid for. ${byHand}`
        : user === null ? `More than one movement or conversion of that day has this amount, so nothing shows what it belongs to. Compare it with the trades and income of that day. ${byHand}`
        : check.tool === "income" ? "It belongs to no income. Book it with book_lightyear_trades."
        : check.withoutPool ? "It belongs to no trade or income. Book it with book_lightyear_trades without skip_tickers."
        : `It belongs to no trade or income in this reading. ${byHand}`);
    groups.set(advice, [...(groups.get(advice) ?? []), item]);
  }
  const line = (items: readonly string[], text: string) => `${items.length} currency conversion(s) not booked by this run: ${wrapUntrustedOcr(items.join("; "))} ${text}`;
  return [
    ...[...groups].flatMap(([advice, items]) => Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, index) => line(items.slice(index * CHUNK, (index + 1) * CHUNK), advice))),
    ...(others.length ? [`${others.length} currency conversion(s) not booked by this run: ${wrapUntrustedOcr(others.slice(0, OTHER_TOOL_SHOWN).join("; "))}${others.length > OTHER_TOOL_SHOWN ? ` and ${others.length - OTHER_TOOL_SHOWN} more` : ""} ` +
      "They belong to movements of this reading that this run does not book, and are booked with them: income with book_lightyear_distributions, orders with book_lightyear_trades."] : []),
  ];
}
