import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { conversionRowsByReference } from "./conversion-reservations.js";
import { extractDistributions } from "./distribution-extraction.js";
import { extractTrades, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import { normalizedCurrency } from "./fx.js";

/** A live journal that books an income row: its EUR cash (absent when unreadable) and the conversion saved with it. */
export interface IncomeJournal { id: number; cents?: number; conversion?: string }
export interface UnclearIncome { date: string; type: string; journals: number[] }

const INCOME = new Set<AccountStatementRow["type"]>(["Distribution", "Dividend", "Interest", "Reward"]);
const cents = (amount: number) => Math.round(Math.abs(amount) * 100);

/**
 * A conversion into EUR that no trade or income here claims takes money out of the kept USD. The statement alone cannot
 * show that a booked income already used it: rules for pairing have changed, and another conversion of the same amount
 * may now look like the better match. So each such conversion is compared with the journals of the income of its day and
 * amount, however many conversions there are. What a journal used stays with its income (`booked_with_conversion`).
 * `unclear` lists the income whose journals do not tell, while a conversion is still left over.
 */
export async function withBookedConversions(rows: AccountStatementRow[], options: {
  fundingTickers: ReadonlySet<string>;
  /** Logged or booked as a movement of its own. */
  settled: (reference: string) => Promise<boolean>;
  /** Income kept in its currency, so it used no conversion. */
  retained: ReadonlySet<string>;
  journalsOf: (income: AccountStatementRow) => Promise<IncomeJournal[]>;
  /** Keep an income with the one conversion left over even when its one journal does not prove it. */
  keepUnclear?: boolean;
}): Promise<{ rows: AccountStatementRow[]; unclear: UnclearIncome[] }> {
  const income = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    if (!INCOME.has(row.type) || normalizedCurrency(row.ccy) === "EUR" || options.retained.has(row.reference)) continue;
    const key = keyOf(row, row.net_amount);
    income.set(key, [...(income.get(key) ?? []), row]);
  }
  let conversions = [...conversionRowsByReference(rows)].flatMap(([reference, legs]) => {
    const eur = legs.find(leg => normalizedCurrency(leg.ccy) === "EUR"), foreign = legs.find(leg => normalizedCurrency(leg.ccy) !== "EUR");
    if (legs.length !== 2 || !eur || !foreign || foreign.net_amount >= 0) return [];
    const key = keyOf(foreign, foreign.gross_amount);
    return income.has(key) ? [{ reference, key, eur: cents(eur.net_amount) }] : [];
  });
  if (!conversions.length) return { rows, unclear: [] };
  const extraction = extractTrades(rows, { fundingTickers: options.fundingTickers });
  const reserved = tradeReservedConversionRefsWithFunding(rows, options.fundingTickers, extraction);
  conversions = conversions.filter(conversion => !extraction.poolPairing.conversions.has(conversion.reference));
  const leftOver = (current: AccountStatementRow[]) => {
    const used = extractDistributions(current, reserved).consumedConversionRefs;
    return conversions.filter(conversion => !used.has(conversion.reference));
  };
  // The books are read only when a conversion is left over.
  if (!leftOver(rows).length) return { rows, unclear: [] };
  const own = await Promise.all(conversions.map(conversion => options.settled(conversion.reference)));
  conversions = conversions.filter((_, index) => !own[index]);
  const claims = new Map<string, string>();
  const marked = () => claims.size ? rows.map(row => claims.has(row.reference) ? { ...row, booked_with_conversion: claims.get(row.reference)! } : row) : rows;
  const doubtful = new Map<string, Array<{ row: AccountStatementRow; id: number }>>();
  const present = new Set(rows.map(row => row.reference));

  for (const key of new Set(leftOver(rows).map(conversion => conversion.key))) {
    const candidates = income.get(key)!;
    const free = new Map(conversions.filter(conversion => conversion.key === key).map(conversion => [conversion.reference, conversion.eur]));
    /** Each journal books one of the rows that could be its income. */
    const journals = new Map<number, IncomeJournal & { rows: AccountStatementRow[] }>();
    for (const row of candidates) for (const journal of await options.journalsOf(row)) {
      const known = journals.get(journal.id) ?? { ...journal, rows: [] };
      known.rows.push(row);
      journals.set(journal.id, known);
    }
    const claim = (journal: { rows: AccountStatementRow[] }, reference: string) => {
      const row = journal.rows.find(candidate => !claims.has(candidate.reference));
      if (!row) return false;
      claims.set(row.reference, reference);
      free.delete(reference);
      return true;
    };
    const open: Array<IncomeJournal & { rows: AccountStatementRow[] }> = [];
    for (const journal of journals.values()) {
      // A saved conversion that is not in this statement (the other source's name, another reading) proves nothing here.
      if (journal.conversion === undefined || !present.has(journal.conversion)) open.push(journal);
      else if (free.has(journal.conversion) && !claim(journal, journal.conversion)) open.push(journal);
    }
    for (const amount of new Set(open.map(journal => journal.cents))) {
      const same = open.filter(journal => journal.cents === amount);
      const equal = [...free].filter(([, eur]) => eur === amount).map(([reference]) => reference);
      // More equal conversions than journals: the journals do not say which of them was used.
      if (equal.length > same.length) equal.length = 0;
      for (const journal of same) {
        if (equal.length && claim(journal, equal[0]!)) equal.shift();
        else doubtful.set(key, [...(doubtful.get(key) ?? []), { row: journal.rows[0]!, id: journal.id }]);
      }
    }
  }

  const left = doubtful.size ? leftOver(marked()) : [];
  const unclear: UnclearIncome[] = [];
  for (const [key, journals] of doubtful) {
    const remaining = left.filter(conversion => conversion.key === key);
    if (!remaining.length) continue;
    const { row } = journals[0]!;
    if (options.keepUnclear && remaining.length === 1 && journals.length === 1 && !claims.has(row.reference)) claims.set(row.reference, remaining[0]!.reference);
    else unclear.push({ date: parseLightyearDate(row.date), type: row.type, journals: journals.map(journal => journal.id) });
  }
  return { rows: marked(), unclear };
}

function keyOf(row: AccountStatementRow, amount: number): string {
  const seconds = lightyearTimestampSeconds(row.date);
  return [seconds === null ? row.date : parseLightyearDate(row.date), normalizedCurrency(row.ccy), cents(amount)].join("|");
}
