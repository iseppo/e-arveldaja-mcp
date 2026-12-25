import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { statementDay } from "./conversion-reservations.js";
import { normalizedCurrency } from "./fx.js";

/**
 * What a currency conversion is, whatever a source calls it: second, currency and cents paid, currency and cents received,
 * fee of each leg. `1773133215|USD|3400|EUR|2720|0|0`. The CSV and Lightyear MCP give the same facts under different references.
 */
export type ConversionFacts = string;
const FACTS = /^\d{1,12}\|[A-Z]{3}\|\d{1,15}\|[A-Z]{3}\|\d{1,15}\|\d{1,15}\|\d{1,15}$/;
const cents = (amount: number) => Math.round(Math.abs(amount) * 100);

export interface StatementConversion {
  reference: string;
  /** UTC day, time and second of the foreign leg. */
  day: string;
  time: string;
  ts: number;
  currency: string;
  /** Foreign amount with its sign, as pairing compares it. Negative: exchanged into EUR. */
  foreign: number;
  intoEur: boolean;
  /** EUR the broker account moves by, with its sign. */
  eur: number;
  facts: ConversionFacts;
}

/** The two-legged conversions between EUR and another currency. Anything else is held by pairing itself. */
export function statementConversions(rows: readonly AccountStatementRow[]): StatementConversion[] {
  const groups = new Map<string, AccountStatementRow[]>();
  for (const row of rows) if (row.type === "Conversion") groups.set(row.reference, [...(groups.get(row.reference) ?? []), row]);
  return [...groups].flatMap(([reference, legs]) => {
    const eur = legs.find(leg => normalizedCurrency(leg.ccy) === "EUR"), foreign = legs.find(leg => normalizedCurrency(leg.ccy) !== "EUR");
    const ts = foreign ? lightyearTimestampSeconds(foreign.date) : null;
    const day = foreign ? statementDay(foreign.date) : null;
    if (legs.length !== 2 || !eur || !foreign || ts === null || day === null) return [];
    const intoEur = foreign.gross_amount < 0, [paid, received] = intoEur ? [foreign, eur] : [eur, foreign];
    const facts = [ts, normalizedCurrency(paid.ccy), cents(paid.gross_amount), normalizedCurrency(received.ccy), cents(received.gross_amount), cents(paid.fee), cents(received.fee)].join("|");
    if (!FACTS.test(facts)) return [];
    return [{ reference, facts, ts, day, time: foreign.date.slice(-8), currency: normalizedCurrency(foreign.ccy), foreign: foreign.gross_amount, intoEur,
      eur: intoEur ? cents(eur.net_amount) : -cents(eur.gross_amount) }];
  });
}

export const validConversionFacts = (value: unknown): value is ConversionFacts => typeof value === "string" && FACTS.test(value);

/** Second, signed EUR cents of the broker account and signed USD cents that these facts mean. */
export function readConversionFacts(facts: ConversionFacts): { ts: number; eur: number; usd: number } {
  const [ts, paid, out, received, into] = facts.split("|");
  const signed = (ccy: string) => paid === ccy ? -Number(out) : received === ccy ? Number(into) : 0;
  return { ts: Number(ts), eur: signed("EUR"), usd: signed("USD") };
}

/** Conversions the books already gave to a movement (`used_by`, set in booked-conversions.ts), by reference. */
export function bookedConversionUsers(rows: readonly AccountStatementRow[]): ReadonlyMap<string, string> {
  return new Map(rows.flatMap((row): Array<[string, string]> => row.type === "Conversion" && row.used_by !== undefined ? [[row.reference, row.used_by]] : []));
}
