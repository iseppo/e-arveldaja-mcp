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
}

/**
 * The last check of a run: every conversion that was read is booked, held or listed. It compares the reading with the books
 * and the answer, whatever tickers were skipped and whatever role the planners gave a conversion. What is left over comes
 * back as warnings with the reference, day, amounts and what to do. It never books anything.
 */
export async function unlistedConversions(check: ConversionCheck): Promise<string[]> {
  const conversions = new Map<string, AccountStatementRow[]>();
  for (const row of check.reading) if (row.type === "Conversion" && check.inScope(row.reference)) conversions.set(row.reference, [...(conversions.get(row.reference) ?? []), row]);
  if (!conversions.size) return [];
  const live = new Set(check.journals.flatMap(journal => journal.is_deleted ? [] : [journal.id]));
  const isLive = (id: number | null) => id === null || live.has(id);
  const known = new Set([...check.reported, ...check.journals.flatMap(journal => journal.is_deleted ? [] : [String(journal.document_number ?? "").trim().replace(/^LY:/, "")])]);
  const facts = new Set<string>();
  for (const row of check.history) if (isLive(row.journal_id)) {
    for (const member of [row, ...(row.mixed_summary?.rows ?? []), ...(row.monthly_summary?.rows ?? [])]) {
      known.add(member.reference);
      if ("conversion_reference" in member && member.conversion_reference) known.add(member.conversion_reference);
    }
    for (const value of Object.values(row.conversion_facts ?? {})) facts.add(value);
  }
  for (const record of check.records) if (record.record === "event" && isLive(record.journal_id)) known.add(record.ref);

  const factsOf = new Map(statementConversions(check.reading).map(conversion => [conversion.reference, conversion.facts]));
  const users = conversionUsers(check.reading, KNOWN_CASH_EQUIVALENT_TICKERS);
  const open = [...conversions].filter(([reference, legs]) => !known.has(reference) && !check.warnings.some(warning => warning.includes(reference)) && !facts.has(factsOf.get(reference) ?? "") && !legs.some(leg => leg.used_by !== undefined) && !known.has(users.get(reference) ?? ""));
  const elsewhere = open.length ? await check.days.booked() : new Map<string, number>();

  const groups = new Map<string, string[]>(), others: string[] = [];
  for (const [reference, legs] of open) {
    const leg = legs[0]!, day = statementDay(leg.date) ?? "", user = users.get(reference), intoEur = legs.some(({ ccy, gross_amount }) => ccy !== "EUR" && gross_amount < 0);
    if (elsewhere.has(user ?? "") || (!user && check.opening !== undefined && day <= check.opening)) continue;
    const item = `${reference} ${day} ${leg.date.slice(-8)} UTC: ${legs.map(({ gross_amount, ccy }) => `${gross_amount.toFixed(2)} ${ccy}`).join(", ")}`;
    const heldBy = legs.find(({ held_by }) => held_by !== undefined)?.held_by, closed = heldBy === undefined && factsOf.has(reference) ? await check.days.closed(day) : undefined;
    const reason = heldBy ?? (factsOf.has(reference) ? closed?.message : "Its time, currencies or amounts cannot be read as one conversion between EUR and another currency. Check the statement.");
    if (reason === undefined && user) { others.push(item); continue; }
    const byHand = "To book it by hand, use create_journal and document_number LY: followed by its reference.";
    const advice = reason
      ?? (check.from !== undefined && day < check.from ? `It is dated before this period. Use a period that starts on or before ${day}.`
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
